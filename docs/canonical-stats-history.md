# Canonical statistics/history candidate

This is an inactive, separately admitted recovery mode for SORA Nexus mainnet.
It does not replace the independent full-history replay or certify recovery
entitlements. No production database is initialized by setting an environment
variable. The ordinary and full-recovery workers reject a database carrying this
mode's durable classification.

The candidate must be an independently verified copy of the canonical prefix
ending at block 28,191,816, hash
`0x60b63e40ce4de9b9c1408bf7455a6f5ced796825f2437a0ee8496476d80c56d6`.
Its explicit admission pins the source and candidate paths, native qualification,
complete file manifest, completed `networkVolumeRepair-v2` marker, and actual
finalized recovery policy. `SORA_STATS_RECOVERY_ADMISSION_FILE` and
`SORA_STATS_RECOVERY_ADMISSION_SHA256` must be supplied together. The file uses
compact `JSON.stringify` encoding; duplicate keys, invalid UTF-8, symlinks,
unknown admission fields, changed bytes and files over 16 MiB are rejected.
`CHAIN_START_BLOCK` must be 28,191,817 and snapshot retention must be `all`.

The worker requires an already persisted admission and a separate cursor matching
`chainState`. It verifies the normal live/archive chain anchors, exact recovery
runtime metadata and canonical payloads. Each suffix block must be the next
child of the persisted hash. Transaction valuation uses the exact parent state;
the next baseline is fully reloaded at that child's hash because recovery hooks
may mutate storage without familiar pallet events. The block, checkpoint and
stats cursor commit atomically. The mode never creates full point journals,
recovery ownership/projection evidence, burn entitlements, referral entitlements,
account point metadata or point eras. Original history addresses remain original.

The admitted prefix is preserved. Legacy startup routines that rewrite price,
supply, transaction-counter, aggregate or bridge history do not run. Qualification
must pin the completed exchange-only/calendar volume repair before initialization;
it cannot be fabricated or silently skipped. Restart reconstructs rolling inputs
from retained canonical BLOCK rows with a preceding boundary and contiguous
coverage through the prefix. The API preserves retained history coverage and
legacy calendar warnings; neither the retained prefix nor this mode claims all
blocks since genesis are present. Account creation counts are unavailable, stored
and returned as `null`; filters and ordering on those counts are rejected. Active
account activity remains a distinct, history-derived metric.

Rolling startup seeks the preceding timestamp directly through the native
type/timestamp index, then examines only that exact timestamp group to select
its maximum admitted block height (document-ID ordering is not numeric height
ordering). The retained window starts at that height plus one through the
type/block-height index. Per-query scan and page-byte limits remain unchanged;
the timestamp group also has an aggregate row bound. Missing or malformed rows,
height gaps, backwards timestamps and a missing checkpoint still fail startup.
This avoids scanning an entire month or older retained history merely to locate
the boundary; it does not relax canonical-prefix qualification.

The exact retained marker is complete version 2 with semantics
`verified-block-exchange-volume-calendar-v2`, through block 27,159,179 and latest
snapshot timestamp 1,785,761,832. Its normalized document digest is
`28ddafd9e177edb13f9b588e293ba7913f6509ab787a4a1d5ddcc4a145e8e169`.
Admission requires that exact independently observed marker. Later canonical
prefix replay retains its separately audited calendar/BLOCK evidence; the marker
does not claim complete genesis history.

`indexerCapabilities` separates partial functionality from complete health:

- `schemaVersion: 1`, exact `genesisHash`, nullable `policyHash` only for legacy,
  and `mode: legacy | full-recovery | canonical-stats-history`.
- `statsReady` and `historyReady` require actual repository/worker readiness,
  coherent canonical checkpoint and freshness.
- `coreViewsReady` requires that readiness plus complete verified core assets,
  Pool XYK pools, order books, and price/APY/asset-registration streams at the
  exact current checkpoint. Each full refresh compares bounded normalized row
  sets, including retired-row removal, before publishing its receipt last.
- `currentViewsReady` stays false in stats mode. Individual order status, provider liquidity, vault and staking views remain unavailable
  until their own authoritative reconciliation is implemented and qualified.
- `entitlementsReady` is false in **every currently implemented mode**. Worker
  freshness, ownership rows or a replay reaching the head do not implement the
  independent complete-history certification gate.
- `indexedBlock`, `indexedBlockHash` and bounded `reason` explain the observed
  state. Full-service `_health.ok` remains false for the partial mode.

