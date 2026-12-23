import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendBlocks, checkpoint, genesisHash, openIndex, readPage } from './store.mjs';

const owner = 'cnRm35c1p1rzHxchmXV3QnCcyxdRLDqVqkomgYYwqmQSWP1pQ';
const peer = 'cnVRpXiJtnyJwwpK1XUjVdCPjEiT7ZS37P13VG5ko1CmjtfY3';
const hash = (n) => '0x' + String(n).padStart(64, '0');
const block = (height, parent, rows = []) => ({
  height,
  parent,
  hash: hash(height),
  timestamp: 1000 + height,
  rows,
});
const row = (n, xt = 1) => ({
  account: owner,
  xt,
  event: 4,
  ordinal: 0,
  from: peer,
  to: owner,
  amount: String(n),
  hash: hash(10 + n),
  fee: null,
  success: true,
});
const page = (db, params = {}, a = owner, now = 2000) => readPage(db, a, new URLSearchParams(params), now);
test('incomplete or stale replay cannot certify an empty account', () => {
  const db = openIndex(':memory:');
  assert.throws(() => page(db), { status: 503 });
  appendBlocks(db, [block(1, genesisHash, [row(3)])], 2, 2000);
  assert.throws(() => page(db), { status: 503 });
  appendBlocks(db, [block(2, hash(1))], 2, 2000);
  assert.equal(page(db, {}, peer).edges.length, 0);
  assert.throws(() => page(db, {}, peer, 2110), { status: 503 });
  db.close();
});
test('stable account/hash/snapshot cursor across incoming, outgoing and newly finalized blocks', () => {
  const db = openIndex(':memory:');
  const sent = { ...row(1), from: owner, to: peer, fee: '9' };
  appendBlocks(db, [block(1, genesisHash, [row(3)]), block(2, hash(1), [sent])], 2, 2000);
  const first = page(db, { first: 1 });
  assert.equal(first.hasNextPage, true);
  assert.equal(first.edges[0].node.fee, '9');
  appendBlocks(db, [block(3, hash(2), [row(7)])], 3, 2000);
  const cursor = first.edges[0].cursor;
  const second = page(db, { after: cursor, first: 3 });
  assert.equal(second.throughBlock, 2);
  assert.equal(second.edges[0].node.amount, '3');
  assert.equal(second.hasNextPage, false);
  assert.equal(second.edges[0].node.fee, null);
  assert.equal(page(db, { hash: hash(17) }).edges.length, 1);
  assert.equal(page(db, { throughBlock: 2 }).edges.length, 2);
  assert.throws(() => page(db, { after: cursor, hash: hash(11) }), { status: 400 });
  assert.throws(() => page(db, { after: cursor }, peer), { status: 400 });
  db.close();
});
test('bad chain and conflicting rows roll back the entire batch', () => {
  const db = openIndex(':memory:');
  assert.throws(() => appendBlocks(db, [block(1, genesisHash), block(2, hash(9))], 2, 2000), /Discontinuous/);
  assert.throws(() => appendBlocks(db, [block(1, genesisHash, [row(1), row(3)])], 1, 2000));
  assert.equal(checkpoint(db).height, 0);
  assert.equal(db.prepare('select count(*) as n from history').get().n, 0);
  db.close();
});
