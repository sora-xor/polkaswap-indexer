# Stats finalized-backlog catch-up

In canonical Stats mode the finalized-head drain indexes each block with a
serial complete derived-state refresh, which keeps the public core checkpoint
coherent. On Pi that refresh costs about 4 s per block against a 6 s block time.
After the 2.3-hour startup backfill on 15 November 2026, the remaining 1,185
blocks drained at 0.241 blocks/s against about 0.15 new blocks/s and needed a
graceful restart. A restart drains through the startup backfill path at about
4.4 blocks/s ([restoration report](reports/runtime-141-restoration-20261115.md#catch-up)).

The drain now switches to that backfill path itself while it is far behind, and
returns to one complete refresh per block once it has caught up.

## Behaviour

`CHAIN_STATS_BACKLOG_THRESHOLD_BLOCKS` (default `64`, `0` disables it, at most
`1,000,000`) applies only when a Stats admission is configured. Legacy and full
recovery workers are unchanged. Programmatic worker configurations without the
field keep the serial drain.

When more than the threshold of finalized blocks await indexing, the drain runs
one backlog session (`drainStatsBacklog` in `src/worker/chain.ts`):

1. It rebuilds the rolling network windows from the stored BLOCK rows once,
   with the startup checks (`initializeNetworkBackfillWindows`: boundary anchor,
   contiguous heights, bounded scans).
2. It indexes every block through `indexFetchedBlock` with the startup backfill
   options: `refreshDerivedState: false`, the shared windows,
   `flushNetworkAggregates` on the session's target block and
   `retireExpiredNetworkBlocks` on batch multiples and the target. Stats mode
   pins snapshot retention to `all`, so retirement does nothing. Each block uses
   the same exact parent valuation state as the serial drain.
3. Blocks finalized during the session extend its target, up to 3,600 blocks per
   session (`STATS_BACKLOG_SESSION_MAX_BLOCKS`). When it reaches the target, it
   reads the indexable finalized head once more, because an archive-backed worker
   otherwise learns new heads only between drains. At the bound it stops extending:
   it publishes the core and the drain starts a new session if the backlog still
   exceeds the threshold, so the core is published at least once per 3,600 blocks
   even when blocks arrive as fast as the session indexes them.
4. When no further block is pending, it runs the startup maintenance refresh
   (`runStartupMaintenance`), the complete refresh with snapshots and forced
   reconciliation that startup runs after its backfill. That refresh publishes
   the verified core at the drained checkpoint.

The drain then continues with one serial complete refresh per block.

### Publication obligation

Every Stats commit, serial or in a session, records the checkpoint whose verified
core is not yet published (`statsCoreRefreshOwed`) and whether its refresh owes
snapshots: a session or startup backfill block always does, a serial block on its
snapshot interval does, and an unpublished earlier checkpoint carries its
requirement forward. Only a successful complete refresh at that checkpoint clears
it. The serial refresh takes over owed snapshots, so a failed closing refresh is
never downgraded to a refresh without snapshots. `publishOwedStatsCore` publishes
the current checkpoint with the startup maintenance refresh when snapshots are
owed and with the serial complete refresh otherwise.

## What stays the same

- **Atomic per-block commits.** Each block's BLOCK row, history, events, hourly
  asset closes, `chainState`, Stats cursor (account-creation coverage, public
  Burn activity, TONSWAP campaign digest) and `ready: false` reconciliation
  marker are still written in one transaction. `restrictStatsRecoveryWrites`
  validates every transaction as before. The target's flushed aggregate rows
  join that block's transaction.
- **Core checkpoint coherence.** Core reads need a `ready: true` receipt at
  exactly the current checkpoint. Every block commit invalidates it, and only the
  closing refresh's `verifyStatsCoreReconciliation` publishes it again. During a
  session core views are unavailable, never stale. During a serial backlog drain
  they were ready only between one refresh and the next commit, and worker
  readiness already reports `lag-exceeded` beyond
  `WORKER_READINESS_MAX_LAG_BLOCKS` (default 25).
- **Per-block values.** Stats mode reloads the exact storage state for every
  block, and per-block builders take that state explicitly. They never read the
  caches a refresh publishes, so BLOCK rows, history and events do not depend on
  the refresh cadence.
- **Entitlement guards.** Nothing changes: the write boundary,
  `entitlementsReady: false`, and no points, claims or referral rows.

## What differs inside a session

These differences match a startup backfill, and therefore the rows a graceful
restart produced on 15 November. Sessions make them more frequent than restarts:
every catch-up of more than 64 blocks has them, and each 3,600-block bound or
retried failure is another restart-like boundary.

- Network aggregate rows (`DEFAULT`, `HOUR`, `DAY`, `MONTH`) come from the
  rolling windows when a bucket closes and at each target. They carry flow
  totals and calendar flows but no stock fields such as liquidity. The serial
  path writes them from the analytics refresh every
  `CHAIN_SNAPSHOT_INTERVAL_BLOCKS` with stock fields. The closing refresh
  rewrites the current buckets with stock fields and seals completed calendar
  buckets. A bucket sampled with stock fields before the session and closed
  inside it is rewritten flow-only, so its liquidity fields are lost.
- Asset, pool and order-book chart snapshots are not sampled inside the
  session. Each hourly asset close still comes from its block's transaction
  with the same close price and `closeEvidence`. The close merges into the
  hour's existing row, so open, high, low, supply and volume fields that serial
  sampling would have written earlier in that hour are absent for hours inside
  the session.
- Derived core values that read sampled opens differ when a session crosses a
  UTC day boundary. `priceChangeDay` for assets uses the open of the current
  UTC day's snapshot row; without an earlier sample that day, the closing
  refresh writes that row, so the published daily change is measured from the
  session's end for the rest of that day. Order books take their daily open from
  order-book snapshot rows of the preceding 86,400 s
  (`src/worker/chain.ts:10854`, `:10889`), so just after midnight the closing
  refresh can still measure from a row written before midnight.
- A window rebuild replays only rows inside the rolling horizon. If a session
  (or a restart) starts within seconds of a 30-day `MONTH` bucket boundary, the
  completed bucket can be written without its `calendarFlows` completion
  evidence, which one uninterrupted backfill would have kept.

## Failures

- A block that fails stops the session after the last committed block. If that
  block's checkpoint is unpublished, the core is published there first, then the
  normal 5 s retry is scheduled. The retry starts a new session, rebuilding the
  windows from the stored rows, if the backlog still exceeds the threshold;
  otherwise it uses the serial path. A block that keeps failing does not repeat
  the publication.
- A failed closing refresh, or a failed serial refresh, is retried by the drain
  even when no further block is indexable, for example while an archive endpoint
  stays at the same head. A later block's own complete refresh takes the
  obligation over with any owed snapshots. The core stays unavailable, never
  stale, until one of them succeeds.
- A failed final head read publishes the committed session at once. The
  scheduled retry drains only to the head already known, so newer blocks wait
  for the next head notification or archive poll.
- In Stats mode, the drain started by a head notification or the archive poll
  returns at once while a retry is scheduled, so a persistent failure does not
  repeat a month-window rebuild or a complete refresh back to back. The poll
  still reads the finalized head before that check, and the retry itself drains
  to the last head already learned without reading it again
  (`src/worker/chain.ts:5257`, `:5299`, `:5308`).
- Broken retained BLOCK history (a gap, or a malformed row or boundary) fails
  closed in the window rebuild, exactly as startup would. There is no silent
  fallback to the serial path.
- A stopping worker returns between blocks; the next start's backfill continues
  from the checkpoint.

Inherited limitations, unchanged by this layer: a restart whose next block stays
unreadable fails in the startup backfill before startup maintenance can publish
the checkpoint. A positive `CHAIN_PRICE_STREAM_REFRESH_INTERVAL_BLOCKS` omits
`price` from the complete refresh, so Stats publication fails; it must stay `0`
(the default) on a Stats writer. The prefetch capacity check does not account for
two endpoints each issuing several raw reads per block; Pi uses the default
concurrency of 1.

## Observability

Log lines mark the session start (backlog, threshold, first block), progress
every `CHAIN_BATCH_SIZE` blocks, a reached bound and completion. The metrics are
`indexer_worker_stats_backlog_sessions_total`,
`indexer_worker_stats_backlog_blocks_total`, the
`indexer_worker_stats_backlog_active` gauge and the
`indexer_worker_stats_core_refresh_owed` gauge, which is 1 while a committed
checkpoint's core is unpublished. Both gauges start at 0 in Stats mode.

## Tests

`tests/chain-stats-backlog.spec.ts` (19 cases) runs the real drain,
`indexFetchedBlock`, rolling windows and Stats write guard against synthetic
finalized blocks: the threshold boundary, disabled and non-Stats
configurations, the switch-over and return to serial refreshes, target
extension, block failures, stop, the startup backfill and serial equivalences,
core publication only by the closing refresh, the publication obligation
(closing and successor refresh failures at a static head, a persistently failing
later block, a failed serial refresh before a failing block), the session bound,
the gauges and the retry backoff (5 s retries advanced with fake timers).

`tests/chain-stats-backlog-layer.spec.ts` (7 cases) uses
`tests/chain-stats-backlog-fixture.ts`: blocks with signed transfers and account
creations, outgoing, failed and incoming Ethereum bridge requests settled
through the real `ethereumSettlement`, plain and TONSWAP-marked XOR burns and a
re-hosted mainnet bridge block, with the real account-creation and public Burn
prefix loaders. It shows bridge history equal across a session, the serial drain
and the startup backfill (including the settlement reads' block hashes),
atomic per-block commits with their coverage, a rejected block transaction that
leaves nothing behind, the static-head retry through the real complete refresh,
the frontend's exact queries during catch-up
(`tests/fixtures/stats-backlog/frontend-queries.json`, extracted from
`polkaswap-exchange-web`) and startup-backfill equivalence over content-rich
blocks. Synthetic rows are not qualification evidence.

The catch-up readiness case derives the core-gated reads from a separate serial
run, observed after a commit and before its refresh, and requires the same
non-empty set at every session checkpoint. It catches a session-specific
regression, not one shared by both paths in the resolvers, and the seed holds no
earlier published price row that a stale fallback could serve.

**Timeouts.** The readiness case costs 1.1–2.1 s of CPU, and the other layer
cases cost at most 0.65 s. With vitest's 5 s default they fit only with spare
CPU. On 26 November, on a workstation at load 274–767 (16 cores), the readiness
case timed out in every run, and up to three more layer cases did. Without a
timeout every case passes.

The four layer cases that timed out now set `HEAVY_CASE_TIMEOUT_MS`
(120,000 ms), the value the suite uses for its other heavy cases: bridge-history
equality, catch-up readiness, the serial-drain contrast and content-rich
startup-backfill equivalence. With it the three backlog files passed 194 of 194
twice at load 245–277. The readiness case then took 9.8–12.4 s. The drain
spec's heaviest case (0.2–0.3 s of CPU, 2.6–3.6 s in every shipped run) keeps
the default.

The existing suite's own timeouts occurred identically on the deployed base.
Runs, CPU and loads are recorded in
`ops/stats-backlog/evidence/test-runs-20261126.json`.

**Rehearsal and real data.**
- `ops/stats-backlog/rehearsal/cross-release.spec.ts` rehearses the switch to
  the backlog release and the rollback to the bridge release on a synthetic copy
  (`ops/stats-backlog/evidence/cross-release-20261126.json`).
- `ops/stats-backlog/evidence/real-backfill-samples-20261126.json` shows the
  intra-catch-up sample losses on real blocks, in Pi's public chart rows for the
  15 November startup backfill.

## Measurement of the 64-block default

**Representative data.** The copy is a disposable, test-only admitted Stats copy (RocksDB) at real finalized block 28,505,290 (21:23:12 UTC, 25 November). It holds the full retained horizon a session rebuilds: 432,002 contiguous BLOCK rows ending there, including the window boundary anchor, on the 6 s cadence. Pi's writer uses Kasumi rather than RocksDB, so its elapsed time for the same rows can differ. Counters are drawn from a fixed seed: 80 % empty blocks, otherwise 1–3 signed transactions, with swaps, account creations and bridge requests at production-like rates. Seeder and timer: `ops/stats-backlog/measurement/` in the writer branch. Real blocks could not be replayed at scale from this workstation, because public RPC round trips were 1–5 s. Per-block rates therefore come from Pi's own 15 November measurements: serial drain 0.241 blocks/s, startup-backfill path about 4.4 blocks/s, roughly 1/6 new block/s.

**The session's fixed cost** is one window rebuild (`initializeNetworkBackfillWindows`) plus one closing refresh.
- The rebuild over 432,002 rows took **27.4–29.0 CPU-seconds** in three repetitions (28,959, 28,959 and 27,407 ms of process CPU). Wall time was 372–476 s in four repetitions, inflated about 13–16× because the workstation was oversubscribed by unrelated jobs (load average 300–1,000 on 16 cores). The fourth repetition (27,407 ms CPU, 371,528 ms wall) finished after the first measurement record was written and was added on 26 November.
- On Pi the same rebuild runs at every startup that has blocks to backfill; a caught-up startup skips it (`src/worker/chain.ts:5035`). The graceful restart on 15 November had a backlog and resumed indexing within 41 s, including that rebuild, which bounds it there.
- The closing refresh is taken as about 8 s: a complete refresh (≈4.15 s on Pi) plus snapshots.

| Backlog (blocks) | Serial drain | Session, rebuild 29 s | Session, rebuild 41 s |
| ---: | ---: | ---: | ---: |
| 26 | 350 s | 45 s | 57 s |
| 64 | 861 s | 54 s | 66 s |
| 65 (smallest session at the default) | 874 s | 54 s | 66 s |
| 128 | 1,722 s | 69 s | 81 s |
| 1,185 (15 November) | 15,942 s | 318 s | 331 s |

Serial catch-up gains only 0.074 blocks/s. A session indexes at about 4.4 blocks/s, and the blocks that arrive during it join it. On speed alone, a session wins from about 3–4 blocks.

**Verdict: keep 64.** The threshold is a fidelity choice, not a speed crossover. Below it, the serial path keeps every chart sample and publishes the core at every block, but needs up to 861 s to catch up from 64 blocks. For 525 s of that, readiness reports `lag-exceeded`, because it allows 25 blocks. Above it, a session catches up in about a minute but loses the intra-session samples (see "What differs inside a session"). Lower the threshold toward 26 only if faster recovery from short outages matters more than those samples. The value is pinned in the launcher, so changing it is a new controller pin.


## Rollout on the bridge-history writer

The Pi writer runs only controller-pinned layers. This change ships as
`zz-116-stats-backlog.conf` on top of `zz-113-runtime-141` → `zz-114-runtime-142`
→ `zz-115-bridge-history`, with a new controller inventory installed as a
code-only repair. It retains the reviewed spec-142 quote plan, the bridge-history
repair manifest and every data scope of the bridge layer. The controller branch
(`claude/stats-backlog-controller-20261125`, from
`codex/bridge-history-controller-20261120`) holds the layer, its pins, the
staging script and the procedure (`ops/campaign-prefix/README.md`, "Stats backlog
layer"), and the evidence report `docs/reports/stats-backlog-layer-20261125.md`.
