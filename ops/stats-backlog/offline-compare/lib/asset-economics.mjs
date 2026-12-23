// Rolling asset and pool aggregates from the immutable history read by ChainIndexer.buildAnalytics (chain.ts:10893–10997).
import { sortCooperatively } from './cooperative-sort.mjs';
import { decimalStringToScaled, scaledToString, SNAPSHOT_WINDOW_SECONDS } from './allowlist.mjs';

const ASSET_FIELDS = ['mint', 'burn', 'volume.amount', 'volume.amountUSD'];
const POOL_FIELDS = ['baseAssetVolume', 'targetAssetVolume', 'chameleonAssetVolume', 'volumeUSD'];
const zeros = () => [0n, 0n, 0n, 0n];

/** codecToBigInt on retained JSON and the successive remainder shares in extractXorFeeBurn (:976, :1132, :6627). */
export function xorFeeBurn(value) {
  while (value && typeof value === 'object' && 'inner' in value) value = value.inner;
  const text = String(value ?? '0').replace(/,/g, '');
  const fee = typeof value === 'number' ? BigInt(Math.trunc(value)) : BigInt(text === '[object Object]' || !text ? '0' : text);
  if (fee <= 0n) return 0n;
  const afterReferrer = fee - fee * 10n / 85n;
  const xorAndKusd = afterReferrer - afterReferrer * 50n / 75n;
  return xorAndKusd - xorAndKusd * 5n / 25n;
}

const firstWhere = (checks, predicate) => {
  let low = 0, high = checks.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (predicate(checks[middle])) high = middle;
    else low = middle + 1;
  }
  return low;
};

/** Chart rows stream before history. A history element contributes to a contiguous range of last samples per asset
 * and window. Accumulate at the two ends, then fold once; memory follows the checked samples, not the history size. */
export class AssetEconomics {
  constructor(xorId, cooperate = () => {}, retain = () => {}, collection = 'assetSnapshots') {
    Object.assign(this, { xorId, cooperate, retain, collection });
    this.bytes = 0;
    this.checks = new Map();
    this.from = Infinity;
    this.count = 0;
    this.histories = 0;
  }
  charge(bytes) {
    this.retain(bytes);
    this.bytes += bytes;
  }
  watch(assetId, type, height, timestamp, side, id, data, envelopeBytes = 0) {
    let windows = this.checks.get(assetId);
    if (!windows) {
      this.charge(128 + assetId.length * 2);
      this.checks.set(assetId, windows = new Map());
    }
    let checks = windows.get(type);
    if (!checks) {
      this.charge(96);
      windows.set(type, checks = []);
    }
    const values = this.collection === 'poolSnapshots' ? POOL_FIELDS.map(field => data[field])
      : [data.mint, data.burn, data.volume?.amount, data.volume?.amountUSD];
    const textBytes = values.reduce((total, field) => total + (typeof field === 'string' ? field.length * 2 : 0), 0);
    // A malformed stored field can itself retain a decoded object; cover those with its whole envelope.
    const malformedBytes = values.some(field => field !== null && typeof field === 'object') ? envelopeBytes * 4 : 0;
    this.charge(352 + id.length * 2 + textBytes + malformedBytes);
    checks.push({ height, timestamp, side, id, values, delta: zeros() });
    // The indexed history query covers a month before the writer applies each event's payload timestamp.
    this.from = Math.min(this.from, timestamp - (this.collection === 'poolSnapshots' ? SNAPSHOT_WINDOW_SECONDS.MONTH : SNAPSHOT_WINDOW_SECONDS[type]));
    this.count++;
  }
  async prepare() {
    for (const windows of this.checks.values()) {
      for (const checks of windows.values()) {
        await sortCooperatively(checks, (a, b) => a.height - b.height, this.cooperate, this.retain);
        for (let i = 1; i < checks.length; i++) {
          await this.cooperate();
          if (checks[i].timestamp < checks[i - 1].timestamp ||
              (checks[i].height === checks[i - 1].height && checks[i].timestamp !== checks[i - 1].timestamp)) {
            throw new Error('asset sample heights do not have one nondecreasing block timeline');
          }
        }
      }
    }
  }
  async history(row) {
    if (!Number.isSafeInteger(row.timestamp) || row.timestamp < this.from || !Number.isSafeInteger(row.blockHeight)) return;
    // An invalid timeline is reported for every affected input. Reuse its failed validation too.
    this.preparation ??= this.prepare();
    await this.preparation;
    this.histories++;
    const data = row.data.data ?? {};
    const eventTime = Number(row.data.timestamp ?? row.timestamp);
    if (!Number.isFinite(eventTime)) return;
    // The watch charge covers four 256-bit accumulators. Very large, possibly malformed inputs still
    // have to consume the logical budget, and cancellation can shrink the retained limbs again.
    const limit = 1n << 256n;
    const excessBytes = value => value < limit && value > -limit ? 0 : Math.ceil(value.toString(16).length / 2) - 32;
    const addDelta = (check, field, amount) => {
      const before = check.delta[field], after = before + amount;
      const growth = excessBytes(after) - excessBytes(before);
      if (growth) this.charge(growth);
      check.delta[field] = after;
    };
    const add = (assetId, field, amount) => {
      const windows = this.checks.get(String(assetId));
      if (!windows || !amount) return;
      for (const [type, checks] of windows) {
        const start = firstWhere(checks, check => check.height >= row.blockHeight && check.timestamp >= row.timestamp);
        // The query reads a month by envelope position; the writer then applies the row's own event time to each width.
        const endTime = Math.min(row.timestamp + SNAPSHOT_WINDOW_SECONDS.MONTH, eventTime + SNAPSHOT_WINDOW_SECONDS[type]);
        const end = firstWhere(checks, check => check.timestamp > endTime);
        if (start < end) {
          addDelta(checks[start], field, amount);
          if (end < checks.length) addDelta(checks[end], field, -amount);
        }
      }
    };
    if (this.collection === 'poolSnapshots') {
      // poolIdForAssets preserves the direction of the movement. A movement in the other
      // direction does not update this pool. The writer filters by the pool inventory at the sample.
      const pool = `${data.baseAssetId ?? ''}-${data.targetAssetId ?? ''}`;
      if (this.checks.has(pool)) {
        add(pool, 0, decimalStringToScaled(data.baseAssetAmount ?? data.amount));
        add(pool, 1, decimalStringToScaled(data.targetAssetAmount));
        add(pool, 3, historyVolumeUSD(data));
      }
      return;
    }
    const { module, method } = row.data;
    if (!(module === 'bridgeProxy' && method === 'mint' && row.id.endsWith('-mint'))) {
      // Canonical SORA v2 XOR has 18 decimals, so its codec atoms are already natural fixed-18 amounts.
      add(this.xorId, 1, xorFeeBurn(row.data.networkFee));
    }
    if (module === 'assets' && (method === 'mint' || method === 'burn')) {
      add(data.assetId ?? '', method === 'mint' ? 0 : 1, decimalStringToScaled(data.amount ?? '0'));
    }
    if (String(data.baseAssetId ?? '')) {
      add(data.baseAssetId, 2, decimalStringToScaled(data.baseAssetAmount ?? data.amount));
      add(data.baseAssetId, 3, decimalStringToScaled(data.baseAssetAmountUSD ?? data.amountUSD));
    }
    if (String(data.targetAssetId ?? '')) {
      add(data.targetAssetId, 2, decimalStringToScaled(data.targetAssetAmount));
      add(data.targetAssetId, 3, decimalStringToScaled(data.targetAssetAmountUSD ?? data.amountUSD));
    }
  }
  *results(complete = true) {
    // An unreadable input already fails the comparison. Partial sums cannot establish additional chart mismatches.
    if (!complete) {
      this.checks.clear();
      this.charge(-this.bytes);
      return;
    }
    for (const windows of this.checks.values()) {
      for (const checks of windows.values()) {
        const sums = zeros();
        for (const check of checks) {
          const problems = [];
          for (const [index, field] of (this.collection === 'poolSnapshots' ? POOL_FIELDS : ASSET_FIELDS).entries()) {
            sums[index] += check.delta[index];
            const expected = scaledToString(sums[index], index === 3 ? 8 : 10);
            if (check.values[index] !== expected) problems.push({ field, expected, actual: check.values[index] });
          }
          yield { check, problems };
        }
      }
    }
    this.checks.clear();
    this.charge(-this.bytes);
  }
}

