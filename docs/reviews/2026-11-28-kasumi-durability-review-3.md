# Review 3: Kasumi interval durability, WAL recovery and read cache

- **Reviewed:** `99d65ed..ee0545a`, the whole change including the review-1 and
  review-2 fixes. `docs/benchmarks/README.md` was excluded because it was being
  rewritten.
- **Binding:** the snapshot named in review 1, addon SHA-256 `9f6ed075…4ec7`. The
  brief gave the binding owners' final semantics, including the `getInto`, `sync()`,
  `durableSequence()`, `close()` and `cacheBytes` contracts, and the defects they
  reported in this snapshot.
- **Reviewer:** a new independent Claude reviewer with a fresh context. Codex
  could not run: its account is usage-limited until 4 December 2026.

This was the third and last round the brief allows. Its findings were fixed and are
not re-reviewed; see "Open after three rounds".

The review follows verbatim, then the disposition.

---

## Blockers

None. The default stays per-commit on every writer path. Nothing shipped enables `interval` or `valid-prefix`. The read-only hold cannot reach either option. Evidence is under Verified.

## Important

1. **A sync failure that first shows up in `close()` is never logged with its sequences.**
   - **Where:** `src/repository/kasumi-storage.ts:383-385`.
   - **What the README promises:** README.md:587-588 says "the fence is logged once with the commit sequence and the durable sequence". The operator procedure then says "Note the logged sequences".
   - **What the code does:** `close()` calls `native.close()` without calling `fence()`. After that, `sequence()` and `durableSequence()` throw "closed", so nothing can recover the numbers.
   - **Reproduced** with the memory binding, interval writer, two commits, then `failNextSync`:
     - `close()` throws "Kasumi sync: EIO injected". No `console.error` is written.
     - Same result when a background sync fails first (`syncDue`) and no `isOpen()` ran before SIGTERM: the throw is "Kasumi close: WAL synchronization failed: EIO injected", and still nothing is logged.
   - **Scenario:** with `KASUMI_DURABILITY=interval`, the closing sync at SIGTERM (which every log rotation sends) gets EIO. The combined process logs only the native error and exits 1. The durable sequence, which is the one number the README tells the operator to compare, is lost.
   - **Smallest fix:**
     - For a writer, read `native.sequence()` and `durableSequence()` before `native.close()`.
     - If `close()` throws, log the fence line with those pre-close values (let `fence()` accept precomputed values), then rethrow.
     - Add a test that asserts the log on the close-failure path.

2. **The shipped supervisor performs the restart the README forbids after a fence.**
   - **What the README says:** README.md:589-599, "**Do not simply restart.**" A reopen on the same kernel can read failed frames back from the page cache; later a strict open refuses the WAL, or valid-prefix discards durable commits.
   - **What the shipped supervisor does:**
     - `ops/org.polkaswap.indexer.plist:17-18` sets `KeepAlive` to true.
     - `ops/org.polkaswap.indexer.newsyslog.conf:2` rotates the log at 100 MiB and signals the supervisor.
     - `ops/run-combined.sh:66` then TERMs Node and exits, and launchd starts a new process (README.md:660-667).
     - Compose production also sets `restart: unless-stopped` (`docker-compose.production.yml:10`).
   - **Scenario:**
     1. An operator opts in through `$BASE/.env`. A background fsync returns EIO and the writer is fenced.
     2. The process stays up, because the drain loop retries and logs "Failed to index finalized block …" with a stack on every head (`src/worker/chain.ts:5355-5363`).
     3. The log reaches 100 MiB. newsyslog sends the signal, the supervisor sends SIGTERM, the close error is logged and the process exits 1.
     4. launchd reopens the database on the same kernel, which reads the failed frames back from the page cache and commits durably on top of them.
   - **Why the adapter does not stop this:** nothing in it refuses a reopen after a fence.
   - **The default is affected too:** the same hazard exists for a fenced per-commit writer, which the README now documents ("The same applies…").
   - **Smallest fix:**
     - In the fence item, state that the shipped launchd job (including every rotation) and Compose reopen a fenced service automatically.
     - Require an opted-in deployment to stop the job on the first `kasumi_open 0` (`launchctl bootout system/org.polkaswap.indexer`, `docker compose stop`).
     - Better: on a fence, write a marker outside the database directory and make the service writer refuse to open while it exists.

