import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import type { IndexerDocument } from '../src/repository/types.js';
import { OVH_STATS_SEEDS } from '../src/ovh-stats-recovery-admission.js';
import { canonicalOvhDocument, ovhNormalizedAccumulator, scanOvhNormalizedRows } from '../src/scripts/ovh-stats-normalized.js';
const marker = JSON.parse(await readFile(new URL('./fixtures/stats-prefix-volume-repair.json', import.meta.url), 'utf8')) as IndexerDocument;
describe('OVH complete normalized digest', () => {
  it('retains exact amount strings and uses unambiguous length framing', () => {
    const row: IndexerDocument = { collection: 'assets', id: 'a', blockHeight: null, timestamp: null,
      data: { amount: '9007199254740993.000000000000000001', b: 2, a: 1 } };
    const acc = ovhNormalizedAccumulator('before'); acc.add(row); acc.add(marker);
    const expected = createHash('sha256');
    for (const value of [row, marker]) { const bytes = Buffer.from(canonicalOvhDocument(value));
      const size = Buffer.alloc(8); size.writeBigUInt64BE(BigInt(bytes.length)); expected.update(size); expected.update(bytes); }
    expect(acc.finish()).toMatchObject({ sourceDocuments: 2, normalizedDocumentsSha256: expected.digest('hex'),
      sourceCollections: { assets: 1, updatesStreams: 1 }, seedRows: {} });
  });
  it('excludes only the exact three seeds after initialization and requires them all', () => {
    const before = ovhNormalizedAccumulator('before'); before.add(marker);
    const after = ovhNormalizedAccumulator('after');
    for (const id of [...OVH_STATS_SEEDS].sort()) after.add({ collection: 'updatesStreams', id, data: { id } });
    after.add(marker);
    expect(after.finish().normalizedDocumentsSha256).toBe(before.finish().normalizedDocumentsSha256);
    const missing = ovhNormalizedAccumulator('after'); missing.add(marker); expect(() => missing.finish()).toThrow('three seeds');
  });
  it('rejects duplicate/out-of-order keys, changed marker and a preexisting seed', () => {
    const duplicate = ovhNormalizedAccumulator('before'); duplicate.add(marker); expect(() => duplicate.add(marker)).toThrow('duplicate');
    const changed = ovhNormalizedAccumulator('before'); expect(() => changed.add({ ...marker, timestamp: 1 })).toThrow('marker differs');
    expect(() => ovhNormalizedAccumulator('before').add({ collection: 'updatesStreams', id: [...OVH_STATS_SEEDS][0]!, data: {} })).toThrow('seed existed');
  });
  it('yields bounded batches and stops the iterator on cancellation', async () => {
    let produced = 0, yields = 0;
    const rows = function* () { for (let i = 0; i < 5000; i++) { produced++; yield { collection: 'assets' as const,
      id: String(i).padStart(6, '0'), data: {} }; } };
    await expect(scanOvhNormalizedRows(rows(), row => row, ovhNormalizedAccumulator('before'),
      () => { if (yields === 2) throw new Error('parent disappeared'); }, async () => { yields++; })).rejects.toThrow('parent disappeared');
    expect(produced).toBe(1025); expect(yields).toBe(2);
  });
});
