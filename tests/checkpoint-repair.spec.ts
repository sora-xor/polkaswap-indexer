import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const rpc = vi.hoisted(() => ({ create: vi.fn(), providers: [] as Array<{ disconnect: ReturnType<typeof vi.fn> }> }));
vi.mock('@polkadot/api', () => ({
  ApiPromise: { create: rpc.create },
  WsProvider: class {
    disconnect = vi.fn(async () => undefined);
    constructor() { rpc.providers.push(this); }
  },
}));

import { readConfig } from '../src/config.js';
import { MemoryRepository } from '../src/repository/memory.js';
import { ChainIndexer } from '../src/worker/chain.js';
import { createCheckpointProjectionCapture } from '../src/worker/checkpointRepair.js';
import { type IndexerDocument } from '../src/repository/types.js';
import { SORA_MAINNET_GENESIS_HASH, SORA_LEGACY_IDENTITY_ANCHOR } from '../src/soraIdentity.js';
import { kasumiEnvironment } from './support/kasumi.js';

const BLOCK = 27_159_179;
const TIME = 1_785_761_832;
const hash = (digit: string) => `0x${digit.repeat(64)}`;
const HASH = hash('a');
const PARENT = hash('b');
const HISTORY = hash('c');
const FINALIZED = hash('d');
const XOR = '0x0200000000000000000000000000000000000000000000000000000000000000';
const DAI = '0x0200060000000000000000000000000000000000000000000000000000000000';
const codec = (value: unknown) => ({ toString: () => String(value), toJSON: () => value });

const originals = (): IndexerDocument[] => [
  { collection: 'updatesStreams', id: 'chainState', blockHeight: BLOCK, timestamp: TIME + 21,
    data: { id: 'chainState', block: BLOCK, data: JSON.stringify({ lastIndexedBlock: BLOCK }) } },
  ...[[BLOCK - 1, TIME - 6], [SORA_LEGACY_IDENTITY_ANCHOR.block, SORA_LEGACY_IDENTITY_ANCHOR.timestamp]].map(([block, timestamp]) => ({
    collection: 'networkSnapshots' as const, id: `block-${block}`, blockHeight: block, timestamp,
    data: { id: `block-${block}`, type: 'BLOCK', timestamp, accounts: 7, fees: '999', liquidityUSD: '777' },
  })),
  { collection: 'accountMeta', id: 'untouched', data: { id: 'untouched', existingCounter: '123' } },
  { collection: 'referrerRewards', id: 'untouched', data: { id: 'untouched', amount: '123' } },
];

const makeApi = () => {
  const header = (block: number) => ({ number: { toNumber: () => block }, hash: codec(block === BLOCK ? HASH : block === BLOCK - 1 ? PARENT : FINALIZED), parentHash: codec(PARENT) });
  const events = Object.assign([{ phase: { isApplyExtrinsic: true, asApplyExtrinsic: { toNumber: (): number => 0 } },
    event: { section: 'system', method: 'ExtrinsicSuccess', data: { toArray: () => [] } } }], { toHex: (): string => '0x010203' });
  const extrinsic = { isSigned: false, hash: codec(HISTORY), method: { section: 'timestamp', method: 'set',
    args: [codec(TIME * 1_000)], meta: { args: [{ name: 'now' }] } } };
  const api = {
    events,
    extrinsic,
    header,
    disconnect: vi.fn(async () => undefined),
    rpc: { chain: {
      getBlockHash: vi.fn(async (block: number) => codec(block === 0 ? SORA_MAINNET_GENESIS_HASH :
        block === SORA_LEGACY_IDENTITY_ANCHOR.block ? SORA_LEGACY_IDENTITY_ANCHOR.hash : block === BLOCK - 1 ? PARENT : HASH)),
      getFinalizedHead: vi.fn(async () => codec(FINALIZED)),
      getHeader: vi.fn(async () => header(BLOCK + 2)),
      getBlock: vi.fn(async (requested: string) => ({ block: {
        header: header(requested === PARENT ? BLOCK - 1 : BLOCK),
        extrinsics: [extrinsic], toHex: () => '0x040506',
      } })),
    } },
    query: { timestamp: { now: { at: vi.fn(async (requested: string) => codec((requested === SORA_LEGACY_IDENTITY_ANCHOR.hash ?
      SORA_LEGACY_IDENTITY_ANCHOR.timestamp : requested === PARENT ? TIME - 6 : TIME) * 1_000)) } } },
    at: vi.fn(async (requested: string) => ({ query: {
      system: { events: vi.fn(async () => events) },
      timestamp: { now: vi.fn(async () => codec((requested === PARENT ? TIME - 6 : TIME) * 1_000)) },
      assets: { assetInfosV2: { entriesPaged: vi.fn(async () => [XOR, DAI].map((id) => [
        { args: [codec(id)], toHex: () => '0x01' },
        { toHuman: () => ({ symbol: id === XOR ? 'XOR' : 'DAI', name: 'asset', precision: 18 }) },
      ])) } },
      poolXYK: { reserves: { entriesPaged: vi.fn(async () => [[
        { args: [codec(XOR), codec(DAI)], toHex: () => '0x02' },
        { toJSON: () => ['1000000000000000000', '2000000000000000000'] },
      ]]) } },
    } })),
  };
  return api;
};

