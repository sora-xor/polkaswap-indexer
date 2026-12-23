import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createRepository } from '../src/repository/factory.js';
import { KasumiRepository, kasumiFenceMarkerPath } from '../src/repository/kasumi.js';
import { KasumiStorage } from '../src/repository/kasumi-storage.js';
import {
  KASUMI_TEST_BINDINGS, MEMORY_KASUMI_MODULE, NATIVE_KASUMI_MODULE, createKasumiDatabase, kasumiConfig, memoryKasumi,
  memoryKasumiBinding,
} from './support/kasumi.js';

import type { AppConfig } from '../src/config.js';
import type { KasumiBinding } from '../src/repository/kasumi-storage.js';

const asset = (id: string) => ({ collection: 'assets' as const, id, blockHeight: 1, timestamp: 2, data: { id } });
const INTERVAL = { durability: { mode: 'interval' as const, syncIntervalMs: 250 } };
const root = fileURLToPath(new URL('..', import.meta.url));

describe('Kasumi writer durability', () => {
  let directory: string;
  let path: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'kasumi-durability-'));
    path = join(directory, 'db');
    createKasumiDatabase(path);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    memoryKasumi.drop(path);
    await rm(directory, { recursive: true, force: true });
  });

  it('makes every commit durable before it returns unless the caller asks otherwise', async () => {
    const open = vi.spyOn(memoryKasumiBinding.LiveDatabase, 'open');
    const db = KasumiStorage.openExisting(path, memoryKasumiBinding);
    // Exactly the call made before durability options existed: the binding's defaults apply.
    expect(open.mock.calls).toEqual([[path]]);
    expect(db.durability).toEqual({ mode: 'commit' });
    for (const value of [1, 2, 3]) {
      await db.put(['k', value], value);
      expect(memoryKasumi.durableSequence(path)).toBe(db.sequence());
      expect(db.durableSequence()).toBe(db.sequence());
    }
    expect(memoryKasumi.powerLoss(path)).toBe(0n);
    const reopened = KasumiStorage.openExisting(path, memoryKasumiBinding);
    expect([...reopened.getRange()].map((row) => row.value)).toEqual([1, 2, 3]);
    reopened.close();
  });

  it('opens with the defaults when the options name them', () => {
    const open = vi.spyOn(memoryKasumiBinding.LiveDatabase, 'open');
    KasumiStorage.openExisting(path, memoryKasumiBinding, { durability: { mode: 'commit' }, walRecovery: 'strict', cacheBytes: 0 }).close();
    expect(open.mock.calls).toEqual([[path]]);
  });

  it('with interval durability, loses on power failure only the commits no synchronization covered, and keeps a prefix', async () => {
    const open = vi.spyOn(memoryKasumiBinding.LiveDatabase, 'open');
    const db = KasumiStorage.openExisting(path, memoryKasumiBinding, INTERVAL);
    // Strict recovery is named, not left to the binding's reading of an absent option.
    expect(open.mock.calls.at(-1)).toEqual([path, { durability: 'interval', syncIntervalMs: 250, recovery: 'strict' }]);
    expect(db.durability).toEqual({ mode: 'interval', syncIntervalMs: 250 });
    await db.put(['k', 1], 1);
    await db.put(['k', 2], 2);
    // Acknowledged, readable, not yet durable.
    expect(db.getSync(['k', 2])).toBe(2);
    expect([db.sequence(), db.durableSequence()]).toEqual([2n, 0n]);
    // The background thread's synchronization, at most the interval after the oldest such commit.
    memoryKasumi.syncDue(path);
    expect(db.durableSequence()).toBe(2n);
    await db.put(['k', 3], 3);
    await db.put(['k', 4], 4);
    expect(memoryKasumi.powerLoss(path)).toBe(2n);

    // The usual outcome: the lost frames are simply absent, and even a strict open starts, without an error, at the
    // older sequence. Nothing in the database says that acknowledged commits are missing.
    const older = KasumiStorage.openExisting(path, memoryKasumiBinding);
    expect(older.sequence()).toBe(2n);
    expect([...older.getRange()].map((row) => row.value)).toEqual([1, 2]);
    older.close();

    // The other outcome: the WAL ends in frames that only partly reached the device. Nothing opens it by default,
    // read-only included, and valid-prefix recovery keeps the same prefix.
    const again = KasumiStorage.openExisting(path, memoryKasumiBinding, INTERVAL);
    await again.put(['k', 3], 3);
    expect(memoryKasumi.powerLoss(path, { tail: 'damaged' })).toBe(1n);
    expect(() => KasumiStorage.openExisting(path, memoryKasumiBinding)).toThrow('invalid WAL frame');
    expect(() => KasumiStorage.openExisting(path, memoryKasumiBinding, INTERVAL)).toThrow('invalid WAL frame');
    expect(() => KasumiStorage.openReadOnly(path, memoryKasumiBinding)).toThrow('invalid WAL frame');
    const recovered = KasumiStorage.openExisting(path, memoryKasumiBinding, { walRecovery: 'valid-prefix' });
    expect(open.mock.calls.at(-1)).toEqual([path, { recovery: 'valid-prefix' }]);
    expect(recovered.durability).toEqual({ mode: 'commit' });
    expect([...recovered.getRange()].map((row) => row.value)).toEqual([1, 2]);
    expect(recovered.sequence()).toBe(2n);
    recovered.close();
    // Recovery is not stored: the next default open finds a sound WAL.
    KasumiStorage.openExisting(path, memoryKasumiBinding).close();
  });

  it('synchronizes on flush and on close, so neither leaves a loss window behind', async () => {
    const db = KasumiStorage.openExisting(path, memoryKasumiBinding, INTERVAL);
    await db.put('a', 1);
    expect(memoryKasumi.durableSequence(path)).toBe(0n);
    await db.flush();
    expect(memoryKasumi.durableSequence(path)).toBe(1n);
    // A flush waits for commits that were queued before it.
    const queued = db.put('b', 2);
    await db.flush();
    await queued;
    expect(memoryKasumi.durableSequence(path)).toBe(2n);
    await db.put('c', 3);
    expect(memoryKasumi.durableSequence(path)).toBe(2n);
    db.close();
    expect(memoryKasumi.durableSequence(path)).toBe(3n);
    expect(memoryKasumi.powerLoss(path)).toBe(0n);
    KasumiStorage.openExisting(path, memoryKasumiBinding).close();
  });

  it('reports a writer as unusable once a background synchronization has failed', async () => {
    const db = KasumiStorage.openExisting(path, memoryKasumiBinding, INTERVAL);
    await db.put('a', 1);
    expect(db.isOpen()).toBe(true);
    memoryKasumi.failNextSync(path, new Error('injected device failure'));
    memoryKasumi.syncDue(path);
    // No call was in flight; the handle is fenced all the same and nothing it acknowledged counts as durable.
    expect(db.isOpen()).toBe(false);
    expect(db.durableSequence()).toBe(0n);
    expect(() => db.getSync('a')).toThrow('WAL synchronization failed: injected device failure');
    await expect(db.put('b', 2)).rejects.toThrow('WAL synchronization failed');
    await expect(db.flush()).rejects.toThrow('WAL synchronization failed');
    // Closing releases the lock and still reports that the last commits were never made durable.
    expect(() => db.close()).toThrow('WAL synchronization failed');
    expect(db.isOpen()).toBe(false);
    KasumiStorage.openExisting(path, memoryKasumiBinding).close();
  });

  it('fails a flush or a close whose synchronization fails instead of reporting durable commits', async () => {
    const flushed = KasumiStorage.openExisting(path, memoryKasumiBinding, INTERVAL);
    await flushed.put('a', 1);
    memoryKasumi.failNextSync(path, new Error('injected flush failure'));
    await expect(flushed.flush()).rejects.toThrow('injected flush failure');
    expect(flushed.isOpen()).toBe(false);
    expect(() => flushed.close()).toThrow('WAL synchronization failed');

    const closed = KasumiStorage.openExisting(path, memoryKasumiBinding, INTERVAL);
    await closed.put('b', 2);
    memoryKasumi.failNextSync(path, new Error('injected close failure'));
    expect(() => closed.close()).toThrow('injected close failure');
    expect(closed.isOpen()).toBe(false);
    // The lock is released either way.
    KasumiStorage.openExisting(path, memoryKasumiBinding).close();
  });

  it('never asks a per-commit writer to synchronize again', async () => {
    const db = KasumiStorage.openExisting(path, memoryKasumiBinding);
    const native = (db as unknown as { native: { sync(): bigint } }).native;
    const sync = vi.spyOn(native, 'sync');
    await db.put('a', 1);
    await db.flush();
    expect(db.isOpen()).toBe(true);
    db.close();
    expect(sync).not.toHaveBeenCalled();
  });

  it.each([
    ['ignores writer options', {}],
    ['has interval durability but no separate recovery option', {
      durability: (value: unknown) => { if (value !== undefined && value !== 'commit' && value !== 'interval') throw invalidArgument('durability must be "commit" or "interval"'); },
    }],
  ])('refuses interval durability with a binding that %s, without opening the database', (_name, checks) => {
    const opened: string[] = [];
    const older = { LiveDatabase: { open: (target: string, options?: Record<string, unknown>) => {
      for (const [name, check] of Object.entries(checks)) check(options?.[name]);
      opened.push(target);
      if (target !== path) throw new Error(`Kasumi open: Not a directory: ${target}`);
      return memoryKasumiBinding.LiveDatabase.open(path);
    } } } as unknown as KasumiBinding;
    expect(() => KasumiStorage.openExisting(path, older, INTERVAL))
      .toThrow('KASUMI_DURABILITY=interval needs a kasumi-live-node build with interval durability, its sync interval and a separate recovery option');
    expect(() => KasumiStorage.openExisting(path, older, { walRecovery: 'valid-prefix' }))
      .toThrow('KASUMI_WAL_RECOVERY=valid-prefix needs a kasumi-live-node build with the recovery option');
    expect(() => KasumiStorage.openExisting(path, older, { cacheBytes: 1 << 20 }))
      .toThrow('KASUMI_READ_CACHE_BYTES needs a kasumi-live-node build with a writer point-read cache');
    // Only the probes ran, against a path that cannot be a database.
    expect(opened.length).toBeGreaterThan(0);
    expect(opened).not.toContain(path);
    // The same binding still opens with the defaults.
    KasumiStorage.openExisting(path, older).close();
  });

  it('treats only a fence error as a fence, and once fenced acknowledges nothing more', async () => {
    const db = KasumiStorage.openExisting(path, memoryKasumiBinding, INTERVAL);
    const native = (db as unknown as { native: { get(key: Buffer): Buffer | null; commit(ops: unknown[]): bigint } }).native;
    const get = native.get.bind(native);
    const commit = vi.spyOn(native, 'commit');
    // An ordinary read error (a level file that cannot be read) leaves the writer usable.
    native.get = () => { throw new Error('Kasumi get: Input/output error (os error 5)'); };
    expect(db.isOpen()).toBe(true);
    native.get = get;
    await db.put('a', 1);
    expect(commit).toHaveBeenCalledTimes(1);
    // A read that meets the native fence fences this handle, and a queued write is then refused here, even though
    // this stand-in native handle would still accept it.
    native.get = () => { throw new Error('Kasumi get: WAL synchronization failed: injected'); };
    expect(() => db.getSync('a')).toThrow('WAL synchronization failed: injected');
    native.get = get;
    expect(db.isOpen()).toBe(false);
    await expect(db.put('b', 2)).rejects.toThrow('Kasumi writer is fenced or closed (a read found the writer fenced');
    expect(commit).toHaveBeenCalledTimes(1);
    await expect(db.flush()).rejects.toThrow('Kasumi writer is fenced or closed');
    db.close();
  });

  it('refuses interval durability with a binding that synchronizes on a schedule of its own', () => {
    const opened: string[] = [];
    // Reads durability and recovery, ignores syncIntervalMs.
    const own = { LiveDatabase: { open: (target: string, options?: Record<string, unknown>) => {
      const { durability, recovery } = options ?? {};
      if (durability !== undefined && durability !== 'commit' && durability !== 'interval') throw invalidArgument('durability must be "commit" or "interval"');
      if (recovery !== undefined && recovery !== 'strict' && recovery !== 'valid-prefix') throw invalidArgument('recovery must be "strict" or "valid-prefix"');
      opened.push(target);
      if (target !== path) throw new Error(`Kasumi open: Not a directory: ${target}`);
      return memoryKasumiBinding.LiveDatabase.open(path, recovery === undefined ? undefined : { recovery } as never);
    } } } as unknown as KasumiBinding;
    expect(() => KasumiStorage.openExisting(path, own, INTERVAL))
      .toThrow('KASUMI_DURABILITY=interval needs a kasumi-live-node build with interval durability, its sync interval and a separate recovery option');
    expect(opened).not.toContain(path);
    // What it does read still works.
    KasumiStorage.openExisting(path, own, { walRecovery: 'valid-prefix' }).close();
    expect(opened).toContain(path);
  });

  it('refuses an interval writer whose build cannot synchronize or report what is durable, before opening the database', () => {
    const opened: string[] = [];
    // Reads every option, but its handles have neither sync() nor durableSequence().
    const binding = { LiveDatabase: { open: (target: string, options?: unknown) => {
      opened.push(target);
      return memoryKasumiBinding.LiveDatabase.open(target, options as never);
    } } } as unknown as KasumiBinding;
    expect(() => KasumiStorage.openExisting(path, binding, INTERVAL)).toThrow('needs a kasumi-live-node build with sync() and durableSequence()');
    // Only the probes ran: neither an open (which could create or recover) nor a lock touched the database.
    expect(opened.length).toBeGreaterThan(0);
    expect(opened).not.toContain(path);
  });

  it.each([
    [{ durability: { mode: 'interval', syncIntervalMs: 0 } }, 'Kasumi sync interval must be an integer from 1 through 600000 ms'],
    [{ durability: { mode: 'interval', syncIntervalMs: 600_001 } }, 'Kasumi sync interval must be an integer'],
    [{ durability: { mode: 'interval', syncIntervalMs: 1.5 } }, 'Kasumi sync interval must be an integer'],
    [{ durability: { mode: 'interval' } }, 'Kasumi sync interval must be an integer'],
    [{ durability: { mode: 'eventually' } }, 'Unsupported Kasumi durability'],
    [{ walRecovery: 'lenient' }, 'Unsupported Kasumi WAL recovery'],
    [{ cacheBytes: -1 }, 'Kasumi read cache bytes must be a non-negative integer'],
    [{ cacheBytes: 1.5 }, 'Kasumi read cache bytes must be a non-negative integer'],
  ])('rejects the writer options %o before opening anything', (options, message) => {
    const open = vi.spyOn(memoryKasumiBinding.LiveDatabase, 'open');
    expect(() => KasumiStorage.openExisting(path, memoryKasumiBinding, options as never)).toThrow(message);
    expect(open).not.toHaveBeenCalled();
  });

  it('passes a read cache budget to writers and read-only handles, and nothing else to a read-only handle', async () => {
    const openWriter = vi.spyOn(memoryKasumiBinding.LiveDatabase, 'open');
    const openReader = vi.spyOn(memoryKasumiBinding.ReadOnlyLiveDatabase!, 'open');
    const writer = KasumiStorage.openExisting(path, memoryKasumiBinding, { cacheBytes: 1 << 20 });
    expect(openWriter.mock.calls.at(-1)).toEqual([path, { cacheBytes: 1 << 20 }]);
    await writer.put('a', 1);
    writer.close();
    const reader = KasumiStorage.openReadOnly(path, memoryKasumiBinding, { cacheBytes: 1 << 20, throughSequence: 1n });
    expect(openReader.mock.calls.at(-1)).toEqual([path, { throughSequence: 1n, cacheBytes: 1 << 20 }]);
    expect(reader.getSync('a')).toBe(1);
    expect(reader.durability).toEqual({ mode: 'commit' });
    reader.close();
    expect(() => KasumiStorage.openReadOnly(path, memoryKasumiBinding, { cacheBytes: -1 })).toThrow('non-negative integer');
    const withoutCache = { ...memoryKasumiBinding, ReadOnlyLiveDatabase: { open: (target: string) => {
      if (target !== path) throw new Error(`Kasumi open: Not a directory: ${target}`);
      return memoryKasumiBinding.ReadOnlyLiveDatabase!.open(target);
    } } } as unknown as KasumiBinding;
    expect(() => KasumiStorage.openReadOnly(path, withoutCache, { cacheBytes: 1 << 20 }))
      .toThrow('KASUMI_READ_CACHE_BYTES needs a kasumi-live-node build with a read-only point-read cache');
    KasumiStorage.openReadOnly(path, withoutCache).close();
  });
});

