import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { Metadata, TypeRegistry } from '@polkadot/types';
import type { EventRecord } from '@polkadot/types/interfaces';
import { blake2AsHex } from '@polkadot/util-crypto';
import { ATTACKER_ACCOUNT, RECOVERY_CHECKPOINT, type BurnRecoveryPolicy } from '../src/burn-recovery.js';
import { RecoveryBlockDecoder, decodeRecoveryBlock } from '../src/recovery-metadata.js';
import { SORA_MAINNET_GENESIS_HASH } from '../src/soraIdentity.js';
import soraTypes from '../src/runtime/sora-legacy-types.json' with { type: 'json' };

const h = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const metadata = ['original', 'recovery'].map(name =>
  `0x${gunzipSync(readFileSync(new URL(`./fixtures/recovery-134/${name}-134.metadata.scale.gz`, import.meta.url))).toString('hex')}`);
const policy: BurnRecoveryPolicy = {
  version: 1, genesisHash: SORA_MAINNET_GENESIS_HASH, policyHash: h(1), releaseManifestHash: h(2),
  checkpoint: RECOVERY_CHECKPOINT, postForkAnchor: { block: 28194043, hash: h(3) },
  substitutions: [{ old: h(4), new: h(5) }], attackerAccounts: [ATTACKER_ACCOUNT],
  metadata: [
    { firstBlock: 25043003, lastBlock: 28191817, metadataHash: blake2AsHex(metadata[0]), executionCodeHash: h(6) },
    { firstBlock: 28191818, lastBlock: 28194042, metadataHash: blake2AsHex(metadata[1]), executionCodeHash: h(7) },
    // Equal metadata does not permit sharing different execution-code witnesses.
    { firstBlock: 28194043, lastBlock: 30_000_000, metadataHash: blake2AsHex(metadata[1]), executionCodeHash: h(8) },
  ],
};

/** Generate actual SCALE timestamp extrinsics and events under each retained runtime layout, offline. */
function input(blockHeight: number, configured = policy): Parameters<typeof decodeRecoveryBlock> {
  const witness = configured.metadata.find(row => blockHeight >= row.firstBlock && blockHeight <= row.lastBlock)!;
  const rawMetadata = metadata.find(raw => blake2AsHex(raw) === witness.metadataHash)!;
  const registry = new TypeRegistry(); registry.register(soraTypes);
  registry.setMetadata(new Metadata(registry, rawMetadata as `0x${string}`));
  const header = registry.createType('Header', { number: blockHeight, parentHash: h(blockHeight - 1),
    stateRoot: h(20), extrinsicsRoot: h(21), digest: { logs: [] } });
  // Locate the timestamp pallet instead of assuming a runtime's call index.
  const timestampPallet = registry.metadata.pallets.find(row => row.name.toString() === 'Timestamp')!;
  const timestampCall = registry.createType('Call', { callIndex: [timestampPallet.index.toNumber(), 0], args: { now: 1792939554000 } });
  const extrinsic = registry.createType('Extrinsic', timestampCall);
  const system = registry.metadata.pallets.find(row => row.name.toString() === 'System')!;
  const success = registry.lookup.getSiType(system.events.unwrap().type).def.asVariant.variants
    .find(row => row.name.toString() === 'ExtrinsicSuccess')!;
  const eventIndex = new Uint8Array([system.index.toNumber(), success.index.toNumber()]);
  const EventData = registry.findMetaEvent(eventIndex);
  const events = registry.createType('Vec<EventRecord>', Buffer.concat([
    Buffer.from([4]), // One EventRecord, ApplyExtrinsic(0), followed by exact runtime event data and no topics.
    Buffer.from('0000000000', 'hex'), eventIndex, new EventData(registry).toU8a(), Buffer.from([0]),
  ]));
  const timestamp = registry.createType('u64', 1792939554000).toHex(true);
  return [configured, header.hash.toHex(), blockHeight, rawMetadata,
    { block: { header: header.toJSON(), extrinsics: [extrinsic.toHex()] }, justifications: null }, events.toHex(), timestamp];
}

/** Compare raw and semantic output without retaining SDK objects or confusing object identity with byte equality. */
function output(value: ReturnType<typeof decodeRecoveryBlock>) {
  return { block: value.signedBlock.toHex(), events: value.events.toHex(), timestamp: value.timestampMilliseconds,
    executionCodeHash: value.executionCodeHash, metadataHash: value.metadataHash,
    extrinsics: value.signedBlock.block.extrinsics.map(row => ({ section: row.method.section,
      method: row.method.method, args: row.method.args.map(arg => arg.toJSON()) })),
    decodedEvents: [...value.events].map(row => row.toJSON()) };
}

