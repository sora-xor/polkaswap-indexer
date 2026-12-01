import { isAbsolute, resolve } from 'node:path';
import { loadKasumiTransfer, type KasumiTransferReceipt } from './kasumi-admission.js';
import { isIP } from 'node:net';
import { loadBurnRecoveryPolicy, type BurnRecoveryPolicy } from './burn-recovery.js';
import { loadRecoveryRuntimeUpgrades, type RecoveryRuntimeUpgrades } from './recovery-runtime-upgrades.js';
import { loadStatsRecoveryAdmission, type StatsRecoveryAdmission } from './stats-recovery.js';

import { findUnsafePostgresProcessEnvironmentOverride } from './postgres-session.js';

export type MobileCapabilities = {
  nexusAvailable: boolean;
  nexusSendsAvailable: boolean;
  polkamarktVisible: boolean;
  polkamarktMutationsAvailable: boolean;
  tairaDefaultVisible: boolean;
};

export type AppConfig = {
  /** Pinned public recovery policy; never inferred from genesis alone. */
  burnRecoveryPolicy?: BurnRecoveryPolicy | null;
  /**
   * Separately pinned, reviewed runtime upgrades after the policy's open-ended final
   * execution witness. Used only to select decoding metadata; never changes the policy.
   */
  recoveryRuntimeUpgrades?: RecoveryRuntimeUpgrades | null;
  /** Separate, pre-admitted prefix derivative; never enables full recovery or entitlements. */
  statsRecoveryAdmission?: StatsRecoveryAdmission | null;
  host: string;
  port: number;
  graphqlPath: string;
  httpListenBacklog: number;
  httpShutdownTimeoutMs: number;
  httpKeepAliveTimeoutMs: number;
  httpHeadersTimeoutMs: number;
  httpRequestTimeoutMs: number;
  httpMaxConnections: number;
  httpMaxHeaderBytes: number;
  httpMaxRequestsPerSocket: number;
  rateLimitWindowMs: number;
  rateLimitMax: number;
  rateLimitMaxKeys: number;
  rateLimitGlobalWindowMs: number;
  rateLimitGlobalMax: number;
  graphqlHttpMaxBodyBytes: number;
  graphqlHttpMaxInFlight: number;
  graphqlMaxDepth: number;
  graphqlMaxDocumentNodes: number;
  graphqlMaxFields: number;
  graphqlMaxAliases: number;
  graphqlMaxFragmentSpreads: number;
  graphqlMaxOperationCost: number;
  graphqlAllowIntrospection: boolean;
  graphqlWsMaxPayloadBytes: number;
  graphqlWsConnectionInitTimeoutMs: number;
  graphqlWsMaxConnections: number;
  graphqlWsMaxConnectionsPerClient: number;
  graphqlWsMaxOperations: number;
  graphqlWsMaxOperationsPerConnection: number;
  graphqlWsMaxPendingMessagesPerConnection: number;
  graphqlCacheMaxEntries: number;
  graphqlCacheMaxBytes: number;
  graphqlCacheTtlMs: number;
  graphqlMaxResultBytes: number;
  graphqlExecutionMemoryMaxBytes: number;
  storageEngine: 'postgres' | 'kasumi';
  kasumiPath?: string;
  /** Absolute path of the Kasumi Node addon (`kasumi-live-node`). */
  kasumiNativeModule?: string;
  /** Explicit opt-in for a writable open to create an empty database at a missing `kasumiPath`. */
  kasumiCreateIfMissing?: boolean;
  /**
   * The combined service writer's durability; present only when `KASUMI_DURABILITY=interval` was set explicitly.
   * Absent (the default, `commit`): each commit returns once its WAL frame is durable. `interval`: a commit returns
   * once written, and Kasumi aims to start a device synchronization `kasumiSyncIntervalMs` (default 1000) after the
   * oldest commit that is not yet durable, one at a time: a scheduling target, not a bound. A power loss or a failed
   * write-back can lose every acknowledged commit above the last synchronized sequence until a covering
   * synchronization completes.
   * Only the combined service applies it: offline commands, the migration and read-only handles keep per-commit
   * durability whatever the environment says.
   */
  kasumiDurability?: 'interval';
  kasumiSyncIntervalMs?: number;
  /**
   * Present only when `KASUMI_WAL_RECOVERY=valid-prefix` was set explicitly: the combined service writer discards the
   * WAL suffix that starts at the first invalid frame, as a power loss can leave it, instead of refusing to open. The
   * suffix can include acknowledged commits. It is never implied by `kasumiDurability`.
   */
  kasumiWalRecovery?: 'valid-prefix';
  /** Kasumi's point-read cache budget in bytes for every handle this configuration opens; absent means none. */
  kasumiReadCacheBytes?: number;
  kasumiTransfer?: KasumiTransferReceipt;
  databaseUrl: string;
  skipPostgresMigration: boolean;
  hourlyRepairFile?: string;
  hourlyRepairSha256?: string;
  postgresPoolMax: number;
  postgresListenPoolMax: number;
  postgresConnectionTimeoutMs: number;
  postgresQueryTimeoutMs: number;
  postgresStatementTimeoutMs: number;
  postgresMigrationQueryTimeoutMs: number;
  postgresMigrationStatementTimeoutMs: number;
  postgresWatchQueueMax: number;
  postgresWatchReconnectMinDelayMs: number;
  postgresWatchReconnectMaxDelayMs: number;
  /** Fresh format-3 databases only; existing format-2 databases are never converted. */
  kasumiDocumentCompression?: 'none' | 'brotli';
  kasumiDocumentCacheMax: number;
  kasumiDocumentCacheMaxBytes: number;
  kasumiWatchQueueMax: number;
  kasumiQueryMaxScannedRows: number;
  soraWsEndpoint: string;
  /** Compatibility alias used by the verified archive path. */
  soraArchiveWsEndpoint?: string | null;
  chainStartBlock: number;
  chainBatchSize: number;
  stateRefreshIntervalBlocks: number;
  snapshotIntervalBlocks: number;
  /** readConfig supplies this; programmatic worker configurations default to all. */
  snapshotRetentionMode?: 'all' | 'rolling';
  fullReconciliationIntervalBlocks: number;
  chainShutdownTimeoutMs: number;
  chainRpcTimeoutMs: number;
  chainRpcMaxInFlight: number;
  /** Entries per pinned storage page; readConfig supplies 256, with the archive RPC limit of 1,000. */
  derivedStorageEntriesPageSize?: number;
  /** Hard ceiling for one pinned projection's retained RPC storage entries. */
  derivedStorageLoadMaxBytes: number;
  derivedStorageCacheMaxBytes: number;
  analyticsInputCacheMaxBytes: number;
  backfillPrefetchConcurrency: number;
  finalizedCatchupPrefetchConcurrency: number;
  /**
   * Stats mode only: a finalized backlog of more than this many blocks is drained with the
   * startup backfill semantics, then one complete refresh. 0 disables it. readConfig
   * supplies 64; programmatic worker configurations default to disabled.
   */
  statsBacklogThresholdBlocks?: number;
  priceStreamRefreshIntervalBlocks: number;
  legacySoraBlockTypes: boolean;
  archiveSoraWsEndpoint: string;
  workerReadinessMaxLagBlocks: number;
  workerReadinessMaxStalenessSeconds: number;
  workerMetricsHost: string;
  workerMetricsPort: number;
  workerMetricsMaxInFlight: number;
  /** Public mobile capability projection. Production readConfig always supplies it. */
  mobileCapabilities?: MobileCapabilities;
};

