import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { readConfig } from '../../../../src/config.js';
import { MemoryRepository } from '../../../../src/repository/memory.js';
import type { IndexerDocument } from '../../../../src/repository/types.js';
import { restrictStatsRecoveryWrites } from '../../../../src/stats-recovery.js';
import { ChainIndexer } from '../../../../src/worker/chain.js';
import { admission } from '../../../../tests/chain-stats-backlog-fixture.js';
import { at, blockRow, BOUNDARY, buildBase, HEAVY_TIMEOUT_MS, heightsBetween, networkAggregate, networkRowsFor, OLDEST, P, runTool, samplesOf, scratch,
  seededPair, SESSION, STREAMED_FROM, streamedClone, streamedRow, timeFor, useEvidence, withRepository, writeEvidence } from './helpers.js';

/**
 * Which seals the release itself makes (buildAnalytics, createNetworkSnapshotDocuments and
 * createCompletedNetworkCalendarDocuments, as refreshDerivedState runs them, chain.ts:9590-9606), and which rows of one
 * writer can therefore stand beside each other. The pairs of synthetic.spec.ts and calendar-month.spec.ts rest on these.
 */
const MONTH = 30 * 86_400;
const liquidity = { liquidityUSD: '0', poolLiquidityUSD: '0', orderBookLiquidityUSD: '0', activePools: 0, activeOrderBooks: 0, listedAssets: 0 };
/** One writer process over a repository: runs a refresh, with the analytics cache or streaming, and returns the rows it sealed. */
function writerProcess(repository: MemoryRepository) {
  const writer: any = new ChainIndexer({ ...readConfig(), snapshotRetentionMode: 'all' }, repository);
  const scoped = restrictStatsRecoveryWrites(repository, admission);
  const retain = writer.retainAnalyticsValueWithinBudget.bind(writer);
  let exhausted = false;
  writer.retainAnalyticsValueWithinBudget = (value: unknown, budget: object, collection: string) =>
    retain(value, exhausted ? { ...budget, maximumBytes: 0 } : budget, collection);
  return async (height: number, timestamp: number, streams = false, rows?: IndexerDocument[]) => {
    exhausted = streams;
    const analytics = await writer.buildAnalytics(timestamp, new Map(), new Map(), [], liquidity, height);
    expect(Boolean(analytics.networkCalendarCache)).toBe(!streams);
    const seals: IndexerDocument[] = await writer.createCompletedNetworkCalendarDocuments(analytics, timestamp, true);
    // (The first pass also submits every calendar the Stats projection already normalized; the repository keeps those rows.)
    const ids = seals.map((row) => row.id), before = await repository.getMany('networkSnapshots', ids);
    await scoped.upsertMany([...rows ?? writer.createNetworkSnapshotDocuments(analytics, height, timestamp, true), ...seals]);
    const after = await repository.getMany('networkSnapshots', ids);
    if (analytics.networkCalendarCache) {
      writer.networkCalendarHistorySealed = true;
      writer.networkCalendarSealedThrough = Math.max(writer.networkCalendarSealedThrough, timestamp);
    }
    return ids.filter((id) => !isDeepStrictEqual(before.get(id)!.data, after.get(id)!.data)).sort();
  };
}
const store = async (repository: MemoryRepository, rows: IndexerDocument[]) => {
  for (let from = 0; from < rows.length; from += 5_000) await repository.upsertMany(rows.slice(from, from + 5_000));
};
const complete = (row: IndexerDocument | null) => (row?.data.calendarFlows as { complete?: boolean } | undefined)?.complete;

const TYPES = ['DEFAULT', 'HOUR', 'DAY', 'MONTH'] as const;

