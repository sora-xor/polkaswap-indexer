import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import { INDEXER_COLLECTIONS, type IndexerDocument } from '../src/repository/types.js';
import { createGraphQLHandler } from '../src/server.js';
import { STATS_CURSOR_ID, STATS_RECONCILIATION_ID, indexerCapabilities } from '../src/stats-recovery.js';
import {
  at, blockContent, coverageEvidence, flushedBlocks, hashFor, indexedBlock, range, setup, snapshot, timeFor,
  type Layer,
} from './chain-stats-backlog-fixture.js';

/**
 * The Stats backlog drain on the deployed bridge-history writer. Blocks carry signed transfers with account
 * creations, outgoing, failed and incoming Ethereum bridge requests (settled through the real
 * `ethereumSettlement`), plain and TONSWAP-marked XOR burns, and one re-hosted mainnet bridge block. Only chain
 * reads are synthetic (see `chain-stats-backlog-fixture.ts`); synthetic rows are not qualification evidence.
 */
const evidence = coverageEvidence();
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
afterAll(() => evidence.remove());

// These four cases run the real drain, complete refresh and up to 681 GraphQL requests. They cost 0.3-2.1 s of CPU,
// which leaves little headroom under the 5 s default on a contended machine; the suite gives its other heavy cases
// an explicit timeout too (see ops/stats-backlog/evidence/test-runs-20261126.json).
const HEAVY_CASE_TIMEOUT_MS = 120_000;
const FIXED_NOW = Date.UTC(2026, 10, 16, 12);
const withoutAggregates = (row: IndexerDocument) =>
  row.collection === 'networkSnapshots' && row.data.type !== 'BLOCK' ? null : row;
const expectSameRows = (left: Record<string, IndexerDocument[]>, right: Record<string, IndexerDocument[]>) => {
  for (const collection of INDEXER_COLLECTIONS) expect(isDeepStrictEqual(left[collection], right[collection]), collection).toBe(true);
};
const settlementReads = (layer: Layer) =>
  layer.settlements.map((read) => `${read.blockHash}|${read.network}|${read.requestHash}|${read.found}`).sort();

