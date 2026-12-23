import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readConfig } from '../src/config.js';
import { createRecoveryHoldStatus } from '../src/recovery-hold.js';
import { KasumiRepository } from '../src/repository/kasumi.js';
import { INDEXER_COLLECTIONS, type IndexerCollection, type IndexerDocument } from '../src/repository/types.js';
import { createGraphQLHandler } from '../src/server.js';
import { parseStoredSoraChainState } from '../src/soraIdentity.js';
import { KASUMI_TEST_BINDINGS, MEMORY_KASUMI_MODULE, NATIVE_KASUMI_MODULE } from './support/kasumi.js';
import type { KasumiBinding } from '../src/repository/kasumi-storage.js';

/**
 * On-disk compatibility with databases written before RocksDB was removed. The fixtures were produced by the
 * pre-removal release (3ed713b, RocksRepository with storageEngine=kasumi through KasumiStorage; see
 * fixtures/kasumi-compat/generator-3ed713b.ts.txt) from the Stats backlog scenario plus swaps, burn receipts and a
 * compressible document. Each holds the database's exact raw rows, everything that release observed through its
 * repository and the frontend's GraphQL queries, and the raw diff of one more write. The new code must open those
 * rows read-only and writable, observe the same results, leave the bytes untouched, and write the same bytes.
 */
type Row = [string, string];
type Fixture = {
  compression: 'none' | 'brotli';
  now: number;
  head: number;
  rows: Row[];
  metadata: Record<string, unknown>;
  repository: Record<string, { list: IndexerDocument[]; getMany: Record<string, IndexerDocument>;
    queries: Record<string, { args: Record<string, unknown>; first?: unknown; second?: unknown; error?: string }> }>;
  graphql: Record<string, unknown>;
  write: { upserts: IndexerDocument[]; deletes: { collection: IndexerCollection; ids: string[] } };
  diff: { put: Row[]; del: string[] };
};
type FrontendQuery = { name: string; query: string; variables: Record<string, unknown>; operationName?: string };

const load = (name: string) =>
  JSON.parse(gunzipSync(readFileSync(new URL(`./fixtures/kasumi-compat/${name}.json.gz`, import.meta.url))).toString('utf8')) as Fixture;
const fixtures = [['format 2 (uncompressed)', load('format-2')], ['format 3 (brotli)', load('format-3')]] as const;
const frontend = JSON.parse(readFileSync(new URL('./fixtures/stats-backlog/frontend-queries.json', import.meta.url), 'utf8')) as
  { queries: FrontendQuery[] };
const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;
const FIXED_NOW = Date.UTC(2026, 10, 16, 12);

const substitute = (value: unknown, now: number): unknown => {
  if (typeof value === 'string') {
    const match = /^\$NOW(?:_(HOUR|DAY))?(?:([+-])(\d+))?$/.exec(value);
    if (!match) return value;
    const base = match[1] === 'HOUR' ? now - now % 3_600 : match[1] === 'DAY' ? now - now % 86_400 : now;
    return match[2] === '-' ? base - Number(match[3]) : match[2] === '+' ? base + Number(match[3]) : base;
  }
  if (Array.isArray(value)) return value.map((item) => substitute(item, now));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substitute(item, now)]));
  return value;
};

const dump = (binding: KasumiBinding, dir: string): Row[] => {
  const db = binding.LiveDatabase.open(dir);
  try {
    const rows: Row[] = [];
    let start: Buffer | undefined;
    for (;;) {
      const page = db.range({ limit: 1024, ...(start ? { start, startExclusive: true } : {}) });
      for (const row of page) rows.push([row.key.toString('hex'), row.value.toString('hex')]);
      if (page.length < 1024) return rows;
      start = page[page.length - 1]!.key;
    }
  } finally { db.close(); }
};

/** Everything the pre-removal release recorded, observed again through a repository of the new code. */
async function expectSameObservations(repo: KasumiRepository, fixture: Fixture, config: ReturnType<typeof readConfig>) {
  for (const [name, value] of Object.entries(fixture.metadata)) expect(repo.getMetadata(name) ?? null, name).toEqual(value);
  for (const collection of INDEXER_COLLECTIONS) {
    const expected = fixture.repository[collection];
    if (!expected) {
      expect(await repo.list(collection), collection).toEqual([]);
      continue;
    }
    expect(json(await repo.list(collection)), collection).toEqual(expected.list);
    const ids = [...expected.list.slice(0, 3).map((row) => row.id), 'missing-id'];
    expect(json(Object.fromEntries((await repo.getMany(collection, ids)).entries())), collection).toEqual(expected.getMany);
    for (const [name, recorded] of Object.entries(expected.queries)) {
      if (recorded.error !== undefined) {
        await expect(repo.query(collection, recorded.args as never), `${collection}.${name}`).rejects.toThrow(recorded.error);
        continue;
      }
      const first = await repo.query(collection, recorded.args as never);
      expect(json(first), `${collection}.${name}`).toEqual(recorded.first);
      const cursor = first.itemCursors?.[first.itemCursors.length - 1];
      const second = cursor ? await repo.query(collection, { ...recorded.args, after: cursor } as never) : null;
      expect(json(second), `${collection}.${name} page 2`).toEqual(recorded.second);
    }
  }
  // The retained checkpoint is still a valid recovery-hold target.
  const chainState = await repo.get('updatesStreams', 'chainState');
  const checkpoint = parseStoredSoraChainState(JSON.parse(String(chainState?.data.data)));
  expect(checkpoint?.lastIndexedBlock).toBe(chainState?.blockHeight);
  const hold = await createRecoveryHoldStatus(repo, checkpoint, fixture.head + 1);
  expect(hold.getStatus()).toMatchObject({ lifecycle: 'stopped', latestIndexedBlock: checkpoint?.lastIndexedBlock });
  // Every frontend query returns the same response through the resolvers.
  vi.spyOn(Date, 'now').mockReturnValue(FIXED_NOW);
  const handler = createGraphQLHandler(config, repo, { getStatus: () => ({ lifecycle: 'running', startupComplete: true,
    latestFinalizedBlock: fixture.head, latestIndexedBlock: fixture.head, lag: 0,
    lastSuccessfulIndexTimestamp: fixture.now, lastError: null, lastErrorTimestamp: null }) } as never);
  let served = 0;
  for (const query of frontend.queries) {
    const response = await handler.yoga.fetch('http://localhost/graphql', { method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ query: query.query, variables: substitute(query.variables, fixture.now), operationName: query.operationName }) });
    const body = await response.json();
    expect(body, query.name).toEqual(fixture.graphql[query.name]);
    if (!(body as { errors?: unknown }).errors) served++;
  }
  expect(served).toBeGreaterThanOrEqual(20);
  vi.restoreAllMocks();
}