describe('the release seals calendars', () => {
  const repository = new MemoryRepository();
  // The clone's rows: a live writer that streamed from the last sample of the hour two before the restart's own on.
  const clone = networkRowsFor([{ first: at(12), closing: at(11) }]).filter((row) => row.blockHeight! <= at(11));
  const hours = [2, 1].map((offset) => `network-all-HOUR-${BOUNDARY - 3_600 * (offset + 1)}`);
  const day = `network-all-DAY-${BOUNDARY - 86_400}`, hour = `network-all-HOUR-${BOUNDARY - 3_600}`;
  const defaults = [`network-all-DEFAULT-${BOUNDARY - 600}`, `network-all-DEFAULT-${BOUNDARY - 300}`];
  const restore = async () => {
    const stale = (await repository.list('networkSnapshots')).filter((row) => row.id.startsWith('network-all-')).map((row) => row.id);
    await repository.deleteMany('networkSnapshots', stale);
    await store(repository, streamedClone(clone));
  };
  const state = async (id: string) => complete(await repository.get('networkSnapshots', id));
  beforeAll(async () => { await store(repository, heightsBetween(OLDEST, P).map((height) => blockRow(height))); }, HEAVY_TIMEOUT_MS);

  it('completes every retained HOUR and DAY with the first cached refresh of a process, so it never seals a later one alone', async () => {
    // The live writer restarted at its tip at(11) and then sampled serially: whichever of its refreshes is the first that
    // holds its calendar cache completes both hours, and no earlier (streamed) one completed any row.
    const refreshes = [at(11), at(25), at(50), at(75), P];
    for (const first of [...refreshes, Infinity]) {
      await restore();
      const refresh = writerProcess(repository);
      for (const height of refreshes) {
        const seals = await refresh(height, timeFor(height), height < first);
        if (height < first) {
          expect(seals, `${first} ${height}`).toEqual([]);
          for (const id of [...hours, hour, day, ...defaults]) expect(await state(id), `${first} ${height} ${id}`).toBeUndefined();
        } else if (height === first) expect(seals, `${first}`).toEqual(expect.arrayContaining(hours));
      }
      // No schedule leaves a completed DAY, HOUR or DEFAULT of these refreshes beside an unsealed hour before them.
      const sealed = [hour, day, ...defaults];
      const later = await Promise.all(sealed.map(state)), earlier = await Promise.all(hours.map(state));
      expect(earlier, `${first}`).toEqual(first === Infinity ? [undefined, undefined] : [true, true]);
      if (first === Infinity) expect(later).toEqual([undefined, undefined, undefined, undefined]);
      else expect(later.slice(0, 2), `${first}`).toEqual([true, true]);
    }
  }, HEAVY_TIMEOUT_MS);

  it('completes exactly the two unsealed hours of the streamed clone at a restart that holds its cache', async () => {
    await restore();
    const restarted = writerProcess(repository);
    const seals = await restarted(at(28), timeFor(at(28)));
    expect(seals.filter((id) => !id.includes('-DEFAULT-'))).toEqual([...hours].sort());
    for (const id of hours) {
      const row = await repository.get('networkSnapshots', id);
      // The row keeps its sample's stamp. A calendar it never had is appended, in the serializer's field order.
      expect(row!.blockHeight).toBe(clone.find((item) => item.id === id)!.blockHeight);
      expect(Object.keys(row!.data).at(-1)).toBe('calendarFlows');
      expect(Object.keys(row!.data.calendarFlows as object)).toEqual(['version', 'bucketStart', 'bucketEnd', 'throughBlock', 'throughTimestamp', 'complete',
        'accounts', 'transactions', 'fees', 'volumeUSD', 'swaps', 'bridgeIncomingTransactions', 'bridgeOutgoingTransactions', 'accountCountAvailable']);
      expect(row!.data.calendarFlows).toMatchObject({ complete: true, accounts: null, accountCountAvailable: false });
    }
    // A second restart finds nothing to change.
    expect(await writerProcess(repository)(at(28), timeFor(at(28)))).toEqual([]);
  }, HEAVY_TIMEOUT_MS);

  it('completes a MONTH only from a cache loaded before its last ten minutes and kept since', async () => {
    const repository = new MemoryRepository();
    const boundary = 1_793_664_000, spacing = 600, first = 1_000_000, start = boundary - 33 * 86_400 - 300;
    const time = (height: number) => start + (height - first) * spacing;
    const height = (timestamp: number) => first + Math.ceil((timestamp - start) / spacing);
    await store(repository, heightsBetween(first, height(boundary + 7_200)).map((item): IndexerDocument => ({ ...blockRow(item), timestamp: time(item),
      data: { ...blockRow(item).data, timestamp: time(item) } })));
    const month = `network-all-MONTH-${boundary - MONTH}`;
    for (const [refreshes, expected] of [
      // A long-running live writer: cached before the boundary, updated incrementally over it.
      [[[-86_400], [-600], [1_200]], true],
      [[[-600], [1_200]], true],
      // A cold load after the boundary, or after a refresh that streamed, reaches 30 days back: not the month's predecessor.
      [[[1_200]], false],
      [[[-600], [600, true], [1_200]], false],
      [[[-600, true], [1_200]], false],
    ] as Array<[Array<[number, boolean?]>, boolean]>) {
      const refresh = writerProcess(repository);
      const stale = (await repository.list('networkSnapshots')).filter((row) => row.id.startsWith('network-all-')).map((row) => row.id);
      await repository.deleteMany('networkSnapshots', stale);
      for (const [offset, streams] of refreshes) {
        const at = height(boundary + offset);
        await refresh(at, time(at), streams);
      }
      const row = await repository.get('networkSnapshots', month);
      expect(complete(row) === true, JSON.stringify(refreshes)).toBe(expected);
    }
  }, HEAVY_TIMEOUT_MS);

  // The rows two writers of one clone end with when each of their refreshes holds its cache or streams, as the release
  // seals them. Every schedule is a pair a genuine run can leave: the gate accepts all of them.
  it('accepts the rows of any schedule of cached and streamed refreshes of the two writers', async () => {
    const root = scratch('schedules');
    try {
      await buildBase(join(root, 'base'));
      useEvidence(writeEvidence(join(root, 'evidence')));
      const startup = { first: at(12), closing: at(28) }, session = { first: SESSION.start, closing: SESSION.end };
      const samples = samplesOf('private').filter((height) => height !== at(25)).concat(at(28)).sort((a, b) => a - b).map((height) => [height, 0] as [number, number]);
      // The clone, taken after the live writer's refresh at at(0): cached throughout, or streaming since STREAMED_FROM.
      const inherited = networkRowsFor([]).filter((row) => row.blockHeight! <= at(0));
      const full = (height: number, streams: boolean) => TYPES.map((type) => networkAggregate(type, height)).map((row) => (streams ? streamedRow(row) : row));
      const flush = (type: (typeof TYPES)[number], last: number) => networkAggregate(type, last, false, true);
      const simulate = async (side: 'private' | 'reference', streamedBefore: boolean, streams: boolean[]) => {
        const stale = (await repository.list('networkSnapshots')).filter((row) => row.id.startsWith('network-all-')).map((row) => row.id);
        await repository.deleteMany('networkSnapshots', stale);
        // Before its last cached refresh the live writer left its own last bucket of each type open.
        const cachedAt = streamedBefore ? STREAMED_FROM - 25 : at(0);
        const clone = inherited.filter((row) => row.blockHeight! < cachedAt || (streamedBefore && row.blockHeight! >= STREAMED_FROM));
        await store(repository, streamedBefore ? streamedClone(clone) : clone);
        const live = writerProcess(repository);
        if (!streamedBefore) await live(at(0), timeFor(at(0)), false, full(at(0), false));
        else {
          // Only to load the process: its rows are the clone's.
          await live(cachedAt, timeFor(cachedAt), false, []);
          await live(at(0), timeFor(at(0)), true, full(at(0), true));
        }
        const refreshes = side === 'reference' ? [at(25), at(50), at(75), P] : [at(28), SESSION.end, P];
        const writer = side === 'reference' ? live : writerProcess(repository);
        for (const [index, height] of refreshes.entries()) {
          if (side === 'private' && index === 0) await repository.upsertMany([flush('DEFAULT', at(14))]);
          if (side === 'private' && index === 1) await repository.upsertMany((['DEFAULT', 'HOUR', 'DAY'] as const).map((type) => flush(type, at(64))));
          await writer(height, timeFor(height), streams[index], full(height, streams[index]!));
        }
        return (await repository.list('networkSnapshots')).filter((row) => row.id.startsWith('network-all-') && row.blockHeight! >= STREAMED_FROM - 1_000);
      };
      const rows = new Map<string, IndexerDocument[]>();
      const bits = (value: number, count: number) => Array.from({ length: count }, (_, index) => Boolean((value >> index) & 1));
      // OFFLINE_COMPARE_ALL_SCHEDULES=1 compares all 256. By default: uniform writers, opposite ones and a spread of the rest.
      const every: Array<[boolean, number, number]> = [];
      for (const before of [false, true]) for (const own of heightsBetween(0, 7)) for (const ref of heightsBetween(0, 15)) every.push([before, own, ref]);
      const schedules = process.env.OFFLINE_COMPARE_ALL_SCHEDULES === '1' ? every
        : every.filter(([before, own, ref], index) => (own === 0 || own === 7) && (ref === 0 || ref === 15) || index % 23 === (before ? 5 : 11));
      const failures: unknown[] = [];
      for (const [streamedBefore, own, ref] of schedules) {
        const run = await seededPair(join(root, 'base'), 'schedule', { private: { samples, catchups: [startup, session] }, reference: {} });
        try {
          for (const [side, directory, value] of [['private', run.privateDirectory, bits(own, 3)], ['reference', run.referenceDirectory, bits(ref, 4)]] as const) {
            const key = JSON.stringify([side, streamedBefore, value]);
            if (!rows.has(key)) rows.set(key, await simulate(side, streamedBefore, value));
            await withRepository(directory, async (database) => {
              const stored = rows.get(key)!;
              await database.deleteMany('networkSnapshots', stored.map((row) => row.id));
              await database.upsertMany(stored);
            });
          }
          const { status, receipt } = runTool({ ...run, startup: { start: at(10), end: at(35) } });
          if (status !== 0) failures.push({ streamedBefore, own: bits(own, 3), ref: bits(ref, 4), status,
            reasons: receipt?.error ?? receipt?.unexplained?.details?.slice(0, 3).map((item: { id: string; reason: string }) => `${item.id}: ${item.reason}`) });
        } finally { run.cleanup(); }
      }
      expect(failures).toEqual([]);
    } finally { useEvidence(null); rmSync(root, { recursive: true, force: true }); }
  }, HEAVY_TIMEOUT_MS * 8);
});
