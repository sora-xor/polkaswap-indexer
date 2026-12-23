import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { Metadata, TypeRegistry } from '@polkadot/types';
import type { EventRecord } from '@polkadot/types/interfaces';
import { blake2AsHex } from '@polkadot/util-crypto';
import { ATTACKER_ACCOUNT, RECOVERY_CHECKPOINT, type BurnRecoveryPolicy } from '../src/burn-recovery.js';
import { readConfig } from '../src/config.js';
import { RecoveryMetadataCache } from '../src/recovery-metadata-cache.js';
import { RECOVERY_EVENTS_KEY, RECOVERY_TIMESTAMP_KEY, RecoveryBlockDecoder, decodeRecoveryBlock, recoveryMetadataWitness } from '../src/recovery-metadata.js';
import { loadRecoveryRuntimeUpgrades, recoveryDecodingPolicy, validateRecoveryRuntimeUpgrades,
  type RecoveryRuntimeUpgrades } from '../src/recovery-runtime-upgrades.js';
import { MemoryRepository } from '../src/repository/memory.js';
import { SORA_MAINNET_GENESIS_HASH } from '../src/soraIdentity.js';
import { wireExtrinsicHex } from '../src/scale-block.js';
import { statsEvidenceDigest } from '../src/stats-recovery.js';
import { ChainIndexer } from '../src/worker/chain.js';

const fixture = (name: string) => new URL(`./fixtures/runtime-141/${name}`, import.meta.url);
const rawMetadata = (name: string) => `0x${gunzipSync(readFileSync(fixture(`${name}.metadata.scale.gz`))).toString('hex')}`;
const SPEC_138 = rawMetadata('spec-138');
const SPEC_141 = rawMetadata('spec-141');
type RawBlock = { height: number; hash: string; block: { block: { header: { parentHash: string } } }; events: string; timestamp: string };
const BLOCKS = new Map((JSON.parse(readFileSync(fixture('blocks.json'), 'utf8')) as RawBlock[]).map((row) => [row.height, row]));
/** Exact production bytes; their policyDigest binds the full production policy, not the synthetic one below. */
const PRODUCTION_BYTES = readFileSync(fixture('runtime-upgrades.json'));
const PRODUCTION = JSON.parse(PRODUCTION_BYTES.toString('utf8')) as RecoveryRuntimeUpgrades;
const OPEN_END = Number.MAX_SAFE_INTEGER;
const h = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;

/** Production-shaped admitted policy: real identities and execution witnesses, synthetic recovery accounts. */
const ADMITTED: BurnRecoveryPolicy = Object.freeze({
  version: 1, genesisHash: SORA_MAINNET_GENESIS_HASH,
  policyHash: '0x1f4e11427a9c0a61a4868af40c9e0bdf263bb44a9ee59886a537c52164f3cdbb',
  releaseManifestHash: '0xe3e09baf9cc015c64d309b49e782e75e24e3c3ad425b47d6d3c64a6978fde080',
  checkpoint: RECOVERY_CHECKPOINT,
  postForkAnchor: { block: 28194043, hash: '0xe7c02d6f6990bc6c0f6356833db98ccdf3ed07fb628631e45236935470774e7c' },
  substitutions: [{ old: h(4), new: h(5) }], attackerAccounts: [ATTACKER_ACCOUNT],
  metadata: [
    { firstBlock: 28073393, lastBlock: 28191817, executionCodeHash: '0xa92a8b807c6e69ef336b1ea822706b98ad4c5220e9d13b6d8a360e1dad047543',
      metadataHash: '0x0c1d4bf5c3bc5037ad854932443c94faae6c327ecf1f38b3e77d38668cc2b4b8' },
    { firstBlock: 28191818, lastBlock: 28194042, executionCodeHash: '0x146fcae72031b1739463e30c5147a5a4de9070efbf6030d3e0e4269a9b7440ab',
      metadataHash: '0xe6d4a5514a6c529c541844aad50597a60a798ae966e4f96b38af565cd78e2f9d' },
    { firstBlock: 28194043, lastBlock: OPEN_END, executionCodeHash: '0x5585b306f87edbeeb7329f52ca23d709ad6f9d6bd10bb9c5a07de5a8a63a7bf3',
      metadataHash: '0x5b277f5ece9a2ca90240e5e02337fc2f92118d3e5924c039362e64f85559ace0' },
  ],
}) as BurnRecoveryPolicy;
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
/** The production document re-bound to the synthetic policy, which shares every compared identity except the digest. */
const EXTENSION: RecoveryRuntimeUpgrades = { ...PRODUCTION, policyDigest: statsEvidenceDigest(ADMITTED) };
const EXTENSION_BYTES = Buffer.from(JSON.stringify(EXTENSION));

