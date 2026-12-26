import { accountCreationMarker, parseAccountCreationPrefix, observeAccountCreationCoverage } from '../src/account-creation-coverage.js';
import { loadArchivedNetworkCounters, archivedNetworkCounterSlices } from '../src/archived-network-counters.js';
import { historyWireAlias } from '../src/history-transaction-alias.js';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { graphql, parse, subscribe } from 'graphql';
import { loadPublicBurnHistory, loadPublicBurnPrefix, observePublicBurnActivity, readPublicBurnActivity, readPublishedBurnActivity } from '../src/public-burn-activity.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ATTACKER_ACCOUNT, RECOVERY_CHECKPOINT } from '../src/burn-recovery.js';
import { createSchema } from '../src/graphql/resolvers.js';
import { createGraphQLHandler } from '../src/server.js';
import { createMaterializationBudgetedRepository } from '../src/graphql/materialization-budget.js';
import { initializePointsRecovery, pointsQueryIdentity } from '../src/points-recovery.js';
import { PRE_FORK_HISTORY_HOLD_CHECKPOINT } from '../src/recovery-hold.js';
import { readConfig } from '../src/config.js';
import { loadKasumiTransfer } from '../src/kasumi-admission.js';
import { KasumiRepository } from '../src/repository/kasumi.js';
import { INDEXER_COLLECTIONS } from '../src/repository/types.js';
import { MemoryRepository } from '../src/repository/memory.js';
import { SORA_MAINNET_GENESIS_HASH, SORA_LEGACY_IDENTITY_ANCHOR } from '../src/soraIdentity.js';
import { prepareStatsRecoverySeed, validateStatsCloneQualification } from '../src/stats-recovery-admission.js';
import { createPersistedWorkerStatusDocument } from '../src/worker/status.js';
import type { IndexerDocument } from '../src/repository/types.js';
import type { KasumiTransferReceipt } from '../src/kasumi-admission.js';
import { ChainIndexer } from '../src/worker/chain.js';
import { kasumiConfig } from './support/kasumi.js';
import {
  STATS_ADMISSION_ID, STATS_CURSOR_ID, STATS_RECONCILIATION_ID, STATS_VOLUME_REPAIR_ID, assertNotStatsRecovery, indexerCapabilities, loadStatsRecoveryAdmission,
  requireStatsRecoveryState, restrictStatsRecoveryWrites, statsBlockCursor, statsEvidenceDigest, statsReconciliationPending,
  verifyStatsCoreReconciliation, statsCoreReadBoundary, assertStatsPublicRead,
  validateStatsRecoveryAdmission, type StatsRecoveryAdmission,
} from '../src/stats-recovery.js';

const hash = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const prefix = PRE_FORK_HISTORY_HOLD_CHECKPOINT;
const repair = JSON.parse(await readFile(new URL('./fixtures/stats-prefix-volume-repair.json', import.meta.url), 'utf8')) as IndexerDocument;
const admission: StatsRecoveryAdmission = {
  schema: 'sora-nexus-canonical-stats-history-v1', approvedForStatsHistory: true, entitlementsReady: false,
  sourceDatabasePath: '/qualified/original-prefix', databasePath: '/isolated/stats-copy',
  prefix: { ...prefix, genesisHash: SORA_MAINNET_GENESIS_HASH },
  qualification: { databaseFilesSha256: 'a'.repeat(64), nativeAuditSha256: 'b'.repeat(64), executorReceiptSha256: 'c'.repeat(64), volumeRepairMarkerSha256: statsEvidenceDigest(repair) },
  policy: { version: 1, policyHash: hash(1), releaseManifestHash: hash(2), genesisHash: SORA_MAINNET_GENESIS_HASH,
    checkpoint: RECOVERY_CHECKPOINT, postForkAnchor: { block: RECOVERY_CHECKPOINT.block + 2, hash: hash(5) },
    substitutions: [{ old: hash(3), new: hash(4) }], attackerAccounts: [ATTACKER_ACCOUNT],
    metadata: [{ firstBlock: RECOVERY_CHECKPOINT.block, lastBlock: RECOVERY_CHECKPOINT.block + 100,
      executionCodeHash: hash(6), metadataHash: hash(7) }] },
};

/** The admitted Stats storage: a verified Kasumi transfer of the admission's database (synthetic receipt, never evidence). */
const STATS_KASUMI_PATH = '/isolated/stats-kasumi';
function kasumiStatsStorage(approved: StatsRecoveryAdmission = admission, kasumiPath = STATS_KASUMI_PATH) {
  const kasumiTransfer: KasumiTransferReceipt = { schema: 'pi-kasumi-verified-transfer-v1', sourcePath: approved.databasePath,
    destinationPath: kasumiPath, databaseId: '01'.repeat(16), admissionDigest: statsEvidenceDigest(approved), rows: 1,
    sourceDigest: 'd'.repeat(64), destinationDigest: 'd'.repeat(64) };
  return { storageEngine: 'kasumi' as const, kasumiPath, kasumiTransfer };
}

/** Synthetic already-admitted COPY only: these rows are not native prefix qualification evidence. */
async function fixture() {
  const repo = new MemoryRepository();
  const state = { lastIndexedBlock: prefix.block, blockHash: prefix.hash, blockTimestamp: prefix.timestamp,
    genesisHash: SORA_MAINNET_GENESIS_HASH };
  await repo.upsertMany([
    repair,
    { collection: 'updatesStreams', id: STATS_ADMISSION_ID, blockHeight: prefix.block, timestamp: null,
      data: { id: STATS_ADMISSION_ID, admission, admissionDigest: statsEvidenceDigest(admission) } },
    { collection: 'updatesStreams', id: STATS_CURSOR_ID, blockHeight: prefix.block, timestamp: null,
      data: { id: STATS_CURSOR_ID, admissionDigest: statsEvidenceDigest(admission), block: prefix.block,
        hash: prefix.hash, blockTimestamp: prefix.timestamp, entitlementsReady: false } },
    { collection: 'updatesStreams', id: 'chainState', blockHeight: prefix.block, timestamp: prefix.timestamp,
      data: { id: 'chainState', block: prefix.block, data: JSON.stringify(state) } },
    { collection: 'networkSnapshots', id: `block-${prefix.block}`, blockHeight: prefix.block, timestamp: prefix.timestamp,
      data: { id: `block-${prefix.block}`, type: 'BLOCK', timestamp: prefix.timestamp, accounts: 99, volumeUSD: '12.34000001' } },
  ]);
  return repo;
}

