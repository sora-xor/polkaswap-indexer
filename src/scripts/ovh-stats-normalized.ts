/** Bounded streaming proof of all retained original rows; only three new seed rows may be excluded. */
import { createHash } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { OVH_STATS_SEEDS } from '../ovh-stats-recovery-admission.js';
import { STATS_VOLUME_REPAIR_SHA256, statsEvidenceDigest } from '../stats-recovery.js';
import { INDEXER_COLLECTIONS, type IndexerDocument } from '../repository/types.js';

function need(value: unknown, message: string): asserts value {
  if (!value) throw new Error(`OVH normalized scan: ${message}`);
}
/** Same recursive, key-sorted JSON encoding as statsEvidenceDigest; amounts retain string precision. */
export function canonicalOvhDocument(value: unknown): string {
  const ordered = (v: unknown): unknown => Array.isArray(v) ? v.map(ordered) : v !== null && typeof v === 'object'
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, entry]) => [key, ordered(entry)])) : v;
  return JSON.stringify(ordered(value));
}
/** Length-framed digest over exact collection/id order, with no user rows retained except the public repair marker. */
export function ovhNormalizedAccumulator(phase: 'before' | 'after') {
  need(phase === 'before' || phase === 'after', 'invalid phase');
  const hash = createHash('sha256'), collections: Record<string, number> = {}, seeds: Record<string, IndexerDocument> = {};
  let count = 0, previous: [string, string] | null = null, marker: IndexerDocument | null = null;
  return {
    add(row: IndexerDocument | null) {
      need(row && INDEXER_COLLECTIONS.includes(row.collection) && /^[\x21-\x7e]+$/.test(row.id), 'invalid row');
      const key: [string, string] = [row.collection, row.id];
      need(previous === null || previous[0] < key[0] || previous[0] === key[0] && previous[1] < key[1], 'unordered/duplicate row');
      previous = key;
      if (row.collection === 'updatesStreams' && OVH_STATS_SEEDS.has(row.id)) {
        need(phase === 'after' && !seeds[row.id], 'seed existed before initialization'); seeds[row.id] = row; return;
      }
      if (row.collection === 'updatesStreams' && row.id === 'networkVolumeRepair-v2') {
        need(statsEvidenceDigest(row) === STATS_VOLUME_REPAIR_SHA256, 'repair marker differs'); marker = row;
      }
      const bytes = Buffer.from(canonicalOvhDocument(row)), length = Buffer.alloc(8);
      length.writeBigUInt64BE(BigInt(bytes.length)); hash.update(length); hash.update(bytes);
      count++; collections[row.collection] = (collections[row.collection] ?? 0) + 1;
    },
    finish() {
      need(marker && Object.keys(seeds).length === (phase === 'before' ? 0 : 3), 'missing marker or exact three seeds');
      return { schema: 'sora-nexus-normalized-prefix-v1', phase, sourceDocuments: count, sourceCollections: collections,
        normalizedDocumentsSha256: hash.digest('hex'), volumeRepairMarker: marker,
        volumeRepairMarkerSha256: statsEvidenceDigest(marker), seedRows: seeds };
    },
  };
}
/** Yield at most every 1,024 rows so signals, parent loss and disk limits can stop a complete scan promptly. */
export async function scanOvhNormalizedRows<T>(rows: Iterable<T>, decode: (row: T) => IndexerDocument | null,
  accumulator: ReturnType<typeof ovhNormalizedAccumulator>, check: () => void, yieldTurn: () => Promise<unknown> = setImmediate) {
  let count = 0;
  check();
  for (const row of rows) {
    if (count % 1024 === 0) { await yieldTurn(); check(); }
    accumulator.add(decode(row)); count++;
  }
  check();
  return count;
}