describe('offline missing legacy checkpoint projection', () => {
  let primary: ReturnType<typeof makeApi>;
  let archive: ReturnType<typeof makeApi>;

  beforeEach(async () => {
    vi.stubEnv('NODE_ENV', 'production');
    // The projection never opens storage; only the production configuration needs an embedded database path.
    for (const [name, value] of Object.entries(kasumiEnvironment('/srv/checkpoint-repair/indexer.kasumi', false))) vi.stubEnv(name, value);
    vi.stubEnv('SORA_WS_ENDPOINT', 'wss://mof2.sora.org');
    vi.stubEnv('SORA_ARCHIVE_WS_ENDPOINT', 'wss://mof2.sora.org');
    vi.stubEnv('CHAIN_START_BLOCK', String(SORA_LEGACY_IDENTITY_ANCHOR.block));
    primary = makeApi(); archive = makeApi();
    rpc.create.mockReset().mockResolvedValueOnce(primary).mockResolvedValueOnce(archive);
  });
  afterEach(async () => {
    vi.restoreAllMocks(); vi.unstubAllEnvs(); rpc.providers.length = 0;
  });

  const memory = async () => { const repository = new MemoryRepository(); await repository.upsertMany(originals()); return repository; };
  const prepare = async (repository?: MemoryRepository) => new ChainIndexer(readConfig(), repository ?? await memory()).prepareLegacyCheckpointBlockRepair(BLOCK);

  it('captures the normal kernel with true parent valuation and preserves all originals', async () => {
    const repository = await memory();
    const upsert = vi.spyOn(repository, 'upsert');
    const upsertMany = vi.spyOn(repository, 'upsertMany');
    const result = await prepare(repository);
    expect(result.document).toMatchObject({ id: `block-${BLOCK}`, blockHeight: BLOCK, timestamp: TIME,
      data: { accounts: 0, transactions: 0, fees: '0', volumeUSD: '0', swaps: 0,
        bridgeIncomingTransactions: 0, bridgeOutgoingTransactions: 0,
        listedAssets: 2, activePools: 1, poolLiquidityUSD: '2',
        liquidityUSD: null, orderBookLiquidityUSD: null, activeOrderBooks: null } });
    expect(result.proof).toMatchObject({ baselineBlock: BLOCK - 1, baselineHash: PARENT, baselineAssets: 2, baselinePools: 1 });
    expect(archive.at).toHaveBeenCalledWith(PARENT);
    expect(upsert).not.toHaveBeenCalled(); expect(upsertMany).not.toHaveBeenCalled();
    for (const document of originals()) expect(await repository.get(document.collection, document.id)).toEqual(document);
    expect(primary.disconnect).toHaveBeenCalled(); expect(archive.disconnect).toHaveBeenCalled();
    await repository.upsert(result.document);
    const startup = new ChainIndexer(readConfig(), repository) as unknown as {
      api: unknown; ensureChainIdentity: (finalized: number) => Promise<void>;
    };
    startup.api = primary;
    await expect(startup.ensureChainIdentity(BLOCK + 2)).resolves.toBeUndefined();
    expect(await repository.get('updatesStreams', 'chainIdentity')).toBeTruthy();
    expect(await repository.get('updatesStreams', 'chainState')).toEqual(originals()[0]);
  });

  it.each([
    ['wrong genesis', () => primary.rpc.chain.getBlockHash.mockResolvedValue(codec(hash('e')))],
    ['unfinalized target', () => primary.rpc.chain.getHeader.mockResolvedValue({ ...primary.header(BLOCK - 1), hash: codec(FINALIZED) })],
    ['wrong parent', () => {
      const original = archive.rpc.chain.getBlock.getMockImplementation()!;
      archive.rpc.chain.getBlock.mockImplementation(async (requested) => {
        const payload = await original(requested);
        if (requested === HASH) payload.block.header.parentHash = codec(hash('e'));
        return payload;
      });
    }],
    ['signed timestamp', () => { archive.extrinsic.isSigned = true; }],
    ['business call', () => { archive.extrinsic.method.section = 'assets'; }],
    ['wrong timestamp argument', () => { archive.extrinsic.method.args = [codec(TIME * 1_000 + 1)]; }],
    ['extra event', () => { archive.events.push(archive.events[0]); }],
    ['fee event', () => { archive.events[0].event.section = 'xorFee'; archive.events[0].event.method = 'FeeWithdrawn'; }],
    ['wrong event phase', () => { archive.events[0].phase.asApplyExtrinsic.toNumber = () => 1; }],
    ['initialization event', () => { archive.events[0].phase.isApplyExtrinsic = false; }],
    ['events bytes divergence', () => { archive.events.toHex = () => '0x9999'; }],
    ['extra extrinsic', () => {
      const original = archive.rpc.chain.getBlock.getMockImplementation()!;
      archive.rpc.chain.getBlock.mockImplementation(async (requested) => {
        const payload = await original(requested);
        payload.block.extrinsics.push(archive.extrinsic);
        return payload;
      });
    }],
  ] as const)('rejects %s without source writes', async (_label, mutate) => {
    mutate();
    const repository = await memory();
    const writes = vi.spyOn(repository, 'upsertMany');
    await expect(prepare(repository)).rejects.toThrow();
    expect(writes).not.toHaveBeenCalled();
    expect(await repository.get('networkSnapshots', `block-${BLOCK}`)).toBeNull();
  });

  it('pins the actual baseline lookup to the previously verified parent hash', async () => {
    let parents = 0;
    archive.rpc.chain.getBlockHash.mockImplementation(async (block) => {
      if (block === BLOCK - 1 && ++parents === 2) return codec(hash('e'));
      return codec(block === 0 ? SORA_MAINNET_GENESIS_HASH : block === SORA_LEGACY_IDENTITY_ANCHOR.block ?
        SORA_LEGACY_IDENTITY_ANCHOR.hash : block === BLOCK - 1 ? PARENT : HASH);
    });
    await expect(prepare()).rejects.toThrow('baseline does not match the verified parent');
  });

  it.each(['missing prior', 'wrong anchor', 'present target', 'current state', 'present identity'])(
    'rejects source with %s', async (label) => {
      const repository = await memory();
      if (label === 'missing prior') await repository.deleteMany('networkSnapshots', [`block-${BLOCK - 1}`]);
      if (label === 'wrong anchor') await repository.upsert({ ...originals()[2], timestamp: 1, data: { ...originals()[2].data, timestamp: 1 } });
      if (label === 'present target') await repository.upsert({ ...originals()[1], id: `block-${BLOCK}`, data: { ...originals()[1].data, id: `block-${BLOCK}` } });
      if (label === 'current state') await repository.upsert({ ...originals()[0], data: { id: 'chainState', block: BLOCK, data: '{}' } });
      if (label === 'present identity') await repository.upsert({ collection: 'updatesStreams', id: 'chainIdentity', data: {} });
      await expect(prepare(repository)).rejects.toThrow();
    });

  it('refuses unexpected capture reads, writes and nonzero business output', async () => {
    const capture = createCheckpointProjectionCapture(BLOCK, HASH, TIME, HISTORY, String(TIME * 1_000));
    await expect(capture.repository.upsert(originals()[0])).rejects.toThrow('unexpected repository');
    await expect(capture.repository.getMany('accountMeta', ['account'])).rejects.toThrow('business accounts');
    await expect(capture.repository.upsertMany(originals())).rejects.toThrow('three-document');
    await expect(capture.repository.upsertMany(originals().slice(0, 3))).rejects.toThrow('business or counter');
  });
});