describe('separate canonical stats/history admission', () => {
  it('requires the exact prefix, distinct clone, complete qualification and explicit no-entitlements scope', () => {
    expect(validateStatsRecoveryAdmission(admission)).toEqual(admission);
    for (const change of [
      { prefix: { ...admission.prefix, block: prefix.block + 1 } },
      { databasePath: admission.sourceDatabasePath }, { approvedForStatsHistory: false },
      { entitlementsReady: true }, { qualification: { databaseFilesSha256: 'a'.repeat(64) } },
      { qualification: { ...admission.qualification, volumeRepairMarkerSha256: 'a'.repeat(64) } },
    ]) expect(() => validateStatsRecoveryAdmission({ ...admission, ...change })).toThrow();
  });
  it('reads only paired pinned admission bytes and never treats missing approval as default mode', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stats-admission-'));
    try {
      const path = join(directory, 'admission.json'), raw = JSON.stringify(admission);
      await writeFile(path, raw);
      expect(loadStatsRecoveryAdmission(path, createHash('sha256').update(raw).digest('hex'))).toEqual(admission);
      expect(() => loadStatsRecoveryAdmission(path, 'f'.repeat(64))).toThrow();
      expect(() => loadStatsRecoveryAdmission(path, undefined)).toThrow();
      expect(loadStatsRecoveryAdmission(undefined, undefined)).toBeNull();
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  it('keeps full recovery and entitlement extraction closed even when stats state is coherent', async () => {
    const repo = await fixture();
    expect((await requireStatsRecoveryState(repo, admission)).lastIndexedBlock).toBe(prefix.block);
    await expect(assertNotStatsRecovery(repo)).rejects.toThrow('statistics-only');
    await expect(initializePointsRecovery(repo, admission.policy, 1)).rejects.toThrow('statistics-only');
    await expect(pointsQueryIdentity(repo)).rejects.toThrow('statistics-only');
    expect(await indexerCapabilities(repo, true)).toMatchObject({ mode: 'canonical-stats-history',
      entitlementsReady: false, currentViewsReady: false, statsReady: true, indexedBlock: prefix.block });
  });
  it('rejects a changed policy, orphan classification, or cursor/chain disagreement on restart', async () => {
    const repo = await fixture();
    await expect(requireStatsRecoveryState(repo, { ...admission, policy: { ...admission.policy, policyHash: hash(9) } })).rejects.toThrow();
    const cursor = (await repo.get('updatesStreams', STATS_CURSOR_ID))!;
    await repo.upsert({ ...cursor, data: { ...cursor.data, hash: hash(9) } });
    await expect(requireStatsRecoveryState(repo, admission)).rejects.toThrow('cursor/chain');
    await repo.deleteMany('updatesStreams', [STATS_ADMISSION_ID]);
    await expect(assertNotStatsRecovery(repo)).rejects.toThrow('orphan');
  });
  it('requires exact next height, parent hash and pinned checkpoint hash', async () => {
    const repo = await fixture();
    const args = [repo, admission, prefix.block + 1, RECOVERY_CHECKPOINT.hash, prefix.hash, prefix.timestamp + 6] as const;
    expect((await statsBlockCursor(...args)).data.block).toBe(prefix.block + 1);
    await expect(statsBlockCursor(repo, admission, prefix.block + 2, hash(8), prefix.hash, prefix.timestamp + 6)).rejects.toThrow();
    await expect(statsBlockCursor(repo, admission, prefix.block + 1, RECOVERY_CHECKPOINT.hash, hash(8), prefix.timestamp + 6)).rejects.toThrow();
    await expect(statsBlockCursor(repo, admission, prefix.block + 1, hash(8), prefix.hash, prefix.timestamp + 6)).rejects.toThrow('anchor');
  });
});

describe('legacy current price rows', () => {
  it('returns null exact fields for persisted numeric prices without source evidence', async () => {
    const repo = new MemoryRepository();
    await repo.upsertMany([
      {collection:'assets',id:'asset',data:{id:'asset',priceUSD:'0'}},
      {collection:'poolXYKs',id:'pool',data:{id:'pool',priceUSD:'1',liquidityUSD:'3'}},
      {collection:'orderBooks',id:'book',data:{id:'book',price:'0'}},
      {collection:'updatesStreams',id:'price',data:{id:'price',block:1,data:'{"asset":"0"}'}},
    ]);
    const result = await graphql({schema:createSchema(), source:
      '{assets(first:1){nodes{priceUSD priceUSDExact}} poolXYKs(first:1){nodes{priceUSDExact liquidityUSDExact}} orderBooks(first:1){nodes{priceExact}} updatesStream(id:"price"){pricesExact}}',contextValue:{repository:repo}});
    expect(result.errors).toBeUndefined();
    expect(result.data).toMatchObject({assets:{nodes:[{priceUSD:'0',priceUSDExact:null}]},poolXYKs:{nodes:[{priceUSDExact:null,liquidityUSDExact:null}]},
      orderBooks:{nodes:[{priceExact:null}]},updatesStream:{pricesExact:null}});
  });
});

describe('hard stats write boundary', () => {
  it('rejects entire mixed batches and entitlement deletions before changing any data', async () => {
    const repo = await fixture(), scoped = restrictStatsRecoveryWrites(repo, admission);
    for (const collection of ['accountMeta', 'accountPointSystems', 'xorBurns', 'referrerRewards'] as const) {
      expect(() => scoped.upsertMany([{ collection: 'accounts', id: 'good', data: {} }, { collection, id: 'claim', data: {} }])).toThrow('outside stats');
      expect(() => scoped.deleteMany(collection, ['claim'])).toThrow('outside stats');
    }
    expect(await repo.get('accounts', 'good')).toBeNull();
    expect(() => scoped.upsert({ collection: 'updatesStreams', id: 'soratopiaRecoveryProjection-v1', data: {} })).toThrow();
    expect(() => scoped.deleteMany('updatesStreams', [STATS_CURSOR_ID])).toThrow();
  });
  it('binds both sides of each wire hash alias in the same transaction', async () => {
    const repo = await fixture(), scoped = restrictStatsRecoveryWrites(repo, admission);
    const id = '0x'+'3'.repeat(64), wire = '0x'+'7'.repeat(64);
    const row = {collection:'historyElements' as const, id, blockHeight:prefix.block+1,
      data:{id, blockHash:RECOVERY_CHECKPOINT.hash, historyWireHashV1:wire}};
    const alias = historyWireAlias(row)!;
    expect(() => scoped.upsert(row)).toThrow('atomic history row');
    expect(() => scoped.upsert(alias)).toThrow('atomic history row');
    expect(() => scoped.upsertMany([row, {...alias,data:{...alias.data,blockHash:id}}])).toThrow('atomic history row');
    expect(await repo.get('historyElements',id)).toBeNull();
    await scoped.upsertMany([row,alias]);
    expect(await repo.get('updatesStreams',alias.id)).toMatchObject({data:{historyId:id,wireHash:wire}});
  });
  it('cannot advance chainState or the stats cursor outside the block transaction', async () => {
    const repo = await fixture(), scoped = restrictStatsRecoveryWrites(repo, admission);
    expect(() => scoped.upsert({ collection: 'updatesStreams', id: 'chainState', data: {} })).toThrow('commit together');
    const cursor = await statsBlockCursor(repo, admission, prefix.block + 1, RECOVERY_CHECKPOINT.hash, prefix.hash, prefix.timestamp + 6);
    expect(() => scoped.upsert(cursor)).toThrow('commit together');
  });
  it('persists unavailable account counts rather than fabricated zero, including calendar buckets', async () => {
    const repo = new MemoryRepository(), scoped = restrictStatsRecoveryWrites(repo, admission);
    await scoped.upsert({ collection: 'networkSnapshots', id: 'sample', data: { accounts: 20, transactions: 3,
      calendarFlows: { accounts: 20, transactions: 3, complete: true } } });
    expect((await repo.get('networkSnapshots', 'sample'))?.data).toEqual({ accounts: null, accountCountAvailable: false,
      transactions: 3, calendarFlows: { accounts: null, accountCountAvailable: false, transactions: 3, complete: true } });
  });
});

describe('stats API authorization before caches and subscriptions', () => {
  it('withholds old claim metadata even when the same schema cache was primed before classification', async () => {
    const repo = new MemoryRepository(), schema = createSchema();
    await repo.upsert({ collection: 'accountMeta', id: 'old', data: { id: 'old' } });
    const query = { schema, source: '{ accountMeta(id:"old") { id } }', contextValue: { repository: repo } };
    expect((await graphql(query)).data?.accountMeta).toEqual({ id: 'old' });
    const admitted = await fixture();
    for (const row of await admitted.list('updatesStreams')) await repo.upsert(row);
    expect((await graphql(query)).errors?.length).toBeGreaterThan(0);
  });
  it('blocks entitlement aliases, arbitrary evidence streams and unreconciled current views', async () => {
    const repository = await fixture(), schema = createSchema();
    for (const source of ['{ claim: xorBurns { totalCount } }', '{ tonswapBurnSnapshot { fresh } }',
      '{ referrerRewards { totalCount } }', '{ accountPointSystems { totalCount } }',
      '{ updatesStream(id:"soratopiaRecoveryProjection-v1") { data } }', '{ assets { totalCount } }']) {
      expect((await graphql({ schema, source, contextValue: { repository } })).errors?.length, source).toBeGreaterThan(0);
    }
    const result = await subscribe({ schema, document: parse('subscription { updatesStreams(id:["soratopiaRecoveryProjection-v1"]) { id } }'), contextValue: { repository } });
    expect('next' in result).toBe(true);
    if ('next' in result) await expect(result.next()).rejects.toThrow();
  });
  it('preserves exact trading amounts but returns account counts unavailable', async () => {
    const result = await graphql({ schema: createSchema(), source: '{ networkSnapshots { nodes { accounts volumeUSD } } }',
      contextValue: { repository: await fixture() } });
    expect(result.errors).toBeUndefined();
    expect(result.data?.networkSnapshots).toMatchObject({ nodes: [{ accounts: null, volumeUSD: '12.34000001' }] });
  });
  it('drains the owned identity-only watch when initial authorization rejects a subscription', async () => {
    const repository = await fixture(), watch = repository.watch.bind(repository);
    let registered = false, closed = false;
    vi.spyOn(repository, 'watch').mockImplementation(async function* (collection, ids, signal) {
      registered = true;
      try { yield* watch(collection, ids, signal); } finally { closed = true; }
    });
    const field = createSchema().getSubscriptionType()!.getFields().updatesStreams!;
    const iterator = field.subscribe!({}, { id: ['soratopiaRecoveryProjection-v1'] }, { repository }, {} as never) as AsyncGenerator;
    const next = iterator.next();
    expect(registered).toBe(true);
    await expect(next).rejects.toThrow('unavailable');
    expect(closed).toBe(true);
  });
});

it('indexes one exact canonical suffix block atomically without points, claims, or fabricated account counts', async () => {
  const repo = await fixture();
  const worker = new ChainIndexer({ soraWsEndpoint: 'ws://unused', chainStartBlock: prefix.block + 1,
    chainBatchSize: 1, stateRefreshIntervalBlocks: 25, snapshotIntervalBlocks: 25,
    ...kasumiStatsStorage(), burnRecoveryPolicy: admission.policy,
    statsRecoveryAdmission: admission } as never, repo) as any;
  worker.observedGenesisHash = SORA_MAINNET_GENESIS_HASH;
  const baseline = { blockHeight: prefix.block, blockHash: prefix.hash, assets: new Map(), pools: new Map(), prices: new Map(),
    orderBookLiquidityComplete: false, networkLiquidityStats: { liquidityUSD: '0', poolLiquidityUSD: '0',
      orderBookLiquidityUSD: '0', activePools: 0, activeOrderBooks: 0, listedAssets: 0 } };
  const currentRefresh = vi.spyOn(worker, 'refreshDerivedState').mockResolvedValue(undefined);
  vi.spyOn(worker, 'prepareAssetHourlyCloseDocuments').mockResolvedValue({ documents: [], targets: null });
  const reload = vi.spyOn(worker, 'loadHistoricalValuationBaseline').mockResolvedValue({ ...baseline,
    blockHeight: prefix.block + 1, blockHash: RECOVERY_CHECKPOINT.hash });
  const fetched = { requestedHash: RECOVERY_CHECKPOINT.hash, timestamp: prefix.timestamp + 6, events: [],
    signedBlock: { block: { extrinsics: [], header: { number: { toNumber: () => prefix.block + 1 },
      hash: { toString: () => RECOVERY_CHECKPOINT.hash }, parentHash: { toString: () => prefix.hash } } } } };
  await worker.indexFetchedBlock(fetched, { historicalValuationState: baseline, refreshDerivedState: true });
  expect(currentRefresh).toHaveBeenCalledWith(prefix.block + 1, prefix.timestamp + 6, false, true);
  expect(reload).toHaveBeenCalledWith(prefix.block + 1, 'stats-recovery-exact-state', RECOVERY_CHECKPOINT.hash);
  expect((await requireStatsRecoveryState(repo, admission)).lastIndexedBlock).toBe(prefix.block + 1);
  expect((await repo.get('updatesStreams', STATS_CURSOR_ID))?.data.publicBurnActivity).toEqual({
    startBlock: prefix.block + 1, throughBlock: prefix.block + 1, throughTimestamp: prefix.timestamp + 6,
    burnCount: 0, burnedXor: '0', tonswapCount: 0, tonswapXor: '0',
  });
  expect((await repo.get('networkSnapshots', `block-${prefix.block + 1}`))?.data).toMatchObject({ accounts: null, transactions: 0, volumeUSD: '0',
    accountCreationEvents: { version: 1, blockHash: RECOVERY_CHECKPOINT.hash, parentHash: prefix.hash, count: 0, admissionDigest: statsEvidenceDigest(admission) } });
  for (const collection of ['accountMeta', 'accountPointSystems', 'xorBurns', 'referrerRewards'] as const) expect(await repo.list(collection)).toEqual([]);
  expect(await repo.get('updatesStreams', 'burnRecoveryIdentity-v1')).toBeNull();
  expect(await repo.get('updatesStreams', 'soratopiaRecoveryContinuity-v1')).toBeNull();
  await expect(worker.indexFetchedBlock(fetched, { historicalValuationState: baseline, refreshDerivedState: false })).rejects.toThrow();
});

it('owns an execution decoder only in admitted statistics mode and closes it during shutdown', async () => {
  const worker = new ChainIndexer({ soraWsEndpoint: 'ws://unused', chainStartBlock: prefix.block + 1,
    chainBatchSize: 1, stateRefreshIntervalBlocks: 25, snapshotIntervalBlocks: 25,
    ...kasumiStatsStorage(), burnRecoveryPolicy: admission.policy,
    statsRecoveryAdmission: admission } as never, await fixture()) as any;
  const decoder = worker.recoveryBlockDecoder;
  expect(decoder).not.toBeNull();
  const close = vi.spyOn(decoder, 'close');
  await worker.stop();
  expect(close).toHaveBeenCalledTimes(1);
  expect(decoder.retained).toEqual({ registries: 0, metadataBytes: 0 });
  expect(() => decoder.decode(admission.policy, hash(1), prefix.block + 1, '0x01', {}, '0x00', '0x0000000000000000'))
    .toThrow('closed');
  const ordinary = new ChainIndexer({ burnRecoveryPolicy: admission.policy } as never, new MemoryRepository()) as any;
  expect(ordinary.recoveryBlockDecoder).toBeNull();
  await ordinary.stop();
});

describe('Stats storage admission', () => {
  const statsConfig = (storage: Record<string, unknown>) => ({ ...readConfig(), ...kasumiStatsStorage(), ...storage,
    chainStartBlock: prefix.block + 1, statsRecoveryAdmission: admission, burnRecoveryPolicy: admission.policy }) as never;
  it('admits the verified Kasumi transfer of the admitted database', async () => {
    const worker = new ChainIndexer(statsConfig({}), new MemoryRepository()) as any;
    expect(worker.recoveryBlockDecoder).not.toBeNull();
    await worker.stop();
  });
  it.each([
    ['the removed RocksDB admission', { storageEngine: 'rocksdb', rocksdbPath: admission.databasePath, kasumiPath: undefined, kasumiTransfer: undefined }],
    ['a PostgreSQL engine', { storageEngine: 'postgres' }],
    ['Kasumi without a transfer receipt', { kasumiTransfer: undefined }],
    ['a transfer of another database', { kasumiTransfer: { ...kasumiStatsStorage().kasumiTransfer, sourcePath: admission.sourceDatabasePath } }],
    ['a transfer to another destination', { kasumiPath: '/isolated/other-kasumi' }],
    ['the admitted path opened directly', { kasumiPath: admission.databasePath }],
  ] as const)('refuses %s', (_label, storage) => {
    expect(() => new ChainIndexer(statsConfig(storage), new MemoryRepository())).toThrow('admitted database');
  });
});


/** Minimal real health inputs; these are synthetic fixtures, never qualification receipts. */
async function coreFixture() {
  const repo = await fixture();
  const rows: IndexerDocument[] = [
    { collection: 'assets', id: 'asset', blockHeight: prefix.block, timestamp: prefix.timestamp, data: { id: 'asset', priceUSD: '1.00000001' } },
    { collection: 'poolXYKs', id: 'pool', blockHeight: prefix.block, timestamp: prefix.timestamp, data: { id: 'pool' } },
    { collection: 'orderBooks', id: 'book', blockHeight: prefix.block, timestamp: prefix.timestamp, data: { id: 'book' } },
    ...['price', 'apy', 'assetRegistration'].map((id): IndexerDocument => ({ collection: 'updatesStreams', id,
      blockHeight: prefix.block, timestamp: prefix.timestamp, data: { id, block: prefix.block, data: '{}' } })),
  ];
  const identity = { schemaVersion: 1, genesisHash: SORA_MAINNET_GENESIS_HASH,
    verificationBlock: SORA_LEGACY_IDENTITY_ANCHOR.block, verificationBlockHash: SORA_LEGACY_IDENTITY_ANCHOR.hash,
    verificationBlockTimestamp: SORA_LEGACY_IDENTITY_ANCHOR.timestamp, migration: 'legacy-production-anchor-v1' };
  await repo.upsertMany([...rows, { collection: 'updatesStreams', id: 'chainIdentity', blockHeight: identity.verificationBlock,
    timestamp: identity.verificationBlockTimestamp, data: { id: 'chainIdentity', block: identity.verificationBlock, data: JSON.stringify(identity) } },
    createPersistedWorkerStatusDocument({ lifecycle: 'running', startupComplete: true, latestFinalizedBlock: prefix.block,
      latestIndexedBlock: prefix.block, lag: 0, lastSuccessfulIndexTimestamp: prefix.timestamp, lastError: null, lastErrorTimestamp: null }, prefix.timestamp),
    statsReconciliationPending(admission, prefix.block, prefix.hash)]);
  return { repo, rows };
}

afterEach(() => vi.restoreAllMocks());

describe('scoped Polkamarkt reconciliation in canonical Stats', () => {
  const markets = [0, 1].map((marketId): IndexerDocument => ({
    collection: 'markets', id: String(marketId), blockHeight: prefix.block, timestamp: prefix.timestamp,
    data: { id: String(marketId), marketId, title: 'Question ' + marketId, status: 'Open',
      updatedAtBlock: prefix.block, closeBlock: prefix.block + marketId, volumeUSD: '1.25', liquidityUSD: '0.2' },
  }));
  const accountPositions = [0, 1].map((marketId): IndexerDocument => ({
    collection: 'accountPositions', id: marketId + '-user', blockHeight: prefix.block, timestamp: prefix.timestamp,
    data: { id: marketId + '-user', marketId, account: 'user', yesShares: '1' },
  }));
  const ready = async () => true;
  const verify = (repo: MemoryRepository, rows: IndexerDocument[], scope = { markets, accountPositions }) =>
    verifyStatsCoreReconciliation(repo, admission, prefix.block, prefix.hash, rows, null, null, scope);

  it('waits for bundled telemetry only when the query selects a Polkamarkt root', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(prefix.timestamp * 1000);
    const { repo, rows } = await coreFixture();
    await repo.upsertMany([...markets, ...accountPositions]);
    const schema = createSchema();
    const source = `query Telemetry($withMarket: Boolean!) {
      markets: assets(first: 1) { totalCount }
      poolXYKs(first: 1) { totalCount }
      ...View @include(if: $withMarket)
    }
    fragment View on Query { selected: markets(first: 1) { totalCount } }`;
    const run = (withMarket: boolean) => graphql({ schema, source, variableValues: { withMarket },
      contextValue: { repository: repo } });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const standalone = await run(false);
      expect(standalone.errors?.[0].extensions.code).toBe('STATS_CORE_NOT_READY');
      expect(vi.getTimerCount()).toBe(0);
      const bundled = run(true);
      await vi.advanceTimersByTimeAsync(50);
      expect(vi.getTimerCount()).toBe(1);
      await verify(repo, rows);
      await vi.advanceTimersByTimeAsync(100);
      const published = await bundled;
      expect(published.errors).toBeUndefined();
      expect(published.data?.selected).toMatchObject({ totalCount: 2 });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['published', 'snapshot', 'unproven', 'timeout', 'advanced'])('bounds the initial publication wait for %s views', async (kind) => {
    vi.spyOn(Date, 'now').mockReturnValue(prefix.timestamp * 1000);
    const { repo, rows } = await coreFixture();
    await repo.upsertMany([...markets, ...accountPositions]);
    const schema = createSchema();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const result = graphql({ schema, contextValue: { repository: repo }, source: `{
        markets(first:2){ totalCount } accountPositions(first:2, where:{account:{equalTo:"user"}}){ totalCount }
        polkamarktSignals { activeMarkets } assets(first:1){ totalCount } poolXYKs(first:1){ totalCount }
      }` });
      await vi.advanceTimersByTimeAsync(50);
      expect(vi.getTimerCount()).toBe(1);
      if (kind === 'snapshot') {
        await vi.advanceTimersByTimeAsync(7100);
        expect(vi.getTimerCount()).toBe(1);
      }
      if (kind === 'published' || kind === 'snapshot') await verify(repo, rows);
      if (kind === 'unproven') await verifyStatsCoreReconciliation(repo, admission, prefix.block, prefix.hash, rows);
      if (kind === 'advanced') await repo.upsert(statsReconciliationPending(admission, prefix.block + 1, prefix.hash));
      await vi.advanceTimersByTimeAsync(8100);
      const response = await result;
      if (kind === 'published' || kind === 'snapshot') {
        expect(response.errors).toBeUndefined();
        expect(response.data).toMatchObject({ markets: { totalCount: 2 }, accountPositions: { totalCount: 2 },
          polkamarktSignals: { activeMarkets: 1 } });
      } else {
        expect(response.errors?.[0].extensions.code).toBe(kind === 'advanced' ? 'STATS_CORE_CHANGED'
          : kind === 'unproven' ? 'STATS_CURRENT_VIEW_UNAVAILABLE' : 'STATS_CORE_NOT_READY');
      }
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('denies retained rows without a proof and fences the combined markets, signals and positions query', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(prefix.timestamp * 1000);
    const { repo, rows } = await coreFixture();
    await repo.upsertMany([...markets, ...accountPositions]);
    await verifyStatsCoreReconciliation(repo, admission, prefix.block, prefix.hash, rows);
    const schema = createSchema();
    const run = (source: string, variableValues = {}) => graphql({ schema, source, variableValues, contextValue: { repository: repo } });
    for (const field of ['markets(first:1){totalCount}', 'market(id:"0"){title}', 'polkamarktSignals{activeMarkets}', 'accountPositions(first:1){totalCount}']) {
      expect((await run('{' + field + '}')).errors?.[0].extensions.code).toBe('STATS_CURRENT_VIEW_UNAVAILABLE');
    }
    const refresh = async () => {
      await repo.upsert(statsReconciliationPending(admission, prefix.block, prefix.hash));
      await verify(repo, rows);
    };
    await refresh();
    const page = `query Page($m: Cursor, $p: Cursor) {
      market(id:"0") { title }
      markets(first:1, after:$m, orderBy:[ID_ASC]) { edges { node { marketId } } pageInfo { endCursor } }
      polkamarktSignals { activeMarkets liquidityUsd totalVolumeUsd }
      accountPositions(first:1, after:$p, where:{account:{equalTo:"user"}}) {
        totalCount edges { node { id } } pageInfo { endCursor }
      }
    }`;
    const first = await run(page);
    expect(first.errors).toBeUndefined();
    expect(first.data).toMatchObject({ market: { title: 'Question 0' }, markets: { edges: [{ node: { marketId: 0 } }] },
      polkamarktSignals: { activeMarkets: 1, liquidityUsd: '0.4', totalVolumeUsd: '2.5' },
      accountPositions: { totalCount: 2 } });
    const cursor = (field: string) => (first.data![field] as { pageInfo: { endCursor: string } }).pageInfo.endCursor;
    const m = cursor('markets'), p = cursor('accountPositions');
    expect(m && p).toBeTruthy();
    const second = await run(page, { m, p });
    expect(second.errors).toBeUndefined();
    expect(second.data?.markets).toMatchObject({ edges: [{ node: { marketId: 1 } }] });
    expect(second.data?.accountPositions).not.toEqual(first.data?.accountPositions);
    const finish = await statsCoreReadBoundary(repo, 'markets', [], ready);
    await refresh();
    await expect(finish([])).rejects.toMatchObject({ code: 'STATS_CORE_CHANGED' });
    for (const cursors of [{ m }, { p }]) expect((await run(page, cursors)).errors?.length).toBeGreaterThan(0);
    expect(await indexerCapabilities(repo, true)).toMatchObject({ currentViewsReady: false, entitlementsReady: false });
    await expect(assertStatsPublicRead(repo, 'accountMeta', [], ready)).rejects.toMatchObject({ code: 'STATS_ENTITLEMENTS_UNAVAILABLE' });
    await expect(assertStatsPublicRead(repo, 'markets', [], async () => false)).rejects.toMatchObject({ code: 'STATS_CORE_NOT_READY' });
  });

  it.each(['missing', 'stale', 'duplicate', 'extra', 'gap', 'positions'] as const)('keeps unverified %s rows private without interrupting core', async (kind) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { repo, rows } = await coreFixture();
    await repo.upsertMany([...markets, ...accountPositions]);
    if (kind === 'missing') await repo.deleteMany('markets', ['0']);
    if (kind === 'stale') {
      await repo.deleteMany('markets', ['0']);
      await repo.upsert({ ...markets[0]!, blockHeight: prefix.block - 1 });
    }
    if (kind === 'extra') await repo.upsert({ ...markets[0]!, id: '2', data: { ...markets[0]!.data, id: '2', marketId: 2 } });
    if (kind === 'positions') await repo.deleteMany('accountPositions', ['0-user']);
    if (kind === 'gap') await repo.deleteMany('markets', ['0']);
    const expected = kind === 'duplicate' ? [...markets, markets[0]!] : kind === 'gap' ? [markets[1]!] : markets;
    expect(await verify(repo, rows, { markets: expected, accountPositions })).toBe(true);
    expect(await assertStatsPublicRead(repo, 'assets', [], ready)).toBe(true);
    if (kind === 'positions') expect(await assertStatsPublicRead(repo, 'markets', [], ready)).toBe(true);
    else await expect(assertStatsPublicRead(repo, 'markets', [], ready)).rejects.toMatchObject({ code: 'STATS_CURRENT_VIEW_UNAVAILABLE' });
    await expect(assertStatsPublicRead(repo, 'accountPositions', [], ready)).rejects.toMatchObject({ code: 'STATS_CURRENT_VIEW_UNAVAILABLE' });
  });

  it('accepts an explicitly empty position inventory, rejects missing or malformed proofs and invalidates reads before writes', async () => {
    const { repo, rows } = await coreFixture();
    await repo.upsertMany(markets);
    await verifyStatsCoreReconciliation(repo, admission, prefix.block, prefix.hash, rows, null, null, { markets });
    expect(await assertStatsPublicRead(repo, 'markets', [], ready)).toBe(true);
    await expect(assertStatsPublicRead(repo, 'accountPositions', [], ready)).rejects.toThrow('complete reconciliation');
    await repo.upsert(statsReconciliationPending(admission, prefix.block, prefix.hash));
    await verify(repo, rows, { markets, accountPositions: [] });
    const finish = await statsCoreReadBoundary(repo, 'accountPositions', [], ready);
    const receipt = (await repo.get('updatesStreams', STATS_RECONCILIATION_ID))!;
    await repo.upsert({ ...receipt, data: { ...receipt.data, polkamarkt: { markets: { rows: 2, normalizedRowsSha256: 'bad' } } } });
    await expect(assertStatsPublicRead(repo, 'markets', [], ready)).rejects.toThrow('complete reconciliation');
    await repo.upsert(statsReconciliationPending(admission, prefix.block, prefix.hash));
    await expect(finish([])).rejects.toMatchObject({ code: 'STATS_CORE_CHANGED' });
  });
});



describe('verified core projections with coherent reads', () => {
  it('publishes only core capability after all complete row sets match; never certifies full views or entitlements', async () => {
    const { repo, rows } = await coreFixture();
    expect((await indexerCapabilities(repo, true)).coreViewsReady).toBe(false);
    await verifyStatsCoreReconciliation(repo, admission, prefix.block, prefix.hash, rows);
    expect(await indexerCapabilities(repo, true)).toMatchObject({ coreViewsReady: true, currentViewsReady: false, entitlementsReady: false });
    expect((await indexerCapabilities(repo, false)).coreViewsReady).toBe(false);
    await expect(assertStatsPublicRead(repo, 'assets', [], async () => false)).rejects.toThrow('not ready');
    await expect(assertStatsPublicRead(repo, 'orderBookOrders', [], async () => true)).rejects.toThrow('complete reconciliation');
  });
  it.each(['missing', 'extra', 'corrupt'] as const)('rejects %s rows and leaves interrupted refresh unavailable', async (kind) => {
    const { repo, rows } = await coreFixture();
    if (kind === 'missing') await repo.deleteMany('assets', ['asset']);
    if (kind === 'extra') await repo.upsert({ ...rows[0]!, id: 'retired', data: { id: 'retired' } });
    if (kind === 'corrupt') await repo.upsert({ ...rows[0]!, data: { ...rows[0]!.data, priceUSD: '2' } });
    await expect(verifyStatsCoreReconciliation(repo, admission, prefix.block, prefix.hash, rows)).rejects.toThrow('core');
    expect((await indexerCapabilities(repo, true)).coreViewsReady).toBe(false);
  });
  it('rejects a same-height refresh crossing an in-flight read even if the final rows are identical', async () => {
    const { repo, rows } = await coreFixture();
    await verifyStatsCoreReconciliation(repo, admission, prefix.block, prefix.hash, rows);
    const finish = await statsCoreReadBoundary(repo, 'assets', [], async () => true);
    await repo.upsert(statsReconciliationPending(admission, prefix.block, prefix.hash));
    await verifyStatsCoreReconciliation(repo, admission, prefix.block, prefix.hash, rows);
    await expect(finish({ rows: 'partially observed' })).rejects.toThrow('changed during the read');
  });
  it('rejects malformed receipt hashes, old head receipts, and forged full-view claims', async () => {
    const { repo, rows } = await coreFixture();
    await verifyStatsCoreReconciliation(repo, admission, prefix.block, prefix.hash, rows);
    const marker = (await repo.get('updatesStreams', STATS_RECONCILIATION_ID))!;
    for (const change of [{ hash: hash(90) }, { normalizedRowsSha256: 'bad' }, { ready: false }, { policyHash: hash(90) }]) {
      await repo.upsert({ ...marker, data: { ...marker.data, ...change } });
      expect((await indexerCapabilities(repo, true)).coreViewsReady).toBe(false);
    }
  });
  it('uses actual health for current queries and subscriptions after a stopped worker', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(prefix.timestamp * 1000);
    const { repo, rows } = await coreFixture();
    await verifyStatsCoreReconciliation(repo, admission, prefix.block, prefix.hash, rows);
    const schema = createSchema(), query = { schema, source: '{ assets { nodes { id priceUSD } } }', contextValue: { repository: repo } };
    expect((await graphql(query)).errors).toBeUndefined();
    await repo.upsert(createPersistedWorkerStatusDocument({ lifecycle: 'stopped', startupComplete: true,
      latestFinalizedBlock: prefix.block, latestIndexedBlock: prefix.block, lag: 0,
      lastSuccessfulIndexTimestamp: prefix.timestamp, lastError: null, lastErrorTimestamp: null }, prefix.timestamp));
    expect((await graphql(query)).errors?.[0]?.message).toContain('not ready');
    const result = await subscribe({ schema, document: parse('subscription { orderBooks(id:["book"]) { id } }'), contextValue: { repository: repo } });
    expect('next' in result).toBe(true);
    if ('next' in result) await expect(result.next()).rejects.toThrow();
  });
  it('rejects a GraphQL query that sees a partial multi-chunk refresh', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(prefix.timestamp * 1000);
    const { repo, rows } = await coreFixture();
    await verifyStatsCoreReconciliation(repo, admission, prefix.block, prefix.hash, rows);
    const original = repo.query.bind(repo);
    vi.spyOn(repo, 'query').mockImplementation(async (collection, args) => {
      if (collection === 'assets') await repo.upsert(statsReconciliationPending(admission, prefix.block, prefix.hash));
      return original(collection, args);
    });
    const result = await graphql({ schema: createSchema(), source: '{ assets { nodes { id } } }', contextValue: { repository: repo } });
    expect(result.errors?.[0]?.message).toContain('changed during the read');
  });
  it('keeps two core pages within one generation and rejects changed heads, scopes, or legacy cursors', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(prefix.timestamp * 1000);
    const { repo, rows } = await coreFixture();
    const extra = ['asset-b', 'asset-c'].map((id) => ({ ...rows[0]!, id, data: { ...rows[0]!.data, id } }));
    await repo.upsertMany(extra);
    const complete = [...rows, ...extra];
    await verifyStatsCoreReconciliation(repo, admission, prefix.block, prefix.hash, complete);
    const schema = createSchema();
    const query = (after?: string, collection = 'assets', order = 'ID_ASC', filter = '') => graphql({ schema,
      source: `query($after:Cursor){ ${collection}(first:1,after:$after,orderBy:${order}${filter}) { edges { cursor node { id } } pageInfo { endCursor hasNextPage } } }`,
      variableValues: { after }, contextValue: { repository: repo } });
    const first = await query(); expect(first.errors).toBeUndefined();
    const page = first.data?.assets as { edges: Array<{ cursor: string; node: { id: string } }>; pageInfo: { endCursor: string } };
    expect(page.edges[0]?.node.id).toBe('asset'); expect(page.edges[0]?.cursor).toBe(page.pageInfo.endCursor);
    const after = page.pageInfo.endCursor;
    const second = await query(after); expect(second.errors).toBeUndefined();
    expect(second.data?.assets).toMatchObject({ edges: [{ node: { id: 'asset-b' } }] });
    for (const result of [await query(after, 'poolXYKs'), await query(after, 'assets', 'ID_DESC'),
      await query(after, 'assets', 'ID_ASC', ',filter:{id:{equalTo:"asset-b"}}'), await query('0'),
      await query(JSON.parse(Buffer.from(after.slice('pscg1.'.length), 'base64url').toString()).cursor)]) {
      expect(result.errors?.length).toBeGreaterThan(0);
    }
    const nextBlock = prefix.block + 1, nextTimestamp = prefix.timestamp + 6;
    const cursor = await statsBlockCursor(repo, admission, nextBlock, RECOVERY_CHECKPOINT.hash, prefix.hash, nextTimestamp);
    const nextRows = complete.map(row => ({ ...row, blockHeight: nextBlock, timestamp: nextTimestamp,
      data: row.collection === 'updatesStreams' ? { ...row.data, block: nextBlock } : row.data }));
    await repo.upsertMany([cursor, ...nextRows, statsReconciliationPending(admission, nextBlock, RECOVERY_CHECKPOINT.hash),
      { collection: 'updatesStreams', id: 'chainState', blockHeight: nextBlock, timestamp: nextTimestamp,
        data: { id: 'chainState', block: nextBlock, data: JSON.stringify({ lastIndexedBlock: nextBlock, blockHash: RECOVERY_CHECKPOINT.hash, blockTimestamp: nextTimestamp, genesisHash: SORA_MAINNET_GENESIS_HASH }) } },
      { collection: 'networkSnapshots', id: `block-${nextBlock}`, blockHeight: nextBlock, timestamp: nextTimestamp,
        data: { id: `block-${nextBlock}`, type: 'BLOCK', timestamp: nextTimestamp, accounts: null } },
      createPersistedWorkerStatusDocument({ lifecycle: 'running', startupComplete: true, latestFinalizedBlock: nextBlock,
        latestIndexedBlock: nextBlock, lag: 0, lastSuccessfulIndexTimestamp: nextTimestamp, lastError: null, lastErrorTimestamp: null }, nextTimestamp)]);
    vi.spyOn(Date, 'now').mockReturnValue(nextTimestamp * 1000);
    await verifyStatsCoreReconciliation(repo, admission, nextBlock, RECOVERY_CHECKPOINT.hash, nextRows);
    expect((await query(after)).errors?.[0]?.message).toContain('generation changed');
    expect((await query()).errors).toBeUndefined();
  });
  it('rejects old cursors after same-head reconciliation and unanchored core offsets', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(prefix.timestamp * 1000);
    const { repo, rows } = await coreFixture();
    await verifyStatsCoreReconciliation(repo, admission, prefix.block, prefix.hash, rows);
    const schema = createSchema(), contextValue = { repository: repo };
    const first = await graphql({ schema, source: '{ assets(first:1) { pageInfo { endCursor } } }', contextValue });
    const after = (first.data?.assets as { pageInfo: { endCursor: string } }).pageInfo.endCursor;
    await repo.upsert(statsReconciliationPending(admission, prefix.block, prefix.hash));
    await verifyStatsCoreReconciliation(repo, admission, prefix.block, prefix.hash, rows);
    const next = await graphql({ schema, source: 'query($after:Cursor){ assets(first:1,after:$after){ nodes{id} } }', variableValues: { after }, contextValue });
    expect(next.errors?.[0]?.message).toContain('generation changed');
    for (const source of ['{assets(first:1,offset:1){nodes{id}}}', '{assets(last:1){nodes{id}}}', 'query($after:Cursor){assets(first:1,before:$after){nodes{id}}}']) {
      expect((await graphql({ schema, source, variableValues: { after }, contextValue })).errors?.[0]?.message).toContain('forward generation-bound');
    }
  });
  it.each(['assets', 'poolXYKs', 'indexerCapabilities'] as const)('rejects an operation mixing an earlier assets result with a later %s generation', async (laterField) => {
    vi.spyOn(Date, 'now').mockReturnValue(prefix.timestamp * 1000);
    const { repo, rows } = await coreFixture();
    await verifyStatsCoreReconciliation(repo, admission, prefix.block, prefix.hash, rows);
    const schema = createSchema(), fields = schema.getQueryType()!.getFields();
    const originalAssets = fields.assets!.resolve!, originalLater = fields[laterField]!.resolve!;
    let firstDone!: () => void;
    const firstCompleted = new Promise<void>(resolve => { firstDone = resolve; });
    const afterRefresh = async (parent: unknown, args: unknown, context: unknown, info: any) => {
      await firstCompleted;
      await repo.upsert(statsReconciliationPending(admission, prefix.block, prefix.hash));
      await verifyStatsCoreReconciliation(repo, admission, prefix.block, prefix.hash, rows);
      return originalLater(parent, args, context, info);
    };
    fields.assets!.resolve = async (parent, args, context, info) => {
      if (info.path.key === 'second') return afterRefresh(parent, args, context, info);
      const result = await originalAssets(parent, args, context, info); firstDone(); return result;
    };
    if (laterField !== 'assets') fields[laterField]!.resolve = afterRefresh;
    const second = laterField === 'indexerCapabilities' ? 'indexerCapabilities { coreViewsReady indexedBlock }' : `${laterField}(first:1){nodes{id}}`;
    const result = await graphql({ schema, source: `{first:assets(first:1){nodes{id}} second:${second}}`, contextValue: { repository: repo } });
    expect(result.errors?.some(error => error.message.includes('generation changed within the operation'))).toBe(true);
    expect(result.data).toBeNull();
  });
  it('allows multiple current-core roots and capability in one unchanged operation', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(prefix.timestamp * 1000);
    const { repo, rows } = await coreFixture();
    await verifyStatsCoreReconciliation(repo, admission, prefix.block, prefix.hash, rows);
    const result = await graphql({ schema: createSchema(), source: '{ a:assets(first:1){nodes{id}} b:assets(first:1){nodes{id}} poolXYKs(first:1){nodes{id}} indexerCapabilities{coreViewsReady} }', contextValue: { repository: repo } });
    expect(result.errors).toBeUndefined();
    expect(result.data?.indexerCapabilities).toMatchObject({ coreViewsReady: true });
  });
  it('emits successive reconciled generations on one real subscription and rejects a later stopped worker', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(prefix.timestamp * 1000);
    const { repo, rows } = await coreFixture();
    await verifyStatsCoreReconciliation(repo, admission, prefix.block, prefix.hash, rows);
    vi.spyOn(repo, 'watch').mockImplementation(async function* () {
      for (let index = 0; index < 3; index++) yield { collection: 'orderBooks', id: 'book', mutationType: 'UPDATE' } as const;
    });
    const bounded = createMaterializationBudgetedRepository(repo, 16 * 1024 * 1024);
    const result = await subscribe({ schema: createSchema(), document: parse('subscription { orderBooks(id:["book"]){id _entity} }'),
      contextValue: { repository: bounded.repository, streamingRepository: repo } });
    expect('next' in result).toBe(true);
    if (!('next' in result)) throw new Error('Expected a subscription iterator');
    try {
      const first = await result.next(); expect(first.value!.errors).toBeUndefined();
      const firstBytes = bounded.budget.usedBytes;
      await repo.upsert(statsReconciliationPending(admission, prefix.block, prefix.hash));
      const nextRows = rows.map(row => row.collection === 'orderBooks' ? { ...row, data: { ...row.data, price: '2' } } : row);
      await repo.upsertMany(nextRows);
      await verifyStatsCoreReconciliation(repo, admission, prefix.block, prefix.hash, nextRows);
      const second = await result.next(); expect(second.value!.errors).toBeUndefined();
      expect(second.value!.data?.orderBooks).toMatchObject({ id: 'book', _entity: { price: '2' } });
      expect(bounded.budget.usedBytes).toBeGreaterThan(firstBytes);
      await repo.upsert(createPersistedWorkerStatusDocument({ lifecycle: 'stopped', startupComplete: true,
        latestFinalizedBlock: prefix.block, latestIndexedBlock: prefix.block, lag: 0,
        lastSuccessfulIndexTimestamp: prefix.timestamp, lastError: null, lastErrorTimestamp: null }, prefix.timestamp));
      expect((await result.next()).value!.errors?.[0]?.message).toContain('not ready');
    } finally { await result.return?.(); }
  });
  it('rejects a core subscription emission crossing a refresh and retains the supplied aggregate budget', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(prefix.timestamp * 1000);
    const { repo, rows } = await coreFixture();
    await verifyStatsCoreReconciliation(repo, admission, prefix.block, prefix.hash, rows);
    vi.spyOn(repo, 'watch').mockImplementation(async function* () {
      yield { collection: 'orderBooks', id: 'book', mutationType: 'UPDATE' } as const;
      yield { collection: 'orderBooks', id: 'book', mutationType: 'UPDATE' } as const;
    });
    const get = repo.get.bind(repo);
    vi.spyOn(repo, 'get').mockImplementation(async (collection, id) => {
      if (collection === 'orderBooks') await repo.upsert(statsReconciliationPending(admission, prefix.block, prefix.hash));
      return get(collection, id);
    });
    const bounded = createMaterializationBudgetedRepository(repo, 16 * 1024 * 1024);
    const result = await subscribe({ schema: createSchema(), document: parse('subscription { orderBooks(id:["book"]){id _entity} }'),
      contextValue: { repository: bounded.repository, streamingRepository: repo } });
    if (!('next' in result)) throw new Error('Expected a subscription iterator');
    try {
      expect((await result.next()).value!.errors?.[0]?.message).toContain('changed during the read');
      await bounded.budget.materialize(async () => 'x'.repeat(bounded.budget.maximumBytes));
      expect((await result.next()).value!.errors?.[0]?.extensions.code).toBe('GRAPHQL_EXECUTION_MEMORY_LIMIT_EXCEEDED');
    } finally { await result.return?.(); }
  });
  it('requires retained repair evidence and refuses account-count predicates', async () => {
    const repo = await fixture();
    const result = await graphql({ schema: createSchema(), source: '{ networkSnapshots(orderBy:ACCOUNTS_DESC) { totalCount } }', contextValue: { repository: repo } });
    expect(result.errors?.length).toBeGreaterThan(0);
    await repo.deleteMany('updatesStreams', [STATS_VOLUME_REPAIR_ID]);
    await expect(requireStatsRecoveryState(repo, admission)).rejects.toThrow('network volume repair');
  });
});


