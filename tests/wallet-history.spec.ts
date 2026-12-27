import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { graphql } from 'graphql';
import { afterEach, describe, expect, it } from 'vitest';
import { readConfig } from '../src/config.js';
import { createSchema } from '../src/graphql/resolvers.js';
import { validatePublicConnectionQuery } from '../src/graphql/query-policy.js';
import { KasumiRepository } from '../src/repository/kasumi.js';
import { MemoryRepository } from '../src/repository/memory.js';
import type { IndexerDocument, IndexerRepository } from '../src/repository/types.js';
import { KASUMI_TEST_BINDINGS, MEMORY_KASUMI_MODULE, kasumiConfig, memoryKasumi } from './support/kasumi.js';

const orderBy = ['TIMESTAMP_DESC', 'ID_DESC'];
const filter = (who = 'alice', recipient = who, success: unknown = true) => ({
  or: [{ address: { equalTo: who } }, { data: { contains: { to: recipient } }, execution: { contains: { success } } }],
});
const history = (id: string, time: number, address: string, to: string, success = true): IndexerDocument => ({
  collection: 'historyElements', id, timestamp: time, blockHeight: 15,
  data: { id, timestamp: time, blockHeight: 15, address, data: { to, amount: '1000000000000000001' },
    execution: { success }, module: 'assets', method: 'transfer', dataTo: 'unrelated' },
});

const query = `query($filter:HistoryElementFilter!, $after:Cursor, $offset:Int) {
  historyElements(first:2, after:$after, offset:$offset, orderBy:[TIMESTAMP_DESC, ID_DESC], filter:$filter) {
    nodes { id legacyId address execution data } pageInfo { endCursor hasNextPage } totalCount
  }
}`;

const mobile = (who: string) => ({
  or: ['address', 'dataFrom', 'dataTo'].map(field => ({ [field]: { equalTo: who } })),
});
async function checkPages(repository: IndexerRepository) {
  const wire = history('incoming', 100, 'carol', 'alice');
  wire.data.historyWireHashV1 = 'wire-transfer';
  await repository.upsertMany([
    history('outgoing', 101, 'alice', 'bob', false), wire,
    history('self', 100, 'alice', 'alice'), history('older', 80, 'bob', 'alice'),
    history('failed', 200, 'carol', 'alice', false), history('wrong', 200, 'bob', 'other'),
    ...Array.from({ length: 20 }, (_, i) => history('noise-' + i, 500 + i, 'eve', 'other')),
  ]);
  const schema = createSchema();
  const page = async (variables: Record<string, unknown>) => {
    const result = await graphql({ schema, source: query, contextValue: { repository },
      variableValues: { filter: filter(), ...variables } });
    expect(result.errors).toBeUndefined();
    return result.data!.historyElements as { nodes: { id: string; legacyId: string | null }[];
      totalCount: number; pageInfo: { endCursor: string; hasNextPage: boolean } };
  };
  const first = await page({ offset: 0 });
  expect(first).toMatchObject({ totalCount: 4, nodes: [{ id: 'outgoing' }, { id: 'self' }],
    pageInfo: { hasNextPage: true } });
  const second = await page({ after: first.pageInfo.endCursor });
  expect(second).toMatchObject({ totalCount: 4, nodes: [{ id: 'wire-transfer', legacyId: 'incoming' }, { id: 'older' }],
    pageInfo: { hasNextPage: false } });
  expect((await page({ offset: 2 })).nodes).toEqual(second.nodes);
  const wrong = await graphql({ schema, source: query, contextValue: { repository },
    variableValues: { filter: filter('bob'), after: first.pageInfo.endCursor } });
  expect(wrong.errors?.length).toBeGreaterThan(0);
  const roles = [
    ['mint', 'CALL', 'bridge', 'vault', 'alice'],
    ['third-party', 'CALL', 'relayer', 'alice', 'bob'],
    ['signed', 'TRANSFER', 'alice', 'alice', 'alice'],
    ['excluded', 'OTHER', 'relayer', 'other', 'alice'],
  ];
  await repository.deleteMany('historyElements', ['incoming', 'outgoing', 'self', 'older']);
  for (const [id, type, address, dataFrom, dataTo] of roles) {
    const row = history(id, 99, address, 'other');
    Object.assign(row.data, { type, dataFrom, dataTo });
    await repository.upsert(row);
  }
  const android = await page({ filter: mobile('alice') });
  expect(android).toMatchObject({ totalCount: 4, nodes: [{ id: 'third-party' }, { id: 'signed' }] });
  const iosFilter = { ...mobile('alice'), type: { in: ['CALL', 'TRANSFER', 'SWAP', 'LIQUIDITY', 'REFERRAL', 'REWARD'] } };
  const ios = await page({ filter: iosFilter });
  expect(ios).toMatchObject({ totalCount: 3, nodes: [{ id: 'third-party' }, { id: 'signed' }] });
  expect(await page({ filter: iosFilter, after: ios.pageInfo.endCursor })).toMatchObject({
    nodes: [{ id: 'mint' }], pageInfo: { hasNextPage: false },
  });
  // Restore the original dataset before exercising read-only reopen.
  await repository.deleteMany('historyElements', roles.map(([id]) => id));
  await repository.upsertMany([history('outgoing', 101, 'alice', 'bob', false), wire,
    history('self', 100, 'alice', 'alice'), history('older', 80, 'bob', 'alice')]);
  const asc = await repository.query!('historyElements', { first: 10, filter: filter(), orderBy: ['TIMESTAMP_ASC', 'ID_ASC'] });
  expect(asc.items.map(doc => doc.id)).toEqual(['older', 'incoming', 'self', 'outgoing']);
}

