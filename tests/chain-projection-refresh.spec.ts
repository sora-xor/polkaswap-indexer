import { describe, expect, it, vi } from 'vitest';
import { readConfig } from '../src/config.js';
import { MemoryRepository } from '../src/repository/memory.js';
import { STATS_RECONCILIATION_ID, statsReconciliationPending } from '../src/stats-recovery.js';
import { ChainIndexer } from '../src/worker/chain.js';
import { admission, BASE, hashFor, KASUMI_PATH, kasumiTransfer, seededRepository, timeFor } from './chain-stats-backlog-fixture.js';

const XOR = '0x0200000000000000000000000000000000000000000000000000000000000000';
const KUSD = '0x02000c0000000000000000000000000000000000000000000000000000000000';
const SCALE = 10n ** 18n;
const entry = (args: unknown[], value: unknown) => [{ args }, value];
const storage = (rows: unknown[] = []) => ({ entriesPaged: vi.fn(async () => rows) });

function fixture(repository = new MemoryRepository(), config: Partial<ReturnType<typeof readConfig>> = {}) {
  // Exercise the complete projection against a recording chain storage boundary
  // and the real repository; no worker loops or external RPC are started.
  const indexer: any = new ChainIndexer({ ...readConfig(), snapshotRetentionMode: 'all', fullReconciliationIntervalBlocks: 10, ...config }, repository);
  const query: any = {
    assets: { assetInfosV2: storage([
      entry([XOR], { symbol: 'XOR', name: 'SORA', precision: 18 }),
      entry([KUSD], { symbol: 'KUSD', name: 'Kensetsu USD', precision: 18 }),
    ]) },
    tokens: { totalIssuance: storage([entry([KUSD], String(1000n * SCALE))]) },
    balances: { totalIssuance: vi.fn(async () => String(2000n * SCALE)) },
    poolXYK: {
      properties: storage([entry([XOR, KUSD], ['pool-account', 'fees-account'])]),
      reserves: storage([entry([XOR, KUSD], [String(100n * SCALE), String(200n * SCALE)])]),
      totalIssuances: storage([entry(['pool-account'], String(10n * SCALE))]), poolProviders: storage(),
    },
    orderBook: { orderBooks: storage(), bids: storage(), asks: storage(), limitOrders: storage() },
    staking: { nominators: storage(), validators: storage(), currentEra: vi.fn(async () => 0), erasValidatorReward: storage() },
    referrals: { referrers: storage() }, kensetsu: { cdpDepository: storage() }, farming: { poolFarmers: storage() },
    polkamarkt: Object.fromEntries(['conditions', 'conditionDetails', 'markets', 'marketDpmCollateral', 'marketVolume', 'marketPositionTotals', 'marketResolution', 'marketResolutionEvidence', 'marketCancellationEvidence', 'marketPositions', 'dpmCostBasis', 'dpmCostBasisTotals', 'marketCreatorFees'].map(name => [name, storage()])),
  };
  indexer.api = { query, consts: { staking: { maxNominatorRewardedPerValidator: { toNumber: () => 256 } } } };
  return { indexer, repository, query };
}

async function statsFixture() {
  const repository = await seededRepository();
  await repository.upsert(statsReconciliationPending(admission, BASE, hashFor(BASE)));
  const { indexer, query } = fixture(repository, { storageEngine: 'kasumi', kasumiPath: KASUMI_PATH, kasumiTransfer,
    chainStartBlock: admission.prefix.block + 1, statsRecoveryAdmission: admission, burnRecoveryPolicy: admission.policy });
  const ids = [XOR, KUSD, ...Array.from({ length: 53 }, (_, i) => '0x03' + i.toString(16).padStart(62, '0'))];
  query.assets.assetInfosV2 = storage(ids.map(id => entry([id], { symbol: 'T', name: 'T', precision: 18 })));
  const refresh = () => indexer.refreshDerivedStateInternal(query, BASE, timeFor(BASE), true, true);
  return { indexer, repository, query, refresh, ids };
}