describe('pure private clone admission', () => {
  async function qualified() {
    const databaseFiles = await readFile(new URL('./fixtures/stats-prefix-files.json', import.meta.url));
    const nativeAudit = await readFile(new URL('./fixtures/stats-prefix-native.json', import.meta.url));
    const sha = (raw: Uint8Array) => createHash('sha256').update(raw).digest('hex');
    const sourceQualification = { databaseFilesSha256: sha(databaseFiles), nativeAuditSha256: sha(nativeAudit),
      completionReceiptSha256: '6d0618532b04d9cfa4f3e2a0687d3798b7955ace84e553125200e561f43315a4' };
    const receipt = { schema: 'sora-nexus-stats-history-clone-qualification-v1',
      sourceDatabasePath: admission.sourceDatabasePath, databasePath: admission.databasePath, prefix: admission.prefix,
      databaseFilesSha256: sha(databaseFiles), nativeAuditSha256: sha(nativeAudit), sourceQualification,
      sourceStopped: true, sourceLockHeldDuringCopy: true, sourceFilesUnchanged: true, targetFilesMatchSource: true,
      targetIndependentInodes: true, nativeReadOnly: true, nativeExitCode: 0, nativeBeforeAfterFilesUnchanged: true,
      nativeOutputMatchesSource: true, nativeValidationMode: 'inherited-exact-source-bytes',
      exhaustiveNativeExecutedOnClone: false, normalizedScanExecutedOnClone: true, volumeRepairMarkerSha256: admission.qualification.volumeRepairMarkerSha256,
      entitlementsReady: false, productionChanged: false, files: 499, logicalBytes: 18_786_660_488 };
    const executorReceipt = Buffer.from(JSON.stringify(receipt));
    const approved = { ...admission, qualification: { ...admission.qualification,
      databaseFilesSha256: sha(databaseFiles), nativeAuditSha256: sha(nativeAudit), executorReceiptSha256: sha(executorReceipt) } };
    const repo = await fixture();
    await repo.deleteMany('updatesStreams', [STATS_ADMISSION_ID, STATS_CURSOR_ID]);
    const native = JSON.parse(nativeAudit.toString());
    await repo.upsert({ collection: 'updatesStreams', id: 'chainIdentity', blockHeight: native.identity.block,
      timestamp: SORA_LEGACY_IDENTITY_ANCHOR.timestamp, data: native.identity });
    return { repo, approved, receipt, bytes: { databaseFiles, nativeAudit, executorReceipt } };
  }
  it('requires exact retained source evidence and prepares only three rows without mutating the clone', async () => {
    const { repo, approved, bytes } = await qualified();
    const before = await repo.list('updatesStreams');
    const seed = await prepareStatsRecoverySeed(repo, approved, bytes);
    expect(seed.map((row) => row.id)).toEqual([STATS_ADMISSION_ID, STATS_CURSOR_ID, STATS_RECONCILIATION_ID]);
    expect(await repo.list('updatesStreams')).toEqual(before);
    await repo.upsertMany(seed);
    expect((await requireStatsRecoveryState(repo, approved)).lastIndexedBlock).toBe(prefix.block);
    await expect(prepareStatsRecoverySeed(repo, approved, bytes)).rejects.toThrow('already carries');
  });
  it.each(['sourceStopped', 'sourceLockHeldDuringCopy', 'sourceFilesUnchanged', 'targetFilesMatchSource',
    'targetIndependentInodes', 'nativeReadOnly', 'nativeBeforeAfterFilesUnchanged', 'nativeOutputMatchesSource'] as const)
  ('rejects missing %s even when a changed executor receipt is explicitly pinned', async (field) => {
    const { approved, receipt, bytes } = await qualified();
    const executorReceipt = Buffer.from(JSON.stringify({ ...receipt, [field]: false }));
    const changed = { ...approved, qualification: { ...approved.qualification,
      executorReceiptSha256: createHash('sha256').update(executorReceipt).digest('hex') } };
    expect(() => validateStatsCloneQualification(changed, { ...bytes, executorReceipt })).toThrow(field);
  });
  it.each([
    { nativeValidationMode: 'repeated-exhaustive-clone-audit' },
    { exhaustiveNativeExecutedOnClone: true }, { normalizedScanExecutedOnClone: false },
  ])('rejects incorrect clone validation provenance %j', async (change) => {
    const { approved, receipt, bytes } = await qualified();
    const executorReceipt = Buffer.from(JSON.stringify({ ...receipt, ...change }));
    const changed = { ...approved, qualification: { ...approved.qualification,
      executorReceiptSha256: createHash('sha256').update(executorReceipt).digest('hex') } };
    expect(() => validateStatsCloneQualification(changed, { ...bytes, executorReceipt })).toThrow('binding differs');
  });
  it('rejects changed evidence bytes, wrong target, missing actual repair, and a changed native checkpoint', async () => {
    const { repo, approved, bytes } = await qualified();
    expect(() => validateStatsCloneQualification(approved, { ...bytes, nativeAudit: Buffer.from('{}') })).toThrow('pin');
    expect(() => validateStatsCloneQualification({ ...approved, databasePath: '/wrong' }, bytes)).toThrow('target');
    const state = (await repo.get('updatesStreams', 'chainState'))!;
    await repo.upsert({ ...state, data: { ...state.data, data: JSON.stringify({ ...JSON.parse(String(state.data.data)), blockHash: hash(88) }) } });
    await expect(prepareStatsRecoverySeed(repo, approved, bytes)).rejects.toThrow('checkpoint');
    await repo.upsert(state);
    await repo.deleteMany('updatesStreams', [STATS_VOLUME_REPAIR_ID]);
    await expect(prepareStatsRecoverySeed(repo, approved, bytes)).rejects.toThrow('repair');
  });
});


