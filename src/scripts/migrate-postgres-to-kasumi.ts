import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import pg from 'pg';

import { readConfig, readPostgresSourceDatabaseUrl } from '../config.js';
import { POSTGRES_TRUSTED_SESSION_OPTIONS } from '../postgres-session.js';
import { parseExactJsonObject } from '../repository/json-numeric.js';
import { KasumiStorage } from '../repository/kasumi-storage.js';
import { decodePostgresDocument, decodePostgresDocumentText } from '../repository/postgres-document.js';
import {
  STORAGE_FORMAT_METADATA_KEY,
  STORAGE_FORMAT_VERSION,
  SWAP_ASSET_INDEX_METADATA_KEY,
  KasumiRepository,
  swapAssetIndexIsReady,
} from '../repository/kasumi.js';
import {
  indexerDocumentJsonBytes,
  MAX_REPOSITORY_WRITE_BATCH_JSON_BYTES,
  MAX_REPOSITORY_WRITE_BATCH_DOCUMENTS,
} from '../repository/validation.js';
import {
  acquireMigrationProcessLock,
  beginChangeCaptureSeal,
  CHANGE_TABLE,
  installChangeCapture,
  readChangeCaptureDescriptor,
  recordCutoverReceipt,
  releaseMigrationProcessLock,
} from './postgres-kasumi-capture.js';
import {
  assertChangeCaptureContinuity,
  createPostgresKasumiMigrationState,
  parsePostgresKasumiMigrationState,
  POSTGRES_KASUMI_MIGRATION_STATE_KEY,
  validateCapturedChangeBatch,
} from './kasumi-migration-state.js';
import { assertNoRenamedSettings, readPositiveSafeInteger, readStrictBoolean } from './env.js';
import { verifyPostgresKasumiLogicalEquality } from './verify-postgres-kasumi-logical.js';

import type { KasumiReadView } from '../repository/kasumi.js';
import type { IndexerCollection, IndexerDocument } from '../repository/types.js';
import type { ChangeCaptureSeal } from './postgres-kasumi-capture.js';
import type {
  PostgresKasumiMigrationState,
  ValidatedCapturedChange,
} from './kasumi-migration-state.js';

const { Pool } = pg;

type ChangeRow = ValidatedCapturedChange;
type MigrationBatchCandidate = {
  estimatedBytes: string | number;
};

const MAX_MIGRATION_ROW_BATCH_SIZE = 10_000;
// PostgreSQL stores the canonical id/positions outside compact JSONB data. The
// destination logical document restores them, and a maximally escaped 1,024
// byte id can add just over 2 KiB. Four KiB is therefore a strict envelope
// upper bound rather than a heuristic allowance.
export const MIGRATION_SIZE_ESTIMATE_OVERHEAD_BYTES = 4 * 1_024;

export const readBoundedPositiveInteger = (
  name: string,
  fallback: number,
  maximum: number,
  env: NodeJS.ProcessEnv = process.env
): number => {
  const value = readPositiveSafeInteger(env, name, fallback);
  if (value > maximum) throw new Error(`${name} must be at most ${maximum}`);
  return value;
};

export const assertMigrationFollowModeAllowed = (follow: boolean, sourceSealed: boolean): void => {
  if (follow && sourceSealed) {
    throw new Error('KASUMI_MIGRATION_FOLLOW cannot resume a sealed source; run final mode to validate and publish it');
  }
};

export const migrationCheckpointErrorMessage = (error: unknown): string => {
  const message = error instanceof Error ? error.message : String(error);
  return (message || 'Unknown PostgreSQL-to-Kasumi migration failure').slice(0, 4_096);
};

/** Selects a non-empty prefix without ever permitting an oversized fetch. */
export const selectByteBoundedMigrationPrefix = <T extends MigrationBatchCandidate>(
  candidates: readonly T[],
  maxBytes: number
): T[] => {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new Error('Migration batch byte limit must be a positive safe integer');
  }
  const selected: T[] = [];
  let total = 0;
  for (const candidate of candidates) {
    const raw = candidate.estimatedBytes;
    const bytes = typeof raw === 'string' && /^(0|[1-9][0-9]*)$/.test(raw) ? Number(raw) : raw;
    if (!Number.isSafeInteger(bytes) || (bytes as number) <= 0) {
      throw new Error(`Invalid PostgreSQL migration row-size estimate: ${String(raw)}`);
    }
    if ((bytes as number) > maxBytes) {
      if (!selected.length) {
        throw new Error(
          `PostgreSQL migration row requires ${bytes as number} bytes, exceeding the ${maxBytes}-byte batch limit`
        );
      }
      break;
    }
    if (total + (bytes as number) > maxBytes) break;
    selected.push(candidate);
    total += bytes as number;
  }
  return selected;
};