export type RuntimeSecurityConfig = {
  httpMaxBodyBytes: number;
  httpMaxHeaderBytes: number;
  httpListenBacklog: number;
  httpShutdownTimeoutMs: number;
  httpKeepAliveTimeoutMs: number;
  httpHeadersTimeoutMs: number;
  httpRequestTimeoutMs: number;
  httpMaxConnections: number;
  httpMaxRequestsPerSocket: number;
  rateLimitWindowMs: number;
  rateLimitMax: number;
  rateLimitMaxKeys: number;
  rateLimitGlobalWindowMs: number;
  rateLimitGlobalMax: number;
  graphqlMaxDepth: number;
  graphqlMaxFields: number;
  graphqlMaxAliases: number;
  graphqlAllowIntrospection: boolean;
  graphqlWsMaxPayloadBytes: number;
  graphqlWsMaxConnections: number;
  graphqlWsMaxConnectionsPerClient: number;
  graphqlWsMaxOperationsPerConnection: number;
  graphqlWsConnectionInitTimeoutMs: number;
};

const DEFAULT_DATABASE_URL = 'postgres://polkaswap:polkaswap@127.0.0.1:5432/polkaswap_indexer';
const NODE_ENVIRONMENTS = new Set(['development', 'test', 'production']);

const invalid = (name: string, reason: string): never => {
  throw new Error(`Invalid ${name}: ${reason}`);
};

const readNodeEnvironment = (): string => {
  const value = process.env.NODE_ENV ?? 'development';
  if (!NODE_ENVIRONMENTS.has(value)) {
    return invalid('NODE_ENV', 'NODE_ENV must be development, test, or production');
  }
  return value;
};

const readString = (name: string, fallback: string): string => {
  const value = process.env[name];
  if (value === undefined) return fallback;
  if (value.trim() === '' || /[\u0000-\u001f\u007f]/.test(value)) {
    return invalid(name, `${name} must be a non-empty single-line value; must not be empty`);
  }
  return value;
};

const readOptionalString = (name: string): string | undefined => {
  if (process.env[name] === undefined) return undefined;
  return readString(name, '').trim();
};

const readInteger = (
  name: string,
  fallback: number,
  { minimum, maximum }: { minimum: number; maximum?: number }
): number => {
  const configured = process.env[name];
  if (configured === undefined) return fallback;
  const value = configured.trim();
  const parsed = Number(value);

  if (!/^(0|[1-9][0-9]*)$/.test(value)) {
    if (/^-[0-9]+$/.test(value) && Number.isSafeInteger(parsed) && parsed < minimum) {
      return invalid(name, `${name} must be an integer; must be at least ${minimum}`);
    }
    return invalid(name, `${name} must be an integer`);
  }
  if (!Number.isSafeInteger(parsed)) {
    return invalid(name, `${name} must be an integer and a safe integer`);
  }
  if (parsed < minimum) {
    return invalid(name, `${name} must be an integer; must be at least ${minimum}`);
  }
  if (maximum !== undefined && parsed > maximum) {
    return invalid(name, `${name} must be an integer; must be at most ${maximum}`);
  }
  return parsed;
};

const readNumber = (name: string, fallback: number, minimum: number): number => {
  const value = process.env[name];
  if (value === undefined) return fallback;
  if (value.trim() === '') return invalid(name, `${name} must not be empty`);

  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return invalid(name, `${name} must be a finite number`);
  if (parsed < minimum) return invalid(name, `${name} must be at least ${minimum}`);
  return parsed;
};

const readBoolean = (name: string, fallback = false): boolean => {
  const value = process.env[name];
  if (value === undefined) return fallback;

  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return invalid(name, `${name} must be one of true, false, 1, 0, yes, no, on, or off`);
};

/**
 * Repository settings were named ROCKSDB_* before Kasumi became the only embedded engine. Deployed units may
 * still set them, so each old name remains an alias of its KASUMI_* name; setting both to different values fails.
 */
const withLegacyName = (name: string, legacy: string): string => {
  const current = process.env[name], old = process.env[legacy];
  if (current === undefined) return old === undefined ? name : legacy;
  if (old !== undefined && old.trim().toLowerCase() !== current.trim().toLowerCase()) {
    return invalid(name, `${name} conflicts with its deprecated alias ${legacy}`);
  }
  return name;
};

const readEnum = <T extends string>(name: string, fallback: T, values: readonly T[]): T => {
  const value = process.env[name];
  if (value === undefined) return fallback;

  const normalized = value.trim().toLowerCase() as T;
  if (values.includes(normalized)) return normalized;
  return invalid(name, `${name} must be one of ${values.join(', ')}`);
};

