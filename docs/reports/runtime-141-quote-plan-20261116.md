# Spec-141 quote plan for the Pi Stats acceptance — 16 November 2026

The Pi Stats controller's inherited API acceptance (`controller.verify_api`)
passes unmodified again on port 4039 and on the public hostname. Until now it
refused every block executed by SORA runtime spec 141, because its price-quote
witness pinned the spec-138 `:code`. A reviewed spec-141 quote plan and new
versions of the four pinned acceptance verifiers are now admitted. The controller
update (`install.py --upgrade-idle-from`) was installed at 15:38:44 UTC. The
writer, its runtime, drop-ins, database, routing and entitlement guards are
unchanged.

Branch `codex/runtime-141-quote-plan-20261116` (base `f07cf21`, not pushed).
Predecessor report: [runtime-141-restoration-20261115.md](runtime-141-restoration-20261115.md)
on branch `codex/runtime-141-witness-20261115`.

## Cause

`verify_api` → `archived_acceptance` loads the runtime's acceptance module. Each
link pins the next by absolute path and SHA-256:

`account-creations-20261111/ops/verify_112.py` → (subprocess)
`verified-network-day-extension-20261110/ops/verify_111.py` →
`complete-evidence-scopes-20261110/ops/private-109.py` →
`complete-evidence-scopes-20261110/ops/full_before_campaign.py` →
`backed-books-20261109/ops/quote-oracle.json` (`ff16e50a…`).

`verified_prices.from_chain` checks the API's prices against chain storage at the
API's own finalized block. First it requires `state_getStorageHash(':code')` to
equal the plan's `codeHash`, `0x5585b306…7bf3` (spec 138). From block
28,343,400 the `:code` is `0xca5328a1…aef6` (spec 141), so the check raises
`unexpected runtime for quote witness`. Every other check passed when only that
read was mapped (`runtime-141-20261115/evidence/post/accept-141.json`).

## Storage shapes the witness reads: 138 and 141

The witness reads `:code`, six storage entries and fixed byte offsets inside
order-book values. `ops/quote-plan-141/review-plan.mjs` (read-only) decodes the
two pinned execution-metadata blobs: spec 138 (BLAKE2 `0x5b277f5e…`) and spec 141
(`0x03de65de…`). The upgrade layer pins both. The tool compares each entry's
modifier, hashers and recursively resolved key and value types (field order,
nested types, enum indices):

| Entry | Hashers | Key → value | Shape digest (138 = 141) |
| --- | --- | --- | --- |
| `Assets.AssetInfosV2` | Twox64Concat | AssetId32 → {symbol, name, precision, isMintable, assetType, contentSource, description} | `2d22069a…` |
| `PoolXYK.Reserves` | Blake2_128Concat ×2 | (AssetId32, AssetId32) → (u128, u128) | `c2899d2a…` |
| `OrderBook.OrderBooks` | Blake2_128Concat | OrderBookId{dexId, base, quote} → OrderBook | `d36c9961…` |
| `OrderBook.Bids` / `Asks` | Blake2_128Concat ×2 | (OrderBookId, BalanceUnit) → Vec<u128> | `f09bb9a7…` |
| `OrderBook.LimitOrders` | Blake2_128Concat ×2 | (OrderBookId, u128) → LimitOrder (120 bytes) | `934a5803…` |

The same comparison reports `Council.ProposalOf` and
`TechnicalCommittee.ProposalOf` as changed: they embed `RuntimeCall`, which gained
`BridgeHalt`. That matches the earlier independent metadata diff
(`metadata-diff-138-141.json`).

The witness reads LimitOrder bytes 0:16 (id), 48 (side), 49:66 (price), 83:99
(amount) and 116:120 (expiresAt). It also parses a 33-byte price key and a
compact order-id vector. The tool encodes all three with each runtime's own
types and requires every one of those positions to hold the intended field. Both
runtimes give the identical layout. The receipt records it as `witnessLayout`,
and the controller requires exactly this layout for runtimes [138, 141].

## The re-issued plan

`stage/inputs/b6cad3d4…/quote-oracle.json` is the original plan with only three
lines changed:

