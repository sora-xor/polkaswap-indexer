// The explicit, narrow allowlist and the writer facts it rests on. DEFAULT: every key of both databases must be
// identical (equal bytes, or equal documents with another encoding). A difference is allowlisted only when one of the
// rules below explains it from the writer's own behaviour, and sample differences only at the heights and buckets a
// catch-up window can produce. Everything else is unexplained.
//
// Every fact is taken from the writer source of dd90c45 (line numbers below; the compiled bytes are pinned in
// lib/release.mjs and test/units.spec.ts pins the source lines). See README.md for the argument.
import { canonical, fieldKey, valueAt } from './canonical.mjs';

/** chain.ts:706 SNAPSHOT_WINDOW_SECONDS; BLOCK buckets are block heights (snapshotBucket, :2355). */
export const SNAPSHOT_WINDOW_SECONDS = Object.freeze({ DEFAULT: 5 * 60, HOUR: 3_600, DAY: 86_400, MONTH: 30 * 86_400 });
/** CHAIN_SNAPSHOT_INTERVAL_BLOCKS default (config.ts); serial refreshes sample when height % 25 === 0 (chain.ts:6272). */
export const SNAPSHOT_INTERVAL_BLOCKS = 25;
const DAY_SECONDS = 86_400;
const WEEK_SECONDS = 7 * DAY_SECONDS;

/**
 * Compact indexes whose prefixes the repository counts (`['m','indexCount',C,code,...equality]`): the
 * COMPACT_INDEX_MANIFEST entries with equality fields (rocksdb.ts:159, compactDocumentIndexCountKeys :568), with
 * their number of equality values. Only these count keys may exist.
 */
export const COUNTED_INDEXES = Object.freeze({
  accountLiquiditySnapshots: { 'a-t': 1, 'y-t': 1 },
  accountPositions: { 'a-t': 1 },
  accountTransactions: { 'a-t': 1 },
  assetSnapshots: { 'y-t': 1, 'a-t': 2, 'a-b': 1 },
  historyElements: { 'ab-b': 1, 'bo-b': 1, 'bi-b': 1, 'as-b': 1, 'ad-b': 1, 'aw-b': 1, 'xb-b': 1, 'a-t': 1 },
  marketSnapshots: { 'y-t': 1, 'mt-t': 2, 'mt-b': 2 },
  networkSnapshots: { 'y-t': 1, 'y-b': 1 },
  orderBookOrders: { 'a-t': 1, 'o-t': 1 },
  orderBookSnapshots: { 'y-t': 1, 'o-t': 2 },
  poolSnapshots: { 'y-t': 1, 'p-t': 2 },
  vaultEvents: { 'v-t': 1 },
  vaults: { 'o-u': 1 },
});

/** The count key of one compact index key, or null when its index is not counted. */
export function countKeyParts(indexParts) {
  const arity = COUNTED_INDEXES[indexParts[1]]?.[indexParts[2]];
  if (arity === undefined || indexParts.length !== 5 + arity) return null;
  return ['m', 'indexCount', indexParts[1], indexParts[2], ...indexParts.slice(3, 3 + arity)];
}

/**
 * What the Stats writer can write (stats-recovery.ts:202-:207). Rows outside this scope are retained evidence that
 * no writer of this release touches, so they must be byte-identical, not merely equal after decoding.
 */
export const WRITE_COLLECTIONS = Object.freeze(new Set(['accounts', 'accountPositions', 'accountTrades', 'accountTransactions',
  'accountLiquiditySnapshots', 'assets', 'assetSnapshots', 'historyCalls', 'historyElements', 'markets', 'marketSnapshots',
  'networkSnapshots', 'orderBooks', 'orderBookOrders', 'orderBookSnapshots', 'poolXYKs', 'poolSnapshots', 'stakingStakers',
  'stakingValidators', 'vaults', 'vaultEvents']));
export const WRITE_STREAMS = Object.freeze(new Set(['workerStatus-v1', 'chainState', 'canonicalStatsHistoryCursor-v1',
  'canonicalStatsHistoryReconciliation-v1', 'hourlyHistoryTargets-v1', 'price', 'apy', 'assetRegistration', 'stakingValidators']));

// --- The writer's decimal arithmetic (chain.ts:1007-:1017, :1038-:1046, :1063, :2450-:2456), reproduced exactly. ---
const SCALE = 10n ** 18n;
export function decimalToString(value, decimals = 18, precision = 18) {
  const negative = value < 0n;
  const normalized = negative ? -value : value;
  const divisor = 10n ** BigInt(decimals);
  const integer = normalized / divisor;
  const fraction = normalized % divisor;
  const fractionText = fraction.toString().padStart(decimals, '0').slice(0, precision).replace(/0+$/, '');
  return `${negative ? '-' : ''}${integer.toString()}${fractionText ? `.${fractionText}` : ''}`;
}
export const scaledToString = (value, precision = 10) => decimalToString(value, 18, precision);
export function decimalStringToScaled(value) {
  const text = String(value ?? '0');
  const negative = text.startsWith('-');
  const normalized = negative ? text.slice(1) : text;
  const [integer = '0', fraction = ''] = normalized.split('.');
  const scaled = BigInt(integer || '0') * SCALE + BigInt(fraction.padEnd(18, '0').slice(0, 18) || '0');
  return negative ? -scaled : scaled;
}
const scaledDiv = (left, right) => (right === 0n ? 0n : (left * SCALE) / right);
export function percentChange(openPrice, closePrice) {
  const open = decimalStringToScaled(openPrice);
  if (open === 0n) return '0';
  const close = decimalStringToScaled(closePrice);
  return scaledToString(scaledDiv(close - open, open) * 100n, 18);
}
/** scaledToString(price, 8) from a stored exact price string (chain.ts:11145). */
export const truncate8 = (text) => scaledToString(decimalStringToScaled(text), 8);

const scaledMul = (left, right) => (left * right) / SCALE;

/** A missing historical target sample proves absence from registration only if the remaining
 * asset BLOCKs exhaust a count from this state. The successor's transaction values its parent
 * (chain.ts:5941, :6174). A full bucket counts the registry at its own refresh (:9541). */
export function completeAssetSampleInventory(height, timestamp, sampled, getNetwork) {
  if (!Number.isSafeInteger(sampled) || sampled < 0) return false;
  const next = getNetwork(`block-${height + 1}`);
  if (next?.blockHeight === height + 1 && next.data?.type === 'BLOCK' && next.data.listedAssets === sampled) return true;
  return ['DEFAULT', 'HOUR', 'DAY', 'MONTH'].some((type) => {
    const width = SNAPSHOT_WINDOW_SECONDS[type];
    const full = getNetwork(`network-all-${type}-${Math.floor(timestamp / width) * width}`);
    return full?.blockHeight === height && full.data?.type === type && full.data.listedAssets === sampled;
  });
}
/** exactPoolLiquidity (chain.ts:1026): the whole reserve inventory at its marks, or null where a held leg has none. */
export function exactPoolLiquidity(baseReserve, targetReserve, basePrice, targetPrice, baseDecimals, targetDecimals) {
  if ((baseReserve !== 0n && (basePrice === undefined || baseDecimals === undefined)) ||
      (targetReserve !== 0n && (targetPrice === undefined || targetDecimals === undefined))) return null;
  const precision = Math.max(baseDecimals ?? 0, targetDecimals ?? 0);
  const base = baseReserve * (basePrice ?? 0n) * 10n ** BigInt(precision - (baseDecimals ?? 0));
  const target = targetReserve * (targetPrice ?? 0n) * 10n ** BigInt(precision - (targetDecimals ?? 0));
  return decimalToString(base + target, 18 + precision, 18 + precision);
}
/**
 * What one complete refresh publishes from the assets it read (id and decimals) and its pools' reserves: the price map
 * of the release's own deriveAssetPrices (hourly-history.ts:222, the writer's derivePrices :9860), each asset's exact
 * and displayed price (createAssetDocuments :11142), each pool's liquidity and target price (:9493-:9516) and the pool
 * stocks of its network rows (summarizeExactPoolLiquidity :2545). `assets` maps an id to { id, decimals }; `pools` hold
 * bigint reserves.
 */
export function corePublication(deriveAssetPrices, assets, pools) {
  const prices = deriveAssetPrices(assets, pools);
  const exactPrice = (id) => (prices.has(id) ? scaledToString(prices.get(id), 18) : null);
  const published = { assets: new Map(), pools: new Map() };
  for (const id of assets.keys()) {
    const exact = exactPrice(id);
    published.assets.set(id, { priceUSD: exact ?? scaledToString(prices.get(id) ?? 0n, 8), priceUSDExact: exact });
  }
  const natural = (reserve, id) => scaledDiv(reserve, 10n ** BigInt(assets.get(id)?.decimals ?? 18));
  let total = 0n, active = 0;
  for (const pool of pools) {
    const liquidity = scaledMul(natural(pool.baseAssetReserves, pool.baseAssetId), prices.get(pool.baseAssetId) ?? 0n) +
      scaledMul(natural(pool.targetAssetReserves, pool.targetAssetId), prices.get(pool.targetAssetId) ?? 0n);
    total += liquidity;
    if (liquidity > 0n) active += 1;
    const exact = exactPrice(pool.targetAssetId);
    published.pools.set(`${pool.baseAssetId}-${pool.targetAssetId}`, { liquidityUSD: scaledToString(liquidity, 8),
      liquidityUSDExact: exactPoolLiquidity(pool.baseAssetReserves, pool.targetAssetReserves, prices.get(pool.baseAssetId),
        prices.get(pool.targetAssetId), assets.get(pool.baseAssetId)?.decimals, assets.get(pool.targetAssetId)?.decimals),
      priceUSD: exact ?? scaledToString(prices.get(pool.targetAssetId) ?? 0n, 8), priceUSDExact: exact });
  }
  return { ...published, poolLiquidityUSD: scaledToString(total, 8), activePools: active };
}
/** A pool's token price: its displayed liquidity over its token supply, '0' without supply (createPoolDocuments :11234). */
export const poolTokenPrice = (liquidityUSD, supply) => (supply === 0n ? '0' : scaledToString(scaledDiv(decimalStringToScaled(liquidityUSD), supply), 8));

export const FAMILY_DESCRIPTIONS = Object.freeze({
  chartSample: 'assetSnapshots/poolSnapshots/orderBookSnapshots `<prefix>-<id>-<TYPE>-<bucket>`: a catch-up [S, C] takes no ' +
    'serial sample (height % 25) inside [S, C-1] and samples at its closing refresh C (chain.ts:5046, :5077, :5448, :3767, :6272). ' +
    'BLOCK rows may be reference-only at a serial height a window skipped or private-only at a closing block; equal heights ' +
    'must be identical. A bucket row meeting a window must be each side\'s own last sample, with the writer\'s fields, its state ' +
    'fields equal to that sample\'s BLOCK row, an open that is its own first sample\'s close where the opens differ, and a ' +
    'high/low its own one-sided samples explain (mergePriceOhlc :2440); at one last height only open/high/low may differ.',
  assetHourlyCloseFields: 'protected: the block-transaction fields of a closed asset HOUR row (envelope blockHeight/timestamp, ' +
    'data.id, assetId, type, timestamp, denominator, priceUSD.close, closeEvidence; hourly-history.ts:314) must be identical, ' +
    'the row may not be one-sided, and it carries sampled fields exactly when that side sampled the hour.',
  networkAggregate: 'networkSnapshots `network-all-<TYPE>-<bucket>`: each side\'s row is its own last write of the bucket by write ' +
    'time (the reference: its last serial sample; the private writer: serial samples outside skipped heights, the flow-only ' +
    'flush of a bucket a catch-up completed (sealed calendar), a closing refresh), for every admissible restart history; ' +
    'the writer\'s fields; rolling totals and calendars recomputed from the BLOCK rows; at one height only calendar sealing and ' +
    'the stock fields a flush lacks may differ (createNetworkSnapshotDocuments :12090, advanceNetworkBackfillWindow :12288, ' +
    'createCompletedNetworkCalendarDocuments :12193). A restart may seal an HOUR/DAY calendar within its 30-day input.',
  dailyOpen: 'assets.priceChangeDay / priceChangeWeek and orderBooks.priceChangeDay (:10868-:10890, :11148, :11149, :11960): ' +
    'each side\'s stored value must be exactly what its own refresh at P computed from the DAY rows it read (the bucket of P ' +
    'existed before only if that side sampled earlier that day) against the close of the BLOCK sample at P, and the source ' +
    'must meet a window or P must be a closing block.',
  reconciliationGeneration: 'updatesStreams/canonicalStatsHistoryReconciliation-v1: data.generation (randomUUID per commit, ' +
    'stats-recovery.ts:311) when both markers are valid published receipts; data.normalizedRowsSha256 only when it equals, in ' +
    'each database, the digest of its own stored core rows (:318).',
  workerStatus: 'updatesStreams/workerStatus-v1: the process lifecycle and wall-clock heartbeat (worker/status.ts:61, ' +
    'chain.ts:2859), when both documents parse as the writer\'s persisted status.',
  chainStateCommitTime: 'updatesStreams/chainState: the envelope timestamp (Date.now() at commit, chain.ts:3895) when both are ' +
    'positive integers; block, hash and data must be identical.',
});

