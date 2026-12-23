import { setTimeout as delay } from 'node:timers/promises';
import { TypeRegistry } from '@polkadot/types';
import { isHash } from './store.mjs';
import { project, registry } from './decode.mjs';

const eventsKey = '0x26aa394eea5630e07c48ae0c9558cef780d41e5e16056765bc8461851072c9d7';
const codeKey = '0x3a636f6465';
// SORA chain specifications can substitute executable code without changing :code.
const substitutions = [11271782, 23234812, 28191817];
let id = 0;
export async function rpc(url, methods) {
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
export const one = async (url, method, ...args) => (await rpc(url, [[method, args]]))[0];
export async function tip(archive) {
  const h = await one(archive, 'chain_getFinalizedHead');
  if (!isHash(h)) throw Error('Invalid finalized hash');
  const header = await one(archive, 'chain_getHeader', h);
  return Number(BigInt(header.number));
}

function runtimeReader(archive, verifyNewCode = false) {
  const definitions = new Map();
  async function runtime(hash, parentHeight, knownCode) {
    const code = knownCode ?? (await one(archive, 'state_getStorageHash', codeKey, hash));
    if (!isHash(code)) throw Error('Missing runtime code');
    const epoch = substitutions.findLast((h) => h <= parentHeight) ?? 0;
    const key = epoch + '/' + code;
    if (!definitions.has(key)) {
      if (verifyNewCode && await one(archive, 'state_getStorageHash', codeKey, hash) !== code)
        throw Error('Archive disagrees on the executing code at ' + hash);
      const definition = registry(await one(archive, 'state_getMetadata', hash));
      // Replaying from genesis crosses many runtimes. Older registries can be
      // reconstructed from their executing parent's hash if ever needed again.
      if (definitions.size >= 3) definitions.delete(definitions.keys().next().value);
      definitions.set(key, definition);
    }
    return definitions.get(key);
  }
  return runtime;
}

export function blockReader(archive, local = '') {
  const runtime = runtimeReader(archive);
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
    let r = await runtime(parentHash, start - 1, code);
    const result = [];
    for (let i = 0; i < heights.length; i++) {
      const b = signed[i].block;
      if (i > 0) {
        if (b.header.parentHash !== hashes[i - 1]) throw Error('Discontinuous chunk');
        const prior = signed[i - 1].block.header;
        // A runtime-environment-updated digest applies to the next child.
        const parentHeight = heights[i] - 1;
        if (result[i - 1].runtimeUpdated || prior.digest.logs.some((log) => log.startsWith('0x08')) || substitutions.includes(parentHeight))
          r = await runtime(b.header.parentHash, parentHeight);
      }
      try {
        result.push(project(r, heights[i], hashes[i], b, events[i]));
      } catch (error) {
        throw Error('Block ' + heights[i] + ' ' + hashes[i] + ': ' + error.message, { cause: error });
      }
    }
    return result;
  }
  return fetchChunk;
}

// The offline archive returns original wire bytes directly from a read-only
// snapshot. Only metadata for a new executing runtime needs a gateway read.
export function offlineReader(endpoint, metadataEndpoint) {
  const headers = new TypeRegistry();
  const runtime = runtimeReader(metadataEndpoint, true);
  return async (start, count) => {
    const url = new URL('/range', endpoint);
    url.search = new URLSearchParams({ from: String(start), count: String(count) }).toString();
    const res = await fetch(url, { signal: AbortSignal.timeout(120000), redirect: 'error' });
    if (!res.ok) throw Error('Local historical archive HTTP ' + res.status + ' at ' + start);
    const { blocks } = await res.json();
    if (!Array.isArray(blocks) || blocks.length !== count) throw Error('Incomplete local archive range');
    const result = [];
    for (const [i, b] of blocks.entries()) {
      const hdr = headers.createType('Header', b.header);
      if (b.height !== start + i || hdr.toHex() !== b.header || hdr.parentHash.toHex() !== b.parent ||
          (i > 0 && blocks[i - 1].hash !== b.parent) || !isHash(b.codeHash))
        throw Error('Invalid retained header or runtime at ' + (start + i));
      const r = await runtime(b.parent, b.height - 1, b.codeHash);
      const body = { header: { parentHash: b.parent }, extrinsics: b.extrinsics };
      try {
        result.push(project(r, b.height, b.hash, body, b.events, hdr));
      } catch (error) {
        throw Error('Retained block ' + b.height + ' ' + b.hash + ': ' + error.message, { cause: error });
      }
    }
    return result;
  };
}
