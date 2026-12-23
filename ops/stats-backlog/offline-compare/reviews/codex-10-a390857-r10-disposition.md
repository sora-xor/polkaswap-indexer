# Round ten implementation of the offline Stats comparator

Base commit `f69ec34`. The 29 November 2026 decision assigns equality and validity of private writer differences to the activation gate. A separate read-only integrity audit of a live database copy must run and receive review before activation. This change specifies the audit backlog. It did not run that audit or compare production databases. [Audit reproductions](ops/stats-backlog/offline-compare/INTEGRITY-AUDIT.md) · [Review](ops/stats-backlog/offline-compare/reviews/codex-10-a390857.md)

## BLOCKER findings

| Finding | Disposition, regression and outcome |
| --- | --- |
| B1 | **Audit.** Identical referrer rewards and unreachable market snapshots can still pass. The genuine writer control checks the actual Stats output. The general market builder is retained solely for its existing sibling checks and damage tests. |
| B2 | **Audit.** The shared heightless history, contradictory vault identity/count and WEEK-keyed HOUR are recorded with constructor and identity checks for the single-copy audit. No new gate check for these mutations. |
| B3 | **Audit.** Common truncated inherited documents outside the compared evidence can still pass. The audit must decode and reindex the inherited inventory. A corrupt order actually consumed as book evidence is covered by I3. |
| B4 | **Audit.** Removing the historical swap timestamp entry on both sides is a single-copy integrity defect. The original asset replay still reads history primaries. The new differential pool/core replay uses the actual history timestamp index. Neither substitutes for an independent index inventory. |
| B5 | **Split.** Immutable history and network BLOCK comparison already rejected the four unilateral variants on the base commit. The new provenance regression changes the nested executed volume, adjacent counts, negative stocks and pre-session Stats accounts on one side and checks the findings. Applying those mutations identically remains an audit case. |
| B6 | **Audit.** Reconstruct the full inventory against all collection and counted-prefix metadata, including the shared −7 prefix and 999 collection-count examples. Existing delta and insertion-floor checks keep their scope. |
| B7 | **Gate on differing records.** For pool time rows the replay reconciles oriented base and target quantities, chameleon quantity and USD value. For differing core assets it checks day/week USD volume and velocity, using each unique asset in the movement payload, exact mark, registered precision and reserves. A regenerated publication marker cannot explain a fabricated value. The private-only DAY mutation passed on the base commit and now fails. The integration tests also forge core values and regenerate the marker. A writer-derived arithmetic test covers both pool directions, inclusive cutoffs, later blocks sharing a timestamp and zero liquidity. Common economic records also require an audit. |
| B8 | **Gate.** The high and low of both writers need compatible order-price operands across their sample heights. One hidden placement cannot provide distinct positive prices 1 and 100. The unit reproduction with one rewritten order fails, with controls for distinct order operands and genuine writer sessions. |
| B9 | **Audit.** Omitting a qualifying XSTUSD target and its close from both catalogues remains open. The audit must rerun selection against the historical state and check the complete atomic publication. Existing mandatory checks for already evidenced targets remain. |
| B10 | **Split.** Ordered observations are immutable boundary fields. The new three-pool regression reverses B's incident list on just one side and confirms rejection by that existing rule. Merging incident-list constraints into one storage order when both copies share the cycle belongs to the audit. |
| B11 | **Gate.** A non-null denomination at the sampled boundary block binds the finalized close, including when only the private writer sampled. The seven changed closes at 28,191,965 fail against the preceding successful read. A null optional read supplies no contradiction. |
| B12 | **Gate.** A changing seal requires a sampled refresh on the correct side, within cache reach and eligible under that restart history’s previous seals. A provably streamed refresh cannot serve. The private historical HOUR mutation leaves zero surviving histories. Tests also exercise a streamed restart followed by a later cached refresh and selective sealing of companion buckets. |
| B13 | **Gate.** Fixed-layout fresh writes must satisfy the physical constructor order. Reversing the private CALL fields, fabricating a closing BLOCK layout or reordering a permitted bookkeeping change fails. Equivalent repository re-encoding alone does not establish writer provenance. A reachable calendar seal may insert or replace its calendar in the position produced by that operation. |
| B14 | **Audit.** Changing both creation counts to 900,001 at 28,191,820 or 28,191,841 is outside this gate. The audit must compare overlapping counts with the ledger and other counts with independently authenticated events or a projection commitment. |
| B15 | **Gate and audit.** Asset/pool extrema must contain their open and observed closes. Both writers can start from a common inherited high of 8 while a reference-only observation raises its final high to 10. The new unit tests cover both the impossible range and the genuine divergence. Tracked shared extrema still receive the existing chart verification. The audit covers inherited rows outside that evidence. |

