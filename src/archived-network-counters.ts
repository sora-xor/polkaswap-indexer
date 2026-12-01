import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { statsEvidenceDigest, type StatsRecoveryAdmission } from './stats-recovery.js';
import { isNonzeroCanonicalSubstrateHash } from './soraIdentity.js';

const DAY = 86_400;
const MAX_COUNT = 0x7fff_ffff;
const digest = (x: unknown): x is string => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);
const uint = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 0 && x <= MAX_COUNT;
const obj = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);
const invalid = (): Error => new Error('Invalid verified network counter days');
type Counts = [number, number, number];
type Day = { start: number; times: number[]; cumulative: Counts[] };
type Archive = { admissionDigest: string; sha256: string; days: Day[] };
const names = ['transactions', 'bridgeIncomingTransactions', 'bridgeOutgoingTransactions'];

/** Open a bounded, content-pinned file only for the configured recovery admission. No network or database writes. */
export function loadArchivedNetworkCounters(admission: StatsRecoveryAdmission | null | undefined, env: NodeJS.ProcessEnv): Archive | null {
  const path = env.STATS_ARCHIVED_COUNTER_FILE, pin = env.STATS_ARCHIVED_COUNTER_SHA256;
  if (path === undefined && pin === undefined) return null;
  if (!admission || !path || !isAbsolute(path) || !digest(pin)) throw invalid();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let bytes: Buffer;
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size < 1 || st.size > 16 * 1024 * 1024) throw invalid();
    bytes = Buffer.alloc(st.size);
    for (let offset = 0; offset < bytes.length;) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!n) throw invalid();
      offset += n;
    }
  } finally { closeSync(fd); }
  if (createHash('sha256').update(bytes).digest('hex') !== pin) throw invalid();
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const raw: unknown = JSON.parse(text), admissionDigest = statsEvidenceDigest(admission);
  if (!obj(raw) || JSON.stringify(raw) !== text || raw.schema !== 'pi-qualified-utc-counter-days-v1' ||
      raw.admissionDigest !== admissionDigest || JSON.stringify(raw.fields) !== JSON.stringify(names) ||
      !Array.isArray(raw.days) || raw.days.length < 1 || raw.days.length > 366) throw invalid();
  const days: Day[] = [];
  let previousBlock = 0, lastHash: unknown, afterHash: unknown;
  for (const r of raw.days) {
    if (!obj(r) || !uint(r.start) || r.start % DAY !== 0 || r.end !== r.start + DAY ||
        r.end > admission.prefix.timestamp || r.day !== new Date(r.start * 1000).toISOString().slice(0, 10) ||
        (days.length && r.start <= days[days.length - 1]!.start) ||
        !uint(r.firstBlock) || !uint(r.lastBlock) || r.firstBlock <= previousBlock || r.lastBlock < r.firstBlock ||
        r.lastBlock >= admission.prefix.block || ![r.beforeHash, r.firstHash, r.lastHash, r.afterHash].every(isNonzeroCanonicalSubstrateHash) ||
        ![r.daySha256, r.coldDecisionsSha256, r.sourceArchiveSha256].every(digest) || !Array.isArray(r.sparse)) throw invalid();
    if (days.length && days[days.length - 1]!.start + DAY === r.start &&
        (previousBlock + 1 !== r.firstBlock || lastHash !== r.beforeHash || afterHash !== r.firstHash)) throw invalid();
    if (r.firstBlock === r.lastBlock && r.firstHash !== r.lastHash) throw invalid();
    const times: number[] = [], cumulative: Counts[] = [[0, 0, 0]];
    let prevTime = r.start, prevHeight = r.firstBlock - 1;
    for (const row of r.sparse) {
      if (!Array.isArray(row) || row.length !== 5 || !row.every(uint)) throw invalid();
      const [height, timestamp, tx, incoming, outgoing] = row as [number, number, number, number, number];
      if (height <= prevHeight || height > r.lastBlock || timestamp < prevTime || timestamp >= r.end || !(tx || incoming || outgoing)) throw invalid();
      const last = cumulative[cumulative.length - 1]!, totals: Counts = [last[0] + tx, last[1] + incoming, last[2] + outgoing];
      if (!totals.every(uint)) throw invalid();
      times.push(timestamp); cumulative.push(totals); prevTime = timestamp; prevHeight = height;
    }
    days.push({ start: r.start, times, cumulative }); previousBlock = r.lastBlock; lastHash = r.lastHash; afterHash = r.afterHash;
  }
  return { admissionDigest, sha256: pin, days };
}

/** Find the first block at or after this whole second, including blocks that share a timestamp. */
function lowerBound(times: number[], time: number): number {
  let lo = 0, hi = times.length;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (times[mid]! < time) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/** Return only certified portions of UTC days in [start,end). Missing days never contribute a synthetic zero. */
export function archivedNetworkCounterSlices(archive: Archive, start: number, end: number) {
  if (!uint(start) || !uint(end) || end <= start || end - start > 366 * DAY) throw new RangeError('Invalid archived network counter interval');
  return archive.days.filter(day => day.start < end && day.start + DAY > start).map(day => {
    const from = Math.max(start, day.start), to = Math.min(end, day.start + DAY);
    const a = day.cumulative[lowerBound(day.times, from)]!, b = day.cumulative[lowerBound(day.times, to)]!;
    return { start: from, end: to, transactions: b[0] - a[0], bridgeIncomingTransactions: b[1] - a[1], bridgeOutgoingTransactions: b[2] - a[2] };
  });
}