```diff
-  "height": 28298409,
-  "block": "0x63ff0124ee5d6ca7147dcb97cbb5952d000752d68151b96911fd57cf18f6cb04",
-  "codeHash": "0x5585b306f87edbeeb7329f52ca23d709ad6f9d6bd10bb9c5a07de5a8a63a7bf3",
+  "height": 28392959,
+  "block": "0xb5ba56e5b3c176ea54c874c1179b52391460ea61598772a20ed5533b27ed40a7",
+  "codeHash": "0xca5328a1ad765f11685ef29312535ea5fa49dcfef028038fd61fa48d08deaef6",
```

At finalized block 28,392,959 the review re-derived every key from the spec-141
metadata: 6 asset-metadata keys, 4 XYK reserve keys, 18 bid and 18 ask prefixes,
and the LimitOrders prefix. It then checked the following on `wss://ws.mof.sora.org`
(the Pi host's node) and on `wss://mof2.sora.org/archive` (a separate host):

- the same block hash on both nodes;
- spec 141, transaction version 134, `:code` `0xca5328a1…` and metadata `0x03de65de…`;
- all six asset digests unchanged, each with precision 18 (FTT, MEOW, XOR, DAI, XSTUSD, KUSD);
- four 32-byte reserve values, equal on both nodes;
- the complete `OrderBooks` directory equal to the plan's 18 books: 13 `Trade` and
  4 `Stop` books with no levels, and the DAI/XOR `Trade` book with one bid level.

That one level references an order id with no stored `LimitOrders` entry. The
witness skips such references. No limit order was stored at any block checked
(28,392,603 to 28,395,000), so the offset proof above is made at the type level
rather than with live orders.

`host-rpc-check.py` repeated the witness's own reads through the host gateway
`127.0.0.1:9949`, which the verifier uses: `:code`, the digests, the reserves, and
for every book its keys, order-id vectors and referenced orders. Its result equals
the review's per-book result and reserves. Rerun at the same height, the tool
reproduced an earlier review's plan (block 28,392,603) byte for byte.

| Evidence (stage `quote-plan-141-20261116`) | SHA-256 |
| --- | --- |
| `inputs/b6cad3d4…/quote-oracle.json` | `b6cad3d486355bf3847f344bb4f3e7409e5f846530f471488dc639c7d7be1669` |
| `evidence/quote-plan-review.json` | `265c4398f2e238ab395fc20c01cf04396c84a31480e34ca8410b34b51a821e50` |
| `evidence/host-rpc-check.json` | `efb75d65d5ae285f7b86e3273969771c9a27bbf342346428b7781d78e93826a8` |

## Re-issued acceptance chain

Each verifier is the original with the smallest change that pins its re-issued
successor. Every other module and input keeps its original path and pin:
`verify_scopes.py`, `verify_incoming.py`, `bound.py`, `archive_superset.py`,
`creation_bound.py` (now also hashed before import), the fixed network reader and
all data manifests.

| File (`quote-plan-141-20261116/ops`) | SHA-256 | Change |
| --- | --- | --- |
| `full_before_campaign.py` | `c28561b72def3680d39a681f9a635b814fb4dc313b54844e85987eaf9bf96ffb` | Loads both pinned plans, requires identical sampled storage, selects the plan whose `codeHash` equals the block's `:code`, reports `quotePlans` {core, priceStream} |
| `private-109.py` | `526920205fdc42025a034693398839f9397246dcf7c25cd2d06eafc71142ba09` | Pins the re-issued checker |
| `verify_111.py` | `8eb069a5397611d7f4209c474c9943d7f426a5f0fbd3bb1e86876def8afc633a` | Pins the re-issued #109; imports `bound` from its original stage |
| `verify_112.py` | `956317f630293f2ca75667346d495666a1d83ae8c9ccf983554f569651769991` | Pins the re-issued #111; imports `creation_bound` from its original stage |

Run directly, the three originals wrote `private-acceptance.json` into their own
stages, and one of those files is pinned by `CREATION_RUNTIME`. The re-issued
scripts print instead.

The plan is selected by post-state `:code`. Block 28,343,400 executed under spec
138 but its post-state already holds the spec-141 code, so the new checker accepts
that one state where the original refused it. Because both plans sample identical
storage, no check is weakened.

## Controller change

Inventory `1c0aefca…` → `871d857b3c028e0ec16cead462b18bb56b5ac07cc0c0509ed8edb3da48f6e8c9`.
Only `host.py` and `controller.py` changed; the systemd units are byte-identical.

- `Runtime.quotes` (`QuotePlan`). `UPGRADE_RUNTIME` now uses the re-issued
  `verify_112.py` as its acceptance module. It pins all seven stage files and the
  original plan: 31 receipts, previously 23. Its runtime inventory, drop-in,
  upgrade input and data scopes are unchanged; `CREATION_RUNTIME` is untouched.
- `verify_quote_plan()` runs in every `verified_runtime()`, including the writer's
  `ExecStartPre` as `pi-indexer`. It requires the following:
  - the new plan equals the original except `height`, `block` and `codeHash`;
  - the original's `codeHash` is the admitted final witness;
  - the new `codeHash` is the newest reviewed upgrade's, at a later block;
  - the review receipt is pinned, names this plan, two distinct agreeing nodes,
    unchanged storage shapes, the complete book directory and the witness layout.
- `archived_acceptance()` requires both on-chain price reads to report the
  reviewed plan.

## Independent review

The local Codex CLI (gpt-6-astra, ultra, read-only) reviewed the originals,
diffs, receipts, controller change and rollout before installation.

| Severity | Finding or note | Resolution |
| --- | --- | --- |
| Low | The host check only counted book keys; it did not read bid/ask values or the referenced limit orders | It now repeats the witness's complete `levels()` reads |
| Note | Byte offsets and the price key were inherited from layout equality, not exercised | Type-level `witnessLayout` proof for both runtimes; the controller requires it |
| Note | The stage becomes a startup dependency, and `upgrade_idle` checks Unix access outside the unit sandbox | The writer unit has `ProtectSystem=strict` and no `InaccessiblePaths`, `TemporaryFileSystem` or root change. The new preflight was run inside the writer's own mount namespace as `pi-indexer`, before and after the exchange |
| Note | Block 28,343,400's post-state boundary | Recorded above |

A follow-up review of the revised commit found that the finding and the gap are
closed, the re-pinning is correct, and nothing blocks installation.

## Tests

- Python (`unittest`): 73 pass locally, and on the host under Python 3.13.5 from
  the build archive. There were 57 before; 16 are new. The new tests cover:
  - plan mutations: runtime, height, block, keys, books, digests, precision,
    fields and order;
  - missing receipts and every review-receipt field, including the layout;
  - the original's binding, and the wiring into `verified_runtime()`;
  - the `quotePlans` acceptance binding;
  - the production constants against the repository stage and real inputs.
- `tests/test_quote_plan_141.py` covers the re-issued pin chain and that no
  verifier writes into original stages. It also runs the price witness end to
  end against a fake chain and API: both reads on spec 141, reads on either side
  of the upgrade, and an unreviewed runtime refused.
- Vitest `tests/quote-plan-review.spec.ts` (7) proves the shape equality and both
  layouts from the witness branch's real metadata fixtures (byte-identical
  blobs). It also covers key derivation and byte-exact re-issue.
