#!/usr/bin/env node
/**
 * Re-issue the inherited price-quote storage plan for a reviewed SORA runtime upgrade.
 *
 * The Stats acceptance (`full_before_campaign.py`) reads asset metadata, XYK reserves and
 * order-book levels at the API's own finalized block and refuses any runtime whose `:code`
 * differs from its plan. This tool is read-only. It
 *
 * 1. loads the original pinned plan, the reviewed runtime-upgrades document and both
 *    execution-metadata blobs, and checks their pins and BLAKE2-256 hashes;
 * 2. compares every storage entry the quote witness reads (hashers, key and value types,
 *    resolved recursively) between the two runtimes;
 * 3. re-derives every storage key and prefix in the plan from the new metadata;
 * 4. at one finalized block executed by the new runtime, on every node, re-verifies the
 *    runtime version, `:code`, metadata, each asset-metadata digest and precision, each
 *    XYK reserve value, each order-book entry and the complete order-book directory, and
 *    decodes every stored price level and limit order to prove the witness's byte offsets;
 * 5. writes the new plan (the original bytes with only `height`, `block` and `codeHash`
 *    replaced) and a review receipt.
 *
 * Usage:
 *   node review-plan.mjs --original quote-oracle.json --original-sha <sha256> \
 *     --upgrades runtime-upgrades.json --upgrades-sha <sha256> \
 *     --metadata-before metadata-138.hex.gz --metadata-after metadata-141.hex.gz \
 *     --rpc wss://ws.mof.sora.org --rpc wss://mof2.sora.org/archive [--height N] \
 *     --out-plan quote-oracle.json --out-review quote-plan-review.json
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { HttpProvider, WsProvider } from '@polkadot/rpc-provider';
import { Metadata, TypeRegistry } from '@polkadot/types';
import { hexToU8a, u8aConcat, u8aEq, u8aToBigInt, u8aToHex } from '@polkadot/util';
import { blake2AsHex, blake2AsU8a, xxhashAsU8a } from '@polkadot/util-crypto';

/** Every storage entry the quote witness reads, by pallet storage prefix and item name. */
export const ENTRIES = [
  ['Assets', 'AssetInfosV2'], ['PoolXYK', 'Reserves'], ['OrderBook', 'OrderBooks'],
  ['OrderBook', 'Bids'], ['OrderBook', 'Asks'], ['OrderBook', 'LimitOrders'],
];
export const RUNTIME_FIELDS = ['height', 'block', 'codeHash'];
const CODE_KEY = '0x3a636f6465';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const fail = (message) => { throw new Error(message); };
const require = (condition, message) => { if (!condition) fail(message); };

/** Stable JSON: sorted keys, two-space indentation and a final newline. */
export function stable(value) {
  const sort = (v) => Array.isArray(v) ? v.map(sort) :
    (v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])])) : v);
  return JSON.stringify(sort(value), null, 2) + '\n';
}

function args(argv) {
  const out = { rpc: [] };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i].replace(/^--/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    require(argv[i].startsWith('--') && i + 1 < argv.length, 'invalid arguments');
    if (key === 'rpc') out.rpc.push(argv[i + 1]); else out[key] = argv[i + 1];
  }
  return out;
}

/** Decode one V14 metadata blob into its own registry. */
export function loadMetadata(hex) {
  const registry = new TypeRegistry();
  const metadata = new Metadata(registry, hex);
  registry.setMetadata(metadata);
  require(metadata.version === 14, 'expected V14 metadata');
  return { registry, v14: metadata.asV14 };
}

