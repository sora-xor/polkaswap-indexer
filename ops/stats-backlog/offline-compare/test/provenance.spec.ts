import { readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { Packr } from 'msgpackr';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { IndexerDocument } from '../../../../src/repository/types.js';
import { rocksCompactIndexKeysForDocument } from '../../../../src/repository/rocksdb.js';
import {
  ACCOUNT, accountTransaction, ADDON, at, BACKGROUND, baseDocuments, blockRow, BOUNDARY, bucket, buildBase, callDocument, coreRows, decodeRaw, doc, EARLIEST, encodeValue, ENTITIES, type Evidence, FAILING_ADDON, FIRST, hashFor, HEAVY_TIMEOUT_MS,
  heightsBetween, keyOf, legacyChild, markerFor, networkAggregate, OLDEST, P, rawCommit, rawGet, rawRange, RELEASE, rewriteFieldOrder, runTool, samplesOf, scratch, seededPair, SESSION,
  type SideOptions, timeFor, useEvidence, VAL, withRepository, writeEvidence, XOR,
} from './helpers.js';

/**
 * Every row tied to the write that produced it: the rolling flows and the mint of one sample, history written after the
 * windows, the rolling horizon and the calendar seals of a refresh, re-encoded rows and absolute counts, and obligations
 * decided per restart history. Each case is the reproduction of a review finding (reviews/codex-8-374c99f.md) beside
 * the writer-consistent pair it must not reject.
 */
let base = '';
let root = '';
let evidence: Evidence;
const rows = { private: baseDocuments('private'), reference: baseDocuments('reference') };
const find = (collection: string, predicate: (row: IndexerDocument) => boolean, side: 'private' | 'reference' = 'reference') =>
  rows[side].find((row) => row.collection === collection && predicate(row))!;

beforeAll(async () => {
  expect(RELEASE, 'OFFLINE_COMPARE_RELEASE must name the release root (use run-tests.sh)').not.toBe('');
  root = scratch('provenance');
  base = join(root, 'base');
  await buildBase(base);
  evidence = writeEvidence(join(root, 'evidence'));
  useEvidence(evidence);
}, HEAVY_TIMEOUT_MS);
afterAll(() => { useEvidence(null); if (root) rmSync(root, { recursive: true, force: true }); });

type Mutation = (directory: string) => Promise<unknown> | unknown;
type Mutations = { private?: Mutation; reference?: Mutation };
type Sides = { private?: SideOptions; reference?: SideOptions };
async function pair(label: string, mutate: Mutations = {}, sides: Sides = {}) {
  const created = await seededPair(base, label, sides);
  if (mutate.private) await mutate.private(created.privateDirectory);
  if (mutate.reference) await mutate.reference(created.referenceDirectory);
  return created;
}
const shared = (mutate: Mutation): Mutations => ({ private: mutate, reference: mutate });
const upsert = (list: IndexerDocument[]) => async (directory: string) => withRepository(directory, async (repository) => { await repository.upsertMany(list); });
const remove = (collection: IndexerDocument['collection'], ids: string[]) => async (directory: string) =>
  withRepository(directory, async (repository) => { await repository.deleteMany(collection, ids); });
/** Replace rows regardless of their stored height (the repository otherwise keeps the higher version). */
const replace = (list: IndexerDocument[]) => async (directory: string) => withRepository(directory, async (repository) => {
  for (const row of list) await repository.deleteMany(row.collection, [row.id]);
  await repository.upsertMany(list);
});
const withData = (row: IndexerDocument, data: Record<string, unknown>): IndexerDocument => ({ ...row, data: { ...row.data, ...data } });
type Detail = { id?: string; kind: string; reason: string; side?: string };
const details = (receipt: Record<string, any>): Detail[] => receipt.unexplained.details;
const show = (receipt: Record<string, any> | null) => JSON.stringify(receipt?.error ?? receipt?.unexplained?.details?.slice(0, 4));
type Options = { session?: { start: number; end: number }; startup?: { start: number; end: number }; rollback?: { start: number; end: number } };
type Case = readonly [label: string, mutate: Mutations, id: string | undefined, pattern: RegExp, sides?: Sides, options?: Options];
/** Each case is one pair that must fail with a reason matching its pattern (on its row, or anywhere without an id). */
const expectFailures = async (cases: readonly Case[], check?: (label: string, receipt: Record<string, any>) => void) => {
  for (const [label, mutate, id, pattern, sides, options] of cases) {
    const run = await pair(label, mutate, sides);
    try {
      const { status, receipt } = runTool({ ...run, ...options });
      expect(status, `${label} ${show(receipt)}`).toBe(1);
      const reasons = details(receipt!).filter((item) => (id === undefined ? true : item.id === id)).map((item) => item.reason).join('\n');
      expect(reasons, `${label} ${show(receipt)}`).toMatch(pattern);
      check?.(label, receipt!);
    } finally { run.cleanup(); }
  }
};
/** Each case is one pair that must pass. */
const expectPasses = async (cases: ReadonlyArray<readonly [label: string, mutate: Mutations, sides?: Sides, options?: Options]>,
  check?: (label: string, receipt: Record<string, any>) => void) => {
  for (const [label, mutate, sides, options] of cases) {
    const run = await pair(label, mutate, sides);
    try {
      const { status, receipt } = runTool({ ...run, ...options });
      expect(status, `${label} ${show(receipt)}`).toBe(0);
      expect(receipt!.verdicts, label).toEqual({ historyIdentical: true, requiredIdentical: true });
      check?.(label, receipt!);
    } finally { run.cleanup(); }
  }
};

const TYPES = ['DEFAULT', 'HOUR', 'DAY', 'MONTH'] as const;
const CHART_NAME = { assetSnapshots: 'asset', poolSnapshots: 'pool', orderBookSnapshots: 'orderBook' } as const;
const WIDTHS = { DEFAULT: 300, HOUR: 3_600, DAY: 86_400, MONTH: 30 * 86_400 } as const;
const serialOutside = (from: number, to: number) => heightsBetween(FIRST, P).filter((height) => height % 25 === 0 && (height < from || height > to));
const asSamples = (heights: number[]) => [...new Set(heights)].sort((a, b) => a - b).map((height) => [height, 0] as [number, number]);
const networkId = (type: (typeof TYPES)[number], height: number) => `network-all-${type}-${bucket(WIDTHS[type], timeFor(height))}`;
/** An envelope the reader accepts and the writer cannot emit: its id written into the data instead of restored from the key. */
const literalId = (collection: string, id: string) => (directory: string) => {
  const key = keyOf(['d', collection, id]);
  const stored = decodeRaw(rawGet(directory, key)) as [number, number, number, number, Record<string, unknown>];
  expect(stored[3] & 1, 'the stored row restores its id from the key').toBe(1);
  rawCommit(directory, [{ key, value: encodeValue([stored[0], stored[1], stored[2], stored[3] & ~1, { id, ...stored[4] }]) }]);
};

/** The stored value packed again without msgpackr's records: the same document in other bytes. */
const repacked = (collection: string, id: string) => (directory: string) => {
  const key = keyOf(['d', collection, id]);
  rawCommit(directory, [{ key, value: Buffer.from(new Packr({ useRecords: false }).pack(decodeRaw(rawGet(directory, key)))) }]);
};

describe('offline comparison: every row tied to the write that produced it', () => {
  it('pins the writer source these rules cite', () => {
    const repository = resolve(import.meta.dirname, '../../../..');
    const lines = (path: string) => readFileSync(join(repository, path), 'utf8').split('\n');
    const chain = lines('src/worker/chain.ts'), rocks = lines('src/repository/rocksdb.ts'), hourly = lines('src/worker/hourly-history.ts');
    const at = (source: string[], number: number) => source[number - 1]!;
    // The rolling horizon a catch-up rebuilds from, and what the writer throws without it.
    expect(at(chain, 5101)).toContain('private async initializeNetworkBackfillWindows(lastIndexed: number)');
    expect(at(chain, 5125)).toContain('const oldestTimestamp = latestTimestamp - SNAPSHOT_WINDOW_SECONDS.MONTH;');
    expect(at(chain, 5135)).toContain("throw new Error('Stats history lacks the rolling-window boundary anchor')");
    expect(at(chain, 5173)).toContain("block.timestamp < Number(previousStatsTimestamp)) throw new Error('Stats rolling history has a gap or malformed BLOCK')");
    // A history element names its block's hash, height and time; every history document is stamped with its block's.
    expect(at(chain, 8328)).toContain('private createHistoryElementDocument(');
    expect(chain.slice(8336, 8348).join('\n')).toMatch(/blockHeight,\s+timestamp,\s+data: \{[\s\S]*timestamp,\s+blockHash,\s+blockHeight,/);
    expect([8469, 8896, 8947].map((number) => at(chain, number).trim())).toEqual(["collection: collection('accountTransactions'),",
      "collection: collection('orderBookOrders'),", "collection: collection('vaultEvents'),"]);
    // A refresh that could not retain its inputs streams them, without the calendar cache a retained load attaches.
    expect(at(chain, 10845)).toContain('inputLoad = null;');
    expect(at(chain, 10859)).toContain("if (inputLoad) Object.defineProperty(analytics, 'networkCalendarCache', { value: inputLoad.rollingNetworkInputs });");
    // A cold load reads 30 days; an incremental one keeps the blocks of the previous generation until they outnumber
    // them, and a refresh that streams drops it.
    expect(at(chain, 10314)).toContain('const monthSince = Math.max(0, timestamp - SNAPSHOT_WINDOW_SECONDS.MONTH);');
    expect(at(chain, 10748)).toContain('private trimRollingNetworkInputCache(cache: RollingNetworkInputCache): void {');
    expect(at(chain, 10755)).toContain('if (trim <= 1_000 || trim * 2 <= items.length) return;');
    expect(at(chain, 10839)).toContain('this.invalidateAnalyticsInputCache();');
    // The mint of a rolling window: the assets.mint elements of the input query whose time lies inside it.
    expect(at(chain, 10897)).toContain('const activeTypes = activeAggregateSnapshotTypes(eventTimestamp, timestamp);');
    expect(chain.slice(10964, 10974).join('\n')).toMatch(/if \(module === 'assets' && method === 'mint'\) \{\s+const assetId = String\(eventData.assetId \?\? ''\);\s+const amount = decimalStringToScaled\(eventData.amount \?\? '0'\);[\s\S]*aggregate.mint \+= amount;/);
    expect(chain.join('\n')).toContain('mint: scaledToString(aggregate.mint),');
    // The calendar a refresh with its cache gives its rows, and the seals it writes in the same refresh.
    expect(chain.slice(12101, 12104).join('\n')).toMatch(/const calendarFlows = analytics.networkCalendarCache\s+\? this.networkCalendarFlows\(analytics.networkCalendarCache, type, snapshotBucket\(type, timestamp\)\)\s+: null;/);
    expect(at(chain, 12181)).toContain('private networkCalendarFlows(');
    expect(at(chain, 12185)).toContain('if (!before || before.blockHeight !== bucket.firstBlock - 1) return null;');
    expect(at(chain, 12193)).toContain('private async createCompletedNetworkCalendarDocuments(');
    expect(at(chain, 12198)).toContain('const start = snapshotBucket(type, timestamp) - SNAPSHOT_WINDOW_SECONDS[type];');
    expect(at(chain, 12205)).toContain('if (this.networkCalendarHistorySealed && bucket.bucketEnd <= this.networkCalendarSealedThrough) continue;');
    expect(chain.join('\n')).toContain('if (document && !isDeepStrictEqual(document.data.calendarFlows, calendarFlows)) {');
    // A closed hour keeps the fields of the row it found.
    expect(at(hourly, 344)).toContain("...previous?.data, id, assetId: required.id, type: 'HOUR', timestamp: before.timestamp,");
    // Every insertion writes its index entries and increments its counted prefixes and its collection's count.
    expect(at(rocks, 1920)).toContain('if (!previousCountKeys.has(identity)) await updateIndexCount(countKeyValue, 1);');
    expect(at(rocks, 1925)).toContain('await transaction.put(indexKey, 1);');
    expect(at(rocks, 1937)).toContain('await transaction.put(countKey(collection), currentCount + inserted);');
    expect(at(rocks, 1990)).toContain('await transaction.put(countKey(collection), nextCount);');
  });

  it('passes the writer-consistent pair and records what it inspected', async () => {
    await expectPasses([['consistent', {}]], (_label, receipt) => {
      expect(receipt.requiredIdenticalEvidence.assetEconomics.complete).toBe(true);
      expect(receipt.requiredIdenticalEvidence.assetEconomics.rows).toBeGreaterThan(0);
      expect(receipt.requiredIdenticalEvidence.differingEconomics).toMatchObject({ complete: true });
      expect(receipt.requiredIdenticalEvidence.differingEconomics.poolRows).toBeGreaterThan(0);
      // The session's catch-up found its rolling horizon: contiguous BLOCK rows from before the 30-day cutoff.
      const horizon = receipt.requiredIdenticalEvidence.rollingHorizon;
      expect(horizon.through).toBe(SESSION.start - 1);
      expect(horizon.timestamp).toBeLessThan(timeFor(SESSION.start - 1) - 30 * 86_400);
      expect(horizon.contiguousFrom).toBeGreaterThanOrEqual(OLDEST);
      expect(horizon.contiguousFrom).toBeLessThan(EARLIEST);
      expect(horizon.indexes.private).toEqual({ heightEntries: horizon.through - horizon.contiguousFrom, boundaryQueries: 1, boundaryTieEntries: 1 });
      expect(horizon.indexes.reference).toEqual(horizon.indexes.private);
      // Every document written from the session's first block on was decoded, bound and checked for its index entries.
      const suffix = receipt.consistency.suffixDocuments;
      expect(suffix.historyRowsBound).toBeGreaterThan(P - SESSION.start);
      expect(suffix.documents).toBeGreaterThan(suffix.historyRowsBound);
      expect(suffix.indexKeysChecked).toBeGreaterThan(suffix.documents);
      expect(suffix.projectionsChecked).toBeGreaterThan(0);
      expect(suffix.reverseIndexKeysChecked).toBeGreaterThan(suffix.documents);
      expect(suffix.indexMismatches).toBe(0);
      // Each side's refresh at P left rows that prove its calendar cache: by then the DEFAULT bucket before its own was
      // sealed, and every HOUR and DAY row of the 30 days before it (yesterday's 24 hours among them).
      const seals = receipt.requiredIdenticalEvidence.calendarSeals;
      expect(seals.private).toMatchObject({ refreshesWithCache: 1, refreshesStreamed: 0 });
      expect(seals.reference).toEqual(seals.private);
      expect(seals.private.sealsOwed).toBeGreaterThan(24 + 1);
      // Each side's BLOCK samples at the closing block, the skipped heights and P were insertions after the clone.
      // (Three assets, each sampled by every refresh: helpers ASSETS.)
      expect(receipt.consistency.collectionCounts.assetSnapshots.insertedAfterClone).toEqual({ private: 15, reference: 18 });
    });
  }, HEAVY_TIMEOUT_MS);

  it('holds the rolling flows and the mint of a row to the sample that wrote it, however long before the windows', async () => {
    // The private writer skipped the serial sample at(50): its rows of the day and the hour before midnight are those of
    // its sample at at(25), before the session. The hour was closed at midnight and keeps that sample's flows.
    const dayId = `asset-${XOR}-DAY-${BOUNDARY - 86_400}`, hourId = `asset-${XOR}-HOUR-${BOUNDARY - 3_600}`;
    const day = find('assetSnapshots', (row) => row.id === dayId, 'private'), hour = find('assetSnapshots', (row) => row.id === hourId, 'private');
    expect([day.blockHeight, hour.data.closeEvidence !== undefined, (hour.data.volume as { amount: string }).amount]).toEqual([at(25), true, '6.0000000002']);
    await expectFailures([
      // The seventh review's mutation: the day's volume below the hour's that the same sample wrote.
      ['day-volume', { private: replace([withData(day, { volume: { ...(day.data.volume as object), amount: '0' } })]) }, dayId,
        /volume.amount is below the HOUR row's that the same sample wrote/],
      // The closed hour is compared by the sample that wrote its flows, not by the block that stamped its close.
      ['closed-hour-volume', { private: replace([withData(hour, { volume: { ...(hour.data.volume as object), amountUSD: '99999999999.1' } })]) }, dayId,
        /volume.amountUSD is below the HOUR row's that the same sample wrote/],
      // A mint no assets.mint element explains.
      ['mint-fabricated', { private: replace([withData(day, { mint: '123' })]) }, dayId, /its mint "123" is not 0, the assets.mint history of the rolling window/],
    ]);
    // An assets.mint element at at(20): every later sample whose rolling window reaches back to it sums its amount, on
    // both sides (a closed hour by its last sample before the close).
    const minted = callDocument(at(20), `0x${'c4'.repeat(32)}`, 'assets', 'mint', { assetId: XOR, amount: '2.5', amountUSD: '8.75' }, [XOR]);
    const withMint = (side: 'private' | 'reference') => rows[side].filter((row) => row.collection === 'assetSnapshots' && row.data.assetId === XOR &&
      row.data.type !== 'BLOCK' && row.data.supply !== undefined).map((row) => {
      const samples = samplesOf(side).filter((height) => timeFor(height) >= bucket(3_600, Number(row.timestamp)) && timeFor(height) < bucket(3_600, Number(row.timestamp)) + 3_600);
      const sample = row.data.closeEvidence ? samples.at(-1)! : row.blockHeight!;
      const within = sample >= at(20) && timeFor(at(20)) >= timeFor(sample) - WIDTHS[row.data.type as (typeof TYPES)[number]];
      return withData(row, { mint: within ? '2.5' : '0' });
    });
    const mintedSides: Mutations = { private: async (directory) => { await upsert([minted, accountTransaction(minted)])(directory); await replace(withMint('private'))(directory); },
      reference: async (directory) => { await upsert([minted, accountTransaction(minted)])(directory); await replace(withMint('reference'))(directory); } };
    expect(withMint('private').filter((row) => row.data.mint === '2.5').length).toBeGreaterThan(3);
    await expectPasses([['mint-genuine', mintedSides]]);
    // The same history, but the reference's hour (last sampled at at(50), inside the element's hour) records no mint.
    const stale = withMint('reference').find((row) => row.id === hourId)!;
    expect(stale.data.mint).toBe('2.5');
    await expectFailures([['mint-omitted', { private: mintedSides.private, reference: async (directory) => {
      await mintedSides.reference!(directory);
      await replace([withData(stale, { mint: '0' })])(directory);
    } }, hourId, /its mint "0" is not 2.5, the assets.mint history of the rolling window its reference sample at \d+ summed/]]);
  }, HEAVY_TIMEOUT_MS * 6);

  it('replays nominal and USD asset volumes and burns including the XOR fee split from the retained sample inputs', async () => {
    const day = (asset: string) => find('assetSnapshots', row => row.id === `asset-${asset}-DAY-${BOUNDARY - 86_400}`, 'private');
    const xor = day(XOR), val = day(VAL);
    // Before midnight the private writer sampled at(25): 3 swaps, 3 XOR burns and 24 fee-paying history elements.
    // Each fee burns 0.2 XOR at displayed precision. Three synthetic bridge mints repeat the fee but contribute none.
    expect(xor.data.volume).toEqual({ amount: '6.0000000002', amountUSD: '21' });
    expect(val.data.volume).toEqual({ amount: '9.375', amountUSD: '23.4375' });
    const swap = rows.private.find(row => row.collection === 'historyElements' && row.blockHeight === at(60))!;
    expect(swap.data.data).toMatchObject({ baseAssetAmountUSD: '7', targetAssetAmountUSD: '7.8125', exchangeVolumeUSD: '7.8125' });
    expect(rows.private.find(row => row.id === `block-${at(60)}`)!.data).toMatchObject({ transactions: 1, fees: swap.data.networkFee, swaps: 1, volumeUSD: '7.8125' });
    expect(val.data.burn).toBe('0');
    const burns = rows.private.filter(row => row.collection === 'historyElements' && row.blockHeight! <= at(25) && row.data.method === 'burn');
    const directBurn = burns.reduce((sum, row) => sum + Number((row.data.data as { amount: string }).amount), 0);
    expect(xor.data.burn).toBe(String(directBurn + 4.8));
    await expectPasses([['asset-flows-writer', {}]]);
    await expectFailures([
      ['asset-day-invented-volume', { private: replace([withData(xor, { volume: { ...(xor.data.volume as object), amount: '999999999' } })]) },
        xor.id, /its volume.amount .* retained history/],
      ['asset-val-invented-burn', { private: replace([withData(val, { burn: '123' })]) }, val.id, /its burn .* retained history/],
      ['asset-day-invented-usd', { private: replace([withData(val, { volume: { ...(val.data.volume as object), amountUSD: '999999999' } })]) },
        val.id, /its volume.amountUSD .* retained history/],
      ['asset-xor-fees-ignored', { private: replace([withData(xor, { burn: String(directBurn) })]) },
        xor.id, /its burn .* retained history/],
    ]);
  }, HEAVY_TIMEOUT_MS * 5);

  it('ties a differing pool sample and recertified private core to their indexed USD and oriented movements', async () => {
    const day = find('poolSnapshots', row => row.id === `pool-${XOR}-${VAL}-DAY-${BOUNDARY - 86_400}`, 'private');
    const core = coreRows();
    const asset = core.find(row => row.id === XOR && row.collection === 'assets')!;
    const changed = withData(asset, { volumeDayUSD: '99999999', volumeWeekUSD: '1', velocity: -1 });
    const marker = markerFor(core.map(row => row === asset ? changed : row));
    await expectFailures([
      ['private-pool-volume', { private: replace([withData(day, { baseAssetVolume: '999999999' })]) }, day.id,
        /its baseAssetVolume "999999999" is not .* indexed movement total for this pool/],
      ['private-core-volumes', { private: upsert([changed, marker]) }, XOR, /with volumeDayUSD .* indexed history and valued reserves/],
    ], (label, receipt) => {
      if (label !== 'private-core-volumes') return;
      const reasons = details(receipt).filter(item => item.id === XOR).map(item => item.reason).join(' ');
      expect(reasons).toMatch(/with volumeWeekUSD .* indexed history and valued reserves/);
      expect(reasons).toMatch(/with velocity .* indexed history and valued reserves/);
      expect(receipt.requiredIdenticalEvidence.differingEconomics.coreAssets).toBe(2);
    });
  }, HEAVY_TIMEOUT_MS * 2);

  it('requires identical swap payloads and per-block counts, stocks and normalized accounts on each writer', async () => {
    const swap = find('historyElements', row => row.blockHeight === at(51) && row.data.module === 'liquidityProxy');
    const writes = [
      withData(swap, { data: { ...(swap.data.data as object), exchangeVolumeUSD: '999999999999' } }),
      withData(blockRow(at(89)), { activePools: -99, poolLiquidityUSD: '-17' }),
      withData(blockRow(at(90)), { transactions: 11 }), withData(blockRow(at(91)), { transactions: -9 }),
      withData(blockRow(at(25)), { accounts: 123, accountCountAvailable: true }),
    ];
    const run = await pair('private-block-inputs', { private: replace(writes) });
    try {
      const { status, receipt } = runTool(run);
      expect(status, show(receipt)).toBe(1);
      for (const row of writes) {
        expect(details(receipt!).some(item => item.id === row.id && /differs/.test(item.reason)), row.id).toBe(true);
      }
    } finally { run.cleanup(); }
  }, HEAVY_TIMEOUT_MS);

  it('decodes, binds and looks up history written after the windows even when both databases hold the same bytes', async () => {
    const element = find('historyElements', (row) => row.blockHeight === at(89));
    const call = legacyChild('historyCalls', at(90));
    const mint = find('historyElements', (row) => row.blockHeight === at(72));
    expect(mint.id.endsWith('-mint')).toBe(true);
    const indexed = (directory: string) => {
      const entries = rawRange(directory, ['x', 'historyElements', 't']).filter((row) => row.key.toString('latin1').endsWith(mint.id));
      expect(entries.length).toBe(1);
      rawCommit(directory, entries.map((entry) => ({ key: entry.key })));
    };
    await expectFailures([
      // An unreadable row: the invalid MessagePack byte c1 in both copies.
      ['history-undecodable', shared((directory: string) => rawCommit(directory, [{ key: keyOf(['d', 'historyElements', element.id]), value: Buffer.from([0xc1]) }])),
        element.id, /both databases hold a row that does not decode/],
      // A row bound to another block: its hash, or its time (the repository itself refuses data that contradicts the
      // envelope's height or time, so such a row does not decode).
      ['history-hash', shared(replace([withData(element, { blockHash: `0x${'fa'.repeat(32)}` })])), element.id,
        /names the block hash "0xfafa.*, but its block \d+ is 0x/],
      ['history-time', shared(replace([{ ...call, timestamp: Number(call.timestamp) + 1, data: { ...call.data, timestamp: Number(call.timestamp) + 1 } }])), call.id,
        /is stamped \d+, but its block \d+ at \d+/],
      // A row the timestamp query no longer finds: its index entry deleted from both copies.
      ['history-unindexed', shared(indexed), mint.id, /lacks index entries of its stored document/],
    ], (label, receipt) => {
      expect(receipt.verdicts, label).toEqual({ historyIdentical: false, requiredIdentical: false });
      if (label === 'history-undecodable') {
        expect(receipt.unexplained.byKind.undecodable).toBe(1);
        expect(receipt.requiredIdenticalEvidence.assetEconomics).toMatchObject({ complete: false, rows: 0 });
      }
      if (label === 'history-unindexed') expect(receipt.consistency.suffixDocuments.indexMismatches).toBe(2);
    });
  }, HEAVY_TIMEOUT_MS * 5);

  it('checks the presence and last write of shared buckets through P after the session has ended', async () => {
    const session = { start: at(15), end: at(25) };
    const sides = { private: { samples: asSamples(serialOutside(session.start, session.end - 1)),
      catchups: [{ first: session.start, closing: session.end }] } };
    const id = `asset-${VAL}-DEFAULT-${BOUNDARY}`;
    const stale = find('assetSnapshots', (row) => row.id === id);
    await expectPasses([['serial-after-session', {}, sides, { session }]]);
    await expectFailures([
      ['post-session-chart-absent', shared(remove('assetSnapshots', [id])), id, /neither database holds the DEFAULT row/, sides, { session }],
      ['post-session-chart-stale', shared(replace([{ ...stale, blockHeight: at(75), timestamp: timeFor(at(75)),
        data: { ...stale.data, timestamp: timeFor(at(75)) } }])), id, /last sampled this bucket at/, sides, { session }],
      ['post-session-network-absent', shared(remove('networkSnapshots', [networkId('DEFAULT', P)])), networkId('DEFAULT', P),
        /neither database holds the network row/, sides, { session }],
    ]);
  }, HEAVY_TIMEOUT_MS * 4);

  it('replays the calendars of all owed seals including retained historical hours', async () => {
    const session = { start: at(1), end: at(10) };
    const sides = { private: { samples: asSamples([...serialOutside(session.start, session.end - 1), session.end]),
      catchups: [{ first: session.start, closing: session.end }] } };
    const priorDefault = find('networkSnapshots', (row) => row.id === networkId('DEFAULT', at(50)));
    const oldHour = find('networkSnapshots', (row) => row.id === networkId('HOUR', at(-1200)));
    const openDay = networkAggregate('DAY', P);
    const { calendarFlows: _open, ...withoutCalendar } = openDay.data;
    const { accountCountAvailable: _normalized, ...oldFlows } = oldHour.data.calendarFlows as Record<string, unknown>;
    const legacy = (accounts: number) => withData(oldHour, { calendarFlows: { ...oldFlows, accounts } });
    await expectPasses([['cached-after-early-session', {}, sides, { session }],
      ['unchanged-legacy-calendar', shared(replace([legacy(0)])), sides, { session }]], (_label, receipt) => {
      const seals = receipt.requiredIdenticalEvidence.calendarSeals.private;
      expect(seals.sealsOwed).toBeGreaterThan(2);
      expect(seals.sealsVerified).toBe(seals.sealsOwed);
    });
    const calendar = (row: IndexerDocument, fields: object) => withData(row, { calendarFlows: { ...row.data.calendarFlows as object, ...fields } });
    const bucketBlocks = rows.reference.filter(row => row.collection === 'networkSnapshots' && row.data.type === 'BLOCK' &&
      bucket(WIDTHS.DEFAULT, Number(row.timestamp)) === bucket(WIDTHS.DEFAULT, timeFor(at(50))));
    expect(bucketBlocks).toHaveLength(50);
    expect(priorDefault.data.calendarFlows).toMatchObject({ complete: true, throughBlock: at(64),
      transactions: bucketBlocks.reduce((sum, row) => sum + Number(row.data.transactions), 0) });
    await expectFailures([
      ['invalid-cache-witness', shared(replace([calendar(openDay, { transactions: -93 })])), openDay.id,
        /open calendar used as evidence .*hold transactions -93/, sides, { session }],
      ['inconsistent-cache-witness', shared(replace([{ ...openDay, data: withoutCalendar }])), undefined,
        /open calendar but lacks a calendar for another bucket/, sides, { session }],
      ['owed-default-total', shared(replace([calendar(priorDefault, { transactions: -93 })])), priorDefault.id, /hold transactions -93/, sides, { session }],
      ['owed-old-hour-total', shared(replace([calendar(oldHour, { fees: '99999999999' })])), oldHour.id, /hold fees/, sides, { session }],
      ['owed-old-legacy-total', shared(replace([legacy(3)])), oldHour.id, /hold accounts 3, not 0/, sides, { session }],
      ['owed-old-hour-wrong-row', shared(replace([withData(oldHour, { type: 'DAY' })])), oldHour.id, /match its key and write block/, sides, { session }],
      // A correctly summed prefix of the hour cannot be marked complete while its next BLOCK still belongs to it.
      ['owed-old-hour-successor', shared(replace([withData(oldHour, { calendarFlows: networkAggregate('HOUR', oldHour.blockHeight!, false, true).data.calendarFlows })])),
        oldHour.id, /following block/, sides, { session }],
    ]);
  }, HEAVY_TIMEOUT_MS * 9);

  it('checks suffix parent identities, same-block links and the account projections a retained source proves', async () => {
    const parent = find('historyElements', (row) => row.blockHeight === at(90));
    const child = accountTransaction(parent);
    const call = legacyChild('historyCalls', at(90));
    const other = find('historyElements', (row) => row.blockHeight === at(89));
    expect(parent.id.endsWith('-mint')).toBe(true);
    await expectFailures([
      ['parent-missing', shared(async directory => { await upsert([call])(directory); await remove('historyElements', [parent.id])(directory); }), call.id, /does not identify a retained history element/],
      ['projection-missing', shared(remove('accountTransactions', [child.id])), parent.id, /mandatory account projection .* is missing/],
      ['wrong-backlink', shared(replace([withData(child, { historyElementId: other.id })])), child.id, /same height and timestamp/],
      ['call-key', shared(replace([withData(call, { historyElementId: other.id })])), call.id, /same height and timestamp/],
      ['projection-content', shared(replace([withData(child, { method: 'burn' })])), child.id, /projection does not match/],
      ['account-latest-parent', shared(replace([withData(find('accounts', (row) => row.id === ACCOUNT),
        { latestHistoryElementId: parent.id, latest_history_element_id: parent.id })])), ACCOUNT, /latest history ids of the account/],
    ]);
    // A synthetic inbound mint's signer is not a projected account. The Liberland sender is an external SS58
    // address; the EVM signer may also be a different local SORA account (chain.ts:2311).
    const minted = withData(parent, { address: 'alice', dataFrom: ACCOUNT, dataTo: 'bob', data: { networkId: 'Liberland' } });
    // Two fee-free remarks after P's paid call change its latest history link without adding a fee burn or swap.
    const fallback = (index: number) => callDocument(P, `${P}-${index}`, 'system', 'remark', { remark: '' });
    const first = fallback(1), second = fallback(2);
    const withLast = (latest: string) => shared(upsert([first, second, accountTransaction(first), accountTransaction(second),
      withData(find('accounts', (row) => row.id === ACCOUNT), { latestHistoryElementId: latest, latest_history_element_id: latest })]));
    await expectPasses([['local-recipient-only', shared(replace([minted]))], ['last-extrinsic', withLast(second.id)]]);
    await expectFailures([['earlier-extrinsic', withLast(first.id), second.id, /names an earlier extrinsic of the same block/]]);
  }, HEAVY_TIMEOUT_MS * 9);

  it('rejects surplus and orphan timestamp entries even when the two physical indexes agree', async () => {
    const history = find('historyElements', (row) => row.blockHeight === at(89));
    const ordered = (id: string) => {
      const newer = find('historyElements', (row) => row.blockHeight === at(90));
      const index = rocksCompactIndexKeysForDocument(newer).find((parts) => parts[2] === 't')!;
      return { key: keyOf([...index.slice(0, -1), id]), value: encodeValue(1) };
    };
    await expectFailures([
      ['spurious-time', shared((directory) => rawCommit(directory, [ordered(history.id)])), history.id, /not a writer index of its stored document/],
      ['orphan-time', shared((directory) => rawCommit(directory, [ordered('unknown-transaction')])), 'unknown-transaction', /names a missing document/],
    ]);
  }, HEAVY_TIMEOUT_MS * 2);

  it('reports malformed rolling BLOCK inputs and surplus late sort tokens on an inherited index owner', async () => {
    const height = at(-14_520), id = `block-${height}`, key = keyOf(['d', 'networkSnapshots', id]);
    const old = find('historyElements', (item) => item.blockHeight === at(10));
    await expectFailures([
      ['late-sort-token', shared((directory) => rawCommit(directory, [{
        key: keyOf(['x', 'historyElements', 't', '3', old.id]), value: encodeValue(1) }])), old.id, /not a writer index/],
      ['unreadable-horizon-block', shared((directory) => rawCommit(directory, [{ key, value: Buffer.from([0xc1]) }])), id, /cannot supply rolling inputs/],
      ['invalid-horizon-fee', shared((directory) => {
        const raw = decodeRaw(rawGet(directory, key)) as [number, number, number, number, Record<string, unknown>];
        raw[4].fees = 'invalid-fee';
        rawCommit(directory, [{ key, value: encodeValue(raw) }]);
      }), id, /cannot supply rolling inputs/],
    ]);
  }, HEAVY_TIMEOUT_MS * 3);

  it('requires the rolling horizon timestamp boundary, its complete tie group and the height sequence in each database', async () => {
    const cutoff = timeFor(SESSION.start - 1) - 30 * 86_400;
    let last = OLDEST;
    while (timeFor(last + 1) < cutoff) last += 1;
    const tied = { ...blockRow(last - 1), timestamp: timeFor(last), data: { ...blockRow(last - 1).data, timestamp: timeFor(last) } };
    const indexed = (row: IndexerDocument, code: string) => keyOf(rocksCompactIndexKeysForDocument(row).find((index) => index[2] === code)!);
    const missing = (row: IndexerDocument, code: string) => (directory: string) => rawCommit(directory, [{ key: indexed(row, code) }]);
    await expectPasses([['tied-boundary', shared(replace([tied]))]]);
    await expectFailures([
      ['height-index-gap', shared(missing(blockRow(at(-14_520)), 'y-b')), undefined, /rolling window: the BLOCK height index skips block-28177380/],
      ['reference-height-gap', { reference: missing(blockRow(at(-14_520)), 'y-b') }, undefined, /reference rolling window: the BLOCK height index/],
      ['timestamp-boundary-gap', shared(missing(blockRow(last), 'y-t')), undefined, /BLOCK timestamp index lacks its canonical boundary/],
      ['tie-missing', shared(async (directory) => { await replace([tied])(directory); missing(tied, 'y-t')(directory); }), undefined, /boundary or tie group/],
    ]);
  }, HEAVY_TIMEOUT_MS * 5);

  it('keeps corrupt suffix charts as row findings for the reserved byte and a truncated envelope', async () => {
    const id = `asset-${VAL}-BLOCK-${P}`, key = keyOf(['d', 'assetSnapshots', id]);
    await expectFailures([
      ['corrupt-chart-byte', shared((directory) => rawCommit(directory, [{ key, value: Buffer.from([0xc1]) }])), id, /stored chart row does not decode/],
      ['truncated-chart-envelope', shared((directory) => rawCommit(directory, [{ key, value: Buffer.from([0xdc, 0, 5]) }])), id, /stored chart row does not decode/],
      ['one-corrupt-chart', { reference: (directory) => rawCommit(directory, [{ key, value: Buffer.from([0xc1]) }]) }, id, /stored chart row does not decode/],
    ], (_label, receipt) => expect(receipt.unexplained.byKind.undecodable).toBe(1));
    // An unreadable intermediate pool sample between two good ones is a concrete integrity finding. Assets at
    // that refresh are intact, so overlooking the key would instead make this look like a pool lifecycle gap.
    const session = { start: at(1), end: at(10) };
    const sides = { private: { samples: asSamples([...serialOutside(session.start, session.end - 1), session.end]),
      catchups: [{ first: session.start, closing: session.end }] } };
    const pool = find('poolSnapshots', (row) => row.data.type === 'BLOCK' && row.blockHeight === at(50));
    await expectFailures([['corrupt-intermediate-pool', shared((directory) => rawCommit(directory, [
      { key: keyOf(['d', pool.collection, pool.id]), value: Buffer.from([0xc1]) }])), pool.id, /stored chart row does not decode/, sides, { session }]]);
    const failedRead = runTool({ privateDirectory: join(base, 'private'), referenceDirectory: join(base, 'reference'), out: join(root, 'chart-read.json'),
      addon: FAILING_ADDON, env: { OFFLINE_COMPARE_TEST_INNER_ADDON: ADDON, OFFLINE_COMPARE_TEST_FAIL_GET_KEY: id } });
    expect([failedRead.status, failedRead.receipt?.error.code]).toEqual([2, 'read']);
  }, HEAVY_TIMEOUT_MS * 5);

  it('requires the rolling horizon a catch-up rebuilds from, and the seals a refresh with its calendar cache owed', async () => {
    // Without one BLOCK row inside the 30 days before the session, the writer throws before indexing its first block.
    const gap = EARLIEST - 100;
    // The eighth review's inconsistency: the reference's rows of its refresh at at(50) still carry their calendars
    // through at(50), so that refresh held the cache from the day's preceding block on, yet the DEFAULT bucket before
    // its own (stored at at(0), ended at at(14)) is unsealed.
    const open = (['DEFAULT', 'HOUR', 'DAY'] as const).map((type) => networkAggregate(type, at(50)));
    const unsealed = networkAggregate('DEFAULT', at(0));
    expect((find('networkSnapshots', (row) => row.id === unsealed.id).data.calendarFlows as { complete: boolean; throughBlock: number }))
      .toMatchObject({ complete: true, throughBlock: at(14) });
    await expectFailures([
      ['horizon-gap', shared(remove('networkSnapshots', [`block-${gap}`])), undefined,
        new RegExp(`the session cannot have run: a catch-up from ${SESSION.start} rebuilds its rolling windows from a BLOCK row before \\d+ .*contiguous only from ${gap + 1} `)],
      ['seal-owed', { private: replace([unsealed]), reference: replace([unsealed, ...open]) }, unsealed.id,
        new RegExp(`the reference refresh at ${at(50)} held the calendar cache from block \\d+ on .*but the row is unsealed`)],
    ], (label, receipt) => { if (label === 'seal-owed') expect(receipt.restartHistories.surviving).toBe(0); });
    // A named restart cannot have started without the horizon either: no history of the startup window survives.
    const restart = await pair('horizon-gap-restart', shared(remove('networkSnapshots', [`block-${gap}`])));
    try {
      const { status, receipt } = runTool({ ...restart, startup: { start: at(10), end: at(40) } });
      expect(status).toBe(1);
      // Only the restart that indexed nothing (it resampled its tip at(25)) needs no horizon.
      expect(receipt!.windows.find((window: { name: string }) => window.name === 'startup').evidence).toMatchObject({ closingCandidates: [at(25)],
        startRange: [at(26), at(26)] });
    } finally { restart.cleanup(); }
    // The eighth review's session [at(17), at(50)]: the reference's refresh at at(25) sealed the DEFAULT bucket stored at
    // at(0); the private closing refresh at at(50) streamed its analytics without the calendar cache, so it sealed
    // nothing and the private row stays as the clone held it.
    const early = { start: at(17), end: at(50) };
    const sides: Sides = { private: { samples: asSamples([...serialOutside(at(17), at(49)), at(50)]), catchups: [{ first: at(17), closing: at(50) }] } };
    const bare = (row: IndexerDocument): IndexerDocument => { const { calendarFlows: _dropped, ...data } = row.data; return { ...row, data }; };
    // Both writers streamed at at(50) and afterwards: their full rows of those refreshes carry no calendar.
    const streamed = [...(['DEFAULT', 'HOUR', 'DAY'] as const).map((type) => bare(networkAggregate(type, at(50)))), ...TYPES.map((type) => bare(networkAggregate(type, P)))];
    await expectPasses([
      // Later refreshes held the cache again and sealed the rows of at(50): whether at(50) streamed no longer shows.
      ['streaming-then-cached', { private: replace([unsealed]) }, sides, { session: early }],
      ['streaming-throughout', { private: replace([unsealed, ...streamed]), reference: replace(streamed) }, sides, { session: early }],
    ], (label, receipt) => {
      const seal = receipt.allowlisted.examples.find((item: { id: string }) => item.id === unsealed.id);
      expect(seal, label).toMatchObject({ seal: true, state: 'differing' });
    });
    // A seal the reference cannot have made: every refresh it ran in the next bucket streamed.
    // (Without its sample at at(25) the reference also lacks a mandatory serial refresh; the row keeps its own reason.)
    await expectFailures([['seal-by-no-refresh', { private: replace([unsealed, ...streamed]), reference: replace(streamed) }, unsealed.id,
      /both rows predate the divergence, but they differ beyond a restart's seal/,
      { private: sides.private, reference: { samples: asSamples(serialOutside(at(25), at(25))), catchups: [] } }, { session: early }]]);
  }, HEAVY_TIMEOUT_MS * 8);

  it('ties every re-encoded row and count to a write, and every count to the documents its side inserted', async () => {
    const before = networkId('DEFAULT', at(-50));
    const accounts = keyOf(['m', 'count', 'accounts']), samples = keyOf(['m', 'count', 'assetSnapshots']);
    const prefix = keyOf(['m', 'indexCount', 'assetSnapshots', 'y-t', 'BLOCK']);
    const bucketRow = `asset-${XOR}-DEFAULT-${bucket(300, timeFor(at(0)))}`;
    await expectFailures([
      // The hourly catalogue, stamped at at(0), and a time bucket that ended before the session: the clone's rows.
      ['catalogue-reencoded', { private: repacked('updatesStreams', 'hourlyHistoryTargets-v1') }, 'hourlyHistoryTargets-v1', /a per-block row the clone held was re-encoded/],
      ['bucket-reencoded', { private: repacked('assetSnapshots', bucketRow) }, bucketRow, /a per-block row the clone held was re-encoded/],
      // A network row last written at at(-50), whose bucket ended before any refresh after the clone: no write of either
      // writer re-encoded it.
      ['network-reencoded', { private: literalId('networkSnapshots', before) }, before, /a network row was re-encoded although no sample, flush or seal/],
      // A count is rewritten only with an insertion or a deletion.
      ['count-reencoded', { private: (directory: string) => rawCommit(directory, [{ key: accounts, value: Buffer.from([0xcc, 0x01]) }]) }, undefined,
        /a collection count was re-encoded although its value agrees/],
      // Counts that differ by exactly their documents, but below what each side inserted after the clone.
      ['count-absolute', { private: (directory: string) => rawCommit(directory, [{ key: samples, value: encodeValue(0) }]),
        // The reference holds three asset samples more (one per asset at each skipped serial height): 0 and 3 keep that delta.
        reference: (directory: string) => rawCommit(directory, [{ key: samples, value: encodeValue(3) }]) }, undefined,
        /a stored collection count is below the documents that side inserted after the clone/],
      // The prefix is shared by the three assets: 1 and 4 keep its delta of three entries.
      ['prefix-absolute', { private: (directory: string) => rawCommit(directory, [{ key: prefix, value: encodeValue(1) }]),
        reference: (directory: string) => rawCommit(directory, [{ key: prefix, value: encodeValue(4) }]) }, undefined,
        /an index prefix count is below the 6 entries the private writer inserted after the clone/],
    ], (label, receipt) => {
      if (label === 'network-reencoded') expect(receipt.restartHistories.surviving).toBe(0);
      if (label === 'count-absolute') expect(receipt.consistency.collectionCounts.assetSnapshots).toMatchObject({ stored: { private: 0, reference: 3 }, consistent: false });
    });
    expect(decodeRaw(rawGet(join(base, 'private'), prefix))).toBe(12); // four BLOCK samples for each of the three assets
    await expectFailures([
      ['network-rewritten', { private: rewriteFieldOrder('networkSnapshots', networkId('DEFAULT', P)) }, networkId('DEFAULT', P), /field order/],
      ['state-rewritten', { private: rewriteFieldOrder('accounts', ACCOUNT) }, ACCOUNT, /field order/],
    ]);
  }, HEAVY_TIMEOUT_MS * 6);

  it('requires a changing seal within the executing refresh cache and the pinned physical writer encoding', async () => {
    const old = 'network-all-HOUR-1790197200', earlier = 'network-all-HOUR-1792965600';
    const session = { start: at(90), end: P };
    const sides = { private: { samples: asSamples(serialOutside(0, -1)), catchups: [{ first: session.start, closing: P }] } };
    const bare = TYPES.map((type) => {
      const { calendarFlows, ...data } = networkAggregate(type, P).data;
      return { ...networkAggregate(type, P), data };
    });
    const streamed = replace(bare);
    // A genuine calendar rewrite uses serializeNetworkCalendarBucket's field order, then the Stats projection.
    const reseal = (id: string) => (directory: string) => withRepository(directory, async (repository) => {
      const row = (await repository.get('networkSnapshots', id))!;
      const flows = row.data.calendarFlows as Record<string, unknown>;
      expect(flows.complete).toBe(true);
      const calendarFlows = Object.fromEntries(['version', 'bucketStart', 'bucketEnd', 'throughBlock', 'throughTimestamp', 'complete',
        'accounts', 'transactions', 'fees', 'volumeUSD', 'swaps', 'bridgeIncomingTransactions', 'bridgeOutgoingTransactions',
        'accountCountAvailable'].map((field) => [field, flows[field]]));
      await repository.deleteMany('networkSnapshots', [id]);
      await repository.upsert(withData(row, { calendarFlows }));
    });
    await expectFailures([
      ['sealed-too-old', { private: literalId('networkSnapshots', old) }, old, /no sample, flush or seal/],
      ['sealed-too-old-writer-framing', { private: reseal(old) }, old, /no sample, flush or seal/],
      ['all-streamed', { private: async (directory) => { await streamed(directory); literalId('networkSnapshots', earlier)(directory); },
        reference: streamed }, earlier, /no sample, flush or seal/, sides, { session }],
      ['all-streamed-writer-framing', { private: async (directory) => { await streamed(directory); await reseal(earlier)(directory); },
        reference: streamed }, earlier, /no sample, flush or seal/, sides, { session }],
      ['reachable-no-change', { private: reseal(networkId('HOUR', at(50))), reference: streamed }, networkId('HOUR', at(50)), /no sample, flush or seal/, sides, { session }],
      ['literal-id-fresh-P', { private: literalId('networkSnapshots', networkId('DEFAULT', P)) }, networkId('DEFAULT', P), /bytes the pinned document and Kasumi encoders cannot emit/],
      ['non-record-framing', { private: repacked('accounts', ACCOUNT) }, ACCOUNT, /bytes the pinned document and Kasumi encoders cannot emit/],
    ]);
    // Both writers sampled at(50) and later sealed its hour; one sample streamed, so its final
    // calendar was appended after the stock fields. The other sample replaced its original open calendar.
    const reachable = networkId('HOUR', at(50)), early = { start: at(17), end: at(50) };
    const earlySides = { private: { samples: asSamples(serialOutside(at(17), at(49))), catchups: [{ first: early.start, closing: early.end }] } };
    await expectPasses([['changing-seal-after-fresh-sample', {
      reference: reseal(reachable), private: async (directory) => {
        await reseal(reachable)(directory);
        await withRepository(directory, async (repository) => {
          const row = (await repository.get('networkSnapshots', reachable))!;
          const { calendarFlows, ...rest } = row.data;
          await repository.deleteMany('networkSnapshots', [reachable]);
          await repository.upsert({ ...row, data: { ...rest, calendarFlows } });
        });
      },
    }, earlySides, { session: early }]], (_label, receipt) => expect(receipt.encodingOnly.byCollection.networkSnapshots).toBe(1));
  }, HEAVY_TIMEOUT_MS * 8);

  it('checks the writer encoding of a parent flush performed on the first session block', async () => {
    const session = { start: at(65), end: at(80) };
    const sides = { private: { samples: asSamples([...serialOutside(at(65), at(79)), at(80)]), catchups: [{ first: at(65), closing: at(80) }] } };
    const id = networkId('DEFAULT', at(64));
    await expectPasses([['parent-flush-control', {}, sides, { session }]]);
    await expectFailures([['parent-flush-literal-id', { private: literalId('networkSnapshots', id) }, id,
      /bytes the pinned document and Kasumi encoders cannot emit/, sides, { session }]]);
  }, HEAVY_TIMEOUT_MS * 2);

  it('applies the Stats BLOCK account rule to a canonical height recovered from the data', async () => {
    const id = `block-${P}`, key = keyOf(['d', 'networkSnapshots', id]);
    const damaged = (directory: string) => {
      const value = decodeRaw(rawGet(directory, key)) as [number, number, number, number, Record<string, unknown>];
      rawCommit(directory, [{ key, value: encodeValue([2, null, value[2], value[3] & ~4, { ...value[4], blockHeight: P, accounts: 123, accountCountAvailable: true }]) }]);
    };
    await expectFailures([['data-height-accounts', shared(damaged), id, /BLOCK row carries the account counts/]]);
    // The same fallback feeds the BLOCK sample inventory, the nested rolling check, and the open-calendar
    // evidence collected by refresh height. These deliberately non-writer envelopes still fail the physical check.
    const chart = `asset-${XOR}-BLOCK-${P}`, timeRow = `asset-${XOR}-DEFAULT-${bucket(300, timeFor(P))}`;
    const positions = (directory: string) => {
      const ids = [['assetSnapshots', chart], ['assetSnapshots', timeRow], ...TYPES.map((type) => ['networkSnapshots', networkId(type, P)])];
      const writes = ids.map(([collection, id]) => {
        const key = keyOf(['d', collection!, id!]);
        const stored = decodeRaw(rawGet(directory, key)) as [number, number, number, number, Record<string, unknown>];
        return { key, value: encodeValue([2, null, stored[2], stored[3] & ~4,
          { ...stored[4], blockHeight: P, ...(id === timeRow ? { mint: '987654321' } : {}) }]) };
      });
      rawCommit(directory, writes);
    };
    const run = await pair('data-height-bookkeeping', shared(positions));
    try {
      const { status, receipt } = runTool(run);
      expect(status, show(receipt)).toBe(1);
      expect(details(receipt!).some((entry) => entry.id === timeRow && /its mint .* is not /.test(entry.reason))).toBe(true);
      for (const side of ['private', 'reference']) {
        expect(receipt!.requiredIdenticalEvidence.calendarSeals[side].refreshesWithCache).toBeGreaterThan(0);
      }
      expect(details(receipt!).some((entry) => entry.id === XOR && /holds no sample of it at P/.test(entry.reason))).toBe(false);
      expect(details(receipt!).some((entry) => /counted 3 listed assets but sampled 2/.test(entry.reason))).toBe(false);
    } finally { run.cleanup(); }
  }, HEAVY_TIMEOUT_MS);

  it('decides what a refresh owed per restart history, so a wider restart interval never rejects a pair', async () => {
    // The live writer's own catch-up before the clone ([at(5), at(50)]) skipped the serial sample at(25) in both
    // databases. The private writer then restarted over [at(51), at(75)] and drained a session over [at(90), at(100)].
    const preClone = { first: at(5), closing: at(50) };
    const heights = asSamples(serialOutside(at(25), at(25)));
    const startup: Sides = { private: { samples: heights, catchups: [preClone, { first: at(51), closing: at(75) }, { first: at(90), closing: at(100) }] },
      reference: { samples: heights, catchups: [preClone] } };
    const session = { start: at(90), end: at(100) };
    // The private writer restarted at its tip at(80) without a backfill, and its refresh at P read no denomination.
    const tip: Sides = { private: { catchups: [{ first: SESSION.start, closing: SESSION.end }, { first: at(81), closing: at(80) }] } };
    // One refresh reads one denomination for all its assets: the failed read nulls every asset's rows at P.
    const atP = rows.private.filter((row) => row.collection === 'assetSnapshots' && row.blockHeight === P && !row.data.closeEvidence);
    expect(atP.length).toBe(15);
    const unavailable = { private: replace(atP.map((row) => withData(row, { denominator: null }))) };
    await expectPasses([
      ['startup-narrow', {}, startup, { session, startup: { start: at(51), end: at(75) } }],
      // Widening the interval admits histories that diverged before at(25); the reference owes no sample there under the
      // histories that diverged later, and those survive.
      ['startup-wide', {}, startup, { session, startup: { start: at(5), end: at(75) } }],
      ['rollback-narrow', unavailable, tip, { rollback: { start: at(81), end: at(81) } }],
      // Widening the interval to P admits a closing refresh at P: both writers sampled P themselves under every history.
      ['rollback-wide', unavailable, tip, { rollback: { start: at(81), end: P } }],
    ], (label, receipt) => {
      expect(receipt.restartHistories.surviving, label).toBeGreaterThan(0);
      if (label === 'startup-wide') {
        const surviving = receipt.windows.find((window: { name: string }) => window.name === 'startup').evidence.surviving;
        expect(surviving.startRange[0]).toBeGreaterThan(at(25));
      }
      if (label.startsWith('rollback')) expect(receipt.allowlisted.examples.filter((item: { denominationUnavailable?: boolean }) => item.denominationUnavailable).length).toBeGreaterThan(0);
    });
    // The obligations still bind every history: the reference's serial refresh at P, after any divergence the wide
    // interval admits, left no sample.
    // Every entity the refresh at P sampled: the primary ones and the background assets and pool (helpers BACKGROUND).
    const lost = [...ENTITIES, ...BACKGROUND].map(([collection, entity]) => [collection, `${CHART_NAME[collection]}-${entity}-BLOCK-${P}`] as const);
    await expectFailures([['startup-wide-serial-lost', { reference: async (directory: string) => {
      for (const [collection, id] of lost) await remove(collection, [id])(directory);
    } }, undefined, new RegExp(`the reference writer refreshed serially at ${P}, but the reference database holds no chart sample there`), startup,
      { session, startup: { start: at(10), end: at(75) } }]]);
  }, HEAVY_TIMEOUT_MS * 6);

  it('reports undecodable core, indexed order and network aggregate primaries as row findings', async () => {
    const suffix = find('orderBookOrders', row => row.blockHeight === P).id;
    const old = find('orderBookOrders', row => row.blockHeight === at(25)).id;
    for (const [collection, id, both] of [['assets', XOR, false], ['orderBookOrders', suffix, true], ['orderBookOrders', old, true]] as const) {
      // The truncated header deliberately looks inherited. Its book uses the order as evidence.
      const value = id === old ? Buffer.from([0x95, 2, 1, 1, 0xc1]) : Buffer.from([0xc1]);
      const corrupt = (directory: string) => rawCommit(directory, [{ key: keyOf(['d', collection, id]), value }]);
      await expectFailures([['corrupt-' + collection, both ? shared(corrupt) : { private: corrupt }, id, /does not decode/]], (_label, receipt) => {
        expect(receipt.unexplained.byKind.undecodable).toBe(1);
        if (!both) expect(receipt.consistency.coreReconciliation.reference.holds).toBe(true);
      });
    }
    // A network aggregate that does not decode is neither seal evidence nor an owed seal: the row is the finding.
    const network = networkId('HOUR', at(-600));
    for (const both of [false, true]) {
      const corrupt = (directory: string) => rawCommit(directory, [{ key: keyOf(['d', 'networkSnapshots', network]), value: Buffer.from([0xc1]) }]);
      await expectFailures([[`corrupt-network-${both}`, both ? shared(corrupt) : { private: corrupt }, network, /./]], (_label, receipt) => {
        expect(receipt.unexplained.byKind.undecodable).toBe(1);
      });
    }
  }, HEAVY_TIMEOUT_MS * 3);

  it('allows a private streaming refresh after the session on each current network bucket', async () => {
    const session = { start: at(17), end: at(50) };
    const sides = { private: { samples: asSamples([at(0), at(50), at(75), P]), catchups: [{ first: session.start, closing: session.end }] } };
    const bare = TYPES.map((type) => {
      const { calendarFlows, ...data } = networkAggregate(type, P).data;
      return { ...networkAggregate(type, P), data };
    });
    await expectPasses([['stream-after-session', { private: replace(bare) }, sides, { session }]], (_label, receipt) => {
      expect(receipt.requiredIdenticalEvidence.calendarSeals.private.refreshesStreamed).toBeGreaterThan(0);
      expect(receipt.measurement['outside-windows']['networkSnapshots:DAY'].differing).toBe(1);
    });
  }, HEAVY_TIMEOUT_MS);

  it('rejects a private historical seal when all its post-clone refreshes streamed', async () => {
    const startup = { start: at(10), end: at(14) }, session = { start: at(16), end: P };
    const sides = { private: { samples: asSamples([at(0), at(14), P]), catchups: [
      { first: startup.start, closing: startup.end }, { first: session.start, closing: P }] } };
    const open = networkAggregate('HOUR', 28_190_750);
    const streamed = (heights: number[]) => (directory: string) => withRepository(directory, async (repo) => {
      await repo.upsert(open);
      for (const height of heights) for (const type of TYPES) {
        const row = await repo.get('networkSnapshots', networkId(type, height));
        if (row?.blockHeight !== height || !Object.hasOwn(row.data, 'listedAssets')) continue;
        const { calendarFlows, ...data } = row.data;
        await repo.upsert({ ...row, data });
      }
    });
    const run = await pair('streamed-historical-seal', { private: streamed([at(14), P]), reference: streamed([at(25), at(50), at(75), P]) }, sides);
    try {
      const control = runTool({ ...run, startup, session });
      expect(control.status, show(control.receipt)).toBe(0);
      const cache = control.receipt!.requiredIdenticalEvidence.calendarSeals.private;
      expect(cache).toMatchObject({ refreshesWithCache: 0, refreshesStreamed: 2, sealsOwed: 0 });
      await replace([withData(open, { calendarFlows: networkAggregate('HOUR', 28_190_764, false, true).data.calendarFlows })])(run.privateDirectory);
      const damaged = runTool({ ...run, startup, session, out: join(run.directory, 'sealed.json') });
      expect(damaged.status, show(damaged.receipt)).toBe(1);
      expect(details(damaged.receipt!).some((item) => item.id === open.id && /seal/.test(item.reason))).toBe(true);
      expect(damaged.receipt!.restartHistories).toEqual({ admitted: 6, evaluated: 6, surviving: 0 });

      // The same restart streamed at 914, but its process can complete the old hour on
      // its first cache-backed refresh later, at P. The reference continues streaming.
      await replace(TYPES.map(type => networkAggregate(type, P)))(run.privateDirectory);
      const later = runTool({ ...run, startup, session, out: join(run.directory, 'later-cache.json') });
      expect(later.status, show(later.receipt)).toBe(0);
      expect(later.receipt!.requiredIdenticalEvidence.calendarSeals.private).toMatchObject({ refreshesWithCache: 1, refreshesStreamed: 1 });
    } finally { run.cleanup(); }
  }, HEAVY_TIMEOUT_MS * 3);

  it('reports no surviving history once any network row is unexplained', async () => {
    // One refresh writes its four full rows with the same stocks: the reference's DEFAULT row of at(50) alone counts no pool.
    const missing = `asset-${XOR}-BLOCK-${at(75)}`;
    await expectFailures([['mandatory-chart-obligation', { reference: remove('assetSnapshots', [missing]) }, missing, /sampled the chart entities/]],
      (_label, receipt) => {
        expect(receipt.restartHistories).toEqual({ admitted: 1, evaluated: 1, surviving: 0 });
        expect(receipt.windows[0].evidence.surviving).toEqual({ count: 0, closings: [], startRange: null });
      });
    const row = find('networkSnapshots', (candidate) => candidate.id === networkId('DEFAULT', at(50)));
    await expectFailures([['stock-disagreement', { reference: replace([withData(row, { activePools: 0 })]) }, row.id, /disagree in their stock fields/]],
      (_label, receipt) => {
        expect(receipt.unexplained.byKind).toEqual({ 'network-sample': 1 });
        expect(receipt.restartHistories).toEqual({ admitted: 1, evaluated: 1, surviving: 0 });
      });
  }, HEAVY_TIMEOUT_MS * 2);
});