- Mutation runs weakened 13 of the new checks one at a time; the tests caught
  every one. One gap found this way, a plan `codeHash` masked by the review
  check, was fixed in the test fixture.
- `tsc --noEmit` passes.
- The full Vitest suite reports 4,015 passed, 8 failed and 99 skipped (166 files).
  The 8 failures are timeouts in five files this change does not touch:
  `chain-rpc-rejections`, `recovery-block-decoder`, `chain-env`,
  `hourly-history-coverage` and `benchmark-rocksdb-runner`. Run alone, the same
  five files also fail on the unmodified base `f07cf21` (4 failures there, 5 on
  this branch, with different tests failing each run). The machine was shared
  with other sessions' test runs; the branch changes no `src/`, configuration or
  lockfile.

## Installation (16 November, UTC)

1. **15:37:51** Stopped only `pi-campaign-prefix-admission.timer`. Its 15:30:37
   run had ended `unchanged`; no admission, canary or `pending.json` was present.
2. **15:38** Created `campaign-controller-build-e7b9ea54c5c6` (flat release,
   `controller.tgz` for tests, `source.bundle`) and, under the controller lock,
   the stage `quote-plan-141-20261116`. Directories are `0750` and files `0440`,
   all `root:pi-indexer`, created with umask 022. Every file was verified by
   SHA-256, including when read as `pi-indexer`.