const validateUrl = (
  name: string,
  value: string,
  protocols: readonly string[],
  { secureRpc = false }: { secureRpc?: boolean } = {}
): string => {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return invalid(name, `${name} must be a valid URL and an absolute URL`);
  }
  if (!protocols.includes(parsed.protocol) || !parsed.hostname) {
    return invalid(name, `${name} uses an unsupported URL scheme; must use ${protocols.join(' or ')}`);
  }
  if (parsed.hash) return invalid(name, `${name} must not contain a URL fragment`);
  if (secureRpc && (parsed.username || parsed.password || parsed.search)) {
    return invalid(name, `${name} must not contain URL credentials or a query string`);
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const localhost = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
  if (secureRpc && !localhost && parsed.protocol !== 'wss:') {
    return invalid(name, `${name} must use TLS outside localhost`);
  }
  return value;
};

const validateProductionDatabaseUrl = (value: string, nodeEnvironment: string): string => {
  if (nodeEnvironment !== 'production') return value;
  const url = new URL(value);
  const entries = [...url.searchParams.entries()];
  const keys = entries.map(([key]) => key);
  if (
    new Set(keys).size !== keys.length ||
    keys.some((key) => key !== key.toLowerCase()) ||
    keys.some((key) => key !== 'sslmode' && key !== 'sslnegotiation')
  ) {
    return invalid(
      'DATABASE_URL',
      'may use only one lowercase sslmode and optional sslnegotiation parameter in production'
    );
  }
  if (url.searchParams.get('sslmode') !== 'verify-full') {
    return invalid('DATABASE_URL', 'must use sslmode=verify-full in production');
  }
  const sslNegotiation = url.searchParams.get('sslnegotiation');
  if (
    sslNegotiation !== null &&
    sslNegotiation !== 'direct' &&
    sslNegotiation !== 'postgres'
  ) {
    return invalid(
      'DATABASE_URL',
      'sslnegotiation must be direct or postgres in production'
    );
  }
  return value;
};

const validateSoraWsUrl = (name: string, value: string): string => {
  if (value !== value.trim() || /[\u0000-\u001f\u007f]/.test(value)) {
    return invalid(name, 'must be a non-empty single-line value without surrounding whitespace');
  }
  validateUrl(name, value, ['ws:', 'wss:']);
  const parsed = new URL(value);
  if (parsed.username || parsed.password) {
    return invalid(name, 'must not contain URL credentials');
  }
  if (parsed.search) {
    return invalid(name, 'must not contain URL credentials or a query string');
  }
  if (parsed.hash) {
    return invalid(name, 'must not contain a URL fragment');
  }
  const hostname = parsed.hostname.toLowerCase();
  if (hostname.endsWith('.')) {
    return invalid(name, 'hostname must not have a trailing dot');
  }
  const localhost = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
  if (!localhost && parsed.protocol !== 'wss:') {
    return invalid(name, 'must use TLS outside localhost');
  }
  return value;
};

/**
 * Production workers must not silently inherit development chain inputs.
 * The values themselves are parsed and validated by readConfig().
 */
export function assertExplicitProductionWorkerChainInputs(): void {
  if (process.env.NODE_ENV !== 'production') return;
  if (process.env.SORA_WS_ENDPOINT === undefined) {
    invalid('SORA_WS_ENDPOINT', 'is required for the production worker');
  }
  if (process.env.CHAIN_START_BLOCK === undefined) {
    invalid('CHAIN_START_BLOCK', 'is required for the production worker');
  }
}

const validateGraphqlPath = (value: string): string => {
  if (!value.startsWith('/')) {
    return invalid('GRAPHQL_PATH', 'GRAPHQL_PATH must be an absolute URL path and start with /');
  }
  if (value.startsWith('//')) {
    return invalid('GRAPHQL_PATH', 'GRAPHQL_PATH must be an absolute URL path, not a protocol-relative path');
  }
  if (value === '/metrics') {
    return invalid('GRAPHQL_PATH', 'GRAPHQL_PATH must be an absolute URL path and must not use the reserved /metrics route');
  }
  if (value.includes('?') || value.includes('#') || /\s/.test(value)) {
    return invalid(
      'GRAPHQL_PATH',
      'GRAPHQL_PATH must be an absolute URL path without whitespace, query, or fragment'
    );
  }
  if (new URL(value, 'http://localhost').pathname !== value) {
    return invalid(
      'GRAPHQL_PATH',
      'GRAPHQL_PATH must be an absolute URL path and a canonical URL path without backslashes or dot segments'
    );
  }
  return value;
};

const validateNetworkHost = (name: string, value: string): string => {
  if (/\s/.test(value)) {
    return invalid(name, `${name} must be a hostname or IP address without whitespace`);
  }
  if (isIP(value)) return value;
  if (value.length > 253) {
    return invalid(name, `${name} must be a valid IP address or hostname`);
  }
  const labels = value.split('.');
  if (
    labels.some(
      (label) =>
        !label ||
        label.length > 63 ||
        !/^[A-Za-z0-9-]+$/.test(label) ||
        label.startsWith('-') ||
        label.endsWith('-')
    )
  ) {
    return invalid(name, `${name} must be a valid IP address or hostname`);
  }
  return value;
};

const readDatabaseUrl = (nodeEnvironment: string, storageEngine: AppConfig['storageEngine']): string => {
  const configured = readOptionalString('DATABASE_URL');
  if (!configured && nodeEnvironment === 'production' && storageEngine === 'postgres') {
    return invalid('DATABASE_URL', 'DATABASE_URL is required when NODE_ENV=production');
  }
  const value = configured ?? DEFAULT_DATABASE_URL;
  const validated = validateUrl('DATABASE_URL', value, ['postgres:', 'postgresql:']);
  if (new URL(validated).pathname.length <= 1) {
    return invalid('DATABASE_URL', 'DATABASE_URL must include a database name');
  }
  return storageEngine === 'postgres'
    ? validateProductionDatabaseUrl(validated, nodeEnvironment)
    : validated;
};

