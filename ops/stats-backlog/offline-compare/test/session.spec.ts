import { createHash } from 'node:crypto';
import { cpSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { readConfig } from '../../../../src/config.js';
import * as burnActivity from '../../../../src/public-burn-activity.js';
import type { RocksRepository } from '../../../../src/repository/rocksdb.js';
import { INDEXER_COLLECTIONS, type IndexerDocument } from '../../../../src/repository/types.js';
import { SORA_MAINNET_GENESIS_HASH } from '../../../../src/soraIdentity.js';
import { ChainIndexer } from '../../../../src/worker/chain.js';
import { assetHourlyCloseId, HOURLY_HISTORY_ASSETS, HOURLY_HISTORY_GENESIS } from '../../../../src/worker/hourly-history.js';
import { createPersistedWorkerStatusDocument } from '../../../../src/worker/status.js';
import {
  admission, admissionDigest, at, BASE, BATCH, blockContent, coverageEvidence, eventRecord, exactState, fetchedBlock, hashFor, indexedBlock, prefix, range,
  seededRepository, THRESHOLD, timeFor,
} from '../../../../tests/chain-stats-backlog-fixture.js';
import { cloneDatabase, createDatabase, type Evidence, HEAVY_TIMEOUT_MS, RELEASE, runTool, scratch, withRepository } from './helpers.js';

/**
 * A genuine backlog session against the serial drain, written through the real writer (ChainIndexer, the Stats write
 * guard, RocksRepository and KasumiStorage) into two Kasumi databases cloned from one seeded admitted copy, as on
 * the host: the private writer starts with a startup backfill, drains serially, then drains one backlog session and
 * continues serially; the reference drains every block serially. Chain reads are the synthetic finalized blocks of
 * tests/chain-stats-backlog-fixture.ts, with the blocks after the creation prefix moved so that UTC midnight (an hour
 * and a day boundary) falls inside the session. Unlike that fixture, the complete refresh runs the real analytics over
 * synthetic asset, pool and order-book storage whose reserves and price levels move every block, and every block
 * transaction writes the real hourly closes from pinned historical storage.
 */
const STARTUP = { start: at(1), end: at(12) };
const SESSION = { start: at(21), end: at(80) };
const P = at(90);
const MIDNIGHT = 1_792_972_800; // 2026-10-26T00:00:00Z
const SHIFT = MIDNIGHT - timeFor(at(70));
const timestampOf = (height: number) => (height >= at(4) ? timeFor(height) + SHIFT : timeFor(height));
const XOR = '0x0200000000000000000000000000000000000000000000000000000000000000';
const VAL = '0x0200040000000000000000000000000000000000000000000000000000000000';
const DAI = '0x0200060000000000000000000000000000000000000000000000000000000000';
/** An asset the pinned hourly state lists from block LISTED on (inside the session, before its midnight boundary). */
const NEW = `0x02${'77'.repeat(31)}`;
const LISTED = at(40);
const UNIT = 10n ** 18n;
const BOOK = { dexId: 0, base: { code: VAL }, quote: { code: XOR } };
const evidence = coverageEvidence();
/** The historical TONSWAP campaign as a real pinned archive (the fixture's stand-in has no file); set in beforeAll. */
let campaign = evidence.campaign;
let pinned: Evidence;
let root = '';
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
afterAll(() => { evidence.remove(); if (root) rmSync(root, { recursive: true, force: true }); });

const ASSETS = [[XOR, 'XOR'], [VAL, 'VAL'], [DAI, 'DAI']] as const;
const UNREGISTERED = `0x02${'68'.repeat(31)}`;
const PSWAP = HOURLY_HISTORY_ASSETS.find(({ symbol }) => symbol === 'PSWAP')!.id;
const INTERMEDIATES = Array.from({ length: 11 }, (_, i) => `0x02${(i + 1).toString(16).padStart(2, '0').repeat(31)}`);
type Scenario = {
  session: { start: number; end: number }; tip: number; quiet?: boolean; lateMarkets?: boolean; deepRoute?: boolean; streamAt?: number;
};
const ordinary: Scenario = { session: SESSION, tip: P };
const registrations = (scenario: Scenario): ReadonlyArray<readonly [string, string]> => scenario.deepRoute
  ? [...HOURLY_HISTORY_ASSETS.map(({ id, symbol }) => [id, symbol] as const), ...INTERMEDIATES.map((id, i) => [id, `A${i + 1}`] as const)]
  : ASSETS;
const assetStorage = (scenario: Scenario) => ({
  assetInfos: registrations(scenario).map(([id, symbol]) => [{ args: [id] }, { symbol, name: symbol, precision: 18 }]),
  tokenIssuances: [[{ args: [VAL] }, String(2_000_000n * UNIT)], [{ args: [DAI] }, String(9_000_000n * UNIT)]],
  nativeXorIssuance: 50_000_000n * UNIT,
  assetMetadataAuthoritative: true,
});
const reserveRows = (height: number, scenario: Scenario) => {
  const pool = (baseAssetId: string, targetAssetId: string, base: bigint, target: bigint, supply: bigint) =>
    ({ baseAssetId, targetAssetId, baseAssetReserves: base * UNIT, targetAssetReserves: target * UNIT, supply: supply * UNIT });
  if (scenario.deepRoute) {
    const path = [DAI, ...INTERMEDIATES, VAL, PSWAP];
    return path.slice(1).map((id, i) => pool(path[i]!, id, 200n, 200n, 100n));
  }
  const step = BigInt(height - BASE);
  return [pool(XOR, DAI, 1_000_000n + step * 3_000n, 4_000_000n, 70_000n),
    ...(!scenario.lateMarkets || height >= LISTED ? [pool(XOR, VAL, 500_000n, 800_000n + step * 1_000n, 90_000n)] : []),
    ...(scenario.lateMarkets && height >= LISTED ? [pool(DAI, UNREGISTERED, 0n, 0n, 0n)] : [])];
};
const poolStorage = (height: number, scenario: Scenario) => {
  const pools = reserveRows(height, scenario);
  const key = (p: typeof pools[number]) => ({ args: [p.baseAssetId, p.targetAssetId] });
  const account = (p: typeof pools[number]) => `pool-${p.baseAssetId}-${p.targetAssetId}`;
  return {
    poolProperties: pools.map(p => [key(p), [account(p)]]),
    poolReserves: pools.map(p => [key(p), [String(p.baseAssetReserves), String(p.targetAssetReserves)]]),
    poolIssuances: pools.map(p => [{ args: [account(p)] }, String(p.supply)]),
    poolReservesAuthoritative: true,
  };
};
/** One VAL/XOR book whose best bid and ask move with the height. */
const orderBookStorage = (height: number) => {
  const bid = (5n * UNIT) + BigInt(height - BASE) * (UNIT / 1_000n), ask = bid + UNIT / 100n;
  const order = (id: string, side: string, price: bigint) => [{ args: [BOOK, id] }, { id, side, amount: String(10n * UNIT), price: String(price),
    expiresAt: '9999999999' }];
  return { value: { orderBooks: [[{ args: [BOOK] }, { status: 'Trade' }]], orderBookBids: [[{ args: [BOOK, String(bid)] }, ['1']]],
    orderBookAsks: [[{ args: [BOOK, String(ask)] }, ['2']]], orderBookLimitOrders: [order('1', 'Buy', bid), order('2', 'Sell', ask)] },
  refreshed: true, authoritativeForGeneration: true };
};

/** The fixture's writer setup over a given repository, with a real complete refresh, analytics and hourly closes. */
function writer(repository: RocksRepository, threshold: number, onRefreshed: (block: number) => void, scenario: Scenario) {
  for (const [name, value] of Object.entries(evidence.env)) vi.stubEnv(name, value);
  vi.spyOn(burnActivity, 'loadHistoricalTonswapCampaign').mockReturnValue(campaign);
  const config = { ...readConfig(), storageEngine: 'rocksdb' as const, rocksdbPath: admission.databasePath,
    chainStartBlock: prefix.block + 1, statsRecoveryAdmission: admission, burnRecoveryPolicy: admission.policy,
    chainBatchSize: BATCH, snapshotIntervalBlocks: 25, finalizedCatchupPrefetchConcurrency: 4, statsBacklogThresholdBlocks: threshold };
  const worker = new ChainIndexer(config, repository) as any;
  worker.observedGenesisHash = SORA_MAINNET_GENESIS_HASH;
  const boundaryHash = (height: number) => height === campaign.activity.throughBlock ? campaign.throughHash
    : height === campaign.activity.startBlock - 1 ? campaign.startParentHash : hashFor(height);
  worker.api = { genesisHash: { toString: () => HOURLY_HISTORY_GENESIS },
    rpc: { chain: { getBlockHash: async (height: number) => ({ toHex: () => boundaryHash(height), toString: () => boundaryHash(height) }) } } };
  vi.spyOn(worker, 'fetchBlockTimestamp').mockImplementation(async (blockHash: unknown) =>
    blockHash === campaign.throughHash ? campaign.activity.throughTimestamp : 0);
  const chain = { head: BASE };
  const content = (height: number) => {
    const content = blockContent(scenario.quiet && height >= scenario.session.start && height <= scenario.session.end ? BASE : height);
    if (scenario.deepRoute && height === at(54)) {
      // Two deposits of the same type in one extrinsic and a completed order exercise the real per-block ID constructors.
      for (const amount of [UNIT, 2n * UNIT]) content.events.push(eventRecord('kensetsu', 'CollateralDeposit', { cdpId: '1', amount: String(amount) }));
      content.events.push(eventRecord('orderBook', 'LimitOrderCanceled', { orderBookId: BOOK, orderId: 47, amount: String(UNIT), price: String(5n * UNIT) }));
    }
    return content;
  };
  vi.spyOn(worker, 'fetchBlockByNumber').mockImplementation(async (height: unknown) =>
    ({ ...fetchedBlock(Number(height), content(Number(height))), timestamp: timestampOf(Number(height)) }));
  vi.spyOn(worker, 'getIndexableFinalizedBlock').mockImplementation(async () => chain.head);
  // Preserve the original fixture's valuation and hashes. The two additional runs value each block from
  // the same pinned storage as their hourly closes, through loadHistoricalValuationBaseline itself.
  if (scenario === ordinary) vi.spyOn(worker, 'loadHistoricalValuationBaseline').mockImplementation(async (height: unknown) => exactState(Number(height)));
  vi.spyOn(worker, 'fetchApiAtFrom').mockImplementation(async (_api: unknown, blockHash: unknown) => {
    const height = range(at(1), P + 64).find((candidate) => hashFor(candidate) === blockHash);
    const requests = height === undefined ? new Map() : content(height).requests;
    return { query: { ethBridge: { requests: async (network: number, requestHash: string) => requests.get(`${network}:${requestHash}`) ?? null } } };
  });
  // Hourly closes read the pinned storage of the block before the boundary.
  vi.spyOn(worker, 'getHistoricalValuationQueryAt').mockImplementation(async (height: unknown, _expected: unknown, observed: unknown) => {
    if (typeof observed === 'function') observed(hashFor(Number(height)));
    return { height: Number(height) };
  });
  vi.spyOn(worker, 'readPinnedSnapshotDenominator').mockResolvedValue('1000');
  vi.spyOn(worker, 'readPinnedValuationStorage').mockImplementation(async (query: any) => {
    const listed = !scenario.deepRoute && !scenario.lateMarkets && query.height >= LISTED;
    const pools = reserveRows(query.height, scenario);
    return { assets: new Map([...registrations(scenario), ...(listed ? [[NEW, 'NEW'] as const] : [])].map(([id, symbol]) =>
      [id, { id, symbol, name: symbol, decimals: 18, supply: 0n }])),
      pools: new Map([...pools, ...(listed ? [{ baseAssetId: XOR, targetAssetId: NEW, baseAssetReserves: 500n * UNIT, targetAssetReserves: 900n * UNIT }] : [])]
        .map(p => [worker.historicalPoolKey(p.baseAssetId, p.targetAssetId), p])) };
  });
  vi.spyOn(worker, 'getProjectionQueryAt').mockResolvedValue({});
  vi.spyOn(worker, 'loadAssetStorageDomain').mockImplementation(async () => assetStorage(scenario));
  vi.spyOn(worker, 'loadPoolStorageDomain').mockImplementation(async (height: unknown) => poolStorage(Number(height), scenario));
  vi.spyOn(worker, 'loadDerivedStorageDomainWithStatus').mockImplementation(async (_domain: unknown, height: unknown) => {
    const storage = orderBookStorage(Number(height));
    if (scenario.lateMarkets && Number(height) < LISTED) {
      return { ...storage, value: { orderBooks: [], orderBookBids: [], orderBookAsks: [], orderBookLimitOrders: [] } };
    }
    return storage;
  });
  const streamed: number[] = [];
  if (threshold && scenario.streamAt) {
    // Force the real retained-load budget to exhaust during this refresh. The writer itself catches the capacity error,
    // invalidates its cache and streams all four input queries. No analytics output or stored rows are substituted.
    const retain = worker.retainAnalyticsValueWithinBudget.bind(worker);
    vi.spyOn(worker, 'retainAnalyticsValueWithinBudget').mockImplementation((value, budget: any, collection) =>
      retain(value, chain.head === scenario.streamAt ? { ...budget, maximumBytes: 0 } : budget, collection));
    const stream = worker.streamAnalyticsInputDocuments.bind(worker);
    vi.spyOn(worker, 'streamAnalyticsInputDocuments').mockImplementation((...args) => { streamed.push(chain.head); return stream(...args); });
  }
  vi.spyOn(worker, 'loadDerivedStorageDomain').mockResolvedValue([]);
  vi.spyOn(worker, 'scheduleFinalizedHeadRetry').mockImplementation(() => undefined);
  const refresh = worker.refreshDerivedState.bind(worker);
  vi.spyOn(worker, 'refreshDerivedState').mockImplementation(async (...args: unknown[]) => {
    await refresh(...args);
    onRefreshed(Number(args[0]));
  });
  const sessions: number[] = [];
  const drain = worker.drainStatsBacklog.bind(worker);
  vi.spyOn(worker, 'drainStatsBacklog').mockImplementation(async (first: unknown) => { sessions.push(Number(first)); return drain(first); });
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const finalize = async (block: number) => {
    chain.head = block;
    worker.pendingFinalizedBlock = Math.max(worker.pendingFinalizedBlock ?? 0, block);
    worker.updateFinalizedStatus(block);
    await worker.drainFinalizedHeads();
  };
  return { worker, chain, finalize, sessions, errors, streamed };
}

/** The chart BLOCK rows the writer's rules predict: serial samples every 25 blocks, a catch-up only at its last block. */
function expectedBlockRows(window: { start: number; end: number }) {
  const serial = range(window.start, window.end).filter((height) => height % 25 === 0);
  return { onlyReference: serial.filter((height) => height !== window.end), onlyPrivate: window.end % 25 === 0 ? [] : [window.end] };
}
const FAMILIES = /^(assetSnapshots|poolSnapshots|orderBookSnapshots):(DEFAULT|HOUR|DAY|MONTH|BLOCK)$|^networkSnapshots:(DEFAULT|HOUR|DAY|MONTH)$|^assets:asset(Day|Week)Open$|^orderBooks:orderBookDayOpen$|^updatesStreams:(reconciliation|chainState)$/;

function precisionEvidence(directory: string) {
  const text = JSON.stringify({ schema: 'offline-compare-hourly-metadata-v1', admissionDigest, genesisHash: HOURLY_HISTORY_GENESIS,
    blocks: [at(3), at(69)].map(height => ({ height, hash: hashFor(height), assets: INTERMEDIATES.map(id => [id, 18]) })) });
  const path = join(directory, 'hourly-metadata.json');
  writeFileSync(path, text);
  return { env: { ...pinned.env, OFFLINE_COMPARE_HOURLY_METADATA_FILE: path,
    OFFLINE_COMPARE_HOURLY_METADATA_SHA256: createHash('sha256').update(text).digest('hex') }, rootInodes: [...pinned.rootInodes, String(statSync(path).ino)] };
}
async function runSession(directory: string, scenario: Scenario) {
  const base = join(root, 'base'), privateDirectory = join(directory, 'private'), referenceDirectory = join(directory, 'reference');
  const results = {} as Record<'P' | 'e', ReturnType<typeof runTool>>;
  cloneDatabase(base, privateDirectory);
  cloneDatabase(base, referenceDirectory);
  // Each writer's database as it stood right after its refresh at e (the private writer's closing refresh).
  const atE = (directory: string) => (block: number) => { if (block === scenario.session.end) cpSync(directory, `${directory}-at-e`, { recursive: true }); };

  const assertOutputs = async (repository: RocksRepository) => {
    expect(await repository.list('marketSnapshots')).toEqual([]);
    expect(await repository.list('accountLiquiditySnapshots')).toEqual([]);
    if (scenario.deepRoute) {
      for (const [asset, availability, legs] of [[VAL, 'priced', 12], [PSWAP, 'price-unavailable', 1]] as const) {
        const row = await repository.get('assetSnapshots', assetHourlyCloseId(asset, timestampOf(at(69))));
        expect(row!.data.closeEvidence).toMatchObject({ availability, poolObservationCount: legs });
      }
      for (const suffix of ['', '-2']) {
        const event = await repository.get('vaultEvents', `1-${at(54)}-CollateralDeposit${suffix}`);
        expect(event?.data).toMatchObject({ vaultId: '1', type: 'CollateralDeposit', block: at(54) });
      }
      expect((await repository.get('orderBookOrders', `0-${VAL}-${XOR}-47`))?.data).toMatchObject({ orderId: 47, status: 'Canceled' });
    }
    if (scenario.lateMarkets) {
      expect(await repository.get('assets', UNREGISTERED)).toBeNull();
      expect((await repository.get('poolXYKs', `${DAI}-${UNREGISTERED}`))?.data).toMatchObject({ priceUSD: '0' });
      const book = `orderBook-0-${VAL}-${XOR}-BLOCK-`;
      expect(await repository.get('orderBookSnapshots', book + at(8))).toBeNull();
      expect(await repository.get('orderBookSnapshots', book + scenario.tip)).toBeTruthy();
    }
  };
  await withRepository(privateDirectory, async (repository) => {
    const run = writer(repository, THRESHOLD, atE(privateDirectory), scenario);
    // Startup: the backfill path to the finalized head, then the startup maintenance refresh with snapshots.
    run.chain.head = STARTUP.end;
    run.worker.pendingFinalizedBlock = STARTUP.end;
    await run.worker.backfill();
    await run.worker.runStartupMaintenance(STARTUP.end);
    for (const block of range(STARTUP.end + 1, scenario.session.start - 1)) await run.finalize(block);
    await run.finalize(scenario.session.end);
    for (const block of range(scenario.session.end + 1, scenario.tip)) await run.finalize(block);
    expect(run.sessions).toEqual([scenario.session.start]);
    if (scenario.streamAt) expect([...new Set(run.streamed)]).toEqual([scenario.streamAt]);
    expect(run.errors).not.toHaveBeenCalled();
    expect(await indexedBlock(repository as any)).toBe(scenario.tip);
    await assertOutputs(repository);
    vi.restoreAllMocks(); vi.unstubAllEnvs();
  });
  await withRepository(referenceDirectory, async (repository) => {
    const run = writer(repository, 0, atE(referenceDirectory), scenario);
    await run.finalize(scenario.tip);
    expect(run.sessions).toEqual([]);
    expect(run.errors).not.toHaveBeenCalled();
    expect(await indexedBlock(repository as any)).toBe(scenario.tip);
    await assertOutputs(repository);
    vi.restoreAllMocks(); vi.unstubAllEnvs();
  });
  const comparisonEvidence = scenario.deepRoute ? precisionEvidence(directory) : pinned;
  for (const [name, suffix] of [['P', ''], ['e', '-at-e']] as const) {
    results[name] = runTool({ privateDirectory: `${privateDirectory}${suffix}`, referenceDirectory: `${referenceDirectory}${suffix}`,
      out: join(directory, `receipt-${name}.json`), session: scenario.session, startup: STARTUP, evidence: comparisonEvidence });
    if (scenario === ordinary && process.env.OFFLINE_COMPARE_EVIDENCE_DIR && results[name].receipt) {
      writeFileSync(join(process.env.OFFLINE_COMPARE_EVIDENCE_DIR, `session-receipt-${name}.json`), `${JSON.stringify(results[name].receipt, null, 2)}\n`);
    }
  }
  return results;
}

describe('offline comparison of a genuine backlog session against the serial drain', () => {
  const results = {} as Record<'P' | 'e', { status: number | null; receipt: Record<string, any> | null }>;

  beforeAll(async () => {
    expect(RELEASE, 'OFFLINE_COMPARE_RELEASE must name the release root (use run-tests.sh)').not.toBe('');
    root = scratch('session');
    // The live writer's pinned evidence: the fixture's account-creation and Burn seed files, and the campaign archive.
    const text = JSON.stringify({ schema: 'pi-historical-burn-campaign-prefix-v1', genesisHash: SORA_MAINNET_GENESIS_HASH,
      policyHash: admission.policy.policyHash, admissionDigest, ...evidence.campaign.activity, startParentHash: evidence.campaign.startParentHash,
      throughHash: evidence.campaign.throughHash, sourceSha256: 'e'.repeat(64) });
    const campaignPath = join(root, 'tonswap-campaign.json');
    writeFileSync(campaignPath, text, { mode: 0o644 });
    campaign = { ...evidence.campaign, sha256: createHash('sha256').update(text).digest('hex') };
    pinned = { env: { ...evidence.env, PUBLIC_TONSWAP_CAMPAIGN_PATH: campaignPath, PUBLIC_TONSWAP_CAMPAIGN_SHA256: campaign.sha256 },
      rootInodes: [String(statSync(campaignPath).ino)] };
    const base = join(root, 'base');
    createDatabase(base);
    const seed = await seededRepository();
    const rows: IndexerDocument[] = [];
    for (const collection of INDEXER_COLLECTIONS) rows.push(...await seed.list(collection));
    // A deployed writer's heartbeat, which both copies inherit (these writers are driven without start()).
    rows.push(createPersistedWorkerStatusDocument({ lifecycle: 'running', startupComplete: true, latestFinalizedBlock: BASE,
      latestIndexedBlock: BASE, lag: 0, lastSuccessfulIndexTimestamp: 1_792_939_560, lastError: null, lastErrorTimestamp: null }, 1_792_939_560));
    await withRepository(base, async (repository) => { await repository.upsertMany(rows); });
    Object.assign(results, await runSession(root, ordinary));
  }, HEAVY_TIMEOUT_MS * 3);

  it.each(['P', 'e'] as const)('finds every per-block row identical and only catch-up samples different at %s', (name) => {
    const { status, receipt } = results[name];
    expect(status, JSON.stringify(receipt?.error ?? receipt?.unexplained?.details?.slice(0, 4))).toBe(0);
    expect(receipt!.verdicts).toEqual({ historyIdentical: true, requiredIdentical: true });
    expect(receipt!.checkpoint.height).toBe(name === 'P' ? P : SESSION.end);
    const groups = receipt!.requiredIdenticalEvidence.historyGroups;
    for (const group of ['historyElements', 'accountTransactions', 'networkBlockRows', 'statsCursor', 'hourlyHistoryTargets']) {
      expect(groups[group].private, group).toBeGreaterThan(0);
      expect(groups[group].identicalBytes + groups[group].encodingOnly, group).toBe(groups[group].private);
    }
    // The hour (and UTC day) that closed inside the session was closed in a block transaction on both sides.
    expect(receipt!.requiredIdenticalEvidence.hourlyCloses.closedOnBoth).toBeGreaterThan(0);
    expect(receipt!.requiredIdenticalEvidence.hourlyCloses.closeFieldsIdentical).toBe(receipt!.requiredIdenticalEvidence.hourlyCloses.closedOnBoth);
    // Two boundaries: the first closed the seven base targets, the midnight one also the target it selected, and
    // rewrote the catalogue. Every close is the one the release's boundary writer builds from its own evidence.
    expect(receipt!.requiredIdenticalEvidence.hourlyCloses.mandatory).toEqual({ boundaries: 2, rowsChecked: 15, replayed: 30 });
    // Every published price and pool liquidity follows from the registered assets and the published reserves.
    expect(receipt!.requiredIdenticalEvidence.coreCoherence.fromSources).toEqual({ private: { assets: 3, pools: 2, priced: 3 },
      reference: { assets: 3, pools: 2, priced: 3 } });
    for (const family of Object.keys(receipt!.allowlisted.byFamily)) expect(family).toMatch(FAMILIES);
    expect(Object.keys(receipt!.allowlisted.byFamily)).toEqual(expect.arrayContaining(['assetSnapshots:BLOCK', 'orderBookSnapshots:BLOCK',
      'networkSnapshots:DEFAULT']));
    expect(receipt!.windows.find((window: { name: string }) => window.name === 'startup').closingBlock).toBe(STARTUP.end);
    // The receipt measures its own memory: peaks over every check against the limits that stop a run, and the process's
    // peak resident set.
    const memory = receipt!.timing.memory;
    expect(memory.checks).toBeGreaterThan(0);
    expect(memory.rssBytes).toBeGreaterThan(0);
    expect(memory.heapUsedBytes).toBeGreaterThan(0);
    expect(memory.heapPlusExternalBytes).toBeGreaterThanOrEqual(memory.heapUsedBytes);
    expect(memory.heapPlusExternalBytes).toBeLessThan(memory.heapCapBytes);
    expect(memory.retainedBytes).toBeLessThanOrEqual(memory.maxRetainedBytes);
    expect(receipt!.process.maxRssBytes).toBeGreaterThanOrEqual(memory.rssBytes);
  }, HEAVY_TIMEOUT_MS);

  it.each([
    ['quiet mid-hour session with later pools, book and streaming refresh', {
      session: { start: at(23), end: at(43) }, tip: at(83), quiet: true, lateMarkets: true, streamAt: at(83),
    }],
    ['busy session ending at midnight with 12- and 13-leg price routes', {
      session: { start: at(51), end: at(70) }, tip: at(78), deepRoute: true,
    }],
  ] as const)('accepts a %s at P and e', async (_name, scenario) => {
    const directory = scratch('session-variant');
    try {
      const runs = await runSession(directory, scenario);
      for (const [name, result] of Object.entries(runs)) {
        const receipt = result.receipt!;
        expect(result.status, JSON.stringify(receipt?.error ?? receipt?.unexplained?.details?.slice(0, 8))).toBe(0);
        expect(receipt.checkpoint.height).toBe(name === 'P' ? scenario.tip : scenario.session.end);
        expect(receipt.verdicts).toEqual({ historyIdentical: true, requiredIdentical: true });
        expect(receipt.restartHistories.surviving).toBeGreaterThan(0);
      }
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }, HEAVY_TIMEOUT_MS * 3);

  it('measures exactly the chart BLOCK samples each catch-up window lacks', () => {
    const { receipt } = results.P;
    for (const [name, window] of [['session', SESSION], ['startup', STARTUP]] as const) {
      const expected = expectedBlockRows(window);
      for (const [collection, entities] of [['assetSnapshots', 3], ['poolSnapshots', 2], ['orderBookSnapshots', 1]] as const) {
        const family = receipt!.measurement[name][`${collection}:BLOCK`];
        const heights = (state: 'onlyReference' | 'onlyPrivate') => (family?.buckets ?? [])
          .filter((bucket: Record<string, number>) => bucket[state] > 0).map((bucket: { bucket: number }) => bucket.bucket);
        expect(heights('onlyReference'), `${name} ${collection}`).toEqual(expected.onlyReference);
        expect(heights('onlyPrivate'), `${name} ${collection}`).toEqual(expected.onlyPrivate);
        expect(family?.onlyReference ?? 0).toBe(expected.onlyReference.length * entities);
        expect(family?.onlyPrivate ?? 0).toBe(expected.onlyPrivate.length * entities);
        expect(family?.differing ?? 0).toBe(0);
      }
    }
  }, HEAVY_TIMEOUT_MS);

  it('measures the day opens the midnight session moved, from each side\'s own sources', () => {
    const { receipt } = results.P;
    expect(receipt!.measurement.session['orderBooks:orderBookDayOpen']).toMatchObject({ differing: 1 });
    expect(receipt!.measurement.session['assets:assetDayOpen'].differing).toBeGreaterThan(0);
    expect(Object.keys(receipt!.measurement.session['networkSnapshots:DEFAULT'].fields)).toEqual(expect.arrayContaining(['data.liquidityUSD']));
    expect(receipt!.consistency.differingDocumentIndexKeys.mismatches).toBe(0);
    expect(receipt!.consistency.coreReconciliation.private.holds).toBe(true);
    expect(receipt!.consistency.coreReconciliation.reference.holds).toBe(true);
  }, HEAVY_TIMEOUT_MS);
});
