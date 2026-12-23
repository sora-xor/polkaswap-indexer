import { describe, expect, it, vi } from 'vitest';

import { createRecoveryHoldStatus, PRE_FORK_HISTORY_HOLD_CHECKPOINT as PREFIX, recoveryHoldStorageTarget } from '../src/recovery-hold.js';
import { evaluateWorkerReadiness } from '../src/readiness.js';
import { SORA_MAINNET_GENESIS_HASH } from '../src/soraIdentity.js';
import type { IndexerDocument } from '../src/repository/types.js';

const state = {
  genesisHash: SORA_MAINNET_GENESIS_HASH, lastIndexedBlock: 28192678,
  blockHash: `0x${'ab'.repeat(32)}`, blockTimestamp: 1792944948,
};
const document: IndexerDocument = {
  collection: 'updatesStreams', id: 'chainState', blockHeight: state.lastIndexedBlock,
  timestamp: state.blockTimestamp,
  data: { id: 'chainState', block: state.lastIndexedBlock, data: JSON.stringify(state) },
};

describe('retained-fork read-only recovery hold', () => {
  it('cannot report ready even after finality advances beyond the retained height', async () => {
    const get = vi.fn().mockResolvedValue(document);
    for (const finalized of [28191816, 28192678, 28193000]) {
      const provider = await createRecoveryHoldStatus({ get }, state, finalized, 1793452000);
      const readiness = evaluateWorkerReadiness(provider, { maxLagBlocks: 10000, maxStalenessSeconds: 3600 }, 1793452000);
      expect(readiness.ready).toBe(false);
      expect(provider.getStatus()).toMatchObject({ lifecycle: 'stopped', startupComplete: false, lastSuccessfulIndexTimestamp: null });
      const returned = provider.getStatus(); returned.lifecycle = 'running';
      expect(provider.getStatus().lifecycle).toBe('stopped');
    }
    expect(get).toHaveBeenCalledTimes(3);
  });

  it.each([
    { ...document, blockHeight: 1 },
    { ...document, data: { ...document.data, block: 1 } },
    { ...document, data: { ...document.data, data: JSON.stringify({ ...state, blockHash: `0x${'cd'.repeat(32)}` }) } },
    null,
  ])('refuses a changed or missing retained checkpoint', async (actual) => {
    await expect(createRecoveryHoldStatus({ get: vi.fn().mockResolvedValue(actual) }, state, 28191816))
      .rejects.toThrow('checkpoint changed');
  });

  it('rejects invalid identity or finalized height before opening repository data', async () => {
    const get = vi.fn();
    await expect(createRecoveryHoldStatus({ get }, { ...state, genesisHash: '0x00' }, 28191816)).rejects.toThrow('Invalid');
    await expect(createRecoveryHoldStatus({ get }, state, -1)).rejects.toThrow('Invalid');
    expect(get).not.toHaveBeenCalled();
  });

  it('labels the exact verified pre-fork prefix without claiming readiness or entitlements', async () => {
    const prefix = { ...state, lastIndexedBlock: PREFIX.block, blockHash: PREFIX.hash, blockTimestamp: PREFIX.timestamp };
    const get = vi.fn().mockResolvedValue({ ...document, blockHeight: PREFIX.block,
      data: { ...document.data, block: PREFIX.block, data: JSON.stringify(prefix) } });
    const provider = await createRecoveryHoldStatus({ get }, prefix, PREFIX.block, 1793452000, 'pre-fork-prefix');
    expect(provider.getStatus().lastError).toContain('legacy history through block 28191816');
    expect(provider.getStatus().lastError).toContain('Entitlements are not certified');
    expect(provider.getStatus().lastError).not.toContain('abandoned-fork');
    expect(evaluateWorkerReadiness(provider, { maxLagBlocks: 10000, maxStalenessSeconds: 3600 }, 1793452000).ready).toBe(false);
  });

  it('cannot relabel an abandoned or unfinalized checkpoint as a pre-fork prefix', async () => {
    const get = vi.fn();
    const prefix = { ...state, lastIndexedBlock: PREFIX.block, blockHash: PREFIX.hash, blockTimestamp: PREFIX.timestamp };
    for (const invalid of [state, { ...prefix, blockHash: state.blockHash }, { ...prefix, blockTimestamp: PREFIX.timestamp + 1 }]) {
      await expect(createRecoveryHoldStatus({ get }, invalid, PREFIX.block, 1793452000, 'pre-fork-prefix')).rejects.toThrow('prefix endpoint');
    }
    await expect(createRecoveryHoldStatus({ get }, prefix, PREFIX.block - 1, 1793452000, 'pre-fork-prefix')).rejects.toThrow('prefix endpoint');
    await expect(createRecoveryHoldStatus({ get }, prefix, PREFIX.block, 1793452000, 'current')).rejects.toThrow('data status');
    expect(get).not.toHaveBeenCalled();
  });
});

