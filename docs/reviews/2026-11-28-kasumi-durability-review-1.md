# Review 1: Kasumi interval durability, WAL recovery and read cache

- **Reviewed:** `99d65ed..b9ff5a6`, plus the uncommitted change to
  `docs/benchmarks/kasumi-vs-rocksdb.mjs` as of 28 November 2026 00:00 (UTC−11).
- **Binding reviewed against:** `kasumi-live-node` snapshot `cc24334c` plus the
  uncommitted working tree (diff SHA-256 `cfa3e395…abc4`). The addon built from it
  has SHA-256 `9f6ed075…4ec7`. It is provisional, not a release.
- **Reviewer:** an independent Claude reviewer with a fresh context. It received the
  code and the brief below, not the author's conclusions. It stood in for Codex
  (`gpt-6.2-astra`, reasoning effort `ultra`). The Codex run read the change for
  nine minutes, then stopped with "You've hit your usage limit … try again at
  Dec 4th, 2026 9:17 PM". A one-line probe confirmed the limit. No Codex output
  exists for this round.
- **Brief:** adversarial on durability semantics. Is the default really
  per-commit? Is the interval loss window bounded, and is it flushed on close,
  shutdown and checkpoint? Does the writer stay fenced after a failed sync? Can
  offline commands, the migration or the hold ever use the opt-ins? The brief also
  covered recovery semantics, read-only hold safety, the read cache's bounds, the
  adapter's read path, test vacuity and the fairness of the benchmark.

The review follows verbatim, then the disposition.

---

## Blockers

None. The default really is per-commit durable with strict recovery on every path I could find (see Verified).

## Important

1. **After a background sync failure, a `/metrics` scrape crashes the combined process.** `src/repository/kasumi.ts:2151-2152`, `src/server.ts:91-92,459-461`.
   - **What happens:**
     - The new code computes `open` and guards `kasumi_unsynced_commits` with it.
     - `metricsSnapshot()` then still calls `this.formatVersion()` and `this.getMetadata(SWAP_ASSET_INDEX_METADATA_KEY)`. These are native reads, and they throw on a fenced or closed handle.
     - `writeMetrics` runs synchronously inside the `http` `'request'` listener, with no try/catch and no `uncaughtException` handler in `src`. So the throw becomes an uncaught exception and the process dies.
   - **Scenario:** with `KASUMI_DURABILITY=interval`, the background sync fails while no call is in flight. The next Prometheus scrape kills the process. The documented path ("the close error is logged with a non-zero exit") never runs, and `kasumi_open=0` can never be exported.
   - **Reproduced** with the in-memory binding (`failNextSync` + `syncDue`):
     - `healthCheck()` → false.
     - `metricsSnapshot()` → throws `Kasumi writer: WAL synchronization failed: injected`.
   - The same throw already happened for a fenced per-commit handle. Interval mode makes it reachable with no write in flight.
   - **Fix:**
     - When `!open`, return the durability gauges plus zero or last-known format and index values, without reading storage.
     - Wrap `writeMetrics` in try/catch and answer 503.
     - Add a test that calls `metricsSnapshot()` after `failNextSync`/`syncDue`.

2. **After a power loss, a strict open usually starts silently at an older sequence. The docs and tests claim it refuses.** `README.md:566-574`, `tests/support/memory-kasumi.cjs:13-17,391-400`, `tests/kasumi-durability.spec.ts:79-82,332-334`.
   - **What the real addon does** (from the provided snapshot, checked by hand):
     - WAL truncated at a frame boundary, i.e. the unsynced frames are simply absent: `LiveDatabase.open` opens with strict recovery at the older sequence. Example: 2n instead of 4n.
     - Cut inside the first lost frame: also opens (2n).
     - Through the adapter: `KasumiStorage.openExisting` without options opened at 1n after 3n had been acknowledged. Nothing was logged.
     - Strict only refuses a zero-filled or garbage tail.
   - A shorter file is the typical post-loss state on APFS and on ext4 `data=ordered`.
   - **What the docs and tests say instead:**
     - The memory model's `powerLoss()` always writes `DAMAGED_TAIL` when commits were lost.
     - So the tests "nothing opens it by default" and "restarts only with explicit recovery" assert behaviour the native binding does not have.
     - The README presents refusal as the post-loss experience: "the service refuses to start"; "It is what restarts a service after a power loss".
   - The loss bound itself is still right; the problem is that the loss is not detected.
   - **Fix:**
     - README: say the service may start normally at an older commit sequence, or refuse. Operators must compare the logged sequence and indexed height.
     - Put `this.db.sequence()` into the interval-mode startup warning.
     - Make `powerLoss()` model both outcomes (boundary truncation → strict opens at `durable`; damaged tail → refuses) and test each.