export const intersectsTime = (bucketStart, width, from, to) => bucketStart <= to && bucketStart + width > from;
export const dayStart = (timestamp) => Math.floor(timestamp / DAY_SECONDS) * DAY_SECONDS;

const CHART_PREFIX = Object.freeze({ assetSnapshots: 'asset', poolSnapshots: 'pool', orderBookSnapshots: 'orderBook' });
const CHART_ENTITY_FIELD = Object.freeze({ assetSnapshots: 'assetId', poolSnapshots: 'poolId', orderBookSnapshots: 'orderBookId' });
const CHART_PRICE_FIELD = Object.freeze({ assetSnapshots: 'priceUSD', poolSnapshots: 'priceUSD', orderBookSnapshots: 'price' });
const CHART_ID = /^(asset|pool|orderBook)-(.+)-(DEFAULT|HOUR|DAY|MONTH|BLOCK)-(\d+)$/;
const NETWORK_AGGREGATE_ID = /^network-all-(DEFAULT|HOUR|DAY|MONTH)-(\d+)$/;
const FLOW_FIELDS = ['transactions', 'fees', 'volumeUSD', 'swaps', 'bridgeIncomingTransactions', 'bridgeOutgoingTransactions'];
const STOCK_FIELDS = ['liquidityUSD', 'poolLiquidityUSD', 'orderBookLiquidityUSD', 'activePools', 'activeOrderBooks', 'listedAssets'];

export function parseChartId(collection, id) {
  const prefix = CHART_PREFIX[collection];
  if (!prefix) return null;
  const match = CHART_ID.exec(id);
  if (!match || match[1] !== prefix) return null;
  const bucket = Number(match[4]);
  if (!Number.isSafeInteger(bucket)) return null;
  const type = match[3];
  if (type !== 'BLOCK' && bucket % SNAPSHOT_WINDOW_SECONDS[type] !== 0) return null;
  if (`${prefix}-${match[2]}-${type}-${bucket}` !== id) return null; // the writer's own spelling only
  return { prefix, entity: match[2], type, bucket };
}

export function parseNetworkAggregateId(id) {
  const match = NETWORK_AGGREGATE_ID.exec(id);
  if (!match) return null;
  const bucket = Number(match[2]);
  if (!Number.isSafeInteger(bucket) || bucket % SNAPSHOT_WINDOW_SECONDS[match[1]] !== 0 || `network-all-${match[1]}-${bucket}` !== id) return null;
  return { type: match[1], bucket };
}

/**
 * Which heights each writer can have sampled. A window is the session (exact: [s, e], closing block e) or a
 * restart's startup backfill named by a containing interval [A, B] whose closing (maintenance) block is inferred from
 * the private-only chart BLOCK rows inside it, when the writer left any (chart BLOCK rows are kept at every sample).
 */
export class SampleModel {
  constructor(windows, interval = SNAPSHOT_INTERVAL_BLOCKS) {
    this.windows = windows;
    this.interval = interval;
  }
  serial(height) { return height % this.interval === 0; }
  /** The window whose skipped serial samples include this height. */
  backfill(height) {
    return this.windows.find((window) => height >= window.firstBlock &&
      height <= (window.closingBlock === null ? window.lastBlock : window.closingBlock - 1)) ?? null;
  }
  /** The window whose closing refresh sampled at this height (an exact window's last block, or the inferred one). */
  closing(height) { return this.windows.find((window) => window.closingBlock === height) ?? null; }
  referenceSample(height) { return Number.isSafeInteger(height) && this.serial(height); }
  privateSample(height) {
    return Number.isSafeInteger(height) && ((this.serial(height) && !this.backfill(height)) || Boolean(this.closing(height)));
  }
  /** Heights at which a catch-up writes network aggregate rows: the pending row of first - 1 through its target. */
  flush(height) {
    return this.windows.find((window) => height >= window.firstBlock - 1 && height <= window.lastBlock) ?? null;
  }
  privateNetworkWrite(height) { return Number.isSafeInteger(height) && ((this.serial(height) && !this.backfill(height)) || Boolean(this.flush(height))); }
  /** Whether this side's refresh at height P wrote samples (so a row it holds may have been created at P). */
  sampledAt(side, height) { return side === 'reference' ? this.serial(height) : this.privateSample(height); }
  windowsMeetingTime(bucket, width) {
    return this.windows.filter((window) => intersectsTime(bucket, width, window.firstTimestamp, window.lastTimestamp));
  }
  /** Network buckets: from the bucket before the one holding block first - 1 (pending flush and sealing) to last. */
  windowsMeetingNetwork(bucket, width) {
    return this.windows.filter((window) => intersectsTime(bucket, width, window.precedingTimestamp - width, window.lastTimestamp));
  }
}

const label = (windows) => (windows.length ? windows.map((window) => window.name).join('+') : null);
const unexplained = (reason, extra = {}) => ({ verdict: 'unexplained', reason, ...extra });
const allow = (rule, family, windows, extra = {}) => ({ verdict: 'allowlisted', rule, family, window: label(windows), ...extra });

const HOUR_CLOSE_FIELDS = ['data.id', 'data.assetId', 'data.type', 'data.timestamp', 'data.denominator', 'data.closeEvidence'];
/** The block-transaction fields of a closed asset HOUR row (buildAssetHourlyCloseDocumentsAtBoundary). */
export function hourlyCloseProjection(document) {
  if (!document) return null;
  const projection = { blockHeight: document.blockHeight ?? null, timestamp: document.timestamp ?? null };
  for (const path of HOUR_CLOSE_FIELDS) projection[path] = valueAt(document, path);
  const price = valueAt(document, 'data.priceUSD');
  projection['data.priceUSD.close'] = price && typeof price === 'object' && Object.hasOwn(price, 'close') ? price.close : undefined;
  return projection;
}
export const hasCloseEvidence = (document) => {
  const evidence = document?.data?.closeEvidence;
  return Boolean(evidence && typeof evidence === 'object' && evidence.kind === 'finalized-hour-close');
};

/**
 * Which targets each hour boundary's block transaction closed (prepareAssetHourlyCloseDocuments, chain.ts:6334). The
 * catalogue only grows: a boundary closes the stored targets, the base targets and those its pinned state selects
 * (selectHourlyHistoryTargets, hourly-history.ts:125), and rewrites the catalogue in that same transaction exactly when
 * its targets changed, stamped at the boundary block and its timestamp, in id order (:6382). So a catalogue stamped
 * after the windows began was written by a boundary, which closed every target it holds, as every later boundary did;
 * before that, a catalogued target is closed from the first boundary that closed it (its earliest retained close, or a
 * close either database holds) on.
 *
 * `boundaries` are ascending `{ height, previous, at }` (the block that completed an hour, the time of the block before
 * it and its own); `firstClose(id)` is the bucket of a target's earliest retained close; `closed(id, index)` whether a
 * database holds its close of that boundary. Call atBoundary once per boundary in ascending order. Its
 * required map is shared across calls; its grown set contains the IDs newly selected at this boundary.
 */
export function hourlyTargetSchedule({ boundaries, catalogue, base, firstClose, closed, windowsFrom, cooperate }) {
  const problems = [];
  const catalogued = catalogue?.targets ?? [];
  const stamped = Number.isSafeInteger(catalogue?.blockHeight) ? catalogue.blockHeight : null;
  if (stamped !== null && stamped > windowsFrom) {
    let low = 0, high = boundaries.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (boundaries[middle].height < stamped) low = middle + 1;
      else high = middle;
    }
    const boundary = boundaries[low];
    if (boundary?.height !== stamped) problems.push(`was written at block ${stamped}, which completed no hour: the writer rewrites it only in the transaction of a boundary, which closes every target it holds`);
    else if (catalogue.timestamp !== boundary.at) problems.push(`was written at the boundary block ${stamped}, but not at that block's timestamp`);
    if (catalogued.some((target, index) => index > 0 && !(catalogued[index - 1].id < target.id))) problems.push('was written after the windows began, but not in the id order the writer stores');
  }
  const required = new Map(base.map((target) => [target.id, target]));
  async function atBoundary(index) {
    const boundary = boundaries[index];
    const grown = new Set();
    for (const target of catalogued) {
      await cooperate?.();
      const known = required.has(target.id);
      const first = known ? undefined : firstClose(target.id);
      if ((stamped !== null && boundary.height >= stamped) ||
          (!known && ((first !== undefined && first <= boundary.previous) || closed(target.id, index)))) {
        required.set(target.id, target);
        if (index && !known) grown.add(target.id);
      }
    }
    if (index && boundary.height === stamped && !grown.size) {
      problems.push(`was restamped at block ${stamped}, but the preceding boundary already held every target in writer order`);
    }
    return { required, grown };
  }
  return { atBoundary, problems };
}

const HOURLY_ASSET_ID = /^0x[0-9a-f]{64}$/;
const reserveU128 = (text) => typeof text === 'string' && /^(?:0|[1-9][0-9]{0,38})$/.test(text) && BigInt(text) < (1n << 128n);
const evidencePool = (pool) => (pool && typeof pool.baseAssetId === 'string' && HOURLY_ASSET_ID.test(pool.baseAssetId) &&
  typeof pool.targetAssetId === 'string' && HOURLY_ASSET_ID.test(pool.targetAssetId) && pool.baseAssetId !== pool.targetAssetId &&
  reserveU128(pool.baseAssetReserves) && reserveU128(pool.targetAssetReserves)
  ? { baseAssetId: pool.baseAssetId, targetAssetId: pool.targetAssetId, baseAssetReserves: BigInt(pool.baseAssetReserves), targetAssetReserves: BigInt(pool.targetAssetReserves) } : null);

/** Reconcile the observations one read of pinned storage gave every close (chain.ts:6368). A listed pool preserves
 * its storage orientation; xorPool always puts XOR first. An unpriced target lists every incident pool up to 16.
 * Every priced route through an intermediate asset uses that asset's one winning route as its prefix. */
export function hourlyBoundaryEvidence(xor, entries, pinnedDecimals = new Map()) {
  const decimals = new Map(pinnedDecimals), observed = new Map(), direct = new Map(), incident = new Map(), routes = new Map();
  const unavailable = new Set(), pricedAssets = new Set(), complete = new Set(), withLiquidity = new Set();
  let uncertain;
  const problem = (target, reason) => ({ target, reason });
  const keyOf = (pool) => `${pool.baseAssetId}:${pool.targetAssetId}`;
  const observe = (pool, directRecord) => {
    const key = keyOf(pool), forward = pool.baseAssetId === xor;
    if (forward || pool.targetAssetId === xor) {
      const asset = forward ? pool.targetAssetId : pool.baseAssetId;
      const reserves = forward ? `${pool.baseAssetReserves}/${pool.targetAssetReserves}` : `${pool.targetAssetReserves}/${pool.baseAssetReserves}`;
      const previous = direct.get(asset);
      if (previous && (previous.reserves !== reserves || (!directRecord && previous.orientation && previous.orientation !== key))) return false;
      direct.set(asset, { reserves, pool, orientation: directRecord ? previous?.orientation : key });
    }
    if (!directRecord) {
      const prior = observed.get(key);
      if (prior && (prior.baseAssetReserves !== pool.baseAssetReserves || prior.targetAssetReserves !== pool.targetAssetReserves)) return false;
      observed.set(key, pool);
    }
    // Direct records omit the storage orientation. Both observations still represent exactly one direct XOR pool.
    const membership = forward || pool.targetAssetId === xor ? `xor:${forward ? pool.targetAssetId : pool.baseAssetId}` : key;
    for (const id of [pool.baseAssetId, pool.targetAssetId]) {
      if (!incident.has(id)) incident.set(id, new Set());
      incident.get(id).add(membership);
      if (pool.baseAssetReserves > 0n && pool.targetAssetReserves > 0n) withLiquidity.add(id);
    }
    return true;
  };
  for (const [target, evidence] of entries) {
    if (!evidence) continue;
    if (pinnedDecimals.has(target) && pinnedDecimals.get(target) !== evidence.decimals) {
      return problem(target, 'holds metadata that contradicts the independently pinned boundary precision');
    }
    if (evidence.availability !== 'priced') unavailable.add(target);
    if (Number.isSafeInteger(evidence.decimals)) decimals.set(target, evidence.decimals);
    if (!Array.isArray(evidence.pools) || evidence.pools.length > 16) return problem(target, 'holds a close whose pool observations are malformed');
    const seen = new Set();
    for (const entry of evidence.pools) {
      const pool = evidencePool(entry);
      if (!pool) return problem(target, 'holds a pool observation without distinct canonical asset IDs and canonical u128 reserves');
      const key = keyOf(pool);
      if (seen.has(key)) return problem(target, 'lists the same pinned pool twice');
      seen.add(key);
      if (!observe(pool, false)) return problem(target, `holds conflicting boundary observations of pool ${key}`);
    }
    if (evidence.xorPool != null) {
      const pool = evidencePool(evidence.xorPool);
      if (!pool || pool.baseAssetId !== xor || pool.targetAssetId !== target) {
        return problem(target, "holds a close whose xorPool is not what the release's boundary writer builds from its own evidence (canonical IDs and u128 reserves)");
      }
      if (!observe(pool, true)) return problem(target, `holds conflicting boundary observations of direct XOR pool ${keyOf(pool)}`);
    }
    if (evidence.availability === 'priced') {
      let id = target;
      for (let i = evidence.pools.length; i >= 0; i--) {
        const prefix = evidence.pools.slice(0, i).map(keyOf).join('/');
        if (routes.has(id) && routes.get(id) !== prefix) return problem(target, `holds conflicting boundary price routes for ${id}`);
        routes.set(id, prefix);
        pricedAssets.add(id);
        if (!i) break;
        const leg = evidence.pools[i - 1];
        if (leg.baseAssetId !== id && leg.targetAssetId !== id) return problem(target, 'holds a disconnected boundary price route');
        id = leg.baseAssetId === id ? leg.targetAssetId : leg.baseAssetId;
      }
    }
  }
  for (const [target, evidence] of entries) {
    if (!evidence) continue;
    if (unavailable.has(target) && pricedAssets.has(target)) return problem(target, 'is unavailable but another boundary route prices it');
    if (target !== xor && evidence.xorPool === null && direct.has(target)) return problem(target, 'denies a direct XOR pool another boundary close observed');
    if (evidence.availability !== 'priced') {
      const known = incident.get(target)?.size ?? 0;
      if (known > evidence.poolObservationCount) return problem(target, 'counts fewer incident pools than this boundary observed');
      if (known === evidence.poolObservationCount) complete.add(target);
      const status = withLiquidity.has(target) ? 'liquidity-gate-or-route-unavailable' : complete.has(target) ? 'no-observed-pool' : null;
      if (status && evidence.marketStatus !== status) {
        return problem(target, `holds a close whose marketStatus is not what the release's boundary writer builds: the observed incident pools give ${status}`);
      }
      if (!status) uncertain ??= { assetId: target, input: 'unobserved reserves in the truncated incident pool list' };
    }
  }
  for (const { orientation, pool } of direct.values()) {
    if (!orientation) observed.set(keyOf(pool), pool);
  }
  return { decimals, observed, routes, unavailable, complete, direct, uncertain, missing: [...pricedAssets].find((id) => !decimals.has(id)) };
}

