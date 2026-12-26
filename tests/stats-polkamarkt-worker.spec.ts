import { describe, expect, it, vi } from 'vitest';
import { readConfig } from '../src/config.js';
import { MemoryRepository } from '../src/repository/memory.js';
import { statsReconciliationPending, verifyStatsCoreReconciliation, type StatsPolkamarktRows } from '../src/stats-recovery.js';
import { ChainIndexer } from '../src/worker/chain.js';
import { admission, BASE, eventRecord, hashFor, seededRepository, timeFor } from './chain-stats-backlog-fixture.js';

const entry = (value: unknown, ...args: unknown[]) => [{ args }, { toJSON: () => value }] as const;
const map = (...rows: ReturnType<typeof entry>[]) => ({ entriesPaged: vi.fn(async () => rows) });
const fixture = async () => {
  const repo = new MemoryRepository();
  const worker = new ChainIndexer(readConfig(), repo);
  const assets = new Map([['kusd', { decimals: 0 }]]);
  const market = { creator: 'alice', collateralAsset: { code: 'kusd' }, mechanism: 'DynamicPariMutuel',
    conditionId: 3, status: 'Resolved', closeBlock: 89 };
  const pallet = {
    nextMarketId: async () => ({ toJSON: () => 1 }),
    markets: map(entry(market, 0)),
    conditions: map(entry({ question: '0x5175657374696f6e', oracle: '0x536f7261', resolutionSource: 'Official' }, 3)),
    conditionDetails: map(entry({ category: 'Crypto', tags: 'BTC' }, 3)),
    marketPositionTotals: map(entry({ totalYesShares: '0x32', totalNoShares: 10, totalNetCollateralPaid: '28' }, 0)),
    marketResolution: map(entry('Yes', 0)),
    marketResolutionEvidence: map(entry({ uri: '0x456e64', hash: null, atBlock: 95 }, 0)),
    marketCancellationEvidence: map(),
    marketVolume: map(entry('50', 0)),
    marketDpmCollateral: map(entry('28', 0)),
    marketCreatorFees: map(entry('1', 0)),
    marketPositions: map(
      entry({ yesShares: 30, noShares: 10, netCollateralPaid: 20 }, 0, 'alice'),
      entry({ yesShares: 20, noShares: 0, netCollateralPaid: 8 }, 0, 'bob')),
    dpmCostBasisByAccount: map(entry({ yes: 15, no: 5 }, 0, 'alice'), entry({ yes: 8, no: 0 }, 0, 'bob')),
    dpmCostBasisTotals: map(entry({ yes: 23, no: 5 }, 0)),
  };
  await repo.upsertMany([
    { collection: 'markets', id: 'old', blockHeight: 90, timestamp: 900, data: { id: 'old' } },
    { collection: 'accountPositions', id: 'old', blockHeight: 90, timestamp: 900, data: { id: 'old' } },
  ]);
  const refresh = (query: unknown, snapshots = false): Promise<StatsPolkamarktRows | null> =>
    (worker as any).refreshStatsPolkamarkt(query, assets, 100, 1000, snapshots);
  return { repo, market, pallet, refresh };
};