/** Structural shape of a portable type: path, parameters and definition, resolved recursively. */
export function shape(lookup, id, stack = new Set()) {
  const type = lookup.getSiType(id);
  const path = type.path.map(String).join('::');
  if (stack.has(id)) return { ref: path || 'recursive' };
  stack.add(id);
  const sub = (t) => shape(lookup, t.toNumber(), stack);
  const fields = (list) => list.map((f) => ({ name: f.name.isSome ? f.name.unwrap().toString() : null, type: sub(f.type) }));
  const def = type.def;
  let body;
  if (def.isComposite) body = { composite: fields(def.asComposite.fields) };
  else if (def.isVariant) {
    body = { variant: def.asVariant.variants.map((v) => ({ name: v.name.toString(), index: v.index.toNumber(), fields: fields(v.fields) })) };
  } else if (def.isSequence) body = { sequence: sub(def.asSequence.type) };
  else if (def.isArray) body = { array: { len: def.asArray.len.toNumber(), type: sub(def.asArray.type) } };
  else if (def.isTuple) body = { tuple: def.asTuple.map(sub) };
  else if (def.isPrimitive) body = { primitive: def.asPrimitive.type };
  else if (def.isCompact) body = { compact: sub(def.asCompact.type) };
  else if (def.isBitSequence) body = { bitSequence: [sub(def.asBitSequence.bitStoreType), sub(def.asBitSequence.bitOrderType)] };
  else fail('unsupported type definition ' + def.type);
  const params = type.params.map((p) => ({ name: p.name.toString(), type: p.type.isSome ? sub(p.type.unwrap()) : null }));
  stack.delete(id);
  return { path, params, def: body };
}

/** Locate one storage entry and describe its hashers, key and value shapes. */
export function entry(meta, palletName, itemName) {
  const pallet = meta.v14.pallets.find((p) => p.storage.isSome && p.storage.unwrap().prefix.toString() === palletName);
  require(pallet, 'missing pallet storage ' + palletName);
  const item = pallet.storage.unwrap().items.find((i) => i.name.toString() === itemName);
  require(item && item.type.isMap, 'missing map storage ' + palletName + '.' + itemName);
  const map = item.type.asMap;
  const lookup = meta.v14.lookup;
  const described = {
    modifier: item.modifier.type,
    hashers: map.hashers.map((h) => h.type),
    key: shape(lookup, map.key.toNumber()),
    value: shape(lookup, map.value.toNumber()),
  };
  return {
    ...described,
    keyType: lookup.getTypeDef(map.key.toNumber()).type,
    valueType: lookup.getTypeDef(map.value.toNumber()).type,
    keyId: map.key.toNumber(),
    valueId: map.value.toNumber(),
    sha256: sha256(Buffer.from(JSON.stringify(described))),
    prefix: u8aConcat(xxhashAsU8a(palletName, 128), xxhashAsU8a(itemName, 128)),
  };
}

const HASHERS = {
  Blake2_128Concat: (d) => u8aConcat(blake2AsU8a(d, 128), d),
  Twox64Concat: (d) => u8aConcat(xxhashAsU8a(d, 64), d),
  Identity: (d) => d,
};

/** Storage key (or prefix, with fewer parts) from the entry's own hashers. */
export function storageKey(item, parts) {
  require(parts.length <= item.hashers.length, 'too many key parts');
  return u8aToHex(u8aConcat(item.prefix, ...parts.map((part, i) => {
    const hash = HASHERS[item.hashers[i]];
    require(hash, 'unsupported hasher ' + item.hashers[i]);
    return hash(part);
  })));
}

/** Book ids are `<dexId>-<base>-<quote>`; encode them as the runtime's OrderBookId. */
export function bookId(meta, item, id) {
  const match = /^(\d+)-(0x[0-9a-f]{64})-(0x[0-9a-f]{64})$/.exec(id);
  require(match, 'unexpected order-book id ' + id);
  const dex = new Uint8Array(4);
  new DataView(dex.buffer).setUint32(0, Number(match[1]), true);
  const bytes = u8aConcat(dex, hexToU8a(match[2]), hexToU8a(match[3]));
  const decoded = meta.registry.createType(meta.registry.createLookupType(item.keyId), bytes);
  const json = decoded.toJSON();
  require(u8aEq(decoded.toU8a(), bytes) && json.dexId === Number(match[1]) &&
    json.base.code === match[2] && json.quote.code === match[3], 'order-book id encoding differs ' + id);
  return bytes;
}

