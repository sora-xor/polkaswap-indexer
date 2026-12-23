import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { encodeAddress } from '@polkadot/util-crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ATTACKER_ACCOUNT, RECOVERY_CHECKPOINT } from '../src/burn-recovery.js';
import { readConfig } from '../src/config.js';
import type { KasumiTransferReceipt } from '../src/kasumi-admission.js';
import { PRE_FORK_HISTORY_HOLD_CHECKPOINT } from '../src/recovery-hold.js';
import { metrics } from '../src/metrics.js';
import { MemoryRepository } from '../src/repository/memory.js';
import { INDEXER_COLLECTIONS, type IndexerDocument } from '../src/repository/types.js';
import { SORA_MAINNET_GENESIS_HASH } from '../src/soraIdentity.js';
import {
  STATS_ADMISSION_ID, STATS_CURSOR_ID, STATS_RECONCILIATION_ID, indexerCapabilities, requireStatsRecoveryState,
  statsEvidenceDigest, type StatsRecoveryAdmission,
} from '../src/stats-recovery.js';
import { ChainIndexer } from '../src/worker/chain.js';

/**
 * Finalized-backlog switch-over in canonical Stats mode. The drain, `indexFetchedBlock`, the rolling
 * windows and the Stats write guard are real. Chain reads (blocks, finalized heads, exact valuation
 * state) are synthetic, and the complete refresh is a recorded no-op except in the core-readiness
 * test. Synthetic fixture rows are not qualification evidence.
 */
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
/** The admitted Stats storage: a verified Kasumi transfer of `admission.databasePath` (synthetic receipt, not evidence). */
const KASUMI_PATH = '/isolated/stats-kasumi';
const kasumiTransfer: KasumiTransferReceipt = { schema: 'pi-kasumi-verified-transfer-v1', sourcePath: admission.databasePath,
  destinationPath: KASUMI_PATH, databaseId: '01'.repeat(16), admissionDigest: statsEvidenceDigest(admission), rows: 1,
  sourceDigest: 'd'.repeat(64), destinationDigest: 'd'.repeat(64) };
const THRESHOLD = 8;
const BATCH = 5;
const AGGREGATE_TYPES = ['DAY', 'DEFAULT', 'HOUR', 'MONTH'];
const at = (offset: number) => prefix.block + offset;
const hashFor = (height: number): string => height === prefix.block ? prefix.hash
  : height === RECOVERY_CHECKPOINT.block ? RECOVERY_CHECKPOINT.hash
    : height === admission.policy.postForkAnchor.block ? admission.policy.postForkAnchor.hash
      : hash(0x1000_0000 + height);
const timeFor = (height: number) => prefix.timestamp + (height - prefix.block) * 6;
const fetchedBlock = (height: number) => ({ requestedHash: hashFor(height), timestamp: timeFor(height), events: [],
  signedBlock: { block: { extrinsics: [], header: { number: { toNumber: () => height },
    hash: { toString: () => hashFor(height) }, parentHash: { toString: () => hashFor(height - 1) } } } } });
const exactState = (height: number) => ({ blockHeight: height, blockHash: hashFor(height), assets: new Map(), pools: new Map(),
  prices: new Map(), orderBookLiquidityComplete: false, networkLiquidityStats: { liquidityUSD: '0', poolLiquidityUSD: '0',
    orderBookLiquidityUSD: '0', activePools: 0, activeOrderBooks: 0, listedAssets: 0 } });
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_item, index) => from + index);
const XOR = '0x0200000000000000000000000000000000000000000000000000000000000000';
const eventRecord = (section: string, method: string, data: Record<string, unknown>, extrinsicIndex = 0) => ({
  phase: { isApplyExtrinsic: true, asApplyExtrinsic: { toNumber: () => extrinsicIndex } },
  event: { section, method,
    data: { toArray: () => Object.values(data).map((value) => ({ toJSON: () => value, toString: () => String(value ?? '') })) },
    meta: { fields: Object.keys(data).map((name) => ({ name: { isSome: true, unwrap: () => ({ toString: () => name }) } })) } },
});
/** Synthetic SORA (SS58 prefix 69) accounts; recovery mode decodes every touched account. */
const ss58 = (byte: number) => encodeAddress(new Uint8Array(32).fill(byte), 69);
/** Every third block carries a signed XOR transfer, its fee and the recipient's account creation. */
const activeBlock = (height: number) => {
  const block = fetchedBlock(height);
  if ((height - prefix.block) % 3 !== 0) return block;
  const sender = ss58(0xa1), recipient = ss58(0xb0 + ((height - prefix.block) / 3) % 3);
  const extrinsic = { isSigned: true, signer: { toString: () => sender }, hash: { toString: () => hash(0x2000_0000 + height) },
    method: { section: 'assets', method: 'transfer', args: [XOR, recipient, '1000000000000000000'],
      meta: { args: [{ name: 'assetId' }, { name: 'to' }, { name: 'amount' }] } } };
  return { ...block, events: [eventRecord('system', 'NewAccount', { account: recipient }),
    eventRecord('xorFee', 'FeeWithdrawn', { who: sender, amount: '7000000000000000' })],
  signedBlock: { block: { ...block.signedBlock.block, extrinsics: [extrinsic] } } };
};

