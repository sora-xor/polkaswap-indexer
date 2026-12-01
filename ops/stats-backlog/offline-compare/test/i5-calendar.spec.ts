import { expect, it } from 'vitest';
// @ts-expect-error -- plain ESM module of the offline comparator
import { changingSeals } from '../lib/calendar-proofs.mjs';

// A previous ordinary bucket may be sealed in every process. For older HOUR/DAY buckets only the
// first cache-backed historical pass of that process can change the stored calendar.
it('finds the same changing seals as enumerating the retained refreshes', async () => {
  const heights = [3, 6, 10, 14, 15, 41, 43, 49, 50, 60, 66, 70, 75];
  const sampling = new Map(heights.map(h => [h, {}]));
  const cache = new Map<number, { from?: number; proof?: boolean; streaming?: boolean }>([
    [3, { streaming: true }], [10, { proof: true, from: 1 }], [15, { streaming: true }],
    [40, { proof: true, from: 20 }], [50, { proof: true, from: 13 }], [75, { proof: true, from: 32 }],
  ]);
  for (const time of [(h: number) => Math.floor(h / 3) * 6, (h: number) => h === 10 ? NaN : h === 60 ? 20 : h * 2]) {
    let charged = 0;
    const lookup = await changingSeals(sampling, cache, 1, time, 30, () => {}, (n: number) => { charged += n; });
    let mismatch;
    for (const end of [2, 10, 26, 70, 96, 135, 180]) for (const start of [1, 12, 47, 63, 99]) {
      for (const historical of [true, false]) for (const before of [0, 15, 35]) for (const closing of [[], [10], [49, 66]]) {
        for (const restarts of [[], [14, 43], [50], [70, 3, 66]]) {
          const precedingTime = time(before);
          const expected = heights.some(h => {
            const at = time(h), previous = Math.max(-Infinity, ...restarts.filter(restart => restart <= h));
            return (h >= start || closing.includes(h)) && !(at < end) && !cache.get(h)?.streaming &&
              (before >= (cache.get(h)?.from ?? Infinity) || precedingTime >= at - 30) &&
              (at < end + 12 || (historical && ![1, 10, 40, 50, 75].some(p => p >= previous && p < h && time(p) >= end)));
          });
          const actual = await lookup.permits({ start, closing, restarts, before, precedingTime, end, width: 12, historical });
          if (actual !== expected) mismatch ??= { start, closing, restarts, before, end, historical, actual, expected };
        }
      }
    }
    expect(mismatch).toBeUndefined();
    expect(charged).toBeGreaterThan(0);
    lookup.dispose();
    expect(charged).toBe(0);
  }
});

it('identifies the first changing seal within the lifetime of one restart', async () => {
  const heights = [12, 16, 18, 20, 30, 40, 50];
  const cache = new Map([[12, { streaming: true }], [30, { proof: true, from: 7 }]]);
  const index = await changingSeals(new Map(heights.map(height => [height, {}])), cache, -Infinity, (h: number) => h, 30, () => {}, () => {});
  const options = { closing: [], restarts: [12, 40], end: 12, width: 4, historical: true, before: 9, precedingTime: 9 };
  expect(await index.first({ ...options, start: 12, through: 15 })).toBeUndefined();
  expect(await index.first({ ...options, start: 12, through: 30 })).toBe(16);
  expect(await index.first({ ...options, start: 18, through: 39 })).toBe(18);
  expect(await index.first({ ...options, start: 31, through: 39 })).toBeUndefined();
  expect(await index.first({ ...options, start: 40, through: 50 })).toBeUndefined(); // predecessor fell outside the cold cache
  expect(await index.first({ ...options, start: 40, through: 50, before: 10, precedingTime: 10 })).toBe(40);
  expect(await index.first({ ...options, start: 12, through: 50, historical: false })).toBeUndefined();
  index.dispose();
  // The first refresh could seal the HOUR on its own, but an unsealed previous DEFAULT
  // excludes that cache. A later refresh in the same process can still explain the HOUR.
  const compatible = await changingSeals(new Map(heights.map(h => [h, {}])), cache, -Infinity, (h: number) => h, 30, () => {}, () => {}, (h: number) => h !== 16);
  expect(await compatible.first({ ...options, start: 12, through: 30 })).toBe(18);
  compatible.dispose();
});

// A MONTH seal's block lies beyond every cold load of its refresh: only a cache loaded before and kept by each refresh
// since holds it. Cold reach 30; the cache is lost at 14 and 43 (they streamed), and the processes of `restarts` start cold.
it('bounds a kept cache by the process and the last refresh that lost it', async () => {
  const heights = [3, 6, 10, 14, 15, 41, 43, 49, 50, 60, 66, 70, 75], lost = [14, 43];
  const cache = new Map(lost.map((height) => [height, { streaming: true }]));
  for (const time of [(h: number) => h * 2, (h: number) => (h === 60 ? 20 : h * 2)]) {
    const index = await changingSeals(new Map(heights.map((h) => [h, {}])), cache, -Infinity, time, 30, () => {}, () => {});
    let mismatch, permitted = 0, refused = 0;
    for (const end of [4, 10, 26, 70, 96, 135]) for (const start of [1, 12, 47, 63]) for (const restarts of [[], [6], [49], [15, 66]]) {
      for (const precedingTime of [-30, 0, 11, 52, 68, 95]) for (const through of [Infinity, 50]) {
        const expected = heights.some((h) => {
          if (h < start || h > through || lost.includes(h) || time(h) < end || time(h) >= end + 40) return false;
          const process = Math.max(-Infinity, ...restarts.filter((restart) => restart <= h));
          const gone = Math.max(-Infinity, ...lost.filter((item) => item < h));
          if (precedingTime >= time(h) - 30 || (process === -Infinity && gone === -Infinity)) return true;
          const loaded = heights.filter((item) => !lost.includes(item) && item >= process && item > gone)[0]!;
          return precedingTime >= time(loaded) - 30;
        });
        const options = { start, through, closing: [], restarts, before: -1, precedingTime, end, width: 40, historical: false };
        const actual = await index.permits({ ...options, warm: true });
        if (actual !== expected) mismatch ??= { start, through, restarts, precedingTime, end, actual, expected };
        // Without a kept cache the same seal needs the 30 days of its own refresh.
        if (actual && !await index.permits(options)) permitted++;
        if (!actual) refused++;
      }
    }
    expect(mismatch).toBeUndefined();
    expect(permitted).toBeGreaterThan(0);
    expect(refused).toBeGreaterThan(0);
    index.dispose();
  }
});