it('round-trips the stats cursor, null counters and verified core receipt in a fresh temporary native format-2 fixture', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'stats-native-unit-'));
  const databasePath = join(directory, 'fixture.kasumi');
  const config = { ...readConfig(), ...kasumiConfig(databasePath),
    kasumiDocumentCompression: 'none' as const, kasumiDocumentCacheMax: 0, kasumiDocumentCacheMaxBytes: 0 };
  const { repo: memory, rows } = await coreFixture();
  const approved = { ...admission, databasePath };
  const digest = statsEvidenceDigest(approved);
  await memory.upsert({ collection: 'updatesStreams', id: STATS_ADMISSION_ID, blockHeight: prefix.block, timestamp: null,
    data: { id: STATS_ADMISSION_ID, admission: approved, admissionDigest: digest } });
  const cursor = (await memory.get('updatesStreams', STATS_CURSOR_ID))!;
  await memory.upsert({ ...cursor, data: { ...cursor.data, admissionDigest: digest } });
  await memory.upsert(statsReconciliationPending(approved, prefix.block, prefix.hash));
  let native = new KasumiRepository(config);
  try {
    await native.prepare();
    for (const collection of INDEXER_COLLECTIONS) await native.upsertMany(await memory.list(collection));
    const scoped = restrictStatsRecoveryWrites(native, approved);
    await scoped.upsert({ collection: 'networkSnapshots', id: 'test-aggregate', blockHeight: prefix.block + 1,
      timestamp: prefix.timestamp + 6, data: { id: 'test-aggregate', type: 'DAY', accounts: 100, volumeUSD: '3.10000001' } });
    expect(await verifyStatsCoreReconciliation(scoped, approved, prefix.block, prefix.hash, rows)).toBe(true);
    await native.validateCompactIndexes();
    await native.close();
    native = KasumiRepository.openReadOnly(config); await native.prepare();
    expect((await requireStatsRecoveryState(native, approved)).lastIndexedBlock).toBe(prefix.block);
    expect((await indexerCapabilities(native, true)).coreViewsReady).toBe(true);
    expect((await native.get('networkSnapshots', 'test-aggregate'))?.data).toMatchObject({ accounts: null, volumeUSD: '3.10000001' });
    await native.validateCompactIndexes();
    await expect(initializePointsRecovery(native, approved.policy, 1)).rejects.toThrow('statistics-only');
  } finally { await native.close(); await rm(directory, { recursive: true, force: true }); }
});


