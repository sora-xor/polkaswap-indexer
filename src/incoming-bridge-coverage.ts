import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { IndexerDocument } from './repository/types.js';
import { isNonzeroCanonicalSubstrateHash } from './soraIdentity.js';
import { statsEvidenceDigest, type StatsRecoveryAdmission } from './stats-recovery.js';

const PREDICATE = 'b8b71dc36ba8480ce9b2d6d142f0158195480d63368c471c1e481f52fbf4d8ee';
const SHA = /^[a-f0-9]{64}$/;
type Point = { height: number; hash: string; timestampMs: number };
type Movement = [height: number, index: number, timestampMs: number];
type Segment = { before: Point; first: Point; last: Point; after: Point; movements: Movement[] };
export type IncomingBridgeCoverage = { liveAfter: number; liveAfterSecond: number; segments: Segment[] };
const integer = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = (): Error => new Error('Invalid incoming bridge coverage');
const windows: Record<string, number> = { DEFAULT: 300, HOUR: 3_600, DAY: 86_400, MONTH: 2_592_000 };

function point(value: unknown): Point {
  if (!object(value) || !integer(value.height) || !isNonzeroCanonicalSubstrateHash(value.hash) ||
      !integer(value.timestampMs) || !value.timestampMs) throw invalid();
  return { height: value.height, hash: value.hash, timestampMs: value.timestampMs };
}

/** Read one ordered, independently qualified block interval and its sparse movement list. */
function segment(value: unknown): Segment {
  if (!object(value) || !Array.isArray(value.movements)) throw invalid();
  const before = point(value.before), first = point(value.first), last = point(value.last), after = point(value.after);
  if (before.height + 1 !== first.height || first.height > last.height || last.height + 1 !== after.height ||
      before.timestampMs > first.timestampMs || first.timestampMs > last.timestampMs ||
      last.timestampMs > after.timestampMs || (first.height === last.height &&
      (first.hash !== last.hash || first.timestampMs !== last.timestampMs))) throw invalid();
  const movements: Movement[] = [];
  for (const row of value.movements) {
    if (!Array.isArray(row) || row.length !== 3 || !row.every(integer)) throw invalid();
    const [height, index, timestamp] = row;
    const prev = movements.at(-1);
    if (height < first.height || height > last.height || timestamp < first.timestampMs || timestamp > last.timestampMs ||
        (height === first.height && timestamp !== first.timestampMs) || (height === last.height && timestamp !== last.timestampMs) ||
        (prev && (height < prev[0] || timestamp < prev[2] ||
          (height === prev[0] && (index <= prev[1] || timestamp !== prev[2]))))) throw invalid();
    movements.push([height, index, timestamp]);
  }
  return { before, first, last, after, movements };
}

