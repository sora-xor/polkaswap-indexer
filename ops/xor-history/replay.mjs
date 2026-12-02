import { setTimeout as delay } from 'node:timers/promises';
import { statfsSync } from 'node:fs';
import { dirname } from 'node:path';
import { openIndex, checkpoint, appendBlocks, genesisHash } from './store.mjs';
import { blockReader, one, tip } from './reader.mjs';
import { importSpan, prefixEnd } from './spans.mjs';

const [file, archive, local = ''] = process.argv.slice(2);
const db = openIndex(file);
const fetchChunk = blockReader(archive, local);
async function main() {
  if ((await one(archive, 'chain_getBlockHash', 0)) !== genesisHash) throw Error('Wrong archive genesis');
  if (
    (await one(archive, 'chain_getBlockHash', 28191818)) !==
    '0x15f8dc66c3be19d8de14acfe2558209a9140bc94c64aaf00b36507020f6aae75'
  )
    throw Error('Wrong recovery branch');
  if (
    local &&
    ((await one(local, 'chain_getBlockHash', 0)) !== genesisHash ||
      (await one(local, 'chain_getBlockHash', 28191818)) !== (await one(archive, 'chain_getBlockHash', 28191818)))
  )
    throw Error('Wrong block source');
  const state = checkpoint(db);
  if ((await one(archive, 'chain_getBlockHash', state.height)) !== state.hash)
    throw Error('Stored checkpoint is off the canonical chain');
  if (process.env.XOR_SAMPLE_HEIGHTS) {
    for (const n of process.env.XOR_SAMPLE_HEIGHTS.split(',').map(Number))
      console.log(JSON.stringify((await fetchChunk(n, 1))[0]));
    return;
  }
  let failures = 0,
    lastReport = 0;
  const parallel = Number(process.env.XOR_PARALLEL ?? 1);
  const batchSize = 8;
  if (!Number.isInteger(parallel) || parallel < 1 || parallel > 8) throw Error('Invalid parallelism');
  for (;;) {
    try {
      const free = statfsSync(dirname(file));
      if (free.bavail * free.bsize < Number(process.env.XOR_MIN_FREE_BYTES ?? 1073741824))
        throw Error('Storage reserve reached');
      let target = await tip(archive),
        checked = Math.floor(Date.now() / 1000);
      const start = checkpoint(db).height + 1;
      if (start > target + 1) throw Error('Finality regressed');
      for (let next = start; next <= target;) {
        const directory = process.env.XOR_HISTORY_SPANS;
        let end = directory && local && next <= prefixEnd
          ? await importSpan(db, directory, next, target, checked, archive, local, fetchChunk)
          : null;
        if (end === null) {
          const groups = Array.from(
            { length: Math.min(parallel, Math.ceil((target - next + 1) / batchSize)) },
            (_, i) => {
              const h = next + i * batchSize;
              return fetchChunk(h, Math.min(batchSize, target - h + 1));
            },
          );
          const blocks = (await Promise.all(groups)).flat();
          appendBlocks(db, blocks, target, checked);
          end = blocks.at(-1).height;
        }
        next = end + 1;
        failures = 0;
        if (Date.now() - lastReport > 30000) {
          console.log(JSON.stringify({ height: end, finalized: target }));
          lastReport = Date.now();
          const stat = statfsSync(dirname(file));
          if (stat.bavail * stat.bsize < Number(process.env.XOR_MIN_FREE_BYTES ?? 1073741824))
            throw Error('Storage reserve reached');
          if (Math.floor(Date.now() / 1000) - checked >= 60) {
            const head = await tip(archive);
            if (head < target) throw Error('Finality regressed');
            target = head;
            checked = Math.floor(Date.now() / 1000);
          }
        }
      }
      appendBlocks(db, [], target, checked);
      failures = 0;
      await delay(4000);
    } catch (error) {
      console.error('Replay stopped at ' + checkpoint(db).height + ': ' + error.message);
      await delay(Math.min(60000, 1000 * 2 ** Math.min(++failures, 6)));
    }
  }
}
await main();
