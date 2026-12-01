import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

import { statsEvidenceDigest, type StatsRecoveryAdmission } from './stats-recovery.js';

const sha256 = /^[a-f0-9]{64}$/;

/** Root-pinned transfer evidence for the exact originally admitted logical database. */
export interface KasumiTransferReceipt {
  schema: 'pi-kasumi-verified-transfer-v1';
  sourcePath: string;
  destinationPath: string;
  databaseId: string;
  admissionDigest: string;
  rows: number;
  sourceDigest: string;
  destinationDigest: string;
}

/** Read a bounded file through one descriptor, rejecting links and incomplete reads. */
function readPrivateFile(path: string, maximum: number): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0 || stat.size > maximum) throw new Error('Invalid Kasumi evidence file size');
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const size = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!size) throw new Error('Truncated Kasumi evidence file');
      offset += size;
    }
    return bytes;
  } finally { closeSync(fd); }
}

/** Bind a separately verified byte-for-byte copy to the original admission and durable Kasumi incarnation. */
export function loadKasumiTransfer(path: string | undefined, pin: string | undefined, destination: string, admission: StatsRecoveryAdmission): KasumiTransferReceipt {
  if (!path || !isAbsolute(path) || !pin || !sha256.test(pin)) throw new Error('Kasumi requires a pinned physical transfer receipt');
  const bytes = readPrivateFile(path, 16_384);
  if (createHash('sha256').update(bytes).digest('hex') !== pin) throw new Error('Kasumi transfer receipt pin differs');
  const receipt = JSON.parse(bytes.toString('utf8')) as KasumiTransferReceipt;
  const canonicalDestination = realpathSync(destination);
  if (!receipt || receipt.schema !== 'pi-kasumi-verified-transfer-v1' ||
      receipt.sourcePath !== admission.databasePath || receipt.destinationPath !== canonicalDestination ||
      destination !== canonicalDestination || [admission.databasePath, admission.sourceDatabasePath].includes(destination) ||
      receipt.admissionDigest !== statsEvidenceDigest(admission) ||
      !Number.isSafeInteger(receipt.rows) || receipt.rows < 1 ||
      typeof receipt.sourceDigest !== 'string' || !sha256.test(receipt.sourceDigest) || receipt.sourceDigest !== receipt.destinationDigest ||
      typeof receipt.databaseId !== 'string' || !/^[a-f0-9]{32}$/.test(receipt.databaseId)) {
    throw new Error('Kasumi transfer does not match the admitted database');
  }
  // Check the stable UUID, not a changing generation or manifest hash. LiveDb validates the full manifest and WAL.
  const manifest = readPrivateFile(join(destination, 'MANIFEST'), 8192);
  if (manifest.subarray(0, 8).toString('ascii') !== 'KSLIVE03' || manifest.subarray(24, 40).toString('hex') !== receipt.databaseId)
    throw new Error('Kasumi transfer database identity differs');
  return receipt;
}