/** Groups documents without retaining a second batch-sized array of JSON strings. */
export const chunkMigrationDocuments = (
  documents: readonly IndexerDocument[],
  maxBytes: number
): IndexerDocument[][] => {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new Error('Migration document batch byte limit must be a positive safe integer');
  }
  const chunks: IndexerDocument[][] = [];
  let chunk: IndexerDocument[] = [];
  let chunkBytes = 2;
  const flush = (): void => {
    if (chunk.length) chunks.push(chunk);
    chunk = [];
    chunkBytes = 2;
  };
  for (const document of documents) {
    const documentBytes = indexerDocumentJsonBytes(document);
    if (documentBytes + 2 > maxBytes) {
      throw new Error(
        `Indexer document ${document.collection}/${document.id} exceeds migration batch byte limit ${maxBytes}`
      );
    }
    let nextBytes = chunkBytes + (chunk.length ? 1 : 0) + documentBytes;
    if (chunk.length && (chunk.length >= MAX_REPOSITORY_WRITE_BATCH_DOCUMENTS || nextBytes > maxBytes)) {
      flush();
      nextBytes = chunkBytes + documentBytes;
    }
    chunk.push(document);
    chunkBytes = nextBytes;
  }
  flush();
  return chunks;
};

const rowToDocument = (row: {
  collection: IndexerCollection;
  id: string;
  blockHeight: number | string | null;
  timestamp: number | string | null;
  data: Record<string, unknown>;
}): IndexerDocument => decodePostgresDocument(row);

const saveState = async (repository: KasumiRepository, state: PostgresKasumiMigrationState): Promise<void> => {
  await repository.setMetadata(POSTGRES_KASUMI_MIGRATION_STATE_KEY, state);
};

const loadState = (repository: KasumiRepository): PostgresKasumiMigrationState | null =>
  parsePostgresKasumiMigrationState(repository.getMetadata(POSTGRES_KASUMI_MIGRATION_STATE_KEY));

/** Records failure without rewinding progress saved inside export/replay loops. */
export const persistMigrationFailureState = async (
  repository: KasumiRepository,
  state: PostgresKasumiMigrationState,
  error: unknown
): Promise<PostgresKasumiMigrationState> => {
  try {
    const durable = loadState(repository);
    if (!durable) throw new Error('Latest durable Kasumi migration checkpoint is missing');
    const bindingFields = [
      'sourceId',
      'sourceDatabaseIdentity',
      'destinationId',
      'runId',
      'captureStartSeq',
      'captureStartHash',
    ] as const;
    if (bindingFields.some((field) => durable[field] !== state[field])) {
      throw new Error('Latest durable Kasumi migration checkpoint belongs to a different source or run');
    }
    if (durable.rows < state.rows || BigInt(durable.lastReplayedSeq) < BigInt(state.lastReplayedSeq)) {
      throw new Error('Latest durable Kasumi migration checkpoint regressed behind the active state');
    }
    if (durable.status === 'validated_complete') return durable;
    const failed: PostgresKasumiMigrationState = {
      ...durable,
      status: 'failed',
      lastError: migrationCheckpointErrorMessage(error),
    };
    await saveState(repository, failed);
    return failed;
  } catch (checkpointError) {
    // A corrupt, foreign, or unavailable checkpoint must remain untouched;
    // receipt diagnostics must never mask the original migration failure.
    console.error('Unable to persist the latest Kasumi migration failure checkpoint', checkpointError);
    return state;
  }
};

