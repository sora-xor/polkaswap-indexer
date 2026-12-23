# Round 9 offline comparator implementation (r9a)

The base is `965160e35ffc4faff1e45227e4cde7152255b294`. The writer model is `dd90c45`. Changes are in the offline comparator and its tests and README. The writer source, release and package pin tables, and read-only binding pin are unchanged.

## Findings

| Finding | Check and regression |
| --- | --- |
| B1 | On each side, suffix history children must name a retained parent at the same block and time. The account-transaction IDs, participants and payload fields are regenerated from the parent’s retained signer, from/to, method, calls and trade fields. A suffix account’s latest-history IDs must agree and name a transaction involving that account at its own height. Tests remove the mint parent, remove its mandatory child, redirect a child and substitute an earlier latest-history link. Positive tests compare projections with the writer, including bridge and Polkamarkt cases. |
| B2 | Every streamed index entry requires a same-side owner. A suffix owner or an ordering component in the suffix requires an exact generated key and the index sentinel. Tests leave the genuine history timestamp key intact while adding a second key and add an orphan. The undamaged pair retains both verdicts. |
| B3 | The comparator seeks the strict timestamp boundary on each side, validates every member of its tie group and checks the canonical height-index sequence through the last indexed block for each candidate. Tests remove just an interior height entry, remove a timestamp boundary, and exercise a tied timestamp. Genuine empty restarts do not owe a rolling rebuild. |
| B4 | Expected buckets and each side’s last writes extend through P. Tests use the review’s early session [28,191,915, 28,191,925], remove the shared VAL DEFAULT bucket at 1792972800, retain a stale value and remove a shared network bucket. The unmodified schedule passes. A separate writer-built market fixture checks that every time bucket retains the observation of its last market BLOCK, including after the session. |
| B10 | A new write must use the pinned physical encoder. A completed full network sample with different bytes needs one history with a qualifying post-clone write and a changing seal on the same side. The bounded cache, streamed refreshes, previous cached refreshes and the serializer’s field sequence constrain that seal. The writer compares raw calendars before normalization but the repository skips a put when the normalized document is unchanged. Tests cover the unreachable old hour, all-streamed closes, an unchanged reachable seal, literal IDs at P, non-writer MessagePack and a genuine changing seal after a full write. |
| B11 | Block-qualified vault events, fallback height/index history and matching link rows, and market and account-liquidity snapshot IDs contribute to per-side insertion floors. Counted index prefixes come from the actual document. The vault event at P with stored count zero and a counted history prefix below its provable insertions fail. Fixtures include repeated vault events and a pre-clone event. |
| B12 | The comparator distinguishes an absent legacy marker from a malformed present field. It checks each available own hash and child parent hash, and verifies the endpoint time independently, for the pinned evidence used by each side. Tests exercise the wrong hash alongside `count: -1`, present null, a wrong unmarked endpoint time, a contradictory Burn hash without a timestamp, and genuine absent-marker fallback. |
| B13 | Height-dependent rules fall back to the release’s decoded canonical height and timestamp when the envelope peek lacks either. The tests include the review’s null wire height, cleared restoration flag and numeric payload height. The accounts rule sees the restored P, as do sample and calendar bookkeeping. |
| B14 | Every retained calendar used to satisfy a cache-backed seal or a restart obligation is checked against its key, write block, predecessor, range, successor and folded BLOCK totals. The open calendar selected as cache evidence is replayed as well. The review’s completed DEFAULT with transactions −93, corruption in an older HOUR, wrong identity and an incomplete range marked complete all fail. A legacy calendar already complete in the admitted prefix can survive an unchanged raw-serializer comparison only with its exact numeric account sum. |
| I1 | Only an open calendar through a full row’s own block establishes that the originating refresh held a cache. A completed HOUR/DAY can come from a later seal. The test uses the 306-second gap and verifies that a calendar-free reference DEFAULT passes alongside the later HOUR/DAY seals. |
| I2 | Inheritance, the latest write and absence are checked for each surviving combination using its actual divergence and flush time. The narrow startup interval and the same interval widened over the inherited flush both admit the pair. |
| I7 | A mandatory obligation excluding every history exhausts the set. Global and per-window surviving counts and ranges are calculated after the checks. Removing the reference XOR BLOCK at 28,191,975 rejects the pair with zero survivors. |
| I8 | Invalid chart data creates an undecodable finding at the document key, including for shared corruption. Later point lookups cannot consume it as evidence. Tests cover shared and one-sided corruption, a corrupt intermediate pool sample, reserved byte c1 and truncated array header dc0005. Injected native read failures retain exit 2 with code `read`. |

