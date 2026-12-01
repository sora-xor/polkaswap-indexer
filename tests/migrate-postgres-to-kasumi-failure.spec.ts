import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readConfig } from '../src/config.js';
import { KasumiRepository } from '../src/repository/kasumi.js';
import { runPostgresToKasumiMigration } from '../src/scripts/migrate-postgres-to-kasumi.js';
import {
  acquireMigrationProcessLock,
  beginChangeCaptureSeal,
  capturedChangeHash,
  captureSentinelHash,
  installChangeCapture,
  readChangeCaptureDescriptor,
  recordCutoverReceipt,
  releaseMigrationProcessLock,
} from '../src/scripts/postgres-kasumi-capture.js';
import { POSTGRES_KASUMI_MIGRATION_STATE_KEY } from '../src/scripts/kasumi-migration-state.js';

import { KasumiStorage } from '../src/repository/kasumi-storage.js';
import { createKasumiDatabase, kasumiEnvironment, MEMORY_KASUMI_MODULE, memoryKasumi } from './support/kasumi.js';

import type { IndexerDocument } from '../src/repository/types.js';
import type { ChangeCaptureDescriptor, ChangeCaptureSeal } from '../src/scripts/postgres-kasumi-capture.js';
import type { PostgresKasumiMigrationState, ValidatedCapturedChange } from '../src/scripts/kasumi-migration-state.js';

vi.mock('../src/scripts/postgres-kasumi-capture.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/scripts/postgres-kasumi-capture.js')>(),
  acquireMigrationProcessLock: vi.fn(),
  beginChangeCaptureSeal: vi.fn(),
  installChangeCapture: vi.fn(),
  readChangeCaptureDescriptor: vi.fn(),
  recordCutoverReceipt: vi.fn(),
  releaseMigrationProcessLock: vi.fn(),
}));

const SOURCE_ID = '11111111-1111-4111-8111-111111111111';
const descriptor = (): ChangeCaptureDescriptor => ({
  version: 1, sourceId: SOURCE_ID, sourceDatabaseIdentity: 'a'.repeat(64),
  headSeq: '0', headHash: captureSentinelHash(SOURCE_ID), sealed: false,
  sealedSeq: null, sealedHash: null, cutoverRunId: null, cutoverDestinationId: null,
  cutoverSeq: null, cutoverHash: null,
});

