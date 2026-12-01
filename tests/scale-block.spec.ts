import { Metadata, TypeRegistry } from '@polkadot/types';
import substrateMetadata from '@polkadot/types-support/metadata/v14/substrate-hex';
import { blake2AsHex } from '@polkadot/util-crypto';
import { describe, expect, it } from 'vitest';

import { wireBlockHex, wireExtrinsicHash, wireExtrinsicHex } from '../src/scale-block.js';
import { decodeAuthenticatedBurnRecord } from '../src/burn-history-extraction.js';
import { ChainIndexer, createXorBurnDocumentsFromEvents } from '../src/worker/chain.js';
import { readConfig } from '../src/config.js';
import { MemoryRepository } from '../src/repository/memory.js';
import { SORA_MAINNET_GENESIS_HASH } from '../src/soraIdentity.js';
import type { Block, EventRecord, SignedBlock } from '@polkadot/types/interfaces';

const registry = new TypeRegistry();
registry.setMetadata(new Metadata(registry, substrateMetadata));
const hash = (value: string) => '0x' + value.repeat(64);
const header = registry.createType('Header', {
  parentHash: hash('1'), number: 1, stateRoot: hash('2'), extrinsicsRoot: hash('3'), digest: {logs: []},
});
// An unsigned remark and a general-v5 remark with empty extension data.
const bare = '0x1004000000';
const general = '0x2845000000000000000000';

describe('Substrate wire block and receipt identity', () => {
  it('preserves the original vector count, SCALE byte lengths and transaction hashes across versions', () => {
    const block = registry.createType<Block>('Block', {header, extrinsics: [bare, general]});
    const expected = header.toHex() + '08' + bare.slice(2) + general.slice(2);
    expect(wireBlockHex(block, 'block')).toBe(expected);
    expect(block.extrinsics.map(wireExtrinsicHex)).toEqual([bare, general]);
    expect(block.extrinsics.map(wireExtrinsicHash)).toEqual([blake2AsHex(bare, 256), blake2AsHex(general, 256)]);
    const bareBlock = registry.createType<Block>('Block', {header, extrinsics:[bare]});
    expect(wireBlockHex(bareBlock, 'block')).toBe(header.toHex() + '04' + bare.slice(2));
    expect(() => wireBlockHex(undefined, 'block')).toThrow('canonical SCALE');
  });

  it('persists a general-v5 transaction and its secondary lookup through the finalized worker', async () => {
    const repo = new MemoryRepository();
    const worker = new ChainIndexer(readConfig(), repo);
    worker['observedGenesisHash'] = SORA_MAINNET_GENESIS_HASH;
    const signedBlock = registry.createType<SignedBlock>('SignedBlock', {block:{header,extrinsics:[general]}});
    const historyId = signedBlock.block.extrinsics[0]!.hash.toHex();
    const wireHash = blake2AsHex(general, 256);
    expect(wireHash).not.toBe(historyId);
    await worker['indexFetchedBlock']({requestedHash:header.hash.toHex(),timestamp:1_700_000_000,
      signedBlock,events:[]}, {refreshDerivedState:false});
    expect((await repo.get('historyElements', historyId))?.data.historyWireHashV1).toBe(wireHash);
    expect((await repo.list('historyElements'))).toHaveLength(1);
    expect((await repo.get('updatesStreams','historyWireAlias-v1:'+wireHash))?.data)
      .toMatchObject({wireHash,historyId,blockHash:header.hash.toHex()});
  });

  it('parses authenticated raw bodies with the v5 preamble and rejects trailing transaction bytes', () => {
    const raw = (ext: string) => ({
      hash: header.hash.toHex(), block: {block:{header:header.toJSON(), extrinsics:[ext]}},
      events:'0x00', executingCodeHash:hash('4'), metadataSha256:'5'.repeat(64),
    });
    expect(decodeAuthenticatedBurnRecord(raw(general), registry)).toMatchObject({ height:1, receipts:[] });
    // The SDK accepts an otherwise valid signed block with trailing bytes in its RPC extrinsic object.
    expect(() => decodeAuthenticatedBurnRecord(raw(general + 'ff'), registry)).toThrow();
  });

  it('writes the node transaction hash into an event-derived XOR burn receipt', () => {
    const block = registry.createType<SignedBlock>('SignedBlock', { block: {header, extrinsics:[general]} });
    const xor = '0x0200000000000000000000000000000000000000000000000000000000000000';
    const events = [{phase:{isApplyExtrinsic:true, asApplyExtrinsic:{toNumber:()=>0}},
      event:{section:'assets',method:'Burn',data:{toArray:()=>[hash('6'),xor,'1000000000000000000']}}}] as unknown as EventRecord[];
    const [receipt] = createXorBurnDocumentsFromEvents(header.hash.toHex(), 1, null, block, events, new Map());
    expect(receipt?.data).toMatchObject({ amount: '1', txHash: blake2AsHex(general, 256), extrinsicIndex: 0 });
  });
});