/** No connection is started; private worker helpers are exercised with bounded fixture storage. */
function statsWorker(repo: MemoryRepository) {
  return new ChainIndexer({ ...readConfig(), ...kasumiStatsStorage(),
    chainStartBlock: prefix.block + 1, statsRecoveryAdmission: admission, burnRecoveryPolicy: admission.policy }, repo) as any;
}

describe('suffix startup retains exact rolling coverage', () => {
  async function windowsFixture() {
    const repo = await fixture(), start = prefix.timestamp - 30 * 86400;
    for (const [height, time] of [[prefix.block - 3, start - 1], [prefix.block - 2, start + 1],
      [prefix.block - 1, prefix.timestamp - 6]] as const) await repo.upsert({ collection: 'networkSnapshots', id: `block-${height}`,
        blockHeight: height, timestamp: time, data: { id: `block-${height}`, type: 'BLOCK', timestamp: time,
          accounts: 0, transactions: 1, swaps: 0, fees: '0', volumeUSD: '1.00000001', bridgeIncomingTransactions: 0, bridgeOutgoingTransactions: 0 } });
    return { repo, worker: statsWorker(repo) };
  }
  it('loads the preceding qualified window even when prefix equals configured suffix-start minus one', async () => {
    const { repo, worker } = await windowsFixture();
    const windows = await worker.initializeNetworkBackfillWindows(prefix.block);
    expect(windows).toHaveLength(4);
    expect(windows.find((row: any) => row.type === 'MONTH').totals.volumeUSD).toBe(14_340_000_030_000_000_000n);
    expect((await repo.get('networkSnapshots', `block-${prefix.block}`))?.data.accounts).toBe(99);
  });
  it.each(['gap', 'boundary', 'latest', 'malformed'] as const)('rejects %s rolling input instead of assuming empty history', async (kind) => {
    const { repo, worker } = await windowsFixture();
    if (kind === 'gap') await repo.deleteMany('networkSnapshots', [`block-${prefix.block - 1}`]);
    if (kind === 'boundary') await repo.deleteMany('networkSnapshots', [`block-${prefix.block - 3}`]);
    if (kind === 'latest') await repo.deleteMany('networkSnapshots', [`block-${prefix.block}`]);
    if (kind === 'malformed') vi.spyOn(repo, 'query').mockResolvedValue({ items: [], totalCount: 0 });
    await expect(worker.initializeNetworkBackfillWindows(prefix.block)).rejects.toThrow('Stats');
  });
});

describe('native stats rolling-history index seeks', () => {
  it.each(['valid', 'gap', 'out-of-order', 'boundary-id', 'missing-boundary', 'latest'] as const)(
    'keeps the four-row native scan budget with %s retained history', async (kind) => {
      const directory = await mkdtemp(join(tmpdir(), 'stats-window-seek-'));
      const kasumiPath = join(directory, 'fixture.kasumi');
      const config = { ...readConfig(), ...kasumiConfig(kasumiPath),
        kasumiDocumentCompression: 'none' as const, kasumiDocumentCacheMax: 0, kasumiDocumentCacheMaxBytes: 0,
        kasumiQueryMaxScannedRows: 4 };
      const native = new KasumiRepository(config), latest = prefix.timestamp, cutoff = latest - 30 * 86400;
      const block = (height: number, timestamp: number): IndexerDocument => ({ collection: 'networkSnapshots',
        id: `block-${height}`, blockHeight: height, timestamp, data: { id: `block-${height}`, type: 'BLOCK', timestamp,
          accounts: 0, transactions: 1, swaps: 0, fees: '7', volumeUSD: '1.00000001' } });
      try {
        const approved = admission;
        const worker = new ChainIndexer({ ...config, ...kasumiStatsStorage(approved, kasumiPath),
          chainStartBlock: prefix.block + 1, statsRecoveryAdmission: approved,
          burnRecoveryPolicy: approved.policy }, native) as any;
        await native.prepare();
        await native.upsertMany([
          ...Array.from({ length: 8 }, (_, i) => block(i + 1, cutoff - 100 + i)),
          // Lexical descending ID chooses block-9 before block-10 at this timestamp.
          block(9, cutoff - 1), block(10, cutoff - 1),
          block(11, cutoff), block(12, cutoff + 1), block(13, latest - 6), block(14, latest),
          // A later height can share the boundary timestamp; the admitted cap still applies.
          block(15, cutoff - 1), block(16, latest + 6),
        ]);
        if (kind === 'valid') {
          await expect(native.query('networkSnapshots', { first: 1, includeTotalCount: false,
            orderBy: ['BLOCK_HEIGHT_DESC'], filter: { and: [{ type: { equalTo: 'BLOCK' } },
              { timestamp: { lessThan: cutoff } }, { blockHeight: { lessThanOrEqualTo: 14 } }] } })).rejects.toThrow('4 row scan limit');
          await expect(native.query('networkSnapshots', { first: 1000, includeTotalCount: false,
            orderBy: ['BLOCK_HEIGHT_ASC'], filter: { and: [{ type: { equalTo: 'BLOCK' } },
              { timestamp: { greaterThanOrEqualTo: cutoff, lessThanOrEqualTo: latest } },
              { blockHeight: { lessThanOrEqualTo: 14 } }] } })).rejects.toThrow('4 row scan limit');
          const windows = await worker.initializeNetworkBackfillWindows(14);
          const month = windows.find((row: any) => row.type === 'MONTH');
          expect(month.blocks.map((row: any) => row.blockHeight)).toEqual([11, 12, 13, 14]);
          expect(month.totals).toMatchObject({ transactions: 4, fees: 28n, volumeUSD: 4_000_000_040_000_000_000n });
          expect((await native.get('networkSnapshots', 'block-15'))?.blockHeight).toBe(15);
        } else {
          if (kind === 'gap') await native.deleteMany('networkSnapshots', ['block-12']);
          if (kind === 'out-of-order') {
            await native.upsert(block(11, cutoff + 2));
            await native.upsert(block(12, cutoff + 1));
          }
          if (kind === 'boundary-id') {
            await native.deleteMany('networkSnapshots', ['block-10']);
            const malformed = block(10, cutoff - 1);
            await native.upsert({ ...malformed, id: 'wrong-id', data: { ...malformed.data, id: 'wrong-id' } });
          }
          if (kind === 'missing-boundary') await native.deleteMany('networkSnapshots', ['block-9', 'block-10']);
          if (kind === 'latest') await native.deleteMany('networkSnapshots', ['block-14']);
          await expect(worker.initializeNetworkBackfillWindows(14)).rejects.toThrow('Stats');
        }
      } finally { await native.close(); await rm(directory, { recursive: true, force: true }); }
    }
  );
});

it('reconciles retired core rows without loading unqualified auxiliary storage', async () => {
  const { repo } = await coreFixture(), worker = statsWorker(repo);
  worker.api = {};
  await repo.upsert({ collection: 'stakingStakers', id: 'retained', blockHeight: prefix.block, data: { id: 'retained' } });
  vi.spyOn(worker, 'loadAssetStorageDomain').mockResolvedValue({ assetInfos: [], tokenIssuances: [], nativeXorIssuance: 0n, assetMetadataAuthoritative: true });
  vi.spyOn(worker, 'loadPoolStorageDomain').mockResolvedValue({ poolProperties: [], poolReserves: [], poolIssuances: [], poolReservesAuthoritative: true });
  vi.spyOn(worker, 'loadDerivedStorageDomainWithStatus').mockImplementation(async (...args: any[]) => {
    expect(args[0]).toBe('orderBooks');
    return { value: { orderBooks: [], orderBookBids: [], orderBookAsks: [], orderBookLimitOrders: [] }, refreshed: true, authoritativeForGeneration: true };
  });
  vi.spyOn(worker, 'loadDerivedStorageDomain').mockImplementation(async (...args: any[]) => { expect(args[0]).toBe('farming'); return []; });
  const other = vi.spyOn(worker, 'loadPolkamarktStorageDomain').mockRejectedValue(new Error('noncore RPC must not run'));
  vi.spyOn(worker, 'buildAnalytics').mockResolvedValue({ orderBookActiveReserves: new Map(), network: new Map() });
  await worker.refreshDerivedStateInternal({}, prefix.block, prefix.timestamp, false, true);
  expect(other).not.toHaveBeenCalled();
  for (const collection of ['assets', 'poolXYKs', 'orderBooks'] as const) expect(await repo.list(collection)).toEqual([]);
  expect(await repo.get('stakingStakers', 'retained')).not.toBeNull();
  expect((await indexerCapabilities(repo, true)).coreViewsReady).toBe(true);
});


describe('Kasumi stats recovery transfer admission', () => {
  it('binds the unchanged logical admission, matching full-state digest and physical database identity', async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'pi-kasumi-admission-')));
    const receiptPath = join(directory, 'receipt.json');
    const digest = 'a'.repeat(64);
    const databaseId = '01'.repeat(16);
    const manifest = Buffer.alloc(80);
    manifest.write('KSLIVE03');
    Buffer.from(databaseId, 'hex').copy(manifest, 24);
    try {
      await writeFile(join(directory, 'MANIFEST'), manifest);
      const receipt = { schema: 'pi-kasumi-verified-transfer-v1', sourcePath: admission.databasePath, destinationPath: directory,
        databaseId, admissionDigest: statsEvidenceDigest(admission), rows: 42, sourceDigest: digest, destinationDigest: digest };
      const save = async (fields: Record<string, unknown>) => {
        const raw = JSON.stringify({ ...receipt, ...fields });
        await writeFile(receiptPath, raw);
        return createHash('sha256').update(raw).digest('hex');
      };
      const pin = await save({});
      expect(loadKasumiTransfer(receiptPath, pin, directory, admission)).toEqual(receipt);
      expect(() => loadKasumiTransfer(receiptPath, 'b'.repeat(64), directory, admission)).toThrow('pin differs');
      for (const fields of [{ destinationDigest: 'c'.repeat(64) }, { rows: 0 }, { sourcePath: directory },
        { databaseId: '03'.repeat(16) }, { admissionDigest: '0'.repeat(64) }]) {
        const forgedPin = await save(fields);
        expect(() => loadKasumiTransfer(receiptPath, forgedPin, directory, admission)).toThrow();
      }
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});


it('serves only fresh cursor-bound public burn activity through GraphQL', async () => {
  const { repo } = await coreFixture();
  vi.spyOn(Date, 'now').mockReturnValue(prefix.timestamp * 1_000);
  const { yoga } = createGraphQLHandler(readConfig(), repo);
  const source = '{ publicBurnActivity { startBlock throughBlock throughTimestamp burnCount burnedXor tonswapCount tonswapXor } }';
  const query = async () => {
    const response = await yoga.fetch('http://localhost/graphql', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: source }),
    });
    expect(response.status).toBe(200);
    return await response.json() as { data?: { publicBurnActivity: unknown }; errors?: unknown[] };
  };
  expect((await query()).data?.publicBurnActivity).toBeNull();
  const current = (await repo.get('updatesStreams', STATS_CURSOR_ID))!;
  const previous = { ...current, blockHeight: prefix.block - 1, data: { ...current.data, hash: current.data.parentHash } };
  observePublicBurnActivity(previous, current, () => [{
    collection: 'xorBurns', id: 'fixture', data: { amount: '0.000000000000000001', campaign: 'tonswap' },
  }]);
  await repo.upsert(current);
  const value = await query();
  expect(value.errors).toBeUndefined();
  expect(value.data?.publicBurnActivity).toEqual({ startBlock: prefix.block, throughBlock: prefix.block,
    throughTimestamp: prefix.timestamp, burnCount: 1, burnedXor: '0.000000000000000001', tonswapCount: 1, tonswapXor: '0.000000000000000001' });
  vi.spyOn(Date, 'now').mockReturnValue((prefix.timestamp + 61) * 1_000);
  expect((await query()).data?.publicBurnActivity).toBeNull();
});