3. **The caveat list for the measured build leaves out one of its three known defects.**
   - **The README's list:** README.md:543-549 names only "acknowledge a commit after a recorded synchronization failure" and "cache can exceed `cacheBytes`".
   - **What is missing:** an explicit `sync()` racing the background sync can publish a durable watermark after a write-back error.
   - **Statements presented without that caveat:**
     - The fence log, `kasumi-storage.ts:369-370`: "durable through N… Commits above the durable sequence may not be on stable storage". This implies everything at or below N is on stable storage.
     - `kasumi.ts:2186`: `kasumi_unsynced_commits` is "exactly the exposure".
     - `kasumi-storage.ts:390-393`: `durableSequence()` "Every commit through this sequence is durable".
     - README.md:587: `/metrics` reports "the unsynchronized commits".
   - **Scenario:** on the measured build, a `flushWrites()` (used before an external receipt) or the SIGTERM close races a failing background sync. It returns success, and `kasumi_unsynced_commits` reads 0, while commits are not on stable storage.
   - **Smallest fix:**
     - Add the defect to the README list.
     - Say that with that build neither a successful flush or close nor the durable sequence (fence line, metric) proves durability.
     - Phrase the log line and the comments as the addon's report.

## Minor

- **The loss window is understated in two places.**
  - **Where:** the config comment `src/config.ts:73-76` ("that window plus one synchronization") and the startup warning `src/repository/kasumi.ts:1532-1534` ("the last N ms plus the device synchronization that covers them").
  - **Scenario:** a synchronization already in flight at *t* outlasts the interval, for example F_FULLFSYNC under load. A commit at *t* then stays exposed until the end of that sync plus the next one. In `live_sync.rs` `run()`, the next sync cannot start until the in-flight `sync()` returns. README.md:566-568 states this correctly.
  - **Also missing:** the warning does not mention a failed write-back as a loss mode.
  - **Fix:** use the README's `max(t + interval, end of the synchronization in flight at t)` wording in both places, and name write-back failure.

- **README.md:575-577 is imprecise about what a strict open refuses.**
  - **The text:** "Only when the WAL ends in a complete frame that reached the device damaged … does a default open refuse it".
  - **Counter-example:** a tail shorter than a frame header that does not start with the next frame's marker and sequence, such as 16 zero bytes, is also refused ("unexpected bytes at WAL tail", `live_wal.rs` `read_frame`). The `KASUMI_WAL_RECOVERY` paragraph at :602-605 has this right.
  - **Fix:** "ends in bytes that cannot begin the next frame".

- **The README asks for a comparison against a commit sequence that nothing reports.**
  - **Where:** README.md:577-579, "compare it and the indexed height with what was last reported".
  - **The gap:** the running service never reports its commit sequence. `metricsSnapshot()` (`kasumi.ts:2198-2211`) exports only the difference. The sequence appears only in the startup and fence logs, so after a power loss there is no last acknowledged sequence to compare against.
  - **Fix:** export `kasumi_commit_sequence` and `kasumi_durable_sequence` gauges, or say to compare only `indexer_worker_latest_indexed_block`.

- **`tests/kasumi-storage.spec.ts:300-318` ("keeps document-cache entries intact…") cannot fail for the property it names.**
  - **Why:** the Brotli payload is decompressed by `brotliDecompressSync` (`kasumi-document.ts:92`) into a fresh buffer and parsed before the next read. The cache holds the parsed object, so the test passes even with `copyBuffers: false`.
  - **Where the real proofs are:** `:197` (`first.bytes.buffer.byteLength === 3`) and `:245` (typed-array buffers differ from `point.buffer`).
  - **Fix:** drop the test, or relabel it as a cache test.