function assetBytes(meta, item, asset) {
  const keyType = meta.registry.createLookupType(meta.v14.lookup.getSiType(item.keyId).def.isTuple ?
    meta.v14.lookup.getSiType(item.keyId).def.asTuple[0].toNumber() : item.keyId);
  const bytes = hexToU8a(asset);
  const decoded = meta.registry.createType(keyType, bytes);
  require(bytes.length === 32 && u8aEq(decoded.toU8a(), bytes) && decoded.toJSON().code === asset, 'asset id encoding differs ' + asset);
  return bytes;
}

/**
 * Replace exactly the three runtime-binding lines of a plan; every other byte stays the original's.
 * @param {Buffer} originalRaw the pinned original plan bytes
 * @param {{height: number, block: string, codeHash: string}} binding the reviewed runtime binding
 * @returns {Buffer} the re-issued plan bytes
 */
export function reissuePlan(originalRaw, binding) {
  const original = JSON.parse(originalRaw);
  let text = originalRaw.toString('utf8');
  for (const field of RUNTIME_FIELDS) {
    const line = `\n  "${field}": ${JSON.stringify(original[field])},\n`;
    require(field in binding && text.split(line).length === 2, 'cannot locate plan line ' + field);
    text = text.replace(line, `\n  "${field}": ${JSON.stringify(binding[field])},\n`);
  }
  require(JSON.stringify(JSON.parse(text)) === JSON.stringify({ ...original, ...binding }), 'new plan differs outside its runtime binding');
  return Buffer.from(text, 'utf8');
}

const leInt = (bytes) => u8aToBigInt(bytes, { isLe: true });

/**
 * Read one order-book side exactly as the quote witness does and decode the same bytes with the runtime types.
 * The witness parses the 33-byte price key, the compact order-id vector and fixed LimitOrder offsets
 * (id 0:16, side 48, price 49:66, amount 83:99, expiresAt 116:120); every one must equal the decoded field.
 */
async function bookSide(p, hash, meta, items, prefix, idBytes, sideIndex, height) {
  const level = items['OrderBook.Bids'];
  const limit = items['OrderBook.LimitOrders'];
  const priceType = meta.registry.createLookupType(meta.v14.lookup.getSiType(level.keyId).def.asTuple[1].toNumber());
  const vectorType = meta.registry.createLookupType(level.valueId);
  const orderType = meta.registry.createLookupType(limit.valueId);
  const limitPrefix = u8aToHex(limit.prefix);
  const result = { levels: 0, orders: 0, missingOrders: 0, livePrices: [] };
  for (const key of await keysUnder(p, prefix, hash)) {
    const extra = hexToU8a('0x' + key.slice(prefix.length));
    require(extra.length === 33 && u8aEq(blake2AsU8a(extra.slice(16), 128), extra.slice(0, 16)), 'unexpected price key ' + key);
    const price = meta.registry.createType(priceType, extra.slice(16));
    require(u8aEq(price.toU8a(), extra.slice(16)) && extra[32] === (price.isDivisible.isTrue ? 1 : 0), 'price key differs from the runtime price');
    const raw = hexToU8a(await p.send('state_getStorage', [key, hash]));
    const ids = meta.registry.createType(vectorType, raw);
    const mode = raw[0] & 3;
    require(mode < 3 && u8aEq(ids.toU8a(), raw), 'order vector differs from the runtime vector');
    const width = [1, 2, 4][mode];
    const count = Number(leInt(raw.slice(0, width)) >> 2n);
    require(count === ids.length && raw.length === width + 16 * count, 'witness order-vector parse differs');
    result.levels += 1;
    for (let i = 0; i < count; i++) {
      const orderId = raw.slice(width + 16 * i, width + 16 * (i + 1));
      const witnessKey = limitPrefix + prefix.slice(66) + u8aToHex(blake2AsU8a(orderId, 128)).slice(2) + u8aToHex(orderId).slice(2);
      require(leInt(orderId) === ids[i].toBigInt() && witnessKey === storageKey(limit, [idBytes, orderId]),
        'witness limit-order key differs from the runtime key');
      const stored = await p.send('state_getStorage', [witnessKey, hash]);
      if (stored === null) { result.missingOrders += 1; continue; }
      const bytes = hexToU8a(stored);
      const order = meta.registry.createType(orderType, bytes);
      require(bytes.length === 120 && u8aEq(order.toU8a(), bytes) && u8aEq(bytes.slice(0, 16), orderId) &&
        order.id.toBigInt() === leInt(orderId) && bytes[48] === order.side.index &&
        u8aEq(bytes.slice(49, 66), order.price.toU8a()) && leInt(bytes.slice(83, 99)) === order.amount.inner.toBigInt() &&
        Number(leInt(bytes.slice(116, 120))) === order.expiresAt.toNumber(), 'witness byte offsets differ from the runtime LimitOrder');
      result.orders += 1;
      // The witness's live-order predicate, apart from the API book status it reads separately.
      if (bytes[48] === sideIndex && u8aEq(bytes.slice(49, 66), extra.slice(16)) && extra[32] === 1 &&
          leInt(bytes.slice(83, 99)) > 0n && Number(leInt(bytes.slice(116, 120))) > height) {
        result.livePrices.push(leInt(extra.slice(16, 32)).toString());
        break;
      }
    }
  }
  return result;
}