/** An admitted Stats copy at the prefix with its retained 30-day rolling BLOCK horizon. */
async function fixture() {
  const repo = new MemoryRepository();
  const state = { lastIndexedBlock: prefix.block, blockHash: prefix.hash, blockTimestamp: prefix.timestamp,
    genesisHash: SORA_MAINNET_GENESIS_HASH };
  const monthStart = prefix.timestamp - 30 * 86_400;
  const retained = (height: number, timestamp: number): IndexerDocument => ({ collection: 'networkSnapshots',
    id: `block-${height}`, blockHeight: height, timestamp, data: { id: `block-${height}`, type: 'BLOCK', timestamp,
      accounts: 0, transactions: 1, swaps: 0, fees: '7', volumeUSD: '1.00000001', bridgeIncomingTransactions: 0, bridgeOutgoingTransactions: 0 } });
  await repo.upsertMany([
    repair,
    { collection: 'updatesStreams', id: STATS_ADMISSION_ID, blockHeight: prefix.block, timestamp: null,
      data: { id: STATS_ADMISSION_ID, admission, admissionDigest: statsEvidenceDigest(admission) } },
    { collection: 'updatesStreams', id: STATS_CURSOR_ID, blockHeight: prefix.block, timestamp: null,
      data: { id: STATS_CURSOR_ID, admissionDigest: statsEvidenceDigest(admission), block: prefix.block,
        hash: prefix.hash, blockTimestamp: prefix.timestamp, entitlementsReady: false } },
    { collection: 'updatesStreams', id: 'chainState', blockHeight: prefix.block, timestamp: prefix.timestamp,
      data: { id: 'chainState', block: prefix.block, data: JSON.stringify(state) } },
    retained(prefix.block - 3, monthStart - 1), retained(prefix.block - 2, monthStart + 1),
    retained(prefix.block - 1, prefix.timestamp - 6), retained(prefix.block, prefix.timestamp),
  ]);
  return repo;
}

type IndexCall = { block: number; refresh?: boolean; windows?: unknown; flush?: boolean; retire?: boolean; parentState?: number };

/** No connection is started; the real drain runs against synthetic finalized heads. `null` leaves the threshold unset. */
async function setup(head: number, threshold: number | null = THRESHOLD) {
  const repo = await fixture();
  const worker = new ChainIndexer({ ...readConfig(), storageEngine: 'kasumi', kasumiPath: KASUMI_PATH, kasumiTransfer,
    chainStartBlock: prefix.block + 1, statsRecoveryAdmission: admission, burnRecoveryPolicy: admission.policy,
    chainBatchSize: BATCH, snapshotIntervalBlocks: 25, finalizedCatchupPrefetchConcurrency: 4,
    statsBacklogThresholdBlocks: threshold ?? undefined }, repo) as any;
  worker.observedGenesisHash = SORA_MAINNET_GENESIS_HASH;
  worker.api = {};
  worker.pendingFinalizedBlock = head;
  const chain = { head, failFetch: new Set<number>(), blockFor: fetchedBlock as (height: number) => unknown,
    afterCommit: (_block: number): unknown => undefined };
  vi.spyOn(worker, 'fetchBlockByNumber').mockImplementation(async (height: unknown) => {
    if (chain.failFetch.delete(Number(height))) throw new Error(`archive unavailable at ${height}`);
    return chain.blockFor(Number(height));
  });
  const poll = vi.spyOn(worker, 'getIndexableFinalizedBlock').mockImplementation(async () => chain.head);
  vi.spyOn(worker, 'loadHistoricalValuationBaseline').mockImplementation(async (height: unknown) => exactState(Number(height)));
  const windows = vi.spyOn(worker, 'initializeNetworkBackfillWindows');
  const refresh = vi.spyOn(worker, 'refreshDerivedState').mockResolvedValue(undefined);
  const retry = vi.spyOn(worker, 'scheduleFinalizedHeadRetry').mockImplementation(() => undefined);
  const calls: IndexCall[] = [];
  const index = worker.indexFetchedBlock.bind(worker);
  vi.spyOn(worker, 'indexFetchedBlock').mockImplementation(async (fetched: any, options: any = {}) => {
    const block = fetched.signedBlock.block.header.number.toNumber();
    calls.push({ block, refresh: options.refreshDerivedState, windows: options.networkAggregateWindows,
      flush: options.flushNetworkAggregates, retire: options.retireExpiredNetworkBlocks,
      parentState: options.historicalValuationState?.blockHeight });
    await index(fetched, options);
    await chain.afterCommit(block);
  });
  // The guard forwards each validated block transaction to the backend as one upsertMany.
  const commits: IndexerDocument[][] = [];
  const upsertMany = repo.upsertMany.bind(repo);
  vi.spyOn(repo, 'upsertMany').mockImplementation(async (rows: IndexerDocument[]) => {
    if (rows.some((row) => row.id === STATS_CURSOR_ID)) commits.push(rows);
    return upsertMany(rows);
  });
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  return { repo, worker, chain, poll, windows, refresh, retry, calls, commits, error };
}

