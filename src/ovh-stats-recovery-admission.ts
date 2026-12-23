/** Qualification for the separately copied OVH statistics candidate; never a production activation. */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { PI_STATS_PINS } from './pi-stats-recovery-admission.js';
import { buildStatsRecoverySeedRows } from './stats-recovery-admission.js';
import { parseStoredSoraChainState } from './soraIdentity.js';
import { STATS_ADMISSION_ID, STATS_CURSOR_ID, STATS_RECONCILIATION_ID, requireStatsVolumeRepair,
  statsEvidenceDigest, validateStatsRecoveryAdmission, type StatsRecoveryAdmission } from './stats-recovery.js';
import type { IndexerDocument, IndexerRepository } from './repository/types.js';

export const OVH_STATS_ROOT = '/srv/services/pi-stats-recovery-20261107';
export const OVH_STATS_DATABASE = `${OVH_STATS_ROOT}/data/candidate`;
export const OVH_STATS_SOURCE = '/srv/services/pi/data/canonical';
export const OVH_STATS_EVIDENCE = `${OVH_STATS_ROOT}/evidence`;
export const OVH_STATS_UID = 995;
export const OVH_STATS_GID = 987;
export const OVH_STATS_SEEDS = new Set([STATS_ADMISSION_ID, STATS_CURSOR_ID, STATS_RECONCILIATION_ID]);
export type OvhStatsQualificationBytes = { databaseFiles: Uint8Array; sourceNative: Uint8Array;
  sourceCopy: Uint8Array; normalizedBefore: Uint8Array; executorReceipt: Uint8Array };