/** Compare the reported winning routes with all competitors the other closes expose (deriveAssetPrices,
 * hourly-history.ts:222). An unlisted deep pool can demote the single direct XOR leg's tier. Bound its possible
 * depth with a u128 reserve; a visible rival must beat the claim under every possible tier to disprove it. */
export function boundaryRouteProblem(release, state) {
  const { decimals, observed, routes, unavailable, complete, direct } = state;
  const xor = release.HOURLY_HISTORY_ASSETS[0].id;
  const usable = (id) => Number.isSafeInteger(decimals.get(id)) && decimals.get(id) >= 0 && decimals.get(id) <= 255;
  const assets = new Map([...decimals].filter(([id]) => usable(id)).map(([id, precision]) => [id, { id, decimals: precision }]));
  const stable = release.deriveAssetPrices(assets, []);
  const quotes = new Map([...stable].map(([id, price]) => [id, { layer: 0, price, confidence: null }]));
  const natural = (amount, id) => scaledDiv(amount, 10n ** BigInt(decimals.get(id)));
  const legs = [], depths = new Map(), possibleDepths = new Map();
  for (const [key, pool] of observed) {
    for (const forward of [true, false]) {
      const id = forward ? pool.targetAssetId : pool.baseAssetId, anchor = forward ? pool.baseAssetId : pool.targetAssetId;
      if (!usable(id)) continue;
      const depth = natural(forward ? pool.targetAssetReserves : pool.baseAssetReserves, id);
      const reserve = forward ? pool.baseAssetReserves : pool.targetAssetReserves;
      if (!depth || !reserve) continue;
      if (depth > (possibleDepths.get(id) ?? 0n)) possibleDepths.set(id, depth);
      if (!usable(anchor)) continue;
      const deposit = natural(reserve, anchor);
      if (!deposit) continue;
      if (depth > (depths.get(id) ?? 0n)) depths.set(id, depth);
      legs.push({ id, anchor, key, depth, deposit });
    }
  }
  // Each intermediary uses the prefix of the winning path. Rebuild its quote and confidence before considering
  // edges out of it. A stable and the specially priced XOR are both anchors for the first general layer.
  const byIdKey = new Map(legs.map((leg) => [`${leg.id}/${leg.key}`, leg]));
  const fromAnchor = (quote, leg) => {
    const usd = scaledMul(leg.deposit, quote.price);
    return { layer: leg.id === xor ? 0 : quote.layer + 1, price: scaledDiv(usd, leg.depth),
      confidence: quote.confidence === null || usd < quote.confidence ? usd : quote.confidence };
  };
  const byLength = [...routes].map(([id, route]) => [id, route ? route.split('/') : []]).sort((a, b) => a[1].length - b[1].length);
  for (const [id, path] of byLength) {
    if (stable.has(id) || !path.length) continue;
    const leg = byIdKey.get(`${id}/${path.at(-1)}`);
    if (leg && quotes.has(leg.anchor)) quotes.set(id, fromAnchor(quotes.get(leg.anchor), leg));
  }
  const candidates = new Map();
  for (const leg of legs) {
    const quote = quotes.get(leg.anchor);
    if (!quote || stable.has(leg.id) || (leg.id === xor && !stable.has(leg.anchor))) continue;
    const candidate = fromAnchor(quote, leg);
    if (candidate.layer > 12 || candidate.price <= 0n || candidate.confidence < 100n * SCALE) continue;
    let firstKey = leg.key, lastKey = leg.key;
    // A direct record always puts XOR first; its unobserved storage orientation matters only in a lexical tie.
    const directAsset = leg.id === xor ? leg.anchor : leg.id;
    if ((leg.id === xor || leg.anchor === xor) && !direct.get(directAsset)?.orientation) {
      [firstKey, lastKey] = [leg.key, `${directAsset}:${xor}`].sort();
    }
    if (!candidates.has(leg.id)) candidates.set(leg.id, []);
    candidates.get(leg.id).push({ ...leg, ...candidate, firstKey, lastKey });
  }
  const outranks = (a, b) => a.layer !== b.layer ? a.layer < b.layer : a.tier !== b.tier ? a.tier > b.tier :
    a.depth !== b.depth ? a.depth > b.depth : a.confidence !== b.confidence ? a.confidence > b.confidence : a.tieKey < b.tieKey;
  let uncertain;
  for (const [id, options] of candidates) {
    if (!unavailable.has(id) && !routes.has(id)) continue;
    const claimed = routes.get(id)?.split('/').at(-1);
    if (claimed && !quotes.has(id)) continue; // The per-row release replay reports a malformed route.
    const maximum = complete.has(id) ? possibleDepths.get(id) : natural((1n << 128n) - 1n, id);
    const matches = (deepest, orientation) => {
      let best;
      for (const option of options) {
        const tier = option.anchor === xor && option.depth * 100n >= deepest ? 1 : 0;
        if (!tier && option.depth < SCALE / 2n) continue;
        const candidate = { ...option, tier, tieKey: option[orientation] };
        if (!best || outranks(candidate, best)) best = candidate;
      }
      return best?.key === claimed;
    };
    // Only rival pools can have an unknown orientation: the claimed winner's route retains its storage key.
    const known = depths.get(id);
    const results = [matches(known, 'firstKey'), matches(known, 'lastKey'), matches(maximum, 'firstKey'), matches(maximum, 'lastKey')];
    if (!results.some(Boolean)) {
      return { target: id, reason: 'holds a price route or an unavailable price contradicted by a competing pool at this boundary' };
    }
    if (!results.every(Boolean)) uncertain ??= { assetId: id, input: results[0] !== results[1] || results[2] !== results[3]
      ? 'storage orientation of a direct XOR pool in a lexical tie' : 'deepest reserve for the direct XOR dust threshold' };
  }
  return uncertain ? { uncertain } : null;
}
/**
 * A target the boundary selected (it was not a target at the boundary before): its pinned state held its metadata and a
 * direct XOR pool above one XOR with a positive reserve of the target, under its own symbol (selectHourlyHistoryTargets,
 * hourly-history.ts:155-:158), all of which its first close records.
 */
export function selectedTargetProblem(evidence) {
  const pool = evidence.xorPool === null || typeof evidence.xorPool !== 'object' ? null : evidencePool(evidence.xorPool);
  return evidence.availability !== 'metadata-unavailable' && evidence.symbol === evidence.requestedSymbol && pool !== null &&
    pool.baseAssetReserves > SCALE && pool.targetAssetReserves > 0n ? null
    : 'first closes a target the boundary could not have selected: without its metadata under its own symbol, or without a direct XOR pool above one XOR';
}
/**
 * One hourly close, rebuilt with the release's own boundary writer (buildAssetHourlyCloseDocumentsAtBoundary,
 * hourly-history.ts:314) and price discovery (deriveAssetPrices :222) from what the close itself records, and required to
 * be exactly that. The boundary reads the metadata of the target and of XOR (18 decimals, or it throws: :134), every
 * pool, and the prices and routes of that state (chain.ts:6368-:6381), so:
 *  - a priced close lists its winning route, whose pools reproduce its price exactly (the route's assets have the
 *    decimals that boundary attests, or its separately pinned historical metadata); a stable target is priced at 1 with an empty route;
 *  - an unpriced close lists the pools touching the target (the first 16), which give its market status, and which by
 *    themselves must not already price it (a stable anchor above the liquidity gate);
 *  - `xorPool` is the direct XOR pool of the target with both decimals, `null` without one and for XOR itself, and absent
 *    exactly without metadata (directXorPoolEvidence :166).
 * Returns the contradiction, or null.
 */
export function hourlyCloseReplayProblem(release, row, target, decimalsOf) {
  const evidence = row.data.closeEvidence;
  const xor = release.HOURLY_HISTORY_ASSETS[0];
  const listed = Array.isArray(evidence.pools) ? evidence.pools.map(evidencePool) : [null];
  if (listed.includes(null)) return 'holds a close whose pool observations the boundary writer never emits';
  const priced = evidence.availability === 'priced', truncated = evidence.poolObservationsTruncated === true;
  const assets = new Map([[xor.id, { id: xor.id, symbol: xor.symbol, decimals: 18 }]]);
  // Decimals are the metadata's 0..36 (validateMetadata :107): nothing else is ever raised to a power here.
  const usable = (decimals) => Number.isSafeInteger(decimals) && decimals >= 0 && decimals <= 36;
  if (evidence.availability !== 'metadata-unavailable') {
    if (!usable(evidence.decimals)) return 'holds a close whose decimals the boundary writer does not accept';
    assets.set(target.id, { id: target.id, symbol: evidence.symbol, decimals: evidence.decimals });
  }
  // An incidental route asset uses the historical storage precision (u8, chain.ts:7766).
  const pricing = new Map(assets);
  for (const pool of listed) {
    for (const id of [pool.baseAssetId, pool.targetAssetId]) {
      if (pricing.has(id)) continue;
      const decimals = decimalsOf(id);
      if (Number.isSafeInteger(decimals) && decimals >= 0 && decimals <= 255) pricing.set(id, { id, decimals });
      else if (priced) return `holds a close whose price route crosses ${id} without a usable boundary precision`;
    }
  }
  const direct = (pool) => (pool.baseAssetId === xor.id && pool.targetAssetId === target.id) || (pool.baseAssetId === target.id && pool.targetAssetId === xor.id);
  const priceRoutes = new Map();
  let prices = new Map(), built;
  try {
    if (priced && truncated) return 'holds a priced close whose route is truncated';
    if (assets.has(target.id)) prices = release.deriveAssetPrices(pricing, listed, priceRoutes);
    if (priced && (!prices.has(target.id) || canonical(priceRoutes.get(target.id)) !== canonical(listed))) {
      return 'holds a priced close whose recorded route is not the route the release\'s price discovery prices it by';
    }
    // The pools the boundary writer reads the direct XOR pool from (and, unpriced, the observations): the listed ones,
    // and the direct pool the close records where the list cannot hold it (a route elsewhere, or beyond the first 16).
    const pools = priced ? listed.filter(direct) : [...listed];
    const recorded = evidence.xorPool === null || typeof evidence.xorPool !== 'object' ? null : evidencePool(evidence.xorPool);
    if (recorded && !pools.some(direct) && (priced || truncated) && target.id !== xor.id) pools.push(recorded);
    [built] = release.buildAssetHourlyCloseDocumentsAtBoundary({
      before: { height: evidence.blockHeight, hash: evidence.blockHash, timestamp: evidence.timestamp },
      after: { height: evidence.nextBlockHeight, hash: evidence.nextBlockHash, timestamp: evidence.nextTimestamp },
      genesisHash: evidence.genesisHash, denominator: row.data.denominator, assets, prices, pools, priceRoutes, xorPoolsComplete: true,
      targets: [{ id: target.id, symbol: evidence.requestedSymbol }] });
  } catch (error) {
    return `holds a close the release's boundary writer cannot build (${error instanceof Error ? error.message : String(error)})`;
  }
  const expected = built.data.closeEvidence;
  if (truncated && !priced) {
    // Beyond the first 16 observations only their count is recorded: a pool not listed may hold the reserves.
    expected.poolObservationCount = evidence.poolObservationCount;
    expected.poolObservationsTruncated = true;
    if (expected.marketStatus === 'no-observed-pool' && evidence.marketStatus === 'liquidity-gate-or-route-unavailable') expected.marketStatus = evidence.marketStatus;
  }
  if (built.data.priceUSD.close !== row.data.priceUSD?.close) {
    return `holds the close ${JSON.stringify(row.data.priceUSD?.close)}, but its recorded evidence gives ${JSON.stringify(built.data.priceUSD.close)}`;
  }
  if (canonical(expected) !== canonical(evidence)) {
    const field = [...new Set([...Object.keys(expected), ...Object.keys(evidence)])].sort().find((key) => canonical(expected[key]) !== canonical(evidence[key]));
    return `holds a close whose ${field} is not what the release's boundary writer builds from its own evidence`;
  }
  return null;
}

