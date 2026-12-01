# Offline whole-database comparison for the Stats backlog rehearsal

`compare.mjs` reads two stopped Kasumi databases directly and compares **every key** of both:

- **private**: the private writer that ran a real backlog session over blocks `[s, e]` on a clone of the live
  database, stopped cleanly once idle at a published checkpoint `P`;
- **reference**: a copy of the live database taken with the controller's `clone.py` protocol after that stop
  (pinned MANIFEST generation, runs copied, WAL read to its current length while the live writer keeps appending).
  Its WAL can end inside a frame and it usually holds a height `L ≥ P`.

It closes the gap the public-API comparison leaves (outgoing bridge, transfers, liquidity, nested swaps,
`bridgeProxy.mint` and every other history variant are compared row by row) and measures the chart samples a
session really lacks. It never writes to either database and contacts no host.

## Usage

```sh
node ops/stats-backlog/offline-compare/compare.mjs \
  --release <release root containing dist/ and node_modules/> \
  --addon <absolute path of the reviewed read-only Kasumi addon (.node)> \
  --private <private database directory> \
  --reference <reference copy directory> \
  --session-start <s> --session-end <e> \
  [--startup-start <A> --startup-end <B>] [--rollback-start <C> --rollback-end <D>] \
  [--evidence-env NAME=VALUE ...] \
  --out <receipt.json>
```

- Node 24; nothing beyond the release's own `node_modules` and compiled `dist/`.
- `--out` must not exist and must not lie inside either database, by path or by filesystem identity (every ancestor
  of its directory is compared, device and inode, with each `--private`/`--reference` given, so a symlinked or
  bind-mounted alias of an input is refused). The receipt is created exclusively. Argument errors still leave a
  receipt when `--out` names a new file in an existing directory.
- `--private` and `--reference` must be different directories (device and inode) holding copies of one database
  (equal MANIFEST database ids).
- `--addon` must be a reviewed build of the read-only binding (`READ_ONLY_BINDING` in `lib/kasumi.mjs`: commit
  `163b75b2c858c4e48530b92f62f1a98440acd240` of `kasumi-readonly-node`, linux-x64-gnu `b15f22b0…7b6193f85`,
  linux-arm64-gnu `d382abab…ab97e4b0d`, darwin-arm64 `f3c43332…469663e00`); any other `.node` is refused, and the
  shipped CLI never loads a JavaScript reader (only the tests' own entry point, `test/compare-test-readers.mjs`, admits
  their stand-ins).
- Exit status: **0 only when `requiredIdentical`**; 1 when the comparison ran and found an unexplained difference;
  2 when it could not run, or could not decide. On 2 the receipt carries `error.code` and `error.message`, and both
  verdicts are false.
  Codes: `arguments`, `database-identity`, `format`, `chain-state`, `chain-identity`, `checkpoint-mismatch`,
  `reference-not-covering`, `reference-behind`, `reference-not-published`, `private-not-published`, `window`,
  `evidence`, `evidence-missing`, `key-order`, `read`, `too-many-differences`, `memory-limit`,
  `inconclusive-refresh-displaced`, `inconclusive-entity-lifecycle`, `inconclusive-pool-target-registration`, `inconclusive-hourly-metadata`, `inconclusive-hourly-pool-state`, `error`. `read` is a
  native point read or page read that failed (a damaged block, an I/O error, a cut page) and `key-order` keys that do
  not ascend: both stop the comparison wherever they happen and are never turned into a verdict about a row. The
  controller may copy the reference again only after `reference-behind` or `reference-not-published`.
- **Undecided** (the `inconclusive-*` codes identify the missing evidence in `error.details`): the
  databases show what a genuine writer leaves in a case the model cannot reconstruct, because no stored row records
  what happened (Known limits). Nothing is certified and nothing is called a difference: the pair is neither passed
  nor failed. A proven independent difference takes precedence over schedule or price uncertainty and gives exit 1. Compare another range when the only outcome is undecided.
  - `inconclusive-refresh-displaced`: a side holds chart samples at a height outside its own schedule and none from its last
    owed refresh (a serial one, or for the private writer the session's closing one) on: a complete refresh that failed after its block
    committed, taken over by a later block's refresh.
  - `inconclusive-entity-lifecycle`: a refresh sampled other entities but not a pool or a book that the same database
    samples before and after it: the entity may have left storage and returned.
  - `inconclusive-hourly-metadata` means a price route uses an asset whose precision is absent from the
    boundary evidence. Supply its independently pinned registration at the hour's last block (below).
  - `inconclusive-hourly-pool-state` means the retained observations leave a material pool fact unresolved.
    The receipt names the side, block, asset and missing input. These inputs include reserve depth,
    storage orientation in a tied quote and liquidity beyond a truncated list.

### Catch-up windows

- `--session-start/--session-end` name the session **exactly**: its first block `s` and its target `e`, whose
  closing refresh sampled.
- `--startup-start/--startup-end` and `--rollback-start/--rollback-end` name **restart backfills** (a startup window must
  end before the session starts, a rollback window start after it ends; only a restart that resampled a checkpoint the
  session itself ended at is named by that one block, `[P, P]`) by an interval
  `[A, B]` that contains them: the private writer's startup backfill from the clone (`startInternal` → `backfill` →
  `runStartupMaintenance`, chain.ts:3025), and in the controller's rollback round the bridge release's startup after
  the session-round halt. A restart is a catch-up over `[S, C]` (S its first indexed block, C its closing
  maintenance refresh, `A ≤ S ≤ C + 1`, `A − 1 ≤ C ≤ B`; a restart that backfilled nothing has `C = S − 1`, its old tip).
  The tool derives the histories `(S, C)` the samples admit (How it works, step 7): `C` is the one private-only
  sample height inside `[A − 1, B]` that no other window's closing explains or, without one, a serial height the
  private writer sampled after every skipped one (a shared non-serial old tip included). The closing refresh sampled
  every chart entity that existed then, so a candidate `C` at which an entity known to exist (an asset sampled earlier;
  a pool or book sampled before and after) has no private sample is excluded. `S` lies after the last height the
  private writer sampled below `C` and after every non-serial sample both databases share inside the interval (the
  clone held it), and at or before the first skipped one. No
  admissible history is unexplained (`window-evidence`), and so are more than 64 closings or 4,096 combined histories
  (name tighter intervals). One combination of histories (one per window) must explain **every** network row and every
  bucket neither database holds: the surviving set narrows row by row, a row explained only by combinations already
  excluded is unexplained, and a row several surviving combinations explain differently is allowlisted with
  `uncertain: true`. Shared non-serial samples from before the databases diverged (the live writer's own restart before
  the clone) are full network writes on both sides.
  Without these options any restart difference is unexplained.

### Pinned evidence (`--evidence-env`)

The production reader and writer start with digest-pinned evidence files named in the live writer's environment.
Pass **the live writer's own entries** (from its effective unit environment, including every drop-in; on Pi the
files are under `/srv/services/pi-stats-recovery-20261107`) as `--evidence-env NAME=VALUE`, one per entry, with
exactly these names. A file and its SHA-256 go together. Each file is loaded with the release's own loader, which
checks the pin, the regular non-symlink file, its size, its schema and its binding to the Stats admission (and, for
the campaign and closed-vault archives, root ownership without group or world write); any failure is exit 2
(`evidence`).