/** Load the immutable history bound to the current recovery admission. The live writer independently counts post-prefix movements. */
export function loadIncomingBridgeCoverage(admission: StatsRecoveryAdmission | null | undefined,
  env: NodeJS.ProcessEnv): IncomingBridgeCoverage | null {
  const path = env.STATS_INCOMING_BRIDGE_FILE, pin = env.STATS_INCOMING_BRIDGE_SHA256;
  if (!admission) {
    if (path !== undefined || pin !== undefined) throw invalid();
    return null;
  }
  const coverage: IncomingBridgeCoverage = { liveAfter: admission.prefix.block, liveAfterSecond: admission.prefix.timestamp, segments: [] };
  if (path === undefined && pin === undefined) return coverage;
  if (!path || !isAbsolute(path) || !pin || !SHA.test(pin)) throw invalid();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let bytes: Buffer;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < 2 || stat.size > (16 << 20)) throw invalid();
    bytes = Buffer.alloc(stat.size);
    for (let offset = 0; offset < bytes.length;) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!n) throw invalid();
      offset += n;
    }
  } finally { closeSync(fd); }
  if (createHash('sha256').update(bytes).digest('hex') !== pin) throw invalid();
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const raw: unknown = JSON.parse(text);
  if (!object(raw) || JSON.stringify(raw) !== text || raw.schema !== 'pi-verified-incoming-bridge-v1' ||
      raw.predicateSha256 !== PREDICATE || raw.admissionDigest !== statsEvidenceDigest(admission) ||
      raw.genesisHash !== admission.policy.genesisHash || raw.policyHash !== admission.policy.policyHash ||
      typeof raw.sourceSha256 !== 'string' || !SHA.test(raw.sourceSha256) || !Array.isArray(raw.segments) ||
      !raw.segments.length || raw.segments.length > 4096) throw invalid();
  for (const row of raw.segments) {
    const next = segment(row), prev = coverage.segments.at(-1);
    // An archived extension past the recovery boundary must be connected
    // to the precise prefix already admitted for the live Stats writer.
    if (next.last.height > admission.prefix.block) {
      if (next.before.height === admission.prefix.block) {
        if (next.before.hash !== admission.prefix.hash ||
            Math.floor(next.before.timestampMs / 1000) !== admission.prefix.timestamp) throw invalid();
      } else if (next.before.height < admission.prefix.block || !prev ||
          prev.last.height !== next.before.height || prev.last.height <= admission.prefix.block) throw invalid();
    }
    if (next.last.height === admission.prefix.block && (next.last.hash !== admission.prefix.hash ||
        Math.floor(next.last.timestampMs / 1000) !== admission.prefix.timestamp)) throw invalid();
    if (prev && (next.first.height <= prev.last.height || next.first.timestampMs < prev.last.timestampMs)) throw invalid();
    if (prev && next.first.height === prev.last.height + 1) {
      if (prev.after.hash !== next.first.hash || next.before.hash !== prev.last.hash ||
          prev.after.timestampMs !== next.first.timestampMs || next.before.timestampMs !== prev.last.timestampMs) throw invalid();
      prev.last = next.last; prev.after = next.after;
      for (const movement of next.movements) prev.movements.push(movement);
    } else {
      coverage.segments.push(next);
    }
  }
  return coverage;
}

/** Return the first sparse row satisfying a monotone predicate (or the length). */
function boundary(rows: Movement[], reached: (value: Movement) => boolean): number {
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (reached(rows[mid]!)) hi = mid; else lo = mid + 1;
  }
  return lo;
}

/** Project only incoming transfers. Other fields continue to use their existing sources. */
export function projectIncomingBridgeCount(coverage: IncomingBridgeCoverage, document: IndexerDocument): IndexerDocument {
  const { data } = document;
  const height = Number(document.blockHeight ?? data.blockHeight), timestamp = Number(document.timestamp ?? data.timestamp);
  let value: number | null = null;
  if (integer(height) && integer(timestamp)) {
    if (data.type === 'BLOCK' && document.id === `block-${height}`) {
      if (height > coverage.liveAfter) return document;
      const span = coverage.segments.find(s => height >= s.first.height && height <= s.last.height);
      if (span && timestamp >= Math.floor(span.first.timestampMs / 1000) && timestamp <= Math.floor(span.last.timestampMs / 1000)) {
        const start = boundary(span.movements, m => m[0] >= height);
        const end = boundary(span.movements, m => m[0] > height);
        if ((height !== span.first.height || timestamp === Math.floor(span.first.timestampMs / 1000)) &&
            (height !== span.last.height || timestamp === Math.floor(span.last.timestampMs / 1000)) &&
            (start === end || timestamp === Math.floor(span.movements[start]![2] / 1000))) value = end - start;
      }
    } else if (Object.hasOwn(windows, String(data.type))) {
      const calendar = data.flowAggregation === 'CALENDAR';
      const from = calendar ? data.flowBucketStart : timestamp - windows[String(data.type)]! + 1;
      const to = calendar ? data.flowBucketEnd : timestamp + 1;
      const cap = calendar ? data.flowThroughBlock : height;
      if (integer(from) && integer(to) && integer(cap) && from <= to) {
        if (from === to) value = 0;
        else if (from > coverage.liveAfterSecond && cap > coverage.liveAfter) return document;
        else {
          const span = coverage.segments.find(s => from > Math.floor(s.before.timestampMs / 1000) &&
            to <= Math.floor(s.after.timestampMs / 1000) && cap >= s.before.height);
          if (span) {
            const start = boundary(span.movements, m => Math.floor(m[2] / 1000) >= from);
            const end = boundary(span.movements, m => m[0] > cap || Math.floor(m[2] / 1000) >= to);
            value = Math.max(0, end - start);
          }
        }
      }
    }
  }
  return { ...document, data: { ...data, bridgeIncomingTransactions: value } };
}
