import { describe, expect, it } from 'vitest';
// @ts-expect-error -- plain ESM module of the offline comparator
import { BlockFlowRanges } from '../lib/rolling-horizon.mjs';

const counts = ['accounts', 'transactions', 'swaps', 'bridgeIncomingTransactions', 'bridgeOutgoingTransactions'] as const;
const row = (height: number) => ({ timestamp: height * 6, accounts: 2, transactions: height % 3, fees: BigInt(height),
  volumeUSD: 10n ** 36n + BigInt(height), swaps: 1, bridgeIncomingTransactions: 0, bridgeOutgoingTransactions: 1 });
type Block = ReturnType<typeof row>;

// Direct translation of the writer comparison's original backwards fold, including timestamp ties and gaps.
function backwards(get: (height: number) => Block | null, through: number, cutoff: number) {
  const total = { accounts: 0, transactions: 0, fees: 0n, volumeUSD: 0n, swaps: 0, bridgeIncomingTransactions: 0, bridgeOutgoingTransactions: 0 };
  for (let height = through; ; height--) {
    const item = get(height);
    if (!item || item.timestamp < cutoff) return { total, first: height + 1, incomplete: !item };
    counts.forEach(field => { total[field] += item[field]; });
    total.fees += item.fees;
    total.volumeUSD += item.volumeUSD;
  }
}

describe('BLOCK range sums for rolling and calendar checks', () => {
  it('reuses aligned ranges across moving inclusive cutoffs and releases their charge', async () => {
    const get = (height: number) => height < 0 ? null : row(height);
    let reads = 0, checks = 0, bytes = 0;
    const ranges = new BlockFlowRanges((height: number) => { reads++; return get(height); }, () => { checks++; },
      (delta: number) => { bytes += delta; });
    expect(await ranges.sum(8191, 0)).toEqual(backwards(get, 8191, 0));
    expect(checks).toBeGreaterThan(8192);
    expect(bytes).toBeGreaterThan(0);
    reads = 0;
    for (const [height, cutoff] of [[8186, 127 * 6], [8001, 64 * 6 + 1], [7000, 3], [8191, 4096 * 6], [8191, 8191 * 6]]) {
      expect(await ranges.sum(height!, cutoff!)).toEqual(backwards(get, height!, cutoff!));
    }
    expect(reads).toBeLessThan(5 * 130);
    ranges.clear();
    expect(bytes).toBe(0);
  });

  it('does not regroup an integer range into a fractional running total', async () => {
    const get = (h: number) => h < 0 ? null : {
      ...row(h), transactions: h === 64 ? 0.5 : h === 63 ? 2 ** 52 : h === 62 ? 1 : 0,
    };
    const ranges = new BlockFlowRanges(get, () => {}, () => {});
    await ranges.sum(63, 0); // This group on its own has an exactly representable integer sum.
    expect(await ranges.sum(64, 0)).toEqual(backwards(get, 64, 0));
  });

  it('keeps descending addition and the original stopping row for unsafe counts, time reversals and missing blocks', async () => {
    const get = (h: number) => {
      if (h < 0 || h === 414) return null;
      const item = row(h);
      if (h === 631) item.timestamp = 5;
      if (h === 765) item.transactions = Number.MAX_SAFE_INTEGER;
      if (h === 800) item.transactions = -1.5;
      return item;
    };
    const ranges = new BlockFlowRanges(get, () => {}, () => {});
    for (const [height, cutoff] of [[1023, 0], [1023, 6], [820, 0], [512, 6], [414, 0], [400, 0], [767, 750 * 6]]) {
      expect(await ranges.sum(height!, cutoff!)).toEqual(backwards(get, height!, cutoff!));
    }
  });
});
