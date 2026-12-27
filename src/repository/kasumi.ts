import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

import { WalletRecipientIndex, mobileHistoryAddress, walletHistoryAddress } from './wallet-history.js';
import { IncomingBridgeHistoryIndex, incomingBridgeTimestampFloor } from './incoming-bridge-history.js';
import {
  KasumiStorage, loadKasumiBinding, type KasumiBinding, type KasumiWriterOptions, type RepositoryStorage, type StorageReadView,
} from './kasumi-storage.js';

import { compareOrderValues, matchesFilter } from '../graphql/filter.js';
import { finiteNumberToPlainDecimal } from '../decimal-number.js';
import { getOrderField, NUMERIC_ORDER_FIELDS } from '../graphql/order.js';
import { metrics } from '../metrics.js';
import { estimateRetainedValueBytes } from '../cache-weight.js';
import {
  assertServeablePostgresKasumiMigrationState,
  POSTGRES_KASUMI_MIGRATION_STATE_KEY,
} from '../scripts/kasumi-migration-state.js';
import {
  createRepositoryCursorScope,
  encodeRepositoryCursor,
  normalizeRepositoryCursorValue,
} from './cursor.js';
import { decodeKasumiDocument, encodeKasumiDocument } from './kasumi-document.js';
import { INDEXER_COLLECTIONS } from './types.js';
import { LatestDocumentWatchQueue } from './watch-queue.js';
import {
  assertValidDocumentId,
  assertValidIndexedDecimal,
  assertValidIndexerCollection,
  assertValidRepositoryQueryPositions,
  MAX_DOCUMENT_DATA_STRING_LENGTH,
  iterateIndexerDocumentJsonPayloads,
  normalizeIndexerDocumentWriteCall,
} from './validation.js';

import type { AppConfig } from '../config.js';
import type {
  IndexerCollection,
  IndexerDocument,
  IndexerRepository,
  RepositoryMetricsSnapshot,
  RepositoryQueryArgs,
  RepositoryQueryResult,
  RepositoryWatchEvent,
} from './types.js';

type KeyPart = string | number | boolean | Buffer | null;
type KeyPath = KeyPart[];
type IndexRange = {
  keyKind: 'document' | 'index';
  options: Record<string, unknown>;
};
type QuerySource = {
  ranges: IndexRange[];
  preservesOrder: boolean;
  reason: string;
  /** A compact, query-selective source that still needs an in-memory sort. */
  boundedSort?: boolean;
  /** Transactionally maintained exact counts for complete unbounded prefixes. */
  exactCountKeys?: KeyPath[];
  bridgeRange?: ReturnType<IncomingBridgeHistoryIndex['range']>;
  incomingIds?: Iterable<string>;
  mergeOrder?: {
    field: 'timestamp' | 'blockHeight';
    direction: 'asc' | 'desc';
  };
};
type CompactIndexOrderField = 'timestamp' | 'blockHeight' | 'updatedAtBlock';
type CompactIndexDefinition = {
  code: string;
  equalityFields: readonly string[];
  orderField: CompactIndexOrderField;
  when?: Readonly<Record<string, string>>;
};
type CompactIdEqualityIndexDefinition = {
  code: string;
  field: string;
};
type NumericRangeBound = {
  value: number;
  inclusive: boolean;
};
type NumericRangeBounds = {
  lower?: NumericRangeBound;
  upper?: NumericRangeBound;
};
type ExactNumericRangeBound = {
  value: string;
  inclusive: boolean;
};
type ExactNumericRangeBounds = {
  lower?: ExactNumericRangeBound;
  upper?: ExactNumericRangeBound;
};
type OrderedRangeBounds = {
  lower?: { value: number | string; inclusive: boolean };
  upper?: { value: number | string; inclusive: boolean };
};
type OrderedPosition = {
  value: string | number | null;
  id: string;
};
type WatchSubscriber = {
  id: number;
  collection: IndexerCollection;
  ids: Set<string>;
  queue: LatestDocumentWatchQueue;
  notify: (() => void) | null;
};

export type KasumiRepositoryOptions = {
  /**
   * Opens an existing database through Kasumi's ReadOnlyLiveDatabase: no file is written, a writer is
   * excluded while the handle is open, and the view is fixed at open (or at `throughSequence`).
   */
  readOnly?: boolean;
  /** Read-only only: expose the database as it was after this commit sequence. */
  throughSequence?: bigint;
  /** Allows only the migration command to resume an incomplete destination. */
  allowIncompleteMigration?: boolean;
  /**
   * Applies the configured `kasumiDurability` and `kasumiWalRecovery`. Only the combined service sets this: every
   * other writer (offline repairs, the migration, index preparation of a copy) commits durably one commit at a time
   * and refuses a damaged WAL, whatever the environment says. A read-only repository has neither option.
   */
  serviceWriter?: boolean;
};

export type KasumiReadView = StorageReadView;

const HIGH_KEY = Buffer.from([0xff]);
const WATCH_IDLE_WAKE_INTERVAL_MS = 30_000;
const FALLBACK_CURSOR_VALUE_PREFIX = '\u0000rkv1.';
/** Stored metadata names are on-disk strings from the RocksDB era and must never change. */
export const STORAGE_FORMAT_METADATA_KEY = 'rocksdbFormatVersion';
export const STORAGE_FORMAT_VERSION = 2;
export const STORAGE_COMPRESSED_FORMAT_VERSION = 3;
export const STORAGE_SUPPORTED_FORMAT_VERSIONS = [STORAGE_FORMAT_VERSION, STORAGE_COMPRESSED_FORMAT_VERSION] as const;
/** Reader capability; the default writer remains format 2. */
export const storageFormatIsSupported = (version: unknown): version is 2 | 3 =>
  version === STORAGE_FORMAT_VERSION || version === STORAGE_COMPRESSED_FORMAT_VERSION;
/** Completion/progress for the derived swap-asset timestamp index. */
export const SWAP_ASSET_INDEX_METADATA_KEY = 'historySwapAssetIndex';
const SWAP_ASSET_INDEX_CODE = 's-a-t';
const SWAP_ASSET_INDEX_BATCH_DOCUMENTS = 256;
const SWAP_ASSET_INDEX_BATCH_BYTES = 8 * 1024 * 1024;
const BURN_OWNER_INDEX_CODE = 'c-i';
const BURN_OWNER_INDEX_BATCH_DOCUMENTS = 256;
const BURN_OWNER_INDEX_BATCH_BYTES = 8 * 1024 * 1024;
type SwapAssetIndexState = { version: 1; status: 'ready' } |
  { version: 1; status: 'building'; afterId: string | null };
const NUMERIC_LENGTH_WIDTH = 4;
const MAX_NUMERIC_INTEGER_LENGTH = 10 ** NUMERIC_LENGTH_WIDTH - 1;
const NUMERIC_EQUALITY_FIELDS = new Set(['marketId']);
const NUMERIC_NEGATIVE_DIGIT_MAP: Record<string, string> = {
  '0': '9',
  '1': '8',
  '2': '7',
  '3': '6',
  '4': '5',
  '5': '4',
  '6': '3',
  '7': '2',
  '8': '1',
  '9': '0',
};

const NUMERIC_INDEX_COLLECTIONS = {
  liquidity: ['assets'],
  liquidityBooks: ['assets'],
  priceUSD: ['assets'],
  baseAssetReserves: ['poolXYKs'],
  strategicBonusApy: ['poolXYKs'],
} satisfies Record<string, string[]>;

/**
 * Compact indexes deliberately mirror high-volume query shapes instead of
 * multiplying every equality field by timestamp and block height. Codes are
 * short because they are stored in every key.
 */
const COMPACT_INDEX_MANIFEST: Partial<Record<IndexerCollection, readonly CompactIndexDefinition[]>> = {
  accountLiquiditySnapshots: [
    { code: 'a-t', equalityFields: ['accountLiquidityId'], orderField: 'timestamp' },
    { code: 'y-t', equalityFields: ['type'], orderField: 'timestamp' },
  ],
  accountMeta: [{ code: 't', equalityFields: [], orderField: 'timestamp' }],
  accountPositions: [{ code: 'a-t', equalityFields: ['account'], orderField: 'timestamp' }],
  accountTransactions: [
    { code: 't', equalityFields: [], orderField: 'timestamp' },
    { code: 'a-t', equalityFields: ['accountId'], orderField: 'timestamp' },
  ],
  assetSnapshots: [
    { code: 't', equalityFields: [], orderField: 'timestamp' },
    { code: 'y-t', equalityFields: ['type'], orderField: 'timestamp' },
    { code: 'a-t', equalityFields: ['assetId', 'type'], orderField: 'timestamp' },
    { code: 'a-b', equalityFields: ['assetId'], orderField: 'blockHeight' },
  ],
  historyElements: [
    // Worker analytics replays the rolling history window without an account
    // or module anchor and paginates it by timestamp.
    { code: 't', equalityFields: [], orderField: 'timestamp' },
    { code: 'ab-b', equalityFields: ['address'], orderField: 'blockHeight', when: { module: 'assets', method: 'burn' } },
    { code: 'bo-b', equalityFields: ['address'], orderField: 'blockHeight', when: { module: 'ethBridge', method: 'transferToSidechain' } },
    { code: 'bi-b', equalityFields: ['payloadTo'], orderField: 'blockHeight', when: { module: 'bridgeMultisig', method: 'asMulti' } },
    { code: 'as-b', equalityFields: ['address'], orderField: 'blockHeight', when: { module: 'liquidityProxy', method: 'swap' } },
    { code: 'ad-b', equalityFields: ['address'], orderField: 'blockHeight', when: { module: 'poolXYK', method: 'depositLiquidity' } },
    { code: 'aw-b', equalityFields: ['address'], orderField: 'blockHeight', when: { module: 'poolXYK', method: 'withdrawLiquidity' } },
    { code: 'xb-b', equalityFields: ['payloadAssetId'], orderField: 'blockHeight', when: { module: 'assets', method: 'burn' } },
    { code: 'a-t', equalityFields: ['address'], orderField: 'timestamp' },
    { code: 'p-t', equalityFields: [], orderField: 'timestamp', when: { module: 'polkamarkt' } },
  ],
  marketSnapshots: [
    { code: 'y-t', equalityFields: ['type'], orderField: 'timestamp' },
    { code: 'mt-t', equalityFields: ['marketId', 'type'], orderField: 'timestamp' },
    { code: 'mt-b', equalityFields: ['marketId', 'type'], orderField: 'blockHeight' },
  ],
  networkSnapshots: [
    { code: 't', equalityFields: [], orderField: 'timestamp' },
    { code: 'y-t', equalityFields: ['type'], orderField: 'timestamp' },
    { code: 'y-b', equalityFields: ['type'], orderField: 'blockHeight' },
  ],
  orderBookOrders: [
    { code: 't', equalityFields: [], orderField: 'timestamp' },
    { code: 'a-t', equalityFields: ['accountId'], orderField: 'timestamp' },
    { code: 'o-t', equalityFields: ['orderBookId'], orderField: 'timestamp' },
  ],
  orderBookSnapshots: [
    { code: 't', equalityFields: [], orderField: 'timestamp' },
    { code: 'y-t', equalityFields: ['type'], orderField: 'timestamp' },
    { code: 'o-t', equalityFields: ['orderBookId', 'type'], orderField: 'timestamp' },
  ],
  poolSnapshots: [
    { code: 'y-t', equalityFields: ['type'], orderField: 'timestamp' },
    { code: 'p-t', equalityFields: ['poolId', 'type'], orderField: 'timestamp' },
  ],
  vaultEvents: [{ code: 'v-t', equalityFields: ['vaultId'], orderField: 'timestamp' }],
  vaults: [{ code: 'o-u', equalityFields: ['ownerId'], orderField: 'updatedAtBlock' }],
};

const COMPACT_ID_EQUALITY_INDEX_MANIFEST: Partial<
  Record<IndexerCollection, readonly CompactIdEqualityIndexDefinition[]>
> = {
  accountPointSystems: [{ code: 'a-i', field: 'accountId' }],
  orderBooks: [
    { code: 'b-i', field: 'baseAssetId' },
    { code: 'q-i', field: 'quoteAssetId' },
  ],
  poolXYKs: [
    { code: 'b-i', field: 'baseAssetId' },
    { code: 't-i', field: 'targetAssetId' },
  ],
  referrerRewards: [{ code: 'r-i', field: 'referrer' }],
  stakingValidators: [{ code: 'a-i', field: 'address' }],
  vaults: [{ code: 'o-i', field: 'ownerId' }],
  xorBurns: [{ code: BURN_OWNER_INDEX_CODE, field: 'claimOwner' }],
};

const COMPACT_EQUALITY_FIELDS = new Set(
  Object.values(COMPACT_INDEX_MANIFEST).flatMap((definitions) =>
    (definitions ?? []).flatMap((definition) => definition.equalityFields)
  )
);

const COMPACT_NUMERIC_INDEX_COLLECTIONS = new Set<IndexerCollection>(
  Object.values(NUMERIC_INDEX_COLLECTIONS).flat() as IndexerCollection[]
);

const secondsSince = (startedAt: number): number => (Date.now() - startedAt) / 1000;
const KASUMI_WRITE_SLICE_MS = 8;
const afterToOffset = (after: RepositoryQueryArgs['after']): number => {
  if (after === null || after === undefined || after === '') return 0;

  const parsed = Number(after);
  return Number.isFinite(parsed) ? parsed + 1 : 0;
};

const rangeForPrefix = (prefix: KeyPath, options: Record<string, unknown> = {}): Record<string, unknown> => {
  const reverse = options.reverse === true;

  return {
    start: reverse ? [...prefix, HIGH_KEY] : prefix,
    end: reverse ? prefix : [...prefix, HIGH_KEY],
    inclusiveEnd: true,
    ...options,
  };
};

const documentKey = (collection: IndexerCollection, id: string): KeyPath => ['d', collection, id];
const countKey = (collection: IndexerCollection): KeyPath => ['m', 'count', collection];
const indexCountKey = (collection: IndexerCollection, code: string, equalityValues: KeyPart[] = []): KeyPath => [
  'm',
  'indexCount',
  collection,
  code,
  ...equalityValues,
];
const metadataKey = (name: string): KeyPath => ['m', 'metadata', name];

const readDocumentPosition = (
  document: IndexerDocument,
  field: 'timestamp' | 'blockHeight'
): number | null => {
  const value = field === 'timestamp' ? document.timestamp : document.blockHeight;

  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
};

const readCompactOrderValue = (
  document: IndexerDocument,
  field: CompactIndexOrderField
): string | number | null => {
  if (field === 'updatedAtBlock') {
    const value = document.data.updatedAtBlock;
    return typeof value === 'string' || typeof value === 'number' ? value : null;
  }

  return readDocumentPosition(document, field);
};

const isScalarIndexValue = (value: unknown): value is string | number | boolean =>
  typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';

const indexValue = (value: unknown): string | number | boolean | null => {
  if (!isScalarIndexValue(value)) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;

  return value;
};

const normalizeDecimal = (value: unknown): { sign: -1 | 0 | 1; integer: string; fraction: string } => {
  const decimalValue = typeof value === 'number' ? finiteNumberToPlainDecimal(value) ?? value : value;
  assertValidIndexedDecimal(decimalValue);
  const text = String(decimalValue ?? '0').trim();

  const negative = text.startsWith('-');
  const [integerRaw = '0', fractionRaw = ''] = (negative ? text.slice(1) : text).split('.');
  const integer = integerRaw.replace(/^0+/, '') || '0';
  const fraction = fractionRaw.replace(/0+$/, '');
  const sign = integer === '0' && !fraction ? 0 : negative ? -1 : 1;

  return { sign, integer, fraction };
};

const invertDigits = (value: string): string =>
  value
    .split('')
    .map((digit) => NUMERIC_NEGATIVE_DIGIT_MAP[digit] ?? digit)
    .join('');

const numericSortKey = (value: unknown): string => {
  // Missing numeric values are NULL-like: last in ascending order and first
  // when the same index is traversed in reverse for descending order.
  if (value === null || value === undefined) return '3';
  const normalized = normalizeDecimal(value);
  if (normalized.integer.length > MAX_NUMERIC_INTEGER_LENGTH) {
    throw new Error(`Invalid indexed decimal: integer precision exceeds ${MAX_NUMERIC_INTEGER_LENGTH} digits`);
  }
  if (normalized.sign === 0) return '1';

  const length = normalized.integer.length.toString().padStart(NUMERIC_LENGTH_WIDTH, '0');
  if (normalized.sign > 0) return `2:${length}:${normalized.integer}:${normalized.fraction}`;

  const inverseLength = (MAX_NUMERIC_INTEGER_LENGTH - normalized.integer.length)
    .toString()
    .padStart(NUMERIC_LENGTH_WIDTH, '0');
  return `0:${inverseLength}:${invertDigits(normalized.integer)}:${invertDigits(normalized.fraction)}:`;
};

