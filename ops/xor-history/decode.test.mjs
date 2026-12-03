import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TypeRegistry } from '@polkadot/types';
import { blake2AsHex } from '@polkadot/util-crypto';
import { project } from './decode.mjs';
import { accountId } from './store.mjs';

const types = new TypeRegistry();
const sender = types.createType('AccountId32', '0x' + '11'.repeat(32));
const recipient = types.createType('AccountId32', '0x' + '22'.repeat(32));
const sponsor = types.createType('AccountId32', '0x' + '33'.repeat(32));
const xor = types.createType('H256', '0x02' + '00'.repeat(31));
const val = types.createType('H256', '0x020004' + '00'.repeat(29));
const amount = types.createType('u128', '1000000000000000000');
const address = (account) => accountId(account.toHex());
const event = (section, method, ...data) => ({ section, method, data });
const success = event('system', 'ExtrinsicSuccess', { paysFee: 'Yes' });
const failed = event('system', 'ExtrinsicFailed', { module: 'Balances' }, { paysFee: 'Yes' });

function projectCall(section, method, args, events, rawEvents = '0x00') {
  const header = types.createType('Header', { number: 1 });
  const body = { header: header.toJSON(), extrinsics: ['0x0404', '0x0484'] };
  const records = events.map((event) => ({
    phase: types.createType('Phase', { ApplyExtrinsic: 1 }),
    event,
  }));
  // Stand in for a runtime's metadata-decoded block fixtures. The test exercises projection.
  records.toHex = () => rawEvents;
  const registry = {
    createType(type, value) {
      switch (type) {
        case 'Header':
          return types.createType(type, value);
        case 'Vec<EventRecord>':
          assert.equal(value, rawEvents);
          return records;
        case 'Extrinsic':
          if (value === body.extrinsics[0]) {
            return { isSigned: false, method: { section: 'timestamp', method: 'set', args: [1700000000000n] } };
          }
          assert.equal(value, body.extrinsics[1]);
          return { isSigned: true, signer: sender, method: { section, method, args } };
        default:
          assert.fail('Unexpected codec ' + type);
      }
    },
  };
  return project(registry, 1, header.hash.toHex(), body, rawEvents).rows;
}

test('large archived event vectors pass the same byte validation as small blocks', () => {
  const bytes = '0x' + 'ab'.repeat(3417298);
  assert.deepEqual(projectCall('system', 'remark', [], [success], bytes), []);
  for (const malformed of ['0x', '0x0', '0xaz', bytes + '0', bytes.slice(0, -1) + 'z'])
    assert.throws(() => projectCall('system', 'remark', [], [], malformed), /Missing event state/);
});

test('an unsuccessful legacy assets.transfer wrapper cannot credit its intended recipient', () => {
  const rows = projectCall('assets', 'transfer', [xor, recipient, amount], [
    event('assets', 'Transfer', sender, recipient, xor, amount),
    event('xorFee', 'FeeWithdrawn', sender, 19n),
    failed,
  ]);
  assert.deepEqual(rows, [{
    account: address(sender), from: address(sender), to: address(recipient), amount: amount.toString(),
    hash: blake2AsHex('0x0484', 256), xt: 1, event: 2, ordinal: 0, success: false, fee: '19',
  }]);
});

test('failed native calls retain only the signer and the exact amount encoded by their runtime', () => {
  for (const [section, method, args] of [
    ['balances', 'transfer', [recipient, amount]],
    ['balances', 'transferKeepAlive', [recipient, amount]],
    ['balances', 'transferAllowDeath', [recipient, amount]],
    ['currencies', 'transferNativeCurrency', [recipient, amount]],
    ['currencies', 'transfer', [recipient, xor, amount]],
  ]) {
    const rows = projectCall(section, method, args, [failed]);
    assert.deepEqual(rows.map((r) => [r.account, r.to, r.amount, r.success]),
      [[address(sender), address(recipient), amount.toString(), false]], section + '.' + method);
  }
  for (const [section, method, args] of [
    ['balances', 'transferAll', [recipient, false]],
    ['balances', 'forceTransfer', [sponsor, recipient, amount]],
    ['currencies', 'transfer', [recipient, val, amount]],
    ['assets', 'transfer', [val, recipient, amount]],
  ]) {
    assert.deepEqual(projectCall(section, method, args, [failed]), [], section + '.' + method);
  }
});