3. Ran the new controller's `preflight` from the build directory inside the
   writer's mount namespace (`nsenter` + `setpriv`) as `pi-indexer`: passed.
4. **15:38:44** `install.py --bundle-sha 871d857b… --upgrade-idle-from 1c0aefca…`
   ran its host, worker, route and lock checks and the preflight as `pi-indexer`,
   then exchanged the release atomically. The previous release is kept as
   `retained-controller-1c0aefca…`. `writerRestarted: false`.
5. After the exchange the installed preflight passed inside the writer namespace.
   `verified_runtime()` selects `zz-113` with the re-issued module and plan, and
   the read-only `plan` returned the final campaign unchanged.
6. **15:39:22–15:41:40** `run-acceptance.py` (systemd-run one-shot, controller
   lock held) called the installed `verify_api` with no substitution.
7. **15:42:22** Restored the timer (`ActiveState=active`). Its first run under
   the new controller, at 15:45:47, ended `success` with the final campaign
   package unchanged.

## Verification

Acceptance record `quote-plan-141-20261116/evidence/post/accept-quote-141.json`,
SHA-256 `8114e759bc0c8b56c021de56e97bd210894705a6f23bf08d18b463b8314af48d`,
`substitutions: []`:

| | Port 4039 | Public |
| --- | --- | --- |
| Result, duration | passed, 61.7 s | passed, 76.0 s |
| Price reads | core = stream = 28,393,094, plan `b6cad3d4…` | core = stream = 28,393,106, plan `b6cad3d4…` |
| Book quotes / pool and asset valuations | 18 / matched | 18 / matched |
| Incoming bridge, closed vaults | 370 cases, 294 rows | 370 cases, 294 rows |
| Archived days, participants | 9 days (245 cases), 338 known / 6 unresolved | same |
| Account creations | manifest `4ac3db4a…`, live continuation verified | same |
| Sealed campaign | 77 burns, 14,312.9922415 XOR (27,720,478–28,191,816) | same |
| Recent Burn | 9 burns, 56.7 XOR from 28,191,817 to the indexed head | same |
| Entitlements, guarded views | `entitlementsReady` false, typed `STATS_*_UNAVAILABLE` | same |
| Shipped network reader | passed | (run only on 4039 and 4042) |

A before/after snapshot of the host differs only in the controller inventory and
the new retained directory. These are unchanged:

- writer PID 3472401 and its start time, 19:51:08 on 15 November;
- the unit and all 21 drop-in hashes (`zz-105` `be35bad5…`, `zz-113` `87602d73…`);
- the nginx snippet pin `bf005211…`, with no temporary egress rule;
- the read-only hold;
- the stage-receipt digest (73 files, `914ff12d…`);
- no pending handoff.

## Rollback

The controller can be restored without touching the writer. Copy the retained
release files and `install.py` (unchanged since `f07cf21`) into a new root-owned
build directory, stop only the timer, and run
`install.py --bundle-sha 1c0aefca… --upgrade-idle-from 871d857b…`. The installer
holds the lock and keeps the current release as `retained-controller-871d857b…`.
The previous controller does not reference the new stage, so leaving
`quote-plan-141-20261116` in place is harmless. The restored controller's
acceptance again refuses spec-141 blocks. Retain it while `871d857b…` or any later release pins it: from now on
the writer's preflight reads it at every start.

## Next runtime upgrade

The writer and this witness both fail closed on the next runtime. For the witness:

1. Rerun `review-plan.mjs` with the next runtime-upgrades input and its metadata
   blobs.
2. Add the new plan to `QUOTE_PLANS` in a new checker version, and re-issue the
   chain.
3. Pin the result in the controller and install it with
   `--upgrade-idle-from` as above.

See [ops/quote-plan-141/README.md](../../ops/quote-plan-141/README.md).
