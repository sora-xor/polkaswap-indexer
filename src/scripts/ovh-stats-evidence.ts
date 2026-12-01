/** Fixed root-owned proof files for the one private OVH candidate. */
import { lstat, realpath } from 'node:fs/promises';
import { OVH_STATS_ROOT, OVH_STATS_EVIDENCE, OVH_STATS_SOURCE, OVH_STATS_DATABASE, OVH_STATS_UID, OVH_STATS_GID,
  ovhEvidenceSha256, parseOvhProof, type OvhStatsQualificationBytes } from '../ovh-stats-recovery-admission.js';
import { PI_STATS_PINS } from '../pi-stats-recovery-admission.js';
import { isDeepStrictEqual } from 'node:util';
import { currentOvhParentObservation, ovhStatsParentGuard, type OvhParentBinding } from './ovh-stats-parent.js';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

function need(value: unknown, message: string): asserts value { if (!value) throw new Error(`Stats initializer: ${message}`); }

/** Read a bounded nonsymlink regular evidence file without reopening the pinned buffer. */
export async function readStatsQualificationFile(path: string): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await file.stat();
    need(before.isFile() && before.size <= 16 * 1024 * 1024, 'evidence file bound/type');
    const raw = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < raw.length) {
      const { bytesRead } = await file.read(raw, offset, raw.length - offset, offset);
      need(bytesRead > 0, 'evidence truncated'); offset += bytesRead;
    }
    const after = await file.stat();
    need(before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs, 'evidence changed');
    return raw;
  } finally { await file.close(); }
}

/** Reject another host/user before opening any native database. */
export function requireOvhStatsUser(): void {
  if (process.platform !== 'linux' || process.getuid?.() !== OVH_STATS_UID || process.geteuid?.() !== OVH_STATS_UID ||
    process.getgid?.() !== OVH_STATS_GID || process.getegid?.() !== OVH_STATS_GID) {
    throw new Error('OVH statistics operation requires Linux service UID995/GID987');
  }
}
/** Read an immutable root-owned proof without symlinks or writable parent directories. */
export async function readOvhStatsEvidence(name: string): Promise<Buffer> {
  if (!/^[a-z][a-z0-9-]*\.json$/.test(name)) throw new Error('Invalid OVH evidence name');
  const path = `${OVH_STATS_EVIDENCE}/${name}`;
  for (const p of [OVH_STATS_ROOT, OVH_STATS_EVIDENCE, path]) {
    const s = await lstat(p);
    if (s.uid !== 0 || s.mode & 0o022 || s.isSymbolicLink() || await realpath(p) !== p) {
      throw new Error('OVH evidence ownership/path changed');
    }
  }
  return readStatsQualificationFile(path);
}
/** Fixed operation scope is independently hashed in the root-parent binding for each phase. */
export function ovhStatsOperationRequest(phase: OvhParentBinding['phase'], admissionSha256: string | null = null,
  initializerSha256: string | null = null) {
  return { schema: 'sora-nexus-ovh-stats-operation-v1', phase, sourceDatabasePath: OVH_STATS_SOURCE,
    databasePath: OVH_STATS_DATABASE, serviceUid: OVH_STATS_UID, serviceGid: OVH_STATS_GID,
    databaseFilesSha256: PI_STATS_PINS.databaseFiles, admissionSha256, initializerSha256 };
}
/** The exact phase request must match command arguments as well as the parent proof's byte pin. */
export async function readOvhStatsParent(phase: OvhParentBinding['phase'], parentPin: string,
  admissionSha256: string | null = null, initializerSha256: string | null = null): Promise<() => void> {
  const parentRaw = await readOvhStatsEvidence(`${phase}-parent.json`), parent = parseOvhProof(parentRaw, parentPin);
  const requestRaw = await readOvhStatsEvidence(`${phase}-request.json`);
  const request = parseOvhProof(requestRaw, String(parent.operationRequestSha256));
  if (!isDeepStrictEqual(request, ovhStatsOperationRequest(phase, admissionSha256, initializerSha256))) {
    throw new Error('OVH operation request differs from the actual phase/arguments');
  }
  return ovhStatsParentGuard(parentRaw, ovhEvidenceSha256(parentRaw), phase, currentOvhParentObservation());
}
/** Retained original proof names are explicit; old raw bytes are never rewritten. */
export async function readOvhStatsQualification(): Promise<OvhStatsQualificationBytes> {
  return { databaseFiles: await readOvhStatsEvidence('database-files.json'),
    sourceNative: await readOvhStatsEvidence('source-native.json'), sourceCopy: await readOvhStatsEvidence('source-copy.json'),
    normalizedBefore: await readOvhStatsEvidence('normalized-before.json'),
    executorReceipt: await readOvhStatsEvidence('qualification.json') };
}