/** Decode one captured canonical block with the metadata of its parent state. */
function args(policy: BurnRecoveryPolicy, height: number, metadata: string): Parameters<typeof decodeRecoveryBlock> {
  const row = BLOCKS.get(height)!;
  return [policy, row.hash, height, metadata, row.block, row.events, row.timestamp];
}
const records = (events: Iterable<unknown>) => [...events] as EventRecord[];
const names = (events: Iterable<unknown>) => records(events).map(({ event }) => `${event.section}.${event.method}`);

describe('reviewed spec-142 runtime upgrade witness', () => {
  const fixture142 = (name: string) => new URL(`./fixtures/runtime-142/${name}`, import.meta.url);
  const bytes = readFileSync(fixture142('runtime-upgrades.json'));
  const production = JSON.parse(bytes.toString()) as RecoveryRuntimeUpgrades;
  const extension = { ...production, policyDigest: statsEvidenceDigest(ADMITTED) };
  const metadata142 = '0x' + gunzipSync(readFileSync(fixture142('spec-142.metadata.scale.gz'))).toString('hex');
  const boundary = 28_430_707;

  it('extends the deployed document by exactly one runtime and pins both sides of enactment', () => {
    expect(createHash('sha256').update(bytes).digest('hex')).toBe('8ab0cd70e28668e1a5e027ca7b416a93de0d730c7ddb6bb19ca65cf220e6f836');
    expect({ ...production, upgrades: production.upgrades.slice(0, -1) }).toEqual(PRODUCTION);
    const policy = recoveryDecodingPolicy(ADMITTED, extension);
    expect(recoveryMetadataWitness(policy, boundary)).toMatchObject({
      firstBlock: 28_343_401, lastBlock: boundary, metadataHash: blake2AsHex(SPEC_141, 256),
    });
    expect(recoveryMetadataWitness(policy, boundary + 1)).toEqual({
      firstBlock: boundary + 1, lastBlock: OPEN_END, metadataHash: blake2AsHex(metadata142, 256),
      executionCodeHash: production.upgrades[1].executionCodeHash,
      enactmentBlockHash: production.upgrades[1].enactmentBlockHash,
    });
  });

  it('preserves every metadata definition except the spec version and LastHalt documentation', () => {
    function reviewedMetadata(raw: string, version: number) {
      const registry = new TypeRegistry();
      const metadata = new Metadata(registry, raw as `0x${string}`);
      const decoded = metadata.asV14.toJSON() as unknown as {
        pallets: { name: string; constants: { name: string; value: string }[];
          storage: { items: { name: string; docs: string[] }[] } | null }[];
      };
      const versionConstant = decoded.pallets.find((p) => p.name === 'System')!.constants.find((c) => c.name === 'Version')!;
      const runtime = registry.createType('RuntimeVersion', versionConstant.value).toJSON() as Record<string, unknown>;
      expect(runtime.specVersion).toBe(version);
      expect(runtime.transactionVersion).toBe(134);
      const lastHalt = decoded.pallets.find((p) => p.name === 'BridgeHalt')!.storage!.items.find((i) => i.name === 'LastHalt')!;
      expect(lastHalt.docs.length).toBeGreaterThan(0);
      lastHalt.docs = [];
      versionConstant.value = '';
      return { decoded, runtime: { ...runtime, specVersion: 0 } };
    }
    expect(reviewedMetadata(metadata142, 142)).toEqual(reviewedMetadata(SPEC_141, 141));
  }, 60_000);

  it('reproduces the old rejection and decodes four finalized boundary blocks with canonical bytes', () => {
    const policy = recoveryDecodingPolicy(ADMITTED, extension);
    const oldPolicy = recoveryDecodingPolicy(ADMITTED, EXTENSION);
    const decoder = new RecoveryBlockDecoder(policy);
    const rows = JSON.parse(readFileSync(fixture142('blocks.json'), 'utf8')) as
      (RawBlock & { block: { block: { extrinsics: string[] } } })[];
    expect(rows.map((r) => r.height)).toEqual([boundary - 1, boundary, boundary + 1, boundary + 2]);
    for (const row of rows) {
      const metadata = row.height > boundary ? metadata142 : SPEC_141;
      const payload = [row.hash, row.height, metadata, row.block, row.events, row.timestamp] as const;
      const body = decoder.decode(policy, ...payload);
      expect(body.events.toHex()).toBe(row.events);
      expect(body.signedBlock.block.extrinsics.map(wireExtrinsicHex)).toEqual(row.block.block.extrinsics);
      expect(body.signedBlock.block.header.hash.toHex()).toBe(row.hash);
      if (row.height === boundary) {
        const update = records(body.events).find(({ event }) => event.section === 'system' && event.method === 'CodeUpdated');
        expect(update?.event.data[0].toHex()).toBe(production.upgrades[1].executionCodeHash);
      }
      if (row.height === boundary + 1) {
        expect(() => decodeRecoveryBlock(oldPolicy, ...payload)).toThrow('Recovery execution metadata hash mismatch');
        const wrong = clone(extension);
        wrong.upgrades[1].enactmentBlockHash = h(7);
        expect(() => decodeRecoveryBlock(recoveryDecodingPolicy(ADMITTED, wrong), ...payload))
          .toThrow('Recovery runtime upgrade boundary differs from the pinned enactment block');
      }
    }
  }, 60_000);
});

