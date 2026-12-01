import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, truncateSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Encoder, unpack } from 'msgpackr';
import { toBufferKey } from 'ordered-binary';

import { readConfig } from '../../../../src/config.js';
import { RocksRepository } from '../../../../src/repository/rocksdb.js';
import type { IndexerDocument } from '../../../../src/repository/types.js';
import { SORA_LEGACY_IDENTITY_ANCHOR, SORA_MAINNET_GENESIS_HASH } from '../../../../src/soraIdentity.js';
import { STATS_ADMISSION_ID, STATS_CURSOR_ID, STATS_RECONCILIATION_ID, statsEvidenceDigest } from '../../../../src/stats-recovery.js';
import { ChainIndexer } from '../../../../src/worker/chain.js';
import { createPersistedWorkerStatusDocument } from '../../../../src/worker/status.js';
import { RECOVERY_CHECKPOINT } from '../../../../src/burn-recovery.js';
import { TONSWAP_START_BLOCK } from '../../../../src/tonswap-burn.js';
import { assetHourlyCloseId, buildAssetHourlyCloseDocumentsAtBoundary, deriveAssetPrices, HOURLY_HISTORY_ASSETS,
  HOURLY_HISTORY_GENESIS } from '../../../../src/worker/hourly-history.js';
import { admission, prefix, repair } from '../../../../tests/chain-stats-backlog-fixture.js';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
export const TOOL = resolve(here, '..', 'compare.mjs');
/** The CLI with the tests' JavaScript readers admitted (the shipped compare.mjs loads reviewed native builds only). */
export const TEST_TOOL = resolve(here, 'compare-test-readers.mjs');
export const FAKE_ADDON = resolve(here, 'fake-kasumi.cjs');
export const ROOT_SHIM = resolve(here, 'root-owner-shim.mjs');
/** A read-only binding whose point reads fail after OFFLINE_COMPARE_TEST_FAIL_GET_AFTER of them (wraps the binding under test). */
export const FAILING_ADDON = resolve(here, 'failing-kasumi.cjs');
/** A real addon exporting both LiveDatabase and ReadOnlyLiveDatabase, when available; otherwise the fake. */
export const ADDON = process.env.OFFLINE_COMPARE_ADDON || FAKE_ADDON;
export const RELEASE = process.env.OFFLINE_COMPARE_RELEASE ?? '';
/** Per-test timeout; OFFLINE_COMPARE_TEST_TIMEOUT_MS raises it on a loaded host (a timeout is then reported as one). */
export const HEAVY_TIMEOUT_MS = Number(process.env.OFFLINE_COMPARE_TEST_TIMEOUT_MS) > 0 ? Number(process.env.OFFLINE_COMPARE_TEST_TIMEOUT_MS) : 300_000;

export const scratch = (label: string) => mkdtempSync(join(process.env.OFFLINE_COMPARE_TMP ?? tmpdir(), `offline-compare-${label}-`));
/** The admitted anchors keep their real hashes (the prefix, the policy checkpoint and the post-fork anchor). */
const ANCHORS = new Map<number, string>([[prefix.block, prefix.hash], [admission.policy.checkpoint.block, admission.policy.checkpoint.hash],
  [admission.policy.postForkAnchor.block, admission.policy.postForkAnchor.hash]]);
export const hashFor = (height: number) => ANCHORS.get(height) ?? `0x${(0x7000_0000 + height).toString(16).padStart(64, '0')}`;
/**
 * A UTC midnight (an hour and a day boundary) falls at block at(65), inside the session window [at(50), at(80)]. The
 * 30-day buckets of test/calendar-month.spec.ts change at that midnight too.
 */
export const BOUNDARY = process.env.OFFLINE_COMPARE_TEST_MONTH_BOUNDARY === '1' ? 1_793_664_000 : 1_792_972_800;
export const T0 = BOUNDARY - 390;
/** Synthetic heights above the admitted prefix (a multiple of 25, so samples fall at FIRST + 25k). */
export const FIRST = 28_191_900;
export const at = (offset: number) => FIRST + offset;
// Set only by the isolated production-shape spec. Keeping the first 100 blocks preserves the small regression pair.
const extraBlocks = Number(process.env.OFFLINE_COMPARE_FIXTURE_EXTRA_BLOCKS ?? 0);
const historyStride = Number(process.env.OFFLINE_COMPARE_FIXTURE_HISTORY_STRIDE ?? 25);
export const P = at(100 + extraBlocks);
/** Six-second BLOCK rows reach back a little over a day before FIRST. */
export const EARLIEST = FIRST - 14_420;
/**
 * Before them the retained BLOCK rows are ten minutes apart, back to more than 31 days before FIRST: the rolling horizon
 * every non-empty catch-up needs before it starts (initializeNetworkBackfillWindows, chain.ts:5101: a BLOCK strictly
 * before the 30-day cutoff, then one row per height with timestamps that never decrease), as the writer's own fixture
 * seeds it (tests/chain-stats-backlog-fixture.ts, seededRepository). The wider spacing keeps every pair small;
 * test/horizon.spec.ts sets OFFLINE_COMPARE_HISTORY_SPACING to six seconds and compares a pair whose whole horizon is
 * six-second blocks (about 464,000 BLOCK rows).
 */
export const HISTORY_SPACING = Number(process.env.OFFLINE_COMPARE_HISTORY_SPACING) > 0 ? Number(process.env.OFFLINE_COMPARE_HISTORY_SPACING) : 600;
export const OLDEST = EARLIEST - Math.ceil((31.25 * 86_400) / HISTORY_SPACING);
const midnightGap = process.env.OFFLINE_COMPARE_TEST_MIDNIGHT_GAP === '1' ? 300 : 0;
// The two-boundary regression pauses the chain for an hour before block at(95).
const hourGap = process.env.OFFLINE_COMPARE_TEST_HOUR_GAP === '1' ? 3_600 : 0;
export const timeFor = (height: number) => (height >= EARLIEST ? T0 + (height - FIRST) * 6 + (height >= at(65) ? midnightGap : 0) + (height >= at(95) ? hourGap : 0)
  : T0 + (EARLIEST - FIRST) * 6 - (EARLIEST - height) * HISTORY_SPACING);
export const SESSION = { start: at(50), end: at(80 + extraBlocks) };
export const ADMISSION_DIGEST = statsEvidenceDigest(admission);
export const XOR = '0x0200000000000000000000000000000000000000000000000000000000000000';
export const VAL = '0x0200040000000000000000000000000000000000000000000000000000000000';
export const DAI = '0x0200060000000000000000000000000000000000000000000000000000000000';
export const ORDER_BOOK = `0-${VAL}-${XOR}`;
const DAY = 86_400;
/** Three pool tokens of 18 decimals: the token price is the pool's liquidity over 3 (createPoolDocuments :11234). */
const POOL_TOKEN_SUPPLY = '3000000000000000000';
const UNIT = 10n ** 18n;
/** The assets every refresh reads from storage (id, symbol, name), each with 18 decimals. */
const PRICED_ASSETS = [[XOR, 'XOR', 'SORA'], [VAL, 'VAL', 'SORA Validator Token'], [DAI, 'DAI', 'Dai']] as const;
const extraAssets = Array.from({ length: extraBlocks ? 37 : 0 }, (_, i): [string, string, string] =>
  [`0x${(0xb000 + i).toString(16).padEnd(64, '0')}`, `TEST${i}`, `Fixture asset ${i}`]);
export const ASSETS = [...PRICED_ASSETS, ...extraAssets];
export const STABLE_POOL = `${XOR}-${DAI}`;
const REGISTRY = new Map(ASSETS.map(([id]) => [id as string, { id: id as string, decimals: 18 }]));
/**
 * The pools' reserves at a height, the sources every published price follows from (the writer's own deriveAssetPrices):
 * XOR/DAI anchors XOR at 700 / 200 = 3.5 and XOR/VAL, whose XOR side moves with the height, prices VAL at 2.5.
 */
