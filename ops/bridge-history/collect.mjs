/** Replay an operator-supplied inventory of retained/new bridge extrinsics against canonical block, event and request storage. */
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFileSync, appendFileSync, existsSync } from 'node:fs';
const [release, inventory, destination, canonicalUrl, archiveUrl] = process.argv.slice(2);
const require = createRequire(release + '/package.json');
const esm = (name) => import(pathToFileURL(dirname(require.resolve(name + '/package.json')) + '/index.js').href);
const { WsProvider } = await esm('@polkadot/api');
const { Metadata, TypeRegistry } = await esm('@polkadot/types');
const { compactStripLength, u8aToHex } = await esm('@polkadot/util');
const { blake2AsHex } = await esm('@polkadot/util-crypto');
const { decorateStorage } = await import(
  pathToFileURL(dirname(require.resolve('@polkadot/types/package.json')) + '/metadata/decorate/storage/index.js').href
);
const TYPES = JSON.parse(readFileSync(release + '/dist/src/runtime/sora-legacy-types.json'));
const eventsKey = '0x26aa394eea5630e07c48ae0c9558cef780d41e5e16056765bc8461851072c9d7';
const GENESIS = '0x7e4e32d0feafd4f9c9414b0be86373f9a1efa904809b683453a9af6856d38ad5';
const check = (value, message) => {
  if (!value) throw new Error(message);
};
const archive = new WsProvider(archiveUrl, false, {}, 60000),
  primary = new WsProvider(canonicalUrl, false, {}, 60000);
await Promise.all(
  [archive, primary].map(async (p) => {
    await p.connect();
    await p.isReady;
    check((await p.send('chain_getBlockHash', [0])) === GENESIS, 'genesis');
  }),
);
const send = (method, params) => archive.send(method, params, false);
const bodies = JSON.parse(readFileSync(inventory, 'utf8'));
const remaining = new Map();
const done = new Set();
if (existsSync(destination))
  for (const l of readFileSync(destination, 'utf8').trim().split('\n').filter(Boolean)) {
    const rec = JSON.parse(l);
    done.add(rec.id + '-' + rec.blockHash);
  }