| Environment entries | Evidence | Required when | What each database must then hold |
| --- | --- | --- | --- |
| `STATS_ACCOUNT_CREATION_FILE`, `STATS_ACCOUNT_CREATION_SHA256` | account-creation prefix (`loadAccountCreationPrefix`) | the cursor carries `accountCreationCoverage` | the coverage is this prefix carried to the cursor (`coveredCursor`, account-creation-coverage.ts:100: version, admission digest, prefix SHA-256, start block, start parent hash and timestamp, through = cursor); the cursor does not precede the prefix's end; every BLOCK row from the prefix's end to `P` carries a valid marker at its own position, linked to its parent from the prefix's end hash, timestamps never decreasing, ending at the cursor's hash (the reader's projection, :190) |
| `PUBLIC_TONSWAP_CAMPAIGN_PATH`, `PUBLIC_TONSWAP_CAMPAIGN_SHA256` | historical TONSWAP campaign (`loadHistoricalTonswapCampaign`) | the cursor carries `tonswapCampaignSha256` | `readHistoricalTonswapActivity` (public-burn-activity.ts:106) serves the campaign from that cursor |
| `PUBLIC_BURN_PREFIX_PATH`, `PUBLIC_BURN_PREFIX_SHA256` | the public Burn writer seed (`loadPublicBurnPrefix`) | the cursor carries `publicBurnPrefixSha256` | a cursor carrying the pin descends from this seed (its pin, admission and start block, through later than the seed's end, whose hash and time must be established. The retained BLOCK marker, marked child’s parent hash, admission anchor and account-creation endpoint must agree wherever available) and no count or amount (all, TONSWAP, other) falls below the seed's, grows while its count stays, or grows by more than its added receipts can burn (one u128 balance each): the writer only adds receipts. A cursor without a pin (an unseeded interval the writer began after an interruption) is not bound to the seed, starts after the admitted checkpoint, and its amounts are at most its counts of maximal receipts; `statsState.coverage` records each interval's start and pin |
| `PUBLIC_BURN_HISTORY_PATH`, `PUBLIC_BURN_HISTORY_SHA256` (with the seed's two) | the archive before the seed (`loadPublicBurnHistory`) | when configured on the live writer | `readPublishedBurnActivity` extends the interval |
| `CLOSED_VAULT_HISTORY_FILE`, `CLOSED_VAULT_HISTORY_SHA256` | closed-vault archive (`loadClosedVaultHistory`) | the core marker carries a `closedVaultHistorySha256` | a digest the marker carries is this archive's, which ends at or before `P` (block and timestamp) on the canonical chain (every available observation of its end hash agrees, and a retained endpoint has the pinned timestamp); and no retained vault event contradicts it (a creation beyond its last issued id, or a closure after its end of a vault it lists as open); a marker may carry `null` (the writer publishes `null` when the archive is not current or the lookup failed; chain.ts:12958), and one side's `null` beside the other's validated digest is allowed |
| `STATS_EARLIER_ACCOUNT_FILE`/`_SHA256`, `STATS_INCOMING_BRIDGE_FILE`/`_SHA256`, `STATS_ACTIVITY_COVERAGE_FILE`/`_SHA256`, `STATS_ARCHIVED_COUNTER_FILE`/`_SHA256`, `ETH_BRIDGE_HISTORY_REPAIR_FILE`/`_SHA256` | the reader's read-time projections and the bridge-history repair (`loadEthereumBridgeHistory`) | when configured on the live writer | loaded and recorded; no stored document binds them |

An additional comparator input supplies historical storage precisions for route assets that did not close an hour.
Pass `OFFLINE_COMPARE_HOURLY_METADATA_FILE` (absolute path) and `OFFLINE_COMPARE_HOURLY_METADATA_SHA256` via
`--evidence-env`. Obtain the precision independently at the hash of the actual last finalized block of the hour.
The file uses the following JSON shape. Replace the placeholders with canonical hashes and the numeric block height.

```json
{"schema":"offline-compare-hourly-metadata-v1","admissionDigest":"<Stats admission digest>","genesisHash":"<SORA v2 genesis hash>","blocks":[{"height":28191964,"hash":"<canonical hash of block 28191964>","assets":[["<canonical asset ID>",18]]}]}
```

The loader accepts a regular non-symlink file up to 16 MiB. Use canonical JSON tokens with optional whitespace.
It checks the digest, genesis, admission, unique heights and asset IDs, and unsigned byte precisions.
At a replayed boundary the pinned block must match the canonical hash and the precisions must agree with any
overlapping target metadata. A bad file or block pin gives exit 2 with `evidence`.

The receipt records each entry (`checkpoint.evidence`: name, path, pin, summary) and the walked marker chain
(`checkpoint.markerChecks`).

### Operator notes

- Stop the private writer only when it is idle at a published checkpoint.
- Copy the live database **at once**. The reference must still hold, within its replayable WAL range
  `sequenceBounds() = [checkpoint, last]`, the live writer's last state at height `P`. If the live writer has
  checkpointed past `P` (`reference-not-covering`) no later copy can recover it: stop the private writer at a new idle
  checkpoint (its restart is another startup window) and copy again. If the live writer has not yet indexed or
  published `P` (`reference-behind` or `reference-not-published`), copy again.
- The strict read-only open takes a shared `flock` on each database directory and writes nothing; it needs read and
  search on the directory and search on its parents, and every database file must be a regular file with one link.

## How it works

The 29 November 2026 owner decision makes this gate responsible for private-versus-reference equality and the validity of private writer differences. Existing shared-row checks still run where the comparison uses them. A passing receipt can coexist with an identical error in both copies. A separate read-only integrity audit of a live database copy must run and receive its own review before activation. The audit backlog includes the round-ten reproductions and the independent evidence needed to decide them. [Integrity audit](INTEGRITY-AUDIT.md)

The document merge supplies retained primary records for cross-row comparisons, rolling BLOCK sums and the four-field asset replay. The indexed horizon proof exercises the actual BLOCK height and timestamp indexes on both copies. The pool and core economics replay for differing records uses the history timestamp index. Hashes, archive endpoints, optional historical route precisions and the account-creation prefix come from separately pinned evidence. An interior marker hash alone cannot authenticate the count of events in that block.

1. **Identity.** Different directories, one database id, equal `chainIdentity` (a valid stored identity).
2. **Private.** Opened strictly (complete WAL). `chainState` gives `P`, its hash and timestamp.
3. **Reference alignment.** Opened with `allowIncompleteTail: true`; `chainState` advances by exactly one height per
   block commit, so a binary search over `[checkpoint, last]` (each probe an open with `throughSequence`) finds the
   **last** sequence `N` at height `P`. Hash, timestamp and genesis at `P` must match. A strict open is attempted and
   recorded. A database whose marker at `P` is not yet published fails with `reference-not-published` or
   `private-not-published`.
4. **Stats state of each database**, with the release's own code: admission and recovery state, the production
   reader's capabilities at `P` (`coreViewsReady`), account-creation and public Burn coverage through `P`, a verified
   TONSWAP campaign digest, a parseable worker status that reports no block after `P`, no successful index without
   an indexed block, no running lifecycle before its startup completed and no completed startup while starting, the
   BLOCK row of `P` at its own key, height, type and
   timestamp, a positive `chainState` commit time, and a reconciliation marker that is a valid published receipt of
   that database's own stored core rows. Any failure is unexplained, even when both databases agree.
5. **Pinned evidence** (above), required where a database's state was written from it, and bound to each database.
6. **Account-creation markers** on every BLOCK row of each window and of `P` (valid, at their own position, linked,
   non-decreasing timestamps); a window may begin after an unmarked parent only at or before the pinned prefix's end;
   with the prefix, the whole chain from its end to `P`, walked through the BLOCK height index the reader queries: exactly
   one row per height, keyed exactly as the release encodes it.
7. **Windows.** Every BLOCK row from `first − 1` to `last` must exist with the same timestamp in both databases.
   Restart histories are derived after the document scan (Catch-up windows, above), attributing a private-only sample
   to an exact window's closing first. A catch-up that indexed blocks rebuilt its rolling windows before its first block
   `S` from the retained BLOCK rows (`initializeNetworkBackfillWindows`, chain.ts:5101): a row strictly before the 30-day
   cutoff of block `S − 1`, followed by one BLOCK per height through that block with nondecreasing timestamps.
   Each side must return the canonical boundary from its own `y-t/BLOCK` timestamp index, including every row
   tied at that timestamp. The checker chooses the greatest height in the tie and checks the exact keys, values,
   row identities, heights and timestamps in the `y-b/BLOCK` height sequence through the parent. The height range
   is streamed once per side, with timestamp probes reused for equal cutoffs. A failed prerequisite produces
   `window-evidence` for the session and excludes a nonempty restart starting there.
8. **Streaming merge-join** over the complete key space (`rangePacked` pages of up to 4,096 rows; keys strictly
   ascending; the loop yields to the event loop every 16 pages or 64 MiB so the binding's external page buffers are
   freed). All document keys sort before metadata and index keys; the tool checks that order and relies on it:
   - documents: equal bytes are identical. Otherwise both are decoded with the release's `decodeRocksDocument`;
     equal documents with other bytes are **encoding-only** only where a write explains the other bytes. Rows outside
     the Stats write scope and admitted-prefix history with its wire aliases keep their bytes, and so does every
     document the clone held: each is versioned by the block that last wrote it (history, BLOCK rows, chart rows, wire
     aliases, the hourly catalogue, accounts and every other block-versioned state; only the worker heartbeat carries
     its wall clock), so a re-encoded one was written again and only the restart histories that start by its block
     (or, for a chart row and the other projections a refresh writes, close at it) survive. A fresh fixed-layout record must also match the producer's field order. Each fresh write must
     reproduce its physical bytes with the pinned document encoder, the database’s compression mode and Kasumi’s
     MessagePack framing. For a re-encoded network row, one surviving history must account for a post-clone write at
     its stamped height. A completed full sample starts open or without a calendar and needs a subsequent changing
     seal on that side. Its eligible refresh must reach the bucket’s predecessor and be capable of producing those sealed bytes.
     It must fall in the following bucket or qualify for the writer’s historical HOUR/DAY pass. Sealing the
     same inherited calendar again cannot by itself explain different encodings, since the repository skips
     unchanged documents. Stats clears account counts from each BLOCK row it writes. Seeded rows
     can retain earlier counts. Height-based checks use the release decoder’s restored height when the physical
     envelope has no usable height, including chart samples and network calendars. The same fallback applies to a
     missing timestamp. For chart rows the scan decodes each distinct stored value once and shares that result
     across its checks. Differing fields of chart, network aggregate, core asset and book documents and the
     reconciliation marker are classified after the document scan.
   - **documents written from the windows on** (an envelope height after the windows' earliest parent) are decoded even
     when both databases hold the same bytes, and so is any byte-equal row whose envelope cannot be read in place: one
     that does not decode is unexplained (`undecodable`). A block-transaction history row is the row of its block: its
     height, the BLOCK row's timestamp and, where it names one (a history element always does), the block's canonical
     hash, taken from the BLOCK row's account-creation marker. On each side, account transactions and retained calls
     must identify a parent history element at the same height and time, as must a trade with a history backlink.
     A call key must identify its parent and a numeric call index. The comparator regenerates the account transaction
     keys and fields from the parent, including the writer’s bridge account selection and Polkamarkt trade fields,
     and checks the stored projections in both directions. A proven participant must retain account state at least
     as new as the history. A suffix account’s two latest-history fields must identify the same retained history
     at that account’s block and time, with that account among its participants. Fallback height/index IDs can
     also establish ordering between two extrinsics at one height. Every index entry the repository writes with the
     document (the release's `rocksCompactIndexKeysForDocument`) exists in each database that holds it
     (`consistency.suffixDocuments`). As the index stream arrives, each entry must have an owner on its own side.
     For a suffix owner or an entry ordered into the suffix, its complete key and value must match that owner’s
     generated index entries. A duplicate timestamp key is a finding even when the correct key also exists.
     Invalid chart bytes produce an `undecodable` row finding and cannot supply evidence to later point lookups.
     Native read and key-order failures retain their own exit-2 codes;
   - **rows both databases hold** (byte-identical, or equal in another encoding) are checked too where a window could
     have changed them: a chart BLOCK sample at a
     height the serial live writer never samples after the databases diverged (the earliest admissible catch-up start),
     or on a session's skipped heights, or that is not a fresh sample; a chart time row that is not
     each side's own last sample of its bucket (a closed hour: sampled fields exactly when that side sampled the hour,
     and a supply both last samples recorded), or whose open, high or low is not what each side's own samples produced;
     a network row that is not both writers' last write of its bucket; a core asset or book row whose derived day and
     week changes are not what each side's refresh at `P` computed; and any chart or network bucket a writer was due to write from the earliest possible divergence through
     `P`, even after the last named window. The chart check uses each side’s BLOCK samples. The network check uses the
     serial, catch-up flush and closing writes of the surviving histories. A present shared bucket must also have its
     last write at the expected block. A closed asset hour keeps its separate boundary write. The inherited market sibling check applies the general market builder to retained observations. Stats does not reach that builder with market storage on an ordinary refresh. Verifying origin of all common fresh market rows belongs to the audit. A priced market BLOCK
     establishes a DEFAULT, HOUR, DAY and MONTH observation on that side. Each market time row must copy the
     last market BLOCK in its bucket with the writer’s ID and type, including after the session (chain.ts:11719).
     Market snapshots have no difference allowance;
   - for every differing document, all index entries of both versions (the release's
     `rocksCompactIndexKeysForDocument`) must be present exactly for the version each holds; each counted entry one
     version lacks moves its prefix count by one; index keys stream after all documents and must be such entries;
   - counts: every streamed collection count key gets one disposition (identical, encoding-only, explained by its
     documents, or unexplained when malformed or inconsistent; a count of a collection outside the Stats write scope
     must be identical, a count key only one side holds needs documents that differ, and a side holding documents the
     other lacks holds its collection's count key, which the repository writes with every insertion); every index
     prefix count a differing document moves, and every differing one, must differ by exactly that movement and be
     absent or a positive integer of a counted index, at least the entries only that side's documents hold, and one no
     differing document moves keeps its bytes; a collection count whose value agrees keeps its bytes too (the repository
     rewrites it only with an insertion or a deletion). Whatever drift both databases inherited, a collection count and
     a counted prefix are at least the documents that side provably inserted after the clone: chart and network rows
     whose id names a block, or a time bucket, after the last block the clone can have held (the session's parent or the end of an earlier restart interval).
     The floor also counts block-qualified vault events, height/index fallback history IDs and their matching call
     and account projections, and qualified market or account-liquidity snapshots. For these rows the counted
     prefixes come from the release’s index keys for the actual document
     (`consistency.collectionCounts[…].insertedAfterClone`). Repository
     metadata and unknown keys must be identical.
9. **At P and the hours.** A side whose refresh at `P` sampled holds a BLOCK sample at `P` of exactly the assets, pools
   and books of the core it published, recording the same supply and price (assets), reserves, token supply, token price,
   liquidity and price (pools) and price (a book without an exact price); its full network rows at `P` count the assets
   it published. Every full network row such a refresh wrote at `P` exists (all four types, at `P` and its timestamp);
   its `activePools` lies between the published pools with a positive `liquidityUSD` and those whose exact liquidity
   is not zero, its `poolLiquidityUSD` at most n − 1 steps of 10^-8 above the summed `liquidityUSD` of its n pools, its
   `activeOrderBooks` at most the published books and at least those it sampled with a positive liquidity, and its
   `orderBookLiquidityUSD` at least their sampled liquidity (a positive one with an active book). Each core is one
   refresh's: an asset's and a pool's displayed price is its exact price, or `'0'` without one, and the `price`, `apy`
   and `assetRegistration` streams name exactly the published assets and pools with their prices and APYs.
   **Every sampling refresh after the divergence** (a height at which a side holds any chart sample) sampled every
   chart entity that existed then (an asset sampled earlier, a pool or book sampled before and after, on either side),
   recorded one denomination (`null` when its optional read failed, else a positive integer) in every asset sample, and
   its full network rows count the assets it sampled and report stocks its sampled pools and books allow (active pools
   between those with a positive liquidity and all of them, pool liquidity at most n − 1 steps above their sum, every
   positively sampled book active and inside the book liquidity, which exceeds their sum by at most k − 1 steps when
   they are all the active books). The serial live writer refreshed at **every serial height after the divergence**, and
   the private writer at every serial height outside the windows' catch-up ranges, once any asset existed. What such a
   refresh owes depends on where the databases diverged. A missing sample excludes each history under which the
   affected writer owed it. For a private serial sample this accounts for that history's skipped heights. If every
   history is excluded the receipt reports zero survivors. Wider restart intervals can admit further histories
   within the closing and combination limits above. The time rows
   one sample wrote hold nested rolling flows (a larger window's volumes, mint and burn at least a smaller one's), for
   every sample from the windows on and for the last sample of each bucket tracked through `P`, including a sample before the
   earliest window (an hour the block transaction closed afterwards keeps the flows of that side's last sample
   before its close). For each such asset row the gate replays mint, burn, nominal volume and USD volume at its
   own sample height. An unreadable input fails the comparison and leaves the economics replay incomplete.
   The gate omits aggregate comparisons based on partial sums. It sums the retained history elements already written by that block and within the writer's
   rolling input interval. Mint and burn use the corresponding asset events. XOR burn also includes the network
   fee split in canonical 18-decimal XOR units, with integer division at each step, excluding duplicate synthetic
   bridge mint fees. Volume uses the stored amounts and USD amounts of the base and target asset legs, including the writer's fallbacks and its 10-place quantity and 8-place
   USD formatting (chain.ts:10893–10997). For a differing pool time row the gate also replays the oriented base and target amounts and pool USD volume from the indexed movements. For a differing core asset it recomputes that asset’s daily and weekly USD volume and velocity at P from the movement payloads, reserve liquidity and exact mark. A marker digest alone cannot certify these fields.
   A pool with a target sampled at that height must have the same price as the same-side asset BLOCK. A proven unregistered target uses the writer's zero fallback. Every fixed stable asset sample closes at one. A sample
   of the last block of a finalized hour must agree with its replayed close at the sample's eight-place precision.
   For a book bucket the two writers' sample timelines must jointly explain the winning high and low operands,
   including their exact spelling. A later rewrite can hide an order price only at an earlier sample.
   Across the checked rows,
   every chart decimal has the writer's precision and spelling (8 places for asset and pool prices and USD amounts, 10
   for quantities, no trailing zeros; a book's price may copy a retained order's spelling), every chart quantity is a
   u128 balance and every network stock an 8-place USD amount. An asset's published pool liquidity is its reserves in the published pools, and
   each registration entry is that asset's own (address, name, symbol, decimals). A refresh whose full network row still
   carries its bucket's calendar through its own block held the calendar cache from that bucket's preceding block on, so
   in the same write it completed the calendar of every row its cache completes and that database holds: the bucket
   before its own, of each type, and every HOUR and DAY bucket that ended since the last refresh of its process that
   held the cache (`createCompletedNetworkCalendarDocuments` :12193, :12198, :12205). The first such refresh of a
   process, at or before this one, completed every HOUR and DAY bucket its cold 30-day cache held. So on that side the
   row of the bucket before that refresh's own is sealed where the proven cache reaches its preceding block, and so is
   every retained HOUR and DAY row whose bucket had ended by that refresh and whose preceding block lies within the 30
   days before it (inside the contiguous horizon). For each owed seal the comparator checks the stored aggregate’s id,
   type, height and timestamp, the calendar’s schema, the preceding BLOCK, the bucket’s contiguous BLOCK totals through
   its stated endpoint and the following BLOCK that proves completion. A raw calendar already complete in the admitted
   prefix may keep its numeric account count if every field equals the writer’s pre-normalization serializer,
   including the sum of its BLOCK account counts. In that case the writer skips the update. The same replay applies when a candidate
   restart owes the seal. `requiredIdenticalEvidence.calendarSeals` records ordinary cache-backed obligations per side. A full DEFAULT, HOUR or DAY row without a calendar
   identifies a streamed refresh when its bucket’s preceding block was in reach. Only a calendar still open through
   the refresh’s own block proves that refresh held its cache. Its range and totals are checked before it is used
   as a witness. A refresh claiming both an open calendar and an absent calendar inside that cache range fails. A subsequent cached refresh can complete its row. **Prices and liquidity at `P` are
   recomputed from their sources**, on each side: the assets its registration stream names, with their decimals, and
   the reserves of the pools it published go through the release's own `deriveAssetPrices` (the writer's `derivePrices`),
   and every asset's exact and displayed price, every pool's target price, liquidity, exact liquidity and token price, and
   (where that refresh sampled) the active pools and pool liquidity of its full network rows at `P` must be exactly what
   they give; a core whose registrations or reserves cannot be used is unexplained
   (`requiredIdenticalEvidence.coreCoherence.fromSources`). A closing refresh (the session's, a restart's) sampled every chart
   entity that existed: an asset sampled earlier, or a pool or book sampled before and after, without a private sample
   at that closing block is unexplained, and its surviving full network rows count the assets it sampled. At every observed transition to a new hour after
   the windows began, both sides must close the hour of the parent's last block for the seven base targets and
   every target the catalogue held by then, whatever the stored catalogue says (it must itself pass the release's
   `validateHourlyHistoryTargets` and hold the base targets): the close row is written at the boundary's next block,
   its evidence names the boundary's blocks, hashes, timestamps, genesis and requested symbol, its price agrees with
   its `availability` (a positive decimal exactly when `priced`, else `null`), and all closes of a boundary name one
   denomination. A successful denomination read at the same boundary block must agree with the finalized close. A null optional read supplies no comparison. A catalogued target is closed from the first boundary that closed it on, the closes' evidence carries
   a known availability with the market status and metadata it implies and the boundary's exact denomination, and a
   database that closed an hour holds the catalogue. **The catalogue is bound to its boundary transaction**: one
   stamped after the windows began was written by a block that completed an hour, at that block's timestamp and in id
   order. After a preceding boundary has already processed the catalogue, a later write must add a target.
   At the first observed boundary creation or sorting of the inherited catalogue is possible. Every claim of a
   post-clone close is checked in the reverse direction too. The stamped block and its parent must bracket the
   actual hour in the row's key, including across a chain halt. An open or skipped hour cannot claim a close.
   The boundary that stamped the catalogue and every later one closed every target it holds. A target added after
   a preceding boundary must show what selected it on its first close, its metadata under its own symbol and a
   direct XOR pool above one XOR. Each side's closes of one hour share one boundary evidence map. Pool legs have
   distinct canonical asset IDs and canonical unsigned 128-bit reserves. Overlapping route legs and direct XOR
   observations must give consistent reserves, including a direct pool reported in reverse orientation.
   The gate checks these observations before rebuilding scheduled closes with the release's
   `buildAssetHourlyCloseDocumentsAtBoundary` and `deriveAssetPrices`. Each rebuilt close must match its stored
   fields (`hourlyCloses.mandatory.replayed`). A priced close lists the winning route that gives its price. A stable
   has price one and an empty route. An unpriced close lists incident pools that explain its market status. Its `xorPool` is the target's direct XOR pool with both decimals, `null` without
   one and for XOR itself, and absent exactly without metadata. The map also checks target availability, incident
   counts and shared route prefixes. A sibling's observation can establish the liquidity of a pool omitted
   from a truncated list. The competitor check uses the writer's special XOR stage and twelve general price-discovery layers. A visible competitor that wins under every feasible depth and orientation
   contradicts the claim. If reserve depth, lexical tie order or truncated observations could change the
   result, the gate reports `inconclusive-hourly-pool-state`.
   Block-transaction history (history elements and calls, account
   transactions and trades, vault events, orders, burns, network BLOCK rows, history wire aliases) stamped after `P`
   (by its envelope, or by its decoded data where the envelope carries no height) is unexplained (`history-after-P`),
   and so is any other block-versioned document beyond `P` (all but the worker heartbeat). A history wire alias is
   exactly the alias its history row gives (`historyWireAlias`), and every history row written from the windows on with
   a wire hash has that alias, on each side (a wire hash equal to the row's own id is never written). The hourly
   targets are also discovered from every retained close since the horizon: each is in the final catalogue and closed
   at every swept boundary after its first close; a base target's close carries its canonical metadata (XOR with 18
   decimals) and every close its pool observations (count, truncation, at most 16 pools). Retained account-creation
   markers at the admitted anchors (the recovery prefix, the policy checkpoint and the post-fork anchor), and their
   children's parent links, name the anchors' hashes. At each account-creation endpoint (start parent and end),
   and at the endpoints binding a Burn seed or closed-vault archive, each available marker hash and child parent
   hash must agree with its pin. The retained endpoint must independently match its pinned timestamp. A present
   malformed marker, including an explicit null, is a finding even when another observation matches. An absent
   legacy marker can use the admitted fallback.
10. **Memory and event-loop turns.** The comparator checks two independent limits. Its live
    classification and evidence structures have a 1.5 GiB logical budget (`too-many-differences`).
    Sampled V8 heap use plus external memory has a 3 GiB cap (`memory-limit`). Either limit stops
    the CLI with exit 2. A differing chart series shares its entity and type across rows. Each row
    contributes a numeric position and flags. Classification rereads the immutable document at the
    selected sequence. Forward point reads verify the presence or absence of each version's expected
    keys on both sides. The index merge verifies the present owner's key before accepting a difference.
    The logical budget covers live sample timelines, order prices, BLOCK and hash caches, range sums,
    history evidence, and pending classifications. Temporary groups release their charges after use.

    The book check scans every indexed order once per relevant book, retaining at most four distinct late rewrite witnesses for the two writers’ high and low operands. It retains
    timestamp and price tuples only inside the union of the sampled intervals. Rolling and calendar
    queries reuse sums of contiguous BLOCK ranges, and the rolling result cache holds up to 512 entries.
    Asset event contributions use range updates. Calendar obligations query indexed refresh evidence,
    and the hourly schedule carries target additions forward. Reference alignment yields between
    synchronous opens and reuses probes of the same sequence. The scan and history-dependent inner
    loops share a budget of 2,048 checkpoints or 12 ms of elapsed time at a checkpoint. They yield
    with `setImmediate` and check memory on resumption. Page and owner-read byte thresholds also trigger turns.

### Known limits

- Identical damage in both copies can pass. The gate does not establish Stats write reachability and constructor identity for every common row, decode and reindex the entire inherited prefix, authenticate all analytics inputs, reconcile all shared BLOCKs and counts, reconstruct omitted additional targets or one global pool storage order, or authenticate every interior creation count. These are single-copy audit obligations under the owner's split decision. The live-copy audit and its independent review must be completed before activation. [Reproductions and required checks](INTEGRITY-AUDIT.md)
- A historical zero price with a missing target sample needs evidence of registration at that refresh. If the available inventory cannot decide it, the gate gives `inconclusive-pool-target-registration` (exit 2).

- A restart that resampled the private writer's tip exactly at `P` (an empty restart at `P`) is named by a rollback
  interval that ends at `P` (`--rollback-start P --rollback-end P`, or a wider one that starts after the session; when
  the session itself ended at `P`, by `[P, P]` alone, the one rollback interval that may touch the session). Its second
  refresh at `P` read the DAY rows the first one had published, so the daily-open rule expects, under the histories
  with such a restart after a refresh that sampled at `P` (a serial height, or the session's closing refresh), the
  value that second refresh computed (a book's change against its own new DAY row instead of yesterday's), and under
  the others the single refresh's; a stored value that only histories already excluded give is unexplained. Nothing
  else stored distinguishes the two refreshes: where their values differ, a restart at `P` that was not named fails
  closed, and so does a named one that did not happen. The live writer's own restarts are not modelled.
- Physical replay uses the database's compression mode and the pinned Kasumi encoder. A repository encoder can preserve the field order supplied by its caller. Fresh fixed-layout rows are also checked against their producer's key order or their deterministic counterpart. A reachable calendar seal can append a previously absent calendar or replace it in place. For a differing encoding of a completed full HOUR or DAY sample, a warm cache reaching farther than the
  evidenced predecessor or the 30-day range cannot establish the needed changing seal. The comparator fails
  closed with `immutable-reencoded` when no surviving history establishes it.
- When a difference requires a calendar seal, the gate looks for a compatible sampled refresh on the side claiming it. It checks predecessor reach, successor, earlier cache-backed seals in the same process and the other calendars that this cache would have completed. A following-bucket refresh can seal all four types. The historical HOUR/DAY loop can also run later, on either side, when its previous cache watermark allows it. A private restart resets that watermark. If the first possible refresh conflicts with a companion calendar, the search includes later eligible refreshes under the same history. A refresh proved to have streamed supplies no seal evidence.
- A 30-day bucket starts more than 30 days before any refresh that can complete it, so the block before it is outside every cold load of such a refresh. The writer completes a MONTH only from a cache loaded by an earlier refresh of the same process and updated incrementally since (`trimRollingNetworkInputCache`, chain.ts:10748). The gate therefore accepts a MONTH seal in the following bucket when such a cache can have existed: after a named restart of the private writer, or after the last refresh known to have run without its cache, the first refresh must still have loaded the block before the bucket. Before any of these the age of the cache is unknown and the seal is accepted. Whether an unobserved cache was really kept, or trimmed meanwhile, is not decided, and a MONTH seal is required only where a proven cache range reaches that block. The next such boundary is 2026-12-03T00:00:00Z.
- The network history model uses each surviving combination’s divergence and write times. A shared pre-clone
  flush can remain in a bucket through P, including inside a widened startup interval, when that combination
  requires no later write. An observed sample in the bucket still proves a write. Intervals that exceed the
  documented candidate limits require a narrower run.
- Whether a refresh held its calendar cache is known only from the full network rows it left: a row still carrying its
  bucket's calendar through its own block proves the cache (and the seals made by then are required), a DEFAULT, HOUR
  or DAY row without a calendar proves a refresh that streamed when its bucket's predecessor was in reach, and a refresh whose rows a later refresh of the same
  buckets overwrote, or whose calendars a later refresh completed, proves neither. In practice the proof comes from a
  side's last refresh (its rows at `P`), which binds every HOUR and DAY row of the 30 days before it and the bucket
  before its own. A DEFAULT or MONTH seal owed only by an earlier refresh that left no proof is not required, and one
  side's seal of the bucket before one of its refreshes is accepted when no refresh of the other side is proven to
  have held the cache that completes that bucket: an unsealed DEFAULT row beside a cache-backed refresh that left no
  proof passes, and so do unsealed HOUR and DAY rows of a writer whose last refresh streamed.
- A complete refresh that fails after its block committed is owed: the retry repeats it at the same checkpoint, but
  when a newer block is indexed first, that block's own refresh takes the owed snapshots over (chain.ts:5361, :5493,
  :6244, :6272) and samples at its own, usually non-serial, height instead. No stored row records that this happened
  (the worker status keeps only its last error and no block), so the case is not modelled. It is **reported as
  undecided** (exit 2, `inconclusive-refresh-displaced`) where the displaced samples are there to show it: a side
  holds samples at a non-serial height after the divergence and none since its last owed refresh. The reference
  owes serial samples. Its delayed sample may land on the private closing block. The private writer can retry
  a serial or session-closing refresh outside its catch-ups and named restart intervals. Without that evidence the gate fails closed as before: owed samples that a later *serial* refresh
  absorbed (25 or more blocks of failed refreshes, or a retry that happened to succeed on a serial block) read as a
  lost refresh; a private sample inside a named restart interval is read by the restart rule; and one owed from
  before the databases diverged is a difference. Compare a range in which neither writer logged a failed Stats core
  refresh (`Failed to refresh the complete Stats core`, `Failed to index finalized block`).
- An entity that left storage between two of its samples (a drained pool's reserves entry removed and later
  re-created, a book deleted and re-created) is sampled by no refresh in between, and no stored row records its
  absence (history rows do not say that a reserve entry or a book was removed). It is **reported as undecided** (exit 2,
  `inconclusive-entity-lifecycle`) for a pool or a book missing from a refresh after the divergence, from the
  session's closing refresh, or from the only closing block a restart interval admits, that the same database samples
  before and after. It stays a difference where the missing sample is decidable: the other writer sampled the entity
  at that very height, or the same refresh also lacks an asset (assets never leave storage).
- The indexed horizon check certifies the rows and their order. The writer also applies its configured
  `ROCKSDB_QUERY_MAX_SCANNED_ROWS` to a timestamp boundary tie group (chain.ts:5143). The stopped databases
  do not record that setting. The comparator records tie entries examined and does not measure the live
  writer’s query resource budget.
- The scaled production-shape spec exercises the dense 30-day BLOCK horizon, a long catch-up across
  40 assets, and orders spread over about 28 million heights. Suffix length, sample density, and the number
  of orders inside the sampled intervals all affect the peak. The complete index merge and reverse owner
  reads still take time proportional to indexed keys. The [I5 report](reviews/codex-9-f3cee5d-i5.md) gives the
  measured sizes, load and assumptions for extrapolating to Pi. A full Pi pair under the Linux 7 GiB
  `MemoryMax` remains unmeasured. The unit also accounts for memory outside V8. Synchronous native
  opens and reads, a single document decode or pinned release call, garbage collection and host
  scheduling can exceed the cooperative interval. `maxTurnGapMs` measures that elapsed time.

- A book's *absolute* high and low are only bounded (the open exact; the extremes covering its own samples' closes and
  the stored order versions those samples saw) where an order of the book was rewritten after the window's first
  sample: each order event rewrites the order's one document with that event's block, timestamp, status and price
  (`createOrderBookEventDocuments`, chain.ts:8863), so a later event hides the version the sample saw. A stored order is
  such a later version when its status is not `Active` (a fill, a cancellation, an execution) or when it is `Active`
  without a positive price (an update: only a placement names the order's price, :8882). Such a row's extremes still
  cover its own smaller rows' (each sample's rolling window of a larger bucket contains its window of the smaller
  one), and they are tied to the other writer's row: the two writers' samples of one height saw the same close and the
  same order versions. Equal timelines require the same operand strings for open, high and low. A nested timeline
  must fit within the other range. For differing timelines, the two folds share any inherited extreme and use the
  same operand at a shared sample. The joint check assigns hidden price operands to distinct rewritten orders. One placement cannot be two different positive prices. It may be followed by a zero-price update. A hidden operand must be visible at compatible sample heights before its surviving rewrite. Numeric ties keep the writer's first operand with its original spelling. What stays unverified is an extreme both
  databases agree on, or one a side's own additional sample may explain, beyond the stored versions: the receipt counts
  each accepted row and side whose extremes were only bounded (`notes.bookExtremesUnverified`), and the pairs tied by
  equal (`notes.bookExtremesMatched`), nested (`notes.bookExtremesContained`) or non-nested
  (`notes.bookExtremesNonNested`) sample heights. An `Active` order
  stored with a positive price is taken as its placement: if an update ever stored one, a genuine extreme only its
  earlier version explains would fail closed.
- Prices at `P` are recomputed for assets and pools only. A book's liquidity (and so the book stocks of the network
  rows) sums its orders' own USD amounts, stored at their events or valued from limit-order storage that no row
  retains, and its price comes from that storage's best levels: they are checked against the samples and the stored
  orders as before, not recomputed. An asset's `liquidityBooks`, a pool's token supply and APY, and the supply of an
  asset are storage reads of that refresh and are compared with its own samples only.
- A priced route can cross an asset outside the hourly catalogue, such as XSTUSD. Replay uses the decimals recorded
  by the closes and the optional block-hash-pinned historical metadata. A missing precision needed to reproduce a
  route gives `inconclusive-hourly-metadata` (exit 2). Competing routes use the pools and priced anchors visible
  across all targets' closes. The gate gives `inconclusive-hourly-pool-state` (exit 2) if the unknown
  depth of a pool could change a direct XOR quote's priority, a direct pool's unrecorded storage orientation
  could decide a lexical tie, or unobserved reserves beyond a truncated list could change its market status.
  A route composed entirely of unobserved pools is outside this proof.
  A target's closes before the catalogue's own block are owed from its earliest retained close on: both databases
  losing exactly a target's first close (at a boundary other than the one that wrote the catalogue) reads as the
  target having been selected one boundary later, provided that later close shows what selected it.
- Differing pool time rows are checked against the writer’s indexed movements. Book volumes at different sample heights and network stocks at different write heights retain their shape, nesting and within-refresh checks as applicable. Asset mint, burn and both volume fields
  are replayed from retained history for each covered sample. Fee conversion assumes canonical XOR18,
  checked against the registration at `P` when present and the required XOR metadata at swept hour boundaries.
  The comparator reconstructs the prices at `P` from that refresh's registrations and published pools. At other
  heights it checks same-side pool/asset price agreement, fixed stable prices and any coincident finalized close.
- The suffix-document checks apply after the earliest window's parent. Earlier rows can still supply
  evidence for anchors, indexed horizons, calendar totals, projections, book orders, asset economics or
  sample price joins. Chart documents are decoded before sample bookkeeping, and every streamed index
  entry requires an owner. A pre-admission market bucket whose BLOCK sample is missing supplies no evidence
  of a later write. Full forward reconstruction of all documents inherited from the clone is outside this check.
- Absolute count floors use the writer’s provably post-clone keys. A vault event ID includes its vault, height,
  method and optional occurrence number. A history element’s fallback height/index ID can also prove insertion,
  as can the matching account-transaction and call IDs. Extrinsic hashes, incoming request-hash mint IDs and
  mutable order IDs alone establish no insertion height. Count deltas still apply to all differing documents.
  The receipt records shared drift beyond these checks. A collection count that one writer alone rewrote with
  an unchanged value (it deleted and re-inserted the same number of documents: an entity that disappeared and
  returned on one side) is unexplained: the gate fails closed.
- The read-time projection evidence (earlier accounts, incoming bridge, activity coverage, archived counters, bridge
  history repair) is loaded and recorded; no stored document binds it.
- Platform-specific native packages are not pinned by the tool: msgpackr's native extractor is disabled, and the native
  RocksDB package the repository module imports decides nothing; the controller's staged-release inventory covers them.

### Open findings of the last review

The tenth review examined `a390857`. Its shared-damage findings remain open in the single-copy audit. Under the owner's 29 November decision the activation gate does not certify B1–B4, the common BLOCK and count damage in B5/B6, B9, the common ordering case in B10 or B14. The audit also covers economic facts and inherited extrema outside the differential proof. Run the audit on a read-only copy of the live database and review it before activation. [Round-ten review](reviews/codex-10-a390857.md) · [Integrity audit backlog](INTEGRITY-AUDIT.md)

The gate addresses one-sided B5/B10 through immutable BLOCK, history and ordered boundary comparisons. B7, B8, B11–B13 and B15 have targeted checks for differing economic records, shared order operands, denomination reads, calendar seals, physical bytes and inherited extrema. I1–I3, I5 and I6 cover genuine price routes and missing registrations, corruption precedence, receipt counts, positive controls and optional streaming through P. The two earlier reviews document the original examples and fixes. [Round nine](reviews/codex-9-f3cee5d.md) · [Round eight](reviews/codex-8-374c99f.md)

**I4 resource limits.** The merged round-nine I5 work replaced per-key deferrals with compact chart positions, bounded retained orders and rolling results, indexed calendar evidence, instrumented inner loops and preserved resource counters on controlled stops. Its pinned native 300,031-block measurement included 480,080 reference-only asset BLOCKs. The logical peak was 500,057,327 bytes and the maximum measured turn gap was 274.8 ms. These results answer the tenth review's pre-merge estimate. Peak RSS on live Pi data under the 7 GiB Linux cgroup remains unmeasured. [Implementation and measurements](reviews/codex-9-f3cee5d-i5.md)

## Allowlist

Default: **must be identical**. Each rule follows from the writer source of `dd90c45`; `lib/allowlist.mjs` carries
the same facts and `test/units.spec.ts` pins the source lines. `lib/release.mjs` refuses, before loading anything, a
release whose writer (`chain.js`), any module of the writer's own import closure (the helpers the allowlist cites, such as
`worker/denomination.js`) or any module in the whole import closure of what the tool loads differs from the reviewed
build (`ALLOWLIST_BASIS`, 52 files), or whose decoder or address-codec package trees (msgpackr, ordered-binary,
`@polkadot/util-crypto` with their dependencies; `PINNED_PACKAGES`) differ; msgpackr runs without its native extractor.

**Sample heights.** Serial refreshes sample when `height % 25 === 0` (chain.ts:6272). A catch-up indexes `[S, C]`
with `refreshDerivedState: false` (:5046, :5077, :5448), so it skips the serial samples in `[S, C − 1]`, and its
closing refresh (`runStartupMaintenance`, :3767) samples at `C`. Every sample writes the entity's row of every chart
type, BLOCK included (retention `all`, :2770, :11117), so each database's own BLOCK rows say when it sampled.

| Family (receipt name) | What may differ | Why (writer source) |
| --- | --- | --- |
| `assetSnapshots:BLOCK`, `poolSnapshots:BLOCK`, `orderBookSnapshots:BLOCK` (`chartSample`) | A reference-only row needs a serial height skipped by the private writer. A private-only row needs a closing height. Each is a fresh sample with a flat price and zero mint, burn and volumes. A registered target's same-side BLOCK sets the pool price at that height and timestamp. Proven absence of registration requires zero. Fixed stable assets close at one. At a shared height the only possible difference is an asset's unavailable optional denomination (`null`, `denominationUnavailable`). A surviving history must explain both samples, including the serial or inherited reference sample and the private serial or closing sample. A private-only closing cannot excuse an invented reference sample. The corresponding time rows, even outside a window, must have that side's last sample, state and OHLC. | `createAssetDocuments` :11121, `createPoolDocuments` :11215, `createOrderBookDocuments` :11909, `readSnapshotDenominator` denomination.ts:12 |
| same, DEFAULT/HOUR/DAY/MONTH (`chartSample`) | Each sampled bucket from the earliest possible divergence through `P` must exist, including after all windows close. Each side's row must have the last sample's stamp and state (asset supply, denominator and close, pool reserves, token supply, token price, liquidity and close, or book liquidity and close). Asset and pool opens and extremes follow sampled closes and the smaller buckets they formed. One common inherited open and feasible high/low must fold to both results and contain the observed closes. Book extremes also include eligible orders in each sample's rolling window. Both writers share an inherited prefix and the winning operand at shared samples, including its spelling on a tie. Equal timelines require equal OHLC strings. Nested timelines constrain the smaller range. A different extreme in either timeline requires a feasible operand there, including on non-nested schedules. A hidden placement supplies one price. The high and low on both sides must have mutually compatible order witnesses before the surviving rewrites (Known limits). Asset supply, pool reserves and pool-token supply are canonical u128 integers. A pool's token price is its liquidity divided by its token supply (zero at zero supply), and its chameleon reserves and volume are zero. At the same last sample only open, high, low and an unavailable asset denomination may differ. Asset mint, burn and both volumes must match replayed history. Differing pool rows must match the oriented quantities and USD volume from indexed movements. A closed asset hour requires a real boundary and consistent cross-target evidence. Its envelope, id, asset, type, timestamp, denominator, close and `closeEvidence` must agree across databases. Its sampled fields exist exactly when that side sampled the hour. | `mergePriceOhlc` :2440 and analytics extrema :11198, :11279, :12003, `prepareAssetHourlyCloseDocuments` :6334, `buildAssetHourlyCloseDocumentsAtBoundary` hourly-history.ts:314 |
| `networkSnapshots:DEFAULT/HOUR/DAY/MONTH` (`networkAggregate`) | One surviving restart history must explain every row. Each side retains its last write to the bucket. The reference samples serially. The private writer samples serially outside skipped heights, flushes pending flows when indexing the successor block and writes a full closing sample at `C`. A flush has the prior block's stamp but counts at its actual write time. A full sample or flush has the writer's exact fields and types. Total liquidity equals the sum of its parts, and stock fields agree within a refresh. Rolling totals are replayed where the BLOCK window is complete. At one height only calendar sealing and the stock fields a flush lacks may differ. An open calendar through the row's own block proves its refresh held the cache. A full sample may stream without a calendar at any independent refresh through P, including after the session. A later seal needs a compatible cache-backed refresh under that same history. An owed seal needs a valid calendar with matching key, range, successor and replayed BLOCK totals, even on byte-identical rows. A catch-up flush carries a completed calendar when its bucket's predecessor exists. Under each candidate's divergence `D`, a pre-clone row can remain if that writer owes no later write. Neither side may lack a clone row below `D − 1`. Its surviving versions can differ only by an eligible seal. It may retain the pre-Stats account counts. A previous-bucket seal requires a feasible sampling refresh on that side and no contrary cache obligation on the other. A restart’s subsequent cache-backed refresh can seal retained HOUR/DAY rows outside the windows when its cache reaches the predecessor and its previous seal permits a changing write. A restart proved to have streamed at every eligible refresh cannot explain one. Only the calendar changes, with the Stats account-count rule (`seal: true`). A differing encoding of a completed full sample needs a post-clone write and a feasible changing seal on the same side. Network BLOCK rows must be identical. | `createNetworkSnapshotDocuments` :12090, `advanceNetworkBackfillWindow` :12288, startup rebuild :5101, :5179, `createCompletedNetworkCalendarDocuments` :12193, `networkCalendarFlows` :12168 |
| `assets:assetDayOpen`, `assets:assetWeekOpen`, `orderBooks:orderBookDayOpen` (`dailyOpen`) | `priceChangeDay`/`priceChangeWeek` only, when each side's stored value is **exactly** what its own refresh at `P` computed: `percentChange` of the open its own DAY rows gave that refresh (every stored row as stored, except the bucket of `P`, which that refresh rewrote and which existed before only if that side sampled earlier that day, then with its open and that sample's timestamp; assets: today's row, else none; week: the earliest; books: the latest within 86,400 s), or the current price where none did, against one price at `P` for both sides (the close of a BLOCK sample at `P`; else the asset's price, or the book's price, its best levels or, where the stored last fill is its exact price, the day's latest order); every derived field of both sides is checked, differing or not; and the source bucket meets a window or `P` is a closing block. Under a restart history in which a restart resampled `P` after a refresh that had sampled there, the private value is the second refresh's, which read the bucket of `P` as the first one published it (stored, at `P`'s timestamp); the surviving histories are narrowed to those that give the stored value | `buildAnalytics` :10822 (:10868–:10890; input query :10269), `percentChange` :2450, used at :11148, :11149, :11960 |
| `updatesStreams:reconciliation` (run bookkeeping) | `data.generation`, when both markers are valid published receipts; `data.normalizedRowsSha256` when it is each database's own core digest; `data.nominatorCount` and `data.closedVaultHistorySha256` when one side published `null` (a failed or stale optional read) and the other a valid value | `randomUUID()` per commit (stats-recovery.ts:311), the digest of the core rows (:318) |
| `updatesStreams:workerStatus` (run bookkeeping) | the document, when both parse with the writer's `parsePersistedWorkerStatus` and neither reports a block indexed after `P` | lifecycle and wall-clock heartbeat (worker/status.ts:61, chain.ts:2859) |
| `updatesStreams:chainState` (run bookkeeping) | the envelope `timestamp`, a positive integer on both sides | `Date.now()` at commit (chain.ts:3895) |