export const poolsAt = (height: number, variant = 0) => [
  { baseAssetId: XOR, targetAssetId: DAI, baseAssetReserves: 200n * UNIT, targetAssetReserves: BigInt(700 + 200 * variant) * UNIT },
  { baseAssetId: XOR, targetAssetId: VAL, baseAssetReserves: BigInt(40 + 16 * variant) * UNIT + BigInt(height),
    targetAssetReserves: BigInt(56 + 16 * variant) * UNIT },
];
const POOL_TOKEN_SUPPLIES: Record<string, string> = { [`${XOR}-${VAL}`]: POOL_TOKEN_SUPPLY, [STABLE_POOL]: '7000000000000000000' };
type Publication = { assets: Map<string, { priceUSD: string; priceUSDExact: string | null }>; poolLiquidityUSD: string; activePools: number;
  pools: Map<string, { poolTokenPriceUSD: string; liquidityUSD: string; liquidityUSDExact: string | null; priceUSD: string; priceUSDExact: string | null }> };
// Independent fixed-point formatting for the nonnegative synthetic reserves and marks.
function fixed(value: bigint, decimals: number, places = decimals): string {
  const digits = value.toString().padStart(decimals + 1, '0');
  const fraction = digits.slice(-decimals).slice(0, places).replace(/0+$/, '');
  return digits.slice(0, -decimals) + (fraction ? `.${fraction}` : '');
}
// Convert the fixture's nonnegative USD amounts into 18-decimal natural units.
function fixedUnits(text: string): bigint {
  const [whole, fraction = ''] = text.split('.');
  return BigInt(whole + fraction.padEnd(18, '0'));
}
const publications = new Map<string, Publication>();
/** Value the fixture's own 18-decimal reserves at the writer's marks, independently of the comparator. */
export function publicationAt(height: number, variant = 0): Publication {
  const key = `${height}:${variant}`;
  let publication = publications.get(key);
  if (!publication) {
    const reserves = poolsAt(height, variant), prices = deriveAssetPrices(REGISTRY, reserves);
    const assets = new Map([...prices].map(([id, mark]) => [id, { priceUSD: fixed(mark, 18), priceUSDExact: fixed(mark, 18) }]));
    let total = 0n;
    const pools = new Map(reserves.map((pool) => {
      const base = pool.baseAssetReserves * prices.get(pool.baseAssetId)!, target = pool.targetAssetReserves * prices.get(pool.targetAssetId)!;
      const liquidity = base / UNIT + target / UNIT;
      total += liquidity;
      const id = `${pool.baseAssetId}-${pool.targetAssetId}`, liquidityUSD = fixed(liquidity, 18, 8);
      const poolTokenPriceUSD = fixed(fixedUnits(liquidityUSD) * UNIT / BigInt(POOL_TOKEN_SUPPLIES[id]!), 18, 8);
      return [id, { ...assets.get(pool.targetAssetId)!, poolTokenPriceUSD, liquidityUSD, liquidityUSDExact: fixed(base + target, 36) }];
    }));
    publication = { assets, pools, poolLiquidityUSD: fixed(total, 18, 8), activePools: pools.size };
    publications.set(key, publication);
  }
  return publication;
}
export const bucket = (width: number, timestamp: number) => Math.floor(timestamp / width) * width;

export function createDatabase(directory: string, writeBufferBytes?: number): void {
  const { LiveDatabase } = require(ADDON);
  (writeBufferBytes === undefined ? LiveDatabase.create(directory) : LiveDatabase.create(directory, writeBufferBytes)).close();
}
/** Fold the WAL into the store's sorted runs (a large database then opens without replaying every commit). */
export function checkpointDatabase(directory: string): void {
  const { LiveDatabase } = require(ADDON);
  const database = LiveDatabase.open(directory);
  try { database.checkpoint(); } finally { database.close(); }
}

export const cloneDatabase = (from: string, to: string) => cpSync(from, to, { recursive: true });

export async function withRepository<T>(directory: string, callback: (repository: RocksRepository) => Promise<T>): Promise<T> {
  const previous = process.env.KASUMI_NATIVE_MODULE;
  process.env.KASUMI_NATIVE_MODULE = ADDON;
  const repository = new RocksRepository({ ...readConfig(), storageEngine: 'kasumi', kasumiPath: directory });
  try {
    await repository.prepare();
    return await callback(repository);
  } finally {
    await repository.close();
    if (previous === undefined) delete process.env.KASUMI_NATIVE_MODULE; else process.env.KASUMI_NATIVE_MODULE = previous;
  }
}

const encoder = new Encoder({ copyBuffers: true });
export const encodeValue = (value: unknown) => {
  const data = encoder.encode(value, 1536) as Buffer & { start: number; end: number };
  return Buffer.from(data.subarray(data.start, data.end));
};
export const keyOf = (parts: unknown[]) => Buffer.from(toBufferKey(parts as Parameters<typeof toBufferKey>[0]));

/** Reorder an object's fields and pass it through the actual repository encoder. The data stays equal
 * while the stored record has the same framing as a writer document. */
export const rewriteFieldOrder = (collection: IndexerDocument['collection'], id: string) => async (directory: string) =>
  withRepository(directory, async (repository) => {
    const row = (await repository.get(collection, id))!;
    const entries = Object.entries(row.data);
    if (entries.length < 2) throw new Error('fixture has no field order to change');
    await repository.deleteMany(collection, [id]); // stage a fresh write; a normalized no-op would skip the put
    await repository.upsert({ ...row, data: Object.fromEntries(entries.reverse()) });
  });

/** Raw commits that bypass the repository, for index/count damage and alternate encodings. */
export function rawCommit(directory: string, operations: Array<{ key: Buffer; value?: Buffer }>): void {
  const { LiveDatabase } = require(ADDON);
  const database = LiveDatabase.open(directory);
  try { database.commit(operations); } finally { database.close(); }
}
export function rawGet(directory: string, key: Buffer): Buffer | null {
  const { LiveDatabase } = require(ADDON);
  const database = LiveDatabase.open(directory);
  try { return database.get(key); } finally { database.close(); }
}
/** Every raw key under a key prefix, in key order (for index damage). */
export function rawRange(directory: string, prefix: unknown[]): Array<{ key: Buffer; value: Buffer }> {
  const { LiveDatabase } = require(ADDON);
  const database = LiveDatabase.open(directory);
  const end = Buffer.concat([keyOf(prefix), Buffer.from([0xff])]), rows: Array<{ key: Buffer; value: Buffer }> = [];
  try {
    for (let start = keyOf(prefix), startExclusive = false; ;) {
      const page = database.range({ start, end, startExclusive, limit: 4_096 }) as Array<{ key: Buffer; value: Buffer }>;
      rows.push(...page.map((row) => ({ key: Buffer.from(row.key), value: Buffer.from(row.value) })));
      if (page.length < 4_096) return rows;
      start = rows.at(-1)!.key; startExclusive = true;
    }
  } finally { database.close(); }
}
export const decodeRaw = (value: Buffer | null) => (value === null ? null : unpack(value));

export const doc = (collection: IndexerDocument['collection'], id: string, blockHeight: number | null, timestamp: number | null,
  data: Record<string, unknown>): IndexerDocument => ({ collection, id, blockHeight, timestamp, data: { id, ...data } });

export function chainStateDocument(height: number, wallClock = 1_800_000_000): IndexerDocument {
  return doc('updatesStreams', 'chainState', height, wallClock, { block: height, data: JSON.stringify({ lastIndexedBlock: height,
    genesisHash: SORA_MAINNET_GENESIS_HASH, blockHash: hashFor(height), blockTimestamp: timeFor(height) }) });
}

const SIGNED_CALL_FEE = '850000000000000003';

/** One executed Exchange, valued in the parent state as indexFetchedBlock values events. The stored leg amounts
 * have eight USD places and the network volume of one Exchange is the larger of the two valued legs. */