it('verifies a pinned archive prefix, binds it at first startup and carries it across restarts exactly once', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'burn-activity-prefix-'));
  try {
    const path = join(directory, 'prefix.json');
    const archive = { schema: 'pi-public-burn-prefix-v1', genesisHash: admission.policy.genesisHash,
      policyHash: admission.policy.policyHash, admissionDigest: statsEvidenceDigest(admission),
      startBlock: prefix.block + 1, startParentHash: prefix.hash, throughBlock: prefix.block + 6,
      throughHash: hash(42), throughTimestamp: prefix.timestamp + 36, burnCount: 2, burnedXor: '101.250000000000000001',
      tonswapCount: 1, tonswapXor: '1.25', sourceSha256: 'c'.repeat(64) };
    const write = async (raw: string) => {
      await writeFile(path, raw);
      return createHash('sha256').update(raw).digest('hex');
    };
    const pin = await write(JSON.stringify(archive, null, 2) + '\n');
    expect(loadPublicBurnPrefix(undefined, undefined, admission)).toBeNull();
    expect(() => loadPublicBurnPrefix(path, undefined, admission)).toThrow();
    expect(() => loadPublicBurnPrefix(path, '4'.repeat(64), admission)).toThrow();
    const proof = loadPublicBurnPrefix(path, pin, admission)!;
    const cursor = (height: number, blockHash: string, parentHash: string, timestamp: number): IndexerDocument => ({
      collection: 'updatesStreams', id: STATS_CURSOR_ID, blockHeight: height, timestamp: null,
      data: { id: STATS_CURSOR_ID, block: height, hash: blockHash, parentHash, entitlementsReady: false,
        blockTimestamp: timestamp, admissionDigest: archive.admissionDigest },
    });
    const previous = cursor(archive.throughBlock, archive.throughHash, hash(41), archive.throughTimestamp);
    const current = cursor(archive.throughBlock + 1, hash(43), archive.throughHash, archive.throughTimestamp + 6);
    const invalid = structuredClone(current);
    const mismatched = structuredClone(previous);
    mismatched.data.blockTimestamp = archive.throughTimestamp + 1;
    observePublicBurnActivity(mismatched, invalid, () => [], proof);
    expect(readPublicBurnActivity(invalid)).toBeNull();
    observePublicBurnActivity(previous, current, () => [
      { collection: 'xorBurns', id: 'fixture', data: { amount: '1.1', campaign: 'tonswap' } },
    ], proof);
    expect(current.data.publicBurnPrefixSha256).toBe(pin);
    const next = cursor(archive.throughBlock + 2, hash(44), hash(43), archive.throughTimestamp + 12);
    observePublicBurnActivity(structuredClone(current), next, () => [], proof);
    expect(readPublicBurnActivity(next)).toEqual({ startBlock: archive.startBlock, throughBlock: next.blockHeight,
      throughTimestamp: next.data.blockTimestamp, burnCount: 3, burnedXor: '102.350000000000000001', tonswapCount: 2, tonswapXor: '2.35' });
    expect(next.data.publicBurnPrefixSha256).toBe(pin);
    next.data.publicBurnPrefixSha256 = 'f'.repeat(64);
    expect(readPublicBurnActivity(next)).toBeNull();
    for (const change of [
      { genesisHash: hash(1) }, { throughHash: hash(0) }, { policyHash: hash(2) }, { admissionDigest: 'f'.repeat(64) },
      { startBlock: archive.throughBlock + 1 }, { startBlock: prefix.block }, { throughBlock: archive.throughBlock + 1000 },
      { sourceSha256: '' }, { tonswapCount: 3 }, { tonswapXor: '4000' }, { burnedXor: '1e4' }, { owner: 'untrusted' },
    ]) {
      const bad = await write(JSON.stringify({ ...archive, ...change }));
      expect(() => loadPublicBurnPrefix(path, bad, admission)).toThrow();
    }
    const duplicate = await write(JSON.stringify(archive).replace('{', '{"burnCount":999,'));
    expect(() => loadPublicBurnPrefix(path, duplicate, admission)).toThrow();
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('joins disjoint authenticated burn intervals once and keeps a re-seeded cursor within its own coverage', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'burn-history-'));
  try {
    const archive = { schema: 'pi-public-burn-prefix-v1', genesisHash: admission.policy.genesisHash,
      policyHash: admission.policy.policyHash, admissionDigest: statsEvidenceDigest(admission), startBlock: prefix.block + 1,
      startParentHash: prefix.hash, throughBlock: prefix.block + 2, throughHash: hash(41), throughTimestamp: prefix.timestamp + 12,
      burnCount: 1, burnedXor: '0.000000000000000003', tonswapCount: 0, tonswapXor: '0', sourceSha256: 'c'.repeat(64) };
    const base = { ...archive, startBlock: archive.throughBlock + 1, startParentHash: archive.throughHash,
      throughBlock: archive.throughBlock + 1, throughHash: hash(42), throughTimestamp: archive.throughTimestamp + 6,
      burnedXor: '100000000000000000000.000000000000000001', tonswapCount: 1, tonswapXor: '100000000000000000000.000000000000000001' };
    const persist = async (name: string, data: Record<string, unknown>) => {
      const path = join(directory, name);
      const raw = JSON.stringify(data);
      await writeFile(path, raw);
      return [path, createHash('sha256').update(raw).digest('hex')];
    };
    const [earlierPath, earlierPin] = await persist('earlier', archive);
    const [basePath, basePin] = await persist('base', base);
    const env = { PUBLIC_BURN_HISTORY_PATH: earlierPath, PUBLIC_BURN_HISTORY_SHA256: earlierPin,
      PUBLIC_BURN_PREFIX_PATH: basePath, PUBLIC_BURN_PREFIX_SHA256: basePin };
    const history = loadPublicBurnHistory(admission, env)!;
    const cursor = (height: number, blockHash: string, parentHash: string): IndexerDocument => ({
      collection: 'updatesStreams', id: STATS_CURSOR_ID, blockHeight: height, timestamp: null,
      data: { id: STATS_CURSOR_ID, block: height, hash: blockHash, parentHash, entitlementsReady: false,
        blockTimestamp: prefix.timestamp + 6 * (height - prefix.block), admissionDigest: archive.admissionDigest },
    });
    const parent = cursor(base.throughBlock, base.throughHash, archive.throughHash);
    const child = cursor(base.throughBlock + 1, hash(43), base.throughHash);
    observePublicBurnActivity(parent, child, () => [], history.writerSeed);
    expect(readPublishedBurnActivity(child, history)).toMatchObject({ startBlock: archive.startBlock, burnCount: 2,
      burnedXor: '100000000000000000000.000000000000000004', tonswapCount: 1, tonswapXor: base.tonswapXor });
    expect(readPublishedBurnActivity(child, history)).toEqual(readPublishedBurnActivity(structuredClone(child), history));
    expect(readPublicBurnActivity(child)?.startBlock).toBe(base.startBlock);
    const restarted = cursor(base.throughBlock + 1, hash(43), base.throughHash);
    observePublicBurnActivity(parent, restarted, () => []);
    expect(readPublishedBurnActivity(restarted, history)?.startBlock).toBe(restarted.blockHeight);
    for (const change of [{ throughBlock: archive.throughBlock + 1 }, { throughHash: hash(40) },
      { throughTimestamp: base.throughTimestamp + 1 }]) {
      const [path, pin] = await persist('altered', { ...archive, ...change });
      expect(() => loadPublicBurnHistory(admission, { ...env, PUBLIC_BURN_HISTORY_PATH: path, PUBLIC_BURN_HISTORY_SHA256: pin })).toThrow();
    }
    expect(() => loadPublicBurnHistory(null, env)).toThrow();
    expect(loadPublicBurnHistory(null, {})).toBeNull();
  } finally { await rm(directory, { recursive: true, force: true }); }
});

describe('current staking count on an admitted canonical checkpoint', () => {
  it.each([2019, 0])('reads the runtime u32 and serves %i nominators without exposing unverified rows', async (n) => {
    const { repo, rows } = await coreFixture();
    const worker = statsWorker(repo);
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32LE(n);
    const atBlock = { staking: { counterForNominators: async () => ({ toRawType: () => 'u32', toU8a: () => bytes }) } };
    const count = await worker.readFinalizedNominatorCount(atBlock, prefix.block);
    expect(count).toBe(n);
    await verifyStatsCoreReconciliation(repo, admission, prefix.block, prefix.hash, rows, count);
    vi.spyOn(Date, 'now').mockReturnValue(prefix.timestamp * 1000);
    const { yoga } = createGraphQLHandler(readConfig(), repo);
    const run = async (query: string) => (await yoga.fetch('http://localhost/graphql', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }),
    })).json() as Promise<{ data?: Record<string, unknown>; errors?: { extensions: { code: string } }[] }>;
    expect(await run('{data:stakingStakers(orderBy:ID_DESC){totalCount}}')).toEqual({ data: { data: { totalCount: n } } });
    for (const query of ['{stakingStakers(first:1){nodes{id}}}', '{vaults(first:1){nodes{id}}}',
      '{stakingStakers(filter:{id:{equalTo:"other"}}){totalCount}}']) {
      expect((await run(query)).errors?.[0].extensions.code).toBe('STATS_CURRENT_VIEW_UNAVAILABLE');
    }
    await repo.upsert(statsReconciliationPending(admission, prefix.block, prefix.hash));
    expect((await run('{stakingStakers{totalCount}}')).errors?.[0].extensions.code).toBe('STATS_CORE_NOT_READY');
  });

  it('keeps an unobservable counter unavailable rather than persisting a zero', async () => {
    const { repo, rows } = await coreFixture();
    const worker = statsWorker(repo);
    expect(await worker.readFinalizedNominatorCount({}, prefix.block)).toBeNull();
    expect(await worker.readFinalizedNominatorCount({ staking: { counterForNominators: async () => {
      throw new Error('RPC unavailable');
    } } }, prefix.block)).toBeNull();
    await verifyStatsCoreReconciliation(repo, admission, prefix.block, prefix.hash, rows, null);
    vi.spyOn(Date, 'now').mockReturnValue(prefix.timestamp * 1000);
    const result = await graphql({ schema: createSchema(), source: '{stakingStakers(orderBy:ID_DESC){totalCount}}', contextValue: { repository: repo } });
    expect(result.errors?.[0].extensions.code).toBe('STATS_CURRENT_VIEW_UNAVAILABLE');
  });
});

