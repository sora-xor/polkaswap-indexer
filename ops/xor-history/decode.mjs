import { Metadata, TypeRegistry } from '@polkadot/types';
import { blake2AsHex } from '@polkadot/util-crypto';
import { readFileSync } from 'node:fs';
import { accountId, isHash } from './store.mjs';

const xor = '0x02' + '00'.repeat(31);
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
  if (/^0x[0-9a-f]{64}$/i.test(hex)) return accountId(hex);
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
function transfer(event) {
  const s = event.section.toLowerCase(),
    m = event.method.toLowerCase(),
    d = event.data;
  if (m !== 'transfer' && m !== 'transferred') return;
  let from, to, value;
  if (s === 'balances') [from, to, value] = d;
  else if (s === 'assets') {
    if (asset(d[2]) !== xor) return;
    [from, to, , value] = d;
  } else if (s === 'tokens' || s === 'currencies') {
    if (asset(d[0]) !== xor) return;
    [, from, to, value] = d;
  } else return;
  return { from: owner(from), to: owner(to), amount: units(value) };
}
export function project(r, height, hash, body, rawEvents) {
  const hdr = r.createType('Header', body.header);
  if (hdr.number.toNumber() !== height || hdr.hash.toHex() !== hash)
    throw Error('Canonical block header mismatch at ' + height);
  if (!rawEvents || !/^0x([0-9a-f]{2})+$/i.test(rawEvents)) throw Error('Missing event state at ' + height);
  const records = r.createType('Vec<EventRecord>', rawEvents);
  if (records.toHex() !== rawEvents) throw Error('Event bytes did not round-trip at ' + height);
  const xts = body.extrinsics;
  const decodeXT = (index) => {
    const ext = r.createType('Extrinsic', xts[index]);
    // A general v5 codec can wrap the length/version twice. Hash only original wire bytes.
    return ext;
  };
  const stamp = decodeXT(0);
  if (stamp.method.section !== 'timestamp' || stamp.method.method !== 'set')
    throw Error('Missing timestamp inherent at ' + height);
  const timestamp = Number(BigInt(stamp.method.args[0].toString()) / 1000n);
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) throw Error('Invalid block timestamp');
  const groups = new Map();
  for (const [i, record] of records.entries()) {
    const { phase, event } = record;
    const index = phase.isApplyExtrinsic ? phase.asApplyExtrinsic.toNumber() : xts.length;
    if (phase.isApplyExtrinsic && index >= xts.length) throw Error('Invalid extrinsic phase');
    let g = groups.get(index);
    if (!g) {
      g = { perPallet: new Map(), counts: new Map(), moves: [], fees: new Map(), failed: false };
      groups.set(index, g);
    }
    const s = event.section.toLowerCase(),
      m = event.method.toLowerCase(),
      d = event.data;
    if (s === 'system' && m === 'extrinsicfailed') g.failed = true;
    if (s === 'transactionpayment' && m === 'transactionfeepaid') g.fees.set(owner(d[0]), units(d[1]));
    if (s === 'xorfee' && m === 'feewithdrawn' && !g.fees.has(owner(d[0]))) g.fees.set(owner(d[0]), units(d[1]));
    const move = transfer(event);
    if (!move) continue;
    const key = [move.from, move.to, move.amount].join('/');
    const pallet = s + '/' + key,
      count = (g.perPallet.get(pallet) ?? 0) + 1;
    g.perPallet.set(pallet, count);
    // Tokens/Currencies, Balances and Assets can mirror a single movement.
    if (count > (g.counts.get(key) ?? 0)) {
      g.counts.set(key, count);
      g.moves.push({ ...move, event: i, success: true });
    }
  }
  const rows = [];
  for (const [xt, g] of groups) {
    if (g.failed && xt < xts.length && !g.moves.length) {
      const ext = decodeXT(xt);
      if (ext.isSigned && ext.method.section === 'assets' && ext.method.method === 'transfer') {
        const [id, to, amount] = ext.method.args;
        if (asset(id) === xor)
          g.moves.push({
            from: owner(ext.signer),
            to: owner(to),
            amount: units(amount),
            event: 0,
            success: false,
          });
      }
    }
    if (!g.moves.length) continue;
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
      let fee = g.fees.get(a) ?? null;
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
  return { height, hash, parent: body.header.parentHash, timestamp, rows };
}