function swapAt(height: number) {
  const baseAssetAmount = '2.00000000009', targetAssetAmount = '3.125';
  const marks = publicationAt(height - 1).assets;
  const legUSD = (assetId: string, amount: string) => fixed(fixedUnits(amount) * fixedUnits(marks.get(assetId)!.priceUSDExact!) / UNIT, 18, 8);
  const baseAssetAmountUSD = legUSD(XOR, baseAssetAmount), targetAssetAmountUSD = legUSD(VAL, targetAssetAmount);
  return { baseAssetId: XOR, targetAssetId: VAL, selectedMarket: 'PoolXYK', baseAssetAmount, targetAssetAmount, baseAssetAmountUSD, targetAssetAmountUSD,
    exchangeVolumeUSD: fixedUnits(baseAssetAmountUSD) > fixedUnits(targetAssetAmountUSD) ? baseAssetAmountUSD : targetAssetAmountUSD };
}

// The extended fixture places signed calls at its chosen stride and tip. Idle blocks have zero event flows.
const idleBlock = (height: number) => extraBlocks > 0 && height > at(100) && height !== P && height % historyStride !== 0;
const historyVariant = (height: number) => extraBlocks > 0 && height > at(100) && height % 225 === 0
  ? ['assets', 'mint'] as const : HISTORY_VARIANTS[height % HISTORY_VARIANTS.length]!;
export function blockRow(height: number, extra: Record<string, unknown> = {}) {
  // The sparse horizon is inherited. Each subsequent block executes one successful signed call. A synthetic
  // bridge mint reports its originating call's fee and incoming movement; the block counts that call once.
  const module = height >= FIRST - 1 ? historyVariant(height)[0] : null;
  const flows = idleBlock(height)
    ? { transactions: 0, fees: '0', volumeUSD: '0', swaps: 0, bridgeIncomingTransactions: 0, bridgeOutgoingTransactions: 0 }
    : module === null
    ? { transactions: height % 4, fees: String(height * 7), volumeUSD: `${height}.5`, swaps: height % 2, bridgeIncomingTransactions: 0,
      bridgeOutgoingTransactions: height % 5 === 0 ? 1 : 0 }
    : { transactions: 1, fees: SIGNED_CALL_FEE, volumeUSD: module === 'liquidityProxy' ? swapAt(height).exchangeVolumeUSD : '0',
      swaps: Number(module === 'liquidityProxy'), bridgeIncomingTransactions: Number(module === 'bridgeProxy'),
      bridgeOutgoingTransactions: Number(module === 'ethBridge') };
  return doc('networkSnapshots', `block-${height}`, height, timeFor(height), { type: 'BLOCK', timestamp: timeFor(height), accounts: null, accountCountAvailable: false,
    accountCreationEvents: { version: 1, count: height % 3, blockHash: hashFor(height), parentHash: hashFor(height - 1), admissionDigest: ADMISSION_DIGEST },
    ...flows, ...extra });
}

type ChartCollection = 'assetSnapshots' | 'poolSnapshots' | 'orderBookSnapshots';
const CHART_PREFIX = { assetSnapshots: 'asset', poolSnapshots: 'pool', orderBookSnapshots: 'orderBook' } as const;
const PRICE_FIELD = { assetSnapshots: 'priceUSD', poolSnapshots: 'priceUSD', orderBookSnapshots: 'price' } as const;
/** Each entity's price at a sample; a variant shifts it (a sample whose price differs). */
export const CHART_PRICE = { assetSnapshots: 3.5, poolSnapshots: 2.5, orderBookSnapshots: 5.5 } as const;
export const priceOf = (collection: ChartCollection, variant = 0) => String(CHART_PRICE[collection] + variant);
const priceAt = (collection: ChartCollection, entity: string, height: number, variant = 0) => {
  if (collection === 'orderBookSnapshots') return bookAt(height, variant).price;
  const asset = collection === 'assetSnapshots' ? entity : entity.split('-')[1]!;
  const mark = publicationAt(height, variant).assets.get(asset)?.priceUSD ?? '0';
  const [integer, fraction = ''] = mark.split('.');
  const truncated = fraction.slice(0, 8).replace(/0+$/, '');
  return integer + (truncated ? `.${truncated}` : '');
};
const TIME_WIDTHS = [['DEFAULT', 300], ['HOUR', 3_600], ['DAY', DAY], ['MONTH', 30 * DAY]] as const;
/** The heights of the synthetic book's orders (historyRows): every serial height from FIRST to P. */
const BOOK_KEY = { dexId: 0, base: VAL, quote: XOR };
const BID_PRICE = 5n * UNIT;
const ORDER_HEIGHTS = Array.from({ length: Math.floor((P - FIRST) / 25) + 1 }, (_value, index) => FIRST + index * 25)
  .filter(height => !idleBlock(height));

/** The data one sample of an entity writes at `height` (createAssetDocuments, createPoolDocuments, createOrderBookDocuments). */
function sampleData(collection: ChartCollection, entity: string, height: number, variant: number, ohlc: Record<string, string>, type = 'BLOCK') {
  const timestamp = timeFor(height);
  const inputs = sampleAnalytics.get(height);
  if (collection === 'assetSnapshots') {
    const aggregate = inputs?.assets.get(entity)?.get(type);
    return { assetId: entity, denominator: '1000', timestamp, type, supply: String(1_000 + height),
      mint: fixed(aggregate?.mint ?? 0n, 18, 10), burn: fixed(aggregate?.burn ?? 0n, 18, 10), priceUSD: ohlc,
      volume: { amount: fixed(aggregate?.volumeAmount ?? 0n, 18, 10), amountUSD: fixed(aggregate?.volumeUSD ?? 0n, 18, 8) } };
  }
  if (collection === 'poolSnapshots') {
    // The pool's reserves at the height, its liquidity at the prices those reserves give, and its token price.
    const aggregate = inputs?.pools.get(entity)?.get(type);
    const pool = poolsAt(height, variant).find((item) => `${item.baseAssetId}-${item.targetAssetId}` === entity)!;
    const { liquidityUSD, poolTokenPriceUSD } = publicationAt(height, variant).pools.get(entity)!;
    return { poolId: entity, timestamp, type, priceUSD: ohlc, baseAssetReserves: String(pool.baseAssetReserves), targetAssetReserves: String(pool.targetAssetReserves),
      chameleonAssetReserves: '0', baseAssetVolume: fixed(aggregate?.baseAssetVolume ?? 0n, 18, 10), targetAssetVolume: fixed(aggregate?.targetAssetVolume ?? 0n, 18, 10),
      chameleonAssetVolume: '0', poolTokenSupply: POOL_TOKEN_SUPPLIES[entity]!,
      poolTokenPriceUSD, liquidityUSD, volumeUSD: fixed(aggregate?.volumeUSD ?? 0n, 18, 8) };
  }
  const orders = inputs?.orderBooks.get(entity)?.get(type);
  return { orderBookId: entity, timestamp, type, price: ohlc, baseAssetVolume: fixed(orders?.baseAssetVolume ?? 0n, 18, 10),
    quoteAssetVolume: fixed(orders?.quoteAssetVolume ?? 0n, 18, 10), volumeUSD: fixed(orders?.volumeUSD ?? 0n, 18, 8),
    liquidityUSD: bookAt(height, variant).liquidityUSD };
}
const flat = (price: string) => ({ open: price, high: price, low: price, close: price });

/**
 * Writer-consistent chart rows of one entity for a set of samples ([height, variant]): a BLOCK row per sample and, per
 * time bucket, the row of its last sample with the open of its first, the high/low of all and the close of the last.
 */
