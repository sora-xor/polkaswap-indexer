import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { isNonzeroCanonicalSubstrateHash } from './soraIdentity.js';
import type { IndexerDocument } from './repository/types.js';
import { STATS_CURSOR_ID, statsEvidenceDigest, type StatsRecoveryAdmission } from './stats-recovery.js';

type Span = { first: number; last: number; startTimestamp: number; endTimestamp: number };
export type ActivityCoverage = {
  admissionDigest: string;
  throughBlock: number;
  throughHash: string;
  throughTimestamp: number;
  ranges: Span[];
};
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const count = (value: unknown): boolean => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const digest = (value: unknown): boolean => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const invalid = () => new Error('Invalid retained account activity coverage');

/** Read an immutable account-projection audit for this Stats admission during API startup. */
export function loadActivityCoverage(admission: StatsRecoveryAdmission | null | undefined, env: NodeJS.ProcessEnv): ActivityCoverage | null {
  const path = env.STATS_ACTIVITY_COVERAGE_FILE, pin = env.STATS_ACTIVITY_COVERAGE_SHA256;
  if (path === undefined && pin === undefined) return null;
  if (!admission || !path || !isAbsolute(path) || !digest(pin)) throw invalid();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let bytes: Buffer;
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size < 1 || st.size > 512 * 1024) throw invalid();
    bytes = Buffer.alloc(st.size);
    for (let offset = 0; offset < bytes.length;) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!n) throw invalid();
      offset += n;
    }
  } finally { closeSync(fd); }
  if (createHash('sha256').update(bytes).digest('hex') !== pin) throw invalid();
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const row = JSON.parse(raw);
  if (JSON.stringify(row) !== raw || row?.schema !== 'pi-account-activity-coverage-v1' ||
      row.admissionDigest !== statsEvidenceDigest(admission) || !positive(row.throughBlock) || row.throughBlock < admission.prefix.block ||
      !positive(row.throughTimestamp) || row.throughTimestamp < admission.prefix.timestamp ||
      !isNonzeroCanonicalSubstrateHash(row.throughHash) || !digest(row.blockEvidenceSha256) || !digest(row.accountMarkerSha256) ||
      !digest(row.observedActivitySha256) || !digest(row.derivedActivitySha256) || !positive(row.historyRows) ||
      ![row.accountRows, row.expectedAccountRows, row.mismatchedHeights, row.missingHistoryHeights].every(count) ||
      (row.mismatchedHeights === 0 && (row.accountRows !== row.expectedAccountRows || row.observedActivitySha256 !== row.derivedActivitySha256)) ||
      !Array.isArray(row.ranges) || row.ranges.length > 4096) throw invalid();
  let last = -1, end = -1;
  for (const span of row.ranges) {
    if (!span || !positive(span.first) || !positive(span.last) || !positive(span.startTimestamp) || !positive(span.endTimestamp) ||
        span.first <= last + 1 || span.last < span.first || span.last > row.throughBlock || span.startTimestamp < end ||
        span.endTimestamp < span.startTimestamp || span.endTimestamp > row.throughTimestamp ||
        (span.last === row.throughBlock && span.endTimestamp !== row.throughTimestamp)) throw invalid();
    last = span.last;
    end = span.endTimestamp;
  }
  return row;
}

/** Capture one atomically committed cursor so a concurrent finalization cannot mix two reads. */
export function activityCheckpoint(row: IndexerDocument | null, admission: StatsRecoveryAdmission) {
  const fields = row?.data;
  if (row?.collection !== 'updatesStreams' || row.id !== STATS_CURSOR_ID || row.timestamp !== null || fields?.id !== row.id ||
      fields.admissionDigest !== statsEvidenceDigest(admission) || fields.entitlementsReady !== false ||
      !positive(fields.block) || fields.block !== row.blockHeight || fields.block < admission.prefix.block ||
      !isNonzeroCanonicalSubstrateHash(fields.hash) || !positive(fields.blockTimestamp) || fields.blockTimestamp < admission.prefix.timestamp ||
      (fields.block === admission.prefix.block && (fields.hash !== admission.prefix.hash || fields.blockTimestamp !== admission.prefix.timestamp))) {
    throw new Error('Account activity checkpoint differs from its Stats admission');
  }
  return { lastIndexedBlock: fields.block, blockTimestamp: fields.blockTimestamp, blockHash: fields.hash };
}

/** Count complete interiors only. A missing neighboring block could share its boundary timestamp. */
export function coveredActivityRange(coverage: ActivityCoverage | null, admission: StatsRecoveryAdmission,
  cursor: { lastIndexedBlock: number; blockHash: string; blockTimestamp: number }, from: number, to: number): boolean {
  if (from > to || to > cursor.blockTimestamp) return false;
  if (!coverage) return from > admission.prefix.timestamp;
  if (coverage.admissionDigest !== statsEvidenceDigest(admission) || cursor.lastIndexedBlock < coverage.throughBlock ||
      cursor.blockTimestamp < coverage.throughTimestamp ||
      (cursor.lastIndexedBlock === coverage.throughBlock && cursor.blockHash !== coverage.throughHash)) return false;
  if (from > coverage.throughTimestamp) return true;
  return coverage.ranges.some(span => from > span.startTimestamp &&
    (span.last === coverage.throughBlock || to < span.endTimestamp));
}
