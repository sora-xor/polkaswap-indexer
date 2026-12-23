# Pi Stats API restoration after SORA runtime 141 — 15–16 November 2026

`https://pi.soramitsu.io/graphql` returned `502` from 13 November 07:02 UTC
because the canonical Stats writer failed closed on the first block executed by
SORA runtime spec 141. This report records the boundary analysis, the reviewed
fix, the staged release and the controlled activation. The diagnosis of the
outage itself is in the frontend repository
(`docs/reports/pi-runtime-141-outage-2026-11-15.md`).

## Cause and boundary

SORA mainnet enacted spec 141 (transaction version 134) through democracy
referendum 3, dispatched by the scheduler in block **28,343,400**
(`0x96d2350c…e693`). That block still executes under spec 138 and emits
`System.CodeUpdated(0xca5328a1…aef6)`. Block **28,343,401** is the first block
executed by spec 141; it emits `bridgeHalt.GuardianAdded` twice and the
`multiBlockMigrations` start/skip/complete events.

Two independent nodes (`wss://ws.mof.sora.org`, `wss://mof2.sora.org/archive`)
agree on every value below:

| Height | Spec / tx | `:code` BLAKE2-256 | Metadata BLAKE2-256 |
| --- | --- | --- | --- |
| 28,343,399 | 138 / 134 | `0x5585b306…7bf3` | `0x5b277f5e…ace0` |
| 28,343,400 | 141 / 134 | `0xca5328a1…aef6` | `0x03de65de…b7bb` |
| 28,343,401 | 141 / 134 | `0xca5328a1…aef6` | `0x03de65de…b7bb` |

The writer decodes block N with the metadata of N's parent state and accepts it
only if its hash equals the witness for N. The admitted policy's final witness
(28,194,043 to open, code `0x5585…`, metadata `0x5b27…`) therefore accepts
28,343,400 and rejects 28,343,401. The error names 28,343,400 because the
effective `CHAIN_FINALIZED_CATCHUP_PREFETCH_CONCURRENCY=4` fetches
28,343,400–28,343,403 before indexing any of them; the failure on 28,343,401
rejects the batch while the cursor stays at 28,343,399. A sealed read-only
cursor read confirmed the persisted Stats cursor at 28,343,399
(`0x0ce9752e…d664`), admission digest `8808d6db…`, entitlements not ready.
The previous upgrade (134→138, enacted in 28,194,042, witness from 28,194,043)
follows the same convention.

## What changed between 138 and 141

Both metadata blobs are V14. The extrinsic version (4) and the signed-extension
list are identical; `AuthorizeCall` was already present in 138 and is
zero-sized with `()` implicit data. `RuntimeEvent` and `RuntimeCall` each gain
only variant 122 `BridgeHalt`; no existing variant is removed or altered. The
only other changes are the `System.Version`, `ImOnline.UnsignedPriority` and new
`EthBridge.OutgoingApprovalDelayMs` constants. No storage item, event or call
the indexer reads changed shape, and the indexer makes no runtime-API calls.
The two `imOnline.heartbeat` extrinsics in the spec-141 range are general-v5
(`0x45`) bodies; `src/scale-block.ts`, which predates this upgrade, already
reproduces the canonical bytes and hashes of such extrinsics.

## Why the policy is not edited

The admitted policy is embedded in the Stats admission, and
`statsEvidenceDigest(admission)` is persisted in the cursor, reconciliation,
creation and coverage rows. Editing the policy would invalidate those rows. The
frontend's `APPROVED_RECOVERY_POLICY` pins `policyHash` (`0x1f4e1142…`), the
allocation commitment, which excludes metadata witnesses. Both stay unchanged.

## Fix

Indexer branch `codex/runtime-141-witness-20261115`:

- `97fe0c9` adds the separately pinned `SORA_RECOVERY_RUNTIME_UPGRADES_FILE`/
  `_SHA256` input (`src/recovery-runtime-upgrades.ts`, documented in
  [recovery-runtime-upgrades.md](../recovery-runtime-upgrades.md)). The
  decoding-only view closes the admitted final witness at 28,343,400 and opens
  spec 141 at 28,343,401, whose parent must be the pinned enactment hash in both
  the block and state-query paths.