describe('bounded exact-witness recovery execution registries', () => {
  it('matches fresh decoding and preserves old contexts across both spec-134 layouts and another code witness', () => {
    const decoder = new RecoveryBlockDecoder(policy), retained = [];
    for (const height of [28191817, 28191818, 28194042, 28194043, 28191817, 28191818]) {
      const args = input(height), actual = decoder.decode(...args);
      expect(output(actual)).toEqual(output(decodeRecoveryBlock(...args)));
      expect(actual.signedBlock.block.extrinsics[0].method.section).toBe('timestamp');
      const event = actual.events[0] as EventRecord;
      expect(event.event.section).toBe('system');
      expect(event.event.method).toBe('ExtrinsicSuccess');
      retained.push(actual);
    }
    expect(retained[0].signedBlock.registry).toBe(retained[4].signedBlock.registry);
    expect(retained[1].signedBlock.registry).toBe(retained[2].signedBlock.registry);
    expect(retained[1].signedBlock.registry).toBe(retained[5].signedBlock.registry);
    expect(retained[0].signedBlock.registry).not.toBe(retained[1].signedBlock.registry);
    expect(retained[1].signedBlock.registry).not.toBe(retained[3].signedBlock.registry);
    expect(output(retained[0])).toEqual(output(decodeRecoveryBlock(...input(28191817))));
    expect(decoder.retained.registries).toBe(3);
    expect(decoder.retained.metadataBytes).toBeLessThanOrEqual(16 * 1024 * 1024);
  });

  it('checks metadata and policy on cache hits, including changed code witnesses and ownership inputs', () => {
    const decoder = new RecoveryBlockDecoder(policy), args = input(28191818);
    decoder.decode(...args);
    for (const replacement of [metadata[0], args[3].slice(0, -2) + 'ff']) {
      expect(() => decoder.decode(...[...args.slice(0, 3), replacement, ...args.slice(4)] as typeof args)).toThrow('metadata hash mismatch');
    }
    for (const changed of [
      { ...policy, policyHash: h(90) },
      { ...policy, metadata: policy.metadata.map(row => ({ ...row, executionCodeHash: h(91) })) },
      { ...policy, substitutions: [{ old: h(92), new: h(93) }] },
    ]) expect(() => decoder.decode(changed, ...args.slice(1) as Tail<typeof args>)).toThrow('policy changed');
    expect(output(decoder.decode(...args))).toEqual(output(decodeRecoveryBlock(...args)));
  });

  it('rejects registry configuration changes while allowing SDK lazy codec construction', () => {
    const decoder = new RecoveryBlockDecoder(policy), args = input(28191818);
    const registry = decoder.decode(...args).signedBlock.registry;
    expect(() => registry.register({ Balance: 'u32' })).toThrow('immutable');
    expect(() => registry.setMetadata(new Metadata(new TypeRegistry(), metadata[0] as `0x${string}`))).toThrow('immutable');
    expect(() => registry.setKnownTypes({})).toThrow('immutable');
    expect(() => registry.setSignedExtensions([])).toThrow('immutable');
    expect(() => registry.setHasher()).toThrow('immutable');
    expect(() => registry.createType('SwapAmount', { WithDesiredInput: { desiredAmountIn: '10000000000000000000', minAmountOut: '1' } }))
      .not.toThrow();
    expect(output(decoder.decode(...args))).toEqual(output(decodeRecoveryBlock(...args)));
  });

  it('retains identity and timestamp rejection on cached payloads without caching any block result', () => {
    const decoder = new RecoveryBlockDecoder(policy), args = input(28191818);
    const first = decoder.decode(...args), second = decoder.decode(...args);
    expect(first.signedBlock).not.toBe(second.signedBlock);
    expect(() => decoder.decode(policy, h(99), ...args.slice(2) as Tail<Tail<typeof args>>)).toThrow('header does not match');
    expect(() => decoder.decode(policy, args[1], 28191819, ...args.slice(3) as Tail<Tail<Tail<typeof args>>>)).toThrow('header does not match');
    const invalidTime = [...args] as typeof args; invalidTime[6] = '0x0000000000000000';
    expect(() => decoder.decode(...invalidTime)).toThrow('Invalid recovery timestamp');
    invalidTime[6] = '0x00'; expect(() => decoder.decode(...invalidTime)).toThrow('Missing raw');
    const oversized = [...args] as typeof args; oversized[3] = '0x' + '00'.repeat(8 * 1024 * 1024);
    expect(() => decoder.decode(...oversized)).toThrow('metadata hash mismatch');
    expect(decoder.retained.registries).toBe(1);
  });

  it('evicts least-recently-used execution witnesses and permanently closes without invalidating borrowed results', () => {
    const configured = { ...policy, metadata: Array.from({ length: 5 }, (_, index) => ({
      ...policy.metadata[1], firstBlock: 28191818 + index, lastBlock: 28191818 + index, executionCodeHash: h(30 + index),
    })) };
    const decoder = new RecoveryBlockDecoder(configured), firstArgs = input(28191818, configured);
    const first = decoder.decode(...firstArgs), firstOutput = output(first);
    for (let i = 1; i < 5; i++) decoder.decode(...input(28191818 + i, configured));
    expect(decoder.retained.registries).toBe(4);
    expect(decoder.decode(...firstArgs).signedBlock.registry).not.toBe(first.signedBlock.registry);
    decoder.close(); decoder.close();
    expect(decoder.retained).toEqual({ registries: 0, metadataBytes: 0 });
    expect(() => decoder.decode(...firstArgs)).toThrow('closed');
    expect(output(first)).toEqual(firstOutput);
  });
});

type Tail<T extends unknown[]> = T extends [unknown, ...infer Rest] ? Rest : never;
