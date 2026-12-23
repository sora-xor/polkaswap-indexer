import { sortCooperatively } from './cooperative-sort.mjs';

// initializeNetworkBackfillWindows (chain.ts:5101) uses the typed timestamp index for its boundary and the typed
// height index for the latest row and interior. Validate the common height range once, then seek each cutoff's
// boundary and tie group as needed. Only defects, not all index entries, need to survive the range walk.
export async function indexedHorizon({ side, release, from, through, blockTimestamp, firstHeightFrom, retain, yieldCheck, evidence }) {
  const collection = 'networkSnapshots', prefix = ['x', collection];
  const typed = (code) => [...prefix, code, 'BLOCK'];
  const order = (n) => {
    const row = { collection, id: 'bound', timestamp: n, blockHeight: n, data: { type: 'BLOCK' } };
    return release.rocksCompactIndexKeysForDocument(row).find((parts) => parts[2] === 'y-b')[4];
  };
  let chargedBytes = 0;
  const charge = bytes => { retain(bytes); chargedBytes += bytes; };
  const defects = [];
  let byLow;
  const defect = (low, high, reason) => {
    charge(120 + reason.length * 2);
    defects.push({ low, high, reason, maxHigh: high });
  };
  const ownerAt = (height) => {
    const id = `block-${height}`;
    const value = side.reader.get(side.key(['d', collection, id]));
    if (value === null) return null;
    try { return side.decode(collection, id, value); } catch { return null; }
  };
  const validValue = (value) => {
    try { return release.unpack(value) === 1; } catch { return false; }
  };
  const positioned = (row, height, time) => row?.blockHeight === height && row.data?.id === `block-${height}` &&
    row.data.type === 'BLOCK' && Number.isSafeInteger(time) && time > 0 && row.timestamp === time && row.data.timestamp === time;
  let expected = from + 1;
  if (expected <= through) {
    const prefix = typed('y-b');
    for (const entry of side.reader.scan({ start: side.key([...prefix, order(expected)]),
      end: side.key([...prefix, order(through), Buffer.from([0xff])]), endInclusive: true })) {
      const parts = release.fromBufferKey(entry.key);
      evidence.heightEntries += 1;
      const height = Number(String(parts[4]).split(':')[2]);
      if (!Number.isSafeInteger(height) || height < from + 1 || height > through) {
        defect(Math.max(from + 1, expected - 1), Math.min(through, expected), 'the BLOCK height index has a malformed ordering key');
      } else {
        if (height > expected) defect(expected, height - 1, `the BLOCK height index skips block-${expected}`);
        const key = side.key([...prefix, order(height), `block-${height}`]);
        if (!entry.key.equals(key) || !validValue(entry.value) || !positioned(ownerAt(height), height, blockTimestamp(height))) {
          defect(height, height, `the BLOCK height index entry for block-${height} has a wrong key, value or document`);
        }
        expected = Math.max(expected, height + 1);
      }
      await yieldCheck();
    }
    if (expected <= through) defect(expected, through, `the BLOCK height index skips block-${expected}`);
  }

  const boundaries = new Map();
  let boundaryBytes = 0;
  const boundary = async (cutoff, last) => {
    if (boundaries.has(cutoff)) return boundaries.get(cutoff);
    evidence.boundaryQueries += 1;
    const prefix = typed('y-t');
    const first = side.reader.page({ start: side.key(prefix), end: side.key([...prefix, order(cutoff)]), reverse: true, limit: 1 }).rows[0];
    const lastBefore = firstHeightFrom(cutoff) - 1, time = blockTimestamp(lastBefore);
    const failure = `the BLOCK timestamp index lacks its canonical boundary or tie group before ${cutoff}`;
    let problem = failure;
    if (first && Number.isSafeInteger(time) && time > 0 && time < cutoff) {
      const timestampKey = order(time);
      if (release.fromBufferKey(first.key)[4] === timestampKey) {
        // A lexical ID tie (block-9, block-10, ...) is not numeric height order. Match every row in the tie
        // exactly once, then take the greatest height as the writer does.
        const firstTied = firstHeightFrom(time);
        let count = 0, maximum = -1, valid = true;
        for (const entry of side.reader.scan({ start: side.key([...prefix, timestampKey]),
          end: side.key([...prefix, timestampKey, Buffer.from([0xff])]), endInclusive: true })) {
          evidence.boundaryTieEntries += 1;
          const parts = release.fromBufferKey(entry.key), id = parts.at(-1);
          const height = typeof id === 'string' && /^block-(0|[1-9][0-9]*)$/.test(id) ? Number(id.slice(6)) : NaN;
          if (!Number.isSafeInteger(height) || height < firstTied || height > lastBefore || height > last || !validValue(entry.value) ||
              !entry.key.equals(side.key([...prefix, timestampKey, id])) || !positioned(ownerAt(height), height, time)) { valid = false; break; }
          maximum = Math.max(maximum, height);
          count += 1;
          await yieldCheck();
        }
        if (valid && maximum === lastBefore && count === lastBefore - firstTied + 1) problem = null;
      }
    }
    if (boundaries.size === 1024) { // A restart may probe many starts. Reuse recent boundaries.
      boundaries.clear();
      charge(-boundaryBytes);
      boundaryBytes = 0;
    }
    const bytes = 96 + (problem?.length ?? 0) * 2;
    charge(bytes);
    boundaryBytes += bytes;
    boundaries.set(cutoff, problem);
    return problem;
  };
  const check = async (start, cutoff, exact = true) => {
    const last = start - 1;
    const problem = await boundary(cutoff, last);
    if (problem || !defects.length) return problem;
    const first = firstHeightFrom(cutoff);
    if (exact) {
      // The session receipt reports the first defect in index traversal order.
      for (const { low, high, reason } of defects) {
        if (low <= last && high >= first) return reason;
        await yieldCheck();
      }
      return null;
    }
    // A restart candidate needs only eligibility. In low-height order, the first prefix reaching
    // "first" ends at an actual intersecting defect exactly when that defect starts by "last".
    if (!byLow) {
      charge(64 + defects.length * 8);
      byLow = new Array(defects.length);
      for (let i = 0; i < defects.length; i++) { byLow[i] = defects[i]; await yieldCheck(); }
      await sortCooperatively(byLow, (a, b) => a.low - b.low, yieldCheck, retain);
      let high = -Infinity;
      for (const defect of byLow) {
        defect.maxHigh = high = Math.max(high, defect.high);
        await yieldCheck();
      }
    }
    let low = 0, high = byLow.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (byLow[middle].maxHigh >= first) high = middle;
      else low = middle + 1;
    }
    return byLow[low]?.low <= last ? byLow[low].reason : null;
  };
  check.dispose = () => { defects.length = 0; byLow = undefined; boundaries.clear(); charge(-chargedBytes); };
  return check;
}

