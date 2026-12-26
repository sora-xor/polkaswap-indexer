import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { activityCheckpoint } from './account-activity-coverage.js';
import { createReadYield } from './graphql/network-flow.js';
import { pointAccount } from './points-recovery.js';
import type { IndexerDocument, IndexerRepository, RepositoryQueryArgs } from './repository/types.js';
import { isNonzeroCanonicalSubstrateHash } from './soraIdentity.js';
import { STATS_CURSOR_ID, statsEvidenceDigest, type StatsRecoveryAdmission } from './stats-recovery.js';

type Touch = { height: number; time: number };
type Interval = { start: number; end: number; cap: number; block?: number };
export type EarlierAccountCoverage = {
  admission: StatsRecoveryAdmission;
  first: number;
  beforeTime: number;
  through: Touch;
  throughHash: string;
  known: Set<string>;
  uncertain: Touch[];
};
const positive = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0;
const digest = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const invalid = () => new Error('Invalid earlier account participation evidence');
const proven = Symbol('verified earlier account participation');

/** Only an in-process coverage projection can authorize the recovered field. */
export const hasProvenAccountZero = (parent: Record<PropertyKey, unknown>): boolean => parent[proven] === true && parent.accounts === 0;

/** Load an admission-bound inventory of positively known owners and unresolved first touches at a finalized height. */
export function loadEarlierAccountCoverage(admission: StatsRecoveryAdmission | null | undefined, env: NodeJS.ProcessEnv): EarlierAccountCoverage | null {
  const path = env.STATS_EARLIER_ACCOUNT_FILE, pin = env.STATS_EARLIER_ACCOUNT_SHA256;
  if (path === undefined && pin === undefined) return null;
  if (!admission || !path || !isAbsolute(path) || !digest(pin)) throw invalid();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let bytes: Buffer;
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > 2 * 1024 * 1024) throw invalid();
    bytes = Buffer.alloc(st.size);
    for (let offset = 0; offset < st.size;) {
      const read = readSync(fd, bytes, offset, st.size - offset, offset);
      if (!read) throw invalid();
      offset += read;
    }
  } finally { closeSync(fd); }
  if (sha(bytes) !== pin) throw invalid();
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const raw = JSON.parse(text);
  if (!raw || JSON.stringify(raw) !== text || raw.schema !== 'pi-earlier-account-participation-v1' ||
      raw.admissionDigest !== statsEvidenceDigest(admission) || raw.beforeHash !== admission.policy.checkpoint.hash ||
      raw.firstBlock !== admission.policy.checkpoint.block + 1 || !positive(raw.beforeTimestamp) ||
      raw.beforeTimestamp < admission.prefix.timestamp || !positive(raw.throughBlock) || raw.throughBlock < raw.firstBlock ||
      !isNonzeroCanonicalSubstrateHash(raw.throughHash) || !positive(raw.throughTimestamp) || raw.throughTimestamp < raw.beforeTimestamp ||
      !digest(raw.auditSha256) || !digest(raw.witnessSha256) || !Array.isArray(raw.knownOwnerDigests) || !Array.isArray(raw.uncertain)) throw invalid();
  const known = new Set<string>();
  let previous = '';
  for (const owner of raw.knownOwnerDigests) {
    if (!digest(owner) || owner <= previous) throw invalid();
    known.add(owner); previous = owner;
  }
  const uncertain: Touch[] = [];
  for (const row of raw.uncertain) {
    const prior = uncertain.at(-1);
    if (!Array.isArray(row) || row.length !== 2 || !row.every(positive) || row[0] < raw.firstBlock ||
        row[0] > raw.throughBlock || row[1] < raw.beforeTimestamp || row[1] > raw.throughTimestamp ||
        (prior && (row[0] <= prior.height || row[1] < prior.time))) throw invalid();
    uncertain.push({ height: row[0], time: row[1] });
  }
  return { admission, first: raw.firstBlock, beforeTime: raw.beforeTimestamp, through: { height: raw.throughBlock, time: raw.throughTimestamp },
    throughHash: raw.throughHash, known, uncertain };
}

/** A calendar projection owns half-open seconds, capped by the finalized height captured with that bucket. */
function interval(document: IndexerDocument, coverage: EarlierAccountCoverage, head: Touch): Interval | null {
  const { data, blockHeight, timestamp } = document;
  if (data.type === 'BLOCK' && positive(blockHeight) && document.id === `block-${blockHeight}` && positive(timestamp) &&
      blockHeight >= coverage.first && blockHeight <= head.height && timestamp >= coverage.beforeTime && timestamp <= head.time) {
    return { start: timestamp, end: timestamp + 1, cap: blockHeight, block: blockHeight };
  }
  const { flowBucketStart: start, flowBucketEnd: end, flowThroughBlock: cap } = data;
  if (data.flowAggregation !== 'CALENDAR' || !positive(start) || !positive(end) || !positive(cap) ||
      start <= coverage.beforeTime || start > end || end > head.time + 1 || cap < coverage.first || cap > head.height) return null;
  return { start, end, cap };
}

