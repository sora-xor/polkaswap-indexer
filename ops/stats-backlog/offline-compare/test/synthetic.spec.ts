import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { callDocument, legacyChild, rewriteFieldOrder } from './helpers.js';
import { Packr } from 'msgpackr';
import { encodeAddress } from '@polkadot/util-crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { readConfig } from '../../../../src/config.js';
import { MemoryRepository } from '../../../../src/repository/memory.js';
import { ChainIndexer } from '../../../../src/worker/chain.js';
import { STATS_CURSOR_ID, STATS_RECONCILIATION_ID } from '../../../../src/stats-recovery.js';
import type { IndexerDocument } from '../../../../src/repository/types.js';
import { createPersistedWorkerStatusDocument } from '../../../../src/worker/status.js';
import { rocksCompactIndexKeysForDocument } from '../../../../src/repository/rocksdb.js';
import { admission, prefix } from '../../../../tests/chain-stats-backlog-fixture.js';
import { historyWireAlias } from '../../../../src/history-transaction-alias.js';
import { buildAssetHourlyCloseDocumentsAtBoundary, deriveAssetPrices, HOURLY_HISTORY_ASSETS, HOURLY_HISTORY_GENESIS,
  selectHourlyHistoryTargets } from '../../../../src/worker/hourly-history.js';
// @ts-expect-error -- plain ESM module of the tool
import { percentChange } from '../lib/allowlist.mjs';
import {
  ACCOUNT, accountTransaction, ADDON, ADMISSION_DIGEST, at, BACKGROUND, baseDocuments, blockRow, BOUNDARY, bucket, buildBase, heightsBetween, T0, chainStateDocument, chartRows, CLOSED_HOUR_BEFORE, coreRows, CREATION,
  cutWalTail, decodeRaw, doc, encodeValue, ENTITIES, type Evidence, FAILING_ADDON, FAKE_ADDON, FIRST, HEAVY_TIMEOUT_MS, hashFor, historyRows, keyOf, markerFor, networkAggregate,
  closeHour, DAI, networkRowsFor, ORDER_BOOK, P, priceOf, rawCommit, rawGet, RELEASE, runTool, samplesOf, scratch, seededPair, serializedCalendar, SESSION, sideDocuments, type SideOptions, STABLE_POOL, STREAMED_FROM,
  streamedClone, streamedRow, TOOL, timeFor, useEvidence, VAL, withRepository, writeEvidence, XOR,
} from './helpers.js';

let base = '';
let root = '';
let evidence: Evidence;
const rows = { private: baseDocuments('private'), reference: baseDocuments('reference') };
const find = (collection: string, predicate: (row: IndexerDocument) => boolean, side: 'private' | 'reference' = 'reference') =>
  rows[side].find((row) => row.collection === collection && predicate(row))!;
const require = createRequire(import.meta.url);
const POOL = `${XOR}-${VAL}`;
const ASSET_IDS = [XOR, VAL, DAI];
/** Every chart entity a refresh samples, with its id prefix. */
const SAMPLED = [...ENTITIES, ...BACKGROUND].map(([collection, entity]) => [collection, entity,
  ({ assetSnapshots: 'asset', poolSnapshots: 'pool', orderBookSnapshots: 'orderBook' } as const)[collection]] as const);
const BLOCK = (list: IndexerDocument[]) => list.filter((row) => row.data.type === 'BLOCK');
const chartId = (prefixName: string, entity: string, type: string, height: number, width: number) =>
  `${prefixName}-${entity}-${type}-${type === 'BLOCK' ? height : bucket(width, timeFor(height))}`;

beforeAll(async () => {
  expect(RELEASE, 'OFFLINE_COMPARE_RELEASE must name the release root (use run-tests.sh)').not.toBe('');
  root = scratch('synthetic');
  base = join(root, 'base');
  await buildBase(base);
  evidence = writeEvidence(join(root, 'evidence'));
  useEvidence(evidence);
}, HEAVY_TIMEOUT_MS);
afterAll(() => { useEvidence(null); if (root) rmSync(root, { recursive: true, force: true }); });

type Mutation = (directory: string) => Promise<unknown> | unknown;
async function pair(label: string, mutate: { private?: Mutation; reference?: Mutation } = {}, sides: { private?: SideOptions; reference?: SideOptions } = {}) {
  const created = await seededPair(base, label, sides);
  if (mutate.private) await mutate.private(created.privateDirectory);
  if (mutate.reference) await mutate.reference(created.referenceDirectory);
  return created;
}
const upsert = (list: IndexerDocument[]) => async (directory: string) => withRepository(directory, async (repository) => { await repository.upsertMany(list); });
const remove = (collection: IndexerDocument['collection'], ids: string[]) => async (directory: string) =>
  withRepository(directory, async (repository) => { await repository.deleteMany(collection, ids); });
/** Replace rows regardless of their stored height (the repository otherwise keeps the higher version). */
const replace = (list: IndexerDocument[]) => async (directory: string) => withRepository(directory, async (repository) => {
  for (const row of list) await repository.deleteMany(row.collection, [row.id]);
  await repository.upsertMany(list);
});
const withData = (row: IndexerDocument, data: Record<string, unknown>): IndexerDocument => ({ ...row, data: { ...row.data, ...data } });
type Detail = { id?: string; kind: string; reason: string };
const details = (receipt: Record<string, any>): Detail[] => receipt.unexplained.details;
const reasonFor = (receipt: Record<string, any>, id: string) => details(receipt).find((item) => item.id === id)?.reason;
const reasonsFor = (receipt: Record<string, any>, id: string) => details(receipt).filter((item) => item.id === id).map((item) => item.reason);
const ohlc = (row: IndexerDocument, field: string, values: Record<string, string>) => withData(row, { [field]: { ...(row.data[field] as object), ...values } });
const show = (receipt: Record<string, any> | null) => JSON.stringify(receipt?.error ?? receipt?.unexplained?.details?.slice(0, 4));