export type OvhStatsCopyReceipt = {
  schema: 'sora-nexus-ovh-stats-copy-v1'; sourceDatabasePath: string; databasePath: string;
  databaseFilesSha256: string; files: number; logicalBytes: number;
  copyMechanism: 'ordinary-exclusive-copy'; sourceAccessMode: 'active-readonly-api-plus-parent-posix-lock';
  sourceLockHeldDuringCopy: true; sourceReadOnlyApiUnchanged: true; sourceBytesAndMetadataUnchanged: true;
  targetFilesMatchSource: true; targetIndependentInodes: true; targetNlinkOne: true;
  workerStarted: false; initializerRun: false; productionChanged: false; entitlementsReady: false;
};
function need(value: unknown, message: string): asserts value {
  if (!value) throw new Error(`OVH statistics qualification: ${message}`);
}
/** Exact raw-byte digest used for operator evidence (distinct from normalized document hashes). */
export const ovhEvidenceSha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
/** Parse one bounded, canonical proof with no duplicate keys or alternate number encodings. */
export function parseOvhProof(bytes: Uint8Array, pin: string): Record<string, unknown> {
  need(bytes.byteLength > 0 && bytes.byteLength <= 16 * 1024 * 1024 && /^[a-f0-9]{64}$/.test(pin) &&
    ovhEvidenceSha256(bytes) === pin, 'evidence pin/bound differs');
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  need(value && typeof value === 'object' && !Array.isArray(value) &&
    Buffer.from(JSON.stringify(value)).equals(Buffer.from(bytes)), 'proof must be a canonical object');
  return value as Record<string, unknown>;
}
/** Expected claims for a real, source-locked ordinary copy; callers must obtain them from the executor. */
export function expectedOvhStatsCopyReceipt(): OvhStatsCopyReceipt {
  return { schema: 'sora-nexus-ovh-stats-copy-v1', sourceDatabasePath: OVH_STATS_SOURCE, databasePath: OVH_STATS_DATABASE,
    databaseFilesSha256: PI_STATS_PINS.databaseFiles, files: 499, logicalBytes: 18_786_660_488,
    copyMechanism: 'ordinary-exclusive-copy', sourceAccessMode: 'active-readonly-api-plus-parent-posix-lock',
    sourceLockHeldDuringCopy: true, sourceReadOnlyApiUnchanged: true, sourceBytesAndMetadataUnchanged: true,
    targetFilesMatchSource: true, targetIndependentInodes: true, targetNlinkOne: true,
    workerStarted: false, initializerRun: false, productionChanged: false, entitlementsReady: false };
}
/** Binds actual copy/scan bytes without claiming that original native validation was rerun on the clone. */
export function ovhStatsQualificationDocument(sourceCopy: Uint8Array, normalizedBefore: Uint8Array) {
  return { schema: 'sora-nexus-ovh-stats-qualification-v1', sourceDatabasePath: OVH_STATS_SOURCE,
    databasePath: OVH_STATS_DATABASE, sourceCopySha256: ovhEvidenceSha256(sourceCopy),
    normalizedBeforeSha256: ovhEvidenceSha256(normalizedBefore), databaseFilesSha256: PI_STATS_PINS.databaseFiles,
    nativeAuditSha256: PI_STATS_PINS.nativeAudit, normalizedDocumentsSha256: PI_STATS_PINS.normalizedDocuments,
    volumeRepairMarkerSha256: PI_STATS_PINS.volumeRepair,
    nativeValidationMode: 'inherited-exact-source-bytes', exhaustiveNativeExecutedOnClone: false,
    normalizedScanExecutedOnClone: true, entitlementsReady: false, workerStarted: false, productionChanged: false };
}
/** Validate the new host's proof chain without relabeling the separately pinned original native audit. */
export function validateOvhStatsQualification(admissionInput: StatsRecoveryAdmission, bytes: OvhStatsQualificationBytes) {
  const admission = validateStatsRecoveryAdmission(admissionInput);
  need(admission.databasePath === OVH_STATS_DATABASE && admission.sourceDatabasePath === OVH_STATS_SOURCE,
    'unreviewed source/candidate paths');
  need(admission.qualification.databaseFilesSha256 === PI_STATS_PINS.databaseFiles &&
    admission.qualification.nativeAuditSha256 === PI_STATS_PINS.nativeAudit, 'original source pins differ');
  // Retained original evidence intentionally keeps its original encoding and hash.
  const retained = (raw: Uint8Array, pin: string): Record<string, unknown> => {
    need(raw.byteLength <= 16 * 1024 * 1024 && ovhEvidenceSha256(raw) === pin, 'retained evidence pin differs');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) as Record<string, unknown>;
  };
  const files = retained(bytes.databaseFiles, PI_STATS_PINS.databaseFiles);
  const native = retained(bytes.sourceNative, PI_STATS_PINS.nativeAudit);
  const receipt = parseOvhProof(bytes.executorReceipt, admission.qualification.executorReceiptSha256);
  need(isDeepStrictEqual(receipt, ovhStatsQualificationDocument(bytes.sourceCopy, bytes.normalizedBefore)),
    'qualification scope/provenance differs');
  const copy = parseOvhProof(bytes.sourceCopy, String(receipt.sourceCopySha256));
  need(isDeepStrictEqual(copy, expectedOvhStatsCopyReceipt()), 'copy scope/proof differs');
  const before = parseOvhProof(bytes.normalizedBefore, String(receipt.normalizedBeforeSha256));
  need(Object.keys(before).sort().join(',') === 'database,exhaustiveNativeExecutedOnClone,normalizedDocumentsSha256,normalizedScanExecutedOnClone,phase,readOnly,schema,seedRows,sourceCollections,sourceDocuments,volumeRepairMarker,volumeRepairMarkerSha256',
    'unexpected before-scan claims');
  validateOvhNormalizedPrefix(before, native, 'before');
  const checkpoint = { lastIndexedBlock: admission.prefix.block, genesisHash: admission.prefix.genesisHash,
    blockHash: admission.prefix.hash, blockTimestamp: admission.prefix.timestamp };
  need(isDeepStrictEqual(native.checkpoint, checkpoint), 'retained checkpoint differs');
  return { admission, files, native, receipt, before, checkpoint };
}
/** Require complete, order-bound normalized source equality; an after scan may contain exactly the three seeds. */
export function validateOvhNormalizedPrefix(scan: Record<string, unknown>, native: Record<string, unknown>, phase: 'before' | 'after') {
  need(scan.schema === 'sora-nexus-normalized-prefix-v1' && scan.phase === phase && scan.database === OVH_STATS_DATABASE &&
    scan.readOnly === true && scan.normalizedScanExecutedOnClone === true &&
    scan.exhaustiveNativeExecutedOnClone === (phase === 'after') && scan.sourceDocuments === 27_428_271 &&
    isDeepStrictEqual(scan.sourceCollections, native.collections) &&
    scan.normalizedDocumentsSha256 === PI_STATS_PINS.normalizedDocuments &&
    scan.volumeRepairMarkerSha256 === PI_STATS_PINS.volumeRepair &&
    statsEvidenceDigest(scan.volumeRepairMarker) === PI_STATS_PINS.volumeRepair,
  'actual normalized prefix proof differs');
  const seeds = scan.seedRows as Record<string, unknown>;
  need(seeds && typeof seeds === 'object' && !Array.isArray(seeds) &&
    Object.keys(seeds).sort().join(',') === (phase === 'after' ? [...OVH_STATS_SEEDS].sort().join(',') : ''),
  'unexpected initialized seed set');
}
/** Derive only three seed rows after exact host qualification and existing database identity checks. */
export async function prepareOvhStatsRecoverySeed(repository: Pick<IndexerRepository, 'get'>,
  admission: StatsRecoveryAdmission, bytes: OvhStatsQualificationBytes): Promise<IndexerDocument[]> {
  const proof = validateOvhStatsQualification(admission, bytes);
  for (const id of [...OVH_STATS_SEEDS, 'burnRecoveryIdentity-v1', 'soratopiaRecoveryContinuity-v1', 'soratopiaRecoveryProjection-v1']) {
    need(!(await repository.get('updatesStreams', id)), 'candidate already carries recovery classification');
  }
  await requireStatsVolumeRepair(repository, admission);
  const stateRow = await repository.get('updatesStreams', 'chainState');
  const state = parseStoredSoraChainState(typeof stateRow?.data.data === 'string' ? JSON.parse(stateRow.data.data) : null);
  const identityRow = await repository.get('updatesStreams', 'chainIdentity');
  need(isDeepStrictEqual(state, proof.checkpoint) && stateRow?.blockHeight === admission.prefix.block &&
    stateRow.data.id === 'chainState' && stateRow.data.block === admission.prefix.block &&
    isDeepStrictEqual(identityRow?.data, proof.native.identity), 'candidate checkpoint/identity differs');
  const block = await repository.get('networkSnapshots', `block-${admission.prefix.block}`);
  need(block?.blockHeight === admission.prefix.block && block.timestamp === admission.prefix.timestamp &&
    block.data.id === block.id && block.data.type === 'BLOCK' && block.data.timestamp === admission.prefix.timestamp,
  'candidate canonical BLOCK row missing');
  return buildStatsRecoverySeedRows(admission);
}
