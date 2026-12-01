import { cpSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { fromBufferKey } from 'ordered-binary';
import { describe, expect, it } from 'vitest';

// @ts-expect-error -- plain ESM modules of the tool
import { canonical, diffPaths } from '../lib/canonical.mjs';
// @ts-expect-error -- plain ESM modules of the tool
import { COUNTED_INDEXES, countKeyParts, parseChartId, parseNetworkAggregateId, percentChange, SampleModel, SNAPSHOT_WINDOW_SECONDS,
  truncate8 } from '../lib/allowlist.mjs';
// @ts-expect-error -- plain ESM modules of the tool
import { AssetEconomics, xorFeeBurn } from '../lib/asset-economics.mjs';
// @ts-expect-error -- plain ESM modules of the tool
import { fastKeyParts, peekEnvelopeHeight } from '../lib/engine.mjs';
// @ts-expect-error -- plain ESM modules of the tool
import { KasumiReader, readManifest } from '../lib/kasumi.mjs';
// @ts-expect-error -- plain ESM modules of the tool
import { ALLOWLIST_BASIS, loadRelease } from '../lib/release.mjs';
// @ts-expect-error -- plain ESM modules of the tool
import { bindingProblems } from '../lib/evidence.mjs';
import { STATS_CURSOR_ID, statsEvidenceDigest } from '../../../../src/stats-recovery.js';
import { ChainIndexer } from '../../../../src/worker/chain.js';
import { uniqueIndexedAccountIds } from '../../../../src/account-activity.js';
import { parseRuntimeUInt32 } from '../../../../src/repository/validation.js';
// @ts-expect-error -- plain ESM module of the tool
import { accountTransactionsFor } from '../lib/history-projections.mjs';
// @ts-expect-error -- plain ESM modules of the tool
import { parseArguments } from '../compare.mjs';
import { MemoryRepository } from '../../../../src/repository/memory.js';
import { readConfig } from '../../../../src/config.js';
import { encodeRocksDocument } from '../../../../src/repository/rocksdb-document.js';
import { ADMISSION_DIGEST, createDatabase, encodeValue, hashFor, HEAVY_TIMEOUT_MS, keyOf, RELEASE, scratch } from './helpers.js';
// @ts-expect-error -- plain ESM modules of the tool
import { boundaryRouteProblem, classifyChart, classifyDerived, completeAssetSampleInventory, corePublication, exactPoolLiquidity, hourlyBoundaryEvidence, hourlyCloseReplayProblem, hourlyTargetSchedule, poolTokenPrice, priceProblem,
  selectedTargetProblem, verifySharedDerived } from '../lib/allowlist.mjs';
import { buildAssetHourlyCloseDocumentsAtBoundary, deriveAssetPrices, HOURLY_HISTORY_ASSETS, HOURLY_HISTORY_GENESIS,
  selectHourlyHistoryTargets } from '../../../../src/worker/hourly-history.js';

const repository = resolve(import.meta.dirname, '../../../..');

describe('the sample history used for asset economics', () => {
  it('preserves each integer remainder in the pinned XOR fee split', () => {
    const writer = Object.create(ChainIndexer.prototype);
    for (const fee of [null, -1, 1, 7, 20, 84, 85, 86, 12.9, '1,000', { inner: '0x55' }, String(2n ** 128n - 1n)]) {
      expect(xorFeeBurn(fee)).toBe(writer.extractXorFeeBurn(fee));
    }
  });

  it('includes both legs and the inclusive lower bound but excludes a later same-timestamp block', async () => {
    const replay = new AssetEconomics('XOR');
    for (const [height, amount, amountUSD] of [[11, '3', '8'], [12, '6', '16']] as const) {
      replay.watch('VAL', 'DEFAULT', height, 1300, 'private', 'sample', { mint: '0', burn: '0', volume: { amount, amountUSD } });
    }
    for (const [height, timestamp] of [[1, 999], [2, 1000], [12, 1300], [13, 1300]]) {
      await replay.history({ id: 'swap', blockHeight: height, timestamp, data: { timestamp, module: 'liquidityProxy', method: 'swap',
        data: { baseAssetId: 'VAL', targetAssetId: 'VAL', amount: '1', targetAssetAmount: '2', amountUSD: '4' } } });
    }
    expect([...replay.results()].map(row => row.problems)).toEqual([[], []]);
  });
});

describe('canonical comparison', () => {
  it('ignores key order and keeps types apart', () => {
    expect(canonical({ a: 1, b: { c: [1, '2'] } })).toBe(canonical({ b: { c: [1, '2'] }, a: 1 }));
    expect(canonical({ a: 1 })).not.toBe(canonical({ a: '1' }));
    expect(canonical({ a: null })).not.toBe(canonical({ a: undefined }));
    expect(canonical({ a: undefined })).not.toBe(canonical({}));
    expect(canonical(1n)).not.toBe(canonical(1));
    expect(canonical(Buffer.from('ab'))).toBe(canonical(new Uint8Array([0x61, 0x62])));
  });

  it('reports leaf paths with the missing side', () => {
    expect(diffPaths({ data: { a: 1, b: { c: 2 } } }, { data: { a: 1, b: { c: 3 }, d: 4 } })).toEqual([
      { path: 'data.b.c', key: '["data","b","c"]', private: 2, reference: 3 },
      { path: 'data.d', key: '["data","d"]', private: undefined, reference: 4, missing: 'private' },
    ]);
    // A literal key containing a dot is a different field from the nested one.
    expect(diffPaths({ 'priceUSD.open': 1 }, { 'priceUSD.open': 2 })[0]!.key).toBe('["priceUSD.open"]');
  });
});

describe('suffix history projections', () => {
  it('reconstructs the pinned writer’s ordinary, bridge and direct or nested Polkamarkt account rows', () => {
    const trade = { market_id: '7', market_ids: [7, '9'], direction: 'up', sharesAmountIn: '3', avgPrice: '2', amountUsd: '6' };
    for (const [id, module, method, data, calls, accounts] of [
      ['ordinary', 'assets', 'transfer', {}, [], ['alice', 'bob', 'carol']],
      ['evm-mint', 'bridgeProxy', 'mint', { networkId: '42' }, [], ['bob', 'carol']],
      ['lib-mint', 'bridgeProxy', 'mint', { networkId: 'Liberland' }, [], ['bob']],
      ['outbound', 'bridgeProxy', 'burn', { networkId: 'Liberland' }, [], ['alice', 'bob']],
      ['trade', 'polkamarkt', 'buy', trade, [], ['alice', 'bob', 'carol']],
      ['batch', 'utility', 'batchAll', {}, [{ module: 'polkamarkt', method: 'buy', data: { args: trade } }], ['alice', 'bob', 'carol']],
    ] as const) {
      const source = { collection: 'historyElements' as const, id, blockHeight: 100, timestamp: 1700000000,
        data: { id, address: 'alice', dataFrom: 'bob', dataTo: 'carol', module, method, blockHash: hashFor(100), data, calls } };
      const expected = ChainIndexer.prototype['createAccountTransactionDocuments']({ id, accounts: [...accounts] },
        source.blockHeight, source.timestamp, source);
      expect(accountTransactionsFor({ uniqueIndexedAccountIds, parseRuntimeUInt32 }, source), id).toEqual(expected);
    }
  });
});

describe('key and value decoding', () => {
  it('splits plain string keys exactly as ordered-binary decodes them', () => {
    const keys: unknown[][] = [['d', 'historyElements', `0x${'ab'.repeat(32)}`], ['d', 'networkSnapshots', 'block-28191817'],
      ['x', 'assetSnapshots', 'a-t', 'asset', 'DEFAULT', '2:0010:1792939554:', 'asset-x-DEFAULT-1'], ['m', 'count', 'assets'],
      ['d', 'assetSnapshots', 'orderBook-0-0x02-0x00-DEFAULT-1792939500']];
    for (const key of keys) expect(fastKeyParts(keyOf(key))).toEqual(fromBufferKey(keyOf(key)));
    expect(fastKeyParts(keyOf(['x', 'accountMeta', 'c', 1792939554, 'id']))).toBeNull();
    expect(fastKeyParts(keyOf(['d', 'accounts', '']))).toBeNull();
    expect(fastKeyParts(keyOf(['d', 'accounts', 'ünicode']))).toBeNull();
  });

  it('peeks the block height of stored envelopes', () => {
    for (const height of [0, 5, 127, 128, 255, 256, 65_535, 65_536, 28_191_817, 4_294_967_295, null]) {
      const stored = encodeRocksDocument({ collection: 'historyElements', id: 'x', blockHeight: height, timestamp: 1_792_939_554, data: { id: 'x' } });
      expect(peekEnvelopeHeight(encodeValue(stored))).toBe(height);
    }
    expect(peekEnvelopeHeight(encodeValue(1))).toBeUndefined();
  });
});

describe('allowlist facts', () => {
  it('parses chart and network aggregate ids and refuses misaligned buckets', () => {
    expect(parseChartId('assetSnapshots', 'asset-0x02-DEFAULT-1000200')).toEqual({ prefix: 'asset', entity: '0x02', type: 'DEFAULT', bucket: 1_000_200 });
    expect(parseChartId('poolSnapshots', 'pool-0xa-0xb-BLOCK-123')).toEqual({ prefix: 'pool', entity: '0xa-0xb', type: 'BLOCK', bucket: 123 });
    expect(parseChartId('orderBookSnapshots', 'orderBook-0-0xa-0xb-HOUR-3600')).toMatchObject({ entity: '0-0xa-0xb', type: 'HOUR' });
    expect(parseChartId('assetSnapshots', 'pool-0xa-0xb-HOUR-3600')).toBeNull();
    expect(parseChartId('assetSnapshots', 'asset-0x02-DEFAULT-1000201')).toBeNull();
    expect(parseNetworkAggregateId('network-all-MONTH-1788480000')).toEqual({ type: 'MONTH', bucket: 1_788_480_000 });
    expect(parseNetworkAggregateId('block-5')).toBeNull();
    expect(SNAPSHOT_WINDOW_SECONDS).toEqual({ DEFAULT: 300, HOUR: 3_600, DAY: 86_400, MONTH: 2_592_000 });
  });

  it('models the heights each writer samples', () => {
    const session = { name: 'session', exact: true, firstBlock: 100, lastBlock: 160, closingBlock: 160, precedingTimestamp: 994, firstTimestamp: 1_000, lastTimestamp: 1_360 };
    const startup = { name: 'startup', exact: false, firstBlock: 20, lastBlock: 60, closingBlock: 33, precedingTimestamp: 0, firstTimestamp: 1, lastTimestamp: 2 };
    const model = new SampleModel([session, startup]);
    expect([model.backfill(100), model.backfill(150), model.backfill(160), model.backfill(25), model.backfill(50)])
      .toEqual([session, session, null, startup, null]);
    expect([model.privateSample(150), model.privateSample(160), model.privateSample(175), model.privateSample(33), model.privateSample(50)])
      .toEqual([false, true, true, true, true]);
    expect([model.referenceSample(150), model.referenceSample(160)]).toEqual([true, false]);
    expect([model.privateNetworkWrite(99), model.privateNetworkWrite(137), model.privateNetworkWrite(98)]).toEqual([true, true, false]);
    // Without closing evidence a restart's whole interval counts as skipped, and no height as its close.
    const unknown = new SampleModel([{ ...startup, closingBlock: null }]);
    expect([unknown.privateSample(41), unknown.privateSample(50), Boolean(unknown.backfill(60)), unknown.closing(41)]).toEqual([false, false, true, null]);
  });

  it('reproduces the writer\'s percentChange and price truncation', () => {
    expect(percentChange('3', '3.5')).toBe('16.6666666666666666');
    expect(percentChange('0', '3')).toBe('0');
    expect(percentChange('4', '3')).toBe('-25');
    expect(truncate8('5.0105000000000000005')).toBe('5.0105');
  });

  it('maps an index key to its counted prefix', () => {
    expect(countKeyParts(['x', 'assetSnapshots', 'a-t', 'A', 'BLOCK', '2:0010:1:', 'id'])).toEqual(['m', 'indexCount', 'assetSnapshots', 'a-t', 'A', 'BLOCK']);
    expect(countKeyParts(['x', 'assetSnapshots', 't', '2:0010:1:', 'id'])).toBeNull();
    expect(countKeyParts(['x', 'poolXYKs', 'b-i', 'A', 'id'])).toBeNull();
  });
});

describe('prices and liquidity from their sources', () => {
  const XOR = HOURLY_HISTORY_ASSETS[0]!.id, VAL = HOURLY_HISTORY_ASSETS[1]!.id, DAI = HOURLY_HISTORY_ASSETS[3]!.id;
  const UNIT = 10n ** 18n;
  const registry = (...ids: string[]) => new Map(ids.map((id) => [id, { id, decimals: 18 }]));
  it('gives no price and no liquidity where the registered assets and reserves price nothing', () => {
    // The eighth review's baseline: only XOR registered, one XOR/VAL pool of 28,192,000 and 7 atoms.
    const published = corePublication(deriveAssetPrices, registry(XOR), [{ baseAssetId: XOR, targetAssetId: VAL, baseAssetReserves: 28_192_000n,
      targetAssetReserves: 7n }]);
    expect(published.assets.get(XOR)).toEqual({ priceUSD: '0', priceUSDExact: null });
    expect(published.pools.get(`${XOR}-${VAL}`)).toEqual({ liquidityUSD: '0', liquidityUSDExact: null, priceUSD: '0', priceUSDExact: null });
    expect([published.poolLiquidityUSD, published.activePools]).toEqual(['0', 0]);
  });
  it('prices assets through the stable pool and values each pool at those marks', () => {
    const pools = [{ baseAssetId: XOR, targetAssetId: DAI, baseAssetReserves: 200n * UNIT, targetAssetReserves: 700n * UNIT },
      { baseAssetId: XOR, targetAssetId: VAL, baseAssetReserves: 40n * UNIT + 28_192_000n, targetAssetReserves: 56n * UNIT }];
    const published = corePublication(deriveAssetPrices, registry(XOR, VAL, DAI), pools);
    expect(published.assets.get(DAI)).toEqual({ priceUSD: '1', priceUSDExact: '1' });
    expect(published.assets.get(XOR)).toEqual({ priceUSD: '3.5', priceUSDExact: '3.5' });
    // VAL: 140.000000000098672 USD of XOR over 56 VAL.
    expect(published.assets.get(VAL)).toEqual({ priceUSD: '2.500000000001762', priceUSDExact: '2.500000000001762' });
    expect(published.pools.get(`${XOR}-${DAI}`)).toEqual({ liquidityUSD: '1400', liquidityUSDExact: '1400', priceUSD: '1', priceUSDExact: '1' });
    expect(published.pools.get(`${XOR}-${VAL}`)).toEqual({ liquidityUSD: '280', liquidityUSDExact: '280.000000000197344', priceUSD: '2.500000000001762',
      priceUSDExact: '2.500000000001762' });
    expect([published.poolLiquidityUSD, published.activePools]).toEqual(['1680', 2]);
    expect(poolTokenPrice('280', 3n * UNIT)).toBe('93.33333333');
    expect(poolTokenPrice('280', 0n)).toBe('0');
    // An unregistered leg has no mark: the pool keeps its priced leg's value and no exact liquidity.
    const partial = corePublication(deriveAssetPrices, registry(XOR, DAI), pools);
    expect(partial.pools.get(`${XOR}-${VAL}`)).toEqual({ liquidityUSD: '140', liquidityUSDExact: null, priceUSD: '0', priceUSDExact: null });
    // Mixed precisions are brought to the larger one (exactPoolLiquidity).
    expect(exactPoolLiquidity(5n, 7n, 2n * UNIT, 3n * UNIT, 0, 1)).toBe('12.1');
    expect(exactPoolLiquidity(0n, 7n, undefined, 3n * UNIT, undefined, 0)).toBe('21');
    expect(exactPoolLiquidity(1n, 7n, undefined, 3n * UNIT, 0, 0)).toBeNull();
  });
});

describe('inventory of an unregistered pool target', () => {
  it('uses the successor valuation or a full row from that exact sample to prove the asset inventory complete', () => {
    const rows = new Map<string, { blockHeight: number; data: { type: string; listedAssets: number } }>();
    const complete = () => completeAssetSampleInventory(400, 600, 3, (id: string) => rows.get(id));
    rows.set('block-400', { blockHeight: 400, data: { type: 'BLOCK', listedAssets: 3 } });
    rows.set('network-all-DEFAULT-600', { blockHeight: 401, data: { type: 'DEFAULT', listedAssets: 3 } });
    expect(complete()).toBe(false);
    rows.set('block-401', { blockHeight: 401, data: { type: 'BLOCK', listedAssets: 3 } });
    expect(complete()).toBe(true);
    rows.delete('block-401');
    rows.set('network-all-DEFAULT-600', { blockHeight: 400, data: { type: 'DEFAULT', listedAssets: 3 } });
    expect(complete()).toBe(true);
    rows.get('network-all-DEFAULT-600')!.data.listedAssets = 4;
    expect(complete()).toBe(false);
  });
});

describe('hourly targets and closes', () => {
  const XOR = HOURLY_HISTORY_ASSETS[0]!, VAL = HOURLY_HISTORY_ASSETS[1]!, PSWAP = HOURLY_HISTORY_ASSETS[2]!, DAI = HOURLY_HISTORY_ASSETS[3]!;
  const OTH = { id: `0x02${'77'.repeat(31)}`, symbol: 'OTH' }, NEW = { id: `0x02${'88'.repeat(31)}`, symbol: 'NEW' };
  const UNIT = 10n ** 18n;
  const base = HOURLY_HISTORY_ASSETS.map((target) => ({ id: target.id, symbol: target.symbol }));
  // Four boundaries an hour apart: block 100 completed the hour of 3,600, and so on.
  const boundaries = [100, 700, 1_300, 1_900].map((height, index) => ({ height, previous: 7_199 + index * 3_600, at: 7_205 + index * 3_600 }));
  const hourOf = (index: number) => Math.floor(boundaries[index]!.previous / 3_600) * 3_600;
  const sorted = (...targets: Array<{ id: string; symbol: string }>) => [...base, ...targets].sort((left, right) => (left.id < right.id ? -1 : 1));
  /** The schedule for a set of retained closes: `closes` maps a target to the boundaries (by index) that closed it. */
  async function expand(input: Parameters<typeof hourlyTargetSchedule>[0]) {
    const schedule = hourlyTargetSchedule(input);
    const required = [], grown = [];
    for (const [index] of boundaries.entries()) {
      const step = await schedule.atBoundary(index);
      required.push([...step.required.values()]);
      for (const id of step.grown) grown.push({ index, target: step.required.get(id) });
    }
    return { required, grown, problems: schedule.problems };
  }
  const schedule = (catalogue: { blockHeight: number; timestamp: number; targets: Array<{ id: string; symbol: string }> } | null,
    closes: Record<string, number[]>, windowsFrom = 50) => expand({ boundaries, catalogue, base, windowsFrom,
    firstClose: (id: string) => (closes[id]?.length ? hourOf(Math.min(...closes[id]!)) : undefined),
    closed: (id: string, index: number) => Boolean(closes[id]?.includes(index)) });
  const owed = (result: { required: Array<Array<{ id: string }>> }, id: string) => result.required.map((targets) => targets.some((target) => target.id === id));

  it('owes every base target at every boundary and a catalogued target from the catalogue\'s block on', async () => {
    const before = await schedule({ blockHeight: 40, timestamp: 1, targets: sorted(OTH) }, {});
    expect(before.problems).toEqual([]);
    expect(owed(before, OTH.id)).toEqual([true, true, true, true]);
    expect(owed(before, VAL.id)).toEqual([true, true, true, true]);
    expect(before.grown).toEqual([]);
  });

  it('follows the catalogue\'s growth: a target is owed from the boundary that selected it, and its first and middle closes cannot be removed', async () => {
    // The catalogue grew at the second boundary (block 700), which selected OTH and closed it, as the later ones did.
    const grown = { blockHeight: 700, timestamp: boundaries[1]!.at, targets: sorted(OTH) };
    const genuine = await schedule(grown, { [OTH.id]: [1, 2, 3] });
    expect(genuine.problems).toEqual([]);
    expect(owed(genuine, OTH.id)).toEqual([false, true, true, true]);
    expect(genuine.grown).toEqual([{ index: 1, target: OTH }]);
    // Its first close removed: the boundary that wrote the catalogue still owes it. A middle one removed: still owed.
    expect(owed(await schedule(grown, { [OTH.id]: [2, 3] }), OTH.id)).toEqual([false, true, true, true]);
    expect(owed(await schedule(grown, { [OTH.id]: [1, 3] }), OTH.id)).toEqual([false, true, true, true]);
    // A later growth (NEW at the fourth boundary) rewrote the catalogue there: OTH is owed from its earliest retained close on.
    const later = { blockHeight: 1_900, timestamp: boundaries[3]!.at, targets: sorted(OTH, NEW) };
    const twice = await schedule(later, { [OTH.id]: [1, 2, 3], [NEW.id]: [3] });
    expect(twice.problems).toEqual([]);
    expect(owed(twice, OTH.id)).toEqual([false, true, true, true]);
    expect(owed(twice, NEW.id)).toEqual([false, false, false, true]);
    expect(twice.grown).toEqual([{ index: 1, target: OTH }, { index: 3, target: NEW }]);
    // ...so a middle close of OTH cannot be removed, nor NEW's first one at the catalogue's block.
    expect(owed(await schedule(later, { [OTH.id]: [1, 3], [NEW.id]: [3] }), OTH.id)).toEqual([false, true, true, true]);
    expect(owed(await schedule(later, { [OTH.id]: [1, 2, 3] }), NEW.id)).toEqual([false, false, false, true]);
    // A close retained from before the windows makes its target owed at every boundary.
    expect(owed(await expand({ boundaries, catalogue: later, base, windowsFrom: 50, firstClose: (id: string) => (id === OTH.id ? 0 : undefined),
      closed: () => false }), OTH.id)).toEqual([true, true, true, true]);
  });

  it('refuses a catalogue written where no boundary could have written it', async () => {
    // The eighth review's case: grown on a block that completed no hour (and so closed nothing).
    expect((await schedule({ blockHeight: 1_950, timestamp: 99, targets: sorted(OTH) }, {})).problems.join()).toMatch(/written at block 1950, which completed no hour/);
    expect((await schedule({ blockHeight: 700, timestamp: boundaries[1]!.at + 6, targets: sorted(OTH) }, { [OTH.id]: [1, 2, 3] })).problems.join())
      .toMatch(/not at that block's timestamp/);
    expect((await schedule({ blockHeight: 700, timestamp: boundaries[1]!.at, targets: [OTH, ...base] }, { [OTH.id]: [1, 2, 3] })).problems.join())
      .toMatch(/not in the id order the writer stores/);
    // A catalogue from before the windows is the clone's: its block and order are not this session's to judge.
    expect((await schedule({ blockHeight: 45, timestamp: 99, targets: [OTH, ...base] }, {})).problems).toEqual([]);
  });

  // The pinned state of an hour's last block: XOR, VAL, DAI and OTH registered; XOR/DAI anchors XOR, XOR/VAL and XOR/OTH follow (OTH at 1.4).
  const metadata = (target: { id: string; symbol: string }) => [target.id, { id: target.id, symbol: target.symbol, decimals: 18 }] as const;
  const assets = new Map([metadata(XOR), metadata(VAL), metadata(DAI), metadata(OTH)]);
  const pools = [{ baseAssetId: XOR.id, targetAssetId: DAI.id, baseAssetReserves: 200n * UNIT, targetAssetReserves: 700n * UNIT },
    { baseAssetId: XOR.id, targetAssetId: VAL.id, baseAssetReserves: 40n * UNIT, targetAssetReserves: 56n * UNIT },
    { baseAssetId: XOR.id, targetAssetId: OTH.id, baseAssetReserves: 40n * UNIT, targetAssetReserves: 100n * UNIT }];
  const closesOf = (state: typeof pools, targets = selectHourlyHistoryTargets(assets, state), registered = assets) => {
    const priceRoutes = new Map<string, typeof pools>();
    const prices = deriveAssetPrices(registered, state, priceRoutes);
    return new Map(buildAssetHourlyCloseDocumentsAtBoundary({ before: { height: 99, hash: hashFor(99), timestamp: 7_199 },
      after: { height: 100, hash: hashFor(100), timestamp: 7_205 }, genesisHash: HOURLY_HISTORY_GENESIS, denominator: '1000', assets: registered, prices,
      pools: state, priceRoutes, xorPoolsComplete: true, targets }).map((row) => [String(row.data.assetId), row]));
  };
  const release = { HOURLY_HISTORY_ASSETS, deriveAssetPrices, buildAssetHourlyCloseDocumentsAtBoundary };
  const closes = closesOf(pools);
  const decimalsOf = (id: string) => (closes.get(id)?.data.closeEvidence as { decimals: number | null } | undefined)?.decimals ?? undefined;
  const replay = (row: unknown, target: { id: string; symbol: string }) => hourlyCloseReplayProblem(release, row, target, decimalsOf);
  const withEvidence = (row: { data: Record<string, unknown> }, changes: Record<string, unknown>) => ({ ...row, data: { ...row.data,
    closeEvidence: { ...(row.data.closeEvidence as object), ...changes } } });
  const withClose = (row: { data: Record<string, unknown> }, close: string | null) => ({ ...row, data: { ...row.data, priceUSD: { close } } });

  it('rejects a private-only incident-list reversal even when each unpriced close separately replays', async () => {
    const llm = base.find(({ symbol }) => symbol === 'LLM')!;
    const registered = new Map(base.map(metadata));
    const pools = [[VAL, PSWAP], [VAL, llm], [PSWAP, llm]].map(([a, b]) => ({
      baseAssetId: a!.id, targetAssetId: b!.id, baseAssetReserves: 0n, targetAssetReserves: 0n,
    }));
    const rows = closesOf(pools, base, registered);
    const original = rows.get(PSWAP.id)!;
    const evidence = original.data.closeEvidence as { pools: unknown[] };
    const changed = withEvidence(original, { pools: [...evidence.pools].reverse() });
    expect(hourlyCloseReplayProblem(release, changed, PSWAP, () => 18)).toBeNull();
    const empty = { first: null, last: null, heights: [] };
    const ctx = { model: { windowsMeetingTime: () => [{ name: 'session' }] }, sampleInfo: () => ({ private: empty, reference: empty }) };
    const check = (privateRow: unknown) => classifyChart(ctx, 'assetSnapshots', original.id, privateRow, original, diffPaths(privateRow, original));
    expect((await check(original)).verdict).toBe('allowlisted');
    expect(await check(changed)).toMatchObject({ verdict: 'unexplained', reason: expect.stringMatching(/block-transaction fields/) });
  });

  it('ends price competition after the twelfth general layer', () => {
    const intermediate = Array.from({ length: 11 }, (_, n) => ({ id: `0x${(0x2000 + n).toString(16).padEnd(64, '0')}`, symbol: `A${n + 1}` }));
    const chain = [DAI, ...intermediate, VAL, PSWAP];
    const registered = new Map([...base, ...intermediate].map(metadata));
    const pools = chain.slice(1).map((asset, n) => ({
      baseAssetId: chain[n]!.id, targetAssetId: asset.id, baseAssetReserves: 200n * UNIT, targetAssetReserves: 200n * UNIT,
    }));
    const rows = closesOf(pools, base, registered);
    const entries = [...rows].map(([id, row]) => [id, row.data.closeEvidence]);
    expect(rows.get(VAL.id)?.data.closeEvidence).toMatchObject({ availability: 'priced', poolObservationCount: 12 });
    expect(rows.get(PSWAP.id)?.data.closeEvidence).toMatchObject({ availability: 'price-unavailable' });
    const state = hourlyBoundaryEvidence(XOR.id, entries, new Map(intermediate.map(({ id }) => [id, 18])));
    expect(state.reason ?? state.missing).toBeUndefined();
    expect(boundaryRouteProblem(release, state)).toBeNull();
  });

  it('rebuilds every close the boundary writer emits from the close\'s own evidence', () => {
    // The selection added OTH (a direct XOR pool above one XOR) to the seven base targets.
    expect([...closes.keys()].length).toBe(8);
    for (const [id, row] of closes) expect(replay(row, { id, symbol: String((row.data.closeEvidence as { requestedSymbol: string }).requestedSymbol) }), id).toBeNull();
    expect(closes.get(XOR.id)!.data.priceUSD).toEqual({ close: '3.5' });
    expect(closes.get(XOR.id)!.data.closeEvidence).toMatchObject({ xorPool: null, poolObservationCount: 1 });
    expect(closes.get(DAI.id)!.data.closeEvidence).toMatchObject({ availability: 'priced', poolObservationCount: 0, xorPool: { baseDecimals: 18 } });
    expect(closes.get(PSWAP.id)!.data.closeEvidence).toMatchObject({ availability: 'metadata-unavailable', marketStatus: 'no-observed-pool' });
    expect(Object.hasOwn(closes.get(PSWAP.id)!.data.closeEvidence as object, 'xorPool')).toBe(false);
    // A target that is not priced: its pools are listed (here one below the liquidity gate).
    expect(closes.get(OTH.id)!.data.priceUSD).toEqual({ close: '1.4' });
    const shallow = closesOf([pools[0]!, pools[1]!, { ...pools[2]!, baseAssetReserves: 2n * UNIT, targetAssetReserves: 5n * UNIT }], selectHourlyHistoryTargets(assets, pools));
    expect(shallow.get(OTH.id)!.data.closeEvidence).toMatchObject({ availability: 'price-unavailable', marketStatus: 'liquidity-gate-or-route-unavailable' });
    expect(hourlyCloseReplayProblem(release, shallow.get(OTH.id), OTH, decimalsOf)).toBeNull();
  });

  it('refuses a close price, a direct pool, a route or a market status the boundary writer does not emit', () => {
    const xor = closes.get(XOR.id)!, val = closes.get(VAL.id)!, dai = closes.get(DAI.id)!, pswap = closes.get(PSWAP.id)!, oth = closes.get(OTH.id)!;
    // The eighth review's two mutations of an XOR close.
    expect(replay(withClose(xor, '0.00000000000000000001'), XOR)).toMatch(/holds the close "0.00000000000000000001", but its recorded evidence gives "3.5"/);
    expect(replay(withEvidence(xor, { xorPool: { fake: 1 } }), XOR)).toMatch(/whose xorPool is not what the release's boundary writer builds/);
    // A direct pool the route itself contradicts, one left out, and one in the other orientation.
    const direct = (val.data.closeEvidence as { xorPool: Record<string, unknown> }).xorPool;
    expect(replay(withEvidence(val, { xorPool: { ...direct, baseAssetReserves: '1' } }), VAL)).toMatch(/whose xorPool is not/);
    expect(replay(withEvidence(val, { xorPool: null }), VAL)).toMatch(/whose xorPool is not/);
    expect(replay(withEvidence(dai, { xorPool: { ...(dai.data.closeEvidence as { xorPool: object }).xorPool, baseDecimals: 12 } }), DAI)).toMatch(/whose xorPool is not/);
    // A route that prices the target otherwise, or not at all; a stable priced away from 1.
    const route = (val.data.closeEvidence as { pools: Array<Record<string, string>> }).pools;
    expect(replay(withEvidence(val, { pools: [route[0], { ...route[1], targetAssetReserves: String(28n * UNIT) }] }), VAL))
      .toMatch(/holds the close "2.5", but its recorded evidence gives "5"/);
    expect(replay(withEvidence(val, { pools: [route[1]], poolObservationCount: 1 }), VAL)).toMatch(/recorded route is not the route the release's price discovery prices it by/);
    expect(replay(withClose(dai, '1.01'), DAI)).toMatch(/holds the close "1.01", but its recorded evidence gives "1"/);
    // The market status follows from the observed pools; a close without metadata has no direct pool.
    expect(replay(withEvidence(pswap, { marketStatus: 'unknown' }), PSWAP)).toMatch(/whose marketStatus is not/);
    expect(replay(withEvidence(pswap, { xorPool: null }), PSWAP)).toMatch(/whose xorPool is not/);
    // An unpriced close whose own pools already price it (a stable anchor above the gate).
    const unpriced = withClose(withEvidence(oth, { availability: 'price-unavailable', marketStatus: 'liquidity-gate-or-route-unavailable',
      pools: [{ baseAssetId: DAI.id, targetAssetId: OTH.id, baseAssetReserves: String(500n * UNIT), targetAssetReserves: String(50n * UNIT) }], poolObservationCount: 1,
      xorPool: null }), null);
    expect(replay(unpriced, OTH)).toMatch(/holds the close null, but its recorded evidence gives "10"/);
    // A route through an asset whose decimals no close of the boundary records cannot be recomputed.
    expect(hourlyCloseReplayProblem(release, val, VAL, () => undefined)).toMatch(/price route crosses .* without a usable boundary precision/);
    // Decimals beyond the metadata's range are never computed with: the close's own, or a route asset's.
    expect(replay(withEvidence(val, { decimals: 1_000_000_000 }), VAL)).toMatch(/decimals the boundary writer does not accept/);
    expect(hourlyCloseReplayProblem(release, val, VAL, (id: string) => (id === DAI.id ? 1_000_000_000 : 18))).toMatch(/price route crosses/);
  });

  it('joins normalized direct XOR observations with storage-oriented pools and checks identities and u128 bounds', () => {
    const reversed = closesOf([{ baseAssetId: DAI.id, targetAssetId: XOR.id, baseAssetReserves: pools[0]!.targetAssetReserves,
      targetAssetReserves: pools[0]!.baseAssetReserves }, ...pools.slice(1)]);
    const entries = [...reversed].map(([id, row]) => [id, row.data.closeEvidence] as const);
    const state = hourlyBoundaryEvidence(XOR.id, entries);
    expect(state.reason).toBeUndefined();
    for (const [id, row] of reversed) {
      expect(hourlyCloseReplayProblem(release, row, { id }, (asset: string) => state.decimals.get(asset))).toBeNull();
    }
    const replace = (asset: string, changes: Record<string, unknown>) => entries.map(([id, evidence]) =>
      [id, id === asset ? { ...(evidence as object), ...changes } : evidence]);
    expect(hourlyBoundaryEvidence(XOR.id, replace(DAI.id, { xorPool: null })).reason).toMatch(/denies a direct XOR pool/);
    const observed = { baseAssetId: OTH.id, targetAssetId: PSWAP.id, baseAssetReserves: '0', targetAssetReserves: String((1n << 128n) - 1n) };
    const observedState = (pool: typeof observed) => hourlyBoundaryEvidence(XOR.id,
      replace(PSWAP.id, { pools: [pool], poolObservationCount: 1 }));
    expect(observedState(observed).reason).toBeUndefined();
    for (const change of [{ baseAssetId: 'not-an-asset' }, { baseAssetId: PSWAP.id }, { baseAssetReserves: String(1n << 128n) }]) {
      expect(observedState({ ...observed, ...change }).reason).toMatch(/distinct canonical asset IDs and canonical u128 reserves/);
    }
  });

  it('distinguishes a losing route, an unobserved deep pool, and witnessed dust on the writer\'s direct XOR quote', () => {
    const hidden = { id: `0x${'3c'.repeat(32)}`, symbol: 'HIDDEN' };
    const registered = new Map([...assets, metadata(hidden)]);
    const throughDai = { baseAssetId: DAI.id, targetAssetId: OTH.id, baseAssetReserves: 400n * UNIT, targetAssetReserves: 200n * UNIT };
    const state = [...pools, throughDai, { baseAssetId: OTH.id, targetAssetId: hidden.id, baseAssetReserves: 50_000n * UNIT, targetAssetReserves: 20n * UNIT }];
    const rows = closesOf(state, selectHourlyHistoryTargets(registered, state), registered);
    // The third pool exists but no target lists it. It demotes OTH's direct XOR pool to dust and DAI wins.
    expect(rows.has(hidden.id)).toBe(false);
    const actual = rows.get(OTH.id)!;
    expect(actual.data.priceUSD).toEqual({ close: '2' });
    const check = (oth: typeof actual, closes = rows) => {
      const entries = [...closes].map(([id, row]) => [id, (id === OTH.id ? oth : row).data.closeEvidence]);
      const evidence = hourlyBoundaryEvidence(XOR.id, entries);
      expect(evidence.reason).toBeUndefined();
      return boundaryRouteProblem(release, evidence);
    };
    expect(check(actual)).toEqual({ uncertain: { assetId: OTH.id, input: 'deepest reserve for the direct XOR dust threshold' } });
    // A mandatory, unpriced PSWAP close witnesses OTH's actual deep reserve. PSWAP has too little depth to be priced.
    const witnessed = [...pools, throughDai, { ...state.at(-1)!, targetAssetId: PSWAP.id, targetAssetReserves: UNIT / 10n }];
    const registeredPswap = new Map([...assets, metadata(PSWAP)]);
    const all = closesOf(witnessed, selectHourlyHistoryTargets(registeredPswap, witnessed), registeredPswap);
    expect(check(all.get(OTH.id)!, all)).toBeNull();
    // Preserve a self-consistent price of 2 via DAI. The direct XOR pool now beats this route even at the lower tier.
    const weak = { ...throughDai, baseAssetReserves: String(100n * UNIT), targetAssetReserves: String(50n * UNIT) };
    expect(check(withEvidence(actual, { pools: [weak] }) as typeof actual)).toMatchObject({ target: OTH.id, reason: expect.stringMatching(/competing pool/) });
  });

  it('checks a truncated market status against reserves observed by the other boundary targets', () => {
    const prefix = Array.from({ length: 16 }, (_, index) => ({ baseAssetId: `0x${(index + 1).toString(16).padStart(64, '0')}`,
      targetAssetId: PSWAP.id, baseAssetReserves: 0n, targetAssetReserves: UNIT }));
    const entries = (reserve: bigint) => {
      const last = { baseAssetId: OTH.id, targetAssetId: PSWAP.id, baseAssetReserves: reserve, targetAssetReserves: UNIT };
      return [...closesOf([...prefix, last], [...base, OTH])].map(([id, row]) => [id, row.data.closeEvidence as Record<string, unknown>] as const);
    };
    for (const reserve of [0n, UNIT]) {
      const all = entries(reserve);
      const target = all.find(([id]) => id === PSWAP.id)![1];
      expect(target).toMatchObject({ poolObservationCount: 17, poolObservationsTruncated: true,
        marketStatus: reserve ? 'liquidity-gate-or-route-unavailable' : 'no-observed-pool' });
      expect(hourlyBoundaryEvidence(XOR.id, all)).toMatchObject({ uncertain: undefined, missing: undefined });
      const altered = all.map(([id, evidence]) => [id, id === PSWAP.id ? { ...evidence,
        marketStatus: reserve ? 'no-observed-pool' : 'liquidity-gate-or-route-unavailable' } : evidence]);
      expect(hourlyBoundaryEvidence(XOR.id, altered)).toMatchObject({ target: PSWAP.id, reason: expect.stringMatching(/observed incident pools give/) });
      expect(hourlyBoundaryEvidence(XOR.id, all.filter(([id]) => id !== OTH.id)).uncertain).toMatchObject({ assetId: PSWAP.id });
    }
  });

  it('bounds both orientations of a direct-only stable pool in the XOR anchor tie', () => {
    const kusd = HOURLY_HISTORY_ASSETS[4]!;
    const known = new Map([...assets, metadata(kusd)]);
    const check = (stableReserve: bigint) => {
      const sameDepth = [{ baseAssetId: DAI.id, targetAssetId: XOR.id, baseAssetReserves: 700n * UNIT, targetAssetReserves: 200n * UNIT },
        { baseAssetId: kusd.id, targetAssetId: XOR.id, baseAssetReserves: stableReserve, targetAssetReserves: 200n * UNIT }];
      const closes = closesOf(sameDepth, selectHourlyHistoryTargets(known, sameDepth), known);
      const evidence = hourlyBoundaryEvidence(XOR.id, [...closes].map(([id, row]) => [id, row.data.closeEvidence]));
      return boundaryRouteProblem(release, evidence);
    };
    // The writer chose DAI/XOR over KUSD/XOR. Its direct record omits whether the other pool's key was XOR/KUSD.
    expect(check(700n * UNIT)).toEqual({ uncertain: { assetId: XOR.id, input: 'storage orientation of a direct XOR pool in a lexical tie' } });
    expect(check(699n * UNIT)).toBeNull();
  });

  it('requires a newly selected target\'s first close to show what selected it', () => {
    const evidence = closes.get(OTH.id)!.data.closeEvidence as Record<string, unknown>;
    expect(selectedTargetProblem(evidence)).toBeNull();
    expect(selectedTargetProblem({ ...evidence, xorPool: null })).toMatch(/could not have selected/);
    expect(selectedTargetProblem({ ...evidence, xorPool: { ...(evidence.xorPool as object), baseAssetReserves: String(UNIT) } })).toMatch(/could not have selected/);
    expect(selectedTargetProblem({ ...(closes.get(PSWAP.id)!.data.closeEvidence as object) })).toMatch(/could not have selected/);
  });
});

describe('classifier rules', () => {
  type Row = { blockHeight: number; timestamp: number; data: Record<string, any> };
  const session = { name: 'session', exact: true, firstBlock: 100, lastBlock: 150, closingBlock: 150, precedingTimestamp: 594, firstTimestamp: 600, lastTimestamp: 900 };

  it('exempts an unavailable denomination outside the windows only on rows that are their own side\'s last sample and state', async () => {
    // Blocks six seconds apart: the serial samples at 200 and 225 share the DEFAULT bucket [1200, 1500), after the session.
    const ASSET = '0x02', id = `asset-${ASSET}-DEFAULT-1200`;
    const sample = (height: number, supply: string, denominator: string | null, type = 'BLOCK'): Row => ({ blockHeight: height, timestamp: height * 6,
      data: { id: type === 'BLOCK' ? `asset-${ASSET}-BLOCK-${height}` : id, assetId: ASSET, type, timestamp: height * 6, supply, denominator, mint: '0', burn: '0',
        priceUSD: { open: '3', high: '3', low: '3', close: '3' }, volume: { amount: '0', amountUSD: '0' } } });
    const blocks: Record<string, Record<number, Row>> = { private: { 200: sample(200, '3', null), 225: sample(225, '4', null) },
      reference: { 200: sample(200, '3', '1000'), 225: sample(225, '4', '1000') } };
    const narrowed: number[][] = [];
    const ctx = (writers = [0]) => ({ model: new SampleModel([session]), P: 250, knownFrom: 0, blockTimestamp: (height: number) => height * 6, diverged: () => 100,
      sampleInfo: () => ({ private: { first: 200, last: 225, heights: [200, 225] }, reference: { first: 200, last: 225, heights: [200, 225] } }),
      blockSample: (side: string, _collection: string, _entity: string, height: number) => blocks[side]![height], lookup: () => undefined,
      // Both heights are serial samples after the divergence that no catch-up skipped (lib/engine.mjs independentCombos).
      independentCombos: () => [0], sampleWriters: () => writers, narrow: (combos: number[]) => { narrowed.push(combos); } });
    const classify = (height: number, supply: string, context = ctx()) => {
      const rows = { private: sample(height, supply, null, 'DEFAULT'), reference: sample(height, supply, '1000', 'DEFAULT') };
      return classifyChart(context, 'assetSnapshots', id, rows.private, rows.reference, diffPaths(rows.private, rows.reference));
    };
    // The eighth review's probe: rows still stamped 200 although both sides sampled the bucket again at 225, carrying a
    // supply their BLOCK sample never recorded.
    expect(await classify(200, '877')).toMatchObject({ verdict: 'unexplained', reason: 'chart sample difference outside every catch-up window' });
    expect(await classify(200, '3')).toMatchObject({ verdict: 'unexplained' });
    expect(await classify(225, '877')).toMatchObject({ verdict: 'unexplained' });
    expect(narrowed).toEqual([]);
    // Each side's own last sample, with its state: only the denomination that side read differs.
    expect(await classify(225, '4')).toMatchObject({ verdict: 'allowlisted', denominationUnavailable: true, window: 'outside-windows' });
    expect(narrowed).toEqual([[0]]);
    // ...and only where a surviving history has each writer sample that height itself.
    expect(await classify(225, '4', ctx([]))).toMatchObject({ verdict: 'unexplained' });
  });

  it('exempts an unavailable denomination at one sample height only where each writer wrote there', async () => {
    // A reference BLOCK row at the session's non-serial closing block 140: the serial live writer never refreshed there.
    const closing = { ...session, lastBlock: 140, closingBlock: 140 };
    const row = (denominator: string | null): Row => ({ blockHeight: 140, timestamp: 840, data: { id: 'asset-0x02-BLOCK-140', assetId: '0x02', type: 'BLOCK',
      timestamp: 840, supply: '3', denominator, mint: '0', burn: '0', priceUSD: { open: '3', high: '3', low: '3', close: '3' }, volume: { amount: '0', amountUSD: '0' } } });
    const context = (writers: number[]) => ({ model: new SampleModel([closing]), P: 250, knownFrom: 0, blockTimestamp: (height: number) => height * 6,
      // 140 is the session's closing block, so both writers may have sampled it; only sampleWriters decides who wrote there.
      diverged: () => 100, independentCombos: () => [0], sampleWriters: () => writers, narrow: () => undefined });
    const classify = (writers: number[]) => classifyChart(context(writers), 'assetSnapshots', 'asset-0x02-BLOCK-140', row('1000'), row(null),
      diffPaths(row('1000'), row(null)));
    expect(await classify([])).toMatchObject({ verdict: 'unexplained', reason: 'both writers sampled this block, so the rows must be identical' });
    expect(await classify([0])).toMatchObject({ verdict: 'allowlisted', denominationUnavailable: true });
  });

  it('ties a book row\'s extremes to the other writer\'s where their sample heights are equal or nested', async () => {
    // An order rewritten after the bucket's first sample: each row's own extremes are only bounded below.
    const notes: string[] = [];
    let rewrittenAt = 101;
    const ctx = { knownFrom: 0, blockTimestamp: (height: number) => height * 6, blockSample: () => ({ data: { price: { close: '5.5' } } }), lookup: () => undefined,
      bookOrders: () => [[0, '5', 0]], lastOrderRewrite: () => rewrittenAt, note: (name: string) => { notes.push(name); } };
    const chart = { type: 'MONTH', bucket: 0, entity: '0-0xb-0xq' };
    const row = (high: string, low = '5') => ({ data: { price: { open: '5.5', high, low, close: '5.5' } } });
    const samples = (heights: number[]) => ({ first: heights[0], last: heights.at(-1), heights });
    const problem = (privateHigh: string, referenceHigh: string, own: number[], other: number[], low: [string, string] = ['5', '5']) => priceProblem(ctx,
      'orderBookSnapshots', chart, { private: row(privateHigh, low[0]), reference: row(referenceHigh, low[1]) }, { private: samples(own), reference: samples(other) });
    // The eighth review's case: identical samples and orders on both sides, a private-only high.
    expect(await problem('100', '5.5', [0, 25, 50, 75, 100], [0, 25, 50, 75, 100])).toMatch(/both writers sampled this bucket at the same heights, so its open, high and low must be equal/);
    expect(notes).toEqual([]);
    expect(await problem('7', '7', [0, 25, 50, 75, 100], [0, 25, 50, 75, 100])).toBeNull();
    expect(notes).toEqual(['bookExtremesUnverified', 'bookExtremesUnverified', 'bookExtremesMatched']);
    // The private samples are among the reference's: its range lies inside the reference's, never beyond it.
    expect(await problem('100', '5.5', [0, 25, 100], [0, 25, 50, 75, 100])).toMatch(/private writer sampled this bucket only at heights the reference writer sampled too.*100\/5 reaches beyond 5.5\/5/);
    expect(await problem('5.5', '5.5', [0, 25, 100], [0, 25, 50, 75, 100], ['4', '5'])).toMatch(/reaches beyond/);
    expect(await problem('5.5', '100', [0, 25, 100], [0, 25, 50, 75, 100])).toBeNull();
    expect(await problem('100', '5.5', [0, 25, 50, 75, 100], [0, 25, 100])).toBeNull();
    expect(await problem('5.5', '100', [0, 25, 50, 75, 100], [0, 25, 100])).toMatch(/reference writer sampled this bucket only at heights the private writer sampled too/);
    // A hidden version at an exclusive height can still explain its side's larger range.
    expect(await problem('100', '5.5', [0, 25, 80, 100], [0, 25, 50, 75, 100])).toBeNull();
    expect(notes.filter((name) => name === 'bookExtremesContained').length).toBe(2);
    // Once the rewrite predates every exclusive height, both writers inherited the hidden high.
    rewrittenAt = 25;
    expect(await problem('100', '5.5', [0, 25, 80, 100], [0, 25, 50, 75, 100])).toMatch(/book high cannot come from/);
    expect(await problem('5.5', '100', [0, 25, 80, 100], [0, 25, 50, 75, 100])).toMatch(/book high cannot come from/);
    expect(await problem('100', '100', [0, 25, 80, 100], [0, 25, 50, 75, 100])).toBeNull();
    // The first close already selected the operand on this scale. An unknown order tied with it cannot change its spelling.
    expect(await problem('5.50000000000000000001', '5.50000000000000000001', [0, 80], [0, 75])).toMatch(/book high cannot come from/);
  });

  it('keeps the exact book extreme operands selected by ChainIndexer on non-nested timelines', async () => {
    const book = '0-base-quote';
    async function sample(heights: number[]) {
      const repo = new MemoryRepository();
      const writer: any = new ChainIndexer({ ...readConfig(), snapshotRetentionMode: 'all' }, repo);
      const order = { collection: 'orderBookOrders' as const, id: 'old-placement', blockHeight: 20, timestamp: 120,
        data: { orderBookId: book, price: '5.0000000000', amount: '1', status: 'Active', timestamp: 120 } };
      await repo.upsert(order);
      const blocks = new Map();
      let last;
      for (const height of heights) {
        const price = String(BigInt(height < 50 ? 3 : 5) * 10n ** 18n);
        const ask = [{ args: [book, price] }, [1]];
        const limit = [{ args: [book, 1] }, { id: 1, side: 'Sell', price, amount: '1', expiresAt: 999 }];
        const analytics = await writer.buildAnalytics(100 + height, new Map(), new Map(), [], {}, height);
        const rows = await writer.createOrderBookDocuments([[{ args: [book] }, { status: 'Trade' }]], [], [ask], [limit], new Map(), new Map(),
          analytics, height, 100 + height, true);
        await repo.upsertMany(rows);
        blocks.set(height, rows.find((row: Row) => row.data.type === 'BLOCK'));
        last = rows.find((row: Row) => row.data.type === 'DEFAULT');
      }
      return { blocks, last, info: { heights, first: heights[0], last: heights.at(-1) } };
    }
    const privateSide = await sample([10, 25, 100]), referenceSide = await sample([10, 50, 100]);
    // One writer saw the order beat its close at 25. The other first saw it tie its close at 50.
    expect(privateSide.last.data.price.high).toBe('5.0000000000');
    expect(referenceSide.last.data.price.high).toBe('5');
    const ctx = { knownFrom: 0, blockTimestamp: (height: number) => 100 + height,
      blockSample: (side: string, _collection: string, _entity: string, height: number) => (side === 'private' ? privateSide : referenceSide).blocks.get(height),
      bookOrders: () => [[120, '5.0000000000', 20]], lastOrderRewrite: () => -Infinity };
    const check = (row: Row) => priceProblem(ctx, 'orderBookSnapshots', { type: 'DEFAULT', bucket: 0, entity: book },
      { private: row, reference: referenceSide.last }, { private: privateSide.info, reference: referenceSide.info });
    expect(await check(privateSide.last)).toBeNull();
    const wrong = structuredClone(privateSide.last);
    wrong.data.price.high = '5';
    expect(await check(wrong)).toMatch(/private high 5 is not 5.0000000000/);
    // Both writers inherited an older high of 4. It survives in a bucket with just the 3 close, while the other
    // timeline later samples the 5 order. The missing common prefix still cannot explain a private-only 6.
    const inherited = { ...ctx, knownFrom: 50 };
    const early = await sample([10]);
    const row = structuredClone(early.last);
    row.data.price.high = '4';
    const checkInherited = () => priceProblem(inherited, 'orderBookSnapshots', { type: 'DEFAULT', bucket: 0, entity: book },
      { private: row, reference: referenceSide.last }, { private: early.info, reference: referenceSide.info });
    expect(await checkInherited()).toBeNull();
    row.data.price.high = '6';
    expect(await checkInherited()).toMatch(/private high 6 is not 3/);
  });

  it('requires distinct hidden orders for two extreme prices at one sample', async () => {
    const book = '0-base-quote', at = 400;
    const repo = new MemoryRepository();
    const writer: any = new ChainIndexer({ ...readConfig(), snapshotRetentionMode: 'all' }, repo);
    for (const [id, price] of [['1', '100'], ['2', '1']] as const) {
      await repo.upsert({ collection: 'orderBookOrders', id: `${book}-${id}`, blockHeight: at - 1, timestamp: at - 1,
        data: { orderBookId: book, price, amount: '1', timestamp: at - 1, status: 'Active' } });
    }
    const ask = String(5n * 10n ** 18n);
    const analytics = await writer.buildAnalytics(at, new Map(), new Map(), [], {}, at);
    const rows = await writer.createOrderBookDocuments([[{ args: [book] }, { status: 'Trade' }]], [], [[{ args: [book, ask] }, [9]]],
      [[{ args: [book, 9] }, { id: 9, side: 'Sell', price: ask, amount: '1', expiresAt: 999 }]], new Map(), new Map(), analytics, at, at, true);
    const bucket = rows.find((row: Row) => row.data.type === 'DEFAULT');
    expect(bucket.data.price).toEqual({ open: '5', high: '100', low: '1', close: '5' });
    const check = (rewrites: number[], privateRow = bucket, referenceRow = bucket) => {
      const ctx = { knownFrom: 0, blockSample: () => ({ data: { price: { close: '5' } } }), blockTimestamp: () => at,
        bookOrders: () => rewrites.map((height) => [height, '0', height]), lastOrderRewrite: () => Math.max(...rewrites), orderRewrites: () => rewrites };
      const sample = { first: at, last: at, heights: [at] };
      return priceProblem(ctx, 'orderBookSnapshots', { type: 'DEFAULT', bucket: 300, entity: book },
        { private: privateRow, reference: referenceRow }, { private: sample, reference: sample });
    };
    expect(await check([401, 401])).toBeNull();
    expect(await check([401])).toMatch(/high and low cannot be produced together/);
    expect(await check([401, 399])).toMatch(/high and low cannot be produced together|does not cover/);
    const one = structuredClone(bucket);
    one.data.price.low = '5';
    expect(await check([401], one, one)).toBeNull();
  });

  it('folds one inherited asset or pool range through two different sample timelines', async () => {
    const marks = new Map([[401, '10'], [402, '5']]);
    const ctx = { knownFrom: 390, blockSample: (_side: string, _collection: string, _entity: string, height: number) =>
      ({ data: { priceUSD: { close: marks.get(height) } } }) };
    const row = (high: string, low: string) => ({ data: { priceUSD: { open: '5', high, low, close: '5' } } });
    const info = { private: { first: 402, heights: [402] }, reference: { first: 401, heights: [401, 402] } };
    for (const collection of ['assetSnapshots', 'poolSnapshots']) {
      const check = (own: ReturnType<typeof row>, other: ReturnType<typeof row>) => priceProblem(ctx, collection,
        { type: 'DEFAULT', bucket: 300, entity: 'test' }, { private: own, reference: other }, info);
      expect(await check(row('8', '5'), row('10', '5'))).toBeNull();
      expect(await check(row('1', '8'), row('1', '8'))).toMatch(/excludes its open or its observed/);
      expect(await check(row('11', '5'), row('10', '5'))).toMatch(/one common inherited range/);
    }
  });

  it('expects the day change a second refresh at P computed where a restart resampled P, and only there', () => {
    // P is the first sample after midnight: a book at 5 against yesterday's open of 2. The first refresh computed 150 and
    // created today's DAY row; a restart that resampled P read that row and computed 0.
    const P = 500, DAY = 86_400, timestamp = 3 * DAY + 60, BOOK = '0-0xb-0xq';
    const day = (start: number, open: string, blockHeight: number, at: number): Row & { id: string } => ({ id: `orderBook-${BOOK}-DAY-${start}`, blockHeight,
      timestamp: at, data: { id: `orderBook-${BOOK}-DAY-${start}`, type: 'DAY', timestamp: at, price: { open, high: open, low: open, close: open } } });
    const rows = [day(2 * DAY, '2', 400, 3 * DAY - 600), day(3 * DAY, '5', P, timestamp)];
    const core = (priceChangeDay: string) => ({ collection: 'orderBooks', id: BOOK, blockHeight: P, timestamp, data: { id: BOOK, price: '5', priceExact: null, priceChangeDay } });
    const narrowed: number[][] = [];
    // Combination 0 has an empty restart at P after a sampling refresh there; combination 1 has none.
    const ctx = (live: number[]) => ({ P, model: { windowsMeetingTime: () => [], closing: (height: number) => (height === P ? { name: 'rollback' } : null) },
      lookup: (_side: string, _collection: string, id: string) => rows.find((row) => row.id === id), earlierSampleToday: () => null,
      priceCandidates: () => [{ price: '5', source: 'the book price at P' }], liveCombos: () => new Set(live), resampledAtP: (combo: number) => combo === 0,
      narrow: (combos: number[]) => { narrowed.push(combos); } });
    const classify = (privateChange: string, referenceChange: string, live: number[]) => classifyDerived(ctx(live), 'orderBooks', BOOK, core(privateChange),
      core(referenceChange), diffPaths(core(privateChange), core(referenceChange)));
    expect(classify('0', '150', [0, 1])).toMatchObject({ verdict: 'allowlisted', rule: 'dailyOpen', window: 'rollback' });
    expect(narrowed).toEqual([[0]]);
    // Without such a restart the private refresh at P ran once, and computed 150.
    expect(classify('0', '150', [1])).toMatchObject({ verdict: 'unexplained', reason: expect.stringMatching(/a second refresh at P \(an empty restart there\) computed, but no surviving restart history has one/) });
    // ...and with one under every surviving history, it cannot have kept the first refresh's 150.
    expect(verifySharedDerived(ctx([0]), 'orderBooks', BOOK, core('150'))).toMatch(/a single refresh at P computed, but under every surviving restart history a restart resampled P/);
    narrowed.length = 0;
    expect(verifySharedDerived(ctx([0, 1]), 'orderBooks', BOOK, core('150'))).toBeNull();
    expect(narrowed).toEqual([[1]]);
    // The reference never resamples: its 0 is not what its one refresh computed.
    expect(classify('150', '0', [0, 1])).toMatchObject({ verdict: 'unexplained' });
  });
});

describe('command line', () => {
  const base = ['--release', '/r', '--addon', '/a.node', '--private', '/p', '--reference', '/q', '--session-start', '10', '--session-end', '20', '--out', '/o.json'];
  it('accepts the documented arguments and an optional startup window', () => {
    expect(parseArguments(base)).toMatchObject({ session: { start: 10, end: 20 }, windows: [], out: '/o.json' });
    expect(parseArguments([...base, '--startup-start', '3', '--startup-end', '5', '--rollback-start', '30', '--rollback-end', '40']).windows)
      .toEqual([{ name: 'startup', start: 3, end: 5 }, { name: 'rollback', start: 30, end: 40 }]);
  });
  it('takes the live writer\'s pinned-evidence entries by their environment names', () => {
    expect(parseArguments([...base, '--evidence-env', 'STATS_ACCOUNT_CREATION_FILE=/srv/a.json', '--evidence-env',
      'STATS_ACCOUNT_CREATION_SHA256=ab']).evidence).toEqual({ STATS_ACCOUNT_CREATION_FILE: '/srv/a.json', STATS_ACCOUNT_CREATION_SHA256: 'ab' });
    expect(() => parseArguments([...base, '--evidence-env', 'PATH=/bin'])).toThrow(/NAME=VALUE/);
    expect(() => parseArguments([...base, '--evidence-env', 'STATS_ACCOUNT_CREATION_FILE=/a', '--evidence-env', 'STATS_ACCOUNT_CREATION_FILE=/b']))
      .toThrow(/given twice/);
  });
  it.each([
    [base.slice(0, -2), /Missing --out/],
    [[...base, '--startup-start', '3'], /go together/],
    [base.map((item) => (item === '/p' ? 'relative' : item)), /absolute/],
    [base.map((item) => (item === '10' ? '0' : item)), /block height/],
    [base.map((item) => (item === '20' ? '9' : item)), /must not exceed/],
    [[...base, '--out', '/x'], /given twice/],
    [[...base, '--bogus', '1'], /Unknown argument/],
    [base.map((item) => (item === '/q' ? '/p' : item)), /must differ/],
  ])('refuses %j', (argv, message) => {
    expect(() => parseArguments(argv)).toThrow(message);
  });
});

describe('MANIFEST identity', () => {
  it('reads the header clone.py pins and refuses a damaged manifest', () => {
    const directory = scratch('manifest');
    try {
      createDatabase(join(directory, 'db'));
      const manifest = readManifest(join(directory, 'db'));
      expect(manifest.databaseId).toMatch(/^[0-9a-f]{32}$/);
      expect(manifest.manifestSequence).toMatch(/^\d+$/);
      expect(Array.isArray(manifest.runs)).toBe(true);
      expect(manifest.sha256).toMatch(/^[0-9a-f]{64}$/);
      const path = join(directory, 'db', 'MANIFEST');
      const bytes = readFileSync(path);
      bytes[30] ^= 1;
      writeFileSync(path, bytes);
      expect(() => readManifest(join(directory, 'db'))).toThrow(/checksum/);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }, HEAVY_TIMEOUT_MS);
});

describe('native reads', () => {
  const packed = (rows: Array<[string, string]>) => Buffer.concat(rows.flatMap(([key, value]) => {
    const keyLength = Buffer.alloc(4), valueLength = Buffer.alloc(4);
    keyLength.writeUInt32BE(Buffer.byteLength(key));
    valueLength.writeUInt32BE(Buffer.byteLength(value));
    return [keyLength, Buffer.from(key), valueLength, Buffer.from(value)];
  }));
  const thrown = (run: () => unknown): { code?: string; message: string } => {
    try { run(); } catch (error) { return error as { code?: string; message: string }; }
    throw new Error('did not throw');
  };
  it('reports a failed point read or page with the read code, and unordered keys with theirs', () => {
    const failing = new KasumiReader({ get: () => { throw new Error('block checksum mismatch'); },
      rangePacked: () => { throw new Error('short read'); }, close: () => undefined }, 'reference', {});
    expect(thrown(() => failing.get(Buffer.from('k')))).toMatchObject({ code: 'read', message: 'reference: block checksum mismatch' });
    expect(thrown(() => [...failing.scan()])).toMatchObject({ code: 'read', message: 'reference: short read' });
    // A page cut inside a row is a failed read as well.
    const cut = new KasumiReader({ rangePacked: () => packed([['a', '1']]).subarray(0, 7), close: () => undefined }, 'private', {});
    expect(thrown(() => [...cut.scan()])).toMatchObject({ code: 'read', message: 'private: Truncated packed key' });
    const unordered = new KasumiReader({ rangePacked: () => packed([['b', '1'], ['a', '2']]), close: () => undefined }, 'private', {});
    expect(thrown(() => [...unordered.scan()])).toMatchObject({ code: 'key-order', message: 'private: keys are not strictly ascending' });
  });
  it('retries a page above the binding\'s size limit with fewer rows instead of failing', () => {
    const limits: number[] = [];
    const reader = new KasumiReader({ rangePacked: ({ limit }: { limit: number }) => {
      limits.push(limit);
      if (limit > 1_024) throw new Error('range page exceeds 64 MiB');
      return packed([['a', '1']]);
    }, close: () => undefined }, 'private', {});
    expect([...reader.scan()].map((row) => row.key.toString())).toEqual(['a']);
    expect(limits).toEqual([4_096, 2_048, 1_024]);
  });
});

describe('release binding', () => {
  it('loads the reviewed release and records what it imported', async () => {
    const release = await loadRelease(RELEASE);
    expect(release.record.allowlistBasis).toBe(ALLOWLIST_BASIS.commit);
    expect(release.record.importedFiles.map((file: { path: string }) => file.path)).toEqual(expect.arrayContaining([
      'dist/src/repository/rocksdb.js', 'dist/src/repository/rocksdb-document.js', 'dist/src/stats-recovery.js',
      // The writer's own closure is pinned too (never loaded): the helpers the allowlist cites.
      'dist/src/worker/chain.js', 'dist/src/worker/denomination.js']));
    expect(release.record.importedFiles.every((file: { path: string; sha256: string }) => ALLOWLIST_BASIS.files[file.path] === file.sha256)).toBe(true);
    expect(release.record.packages.map((item: { name: string; version: string }) => `${item.name}@${item.version}`))
      .toEqual(expect.arrayContaining(['msgpackr@2.0.4', 'ordered-binary@1.6.1', expect.stringMatching(/^msgpackr-extract@/)]));
  }, HEAVY_TIMEOUT_MS);

  it('refuses a release in which an importing module would resolve another copy of a pinned package', async () => {
    // Node resolves a bare import from the importing file's directory upwards: a package nested beside the compiled
    // modules shadows the reviewed one under the release root.
    const directory = scratch('shadowed-release');
    try {
      cpSync(join(RELEASE, 'dist'), join(directory, 'dist'), { recursive: true });
      symlinkSync(join(RELEASE, 'node_modules'), join(directory, 'node_modules'));
      const shadow = join(directory, 'dist', 'src', 'repository', 'node_modules', 'msgpackr');
      mkdirSync(shadow, { recursive: true });
      writeFileSync(join(shadow, 'package.json'), JSON.stringify({ name: 'msgpackr', version: '2.0.4', type: 'module', main: 'index.js' }));
      writeFileSync(join(shadow, 'index.js'), 'export const unpack = () => 1;\nexport class Encoder {}\n');
      const failure = await loadRelease(directory).then(() => null, (error: Error & { details?: Array<{ path: string }> }) => error);
      expect(failure?.message).toMatch(/differs from the reviewed allowlist basis/);
      expect(failure!.details!.map((item) => item.path)).toEqual(['dist/src/repository/kasumi-storage.js -> msgpackr']);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }, HEAVY_TIMEOUT_MS);

  it('binds the public Burn seed to a later cursor and to its end block\'s hash and time', async () => {
    const release = await loadRelease(RELEASE);
    const pin = 'a'.repeat(64);
    const seedActivity = { startBlock: 100, throughBlock: 200, throughTimestamp: 2_000, burnCount: 1, burnedXor: '1', tonswapCount: 0, tonswapXor: '0' };
    const seed = { sha256: pin, admissionDigest: ADMISSION_DIGEST, activity: seedActivity, throughHash: hashFor(200), startParentHash: hashFor(99) };
    const cursorAt = (height: number) => {
      const activity = { ...seedActivity, throughBlock: height, throughTimestamp: height * 10 };
      return { collection: 'updatesStreams', id: STATS_CURSOR_ID, blockHeight: height, timestamp: null, data: { id: STATS_CURSOR_ID, block: height,
        hash: hashFor(height), blockTimestamp: height * 10, entitlementsReady: false, admissionDigest: ADMISSION_DIGEST, publicBurnPrefixSha256: pin,
        publicBurnActivity: activity, publicBurnActivitySha256: statsEvidenceDigest({ schema: 'public-burn-activity-v1', hash: hashFor(height),
          admission: ADMISSION_DIGEST, prefix: pin, activity }) } };
    };
    // The writer adopts the seed from the cursor at its end (public-burn-activity.ts:180): its height, hash and time.
    const problems = (height: number, endTimestamp: number) => bindingProblems({ release, evidence: { publicBurnPrefix: seed }, admission: null,
      cursorDocument: cursorAt(height), marker: null, P: height, hash: hashFor(height), timestamp: height * 10,
      canonicalHashAt: (at: number) => ({ hash: hashFor(at), timestamp: at === 200 ? endTimestamp : at * 10 }) });
    expect(problems(300, 2_000)).toEqual([]);
    expect(problems(200, 2_000)).toContain('a cursor carries the pinned public Burn seed at or before its end');
    expect(problems(300, 2_001)).toContain('the pinned public Burn seed does not end on the canonical chain');
    // Without the end block's hash and time (no marked row, child or anchor) the handover cannot be certified.
    expect(bindingProblems({ release, evidence: { publicBurnPrefix: seed }, admission: null, cursorDocument: cursorAt(300), marker: null, P: 300,
      hash: hashFor(300), timestamp: 3_000, canonicalHashAt: () => ({ hash: undefined, timestamp: undefined }) }))
      .toContain('the canonical hash and time of the pinned public Burn seed\'s end block cannot be established');
    // An unavailable time does not mask a retained hash that contradicts the seed.
    expect(bindingProblems({ release, evidence: { publicBurnPrefix: seed }, admission: null, cursorDocument: cursorAt(300), marker: null, P: 300,
      hash: hashFor(300), timestamp: 3_000, canonicalHashAt: () => ({ hash: hashFor(201), timestamp: undefined }) }))
      .toEqual(expect.arrayContaining(["the canonical hash and time of the pinned public Burn seed's end block cannot be established",
        'the pinned public Burn seed does not end on the canonical chain']));
    // One added receipt burns at most a u128 balance.
    const grown = (burnedXor: string) => {
      const cursor = cursorAt(300);
      const activity = { ...(cursor.data.publicBurnActivity as Record<string, unknown>), burnCount: 2, burnedXor };
      cursor.data = { ...cursor.data, publicBurnActivity: activity, publicBurnActivitySha256: statsEvidenceDigest({ schema: 'public-burn-activity-v1',
        hash: hashFor(300), admission: ADMISSION_DIGEST, prefix: pin, activity }) };
      return bindingProblems({ release, evidence: { publicBurnPrefix: seed }, admission: null, cursorDocument: cursor, marker: null, P: 300,
        hash: hashFor(300), timestamp: 3_000, canonicalHashAt: (at: number) => ({ hash: hashFor(at), timestamp: at === 200 ? 2_000 : at * 10 }) });
    };
    const atoms = (value: bigint) => `${value / 10n ** 18n}.${(value % 10n ** 18n).toString().padStart(18, '0')}`.replace(/\.?0+$/, '');
    expect(grown(atoms(10n ** 18n + (1n << 128n) - 1n))).not.toContain('a public Burn amount grew by more than its added receipts can burn');
    expect(grown(atoms(10n ** 18n + (1n << 128n)))).toContain('a public Burn amount grew by more than its added receipts can burn');
    // A cursor that carries no seed pin (an unseeded interval after an interruption) is not bound to the seed.
    const unseeded = cursorAt(300);
    const { publicBurnPrefixSha256: _pin, ...withoutPin } = unseeded.data as Record<string, unknown>;
    const fresh = { ...(withoutPin.publicBurnActivity as Record<string, unknown>), startBlock: 250 };
    unseeded.data = { ...withoutPin, publicBurnActivity: fresh, publicBurnActivitySha256: statsEvidenceDigest({ schema: 'public-burn-activity-v1',
      hash: hashFor(300), admission: ADMISSION_DIGEST, prefix: null, activity: fresh }) } as typeof unseeded.data;
    expect(bindingProblems({ release, evidence: { publicBurnPrefix: seed }, admission: null, cursorDocument: unseeded, marker: null, P: 300,
      hash: hashFor(300), timestamp: 3_000, canonicalHashAt: () => ({ hash: undefined, timestamp: undefined }) })).toEqual([]);
    // ...but it starts after the admitted checkpoint, whose cursor holds no interval.
    expect(bindingProblems({ release, evidence: {}, admission: { prefix: { block: 250 } }, cursorDocument: unseeded, marker: null, P: 300,
      hash: hashFor(300), timestamp: 3_000, canonicalHashAt: () => ({ hash: undefined, timestamp: undefined }) }))
      .toContain('an unseeded public Burn interval starts at or before the admitted checkpoint');
  }, HEAVY_TIMEOUT_MS);

  it('refuses a release whose writer helper differs, although the tool never loads it', async () => {
    const directory = scratch('helper-release');
    try {
      cpSync(join(RELEASE, 'dist'), join(directory, 'dist'), { recursive: true });
      symlinkSync(join(RELEASE, 'node_modules'), join(directory, 'node_modules'));
      const helper = join(directory, 'dist', 'src', 'worker', 'denomination.js');
      writeFileSync(helper, `${readFileSync(helper, 'utf8')}\n// changed\n`);
      const failure = await loadRelease(directory).then(() => null, (error: Error & { details?: Array<{ path: string }> }) => error);
      expect(failure!.details!.map((item) => item.path)).toEqual(['dist/src/worker/denomination.js', 'dist/src/worker/denomination.js']);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }, HEAVY_TIMEOUT_MS);

  it('refuses a release whose root copy of a decoder the comparator imports differs, even when every importer resolves the reviewed one', async () => {
    const directory = scratch('root-shadow-release');
    try {
      cpSync(join(RELEASE, 'dist'), join(directory, 'dist'), { recursive: true });
      // The release's packages, except a different msgpackr under the root, and the reviewed one beside every importer.
      mkdirSync(join(directory, 'node_modules'));
      for (const entry of readdirSync(join(RELEASE, 'node_modules'))) {
        if (entry !== 'msgpackr') symlinkSync(join(RELEASE, 'node_modules', entry), join(directory, 'node_modules', entry));
      }
      const shadow = join(directory, 'node_modules', 'msgpackr');
      mkdirSync(shadow);
      writeFileSync(join(shadow, 'package.json'), JSON.stringify({ name: 'msgpackr', version: '2.0.4', type: 'module', main: 'index.js' }));
      writeFileSync(join(shadow, 'index.js'), 'export const unpack = () => 1;\nexport class Encoder {}\n');
      for (const folder of new Set(readdirSync(join(directory, 'dist'), { recursive: true, withFileTypes: true })
        .filter((item) => item.isFile() && item.name.endsWith('.js') && /from\s*['"]msgpackr['"]/.test(readFileSync(join(item.parentPath, item.name), 'utf8')))
        .map((item) => item.parentPath))) {
        mkdirSync(join(folder, 'node_modules'), { recursive: true });
        symlinkSync(realpathSync(join(RELEASE, 'node_modules', 'msgpackr')), join(folder, 'node_modules', 'msgpackr'));
      }
      const failure = await loadRelease(directory).then(() => null, (error: Error & { details?: Array<{ path: string }> }) => error);
      expect(failure?.message).toMatch(/differs from the reviewed allowlist basis/);
      expect(failure!.details!.map((item) => item.path)).toContain('(comparator) -> msgpackr');
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }, HEAVY_TIMEOUT_MS);

  it('pins the source facts the allowlist relies on', () => {
    const chain = readFileSync(join(repository, 'src/worker/chain.ts'), 'utf8').split('\n');
    const line = (number: number) => chain[number - 1]!;
    expect(line(706)).toContain('const SNAPSHOT_WINDOW_SECONDS');
    expect(chain.slice(706, 711).join('\n')).toMatch(/DEFAULT: 5 \* 60,\s+HOUR: 3_600,\s+DAY: 86_400,\s+MONTH: 30 \* 86_400,\s+BLOCK: 0/);
    expect(line(2363)).toContain('`${prefix}-${id}-${type}-${snapshotBucket(type, timestamp, blockHeight)}`');
    expect(line(2770)).toContain("snapshotRetentionMode: 'all'");
    expect(line(3906)).toContain('timestamp: Math.floor(Date.now() / 1000)');
    expect(line(6272)).toContain('blockHeight % this.config.snapshotIntervalBlocks === 0');
    expect([5046, 5077, 5448].map(line)).toEqual(Array(3).fill('            refreshDerivedState: false,').map((text, index) => (index === 0 ? text.slice(2) : text)));
    expect(line(5179)).toContain('window.pendingDocument = this.advanceNetworkBackfillWindow(window, block)');
    expect(line(10276)).toContain("? 'BLOCK'");
    expect(line(10278)).toContain("? 'DAY'");
    expect(line(11118)).toContain("this.config.snapshotRetentionMode === 'rolling' ? AGGREGATE_SNAPSHOT_TYPES : ALL_CHART_SNAPSHOT_TYPES");
    expect(line(11148)).toContain('analytics.assetDayOpenPrice');
    expect(line(11149)).toContain('analytics.assetWeekOpenPrice');
    expect(line(11960)).toContain('analytics.orderBookDayOpenPrice');
    // The writer arithmetic the daily-open rule reproduces.
    const source = chain.join('\n');
    for (const snippet of [
      "const scaledToString = (value: bigint, precision = 10): string => decimalToString(value, 18, precision);",
      "const fractionText = fraction.toString().padStart(decimals, '0').slice(0, precision).replace(/0+$/, '');",
      "const scaled = BigInt(integer || '0') * SCALE + BigInt(fraction.padEnd(18, '0').slice(0, 18) || '0');",
      "const scaledDiv = (left: bigint, right: bigint): bigint => (right === 0n ? 0n : (left * SCALE) / right);",
      "  return scaledToString(scaledDiv(close - open, open) * 100n, 18);",
      "      const priceUSD = scaledToString(prices.get(asset.id) ?? 0n, 8);",
      "      if (eventTimestamp >= timestamp - SNAPSHOT_WINDOW_SECONDS[type]) active.push(type);",
      "      const cutoff = block.timestamp - SNAPSHOT_WINDOW_SECONDS[window.type];",
      // The pool token price, the network stocks of a full row, and what an order event stores.
      "pool.poolTokenSupply === 0n ? '0' : scaledToString(scaledDiv(decimalStringToScaled(pool.liquidityUSD), pool.poolTokenSupply), 8);",
      "    if (liquidity > 0n) activePools += 1;",
      "  return { poolLiquidityUSD: scaledToString(total, 8), activePools };",
      "const liquidityStats = createNetworkLiquidityStats(poolLiquidityUSD, orderBookLiquidityUSD, activePools, activeOrderBooks, assets.size);",
      "const status = method === 'LimitOrderPlaced' || method === 'LimitOrderUpdated' ? 'Active' : method === 'LimitOrderFilled' ? 'Filled' : 'Canceled';",
      "      const price = codecToBigInt(data.price ?? data.arg4 ?? 0);",
      "      CDPClosed: 'Closed',",
      // What one refresh publishes from its registered assets and its pools' reserves (corePublication).
      "  return price === undefined ? null : scaledToString(price, 18);",
      "  return decimalToString(base + target, 18 + precision, 18 + precision);",
      "        liquidityUSD: scaledToString(liquidity, 8),",
      "        priceUSD: scaledToString(prices.get(pool.targetAssetId) ?? 0n, 8),",
      "    return deriveAssetPrices(assets, pools);",
      "          priceUSD: priceUSDExact ?? priceUSD,",
      // The boundary transaction: its closes and, when the targets changed, the catalogue stamped at that block.
      "      pools, priceRoutes, previous, xorPoolsComplete: true, targets,",
      "    if (!catalogue.stored || !isDeepStrictEqual(catalogue.stored.data.targets, targets)) {",
      "        blockHeight: Math.max(height, catalogue.stored?.blockHeight ?? 0), timestamp,",
      // An owed snapshot refresh passes to the next committed block (a displaced sample), and a restart resamples its tip.
      "      this.setStatsCoreRefreshOwed({ block: blockHeight, includeSnapshots: (this.statsCoreRefreshOwed?.includeSnapshots ?? false) ||",
      "      const includeSnapshots = this.statsCoreRefreshOwed?.includeSnapshots ?? blockHeight % this.config.snapshotIntervalBlocks === 0;",
      "    const maintenanceBlock = Math.max(finalizedBlock, latestIndexedBlock);",
    ]) expect(source.includes(snippet.trim()), snippet).toBe(true);
    expect([1022, 1035, 6244, 6272, 6382, 9864].map((number) => line(number).trim())).toEqual([
      'return price === undefined ? null : scaledToString(price, 18);', 'return decimalToString(base + target, 18 + precision, 18 + precision);',
      'this.setStatsCoreRefreshOwed({ block: blockHeight, includeSnapshots: (this.statsCoreRefreshOwed?.includeSnapshots ?? false) ||',
      'const includeSnapshots = this.statsCoreRefreshOwed?.includeSnapshots ?? blockHeight % this.config.snapshotIntervalBlocks === 0;',
      'if (!catalogue.stored || !isDeepStrictEqual(catalogue.stored.data.targets, targets)) {', 'return deriveAssetPrices(assets, pools);']);
    // The hourly selection, the direct XOR pool and the pools a close lists (hourly-history.ts).
    const hourly = readFileSync(join(repository, 'src/worker/hourly-history.ts'), 'utf8').split('\n');
    expect([155, 178, 328, 351].map((number) => hourly[number - 1]!.trim())).toEqual([
      'if (!metadata || xorReserve <= SCALE || targetReserve === 0n) continue;', 'if (assetId === xorId) return null;',
      "const evidencePools = availability === 'priced' ? input.priceRoutes?.get(required.id) ?? observedPools : observedPools;",
      '...(xorPool === undefined ? {} : { xorPool }),']);
    // The public Burn writer adopts its seed from the cursor at the seed's end: its height, hash and time.
    expect(readFileSync(join(repository, 'src/public-burn-activity.ts'), 'utf8')).toContain('if (previous.blockHeight !== prefix.activity.throughBlock || ' +
      'previous.data.hash !== prefix.throughHash ||\n        previous.data.admissionDigest !== prefix.admissionDigest || previous.data.blockTimestamp !== prefix.activity.throughTimestamp) return;');
    // The counted compact indexes: every COMPACT_INDEX_MANIFEST entry with equality fields, with their arity.
    const rocks = readFileSync(join(repository, 'src/repository/rocksdb.ts'), 'utf8');
    const manifest = rocks.slice(rocks.indexOf('const COMPACT_INDEX_MANIFEST'), rocks.indexOf('const COMPACT_ID_EQUALITY_INDEX_MANIFEST'));
    const counted: Record<string, Record<string, number>> = {};
    let current = '';
    for (const line of manifest.split('\n')) {
      const collection = /^  (\w+): \[/.exec(line);
      if (collection) current = collection[1]!;
      for (const match of line.matchAll(/code: '([^']+)', equalityFields: \[([^\]]*)\]/g)) {
        const arity = match[2]!.split(',').filter((field) => field.trim()).length;
        if (arity) (counted[current] ??= {})[match[1]!] = arity;
      }
    }
    expect(counted).toEqual(COUNTED_INDEXES);
    const stats = readFileSync(join(repository, 'src/stats-recovery.ts'), 'utf8');
    expect(stats).toContain('generation: randomUUID(), ready: false');
    // The Stats writer's complete write scope: these collections and streams only (xorBurns and accountMeta never).
    expect(stats).toMatch(/const WRITE_COLLECTIONS = new Set<IndexerCollection>\(\[\s+'accounts', 'accountPositions', 'accountTrades', 'accountTransactions', 'accountLiquiditySnapshots',\s+'assets', 'assetSnapshots', 'historyCalls', 'historyElements', 'markets', 'marketSnapshots',\s+'networkSnapshots', 'orderBooks', 'orderBookOrders', 'orderBookSnapshots', 'poolXYKs', 'poolSnapshots',\s+'stakingStakers', 'stakingValidators', 'vaults', 'vaultEvents',\s+\]\);/);
    expect(stats).toContain("const WRITE_STREAMS = new Set(['workerStatus-v1', 'chainState', STATS_CURSOR_ID, STATS_RECONCILIATION_ID,\n  'hourlyHistoryTargets-v1', 'price', 'apy', 'assetRegistration', 'stakingValidators']);");
  });
});