/**
 * The PostgreSQL source of a migration, verification or capture cleanup. Those commands run with the Kasumi
 * destination engine selected, so the source receives the production PostgreSQL policy here independently.
 */
export function readPostgresSourceDatabaseUrl(): string {
  const nodeEnvironment = readNodeEnvironment();
  if (nodeEnvironment === 'production') {
    const override = findUnsafePostgresProcessEnvironmentOverride(process.env);
    if (override !== null) invalid(override, 'must not override production PostgreSQL connection or TLS policy');
  }
  return readDatabaseUrl(nodeEnvironment, 'postgres');
}

export function readSoraArchiveWsEndpoint(requireConfigured = false): string | null {
  const configured = process.env.SORA_ARCHIVE_WS_ENDPOINT;
  if (configured === undefined || configured === '') {
    if (requireConfigured) {
      return invalid('SORA_ARCHIVE_WS_ENDPOINT', 'is required for the production worker');
    }
    return null;
  }
  return validateSoraWsUrl('SORA_ARCHIVE_WS_ENDPOINT', configured);
}

/** Reads and strictly validates all long-lived runtime configuration. */
export function readConfig(): AppConfig {
  const nodeEnvironment = readNodeEnvironment();
  if (process.env.STORAGE_ENGINE?.trim().toLowerCase() === 'rocksdb') {
    invalid('STORAGE_ENGINE', 'RocksDB support was removed; transfer the database to Kasumi (docs/kasumi-raw-transfer.md) and set STORAGE_ENGINE=kasumi');
  }
  const storageEngine = readEnum('STORAGE_ENGINE', 'postgres', ['postgres', 'kasumi']);
  if (nodeEnvironment === 'production') {
    const override = findUnsafePostgresProcessEnvironmentOverride(process.env);
    if (override !== null) {
      invalid(
        override,
        'must not override production PostgreSQL connection or TLS policy'
      );
    }
  }
  const host = validateNetworkHost('HOST', readString('HOST', '0.0.0.0'));
  const workerMetricsHost = validateNetworkHost(
    'WORKER_METRICS_HOST',
    readString('WORKER_METRICS_HOST', '127.0.0.1')
  );
  const databaseUrl = readDatabaseUrl(nodeEnvironment, storageEngine);
  const statsRecoveryAdmission = loadStatsRecoveryAdmission(process.env.SORA_STATS_RECOVERY_ADMISSION_FILE, process.env.SORA_STATS_RECOVERY_ADMISSION_SHA256);
  const kasumiPath = storageEngine === 'kasumi' ? readOptionalString('KASUMI_PATH') : undefined;
  if (storageEngine === 'kasumi' && (!kasumiPath || !isAbsolute(kasumiPath) || resolve(kasumiPath) !== kasumiPath)) {
    invalid('KASUMI_PATH', 'must be an explicit absolute database directory');
  }
  const kasumiNativeModule = storageEngine === 'kasumi' ? readOptionalString('KASUMI_NATIVE_MODULE') : undefined;
  if (storageEngine === 'kasumi' && (!kasumiNativeModule || !isAbsolute(kasumiNativeModule))) {
    invalid('KASUMI_NATIVE_MODULE', 'must be the absolute path of the Kasumi Node addon');
  }
  const kasumiCreateIfMissing = readBoolean('KASUMI_CREATE_IF_MISSING');
  if (kasumiCreateIfMissing && nodeEnvironment === 'production') {
    invalid('KASUMI_CREATE_IF_MISSING', 'must not create an empty production database; create or transfer it explicitly');
  }
  // Durability is per commit unless the operator asks for an interval; nothing shipped sets these.
  const kasumiDurability = readEnum<'commit' | 'interval'>('KASUMI_DURABILITY', 'commit', ['commit', 'interval']);
  const kasumiSyncIntervalMs = process.env.KASUMI_SYNC_INTERVAL_MS === undefined ? undefined
    : readInteger('KASUMI_SYNC_INTERVAL_MS', 1_000, { minimum: 1, maximum: 600_000 });
  if (kasumiSyncIntervalMs !== undefined && kasumiDurability !== 'interval') {
    invalid('KASUMI_SYNC_INTERVAL_MS', 'requires KASUMI_DURABILITY=interval');
  }
  if (kasumiDurability === 'interval' && storageEngine !== 'kasumi') {
    invalid('KASUMI_DURABILITY', 'applies only to STORAGE_ENGINE=kasumi');
  }
  const kasumiWalRecovery = readEnum<'strict' | 'valid-prefix'>('KASUMI_WAL_RECOVERY', 'strict', ['strict', 'valid-prefix']);
  if (kasumiWalRecovery === 'valid-prefix' && storageEngine !== 'kasumi') {
    invalid('KASUMI_WAL_RECOVERY', 'applies only to STORAGE_ENGINE=kasumi');
  }
  const kasumiReadCacheBytes = readInteger('KASUMI_READ_CACHE_BYTES', 0, { minimum: 0, maximum: 64 * 1_024 * 1_024 * 1_024 });
  if (kasumiReadCacheBytes > 0 && storageEngine !== 'kasumi') {
    invalid('KASUMI_READ_CACHE_BYTES', 'applies only to STORAGE_ENGINE=kasumi');
  }
  const kasumiTransfer = kasumiPath && statsRecoveryAdmission
    ? loadKasumiTransfer(process.env.KASUMI_TRANSFER_RECEIPT, process.env.KASUMI_TRANSFER_SHA256, kasumiPath, statsRecoveryAdmission)
    : undefined;
  const soraWsEndpoint = validateSoraWsUrl(
    'SORA_WS_ENDPOINT',
    readString('SORA_WS_ENDPOINT', 'wss://mof2.sora.org')
  );
  const soraArchiveWsEndpoint = readSoraArchiveWsEndpoint();
  const httpKeepAliveTimeoutMs = readInteger('HTTP_KEEP_ALIVE_TIMEOUT_MS', 75_000, {
    minimum: 1,
    maximum: 3_600_000,
  });
  const httpHeadersTimeoutMs = readInteger('HTTP_HEADERS_TIMEOUT_MS', 80_000, {
    minimum: 1,
    maximum: 3_600_000,
  });
  const httpRequestTimeoutMs = readInteger('HTTP_REQUEST_TIMEOUT_MS', 120_000, {
    minimum: 1,
    maximum: 3_600_000,
  });
  if (httpHeadersTimeoutMs <= httpKeepAliveTimeoutMs) {
    invalid('HTTP_HEADERS_TIMEOUT_MS', 'must be greater than HTTP_KEEP_ALIVE_TIMEOUT_MS');
  }
  if (httpRequestTimeoutMs < httpHeadersTimeoutMs) {
    invalid('HTTP_REQUEST_TIMEOUT_MS', 'must be at least HTTP_HEADERS_TIMEOUT_MS');
  }
  const backfillPrefetchConcurrency = readInteger('CHAIN_BACKFILL_PREFETCH_CONCURRENCY', 1, {
    minimum: 1,
    maximum: 256,
  });
  const finalizedCatchupPrefetchConcurrency = readInteger(
    'CHAIN_FINALIZED_CATCHUP_PREFETCH_CONCURRENCY',
    backfillPrefetchConcurrency,
    { minimum: 1, maximum: 256 }
  );
  const chainRpcMaxInFlight = readInteger('CHAIN_RPC_MAX_IN_FLIGHT', 256, {
    minimum: 64,
    maximum: 10_000,
  });
  const minimumRpcCapacity = 3 * Math.max(backfillPrefetchConcurrency, finalizedCatchupPrefetchConcurrency);
  if (chainRpcMaxInFlight < minimumRpcCapacity) {
    invalid(
      'CHAIN_RPC_MAX_IN_FLIGHT',
      `must be at least 3 times the maximum configured prefetch concurrency (${minimumRpcCapacity})`
    );
  }
  const postgresWatchReconnectMinDelayMs = readInteger(
    'POSTGRES_WATCH_RECONNECT_MIN_DELAY_MS',
    100,
    { minimum: 1, maximum: 60_000 }
  );
  const postgresWatchReconnectMaxDelayMs = readInteger(
    'POSTGRES_WATCH_RECONNECT_MAX_DELAY_MS',
    10_000,
    { minimum: 1, maximum: 3_600_000 }
  );
  if (postgresWatchReconnectMaxDelayMs < postgresWatchReconnectMinDelayMs) {
    invalid(
      'POSTGRES_WATCH_RECONNECT_MAX_DELAY_MS',
      'must be at least POSTGRES_WATCH_RECONNECT_MIN_DELAY_MS'
    );
  }
  const graphqlMaxResultBytes = readInteger('GRAPHQL_MAX_RESULT_BYTES', 64 * 1_024 * 1_024, {
    minimum: 64 * 1_024 * 1_024,
    maximum: 1 * 1_024 * 1_024 * 1_024,
  });
  const graphqlExecutionMemoryMaxBytes = readInteger(
    'GRAPHQL_EXECUTION_MEMORY_MAX_BYTES',
    512 * 1_024 * 1_024,
    { minimum: 64 * 1_024 * 1_024, maximum: 16 * 1_024 * 1_024 * 1_024 }
  );
  if (graphqlMaxResultBytes > graphqlExecutionMemoryMaxBytes) {
    invalid('GRAPHQL_EXECUTION_MEMORY_MAX_BYTES', 'must be at least GRAPHQL_MAX_RESULT_BYTES');
  }
  const mobileCapabilities: MobileCapabilities = {
    nexusAvailable: readBoolean('MOBILE_CONFIG_NEXUS_AVAILABLE', true),
    nexusSendsAvailable: readBoolean('MOBILE_CONFIG_NEXUS_SENDS_AVAILABLE'),
    polkamarktVisible: readBoolean('MOBILE_CONFIG_POLKAMARKT_VISIBLE', true),
    polkamarktMutationsAvailable: readBoolean('MOBILE_CONFIG_POLKAMARKT_MUTATIONS_AVAILABLE'),
    tairaDefaultVisible: readBoolean('MOBILE_CONFIG_TAIRA_DEFAULT_VISIBLE', true),
  };
  if (mobileCapabilities.nexusSendsAvailable && !mobileCapabilities.nexusAvailable) {
    invalid('MOBILE_CONFIG_NEXUS_SENDS_AVAILABLE', 'requires MOBILE_CONFIG_NEXUS_AVAILABLE=true');
  }
  if (mobileCapabilities.polkamarktMutationsAvailable && !mobileCapabilities.polkamarktVisible) {
    invalid('MOBILE_CONFIG_POLKAMARKT_MUTATIONS_AVAILABLE', 'requires MOBILE_CONFIG_POLKAMARKT_VISIBLE=true');
  }

  const hourlyRepairFile = process.env.CHAIN_HOURLY_REPAIR_FILE;
  const hourlyRepairSha256 = process.env.CHAIN_HOURLY_REPAIR_SHA256;
  if ((hourlyRepairFile === undefined) !== (hourlyRepairSha256 === undefined)) {
    invalid('CHAIN_HOURLY_REPAIR_FILE/CHAIN_HOURLY_REPAIR_SHA256', 'both values are required together');
  }
  if (hourlyRepairFile !== undefined && (!hourlyRepairFile.trim() || !/^[a-f0-9]{64}$/.test(hourlyRepairSha256!))) {
    invalid('CHAIN_HOURLY_REPAIR_FILE/CHAIN_HOURLY_REPAIR_SHA256', 'requires a nonempty path and lowercase SHA-256');
  }
  const burnRecoveryPolicy = loadBurnRecoveryPolicy(process.env.SORA_RECOVERY_POLICY_FILE, process.env.SORA_RECOVERY_POLICY_SHA256);
  // Reviewed runtime upgrades after the admitted open-ended witness; the admitted policy itself never changes.
  const recoveryRuntimeUpgrades = loadRecoveryRuntimeUpgrades(process.env.SORA_RECOVERY_RUNTIME_UPGRADES_FILE,
    process.env.SORA_RECOVERY_RUNTIME_UPGRADES_SHA256, burnRecoveryPolicy);
  return {
    ...(hourlyRepairFile !== undefined ? { hourlyRepairFile, hourlyRepairSha256 } : {}),
    host,
    port: readInteger('PORT', 4350, { minimum: 1, maximum: 65_535 }),
    graphqlPath: validateGraphqlPath(readString('GRAPHQL_PATH', '/graphql')),
    httpListenBacklog: readInteger('HTTP_LISTEN_BACKLOG', 4_096, { minimum: 1, maximum: 65_535 }),
    httpShutdownTimeoutMs: readInteger('HTTP_SHUTDOWN_TIMEOUT_MS', 30_000, {
      minimum: 1,
      maximum: 3_600_000,
    }),
    httpKeepAliveTimeoutMs,
    httpHeadersTimeoutMs,
    httpRequestTimeoutMs,
    httpMaxConnections: readInteger('HTTP_MAX_CONNECTIONS', 10_000, {
      minimum: 1,
      maximum: 1_000_000,
    }),
    httpMaxHeaderBytes: readInteger('HTTP_MAX_HEADER_BYTES', 16 * 1_024, {
      minimum: 1_024,
      maximum: 64 * 1_024,
    }),
    httpMaxRequestsPerSocket: readInteger('HTTP_MAX_REQUESTS_PER_SOCKET', 1_000, {
      minimum: 1,
      maximum: 100_000,
    }),
    rateLimitWindowMs: readInteger('RATE_LIMIT_WINDOW_MS', 60_000, {
      minimum: 1_000,
      maximum: 3_600_000,
    }),
    rateLimitMax: readInteger('RATE_LIMIT_MAX', 600, {
      minimum: 1,
      maximum: 1_000_000,
    }),
    rateLimitMaxKeys: readInteger('RATE_LIMIT_MAX_KEYS', 20_000, {
      minimum: 1,
      maximum: 1_000_000,
    }),
    rateLimitGlobalWindowMs: readInteger('RATE_LIMIT_GLOBAL_WINDOW_MS', 60_000, {
      minimum: 1_000,
      maximum: 3_600_000,
    }),
    rateLimitGlobalMax: readInteger('RATE_LIMIT_GLOBAL_MAX', 50_000, {
      minimum: 1,
      maximum: 10_000_000,
    }),
    graphqlHttpMaxBodyBytes: readInteger('GRAPHQL_HTTP_MAX_BODY_BYTES', 256 * 1_024, {
      minimum: 1,
      maximum: 16 * 1_024 * 1_024,
    }),
    graphqlHttpMaxInFlight: readInteger('GRAPHQL_HTTP_MAX_IN_FLIGHT', 100, {
      minimum: 1,
      maximum: 10_000,
    }),
    graphqlMaxDepth: readInteger('GRAPHQL_MAX_DEPTH', 12, { minimum: 1, maximum: 100 }),
    graphqlMaxDocumentNodes: readInteger('GRAPHQL_MAX_DOCUMENT_NODES', 2_000, {
      minimum: 1,
      maximum: 100_000,
    }),
    graphqlMaxFields: readInteger('GRAPHQL_MAX_FIELDS', 500, { minimum: 1, maximum: 50_000 }),
    graphqlMaxAliases: readInteger('GRAPHQL_MAX_ALIASES', 50, { minimum: 0, maximum: 10_000 }),
    graphqlMaxFragmentSpreads: readInteger('GRAPHQL_MAX_FRAGMENT_SPREADS', 100, {
      minimum: 0,
      maximum: 10_000,
    }),
    graphqlMaxOperationCost: readInteger('GRAPHQL_MAX_OPERATION_COST', 100_000, {
      minimum: 1,
      maximum: 1_000_000_000,
    }),
    graphqlAllowIntrospection: readBoolean('GRAPHQL_ALLOW_INTROSPECTION'),
    graphqlWsMaxPayloadBytes: readInteger('GRAPHQL_WS_MAX_PAYLOAD_BYTES', 64 * 1_024, {
      minimum: 1,
      maximum: 16 * 1_024 * 1_024,
    }),
    graphqlWsConnectionInitTimeoutMs: readInteger('GRAPHQL_WS_CONNECTION_INIT_TIMEOUT_MS', 30_000, {
      minimum: 1,
      maximum: 3_600_000,
    }),
    graphqlWsMaxConnections: readInteger('GRAPHQL_WS_MAX_CONNECTIONS', 1_000, {
      minimum: 1,
      maximum: 1_000_000,
    }),
    graphqlWsMaxConnectionsPerClient: readInteger('GRAPHQL_WS_MAX_CONNECTIONS_PER_CLIENT', 16, {
      minimum: 1,
      maximum: 10_000,
    }),
    graphqlWsMaxOperations: readInteger('GRAPHQL_WS_MAX_OPERATIONS', 2_000, {
      minimum: 1,
      maximum: 1_000_000,
    }),
    graphqlWsMaxOperationsPerConnection: readInteger('GRAPHQL_WS_MAX_OPERATIONS_PER_CONNECTION', 20, {
      minimum: 1,
      maximum: 10_000,
    }),
    graphqlWsMaxPendingMessagesPerConnection: readInteger(
      'GRAPHQL_WS_MAX_PENDING_MESSAGES_PER_CONNECTION',
      64,
      { minimum: 1, maximum: 10_000 }
    ),
    graphqlCacheMaxEntries: readInteger('GRAPHQL_CACHE_MAX_ENTRIES', 1_000, {
      minimum: 0,
      maximum: 1_000_000,
    }),
    graphqlCacheMaxBytes: readInteger('GRAPHQL_CACHE_MAX_BYTES', 64 * 1_024 * 1_024, {
      minimum: 0,
      maximum: 16 * 1_024 * 1_024 * 1_024,
    }),
    graphqlCacheTtlMs: readInteger('GRAPHQL_CACHE_TTL_MS', 2_000, {
      minimum: 0,
      maximum: 3_600_000,
    }),
    graphqlMaxResultBytes,
    graphqlExecutionMemoryMaxBytes,
    storageEngine,
    ...(kasumiPath ? { kasumiPath, kasumiTransfer } : {}),
    ...(kasumiNativeModule ? { kasumiNativeModule } : {}),
    ...(kasumiCreateIfMissing ? { kasumiCreateIfMissing } : {}),
    ...(kasumiDurability === 'interval' ? { kasumiDurability, kasumiSyncIntervalMs: kasumiSyncIntervalMs ?? 1_000 } : {}),
    ...(kasumiWalRecovery === 'valid-prefix' ? { kasumiWalRecovery } : {}),
    ...(kasumiReadCacheBytes > 0 ? { kasumiReadCacheBytes } : {}),
    databaseUrl,
    skipPostgresMigration: readBoolean('SKIP_POSTGRES_MIGRATION'),
    postgresPoolMax: readInteger('POSTGRES_POOL_MAX', 20, { minimum: 1, maximum: 1_000 }),
    postgresListenPoolMax: readInteger('POSTGRES_LISTEN_POOL_MAX', 2, { minimum: 1, maximum: 100 }),
    postgresConnectionTimeoutMs: readInteger('POSTGRES_CONNECTION_TIMEOUT_MS', 10_000, {
      minimum: 1,
      maximum: 3_600_000,
    }),
    postgresQueryTimeoutMs: readInteger('POSTGRES_QUERY_TIMEOUT_MS', 120_000, {
      minimum: 1,
      maximum: 3_600_000,
    }),
    postgresStatementTimeoutMs: readInteger('POSTGRES_STATEMENT_TIMEOUT_MS', 120_000, {
      minimum: 1,
      maximum: 3_600_000,
    }),
    postgresMigrationQueryTimeoutMs: readInteger('POSTGRES_MIGRATION_QUERY_TIMEOUT_MS', 0, {
      minimum: 0,
      maximum: 2_147_483_647,
    }),
    postgresMigrationStatementTimeoutMs: readInteger('POSTGRES_MIGRATION_STATEMENT_TIMEOUT_MS', 0, {
      minimum: 0,
      maximum: 2_147_483_647,
    }),
    postgresWatchQueueMax: readInteger('POSTGRES_WATCH_QUEUE_MAX', 1_000, {
      minimum: 1,
      maximum: 1_000_000,
    }),
    postgresWatchReconnectMinDelayMs,
    postgresWatchReconnectMaxDelayMs,
    kasumiDocumentCompression: readEnum<'none' | 'brotli'>(
      withLegacyName('KASUMI_DOCUMENT_COMPRESSION', 'ROCKSDB_DOCUMENT_COMPRESSION'), 'none', ['none', 'brotli']),
    kasumiDocumentCacheMax: readInteger(withLegacyName('KASUMI_DOCUMENT_CACHE_MAX', 'ROCKSDB_DOCUMENT_CACHE_MAX'), 10_000, {
      minimum: 0,
      maximum: 1_000_000,
    }),
    kasumiDocumentCacheMaxBytes: readInteger(
      withLegacyName('KASUMI_DOCUMENT_CACHE_MAX_BYTES', 'ROCKSDB_DOCUMENT_CACHE_MAX_BYTES'), 256 * 1_024 * 1_024, {
        minimum: 0,
        maximum: 64 * 1_024 * 1_024 * 1_024,
      }),
    kasumiWatchQueueMax: readInteger(withLegacyName('KASUMI_WATCH_QUEUE_MAX', 'ROCKSDB_WATCH_QUEUE_MAX'), 1_000, {
      minimum: 1,
      maximum: 1_000_000,
    }),
    kasumiQueryMaxScannedRows: readInteger(
      withLegacyName('KASUMI_QUERY_MAX_SCANNED_ROWS', 'ROCKSDB_QUERY_MAX_SCANNED_ROWS'), 100_000, {
        minimum: 1,
        maximum: 100_000_000,
      }),
    soraWsEndpoint,
    burnRecoveryPolicy,
    recoveryRuntimeUpgrades,
    statsRecoveryAdmission,
    soraArchiveWsEndpoint,
    chainStartBlock: readInteger('CHAIN_START_BLOCK', 0, { minimum: 0 }),
    chainBatchSize: readInteger('CHAIN_BATCH_SIZE', 25, { minimum: 1, maximum: 1_000 }),
    stateRefreshIntervalBlocks: readInteger('CHAIN_STATE_REFRESH_INTERVAL_BLOCKS', 25, { minimum: 1 }),
    snapshotIntervalBlocks: readInteger('CHAIN_SNAPSHOT_INTERVAL_BLOCKS', 25, { minimum: 1 }),
    snapshotRetentionMode: readEnum<'all' | 'rolling'>('CHAIN_SNAPSHOT_RETENTION_MODE', 'all', ['all', 'rolling']),
    fullReconciliationIntervalBlocks: readInteger('CHAIN_STATE_FULL_RECONCILIATION_INTERVAL_BLOCKS', 250, {
      minimum: 1,
    }),
    chainShutdownTimeoutMs: readInteger('CHAIN_SHUTDOWN_TIMEOUT_MS', 30_000, { minimum: 1 }),
    chainRpcTimeoutMs: readInteger('CHAIN_RPC_TIMEOUT_MS', 15_000, {
      minimum: 1,
      maximum: 3_600_000,
    }),
    chainRpcMaxInFlight,
    derivedStorageEntriesPageSize: readInteger('CHAIN_DERIVED_STORAGE_ENTRIES_PAGE_SIZE', 256, {
      minimum: 1,
      maximum: 1_000,
    }),
    derivedStorageLoadMaxBytes: readInteger('CHAIN_DERIVED_STORAGE_LOAD_MAX_BYTES', 268_435_456, {
      minimum: 1_048_576,
      maximum: 4_294_967_296,
    }),
    derivedStorageCacheMaxBytes: readInteger('CHAIN_DERIVED_STORAGE_CACHE_MAX_BYTES', 67_108_864, {
      minimum: 0,
      maximum: 4_294_967_296,
    }),
    analyticsInputCacheMaxBytes: readInteger('CHAIN_ANALYTICS_INPUT_CACHE_MAX_BYTES', 134_217_728, {
      minimum: 0,
      maximum: 4_294_967_296,
    }),
    backfillPrefetchConcurrency,
    finalizedCatchupPrefetchConcurrency,
    statsBacklogThresholdBlocks: readInteger('CHAIN_STATS_BACKLOG_THRESHOLD_BLOCKS', 64, {
      minimum: 0,
      maximum: 1_000_000,
    }),
    priceStreamRefreshIntervalBlocks: readInteger('CHAIN_PRICE_STREAM_REFRESH_INTERVAL_BLOCKS', 0, {
      minimum: 0,
      maximum: 10_000_000,
    }),
    legacySoraBlockTypes: readBoolean('CHAIN_LEGACY_SORA_BLOCK_TYPES'),
    archiveSoraWsEndpoint: soraArchiveWsEndpoint ?? '',
    workerReadinessMaxLagBlocks: readInteger('WORKER_READINESS_MAX_LAG_BLOCKS', 25, { minimum: 0 }),
    workerReadinessMaxStalenessSeconds: readInteger('WORKER_READINESS_MAX_STALENESS_SECONDS', 120, {
      minimum: 30,
    }),
    workerMetricsHost,
    workerMetricsPort: readInteger('WORKER_METRICS_PORT', 9464, { minimum: 1, maximum: 65_535 }),
    workerMetricsMaxInFlight: readInteger('WORKER_METRICS_MAX_IN_FLIGHT', 10, {
      minimum: 1,
      maximum: 10_000,
    }),
    mobileCapabilities,
  };
}

