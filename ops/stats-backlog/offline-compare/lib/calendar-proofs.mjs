// A completed HOUR/DAY can be owed by any cache-backed refresh after its successor. A refresh
// qualifies by its witnessed first block OR by the time of its cold 30-day cache. Store both minima
// per subtree to locate a qualifying refresh in logarithmic time, even with irregular timestamps.
import { sortCooperatively } from './cooperative-sort.mjs';

export async function calendarProofs(cache, blockTimestamp, cooperate, retain) {
  const heights = [];
  for (const [height, row] of cache) {
    await cooperate();
    if (row.proof) { heights.push(height); retain(16); }
  }
  await sortCooperatively(heights, (a, b) => a - b, cooperate, retain);
  let size = 1;
  while (size < heights.length) size *= 2;
  const bytes = size * 32;
  retain(bytes);
  const minBlock = new Float64Array(size * 2), minTime = new Float64Array(size * 2);
  for (let i = 0; i < size; ++i) {
    await cooperate();
    const height = heights[i];
    minBlock[size + i] = height === undefined ? Infinity : cache.get(height).from;
    const time = height === undefined ? NaN : blockTimestamp(height);
    minTime[size + i] = Number.isFinite(time) ? time : Infinity;
  }
  for (let i = size - 1; i > 0; --i) {
    await cooperate();
    minBlock[i] = Math.min(minBlock[2*i], minBlock[2*i + 1]);
    minTime[i] = Math.min(minTime[2*i], minTime[2*i + 1]);
  }
  const first = (successor, preceding, latestColdTime) => {
    function visit(node, lo, hi) {
      if (lo >= heights.length || heights[Math.min(hi, heights.length) - 1] < successor ||
          !(minBlock[node] <= preceding || minTime[node] <= latestColdTime)) return undefined;
      if (hi - lo === 1) return heights[lo];
      const mid = (lo + hi) / 2;
      return visit(2*node, lo, mid) ?? visit(2*node + 1, mid, hi);
    }
    return visit(1, 0, size);
  };
  return { first, bytes: bytes + heights.length * 16 };
}