const DECIMAL = /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/;
const DENOMINATOR = /^[1-9][0-9]{0,119}$/;
/**
 * One refresh reads the denomination once and records it, or null when that optional read failed
 * (readSnapshotDenominator, denomination.ts:12; chain.ts:9546), in every asset sample: rows of one sample height may
 * differ only by one side's unavailable denomination (the engine checks that each refresh records one).
 */
const denominationUnavailable = (diff) => diff.key === fieldKey('data', 'denominator') && !diff.missing &&
  ((diff.private === null && typeof diff.reference === 'string' && DENOMINATOR.test(diff.reference)) ||
   (diff.reference === null && typeof diff.private === 'string' && DENOMINATOR.test(diff.private)));
/**
 * Whether both writers sampled this height themselves, each reading its own denomination: a serial height after the
 * databases diverged that the private writer did not skip, or a private closing refresh that resampled a shared tip,
 * under at least one surviving restart history (ctx.independentCombos; the engine then keeps only those histories).
 */
const independentSample = (ctx, height) => Number.isSafeInteger(height) && ctx.independentCombos(height).length > 0;
/**
 * ...and each writer actually wrote its row of that height under one surviving restart history (ctx.sampleWriters): the
 * reference a serial sample after the databases diverged, or the row the clone held; the private writer a serial sample
 * it did not skip, or a closing refresh. A row neither writer's history wrote there is not exempted (a reference sample
 * at a private-only closing height), and the surviving histories are narrowed to those that wrote both.
 */
const independentWrite = (ctx, height) => {
  const combos = ctx.sampleWriters(height);
  if (!combos.length) return false;
  ctx.narrow(combos);
  return true;
};
const isDecimal = (value) => typeof value === 'string' && DECIMAL.test(value);
const isCountValue = (value) => Number.isSafeInteger(value) && value >= 0;
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const sortedKeys = (value) => Object.keys(value).sort().join(',');
const OHLC = ['close', 'high', 'low', 'open'];

/**
 * The fields one sample writes into every chart row of an entity (createAssetDocuments :11182, createPoolDocuments
 * :11285, createOrderBookDocuments :11990), and those that are the state at the sample block: the same in every row
 * that sample writes, its BLOCK row included.
 */
export const CHART_FIELDS = Object.freeze({
  assetSnapshots: ['assetId', 'burn', 'denominator', 'id', 'mint', 'priceUSD', 'supply', 'timestamp', 'type', 'volume'],
  poolSnapshots: ['baseAssetReserves', 'baseAssetVolume', 'chameleonAssetReserves', 'chameleonAssetVolume', 'id', 'liquidityUSD', 'poolId',
    'poolTokenPriceUSD', 'poolTokenSupply', 'priceUSD', 'targetAssetReserves', 'targetAssetVolume', 'timestamp', 'type', 'volumeUSD'],
  orderBookSnapshots: ['baseAssetVolume', 'id', 'liquidityUSD', 'orderBookId', 'price', 'quoteAssetVolume', 'timestamp', 'type', 'volumeUSD'],
});
const CHART_DECIMALS = Object.freeze({
  assetSnapshots: ['supply', 'mint', 'burn'],
  poolSnapshots: ['baseAssetReserves', 'targetAssetReserves', 'chameleonAssetReserves', 'baseAssetVolume', 'targetAssetVolume',
    'chameleonAssetVolume', 'poolTokenSupply', 'poolTokenPriceUSD', 'liquidityUSD', 'volumeUSD'],
  orderBookSnapshots: ['baseAssetVolume', 'quoteAssetVolume', 'volumeUSD', 'liquidityUSD'],
});
/**
 * The precision each decimal field is written with (scaledToString: 10 places by default, 8 where named; the writer never
 * leaves trailing zeros): an asset's and a pool's prices are 8-place prices, a book's an order's or its levels' price.
 */
const CHART_PRECISION = Object.freeze({
  assetSnapshots: { mint: 10, burn: 10, 'volume.amount': 10, 'volume.amountUSD': 8, 'priceUSD.open': 8, 'priceUSD.high': 8, 'priceUSD.low': 8, 'priceUSD.close': 8 },
  poolSnapshots: { baseAssetVolume: 10, targetAssetVolume: 10, chameleonAssetVolume: 10, volumeUSD: 8, liquidityUSD: 8, poolTokenPriceUSD: 8,
    'priceUSD.open': 8, 'priceUSD.high': 8, 'priceUSD.low': 8, 'priceUSD.close': 8 },
  orderBookSnapshots: { baseAssetVolume: 10, quoteAssetVolume: 10, volumeUSD: 8, liquidityUSD: 8 },
});
const canonicalDecimal = (value, places) => typeof value === 'string' && new RegExp(`^(?:0|[1-9][0-9]*)(?:\\.[0-9]{0,${places - 1}}[1-9])?$`).test(value);
/** The rolling flows one sample writes into each of its time rows: a larger window holds the smaller one's (non-negative) flows. */
export const NESTED_FLOWS = Object.freeze({
  assetSnapshots: ['mint', 'burn', 'volume.amount', 'volume.amountUSD'],
  poolSnapshots: ['baseAssetVolume', 'targetAssetVolume', 'chameleonAssetVolume', 'volumeUSD'],
  orderBookSnapshots: ['baseAssetVolume', 'quoteAssetVolume', 'volumeUSD'],
});
const CHART_INTEGERS = Object.freeze({ assetSnapshots: ['supply'], poolSnapshots: ['baseAssetReserves', 'targetAssetReserves', 'poolTokenSupply'], orderBookSnapshots: [] });
const CHART_STATE = Object.freeze({
  assetSnapshots: ['supply', 'denominator', 'priceUSD.close'],
  poolSnapshots: ['priceUSD.close', 'baseAssetReserves', 'targetAssetReserves', 'chameleonAssetReserves', 'poolTokenSupply', 'poolTokenPriceUSD', 'liquidityUSD'],
  orderBookSnapshots: ['price.close', 'liquidityUSD'],
});
/** A closed hour the block transaction wrote without an earlier sample (buildAssetHourlyCloseDocumentsAtBoundary). */
const CLOSE_ONLY_FIELDS = ['assetId', 'closeEvidence', 'denominator', 'id', 'priceUSD', 'timestamp', 'type'];

/** A chart row must be the row its key names: id, type, entity, and a timestamp inside its bucket at its height. */
function chartRowProblem(ctx, collection, chart, id, document) {
  const data = document.data ?? {};
  if (data.id !== id || data.type !== chart.type || data[CHART_ENTITY_FIELD[collection]] !== chart.entity) return 'does not match its key';
  if (!Number.isSafeInteger(document.blockHeight) || !Number.isSafeInteger(document.timestamp) || data.timestamp !== document.timestamp) {
    return 'has an invalid height or timestamp';
  }
  if (chart.type === 'BLOCK') {
    if (document.blockHeight !== chart.bucket || document.timestamp !== ctx.blockTimestamp(chart.bucket)) return 'is not at its block';
    return null;
  }
  const width = SNAPSHOT_WINDOW_SECONDS[chart.type];
  if (document.timestamp < chart.bucket || document.timestamp >= chart.bucket + width) return 'has a timestamp outside its bucket';
  const closed = collection === 'assetSnapshots' && chart.type === 'HOUR' && hasCloseEvidence(document);
  if (!closed && document.timestamp !== ctx.blockTimestamp(document.blockHeight)) return 'is not at its sample block';
  return null;
}

/** The writer's field set and scalar types of a chart row (sampled, or a closed hour with or without its samples). */
function chartPayloadProblem(collection, chart, document) {
  const data = document.data ?? {};
  const priceField = CHART_PRICE_FIELD[collection];
  const closed = collection === 'assetSnapshots' && chart.type === 'HOUR' && hasCloseEvidence(document);
  const sampled = !closed || Object.hasOwn(data, 'supply');
  const fields = closed ? (sampled ? [...CHART_FIELDS[collection], 'closeEvidence'] : CLOSE_ONLY_FIELDS) : CHART_FIELDS[collection];
  if (sortedKeys(data) !== [...fields].sort().join(',')) return 'does not carry exactly the writer\'s fields';
  const price = data[priceField];
  if (!isRecord(price) || sortedKeys(price) !== (sampled ? OHLC.join(',') : 'close')) return 'has a malformed price';
  if (sampled && !['open', 'high', 'low'].every((key) => isDecimal(price[key]))) return 'has a malformed price';
  if (!(isDecimal(price.close) || (closed && price.close === null))) return 'has a malformed price';
  // A denomination is null (the optional read failed) or a positive integer of at most 120 digits (denomination.ts:12).
  if (!(data.denominator === undefined || data.denominator === null || (typeof data.denominator === 'string' && DENOMINATOR.test(data.denominator)))) {
    return 'has a malformed denominator';
  }
  if (!sampled) return null;
  for (const field of CHART_DECIMALS[collection]) if (!isDecimal(data[field])) return `has a malformed ${field}`;
  // Every decimal at the writer's own precision and spelling (a closed hour's close is the exact boundary price).
  for (const [path, places] of Object.entries(CHART_PRECISION[collection])) {
    if (closed && path.endsWith('.close')) continue;
    if (!canonicalDecimal(valueAt(data, path), places)) return `has a ${path} the writer never writes`;
  }
  // Supply, reserves and token supply are integers the writer serializes from a bigint (:11193, :11286).
  for (const field of CHART_INTEGERS[collection]) if (typeof data[field] !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(data[field])) return `has a non-integer ${field}`;
  // ...within the chain's u128 balance range.
  for (const field of CHART_INTEGERS[collection]) if (BigInt(data[field]) >= 1n << 128n) return `has a ${field} beyond a u128 balance`;
  if (collection === 'poolSnapshots') {
    const supply = BigInt(data.poolTokenSupply);
    const price = supply === 0n ? '0' : scaledToString((decimalStringToScaled(data.liquidityUSD) * 10n ** 18n) / supply, 8);
    if (data.poolTokenPriceUSD !== price) return 'has a pool token price that is not its liquidity over its token supply'; // :11235
  }
  if (collection === 'poolSnapshots' && (data.chameleonAssetReserves !== '0' || data.chameleonAssetVolume !== '0')) {
    return 'has chameleon reserves or volume the writer never records'; // createPoolDocuments :11290 writes '0' for both
  }
  if (collection === 'assetSnapshots' && (!isRecord(data.volume) || sortedKeys(data.volume) !== 'amount,amountUSD' ||
      !isDecimal(data.volume.amount) || !isDecimal(data.volume.amountUSD))) return 'has a malformed volume';
  return null;
}

/**
 * A BLOCK row is a fresh sample: the analytics build aggregates for the four time types only, so its aggregate is new
 * (flat price, zero mint, burn and volumes; createAssetDocuments :11170, createPoolDocuments :11262,
 * createOrderBookDocuments :11990), and its OHLC is that one price (re-sampling the same block keeps it flat).
 */
export function blockRowProblem(collection, document) {
  const data = document.data ?? {};
  const price = data[CHART_PRICE_FIELD[collection]];
  if (!isRecord(price) || !(price.open === price.close && price.high === price.close && price.low === price.close)) return 'is not one flat price';
  const zero = collection === 'assetSnapshots' ? [data.mint, data.burn, data.volume?.amount, data.volume?.amountUSD]
    : collection === 'poolSnapshots' ? [data.baseAssetVolume, data.targetAssetVolume, data.chameleonAssetVolume, data.volumeUSD]
      : [data.baseAssetVolume, data.quoteAssetVolume, data.volumeUSD];
  if (!zero.every((value) => value === '0')) return 'carries volumes a fresh sample cannot have';
  return null;
}

const CHILD_TYPE = Object.freeze({ HOUR: 'DEFAULT', DAY: 'HOUR', MONTH: 'DAY' });
const scaled = (text) => decimalStringToScaled(text);