- `f4d4359` binds the input to the complete admitted policy (`policyDigest`
  `feb98061…`), following the independent review.

The production input is `runtime-upgrades.json`, SHA-256
`11d2c6ef68cf3332d65da969eaa26f24b874bd897b26e4054fc672eaf25e63d7`.
Tests decode the four captured canonical boundary blocks with the real spec-138
and spec-141 metadata, reproduce the production refusal without the input, and
cover validation, pinning, configuration and the worker fetch path.

Controller branch `codex/runtime-141-controller-20261115` (base `8142d19`) adds
the `UPGRADE_RUNTIME` layer: exactly five changed dist modules, unchanged
account-creation scopes and dependencies, the launcher differing only in its code
directory and the two exec-scoped inputs, and the document checks above.

## Independent review

The local Codex CLI (gpt-6-astra, ultra reasoning, read-only) reviewed the
boundary analysis, code, controller change and rollout plan. It judged the
boundary, the absence of decoding-view leakage, the enactment-hash checks, the
controller selection and the policy question (an execution-witness extension,
not a change to the approved allocation or entitlement policy) to be correct.
Its findings and their resolution:

| Severity | Finding | Resolution |
| --- | --- | --- |
| High | `install.py` requires an active writer, so it cannot run during the outage | The controller is upgraded with its own `upgrade_idle()` (atomic exchange, previous release retained, new checker must pass the current preflight as `pi-indexer`) after stopping only the campaign timer, under one lock owner; the other installer checks are repeated explicitly. |
| Low | The range verifier did not assert spec/transaction versions | Revision 2 asserts both for every parent state. |
| Low | The extension did not bind the complete admitted policy | `policyDigest` added (`f4d4359`) and enforced in the worker, controller and stage preflight. |

## Staged release

The inert stage `/srv/services/pi-stats-recovery-20261107/runtime-141-20261115`
holds the deployed account-creation release (303 pinned files) with exactly five
dist files replaced or added. A local rebuild of the deployed commit `c8dd14e`
reproduced every pinned `dist/src` runtime file byte for byte. Revision 1 was
never activated; it was revised in place to revision 2 before activation and its
input is kept under `superseded-r1/`.

| Artifact | SHA-256 |
| --- | --- |
| `ops/runtime.json` (304 files) | `0ac45b25f5afdd29f288de50b0f0cd4085055ab3754ce2952b58d01581b36d01` |
| `inputs/…/runtime-upgrades.json` | `11d2c6ef68cf3332d65da969eaa26f24b874bd897b26e4054fc672eaf25e63d7` |
| `zz-113-runtime-141.conf` | `87602d7391f7093294ed4bb7e5afbe22b199c5472912a6f84c9cab70fbe8f7ca` |
| `ops/cutover/frozen-cursor.json` | `604c2e2a689c79c82fa30c9d4fdfe7314f6dccc2711bfad6f64f771a05263d74` |
| `ops/cutover/db-copy.json` | `71189cb51ff3be3aa6aeb6f51e222df22970bc098b40aa66b22c01e52a8e0196` |

The cold copy of the stopped Kasumi database (14 files, 6,305,927,514 bytes,
every file hash identical before and after) is kept root-only under the stage's
`backup/` for incident recovery. It is never restored automatically.

## Pre-activation verification

- Every pinned stage file matched `runtime.json`; the stage preflight passed as
  `pi-indexer`, including the policy digest and the original database identity.
- A read-only decode of every finalized block from 28,343,400 to 28,380,910
  (37,511 blocks) with the staged code passed: each parent's `:code` hash and
  spec/transaction version matched its witness (138/134 once, 141/134 for the
  rest), events re-encoded byte for byte, and the worker's wire encoding
  reproduced every extrinsic and block. The range held 148 signed and two
  general-v5 extrinsics (`imOnline.heartbeat`). The first verifier revision
  flagged those two heartbeats only because it compared the SDK's naive
  re-encoding, which double-wraps general-v5 bodies; the worker does not use it
  (`evidence/verify-range-r1.json`, superseded by `evidence/verify-range.json`).

