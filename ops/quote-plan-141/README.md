# Spec-141 acceptance quote plan

The controller's `verify_api` runs the inherited acceptance chain
`verify_112.py` → `verify_111.py` → `private-109.py` → `full_before_campaign.py`.
Its price-quote witness reads asset metadata, XYK reserves and order books at the
API's own finalized block. It refuses any runtime whose `:code` differs from its
pinned plan, so after SORA spec 141 (enacted in block 28,343,400) it refused every
current block.

Spec 141 does not change any storage entry the witness reads. This directory
re-issues the same plan for spec 141 and a new version of each verifier in the
chain. The writer, its runtime, database and entitlement guards are unchanged.

## Layout

`stage/` is installed unchanged as
`/srv/services/pi-stats-recovery-20261107/quote-plan-141-20261116`:

| Path | Purpose |
| --- | --- |
| `inputs/<sha256>/quote-oracle.json` | The original plan with only `height`, `block` and `codeHash` rebound to a spec-141 block |
| `evidence/quote-plan-review.json` | Two-node review receipt written by `review-plan.mjs` |
| `evidence/host-rpc-check.json` | The witness's own reads through the host gateway `127.0.0.1:9949` |
| `ops/full_before_campaign.py` | Selects the pinned plan whose `codeHash` equals the block's `:code`, and reports which plan each read used |
| `ops/private-109.py`, `ops/verify_111.py`, `ops/verify_112.py` | Re-issued only to pin their re-issued successor |

Every other module and input in the chain keeps its original path and pin. The
re-issued scripts only print when run directly. They never replace receipts in
the original stages, some of which the controller pins.

The controller (`ops/campaign-prefix/host.py`, `UPGRADE_RUNTIME`) pins every stage
file. `verify_quote_plan` requires the plan to match the original exactly except
for `height`, `block` and `codeHash`. The original must belong to the admitted
final runtime, and the new plan to the newest reviewed upgrade, at a later block.
It also checks the review receipt. `archived_acceptance` requires both price
reads to report this plan.

## Reproducing the review

```sh
node ops/quote-plan-141/review-plan.mjs \
  --original quote-oracle-138.json --original-sha ff16e50a2bf4d180a7f814b773ce5339af818551510538911ad4d810b5a0e83b \
  --upgrades runtime-upgrades.json --upgrades-sha 11d2c6ef68cf3332d65da969eaa26f24b874bd897b26e4054fc672eaf25e63d7 \
  --metadata-before metadata-138-at-28343399.hex.gz --metadata-after metadata-141-at-28343400.hex.gz \
  --rpc wss://ws.mof.sora.org --rpc wss://mof2.sora.org/archive --height 28392603 \
  --out-plan quote-oracle.json --out-review quote-plan-review.json
```

The tool is read-only. It compares the six storage entries (hashers and
recursively resolved key and value types) between the two pinned metadata blobs
and re-derives every key and prefix from the spec-141 metadata. At the review
block, on each node, it checks the runtime version, `:code`, metadata hash, asset
digests and precision, reserve values, every order book and the complete
order-book directory. A rerun at the same height reproduces the plan byte for
byte; only each node's current finalized head in the receipt differs.

`host-rpc-check.py` repeats the witness's reads through the host gateway:
`python3 -I host-rpc-check.py quote-oracle.json <sha256>`.

## Installing

Create the stage as root with `umask 022`: directories `0750` and files `0440`,
all owned by `root:pi-indexer`. The writer's preflight runs as `pi-indexer` and
verifies these pins. Then upgrade the controller as described in
`ops/campaign-prefix/README.md` (`install.py --upgrade-idle-from`).

## Verifying the installed acceptance

`run-acceptance.py` (run as root) holds the controller lock and calls the
installed controller's own `verify_api` for port 4039 and the public hostname. It
uses the selected campaign snapshot and substitutes no read. It records the
complete result, including each price read's `quotePlans`.

## Next runtime upgrade

The witness refuses the next runtime in the same way. Repeat the review against
the new runtime-upgrades input and its metadata blobs. Then add the new plan to
`QUOTE_PLANS` in a new checker version, re-issue the chain and pin it in a new
controller profile.
