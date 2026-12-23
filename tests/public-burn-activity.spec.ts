import { describe, expect, it } from 'vitest';
import { observePublicBurnActivity, readPublicBurnActivity } from '../src/public-burn-activity.js';
import { STATS_CURSOR_ID } from '../src/stats-recovery.js';
import type { IndexerDocument } from '../src/repository/types.js';
import { publicXorBurnReceipts } from '../src/worker/chain.js';

const xor = '0x02' + '00'.repeat(31);
const hash = (height: number) => '0x' + height.toString(16).padStart(64, '0');
const cursor = (height: number): IndexerDocument => ({
  collection: 'updatesStreams', id: STATS_CURSOR_ID, blockHeight: height, timestamp: null,
  data: { id: STATS_CURSOR_ID, block: height, hash: hash(height), parentHash: hash(height - 1),
    blockTimestamp: height + 100, entitlementsReady: false, admissionDigest: 'a'.repeat(64) },
});
const burn = (amount: string, extrinsicIndex: number) => ({
  phase: { isApplyExtrinsic: true, asApplyExtrinsic: { toNumber: () => extrinsicIndex } },
  event: { section: 'assets', method: 'Burn', data: { toArray: () => ['actor', xor, amount] } },
});
const tsMarker = JSON.stringify({ app: 'polkaswap', kind: 'tonswap-xor-burn', version: 1 });
const extrinsics = [
  { method: { section: 'assets', method: 'burn' } },
  { method: { section: 'utility', method: 'batchAll', args: [[
    { module: 'assets', method: 'burn', args: { assetId: xor } },
    { module: 'system', method: 'remark', args: { remark: tsMarker } },
  ]] } },
];
const args = (height: number, events: ReturnType<typeof burn>[]): Parameters<typeof publicXorBurnReceipts> =>
  [hash(height), height, height + 100, { block: { extrinsics } }, events, new Map()];

/** Verify exact quantities independently of extrinsic argument amounts and campaign eligibility. */
describe('public finalized burn interval', () => {
  it('counts emitted XOR events and the strictly marked subset across a restart without leaking owners', () => {
    const initial = cursor(101), next = cursor(102), afterRestart = cursor(103);
    observePublicBurnActivity(cursor(100), initial, () => publicXorBurnReceipts(...args(101, [])));
    expect(readPublicBurnActivity(initial)).toMatchObject({ startBlock: 101, burnedXor: '0', burnCount: 0 });
    observePublicBurnActivity(initial, next, () => publicXorBurnReceipts(...args(102, [
      burn('100000000000000000000000000000000000001', 0), burn('12', 1),
    ])));
    observePublicBurnActivity(structuredClone(next), afterRestart,
      () => publicXorBurnReceipts(...args(103, [burn('3', 0)])));
    expect(readPublicBurnActivity(afterRestart)).toEqual({ startBlock: 101, throughBlock: 103, throughTimestamp: 203,
      burnCount: 3, burnedXor: '100000000000000000000.000000000000000016', tonswapCount: 1, tonswapXor: '0.000000000000000012' });
    expect(JSON.stringify(afterRestart)).not.toContain('actor');
  });

  it('rejects malformed or ambiguous events, corrupted totals and a noncontiguous parent', () => {
    const first = cursor(101), ambiguous = cursor(102), resumed = cursor(103), malformed = cursor(104);
    observePublicBurnActivity(cursor(100), first, () => []);
    observePublicBurnActivity(first, ambiguous, () => publicXorBurnReceipts(...args(102, [burn('1', 1), burn('2', 1)])));
    expect(readPublicBurnActivity(ambiguous)).toBeNull();
    observePublicBurnActivity(ambiguous, resumed, () => []);
    expect(readPublicBurnActivity(resumed)).toMatchObject({ startBlock: 103, burnCount: 0 });
    observePublicBurnActivity(resumed, malformed, () => publicXorBurnReceipts(...args(104, [burn('bad', 0)])));
    expect(readPublicBurnActivity(malformed)).toBeNull();
    const precision = args(104, [burn('12', 1)]);
    precision[5].set(xor, { decimals: 17 } as never);
    expect(() => publicXorBurnReceipts(...precision)).toThrow('amounts disagree');
    (resumed.data.publicBurnActivity as Record<string, unknown>).burnCount = 1;
    expect(readPublicBurnActivity(resumed)).toBeNull();
    const gap = cursor(113);
    observePublicBurnActivity(first, gap, () => []);
    expect(readPublicBurnActivity(gap)).toBeNull();
  });
});
