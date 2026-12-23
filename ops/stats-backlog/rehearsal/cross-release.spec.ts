import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import { INDEXER_COLLECTIONS, type IndexerDocument } from '../src/repository/types.js';
import { createGraphQLHandler } from '../src/server.js';
import { STATS_RECONCILIATION_ID, indexerCapabilities } from '../src/stats-recovery.js';
import { THRESHOLD, at, coverageEvidence, indexedBlock, range, setup, timeFor, type Layer } from './chain-stats-backlog-fixture.js';

/**
 * Cross-release writer switch and rollback on a disposable synthetic copy. Copy this file, tests/chain-stats-backlog-fixture.ts
 * and tests/fixtures/stats-backlog/frontend-queries.json into a release's tests/ and run one phase per release, in order:
 *   STATS_BACKLOG_PHASE=new-session    (backlog release)  a session drains at(1)..at(30) and the copy is written out
 *   STATS_BACKLOG_PHASE=old-continue   (bridge release)   continues that copy serially to at(40): the rollback
 *   STATS_BACKLOG_PHASE=old-reference  (bridge release)   the bridge release alone, serially, at(1)..at(40)
 * STATS_BACKLOG_DIR receives every collection, the frontend's exact reads, capabilities and the final lag.
 *
 * Each phase checks the release it runs on (only the backlog release has the session drain). Each phase indexes and
 * reads on one clock, three seconds after its own head, as a catch-up that has just finished would: the health and
 * readiness checks behind the core-gated and public Burn reads reject a checkpoint or worker that is stale or in the
 * future. The final comparison therefore cannot pass on stale or withheld reads, on a missing copy, or with every
 * phase on one release.
 */
const PHASE = process.env.STATS_BACKLOG_PHASE ?? '';
const DIR = process.env.STATS_BACKLOG_DIR ?? '';
const clockFor = (head: number) => (timeFor(head) + 3) * 1_000;
const CORE_PENDING = 'Canonical stats/history: core views are not ready at the current checkpoint';
const CHECKS = `{ indexerCapabilities { indexedBlock indexedBlockHash coreViewsReady statsReady historyReady entitlementsReady }
  _health { latestIndexedBlock latestIndexedBlockHash } }`;
const evidence = coverageEvidence();
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
afterAll(() => evidence.remove());

type FrontendQuery = { name: string; query: string; variables: Record<string, unknown>; operationName?: string };
type Response = { data?: Record<string, any> | null; errors?: Array<{ message: string }> };
const frontend = JSON.parse(readFileSync(new URL('./fixtures/stats-backlog/frontend-queries.json', import.meta.url), 'utf8')) as
  { queries: FrontendQuery[]; nonDefaultOptional: FrontendQuery[] };
// The 30 default reads and the optional Transactions widget read.
const READS = [...frontend.queries, ...frontend.nonDefaultOptional];
// Canonical stats/history mode refuses these by design on both releases: three entitlement reads and one query plan.
const EXPECTED_REFUSALS = ['burn.TonswapBurnSnapshot', 'burn.XorBurnsQuery', 'global.PolkaswapLatestIndexedBlockQuery.fallback',
  'global.TonswapBurnSnapshot'];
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

async function outputs(layer: Layer, head: number) {
  const now = timeFor(head) + 3;
  // The browser reads on the phase's clock, three seconds after the checkpoint.
  expect(Date.now()).toBe(clockFor(head));
  vi.stubEnv('NODE_ENV', 'production');
  const status = layer.worker.getStatus.bind(layer.worker);
  vi.spyOn(layer.worker, 'getStatus').mockImplementation(() => ({ ...status(), lifecycle: 'running', startupComplete: true }));
  const handler = createGraphQLHandler(layer.config, layer.repo, layer.worker);
  const post = async (query: string, variables?: unknown, operationName?: string) => {
    const response = await handler.yoga.fetch('http://localhost/graphql', { method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables, operationName }) });
    return await response.json() as Response;
  };
  const reads: Record<string, Response> = {};
  for (const query of READS) reads[query.name] = await post(query.query, substitute(query.variables, now), query.operationName);
  const checks = await post(CHECKS);
  const rows: Record<string, IndexerDocument[]> = {};
  for (const collection of INDEXER_COLLECTIONS) {
    rows[collection] = (await layer.repo.list(collection))
      .map((row) => row.id === STATS_RECONCILIATION_ID ? { ...row, data: { ...row.data, generation: null } } : row)
      .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  }
  const statusNow = layer.worker.getStatus();
  return { phase: PHASE, head, indexedBlock: await indexedBlock(layer.repo), lag: statusNow.lag, errors: layer.error.mock.calls.length,
    capabilities: await indexerCapabilities(layer.repo, true), checks, reads, rows,
    // Summaries that make a vacuous comparison visible: reads withheld as core-pending, reads with any error, and Burn.
    corePending: Object.keys(reads).filter((name) => reads[name]!.errors?.some((error) => error.message === CORE_PENDING)).sort(),
    erroring: Object.keys(reads).filter((name) => reads[name]!.errors?.length).sort(),
    burnThroughBlock: (reads['burn.PublicBurnActivity']?.data?.publicBurnActivity?.throughBlock ?? null) as number | null };
}