/** The fixed byte positions the quote witness reads from a 120-byte LimitOrder and a 33-byte price key. */
export const WITNESS_LAYOUT = {
  limitOrderBytes: 120, idBytes: [0, 16], sideByte: 48, priceBytes: [49, 66], amountBytes: [83, 99],
  expiresAtBytes: [116, 120], priceKeyBytes: 33, buySide: 0, sellSide: 1,
};

/**
 * Encode a LimitOrder, a price-level key and an order-id vector with one runtime's own types and require every
 * position the witness reads to hold the intended field. Independent of whether any order is stored on chain.
 */
export function witnessLayout(meta, items) {
  const registry = meta.registry;
  const level = items['OrderBook.Bids'];
  const limit = items['OrderBook.LimitOrders'];
  const priceType = registry.createLookupType(meta.v14.lookup.getSiType(level.keyId).def.asTuple[1].toNumber());
  const value = { inner: 123456789012345678901234567n, isDivisible: true };
  const price = registry.createType(priceType, value).toU8a();
  const fields = { id: 0x0102030405060708090a0b0c0d0e0f10n, owner: '0x' + '22'.repeat(32), side: 'Sell', price: value,
    originalAmount: { inner: 777n, isDivisible: true }, amount: { inner: 0x1112131415161718191a1b1c1d1e1f20n, isDivisible: true },
    time: 0x2122232425262728n, lifespan: 0x3132333435363738n, expiresAt: 0x41424344 };
  const order = registry.createType(registry.createLookupType(limit.valueId), fields);
  const bytes = order.toU8a();
  const L = WITNESS_LAYOUT;
  const buy = registry.createType(registry.createLookupType(limit.valueId), { ...fields, side: 'Buy' }).toU8a();
  require(price.length === 17 && price[16] === 1 && leInt(price.slice(0, 16)) === value.inner, 'price key layout differs');
  require(bytes.length === L.limitOrderBytes && leInt(bytes.slice(...L.idBytes)) === fields.id &&
    bytes[L.sideByte] === L.sellSide && buy[L.sideByte] === L.buySide && u8aEq(bytes.slice(...L.priceBytes), price) &&
    leInt(bytes.slice(...L.amountBytes)) === fields.amount.inner &&
    Number(leInt(bytes.slice(...L.expiresAtBytes))) === fields.expiresAt, 'LimitOrder layout differs from the witness offsets');
  const vector = registry.createType(registry.createLookupType(level.valueId), [1n, 2n, 3n]).toU8a();
  require(vector.length === 1 + 3 * 16 && (vector[0] & 3) === 0 && vector[0] >> 2 === 3 &&
    leInt(vector.slice(1 + 16, 1 + 32)) === 2n, 'order-id vector layout differs from the witness parse');
  require(16 + price.length === L.priceKeyBytes, 'price key length differs');
  return L;
}