Every live suffix block awaits a complete core refresh. Backfill refreshes at
catch-up. This mode loads the authoritative asset, pool, order-book and farming
inputs needed for the core; it skips unrelated provider, vault and staking projections. Core reads are blocked before any
multi-batch refresh begins and while
its checkpoint differs. They bypass ordinary TTL caches in stats mode and
recheck the exact generation and checkpoint after materialization. Core connection
cursors carry that same receipt generation, block and hash; a later page rejects
a changed generation and the client must restart the complete paginated read.
Collection, filter and order bindings remain mandatory. Statistics mode only
admits forward cursor pagination for these core collections. All current-core
roots and affirmative core capability fields in one query share a generation
anchor, so aliases cannot combine two completed refreshes. Subscription emissions
use fresh per-emission checkpoint and generation contexts while retaining the
transport's aggregate-budgeted repository; later reconciled emissions remain
valid, and a refresh crossing one emission rejects it. A stopped, lagging, stale or incoherent worker
cannot expose the current core through an old reconciliation receipt. A failed
refresh remains unavailable and retains its data for review.

Historical asset normalization uses the SDK's standard Struct field conversion,
with exact numeric JSON for its standard `u8` precision field. This avoids
locale formatting for every asset while preserving the existing integer range
of 0 through 255. Every other field and whole-value error fallback retain the
SDK behavior. Custom codecs, legacy tuples and plain inputs use the original
conversion. This introduces no storage cache: complete pinned map reads,
metadata checks and per-block valuation remain unchanged.

Before any public activation, the shipped frontend must enforce a fresh,
network-only capability check on the same captured indexer transport before
points, burns, referral scoring and TONSWAP claims. Missing/unknown/malformed
capabilities must disable every raw-history, direct-RPC, embedded-hint and cache
fallback, and display unavailable rather than zero. Server-side claim rejection
alone cannot disable the previously shipped frontend's local fallbacks.

Qualification remains a separate reviewed operation: preserve the exact source;
copy to a new private candidate; prove complete file equality and independent
inodes; inherit the exact same-host source native audit with explicit
`nativeValidationMode: inherited-exact-source-bytes`,
`exhaustiveNativeExecutedOnClone: false` and
`normalizedScanExecutedOnClone: true`; scan the actual clone's normalized
documents read-only with unchanged file manifests; pin the actual repair marker
and policy; then atomically seed only its admission, cursor and pending core
receipt. After the new writer prepares its private indexes and seeds those three
rows, require full normalized-document equality allowing only those additions,
plus exhaustive current-index validation. The retained native audit is not
misreported as a second exhaustive scan of the clone. A private native trial must
cover the fork checkpoint and recovery suffix, actual swap valuation, restart,
interrupted refresh, exact row-set retirement, all seven shipped stats queries,
and unchanged entitlement rows. Measure cadence and disk growth; unit fixtures
are not evidence of full-history completeness or production capacity. No source
copy, native open, trial launch or production activation is performed by this
source change.

The initializer is deliberately restricted to the reviewed MOF2 trial paths.
Public promotion would retain `https://pi.soramitsu.io/graphql` and require a
separate, explicitly reviewed Pi clone admission and supervisor package. An
independently verified APFS clone of the read-only canonical Pi prefix may reduce
initial disk allocation, but later index writes and compaction consume new
blocks. Measure that growth against Pi's existing reserve before promotion;
neither copy-on-write nor a short trial proves the entire future database fits.
# Exact-state metadata reuse in the private candidate

The private stats worker shares raw `state_getMetadata` reads between its block
decoder and historical-state adapter only when the configured origin, exact
state hash and policy metadata hash all match. Primary/archive connections to
the same origin share this single-flight; different origins remain separate.
The cache never selects metadata by specVersion or by a block-height interval.
Each consumer still chooses its own execution or next-execution witness and
checks the raw hash; canonical headers, parent identity, runtime versions and
storage declarations are unchanged.

The worker-owned cache retains at most 32 entries and 16 MiB of raw hex strings.
Every load keeps the existing 15-second RPC deadline. Failed, cancelled and
timed-out entries are removed; late completions cannot repopulate them. A
cancelled borrower does not cancel another live borrower. Shutdown closes all
pending cache reads. Ordinary and full-recovery workers keep their existing
metadata path. This removes duplicate exact-state reads; it does not prove that
a cold backend call or a complete suffix replay can meet the trial bounds.