describe('Stats backlog layer on the bridge-history writer', () => {
  it('keeps every bridge history row identical across a backlog session, the serial drain and the startup backfill', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(FIXED_NOW);
    const head = at(30);
    const serial = await setup(head, evidence, { threshold: 0 });
    await serial.worker.drainFinalizedHeads();
    const session = await setup(head, evidence);
    await session.worker.drainFinalizedHeads();
    const startup = await setup(head, evidence, { threshold: 0 });
    await startup.worker.backfill();
    expect([serial.windows.mock.calls.length, session.windows.mock.calls.length]).toEqual([0, 1]);
    expect([serial.error.mock.calls, session.error.mock.calls, startup.error.mock.calls]).toEqual([[], [], []]);

    // Settlement reads run at the same exact block hashes on every path.
    expect(session.settlements.length).toBeGreaterThan(0);
    expect(settlementReads(session)).toEqual(settlementReads(serial));
    expect(settlementReads(session)).toEqual(settlementReads(startup));

    // Every collection matches the serial drain except the rolling aggregates, and the startup backfill exactly.
    expectSameRows(await snapshot(session.repo, withoutAggregates), await snapshot(serial.repo, withoutAggregates));
    const rows = await snapshot(session.repo);
    expectSameRows(rows, await snapshot(startup.repo));

    // The projected bridge rows are the independently written expectations of the fixture.
    const expected = range(at(1), head).flatMap((height) => blockContent(height).bridge.map((row) => ({ ...row, height })));
    expect(new Set(expected.map((row) => row.kind))).toEqual(new Set(['outgoing', 'failedOutgoing', 'unexecuted', 'settled']));
    const history = new Map(rows.historyElements!.map((row) => [row.id, row]));
    for (const row of expected) {
      const stored = history.get(row.id);
      expect(stored, `${row.kind} ${row.id}`).toBeDefined();
      expect(stored!.blockHeight).toBe(row.height);
      expect([stored!.data.module, stored!.data.method]).toEqual([row.module, row.method]);
      // The projection adds the valuation fields (amountUSD) to the independently written transfer fields.
      if ('data' in row && row.data !== undefined) expect(stored!.data.data, `${row.kind} ${row.id}`).toMatchObject(row.data as object);
    }
  }, HEAVY_CASE_TIMEOUT_MS);

  it('commits every session block once with its checkpoint, cursor coverage, pending marker and BLOCK row', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(FIXED_NOW);
    const head = at(20);
    const layer = await setup(head, evidence);
    await layer.worker.drainFinalizedHeads();
    expect(layer.windows).toHaveBeenCalledTimes(1);
    const cursorOf = (rows: IndexerDocument[]) => rows.find((row) => row.id === STATS_CURSOR_ID)!;
    expect(layer.commits.map((rows) => Number(cursorOf(rows).data.block))).toEqual(range(at(1), head));
    for (const rows of layer.commits) {
      const block = Number(cursorOf(rows).data.block);
      const cursor = cursorOf(rows).data;
      expect(cursor).toMatchObject({ block, hash: hashFor(block), parentHash: hashFor(block - 1), blockTimestamp: timeFor(block),
        entitlementsReady: false });
      const states = rows.filter((row) => row.id === 'chainState');
      expect(states).toHaveLength(1);
      expect(JSON.parse(String(states[0]!.data.data))).toMatchObject({ lastIndexedBlock: block, blockHash: hashFor(block) });
      expect(rows.filter((row) => row.id === STATS_RECONCILIATION_ID).map((row) => row.data))
        .toEqual([expect.objectContaining({ ready: false, block, hash: hashFor(block) })]);
      const blockRows = rows.filter((row) => row.collection === 'networkSnapshots' && row.id === `block-${block}`);
      expect(blockRows).toHaveLength(1);
      expect(blockRows[0]!.data).toMatchObject({ type: 'BLOCK', timestamp: timeFor(block),
        accountCreationEvents: expect.objectContaining({ blockHash: hashFor(block), parentHash: hashFor(block - 1),
          count: blockContent(block).creations }) });
      // Account-creation and public Burn coverage advance in the same transaction as the checkpoint.
      expect(cursor.accountCreationCoverage).toMatchObject({ throughBlock: block, throughHash: hashFor(block), throughTimestamp: timeFor(block) });
      expect(cursor.publicBurnActivity).toMatchObject({ throughBlock: block, throughTimestamp: timeFor(block) });
    }
    const burns = range(at(1), head).flatMap((height) => blockContent(height).burns);
    expect((await layer.repo.get('updatesStreams', STATS_CURSOR_ID))?.data.publicBurnActivity)
      .toMatchObject({ throughBlock: head, burnCount: evidence.burn.burnCount + burns.length,
        tonswapCount: evidence.burn.tonswapCount + burns.filter((burn) => burn.tonswap).length });
  });

  it('leaves nothing of a rejected block transaction and resumes to the rows of an uninterrupted session', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(FIXED_NOW);
    const head = at(20);
    // Reference: the same session stopped right after its at(8) commit.
    const stopped = await setup(head, evidence);
    let stopping = false;
    vi.spyOn(stopped.worker, 'isStopping').mockImplementation(() => stopping);
    stopped.chain.afterCommit = (block) => { if (block === at(8)) stopping = true; };
    await stopped.worker.drainFinalizedHeads();
    expect(await indexedBlock(stopped.repo)).toBe(at(8));

    const failed = await setup(head, evidence);
    failed.chain.failCommit.add(at(9));
    await failed.worker.drainFinalizedHeads();
    expect(await indexedBlock(failed.repo)).toBe(at(8));
    expect(failed.error).toHaveBeenCalledWith(`Failed to index finalized block ${at(9)}`, expect.any(Error));
    // Nothing of at(9) persisted: every collection equals the state after at(8).
    expectSameRows(await snapshot(failed.repo), await snapshot(stopped.repo));
    // The committed checkpoint is published while at(9) waits for its retry.
    expect(failed.refresh.mock.calls).toEqual([[at(8), timeFor(at(8)), true, true]]);

    await failed.worker.drainFinalizedHeads();
    expect(await indexedBlock(failed.repo)).toBe(head);
    const clean = await setup(head, evidence);
    await clean.worker.drainFinalizedHeads();
    expectSameRows(await snapshot(failed.repo), await snapshot(clean.repo));
    expect(flushedBlocks(failed.calls)).toEqual([head]);
  });

  it('publishes the verified core at the unchanged checkpoint after a failed closing refresh with a static head', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(FIXED_NOW);
    const head = at(12);
    const layer = await setup(head, evidence, { refresh: 'real' });
    let failures = 1;
    layer.chain.beforeRefresh = () => { if (failures-- > 0) throw new Error('projection storage timed out'); };
    await layer.worker.drainFinalizedHeads();
    expect(await indexedBlock(layer.repo)).toBe(head);
    expect(await indexerCapabilities(layer.repo, true)).toMatchObject({ coreViewsReady: false, indexedBlock: head });
    expect(layer.worker.statsCoreRefreshOwed).toEqual({ block: head, includeSnapshots: true });
    expect(layer.retry).toHaveBeenCalledTimes(1);

    // The archive head stays at at(12): the retry re-indexes nothing and publishes the same checkpoint.
    await layer.worker.drainFinalizedHeads();
    expect(layer.calls.map((call) => call.block)).toEqual(range(at(1), head));
    expect(layer.commits).toHaveLength(12);
    expect(await indexedBlock(layer.repo)).toBe(head);
    expect((await layer.repo.get('updatesStreams', STATS_RECONCILIATION_ID))?.data).toMatchObject({ ready: true, block: head, hash: hashFor(head) });
    expect(await indexerCapabilities(layer.repo, true)).toMatchObject({ coreViewsReady: true, indexedBlock: head,
      indexedBlockHash: hashFor(head), entitlementsReady: false });
    expect(layer.worker.statsCoreRefreshOwed).toBeNull();
  });

  describe('frontend reads during catch-up', () => {
    type FrontendQuery = { route: string; name: string; query: string; variables: Record<string, unknown>; operationName?: string };
    const frontend = JSON.parse(readFileSync(new URL('./fixtures/stats-backlog/frontend-queries.json', import.meta.url), 'utf8')) as
      { queries: FrontendQuery[] };
    const CORE_PENDING = 'Canonical stats/history: core views are not ready at the current checkpoint';
    const CHECKS = `{ indexerCapabilities { indexedBlock indexedBlockHash coreViewsReady statsReady historyReady entitlementsReady }
      _health { latestIndexedBlock latestIndexedBlockHash } }`;
    /** The browser substitutes `$NOW`, `$NOW_HOUR`, `$NOW_DAY` and integer offsets from them. */
    const substitute = (value: unknown, now: number): unknown => {
      if (typeof value === 'string') {
        const match = /^\$NOW(?:_(HOUR|DAY))?(?:([+-])(\d+))?$/.exec(value);
        if (!match) return value;
        const base = match[1] === 'HOUR' ? now - now % 3_600 : match[1] === 'DAY' ? now - now % 86_400 : now;
        return match[2] === '-' ? base - Number(match[3]) : match[2] === '+' ? base + Number(match[3]) : base;
      }
      if (Array.isArray(value)) return value.map((item) => substitute(item, now));
      if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substitute(item, now)]));
      return value;
    };
    async function reader(layer: Layer, now: number) {
      vi.stubEnv('NODE_ENV', 'production');
      // The production writer has completed its startup; only its lag and checkpoint vary during catch-up.
      const status = layer.worker.getStatus.bind(layer.worker);
      vi.spyOn(layer.worker, 'getStatus').mockImplementation(() => ({ ...status(), lifecycle: 'running', startupComplete: true }));
      const handler = createGraphQLHandler(layer.config, layer.repo, layer.worker);
      const post = async (query: string, variables?: unknown, operationName?: string) => {
        const response = await handler.yoga.fetch('http://localhost/graphql', { method: 'POST',
          headers: { accept: 'application/json', 'content-type': 'application/json' },
          body: JSON.stringify({ query, variables, operationName }) });
        return await response.json() as { data?: Record<string, any> | null; errors?: Array<{ message: string }> };
      };
      return {
        checks: async () => (await post(CHECKS)).data!,
        /** Every frontend query: the core-gated names and the successful results. */
        frontend: async () => {
          const gated: string[] = [], results: Record<string, unknown> = {};
          for (const query of frontend.queries) {
            const result = await post(query.query, substitute(query.variables, now), query.operationName);
            if (result.errors?.some((error) => error.message === CORE_PENDING)) gated.push(query.name);
            else if (result.errors?.length) results[query.name] = { errors: result.errors.map((error) => error.message) };
            else results[query.name] = result.data;
          }
          return { gated, results };
        },
      };
    }

    it('keeps core reads unavailable, never stale, through a session while history, Burn and health follow each commit', async () => {
      const head = at(20);
      const now = timeFor(head) + 3;
      vi.spyOn(Date, 'now').mockReturnValue(now * 1_000);
      const layer = await setup(head, evidence, { refresh: 'real' });
      layer.finalize(head);
      // The core-backed reads, derived independently: those the serial drain withdraws after a commit.
      const serial = await setup(at(1), evidence, { threshold: 0, refresh: 'real' });
      serial.finalize(at(1));
      const serialRead = await reader(serial, now);
      let coreGated: string[] = [];
      serial.chain.beforeRefresh = async () => { coreGated = (await serialRead.frontend()).gated; };
      await serial.worker.drainFinalizedHeads();
      expect(coreGated.length).toBeGreaterThan(0);
      const read = await reader(layer, now);
      const during: Array<{ block: number; checks: Record<string, any>; gated: string[]; results: Record<string, unknown> }> = [];
      layer.chain.afterCommit = async (block) => { during.push({ block, checks: await read.checks(), ...await read.frontend() }); };
      await layer.worker.drainFinalizedHeads();
      expect(layer.error.mock.calls).toEqual([]);
      expect(during.map((entry) => entry.block)).toEqual(range(at(1), head));

      for (const entry of during) {
        // Core-backed frontend reads stay unavailable for the whole session instead of serving an older checkpoint.
        expect(entry.gated, `block ${entry.block}`).toEqual(coreGated);
        expect(entry.checks.indexerCapabilities).toMatchObject({ indexedBlock: entry.block, indexedBlockHash: hashFor(entry.block),
          coreViewsReady: false, entitlementsReady: false });
        expect(entry.checks._health).toMatchObject({ latestIndexedBlock: entry.block, latestIndexedBlockHash: hashFor(entry.block) });
        // Public Burn is served only within two blocks of the finalized head (resolver contract): null, never stale.
        const burn = entry.results['burn.PublicBurnActivity'] as { publicBurnActivity: { throughBlock: number } | null };
        expect(burn, `block ${entry.block}`).toHaveProperty('publicBurnActivity');
        if (head - entry.block <= 2) expect(burn.publicBurnActivity?.throughBlock, `block ${entry.block}`).toBe(entry.block);
        else expect(burn.publicBurnActivity, `block ${entry.block}`).toBeNull();
      }

      // After the closing refresh every frontend read is served at the drained checkpoint.
      const after = { checks: await read.checks(), ...await read.frontend() };
      expect(after.gated).toEqual([]);
      expect(after.checks.indexerCapabilities).toMatchObject({ indexedBlock: head, coreViewsReady: true, entitlementsReady: false });
      for (const name of coreGated) expect(after.results[name], name).not.toHaveProperty('errors');
      expect((after.results['burn.PublicBurnActivity'] as { publicBurnActivity: { throughBlock: number } }).publicBurnActivity.throughBlock).toBe(head);
    }, HEAVY_CASE_TIMEOUT_MS);

    it('matches the serial drain, which also withdraws the core at each commit until that block is refreshed', async () => {
      const head = at(6);
      const now = timeFor(head) + 3;
      vi.spyOn(Date, 'now').mockReturnValue(now * 1_000);
      const layer = await setup(head, evidence, { threshold: 0, refresh: 'real' });
      layer.finalize(head);
      const read = await reader(layer, now);
      // A serial block's complete refresh runs inside its indexing, right after its commit.
      const withdrawn: string[][] = [], served: string[][] = [];
      layer.chain.beforeRefresh = async () => { withdrawn.push((await read.frontend()).gated); };
      layer.chain.afterCommit = async () => { served.push((await read.frontend()).gated); };
      await layer.worker.drainFinalizedHeads();
      expect(layer.error.mock.calls).toEqual([]);
      expect([withdrawn.length, served.length]).toEqual([6, 6]);
      // Each commit withdraws the core-backed reads until that block's own refresh publishes them again.
      expect(withdrawn[0]!.length).toBeGreaterThan(0);
      expect(new Set(withdrawn.map((gated) => gated.join()))).toEqual(new Set([withdrawn[0]!.join()]));
      expect(served).toEqual(range(at(1), head).map(() => []));
    }, HEAVY_CASE_TIMEOUT_MS);
  });

  it('writes exactly the rows of a startup backfill for content-rich blocks across buckets and extended targets', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(FIXED_NOW);
    const head = at(130);
    const startup = await setup(head, evidence, { threshold: 0 });
    await startup.worker.backfill();
    const session = await setup(at(70), evidence);
    session.chain.afterCommit = (block) => {
      if (block !== at(40)) return;
      session.worker.pendingFinalizedBlock = at(100);
      session.chain.head = head;
    };
    await session.worker.drainFinalizedHeads();
    expect(flushedBlocks(startup.calls)).toEqual([head]);
    expect(flushedBlocks(session.calls)).toEqual([at(100), head]);
    expect(session.refresh.mock.calls).toEqual([[head, timeFor(head), true, true]]);
    expect([startup.error.mock.calls, session.error.mock.calls]).toEqual([[], []]);
    expect(settlementReads(session)).toEqual(settlementReads(startup));
    const rows = await snapshot(session.repo);
    expectSameRows(rows, await snapshot(startup.repo));
    const aggregates = rows.networkSnapshots!.filter((row) => row.data.type !== 'BLOCK');
    expect(aggregates.filter((row) => row.data.type === 'DEFAULT').length).toBeGreaterThanOrEqual(3);
    expect(rows.historyElements!.length).toBeGreaterThan(0);
  }, HEAVY_CASE_TIMEOUT_MS);
});
