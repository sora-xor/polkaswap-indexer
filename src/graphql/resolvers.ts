import { ethereumBridgeHistoryData, loadEthereumBridgeHistory } from '../ethereum-bridge-history.js';
import { loadAccountCreationPrefix, projectAccountCreations, provenAccountCreations, type AccountCreationPrefix } from '../account-creation-coverage.js';
import { closedVaultFilter, loadClosedVaultHistory, vaultOwner } from '../closed-vault-history.js';
import { activityCheckpoint, coveredActivityRange, loadActivityCoverage } from '../account-activity-coverage.js';
import { loadHistoricalTonswapCampaign, readHistoricalTonswapActivity, loadPublicBurnHistory, readPublishedBurnActivity } from '../public-burn-activity.js';
import { historyWireFilter } from '../history-transaction-alias.js';
import { pointAccount, pointOwnership, pointsQueryIdentity } from '../points-recovery.js';
import { RECOVERY_CHECKPOINT, validateBurnRecoveryPolicy } from '../burn-recovery.js';
import { STATS_CURSOR_ID, STATS_RECONCILIATION_ID, type StatsReadSubject, statsEvidenceDigest, assertEntitlementQueriesAvailable, assertStatsPublicRead, assertStatsQueryArguments, statsCoreReadBoundary, indexerCapabilities, statsRecoveryAdmission, StatsPublicReadError, type StatsCoreGeneration } from '../stats-recovery.js';
import { createHash } from 'node:crypto';

import { makeExecutableSchema } from '@graphql-tools/schema';
import { GraphQLError } from 'graphql';
import { collectFields } from 'graphql/execution/collectFields.js';

import { normalizeIndexedAccountId } from '../account-activity.js';
import { estimateRetainedValueBytes } from '../cache-weight.js';
import { metrics } from '../metrics.js';
import { TONSWAP_START_BLOCK, TONSWAP_COVERAGE_ID, parseTonswapBurnCoverage, isExcludedTonswapBurnAccount } from '../tonswap-burn.js';
import { type WorkerReadinessThresholds } from '../readiness.js';
import { currentCheckpointView } from './checkpoint-view.js';
import {
  createRepositoryCursorScope,
  decodeRepositoryCursor,
  encodeRepositoryCursor,
  isOpaqueRepositoryCursor,
  MAX_REPOSITORY_CURSOR_LENGTH,
  normalizeRepositoryCursorValue,
} from '../repository/cursor.js';
import {
  assertValidDocumentId,
  parseRuntimeUInt32,
} from '../repository/validation.js';
import {
  isStoredSoraChainStateCoherent,
  parseStoredSoraChainIdentity,
  parseStoredSoraChainState,
  SORA_LEGACY_IDENTITY_ANCHOR,
  SORA_MAINNET_GENESIS_HASH,
} from '../soraIdentity.js';
import { isAfterOrderPosition, matchesFilter, sortDocuments } from './filter.js';
import { getOrderField, NUMERIC_ORDER_FIELDS } from './order.js';
import { validatePublicConnectionQuery } from './query-policy.js';
import {
  CursorScalar,
  FilterScalars,
  JSONScalar,
  OrderByScalar,
  UInt32Scalar,
} from './scalars.js';
import { typeDefs } from './schema.js';
import { archivedNetworkCounterSlices, loadArchivedNetworkCounters } from '../archived-network-counters.js';
import { hasProvenAccountZero, loadEarlierAccountCoverage, projectEarlierAccountCounts, type EarlierAccountCoverage } from '../earlier-account-coverage.js';
import { loadIncomingBridgeCoverage, projectIncomingBridgeCount, type IncomingBridgeCoverage } from '../incoming-bridge-coverage.js';
import { assertNetworkFlowQuery, createReadYield, networkFlowRepositoryFilter, projectNetworkSnapshotFlows, requestsNetworkFlows } from './network-flow.js';
import { assetHourlyCoverage } from './hourly-history.js';
import { unwrapStatsCoreCursor, wrapStatsCoreCursor } from './stats-core-cursor.js';

import type {
  IndexerCollection,
  IndexerDocument,
  IndexerRepository,
  RepositoryQueryArgs,
  RepositoryQueryResult,
  RepositoryWatchEvent,
  RepositoryWatchMutation,
} from '../repository/types.js';
import type { ChainIndexerStatusProvider } from '../worker/status.js';
import type { AppConfig, MobileCapabilities } from '../config.js';
import type { GraphQLResolveInfo, GraphQLSchema, SelectionNode } from 'graphql';

type Context = {
  repository: IndexerRepository;
  streamingRepository?: IndexerRepository;
  workerStatusProvider?: ChainIndexerStatusProvider;
  workerReadinessThresholds?: WorkerReadinessThresholds;
  graphqlQueryMaxBytes?: number;
};

type ConnectionArgs = {
  first?: number | null;
  last?: number | null;
  offset?: number | null;
  before?: string | null;
  after?: string | null;
  orderBy?: unknown;
  filter?: Record<string, unknown> | null;
};

type AccountActivityConnectionArgs = ConnectionArgs & {
  where?: Record<string, unknown> | null;
};

type Edge = {
  cursor: string;
  node: Record<string, unknown>;
};

type CacheEntry<T> = {
  expiresAt: number;
  value?: T;
  pending?: Promise<T>;
  bytes: number;
};

type CacheOptions = {
  maxEntries: number;
  maxBytes: number;
  ttlMs: number;
};

const CACHE_ENTRY_OVERHEAD_BYTES = 128;

const DEFAULT_CONNECTION_PAGE_SIZE = 100;
const MAX_CONNECTION_PAGE_SIZE = 100;
const DEFAULT_GRAPHQL_QUERY_MAX_BYTES = 64 * 1_024 * 1_024;
const MAX_CONNECTION_OFFSET = 100_000;
// Real SubQuery-compatible filters can combine and/or groups with nested JSON
// `contains` payloads. Twelve admits those shapes while the independent node,
// array, key, and string budgets keep recursive inputs bounded.
const MAX_FILTER_DEPTH = 12;
// The pinned wallet's 39-operation history filter is ~295 recursive values
// before its bounded asset/id search branches. 1,024 admits the complete
// official builder while retaining independent depth,
// per-array, string, key, page, and transport-size limits.
const MAX_FILTER_NODES = 1_024;
const MAX_FILTER_ARRAY_LENGTH = 100;
const MAX_FILTER_STRING_LENGTH = 4_096;
const FORBIDDEN_INPUT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ORDER_TOKEN_PATTERN = /^[A-Z][A-Z0-9_]{0,126}_(ASC|DESC)$/i;
const STRING_ORDER_FIELDS = new Set([
  'id',
  'updatedAt',
  'symbol',
  'name',
  'status',
  'address',
  'account',
  'accountId',
  'assetId',
  'baseAssetId',
  'targetAssetId',
  'poolId',
  'orderBookId',
  'type',
  'module',
  'method',
  'creator',
  'side',
  'outcome',
]);

const collection = (name: IndexerCollection) => name;

const badUserInput = (message: string): GraphQLError =>
  new GraphQLError(message, { extensions: { code: 'BAD_USER_INPUT' } });

const assertPublicConnectionQuery = (
  collectionName: IndexerCollection,
  orderBy: unknown,
  filter: Record<string, unknown> | null | undefined
): void => {
  try {
    validatePublicConnectionQuery(collectionName, orderBy, filter);
  } catch (error) {
    if (error instanceof GraphQLError) throw error;
    throw badUserInput(error instanceof Error ? error.message : 'Unsupported public connection query');
  }
};

const stableJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(',')}}`;
  }

  return JSON.stringify(value) ?? 'undefined';
};

export class TtlCache {
  private readonly entries = new Map<string, CacheEntry<unknown>>();
  private bytes = 0;

  constructor(private readonly options: CacheOptions) {}

  async getOrSet<T>(name: string, key: string, load: () => Promise<T>): Promise<T> {
    if (this.options.ttlMs <= 0 || this.options.maxEntries <= 0 || this.options.maxBytes <= 0) {
      metrics.increment('indexer_cache_bypass_total', { cache: name });
      return load();
    }

    const now = Date.now();
    const existing = this.entries.get(key);

    if (existing?.pending) {
      metrics.increment('indexer_cache_pending_hit_total', { cache: name });
      return existing.pending as Promise<T>;
    }

    if (existing && existing.expiresAt > now && 'value' in existing) {
      metrics.increment('indexer_cache_hit_total', { cache: name });
      return existing.value as T;
    }

    metrics.increment('indexer_cache_miss_total', { cache: name });
    this.pruneExpired();
    const keyBytes = estimateRetainedValueBytes(key, this.options.maxBytes);
    const retainedKeyBytes = keyBytes + CACHE_ENTRY_OVERHEAD_BYTES;
    if (keyBytes > this.options.maxBytes || retainedKeyBytes > this.options.maxBytes) {
      metrics.increment('indexer_cache_bypass_total', { cache: name, reason: 'oversized-key' });
      return load();
    }
    if (this.entries.size >= this.options.maxEntries) {
      metrics.increment('indexer_cache_bypass_total', { cache: name, reason: 'capacity' });
      return load();
    }
    while (this.bytes + retainedKeyBytes > this.options.maxBytes) {
      const evictable = [...this.entries].find(([, entry]) => !entry.pending)?.[0];
      if (!evictable) {
        metrics.increment('indexer_cache_bypass_total', { cache: name, reason: 'byte-capacity' });
        return load();
      }
      this.delete(evictable);
    }
    const pending = load();
    const pendingEntry: CacheEntry<T> = {
      expiresAt: now + this.options.ttlMs,
      pending,
      bytes: retainedKeyBytes,
    };
    this.entries.set(key, pendingEntry);
    this.bytes += retainedKeyBytes;
    this.updateGauges();

    try {
      const value = await pending;
      const availableValueBytes = this.options.maxBytes - retainedKeyBytes;
      const valueBytes = estimateRetainedValueBytes(value, availableValueBytes);
      if (this.entries.get(key) === pendingEntry) this.delete(key);
      if (valueBytes > availableValueBytes) {
        metrics.increment('indexer_cache_bypass_total', { cache: name, reason: 'oversized' });
        this.updateGauges();
        return value;
      }
      const bytes = retainedKeyBytes + valueBytes;
      while (this.bytes + bytes > this.options.maxBytes) {
        const evictable = [...this.entries].find(([, entry]) => !entry.pending)?.[0];
        if (!evictable) {
          metrics.increment('indexer_cache_bypass_total', { cache: name, reason: 'byte-capacity' });
          this.updateGauges();
          return value;
        }
        this.delete(evictable);
      }
      this.entries.set(key, { expiresAt: Date.now() + this.options.ttlMs, value, bytes });
      this.bytes += bytes;
      this.prune();

      return value;
    } catch (error) {
      if (this.entries.get(key) === pendingEntry) this.delete(key);
      this.updateGauges();
      throw error;
    }
  }

  size(): number {
    this.pruneExpired();
    return this.entries.size;
  }

  private prune(): void {
    this.pruneExpired();

    while (this.entries.size > this.options.maxEntries || this.bytes > this.options.maxBytes) {
      const oldestKey = [...this.entries].find(([, entry]) => !entry.pending)?.[0];
      if (!oldestKey) return;

      this.delete(oldestKey);
    }
    this.updateGauges();
  }

  private pruneExpired(): void {
    const now = Date.now();

    for (const [key, entry] of this.entries) {
      if (!entry.pending && entry.expiresAt <= now) this.delete(key);
    }
  }

  private delete(key: string): void {
    const existing = this.entries.get(key);
    if (!existing || !this.entries.delete(key)) return;
    this.bytes -= existing.bytes;
  }

  private updateGauges(): void {
    metrics.setGauge('indexer_cache_entries', { cache: 'graphql' }, this.entries.size);
    metrics.setGauge('indexer_cache_bytes', { cache: 'graphql' }, this.bytes);
  }
}

const paginationKeyset = (
  args: ConnectionArgs,
  collectionName: IndexerCollection,
  orderBy: unknown,
  filter: Record<string, unknown> | null | undefined
): RepositoryQueryArgs['keyset'] => {
  if (args.after === null || args.after === undefined || args.after === '') return null;
  if (/^(0|[1-9][0-9]*)$/.test(args.after)) return null;
  if (typeof args.after !== 'string' || !isOpaqueRepositoryCursor(args.after)) {
    throw badUserInput('Pagination cursor must be an opaque cursor returned by this connection');
  }
  const keyset = decodeRepositoryCursor(args.after);
  if (!keyset) throw badUserInput('Invalid pagination cursor');

  const { field, direction } = getOrderField(orderBy);
  const numeric = NUMERIC_ORDER_FIELDS.has(field);

  if (keyset.field !== field || keyset.direction !== direction || keyset.numeric !== numeric) {
    throw badUserInput('Pagination cursor does not match the requested order');
  }
  if (keyset.scope !== createRepositoryCursorScope(collectionName, orderBy, filter)) {
    throw badUserInput('Pagination cursor does not match the requested collection or filter');
  }

  return keyset;
};

const repositoryPaginationArgs = (
  args: ConnectionArgs,
  collectionName: IndexerCollection,
  orderBy: unknown,
  filter: Record<string, unknown> | null | undefined
): Pick<RepositoryQueryArgs, 'offset' | 'after' | 'before' | 'keyset'> => {
  const keyset = paginationKeyset(args, collectionName, orderBy, filter);

  return {
    offset: args.offset ?? (args.after && !keyset ? Number(args.after) + 1 : null),
    after: null,
    before: null,
    keyset,
  };
};

const cursorForDocument = (
  collectionName: IndexerCollection,
  document: IndexerDocument,
  orderBy: unknown,
  filter: Record<string, unknown> | null | undefined
): string => {
  const { field, direction } = getOrderField(orderBy);
  const numeric = NUMERIC_ORDER_FIELDS.has(field);
  const value =
    field === 'id'
      ? document.id
      : field === 'timestamp'
        ? document.timestamp ?? document.data.timestamp
        : field === 'blockHeight'
          ? document.blockHeight ?? document.data.blockHeight
          : document.data[field];

  return encodeRepositoryCursor({
    scope: createRepositoryCursorScope(collectionName, orderBy, filter),
    field,
    direction,
    numeric,
    value: normalizeRepositoryCursorValue(value, numeric),
    id: document.id,
  });
};

const cursorForNode = (
  collectionName: IndexerCollection,
  node: Record<string, unknown>,
  orderBy: unknown,
  filter: Record<string, unknown> | null | undefined
): string => {
  const { field, direction } = getOrderField(orderBy);
  const numeric = NUMERIC_ORDER_FIELDS.has(field);
  const id = String(node.id ?? '');

  return encodeRepositoryCursor({
    scope: createRepositoryCursorScope(collectionName, orderBy, filter),
    field,
    direction,
    numeric,
    value: normalizeRepositoryCursorValue(field === 'id' ? id : node[field], numeric),
    id,
  });
};

const paginationWindow = (args: ConnectionArgs, totalCount: number) => {
  const first = args.first ?? (args.last === null || args.last === undefined ? DEFAULT_CONNECTION_PAGE_SIZE : null);
  const start = args.offset ?? (args.after && /^(0|[1-9][0-9]*)$/.test(args.after) ? Number(args.after) + 1 : 0);
  const end = first === null ? totalCount : Math.min(start + first, totalCount);
  const pageStart = args.last === null || args.last === undefined ? start : Math.max(end - args.last, start);
  return { end, pageStart };
};

const selectionIncludesField = (info: GraphQLResolveInfo | undefined, fieldName: string): boolean => {
  if (!info?.fieldNodes) return true;

  const visitSelections = (selections: readonly SelectionNode[] | undefined): boolean => {
    if (!selections) return false;

    return selections.some((selection) => {
      if (selection.kind === 'Field') return selection.name.value === fieldName;
      if (selection.kind === 'InlineFragment') return visitSelections(selection.selectionSet.selections);
      if (selection.kind === 'FragmentSpread') {
        return visitSelections(info.fragments[selection.name.value]?.selectionSet.selections);
      }

      return false;
    });
  };

  return info.fieldNodes.some((fieldNode) => visitSelections(fieldNode.selectionSet?.selections));
};

const validateConnectionInputValue = (
  value: unknown,
  label: string,
  depth = 0,
  budget = { nodes: 0 }
): void => {
  budget.nodes += 1;
  if (budget.nodes > MAX_FILTER_NODES) throw badUserInput(`${label} exceeds the maximum input node count`);
  if (depth > MAX_FILTER_DEPTH) throw badUserInput(`${label} exceeds the maximum input depth`);
  if (value === null || value === undefined || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw badUserInput(`${label} contains a non-finite number`);
    return;
  }
  if (typeof value === 'string') {
    if (value.length > MAX_FILTER_STRING_LENGTH) throw badUserInput(`${label} contains an oversized string`);
    return;
  }
  if (typeof value !== 'object') throw badUserInput(`${label} contains an unsupported value`);

  if (Array.isArray(value)) {
    if (value.length > MAX_FILTER_ARRAY_LENGTH) throw badUserInput(`${label} contains an oversized array`);
    for (const item of value) validateConnectionInputValue(item, label, depth + 1, budget);
    return;
  }

  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw badUserInput(`${label} must contain plain objects`);
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_INPUT_KEYS.has(key)) throw badUserInput(`${label} contains a forbidden key`);
    if (key.length > 128) throw badUserInput(`${label} contains an oversized key`);
    validateConnectionInputValue(item, label, depth + 1, budget);
  }
};

const connectionSelectionNeedsItems = (info: GraphQLResolveInfo | undefined): boolean =>
  selectionIncludesField(info, 'edges') ||
  selectionIncludesField(info, 'nodes') ||
  selectionIncludesField(info, 'pageInfo');

const normalizeConnectionArgs = (
  args: ConnectionArgs,
  info?: GraphQLResolveInfo,
  maximumPageSize = MAX_CONNECTION_PAGE_SIZE
): ConnectionArgs => {
  const raw = args as ConnectionArgs & Record<string, unknown>;
  // The deployed baseline advertised before without applying it to the window.
  // Keep that compatibility argument; do not imply backward cursor semantics.
  if (args.before !== null && args.before !== undefined &&
      (typeof args.before !== 'string' || args.before.length > MAX_REPOSITORY_CURSOR_LENGTH)) {
    throw badUserInput('before must be a bounded string cursor');
  }
  const requestedOffset = args.offset ?? null;
  if (
    requestedOffset !== null &&
    (!Number.isSafeInteger(requestedOffset) || requestedOffset < 0 || requestedOffset > MAX_CONNECTION_OFFSET)
  ) {
    throw badUserInput(`offset must be an integer between 0 and ${MAX_CONNECTION_OFFSET}`);
  }

  const requestedLast = args.last ?? null;
  if (requestedLast !== null && (!Number.isSafeInteger(requestedLast) || requestedLast < 0 || requestedLast > maximumPageSize)) {
    throw badUserInput(`last must be an integer between 0 and ${maximumPageSize}`);
  }
  const requestedFirst = args.first ?? (requestedLast === null ? DEFAULT_CONNECTION_PAGE_SIZE : null);
  if (requestedFirst !== null && (!Number.isSafeInteger(requestedFirst) || requestedFirst < 0)) {
    throw badUserInput('first must be a non-negative integer');
  }
  if (requestedFirst !== null && requestedFirst > maximumPageSize) {
    throw badUserInput(`first must not exceed ${maximumPageSize}`);
  }
  if (args.after !== undefined && args.after !== null && typeof args.after !== 'string') {
    throw badUserInput('after must be a string cursor');
  }
  const numericAfter = args.after && /^(0|[1-9][0-9]*)$/.test(args.after) ? Number(args.after) : null;
  if (numericAfter !== null && (!Number.isSafeInteger(numericAfter) || numericAfter >= MAX_CONNECTION_OFFSET)) {
    throw badUserInput(`numeric after must be an integer between 0 and ${MAX_CONNECTION_OFFSET - 1}`);
  }
  if (requestedOffset !== null && args.after !== undefined && args.after !== null && args.after !== '' && numericAfter === null) {
    throw badUserInput('offset and after pagination cannot be combined');
  }
  const effectiveOffset = requestedOffset ?? (numericAfter === null ? null : numericAfter + 1);
  if (effectiveOffset !== null && effectiveOffset + (requestedFirst ?? requestedLast ?? 0) > MAX_CONNECTION_OFFSET) {
    throw badUserInput(`pagination offset plus page size must not exceed ${MAX_CONNECTION_OFFSET}`);
  }
  const orderTokens = args.orderBy === undefined || args.orderBy === null
    ? []
    : Array.isArray(args.orderBy)
      ? args.orderBy
      : [args.orderBy];
  for (const token of orderTokens) {
    if (typeof token !== 'string' || !ORDER_TOKEN_PATTERN.test(token)) {
      throw badUserInput('orderBy must contain bounded FIELD_ASC or FIELD_DESC string tokens');
    }
    const { field } = getOrderField(token);
    if (!STRING_ORDER_FIELDS.has(field) && !NUMERIC_ORDER_FIELDS.has(field)) {
      throw badUserInput(`orderBy field ${field} is not supported`);
    }
  }
  if (Array.isArray(args.orderBy) && args.orderBy.length > 1) {
    const primary = getOrderField(args.orderBy[0]);
    const tieBreaker = getOrderField(args.orderBy[1]);
    if (
      args.orderBy.length > 2 ||
      tieBreaker.field !== 'id' ||
      tieBreaker.direction !== primary.direction
    ) {
      throw badUserInput('orderBy may contain only one field followed by a matching ID tie-breaker');
    }
  }
  validateConnectionInputValue(args.filter, 'filter');
  if ('where' in raw) validateConnectionInputValue(raw.where, 'where');

  return {
    ...args,
    first: connectionSelectionNeedsItems(info) ? requestedFirst : 0,
    last: connectionSelectionNeedsItems(info) ? requestedLast : null,
    offset: requestedOffset,
  };
};

const buildConnection = (
  collectionName: IndexerCollection,
  items: Record<string, unknown>[],
  args: ConnectionArgs,
  repositoryFilter = args.filter
) => {
  const filtered = sortDocuments(
    items.filter((item) => matchesFilter(item, repositoryFilter)),
    args.orderBy
  );
  const totalCount = filtered.length;
  const keyset = paginationKeyset(args, collectionName, args.orderBy, args.filter);
  const remaining = keyset ? filtered.filter((item) => isAfterOrderPosition(item, keyset)) : filtered;
  const { end, pageStart } = paginationWindow(args, remaining.length);
  const pageItems = remaining.slice(pageStart, end);
  const edges: Edge[] = pageItems.map((node) => ({
    cursor: cursorForNode(collectionName, node, args.orderBy, args.filter),
    node,
  }));

  return {
    nodes: pageItems,
    edges,
    totalCount,
    pageInfo: {
      hasNextPage: end < remaining.length,
      hasPreviousPage: keyset !== null || pageStart > 0,
      startCursor: edges[0]?.cursor ?? null,
      endCursor: edges[edges.length - 1]?.cursor ?? null,
    },
  };
};

const normalizeGenerationArgs = (args: ConnectionArgs, generation?: StatsCoreGeneration, info?: GraphQLResolveInfo) => {
  if (!generation) return normalizeConnectionArgs(args, info);
  if (Number(args.offset ?? 0) !== 0 || args.last != null || (args.before !== undefined && args.before !== null && args.before !== '')) {
    throw badUserInput('Stats core pagination requires forward generation-bound cursors');
  }
  return normalizeConnectionArgs({ ...args, after: unwrapStatsCoreCursor(args.after, generation) }, info);
};

/** Bind each edge and page boundary to the same captured finalized receipt. */
const bindConnectionCursors = <T extends Pick<ReturnType<typeof buildConnection>, 'edges' | 'pageInfo'>>(
  connection: T, generation: StatsCoreGeneration
) => {
  const wrap = (cursor: string | null) => cursor ? wrapStatsCoreCursor(cursor, generation) : null;
  return {
    ...connection,
    edges: connection.edges.map(edge => ({ ...edge, cursor: wrapStatsCoreCursor(edge.cursor, generation) })),
    pageInfo: { ...connection.pageInfo, startCursor: wrap(connection.pageInfo.startCursor), endCursor: wrap(connection.pageInfo.endCursor) },
  };
};

const toConnectionNode = (collectionName: IndexerCollection, document: IndexerDocument): Record<string, unknown> => {
  if (collectionName !== 'referrerRewards') return document.data;

  return {
    ...document.data,
    blockHeight:
      document.data.blockHeight === undefined && document.blockHeight !== undefined && document.blockHeight !== null
        ? String(document.blockHeight)
        : document.data.blockHeight,
    timestamp:
      document.data.timestamp === undefined && document.timestamp !== undefined && document.timestamp !== null
        ? document.timestamp
        : document.data.timestamp,
  };
};

const DEFAULT_MOBILE_CAPABILITIES: MobileCapabilities = Object.freeze({
  nexusAvailable: true,
  nexusSendsAvailable: false,
  polkamarktVisible: true,
  polkamarktMutationsAvailable: false,
  tairaDefaultVisible: true,
});

const mobileConfigResolver = (capabilities: MobileCapabilities) => ({
  blockExplorerUrl: 'https://sorametrics.org/sorav2?tab=extrinsics&q={transaction}',
  substrateTypesUrl:
    'https://pi.soramitsu.io/runtime/sora-mobile-types.json',
  soracard: false,
  nodes: [{ name: 'Sora', address: 'wss://mof2.sora.org' }],
  ...capabilities,
});

const activeAssetFilter = {
  or: [{ liquidity: { greaterThan: '0' } }, { liquidityBooks: { greaterThan: '0' } }],
};

const activePoolFilter = {
  baseAssetReserves: { greaterThan: '0' },
  targetAssetReserves: { greaterThan: '0' },
};

const cachedConnectionCollections = new Set<IndexerCollection>([
  'assets',
  'assetSnapshots',
  'markets',
  'marketSnapshots',
  'networkSnapshots',
  'poolXYKs',
  'poolSnapshots',
  'orderBooks',
  'orderBookSnapshots',
]);

const toTimestamp = (document: IndexerDocument): number => {
  const value = Number(document.timestamp ?? document.data.timestamp ?? 0);

  return Number.isFinite(value) ? value : 0;
};

const latestByTimestamp = (documents: IndexerDocument[]): IndexerDocument | null => {
  return (
    [...documents].sort((left, right) => {
      const timestampDiff = toTimestamp(right) - toTimestamp(left);
      if (timestampDiff !== 0) return timestampDiff;

      return right.id.localeCompare(left.id);
    })[0] ?? null
  );
};

const queryCount = async (
  repository: IndexerRepository,
  collectionName: IndexerCollection,
  filter?: Record<string, unknown>
): Promise<number> => {
  if (repository.query) {
    const result = await repository.query(collectionName, {
      first: 0,
      filter,
      includeTotalCount: true,
    });

    return result.totalCount ?? 0;
  }

  const documents = await repository.list(collectionName);
  return documents.filter((document) => matchesFilter(document.data, filter)).length;
};

const queryFirst = async (
  repository: IndexerRepository,
  collectionName: IndexerCollection,
  args: ConnectionArgs
): Promise<IndexerDocument | null> => {
  if (repository.query) {
    const result = await repository.query(collectionName, {
      ...args,
      first: 1,
      includeTotalCount: false,
    });

    return result.items[0] ?? null;
  }

  const documents = await repository.list(collectionName);
  const connection = buildConnection(
    collectionName,
    documents.map((document) => document.data),
    normalizeConnectionArgs({ ...args, first: 1 })
  );
  const node = connection.edges[0]?.node;
  if (!node) return null;

  return documents.find((document) => document.data === node || document.id === node.id) ?? null;
};

const ACCOUNT_ACTIVITY_PAGE_SIZE = 1_000;
const ACCOUNT_ACTIVITY_PAGE_MAX_BYTES = 8 * 1_024 * 1_024;
export const NETWORK_ACCOUNT_ACTIVITY_MAX_DOCUMENTS = 100_000;
export const NETWORK_ACCOUNT_ACTIVITY_MAX_RANGE_SECONDS = 366 * 24 * 60 * 60;
export const POLKAMARKT_SIGNALS_MAX_DOCUMENTS = 100_000;
const POLKAMARKT_SIGNALS_PAGE_SIZE = 1_000;

type RangeScanBudget = {
  remaining: number;
};

type NetworkAccountActivityArgs = {
  from: number;
  to: number;
};

type NetworkAccountActivityRange = {
  from: number;
  to: number;
};

const normalizeNetworkAccountActivityRange = (args: NetworkAccountActivityArgs): NetworkAccountActivityRange | null => {
  const from = Number(args.from);
  const to = Number(args.to);

  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < 0) return null;

  return {
    from: Math.min(from, to),
    to: Math.max(from, to),
  };
};

const networkAccountActivityCacheKey = (args: NetworkAccountActivityArgs): string => {
  const range = normalizeNetworkAccountActivityRange(args);
  return range ? `networkAccountActivity:${range.from}:${range.to}` : 'networkAccountActivity:invalid';
};

const addAccountId = (accounts: Set<string>, value: unknown): void => {
  const accountId = normalizeIndexedAccountId(value);
  if (accountId) accounts.add(accountId);
};

const visitRangeDocuments = async (
  repository: IndexerRepository,
  collectionName: IndexerCollection,
  from: number,
  to: number,
  visit: (document: IndexerDocument) => void,
  budget: RangeScanBudget,
  maxBytes: number,
  throughBlock?: number
): Promise<void> => {
  const rangeStart = Math.min(from, to);
  const rangeEnd = Math.max(from, to);
  const filter = { timestamp: { greaterThanOrEqualTo: rangeStart, lessThanOrEqualTo: rangeEnd },
    ...(throughBlock === undefined ? {} : { blockHeight: { lessThanOrEqualTo: throughBlock } }) };

  if (!repository.query) {
    const documents = await repository.list(collectionName);
    const matchingDocuments = documents.filter((document) => matchesFilter(document.data, filter));
    if (matchingDocuments.length > budget.remaining) {
      throw new Error(`networkAccountActivity exceeds its ${NETWORK_ACCOUNT_ACTIVITY_MAX_DOCUMENTS}-document scan budget`);
    }
    budget.remaining -= matchingDocuments.length;
    matchingDocuments.forEach(visit);
    return;
  }

  let seek: RepositoryQueryArgs['seek'];
  const yieldIfBusy = createReadYield();

  while (true) {
    const result = await repository.query(collectionName, {
      first: ACCOUNT_ACTIVITY_PAGE_SIZE,
      includeTotalCount: false,
      orderBy: ['TIMESTAMP_ASC'],
      filter,
      seek,
      maxBytes,
    });

    if (result.items.length > budget.remaining || (result.items.length === budget.remaining && result.hasNextPage)) {
      throw new Error(`networkAccountActivity exceeds its ${NETWORK_ACCOUNT_ACTIVITY_MAX_DOCUMENTS}-document scan budget`);
    }
    budget.remaining -= result.items.length;
    result.items.forEach(visit);

    const last = result.items.at(-1);
    if (!last || !result.hasNextPage) return;

    seek = {
      field: 'timestamp',
      value: toTimestamp(last),
      id: last.id,
      direction: 'asc',
    };
    await yieldIfBusy();
  }
};

/**
 * Counts unique accounts that participated in transactions over a selected
 * timestamp range from the first-release account transaction collection.
 */
const networkAccountActivityResolver = async (_parent: unknown, args: NetworkAccountActivityArgs, context: Context, throughBlock?: number) => {
  const range = normalizeNetworkAccountActivityRange(args);
  if (!range) {
    return {
      id: 'network-account-activity-invalid',
      from: 0,
      to: 0,
      activeAccounts: 0,
    };
  }
  if (range.to - range.from > NETWORK_ACCOUNT_ACTIVITY_MAX_RANGE_SECONDS) {
    throw new Error(
      `networkAccountActivity range exceeds ${NETWORK_ACCOUNT_ACTIVITY_MAX_RANGE_SECONDS} seconds`
    );
  }

  const accounts = new Set<string>();
  const scanBudget: RangeScanBudget = { remaining: NETWORK_ACCOUNT_ACTIVITY_MAX_DOCUMENTS };

  await visitRangeDocuments(
    context.streamingRepository?.query ? context.streamingRepository : context.repository,
    collection('accountTransactions'),
    range.from,
    range.to,
    (document) => {
      addAccountId(accounts, document.data.accountId);
    },
    scanBudget,
    Math.min(context.graphqlQueryMaxBytes ?? DEFAULT_GRAPHQL_QUERY_MAX_BYTES, ACCOUNT_ACTIVITY_PAGE_MAX_BYTES),
    throughBlock
  );

  return {
    id: `network-account-activity-${range.from}-${range.to}`,
    from: range.from,
    to: range.to,
    activeAccounts: accounts.size,
  };
};

const latestNetworkSnapshot = async (repository: IndexerRepository): Promise<IndexerDocument | null> => {
  if (!repository.query) {
    const documents = await repository.list(collection('networkSnapshots'));
    const latestDay = latestByTimestamp(
      documents.filter((document) => matchesFilter(document.data, { type: { equalTo: 'DAY' } }))
    );

    if (latestDay) return latestDay;

    const latestDefault = latestByTimestamp(
      documents.filter((document) => matchesFilter(document.data, { type: { equalTo: 'DEFAULT' } }))
    );

    return latestDefault ?? latestByTimestamp(documents);
  }

  const latestDay = await queryFirst(repository, collection('networkSnapshots'), {
    orderBy: ['TIMESTAMP_DESC'],
    filter: { type: { equalTo: 'DAY' } },
  });

  if (latestDay) return latestDay;

  const latestDefault = await queryFirst(repository, collection('networkSnapshots'), {
    orderBy: ['TIMESTAMP_DESC'],
    filter: { type: { equalTo: 'DEFAULT' } },
  });

  if (latestDefault) return latestDefault;

  return queryFirst(repository, collection('networkSnapshots'), { orderBy: ['TIMESTAMP_DESC'] });
};

/**
 * Builds the compact data package used by the Explore landing header and tabs.
 * Values stay derived from existing SubQuery-compatible documents so the API
 * remains immediately usable with already indexed data.
 */
const exploreStatsResolver = async (_parent: unknown, _args: unknown, context: Context) => {
  const [tokenCount, poolCount, orderBookCount, networkSnapshot] = await Promise.all([
    queryCount(context.repository, collection('assets'), activeAssetFilter),
    queryCount(context.repository, collection('poolXYKs'), activePoolFilter),
    queryCount(context.repository, collection('orderBooks')),
    latestNetworkSnapshot(context.repository),
  ]);
  const networkData = networkSnapshot?.data ?? {};

  return {
    id: 'global',
    tokenCount,
    poolCount,
    orderBookCount,
    liquidityUSD: String(networkData.liquidityUSD ?? '0'),
    volumeDayUSD: String(networkData.volumeUSD ?? '0'),
    updatedAtTimestamp: networkSnapshot ? toTimestamp(networkSnapshot) : null,
  };
};

const readNumber = (value: unknown): number | null => {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  if (typeof value === 'string' && (value.trim() === '' || value.trim() !== value)) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const signalNumber = (value: unknown): number => readNumber(value) ?? 0;

const MAX_CANONICAL_DECIMAL_DIGITS = 1_024;

const expandScientificDecimal = (value: string): string | null => {
  const match = /^(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(value);
  if (!match) return null;

  const integer = match[1]!;
  const fraction = match[2] ?? '';
  const exponent = Number(match[3]);
  if (!Number.isSafeInteger(exponent)) return null;

  const digits = `${integer}${fraction}`;
  const decimalIndex = integer.length + exponent;
  if (decimalIndex <= 0) return `0.${'0'.repeat(-decimalIndex)}${digits}`;
  if (decimalIndex >= digits.length) return `${digits}${'0'.repeat(decimalIndex - digits.length)}`;
  return `${digits.slice(0, decimalIndex)}.${digits.slice(decimalIndex)}`;
};

/**
 * Produces the plain, unsigned decimal wire representation expected by the
 * mobile PI clients. String-backed quantities never pass through Number;
 * numeric support exists only to project legacy JSON documents safely.
 */
const canonicalUnsignedDecimalString = (value: unknown): string | null => {
  let text: string;
  if (typeof value === 'string') {
    text = value;
  } else if (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    (!Number.isInteger(value) || Number.isSafeInteger(value))
  ) {
    const numericText = String(value);
    text = /[eE]/.test(numericText) ? (expandScientificDecimal(numericText) ?? '') : numericText;
  } else {
    return null;
  }

  if (!text || text.length > MAX_CANONICAL_DECIMAL_DIGITS || !/^\d+(?:\.\d+)?$/.test(text)) {
    return null;
  }
  const [rawInteger, rawFraction = ''] = text.split('.');
  const integer = rawInteger!.replace(/^0+(?=\d)/, '');
  const fraction = rawFraction.replace(/0+$/, '');
  return fraction ? `${integer}.${fraction}` : integer;
};

const canonicalDecimalFromCoefficient = (coefficient: bigint, scale: number): string => {
  if (scale === 0) return coefficient.toString();
  const digits = coefficient.toString().padStart(scale + 1, '0');
  const split = digits.length - scale;
  const fraction = digits.slice(split).replace(/0+$/, '');
  return fraction ? `${digits.slice(0, split)}.${fraction}` : digits.slice(0, split);
};

const invalidIndexedDecimal = (): GraphQLError =>
  new GraphQLError('Indexed decimal quantity is invalid.', {
    extensions: { code: 'INDEXED_DECIMAL_INVALID' },
  });

const requireCanonicalIndexedDecimal = (value: unknown): string => {
  const canonical = canonicalUnsignedDecimalString(value);
  if (canonical === null) throw invalidIndexedDecimal();
  return canonical;
};

const sumCanonicalUnsignedDecimals = (values: readonly unknown[]): string => {
  let coefficient = 0n;
  let scale = 0;

  for (const value of values) {
    if (value === null || value === undefined) continue;
    const decimal = canonicalUnsignedDecimalString(value);
    if (decimal === null) throw invalidIndexedDecimal();
    const [integer, fraction = ''] = decimal.split('.');
    const nextCoefficient = BigInt(`${integer}${fraction}`);
    const nextScale = fraction.length;
    if (nextScale > scale) {
      coefficient *= 10n ** BigInt(nextScale - scale);
      scale = nextScale;
      coefficient += nextCoefficient;
    } else {
      coefficient += nextCoefficient * 10n ** BigInt(scale - nextScale);
    }
  }

  return canonicalDecimalFromCoefficient(coefficient, scale);
};

const canonicalDecimalOrZero = (value: unknown): string => {
  if (value === null || value === undefined) return '0';
  return requireCanonicalIndexedDecimal(value);
};

const canonicalDecimalField = (field: string) => (parent: Record<string, unknown>): string | null => {
  const value = parent[field];
  if (value === null || value === undefined) return null;
  return requireCanonicalIndexedDecimal(value);
};

const canonicalSignedDecimalString = (value: unknown): string | null => {
  let negative = false;
  let magnitude = value;
  if (typeof value === 'string' && value.startsWith('-')) {
    negative = true;
    magnitude = value.slice(1);
  } else if (typeof value === 'number' && value < 0) {
    negative = true;
    magnitude = -value;
  }
  const canonical = canonicalUnsignedDecimalString(magnitude);
  if (canonical === null) return null;
  return negative && canonical !== '0' ? `-${canonical}` : canonical;
};

const canonicalSignedDecimalField =
  (field: string) =>
  (parent: Record<string, unknown>): string | null => {
    const value = parent[field];
    if (value === null || value === undefined) return null;
    const canonical = canonicalSignedDecimalString(value);
    if (canonical === null) throw invalidIndexedDecimal();
    return canonical;
  };

const canonicalDecimalFields = (fields: readonly string[]) =>
  Object.fromEntries(fields.map((field) => [field, canonicalDecimalField(field)]));

const canonicalSignedDecimalFields = (fields: readonly string[]) =>
  Object.fromEntries(fields.map((field) => [field, canonicalSignedDecimalField(field)]));

const canonicalDecimalIsAtMost = (value: string, integerMaximum: string): boolean => {
  const [integer, fraction = ''] = value.split('.');
  if (integer!.length !== integerMaximum.length) return integer!.length < integerMaximum.length;
  if (integer !== integerMaximum) return integer! < integerMaximum;
  return [...fraction].every((digit) => digit === '0');
};

const boundedCanonicalDecimalField =
  (field: string, integerMaximum: string) =>
  (parent: Record<string, unknown>): string | null => {
    const value = parent[field];
    if (value === null || value === undefined) return null;
    const canonical = requireCanonicalIndexedDecimal(value);
    if (!canonicalDecimalIsAtMost(canonical, integerMaximum)) throw invalidIndexedDecimal();
    return canonical;
  };

const signalString = (value: unknown): string | null => {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).trim();
  return text ? text : null;
};

const signalStatus = (value: unknown): string => String(value ?? '').trim().toLowerCase();

const signalOutcome = (value: unknown): 'YES' | 'NO' | null => {
  const normalized = String(value ?? '').trim().toUpperCase();
  return normalized === 'YES' || normalized === 'NO' ? normalized : null;
};

const signalUInt32 = (value: unknown): number | null => {
  try {
    return parseRuntimeUInt32(value, 'indexed Polkamarkt signal marketId');
  } catch {
    return null;
  }
};

const signalTimestampLabel = (value: unknown): string => {
  const timestamp = signalNumber(value);
  if (!timestamp) return signalString(value) ?? 'Snapshot';
  const millis = timestamp > 1_000_000_000_000 ? timestamp : timestamp * 1_000;

  return new Intl.DateTimeFormat('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'UTC',
  }).format(new Date(millis));
};

const coerceSignalPercentage = (value: unknown): number | null => {
  const parsed = readNumber(value);
  return parsed !== null && parsed >= 0 && parsed <= 100 ? parsed : null;
};

const coerceSignalUnitPrice = (value: unknown): number | null => {
  const parsed = readNumber(value);
  return parsed !== null && parsed >= 0 && parsed <= 1 ? parsed * 100 : null;
};

const scorePolkamarktSignalMarket = async (
  repository: IndexerRepository,
  market: IndexerDocument
): Promise<Record<string, unknown> | null> => {
  const marketId = signalUInt32(market.data.marketId ?? market.id);
  const closeBlock = signalUInt32(market.data.closeBlock);
  const title = signalString(market.data.title);
  const outcome = signalOutcome(market.data.resolutionOutcome);

  if (marketId === null || closeBlock === null || !title || !outcome) return null;

  const snapshot = await queryFirst(repository, collection('marketSnapshots'), {
    orderBy: ['BLOCK_HEIGHT_DESC'],
    filter: {
      marketId: { equalTo: marketId },
      type: { equalTo: 'DEFAULT' },
      blockHeight: { lessThanOrEqualTo: closeBlock },
    },
  });
  const indexedProbability = snapshot?.data.probability;
  const yesProbability =
    indexedProbability === null || indexedProbability === undefined
      ? coerceSignalUnitPrice(snapshot?.data.priceYes)
      : coerceSignalPercentage(indexedProbability);
  if (yesProbability === null || yesProbability === 50) return null;

  const predictedOutcome = yesProbability > 50 ? 'YES' : 'NO';
  const confidencePercent = outcome === 'YES' ? yesProbability : 100 - yesProbability;

  return {
    marketId,
    title,
    outcome,
    predictedOutcome,
    confidencePercent,
    yesProbability,
    correct: predictedOutcome === outcome,
    label: snapshot ? signalTimestampLabel(snapshot.data.timestamp ?? snapshot.timestamp) : `Market ${marketId}`,
  };
};

const mapWithConcurrency = async <T, R>(
  values: readonly T[],
  concurrency: number,
  map: (value: T) => Promise<R>
): Promise<R[]> => {
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (nextIndex < values.length) {
      const index = nextIndex++;
      results[index] = await map(values[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, worker));
  return results;
};

const buildPolkamarktSignalAccuracy = async (
  repository: IndexerRepository,
  markets: IndexerDocument[]
): Promise<{ summary: Record<string, unknown> | null; series: Array<Record<string, unknown>> }> => {
  const resolvedMarkets = markets.filter((market) => {
    return signalStatus(market.data.status) === 'resolved' && Boolean(signalOutcome(market.data.resolutionOutcome));
  });

  if (!resolvedMarkets.length) return { summary: null, series: [] };

  const results = await mapWithConcurrency(resolvedMarkets, 8, (market) =>
    scorePolkamarktSignalMarket(repository, market)
  );
  const scoredResults = results.filter((result): result is Record<string, unknown> => Boolean(result));

  if (!scoredResults.length) {
    return {
      summary: {
        scoredMarkets: 0,
        resolvedMarkets: resolvedMarkets.length,
        correctMarkets: 0,
        accuracyPercent: 0,
        averageConfidencePercent: 0,
      },
      series: [],
    };
  }

  let correctMarkets = 0;
  let confidenceTotal = 0;
  const series = scoredResults.map((result, index) => {
    if (result.correct === true) correctMarkets += 1;
    confidenceTotal += signalNumber(result.confidencePercent);

    return {
      label: String(result.label ?? `Market ${result.marketId ?? index + 1}`),
      value: (correctMarkets / (index + 1)) * 100,
      correctMarkets,
      scoredMarkets: index + 1,
    };
  });

  return {
    summary: {
      scoredMarkets: scoredResults.length,
      resolvedMarkets: resolvedMarkets.length,
      correctMarkets,
      accuracyPercent: (correctMarkets / scoredResults.length) * 100,
      averageConfidencePercent: confidenceTotal / scoredResults.length,
      latest: scoredResults.at(-1) ?? null,
    },
    series,
  };
};

const addSignalAccount = (accounts: Set<string>, value: unknown): void => {
  const account = signalString(value);
  if (account) accounts.add(account);
};

const ACTIVE_POLKAMARKT_STATUSES = new Set(['open', 'active', 'live']);

const visitPolkamarktSignalDocuments = async (
  repository: IndexerRepository,
  collectionName: 'markets' | 'historyElements',
  filter: Record<string, unknown>,
  maxBytes: number,
  visit: (document: IndexerDocument) => void
): Promise<void> => {
  // Kasumi has a module-specific timestamp index for Polkamarkt events.
  // Ordering those by ID scans unrelated history before filtering it.
  const events = collectionName === 'historyElements';
  const orderBy = events ? ['TIMESTAMP_ASC'] : ['ID_ASC'];
  const seenIds = new Set<string>();
  const visitUnique = (document: IndexerDocument): void => {
    if (seenIds.has(document.id)) {
      throw new Error(`polkamarktSignals received a repeated ${collectionName} document while paginating`);
    }
    seenIds.add(document.id);
    visit(document);
  };

  if (!repository.query) {
    const documents = sortDocuments(
      (await repository.list(collectionName)).filter((document) => matchesFilter(document.data, filter)),
      orderBy
    );
    if (documents.length > POLKAMARKT_SIGNALS_MAX_DOCUMENTS) {
      throw new Error(
        `polkamarktSignals exceeds its ${POLKAMARKT_SIGNALS_MAX_DOCUMENTS}-document ${collectionName} scan budget`
      );
    }
    documents.forEach(visitUnique);
    return;
  }

  let keyset: RepositoryQueryArgs['keyset'];
  let scanned = 0;
  const keysetScope = createRepositoryCursorScope(collectionName, orderBy, filter);
  const yieldIfBusy = createReadYield();

  while (true) {
    const result = await repository.query(collectionName, {
      first: POLKAMARKT_SIGNALS_PAGE_SIZE,
      includeTotalCount: false,
      orderBy,
      filter,
      keyset,
      maxBytes,
    });
    const hasNextPage = result.hasNextPage ?? result.items.length >= POLKAMARKT_SIGNALS_PAGE_SIZE;
    const remaining = POLKAMARKT_SIGNALS_MAX_DOCUMENTS - scanned;
    if (result.items.length > remaining || (result.items.length === remaining && hasNextPage)) {
      throw new Error(
        `polkamarktSignals exceeds its ${POLKAMARKT_SIGNALS_MAX_DOCUMENTS}-document ${collectionName} scan budget`
      );
    }

    result.items.forEach(visitUnique);
    scanned += result.items.length;
    if (!hasNextPage) return;

    const last = result.items.at(-1);
    if (!last) {
      throw new Error(`polkamarktSignals received an empty ${collectionName} page with hasNextPage=true`);
    }
    keyset = {
      scope: keysetScope,
      field: events ? 'timestamp' : 'id',
      value: events ? normalizeRepositoryCursorValue(last.timestamp ?? last.data.timestamp, true) : last.id,
      id: last.id,
      direction: 'asc',
      numeric: events,
    };
    await yieldIfBusy();
  }
};

const polkamarktSignalsResolver = async (_parent: unknown, _args: unknown, context: Context, generation?: StatsCoreGeneration) => {
  let marketCount = 0;
  let marketStatusCount = 0;
  let activeMarketCount = 0;
  let totalVolumeUsd = '0';
  let liquidityUsd = '0';
  const accounts = new Set<string>();
  const resolvedMarkets: IndexerDocument[] = [];
  const maxBytes = context.graphqlQueryMaxBytes ?? DEFAULT_GRAPHQL_QUERY_MAX_BYTES;

  const [, , snapshotResult] = await Promise.all([
    visitPolkamarktSignalDocuments(context.repository, 'markets', {}, maxBytes, (market) => {
      marketCount += 1;
      totalVolumeUsd = sumCanonicalUnsignedDecimals([totalVolumeUsd, market.data.volumeUSD]);
      liquidityUsd = sumCanonicalUnsignedDecimals([liquidityUsd, market.data.liquidityUSD]);
      addSignalAccount(accounts, market.data.creator);

      const status = signalStatus(market.data.status);
      if (status) {
        marketStatusCount += 1;
        // Runtime status may stay Open until someone synchronizes the market.
        // Trading stops at the close block itself, even between status updates.
        const close = signalUInt32(market.data.closeBlock);
        const height = generation?.block ?? market.blockHeight ?? signalUInt32(market.data.updatedAtBlock);
        const beforeDeadline = close === null || height === null || close > height;
        if (ACTIVE_POLKAMARKT_STATUSES.has(status) && beforeDeadline) activeMarketCount += 1;
      }
      if (status === 'resolved' && signalOutcome(market.data.resolutionOutcome)) resolvedMarkets.push(market);
    }),
    visitPolkamarktSignalDocuments(
      context.repository,
      'historyElements',
      { module: { equalTo: 'polkamarkt' }, ...(generation && { blockHeight: { lessThanOrEqualTo: generation.block } }) },
      maxBytes,
      (event) => {
        addSignalAccount(accounts, event.data.address);
        addSignalAccount(accounts, event.data.dataFrom);
      }
    ),
    // In canonical Stats mode raw network counters are not certified market
    // totals. Do not substitute them for empty market data or a market series.
    generation ? { items: [] } : queryDocuments(context.repository, collection('networkSnapshots'), { first: 8 }, {}, ['TIMESTAMP_DESC'], {
      includeTotalCount: false,
      maxBytes: context.graphqlQueryMaxBytes,
    }),
  ]);
  const snapshots = snapshotResult.items
    .map((document) => ({
      timestamp: toTimestamp(document),
      accounts: signalNumber(document.data.accounts),
      liquidityUsd: canonicalDecimalOrZero(document.data.liquidityUSD),
      volumeUsd: canonicalDecimalOrZero(document.data.volumeUSD),
    }))
    .sort((left, right) => left.timestamp - right.timestamp);
  const latestSnapshot = snapshots.at(-1);
  const accuracy = await buildPolkamarktSignalAccuracy(
    context.repository,
    sortDocuments(resolvedMarkets, ['TIMESTAMP_ASC'])
  );

  return {
    totalVolumeUsd: marketCount ? totalVolumeUsd : latestSnapshot?.volumeUsd ?? '0',
    activeMarkets: marketStatusCount ? activeMarketCount : marketCount,
    activeAccounts: accounts.size || latestSnapshot?.accounts || 0,
    liquidityUsd: marketCount ? liquidityUsd : latestSnapshot?.liquidityUsd ?? '0',
    liquiditySeries: snapshots.map((snapshot) => ({
      label: signalTimestampLabel(snapshot.timestamp),
      value: snapshot.liquidityUsd,
    })),
    answerBreakdown: [],
    accuracySummary: accuracy.summary,
    accuracySeries: accuracy.series,
  };
};

const shouldCacheConnection = (collectionName: IndexerCollection, args: ConnectionArgs): boolean => {
  if (!cachedConnectionCollections.has(collectionName)) return false;

  const requestedLimit = Math.max(Number(args.first ?? DEFAULT_CONNECTION_PAGE_SIZE), 0);

  return requestedLimit <= 100;
};

const createConnectionResolver =
  (cache: TtlCache, queryMaxBytes: number, incomingBridge: IncomingBridgeCoverage | null, earlierAccounts: EarlierAccountCoverage | null, accountCreations: AccountCreationPrefix | null) =>
  (collectionName: IndexerCollection) =>
  async (_parent: unknown, args: ConnectionArgs, context: Context, info?: GraphQLResolveInfo) => {
    const statsOnly = await assertPublicStatsRead(context, collectionName, [], info);
    const finish = await publicStatsReadBoundary(context, collectionName, [], info);
    const generation = finish.generation;
    const normalizedArgs = normalizeGenerationArgs(args, generation, info);
    if (statsOnly && collectionName === 'networkSnapshots') assertStatsQueryArguments(normalizedArgs.filter, normalizedArgs.orderBy);
    assertPublicConnectionQuery(collectionName, normalizedArgs.orderBy, normalizedArgs.filter);
    const projectFlows = collectionName === 'networkSnapshots' && requestsNetworkFlows(info);
    if (collectionName === 'networkSnapshots') assertNetworkFlowQuery(normalizedArgs.filter, normalizedArgs.orderBy);
    // This exact current-head connection shares health's bounded checkpoint
    // view. Historical/paginated/flow queries retain their existing behavior.
    const currentBlockConnection = collectionName === 'networkSnapshots' && !projectFlows &&
      normalizedArgs.first === 1 && !normalizedArgs.last && !normalizedArgs.offset &&
      !normalizedArgs.before && !normalizedArgs.after &&
      stableJson(normalizedArgs.orderBy) === stableJson(['TIMESTAMP_DESC']) &&
      stableJson(normalizedArgs.filter) === stableJson({ type: { equalTo: 'BLOCK' } });
    const resolveConnection = async () => {
      const historyFilter = collectionName === 'historyElements'
        ? await historyWireFilter(context.repository, normalizedArgs.filter) : normalizedArgs.filter;
      if (context.repository.query) {
        const includeTotalCount = selectionIncludesField(info, 'totalCount');
        const queryFilter = projectFlows ? await networkFlowRepositoryFilter(context.repository, normalizedArgs.filter) : historyFilter;
        const pagination = repositoryPaginationArgs(normalizedArgs, collectionName, normalizedArgs.orderBy, normalizedArgs.filter);
        if (pagination.keyset && queryFilter !== normalizedArgs.filter) pagination.keyset = {
          ...pagination.keyset, scope: createRepositoryCursorScope(collectionName, normalizedArgs.orderBy, queryFilter),
        };
        const checkpoint = currentBlockConnection ? await currentCheckpointView(context) : null;
        const result = checkpoint?.latestBlock ?? await context.repository.query(collectionName, {
          ...normalizedArgs,
          ...pagination,
          filter: queryFilter,
          includeTotalCount,
          maxBytes: queryMaxBytes,
        });
        if (checkpoint) {
          const state = parseStoredSoraChainState(parsedUpdateStreamData(checkpoint.stateDocument, 'chainState'));
          const block = result.items[0];
          if (state && (!block || block.id !== `block-${state.lastIndexedBlock}` ||
              block.data.type !== 'BLOCK' || block.data.timestamp !== state.blockTimestamp)) {
            throw new GraphQLError('Latest BLOCK snapshot does not match the captured chain checkpoint.', {
              extensions: { code: 'CHECKPOINT_VIEW_INCONSISTENT' },
            });
          }
        }
        const fallbackTotalCount =
          result.totalCount ?? (result.pageStart ?? 0) + result.items.length + (result.hasNextPage ? 1 : 0);
        const { end, pageStart: fallbackPageStart } = paginationWindow(normalizedArgs, fallbackTotalCount);
        const pageStart = result.pageStart ?? fallbackPageStart;
        const projected = projectFlows
          ? await projectNetworkSnapshotFlows(context.repository, result.items, normalizedArgs.filter, statsOnly)
          : result.items;
        const counts = statsOnly && projectFlows && earlierAccounts && requestsNetworkFlows(info, 'accounts')
          ? await projectEarlierAccountCounts(context.repository, earlierAccounts, projected) : projected;
        const creations = projectFlows && requestsNetworkFlows(info, 'accountCreations')
          ? await projectAccountCreations(context.repository, accountCreations, counts, context.streamingRepository) : counts;
        const nodes = creations.map((document) => toConnectionNode(collectionName,
          statsOnly && collectionName === 'networkSnapshots' && incomingBridge
            ? projectIncomingBridgeCount(incomingBridge, document) : document));
        const edges: Edge[] = result.items.map((document, index) => {
          const cursor =
            (queryFilter === normalizedArgs.filter && !projectFlows ? result.itemCursors?.[index] : undefined) ??
            cursorForDocument(
              collectionName,
              document,
              normalizedArgs.orderBy,
              normalizedArgs.filter
            );
          return { cursor: generation ? wrapStatsCoreCursor(cursor, generation) : cursor, node: nodes[index]! };
        });

        return {
          nodes,
          edges,
          totalCount: result.totalCount ?? fallbackTotalCount,
          pageInfo: {
            hasNextPage: result.hasNextPage ?? end < fallbackTotalCount,
            hasPreviousPage: result.hasPreviousPage ?? Boolean(normalizedArgs.after),
            startCursor: edges[0]?.cursor ?? null,
            endCursor: edges[edges.length - 1]?.cursor ?? null,
          },
        };
      }

      const documents = await context.repository.list(collectionName);
      const connection = buildConnection(
        collectionName,
        documents.map((document) => document.data),
        normalizedArgs,
        historyFilter
      );
      if (!generation) return connection;
      return bindConnectionCursors(connection, generation);
    };

    if (statsOnly || currentBlockConnection || !shouldCacheConnection(collectionName, normalizedArgs)) return finish(await resolveConnection());

    const includeTotalCount = selectionIncludesField(info, 'totalCount');
    const key = `connection:${collectionName}:${stableJson({ ...normalizedArgs, includeTotalCount, projectFlows })}`;

    return finish(await cache.getOrSet(`connection_${collectionName}`, key, resolveConnection));
  };

const createDocumentResolver =
  (cache: TtlCache) =>
  (collectionName: IndexerCollection) =>
  async (_parent: unknown, args: { id: string }, context: Context, info?: GraphQLResolveInfo): Promise<Record<string, unknown> | null> => {
    const statsOnly = await assertPublicStatsRead(context, collectionName, [args.id], info);
    const finish = await publicStatsReadBoundary(context, collectionName, [args.id], info);
    try {
      assertValidDocumentId(args.id);
    } catch {
      throw badUserInput('Document id must be a non-empty bounded printable identifier');
    }
    if (collectionName === 'updatesStreams' && (args.id === 'chainState' || args.id === 'chainIdentity')) {
      const checkpoint = await currentCheckpointView(context);
      return (args.id === 'chainState' ? checkpoint.stateDocument : checkpoint.identityDocument)?.data ?? null;
    }
    const key = `${collectionName}:${args.id}`;

    const read = async () => (await context.repository.get(collectionName, args.id))?.data ?? null;
    return finish(await (statsOnly ? read() : cache.getOrSet(`document_${collectionName}`, key, read)));
  };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const readString = (value: unknown): string | null => {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).trim();
  return text.length ? text : null;
};

const addFilterField = (filter: Record<string, unknown>, field: string, condition: unknown): void => {
  const existing = filter[field];
  if (existing === undefined) {
    filter[field] = condition;
    return;
  }

  delete filter[field];
  const existingAnd = filter.and;
  const andFilters = Array.isArray(existingAnd) ? existingAnd : existingAnd === undefined ? [] : [existingAnd];
  filter.and = [...andFilters, { [field]: existing }, { [field]: condition }];
};

const normalizeAccountActivityFilter = (
  filter: unknown,
  accountField: 'account' | 'accountId'
): Record<string, unknown> | null => {
  if (!isRecord(filter)) return null;

  const normalized: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(filter)) {
    if ((key === 'and' || key === 'or') && Array.isArray(value)) {
      normalized[key] = value.map((entry) => normalizeAccountActivityFilter(entry, accountField) ?? entry);
      continue;
    }

    if (key === 'account_eq' || key === 'accountId_eq' || key === 'account_id_eq') {
      addFilterField(normalized, accountField, { equalTo: value });
      continue;
    }

    if (key === 'account' || key === 'accountId' || key === 'account_id') {
      addFilterField(normalized, accountField, value);
      continue;
    }

    addFilterField(normalized, key, value);
  }

  return normalized;
};

const accountActivityFilterFromArgs = (
  args: AccountActivityConnectionArgs,
  accountField: 'account' | 'accountId'
): Record<string, unknown> => {
  const filters = [
    normalizeAccountActivityFilter(args.where, accountField),
    normalizeAccountActivityFilter(args.filter, accountField),
  ].filter((filter): filter is Record<string, unknown> => Boolean(filter && Object.keys(filter).length));

  if (filters.length === 0) return {};
  if (filters.length === 1) return filters[0]!;
  return { and: filters };
};

const accountPositionFilterFromArgs = (args: AccountActivityConnectionArgs): Record<string, unknown> =>
  accountActivityFilterFromArgs(args, 'account');

const accountTransactionFilterFromArgs = (args: AccountActivityConnectionArgs): Record<string, unknown> =>
  accountActivityFilterFromArgs(args, 'accountId');

const normalizeAccountPositionOrder = (orderBy: unknown): unknown => {
  const normalizeToken = (token: unknown): unknown => {
    if (typeof token !== 'string') return token;
    const normalized = token.toUpperCase();
    if (normalized === 'UPDATED_AT_ASC') return 'TIMESTAMP_ASC';
    if (normalized === 'UPDATED_AT_DESC') return 'TIMESTAMP_DESC';
    return token;
  };

  return Array.isArray(orderBy) ? orderBy.map(normalizeToken) : normalizeToken(orderBy);
};

const queryDocuments = async (
  repository: IndexerRepository,
  collectionName: IndexerCollection,
  args: AccountActivityConnectionArgs,
  filter: Record<string, unknown>,
  orderBy: unknown = ['TIMESTAMP_DESC'],
  options: { includeTotalCount?: boolean; trustedMaxPageSize?: number; maxBytes?: number } = {}
) => {
  const normalizedArgs = normalizeConnectionArgs(args, undefined, options.trustedMaxPageSize ?? MAX_CONNECTION_PAGE_SIZE);
  validateConnectionInputValue(filter, 'filter');
  const queryArgs: RepositoryQueryArgs = {
    first: normalizedArgs.first,
    last: normalizedArgs.last,
    ...repositoryPaginationArgs(normalizedArgs, collectionName, orderBy, filter),
    orderBy,
    filter,
    includeTotalCount: options.includeTotalCount ?? true,
    maxBytes: options.maxBytes ?? DEFAULT_GRAPHQL_QUERY_MAX_BYTES,
  };

  if (repository.query) return repository.query(collectionName, queryArgs);

  const documents = await repository.list(collectionName);
  const filtered = sortDocuments(
    documents.map((document) => ({
      ...document.data,
      id: document.id,
      timestamp: document.timestamp ?? document.data.timestamp,
      blockHeight: document.blockHeight ?? document.data.blockHeight,
      document,
    })).filter((document) => matchesFilter(document, filter)),
    orderBy
  );
  const totalCount = filtered.length;
  const keyset = queryArgs.keyset;
  const remaining = keyset ? filtered.filter((document) => isAfterOrderPosition(document, keyset)) : filtered;
  const { end, pageStart } = paginationWindow(normalizedArgs, remaining.length);
  const items = remaining.slice(pageStart, end).map(({ document }) => document);

  return {
    items,
    itemCursors: items.map((document) => cursorForDocument(collectionName, document, orderBy, filter)),
    totalCount,
    pageStart,
    hasNextPage: end < remaining.length,
    hasPreviousPage: Boolean(keyset) || pageStart > 0,
  };
};

const connectionFromNodes = (
  collectionName: IndexerCollection,
  nodes: Record<string, unknown>[],
  result: Pick<
    RepositoryQueryResult,
    'totalCount' | 'itemCursors' | 'pageStart' | 'hasNextPage' | 'hasPreviousPage'
  >,
  args: ConnectionArgs,
  filter: Record<string, unknown> | null | undefined
) => {
  const fallbackTotalCount =
    result.totalCount ?? (result.pageStart ?? 0) + nodes.length + (result.hasNextPage ? 1 : 0);
  const { pageStart: fallbackPageStart } = paginationWindow(args, fallbackTotalCount);
  const pageStart = result.pageStart ?? fallbackPageStart;
  const edges: Edge[] = nodes.map((node, index) => ({
    cursor:
      result.itemCursors?.[index] ??
      cursorForNode(collectionName, node, args.orderBy, filter),
    node,
  }));

  return {
    edges,
    totalCount: fallbackTotalCount,
    pageInfo: {
      hasNextPage: result.hasNextPage ?? false,
      hasPreviousPage: result.hasPreviousPage ?? Boolean(args.after),
      startCursor: edges[0]?.cursor ?? null,
      endCursor: edges[edges.length - 1]?.cursor ?? null,
    },
  };
};

const firstValue = (records: Array<Record<string, unknown>>, keys: string[]): unknown => {
  for (const record of records) {
    for (const key of keys) {
      if (record[key] !== undefined && record[key] !== null) return record[key];
    }
  }

  return undefined;
};

const normalizeSide = (value: unknown): string | null => {
  const method = readString(value)?.toLowerCase();
  if (!method) return null;
  if (method.includes('flip')) return 'flip';
  if (method.includes('claim')) return 'claim';
  if (method.includes('order')) return 'order';
  if (method.includes('sell')) return 'sell';
  if (method.includes('buy')) return 'buy';
  return method;
};

const timestampIso = (value: unknown): string | null => {
  const timestamp = readNumber(value);
  if (timestamp === null || timestamp <= 0) return readString(value);

  const milliseconds = timestamp > 1_000_000_000_000 ? timestamp : timestamp * 1000;
  return new Date(milliseconds).toISOString();
};

const indexedRuntimeUInt32OrNull = (value: unknown): number | null => {
  if (value === null || value === undefined) return null;
  try {
    return parseRuntimeUInt32(value, 'indexed Polkamarkt marketId');
  } catch {
    throw new GraphQLError('Indexed Polkamarkt market identifier is invalid', {
      extensions: { code: 'INDEXED_UINT32_INVALID' },
    });
  }
};

const indexedRuntimeUInt32ListOrNull = (value: unknown): number[] | null => {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value) || value.length === 0 || value.length > 24) {
    throw new GraphQLError('Indexed Polkamarkt market identifiers are invalid', {
      extensions: { code: 'INDEXED_UINT32_INVALID' },
    });
  }
  const marketIds = value.map(indexedRuntimeUInt32OrNull);
  if (marketIds.some((marketId) => marketId === null)) {
    throw new GraphQLError('Indexed Polkamarkt market identifiers are invalid', {
      extensions: { code: 'INDEXED_UINT32_INVALID' },
    });
  }
  const canonicalMarketIds = marketIds as number[];
  if (new Set(canonicalMarketIds).size !== canonicalMarketIds.length) {
    throw new GraphQLError('Indexed Polkamarkt market identifiers are invalid', {
      extensions: { code: 'INDEXED_UINT32_INVALID' },
    });
  }
  return canonicalMarketIds;
};

const toAccountTradeNode = (
  historyDocument: IndexerDocument | null | undefined,
  account: string | null,
  accountTransaction?: IndexerDocument
): Record<string, unknown> => {
  const source = historyDocument?.data ?? accountTransaction?.data ?? {};
  const payload = isRecord(source.data) ? source.data : {};
  const calls = Array.isArray(source.calls) ? source.calls.filter(isRecord) : [];
  const firstCall = calls[0] ?? {};
  const firstCallData = isRecord(firstCall.data) ? firstCall.data : {};
  const records = [source, payload, firstCall, firstCallData];
  const marketId = indexedRuntimeUInt32OrNull(
    firstValue(records, ['marketId', 'market_id', 'conditionId', 'condition_id'])
  );
  const marketIds = indexedRuntimeUInt32ListOrNull(
    firstValue(records, ['marketIds', 'market_ids'])
  );
  if (marketIds && (marketId === null || marketIds[0] !== marketId)) {
    throw new GraphQLError('Indexed Polkamarkt market identifiers are inconsistent', {
      extensions: { code: 'INDEXED_UINT32_INVALID' },
    });
  }
  const timestamp = firstValue(records, ['timestamp']) ?? historyDocument?.timestamp ?? accountTransaction?.timestamp;
  const blockNumber = readNumber(
    firstValue(records, ['blockNumber', 'block', 'blockHeight']) ??
      historyDocument?.blockHeight ??
      accountTransaction?.blockHeight
  );
  const id =
    readString(accountTransaction?.data.id) ??
    readString(source.id) ??
    readString(accountTransaction?.id) ??
    readString(historyDocument?.id) ??
    `${account ?? 'unknown'}-${String(timestamp ?? 'activity')}`;

  return {
    id,
    account,
    marketId,
    marketIds: marketIds ?? [],
    side: normalizeSide(firstValue(records, ['side', 'action', 'method'])),
    outcome: readString(firstValue(records, ['outcome', 'direction'])),
    fromOutcome: readString(firstValue(records, ['fromOutcome', 'from_outcome', 'outcomeIn', 'outcome_in'])),
    toOutcome: readString(firstValue(records, ['toOutcome', 'to_outcome', 'outcomeOut', 'outcome_out', 'outcome', 'direction'])),
    collateralUsd: firstValue(records, ['collateralUsd', 'collateralUSD', 'collateralAmountUsd', 'amountUsd']),
    collateralAmountUsd: firstValue(records, ['collateralAmountUsd', 'collateralUsd', 'amountUsd']),
    shares: firstValue(records, ['shares', 'sharesAmount', 'shareAmount']),
    sharesAmount: firstValue(records, ['sharesAmount', 'shares', 'shareAmount']),
    sharesIn: firstValue(records, ['sharesIn', 'shares_in', 'sharesAmountIn', 'sharesAmount', 'shares', 'shareAmount']),
    sharesOut: firstValue(records, ['sharesOut', 'shares_out', 'sharesAmountOut']),
    price: firstValue(records, ['price', 'executionPrice', 'avgPrice']),
    executionPrice: firstValue(records, ['executionPrice', 'price', 'avgPrice']),
    feeUsd: firstValue(records, ['feeUsd', 'feeUSD', 'feeAmountUsd']),
    feeAmountUsd: firstValue(records, ['feeAmountUsd', 'feeUsd', 'feeUSD']),
    realizedPnlUsd: firstValue(records, ['realizedPnlUsd', 'realizedPnlUSD', 'pnlUsd']),
    timestamp: timestampIso(timestamp),
    blockNumber,
    blockHash: readString(source.blockHash),
    extrinsicHash:
      readString(source.historyElementId) ??
      readString(historyDocument?.id) ??
      readString(source.id),
    market: marketId === null ? null : { id: String(marketId), marketId },
  };
};

const accountPositionsResolver = async (
  _parent: unknown,
  args: AccountActivityConnectionArgs,
  context: Context,
  info?: GraphQLResolveInfo
) => {
  await assertPublicStatsRead(context, 'accountPositions');
  const finish = await publicStatsReadBoundary(context, 'accountPositions', [], info);
  const normalizedArgs = normalizeGenerationArgs(args, finish.generation, info);
  const filter = accountPositionFilterFromArgs(args);
  const orderBy = normalizeAccountPositionOrder(args.orderBy ?? ['UPDATED_AT_DESC']);
  assertPublicConnectionQuery('accountPositions', orderBy, filter);
  const result = await queryDocuments(
    context.repository,
    collection('accountPositions'),
    normalizedArgs,
    filter,
    orderBy,
    { includeTotalCount: selectionIncludesField(info, 'totalCount'), maxBytes: context.graphqlQueryMaxBytes }
  );

  // The position's timestamp lives on the document, not its projected data.
  const itemCursors = result.itemCursors ?? result.items.map((document) =>
    cursorForDocument('accountPositions', document, orderBy, filter)
  );
  const connection = connectionFromNodes(
    collection('accountPositions'),
    result.items.map((document) => document.data),
    { ...result, itemCursors },
    { ...normalizedArgs, orderBy },
    filter
  );
  return finish(finish.generation ? bindConnectionCursors(connection, finish.generation) : connection);
};

const accountTradesResolver = async (
  _parent: unknown,
  args: AccountActivityConnectionArgs,
  context: Context,
  info?: GraphQLResolveInfo
) => {
  const normalizedArgs = normalizeConnectionArgs(args);
  const orderBy = args.orderBy ?? ['TIMESTAMP_DESC'];
  const activityFilter = accountTransactionFilterFromArgs(args);
  assertPublicConnectionQuery('accountTrades', orderBy, activityFilter);
  // Preserve every caller filter while limiting results to canonical trades.
  const transactionFilter = {
    and: [activityFilter, { module: { equalTo: 'polkamarkt' }, marketId: { greaterThanOrEqualTo: 0 } }],
  };
  const accountTransactionResult = await queryDocuments(
    context.repository,
    collection('accountTransactions'),
    normalizedArgs,
    transactionFilter,
    orderBy,
    { includeTotalCount: selectionIncludesField(info, 'totalCount'), maxBytes: context.graphqlQueryMaxBytes }
  );

  const nodes = accountTransactionResult.items.map((document) =>
    toAccountTradeNode(null, readString(document.data.accountId), document)
  );
  return connectionFromNodes(
    collection('accountTransactions'),
    nodes,
    accountTransactionResult,
    { ...normalizedArgs, orderBy },
    transactionFilter
  );
};

type MutationPayload = {
  id: string;
  mutation_type: RepositoryWatchMutation;
  _entity: Record<string, unknown>;
};

type SubscriptionArgs = {
  id?: string | string[];
  mutation?: RepositoryWatchMutation[];
};

export const MAX_SUBSCRIPTION_IDS = 100;

const getSubscriptionIds = (id: unknown): string[] => {
  const candidates = Array.isArray(id) ? id : id === undefined || id === null ? [] : [id];
  if (candidates.length === 0) {
    throw badUserInput('subscription id must contain between 1 and 100 values');
  }
  if (candidates.length > MAX_SUBSCRIPTION_IDS) {
    throw badUserInput(`subscription id must contain at most ${MAX_SUBSCRIPTION_IDS} values`);
  }
  const ids: string[] = [];
  for (const candidate of candidates) {
    const value = String(candidate);
    try {
      assertValidDocumentId(value);
    } catch {
      throw badUserInput('subscription id values must be non-empty bounded printable identifiers');
    }
    if (!ids.includes(value)) ids.push(value);
  }
  return ids;
};

const getSubscriptionMutations = (mutation: unknown): Set<RepositoryWatchMutation> => {
  const candidates = Array.isArray(mutation) && mutation.length
    ? mutation
    : ['INSERT', 'UPDATE', 'DELETE'];
  const mutations = new Set<RepositoryWatchMutation>();
  for (const candidate of candidates) {
    if (candidate !== 'INSERT' && candidate !== 'UPDATE' && candidate !== 'DELETE') {
      throw badUserInput('subscription mutation contains an unsupported value');
    }
    mutations.add(candidate);
  }
  return mutations;
};

const snakeCase = (value: string): string => value.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

const toMutationEntity = (collectionName: IndexerCollection, data: Record<string, unknown>): Record<string, unknown> => {
  if (collectionName === 'accounts') {
    return Object.fromEntries(Object.entries(data).map(([key, value]) => [snakeCase(key), value]));
  }

  if (collectionName === 'orderBooks') {
    return {
      price: data.price ?? null,
      price_change_day: data.priceChangeDay ?? null,
      volume_day_u_s_d: data.volumeDayUSD ?? null,
      status: data.status ?? null,
      last_deals: data.lastDeals ?? null,
    };
  }

  return data;
};

/** Fixed-size polling state avoids retaining one complete serialized document per subscription id. */
export const subscriptionDocumentFingerprint = (data: Record<string, unknown>): string =>
  createHash('sha256').update(JSON.stringify(data)).digest('base64url');

async function* pollSubscription(
  collectionName: IndexerCollection,
  args: SubscriptionArgs,
  context: Context,
  signal: AbortSignal
): AsyncGenerator<RepositoryWatchEvent, void, unknown> {
  const ids = getSubscriptionIds(args.id);
  const mutations = getSubscriptionMutations(args.mutation);
  const snapshots = new Map<string, string>();
  let firstPoll = true;

  while (!signal.aborted) {
    const seen = new Set<string>();
    const emissions: RepositoryWatchEvent[] = [];

    // A fallback repository may not implement watch(). Read one bounded legal
    // document at a time so 100 large ids cannot coexist before transport
    // admission merely to compute their fixed-size fingerprints.
    for (const id of ids) {
      const document = await context.repository.get(collectionName, id);
      if (!document) continue;
      seen.add(document.id);

      const fingerprint = subscriptionDocumentFingerprint(document.data);
      if (snapshots.get(document.id) === fingerprint) continue;

      // Preserve the initial snapshot emission; only later appearances are inserts.
      const mutationType = firstPoll || snapshots.has(document.id) ? 'UPDATE' : 'INSERT';
      snapshots.set(document.id, fingerprint);
      emissions.push({
        collection: collectionName,
        id: document.id,
        mutationType,
      });
    }
    for (const id of [...snapshots.keys()]) {
      if (seen.has(id)) continue;
      snapshots.delete(id);
      emissions.push({ collection: collectionName, id, mutationType: 'DELETE' });
    }
    firstPoll = false;
    for (const event of emissions) {
      if (mutations.has(event.mutationType)) yield event;
    }

    await new Promise<void>((resolve) => {
      const timer = setTimeout(finish, 5_000);
      const abort = () => finish();
      function finish() {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        resolve();
      }
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
  }
}

async function* watchSubscription(
  collectionName: IndexerCollection,
  args: SubscriptionArgs,
  context: Context,
  signal: AbortSignal
): AsyncGenerator<RepositoryWatchEvent, void, unknown> {
  const ids = getSubscriptionIds(args.id);
  const mutations = getSubscriptionMutations(args.mutation);
  const sourceRepository = context.streamingRepository ?? context.repository;

  if (!sourceRepository.watch) {
    await assertPublicStatsRead(context, collectionName, ids);
    yield* pollSubscription(collectionName, args, { ...context, repository: sourceRepository }, signal);
    return;
  }

  // Register the bounded identity-only source before the asynchronous guard so
  // writes during authorization are not lost. No document or event is exposed
  // before authorization; rejection also drains this owned listener.
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  const iterator = sourceRepository.watch(collectionName, ids, controller.signal)[Symbol.asyncIterator]();
  const first = iterator.next();
  void first.catch(() => undefined);
  try {
    await assertPublicStatsRead(context, collectionName, ids);
    let result = await first;
    while (!result.done && !signal.aborted) {
      const event = result.value;
      if (event.collection !== collectionName || !ids.includes(event.id)) {
        throw new Error('Repository watch emitted an event outside its requested subscription scope');
      }
      if (mutations.has(event.mutationType)) yield event;
      result = await iterator.next();
    }
  } finally {
    controller.abort();
    signal.removeEventListener('abort', abort);
    await iterator.return?.();
  }
}

const cancellableSubscription = (
  create: (signal: AbortSignal) => AsyncGenerator<RepositoryWatchEvent, void, unknown>
): AsyncIterableIterator<RepositoryWatchEvent> => {
  const controller = new AbortController();
  const iterator = create(controller.signal);
  const subscription: AsyncIterableIterator<RepositoryWatchEvent> = {
    next: () => iterator.next(),
    return: async () => {
      controller.abort();
      return iterator.return ? iterator.return(undefined) : { done: true, value: undefined };
    },
    throw: async (error?: unknown) => {
      controller.abort();
      if (iterator.throw) return iterator.throw(error);
      throw error;
    },
    [Symbol.asyncIterator]: () => subscription,
  };
  return subscription;
};

const pollingSubscription = (collectionName: IndexerCollection) => ({
  subscribe: (_parent: unknown, args: SubscriptionArgs, context: Context) =>
    cancellableSubscription(async function* (signal) {
      yield* watchSubscription(collectionName, args, context, signal);
    }),
  // This resolver runs after the transport has admitted and reserved the
  // emission. Only now materialize the full document under the operation's
  // aggregate repository byte budget.
  resolve: async (
    event: RepositoryWatchEvent,
    _args: SubscriptionArgs,
    context: Context,
    info?: GraphQLResolveInfo
  ): Promise<MutationPayload> => {
    // A subscription context may outlive many generations. Refresh only its
    // checkpoint/operation identity; retain the same aggregate-budgeted handle.
    const emissionContext = { ...context };
    await assertPublicStatsRead(emissionContext, collectionName, [event.id]);
    const finish = await publicStatsReadBoundary(emissionContext, collectionName, [event.id], info);
    if (event.mutationType === 'DELETE') {
      return finish({ id: event.id, mutation_type: 'DELETE', _entity: { id: event.id } });
    }
    const document = await emissionContext.repository.get(collectionName, event.id);
    if (!document) {
      return finish({ id: event.id, mutation_type: 'DELETE', _entity: { id: event.id } });
    }
    return finish({
      id: event.id,
      mutation_type: event.mutationType,
      _entity: toMutationEntity(collectionName, document.data),
    });
  },
});

const POLKASWAP_SERVICE_ID = 'pi.soramitsu.io';
const POLKASWAP_PUBLIC_BASE_URL = 'https://pi.soramitsu.io/graphql';
const MAX_HEALTH_AGE_SECONDS = 300;
const MAX_HEALTH_FUTURE_SKEW_SECONDS = 30;

const parsedUpdateStreamData = (document: IndexerDocument | null, expectedId: string): unknown | null => {
  if (
    !document ||
    document.collection !== 'updatesStreams' ||
    document.id !== expectedId ||
    Object.keys(document.data).sort().join(',') !== 'block,data,id' ||
    document.data.id !== expectedId ||
    typeof document.data.data !== 'string'
  ) {
    return null;
  }
  try {
    return JSON.parse(document.data.data);
  } catch {
    return null;
  }
};

const healthResolver = async (_parent: unknown, _args: unknown, context: Context) => {
  const { readiness, identityDocument, stateDocument, latestBlock } = await currentCheckpointView(context);
  const workerStatus = readiness.worker.status;
  const identity = parseStoredSoraChainIdentity(parsedUpdateStreamData(identityDocument, 'chainIdentity'));
  const state = parseStoredSoraChainState(parsedUpdateStreamData(stateDocument, 'chainState'));
  const identityValid =
    identity !== null &&
    identityDocument !== null &&
    identityDocument.data.block === identity.verificationBlock &&
    identityDocument.blockHeight === identity.verificationBlock &&
    identityDocument.timestamp === identity.verificationBlockTimestamp &&
    (identity.migration !== 'legacy-production-anchor-v1' ||
      (identity.verificationBlock === SORA_LEGACY_IDENTITY_ANCHOR.block &&
        identity.verificationBlockHash === SORA_LEGACY_IDENTITY_ANCHOR.hash &&
        identity.verificationBlockTimestamp === SORA_LEGACY_IDENTITY_ANCHOR.timestamp));
  const stateValid =
    state !== null &&
    stateDocument !== null &&
    stateDocument.data.block === state.lastIndexedBlock &&
    stateDocument.blockHeight === state.lastIndexedBlock &&
    Number.isSafeInteger(stateDocument.timestamp) &&
    Number(stateDocument.timestamp) > 0;
  const latestIndexedBlock = stateValid ? state.lastIndexedBlock : null;
  const latestIndexedAt = stateValid ? state.blockTimestamp : null;
  const latestIndexedBlockHash = stateValid ? state.blockHash : null;
  const stateAge =
    latestIndexedAt === null
      ? Number.POSITIVE_INFINITY
      : Math.floor(Date.now() / 1_000) - latestIndexedAt;
  const block = latestBlock?.items[0];
  const blockCheckpointCoherent = state !== null && block !== undefined &&
    block.collection === 'networkSnapshots' && block.id === `block-${state.lastIndexedBlock}` &&
    block.blockHeight === state.lastIndexedBlock && block.timestamp === state.blockTimestamp &&
    block.data.id === block.id && block.data.type === 'BLOCK' && block.data.timestamp === state.blockTimestamp;
  const checkpointCoherent =
    blockCheckpointCoherent &&
    identityValid &&
    stateValid &&
    identity !== null &&
    state !== null &&
    isStoredSoraChainStateCoherent(identity, state);
  const checkpointFresh =
    stateAge >= -MAX_HEALTH_FUTURE_SKEW_SECONDS && stateAge <= MAX_HEALTH_AGE_SECONDS;
  const workerCheckpointCoherent =
    state !== null &&
    workerStatus !== null &&
    workerStatus.latestIndexedBlock === state.lastIndexedBlock;
  // Admission reads storage, which a repository that is not ready may refuse; health is not ok either way.
  const statsOnly = await statsRecoveryAdmission(context.repository).catch((error: unknown) => {
    if (readiness.repositoryReady) throw error;
    return false;
  });
  const statsPipelineReady = readiness.ok && checkpointCoherent && checkpointFresh && workerCheckpointCoherent;

  return {
    ok: !statsOnly && statsPipelineReady,
    statsPipelineReady,
    checkpointCoherent,
    repositoryReady: readiness.repositoryReady,
    service: 'polkaswap-indexer',
    serviceId: POLKASWAP_SERVICE_ID,
    schemaVersion: 1,
    ecosystem: 'sora2',
    chainId: 'sora:mainnet',
    network: 'mainnet',
    publicBaseUrl: POLKASWAP_PUBLIC_BASE_URL,
    readOnly: true,
    genesisHash: identityValid ? SORA_MAINNET_GENESIS_HASH : null,
    latestIndexedBlock,
    latestIndexedBlockHash,
    latestIndexedAt,
    workerAvailable: readiness.worker.available,
    workerReady: readiness.worker.ready,
    workerReadinessReason: readiness.worker.reason,
    workerLifecycle: workerStatus?.lifecycle ?? null,
    workerStartupComplete: workerStatus?.startupComplete ?? null,
    workerLatestFinalizedBlock: workerStatus?.latestFinalizedBlock ?? null,
    workerLatestIndexedBlock: workerStatus?.latestIndexedBlock ?? null,
    workerLag: workerStatus?.lag ?? null,
    workerLastSuccessfulIndexTimestamp: workerStatus?.lastSuccessfulIndexTimestamp ?? null,
    workerLastError: workerStatus?.lastError ?? null,
    workerLastErrorTimestamp: workerStatus?.lastErrorTimestamp ?? null,
  };
};

// A block commits its pending marker before the worker rebuilds current views. Share one
// bounded wait per repository for clients that arrived during that gap. The marker is only
// a wake-up signal. Every reader must still pass its own authorization and generation checks.
const pendingPublications = new WeakMap<IndexerRepository, Promise<void>>();
function waitForPublication(repository: IndexerRepository): Promise<void> {
  const existing = pendingPublications.get(repository);
  if (existing) return existing;
  const pending = (async () => {
    const read = async () => (await repository.get('updatesStreams', STATS_RECONCILIATION_ID))?.data;
    const initial = await read();
    if (initial?.ready !== false) return;
    // The shared writer yields while staging snapshot indexes. One projection can span
    // a full block. Bound the wait in wall time as well as polls, leaving time for
    // a fresh proof and the response within the client's request deadline.
    const deadline = performance.now() + 8_000;
    for (let attempt = 0; attempt < 80; attempt++) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      await new Promise<void>(resolve => setTimeout(resolve, Math.min(remaining, 100)));
      const current = await read();
      if (current?.block !== initial.block || current?.hash !== initial.hash) throw new StatsPublicReadError('STATS_CORE_CHANGED');
      if (current?.ready !== false) return;
    }
  })().finally(() => pendingPublications.delete(repository));
  pendingPublications.set(repository, pending);
  return pending;
}

// Standalone asset and pool reads report pending immediately, including during catch-up.
// Only Polkamarkt operations need their bundled telemetry to wait for the same publication.
function waitsForPolkamarkt(collection: IndexerCollection, info?: GraphQLResolveInfo): boolean {
  if (collection === 'markets' || collection === 'accountPositions') return true;
  if ((collection !== 'assets' && collection !== 'poolXYKs') || info?.operation?.operation !== 'query') return false;
  // GraphQL resolves fragments and directives here. Check real field names, not response aliases.
  const roots = collectFields(info.schema, info.fragments, info.variableValues, info.parentType, info.operation.selectionSet);
  for (const fields of roots.values()) {
    if (fields.some(field => ['market', 'markets', 'accountPositions', 'polkamarktSignals'].includes(field.name.value))) return true;
  }
  return false;
}

/** Evaluate the same real readiness used by health before exposing a current statistics projection. */
const assertPublicStatsRead = (context: Context, collection: IndexerCollection, ids: string[] = [], info?: GraphQLResolveInfo) =>
  publicStatsRead(async () => {
    const check = () => assertStatsPublicRead(context.repository, collection, ids, async () =>
      (await healthResolver(null, null, { ...context })).statsPipelineReady);
    try { return await check(); }
    catch (error) {
      // Only retry the initial admission for Polkamarkt and its telemetry dependencies.
      // Never replay a partially materialized query or relax a missing projection proof.
      if (!(error instanceof StatsPublicReadError) || error.code !== 'STATS_CORE_NOT_READY' ||
          !waitsForPolkamarkt(collection, info)) throw error;
      await waitForPublication(context.repository);
      return check();
    }
  });

/** Expose only typed, fixed public read failures; Yoga continues masking all unexpected/internal errors. */
const publicStatsRead = async <T>(read: () => Promise<T>): Promise<T> => {
  try { return await read(); }
  catch (error) {
    if (error instanceof StatsPublicReadError) throw new GraphQLError(error.message, { extensions: { code: error.code } });
    throw error;
  }
};

const coreOperationGenerations = new WeakMap<Context, WeakMap<object, StatsCoreGeneration>>();

/** One operation cannot combine successful current-core roots from different receipts. */
const bindCoreOperationGeneration = (context: Context, info: GraphQLResolveInfo | undefined, generation: StatsCoreGeneration | undefined) => {
  if (!info || !generation) return;
  let operations = coreOperationGenerations.get(context);
  if (!operations) { operations = new WeakMap(); coreOperationGenerations.set(context, operations); }
  const previous = operations.get(info.operation);
  if (previous && (previous.generation !== generation.generation || previous.block !== generation.block || previous.hash !== generation.hash)) {
    throw new GraphQLError('Stats core generation changed within the operation; retry the complete query', {
      extensions: { code: 'STATS_CORE_CHANGED' },
    });
  }
  operations.set(info.operation, generation);
};

/** Current core reads share an operation anchor and recheck their receipt after materialization. */
const publicStatsReadBoundary = async (context: Context, collection: StatsReadSubject, ids: string[] = [], info?: GraphQLResolveInfo) => {
  const finish = await publicStatsRead(() => statsCoreReadBoundary(context.repository, collection, ids, async () =>
    (await healthResolver(null, null, { ...context })).statsPipelineReady));
  bindCoreOperationGeneration(context, info, finish.generation);
  return Object.assign(<T>(value: T) => publicStatsRead(() => finish(value)), { generation: finish.generation });
};

type GraphqlResolverConfig = Pick<
  AppConfig,
  'graphqlCacheMaxEntries' | 'graphqlCacheMaxBytes' | 'graphqlCacheTtlMs'
> & Partial<Pick<AppConfig, 'graphqlMaxResultBytes' | 'mobileCapabilities' | 'statsRecoveryAdmission'>>;

const DEFAULT_GRAPHQL_CACHE_CONFIG: GraphqlResolverConfig = {
  graphqlCacheMaxEntries: 1_000,
  graphqlCacheMaxBytes: 64 * 1_024 * 1_024,
  graphqlCacheTtlMs: 2_000,
  graphqlMaxResultBytes: DEFAULT_GRAPHQL_QUERY_MAX_BYTES,
  mobileCapabilities: DEFAULT_MOBILE_CAPABILITIES,
};

export function createSchema(config: GraphqlResolverConfig = DEFAULT_GRAPHQL_CACHE_CONFIG): GraphQLSchema {
  const ethereumHistory = loadEthereumBridgeHistory(process.env);
  const activityCoverage = loadActivityCoverage(config.statsRecoveryAdmission, process.env);
  const incomingBridge = loadIncomingBridgeCoverage(config.statsRecoveryAdmission, process.env);
  const archivedCounters = loadArchivedNetworkCounters(config.statsRecoveryAdmission, process.env);
  const earlierAccounts = loadEarlierAccountCoverage(config.statsRecoveryAdmission, process.env);
  const accountCreations = loadAccountCreationPrefix(config.statsRecoveryAdmission, process.env);
  const campaignHistory = loadHistoricalTonswapCampaign(config.statsRecoveryAdmission, process.env);
  const burnHistory = loadPublicBurnHistory(config.statsRecoveryAdmission, process.env);
  const closedHistory = loadClosedVaultHistory(config.statsRecoveryAdmission, process.env);
  const mobileCapabilities: MobileCapabilities = Object.freeze({
    ...(config.mobileCapabilities ?? DEFAULT_MOBILE_CAPABILITIES),
  });
  const cache = new TtlCache({
    maxEntries: config.graphqlCacheMaxEntries,
    maxBytes: config.graphqlCacheMaxBytes,
    ttlMs: config.graphqlCacheTtlMs,
  });
  const connectionResolver = createConnectionResolver(
    cache,
    config.graphqlMaxResultBytes ?? DEFAULT_GRAPHQL_QUERY_MAX_BYTES,
    incomingBridge, earlierAccounts, accountCreations
  );
  const stakerRows = connectionResolver(collection('stakingStakers'));
  const vaultRows = connectionResolver(collection('vaults'));

  /** Serve only an explicitly terminal-status connection from the archive matched by this core receipt. */
  const vaultsResolver = async (parent: unknown, args: ConnectionArgs, context: Context, info: GraphQLResolveInfo) => {
    if (!closedHistory || !closedVaultFilter(args.filter) || !(await statsRecoveryAdmission(context.repository))) {
      return vaultRows(parent, args, context, info);
    }
    const finish = await publicStatsReadBoundary(context, 'closedVaultHistory', [], info);
    const marker = await context.repository.get('updatesStreams', STATS_RECONCILIATION_ID);
    const generation = finish.generation;
    if (!generation || marker?.data.admissionDigest !== closedHistory.admissionDigest || marker.data.generation !== generation.generation ||
        marker.data.closedVaultHistorySha256 !== closedHistory.sha256 || generation.block < closedHistory.throughBlock ||
        (generation.block === closedHistory.throughBlock && generation.hash !== closedHistory.throughHash)) {
      throw new GraphQLError('The finalized closed vault history is unavailable', { extensions: { code: 'STATS_CURRENT_VIEW_UNAVAILABLE' } });
    }
    if (Number(args.offset ?? 0) !== 0 || args.last != null || args.before) throw badUserInput('Stats core pagination requires forward generation-bound cursors');
    const normalized = normalizeConnectionArgs({ ...args, after: unwrapStatsCoreCursor(args.after, generation) }, info);
    assertPublicConnectionQuery('vaults', normalized.orderBy, normalized.filter);
    const owner = normalized.filter?.ownerId as { equalTo?: unknown } | undefined;
    let rowFilter = normalized.filter;
    if (owner?.equalTo !== undefined) {
      const id = vaultOwner(owner.equalTo);
      if (!id) throw badUserInput('Invalid vault owner address');
      rowFilter = { ...rowFilter, ownerId: { ...owner, equalTo: id } };
    }
    const result = buildConnection('vaults', closedHistory.rows, normalized, rowFilter);
    return finish(bindConnectionCursors(result, generation));
  };

  /** The staking overview requests the global count; a list of accounts requires its own complete projection. */
  const stakingStakersResolver = async (parent: unknown, args: ConnectionArgs, context: Context, info: GraphQLResolveInfo) => {
    const countsOnly = selectionIncludesField(info, 'totalCount') && !connectionSelectionNeedsItems(info) &&
      Object.keys(args).every((key) => key === 'orderBy') &&
      (args.orderBy == null || (Array.isArray(args.orderBy) && args.orderBy.every((field) => field === 'ID_ASC' || field === 'ID_DESC')));
    if (!countsOnly || !(await statsRecoveryAdmission(context.repository))) return stakerRows(parent, args, context, info);
    const finish = await publicStatsReadBoundary(context, 'stakingNominatorCount', [], info);
    const marker = await context.repository.get('updatesStreams', STATS_RECONCILIATION_ID);
    const count = marker?.data.nominatorCount;
    if (!finish.generation || marker?.data.generation !== finish.generation.generation || typeof count !== 'number' ||
        !Number.isSafeInteger(count) || count < 0 || count > 0x7fffffff) {
      throw new GraphQLError('The finalized staking nominator count is unavailable', { extensions: { code: 'STATS_CURRENT_VIEW_UNAVAILABLE' } });
    }
    return finish({ totalCount: count });
  };

  /** Reads a frozen finalized TS snapshot; coverage and rows deliberately bypass cache. */
  const tonswapBurnSnapshotResolver = async (
    parent: unknown,
    args: { first?: number | null; after?: string | null; atBlock?: number | null; allowStale?: boolean | null },
    context: Context
  ) => {
    await publicStatsRead(() => assertEntitlementQueriesAvailable(context.repository));
    // Coverage and the chain checkpoint commit atomically, but separate reads can
    // straddle that commit. Retry once; never accept mismatched evidence.
    const readProof = async () => {
      const [health, coverageDocument] = await Promise.all([
        // Campaign coverage has its own bounded proof/retry; do not reuse a
        // previous attempt's frozen checkpoint when independently rechecking it.
        healthResolver(parent, {}, { ...context }),
        context.repository.get('updatesStreams', TONSWAP_COVERAGE_ID),
      ]);
      const coverage = parseTonswapBurnCoverage(coverageDocument);
      const coherent = health.repositoryReady && health.checkpointCoherent && coverage !== null &&
        coverage.indexedThroughBlock === health.latestIndexedBlock &&
        coverage.blockHash === health.latestIndexedBlockHash &&
        coverage.blockTimestamp === health.latestIndexedAt &&
        coverage.blockTimestamp - Math.floor(Date.now() / 1_000) <= 15;
      return { health, coverage, coherent };
    };
    let proof = await readProof();
    if (!proof.coherent) proof = await readProof();
    const { health, coverage } = proof;
    const identity = await context.repository.get('updatesStreams', 'burnRecoveryIdentity-v1');
    const recoveryPolicy = identity ? validateBurnRecoveryPolicy(JSON.parse(String(identity.data.data))) : null;
    const unavailable = () => new GraphQLError('Complete fresh finalized TONSWAP burn coverage is unavailable', {
      extensions: { code: 'TONSWAP_COVERAGE_UNAVAILABLE' },
    });
    if (!proof.coherent || !coverage) throw unavailable();
    if (coverage.indexedThroughBlock > RECOVERY_CHECKPOINT.block && !recoveryPolicy) throw unavailable();
    const fresh = health.ok && health.workerLag !== null && health.workerLag <= 2 &&
      coverage.indexedThroughBlock === health.workerLatestIndexedBlock &&
      Math.floor(Date.now() / 1_000) - coverage.blockTimestamp <= 60;
    // Historical display is opt-in; the default signing preflight still fails closed.
    if (!fresh && args.allowStale !== true) throw unavailable();
    const atBlock = args.atBlock ?? coverage.indexedThroughBlock;
    if (!Number.isSafeInteger(atBlock) || atBlock < TONSWAP_START_BLOCK || atBlock > coverage.indexedThroughBlock ||
      (args.after && args.atBlock === undefined)) throw badUserInput('A valid frozen campaign snapshot block is required');
    // The compact ID index is bounded and stable. Page through it without a
    // scan filter; only finalized TS rows within the frozen horizon are exposed.
    // An empty TS page still advances over unrelated or ineligible Trust burns.
    const page = await connectionResolver('xorBurns')(parent, {
      first: args.first ?? 100, after: args.after, orderBy: ['ID_ASC'],
    }, context);
    return {
      fresh,
      recoveryPolicyHash: recoveryPolicy?.policyHash ?? null,
      postForkAnchorBlock: recoveryPolicy?.postForkAnchor.block ?? null,
      postForkAnchorHash: recoveryPolicy?.postForkAnchor.hash ?? null,
      genesisHash: coverage.genesisHash,
      startBlock: TONSWAP_START_BLOCK,
      indexedThroughBlock: atBlock,
      checkpointBlock: coverage.indexedThroughBlock,
      checkpointTimestamp: coverage.blockTimestamp,
      nodes: page.nodes.filter((row) => row.campaign === 'tonswap' && !isExcludedTonswapBurnAccount(row.address) &&
        Number(row.blockHeight) >= TONSWAP_START_BLOCK && Number(row.blockHeight) <= atBlock),
      pageInfo: page.pageInfo,
    };
  };
  const documentResolver = createDocumentResolver(cache);
  const recoveryPointMeta = async (parent: unknown, args: { id: string }, context: Context) => {
    await publicStatsRead(() => assertEntitlementQueriesAvailable(context.repository));
    const policy = await pointsQueryIdentity(context.repository);
    if (!policy) return documentResolver('accountMeta')(parent, args, context);
    const id = pointAccount(args.id, policy, RECOVERY_CHECKPOINT.block + 1);
    // Bypass legacy cache: policy/projection readiness is checked on each read.
    return id === null ? null : (await context.repository.get('accountMeta', id))?.data ?? null;
  };
  const recoveryPointSystems = async (parent: unknown, args: ConnectionArgs, context: Context, info?: GraphQLResolveInfo) => {
    await publicStatsRead(() => assertEntitlementQueriesAvailable(context.repository));
    const policy = await pointsQueryIdentity(context.repository);
    if (!policy) return connectionResolver('accountPointSystems')(parent, args, context, info);
    const normalized = normalizeConnectionArgs(args, info);
    assertPublicConnectionQuery('accountPointSystems', normalized.orderBy, normalized.filter);
    const filter = normalized.filter ?? {};
    const selector = filter.accountId;
    if (Object.keys(filter).join(',') !== 'accountId' || !isRecord(selector) ||
        Object.keys(selector).join(',') !== 'equalTo' || typeof selector.equalTo !== 'string') {
      throw badUserInput('Recovery point queries require one exact accountId selector');
    }
    const id = pointAccount(selector.equalTo, policy, RECOVERY_CHECKPOINT.block + 1);
    if (id === null) return { nodes: [], edges: [], totalCount: 0,
      pageInfo: { hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null } };
    return connectionResolver('accountPointSystems')(parent, { ...args, filter: { accountId: { equalTo: id } } }, context, info);
  };

  const cachedExploreStatsResolver = (
    parent: unknown,
    args: unknown,
    context: Context
  ): Promise<Awaited<ReturnType<typeof exploreStatsResolver>>> =>
    cache.getOrSet('exploreStats', 'exploreStats', () => exploreStatsResolver(parent, args, context));
  const cachedPolkamarktSignalsResolver = (
    parent: unknown,
    args: unknown,
    context: Context
  ): Promise<Awaited<ReturnType<typeof polkamarktSignalsResolver>>> =>
    cache.getOrSet('polkamarktSignals', 'polkamarktSignals', () => polkamarktSignalsResolver(parent, args, context));
  const cachedNetworkAccountActivityResolver = async (
    parent: unknown, args: NetworkAccountActivityArgs, context: Context, info?: GraphQLResolveInfo
  ) => {
    const range = normalizeNetworkAccountActivityRange(args);
    if (!range || range.to - range.from > NETWORK_ACCOUNT_ACTIVITY_MAX_RANGE_SECONDS) {
      return networkAccountActivityResolver(parent, args, context);
    }
    const admission = await statsRecoveryAdmission(context.repository);
    if (!admission) {
      if (config.statsRecoveryAdmission) throw new Error('Configured account activity admission is missing');
      return cache.getOrSet('networkAccountActivity', networkAccountActivityCacheKey(args), () =>
        networkAccountActivityResolver(parent, args, context));
    }
    const state = activityCheckpoint(await context.repository.get('updatesStreams', STATS_CURSOR_ID), admission);
    const through = Math.min(range.to, state.blockTimestamp);
    const freshEnough = range.to - through <= (context.workerReadinessThresholds?.maxStalenessSeconds ?? 0);
    const proven = range.to <= Math.floor(Date.now() / 1_000) && freshEnough &&
      coveredActivityRange(activityCoverage, admission, state, range.from, through);
    const sample = { id: `network-account-activity-${range.from}-${range.to}`, ...range, indexedThroughTimestamp: state.blockTimestamp };
    if (!proven && !selectionIncludesField(info, 'observedActiveAccounts')) return { ...sample, activeAccounts: null };
    // Cap both the time and height. A later block may reuse the final whole-second timestamp during pagination.
    const observed = through < range.from ? 0 : (await cache.getOrSet('networkAccountActivity',
      `observed:${state.blockHash}:${range.from}:${through}`, () =>
        networkAccountActivityResolver(parent, { from: range.from, to: through }, context, state.lastIndexedBlock))).activeAccounts;
    return { ...sample, ...(proven ? { to: through } : {}), activeAccounts: proven ? observed : null, observedActiveAccounts: observed };
  };

  return makeExecutableSchema({
    typeDefs,
    resolvers: {
      JSON: JSONScalar,
      Cursor: CursorScalar,
      OrderBy: OrderByScalar,
      UInt32: UInt32Scalar,
      ...FilterScalars,
      NetworkAccountActivity: { observedActiveAccounts: (parent: { activeAccounts: number | null; observedActiveAccounts?: number }) =>
        parent.observedActiveAccounts ?? parent.activeAccounts },
      Query: {
        _health: healthResolver,
        verifiedNetworkCounterDays: async (parent: unknown, args: { start: number; end: number }, context: Context) => {
          if (!archivedCounters) return [];
          if (args.start < 0 || args.end <= args.start || args.end - args.start > 366 * 86_400) throw badUserInput('Invalid archived network counter range');
          const admission = await statsRecoveryAdmission(context.repository);
          if (!admission || statsEvidenceDigest(admission) !== archivedCounters.admissionDigest) return [];
          const health = await healthResolver(parent, args, context);
          if (!health.statsPipelineReady || health.workerLag === null || health.workerLag > 2 || health.latestIndexedAt === null ||
              Math.abs(Math.floor(Date.now() / 1_000) - health.latestIndexedAt) > 60) return [];
          const cursor = activityCheckpoint(await context.repository.get('updatesStreams', STATS_CURSOR_ID), admission);
          if (cursor.lastIndexedBlock !== health.latestIndexedBlock || cursor.blockHash !== health.latestIndexedBlockHash || cursor.blockTimestamp !== health.latestIndexedAt) return [];
          return archivedNetworkCounterSlices(archivedCounters, args.start, args.end);
        },
        publicTonswapCampaignActivity: async (_parent: unknown, _args: unknown, context: Context) => {
          if (!campaignHistory) return null;
          const admission = await statsRecoveryAdmission(context.repository);
          if (!admission) return null;
          const cursor = await context.repository.get('updatesStreams', STATS_CURSOR_ID);
          return readHistoricalTonswapActivity(campaignHistory, cursor, admission);
        },
        publicBurnActivity: async (parent: unknown, args: unknown, context: Context) => {
          const health = await healthResolver(parent, args, context);
          if (!health.statsPipelineReady || health.workerLag === null || health.workerLag > 2 ||
              health.latestIndexedAt === null || Math.floor(Date.now() / 1000) - health.latestIndexedAt > 60) return null;
          const admission = await statsRecoveryAdmission(context.repository);
          if (!admission) return null;
          const cursor = await context.repository.get('updatesStreams', STATS_CURSOR_ID);
          if (!cursor || cursor.data.admissionDigest !== statsEvidenceDigest(admission) ||
              cursor.data.hash !== health.latestIndexedBlockHash || cursor.blockHeight !== health.latestIndexedBlock ||
              cursor.data.blockTimestamp !== health.latestIndexedAt) return null;
          return readPublishedBurnActivity(cursor, burnHistory);
        },
        indexerCapabilities: async (parent: unknown, args: unknown, context: Context, info: GraphQLResolveInfo) => {
          const result = await indexerCapabilities(context.repository, (await healthResolver(parent, args, context)).statsPipelineReady);
          if (result.mode !== 'canonical-stats-history' || !result.coreViewsReady) return result;
          const finish = await publicStatsReadBoundary(context, 'assets', [], info);
          if (finish.generation?.block !== result.indexedBlock || finish.generation.hash !== result.indexedBlockHash) {
            throw new GraphQLError('Stats core capability changed within the operation; retry the complete query', {
              extensions: { code: 'STATS_CORE_CHANGED' },
            });
          }
          return finish(result);
        },
        mobileConfig: () => mobileConfigResolver(mobileCapabilities),
        account: documentResolver(collection('accounts')),
        assets: connectionResolver(collection('assets')),
        assetSnapshots: connectionResolver(collection('assetSnapshots')),
        assetHourlyCoverage: (_parent: unknown, args: Parameters<typeof assetHourlyCoverage>[1], context: Context) =>
          assetHourlyCoverage(context.repository, args),
        accountLiquiditySnapshots: connectionResolver(collection('accountLiquiditySnapshots')),
        market: documentResolver(collection('markets')),
        markets: connectionResolver(collection('markets')),
        marketSnapshots: connectionResolver(collection('marketSnapshots')),
        networkSnapshots: connectionResolver(collection('networkSnapshots')),
        poolXYKs: connectionResolver(collection('poolXYKs')),
        poolSnapshots: connectionResolver(collection('poolSnapshots')),
        orderBook: documentResolver(collection('orderBooks')),
        orderBooks: connectionResolver(collection('orderBooks')),
        orderBookOrders: connectionResolver(collection('orderBookOrders')),
        orderBookSnapshots: connectionResolver(collection('orderBookSnapshots')),
        historyElements: connectionResolver(collection('historyElements')),
        xorBurns: connectionResolver(collection('xorBurns')),
        tonswapBurnSnapshot: tonswapBurnSnapshotResolver,
        referrerRewards: connectionResolver(collection('referrerRewards')),
        stakingStakers: stakingStakersResolver,
        stakingValidators: connectionResolver(collection('stakingValidators')),
        vaults: vaultsResolver,
        vaultEvents: connectionResolver(collection('vaultEvents')),
        updatesStream: documentResolver(collection('updatesStreams')),
        soratopiaPointOwnership: async (_parent: unknown, args: { id: string }, context: Context) => {
          await publicStatsRead(() => assertEntitlementQueriesAvailable(context.repository));
          return pointOwnership(context.repository, args.id);
        },
        accountMeta: recoveryPointMeta,
        accountPointSystems: recoveryPointSystems,
        accountPositions: accountPositionsResolver,
        accountTrades: accountTradesResolver,
        exploreStats: async (parent: unknown, args: unknown, context: Context, info: GraphQLResolveInfo) => {
          const statsOnly = await assertPublicStatsRead(context, 'assets', [], info);
          const finish = await publicStatsReadBoundary(context, 'assets', [], info);
          return finish(await (statsOnly ? exploreStatsResolver(parent, args, context) : cachedExploreStatsResolver(parent, args, context)));
        },
        polkamarktSignals: async (parent: unknown, args: unknown, context: Context, info: GraphQLResolveInfo) => {
          const statsOnly = await assertPublicStatsRead(context, 'markets');
          const finish = await publicStatsReadBoundary(context, 'markets', [], info);
          return finish(await (statsOnly
            ? polkamarktSignalsResolver(parent, args, context, finish.generation)
            : cachedPolkamarktSignalsResolver(parent, args, context)));
        },
        networkAccountActivity: cachedNetworkAccountActivityResolver,
      },
      AccountMeta: { recoveryPolicyHash: (parent: Record<string, unknown>) => parent.pointRecoveryPolicyHash ?? null },
      NetworkSnapshot: {
        accounts: async (parent: Record<string, unknown>, _args: unknown, context: Context) =>
          hasProvenAccountZero(parent) ? 0 : await statsRecoveryAdmission(context.repository) ? null : parent.accounts,
        accountCreations: (parent: Record<string, unknown>) => provenAccountCreations(parent),
      },
      AccountPointSystem: { recoveryPolicyHash: (parent: Record<string, unknown>) => parent.pointRecoveryPolicyHash ?? null },
      HistoryElement: {
        data: (parent: Record<string, unknown>) => ethereumBridgeHistoryData(parent, ethereumHistory),
        id: (parent: Record<string, unknown>) => parent.historyWireHashV1 ?? parent.id,
        legacyId: (parent: Record<string, unknown>) => parent.historyWireHashV1 ? parent.id : null,
        txHash: (parent: Record<string, unknown>) => parent.historyWireHashV1 ?? null,
        calls: (parent: Record<string, unknown>) => ({
          nodes: Array.isArray(parent.calls) ? parent.calls : [],
        }),
        networkFee: canonicalDecimalField('networkFee'),
      },
      Asset: {
        ...canonicalDecimalFields(['priceUSD', 'supply', 'liquidity', 'liquidityBooks']),
        ...canonicalDecimalFields(['volumeDayUSD', 'volumeWeekUSD']),
      },
      PoolXYK: {
        ...canonicalDecimalFields([
          'baseAssetReserves',
          'targetAssetReserves',
          'chameleonAssetReserves',
          'priceUSD',
          'strategicBonusApy',
          'poolTokenSupply',
          'poolTokenPriceUSD',
          'liquidityUSD',
        ]),
      },
      ReferrerReward: {
        amount: canonicalDecimalField('amount'),
      },
      XorBurn: {
        amount: canonicalDecimalField('amount'),
      },
      AccountPosition: {
        ...canonicalDecimalFields([
          'shares',
          'yesShares',
          'noShares',
          'netCollateralPaid',
          'costBasisUsd',
          'yesCostBasisUsd',
          'noCostBasisUsd',
          'marketValueUsd',
          'claimablePayoutUsd',
        ]),
        ...canonicalSignedDecimalFields(['realizedPnlUsd', 'unrealizedPnlUsd']),
      },
      AccountTrade: {
        ...canonicalDecimalFields([
          'collateralUsd',
          'collateralAmountUsd',
          'shares',
          'sharesAmount',
          'sharesIn',
          'sharesOut',
          'price',
          'executionPrice',
          'feeUsd',
          'feeAmountUsd',
        ]),
        ...canonicalSignedDecimalFields(['realizedPnlUsd']),
      },
      Market: {
        ...canonicalDecimalFields([
          'creatorFees',
          'liquidityUSD',
          'volumeUSD',
          'virtualDepth',
          'dpmCollateral',
          'realYesShares',
          'realNoShares',
          'collateral',
          'yesShares',
          'noShares',
        ]),
        probability: boundedCanonicalDecimalField('probability', '100'),
        priceYes: boundedCanonicalDecimalField('priceYes', '1'),
        priceNo: boundedCanonicalDecimalField('priceNo', '1'),
      },
      MarketSnapshot: {
        ...canonicalDecimalFields([
          'virtualDepth',
          'dpmCollateral',
          'realYesShares',
          'realNoShares',
          'collateral',
          'yesShares',
          'noShares',
          'liquidityUSD',
          'volumeUSD',
        ]),
        probability: boundedCanonicalDecimalField('probability', '100'),
        priceYes: boundedCanonicalDecimalField('priceYes', '1'),
        priceNo: boundedCanonicalDecimalField('priceNo', '1'),
      },
      PolkamarktSignals: {
        totalVolumeUsd: canonicalDecimalField('totalVolumeUsd'),
        liquidityUsd: canonicalDecimalField('liquidityUsd'),
      },
      PolkamarktSignalPoint: {
        value: canonicalDecimalField('value'),
      },
      PolkamarktSignalAnswerBreakdown: {
        volumeUsd: canonicalDecimalField('volumeUsd'),
      },
      Subscription: {
        updatesStreams: pollingSubscription(collection('updatesStreams')),
        accounts: pollingSubscription(collection('accounts')),
        orderBooks: pollingSubscription(collection('orderBooks')),
      },
    },
  });
}