describe('scheduled Stats snapshots', () => {
  it('gives I/O a turn between bounded reads without publishing an incomplete generation', async () => {
    const { indexer, repository, query, refresh, ids: assets } = await statsFixture();
    query.denomination = { denominator: async () => '10' };
    const lastAsset = assets.at(-1)!;
    const prior = `asset-${lastAsset}-MONTH-${Math.floor(timeFor(BASE) / 2_592_000) * 2_592_000}`;
    await repository.upsert({ collection: 'assetSnapshots', id: prior, blockHeight: BASE - 1, timestamp: timeFor(BASE - 1),
      data: { id: prior, assetId: lastAsset, type: 'MONTH', priceUSD: { open: '5', high: '7', low: '1', close: '2' } } });
    const getMany = repository.getMany.bind(repository);
    const batches: number[] = [];
    let ioRan = false;
    vi.spyOn(repository, 'getMany').mockImplementation(async (name, ids) => {
      if (name === 'assetSnapshots') {
        batches.push(ids.length);
        if (batches.length === 1) {
          indexer.statsProjectionDeadline = 0;
          setImmediate(() => { ioRan = true; });
        } else {
          expect(ioRan).toBe(true);
          expect((await repository.get('updatesStreams', STATS_RECONCILIATION_ID))?.data.ready).toBe(false);
        }
      }
      return getMany(name, ids);
    });
    await refresh();
    expect(batches).toEqual([128, 128, 19]);
    const snapshots = await repository.list('assetSnapshots');
    expect(snapshots).toHaveLength(275);
    expect(snapshots.every(row => row.blockHeight === BASE && row.data.denominator === '10')).toBe(true);
    expect(snapshots.find(row => row.id === prior)?.data.priceUSD).toMatchObject({ open: '5', high: '7' });
    expect((await repository.get('updatesStreams', STATS_RECONCILIATION_ID))?.data.ready).toBe(true);
  });

  it('allows I/O during a cached history fold and retains every aggregate', async () => {
    const { indexer } = await statsFixture();
    let ioRan = false;
    const history = [1, 2].map(amount => ({ data: { timestamp: timeFor(BASE), module: 'assets', method: 'mint',
      data: { assetId: XOR, amount: String(amount) } } }));
    indexer.loadAnalyticsInputDocuments = async () => ({
      documents: { history, orderBookOrders: [], assetDaySnapshots: [], orderBookDaySnapshots: [] },
      rollingNetworkInputs: { totals: new Map() },
    });
    indexer.extractVolumeUSD = vi.fn().mockImplementationOnce(() => {
      indexer.statsProjectionDeadline = 0;
      setImmediate(() => { ioRan = true; });
      return 0n;
    }).mockImplementation(() => { expect(ioRan).toBe(true); return 0n; });
    const analytics = await indexer.buildAnalytics(timeFor(BASE), new Map(), new Map(), [], {});
    expect(indexer.extractVolumeUSD).toHaveBeenCalledTimes(2);
    expect(analytics.assets.get(XOR).get('DAY').mint).toBe(3n * SCALE);
  });

  it('propagates a later snapshot read failure before writing or publishing', async () => {
    const { repository, refresh } = await statsFixture();
    const getMany = repository.getMany.bind(repository);
    let batches = 0;
    vi.spyOn(repository, 'getMany').mockImplementation(async (name, ids) => {
      if (name === 'assetSnapshots' && ++batches === 2) throw new Error('read failed');
      return getMany(name, ids);
    });
    await expect(refresh()).rejects.toThrow('read failed');
    expect(await repository.list('assetSnapshots')).toEqual([]);
    expect((await repository.get('updatesStreams', STATS_RECONCILIATION_ID))?.data.ready).toBe(false);
  });

  it('bounds a stalled pinned denomination request and records unknown units', async () => {
    const { indexer, query, repository, refresh } = await statsFixture();
    indexer.config.chainRpcTimeoutMs = 50;
    let release!: (value: string) => void;
    query.denomination = { denominator: vi.fn(() => new Promise<string>(resolve => { release = resolve; })) };
    await refresh();
    release('10');
    expect(query.denomination.denominator).toHaveBeenCalledOnce();
    const snapshots = await repository.list('assetSnapshots');
    expect(snapshots).toHaveLength(275);
    expect(snapshots.every(row => row.data.denominator === null)).toBe(true);
  });
});