describe('offline comparison on synthetic writer databases', () => {
  it('passes a writer-consistent pair and records the evidence', async () => {
    const run = await pair('consistent');
    try {
      const { status, receipt } = runTool(run);
      expect(status, show(receipt)).toBe(0);
      expect(receipt!.verdicts).toEqual({ historyIdentical: true, requiredIdentical: true });
      expect(receipt!.checkpoint).toMatchObject({ height: P, timestamp: timeFor(P) });
      expect(receipt!.checkpoint.statsState.private).toMatchObject({ problems: [], capabilities: { coreViewsReady: true, indexedBlock: P } });
      expect(receipt!.checkpoint.evidence.filter((item: { configured: boolean }) => item.configured).map((item: { name: string }) => item.name))
        .toEqual(['accountCreation', 'tonswapCampaign']);
      expect(receipt!.checkpoint.markerChecks.accountCreationChain).toEqual({ from: FIRST - 1, through: P, blocksChecked: P - FIRST + 2 });
      expect(receipt!.databases.reference.alignedSequence).toBe(receipt!.databases.reference.sequenceBounds.last);
      expect(receipt!.scope).toMatch(/retained at P/);
      const groups = receipt!.requiredIdenticalEvidence.historyGroups;
      for (const group of ['historyElements', 'accountTransactions', 'vaultEvents', 'xorBurns',
        'orderBookOrders', 'networkBlockRows', 'statsCursor', 'chainState']) {
        expect(groups[group].private, group).toBeGreaterThan(0);
        expect(groups[group].identicalBytes, group).toBe(groups[group].private);
      }
      const variants = receipt!.requiredIdenticalEvidence.windowHistory.historyElements.byVariant;
      expect(Object.keys(variants)).toEqual(expect.arrayContaining(['liquidityProxy.swap', 'ethBridge.transferToSidechain', 'bridgeProxy.mint',
        'bridgeMultisig.asMulti', 'poolXYK.depositLiquidity']));
      expect(receipt!.requiredIdenticalEvidence.windowHistory.networkBlockRows.rows).toBe(SESSION.end - SESSION.start + 1);
      // The session skipped the serial samples at(50) and at(75) and sampled at its closing block at(80).
      const session = receipt!.measurement.session;
      // (Three assets, two pools and one book are sampled at every refresh.)
      for (const [collection, entities] of [['assetSnapshots', 3], ['poolSnapshots', 2], ['orderBookSnapshots', 1]] as const) {
        expect(session[`${collection}:BLOCK`], collection).toMatchObject({ onlyReference: 2 * entities, onlyPrivate: entities, differing: 0 });
        expect(session[`${collection}:BLOCK`].buckets.map((item: { bucket: number }) => item.bucket)).toEqual([at(50), at(75), at(80)]);
      }
      expect(session['assetSnapshots:BLOCK'].fields['data.supply']).toMatchObject({ missingInPrivate: 6, missingInReference: 3 });
      expect(session['assetSnapshots:DEFAULT']).toMatchObject({ differing: 3 });
      // Five one-VAL buys at a price of five, plus their live storage and a one-VAL ask at six.
      const book = coreRows().find(row => row.id === ORDER_BOOK)!;
      expect(book.data).toMatchObject({ baseAssetReserves: String(10n ** 18n), quoteAssetReserves: String(50n * 10n ** 18n),
        price: '5.5', volumeDayUSD: '87.5' });
      expect(networkAggregate('DAY', P).data).toMatchObject({ activeOrderBooks: 1, orderBookLiquidityUSD: '177.5', liquidityUSD: '1857.5' });
      // Every published price and pool liquidity was recomputed from the registered assets and the published reserves.
      expect(receipt!.requiredIdenticalEvidence.coreCoherence.fromSources.private).toEqual({ assets: 3, pools: 2, priced: 3 });
      expect(Object.keys(session['poolSnapshots:DEFAULT'].fields)).toEqual(expect.arrayContaining(['data.baseAssetReserves']));
      expect(session['networkSnapshots:DEFAULT'].fields['data.liquidityUSD']).toMatchObject({ missingInPrivate: 1 });
      expect(receipt!.windows[0].evidence).toMatchObject({ privateOnlyBlockSamples: [at(80)], referenceOnlyBlockSamples: [at(50), at(75)] });
      expect(receipt!.consistency.coreReconciliation.private).toMatchObject({ holds: true, markerValid: true, streams: true });
      expect(receipt!.consistency.differingDocumentIndexKeys.mismatches).toBe(0);
      expect(receipt!.consistency.countKeyVerdicts).toMatchObject({ unexplained: 0 });
      expect(receipt!.counts.metaKeys.indexCount.allowlisted).toBeGreaterThan(0);
      expect(receipt!.release.packages.every((item: { filesSha256: string }) => /^[0-9a-f]{64}$/.test(item.filesSha256))).toBe(true);
      expect(receipt!.tool.files.map((file: { path: string }) => file.path)).toEqual(expect.arrayContaining(['lib/engine.mjs', 'lib/evidence.mjs']));
      expect(runTool(run).status).toBe(2);
    } finally { run.cleanup(); }
  }, HEAVY_TIMEOUT_MS);

  const historyCases: Array<[string, IndexerDocument['collection'], (row: IndexerDocument) => boolean]> = [
    ['historyElements', 'historyElements', (row) => row.blockHeight === at(60)],
    ['historyCalls', 'historyCalls', (row) => row.blockHeight === at(60)],
    ['accountTransactions', 'accountTransactions', (row) => row.blockHeight === at(60)],
    ['accountTrades', 'accountTrades', (row) => row.blockHeight === at(75)],
    ['vaultEvents', 'vaultEvents', (row) => row.blockHeight === at(75)],
    ['orderBookOrders', 'orderBookOrders', (row) => row.blockHeight === at(75)],
    ['xorBurns', 'xorBurns', () => true],
    ['accountMeta', 'accountMeta', () => true],
    ['accounts', 'accounts', () => true],
  ];
  it.each(historyCases)('fails a changed %s row', async (_name, collection, predicate) => {
    const legacy = collection === 'historyCalls' || collection === 'accountTrades' ? legacyChild(collection, at(collection === 'historyCalls' ? 60 : 75)) : null;
    const row = legacy ?? find(collection, predicate);
    const run = await pair(`changed-${collection}`, { ...(legacy ? { reference: upsert([legacy]) } : {}),
      private: upsert([withData(row, { amount: '999', tampered: true })]) });
    try {
      const { status, receipt } = runTool(run);
      expect(status).toBe(1);
      expect(receipt!.verdicts).toEqual({ historyIdentical: false, requiredIdentical: false });
      expect(details(receipt!)).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'document', collection, id: row.id })]));
    } finally { run.cleanup(); }
  }, HEAVY_TIMEOUT_MS);

  it.each([['historyElements'], ['historyCalls'], ['vaultEvents']] as const)('fails a missing %s row', async (collection) => {
    const row = collection === 'historyCalls' ? legacyChild(collection, SESSION.start)
      : find(collection, (candidate) => (candidate.blockHeight ?? 0) >= SESSION.start && (candidate.blockHeight ?? 0) <= SESSION.end);
    const run = await pair(`missing-${collection}`, { reference: upsert([row]), private: remove(collection, [row.id]) });
    try {
      const { status, receipt } = runTool(run);
      expect(status).toBe(1);
      expect(details(receipt!)).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'document', collection, id: row.id,
        state: 'onlyReference' }), expect.objectContaining({ kind: 'count-inconsistent', collection })]));
    } finally { run.cleanup(); }
  }, HEAVY_TIMEOUT_MS);

  it('fails a changed network BLOCK row, a stats cursor and an hourly close', async () => {
    const hour = find('assetSnapshots', (row) => Boolean(row.data.closeEvidence), 'private');
    const run = await pair('block-row', { private: upsert([blockRow(at(65), { transactions: 99 }),
      withData(find('updatesStreams', (row) => row.id === STATS_CURSOR_ID), { tonswapCampaignSha256: 'e'.repeat(64) }),
      ohlc(hour, 'priceUSD', { close: '9' })]) });
    try {
      const { status, receipt } = runTool(run);
      expect(status).toBe(1);
      expect(details(receipt!).map((item) => item.id)).toEqual(expect.arrayContaining([`block-${at(65)}`, STATS_CURSOR_ID, hour.id]));
      expect(reasonFor(receipt!, hour.id)).toMatch(/block-transaction fields/);
    } finally { run.cleanup(); }
  }, HEAVY_TIMEOUT_MS);

  it('joins a successful private-only denomination read to all the finalized closes from that block', async () => {
    const before = CLOSED_HOUR_BEFORE;
    const session = { start: SESSION.start, end: before };
    const samples: Array<[number, number]> = [...samplesOf('reference').filter((h) => h < session.start || h > before), before]
      .sort((a, b) => a - b).map((h) => [h, 0]);
    const run = await pair('boundary-denomination', {}, { private: { samples, catchups: [{ first: session.start, closing: before }] } });
    try {
      const control = runTool({ ...run, session });
      expect(control.status, show(control.receipt)).toBe(0);
      for (const directory of [run.privateDirectory, run.referenceDirectory]) {
        await withRepository(directory, async (repo) => {
          for (const { id } of HOURLY_HISTORY_ASSETS) {
            const close = await repo.get('assetSnapshots', `asset-${id}-HOUR-${bucket(3_600, timeFor(before))}`);
            expect(close?.data.denominator).toBe('1000');
            await repo.upsert(withData(close!, { denominator: '331' }));
          }
        });
      }
      const changed = runTool({ ...run, session, out: `${run.out}-changed` });
      expect(changed.status, show(changed.receipt)).toBe(1);
      expect(details(changed.receipt!).some(({ reason }) => reason.includes(`successful asset BLOCK read at ${before}`))).toBe(true);
      expect(changed.receipt!.restartHistories.surviving).toBe(0);
    } finally { run.cleanup(); }
  }, HEAVY_TIMEOUT_MS * 2);

  it('rejects a finalized close claimed by both copies for the hour still open at P', async () => {
    const id = `asset-${XOR}-HOUR-${bucket(3_600, timeFor(P))}`;
    const claim = (side: 'private' | 'reference') => {
      const row = rows[side].find((item) => item.id === id)!;
      return upsert([withData(row, { closeEvidence: { kind: 'finalized-hour-close' }, priceUSD: { ...(row.data.priceUSD as object), close: null } })]);
    };
    const run = await pair('unfinalized-hour', { private: claim('private'), reference: claim('reference') });
    try {
      const { status, receipt } = runTool(run);
      expect(status, show(receipt)).toBe(1);
      expect(reasonsFor(receipt!, id).join('\n')).toMatch(/without adjacent finalized blocks bracketing its hour/);
    } finally { run.cleanup(); }
  }, HEAVY_TIMEOUT_MS);

  it('allowlists a closing sample at another price: open, high and low from each side\'s own samples, and the day opens it moved', async () => {
    // The closing reserves price XOR at 10.5 and both VAL and its pool at 9.5; the book quotes 12.5; every other sample at the base prices.
    const samples = samplesOf('private').map((height) => [height, height === SESSION.end ? 7 : 0] as [number, number]);
    const withCore = (changes: Record<string, Record<string, unknown>>) => coreRows().map((row) => (changes[row.id] ? withData(row, changes[row.id]!) : row));
    // Today's private DAY rows open at the closing sample (its first sample of the day); the reference's at at(75).
    const core = withCore({ [XOR]: { priceChangeDay: percentChange(priceOf('assetSnapshots', 7), priceOf('assetSnapshots')) },
      [VAL]: { priceChangeDay: percentChange('9.5', '2.5') },
      [ORDER_BOOK]: { priceChangeDay: percentChange(priceOf('orderBookSnapshots', 7), priceOf('orderBookSnapshots')) } });
    const marker = markerFor(core, '22222222-2222-4222-8222-222222222222');
    const run = await pair('closing-price', { private: upsert([...core, marker]) }, { private: { samples } });
    try {
      const { status, receipt } = runTool(run);
      expect(status, show(receipt)).toBe(0);
      const session = receipt!.measurement.session;
      expect(Object.keys(session['assetSnapshots:DEFAULT'].fields)).toEqual(expect.arrayContaining(['data.priceUSD.high', 'data.priceUSD.open']));
      expect(session['assets:assetDayOpen']).toMatchObject({ differing: 2 });
      expect(session['orderBooks:orderBookDayOpen']).toMatchObject({ differing: 1 });
      expect(receipt!.measurement.run['updatesStreams:reconciliation'].fields).toMatchObject({ 'data.generation': 1, 'data.normalizedRowsSha256': 1 });
    } finally { run.cleanup(); }
    // An open or a high no sample explains, and a day change the private refresh at P could not have computed.
    const atP = sideDocuments('private', { samples }).find((row) => row.id === chartId('asset', XOR, 'DEFAULT', P, 300))!;
    const opened = ohlc(atP, 'priceUSD', { open: '9' });
    const highered = ohlc(atP, 'priceUSD', { high: '99' });
    // The round-nine reproduction: the exact same pool and XOR prices, but the fixture formerly left VAL at 2.5.
    const valUnmoved = sideDocuments('private').filter(row => row.collection === 'assetSnapshots' && row.data.assetId === VAL);
    const stableSample = BLOCK(chartRows('assetSnapshots', DAI, SESSION.end))[0]!;
    const staleCore = core.map(row => row.id === VAL ? withData(row, { priceChangeDay: '0' }) : row);
    const arbitrary = withCore({ [XOR]: { priceChangeDay: '-61.1' } });
    for (const [label, mutation, id, pattern] of [
      ['closing-repriced-stable', upsert([ohlc(stableSample, 'priceUSD', { open: '2', high: '2', low: '2', close: '2' }), ...core, marker]),
        stableSample.id, /fixed USD price of 1/],
      ['closing-split-price', upsert([...valUnmoved, ...staleCore, markerFor(staleCore)]), `pool-${POOL}-BLOCK-${SESSION.end}`,
        /sampled pool price .* does not match its target asset's BLOCK price/],
      ['closing-open', upsert([opened, ...core, marker]), atP.id, /private open 9 is not 10.5, what its own samples produced/],
      ['closing-high', upsert([highered, ...core, marker]), atP.id, /private high 99 is not 10.5, what its own samples produced/],
      ['closing-day-change', upsert([...arbitrary, markerFor(arbitrary)]), XOR, /its refresh at P computed/],
      // The reference's row copied: identical rows, but the private writer's first sample of the bucket closed at 10.5.
      ['closing-open-copied', upsert([find('assetSnapshots', (row) => row.id === atP.id), ...core, marker]), atP.id,
        /the row both databases hold: the private open\/high 3.5\/3.5 is not 10.5\/10.5/],
    ] as const) {
      const failing = await pair(label, { private: mutation }, { private: { samples } });
      try {
        const { status, receipt } = runTool(failing);
        expect(status, label).toBe(1);
        expect(reasonsFor(receipt!, id).join('\n'), `${label} ${show(receipt)}`).toMatch(pattern);
      } finally { failing.cleanup(); }
    }
    // The closing price moved the private day open, but the private core kept the reference's change: a shared row is checked.
    const keptCore = await pair('closing-core-kept', {}, { private: { samples } });
    try {
      const { status, receipt } = runTool(keptCore);
      expect(status).toBe(1);
      expect(details(receipt!).find((item) => item.kind === 'derived' && item.id === XOR)?.reason).toMatch(/its refresh at P computed/);
    } finally { keptCore.cleanup(); }
    // Without the closing price, a day change no open explains.
    const unsourced = withCore({ [XOR]: { priceChangeDay: '-61.1' } });
    const plain = await pair('day-change-unsourced', { private: upsert([...unsourced, markerFor(unsourced)]) });
    try {
      const { status, receipt } = runTool(plain);
      expect(status).toBe(1);
      expect(reasonFor(receipt!, XOR)).toMatch(/its refresh at P computed 0/);
    } finally { plain.cleanup(); }
  }, HEAVY_TIMEOUT_MS * 2);

  it('fails chart samples the writer could not have produced', async () => {
    const run = await pair('chart-impossible', { private: async (directory) => {
      await upsert([
        ...BLOCK(chartRows('assetSnapshots', XOR, at(53))), // neither a serial height nor the closing block
        withData(find('poolSnapshots', (row) => row.id === chartId('pool', POOL, 'DEFAULT', P, 300), 'private'), { liquidityUSD: '1.5', poolTokenPriceUSD: '0.5' }),
        withData(find('orderBookSnapshots', (row) => row.id === chartId('orderBook', ORDER_BOOK, 'HOUR', P, 3_600), 'private'), { orderBookId: 'other' }),
      ])(directory);
      await replace([BLOCK(chartRows('assetSnapshots', XOR, at(25), 3))[0]!])(directory); // both sampled at(25)
      // The private closing sample with a high no fresh sample can have.
      const closingBlock = BLOCK(chartRows('orderBookSnapshots', ORDER_BOOK, SESSION.end))[0]!;
      await replace([ohlc(closingBlock, 'price', { high: '9000' })])(directory);
      // The refresh at P published the book but the private database holds no sample of it at P.
      await remove('orderBookSnapshots', [`orderBook-${ORDER_BOOK}-BLOCK-${P}`])(directory);
      // The private row of a bucket it last sampled at at(25), with reserves its sample did not have.
      await replace([withData(find('poolSnapshots', (row) => row.id === chartId('pool', POOL, 'DEFAULT', at(25), 300), 'private'),
        { baseAssetReserves: '9000' })])(directory);
    } });
    try {
      const { status, receipt } = runTool(run);
      expect(status).toBe(1);
      expect(reasonFor(receipt!, `asset-${XOR}-BLOCK-${at(53)}`)).toMatch(/not a closing refresh/);
      expect(reasonFor(receipt!, chartId('pool', POOL, 'DEFAULT', P, 300))).toMatch(/(?:liquidityUSD|poolTokenPriceUSD) is not the state its sample/);
      expect(reasonFor(receipt!, chartId('orderBook', ORDER_BOOK, 'HOUR', P, 3_600))).toMatch(/does not match its key/);
      expect(reasonFor(receipt!, `asset-${XOR}-BLOCK-${at(25)}`)).toMatch(/both writers sampled/);
      expect(reasonFor(receipt!, chartId('pool', POOL, 'DEFAULT', at(25), 300))).toMatch(/baseAssetReserves is not the state its sample/);
      expect(reasonFor(receipt!, `orderBook-${ORDER_BOOK}-BLOCK-${SESSION.end}`)).toMatch(/not one flat price/);
      expect(details(receipt!).some((item) => item.id === ORDER_BOOK && /holds no sample of it at P/.test(item.reason))).toBe(true);
    } finally { run.cleanup(); }
    const outside = await pair('chart-outside', { private: replace([chartRows('assetSnapshots', XOR, at(0), 4).find((row) => row.data.type === 'DEFAULT')!]) });
    try {
      const { status, receipt } = runTool(outside);
      expect(status).toBe(1);
      expect(reasonFor(receipt!, chartId('asset', XOR, 'DEFAULT', at(0), 300))).toMatch(/outside every catch-up window/);
    } finally { outside.cleanup(); }
  }, HEAVY_TIMEOUT_MS);

  it('checks rows both databases hold, and buckets neither holds, against each side\'s own samples and writes', async () => {
    const privateDefault = find('assetSnapshots', (row) => row.id === chartId('asset', XOR, 'DEFAULT', at(25), 300), 'private');
    const poolDefault = chartId('pool', POOL, 'DEFAULT', at(25), 300);
    const networkDefault = find('networkSnapshots', (row) => row.id === `network-all-DEFAULT-${bucket(300, timeFor(at(25)))}`);
    const networkHour = `network-all-HOUR-${bucket(3_600, timeFor(at(25)))}`;
    const run = await pair('held-by-both', {
      private: async (directory) => {
        await upsert([BLOCK(chartRows('assetSnapshots', XOR, at(75)))[0]!])(directory); // the reference's sample the session skipped
        await upsert([BLOCK(chartRows('poolSnapshots', POOL, at(90)))[0]!])(directory); // with the reference's below: a shared off-serial sample
        await replace([networkDefault])(directory); // the reference's serial row of a bucket the session flushed
        await remove('poolSnapshots', [poolDefault])(directory);
        await remove('networkSnapshots', [networkHour])(directory);
      },
      reference: async (directory) => {
        await upsert([BLOCK(chartRows('poolSnapshots', POOL, at(90)))[0]!])(directory);
        await replace([privateDefault])(directory); // the private writer's row of a bucket the reference sampled later
        await remove('poolSnapshots', [poolDefault])(directory);
        await remove('networkSnapshots', [networkHour])(directory);
      },
    });
    try {
      const { status, receipt } = runTool(run);
      expect(status).toBe(1);
      expect(reasonFor(receipt!, `asset-${XOR}-BLOCK-${at(75)}`)).toMatch(/a height the session skipped/);
      const offSerial = reasonsFor(receipt!, `pool-${POOL}-BLOCK-${at(90)}`).join('\n');
      expect(offSerial).toMatch(/serial live writer never samples/);
      expect(offSerial).toMatch(/does not match its target asset's BLOCK price/);
      expect(reasonFor(receipt!, privateDefault.id)).toMatch(new RegExp(`reference writer last sampled this bucket at ${at(50)}`));
      expect(reasonFor(receipt!, poolDefault)).toMatch(/neither database holds the DEFAULT row/);
      expect(reasonsFor(receipt!, networkDefault.id).join('\n')).toMatch(new RegExp(`private .*last wrote this bucket at ${at(64)} \\(flow\\)`));
      expect(reasonFor(receipt!, networkHour)).toMatch(/neither database holds the network row/);
    } finally { run.cleanup(); }
  }, HEAVY_TIMEOUT_MS);

  it('checks the inventory at P, the hourly closes, the BLOCK height index and shared payloads', async () => {
    const OTHER = `0x02${'77'.repeat(31)}`;
    const shared = (mutate: Mutation) => ({ private: mutate, reference: mutate });
    const hour = find('assetSnapshots', (row) => Boolean(row.data.closeEvidence));
    const bookDefault = find('orderBookSnapshots', (row) => row.id === chartId('orderBook', ORDER_BOOK, 'DEFAULT', P, 300));
    const { price: _price, ...priceless } = bookDefault.data;
    const blockIndex = (height: number) => keyOf(rocksCompactIndexKeysForDocument(blockRow(height)).find((parts) => parts[2] === 'y-b')!);
    const miskeyed = (height: number) => keyOf([...(rocksCompactIndexKeysForDocument(blockRow(height)).find((parts) => parts[2] === 'y-b')!).slice(0, 4),
      `2:0008:${height}:5`, `block-${height}`]);
    for (const [label, mutate, id, pattern] of [
      ['invented-entity', { private: upsert(chartRows('assetSnapshots', OTHER, P)) }, OTHER, /does not publish/],
      ['pool-chameleon', { private: replace([withData(find('poolSnapshots', (row) => row.id === `pool-${POOL}-BLOCK-${SESSION.end}`, 'private'),
        { chameleonAssetReserves: '100' })]) }, `pool-${POOL}-BLOCK-${SESSION.end}`, /chameleon/],
      ['listed-assets', { private: replace((['DEFAULT', 'HOUR', 'DAY', 'MONTH'] as const).map((type) => withData(networkAggregate(type, P), { listedAssets: 9 }))) },
        `network-all-DAY-${bucket(86_400, timeFor(P))}`, /listed assets/],
      ['close-evidence', shared(upsert([withData(hour, { closeEvidence: { ...(hour.data.closeEvidence as object), nextBlockHash: `0x${'99'.repeat(32)}` } })])),
        hour.id, /evidence is not the boundary's blocks/],
      ['shared-priceless', shared(replace([{ ...bookDefault, data: priceless }])), bookDefault.id, /writer's fields/],
      ['index-miskeyed', shared((directory: string) => rawCommit(directory, [{ key: blockIndex(at(51)) }, { key: miskeyed(at(51)), value: encodeValue(1) }])),
        undefined, /BLOCK height index holds/],
    ] as const) {
      const run = await pair(label, mutate as { private?: Mutation; reference?: Mutation });
      try {
        const { status, receipt } = runTool(run);
        expect(status, label).toBe(1);
        const reasons = details(receipt!).filter((item) => (id === undefined ? true : item.id === id)).map((item) => item.reason).join('\n');
        expect(reasons, `${label} ${show(receipt)}`).toMatch(pattern);
      } finally { run.cleanup(); }
    }
    // An optional read one writer could not complete: null beside a valid nominator count is allowed.
    const counted = markerFor(coreRows(), '44444444-4444-4444-8444-444444444444');
    const nullable = await pair('nominator-null', { private: upsert([{ ...counted, data: { ...counted.data, nominatorCount: 4 } }]) });
    try {
      const { status, receipt } = runTool(nullable);
      expect(status, show(receipt)).toBe(0);
    } finally { nullable.cleanup(); }
  }, HEAVY_TIMEOUT_MS * 2);

  it('fails rows a writer would have rewritten later, explicit zero counts, and an unpublished copy', async () => {
    const dayAt75 = chartRows('assetSnapshots', XOR, at(75)).find((row) => row.data.type === 'DAY')!;
    const defaultAtP = networkAggregate('DEFAULT', P);
    const { liquidityUSD: _dropped, ...withoutLiquidity } = defaultAtP.data;
    const run = await pair('stale', {
      private: async (directory) => {
        await replace([dayAt75])(directory); // the private writer sampled this day again at P (its BLOCK row at P)
        await replace([{ ...defaultAtP, data: withoutLiquidity }])(directory); // its serial sample at P writes every stock field
        rawCommit(directory, [{ key: keyOf(['m', 'indexCount', 'historyElements', 'a-t', 'cnNobody']), value: encodeValue(0) }]);
      },
    });
    try {
      const { status, receipt } = runTool(run);
      expect(status).toBe(1);
      expect(reasonFor(receipt!, dayAt75.id)).toMatch(/last sampled this bucket at/);
      expect(reasonFor(receipt!, defaultAtP.id)).toMatch(/does not carry the writer's fields/);
      expect(details(receipt!).some((item) => item.kind === 'meta-indexCount' && /not a positive integer/.test(item.reason))).toBe(true);
    } finally { run.cleanup(); }
    const marker = markerFor(coreRows());
    const pending = await pair('reference-pending', { reference: upsert([{ ...marker, data: { ...marker.data, ready: false } }]) });
    try {
      const { status, receipt } = runTool(pending);
      expect([status, receipt!.error.code]).toEqual([2, 'reference-not-published']);
    } finally { pending.cleanup(); }
  }, HEAVY_TIMEOUT_MS);

  it('fails network rows whose flows, calendars or seals disagree with the writer', async () => {
    const flushed = networkAggregate('DEFAULT', at(64), false, true);
    const calendar = flushed.data.calendarFlows as Record<string, unknown>;
    const run = await pair('network-tampered', { private: replace([
      withData(flushed, { calendarFlows: { ...calendar, fees: '1' } }),
      withData(networkAggregate('DEFAULT', P), { swaps: 99 }),
      withData(networkAggregate('HOUR', P), { liquidityUSD: '9000' }),
    ]) });
    try {
      const { status, receipt } = runTool(run);
      expect(status).toBe(1);
      expect(reasonFor(receipt!, flushed.id)).toMatch(/calendarFlows that hold fees/);
      expect(reasonFor(receipt!, `network-all-DEFAULT-${bucket(300, timeFor(P))}`)).toMatch(/rolling swaps/);
      expect(reasonsFor(receipt!, `network-all-HOUR-${bucket(3_600, timeFor(P))}`).join('\n')).toMatch(/not the sum of its parts/);
    } finally { run.cleanup(); }
    const unsealed = await pair('network-unsealed', { private: replace([networkAggregate('DEFAULT', at(64), false, false)]) });
    try {
      const { status, receipt } = runTool(unsealed);
      expect(status).toBe(1);
      // (The private refresh at P, whose rows prove its calendar cache, would also have completed this calendar.)
      expect(reasonsFor(receipt!, flushed.id).join('\n')).toMatch(/lacks the sealed calendar/);
    } finally { unsealed.cleanup(); }
  }, HEAVY_TIMEOUT_MS);

  it('allowlists a restart window only when it is named, infers its history, and reports what it cannot decide', async () => {
    // A startup restart that skipped the serial sample at(25) and closed at at(28). Both databases share a sample at
    // at(11) from before the clone (the live writer's own restart), so S is in [at(12), at(25)] and the first DEFAULT
    // bucket (ending at(14)) may or may not hold its flush; this private writer started at at(12) and did.
    const shared = [at(11)];
    const samples = samplesOf('private').filter((height) => height !== at(25)).concat(at(28), ...shared).sort((a, b) => a - b)
      .map((height) => [height, 0] as [number, number]);
    const referenceSamples = samplesOf('reference').concat(shared).sort((a, b) => a - b).map((height) => [height, 0] as [number, number]);
    // The shared sample at at(11) was the live writer's own restart (no backfill: it closed at its tip) before the clone.
    const liveRestart = { first: at(12), closing: at(11) };
    const catchups = [liveRestart, { first: at(12), closing: at(28) }, { first: SESSION.start, closing: SESSION.end }];
    const run = await pair('startup-window', {}, { private: { samples, catchups }, reference: { samples: referenceSamples, catchups: [liveRestart] } });
    try {
      const withWindow = runTool({ ...run, startup: { start: at(10), end: at(35) } });
      expect(withWindow.status, show(withWindow.receipt)).toBe(0);
      expect(withWindow.receipt!.measurement.startup['assetSnapshots:BLOCK']).toMatchObject({ onlyReference: 3, onlyPrivate: 3 });
      expect(withWindow.receipt!.windows.find((window: { name: string }) => window.name === 'startup')).toMatchObject({ exact: false,
        closingBlock: at(28), evidence: { closingCandidates: [at(28)], startRange: [at(12), at(25)] } });
      const flush = withWindow.receipt!.allowlisted.examples.find((item: { id: string }) => item.id === `network-all-DEFAULT-${bucket(300, timeFor(at(0)))}`);
      expect(flush).toMatchObject({ uncertain: true });
      // Fourteen starts are admitted for the one closing block; the flush keeps those that indexed the bucket's next block.
      expect(withWindow.receipt!.restartHistories).toMatchObject({ admitted: 14, evaluated: 14 });
      expect(withWindow.receipt!.restartHistories.surviving).toBeGreaterThan(0);
      expect(withWindow.receipt!.restartHistories.surviving).toBeLessThan(14);
      expect(runTool({ ...run, out: join(run.directory, 'without.json') }).status).toBe(1);
      // The same interval named as a rollback (which must follow the session) is refused.
      const rollback = runTool({ ...run, rollback: { start: at(10), end: at(35) }, out: join(run.directory, 'rollback.json') });
      expect([rollback.status, rollback.receipt!.error.code]).toEqual([2, 'window']);
    } finally { run.cleanup(); }
  }, HEAVY_TIMEOUT_MS);

  it('fails a named restart no sample supports, and keeps deciding the rows a later serial sample wrote', async () => {
    const defaultAtP = networkAggregate('DEFAULT', P);
    const run = await pair('restart-unsupported', { private: remove('networkSnapshots', [defaultAtP.id]) });
    try {
      const { status, receipt } = runTool({ ...run, rollback: { start: at(85), end: at(95) } });
      expect(status).toBe(1);
      expect(receipt!.windows.find((window: { name: string }) => window.name === 'rollback')).toMatchObject({ exact: false, closingBlock: null });
      expect(details(receipt!).some((item) => item.kind === 'window-evidence' && /no restart history/.test(item.reason))).toBe(true);
      expect(reasonFor(receipt!, defaultAtP.id)).toMatch(new RegExp(`private row is missing, but that side last wrote this bucket at ${P} \\(full\\)`));
      // No combination of histories explains every row: none survives, and later rows keep their own reasons.
      expect(receipt!.restartHistories).toEqual({ admitted: 0, evaluated: 0, surviving: 0 });
    } finally { run.cleanup(); }
  }, HEAVY_TIMEOUT_MS);

  const shared = (mutate: Mutation) => ({ private: mutate, reference: mutate });
  type FailingCase = readonly [string, { private?: Mutation; reference?: Mutation }, string | undefined, RegExp];
  /** Each case is one pair that must fail with a reason matching its pattern (on its row, or anywhere without an id). */
  const expectFailures = async (cases: readonly FailingCase[], check?: (label: string, receipt: Record<string, any>) => void) => {
    for (const [label, mutate, id, pattern] of cases) {
      const run = await pair(label, mutate);
      try {
        const { status, receipt } = runTool(run);
        expect(status, `${label} ${show(receipt)}`).toBe(1);
        const reasons = details(receipt!).filter((item) => (id === undefined ? true : item.id === id)).map((item) => item.reason).join('\n');
        expect(reasons, `${label} ${show(receipt)}`).toMatch(pattern);
        check?.(label, receipt!);
      } finally { run.cleanup(); }
    }
  };

  it('fails missing closing samples, missing hourly closes and closes that contradict their boundary', async () => {
    const closingSamples = ([['asset', XOR], ['pool', POOL], ['orderBook', ORDER_BOOK]] as const).map(([name, entity]) => `${name}-${entity}-BLOCK-${SESSION.end}`);
    const hour = find('assetSnapshots', (row) => row.data.assetId === XOR && Boolean(row.data.closeEvidence));
    const evidenceOf = (row: IndexerDocument) => row.data.closeEvidence as Record<string, unknown>;
    // A base target the pinned state does not register: closed without metadata, the same row on both sides.
    const valClose = find('assetSnapshots', (row) => row.data.assetId === HOURLY_HISTORY_ASSETS[2]!.id && Boolean(row.data.closeEvidence));
    await expectFailures([
      // The session's closing refresh sampled every entity; the serial sample at P overwrote its time buckets.
      ['closing-samples', { private: remove('assetSnapshots', [closingSamples[0]!]) }, closingSamples[0], /closing refresh sampled every chart entity/],
      ['closing-samples-all', { private: async (directory: string) => {
        await remove('assetSnapshots', [closingSamples[0]!])(directory);
        await remove('poolSnapshots', [closingSamples[1]!])(directory);
        await remove('orderBookSnapshots', [closingSamples[2]!])(directory);
      } }, closingSamples[2], /closing refresh sampled every chart entity/],
      // Every base target closes at every boundary, whatever the catalogue says.
      ['close-missing', shared(remove('assetSnapshots', [valClose.id])), valClose.id, /lacks the close/],
      ['catalogue-missing', shared(async (directory: string) => {
        await remove('updatesStreams', ['hourlyHistoryTargets-v1'])(directory);
        await remove('assetSnapshots', [valClose.id])(directory);
      }), valClose.id, /lacks the close/],
      // The writer stores the catalogue at the first boundary it closes: losing it alone fails.
      ['catalogue-only-missing', shared(remove('updatesStreams', ['hourlyHistoryTargets-v1'])), 'hourlyHistoryTargets-v1', /holds no hourly target catalogue/],
      ['catalogue-invalid', shared(upsert([doc('updatesStreams', 'hourlyHistoryTargets-v1', at(0), timeFor(at(0)), { targets: [{ id: XOR, symbol: 'XOR' }] })])),
        'hourlyHistoryTargets-v1', /lacks a base target/],
      // The writer's evidence of a close: a known availability, the market status and metadata it implies.
      ['close-enumerations', shared(upsert([withData(valClose, { closeEvidence: { ...evidenceOf(valClose), availability: 'bogus', marketStatus: 'bogus' } })])),
        valClose.id, /unknown availability/],
      ['close-market-status', shared(upsert([withData(valClose, { closeEvidence: { ...evidenceOf(valClose), marketStatus: 'priced' } })])),
        valClose.id, /market status contradicts its availability/],
      ['close-metadata', shared(upsert([withData(valClose, { closeEvidence: { ...evidenceOf(valClose), symbol: 'PSWAP' } })])),
        valClose.id, /metadata contradicts its availability/],
      // A close contradicting its own evidence.
      ['close-availability', shared(upsert([withData(hour, { closeEvidence: { ...evidenceOf(hour), availability: 'metadata-unavailable' } })])), hour.id,
        /contradicts its availability/],
      ['close-height', shared(replace([{ ...hour, blockHeight: hour.blockHeight! + 5 }])), hour.id, /evidence is not the boundary's blocks/],
      ['close-symbol', shared(upsert([withData(hour, { closeEvidence: { ...evidenceOf(hour), requestedSymbol: 'VAL' } })])), hour.id,
        /evidence is not the boundary's blocks/],
      // One boundary reads one denomination for every close it writes.
      ['close-denominator', shared(upsert([withData(valClose, { denominator: '2000' })])), undefined, /name different denominations/],
    ], (label, receipt) => {
      if (label === 'catalogue-missing') expect(receipt.requiredIdenticalEvidence.hourlyCloses.mandatory.boundaries).toBe(1);
    });
  }, HEAVY_TIMEOUT_MS * 3);

  it('fails impossible quantities and stocks, a book price no sample explains, late history and stray count keys', async () => {
    const closingXor = find('assetSnapshots', (row) => row.id === `asset-${XOR}-BLOCK-${SESSION.end}`, 'private');
    const closingPool = find('poolSnapshots', (row) => row.id === `pool-${POOL}-BLOCK-${SESSION.end}`, 'private');
    const fullAtP = (['DEFAULT', 'HOUR', 'DAY', 'MONTH'] as const).map((type) => networkAggregate(type, P));
    const late = historyRows(P + 1);
    const repriced = coreRows().map((row) => (row.collection === 'orderBooks' ? withData(row, { price: '6.5', priceExact: '6.5' }) : row));
    await expectFailures([
      // Quantities the writer serializes from a bigint.
      ['integer-supply', { private: replace([withData(closingXor, { supply: '1.5' })]) }, closingXor.id, /non-integer supply/],
      // A pool's token price is its liquidity over its token supply (9 over 3 tokens).
      ['pool-token-price', { private: replace([withData(closingPool, { poolTokenPriceUSD: '4' })]) }, closingPool.id,
        /pool token price that is not its liquidity over its token supply/],
      // Every full row at a sampled P, with stocks its published pools allow.
      ['full-row-missing', shared(remove('networkSnapshots', [fullAtP[0]!.id])), fullAtP[0]!.id, /full DEFAULT row at P is missing/],
      ['active-pools', shared(replace(fullAtP.map((row) => withData(row, { activePools: 999_999 })))), fullAtP[2]!.id, /active pools/],
      ['pool-liquidity', shared(replace(fullAtP.map((row) => withData(row, { poolLiquidityUSD: '90', liquidityUSD: '267.5' })))), fullAtP[2]!.id,
        /pool liquidity 90/],
      ['active-books', shared(replace(fullAtP.map((row) => withData(row, { activeOrderBooks: 5 })))), fullAtP[2]!.id, /5 active books of 1 published/],
      // The published book price must be one its sample at P could have come from.
      ['book-price', shared(upsert([repriced.find((row) => row.collection === 'orderBooks')!, markerFor(repriced)])), ORDER_BOOK,
        /no price at P is known/],
      // Immutable history ends at P; a count key outside the write scope is the same on both sides.
      ['history-after-P', shared(upsert(late)), late[0]!.id, /stamped after P/],
      ['count-out-of-scope', { private: (directory: string) => rawCommit(directory, [{ key: keyOf(['m', 'count', 'referrerRewards']), value: encodeValue(0) }]) },
        undefined, /outside the Stats write scope/],
      // ...and inside it, a count key only one side holds needs documents that differ.
      ['count-presence', { private: (directory: string) => rawCommit(directory, [{ key: keyOf(['m', 'count', 'markets']), value: encodeValue(0) }]) },
        undefined, /exists on one side only although its documents agree/],
    ]);
  }, HEAVY_TIMEOUT_MS * 3);

  it('bounds a book\'s extremes where a later order event hides the version a sample saw, and requires them exactly elsewhere', async () => {
    // An order event rewrites the order's one document: a fill after a window's first sample (at at(90); a fill names no
    // price, so the writer stores zero) showed the closing sample at at(80) its placement, which is no longer stored.
    const filled = doc('orderBookOrders', 'order-filled', at(90), timeFor(at(90)), { orderBookId: ORDER_BOOK, accountId: ACCOUNT, orderId: 1,
      type: 'Limit', status: 'Filled', isBuy: true, amount: '1', price: '0', timestamp: timeFor(at(90)), blockHeight: at(90), createdAtBlock: at(90) });
    const widths = { DEFAULT: 300, HOUR: 3_600, DAY: 86_400, MONTH: 30 * 86_400 } as const;
    const bookRows = (side: 'private' | 'reference') => (['DEFAULT', 'HOUR', 'DAY', 'MONTH'] as const).map((type) => find('orderBookSnapshots',
      (row) => row.id === chartId('orderBook', ORDER_BOOK, type, P, widths[type]), side));
    // The sample at P saw the fill (price 0) inside every rolling window: every row it wrote has that low.
    const seen = (side: 'private' | 'reference', changes: Record<string, string> = {}) => bookRows(side).map((row) => ohlc(row, 'price', { low: '0', ...changes }));
    // The placement the closing sample saw (priced 7) raised the private highs: only bounded now, so they stand...
    const run = await pair('order-filled', { private: upsert([filled, ...seen('private', { high: '7' })]), reference: upsert([filled, ...seen('reference')]) });
    try {
      const { status, receipt } = runTool(run);
      expect(status, show(receipt)).toBe(0);
      expect(receipt!.requiredIdenticalEvidence.notes.bookExtremesUnverified).toBeGreaterThan(0);
    } finally { run.cleanup(); }
    // ...but every row still covers what its samples certainly saw: their own closes and the stored versions (the fill at 0).
    const defaultAtP = bookRows('private')[0]!;
    const uncovered = await pair('order-filled-uncovered', { private: upsert([filled, ohlc(defaultAtP, 'price', { low: '5.2' }), ...seen('private').slice(1)]),
      reference: upsert([filled, ...seen('reference')]) });
    try {
      const { status, receipt } = runTool(uncovered);
      expect(status, show(receipt)).toBe(1);
      expect(reasonsFor(receipt!, defaultAtP.id).join('\n'), show(receipt))
        .toMatch(/private high\/low 5.5\/5.2 does not cover 5.5\/0, its own samples' closes and the orders they saw/);
    } finally { uncovered.cleanup(); }
    // A larger bucket's rolling windows contain the smaller one's: its extremes cover its own smaller rows' (100 there).
    const hourAtP = bookRows('private')[1]!;
    const nested = await pair('order-filled-nested', { private: upsert([filled, ...seen('private', { high: '7' }).map((row, index) =>
      (index === 0 ? ohlc(row, 'price', { high: '100' }) : row))]), reference: upsert([filled, ...seen('reference')]) });
    try {
      const { status, receipt } = runTool(nested);
      expect(status, show(receipt)).toBe(1);
      expect(reasonsFor(receipt!, hourAtP.id).join('\n'), show(receipt)).toMatch(/private high\/low 7\/0 does not cover 100\/0/);
    } finally { nested.cleanup(); }
    // Without a rewritten order the same high is refused: the stored orders are all the samples saw.
    const exact = await pair('book-high-exact', { private: upsert([ohlc(defaultAtP, 'price', { high: '7' })]) });
    try {
      const { status, receipt } = runTool(exact);
      expect(status, show(receipt)).toBe(1);
      expect(reasonsFor(receipt!, defaultAtP.id).join('\n'), show(receipt)).toMatch(/private high 7 is not 5.5, what its own samples produced/);
    } finally { exact.cleanup(); }
  }, HEAVY_TIMEOUT_MS * 3);

  it('requires a differing monthly book extreme to come from an exclusive sample', async () => {
    const id = chartId('orderBook', ORDER_BOOK, 'MONTH', P, 30 * 86_400);
    const month = find('orderBookSnapshots', (row) => row.id === id, 'private');
    const filled = withData(find('orderBookOrders', (row) => row.data.orderId === at(25)), { status: 'Filled' });
    // The hidden placement disappeared at 925, before the default timelines diverged at 950.
    const changes = (row: IndexerDocument) => ({ private: upsert([filled, row]), reference: upsert([filled]) });
    for (const high of ['100', '5.5']) {
      const run = await pair(`book-inherited-${high}`, changes(ohlc(month, 'price', { high })));
      try {
        const { status, receipt } = runTool(run);
        expect(status, show(receipt)).toBe(high === '5.5' ? 0 : 1);
        if (high === '100') expect(reasonsFor(receipt!, id).join(' ')).toMatch(/book high cannot come from the writers' shared and exclusive samples/);
        else expect(receipt!.requiredIdenticalEvidence.notes.bookExtremesNonNested).toBeGreaterThan(0);
      } finally { run.cleanup(); }
    }
  }, HEAVY_TIMEOUT_MS * 2);

  it('requires the exact monthly book extreme operand when the session ends at P with identical sample heights', async () => {
    const id = chartId('orderBook', ORDER_BOOK, 'MONTH', P, 30 * 86_400);
    // The session skipped no serial height. Both sides took 5.5, and the writer keeps exactly that operand.
    const session = { start: at(90), end: P };
    const sides = { private: { samples: samplesOf('reference').map((height) => [height, 0] as [number, number]),
      catchups: [{ first: session.start, closing: session.end }] } };
    const serialMonth = sideDocuments('private', sides.private).find((row) => row.id === id)!;
    const run = await pair('book-exact-operand', { private: upsert([ohlc(serialMonth, 'price', { high: '5.50000000000000000001' })]) }, sides);
    try {
      const { status, receipt } = runTool({ ...run, session });
      expect(status, show(receipt)).toBe(1);
      expect(reasonsFor(receipt!, id).join(' ')).toMatch(/private high 5.50000000000000000001 is not 5.5/);
    } finally { run.cleanup(); }
  }, HEAVY_TIMEOUT_MS);

  it('forces equal book extremes on writers that sampled alike, and containment where one sampled less', async () => {
    const MONTH = 30 * 86_400;
    const serial = samplesOf('reference').map((height) => [height, 0] as [number, number]);
    // An order of the book filled (its one document rewritten) on both sides before the databases diverged: a sample
    // before the fill saw a version that is no longer stored, so each row's own extremes are only bounded below.
    const filled = withData(find('orderBookOrders', (row) => row.data.orderId === at(75)), { status: 'Filled' });
    const monthId = chartId('orderBook', ORDER_BOOK, 'MONTH', P, MONTH);
    const month = (list: IndexerDocument[]) => list.find((row) => row.id === monthId)!;
    // The eighth review's pair: a session that skipped no serial sample and closed at the serial P, so both writers
    // sampled the book at the same heights and saw the same orders.
    const late = { start: at(90), end: P };
    const lateSides = { private: { samples: serial, catchups: [{ first: late.start, closing: late.end }] } };
    const lateRows = sideDocuments('private', lateSides.private);
    for (const [label, privateRows, expected] of [
      ['book-extremes-alike', [filled], 0],
      ['book-extremes-private-high', [filled, ohlc(month(lateRows), 'price', { high: '100' })], 1],
    ] as const) {
      const run = await pair(label, { private: upsert([...privateRows]), reference: upsert([filled]) }, lateSides);
      try {
        const { status, receipt } = runTool({ ...run, session: late });
        expect(status, `${label} ${show(receipt)}`).toBe(expected);
        if (expected === 0) {
          expect(receipt!.requiredIdenticalEvidence.notes.bookExtremesUnverified).toBeGreaterThan(0);
          expect(receipt!.requiredIdenticalEvidence.notes.bookExtremesMatched).toBeGreaterThan(0);
        } else {
          expect(reasonsFor(receipt!, monthId).join('\n'), show(receipt)).toMatch(/both writers sampled this bucket at the same heights, so its open, high and low must be equal/);
        }
      } finally { run.cleanup(); }
    }
    // A session that closed at the serial at(75): the private writer sampled a subset of the reference's heights, so its
    // range lies inside the reference's (which a sample it alone took may have widened).
    const early = { start: at(50), end: at(75) };
    const earlySides = { private: { samples: serial.filter(([height]) => height !== at(50)), catchups: [{ first: early.start, closing: early.end }] } };
    const earlyRows = sideDocuments('private', earlySides.private);
    for (const [label, mutate, expected] of [
      ['book-extremes-subset-beyond', { private: upsert([filled, ohlc(month(earlyRows), 'price', { high: '100' })]), reference: upsert([filled]) }, 1],
      ['book-extremes-superset-wider', { private: upsert([filled]), reference: upsert([filled, ohlc(month(rows.reference), 'price', { high: '100' })]) }, 0],
    ] as const) {
      const run = await pair(label, mutate, earlySides);
      try {
        const { status, receipt } = runTool({ ...run, session: early });
        expect(status, `${label} ${show(receipt)}`).toBe(expected);
        if (expected === 1) {
          expect(reasonsFor(receipt!, monthId).join('\n'), show(receipt))
            .toMatch(/private writer sampled this bucket only at heights the reference writer sampled too, so its range lies inside the reference's/);
        } else expect(receipt!.requiredIdenticalEvidence.notes.bookExtremesContained).toBeGreaterThan(0);
      } finally { run.cleanup(); }
    }
  }, HEAVY_TIMEOUT_MS * 4);

  it('reports a displaced reference refresh even when its retry lands on the private closing block', async () => {
    const session = { start: SESSION.start, end: at(76) };
    const samples = (heights: number[]) => heights.map((height) => [height, 0] as [number, number]);
    const run = await pair('displaced-to-private-close', {}, {
      private: { samples: samples([at(0), at(25), session.end, P]), catchups: [{ first: session.start, closing: session.end }] },
      reference: { samples: samples(samplesOf('reference').map((height) => height === at(75) ? session.end : height)) },
    });
    try {
      const { status, receipt } = runTool({ ...run, session });
      expect([status, receipt?.error?.code], show(receipt)).toEqual([2, 'inconclusive-refresh-displaced']);
      expect(receipt!.error.details).toMatchObject({ side: 'reference', height: at(76), owedRefresh: at(75), lastSampleBefore: at(50) });
      // The count sorts after the document scan detected displacement. Its independent
      // mismatch still decides the gate; schedule-dependent chart/index owners stay undecided.
      const count = keyOf(['m', 'count', 'historyElements']), original = rawGet(run.privateDirectory, count)!;
      rawCommit(run.privateDirectory, [{ key: count, value: encodeValue(Number(decodeRaw(original)) + 1) }]);
      const later = runTool({ ...run, session, out: join(run.directory, 'count.json') });
      expect(later.status, show(later.receipt)).toBe(1);
      expect(details(later.receipt!)).toEqual(expect.arrayContaining([expect.objectContaining({ collection: 'historyElements', kind: 'count-inconsistent' })]));
      expect(later.receipt!.consistency.indexVerdicts.undecided).toBeGreaterThan(0);
      expect(later.receipt!.restartHistories).toBeNull();
      rawCommit(run.privateDirectory, [{ key: count, value: original }]);
      const id = `asset-${VAL}-BLOCK-${at(50)}`;
      rawCommit(run.referenceDirectory, [{ key: keyOf(['d', 'assetSnapshots', id]), value: Buffer.from([0xc1]) }]);
      const corrupt = runTool({ ...run, session, out: join(run.directory, 'corrupt.json') });
      expect(corrupt.status, show(corrupt.receipt)).toBe(1);
      expect(details(corrupt.receipt!)).toEqual(expect.arrayContaining([expect.objectContaining({ id, kind: 'undecodable' })]));
      expect(corrupt.receipt!.scheduleUncertainty.code).toBe('inconclusive-refresh-displaced');
    } finally { run.cleanup(); }
  }, HEAVY_TIMEOUT_MS);

  it('stops undecided where a refresh was displaced or a pool or book left storage between two samples', async () => {
    const blocksAt = (height: number) => SAMPLED.flatMap(([collection, entity]) => BLOCK(chartRows(collection, entity, height)));
    const removeAt = (height: number) => async (directory: string) => {
      for (const [collection, entity, name] of SAMPLED) await remove(collection, [`${name}-${entity}-BLOCK-${height}`])(directory);
    };
    const displaced = (height: number) => async (directory: string) => { await removeAt(height)(directory); await upsert(blocksAt(height + 1))(directory); };
    // A complete refresh that failed after its block committed: the next block's refresh took the owed samples over.
    for (const [label, mutate, side, owed] of [
      ['displaced-serial', { reference: displaced(at(75)) }, 'reference', at(75)],
      ['displaced-closing', { private: displaced(SESSION.end) }, 'private', SESSION.end],
    ] as const) {
      const run = await pair(label, mutate);
      try {
        const { status, receipt } = runTool(run);
        expect([status, receipt!.error?.code], `${label} ${show(receipt)}`).toEqual([2, 'inconclusive-refresh-displaced']);
        expect(receipt!.error.details).toMatchObject({ side, height: owed + 1, owedRefresh: owed });
        expect(receipt!.verdicts).toEqual({ historyIdentical: false, requiredIdentical: false });
      } finally { run.cleanup(); }
    }
    // A pool the reference's serial refresh at at(75) did not sample, though it samples it before and after: it may have
    // left storage in between (the private writer took no sample there that could say).
    const lifecycle = await pair('lifecycle-pool', { reference: remove('poolSnapshots', [`pool-${POOL}-BLOCK-${at(75)}`]) });
    try {
      const { status, receipt } = runTool(lifecycle);
      expect([status, receipt!.error?.code], show(receipt)).toEqual([2, 'inconclusive-entity-lifecycle']);
      expect(receipt!.error.details).toMatchObject({ side: 'reference', height: at(75), collection: 'poolSnapshots', entity: POOL });
    } finally { lifecycle.cleanup(); }
    // After a session over [at(30), at(40)] both writers refreshed at at(75): where one sampled the pool there, it existed,
    // and the other's missing sample is a difference; where neither did, it is undecided again.
    const session = { start: at(30), end: at(40) };
    const sides = { private: { samples: [at(0), at(25), at(40), at(50), at(75), P].map((height) => [height, 0] as [number, number]),
      catchups: [{ first: session.start, closing: session.end }] } };
    const poolAt75 = remove('poolSnapshots', [`pool-${POOL}-BLOCK-${at(75)}`]);
    for (const [label, mutate, expected] of [['lifecycle-contradicted', { private: poolAt75 }, 1], ['lifecycle-both', { private: poolAt75, reference: poolAt75 }, 2]] as const) {
      const run = await pair(label, mutate, sides);
      try {
        const { status, receipt } = runTool({ ...run, session });
        expect(status, `${label} ${show(receipt)}`).toBe(expected);
        if (expected === 1) {
          expect(reasonsFor(receipt!, `pool-${POOL}-BLOCK-${at(75)}`).join('\n'), show(receipt))
            .toMatch(/the private refresh at \d+ sampled the chart entities that existed then, but not this one/);
        } else expect(receipt!.error.code).toBe('inconclusive-entity-lifecycle');
      } finally { run.cleanup(); }
    }
  }, HEAVY_TIMEOUT_MS * 4);

  it('expects the day change of a second refresh at P where a restart resampled the session\'s last block, and only there', async () => {
    // A session that ran to P: after midnight (at(65)) the private writer first sampled at its closing refresh at P, which
    // compared the book with yesterday's open (6.5, the sample at at(0)) and created today's DAY row. A restart that then
    // resampled P read that row, as the reference's refresh read the one its sample at at(75) had created: both give 0.
    const session = { start: at(50), end: P };
    const moved = (heights: number[]) => heights.map((height) => [height, height === at(0) ? 1 : 0] as [number, number]);
    const sides = { private: { samples: moved([at(0), at(25), P]), catchups: [{ first: session.start, closing: P }] },
      reference: { samples: moved(samplesOf('reference')), catchups: [] } };
    const single = percentChange(priceOf('orderBookSnapshots', 1), priceOf('orderBookSnapshots'));
    const withBook = (change: string) => {
      const core = coreRows().map((row) => (row.collection === 'assets' && row.id === XOR
        ? withData(row, { priceChangeWeek: percentChange(priceOf('assetSnapshots', 1), priceOf('assetSnapshots')) })
        : row.collection === 'assets' && row.id === VAL ? withData(row, { priceChangeWeek: percentChange('3.5', '2.5') })
        : row.id === ORDER_BOOK ? withData(row, { priceChangeDay: change }) : row));
      return upsert([...core, markerFor(core)]);
    };
    const restart = { start: P, end: P };
    for (const [label, privateChange, rollback, expected, pattern] of [
      // The restart resampled P: the private core holds the second refresh's 0.
      ['resampled-named', '0', restart, 0, null],
      ['resampled-unnamed', '0', undefined, 1, /a second refresh at P \(an empty restart there\) computed, but no surviving restart history has one/],
      // No restart: the private core holds the single refresh's change against yesterday's open.
      ['single-unnamed', single, undefined, 0, null],
      ['single-named', single, restart, 1, /a single refresh at P computed, but under every surviving restart history a restart resampled P/],
    ] as const) {
      const run = await pair(label, { private: withBook(privateChange), reference: withBook('0') }, sides);
      try {
        const { status, receipt } = runTool({ ...run, session, ...(rollback ? { rollback } : {}) });
        expect(status, `${label} ${show(receipt)}`).toBe(expected);
        if (pattern) expect(reasonsFor(receipt!, ORDER_BOOK).join('\n'), `${label} ${show(receipt)}`).toMatch(pattern);
        if (label === 'resampled-named') {
          expect(receipt!.windows.find((window: { name: string }) => window.name === 'rollback')).toMatchObject({ closingBlock: P,
            evidence: { closingCandidates: [P], startRange: [P + 1, P + 1] } });
        }
        if (label === 'single-unnamed') expect(receipt!.measurement.session['orderBooks:orderBookDayOpen']).toMatchObject({ differing: 1 });
      } finally { run.cleanup(); }
    }
    // A rollback interval may touch the session only at a checkpoint the session itself ended at.
    const refused = await pair('rollback-inside-session');
    try {
      const { status, receipt } = runTool({ ...refused, rollback: { start: SESSION.end, end: SESSION.end } });
      expect([status, receipt!.error.code]).toEqual([2, 'window']);
    } finally { refused.cleanup(); }
  }, HEAVY_TIMEOUT_MS * 4);

  it('accepts an empty restart at a shared tip in any interval naming it, and requires a restart\'s seals to be complete', async () => {
    // The live writer's own restart closed at its tip at(11) before the clone; the private writer then restarted there
    // without a backfill (S = at(12), C = at(11)): a wider interval naming it admits the same history.
    const tip = at(11);
    const sharedSamples = (side: 'private' | 'reference') => samplesOf(side).concat(tip).sort((a, b) => a - b).map((height) => [height, 0] as [number, number]);
    const liveRestart = { first: at(12), closing: tip };
    const empty = await pair('empty-restart', {}, { private: { samples: sharedSamples('private'), catchups: [liveRestart, { first: SESSION.start, closing: SESSION.end }] },
      reference: { samples: sharedSamples('reference'), catchups: [liveRestart] } });
    try {
      for (const [name, window] of [['narrow', { start: tip + 1, end: tip + 2 }], ['wide', { start: tip - 2, end: tip + 2 }]] as const) {
        const { status, receipt } = runTool({ ...empty, startup: window, out: join(empty.directory, `${name}.json`) });
        expect(status, `${name} ${show(receipt)}`).toBe(0);
      }
    } finally { empty.cleanup(); }
    // The startup restart of the window test (closing at(28)) seals retained HOUR buckets: sealing one proves its cache
    // held that bucket's preceding block, so every later bucket complete before its closing is sealed too.
    const samples = samplesOf('private').filter((height) => height !== at(25)).concat(at(28), tip).sort((a, b) => a - b)
      .map((height) => [height, 0] as [number, number]);
    const catchups = [liveRestart, { first: at(12), closing: at(28) }, { first: SESSION.start, closing: SESSION.end }];
    const sides = { private: { samples, catchups }, reference: { samples: sharedSamples('reference'), catchups: [liveRestart] } };
    // The bucket's last block.
    const lastOf = (offset: number) => {
      const end = bucket(3_600, timeFor(at(28))) - (offset - 1) * 3_600;
      let last = FIRST;
      while (timeFor(last) >= end) last -= 1;
      return last;
    };
    // The live writer streamed its analytics from the last sample of the hour two before at(28)'s on, its restart at the
    // tip included, so it completed no calendar afterwards: the clone holds both hours without one, and so do the
    // reference's later rows at at(11), at(50) and P. (A refresh of it that held its cache completes both hours with
    // whatever else it completes: calendar-writer.spec.ts drives the release's own code over these rows.)
    const own = { private: networkRowsFor(catchups).filter((row) => row.blockHeight! <= tip), reference: networkRowsFor([liveRestart]) };
    const unsealedHour = (offset: number) => streamedRow(networkAggregate('HOUR', Math.floor(lastOf(offset) / 25) * 25));
    expect([unsealedHour(2).blockHeight, own.private.find((row) => row.id === unsealedHour(1).id)?.blockHeight])
      .toEqual([STREAMED_FROM, unsealedHour(1).blockHeight]);
    // The seal appends the calendar to the row it finds, in the serializer's field order.
    const sealed = (offset: number) => withData(unsealedHour(offset), { calendarFlows: serializedCalendar(networkAggregate('HOUR', lastOf(offset), false, true)) });
    const streamed = (side: 'private' | 'reference') => streamedClone(own[side]);
    for (const [label, offsets, expected] of [['seal-selective', [2], 1], ['seal-selective-later', [1], 1], ['seal-complete', [2, 1], 0]] as const) {
      const sealedIds = new Set(offsets.map((offset) => sealed(offset).id));
      const run = await pair(label, { private: replace([...streamed('private').filter((row) => !sealedIds.has(row.id)), ...offsets.map(sealed)]),
        reference: replace(streamed('reference')) }, sides);
      try {
        const { status, receipt } = runTool({ ...run, startup: { start: at(10), end: at(35) } });
        expect(status, `${label} ${show(receipt)}`).toBe(expected);
        if (expected === 0) {
          // Each seal is the restart's: a difference of the calendar alone, beside rows the reference kept as cloned.
          for (const offset of offsets) expect(receipt!.allowlisted.examples.find((item: { id: string }) => item.id === sealed(offset).id),
            show(receipt)).toMatchObject({ state: 'differing', seal: true, window: expect.stringContaining('startup'), fields: [{ path: 'data.calendarFlows', missing: 'reference' }] });
          expect(receipt!.requiredIdenticalEvidence.calendarSeals.reference).toMatchObject({ refreshesWithCache: 0, sealsOwed: 0 });
          expect(receipt!.restartHistories.surviving).toBeGreaterThan(0);
        } else {
          const missing = sealed(offsets[0] === 2 ? 1 : 2).id;
          expect(reasonsFor(receipt!, missing).join('\n')).toMatch(/left this completed bucket unsealed/);
          expect(receipt!.restartHistories.surviving).toBe(0);
        }
        // A second restart that could also have made the seal (an empty rollback at P) entails at least as much: the
        // seal is the startup's, which owes the next bucket's too.
        if (label === 'seal-selective') {
          const both = runTool({ ...run, startup: { start: at(10), end: at(35) }, rollback: { start: at(99), end: at(100) },
            out: join(run.directory, 'both.json') });
          expect(both.status, `${label} with a rollback ${show(both.receipt)}`).toBe(1);
          expect(reasonsFor(both.receipt!, sealed(1).id).join('\n')).toMatch(/startup restart sealed the retained calendars from its cache on/);
        }
      } finally { run.cleanup(); }
    }
    // Rows no one writer can hold: the reference streamed at P, but refreshes of it completed the hour, the day and the
    // DEFAULT buckets that ended after its restart. The first of those refreshes completed both older hours as well.
    const openHours = [1, 2].map((offset) => networkAggregate('HOUR', Math.floor(lastOf(offset) / 25) * 25));
    const atP = (['DEFAULT', 'HOUR', 'DAY', 'MONTH'] as const).map((type) => streamedRow(networkAggregate(type, P)));
    const impossible = await pair('seal-complete-reference-cached', { private: replace([1, 2].map(sealed)), reference: replace([...openHours, ...atP]) }, sides);
    try {
      const { status, receipt } = runTool({ ...impossible, startup: { start: at(10), end: at(35) } });
      expect(status, show(receipt)).toBe(1);
      expect(reasonsFor(receipt!, sealed(1).id).join('\n')).toMatch(/reference refresh sealed the retained calendars from its cache on, but left this completed bucket unsealed/);
      expect(reasonsFor(receipt!, `network-all-DAY-${BOUNDARY - 86_400}`).join('\n')).toMatch(/the reference completed calendar has no eligible cache-backed refresh/);
      expect(receipt!.restartHistories.surviving).toBe(0);
    } finally { impossible.cleanup(); }
  }, HEAVY_TIMEOUT_MS * 5);

  it('ties a restart\'s closing refresh to every entity it sampled and to the assets its surviving rows count', async () => {
    // A startup restart that backfilled at(52)..at(55) and closed at at(55); the session then ran over [at(66), at(80)].
    // Nothing wrote the DEFAULT, HOUR and DAY buckets ending at at(64) afterwards: their private rows are the closing
    // refresh's full rows.
    const session = { start: at(66), end: at(80) }, startup = { start: at(51), end: at(60) }, closing = at(55);
    const samples = [at(0), at(25), at(50), closing, session.end, P].map((height) => [height, 0] as [number, number]);
    const sides = { private: { samples, catchups: [{ first: at(52), closing }, { first: session.start, closing: session.end }] } };
    const closingRows = (['DEFAULT', 'HOUR', 'DAY'] as const).map((type) => networkAggregate(type, closing));
    for (const [label, mutate, expected] of [
      ['restart-closing', undefined, 0],
      ['restart-closing-assets', replace(closingRows.map((row) => withData(row, { listedAssets: 9 }))), 1],
      // Without the pool's sample at at(55) no closing block is left: a closing refresh samples every entity that storage
      // held, and a pool sampled before and after it may have left storage in between. Nothing stored says: undecided.
      ['restart-closing-entity', remove('poolSnapshots', [`pool-${POOL}-BLOCK-${closing}`]), 2],
    ] as const) {
      const run = await pair(label, mutate ? { private: mutate } : {}, sides);
      try {
        const { status, receipt } = runTool({ ...run, session, startup });
        expect(status, `${label} ${show(receipt)}`).toBe(expected);
        if (label === 'restart-closing') {
          expect(receipt!.windows.find((window: { name: string }) => window.name === 'startup')).toMatchObject({ closingBlock: closing,
            evidence: { closingCandidates: [closing], startRange: [at(51), at(56)] } });
          expect(receipt!.restartHistories).toEqual({ admitted: 6, evaluated: 6, surviving: 6 });
          const target = HOURLY_HISTORY_ASSETS.find((asset) => asset.symbol === 'PSWAP')!;
          const id = `asset-${target.id}-HOUR-${BOUNDARY - 3600}`;
          for (const directory of [run.privateDirectory, run.referenceDirectory]) await remove('assetSnapshots', [id])(directory);
          const missing = runTool({ ...run, session, startup, out: join(run.directory, 'missing.json') });
          expect(missing.status, show(missing.receipt)).toBe(1);
          expect(reasonsFor(missing.receipt!, id)).toHaveLength(2);
          expect(missing.receipt!.restartHistories).toEqual({ admitted: 6, evaluated: 6, surviving: 0 });
          // The closing refresh's full rows stand against the reference's serial rows at at(50).
          expect(receipt!.allowlisted.examples.filter((item: { id: string }) => closingRows.some((row) => row.id === item.id))
            .map((item: { state: string }) => item.state)).toEqual(['differing', 'differing', 'differing']);
        }
        if (label === 'restart-closing-assets') {
          expect(reasonsFor(receipt!, closingRows[2]!.id).join('\n'), show(receipt))
            .toMatch(new RegExp(`the private refresh at ${closing} counted 9 listed assets but sampled 3`));
        }
        if (label === 'restart-closing-entity') {
          expect(receipt!.error, show(receipt)).toMatchObject({ code: 'inconclusive-entity-lifecycle', details: { side: 'private', height: closing, entity: POOL } });
          expect(receipt!.verdicts).toEqual({ historyIdentical: false, requiredIdentical: false });
        }
      } finally { run.cleanup(); }
    }
  }, HEAVY_TIMEOUT_MS * 2);

  it('requires every refresh after the divergence to sample every entity that existed, with one denomination', async () => {
    const OTHER = `0x02${'77'.repeat(31)}`;
    const skippedBySession = `asset-${XOR}-BLOCK-${at(75)}`;
    const closingXor = find('assetSnapshots', (row) => row.id === `asset-${XOR}-BLOCK-${SESSION.end}`, 'private');
    const otherAtClosing = chartRows('assetSnapshots', OTHER, SESSION.end).map((row) => (row.data.type === 'BLOCK' ? withData(row, { denominator: '2000' }) : row));
    await expectFailures([
      // The reference sampled the pool and the book at its serial height at(75), so it sampled XOR there too.
      ['reference-sample-missing', { reference: remove('assetSnapshots', [skippedBySession]) }, skippedBySession,
        /reference refresh at \d+ sampled the chart entities that existed then, but not this one/],
      // ...and the serial live writer refreshed there at all: losing every sample of that height fails as well.
      ['reference-refresh-missing', { reference: async (directory: string) => {
        await remove('assetSnapshots', [skippedBySession])(directory);
        await remove('poolSnapshots', [`pool-${POOL}-BLOCK-${at(75)}`])(directory);
        await remove('orderBookSnapshots', [`orderBook-${ORDER_BOOK}-BLOCK-${at(75)}`])(directory);
        for (const [collection, entity] of BACKGROUND) await remove(collection, [chartId(collection === 'assetSnapshots' ? 'asset' : 'pool', entity, 'BLOCK', at(75), 0)])(directory);
      } }, `block-${at(75)}`, /the reference writer refreshed serially at \d+, but the reference database holds no chart sample there/],
      // A denomination is null or a positive integer, one per refresh.
      ['denomination-malformed', { private: replace([withData(closingXor, { denominator: 'banana' })]) }, closingXor.id, /malformed denominator/],
      ['denominations-differ', { private: upsert(otherAtClosing) }, undefined, /private refresh at \d+ sampled assets with different denominations/],
      // An unavailable denomination is one side's own read: the serial live writer never refreshed at the session's
      // non-serial closing block, so a reference sample there (without a denomination) is not the private one's peer.
      ['denomination-invented-refresh', { reference: upsert(ASSET_IDS.flatMap((asset) => BLOCK(chartRows('assetSnapshots', asset, SESSION.end)))
        .map((row) => withData(row, { denominator: null }))) }, `asset-${XOR}-BLOCK-${SESSION.end}`, /both writers sampled this block, so the rows must be identical/],
    ]);
    // A refresh whose optional denomination read failed records null in every asset row it wrote: rows of one sample
    // height then differ only by it.
    const atP = rows.private.filter((row) => row.collection === 'assetSnapshots' && row.blockHeight === P && !row.data.closeEvidence);
    expect(atP.length).toBe(15);
    const unavailable = await pair('denomination-unavailable', { private: replace(atP.map((row) => withData(row, { denominator: null }))) });
    try {
      const { status, receipt } = runTool(unavailable);
      expect(status, show(receipt)).toBe(0);
      expect(receipt!.allowlisted.examples.some((item: { id: string }) => item.id === `asset-${XOR}-BLOCK-${P}`)).toBe(true);
    } finally { unavailable.cleanup(); }
  }, HEAVY_TIMEOUT_MS * 3);

  it('ties a network row to the version the clone held until a write after the divergence explains it', async () => {
    // The DEFAULT bucket holding at(0) ends at at(14), before the session: both writers last wrote it at at(0).
    const held = find('networkSnapshots', (row) => row.id === `network-all-DEFAULT-${bucket(300, timeFor(at(0)))}`);
    expect(held.blockHeight).toBe(at(0));
    const other = networkAggregate('DEFAULT', at(-1));
    expect(other.id).toBe(held.id);
    await expectFailures([
      ['clone-versions', { reference: replace([other]) }, held.id,
        new RegExp(`the reference row was written at ${other.blockHeight} .*that side last wrote this bucket at ${held.blockHeight}`)],
      ['clone-row-lost', { private: remove('networkSnapshots', [held.id]) }, held.id, /the clone held this row, but one database lacks it/],
    ], (_label, receipt) => expect(receipt.restartHistories.surviving).toBe(0));
    // The clone's row may predate the Stats write path's account normalization: both databases keep it.
    const counted = await pair('clone-accounts', shared(replace([withData(held, { accounts: 7, accountCountAvailable: true })])));
    try {
      const { status, receipt } = runTool(counted);
      expect(status, show(receipt)).toBe(0);
    } finally { counted.cleanup(); }
  }, HEAVY_TIMEOUT_MS * 2);

  it('fails an incoherent core, history wire aliases a row does not give, and late or re-encoded history', async () => {
    const core = coreRows();
    const withCore = (rewrite: (row: IndexerDocument) => IndexerDocument) => {
      const rewritten = core.map(rewrite);
      return shared(upsert([...rewritten, markerFor(rewritten)]));
    };
    const fullAtP = (['DEFAULT', 'HOUR', 'DAY', 'MONTH'] as const).map((type) => networkAggregate(type, P));
    // A history row of the session with its wire hash, and the alias that row gives (historyWireAlias).
    const wired = withData(find('historyElements', (row) => row.blockHeight === at(60)), { historyWireHashV1: `0x${'5b'.repeat(32)}` });
    const alias = historyWireAlias(wired)!;
    const orphan = { ...historyWireAlias({ ...wired, id: `0x${'5c'.repeat(32)}`, blockHeight: P + 1,
      data: { ...wired.data, historyWireHashV1: `0x${'5d'.repeat(32)}` } })! };
    const late = find('historyElements', (row) => row.blockHeight === at(90));
    const lateValue = (directory: string) => {
      // A v2 envelope without a header height keeps it in its data (the decoder restores it from there).
      const key = keyOf(['d', 'historyElements', late.id]);
      const stored = decodeRaw(rawGet(directory, key)) as unknown[];
      const data = { ...(stored[4] as Record<string, unknown>), blockHeight: P + 1 };
      rawCommit(directory, [{ key, value: encodeValue([2, null, stored[2], Number(stored[3]) & ~4, data]) }]);
    };
    await expectFailures([
      // One price map gives an asset and a pool their displayed and exact prices, and the streams name the published core.
      ['asset-price', withCore((row) => (row.collection === 'assets' ? withData(row, { priceUSDExact: null }) : row)), undefined,
        /publishes assets .* which one price map cannot give/],
      ['price-stream', withCore((row) => (row.id === 'price' ? withData(row, { data: JSON.stringify({ [XOR]: '3.5', [VAL]: '2' }) }) : row)), 'price',
        /price stream that is not its published assets' prices/],
      // A sum of truncations is at most n - 1 steps below the truncated sum; a positive book liquidity has an active book.
      // (One step above the truncated sum of two pools is inside the published values' bound, but not what the reserves give.)
      ['pool-rounding', shared(replace(fullAtP.map((row) => withData(row, { poolLiquidityUSD: '1680.00000001', liquidityUSD: '1857.50000001' })))),
        fullAtP[2]!.id, /reported 2 active pools and pool liquidity "1680.00000001", but its registered assets and published reserves give 2 and 1680/],
      ['book-active', shared(replace(fullAtP.map((row) => withData(row, { activeOrderBooks: 0 })))), fullAtP[2]!.id, /reported book liquidity 177.5 with 0 active books/],
      // With one active book, sampled at 177.5, the book liquidity cannot be 200; every refresh's stocks answer to its samples.
      ['book-upper', shared(replace(fullAtP.map((row) => withData(row, { orderBookLiquidityUSD: '200', liquidityUSD: '1880' })))), fullAtP[2]!.id,
        /reported book liquidity 200 with 1 active books/],
      ['stocks-serial', { reference: replace((['DEFAULT', 'HOUR', 'DAY'] as const).map((type) => withData(networkAggregate(type, at(50)),
        { activePools: 0, activeOrderBooks: 0, poolLiquidityUSD: '0', orderBookLiquidityUSD: '0', liquidityUSD: '0' }))) }, undefined,
        /reference refresh at \d+ reported 0 active pools and pool liquidity 0/],
      // An asset's pool liquidity is its reserves in the published pools, and its registration is its own.
      ['asset-liquidity', withCore((row) => (row.collection === 'assets' ? withData(row, { liquidity: '5' }) : row)), XOR, /pool liquidity .*not its reserves in the published pools/],
      ['registration', withCore((row) => (row.id === 'assetRegistration' ? withData(row, { data: JSON.stringify({ [XOR]: '{}' }) }) : row)), 'assetRegistration',
        /asset registration stream that is not its published assets/],
      // A wire alias is exactly what its history row gives, both ways; none lies beyond P.
      ['alias-missing', { private: upsert([wired]), reference: upsert([wired, alias]) }, wired.id, /private history row lacks the wire alias it gives/],
      ['alias-orphan', shared(upsert([orphan])), orphan.id, /stamped after P|not the alias its history row gives/],
      ['height-in-data', shared(lateValue), late.id, /stamped after P/],
    ]);
    const wiredPair = await pair('alias-consistent', shared(upsert([wired, alias, accountTransaction(wired)])));
    try {
      const { status, receipt } = runTool(wiredPair);
      expect(status, show(receipt)).toBe(0);
    } finally { wiredPair.cleanup(); }
  }, HEAVY_TIMEOUT_MS * 4);

  // Generate the observed Polkamarkt snapshots with the real writer (chain.ts:11719).
  const marketRows = (height: number) => {
    const writer = new ChainIndexer({ ...readConfig(), snapshotRetentionMode: 'all' }, new MemoryRepository());
    const key = { args: [1] };
    return writer['createPolkamarktMarketDocuments']([[key, { question: 'Market one' }]], [],
      [[key, { conditionId: 1, closeBlock: P + 100, collateralAsset: XOR, status: 'Open' }]],
      [], [], [[key, { totalYesShares: String(52n * 10n ** 18n), totalNoShares: String(48n * 10n ** 18n) }]],
      [], [], [], [], new Map(), height, timeFor(height), true);
  };

  it('requires each market sample’s missing or stale time buckets through P', async () => {
    const earlier = marketRows(at(75)), final = marketRows(P);
    // Both serial samples are after the session and within the same DEFAULT bucket.
    const session = { start: at(15), end: at(25) };
    const samples = heightsBetween(FIRST, P).filter((height) => height % 25 === 0).map((height) => [height, 0] as [number, number]);
    const run = await pair('market-buckets', shared(async (directory) => { await upsert(earlier)(directory); await upsert(final)(directory); }),
      { private: { samples, catchups: [{ first: session.start, closing: session.end }] }, reference: { samples } });
    try {
      // These deliberately injected rows exercise the existing shared-corruption checks. The Stats control in
      // session.spec.ts exercises the reachable refresh, which publishes zero market rows.
      const defaultRow = final.find((row) => row.data.type === 'DEFAULT')!;
      const stale = earlier.find((row) => row.data.type === 'HOUR')!;
      for (const directory of [run.privateDirectory, run.referenceDirectory]) {
        await remove('marketSnapshots', [defaultRow.id])(directory);
        await replace([stale])(directory);
      }
      const bad = runTool({ ...run, session, out: join(run.directory, 'bad-markets.json') });
      expect(bad.status, show(bad.receipt)).toBe(1);
      for (const side of ['private', 'reference']) expect(details(bad.receipt!)).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'chart-sample', side, id: defaultRow.id, reason: expect.stringContaining('row is missing') }),
        expect.objectContaining({ kind: 'chart-sample', side, id: stale.id, reason: expect.stringContaining('last BLOCK sample') }),
      ]));
    } finally { run.cleanup(); }
  }, HEAVY_TIMEOUT_MS);

  it('counts writer-qualified suffix insertions in their collection and each actual counted prefix', async () => {
    const event = (height: number, method = 'CollateralDeposit', occurrence = '') => doc('vaultEvents', `1-${height}-${method}${occurrence}`,
      height, timeFor(height), { vaultId: '1', block: height, timestamp: timeFor(height), type: method === 'CDPCreated' ? 'Created' : method, amount: '1' });
    const history = callDocument(P, `${P}-12`, 'system', 'remark', { remark: '' });
    const transaction = accountTransaction(history);
    const run = await pair('qualified-insertion', shared(upsert([event(at(30)), event(P), event(P, 'CollateralDeposit', '-2'), event(P, 'CDPCreated'),
      history, transaction])));
    try {
      // The baseline contributes one deposit at offsets 50, 75 and 100. P gains a second deposit and a creation.
      const good = runTool(run);
      expect(good.status, show(good.receipt)).toBe(0);
      const counts = good.receipt!.consistency.collectionCounts;
      for (const directory of [run.privateDirectory, run.referenceDirectory]) {
        rawCommit(directory, [{ key: keyOf(['m', 'count', 'vaultEvents']), value: encodeValue(0) },
          { key: keyOf(['m', 'indexCount', 'vaultEvents', 'v-t', '1']), value: encodeValue(2) }]);
      }
      const bad = runTool({ ...run, out: join(run.directory, 'bad-counts.json') });
      expect(bad.status, show(bad.receipt)).toBe(1);
      expect(counts.vaultEvents.insertedAfterClone).toEqual({ private: 5, reference: 5 });
      for (const collection of ['historyElements', 'accountTransactions']) {
        expect(counts[collection].insertedAfterClone, collection).toEqual({ private: 1, reference: 1 });
      }
      expect(bad.receipt!.consistency.collectionCounts.vaultEvents).toMatchObject({ stored: { private: 0, reference: 0 }, consistent: false });
      expect(details(bad.receipt!)).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'count-inconsistent', collection: 'vaultEvents', reason: expect.stringContaining('inserted after the clone') }),
        ...['private', 'reference'].map((side) => expect.objectContaining({ kind: 'meta-indexCount', side,
          reason: expect.stringContaining(`5 entries the ${side} writer inserted after the clone`) })),
      ]));
    } finally { run.cleanup(); }
  }, HEAVY_TIMEOUT_MS);

  it('checks malformed markers, each pinned endpoint hash and the timestamp of an unmarked legacy row', async () => {
    const end = blockRow(CREATION.throughBlock);
    const { accountCreationEvents, ...data } = end.data;
    const unmarked = { ...end, data };
    const run = await pair('prefix-legacy-end', shared(replace([unmarked])));
    try {
      const good = runTool(run);
      expect(good.status, show(good.receipt)).toBe(0);
      for (const [label, row, patterns] of [
        ['malformed-wrong-hash', withData(end, { accountCreationEvents: { ...(accountCreationEvents as object), count: -1, blockHash: `0x${'fa'.repeat(32)}` } }),
          [/carries a malformed account-creation marker/, /pinned account-creation prefix's end .* names another hash or time/]],
        ['present-null', withData(end, { accountCreationEvents: null }), [/carries a malformed account-creation marker/]],
        ['unmarked-wrong-time', { ...unmarked, timestamp: end.timestamp! + 1, data: { ...data, timestamp: end.timestamp! + 1 } },
          [/pinned account-creation prefix's end .* names another hash or time/]],
      ] as const) {
        for (const directory of [run.privateDirectory, run.referenceDirectory]) await replace([row])(directory);
        const bad = runTool({ ...run, out: join(run.directory, label + '.json') });
        expect(bad.status, show(bad.receipt)).toBe(1);
        for (const side of ['private', 'reference']) {
          for (const pattern of patterns) expect(bad.receipt!.checkpoint.statsState[side].problems.join('\n'), label).toMatch(pattern);
        }
      }
    } finally { run.cleanup(); }
  }, HEAVY_TIMEOUT_MS);

  it('keeps the bytes of rows and counts no writer rewrote, and requires a count key where documents were inserted', async () => {
    const reencode = (collection: string, id: string) => (directory: string) => {
      const key = keyOf(['d', collection, id]);
      rawCommit(directory, [{ key, value: Buffer.from(new Packr({ useRecords: false }).pack(decodeRaw(rawGet(directory, key)))) }]);
    };
    const early = find('historyElements', (row) => row.blockHeight === at(10));
    const ordersPrefix = keyOf(['m', 'indexCount', 'orderBookOrders', 'o-t', ORDER_BOOK]);
    await expectFailures([
      // A per-block row of the clone (before the divergence) keeps its bytes, and so does a chart row it held.
      ['clone-reencoded', { private: reencode('historyElements', early.id) }, early.id, /a per-block row the clone held was re-encoded/],
      ['clone-chart-reencoded', { private: reencode('assetSnapshots', `asset-${XOR}-DEFAULT-${bucket(300, timeFor(at(0)))}`) },
        `asset-${XOR}-DEFAULT-${bucket(300, timeFor(at(0)))}`, /a per-block row the clone held was re-encoded/],
      // The Stats write path clears a BLOCK row's account counts.
      ['block-accounts', shared(replace([withData(blockRow(at(60)), { accounts: 5, accountCountAvailable: true })])), `block-${at(60)}`,
        /BLOCK row carries the account counts the Stats write path clears/],
      // The pinned account-creation prefix's end row names the pinned hash.
      ['prefix-end-marker', shared(replace([withData(blockRow(FIRST - 2), { accountCreationEvents: { ...(blockRow(FIRST - 2).data.accountCreationEvents as object),
        blockHash: `0x${'fa'.repeat(32)}` } })])), undefined, /pinned account-creation prefix's end \d+ names another hash or time/],
      // The private writer inserted chart samples, so it holds the collection's count key (the reference holds three
      // more asset rows: its two skipped samples against the private closing one, of three assets).
      ['count-key-lost', { private: (directory: string) => rawCommit(directory, [{ key: keyOf(['m', 'count', 'assetSnapshots']) }]),
        reference: (directory: string) => rawCommit(directory, [{ key: keyOf(['m', 'count', 'assetSnapshots']), value: encodeValue(3) }]) },
        undefined, /holds documents of this collection the other lacks, but no collection count/],
      // A prefix count no differing document moves, written again in another encoding.
      ['prefix-reencoded', { private: (directory: string) => {
        const value = decodeRaw(rawGet(directory, ordersPrefix)) as number;
        const wide = Buffer.alloc(5); wide[0] = 0xce; wide.writeUInt32BE(value, 1);
        rawCommit(directory, [{ key: ordersPrefix, value: wide }]);
      } }, undefined, /an index prefix count was rewritten although no differing document moves it/],
    ]);
  }, HEAVY_TIMEOUT_MS * 2);

  it('decides inheritance by the block that wrote a row, and each seal and rewrite by the history that explains it', async () => {
    const serialOutside = (from: number, to: number) => heightsBetween(FIRST, P).filter((height) => height % 25 === 0 && (height < from || height > to));
    const asSamples = (heights: number[]) => [...new Set(heights)].sort((a, b) => a - b).map((height) => [height, 0] as [number, number]);
    // A session starting at midnight's block at(65) flushes the DEFAULT, HOUR and DAY buckets that ended at at(64) while
    // indexing at(65): the private rows are those flushes, not the shared serial rows at at(50).
    const midnight = { start: at(65), end: at(80) };
    const midnightSides = { private: { samples: asSamples([...serialOutside(at(65), at(79)), at(80)]), catchups: [{ first: at(65), closing: at(80) }] } };
    const kept = (['DEFAULT', 'HOUR', 'DAY'] as const).map((type) => find('networkSnapshots', (row) => row.id === networkAggregate(type, at(50)).id));
    expect(kept.map((row) => [row.blockHeight, (row.data.calendarFlows as { complete: boolean }).complete])).toEqual(Array(3).fill([at(50), true]));
    for (const [label, mutate, expected] of [['midnight-flushes', undefined, 0], ['midnight-flushes-lost', replace(kept), 1]] as const) {
      const run = await pair(label, mutate ? { private: mutate } : {}, midnightSides);
      try {
        const { status, receipt } = runTool({ ...run, session: midnight });
        expect(status, `${label} ${show(receipt)}`).toBe(expected);
        if (expected === 1) expect(reasonsFor(receipt!, kept[0]!.id).join('\n')).toMatch(/private row was written at \d+ \(full\), but that side last wrote this bucket at \d+ \(flow\)/);
      } finally { run.cleanup(); }
    }
    // A startup restart that closed at at(68), after midnight, then a session over [at(80), at(90)]. The clone held the
    // previous day and its hours unsealed, and the live writer streamed its analytics after the clone (its rows at P
    // carry no calendar), so it completed none of them. The private writer held its calendar cache: its first refresh
    // with it completed every hour and the day, and a restart that sealed one hour owes every later one.
    const startup = { start: at(66), end: at(70) }, later = { start: at(80), end: at(90) };
    const sealSides = { private: { samples: asSamples([...serialOutside(0, -1), at(68), at(90)]), catchups: [{ first: at(66), closing: at(68) },
      { first: at(80), closing: at(90) }] } };
    // A bucket's row as its last serial sample wrote it, with the calendar the restart's cache completed.
    const lastBefore = (timestamp: number) => FIRST + Math.ceil((timestamp - T0) / 6) - 1;
    const openRow = (type: 'HOUR' | 'DAY', start: number) => networkAggregate(type, Math.floor(lastBefore(start + (type === 'HOUR' ? 3_600 : 86_400)) / 25) * 25);
    const sealedRow = (type: 'HOUR' | 'DAY', start: number) => withData(openRow(type, start),
      { calendarFlows: networkAggregate(type, lastBefore(start + (type === 'HOUR' ? 3_600 : 86_400)), false, true).data.calendarFlows });
    const day = BOUNDARY - 86_400;
    const hourStarts = Array.from({ length: 24 }, (_value, index) => day + index * 3_600);
    const hours = hourStarts.map((start) => sealedRow('HOUR', start));
    const cloneRows = [openRow('DAY', day), ...hourStarts.map((start) => openRow('HOUR', start))];
    const streamed = [networkAggregate('DEFAULT', at(50)), ...(['DEFAULT', 'HOUR', 'DAY', 'MONTH'] as const).map((type) => {
      const { calendarFlows: _dropped, ...data } = networkAggregate(type, P).data;
      return { ...networkAggregate(type, P), data };
    })];
    for (const [label, sealedRows, expected, pattern] of [
      // The day alone: the private refresh at P proves the calendar cache that had completed every hour by then.
      ['day-sealed', [sealedRow('DAY', day)], 1, /private refresh at \d+ held the calendar cache .* but the row is unsealed/],
      // The day and its first 23 hours: the restart that sealed them left the day's last hour.
      ['day-and-early-hours-sealed', [sealedRow('DAY', day), ...hours.slice(0, 23)], 1, /startup restart sealed the retained calendars from its cache on/],
      ['day-and-hours-sealed', [sealedRow('DAY', day), ...hours], 0, null],
    ] as const) {
      const sealedIds = new Set(sealedRows.map((row) => row.id));
      const run = await pair(label, { private: replace([...cloneRows.filter((row) => !sealedIds.has(row.id)), ...sealedRows]),
        reference: replace([...cloneRows, ...streamed]) }, sealSides);
      try {
        const { status, receipt } = runTool({ ...run, session: later, startup });
        expect(status, `${label} ${show(receipt)}`).toBe(expected);
        if (pattern) expect(details(receipt!).some((item) => pattern.test(item.reason)), `${label} ${show(receipt)}`).toBe(true);
      } finally { run.cleanup(); }
    }
    // The startup window of the restart test (S in [at(12), at(15)] after the flush narrows it): a row the private writer
    // re-encoded was written by it, at or after S.
    const shared = [at(11)];
    const samples = samplesOf('private').filter((height) => height !== at(25)).concat(at(28), ...shared).sort((a, b) => a - b)
      .map((height) => [height, 0] as [number, number]);
    const referenceSamples = samplesOf('reference').concat(shared).sort((a, b) => a - b).map((height) => [height, 0] as [number, number]);
    const liveRestart = { first: at(12), closing: at(11) };
    const restartSides = { private: { samples, catchups: [liveRestart, { first: at(12), closing: at(28) }, { first: SESSION.start, closing: SESSION.end }] },
      reference: { samples: referenceSamples, catchups: [liveRestart] } };
    const reencode = rewriteFieldOrder;
    const history = (height: number) => find('historyElements', (row) => row.blockHeight === height);
    for (const [label, mutate, expected] of [
      ['rewrite-after-start', reencode('historyElements', history(at(13)).id), 1],
      ['rewrite-before-start', reencode('historyElements', history(at(10)).id), 1],
      ['rewrite-shared-sample', reencode('assetSnapshots', `asset-${XOR}-BLOCK-${at(11)}`), 1],
    ] as const) {
      const run = await pair(label, { private: mutate }, restartSides);
      try {
        const { status, receipt } = runTool({ ...run, startup: { start: at(10), end: at(35) } });
        expect(status, `${label} ${show(receipt)}`).toBe(expected);
        if (expected === 1) {
          expect(details(receipt!).some((item) => label === 'rewrite-after-start' ? item.kind === 'writer-field-order' : item.kind === 'immutable-reencoded' && /no surviving history wrote it again/.test(item.reason)), show(receipt)).toBe(true);
          expect(receipt!.restartHistories.surviving).toBe(0);
        }
      } finally { run.cleanup(); }
    }
  }, HEAVY_TIMEOUT_MS * 6);

  it('admits either side\'s first-loop seal and one side\'s unavailable denomination outside the windows, and fails their impostors', async () => {
    const serialOutside = (from: number, to: number) => heightsBetween(FIRST, P).filter((height) => height % 25 === 0 && (height < from || height > to));
    const asSamples = (heights: number[]) => [...new Set(heights)].sort((a, b) => a - b).map((height) => [height, 0] as [number, number]);
    // The reference's serial refresh at at(25) sealed the DEFAULT bucket before its own (stored at at(0)); the private
    // writer skipped every refresh of that next bucket (session [at(17), at(80)]), so it never sealed it.
    const early = { start: at(17), end: at(80) };
    const earlySides = { private: { samples: asSamples([...serialOutside(at(17), at(79)), at(80)]), catchups: [{ first: at(17), closing: at(80) }] } };
    const sealedDefault = withData(networkAggregate('DEFAULT', at(0)), { calendarFlows: networkAggregate('DEFAULT', at(14), false, true).data.calendarFlows });
    const run = await pair('reference-first-loop-seal', { reference: replace([sealedDefault]) }, earlySides);
    try {
      const { status, receipt } = runTool({ ...run, session: early });
      expect(status, show(receipt)).toBe(0);
    } finally { run.cleanup(); }
    // After a session over [at(10), at(30)], P's DEFAULT, HOUR and DAY buckets lie outside every window: the private
    // refresh at P read no denomination.
    const after = { start: at(10), end: at(30) };
    const afterSides = { private: { samples: asSamples([...serialOutside(at(10), at(29)), at(30)]), catchups: [{ first: at(10), closing: at(30) }] } };
    const atP = (side: 'private' | 'reference') => rows[side].filter((row) => row.collection === 'assetSnapshots' && row.blockHeight === P &&
      !row.data.closeEvidence);
    // (After the session the private writer sampled as the reference did, so its rows at P are the reference's.)
    const unavailable = await pair('denomination-outside', { private: replace(atP('reference').map((row) => withData(row, { denominator: null }))) }, afterSides);
    try {
      const { status, receipt } = runTool({ ...unavailable, session: after });
      expect(status, show(receipt)).toBe(0);
    } finally { unavailable.cleanup(); }
    // The exemption needs fresh samples on both sides.
    const minted = await pair('denomination-minted', { private: replace(atP('private').map((row) => withData(row, row.data.type === 'BLOCK'
      ? { denominator: null, mint: '1' } : { denominator: null }))), reference: replace(atP('reference').filter((row) => row.data.type === 'BLOCK')
      .map((row) => withData(row, { mint: '1' }))) });
    try {
      const { status, receipt } = runTool(minted);
      expect(status, show(receipt)).toBe(1);
      expect(reasonsFor(receipt!, `asset-${XOR}-BLOCK-${P}`).join('\n'), show(receipt)).toMatch(/volumes a fresh sample cannot have|both writers sampled this block/);
    } finally { minted.cleanup(); }
  }, HEAVY_TIMEOUT_MS * 4);

  it('fails impostor prices, nested flows, index-prefix counts, aliases, closes, anchors and heartbeats', async () => {
    const OTHER = `0x02${'77'.repeat(31)}`;
    const dayRow = find('assetSnapshots', (row) => row.id === `asset-${XOR}-DAY-${bucket(86_400, timeFor(P))}`, 'private');
    const hourRow = find('assetSnapshots', (row) => row.id === `asset-${XOR}-HOUR-${bucket(3_600, timeFor(P))}`, 'private');
    const xorClose = find('assetSnapshots', (row) => row.data.assetId === XOR && Boolean(row.data.closeEvidence));
    const evidenceOf = (row: IndexerDocument) => row.data.closeEvidence as Record<string, unknown>;
    const otherClose = closeHour(null, OTHER, CLOSED_HOUR_BEFORE, 'OTH');
    const self = doc('historyElements', `0x${'5e'.repeat(32)}`, at(60), timeFor(at(60)), { blockHeight: at(60), blockHash: hashFor(at(60)), module: 'assets',
      method: 'transfer', address: ACCOUNT, timestamp: timeFor(at(60)), networkFee: '7', execution: { success: true }, data: { amount: '1', assetId: XOR },
      historyWireHashV1: `0x${'5e'.repeat(32)}` });
    const suffix = { ...self, id: `0x${'5f'.repeat(32)}`, blockHeight: at(90), timestamp: timeFor(at(90)), data: { ...self.data, id: `0x${'5f'.repeat(32)}`, blockHeight: at(90),
      blockHash: hashFor(at(90)), timestamp: timeFor(at(90)), historyWireHashV1: `0x${'60'.repeat(32)}` } };
    const account = find('accounts', () => true);
    const anchorRow = blockRow(admission.policy.checkpoint.block);
    const statusRow = find('updatesStreams', (row) => row.id === 'workerStatus-v1');
    const starting = createPersistedWorkerStatusDocument({ lifecycle: 'running', startupComplete: false, latestFinalizedBlock: P, latestIndexedBlock: P, lag: 0,
      lastSuccessfulIndexTimestamp: statusRow.timestamp, lastError: null, lastErrorTimestamp: null }, Number(statusRow.timestamp) + 1);
    await expectFailures([
      // An asset's prices are 8-place prices.
      ['price-precision', { private: replace([ohlc(dayRow, 'priceUSD', { high: '3.500000000000000000001' })]) }, dayRow.id, /priceUSD.high the writer never writes/],
      // One sample's DAY flows hold its HOUR flows.
      ['nested-volume', { private: replace([withData(dayRow, { volume: { ...(dayRow.data.volume as object), amount: '0' } })]) }, dayRow.id,
        /volume.amount is below the HOUR row's that the same sample wrote/],
      // The private writer inserted its closing BLOCK samples (of three assets): its BLOCK prefix count cannot be absent.
      ['prefix-count-lost', { private: (directory: string) => rawCommit(directory, [{ key: keyOf(['m', 'indexCount', 'assetSnapshots', 'y-t', 'BLOCK']) }]),
        reference: (directory: string) => rawCommit(directory, [{ key: keyOf(['m', 'indexCount', 'assetSnapshots', 'y-t', 'BLOCK']), value: encodeValue(3) }]) },
        undefined, /below the entries only its own documents hold/],
      // The writer never stores a wire hash equal to the row's own id, and every row it wrote with one has its alias.
      ['alias-self', shared(upsert([self])), self.id, /history row lacks the wire alias it gives/],
      ['alias-suffix', shared(upsert([suffix])), suffix.id, /history row lacks the wire alias it gives/],
      // Every block-versioned document lies at or before P.
      ['account-after-P', shared(replace([{ ...account, blockHeight: P + 1 }])), account.id, /stamped after P/],
      // A close names a target of the final catalogue, with its target's canonical metadata and its pool observations.
      ['close-uncatalogued', shared(upsert([otherClose])), 'hourlyHistoryTargets-v1', /names 0x0277.* which the final hourly target catalogue lacks/],
      ['close-counterfeit', shared(upsert([withData(xorClose, { closeEvidence: { ...evidenceOf(xorClose), symbol: 'COUNTERFEIT', decimals: 7,
        poolObservationCount: -1 } })])), xorClose.id, /metadata is not its target's canonical one/],
      ['close-pools', shared(upsert([withData(xorClose, { closeEvidence: { ...evidenceOf(xorClose), poolObservationCount: -1 } })])), xorClose.id,
        /pool observations are malformed/],
      // A retained marker at an admitted anchor names the anchor's hash.
      ['anchor-marker', shared(replace([withData(anchorRow, { accountCreationEvents: { ...(anchorRow.data.accountCreationEvents as object),
        blockHash: `0x${'ab'.repeat(32)}` } })])), undefined, /markers at the admitted anchor \d+ name another hash/],
      // The writer enters running together with a completed startup, and starts with an incomplete one.
      ['status-starting', { private: upsert([starting]) }, undefined, /running before its startup completed/],
      ['status-started', { private: upsert([withData(starting, { status: { ...(starting.data.status as object), lifecycle: 'starting', startupComplete: true } })]) },
        undefined, /completed startup while starting/],
      // A chart quantity lies within a u128 balance; a network stock is an 8-place USD amount.
      ['supply-range', { private: replace([withData(find('assetSnapshots', (row) => row.id === `asset-${XOR}-BLOCK-${SESSION.end}`, 'private'),
        { supply: (1n << 128n).toString() })]) }, `asset-${XOR}-BLOCK-${SESSION.end}`, /supply beyond a u128 balance/],
      ['stock-precision', shared(replace((['DEFAULT', 'HOUR', 'DAY', 'MONTH'] as const).map((type) => withData(networkAggregate(type, P),
        { poolLiquidityUSD: '9.000000000000000000001', liquidityUSD: '13.000000000000000000001' })))), undefined, /malformed stock fields/],
    ]);
    // (The HOUR row the nested check compares with is the private writer's own sample at P.)
    expect(hourRow.blockHeight).toBe(P);
  }, HEAVY_TIMEOUT_MS * 4);

  it('recomputes prices and liquidity at P from their sources, and binds the hourly catalogue and every close to its boundary', async () => {
    const OTHER = `0x02${'77'.repeat(31)}`;
    const core = coreRows();
    const atP = (data: Record<string, unknown>, collection: IndexerDocument['collection'], id: string) => doc(collection, id, P, timeFor(P), data);
    const withCore = (rewrite: (row: IndexerDocument) => IndexerDocument) => {
      const rewritten = core.map(rewrite);
      return shared(upsert([...rewritten, markerFor(rewritten)]));
    };
    const reasons = (receipt: Record<string, any>, id: string) => reasonsFor(receipt, id).join('\n');
    // The eighth review's baseline core: only XOR registered and one XOR/VAL pool of P and 7 atoms, yet XOR priced 3.5, the
    // pool's target 2.5 and its liquidity 9. The release's own price discovery gives those sources no price at all.
    const unsourced = [
      atP({ priceUSD: '3.5', priceUSDExact: '3.5', supply: String(1_000 + P), liquidity: String(P), liquidityBooks: '0', priceChangeDay: '0', priceChangeWeek: '0',
        volumeDayUSD: '1', volumeWeekUSD: '2', velocity: 0 }, 'assets', XOR),
      atP({ baseAssetId: XOR, targetAssetId: VAL, baseAssetReserves: String(P), targetAssetReserves: '7', priceUSD: '2.5', priceUSDExact: '2.5', liquidityUSD: '9',
        strategicBonusApy: '0', poolTokenSupply: '3000000000000000000', poolTokenPriceUSD: '3' }, 'poolXYKs', POOL),
      core.find((row) => row.collection === 'orderBooks')!,
      atP({ block: P, data: JSON.stringify({ [XOR]: '3.5' }), pricesExact: { [XOR]: '3.5' } }, 'updatesStreams', 'price'),
      atP({ block: P, data: JSON.stringify({ [POOL]: '0' }) }, 'updatesStreams', 'apy'),
      atP({ block: P, data: JSON.stringify({ [XOR]: JSON.stringify({ address: XOR, name: 'SORA', symbol: 'XOR', decimals: 18 }) }) }, 'updatesStreams', 'assetRegistration'),
    ];
    const baseline = await pair('core-unsourced', shared(async (directory: string) => {
      await remove('assets', [VAL, DAI])(directory);
      await remove('poolXYKs', [STABLE_POOL])(directory);
      await upsert([...unsourced, markerFor(unsourced)])(directory);
    }));
    try {
      const { status, receipt } = runTool(baseline);
      expect(status, show(receipt)).toBe(1);
      expect(reasons(receipt!, XOR)).toMatch(/publishes asset 0x0200\S+ at "3.5" \(exact "3.5"\), but its registered assets and published reserves give it no price/);
      expect(reasons(receipt!, POOL)).toMatch(/publishes pool \S+ with liquidityUSD "9", but its registered assets and published reserves give "0"/);
    } finally { baseline.cleanup(); }
    const prices = JSON.parse(String(core.find((row) => row.id === 'price')!.data.data)) as Record<string, string>;
    const registered = JSON.parse(String(core.find((row) => row.id === 'assetRegistration')!.data.data)) as Record<string, string>;
    const valClose = find('assetSnapshots', (row) => row.data.assetId === HOURLY_HISTORY_ASSETS[2]!.id && Boolean(row.data.closeEvidence));
    const hours = { private: find('assetSnapshots', (row) => row.data.assetId === XOR && Boolean(row.data.closeEvidence), 'private'),
      reference: find('assetSnapshots', (row) => row.data.assetId === XOR && Boolean(row.data.closeEvidence)) };
    const eachHour = (rewrite: (row: IndexerDocument) => IndexerDocument) => ({ private: upsert([rewrite(hours.private)]), reference: upsert([rewrite(hours.reference)]) });
    const grown = (height: number, timestamp = timeFor(height)) => doc('updatesStreams', 'hourlyHistoryTargets-v1', height, timestamp, { targets: [...HOURLY_HISTORY_ASSETS
      .map((target) => ({ id: target.id, symbol: target.symbol })), { id: OTHER, symbol: 'OTH' }].sort((left, right) => (left.id < right.id ? -1 : 1)) });
    const otherClose = closeHour(null, OTHER, CLOSED_HOUR_BEFORE, 'OTH', {
      baseAssetReserves: 40n * 10n ** 18n, targetAssetReserves: 100n * 10n ** 18n,
    });
    await expectFailures([
      // A price that agrees with its own stream, and a liquidity that agrees with its own token price, but not with the reserves.
      ['asset-repriced', withCore((row) => (row.collection === 'assets' && row.id === XOR ? withData(row, { priceUSD: '3.6', priceUSDExact: '3.6' })
        : row.id === 'price' ? withData(row, { data: JSON.stringify({ ...prices, [XOR]: '3.6' }), pricesExact: { ...prices, [XOR]: '3.6' } }) : row)), XOR,
        /publishes asset \S+ at "3.6" \(exact "3.6"\), but its registered assets and published reserves give 3.5/],
      ['pool-revalued', withCore((row) => (row.id === POOL ? withData(row, { liquidityUSD: '281', poolTokenPriceUSD: '93.66666666' }) : row)), POOL,
        /publishes pool \S+ with liquidityUSD "281", but its registered assets and published reserves give "280"/],
      ['pool-exact-liquidity', withCore((row) => (row.id === POOL ? withData(row, { liquidityUSDExact: '280' }) : row)), POOL,
        /with liquidityUSDExact "280", but its registered assets and published reserves give "280.0000000001973\d+"/],
      // The decimals a price was derived with are the registered ones.
      ['registered-decimals', withCore((row) => (row.id === 'assetRegistration' ? withData(row, { data: JSON.stringify({ ...registered,
        [XOR]: JSON.stringify({ ...JSON.parse(registered[XOR]!), decimals: 12 }) }) }) : row)), XOR, /but its registered assets and published reserves give/],
      // The eighth review's catalogue: grown on a block that completed no hour, with no close of its new target.
      ['catalogue-grown-at-P', shared(upsert([grown(P)])), 'hourlyHistoryTargets-v1', /was written at block \d+, which completed no hour/],
      ['catalogue-timestamp', shared(upsert([grown(CLOSED_HOUR_BEFORE + 1, timeFor(P)), otherClose])), 'hourlyHistoryTargets-v1', /not at that block's timestamp/],
      // ...and its closes: a price its own route does not give, and a direct pool XOR never has.
      ['close-price', eachHour((row) => ohlc(row, 'priceUSD', { close: '0.00000000000000000001' })), hours.reference.id,
        /holds the close "0.00000000000000000001", but its recorded evidence gives "3.5"/],
      ['close-direct-pool', eachHour((row) => withData(row, { closeEvidence: { ...(row.data.closeEvidence as object), xorPool: { fake: 1 } } })), hours.reference.id,
        /whose xorPool is not what the release's boundary writer builds from its own evidence/],
      // The boundary reads every pool, so a close always knows whether it observed one.
      ['close-status-unknown', shared(upsert([withData(valClose, { closeEvidence: { ...(valClose.data.closeEvidence as object), marketStatus: 'unknown' } })])),
        valClose.id, /whose marketStatus is not what the release's boundary writer builds/],
    ]);
    // The catalogue grown in the boundary's own transaction, with its new target's close, stands.
    const genuine = await pair('catalogue-grown-at-boundary', shared(upsert([grown(CLOSED_HOUR_BEFORE + 1), otherClose])));
    try {
      const { status, receipt } = runTool(genuine);
      expect(status, show(receipt)).toBe(0);
      expect(receipt!.requiredIdenticalEvidence.hourlyCloses.mandatory).toEqual({ boundaries: 1, rowsChecked: 8, replayed: 16 });
    } finally { genuine.cleanup(); }
  }, HEAVY_TIMEOUT_MS * 4);

  it('rejects contradictory pools at a single boundary and impossible non-XOR observations', async () => {
    const xorClose = (side: 'private' | 'reference') => {
      const row = find('assetSnapshots', (item) => item.data.assetId === XOR && Boolean(item.data.closeEvidence), side);
      const closeEvidence = row.data.closeEvidence as { pools: Array<Record<string, string>> };
      return withData(ohlc(row, 'priceUSD', { close: '7' }), { closeEvidence: { ...closeEvidence,
        pools: [{ ...closeEvidence.pools[0], targetAssetReserves: String(1400n * 10n ** 18n) }] } });
    };
    const pswap = find('assetSnapshots', (item) => item.data.assetId === HOURLY_HISTORY_ASSETS[2]!.id && Boolean(item.data.closeEvidence));
    const forged = withData(pswap, { closeEvidence: { ...(pswap.data.closeEvidence as object), poolObservationCount: 1,
      marketStatus: 'liquidity-gate-or-route-unavailable', pools: [{ baseAssetId: 'not-an-asset', targetAssetId: pswap.data.assetId,
        baseAssetReserves: (1n << 128n).toString(), targetAssetReserves: '1' }] } });
    await expectFailures([
      ['boundary-reserve-conflict', { private: upsert([xorClose('private')]), reference: upsert([xorClose('reference')]) }, undefined, /conflicting boundary observations/],
      ['boundary-invalid-non-xor', shared(upsert([forged])), pswap.id, /distinct canonical asset IDs and canonical u128 reserves/],
    ], (_label, receipt) => expect(receipt.requiredIdenticalEvidence.hourlyCloses.mandatory.replayed).toBe(0));
  }, HEAVY_TIMEOUT_MS * 2);

  it('replays VAL priced through XSTUSD without making XSTUSD an hourly target', async () => {
    const xstusd = '0x0200080000000000000000000000000000000000000000000000000000000000';
    const before = CLOSED_HOUR_BEFORE;
    const assets = new Map([[XOR, 'XOR'], [VAL, 'VAL'], [xstusd, 'XSTUSD']].map(([id, symbol]) => [id!, { id: id!, symbol: symbol!, decimals: 18 }]));
    const pools = [{ baseAssetId: xstusd, targetAssetId: VAL, baseAssetReserves: 300n * 10n ** 18n, targetAssetReserves: 100n * 10n ** 18n }];
    const targets = selectHourlyHistoryTargets(assets, pools), priceRoutes = new Map<string, typeof pools>();
    const prices = deriveAssetPrices(assets, pools, priceRoutes);
    expect(targets.some((target) => target.id === xstusd)).toBe(false);
    const finalized = (height: number) => ({ height, hash: hashFor(height), timestamp: timeFor(height) });
    const close = (side: 'private' | 'reference') => buildAssetHourlyCloseDocumentsAtBoundary({
      before: finalized(before), after: finalized(before + 1), genesisHash: HOURLY_HISTORY_GENESIS, denominator: '1000',
      assets, pools, prices, targets, priceRoutes, xorPoolsComplete: true,
      previous: new Map(rows[side].filter((row) => row.collection === 'assetSnapshots' && row.data.closeEvidence).map((row) => [row.id, row])),
    });
    expect(close('private').find((row) => row.data.assetId === VAL)!.data.priceUSD).toMatchObject({ close: '3' });
    const run = await pair('xstusd-hourly-route', { private: upsert(close('private')), reference: upsert(close('reference')) });
    try {
      const extraEvidence = (hash: string, decimals: number) => {
        const path = join(run.directory, 'historical-precisions.json');
        const bytes = JSON.stringify({ schema: 'offline-compare-hourly-metadata-v1', admissionDigest: ADMISSION_DIGEST,
          genesisHash: HOURLY_HISTORY_GENESIS, blocks: [{ height: before, hash, assets: [[xstusd, decimals]] }] });
        writeFileSync(path, bytes);
        return ['--evidence-env', `OFFLINE_COMPARE_HOURLY_METADATA_FILE=${path}`, '--evidence-env',
          `OFFLINE_COMPARE_HOURLY_METADATA_SHA256=${createHash('sha256').update(bytes).digest('hex')}`];
      };
      const compare = (name: string, extra?: string[]) => runTool({ ...run, extra, out: join(run.directory, `receipt-${name}.json`) });
      const proven = compare('proven', extraEvidence(hashFor(before), assets.get(xstusd)!.decimals));
      expect(proven.status, show(proven.receipt)).toBe(0);
      expect(proven.receipt!.requiredIdenticalEvidence.hourlyCloses.mandatory).toEqual({ boundaries: 1, rowsChecked: 7, replayed: 14 });
      expect(proven.receipt!.checkpoint.evidence).toContainEqual(expect.objectContaining({ name: 'hourlyMetadata', summary: { blocks: 1 } }));
      const unproven = compare('missing');
      expect([unproven.status, unproven.receipt?.error.code]).toEqual([2, 'inconclusive-hourly-metadata']);
      expect(unproven.receipt!.error.details).toMatchObject({ height: before, assetId: xstusd });
      const different = compare('different-precision', extraEvidence(hashFor(before), 17));
      expect(different.status).toBe(1);
      expect(details(different.receipt!).some(({ reason }) => /holds the close "3", but its recorded evidence gives "30"/.test(reason))).toBe(true);
      const wrongBlock = compare('wrong-block', extraEvidence(hashFor(before + 1), 18));
      expect([wrongBlock.status, wrongBlock.receipt?.error.code]).toEqual([2, 'evidence']);
    } finally { run.cleanup(); }
  }, HEAVY_TIMEOUT_MS * 4);

  it('checks a catalogued target from the first boundary that closed it, and the writer status implication', async () => {
    const OTHER = `0x02${'77'.repeat(31)}`;
    const catalogue = doc('updatesStreams', 'hourlyHistoryTargets-v1', CLOSED_HOUR_BEFORE + 1, timeFor(CLOSED_HOUR_BEFORE + 1), { targets: [...HOURLY_HISTORY_ASSETS.map((target) =>
      ({ id: target.id, symbol: target.symbol })), { id: OTHER, symbol: 'OTH' }].sort((left, right) => (left.id < right.id ? -1 : 1)) });
    const otherClose = closeHour(null, OTHER, CLOSED_HOUR_BEFORE, 'OTH');
    const wrongClose = withData(otherClose, { closeEvidence: { ...(otherClose.data.closeEvidence as object), nextBlockHash: `0x${'99'.repeat(32)}` } });
    const statusRow = find('updatesStreams', (row) => row.id === 'workerStatus-v1');
    const status = createPersistedWorkerStatusDocument({ lifecycle: 'running', startupComplete: true, latestFinalizedBlock: null, latestIndexedBlock: null,
      lag: null, lastSuccessfulIndexTimestamp: statusRow.timestamp, lastError: null, lastErrorTimestamp: null }, Number(statusRow.timestamp) + 1);
    await expectFailures([
      // The catalogue grew in the boundary's transaction, which closed the new target: its close is the boundary's.
      ['target-first-close', shared(upsert([catalogue, wrongClose])), otherClose.id, /evidence is not the boundary's blocks/],
      // ...and cannot be left out: the boundary that wrote the catalogue closed every target it holds.
      ['target-first-close-missing', shared(upsert([catalogue])), otherClose.id, /lacks the close/],
      // The writer records a block as indexed before it records a successful index.
      ['status-implication', { private: upsert([status]) }, undefined, /successful index without an indexed block/],
    ]);
  }, HEAVY_TIMEOUT_MS * 2);

  it('stops with the read code when a native point read or page fails, and with key-order on unordered keys', async () => {
    const run = await pair('read-failure');
    const inner = ADDON.endsWith('.node') ? { OFFLINE_COMPARE_TEST_INNER_ADDON: ADDON } : {};
    try {
      // The first read (the repository format); a read deep in the comparison; the worker status, which is first read
      // while the Stats state is validated (a failed read there is not a finding about that state); a page of the scan;
      // and a page whose keys do not ascend.
      for (const [label, failure, code, message] of [
        ['first', { OFFLINE_COMPARE_TEST_FAIL_GET_AFTER: '0' }, 'read', /^(private|reference): injected read failure/],
        ['later', { OFFLINE_COMPARE_TEST_FAIL_GET_AFTER: '3000' }, 'read', /^(private|reference): injected read failure/],
        ['state', { OFFLINE_COMPARE_TEST_FAIL_GET_KEY: 'workerStatus-v1' }, 'read', /^(private|reference): injected read failure/],
        ['page', { OFFLINE_COMPARE_TEST_FAIL_PAGE_AFTER: '3' }, 'read', /^(private|reference): injected page failure/],
        ['unordered', { OFFLINE_COMPARE_TEST_UNORDERED_PAGE: '1' }, 'key-order', /^(private|reference): keys are not strictly ascending/],
      ] as const) {
        const { status, receipt } = runTool({ ...run, addon: FAILING_ADDON, out: join(run.directory, `read-${label}.json`), env: { ...failure, ...inner } });
        expect([status, receipt!.error?.code, receipt!.verdicts], `${label}: ${show(receipt)}`)
          .toEqual([2, code, { historyIdentical: false, requiredIdentical: false }]);
        expect(receipt!.error.message, label).toMatch(message);
        expect(receipt!.timing.memory.checks, label).toBeGreaterThan(0);
        expect(receipt!.timing.memory.heapUsedBytes, label).toBeGreaterThan(0);
        expect(receipt!.process.maxRssBytes, label).toBeGreaterThan(0);
        expect(receipt!.unexplained, label).toBeUndefined();
      }
      // The same binding without a failure compares the pair.
      const whole = runTool({ ...run, addon: FAILING_ADDON, out: join(run.directory, 'read-none.json'), env: inner });
      expect(whole.status, show(whole.receipt)).toBe(0);
    } finally { run.cleanup(); }
  }, HEAVY_TIMEOUT_MS * 2);

  it('allowlists run bookkeeping but not an invalid receipt, status or inconsistent core', async () => {
    const statusRow = find('updatesStreams', (row) => row.id === 'workerStatus-v1');
    const run = await pair('bookkeeping', { private: upsert([
      createPersistedWorkerStatusDocument({ lifecycle: 'stopped', startupComplete: true, latestFinalizedBlock: P, latestIndexedBlock: P,
        lag: 0, lastSuccessfulIndexTimestamp: 1_800_000_400, lastError: null, lastErrorTimestamp: null }, 1_800_000_500),
      chainStateDocument(P, 1_800_000_777), markerFor(coreRows(), '33333333-3333-4333-8333-333333333333'),
    ]) });
    try {
      const { status, receipt } = runTool(run);
      expect(status, show(receipt)).toBe(0);
      expect(Object.keys(receipt!.measurement.run).sort()).toEqual(['updatesStreams:chainState', 'updatesStreams:reconciliation',
        'updatesStreams:workerStatus']);
      expect(receipt!.verdicts.historyIdentical).toBe(true);
    } finally { run.cleanup(); }
    const marker = markerFor(coreRows());
    for (const [label, list, kind] of [
      ['marker-invalid', [{ ...marker, data: { ...marker.data, generation: 'not-a-generation' } }], 'core-publication-inconsistent'],
      ['core-inconsistent', [withData(coreRows().find((row) => row.id === 'price')!, { data: '{}' })], 'core-publication-inconsistent'],
      ['status-invalid', [{ ...statusRow, blockHeight: 1_800_000_900, timestamp: 1_800_000_900, data: { ...statusRow.data, schemaVersion: 9 } }], 'document'],
      ['status-ahead', [createPersistedWorkerStatusDocument({ lifecycle: 'running', startupComplete: true, latestFinalizedBlock: P + 50,
        latestIndexedBlock: P + 50, lag: 0, lastSuccessfulIndexTimestamp: 1_800_000_400, lastError: null, lastErrorTimestamp: null }, 1_800_000_500)], 'stats-state'],
    ] as const) {
      const failing = await pair(label, { private: upsert([...list]) });
      try {
        const { status, receipt } = runTool(failing);
        expect(status, label).toBe(1);
        expect(receipt!.unexplained.byKind[kind], label).toBeGreaterThan(0);
      } finally { failing.cleanup(); }
    }
  }, HEAVY_TIMEOUT_MS);

  it('fails databases the production reader would not serve, even when they agree', async () => {
    const cursorRow = find('updatesStreams', (row) => row.id === STATS_CURSOR_ID);
    const { startBlock: _start, startParentHash: _hash, startParentTimestamp: _time, ...unanchored } = cursorRow.data.accountCreationCoverage as Record<string, unknown>;
    const blockAtP = find('networkSnapshots', (row) => row.id === `block-${P}`);
    const marker = markerFor(coreRows());
    for (const [label, mutate, kind, reason] of [
      ['burn-unsealed', upsert([withData(cursorRow, { publicBurnActivity: null })]), 'stats-state', 'the Stats cursor lacks public Burn coverage through P'],
      ['status-missing', remove('updatesStreams', ['workerStatus-v1']), 'stats-state', 'the worker status is missing or does not parse'],
      ['block-p-moved', replace([{ ...blockAtP, blockHeight: P - 1 }]), 'stats-state', 'the BLOCK row at P is not the row of P'],
      ['campaign-other', upsert([withData(cursorRow, { tonswapCampaignSha256: 'c'.repeat(64) })]), 'stats-state',
        'the historical TONSWAP campaign is not the pinned archive the cursor confirmed'],
      ['creation-unanchored', upsert([withData(cursorRow, { accountCreationCoverage: unanchored })]), 'stats-state',
        'the account-creation coverage is not the pinned prefix carried through the cursor (coveredCursor)'],
      ['vault-digest-array', upsert([{ ...marker, data: { ...marker.data, closedVaultHistorySha256: ['a'.repeat(64)] } }]),
        'core-publication-inconsistent', null],
      ['block-index-duplicate', upsert([{ ...blockRow(at(51)), id: `block-0${at(51)}`, data: { ...blockRow(at(51)).data, id: `block-0${at(51)}` } }]),
        'stats-state', `the BLOCK height index holds block-0${at(51)} at ${at(51)} where block-${at(51)} belongs`],
    ] as const) {
      const shared = await pair(label, { private: mutate, reference: mutate });
      try {
        const { status, receipt } = runTool(shared);
        expect(status, `${label} ${show(receipt)}`).toBe(1);
        expect(receipt!.verdicts, label).toMatchObject({ requiredIdentical: false, historyIdentical: false });
        if (reason) expect(details(receipt!).filter((item) => item.kind === kind && item.reason === reason).length, label).toBeGreaterThan(0);
        else expect(receipt!.unexplained.byKind[kind], label).toBeGreaterThan(0);
      } finally { shared.cleanup(); }
    }
  }, HEAVY_TIMEOUT_MS * 2);

  it('requires and verifies the pinned evidence the databases were written from', async () => {
    const run = await pair('evidence');
    try {
      const without = runTool({ ...run, evidence: null, out: join(run.directory, 'without.json') });
      expect([without.status, without.receipt!.error.code]).toEqual([2, 'evidence-missing']);
      expect(without.receipt!.error.message).toMatch(/accountCreation, tonswapCampaign/);
      const wrongPin = runTool({ ...run, out: join(run.directory, 'pin.json'),
        evidence: { ...evidence, env: { ...evidence.env, STATS_ACCOUNT_CREATION_SHA256: 'a'.repeat(64) } } });
      expect([wrongPin.status, wrongPin.receipt!.error.code]).toEqual([2, 'evidence']);
      const { STATS_ACCOUNT_CREATION_SHA256: _pin, ...unpinned } = evidence.env;
      const half = runTool({ ...run, out: join(run.directory, 'half.json'), evidence: { ...evidence, env: unpinned } });
      expect([half.status, half.receipt!.error.message]).toEqual([2, expect.stringMatching(/go together/)]);
      // The release refuses a campaign archive that is not root-owned, as on the host.
      const unowned = runTool({ ...run, out: join(run.directory, 'unowned.json'), evidence: { ...evidence, rootInodes: [] } });
      expect([unowned.status, unowned.receipt!.error.code]).toEqual([2, 'evidence']);
      // A valid prefix the databases were not written from: they do not bind it.
      const other = { ...CREATION, throughBlock: FIRST - 3, throughHash: hashFor(FIRST - 3), throughTimestamp: timeFor(FIRST - 3) };
      const otherEvidence = writeEvidence(join(run.directory, 'other'), { 'account-creations.json': JSON.stringify(other) });
      const unbound = runTool({ ...run, out: join(run.directory, 'unbound.json'),
        evidence: { env: { ...evidence.env, ...otherEvidence.env }, rootInodes: evidence.rootInodes } });
      expect(unbound.status, show(unbound.receipt)).toBe(1);
      expect(details(unbound.receipt!).filter((item) => item.kind === 'stats-state').map((item) => item.reason))
        .toEqual(expect.arrayContaining(['the account-creation coverage is not the pinned prefix carried through the cursor (coveredCursor)']));
      const unknown = spawnSync(process.execPath, [TOOL, '--evidence-env', 'HOME=/tmp', '--out', join(run.directory, 'unknown.json')], { encoding: 'utf8' });
      expect(unknown.status).toBe(2);
    } finally { run.cleanup(); }
  }, HEAVY_TIMEOUT_MS);

  it('binds a published closed-vault digest to the pinned archive and to the retained vault events', async () => {
    // An owner the archive parser accepts: a canonical SORA (SS58 prefix 69) account.
    const OWNER = encodeAddress(new Uint8Array(32).fill(7), 69);
    // The archive ends at at(40) with two vaults issued: vault 1 open, vault 2 closed (parseClosedVaultHistory).
    const archive = (lastIssued: string, openIds: string[], through = at(40)) => JSON.stringify({ schema: 'pi-closed-vault-history-v1',
      admissionDigest: ADMISSION_DIGEST, throughBlock: through, throughHash: hashFor(through), throughTimestamp: timeFor(through), evidenceSha256: 'c'.repeat(64),
      lastIssued, openIds, rows: [{ id: '2', type: 'Type2', status: 'Closed', ownerId: OWNER, collateralAssetId: XOR, debtAssetId: VAL,
        collateralAmountReturned: '1', createdAtBlock: through - 35, updatedAtBlock: through - 10 }] });
    const text = archive('2', ['1']), pin = createHash('sha256').update(text).digest('hex');
    const published = markerFor(coreRows());
    const marker = { ...published, data: { ...published.data, closedVaultHistorySha256: pin } };
    const event = (vault: string, type: string, height: number) => doc('vaultEvents', `${vault}-${height}-${type}`, height, timeFor(height),
      { vaultId: vault, type, timestamp: timeFor(height), block: height, amount: '1' });
    const withArchive = (directory: string, content = text): Evidence => {
      mkdirSync(directory, { recursive: true });
      const file = join(directory, 'closed-vaults.json');
      writeFileSync(file, content, { mode: 0o644 });
      return { env: { ...evidence.env, CLOSED_VAULT_HISTORY_FILE: file, CLOSED_VAULT_HISTORY_SHA256: createHash('sha256').update(content).digest('hex') },
        rootInodes: [...evidence.rootInodes, String(statSync(file).ino)] };
    };
    const state = (receipt: Record<string, any>) => details(receipt).filter((item) => item.kind === 'stats-state').map((item) => item.reason).join('\n');
    // A liquidation after the archive's end leaves the vault open (only CDPClosed removes it): the digest stands.
    const run = await pair('vault-archive', shared(upsert([marker, event('1', 'Liquidated', at(90))])));
    try {
      const bound = runTool({ ...run, evidence: withArchive(join(run.directory, 'vault')) });
      expect(bound.status, show(bound.receipt)).toBe(0);
      expect(bound.receipt!.checkpoint.evidence.find((item: { name: string }) => item.name === 'closedVaultHistory'))
        .toMatchObject({ configured: true, sha256: pin, summary: { throughBlock: at(40), lastIssued: '2', rows: 1, openIds: 1 } });
      // The databases publish a digest: its archive is required, and it must be the pinned one.
      const missing = runTool({ ...run, out: join(run.directory, 'missing.json') });
      expect([missing.status, missing.receipt!.error.code, missing.receipt!.error.message])
        .toEqual([2, 'evidence-missing', expect.stringMatching(/closedVaultHistory/)]);
      const other = runTool({ ...run, out: join(run.directory, 'other.json'),
        evidence: withArchive(join(run.directory, 'other'), archive('3', ['1', '3'])) });
      expect(other.status, show(other.receipt)).toBe(1);
      expect(state(other.receipt!)).toMatch(/does not bind the pinned closed-vault history/);
    } finally { run.cleanup(); }
    // An archive ending at the admitted policy checkpoint, whose BLOCK row and child carry no marker: its canonical hash
    // is the admitted anchor's, so the digest stands.
    const anchorBlock = admission.policy.checkpoint.block;
    const unmarkedText = archive('2', ['1'], anchorBlock);
    const unmarkedMarker = { ...published, data: { ...published.data, closedVaultHistorySha256: createHash('sha256').update(unmarkedText).digest('hex') } };
    const unmarkedRows = [anchorBlock, anchorBlock + 1].map((height) => { const { accountCreationEvents: _marker, ...data } = blockRow(height).data;
      return { ...blockRow(height), data }; });
    const unmarked = await pair('vault-unmarked-end', shared(async (directory: string) => { await upsert([unmarkedMarker])(directory); await replace(unmarkedRows)(directory); }));
    try {
      const { status, receipt } = runTool({ ...unmarked, evidence: withArchive(join(unmarked.directory, 'vault'), unmarkedText) });
      expect(status, show(receipt)).toBe(0);
    } finally { unmarked.cleanup(); }
    // The writer publishes the digest only while the archive is current: a later closure of a vault it lists as open,
    // or a vault issued beyond its last id, contradicts it.
    for (const [label, row, pattern] of [
      ['vault-closed', event('1', 'Closed', at(90)), /not current: vault 1, open in the archive, closed after its end/],
      ['vault-created', event('3', 'Created', at(90)), /not current: vault 3 was created after the archive's last issued id/],
    ] as const) {
      const stale = await pair(label, shared(upsert([marker, row])));
      try {
        const { status, receipt } = runTool({ ...stale, evidence: withArchive(join(stale.directory, 'vault')) });
        expect(status, `${label} ${show(receipt)}`).toBe(1);
        expect(state(receipt!), label).toMatch(pattern);
      } finally { stale.cleanup(); }
    }
  }, HEAVY_TIMEOUT_MS * 3);

  it('fails index and count keys that are inconsistent with the documents', async () => {
    const history = find('historyElements', (row) => row.blockHeight === at(61));
    const damaged = await pair('index-damage', { private: (directory) => rawCommit(directory, [
      { key: keyOf(['x', 'historyElements', 'a-t', ACCOUNT, '2:0010:1790000000:', history.id]), value: encodeValue(1) },
      { key: keyOf(['m', 'count', 'vaultEvents']), value: encodeValue(99) },
      { key: keyOf(['m', 'indexCount', 'assetSnapshots', 't']), value: encodeValue(1) },
      { key: keyOf(['m', 'count', 'vaultEvents', 'extra']), value: encodeValue(1) },
    ]) });
    try {
      const { status, receipt } = runTool(damaged);
      expect(status).toBe(1);
      expect(receipt!.unexplained.byKind).toMatchObject({ index: 1, 'count-inconsistent': 1, 'meta-indexCount': 1, 'meta-count': 1 });
      expect(receipt!.counts.metaKeys.count.unexplained).toBeGreaterThan(0);
    } finally { damaged.cleanup(); }
    // The private prefix count of BLOCK samples left at the reference's value: its documents (of three assets) moved it by -3.
    const key = keyOf(['m', 'indexCount', 'assetSnapshots', 'y-t', 'BLOCK']);
    const stale = await pair('index-count-stale');
    try {
      rawCommit(stale.privateDirectory, [{ key, value: rawGet(stale.referenceDirectory, key)! }]);
      const { status, receipt } = runTool(stale);
      expect(status).toBe(1);
      expect(details(receipt!).find((item) => item.kind === 'meta-indexCount')!.reason).toMatch(/differs by 0, its documents by -3/);
    } finally { stale.cleanup(); }
    const countKey = keyOf(['m', 'count', 'assetSnapshots']);
    const stringCount = await pair('count-string', { reference: (directory) => {
      rawCommit(directory, [{ key: countKey, value: encodeValue(String(decodeRaw(rawGet(directory, countKey)))) }]);
    } });
    try {
      const { status, receipt } = runTool(stringCount);
      expect(status).toBe(1);
      expect(receipt!.unexplained.byKind['count-inconsistent']).toBe(1);
    } finally { stringCount.cleanup(); }
  }, HEAVY_TIMEOUT_MS);

  it('rejects reordered fresh CALL fields and preserves the write boundaries of other encodings', async () => {
    const history = find('historyElements', (row) => row.blockHeight === at(62));
    const reencode = rewriteFieldOrder;
    const closingId = `asset-${XOR}-BLOCK-${SESSION.end}`;
    const run = await pair('encoding', { private: async directory => {
      await reencode('historyElements', history.id)(directory);
      await reencode('assetSnapshots', closingId)(directory);
      await replace([chainStateDocument(P, 1_800_000_001)])(directory);
      await reencode('updatesStreams', 'chainState')(directory);
      // Retain the old invalid fixture identifiers as one-sided damage cases. The genuine builders now emit
      // the event's per-block method and the order's actual book key.
      for (const [collection, id] of [['vaultEvents', `vault-1-${P}`], ['orderBookOrders', `order-${P}`]] as const) {
        const original = find(collection, row => row.blockHeight === P);
        await upsert([{ ...original, id, data: { ...original.data, id } }])(directory);
      }
    } });
    try {
      const { status, receipt } = runTool(run);
      expect(status, show(receipt)).toBe(1);
      expect(receipt!.encodingOnly.total).toBe(0);
      for (const id of [`vault-1-${P}`, `order-${P}`]) expect(details(receipt!)).toContainEqual(expect.objectContaining({ id, state: 'onlyPrivate' }));
      for (const id of [history.id, closingId, 'chainState']) {
        expect(details(receipt!), id).toContainEqual(expect.objectContaining({ id, kind: 'writer-field-order' }));
      }
    } finally { run.cleanup(); }
    // The reference's sample the session skipped, given to the private database in another encoding: still a shared row.
    const skipped = BLOCK(chartRows('assetSnapshots', XOR, at(75)))[0]!;
    const recoded = await pair('encoding-skipped-sample', { private: async (directory) => {
      await upsert([skipped])(directory);
      await reencode('assetSnapshots', skipped.id)(directory);
    } });
    try {
      const { status, receipt } = runTool(recoded);
      expect(status).toBe(1);
      expect(reasonsFor(receipt!, skipped.id).join(' ')).toMatch(/a height the session skipped/);
    } finally { recoded.cleanup(); }
    const immutable = await pair('encoding-immutable', { private: reencode('xorBurns', 'burn-1') });
    try {
      const { status, receipt } = runTool(immutable);
      expect(status).toBe(1);
      expect(receipt!.unexplained.byKind['immutable-reencoded']).toBe(1);
    } finally { immutable.cleanup(); }
    // A wire alias of an admitted-prefix history row is as immutable as the row it accompanies.
    const alias: IndexerDocument = { collection: 'updatesStreams', id: `historyWireAlias-v1:0x${'ab'.repeat(32)}`, blockHeight: prefix.block,
      timestamp: 1_789_000_000, data: { id: `historyWireAlias-v1:0x${'ab'.repeat(32)}`, wireHash: `0x${'ab'.repeat(32)}`,
        historyId: `0x${'cd'.repeat(32)}`, blockHash: `0x${'ef'.repeat(32)}` } };
    const aliased = await pair('encoding-alias', { reference: upsert([alias]), private: async (directory) => {
      await upsert([alias])(directory);
      await reencode('updatesStreams', alias.id)(directory);
    } });
    try {
      const { status, receipt } = runTool(aliased);
      expect(status).toBe(1);
      expect(details(receipt!).some((item) => item.id === alias.id && item.kind === 'immutable-reencoded'), show(receipt)).toBe(true);
    } finally { aliased.cleanup(); }
  }, HEAVY_TIMEOUT_MS);

  it('aligns to the exact last sequence at P: after the publication and a heartbeat, before the next block', async () => {
    const { ReadOnlyLiveDatabase } = require(ADDON);
    const sequenceOf = (directory: string) => {
      const database = ReadOnlyLiveDatabase.open(directory, { allowIncompleteTail: true });
      try { return database.sequence(); } finally { database.close(); }
    };
    let heartbeat = 0n;
    const run = await pair('aligned', { reference: async (directory) => {
      await upsert([createPersistedWorkerStatusDocument({ lifecycle: 'running', startupComplete: true, latestFinalizedBlock: P + 1,
        latestIndexedBlock: P, lag: 1, lastSuccessfulIndexTimestamp: 1_800_000_100, lastError: null, lastErrorTimestamp: null }, 1_800_000_100)])(directory);
      heartbeat = sequenceOf(directory);
      for (let height = P + 1; height <= P + 3; height += 1) {
        await upsert([blockRow(height), ...historyRows(height), chainStateDocument(height),
          doc('updatesStreams', STATS_RECONCILIATION_ID, height, null, { block: height, ready: false, generation: `g${height}` })])(directory);
        await upsert([doc('updatesStreams', 'price', height, timeFor(height), { block: height, data: '{}' })])(directory);
      }
      cutWalTail(directory, 7);
    } });
    try {
      const { status, receipt } = runTool(run);
      expect(status, show(receipt)).toBe(0);
      const reference = receipt!.databases.reference;
      // An independent linear scan: the last sequence whose chainState is P (repository opens may commit at P too).
      const heightAt = (sequence: bigint) => {
        const database = ReadOnlyLiveDatabase.open(run.referenceDirectory, { allowIncompleteTail: true, throughSequence: sequence });
        try { return (decodeRaw(database.get(keyOf(['d', 'updatesStreams', 'chainState']))) as unknown[])[1]; } finally { database.close(); }
      };
      let last = heartbeat;
      while (heightAt(last + 1n) === P) last += 1n;
      expect(heightAt(last + 1n)).toBe(P + 1);
      expect(BigInt(reference.alignedSequence)).toBe(last);
      expect(reference.strictOpen.completeWal).toBe(false);
      expect(reference.heightsAtBounds.last).toBe(P + 3);
      // The aligned state differs from the private database by the session and the reference's newer heartbeat.
      expect(receipt!.measurement.run['updatesStreams:workerStatus'].documents).toBe(1);
    } finally { run.cleanup(); }
  }, HEAVY_TIMEOUT_MS);

  it('fails clearly when the reference no longer covers P or is behind it', async () => {
    const run = await pair('not-covering', { reference: async (directory) => {
      await upsert([blockRow(P + 1), chainStateDocument(P + 1)])(directory);
      const { LiveDatabase } = require(ADDON);
      const database = LiveDatabase.open(directory);
      try { database.checkpoint(); } finally { database.close(); }
    } });
    try {
      const { status, receipt } = runTool(run);
      expect(status).toBe(2);
      expect(receipt!.error.code).toBe('reference-not-covering');
      expect(receipt!.verdicts).toEqual({ historyIdentical: false, requiredIdentical: false });
    } finally { run.cleanup(); }
    const behind = await pair('behind', { private: upsert([blockRow(P + 1), chainStateDocument(P + 1)]) });
    try {
      const { status, receipt } = runTool(behind);
      expect(status).toBe(2);
      expect(receipt!.error.code).toBe('reference-behind');
    } finally { behind.cleanup(); }
  }, HEAVY_TIMEOUT_MS);

  it('refuses an unreviewed release, one database twice, a receipt inside a database and a JavaScript addon', async () => {
    const run = await pair('refusals');
    try {
      expect(runTool({ ...run, release: root }).receipt!.error.message).toMatch(/dist\/src|allowlist basis/);
      mkdirSync(join(run.directory, 'links'));
      symlinkSync(run.privateDirectory, join(run.directory, 'links', 'same'));
      const twice = runTool({ ...run, referenceDirectory: join(run.directory, 'links', 'same'), out: join(run.directory, 'twice.json') });
      expect([twice.status, twice.receipt!.error.code]).toEqual([2, 'database-identity']);
      const inside = runTool({ ...run, out: join(run.privateDirectory, 'receipt.json') });
      expect([inside.status, inside.receipt]).toEqual([2, null]);
      // Through a symlinked alias of an input directory: refused, and nothing is written inside the input.
      const alias = join(run.directory, 'links', 'alias');
      symlinkSync(run.referenceDirectory, alias);
      const aliased = runTool({ ...run, out: join(alias, 'receipt.json') });
      expect([aliased.status, existsSync(join(run.referenceDirectory, 'receipt.json'))]).toEqual([2, false]);
      // Every occurrence of an input is protected, even when the arguments do not parse.
      const second = join(run.referenceDirectory, 'twice-private.json');
      const doubled = spawnSync(process.execPath, [TOOL, '--private', run.privateDirectory, '--private', run.referenceDirectory, '--out', second],
        { encoding: 'utf8' });
      expect([doubled.status, existsSync(second)]).toEqual([2, false]);
      // The shipped CLI loads a reviewed native build only, whatever the environment says.
      const script = spawnSync(process.execPath, [TOOL, '--release', RELEASE, '--addon', FAKE_ADDON, '--private', run.privateDirectory,
        '--reference', run.referenceDirectory, '--session-start', String(SESSION.start), '--session-end', String(SESSION.end),
        '--out', join(run.directory, 'script.json')], { encoding: 'utf8', env: { ...process.env, OFFLINE_COMPARE_TEST_ADDON: '1' } });
      expect([script.status, script.stderr]).toEqual([2, expect.stringMatching(/native \.node addon/)]);
      // Invoked through a symlinked parent, a bad argument still fails and still leaves its receipt.
      symlinkSync(join(TOOL, '..'), join(run.directory, 'links', 'tool'));
      const bad = spawnSync(process.execPath, [join(run.directory, 'links', 'tool', 'compare.mjs'), '--bogus', '1', '--out',
        join(run.directory, 'bad.json')], { encoding: 'utf8' });
      expect(bad.status).toBe(2);
      expect(runTool({ ...run, out: join(run.directory, 'bad.json') }).status).toBe(2);
    } finally { run.cleanup(); }
  }, HEAVY_TIMEOUT_MS);
});

it('keeps the closed hour of the synthetic session inside the session window', () => {
  expect(CLOSED_HOUR_BEFORE).toBe(at(64));
});
