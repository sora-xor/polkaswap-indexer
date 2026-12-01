import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { ATTACKER_ACCOUNT, RECOVERY_CHECKPOINT } from '../src/burn-recovery.js';
import { PRE_FORK_HISTORY_HOLD_CHECKPOINT } from '../src/recovery-hold.js';
import { SORA_MAINNET_GENESIS_HASH } from '../src/soraIdentity.js';
import { PI_STATS_PINS } from '../src/pi-stats-recovery-admission.js';
import { MemoryRepository } from '../src/repository/memory.js';
import type { IndexerDocument } from '../src/repository/types.js';
import { requireStatsRecoveryState, type StatsRecoveryAdmission } from '../src/stats-recovery.js';
import { validateStatsCloneQualification } from '../src/stats-recovery-admission.js';
import { OVH_STATS_DATABASE, OVH_STATS_SOURCE, OVH_STATS_SEEDS, expectedOvhStatsCopyReceipt, ovhEvidenceSha256,
  ovhStatsQualificationDocument, parseOvhProof, prepareOvhStatsRecoverySeed, validateOvhStatsQualification,
  type OvhStatsQualificationBytes } from '../src/ovh-stats-recovery-admission.js';
import { ovhStatsOperationRequest } from '../src/scripts/ovh-stats-evidence.js';

const raw = (value: unknown) => Buffer.from(JSON.stringify(value));
const hash = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const retained = { databaseFiles: await readFile(new URL('./fixtures/stats-prefix-files.json', import.meta.url)),
  sourceNative: await readFile(new URL('./fixtures/stats-prefix-native.json', import.meta.url)) };
const oldBefore = JSON.parse(await readFile(new URL('./fixtures/pi-stats-qualification/mof-normalized-before.json', import.meta.url), 'utf8'));

/** Synthetic operator receipts are only test inputs; retained original evidence is independently byte-pinned. */
function fixture() {
  const sourceCopy = raw(expectedOvhStatsCopyReceipt());
  const normalizedBefore = raw({ ...oldBefore, database: OVH_STATS_DATABASE });
  const executorReceipt = raw(ovhStatsQualificationDocument(sourceCopy, normalizedBefore));
  const admission: StatsRecoveryAdmission = { schema: 'sora-nexus-canonical-stats-history-v1', approvedForStatsHistory: true,
    entitlementsReady: false, sourceDatabasePath: OVH_STATS_SOURCE, databasePath: OVH_STATS_DATABASE,
    prefix: { ...PRE_FORK_HISTORY_HOLD_CHECKPOINT, genesisHash: SORA_MAINNET_GENESIS_HASH },
    qualification: { databaseFilesSha256: PI_STATS_PINS.databaseFiles, nativeAuditSha256: PI_STATS_PINS.nativeAudit,
      executorReceiptSha256: ovhEvidenceSha256(executorReceipt), volumeRepairMarkerSha256: PI_STATS_PINS.volumeRepair },
    policy: { version: 1, policyHash: hash(1), releaseManifestHash: hash(2), genesisHash: SORA_MAINNET_GENESIS_HASH,
      checkpoint: RECOVERY_CHECKPOINT, postForkAnchor: { block: RECOVERY_CHECKPOINT.block + 2, hash: hash(5) },
      substitutions: [{ old: hash(3), new: hash(4) }], attackerAccounts: [ATTACKER_ACCOUNT],
      metadata: [{ firstBlock: RECOVERY_CHECKPOINT.block, lastBlock: RECOVERY_CHECKPOINT.block + 100,
        executionCodeHash: hash(6), metadataHash: hash(7) }] } };
  return { admission, bytes: { ...retained, sourceCopy, normalizedBefore, executorReceipt } satisfies OvhStatsQualificationBytes };
}
function repin(f: ReturnType<typeof fixture>) {
  f.bytes.executorReceipt = raw(ovhStatsQualificationDocument(f.bytes.sourceCopy, f.bytes.normalizedBefore));
  f.admission.qualification.executorReceiptSha256 = ovhEvidenceSha256(f.bytes.executorReceipt);
}
async function stateFixture() {
  const f = fixture(), proof = validateOvhStatsQualification(f.admission, f.bytes), repository = new MemoryRepository();
  const block = f.admission.prefix.block, timestamp = f.admission.prefix.timestamp;
  await repository.upsertMany([proof.before.volumeRepairMarker as IndexerDocument,
    { collection: 'updatesStreams', id: 'chainIdentity', blockHeight: block, timestamp, data: proof.native.identity as Record<string, unknown> },
    { collection: 'updatesStreams', id: 'chainState', blockHeight: block, timestamp,
      data: { id: 'chainState', block, data: JSON.stringify(proof.checkpoint) } },
    { collection: 'networkSnapshots', id: `block-${block}`, blockHeight: block, timestamp,
      data: { id: `block-${block}`, type: 'BLOCK', timestamp } }]);
  return { ...f, repository };
}