// extractVolumeUSD (chain.ts:8246) reads the largest matching top-level field.
// In particular exchangeVolumeUSD and nested amounts are not pool or core analytics inputs.
function historyVolumeUSD(data) {
  let max = 0n;
  if (data && typeof data === 'object') for (const [key, value] of Object.entries(data)) {
    const lower = key.toLowerCase();
    if (lower.endsWith('amountusd') || ['volumeusd', 'collateralusd', 'collateralreinvestedusd'].includes(lower)) {
      const amount = decimalStringToScaled(value);
      if (amount > max) max = amount;
    }
  }
  return max;
}

/** The core's independent per-asset day/week totals. collectAssets (:1526) visits the whole payload
 * and counts each matching asset only once, even when it appears in both legs or nested call data. */
export function addCoreVolume(totals, row, height, timestamp) {
  if (totals.size === 0 || !Number.isSafeInteger(row.timestamp) || row.timestamp < timestamp - SNAPSHOT_WINDOW_SECONDS.MONTH ||
      row.timestamp > timestamp || !Number.isSafeInteger(row.blockHeight) || row.blockHeight > height) return;
  const eventTime = Number(row.data.timestamp ?? row.timestamp);
  const day = eventTime >= timestamp - 86_400, week = eventTime >= timestamp - 7 * 86_400;
  if (!week) return;
  const data = row.data.data;
  const amount = historyVolumeUSD(data);
  if (!amount) return;
  const assets = new Set();
  const collect = value => {
    if (typeof value === 'string' && value.startsWith('0x') && value.length >= 66 && totals.has(value)) assets.add(value);
    else if (value && typeof value === 'object') for (const child of Object.values(value)) collect(child);
  };
  collect(data);
  for (const id of assets) {
    const total = totals.get(id);
    if (day) total.day += amount;
    total.week += amount;
  }
}

/** createAssetDocuments (:11145) divides the unrounded daily volume by the unrounded USD liquidity,
 * using the same fixed-18 truncation after converting the reserves and after multiplying by the exact mark. */
export function coreVolumeFields({ day, week }, reserve, decimals, price) {
  const scale = 10n ** 18n;
  const natural = reserve * scale / 10n ** BigInt(decimals);
  const liquidityUSD = natural * decimalStringToScaled(price) / scale;
  return { volumeDayUSD: scaledToString(day, 8), volumeWeekUSD: scaledToString(week, 8),
    velocity: liquidityUSD === 0n ? 0 : Number(day * scale / liquidityUSD) / 10 ** 18 };
}
