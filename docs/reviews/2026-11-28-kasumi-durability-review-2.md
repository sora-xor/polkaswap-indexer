# Review 2: Kasumi interval durability, WAL recovery and read cache

- **Reviewed:** `99d65ed..afef6b6`, the whole change including the review-1 fixes.
- **Binding:** the snapshot named in review 1, addon SHA-256 `9f6ed075…4ec7`. The
  brief also gave the binding owners' final writer-option semantics and the
  defects they reported in this snapshot.
- **Reviewer:** a new independent Claude reviewer with a fresh context. Codex
  could not run: its account is usage-limited until 4 December 2026.
- **Brief:** the same adversarial brief as round 1. The reviewer was also asked to
  verify every review-1 fix.

The review follows verbatim, then the disposition.

---

## Blockers

None. Every writer that is not the service writer still opens with `LiveDatabase.open(path)` and no options. Database creation passes no options either. Nothing shipped turns on `interval` or `valid-prefix`. The read-only hold cannot use either one. Evidence is under Verified.

## Important

1. **The change does not build. CI fails at `yarn build`.**
   - **Where:** `tests/support/kasumi.ts:24` declares `powerLoss(path: string): bigint`. `tests/kasumi-durability.spec.ts:92` and `:370` call `memoryKasumi.powerLoss(path, { tail: 'damaged' })`.
   - **Why it breaks:** `tsconfig.json` includes `tests/**/*.ts`, so `tsc -p tsconfig.json` reports TS2554 "Expected 1 arguments, but got 2". I reproduced this with the repository's own `tsc` on the same type and call.
   - **Impact:** CI runs `yarn build` (`.github/workflows/ci.yml:137`), and AGENTS.md requires it. `yarn test` alone hides the error because vitest strips types. The Docker image is unaffected because it copies only `src`.
   - **Fix:** `powerLoss(path: string, options?: { tail?: 'clean' | 'damaged' }): bigint;`.

2. **The measurements the README points to do not exist, and the review-1 disposition records this as fixed.**
   - **What the docs say:**
     - `README.md:541-542`: "None is recommended here; `docs/benchmarks/README.md` has the measurements for the decision".
     - The disposition row: "Fixed: `docs/benchmarks/README.md` now has them, labelled provisional".
   - **What is actually there:**
     - `docs/benchmarks/README.md` is not part of `99d65ed..afef6b6`; it last changed in 8b5bfd3.
     - It contains none of "interval", "read cache", "solo" or "provisional".
     - It still describes the old phase layout: "RocksDB as deployed (no WAL sync) runs alone in its own process" (line 82). The script now pairs RocksDB with `kasumi-deployed` and adds solo phases.
     - Its "How to run" command has no `--kasumi-release`. Without that flag the script skips the interval, read-cache and read-only phases (`kasumi-vs-rocksdb.mjs:14-17,1196,1250`).
   - **Scenario:** an operator who follows the README "for the decision" finds only per-commit figures. Rerunning the documented command produces no interval numbers, and nothing says so.
   - **Fix:** commit the provisional results together with an updated method and run section. Otherwise, change `README.md:542` and the disposition row to say that no interval or cache measurements are published yet.

3. **The README's loss list omits a failed background synchronization, and its "Restart the service" advice is unsafe in interval mode** (`README.md:552-579`).
   - **What the README covers:** process crash (nothing lost) and power loss (the documented window). After a fence it says only "Restart the service."
   - **Scenario (Linux, `KASUMI_DURABILITY=interval`):**
     - The device returns EIO to the background fsync (a SAN path flap, a failing disk, a full thin pool). The writer is fenced.
     - The kernel has already marked the failed dirty pages clean. The frames acknowledged after `durableSequence()` now exist only in the page cache.
     - A restart without a reboot reads those frames back from the cache as valid. `Wal::open`'s recovery `sync_durable` runs on a new descriptor and can return success, because the error was already reported to the syncer's descriptor.
     - The service therefore resumes at the full sequence with no warning.
     - When those pages are evicted, or the host reboots before a checkpoint folds them into a level, the WAL holds stale or zero bytes mid-file. Strict refuses to open. Valid-prefix discards that frame and every later commit, including commits that were made durable afterwards.
   - **Why interval mode is worse:** with per-commit durability this can affect only the single failing, unacknowledged frame. Interval mode extends it to every commit acknowledged in the window.
   - **Fix:**
     - README: add "write-back failure" to the loss modes (same window, no power loss needed).
     - Replace "Restart the service" with: note the durable sequence; reopen only after a reboot (or once the cache no longer holds the frames) on a healthy device; then compare the sequence and the indexed height, as after a power loss.
     - Code: when a fence is first seen (`isOpen()`, the `flush()` catch, the commit catch), log `sequence()` and `durableSequence()`. Both still answer on a fenced handle.