// Totals of complete aligned groups of 64 BLOCKs. Adjacent sibling groups combine into progressively
// larger ranges. A query still walks backwards and stops at the first missing or pre-cutoff BLOCK,
// including when a corrupt timeline is not monotone. It never reads beyond that stopping point.
const GROUP_SIZE = 64;
const MAX_SUMMARIES = 65_536;
const counts = ['accounts', 'transactions', 'swaps', 'bridgeIncomingTransactions', 'bridgeOutgoingTransactions'];
const zero = () => ({ accounts: 0, transactions: 0, fees: 0n, volumeUSD: 0n, swaps: 0,
  bridgeIncomingTransactions: 0, bridgeOutgoingTransactions: 0 });
const add = (total, row) => {
  for (const field of counts) total[field] += row[field];
  total.fees += row.fees;
  total.volumeUSD += row.volumeUSD;
};
// Number addition can only be regrouped when every intermediate sum is exact. Malformed and very large
// count inputs keep the original descending, row-by-row IEEE 754 additions.
const safeCounts = row => counts.every(field => Number.isSafeInteger(row[field]) && row[field] >= 0);

export class BlockFlowRanges {
  constructor(blockRow, cooperate, retain) {
    Object.assign(this, { blockRow, cooperate, retain });
    this.levels = [];
    this.count = 0;
    this.bytes = 0;
  }

  clear() {
    this.levels = [];
    this.count = 0;
    this.retain(-this.bytes);
    this.bytes = 0;
  }

  remember(index, sum) {
    if (this.count >= MAX_SUMMARIES) this.clear();
    for (let level = 0; ; level++) {
      const nodes = this.levels[level] ??= new Map();
      if (nodes.has(index)) break;
      const bytes = 256 + Math.ceil((sum.fees.toString(16).length + sum.volumeUSD.toString(16).length) / 2);
      this.retain(bytes);
      this.bytes += bytes;
      nodes.set(index, sum);
      this.count++;
      const sibling = nodes.get(index % 2 === 0 ? index + 1 : index - 1);
      if (!sibling) break;
      sum = { ...sum, minimumTime: Math.min(sum.minimumTime, sibling.minimumTime) };
      add(sum, sibling);
      if (!safeCounts(sum)) break;
      index = Math.floor(index / 2);
    }
  }

  async sum(through, cutoff) {
    const total = zero();
    let at = through;
    for (;;) {
      await this.cooperate();
      const end = at + 1;
      if (end > 0 && end % GROUP_SIZE === 0) {
        // Try the largest aligned suffix first. A group crossing a time boundary or unsafe count
        // falls through to its smaller children, then to the exact stopping row.
        let slot = end / GROUP_SIZE, level = 0;
        while (slot % 2 === 0 && level + 1 < this.levels.length) { slot /= 2; level++; }
        let used = false;
        for (; level >= 0; level--, slot *= 2) {
          const summary = this.levels[level]?.get(slot - 1);
          if (!summary || !(summary.minimumTime >= cutoff) ||
              !safeCounts(total) || !counts.every(field => Number.isSafeInteger(total[field] + summary[field]))) continue;
          add(total, summary);
          at -= GROUP_SIZE * 2 ** level;
          used = true;
          break;
        }
        if (used) continue;
      }
      const wholeGroup = end > 0 && end % GROUP_SIZE === 0;
      const start = at >= 0 ? Math.floor(at / GROUP_SIZE) * GROUP_SIZE : at;
      const group = { ...zero(), minimumTime: Infinity };
      let canGroup = wholeGroup;
      for (; at >= start; at--) {
        const row = this.blockRow(at);
        if (!row || row.timestamp < cutoff) return { total, first: at + 1, incomplete: !row };
        add(total, row);
        if (canGroup) {
          add(group, row);
          group.minimumTime = Math.min(group.minimumTime, row.timestamp);
          canGroup = safeCounts(row) && safeCounts(group);
        }
        await this.cooperate();
      }
      if (canGroup) this.remember(start / GROUP_SIZE, group);
    }
  }
}