describe('wallet history', () => {
  it('admits only the complete two-branch predicate and one bounded account', () => {
    const validate = (value: Record<string, unknown>) => validatePublicConnectionQuery('historyElements', orderBy, value);
    expect(() => validate(filter())).not.toThrow();
    expect(() => validate(mobile('alice'))).not.toThrow();
    expect(() => validate({ ...mobile('alice'), type: { in: [] } })).toThrow();
    expect(() => validate({ or: [mobile('alice').or[0], ...mobile('other').or.slice(1)] })).toThrow();
    for (const invalid of [filter('alice', 'bob'), filter('null'), filter(''), filter('a'.repeat(129)),
      filter('alice', 'alice', 'true'), filter('alice', 'alice', false), { ...filter(), extra: true },
      { or: filter().or.slice(1) }, { or: [...filter().or, {}] },
      { or: [filter().or[0], { ...filter().or[1], method: { equalTo: 'transfer' } }] }]) {
      expect(() => validate(invalid)).toThrow();
    }
    expect(() => validatePublicConnectionQuery('historyElements', ['ID_ASC'], filter())).toThrow();
  });
  it('returns sent and successful incoming records through GraphQL', async () => {
    await checkPages(new MemoryRepository());
  });
});

describe.each(KASUMI_TEST_BINDINGS)('wallet history on %s Kasumi', (_, binding) => {
  let directory: string;
  let repository: KasumiRepository;
  async function open(create: boolean, readOnly = false) {
    if (create) directory = await mkdtemp(join(tmpdir(), 'wallet-history-'));
    repository = new KasumiRepository({ ...readConfig(), ...kasumiConfig(join(directory, 'db'), {
      create, kasumiNativeModule: binding }), kasumiQueryMaxScannedRows: 6 }, { readOnly });
    await repository.prepare();
  }
  afterEach(async () => { await repository.close(); await rm(directory, { recursive: true, force: true }); });
  it('merges the ordered sources without scanning unrelated rows and rebuilds on read-only open', async () => {
    await open(true);
    await checkPages(repository);
    await repository.close();
    await open(false, true);
    const result = await repository.query('historyElements', { orderBy, filter: filter(), first: 8 });
    expect(result.items.map(doc => doc.id)).toEqual(['outgoing', 'self', 'incoming', 'older']);
  });
  it('tracks reassigned, deleted and failed rows and respects short pages', async () => {
    await open(true);
    await repository.upsertMany([history('b', 3, 'x', 'alice'), history('a', 1, 'x', 'alice'),
      history('c', 2, 'x', 'alice')]);
    const read = (who = 'alice', maxBytes?: number) => repository.query('historyElements',
      { first: 10, filter: filter(who), orderBy, maxBytes, includeTotalCount: false });
    const short = await read('alice', 1);
    expect(short.items.map(doc => doc.id)).toEqual(['b']);
    expect(short.hasNextPage).toBe(true);
    if (binding === MEMORY_KASUMI_MODULE) {
      memoryKasumi.failNextCommit(join(directory, 'db'), new Error('commit refused'));
      await expect(repository.upsert(history('b', 4, 'x', 'bob'))).rejects.toThrow();
      expect((await read()).items.map(doc => doc.id)).toEqual(['b', 'c', 'a']);
      expect((await read('bob')).items).toEqual([]);
    }
    await repository.upsert(history('b', 4, 'x', 'bob'));
    await repository.upsert(history('c', 2, 'x', 'alice', false));
    await repository.deleteMany('historyElements', ['a']);
    expect((await read()).items).toEqual([]);
    expect((await read('bob')).items.map(doc => doc.id)).toEqual(['b']);
  });
});