Everything else must be identical: every per-block row (history in all variants, historyCalls, accountTransactions,
accountTrades, vaultEvents, orderBookOrders, xorBurns, accountMeta, accounts, network BLOCK rows with their
account-creation markers, history wire aliases, the Stats cursor with its coverage, `chainState` data,
`chainIdentity`, hourly closes and their target catalogue), pools and the core streams, and retained evidence.

Pool and book volume at different sample heights and network stocks from different refreshes have the
constraints described under Known limits.

**Scope.** Documents are compared as retained at `P`. Immutable per-block rows are therefore compared for every
block; documents that later blocks overwrite (accounts, the cursor, `chainState`, core rows and streams, chart
buckets) only in their versions at `P` (`receipt.scope`).

## Receipt

`schema: polkaswap-stats-backlog-offline-compare-v1`.

| Field | Content |
| --- | --- |
| `tool` | sha256 of each tool file (`compare.mjs`, `lib/*.mjs`) and a combined digest |
| `release` | root, allowlist basis, pinned files, every dist module imported (closure, sha256), package versions and digests (msgpackr, ordered-binary, msgpackr-extract) |
| `addon` | path, sha256, `native`, `binding` (`commit`, `platform`) |
| `inputs` | all arguments, `evidenceEnv` included |
| `scope` | what "identical at P" covers |
| `databases` | per database: real path, MANIFEST identity, sequence bounds, format version; private: strict open and sequence; reference: aligned sequence `N`, heights at the bounds, probes, strict-open result |
| `checkpoint` | `P`, hash, timestamp, genesis, admission digest, `statsState` per database (capabilities, coverage with the public Burn interval's start and seed pin, problems), `evidence` (each entry), `markerChecks` |
| `restartHistories` | the combinations of restart histories: `admitted` (the product of each window's admissible histories), `evaluated` (at most 4,096) and `surviving`, derived once all checks finish. A window with zero candidates yields zero admitted, evaluated and surviving combinations. Any mandatory finding leaves zero survivors. Per-window surviving counts and ranges come from that final global set |
| `windows` | each window: exact or containing, first/last/closing block, timestamps, `evidence` (one-sided samples, the private writer's serial samples, `closingCandidates`, `startRange`, `uncertain`, and the `surviving` closings and starts) |
| `scheduleUncertainty` | On exit 1 where a proven failure coexists with an unresolved refresh schedule, `code` and `details` identify the uncertainty. `restartHistories` is null. Optional `undecided` counters identify deferred differences and dependent index/count keys. Independent checks retain their own outcomes. |
| `counts` | per collection, history group, collection index keys and metadata keys: private, reference, identicalBytes, encodingOnly, allowlisted, unexplained, onlyPrivate, onlyReference; keys scanned |
| `requiredIdenticalEvidence` | `historyGroups`, `windowHistory`, `rollingHorizon` (contiguous primary BLOCK range and each side’s height entries, timestamp boundary probes and tie entries under `indexes`), `calendarSeals` (cache-proving and streamed refreshes per side, distinct retained rows owed an ordinary cache-backed seal under `sealsOwed` and those verified by BLOCK replay under `sealsVerified`), `assetEconomics` (`complete`, checked side-specific rows under `rows`, retained history inputs under `historyElements`, sampled `poolPriceJoins` and `stablePrices`), `differingEconomics` (`complete`, `indexedHistoryElements`, side-specific `poolRows` and `coreAssets`), `orderHistory` (index entries read, versions inside sample windows, charged bytes for those versions), `hourlyCloses` (`claimsChecked` counts side-specific claims checked against their hour, including surplus claims. Under `mandatory`, `boundaries` counts actual hour transitions, `rowsChecked` counts scheduled target-hours and `replayed` counts side-specific closes rebuilt at boundaries with consistent evidence), `inventoryAtP`, `coreCoherence` (core rows checked and per-side `fromSources` registration, pool and priced-asset counts), `refreshes` (sampling refreshes since the windows began per side), `notes` (`bookExtremesUnverified`, `bookExtremesMatched`, `bookExtremesContained`, `bookExtremesNonNested`) and repository metadata |
| `consistency` | index entries of differing documents, `suffixDocuments` (documents written from the windows on: decoded documents, history rows bound to their blocks, account projections checked (`projectionsChecked`), forward and reverse membership checks (`indexKeysChecked`, `reverseIndexKeysChecked`) and mismatches), collection counts and drifts with the documents each side inserted after the clone, index prefix counts with expected deltas, core publication per database, index and count key verdicts, retained bytes |
| `encodingOnly` | total, per collection, bounded examples. A `writer-encoding` finding rejects an invalid physical encoding and `writer-field-order` identifies a contradiction with deterministic producer order |
| `allowlisted` | total, per family, `uncertain` (rows only some restart histories explain), bounded examples (field paths, daily-open evidence, `uncertain`, `seal`, `denominationUnavailable`), family descriptions |
| `measurement` | per window (a bucket meeting several is labelled `session+startup`) and family: rows, onlyReference, onlyPrivate, differing, up to 2,000 itemized buckets (`rowsInOmittedBuckets` beyond), field-path histogram, examples; `run` for bookkeeping |
| `unexplained` | total, per kind (`document`, `history-link`, `writer-encoding`, `writer-field-order`, `rolling-block`, `chart-sample`, `network-sample`, `derived`, `window-evidence`, `stats-state`, `history-after-P`, `core-publication-inconsistent`, `index`, `index-inconsistent`, `count-inconsistent`, `meta-count`, `meta-indexCount`, `meta-metadata`, `immutable-reencoded`, `undecodable`, `unknown-key`), per collection, bounded details |
| `timing` | `scanMs` covers the merge and its deferred document checks. `keysPerSecond` counts union keys per scan second. `pageBytesRead` counts logical packed range-page bytes per side, including range scans for evidence. `pageBytesPerSecond` divides their sum by scan time. These rates exclude point-read bytes and do not measure storage-device I/O. `memory` records sampled heap, external, their simultaneous sum and RSS, the peak and current logical charges (`retainedBytes`, `currentRetainedBytes`), the two caps, the number of samples and actual cooperative turns, and the largest elapsed gap from comparison start to a turn, between turns or through the final check (`maxTurnGapMs`). Controlled stops carry the partial counters. An error before the comparison starts carries the available memory sample. |
| `process` | `maxRssBytes` is the OS process high-water mark sampled immediately before serializing and writing the receipt. It includes native memory and earlier process activity. Later serialization, filesystem cache charged to the unit, and other unit processes are outside this measurement. |
| `verdicts` | `requiredIdentical` (nothing unexplained); `historyIdentical` (and every history group identical apart from the `chainState` commit time) |
| `error` | only when the comparison could not run or could not decide (`code`, `message`, `details`) |

## Tests

```sh
ops/stats-backlog/offline-compare/run-tests.sh <release root with dist/ and node_modules/>
OFFLINE_COMPARE_ADDON=<reviewed addon exporting LiveDatabase and ReadOnlyLiveDatabase> ops/stats-backlog/offline-compare/run-tests.sh <release root>
```

`run-tests.sh` places this checkout's comparator beside the sources of the writer it certifies and a symlink to the
release's locked `node_modules`, then runs vitest with `vitest.config.mjs`. The writer sources (`src/`, `tests/` and the
manifests) are the exact blobs of `3ed713b1a3f3ef7e99369e60e40d6cd99efcceee`, the last commit before RocksDB left
`src/`; their `src/` is that of the pinned release lineage, so a later change on `master` cannot alter what is tested. Without `OFFLINE_COMPARE_ADDON` the databases are written and read through
`test/fake-kasumi.cjs`, an in-memory implementation of both binding contracts; with it, through the real binding.
Every database is written by the writer's real repository code (RocksRepository over KasumiStorage). The tests run
the CLI through `test/compare-test-readers.mjs`, which admits their JavaScript readers and then calls `compare.mjs`'s
`main` unchanged. The evidence archives the release requires to be root-owned are reported so by
`test/root-owner-shim.mjs`, a preload the tests pass to the tool's process only. `test/failing-kasumi.cjs` wraps the binding under test and fails its point reads or
pages after a given number, as a damaged block would, or returns pages whose keys do not ascend. Each test allows 300 s
per pair it builds;
`OFFLINE_COMPARE_TEST_TIMEOUT_MS` raises that unit on a loaded host (a test that exceeds it is reported as a timeout).

- `test/units.spec.ts`: canonical comparison, key and envelope decoding, the sample model, the writer arithmetic,
  counted index keys, CLI, MANIFEST, the codes of failed native reads, release loading (a release in which an
  importing module, or the comparator itself, would resolve another copy of a pinned package), the Burn seed handover,
  the amounts its receipts can add and an unseeded interval, and the source lines the allowlist cites.
- `test/units.spec.ts` also tests, on the writer's own functions, the rules that need several boundaries or a
  classifier's own inputs: what a refresh publishes from registrations and reserves (nothing where they price
  nothing); the hourly target schedule across catalogue growth (a target's first and middle closes removed, a
  catalogue stamped where no boundary wrote it); every close of a boundary rebuilt from its own evidence, and each
  kind of evidence the boundary writer does not emit; the unavailable-denomination exemption on stale rows, foreign
  state and a height one writer never wrote; book extremes for equal, nested and unrelated sample heights; and the
  day change of a second refresh at `P` per restart history.
- The synthetic pair (`test/helpers.ts`) models two copies of one database. The private writer drains the session,
  skips intermediate samples, takes a closing sample and flushes sealed flows. The reference samples serially.
  Both use pinned evidence files. The retained rolling horizon includes 14,420
  six-second BLOCK rows before its first synthetic height and 4,500 older ones ten minutes apart, back to 32 days. The
  writer requires a row before the 30-day cutoff and one row per height with nondecreasing timestamps. Its own
  fixture in `tests/chain-stats-backlog-fixture.ts` seeds the horizon the same way. Every refresh of both
  writers held its calendar cache, so each network row carries the seals those refreshes gave it: a full row whose
  bucket ended is sealed once a later refresh of that writer falls in the next bucket (an HOUR or DAY row: once any
  later refresh exists).
  It is built from its own sources: three registered assets and two pools whose reserves the writer's
  `deriveAssetPrices` prices (fixture helpers `poolsAt` and `publicationAt`), sampled by every refresh, and hourly closes built by
  the writer's `buildAssetHourlyCloseDocumentsAtBoundary` from that state. The chart fixture runs the actual
  `ChainIndexer.buildAnalytics` on its retained history at each sample height. Its swap legs, XOR network fees,
  asset burns and bridge mint rows determine the expected aggregates. Live bid and ask inputs and retained active
  orders supply the book price and reserves. The writer merges those inputs and produces the core asset and book
  documents at P. Book and network liquidity reflect the same live orders. Fixture arithmetic for pool token prices
  and network totals is independent of the comparator.
  Changing the closing reserves reprices XOR and VAL. The sampled VAL pool and the network liquidity of
  that refresh use the same new marks. In the synthetic suffix, each executed swap supplies the parent-priced USD
  amounts of both history legs and the block's executed volume. A signed call supplies each suffix block's transaction
  count and fee. History elements and account projections use the writer's constructors. Vault and order events use their producer IDs. The original unreachable child IDs are reserved for damage cases.
  The older BLOCK rows supply the synthetic rolling baseline.
- `test/synthetic.spec.ts`: that pair passes; changed or missing rows in every history collection fail; impossible samples,
  payloads, opens, highs, state fields and day changes fail; rows both databases hold and buckets neither holds are
  checked; network flows, calendars and seals; named and unsupported restarts with their histories and an uncertain
  flush; an empty restart at a shared tip, the completeness of a restart's seals (beside a live writer that streamed
  throughout, and one whose completed rows prove a cached refresh that left older hours unsealed), and a restart's closing refresh
  against the entities it sampled and the assets its surviving rows count; missing closing samples; mandatory hourly
  closes and their evidence; integer quantities, the pool token price and the stocks of the full rows at `P`; a book
  price no sample explains; history stamped after `P`; count keys out of scope or on one side only; bounded and exact
  book extremes; bookkeeping; states the reader would not serve (Burn, worker status, the row of `P`, campaign,
  coverage, vault digest); evidence missing, mispinned, half given, not root-owned, or not bound; a closed-vault digest
  against its archive and the retained vault events; index and count damage; encoding-only rows; exact alignment with
  a torn tail; references not covering `P` or behind it; a native point read or page that fails (exit 2, `read`) and
  keys that do not ascend (exit 2, `key-order`); refreshes that skipped an entity or mixed denominations, and one
  side's unavailable denomination; network rows against the version the clone held, and its account counts; an
  incoherent core and streams, pool rounding and book stocks; history wire aliases both ways, history after `P` by its
  decoded height, re-encoded clone rows, lost count keys and re-encoded prefix counts; a catalogued target from its
  first close, the hourly catalogue and close evidence; seals two restarts could have made; the worker status
  implication; refusals, including a JavaScript reader by the shipped CLI; a lost serial refresh, flushes written at a
  session's first block, seals of a whole day a restart owes and either side's first-loop seal, rewrites narrowing the
  restart histories, a lost index-prefix count, impostor prices, nested flows, aliases, catalogue members, close
  metadata, anchors and heartbeats.
