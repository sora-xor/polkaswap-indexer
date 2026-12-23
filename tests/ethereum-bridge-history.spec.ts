import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { Vec } from '@polkadot/types';
import type { EventRecord } from '@polkadot/types/interfaces';
import { Metadata, TypeRegistry } from '@polkadot/types';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { readConfig } from '../src/config.js';
import { ethereumBridgeHistoryData, loadEthereumBridgeHistory } from '../src/ethereum-bridge-history.js';
import { MemoryRepository } from '../src/repository/memory.js';
import { SORA_MAINNET_GENESIS_HASH } from '../src/soraIdentity.js';
import { ChainIndexer } from '../src/worker/chain.js';

const fixture = JSON.parse(
  gunzipSync(readFileSync(new URL('./fixtures/ethereum-bridge/val-settlements.json.gz', import.meta.url))).toString(),
);
const registry = new TypeRegistry();
const ETH = '0x5ccdac79490e5251ad8fa9f3a5150051ede2a2b85f0d41185bc40421d4826b6e';
const SORA = '0x1ec5f007b8a88be8682f0b16bd66a1e47a087caea38b90e839c5e26a9e4f8e57';
const VAL = '0x0200040000000000000000000000000000000000000000000000000000000000';
beforeAll(() => {
  const raw = gunzipSync(readFileSync(new URL('./fixtures/runtime-142/spec-142.metadata.scale.gz', import.meta.url)));
  registry.setMetadata(new Metadata(registry, raw));
});
function sample(index: number) {
  const xt = registry.createType('Extrinsic', fixture.block.block.block.extrinsics[index]);
  const ev = registry
    .createType<Vec<EventRecord>>('Vec<EventRecord>', fixture.block.events)
    .filter((e) => e.phase.isApplyExtrinsic && e.phase.asApplyExtrinsic.toNumber() === index);
  const finalized = ev.find((e) => e.event.method === 'IncomingRequestFinalized')?.event.data[0].toHex();
  return { xt, ev, finalized };
}

describe('verified Ethereum bridge settlements', () => {
  it('uses the registered Ethereum hash and sender at the block containing the VAL movement', async () => {
    const { xt, ev, finalized } = sample(4);
    expect(finalized).toBe(SORA);
    const worker = new ChainIndexer(readConfig(), new MemoryRepository());
    const requests = vi.fn(async (network, hash: string) => fixture.requests[hash]);
    const fetch = vi.fn(async () => ({ query: { ethBridge: { requests } } }));
    Object.assign(worker, { getBlockDataApi: async () => ({}), fetchApiAtFrom: fetch });
    const input = { call: xt.method.args[2].toHex() };
    const history = await worker['ethereumSettlement'](
      xt.method,
      input,
      ev,
      { arg0: finalized },
      fixture.block.hash,
      new Map(),
      new Map(),
    );
    expect(fetch.mock.calls[0]).toEqual([{}, fixture.block.hash, 'Ethereum settlement']);
    expect(requests).toHaveBeenCalledWith(0, SORA);
    expect(history?.data).toMatchObject({
      requestHash: ETH,
      assetId: VAL,
      to: fixture.requests[SORA].incoming[0].transfer.to,
      sidechainAddress: fixture.requests[SORA].incoming[0].transfer.from,
      amount: '3000',
    });
    expect([2, 3].map((index) => sample(index).finalized)).toEqual([undefined, undefined]);
    expect(
      await worker['ethereumSettlement'](xt.method, input, ev, { arg0: ETH }, fixture.block.hash, new Map(), new Map()),
    ).toBeNull();
    requests.mockResolvedValue({
      incoming: [{ transfer: { ...fixture.requests[SORA].incoming[0].transfer, txHash: xt.hash.toHex() } }, SORA],
    });
    expect(
      await worker['ethereumSettlement'](
        xt.method,
        input,
        ev,
        { arg0: SORA },
        fixture.block.hash,
        new Map(),
        new Map(),
      ),
    ).toBeNull();
  });
  it('repairs retained rows locally by canonical identity and leaves an unrelated unavailable proposal harmless', () => {
    const { xt } = sample(4);
    const dir = mkdtempSync(join(tmpdir(), 'bridge-history-'));
    const file = join(dir, 'receipts.json');
    const row = {
      id: xt.hash.toHex(),
      module: 'bridgeMultisig',
      method: 'asMulti',
      blockHeight: fixture.block.height,
      blockHash: fixture.block.hash,
    };
    const data = { amount: '3000', call: '0x01', amountUSD: '0', assetId: VAL };
    const transfer = {
      requestHash: ETH,
      assetId: VAL,
      amount: '3000',
      to: fixture.requests[SORA].incoming[0].transfer.to,
      sidechainAddress: fixture.requests[SORA].incoming[0].transfer.from,
    };
    const approval = { ...row, id: sample(2).xt.hash.toHex() };
    try {
      const manifest = JSON.stringify({
        schema: 'pi-ethereum-bridge-history-v1',
        genesisHash: SORA_MAINNET_GENESIS_HASH,
        firstBlock: row.blockHeight,
        throughBlock: row.blockHeight,
        throughHash: row.blockHash,
        records: [
          { ...row, transfer },
          { ...approval, transfer: null },
        ],
      });
      writeFileSync(file, manifest);
      const env = {
        ETH_BRIDGE_HISTORY_REPAIR_FILE: file,
        ETH_BRIDGE_HISTORY_REPAIR_SHA256: createHash('sha256').update(manifest).digest('hex'),
      };
      const rows = loadEthereumBridgeHistory(env);
      expect(ethereumBridgeHistoryData({ ...row, data }, rows)).toEqual({ ...data, ...transfer });
      expect(ethereumBridgeHistoryData({ ...row, blockHash: ETH, data }, rows)).toEqual(data);
      expect(ethereumBridgeHistoryData({ ...approval, data }, rows)).toEqual({ rawCall: '0x01' });
      expect(() => loadEthereumBridgeHistory({ ...env, ETH_BRIDGE_HISTORY_REPAIR_SHA256: 'a'.repeat(64) })).toThrow(
        'pin differs',
      );
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});