const indexedBlock = async (repo: MemoryRepository) => (await requireStatsRecoveryState(repo, admission)).lastIndexedBlock;
const aggregateRows = async (repo: MemoryRepository) =>
  (await repo.list('networkSnapshots')).filter((row) => row.data.type !== 'BLOCK');
const flushedBlocks = (calls: IndexCall[]) => calls.filter((call) => call.flush).map((call) => call.block);

afterEach(() => vi.restoreAllMocks());

describe('Stats finalized backlog switch-over', () => {
  it('compares the pending backlog strictly with the threshold, only in Stats mode and only when enabled', async () => {
    const { worker } = await setup(at(THRESHOLD));
    expect(worker.exceedsStatsBacklogThreshold(at(1))).toBe(false);
    worker.pendingFinalizedBlock = at(THRESHOLD + 1);
    expect(worker.exceedsStatsBacklogThreshold(at(1))).toBe(true);
    expect(worker.exceedsStatsBacklogThreshold(at(2))).toBe(false);
    for (const threshold of [0, null]) {
      const disabled = (await setup(at(1_000), threshold)).worker;
      expect(disabled.exceedsStatsBacklogThreshold(at(1))).toBe(false);
    }
    const ordinary = new ChainIndexer({ ...readConfig(), statsBacklogThresholdBlocks: 1 }, new MemoryRepository()) as any;
    ordinary.pendingFinalizedBlock = 1_000;
    expect(ordinary.exceedsStatsBacklogThreshold(1)).toBe(false);
  });

  it('keeps one serial complete refresh per block while the backlog is within the threshold', async () => {
    const { repo, worker, windows, refresh, calls } = await setup(at(THRESHOLD));
    await worker.drainFinalizedHeads();
    expect(windows).not.toHaveBeenCalled();
    expect(calls.map((call) => call.block)).toEqual(range(at(1), at(THRESHOLD)));
    expect(calls.every((call) => call.refresh === undefined && call.windows === undefined)).toBe(true);
    expect(refresh.mock.calls).toEqual(range(at(1), at(THRESHOLD)).map((block) =>
      [block, timeFor(block), block % 25 === 0, true]));
    expect(await indexedBlock(repo)).toBe(at(THRESHOLD));
  });

  it('drains a larger backlog with backfill semantics, refreshes the core once, then returns to serial refreshes', async () => {
    const target = at(THRESHOLD + 22);
    const { repo, worker, chain, windows, refresh, retry, calls, commits } = await setup(target);
    await worker.drainFinalizedHeads();

    // Startup backfill semantics: rolling windows rebuilt once from the stored rows, no per-block refresh.
    expect(windows.mock.calls).toEqual([[prefix.block]]);
    expect(calls.map((call) => call.block)).toEqual(range(at(1), target));
    const sharedWindows = calls[0]!.windows;
    expect(Array.isArray(sharedWindows)).toBe(true);
    for (const call of calls) {
      expect(call).toMatchObject({ refresh: false, windows: sharedWindows, flush: call.block === target,
        retire: call.block === target || call.block % BATCH === 0, parentState: call.block - 1 });
    }
    // One startup maintenance refresh with snapshots and forced reconciliation, at the drained head.
    expect(refresh.mock.calls).toEqual([[target, timeFor(target), true, true]]);
    expect(retry).not.toHaveBeenCalled();

    // Each block committed alone with its checkpoint, cursor, invalidated core marker and BLOCK row.
    expect(commits.map((rows) => rows.find((row) => row.id === STATS_CURSOR_ID)!.data.block)).toEqual(range(at(1), target));
    for (const rows of commits) {
      const block = Number(rows.find((row) => row.id === STATS_CURSOR_ID)!.data.block);
      expect(rows.filter((row) => row.id === 'chainState')).toHaveLength(1);
      expect(rows.find((row) => row.id === STATS_RECONCILIATION_ID)?.data).toMatchObject({ ready: false, block, hash: hashFor(block) });
      expect(rows.find((row) => row.id === `block-${block}`)?.data.accountCreationEvents)
        .toMatchObject({ blockHash: hashFor(block), parentHash: hashFor(block - 1) });
      const aggregates = rows.filter((row) => row.collection === 'networkSnapshots' && row.data.type !== 'BLOCK');
      expect(aggregates.map((row) => row.data.type).sort()).toEqual(block === target ? AGGREGATE_TYPES : []);
    }
    expect(await indexedBlock(repo)).toBe(target);
    expect((await repo.get('updatesStreams', STATS_CURSOR_ID))?.data.publicBurnActivity)
      .toMatchObject({ startBlock: at(1), throughBlock: target, throughTimestamp: timeFor(target), burnCount: 0 });
    const flushed = await aggregateRows(repo);
    expect(flushed.map((row) => row.data.type).sort()).toEqual(AGGREGATE_TYPES);
    expect(flushed.every((row) => row.blockHeight === target && row.data.accounts === null)).toBe(true);
    // Rolling totals continue the retained rows still inside each window, not only this session's blocks.
    for (const row of flushed) expect(row.data).toMatchObject({ transactions: 2, fees: '14' });
    for (const collection of ['accountMeta', 'accountPointSystems', 'xorBurns', 'referrerRewards'] as const) {
      expect(await repo.list(collection)).toEqual([]);
    }

    // Caught up: later blocks go back to one serial complete refresh each.
    chain.head = target + 2;
    worker.pendingFinalizedBlock = target + 2;
    await worker.drainFinalizedHeads();
    expect(windows).toHaveBeenCalledTimes(1);
    expect(calls.slice(-2)).toEqual([target + 1, target + 2].map((block) =>
      ({ block, refresh: undefined, windows: undefined, flush: undefined, retire: undefined, parentState: block - 1 })));
    expect(refresh.mock.calls.slice(1)).toEqual([target + 1, target + 2].map((block) =>
      [block, timeFor(block), block % 25 === 0, true]));
    expect(await indexedBlock(repo)).toBe(target + 2);
  });

  it('writes the same per-block rows as the serial path for the same finalized blocks', async () => {
    // chainState's envelope timestamp is the write wall clock, not an indexed value.
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 10, 16, 12));
    const serial = await setup(at(20), 0);
    const session = await setup(at(20));
    serial.chain.blockFor = session.chain.blockFor = activeBlock;
    await serial.worker.drainFinalizedHeads();
    await session.worker.drainFinalizedHeads();
    expect(serial.windows).not.toHaveBeenCalled();
    expect(session.windows).toHaveBeenCalledTimes(1);
    expect([serial.error.mock.calls, session.error.mock.calls]).toEqual([[], []]);

    // Only the documented session rows differ: rolling aggregates and the marker's random generation.
    const comparable = (row: IndexerDocument) => row.collection === 'networkSnapshots' && row.data.type !== 'BLOCK' ? null
      : row.id === STATS_RECONCILIATION_ID ? { ...row, data: { ...row.data, generation: null } } : row;
    const counts: Record<string, number> = {};
    for (const collection of INDEXER_COLLECTIONS) {
      const rows = async (repo: MemoryRepository) => (await repo.list(collection)).map(comparable)
        .filter((row): row is IndexerDocument => row !== null).sort((a, b) => a.id < b.id ? -1 : 1);
      const [left, right] = await Promise.all([rows(serial.repo), rows(session.repo)]);
      expect(isDeepStrictEqual(left, right), collection).toBe(true);
      if (left.length) counts[collection] = left.length;
    }
    // Six transfers (each with two account transactions), four accounts, the retained and new BLOCK rows,
    // and the admission, repair, cursor, chainState and marker streams.
    expect(counts).toEqual({ accounts: 4, accountTransactions: 12, historyElements: 6, networkSnapshots: 24, updatesStreams: 5 });
    expect((await session.repo.get('networkSnapshots', `block-${at(3)}`))?.data).toMatchObject({ transactions: 1,
      fees: '7000000000000000', accountCreationEvents: { count: 1, blockHash: hashFor(at(3)) } });
    expect((await session.repo.get('updatesStreams', STATS_CURSOR_ID))?.data).toMatchObject({ block: at(20), hash: hashFor(at(20)) });
  });

  it('extends the session to blocks finalized meanwhile and closes it once at the head', async () => {
    const { repo, worker, chain, poll, windows, refresh, calls } = await setup(at(12));
    chain.afterCommit = (block) => {
      if (block !== at(6)) return;
      // A subscription head arrives mid-session; the archive-polled head moves further.
      worker.pendingFinalizedBlock = at(20);
      chain.head = at(23);
    };
    await worker.drainFinalizedHeads();
    expect(windows).toHaveBeenCalledTimes(1);
    expect(calls.map((call) => call.block)).toEqual(range(at(1), at(23)));
    expect(calls.every((call) => call.refresh === false && call.windows === calls[0]!.windows)).toBe(true);
    // The first target (12) was extended before it was reached; each reached target flushes.
    expect(flushedBlocks(calls)).toEqual([at(20), at(23)]);
    expect(poll).toHaveBeenCalledTimes(2);
    expect(refresh.mock.calls).toEqual([[at(23), timeFor(at(23)), true, true]]);
    expect(await indexedBlock(repo)).toBe(at(23));
    expect((await aggregateRows(repo)).every((row) => row.blockHeight === at(23))).toBe(true);
  });

  it('stops a failed session after its last commit, publishes that checkpoint and retries with a new session from the stored rows', async () => {
    const { repo, worker, chain, windows, refresh, retry, calls, error } = await setup(at(24));
    chain.failFetch.add(at(14));
    await worker.drainFinalizedHeads();
    expect(calls.map((call) => call.block)).toEqual(range(at(1), at(12)));
    expect(await indexedBlock(repo)).toBe(at(12));
    expect((await repo.get('updatesStreams', STATS_RECONCILIATION_ID))?.data).toMatchObject({ ready: false, block: at(12) });
    // The committed checkpoint is published with the closing snapshots while the failing block waits for its retry.
    expect(refresh.mock.calls).toEqual([[at(12), timeFor(at(12)), true, true]]);
    expect(worker.statsCoreRefreshOwed).toBeNull();
    expect(retry).toHaveBeenCalledTimes(1);
    expect(worker.lastError).toBe(`archive unavailable at ${at(14)}`);
    expect(error).toHaveBeenCalledWith(`Failed to index finalized block ${at(13)}`, expect.any(Error));
    expect(await aggregateRows(repo)).toEqual([]);

    await worker.drainFinalizedHeads();
    expect(windows.mock.calls).toEqual([[prefix.block], [at(12)]]);
    expect(calls.slice(12).map((call) => call.block)).toEqual(range(at(13), at(24)));
    expect(calls.slice(12).every((call) => call.refresh === false && call.windows !== calls[0]!.windows)).toBe(true);
    expect(flushedBlocks(calls)).toEqual([at(24)]);
    expect(refresh.mock.calls).toEqual([[at(12), timeFor(at(12)), true, true], [at(24), timeFor(at(24)), true, true]]);
    expect(await indexedBlock(repo)).toBe(at(24));
    expect((await aggregateRows(repo)).map((row) => row.data.type).sort()).toEqual(AGGREGATE_TYPES);
  });

  it('returns between blocks without the closing refresh when the worker stops', async () => {
    const { repo, worker, chain, refresh, retry, calls } = await setup(at(20));
    let stopping = false;
    vi.spyOn(worker, 'isStopping').mockImplementation(() => stopping);
    chain.afterCommit = (block) => { if (block === at(5)) stopping = true; };
    await worker.drainFinalizedHeads();
    expect(calls.map((call) => call.block)).toEqual(range(at(1), at(5)));
    expect(await indexedBlock(repo)).toBe(at(5));
    expect(refresh).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
  });

  it.each(['closing refresh', 'final head read'] as const)(
    'publishes the drained checkpoint after a failed %s even when no later block is indexable', async (failure) => {
      const { repo, worker, poll, refresh, retry, error } = await setup(at(12));
      if (failure === 'closing refresh') refresh.mockRejectedValueOnce(new Error('projection storage timed out'));
      else poll.mockRejectedValueOnce(new Error('archive head unavailable'));
      await worker.drainFinalizedHeads();
      expect(await indexedBlock(repo)).toBe(at(12));
      expect(retry).toHaveBeenCalledTimes(1);
      if (failure === 'closing refresh') {
        expect(refresh).toHaveBeenCalledTimes(1);
        expect(worker.statsCoreRefreshOwed).toEqual({ block: at(12), includeSnapshots: true });
        expect(error).toHaveBeenCalledWith(`Failed to refresh the complete Stats core at SORA block ${at(12)}`, expect.any(Error));
        // The retry has no block to index, yet still publishes the core at the unchanged checkpoint.
        await worker.drainFinalizedHeads();
      } else {
        // The committed session is published at once; only the head read waits for the retry.
        expect(error).toHaveBeenCalledWith(`Failed to index finalized block ${at(13)}`, expect.any(Error));
      }
      expect(refresh.mock.calls.at(-1)).toEqual([at(12), timeFor(at(12)), true, true]);
      expect(worker.statsCoreRefreshOwed).toBeNull();
      expect(retry).toHaveBeenCalledTimes(1);
      const calls = refresh.mock.calls.length;
      await worker.drainFinalizedHeads();
      expect(refresh).toHaveBeenCalledTimes(calls);
    });

  it('carries the owed closing snapshots into the next serial block, whose refresh publishes the core', async () => {
    const { repo, worker, chain, refresh, retry } = await setup(at(12));
    refresh.mockRejectedValueOnce(new Error('projection storage timed out'));
    await worker.drainFinalizedHeads();
    expect(retry).toHaveBeenCalledTimes(1);

    chain.head = at(13);
    worker.pendingFinalizedBlock = at(13);
    await worker.drainFinalizedHeads();
    // at(13) is not a snapshot block, but its refresh takes over the snapshots the failed closing refresh owed.
    expect(at(13) % 25).not.toBe(0);
    expect(refresh.mock.calls).toEqual([[at(12), timeFor(at(12)), true, true], [at(13), timeFor(at(13)), true, true]]);
    expect(worker.statsCoreRefreshOwed).toBeNull();
    expect(await indexedBlock(repo)).toBe(at(13));
  });

  it('keeps owing the core when the closing refresh and the next serial refresh both fail at a static head', async () => {
    const { repo, worker, chain, refresh, retry, error } = await setup(at(12));
    refresh.mockRejectedValueOnce(new Error('closing refresh timed out'));
    await worker.drainFinalizedHeads();
    chain.head = at(13);
    worker.pendingFinalizedBlock = at(13);
    refresh.mockRejectedValueOnce(new Error('serial refresh timed out'));
    await worker.drainFinalizedHeads();
    expect(await indexedBlock(repo)).toBe(at(13));
    expect(worker.statsCoreRefreshOwed).toEqual({ block: at(13), includeSnapshots: true });
    expect(error).toHaveBeenCalledWith(`Failed to index finalized block ${at(13)}`, expect.any(Error));
    expect(retry).toHaveBeenCalledTimes(2);

    // The archive stays at at(13): the retry publishes that checkpoint with the carried snapshots.
    await worker.drainFinalizedHeads();
    expect(refresh.mock.calls).toEqual([[at(12), timeFor(at(12)), true, true], [at(13), timeFor(at(13)), true, true],
      [at(13), timeFor(at(13)), true, true]]);
    expect(worker.statsCoreRefreshOwed).toBeNull();
    const calls = refresh.mock.calls.length;
    await worker.drainFinalizedHeads();
    expect(refresh).toHaveBeenCalledTimes(calls);
  });

  it('publishes the last committed checkpoint once while a later block keeps failing', async () => {
    const { repo, worker, chain, refresh, retry, calls } = await setup(at(20));
    chain.blockFor = (height) => {
      if (height === at(13)) throw new Error(`settlement read failed at ${height}`);
      return fetchedBlock(height);
    };
    await worker.drainFinalizedHeads();
    expect(calls.map((call) => call.block)).toEqual(range(at(1), at(12)));
    expect(refresh.mock.calls).toEqual([[at(12), timeFor(at(12)), true, true]]);
    // The remaining backlog is within the threshold: serial retries keep failing without repeating the publication.
    for (let attempt = 0; attempt < 3; attempt += 1) await worker.drainFinalizedHeads();
    expect(await indexedBlock(repo)).toBe(at(12));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(worker.statsCoreRefreshOwed).toBeNull();
    expect(retry).toHaveBeenCalledTimes(4);
  });

  it('publishes a checkpoint whose serial refresh failed before retrying a later block that fails before its commit', async () => {
    const { repo, worker, chain, refresh, error } = await setup(at(1));
    refresh.mockRejectedValueOnce(new Error('serial refresh timed out'));
    await worker.drainFinalizedHeads();
    expect(worker.statsCoreRefreshOwed).toEqual({ block: at(1), includeSnapshots: false });

    chain.head = at(2);
    worker.pendingFinalizedBlock = at(2);
    chain.failFetch.add(at(2));
    await worker.drainFinalizedHeads();
    expect(await indexedBlock(repo)).toBe(at(1));
    expect(error).toHaveBeenCalledWith(`Failed to index finalized block ${at(2)}`, expect.any(Error));
    expect(refresh.mock.calls).toEqual([[at(1), timeFor(at(1)), false, true], [at(1), timeFor(at(1)), false, true]]);
    expect(worker.statsCoreRefreshOwed).toBeNull();
  });

  it('publishes the core at the session bound and continues with a new session while still far behind', async () => {
    const { repo, worker, poll, windows, refresh, calls } = await setup(at(30));
    worker.statsBacklogSessionMaxBlocks = 12;
    await worker.drainFinalizedHeads();
    // Two bounded sessions of 12 blocks, then the remaining 6 blocks are within the threshold and go serially.
    expect(windows.mock.calls).toEqual([[prefix.block], [at(12)]]);
    expect(calls.slice(0, 24).every((call) => call.refresh === false)).toBe(true);
    expect(flushedBlocks(calls)).toEqual([at(12), at(24)]);
    expect(poll).not.toHaveBeenCalled();
    expect(refresh.mock.calls).toEqual([[at(12), timeFor(at(12)), true, true], [at(24), timeFor(at(24)), true, true],
      ...range(at(25), at(30)).map((block) => [block, timeFor(block), block % 25 === 0, true])]);
    expect(await indexedBlock(repo)).toBe(at(30));
    expect(worker.statsCoreRefreshOwed).toBeNull();
  });

  it('waits for the scheduled retry instead of rebuilding the windows on every poll while a block keeps failing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { repo, worker, chain, windows, refresh, retry, calls } = await setup(at(20));
      retry.mockRestore();
      const tasks: Promise<unknown>[] = [];
      vi.spyOn(worker, 'trackBackgroundTask').mockImplementation((task: unknown) => { tasks.push(task as Promise<unknown>); return task; });
      let failing = true;
      chain.blockFor = (height) => {
        if (failing && height === at(9)) throw new Error(`settlement read failed at ${height}`);
        return fetchedBlock(height);
      };
      await worker.drainFinalizedHeads();
      expect([windows.mock.calls.length, refresh.mock.calls.length, await indexedBlock(repo)]).toEqual([1, 1, at(8)]);

      // Polls and head notifications during the five-second backoff do no work.
      for (let poll = 0; poll < 4; poll += 1) await worker.drainFinalizedHeads();
      expect([windows.mock.calls.length, refresh.mock.calls.length, calls.length]).toEqual([1, 1, 8]);

      // The timer's retry starts one new session; at(8) is already published, so a repeated failure publishes nothing.
      await vi.advanceTimersByTimeAsync(5_000);
      await Promise.all(tasks.splice(0));
      expect([windows.mock.calls.length, refresh.mock.calls.length, await indexedBlock(repo)]).toEqual([2, 1, at(8)]);
      for (let poll = 0; poll < 4; poll += 1) await worker.drainFinalizedHeads();
      expect(windows).toHaveBeenCalledTimes(2);

      failing = false;
      await vi.advanceTimersByTimeAsync(5_000);
      await Promise.all(tasks.splice(0));
      expect(await indexedBlock(repo)).toBe(at(20));
      expect(refresh.mock.calls.at(-1)).toEqual([at(20), timeFor(at(20)), true, true]);
      expect(worker.statsCoreRefreshOwed).toBeNull();
      expect(worker.finalizedHeadRetryTimer).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports an active session and a pending core publication through gauges', async () => {
    const { worker, chain, refresh } = await setup(at(12));
    const gauge = (name: string) => Number(metrics.render().match(new RegExp(`^${name} (\\S+)$`, 'm'))?.[1]);
    expect([gauge('indexer_worker_stats_backlog_active'), gauge('indexer_worker_stats_core_refresh_owed')]).toEqual([0, 0]);
    const during: number[][] = [];
    chain.afterCommit = () => { during.push([gauge('indexer_worker_stats_backlog_active'), gauge('indexer_worker_stats_core_refresh_owed')]); };
    refresh.mockRejectedValueOnce(new Error('projection storage timed out'));
    await worker.drainFinalizedHeads();
    expect(during).toEqual(range(at(1), at(12)).map(() => [1, 1]));
    expect([gauge('indexer_worker_stats_backlog_active'), gauge('indexer_worker_stats_core_refresh_owed')]).toEqual([0, 1]);
    await worker.drainFinalizedHeads();
    expect(gauge('indexer_worker_stats_core_refresh_owed')).toBe(0);
  });

  it('writes exactly the rows of a startup backfill, across bucket boundaries and extended targets', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 10, 16, 12));
    const head = at(130);
    const startup = await setup(head, 0);
    const session = await setup(at(70));
    startup.chain.blockFor = session.chain.blockFor = activeBlock;
    await startup.worker.backfill();
    session.chain.afterCommit = (block) => {
      if (block !== at(40)) return;
      session.worker.pendingFinalizedBlock = at(100);
      session.chain.head = head;
    };
    await session.worker.drainFinalizedHeads();
    expect(flushedBlocks(startup.calls)).toEqual([head]);
    expect(flushedBlocks(session.calls)).toEqual([at(100), head]);
    expect(startup.refresh).not.toHaveBeenCalled();
    expect(session.refresh.mock.calls).toEqual([[head, timeFor(head), true, true]]);

    const comparable = (row: IndexerDocument) =>
      row.id === STATS_RECONCILIATION_ID ? { ...row, data: { ...row.data, generation: null } } : row;
    for (const collection of INDEXER_COLLECTIONS) {
      const rows = async (repo: MemoryRepository) => (await repo.list(collection)).map(comparable)
        .sort((a, b) => a.id < b.id ? -1 : 1);
      const [left, right] = await Promise.all([rows(startup.repo), rows(session.repo)]);
      expect(isDeepStrictEqual(left, right), collection).toBe(true);
    }
    // Two closed five-minute buckets plus the open DEFAULT, HOUR, DAY and MONTH rows.
    const aggregates = await aggregateRows(session.repo);
    expect(aggregates.map((row) => row.data.type).sort()).toEqual(['DAY', 'DEFAULT', 'DEFAULT', 'DEFAULT', 'HOUR', 'MONTH']);
    expect(aggregates.filter((row) => row.data.calendarFlows && (row.data.calendarFlows as { complete?: boolean }).complete))
      .toHaveLength(2);
  });

  it('keeps the serial path for any backlog when the switch is disabled', async () => {
    const { repo, worker, windows, refresh, calls } = await setup(at(12), 0);
    await worker.drainFinalizedHeads();
    expect(windows).not.toHaveBeenCalled();
    expect(calls.every((call) => call.windows === undefined && call.refresh === undefined)).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(12);
    expect(await indexedBlock(repo)).toBe(at(12));
  });

  it('publishes the verified core only after the session, at the drained checkpoint', async () => {
    const { repo, worker, chain, refresh } = await setup(at(12));
    refresh.mockRestore();
    vi.spyOn(worker, 'getProjectionQueryAt').mockResolvedValue({});
    vi.spyOn(worker, 'loadAssetStorageDomain').mockResolvedValue({ assetInfos: [], tokenIssuances: [], nativeXorIssuance: 0n,
      assetMetadataAuthoritative: true });
    vi.spyOn(worker, 'loadPoolStorageDomain').mockResolvedValue({ poolProperties: [], poolReserves: [], poolIssuances: [],
      poolReservesAuthoritative: true });
    vi.spyOn(worker, 'loadDerivedStorageDomainWithStatus').mockResolvedValue({ value: { orderBooks: [], orderBookBids: [],
      orderBookAsks: [], orderBookLimitOrders: [] }, refreshed: true, authoritativeForGeneration: true });
    vi.spyOn(worker, 'loadDerivedStorageDomain').mockResolvedValue([]);
    vi.spyOn(worker, 'buildAnalytics').mockResolvedValue({ orderBookActiveReserves: new Map(), network: new Map() });
    const coreReady: boolean[] = [];
    chain.afterCommit = async () => { coreReady.push((await indexerCapabilities(repo, true)).coreViewsReady); };

    await worker.drainFinalizedHeads();
    expect(coreReady).toEqual(range(at(1), at(12)).map(() => false));
    expect((await repo.get('updatesStreams', STATS_RECONCILIATION_ID))?.data)
      .toMatchObject({ ready: true, block: at(12), hash: hashFor(at(12)) });
    expect(await indexerCapabilities(repo, true)).toMatchObject({ coreViewsReady: true, indexedBlock: at(12),
      indexedBlockHash: hashFor(at(12)), entitlementsReady: false, currentViewsReady: false });
    for (const id of ['price', 'apy', 'assetRegistration']) {
      expect((await repo.get('updatesStreams', id))?.blockHeight).toBe(at(12));
    }
  });
});
