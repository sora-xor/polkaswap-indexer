import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fromBufferKey, toBufferKey } from 'ordered-binary';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { metrics } from '../src/metrics.js';
import { admission } from './chain-stats-backlog-fixture.js';
import { readConfig } from '../src/config.js';
import { KasumiStorage, loadKasumiBinding, type KasumiBinding } from '../src/repository/kasumi-storage.js';
import { KasumiRepository } from '../src/repository/kasumi.js';
import type { IndexerDocument } from '../src/repository/types.js';
import { KASUMI_TEST_BINDINGS, MEMORY_KASUMI_MODULE, NATIVE_KASUMI_MODULE, memoryKasumi } from './support/kasumi.js';

/** Outputs of @harperfast/rocksdb-js 2.4.0, recorded before its removal; the stored databases depend on them. */
const reference = JSON.parse(readFileSync(new URL('./fixtures/kasumi-compat/rocksdb-range-reference.json', import.meta.url), 'utf8')) as {
  flags: Array<{ reverse: boolean; exclusiveStart: boolean | null; inclusiveEnd: boolean | null; keys: number[] }>;
  exact: Array<{ selected: 'key' | 'missing'; reverse: boolean; exclusiveStart: boolean | null; inclusiveEnd: boolean | null; keys: unknown[] }>;
  messagePack: Array<[string, string]>;
};
const optional = <T>(value: T | null) => (value === null ? undefined : value);


