import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { validateBurnRecoveryPolicy, type BurnRecoveryPolicy, type RecoveryMetadataWitness } from './burn-recovery.js';
import { SORA_MAINNET_GENESIS_HASH, isNonzeroCanonicalSubstrateHash } from './soraIdentity.js';
import { statsEvidenceDigest } from './stats-recovery.js';

/**
 * Reviewed runtime upgrades after an admitted recovery policy.
 *
 * An admitted policy (and the stats admission that embeds it) ends with an open-ended
 * execution witness. A later on-chain runtime upgrade cannot be decoded with that witness,
 * and the admission is bound into persisted cursor rows, so it must not be rewritten.
 * This separately pinned input, bound to a digest of the complete admitted policy, closes
 * the final witness at the block that enacted the new code and appends one witness per
 * reviewed upgrade. It never changes the admitted policy, its `policyHash` allocation
 * commitment, entitlement guards or any persisted digest.
 *
 * Witness ranges keep the existing convention: a block is decoded with the metadata of its
 * parent state. The enactment block still executes under the previous code; the next block
 * is the first one executed by the new code, so its parent must be the pinned enactment hash.
 */
export const RECOVERY_RUNTIME_UPGRADES_SCHEMA = 'sora-nexus-recovery-runtime-upgrades-v1';
const OPEN_ENDED_BLOCK = Number.MAX_SAFE_INTEGER;
const MAX_UPGRADES = 16;
const MAX_FILE_BYTES = 64 * 1024;
const TOP_FIELDS = 'base,genesisHash,policyDigest,policyHash,releaseManifestHash,schema,upgrades';
const UPGRADE_FIELDS = 'enactmentBlock,enactmentBlockHash,executionCodeHash,metadataHash,previousSpecVersion,specVersion,transactionVersion';
const WITNESS_FIELDS = 'executionCodeHash,firstBlock,lastBlock,metadataHash';

/** One enacted runtime upgrade, as observed on the canonical chain. */
export type RecoveryRuntimeUpgrade = {
  /** Block whose execution stored the new `:code`; it still executes under the previous code. */
  enactmentBlock: number;
  /** Canonical hash of the enactment block, the required parent of the first new-code block. */
  enactmentBlockHash: string;
  previousSpecVersion: number;
  specVersion: number;
  transactionVersion: number;
  /** blake2-256 of the enacted `:code`, also reported by that block's System.CodeUpdated event. */
  executionCodeHash: string;
  /** blake2-256 of `state_getMetadata` at the enactment block. */
  metadataHash: string;
};

export type RecoveryRuntimeUpgrades = {
  schema: typeof RECOVERY_RUNTIME_UPGRADES_SCHEMA;
  genesisHash: string;
  /** The admitted allocation commitment; the extension is valid only for that policy. */
  policyHash: string;
  releaseManifestHash: string;
  /**
   * `statsEvidenceDigest` (SHA-256 of key-sorted JSON) of the complete admitted policy,
   * binding every admitted witness, anchor, substitution and attacker identity.
   */
  policyDigest: string;
  /** Exact copy of the admitted final, open-ended witness that the first upgrade closes. */
  base: RecoveryMetadataWitness;
  upgrades: RecoveryRuntimeUpgrade[];
};

function fields(value: unknown, expected: string, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== expected) {
    throw new Error(`Invalid recovery runtime upgrade ${label}`);
  }
  return value as Record<string, unknown>;
}

function version(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > 0xffffffff) {
    throw new Error('Invalid recovery runtime upgrade version');
  }
  return value as number;
}

/**
 * Validate the extension against the exact admitted policy, rejecting any field or range
 * that could alter an admitted witness instead of appending to the open-ended final one.
 */