- **Benchmark: `docs/benchmarks/kasumi-vs-rocksdb.mjs:832-836` records RSS "after reads" after closing every repository.**
  - **Problem:** freed native caches can return to the OS by then, so `process_rss_bytes.after_reads` understates what the read caches held. That is exactly what review 2 added the field to show.
  - **Fix:** sample RSS before the close loop.

- **Benchmark: the cold pass of the point phase is confounded (`:1235-1236`, `:1246-1251`, `:808-816`).**
  - **Shared directory:** `kasumi-ro` and `kasumi-ro-cache` read the same directory. In the cyclic engine order `kasumi-ro` reads first in 4 of every 5 chunks, so `kasumi-ro-cache`'s cold reads mostly hit OS pages `kasumi-ro` just loaded.
  - **Fresh copies:** the three Kasumi copies are made by `cpSync` just before the child starts. They are fully page-cache resident and still being written back, while `kasumi` and `rocks` read their originals.
  - **Fix:** give `kasumi-ro-cache` its own copy, and fsync all copies before timing, as `childMaintain` does. Otherwise report cold figures only for engines on distinct, equally prepared directories.

## Verified

**Default durability**
- With no opt-in, `nativeWriterOptions` returns `undefined` and calls `open(directory)` with no options (test `open.mock.calls == [[path]]`).
- Native `live_options(None)` resolves to Commit and Strict. With `cacheBytes` only, it is still Commit and Strict (`lib.rs:362-407`).
- `create(path)` is always called without options.
- `kasumiServiceWriter: true` appears only in `src/combined.ts`.
- Every other opener constructs without `serviceWriter`: migration, repairs, dev seed, `ops/stats-backlog/measurement/seed.mjs`, hold step 7, the standalone API. The copy and export commands use read-only raw handles.

**Nothing shipped sets an opt-in**
- No Dockerfile, Compose file, `.env.example`, `ops/` launcher, script or workflow sets `KASUMI_DURABILITY`, `KASUMI_SYNC_INTERVAL_MS` or `KASUMI_WAL_RECOVERY` (git grep).

**Option probe**
- The native parser rejects `{durability:'unsupported-probe'}`, `{recovery:…}`, `{cacheBytes:-1}` and `{durability:'interval', syncIntervalMs:0}` with `InvalidArg`, naming the option, before touching the path. `/dev/null/…` cannot be opened.
- An interval writer passes `recovery: 'strict'` explicitly.
- `checkWriterOptions` runs before `create`.

**Synchronization points**
- `flush()` syncs after the queued writes.
- `prepare()` always ends in `db.flush()` through `prepareBurnOwnerIndex`.
- SIGTERM goes `server.stop` → `repository.close()` → native close, which syncs; a rejection exits 1 (`combined.ts:79-82`).
- Native `close()` releases the lock even when it fails (`lib.rs:614-622`), and the adapter clears `open` in a `finally`.

**Fence detection**
- The `get(empty)` probe goes through `LiveDb::check()`, which includes `syncer.check()`.
- `metricsSnapshot()` cannot throw; `/metrics` answers 503 as a backstop.
- The document cache is updated only after a commit succeeds.

**Loss bound**
- README.md:566-568 matches `live_sync.rs` (`since` is reset when a sync starts; syncs are serialized by `turn`).
- The claim that a process crash loses nothing holds: frames are written with `write_all`.

**Recovery and the pre-check**
- The writer scans with `check_torn_tail=false`; the read-only pre-check uses `check_torn_tail=true` and no discard. So "sound" means strict would accept the WAL, and a "failed" result only over-reports.
- A `visit`/`admit_frame` error is never discarded by valid-prefix.
- The pre-check takes only a shared lock and writes nothing.

**Read-only hold**
- Only `throughSequence`, `allowIncompleteTail` and `cacheBytes` reach `ReadOnlyLiveDatabase.open`.
- The cache probe never touches the hold's directory.
- The hold doc says to leave the cache unset in production.