The stats-only block decoder obtains its preliminary header with the SDK's raw
`chain_getHeader` method. A fixed Substrate Header codec validates its requested
hash, bounded block number, parent and roots, and exact SCALE digest bytes before
any metadata or payload fetch. The installed SDK's decorated historical header
method first looks up a runtime registry, which adds another header and parent
runtime-version read, and sometimes another metadata read. Raw header decoding
avoids that implicit work; it does not bypass the separately witnessed execution
metadata, canonical block identity, parent continuity or storage-context proofs.
Ordinary and full-recovery header paths remain unchanged. An offline real SDK
fixture verifies the wire-call reduction; throughput still requires a new
bounded private trial.

The statistics worker also retains up to four execution registries, with at most
16 MiB of raw metadata text. Each entry is bound to the unchanged
complete policy and exact witness range, metadata hash and execution-code hash;
equal spec versions or metadata bytes alone never share an entry. Every payload
still fetches its witnessed parent metadata, checks its raw hash, and independently
decodes and verifies the block, events and timestamp. Registry configuration
methods reject repointing. Returned codecs are owned by trusted worker code,
which does not mutate registry metadata; this is not a sandbox against arbitrary
JavaScript reflection. Exact raw metadata bytes and their hash are checked on
every reuse, without repeatedly encoding the entire SDK metadata structure.
Least-recently-used entries are evicted within the bound, and shutdown clears
the cache and rejects late decodes. The fresh `decodeRecoveryBlock` function remains
the independent audit path and the ordinary/full-recovery worker path. Retained
runtime fixtures cover both spec-134 layouts, separate execution-code witnesses,
old-context reentry, nonempty extrinsics/events, mutation rejection and shutdown;
this optimization still needs an exact-release Linux witness and cadence trial.


## Public Burn activity

The nullable GraphQL field `publicBurnActivity` reports emitted XOR burn events in
the inclusive interval `startBlock` through `throughBlock`. `throughTimestamp`
is the final block's Unix time in seconds. `burnCount` and `burnedXor` cover all
observed XOR burn events. `tonswapCount` and `tonswapXor` select the subset
paired with the exact atomic TONSWAP marker. The amount strings preserve all
18 decimal places of XOR precision. Each canonical block commits these totals
with the protected Stats cursor. An ambiguous receipt interrupts coverage. The
next complete block can begin a new interval. A missing, stale or inconsistent
cursor returns null. Wallet claims continue to require certified owner history.

To include a pre-deployment interval, independently verify the consecutive
finalized archive receipts through the stopped Stats checkpoint. Record their
source digest and seal the aggregate in a file on the service host. Set both
`PUBLIC_BURN_PREFIX_PATH` (absolute path) and `PUBLIC_BURN_PREFIX_SHA256` (SHA-256
of the exact file bytes). Its JSON object contains exactly these fields:

- `schema` is `pi-public-burn-prefix-v1`.
- `genesisHash`, `policyHash`, `admissionDigest` identify the active admission.
- `startBlock`, `startParentHash`, `throughBlock`, `throughHash` and
  `throughTimestamp` identify the witnessed inclusive interval.
- `burnCount`, `burnedXor`, `tonswapCount` and `tonswapXor` hold the exact totals.
  Use unsigned integers for counts and natural decimal strings without
  redundant trailing zeros for amounts.
- `sourceSha256` is the 64-character lowercase hex digest of the retained
  archive evidence. Chain hashes are lowercase, nonzero and 0x-prefixed.

At startup the worker checks the file pin, schema and chain policy. It can
attach the prefix only to a matching predecessor height, hash, timestamp and
admission. Subsequent blocks retain the original digest and extend their
durable totals across restarts. With no configured prefix, coverage begins
with the first complete block the running worker observes.

### Pi archive evidence and feature rollback

For the November 9 rollout, two scans verified all 14,441 finalized blocks
from 28,281,700 through 28,296,140. Both produced identical hashes for all 226
pages. Each scan checked the canonical header chain, ordered extrinsics
trie root and state proofs for `System.Events` and `Timestamp.Now`. A separate
decoder matched the event bytes to every page and found zero `Assets.Burn`
events in that interval. Consequently both the all-XOR and TONSWAP totals
for this interval are zero. The displayed range always gives the scope of a
total. Claims, account points and TS allocations require their own certified
owner and campaign history.