function expectServed(result: Awaited<ReturnType<typeof outputs>>, head: number) {
  expect(READS).toHaveLength(31);
  expect(Object.keys(result.reads).sort()).toEqual(READS.map((query) => query.name).sort());
  // Every read is answered except the refusals by design; no other error may hide behind identical outputs.
  expect(result.erroring).toEqual(EXPECTED_REFUSALS);
  expect(result.corePending).toEqual([]);
  expect(result.burnThroughBlock).toBe(head);
  expect(result.checks.errors).toBeUndefined();
  expect(result.checks.data).toMatchObject({ indexerCapabilities: { indexedBlock: head, coreViewsReady: true, entitlementsReady: false },
    _health: { latestIndexedBlock: head } });
}

describe.runIf(PHASE)('cross-release backlog layer switch and rollback', () => {
  it(PHASE, async () => {
    vi.spyOn(Date, 'now').mockReturnValue(clockFor(PHASE === 'new-session' ? at(30) : at(40)));
    // A fresh directory per rehearsal: this phase's output and every later phase's must not exist yet.
    const pending = { 'new-session': ['new-session', 'old-continue', 'old-reference'], 'old-continue': ['old-continue', 'old-reference'],
      'old-reference': ['old-reference'] }[PHASE] ?? [];
    for (const phase of pending) expect(existsSync(`${DIR}/${phase}.json`), `${phase}.json already exists`).toBe(false);
    if (PHASE === 'new-session') {
      const layer = await setup(at(30), evidence, { refresh: 'real' });
      // Release identity: the backlog release, with the session drain at the fixture threshold.
      expect(typeof layer.worker.drainStatsBacklog).toBe('function');
      expect(layer.config.statsBacklogThresholdBlocks).toBe(THRESHOLD);
      layer.finalize(at(30));
      const committed: number[] = [];
      layer.chain.afterCommit = (block) => { committed.push(block); };
      await layer.worker.drainFinalizedHeads();
      expect(committed).toEqual(range(at(1), at(30)));
      expect(layer.windows).toHaveBeenCalledTimes(1);
      expect([await indexedBlock(layer.repo), layer.error.mock.calls.length]).toEqual([at(30), 0]);
      expect((await indexerCapabilities(layer.repo, true)).coreViewsReady).toBe(true);
      const result = await outputs(layer, at(30));
      expectServed(result, at(30));
      writeFileSync(`${DIR}/new-session.json`, JSON.stringify(result));
      // The unmasked copy the bridge release continues from, as a rollback would leave it on disk.
      const raw: IndexerDocument[] = [];
      for (const collection of INDEXER_COLLECTIONS) raw.push(...await layer.repo.list(collection));
      writeFileSync(`${DIR}/new-session.raw.json`, JSON.stringify(raw));
      return;
    }
    expect(['old-continue', 'old-reference']).toContain(PHASE);
    let seedRows: IndexerDocument[] | undefined;
    if (PHASE === 'old-continue') {
      const session = JSON.parse(readFileSync(`${DIR}/new-session.json`, 'utf8')) as { phase: string; indexedBlock: number };
      expect([session.phase, session.indexedBlock]).toEqual(['new-session', at(30)]);
      seedRows = JSON.parse(readFileSync(`${DIR}/new-session.raw.json`, 'utf8')) as IndexerDocument[];
      expect(Array.isArray(seedRows) && seedRows.length > 0).toBe(true);
    }
    const layer = await setup(at(40), evidence, { threshold: 0, refresh: 'real', seedRows });
    // Release identity: the bridge release has no session drain.
    expect(layer.worker.drainStatsBacklog).toBeUndefined();
    if (PHASE === 'old-continue') {
      // The rollback starts from the backlog release's drained and published checkpoint, not from the seed.
      expect(await indexedBlock(layer.repo)).toBe(at(30));
      expect((await indexerCapabilities(layer.repo, true)).coreViewsReady).toBe(true);
    }
    layer.finalize(at(40));
    const committed: number[] = [];
    layer.chain.afterCommit = (block) => { committed.push(block); };
    await layer.worker.drainFinalizedHeads();
    expect(committed).toEqual(range(PHASE === 'old-continue' ? at(31) : at(1), at(40)));
    expect(await indexedBlock(layer.repo)).toBe(at(40));
    const result = await outputs(layer, at(40));
    expect([result.lag, result.errors, result.capabilities.coreViewsReady]).toEqual([0, 0, true]);
    expectServed(result, at(40));
    writeFileSync(`${DIR}/${PHASE}.json`, JSON.stringify(result));
    if (PHASE === 'old-reference') {
      // The rollback continuation must equal the bridge release running alone: every row and every frontend read.
      const continued = JSON.parse(readFileSync(`${DIR}/old-continue.json`, 'utf8')) as typeof result;
      const reference = JSON.parse(JSON.stringify(result)) as typeof result;
      expect(continued.phase).toBe('old-continue');
      expect(continued.rows).toEqual(reference.rows);
      expect(continued.reads).toEqual(reference.reads);
      expect(continued.checks).toEqual(reference.checks);
      expect(continued.capabilities).toEqual(reference.capabilities);
    }
  });
});