4. **Several docs and one comment state fence and cache-budget guarantees that the addon the probe accepts today does not meet.**
   - **The known defects in this snapshot:** a commit can be acknowledged after a recorded sync failure; `sync()` can publish a durable watermark after a write-back error; the cache can exceed `cacheBytes` with large rows.
   - **What the docs say instead, without condition:**
     - `README.md:573-576`: shutdown and `flushWrites()` "leave no window"; a failed synchronization fences the writer and "writes … fail".
     - `README.md:599-601`: only "Kasumi's own working buffers come in addition to the budget".
     - The `flush()` comment, `kasumi-storage.ts:494-497`.
     - `docs/kasumi-read-only-hold.md:61-63`: "Only `KASUMI_READ_CACHE_BYTES` applies to the hold; it changes read latency and memory, never results". This doc has no "released addon" caveat at all.
   - **Scenario:**
     - An operator sets `KASUMI_READ_CACHE_BYTES` on the production rollback hold, as the hold procedure permits, using the measured addon. It is the only build that reads `cacheBytes`, so the probe accepts it.
     - Large rows push the cache past its budget, and the rollback target can be OOM-killed.
     - The probe cannot tell this snapshot from a fixed release.
   - **Fix:**
     - Phrase these as properties the addon release must have, and name the provisional build as not having them.
     - In the hold doc, say not to set the cache on the hold until a release bounds it.

## Minor

- **`src/repository/kasumi.ts:1456` mislabels what valid-prefix recovery did; the tests cannot show it.**
  - **Native probe results** (the provided addon, `ReadOnlyLiveDatabase.open(…, {allowIncompleteTail: true})`):

    | WAL state | Read-only error | Pre-check result | What the writer does |
    |---|---|---|---|
    | 16 zero bytes after the last frame | "unexpected bytes at WAL tail" | `unknown`, so only a warning | Strict refuses; valid-prefix discarded the tail |
    | Cut final frame with a garbage partial trailer | "WAL tail checksum mismatch" | `invalid`, so `console.error` "discarded an invalid WAL tail" | Strict opens at the same sequence 2 |
    | Cut final frame that is a genuine prefix | none | `sound`, "nothing was discarded" | Truncated that frame; under interval this can be an acknowledged commit |

  - **Why the tests miss it:** the memory model's single "invalid WAL frame" message always matches the regex. The native damaged-tail asserts at `tests/kasumi-durability.spec.ts:517-518` are bare `toThrow()`, and CI never sets `KASUMI_NATIVE_MODULE`.
  - **Fix:**
    - Drop the regex: log at error level whenever the pre-check failed and the valid-prefix open then succeeded.
    - Reword the sound case: "a cut final frame, if any, was truncated as a strict open would".
    - Assert the native error messages.
  - **Same imprecision in two places:** `README.md:566-568` and `kasumi-storage.ts:78-79` say strict refuses only "a complete frame whose checksum is invalid". It also refuses a short tail that does not begin with the next frame's marker and sequence.

- **`src/repository/kasumi.ts:2180-2191` reports `kasumi_unsynced_commits` as 0 on a fenced handle**, which is exactly when the exposure matters. `tests/kasumi-durability.spec.ts:401-403` asserts that 0.
  - The native `sequence()` and `durableSequence()` both answer on a fenced handle, and only refuse once it is closed.
  - **Fix:** compute `unsynced` in its own try block even when `!open`, and fall back to 0 only if those calls throw.

- **The option probe never checks that `syncIntervalMs` is read** (`kasumi-storage.ts:146`).
  - **Scenario:** a build that parses `durability` and `recovery` but syncs at its own fixed interval passes the probe. The service then runs with a different loss window, while the startup warning and `kasumi_sync_interval_ms` report the configured one.
  - **Fix:** also probe `{durability: 'interval', syncIntervalMs: 0}` and require `InvalidArg` naming `syncIntervalMs`. The snapshot already rejects it that way.

- **Some durability checks are tautologies.**
  - `docs/benchmarks/kasumi-vs-rocksdb.mjs:577-581` compares `durableSequence()` with `sequence()`. For a per-commit writer, `KasumiStorage.durableSequence()` returns `native.sequence()`, so the assert cannot fail. The output's `durable_checks` count reports a verification that never ran.
  - The same applies to `tests/kasumi-durability.spec.ts:49` and `:532`.
  - The real proofs are the `open.mock.calls` assertions and the benchmark's durability assert at open (`:337`).
  - **Fix:** drop the tautological checks or relabel them.