On the approved Pi host, let `D=/srv/services/pi-stats-recovery-20261107/burn-activity-20261109`.
The base seed at `$D/backfill/verified/base.json` has SHA-256
`c24f39301323b39d28d6d2875aea457f4d8df7ea8fd7597e990d8467ba7e93e4`.
The accompanying `report.json`, `pages.json` and `event-byte-audit.json`
record the independent checks. At handoff the scanner extends the base
through the stopped Kasumi cursor. The service reads the resulting root-owned
`$D/ops/prefix.json` and its own exact-byte pin from `$D/ops/prefix.env`.
Its first new finalized block must link to this predecessor. Verify the mounted
release, advancing cursor, public response and actual covered bounds before
reporting the rollout complete.

To roll back the Burn runtime, compare
`/etc/systemd/system/pi-canonical-stats-live.service.d/96-public-burn.conf`
to the recorded drop-in SHA-256. Stop `pi-canonical-stats-live.service`,
remove that verified override, reload systemd and start the service. The
preceding `95-kasumi.conf` selects the previous release with the same
`kasumi-20261109/data/live` database and admission. Check the effective unit
and database handles, then verify the public GraphQL health, advancing Stats
and history readiness on port 4039. Keep the prefix and rollout receipts.

An archived range can extend the Burn query back to the recovery anchor. Set
`PUBLIC_BURN_HISTORY_PATH` and `PUBLIC_BURN_HISTORY_SHA256` to a pinned aggregate
whose last finalized header is the parent of the existing `PUBLIC_BURN_PREFIX_PATH`
seed. The API validates both files against the database admission at startup. For
each read it checks the live cursor's seed digest before adding the disjoint
counts and exact XOR amounts. A later break in coverage reduces the published
range to the interval the current cursor can prove. The writer and the stored
cursor continue to track their original interval. Removing the history settings
restores that interval to the API.

The Kasumi storage adapter also implements RocksDB's exact `getRange({key})`
lookup. The public planner uses it for ID equality and ID lists, including
history hashes. Missing IDs return an empty page. Compound document keys
select only the requested row, and exact lookups work inside a staged write.

### Historical transaction wire hashes

The SDK's general-v5 wrapper hashes a second compact length prefix and version.
Polkaswap wallet and bridge history display `HistoryElement.id` as the network
transaction hash. For affected records the API returns the wire hash and also
exposes `legacyId` for the prior physical key. `txHash` is populated on these
verified alias records. Both hash selectors return the same row. Sort positions
and cursors use the stored physical key, including for `ID_ASC`. Existing call,
account and synthetic bridge records keep their original references.

The 9 November finalized capture covers blocks 28,281,700 through 28,296,140.
All 226 evidence pages were hash-checked. The native ordered trie verifier
matched each RPC block's extrinsics to its finalized header. Of 14,494
extrinsics, one general-v5 transaction differs at block 28,293,308, index 1.
The manifest is `docs/reports/history-wire-aliases-20261109.json`, SHA-256
`3b303eba99055e71dc23b428ecbaad2ce1756cec9fb2771e12e78c8c9dc78d6d`.
Earlier or later historical ranges require their own verified capture.

Use the runtime built from the combined production source with the exact-key
Kasumi adapter. Check the effective writer's native module and compression
settings, its actual database directory and existing rollback checkpoint.
Stop the writer gracefully and confirm the process and database handles are
closed. Run the offline repair with the service identity, the writer's Node
runtime and environment (including format-3 Brotli compression), from the
updated release directory.

```sh
node dist/src/scripts/repair-history-wire-aliases.js \
  "$KASUMI_PATH" "$ABSOLUTE_MANIFEST" \
  3b303eba99055e71dc23b428ecbaad2ce1756cec9fb2771e12e78c8c9dc78d6d --apply
```

The utility checks the stored Stats admission and checkpoint, rejects
conflicting physical keys or aliases, writes the history row and secondary
lookup together, then confirms a repeat pass changes zero records. The
`changed` result is 1 on first application and 0 on subsequent runs. Start
the merged release and query both manifest hashes separately using
`historyElements(first:1,orderBy:[ID_ASC],filter:{id:{equalTo:...}})`;
require one identical wire ID at height 28,293,308 and verify the Stats
checkpoint continues to advance. The preceding runtime still reads the
original history ID if a binary rollback is required.

The Staking overview asks for the unfiltered nominator count. The canonical
worker reads the runtime's four-byte `staking.counterForNominators` at its
pinned finalized state and stores the count on that block's reconciliation
receipt. The existing `stakingStakers(orderBy: ID_DESC) { totalCount }` query
requires a fresh matching generation. A verified zero is distinct from missing
or invalid data. Row lists, filters and other current views still require their
own complete projections. The API reports `STATS_CURRENT_VIEW_UNAVAILABLE` for
unverified current views such as closed vaults.