const invalidArgument = (message: string): Error => Object.assign(new Error(message), { code: 'InvalidArg' });

describe('Kasumi durability in the repository', () => {
  let directory: string;
  let path: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'kasumi-durability-'));
    path = join(directory, 'db');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    memoryKasumi.drop(path);
    await rm(directory, { recursive: true, force: true });
  });

  const config = (overrides: Partial<AppConfig> = {}, create = false): AppConfig => kasumiConfig(path, {
    create, kasumiNativeModule: MEMORY_KASUMI_MODULE, ...overrides,
  }) as AppConfig;
  const interval: Partial<AppConfig> = { kasumiDurability: 'interval', kasumiSyncIntervalMs: 250 };

  it('applies the configured durability and WAL recovery to the combined service writer only', async () => {
    createKasumiDatabase(path);
    const openWriter = vi.spyOn(memoryKasumiBinding.LiveDatabase, 'open');
    const openReader = vi.spyOn(memoryKasumiBinding.ReadOnlyLiveDatabase!, 'open');
    const configured = config({ ...interval, kasumiWalRecovery: 'valid-prefix' });
    const writers = [
      () => createRepository(configured, { kasumiServiceWriter: true }),
      () => createRepository(config(interval), { kasumiServiceWriter: true }),
      () => createRepository(config({ kasumiWalRecovery: 'valid-prefix' }), { kasumiServiceWriter: true }),
      // Everything that is not the combined service: the factory's other callers and every offline command.
      () => createRepository(configured),
      () => createRepository(configured, { kasumiServiceWriter: false }),
      () => new KasumiRepository(configured),
      () => new KasumiRepository(configured, { allowIncompleteMigration: true }),
      () => createRepository(config(), { kasumiServiceWriter: true }),
    ];
    for (const open of writers) {
      const repository = open();
      try { await repository.prepare?.(); } finally { await repository.close(); }
    }
    const calls = openWriter.mock.calls.filter(([target]) => target === path);
    // The WAL is sound, so a valid-prefix writer, having checked it, opens it strictly: nothing it then finds is discarded.
    expect(calls).toEqual([
      [path, { durability: 'interval', syncIntervalMs: 250, recovery: 'strict' }],
      [path, { durability: 'interval', syncIntervalMs: 250, recovery: 'strict' }],
      [path],
      [path], [path], [path], [path], [path],
    ]);
    // Before each valid-prefix open, and only then, a strict read-only open checked whether anything would be discarded.
    expect(openReader.mock.calls).toEqual([[path, { allowIncompleteTail: true }], [path, { allowIncompleteTail: true }]]);
    openReader.mockClear();

    // A read-only repository (the recovery hold, audits, verification, copies) never opens a writer.
    openWriter.mockClear();
    const hold = KasumiRepository.openReadOnly(configured);
    try {
      await hold.prepare();
      // A reader has synchronized nothing: it reports the sequence it sees and no durable watermark.
      const snapshot = hold.metricsSnapshot();
      expect(snapshot).toMatchObject({ kasumi_sync_interval_ms: 0, kasumi_commit_sequence: Number(hold.storageSequence()) });
      expect(snapshot).not.toHaveProperty('kasumi_unsynced_commits');
      expect(snapshot).not.toHaveProperty('kasumi_durable_sequence');
    } finally { await hold.close(); }
    expect(openWriter).not.toHaveBeenCalled();
    expect(openReader.mock.calls).toEqual([[path, { throughSequence: undefined }]]);
  });

  it('creates a missing database with per-commit durability even for an interval service writer', async () => {
    const create = vi.spyOn(memoryKasumiBinding.LiveDatabase, 'create');
    const repository = createRepository(config({ ...interval, kasumiCreateIfMissing: true }), { kasumiServiceWriter: true });
    await repository.close();
    expect(create.mock.calls).toEqual([[path]]);
  });

  it('leaves nothing unsynchronized after prepare, flushWrites or close of an interval service writer', async () => {
    createKasumiDatabase(path);
    const service = createRepository(config(interval), { kasumiServiceWriter: true }) as KasumiRepository;
    expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(new RegExp(String.raw`^Kasumi interval durability is enabled at ${
      ''}commit sequence \d+: a power loss or a failed write-back can lose every acknowledged commit above the last ${
      ''}synchronized sequence\. Kasumi aims to start a synchronization 250 ms after the oldest such commit, a scheduling ${
      ''}target rather than a bound`)));
    await service.prepare();
    expect(service.metricsSnapshot()).toMatchObject({ kasumi_open: 1, kasumi_sync_interval_ms: 250, kasumi_unsynced_commits: 0 });
    await service.upsertMany([asset('a'), asset('b')]);
    await service.upsertMany([asset('c')]);
    expect(await service.get('assets', 'a')).toEqual(asset('a'));
    expect(service.metricsSnapshot()).toMatchObject({ kasumi_unsynced_commits: 2 });
    await service.flushWrites();
    expect(service.metricsSnapshot()).toMatchObject({ kasumi_unsynced_commits: 0 });
    await service.upsertMany([asset('d')]);
    expect(memoryKasumi.durableSequence(path)).toBe(service.storageSequence() - 1n);
    await service.close();
    expect(memoryKasumi.powerLoss(path)).toBe(0n);
    const reopened = new KasumiRepository(config());
    try {
      await reopened.prepare();
      expect((await reopened.list('assets')).map((document) => document.id)).toEqual(['a', 'b', 'c', 'd']);
      expect(reopened.metricsSnapshot()).toMatchObject({ kasumi_sync_interval_ms: 0, kasumi_unsynced_commits: 0 });
    } finally { await reopened.close(); }
  });

  it('after a power loss that cut the WAL at a frame boundary, an interval service writer starts normally at the older sequence', async () => {
    createKasumiDatabase(path);
    const service = createRepository(config(interval), { kasumiServiceWriter: true }) as KasumiRepository;
    await service.prepare();
    await service.upsertMany([asset('a')]);
    await service.flushWrites();
    const durable = service.storageSequence();
    await service.upsertMany([asset('b'), asset('c')]);
    expect(memoryKasumi.powerLoss(path)).toBe(1n);

    // No error: only the logged sequence, compared with what was acknowledged, shows the loss.
    vi.mocked(console.warn).mockClear();
    const restarted = createRepository(config(interval), { kasumiServiceWriter: true }) as KasumiRepository;
    try {
      expect(restarted.storageSequence()).toBe(durable);
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(`Kasumi interval durability is enabled at commit sequence ${durable}:`));
      await restarted.prepare();
      // The lost commit is gone as a whole: neither of its documents survives.
      expect((await restarted.list('assets')).map((document) => document.id)).toEqual(['a']);
    } finally { await restarted.close(); }
  });

  it('after a power loss that left damaged WAL frames, an interval service writer restarts only with explicit recovery', async () => {
    createKasumiDatabase(path);
    const service = createRepository(config(interval), { kasumiServiceWriter: true }) as KasumiRepository;
    await service.prepare();
    await service.upsertMany([asset('a')]);
    await service.flushWrites();
    await service.upsertMany([asset('b'), asset('c')]);
    expect(memoryKasumi.powerLoss(path, { tail: 'damaged' })).toBe(1n);

    expect(() => createRepository(config(interval), { kasumiServiceWriter: true })).toThrow('invalid WAL frame');
    // An offline command never recovers, even with the service's environment.
    expect(() => new KasumiRepository(config({ ...interval, kasumiWalRecovery: 'valid-prefix' }))).toThrow('invalid WAL frame');
    const recovered = createRepository(config({ ...interval, kasumiWalRecovery: 'valid-prefix' }), { kasumiServiceWriter: true }) as KasumiRepository;
    try {
      expect(console.error).toHaveBeenCalledWith(expect.stringMatching(
        /^Kasumi WAL failed a strict read-only check \(.*invalid WAL frame.*\); valid-prefix recovery may have discarded its tail, acknowledged commits included\. The service starts at commit sequence \d+/));
      await recovered.prepare();
      expect((await recovered.list('assets')).map((document) => document.id)).toEqual(['a']);
    } finally { await recovered.close(); }
    // A later start that keeps the setting is told that nothing was discarded.
    vi.mocked(console.warn).mockClear();
    const again = createRepository(config({ kasumiWalRecovery: 'valid-prefix' }), { kasumiServiceWriter: true });
    try {
      expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(
        /^Kasumi opened with strict WAL recovery at commit sequence \d+ although KASUMI_WAL_RECOVERY is valid-prefix: a strict read-only check found no invalid frame/));
    } finally { await again.close(); }
  });

  it('turns unhealthy when a background synchronization fails, and reports the failure when it closes', async () => {
    createKasumiDatabase(path);
    const service = createRepository(config(interval), { kasumiServiceWriter: true }) as KasumiRepository;
    await service.prepare();
    await service.upsertMany([asset('a')]);
    expect(await service.healthCheck()).toBe(true);
    memoryKasumi.failNextSync(path, new Error('injected device failure'));
    memoryKasumi.syncDue(path);
    expect(await service.healthCheck()).toBe(false);
    // Logged once, with how far the writer had committed and how far its addon reported that durable.
    const sequence = service.storageSequence();
    expect(vi.mocked(console.error).mock.calls).toEqual([[`Kasumi writer fenced (a background synchronization failed) at commit ${
      ''}sequence ${sequence}; the addon reported it durable through ${sequence - 1n}. Commits above that may not be on stable ${
      ''}storage; see README "Kasumi write durability" before reopening`]]);
    // A metrics scrape reads nothing else from the fenced handle and never throws: it would take the process down.
    // Its sequences are still reported: the commits above the durable one are the exposure.
    expect(service.metricsSnapshot()).toMatchObject({
      kasumi_open: 0, kasumi_sync_interval_ms: 250, kasumi_unsynced_commits: 1, kasumi_commit_sequence: Number(sequence),
      kasumi_durable_sequence: Number(sequence - 1n), rocksdb_format_version: 0, rocksdb_swap_asset_index_ready: 0,
    });
    // The marker beside the database records the fence, so no supervisor restart can reopen the writer.
    const marker = kasumiFenceMarkerPath(path);
    expect(JSON.parse(readFileSync(marker, 'utf8'))).toMatchObject({
      cause: 'a background synchronization failed', sequence: String(sequence), durable: String(sequence - 1n), path,
    });
    await expect(service.upsertMany([asset('b')])).rejects.toThrow('WAL synchronization failed');
    await expect(service.close()).rejects.toThrow('WAL synchronization failed');
    expect(service.metricsSnapshot()).toMatchObject({ kasumi_open: 0, kasumi_unsynced_commits: 0 });
    expect(console.error).toHaveBeenCalledTimes(1);

    // Every writer refuses while the marker exists, with the default settings too; a read-only open still works.
    for (const reopen of [() => createRepository(config(interval), { kasumiServiceWriter: true }),
      () => createRepository(config(), { kasumiServiceWriter: true }), () => new KasumiRepository(config())]) {
      expect(reopen).toThrow(`Kasumi refuses to open a writer on ${path}: ${marker} records a writer fenced after a failed synchronization`);
    }
    const hold = KasumiRepository.openReadOnly(config());
    await hold.close();
    rmSync(marker);
    await createRepository(config(), { kasumiServiceWriter: true }).close();
  });

  it('logs a synchronization failure that first shows at close with the sequences read before it, and leaves the marker', async () => {
    createKasumiDatabase(path);
    const service = createRepository(config(interval), { kasumiServiceWriter: true }) as KasumiRepository;
    await service.prepare();
    const durable = service.storageSequence();
    await service.upsertMany([asset('a')]);
    await service.upsertMany([asset('b')]);
    memoryKasumi.failNextSync(path, new Error('injected device failure'));
    await expect(service.close()).rejects.toThrow('injected device failure');
    expect(vi.mocked(console.error).mock.calls).toEqual([[`Kasumi writer fenced (the closing synchronization failed) at commit ${
      ''}sequence ${durable + 2n}; the addon reported it durable through ${durable}. Commits above that may not be on stable ${
      ''}storage; see README "Kasumi write durability" before reopening`]]);
    expect(JSON.parse(readFileSync(kasumiFenceMarkerPath(path), 'utf8'))).toMatchObject({
      cause: 'the closing synchronization failed', sequence: String(durable + 2n), durable: String(durable),
    });
  });

  it('writes the fence marker while the failing writer still holds the lock', async () => {
    createKasumiDatabase(path);
    const service = createRepository(config(interval), { kasumiServiceWriter: true }) as KasumiRepository;
    await service.prepare();
    await service.upsertMany([asset('a')]);
    const storage = (service as unknown as { db: { onFence?: (fence: unknown) => void } }).db;
    const write = storage.onFence!;
    let lockedWhenWritten: boolean | undefined;
    storage.onFence = (fence) => {
      // Another writer cannot open the directory yet.
      try { memoryKasumiBinding.LiveDatabase.open(path).close(); lockedWhenWritten = false; } catch { lockedWhenWritten = true; }
      write(fence);
    };
    memoryKasumi.failNextSync(path, new Error('injected device failure'));
    await expect(service.close()).rejects.toThrow('injected device failure');
    expect(lockedWhenWritten).toBe(true);
    expect(existsSync(kasumiFenceMarkerPath(path))).toBe(true);
    expect(() => new KasumiRepository(config())).toThrow('Kasumi refuses to open a writer');
  });

  it('writes the marker as soon as any call meets the fence, before health, metrics, flush or close', async () => {
    createKasumiDatabase(path);
    const service = createRepository(config(interval), { kasumiServiceWriter: true }) as KasumiRepository;
    await service.prepare();
    await service.upsertMany([asset('a')]);
    memoryKasumi.failNextSync(path, new Error('injected device failure'));
    memoryKasumi.syncDue(path);
    await expect(service.upsertMany([asset('a'), asset('b')])).rejects.toThrow('WAL synchronization failed');
    expect(existsSync(kasumiFenceMarkerPath(path))).toBe(true);
    await expect(service.close()).rejects.toThrow('WAL synchronization failed');
  });

  it('refuses a writer whose marker appeared after its first check, once it holds the lock', () => {
    createKasumiDatabase(path);
    const marker = kasumiFenceMarkerPath(path);
    // Another writer is fenced, and writes its marker, while this one is between its check and its open.
    const racing = join(directory, 'racing-binding.cjs');
    writeFileSync(racing, `const memory = require(${JSON.stringify(MEMORY_KASUMI_MODULE)});
const { writeFileSync } = require('node:fs');
module.exports = { ...memory, LiveDatabase: { create: memory.LiveDatabase.create, prototype: memory.LiveDatabase.prototype,
  open(path, options) {
    if (path === ${JSON.stringify(path)}) writeFileSync(${JSON.stringify(marker)}, '{}');
    return memory.LiveDatabase.open(path, options);
  } } };
`);
    expect(() => createRepository({ ...config(), kasumiNativeModule: racing }, { kasumiServiceWriter: true }))
      .toThrow(`Kasumi refuses to open a writer on ${path}: ${marker} records a writer fenced`);
    // It released the lock: a read-only open, which a held writer lock would refuse, succeeds.
    memoryKasumiBinding.ReadOnlyLiveDatabase!.open(path).close();
  });

  it('fences a per-commit writer whose synchronization fails, and no later flush vouches for anything', async () => {
    createKasumiDatabase(path);
    const service = createRepository(config(), { kasumiServiceWriter: true }) as KasumiRepository;
    await service.prepare();
    await service.upsertMany([asset('a')]);
    const acknowledged = service.storageSequence();
    memoryKasumi.failNextSync(path, new Error('injected device failure'));
    await expect(service.upsertMany([asset('b')])).rejects.toThrow('WAL synchronization failed: injected device failure');
    expect(await service.healthCheck()).toBe(false);
    // The failed commit was never acknowledged: the handle's sequence, and its durable sequence, stay where they were.
    expect(vi.mocked(console.error).mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith('Kasumi writer fenced')))
      .toEqual([`Kasumi writer fenced (a commit failed) at commit sequence ${acknowledged}; the addon reported it durable through ${
        acknowledged}. Commits above that may not be on stable storage; see README "Kasumi write durability" before reopening`]);
    // The write queue swallowed the rejection; the flush itself must not report success.
    await expect(service.flushWrites()).rejects.toThrow('Kasumi writer is fenced or closed (a commit failed: Kasumi commit: WAL synchronization failed');
    await expect(service.close()).rejects.toThrow('WAL synchronization failed');
    // The default writes no marker: its restart behaviour is unchanged (README, "Kasumi write durability").
    expect(existsSync(kasumiFenceMarkerPath(path))).toBe(false);
  });

  it('writes no fence marker for a per-commit writer, whose settings are unchanged', async () => {
    createKasumiDatabase(path);
    const service = createRepository(config(), { kasumiServiceWriter: true }) as KasumiRepository;
    try {
      expect((service as unknown as { db: { onFence?: unknown } }).db.onFence).toBeUndefined();
    } finally { await service.close(); }
    expect(existsSync(kasumiFenceMarkerPath(path))).toBe(false);
  });

  it('refuses an option the binding cannot honour before it creates a missing database', () => {
    // A build from before the options: open ignores its second argument.
    const older = join(directory, 'older-binding.cjs');
    writeFileSync(older, `const memory = require(${JSON.stringify(MEMORY_KASUMI_MODULE)});
module.exports = { ...memory, LiveDatabase: { create: (path) => memory.LiveDatabase.create(path), open: (path) => memory.LiveDatabase.open(path) } };
`);
    const configured = { ...config({ ...interval, kasumiCreateIfMissing: true }), kasumiNativeModule: older };
    expect(() => createRepository(configured, { kasumiServiceWriter: true }))
      .toThrow('KASUMI_DURABILITY=interval needs a kasumi-live-node build with interval durability, its sync interval and a separate recovery option');
    expect(statSync(path, { throwIfNoEntry: false })).toBeUndefined();
    // The same build still creates and opens a database with the defaults.
    return createRepository({ ...config({}, true), kasumiNativeModule: older }, { kasumiServiceWriter: true }).close();
  });
});