**Read path and `getInto`**
- Native `get_into` copies only when the value fits and always returns the full length. The adapter decodes exactly `[0, length)`, and avoids `end: 0`.
- Values too long for the buffer, empty values, and a binding without `getInto` fall back to `get`.
- The buffer comes from a private `allocUnsafeSlow` and is never handed out.
- msgpackr 2.0.4 with `copyBuffers` copies binary fields (`readBin`). Built-in extensions copy (typed arrays via `slice`), bundled strings become JS strings, and `src` is cleared after every decode. No `addExtension` exists in `src`.

**Fixes from both earlier rounds**
- Spread overflows are gone: no remaining spreads in the benchmark.
- Solo phases run one engine per process.
- Benchmark children cannot inherit opt-ins (`:183-185`).
- Interval databases are reverified with per-commit opens.
- `powerLoss` is typed with its options.
- `kasumi_unsynced_commits` is reported on a fenced handle.
- `syncIntervalMs` is probed.
- The native read-cache result test is present.
- The one exception is the close-path gap in Important 1.

---

## Disposition

All three Important findings and all six Minor ones were fixed in the commit that
adds this file.

| Finding | Disposition | Test |
|---|---|---|
| I1 a sync failure first seen in `close()` is not logged | Fixed: a writer reads its commit and durable sequences before `native.close()`. When the close throws, the fence is logged once with those values, and the error is rethrown. | "logs a synchronization failure that first shows at close with the sequences read before it, and leaves the marker" |
| I2 the shipped supervisors restart a fenced service | Fixed for the opt-in. A fenced interval writer writes `<KASUMI_PATH>.fenced.json` beside the database directory, with the cause, the sequences, the path and the time. While that marker exists, every writer refuses to open the database, whatever its settings, and read-only opens still work. The README names the restarting supervisors (launchd `KeepAlive` and every log rotation; Compose `restart: unless-stopped`), the procedure for removing the marker, and the manual stop if the marker cannot be written. The default per-commit writer is deliberately unchanged and writes no marker; the README says to stop it on the first `kasumi_open 0`. See "Open". | The background-failure test: marker contents; refusal by interval, default and offline writers; a read-only open; reopening once the marker is removed. "writes no fence marker for a per-commit writer". |
| I3 the third known defect is missing | Fixed. The README lists all three defects and says that with the measured build neither a successful `flushWrites()` or close nor the reported durable sequence proves durability. The fence log and the `durableSequence()` and `flush()` comments now say "the addon reported". | The exact log line is asserted. |
| M loss window understated | Fixed: the config comment, the `KasumiDurability` comment and the startup warning use `max(t + interval, end of the one in flight at t)`, and name a failed write-back. | Warning regex. |
| M strict refusal imprecise | Fixed: "bytes that cannot begin the next frame". | — |
| M no reported commit sequence | Fixed: `kasumi_commit_sequence` and `kasumi_durable_sequence` gauges are exported, also on a fenced handle. | The metrics assertion after the fence. |
| M document-cache test cannot fail as named | Relabelled as a cache test (served without a storage read); the decoder proofs are the other tests. | — |
| M RSS sampled after close | Fixed: sampled before any close. | — |
| M cold point reads confounded | Fixed: each read-only variant reads its own copy (asserted), and every point-phase directory is flushed with F_FULLFSYNC before the child opens it. | — |

## Open after three rounds

- No review has seen the round-3 fixes: the brief allowed three rounds.
- Codex never reviewed this change. Its usage limit lifts on 4 December 2026.
- The default per-commit writer, when a failed synchronization fences it, is still
  restarted automatically by the shipped supervisors on the same kernel. The
  exposure is one unacknowledged commit, read back from the page cache. A marker
  for the default too would change production restart behaviour, so that is left
  to the owner.
- Interval durability and the read cache depend on binding fixes that are not yet
  released. The adapter cannot detect them.
