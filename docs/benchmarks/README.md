# Kasumi versus RocksDB on the indexer's own workloads

This page holds two measurements of Kasumi against RocksDB on the indexer's real
workloads. Each reports every measure, including those where Kasumi loses.

- [Second measurement, 28 November 2026 (provisional)](#second-measurement-28-november-2026-provisional):
  the Kasumi-only adapter of this branch against the RocksDB release that was
  deployed, `3ed713b`. It adds matched, deployed and opt-in interval durability,
  point reads (also through the read cache and read-only handles), an
  as-deployed GraphQL pass and repeated checkpoint samples. All of it is
  **provisional**: the `kasumi-live-node` builds it used are unreleased.
- [First measurement, 27 November 2026](#first-measurement-27-november-2026-both-engines-through-3ed713b):
  both engines through `3ed713b`, with Kasumi `b94980a3`.

## Second measurement (28 November 2026, provisional)

### Status of these numbers

- **Indexer:** the Kasumi engine ran through this branch at `10a00b1`, a pinned
  release whose six key sources were checked against the commit. Later commits
  change the close, flush, fence, recovery-admission and startup paths and the
  harness options, but not the point-read, range, commit or encoding code these
  phases time. The timings are those of `10a00b1` with WIP6. RocksDB ran through the pre-removal
  release `3ed713b`, whose sources were checked the same way. That release
  bundles `@harperfast/rocksdb-js` 2.4.0 with RocksDB 11.1.2.
- **Binding:** WIP6 (`cc24334c` + `wip6.diff` `1a9b0ba2…`, uncommitted), addon
  `cde29fb3a09f1bed6864031bac01613d309741aef31a8c53479851145eb14f78`. This is the
  darwin-arm64 build in
  `kasumi/output/indexer-readonly-reconcile-20261127/addons-wip6/` (see its
  `PROVENANCE.md`), copied and checked to load before use. Its authors report
  five Codex review rounds, the last needing no change. It is still **not a
  pinnable commit or a release**. The interval and read-cache rows describe
  unreleased features. Rerun everything with the released addon before relying
  on any figure.
- **An earlier run** used the first snapshot, addon `9f6ed075…`, which has known
  durability and cache defects. It is kept separately
  [below](#earlier-provisional-run-first-snapshot-addon-9f6ed075-4096-blocks-3-rounds).
- **Deployed settings**, from the production host on 28 November:
  - The Kasumi Stats writer sets no `KASUMI_*` option. It therefore runs
    per-commit sync, strict recovery, no read cache, and the default document
    cache (10,000 documents, 256 MiB). It uses Kasumi master `e450e47e`, not the
    build measured here.
  - The RocksDB hold ran `@harperfast/rocksdb-js` 2.4.0 defaults (`sync=false`,
    uncompressed SSTs), with `ROCKSDB_DOCUMENT_CACHE_MAX=10000` and
    `ROCKSDB_DOCUMENT_CACHE_MAX_BYTES=268435456`.
  - Production is Debian 13 x86_64, kernel 6.12, 16 CPUs, 62 GiB, Node 24.22.2.
    This run is macOS arm64, where per-commit durability means `F_FULLFSYNC`,
    a full device-cache flush. That is usually far slower than Linux `fsync` or
    `pwritev2(RWF_SYNC)` on a datacenter SSD, so **the per-commit cost here
    likely overstates production's**, for Kasumi and for the WAL-synced RocksDB
    alike.
- **Host:** the same Apple M4 Max (16 CPUs, 128 GiB, APFS, Node 24.22.3) as the
  first measurement, again shared with heavy unrelated work. The recorded
  one-minute load averages ranged from 6 to 1,020 (all phases are listed
  below). This telemetry is suspect: one 15-minute average fell from 1,020 to
  43 in 29 s, which ordinary decay cannot do. Treat it as a rough indication
  only. Compare CPU times and paired ratios before wall-clock medians.

### Answer in brief (WIP6; 4,096 real blocks, 3 rounds)

| Measure | Kasumi `10a00b1` + WIP6 | RocksDB `3ed713b` | Verdict |
|---|---|---|---|
| Write, **matched durability** (both sync the WAL per commit) | per-block median **10.8 ms**; rounds 188 / 73 / 40 s | 13.2 ms; rounds 157 / 75 / 55 s | **Mixed.** Kasumi has the lower per-block median and is faster in 141 of 192 paired windows (median ratio 1.18). It won rounds 1 and 2 but lost round 0, and over all three rounds took 301 s against RocksDB's 288 s. |
| Write, **deployed WAL settings** (Kasumi per-commit; RocksDB without WAL sync; document cache off, as in every write phase) | 13.8 ms; 103.0 s per round (median) | **1.21 ms**; 23.2 s | **RocksDB faster**: 4.4× in the median round (3.0–16.9× per round), in all 192 windows. RocksDB acknowledges before the device has the data. |
| Write, **opt-in interval (1 s)** against RocksDB as deployed (solo processes) | **0.10 ms**; 3.2 s per round; 1,271 blocks/s | 0.40 ms; 6.7 s; 616 blocks/s | **Kasumi interval faster**, 1.8–2.7× per round. Its acknowledged commits waited up to 2.15 s to become durable (first observation; the interval is a scheduling target, not a bound); see the [tradeoff](#durability-decision-per-commit-versus-the-opt-in-interval). |
| Point read `repository.get`, p50 / p95 / p99, cold | **15.6 / 30.0 / 113 µs** | 18.1 / 49.3 / 337 µs | **Kasumi faster** at p50 and p95, cold and warm, after close and after maintenance. At p99 it is faster in three of the four cases; the exception is cold after maintenance, 217 vs 209 µs. |
| Point read, storage `getSync`, warm | **4.17 / 5.50 / 11.5 µs** | 5.00 / 7.46 / 29.9 µs | Kasumi faster. The read cache and read-only handles change these by under 0.2 µs at p50 (the database fits every cache). |
| GraphQL main-thread CPU, five pinned queries | **5–11% less** | — | **Kasumi faster** after close. As deployed with the document cache, 2–12% less; after maintenance, 11% less to 3% more (the tiny anchors query). |
| Full scan, raw key/values: CPU / wall | 21.0 / 93 ms | 20.6 / **72** ms | Even on CPU (+2%). After maintenance: −6% CPU, 47 vs 139 ms wall. |
| Full scan, `list()`: CPU / wall | 41.6 / 172 ms | 40.8 / 183 ms | Even (+2% CPU; −3% after maintenance). |
| Checkpoint vs RocksDB `flushSync()+compactSync()`, 9 samples | 54 ms (23–604) | **42 ms** (22–186) | **RocksDB faster**, about 1.3× at the median, with a much longer Kasumi tail. |
| Disk, allocated, after close / after maintenance | **452 / 156 KiB** | 1,656 / 1,824 KiB | **Kasumi smaller**: 3.7× and 12×. The deployed RocksDB writes uncompressed SSTs, so this is partly configuration. |
| Repository open + `prepare()` on reopen (median) | **34 + 4 ms** | 291 + 69 ms | Kasumi faster. |
| Writer close (median) | **0.6 ms** | 122 ms | Kasumi faster. |

**Scaled variant (16,384 blocks: 4,096 real plus 12,288 synthetic copies; one round)**

| Measure | Kasumi | RocksDB | Verdict |
|---|---|---|---|
| Write, matched durability | **7.37 ms** median; 190.3 s | 7.50 ms; 205.5 s | **Kasumi slightly faster** in this single round: 7% less total time, faster in 164 of 256 windows (median ratio 1.06) |
| Write, deployed settings | 12.8 ms; 338 s | **0.31 ms**; 55 s | **RocksDB faster**, 6.1× |
| Write, interval vs RocksDB as deployed (solo) | **0.09 ms**; 6.6 s; 2,491 blocks/s | 0.25 ms; 21.4 s; 766 blocks/s | **Kasumi interval faster**, 3.3× |
| Point read `repository.get`, warm p50 / p95 / p99 | 20.2 / 36.1 / 107 µs; **with the read cache 17.5 / 25.2 / 86.3 µs** | 19.0 / 30.7 / 106 µs | **RocksDB slightly faster without the cache** (p95 31 vs 36 µs); **Kasumi faster with it** |
| Point read, storage `getSync`, warm | 5.17 / 14.9 / 23.9 µs; **with the read cache 4.00 / 5.58 / 9.46 µs** | 4.83 / 7.63 / 19.1 µs | **RocksDB faster without the cache** (p95 2×), **Kasumi faster with it** |
| GraphQL CPU (7 timed queries) | **2–15% less** on six; equal on the anchors query | — | Kasumi faster. As deployed: 5–20% less on six, 11% more on the 1 ms anchors query |
| Raw scan / `list()` CPU | +4% / +6% | — | RocksDB slightly faster after close; Kasumi 8% / 7% less after maintenance |
| Checkpoint vs flush + compact, 3 samples | 70 ms (37–70) | **53 ms** (51–58); as deployed 46 ms | **RocksDB faster**, 1.3–1.5×; in the first measurement it was 7× |
| Disk after close / after maintenance | **1,196 / 600 KiB** | 6,376 / 6,544 KiB | Kasumi 5.3× / 11× smaller |
| Interval loss window at full speed | max 2,852 unsynchronized commits; acknowledgement to durable max 1.03 s | — | — |

#### Against the binding session's own harness

The binding session measured WIP6 through this adapter at `10a00b1`, on its own
harness (`engine-paths-durable-wip6.json`: 4,096 real blocks, four writers rotated
over four rounds, load 200–1,000). The harnesses differ:

- That harness writes through `KasumiStorage.transaction()` and the raw RocksDB
  binding, with no repository, no index maintenance and no document encoding.
- Each of its writers runs alone, the writers rotating per round. This harness
  pairs two writers in alternating 64-block windows, and runs solo writers back
  to back.
- That run used Node 26.13.1; this one, the release runtime Node 24.22.3.

| Comparison | Binding session | This harness | Agreement |
|---|---|---|---|
| Matched durability, per-commit sync on both | Kasumi 485 s vs RocksDB 457 s in total; Kasumi's median lower in 3 of 4 rounds: mixed | 301 s vs 288 s in total; lower per-block median, faster in 141 of 192 windows, won 2 of 3 rounds: mixed | **Agree**: mixed, not a Kasumi win. Both show RocksDB with the lower total and Kasumi with the lower median. In the single 16,384-block round, Kasumi took 7% less time in total. |
| Kasumi interval (1 s, the opt-in) vs RocksDB as deployed (no sync) | Kasumi about 4× faster in aggregate; per round 9.7×, 14.4×, 1.9× and 4.3× (0.023–0.21 ms vs 0.29–3.6 ms median per block) | Kasumi 1.8–2.7× faster per round (0.10 vs 0.40 ms per block, solo) | **Agree on direction in every round.** The ratio is smaller here, because the repository's own work per block (encoding, indexes, about 0.2–0.3 ms of CPU) is the same for both engines. |
| Maintenance | Kasumi `checkpoint()` slower: 40–3,516 ms vs 8–71 ms | Kasumi 23–604 ms (median 54) vs 22–186 ms (median 42) | **Agree**: Kasumi slower, with a long tail. |
| Footprint after maintenance | 160 KB vs 1.77 MB | 156 KiB vs 1,824 KiB (as deployed: 1,740 KiB) | **Agree.** |
| Read CPU | Kasumi lower on every workload | Lower on the five GraphQL queries after close and as deployed. The raw scan and `list()` were +2% and +2% after close (−6% and −3% after maintenance), and the tiny anchors query +3% after maintenance. | **Mostly agree.** The exceptions are within run-to-run noise. |

The binding session also reported read-only point reads, measured on its earlier
WIP2 build, at 1.2 million rows with
a 512 MiB cache: p50 / p95 / p99 of 3.46 / 8.29 / 17.2 µs, against RocksDB's
3.58 / 12.1 / 69.6 µs. Its writes per block were 0.023–0.025 ms for interval and
0.067–0.082 ms for RocksDB as deployed. This harness's storage `getSync` figures
include MessagePack decoding of a whole BLOCK document, and its database has
16,389 rows that fit every cache. Its write figures include the repository.
Absolute values therefore differ. The direction agrees at 4,096 blocks, where
Kasumi is faster at every percentile of the warm storage reads, and at 16,384
blocks with the read cache. Without the cache, RocksDB was faster at 16,384
blocks: p95 7.6 µs against 14.9 µs.

### Durability decision: per-commit versus the opt-in interval

This table is for the owner's decision; it is not a recommendation, and the
shipped default stays per-commit. Every interval figure is provisional: WIP6 is
unreleased. On macOS, per-commit means `F_FULLFSYNC`, which costs far more than
Linux `fsync` likely does in production.

| | Per-commit (the default; measured with WIP6, while production runs `e450e47e`) | Interval, `KASUMI_SYNC_INTERVAL_MS=1000` (opt-in; WIP6) |
|---|---|---|
| A commit returns when | its WAL frame is durable on the device | its frame is in the page cache |
| Per-block latency, solo process, median / p95 / p99 | 10.5 / 33.9 / 63.8 ms | 0.10 / 8.78 / 31.3 ms |
| Throughput, solo process, median round (blocks ÷ summed `upsertMany` latency) | 74.6 blocks/s (54.9 s per 4,096) | 1,271 blocks/s (3.2 s per 4,096), 1,181 blocks/s by elapsed ingest time; 5.5–23× per round |
| CPU per block, JS thread / whole process | 0.57 / 0.61 ms | 0.20 / 0.24 ms, including the harness's own watermark polling after every commit, which is excluded from the wall time but not from the CPU |
| Process crash, `SIGKILL`, OOM kill | loses nothing acknowledged | the crash loses nothing acknowledged; a later power loss still can, until a synchronization that reaches stable storage covers the frames |
| Power loss, kernel crash, failed write-back: what can be lost | only the commit in flight, which was never acknowledged | every acknowledged commit above the last synchronized sequence, until a covering synchronization completes. Kasumi aims to start one 1 s after the oldest such commit, a scheduling target rather than a bound. |
| ... measured at full backfill speed | — | Acknowledged but not yet durable, sampled after each of the 12,288 commits: median 375, p95 1,893, max **2,507** (one commit per block). From acknowledgement to the first time a commit was seen durable, an upper bound: median 0.59 s, p95 1.15 s, max **2.15 s**, over the 11,498 commits that the interval covered; the 790 still pending were made durable by the final `flushWrites()`. In the 16,384-block run: at most 2,852 commits, and 1.03 s. |
| ... caught up with the chain (one finalized block about every 6 s) | — | the commits of roughly the last 1–2 s: normally the newest block or none |
| A restart after such a loss | nothing to do | usually a silent start at an older commit sequence, after which the worker re-indexes from its checkpoint. A strict open truncates a recognizable torn final frame by itself. Only a complete invalid frame, or other bytes that cannot begin the next frame, is refused, and needs `KASUMI_WAL_RECOVERY=valid-prefix`, which can also discard acknowledged commits. |
| After a failed synchronization | fenced; stop the service and reboot before reopening (README) | fenced. `<KASUMI_PATH>.fenced.json` blocks every writer until it is removed, except in the cases the README lists, such as a kill before the failure was observed. |
| Clean shutdown, `flushWrites()` | leave no window | synchronize first, so no window as the addon reports it (16.9 ms median for the final flush here). The first `prepare()` synchronizes index preparation only; the reported indexed height is not a durability barrier. |
| Binding | released and deployed (`e450e47e`) | WIP6, unreleased |

### Results in detail: 4,096 real blocks, 3 rounds ([`results/macos-arm64-4096-blocks-wip6-20261128.json`](results/macos-arm64-4096-blocks-wip6-20261128.json))

Per-phase wall time and load averages (`uptime`, before and after each child process):

| Round | Phase | Engines (order) | Wall s | Load before (1/5/15 min) | Load after |
|---|---|---|---:|---|---|
| 0 | write: matched durability | kasumi, rocks | 360 | 348.68 / 901.38 / 979.85 | 749.79 / 654.16 / 644.99 |
| 0 | write: deployed settings | kasumi-deployed, rocks-nosync | 132 | 749.79 / 654.16 / 644.99 | 568.02 / 169.73 / 830.69 |
| 0 | write: solo | kasumi-solo | 135 | 568.02 / 169.73 / 830.69 | 174.88 / 770.46 / 977.12 |
| 0 | write: solo | kasumi-interval | 30 | 174.88 / 770.46 / 977.12 | 711.94 / 849.08 / 999.49 |
| 0 | write: solo | rocks-nosync-solo | 71 | 711.94 / 849.08 / 999.49 | 5.89 / 64.37 / 93.58 |
| 0 | read: after writer close | kasumi, rocks | 52 | 5.89 / 64.37 / 93.58 | 997.03 / 325.2 / 188.48 |
| 0 | read: as deployed: document cache 10,000 / 256 MiB, GraphQL 2 s cache bypassed | kasumi, rocks | 25 | 997.03 / 325.2 / 188.48 | 532.69 / 442.2 / 234.62 |
| 0 | point: after writer close | kasumi, rocks, kasumi-cache, kasumi-ro, kasumi-ro-cache | 28 | 532.69 / 442.2 / 234.62 | 1017.58 / 568.51 / 287.6 |
| 0 | maintain | kasumi, rocks, rocks-nosync, kasumi-ordered | 16 | 1017.58 / 568.51 / 287.6 | 326.59 / 629.26 / 314.18 |
| 0 | read: after maintenance | kasumi, rocks | 25 | 326.59 / 629.26 / 314.18 | 832.72 / 723.96 / 357.45 |
| 0 | point: after maintenance | kasumi, rocks, kasumi-cache, kasumi-ro, kasumi-ro-cache | 26 | 832.72 / 723.96 / 357.45 | 273.94 / 805.03 / 397.29 |
| 1 | write: deployed settings | rocks-nosync, kasumi-deployed | 177 | 389.58 / 820.18 / 405.02 | 612.88 / 495.83 / 653.46 |
| 1 | write: matched durability | rocks, kasumi | 160 | 612.88 / 495.83 / 653.46 | 151.86 / 962.79 / 820.29 |
| 1 | write: solo | kasumi-interval | 11 | 151.86 / 962.79 / 820.29 | 377.6 / 984.45 / 829.64 |
| 1 | write: solo | rocks-nosync-solo | 15 | 377.6 / 984.45 / 829.64 | 659.13 / 1016.99 / 843.95 |
| 1 | write: solo | kasumi-solo | 55 | 659.13 / 1016.99 / 843.95 | 567.33 / 253.46 / 892.95 |
| 1 | read: after writer close | rocks, kasumi | 68 | 567.33 / 253.46 / 892.95 | 705.31 / 534.65 / 948.78 |
| 1 | read: as deployed: document cache 10,000 / 256 MiB, GraphQL 2 s cache bypassed | rocks, kasumi | 24 | 705.31 / 534.65 / 948.78 | 1009.08 / 619.8 / 967.49 |
| 1 | point: after writer close | kasumi, kasumi-cache, kasumi-ro, kasumi-ro-cache, rocks | 23 | 1009.08 / 619.8 / 967.49 | 377.14 / 682.69 / 981.97 |
| 1 | maintain | rocks, kasumi, rocks-nosync, kasumi-ordered | 9 | 377.14 / 682.69 / 981.97 | 568.45 / 713.56 / 989.43 |
| 1 | read: after maintenance | rocks, kasumi | 38 | 568.45 / 713.56 / 989.43 | 159.98 / 832.11 / 1020.16 |
| 1 | point: after maintenance | kasumi, kasumi-cache, kasumi-ro, kasumi-ro-cache, rocks | 29 | 159.98 / 832.11 / 1020.16 | 766.92 / 914.76 / 43.37 |
| 2 | write: matched durability | kasumi, rocks | 103 | 766.92 / 914.76 / 43.37 | 472.84 / 274.63 / 222.87 |
| 2 | write: deployed settings | kasumi-deployed, rocks-nosync | 54 | 472.84 / 274.63 / 222.87 | 282.62 / 497.76 / 309.19 |
| 2 | write: solo | rocks-nosync-solo | 11 | 282.62 / 497.76 / 309.19 | 476.8 / 532.26 / 323.64 |
| 2 | write: solo | kasumi-solo | 64 | 476.8 / 532.26 / 323.64 | 560.27 / 744.67 / 418.81 |
| 2 | write: solo | kasumi-interval | 9 | 560.27 / 744.67 / 418.81 | 724.18 / 773.72 / 432.93 |
| 2 | read: after writer close | kasumi, rocks | 74 | 724.18 / 773.72 / 432.93 | 778.77 / 939.09 / 524.25 |
| 2 | read: as deployed: document cache 10,000 / 256 MiB, GraphQL 2 s cache bypassed | kasumi, rocks | 26 | 778.77 / 939.09 / 524.25 | 24.24 / 989.61 / 554.47 |
| 2 | point: after writer close | kasumi-cache, kasumi-ro, kasumi-ro-cache, kasumi, rocks | 32 | 24.24 / 989.61 / 554.47 | 653.92 / 59.71 / 591.43 |
| 2 | maintain | kasumi, rocks, rocks-nosync, kasumi-ordered | 13 | 653.92 / 59.71 / 591.43 | 855.98 / 133.48 / 608.46 |
| 2 | read: after maintenance | kasumi, rocks | 36 | 855.98 / 133.48 / 608.46 | 361.16 / 288.97 / 645.99 |
| 2 | point: after maintenance | kasumi-cache, kasumi-ro, kasumi-ro-cache, kasumi, rocks | 24 | 361.16 / 288.97 / 645.99 | 750.21 / 386.35 / 670.76 |

All write rows pool 3 × 4,096 blocks. "Total" is the per-round sum of per-block latencies. CPU per block is the JavaScript thread and, second, the whole process over each engine's windows. In a paired phase, the other engine's background threads also count.

| Write (one `upsertMany` per block) | phase | per-block median ms | p95 ms | p99 ms | blocks/s (median round) | CPU ms/block: JS thread / process | total s (median, min-max over rounds) | close ms (median) |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| Kasumi, WAL synced per commit (default; matched-durability phase) | matched durability | 10.8 | 55.2 | 115 | 55.9 | 0.54 / 0.58 | 73.2 (40.0-188.2) | 0.62 |
| RocksDB, WAL synced per transaction | matched durability | 13.2 | 61.6 | 119 | 54.7 | 0.64 / 0.83 | 74.9 (55.2-157.4) | 122 |
| Kasumi as deployed: WAL synced per commit | deployed settings | 13.8 | 56.1 | 101 | 39.8 | 0.58 / 0.62 | 103.0 (45.4-127.3) | 0.55 |
| RocksDB as deployed (no WAL sync) | deployed settings | 1.21 | 23.1 | 54.3 | 176.9 | 0.34 / 0.50 | 23.2 (2.7-42.6) | 178 |
| Kasumi as deployed: WAL synced per commit (solo process) | solo | 10.5 | 33.9 | 63.8 | 74.6 | 0.57 / 0.61 | 54.9 (46.2-125.0) | 0.55 |
| Kasumi, opt-in interval durability (solo process) | solo | 0.10 | 8.78 | 31.3 | 1270.7 | 0.20 / 0.24 | 3.2 (2.4-22.8) | 2.06 |
| RocksDB as deployed: no WAL sync (solo process) | solo | 0.40 | 25.1 | 84.4 | 615.6 | 0.28 / 0.43 | 6.7 (4.3-61.9) | 114 |

Of the durable RocksDB per-block time, the harness WAL synchronization took median 8.83 ms, p95 45.3 ms (rotations per round: 0, 0, 0).

Kasumi interval durability (1000 ms), solo process at full speed: acknowledged commits not yet durable, sampled after every commit: median 375, p95 1893, max 2507; at the end of each round 15, 448, 327, made durable by flushWrites() in median 16.9 ms. Observed time from acknowledgement to durable (an upper bound, looked for after every commit in the process): median 587 ms, p95 1146 ms, max 2152 ms.

| Paired 64-block windows: time of first / time of second | median | min | p95 | max | first slower in |
|---|---:|---:|---:|---:|---:|
| kasumi / rocks | 0.85 | 0.10 | 1.68 | 22.66 | 51/192 |
| rocks / kasumi | 1.18 | 0.04 | 2.20 | 10.05 | 141/192 |
| kasumi-deployed / rocks-nosync | 4.27 | 1.51 | 50.70 | 285.46 | 192/192 |
| rocks-nosync / kasumi-deployed | 0.23 | 0.00 | 0.55 | 0.66 | 0/192 |

| Solo processes, per-round total time of first / second (back to back, not window-paired) | per round | median |
|---|---|---:|
| kasumi-solo / kasumi-interval | 5.49, 14.33, 23.06 | 14.33 |
| kasumi-solo / rocks-nosync-solo | 2.02, 6.94, 12.82 | 6.94 |
| rocks-nosync-solo / kasumi-interval | 2.71, 2.06, 1.80 | 2.06 |

| Read (after writer close) | rows | Kasumi wall median / p95 ms | RocksDB wall median / p95 ms | Kasumi / RocksDB thread CPU median ms | Kasumi CPU vs RocksDB | cold first run, Kasumi / RocksDB ms |
|---|---:|---:|---:|---:|---:|---:|
| PolkaswapNetworkBlockFeesQuery [all 4,096 blocks] | 7 | 460 / 1060 | 408 / 1009 | 74.4 / 83.9 | -11% | 484 / 170 |
| PolkaswapNetworkBlockVolumeQuery [all 4,096 blocks] | 1 | 378 / 828 | 396 / 669 | 72.9 / 81.5 | -11% | 462 / 507 |
| stats.NetworkChartGapAnchors.liveTail | 1 | 0.68 / 12.9 | 0.72 / 1.86 | 0.69 / 0.73 | -5% | 1.50 / 1.48 |
| stats.NetworkChartGapBlocks.liveTail | 435 | 169 / 339 | 194 / 396 | 33.8 / 36.7 | -8% | 304 / 244 |
| stats.NetworkChartCreationGapBlocks.liveTail | 435 | 147 / 369 | 113 / 229 | 24.8 / 26.3 | -6% | 110 / 125 |
| full scan: raw key/value (inspectCurrentSnapshot getRange) | 16389 | 93.3 / 231 | 71.5 / 238 | 21.0 / 20.6 | +2% | n/a |
| full scan: list('networkSnapshots') | 4096 | 172 / 342 | 183 / 335 | 41.6 / 40.8 | +2% | n/a |

| Read (as deployed: document cache 10,000 / 256 MiB, GraphQL 2 s cache bypassed) | rows | Kasumi wall median / p95 ms | RocksDB wall median / p95 ms | Kasumi / RocksDB thread CPU median ms | Kasumi CPU vs RocksDB | cold first run, Kasumi / RocksDB ms |
|---|---:|---:|---:|---:|---:|---:|
| PolkaswapNetworkBlockFeesQuery [all 4,096 blocks] | 7 | 383 / 664 | 397 / 740 | 75.2 / 79.9 | -6% | 570 / 605 |
| PolkaswapNetworkBlockVolumeQuery [all 4,096 blocks] | 1 | 491 / 1518 | 470 / 1057 | 73.8 / 83.7 | -12% | 339 / 416 |
| stats.NetworkChartGapAnchors.liveTail | 1 | 1.17 / 38.1 | 1.25 / 51.1 | 1.17 / 1.26 | -7% | 1.70 / 16.5 |
| stats.NetworkChartGapBlocks.liveTail | 435 | 256 / 449 | 327 / 385 | 39.1 / 42.2 | -7% | 328 / 214 |
| stats.NetworkChartCreationGapBlocks.liveTail | 435 | 210 / 357 | 141 / 371 | 26.0 / 26.6 | -2% | 38.8 / 154 |

| Read (after maintenance) | rows | Kasumi wall median / p95 ms | RocksDB wall median / p95 ms | Kasumi / RocksDB thread CPU median ms | Kasumi CPU vs RocksDB | cold first run, Kasumi / RocksDB ms |
|---|---:|---:|---:|---:|---:|---:|
| PolkaswapNetworkBlockFeesQuery [all 4,096 blocks] | 7 | 428 / 938 | 436 / 840 | 70.9 / 79.3 | -11% | 599 / 404 |
| PolkaswapNetworkBlockVolumeQuery [all 4,096 blocks] | 1 | 361 / 873 | 560 / 950 | 68.9 / 75.0 | -8% | 491 / 459 |
| stats.NetworkChartGapAnchors.liveTail | 1 | 1.43 / 56.5 | 1.24 / 56.9 | 1.28 / 1.25 | +3% | 1.29 / 36.4 |
| stats.NetworkChartGapBlocks.liveTail | 435 | 252 / 375 | 235 / 824 | 35.2 / 36.8 | -4% | 230 / 277 |
| stats.NetworkChartCreationGapBlocks.liveTail | 435 | 127 / 288 | 154 / 448 | 26.6 / 27.3 | -3% | 184 / 117 |
| full scan: raw key/value (inspectCurrentSnapshot getRange) | 16389 | 46.5 / 261 | 139 / 271 | 18.6 / 19.7 | -6% | n/a |
| full scan: list('networkSnapshots') | 4096 | 274 / 582 | 306 / 556 | 42.7 / 44.1 | -3% | n/a |

| Point reads (after writer close; repository.get('networkSnapshots', id)) | cold p50 / p95 / p99 µs | cold CPU µs/read | warm p50 / p95 / p99 µs | warm CPU µs/read |
|---|---:|---:|---:|---:|
| Kasumi, WAL synced per commit (default; matched-durability phase) | 15.6 / 30.0 / 113 | 18.709 | 17.0 / 26.0 / 175 | 19.39 |
| RocksDB, WAL synced per transaction | 18.1 / 49.3 / 337 | 23.955 | 19.0 / 36.0 / 242 | 22.858 |
| Kasumi writer handle with read cache | 15.5 / 34.8 / 207 | 19.901 | 17.0 / 25.6 / 147 | 19.354 |
| Kasumi read-only handle (recovery hold) | 15.7 / 30.2 / 148 | 19.289 | 17.0 / 25.0 / 128 | 19.058 |
| Kasumi read-only handle with read cache | 15.6 / 31.0 / 168 | 19.517 | 16.9 / 24.8 / 139 | 19.015 |

| Point reads (after writer close; storage getSync(['d', collection, id])) | cold p50 / p95 / p99 µs | cold CPU µs/read | warm p50 / p95 / p99 µs | warm CPU µs/read |
|---|---:|---:|---:|---:|
| Kasumi, WAL synced per commit (default; matched-durability phase) | n/a | n/a | 4.17 / 5.50 / 11.5 | 4.721 |
| RocksDB, WAL synced per transaction | n/a | n/a | 5.00 / 7.46 / 29.9 | 5.939 |
| Kasumi writer handle with read cache | n/a | n/a | 4.08 / 5.33 / 13.3 | 4.614 |
| Kasumi read-only handle (recovery hold) | n/a | n/a | 4.13 / 5.46 / 10.7 | 4.629 |
| Kasumi read-only handle with read cache | n/a | n/a | 4.04 / 5.13 / 9.42 | 4.485 |

| Point reads (after maintenance; repository.get('networkSnapshots', id)) | cold p50 / p95 / p99 µs | cold CPU µs/read | warm p50 / p95 / p99 µs | warm CPU µs/read |
|---|---:|---:|---:|---:|
| Kasumi, WAL synced per commit (default; matched-durability phase) | 17.8 / 37.0 / 217 | 21.559 | 17.1 / 28.3 / 239 | 19.694 |
| RocksDB, WAL synced per transaction | 19.9 / 45.6 / 209 | 25.155 | 19.0 / 40.1 / 315 | 23.16 |
| Kasumi writer handle with read cache | 17.8 / 36.0 / 179 | 21.702 | 17.1 / 29.8 / 255 | 19.896 |
| Kasumi read-only handle (recovery hold) | 17.7 / 34.9 / 317 | 21.148 | 17.0 / 27.8 / 261 | 19.608 |
| Kasumi read-only handle with read cache | 17.6 / 34.2 / 267 | 21.695 | 17.0 / 28.4 / 274 | 19.586 |

| Point reads (after maintenance; storage getSync(['d', collection, id])) | cold p50 / p95 / p99 µs | cold CPU µs/read | warm p50 / p95 / p99 µs | warm CPU µs/read |
|---|---:|---:|---:|---:|
| Kasumi, WAL synced per commit (default; matched-durability phase) | n/a | n/a | 3.96 / 5.42 / 12.0 | 4.478 |
| RocksDB, WAL synced per transaction | n/a | n/a | 4.71 / 7.46 / 32.1 | 5.726 |
| Kasumi writer handle with read cache | n/a | n/a | 3.83 / 5.25 / 16.0 | 4.436 |
| Kasumi read-only handle (recovery hold) | n/a | n/a | 4.00 / 5.42 / 12.7 | 4.519 |
| Kasumi read-only handle with read cache | n/a | n/a | 3.83 / 5.13 / 11.5 | 4.354 |

| Disk, allocated (logical), median over rounds | writer open | after close | after maintenance |
|---|---:|---:|---:|
| Kasumi, WAL synced per commit (default; matched-durability phase) | 452 KiB (441 KiB) | 452 KiB (441 KiB) | 156 KiB (148 KiB) |
| RocksDB, WAL synced per transaction | 3148 KiB (2608 KiB) | 1656 KiB (1634 KiB) | 1824 KiB (1790 KiB) |
| Kasumi as deployed: WAL synced per commit | 452 KiB (441 KiB) | 452 KiB (441 KiB) | n/a |
| RocksDB as deployed (no WAL sync) | 3160 KiB (2608 KiB) | 1656 KiB (1634 KiB) | 1740 KiB (1713 KiB) |
| Kasumi as deployed: WAL synced per commit (solo process) | 452 KiB (441 KiB) | 452 KiB (441 KiB) | n/a |
| Kasumi, opt-in interval durability (solo process) | 452 KiB (441 KiB) | 452 KiB (441 KiB) | n/a |
| RocksDB as deployed: no WAL sync (solo process) | 3188 KiB (2608 KiB) | 1656 KiB (1634 KiB) | n/a |

| Maintenance | operation | samples | median ms | min-max ms | sync() after, median ms | open / close median ms |
|---|---|---:|---:|---:|---:|---:|
| Kasumi, WAL synced per commit (default; matched-durability phase) | LiveDatabase.checkpoint() | 9 | 54.3 | 23.3-604 | n/a | 26.4 / 0.04 |
| RocksDB, WAL synced per transaction | flushSync() + compactSync() | 9 | 41.9 | 22.3-186 | n/a | 192 / 9.44 |
| RocksDB as deployed (no WAL sync) | flushSync() + compactSync() | 9 | 44.7 | 26.0-156 | n/a | 166 / 21.3 |
| Kasumi checkpoint under interval durability, then sync() | LiveDatabase.open(dir, {durability: "interval"}).checkpoint(), then sync() | 9 | 69.3 | 10.5-544 | 12.1 | 32.1 / 0.17 |

- The first response of every timed query was byte-identical between the engines in every round (warm-up and timed responses are not hashed). The raw-scan digests (16,389 rows) and `list()` digests (4,096 documents) matched across every database that was written: matched, deployed, solo per-commit, solo interval and solo RocksDB.
- No RocksDB WAL rotated, so the rotation-following sync path was not exercised.
- Point phases: process RSS (all five engines in one process) was 370–385 MiB after open and 377–393 MiB after the reads, before any close. The 8 MiB cache budgets are nominal.
- The cold point-read pass has empty engine and document caches, but the operating system's page cache was warm. Each engine read its own copy, flushed to the device before the child opened it.

### Scaled variant: 16,384 blocks, synthetic, 1 round ([`results/macos-arm64-16384-blocks-synthetic-4x-wip6-20261128.json`](results/macos-arm64-16384-blocks-synthetic-4x-wip6-20261128.json))

Blocks 1–4,096 are the real fixture, and blocks 4,097–16,384 are synthetic
copies of them: the same document shapes and values, with id, blockHeight and
timestamp shifted consistently. The pinned queries ran over the newest 4,096
blocks and over all 16,384. With a single round, every spread here is
within-run only.

| Round | Phase | Engines (order) | Wall s | Load before (1/5/15 min) | Load after |
|---|---|---|---:|---|---|
| 0 | write: matched durability | kasumi, rocks | 404 | 810.74 / 404.94 / 675.66 | 479.03 / 602.29 / 983.82 |
| 0 | write: deployed settings | kasumi-deployed, rocks-nosync | 400 | 479.03 / 602.29 / 983.82 | 26.27 / 586.86 / 417.9 |
| 0 | write: solo | kasumi-solo | 286 | 26.27 / 586.86 / 417.9 | 564.34 / 155.59 / 686.91 |
| 0 | write: solo | kasumi-interval | 11 | 564.34 / 155.59 / 686.91 | 700.31 / 198.22 / 695.83 |
| 0 | write: solo | rocks-nosync-solo | 27 | 700.31 / 198.22 / 695.83 | 922.96 / 291.2 / 714.97 |
| 0 | read: after writer close | kasumi, rocks | 55 | 922.96 / 291.2 / 714.97 | 600.75 / 467.14 / 753.92 |
| 0 | read: as deployed: document cache 10,000 / 256 MiB, GraphQL 2 s cache bypassed | kasumi, rocks | 30 | 600.75 / 467.14 / 753.92 | 871.34 / 545.53 / 772.4 |
| 0 | point: after writer close | kasumi, rocks, kasumi-cache, kasumi-ro, kasumi-ro-cache | 22 | 871.34 / 545.53 / 772.4 | 992.7 / 594.35 / 784.64 |
| 0 | maintain | kasumi, rocks, rocks-nosync, kasumi-ordered | 3 | 992.7 / 594.35 / 784.64 | 1018.43 / 606.3 / 787.74 |
| 0 | read: after maintenance | kasumi, rocks | 17 | 1018.43 / 606.3 / 787.74 | 269.31 / 644.57 / 797.29 |
| 0 | point: after maintenance | kasumi, rocks, kasumi-cache, kasumi-ro, kasumi-ro-cache | 16 | 269.31 / 644.57 / 797.29 | 455.87 / 667.44 / 802.78 |

| Write (one `upsertMany` per block) | phase | per-block median ms | p95 ms | p99 ms | blocks/s (median round) | CPU ms/block: JS thread / process | total s (median, min-max over rounds) | close ms (median) |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| Kasumi, WAL synced per commit (default; matched-durability phase) | matched durability | 7.37 | 24.6 | 52.0 | 86.1 | 0.51 / 0.53 | 190.3 (190.3-190.3) | 0.62 |
| RocksDB, WAL synced per transaction | matched durability | 7.50 | 27.3 | 63.0 | 79.7 | 0.57 / 0.74 | 205.5 (205.5-205.5) | 796 |
| Kasumi as deployed: WAL synced per commit | deployed settings | 12.8 | 44.9 | 98.4 | 48.5 | 0.57 / 0.59 | 338.0 (338.0-338.0) | 0.96 |
| RocksDB as deployed (no WAL sync) | deployed settings | 0.31 | 13.3 | 37.2 | 297.7 | 0.26 / 0.39 | 55.0 (55.0-55.0) | 219 |
| Kasumi as deployed: WAL synced per commit (solo process) | solo | 10.5 | 43.8 | 93.0 | 58.2 | 0.52 / 0.54 | 281.5 (281.5-281.5) | 0.62 |
| Kasumi, opt-in interval durability (solo process) | solo | 0.09 | 0.36 | 6.94 | 2490.8 | 0.11 / 0.14 | 6.6 (6.6-6.6) | 0.68 |
| RocksDB as deployed: no WAL sync (solo process) | solo | 0.25 | 5.61 | 14.5 | 766.3 | 0.20 / 0.29 | 21.4 (21.4-21.4) | 103 |

Of the durable RocksDB per-block time, the harness WAL synchronization took median 6.77 ms, p95 21.1 ms (rotations per round: 0).

Kasumi interval durability (1000 ms), solo process at full speed: acknowledged commits not yet durable, sampled after every commit: median 1175, p95 2425, max 2852; at the end of each round 1499, made durable by flushWrites() in median 9.43 ms. Observed time from acknowledgement to durable (an upper bound, looked for after every commit in the process): median 489 ms, p95 957 ms, max 1027 ms.

| Paired 64-block windows: time of first / time of second | median | min | p95 | max | first slower in |
|---|---:|---:|---:|---:|---:|
| kasumi / rocks | 0.94 | 0.10 | 1.38 | 12.52 | 92/256 |
| rocks / kasumi | 1.06 | 0.08 | 1.56 | 10.51 | 164/256 |
| kasumi-deployed / rocks-nosync | 16.45 | 0.19 | 82.77 | 442.12 | 255/256 |
| rocks-nosync / kasumi-deployed | 0.06 | 0.00 | 0.45 | 5.33 | 1/256 |

| Solo processes, per-round total time of first / second (back to back, not window-paired) | per round | median |
|---|---|---:|
| kasumi-solo / kasumi-interval | 42.80 | 42.80 |
| kasumi-solo / rocks-nosync-solo | 13.17 | 13.17 |
| rocks-nosync-solo / kasumi-interval | 3.25 | 3.25 |

| Read (after writer close) | rows | Kasumi wall median / p95 ms | RocksDB wall median / p95 ms | Kasumi / RocksDB thread CPU median ms | Kasumi CPU vs RocksDB | cold first run, Kasumi / RocksDB ms |
|---|---:|---:|---:|---:|---:|---:|
| PolkaswapNetworkBlockFeesQuery [newest 4,096 blocks] | 7 | 287 / 360 | 310 / 505 | 76.9 / 83.8 | -8% | 499 / 120 |
| PolkaswapNetworkBlockFeesQuery [all 16384 blocks] | 28 | 1082 / 1327 | 1055 / 1098 | 301 / 318 | -5% | 1086 / 734 |
| PolkaswapNetworkBlockVolumeQuery [newest 4,096 blocks] | 1 | 247 / 382 | 330 / 446 | 70.6 / 82.7 | -15% | 243 / 338 |
| PolkaswapNetworkBlockVolumeQuery [all 16384 blocks] | 4 | 1258 / 1293 | 1276 / 1339 | 295 / 331 | -11% | 1157 / 1145 |
| stats.NetworkChartGapAnchors.liveTail | 1 | 0.68 / 0.74 | 0.68 / 0.75 | 0.69 / 0.69 | -0% | 1.44 / 1.20 |
| stats.NetworkChartGapBlocks.liveTail | 437 | 62.0 / 112 | 51.8 / 143 | 33.9 / 36.5 | -7% | 139 / 223 |
| stats.NetworkChartCreationGapBlocks.liveTail | 437 | 23.8 / 47.3 | 22.2 / 66.5 | 21.2 / 21.6 | -2% | 23.6 / 24.5 |
| full scan: raw key/value (inspectCurrentSnapshot getRange) | 65541 | 106 / 293 | 76.4 / 325 | 77.9 / 75.1 | +4% | n/a |
| full scan: list('networkSnapshots') | 16384 | 190 / 384 | 213 / 341 | 158 / 149 | +6% | n/a |

| Read (as deployed: document cache 10,000 / 256 MiB, GraphQL 2 s cache bypassed) | rows | Kasumi wall median / p95 ms | RocksDB wall median / p95 ms | Kasumi / RocksDB thread CPU median ms | Kasumi CPU vs RocksDB | cold first run, Kasumi / RocksDB ms |
|---|---:|---:|---:|---:|---:|---:|
| PolkaswapNetworkBlockFeesQuery [newest 4,096 blocks] | 7 | 329 / 394 | 303 / 350 | 73.8 / 85.8 | -14% | 488 / 652 |
| PolkaswapNetworkBlockFeesQuery [all 16384 blocks] | 28 | 660 / 1072 | 730 / 1233 | 278 / 312 | -11% | 947 / 1003 |
| PolkaswapNetworkBlockVolumeQuery [newest 4,096 blocks] | 1 | 189 / 239 | 330 / 372 | 68.1 / 85.6 | -20% | 368 / 332 |
| PolkaswapNetworkBlockVolumeQuery [all 16384 blocks] | 4 | 806 / 1044 | 1771 / 1897 | 296 / 346 | -15% | 1079 / 1515 |
| stats.NetworkChartGapAnchors.liveTail | 1 | 0.93 / 1.02 | 0.84 / 0.98 | 0.94 / 0.85 | +11% | 2.33 / 3.42 |
| stats.NetworkChartGapBlocks.liveTail | 437 | 118 / 210 | 140 / 196 | 37.2 / 41.6 | -10% | 155 / 283 |
| stats.NetworkChartCreationGapBlocks.liveTail | 437 | 97.5 / 145 | 67.2 / 71.0 | 24.4 / 25.8 | -5% | 61.2 / 103 |

| Read (after maintenance) | rows | Kasumi wall median / p95 ms | RocksDB wall median / p95 ms | Kasumi / RocksDB thread CPU median ms | Kasumi CPU vs RocksDB | cold first run, Kasumi / RocksDB ms |
|---|---:|---:|---:|---:|---:|---:|
| PolkaswapNetworkBlockFeesQuery [newest 4,096 blocks] | 7 | 97.5 / 145 | 124 / 155 | 68.9 / 70.0 | -2% | 117 / 126 |
| PolkaswapNetworkBlockFeesQuery [all 16384 blocks] | 28 | 400 / 407 | 446 / 463 | 245 / 279 | -12% | 499 / 458 |
| PolkaswapNetworkBlockVolumeQuery [newest 4,096 blocks] | 1 | 109 / 149 | 92.0 / 144 | 64.0 / 69.2 | -8% | 98.1 / 127 |
| PolkaswapNetworkBlockVolumeQuery [all 16384 blocks] | 4 | 349 / 411 | 439 / 469 | 245 / 279 | -12% | 363 / 369 |
| stats.NetworkChartGapAnchors.liveTail | 1 | 0.85 / 0.85 | 0.79 / 0.85 | 0.86 / 0.79 | +8% | 1.37 / 1.31 |
| stats.NetworkChartGapBlocks.liveTail | 437 | 54.1 / 82.8 | 41.6 / 56.5 | 31.0 / 33.5 | -8% | 110 / 35.4 |
| stats.NetworkChartCreationGapBlocks.liveTail | 437 | 28.4 / 38.4 | 31.5 / 41.8 | 20.1 / 22.6 | -11% | 46.9 / 23.7 |
| full scan: raw key/value (inspectCurrentSnapshot getRange) | 65541 | 83.9 / 83.9 | 100 / 100 | 81.5 / 88.9 | -8% | n/a |
| full scan: list('networkSnapshots') | 16384 | 179 / 179 | 250 / 250 | 167 / 180 | -7% | n/a |

| Point reads (after writer close; repository.get('networkSnapshots', id)) | cold p50 / p95 / p99 µs | cold CPU µs/read | warm p50 / p95 / p99 µs | warm CPU µs/read |
|---|---:|---:|---:|---:|
| Kasumi, WAL synced per commit (default; matched-durability phase) | 18.8 / 40.0 / 151 | 22.999 | 20.2 / 36.1 / 107 | 23.766 |
| RocksDB, WAL synced per transaction | 18.5 / 43.8 / 170 | 23.329 | 19.0 / 30.7 / 106 | 22.111 |
| Kasumi writer handle with read cache | 16.1 / 29.9 / 99.2 | 19.09 | 17.5 / 25.2 / 86.3 | 19.831 |
| Kasumi read-only handle (recovery hold) | 18.3 / 37.8 / 139 | 22.548 | 20.4 / 36.8 / 115 | 23.918 |
| Kasumi read-only handle with read cache | 15.9 / 31.3 / 134 | 18.952 | 17.5 / 25.2 / 95.6 | 19.676 |

| Point reads (after writer close; storage getSync(['d', collection, id])) | cold p50 / p95 / p99 µs | cold CPU µs/read | warm p50 / p95 / p99 µs | warm CPU µs/read |
|---|---:|---:|---:|---:|
| Kasumi, WAL synced per commit (default; matched-durability phase) | n/a | n/a | 5.17 / 14.9 / 23.9 | 7.73 |
| RocksDB, WAL synced per transaction | n/a | n/a | 4.83 / 7.63 / 19.1 | 5.684 |
| Kasumi writer handle with read cache | n/a | n/a | 4.00 / 5.58 / 9.46 | 4.525 |
| Kasumi read-only handle (recovery hold) | n/a | n/a | 5.17 / 15.0 / 25.1 | 7.735 |
| Kasumi read-only handle with read cache | n/a | n/a | 3.96 / 5.46 / 8.58 | 4.436 |

| Point reads (after maintenance; repository.get('networkSnapshots', id)) | cold p50 / p95 / p99 µs | cold CPU µs/read | warm p50 / p95 / p99 µs | warm CPU µs/read |
|---|---:|---:|---:|---:|
| Kasumi, WAL synced per commit (default; matched-durability phase) | 19.1 / 35.8 / 97.4 | 22.616 | 18.8 / 33.7 / 84.5 | 21.978 |
| RocksDB, WAL synced per transaction | 18.1 / 33.6 / 102 | 21.568 | 17.3 / 28.5 / 93.0 | 20.046 |
| Kasumi writer handle with read cache | 16.0 / 27.8 / 89.8 | 18.837 | 15.5 / 23.8 / 79.4 | 17.953 |
| Kasumi read-only handle (recovery hold) | 19.2 / 35.0 / 102 | 22.45 | 19.2 / 34.6 / 103 | 22.32 |
| Kasumi read-only handle with read cache | 15.9 / 24.5 / 63.7 | 18.353 | 15.8 / 23.4 / 74.9 | 17.982 |

| Point reads (after maintenance; storage getSync(['d', collection, id])) | cold p50 / p95 / p99 µs | cold CPU µs/read | warm p50 / p95 / p99 µs | warm CPU µs/read |
|---|---:|---:|---:|---:|
| Kasumi, WAL synced per commit (default; matched-durability phase) | n/a | n/a | 5.88 / 15.6 / 23.6 | 8.2 |
| RocksDB, WAL synced per transaction | n/a | n/a | 5.13 / 7.88 / 26.0 | 6.088 |
| Kasumi writer handle with read cache | n/a | n/a | 4.21 / 5.63 / 11.5 | 4.719 |
| Kasumi read-only handle (recovery hold) | n/a | n/a | 5.88 / 15.8 / 27.0 | 8.289 |
| Kasumi read-only handle with read cache | n/a | n/a | 4.17 / 5.54 / 9.67 | 4.646 |

| Disk, allocated (logical), median over rounds | writer open | after close | after maintenance |
|---|---:|---:|---:|
| Kasumi, WAL synced per commit (default; matched-durability phase) | 1196 KiB (1123 KiB) | 1196 KiB (1123 KiB) | 600 KiB (590 KiB) |
| RocksDB, WAL synced per transaction | 10316 KiB (10275 KiB) | 6376 KiB (6354 KiB) | 6544 KiB (6511 KiB) |
| Kasumi as deployed: WAL synced per commit | 1196 KiB (1123 KiB) | 1196 KiB (1123 KiB) | n/a |
| RocksDB as deployed (no WAL sync) | 10316 KiB (10275 KiB) | 6376 KiB (6354 KiB) | 6460 KiB (6434 KiB) |
| Kasumi as deployed: WAL synced per commit (solo process) | 1196 KiB (1123 KiB) | 1196 KiB (1123 KiB) | n/a |
| Kasumi, opt-in interval durability (solo process) | 1136 KiB (1123 KiB) | 1136 KiB (1123 KiB) | n/a |
| RocksDB as deployed: no WAL sync (solo process) | 10320 KiB (10275 KiB) | 6376 KiB (6354 KiB) | n/a |

| Maintenance | operation | samples | median ms | min-max ms | sync() after, median ms | open / close median ms |
|---|---|---:|---:|---:|---:|---:|
| Kasumi, WAL synced per commit (default; matched-durability phase) | LiveDatabase.checkpoint() | 3 | 69.6 | 37.3-70.0 | n/a | 8.71 / 0.03 |
| RocksDB, WAL synced per transaction | flushSync() + compactSync() | 3 | 52.9 | 50.7-58.2 | n/a | 59.4 / 6.66 |
| RocksDB as deployed (no WAL sync) | flushSync() + compactSync() | 3 | 45.7 | 44.7-60.7 | n/a | 71.4 / 6.34 |
| Kasumi checkpoint under interval durability, then sync() | LiveDatabase.open(dir, {durability: "interval"}).checkpoint(), then sync() | 3 | 50.9 | 31.7-57.3 | 20.2 | 7.85 / 0.15 |

- In the point phases, process RSS (all five engines) was 371–376 MiB after
  open and 395–399 MiB after the reads.
- At this size, a Kasumi handle without the read cache no longer serves every
  point read from its small bounded cache: warm storage p95 is 14.9 µs against
  RocksDB's 7.63 µs. With the 8 MiB read cache, it is 5.58 µs. This is the one
  measure where the read cache changed the outcome.
- First responses and scan digests were identical between engines, as at 4,096 blocks.

### Earlier provisional run: first snapshot, addon `9f6ed075…` (4,096 blocks, 3 rounds)

The same harness and adapter release (`10a00b1`) ran from 02:00 to 03:01 on 28
November. It used the first `kasumi-live-node` snapshot: `cc24334c` plus that
repository's uncommitted work as of 27 November 22:24, diff SHA-256
`cfa3e395…abc4`. Its addon SHA-256 is
`9f6ed075ff63fc4d57f68ed6414c1f3ae0d688f226fefa081d29d3ec327d4ec7`. Its authors
reported three defects in it, listed in the repository README under "Kasumi write
durability": an acknowledgement after a recorded sync failure, a durable
watermark published after a failed write-back, and a cache that exceeds its
budget with large rows.

The full test suite ran at the same time, so the load was higher. The figures
are kept here only for comparison with WIP6. Data:
[`results/macos-arm64-4096-blocks-addon-9f6ed075-20261128.json`](results/macos-arm64-4096-blocks-addon-9f6ed075-20261128.json).
Its 16,384-block run was stopped when WIP6 arrived.

| Measure (median) | Kasumi, addon `9f6ed075…` | RocksDB `3ed713b` |
|---|---:|---:|
| Write, matched durability: per block / per round | 21.2 ms / 134.8 s | 30.3 ms / 168.5 s |
| ... paired 64-block windows, RocksDB ÷ Kasumi | 1.35 (Kasumi faster in 155/192) | |
| Write, deployed settings: per block / per round | 16.4 ms / 122.0 s | 1.07 ms / 44.4 s |
| Write, solo: per-commit / interval (1 s) / RocksDB as deployed | 23.0 / 0.10 / — ms | 1.37 ms |
| ... per round | 148.4 / 6.3 s | 63.9 s |
| Interval: unsynchronized commits after each commit, median / max | 328 / 1,100 | |
| Interval: acknowledgement to durable, median / max | 0.66 / 1.25 s | |
| Point read `repository.get`, cold p50 / p95 / p99 | 17.4 / 35.8 / 388 µs | 19.8 / 79.7 / 1,453 µs |
| ... warm p50 / p95 / p99 | 16.7 / 27.0 / 206 µs | 18.8 / 34.6 / 506 µs |
| GraphQL main-thread CPU, five queries | 7–11% less | |
| Raw full scan: CPU / wall | 20.9 / 267 ms | 20.8 / 171 ms |
| `list()`: CPU / wall | 41.8 / 431 ms | 42.5 / 492 ms |
| Checkpoint vs flush + compact, 9 samples | 160 ms | 70 ms |
| Disk after close / after maintenance | 452 / 156 KiB | 1,656 / 1,824 KiB |

### What changed in the method

The harness is the same as in the first measurement: the real repository and
resolvers, the verified 4,096-block fixture, F_FULLFSYNC parity for RocksDB, and
byte-identical GraphQL responses and scan digests checked between engines. The
changes:

- **Kasumi runs through the Kasumi-only release.** Its `KasumiRepository`,
  `KasumiStorage`, resolvers and GraphQL instance come from a pinned worktree of
  this branch (`--kasumi-release`), checked against `git show <commit>` for six
  key sources. RocksDB still runs through `3ed713b`'s `RocksRepository`.
- **Write phases, each in a fresh child process:**
  - *Matched durability:* Kasumi (per-commit, the default) and RocksDB with its
    WAL synced per transaction, alternating in 64-block windows.
  - *Deployed settings:* Kasumi as deployed and RocksDB as deployed, alternating
    in 64-block windows. These are the deployed WAL settings only. Like every
    write phase, this one runs with the repository document cache off on both
    engines. The deployed services keep it on (10,000 documents, 256 MiB), and
    it adds the estimation and cloning of every changed document to each
    write. The deployed Stats writer sets no `KASUMI_*` option, so
    "Kasumi as deployed" is per-commit sync, strict recovery and no read cache.
    The deployed RocksDB hold used `@harperfast/rocksdb-js` 2.4.0 defaults:
    `sync=false` and uncompressed SSTs.
  - *Solo:* Kasumi as deployed, Kasumi with the opt-in interval durability, and
    RocksDB as deployed, each alone in its own process, back to back in an order
    that rotates per round. The interval writer's background `F_FULLFSYNC`
    would otherwise land in, and be charged to, another engine's window. Solo
    runs are compared by per-round totals, not window by window. The interval
    run also records, after every commit, how many acknowledged commits were not
    yet durable, and when each commit was first seen durable.
- **Point reads:** `repository.get(collection, id)`, then the storage `getSync`
  under it, of every block in a fixed pseudo-random order. Keys are read in
  chunks of 64, rotating through the engines. The engines are Kasumi (writer
  handle), RocksDB, a Kasumi writer with the read cache, a Kasumi read-only
  handle (the recovery hold), and a read-only handle with the read cache. Each
  reads its own copy of the database, flushed to stable storage before the
  child opens it.
  - Pass 0 of `repository.get` is reported as "cold". It is the first
    randomized pass after open and `prepare()`, which have already read the
    indexes and metadata. The engines' block and document caches have not yet
    seen these keys, but the operating system's page cache is warm, and it
    cannot be dropped without privileges. Later passes are "warm".
  - Both caches get the same nominal 8 MiB: the RocksDB block cache and
    Kasumi's `cacheBytes`. Process RSS is recorded, but it is the sum over all
    engines in the process.
- **GraphQL, as deployed:** the timed queries are repeated with the deployed
  document cache, 10,000 documents and 256 MiB, on both engines. The schema's
  2-second connection cache is still bypassed. Cold figures in that pass are
  warmed by the earlier queries.
- **Maintenance:** Kasumi `checkpoint()` against RocksDB `flushSync()` +
  `compactSync()`, three samples per engine. Sample 0 runs on the written
  database; the others run on copies made before it. Every input is flushed
  to stable storage before any sample. "Kasumi checkpoint under interval
  durability" opens with `{durability: "interval"}`, checkpoints, which on
  macOS orders its files without waiting for the device cache, then calls
  `sync()`. Both parts are timed.
- **Load:** `uptime` is recorded before and after every phase, and the summary
  lists them.

### How to run

RocksDB is removed on this branch, so the benchmark needs two built releases:

- the **pre-removal indexer at `3ed713b`** (`--release`): its `dist/`, including
  `dist/tests/`, and `node_modules`, with `@harperfast/rocksdb-js` 2.4.0 and its
  native package for your platform;
- a **Kasumi-only release of this branch** (`--kasumi-release`) at the commit to
  measure, passed as `--kasumi-release-commit` and checked against
  `--indexer-git`. Without `--kasumi-release`, both engines run through `3ed713b`,
  and the interval, read-cache and read-only phases are skipped; that is the
  first measurement's layout.

It also needs a Kasumi Node addon (`crates/kasumi-live-node`; check that a
darwin build loads with `node -e "require('<path>')"`), the fixture from the
Kasumi repository, Node 24, and a C compiler with Node headers for `sync.c`, or
pass `--sync-addon`.

Run the script from the Kasumi-only release itself. Each phase starts the
script again as a child process, so edits in a working tree cannot reach a run
in progress.

```sh
git worktree add --detach /tmp/indexer-3ed713b 3ed713b
(cd /tmp/indexer-3ed713b && corepack yarn install --immutable && corepack yarn build)
git worktree add --detach /tmp/indexer-kasumi <commit>
ln -s "$PWD/node_modules" /tmp/indexer-kasumi/node_modules
(cd /tmp/indexer-kasumi && corepack yarn build)
export PATH=/opt/homebrew/opt/node@24/bin:$PATH   # Node 24 (the release runtime)
cd /tmp/indexer-kasumi
node docs/benchmarks/kasumi-vs-rocksdb.mjs \
  --release /tmp/indexer-3ed713b --addon /abs/path/kasumi_live_node.node \
  --fixture /path/to/kasumi/benchmarks/indexer-kv/fixtures/network-blocks-28280001-28284096.jsonl.gz \
  --work /scratch/kasumi-vs-rocksdb --out /scratch/<platform>-4096-blocks.json \
  --indexer-commit 3ed713b --indexer-git /path/to/this/repository \
  --kasumi-release /tmp/indexer-kasumi --kasumi-release-commit <commit> --kasumi-commit <kasumi sha> \
  --rounds 3 --query-iterations 15 --heavy-iterations 5 --scan-iterations 8 --warmup 2 \
  --after-maintenance-iterations 5 --point-passes 5 --maintenance-samples 3 --deployed-cache-iterations 5 \
  --interval-phases
# Scaled variant (synthetic copies of the real documents):
node docs/benchmarks/kasumi-vs-rocksdb.mjs ...same inputs... --scale 4 --rounds 1 \
  --query-iterations 8 --heavy-iterations 3 --scan-iterations 3 --warmup 1 \
  --after-maintenance-iterations 3 --point-passes 3 --maintenance-samples 3 --deployed-cache-iterations 3 \
  --interval-phases \
  --out /scratch/<platform>-16384-blocks-synthetic-4x.json
# Markdown tables from result files:
node docs/benchmarks/kasumi-vs-rocksdb.mjs --summarize /scratch/*.json
```

The interval sync interval (`--kasumi-sync-interval-ms`, default 1000) and the
read-cache budget (`--kasumi-read-cache-bytes`, default 8 MiB, equal to the
RocksDB block cache) can be changed. `--limit-blocks N` shortens the fixture for
a smoke test of the script; never report such a run.

`--interval-phases` adds the opt-in interval durability: a solo write phase and a
maintenance variant. Without it, nothing in the benchmark uses interval
durability. The 28 November runs predate the flag and ran both, which is what
the flag now selects.

The full result of a 4,096-block run is about 7.7 MB, most of it per-read point
latencies. The files under `results/` from 28 November replace each pass's
latencies with their order statistics (`latency_ns_stats`), and record the
SHA-256 of the full file (`compacted.from_sha256`). Everything in their
`summary` was computed from the full arrays.

### Caveats (second measurement)

- **Unreleased binding.** Both addons measured are uncommitted builds. The
  interval and read-cache figures are speed measurements of unreleased
  features, not evidence that they are safe.
- **macOS, not production.** Per-commit durability is `F_FULLFSYNC` here. On the
  Debian production host it is `pwritev2(RWF_SYNC)` or `fsync`, usually much
  cheaper, which narrows the gap between per-commit and interval durability, and
  between per-commit Kasumi and RocksDB as deployed. Linux was not run, for the
  reasons [given below](#linux-not-run).
- **Small, cache-resident data.** 4,096 blocks are about 2 MB of logical key and
  value data; the 16,384-block variant is about 8 MB. Everything fits every
  engine cache, though the 16,384 documents exceed the deployed 10,000-document
  repository cache. Neither the read cache, nor read-only handles, nor RocksDB's
  block cache therefore shows what it does on a multi-gigabyte database. The binding session's
  1.2-million-row read-only figures are a better guide there.
- **Interval loss figures are first-observed upper bounds.** Durability was
  checked after every commit, so the observation interval is the time between
  commits. That is usually well under a millisecond, but one commit took 792 ms.
  The delay distribution covers the commits the interval made durable. The 790
  commits still pending at the three final flushes are left out.
- **Loaded host.** One-minute load ranged from 6 to 1,020 on 16 CPUs. The solo
  write processes are not paired, so their per-round ratios vary widely, for
  example 5.5× to 23× for per-commit against interval.
- **Workload scope** is as in the first measurement: BLOCK `networkSnapshots`
  only.

## First measurement (27 November 2026): both engines through `3ed713b`

Measured on 27 November 2026, before RocksDB was removed from this branch. The
question was whether "Kasumi is faster and more space efficient than RocksDB"
holds for this indexer's real workloads. This page reports every measure,
including those where Kasumi loses.

### Answer in brief (macOS arm64, heavily loaded host)

| Claim | Holds? | Measured (4,096 real BLOCK documents, 3 rounds) |
|---|---|---|
| Kasumi writes faster, same durability | **Yes** | Per-block median 16.2 ms vs 27.0 ms. Kasumi won every round (138 s vs 183 s median per 4,096 blocks) and 161 of 192 paired 64-block windows. |
| Kasumi writes faster than RocksDB as deployed | **No** | The deployed RocksDB binding does not sync its WAL per transaction. It took 6.45 ms per block (median) and 76 s per round, so Kasumi was about 1.8x slower. Kasumi's extra time pays for a durable acknowledgement of every block. |
| Kasumi reads faster | **No** | GraphQL queries used 2–9% more CPU on Kasumi. Wall-clock medians ranged from 23% faster (one tiny query) to 23% slower. A raw full scan used 2.2x the CPU and took about 2x as long. `list()` was roughly equal (+6% CPU). |
| Kasumi uses less disk | **Yes, but see caveat** | After writer close: 452 KiB vs 1,656 KiB (3.7x less). After explicit maintenance: 156 KiB vs 1,748 KiB (11x less). The deployed RocksDB writes **uncompressed** SST files (`compression=kNoCompression`), while Kasumi writes LZ4 blocks, so much of the difference comes from configuration rather than engine design. |
| Open, close, maintenance | Mixed | Kasumi opened faster (159 ms vs 487 ms median repository open) and closed much faster (0.6 ms vs 329 ms). Explicit maintenance took about the same time at 4,096 blocks: Kasumi `checkpoint()` 99 ms vs RocksDB `flushSync()+compactSync()` 107 ms. At 16,384 blocks Kasumi was 7x slower (1.4 s vs 0.2 s). |

The synthetic 4x run (16,384 blocks, one round) gave the same direction for
every result:

- Durable writes: Kasumi was faster, 400 s vs 510 s.
- RocksDB as deployed was faster than Kasumi, 215 s vs 400 s.
- Disk: Kasumi used 1.2 MiB vs 6.2 MiB after close.
- Reads: Kasumi was 0–17% slower on queries and `list()` in CPU time. The raw
  scan took 2.4x the CPU and 3.4x the wall time.

See [Scaled variant](#scaled-variant-16384-blocks-synthetic) for details.
Linux was not run; [the reason is explained below](#linux-not-run).

### What is measured

Both engines are driven through the **real repository and resolvers of indexer
commit `3ed713b`**. For each engine the benchmark constructs
`new RocksRepository(config)` with `storageEngine: 'rocksdb'` or
`storageEngine: 'kasumi'`. The Kasumi engine uses the production adapter
`KasumiStorage.openExisting`. Both engines are opened as writers, because this
build's Kasumi adapter has no read-only mode. Production also has the API and
the worker share one writer handle. The repository settings are those of the
`kasumi` `benchmarks/indexer-kv/application-stats.mjs` harness, applied to the
current `AppConfig`:

- Brotli document mode (format 3)
- parallelism 1
- 8 MiB block cache and 16 MiB write-buffer manager
- repository document cache disabled (`ROCKSDB_DOCUMENT_CACHE_MAX=0`, `..._MAX_BYTES=0`), so reads reach storage

Kasumi directories are created with `LiveDatabase.create(dir)` defaults: a
4 MiB write buffer and LZ4 blocks. GraphQL runs through
`graphql({schema: createSchema({...config, graphqlCacheTtlMs: 0}), ...})`.
The schema's 2-second connection cache is bypassed; otherwise repeated
queries would never reach storage.

The data is the verified fixture
`kasumi/benchmarks/indexer-kv/fixtures/network-blocks-28280001-28284096.jsonl.gz`
(uncompressed SHA-256 `7dc977b5…3dd`). It holds 4,096 consecutive finalized
network BLOCK snapshots, heights 28,280,001–28,284,096. Each primary document
is decoded with the release's `decodeRocksDocument` and written with
`upsertMany`. All 4,096 documents serialize below the indexer's 1,024-byte
Brotli threshold, so Brotli never actually compresses one.

1. **Writes.** One `repository.upsertMany([document])` per block, timed
   per block. Every phase runs in a fresh child process with fresh databases.
   - The durable Kasumi and durable RocksDB writers share one process and
     alternate in 64-block windows. The first writer alternates per window and
     per round, so both see the same machine load.
   - **Kasumi** syncs its WAL on every commit (`crates/kasumi-frozen-run/src/live_wal.rs`,
     `sync_durable`). On macOS that is `write` followed by `fcntl(F_FULLFSYNC)`.
     On Linux it is `pwritev2(..., RWF_SYNC)`, falling back to `fsync`. The
     benchmark checks that each block advanced Kasumi's sequence by exactly one
     commit.
   - **RocksDB, durable.** `@harperfast/rocksdb-js` 2.4.0 commits with
     RocksDB's default `sync=false`. For parity, the benchmark wraps the
     repository's `db.transaction` so the promise resolves only after the WAL
     is synced: F_FULLFSYNC on macOS, `fsync` on Linux ([`sync.c`](sync.c),
     copied unchanged from `kasumi/benchmarks/indexer-kv`). Unlike
     `rocks-durable.mjs`, the helper follows WAL rotation. If the active WAL
     did not grow, and on every 64th acknowledgement as a check, it lists the
     directory. After a memtable switch it syncs the previous WAL descriptor,
     every newer WAL and the directory. A self-test with a 1 MiB write buffer
     manager recorded 299 rotations in 300 transactions and found every
     acknowledged write.
   - **RocksDB as deployed** (no WAL sync) runs alone in its own process. Two
     RocksDB instances in one process would share the binding's global block
     cache and write-buffer manager.
   - Also recorded: close time, footprint before and after close, and the time
     spent in the harness's own WAL sync.
2. **Reads.** Run on freshly reopened databases, with both engines open in one
   process and alternating per iteration.
   - Timed queries:
     - The wallet's pinned `PolkaswapNetworkBlockFeesQuery` and
       `PolkaswapNetworkBlockVolumeQuery`, from `tests/pinned-network-volume-fixture.ts`.
     - The frontend BLOCK queries in `tests/fixtures/stats-backlog/frontend-queries.json`
       that return data for this slice: `stats.NetworkChartGapAnchors.liveTail`,
       `stats.NetworkChartGapBlocks.liveTail` and `stats.NetworkChartCreationGapBlocks.liveTail`.
       `$NOW` is the newest indexed timestamp, and `$NOW_HOUR` is the start of its UTC hour.
   - Paginated queries follow `endCursor` until `hasNextPage` is false.
   - Every query is checked against the fixture, independently of either
     engine. Both engines must return byte-identical responses.
   - Dropped, after checking that they return no rows on this BLOCK-only slice:
     `stats.NetworkChartCreationFlows.current/previous`, `stats.NetworkTvlQuery`,
     `stats.NetworkChartFlows.current/previous` (all HOUR), and the pinned HOUR
     `PolkaswapNetworkVolumeQuery` and `PolkaswapNetworkFeesQuery`.
   - The first execution after open is reported separately as "cold". Timed
     iterations follow warm-up. Wall time and main-thread CPU time
     (`process.threadCpuUsage`) are both recorded. Kasumi does all its work on
     the calling thread, and both engines' read paths run on the JS thread.
3. **Full scans.** (a) A raw iteration of every key/value through the
   repository's storage, `repository.inspectCurrentSnapshot(db => db.getRange())`.
   (b) `repository.list('networkSnapshots')`. Row counts and SHA-256 digests of
   the decoded rows must match between engines, including the as-deployed
   RocksDB database.
4. **Disk.** Allocated bytes (sum of `st_blocks*512`) and logical bytes
   (`st_size`) over all regular files, measured with the writer open, after
   close, and after explicit maintenance:
   - RocksDB: `flushSync()` and `compactSync()`
   - Kasumi: `checkpoint()`

   Open, maintenance and close are timed separately. RocksDB's own info `LOG`
   files are included and also reported separately.
5. **Scale.** The real documents re-keyed into consecutive synthetic copies,
   shifting id, blockHeight and timestamp consistently. Each copy keeps the
   real document shapes. The pinned queries then use the newest 4,096 blocks,
   and also the full range at fewer iterations.

The result JSON records the following:

- Node version, platform, CPU and memory
- the indexer commit, and a check that six key source files in the release equal `git show 3ed713b:…`
- SHA-256 of the release's `dist` modules
- the Kasumi commit and addon SHA-256
- the rocksdb-js version, bundled RocksDB version and native binary SHA-256
- the sync addon SHA-256 and script SHA-256
- the persisted RocksDB `OPTIONS` compression settings
- `uptime` load averages at the start and end of every phase and round
- every raw per-block latency, per-window time, per-iteration read time, footprint and file list

### How it was run

RocksDB is removed on this branch, so the benchmark needs a **built
pre-removal indexer at commit `3ed713b`**: its `dist/` (including
`dist/tests/`) and `node_modules`, with `@harperfast/rocksdb-js` 2.4.0 and its
native package for your platform. It also needs a Kasumi Node addon
(`crates/kasumi-live-node`; see its README), the fixture from the Kasumi
repository, Node 24, and a C compiler with Node headers for `sync.c` (or pass
`--sync-addon`).

```sh
git worktree add /tmp/indexer-3ed713b 3ed713b
(cd /tmp/indexer-3ed713b && corepack yarn install --immutable && corepack yarn build)
export PATH=/opt/homebrew/opt/node@24/bin:$PATH   # Node 24 (the release runtime)
node docs/benchmarks/kasumi-vs-rocksdb.mjs \
  --release /tmp/indexer-3ed713b \
  --addon /abs/path/kasumi_live_node.node \
  --fixture /path/to/kasumi/benchmarks/indexer-kv/fixtures/network-blocks-28280001-28284096.jsonl.gz \
  --work /scratch/kasumi-vs-rocksdb --out docs/benchmarks/results/<platform>-4096-blocks.json \
  --rounds 3 --query-iterations 15 --scan-iterations 8 --warmup 2 --after-maintenance-iterations 5 \
  --indexer-commit 3ed713b --indexer-git . --kasumi-commit <kasumi sha>
# Scaled variant (synthetic copies of the real documents):
node docs/benchmarks/kasumi-vs-rocksdb.mjs ...same inputs... --scale 4 --rounds 1 \
  --query-iterations 8 --heavy-iterations 3 --scan-iterations 3 --warmup 1 \
  --out docs/benchmarks/results/<platform>-16384-blocks-synthetic-4x.json
# Markdown tables from result files:
node docs/benchmarks/kasumi-vs-rocksdb.mjs --summarize docs/benchmarks/results/*.json
```

The benchmark creates its databases in a new private subdirectory of `--work`
and removes only that subdirectory; `--out` must name a new file. (The recorded
results were produced before this file handling was tightened; the measured
workloads are unchanged.) On a quiet
machine, use more rounds and iterations.

### Results: macOS (Darwin 27.2.0), Apple M4 Max, 16 CPUs, 128 GiB, APFS, Node 24.22.3

Inputs:

- indexer `3ed713b`; the release's sources match the commit
- Kasumi `b94980a3` (addon SHA-256 `2bcbea3e…1b81`)
- `@harperfast/rocksdb-js` 2.4.0, bundled RocksDB 11.1.2

The host was extremely loaded by unrelated work throughout. Load averages ran
from 540 to 940 on 16 CPUs (1-minute averages, recorded at every phase
boundary). The two runs took 75 minutes in total. Wall-clock read times are
therefore about 20x the CPU time they consume. Treat wall-clock
medians as noisy, and compare the CPU columns and the paired write ratio first.

#### 4,096 real blocks, 3 rounds ([`results/macos-arm64-4096-blocks.json`](results/macos-arm64-4096-blocks.json))

Writes are pooled over 3 × 4,096 blocks. The total is the per-round sum of
per-block latencies (median, with min–max over rounds).

| Write: one `upsertMany` per block | Per-block median | p95 | p99 | Total per round | Close (median, min–max) |
|---|---:|---:|---:|---:|---:|
| Kasumi (WAL synced per commit) | **16.2 ms** | 98.5 ms | 225 ms | **138.1 s** (104.2–142.2) | 0.58 ms (0.44–100) |
| RocksDB, WAL synced per transaction | 27.0 ms | 119 ms | 237 ms | 182.9 s (141.7–190.5) | 329 ms (158–542) |
| RocksDB as deployed (no WAL sync) | **6.45 ms** | 81.2 ms | 173 ms | **76.1 s** (66.7–99.6) | 114 ms (56–306) |

- Paired windows (RocksDB durable time ÷ Kasumi time per 64-block window):
  median **1.40**, min 0.37, p95 2.73, max 4.07. Kasumi was faster in 53/64,
  55/64 and 53/64 windows, and won every round. Per-round ratio medians were
  1.49, 1.37 and 1.34.
- In the durable RocksDB writer, the harness's WAL sync took a median of
  10.8 ms per block (p95 42.7 ms). No WAL rotated at this size.
- **Kasumi loses to RocksDB as deployed by about 1.8x** on per-round ingest
  (138 s vs 76 s) and by 2.5x on median per-block latency. RocksDB's deployed
  mode acknowledges before the WAL reaches stable storage. Kasumi does not.

Reads on the freshly reopened databases after writer close used 45 timed
iterations per engine and query (15 per round × 3), and 24 per scan. "CPU" is
main-thread CPU time.

| Read | Rows | Kasumi wall median / p95 | RocksDB wall median / p95 | Kasumi / RocksDB CPU median | Kasumi CPU vs RocksDB |
|---|---:|---:|---:|---:|---:|
| `PolkaswapNetworkBlockFeesQuery`, all 4,096 blocks | 7 | 3,054 / 5,386 ms | 2,574 / 5,937 ms | 121 / 112 ms | +8% |
| `PolkaswapNetworkBlockVolumeQuery`, all 4,096 blocks | 1 | 2,525 / 3,909 ms | 2,136 / 3,986 ms | 115 / 106 ms | +9% |
| `stats.NetworkChartGapAnchors.liveTail` | 1 | 11.3 / 276 ms | 14.7 / 273 ms | 1.95 / 1.79 ms | +9% |
| `stats.NetworkChartGapBlocks.liveTail` (5 pages) | 435 | 1,009 / 3,128 ms | 822 / 2,879 ms | 48.1 / 46.8 ms | +3% |
| `stats.NetworkChartCreationGapBlocks.liveTail` (5 pages) | 435 | 907 / 3,958 ms | 898 / 4,597 ms | 38.3 / 37.6 ms | +2% |
| Full scan, raw key/values (`inspectCurrentSnapshot` `getRange`) | 16,389 | 1,269 / 3,002 ms | **650** / 1,428 ms | 61.5 / **27.4** ms | **+124%** |
| Full scan, `list('networkSnapshots')` | 4,096 | 1,661 / 3,159 ms | 1,617 / 3,090 ms | 63.4 / 59.6 ms | +6% |

- Reads after explicit maintenance, from 15 iterations per query and 9 per
  scan, kept the same pattern:
  - Kasumi used −2% to +20% CPU on the block queries. The volume query was
    133 vs 111 ms. The tiny anchors query was 1.78 vs 1.09 ms.
  - The raw scan used 65.0 vs 27.0 ms CPU (2.4x).
  - `list()` used 67.5 vs 59.6 ms.
  - Two wall medians favored Kasumi: the fees query (1,683 vs 1,833 ms) and
    `list()` (1,442 vs 1,567 ms). The others favored RocksDB.
- Cold first query after open (median of 3): the fees query took 2,878 ms on
  Kasumi vs 1,557 ms on RocksDB, and the volume query 4,338 vs 2,402 ms. The
  liveTail block queries were 1,409 vs 1,765 ms and 822 vs 1,188 ms. Each cell
  has only 3 samples on a starved CPU.
- Minimum wall times show that the raw scan is not only CPU: RocksDB's fastest
  scan took 21 ms and Kasumi's 398 ms. The likely cause is how blocks are
  loaded. Kasumi loads each block with `pread`, checks its SHA-256 digest and
  decompresses LZ4 (`crates/kasumi-frozen-run/src/read.rs`). RocksDB's 1.6 MB
  of uncompressed blocks fit in its 8 MiB in-process block cache. Each system
  call also gives an oversubscribed scheduler another chance to preempt the
  thread.
- Repository open plus `prepare()` on reopen (median of 3): Kasumi
  159 + 38 ms, RocksDB 487 + 21 ms.
- In every round, all GraphQL responses were byte-identical between the two
  engines. Raw-scan digests (16,389 rows) and `list()` digests (4,096
  documents) also matched the as-deployed RocksDB database.

| Disk (median over 3 rounds; identical in every round) | Writer open | After close | After maintenance | Maintenance (open + op + close) |
|---|---:|---:|---:|---:|
| Kasumi | 452 KiB | **452 KiB** | **156 KiB** | 44 + 99 + 0.05 ms |
| RocksDB, durable | 3,148 KiB | 1,656 KiB | 1,748 KiB | 413 + 107 + 44 ms |
| RocksDB, as deployed | 3,148 KiB | 1,656 KiB | 1,744 KiB | 325 + 73 + 61 ms |

These are allocated bytes. Logical bytes were similar: Kasumi 441 KiB and
148 KiB, RocksDB 1,633 KiB and 1,719 KiB.

- RocksDB's info `LOG` files account for 52 KiB of its after-close footprint
  and 136 KiB after maintenance. Each open writes another log. Without them,
  RocksDB holds 1,604 KiB after close and 1,612 KiB after maintenance: one
  1.6 MB SST plus metadata. Compaction has nothing to reclaim.
- After close, Kasumi holds a 124 KB sorted run and a 328 KB WAL. The run came
  from one inline flush at sequence 3,335, when the 4 MiB write budget was
  reached. The WAL holds the remaining blocks. `checkpoint()` folds both into
  one 151 KB run.
- RocksDB's persisted `OPTIONS` say `compression=kNoCompression` and
  `bottommost_compression=kDisableCompressionOption`. The indexer's
  `RocksDatabase.open` options set no SST compression. Kasumi's run is LZ4. This is a Kasumi advantage in the
  indexer as built, but **not an engine-level comparison**. RocksDB with LZ4 or
  ZSTD would shrink substantially. This benchmark did not measure that.

#### Scaled variant (16,384 blocks, synthetic)

[`results/macos-arm64-16384-blocks-synthetic-4x.json`](results/macos-arm64-16384-blocks-synthetic-4x.json)
covers one round at four times the base size:

- Blocks 1–4,096 are the real fixture.
- Blocks 4,097–16,384 are **synthetic** copies: the real document shapes and
  values, with id, blockHeight and timestamp shifted consistently.

The pinned queries ran over the newest 4,096 blocks (8 iterations) and over all
16,384 blocks (3 iterations). Scans ran 3 iterations. With a single round, the
spread shown is within-run only.

| Write: one `upsertMany` per block | Per-block median | p95 | p99 | Total | Close |
|---|---:|---:|---:|---:|---:|
| Kasumi (WAL synced per commit) | **13.9 ms** | 66.1 ms | 168 ms | **400 s** | 1.3 ms |
| RocksDB, WAL synced per transaction | 21.1 ms | 83.8 ms | 174 ms | 510 s | 269 ms |
| RocksDB as deployed (no WAL sync) | **2.14 ms** | 56.2 ms | 132 ms | **215 s** | 438 ms |

- Paired windows: median ratio 1.31, min 0.18, p95 2.32, max 6.49. Kasumi was
  faster in 197 of 256 windows.
- Per-block medians by 4,096-block quarter:
  - Kasumi: 12.9, 13.6, 14.1, 15.3 ms
  - RocksDB durable: 17.8, 20.6, 23.9, 23.3 ms
- The harness's WAL sync took a median of 10.4 ms per block.
- **No WAL rotated at 16,384 blocks either.** RocksDB kept the whole
  ~10 MB WAL and memtable until close. The rotation-following sync path was
  exercised only by the self-test described above.
- Against RocksDB as deployed, Kasumi was again about 1.9x slower in total.

| Read, after writer close | Rows | Kasumi wall median / p95 | RocksDB wall median / p95 | Kasumi / RocksDB CPU median |
|---|---:|---:|---:|---:|
| `PolkaswapNetworkBlockFeesQuery`, newest 4,096 | 7 | 2,578 / 3,672 ms | 2,565 / 3,600 ms | 115 / 108 ms (+6%) |
| `PolkaswapNetworkBlockFeesQuery`, all 16,384 | 28 | 11,483 / 13,227 ms | 10,622 / 13,095 ms | 496 / 432 ms (+15%) |
| `PolkaswapNetworkBlockVolumeQuery`, newest 4,096 | 1 | 1,905 / 7,537 ms | 2,091 / 5,211 ms | 111 / 106 ms (+5%) |
| `PolkaswapNetworkBlockVolumeQuery`, all 16,384 | 4 | 8,377 / 16,830 ms | 9,082 / 10,411 ms | 433 / 431 ms (0%) |
| `stats.NetworkChartGapAnchors.liveTail` | 1 | 1.69 / 166 ms | 1.71 / 65.1 ms | 1.45 / 1.36 ms |
| `stats.NetworkChartGapBlocks.liveTail` | 437 | 519 / 1,103 ms | 457 / 1,054 ms | 42.3 / 42.4 ms (0%) |
| `stats.NetworkChartCreationGapBlocks.liveTail` | 437 | 872 / 1,220 ms | 757 / 1,524 ms | 36.3 / 35.5 ms (+2%) |
| Full scan, raw key/values | 65,541 | 2,164 / 3,207 ms | **642** / 649 ms | 232 / **96** ms (**+141%**) |
| Full scan, `list('networkSnapshots')` | 16,384 | 2,657 / 3,408 ms | **1,318** / 1,393 ms | 233 / 199 ms (+17%) |

GraphQL responses were identical between the two engines. Scan and `list()`
digests were identical across all three databases. Repository open on reopen took 128 ms for Kasumi and 557 ms for
RocksDB.

| Disk (allocated) | Writer open | After close | After maintenance | Maintenance (open + op + close) |
|---|---:|---:|---:|---:|
| Kasumi | 1,196 KiB | **1,196 KiB** | **628 KiB** | 109 + **1,400** + 0 ms |
| RocksDB, durable | 10,320 KiB | 6,380 KiB | 6,472 KiB | 446 + **202** + 26 ms |
| RocksDB, as deployed | 10,316 KiB | 6,376 KiB | 6,464 KiB | 283 + 267 + 21 ms |

- Kasumi used 5.3x less disk after close and 10.3x less after maintenance.
  Without info logs, RocksDB holds 6,324 KiB after close and 6,332 KiB after
  maintenance: one 6.4 MB uncompressed SST.
- **Kasumi's explicit `checkpoint()` was 7x slower here:** 1.4 s vs 0.2 s, in a
  single sample. It rewrites every level into one run. RocksDB's compaction had
  only one already-flushed SST to process. At 4,096 blocks the two took about
  the same time.

### Caveats

- **Loaded host.** Load averages of 540–940 on 16 CPUs dominate wall-clock
  numbers, especially for reads. Write comparisons are paired by window to
  share the load. Read comparisons alternate engines per iteration, and their
  CPU times are less sensitive to load. Nothing here reproduces production
  latency.
- **Small dataset.** 4,096 blocks are about 2 MB of logical key/values, about
  1.6 MB in RocksDB. RocksDB kept all of it in one memtable and WAL until
  close. The 4x variant (6.4 MB in RocksDB) is still small, synthetic and run
  once, and no WAL rotated in it either. Production Pi databases are many
  gigabytes with many collections, where compaction, cache misses and
  Kasumi's tiered merges behave differently. A full 16x run was not attempted:
  the paired durable writers took 15 minutes for 16,384 blocks on this loaded
  host, so 65,536 blocks would have needed about an hour for that phase alone.
- **Durability parity is emulated** for RocksDB. Native `WriteOptions.sync`
  is not exposed by the binding, so the harness syncs the WAL from JS after
  each transaction. The harness's share of the per-block time is reported.
  Production RocksDB ran without per-transaction sync. The "as deployed" row is
  the like-for-like speed comparison with what ran, but it acknowledges blocks
  that a power loss could drop.
- **Configuration, not only engine.** RocksDB SSTs are uncompressed in this
  indexer, and Kasumi uses LZ4. Block cache and write buffer use the harness
  values (8 MiB / 16 MiB, parallelism 1), not the `AppConfig` defaults
  (512 MiB / 256 MiB, parallelism 4). With a larger block cache, RocksDB's reads would stay at
  least as cache-resident.
- **Workload scope.** These are BLOCK `networkSnapshots` only: the Stats
  write path and the frontend/wallet BLOCK reads. Other collections (history,
  accounts, pools, entitlements) and whole-worker chain processing were not
  measured. Brotli was configured but never applied, because every document is
  under 1,024 bytes.
- **One platform.** macOS APFS with F_FULLFSYNC only. An earlier Linux ext4 run
  of the Kasumi harness (`kasumi/benchmarks/indexer-kv/RESULTS.md`) used a
  different harness and is not comparable to these numbers.

### Linux: not run

`limactl list` showed two stopped VMs. `pi-backlog-rehearsal` was excluded. The
other, `taira-qualification` (16 vCPU, 64 GiB, Ubuntu 24.04 arm64), mounts no
host directories. It was not started, because a Linux run would require
downloading packages:

- `@harperfast/rocksdb-js-linux-arm64-glibc@2.4.0` is not installed in the
  release's `node_modules`, and is not in the local Yarn cache (only its
  registry metadata is cached). The npm registry would have to provide it.
- A Linux build of the Kasumi addon would need a Rust toolchain in the VM, or
  a cross-linker and sysroot on the host. Neither was verified as present, and
  the VM's Node version is unknown without booting it.
- Booting a 64 GiB VM on a host at load 600–900 would also have disturbed the
  macOS measurements.

### Files

- [`kasumi-vs-rocksdb.mjs`](kasumi-vs-rocksdb.mjs): the benchmark, run by an
  orchestrator that starts per-phase child processes, plus `--summarize`
- [`sync.c`](sync.c): the F_FULLFSYNC/fsync Node addon, copied from `kasumi/benchmarks/indexer-kv/sync.c`
- [`results/macos-arm64-4096-blocks.json`](results/macos-arm64-4096-blocks.json): 3 rounds, all raw data
- [`results/macos-arm64-16384-blocks-synthetic-4x.json`](results/macos-arm64-16384-blocks-synthetic-4x.json): 1 round, all raw data
- [`results/macos-arm64-4096-blocks-wip6-20261128.json`](results/macos-arm64-4096-blocks-wip6-20261128.json): second measurement, WIP6, 3 rounds (point latencies compacted)
- [`results/macos-arm64-16384-blocks-synthetic-4x-wip6-20261128.json`](results/macos-arm64-16384-blocks-synthetic-4x-wip6-20261128.json): second measurement, WIP6, scaled variant, 1 round (point latencies compacted)
- [`results/macos-arm64-4096-blocks-addon-9f6ed075-20261128.json`](results/macos-arm64-4096-blocks-addon-9f6ed075-20261128.json): second measurement's earlier run with the first snapshot (point latencies compacted)
