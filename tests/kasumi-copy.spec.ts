import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readConfig } from '../src/config.js';
import { KasumiRepository } from '../src/repository/kasumi.js';
import type { KasumiBinding } from '../src/repository/kasumi-storage.js';
import { copyKasumiDatabase, kasumiStateDigest, runKasumiCopyCli } from '../src/scripts/kasumi-copy.js';
import { KASUMI_TEST_BINDINGS, MEMORY_KASUMI_MODULE, NATIVE_KASUMI_MODULE } from './support/kasumi.js';


describe.each(KASUMI_TEST_BINDINGS)('verified Kasumi copies for backup and restore (%s binding)', (_name, addon) => {
  let root: string;
  let source: string;
  const binding = () => createRequire(import.meta.url)(addon) as KasumiBinding;
  const config = (path: string) => ({ ...readConfig(), storageEngine: 'kasumi' as const, kasumiPath: path, kasumiNativeModule: addon });

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'pi-kasumi-copy-')));
    source = join(root, 'live');
    binding().LiveDatabase.create!(source).close();
    const repository = new KasumiRepository(config(source));
    try {
      await repository.prepare();
      await repository.upsertMany(Array.from({ length: 40 }, (_, i) => ({ collection: 'networkSnapshots' as const, id: `block-${i}`,
        blockHeight: i, timestamp: 1_000 + i, data: { id: `block-${i}`, type: 'BLOCK', blockHeight: i, timestamp: 1_000 + i, fees: `${i}.5` } })));
      await repository.deleteMany('networkSnapshots', ['block-3']);
    } finally { await repository.close(); }
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('copies every file of a stopped database and proves the copy holds the same ordered state', async () => {
    const backup = join(root, 'backup');
    const receipt = await copyKasumiDatabase(source, backup, addon);
    expect(receipt).toMatchObject({ schema: 'polkaswap-indexer-kasumi-copy-v1', source, destination: backup });
    expect(receipt.files.map((file) => file.name)).toEqual(readdirSync(source).sort());
    expect(receipt.files.map((file) => file.name)).toContain('MANIFEST');
    expect(statSync(backup).mode & 0o777).toBe(0o700);
    // An independent digest of the copy, in kasumi-live-transfer's state format.
    const copy = binding().LiveDatabase.open(backup);
    try {
      const hash = createHash('sha256');
      const length = Buffer.alloc(4);
      const rows = copy.range({ limit: 4096 });
      for (const { key, value } of rows) {
        length.writeUInt32BE(key.length); hash.update(length).update(key);
        length.writeUInt32BE(value.length); hash.update(length).update(value);
      }
      expect(receipt.rows).toBe(rows.length);
      expect(receipt.stateSha256).toBe(hash.digest('hex'));
      expect(receipt.sequence).toBe(copy.sequence().toString());
      expect(kasumiStateDigest(copy)).toEqual({ rows: receipt.rows, logicalBytes: receipt.logicalBytes, stateSha256: receipt.stateSha256 });
    } finally { copy.close(); }
    // No staging directory is left beside the published copy.
    expect(readdirSync(root).filter((name) => name.includes('.partial-'))).toEqual([]);
    // Restore: copy the pinned backup (checked against its own receipt) to a new path and serve it.
    const restored = join(root, 'restored');
    const restore = await copyKasumiDatabase(backup, restored, addon, receipt);
    expect(restore.stateSha256).toBe(receipt.stateSha256);
    const repository = KasumiRepository.openReadOnly(config(restored));
    try {
      await repository.prepare();
      await repository.validateCompactIndexes();
      expect((await repository.list('networkSnapshots')).map((row) => row.id)).not.toContain('block-3');
      expect((await repository.get('networkSnapshots', 'block-39'))?.data.fees).toBe('39.5');
    } finally { await repository.close(); }
  });

  it('refuses a running writer, existing or overlapping destinations and non-database sources', async () => {
    const writer = binding().LiveDatabase.open(source);
    try {
      await expect(copyKasumiDatabase(source, join(root, 'busy'), addon)).rejects.toThrow();
    } finally { writer.close(); }
    expect(existsSync(join(root, 'busy'))).toBe(false);
    mkdirSync(join(root, 'taken'));
    await expect(copyKasumiDatabase(source, join(root, 'taken'), addon)).rejects.toThrow();
    expect(readdirSync(join(root, 'taken'))).toEqual([]);
    await expect(copyKasumiDatabase(source, join(source, 'inside'), addon)).rejects.toThrow('source and destination must be disjoint');
    await expect(copyKasumiDatabase(source, `${source}/..backup`, addon)).rejects.toThrow('source and destination must be disjoint');
    expect(readdirSync(source)).not.toContain('..backup');
    await expect(copyKasumiDatabase('relative/live', join(root, 'x'), addon)).rejects.toThrow('absolute normalized path');
    await expect(copyKasumiDatabase(source, 'relative/x', addon)).rejects.toThrow('absolute normalized path');
    await expect(copyKasumiDatabase(source, join(root, 'missing-parent', 'x'), addon)).rejects.toThrow();
    symlinkSync(source, join(root, 'alias'));
    await expect(copyKasumiDatabase(join(root, 'alias'), join(root, 'y'), addon)).rejects.toThrow('must be a real directory');
    const notDatabase = join(root, 'plain');
    mkdirSync(notDatabase);
    writeFileSync(join(notDatabase, 'file'), 'x');
    await expect(copyKasumiDatabase(notDatabase, join(root, 'z'), addon)).rejects.toThrow();
    expect(existsSync(join(root, 'z'))).toBe(false);
    const writerOnly = { LiveDatabase: binding().LiveDatabase } as KasumiBinding;
    await expect(copyKasumiDatabase(source, join(root, 'w'), writerOnly)).rejects.toThrow('has no ReadOnlyLiveDatabase');
  });
});

