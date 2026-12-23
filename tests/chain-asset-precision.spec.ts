import { Struct, TypeRegistry, u8 } from '@polkadot/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readConfig } from '../src/config.js';
import { MemoryRepository } from '../src/repository/memory.js';
import { ChainIndexer } from '../src/worker/chain.js';

const ID = `0x${'02'.repeat(32)}`;
type Asset = { id: string; symbol: string; name: string; decimals: number; supply: bigint };
const worker = new ChainIndexer(readConfig(), new MemoryRepository()) as unknown as {
  parseHistoricalAssetInfo(id: string, value: unknown): Asset | null;
};

/** Real SCALE Struct/Option/u8 codecs, with the current asset-metadata field layout. */
function fixture(precision = 18, symbol = 'XOR', name = 'SORA Nexus') {
  const registry = new TypeRegistry();
  registry.register({ HistoricalAssetMetadata: { symbol: 'Bytes', name: 'Bytes', precision: 'u8',
    isMintable: 'bool', contentSource: 'Option<Bytes>', description: 'Option<Bytes>' } });
  const value = registry.createType<Struct>('HistoricalAssetMetadata', {
    symbol, name, precision, isMintable: true, contentSource: 'ipfs://retained', description: 'Retained description',
  });
  const decoded = registry.createType<Struct>('HistoricalAssetMetadata', value.toU8a());
  expect(decoded.toHex()).toBe(value.toHex());
  return { registry, value: decoded };
}

afterEach(() => vi.restoreAllMocks());

describe('historical asset precision conversion', () => {
  it.each([0, 1, 6, 18, 19, 255])('preserves actual u8 precision %i without locale formatting', precision => {
    const { value } = fixture(precision);
    const codec = value.get('precision')!;
    expect(codec).toBeInstanceOf(u8);
    const locale = vi.spyOn(Number.prototype, 'toLocaleString');
    const result = worker.parseHistoricalAssetInfo(ID, value);
    expect(result).toEqual({ id: ID, symbol: 'XOR', name: 'SORA Nexus', decimals: precision, supply: 0n });
    expect(locale).not.toHaveBeenCalled();
    expect(value.get('precision')!.toJSON()).toBe(precision);
  });

  it.each([['XOR', 'SORA Nexus'], ['日本語', '名前'], ['0xfffe', '0x8081'], ['', '']])(
    'preserves full human byte-string normalization for %s / %s', (symbol, name) => {
      const { value } = fixture(18, symbol, name);
      const original = value.toHuman() as Record<string, unknown>;
      expect(worker.parseHistoricalAssetInfo(ID, value)).toEqual({ id: ID, symbol: String(original.symbol),
        name: String(original.name), decimals: 18, supply: 0n });
    },
  );

  it('unwraps Some and returns null for None without mutating the codec', () => {
    const { registry, value } = fixture();
    const some = registry.createType('Option<HistoricalAssetMetadata>', value), before = some.toHex();
    expect(worker.parseHistoricalAssetInfo(ID, some)?.decimals).toBe(18);
    expect(some.toHex()).toBe(before);
    expect(worker.parseHistoricalAssetInfo(ID, registry.createType('Option<HistoricalAssetMetadata>'))).toBeNull();
  });

  it('retains conversion and whole-value fallback for unused malformed fields', () => {
    const { value } = fixture();
    const description = vi.spyOn(value.get('description')!, 'toHuman').mockImplementation(() => { throw Error('bad field'); });
    const originalFallback = value.toJSON() as Record<string, unknown>;
    expect(worker.parseHistoricalAssetInfo(ID, value)).toEqual({ id: ID,
      symbol: String(originalFallback.symbol), name: String(originalFallback.name), decimals: 18, supply: 0n });
    expect(description).toHaveBeenCalled();
  });

  it('does not retry human conversion after a field throws once', () => {
    const { value } = fixture();
    const field = value.get('description')!, original = field.toHuman.bind(field);
    const description = vi.spyOn(field, 'toHuman').mockImplementationOnce(() => { throw Error('first conversion failed'); })
      .mockImplementation(original);
    const originalFallback = value.toJSON() as Record<string, unknown>;
    expect(worker.parseHistoricalAssetInfo(ID, value)).toEqual({ id: ID,
      symbol: String(originalFallback.symbol), name: String(originalFallback.name), decimals: 18, supply: 0n });
    expect(description).toHaveBeenCalledOnce();
  });

  it('falls back to the original whole-value conversion when numeric serialization throws', () => {
    const { value } = fixture();
    vi.spyOn(value.get('precision')!, 'toJSON').mockImplementation(() => { throw Error('bad numeric serialization'); });
    expect(worker.parseHistoricalAssetInfo(ID, value)).toEqual({ id: ID, symbol: 'XOR', name: 'SORA Nexus', decimals: 18, supply: 0n });
  });

  it('does not admit duck-typed objects to the Struct fast path', () => {
    const get = vi.fn(() => { throw Error('duck accessor'); });
    const value = { defKeys: ['symbol', 'name', 'precision'], get,
      toHuman: () => ({ symbol: 'XOR', name: 'SORA Nexus', precision: '6' }) };
    expect(worker.parseHistoricalAssetInfo(ID, value)?.decimals).toBe(6);
    expect(get).not.toHaveBeenCalled();
  });

  it('retains custom Struct and precision codec representations on the original path', () => {
    const { value } = fixture();
    vi.spyOn(value, 'toHuman').mockReturnValue({ symbol: 'CUSTOM', name: 'Custom representation', precision: '6' });
    expect(worker.parseHistoricalAssetInfo(ID, value)).toEqual({ id: ID, symbol: 'CUSTOM', name: 'Custom representation', decimals: 6, supply: 0n });
    const other = fixture().value;
    vi.spyOn(other.get('precision')!, 'toHuman').mockReturnValue('19');
    expect(worker.parseHistoricalAssetInfo(ID, other)?.decimals).toBe(19);
    const customIterator = fixture().value;
    Object.defineProperty(customIterator, Symbol.iterator, { value: () => { throw Error('unused custom iterator'); } });
    expect(worker.parseHistoricalAssetInfo(ID, customIterator)?.decimals).toBe(18);
  });

  it.each([-1, 256, 1.5, '01', '1.5', '256', 'NaN', Number.NaN, Number.POSITIVE_INFINITY])(
    'preserves rejection of invalid plain precision %s', precision => {
      expect(() => worker.parseHistoricalAssetInfo(ID, { toHuman: () => ({ symbol: 'XOR', precision }) })).toThrow('precision');
    },
  );

  it('keeps non-u8 Struct and legacy tuple paths unchanged', () => {
    const registry = new TypeRegistry();
    registry.register({ OtherPrecision: { symbol: 'Bytes', name: 'Bytes', precision: 'u16' } });
    const other = registry.createType<Struct>('OtherPrecision', { symbol: 'XOR', name: 'SORA Nexus', precision: 256 });
    const original = vi.spyOn(other, 'toHuman');
    expect(() => worker.parseHistoricalAssetInfo(ID, other)).toThrow('precision');
    expect(original).toHaveBeenCalledOnce();
    const tuple = registry.createType('(Bytes,Bytes,u8,bool)', ['XOR', 'SORA Nexus', 18, true]);
    const tupleHuman = vi.spyOn(tuple, 'toHuman');
    expect(worker.parseHistoricalAssetInfo(ID, tuple)?.decimals).toBe(18);
    expect(tupleHuman).toHaveBeenCalledOnce();
  });
});