export function validateRecoveryRuntimeUpgrades(value: unknown, policyInput: BurnRecoveryPolicy): RecoveryRuntimeUpgrades {
  const policy = validateBurnRecoveryPolicy(policyInput);
  const top = fields(value, TOP_FIELDS, 'document');
  const finalWitness = policy.metadata[policy.metadata.length - 1];
  const base = fields(top.base, WITNESS_FIELDS, 'base witness');
  if (top.schema !== RECOVERY_RUNTIME_UPGRADES_SCHEMA || top.genesisHash !== SORA_MAINNET_GENESIS_HASH ||
      top.genesisHash !== policy.genesisHash || top.policyHash !== policy.policyHash ||
      top.releaseManifestHash !== policy.releaseManifestHash || top.policyDigest !== statsEvidenceDigest(policy)) {
    throw new Error('Recovery runtime upgrades belong to a different admitted policy');
  }
  if (!isDeepStrictEqual(base, { ...finalWitness }) || finalWitness.lastBlock !== OPEN_ENDED_BLOCK) {
    throw new Error('Recovery runtime upgrades must extend the admitted open-ended final witness');
  }
  if (!Array.isArray(top.upgrades) || top.upgrades.length < 1 || top.upgrades.length > MAX_UPGRADES) {
    throw new Error('Invalid recovery runtime upgrade count');
  }
  let previous: { enactmentBlock: number; specVersion: number | null; executionCodeHash: string; metadataHash: string } = {
    enactmentBlock: finalWitness.firstBlock - 1, specVersion: null,
    executionCodeHash: finalWitness.executionCodeHash, metadataHash: finalWitness.metadataHash,
  };
  const upgrades = top.upgrades.map((input) => {
    const row = fields(input, UPGRADE_FIELDS, 'entry');
    const enactmentBlock = row.enactmentBlock;
    if (!Number.isSafeInteger(enactmentBlock) || (enactmentBlock as number) <= previous.enactmentBlock ||
        (enactmentBlock as number) < policy.postForkAnchor.block || (enactmentBlock as number) >= OPEN_ENDED_BLOCK - 1) {
      throw new Error('Recovery runtime upgrades must be strictly ordered after the admitted witness start');
    }
    for (const key of ['enactmentBlockHash', 'executionCodeHash', 'metadataHash'] as const) {
      if (typeof row[key] !== 'string' || !isNonzeroCanonicalSubstrateHash(row[key])) {
        throw new Error('Invalid recovery runtime upgrade hash');
      }
    }
    const upgrade: RecoveryRuntimeUpgrade = {
      enactmentBlock: enactmentBlock as number, enactmentBlockHash: row.enactmentBlockHash as string,
      previousSpecVersion: version(row.previousSpecVersion), specVersion: version(row.specVersion),
      transactionVersion: version(row.transactionVersion),
      executionCodeHash: row.executionCodeHash as string, metadataHash: row.metadataHash as string,
    };
    if (upgrade.specVersion <= upgrade.previousSpecVersion ||
        (previous.specVersion !== null && upgrade.previousSpecVersion !== previous.specVersion) ||
        upgrade.executionCodeHash === previous.executionCodeHash || upgrade.metadataHash === previous.metadataHash) {
      throw new Error('Recovery runtime upgrade does not change the executing runtime');
    }
    previous = upgrade;
    return upgrade;
  });
  return { schema: RECOVERY_RUNTIME_UPGRADES_SCHEMA, genesisHash: policy.genesisHash, policyHash: policy.policyHash,
    releaseManifestHash: policy.releaseManifestHash, policyDigest: top.policyDigest as string, base: { ...finalWitness }, upgrades };
}

/** Read a local extension only when its exact bytes match the release's configured SHA-256. */
export function loadRecoveryRuntimeUpgrades(path: string | undefined, sha256: string | undefined,
  policy: BurnRecoveryPolicy | null | undefined): RecoveryRuntimeUpgrades | null {
  if (!path && !sha256) return null;
  if (!path || !sha256 || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error('Recovery runtime upgrades path and SHA-256 are required together');
  }
  if (!policy) throw new Error('Recovery runtime upgrades require a pinned recovery policy');
  const bytes = readFileSync(path);
  if (bytes.length > MAX_FILE_BYTES || createHash('sha256').update(bytes).digest('hex') !== sha256) {
    throw new Error('Recovery runtime upgrades hash mismatch or excessive size');
  }
  return validateRecoveryRuntimeUpgrades(JSON.parse(bytes.toString('utf8')), policy);
}

/**
 * Build the execution-decoding view of an admitted policy. Only `metadata` differs: the
 * admitted final witness ends at the first enactment block and each upgrade adds a range
 * that requires its pinned enactment block as the parent of its first block. The admitted
 * policy object is returned unchanged when no extension is configured.
 */
export function recoveryDecodingPolicy(policy: BurnRecoveryPolicy,
  extension: RecoveryRuntimeUpgrades | null | undefined): BurnRecoveryPolicy {
  if (!extension) return policy;
  const upgrades = validateRecoveryRuntimeUpgrades(extension, policy).upgrades;
  const admitted = policy.metadata.slice(0, -1).map((witness) => ({ ...witness }));
  const metadata: RecoveryMetadataWitness[] = [
    ...admitted,
    { ...policy.metadata[policy.metadata.length - 1], lastBlock: upgrades[0].enactmentBlock },
    ...upgrades.map((upgrade, index) => ({
      firstBlock: upgrade.enactmentBlock + 1,
      lastBlock: index + 1 < upgrades.length ? upgrades[index + 1].enactmentBlock : OPEN_ENDED_BLOCK,
      executionCodeHash: upgrade.executionCodeHash,
      metadataHash: upgrade.metadataHash,
      enactmentBlockHash: upgrade.enactmentBlockHash,
    })),
  ];
  return validateBurnRecoveryPolicy({ ...policy, metadata });
}
