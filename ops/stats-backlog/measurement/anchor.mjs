#!/usr/bin/env node
// Reads the real identity of checkpoint block C (hash, parent, Timestamp.Now) through the tape proxy,
// so the seed's only chain facts are recorded RPC answers.
// usage: node anchor.mjs --ws=ws://127.0.0.1:9944/primary --block=<C> [--find-hour=<unix seconds>] --out=<anchor.json>
import fs from 'node:fs';
import { WebSocket } from 'ws';

const args = Object.fromEntries(process.argv.slice(2).map((a) => { const m = /^--([^=]+)=(.*)$/.exec(a); return [m[1], m[2]]; }));
const TIMESTAMP_NOW = '0xf0c365c3cf59d671eb72da0e7a4113c49f1f0515f462cdcf84e0f1d6045dfcbb';
const ws = new WebSocket(args.ws, { maxPayload: 64 * 1024 * 1024 });
await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
let id = 0;
const pending = new Map();
ws.on('message', (data) => { const message = JSON.parse(data.toString()); pending.get(message.id)?.(message); pending.delete(message.id); });
const call = (method, params = []) => new Promise((resolve, reject) => {
  const request = ++id;
  pending.set(request, (message) => message.error ? reject(new Error(`${method}: ${JSON.stringify(message.error)}`)) : resolve(message.result));
  ws.send(JSON.stringify({ jsonrpc: '2.0', id: request, method, params }));
});
const timestampAt = async (hash) => Number(Buffer.from((await call('state_getStorage', [TIMESTAMP_NOW, hash])).slice(2), 'hex').readBigUInt64LE());
const describe = async (block) => {
  const hash = await call('chain_getBlockHash', [block]);
  const header = await call('chain_getHeader', [hash]);
  const milliseconds = await timestampAt(hash);
  return { block, hash, parentHash: header.parentHash, timestampMilliseconds: milliseconds, timestamp: Math.floor(milliseconds / 1000) };
};
const genesis = await call('chain_getBlockHash', [0]);
const finalized = await call('chain_getFinalizedHead');
const finalizedHeader = await call('chain_getHeader', [finalized]);
const out = { genesis, virtualHead: Number.parseInt(finalizedHeader.number, 16), observedAt: new Date().toISOString() };
if (args['find-hour']) {
  // First block whose timestamp is at or after the given UTC hour start (binary search on real timestamps).
  const target = Number(args['find-hour']) * 1000;
  let low = Number(args.low), high = Number(args.high);
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((await describe(middle)).timestampMilliseconds >= target) high = middle; else low = middle + 1;
  }
  out.hourBoundary = { hourStart: Number(args['find-hour']), firstBlockInHour: await describe(low), lastBlockBefore: await describe(low - 1) };
}
if (args.block) {
  Object.assign(out, await describe(Number(args.block)));
  out.postForkAnchor = { block: 28_194_663, hash: await call('chain_getBlockHash', [28_194_663]) };
  out.runtimeVersion = await call('state_getRuntimeVersion', [out.hash]);
}
if (args.out) fs.writeFileSync(args.out, JSON.stringify(out, null, 1));
console.log(JSON.stringify(out));
ws.close();