export function sampledRows(collection: ChartCollection, entity: string, samples: Array<[number, number?]>): IndexerDocument[] {
  const prefix = CHART_PREFIX[collection];
  const sorted = [...samples].sort((a, b) => a[0] - b[0]);
  const rows: IndexerDocument[] = [];
  for (const [height, variant = 0] of sorted) {
    const id = `${prefix}-${entity}-BLOCK-${height}`;
    rows.push(doc(collection, id, height, timeFor(height), sampleData(collection, entity, height, variant, flat(priceAt(collection, entity, height, variant)))));
  }
  for (const [type, width] of TIME_WIDTHS) {
    const groups = new Map<number, Array<[number, number]>>();
    for (const [height, variant = 0] of sorted) {
      const start = bucket(width, timeFor(height));
      let group = groups.get(start);
      if (!group) groups.set(start, group = []);
      group.push([height, variant]);
    }
    for (const [start, group] of groups) {
      const prices = group.map(([height, variant]) => Number(priceAt(collection, entity, height, variant)));
      // A book's extremes also take the orders inside each sample's rolling window (synthetic orders price 5).
      if (collection === 'orderBookSnapshots') {
        for (const [sample] of group) if (ORDER_HEIGHTS.some((order) => timeFor(order) <= timeFor(sample) && timeFor(order) >= timeFor(sample) - width)) prices.push(5);
      }
      const [height, variant] = group.at(-1)!;
      const ohlc = { open: priceAt(collection, entity, ...group[0]!), high: String(Math.max(...prices)), low: String(Math.min(...prices)),
        close: priceAt(collection, entity, height, variant) };
      rows.push(doc(collection, `${prefix}-${entity}-${type}-${start}`, height, timeFor(height), sampleData(collection, entity, height, variant, ohlc, type)));
    }
  }
  return rows;
}
/** The rows of one sample of one entity, for every type (a bucket's row as if this were its only sample). */
export const chartRows = (collection: ChartCollection, entity: string, height: number, variant = 0) =>
  sampledRows(collection, entity, [[height, variant]]);

/**
 * Close an asset's HOUR row in the block transaction after the hour, with the writer's own boundary builder
 * (buildAssetHourlyCloseDocumentsAtBoundary) over the pinned state of the hour's last block: the registered assets, every
 * pool, and the prices and routes the writer's own deriveAssetPrices gives. A target the state does not register closes
 * without metadata. A newly listed target contributes its registration and direct XOR pool to the pinned state.
 */
export function closeHour(row: IndexerDocument | null, assetId: string, before: number, symbol = 'XOR',
  listing?: { baseAssetReserves: bigint; targetAssetReserves: bigint }): IndexerDocument {
  const assets = new Map(ASSETS.map(([id, assetSymbol]) => [id as string, { id: id as string, symbol: assetSymbol as string, decimals: 18 }]));
  const pools = poolsAt(before);
  if (listing) {
    assets.set(assetId, { id: assetId, symbol, decimals: 18 });
    pools.push({ baseAssetId: XOR, targetAssetId: assetId, ...listing });
  }
  const priceRoutes = new Map<string, ReturnType<typeof poolsAt>>();
  const prices = deriveAssetPrices(assets, pools, priceRoutes);
  const id = assetHourlyCloseId(assetId, timeFor(before));
  return buildAssetHourlyCloseDocumentsAtBoundary({ before: { height: before, hash: hashFor(before), timestamp: timeFor(before) },
    after: { height: before + 1, hash: hashFor(before + 1), timestamp: timeFor(before + 1) }, genesisHash: HOURLY_HISTORY_GENESIS, denominator: '1000',
    assets, prices, pools, priceRoutes, xorPoolsComplete: true, targets: [{ id: assetId, symbol }],
    previous: new Map(row ? [[id, row]] : []) })[0]!;
}
/** The base targets the state does not register, closed without metadata (close-only rows). */
export const unpricedCloses = (before: number) => HOURLY_HISTORY_ASSETS.filter((target) => !ASSETS.some(([id]) => id === target.id))
  .map((target) => closeHour(null, target.id, before, target.symbol));

const WIDTH = { DEFAULT: 300, HOUR: 3_600, DAY: DAY, MONTH: 30 * DAY } as const;
type Flows = { transactions: number; swaps: number; bridgeIncomingTransactions: number; bridgeOutgoingTransactions: number; fees: bigint; volume: bigint };
const flowsOf = new Map<number, Flows>();
/** The flows of one synthetic BLOCK row (blockRow), kept: the aggregates below sum many thousands of them. */
function blockFlows(height: number): Flows {
  let flows = flowsOf.get(height);
  if (!flows) {
    const data = blockRow(height).data as Record<string, any>;
    flows = { transactions: data.transactions, swaps: data.swaps, bridgeIncomingTransactions: data.bridgeIncomingTransactions,
      bridgeOutgoingTransactions: data.bridgeOutgoingTransactions, fees: BigInt(data.fees), volume: fixedUnits(data.volumeUSD) };
    flowsOf.set(height, flows);
  }
  return flows;
}
/** The flows of the BLOCK rows from `from` through `to`. */
function sum(from: number, to: number) {
  let transactions = 0, swaps = 0, bridgeIncomingTransactions = 0, bridgeOutgoingTransactions = 0, fees = 0n, volume = 0n;
  for (let height = from; height <= to; height += 1) {
    const data = blockFlows(height);
    transactions += data.transactions; swaps += data.swaps; bridgeIncomingTransactions += data.bridgeIncomingTransactions;
    bridgeOutgoingTransactions += data.bridgeOutgoingTransactions; fees += data.fees; volume += data.volume;
  }
  return { transactions, fees: fees.toString(), volumeUSD: fixed(volume, 18, 8), swaps, bridgeIncomingTransactions, bridgeOutgoingTransactions };
}
export const heightsBetween = (from: number, to: number) => Array.from({ length: Math.max(0, to - from + 1) }, (_value, index) => from + index);
/** The first retained block at or after a time (block times never decrease with the height). */
export function firstHeightAt(timestamp: number): number {
  let low = OLDEST, high = P + 1;
  while (low < high) { const middle = Math.floor((low + high) / 2); if (timeFor(middle) < timestamp) low = middle + 1; else high = middle; }
  return low;
}
/** The last block of the bucket holding `height` (a bucket still open at P ends at P). */
export const lastBlockOf = (type: keyof typeof WIDTH, height: number) => firstHeightAt(bucket(WIDTH[type], timeFor(height)) + WIDTH[type]) - 1;
/**
 * A network aggregate row written at `height`, its rolling flows and calendar recomputed from the synthetic BLOCK rows:
 * a full sample (stock fields) or a flow-only flush; `sealed` completes the calendar (a flush of a finished bucket).
 */
export function networkAggregate(type: keyof typeof WIDTH, height: number, stock = true, sealed = false, variant = 0): IndexerDocument {
  const width = WIDTH[type];
  const start = bucket(width, timeFor(height));
  const id = `network-all-${type}-${start}`;
  // The calendar needs the bucket's preceding block (networkCalendarFlows, chain.ts:12181): every bucket after the oldest row's.
  const first = firstHeightAt(start);
  const calendarFlows = first > OLDEST ? { version: 1, bucketStart: start, bucketEnd: start + width, throughBlock: height,
    throughTimestamp: timeFor(height), complete: sealed, ...sum(first, height), accounts: null, accountCountAvailable: false } : undefined;
  const bookLiquidityUSD = stock && height >= FIRST ? bookAt(height, variant).liquidityUSD : '0';
  const flows = sum(firstHeightAt(timeFor(height) - width), height);
  // Match createNetworkSnapshotDocuments/advanceNetworkBackfillWindow and the Stats projection's field order.
  return doc('networkSnapshots', id, height, timeFor(height), { type, timestamp: timeFor(height), accounts: null,
    transactions: flows.transactions, fees: flows.fees, ...(calendarFlows ? { calendarFlows } : {}),
    ...(stock ? { liquidityUSD: fixed(fixedUnits(publicationAt(height, variant).poolLiquidityUSD) + fixedUnits(bookLiquidityUSD), 18, 8),
      poolLiquidityUSD: publicationAt(height, variant).poolLiquidityUSD, orderBookLiquidityUSD: bookLiquidityUSD } : {}),
    volumeUSD: flows.volumeUSD, swaps: flows.swaps,
    ...(stock ? { activePools: publicationAt(height, variant).activePools, activeOrderBooks: Number(bookLiquidityUSD !== '0'), listedAssets: ASSETS.length } : {}),
    bridgeIncomingTransactions: flows.bridgeIncomingTransactions, bridgeOutgoingTransactions: flows.bridgeOutgoingTransactions, accountCountAvailable: false });
}
/** A full row as its sample at `height` wrote it, with the calendar a later refresh completed (the row keeps its height). */
export const sealedAggregate = (type: keyof typeof WIDTH, height: number, variant = 0): IndexerDocument => {
  const row = networkAggregate(type, height, true, false, variant);
  // (A bucket without a preceding block has no calendar to complete.)
  const calendarFlows = networkAggregate(type, lastBlockOf(type, height), false, true).data.calendarFlows;
  return calendarFlows === undefined ? row : { ...row, data: { ...row.data, calendarFlows } };
};
/** One writer's refreshes: its serial samples over the retained horizon outside each catch-up's skipped heights, and each closing refresh. */
export const refreshesFor = (catchups: Array<{ first: number; closing: number }>): number[] => [...new Set([
  ...heightsBetween(OLDEST, P).filter((height) => height % 25 === 0 && !catchups.some((catchup) => height >= catchup.first && height < catchup.closing)),
  ...catchups.map((catchup) => catchup.closing)])].sort((a, b) => a - b);
