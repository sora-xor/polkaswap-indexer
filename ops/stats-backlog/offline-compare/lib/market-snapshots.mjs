// createPolkamarktMarketDocuments (chain.ts:11719) copies one market observation into every persisted
// type, changing only id and type. For one market the document keys put BLOCK before all time types.
// Keep just the latest block height per tracked bucket and discard its entry as its time row streams.
import { SNAPSHOT_WINDOW_SECONDS } from './allowlist.mjs';
import { canonical } from './canonical.mjs';

export function marketSnapshotTracker({ sides, cooperate, trackedBucket, blockTimestamp, windowsFrom, prefixBlock, retain, problem }) {
  const collection = 'marketSnapshots';
  const latest = { private: new Map(), reference: new Map() };
  let currentMarket = null;

  async function finish() {
    for (const side of sides) {
      for (const [id, height] of latest[side.name]) {
        await cooperate();
        latest[side.name].delete(id);
        problem(side.name, id, `the market sample at ${height} wrote this bucket but its row is missing`);
        retain(-(id.length * 2 + 96));
      }
      latest[side.name].clear();
    }
  }

  async function observe(id, privateValue, referenceValue) {
    const key = /^market-(0|[1-9][0-9]*)-(BLOCK|DEFAULT|HOUR|DAY|MONTH)-(0|[1-9][0-9]*)$/.exec(id);
    if (!key) {
      for (const [i, value] of [privateValue, referenceValue].entries()) {
        const side = sides[i];
        if (value && side.position(collection, id, value).height > windowsFrom) problem(side.name, id, 'the suffix market snapshot has an invalid key');
      }
      return;
    }
    const [, market, type, suffix] = key;
    if (market !== currentMarket) { await finish(); currentMarket = market; }
    const position = Number(suffix);
    for (const [i, value] of [privateValue, referenceValue].entries()) {
      const side = sides[i], buckets = latest[side.name];
      if (type === 'BLOCK') {
        if (!value) continue;
        const { timestamp } = side.position(collection, id, value);
        const month = SNAPSHOT_WINDOW_SECONDS.MONTH;
        if (position < windowsFrom && !trackedBucket(Math.floor(timestamp / month) * month, month)) continue;
        let block;
        try { block = side.decode(collection, id, value); } catch { problem(side.name, id, 'the market BLOCK does not decode'); continue; }
        if (!Number.isSafeInteger(timestamp) || block.blockHeight !== position || block.data.blockHeight !== position || block.timestamp !== blockTimestamp(position) ||
            block.data.timestamp !== timestamp || block.data.id !== id || block.data.type !== type || block.data.marketId !== Number(market)) {
          problem(side.name, id, 'the market BLOCK does not match its key and canonical block'); continue;
        }
        for (const [siblingType, width] of Object.entries(SNAPSHOT_WINDOW_SECONDS)) {
          const bucket = Math.floor(timestamp / width) * width;
          if (!trackedBucket(bucket, width)) continue;
          const sibling = `market-${market}-${siblingType}-${bucket}`;
          if (!buckets.has(sibling)) retain(sibling.length * 2 + 96);
          if (!(buckets.get(sibling) >= position)) buckets.set(sibling, position);
        }
      } else if (value && trackedBucket(position, SNAPSHOT_WINDOW_SECONDS[type])) {
        const height = buckets.get(id);
        if (height === undefined) {
          // Retained pre-Stats time rows may come from a rolling-retention writer with no market BLOCKs.
          if (side.position(collection, id, value).height > prefixBlock) problem(side.name, id, 'the market bucket has no BLOCK sample');
          continue;
        }
        buckets.delete(id);
        retain(-(id.length * 2 + 96));
        const block = side.document(collection, `market-${market}-BLOCK-${height}`);
        let row;
        try { row = side.decode(collection, id, value); } catch { problem(side.name, id, 'the market bucket does not decode'); continue; }
        if (!block || canonical(row) !== canonical({ ...block, id, data: { ...block.data, id, type } })) {
          problem(side.name, id, `the market bucket is not the projection of its last BLOCK sample at ${height}`);
        }
      }
    }
  }
  return { observe, finish };
}