const compactEqualityValue = (field: string, value: unknown): string | number | boolean | null => {
  const scalar = indexValue(value);
  if (scalar === null || !NUMERIC_EQUALITY_FIELDS.has(field)) return scalar;
  const normalized = normalizeDecimal(scalar);
  if (normalized.sign === 0) return '0';
  return `${normalized.sign < 0 ? '-' : ''}${normalized.integer}${normalized.fraction ? `.${normalized.fraction}` : ''}`;
};

const compactDocumentEqualityValue = (document: IndexerDocument, field: string): unknown => {
  if (field !== 'payloadTo' && field !== 'payloadAssetId') return document.data[field];
  const payload = document.data.data;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  return (payload as Record<string, unknown>)[field === 'payloadTo' ? 'to' : 'assetId'];
};

const compactDefinitionMatchesDocument = (
  definition: CompactIndexDefinition,
  document: IndexerDocument
): boolean =>
  Object.entries(definition.when ?? {}).every(([field, value]) => document.data[field] === value);

const numericFieldIndexedForCollection = (field: string, collection: IndexerCollection): boolean =>
  (NUMERIC_INDEX_COLLECTIONS as Record<string, string[] | undefined>)[field]?.includes(collection) ?? false;

const queryableData = (document: IndexerDocument): Record<string, unknown> => ({
  ...document.data,
  id: document.id,
  timestamp: document.timestamp ?? document.data.timestamp,
  blockHeight: document.blockHeight ?? document.data.blockHeight,
});

const documentsEqual = (left: IndexerDocument | null | undefined, right: IndexerDocument): boolean =>
  Boolean(
    left &&
      left.collection === right.collection &&
      left.id === right.id &&
      (left.blockHeight ?? null) === (right.blockHeight ?? null) &&
      (left.timestamp ?? null) === (right.timestamp ?? null) &&
      isDeepStrictEqual(left.data, right.data)
  );

const canReplaceDocumentAtBlock = (current: IndexerDocument, candidate: IndexerDocument): boolean => {
  const currentHeight = current.blockHeight;
  const candidateHeight = candidate.blockHeight;
  if (currentHeight !== null && currentHeight !== undefined) {
    if (candidateHeight === null || candidateHeight === undefined) return false;
    if (candidateHeight < currentHeight) return false;
  }

  return true;
};

const dedupeDocuments = (documents: IndexerDocument[]): IndexerDocument[] => {
  const byPrimaryKey = new Map<string, IndexerDocument>();

  for (const document of documents) {
    const key = `${document.collection}\0${document.id}`;
    const current = byPrimaryKey.get(key);
    if (!current || canReplaceDocumentAtBlock(current, document)) byPrimaryKey.set(key, document);
  }

  return [...byPrimaryKey.values()];
};

const cloneIndexerDocument = (document: IndexerDocument): IndexerDocument => structuredClone(document);

type FallbackOrderValue = string | number | boolean | null | undefined;

const encodeFallbackCursorValue = (value: unknown): string => {
  let encoded: readonly [string, string?];
  if (value === undefined) encoded = ['u'];
  else if (value === null) encoded = ['n'];
  else if (typeof value === 'number') encoded = ['d', String(value)];
  else if (typeof value === 'boolean') encoded = ['b', value ? '1' : '0'];
  else encoded = ['s', String(value)];

  return `${FALLBACK_CURSOR_VALUE_PREFIX}${Buffer.from(JSON.stringify(encoded)).toString('base64url')}`;
};

const decodeFallbackCursorValue = (value: string | null): FallbackOrderValue => {
  if (value === null || !value.startsWith(FALLBACK_CURSOR_VALUE_PREFIX)) return value;

  try {
    const decoded: unknown = JSON.parse(
      Buffer.from(value.slice(FALLBACK_CURSOR_VALUE_PREFIX.length), 'base64url').toString('utf8')
    );
    if (!Array.isArray(decoded) || typeof decoded[0] !== 'string') return value;
    const payload = typeof decoded[1] === 'string' ? decoded[1] : '';

    if (decoded[0] === 'u') return undefined;
    if (decoded[0] === 'n') return null;
    if (decoded[0] === 'd') {
      const number = Number(payload);
      return Number.isFinite(number) ? number : value;
    }
    if (decoded[0] === 'b') return payload === '1';
    if (decoded[0] === 's') return payload;
  } catch {
    // Backward-compatible cursors contain the raw string value.
  }

  return value;
};

/** Mirrors sortDocuments, with the document id used as the stable final tie-breaker. */
const compareDocumentOrderValues = (
  left: unknown,
  right: unknown,
  field: string,
  direction: 'asc' | 'desc'
): number => {
  return compareOrderValues(left, right, field, direction);
};

const indexedNumericFieldsForCollection = (collection: IndexerCollection): string[] =>
  Object.entries(NUMERIC_INDEX_COLLECTIONS)
    .filter(([, collections]) => collections.includes(collection))
    .map(([field]) => field);

const compactNumericFieldsForCollection = (collection: IndexerCollection): string[] =>
  COMPACT_NUMERIC_INDEX_COLLECTIONS.has(collection) ? indexedNumericFieldsForCollection(collection) : [];

const compactIndexPrefix = (collection: IndexerCollection, code: string, equalityValues: KeyPart[] = []): KeyPath => [
  'x',
  collection,
  code,
  ...equalityValues,
];

// Fixed-size prefixes avoid multiplying asset strings or exceeding native key
// limits. The existing native value codec can replace unpaired surrogates with
// one or several U+FFFDs, depending on its encoding/decoding path. A conservative
// common bucket keeps both raw cached values and their persisted aliases in the
// candidate set; exact residual filters and scan budgets remain authoritative.
// The leading ! is outside the ordinary base64url digest domain.
const swapAssetReplacementBucket = '!native-unicode-replacement-alias';
const swapAssetIndexValue = (asset: string): string => {
  for (let offset = 0; offset < asset.length; offset += 1) {
    const codeUnit = asset.charCodeAt(offset);
    if (codeUnit === 0xfffd) return swapAssetReplacementBucket;
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const next = asset.charCodeAt(offset + 1);
      if (next >= 0xdc00 && next <= 0xdfff) offset += 1;
      else return swapAssetReplacementBucket;
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) return swapAssetReplacementBucket;
  }
  const hash = createHash('sha256');
  // Hash at most 64K code units per update: the temporary encoding is <=128 KiB.
  for (let offset = 0; offset < asset.length; offset += 65_536) {
    hash.update(asset.slice(offset, offset + 65_536), 'utf16le');
  }
  // Compound Buffer parts are raw ordered-binary encodings, not opaque values.
  // Base64url is a fixed 43-character string that round-trips through that codec.
  return hash.digest('base64url');
};

/** Index only actual swaps, deduplicating repeated asset IDs without copying payloads. */
const swapAssetDocumentIndexKeys = (document: IndexerDocument): KeyPath[] => {
  if (document.collection !== 'historyElements' || document.data.module !== 'liquidityProxy' ||
      document.data.method !== 'swap') return [];
  const assets = document.data.dataAssets;
  // Scalar strings also match the repository's existing JSON contains semantics.
  const values = typeof assets === 'string' ? [assets] : Array.isArray(assets)
    ? assets.filter((asset): asset is string => typeof asset === 'string') : [];
  const timestamp = numericSortKey(readCompactOrderValue(document, 'timestamp'));
  const prefixes = new Set<string>();
  for (const asset of new Set(values)) prefixes.add(swapAssetIndexValue(asset));
  return [...prefixes].map((prefix) => [
    ...compactIndexPrefix('historyElements', SWAP_ASSET_INDEX_CODE, [prefix]), timestamp, document.id,
  ]);
};

const compactDocumentIndexKeys = (document: IndexerDocument): KeyPath[] => {
  const keys: KeyPath[] = swapAssetDocumentIndexKeys(document);

  for (const definition of COMPACT_INDEX_MANIFEST[document.collection] ?? []) {
    if (!compactDefinitionMatchesDocument(definition, document)) continue;
    const equalityValues = definition.equalityFields.map((field) =>
      compactEqualityValue(field, compactDocumentEqualityValue(document, field))
    );
    if (equalityValues.some((value) => value === null)) continue;

    const orderedValue = numericSortKey(readCompactOrderValue(document, definition.orderField));

    keys.push([
      ...compactIndexPrefix(document.collection, definition.code, equalityValues as KeyPart[]),
      orderedValue,
      document.id,
    ]);
  }

  for (const definition of COMPACT_ID_EQUALITY_INDEX_MANIFEST[document.collection] ?? []) {
    const value = indexValue(document.data[definition.field]);
    if (value !== null) keys.push([...compactIndexPrefix(document.collection, definition.code, [value]), document.id]);
  }

  if (document.collection === 'accountMeta') {
    const createdAtTimestamp = finiteFilterNumber(document.data.createdAtTimestamp);
    if (createdAtTimestamp !== null) {
      keys.push([...compactIndexPrefix(document.collection, 'c'), createdAtTimestamp, document.id]);
    }
  }

  for (const field of compactNumericFieldsForCollection(document.collection)) {
    const value = document.data[field];
    keys.push([...compactIndexPrefix(document.collection, `n:${field}`), numericSortKey(value), document.id]);
  }

  return keys;
};

const compactDocumentIndexCountKeys = (document: IndexerDocument): KeyPath[] => {
  const keys: KeyPath[] = [];
  for (const definition of COMPACT_INDEX_MANIFEST[document.collection] ?? []) {
    if (!definition.equalityFields.length) continue;
    if (!compactDefinitionMatchesDocument(definition, document)) continue;
    const equalityValues = definition.equalityFields.map((field) =>
      compactEqualityValue(field, compactDocumentEqualityValue(document, field))
    );
    if (equalityValues.some((value) => value === null)) continue;
    keys.push(indexCountKey(document.collection, definition.code, equalityValues as KeyPart[]));
  }
  return keys;
};

const indexCountKeyForCompactIndex = (key: unknown): KeyPath | null => {
  if (!Array.isArray(key) || key[0] !== 'x' || typeof key[1] !== 'string' || typeof key[2] !== 'string') return null;
  const collection = key[1] as IndexerCollection;
  const definition = (COMPACT_INDEX_MANIFEST[collection] ?? []).find((candidate) => candidate.code === key[2]);
  if (!definition?.equalityFields.length || key.length !== 5 + definition.equalityFields.length) return null;
  return indexCountKey(collection, definition.code, key.slice(3, 3 + definition.equalityFields.length) as KeyPart[]);
};

/** Shared with the read-only audit command to verify sampled index coverage. */
export const compactIndexKeysForDocument = (document: IndexerDocument): KeyPath[] =>
  compactDocumentIndexKeys(document);

const matchesDocumentFilter = (document: IndexerDocument, filter: RepositoryQueryArgs['filter']): boolean =>
  matchesFilter(queryableData(document), filter);

const documentOrderValue = (document: IndexerDocument, field: string): unknown => {
  if (field === 'id') return document.id;
  if (field === 'timestamp') return document.timestamp ?? document.data.timestamp;
  if (field === 'blockHeight') return document.blockHeight ?? document.data.blockHeight;

  return document.data[field];
};

const sortIndexerDocuments = (documents: IndexerDocument[], orderBy: RepositoryQueryArgs['orderBy']): IndexerDocument[] => {
  const { field, direction } = getOrderField(orderBy);
  const factor = direction === 'desc' ? -1 : 1;

  return [...documents].sort((left, right) => {
    const comparison = compareDocumentOrderValues(
      documentOrderValue(left, field),
      documentOrderValue(right, field),
      field,
      direction
    );
    if (comparison !== 0) return comparison;
    if (left.id === right.id) return 0;

    return (left.id < right.id ? -1 : 1) * factor;
  });
};

const isFilterRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Shared release/backup readiness check; a building or malformed marker is never ready. */
export const swapAssetIndexIsReady = (value: unknown): boolean =>
  isFilterRecord(value) && value.version === 1 && value.status === 'ready' &&
  Object.keys(value).sort().join(',') === 'status,version';

const isEmptyFilter = (filter: RepositoryQueryArgs['filter']): boolean => {
  if (!filter) return true;
  if (!isFilterRecord(filter)) return false;
  const entries = Object.entries(filter);
  if (!entries.length) return true;
  return entries.every(
    ([field, condition]) =>
      field === 'and' && Array.isArray(condition) && condition.every((nested) => isEmptyFilter(nested as RepositoryQueryArgs['filter']))
  );
};

const readEqualValue = (_field: string, condition: unknown): unknown => {
  if (!isFilterRecord(condition)) return condition;

  return condition.equalTo ?? condition.eq;
};

const collectEqualities = (filter: RepositoryQueryArgs['filter']): Array<{ field: string; value: string | number | boolean }> => {
  if (!filter || !isFilterRecord(filter)) return [];

  const equalities: Array<{ field: string; value: string | number | boolean }> = [];

  for (const [field, condition] of Object.entries(filter)) {
    // A one-branch OR has the same mandatory predicates as its child.
    // Never extract a common equality from a multi-branch OR.
    if (Array.isArray(condition) && (field === 'and' || (field === 'or' && condition.length === 1))) {
      for (const item of condition) equalities.push(...collectEqualities(item as RepositoryQueryArgs['filter']));
      continue;
    }

    if (field === 'or') continue;

    if (field === 'data' && isFilterRecord(condition) && isFilterRecord(condition.contains)) {
      const entries = Object.entries(condition.contains);
      if (entries.length === 1) {
        const [payloadField, payloadValue] = entries[0]!;
        const pseudoField = payloadField === 'to' ? 'payloadTo' : payloadField === 'assetId' ? 'payloadAssetId' : null;
        const value = pseudoField ? compactEqualityValue(pseudoField, payloadValue) : null;
        if (pseudoField && value !== null) equalities.push({ field: pseudoField, value });
      }
      continue;
    }

    const value = compactEqualityValue(field, readEqualValue(field, condition));
    if (value !== null) equalities.push({ field, value });
  }

  return equalities;
};

const findOrItems = (filter: RepositoryQueryArgs['filter']): unknown[] | null => {
  if (!filter || !isFilterRecord(filter)) return null;
  if (Array.isArray(filter.or)) {
    if (filter.or.length > 1) return filter.or;
    if (filter.or.length === 1) {
      const nested = findOrItems(filter.or[0] as RepositoryQueryArgs['filter']);
      if (nested) return nested;
    }
  }

  if (Array.isArray(filter.and)) {
    for (const item of filter.and) {
      const nested = findOrItems(item as RepositoryQueryArgs['filter']);
      if (nested) return nested;
    }
  }

  return null;
};

const collectOrEqualities = (filter: RepositoryQueryArgs['filter']): Array<{ field: string; value: string | number | boolean }> | null => {
  const orItems = findOrItems(filter);
  if (!orItems) return null;

  const branches = orItems
    .map((item) =>
      collectEqualities(item as RepositoryQueryArgs['filter']).find((entry) => COMPACT_EQUALITY_FIELDS.has(entry.field))
    )
    .filter((entry): entry is { field: string; value: string | number | boolean } => Boolean(entry));

  return branches.length === orItems.length ? branches : null;
};

const finiteFilterNumber = (value: unknown): number | null => {
  if (value === null || value === undefined || value === 'null') return null;
  const parsed = Number(value);

  return Number.isFinite(parsed) ? parsed : null;
};

const exactFilterDecimal = (value: unknown): string | null => {
  if (value === null || value === undefined || value === 'null' || typeof value === 'boolean') return null;

  try {
    const normalized = normalizeDecimal(value);
    if (normalized.sign === 0) return '0';
    return `${normalized.sign < 0 ? '-' : ''}${normalized.integer}${
      normalized.fraction ? `.${normalized.fraction}` : ''
    }`;
  } catch {
    return null;
  }
};

const mergeLowerBound = (current: NumericRangeBound | undefined, next: NumericRangeBound): NumericRangeBound => {
  if (!current || next.value > current.value) return next;
  if (next.value < current.value) return current;

  return { value: current.value, inclusive: current.inclusive && next.inclusive };
};

const mergeUpperBound = (current: NumericRangeBound | undefined, next: NumericRangeBound): NumericRangeBound => {
  if (!current || next.value < current.value) return next;
  if (next.value > current.value) return current;

  return { value: current.value, inclusive: current.inclusive && next.inclusive };
};