const hasUntrackedContent = (db: Pick<KasumiReadView, 'getSync' | 'getRange'>): boolean => {
  if (db.getSync(['m', 'metadata', STORAGE_FORMAT_METADATA_KEY]) !== STORAGE_FORMAT_VERSION ||
      !swapAssetIndexIsReady(db.getSync(['m', 'metadata', SWAP_ASSET_INDEX_METADATA_KEY]))) {
    return true;
  }
  for (const entry of db.getRange({ values: false })) {
    const key = entry?.key;
    if (
      Array.isArray(key) &&
      key.length === 3 &&
      key[0] === 'm' &&
      key[1] === 'metadata' &&
      (key[2] === STORAGE_FORMAT_METADATA_KEY || key[2] === SWAP_ASSET_INDEX_METADATA_KEY)
    ) {
      continue;
    }
    return true;
  }
  return false;
};

const destinationHasUntrackedContent = async (repository: KasumiRepository): Promise<boolean> =>
  repository.inspectCurrentSnapshot(hasUntrackedContent);

type StoredDestination = { empty: boolean; state: PostgresKasumiMigrationState | null };

/** Classifies a destination's stored rows; anything but this migration's artifact or a bootstrap is refused. */
const classifyStoredDestination = (raw: Pick<KasumiReadView, 'getSync' | 'getRange'>): StoredDestination => {
  let empty = true;
  for (const _entry of raw.getRange({ limit: 1, values: false })) empty = false;
  if (empty) return { empty, state: null };
  let state: PostgresKasumiMigrationState | null;
  try {
    state = parsePostgresKasumiMigrationState(raw.getSync(['m', 'metadata', POSTGRES_KASUMI_MIGRATION_STATE_KEY]));
  } catch (error) {
    throw new Error('Refusing to migrate into a Kasumi destination with a malformed migration state', { cause: error });
  }
  if (!state) {
    // Only the format-2 bootstrap markers of an interrupted first open may precede the migration state; any
    // other content, including an older format a writable open would upgrade, belongs to something else.
    for (const entry of raw.getRange()) {
      const key = entry.key, value = entry.value as Record<string, unknown> | undefined;
      if (Array.isArray(key) && key.length === 3 && key[0] === 'm' && key[1] === 'metadata' &&
          ((key[2] === STORAGE_FORMAT_METADATA_KEY && value === (STORAGE_FORMAT_VERSION as unknown)) ||
           (key[2] === SWAP_ASSET_INDEX_METADATA_KEY && !!value && typeof value === 'object' && value.version === 1 &&
            (value.status === 'ready' || (value.status === 'building' && value.afterId === null))))) continue;
      throw new Error('Refusing to migrate into a non-empty Kasumi destination with no matching migration state');
    }
  }
  return { empty, state };
};

/**
 * Refuses an existing destination that is not this migration's artifact before any writable open could upgrade its
 * format or re-derive its indexes. Ownership comes from the raw stored migration state and the source's existing
 * capture generation, so an interrupted run whose derived indexes are mid-rebuild stays resumable. Returns null for
 * a missing destination, and otherwise what it stores; a non-null state is proven to belong to this source.
 */
const qualifyExistingDestination = async (config: ReturnType<typeof readConfig>, lock: pg.PoolClient): Promise<StoredDestination | null> => {
  if (!config.kasumiPath || !existsSync(config.kasumiPath)) return null;
  const raw = KasumiStorage.openReadOnly(config.kasumiPath, config.kasumiNativeModule);
  let stored: StoredDestination;
  try { stored = classifyStoredDestination(raw); } finally { raw.close(); }
  if (stored.state) {
    try {
      // One snapshot of the capture head and its change log, so a concurrent source commit cannot split them.
      await lock.query('begin isolation level repeatable read read only');
      let descriptor;
      try { descriptor = await readChangeCaptureDescriptor(lock); }
      finally { await lock.query('commit'); }
      assertChangeCaptureContinuity(descriptor, stored.state);
    } catch (error) {
      throw new Error('Refusing to migrate into a Kasumi destination that belongs to another capture generation or source', { cause: error });
    }
  }
  return stored;
};

/**
 * Creates a missing destination privately: prepared, its capture generation installed and its incomplete-migration
 * marker durable in a sibling directory, and only then renamed to the configured path. Ordinary startup therefore
 * never finds an unmarked database there, even if creation fails part way.
 */