- `test/provenance.spec.ts`: every row tied to the write that produced it, each case beside the writer-consistent pair
  it must not reject: a day's flows below the closed hour's that the same sample wrote before the windows, a
  fabricated mint, a mint the history gives and one a row omits; history after the windows that both databases hold
  unreadable, bound to another block's hash or time, or without its timestamp index entry; a session without its
  rolling horizon (and a restart that could only have resampled its tip); the seals a refresh owed once one of its
  rows proves its calendar cache, a reference seal beside a private refresh that streamed (with the later refreshes
  cached, and streaming throughout) and a seal no refresh can have made; a re-encoded network row with and without a
  write or seal after the divergence, a re-encoded collection count, and collection and prefix counts below what each
  side inserted; two restart intervals widened (a pre-clone catch-up's skipped height, an unavailable denomination at
  `P`) and an obligation no history escapes; and the surviving count after a stock disagreement.
- Round 9 regression groups exercise shared post-session buckets (missing chart or network rows and a stale last sample),
  a completed DEFAULT with a negative count, a retained HOUR with bad totals, identity or endpoint, and an
  unchanged raw legacy calendar with its exact account sum, and market observation siblings built by
  `ChainIndexer` with a missing or stale bucket. Other cases remove history parents and their account
  projections, add duplicate and orphan index entries, remove an indexed horizon height or timestamp boundary,
  use a tied boundary, damage chart bytes, hide a canonical height in the decoded payload, and corrupt pinned markers.
  Count tests use actual post-clone vault and fallback history IDs and their counted prefixes. Encoding cases cover
  unreachable and unchanged seals and non-writer envelopes. Restart cases widen an interval over an inherited flush
  and exhaust every history on a mandatory chart obligation.