## IMPORTANT findings

| Finding | Disposition, regression and outcome |
| --- | --- |
| I1 | A registered pool target's sample binds its price. A proven unregistered target uses zero. Insufficient historical inventory gives `inconclusive-pool-target-registration`. The genuine new storage pool with the unregistered target passes at P and e. |
| I2 | Visible competitors respect the special XOR stage and the twelve general price layers. The writer-built twelve-leg VAL and unavailable thirteenth-leg PSWAP now pass, including in a complete busy session. |
| I3 | A proven row failure takes precedence over a displaced refresh or unresolved lifecycle. Regressions cover displaced reference plus corrupt VAL, a later count contradiction, private core bytes and an indexed unreadable order. Schedule-dependent counters can remain undecided in an exit-1 receipt. Native I/O and key-order errors keep exit 2. |
| I4 | Confirmed against the merged round-nine I5 implementation. The native 300,031-block run measured 480,080 one-sided asset BLOCKs with 500,057,327 charged bytes, 1,511.1 MiB OS peak RSS and a 274.8 ms maximum observed turn gap. The review’s estimate of over 1.5 GiB for those keys was for the earlier data structures. Cooperative folds, bounded order retention, index streaming and partial resource receipts address the remaining source concerns. The report explicitly excludes live Pi data and a Linux cgroup measurement. These are historical I5 measurements. [I5 implementation and measurements](ops/stats-backlog/offline-compare/reviews/codex-9-f3cee5d-i5.md) |
| I5 | An empty restart choice contributes zero to the product and produces zero evaluated histories. A missing PSWAP close removes all six survivors in the control. The receipt and README put the combination summary at top-level `restartHistories`. Producer-sensitive positives use the writer's own constructors or the genuine session. Impossible legacy child, order and vault IDs are damage fixtures. |
| I6 | Independent serial and closing refreshes through P can stream without a calendar even after the named session. The four private full rows at P pass with the reference cached. The quiet genuine session also takes the actual streaming path. |

## Verification

The comparator suites used the supplied clean `dd90c45` release, its locked dependencies and Node 24. The full native suite used the Darwin arm64 read-only addon at commit `163b75b2`, SHA-256 `f3c43332cf27d8b68ea8b7d3b118774e00f7da85786a6f964604a5a469663e00`. Both commands used the supplied scratch directory, `OFFLINE_COMPARE_TEST_TIMEOUT_MS=1800000`, `--testTimeout 600000` and `--hookTimeout 5400000`. The default suites exclude the three opt-in benchmark specs.

## Change boundaries

Changes are confined to this report and the comparator directory. Source code under `src/`, release and package pins and the read-only binding pin are unchanged. Existing history hashes, block heights and numeric order IDs remain stable. The reachable positive fixture now uses the release's actual vault/order primary-key constructors. Former synthetic IDs that a writer cannot produce are preserved as damage cases. No commits, branches or service deployments were made.

## Verification and the seal case

This section was written by the second implementer, who finished the work the first left uncommitted.

### What the writer really does

Sources: `createNetworkSnapshotDocuments` (`src/worker/chain.ts:12090`), `networkCalendarFlows` (12181), `createCompletedNetworkCalendarDocuments` (12193), the watermark update (9603–9606), `buildAnalytics` (10834–10859), `loadAnalyticsInputDocuments` (10310), `trimRollingNetworkInputCache` (10748) and `advanceNetworkBackfillWindow` (12288). Their behaviour was also observed by driving the release's own methods (`test/calendar-writer.spec.ts`).