describe('reviewed spec-141 runtime upgrade witness', () => {
  it('closes the admitted open-ended witness at the enactment block and opens spec 141 at its child', () => {
    const before = clone(ADMITTED);
    const upgrades = validateRecoveryRuntimeUpgrades(EXTENSION, ADMITTED);
    const policy = recoveryDecodingPolicy(ADMITTED, upgrades);
    expect(ADMITTED).toEqual(before);
    expect(recoveryDecodingPolicy(ADMITTED, null)).toBe(ADMITTED);
    expect(policy.metadata.slice(0, 2)).toEqual(ADMITTED.metadata.slice(0, 2));
    expect({ ...policy, metadata: undefined }).toEqual({ ...ADMITTED, metadata: undefined });
    expect(recoveryMetadataWitness(policy, 28343400)).toEqual({ ...ADMITTED.metadata[2], lastBlock: 28343400 });
    for (const height of [28343401, 28380000, OPEN_END]) {
      expect(recoveryMetadataWitness(policy, height)).toEqual({ firstBlock: 28343401, lastBlock: OPEN_END,
        executionCodeHash: '0xca5328a1ad765f11685ef29312535ea5fa49dcfef028038fd61fa48d08deaef6',
        metadataHash: '0x03de65de49b4914a830acbb6c433b6c05788501082406065760b858e62efb7bb',
        enactmentBlockHash: BLOCKS.get(28343400)!.hash });
    }
    // The reviewed witnesses are the exact metadata served at the boundary's parent states.
    expect(recoveryMetadataWitness(policy, 28343400).metadataHash).toBe(blake2AsHex(SPEC_138, 256));
    expect(recoveryMetadataWitness(policy, 28343401).metadataHash).toBe(blake2AsHex(SPEC_141, 256));
  });

  it('decodes the captured boundary blocks byte for byte with their parent-state metadata', () => {
    const policy = recoveryDecodingPolicy(ADMITTED, EXTENSION);
    const decoder = new RecoveryBlockDecoder(policy);
    for (const [height, metadata] of [[28343399, SPEC_138], [28343400, SPEC_138], [28343401, SPEC_141], [28343402, SPEC_141]] as const) {
      const decoded = decoder.decode(...args(policy, height, metadata));
      const row = BLOCKS.get(height)!;
      expect(decoded.events.toHex()).toBe(row.events);
      expect(decoded.signedBlock.block.header.hash.toHex()).toBe(row.hash);
      expect(decoded.signedBlock.block.extrinsics.map((x) => `${x.method.section}.${x.method.method}`)).toEqual(['timestamp.set']);
      expect(decoded.metadataHash).toBe(recoveryMetadataWitness(policy, height).metadataHash);
    }
    // Block 28,343,400 still executes under spec 138 and reports the enacted code hash.
    const enactment = decoder.decode(...args(policy, 28343400, SPEC_138));
    const updated = records(enactment.events).find(({ event }) => event.section === 'system' && event.method === 'CodeUpdated')!;
    expect(updated.event.data[0].toHex()).toBe(EXTENSION.upgrades[0].executionCodeHash);
    expect(names(enactment.events)).toEqual(['system.CodeUpdated', 'scheduler.Dispatched', 'system.ExtrinsicSuccess']);
    // Its child is the first block executed by spec 141 and carries events that only spec 141 can decode.
    const first = decoder.decode(...args(policy, 28343401, SPEC_141));
    expect(first.executionCodeHash).toBe(EXTENSION.upgrades[0].executionCodeHash);
    expect(names(first.events)).toEqual(['bridgeHalt.GuardianAdded', 'bridgeHalt.GuardianAdded', 'multiBlockMigrations.UpgradeStarted',
      'system.ExtrinsicSuccess', 'multiBlockMigrations.MigrationSkipped', 'multiBlockMigrations.UpgradeCompleted']);
    expect(decoder.retained.registries).toBe(2);
  });

  it('reproduces the production refusal without the reviewed extension and rejects the wrong metadata', async () => {
    const parent = BLOCKS.get(28343400)!.hash;
    const cache = new RecoveryMetadataCache();
    try {
      await expect(cache.read('ws://127.0.0.1:9949', parent, recoveryMetadataWitness(ADMITTED, 28343401).metadataHash,
        async () => SPEC_141)).rejects.toThrow('Recovery metadata cache witness mismatch');
      const extended = recoveryDecodingPolicy(ADMITTED, EXTENSION);
      await expect(cache.read('ws://127.0.0.1:9949', parent, recoveryMetadataWitness(extended, 28343401).metadataHash,
        async () => SPEC_141)).resolves.toBe(SPEC_141);
    } finally { cache.close(); }
    expect(() => decodeRecoveryBlock(...args(ADMITTED, 28343401, SPEC_141))).toThrow('Recovery execution metadata hash mismatch');
    const extended = recoveryDecodingPolicy(ADMITTED, EXTENSION);
    expect(() => decodeRecoveryBlock(...args(extended, 28343401, SPEC_138))).toThrow('Recovery execution metadata hash mismatch');
    expect(() => decodeRecoveryBlock(...args(extended, 28343400, SPEC_141))).toThrow('Recovery execution metadata hash mismatch');
  });

  it('requires the first spec-141 block to descend from the pinned enactment block', () => {
    const moved = clone(EXTENSION); moved.upgrades[0].enactmentBlockHash = h(77);
    const policy = recoveryDecodingPolicy(ADMITTED, moved);
    expect(() => decodeRecoveryBlock(...args(policy, 28343401, SPEC_141)))
      .toThrow('Recovery runtime upgrade boundary differs from the pinned enactment block');
    // Later blocks in the same range are already bound through their own canonical ancestry.
    expect(() => decodeRecoveryBlock(...args(policy, 28343402, SPEC_141))).not.toThrow();
    const early = clone(EXTENSION); early.upgrades[0].enactmentBlock = 28343399;
    expect(() => decodeRecoveryBlock(...args(recoveryDecodingPolicy(ADMITTED, early), 28343400, SPEC_138)))
      .toThrow('Recovery execution metadata hash mismatch');
  });

  it.each([
    ['schema', (x: any) => { x.schema = 'other'; }, 'different admitted policy'],
    ['genesis', (x: any) => { x.genesisHash = h(1); }, 'different admitted policy'],
    ['policy hash', (x: any) => { x.policyHash = h(1); }, 'different admitted policy'],
    ['release manifest', (x: any) => { x.releaseManifestHash = h(1); }, 'different admitted policy'],
    ['policy digest', (x: any) => { x.policyDigest = 'f'.repeat(64); }, 'different admitted policy'],
    ['base code', (x: any) => { x.base.executionCodeHash = h(1); }, 'open-ended final witness'],
    ['base range', (x: any) => { x.base.lastBlock = 30_000_000; }, 'open-ended final witness'],
    ['base extra field', (x: any) => { x.base.enactmentBlockHash = h(1); }, 'base witness'],
    ['extra field', (x: any) => { x.note = 'x'; }, 'document'],
    ['missing upgrades', (x: any) => { x.upgrades = []; }, 'count'],
    ['too many upgrades', (x: any) => { x.upgrades = new Array(17).fill(x.upgrades[0]); }, 'count'],
    ['entry extra field', (x: any) => { x.upgrades[0].note = 'x'; }, 'entry'],
    ['before witness start', (x: any) => { x.upgrades[0].enactmentBlock = 28194041; }, 'strictly ordered'],
    ['fractional height', (x: any) => { x.upgrades[0].enactmentBlock = 28343400.5; }, 'strictly ordered'],
    ['open-ended enactment', (x: any) => { x.upgrades[0].enactmentBlock = OPEN_END; }, 'strictly ordered'],
    ['zero hash', (x: any) => { x.upgrades[0].enactmentBlockHash = h(0); }, 'hash'],
    ['uppercase hash', (x: any) => { x.upgrades[0].metadataHash = x.upgrades[0].metadataHash.toUpperCase().replace('0X', '0x'); }, 'hash'],
    ['same code', (x: any) => { x.upgrades[0].executionCodeHash = x.base.executionCodeHash; }, 'does not change'],
    ['same metadata', (x: any) => { x.upgrades[0].metadataHash = x.base.metadataHash; }, 'does not change'],
    ['spec downgrade', (x: any) => { x.upgrades[0].specVersion = 137; }, 'does not change'],
    ['invalid version', (x: any) => { x.upgrades[0].transactionVersion = -1; }, 'version'],
  ])('rejects %s', (_label, mutate, message) => {
    const value = clone(EXTENSION); mutate(value);
    expect(() => validateRecoveryRuntimeUpgrades(value, ADMITTED)).toThrow(message);
  });

  it('binds the complete admitted policy, not only its compared identities', () => {
    // The production bytes name the production policy; the synthetic policy shares every other compared field.
    expect(PRODUCTION.policyDigest).toBe('feb98061f59549297e9957c1578a40f01dc413ef82a1cf8b0ed320aa99cd1b11');
    expect(() => validateRecoveryRuntimeUpgrades(PRODUCTION, ADMITTED)).toThrow('different admitted policy');
    const earlier = clone(ADMITTED); earlier.metadata[1].metadataHash = h(12);
    const anchor = clone(ADMITTED); anchor.postForkAnchor.hash = h(13);
    const owners = clone(ADMITTED); owners.substitutions = [{ old: h(4), new: h(6) }];
    for (const other of [earlier, anchor, owners]) {
      expect(() => validateRecoveryRuntimeUpgrades(EXTENSION, other)).toThrow('different admitted policy');
      expect(() => validateRecoveryRuntimeUpgrades({ ...EXTENSION, policyDigest: statsEvidenceDigest(other) }, other)).not.toThrow();
    }
  });

  it('chains later upgrades and rejects reordering, gaps in spec ancestry or a closed admitted witness', () => {
    const value = clone(EXTENSION) as any;
    value.upgrades.push({ ...value.upgrades[0], enactmentBlock: 28400000, enactmentBlockHash: h(9), previousSpecVersion: 141,
      specVersion: 142, executionCodeHash: h(10), metadataHash: h(11) });
    const policy = recoveryDecodingPolicy(ADMITTED, value);
    expect(policy.metadata.slice(-2).map(({ firstBlock, lastBlock }) => [firstBlock, lastBlock]))
      .toEqual([[28343401, 28400000], [28400001, OPEN_END]]);
    const reordered = clone(value); reordered.upgrades[1].enactmentBlock = 28343400;
    expect(() => validateRecoveryRuntimeUpgrades(reordered, ADMITTED)).toThrow('strictly ordered');
    const ancestry = clone(value); ancestry.upgrades[1].previousSpecVersion = 140;
    expect(() => validateRecoveryRuntimeUpgrades(ancestry, ADMITTED)).toThrow('does not change');
    const closed = { ...ADMITTED, metadata: [...ADMITTED.metadata.slice(0, 2), { ...ADMITTED.metadata[2], lastBlock: 30_000_000 }] };
    expect(() => validateRecoveryRuntimeUpgrades({ ...EXTENSION, base: closed.metadata[2], policyDigest: statsEvidenceDigest(closed) },
      closed)).toThrow('open-ended');
    // An already extended decoding view can never be extended a second time.
    expect(() => recoveryDecodingPolicy(recoveryDecodingPolicy(ADMITTED, EXTENSION), EXTENSION)).toThrow('different admitted policy');
    const view = recoveryDecodingPolicy(ADMITTED, EXTENSION);
    expect(() => recoveryDecodingPolicy(view, { ...EXTENSION, policyDigest: statsEvidenceDigest(view) })).toThrow('open-ended');
  });

  it('is read from the pinned environment pair only together with the pinned policy', () => {
    const dir = mkdtempSync(join(tmpdir(), 'runtime-upgrades-config-'));
    const keys = ['SORA_RECOVERY_POLICY_FILE', 'SORA_RECOVERY_POLICY_SHA256', 'SORA_RECOVERY_RUNTIME_UPGRADES_FILE',
      'SORA_RECOVERY_RUNTIME_UPGRADES_SHA256'] as const;
    const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    try {
      const policyBytes = Buffer.from(JSON.stringify(ADMITTED));
      writeFileSync(join(dir, 'policy.json'), policyBytes); writeFileSync(join(dir, 'upgrades.json'), EXTENSION_BYTES);
      const pin = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
      Object.assign(process.env, { SORA_RECOVERY_RUNTIME_UPGRADES_FILE: join(dir, 'upgrades.json'),
        SORA_RECOVERY_RUNTIME_UPGRADES_SHA256: pin(EXTENSION_BYTES) });
      delete process.env.SORA_RECOVERY_POLICY_FILE; delete process.env.SORA_RECOVERY_POLICY_SHA256;
      expect(() => readConfig()).toThrow('require a pinned recovery policy');
      Object.assign(process.env, { SORA_RECOVERY_POLICY_FILE: join(dir, 'policy.json'), SORA_RECOVERY_POLICY_SHA256: pin(policyBytes) });
      const config = readConfig();
      expect(config.burnRecoveryPolicy).toEqual(ADMITTED);
      expect(config.recoveryRuntimeUpgrades?.upgrades).toEqual(PRODUCTION.upgrades);
      delete process.env.SORA_RECOVERY_RUNTIME_UPGRADES_SHA256;
      expect(() => readConfig()).toThrow('required together');
      delete process.env.SORA_RECOVERY_RUNTIME_UPGRADES_FILE;
      expect(readConfig().recoveryRuntimeUpgrades).toBeNull();
    } finally {
      for (const key of keys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('loads only exact pinned bytes together with a policy', () => {
    const dir = mkdtempSync(join(tmpdir(), 'runtime-upgrades-'));
    try {
      const file = join(dir, 'runtime-upgrades.json');
      writeFileSync(file, EXTENSION_BYTES);
      const sha = createHash('sha256').update(EXTENSION_BYTES).digest('hex');
      expect(createHash('sha256').update(PRODUCTION_BYTES).digest('hex')).toBe('11d2c6ef68cf3332d65da969eaa26f24b874bd897b26e4054fc672eaf25e63d7');
      expect(loadRecoveryRuntimeUpgrades(undefined, undefined, ADMITTED)).toBeNull();
      expect(loadRecoveryRuntimeUpgrades(file, sha, ADMITTED)?.upgrades).toEqual(EXTENSION.upgrades);
      expect(() => loadRecoveryRuntimeUpgrades(file, undefined, ADMITTED)).toThrow('required together');
      expect(() => loadRecoveryRuntimeUpgrades(undefined, sha, ADMITTED)).toThrow('required together');
      expect(() => loadRecoveryRuntimeUpgrades(file, sha.toUpperCase(), ADMITTED)).toThrow('required together');
      expect(() => loadRecoveryRuntimeUpgrades(file, sha, null)).toThrow('require a pinned recovery policy');
      writeFileSync(file, Buffer.concat([EXTENSION_BYTES, Buffer.from(' ')]));
      expect(() => loadRecoveryRuntimeUpgrades(file, sha, ADMITTED)).toThrow('hash mismatch');
      const large = Buffer.alloc(64 * 1024 + 1, 0x20);
      writeFileSync(file, large);
      expect(() => loadRecoveryRuntimeUpgrades(file, createHash('sha256').update(large).digest('hex'), ADMITTED)).toThrow('excessive size');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('worker block fetch across the spec-141 boundary', () => {
  /** Offline wire mock returning the captured canonical bytes and the metadata of each parent state. */
  function api(height: number) {
    const row = BLOCKS.get(height)!;
    const metadataAt = new Map([[BLOCKS.get(28343399)!.hash, SPEC_138], [BLOCKS.get(28343400)!.hash, SPEC_141],
      [BLOCKS.get(28343401)!.hash, SPEC_141]]);
    const getMetadata = { raw: vi.fn(async (at: string) => metadataAt.get(at)) };
    return { getMetadata, rpc: { chain: { getHeader: Object.assign(vi.fn(), { raw: vi.fn(async () => row.block.block.header) }),
      getBlock: { raw: vi.fn(async () => row.block) } },
      state: { getMetadata, getStorage: { raw: vi.fn(async (key: string) => key === RECOVERY_TIMESTAMP_KEY ? row.timestamp
      : key === RECOVERY_EVENTS_KEY ? row.events : null) } } } };
  }
  function worker(recoveryRuntimeUpgrades?: RecoveryRuntimeUpgrades) {
    const indexer = new ChainIndexer({ soraWsEndpoint: 'ws://127.0.0.1:9949', chainRpcTimeoutMs: 15000,
      burnRecoveryPolicy: clone(ADMITTED), recoveryRuntimeUpgrades } as never, new MemoryRepository()) as any;
    indexer.config.statsRecoveryAdmission = {};
    return indexer;
  }

  it('fails closed on the first spec-141 block without the reviewed extension, as production did', async () => {
    const subject = worker(); const wire = api(28343401); subject.api = wire;
    try {
      await expect(subject.fetchBlockPayloadFromApi(BLOCKS.get(28343401)!.hash, wire, true, (f: () => Promise<unknown>) => f()))
        .rejects.toThrow('Recovery metadata cache witness mismatch');
    } finally { subject.recoveryMetadataCache?.close(); }
  });

  it('fetches the enactment block and its child with the extension, reading metadata at each parent', async () => {
    const subject = worker(EXTENSION);
    try {
      for (const height of [28343400, 28343401, 28343402]) {
        const row = BLOCKS.get(height)!; const wire = api(height); subject.api = wire;
        const result = await subject.fetchBlockPayloadFromApi(row.hash, wire, true, (f: () => Promise<unknown>) => f());
        expect(wire.getMetadata.raw).toHaveBeenCalledWith(row.block.block.header.parentHash);
        expect(result.eventsHex).toBe(row.events);
        expect(result.fetchedBlock.signedBlock.block.header.hash.toHex()).toBe(row.hash);
      }
      // The admitted policy remains the worker's identity; only the decoder sees the extension.
      expect(subject.config.burnRecoveryPolicy).toEqual(ADMITTED);
    } finally { subject.recoveryMetadataCache?.close(); }
  }, 60_000); // Three fresh full-metadata registries without the stats-owned decoder cache.

  it('refuses an extension without a pinned recovery policy', () => {
    expect(() => new ChainIndexer({ soraWsEndpoint: 'ws://127.0.0.1:9949', recoveryRuntimeUpgrades: EXTENSION } as never,
      new MemoryRepository())).toThrow('require a pinned recovery policy');
  });
});