describe('migration failure and resume with Kasumi storage', () => {
  let temporary: string;
  let destination: string;
  let source: IndexerDocument[];
  let capture: ChangeCaptureDescriptor;
  let changes: ValidatedCapturedChange[];
  let failure: Error;
  let failExportAfterBatches: number | null;
  let failReplayAfterBatches: number | null;
  let exportBatches: number;
  let replayBatches: number;
  let exportCursors: Array<{ collection: string; id: string }>;
  let replayCursors: string[];

  const sourceRow = (document: IndexerDocument) => ({ collection: document.collection, id: document.id,
    blockHeight: String(document.blockHeight), timestamp: String(document.timestamp),
    dataText: JSON.stringify(document.data) });
  const result = <T>(rows: T[]) => ({ rows, rowCount: rows.length });

  beforeEach(async () => {
    temporary = await mkdtemp(join(tmpdir(), 'polkaswap-migration-failure-'));
    destination = join(temporary, 'destination.kasumi');
    // The migration creates its missing destination itself.
    for (const [name, value] of Object.entries(kasumiEnvironment(destination, false))) vi.stubEnv(name, value);
    vi.stubEnv('KASUMI_DOCUMENT_CACHE_MAX', '0');
    vi.stubEnv('KASUMI_DOCUMENT_CACHE_MAX_BYTES', '0');
    vi.stubEnv('KASUMI_MIGRATION_FOLLOW', 'false');
    vi.stubEnv('KASUMI_MIGRATION_BATCH_SIZE', '2');
    vi.stubEnv('KASUMI_CHANGE_REPLAY_BATCH_SIZE', '1');
    vi.stubEnv('DATABASE_URL', 'postgres://mock-only@127.0.0.1:1/no-connection');
    source = ['a', 'b', 'c', 'd', 'e', 'f'].map(id => ({
      collection: 'assets', id, blockHeight: 10, timestamp: 20,
      data: { id, transactionCount: '17', volumeDayUSD: '1000000000000000000.001' },
    }));
    capture = descriptor(); changes = []; failure = new Error('simulated source read failure');
    failExportAfterBatches = null; failReplayAfterBatches = null;
    exportBatches = 0; replayBatches = 0; exportCursors = []; replayCursors = [];
    const client = {
      query: async (sql: string, arguments_: unknown[] = []) => {
        if (/^(begin|commit|rollback)/.test(sql)) return result([]);
        if (sql.includes('estimatedBytes') && sql.includes('from indexer_documents')) {
          const collection = String(arguments_[0]), id = String(arguments_[1]);
          exportCursors.push({ collection, id });
          if (failExportAfterBatches !== null && exportBatches === failExportAfterBatches) {
            failExportAfterBatches = null; throw failure;
          }
          exportBatches += 1;
          return result(source.filter(document => document.collection > collection ||
            (document.collection === collection && document.id > id))
            .slice(0, Number(arguments_[2])).map(document => ({ collection: document.collection,
              id: document.id, estimatedBytes: '5000' })));
        }
        if (sql.includes('document.data::text')) {
          const collections = arguments_[0] as string[], ids = arguments_[1] as string[];
          return result(ids.map((id, index) => sourceRow(source.find(document => document.collection === collections[index] && document.id === id)!)));
        }
        if (sql.includes('estimatedBytes') && sql.includes('rocksdb_changes')) {
          const after = String(arguments_[0]); replayCursors.push(after);
          if (failReplayAfterBatches !== null && replayBatches === failReplayAfterBatches) {
            failReplayAfterBatches = null; throw failure;
          }
          replayBatches += 1;
          return result(changes.filter(change => BigInt(change.seq) > BigInt(after) &&
            (arguments_[2] === null || BigInt(change.seq) <= BigInt(String(arguments_[2]))))
            .slice(0, Number(arguments_[1])).map(change => ({ seq: change.seq, estimatedBytes: '5000' })));
        }
        if (sql.includes('from polkaswap_indexer_migration.rocksdb_changes')) {
          return result(changes.filter(change => BigInt(change.seq) > BigInt(String(arguments_[0])) &&
            BigInt(change.seq) <= BigInt(String(arguments_[1]))).map(change => ({ ...change })));
        }
        if (sql.includes('count(*)::text')) {
          return result([{ count: String(source.filter(document => document.collection === arguments_[0]).length) }]);
        }
        if (sql.includes('data::text as "dataText"') && sql.includes('order by id collate "C"')) {
          return result(source.filter(document => document.collection === arguments_[0] &&
            (arguments_[1] === null || document.id > String(arguments_[1])))
            .slice(0, Number(arguments_[2])).map(sourceRow));
        }
        throw new Error(`Unexpected simulated PostgreSQL query: ${sql}`);
      },
      release: vi.fn(),
    } as unknown as pg.PoolClient;
    // Native storage and the actual migration orchestrator are exercised; only
    // PostgreSQL I/O/capture control are simulated, with no socket connections.
    vi.spyOn(pg.Pool.prototype, 'connect').mockImplementation(async () => client);
    vi.spyOn(pg.Pool.prototype, 'end').mockResolvedValue();
    vi.mocked(acquireMigrationProcessLock).mockResolvedValue(client);
    vi.mocked(releaseMigrationProcessLock).mockResolvedValue();
    vi.mocked(installChangeCapture).mockImplementation(async () => ({ ...capture }));
    vi.mocked(readChangeCaptureDescriptor).mockImplementation(async () => ({ ...capture }));
    vi.mocked(beginChangeCaptureSeal).mockImplementation(async () => {
      const sealed = { ...capture, sealed: true, sealedSeq: capture.headSeq, sealedHash: capture.headHash };
      return { client, descriptor: sealed,
        commit: async () => { capture = sealed; }, rollback: async () => undefined } as ChangeCaptureSeal;
    });
    vi.mocked(recordCutoverReceipt).mockImplementation(async (_client, receipt) => {
      capture = { ...capture, cutoverRunId: receipt.runId, cutoverDestinationId: receipt.destinationId,
        cutoverSeq: receipt.seq, cutoverHash: receipt.hash };
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks(); vi.unstubAllEnvs();
    await rm(temporary, { recursive: true, force: true });
  });

  const inspect = async () => {
    const repository = new KasumiRepository(readConfig(), { allowIncompleteMigration: true });
    try {
      await repository.prepare();
      await repository.validateCompactIndexes();
      return { state: repository.getMetadata<PostgresKasumiMigrationState>(POSTGRES_KASUMI_MIGRATION_STATE_KEY)!,
        count: repository.count('assets'), documents: await repository.list('assets') };
    } finally { await repository.close(); }
  };

  it('retains two committed export batches, resumes at their cursor, and never doubles counters/counts', async () => {
    failExportAfterBatches = 2;
    expect(memoryKasumi.exists(destination)).toBe(false);
    await expect(runPostgresToKasumiMigration()).rejects.toBe(failure);
    expect(memoryKasumi.exists(destination)).toBe(true);
    const failed = await inspect();
    expect(failed.state).toMatchObject({ status: 'failed', rows: 4, collection: 'assets', id: 'd',
      exportCompleted: false, lastError: failure.message });
    expect(failed.count).toBe(4);
    expect(failed.documents).toEqual(source.slice(0, 4));
    exportCursors = [];
    await runPostgresToKasumiMigration();
    const resumed = await inspect();
    expect(exportCursors[0]).toEqual({ collection: 'assets', id: 'd' });
    expect(resumed.state).toMatchObject({ status: 'validated_complete', rows: 6,
      exportCompleted: true, lastError: null, runId: failed.state.runId,
      sourceId: failed.state.sourceId, destinationId: failed.state.destinationId });
    expect(resumed.count).toBe(6);
    expect(resumed.documents).toEqual(source);
  });

  it.each(['metadata', 'document'] as const)('rejects otherwise untracked business %s before installing capture', async (kind) => {
    createKasumiDatabase(destination);
    const repository = new KasumiRepository(readConfig(), { allowIncompleteMigration: true });
    try {
      await repository.prepare();
      expect(repository.formatVersion()).toBe(2);
      expect(repository.getMetadata('historySwapAssetIndex')).toEqual({ version: 1, status: 'ready' });
      if (kind === 'metadata') await repository.setMetadata('untrackedBusinessMetadata', { value: 'retained' });
      else await repository.upsert(source[0]!);
    } finally { await repository.close(); }
    vi.mocked(installChangeCapture).mockClear();
    const before = memoryKasumi.dump(destination);
    await expect(runPostgresToKasumiMigration()).rejects.toThrow('non-empty Kasumi destination with no matching migration state');
    expect(installChangeCapture).not.toHaveBeenCalled();
    expect(exportBatches).toBe(0);
    // A read-only qualification refused it: no writable open touched the foreign database.
    expect(memoryKasumi.dump(destination)).toEqual(before);
  });

  it('resumes an owned destination whose derived index preparation was interrupted', async () => {
    failExportAfterBatches = 2;
    await expect(runPostgresToKasumiMigration()).rejects.toBe(failure);
    const raw = KasumiStorage.openExisting(destination, MEMORY_KASUMI_MODULE);
    try { await raw.put(['m', 'metadata', 'historySwapAssetIndex'], { version: 1, status: 'building', afterId: null }); }
    finally { raw.close(); }
    await runPostgresToKasumiMigration();
    const resumed = await inspect();
    expect(resumed.state).toMatchObject({ status: 'validated_complete', rows: 6 });
    expect(resumed.documents).toEqual(source);
  });

  it('refuses a destination owned by another capture generation without writing it', async () => {
    failExportAfterBatches = 2;
    await expect(runPostgresToKasumiMigration()).rejects.toBe(failure);
    const before = memoryKasumi.dump(destination);
    capture = { ...capture, sourceId: '99999999-9999-4999-8999-999999999999',
      headHash: captureSentinelHash('99999999-9999-4999-8999-999999999999') };
    vi.mocked(installChangeCapture).mockClear();
    await expect(runPostgresToKasumiMigration()).rejects.toThrow('belongs to another capture generation or source');
    expect(installChangeCapture).not.toHaveBeenCalled();
    expect(memoryKasumi.dump(destination)).toEqual(before);
  });

  it('refuses an unowned older-format database instead of upgrading it', async () => {
    createKasumiDatabase(destination);
    const raw = KasumiStorage.openExisting(destination, MEMORY_KASUMI_MODULE);
    try { await raw.put(['m', 'metadata', 'rocksdbFormatVersion'], 1); } finally { raw.close(); }
    const before = memoryKasumi.dump(destination);
    await expect(runPostgresToKasumiMigration()).rejects.toThrow('non-empty Kasumi destination with no matching migration state');
    expect(memoryKasumi.dump(destination)).toEqual(before);
  });

  it('refuses a destination whose stored migration state is malformed', async () => {
    createKasumiDatabase(destination);
    const raw = KasumiStorage.openExisting(destination, MEMORY_KASUMI_MODULE);
    try { await raw.put(['m', 'metadata', POSTGRES_KASUMI_MIGRATION_STATE_KEY], { version: 1, status: 'unknown' }); }
    finally { raw.close(); }
    const before = memoryKasumi.dump(destination);
    await expect(runPostgresToKasumiMigration()).rejects.toThrow('malformed migration state');
    expect(memoryKasumi.dump(destination)).toEqual(before);
  });

  it('acquires the PostgreSQL process lock before creating a missing destination', async () => {
    vi.mocked(acquireMigrationProcessLock).mockRejectedValueOnce(new Error('source unavailable'));
    await expect(runPostgresToKasumiMigration()).rejects.toThrow('source unavailable');
    expect(memoryKasumi.exists(destination)).toBe(false);
  });

  it('builds a missing destination in a private sibling and publishes it only with its migration marker', async () => {
    const seen: string[][] = [];
    vi.mocked(installChangeCapture).mockImplementation(async () => {
      seen.push(await readdir(temporary));
      return { ...capture };
    });
    failExportAfterBatches = 0;
    await expect(runPostgresToKasumiMigration()).rejects.toBe(failure);
    // The first installation ran while only the private sibling existed; the resume ran on the published path.
    expect(seen[0]).toHaveLength(1);
    expect(seen[0]![0]).toMatch(/^\.destination\.kasumi\.creating-[0-9a-f-]{36}$/);
    expect(seen[1]).toEqual(['destination.kasumi']);
    expect(await readdir(temporary)).toEqual(['destination.kasumi']);
    // Ordinary startup refuses it; only the migration resumes it.
    const ordinary = new KasumiRepository(readConfig());
    try { await expect(ordinary.prepare()).rejects.toThrow(/migration/i); } finally { await ordinary.close(); }
    expect((await inspect()).state).toMatchObject({ status: 'failed', rows: 0 });
    await runPostgresToKasumiMigration();
    expect((await inspect()).state).toMatchObject({ status: 'validated_complete', rows: 6 });
  });

  it('leaves nothing at the destination path when creation fails before its marker is durable', async () => {
    vi.mocked(installChangeCapture).mockRejectedValueOnce(new Error('capture installation failed'));
    await expect(runPostgresToKasumiMigration()).rejects.toThrow('capture installation failed');
    expect(memoryKasumi.exists(destination)).toBe(false);
    expect(await readdir(temporary)).toEqual([]);
  });

  it('never replaces a database that appears at the destination path while its replacement is being built', async () => {
    let before: Array<[string, string]> = [];
    vi.mocked(installChangeCapture).mockImplementationOnce(async () => {
      createKasumiDatabase(destination);
      const raw = KasumiStorage.openExisting(destination, MEMORY_KASUMI_MODULE);
      try { await raw.put(['m', 'metadata', 'foreign'], 1); } finally { raw.close(); }
      before = memoryKasumi.dump(destination);
      return { ...capture };
    });
    await expect(runPostgresToKasumiMigration()).rejects.toThrow();
    expect(memoryKasumi.dump(destination)).toEqual(before);
    expect(await readdir(temporary)).toEqual(['destination.kasumi']);
  });

  it('refuses a destination that changed between its qualification and the writer lock', async () => {
    failExportAfterBatches = 2;
    await expect(runPostgresToKasumiMigration()).rejects.toBe(failure);
    const { createPostgresKasumiMigrationState } = await import('../src/scripts/kasumi-migration-state.js');
    const replacement = createPostgresKasumiMigrationState(descriptor());
    // Another writer replaces the state after the read-only qualification closed and before this run's writer opens.
    vi.mocked(readChangeCaptureDescriptor).mockImplementationOnce(async () => {
      const other = new KasumiRepository(readConfig(), { allowIncompleteMigration: true });
      try { await other.prepare(); await other.setMetadata(POSTGRES_KASUMI_MIGRATION_STATE_KEY, replacement); }
      finally { await other.close(); }
      return { ...capture };
    });
    vi.mocked(installChangeCapture).mockClear();
    await expect(runPostgresToKasumiMigration()).rejects.toThrow('changed between qualification and its writer lock');
    expect(installChangeCapture).not.toHaveBeenCalled();
    // Nothing was prepared or recorded as this run's failure in the replaced destination.
    expect((await inspect()).state).toEqual(replacement);
  });

  it('refuses a deprecated ROCKSDB_ migration setting instead of silently changing the run mode', async () => {
    vi.stubEnv('ROCKSDB_MIGRATION_FOLLOW', 'true');
    vi.mocked(acquireMigrationProcessLock).mockClear();
    await expect(runPostgresToKasumiMigration()).rejects.toThrow('ROCKSDB_MIGRATION_FOLLOW was renamed to KASUMI_MIGRATION_FOLLOW');
    expect(acquireMigrationProcessLock).not.toHaveBeenCalled();
    expect(memoryKasumi.exists(destination)).toBe(false);
  });

  it('retains two committed replay batches and resumes their immutable capture chain without re-export', async () => {
    let previousHash = capture.headHash;
    for (let index = 0; index < 3; index++) {
      const document = source[index]!;
      document.data.transactionCount = String(21 + index);
      const change = { sourceId: SOURCE_ID, seq: String(index + 1), previousSeq: String(index),
        previousHash, operation: 'U' as const, collection: 'assets' as const, id: document.id,
        blockHeight: '10', timestamp: '20', data: { ...document.data }, dataText: JSON.stringify(document.data) };
      const rowHash = capturedChangeHash(change);
      changes.push({ ...change, rowHash }); previousHash = rowHash;
    }
    capture.headSeq = '3'; capture.headHash = previousHash;
    // Export started at this capture head; use a seeded checkpoint whose
    // baseline began before the three source changes, as a prior live run does.
    createKasumiDatabase(destination);
    const repository = new KasumiRepository(readConfig(), { allowIncompleteMigration: true });
    await repository.prepare();
    const { createPostgresKasumiMigrationState } = await import('../src/scripts/kasumi-migration-state.js');
    await repository.setMetadata(POSTGRES_KASUMI_MIGRATION_STATE_KEY,
      createPostgresKasumiMigrationState(descriptor()));
    await repository.close();
    const immutableChanges = structuredClone(changes);
    failReplayAfterBatches = 2;
    await expect(runPostgresToKasumiMigration()).rejects.toBe(failure);
    const failed = await inspect();
    expect(failed.state).toMatchObject({ status: 'failed', rows: 6, exportCompleted: true,
      lastReplayedSeq: '2', lastReplayedHash: changes[1]!.rowHash, lastError: failure.message });
    expect(failed.count).toBe(6);
    exportCursors = []; replayCursors = [];
    await runPostgresToKasumiMigration();
    const resumed = await inspect();
    expect(exportCursors).toEqual([]);
    expect(replayCursors[0]).toBe('2');
    expect(resumed.state).toMatchObject({ status: 'validated_complete', rows: 6,
      lastReplayedSeq: '3', lastReplayedHash: changes[2]!.rowHash,
      sealedSeq: '3', sealedHash: changes[2]!.rowHash, runId: failed.state.runId });
    expect(resumed.count).toBe(6);
    expect(resumed.documents).toEqual(source);
    expect(changes).toEqual(immutableChanges);
    expect(capture.sourceId).toBe(SOURCE_ID);
    expect(capture.headSeq).toBe('3'); expect(capture.headHash).toBe(previousHash);
  });

  it('refuses a non-Kasumi destination before opening storage or the PostgreSQL lock', async () => {
    vi.stubEnv('STORAGE_ENGINE', 'postgres');
    vi.mocked(acquireMigrationProcessLock).mockClear();
    await expect(runPostgresToKasumiMigration()).rejects.toThrow('requires STORAGE_ENGINE=kasumi');
    expect(acquireMigrationProcessLock).not.toHaveBeenCalled();
    expect(memoryKasumi.exists(destination)).toBe(false);
  });
});