describe.each(KASUMI_TEST_BINDINGS)('Kasumi repository storage (%s binding)', (_name, addon) => {
  let root: string;
  let dir: string;
  let handles: Array<{ close(): void | Promise<void> }>;
  const binding = () => createRequire(import.meta.url)(addon) as KasumiBinding;
  const open = () => {
    const store = KasumiStorage.openExisting(dir, addon);
    handles.push(store);
    return store;
  };
  const config = (overrides: Record<string, unknown> = {}) => ({ ...readConfig(), storageEngine: 'kasumi' as const, kasumiPath: dir,
    kasumiNativeModule: addon, kasumiDocumentCacheMax: 0, ...overrides });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pi-kasumi-'));
    dir = join(root, 'db');
    binding().LiveDatabase.create!(dir).close();
    handles = [];
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const handle of handles.reverse()) await handle.close();
    rmSync(root, {recursive:true, force:true});
  });

  it.each([false, true])('yields in private staging and atomically publishes only successful calls (fail=%s)', async fail => {
    vi.stubEnv('KASUMI_READ_CACHE_BYTES', undefined);
    const repo = new KasumiRepository(config({ statsRecoveryAdmission: admission, kasumiDocumentCacheMax: 200 }), { serviceWriter: true });
    handles.push(repo);
    await repo.prepare();
    const row = (n: number, height = 2): IndexerDocument => ({
      collection: 'assets', id: 'asset-' + n, blockHeight: height, data: { id: 'asset-' + n, priceUSD: String(height) },
    });
    await repo.upsert(row(0, 1));
    const internal = repo as any;
    const before = repo.storageSequence();
    const events: string[] = [];
    internal.events.on('document', ({ id }: { id: string }) => { events.push(id); });
    let now = 0;
    let during: unknown;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const decode = internal.decodeStoredDocument.bind(repo);
    const spy = vi.spyOn(internal, 'decodeStoredDocument').mockImplementation((...args: unknown[]) => {
      if (args[1] === 'asset-1') {
        now += 9;
        setImmediate(async () => {
          during = [repo.storageSequence(), repo.count('assets'), events.length, (await repo.get('assets', 'asset-0'))?.blockHeight];
        });
      }
      if (fail && args[1] === 'asset-129') throw new Error('late staging failure');
      return decode(...args);
    });
    try {
      const write = repo.upsertMany(Array.from({ length: 130 }, (_, n) => row(n)));
      if (fail) await expect(write).rejects.toThrow('late staging failure');
      else await write;
      expect(during).toEqual([before, 1, 0, 1]);
      expect(repo.storageSequence()).toBe(fail ? before : before + 1n);
      expect(events).toHaveLength(fail ? 0 : 130);
      expect(repo.count('assets')).toBe(fail ? 1 : 130);
      expect((await repo.get('assets', 'asset-0'))?.blockHeight).toBe(fail ? 1 : 2);
    } finally { spy.mockRestore(); clock.mockRestore(); }
  });

  it('reuses private chart snapshots without rereading or exposing staged replacements', async () => {
    vi.stubEnv('KASUMI_READ_CACHE_BYTES', undefined);
    const repo = new KasumiRepository(config({ statsRecoveryAdmission: admission, kasumiDocumentCacheMax: 100,
      kasumiDocumentCacheMaxBytes: 1 << 20 }), { serviceWriter: true });
    handles.push(repo);
    await repo.prepare();
    const collections = ['assetSnapshots', 'poolSnapshots', 'orderBookSnapshots'] as const;
    const rows = (height: number): IndexerDocument[] => collections.map(collection => ({
      collection, id: 'daily', blockHeight: height, timestamp: height,
      data: { id: 'daily', type: 'DAY', assetId: 'a', poolId: 'p', orderBookId: 'o', timestamp: height },
    }));
    const db = (repo as any).db;
    const transaction = db.transaction.bind(db);
    const reads: string[] = [];
    const spy = vi.spyOn(db, 'transaction').mockImplementation((callback: any) => transaction((tx: any) => callback({
      ...tx, getSync(key: unknown[]) {
        if (key[0] === 'd') {
          if (key[2] === 'abort') throw new Error('cold read failed');
          reads.push(String(key[1]));
        }
        return tx.getSync(key);
      },
    })));
    try {
      await repo.upsertMany(rows(10));
      expect(reads).toEqual(collections);
      reads.length = 0;
      for (const name of collections) {
        const clone = (await repo.getMany(name, ['daily'])).get('daily')!;
        clone.blockHeight = 1;
        clone.data.type = 'MONTH';
      }
      await repo.upsertMany(rows(8));
      for (const name of collections) expect((await repo.get(name, 'daily'))?.blockHeight).toBe(10);
      await repo.upsertMany(rows(12));
      await expect(repo.upsertMany([...rows(14), { collection: 'assetSnapshots', id: 'abort',
        blockHeight: 14, data: { id: 'abort' } }])).rejects.toThrow('cold read failed');
      expect(reads).toEqual([]);
      for (const name of collections) {
        expect(repo.count(name)).toBe(1);
        expect(await repo.get(name, 'daily')).toMatchObject({ blockHeight: 12, data: { type: 'DAY', timestamp: 12 } });
      }
    } finally { spy.mockRestore(); }
    await repo.validateCompactIndexes();
  });

  it('merges staged inserts, deletes and overwrites with bounded forward and reverse scans across pages', async () => {
    const db = open();
    await db.transaction(async tx => {
      for (let i=0; i < 300; i++) await tx.put(['k', i], i);
    });
    await db.transaction(async tx => {
      await tx.remove(['k', 127]);
      await tx.put(['k', 127.5], 'pending');
      await tx.put(['k', 128], 780);
      const options = { start:['k', 125], end:['k', 130], exclusiveStart:true, inclusiveEnd:true };
      expect([...tx.getRange(options)].map(row => row.value)).toEqual([126,'pending',780,129,130]);
      expect([...tx.getRange({start:options.end, end:options.start, reverse:true, exclusiveStart:false, inclusiveEnd:true, limit:6})].map(row => row.value))
        .toEqual([130,129,780,'pending',126,125]);
      expect([...tx.getRange()].length).toBe(300);
      expect([...tx.getRange({reverse:true})].map(row => row.value)).toEqual([...tx.getRange()].map(row => row.value).reverse());
      expect(tx.getSync(['k', 128])).toBe(780);
      expect(db.getSync(['k', 128])).toBe(128);
    });
    expect([...db.getRange({start:['k',128], end:['k',128], inclusiveEnd:true, values:false})]).toEqual([{key:['k',128]}]);
    expect([...db.getRange({start:['k',128], end:['k',128]})]).toEqual([]);
    expect(db.getSync(['k',127])).toBeUndefined();
    expect(db.getSync(['k',128])).toBe(780);
    expect(db.getKeysCount({start:['k',0], end:['k',10]})).toBe(10);
  });

  it('matches RocksDB 2.4.0 for every explicit or omitted endpoint flag in either direction', async () => {
    const db = open();
    for (let i = 1; i <= 5; i++) await db.put(['k',i], i);
    expect(reference.flags).toHaveLength(18);
    for (const { reverse, exclusiveStart, inclusiveEnd, keys } of reference.flags) {
      const options = {start:['k',reverse ? 4 : 2], end:['k',reverse ? 2 : 4], reverse,
        ...(exclusiveStart === null ? {} : {exclusiveStart}), ...(inclusiveEnd === null ? {} : {inclusiveEnd})};
      expect([...db.getRange(options)].map(row => row.value), JSON.stringify(options)).toEqual(keys);
    }
  });

  it('matches RocksDB exact-key iteration for missing, adjacent, compound and staged keys', async () => {
    const db = open();
    const key = ['d', 'historyElements', 'middle'];
    const missing = ['d', 'historyElements', 'mid'];
    for (const candidate of [missing.concat('child'), key, key.concat('call'), ['d', 'historyElements', 'next']]) {
      await db.put(candidate, candidate);
    }
    expect(reference.exact).toHaveLength(36);
    for (const { selected, reverse, exclusiveStart, inclusiveEnd, keys } of reference.exact) {
      const options = { key: selected === 'key' ? key : missing, reverse, exclusiveStart: optional(exclusiveStart),
        inclusiveEnd: optional(inclusiveEnd), start: ['z'], end: ['a'] };
      expect([...db.getRange(options)].map(row => row.key), JSON.stringify(options)).toEqual(keys);
    }
    expect([...db.getRange({ key, values:false, limit:1 })]).toEqual([{key}]);
    expect([...db.getRange({ key, limit:0 })]).toEqual([]);
    expect(db.getKeysCount({ key })).toBe(1);
    await db.transaction(async tx => {
      await tx.remove(key);
      await tx.put(missing, 'new');
      expect([...tx.getRange({key})]).toEqual([]);
      expect([...tx.getRange({key:missing})]).toEqual([{key:missing, value:'new'}]);
    });
  });

  it('rejects unsupported range options and invalid limits before reading', () => {
    const db = open();
    expect(() => [...db.getRange({ prefix: ['k'] } as never)]).toThrow('Unsupported Kasumi repository range option: prefix');
    expect(() => [...db.getRange({ limit: -1 })]).toThrow('Invalid Kasumi range limit');
    expect(() => [...db.getRange({ limit: 1.5 })]).toThrow('Invalid Kasumi range limit');
  });

  it('returns and paginates exact ID filters through the production repository query planner', async () => {
    const repo = new KasumiRepository(config());
    handles.push(repo);
    await repo.prepare();
    const ids = ['0x' + '1'.repeat(64), '0x' + '2'.repeat(64)];
    const missing = '0x' + '0'.repeat(64);
    await repo.upsertMany(ids.map((id, i) => ({
      collection:'historyElements', id, blockHeight: 28_293_308, timestamp: 1794180000+i,
      data:{id,blockHeight:28_293_308,timestamp:1794180000+i,module:'system',method:'remark'},
    })));
    const filter = {id:{in:[...ids, missing]}};
    const first = await repo.query('historyElements', {first:1, orderBy:['ID_ASC'], filter});
    expect(first.items.map(row=>row.id)).toEqual([ids[0]]);
    expect(first.hasNextPage).toBe(true);
    const second = await repo.query('historyElements', {first:1, orderBy:['ID_ASC'], filter, after:first.pageStart ?? 0});
    expect(second.items.map(row=>row.id)).toEqual([ids[1]]);
    expect(second.hasNextPage).toBe(false);
    const absent = await repo.query('historyElements', {first:1, filter:{id:{equalTo:missing}}});
    expect(absent.items).toEqual([]);
  });

  it('rolls back failed callbacks, serializes concurrent writers, and retains only acknowledged changes after reopen', async () => {
    const db = open();
    expect(() => KasumiStorage.openExisting(dir, addon)).toThrow();
    expect(() => KasumiStorage.openExisting(join(root, 'missing'), addon)).toThrow();
    await expect(db.transaction(async tx => {
      await tx.put('status', 'discard');
      throw new Error('aborted');
    })).rejects.toThrow('aborted');
    await Promise.all(Array.from({length:8}, () => db.transaction(async tx => {
      const previous = Number(tx.getSync('total') ?? 0);
      await Promise.resolve();
      await tx.put('total', previous + 1);
    })));
    const sequence = db.sequence();
    db.close();
    const reopened = open();
    expect(reopened.sequence()).toBe(sequence);
    expect(reopened.getSync('status')).toBeUndefined();
    expect(reopened.getSync('total')).toBe(8);
  });

  it('writes the same MessagePack bytes RocksDB 2.4.0 wrote for nested objects, compact arrays, raw binary and counters', async () => {
    const db = open();
    const values = [{c:1, arr:[false, 30], key:'short'}, {c:2, arr:[true, 31], key:'longer'}, [2,12,3,4,{f:'x'}], Buffer.from([3, 222]), 456];
    for (const [i, value] of values.entries()) await db.put(['a', i], value);
    db.close();
    const native = binding().LiveDatabase.open(dir);
    try {
      expect(native.range({ limit: 16 }).map(({ key, value }) => [key.toString('hex'), value.toString('hex')])).toEqual(reference.messagePack);
    } finally { native.close(); }
  });

  it('decodes long scans from growing packed pages without sharing their bytes, and counts with limits', async () => {
    const db = open();
    await db.transaction(async tx => {
      for (let i = 0; i < 9000; i++) await tx.put(['p', i], i % 1000 === 7 ? { i, bytes: Buffer.from([i & 0xff, 7]) } : i);
    });
    const forward = [...db.getRange({ start: ['p', 0], end: ['p', Infinity] })];
    expect(forward.map(row => (row.key as unknown[])[1])).toEqual(Array.from({ length: 9000 }, (_, i) => i));
    const binary = forward[7]!.value as { i: number; bytes: Buffer };
    expect(binary).toEqual({ i: 7, bytes: Buffer.from([7, 7]) });
    // A decoded binary field owns its bytes; it does not keep a page alive.
    expect(binary.bytes.buffer.byteLength).toBe(2);
    expect([...db.getRange({ start: ['p', Infinity], end: ['p', 0], reverse: true, limit: 4100 })].map(row => (row.key as unknown[])[1]))
      .toEqual(Array.from({ length: 4100 }, (_, i) => 8999 - i));
    expect(db.getKeysCount()).toBe(9000);
    expect(db.getKeysCount({ limit: 4097 })).toBe(4097);
    expect(db.getKeysCount({ start: ['p', 10], end: ['p', 20], reverse: false })).toBe(10);
    expect(db.getKeysCount({ start: ['p', 20], end: ['p', 10], reverse: true, limit: 3 })).toBe(3);
    expect(db.getKeysCount({ limit: 0 })).toBe(0);
    expect(() => db.getKeysCount({ limit: -1 })).toThrow('Invalid Kasumi range limit');
    // Staged rows merge with the packed source in both directions.
    await db.transaction(async tx => {
      await tx.remove(['p', 4096]);
      await tx.put(['p', 4096.5], 'staged');
      const window = [...tx.getRange({ start: ['p', 4095], end: ['p', 4098] })].map(row => row.value);
      expect(window).toEqual([4095, 'staged', 4097]);
      // Reverse ranges include `start` and exclude `end` by default (RocksDB JS 2.4.0's vocabulary).
      expect([...tx.getRange({ start: ['p', 4098], end: ['p', 4095], reverse: true })].map(row => row.value))
        .toEqual([4098, 4097, 'staged']);
    });
  });

  it('reads point values through a reused buffer without sharing its bytes, whatever their size', async () => {
    const db = open();
    const big = 'x'.repeat(70_000);
    await db.transaction(async tx => {
      await tx.put('first', { id: 1, bytes: Buffer.from([1, 2, 3]), text: 'one' });
      await tx.put('second', { id: 2, bytes: Buffer.from([9, 9, 9, 9]), text: 'two' });
      // Larger than the reused buffer: read with a Buffer of its own.
      await tx.put('big', { id: 3, text: big, bytes: Buffer.from([7]) });
      await tx.put('scalar', 0);
      // Inside the transaction, unstaged keys are read the same way and staged ones win.
      expect(tx.getSync('missing')).toBeUndefined();
    });
    const first = db.getSync('first') as { id: number; bytes: Buffer; text: string };
    const second = db.getSync('second') as { id: number; bytes: Buffer; text: string };
    expect(db.getSync('big')).toEqual({ id: 3, text: big, bytes: Buffer.from([7]) });
    expect(db.getSync('scalar')).toBe(0);
    expect(db.getSync('missing')).toBeUndefined();
    // Later reads reuse the buffer the earlier values were decoded from; the decoded values own their bytes.
    expect(first).toEqual({ id: 1, bytes: Buffer.from([1, 2, 3]), text: 'one' });
    expect(second).toEqual({ id: 2, bytes: Buffer.from([9, 9, 9, 9]), text: 'two' });
    expect(first.bytes.buffer.byteLength).toBe(3);
    await db.transaction(async tx => {
      await tx.put('first', { id: 10 });
      await tx.remove('second');
      expect([tx.getSync('first'), tx.getSync('second'), tx.getSync('scalar')]).toEqual([{ id: 10 }, undefined, 0]);
      expect(db.getSync('first')).toEqual(first);
    });
    // A binding without getInto, and an empty stored value, take the allocating read with the same results.
    const native = (db as unknown as { native: { getInto?: unknown; get(key: Buffer): Buffer | null } }).native;
    const getInto = native.getInto;
    expect(typeof getInto).toBe('function');
    native.getInto = undefined;
    try {
      expect(db.getSync('first')).toEqual({ id: 10 });
      expect(db.getSync('second')).toBeUndefined();
    } finally { native.getInto = getInto; }
    // The raw handle below needs the adapter's writer closed first.
    db.close();
    const raw = binding().LiveDatabase.open(dir);
    raw.commit([{ key: Buffer.from(toBufferKey('empty')), value: Buffer.alloc(0) }]);
    raw.close();
    const reopened = open();
    const viaGet = (() => { try { return reopened.getSync('empty'); } catch (error) { return String(error); } })();
    const direct = (() => { try { return createRequire(import.meta.url)('msgpackr').unpack(Buffer.alloc(0)); } catch (error) { return String(error); } })();
    expect(viaGet).toEqual(direct);
    expect(reopened.getSync('first')).toEqual({ id: 10 });
  });

  it('decodes a point read from the returned length only, retries a long value with get, and never aliases the buffer', async () => {
    // Typed arrays as MessagePack's typed-array extension writes them; the adapter's own encoder stores only Buffers
    // and plain values (the indexer writes no other typed array).
    const typedRaw = new (createRequire(import.meta.url)('msgpackr').Packr)({ moreTypes: true, useRecords: false })
      .pack({ bytes: Buffer.from([1, 2, 3]), floats: new Float64Array([1.5, -2.25]), words: new Uint16Array([7, 65535]) }) as Buffer;
    const writer = binding().LiveDatabase.open(dir);
    writer.commit([{ key: Buffer.from(toBufferKey('typed')), value: Buffer.from(typedRaw) }]);
    writer.close();
    const db = open();
    const point = (db as unknown as { point: Buffer }).point;
    await db.transaction(async tx => {
      await tx.put('other', { bytes: Buffer.alloc(64, 9), text: 'y'.repeat(300) });
      await tx.put('long', { text: 'z'.repeat(70_000) });
    });
    const typed = db.getSync('typed') as { bytes: Buffer; floats: Float64Array; words: Uint16Array };
    expect(typed.floats).toBeInstanceOf(Float64Array);
    expect(typed.words).toBeInstanceOf(Uint16Array);
    // The next read rewrites the reused buffer from its first byte.
    expect(db.getSync('other')).toEqual({ bytes: Buffer.alloc(64, 9), text: 'y'.repeat(300) });
    expect(typed.bytes).toEqual(Buffer.from([1, 2, 3]));
    expect(Array.from(typed.floats)).toEqual([1.5, -2.25]);
    expect(Array.from(typed.words)).toEqual([7, 65535]);
    for (const view of [typed.bytes, typed.floats, typed.words]) expect(view.buffer).not.toBe(point.buffer);

    // Too long for the reused buffer: getInto leaves it untouched and the adapter reads the value with get.
    const native = (db as unknown as { native: { get(key: Buffer): Buffer | null; getInto(key: Buffer, into: Buffer): number | null } }).native;
    const get = vi.spyOn(native, 'get');
    const getInto = vi.spyOn(native, 'getInto');
    const before = Buffer.from(point);
    expect(db.getSync('long')).toEqual({ text: 'z'.repeat(70_000) });
    expect(getInto.mock.results.map(({ value }) => value as number > point.length)).toEqual([true]);
    expect(get.mock.calls.map(([key]) => fromBufferKey(key))).toContain('long');
    expect(point.equals(before)).toBe(true);
    getInto.mockClear();
    db.getSync('other');
    // A value that fits is decoded from the buffer getInto filled.
    expect(getInto.mock.results.map(({ value }) => value as number <= point.length)).toEqual([true]);
    get.mockRestore();
    getInto.mockRestore();
    db.close();

    // A value shorter than the previous one leaves that one's bytes after it. Decoding past the returned length would
    // complete the cut array below from them ([5, 2]); the adapter decodes exactly the stored bytes, as unpack does.
    const raw = binding().LiveDatabase.open(dir);
    raw.commit([{ key: Buffer.from(toBufferKey('pair')), value: Buffer.from([0x92, 0x01, 0x02]) },
      { key: Buffer.from(toBufferKey('cut')), value: Buffer.from([0x92, 0x05]) }]);
    raw.close();
    const reopened = open();
    const attempt = (read: () => unknown) => { try { return read(); } catch (error) { return String(error); } };
    expect(reopened.getSync('pair')).toEqual([1, 2]);
    const viaPoint = attempt(() => reopened.getSync('cut'));
    expect(viaPoint).toEqual(attempt(() => createRequire(import.meta.url)('msgpackr').unpack(Buffer.from([0x92, 0x05]))));
    expect(viaPoint).toMatch(/Unexpected end of MessagePack data/);
  });

  // A cache test, not a decoder test: a stored document is decompressed into a fresh buffer before it is parsed and
  // cached, so the decoder's copying (proved above) is not what keeps this entry intact.
  it('serves document-cache entries unchanged, without a storage read, after later point reads reuse the buffer', async () => {
    const settings = config({ kasumiDocumentCacheMax: 10_000, kasumiDocumentCacheMaxBytes: 64 << 20, kasumiDocumentCompression: 'brotli' });
    const repo = new KasumiRepository(settings); handles.push(repo);
    await repo.prepare();
    // Large enough to be stored Brotli-compressed: a binary field decoded in place from the reused buffer.
    const doc = (id: string, fill: string): IndexerDocument => ({ collection: 'assets', id, blockHeight: 1, timestamp: 2,
      data: { id, symbol: id.toUpperCase(), name: fill.repeat(4_000) } } as IndexerDocument);
    await repo.upsertMany([doc('a', 'a1'), doc('b', 'b2'), doc('c', 'c3')]);
    await repo.close();
    const reader = new KasumiRepository(settings); handles.push(reader);
    await reader.prepare();
    const first = await reader.get('assets', 'a');
    for (const id of ['b', 'c', 'b']) await reader.get('assets', id);
    // Served from the cache, without a storage read, after the buffer was overwritten three times.
    const storage = (reader as unknown as { db: { getSync(key: unknown): unknown } }).db;
    const read = vi.spyOn(storage, 'getSync');
    expect(await reader.get('assets', 'a')).toEqual(doc('a', 'a1'));
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
    expect(first).toEqual(doc('a', 'a1'));
  });

  it('decodes every stored key exactly as fromBufferKey decodes a private copy of it', async () => {
    const raw = binding().LiveDatabase.open(dir);
    // Keys no ordered-binary writer produces, beside large values whose length bytes follow them in a page.
    const odd = [[], [0x10, 1, 2, 3, 4, 5, 6], [0x10, 1, 2, 3, 4], [0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88],
      [0x1b], [0x05, 0xff]].map((bytes) => Buffer.from(bytes));
    try {
      raw.commit(odd.map((key, i) => ({ key, value: Buffer.alloc(1 << 20, i + 1) })));
    } finally { raw.close(); }
    const db = open();
    const privateCopy = (key: Buffer) => fromBufferKey(Buffer.from(new Uint8Array(key).buffer));
    const expected = [...odd].sort(Buffer.compare).map((key) => { try { return privateCopy(key); } catch (error) { return String(error); } });
    const decoded: unknown[] = [];
    const iterator = db.getRange({ values: false })[Symbol.iterator]();
    for (let i = 0; i < odd.length; i++) {
      try { decoded.push(iterator.next().value?.key); } catch (error) { decoded.push(String(error)); break; }
    }
    expect(decoded).toEqual(expected);
  });

  it('fails a scan when a commit lands while the caller is iterating, as often as 128-row pages did', async () => {
    const db = open();
    await db.transaction(async tx => { for (let i = 0; i < 300; i++) await tx.put(['c', i], i); });
    const iterator = db.getRange({ start: ['c', 0], end: ['c', 1000] })[Symbol.iterator]();
    for (let i = 0; i < 200; i++) iterator.next();
    await db.put(['c', 999], 'late');
    for (let i = 200; i < 256; i++) expect(iterator.next().done).toBe(false);
    expect(() => iterator.next()).toThrow('Kasumi range changed during iteration');
  });

  it('opens read-only views that refuse writes and writers, and pin an earlier commit sequence', async () => {
    const db = open();
    await db.put('a', 1);
    const first = db.sequence();
    await db.put('a', 2);
    await db.put('b', 3);
    expect(() => KasumiStorage.openReadOnly(dir, addon)).toThrow('live database is open for writing');
    db.close();
    const latest = KasumiStorage.openReadOnly(dir, addon);
    handles.push(latest);
    const pinned = KasumiStorage.openReadOnly(dir, addon, { throughSequence: first });
    handles.push(pinned);
    expect(latest.readOnly).toBe(true);
    expect([latest.getSync('a'), latest.getSync('b'), latest.sequence()]).toEqual([2, 3, first + 2n]);
    expect([pinned.getSync('a'), pinned.getSync('b'), pinned.sequence()]).toEqual([1, undefined, first]);
    expect([...pinned.getRange()].map(row => row.key)).toEqual(['a']);
    await expect(latest.put('c', 4)).rejects.toThrow('Kasumi storage is read-only');
    await expect(latest.transaction(async () => undefined)).rejects.toThrow('read-only');
    expect(() => KasumiStorage.openExisting(dir, addon)).toThrow();
    expect(() => KasumiStorage.openReadOnly(dir, addon, { throughSequence: first + 3n })).toThrow();
    latest.close();
    pinned.close();
    const writer = open();
    expect(writer.getSync('a')).toBe(2);
  });

  it('keeps repository counters, indexed reads, metadata and restart behavior with the recovered state', async () => {
    const settings = config({ kasumiDocumentCompression:'brotli' as const });
    const repo = new KasumiRepository(settings); handles.push(repo);
    await repo.prepare();
    const doc = (id: string, height:number): IndexerDocument => ({collection:'networkSnapshots',id,blockHeight:height,timestamp:height,
      data:{id,type:'BLOCK',blockHeight:height,timestamp:height,fees:'0.123456789012345678'}});
    await repo.upsertMany([doc('a',1),doc('b',2)]);
    await repo.upsertMany([doc('a',3)]);
    await repo.setMetadata('test.cursor', {hash:'recover',height:3});
    await repo.flushWrites();
    await repo.close();
    const live = new KasumiRepository(settings); handles.push(live);
    await live.prepare();
    expect((await live.getMany('networkSnapshots',['a','b'])).get('a')?.blockHeight).toBe(3);
    expect(live.getMetadata('test.cursor')).toEqual({hash:'recover',height:3});
    expect(live.inspectCurrentSnapshot(db => db.getSync(['m','count','networkSnapshots']))).toBe(2);
    expect(live.metricsSnapshot()).toMatchObject({ kasumi_open: 1, rocksdb_format_version: 3, rocksdb_swap_asset_index_ready: 1 });
    expect(() => KasumiRepository.openReadOnly(settings)).toThrow('live database is open for writing');
    await live.close();
    const reader = KasumiRepository.openReadOnly(settings); handles.push(reader);
    await reader.prepare();
    expect((await reader.get('networkSnapshots', 'b'))?.data.fees).toBe('0.123456789012345678');
    expect(reader.storageSequence()).toBeGreaterThan(0n);
  });
});