/**
 * One writer's last write of every network bucket: serial samples outside each catch-up's skipped heights, the flow-only
 * flush of a bucket's last block while a catch-up [first, closing] indexes the next block, and the closing sample. Every
 * refresh holds the calendar cache (its 30-day input), so it also completes the calendar of the bucket before its own,
 * of each type, and of every HOUR and DAY bucket that ended since its previous refresh, keeping the row's height
 * (createCompletedNetworkCalendarDocuments, chain.ts:12193): a full row whose bucket ended is sealed once a later
 * refresh of that writer falls in the next bucket (an HOUR or DAY row: once any later refresh exists).
 */
export function networkRowsFor(catchups: Array<{ first: number; closing: number }>, variants = new Map<number, number>()): IndexerDocument[] {
  const rows: IndexerDocument[] = [];
  const refreshes = refreshesFor(catchups);
  for (const type of ['DEFAULT', 'HOUR', 'DAY', 'MONTH'] as const) {
    const width = WIDTH[type];
    // Each bucket's blocks are one range of heights (block times never decrease).
    for (let start = bucket(width, timeFor(OLDEST)); start <= timeFor(P); start += width) {
      const first = firstHeightAt(start), last = firstHeightAt(start + width) - 1;
      if (first > last) continue;
      const writes: Array<{ time: number; height: number; flow: boolean }> = [];
      // Its last serial sample (the earlier ones were overwritten).
      for (let height = Math.floor(last / 25) * 25; height >= first; height -= 25) {
        if (catchups.some((catchup) => height >= catchup.first && height < catchup.closing)) continue;
        writes.push({ time: height + 0.5, height, flow: false });
        break;
      }
      for (const catchup of catchups) {
        if (catchup.first <= last + 1 && last + 1 <= catchup.closing) writes.push({ time: last + 1, height: last, flow: true });
        if (catchup.closing >= first && catchup.closing <= last) writes.push({ time: catchup.closing + 0.9, height: catchup.closing, flow: false });
      }
      const latest = writes.sort((a, b) => a.time - b.time).at(-1);
      if (!latest) continue;
      // The first refresh after the bucket's last block decides (a later one is no nearer to the next bucket).
      let low = 0, high = refreshes.length;
      while (low < high) { const middle = (low + high) >> 1; if (refreshes[middle]! <= last) low = middle + 1; else high = middle; }
      const next = refreshes[low];
      const sealed = !latest.flow && next !== undefined && (type === 'HOUR' || type === 'DAY' || bucket(width, timeFor(next)) === start + width);
      rows.push(sealed ? sealedAggregate(type, latest.height, variants.get(latest.height)) : networkAggregate(type, latest.height, !latest.flow, latest.flow, variants.get(latest.height)));
    }
  }
  return rows;
}

/** A row as a refresh without its calendar cache writes it (createNetworkSnapshotDocuments, chain.ts:12102). */
export const streamedRow = (row: IndexerDocument): IndexerDocument => {
  const { calendarFlows: _none, ...data } = row.data;
  return { ...row, data };
};
/** A row's calendar in the field order the writer stores it: serializeNetworkCalendarBucket, then the Stats projection. */
export const serializedCalendar = (row: IndexerDocument) => {
  const flows = row.data.calendarFlows as Record<string, unknown>;
  return Object.fromEntries(['version', 'bucketStart', 'bucketEnd', 'throughBlock', 'throughTimestamp', 'complete', 'accounts', 'transactions', 'fees',
    'volumeUSD', 'swaps', 'bridgeIncomingTransactions', 'bridgeOutgoingTransactions', 'accountCountAvailable'].map((field) => [field, flows[field]]));
};
/**
 * A live writer whose analytics exceeded the retained-load budget from one sample on (at(-1150), the last of its hour)
 * and which streamed every refresh since: the full rows written from there on carry no calendar, and nothing sealed
 * them. Its earlier refreshes held the cache, so every bucket that ended before is sealed.
 */
export const STREAMED_FROM = at(-1_150);
export const streamedClone = (rows: IndexerDocument[]): IndexerDocument[] => rows.map((row) =>
  (row.blockHeight! >= STREAMED_FROM && row.data.listedAssets !== undefined ? streamedRow(row) : row));

const HISTORY_VARIANTS = [
  ['liquidityProxy', 'swap'], ['ethBridge', 'transferToSidechain'], ['bridgeMultisig', 'asMulti'], ['bridgeProxy', 'mint'],
  ['assets', 'transfer'], ['poolXYK', 'depositLiquidity'], ['poolXYK', 'withdrawLiquidity'], ['utility', 'batchAll'], ['assets', 'burn'],
] as const;
export const ACCOUNT = 'cnTQ1kbv7PBNNQrEb1tZpmK7hhnohgfbbvjvRA3cFTRB1Rt3r';

const writer = Object.create(ChainIndexer.prototype);
// Ordinary (non-Polkamarkt) per-account projections emitted with every local-account history element.
export function accountTransaction(history: IndexerDocument, account = ACCOUNT): IndexerDocument {
  return writer.createAccountTransactionDocuments({ id: history.id, accounts: [account] }, history.blockHeight, history.timestamp, history)[0];
}
export function callDocument(height: number, id: string, module: string, method: string, data: Record<string, unknown>,
  assets: string[] = [], fee = '0'): IndexerDocument {
  return writer.createHistoryElementDocument({ id, module, method, address: ACCOUNT, fee, failed: false, calls: [], callNames: [],
    history: { from: ACCOUNT, to: '', assets, data } }, height, timeFor(height), hashFor(height));
}
export function historyRows(height: number): IndexerDocument[] {
  if (idleBlock(height)) return [];
  const [module, method] = historyVariant(height);
  const id = `0x${(0x9000_0000 + height).toString(16).padStart(64, '0')}${module === 'bridgeProxy' ? '-mint' : ''}`;
  const swap = module === 'liquidityProxy';
  const history = callDocument(height, id, module, method, swap ? swapAt(height) : { amount: String(height), assetId: XOR },
    swap ? [XOR, VAL] : [XOR], SIGNED_CALL_FEE);
  const rows = [history, accountTransaction(history)];
  if (height % 25 === 0) {
    rows.push(writer.createVaultEventDocuments('CollateralDeposit', { cdpId: '1', amount: String(5n * UNIT) }, height, timeFor(height), ACCOUNT)[0]);
    rows.push(...writer.createOrderBookEventDocuments('LimitOrderPlaced', { orderBookId: BOOK_KEY, orderId: height, side: 'Buy',
      amount: String(UNIT), price: String(BID_PRICE) }, height, timeFor(height), ACCOUNT, deriveAssetPrices(REGISTRY, poolsAt(height - 1)), REGISTRY));
  }
  return rows;
}

// These legacy collections have no suffix producer in Stats. Use their former fixture IDs solely in damage tests.
export function legacyChild(collection: 'historyCalls' | 'accountTrades', height: number) {
  const parent = historyRows(height)[0]!;
  return collection === 'historyCalls' ? doc(collection, `${parent.id}-0`, height, timeFor(height), { historyElementId: parent.id, module: 'assets',
    method: 'transfer', data: { to: ACCOUNT, amount: '1' }, timestamp: timeFor(height), blockHeight: height })
    : doc(collection, `trade-${height}`, height, timeFor(height), { accountId: ACCOUNT, marketId: '1', amount: '2',
      timestamp: timeFor(height), blockHeight: height });
}