describe('verified retained network account intervals', () => {
  it('serves observations separately from the complete distinct count and skips the scan for an unproved total', async () => {
    const { loadActivityCoverage, coveredActivityRange, activityCheckpoint } = await import('../src/account-activity-coverage.js');
    const repo = await fixture();
    const source = await repo.get('updatesStreams', STATS_CURSOR_ID);
    const cursor = activityCheckpoint(source, admission);
    expect(() => activityCheckpoint({ ...source!, data: { ...source!.data, hash: 'bad' } }, admission)).toThrow();
    const directory = await mkdtemp(join(tmpdir(), 'activity-audit-'));
    const stamp = prefix.timestamp;
    const fields = { schema: 'pi-account-activity-coverage-v1', admissionDigest: statsEvidenceDigest(admission),
      throughBlock: prefix.block, throughHash: prefix.hash, throughTimestamp: stamp, blockEvidenceSha256: '1'.repeat(64),
      historyRows: 20, accountRows: 1, expectedAccountRows: 1, mismatchedHeights: 0, missingHistoryHeights: 0,
      accountMarkerSha256: '2'.repeat(64), observedActivitySha256: '3'.repeat(64), derivedActivitySha256: '3'.repeat(64),
      ranges: [{ first: prefix.block - 15, last: prefix.block - 12, startTimestamp: stamp - 90, endTimestamp: stamp - 70 },
        { first: prefix.block - 3, last: prefix.block, startTimestamp: stamp - 18, endTimestamp: stamp }] };
    const path = join(directory, 'audit.json');
    const raw = JSON.stringify(fields);
    try {
      await writeFile(path, raw);
      const env = { STATS_ACTIVITY_COVERAGE_FILE: path, STATS_ACTIVITY_COVERAGE_SHA256: createHash('sha256').update(raw).digest('hex') };
      const coverage = loadActivityCoverage(admission, env)!;
      expect(coveredActivityRange(coverage, admission, cursor, stamp - 89, stamp - 71)).toBe(true);
      expect(coveredActivityRange(coverage, admission, cursor, stamp - 89, stamp - 70)).toBe(false);
      expect(coveredActivityRange(coverage, admission, cursor, stamp - 90, stamp - 72)).toBe(false);
      expect(coveredActivityRange(coverage, admission, cursor, stamp - 40, stamp - 1)).toBe(false);
      expect(coveredActivityRange(coverage, admission, { ...cursor, blockHash: hash(999) }, stamp - 5, stamp)).toBe(false);
      expect(coveredActivityRange(coverage, admission, cursor, stamp - 5, stamp)).toBe(true);
      expect(() => loadActivityCoverage(admission, { ...env, STATS_ACTIVITY_COVERAGE_SHA256: 'f'.repeat(64) })).toThrow();
      expect(() => loadActivityCoverage(null, env)).toThrow();
      vi.stubEnv('STATS_ACTIVITY_COVERAGE_FILE', path);
      vi.stubEnv('STATS_ACTIVITY_COVERAGE_SHA256', env.STATS_ACTIVITY_COVERAGE_SHA256);
      const schema = createSchema({ ...readConfig(), statsRecoveryAdmission: admission });
      await repo.upsert({ collection: 'accountTransactions', id: 'r1', blockHeight: prefix.block, timestamp: stamp,
        data: { id: 'r1', historyElementId: 'h1', accountId: 'alice', blockHeight: prefix.block, timestamp: stamp } });
      await repo.upsert({ collection: 'accountTransactions', id: 'r2', blockHeight: prefix.block + 1, timestamp: stamp,
        data: { id: 'r2', historyElementId: 'h2', accountId: 'bob', blockHeight: prefix.block + 1, timestamp: stamp } });
      const querySpy = vi.spyOn(repo, 'query');
      vi.spyOn(Date, 'now').mockReturnValue((stamp + 10) * 1000);
      const run = (from: number, to: number, selection: string) => graphql({ schema,
        source: `{sample:networkAccountActivity(from:${from},to:${to}){${selection}}}`,
        contextValue: { repository: repo, workerReadinessThresholds: { maxStalenessSeconds: 60 } } });
      expect(await run(stamp - 80, stamp, 'activeAccounts')).toEqual({ data: { sample: { activeAccounts: null } } });
      expect(querySpy).not.toHaveBeenCalled();
      expect(await run(stamp, stamp - 80, 'activeAccounts observedActiveAccounts')).toEqual({
        data: { sample: { activeAccounts: null, observedActiveAccounts: 1 } } });
      expect(await run(stamp - 5, stamp + 10, 'to activeAccounts indexedThroughTimestamp')).toEqual({
        data: { sample: { to: stamp, activeAccounts: 1, indexedThroughTimestamp: stamp } } });
      expect(await run(stamp - 89, stamp - 71, 'activeAccounts')).toEqual({ data: { sample: { activeAccounts: 0 } } });
    } finally {
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('canonical incoming bridge movement coverage', () => {
  const p = (height: number, timestampMs: number) => ({ height, hash: hash(height), timestampMs });
  const span = { before: p(98, 99_000), first: p(99, 100_200), last: p(102, 102_000), after: p(103, 102_950),
    movements: [[99, 1, 100_200], [100, 2, 101_001], [100, 4, 101_001], [101, 1, 101_500]] };
  const doc = (height: number, ts: number, type = 'BLOCK', extra = {}): IndexerDocument => ({
    collection: 'networkSnapshots', id: type === 'BLOCK' ? `block-${height}` : 'period', blockHeight: height, timestamp: ts,
    data: { id: type === 'BLOCK' ? `block-${height}` : 'period', type, timestamp: ts, transactions: 8, fees: '1.5', bridgeIncomingTransactions: 9, bridgeOutgoingTransactions: 3, ...extra },
  });

  it('counts actual movements by block and half-open calendar window with source-height ownership', async () => {
    const { loadIncomingBridgeCoverage, projectIncomingBridgeCount } = await import('../src/incoming-bridge-coverage.js');
    const dir = await mkdtemp(join(tmpdir(), 'pi-bridge-counts-'));
    const path = join(dir, 'input.json');
    const raw = { schema: 'pi-verified-incoming-bridge-v1', genesisHash: admission.policy.genesisHash, policyHash: admission.policy.policyHash,
      admissionDigest: statsEvidenceDigest(admission), predicateSha256: 'b8b71dc36ba8480ce9b2d6d142f0158195480d63368c471c1e481f52fbf4d8ee',
      sourceSha256: 'b'.repeat(64), segments: [span] };
    const file = async (value: unknown) => {
      const content = JSON.stringify(value); await writeFile(path, content);
      return { STATS_INCOMING_BRIDGE_FILE: path, STATS_INCOMING_BRIDGE_SHA256: createHash('sha256').update(content).digest('hex') };
    };
    try {
      const env = await file(raw);
      const coverage = loadIncomingBridgeCoverage(admission, env)!;
      for (const [name, val] of Object.entries(env)) vi.stubEnv(name, val);
      const repo = await fixture();
      await repo.upsert(doc(100, 101));
      await repo.upsert(doc(98, 99));
      vi.spyOn(Date, 'now').mockReturnValue(prefix.timestamp * 1000);
      const schema = createSchema({ ...readConfig(), statsRecoveryAdmission: admission });
      const query = (id: string) => graphql({ schema, contextValue: { repository: repo },
        source: `{networkSnapshots(first:1,filter:{id:{equalTo:"${id}"},type:{equalTo:BLOCK}},orderBy:BLOCK_HEIGHT_ASC){
          nodes{id bridgeIncomingTransactions bridgeOutgoingTransactions transactions fees}
          edges{node{bridgeIncomingTransactions}}}}` });
      const hit = await query('block-100');
      expect(hit.errors).toBeUndefined();
      expect(hit.data?.networkSnapshots).toMatchObject({ nodes: [{ id: 'block-100', bridgeIncomingTransactions: 2,
        bridgeOutgoingTransactions: 3, transactions: 8, fees: '1.5' }], edges: [{ node: { bridgeIncomingTransactions: 2 } }] });
      const unknown = await query('block-98');
      expect(unknown.errors).toBeUndefined();
      expect(unknown.data?.networkSnapshots).toMatchObject({ nodes: [{ id: 'block-98', bridgeIncomingTransactions:null,
        bridgeOutgoingTransactions: 3, transactions: 8 }] });
      expect((await repo.get('networkSnapshots','block-100'))?.data.bridgeIncomingTransactions).toBe(9);

      const project = (d: IndexerDocument) => projectIncomingBridgeCount(coverage, d).data;
      expect(project(doc(100, 101))).toMatchObject({ bridgeIncomingTransactions: 2, transactions: 8, fees: '1.5', bridgeOutgoingTransactions: 3 });
      expect(project(doc(100, 102)).bridgeIncomingTransactions).toBeNull(); // timestamp does not match the authenticated movement
      expect(project(doc(102, 102)).bridgeIncomingTransactions).toBe(0);
      expect(project(doc(98, 99)).bridgeIncomingTransactions).toBeNull();
      const bucket = (from: number, to: number, cap: number) => project(doc(102, 102, 'HOUR',
        { flowAggregation: 'CALENDAR', flowBucketStart: from, flowBucketEnd: to, flowThroughBlock: cap })).bridgeIncomingTransactions;
      expect(bucket(100, 102, 100)).toBe(3); // following block shares second 101
      expect(bucket(101, 102, 102)).toBe(3);
      expect(bucket(100, 101, 102)).toBe(1);
      expect(bucket(99, 102, 102)).toBeNull();
      expect(bucket(100, 103, 102)).toBeNull(); // after-anchor is still in second 102
      expect(project(doc(prefix.block + 1, prefix.timestamp + 1)).bridgeIncomingTransactions).toBe(9);
      expect(bucket(prefix.timestamp + 1, prefix.timestamp + 2, prefix.block + 1)).toBe(9);
      expect(bucket(prefix.timestamp, prefix.timestamp + 2, prefix.block + 1)).toBeNull();
      const noArchive = loadIncomingBridgeCoverage(admission, {})!;
      expect(projectIncomingBridgeCount(noArchive, doc(100, 101)).data.bridgeIncomingTransactions).toBeNull();
      expect(loadIncomingBridgeCoverage(undefined, {})).toBeNull();
      expect(() => loadIncomingBridgeCoverage(undefined, env)).toThrow();
      expect(() => loadIncomingBridgeCoverage(admission, { ...env, STATS_INCOMING_BRIDGE_SHA256: '0'.repeat(64) })).toThrow();
      for (const invalid of [
        { ...raw, predicateSha256: 'a'.repeat(64) },
        { ...raw, segments: [{ ...span, movements: [...span.movements, span.movements[3]] }] },
        { ...raw, segments: [span, span] },
        { ...raw, segments: [{ ...span, before: p(97, 99_000) }] },
      ]) { const input = await file(invalid); expect(() => loadIncomingBridgeCoverage(admission, input)).toThrow(); }
    } finally { vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }); }
  });

  it('uses both sides of the admitted fork for a crossing calendar bucket and retains live ownership afterward', async () => {
    const { loadIncomingBridgeCoverage, projectIncomingBridgeCount } = await import('../src/incoming-bridge-coverage.js');
    const dir = await mkdtemp(join(tmpdir(), 'pi-bridge-fork-'));
    const path = join(dir, 'input.json');
    const ts = prefix.timestamp, h = prefix.block;
    const anchor = { height:h,hash:prefix.hash,timestampMs:ts*1000 };
    const older = {before:p(h-2,(ts-10)*1000),first:p(h-1,(ts-5)*1000),last:anchor,
      after:p(h+1,ts*1000+3),movements:[[h,0,ts*1000]]};
    const newer = {before:anchor,first:older.after,last:p(h+2,(ts+4)*1000),after:p(h+3,(ts+8)*1000),
      movements:[[h+1,2,ts*1000+3],[h+2,1,(ts+4)*1000]]};
    const input = async (segments: unknown[]) => {
      const bytes=JSON.stringify({schema:'pi-verified-incoming-bridge-v1',genesisHash:admission.policy.genesisHash,
        policyHash:admission.policy.policyHash,admissionDigest:statsEvidenceDigest(admission),
        predicateSha256:'b8b71dc36ba8480ce9b2d6d142f0158195480d63368c471c1e481f52fbf4d8ee',sourceSha256:'c'.repeat(64),segments});
      await writeFile(path,bytes);
      return {STATS_INCOMING_BRIDGE_FILE:path,STATS_INCOMING_BRIDGE_SHA256:createHash('sha256').update(bytes).digest('hex')};
    };
    try {
      const combined=loadIncomingBridgeCoverage(admission,await input([older,newer]))!;
      const bucket=(lo:number,hi:number,cap:number) => projectIncomingBridgeCount(combined,doc(h+2,ts+4,'DAY',
        {flowAggregation:'CALENDAR',flowBucketStart:lo,flowBucketEnd:hi,flowThroughBlock:cap})).data.bridgeIncomingTransactions;
      expect(bucket(ts-2,ts+5,h+2)).toBe(3);
      expect(bucket(ts,ts+1,h)).toBe(1);
      expect(bucket(ts+1,ts+5,h+2)).toBe(9);
      expect(bucket(ts-11,ts+5,h+2)).toBeNull();
      for(const segments of [
        [{...newer,before:{...anchor,hash:hash(14)}}],
        [{...older,last:{...anchor,timestampMs:(ts-1)*1000}}],
        [{...newer,before:p(h+1,ts*1000+3),first:p(h+2,(ts+3)*1000)}],
        [{...older,last:newer.last,after:newer.after}],
      ]){const env=await input(segments);expect(()=>loadIncomingBridgeCoverage(admission,env)).toThrow();}
    } finally {await rm(dir,{recursive:true,force:true});}
  });

  it('joins adjacent segments only when the independently anchored neighbors agree', async () => {
    const { loadIncomingBridgeCoverage } = await import('../src/incoming-bridge-coverage.js');
    const dir = await mkdtemp(join(tmpdir(), 'pi-adjacent-bridge-'));
    const path = join(dir, 'segments'); const second = { before: span.last, first: span.after, last: p(104, 107000),
      after: p(105, 110000), movements: [[104, 0, 107000]] };
    const input = async (neighbor: typeof second) => {
      const bytes = JSON.stringify({ schema:'pi-verified-incoming-bridge-v1', genesisHash:admission.policy.genesisHash,
        policyHash:admission.policy.policyHash, admissionDigest:statsEvidenceDigest(admission),
        predicateSha256:'b8b71dc36ba8480ce9b2d6d142f0158195480d63368c471c1e481f52fbf4d8ee', sourceSha256:'a'.repeat(64),
        segments:[span,neighbor] }); await writeFile(path,bytes);
      return {STATS_INCOMING_BRIDGE_FILE:path,STATS_INCOMING_BRIDGE_SHA256:createHash('sha256').update(bytes).digest('hex')};
    };
    try {
      const coverage=loadIncomingBridgeCoverage(admission,await input(second))!;
      expect(coverage.segments).toHaveLength(1);
      expect(coverage.segments[0]?.movements).toHaveLength(5);
      const wrong=await input({...second,before:{...second.before,hash:hash(170)}});
      expect(()=>loadIncomingBridgeCoverage(admission,wrong)).toThrow();
    } finally { await rm(dir,{recursive:true,force:true}); }
  });
});

describe('earlier participation and recovered new-account counts', () => {
  const start = RECOVERY_CHECKPOINT.block + 1, timestamp = prefix.timestamp + 60;
  const asOwner = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
  const raw = { schema: 'pi-earlier-account-participation-v1', admissionDigest: statsEvidenceDigest(admission),
    firstBlock: start, beforeHash: RECOVERY_CHECKPOINT.hash, beforeTimestamp: timestamp,
    throughBlock: start + 9, throughHash: hash(42), throughTimestamp: timestamp + 10,
    auditSha256: 'a'.repeat(64), witnessSha256: 'b'.repeat(64), knownOwnerDigests: [asOwner(hash(100))],
    uncertain: [[start + 2, timestamp + 5]] };
  const doc = (h: number, t: number): IndexerDocument => ({ collection: 'networkSnapshots', id: `block-${h}`,
    blockHeight: h, timestamp: t, data: { id: `block-${h}`, type: 'BLOCK', timestamp: t, accounts: null, transactions: 3 } });
  const day = (lo: number, hi: number, cap: number): IndexerDocument => ({ ...doc(cap,hi-1), id:'day',
    data: { type:'DAY', accounts:null, flowAggregation:'CALENDAR', flowBucketStart:lo, flowBucketEnd:hi, flowThroughBlock:cap } });
  const cursor = (block: number, time: number, blockHash = hash(42)): IndexerDocument => ({
    collection:'updatesStreams', id:STATS_CURSOR_ID, blockHeight:block, timestamp:null,
    data:{ id:STATS_CURSOR_ID, block, hash:blockHash, blockTimestamp:time, admissionDigest:statsEvidenceDigest(admission), entitlementsReady:false } });
  const setup = async () => {
    const dir = await mkdtemp(join(tmpdir(), 'earlier-owners-'));
    const file = join(dir,'source.json'), data = JSON.stringify(raw);
    await writeFile(file,data);
    return { dir, env: { STATS_EARLIER_ACCOUNT_FILE:file, STATS_EARLIER_ACCOUNT_SHA256:createHash('sha256').update(data).digest('hex') } };
  };

  it('admits only the sealed source and distinguishes an uncertain touch from a later block in the same second', async () => {
    const { loadEarlierAccountCoverage, projectEarlierAccountCounts, hasProvenAccountZero } = await import('../src/earlier-account-coverage.js');
    const {dir,env}=await setup();
    try {
      expect(loadEarlierAccountCoverage(admission,{})).toBeNull();
      expect(()=>loadEarlierAccountCoverage(undefined,env)).toThrow();
      expect(()=>loadEarlierAccountCoverage(admission,{...env,STATS_EARLIER_ACCOUNT_SHA256:'0'.repeat(64)})).toThrow();
      const coverage=loadEarlierAccountCoverage(admission,env)!;
      const repo=await fixture();await repo.upsert(cursor(raw.throughBlock,raw.throughTimestamp));
      const docs=[doc(start+2,timestamp+5),doc(start+3,timestamp+5),day(timestamp+1,timestamp+5,start+8),
        day(timestamp+1,timestamp+6,start+1),day(timestamp+1,timestamp+6,start+8),day(timestamp,timestamp+2,start+1)];
      const rows=await projectEarlierAccountCounts(repo,coverage,docs);
      expect(rows.map(r=>r.data.accounts)).toEqual([null,0,0,0,null,null]);
      expect(rows.map(r=>hasProvenAccountZero(r.data))).toEqual([false,true,true,true,false,false]);
      expect(hasProvenAccountZero({accounts:0,accountCountAvailable:true})).toBe(false);
      await repo.upsert(cursor(raw.throughBlock,raw.throughTimestamp,hash(94)));
      expect(await projectEarlierAccountCounts(repo,coverage,docs)).toEqual(docs);
      const bad=JSON.stringify({...raw,uncertain:[raw.uncertain[0],raw.uncertain[0]]});await writeFile(env.STATS_EARLIER_ACCOUNT_FILE,bad);
      expect(()=>loadEarlierAccountCoverage(admission,{...env,STATS_EARLIER_ACCOUNT_SHA256:createHash('sha256').update(bad).digest('hex')})).toThrow();
    } finally {await rm(dir,{recursive:true,force:true});}
  });

  it('uses real GraphQL selections and indexed prior-positive witnesses, preserving unresolved live participants', async () => {
    const {encodeAddress}=await import('@polkadot/util-crypto');
    const {loadEarlierAccountCoverage,projectEarlierAccountCounts}=await import('../src/earlier-account-coverage.js');
    const {dir,env}=await setup();
    try {
      for(const [name,value] of Object.entries(env))vi.stubEnv(name,value);
      const repo=await fixture(),coverage=loadEarlierAccountCoverage(admission,env)!;
      const end=start+18,ts=timestamp+19;
      await repo.upsert(cursor(end,ts,hash(43)));
      const occurrences: Array<[number, number, string]> = [
        [start+10,timestamp+10,hash(110)],[start+12,timestamp+13,hash(110)],[start+13,timestamp+13,hash(111)],
        [start+14,timestamp+13,hash(111)],[start+15,timestamp+15,hash(100)],[start+16,timestamp+16,ATTACKER_ACCOUNT]];
      for(const [h,t,owner] of occurrences){
        const id='tx-'+h,accountId=encodeAddress(owner,69);
        await repo.upsert({collection:'accountTransactions',id,blockHeight:h,timestamp:t,data:{id,accountId,blockHeight:h,timestamp:t}});
        await repo.upsert(doc(h,t));
      }
      const sets=await projectEarlierAccountCounts(repo,coverage,[day(timestamp+13,timestamp+14,start+12),
        day(timestamp+13,timestamp+14,start+14),doc(start+14,timestamp+13),doc(start+15,timestamp+15),
        doc(start+16,timestamp+16),doc(start+10,timestamp+10)]);
      expect(sets.map(r=>r.data.accounts)).toEqual([0,null,0,0,0,null]);
      vi.spyOn(Date,'now').mockReturnValue(prefix.timestamp*1000);
      const schema=createSchema({...readConfig(),statsRecoveryAdmission:admission});
      const one=(height:number)=>graphql({schema,contextValue:{repository:repo},
        source:`{networkSnapshots(first:1,filter:{id:{equalTo:"block-${height}"},type:{equalTo:BLOCK}}){nodes{...OwnerCount} edges{node{alias:accounts}}}} fragment OwnerCount on NetworkSnapshot {accounts transactions}`});
      expect(await one(start+12)).toMatchObject({data:{networkSnapshots:{nodes:[{accounts:0,transactions:3}],edges:[{node:{alias:0}}]}}});
      expect(await one(start+13)).toMatchObject({data:{networkSnapshots:{nodes:[{accounts:null}],edges:[{node:{alias:null}}]}}});
    } finally {vi.unstubAllEnvs();vi.restoreAllMocks();await rm(dir,{recursive:true,force:true});}
  });
});

describe('independently recovered daily network counters', () => {
  it('clips tied timestamps, omits gaps, and fails closed on stale or foreign checkpoints', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'verified-counter-days-'));
    const file = join(dir, 'days.json'), day = 86_400, start = 18_000 * day;
    const source = (at: number, h: number) => ({
      day: new Date(at * 1_000).toISOString().slice(0, 10), start: at, end: at + day,
      firstBlock: h, lastBlock: h + 3, beforeHash: hash(h - 1), firstHash: hash(h), lastHash: hash(h + 3), afterHash: hash(h + 4),
      daySha256: '1'.repeat(64), coldDecisionsSha256: '2'.repeat(64), sourceArchiveSha256: '3'.repeat(64),
      sparse: [[h, at + 11, 1, 1, 0], [h + 1, at + 11, 1, 0, 0], [h + 3, at + 36, 2, 0, 1]],
    });
    const first = source(start, 10), last = source(start + 2 * day, 41);
    const pack = { schema: 'pi-qualified-utc-counter-days-v1', admissionDigest: statsEvidenceDigest(admission),
      fields: ['transactions', 'bridgeIncomingTransactions', 'bridgeOutgoingTransactions'], days: [first, last] };
    const write = async (data: unknown) => {
      const raw = JSON.stringify(data); await writeFile(file, raw);
      return { STATS_ARCHIVED_COUNTER_FILE: file, STATS_ARCHIVED_COUNTER_SHA256: createHash('sha256').update(raw).digest('hex') };
    };
    try {
      const env = await write(pack), archive = loadArchivedNetworkCounters(admission, env)!;
      expect(archivedNetworkCounterSlices(archive, start + 11, start + 36)).toEqual([
        { start: start + 11, end: start + 36, transactions: 2, bridgeIncomingTransactions: 1, bridgeOutgoingTransactions: 0 }]);
      expect(archivedNetworkCounterSlices(archive, start + day, last.start)).toEqual([]);
      expect(archivedNetworkCounterSlices(archive, start + 37, last.start + 1)).toHaveLength(2);
      expect(() => archivedNetworkCounterSlices(archive, 1, 1 + 367 * day)).toThrow();
      expect(() => loadArchivedNetworkCounters(null, env)).toThrow();
      expect(() => loadArchivedNetworkCounters(admission, { ...env, STATS_ARCHIVED_COUNTER_SHA256: '0'.repeat(64) })).toThrow();
      for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
      vi.spyOn(Date, 'now').mockReturnValue(prefix.timestamp * 1_000);
      const schema = createSchema({ ...readConfig(), statsRecoveryAdmission: admission }), { repo } = await coreFixture();
      const query = (a: number, b: number, repository = repo) => graphql({ schema,
        contextValue: { repository, workerReadinessThresholds: { maxStalenessSeconds: 60, maxLagBlocks: 2 } },
        source: `{ slices:verifiedNetworkCounterDays(start:${a},end:${b}){transactions bridgeIncomingTransactions bridgeOutgoingTransactions} }` });
      expect(await query(start, last.start + day)).toEqual({ data: { slices: [0, 1].map(() => ({ transactions: 4, bridgeIncomingTransactions: 1, bridgeOutgoingTransactions: 1 })) } });
      expect(await query(start, start + 1, new MemoryRepository())).toEqual({ data: { slices: [] } });
      expect((await query(start, start)).errors?.[0].extensions.code).toBe('BAD_USER_INPUT');
      vi.mocked(Date.now).mockReturnValue((prefix.timestamp + 240) * 1_000);
      expect(await query(start, last.start + day)).toEqual({ data: { slices: [] } });
      for (const mutation of [
        { ...pack, admissionDigest: '0'.repeat(64) }, { ...pack, days: [last, first] },
        { ...pack, days: [first, { ...source(start + day, 14), beforeHash: hash(99) }] },
        { ...pack, days: [{ ...first, sparse: [...first.sparse, first.sparse[0]] }] },
        { ...pack, days: [{ ...first, sparse: [[10, start, 0x7fffffff, 0, 0], [11, start, 1, 1, 0]] }] },
      ]) {
        const bad = await write(mutation); expect(() => loadArchivedNetworkCounters(admission, bad)).toThrow();
      }
    } finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }); }
  });
});