## Activation (15 November 2026, UTC)

1. **A1** (17:02): rechecked the outage state, re-read the frozen cursor with the
   sealed read-only reader, and cold-copied the stopped database.
2. **Controller pin**: `UPGRADE_RUNTIME` pins 23 stage and inherited receipts;
   controller commit `f07cf21`, inventory
   `1c0aefca46488c34f903675e11f3423442d629f017ce8be51289250a3baada9d`; all 57
   controller, install and package tests pass.
3. **A2** (17:09–17:10): stopped only `pi-campaign-prefix-admission.timer`, took the
   controller lock and ran `upgrade_idle()`. The first attempt stopped before the
   exchange: the operator shell's `umask 077` made the installer's new
   `incoming-controller-…` directory (and the stage's `ops/cutover`) mode `0700`,
   so the new checker could not run as `pi-indexer`. Both were corrected to the
   intended `0750`, and the retry exchanged the controller (previous release kept
   as `retained-controller-4e9bbc…`), installed `zz-113-runtime-141.conf`, reloaded
   systemd, confirmed `verified_runtime()` selects the new layer and ran all 31
   ExecStartPre commands as `pi-indexer` (receipt
   `a953528f6f5290d4962b5a6644e1434977760c5db2eedd0624e7e2c969f50253`).
4. **B** (17:10:42): re-verified the sealed cursor, then `reset-failed` and
   `start` under the controller lock. All preflights passed, including the new
   stage's. The worker logged `Indexed SORA block 28343400/28380997` at 17:11:21
   and continued at about 4.4 blocks/s. The controller's `worker_identity()`
   verified PID 3422847, its code directory, exec-scoped inputs, native Kasumi
   module, database mount and open handles. The read-only `controller.py plan`
   with the new inventory returned the unchanged final campaign package.

Immediately after the start the public endpoint answered again: CORS preflight
`204` with `access-control-allow-origin: https://polkaswap.io`, POST `200`,
`mode canonical-stats-history`, `policyHash 0x1f4e1142…`, `entitlementsReady
false`. BLOCK snapshots 28,343,399–28,343,402 are contiguous across the upgrade
with the chain's `Timestamp.Now` values.

## Catch-up

The startup backfill indexed 28,343,400–28,380,997 (its finalized target at
start) at about 4.4 blocks/s and finished at 19:30:33. Blocks finalized during
those 2.3 hours then went through the finalized-head drain, which in Stats mode
performs a serial complete derived-state refresh for every block
(`indexFetchedBlock`, "Serial complete refresh at every live suffix block"). It
measured 0.241 blocks/s (about 4.15 s per block) against roughly 0.14–0.17 new
blocks/s, so the remaining 1,185 blocks would have taken over three hours. This
is pre-existing behaviour and unrelated to the witness change. At 19:51 the
writer was restarted gracefully under the controller lock (same runtime and
drop-ins; PID 3422847 → 3472401, resumed within 41 s, `worker_identity()`
re-verified), so the backlog went through the startup backfill path again,
leaving only a short live tail.

After a long outage, restart once after the first backfill (or improve the drain
to batch large lags) instead of waiting for the serial live path.

## Verification after catch-up (15 November, 20:42–20:55 UTC)

- **Freshness and identity** (loopback and public): `indexedBlock` equal to the
  finalized head (lag 0, canonical hash), `statsReady` and `historyReady` true,
  `entitlementsReady` false, `policyHash 0x1f4e1142…`, mode
  `canonical-stats-history`, `access-control-allow-origin:
  https://polkaswap.io`. `currentViewsReady` is false by design whenever a Stats
  admission is present.
- **Burn**: the frontend's exact queries return the recent interval from
  28,191,817 through the indexed head (9 burns, 56.7 XOR, 3 TONSWAP-marked,
  28 XOR) and the sealed TONSWAP campaign 27,720,478–28,191,816 (77 burns,
  14,312.9922415 XOR) on both endpoints.
- **Canonical BLOCK totals**: an independent read-only recount of 28,343,400–
  28,380,910 found 148 fee-paying signed transactions in 135 blocks. The API's
  BLOCK `transactions` and `fees` (planck) match all 135 blocks exactly, with no
  unexpected transactions in the 362 rows read. Rows 28,343,399–28,343,402 are
  contiguous across the upgrade with the chain's timestamps.
- **Inherited acceptance**: the controller's complete `verify_api` passes on
  port 4039 and the public endpoint — incoming bridge (370 cases), closed vaults
  (294 rows), current prices (18 book quotes plus asset and pool valuations at
  block 28,382,935), nine archived network days (245 interval cases), earlier
  participants (338 known, 6 unresolved), account creations with live
  continuation, the shipped network reader, the recent Burn interval and the
  sealed campaign. The pinned price-quote witness requires `:code` to equal its
  spec-138 plan only to guarantee the storage layouts it reads, which spec 141
  does not change; this run accepted the reviewed spec-141 code hash at exactly
  two reads (its core and price-stream blocks) and changed nothing else. Unmodified,
  that verifier refuses every spec-141 block (`unexpected runtime for quote
  witness`), so the next controller-driven handoff needs an updated quote plan.
- **Controller**: the restored campaign timer ran at 20:50:41 and exited
  successfully with the final campaign package unchanged; `controller.py plan`
  agrees. The nginx route snippet still matches its pin and no temporary egress
  rule exists. The read-only hold (4010) and the private gateway (9949) stay
  active.

Post-activation evidence is under the stage's `evidence/post/` (`accept-141.json`
`b022838d…`, `compare-blocks-final.json` `29d0087a…`, `post-verify.json`
`6b2da477…`, `tx-recount.json` `d94b47a3…`).