// Build expected aggregate amounts with the writer itself, independently of the comparator's replay. It reads the
// fixture's retained history at the sample height, including the original XOR fee and the synthetic bridge mint.
type Aggregate = Record<string, bigint>;
type FixtureAnalytics = { assets: Map<string, Map<string, Aggregate>>; pools: Map<string, Map<string, Aggregate>>;
  orderBooks: Map<string, Map<string, Aggregate>>; assetOrderBookLiquidity: Map<string, bigint>;
  orderBookActiveReserves: Map<string, { baseAssetReserves: bigint; quoteAssetReserves: bigint; liquidityUSD: bigint }> };
const sampleAnalytics = new Map<number, FixtureAnalytics>();
// Live storage keeps every bid still executable and one ask of a VAL above them. The writer merges the storage legs
// into the history-derived reserves and joins the level IDs to those same executable orders before quoting the book.
function bookInputs(height: number, variant: number) {
  const orders = ORDER_HEIGHTS.filter(placed => placed <= height).map(placed => String(placed));
  const askPrice = String(BigInt(6 + 2 * variant) * UNIT), bidPrice = String(BID_PRICE);
  const order = (id: string, side: string, price: string) => [{ args: [BOOK_KEY, id] }, { id, side, price, amount: String(UNIT), expiresAt: String(P + 1) }];
  return { books: [[{ args: [BOOK_KEY] }, { status: 'Trade' }]], bids: [[{ args: [BOOK_KEY, bidPrice] }, orders]],
    asks: [[{ args: [BOOK_KEY, askPrice] }, ['1']]], limits: [...orders.map(id => order(id, 'Buy', bidPrice)), order('1', 'Sell', askPrice)] };
}
type BookPublication = { price: string; liquidityUSD: string; analytics: FixtureAnalytics };
const books = new Map<string, BookPublication>();
function bookAt(height: number, variant = 0): BookPublication {
  const key = `${height}:${variant}`;
  let book = books.get(key);
  if (!book) {
    const inputs = bookInputs(height, variant), historical = sampleAnalytics.get(height)!;
    const analytics = { ...historical, orderBookActiveReserves: structuredClone(historical.orderBookActiveReserves),
      assetOrderBookLiquidity: new Map(historical.assetOrderBookLiquidity) };
    writer.mergeLimitOrderStorage(inputs.limits, REGISTRY, deriveAssetPrices(REGISTRY, poolsAt(height, variant)), analytics);
    const levels = writer.extractOrderBookPriceLevels(inputs.bids, inputs.asks, inputs.limits, height).get(ORDER_BOOK);
    book = { analytics, liquidityUSD: fixed(analytics.orderBookActiveReserves.get(ORDER_BOOK)!.liquidityUSD, 18, 8),
      price: fixed((levels.bestBid + levels.bestAsk) / 2n, 18, 8) };
    books.set(key, book);
  }
  return book;
}
let publishedAssets: IndexerDocument[], publishedBooks: IndexerDocument[];
{
  const history: IndexerDocument[] = [], orders: IndexerDocument[] = [];
  writer.loadAnalyticsInputDocuments = async () => ({ documents: { history, orderBookOrders: orders, assetDaySnapshots: [], orderBookDaySnapshots: [] },
    rollingNetworkInputs: { totals: new Map() } });
  for (let height = FIRST - 1; height <= P; height++) {
    for (const row of historyRows(height)) {
      if (row.collection === 'historyElements') history.push(row);
      if (row.collection === 'orderBookOrders') orders.push(row);
    }
    if (extraBlocks && height > at(100) && height % 25 !== 0 && height !== SESSION.end) continue;
    const reserves = poolsAt(height);
    const pools = reserves.map(pool => ({ ...pool, id: `${pool.baseAssetId}-${pool.targetAssetId}`, priceUSD: priceAt('assetSnapshots', pool.targetAssetId, height) }));
    sampleAnalytics.set(height, await writer.buildAnalytics(timeFor(height), REGISTRY, deriveAssetPrices(REGISTRY, reserves), pools, {}, height));
  }
  // The writer produces the asset rows at P from these registrations, reserves, prices and the same history fold.
  const assets = new Map([...REGISTRY].map(([id, asset]) => [id, { ...asset, supply: BigInt(1_000 + P) }]));
  const pools = poolsAt(P), liquidity = new Map(ASSETS.map(([id]) => [id, pools.reduce((sum, pool) =>
    sum + (pool.baseAssetId === id ? pool.baseAssetReserves : 0n) + (pool.targetAssetId === id ? pool.targetAssetReserves : 0n), 0n)]));
  const prices = deriveAssetPrices(assets, pools), { analytics } = bookAt(P), input = bookInputs(P, 0);
  publishedAssets = await writer.createAssetDocuments(assets, prices, liquidity, analytics, P, timeFor(P), false);
  publishedBooks = await writer.createOrderBookDocuments(input.books, input.bids, input.asks, input.limits, assets, prices, analytics, P, timeFor(P), false);
}

/** Core rows and their published reconciliation marker at P (verifyStatsCoreReconciliation). */
export function coreRows(): IndexerDocument[] {
  const at = (data: Record<string, unknown>, collection: IndexerDocument['collection'], id: string) => doc(collection, id, P, timeFor(P), data);
  // One refresh at P: the registered assets and the pools' reserves at P give every price and every pool's liquidity.
  const published = publicationAt(P), pools = poolsAt(P);
  return [
    ...structuredClone(publishedAssets),
    // The refresh at P sampled each pool from the state it published (sampleData).
    ...pools.map((pool) => {
      const id = `${pool.baseAssetId}-${pool.targetAssetId}`, valued = published.pools.get(id)!;
      return at({ baseAssetId: pool.baseAssetId, targetAssetId: pool.targetAssetId, baseAssetReserves: String(pool.baseAssetReserves),
        targetAssetReserves: String(pool.targetAssetReserves), chameleonAssetReserves: '0', multiplier: 0, priceUSD: valued.priceUSD,
        priceUSDExact: valued.priceUSDExact, liquidityUSDExact: valued.liquidityUSDExact, strategicBonusApy: '0', poolTokenSupply: POOL_TOKEN_SUPPLIES[id]!,
        poolTokenPriceUSD: valued.poolTokenPriceUSD, liquidityUSD: valued.liquidityUSD }, 'poolXYKs', id);
    }),
    ...structuredClone(publishedBooks),
    // The streams name exactly the published assets and pools (createUpdateStreams, createPriceStreamDocument).
    at({ block: P, data: JSON.stringify(Object.fromEntries(ASSETS.map(([id]) => [id, published.assets.get(id)?.priceUSD ?? '0']))),
      pricesExact: Object.fromEntries(ASSETS.filter(([id]) => published.assets.has(id)).map(([id]) => [id, published.assets.get(id)!.priceUSDExact])) }, 'updatesStreams', 'price'),
    at({ block: P, data: JSON.stringify(Object.fromEntries(pools.map((pool) => [`${pool.baseAssetId}-${pool.targetAssetId}`, '0']))) }, 'updatesStreams', 'apy'),
    at({ block: P, data: JSON.stringify(Object.fromEntries(ASSETS.map(([id, symbol, name]) => [id, JSON.stringify({ address: id, name, symbol, decimals: 18 })]))) },
      'updatesStreams', 'assetRegistration'),
  ];
}

export function markerFor(core: IndexerDocument[], generation = '11111111-1111-4111-8111-111111111111'): IndexerDocument {
  const manifest = core.map((row) => ({ key: `${row.collection}/${row.id}`, sha256: statsEvidenceDigest(row) }))
    .sort((a, b) => (a.key < b.key ? -1 : 1));
  return doc('updatesStreams', STATS_RECONCILIATION_ID, P, null, { schema: 'sora-nexus-stats-core-reconciliation-v1', admissionDigest: ADMISSION_DIGEST,
    policyHash: admission.policy.policyHash, block: P, hash: hashFor(P), generation, ready: true, rows: manifest.length, nominatorCount: null,
    closedVaultHistorySha256: null, normalizedRowsSha256: statsEvidenceDigest(manifest), collections: ['assets', 'poolXYKs', 'orderBooks'],
    streams: ['price', 'apy', 'assetRegistration'] });
}