// A fresh full network row can be re-encoded by a subsequent changing seal. Search the
// eligible refreshes by height and timestamp, including the process-local first historical
// HOUR/DAY seal. A proof at the candidate itself permits the write; only earlier proofs exclude it.
// A MONTH seal always needs a block older than the 30 days before its refresh, which is all a cold load reads
// (loadAnalyticsInputDocuments, chain.ts:10314). A cache kept since an earlier refresh of the same process can still hold
// it (`warm`; trimRollingNetworkInputCache :10748 keeps it until older blocks outnumber the 30 days). A refresh that
// streamed dropped that cache (:10839).
export async function changingSeals(sampling, cache, earlier, blockTimestamp, month, cooperate, retain, eligible) {
  const heights = [], times = [], proofs = [], proofTimes = [], breaks = [];
  let bytes = 0, monotone = true;
  const charge = (n) => { retain(n); bytes += n; };
  for (const height of sampling.keys()) {
    await cooperate();
    if (!cache.get(height)?.streaming && (!eligible || await eligible(height))) { heights.push(height); charge(32); }
    else { breaks.push(height); charge(16); }
  }
  for (const [height, item] of cache) {
    await cooperate();
    if (item.proof) { proofs.push(height); charge(32); }
  }
  if (earlier !== -Infinity) { proofs.push(earlier); charge(32); }
  for (const [positions, timestamps] of [[heights, times], [proofs, proofTimes]]) {
    await sortCooperatively(positions, (a, b) => a - b, cooperate, retain);
    for (const height of positions) {
      await cooperate();
      const time = blockTimestamp(height);
      if (!Number.isSafeInteger(time) || time < timestamps.at(-1)) monotone = false;
      timestamps.push(time);
    }
  }
  await sortCooperatively(breaks, (a, b) => a - b, cooperate, retain);
  const lower = (values, target) => {
    let low = 0, high = values.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (values[mid] < target) low = mid + 1;
      else high = mid;
    }
    return low;
  };
  // The farthest reach a warm cache can have at one refresh: the cold load of the first refresh after the last one known
  // to have had no cache, within its process. Before the first such refresh of a process that started at no named
  // restart, the cold load can predate every retained row: its reach is unknown, and nothing excludes the seal.
  const warmReach = (at, restarts, precedingTime) => {
    const process = Math.max(-Infinity, ...restarts.filter((restart) => restart <= heights[at]));
    const lost = breaks[lower(breaks, heights[at]) - 1] ?? -Infinity;
    if (process === -Infinity && lost === -Infinity) return true;
    return precedingTime >= times[lower(heights, Math.max(process, lost + 1))] - month;
  };
  let size = 1;
  while (size < heights.length) size *= 2;
  charge(size * 16);
  const minimum = new Float64Array(size * 2);
  for (let i = 0; i < size; i++) {
    await cooperate();
    const from = cache.get(heights[i])?.from;
    minimum[size + i] = Number.isFinite(from) ? from : Infinity;
  }
  for (let i = size - 1; i > 0; i--) {
    await cooperate();
    minimum[i] = Math.min(minimum[2 * i], minimum[2 * i + 1]);
  }

  async function permits({ start, closing, restarts, before, precedingTime, end, width, historical, warm = false, through = Infinity }) {
    // Irregular or damaged timestamps cannot be bisected. Preserve each original time
    // comparison here, including its NaN behaviour, and continue checking memory inside both folds.
    if (!monotone) {
      const firstProof = new Map();
      const processAt = (at) => Math.max(-Infinity, ...restarts.filter((restart) => restart <= at));
      for (let i = 0; i < proofs.length; i++) {
        await cooperate();
        const process = processAt(proofs[i]);
        if (!firstProof.has(process) && proofTimes[i] >= end) firstProof.set(process, proofs[i]);
      }
      for (let i = 0; i < heights.length; i++) {
        await cooperate();
        const at = heights[i], time = times[i];
        if (at > through || (at < start && !closing.includes(at))) continue;
        if (time < end || !(before >= cache.get(at)?.from || precedingTime >= time - month ||
            (warm && time < end + width && warmReach(i, restarts, precedingTime)))) continue;
        if (time < end + width || (historical && !(firstProof.get(processAt(at)) < at))) return true;
      }
      return false;
    }

    const first = lower(times, end), nextBucket = lower(times, end + width);
    const reaches = (lo, hi) => {
      if (lo >= hi) return false;
      // Earliest time is the shallowest cold window. Otherwise any cached predecessor suffices.
      if (precedingTime >= times[lo] - month) return true;
      for (lo += size, hi += size; lo < hi; lo = Math.floor(lo / 2), hi = Math.floor(hi / 2)) {
        if (lo % 2 && minimum[lo++] <= before) return true;
        if (hi % 2 && minimum[--hi] <= before) return true;
      }
      return false;
    };
    const earliestProof = lower(proofTimes, end);
    const processStarts = [-Infinity, ...restarts.toSorted((a, b) => a - b)];
    // The preceding bucket can be resealed in any process. Beyond it an HOUR/DAY
    // candidate must precede or coincide with its process's first cache proof for this bucket.
    const available = (lo, hi) => {
      lo = Math.max(lo, first);
      if (reaches(lo, Math.min(hi, nextBucket))) return true;
      // A later refresh of one process has no farther reach than an earlier one, nor has a later process.
      if (warm && lo < Math.min(hi, nextBucket) && warmReach(lo, restarts, precedingTime)) return true;
      if (!historical || hi <= nextBucket) return false;
      for (let i = 0; i < processStarts.length; i++) {
        const from = processStarts[i], to = processStarts[i + 1] ?? Infinity;
        const firstProof = proofs[Math.max(earliestProof, lower(proofs, from))] ?? Infinity;
        const left = Math.max(lo, nextBucket, lower(heights, from));
        const right = Math.min(hi, lower(heights, Math.min(to, firstProof + 1)));
        if (reaches(left, right)) return true;
      }
      return false;
    };
    if (available(lower(heights, start), lower(heights, through + 1))) return true;
    for (const height of closing) {
      const at = lower(heights, height);
      if (height <= through && height < start && heights[at] === height && available(at, at + 1)) return true;
    }
    return false;
  }
  // Earliest cache-compatible refresh in one process. Sharing this witness between rows lets
  // the caller check every calendar that same cache would have completed.
  async function first(options) {
    let lo = lower(heights, options.start), hi = lower(heights, options.through + 1);
    if (lo === hi || !await permits(options)) return undefined;
    while (lo + 1 < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (await permits({ ...options, through: heights[mid - 1] })) hi = mid;
      else lo = mid;
    }
    return heights[lo];
  }
  return { permits, first, dispose() { retain(-bytes); } };
}