describe('recovery hold Kasumi storage target', () => {
  const kasumiPath = '/srv/services/pi/data/canonical';
  const config = { storageEngine: 'kasumi', kasumiPath };
  const manifest = (fields: Record<string, unknown> = {}) => ({ schemaVersion: 2, kasumiPath, kasumiSequence: '7',
    checkpoint: state, observedFinalizedBlock: PREFIX.block, dataStatus: 'pre-fork-prefix', ...fields });

  it('admits the configured Kasumi database at its pinned sequence', () => {
    expect(recoveryHoldStorageTarget(manifest(), config)).toBe(7n);
  });

  it('requires the sequence pin and refuses unknown fields such as a misspelled pin', () => {
    const { kasumiSequence: _pin, ...unpinned } = manifest();
    expect(() => recoveryHoldStorageTarget(unpinned, config)).toThrow('Recovery hold storage target mismatch');
    expect(() => recoveryHoldStorageTarget({ ...unpinned, kasumiSequnce: '7' }, config)).toThrow('Recovery hold storage target mismatch');
    expect(() => recoveryHoldStorageTarget(manifest({ rocksdbPath: kasumiPath }), config)).toThrow('Recovery hold storage target mismatch');
  });

  it.each([
    ['0', 0n], ['1', 1n], ['42', 42n], ['9007199254740993', 9_007_199_254_740_993n],
    ['18446744073709551615', 0xffff_ffff_ffff_ffffn],
  ] as const)('pins the decimal commit sequence %s exactly', (kasumiSequence, expected) => {
    expect(recoveryHoldStorageTarget(manifest({ kasumiSequence }), config)).toBe(expected);
  });

  it.each([
    ['a schemaVersion 1 RocksDB manifest', { schemaVersion: 1, kasumiPath: undefined, rocksdbPath: kasumiPath }],
    ['a schemaVersion 1 manifest naming the Kasumi path', { schemaVersion: 1 }],
    ['a RocksDB path without kasumiPath', { kasumiPath: undefined, rocksdbPath: kasumiPath }],
    ['a string schema version', { schemaVersion: '2' }],
    ['a future schema version', { schemaVersion: 3 }],
    ['a missing schema version', { schemaVersion: undefined }],
    ['another database path', { kasumiPath: '/srv/services/pi/data/live' }],
    ['a nested database path', { kasumiPath: `${kasumiPath}/child` }],
    ['a trailing-slash alias', { kasumiPath: `${kasumiPath}/` }],
    ['a non-string database path', { kasumiPath: ['/srv/services/pi/data/canonical'] }],
    ['a numeric sequence', { kasumiSequence: 42 }],
    ['a bigint sequence', { kasumiSequence: 42n }],
    ['a null sequence', { kasumiSequence: null }],
    ['an empty sequence', { kasumiSequence: '' }],
    ['a leading-zero sequence', { kasumiSequence: '01' }],
    ['a negative sequence', { kasumiSequence: '-1' }],
    ['a fractional sequence', { kasumiSequence: '1.5' }],
    ['an exponent sequence', { kasumiSequence: '1e3' }],
    ['a hexadecimal sequence', { kasumiSequence: '0x10' }],
    ['a padded sequence', { kasumiSequence: ' 1' }],
    ['a sequence beyond u64', { kasumiSequence: '18446744073709551616' }],
    ['a twenty-digit sequence beyond u64', { kasumiSequence: '99999999999999999999' }],
    ['a twenty-one-digit sequence', { kasumiSequence: '100000000000000000000' }],
  ] as const)('rejects %s', (_label, fields) => {
    expect(() => recoveryHoldStorageTarget(manifest(fields), config)).toThrow('Recovery hold storage target mismatch');
  });

  it.each([
    ['a PostgreSQL configuration', { storageEngine: 'postgres', kasumiPath }],
    ['the removed RocksDB engine', { storageEngine: 'rocksdb', kasumiPath }],
    ['a configuration without KASUMI_PATH', { storageEngine: 'kasumi' }],
  ] as const)('rejects %s', (_label, configured) => {
    expect(() => recoveryHoldStorageTarget(manifest(), configured)).toThrow('Recovery hold storage target mismatch');
    expect(() => recoveryHoldStorageTarget(manifest({ kasumiPath: undefined }), configured))
      .toThrow('Recovery hold storage target mismatch');
  });
});