/** The sealed public Burn interval through P (readPublicBurnActivity). */
/** An unseeded interval starts at the first block indexed after the admitted cursor (observePublicBurnActivity). */
const BURN = { startBlock: prefix.block + 2, throughBlock: P, throughTimestamp: timeFor(P), burnCount: 3, burnedXor: '12.5', tonswapCount: 1, tonswapXor: '2' };

/**
 * The pinned evidence files the synthetic databases were written from (README: "Pinned evidence"): the account-creation
 * prefix ending at FIRST - 2 (every BLOCK row from FIRST - 1 carries a marker) and the historical TONSWAP campaign.
 */
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
export const CREATION = { schema: 'pi-account-creation-prefix-v1', admissionDigest: ADMISSION_DIGEST, startBlock: RECOVERY_CHECKPOINT.block + 1,
  startParentHash: hashFor(RECOVERY_CHECKPOINT.block), startParentTimestamp: timeFor(RECOVERY_CHECKPOINT.block), throughBlock: FIRST - 2,
  throughHash: hashFor(FIRST - 2), throughTimestamp: timeFor(FIRST - 2), sourceSha256: 'd'.repeat(64), counts: [] as number[][] };
export const CAMPAIGN = { schema: 'pi-historical-burn-campaign-prefix-v1', genesisHash: SORA_MAINNET_GENESIS_HASH, policyHash: admission.policy.policyHash,
  admissionDigest: ADMISSION_DIGEST, startBlock: TONSWAP_START_BLOCK, throughBlock: 27_728_669, throughTimestamp: 1_790_028_576, burnCount: 28,
  burnedXor: '10263.4', tonswapCount: 28, tonswapXor: '10263.4', startParentHash: `0x${'31'.padStart(64, '0')}`, throughHash: `0x${'32'.padStart(64, '0')}`,
  sourceSha256: 'e'.repeat(64) };
export const CREATION_TEXT = JSON.stringify(CREATION), CAMPAIGN_TEXT = JSON.stringify(CAMPAIGN);
export const CREATION_SHA256 = sha256(CREATION_TEXT), CAMPAIGN_SHA256 = sha256(CAMPAIGN_TEXT);
export type Evidence = { env: Record<string, string>; rootInodes: string[] };
/** Write evidence files into a directory; the campaign file stands for a root-owned file (ROOT_SHIM). */
export function writeEvidence(directory: string, files: Record<string, string> = { 'account-creations.json': CREATION_TEXT,
  'tonswap-campaign.json': CAMPAIGN_TEXT }): Evidence {
  mkdirSync(directory, { recursive: true });
  const env: Record<string, string> = {}, rootInodes: string[] = [];
  for (const [name, text] of Object.entries(files)) writeFileSync(join(directory, name), text, { mode: 0o644 });
  if (files['account-creations.json'] !== undefined) {
    env.STATS_ACCOUNT_CREATION_FILE = join(directory, 'account-creations.json');
    env.STATS_ACCOUNT_CREATION_SHA256 = sha256(files['account-creations.json']);
  }
  if (files['tonswap-campaign.json'] !== undefined) {
    env.PUBLIC_TONSWAP_CAMPAIGN_PATH = join(directory, 'tonswap-campaign.json');
    env.PUBLIC_TONSWAP_CAMPAIGN_SHA256 = sha256(files['tonswap-campaign.json']);
    rootInodes.push(String(statSync(env.PUBLIC_TONSWAP_CAMPAIGN_PATH).ino));
  }
  return { env, rootInodes };
}
let defaultEvidence: Evidence | null = null;
export const useEvidence = (evidence: Evidence | null) => { defaultEvidence = evidence; };

export type Side = 'private' | 'reference';
/** The chart samples each writer took: the reference every serial height; the private writer none inside the session but its end. */
export const samplesOf = (side: Side) => heightsBetween(FIRST, P).filter((height) => height % 25 === 0 &&
  (side === 'reference' || height < SESSION.start || height >= SESSION.end)).concat(side === 'private' && SESSION.end % 25 !== 0 ? [SESSION.end] : [])
  .sort((a, b) => a - b);
export const ENTITIES = [['assetSnapshots', XOR], ['poolSnapshots', `${XOR}-${VAL}`], ['orderBookSnapshots', ORDER_BOOK]] as const;
/** The entities every refresh samples besides: the other registered assets and the stable pool. */
export const BACKGROUND = [['assetSnapshots', VAL], ['assetSnapshots', DAI], ['poolSnapshots', STABLE_POOL]] as const;
/** The hour that closed inside the session: its last block before the boundary. */
export const CLOSED_HOUR_BEFORE = heightsBetween(FIRST, P).find((height) => timeFor(height + 1) >= BOUNDARY && timeFor(height) < BOUNDARY)!;

// The standard pair has one forced boundary. The extended session crosses additional real UTC hours.
const closeHeights = [CLOSED_HOUR_BEFORE];
if (extraBlocks) {
  for (let height = CLOSED_HOUR_BEFORE + 1; height < P; height++) {
    if (bucket(3_600, timeFor(height + 1)) > bucket(3_600, timeFor(height))) closeHeights.push(height);
  }
}

export type SideOptions = { samples?: Array<[number, number]>; catchups?: Array<{ first: number; closing: number }> };
/** What one writer wrote on its own: its chart samples, its last network writes, and the hour it closed over its samples. */
export function* sideDocumentGroups(side: Side, options: SideOptions = {}): Generator<IndexerDocument[]> {
  const samples = options.samples ?? samplesOf(side).map((height) => [height, 0] as [number, number]);
  const catchups = options.catchups ?? (side === 'private' ? [{ first: SESSION.start, closing: SESSION.end }] : []);
  const closeOnly = new Map<string, IndexerDocument>();
  const prices = new Map<string, string>(PRICED_ASSETS.map(([id, symbol]) => [id, symbol]));
  for (const [collection, entity] of [...ENTITIES, ...BACKGROUND, ...extraAssets.map(([id]) => ['assetSnapshots', id] as const)]) {
    const rows = sampledRows(collection, entity, samples);
    const symbol = collection === 'assetSnapshots' ? prices.get(entity) : undefined;
    if (symbol) {
      const hours = new Map(rows.flatMap((row, i) => row.data.type === 'HOUR' ? [[row.id, i] as const] : []));
      for (const before of closeHeights) {
        const hourId = `asset-${entity}-HOUR-${bucket(3_600, timeFor(before))}`;
        const i = hours.get(hourId);
        const closed = closeHour(i === undefined ? null : rows[i]!, entity, before, symbol);
        if (i === undefined) closeOnly.set(`${before}/${entity}`, closed);
        else rows[i] = closed;
      }
    }
    yield rows;
  }
  yield networkRowsFor(catchups, new Map(samples));
  // Append newly created HOUR rows in boundary/target order, after every last sampled row.
  const newCloses = [];
  for (const before of closeHeights) for (const [id] of PRICED_ASSETS) {
    const row = closeOnly.get(`${before}/${id}`);
    if (row) newCloses.push(row);
  }
  yield newCloses;
}

export function sideDocuments(side: Side, options: SideOptions = {}): IndexerDocument[] {
  const byId = new Map<string, IndexerDocument>();
  for (const group of sideDocumentGroups(side, options)) {
    for (const row of group) byId.set(`${row.collection}/${row.id}`, row);
  }
  return [...byId.values()];
}

