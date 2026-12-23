# Reviewed runtime upgrades after the admitted recovery policy

The canonical Stats writer decodes every block with the metadata of its parent
state. It accepts that metadata only when its BLAKE2-256 hash matches the
execution witness for the block's height (`recoveryMetadataWitness`). The
witnesses live in the admitted recovery policy, which ends with an open-ended
range. When SORA mainnet enacts a new runtime, the first block executed by the
new code has parent metadata that the open-ended witness rejects, and the writer
fails closed.

The admitted policy cannot simply be edited. The Stats admission embeds it, and
the admission digest is persisted in the cursor, reconciliation, creation and
coverage rows. The frontend's `APPROVED_RECOVERY_POLICY` pins the policy's
`policyHash` allocation commitment, which excludes the metadata witnesses.

## The runtime-upgrade input

`SORA_RECOVERY_RUNTIME_UPGRADES_FILE` and `SORA_RECOVERY_RUNTIME_UPGRADES_SHA256`
select one reviewed `sora-nexus-recovery-runtime-upgrades-v1` document (at most
64 KiB, exact bytes pinned). Both must be set together, and only with a pinned
recovery policy. `src/recovery-runtime-upgrades.ts` accepts the document only if:

- `genesisHash`, `policyHash` and `releaseManifestHash` equal the admitted policy, and
  `policyDigest` equals `statsEvidenceDigest` (SHA-256 of key-sorted compact JSON) of
  the complete admitted policy, so every admitted witness, anchor and owner mapping is bound;
- `base` is an exact copy of the admitted final witness, which must be open-ended;
- each upgrade's `enactmentBlock` is strictly increasing, not before the
  post-fork anchor, and changes the spec version, execution code hash and
  metadata hash; every field is present and no other field is allowed.

`recoveryDecodingPolicy()` then derives a decoding-only view. The admitted final
witness ends at the first enactment block; each upgrade adds a range starting at
`enactmentBlock + 1` with its `enactmentBlockHash`. The worker uses this view only
for the block decoder, `fetchBlockPayloadFromApi` and `RecoveryQueryContexts`.
Every identity, admission, digest and entitlement check keeps the admitted policy.
Without the input, the admitted policy object is used unchanged.

## Boundary convention

An upgrade enacted in block E (its execution writes the new `:code` and emits
`System.CodeUpdated`) is still executed by the old code, so E decodes with the old
witness. Block E+1 is the first block executed by the new code; its parent state
E carries the new metadata. The decoder rejects E+1 unless its parent hash is the
pinned `enactmentBlockHash`, and the state-query path rejects state at height E
unless it is that exact block. The earlier 134→138 upgrade, enacted in block
28,194,042 with witness start 28,194,043, follows the same convention.

## Adding the next upgrade

1. Find the enactment block on two independent nodes: `state_getRuntimeVersion`,
   `state_getStorageHash(:code)` and the BLAKE2-256 of `state_getMetadata` at E-1
   and E, and the `System.CodeUpdated` event in E.
2. Diff the old and new metadata for every event, storage item, call and signed
   extension the indexer reads. Fix the indexer before adding a witness if any
   decoded shape changes.
3. Append the upgrade to a new document version (keep earlier entries unchanged),
   add tests that decode the captured boundary blocks, and decode every finalized
   block from E to the head with the staged code before activation.
4. Roll out as a new runtime layer and controller pin; never edit the admission,
   the persisted cursor or an earlier stage.

The 2026-11-15 spec-141 restoration is recorded in
[reports/runtime-141-restoration-20261115.md](reports/runtime-141-restoration-20261115.md).

### Spec 142

Block 28,430,707 enacted SORA Nexus spec 142. Its child, 28,430,708, is the first
block executed with new code. Two finalized RPCs agreed on the parent chain,
code hash, runtime and transaction versions, raw blocks, events, timestamps and
metadata at this boundary. Both recovered V14 metadata sets have 83 pallets and
1,085 portable types. The differences are the increment in `System.Version`
and the documentation of `BridgeHalt.LastHalt`. Transaction version remains 134.
The enactment's `System.CodeUpdated` contains the compressed 4.8.15 release Wasm
hash `0xd601b781566850086b9341552bcde75b43902665a01fc94897da2adf3cac9a26`.

The combined decoding input is
[`tests/fixtures/runtime-142/runtime-upgrades.json`](../tests/fixtures/runtime-142/runtime-upgrades.json),
SHA-256 `8ab0cd70e28668e1a5e027ca7b416a93de0d730c7ddb6bb19ca65cf220e6f836`.
The fixture suite checks metadata compatibility, event and extrinsic re-encoding
for four consecutive blocks, and rejection of a different enactment parent.
