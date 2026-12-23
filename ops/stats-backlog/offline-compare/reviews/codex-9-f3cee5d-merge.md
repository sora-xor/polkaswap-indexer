# Polkaswap offline comparator · merge9

Resolved the merge of `8028220` (r9b) into `9343fd1` (r9a's tree at `13f0abc`) on `claude/stats-backlog-writer-fix-20261125`. Both sets of changes were compared with `965160e` and the findings in [the review](ops/stats-backlog/offline-compare/reviews/codex-9-f3cee5d.md). The integrated disposition closes B1–B14, I1–I4 and I6–I8. I5 remains deferred, including production-scale memory and event-loop verification.

## Engine conflicts

Line numbers identify the start markers in the original conflicted worktree. All nine resolutions preserve both branches' checks.

| Hunk | Resolution |
| --- | --- |
| 1 · 910 · time bounds | Keep r9a's chart and network bucket predicates through P and r9b's first closing-hour bound for reverse close claims. |
| 2 · 1080 · chart input | Pass protected decoded rows into `noteChartRow`. Use the existing protected BLOCK lookup for joins. It returns no evidence for a corrupt stored chart and propagates native read failures. |
| 3 · 1103 · BLOCK processing | Use each side's decoded height and timestamp for samples, sort order and latest network bucket writes. On that same row, require a stable asset to close at one and a pool to match its target asset's BLOCK identity, height, timestamp and closing price. |
| 4 · 1161 · restart and stocks | Use the canonical per-side height for private restart samples and refresh stock/denomination accounting. Reuse the decoded liquidity and denominator. |
| 5 · 1219 · time rows | Select relevant rows and pre-close samples by canonical height. Keep nested-flow comparisons and register the same side, sample height and time for mint, burn, nominal volume and USD volume replay. |
| 6 · 1836 · suffix inspection | Count provable insertions, check account/history links on their own side, and reject a finalized close claimed outside an asset HOUR row. These checks run before the differing-row shortcut for forward index checks. |
| 7 · 2179 · end of document stream | Finish market snapshot obligations and fold asset economics. The four-field replay includes the former mint-only comparison. An unreadable history input fails the comparison and suppresses comparisons against partial sums. |
| 8 · 2388 · displacement eligibility | Advance the corrupt-sample cursor for each side. Evaluate private closings and catch-ups only on the private schedule so a private closing can still be a reference retry. |
| 9 · 2402 · displacement decision | Retain the previous-sample and corrupt-height guards. Use the affected side's owed height for the exit-2 diagnostic. A corrupt BLOCK keeps its row finding. |

During streaming, equal chart bytes are decoded once and distinct payloads once each. Equality, sample bookkeeping, fresh-encoding validation, close claims and initial difference classification reuse the decoded result. An invalid key creates one undecodable finding naming the affected sides. The other side's valid observation can still be used. Later point queries and deferred checks retain their own read paths.

## README conflicts

| Hunk | Resolution |
| --- | --- |
| 1 · 349 · memory and yields | Describe reverse-index owner reads in the scan yield budget. Scope the historical 573 MB measurement to its benchmark and retain the I5 limits. |
| 2 · 459 · known limits | Distinguish recoverable asset economics and same-height prices from unavailable historical state. Document inherited row coverage, index ownership and which IDs establish absolute insertion floors. |
| 3 · 496 · open findings | Replace branch-local assignment lists with the integrated disposition and links to both implementers' reports. I5 remains the sole deferred round-nine finding. |
| 4 · 538 · allowlist | Combine through-P sample and last-write obligations with economics, price joins, exact book operands and hourly close rules. Network rows retain candidate-specific inheritance, same-side changing-seal proof and calendar replay. |
| 5 · 580 · receipt | Describe indexed horizons, projection and reverse-index checks, seal and encoding evidence, asset economics, reverse close claims, scheduled replays and book evidence. |
| 6 · 626 · fixture | Keep clone and refresh schedules alongside the real writer inputs for economics, prices, books and core rows. Identify synthetic inputs for the older horizon. |
| 7 · 682 · tests | Include both branches' regression groups, including later seals after streaming, widened intervals, malformed charts, two-boundary catalogue writes and pinned route metadata. |

## Coordinator resolutions checked

| File and hunk | Resolution verified |
| --- | --- |
| `compare.mjs` · tool inventory | The receipt digest includes the CLI and all ten library modules exactly once. The union adds the economics, history projection, market snapshot and rolling horizon modules to the common inventory. |
| `test/helpers.ts` · block times | Retain the independent 300-second midnight gap at fixture offset 65 and the one-hour gap at offset 95. |
| `test/helpers.ts` · history inputs | Retain the sender and recipient projection fields, the paid call's fee and the independently valued swap payload. |
| `test/provenance.spec.ts` · imports | Keep the helpers needed by the projection, count, index, seal and economics regressions. |
| `test/provenance.spec.ts` · unreadable history | Require exactly one undecodable finding and an incomplete economics replay with zero compared rows. Linked rows can also report the loss of their parent. |

## Integration fixes

- Removed a second insertion count for differing block-qualified documents. Each holder now contributes once to the collection and counted-index floors in the suffix inspector.
- Removed the duplicate `ChainIndexer` import introduced by the automatic merge of the unit specs.
- Derived the positive DEFAULT calendar's transaction total from its retained BLOCK inputs. The 50 blocks now contain one signed call each. The negative case still corrupts the calendar independently.
- Used two fee-free fallback remarks after the paid call at P for the account's latest-history test. Their links exercise extrinsic ordering while preserving the fee-burn inputs.
- Added the wire hash to the existing swap for the alias control. Its account projection, fee and valued legs then agree with both branches' checks.

## Verification

The default comparator runner uses the supplied read-only `release-dd90c45`, Node 24.22.3 and Vitest 4.1.12 on Darwin arm64. The native addon `163b75b2-darwin-arm64.node` has SHA-256 `f3c43332cf27d8b68ea8b7d3b118774e00f7da85786a6f964604a5a469663e00`. Both bindings use `OFFLINE_COMPARE_TEST_TIMEOUT_MS=1800000`, `--testTimeout 600000` and `--hookTimeout 5400000`. The dense-horizon and throughput measurements are opt-in.

| Binding | Files passed / skipped | Tests passed | Failed | Skipped | Timeouts | Vitest duration | Exit |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Fake | 6 / 2 | 131 | 0 | 2 | 0 | 1,471.72 s | 0 |
| Pinned Darwin arm64 read-only | 6 / 2 | 131 | 0 | 2 | 0 | 1,153.22 s | 0 |

Both complete runs overlapped on the shared host on 29 November 2026. Both included the genuine `ChainIndexer` session at P and e. At each checkpoint both verdicts passed and the suite verified 30 side-specific close replays across two boundaries. The two runners' copies of all 27 CLI, library, test and runner files matched the worktree byte for byte. The eleven-file receipt tool digest was `621e053dcf1c0c6da6f76c3de74a44eceee266494edf0ab35b57bffd2c5948cc`.

## Supplementary repository verification

The repository build passed in 17.02 s with the locked dependencies. The default repository suite, which excludes the comparator, finished in 499.72 s with 4,096 passed, 12 failed and 119 skipped. Nine HTTP/WebSocket tests encountered denied loopback listeners, two CLI tests encountered denied IPC sockets, and one supervisor test encountered a denied `/bin/ps` invocation. Five of the listener tests reached their deadlines after the bind was denied. The run used an isolated scratch copy. A preliminary run using the worktree's older Vitest 4.1.10 dependency was stopped and replaced with this locked 4.1.12 run.