describe('separate OVH native qualification', () => {
  it('keeps exact retained bytes, truthful inherited native validation and actual clone normalization separate', () => {
    const f = fixture(), proof = validateOvhStatsQualification(f.admission, f.bytes);
    expect(Object.keys(proof.files)).toHaveLength(499);
    expect(proof.receipt.exhaustiveNativeExecutedOnClone).toBe(false);
    expect(proof.before.database).toBe(OVH_STATS_DATABASE);
    expect(proof.before.sourceDocuments).toBe(27_428_271);
    expect(() => validateStatsCloneQualification(f.admission, { databaseFiles: f.bytes.databaseFiles,
      nativeAudit: f.bytes.sourceNative, executorReceipt: f.bytes.executorReceipt })).toThrow();
  });
  it.each(['sourceLockHeldDuringCopy', 'sourceReadOnlyApiUnchanged', 'sourceBytesAndMetadataUnchanged',
    'targetFilesMatchSource', 'targetIndependentInodes', 'targetNlinkOne'])('rejects a repinned missing %s proof', key => {
    const f = fixture(); f.bytes.sourceCopy = raw({ ...expectedOvhStatsCopyReceipt(), [key]: false }); repin(f);
    expect(() => validateOvhStatsQualification(f.admission, f.bytes)).toThrow('copy scope');
  });
  it.each([{ database: OVH_STATS_SOURCE }, { sourceDocuments: 27_428_270 }, { phase: 'after' },
    { normalizedDocumentsSha256: 'a'.repeat(64) }, { exhaustiveNativeExecutedOnClone: true },
    { normalizedScanExecutedOnClone: false }, { seedRows: { unexpected: {} } }])('rejects a repinned false scan %j', change => {
    const f = fixture(); f.bytes.normalizedBefore = raw({ ...oldBefore, database: OVH_STATS_DATABASE, ...change }); repin(f);
    expect(() => validateOvhStatsQualification(f.admission, f.bytes)).toThrow();
  });
  it.each(['databaseFiles', 'sourceNative'] as const)('rejects changed original %s even with new admission pins', key => {
    const f = fixture(); f.bytes[key] = Buffer.from('{}');
    if (key === 'databaseFiles') f.admission.qualification.databaseFilesSha256 = ovhEvidenceSha256(f.bytes[key]);
    else f.admission.qualification.nativeAuditSha256 = ovhEvidenceSha256(f.bytes[key]);
    expect(() => validateOvhStatsQualification(f.admission, f.bytes)).toThrow('source pins');
  });
  it('rejects duplicate keys and extra claims even if raw bytes are repinned', () => {
    const duplicate = Buffer.from('{"a":1,"a":1}');
    expect(() => parseOvhProof(duplicate, ovhEvidenceSha256(duplicate))).toThrow('canonical');
    const f = fixture(); f.bytes.sourceCopy = raw({ ...expectedOvhStatsCopyReceipt(), extra: true }); repin(f);
    expect(() => validateOvhStatsQualification(f.admission, f.bytes)).toThrow('copy scope');
  });
  it('pins actual operation requests to each command phase and initializer/admission bytes', () => {
    expect(ovhStatsOperationRequest('before')).toMatchObject({ phase: 'before', admissionSha256: null, initializerSha256: null });
    expect(ovhStatsOperationRequest('after', 'a'.repeat(64), 'b'.repeat(64))).toMatchObject({
      admissionSha256: 'a'.repeat(64), initializerSha256: 'b'.repeat(64), databasePath: OVH_STATS_DATABASE });
  });
});

describe('OVH atomic seed boundary', () => {
  it('derives exactly three seeds without modifying the retained checkpoint and rejects a second initialization', async () => {
    const f = await stateFixture(), before = await f.repository.get('updatesStreams', 'chainState');
    const seed = await prepareOvhStatsRecoverySeed(f.repository, f.admission, f.bytes);
    expect(new Set(seed.map(row => row.id))).toEqual(OVH_STATS_SEEDS);
    expect(await f.repository.get('updatesStreams', 'chainState')).toEqual(before);
    await f.repository.upsertMany(seed);
    expect((await requireStatsRecoveryState(f.repository, f.admission)).lastIndexedBlock).toBe(28_191_816);
    await expect(prepareOvhStatsRecoverySeed(f.repository, f.admission, f.bytes)).rejects.toThrow('already carries');
  });
  it.each(['chainState', 'chainIdentity', 'networkVolumeRepair-v2'])('rejects missing %s', async id => {
    const f = await stateFixture(); await f.repository.deleteMany('updatesStreams', [id]);
    await expect(prepareOvhStatsRecoverySeed(f.repository, f.admission, f.bytes)).rejects.toThrow();
  });
});
