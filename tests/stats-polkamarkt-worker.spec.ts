import { describe, expect, it, vi } from 'vitest';
import { readConfig } from '../src/config.js';
import { MemoryRepository } from '../src/repository/memory.js';
import type { StatsPolkamarktRows } from '../src/stats-recovery.js';
import { ChainIndexer } from '../src/worker/chain.js';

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
      { ...pallet, marketPositions: { entriesPaged: async () => { throw new Error('RPC unavailable'); } } },
    ]) {
      const result = await refresh(query);
      expect(result?.markets).toHaveLength(1);
      expect(result?.accountPositions).toBeUndefined();
    }
    expect((await repo.list('accountPositions')).map(row => row.id)).toEqual(['old']);
  });

  it('does not mask database failures from the worker retry path', async () => {
    const { repo, pallet, refresh } = await fixture();
    vi.spyOn(repo, 'upsertMany').mockRejectedValueOnce(new Error('write failed'));
    await expect(refresh(pallet)).rejects.toThrow('write failed');
  });
});