## Browser gates (frontend unchanged: production CID `bafybeidalmpedv6tpwjcu6kuimrg5ulwiwniib6m2izzbxyqzcehoavazq`)

`IPFS_CHECK_SETTLE_MS=30000 node scripts/ipfs/check-browser.js --no-spawn-gateway --browser=webkit`
from the frontend repository, 20:50–20:53 UTC:

| Route | Result | Console errors | Failed requests |
| --- | --- | --- | --- |
| `/#/swap` (official gate) | passed, `Swap - Polkaswap` | 0 | 0 |
| `/#/burn` | passed, `Burn - Polkaswap` | 0 | 0 |
| `/#/stats` | see below | 0 | 1 (`cancelled`) |

The outage-time `sorametrics.org` CORS failures did not recur: with Pi healthy
the page does not use that fallback. On `/#/stats` the first 30-second run
ended before the page's own live-hour recovery (anchor retries of up to 90 s)
and node connection completed. A 120-second run rendered every Network
statistics card in WebKit — 1D transactions 36, active accounts 13, new
accounts 3, both bridge directions 0, node connected, indexer block within seven
blocks of the chain — matching the API's hourly rows exactly. The strict gate
still counts one Pi POST that the page itself aborted when it re-read
(`NetworkStats` cancels a superseded read); the API returned no error. The same
values were confirmed in a desktop browser.

## Rollback

Stop `pi-canonical-stats-live.service`, remove `zz-113-runtime-141.conf` and
reload systemd. The upgraded controller then selects the account-creation
runtime exactly as before (its retained predecessor is
`campaign-admission-v1/retained-controller-4e9bbc…`). That runtime cannot decode
spec-141 blocks, so it fails closed on the next block; route nginx to the
read-only hold on port 4010 if the API must stay up. Never rewind the cursor or
restore the cold copy without a separately approved, verified repair.

## Follow-ups

- The pinned price-quote witness in the inherited acceptance tooling needs a
  spec-141 plan before any further controller-driven campaign handoff.
- The finalized-head drain refreshes all derived state serially per block, so
  a long backlog drains slowly; batching it would make future recoveries
  self-healing without a restart.