3. **Benchmark: argument spreads overflow the stack at the scales the script accepts.** `docs/benchmarks/kasumi-vs-rocksdb.mjs:604` (`Math.max(...lag)`), `:1004`, `:1017-1018`, `:1059`.
   - On Node 24, spreading 65,536 values works; 131,072 throws `RangeError: Maximum call stack size exceeded`.
   - The script allows `--scale` up to 64, i.e. 262,144 blocks.
   - **Scenario:** `--scale 32`.
     - The interval write child throws after the full ingest.
     - Even without that, `summarize()` throws after all rounds and before `writeFileSync(opts.out)`, so the whole run is lost.
   - `:604`, `:1017-1018` and `:1059` are new in this change; `:1004` was already there.
   - **Fix:** replace each with a loop: `let m = 0; for (const v of lag) if (v > m) m = v;` and `for (const v of e.per_block_us) w.per_block_us.push(v)`. Or cap `--scale` at 16.

4. **Benchmark: in "deployed settings", the interval writer's sync cost is charged to the other engines.** `docs/benchmarks/kasumi-vs-rocksdb.mjs:20-31,541-568,1215-1216`.
   - The interval engine shares a process with `kasumi-deployed` and `rocks-nosync`, alternating 64-block windows.
   - Its background `F_FULLFSYNC` starts up to `syncIntervalMs` (1 s) after its window's first commit. Its 64 commits take about 100 ms, so the sync lands in the next engine's window.
   - That flushes the whole device cache, which inflates the other engines' per-block latency and window time and flatters `kasumi-interval`'s window ratios.
   - So the header's "they see the same machine load" does not hold for this cost.
   - **Fix:** draw the interval-versus-per-commit comparison from separate runs, e.g. a per-commit Kasumi writer alone alongside the existing "interval loss window" phase. Mark the pair ratios that involve `kasumi-interval` in the shared phase as not comparable, and document the bias.

## Minor

- **`README.md:562`: two inaccuracies in "reads and writes fail, `/health` reports…".**
  - The combined service has no `/health`; it reports through `_health` in GraphQL.
  - Documents already in the document cache are still served after a fence. Reproduced: `get('assets','a')` succeeded after the injected failure. With the deployed 10,000-document cache this covers most hot reads.
- **`README.md:542`:** points to `docs/benchmarks/README.md` "for the decision", but that file has no interval or read-cache measurements yet.
- **`README.md:578-579`:** "every handle the process opens" is wrong for raw handles. `src/scripts/migrate-postgres-to-kasumi.ts:269`, `src/scripts/kasumi-copy.ts:144,170` and `src/scripts/export-points-recovery.ts:55` do not pass `cacheBytes`. This affects performance only.
- **`src/repository/kasumi-storage.ts:143-146`: the probe proves `recovery` is parsed, not that interval defaults to strict.**
  - The base binding cc24334c set `discard_invalid = matches!(options.durability, Durability::Interval(_))`.
  - `LiveDb::open_with`'s doc comment still says interval discards a damaged tail.
  - Fix: pass `recovery: 'strict'` explicitly when interval is requested with strict recovery, and soften the comment.
- **`src/repository/kasumi.ts:1500-1508`:** with `KASUMI_CREATE_IF_MISSING`, `LiveDatabase.create` runs before the option probes. With an addon that lacks an option, startup fails after creating an empty database. Fix: validate and probe the options before `create` (dev only; refused in production).
- **`tests/kasumi-durability.spec.ts:358-383`: "ships no…" only scans for the three env-var names** in Dockerfile, Compose, `ops`, `scripts`, `config`, `.github` and `package.json`.
  - An `ops/*.mjs` that builds `new KasumiRepository({...readConfig(), kasumiDurability: 'interval'}, {serviceWriter: true})` would pass. `ops/stats-backlog/measurement/seed.mjs` already constructs `KasumiRepository` directly.
  - So would a script calling `LiveDatabase.open(dir, {durability: 'interval'})` or `{recovery: 'valid-prefix'}`, or a `docs/*.md` command line.
  - Fix: extend the patterns and the scope.