- `test/calendar-stream.spec.ts` introduces a 306-second boundary gap. A streaming refresh’s DEFAULT stays
  calendar-free while a later cached refresh seals that earlier refresh’s HOUR and DAY.
- `test/calendar-writer.spec.ts` drives the release's own analytics, network rows and seals over the fixture's BLOCK
  rows, process by process: whichever refresh of a process first holds its cache completes every retained HOUR and DAY
  with whatever else it completes, a restart's first cached refresh completes exactly the two hours the streamed clone
  of `test/synthetic.spec.ts` holds unsealed, and a MONTH is completed only from a cache loaded before and kept since.
  It then compares the pairs two writers of one clone end with under 18 schedules of cached and streamed refreshes
  (`OFFLINE_COMPARE_ALL_SCHEDULES=1`: all 256), each of which the gate accepts.
- `test/calendar-month.spec.ts` ends a 30-day bucket at the session's midnight. The pair passes with the MONTH the
  reference's kept cache completed, and with the MONTH a refresh that streamed left open. A MONTH completed after that
  refresh lost the cache fails.
- `test/catalogue.spec.ts` exercises two hourly boundaries with seven writer-built closes on each side. The unchanged
  catalogue keeps its earlier stamp. Restamping it on both sides at the second boundary fails.
- The round-nine regression cases also cover a false close on the hour still open at `P`, a failed serial refresh
  retried on the private closing block, fabricated asset volume or burn, a disagreement between a sampled pool and
  its target asset, old order versions on diverging schedules, and operand spelling on equal schedules.
  The book tests compare the writer's selected spelling on non-nested timelines. Boundary tests cover invalid
  asset identities, u128 endpoints and overflow, inconsistent reserves, competing routes, and VAL priced through
  XSTUSD with the pinned historical precision, a missing precision, a different precision and a wrong block hash.
