import { expect, it } from 'vitest';
import { ChainIndexer } from '../../../../src/worker/chain.js';
import { HOURLY_HISTORY_ASSETS } from '../../../../src/worker/hourly-history.js';
// @ts-expect-error -- plain ESM module of the comparator
import { addCoreVolume, AssetEconomics, coreVolumeFields } from '../lib/asset-economics.mjs';

it('replays writer-produced pool and core fields across inclusive cutoffs, reverse movements and nested asset references', async () => {
  const [base, target] = HOURLY_HISTORY_ASSETS.map(asset => asset.id);
  const poolId = `${base}-${target}`, timestamp = 30 * 86_400, height = 100;
  const asset = (id: string, decimals: number) => ({ id, decimals, supply: 1n });
  const assets = new Map([[base, asset(base, 6)], [target, asset(target, 18)]]);
  const prices = new Map([[base, 2_000_000_001_000_000_001n], [target, 0n]]);
  const reserve = 1_234_567n, liquidity = new Map([[base, reserve], [target, 1n]]);
  const pool = { id: poolId, baseAssetId: base, targetAssetId: target, baseAssetReserves: reserve, targetAssetReserves: 1n,
    poolTokenSupply: 1n, priceUSD: '0', liquidityUSD: '2.469134' };
  const event = (blockHeight: number, age: number, payload: object) => ({
    id: String(blockHeight), timestamp: timestamp - age, blockHeight, data: { timestamp: timestamp - age, data: payload },
  });
  const forward = { baseAssetId: base, targetAssetId: target, baseAssetAmount: '2.001', targetAssetAmount: '7.5',
    targetAssetAmountUSD: '3.000000000000000399', amountUSD: '2.999', exchangeVolumeUSD: '99999',
    nested: { collateralUSD: '9999999', assetId: base } };
  const history = [
    event(10, 7 * 86_400 + 1, forward), event(20, 7 * 86_400, forward), event(30, 86_401, forward), event(40, 86_400, forward),
    event(50, 4, { ...forward, baseAssetId: target, targetAssetId: base, collateralReinvestedUSD: '7' }),
    event(60, 0, { nested: [base, base], volumeUSD: '0.234567891234567891' }),
    event(height + 1, 0, forward),
  ];

  const writer = Object.create(ChainIndexer.prototype);
  writer.config = { snapshotRetentionMode: 'all' };
  writer.repository = { getMany: async () => new Map() };
  writer.loadAnalyticsInputDocuments = async () => ({ documents: { history: history.filter(row => row.blockHeight <= height),
    orderBookOrders: [], assetDaySnapshots: [], orderBookDaySnapshots: [] }, rollingNetworkInputs: { totals: new Map() } });
  const analytics = await writer.buildAnalytics(timestamp, assets, prices, [pool], {}, height);
  const publishedPools = await writer.createPoolDocuments([pool], analytics, new Map(), height, timestamp, true);
  const publishedAssets = await writer.createAssetDocuments(assets, prices, liquidity, analytics, height, timestamp, false);
  const totals = new Map([[base, { day: 0n, week: 0n }], [target, { day: 0n, week: 0n }]]);
  const replay = new AssetEconomics(null, undefined, undefined, 'poolSnapshots');
  for (const row of publishedPools) if (row.collection === 'poolSnapshots' && row.data.type !== 'BLOCK') {
    replay.watch(poolId, row.data.type, height, timestamp, 'private', row.id, row.data);
  }
  for (const row of history) {
    await replay.history(row);
    addCoreVolume(totals, row, height, timestamp);
  }
  expect([...replay.results()].map(result => result.problems)).toEqual([[], [], [], []]);
  for (const row of publishedAssets) {
    const expected = coreVolumeFields(totals.get(row.id), liquidity.get(row.id), assets.get(row.id)!.decimals, row.data.priceUSDExact);
    expect(row.data).toMatchObject(expected);
  }
});