// Fold each retained order into the first sample that could see this version. Subsequent sightings can never
// replace the accumulated high/low, even on a numeric tie (the writer keeps the earlier operand's spelling).
// For equal timestamps the book index returns IDs in the writer's query order. A version written later in
// that timestamp is first visible at its own block or later.
async function addBookOrders(orders, width, samples, cooperate) {
  let index = 0, end = orders.length;
  const from = samples[0].timestamp - width, to = samples.at(-1).timestamp;
  while (index < end) { const middle = (index + end) >> 1; if (orders[middle][0] < from) index = middle + 1; else end = middle; }
  for (; index < orders.length; index += 1) {
    await cooperate?.();
    const [at, price, written] = orders[index];
    if (at > to) break;
    let first = 0, last = samples.length;
    while (first < last) {
      const middle = (first + last) >> 1, sample = samples[middle];
      if (sample.height < written || sample.timestamp < at) first = middle + 1;
      else last = middle;
    }
    const sample = samples[first];
    if (!sample || at < sample.timestamp - width) continue;
    const value = decimalStringToScaled(price);
    if (value > decimalStringToScaled(sample.high)) sample.high = price;
    if (value < decimalStringToScaled(sample.low)) sample.low = price;
  }
}

/**
 * One side's open, high and low of a bucket row from its own samples. Every sample merges its price (mergePriceOhlc
 * :2440) with the bucket's analytics extreme (:11198, :11279, :12003). An asset's or pool's analytics price is the
 * sample's own price (newAssetAggregate/newPoolAggregate at the current price, :10902, :10926), so its DEFAULT row holds
 * the first, highest and lowest close of its samples, and each larger bucket the first open and the extremes of the
 * smaller buckets inside it (DEFAULT, HOUR, DAY and MONTH buckets nest). A book's analytics extreme is the highest and
 * lowest order price inside each sample's rolling window (:11075-:11080), so its row holds the extremes of its samples'
 * closes and of the orders in those windows.
 */
export async function expectedPrice(ctx, side, collection, chart, info, chargeSample) {
  const field = CHART_PRICE_FIELD[collection];
  const own = info[side];
  if (!own || own.first === null) return null;
  let open = null, high = null, low = null;
  const take = (first, highest, lowest) => {
    if (open === null) open = first;
    if (high === null || scaled(highest) > scaled(high)) high = highest;
    if (low === null || scaled(lowest) < scaled(low)) low = lowest;
  };
  if (collection === 'orderBookSnapshots' || chart.type === 'DEFAULT') {
    const samples = [];
    for (const height of own.heights) {
      await ctx.cooperate?.();
      const close = ctx.blockSample(side, collection, chart.entity, height)?.data?.[field]?.close;
      if (typeof close !== 'string') return { problem: `the ${side} BLOCK sample at ${height} is missing` };
      if (collection === 'orderBookSnapshots') {
        chargeSample?.(144 + close.length * 2);
        samples.push({ height, timestamp: ctx.blockTimestamp(height), close, high: close, low: close });
      } else take(close, close, close);
    }
    if (collection === 'orderBookSnapshots') {
      await addBookOrders(ctx.bookOrders(chart.entity), SNAPSHOT_WINDOW_SECONDS[chart.type], samples, ctx.cooperate);
      const rewrittenAt = ctx.lastOrderRewrite(chart.entity);
      for (const sample of samples) {
        await ctx.cooperate?.();
        take(sample.close, sample.high, sample.low);
      }
      const observed = { high, low };
      const unverified = own.first < rewrittenAt;
      if (unverified) {
        // Each sample's rolling window of a larger bucket contains its window of the smaller one, so the row's extremes
        // also cover the stored extremes of its own smaller rows (whatever hidden order version raised them).
        const childType = CHILD_TYPE[chart.type];
        if (childType) {
          const width = SNAPSHOT_WINDOW_SECONDS[childType];
          let previousChild;
          for (const sample of samples) {
            await ctx.cooperate?.();
            const child = Math.floor(sample.timestamp / width) * width;
            if (child === previousChild) continue;
            previousChild = child;
            const price = ctx.lookup(side, collection, `${CHART_PREFIX[collection]}-${chart.entity}-${childType}-${child}`)?.data?.[field];
            if (isRecord(price) && isDecimal(price.high) && isDecimal(price.low)) take(open, price.high, price.low);
          }
        }
      }
      return { open, high, low, observed, samples, rewrittenAt, unverified };
    }
  } else {
    const childType = CHILD_TYPE[chart.type];
    for (const child of own.childBuckets) {
      await ctx.cooperate?.();
      const price = ctx.lookup(side, collection, `${CHART_PREFIX[collection]}-${chart.entity}-${childType}-${child}`)?.data?.[field];
      if (!isRecord(price) || typeof price.open !== 'string') return { problem: `the ${side} ${childType} row of ${child} inside this bucket is missing` };
      take(price.open, price.high, price.low);
    }
  }
  return { open, high, low };
}

/**
 * Every row's open, high and low must be what its own side's samples produced. In a bucket that began before the
 * retained BLOCK rows an inherited sample may be missing from them: there both sides must then agree.
 */
export async function priceProblem(ctx, collection, chart, documents, info) {
  let sampleBytes = 0;
  const chargeSample = (bytes) => {
    ctx.retain?.(bytes);
    sampleBytes += bytes;
  };
  try {
    return await comparePrices(ctx, collection, chart, documents, info, chargeSample);
  } finally {
    if (sampleBytes) ctx.retain?.(-sampleBytes);
  }
}

async function comparePrices(ctx, collection, chart, documents, info, chargeSample) {
  const field = CHART_PRICE_FIELD[collection];
  const notes = [];
  const books = {};
  const inheritedRanges = {};
  for (const side of ['private', 'reference']) {
    const price = documents[side]?.data?.[field];
    if (!isRecord(price) || price.open === undefined) continue; // a closed hour without samples
    const expected = await expectedPrice(ctx, side, collection, chart, info, chargeSample);
    if (!expected) return `the ${side} row holds sampled prices but that side took no sample in the bucket`;
    if (expected.problem) return expected.problem;
    const other = documents[side === 'private' ? 'reference' : 'private']?.data?.[field];
    const inherited = chart.bucket < ctx.knownFrom && isRecord(other);
    if (collection === 'orderBookSnapshots') books[side] = expected;
    else if (inherited && other.open !== undefined) {
      if (scaled(price.high) < scaled(expected.high) || scaled(price.low) > scaled(expected.low) ||
          scaled(price.high) < scaled(price.open) || scaled(price.low) > scaled(price.open)) {
        return `the ${side} high/low ${price.high}/${price.low} excludes its open or its observed ${expected.high}/${expected.low}`;
      }
      inheritedRanges[side] = { price, expected };
      continue;
    }
    if (expected.unverified) {
      // An order of the book was rewritten after a window's first sample: the extremes cover what the samples certainly
      // saw (their closes and the stored order versions), and may reach beyond through a version no longer stored.
      if (price.open !== expected.open && !(inherited && price.open === other.open)) return `the ${side} open ${price.open} is not ${expected.open}, what its own samples produced`;
      if (!isDecimal(price.high) || !isDecimal(price.low) || scaled(price.high) < scaled(expected.high) || scaled(price.low) > scaled(expected.low)) {
        return `the ${side} high/low ${price.high}/${price.low} does not cover ${expected.high}/${expected.low}, its own samples' closes and the orders they saw`;
      }
      notes.push('bookExtremesUnverified');
      continue;
    }
    const wrong = ['open', 'high', 'low'].filter((key) => (key === 'open' || collection === 'orderBookSnapshots' ? price[key] !== expected[key]
      : !isDecimal(price[key]) || scaled(price[key]) !== scaled(expected[key])));
    if (!wrong.length) continue;
    if (inherited && wrong.every((key) => {
      if (other[key] === price[key]) return true;
      // The missing book prefix was shared. A later exclusive sample may have widened one side of it.
      if (collection !== 'orderBookSnapshots' || key === 'open' || !isDecimal(other[key])) return false;
      return key === 'high' ? scaled(other.high) > scaled(price.high) : scaled(other.low) < scaled(price.low);
    })) continue;
    return `the ${side} ${wrong.join('/')} ${wrong.map((key) => price[key]).join('/')} is not ${wrong.map((key) => expected[key]).join('/')}, ` +
      'what its own samples produced';
  }
  if (inheritedRanges.private && inheritedRanges.reference) {
    const sides = [inheritedRanges.private, inheritedRanges.reference];
    // Without a prefix the first sampled open wins. With one, both writers preserve its open,
    // and each only widens its extrema. A stored extreme beyond that side's observations pins
    // the inherited value, which the other side must still contain.
    if (sides[0].price.open !== sides[1].price.open && sides.some(({ price, expected }) =>
      price.open !== expected.open || scaled(price.high) !== scaled(expected.high) || scaled(price.low) !== scaled(expected.low))) {
      return 'the asset or pool opens and ranges cannot come from a common inherited bucket';
    }
    for (const [index, { price, expected }] of sides.entries()) {
      const other = sides[1 - index].price;
      if ((scaled(price.high) > scaled(expected.high) && scaled(price.high) > scaled(other.high)) ||
          (scaled(price.low) < scaled(expected.low) && scaled(price.low) < scaled(other.low))) {
        return 'the stored high/low cannot come from one common inherited range and each writer\'s samples';
      }
    }
  }
  const matched = collection === 'orderBookSnapshots' ? await bookExtremesAcrossSides(documents, info, field, books, chart.bucket < ctx.knownFrom,
    ctx.orderRewrites?.(chart.entity) ?? [ctx.lastOrderRewrite(chart.entity)], ctx.cooperate) : null;
  if (matched?.problem) return matched.problem;
  if (matched?.note) notes.push(matched.note);
  // (Counted only for rows that stand: a bound that decided a row, and what tied it to the other side's.)
  for (const note of notes) ctx.note?.(note);
  return null;
}

/**
 * A book row's extremes across the two writers. Every sample of one height saw the same close and the same stored order
 * versions on both sides (orders and the state a refresh reads are per-block history, identical in both databases), so a
 * row's open, high and low are a function of its side's sample heights alone, whatever versions those samples saw and
 * whether or not they are still stored. Writers that sampled a bucket at the same heights therefore hold the same open,
 * high and low; and where one side's sample heights are among the other's, its range lies inside the other's.
 */
async function bookExtremesAcrossSides(documents, info, field, books, inherited, rewrites, cooperate) {
  const left = documents.private?.data?.[field], right = documents.reference?.data?.[field];
  const own = info.private.heights, other = info.reference.heights;
  const among = async (inner, outer) => {
    let at = 0;
    for (const height of inner) {
      await cooperate?.();
      while (at < outer.length && outer[at] < height) { await cooperate?.(); at++; }
      if (outer[at] !== height) return false;
    }
    return true;
  };
  let note;
  if (books.private && books.reference) {
    const inside = await among(own, other), around = await among(other, own);
    if (inside && around) {
      if (left.open !== right.open || left.high !== right.high || left.low !== right.low) {
        return { problem: `both writers sampled this bucket at the same heights, so its open, high and low must be equal: the private row holds ${left.open}/${left.high}/${left.low}, ` +
          `the reference's ${right.open}/${right.high}/${right.low}` };
      }
      note = 'bookExtremesMatched';
    } else if (inside || around) {
      const [inner, outer, innerName, outerName] = inside ? [left, right, 'private', 'reference'] : [right, left, 'reference', 'private'];
      if (scaled(inner.high) > scaled(outer.high) || scaled(inner.low) < scaled(outer.low)) {
        return { problem: `the ${innerName} writer sampled this bucket only at heights the ${outerName} writer sampled too, so its range lies inside the ${outerName}'s: ` +
          `its high/low ${inner.high}/${inner.low} reaches beyond ${outer.high}/${outer.low}` };
      }
      note = 'bookExtremesContained';
    } else note = 'bookExtremesNonNested';
  }
  // A hidden order at a shared height has the same price for both writers. Only an exclusive sample can contribute
  // an exclusive operand. Replay the uncertain heights jointly, including when neither timeline contains the other.
  if (books.private?.unverified || books.reference?.unverified || inherited) {
    for (const key of ['high', 'low']) {
      if (!await possibleBookExtreme(key, [books.private, books.reference], [left?.[key], right?.[key]], inherited, cooperate)) {
        return { problem: `the book ${key} cannot come from the writers' shared and exclusive samples: private ${left?.[key] ?? '(absent)'}, reference ${right?.[key] ?? '(absent)'}` };
      }
    }
    if (!await bookOrderWitnesses([books.private, books.reference], [left, right], inherited, rewrites, cooperate)) {
      return { problem: "the book high and low cannot be produced together by the retained orders and their hidden versions" };
    }
  }
  return { note };
}

/** A hidden placement has one price and disappears at or before its order's surviving rewrite.
 * A later update of that same order can also contribute zero. Each version is visible over a
 * contiguous run of sample heights within the bucket. Four bits track which writer/extreme
 * requirements an order can witness, so four distinct orders with the latest rewrites suffice. */