- **The benchmark records no memory use for the read-cache variants.** It still gives Kasumi's cache "the same" 8 MiB budget as RocksDB's block cache (`:1187`), and on the measured build that budget is not enforced.
  - **Fix:** record `process.memoryUsage().rss` per point phase, or state that the budgets are nominal.

- **No indexer test checks that a writer's read cache cannot change results.** The memory model does not model the cache. The native case (`tests/kasumi-durability.spec.ts:562-565`) reads one key once.
  - **Scenario:** a binding regression in which the writer cache serves a value from before an overwrite or delete would pass every indexer test.
  - **Fix:** add a native case. Open with `cacheBytes`, read k, overwrite k, delete j, `checkpoint()`, read again, and compare against a handle without the cache.

## Verified

- **Default stays per-commit.**
  - With no opt-in, `nativeWriterOptions` returns `undefined` and `openExisting` calls `open(directory)` with no options.
  - `create` is always called without options. The interval service writer creates with defaults too (test at `:309-314`).
  - With `cacheBytes` only, the binding resolves to Commit and Strict (`lib.rs:362-407`).
- **Only the combined service gets the opt-ins.**
  - `kasumiServiceWriter: true` appears only in `src/combined.ts`, and `serviceWriter:` only in the factory.
  - The migration, repairs, the dev seed, `ops/stats-backlog/measurement/seed.mjs`, hold step 7 and the standalone API all construct `KasumiRepository` without it.
  - `kasumi-copy.ts:144,170` and `migrate-postgres-to-kasumi.ts:269` are read-only raw handles.
  - `git grep` of every tracked file outside `src/` and `tests/` finds no opt-in in the Dockerfile, the Compose files, `ops/`, `scripts/`, `.github/` or `.env.example`. The only hits are in AGENTS.md, the README, the hold doc, the review record and the benchmark's own maintenance variant.
- **Config and the option probe.**
  - Each opt-in is set only when given explicitly. `KASUMI_SYNC_INTERVAL_MS` requires interval. Valid-prefix is never derived from interval. All of them are refused without Kasumi storage.
  - In `lib.rs`, `live_options` and `read_only_options` parse every option before the path is touched. Their `InvalidArg` messages name `durability`, `recovery` and `cacheBytes`.
  - `/dev/null/kasumi-option-probe` cannot be opened or created.
  - An interval writer names `recovery: 'strict'` explicitly (`kasumi-storage.ts:153`, test at `:67`).
  - `checkWriterOptions` runs before `create` (test at `:409-421`).
- **The valid-prefix pre-check.**
  - It runs only for valid-prefix. It is read-only, takes a shared lock and releases it on `close()`, and creates and syncs nothing.
  - It cannot widen what the writer discards: its torn-tail checks are a superset of a strict writer's, and the probe outcomes matched in all five WAL states.
  - If a writer holds the directory, the pre-check reports `unknown` and the writer open then fails. Its outcome affects only the log.
- **Loss bound and crash claim.**
  - In `live_sync.rs:80-115`, the background sync for a commit at time *t* starts no later than `max(t + interval, end of the sync in flight)`. This matches the README formula.
  - `append_unsynced` uses `write_all`, so a process crash loses nothing.
- **Synchronization and fencing.**
  - `flush()` and `flushWrites()` sync; `prepare()` ends in `flush()` through `prepareBurnOwnerIndex`.
  - SIGTERM runs `server.stop` → `repository.close()` → native close, which syncs. A rejection exits with code 1 (`combined.ts:79-82`).
  - Native `close()` drops the handle, and with it the lock, even when the sync fails (`lib.rs:614-622`).
  - `isOpen()`'s `get(empty)` goes through `LiveDb::check()`, which includes `syncer.check()`. On a healthy interval writer it returns `null` natively, so the probe does not misfire.
  - `metricsSnapshot()` cannot throw, and `/metrics` answers 503 when a snapshot does (tests included).
- **Read path.**
  - `getInto` writes into a private `allocUnsafeSlow` buffer. It decodes with explicit start and end, and an end of 0 is avoided.
  - Values over 64 KiB and empty values fall back to `get`.
  - msgpackr resets its source on every call, and `copyBuffers` copies binary fields.
  - A fenced handle refuses cached reads because `check()` runs before the cache.