/** Reads fail-closed HTTP, GraphQL, WebSocket, and abuse-control limits. */
export function readRuntimeSecurityConfig(): RuntimeSecurityConfig {
  const nodeEnvironment = readNodeEnvironment();
  const httpKeepAliveTimeoutMs = readInteger('HTTP_KEEP_ALIVE_TIMEOUT_MS', 75_000, {
    minimum: 1_000,
    maximum: 300_000,
  });
  return {
    httpMaxBodyBytes: readInteger('GRAPHQL_HTTP_MAX_BODY_BYTES', 64 * 1_024, {
      minimum: 1_024,
      maximum: 1_024 * 1_024,
    }),
    httpMaxHeaderBytes: readInteger('HTTP_MAX_HEADER_BYTES', 16 * 1_024, {
      minimum: 1_024,
      maximum: 64 * 1_024,
    }),
    httpListenBacklog: readInteger('HTTP_LISTEN_BACKLOG', 4_096, { minimum: 16, maximum: 65_535 }),
    httpShutdownTimeoutMs: readInteger('HTTP_SHUTDOWN_TIMEOUT_MS', 30_000, {
      minimum: 1_000,
      maximum: 300_000,
    }),
    httpKeepAliveTimeoutMs,
    httpHeadersTimeoutMs: readInteger('HTTP_HEADERS_TIMEOUT_MS', httpKeepAliveTimeoutMs + 5_000, {
      minimum: httpKeepAliveTimeoutMs + 1,
      maximum: 310_000,
    }),
    httpRequestTimeoutMs: readInteger('HTTP_REQUEST_TIMEOUT_MS', 30_000, {
      minimum: 1_000,
      maximum: 300_000,
    }),
    httpMaxConnections: readInteger('HTTP_MAX_CONNECTIONS', 2_048, {
      minimum: 1,
      maximum: 100_000,
    }),
    httpMaxRequestsPerSocket: readInteger('HTTP_MAX_REQUESTS_PER_SOCKET', 1_000, {
      minimum: 1,
      maximum: 100_000,
    }),
    rateLimitWindowMs: readInteger('RATE_LIMIT_WINDOW_MS', 60_000, {
      minimum: 1_000,
      maximum: 3_600_000,
    }),
    rateLimitMax: readInteger('RATE_LIMIT_MAX', 600, { minimum: 1, maximum: 1_000_000 }),
    rateLimitMaxKeys: readInteger('RATE_LIMIT_MAX_KEYS', 20_000, { minimum: 1, maximum: 1_000_000 }),
    rateLimitGlobalWindowMs: readInteger('RATE_LIMIT_GLOBAL_WINDOW_MS', 60_000, {
      minimum: 1_000,
      maximum: 3_600_000,
    }),
    rateLimitGlobalMax: readInteger('RATE_LIMIT_GLOBAL_MAX', 50_000, {
      minimum: 1,
      maximum: 10_000_000,
    }),
    graphqlMaxDepth: readInteger('GRAPHQL_MAX_DEPTH', 12, { minimum: 1, maximum: 100 }),
    graphqlMaxFields: readInteger('GRAPHQL_MAX_FIELDS', 300, { minimum: 1, maximum: 10_000 }),
    graphqlMaxAliases: readInteger('GRAPHQL_MAX_ALIASES', 50, { minimum: 0, maximum: 10_000 }),
    graphqlAllowIntrospection: readBoolean('GRAPHQL_ALLOW_INTROSPECTION', nodeEnvironment !== 'production'),
    graphqlWsMaxPayloadBytes: readInteger('GRAPHQL_WS_MAX_PAYLOAD_BYTES', 64 * 1_024, {
      minimum: 1_024,
      maximum: 1_024 * 1_024,
    }),
    graphqlWsMaxConnections: readInteger('GRAPHQL_WS_MAX_CONNECTIONS', 512, {
      minimum: 1,
      maximum: 100_000,
    }),
    graphqlWsMaxConnectionsPerClient: readInteger('GRAPHQL_WS_MAX_CONNECTIONS_PER_CLIENT', 16, {
      minimum: 1,
      maximum: 10_000,
    }),
    graphqlWsMaxOperationsPerConnection: readInteger('GRAPHQL_WS_MAX_OPERATIONS_PER_CONNECTION', 32, {
      minimum: 1,
      maximum: 10_000,
    }),
    graphqlWsConnectionInitTimeoutMs: readInteger('GRAPHQL_WS_CONNECTION_INIT_TIMEOUT_MS', 10_000, {
      minimum: 1_000,
      maximum: 120_000,
    }),
  };
}