type Participant = Touch & { address: string };
/** Find possible first touches in the live part of one result page using the time and account participation indexes. */
async function liveUncertainties(repository: IndexerRepository, coverage: EarlierAccountCoverage,
  spans: Interval[]): Promise<Touch[] | null> {
  const live = spans.filter(s => s.cap > coverage.through.height && s.end > coverage.through.time && s.start < s.end);
  if (!live.length) return [];
  if (!repository.query) return null;
  const lower = Math.max(coverage.through.time, Math.min(...live.map(s => s.start)));
  const end = Math.max(...live.map(s => s.end)), cap = Math.max(...live.map(s => s.cap));
  const filter = { timestamp: { greaterThanOrEqualTo: lower, lessThan: end },
    blockHeight: { greaterThan: coverage.through.height, lessThanOrEqualTo: cap } };
  const candidates = new Map<string, Participant>();
  let seek: RepositoryQueryArgs['seek'];
  let scanned = 0;
  const yieldIfBusy = createReadYield();
  while (true) {
    await yieldIfBusy();
    const page = await repository.query('accountTransactions', { first: 256, filter, orderBy: ['TIMESTAMP_ASC'],
      seek, includeTotalCount: false, maxBytes: 1024 * 1024 });
    scanned += page.items.length;
    if (scanned > 25_000) return null;
    for (const row of page.items) {
      const { blockHeight: height, timestamp: time } = row, address = row.data.accountId;
      if (!positive(height) || height <= coverage.through.height || height > cap ||
          !positive(time) || time < lower || time >= end || typeof address !== 'string') throw invalid();
      const owner = pointAccount(address, coverage.admission.policy, height);
      if (!owner || coverage.known.has(sha(owner))) continue;
      const previous = candidates.get(owner);
      if (!previous || height < previous.height) candidates.set(owner, { height, time, address });
    }
    if (candidates.size > 128) return null;
    if (!page.hasNextPage) break;
    const last = page.items.at(-1);
    if (!last || !positive(last.timestamp) || (seek && (last.timestamp < seek.value ||
        (last.timestamp === seek.value && last.id <= seek.id)))) throw invalid();
    seek = { field: 'timestamp', value: last.timestamp, id: last.id, direction: 'asc' };
  }
  const possible: Touch[] = [];
  for (const touch of candidates.values()) {
    await yieldIfBusy();
    const prior = await repository.query('accountTransactions', { first: 1, orderBy: ['TIMESTAMP_ASC'],
      filter: { accountId: { equalTo: touch.address }, blockHeight: { greaterThan: coverage.through.height, lessThan: touch.height },
        timestamp: { greaterThanOrEqualTo: coverage.through.time, lessThanOrEqualTo: touch.time } },
      includeTotalCount: false, maxBytes: 32 * 1024 });
    const row = prior.items[0];
    if (!row) possible.push(touch);
    else if (row.data.accountId !== touch.address || !positive(row.blockHeight) ||
        row.blockHeight <= coverage.through.height || row.blockHeight >= touch.height) throw invalid();
  }
  return possible;
}

/** Only prove zero when every included participation has an earlier witness, preserving unknown and every other statistic. */
export async function projectEarlierAccountCounts(repository: IndexerRepository, coverage: EarlierAccountCoverage,
  documents: IndexerDocument[]): Promise<IndexerDocument[]> {
  if (!documents.length) return documents;
  const cursor = activityCheckpoint(await repository.get('updatesStreams', STATS_CURSOR_ID), coverage.admission);
  if (cursor.lastIndexedBlock < coverage.through.height || cursor.blockTimestamp < coverage.through.time ||
      (cursor.lastIndexedBlock === coverage.through.height && cursor.blockHash !== coverage.throughHash)) return documents;
  const head = { height: cursor.lastIndexedBlock, time: cursor.blockTimestamp };
  const spans = documents.map(d => interval(d, coverage, head));
  const tail = await liveUncertainties(repository, coverage, spans.filter((s): s is Interval => s !== null));
  return documents.map((document, i) => {
    const span = spans[i];
    if (!span || (tail === null && span.cap > coverage.through.height && span.end > coverage.through.time)) return document;
    const inside = (touch: Touch) => touch.height <= span.cap && (span.block === undefined || touch.height === span.block) &&
      touch.time >= span.start && touch.time < span.end;
    if (coverage.uncertain.some(inside) || tail?.some(inside)) return document;
    return { ...document, data: { ...document.data, accounts: 0, accountCountAvailable: true, [proven]: true } };
  });
}