- **Read-only hold.**
  - Only `throughSequence`, `allowIncompleteTail` and `cacheBytes` reach `ReadOnlyLiveDatabase.open`.
  - The hold never runs the pre-check.
  - The cache probe never touches the hold's directory.
- **Benchmark.**
  - The spread overflows are replaced by `append`/`maxOf`.
  - Solo phases run one engine per process, in an order that rotates per round.
  - The deployed pair is Kasumi as deployed against RocksDB as deployed.
  - Variants assert their durability at open.
  - Child environments cannot carry opt-ins (`:181-185`).
  - Verification reopens interval databases with per-commit durability.
  - Maintenance copies, `kasumi-ordered`'s included, are taken together before any sample, and every input is fsynced first.
- **Native SIGKILL test logic.** The WAL sizes are recorded after `sync()`, no rotation is asserted, and each file is checked to have grown before it is cut. That models losing exactly the unsynchronized frames.

---

## Disposition

All findings were accepted and fixed in the commit that adds this file, except I2:
its measurements came in a later commit.

| Finding | Disposition | Test |
|---|---|---|
| I1 build fails | Fixed: the `powerLoss` type takes its options. A second type error the review did not list is also fixed: the `KasumiBinding` import in `kasumi.ts`. `tsc -p tsconfig.json` passes. | `yarn build` |
| I2 measurements absent | The provisional measurements, method and run command, labelled provisional, are in `docs/benchmarks/README.md` from a later commit. The review-1 disposition row is corrected. | — |
| I3 write-back failure, unsafe restart | Fixed. The README lists a failed background synchronization as a loss mode with the same window, and replaces "Restart the service" with: note the sequences, repair the device, reboot or otherwise clear the page cache, then compare. The same advice is given for a fenced per-commit writer. The adapter logs a fence once, with `sequence()` and `durableSequence()`, from `isOpen()`, the `flush()` catch and the commit catch. | The background-failure test asserts the exact single log line. |
| I4 docs state unmet guarantees | Fixed. The README names the measured build and the properties it lacks (an acknowledgement after a recorded sync failure; a cache over budget with large rows), and says the probe cannot tell builds apart. The fence, no-window and cache-budget statements are properties a released addon must have. The hold doc says to leave `KASUMI_READ_CACHE_BYTES` unset on the production hold until a release bounds the cache. The `flush()` comment calls these the binding's contract. | — |
| M pre-check mislabels | Fixed. There is no message regex now: any failed strict read-only check is logged as an error saying that valid-prefix may have discarded the tail, acknowledged commits included. A passed check logs "nothing was discarded beyond a cut final frame". The README and comment say strict also refuses other bytes that cannot begin the next frame. | Service test; the native test asserts "WAL frame header checksum or sequence mismatch" for strict and read-only opens. |
| M unsynced reported 0 when fenced | Fixed: the sequences are read even when the handle is fenced. | 1 after the fence, 0 after close. |
| M `syncIntervalMs` not probed | Fixed: `{durability: 'interval', syncIntervalMs: 0}` must be rejected naming `syncIntervalMs`. | "refuses interval durability with a binding that synchronizes on a schedule of its own" |
| M tautological checks | Fixed. `durableSequence()` returns the binding's own `durableSequence()` whenever a writer has one, so the per-commit checks in the tests and the benchmark now compare the binding's answer with `sequence()`. | Existing checks |
| M no memory record | Fixed: each point phase records process RSS after open and after reads. The README says the cache budgets are nominal. | — |
| M read cache cannot change results | Fixed. A native test reads through a writer with `cacheBytes` across overwrites, a delete and two checkpoints, through the adapter, and through read-only handles with and without the cache. | "returns the same results from a writer with a read cache across overwrites, deletes and checkpoints" |

Also added in this round, at the binding owners' request: proofs of the `getInto`
contract. One test decodes a point read from the returned length only; a shorter
value left after a longer one decodes exactly as `unpack` of its own bytes. A second
test shows that a value too long for the buffer leaves it unchanged and is read
with `get`. A third shows that Buffers and extension-encoded typed arrays decoded
from the reused buffer, and document-cache entries decoded from it, are unchanged
after later reads and own their memory. These run on the memory and native
bindings.

One observation from writing those tests: the inherited MessagePack encoder (the
msgpackr 2.0.4 record encoder used by the RocksDB binding, whose bytes stay on
disk) does not store a typed array other than `Uint8Array` faithfully. It writes
the element values truncated to bytes under a `bin` header of the byte length. The
indexer stores no such typed array (none appears in `src/`), so nothing is
affected and the on-disk format is unchanged.
