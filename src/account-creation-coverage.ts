import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { activityCheckpoint } from './account-activity-coverage.js';
import { createReadYield } from './graphql/network-flow.js';
import type { IndexerDocument, IndexerRepository } from './repository/types.js';
import { isNonzeroCanonicalSubstrateHash } from './soraIdentity.js';
import { STATS_CURSOR_ID, statsEvidenceDigest, type StatsRecoveryAdmission } from './stats-recovery.js';

/** A finalized, completely decoded Events interval; omitted heights are proven zero only inside these bounds. */
export type AccountCreationPrefix = {
  admission: StatsRecoveryAdmission;
  sha256: string;
  startBlock: number;
  startParentHash: string;
  startParentTimestamp: number;
  throughBlock: number;
  throughHash: string;
  throughTimestamp: number;
  counts: ReadonlyArray<readonly [number, number, number]>;
};
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= 2_147_483_647;
const digest = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = () => new Error('Invalid finalized account-creation evidence');
const proven = Symbol('finalized System.NewAccount coverage');
const MAX_BLOCKS = 500_000;

/** Only the interval projector can authorize GraphQL's creation count. Old participation values are never used. */
export function provenAccountCreations(parent: Record<PropertyKey, unknown>): number | null {
  return parent[proven] === true && count(parent.accountCreations) ? parent.accountCreations : null;
}

/** Validate canonical, digest-bound evidence independently of all personal entitlement and owner-history state. */
export function parseAccountCreationPrefix(bytes: Buffer, pin: string, admission: StatsRecoveryAdmission): AccountCreationPrefix {
  if (!digest(pin) || createHash('sha256').update(bytes).digest('hex') !== pin) throw invalid();
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const raw: unknown = JSON.parse(text);
  if (!record(raw) || JSON.stringify(raw) !== text || raw.schema !== 'pi-account-creation-prefix-v1' ||
      raw.admissionDigest !== statsEvidenceDigest(admission) || !positive(raw.startBlock) || raw.startBlock <= admission.policy.checkpoint.block ||
      !isNonzeroCanonicalSubstrateHash(raw.startParentHash) || !positive(raw.startParentTimestamp) ||
      !positive(raw.throughBlock) || raw.throughBlock < raw.startBlock || !isNonzeroCanonicalSubstrateHash(raw.throughHash) ||
      !positive(raw.throughTimestamp) || raw.throughTimestamp < raw.startParentTimestamp || raw.startParentTimestamp < admission.prefix.timestamp || !digest(raw.sourceSha256) ||
      !Array.isArray(raw.counts) || raw.counts.length > MAX_BLOCKS || raw.throughBlock - raw.startBlock + 1 > MAX_BLOCKS) throw invalid();
  if (Object.keys(raw).sort().join(',') !== ['schema','admissionDigest','startBlock','startParentHash','startParentTimestamp',
    'throughBlock','throughHash','throughTimestamp','sourceSha256','counts'].sort().join(',')) throw invalid();
  const counts: Array<readonly [number, number, number]> = [];
  for (const row of raw.counts) {
    const prior = counts.at(-1);
    if (!Array.isArray(row) || row.length !== 3 || !row.every(positive) || !count(row[2]) ||
        row[0] < raw.startBlock || row[0] > raw.throughBlock || row[1] < raw.startParentTimestamp || row[1] > raw.throughTimestamp ||
        (prior && (row[0] <= prior[0] || row[1] < prior[1]))) throw invalid();
    counts.push([row[0], row[1], row[2]]);
  }
  return { admission, sha256: pin, startBlock: raw.startBlock, startParentHash: raw.startParentHash,
    startParentTimestamp: raw.startParentTimestamp, throughBlock: raw.throughBlock, throughHash: raw.throughHash,
    throughTimestamp: raw.throughTimestamp, counts };
}

/** Startup fails closed for partial configuration, modified bytes, symlinked files, or another recovery admission. */
export function loadAccountCreationPrefix(admission: StatsRecoveryAdmission | null | undefined, env: NodeJS.ProcessEnv): AccountCreationPrefix | null {
  const path = env.STATS_ACCOUNT_CREATION_FILE, pin = env.STATS_ACCOUNT_CREATION_SHA256;
  if (path === undefined && pin === undefined) return null;
  if (!admission || !path || !isAbsolute(path) || !digest(pin)) throw invalid();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let bytes: Buffer;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0 || stat.size > 16 * 1024 * 1024) throw invalid();
    bytes = Buffer.alloc(stat.size);
    for (let offset = 0; offset < bytes.length;) {
      const length = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!length) throw invalid();
      offset += length;
    }
  } finally { closeSync(fd); }
  return parseAccountCreationPrefix(bytes, pin, admission);
}

