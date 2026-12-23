import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readHistoryWireWitnesses } from '../src/scripts/repair-history-wire-aliases.js';
import { graphql } from 'graphql';
import { describe, expect, it } from 'vitest';
import { createSchema } from '../src/graphql/resolvers.js';
import {
  historyWireAlias,
  repairHistoryWireAliases,
  type HistoryWireWitness,
} from '../src/history-transaction-alias.js';
import { MemoryRepository } from '../src/repository/memory.js';
import type { IndexerDocument } from '../src/repository/types.js';

const hash = (char: string) => '0x' + char.repeat(64);
const sample: HistoryWireWitness = {
  height: 28_293_308,
  index: 1,
  blockHash: hash('1'),
  historyId: hash('3'),
  wireHash: hash('8'),
};
const physical = (w: HistoryWireWitness): IndexerDocument => ({
  collection: 'historyElements',
  id: w.historyId,
  blockHeight: w.height,
  timestamp: 1794180000,
  data: { id: w.historyId, blockHeight: w.height, blockHash: w.blockHash, module: 'system', method: 'remark' },
});
const schema = createSchema();
const select = (repository: MemoryRepository, filter: object, after: string | null = null) =>
  graphql({
    schema,
    source: `query($f:HistoryElementFilter,$a:Cursor){historyElements(first:1,orderBy:[ID_ASC],filter:$f,after:$a){
    nodes{id legacyId txHash blockHeight} edges{cursor} pageInfo{hasNextPage endCursor} totalCount}}`,
    variableValues: { f: filter, a: after },
    contextValue: { repository },
  });

describe('canonical transaction aliases for retained history', () => {
  it('finds one physical row by either ID, preserves reference keys, and can repeat a complete repair', async () => {
    const repo = new MemoryRepository();
    await repo.upsert(physical(sample));
    expect(await repairHistoryWireAliases(repo, [sample])).toBe(1);
    expect(await repairHistoryWireAliases(repo, [sample])).toBe(0);
    for (const id of [sample.historyId, sample.wireHash]) {
      const result = await select(repo, { id: { equalTo: id } });
      expect(result.errors).toBeUndefined();
      expect(result.data).toMatchObject({
        historyElements: {
          totalCount: 1,
          nodes: [
            { id: sample.wireHash, legacyId: sample.historyId, txHash: sample.wireHash, blockHeight: sample.height },
          ],
        },
      });
    }
    const nested = await select(repo, {
      and: [{ or: [{ id: { eq: sample.wireHash } }] }, { id: sample.wireHash }],
    });
    expect(nested.errors).toBeUndefined();
    expect(nested.data).toMatchObject({ historyElements: { totalCount: 1, nodes: [{ id: sample.wireHash }] } });
    expect((await repo.list('historyElements')).map((row) => row.id)).toEqual([sample.historyId]);
    const result = await select(repo, { id: { in: [sample.historyId, sample.wireHash] } });
    expect(result.data).toMatchObject({ historyElements: { totalCount: 1 } });
  });

  it('paginates a mixture of physical and wire keys without returning duplicates', async () => {
    const repo = new MemoryRepository();
    const other = { ...sample, historyId: hash('2'), wireHash: hash('6') };
    await repo.upsertMany([physical(sample), physical(other)]);
    await repairHistoryWireAliases(repo, [sample, other]);
    const filter = { id: { in: [sample.historyId, sample.wireHash, other.wireHash, hash('7')] } };
    const page = await select(repo, filter);
    expect(page.errors).toBeUndefined();
    expect(page.data).toMatchObject({
      historyElements: { nodes: [{ id: other.wireHash }], pageInfo: { hasNextPage: true }, totalCount: 2 },
    });
    const cursor = (page.data?.historyElements as { pageInfo: { endCursor: string } }).pageInfo.endCursor;
    const next = await select(repo, filter, cursor);
    expect(next.errors).toBeUndefined();
    expect(next.data).toMatchObject({
      historyElements: { nodes: [{ id: sample.wireHash }], pageInfo: { hasNextPage: false }, totalCount: 2 },
    });
  });

  it('rejects a conflicting block, wire key or stored alias before publishing any change', async () => {
    const repo = new MemoryRepository();
    const other = { ...sample, historyId: hash('4'), wireHash: hash('6') };
    await repo.upsertMany([physical(sample), physical(other)]);
    await expect(repairHistoryWireAliases(repo, [sample, { ...other, blockHash: hash('f') }])).rejects.toThrow(
      'conflicts',
    );
    expect(await repo.list('updatesStreams')).toHaveLength(0);
    await repo.upsert(physical({ ...sample, historyId: sample.wireHash }));
    await expect(repairHistoryWireAliases(repo, [sample])).rejects.toThrow('conflicts');
    await repo.deleteMany('historyElements', [sample.wireHash]);
    const src = physical({ ...sample, historyId: hash('e') });
    await repo.upsert(historyWireAlias({ ...src, data: { ...src.data, historyWireHashV1: sample.wireHash } })!);
    await expect(repairHistoryWireAliases(repo, [sample])).rejects.toThrow('different transaction');
  });
});

describe('pinned finalized wire alias manifest', () => {
  const input = readFileSync(new URL('../docs/reports/history-wire-aliases-20261109.json', import.meta.url));
  const pin = '3b303eba99055e71dc23b428ecbaad2ce1756cec9fb2771e12e78c8c9dc78d6d';
  it('loads all five finalized aliases across the complete post-recovery suffix', () => {
    const bytes = readFileSync(new URL('../docs/reports/history-wire-post-recovery-20261109.json', import.meta.url));
    const scan = readHistoryWireWitnesses(bytes, '141dc50c6d0eaea6392d8447928bc8a02e036f01854ea76f83524f2a63fa1c3a');
    expect(scan.last).toBe(28_298_054);
    expect(scan.records.map(row => row.height)).toEqual([28_196_494, 28_242_957, 28_251_954, 28_259_135, 28_293_308]);
  });
  it('pins the full scan and rejects incomplete counts or witnesses outside coverage', () => {
    expect(readHistoryWireWitnesses(input, pin)).toMatchObject({
      last: 28_296_140,
      records: [{ height: 28_293_308, index: 1 }],
    });
    expect(() => readHistoryWireWitnesses(input, 'f'.repeat(64))).toThrow('checksum');
    for (const mutation of [{ blocksVerified: 1 }, { records: [{ ...sample, height: 1 }] }]) {
      const bytes = Buffer.from(JSON.stringify({ ...JSON.parse(input.toString('utf8')), ...mutation }));
      expect(() => readHistoryWireWitnesses(bytes, createHash('sha256').update(bytes).digest('hex'))).toThrow();
    }
  });
});
