import { Metadata, TypeRegistry } from '@polkadot/types';
import { blake2AsHex } from '@polkadot/util-crypto';
import { readFileSync } from 'node:fs';
import { accountId, isHash } from './store.mjs';

const xor = '0x02' + '00'.repeat(31);
const knownOwners = new Map();
const quietEvents = new WeakMap();
const definitions = JSON.parse(readFileSync(new URL('../../src/runtime/sora-legacy-types.json', import.meta.url)));
export function registry(metadata) {
  const r = new TypeRegistry();
  r.register(definitions);
  // SORA's legacy bridge multisig height includes the source chain. FRAME multisig uses a block number.
  r.setKnownTypes({ typesAlias: { bridgeMultisig: { Timepoint: 'BridgeTimepoint' } } });
  const meta = new Metadata(r, metadata);
  // Before scale-info (metadata v14), FRAME encoded ModuleError.error as a u8.
  // Portable runtimes carry their concrete error layout in execution metadata.
  if (meta.version < 14) r.register({ DispatchErrorModule: 'DispatchErrorModuleU8' });
  r.setMetadata(meta);
  return r;
}
function owner(codec) {
  if (codec?.isId) return owner(codec.asId);
  const hex = codec.toHex();
  if (/^0x[0-9a-f]{64}$/i.test(hex)) {
    if (!knownOwners.has(hex)) {
      if (knownOwners.size === 8192) knownOwners.clear();
      knownOwners.set(hex, accountId(hex));
    }
    return knownOwners.get(hex);
  }
  return accountId(codec.toString());
}
function units(codec) {
  const value = codec.toString();
  if (!/^(0|[1-9][0-9]*)$/.test(value) || BigInt(value) >= 1n << 128n) throw Error('Invalid raw XOR amount');
  return value;
}
function asset(codec) {
  const hex = codec.toHex().toLowerCase();
  if (!isHash(hex)) throw Error('Unknown asset encoding ' + hex);
  return hex;
}
function directXorSend(ext) {
  if (!ext.isSigned) return;
  const { section, method, args } = ext.method;
  let to, amount;
  if (section === 'assets' && method === 'transfer') {
    if (asset(args[0]) !== xor) return;
    [, to, amount] = args;
  } else if (section === 'currencies' && method === 'transfer') {
    if (asset(args[1]) !== xor) return;
    [to, , amount] = args;
  } else if (
    (section === 'currencies' && method === 'transferNativeCurrency') ||
    (section === 'balances' && ['transfer', 'transferKeepAlive', 'transferAllowDeath'].includes(method))
  ) {
    [to, amount] = args;
  } else return;
  return { from: owner(ext.signer), to: owner(to), amount: units(amount) };
}
function nativeTransfer(event) {
  if (event.section !== 'balances') return;
  const { method, data } = event;
  let from, to, value;
  if (method === 'Transfer' || method === 'ReserveRepatriated') [from, to, value] = data;
  else if (method === 'TransferOnHold' || method === 'TransferAndHold') [, from, to, value] = data;
  else return;
  const move = { from: owner(from), to: owner(to), amount: units(value) };
  if (method === 'Transfer' || (move.from !== move.to && move.amount !== '0')) return move;
}
export function project(r, height, hash, body, rawEvents, wireHeader) {
  const hdr = wireHeader ?? r.createType('Header', body.header);
  if (hdr.number.toNumber() !== height || hdr.hash.toHex() !== hash)
    throw Error('Canonical block header mismatch at ' + height);
  if (typeof rawEvents !== 'string' || rawEvents.length < 4 || rawEvents.length % 2 !== 0 ||
      !/^0x/i.test(rawEvents) || /[^0-9a-f]/i.test(rawEvents.slice(2)))
    throw Error('Missing event state at ' + height);
  const xts = body.extrinsics;
  const decodeXT = (index) => r.createType('Extrinsic', xts[index]);
  const stamp = decodeXT(0);
  if (stamp.method.section !== 'timestamp' || stamp.method.method !== 'set')
    throw Error('Missing timestamp inherent at ' + height);
  const timestamp = Number(BigInt(stamp.method.args[0].toString()) / 1000n);
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) throw Error('Invalid block timestamp');
  const block = { height, hash, parent: body.header.parentHash, timestamp, rows: [], runtimeUpdated: false };
  // With no other extrinsics, the very same verified event bytes in the very
  // same runtime yield the same empty history. Header and timestamp still vary.
  const cacheable = xts.length === 1 && rawEvents.length <= 514;
  if (cacheable && quietEvents.get(r)?.has(rawEvents)) return block;
  const records = r.createType('Vec<EventRecord>', rawEvents);
  if (records.toHex() !== rawEvents) throw Error('Event bytes did not round-trip at ' + height);
  const groups = new Map();
  let runtimeUpdated = false;
  let finalExtrinsicFinished = false;
  for (const [i, record] of records.entries()) {
    const { phase, event } = record;
    const index = phase.isApplyExtrinsic ? phase.asApplyExtrinsic.toNumber() : xts.length;
    const outcome = event.section === 'system' && (event.method === 'ExtrinsicSuccess' || event.method === 'ExtrinsicFailed');
    if (phase.isApplyExtrinsic) {
      // Post-inherent hooks can still carry ApplyExtrinsic(count) after FRAME
      // increments its extrinsic index. No signed extrinsic owns these events.
      if (index > xts.length || (index === xts.length && (!finalExtrinsicFinished || outcome)))
        throw Error('Invalid extrinsic phase');
      if (index === xts.length - 1 && outcome) finalExtrinsicFinished = true;
    }
    let g = groups.get(index);
    if (!g) {
      g = { moves: [], debits: new Map(), reportedFees: new Map(), failedAt: null, succeededAt: null };
      groups.set(index, g);
    }
    const s = event.section.toLowerCase(),
      m = event.method.toLowerCase(),
      d = event.data;
    if (s === 'system' && m === 'codeupdated') runtimeUpdated = true;
    if (s === 'system' && m === 'extrinsicfailed') g.failedAt = i;
    if (s === 'system' && m === 'extrinsicsuccess') g.succeededAt = i;
    if (s === 'transactionpayment' && m === 'transactionfeepaid') g.reportedFees.set(owner(d[0]), units(d[1]));
    if (s === 'xorfee' && m === 'feewithdrawn') {
      if (d.length !== 2 && d.length !== 3) throw Error('Unknown fee debit');
      const payer = owner(d[0]);
      // The native fee pallet knows the charged asset and the actual payer, including sponsors.
      const fee = d.length === 2 || asset(d[1]) === xor ? BigInt(units(d[d.length - 1])) : 0n;
      g.debits.set(payer, (g.debits.get(payer) ?? 0n) + fee);
    }
    // Native XOR lives in Balances. Legacy Assets.Transfer was also emitted
    // when a wrapped balance transfer failed. It cannot prove a receipt.
    const move = nativeTransfer(event);
    if (move) g.moves.push({ ...move, event: i, success: true });
  }
  const rows = [];
  for (const [xt, g] of groups) {
    if (xt > 0 && xt < xts.length && (g.failedAt !== null || g.succeededAt !== null)) {
      const attempted = directXorSend(decodeXT(xt));
      if (attempted && g.failedAt !== null) {
        g.moves.push({ ...attempted, event: g.failedAt, success: false });
      } else if (attempted && (attempted.amount === '0' || attempted.from === attempted.to)) {
        // A successful direct self-send or zero send may have no ledger event.
        const recorded = g.moves.some(
          (m) => m.from === attempted.from && m.to === attempted.to && m.amount === attempted.amount,
        );
        if (!recorded) g.moves.push({ ...attempted, event: g.succeededAt, success: true });
      }
    }
    if (!g.moves.length) continue;
    // Hash the original wire bytes, including the outer compact length.
    const txHash = xt < xts.length ? blake2AsHex(xts[xt], 256) : hash;
    const byOwner = new Map();
    for (const move of g.moves) {
      const participants = new Set(move.success ? [move.from, move.to] : [move.from]);
      for (const a of participants) {
        if (!byOwner.has(a)) byOwner.set(a, []);
        byOwner.get(a).push(move);
      }
    }
    for (const [a, moves] of byOwner) {
      let fee = (g.debits.size ? g.debits.get(a)?.toString() : g.reportedFees.get(a)) ?? null;
      for (const move of moves) {
        const pays = move.from === a;
        rows.push({
          ...move,
          hash: txHash,
          account: a,
          xt,
          ordinal: moves.length === 1 ? 0 : move.event,
          fee: pays ? fee : null,
        });
        if (pays) fee = null;
      }
    }
  }
  if (cacheable && !rows.length && !runtimeUpdated) {
    let known = quietEvents.get(r);
    if (!known) quietEvents.set(r, (known = new Set()));
    if (known.size < 64) known.add(rawEvents);
  }
  return { ...block, rows, runtimeUpdated };
}