test('separate ledger transfers retain their event positions even with identical parties and amounts', () => {
  const rows = projectCall('utility', 'batch', [], [
    event('balances', 'Transfer', sender, recipient, amount),
    event('currencies', 'Transferred', xor, sender, recipient, amount),
    event('assets', 'Transfer', sender, recipient, xor, amount),
    event('balances', 'Transfer', sender, recipient, amount),
    event('balances', 'TransferOnHold', 'Preimage', sender, recipient, amount),
    event('balances', 'TransferAndHold', 'Preimage', sender, recipient, amount),
    event('balances', 'ReserveRepatriated', sender, recipient, amount, 'Free'),
    event('balances', 'ReserveRepatriated', sender, sender, amount, 'Free'),
    event('balances', 'TransferOnHold', 'Preimage', sender, recipient, 0n),
    success,
  ]);
  const positions = [0, 3, 4, 5, 6];
  for (const account of [sender, recipient]) {
    assert.deepEqual(rows.filter((r) => r.account === address(account)).map((r) => [r.event, r.ordinal]),
      positions.map((i) => [i, i]));
  }
  assert.equal(rows.length, 2 * positions.length);
  assert.ok(rows.every((r) => r.success && r.amount === amount.toString()));
});

test('actual XOR debits override the generic fee, including when another account paid it', () => {
  const rows = projectCall('utility', 'batch', [], [
    event('balances', 'Transfer', sender, recipient, amount),
    event('balances', 'Transfer', sponsor, recipient, amount),
    event('balances', 'Transfer', sponsor, recipient, amount),
    event('xorFee', 'FeeWithdrawn', sponsor, 7n),
    event('xorFee', 'FeeWithdrawn', sponsor, xor, 5n),
    event('transactionPayment', 'TransactionFeePaid', sender, 18n, 0n),
    success,
  ]);
  assert.deepEqual(rows.filter((r) => r.account === address(sponsor)).map((r) => r.fee), ['12', null]);
  assert.ok(rows.filter((r) => r.account !== address(sponsor)).every((r) => r.fee === null));
  const payment = event('transactionPayment', 'TransactionFeePaid', sender, 22n, 1n);
  const motion = event('balances', 'Transfer', sender, recipient, amount);
  for (const [events, expected] of [
    [[payment], '22'],
    [[event('xorFee', 'FeeWithdrawn', sender, 25n), payment], '25'],
    [[event('xorFee', 'FeeWithdrawn', sender, val, 900n), payment], '0'],
  ]) {
    const transfers = projectCall('assets', 'transfer', [xor, recipient, amount], [motion, ...events, success]);
    assert.equal(transfers.find((r) => r.account === address(sender)).fee, expected);
    assert.equal(transfers.find((r) => r.account === address(recipient)).fee, null);
  }
});

test('a successful direct self-send appears once with or without a matching native event', () => {
  const wrapper = event('assets', 'Transfer', sender, sender, xor, amount);
  for (const events of [[wrapper, success], [event('balances', 'Transfer', sender, sender, amount), wrapper, success]]) {
    const rows = projectCall('assets', 'transfer', [xor, sender, amount], events);
    assert.deepEqual(rows.map((r) => [r.account, r.from, r.to, r.amount, r.success, r.ordinal]),
      [[address(sender), address(sender), address(sender), amount.toString(), true, 0]]);
  }
});

test('real post-extrinsic migration hooks decode without inventing a transaction', async () => {
  const { registry } = await import('./decode.mjs');
  const { readFileSync } = await import('node:fs');
  const { gunzipSync } = await import('node:zlib');
  for (const [spec, height] of [[141, 28343401], [142, 28430708]]) {
    const dir = new URL('../../tests/fixtures/runtime-' + spec + '/', import.meta.url);
    const bytes = gunzipSync(readFileSync(new URL('spec-' + spec + '.metadata.scale.gz', dir)));
    const r = registry('0x' + bytes.toString('hex'));
    const b = JSON.parse(readFileSync(new URL('blocks.json', dir))).find((block) => block.height === height);
    const projected = project(r, height, b.hash, b.block.block, b.events);
    assert.equal(projected.hash, b.hash);
    assert.deepEqual(projected.rows, []);
  }
});