it('projects creation counts through actual GraphQL aliases while preserving participation null and closed entitlements', async () => {
  const dir=await mkdtemp(join(tmpdir(),'account-creation-api-'));
  try {
    const start=admission.policy.checkpoint.block+1,time=prefix.timestamp+100;
    const evidence={schema:'pi-account-creation-prefix-v1',admissionDigest:statsEvidenceDigest(admission),startBlock:start,
      startParentHash:hash(start-1),startParentTimestamp:time-10,throughBlock:start+2,throughHash:hash(start+2),throughTimestamp:time+20,
      sourceSha256:'f'.repeat(64),counts:[[start+1,time+10,1]]};
    const bytes=JSON.stringify(evidence),file=join(dir,'prefix.json');await writeFile(file,bytes);
    vi.stubEnv('STATS_ACCOUNT_CREATION_FILE',file);vi.stubEnv('STATS_ACCOUNT_CREATION_SHA256',createHash('sha256').update(bytes).digest('hex'));
    const repo=await fixture();
    for(let i=0;i<3;i++)await repo.upsert({collection:'networkSnapshots',id:`block-${start+i}`,blockHeight:start+i,timestamp:time+i*10,
      data:{id:`block-${start+i}`,type:'BLOCK',timestamp:time+i*10,accounts:0,transactions:0}});
    await repo.upsert({collection:'updatesStreams',id:STATS_CURSOR_ID,blockHeight:start+2,timestamp:null,
      data:{id:STATS_CURSOR_ID,block:start+2,hash:hash(start+2),blockTimestamp:time+20,admissionDigest:statsEvidenceDigest(admission),entitlementsReady:false}});
    vi.spyOn(Date,'now').mockReturnValue(prefix.timestamp*1000);
    const schema=createSchema({...readConfig(),statsRecoveryAdmission:admission});
    const result=await graphql({schema,contextValue:{repository:repo},source:`{networkSnapshots(first:3,filter:{id:{in:["block-${start}","block-${start+1}","block-${start+2}"]}},orderBy:[BLOCK_HEIGHT_ASC]){nodes{accounts created:accountCreations}edges{node{accountCreations}}}}`});
    expect(result.errors).toBeUndefined();
    expect(result.data?.networkSnapshots).toMatchObject({nodes:[{accounts:null,created:0},{accounts:null,created:1},{accounts:null,created:0}],edges:[{node:{accountCreations:0}},{node:{accountCreations:1}},{node:{accountCreations:0}}]});
    const unavailable=await graphql({schema,contextValue:{repository:repo},source:`{networkSnapshots(first:1,filter:{id:{equalTo:"block-${prefix.block}"}}){nodes{accountCreations}}}`});
    expect(unavailable.errors).toBeUndefined();expect(unavailable.data?.networkSnapshots).toMatchObject({nodes:[{accountCreations:null}]});
    expect((await graphql({schema,contextValue:{repository:repo},source:'{accountPointSystems{totalCount}}'})).errors?.length).toBeGreaterThan(0);
  }finally{vi.unstubAllEnvs();vi.restoreAllMocks();await rm(dir,{recursive:true,force:true});}
});

it('commits real worker creation events and coverage with the exact BLOCK and cursor, without personal rows', async () => {
  const repo=await fixture(),priorHeight=admission.policy.checkpoint.block,current=priorHeight+1,time=prefix.timestamp+12;
  const priorHash=admission.policy.checkpoint.hash,currentHash=hash(88);
  await repo.upsertMany([
    {collection:'updatesStreams',id:STATS_CURSOR_ID,blockHeight:priorHeight,timestamp:null,data:{id:STATS_CURSOR_ID,block:priorHeight,hash:priorHash,blockTimestamp:time-6,admissionDigest:statsEvidenceDigest(admission),entitlementsReady:false}},
    {collection:'updatesStreams',id:'chainState',blockHeight:priorHeight,timestamp:time-6,data:{id:'chainState',block:priorHeight,data:JSON.stringify({lastIndexedBlock:priorHeight,blockHash:priorHash,blockTimestamp:time-6,genesisHash:SORA_MAINNET_GENESIS_HASH})}},
  ]);
  const raw={schema:'pi-account-creation-prefix-v1',admissionDigest:statsEvidenceDigest(admission),startBlock:current,startParentHash:priorHash,startParentTimestamp:time-6,
    throughBlock:current,throughHash:currentHash,throughTimestamp:time,sourceSha256:'f'.repeat(64),counts:[[current,time,1]]};
  const bytes=Buffer.from(JSON.stringify(raw));const covered=parseAccountCreationPrefix(bytes,createHash('sha256').update(bytes).digest('hex'),admission);
  const worker=statsWorker(repo);worker.accountCreationPrefix=covered;worker.observedGenesisHash=SORA_MAINNET_GENESIS_HASH;
  const baseline={blockHeight:priorHeight,blockHash:priorHash,assets:new Map(),pools:new Map(),prices:new Map(),orderBookLiquidityComplete:false,
    networkLiquidityStats:{liquidityUSD:'0',poolLiquidityUSD:'0',orderBookLiquidityUSD:'0',activePools:0,activeOrderBooks:0,listedAssets:0}};
  vi.spyOn(worker,'prepareAssetHourlyCloseDocuments').mockResolvedValue({documents:[],targets:null});
  vi.spyOn(worker,'loadHistoricalValuationBaseline').mockResolvedValue({...baseline,blockHeight:current,blockHash:currentHash});
  const event={phase:{isApplyExtrinsic:false},event:{section:'system',method:'NewAccount',data:{toArray:()=>[hash(501)]}}};
  await worker.indexFetchedBlock({requestedHash:currentHash,timestamp:time,events:[event,event],signedBlock:{block:{extrinsics:[],header:{number:{toNumber:()=>current},hash:{toString:()=>currentHash},parentHash:{toString:()=>priorHash}}}}},
    {historicalValuationState:baseline,refreshDerivedState:false});
  expect((await repo.get('networkSnapshots',`block-${current}`))?.data).toMatchObject({accounts:null,accountCreationEvents:{count:1,blockHash:currentHash,admissionDigest:statsEvidenceDigest(admission)}});
  expect((await repo.get('updatesStreams',STATS_CURSOR_ID))?.data.accountCreationCoverage).toMatchObject({throughBlock:current,throughHash:currentHash,prefixSha256:covered.sha256});
  for(const collection of ['accountMeta','accountPointSystems','xorBurns','referrerRewards'] as const)expect(await repo.list(collection)).toEqual([]);
});
