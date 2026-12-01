import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { graphql } from 'graphql';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readConfig } from '../src/config.js';
import { createSchema } from '../src/graphql/resolvers.js';
import { validatePublicConnectionQuery } from '../src/graphql/query-policy.js';
import { KasumiRepository } from '../src/repository/kasumi.js';
import type { IndexerDocument } from '../src/repository/types.js';
import { kasumiConfig } from './support/kasumi.js';

const order = ['TIMESTAMP_DESC', 'ID_DESC'];
const signature = { module: { equalTo: 'bridgeMultisig' }, method: { equalTo: 'asMulti' } };
const filter = { and: [{ or: [signature] }] };
const query = `query($first:Int, $after:Cursor, $filter:HistoryElementFilter) {
  data:historyElements(first:$first, after:$after, orderBy:[TIMESTAMP_DESC,ID_DESC], filter:$filter) {
    edges { node { id module method data } } totalCount pageInfo { hasNextPage endCursor }
  }
}`;
function history(id: string, timestamp: number, module = 'bridgeMultisig', data: unknown = { call: '0x1234' }): IndexerDocument {
  return { collection: 'historyElements', id, timestamp, blockHeight: 1, data: { id, timestamp, blockHeight: 1, data,
    module, method: 'asMulti', address: 'bridge-peer' } };
}

describe('published incoming bridge history query', () => {
  let directory: string;
  let repository: KasumiRepository;
  const config = (create = true) => ({ ...readConfig(), ...kasumiConfig(join(directory, 'db'), { create }),
    kasumiDocumentCacheMax: 10_000, kasumiQueryMaxScannedRows: 3 });
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'pi-bridge-history-'));
    repository = new KasumiRepository(config());
    await repository.prepare();
  });
  afterEach(async () => { await repository.close(); await rm(directory, { recursive: true, force: true }); });

  it('pages raw and normalized rows with an exact count, equal timestamps and a synchronization floor', async () => {
    await repository.upsertMany([
      history('a', 100), history('b', 100), history('c', 101, 'bridgeMultisig', { to: 'recipient', amount: '1' }),
      history('old', 20),
      ...Array.from({ length: 30 }, (_, i) => history('other-' + i, 200 + i, 'other')),
    ]);
    const schema = createSchema();
    async function page(after = '') {
      const response = await graphql({ schema, source: query, contextValue: { repository },
        variableValues: { first: 2, after, filter: { and: [...filter.and, { timestamp: { greaterThan: 20 } }] } } });
      expect(response.errors).toBeUndefined();
      return response.data!.data as { edges: {node: {id: string; data: unknown}}[]; totalCount: number;
        pageInfo: {hasNextPage: boolean; endCursor: string} };
    }
    const first = await page();
    expect(first).toMatchObject({ totalCount: 3, pageInfo: { hasNextPage: true }, edges: [
      { node: { id: 'c', data: { to: 'recipient', amount: '1' } } },
      { node: { id: 'b', data: { call: '0x1234' } } },
    ] });
    const ordered = vi.spyOn(repository as unknown as { queryOrderedSource: (...args: unknown[]) => Promise<unknown> }, 'queryOrderedSource');
    expect(await page(first.pageInfo.endCursor)).toMatchObject({
      totalCount: 3, edges: [{ node: { id: 'a' } }], pageInfo: { hasNextPage: false },
    });
    // A separate awaited count would permit a concurrent deletion before row hydration.
    expect(ordered).toHaveBeenCalledTimes(1);
    ordered.mockRestore();
    const unboundedDate = await repository.query('historyElements', { filter, orderBy: order, first: 2 });
    expect(unboundedDate.totalCount).toBe(4);
    expect(unboundedDate.items.map((row) => row.id)).toEqual(['c', 'b']);
  });

  it('reflects committed replacements and rebuilds solely from primary rows across writer restarts', async () => {
    await repository.upsertMany([history('a', 20), history('b', 30), history('remove', 1),
      ...Array.from({ length: 260 }, (_, i) => history('unrelated-' + i, 20, 'other')),
      history('z', 10),
    ]);
    await repository.upsertMany([history('a', 90), history('b', 30, 'other')]);
    await repository.deleteMany('historyElements', ['remove']);
    const read = async () => (await repository.query('historyElements', { filter, orderBy: order })).items.map((row) => row.id);
    expect(await read()).toEqual(['a', 'z']);
    await repository.close();
    repository = KasumiRepository.openReadOnly(config(false));
    await repository.prepare();
    expect(await read()).toEqual(['a', 'z']);
  });

  it('keeps other unscoped operations, missing signatures and multi-branch queries outside the public plan', () => {
    expect(() => validatePublicConnectionQuery('historyElements', order, filter)).not.toThrow();
    for (const candidate of [ { method: { equalTo: 'asMulti' } }, { module: { equalTo: 'bridgeMultisig' } },
      { or: [signature, { module: { equalTo: 'other' } }] }, { ...signature, method: { equalTo: 'other' } },
      { ...signature, timestamp: { notEqualTo: 20 } }, { ...signature, data: { contains: { to: 'bob' } } } ]) {
      expect(() => validatePublicConnectionQuery('historyElements', order, candidate)).toThrow(/public (storage|query) plan/);
    }
  });
});