- `test/horizon.spec.ts`: opt-in (`OFFLINE_COMPARE_DENSE_HORIZON=1`): the same pair with its whole horizon as six-second
  blocks (464,420 BLOCK rows before the first synthetic height), written in bulk once; it passes, the walk covers the
  432,001 blocks below the session's parent, and one block lost from both copies 25 days back fails. It prints what
  building and comparing it cost: on the development host 113 s with the stand-in binding and 618 s with the real one
  (writing the pair 69 s and 596 s, the two comparisons 40 s and 21 s; `evidence-20261128-provenance.json`). The
  default pair is written once per spec in 10 to 15 s, and each of a suite's several hundred copies of it is compared
  in 4 to 20 s, depending on the host's load.
- `test/synthetic.spec.ts` also checks, on that pair: book extremes equal
  for writers that sampled alike and nested where one sampled less; a reference sample invented at a private-only
  closing height; prices and liquidity at `P` against the registered assets and published reserves (the eighth
  review's unsourced core, a repriced asset, a revalued pool, other decimals, the exact pool stocks); the hourly
  catalogue against its boundary (grown on a block that completed no hour, at another timestamp, its new target's
  close missing, and grown genuinely) and closes the boundary writer does not build (a price off its route, a direct
  pool for XOR, an unknown market status); a refresh displaced to the next block and a pool missing between two of
  its samples (undecided, exit 2; a difference where the other writer sampled it); and a restart that resampled the
  session's last block, with the day change its second refresh computed.
- `test/session.spec.ts`: a **genuine** session against the serial drain through `ChainIndexer` (UTC midnight inside
  the session; real refresh and analytics over moving asset, pool and order-book storage; real hourly closes; the
  fixture's pinned account-creation and Burn seed files and a real campaign archive). Compared at `P` and at `e`.
  A pool listed in the pinned hourly state before the midnight boundary makes the writer itself grow the catalogue
  there; every published price and pool liquidity is recomputed from the writer's own registrations and reserves, and
  every close of both boundaries rebuilt from its own evidence.
- Round ten adds genuine quiet and busy sessions at new positions, comparing both P and e. These cover a mid-hour close, a midnight close, late pool and book entries, an unregistered pool target, streaming after the session, a twelve-layer route and a target one layer beyond it. Differential regressions cover economic folds, joint order extrema, inherited asset/pool ranges, boundary reads, impossible seals, deterministic encodings, zero and exhausted candidate sets, and row corruption alongside schedule uncertainty.
- `test/throughput.spec.ts`: opt-in (`OFFLINE_COMPARE_BENCH_DOCS`) throughput on a large pair.

- `test/production-shape.spec.ts` runs when `OFFLINE_COMPARE_PRODUCTION_SHAPE=1`. It builds a stopped
  pair with 40 sampled assets, a 10,031-block session and 50,000 inherited orders by default. The native
  default uses a six-second rolling horizon. The in-memory stand-in uses 12-second spacing for the older
  part of the horizon so both snapshots fit its JS heap-plus-external budget.
  `OFFLINE_COMPARE_SHAPE_EXTRA_BLOCKS` sets the extension beyond the initial 31-block session in multiples of 25.
  `OFFLINE_COMPARE_SHAPE_SPACING` sets the older BLOCK spacing in seconds.
  `OFFLINE_COMPARE_SHAPE_ORDERS` sets the inherited order count. `OFFLINE_COMPARE_SHAPE_HISTORY_STRIDE`
  controls the spacing of signed history beyond the initial 100 blocks independently of the 25-block
  refresh interval. Set `OFFLINE_COMPARE_SHAPE_OUT` to save the measurement JSON. The test
  runs the CLI with its normal budgets, requires both verdicts, checks the expected one-sided BLOCK
  count and records on-disk sizes, host load, rates, memory peaks, turn gap and process high-water RSS.
  Set `OFFLINE_COMPARE_SHAPE_KEEP` to a scratch directory to reuse a stopped pair with the same shape.
  For example, run `OFFLINE_COMPARE_PRODUCTION_SHAPE=1 ops/stats-backlog/offline-compare/run-tests.sh "$release" production-shape.spec.ts`.
- The I5 regression specs compare rolling sums and calendar range lookups against direct enumeration,
  exercise ties and unsafe numeric inputs, and check that released logical charges and heap-limit
  stops appear correctly in telemetry. The injected read-failure cases also inspect the partial CLI receipt.

## Evidence and throughput

The full I5 comparator suite passed 138 tests on each binding, with three opt-in skips on each.
With the pinned native binding, the I5 comparator passed a 300,031-block catch-up over 40 assets with
480,080 reference-only asset BLOCKs and a 432,002-row rolling horizon. It scanned 7,250,192 union keys
in 17 min 33 s end-to-end. The run peaked at 476.9 MiB of logical state and 1.48 GiB of process RSS.
The largest measured gap between turns was 275 ms. The in-memory stand-in passed its scaled
223,236-row horizon. The report includes host load, scope, replay counts and extrapolation assumptions.
[I5 measurements](reviews/codex-9-f3cee5d-i5.md)

On 29 November 2026 the merged round-nine comparator passed 131 tests on each binding with two opt-in skips
and zero timeouts. The fake binding took 1,471.72 s and the pinned Darwin arm64 read-only binding took
1,153.22 s. Both used Node 24.22.3, release `dd90c45` and the eleven-file comparator digest
`621e053dcf1c0c6da6f76c3de74a44eceee266494edf0ab35b57bffd2c5948cc`.

Before integration, each round-nine branch passed 116 tests on each binding with zero timeouts. Each run skipped
the two opt-in measurements. The dispositions record the scope, duration and genuine-session receipts for those
branch runs. [r9a](reviews/codex-9-f3cee5d-r9a-disposition.md) · [r9b](reviews/codex-9-f3cee5d-r9b-disposition.md)

`evidence-20261128-provenance.json` records the runs of the tool at commit `d05706c`, which closed the eighth review's
findings on write provenance (its file digests, the binding, both full suites with counts, durations and load, the
dense-horizon runs and what they cost, the genuine session's verdicts and new evidence at `P` and at `e`, and the new
spec against the comparator as it was before).
`evidence-20261128.json` records the runs at commit `d1ad53d`, before those changes (its file digests, the
release and binding it ran against, every suite on both kinds of input with counts, durations and any timeouts, the
genuine session's receipts at `P` and at `e`, and the three review rounds' dispositions).
`evidence-20261127.json` is the record of the earlier versions, kept as history: its throughput measurements (a
2 × 2 GB logical pair) were taken with those versions and earlier builds of the binding and have not been repeated.