type Position = { height: number; timestamp: number };
function position(row: IndexerDocument): Position | null {
  const height = row.blockHeight, timestamp = row.timestamp;
  return positive(height) && positive(timestamp) && row.id === `block-${height}` && row.data.type === 'BLOCK' &&
    row.data.timestamp === timestamp ? { height, timestamp } : null;
}

/** Schema-tagged counts are written only with the same finalized BLOCK transaction as the canonical cursor. */
export function accountCreationMarker(blockHash: string, parentHash: string, creations: number, admissionDigest: string): Record<string, unknown> {
  if (!isNonzeroCanonicalSubstrateHash(blockHash) || !isNonzeroCanonicalSubstrateHash(parentHash) || !count(creations) || !digest(admissionDigest)) throw invalid();
  return { version: 1, blockHash, parentHash, count: creations, admissionDigest };
}
function marker(row: IndexerDocument, admissionDigest: string): { count: number; hash: string; parent: string } | null {
  const value = row.data.accountCreationEvents;
  if (!record(value) || value.version !== 1 || value.admissionDigest !== admissionDigest || !count(value.count) ||
      !isNonzeroCanonicalSubstrateHash(value.blockHash) || !isNonzeroCanonicalSubstrateHash(value.parentHash)) return null;
  return { count: value.count, hash: value.blockHash, parent: value.parentHash };
}

/** Read only coverage atomically advanced with the canonical cursor and per-block event marker. */
function coveredCursor(row: IndexerDocument, prefix: AccountCreationPrefix,
  admissionDigest = statsEvidenceDigest(prefix.admission)): boolean {
  const value = row.data.accountCreationCoverage;
  return record(value) && value.version === 1 && value.admissionDigest === admissionDigest &&
    value.prefixSha256 === prefix.sha256 && value.startBlock === prefix.startBlock &&
    value.startParentHash === prefix.startParentHash && value.startParentTimestamp === prefix.startParentTimestamp &&
    value.throughBlock === row.data.block && value.throughHash === row.data.hash && value.throughTimestamp === row.data.blockTimestamp;
}

/** Seed only from the admitted prefix, then advance without gaps in the existing BLOCK/cursor atomic transaction. */
export function observeAccountCreationCoverage(previous: IndexerDocument | null, next: IndexerDocument,
  prefix: AccountCreationPrefix | null): void {
  if (!prefix || !previous) return;
  const before = activityCheckpoint(previous, prefix.admission), after = activityCheckpoint(next, prefix.admission);
  if (after.lastIndexedBlock !== before.lastIndexedBlock + 1 || next.data.parentHash !== before.blockHash ||
      after.blockTimestamp < before.blockTimestamp || after.lastIndexedBlock < prefix.startBlock ||
      (before.lastIndexedBlock === prefix.startBlock - 1 &&
        (before.blockHash !== prefix.startParentHash || before.blockTimestamp !== prefix.startParentTimestamp)) ||
      (after.lastIndexedBlock === prefix.throughBlock &&
        (after.blockHash !== prefix.throughHash || after.blockTimestamp !== prefix.throughTimestamp))) return;
  if (!coveredCursor(previous, prefix) && (before.lastIndexedBlock > prefix.throughBlock ||
      (before.lastIndexedBlock === prefix.throughBlock &&
        (before.blockHash !== prefix.throughHash || before.blockTimestamp !== prefix.throughTimestamp)))) return;
  next.data.accountCreationCoverage = { version: 1, admissionDigest: statsEvidenceDigest(prefix.admission), prefixSha256: prefix.sha256,
    startBlock: prefix.startBlock, startParentHash: prefix.startParentHash, startParentTimestamp: prefix.startParentTimestamp,
    throughBlock: after.lastIndexedBlock, throughHash: after.blockHash, throughTimestamp: after.blockTimestamp };
}

type CountRow = readonly [number, number, number, number];
type CountRange = { from: number; through: number; hash: string | null; timestamp: number; rows: CountRow[] };
type RangeCache = {
  key: string;
  height: number;
  hash: string;
  timestamp: number;
  entries: Map<number, CountRange>;
  pending: WeakMap<IndexerRepository, Map<number, Promise<CountRange | null>>>;
};
const rangeCaches = new WeakMap<object, RangeCache>();
const prefixLedgers = new WeakMap<AccountCreationPrefix, { rows: CountRow[]; byHeight: Map<number, readonly [number, number, number]> }>();
const MAX_CACHED_RANGES = 512;
const MAX_CACHED_COUNTS = 100_000;