async function bookOrderWitnesses(books, prices, inherited, rewrites, cooperate) {
  const directions = ['high', 'low'];
  const needs = new Map();
  const latest = [Infinity, Infinity, Infinity, Infinity];
  let required = 0;
  for (const [side, book] of books.entries()) {
    if (!book) continue;
    for (const [index, key] of directions.entries()) {
      const target = prices[side][key], other = prices[1 - side];
      if (target === book.observed[key]) continue;
      // Both writers can inherit this exact operand when the other's range contains it.
      if (inherited && books[1 - side] && prices[side].open === other.open && (target === other[key] ||
          (key === 'high' ? scaled(target) < scaled(other.high) : scaled(target) > scaled(other.low)))) continue;
      const position = 2 * side + index, bit = 1 << position;
      // Once a known operand has reached this scale, a later tie cannot replace
      // its spelling. The close is folded before the order operand at a sample.
      if (scaled(target) === scaled(book.observed[key])) {
        for (const sample of book.samples) {
          await cooperate?.();
          if (scaled(sample[key]) !== scaled(target)) continue;
          latest[position] = sample.height - Number(scaled(sample.close) === scaled(target));
          break;
        }
      }
      required |= bit;
      needs.set(target, (needs.get(target) ?? 0) | bit);
    }
  }
  if (!required || (required & (required - 1)) === 0) return true; // The one-direction fold already checked a lone witness.
  let feasible = new Set([0]);
  for (const rewrittenAt of rewrites) {
    const options = new Set([0]);
    for (const price of needs.keys()) {
      // A placement can establish several operands during one uninterrupted run. A zero-price
      // update can follow it, including when the eventual surviving write moved their timestamp.
      const value = scaled(price);
      let run = 0;
      const zeroRuns = new Map();
      const ended = new Set([0]);
      const positions = [0, 0];
      for (;;) {
        await cooperate?.();
        const next = books.map((book, side) => book?.samples[positions[side]]);
        const height = Math.min(next[0]?.height ?? Infinity, next[1]?.height ?? Infinity);
        if (!(height < rewrittenAt)) break;
        let visible = true, zeroVisible = true, found = 0, foundZero = 0;
        for (const [side, sample] of next.entries()) {
          if (sample?.height !== height) continue;
          positions[side]++;
          const mask = (Number(height <= latest[2 * side]) | (Number(height <= latest[2 * side + 1]) << 1)) << (2 * side);
          if (value < scaled(prices[side].low) || value > scaled(prices[side].high)) visible = false;
          if (scaled(prices[side].low) > 0n) zeroVisible = false;
          found |= needs.get(price) & mask;
          foundZero |= (needs.get('0') ?? 0) & mask;
        }
        // The zero update must come strictly after the placement's final sighting.
        if (!zeroVisible) zeroRuns.clear();
        else if (foundZero) for (const previous of ended) {
          const zeros = (zeroRuns.get(previous) ?? 0) | foundZero;
          zeroRuns.set(previous, zeros);
          options.add(previous | zeros);
        }
        run = visible ? run | found : 0;
        options.add(run);
        ended.add(run);
      }
    }
    const next = new Set(feasible);
    for (const known of feasible) for (const option of options) next.add(known | option);
    if (next.has(required)) return true;
    feasible = next;
  }
  return false;
}

/**
 * Replay one max/min through both timelines. A bit records that the side has already taken its final operand; all
 * smaller highs (larger lows) are equivalent until then. Ties always keep the left operand, including its spelling.
 * For an unknown order only the requested final operands need to be tried: a less extreme price cannot establish
 * either result, and an overshoot can never be undone. At a shared sample both folds must choose the same operand.
 */
async function possibleBookExtreme(key, books, targets, inherited, cooperate) {
  const timelines = books.map((book) => book?.samples ?? []);
  const end = (timelines[0].length ? 1 : 0) | (timelines[1].length ? 2 : 0);
  const candidates = [null, ...new Set(targets.filter((value) => value !== undefined))];
  const rank = (value) => key === 'high' ? scaled(value) : -scaled(value);
  let states = new Set([0]);
  function advance(samples, hidden) {
    const next = new Set();
    for (const operand of hidden ? candidates : [null]) {
      for (const state of states) {
        let mask = state;
        for (const [index, sample] of samples.entries()) {
          if (!sample) continue;
          // Each refresh first folds the close, then its analytics (the hidden order may precede other orders).
          let value = sample[key];
          if (operand !== null && (value === null || (rank(operand) >= rank(value) && rank(operand) > rank(sample.close)))) value = operand;
          if (value === null) continue;
          const score = rank(value), target = rank(targets[index]), bit = 1 << index;
          if (score > target || (score === target && !(mask & bit) && value !== targets[index])) { mask = -1; break; }
          if (score === target) mask |= bit;
        }
        if (mask !== -1) next.add(mask);
      }
    }
    states = next;
  }
  // An older, no longer retained bucket prefix was common to both writers.
  if (inherited && end === 3) advance([{ [key]: null }, { [key]: null }], true);
  const positions = [0, 0];
  while (states.size) {
    await cooperate?.();
    const current = timelines.map((samples, index) => samples[positions[index]]);
    const height = Math.min(...current.map((sample) => sample?.height ?? Infinity));
    if (height === Infinity) break;
    const samples = current.map((sample, index) => {
      if (sample?.height !== height) return null;
      positions[index]++;
      return sample;
    });
    const hidden = samples.some((sample, index) => sample && height < books[index].rewrittenAt);
    advance(samples, hidden);
  }
  return states.has(end);
}

/** A row both databases hold must be what each side's own samples produced. */
export function sharedPriceProblem(ctx, collection, chart, document, info) {
  return priceProblem(ctx, collection, chart, { private: document, reference: document }, info);
}

/** A BLOCK sample both databases hold: its key, the writer's fields and types, and a fresh sample's price and volumes. */
export function sharedBlockProblem(ctx, collection, id, document) {
  const chart = parseChartId(collection, id);
  if (!chart) return 'is not keyed as the writer keys a sample';
  return chartRowProblem(ctx, collection, chart, id, document) ?? chartPayloadProblem(collection, chart, document) ?? blockRowProblem(collection, document);
}

/**
 * A chart row both databases hold, in a bucket that meets a window: its key, the writer's fields and types, and for
 * each side its state fields equal to that side's own last sample (unless a closed hour), and its prices.
 */
export async function sharedChartProblem(ctx, collection, chart, id, document, info) {
  const shape = chartRowProblem(ctx, collection, chart, id, document) ?? chartPayloadProblem(collection, chart, document);
  if (shape) return shape;
  const closed = collection === 'assetSnapshots' && chart.type === 'HOUR' && hasCloseEvidence(document);
  if (!closed) {
    for (const side of ['private', 'reference']) {
      const last = info[side].last;
      if (last === null) continue;
      const block = ctx.blockSample(side, collection, chart.entity, last);
      if (!block) return `the ${side} side lacks the BLOCK row of its sample at ${last}`;
      for (const path of CHART_STATE[collection]) {
        if (canonical(valueAt(document.data, path)) !== canonical(valueAt(block.data, path))) return `its ${path} is not the state the ${side} sample at ${last} recorded`;
      }
    }
  }
  return sharedPriceProblem(ctx, collection, chart, document, info);
}

export async function classifyChart(ctx, collection, id, privateDoc, referenceDoc, diffs) {
  const chart = parseChartId(collection, id);
  const family = `${collection}:${chart.type}`;
  for (const [side, document] of [['private', privateDoc], ['reference', referenceDoc]]) {
    const problem = document && (chartRowProblem(ctx, collection, chart, id, document) ?? chartPayloadProblem(collection, chart, document));
    if (problem) return unexplained(`the ${side} row ${problem}`, { family });
  }
  if (ctx.scheduleUncertain) {
    if (chart.type === 'BLOCK') {
      for (const [side, row] of [['private', privateDoc], ['reference', referenceDoc]]) {
        const bad = row && blockRowProblem(collection, row);
        if (bad) return unexplained(`the ${side} sample ${bad}`, { family });
      }
      if (privateDoc && referenceDoc && !(collection === 'assetSnapshots' && diffs.every(denominationUnavailable))) {
        return unexplained('both writers sampled this block, so the rows must be identical', { family });
      }
    }
    return null;
  }
  const model = ctx.model;
  const extra = { bucket: chart.bucket, type: chart.type };
  if (chart.type === 'BLOCK') {
    const height = chart.bucket;
    if (privateDoc && referenceDoc) {
      // Each writer read the denomination itself after the databases diverged; before, the clone held one row. Both rows
      // must still be fresh samples.
      if (collection === 'assetSnapshots' && independentSample(ctx, height) && diffs.length && diffs.every(denominationUnavailable) &&
          !blockRowProblem(collection, privateDoc) && !blockRowProblem(collection, referenceDoc) && independentWrite(ctx, height)) {
        const containing = model.windows.filter((window) => height >= window.firstBlock - 1 && height <= window.lastBlock);
        return allow('chartSample', family, containing.length ? containing : [{ name: 'outside-windows' }], { ...extra, denominationUnavailable: true });
      }
      return unexplained('both writers sampled this block, so the rows must be identical', { family });
    }
    const fresh = blockRowProblem(collection, privateDoc ?? referenceDoc);
    if (fresh) return unexplained(`the ${privateDoc ? 'private' : 'reference'} sample ${fresh}`, { family });
    if (referenceDoc) {
      const window = model.serial(height) ? model.backfill(height) : null;
      return window ? allow('chartSample', family, [window], extra)
        : unexplained('a reference-only sample outside the serial heights a window skipped', { family });
    }
    const window = !model.serial(height) || model.backfill(height) ? model.closing(height) : null;
    return window ? allow('chartSample', family, [window], extra) : unexplained('a private-only sample that is not a closing refresh', { family });
  }
  const width = SNAPSHOT_WINDOW_SECONDS[chart.type];
  const meeting = model.windowsMeetingTime(chart.bucket, width);
  // Rows one independent sample wrote on both sides, differing only by one side's unavailable denomination, whatever
  // bucket they lie in: each row records its own side's sample.
  if (!meeting.length && collection === 'assetSnapshots' && privateDoc && referenceDoc && privateDoc.blockHeight === referenceDoc.blockHeight &&
      !(chart.type === 'HOUR' && (hasCloseEvidence(privateDoc) || hasCloseEvidence(referenceDoc))) &&
      independentSample(ctx, privateDoc.blockHeight) && diffs.length && diffs.every(denominationUnavailable)) {
    // Before its denominator is exempted each row is validated as inside a window: it is its own side's last sample of
    // the bucket (ctx.sampleInfo), carries that sample's state (its supply, close and denomination) and the open, high
    // and low its own samples produced.
    const info = ctx.sampleInfo(collection, chart.entity, chart.type, chart.bucket);
    const rows = { private: privateDoc, reference: referenceDoc };
    const own = Boolean(info) && ['private', 'reference'].every((side) => {
      if (info[side].last !== rows[side].blockHeight) return false;
      const block = ctx.blockSample(side, collection, chart.entity, info[side].last);
      return Boolean(block) && CHART_STATE[collection].every((path) => canonical(valueAt(rows[side].data, path)) === canonical(valueAt(block.data, path)));
    }) && !await priceProblem(ctx, collection, chart, rows, info);
    if (own && independentWrite(ctx, privateDoc.blockHeight)) return allow('chartSample', family, [{ name: 'outside-windows' }], { ...extra, denominationUnavailable: true });
  }
  if (!meeting.length) return unexplained('chart sample difference outside every catch-up window', { family, bucket: chart.bucket });
  // Every sample writes the entity's BLOCK row, so each side's own BLOCK rows say when it sampled this bucket.
  const info = ctx.sampleInfo(collection, chart.entity, chart.type, chart.bucket);
  if (!info) return unexplained('the samples of this bucket were not followed', { family });
  const last = { private: info.private.last, reference: info.reference.last };
  const closed = collection === 'assetSnapshots' && chart.type === 'HOUR' && (hasCloseEvidence(privateDoc) || hasCloseEvidence(referenceDoc));
  const documents = { private: privateDoc, reference: referenceDoc };
  if (closed) {
    if (!privateDoc || !referenceDoc) return unexplained('a closed hourly asset row exists on one side only', { family });
    if (canonical(hourlyCloseProjection(privateDoc)) !== canonical(hourlyCloseProjection(referenceDoc))) {
      return unexplained('the block-transaction fields of a closed hourly asset row differ', { family });
    }
    // The close keeps the fields of the hour's last sample, exactly when that side sampled the hour before its close.
    for (const side of ['private', 'reference']) {
      if (Object.hasOwn(documents[side].data ?? {}, 'supply') !== (last[side] !== null)) {
        return unexplained(`the ${side} closed hour ${last[side] === null ? 'carries sampled fields without a sample' : 'lacks the fields of its samples'}`, { family, lastSample: last });
      }
    }
  } else {
    for (const side of ['private', 'reference']) {
      const document = documents[side];
      if ((document === null) !== (last[side] === null) || (document && document.blockHeight !== last[side])) {
        return unexplained(`the ${side} row ${document ? `was last written at ${document.blockHeight}` : 'is missing'}, but that side last sampled ` +
          `this bucket at ${last[side] ?? 'no block'}`, { family, lastSample: last });
      }
    }
  }
  // The state fields of each row are its own last sample's (one refresh writes the BLOCK row and the bucket rows).
  for (const side of ['private', 'reference']) {
    const document = documents[side];
    if (!document || last[side] === null) continue;
    const block = ctx.blockSample(side, collection, chart.entity, last[side]);
    if (!block) return unexplained(`the ${side} side lacks the BLOCK row of its sample at ${last[side]}`, { family });
    for (const path of CHART_STATE[collection]) {
      if (closed && (path === 'denominator' || path.endsWith('.close'))) continue; // the close and its identity are the hour's own
      if (canonical(valueAt(document.data, path)) !== canonical(valueAt(block.data, path))) {
        return unexplained(`the ${side} row's ${path} is not the state its sample at ${last[side]} recorded`, { family });
      }
    }
  }
  const problem = await priceProblem(ctx, collection, chart, documents, info);
  if (problem) return unexplained(problem, { family, lastSample: last });
  if (last.private === last.reference) {
    // Same last sample: only the open/high/low earlier samples accumulate may differ.
    const field = CHART_PRICE_FIELD[collection];
    const prior = new Set(['open', 'high', 'low'].map((name) => fieldKey('data', field, name)));
    const other = diffs.filter((diff) => !prior.has(diff.key) &&
      !(collection === 'assetSnapshots' && !closed && independentSample(ctx, last.private) && denominationUnavailable(diff)));
    if (other.length) return unexplained('rows last sampled at the same height differ beyond their accumulated open/high/low', { family, disallowed: other });
    if (diffs.some(denominationUnavailable) && !independentWrite(ctx, last.private)) {
      return unexplained('rows last sampled at the same height differ in their denomination, but under no surviving restart history did each writer sample that height itself', { family });
    }
  }
  return allow('chartSample', family, meeting, extra);
}