const mergeExactLowerBound = (
  current: ExactNumericRangeBound | undefined,
  next: ExactNumericRangeBound
): ExactNumericRangeBound => {
  if (!current) return next;
  const currentKey = numericSortKey(current.value);
  const nextKey = numericSortKey(next.value);
  if (nextKey > currentKey) return next;
  if (nextKey < currentKey) return current;

  return { value: current.value, inclusive: current.inclusive && next.inclusive };
};

const mergeExactUpperBound = (
  current: ExactNumericRangeBound | undefined,
  next: ExactNumericRangeBound
): ExactNumericRangeBound => {
  if (!current) return next;
  const currentKey = numericSortKey(current.value);
  const nextKey = numericSortKey(next.value);
  if (nextKey < currentKey) return next;
  if (nextKey > currentKey) return current;

  return { value: current.value, inclusive: current.inclusive && next.inclusive };
};

const collectNumericRangeBounds = (
  filter: RepositoryQueryArgs['filter'],
  field: string,
  bounds: NumericRangeBounds = {}
): NumericRangeBounds => {
  if (!filter || !isFilterRecord(filter)) return bounds;

  for (const [filterField, condition] of Object.entries(filter)) {
    if (Array.isArray(condition) && (filterField === 'and' || (filterField === 'or' && condition.length === 1))) {
      for (const item of condition) collectNumericRangeBounds(item as RepositoryQueryArgs['filter'], field, bounds);
      continue;
    }
    if (filterField === 'or' || filterField !== field) continue;

    if (!isFilterRecord(condition)) {
      const value = finiteFilterNumber(condition);
      if (value !== null) {
        bounds.lower = mergeLowerBound(bounds.lower, { value, inclusive: true });
        bounds.upper = mergeUpperBound(bounds.upper, { value, inclusive: true });
      }
      continue;
    }

    for (const [operator, expected] of Object.entries(condition)) {
      const value = finiteFilterNumber(expected);
      if (value === null) continue;

      if (operator === 'equalTo' || operator === 'eq') {
        bounds.lower = mergeLowerBound(bounds.lower, { value, inclusive: true });
        bounds.upper = mergeUpperBound(bounds.upper, { value, inclusive: true });
      } else if (operator === 'greaterThan' || operator === 'gt') {
        bounds.lower = mergeLowerBound(bounds.lower, { value, inclusive: false });
      } else if (operator === 'greaterThanOrEqualTo' || operator === 'gte') {
        bounds.lower = mergeLowerBound(bounds.lower, { value, inclusive: true });
      } else if (operator === 'lessThan' || operator === 'lt') {
        bounds.upper = mergeUpperBound(bounds.upper, { value, inclusive: false });
      } else if (operator === 'lessThanOrEqualTo' || operator === 'lte') {
        bounds.upper = mergeUpperBound(bounds.upper, { value, inclusive: true });
      }
    }
  }

  return bounds;
};

/**
 * Collects JSON-decimal range bounds without passing token amounts through a
 * binary floating-point number. Public filters permit values wider than the
 * JavaScript safe-integer range, so their storage boundary must use the same
 * canonical decimal representation as the index key itself.
 */
const collectExactNumericRangeBounds = (
  filter: RepositoryQueryArgs['filter'],
  field: string,
  bounds: ExactNumericRangeBounds = {}
): ExactNumericRangeBounds => {
  if (!filter || !isFilterRecord(filter)) return bounds;

  for (const [filterField, condition] of Object.entries(filter)) {
    if (Array.isArray(condition) && (filterField === 'and' || (filterField === 'or' && condition.length === 1))) {
      for (const item of condition) {
        collectExactNumericRangeBounds(item as RepositoryQueryArgs['filter'], field, bounds);
      }
      continue;
    }
    if (filterField === 'or' || filterField !== field) continue;

    if (!isFilterRecord(condition)) {
      const value = exactFilterDecimal(condition);
      if (value !== null) {
        bounds.lower = mergeExactLowerBound(bounds.lower, { value, inclusive: true });
        bounds.upper = mergeExactUpperBound(bounds.upper, { value, inclusive: true });
      }
      continue;
    }

    for (const [operator, expected] of Object.entries(condition)) {
      const value = exactFilterDecimal(expected);
      if (value === null) continue;

      if (operator === 'equalTo' || operator === 'eq') {
        bounds.lower = mergeExactLowerBound(bounds.lower, { value, inclusive: true });
        bounds.upper = mergeExactUpperBound(bounds.upper, { value, inclusive: true });
      } else if (operator === 'greaterThan' || operator === 'gt') {
        bounds.lower = mergeExactLowerBound(bounds.lower, { value, inclusive: false });
      } else if (operator === 'greaterThanOrEqualTo' || operator === 'gte') {
        bounds.lower = mergeExactLowerBound(bounds.lower, { value, inclusive: true });
      } else if (operator === 'lessThan' || operator === 'lt') {
        bounds.upper = mergeExactUpperBound(bounds.upper, { value, inclusive: false });
      } else if (operator === 'lessThanOrEqualTo' || operator === 'lte') {
        bounds.upper = mergeExactUpperBound(bounds.upper, { value, inclusive: true });
      }
    }
  }

  return bounds;
};

const isNullishFilterValue = (value: unknown): boolean =>
  value === null || value === undefined || value === 'null';

const compactFilterCoveredByIndex = (
  filter: RepositoryQueryArgs['filter'],
  equalityFields: readonly string[],
  equalityValues: readonly KeyPart[],
  rangeField: string,
  predicateEqualities: Readonly<Record<string, string>> = {}
): boolean => {
  const expectedEqualities = new Map<string, KeyPart>([
    ...Object.entries(predicateEqualities),
    ...equalityFields.map((field, index) => [field, equalityValues[index]] as const),
  ]);
  const seenEqualities = new Set<string>();
  const visit = (value: RepositoryQueryArgs['filter']): boolean => {
    if (!value) return true;
    if (!isFilterRecord(value)) return false;

    for (const [field, condition] of Object.entries(value)) {
      if (field === 'and' || (field === 'or' && Array.isArray(condition) && condition.length === 1)) {
        if (!Array.isArray(condition) || !condition.every((entry) => visit(entry as RepositoryQueryArgs['filter']))) {
          return false;
        }
        continue;
      }
      if (field === 'or') return false;

      if (expectedEqualities.has(field)) {
        const expected = expectedEqualities.get(field);
        if (!isFilterRecord(condition)) {
          const actual = compactEqualityValue(field, condition);
          if (actual === null || actual !== expected) return false;
          seenEqualities.add(field);
          continue;
        }

        let constrained = false;
        for (const [operator, candidate] of Object.entries(condition)) {
          if (isNullishFilterValue(candidate)) continue;
          if (operator !== 'equalTo' && operator !== 'eq') return false;
          const actual = compactEqualityValue(field, candidate);
          if (actual === null || actual !== expected) return false;
          constrained = true;
        }
        if (constrained) seenEqualities.add(field);
        continue;
      }

      if (field !== rangeField) return false;
      if (!isFilterRecord(condition)) {
        if (typeof condition !== 'number' || finiteFilterNumber(condition) === null) return false;
        continue;
      }

      for (const [operator, candidate] of Object.entries(condition)) {
        if (isNullishFilterValue(candidate)) continue;
        if (!['equalTo', 'eq', 'greaterThan', 'gt', 'greaterThanOrEqualTo', 'gte', 'lessThan', 'lt', 'lessThanOrEqualTo', 'lte'].includes(operator)) {
          return false;
        }
        if ((operator === 'equalTo' || operator === 'eq') && typeof candidate !== 'number') return false;
        if (finiteFilterNumber(candidate) === null) return false;
      }
    }

    return true;
  };

  return visit(filter) && [...expectedEqualities.keys()].every((field) => seenEqualities.has(field));
};

const orderedPositionForArgs = (
  args: RepositoryQueryArgs,
  field: string,
  direction: 'asc' | 'desc',
  transform: (value: string | number | null) => string | number | null = (value) => value
): OrderedPosition | null => {
  const keyset = args.offset === null || args.offset === undefined ? args.keyset ?? null : null;
  if (keyset) {
    const numeric = NUMERIC_ORDER_FIELDS.has(field);
    if (keyset.field !== field || keyset.direction !== direction || keyset.numeric !== numeric) {
      throw new Error('Pagination cursor does not match the requested order');
    }
    return { value: transform(keyset.value), id: keyset.id };
  }

  if (args.seek?.field !== field || (args.seek.direction ?? 'asc') !== direction) return null;

  return { value: transform(args.seek.value), id: args.seek.id };
};

const rangeForOrderedPrefix = (
  prefix: KeyPath,
  direction: 'asc' | 'desc',
  bounds: OrderedRangeBounds = {},
  position: OrderedPosition | null = null,
  transformBound: (value: number | string) => KeyPart = (value) => value,
  trailingNullKey: KeyPart | null = null
): Record<string, unknown> => {
  const lowerKey: KeyPath = bounds.lower
    ? bounds.lower.inclusive
      ? [...prefix, transformBound(bounds.lower.value)]
      : [...prefix, transformBound(bounds.lower.value), HIGH_KEY]
    : prefix;
  const upperKey: KeyPath = bounds.upper
    ? bounds.upper.inclusive
      ? [...prefix, transformBound(bounds.upper.value), HIGH_KEY]
      : [...prefix, transformBound(bounds.upper.value)]
    : trailingNullKey !== null && (bounds.lower || bounds.upper)
      ? [...prefix, trailingNullKey]
      : [...prefix, HIGH_KEY];
  let start = direction === 'desc' ? upperKey : lowerKey;
  const end = direction === 'desc' ? lowerKey : upperKey;
  let exclusiveStart = false;

  if (position) {
    start = [...prefix, position.value, position.id];
    exclusiveStart = true;
  }

  return {
    start,
    end,
    // The binding swaps reverse traversal bounds before applying these flags:
    // the descending cursor is the native upper bound, excluded by inclusiveEnd.
    inclusiveEnd: !(position && direction === 'desc'),
    reverse: direction === 'desc',
    values: false,
    ...(exclusiveStart ? { exclusiveStart: true } : {}),
  };
};

const rangeForDocumentOrder = (
  collection: IndexerCollection,
  direction: 'asc' | 'desc',
  position: OrderedPosition | null
): Record<string, unknown> => {
  const prefix: KeyPath = ['d', collection];
  const options = rangeForPrefix(prefix, { reverse: direction === 'desc' });
  if (position) {
    options.start = documentKey(collection, String(position.value));
    if (direction === 'desc') options.inclusiveEnd = false;
    else options.exclusiveStart = true;
  }

  return options;
};

const keyId = (key: unknown): string | null => {
  if (!Array.isArray(key)) return null;
  const id = key[key.length - 1];

  return typeof id === 'string' ? id : null;
};

const documentIdentityFromKey = (key: unknown): { collection: IndexerCollection; id: string } | null => {
  if (
    !Array.isArray(key) ||
    key.length !== 3 ||
    key[0] !== 'd' ||
    typeof key[1] !== 'string' ||
    !INDEXER_COLLECTIONS.includes(key[1] as IndexerCollection) ||
    typeof key[2] !== 'string'
  ) {
    return null;
  }

  return { collection: key[1] as IndexerCollection, id: key[2] };
};

const selectCompactDefinition = (
  collection: IndexerCollection,
  field: CompactIndexOrderField,
  equalities: Array<{ field: string; value: string | number | boolean }>
): { definition: CompactIndexDefinition; values: KeyPart[] } | null => {
  const candidates: Array<{ definition: CompactIndexDefinition; values: KeyPart[] }> = [];
  for (const definition of COMPACT_INDEX_MANIFEST[collection] ?? []) {
    if (definition.orderField !== field) continue;
    if (
      !Object.entries(definition.when ?? {}).every(([whenField, whenValue]) =>
        equalities.some((entry) => entry.field === whenField && entry.value === whenValue)
      )
    ) continue;

    const values = definition.equalityFields.map(
      (equalityField) => equalities.find((entry) => entry.field === equalityField)?.value ?? null
    );
    if (values.some((value) => value === null)) continue;
    candidates.push({ definition, values });
  }
  candidates.sort(
    (left, right) =>
      right.definition.equalityFields.length - left.definition.equalityFields.length ||
      Object.keys(right.definition.when ?? {}).length - Object.keys(left.definition.when ?? {}).length
  );

  return candidates[0] ?? null;
};

const compactFilterValues = (
  filter: RepositoryQueryArgs['filter'],
  field: string
): Array<string | number | boolean> | null => {
  if (!filter || !isFilterRecord(filter)) return null;
  const condition = filter[field];
  if (condition !== undefined) {
    if (!isFilterRecord(condition)) {
      const scalar = indexValue(condition);
      return scalar === null ? null : [scalar];
    }
    const equal = indexValue(condition.equalTo ?? condition.eq);
    if (equal !== null) return [equal];
    if (Array.isArray(condition.in)) {
      const values = condition.in.map(indexValue).filter((value): value is string | number | boolean => value !== null);
      return values.length === condition.in.length ? [...new Set(values)] : null;
    }
  }

  if (Array.isArray(filter.and)) {
    for (const nested of filter.and) {
      const values = compactFilterValues(nested as RepositoryQueryArgs['filter'], field);
      if (values) return values;
    }
  }
  if (Array.isArray(filter.or) && filter.or.length === 1) {
    return compactFilterValues(filter.or[0] as RepositoryQueryArgs['filter'], field);
  }
  return null;
};

const sourceForCompactIdEquality = (
  collection: IndexerCollection,
  filter: RepositoryQueryArgs['filter'],
  direction: 'asc' | 'desc'
): QuerySource | null => {
  const definitions = COMPACT_ID_EQUALITY_INDEX_MANIFEST[collection] ?? [];
  const orItems = findOrItems(filter);
  if (orItems) {
    const selected = orItems.map((item) => {
      for (const definition of definitions) {
        const values = compactFilterValues(item as RepositoryQueryArgs['filter'], definition.field);
        if (values?.length) return { definition, values };
      }
      return null;
    });
    if (selected.every((entry): entry is NonNullable<typeof entry> => entry !== null)) {
      return {
        ranges: selected.flatMap(({ definition, values }) =>
          values.map((value) => ({
            keyKind: 'index' as const,
            options: rangeForPrefix(compactIndexPrefix(collection, definition.code, [value]), {
              values: false,
              reverse: direction === 'desc',
            }),
          }))
        ),
        preservesOrder: false,
        boundedSort: true,
        reason: 'x:or-id-equality',
      };
    }
  }

  for (const definition of definitions) {
    const values = compactFilterValues(filter, definition.field);
    if (!values?.length) continue;
    return {
      ranges: values.map((value) => ({
        keyKind: 'index' as const,
        options: rangeForPrefix(compactIndexPrefix(collection, definition.code, [value]), {
          values: false,
          reverse: direction === 'desc',
        }),
      })),
      preservesOrder: values.length === 1,
      boundedSort: values.length > 1,
      reason: `x:${definition.code}`,
    };
  }
  return null;
};

const sourceForDirectIdSet = (
  collection: IndexerCollection,
  filter: RepositoryQueryArgs['filter']
): QuerySource | null => {
  const values = compactFilterValues(filter, 'id');
  if (!values?.length) return null;
  const ids = [...new Set(values.map(String))];
  return {
    ranges: ids.map((id) => ({ keyKind: 'document' as const, options: { key: documentKey(collection, id) } })),
    preservesOrder: ids.length === 1,
    boundedSort: ids.length > 1,
    reason: 'x:id-set',
  };
};

const dedupeIndexRanges = (ranges: IndexRange[]): IndexRange[] => {
  const deduped: IndexRange[] = [];
  for (const range of ranges) {
    if (!deduped.some((candidate) => isDeepStrictEqual(candidate, range))) deduped.push(range);
  }
  return deduped;
};

/**
 * Returns a bounded union that is guaranteed to cover every document matching
 * the filter. Filter object fields and `and` members are conjunctive, so any
 * one bounded child is a sufficient source. Every `or` branch must have its
 * own bounded source or the projection is unsafe and the caller must fall
 * back to another plan.
 */