/** Count monotonic time/height intervals from a sparse cumulative ledger without rescanning events. */
function countRange(rows: readonly CountRow[], from: number, to: number, start: number, end: number): number {
  const first = (predicate: (row: CountRow) => boolean) => {
    let lo = 0, hi = rows.length;
    while (lo < hi) { const mid = Math.floor((lo + hi) / 2); if (predicate(rows[mid]!)) hi = mid; else lo = mid + 1; }
    return lo;
  };
  const lo = Math.max(first(row => row[0] >= from), first(row => row[1] >= start));
  const hi = Math.min(first(row => row[0] > to), first(row => row[1] >= end));
  return hi <= lo ? 0 : rows[hi - 1]![3] - (rows[lo - 1]?.[3] ?? 0);
}

/** Sum an entirely covered canonical interval; absence of an event marker is unknown, never zero. */
export async function projectAccountCreations(repository: IndexerRepository, prefix: AccountCreationPrefix | null,
  documents: IndexerDocument[], cacheIdentity: object = repository): Promise<IndexerDocument[]> {
  if (!prefix || !documents.length) return documents;
  const cursorRow = await repository.get('updatesStreams', STATS_CURSOR_ID);
  const cursor = activityCheckpoint(cursorRow, prefix.admission);
  const admissionDigest = statsEvidenceDigest(prefix.admission);
  const tailCovered = cursorRow !== null && coveredCursor(cursorRow, prefix, admissionDigest);
  if (cursor.lastIndexedBlock < prefix.throughBlock || cursor.blockTimestamp < prefix.throughTimestamp ||
      (cursor.lastIndexedBlock === prefix.throughBlock && cursor.blockHash !== prefix.throughHash)) return documents;
  let prefixLedger = prefixLedgers.get(prefix);
  if (!prefixLedger) {
    let cumulative = 0;
    const rows: CountRow[] = prefix.counts.map(row => { cumulative += row[2]; return [row[0],row[1],row[2],cumulative]; });
    prefixLedger = { rows, byHeight: new Map(prefix.counts.map(row => [row[0],row])) };
    prefixLedgers.set(prefix,prefixLedger);
  }
  const seed = prefixLedger.byHeight;
  let rowsRead = 0;
  const yieldIfBusy = createReadYield();
  const key = prefix.sha256 + ':' + admissionDigest;
  // Only validated sparse counts cross request boundaries. All reads, including
  // extension reads, must still use the calling operation's budgeted repository.
  let cache = rangeCaches.get(cacheIdentity);
  if (!tailCovered || !cache || key !== cache.key || cache.height !== cursor.lastIndexedBlock ||
      cache.hash !== cursor.blockHash || cache.timestamp !== cursor.blockTimestamp) {
    const entries = tailCovered && cache && key === cache.key && cursor.lastIndexedBlock === cache.height + 1 &&
      cursorRow?.data.parentHash === cache.hash && cursor.blockTimestamp >= cache.timestamp
      ? new Map(cache.entries) : new Map<number, CountRange>();
    cache = { key, height: cursor.lastIndexedBlock, hash: cursor.blockHash, timestamp: cursor.blockTimestamp,
      entries, pending: new WeakMap() };
    rangeCaches.set(cacheIdentity, cache);
  }
  // A failed or exhausted operation must not reject another request's reads.
  const pending = cache.pending.get(repository) ?? new Map<number, Promise<CountRange | null>>();
  cache.pending.set(repository, pending);
  const endpoint = async (direction: 'ASC' | 'DESC', boundary: Record<string, unknown>, cap: number): Promise<IndexerDocument | null> => {
    if (!repository.query) return null;
    const result = await repository.query('networkSnapshots', { first: 1, orderBy: [`TIMESTAMP_${direction}`],
      filter: { type: { equalTo: 'BLOCK' }, timestamp: boundary, blockHeight: { lessThanOrEqualTo: cap } },
      includeTotalCount: false, maxBytes: 64 * 1024 });
    return result.items[0] ?? null;
  };
  const tailRange = async (from: number, to: number): Promise<CountRange | null> => {
    if (!tailCovered || !repository.query) return null;
    while (pending.has(from)) await pending.get(from);
    const current = cache.entries.get(from);
    if (current && current.through >= to) return current;
    const expectedStart = current ? current.through + 1 : from;
    if (rowsRead + to - expectedStart + 1 > MAX_BLOCKS) return null;
    rowsRead += to - expectedStart + 1;
    const load = async (): Promise<CountRange | null> => {
      let expected = expectedStart;
      let previousHash = current?.hash ?? (from === prefix.throughBlock + 1 ? prefix.throughHash : null);
      let previousTime = current?.timestamp ?? (from === prefix.throughBlock + 1 ? prefix.throughTimestamp : 0);
      let cumulative = current?.rows.at(-1)?.[3] ?? 0;
      const added: CountRow[] = [];
      while (expected <= to) {
        await yieldIfBusy();
        const result = await repository.query!('networkSnapshots', { first: Math.min(1000, to - expected + 1), orderBy: ['BLOCK_HEIGHT_ASC'],
          filter: { type: { equalTo: 'BLOCK' }, blockHeight: { greaterThanOrEqualTo: expected, lessThanOrEqualTo: to } },
          includeTotalCount: false, maxBytes: 4 * 1024 * 1024 });
        if (!result.items.length) return null;
        for (const row of result.items) {
          const p = position(row), m = marker(row, admissionDigest);
          if (!p || !m || p.height !== expected || p.height > to || p.timestamp < previousTime ||
              (previousHash && m.parent !== previousHash) ||
              (p.height === cursor.lastIndexedBlock && (m.hash !== cursor.blockHash || p.timestamp !== cursor.blockTimestamp))) return null;
          previousHash = m.hash; previousTime = p.timestamp; expected += 1;
          if (m.count) { cumulative += m.count; if (!Number.isSafeInteger(cumulative)) return null;
            added.push([p.height, p.timestamp, m.count, cumulative]); }
        }
      }
      const value = { from, through: to, hash: previousHash, timestamp: previousTime, rows: [...(current?.rows ?? []), ...added] };
      return value;
    };
    const loading = load();
    pending.set(from, loading);
    try {
      const value = await loading;
      if (!value || (cache.entries.get(from)?.through ?? 0) >= value.through) return value;
      cache.entries.delete(from); cache.entries.set(from, value);
      let retained = [...cache.entries.values()].reduce((n, e) => n + e.rows.length, 0);
      while (cache.entries.size > MAX_CACHED_RANGES || retained > MAX_CACHED_COUNTS) {
        const first = cache.entries.keys().next().value!;
        retained -= cache.entries.get(first)!.rows.length; cache.entries.delete(first);
      }
      return value;
    } finally { pending.delete(from); }
  };
  const sum = async (from: number, to: number, start: number, end: number): Promise<number | null> => {
    if (from > to) return 0;
    if (from < prefix.startBlock || to > cursor.lastIndexedBlock) return null;
    let total = countRange(prefixLedger.rows, from, to, start, end);
    const liveFrom = Math.max(from, prefix.throughBlock + 1);
    if (liveFrom <= to) {
      const range = await tailRange(liveFrom, to);
      if (!range) return null;
      total += countRange(range.rows, liveFrom, to, start, end);
    }
    return count(total) ? total : null;
  };
  const result: IndexerDocument[] = [];
  for (const row of documents) {
    await yieldIfBusy();
    let value: number | null = null;
    const block = position(row);
    if (block && block.height >= prefix.startBlock && block.height <= cursor.lastIndexedBlock) {
      if (block.height <= prefix.throughBlock && block.timestamp >= prefix.startParentTimestamp && block.timestamp <= prefix.throughTimestamp) {
        const entry = seed.get(block.height);
        value = !entry || entry[1] === block.timestamp ? entry?.[2] ?? 0 : null;
      } else value = await sum(block.height, block.height, block.timestamp, block.timestamp + 1);
    } else {
      const { flowAggregation, flowBucketStart: start, flowBucketEnd: end, flowThroughBlock: cap } = row.data;
      if (flowAggregation === 'CALENDAR' && positive(start) && positive(end) && positive(cap) &&
          start > prefix.startParentTimestamp && end >= start && end <= cursor.blockTimestamp + 1 && cap <= cursor.lastIndexedBlock) {
        if (start === end) value = 0;
        else {
          const beforeRow = await endpoint('DESC', { lessThan: start }, cap);
          // The first block outside a closed bucket proves its quiet tail; it is not counted.
          const afterRow = await endpoint('ASC', { greaterThanOrEqualTo: end }, cursor.lastIndexedBlock);
          const before = beforeRow ? position(beforeRow) : null, after = afterRow ? position(afterRow) : null;
          const from = before ? before.height + 1 : prefix.startBlock;
          const to = after ? after.height - 1 : cap;
          // A missing upper boundary is safe only when the captured source reaches that exact second.
          const terminalRow = after ? null : await repository.get('networkSnapshots', `block-${cap}`);
          const terminal = terminalRow ? position(terminalRow) : null;
          const terminalTime = cap === prefix.throughBlock ? prefix.throughTimestamp : terminal?.timestamp;
          if ((before === null || before.timestamp < start) && (after === null || after.timestamp >= end) &&
              (after !== null ? after.height - 1 <= cap : (cap === cursor.lastIndexedBlock && terminalTime !== undefined && terminalTime >= end - 1))) value = await sum(from, to, start, end);
        }
      }
    }
    result.push(value === null ? row : { ...row, data: { ...row.data, accountCreations: value, [proven]: true } });
  }
  return result;
}