- **`src/repository/kasumi.ts:1513-1516`: the valid-prefix warning prints on every start, whether or not anything was discarded.**
  - The setting is sticky. A forgotten `KASUMI_WAL_RECOVERY=valid-prefix` later truncates damage to durable frames (bounded by the checkpoint budget) behind a warning operators are used to seeing.
  - Fix: before the writer opens, try a `ReadOnlyLiveDatabase.open`, which refuses invalid frames. Warn loudly only when it fails, and tell operators to copy the directory before a recovery restart.
- **`docs/benchmarks/kasumi-vs-rocksdb.mjs:842-851,861`: maintenance samples compare different disk states.** `kasumi-ordered` sample 0 runs on a freshly `cpSync`'d copy with dirty pages still being written back; `kasumi` sample 0 runs on the original. With the default `--maintenance-samples 1`, that is the only comparison. Fix: run both on copies made together, and fsync them before timing.
- **Benchmark labels:**
  - The "as deployed" read pass still sets `graphqlCacheTtlMs: 0`.
  - Its per-query "cold" first run is warmed by earlier queries' document-cache fills.
  - `kasumi-ordered` "orders its files … without waiting for its cache" is macOS-only. On Linux `sync_to` ignores `Reach` and always fsyncs.

## Verified

- **Default writer open is unchanged:**
  - `nativeWriterOptions` returns `undefined` and runs no probe when nothing is opted in, so `open(directory)` is called exactly as before (`kasumi-storage.ts:162,288-289`).
  - With only `cacheBytes`, the native `live_options` resolves Commit and Strict (`lib.rs:362-407`).
  - The create path calls `create(path)` with no options (`kasumi.ts:1503`).
- **Only the combined service gets the opt-ins:**
  - `kasumiServiceWriter: true` appears only in `src/combined.ts`.
  - All other openers pass no `serviceWriter`: `server.ts:356`, the migration (`:297`, `:596`), `repair-*`, `seedSwapChartData`, hold step 7, `ops/stats-backlog/seed.mjs`.
  - Read-only openers (hold, audit, verify, copy) never take writer options.
- **Config gating:** `KASUMI_DURABILITY`, `KASUMI_WAL_RECOVERY` and `KASUMI_READ_CACHE_BYTES` are only set when given explicitly. `KASUMI_SYNC_INTERVAL_MS` requires interval. All are refused without Kasumi storage. Valid-prefix is never derived from interval (`config.ts:497-514`; `kasumi.ts:1445-1451`).
- **Option probe, against the real addon:**
  - `{durability|recovery: 'unsupported-probe'}` and `{cacheBytes: -1}` throw `code: 'InvalidArg'` with the option name in the message, for writer and read-only handles.
  - Without options, `/dev/null/kasumi-option-probe` throws `GenericFailure` "Not a directory".
  - Options are parsed before the path is touched, so nothing is opened, locked or created.
  - A binding with interval but no `recovery` option is refused (test plus the base-binding diff).
- **Loss bound and crash claim:** the bound in the README and in the `KasumiDurability` comment matches `live_sync.rs:80-115`. The "process crash loses nothing" claim holds because `append_unsynced` uses unbuffered `File::write_all` (`live_wal.rs:914-919`).
- **Synchronization points:**
  - `flush()` syncs after the queued writes.
  - `prepare()` always ends in `db.flush()` for a writer (`kasumi.ts:1723,1798`).
  - The indexer never calls `checkpoint()`.
  - SIGTERM goes `server.stop` → `repository.close()` → native close → sync. A failure rejects, and `combined.ts:79-82` exits 1.
  - Native `close()` releases the lock even after a failed sync (`lib.rs:614-622`), and the adapter's `finally` clears `open`.
  - After a fence, commits, `flush` and uncached reads fail and `healthCheck()` is false (reproduced).
- **Read-only hold:**
  - Only `throughSequence`, `allowIncompleteTail` and `cacheBytes` reach `ReadOnlyLiveDatabase.open` (`kasumi-storage.ts:316-320`).
  - The real addon's read-only open refuses zero-filled and garbage tails.
  - Pinning and the `storageSequence()` check in `serve-recovery-hold.ts` are unchanged.
  - The cache probe never touches the hold's directory.