const boundedIdProjectionRanges = (
  collection: IndexerCollection,
  filter: RepositoryQueryArgs['filter'],
  numericFields: ReadonlySet<string>
): IndexRange[] | null => {
  if (!filter || !isFilterRecord(filter)) return null;
  const conjunctiveSources: IndexRange[][] = [];

  for (const [field, condition] of Object.entries(filter)) {
    if (field === 'and') {
      if (!Array.isArray(condition)) continue;
      for (const item of condition) {
        const ranges = boundedIdProjectionRanges(
          collection,
          item as RepositoryQueryArgs['filter'],
          numericFields
        );
        if (ranges) conjunctiveSources.push(ranges);
      }
      continue;
    }

    if (field === 'or') {
      if (!Array.isArray(condition) || !condition.length) continue;
      const branches = condition.map((item) =>
        boundedIdProjectionRanges(collection, item as RepositoryQueryArgs['filter'], numericFields)
      );
      if (branches.every((ranges): ranges is IndexRange[] => ranges !== null)) {
        conjunctiveSources.push(dedupeIndexRanges(branches.flat()));
      }
      continue;
    }

    if (field === 'id') {
      const values = compactFilterValues({ id: condition }, 'id');
      if (values?.length) {
        conjunctiveSources.push(
          [...new Set(values.map(String))].map((id) => ({
            keyKind: 'document' as const,
            options: { key: documentKey(collection, id) },
          }))
        );
      }
      continue;
    }

    if (!numericFields.has(field)) continue;
    const bounds = collectExactNumericRangeBounds({ [field]: condition }, field);
    if (!bounds.lower && !bounds.upper) continue;
    conjunctiveSources.push([
      {
        keyKind: 'index',
        options: rangeForOrderedPrefix(
          compactIndexPrefix(collection, `n:${field}`),
          'asc',
          bounds,
          null,
          numericSortKey,
          '3'
        ),
      },
    ]);
  }

  if (!conjunctiveSources.length) return null;
  conjunctiveSources.sort((left, right) => left.length - right.length);
  return dedupeIndexRanges(conjunctiveSources[0]!);
};

const sourceForNumericIdProjection = (
  collection: IndexerCollection,
  filter: RepositoryQueryArgs['filter'],
  fields: readonly string[],
  reason: string
): QuerySource | null => {
  const ranges = boundedIdProjectionRanges(collection, filter, new Set(fields));
  if (!ranges?.length) return null;
  return { ranges, preservesOrder: false, boundedSort: true, reason };
};

const sourceForHistoryIdSignatureBlockRange = (
  filter: RepositoryQueryArgs['filter']
): QuerySource | null => {
  const bounds = collectNumericRangeBounds(filter, 'blockHeight');
  if (!bounds.lower && !bounds.upper) return null;
  const common = collectEqualities(filter);
  const branches = findOrItems(filter);
  const candidates = branches?.length
    ? branches.map((branch) => [...common, ...collectEqualities(branch as RepositoryQueryArgs['filter'])])
    : [common];
  const selected = candidates.map((equalities) =>
    selectCompactDefinition('historyElements', 'blockHeight', equalities)
  );
  if (selected.some((entry) => !entry || entry.definition.equalityFields.length === 0)) return null;

  return {
    ranges: selected.map((entry) => {
      if (!entry) throw new Error('History signature source selection became inconsistent');
      return {
        keyKind: 'index' as const,
        options: rangeForOrderedPrefix(
          compactIndexPrefix('historyElements', entry.definition.code, entry.values),
          'asc',
          bounds,
          null,
          numericSortKey,
          '3'
        ),
      };
    }),
    preservesOrder: false,
    boundedSort: true,
    reason: 'x:history-signature-block-id',
  };
};

/** Finds a membership predicate required by every result, never by one OR branch. */
const conjunctiveHistoryAsset = (filter: RepositoryQueryArgs['filter']): string | null => {
  if (!isFilterRecord(filter)) return null;
  const condition = filter.dataAssets;
  if (isFilterRecord(condition)) {
    const value = condition.contains;
    // A scalar "null" is ignored by matchesComparison, so it cannot anchor an index.
    if (typeof value === 'string' && value !== 'null') return value;
    if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string')) {
      return value[0] as string;
    }
  }
  if (Array.isArray(filter.and)) {
    for (const child of filter.and) {
      const asset = conjunctiveHistoryAsset(child as RepositoryQueryArgs['filter']);
      if (asset !== null) return asset;
    }
  }
  if (Array.isArray(filter.or) && filter.or.length === 1) {
    return conjunctiveHistoryAsset(filter.or[0] as RepositoryQueryArgs['filter']);
  }
  return null;
};

const sourceForHistorySwapAssetTimestamp = (
  equalities: Array<{ field: string; value: string | number | boolean }>,
  direction: 'asc' | 'desc',
  args: RepositoryQueryArgs
): QuerySource | null => {
  if (!equalities.some(({ field, value }) => field === 'module' && value === 'liquidityProxy') ||
      !equalities.some(({ field, value }) => field === 'method' && value === 'swap')) return null;
  const asset = conjunctiveHistoryAsset(args.filter);
  if (asset === null || asset.length > MAX_DOCUMENT_DATA_STRING_LENGTH) return null;
  const bounds = collectNumericRangeBounds(args.filter, 'timestamp');
  return {
    ranges: [{
      keyKind: 'index',
      options: rangeForOrderedPrefix(
        compactIndexPrefix('historyElements', SWAP_ASSET_INDEX_CODE, [swapAssetIndexValue(asset)]), direction, bounds,
        orderedPositionForArgs(args, 'timestamp', direction, numericSortKey), numericSortKey, '3'
      ),
    }],
    preservesOrder: true,
    reason: `x:${SWAP_ASSET_INDEX_CODE}`,
  };
};

const sourceForCompactOrderedRange = (
  collection: IndexerCollection,
  selected: { definition: CompactIndexDefinition; values: KeyPart[] },
  direction: 'asc' | 'desc',
  args: RepositoryQueryArgs
): QuerySource => {
  const { definition, values } = selected;
  const prefix = compactIndexPrefix(collection, definition.code, values);
  const bounds = collectNumericRangeBounds(args.filter, definition.orderField);
  const position = orderedPositionForArgs(args, definition.orderField, direction, numericSortKey);
  const exactlyCovered = compactFilterCoveredByIndex(
    args.filter,
    definition.equalityFields,
    values,
    definition.orderField,
    definition.when
  );
  const unbounded = !bounds.lower && !bounds.upper;
  const exactCountKeys =
    exactlyCovered && unbounded
      ? definition.equalityFields.length
        ? [indexCountKey(collection, definition.code, values)]
        : Object.keys(definition.when ?? {}).length === 0
          ? [countKey(collection)]
          : undefined
      : undefined;

  return {
    ranges: [
      {
        keyKind: 'index',
        options: rangeForOrderedPrefix(prefix, direction, bounds, position, numericSortKey, '3'),
      },
    ],
    preservesOrder: true,
    reason: `x:${definition.code}`,
    exactCountKeys,
  };
};

const isAfterQueryPosition = (document: IndexerDocument, args: RepositoryQueryArgs): boolean => {
  const keyset = args.offset === null || args.offset === undefined ? args.keyset ?? null : null;
  if (keyset) {
    const actual = documentOrderValue(document, keyset.field);
    const cursorValue = keyset.numeric ? keyset.value : decodeFallbackCursorValue(keyset.value);
    const comparison = compareDocumentOrderValues(actual, cursorValue, keyset.field, keyset.direction);
    if (comparison === 0) {
      return keyset.direction === 'desc' ? document.id < keyset.id : document.id > keyset.id;
    }

    return comparison > 0;
  }

  const seek = args.seek;
  if (!seek) return true;

  const value = readDocumentPosition(document, seek.field);
  const direction = seek.direction ?? 'asc';
  const comparison = compareDocumentOrderValues(value, seek.value, seek.field, direction);
  if (comparison === 0) return direction === 'desc' ? document.id < seek.id : document.id > seek.id;

  return comparison > 0;
};

const cursorForIndexerDocument = (
  collection: IndexerCollection,
  document: IndexerDocument,
  args: RepositoryQueryArgs
): string => {
  const { field, direction } = getOrderField(args.orderBy);
  const numeric = NUMERIC_ORDER_FIELDS.has(field);

  return encodeRepositoryCursor({
    scope: createRepositoryCursorScope(collection, args.orderBy, args.filter),
    field,
    direction,
    numeric,
    value:
      !numeric && field !== 'id'
        ? encodeFallbackCursorValue(documentOrderValue(document, field))
        : normalizeRepositoryCursorValue(documentOrderValue(document, field), numeric),
    id: document.id,
  });
};

/**
 * Before a valid-prefix open: whether a strict, read-only open accepts the WAL (`sound`) or refuses it (`failed`, with
 * its message), or there is no read-only handle to ask. It reads only; the shared lock is released on return.
 */