describe('Kasumi binding loading and in-memory fault injection', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'pi-kasumi-binding-')); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('enables background merges and the 64 MiB cache only for a supported default Stats service writer', async () => {
    const dir = join(root, 'db');
    const { LiveDatabase } = loadKasumiBinding(MEMORY_KASUMI_MODULE);
    LiveDatabase.create!(dir).close();
    const config = { ...readConfig(), storageEngine: 'kasumi' as const, kasumiNativeModule: MEMORY_KASUMI_MODULE,
      kasumiPath: dir, statsRecoveryAdmission: admission };
    const open = vi.spyOn(LiveDatabase, 'open');
    const merges = vi.fn();
    const service = { serviceWriter: true };
    vi.stubEnv('KASUMI_READ_CACHE_BYTES', undefined);
    try {
      // A legacy writer binding still receives exactly one argument.
      await new KasumiRepository(config, service).close();
      expect(open.mock.calls).toEqual([[dir]]);
      LiveDatabase.prototype!.enableBackgroundMerges = merges;
      await new KasumiRepository(config, service).close();
      expect(open).toHaveBeenLastCalledWith(dir, { cacheBytes: 64 << 20 });
      expect(merges.mock.calls).toEqual([[]]);

      await new KasumiRepository(config).close();
      expect(open).toHaveBeenLastCalledWith(dir);
      await new KasumiRepository({ ...config, statsRecoveryAdmission: null }, service).close();
      expect(open).toHaveBeenLastCalledWith(dir);
      await new KasumiRepository({ ...config, kasumiReadCacheBytes: 1024 }, service).close();
      expect(open).toHaveBeenLastCalledWith(dir, { cacheBytes: 1024 });
      await new KasumiRepository({ ...config, kasumiReadCacheBytes: 0 }, service).close();
      expect(open).toHaveBeenLastCalledWith(dir);
      await new KasumiRepository({ ...config, kasumiDurability: 'interval' }, service).close();
      expect(open).toHaveBeenLastCalledWith(dir, { durability: 'interval', syncIntervalMs: 1000, recovery: 'strict' });
      open.mockClear();
      await KasumiRepository.openReadOnly(config).close();
      expect(open).not.toHaveBeenCalled();
      vi.stubEnv('KASUMI_READ_CACHE_BYTES', '0');
      await new KasumiRepository(config, service).close();
      expect(open).toHaveBeenLastCalledWith(dir);
      expect(merges).toHaveBeenCalledOnce();

      vi.stubEnv('KASUMI_READ_CACHE_BYTES', undefined);
      merges.mockImplementationOnce(() => { throw new Error('merge setup failed'); });
      expect(() => new KasumiRepository(config, service)).toThrow('merge setup failed');
      // Setup failure must release the exclusive lock.
      await new KasumiRepository(config).close();
    } finally {
      delete LiveDatabase.prototype!.enableBackgroundMerges;
      open.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('requires an absolute module path that exports LiveDatabase', () => {
    expect(() => loadKasumiBinding(undefined)).toThrow('KASUMI_NATIVE_MODULE must be an absolute native addon path');
    expect(() => loadKasumiBinding('relative/addon.node')).toThrow('absolute');
    expect(() => loadKasumiBinding(new URL('./fixtures/kasumi-compat/rocksdb-range-reference.json', import.meta.url).pathname))
      .toThrow('does not export the Kasumi LiveDatabase binding');
    expect(loadKasumiBinding(MEMORY_KASUMI_MODULE).ReadOnlyLiveDatabase).toBeDefined();
    expect(() => KasumiStorage.openExisting('relative', MEMORY_KASUMI_MODULE)).toThrow('KASUMI_PATH must be absolute');
    expect(() => KasumiStorage.openReadOnly('relative', MEMORY_KASUMI_MODULE)).toThrow('KASUMI_PATH must be absolute');
  });

  it('refuses read-only use with an addon that predates ReadOnlyLiveDatabase', () => {
    const writerOnly = { LiveDatabase: loadKasumiBinding(MEMORY_KASUMI_MODULE).LiveDatabase } as KasumiBinding;
    expect(() => KasumiStorage.openReadOnly(join(root, 'db'), writerOnly)).toThrow('does not provide ReadOnlyLiveDatabase');
  });

  it('keeps the handle open after a rejected batch but fences it after an uncertain native write', async () => {
    const dir = join(root, 'db');
    loadKasumiBinding(MEMORY_KASUMI_MODULE).LiveDatabase.create!(dir).close();
    const db = KasumiStorage.openExisting(dir, MEMORY_KASUMI_MODULE);
    const observe = vi.spyOn(metrics, 'observe');
    try {
      await expect(db.put(['k', 'x'.repeat(5000)], 1)).rejects.toThrow('exceeds native key/value or atomic batch limits');
      memoryKasumi.failNextCommit(dir, new Error('Kasumi commit: injected validation failure'));
      await expect(db.put('a', 1)).rejects.toThrow('injected validation failure');
      expect(db.isOpen()).toBe(true);
      await db.put('a', 2);
      expect(db.getSync('a')).toBe(2);
      // The native addon throws "closed" from every call after an I/O failure poisoned the handle.
      const native = (db as unknown as { native: { get(key: Buffer): Buffer | null } }).native;
      const get = native.get.bind(native);
      memoryKasumi.failNextCommit(dir, new Error('Kasumi commit: injected I/O failure'));
      native.get = () => { throw new Error('Kasumi database is closed'); };
      await expect(db.put('a', 3)).rejects.toThrow('injected I/O failure');
      expect(db.isOpen()).toBe(false);
      native.get = get;
      const calls = observe.mock.calls.filter(([name]) => name === 'indexer_kasumi_native_commit_duration_seconds');
      expect(calls).toHaveLength(3);
      for (const [, labels, seconds] of calls) {
        expect(labels).toEqual({});
        expect(seconds).toBeGreaterThanOrEqual(0);
      }
    } finally { observe.mockRestore(); db.close(); }
  });

  it('halves a page that exceeds the 64 MiB native range limit and still returns every row in order', () => {
    // A stand-in for the native limit: pages of more than two of these rows exceed the byte budget.
    const rows = [0, 1, 2, 3, 4].map((i) => ({ key: Buffer.from(toBufferKey(['k', i])), value: Buffer.from([0xcd, 0x01, i]) }));
    const limits: number[] = [];
    const native = {
      get: () => null, sequence: () => 7n, close: () => undefined, commit: () => 8n,
      range: ({ limit, start, startExclusive, end, endInclusive, reverse }: { limit: number; start?: Buffer; startExclusive?: boolean;
        end?: Buffer; endInclusive?: boolean; reverse?: boolean }) => {
        limits.push(limit);
        if (limit > 2) throw new Error('Kasumi range: range exceeds 64 MiB; reduce limit or narrow key bounds');
        const inside = rows.filter(({ key }) => (!start || key.compare(start) > (startExclusive ? 0 : -1)) &&
          (!end || key.compare(end) < (endInclusive ? 1 : 0)));
        return (reverse ? inside.reverse() : inside).slice(0, limit);
      },
    };
    // This binding has no rangePacked: its rows are packed by the adapter into the same layout.
    const db = KasumiStorage.openExisting('/kasumi/fake', { LiveDatabase: { open: () => native } } as unknown as KasumiBinding);
    expect([...db.getRange({ values: false })]).toEqual([0, 1, 2, 3, 4].map((i) => ({ key: ['k', i] })));
    expect([...db.getRange()].map(row => row.value)).toEqual([0, 1, 2, 3, 4].map((i) => 256 + i));
    expect([...db.getRange({ reverse: true })].map(row => row.value)).toEqual([4, 3, 2, 1, 0].map((i) => 256 + i));
    expect(limits.slice(0, 4)).toEqual([128, 64, 32, 16]);
    expect(Math.max(...limits.slice(-3))).toBeLessThanOrEqual(2);
    // A limited range reads only what it may yield: one row, or two pages for three rows from a two-row ceiling.
    limits.length = 0;
    expect([...db.getRange({ limit: 1 })]).toHaveLength(1);
    expect(limits).toEqual([1]);
    limits.length = 0;
    expect([...db.getRange({ limit: 3 })]).toHaveLength(3);
    expect(limits.filter(limit => limit <= 2).reduce((sum, limit) => sum + limit, 0)).toBeLessThanOrEqual(4);
    const failing = KasumiStorage.openExisting('/kasumi/fake', { LiveDatabase: { open: () => ({ ...native,
      range: () => { throw new Error('Kasumi range: storage failure'); } }) } } as unknown as KasumiBinding);
    expect(() => [...failing.getRange()]).toThrow('storage failure');
  });
});