const FLOW_ROW_FIELDS = ['accountCountAvailable', 'accounts', 'bridgeIncomingTransactions', 'bridgeOutgoingTransactions', 'fees', 'id', 'swaps',
  'timestamp', 'transactions', 'type', 'volumeUSD'];
const FULL_ROW_FIELDS = [...FLOW_ROW_FIELDS, ...STOCK_FIELDS].sort();

/**
 * The writer's field set and scalar types of a network aggregate row: a full sample (createNetworkSnapshotDocuments
 * :12090) or a flow-only flush (advanceNetworkBackfillWindow :12288), each with optional calendarFlows; account counts
 * are nulled by the Stats write path (stats-recovery.ts:222).
 */
function networkPayloadProblem(document) {
  const data = document.data ?? {};
  const keys = Object.keys(data).filter((key) => key !== 'calendarFlows').sort().join(',');
  const full = keys === FULL_ROW_FIELDS.join(','), flow = keys === [...FLOW_ROW_FIELDS].sort().join(',');
  if (!full && !flow) return 'does not carry the writer\'s fields of a full sample or a flow-only flush';
  if (![data.transactions, data.swaps, data.bridgeIncomingTransactions, data.bridgeOutgoingTransactions].every(isCountValue) ||
      typeof data.fees !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(data.fees) || !isDecimal(data.volumeUSD)) return 'has malformed flow totals';
  if (full && (![data.liquidityUSD, data.poolLiquidityUSD, data.orderBookLiquidityUSD].every((value) => canonicalDecimal(value, 8)) ||
      ![data.activePools, data.activeOrderBooks, data.listedAssets].every(isCountValue))) return 'has malformed stock fields';
  // The total is the two liquidity parts' exact sum (createNetworkLiquidityStats, chain.ts:2529).
  if (full && data.liquidityUSD !== scaledToString(decimalStringToScaled(data.poolLiquidityUSD) + decimalStringToScaled(data.orderBookLiquidityUSD), 8)) {
    return 'has a total liquidity that is not the sum of its parts';
  }
  return null;
}
const kindOf = (document) => (STOCK_FIELDS.every((field) => document.data?.[field] !== undefined) ? 'full' : 'flow');

/**
 * Rolling flows and calendar totals of a network aggregate row, recomputed from the BLOCK rows. A row both databases
 * hold may lie where the shared BLOCK history does not reach back a whole window; its flows are then not recomputed.
 */
async function networkRowProblem(ctx, type, bucket, id, document, shared = false, inherited = false) {
  const data = document.data ?? {};
  const width = SNAPSHOT_WINDOW_SECONDS[type];
  if (data.id !== id || data.type !== type || !Number.isSafeInteger(document.blockHeight) || !Number.isSafeInteger(document.timestamp) ||
      data.timestamp !== document.timestamp || document.timestamp !== ctx.blockTimestamp(document.blockHeight) ||
      document.timestamp < bucket || document.timestamp >= bucket + width) return 'does not match its key and write block';
  if (!inherited && (data.accounts !== null || data.accountCountAvailable !== false)) return 'carries account counts';
  const payload = networkPayloadProblem(inherited ? { ...document, data: { ...data, accounts: null, accountCountAvailable: false } } : document);
  if (payload) return payload;
  const flows = await ctx.rollingFlows(type, document.blockHeight);
  if (flows.incomplete && !shared) return 'has a rolling window whose BLOCK rows are incomplete';
  for (const field of flows.incomplete ? [] : FLOW_FIELDS) {
    if (canonical(data[field]) !== canonical(flows[field])) return `has rolling ${field} ${JSON.stringify(data[field])}, not ${JSON.stringify(flows[field])}`;
  }
  if (data.calendarFlows !== undefined && !inherited) {
    const problem = await ctx.calendarProblem(type, bucket, data.calendarFlows, document.blockHeight);
    if (problem) return `has calendarFlows that ${problem}`;
  }
  return null;
}

const writeText = (write) => (write.height === null ? 'nowhere' : `at ${write.height} (${write.kind})`);
/** Whether a stored row (or its absence) is this write, including the calendar a flush carries. */
function writeMatches(write, document) {
  if (document === null) return write.height === null;
  if (write.height !== document.blockHeight || write.kind !== kindOf(document)) return false;
  // A flush carries the sealed calendar exactly when its catch-up's rebuilt window saw the bucket's preceding block.
  if (write.kind === 'flow') return write.sealed ? document.data?.calendarFlows?.complete === true : document.data?.calendarFlows === undefined;
  return true;
}

/** Without a post-clone write, this history keeps the row of the shared prefix, which may itself be a
 * catch-up flush. A flush at h is made while indexing h+1. Any retained sample proves a row exists. */
function networkWriteCheck(write, side, document, start, observed) {
  const written = write.height !== null && (write.origin === 'closing' || write.height + Number(write.kind === 'flow') >= start);
  if (!written) {
    if (document && document.blockHeight + Number(kindOf(document) === 'flow') < start &&
        !(observed > document.blockHeight)) return { inherited: true };
    if (!document && observed === undefined) return { inherited: true };
  } else if (writeMatches(write, document)) return { inherited: false };
  if (document && write.kind === 'flow' && kindOf(document) === 'flow' && write.height === document.blockHeight) {
    return { problem: write.sealed ? 'the private flush of a bucket its catch-up completed lacks the sealed calendar'
      : "the private flush carries a calendar although its catch-up never saw the bucket's preceding block" };
  }
  return { problem: `the ${side} row ${document ? `was written at ${document.blockHeight} (${kindOf(document)})` : 'is missing'}, but that side last wrote this bucket ${writeText(write)}` };
}

export async function classifyNetwork(ctx, id, privateDoc, referenceDoc, diffs) {
  const aggregate = parseNetworkAggregateId(id);
  const family = `networkSnapshots:${aggregate.type}`;
  if (ctx.scheduleUncertain) {
    const sessionStart = ctx.model.windows.find(window => window.exact).firstBlock;
    for (const [side, row] of [['private', privateDoc], ['reference', referenceDoc]]) {
      if (!row) continue;
      // Before the exact session this could still be an inherited row. Its identity and
      // available rolling totals are checkable even without knowing when it was refreshed.
      const bad = await networkRowProblem(ctx, aggregate.type, aggregate.bucket, id, row, true, row.blockHeight < sessionStart);
      if (bad) return unexplained(`the ${side} row ${bad}`, { family });
    }
    return null;
  }
  const width = SNAPSHOT_WINDOW_SECONDS[aggregate.type];
  const meeting = ctx.model.windowsMeetingNetwork(aggregate.bucket, width);

  // A restart's closing refresh seals retained HOUR/DAY buckets of its 30-day input (createCompletedNetworkCalendarDocuments
  // :12202), keeping each row's height: only the calendar changes, from unsealed to its complete totals, and the Stats
  // write path nulls the account counts of the row it rewrites (stats-recovery.ts:222).
  const sealingBy = (sealer) => (diff) => {
    const [root, field] = JSON.parse(diff.key);
    return root === 'data' && (field === 'calendarFlows' || (field === 'accounts' && diff[sealer] === null) ||
      (field === 'accountCountAvailable' && diff[sealer] === false));
  };
  const sealedBy = (sealer, other) => Boolean(privateDoc && referenceDoc && diffs.length && diffs.every(sealingBy(sealer)) &&
    (sealer === 'private' ? privateDoc : referenceDoc).data?.calendarFlows?.complete === true &&
    (other === 'private' ? privateDoc : referenceDoc).data?.calendarFlows?.complete !== true);
  const sealer = ['private', 'reference'].find(side => {
    const other = side === 'private' ? 'reference' : 'private';
    return sealedBy(side, other) && !ctx.owedSeal(other, aggregate.type, aggregate.bucket);
  });
  const expected = await ctx.networkWrites(aggregate.type, aggregate.bucket);
  const matched = [], windows = new Set();
  let firstProblem, sealConflict, ordinary = false;
  const checked = new Map();
  const problemOf = async (side, document, inherited) => {
    if (!document) return null;
    const key = `${side}:${inherited}`;
    if (!checked.has(key)) checked.set(key, await networkRowProblem(ctx, aggregate.type, aggregate.bucket, id, document, false, inherited));
    return checked.get(key);
  };
  for (const combo of ctx.liveCombos()) {
    await ctx.cooperate();
    const start = ctx.comboStart(combo);
    const ref = networkWriteCheck(expected.reference, 'reference', referenceDoc, start, expected.observed.reference);
    const own = networkWriteCheck(expected.outcomes[combo], 'private', privateDoc, start, expected.observed.private);
    const bothInherited = own.inherited && ref.inherited;
    if ((own.inherited && privateDoc && !referenceDoc) || (ref.inherited && referenceDoc && !privateDoc)) {
      firstProblem ??= 'the clone held this row, but one database lacks it';
      continue;
    }
    const seal = bothInherited && sealer ? await ctx.sealWitness(sealer, combo, aggregate.type, aggregate.bucket) : {};
    const changed = seal.height !== undefined;
    const refProblem = await problemOf('reference', referenceDoc, ref.inherited && !(changed && sealer === 'reference'));
    const ownProblem = await problemOf('private', privateDoc, own.inherited && !(changed && sealer === 'private'));
    let problem = refProblem ? `the reference row ${refProblem}` : ownProblem ? `the private row ${ownProblem}` : ref.problem ?? own.problem;
    if (!problem && bothInherited && !changed) {
      problem = "both rows predate the divergence, but they differ beyond a restart's seal although the clone held one version";
      if (seal.conflict) sealConflict ??= seal;
    }
    // Each fresh full row starts with an open or absent calendar. A completed version needs
    // a later cache-backed write on that side. A flow-only flush is checked at its own write.
    for (const [side, row, write] of [['reference', referenceDoc, ref], ['private', privateDoc, own]]) {
      if (problem || !row?.data?.calendarFlows?.complete || write.inherited !== false || kindOf(row) !== 'full') continue;
      const witness = await ctx.sealWitness(side, combo, aggregate.type, aggregate.bucket);
      if (witness.height === undefined) {
        problem = `the ${side} completed calendar has no eligible cache-backed refresh`;
        if (witness.conflict) sealConflict ??= witness;
      }
    }
    if (problem) { firstProblem ??= problem; continue; }
    if (seal.window) windows.add(seal.window);
    if (!bothInherited) ordinary = true;
    matched.push(combo);
  }
  if (!ctx.liveCombos().size) {
    // Even a contradictory restart interval cannot remove a later serial refresh on either side.
    const last = expected.reference;
    if (last.origin === 'serial' && ctx.model.windows.every((window) => window.lastBlock < last.height)) {
      for (const [side, row] of [['private', privateDoc], ['reference', referenceDoc]]) {
        const result = networkWriteCheck(last, side, row, last.height, expected.observed[side]);
        if (result.problem) return unexplained(result.problem, { family });
      }
    }
  }
  if (!matched.length) return unexplained(firstProblem ?? 'no surviving history explains the network row', { family, sealConflict });
  if (ordinary && privateDoc && referenceDoc && privateDoc.blockHeight === referenceDoc.blockHeight) {
    const disallowed = diffs.filter((diff) => {
      const [root, field] = JSON.parse(diff.key);
      return root !== 'data' || !(field === 'calendarFlows' || (STOCK_FIELDS.includes(field) && diff.missing));
    });
    if (disallowed.length) return unexplained('rows written at the same height differ beyond calendar sealing and stock fields one side lacks', { family, disallowed });
  }
  const uncertain = matched.length !== ctx.liveCombos().size || new Set(matched.map((combo) => JSON.stringify(expected.outcomes[combo]))).size > 1;
  ctx.narrow(matched);
  return allow('networkAggregate', family, meeting.length ? meeting : windows.size ? [...windows] : [{ name: 'outside-windows' }], { bucket: aggregate.bucket, type: aggregate.type,
    ...(uncertain ? { uncertain: true } : {}), ...(!ordinary ? { seal: true } : {}) });
}

