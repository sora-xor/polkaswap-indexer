import { readFileSync, readdirSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { hexToU8a, u8aConcat, u8aToHex } from '@polkadot/util';
import { xxhashAsU8a } from '@polkadot/util-crypto';
import { describe, expect, it } from 'vitest';
// @ts-expect-error The operator tool is plain ESM without type declarations.
import { ENTRIES, RUNTIME_FIELDS, WITNESS_LAYOUT, bookId, entry, loadMetadata, reissuePlan, stable, storageKey, witnessLayout } from '../ops/quote-plan-141/review-plan.mjs';

const originalRaw = readFileSync('tests/fixtures/quote-plan-141/quote-oracle-138.json');
const original = JSON.parse(originalRaw.toString('utf8'));
const stageInputs = 'ops/quote-plan-141/stage/inputs';
const [planSha] = readdirSync(stageInputs);
const reissuedRaw = readFileSync(`${stageInputs}/${planSha}/quote-oracle.json`);
const reissued = JSON.parse(reissuedRaw.toString('utf8'));

const review = JSON.parse(readFileSync('ops/quote-plan-141/stage/evidence/quote-plan-review.json', 'utf8'));
// The admitted execution metadata (BLAKE2-256 0x5b277f5e… for spec 138, 0x03de65de… for spec 141).
const metadata = (spec: string) =>
  loadMetadata(u8aToHex(gunzipSync(readFileSync(`tests/fixtures/runtime-141/spec-${spec}.metadata.scale.gz`))));
const entries = (meta: unknown) => Object.fromEntries(ENTRIES.map(([pallet, name]: [string, string]) =>
  [`${pallet}.${name}`, entry(meta, pallet, name)]));

const prefix = (pallet: string, item: string) => u8aConcat(xxhashAsU8a(pallet, 128), xxhashAsU8a(item, 128));
const double = ['Blake2_128Concat', 'Blake2_128Concat'];

function orderBookId(id: string) {
  const [dex, base, quote] = id.split('-');
  const dexId = new Uint8Array(4);
  new DataView(dexId.buffer).setUint32(0, Number(dex), true);
  return u8aConcat(dexId, hexToU8a(base), hexToU8a(quote));
}

describe('spec-141 quote plan review tool', () => {
  it('derives every pinned asset, reserve and order-book key from the storage hashers', () => {
    for (const [asset, meta] of Object.entries<{ key: string }>(original.metadata)) {
      expect(storageKey({ prefix: prefix('Assets', 'AssetInfosV2'), hashers: ['Twox64Concat'] }, [hexToU8a(asset)])).toBe(meta.key);
    }
    const pools = [...original.pools, ...Object.values<{ base: string; target: string; key: string }[]>(original.pathKeys).flat()];
    expect(pools).toHaveLength(4);
    for (const pool of pools) {
      expect(storageKey({ prefix: prefix('PoolXYK', 'Reserves'), hashers: double }, [hexToU8a(pool.base), hexToU8a(pool.target)]))
        .toBe(pool.key);
    }
    expect(original.books).toHaveLength(18);
    for (const book of original.books) {
      const id = orderBookId(book.id);
      expect(storageKey({ prefix: prefix('OrderBook', 'Bids'), hashers: double }, [id])).toBe(book.bidPrefix);
      expect(storageKey({ prefix: prefix('OrderBook', 'Asks'), hashers: double }, [id])).toBe(book.askPrefix);
    }
  });

  it('re-issues the original bytes with only the runtime binding replaced', () => {
    const binding = { height: reissued.height, block: reissued.block, codeHash: reissued.codeHash };
    expect(Buffer.compare(reissuePlan(originalRaw, binding), reissuedRaw)).toBe(0);
    expect(Object.keys(original).filter((key) => JSON.stringify(original[key]) !== JSON.stringify(reissued[key])).sort())
      .toEqual([...RUNTIME_FIELDS].sort());
    expect(reissued.codeHash).toBe('0xca5328a1ad765f11685ef29312535ea5fa49dcfef028038fd61fa48d08deaef6');
  });

  it('refuses an incomplete binding or a plan it cannot locate line by line', () => {
    expect(() => reissuePlan(originalRaw, { height: 1, block: original.block })).toThrow('cannot locate plan line codeHash');
    const compact = Buffer.from(JSON.stringify(original));
    expect(() => reissuePlan(compact, { height: 1, block: original.block, codeHash: original.codeHash })).toThrow('cannot locate');
  });

  it('finds every storage entry the witness reads unchanged from spec 138 to 141 and detects real changes', () => {
    const [before, after] = [metadata('138'), metadata('141')];
    for (const [pallet, name] of ENTRIES) {
      const shape = entry(after, pallet, name).sha256;
      expect(entry(before, pallet, name).sha256).toBe(shape);
      expect(review.storageShapes[`${pallet}.${name}`]).toMatchObject({ shapeSha256Before: shape, shapeSha256After: shape });
    }
    // ProposalOf embeds RuntimeCall, which gained the BridgeHalt pallet in spec 141.
    expect(entry(after, 'Council', 'ProposalOf').sha256).not.toBe(entry(before, 'Council', 'ProposalOf').sha256);
  }, 120_000);

  it('places every field the witness reads at its fixed offsets under both runtimes', () => {
    for (const spec of ['138', '141']) {
      const meta = metadata(spec);
      expect(witnessLayout(meta, entries(meta))).toEqual(WITNESS_LAYOUT);
    }
    expect(review.witnessLayout).toEqual({ ...WITNESS_LAYOUT, runtimes: [138, 141] });
  }, 120_000);

  it('derives every key of the re-issued plan from the spec-141 storage entries', () => {
    const meta = metadata('141');
    const items = entries(meta);
    for (const [asset, info] of Object.entries<{ key: string }>(reissued.metadata)) {
      expect(storageKey(items['Assets.AssetInfosV2'], [hexToU8a(asset)])).toBe(info.key);
    }
    for (const book of reissued.books) {
      const id = bookId(meta, items['OrderBook.OrderBooks'], book.id);
      expect([storageKey(items['OrderBook.Bids'], [id]), storageKey(items['OrderBook.Asks'], [id])]).toEqual([book.bidPrefix, book.askPrefix]);
    }
  }, 120_000);

  it('writes receipts with sorted keys and a final newline', () => {
    expect(stable({ b: 1, a: { d: [{ f: 1, e: 2 }], c: 0 } })).toBe(
      '{\n  "a": {\n    "c": 0,\n    "d": [\n      {\n        "e": 2,\n        "f": 1\n      }\n    ]\n  },\n  "b": 1\n}\n');
  });
});