function inspectWalTail(binding: KasumiBinding, path: string | undefined):
  { kind: 'sound' | 'failed' | 'unchecked'; message: string } {
  if (!path || typeof binding.ReadOnlyLiveDatabase?.open !== 'function') return { kind: 'unchecked', message: 'no read-only handle' };
  try {
    binding.ReadOnlyLiveDatabase.open(path, { allowIncompleteTail: true }).close();
    return { kind: 'sound', message: '' };
  } catch (error) {
    return { kind: 'failed', message: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Beside the database directory, never inside it: written when an interval-durability writer is fenced. While it
 * exists no writer opens the database, so a supervisor's automatic restart cannot build on WAL frames that the page
 * cache still holds but the device may not (README, "Kasumi write durability").
 */
export const kasumiFenceMarkerPath = (path: string): string => `${path}.fenced.json`;

/** The durability and WAL recovery the operator chose for the combined service writer; the defaults when unset. */
function serviceWriterOptions(config: AppConfig): KasumiWriterOptions {
  return {
    ...(config.kasumiDurability === 'interval'
      ? { durability: { mode: 'interval' as const, syncIntervalMs: config.kasumiSyncIntervalMs ?? 1_000 } } : {}),
    ...(config.kasumiWalRecovery === 'valid-prefix' ? { walRecovery: 'valid-prefix' as const } : {}),
  };
}

export class KasumiRepository implements IndexerRepository {
  private readonly db: RepositoryStorage;
  private readonly statsWriter: boolean;
  private readonly config: AppConfig;
  private readonly readOnly: boolean;
  private readonly documentCompression: 'none' | 'brotli';
  private documentFormatVersion = STORAGE_FORMAT_VERSION;
  private readonly allowIncompleteMigration: boolean;
  private readonly events = new EventEmitter();
  private readonly watchQueueMax: number;
  private readonly queryMaxScannedRows: number;
  private readonly documentCacheMax: number;
  private readonly documentCacheMaxBytes: number;
  private readonly documentCache = new Map<string, { document: IndexerDocument; bytes: number }>();
  private readonly watchSubscribers = new Map<number, WatchSubscriber>();
  private documentCacheBytes = 0;
  private watchQueueDrops = 0;
  private nextWatchSubscriberId = 1;
  private incomingBridgeIndex = new IncomingBridgeHistoryIndex();
  private recipientIndex = new WalletRecipientIndex();
  private writeQueue = Promise.resolve();
  private preparePromise: Promise<void> | null = null;
  private compactIndexValidationPromise: Promise<void> | null = null;
  private prepared = false;
  private closing = false;
  private closePromise: Promise<void> | null = null;

  constructor(config: AppConfig, options: KasumiRepositoryOptions = {}) {
    this.config = config;
    this.documentCompression = config.kasumiDocumentCompression ?? 'none';
    if (this.documentCompression !== 'none' && this.documentCompression !== 'brotli') {
      throw new Error('Unsupported Kasumi document compression');
    }
    this.readOnly = options.readOnly === true;
    this.allowIncompleteMigration = options.allowIncompleteMigration === true;
    this.watchQueueMax = config.kasumiWatchQueueMax;
    this.queryMaxScannedRows = config.kasumiQueryMaxScannedRows;
    if (config.storageEngine !== 'kasumi') throw new Error('The embedded repository requires STORAGE_ENGINE=kasumi');
    if (options.throughSequence !== undefined && !this.readOnly) {
      throw new Error('A Kasumi commit sequence can only be pinned by a read-only repository');
    }
    const cacheBytes = config.kasumiReadCacheBytes ?? 0;
    // readConfig omits KASUMI_READ_CACHE_BYTES=0. Honor that explicit opt-out too.
    this.statsWriter = !this.readOnly && options.serviceWriter === true && Boolean(config.statsRecoveryAdmission) &&
      !config.kasumiDurability && !config.kasumiWalRecovery && config.kasumiReadCacheBytes === undefined &&
      process.env.KASUMI_READ_CACHE_BYTES === undefined;
    if (this.readOnly) {
      this.db = KasumiStorage.openReadOnly(config.kasumiPath, config.kasumiNativeModule, {
        throughSequence: options.throughSequence, ...(cacheBytes > 0 ? { cacheBytes } : {}),
      });
    } else {
      const binding = loadKasumiBinding(config.kasumiNativeModule);
      const writerOptions = {
        ...(options.serviceWriter === true ? serviceWriterOptions(config) : {}),
        ...(cacheBytes > 0 ? { cacheBytes } : {}),
        ...(this.statsWriter ? { statsWriter: true } : {}),
      };
      // An option the binding cannot honour is refused before anything is created.
      KasumiStorage.checkWriterOptions(binding, writerOptions);
      const marker = config.kasumiPath && isAbsolute(config.kasumiPath) ? kasumiFenceMarkerPath(config.kasumiPath) : undefined;
      if (marker && existsSync(marker)) {
        throw new Error(`Kasumi refuses to open a writer on ${config.kasumiPath}: ${marker} records a writer fenced after a ${
          ''}failed synchronization. Follow README "Kasumi write durability" (the fence), then remove the marker`);
      }
      // A missing directory is a configuration error unless a fresh database was explicitly requested.
      if (config.kasumiCreateIfMissing && config.kasumiPath && isAbsolute(config.kasumiPath) && !existsSync(config.kasumiPath)) {
        if (typeof binding.LiveDatabase.create !== 'function') throw new Error('The Kasumi binding cannot create a database');
        mkdirSync(dirname(config.kasumiPath), { recursive: true });
        binding.LiveDatabase.create(config.kasumiPath).close();
      }
      // Whether valid-prefix recovery will actually discard anything: a read-only open refuses an invalid frame.
      const walTail = writerOptions.walRecovery === 'valid-prefix' ? inspectWalTail(binding, config.kasumiPath) : undefined;
      // A WAL that passed the strict check is opened strictly: if it changed in between, the open refuses it rather
      // than discarding anything under a log line that says nothing was.
      const openOptions = walTail?.kind === 'sound' ? { ...writerOptions, walRecovery: 'strict' as const } : writerOptions;
      this.db = KasumiStorage.openExisting(config.kasumiPath, binding, openOptions);
      // Checked again under the writer lock: another writer may have been fenced, and written its marker, after the
      // check above. Native recovery has already run; nothing is committed here, and the handle is released.
      if (marker && existsSync(marker)) {
        try { this.db.close(); } catch { /* the refusal below is the error that matters */ }
        throw new Error(`Kasumi refuses to open a writer on ${config.kasumiPath}: ${marker} records a writer fenced after a ${
          ''}failed synchronization. Follow README "Kasumi write durability" (the fence), then remove the marker`);
      }
      if (this.db.durability.mode === 'interval') {
        console.warn(`Kasumi interval durability is enabled at commit sequence ${this.db.sequence()}: a power loss or a failed ${
          ''}write-back can lose every acknowledged commit above the last synchronized sequence. Kasumi aims to start a ${
          ''}synchronization ${this.db.durability.syncIntervalMs} ms after the oldest such commit, a scheduling target rather ${
          ''}than a bound. A process crash loses none by itself, and after a power loss the service can start normally at an ${
          ''}older sequence`);
        if (marker) {
          const path = config.kasumiPath;
          this.db.onFence = (fence) => {
            try {
              writeFileSync(marker, `${JSON.stringify({ ...fence, path, at: new Date().toISOString() })}\n`, { flag: 'wx', mode: 0o600 });
              // The interlock must survive a reboot until an operator removes it: the file, then its directory entry.
              for (const target of [marker, dirname(marker)]) {
                const fd = openSync(target, 'r');
                try { fsyncSync(fd); } finally { closeSync(fd); }
              }
            } catch (error) {
              console.error(`Kasumi could not write the fence marker ${marker}: stop the service before it restarts on its own, ${
                ''}then follow README "Kasumi write durability"`, error);
            }
          };
        }
      }
      if (walTail !== undefined) {
        const sequence = this.db.sequence();
        if (walTail.kind === 'sound') {
          console.warn(`Kasumi opened with strict WAL recovery at commit sequence ${sequence} although KASUMI_WAL_RECOVERY is ${
            ''}valid-prefix: a strict read-only check found no invalid frame, so nothing was discarded beyond a cut final ${
            ''}frame, which a strict open truncates too; remove KASUMI_WAL_RECOVERY`);
        } else if (walTail.kind === 'failed') {
          // A strict read-only check refused the WAL. A strict writer might still have opened it: it truncates a cut
          // final frame that this check can refuse. So valid-prefix may or may not have discarded anything.
          console.error(`Kasumi WAL failed a strict read-only check (${walTail.message}); valid-prefix recovery may have ${
            ''}discarded its tail, acknowledged commits included. The service starts at commit sequence ${sequence}: ${
            ''}compare it with the indexed height, then remove KASUMI_WAL_RECOVERY`);
        } else {
          console.warn(`Kasumi opened with valid-prefix WAL recovery at commit sequence ${sequence}; the WAL could not be ${
            ''}checked first (${walTail.message}), so an invalid tail may have been discarded; remove KASUMI_WAL_RECOVERY`);
        }
      }
    }
    this.documentCacheMax = config.kasumiDocumentCacheMax;
    this.documentCacheMaxBytes = config.kasumiDocumentCacheMaxBytes;
    metrics.setGauge('indexer_rocksdb_document_cache_entries', {}, 0);
    metrics.setGauge('indexer_rocksdb_document_cache_bytes', {}, 0);
  }

  static openReadOnly(config: AppConfig, throughSequence?: bigint): KasumiRepository {
    return new KasumiRepository(config, { readOnly: true, throughSequence });
  }

  /** The Kasumi commit sequence this repository observes (fixed for a read-only repository). */
  storageSequence(): bigint {
    return this.db.sequence();
  }

  async prepare(): Promise<void> {
    if (this.closing) throw new Error('Cannot prepare: Kasumi repository is closing');
    // A repeated preparation of a writer is a barrier for what was written since, as the first one is.
    if (this.prepared) return this.readOnly ? undefined : this.flushWrites();
    if (this.preparePromise) return this.preparePromise;

    const preparing = this.prepareCurrentFormat().finally(() => {
      if (this.preparePromise === preparing) this.preparePromise = null;
    });
    this.preparePromise = preparing;
    return preparing;
  }

  formatVersion(): number | null {
    const version = this.getMetadata<unknown>(STORAGE_FORMAT_METADATA_KEY);
    return Number.isSafeInteger(version) ? (version as number) : null;
  }

  /**
   * Reads the stored rows before prepare() can write anything, for an offline command that must qualify a database
   * under this repository's lock. It is refused once preparation has started.
   */
  inspectBeforePrepare<T>(inspect: (database: KasumiReadView) => T): T {
    if (this.prepared || this.preparePromise || this.closing) throw new Error('Cannot inspect before prepare: preparation has started');
    return inspect(this.db);
  }

  /** Runs synchronous offline inspection while this repository holds the Kasumi directory lock. */
  inspectCurrentSnapshot<T>(inspect: (database: KasumiReadView) => T): T {
    this.assertPrepared('inspect Kasumi');
    return inspect(this.db);
  }

  private async prepareCurrentFormat(): Promise<void> {
    const storedVersion = this.getMetadata<unknown>(STORAGE_FORMAT_METADATA_KEY);
    const requestedVersion = this.documentCompression === 'brotli' ? STORAGE_COMPRESSED_FORMAT_VERSION : STORAGE_FORMAT_VERSION;
    // Fence mode changes before index preparation or any metadata mutation.
    if (!this.readOnly && storedVersion !== undefined &&
        ((requestedVersion === STORAGE_COMPRESSED_FORMAT_VERSION && storedVersion !== requestedVersion) ||
         (storedVersion === STORAGE_COMPRESSED_FORMAT_VERSION && requestedVersion !== storedVersion))) {
      throw new Error('Unsupported Kasumi compression mode for existing database; brotli requires a fresh format-3 database or an explicitly opted-in format-3 resume');
    }
    if (storedVersion === undefined) {
      if (this.readOnly) {
        throw new Error('Kasumi is empty or unversioned; a read-only repository cannot initialize it');
      }
      if (this.hasAnyStoredKey()) {
        throw new Error(
          `Unsupported unversioned Kasumi at ${this.config.kasumiPath}; first-release storage must be rebuilt from an empty destination`
        );
      }
      await this.db.transaction(async (transaction) => {
        await transaction.put(metadataKey(STORAGE_FORMAT_METADATA_KEY), requestedVersion);
        await transaction.put(metadataKey(SWAP_ASSET_INDEX_METADATA_KEY), {
          version: 1, status: 'building', afterId: null,
        } satisfies SwapAssetIndexState);
      });
    } else if (storedVersion === 1 && this.readOnly) {
      throw new Error('Unsupported Kasumi format 1 for read-only use; complete writable prepare() to upgrade the swap-asset index to format 2 first');
    } else if (!storageFormatIsSupported(storedVersion) && (storedVersion !== 1 || this.readOnly)) {
      throw new Error(
        `Unsupported Kasumi format ${String(storedVersion)} at ${this.config.kasumiPath}; expected ${STORAGE_SUPPORTED_FORMAT_VERSIONS.join(', ')}`
      );
    }

    // Readers select capability from the stored marker, independent of writer options.
    this.documentFormatVersion = storedVersion === STORAGE_COMPRESSED_FORMAT_VERSION ||
      (storedVersion === undefined && requestedVersion === STORAGE_COMPRESSED_FORMAT_VERSION)
      ? STORAGE_COMPRESSED_FORMAT_VERSION : STORAGE_FORMAT_VERSION;

    if (this.hasStoredKeyWithPrefix(['i'])) {
      throw new Error(
        'Unsupported Kasumi index namespace keys detected; rebuild the first-release database from an empty destination'
      );
    }
    const migrationState = this.getMetadata<unknown>(POSTGRES_KASUMI_MIGRATION_STATE_KEY);
    if (migrationState !== undefined && !this.allowIncompleteMigration) {
      try {
        assertServeablePostgresKasumiMigrationState(migrationState);
      } catch (error) {
        if (error instanceof Error && /incomplete or failed PostgreSQL migration artifact/.test(error.message)) {
          throw error;
        }
        throw new Error(
          'Kasumi contains a malformed PostgreSQL migration artifact; resume or rebuild the migration before serving it',
          { cause: error }
        );
      }
    }
    if (storedVersion === 1) {
      // Old writers cannot maintain this derived index. Fence them before the
      // first batch so interruption or rollback can never silently stale it.
      if (this.getMetadata(SWAP_ASSET_INDEX_METADATA_KEY) !== undefined ||
          this.hasStoredKeyWithPrefix(['x', 'historyElements', SWAP_ASSET_INDEX_CODE])) {
        throw new Error('Kasumi format 1 has unexpected swap-asset index metadata or keys');
      }
      await this.db.transaction(async (transaction) => {
        await transaction.put(metadataKey(STORAGE_FORMAT_METADATA_KEY), STORAGE_FORMAT_VERSION);
        await transaction.put(metadataKey(SWAP_ASSET_INDEX_METADATA_KEY), {
          version: 1, status: 'building', afterId: null,
        } satisfies SwapAssetIndexState);
      });
    }
    await this.prepareHistorySwapAssetIndex();
    await this.prepareBurnOwnerIndex();
    // While prepare fences all queries and writes, read the primary documents in bounded pages.
    // Publish the projection only after all pages succeed, including on a retry or read-only open.
    const bridgeIndex = new IncomingBridgeHistoryIndex();
    const recipientIndex = new WalletRecipientIndex();
    let afterId: string | undefined;
    do {
      let scanned = 0;
      const start = afterId === undefined ? {} : { start: documentKey('historyElements', afterId), exclusiveStart: true };
      for (const entry of this.db.getRange(rangeForPrefix(['d', 'historyElements'], { ...start, limit: 256 }))) {
        if (this.closing) throw new Error('Incoming bridge history index preparation stopped during close');
        const id = keyId(entry.key);
        const document = id && this.decodeStoredDocument('historyElements', id, entry.value);
        if (!document) throw new Error('Invalid retained history document during bridge index preparation');
        bridgeIndex.update(document);
        recipientIndex.update(document);
        afterId = id;
        scanned++;
      }
      if (scanned < 256) break;
      await new Promise<void>((resolve) => setImmediate(resolve));
    } while (true);
    await recipientIndex.prepare();
    if (this.closing) throw new Error('Wallet history index preparation stopped during close');
    this.recipientIndex = recipientIndex;
    this.incomingBridgeIndex = bridgeIndex;
    this.prepared = true;
  }

  /** Re-derive before every writable open: older format-2 writers do not maintain this index. */
  private async prepareBurnOwnerIndex(): Promise<void> {
    const prefix = compactIndexPrefix('xorBurns', BURN_OWNER_INDEX_CODE, []);
    if (!this.readOnly) {
      // Queries/writes remain fenced by prepared=false. Each deletion batch is
      // bounded, and an interrupted open restarts this derived-only operation.
      let removed: number;
      do {
        if (this.closing) throw new Error('Kasumi burn-owner index preparation stopped during close');
        removed = 0;
        await this.db.transaction(async (transaction) => {
          removed = 0;
          for await (const entry of transaction.getRange(rangeForPrefix(prefix, {
            limit: BURN_OWNER_INDEX_BATCH_DOCUMENTS,
          }))) {
            await transaction.remove(entry.key);
            removed += 1;
          }
        });
      } while (removed !== 0);
    }

    let afterId: string | null = null;
    let complete = false;
    while (!complete) {
      if (this.closing) throw new Error('Kasumi burn-owner index preparation stopped during close');
      const options = rangeForPrefix(['d', 'xorBurns'], {
        limit: BURN_OWNER_INDEX_BATCH_DOCUMENTS,
        ...(afterId !== null ? { start: documentKey('xorBurns', afterId), exclusiveStart: true } : {}),
      });
      // Retry callbacks derive the same bounded page, without advancing the
      // outer cursor until the transaction has committed.
      let nextId: string | null = null;
      const preparePage = async (view: Pick<StorageReadView, 'getRange' | 'getSync'>,
        put?: (key: KeyPath) => Promise<unknown>): Promise<void> => {
        nextId = null;
        let retainedBytes = 0;
        for await (const entry of view.getRange(options)) {
          if (this.closing) throw new Error('Kasumi burn-owner index preparation stopped during close');
          const identity = documentIdentityFromKey(entry?.key);
          if (!identity || identity.collection !== 'xorBurns') throw new Error('Malformed burn-owner document key');
          const document = this.decodeStoredDocument(identity.collection, identity.id, entry?.value);
          if (!document) throw new Error(`Missing burn-owner document ${identity.id}`);
          const keys = compactDocumentIndexKeys(document);
          for (const key of keys) {
            if (put) await put(key);
            else if (view.getSync(key) !== 1) {
              throw new Error('Kasumi burn-owner index is incomplete; complete writable prepare() before read-only use');
            }
          }
          nextId = identity.id;
          retainedBytes += estimateRetainedValueBytes(document, BURN_OWNER_INDEX_BATCH_BYTES);
          retainedBytes += estimateRetainedValueBytes(keys, BURN_OWNER_INDEX_BATCH_BYTES);
          if (retainedBytes >= BURN_OWNER_INDEX_BATCH_BYTES) break;
        }
      };
      if (this.readOnly) await preparePage(this.db);
      else await this.db.transaction(async (transaction) => {
        await preparePage(transaction, (key) => transaction.put(key, 1));
      });
      complete = nextId === null;
      afterId = nextId;
    }
    if (!this.readOnly) await this.db.flush();
  }

  /** Batches derive keys and advance their resume position in the same native transaction. */
  private async prepareHistorySwapAssetIndex(): Promise<void> {
    const state = this.getMetadata<unknown>(SWAP_ASSET_INDEX_METADATA_KEY);
    const validateState = (value: unknown): SwapAssetIndexState | undefined => {
      if (value === undefined) return undefined;
      if (isFilterRecord(value) && value.version === 1) {
        const fields = Object.keys(value).sort().join(',');
        if (swapAssetIndexIsReady(value)) return { version: 1, status: 'ready' };
        if (value.status === 'building' && fields === 'afterId,status,version' &&
            (value.afterId === null || typeof value.afterId === 'string')) {
          if (value.afterId !== null) {
            try { assertValidDocumentId(value.afterId); } catch {
              throw new Error('Malformed Kasumi swap-asset index progress marker');
            }
          }
          return { version: 1, status: 'building', afterId: value.afterId };
        }
      }
      throw new Error('Malformed Kasumi swap-asset index progress marker');
    };
    let progress = validateState(state);
    if (progress === undefined) throw new Error('Kasumi format 2 is missing its swap-asset index progress marker');
    if (progress?.status === 'ready') return;
    if (this.readOnly) {
      throw new Error('Kasumi swap-asset index is incomplete; open a writable repository to complete prepare() before read-only use');
    }
    if (progress?.status === 'building' && progress.afterId !== null &&
        this.db.getSync(documentKey('historyElements', progress.afterId)) === undefined) {
      throw new Error('Kasumi swap-asset index resume document is missing');
    }
    while (progress?.status !== 'ready') {
      if (this.closing) throw new Error('Kasumi swap-asset index preparation stopped during close');
      const afterId = progress?.afterId ?? null;
      const startedAt = Date.now();
      let scanned = 0;
      let written = 0;
      let nextState: SwapAssetIndexState = { version: 1, status: 'ready' };
      await this.db.transaction(async (transaction) => {
        // Native retries rerun this entire callback; counters must describe that attempt.
        scanned = 0;
        written = 0;
        let retainedBytes = 0;
        const options = rangeForPrefix(['d', 'historyElements'], {
          limit: SWAP_ASSET_INDEX_BATCH_DOCUMENTS,
          ...(afterId !== null ? { start: documentKey('historyElements', afterId), exclusiveStart: true } : {}),
        });
        nextState = { version: 1, status: 'ready' };
        for await (const entry of transaction.getRange(options)) {
          if (this.closing) throw new Error('Kasumi swap-asset index preparation stopped during close');
          const identity = documentIdentityFromKey(entry?.key);
          if (!identity || identity.collection !== 'historyElements') {
            throw new Error('Kasumi swap-asset index preparation found a malformed history document key');
          }
          const document = this.decodeStoredDocument(identity.collection, identity.id, entry?.value);
          if (!document) throw new Error(`Kasumi swap-asset index preparation found a missing document ${identity.id}`);
          const keys = swapAssetDocumentIndexKeys(document);
          for (const key of keys) await transaction.put(key, 1);
          scanned += 1;
          written += keys.length;
          nextState = { version: 1, status: 'building', afterId: identity.id };
          retainedBytes += estimateRetainedValueBytes(document, SWAP_ASSET_INDEX_BATCH_BYTES);
          retainedBytes += estimateRetainedValueBytes(keys, SWAP_ASSET_INDEX_BATCH_BYTES);
          if (retainedBytes >= SWAP_ASSET_INDEX_BATCH_BYTES) break;
        }
        await transaction.put(metadataKey(SWAP_ASSET_INDEX_METADATA_KEY), nextState);
      });
      progress = validateState(this.getMetadata<unknown>(SWAP_ASSET_INDEX_METADATA_KEY));
      if (!isDeepStrictEqual(progress, nextState)) throw new Error('Kasumi swap-asset index progress did not commit');
      metrics.increment('indexer_rocksdb_swap_asset_index_prepared_documents_total', {}, scanned);
      metrics.increment('indexer_rocksdb_swap_asset_index_prepared_keys_total', {}, written);
      metrics.observe('indexer_rocksdb_swap_asset_index_prepare_batch_seconds', {}, secondsSince(startedAt));
    }
    await this.db.flush();
  }

  private hasAnyStoredKey(): boolean {
    for (const _entry of this.db.getRange({ limit: 1, values: false })) return true;
    return false;
  }

  private hasStoredKeyWithPrefix(prefix: KeyPath): boolean {
    for (const _entry of this.db.getRange(rangeForPrefix(prefix, { limit: 1, values: false }))) return true;
    return false;
  }

  async list(collection: IndexerCollection): Promise<IndexerDocument[]> {
    assertValidIndexerCollection(collection);
    this.assertPrepared('list documents');
    return this.recordOperation('list', collection, async () => {
      const documents: IndexerDocument[] = [];

      for (const entry of this.db.getRange(rangeForPrefix(['d', collection]))) {
        const id = keyId(entry?.key);
        if (!id) continue;
        const document = this.decodeStoredDocument(collection, id, entry?.value);
        if (document) documents.push(document);
      }

      return documents;
    });
  }

  async query(collection: IndexerCollection, args: RepositoryQueryArgs): Promise<RepositoryQueryResult> {
    assertValidIndexerCollection(collection);
    assertValidRepositoryQueryPositions(args);
    this.assertPrepared('query documents');
    return this.recordOperation('query', collection, async () => {
      const source = this.selectQuerySource(collection, args);
      if (!source.preservesOrder && !source.boundedSort) {
        metrics.increment('indexer_rocksdb_query_fallback_total', { collection, reason: source.reason });
      }

      if (args.keyset && args.includeTotalCount !== false) {
        if (source.bridgeRange) {
          // The count and ordered IDs belong to this same in-memory view. Materialize the
          // page before yielding to another writer, including when a cursor row was deleted.
          const page = await this.queryOrderedSource(collection, source, { ...args, includeTotalCount: false });
          return { ...page, totalCount: source.bridgeRange.count };
        }
        const countArgs: RepositoryQueryArgs = {
          ...args,
          first: 0,
          last: null,
          offset: null,
          after: null,
          keyset: null,
          includeTotalCount: true,
        };
        const countSource = this.selectQuerySource(collection, countArgs);
        if (source.incomingIds) {
          // Both ordered reads materialize synchronously. Start them together so
          // no committed replacement can separate a wallet page from its count.
          const [count, page] = await Promise.all([
            this.queryOrderedSource(collection, countSource, countArgs),
            this.queryOrderedSource(collection, source, { ...args, includeTotalCount: false }),
          ]);
          return { ...page, totalCount: count.totalCount };
        }
        const countResult = countSource.preservesOrder
          ? await this.queryOrderedSource(collection, countSource, countArgs)
          : await this.queryFallbackSource(collection, countSource, countArgs);
        const pageArgs = { ...args, includeTotalCount: false };
        const pageResult = source.preservesOrder
          ? await this.queryOrderedSource(collection, source, pageArgs)
          : await this.queryFallbackSource(collection, source, pageArgs);

        return { ...pageResult, totalCount: countResult.totalCount };
      }

      return source.preservesOrder
        ? this.queryOrderedSource(collection, source, args)
        : this.queryFallbackSource(collection, source, args);
    });
  }

  async get(collection: IndexerCollection, id: string): Promise<IndexerDocument | null> {
    assertValidIndexerCollection(collection);
    assertValidDocumentId(id);
    this.assertPrepared('get documents');
    return this.recordOperation('get', collection, async () => {
      return this.readDocument(collection, id, true) ?? null;
    });
  }

  count(collection: IndexerCollection): number {
    this.assertPrepared('count documents');
    const value = this.db.getSync(countKey(collection));

    return typeof value === 'number' ? value : 0;
  }

  async getMany(collection: IndexerCollection, ids: string[]): Promise<Map<string, IndexerDocument>> {
    assertValidIndexerCollection(collection);
    for (const id of ids) assertValidDocumentId(id);
    this.assertPrepared('get documents');
    if (!ids.length) return new Map();

    return this.recordOperation('getMany', collection, async () => {
      const result = new Map<string, IndexerDocument>();

      for (const id of new Set(ids)) {
        const document = this.readDocument(collection, id, true);
        if (document) result.set(id, document);
      }

      return result;
    });
  }

  async upsert(document: IndexerDocument): Promise<void> {
    await this.upsertMany([document]);
  }

  async upsertMany(documents: IndexerDocument[]): Promise<void> {
    this.assertWritable('upsert documents');
    this.assertPrepared('upsert documents');
    if (!documents.length) return;

    // Own and validate the complete input before the first suspension, preserving caller isolation.
    let deadline = this.statsWriter ? performance.now() + KASUMI_WRITE_SLICE_MS : Infinity;
    const normalized = normalizeIndexerDocumentWriteCall(documents);
    const deduped = dedupeDocuments(normalized);

    await this.recordOperation('upsertMany', 'all', () => this.runWrite(async () => {
      let changedDocuments: Array<{ document: IndexerDocument; previous: IndexerDocument | undefined }> = [];

      await this.db.transaction(async (transaction) => {
        const transactionChanges: Array<{ document: IndexerDocument; previous: IndexerDocument | undefined }> = [];
        const insertedByCollection = new Map<IndexerCollection, number>();
        const updateIndexCount = async (key: KeyPath, delta: -1 | 1): Promise<void> => {
          const stored = transaction.getSync(key);
          const current = typeof stored === 'number' && Number.isSafeInteger(stored) && stored >= 0 ? stored : 0;
          if (delta < 0 && current === 0) {
            throw new Error(`Kasumi compact prefix count underflow for ${JSON.stringify(key)}`);
          }
          const next = current + delta;
          if (next === 0) await transaction.remove(key);
          else await transaction.put(key, next);
        };

        // Payload iteration keeps transient serialization bounded, but the
        // native transaction spans the complete validated call. A later
        // batch failure must never expose an earlier batch or split chain
        // state from its cumulative documents.
        // Bound synchronous re-encoding between checks. Only the Kasumi writer's private
        // mutation map may yield. Commit, cache publication and events stay uninterrupted.
        const payloadOptions = this.statsWriter ? { maxDocuments: 64 } : undefined;
        for (const { documents: batch } of iterateIndexerDocumentJsonPayloads(deduped, payloadOptions)) {
          for (const candidate of batch) {
            if (this.statsWriter && performance.now() >= deadline) {
              await yieldToEventLoop();
              deadline = performance.now() + KASUMI_WRITE_SLICE_MS;
            }
            const document = candidate;
            const key = documentKey(document.collection, document.id);
            // Snapshot construction just read these rows via getMany. The exclusive
            // writer serializes batches and deduplicates primary keys before staging.
            // Only a committed, repository-owned value can satisfy this lookup.
            const cached = this.statsWriter && (document.collection === 'assetSnapshots' ||
              document.collection === 'poolSnapshots' || document.collection === 'orderBookSnapshots')
              ? this.documentCache.get(this.documentCacheKey(document.collection, document.id))?.document
              : undefined;
            const previous = cached ?? this.decodeStoredDocument(document.collection, document.id, transaction.getSync(key));
            if (previous && !canReplaceDocumentAtBlock(previous, document)) continue;
            if (documentsEqual(previous, document)) continue;

            if (previous) {
              for (const indexKey of compactDocumentIndexKeys(previous)) {
                await transaction.remove(indexKey);
              }
            }

            const previousCountKeys = new Map(
              (previous ? compactDocumentIndexCountKeys(previous) : []).map((countKeyValue) => [
                JSON.stringify(countKeyValue),
                countKeyValue,
              ])
            );
            const nextCountKeys = new Map(
              compactDocumentIndexCountKeys(document).map((countKeyValue) => [JSON.stringify(countKeyValue), countKeyValue])
            );
            for (const [identity, countKeyValue] of previousCountKeys) {
              if (!nextCountKeys.has(identity)) await updateIndexCount(countKeyValue, -1);
            }
            for (const [identity, countKeyValue] of nextCountKeys) {
              if (!previousCountKeys.has(identity)) await updateIndexCount(countKeyValue, 1);
            }

            await transaction.put(key, encodeKasumiDocument(document, this.documentCompression));
            for (const indexKey of compactDocumentIndexKeys(document)) {
              await transaction.put(indexKey, 1);
            }
            transactionChanges.push({ document, previous });
            if (!previous) {
              insertedByCollection.set(document.collection, (insertedByCollection.get(document.collection) ?? 0) + 1);
            }
          }
        }

        for (const [collection, inserted] of insertedByCollection) {
          const storedCount = transaction.getSync(countKey(collection));
          const currentCount = typeof storedCount === 'number' ? storedCount : 0;
          await transaction.put(countKey(collection), currentCount + inserted);
        }
        changedDocuments = transactionChanges;
      });

      for (const { document, previous } of changedDocuments) {
        if (previous) this.recipientIndex.update(previous, true);
        this.recipientIndex.update(document);
        this.incomingBridgeIndex.update(document);
        this.cacheDocument(document);
      }
      for (const { document, previous } of changedDocuments) {
        this.events.emit('document', {
          collection: document.collection,
          id: document.id,
          mutationType: previous ? 'UPDATE' : 'INSERT',
        } satisfies RepositoryWatchEvent);
      }
    }));
  }

  async deleteMany(collection: IndexerCollection, ids: string[]): Promise<void> {
    this.assertWritable('delete documents');
    this.assertPrepared('delete documents');
    assertValidIndexerCollection(collection);
    for (const id of ids) assertValidDocumentId(id);
    const uniqueIds = [...new Set(ids)];
    if (!uniqueIds.length) return;

    await this.recordOperation('deleteMany', collection, () => this.runWrite(async () => {
      const previousDocuments = uniqueIds
        .map((id) => this.readDocument(collection, id, false))
        .filter((document): document is IndexerDocument => Boolean(document));

      if (!previousDocuments.length) return;

      const nextCount = Math.max(this.count(collection) - previousDocuments.length, 0);

      await this.db.transaction(async (transaction) => {
        const updateIndexCount = async (key: KeyPath): Promise<void> => {
          const stored = transaction.getSync(key);
          if (typeof stored !== 'number' || !Number.isSafeInteger(stored) || stored <= 0) {
            throw new Error(`Kasumi compact prefix count underflow for ${JSON.stringify(key)}`);
          }
          if (stored === 1) await transaction.remove(key);
          else await transaction.put(key, stored - 1);
        };
        for (const previous of previousDocuments) {
          for (const indexKey of compactDocumentIndexKeys(previous)) {
            await transaction.remove(indexKey);
          }
          for (const countKeyValue of compactDocumentIndexCountKeys(previous)) await updateIndexCount(countKeyValue);
          await transaction.remove(documentKey(collection, previous.id));
        }

        await transaction.put(countKey(collection), nextCount);
      });
      for (const previous of previousDocuments) {
        this.recipientIndex.update(previous, true);
        this.incomingBridgeIndex.update(previous, true);
        this.evictCachedDocument(collection, previous.id);
      }
      for (const previous of previousDocuments) {
        this.events.emit('document', {
          collection,
          id: previous.id,
          mutationType: 'DELETE',
        } satisfies RepositoryWatchEvent);
      }
    }));
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    for (const subscriber of this.watchSubscribers.values()) {
      subscriber.queue.clear();
      subscriber.notify?.();
      subscriber.notify = null;
    }
    this.events.removeAllListeners();

    this.closePromise = (async () => {
      await Promise.allSettled([
        this.preparePromise ?? Promise.resolve(),
        this.compactIndexValidationPromise ?? Promise.resolve(),
        this.writeQueue,
      ]);
      this.documentCache.clear();
      this.documentCacheBytes = 0;
      metrics.setGauge('indexer_rocksdb_document_cache_entries', {}, 0);
      metrics.setGauge('indexer_rocksdb_document_cache_bytes', {}, 0);
      this.db.close();
    })();

    return this.closePromise;
  }

  async healthCheck(): Promise<boolean> {
    try {
      return this.prepared && this.db.isOpen();
    } catch {
      return false;
    }
  }

  async *watch(
    collection: IndexerCollection,
    ids: string[] = [],
    signal?: AbortSignal
  ): AsyncGenerator<RepositoryWatchEvent, void, unknown> {
    assertValidIndexerCollection(collection);
    this.assertPrepared('watch documents');
    for (const id of ids) assertValidDocumentId(id);
    if (signal?.aborted) return;
    const subscriber: WatchSubscriber = {
      id: this.nextWatchSubscriberId++,
      collection,
      ids: new Set(ids),
      queue: new LatestDocumentWatchQueue(this.watchQueueMax),
      notify: null,
    };
    this.watchSubscribers.set(subscriber.id, subscriber);
    const listener = (event: RepositoryWatchEvent) => {
      if (event.collection !== subscriber.collection) return;
      if (subscriber.ids.size && !subscriber.ids.has(event.id)) return;

      if (subscriber.queue.push(event)) {
        this.watchQueueDrops += 1;
        metrics.increment('indexer_rocksdb_watch_queue_drops_total', { collection: event.collection });
      }
      subscriber.notify?.();
      subscriber.notify = null;
    };

    this.events.on('document', listener);
    const abort = () => {
      subscriber.notify?.();
      subscriber.notify = null;
    };
    signal?.addEventListener('abort', abort, { once: true });

    try {
      while (!signal?.aborted && !this.closing) {
        if (!subscriber.queue.length) {
          await this.waitForWatchDocument(subscriber);
        }

        if (signal?.aborted || this.closing) break;

        const event = subscriber.queue.shift();
        if (event) yield { ...event };
      }
    } finally {
      signal?.removeEventListener('abort', abort);
      this.watchSubscribers.delete(subscriber.id);
      subscriber.queue.clear();
      this.events.off('document', listener);
      subscriber.notify?.();
      subscriber.notify = null;
    }
  }

  /**
   * Metric names keep their historical `rocksdb_` prefix so existing dashboards and alerts stay valid. Never throws:
   * a closed or fenced handle (an interval writer can be fenced by its background synchronization with no call in
   * flight) reports `kasumi_open` 0 and reads nothing from storage.
   */
  metricsSnapshot(): RepositoryMetricsSnapshot {
    let open = this.db.isOpen();
    let sequence = 0n, durable = 0n, formatVersion = 0, swapAssetIndexReady = 0;
    // A fenced handle still reports its sequences; the commits above the durable one are the exposure the addon reports.
    try { sequence = this.db.sequence(); durable = this.db.durableSequence(); } catch { sequence = durable = 0n; }
    // A read-only handle has synchronized nothing and has no durable watermark: it reports only what it sees.
    const durability: Record<string, number> = this.readOnly ? {} : {
      kasumi_unsynced_commits: Number(sequence - durable),
      kasumi_durable_sequence: Number(durable),
    };
    if (open) {
      try {
        formatVersion = this.formatVersion() ?? 0;
        swapAssetIndexReady = swapAssetIndexIsReady(this.getMetadata(SWAP_ASSET_INDEX_METADATA_KEY)) ? 1 : 0;
      } catch {
        // Fenced between the check and the reads.
        open = false;
        formatVersion = swapAssetIndexReady = 0;
      }
    }
    return {
      kasumi_open: open ? 1 : 0,
      // 0 means every commit is durable when it returns (the default).
      kasumi_sync_interval_ms: this.db.durability.mode === 'interval' ? this.db.durability.syncIntervalMs : 0,
      // So that an operator can compare a restarted service with what was last acknowledged and reported durable.
      kasumi_commit_sequence: Number(sequence),
      ...durability,
      rocksdb_format_version: formatVersion,
      rocksdb_swap_asset_index_ready: swapAssetIndexReady,
      rocksdb_document_cache_entries: this.documentCache.size,
      rocksdb_document_cache_max: this.documentCacheMax,
      rocksdb_document_cache_bytes: this.documentCacheBytes,
      rocksdb_document_cache_max_bytes: this.documentCacheMaxBytes,
      rocksdb_watch_subscribers: this.watchSubscribers.size,
      rocksdb_watch_queue_drops_total: this.watchQueueDrops,
    };
  }

  getMetadata<T>(name: string): T | undefined {
    return this.db.getSync(metadataKey(name)) as T | undefined;
  }

  async setMetadata(name: string, value: unknown): Promise<void> {
    this.assertWritable('write metadata');
    this.assertPrepared('write metadata');
    await this.runWrite(async () => {
      await this.db.put(metadataKey(name), value);
    });
  }

  /** Flushes completed offline writes before publishing an external durable receipt. */
  async flushWrites(): Promise<void> {
    this.assertWritable('flush writes');
    this.assertPrepared('flush writes');
    await this.runWrite(() => this.db.flush());
  }

  /** Performs a complete snapshot validation without creating persistent verification keys. */
  async validateCompactIndexes(): Promise<void> {
    if (this.closing) throw new Error('Cannot validate compact indexes: Kasumi repository is closing');
    this.assertPrepared('validate compact indexes');
    if (this.compactIndexValidationPromise) return this.compactIndexValidationPromise;

    const validation = this.runCompactIndexValidation().finally(() => {
      if (this.compactIndexValidationPromise === validation) this.compactIndexValidationPromise = null;
    });
    this.compactIndexValidationPromise = validation;
    return validation;
  }

  /** A writer reads inside its serialized transaction; a read-only handle is already an immutable view. */
  private readConsistently<T>(callback: (view: Pick<StorageReadView, 'getRange' | 'getSync'>) => Promise<T>): Promise<T> {
    return this.db.readOnly ? callback(this.db) : this.db.transaction(callback);
  }

  private async runCompactIndexValidation(): Promise<void> {
    await this.readConsistently(async (transaction) => {
      let expectedCount = 0;
      const documentCounts = new Map<IndexerCollection, number>();
      for await (const entry of transaction.getRange(rangeForPrefix(['d']))) {
        if (this.closing) throw new Error('Compact Kasumi index validation stopped during close');
        const identity = documentIdentityFromKey(entry?.key);
        if (!identity) {
          throw new Error(`Compact Kasumi index validation failed: malformed document key ${JSON.stringify(entry?.key)}`);
        }
        const document = this.decodeStoredDocument(identity.collection, identity.id, entry?.value);
        if (!document) throw new Error(`Compact Kasumi index validation failed: missing value for ${identity.collection}/${identity.id}`);
        documentCounts.set(identity.collection, (documentCounts.get(identity.collection) ?? 0) + 1);
        expectedCount += new Set(compactDocumentIndexKeys(document).map((key) => JSON.stringify(key))).size;
      }

      for (const collection of INDEXER_COLLECTIONS) {
        const actual = documentCounts.get(collection) ?? 0;
        const stored = transaction.getSync(countKey(collection));
        if ((stored === undefined && actual === 0) || stored === actual) continue;
        throw new Error(
          `Compact Kasumi index validation failed: ${collection} count metadata is ${String(stored)}, expected ${actual}`
        );
      }

      let actualCount = 0;
      let activeCountKey: KeyPath | null = null;
      let activeCountIdentity: string | null = null;
      let activePrefixCount = 0;
      let expectedPrefixCountKeys = 0;
      const validateActivePrefixCount = (): void => {
        if (!activeCountKey) return;
        const stored = transaction.getSync(activeCountKey);
        if (stored !== activePrefixCount) {
          throw new Error(
            `Compact Kasumi index validation failed: prefix count ${JSON.stringify(activeCountKey)} is ${String(stored)}, expected ${activePrefixCount}`
          );
        }
        expectedPrefixCountKeys += 1;
      };
      for await (const entry of transaction.getRange(rangeForPrefix(['x']))) {
        if (this.closing) throw new Error('Compact Kasumi index validation stopped during close');
        actualCount += 1;
        const key = entry?.key;
        if (
          !Array.isArray(key) ||
          key[0] !== 'x' ||
          typeof key[1] !== 'string' ||
          !INDEXER_COLLECTIONS.includes(key[1] as IndexerCollection) ||
          typeof key[key.length - 1] !== 'string' ||
          entry?.value !== 1
        ) {
          throw new Error(`Compact Kasumi index validation failed: malformed key ${JSON.stringify(key)}`);
        }

        const collection = key[1] as IndexerCollection;
        const id = key[key.length - 1] as string;
        const document = this.decodeStoredDocument(collection, id, transaction.getSync(documentKey(collection, id)));
        if (!document) {
          throw new Error(`Compact Kasumi index validation failed: dangling key ${JSON.stringify(key)}`);
        }

        const expectedKeys = new Set(compactDocumentIndexKeys(document).map((candidate) => JSON.stringify(candidate)));
        if (!expectedKeys.has(JSON.stringify(key))) {
          throw new Error(`Compact Kasumi index validation failed: stale key ${JSON.stringify(key)}`);
        }

        const countKeyValue = indexCountKeyForCompactIndex(key);
        if (countKeyValue) {
          const countIdentity = JSON.stringify(countKeyValue);
          if (activeCountIdentity !== countIdentity) {
            validateActivePrefixCount();
            activeCountKey = countKeyValue;
            activeCountIdentity = countIdentity;
            activePrefixCount = 0;
          }
          activePrefixCount += 1;
        }
      }
      validateActivePrefixCount();

      let storedPrefixCountKeys = 0;
      for await (const entry of transaction.getRange(rangeForPrefix(['m', 'indexCount']))) {
        const key = entry?.key;
        if (
          !Array.isArray(key) ||
          key.length < 4 ||
          key[0] !== 'm' ||
          key[1] !== 'indexCount' ||
          typeof key[2] !== 'string' ||
          !INDEXER_COLLECTIONS.includes(key[2] as IndexerCollection) ||
          typeof key[3] !== 'string' ||
          typeof entry?.value !== 'number' ||
          !Number.isSafeInteger(entry.value) ||
          entry.value <= 0
        ) {
          throw new Error(`Compact Kasumi index validation failed: malformed prefix count ${JSON.stringify(key)}`);
        }
        storedPrefixCountKeys += 1;
      }
      if (storedPrefixCountKeys !== expectedPrefixCountKeys) {
        throw new Error(
          `Compact Kasumi index validation failed: expected ${expectedPrefixCountKeys} prefix counts but found ${storedPrefixCountKeys}`
        );
      }

      if (actualCount !== expectedCount) {
        throw new Error(
          `Compact Kasumi index validation failed: expected ${expectedCount} keys but found ${actualCount}`
        );
      }
    });
  }

  private async runWrite<T>(operation: () => Promise<T>): Promise<T> {
    this.assertWritable('write');
    const run = this.writeQueue.then(operation, operation);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined
    );

    return run;
  }

  private assertWritable(operation: string): void {
    if (this.readOnly) throw new Error(`Cannot ${operation}: Kasumi repository is read-only`);
    if (this.closing) throw new Error(`Cannot ${operation}: Kasumi repository is closing`);
  }

  private assertPrepared(operation: string): void {
    if (!this.prepared) throw new Error(`Cannot ${operation}: call Kasumi repository prepare() first`);
  }

  private decodeStoredDocument(collection: IndexerCollection, id: string, stored: unknown): IndexerDocument | undefined {
    return decodeKasumiDocument(collection, id, stored, this.documentFormatVersion) ?? undefined;
  }

  private documentCacheKey(collection: IndexerCollection, id: string): string {
    return `${collection}\0${id}`;
  }

  private cacheDocument(document: IndexerDocument): void {
    const key = this.documentCacheKey(document.collection, document.id);
    const previous = this.documentCache.get(key);
    if (previous) {
      this.documentCache.delete(key);
      this.documentCacheBytes -= previous.bytes;
    }
    if (this.documentCacheMax === 0 || this.documentCacheMaxBytes === 0) {
      this.updateDocumentCacheGauges();
      return;
    }
    const cloneAdmissionLimit = Math.floor(this.documentCacheMaxBytes / 2);
    const bytes = estimateRetainedValueBytes(document, cloneAdmissionLimit);
    if (bytes > cloneAdmissionLimit) {
      metrics.increment('indexer_rocksdb_document_cache_rejections_total', { reason: 'oversized' });
      this.updateDocumentCacheGauges();
      return;
    }
    while (
      this.documentCache.size >= this.documentCacheMax ||
      this.documentCacheBytes + bytes * 2 > this.documentCacheMaxBytes
    ) {
      const oldest = this.documentCache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      const evicted = this.documentCache.get(oldest);
      this.documentCache.delete(oldest);
      if (evicted) this.documentCacheBytes -= evicted.bytes;
      metrics.increment('indexer_rocksdb_document_cache_evictions_total');
    }
    const owned = cloneIndexerDocument(document);
    this.documentCache.set(key, { document: owned, bytes });
    this.documentCacheBytes += bytes;

    while (
      this.documentCache.size > this.documentCacheMax ||
      this.documentCacheBytes > this.documentCacheMaxBytes
    ) {
      const oldest = this.documentCache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      const evicted = this.documentCache.get(oldest);
      this.documentCache.delete(oldest);
      if (evicted) this.documentCacheBytes -= evicted.bytes;
      metrics.increment('indexer_rocksdb_document_cache_evictions_total');
    }
    this.updateDocumentCacheGauges();
  }

  private updateDocumentCacheGauges(): void {
    metrics.setGauge('indexer_rocksdb_document_cache_entries', {}, this.documentCache.size);
    metrics.setGauge('indexer_rocksdb_document_cache_bytes', {}, this.documentCacheBytes);
  }

  private evictCachedDocument(collection: IndexerCollection, id: string): void {
    const key = this.documentCacheKey(collection, id);
    const cached = this.documentCache.get(key);
    if (cached && this.documentCache.delete(key)) {
      this.documentCacheBytes -= cached.bytes;
      this.updateDocumentCacheGauges();
    }
  }

  private readDocument(collection: IndexerCollection, id: string, exposeToCaller: boolean): IndexerDocument | undefined {
    if (this.documentCacheMax > 0) {
      const key = this.documentCacheKey(collection, id);
      const cached = this.documentCache.get(key);
      if (cached) {
        this.documentCache.delete(key);
        this.documentCache.set(key, cached);
        metrics.increment('indexer_rocksdb_document_cache_hits_total', { collection });
        return exposeToCaller ? cloneIndexerDocument(cached.document) : cached.document;
      }
      metrics.increment('indexer_rocksdb_document_cache_misses_total', { collection });
    }

    const document = this.decodeStoredDocument(collection, id, this.db.getSync(documentKey(collection, id)));
    if (document) this.cacheDocument(document);
    return document;
  }

  private selectQuerySource(collection: IndexerCollection, args: RepositoryQueryArgs): QuerySource {
    const { field, direction } = getOrderField(args.orderBy);
    const equalities = collectEqualities(args.filter);
    if (collection === 'historyElements' && field === 'timestamp') {
      const address = walletHistoryAddress(args.filter) ?? mobileHistoryAddress(args.filter);
      if (address) {
        const incomingIds = this.recipientIndex.ids(address, direction, orderedPositionForArgs(args, field, direction));
        const prefix = compactIndexPrefix(collection, 'a-t', [address]);
        const position = orderedPositionForArgs(args, field, direction, numericSortKey);
        return {
          ranges: [{ keyKind: 'index', options: rangeForOrderedPrefix(prefix, direction, {}, position, numericSortKey, '3') }],
          incomingIds, preservesOrder: true, mergeOrder: { field, direction }, reason: 'wallet-history',
        };
      }
      const floor = incomingBridgeTimestampFloor(args.filter);
      if (floor !== undefined) {
        const position = orderedPositionForArgs(args, field, direction);
        return { ranges: [], preservesOrder: true, reason: 'bridge-incoming-timestamp',
          bridgeRange: this.incomingBridgeIndex.range(floor, direction, position) };
      }
    }
    const idEquality = equalities.find((entry) => entry.field === 'id');
    const orEqualities = collectOrEqualities(args.filter);

    // Validate opaque cursors even if this query ultimately needs a scan/sort.
    orderedPositionForArgs(args, field, direction, (value) =>
      NUMERIC_ORDER_FIELDS.has(field) ? numericSortKey(value) : value
    );

    // Primary IDs are bounded point reads regardless of the requested output
    // order (wallet subscription hydration requests TIMESTAMP_DESC + id eq).
    if (idEquality) {
      return {
        ranges: [{ keyKind: 'document', options: { key: documentKey(collection, String(idEquality.value)) } }],
        preservesOrder: true,
        reason: 'id',
      };
    }
    const directIds = sourceForDirectIdSet(collection, args.filter);
    if (directIds) return directIds;

    if (field === 'id') {
      const indexedEquality = sourceForCompactIdEquality(collection, args.filter, direction);
      if (indexedEquality) return indexedEquality;

      if (collection === 'historyElements') {
        const signatureBlockRange = sourceForHistoryIdSignatureBlockRange(args.filter);
        if (signatureBlockRange) return signatureBlockRange;
      }

      if (collection === 'assets') {
        const activeAssets = sourceForNumericIdProjection(
          collection,
          args.filter,
          ['liquidity', 'liquidityBooks'],
          'x:assets-active-id'
        );
        if (activeAssets) return activeAssets;
        const pricedAssets = sourceForNumericIdProjection(collection, args.filter, ['priceUSD'], 'x:assets-price-id');
        if (pricedAssets) return pricedAssets;
      }

      if (collection === 'poolXYKs') {
        const activePools = sourceForNumericIdProjection(
          collection,
          args.filter,
          ['baseAssetReserves'],
          'x:pools-active-id'
        );
        if (activePools) return activePools;
        const apyPools = sourceForNumericIdProjection(
          collection,
          args.filter,
          ['strategicBonusApy'],
          'x:pools-apy-id'
        );
        if (apyPools) return apyPools;
      }

      const directDocumentOrder = isEmptyFilter(args.filter);
      // A filtered ID query is sorted by the fallback comparator. Do not
      // pre-trim it with the store's byte collation because locale ordering can
      // put valid post-cursor strings on the other side of that raw key.
      const position = directDocumentOrder ? orderedPositionForArgs(args, 'id', direction) : null;
      return {
        ranges: [{ keyKind: 'document', options: rangeForDocumentOrder(collection, direction, position) }],
        preservesOrder: directDocumentOrder,
        reason: directDocumentOrder ? 'document' : 'x:scan-id',
      };
    }

    if (field === 'timestamp' || field === 'blockHeight' || field === 'updatedAtBlock') {
      if (collection === 'accountMeta' && field === 'timestamp') {
        const createdAtBounds = collectNumericRangeBounds(args.filter, 'createdAtTimestamp');
        if (createdAtBounds.lower || createdAtBounds.upper) {
          return {
            ranges: [
              {
                keyKind: 'index',
                options: rangeForOrderedPrefix(compactIndexPrefix(collection, 'c'), 'asc', createdAtBounds),
              },
            ],
            preservesOrder: false,
            reason: 'x:account-created',
          };
        }
      }

      if (orEqualities && field !== 'updatedAtBlock') {
        const selections = orEqualities.map((entry) => {
          const selected = selectCompactDefinition(collection, field, [...equalities, entry]);
          return selected?.definition.equalityFields.includes(entry.field) ? selected : null;
        });

        if (selections.every((selected): selected is NonNullable<typeof selected> => Boolean(selected))) {
          const bounds = collectNumericRangeBounds(args.filter, field);
          const position = orderedPositionForArgs(args, field, direction, numericSortKey);

          return {
            ranges: selections.map(({ definition, values }) => ({
              keyKind: 'index',
              options: rangeForOrderedPrefix(
                compactIndexPrefix(collection, definition.code, values),
                direction,
                bounds,
                position,
                numericSortKey,
                '3'
              ),
            })),
            preservesOrder: true,
            reason: `x:or-${field === 'timestamp' ? 't' : 'b'}`,
            mergeOrder: { field, direction },
          };
        }
      }

      const selected = selectCompactDefinition(collection, field, equalities);
      // Retain the existing address and address-OR plans. Asset selection
      // replaces only the otherwise unanchored whole-history timestamp scan.
      if (collection === 'historyElements' && field === 'timestamp' && selected?.definition.code === 't') {
        const swapAssets = sourceForHistorySwapAssetTimestamp(equalities, direction, args);
        if (swapAssets) return swapAssets;
      }
      if (selected) return sourceForCompactOrderedRange(collection, selected, direction, args);

      return {
        ranges: [{ keyKind: 'document', options: rangeForPrefix(['d', collection]) }],
        preservesOrder: false,
        reason: `x:missing-${field === 'timestamp' ? 't' : field === 'blockHeight' ? 'b' : 'u'}`,
      };
    }

    if (NUMERIC_ORDER_FIELDS.has(field) && numericFieldIndexedForCollection(field, collection)) {
      const compactSelected = selectCompactDefinition(collection, field as CompactIndexOrderField, equalities);
      if (compactSelected) return sourceForCompactOrderedRange(collection, compactSelected, direction, args);
      const prefix = compactIndexPrefix(collection, `n:${field}`);
      const position = orderedPositionForArgs(args, field, direction, numericSortKey);
      const bounds = collectExactNumericRangeBounds(args.filter, field);

      return {
        ranges: [
          {
            keyKind: 'index',
            options: rangeForOrderedPrefix(prefix, direction, bounds, position, numericSortKey, '3'),
          },
        ],
        preservesOrder: true,
        reason: 'x:num',
        exactCountKeys: isEmptyFilter(args.filter) ? [countKey(collection)] : undefined,
      };
    }

    return {
      ranges: [{ keyKind: 'document', options: rangeForPrefix(['d', collection]) }],
      preservesOrder: false,
      reason: 'x:scan-sort',
    };
  }

  private async queryOrderedSource(
    collection: IndexerCollection,
    source: QuerySource,
    args: RepositoryQueryArgs
  ): Promise<RepositoryQueryResult> {
    if (args.last !== null && args.last !== undefined) return this.queryOrderedTail(collection, source, args);
    const keyset = args.offset === null || args.offset === undefined ? args.keyset ?? null : null;
    const offset = args.seek || keyset ? 0 : Math.max(Number(args.offset ?? afterToOffset(args.after)), 0);
    const logicalOffset = offset;
    const first = args.first ?? null;
    const last = args.last ?? null;
    const limit = first === null || first === undefined ? null : Math.max(first, 0);
    const collectionCount =
      source.reason === 'document' && !args.seek && !keyset && isEmptyFilter(args.filter) ? this.count(collection) : null;
    const compactRangeCount =
          args.includeTotalCount !== false && source.exactCountKeys
        ? source.exactCountKeys.reduce((sum, key) => {
            const stored = this.db.getSync(key);
            if (stored === undefined) return sum;
            if (typeof stored !== 'number' || !Number.isSafeInteger(stored) || stored < 0) {
              throw new Error(`Missing or corrupt Kasumi compact prefix count ${JSON.stringify(key)}`);
            }
            return sum + stored;
          }, 0)
        : null;
    const exactTotalCount =
      collectionCount ?? compactRangeCount ?? source.bridgeRange?.count ?? null;
    const hasPosition = Boolean(args.seek || keyset);
    // An exact prefix count still covers rows before a cursor/seek position.
    // Positioned windows need their own extra row to prove there is a next page.
    const knownWindowCount = hasPosition ? null : exactTotalCount;
    const shouldOverfetch = knownWindowCount === null && (args.includeTotalCount === false || hasPosition) && limit !== null;
    const queryLimit = shouldOverfetch ? limit + 1 : limit;
    const rows: IndexerDocument[] = [];
    const requestedLimit = queryLimit ?? Number.POSITIVE_INFINITY;
    const { field: orderField } = getOrderField(args.orderBy);
    // The storage range vocabulary (inherited from rocksdb-js) treats a reverse range's
    // exact start as inclusive even when exclusiveStart is set. Recheck descending document cursors in
    // userland so the cursor row cannot be emitted twice.
    const keysetAppliedByDocumentRange =
      keyset !== null &&
      keyset.direction === 'asc' &&
      source.reason === 'document' &&
      orderField === 'id';
    const maxBytes = args.maxBytes ?? null;
    let retainedBytes = 0;
    let byteLimitReached = false;

    if (compactRangeCount !== null) {
      metrics.increment('indexer_rocksdb_query_fast_count_total', { collection, source: source.reason });
    }

    if (knownWindowCount !== null && args.includeTotalCount !== false && limit === 0) {
      return {
        items: [],
        itemCursors: [],
        totalCount: knownWindowCount,
        pageStart: logicalOffset,
        hasNextPage: logicalOffset < knownWindowCount,
        hasPreviousPage: logicalOffset > 0,
      };
    }

    let scanned = 0;
    let matched = 0;
    const seen = source.ranges.length > 1 ? new Set<string>() : null;

    for (const document of this.iterateSourceDocuments(collection, source)) {
      scanned += 1;
      this.assertQueryScanBudget(collection, source.reason, scanned);
      if (seen?.has(document.id)) continue;
      seen?.add(document.id);
      if ((args.seek || keyset) && !keysetAppliedByDocumentRange && !isAfterQueryPosition(document, args)) continue;
      if (!matchesDocumentFilter(document, args.filter)) continue;

      if (matched >= offset && rows.length < requestedLimit && !byteLimitReached) {
        if (maxBytes === null) {
          rows.push(document);
        } else {
          const remainingBytes = Math.max(maxBytes - retainedBytes, 0);
          const documentBytes = estimateRetainedValueBytes(document, remainingBytes);
          if (rows.length > 0 && documentBytes > remainingBytes) {
            byteLimitReached = true;
          } else {
            rows.push(document);
            retainedBytes = Math.min(maxBytes + 1, retainedBytes + documentBytes);
          }
        }
      }
      matched += 1;

      if (byteLimitReached && (args.includeTotalCount === false || exactTotalCount !== null)) break;
      if (args.includeTotalCount === false && rows.length >= requestedLimit) break;
      if (exactTotalCount !== null && limit !== null && matched >= offset + requestedLimit) break;
    }

    metrics.increment('indexer_rocksdb_query_scanned_rows_total', { collection, source: source.reason }, scanned);

    const totalCount =
      args.includeTotalCount === false ? null : exactTotalCount ?? matched;
    const requestedWindowLimit = limit ?? rows.length;
    const hasOverfetched = shouldOverfetch && rows.length > requestedWindowLimit;
    const windowRows = hasOverfetched ? rows.slice(0, requestedWindowLimit) : rows;
    const pageStartOffset = last === null || last === undefined ? 0 : Math.max(windowRows.length - Math.max(last, 0), 0);
    const items = last === null || last === undefined ? windowRows : windowRows.slice(pageStartOffset);
    const pageStart = logicalOffset + pageStartOffset;
    const itemCursors = items.map((document) => cursorForIndexerDocument(collection, document, args));
    const pageTotalCount = hasPosition ? null : exactTotalCount ?? totalCount;

    return {
      items,
      itemCursors,
      totalCount,
      pageStart,
      hasNextPage:
        byteLimitReached ||
        (pageTotalCount === null ? hasOverfetched : logicalOffset + windowRows.length < pageTotalCount),
      hasPreviousPage: hasPosition || pageStart > 0,
    };
  }

  /** Materialize only selected IDs; skipped offsets and discarded first-window rows do not consume page bytes. */
  private materializeQueryIds(collection: IndexerCollection, ids: string[], args: RepositoryQueryArgs) {
    const items: IndexerDocument[] = [];
    const maxBytes = args.maxBytes ?? null;
    let retainedBytes = 0;
    let byteLimitReached = false;
    for (const id of ids) {
      const document = this.readDocument(collection, id, true);
      if (!document) continue;
      if (maxBytes !== null) {
        const remainingBytes = Math.max(maxBytes - retainedBytes, 0);
        const bytes = estimateRetainedValueBytes(document, remainingBytes);
        if (items.length > 0 && bytes > remainingBytes) {
          byteLimitReached = true;
          break;
        }
        retainedBytes = Math.min(maxBytes + 1, retainedBytes + bytes);
      }
      items.push(document);
    }
    return { items, byteLimitReached };
  }

  private async queryOrderedTail(
    collection: IndexerCollection,
    source: QuerySource,
    args: RepositoryQueryArgs
  ): Promise<RepositoryQueryResult> {
    const keyset = args.offset == null ? args.keyset ?? null : null;
    const hasPosition = Boolean(args.seek || keyset);
    const offset = hasPosition ? 0 : Math.max(Number(args.offset ?? afterToOffset(args.after)), 0);
    const first = args.first ?? null;
    const last = Math.max(args.last ?? 0, 0);
    const tailOnly = first === null;
    // Reuse the existing direction-aware index planner. Cursor validation and
    // output cursors retain the caller's original order and scope.
    const effectiveOrder = Array.isArray(args.orderBy)
      ? args.orderBy.length > 0 ? args.orderBy : ['ID_ASC']
      : [args.orderBy ?? 'ID_ASC'];
    const reversedOrder = effectiveOrder.map((token) =>
      String(token).replace(/_(ASC|DESC)$/i, (_match, direction: string) => direction.toUpperCase() === 'ASC' ? '_DESC' : '_ASC')
    );
    const scanSource = tailOnly
      ? this.selectQuerySource(collection, { ...args, orderBy: reversedOrder, keyset: null, seek: undefined })
      : source;
    const exactCount = !hasPosition
      ? source.bridgeRange?.count ?? (source.reason === 'document' && isEmptyFilter(args.filter)
        ? this.count(collection)
        : source.exactCountKeys
          ? source.exactCountKeys.reduce((sum, key) => {
              const count = this.db.getSync(key);
              if (count === undefined) return sum;
              if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
                throw new Error(`Missing or corrupt Kasumi compact prefix count ${JSON.stringify(key)}`);
              }
              return sum + count;
            }, 0)
          : null)
      : null;
    const ids: string[] = [];
    const seen = scanSource.ranges.length > 1 ? new Set<string>() : null;
    let scanned = 0;
    let matched = 0;
    let exhausted = true;
    for (const document of this.iterateSourceDocuments(collection, scanSource)) {
      scanned += 1;
      this.assertQueryScanBudget(collection, scanSource.reason, scanned);
      if (seen?.has(document.id)) continue;
      seen?.add(document.id);
      if (hasPosition && !isAfterQueryPosition(document, args)) {
        if (tailOnly) break;
        continue;
      }
      if (!matchesDocumentFilter(document, args.filter)) continue;
      if (tailOnly) {
        if (ids.length < last) ids.push(document.id);
      } else if (matched >= offset && matched < offset + first && last > 0) {
        ids.push(document.id);
        if (ids.length > last) ids.shift();
      }
      matched += 1;
      const proofLimit = tailOnly ? offset + last + 1 : offset + first + 1;
      if ((args.includeTotalCount === false || exactCount !== null) && matched >= proofLimit) {
        exhausted = false;
        break;
      }
      if (tailOnly && exactCount !== null && matched >= Math.min(last, Math.max(exactCount - offset, 0))) {
        exhausted = matched >= exactCount;
        break;
      }
    }
    metrics.increment('indexer_rocksdb_query_scanned_rows_total', { collection, source: scanSource.reason }, scanned);
    const availableCount = exactCount ?? matched;
    const end = tailOnly ? availableCount : Math.min(offset + first, availableCount);
    const pageStart = Math.max(end - last, offset);
    const selectedIds = tailOnly ? ids.slice(0, Math.max(end - pageStart, 0)).reverse() : ids;
    const { items, byteLimitReached } = this.materializeQueryIds(collection, selectedIds, args);
    return {
      items,
      itemCursors: items.map((document) => cursorForIndexerDocument(collection, document, args)),
      totalCount: args.includeTotalCount === false ? null : availableCount,
      // A reverse page without a count proves the flags but not its absolute
      // position; do not publish a synthetic absolute offset.
      pageStart: tailOnly && exactCount === null && !exhausted ? undefined : pageStart,
      hasNextPage: byteLimitReached || (!tailOnly && (exactCount !== null ? end < exactCount : !exhausted || end < matched)),
      hasPreviousPage: hasPosition || pageStart > 0,
    };
  }

  private async queryFallbackSource(
    collection: IndexerCollection,
    source: QuerySource,
    args: RepositoryQueryArgs
  ): Promise<RepositoryQueryResult> {
    const keyset = args.offset == null ? args.keyset ?? null : null;
    const offset = args.seek || keyset ? 0 : Math.max(Number(args.offset ?? afterToOffset(args.after)), 0);
    const first = args.first ?? null;
    const last = args.last ?? null;
    const tailOnly = first === null && last !== null;
    const retainedLimit = tailOnly ? Math.max(last, 0) : first === null ? Number.POSITIVE_INFINITY : offset + Math.max(first, 0);
    const { field } = getOrderField(args.orderBy);
    // Retain order positions, not document payloads, while finding a bounded
    // prefix or tail. Offset rows never bypass the document byte budget.
    let candidates: IndexerDocument[] = [];
    const seen = new Set<string>();
    let scanned = 0;
    let matched = 0;
    const trim = () => {
      const sorted = sortIndexerDocuments(candidates, args.orderBy);
      candidates = tailOnly ? sorted.slice(Math.max(sorted.length - retainedLimit, 0)) : sorted.slice(0, retainedLimit);
    };
    for (const document of this.iterateSourceDocuments(collection, source)) {
      scanned += 1;
      this.assertQueryScanBudget(collection, source.reason, scanned);
      if (seen.has(document.id)) continue;
      seen.add(document.id);
      if ((args.seek || keyset) && !isAfterQueryPosition(document, args)) continue;
      if (!matchesDocumentFilter(document, args.filter)) continue;
      matched += 1;
      if (retainedLimit > 0) {
        const value = documentOrderValue(document, field);
        candidates.push({ collection, id: document.id, data: { [field]: value !== null && typeof value === 'object' ? String(value) : value } });
      }
      if (Number.isFinite(retainedLimit) && candidates.length >= Math.max(retainedLimit * 2, 1_000)) trim();
    }
    metrics.increment('indexer_rocksdb_query_scanned_rows_total', { collection, source: source.reason }, scanned);
    trim();
    const sorted = sortIndexerDocuments(candidates, args.orderBy);
    const end = first === null ? matched : Math.min(offset + Math.max(first, 0), matched);
    const pageStart = last === null ? offset : Math.max(end - Math.max(last, 0), offset);
    const selected = tailOnly ? sorted.slice(Math.max(sorted.length - Math.max(end - pageStart, 0), 0)) : sorted.slice(pageStart, end);
    const { items, byteLimitReached } = this.materializeQueryIds(collection, selected.map(({ id }) => id), args);
    return {
      items,
      itemCursors: items.map((document) => cursorForIndexerDocument(collection, document, args)),
      totalCount: args.includeTotalCount === false ? null : matched,
      pageStart,
      hasNextPage: byteLimitReached || end < matched,
      hasPreviousPage: keyset !== null || pageStart > 0,
    };
  }

  private *historyDocuments(ids: Iterable<string>, bridge = false): Generator<IndexerDocument> {
    for (const id of ids) {
      const document = this.readDocument('historyElements', id, true);
      if (!document) throw new Error(bridge
        ? 'Incoming bridge index references a missing history document'
        : 'Incoming wallet index references a missing history document');
      yield document;
    }
  }

  private *iterateSourceDocuments(collection: IndexerCollection, source: QuerySource): Generator<IndexerDocument> {
    if (source.bridgeRange) {
      yield* this.historyDocuments(source.bridgeRange.ids(), true);
      return;
    }
    if (source.mergeOrder && (source.ranges.length > 1 || source.incomingIds)) {
      const iterators = source.ranges.map((range) => this.iterateRangeDocuments(collection, range));
      if (source.incomingIds) iterators.push(this.historyDocuments(source.incomingIds));
      const heads = iterators.map((iterator) => iterator.next());
      const { field, direction } = source.mergeOrder;

      while (true) {
        let selectedIndex = -1;
        for (let index = 0; index < heads.length; index += 1) {
          const head = heads[index];
          if (!head || head.done) continue;
          if (selectedIndex < 0) {
            selectedIndex = index;
            continue;
          }

          const selected = heads[selectedIndex];
          if (!selected || selected.done) {
            selectedIndex = index;
            continue;
          }

          const comparison = compareDocumentOrderValues(
            documentOrderValue(head.value, field),
            documentOrderValue(selected.value, field),
            field,
            direction
          );
          const comesFirst =
            comparison === 0
              ? direction === 'desc'
                ? head.value.id > selected.value.id
                : head.value.id < selected.value.id
              : comparison < 0;
          if (comesFirst) selectedIndex = index;
        }

        if (selectedIndex < 0) return;
        const selected = heads[selectedIndex];
        if (!selected || selected.done) return;
        yield selected.value;
        heads[selectedIndex] = iterators[selectedIndex]!.next();
      }
    }

    for (const range of source.ranges) {
      yield* this.iterateRangeDocuments(collection, range);
    }
  }

  private *iterateRangeDocuments(collection: IndexerCollection, range: IndexRange): Generator<IndexerDocument> {
    for (const entry of this.db.getRange(range.options)) {
      if (range.keyKind === 'document') {
          const identity = documentIdentityFromKey(entry?.key);
          if (!identity) continue;
          const document = this.decodeStoredDocument(identity.collection, identity.id, entry?.value);
          if (document) yield document;
        continue;
      }

      const id = keyId(entry?.key);
      if (!id) continue;
        const document = this.decodeStoredDocument(collection, id, this.db.getSync(documentKey(collection, id)));
        if (document) yield document;
    }
  }

  private async waitForWatchDocument(subscriber: WatchSubscriber): Promise<void> {
    await new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout>;
      const wake = () => {
        clearTimeout(timer);
        resolve();
      };

      timer = setTimeout(() => {
        if (subscriber.notify === wake) subscriber.notify = null;
        resolve();
      }, WATCH_IDLE_WAKE_INTERVAL_MS);
      subscriber.notify = wake;
    });
  }

  private assertQueryScanBudget(collection: IndexerCollection, source: string, scanned: number): void {
    if (scanned <= this.queryMaxScannedRows) return;

    metrics.increment('indexer_rocksdb_query_scan_limit_total', { collection, source });
    throw new Error(
      `Kasumi query exceeded the ${this.queryMaxScannedRows} row scan limit for ${collection}; refine the filter or order`
    );
  }

  private async recordOperation<T>(
    operation: string,
    collectionName: IndexerCollection | 'all',
    run: () => Promise<T>
  ): Promise<T> {
    const startedAt = Date.now();
    // The historical engine label value is kept so existing dashboards and alerts keep matching Kasumi.
    const labels = { operation, collection: collectionName, engine: 'rocksdb' };

    metrics.increment('indexer_repository_operations_total', labels);
    try {
      return await run();
    } catch (error) {
      metrics.increment('indexer_repository_errors_total', labels);
      throw error;
    } finally {
      metrics.observe('indexer_repository_operation_duration_seconds', labels, secondsSince(startedAt));
    }
  }
}