- A refresh that streams its analytics has no calendar cache. It writes its four rows without a calendar, seals nothing, leaves both process watermarks unchanged and drops the cache kept so far.
- The first cached refresh of a process seals **every** retained HOUR and DAY its cache holds. Each later one seals every HOUR and DAY that ended since the last cached one, and the DEFAULT and MONTH bucket just before its own. Rows keep their stamp, and no later write reopens an ended bucket.
- So one process cannot complete a later HOUR, DAY or DEFAULT while leaving an older retained HOUR inside its 30 days unsealed. It does not matter which of its refreshes streamed.

**The pair of the failing `seal-complete` case is not producible.** Its reference held HOUR 1792962000 and HOUR 1792965600 unsealed and streamed at P. The other reference rows still came from `networkRowsFor`, where every refresh holds its cache: DEFAULT 1792972200 (stamped at 28,191,911), DEFAULT 1792972500, HOUR 1792969200 and DAY 1792886400 (stamped at 28,191,950) were complete. A full row starts open or without a calendar. With P streamed, only the reference refreshes at 28,191,925, 28,191,950 or 28,191,975 could have completed them, and the first of those that did would have completed both older hours in the same write. The clone was impossible too: the last sample of hour 1792965600 carried an open calendar, so that refresh held its cache and sealed hour 1792962000. The base comparator accepted the pair because it did not join the seals of one writer. The round-ten rule rejects it for exactly this reason, and its two messages are correct. The rule was **not** relaxed for this case.

### Changes

1. **Fixture of the seal case** (`test/synthetic.spec.ts`, `test/helpers.ts`: `streamedRow`, `streamedClone`, `STREAMED_FROM`, `serializedCalendar`). The live writer now streams from its sample at 28,190,750 on, its own restart at the tip included, so the clone holds both hours and every later row without a calendar and the reference completes nothing. The private restart at 28,191,928 holds its cache and completes exactly those two hours, which `calendar-writer.spec.ts` shows the release does. The intent is unchanged: the empty restart at a shared tip passes in both intervals, a complete restart passes, a selective one fails. Added: the selective seal of the *later* hour alone, the receipt of the passing case (the two seals differ by the calendar alone, named `startup`, with no reference cache), and the former pair as a damage case that must fail with both messages.
2. **MONTH seals: the round-ten rule rejected a genuine pair.** A 30-day bucket's preceding block is older than the cold 30-day load of any refresh that can complete it. The writer completes a MONTH only from a cache loaded earlier in the same process and updated since. The rule accepted the evidenced range or the cold range only, so it refused every MONTH seal on a full row. A session crossing a 30-day boundary, with a full sealed reference row against the private flush, failed with "no eligible cache-backed refresh". The next boundary is **2026-12-03T00:00:00Z**. `lib/calendar-proofs.mjs` now admits such a seal in the following bucket when a kept cache can exist: after the last refresh known to have had no cache, or after a named private restart, the first refresh must have loaded the block before the bucket. Before either the age of the cache is unknown. HOUR and DAY seals are unchanged. With the admission removed, `calendar-month.spec.ts` fails on the reference MONTH.
3. **Undecodable network aggregate** (the I3 class). A corrupt HOUR or DAY aggregate on one side was reached through `sealedCalendar` (and the new registration inventory) without a decode guard and stopped the comparison with exit 2 `error`, losing the finding. It now supplies no evidence, and the scan's `undecodable` finding decides (exit 1). With the guard removed the new provenance case gives exit 2.
4. **Repeated witness searches.** `sealWitness` ran once per differing row *and* restart combination (up to 4,096). Combinations with the same restart closings now share the first witness found from an earlier start. The result is the same.
5. `README.md`: the MONTH limit and the new specs. The "pins the writer source" test also pins the cold load, trim and invalidation lines.

`src/`, `ALLOWLIST_BASIS`, `PINNED_PACKAGES` and the binding pin are unchanged. Nothing was committed.

### Review of the rest of the round-ten diff