### Polkamarkt market and position reads

At the admitted finalized SORA v2 block, the worker enumerates the market maps,
checks that the unique IDs cover zero through `nextMarketId - 1`, and requires a
valid projection for each ID. The worker checks account-level shares, collateral
and cost basis against their respective pallet totals separately. It removes
retired rows only after checking the corresponding inventory. For each DPM
position the two sides of the cost basis must add up to the net collateral
paid. Realized P&L for sales and claims requires a certified position at the
parent block, with no earlier change to that position in the same block.

The worker reads the stored rows back in bounded pages and compares each full
normalized set with the projection. The checkpoint receipt can certify markets
alone or both markets and positions. A missing or mismatched inventory keeps that
view unavailable. Old receipts cannot authorize either view. These proofs do
not certify recovery entitlements or change global readiness.

Market queries, signals and position queries use the same generation checks as
core reads. When a new block is pending, initial Polkamarkt reads can wait
up to eight seconds for publication. Asset, pool and explore telemetry share
that wait only when the same query requests a Polkamarkt view. Standalone
telemetry reports a pending checkpoint immediately. Each reader rechecks
authorization before loading rows. Restart a paginated query if
the checkpoint changes. Signals count
open markets only before their close block. Scheduled snapshots resume at the
verified projection. Historical gaps require separate evidence.

Run `node scripts/verify-polkamarkt.mjs` against Pi or pass a loopback GraphQL
URL to check a private candidate. The check compares market totals to signals
and queries positions and trades using a synthetic account.

### Network account activity

The canonical Stats API counts distinct transaction participants across a complete retained block interval. A partial interval returns a nullable `activeAccounts`. Callers can request `observedActiveAccounts` for a count over retained records and `indexedThroughTimestamp` for the finalized horizon. A near-live request ends at the indexed timestamp in `to`. All pages read through the same captured block height. The original data model and scan budgets apply in ordinary indexing mode.

An optional immutable `STATS_ACTIVITY_COVERAGE_FILE` and matching `STATS_ACTIVITY_COVERAGE_SHA256` admit earlier intervals. The verification reads an isolated stopped copy, identifies contiguous BLOCK heights with corresponding history, and reconstructs and compares per-account transaction membership. An incomplete boundary timestamp needs an adjacent block to establish coverage. The live worker can extend the final contiguous run through its admitted cursor. Without a pinned audit, only the atomically indexed suffix after the recovery seed qualifies.


### Complete recovery suffix wire hash inventory

The verified capture spans 28,191,817 through finalized block 28,298,054
(`0x129eee594a3c903bea5cfcbd09f9bf52030c0d555a00a2baeff6b76cc540c4f4`).
It contains 106,238 contiguous headers and 108,999 extrinsics over 830 pages.
Each SCALE header hashes to its canonical block ID. Each block's raw
extrinsics reproduce its ordered trie root. The deployed SDK reproduced
all five affected historical IDs and wire hashes using executing-parent
metadata. Direct readback before the second repair found all five physical
rows. Four still required their canonical hash alias.

Apply the same offline Kasumi repair procedure above using
`docs/reports/history-wire-post-recovery-20261109.json` and checksum
`141dc50c6d0eaea6392d8447928bc8a02e036f01854ea76f83524f2a63fa1c3a`.
An installation with the first alias present reports `checked=5` and
`changed=4`. A second invocation reports `changed=0`. Check each pair
of IDs plus a missing ID after reopening the service.

### Historical closed vaults

`CLOSED_VAULT_HISTORY_FILE` and `CLOSED_VAULT_HISTORY_SHA256` identify a root-owned archive of Kensetsu terminal vaults. Its issued IDs must partition exhaustively between audited terminal rows and open IDs. Each core reconciliation checks the file’s canonical anchor, the finalized `nextCDPId` counter and a bounded complete page of `cdpDepository` keys. The worker records the archive digest only when they still match.

The wallet can query `vaults` with a terminal status filter and an indexed owner filter. The response uses the existing finalized core health, generation, cursor and scope checks. A later creation or closure makes this history unavailable until a refreshed verified archive is supplied. A successful empty page means that the requested owner has no matching terminal rows in the verified archive.


### Current quote availability

