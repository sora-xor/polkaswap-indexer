import { setTimeout as delay } from 'node:timers/promises';
import { statfsSync } from 'node:fs';
import { dirname } from 'node:path';
import { openIndex, checkpoint, appendBlocks, genesisHash, isHash } from './store.mjs';
import { project, registry } from './decode.mjs';

const [file, archive, local = ''] = process.argv.slice(2);
const eventsKey = '0x26aa394eea5630e07c48ae0c9558cef780d41e5e16056765bc8461851072c9d7';
const codeKey = '0x3a636f6465';
const db = openIndex(file);
let id = 0;
async function rpc(url, methods) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await requestBatch(url, methods);
    } catch (error) {
      if (
        attempt >= 5 ||
        !/(Archive concurrency limit|Archive rate limit|HTTP (429|502|503|504)|fetch failed|timed out)/i.test(
          error.message,
        )
      )
        throw error;
      await delay(300 * 2 ** attempt + Math.random() * 200);
    }
  }
}
async function requestBatch(url, methods) {
  if (!methods.length) return [];
  const req = methods.map(([method, params]) => ({ jsonrpc: '2.0', id: ++id, method, params }));
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req.length === 1 ? req[0] : req),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw Error('Archive HTTP ' + res.status);
  const raw = await res.json(),
    byId = new Map((Array.isArray(raw) ? raw : [raw]).map((r) => [r.id, r]));
  return req.map((q) => {
    const r = byId.get(q.id);
    if (!r || r.error || r.result == null) throw Error(q.method + ' ' + JSON.stringify(r?.error ?? 'no result'));
    return r.result;
  });
}
const one = async (url, method, ...args) => (await rpc(url, [[method, args]]))[0];
async function tip() {
  const h = await one(archive, 'chain_getFinalizedHead');
  if (!isHash(h)) throw Error('Invalid finalized hash');
  const header = await one(archive, 'chain_getHeader', h);
  return Number(BigInt(header.number));
}
const definitions = new Map();
async function runtime(hash, knownCode) {
  const code = knownCode ?? (await one(archive, 'state_getStorageHash', codeKey, hash));
  if (!isHash(code)) throw Error('Missing runtime code');
  // At the recovery checkpoint the child's code substitute differs from its parent.
  const key = hash === '0x7f7c253fa72f32e7b03f32bdc9ae456fd7174fb131b689be6d876006124129f0' ? hash : code;
  if (!definitions.has(key)) {
    const definition = registry(await one(archive, 'state_getMetadata', hash));
    // Replaying from genesis crosses many runtimes. Older registries can be
    // reconstructed from their executing parent's hash if ever needed again.
    if (definitions.size >= 3) definitions.delete(definitions.keys().next().value);
    definitions.set(key, definition);
  }
  return definitions.get(key);
}
async function fetchChunk(start, size) {
  const heights = Array.from({ length: size }, (_, i) => i + start);
  // The local node can supply finalized bodies and hashes. The historical archive
  // independently admits each hash before returning its event state.
  const [parentHash, ...hashes] = await rpc(
    local || archive,
    [start - 1, ...heights].map((n) => ['chain_getBlockHash', [n]]),
  );
  const [signed, [code, ...events]] = await Promise.all([
    rpc(
      local || archive,
      hashes.map((h) => ['chain_getBlock', [h]]),
    ),
    rpc(archive, [
      ['state_getStorageHash', [codeKey, parentHash]],
      ...hashes.map((h) => ['state_getStorage', [eventsKey, h]]),
    ]),
  ]);
  if (signed[0].block.header.parentHash !== parentHash) throw Error('Discontinuous chunk parent');
  let r = await runtime(parentHash, code);
  const result = [];
  for (let i = 0; i < heights.length; i++) {
    const b = signed[i].block;
    if (i > 0) {
      if (b.header.parentHash !== hashes[i - 1]) throw Error('Discontinuous chunk');
      const prior = signed[i - 1].block.header;
      // A runtime-environment-updated digest applies to the next child.
      if (result[i - 1].runtimeUpdated || prior.digest.logs.some((log) => log.startsWith('0x08')) || heights[i] === 28191818)
        r = await runtime(b.header.parentHash);
    }
    try {
      result.push(project(r, heights[i], hashes[i], b, events[i]));
    } catch (error) {
      throw Error('Block ' + heights[i] + ' ' + hashes[i] + ': ' + error.message, { cause: error });
    }
  }
  return result;
}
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
      let target = await tip(),
        checked = Math.floor(Date.now() / 1000);
      const start = checkpoint(db).height + 1;
      if (start > target + 1) throw Error('Finality regressed');
      for (let next = start; next <= target; next += parallel * batchSize) {
        const groups = Array.from(
          { length: Math.min(parallel, Math.ceil((target - next + 1) / batchSize)) },
          (_, i) => {
            const h = next + i * batchSize;
            return fetchChunk(h, Math.min(batchSize, target - h + 1));
          },
        );
        const blocks = (await Promise.all(groups)).flat();
        appendBlocks(db, blocks, target, checked);
        failures = 0;
        if (Date.now() - lastReport > 30000) {
          console.log(JSON.stringify({ height: blocks.at(-1).height, finalized: target }));
          lastReport = Date.now();
          const stat = statfsSync(dirname(file));
          if (stat.bavail * stat.bsize < Number(process.env.XOR_MIN_FREE_BYTES ?? 1073741824))
            throw Error('Storage reserve reached');
          if (Math.floor(Date.now() / 1000) - checked >= 60) {
            const head = await tip();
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