## Verification

The CLI regressions for B1–B4, B10, B13–B14 and I2/I7/I8 are in [provenance.spec.ts](ops/stats-backlog/offline-compare/test/provenance.spec.ts). The market-bucket, insertion-floor and marker cases for B4/B11/B12 are in [synthetic.spec.ts](ops/stats-backlog/offline-compare/test/synthetic.spec.ts). The writer projection and Burn endpoint checks are in [units.spec.ts](ops/stats-backlog/offline-compare/test/units.spec.ts). I1 uses [calendar-stream.spec.ts](ops/stats-backlog/offline-compare/test/calendar-stream.spec.ts). The genuine writer comparisons use [session.spec.ts](ops/stats-backlog/offline-compare/test/session.spec.ts).

Release and bindings were used locally with Node 24.22.3, the supplied clean release, and the designated scratch directory. The native Darwin arm64 addon’s measured SHA-256 is `f3c43332cf27d8b68ea8b7d3b118774e00f7da85786a6f964604a5a469663e00`.

### Final full comparator suites

| Binding | Files passed / skipped | Tests passed / failed / skipped | Vitest duration | Timeouts |
| --- | --- | --- | --- | --- |
| Fake | 5 / 2 | 116 / 0 / 2 | 1,860.09 s | 0 |
| Native read-only, Darwin arm64 | 5 / 2 | 116 / 0 / 2 | 1,607.34 s | 0 |

Both executions used `run-tests.sh` without a test filter, with `OFFLINE_COMPARE_TEST_TIMEOUT_MS=1800000`, `--testTimeout 600000` and `--hookTimeout 5400000`. The two opt-in skips are the dense horizon and throughput specs. The genuine `ChainIndexer` receipts cover P = 28,191,907 and e = 28,191,897. All four receipts have `historyIdentical: true`, `requiredIdentical: true`, and zero unexplained findings. Their comparator SHA-256 is `5772dbe9f2e9cf2b5e80529e8910bf77a33e7c0b163aba1ded1555afb9373bfc`. The tested source and test files were checked against the final worktree.

### Regression and repository checks

Focused regressions on the prepared base confirmed the original false passes for B1–B4 and B10–B14. The corrected comparator rejects these corruptions. The base also returned generic exit 2 for the shared corrupt chart, rejected the genuine I1 and widened I2 schedules, and reported one survivor for the I7 failure. After the fixes, I8 returns exit 1 with the damaged row in the receipt, both I1 and I2 pass, and I7 returns exit 1 with zero surviving histories. The fresh-write regression for a parent-bucket flush stamped S−1 and physically written at S also failed on the base and passed on the fixed native binding.

One existing assertion for an inherited network row expected a generic divergence reason. The retained reference sample proves the last write was at 28,191,900. The test now requires that diagnosis and the stale row’s height of 28,191,899. This group passed on both bindings after the assertion was updated (107.78 s fake, 88.73 s native).

Two early starts on each binding were interrupted to include the last source changes. The first complete runs each reported 115 passed, one failed and two skipped, with zero timeouts (5,062.96 s fake, 4,855.66 s native). Their sole failure was the superseded assertion described above. Both runs used the same comparator executable as the final worktree.

The repository build passed in 113 s with Yarn 4.10.3. The separate repository-wide default suite excludes the comparator. In 1,589.62 s it reported 4,092 passed, 16 failed and 119 skipped across 172 files. Four deadline cases passed on a focused retry with 60 s limits (39.46 s). The remaining 12 failures arose from sandbox restrictions: nine local HTTP/WebSocket listener tests, two CLI tests requiring a local IPC socket, and one supervisor test requiring `/bin/ps`. Vitest also reported five unhandled loopback permission errors. The repository checks used an isolated scratch copy.

## Scope and remaining work

All 13 assigned findings have regression coverage and passed their final tests. B5–B9 and I3–I4 are assigned to r9b. I5 is deferred. The prepared base supplied the I6 corrections. This report covers the r9a worktree before integration. Verification used local fixtures on Darwin. Production-scale disk, time and cgroup memory behavior remain unmeasured.

Related edits update the synthetic fixture’s account projections, restart schedule and physical encoding controls, so the positive cases remain possible writer outputs. Fixture heights and IDs for the review reproductions remain stable. The comparator inventory includes the new helper modules in the receipt digest. The README records the new checks and their limits. The working tree contains only comparator changes and this report. The designated r9a scratch directory was empty after cleanup.