describe('finalized Stats Polkamarkt refresh', () => {
  it('decodes market zero, reconciles position and cost totals, and schedules snapshots separately', async () => {
    const { repo, refresh, pallet } = await fixture();
    const rows = await refresh(pallet);
    expect(rows?.markets).toMatchObject([{ id: '0', blockHeight: 100, data: {
      marketId: 0, title: 'Question', category: 'Crypto', tags: 'BTC', oracle: 'Sora', creatorFees: '1',
      resolutionOutcome: 'Yes', resolutionEvidenceUri: 'End', resolutionEvidenceBlock: 95, volumeUSD: '50', liquidityUSD: '28',
    } }]);
    expect(rows?.accountPositions).toMatchObject([
      { id: '0-alice', data: { costBasisUsd: '20', yesShares: '30', noShares: '10' } },
      { id: '0-bob', data: { costBasisUsd: '8', yesShares: '20' } },
    ]);
    expect(await repo.get('markets', 'old')).toBeNull();
    expect(await repo.get('accountPositions', 'old')).toBeNull();
    expect(await repo.list('marketSnapshots')).toHaveLength(0);
    expect(await refresh(pallet, true)).toEqual(rows);
    expect((await repo.list('marketSnapshots')).length).toBeGreaterThan(0);
  });

  it('requires a complete inventory before replacing any rows', async () => {
    const { repo, market, pallet, refresh } = await fixture();
    for (const query of [
      undefined, {}, { ...pallet, nextMarketId: undefined }, { ...pallet, nextMarketId: async () => 2 },
      { ...pallet, markets: map(entry(market, 1)) },
      { ...pallet, markets: map(entry(market, 0), entry(market, 0)), nextMarketId: async () => 2 },
      { ...pallet, conditions: map() }, { ...pallet, marketResolution: map() },
      { ...pallet, marketVolume: map(entry('bad', 0)) }, { ...pallet, marketCreatorFees: undefined },
      { ...pallet, marketPositionTotals: { entriesPaged: async () => { throw new Error('RPC unavailable'); } } },
    ]) expect(await refresh(query, true)).toBeNull();
    expect((await repo.list('markets')).map(row => row.id)).toEqual(['old']);
    expect((await repo.list('accountPositions')).map(row => row.id)).toEqual(['old']);
    expect(await repo.list('marketSnapshots')).toHaveLength(0);
  });

  it('keeps markets independently available on missing or incomplete position storage', async () => {
    const { repo, pallet, refresh } = await fixture();
    for (const query of [
      { ...pallet, dpmCostBasisByAccount: undefined }, { ...pallet, marketPositions: map() },
      { ...pallet, dpmCostBasisByAccount: map() }, { ...pallet, dpmCostBasisTotals: map() },
      // Both maps missing the same basis, or totals still matching despite amounts moving between holders.
      { ...pallet, dpmCostBasisByAccount: map(), dpmCostBasisTotals: map() },
      { ...pallet, dpmCostBasisByAccount: map(entry({ yes: 14, no: 5 }, 0, 'alice'), entry({ yes: 9, no: 0 }, 0, 'bob')) },
      { ...pallet, marketPositions: { entriesPaged: async () => { throw new Error('RPC unavailable'); } } },
    ]) {
      const result = await refresh(query);
      expect(result?.markets).toHaveLength(1);
      expect(result?.accountPositions).toBeUndefined();
    }
    expect((await repo.list('accountPositions')).map(row => row.id)).toEqual(['old']);
  });

  it('does not require DPM basis for migrated markets', async () => {
    const { market, refresh, pallet } = await fixture();
    const rows = await refresh({ ...pallet, markets: map(entry({ ...market, mechanism: 'MigratedLegacy' }, 0)),
      dpmCostBasisByAccount: map(), dpmCostBasisTotals: map() });
    expect(rows?.accountPositions).toHaveLength(2);
  });

  it('allows absent basis at zero paid and retires claimed positions on the next complete inventory', async () => {
    const { repo, refresh, pallet } = await fixture();
    await refresh(pallet);
    const remaining = await refresh({ ...pallet,
      marketPositions: map(entry({ yesShares: 20, noShares: 0, netCollateralPaid: 0 }, 0, 'bob')),
      marketPositionTotals: map(entry({ totalYesShares: 20, totalNoShares: 0, totalNetCollateralPaid: 0 }, 0)),
      dpmCostBasisByAccount: map(), dpmCostBasisTotals: map(),
    });
    expect(remaining?.accountPositions).toMatchObject([{ id: '0-bob', data: { costBasisUsd: null } }]);
    expect(await repo.get('accountPositions', '0-alice')).toBeNull();
  });

  it('does not mask database failures from the worker retry path', async () => {
    const { repo, pallet, refresh } = await fixture();
    vi.spyOn(repo, 'upsertMany').mockRejectedValueOnce(new Error('write failed'));
    await expect(refresh(pallet)).rejects.toThrow('write failed');
  });
});