describe.each(KASUMI_TEST_BINDINGS)('databases written before the RocksDB removal (%s binding)', (_binding, addon) => {
  let root: string;
  const binding = () => createRequire(import.meta.url)(addon) as KasumiBinding;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'pi-kasumi-compat-')); });
  afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

  it.each(fixtures)('serves, preserves and extends a %s database exactly as the pre-removal release did', async (_name, fixture) => {
    const dir = join(root, 'db');
    const created = binding().LiveDatabase.create!(dir);
    try {
      for (let i = 0; i < fixture.rows.length; i += 4096) {
        created.commit(fixture.rows.slice(i, i + 4096).map(([key, value]) => ({ key: Buffer.from(key, 'hex'), value: Buffer.from(value, 'hex') })));
      }
    } finally { created.close(); }
    const config = { ...readConfig(), storageEngine: 'kasumi' as const, kasumiPath: dir, kasumiNativeModule: addon,
      kasumiDocumentCompression: fixture.compression, graphqlCacheTtlMs: 0 };

    // The recovery hold's path: a read-only repository.
    const reader = KasumiRepository.openReadOnly(config);
    try {
      await reader.prepare();
      expect(reader.formatVersion()).toBe(fixture.compression === 'brotli' ? 3 : 2);
      await reader.validateCompactIndexes();
      await expectSameObservations(reader, fixture, config);
    } finally { await reader.close(); }
    expect(dump(binding(), dir)).toEqual(fixture.rows);

    // The writer's path: opening and preparing changes no byte; the same write produces the same bytes.
    const writer = new KasumiRepository(config);
    try {
      await writer.prepare();
      await writer.validateCompactIndexes();
      await writer.flushWrites();
    } finally { await writer.close(); }
    expect(dump(binding(), dir)).toEqual(fixture.rows);
    const next = new KasumiRepository(config);
    try {
      await next.prepare();
      await expectSameObservations(next, fixture, config);
      await next.upsertMany(fixture.write.upserts);
      await next.deleteMany(fixture.write.deletes.collection, fixture.write.deletes.ids);
      await next.validateCompactIndexes();
    } finally { await next.close(); }
    const before = new Map(fixture.rows);
    const after = new Map(dump(binding(), dir));
    expect({
      put: [...after].filter(([key, value]) => before.get(key) !== value),
      del: [...before.keys()].filter((key) => !after.has(key)),
    }).toEqual(fixture.diff);
  }, 240_000);
});

// Optional: the physical directories the pre-removal release wrote with the native addon (not committed; their
// file format belongs to Kasumi). Point KASUMI_COMPAT_DIRECTORIES at the generator's output to check them directly.
const directories = process.env.KASUMI_COMPAT_DIRECTORIES;
describe.skipIf(!NATIVE_KASUMI_MODULE || !directories)('native directories written by the pre-removal release', () => {
  it.each([['db-none', 'format-2'], ['db-brotli', 'format-3']] as const)('reads %s read-only and as a writer', async (directory, name) => {
    const fixture = load(name);
    const root = mkdtempSync(join(tmpdir(), 'pi-kasumi-compat-native-'));
    try {
      const source = join(directories!, directory);
      expect(existsSync(join(source, 'MANIFEST'))).toBe(true);
      const dir = join(root, 'db');
      cpSync(source, dir, { recursive: true });
      const config = { ...readConfig(), storageEngine: 'kasumi' as const, kasumiPath: dir, kasumiNativeModule: NATIVE_KASUMI_MODULE,
        kasumiDocumentCompression: fixture.compression, graphqlCacheTtlMs: 0 };
      const binding = createRequire(import.meta.url)(NATIVE_KASUMI_MODULE!) as KasumiBinding;
      expect(dump(binding, dir)).toEqual(fixture.rows);
      const reader = KasumiRepository.openReadOnly(config);
      try {
        await reader.prepare();
        await expectSameObservations(reader, fixture, config);
      } finally { await reader.close(); }
      const writer = new KasumiRepository(config);
      try { await writer.prepare(); } finally { await writer.close(); }
      expect(dump(binding, dir)).toEqual(fixture.rows);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 240_000);
});