async function connect(url) {
  const provider = url.startsWith('http') ? new HttpProvider(url) : new WsProvider(url, false);
  if (!url.startsWith('http')) { await provider.connect(); await provider.isReady; }
  return provider;
}

/** All keys below a prefix, paged; the quote witness itself refuses pages of 256 or more. */
async function keysUnder(provider, prefix, hash) {
  const keys = [];
  for (let start = null; ;) {
    const page = await provider.send('state_getKeysPaged', [prefix, 1000, start, hash]);
    keys.push(...page);
    if (page.length < 1000) return keys;
    start = page[page.length - 1];
  }
}

export async function review(options) {
  const originalRaw = readFileSync(options.original);
  require(sha256(originalRaw) === options.originalSha, 'original plan pin differs');
  const original = JSON.parse(originalRaw);
  require(JSON.stringify(Object.keys(original)) === JSON.stringify([...RUNTIME_FIELDS, 'pathKeys', 'metadata', 'pools', 'books']),
    'unexpected original plan fields');
  const upgradesRaw = readFileSync(options.upgrades);
  require(sha256(upgradesRaw) === options.upgradesSha, 'runtime upgrades pin differs');
  const upgrades = JSON.parse(upgradesRaw);
  const upgrade = upgrades.upgrades.at(-1);
  const previous = upgrades.upgrades.at(-2) ?? upgrades.base;
  require(original.codeHash === upgrades.base.executionCodeHash, 'original plan is not bound to the admitted final runtime');

  const hexOf = (file) => gunzipSync(readFileSync(file)).toString('utf8').trim();
  const beforeHex = hexOf(options.metadataBefore);
  const afterHex = hexOf(options.metadataAfter);
  require(blake2AsHex(beforeHex, 256) === previous.metadataHash, 'previous metadata hash differs');
  require(blake2AsHex(afterHex, 256) === upgrade.metadataHash, 'upgraded metadata hash differs');
  const before = loadMetadata(beforeHex);
  const after = loadMetadata(afterHex);

  const shapes = {};
  const items = {};
  for (const [pallet, name] of ENTRIES) {
    const old = entry(before, pallet, name);
    const cur = entry(after, pallet, name);
    require(old.sha256 === cur.sha256 && u8aEq(old.prefix, cur.prefix), `storage shape changed: ${pallet}.${name}`);
    items[pallet + '.' + name] = cur;
    shapes[pallet + '.' + name] = { hashers: cur.hashers, keyType: cur.keyType, valueType: cur.valueType,
      modifier: cur.modifier, shapeSha256Before: old.sha256, shapeSha256After: cur.sha256 };
  }

  // Every key and prefix in the plan must follow from the new runtime's own metadata.
  const derived = { assets: {}, pools: {}, books: {} };
  const infos = items['Assets.AssetInfosV2'];
  for (const [asset, meta] of Object.entries(original.metadata)) {
    require(storageKey(infos, [assetBytes(after, infos, asset)]) === meta.key, 'asset metadata key differs ' + asset);
    derived.assets[asset] = meta;
  }
  const reserves = items['PoolXYK.Reserves'];
  const pools = [...original.pools, ...Object.values(original.pathKeys).flat()];
  for (const pool of pools) {
    const key = storageKey(reserves, [assetBytes(after, reserves, pool.base), assetBytes(after, reserves, pool.target)]);
    require(key === pool.key, 'XYK reserve key differs ' + pool.base + '-' + pool.target);
    derived.pools[pool.base + '-' + pool.target] = pool.key;
  }
  const books = items['OrderBook.OrderBooks'];
  for (const book of original.books) {
    const id = bookId(after, books, book.id);
    require(storageKey(items['OrderBook.Bids'], [id]) === book.bidPrefix &&
      storageKey(items['OrderBook.Asks'], [id]) === book.askPrefix, 'order-book prefix differs ' + book.id);
    derived.books[book.id] = { key: storageKey(books, [id]), bidPrefix: book.bidPrefix, askPrefix: book.askPrefix };
  }
  const limitPrefix = u8aToHex(items['OrderBook.LimitOrders'].prefix);
  // The witness's fixed byte offsets hold the intended fields under both runtimes' own types.
  const itemsBefore = Object.fromEntries(ENTRIES.map(([pallet, name]) => [pallet + '.' + name, entry(before, pallet, name)]));
  require(JSON.stringify(witnessLayout(before, itemsBefore)) === JSON.stringify(witnessLayout(after, items)),
    'witness layout differs between runtimes');
  for (const name of ['OrderBook.Bids', 'OrderBook.Asks', 'OrderBook.LimitOrders']) {
    require(JSON.stringify(items[name].hashers) === '["Blake2_128Concat","Blake2_128Concat"]', 'unexpected hashers ' + name);
  }

  // Re-verify at one finalized block executed by the new runtime on every node.
  require(options.rpc.length >= 2, 'at least two independent nodes are required');
  const providers = [];
  for (const url of options.rpc) providers.push([url, await connect(url)]);
  try {
    const finalized = [];
    for (const [, p] of providers) {
      const head = await p.send('chain_getHeader', [await p.send('chain_getFinalizedHead', [])]);
      finalized.push(parseInt(head.number, 16));
    }
    const height = options.height ? Number(options.height) : Math.min(...finalized);
    require(Number.isSafeInteger(height) && height > upgrade.enactmentBlock && finalized.every((n) => n >= height),
      'review height must be finalized and executed by the reviewed runtime');
    const nodes = [];
    const observed = { assets: {}, pools: {}, books: {} };
    let block;
    for (const [url, p] of providers) {
      const hash = await p.send('chain_getBlockHash', [height]);
      block ??= hash;
      require(hash === block, 'nodes disagree on the review block');
      const version = await p.send('state_getRuntimeVersion', [hash]);
      const code = await p.send('state_getStorageHash', [CODE_KEY, hash]);
      const metadataHash = blake2AsHex(await p.send('state_getMetadata', [hash]), 256);
      require(version.specVersion === upgrade.specVersion && version.transactionVersion === upgrade.transactionVersion &&
        code === upgrade.executionCodeHash && metadataHash === upgrade.metadataHash, 'review block is not the reviewed runtime: ' + url);
      for (const [asset, meta] of Object.entries(original.metadata)) {
        require(await p.send('state_getStorageHash', [meta.key, hash]) === meta.digest, 'asset metadata digest differs ' + asset);
        const raw = await p.send('state_getStorage', [meta.key, hash]);
        const value = after.registry.createType(after.registry.createLookupType(infos.valueId), hexToU8a(raw)).toJSON();
        require(value.precision === meta.precision, 'asset precision differs ' + asset);
        observed.assets[asset] = { symbol: Buffer.from(hexToU8a(value.symbol)).toString('utf8'), precision: value.precision };
      }
      for (const pool of pools) {
        const raw = await p.send('state_getStorage', [pool.key, hash]);
        require(typeof raw === 'string' && hexToU8a(raw).length === 32, 'unexpected XYK reserve value');
        const v = after.registry.createType(after.registry.createLookupType(reserves.valueId), hexToU8a(raw)).toJSON()
          .map((amount) => BigInt(amount).toString());
        const pair = pool.base + '-' + pool.target;
        observed.pools[pair] ??= v;
        require(JSON.stringify(observed.pools[pair]) === JSON.stringify(v), 'nodes disagree on reserves ' + pair);
      }
      const directory = (await keysUnder(p, u8aToHex(books.prefix), hash)).sort();
      require(JSON.stringify(directory) === JSON.stringify(Object.values(derived.books).map((b) => b.key).sort()),
        'on-chain order-book directory differs from the plan: ' + url);
      for (const book of original.books) {
        const raw = await p.send('state_getStorage', [derived.books[book.id].key, hash]);
        const value = after.registry.createType(after.registry.createLookupType(books.valueId), hexToU8a(raw)).toJSON();
        const id = bookId(after, books, book.id);
        const bids = await bookSide(p, hash, after, items, book.bidPrefix, id, 0, height);
        const asks = await bookSide(p, hash, after, items, book.askPrefix, id, 1, height);
        require(bids.levels < 256 && asks.levels < 256, 'order-book sample would truncate ' + book.id);
        const seen = { status: value.status, bidLevels: bids.levels, askLevels: asks.levels, orders: bids.orders + asks.orders,
          missingOrders: bids.missingOrders + asks.missingOrders, liveBids: bids.livePrices, liveAsks: asks.livePrices };
        observed.books[book.id] ??= seen;
        require(JSON.stringify(observed.books[book.id]) === JSON.stringify(seen), 'nodes disagree on book ' + book.id);
      }
      nodes.push({ endpoint: url, finalized: finalized[nodes.length], blockHash: hash, specVersion: version.specVersion,
        transactionVersion: version.transactionVersion, codeHash: code, metadataHash });
    }

    const sides = Object.values(observed.books);
    // Live levels at the review block; stored orders (if any) were decoded and matched to the offsets above.
    const orderEncoding = { levels: sides.reduce((n, b) => n + b.bidLevels + b.askLevels, 0),
      storedOrders: sides.reduce((n, b) => n + b.orders, 0), missingOrders: sides.reduce((n, b) => n + b.missingOrders, 0) };
    const planRaw = reissuePlan(originalRaw, { height, block, codeHash: upgrade.executionCodeHash });
    const receipt = {
      schema: 'pi-quote-plan-review-v1',
      previousPlanSha256: options.originalSha,
      planSha256: sha256(planRaw),
      runtimeUpgradesSha256: options.upgradesSha,
      changedFields: [...RUNTIME_FIELDS].sort(),
      previousCodeHash: previous.executionCodeHash,
      codeHash: upgrade.executionCodeHash,
      previousSpecVersion: upgrade.previousSpecVersion,
      specVersion: upgrade.specVersion,
      transactionVersion: upgrade.transactionVersion,
      enactmentBlock: upgrade.enactmentBlock,
      metadataBefore: { gzipSha256: sha256(readFileSync(options.metadataBefore)), blake2: previous.metadataHash },
      metadataAfter: { gzipSha256: sha256(readFileSync(options.metadataAfter)), blake2: upgrade.metadataHash },
      storageShapes: shapes,
      unchangedStorageShapes: true,
      keysDerivedFromMetadata: { assets: Object.keys(derived.assets).length, pools: pools.length, books: original.books.length },
      limitOrderPrefix: limitPrefix,
      height,
      block,
      nodes,
      assets: observed.assets,
      reserves: observed.pools,
      books: observed.books,
      bookDirectoryComplete: true,
      orderEncoding,
      witnessLayout: { ...WITNESS_LAYOUT, runtimes: [upgrade.previousSpecVersion, upgrade.specVersion] },
      readOnly: true,
    };
    return { planRaw, receipt };
  } finally {
    for (const [, p] of providers) await p.disconnect();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const options = args(process.argv.slice(2));
  const { planRaw, receipt } = await review(options);
  writeFileSync(options.outPlan, planRaw);
  writeFileSync(options.outReview, stable(receipt));
  console.log(JSON.stringify({ plan: options.outPlan, planSha256: receipt.planSha256, height: receipt.height, block: receipt.block }));
  process.exit(0);
}