describe('Kasumi state digest paging', () => {
  it('retries a page that exceeds the native 64 MiB limit with fewer rows and keeps the digest', () => {
    const rows = Array.from({ length: 5 }, (_, i) => ({ key: Buffer.from([i]), value: Buffer.from([i, i]) }));
    const page = (limit: number, start?: Buffer) => rows.filter(({ key }) => !start || key.compare(start) > 0).slice(0, limit);
    const reference = kasumiStateDigest({ range: ({ limit, start }) => page(limit, start) });
    const limits: number[] = [];
    const limited = kasumiStateDigest({ range: ({ limit, start }) => {
      limits.push(limit);
      if (limit > 2) throw new Error('Kasumi range: range exceeds 64 MiB; reduce limit or narrow key bounds');
      return page(limit, start);
    } });
    expect(limited).toEqual(reference);
    expect(reference).toMatchObject({ rows: 5, logicalBytes: 15 });
    expect(Math.max(...limits.slice(-3))).toBeLessThanOrEqual(2);
    expect(() => kasumiStateDigest({ range: () => { throw new Error('Kasumi range: storage failure'); } })).toThrow('storage failure');
  });
});

describe('restoring only the pinned backup', () => {
  it('refuses a backup whose files, sequence or state differ from its receipt and leaves no destination', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'pi-kasumi-restore-')));
    try {
      const binding = createRequire(import.meta.url)(MEMORY_KASUMI_MODULE) as KasumiBinding;
      const live = join(root, 'live');
      const db = binding.LiveDatabase.create!(live);
      try { db.commit([{ key: Buffer.from('a'), value: Buffer.from('1') }]); } finally { db.close(); }
      const backup = join(root, 'backup');
      const receipt = await copyKasumiDatabase(live, backup, MEMORY_KASUMI_MODULE);
      // A receipt for another directory, then a backup changed after its receipt was issued.
      await expect(copyKasumiDatabase(live, join(root, 'r1'), MEMORY_KASUMI_MODULE, receipt))
        .rejects.toThrow('the expected receipt does not describe this source');
      const changed = binding.LiveDatabase.open(backup);
      try { changed.commit([{ key: Buffer.from('b'), value: Buffer.from('2') }]); } finally { changed.close(); }
      await expect(copyKasumiDatabase(backup, join(root, 'r2'), MEMORY_KASUMI_MODULE, receipt))
        .rejects.toThrow('the source sequence differs from its receipt');
      await expect(copyKasumiDatabase(backup, join(root, 'r3'), MEMORY_KASUMI_MODULE, { ...receipt, sequence: '2' }))
        .rejects.toThrow('the source files differ from their receipt');
      // A complete receipt whose files and sequence match but whose state digest differs.
      const fresh = join(root, 'fresh');
      const pinned = await copyKasumiDatabase(backup, fresh, MEMORY_KASUMI_MODULE);
      await expect(copyKasumiDatabase(fresh, join(root, 'r4'), MEMORY_KASUMI_MODULE, { ...pinned, stateSha256: 'f'.repeat(64) }))
        .rejects.toThrow('the source key/value state differs from its receipt');
      // Falsey or partial receipts are refused before any database is opened.
      for (const invalid of [null, false, 0, '', {}, { ...pinned, files: [] }, { ...pinned, rows: -1 }]) {
        await expect(copyKasumiDatabase(fresh, join(root, 'r5'), MEMORY_KASUMI_MODULE, invalid as never))
          .rejects.toThrow('the expected receipt is not a complete copy receipt');
      }
      // Field order inside a pin does not matter.
      const reordered = { ...pinned, files: pinned.files.map(({ name, bytes, sha256 }) => ({ sha256, bytes, name })) };
      await expect(copyKasumiDatabase(fresh, join(root, 'r6'), MEMORY_KASUMI_MODULE, reordered)).resolves.toMatchObject({ rows: pinned.rows });
      expect(readdirSync(root).sort()).toEqual(['backup', 'fresh', 'live', 'r6']);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('kasumi-copy command line', () => {
  it('backs up, then restores only from a regular receipt file, refusing malformed invocations first', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'pi-kasumi-copy-cli-')));
    try {
      const binding = createRequire(import.meta.url)(MEMORY_KASUMI_MODULE) as KasumiBinding;
      const live = join(root, 'live');
      const db = binding.LiveDatabase.create!(live);
      try { db.commit([{ key: Buffer.from('a'), value: Buffer.from('1') }]); } finally { db.close(); }
      for (const args of [[], ['backup', live], ['backup', live, join(root, 'b'), 'extra'], ['restore', live, join(root, 'b')],
        ['copy', live, join(root, 'b')], ['restore', live, join(root, 'b'), 'r.json', 'extra']]) {
        await expect(runKasumiCopyCli(args, MEMORY_KASUMI_MODULE)).rejects.toThrow('usage: kasumi-copy.js');
      }
      const backup = join(root, 'backup');
      const receipt = await runKasumiCopyCli(['backup', live, backup], MEMORY_KASUMI_MODULE);
      const receiptFile = join(root, 'backup.receipt.json');
      writeFileSync(receiptFile, JSON.stringify(receipt));
      await expect(runKasumiCopyCli(['restore', backup, join(root, 'r1'), 'relative.json'], MEMORY_KASUMI_MODULE))
        .rejects.toThrow('the receipt path must be absolute');
      symlinkSync(receiptFile, join(root, 'alias.json'));
      await expect(runKasumiCopyCli(['restore', backup, join(root, 'r1'), join(root, 'alias.json')], MEMORY_KASUMI_MODULE))
        .rejects.toThrow('the receipt must be a regular file');
      writeFileSync(join(root, 'null.json'), 'null');
      await expect(runKasumiCopyCli(['restore', backup, join(root, 'r1'), join(root, 'null.json')], MEMORY_KASUMI_MODULE))
        .rejects.toThrow('not a complete copy receipt');
      const restored = await runKasumiCopyCli(['restore', backup, join(root, 'restored'), receiptFile], MEMORY_KASUMI_MODULE);
      expect(restored.stateSha256).toBe(receipt.stateSha256);
      // A database directory holding anything but regular single-link files is refused.
      mkdirSync(join(live, 'nested'));
      await expect(runKasumiCopyCli(['backup', live, join(root, 'b2')], MEMORY_KASUMI_MODULE)).rejects.toThrow('not a regular single-link file');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