describe('complete chain projection refresh', () => {
  it('publishes authoritative asset supplies, pool reserves, and live valuation together', async () => {
    const { indexer, repository, query } = fixture();
    await indexer.refreshDerivedStateInternal(query, 100, 1_700_000_000, false);
    expect((await repository.get('assets', XOR))?.data).toMatchObject({ supply: String(2000n * SCALE), priceUSD: '2', liquidity: String(100n * SCALE) });
    expect(indexer.assetInfos.get(XOR)).toMatchObject({ symbol: 'XOR', name: 'SORA' });
    expect(indexer.assetInfos.get(XOR).supply).toBe(2000n * SCALE);
    expect(indexer.assetInfos.get(KUSD).supply).toBe(1000n * SCALE);
    const pool = await repository.get('poolXYKs', `${XOR}-${KUSD}`);
    expect(pool?.blockHeight).toBe(100);
    expect(pool?.data).toMatchObject({ baseAssetId: XOR, targetAssetId: KUSD });
    expect(indexer.liveValuationState.blockHeight).toBe(100);
    expect([...indexer.liveValuationState.pools.values()]).toEqual([{ baseAssetId: XOR, targetAssetId: KUSD, baseAssetReserves: 100n * SCALE, targetAssetReserves: 200n * SCALE }]);
    expect(indexer.lastDerivedStorageReconciliationBlock).toBe(100);
    expect(await repository.list('assetSnapshots')).toEqual([]);
  });

  it('publishes micro-prices, unavailable route evidence, and complete pool valuations from one finalized generation', async () => {
    const { indexer, repository, query } = fixture();
    const tiny = '0x'+'9'.repeat(64), unknown = '0x'+'8'.repeat(64);
    query.assets.assetInfosV2 = storage([
      ...[[XOR,18],[KUSD,18],[tiny,18],[unknown,6]].map(([id,precision]) =>
        entry([id], {symbol:'TEST', name:'Test', precision})),
    ]);
    query.poolXYK.reserves = storage([
      entry([XOR,KUSD], [String(100n*SCALE),String(200n*SCALE)]),
      entry([KUSD,tiny], [String(1000n*SCALE),String(10n**31n)]),
      entry([KUSD,unknown], [String(SCALE),String(10n**6n)]),
      entry([XOR,unknown], [String(10n*SCALE), '0']),
      entry([unknown,tiny], ['0','0']),
      entry([tiny,unknown], ['1','0']),
    ]);
    await indexer.refreshDerivedStateInternal(query, 100, 1_700_000_000, false);
    const row = (id:string) => repository.get('poolXYKs',id);
    expect((await repository.get('assets',tiny))?.data).toMatchObject({priceUSDExact:'0.0000000001',priceUSD:'0.0000000001'});
    expect((await repository.get('assets',unknown))?.data).toMatchObject({priceUSDExact:null,priceUSD:'0'});
    expect((await row(KUSD+'-'+tiny))?.data).toMatchObject({priceUSDExact:'0.0000000001',liquidityUSDExact:'2000'});
    expect((await row(KUSD+'-'+unknown))?.data).toMatchObject({priceUSDExact:null,liquidityUSDExact:null});
    expect((await row(XOR+'-'+unknown))?.data).toMatchObject({priceUSDExact:null,liquidityUSDExact:'20'});
    expect((await row(unknown+'-'+tiny))?.data).toMatchObject({liquidityUSDExact:'0'});
    expect((await row(tiny+'-'+unknown))?.data).toMatchObject({liquidityUSDExact:'0.0000000000000000000000000001'});
    const stream = (await repository.get('updatesStreams','price'))!;
    expect(stream.blockHeight).toBe(100);
    expect(stream.data.pricesExact).toMatchObject({[tiny]:'0.0000000001',[KUSD]:'1',[XOR]:'2'});
    expect(stream.data.pricesExact).not.toHaveProperty(unknown);
    expect(JSON.parse(String(stream.data.data))).toMatchObject({[tiny]:'0.0000000001',[unknown]:'0'});
    const zero = indexer.createPriceStreamDocument([tiny,unknown],new Map([[tiny,0n]]),101,1_700_000_006);
    expect(zero.data.pricesExact).toEqual({[tiny]:'0'});
  });

  it('emits snapshots only when requested and reuses clean cached storage', async () => {
    const { indexer, repository, query } = fixture();
    await indexer.refreshDerivedStateInternal(query, 100, 1_700_000_000, true);
    expect((await repository.list('assetSnapshots')).length).toBeGreaterThan(0);
    expect((await repository.list('poolSnapshots')).length).toBeGreaterThan(0);
    expect((await repository.list('networkSnapshots')).length).toBeGreaterThan(0);
    await indexer.refreshDerivedStateInternal(query, 101, 1_700_000_006, false);
    expect(query.assets.assetInfosV2.entriesPaged).toHaveBeenCalledOnce();
    expect(query.poolXYK.poolProviders.entriesPaged).toHaveBeenCalledOnce();
    expect(indexer.liveValuationState.blockHeight).toBe(101);
  });

  it('removes stale authoritative rows but retains newer rows', async () => {
    const { indexer, repository, query } = fixture();
    await repository.upsertMany([
      { collection: 'assets', id: 'stale', blockHeight: 10, timestamp: 20, data: { id: 'stale' } },
      { collection: 'assets', id: 'newer', blockHeight: 101, timestamp: 20, data: { id: 'newer' } },
    ]);
    await indexer.refreshDerivedStateInternal(query, 100, 1_700_000_000, false, true);
    expect(await repository.get('assets', 'stale')).toBeNull();
    expect(await repository.get('assets', 'newer')).not.toBeNull();
  });

  it('fails before publication when a required storage domain is unavailable', async () => {
    const { indexer, repository, query } = fixture();
    query.poolXYK.reserves.entriesPaged.mockRejectedValue(new Error('RPC failed'));
    await expect(indexer.refreshDerivedStateInternal(query, 100, 1_700_000_000, false)).rejects.toThrow('RPC failed');
    expect(await repository.list('assets')).toEqual([]);
    expect(indexer.lastDerivedStorageReconciliationBlock).toBeNull();
  });

  it.each(['refreshDerivedStateInternal', 'refreshPolkamarktStateInternal', 'refreshPriceStreamInternal'])('rejects %s before API initialization', async method => {
    const { indexer, query } = fixture(); indexer.api = null;
    await expect(indexer[method](query, 100, 1_700_000_000, false)).rejects.toThrow('before the chain API is initialized');
  });

  it('refreshes price streams from pool reserves and never lets an older block overwrite them', async () => {
    const { indexer, query, repository } = fixture();
    await indexer.refreshPriceStreamInternal(query, 100, 1_700_000_000);
    const first = await repository.list('updatesStreams');
    expect(first).toHaveLength(1); expect(first[0]?.blockHeight).toBe(100);
    expect(indexer.prices.get(XOR)).toBe(2n * SCALE);
    await indexer.refreshPriceStreamInternal(query, 99, 1_699_999_999);
    expect(await repository.list('updatesStreams')).toEqual(first);
    expect(query.poolXYK.reserves.entriesPaged).toHaveBeenCalledOnce();
  });

  it('reconciles empty authoritative Polkamarkt collections and retains later publications', async () => {
    const { indexer, query, repository } = fixture();
    await repository.upsertMany([
      { collection: 'markets', id: 'old', blockHeight: 10, timestamp: 20, data: { id: 'old' } },
      { collection: 'accountPositions', id: 'new', blockHeight: 101, timestamp: 20, data: { id: 'new' } },
    ]);
    await indexer.refreshPolkamarktStateInternal(query, 100, 1_700_000_000, true);
    expect(await repository.get('markets', 'old')).toBeNull();
    expect(await repository.get('accountPositions', 'new')).not.toBeNull();
    expect(indexer.assetInfos.get(XOR).supply).toBe(2000n * SCALE);
  });

  it('preserves Polkamarkt collections when the runtime lacks their storage APIs', async () => {
    const { indexer, query, repository } = fixture(); delete query.polkamarkt;
    const document = { collection: 'markets' as const, id: 'retained', blockHeight: 10, timestamp: 20, data: { id: 'retained' } };
    await repository.upsert(document);
    await indexer.refreshPolkamarktStateInternal(query, 100, 1_700_000_000, false);
    expect(await repository.get('markets', 'retained')).toEqual(document);
  });

  it('refreshes metadata only when reconciliation is due or its domain becomes dirty', async () => {
    const { indexer, query } = fixture();
    await indexer.refreshDerivedStateInternal(query, 100, 1_700_000_000, false);
    await indexer.refreshDerivedStateInternal(query, 101, 1_700_000_006, false);
    indexer.markDerivedStorageDomainsDirty(['assetMetadata']);
    await indexer.refreshDerivedStateInternal(query, 102, 1_700_000_012, false);
    expect(query.assets.assetInfosV2.entriesPaged).toHaveBeenCalledTimes(2);
    expect(query.poolXYK.reserves.entriesPaged).toHaveBeenCalledOnce();
    await indexer.refreshDerivedStateInternal(query, 110, 1_700_000_060, false);
    expect(query.assets.assetInfosV2.entriesPaged).toHaveBeenCalledTimes(3);
    expect(query.poolXYK.reserves.entriesPaged).toHaveBeenCalledTimes(2);
  });

  it('copies live valuation containers and refuses to replace newer or more complete state', () => {
    const { indexer } = fixture();
    const assets = new Map([[XOR, { id: XOR, decimals: 18 }]]); const prices = new Map([[XOR, SCALE]]);
    const pools = [{ baseAssetId: XOR, targetAssetId: KUSD, baseAssetReserves: 10n, targetAssetReserves: 20n }];
    const stats = { poolLiquidityUSD: '12', orderBookLiquidityUSD: '0', activePools: 1 };
    expect(indexer.publishLiveValuationState(100, assets, pools, prices, stats)).toBe(true);
    assets.clear(); prices.clear(); pools[0]!.baseAssetReserves = 0n; stats.poolLiquidityUSD = '999';
    expect(indexer.liveValuationState.assets.size).toBe(1); expect(indexer.liveValuationState.prices.get(XOR)).toBe(SCALE);
    expect([...indexer.liveValuationState.pools.values()]).toEqual([{ baseAssetId: XOR, targetAssetId: KUSD, baseAssetReserves: 10n, targetAssetReserves: 20n }]);
    expect(indexer.liveValuationState.networkLiquidityStats.poolLiquidityUSD).toBe('12');
    expect(indexer.publishLiveValuationState(99, assets, [], prices, stats)).toBe(false);
    const saved = indexer.liveValuationState;
    indexer.promoteLiveValuationState({ ...saved, blockHeight: 99 }); expect(indexer.liveValuationState).toBe(saved);
    indexer.promoteLiveValuationState({ ...saved, orderBookLiquidityComplete: false }); expect(indexer.liveValuationState).toBe(saved);
  });

  it('loads the exact preceding valuation block once and clamps genesis to zero', async () => {
    const { indexer } = fixture();
    indexer.loadHistoricalValuationBaseline = vi.fn(async (blockHeight: number) => ({ blockHeight }));
    expect((await indexer.ensureLiveValuationState(101)).blockHeight).toBe(100);
    expect((await indexer.ensureLiveValuationState(101)).blockHeight).toBe(100);
    expect(indexer.loadHistoricalValuationBaseline).toHaveBeenCalledExactlyOnceWith(100, 'live-resume');
    await indexer.ensureLiveValuationState(0);
    expect(indexer.loadHistoricalValuationBaseline).toHaveBeenLastCalledWith(0, 'live-resume');
  });
});