describe('Kasumi durability defaults in the shipped repository', () => {
  // The environment names, the configuration fields, and the binding's own option values.
  const settings = new RegExp(['KASUMI_DURABILITY', 'KASUMI_SYNC_INTERVAL_MS', 'KASUMI_WAL_RECOVERY', 'kasumiDurability',
    'kasumiSyncIntervalMs', 'kasumiWalRecovery', 'walRecovery', String.raw`\bserviceWriter\b`,
    String.raw`durability\W{1,4}interval`, String.raw`recovery\W{1,4}valid-prefix`, 'syncIntervalMs'].join('|'));
  const files = (start: string): string[] => {
    const full = join(root, start);
    if (!statSync(full, { throwIfNoEntry: false })) return [];
    if (statSync(full).isFile()) return [start];
    return readdirSync(full, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile()).map((entry) => relative(root, join(entry.parentPath, entry.name)));
  };

  it('ships no configuration, Compose file, image, launcher, workflow or script that selects a durability', () => {
    // Every Compose file at the root, not only the two known today.
    const compose = readdirSync(root).filter((name) => /^(docker-)?compose[\w.-]*\.ya?ml$/.test(name));
    expect(compose).toEqual(expect.arrayContaining(['docker-compose.yml', 'docker-compose.production.yml']));
    const shipped = ['Dockerfile', ...compose, '.env.example', 'package.json',
      'ops', 'scripts', 'config', '.github'].flatMap(files);
    expect(shipped).toEqual(expect.arrayContaining(['Dockerfile', 'docker-compose.yml', 'ops/run-combined.sh', 'ops/run-pi-supervised.sh']));
    expect(shipped.filter((file) => settings.test(readFileSync(join(root, file), 'utf8')))).toEqual([]);
  });

  it('runs no interval-durability phase in the benchmark unless --interval-phases asks for it', async () => {
    const { roundPlan } = await import(pathToFileURL(join(root, 'docs/benchmarks/kasumi-vs-rocksdb.mjs')).href) as {
      roundPlan(input: Record<string, unknown>): Record<string, string[]>;
    };
    const engines = (intervalPhases: boolean) => [0, 1, 2].flatMap((round) => Object.values(roundPlan({
      round, hasKasumiRelease: true, addonHasIntervalDurability: true, intervalPhases })).flat());
    const interval = (names: string[]) => names.filter((name) => name.startsWith('kasumi-interval') || name === 'kasumi-ordered');
    expect(interval(engines(false))).toEqual([]);
    expect([...new Set(interval(engines(true)))].sort()).toEqual(['kasumi-interval', 'kasumi-ordered']);
  });

  it('lets only the combined entry point ask for the service writer, and only the factory grant it', () => {
    const sources = files('src').filter((file) => file.endsWith('.ts'));
    const mentioning = (pattern: RegExp) => sources.filter((file) => pattern.test(readFileSync(join(root, file), 'utf8'))).sort();
    expect(mentioning(/kasumiServiceWriter:\s*true/)).toEqual(['src/combined.ts']);
    expect(mentioning(/\bserviceWriter:/)).toEqual(['src/repository/factory.ts']);
    // Durability and recovery reach the binding through the repository's service writer options and nowhere else.
    expect(mentioning(/kasumiDurability|kasumiWalRecovery|kasumiSyncIntervalMs/)).toEqual(['src/config.ts', 'src/repository/kasumi.ts']);
    expect(mentioning(/walRecovery|durability:\s*\{/)).toEqual(['src/repository/kasumi-storage.ts', 'src/repository/kasumi.ts']);
    // The binding's option values are written in the adapter alone.
    expect(mentioning(/durability\W{1,4}interval|recovery\W{1,4}valid-prefix|syncIntervalMs/))
      .toEqual(['src/repository/kasumi-storage.ts', 'src/repository/kasumi.ts']);
  });
});

describe.skipIf(!NATIVE_KASUMI_MODULE)('Kasumi writer durability (native binding)', () => {
  let directory: string;
  let path: string;
  const native = () => createRequire(import.meta.url)(NATIVE_KASUMI_MODULE!) as KasumiBinding;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'kasumi-durability-native-'));
    path = join(directory, 'db');
    native().LiveDatabase.create!(path).close();
  });
  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

  /**
   * An interval writer in a child process commits `durable` values, synchronizes, records its WAL sizes, commits
   * `lost` more and is killed with SIGKILL (no close, so no synchronization). Cutting each WAL back to its recorded
   * size then leaves what a power loss that dropped the unsynchronized frames leaves.
   */
  const writeThenLosePower = (durable: number[], lost: number[]): { sequence: bigint; durable: bigint; sizes: Record<string, number> } => {
    const report = join(directory, 'child.json');
    const child = spawnSync(process.execPath, ['-e', `
      const fs = require('node:fs'), { join } = require('node:path');
      const [addon, path, report, durable, lost] = process.argv.slice(1);
      const db = require(addon).LiveDatabase.open(path, { durability: 'interval', syncIntervalMs: 600000, recovery: 'strict' });
      const put = (k) => db.commit([{ key: Buffer.from([k]), value: Buffer.from([k]) }]);
      for (const k of JSON.parse(durable)) put(k);
      db.sync();
      const wal = () => fs.readdirSync(path).filter((n) => /-wal-\\d+-\\d+$/.test(n));
      const sizes = Object.fromEntries(wal().map((n) => [n, fs.statSync(join(path, n)).size]));
      const durableSequence = String(db.durableSequence());
      for (const k of JSON.parse(lost)) put(k);
      fs.writeFileSync(report, JSON.stringify({ sequence: String(db.sequence()), durable: durableSequence, sizes,
        after: wal() }));
      process.kill(process.pid, 'SIGKILL');
    `, NATIVE_KASUMI_MODULE!, path, report, JSON.stringify(durable), JSON.stringify(lost)], { encoding: 'utf8' });
    expect(child.signal).toBe('SIGKILL');
    const result = JSON.parse(readFileSync(report, 'utf8')) as { sequence: string; durable: string; sizes: Record<string, number>; after: string[] };
    // No WAL file was started after the synchronization, so its size is the frame boundary of the durable prefix.
    expect(Object.keys(result.sizes).length).toBeGreaterThan(0);
    expect(result.after.sort()).toEqual(Object.keys(result.sizes).sort());
    for (const [name, size] of Object.entries(result.sizes)) {
      expect(statSync(join(path, name)).size).toBeGreaterThan(size);
      truncateSync(join(path, name), size);
    }
    return { sequence: BigInt(result.sequence), durable: BigInt(result.durable), sizes: result.sizes };
  };

  it('after a power loss, a strict open starts at the older durable sequence without an error, or refuses a damaged tail', () => {
    const first = writeThenLosePower([1, 2], [3, 4]);
    expect(first.sequence - first.durable).toBe(2n);
    // The frames are simply absent: nothing tells a strict open that acknowledged commits are missing.
    const strict = KasumiStorage.openExisting(path, NATIVE_KASUMI_MODULE);
    expect(strict.sequence()).toBe(first.durable);
    strict.close();
    const reader = native().ReadOnlyLiveDatabase!.open(path);
    expect([reader.get(Buffer.from([2])), reader.get(Buffer.from([3]))]).toEqual([Buffer.from([2]), null]);
    reader.close();

    // Frames that reached the device only as zeros: strict and read-only opens refuse, valid-prefix keeps the prefix.
    const second = writeThenLosePower([5], [6, 7]);
    for (const name of Object.keys(second.sizes)) appendFileSync(join(path, name), Buffer.alloc(4096));
    expect(() => KasumiStorage.openExisting(path, NATIVE_KASUMI_MODULE)).toThrow('WAL frame header checksum or sequence mismatch');
    expect(() => KasumiStorage.openReadOnly(path, NATIVE_KASUMI_MODULE, { allowIncompleteTail: true }))
      .toThrow('WAL frame header checksum or sequence mismatch');
    const recovered = KasumiStorage.openExisting(path, NATIVE_KASUMI_MODULE, { walRecovery: 'valid-prefix' });
    expect(recovered.sequence()).toBe(second.durable);
    recovered.close();
    // The truncation is permanent: the next strict open finds a sound WAL at the same sequence.
    const after = KasumiStorage.openExisting(path, NATIVE_KASUMI_MODULE);
    expect(after.sequence()).toBe(second.durable);
    after.close();
  });

  it('returns the same results from a writer with a read cache across overwrites, deletes and checkpoints', async () => {
    const key = (n: number) => Buffer.from([n]);
    type Checkpointing = ReturnType<KasumiBinding['LiveDatabase']['open']> & { checkpoint(): void };
    const cached = native().LiveDatabase.open(path, { cacheBytes: 1 << 20 }) as Checkpointing;
    try {
      cached.commit([{ key: key(1), value: Buffer.from('one') }, { key: key(2), value: Buffer.from('two') }]);
      cached.checkpoint();
      // Both now come from the levels, through the cache.
      expect([cached.get(key(1)), cached.get(key(2))]).toEqual([Buffer.from('one'), Buffer.from('two')]);
      cached.commit([{ key: key(1), value: Buffer.from('uno') }, { key: key(2) }]);
      expect([cached.get(key(1)), cached.get(key(2))]).toEqual([Buffer.from('uno'), null]);
      cached.checkpoint();
      expect([cached.get(key(1)), cached.get(key(2))]).toEqual([Buffer.from('uno'), null]);
      cached.commit([{ key: key(2), value: Buffer.from('dos') }]);
      expect([cached.get(key(1)), cached.get(key(2))]).toEqual([Buffer.from('uno'), Buffer.from('dos')]);
    } finally { cached.close(); }
    // Through the adapter, and against read-only handles with and without the cache.
    const db = KasumiStorage.openExisting(path, NATIVE_KASUMI_MODULE, { cacheBytes: 1 << 20 });
    await db.put('a', 1);
    expect(db.getSync('a')).toBe(1);
    await db.put('a', 2);
    expect(db.getSync('a')).toBe(2);
    await db.transaction(async (tx) => { await tx.remove('a'); });
    expect(db.getSync('a')).toBeUndefined();
    db.close();
    for (const cacheBytes of [0, 1 << 20]) {
      const reader = native().ReadOnlyLiveDatabase!.open(path, { cacheBytes });
      try {
        expect([reader.get(key(1)), reader.get(key(2)), reader.get(key(1))]).toEqual([Buffer.from('uno'), Buffer.from('dos'), Buffer.from('uno')]);
      } finally { reader.close(); }
    }
  });

  it('holds interval commits back from the device until a flush or the interval, and per-commit ones never', async () => {
    const strict = KasumiStorage.openExisting(path, NATIVE_KASUMI_MODULE);
    await strict.put('a', 1);
    expect(strict.durability).toEqual({ mode: 'commit' });
    expect(strict.durableSequence()).toBe(strict.sequence());
    strict.close();

    // Ten minutes: no background synchronization can run during this test.
    const slow = KasumiStorage.openExisting(path, NATIVE_KASUMI_MODULE, { durability: { mode: 'interval', syncIntervalMs: 600_000 } });
    const before = slow.sequence();
    await slow.put('b', 2);
    await slow.put('c', 3);
    expect(slow.getSync('c')).toBe(3);
    expect([slow.sequence(), slow.durableSequence()]).toEqual([before + 2n, before]);
    expect(slow.isOpen()).toBe(true);
    await slow.flush();
    expect(slow.durableSequence()).toBe(before + 2n);
    await slow.put('d', 4);
    expect(slow.durableSequence()).toBe(before + 2n);
    slow.close();

    const fast = KasumiStorage.openExisting(path, NATIVE_KASUMI_MODULE, { durability: { mode: 'interval', syncIntervalMs: 20 } });
    expect([fast.getSync('b'), fast.getSync('c'), fast.getSync('d')]).toEqual([2, 3, 4]);
    await fast.put('e', 5);
    const target = fast.sequence();
    const deadline = Date.now() + 120_000;
    while (fast.durableSequence() < target && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fast.durableSequence()).toBe(target);
    fast.close();

    const reader = KasumiStorage.openReadOnly(path, NATIVE_KASUMI_MODULE, { cacheBytes: 1 << 20 });
    expect([...reader.getRange()].map((row) => row.value)).toEqual([1, 2, 3, 4, 5]);
    expect(reader.getSync('e')).toBe(5);
    reader.close();
    const recovered = KasumiStorage.openExisting(path, NATIVE_KASUMI_MODULE, { walRecovery: 'valid-prefix', cacheBytes: 1 << 20 });
    expect(recovered.getSync('e')).toBe(5);
    expect(recovered.sequence()).toBe(target);
    recovered.close();
  });
});

describe.each(KASUMI_TEST_BINDINGS)('Kasumi interval service writer (%s binding)', (_name, addon) => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'kasumi-durability-'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(async () => { vi.restoreAllMocks(); await rm(directory, { recursive: true, force: true }); });

  const config = (interval: boolean, create: boolean): AppConfig => kasumiConfig(join(directory, 'db'), {
    create, kasumiNativeModule: addon, ...(interval ? { kasumiDurability: 'interval', kasumiSyncIntervalMs: 250 } : {}),
  }) as AppConfig;

  it('writes through an interval-durability service writer, and close() leaves the commits readable', async () => {
    const service = createRepository(config(true, true), { kasumiServiceWriter: true }) as KasumiRepository;
    try {
      await service.prepare();
      await service.upsertMany([asset('a'), asset('b')]);
      expect(await service.get('assets', 'a')).toEqual(asset('a'));
      expect(service.metricsSnapshot()).toMatchObject({ kasumi_sync_interval_ms: 250 });
    } finally { await service.close(); }
    const reopened = new KasumiRepository(config(false, false));
    try {
      await reopened.prepare();
      expect(await reopened.list('assets')).toEqual([asset('a'), asset('b')]);
    } finally { await reopened.close(); }
  });
});