const createMarkedDestination = async (config: ReturnType<typeof readConfig>, lock: pg.PoolClient): Promise<PostgresKasumiMigrationState> => {
  const target = config.kasumiPath!;
  const staging = join(dirname(target), `.${basename(target)}.creating-${randomUUID()}`);
  let state: PostgresKasumiMigrationState;
  try {
    const creator = new KasumiRepository({ ...config, kasumiPath: staging, kasumiCreateIfMissing: true }, { allowIncompleteMigration: true });
    try {
      await creator.prepare();
      state = createPostgresKasumiMigrationState(await installChangeCapture(lock));
      await saveState(creator, state);
    } finally { await creator.close(); }
    // rename() never replaces a non-empty directory created at the target meanwhile; it fails instead.
    await rename(staging, target);
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  const parent = await open(dirname(target), 'r');
  try { await parent.sync(); } finally { await parent.close(); }
  return state;
};

// The adapter's own pre-commit limit check, and the native WAL validation that runs before anything is written.
const NATIVE_BATCH_LIMIT = /exceeds native key\/value or atomic batch limits|WAL batch exceeds storage limits|too many operations in a Kasumi batch|batch exceeds the byte limit/;

/**
 * Kasumi commits at most 65,536 operations and 64 MiB per atomic batch, counting every derived index and counter
 * key. A write that expands beyond that is rejected before anything is committed, so split it and retry each half.
 * Every repository write here is idempotent and progress is saved only afterwards, so a split is safe to resume.
 */
export const applyWithinNativeBatchLimits = async <T>(items: T[], apply: (items: T[]) => Promise<void>): Promise<void> => {
  try {
    await apply(items);
  } catch (error) {
    if (items.length < 2 || !(error instanceof Error) || !NATIVE_BATCH_LIMIT.test(error.message)) throw error;
    const middle = Math.ceil(items.length / 2);
    await applyWithinNativeBatchLimits(items.slice(0, middle), apply);
    await applyWithinNativeBatchLimits(items.slice(middle), apply);
  }
};

export const exportPostgresRows = async (
  pool: pg.Pool,
  repository: KasumiRepository,
  state: PostgresKasumiMigrationState,
  batchSize: number,
  batchBytes: number
): Promise<PostgresKasumiMigrationState> => {
  if (state.exportCompleted) {
    console.info(`Postgres export already complete at ${state.rows} rows`);
    return state;
  }

  const client = await pool.connect();
  let nextState = state;
  try {
    while (true) {
      let transactionOpen = false;
      let result: pg.QueryResult<{
        collection: IndexerCollection;
        id: string;
        blockHeight: number | string | null;
        timestamp: number | string | null;
        dataText: string;
      }>;
      try {
        await client.query('begin isolation level repeatable read read only');
        transactionOpen = true;
        const candidates = await client.query<{
          collection: IndexerCollection;
          id: string;
          estimatedBytes: string;
        }>(
          `select collection,
                  id,
                  (octet_length(jsonb_build_object(
                    'collection', collection,
                    'id', id,
                    'blockHeight', block_height,
                    'timestamp', timestamp,
                    'data', data
                  )::text)::bigint + $4::bigint)::text as "estimatedBytes"
             from indexer_documents
            where (collection collate "C", id collate "C") >
                  ($1::text collate "C", $2::text collate "C")
            order by collection collate "C", id collate "C"
            limit $3::int`,
          [nextState.collection, nextState.id, batchSize, MIGRATION_SIZE_ESTIMATE_OVERHEAD_BYTES]
        );
        if (!candidates.rows.length) {
          await client.query('commit');
          transactionOpen = false;
          nextState = { ...nextState, exportCompleted: true };
          await saveState(repository, nextState);
          console.info(`Postgres export complete: ${nextState.rows} rows`);
          return nextState;
        }

        const selected = selectByteBoundedMigrationPrefix(candidates.rows, batchBytes);
        result = await client.query(
          `select document.collection,
                  document.id,
                  document.block_height as "blockHeight",
                  document.timestamp,
                  document.data::text as "dataText"
             from unnest($1::text[], $2::text[]) with ordinality as selected(collection, id, ordinal)
             join indexer_documents as document
               on document.collection = selected.collection and document.id = selected.id
            order by selected.ordinal`,
          [
            selected.map(({ collection }) => collection),
            selected.map(({ id }) => id),
          ]
        );
        if (
          result.rows.length !== selected.length ||
          result.rows.some(
            (row, index) => row.collection !== selected[index]?.collection || row.id !== selected[index]?.id
          )
        ) {
          throw new Error('PostgreSQL migration snapshot changed while reading its byte-bounded batch');
        }
        await client.query('commit');
        transactionOpen = false;
      } catch (error) {
        if (transactionOpen) await client.query('rollback').catch(() => undefined);
        throw error;
      }

      const documents = result.rows.map(decodePostgresDocumentText);
      for (const chunk of chunkMigrationDocuments(documents, batchBytes)) {
        await applyWithinNativeBatchLimits(chunk, (part) => repository.upsertMany(part));
      }

      const last = result.rows[result.rows.length - 1]!;
      nextState = {
        ...nextState,
        collection: last.collection,
        id: last.id,
        rows: nextState.rows + result.rows.length,
      };
      await saveState(repository, nextState);
      console.info(`Exported ${nextState.rows} rows through ${nextState.collection}/${nextState.id}`);
    }
  } finally {
    client.release();
  }
};

/** Applies the authoritative final state of every identity in a replay batch. */
const applyChangeBatch = async (
  repository: KasumiRepository,
  rows: ChangeRow[],
  batchBytes: number
): Promise<void> => {
  const finalByIdentity = new Map<string, { collection: IndexerCollection; id: string; document: IndexerDocument | null }>();
  for (const row of rows) {
    const document = row.operation === 'D' ? null : rowToDocument({ ...row, data: row.data! });
    finalByIdentity.set(`${row.collection}\0${row.id}`, { collection: row.collection, id: row.id, document });
  }

  const idsByCollection = new Map<IndexerCollection, string[]>();
  const documents: IndexerDocument[] = [];
  for (const change of finalByIdentity.values()) {
    const ids = idsByCollection.get(change.collection) ?? [];
    ids.push(change.id);
    idsByCollection.set(change.collection, ids);
    if (change.document) documents.push(change.document);
  }

  // Delete first so an authoritative lower block-height repair cannot be
  // discarded by the repository's normal monotonic worker-write guard.
  for (const [collection, ids] of idsByCollection) {
    await applyWithinNativeBatchLimits(ids, (part) => repository.deleteMany(collection, part));
  }
  for (const chunk of chunkMigrationDocuments(documents, batchBytes)) {
    await applyWithinNativeBatchLimits(chunk, (part) => repository.upsertMany(part));
  }
};

const replayChanges = async (
  queryable: pg.Pool | pg.PoolClient,
  repository: KasumiRepository,
  state: PostgresKasumiMigrationState,
  batchSize: number,
  batchBytes: number,
  throughSeq?: string
): Promise<PostgresKasumiMigrationState> => {
  let nextState = state;
  while (throughSeq === undefined || BigInt(nextState.lastReplayedSeq) < BigInt(throughSeq)) {
    const candidates = await queryable.query<{ seq: string; estimatedBytes: string }>(
      `select seq::text,
              (coalesce(octet_length(data::text), 0)::bigint +
               octet_length(collection)::bigint + octet_length(id)::bigint + $4::bigint)::text as "estimatedBytes"
         from ${CHANGE_TABLE}
        where seq > $1::bigint
          and ($3::bigint is null or seq <= $3::bigint)
        order by ${CHANGE_TABLE}.seq
        limit $2::int`,
      [nextState.lastReplayedSeq, batchSize, throughSeq ?? null, MIGRATION_SIZE_ESTIMATE_OVERHEAD_BYTES]
    );
    if (!candidates.rows.length) {
      if (throughSeq !== undefined && BigInt(nextState.lastReplayedSeq) < BigInt(throughSeq)) {
        throw new Error(
          `PostgreSQL Kasumi change chain ended at ${nextState.lastReplayedSeq} before sealed high-water ${throughSeq}`
        );
      }
      return nextState;
    }

    const selected = selectByteBoundedMigrationPrefix(candidates.rows, batchBytes);
    const selectedHighWater = selected[selected.length - 1]!.seq;
    const result = await queryable.query<ChangeRow>(
      `select seq::text,
              source_id::text as "sourceId",
              previous_seq::text as "previousSeq",
              encode(previous_hash, 'hex') as "previousHash",
              encode(row_hash, 'hex') as "rowHash",
              operation::text as operation,
              collection,
              id,
              block_height as "blockHeight",
              timestamp,
              data::text as "dataText"
         from ${CHANGE_TABLE}
        where seq > $1::bigint and seq <= $2::bigint
        order by ${CHANGE_TABLE}.seq`,
      [nextState.lastReplayedSeq, selectedHighWater]
    );
    if (result.rows.length !== selected.length) {
      throw new Error('PostgreSQL Kasumi change chain changed while reading its byte-bounded replay batch');
    }
    for (const row of result.rows) {
      if (row.operation === 'D') row.data = null;
      else {
        row.data = parseExactJsonObject(
          row.dataText ?? '',
          `Captured PostgreSQL JSON at Kasumi change sequence ${row.seq}`
        );
      }
    }

    const position = validateCapturedChangeBatch(result.rows, nextState, throughSeq);
    for (const row of result.rows) row.dataText = null;
    await applyChangeBatch(repository, result.rows, batchBytes);
    nextState = {
      ...nextState,
      lastReplayedSeq: position.lastSeq,
      lastReplayedHash: position.lastHash,
    };
    await saveState(repository, nextState);
    console.info(`Replayed ${result.rows.length} Postgres change(s) through seq ${position.lastSeq}`);
  }
  return nextState;
};

export const runPostgresToKasumiMigration = async (): Promise<void> => {
  assertNoRenamedSettings(process.env, ['MIGRATION_BATCH_SIZE', 'MIGRATION_BATCH_BYTES', 'CHANGE_REPLAY_BATCH_SIZE',
    'CHANGE_REPLAY_BATCH_BYTES', 'MIGRATION_FOLLOW', 'MIGRATION_FOLLOW_POLL_MS']);
  const config = readConfig();
  if (config.kasumiDocumentCompression === 'brotli') {
    throw new Error('PostgreSQL migration supports only format 2; KASUMI_DOCUMENT_COMPRESSION must be none');
  }
  if (config.storageEngine !== 'kasumi') {
    throw new Error('The PostgreSQL migration destination requires STORAGE_ENGINE=kasumi, KASUMI_PATH and KASUMI_NATIVE_MODULE');
  }
  const batchSize = readBoundedPositiveInteger('KASUMI_MIGRATION_BATCH_SIZE', 5_000, MAX_MIGRATION_ROW_BATCH_SIZE);
  const changeBatchSize = readBoundedPositiveInteger(
    'KASUMI_CHANGE_REPLAY_BATCH_SIZE',
    10_000,
    MAX_MIGRATION_ROW_BATCH_SIZE
  );
  const batchBytes = readBoundedPositiveInteger(
    'KASUMI_MIGRATION_BATCH_BYTES',
    MAX_REPOSITORY_WRITE_BATCH_JSON_BYTES,
    MAX_REPOSITORY_WRITE_BATCH_JSON_BYTES
  );
  const changeBatchBytes = readBoundedPositiveInteger(
    'KASUMI_CHANGE_REPLAY_BATCH_BYTES',
    MAX_REPOSITORY_WRITE_BATCH_JSON_BYTES,
    MAX_REPOSITORY_WRITE_BATCH_JSON_BYTES
  );
  const follow = readStrictBoolean(process.env, 'KASUMI_MIGRATION_FOLLOW', false);
  const pollMs = readBoundedPositiveInteger('KASUMI_MIGRATION_FOLLOW_POLL_MS', 2_000, 60_000);
  const pool = new Pool({
    connectionString: readPostgresSourceDatabaseUrl(),
    options: POSTGRES_TRUSTED_SESSION_OPTIONS,
  });
  let destination: KasumiRepository | null = null;
  let processLock: pg.PoolClient | null = null;
  let seal: ChangeCaptureSeal | null = null;
  let state: PostgresKasumiMigrationState | null = null;
  // A failure is recorded only in a destination proven to belong to this source.
  let owned = false;

  try {
    // Prove the source and take the process lock before any destination write.
    processLock = await acquireMigrationProcessLock(pool);
    let qualified = await qualifyExistingDestination(config, processLock);
    if (!qualified) {
      const created = await createMarkedDestination(config, processLock);
      qualified = { empty: false, state: created };
    }
    owned = qualified.state !== null;
    const repository = destination = new KasumiRepository(
      { ...config, kasumiCreateIfMissing: false },
      { allowIncompleteMigration: true }
    );
    // Recheck under the writer lock, before prepare() can write: the directory must still be the one qualified.
    const locked = repository.inspectBeforePrepare(classifyStoredDestination);
    if (locked.empty !== qualified.empty || locked.state?.runId !== qualified.state?.runId ||
        locked.state?.destinationId !== qualified.state?.destinationId || locked.state?.sourceId !== qualified.state?.sourceId) {
      owned = false;
      throw new Error('The Kasumi migration destination changed between qualification and its writer lock');
    }
    await repository.prepare();
    state = loadState(repository);
    if (!state && (await destinationHasUntrackedContent(repository))) {
      throw new Error('Refusing to migrate into a non-empty Kasumi destination with no matching migration state');
    }
    const capture = await installChangeCapture(processLock);

    if (!state) {
      state = createPostgresKasumiMigrationState(capture);
      await saveState(repository, state);
      owned = true;
    } else {
      assertChangeCaptureContinuity(capture, state);
      owned = true;
      if (state.status === 'validated_complete') {
        await repository.validateCompactIndexes();
        console.info('PostgreSQL-to-Kasumi migration was already validated and has a matching cutover receipt');
        return;
      }
      state = { ...state, status: 'in_progress', lastError: null };
      await saveState(repository, state);
    }

    assertMigrationFollowModeAllowed(follow, capture.sealed);

    state = await exportPostgresRows(pool, repository, state, batchSize, batchBytes);
    if (follow) {
      while (true) {
        const before = state.lastReplayedSeq;
        state = await replayChanges(pool, repository, state, changeBatchSize, changeBatchBytes);
        if (state.lastReplayedSeq === before) await sleep(pollMs);
      }
    }

    seal = await beginChangeCaptureSeal(processLock);
    assertChangeCaptureContinuity(seal.descriptor, state);
    if (seal.descriptor.sealedSeq === null || seal.descriptor.sealedHash === null) {
      throw new Error('PostgreSQL Kasumi finalization did not produce an exact sealed high-water mark');
    }
    state = await replayChanges(
      seal.client,
      repository,
      state,
      changeBatchSize,
      changeBatchBytes,
      seal.descriptor.sealedSeq
    );
    if (
      state.lastReplayedSeq !== seal.descriptor.sealedSeq ||
      state.lastReplayedHash !== seal.descriptor.sealedHash
    ) {
      throw new Error('Kasumi replay did not reach the sealed PostgreSQL change-chain receipt');
    }

    await repository.validateCompactIndexes();
    const verifiedRows = await verifyPostgresKasumiLogicalEquality(seal.client, repository, batchSize);
    console.info(
      `Validated compact indexes and ${verifiedRows} logical document(s) at the sealed PostgreSQL high-water mark`
    );
    await seal.commit();
    seal = null;

    await recordCutoverReceipt(processLock, {
      runId: state.runId,
      destinationId: state.destinationId,
      seq: state.lastReplayedSeq,
      hash: state.lastReplayedHash,
    });
    const completedState: PostgresKasumiMigrationState = {
      ...state,
      status: 'validated_complete',
      sealedSeq: state.lastReplayedSeq,
      sealedHash: state.lastReplayedHash,
      validatedAt: new Date().toISOString(),
      lastError: null,
    };
    const completedCapture = await readChangeCaptureDescriptor(pool);
    assertChangeCaptureContinuity(completedCapture, completedState);
    state = completedState;
    await saveState(repository, state);
    console.info(`PostgreSQL-to-Kasumi migration ${state.runId} completed through seq ${state.sealedSeq}`);
  } catch (error) {
    if (owned && destination && state && state.status !== 'validated_complete') {
      state = await persistMigrationFailureState(destination, state, error);
    }
    throw error;
  } finally {
    await seal?.rollback().catch(() => undefined);
    if (processLock) await releaseMigrationProcessLock(processLock);
    await destination?.close().catch(() => undefined);
    await pool.end();
  }
};

if (import.meta.url === `file://${process.argv[1]}`) {
  runPostgresToKasumiMigration().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
