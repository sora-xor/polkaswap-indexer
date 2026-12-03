import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { appendBlocks, checkpoint, genesisHash, openIndex } from './store.mjs';
import { exportSpan, importSpan, spanPaths, spanSize } from './spans.mjs';

const hash = (n) => n === 0 ? genesisHash : '0x' + n.toString(16).padStart(64, '0');
const make = (n) => ({ height: n, hash: hash(n), parent: hash(n - 1), timestamp: 100 + n, rows: [], runtimeUpdated: false });
const read = async (n, count) => Array.from({ length: count }, (_, i) => make(n + i));
test('bulk import verifies canonical hashes, checks the projection and resumes mid-span', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xor-spans-'));
  const db = openIndex(':memory:');
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  let wrong, checkedHeights = [];
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    const input = JSON.parse(Buffer.concat(parts));
    const reply = (q) => {
      assert.equal(q.method, 'chain_getBlockHash');
      const n = q.params[0];
      checkedHeights.push(n);
      return { jsonrpc: '2.0', id: q.id, result: hash(n === wrong ? n + 1 : n) };
    };
    res.end(JSON.stringify(Array.isArray(input) ? input.map(reply) : reply(input)));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = 'http://127.0.0.1:' + server.address().port;
  const apply = (sample) => importSpan(db, dir, 11, spanSize + 5, 100, url, url, sample);
  appendBlocks(db, await read(1, 10), spanSize + 5, 90);
  assert.equal(await apply(read), null);
  const m = await exportSpan(dir, 1, read);
  assert.deepEqual(await exportSpan(dir, 1, read), m);
  wrong = 3000;
  await assert.rejects(apply(read), /disagrees with Pi/);
  assert.equal(checkpoint(db).height, 10);
  wrong = undefined;
  await assert.rejects(apply(async (n) => [{ ...make(n), timestamp: 1 }]), /projection mismatch/);
  const path = spanPaths(dir, 1).data;
  const original = readFileSync(path);
  writeFileSync(path, original.subarray(0, -12));
  await assert.rejects(apply(read), /checksum mismatch/);
  assert.equal(checkpoint(db).height, 10);
  writeFileSync(path, original);
  checkedHeights = [];
  assert.equal(await apply(read), spanSize);
  assert.equal(checkpoint(db).height, spanSize);
  assert.equal(checkpoint(db).hash, hash(spanSize));
  assert.equal(new Set(checkedHeights).size, spanSize + 1);
});

test('a retained SCALE block yields the same projection as its canonical RPC representation', async (t) => {
  const { offlineReader } = await import('./reader.mjs');
  const { project, registry } = await import('./decode.mjs');
  const { gunzipSync } = await import('node:zlib');
  const dir = new URL('../../tests/fixtures/runtime-142/', import.meta.url);
  const metadata = '0x' + gunzipSync(readFileSync(new URL('spec-142.metadata.scale.gz', dir))).toString('hex');
  const r = registry(metadata);
  const b = JSON.parse(readFileSync(new URL('blocks.json', dir))).find((block) => block.height === 28430708);
  const body = b.block.block, codeHash = hash(1111);
  let raw = {
    height: b.height, hash: b.hash, parent: body.header.parentHash, header: r.createType('Header', body.header).toHex(),
    extrinsics: body.extrinsics, events: b.events, codeHash,
  };
  let metadataCount = 0;
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') {
      assert.equal(req.url, '/range?from=' + b.height + '&count=1');
      res.end(JSON.stringify({ blocks: [raw] }));
    } else {
      const parts = [];
      for await (const part of req) parts.push(part);
      const call = JSON.parse(Buffer.concat(parts));
      assert.equal(call.params.at(-1), body.header.parentHash);
      if (call.method === 'state_getMetadata') metadataCount++;
      res.end(JSON.stringify({ jsonrpc: '2.0', id: call.id, result: call.method === 'state_getMetadata' ? metadata : codeHash }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = 'http://127.0.0.1:' + server.address().port;
  const read = offlineReader(url, url);
  assert.deepEqual((await read(b.height, 1))[0], project(r, b.height, b.hash, body, b.events));
  await read(b.height, 1);
  assert.equal(metadataCount, 1);
  raw = { ...raw, codeHash: hash(1112) };
  await assert.rejects(read(b.height, 1), /executing code/);
  raw = { ...raw, codeHash, parent: hash(1113) };
  await assert.rejects(read(b.height, 1), /retained header/);
});