Current `Asset.priceUSDExact` and `PoolXYK.priceUSDExact` use natural decimal USD per token
from the finalized liquidity-qualified route. Pools quote the target asset. Full fixed-point
precision is retained. `PoolXYK.liquidityUSDExact` values all positive reserve legs at their
actual token precision and returns zero for an empty pool. An unpriced positive leg makes
the complete TVL unavailable. `OrderBook.priceExact` is in native quote units per base asset,
using the bid/ask midpoint, a single populated side, or the most recent observed paid fill.
A level must reference an unexpired, positive-amount limit order in the same trading book
with the same side and price. Dangling price-level entries cannot supply a quote.
Missing evidence and earlier rows with legacy-only fields return null. On the `price`
updates stream, `pricesExact` is an object of asset IDs and decimal strings for sourced marks.
An omitted asset has no qualified USD quote in that generation. A missing object means
that generation predates this projection. The original numeric fields continue to serve
existing clients. The price graph and its liquidity qualification remain shared with
finalized hourly closes; reserves, volume and entitlements keep their own semantics.

### Historical TONSWAP campaign activity

`publicTonswapCampaignActivity` reads a fixed, inclusive range starting at block 27,720,478.
The timestamps and amounts belong to that historical range. `burnCount` and `burnedXor`
cover all direct XOR burn events in the range. `tonswapCount` and `tonswapXor` cover the
marked subset. The worker validates the historical first parent, end hash and end timestamp
against the admitted chain and binds the root-owned aggregate to its Stats cursor.
`PUBLIC_TONSWAP_CAMPAIGN_PATH` and `PUBLIC_TONSWAP_CAMPAIGN_SHA256` select the verified
archive. The field returns null until its archive and cursor agree. This history carries
no account data and cannot establish claims, allocations or ownership.

### Verified archived network counters

`verifiedNetworkCounterDays(start: Int!, end: Int!)` returns only the covered portions of UTC days in the half-open interval, up to 366 days. Each row covers `[start,end)` and supplies integer counts for fee-paying transactions and incoming and outgoing bridge movements. An absent day is unknown; a zero is returned only for a covered interval. Clients must check the union of intervals before displaying a period total. Event totals do not establish distinct or newly participating accounts, volume, fees or personal rewards.

The optional `STATS_ARCHIVED_COUNTER_FILE` and `STATS_ARCHIVED_COUNTER_SHA256` select an independently replayed archive under the current Stats recovery admission. The reader checks its digest, date boundaries, adjacent block anchors, count limits and sorted sparse decisions. Queries require a fresh, coherent Stats cursor on that admission. Older deployments without the field or file continue to serve ordinary calendar data.

### Ethereum bridge history

The published bridge requests `historyElements` ordered by `TIMESTAMP_DESC, ID_DESC`
with the exact `bridgeMultisig.asMulti` operation and an optional exclusive
`timestamp.greaterThan` synchronization floor. Late parsing of the recipient by
the web client requires the complete operation range, including legacy records
whose only transfer evidence is an encoded call. Cursors use the timestamp and
transaction ID so transfers with the same timestamp remain individually pageable.

The Kasumi repository prepares a process-local list of operation IDs
and timestamps from primary history records when opened. Preparation reads 256 rows
at a time. Committed history replacements and deletions update the list before the
repository publishes its notifications. The next query after a membership or sort
change sorts the list, then uses binary searches for count, floor and cursor.
Rollback to an older writer needs no index cleanup. PostgreSQL uses the partial
index `indexer_documents_history_bridge_in_timestamp_idx` installed by its migrator.

### Mobile account history

The timestamp-ordered `historyElements` connection supports two account predicates.
Both require the same exact account in every branch. The mobile clients request
signer (`address`), sender (`dataFrom`) or recipient (`dataTo`), optionally with a
bounded `type.in` list. The legacy client requests signer activity or a matching
`data.to` with boolean `execution.success` equal to true. A signed failure stays
in the signer’s history. A self-transfer appears once. The two predicates retain
their distinct meanings when bridge metadata and the payload differ.

Kasumi builds a process-local map from non-signer accounts to timestamp and ID
pairs during the existing primary history scan, including on read-only open.
Memory grows with retained non-signer positions. Measure heap headroom and
startup time on a verified copy before rollout. Committed changes update the
map before notifications. Queries seek both the signer index and the in-memory
positions, merge them in timestamp and ID order and apply the original filter
before pagination. Existing scan limits, page byte budgets, cursor scopes and
history coverage requirements apply.

No Kasumi disk format or worker change is required. For PostgreSQL, take the
usual verified backup and run the migrator before switching the API. It adds
partial indexes on sender, destination and successful payload recipient.
Reverting the API leaves those indexes unused. No history records need to
be rewritten or deleted.