const pnlFixture = async (includePositions = true) => {
  const { pallet } = await fixture();
  const repo = await seededRepository();
  const worker = new ChainIndexer(readConfig(), repo) as any;
  const hash = hashFor(BASE);
  const pending = statsReconciliationPending(admission, BASE, hash);
  const core = ['price', 'apy', 'assetRegistration'].map(id => ({
    collection: 'updatesStreams' as const, id, blockHeight: BASE, timestamp: timeFor(BASE), data: { id, block: BASE, data: '{}' },
  }));
  await repo.upsertMany([...core, pending]);
  const views = await worker.refreshStatsPolkamarkt(pallet, new Map([['kusd', { decimals: 0 }]]), BASE, timeFor(BASE), false);
  await verifyStatsCoreReconciliation(repo, admission, BASE, hash, core, null, null,
    includePositions ? views : { markets: views.markets });
  const cursor = { blockHeight: BASE + 1, data: { parentHash: hash } };
  return { repo, worker, cursor, pending };
};

const activity = (side: string, trader = 'alice', module = 'polkamarkt') => ({
  module, failed: false, address: trader,
  events: [eventRecord('polkamarkt', side === 'claim' ? 'MarketClaimed' : 'TradeExecuted',
    { marketId: 0, trader, payout: '25000000000000000000' })],
  history: { from: trader, data: { side, marketId: 0, outcome: 'Yes', shares: '6', collateralUsd: '5' } as Record<string, unknown> },
});

describe('Stats trade enrichment at the verified parent', () => {
  it('prices only the first mutation, including earlier nested trades', async () => {
    const { worker, cursor } = await pnlFixture();
    const first = activity('sell'), second = activity('sell'), claim = activity('claim', 'bob');
    await worker.enrichStatsPolkamarktRealizedPnl([first, second, claim], cursor);
    expect(first.history.data.realizedPnlUsd).toBe('2');
    expect(second.history.data.realizedPnlUsd).toBeUndefined();
    expect(claim.history.data.realizedPnlUsd).toBe('17');
    const later = activity('claim');
    await worker.enrichStatsPolkamarktRealizedPnl([activity('buy', 'alice', 'utility'), later], cursor);
    expect(later.history.data.realizedPnlUsd).toBeUndefined();
    const deferred = activity('sell');
    worker.statsCoreRefreshOwed = { block: BASE };
    await worker.enrichStatsPolkamarktRealizedPnl([deferred], cursor);
    expect(deferred.history.data.realizedPnlUsd).toBeUndefined();
  });

  it('leaves P&L absent for retained rows without a position proof or with another parent', async () => {
    const absent = await pnlFixture(false);
    const { worker, cursor } = await pnlFixture();
    for (const [indexer, checkpoint] of [[absent.worker, cursor], [worker, { ...cursor, blockHeight: BASE + 2 }],
      [worker, { ...cursor, data: { parentHash: hashFor(BASE + 1) } }]]) {
      const sell = activity('sell'), claim = activity('claim', 'bob');
      await indexer.enrichStatsPolkamarktRealizedPnl([sell, claim], checkpoint);
      expect(sell.history.data.realizedPnlUsd).toBeUndefined();
      expect(claim.history.data.realizedPnlUsd).toBeUndefined();
    }
  });

  it('rejects stale documents and a receipt invalidated during the read', async () => {
    const { repo, worker, cursor, pending } = await pnlFixture();
    const get = repo.get.bind(repo);
    let invalidate = false;
    vi.spyOn(repo, 'get').mockImplementation(async (collection, id) => {
      const row = await get(collection, id);
      if (collection !== 'accountPositions' || !row) return row;
      if (!invalidate) return { ...row, blockHeight: BASE - 1 };
      await repo.upsert(pending);
      return row;
    });
    const sell = activity('sell'), claim = activity('claim', 'bob');
    await worker.enrichStatsPolkamarktRealizedPnl([sell, claim], cursor);
    expect(sell.history.data.realizedPnlUsd).toBeUndefined();
    expect(claim.history.data.realizedPnlUsd).toBeUndefined();
    invalidate = true;
    await worker.enrichStatsPolkamarktRealizedPnl([sell], cursor);
    expect(sell.history.data.realizedPnlUsd).toBeUndefined();
  });
});