/** A network row both databases hold, in a bucket that meets a window: both writers' last write must be this row. */
export async function verifyIdenticalNetworkRow(ctx, id, document) {
  const aggregate = parseNetworkAggregateId(id);
  const expected = await ctx.networkWrites(aggregate.type, aggregate.bucket), matched = [], checked = new Map();
  let firstProblem;
  for (const combo of ctx.liveCombos()) {
    await ctx.cooperate();
    const start = ctx.comboStart(combo);
    const ref = networkWriteCheck(expected.reference, 'reference', document, start, expected.observed.reference);
    const own = networkWriteCheck(expected.outcomes[combo], 'private', document, start, expected.observed.private);
    const inherited = Boolean(ref.inherited && own.inherited);
    if (!checked.has(inherited)) checked.set(inherited, await networkRowProblem(ctx, aggregate.type, aggregate.bucket, id, document, true, inherited));
    const problem = checked.get(inherited) ? `the row both databases hold ${checked.get(inherited)}` : ref.problem ?? own.problem;
    if (problem) firstProblem ??= problem; else matched.push(combo);
  }
  if (!matched.length) return firstProblem ?? 'no surviving history explains the network row';
  ctx.narrow(matched);
  return null;
}

/** A missing network row requires a history under which neither side wrote it. */
export async function verifyAbsentNetworkRow(ctx, type, bucket) {
  const expected = await ctx.networkWrites(type, bucket);
  const keep = [];
  for (const combo of ctx.liveCombos()) {
    await ctx.cooperate();
    const start = ctx.comboStart(combo);
    if (!networkWriteCheck(expected.reference, 'reference', null, start, expected.observed.reference).problem &&
        !networkWriteCheck(expected.outcomes[combo], 'private', null, start, expected.observed.private).problem) keep.push(combo);
  }
  if (!keep.length) return 'neither database holds the network row required under every surviving history';
  ctx.narrow(keep);
  return null;
}

const documentTimestamp = (document) => (Number.isSafeInteger(document?.timestamp) ? document.timestamp : null);
const openOf = (price) => (price && typeof price === 'object' ? String(price.open ?? price.close ?? '') : '');

/**
 * The DAY rows one side's refresh at P read (analyticsInputQuery :10269, DAY rows whose timestamp is in [since, ts]):
 * every stored row as stored, except the bucket of P itself, which that refresh (re)wrote. It existed before only if
 * that side had sampled earlier that day; it then had its open (an open never changes) and that sample's timestamp.
 */
function inputDayRows(ctx, side, chartCollection, entity, days, resampled = false) {
  const prefix = chartCollection === 'assetSnapshots' ? 'asset' : 'orderBook';
  const field = chartCollection === 'assetSnapshots' ? 'priceUSD' : 'price';
  const rows = [];
  for (const day of days) {
    const row = ctx.lookup(side, chartCollection, `${prefix}-${entity}-DAY-${day}`);
    if (!row || row.data?.type !== 'DAY' || !Number.isSafeInteger(row.timestamp)) continue;
    let at = row.timestamp;
    // (A second refresh at P read the bucket of P as the first one published it: stored, at P's own timestamp.)
    if (row.blockHeight === ctx.P && !resampled) {
      const earlier = ctx.earlierSampleToday(side, chartCollection, entity);
      if (!earlier || dayStart(earlier[1]) !== day) continue;
      at = earlier[1];
    }
    const open = openOf(row.data[field]);
    if (open) rows.push({ open, at, day, source: row.id });
  }
  return rows.sort((a, b) => a.at - b.at);
}

/** The value the refresh at P computed for one derived field on one side (buildAnalytics :10868-:10890). */
function expectedChange(ctx, side, collection, entity, timestamp, path, price, resampled = false) {
  const chartCollection = collection === 'assets' ? 'assetSnapshots' : 'orderBookSnapshots';
  const today = dayStart(timestamp);
  let chosen = null;
  if (collection === 'assets' && path === 'data.priceChangeDay') {
    chosen = inputDayRows(ctx, side, chartCollection, entity, [today], resampled).filter((row) => row.at >= today && row.at <= timestamp).at(-1) ?? null;
  } else if (collection === 'assets') {
    const since = timestamp - WEEK_SECONDS, days = [];
    for (let day = dayStart(since); day <= today; day += DAY_SECONDS) days.push(day);
    chosen = inputDayRows(ctx, side, chartCollection, entity, days, resampled).filter((row) => row.at >= since && row.at <= timestamp)[0] ?? null;
  } else {
    const since = timestamp - DAY_SECONDS;
    chosen = inputDayRows(ctx, side, chartCollection, entity, [dayStart(since), today], resampled).filter((row) => row.at >= since && row.at <= timestamp).at(-1) ?? null;
  }
  return { value: percentChange(chosen?.open ?? price, price), open: chosen?.open ?? null, source: chosen?.source ?? null, bucket: chosen?.day ?? today };
}

const DERIVED_FIELDS = { assets: ['data.priceChangeDay', 'data.priceChangeWeek'], orderBooks: ['data.priceChangeDay'] };
const DERIVED_FAMILY = { 'assets:data.priceChangeDay': 'assets:assetDayOpen', 'assets:data.priceChangeWeek': 'assets:assetWeekOpen',
  'orderBooks:data.priceChangeDay': 'orderBooks:orderBookDayOpen' };

/**
 * Daily opens: each side's stored change must be exactly what its own refresh at P computed: percentChange of the open
 * its own DAY rows gave that refresh (reconstructed above), or the current price where none did, against the price at P
 * (createAssetDocuments :11145, createOrderBookDocuments :11944). Both refreshes read one state at P, so one price must
 * explain both sides: the close of a BLOCK sample at P where either sampled; else the asset's price; a book's price
 * where it has no exact price; else its best levels or, without levels, the day's latest order (ctx.priceCandidates).
 */
export function classifyDerived(ctx, collection, id, privateDoc, referenceDoc, diffs) {
  if (!privateDoc || !referenceDoc) return unexplained('document exists on one side only');
  const fields = DERIVED_FIELDS[collection];
  const disallowed = diffs.filter((diff) => !fields.some((path) => diff.key === fieldKey(...path.split('.'))));
  if (disallowed.length) return unexplained('document differs beyond its derived daily-open fields', { disallowed });
  const timestamp = documentTimestamp(privateDoc);
  if (timestamp === null || timestamp !== documentTimestamp(referenceDoc) || privateDoc.blockHeight !== ctx.P || referenceDoc.blockHeight !== ctx.P) {
    return unexplained('daily-open fields differ on documents not published at P');
  }
  if (ctx.scheduleUncertain) return null;
  const problem = derivedProblem(ctx, collection, id, privateDoc, referenceDoc, timestamp);
  if (problem.problem) return unexplained(problem.problem, { tried: problem.tried });
  const chosen = problem.chosen;
  const paths = fields.filter((path) => diffs.some((diff) => diff.key === fieldKey(...path.split('.'))));
  const derived = [];
  for (const path of paths) {
    const evidence = chosen.evidence[path];
    const windows = [...new Set([evidence.private, evidence.reference].flatMap((item) => ctx.model.windowsMeetingTime(item.bucket, DAY_SECONDS)))];
    const closing = ctx.model.closing(ctx.P);
    if (!windows.length && closing) windows.push(closing);
    if (!windows.length) return unexplained(`${path} differs although no source meets a catch-up window`, { evidence });
    derived.push({ path, family: DERIVED_FAMILY[`${collection}:${path}`], windows: label(windows), evidence,
      private: valueAt(privateDoc, path), reference: valueAt(referenceDoc, path) });
  }
  return { verdict: 'allowlisted', rule: 'dailyOpen', family: derived.map((item) => item.family).join('+'), window: derived[0].windows, derived };
}

/**
 * Every derived field of both sides (differing or not) must be what that side's refresh at P computed, with one price at P
 * explaining both sides.
 *
 * The private refresh at P ran once, or twice: a restart that backfilled nothing resamples its tip (runStartupMaintenance,
 * chain.ts:3767), and when the first refresh at P had sampled too, the second one read the DAY rows that first
 * publication wrote (the bucket of P as stored, at P's timestamp) and published over it. Which of the two a restart
 * history entails is the engine's (ctx.resampledAtP); the stored value must be the one a surviving history gives, and the
 * surviving histories are narrowed to those (`modes`: false a single refresh, true the second one).
 */
function derivedProblem(ctx, collection, id, privateDoc, referenceDoc, timestamp) {
  const fields = DERIVED_FIELDS[collection];
  const tried = [];
  let chosen = null;
  for (const candidate of ctx.priceCandidates(collection, id, privateDoc)) {
    let first = null;
    const modes = [];
    for (const resampled of ctx.resampledAtP ? [false, true] : [false]) {
      const evidence = {};
      let mismatch = null;
      for (const path of fields) {
        evidence[path] = {};
        for (const [side, document] of [['private', privateDoc], ['reference', referenceDoc]]) {
          const stored = valueAt(document, path);
          const expected = expectedChange(ctx, side, collection, id, timestamp, path, candidate.price, side === 'private' && resampled);
          evidence[path][side] = { stored, open: expected.open, source: expected.source, bucket: expected.bucket, price: candidate.price };
          if (stored !== expected.value && !mismatch) mismatch = `${path} on the ${side} side is ${JSON.stringify(stored)}, but its refresh at P computed ${expected.value}`;
        }
      }
      first ??= mismatch;
      if (!mismatch) modes.push({ resampled, evidence });
    }
    // Only the histories that entail the refresh which computed the stored value survive.
    const live = ctx.resampledAtP ? [...ctx.liveCombos()] : [];
    const entailed = modes.map((mode) => ({ ...mode, combos: live.filter((combo) => ctx.resampledAtP(combo) === mode.resampled) }))
      .filter((mode) => !ctx.resampledAtP || mode.combos.length);
    const mismatch = modes.length && !entailed.length
      ? `the private side holds what ${modes[0].resampled ? 'a second refresh at P (an empty restart there) computed, but no surviving restart history has one'
        : 'a single refresh at P computed, but under every surviving restart history a restart resampled P'}`
      : first;
    tried.push({ ...candidate, mismatch: entailed.length ? null : mismatch });
    if (entailed.length) {
      chosen = { ...candidate, evidence: entailed[0].evidence, combos: entailed.length === modes.length && modes.length === 2 ? null : entailed.flatMap((mode) => mode.combos) };
      break;
    }
  }
  if (!chosen) return { problem: tried[0]?.mismatch ?? 'no price at P is known', tried };
  if (chosen.combos && ctx.resampledAtP) ctx.narrow(chosen.combos);
  return { chosen };
}

/** A core asset or book row both databases hold: its derived fields must still be what each side's refresh computed. */
export function verifySharedDerived(ctx, collection, id, document) {
  const timestamp = documentTimestamp(document);
  if (timestamp === null || document.blockHeight !== ctx.P) return 'a core row both databases hold was not published at P';
  const result = derivedProblem(ctx, collection, id, document, document, timestamp);
  return result.problem ? `the row both databases hold: ${result.problem}` : null;
}

export function classifyBookkeeping(ctx, id, privateDoc, referenceDoc, diffs) {
  if (!privateDoc || !referenceDoc) return unexplained('document exists on one side only');
  if (id === ctx.ids.WORKER_STATUS_DOCUMENT_ID) {
    if (!ctx.parseWorkerStatus(privateDoc) || !ctx.parseWorkerStatus(referenceDoc)) return unexplained('a worker status does not parse as the writer\'s');
    return allow('workerStatus', 'updatesStreams:workerStatus', [{ name: 'run' }]);
  }
  const disallowed = diffs.filter((diff) => diff.key !== fieldKey('timestamp'));
  if (disallowed.length) return unexplained('chainState differs beyond its commit time', { disallowed });
  if (![privateDoc, referenceDoc].every((document) => Number.isSafeInteger(document.timestamp) && document.timestamp > 0)) {
    return unexplained('a chainState commit time is not a positive integer');
  }
  return allow('chainStateCommitTime', 'updatesStreams:chainState', [{ name: 'run' }]);
}

/** The reconciliation marker, classified after the scan: both must be valid published receipts (checked by the engine). */
export function classifyReconciliationMarker({ diffs, recomputed, privateDoc, referenceDoc, valid }) {
  if (!valid.private || !valid.reference) return unexplained('a reconciliation marker is not a valid published receipt at P');
  const allowed = new Set([fieldKey('data', 'generation')]);
  if (recomputed.private === privateDoc?.data?.normalizedRowsSha256 && recomputed.reference === referenceDoc?.data?.normalizedRowsSha256) {
    allowed.add(fieldKey('data', 'normalizedRowsSha256'));
  }
  // The nominator count and the closed-vault digest are optional reads: a writer publishes null when its lookup failed
  // or the archive was not current (chain.ts:12958); each published value is validated on its own side.
  for (const field of ['nominatorCount', 'closedVaultHistorySha256']) {
    const left = privateDoc?.data?.[field], right = referenceDoc?.data?.[field];
    if ((left === null) !== (right === null)) allowed.add(fieldKey('data', field));
  }
  const disallowed = diffs.filter((diff) => !allowed.has(diff.key));
  if (disallowed.length) return unexplained('reconciliation marker differs beyond its generation and its self-consistent core digest', { disallowed, recomputed });
  return allow('reconciliationGeneration', 'updatesStreams:reconciliation', [{ name: 'run' }]);
}