for (const r of bodies) {
  if (done.has(r.id + '-' + r.blockHash)) continue;
  if (!remaining.has(r.blockHeight)) remaining.set(r.blockHeight, []);
  remaining.get(r.blockHeight).push(r);
}
const registries = new Map();
async function registry(code, hash) {
  if (!registries.has(code))
    registries.set(
      code,
      (async () => {
        const raw = await send('state_getMetadata', [hash]);
        const reg = new TypeRegistry();
        reg.register(TYPES);
        const meta = new Metadata(reg, raw);
        reg.setMetadata(meta);
        return { reg, storage: decorateStorage(reg, meta.asLatest, meta.version), metadataHash: blake2AsHex(raw, 256) };
      })().catch((e) => {
        registries.delete(code);
        throw e;
      }),
    );
  return registries.get(code);
}
function decimal(amount, p) {
  check(Number.isSafeInteger(p) && p >= 0 && p <= 255, 'precision');
  if (p === 0) return amount.toString();
  const digits = amount.toString().padStart(p + 1, '0'),
    frac = digits.slice(-p).replace(/0+$/, '');
  return digits.slice(0, -p) + (frac ? '.' + frac : '');
}
function assetId(a) {
  return typeof a === 'string' ? a : a?.code;
}
function move(event, asset, to, amount, fee) {
  const d = event.data.toJSON();
  let v, recipient, id;
  if (event.section === 'tokens' && ['Transfer', 'Deposited', 'Endowed'].includes(event.method)) {
    id = assetId(d[0]);
    recipient = d.at(-2);
    v = d.at(-1);
  } else if (event.section === 'balances' && ['Transfer', 'Deposited', 'Endowed'].includes(event.method)) {
    id = '0x0200000000000000000000000000000000000000000000000000000000000000';
    recipient = d.at(-2);
    v = d.at(-1);
  } else if (event.section === 'assets' && event.method === 'Transfer') {
    const idx = d.findIndex((a) => assetId(a) === asset);
    if (idx !== 0 && idx !== 2) return null;
    id = asset;
    recipient = d[idx === 2 ? 1 : 2];
    v = d[3];
  } else return null;
  if (id !== asset || recipient !== to) return null;
  const recv = BigInt(v);
  return recv === amount || (fee === true && recv > 0n && recv < amount) ? recv : null;
}
async function readState(runtime, fn, args, hash) {
  const key = u8aToHex(compactStripLength(fn(...args))[1]);
  const raw = await send('state_getStorage', [key, hash]);
  if (!raw) return null;
  return runtime.reg.createType(runtime.reg.createLookupType(fn.meta.type.asMap.value), raw).toJSON();
}
async function one(height, candidates) {
  const hash = candidates[0].blockHash;
  check(
    candidates.every((r) => r.blockHash === hash),
    'candidate fork',
  );
  const [witness, archash, header] = await Promise.all([
    primary.send('chain_getBlockHash', [height], false),
    send('chain_getBlockHash', [height]),
    send('chain_getHeader', [hash]),
  ]);
  check(witness === hash && archash === hash && Number(header.number) === height, 'canonical height');
  const [body, rawEvents, code, stateCode] = await Promise.all([
    send('chain_getBlock', [hash]),
    send('state_getStorage', [eventsKey, hash]),
    send('state_getStorageHash', ['0x3a636f6465', header.parentHash]),
    send('state_getStorageHash', ['0x3a636f6465', hash]),
  ]);
  const runtime = await registry(code, header.parentHash),
    state = code === stateCode ? runtime : await registry(stateCode, hash);
  const canonicalHeader = runtime.reg.createType('Header', body.block.header);
  check(canonicalHeader.hash.toHex() === hash, 'body header');
  const events = runtime.reg.createType('Vec<EventRecord>', rawEvents);
  check(events.toHex() === rawEvents, 'events bytes');
  const txIds = body.block.extrinsics.map((raw) => blake2AsHex(raw, 256));
  const rows = [];
  for (const r of candidates) {
    const matched = txIds.indexOf(r.id);
    check(matched >= 0, 'tx identity');
    const ext = runtime.reg.createType('Extrinsic', body.block.extrinsics[matched]);
    const module = ext.method.section,
      method = ext.method.method;
    check(r.module === module && r.method === method, 'method');
    const row = { id: r.id, blockHeight: height, blockHash: hash, module, method, transfer: null };
    const ev = events
      .filter((x) => x.phase.isApplyExtrinsic && x.phase.asApplyExtrinsic.toNumber() === matched)
      .map((x) => x.event);
    const named = (sec, method) => ev.filter((e) => e.section === sec && e.method === method);
    const args = ext.method.toJSON().args;
    if (r.rawCall) check(args.call === r.rawCall, 'bound retained call');
    if (named('system', 'ExtrinsicFailed').length) {
      rows.push(row);
      continue;
    }
    const precision = async (asset) => {
      const fn = state.storage.assets.assetInfosV2 || state.storage.assets.assetInfos;
      const info = await readState(state, fn, [asset], hash);
      return Array.isArray(info) ? info[2] : info?.precision;
    };
    if (module === 'ethBridge') {
      const registered = named('ethBridge', 'RequestRegistered');
      check(registered.length === 1, 'outgoing registration');
      const asset = assetId(args.asset_id ?? args.assetId),
        to = args.to;
      row.transfer = {
        amount: decimal(BigInt(args.amount), await precision(asset)),
        assetId: asset,
        requestHash: registered[0].data[0].toHex(),
        sidechainAddress: to,
        to,
      };
    } else {
      const finished = named('ethBridge', 'IncomingRequestFinalized');
      if (!finished.length) {
        rows.push(row);
        continue;
      }
      check(finished.length === 1, 'multiple finalizations');
      const call = runtime.reg.createType('Call', args.call),
        inner = call.toJSON().args;
      if (call.section !== 'ethBridge' || !['importIncomingRequest', 'finalizeIncomingRequest'].includes(call.method)) {
        rows.push(row);
        continue;
      }
      const sora = finished[0].data[0].toHex();
      let network = inner.network_id ?? inner.networkId;
      if (call.method === 'importIncomingRequest') {
        const load = inner.load_incoming_request ?? inner.loadIncomingRequest;
        const tx = load?.transaction;
        if (!tx) {
          rows.push(row);
          continue;
        }
        network = tx.networkId ?? tx.network_id;
      } else check(inner.hash === sora, 'finalized request');
      const stored = await readState(state, state.storage.ethBridge.requests, [network, sora], hash);
      check(stored && Array.isArray(stored.incoming) && stored.incoming[1] === sora, 'registered request');
      const t = stored.incoming[0].transfer;
      if (t) {
        const asset = assetId(t.assetId ?? t.asset_id),
          from = t.from,
          to = t.to,
          requestHash = t.txHash ?? t.tx_hash;
        const statuses = named('bridgeProxy', 'RequestStatusUpdate');
        if (statuses.length)
          check(
            statuses.some((e) => e.data[0].toHex() === requestHash && e.data[1].toString() === 'Done'),
            'request status',
          );
        const movement = ev.map((e) => move(e, asset, to, BigInt(t.amount), t.shouldTakeFee)).find((v) => v !== null);
        check(movement !== undefined, 'confirmed movement');
        row.transfer = {
          amount: decimal(movement, await precision(asset)),
          assetId: asset,
          requestHash,
          sidechainAddress: from,
          to,
        };
      }
    }
    rows.push(row);
  }
  for (const row of rows) appendFileSync(destination, JSON.stringify(row) + '\n', { mode: 0o600 });
}
const entries = [...remaining].sort(([a], [b]) => b - a);
let next = 0,
  failed = 0;
async function worker() {
  for (;;) {
    const item = entries[next++];
    if (!item) return;
    try {
      await one(...item);
    } catch (e) {
      failed++;
      console.error(item[0], String(e.message).slice(0, 230));
    }
  }
}
await Promise.all(Array.from({ length: 2 }, worker));
await Promise.all([primary.disconnect(), archive.disconnect()]);
console.log(JSON.stringify({ groups: entries.length, failed }));
process.exitCode = failed ? 1 : 0;