The whole diff of `lib/` and of the specs, `INTEGRITY-AUDIT.md` and the changed README paragraphs were read against this report (the longest README table rows only in part). A `tsc --checkJs` pass over `lib/` and `compare.mjs` reports no undefined name, and every call of an asynchronous classifier is awaited. The removed restart-seal bookkeeping leaves no reference behind. The core volume replay was compared with `extractVolumeUSD`, `collectAssets` and `createAssetDocuments`. The pool replay is checked against `buildAnalytics` by its own test. The field orders of the network rows, the seal and the core assets were compared with their constructors and the Stats projection. Those of the chart rows rest on the genuine sessions. Items 2–4 above are the defects found.

### Tests added

- `calendar-writer.spec.ts`: "completes every retained HOUR and DAY with the first cached refresh of a process, so it never seals a later one alone"; "completes exactly the two unsealed hours of the streamed clone at a restart that holds its cache"; "completes a MONTH only from a cache loaded before its last ten minutes and kept since"; "accepts the rows of any schedule of cached and streamed refreshes of the two writers" (18 pairs by default, `OFFLINE_COMPARE_ALL_SCHEDULES=1` for all 256).
- `calendar-month.spec.ts`: "accepts the MONTH a cache kept over its end completed, and not one completed after the cache was lost".
- `i5-calendar.spec.ts`: "bounds a kept cache by the process and the last refresh that lost it" (against enumeration).
- `provenance.spec.ts`: the network aggregate cases of "reports undecodable core, indexed order and network aggregate primaries as row findings".
- `synthetic.spec.ts`: `seal-selective-later` and `seal-complete-reference-cached` in the seal test.

The B12 reproductions remain failures: "rejects a private historical seal when all its post-clone refreshes streamed" (the review's pair, zero of six histories surviving), "requires a changing seal within the executing refresh cache and the pinned physical writer encoding", the two selective seals, the impossible reference and the MONTH completed after the cache was lost.

### Suites

Release `dd90c45`, Node 24.22.3, default specs, both bindings at once on the shared host. The 3 skipped tests are the opt-in benchmarks (`horizon`, `production-shape`, `throughput`), which were not run. Both runs tested the same files: the SHA-256 over the sorted `shasum -a 256` of every comparator file except `README.md` is `99ab12bc63434f0bba42e2d686c3e5154626e8ca089284e28b0ade7bd13bb69e`, and it still matches the worktree.

| Binding | Files | Tests | Duration |
| --- | --- | --- | --- |
| `test/fake-kasumi.cjs` | 12 passed, 3 skipped | 159 passed, 3 skipped, 0 failed | 1,808.82 s |
| `163b75b2` Darwin arm64 (`f3c43332…663e00`) | 12 passed, 3 skipped | 159 passed, 3 skipped, 0 failed | 1,693.28 s |

Before this work the same suite gave 152 passed, 1 failed, 3 skipped on the real binding (7,907.71 s). The seal test alone passes on both bindings (71 s and 100 s in the focused runs). All 256 schedules of the writer test pass on the stand-in binding (1,614 s). The two mutations of items 2 and 3 fail their new tests.

### Remaining weakness

- A MONTH seal is accepted wherever the age of the cache is unknown, which is every refresh of the reference before one that provably streamed. A fabricated MONTH seal with correct totals is caught there only by its totals. The rule is necessary-condition evidence, as for the other seals.
- A session whose first block is the first block of a 30-day bucket flushes the closed MONTH without its calendar. A cache kept over the session could then append the seal at the closing refresh, and the gate would reject that genuine row (fails closed, existing `networkWriteCheck` rule, not changed).
- A HOUR or DAY seal from a cache older than 30 days, possible only after a gap of about 28 days between cached refreshes, still fails closed.
- The live writer's own restarts after the clone stay unmodelled. An owed seal with no surviving proof stays unrequired (README, Known limits).
- The schedule test covers one geometry (one startup restart, one session over a midnight) and the network rows only. Its charts and core are the fixture's.
- Not run: the opt-in production-size specs with the new seal search, a Linux addon, or any live data. The live-copy integrity audit remains a prerequisite.