/** What both writers hold alike at P: every per-block row, the core and its marker, the cursor and the bookkeeping. */
export function commonDocuments(inheritedFrom = OLDEST, includeSuffixBlocks = true): IndexerDocument[] {
  const rows: IndexerDocument[] = [];
  for (let height = inheritedFrom; height < FIRST - 1; height += 1) rows.push(blockRow(height));
  for (let height = FIRST - 1; height <= P; height += 1) {
    if (includeSuffixBlocks) rows.push(blockRow(height));
    rows.push(...historyRows(height));
  }
  const core = coreRows();
  rows.push(...core,
    chainStateDocument(P),
    doc('updatesStreams', 'chainIdentity', SORA_LEGACY_IDENTITY_ANCHOR.block, SORA_LEGACY_IDENTITY_ANCHOR.timestamp, {
      block: SORA_LEGACY_IDENTITY_ANCHOR.block, data: JSON.stringify({ schemaVersion: 1, genesisHash: SORA_MAINNET_GENESIS_HASH,
        verificationBlock: SORA_LEGACY_IDENTITY_ANCHOR.block, verificationBlockHash: SORA_LEGACY_IDENTITY_ANCHOR.hash,
        verificationBlockTimestamp: SORA_LEGACY_IDENTITY_ANCHOR.timestamp, migration: 'fresh-database' }) }),
    repair,
    { collection: 'updatesStreams', id: STATS_ADMISSION_ID, blockHeight: prefix.block, timestamp: null,
      data: { id: STATS_ADMISSION_ID, admission, admissionDigest: ADMISSION_DIGEST } },
    doc('updatesStreams', STATS_CURSOR_ID, P, null, { admissionDigest: ADMISSION_DIGEST, block: P, hash: hashFor(P), parentHash: hashFor(P - 1),
      blockTimestamp: timeFor(P), entitlementsReady: false,
      accountCreationCoverage: { version: 1, admissionDigest: ADMISSION_DIGEST, prefixSha256: CREATION_SHA256, startBlock: CREATION.startBlock,
        startParentHash: CREATION.startParentHash, startParentTimestamp: CREATION.startParentTimestamp, throughBlock: P,
        throughHash: hashFor(P), throughTimestamp: timeFor(P) },
      publicBurnActivity: BURN, publicBurnActivitySha256: statsEvidenceDigest({ schema: 'public-burn-activity-v1', hash: hashFor(P),
        admission: ADMISSION_DIGEST, prefix: null, activity: BURN }),
      tonswapCampaignSha256: CAMPAIGN_SHA256 }),
    markerFor(core),
    { ...createPersistedWorkerStatusDocument({ lifecycle: 'running', startupComplete: true, latestFinalizedBlock: P, latestIndexedBlock: P,
      lag: 0, lastSuccessfulIndexTimestamp: 1_800_000_000, lastError: null, lastErrorTimestamp: null }, 1_800_000_000) },
    doc('xorBurns', 'burn-1', at(20), timeFor(at(20)), { amount: '4', claimOwner: ACCOUNT, blockHeight: at(20), timestamp: timeFor(at(20)) }),
    doc('accountMeta', ACCOUNT, at(10), timeFor(at(10)), { createdAtTimestamp: timeFor(at(10)), createdAtBlock: at(10) }),
    doc('accounts', ACCOUNT, P, timeFor(P), { latest_history_element_id: historyRows(P)[0]!.id, latestHistoryElementId: historyRows(P)[0]!.id }),
    // The hourly catalogue was last rewritten before the windows (its targets close every later hour).
    doc('updatesStreams', 'hourlyHistoryTargets-v1', at(0), timeFor(at(0)), { targets: HOURLY_HISTORY_ASSETS.map((target) => ({ id: target.id, symbol: target.symbol }))
      .sort((left, right) => (left.id < right.id ? -1 : 1)) }),
    ...closeHeights.flatMap(unpricedCloses),
  );
  return rows;
}
export const baseDocuments = (side: Side = 'reference') => [...commonDocuments(), ...sideDocuments(side)];

export async function writeDatabase(directory: string, documents: IndexerDocument[]): Promise<void> {
  createDatabase(directory);
  await addDocuments(directory, documents);
}
export async function addDocuments(directory: string, documents: IndexerDocument[], batch = 500): Promise<void> {
  await withRepository(directory, async (repository) => {
    for (let offset = 0; offset < documents.length; offset += batch) await repository.upsertMany(documents.slice(offset, offset + batch));
  });
}
/**
 * The base pair, copies of one database (one MANIFEST id): the common rows, then each writer's own rows: a private writer
 * that drained the session and a reference that drained serially, as of P.
 */
export async function buildBase(directory: string, afterCommon?: (common: string) => Promise<void> | void,
  { keepCommon = true }: { keepCommon?: boolean } = {}): Promise<void> {
  mkdirSync(directory, { recursive: true });
  await writeDatabase(join(directory, 'common'), commonDocuments());
  if (afterCommon) await afterCommon(join(directory, 'common'));
  cloneDatabase(join(directory, 'common'), join(directory, 'private'));
  // A large base is moved rather than copied into the second side (one copy fewer on disk).
  if (keepCommon) cloneDatabase(join(directory, 'common'), join(directory, 'reference'));
  else renameSync(join(directory, 'common'), join(directory, 'reference'));
  for (const side of ['private', 'reference'] as const) await addDocuments(join(directory, side), sideDocuments(side));
}

/** One pair cloned from the base; a side given options is rebuilt from the common rows with its own samples and catch-ups. */
export async function seededPair(base: string, label: string, sides: { private?: SideOptions; reference?: SideOptions } = {}) {
  const directory = scratch(label);
  const privateDirectory = join(directory, 'private'), referenceDirectory = join(directory, 'reference');
  for (const [side, target] of [['private', privateDirectory], ['reference', referenceDirectory]] as const) {
    if (!sides[side]) { cloneDatabase(join(base, side), target); continue; }
    cloneDatabase(join(base, 'common'), target);
    await addDocuments(target, sideDocuments(side, sides[side]));
  }
  return { directory, privateDirectory, referenceDirectory, out: join(directory, 'receipt.json'),
    cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

export type Receipt = Record<string, any>;
export function runTool(args: { privateDirectory: string; referenceDirectory: string; out: string; session?: { start: number; end: number };
  startup?: { start: number; end: number }; rollback?: { start: number; end: number }; addon?: string; release?: string; extra?: string[];
  wrapper?: string[]; evidence?: Evidence | null; env?: Record<string, string> }) {
  const session = args.session ?? SESSION;
  const evidence = args.evidence === undefined ? defaultEvidence : args.evidence;
  const argv = [TEST_TOOL, '--release', args.release ?? RELEASE, '--addon', args.addon ?? ADDON, '--private', args.privateDirectory,
    '--reference', args.referenceDirectory, '--session-start', String(session.start), '--session-end', String(session.end),
    ...(args.startup ? ['--startup-start', String(args.startup.start), '--startup-end', String(args.startup.end)] : []),
    ...(args.rollback ? ['--rollback-start', String(args.rollback.start), '--rollback-end', String(args.rollback.end)] : []),
    ...Object.entries(evidence?.env ?? {}).flatMap(([name, value]) => ['--evidence-env', `${name}=${value}`]),
    '--out', args.out, ...(args.extra ?? [])];
  const [command, ...prefixArgs] = args.wrapper ? [...args.wrapper, process.execPath] : [process.execPath];
  const env: Record<string, string | undefined> = { ...process.env, ...(args.env ?? {}) };
  if (evidence?.rootInodes.length) {
    env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ''} --import=${pathToFileURL(ROOT_SHIM).href}`.trim();
    env.OFFLINE_COMPARE_TEST_ROOT_INODES = evidence.rootInodes.join(',');
  }
  const result = spawnSync(command!, [...prefixArgs, ...argv], { encoding: 'utf8', maxBuffer: 64 << 20, env });
  const receipt: Receipt | null = existsSync(args.out) ? JSON.parse(readFileSync(args.out, 'utf8')) : null;
  return { status: result.status, stderr: result.stderr, receipt };
}

/** The fake addon's WAL file of a directory, to cut a copy's tail inside a frame. */
export function walFile(directory: string): string {
  const name = readdirSync(directory).find((entry) => /-wal-/.test(entry));
  if (!name) throw new Error('no WAL');
  return join(directory, name);
}
export function cutWalTail(directory: string, bytes: number): void {
  const file = walFile(directory);
  truncateSync(file, statSync(file).size - bytes);
}