- **Point-buffer reuse is safe:**
  - msgpackr 2.0.4 with `copyBuffers` copies binary values (`unpack.js:907-911`), and its built-in extensions copy (typed arrays via `slice`).
  - `unpack` resets its state on every call and clears `src` when it finishes. The buffer comes from `allocUnsafeSlow`, so it is private.
  - Native check through the adapter: decoded binary fields own their own 3-byte ArrayBuffer. Point reads interleaved with a suspended range iterator return correct values. Values over 64 KiB use the fallback read. A binding without `getInto` and an empty stored value behave as before (test).
- **Benchmark:**
  - Every Kasumi variant asserts that its handle's durability matches its label (`:329`).
  - Child environments cannot carry `KASUMI_*` opt-ins (`:174-177,1165-1167`).
  - Reverification reopens interval databases per-commit (`:732`).
  - The read cache and the RocksDB block cache get the same 8 MiB budget.
- **Shipped files:** none of Dockerfile, the Compose files, `ops/` launchers or workflows set `KASUMI_DURABILITY`, `KASUMI_SYNC_INTERVAL_MS` or `KASUMI_WAL_RECOVERY` (grep of the tracked files).

---

## Disposition

Every Important and Minor finding was accepted. Fixes are in the commit that adds
this file.

| Finding | Disposition | Test |
|---|---|---|
| I1 `/metrics` crash after a fence | Fixed. `metricsSnapshot()` reads nothing from storage once the handle is closed or fenced, catches a fence between the check and the reads, and reports `kasumi_open 0`. `/metrics` answers 503 instead of throwing when a snapshot throws. | `kasumi-durability.spec.ts`: snapshot after a background sync failure and after close. `server.spec.ts`: "answers a metrics scrape whose repository snapshot throws with 503 and keeps serving". |
| I2 silent loss after power loss | Fixed. The README now says the loss is usually silent and the service starts at an older sequence; only a damaged complete frame is refused. The interval startup warning logs the commit sequence. The in-memory `powerLoss()` defaults to a clean cut at a frame boundary and models a damaged tail on request. | Storage and service tests for both outcomes. A native test runs an interval writer in a child process, kills it with SIGKILL and cuts its WAL at the synchronized size. Strict open then starts at the durable sequence. A zero-filled tail is refused by strict and read-only opens, valid-prefix opens at the durable sequence, and the truncation persists. |
| I3 spread overflow | Fixed with `append()` and `maxOf()` loops. | Smoke run. |
| I4 interval sync charged to other engines | Fixed. "Deployed settings" now pairs only Kasumi as deployed with RocksDB as deployed. Interval, per-commit Kasumi and RocksDB as deployed also run as single-engine "solo" processes, in an order that rotates per round. They are compared by per-round totals and labelled as not window-paired. | Smoke run. |
| M `/health`, document cache after a fence | Fixed in the README. | — |
| M README points to absent measurements | Not fixed in this round, although it was first recorded as fixed (review 2 caught this). The provisional measurements came in a later commit; see review 2. | — |
| M read cache "every handle" | Fixed: "every repository handle"; the raw handles of the migration, copy and export commands are named. | — |
| M interval implies valid-prefix on older builds | Fixed: an interval writer passes `recovery: 'strict'` explicitly. Comments updated to the final binding semantics. | Expected native options in `kasumi-durability.spec.ts`. |
| M create before probe | Fixed: `KasumiStorage.checkWriterOptions` runs before `LiveDatabase.create`. | "refuses an option the binding cannot honour before it creates a missing database" |
| M shipped-file scan too narrow | Fixed: the scan also matches the configuration fields, `serviceWriter`, and the binding's option values in every shipped file, and checks that `src/` writes those values only in the adapter. `docs/` is not scanned, because the README documents the options and the benchmark measures them. | The scan tests. |
| M valid-prefix warns on every start | Fixed. Before a valid-prefix open, a strict read-only open checks the WAL. An invalid tail being discarded is logged as an error; when nothing was discarded, a warning says so. The README tells operators to copy the directory first. | Service-level damaged-tail test. |
| M maintenance samples on different disk states | Fixed: every input directory and copy is flushed with F_FULLFSYNC before any sample is timed. | Smoke run. |
| M benchmark labels | Fixed: the as-deployed pass is labelled "GraphQL 2 s cache bypassed". Its cold figures are documented as warmed. The macOS-only checkpoint ordering is noted. | — |
