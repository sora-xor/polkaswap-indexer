import { expect, it } from 'vitest';
import { compareDatabases, comparisonMemory } from '../lib/engine.mjs';
import { calendarProofs } from '../lib/calendar-proofs.mjs';

it('charges concurrent live allocations and preserves the peak across releases', () => {
  const budget = comparisonMemory({ maxRetainedBytes: 100 });
  budget.retain(80);
  budget.retain(-60);
  budget.retain(70);
  expect(budget.snapshot()).toMatchObject({ retainedBytes: 90, currentRetainedBytes: 90 });
  expect(() => budget.retain(11)).toThrow(expect.objectContaining({ code: 'too-many-differences' }));
  expect(budget.snapshot().retainedBytes).toBe(101);
});

it('preserves the exceeded heap cap on a controlled comparison stop', async () => {
  await expect(compareDatabases({ heapCapBytes: 1 })).rejects.toMatchObject({
    code: 'memory-limit', timing: { keysScanned: 0, memory: { heapCapBytes: 1, checks: 2 } },
  });
});

it('finds precisely the owed historical buckets with irregular cache bounds and timestamps', async () => {
  const cache = new Map<number, { from: number; proof: boolean }>();
  const time = (height: number) => height % 7 === 0 ? NaN : (height * 7) % 23;
  for (let i = 0; i < 100; i++) {
    const height = i * 37 % 100;
    cache.set(height, { from: height * 11 % 30, proof: height % 3 === 0 });
  }
  const index = await calendarProofs(cache, time, () => {}, () => {});
  for (const start of [0, 7, 17, 88, 101]) for (const before of [-1, 0, 2, 12]) for (const latest of [NaN, -1, 0, 5, 18]) {
    const matches = Array.from(cache).filter(([h, c]) => c.proof && h >= start && (c.from <= before || time(h) <= latest));
    expect(index.first(start, before, latest)).toBe(matches.length ? Math.min(...matches.map(([h]) => h)) : undefined);
  }
});
