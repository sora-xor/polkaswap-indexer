import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { isNonzeroCanonicalSubstrateHash, SORA_MAINNET_GENESIS_HASH } from './soraIdentity.js';

type Transfer = { amount: string; assetId: string; requestHash: string; sidechainAddress: string; to: string };
type Row = {
  id: string;
  blockHeight: number;
  blockHash: string;
  module: string;
  method: string;
  transfer: Transfer | null;
};
export type EthereumBridgeHistory = ReadonlyMap<string, Row>;
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const height = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;

/** Load immutable, hash-pinned repairs for exact already-indexed Ethereum bridge extrinsics. */
export function loadEthereumBridgeHistory(env: NodeJS.ProcessEnv): EthereumBridgeHistory {
  const path = env.ETH_BRIDGE_HISTORY_REPAIR_FILE;
  const pin = env.ETH_BRIDGE_HISTORY_REPAIR_SHA256;
  const rows = new Map<string, Row>();
  if (path === undefined && pin === undefined) return rows;
  if (!path || !isAbsolute(path) || !pin || !/^[0-9a-f]{64}$/.test(pin))
    throw new Error('Invalid Ethereum bridge history repair configuration');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let raw: Buffer;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new Error('Invalid Ethereum bridge repair file');
    raw = readFileSync(fd);
  } finally {
    closeSync(fd);
  }
  if (createHash('sha256').update(raw).digest('hex') !== pin) throw new Error('Ethereum bridge repair pin differs');
  const manifest: unknown = JSON.parse(raw.toString('utf8'));
  if (!object(manifest) || manifest.schema !== 'pi-ethereum-bridge-history-v1' || manifest.genesisHash !== SORA_MAINNET_GENESIS_HASH ||
    !height(manifest.firstBlock) || !height(manifest.throughBlock) || manifest.firstBlock > manifest.throughBlock ||
    !isNonzeroCanonicalSubstrateHash(manifest.throughHash) || !Array.isArray(manifest.records))
    throw new Error('Invalid Ethereum bridge repair manifest');
  for (const row of manifest.records) {
    if (!object(row) || !isNonzeroCanonicalSubstrateHash(row.id) || rows.has(row.id) || !isNonzeroCanonicalSubstrateHash(row.blockHash) ||
      !height(row.blockHeight) || row.blockHeight < manifest.firstBlock || row.blockHeight > manifest.throughBlock ||
      (row.blockHeight === manifest.throughBlock && row.blockHash !== manifest.throughHash) ||
      !(row.module === 'bridgeMultisig' && row.method === 'asMulti' || row.module === 'ethBridge' && row.method === 'transferToSidechain')) {
      throw new Error('Invalid bridge history extrinsic binding');
    }
    const t = row.transfer;
    if (t !== null && (!object(t) || Object.keys(t).sort().join(',') !== 'amount,assetId,requestHash,sidechainAddress,to' ||
      !isNonzeroCanonicalSubstrateHash(t.assetId) || !isNonzeroCanonicalSubstrateHash(t.requestHash) ||
      typeof t.sidechainAddress !== 'string' || !/^0x[0-9a-f]{40}$/i.test(t.sidechainAddress) ||
      typeof t.amount !== 'string' || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(t.amount) ||
      typeof t.to !== 'string' || !(row.module === 'ethBridge' ? /^0x[0-9a-f]{40}$/i : /^[1-9A-HJ-NP-Za-km-z]{32,64}$/).test(t.to))) {
      throw new Error('Invalid verified bridge history transfer');
    }
    rows.set(row.id, row as Row);
  }
  return rows;
}

/** Expose only verified transfer fields for a repaired row; preserve unrelated history and original call bytes. */
export function ethereumBridgeHistoryData(parent: Record<string, unknown>, rows: EthereumBridgeHistory): unknown {
  const wire = typeof parent.historyWireHashV1 === 'string' ? rows.get(parent.historyWireHashV1) : undefined;
  const row = wire ?? (typeof parent.id === 'string' && rows.get(parent.id));
  if (!row || row.blockHeight !== parent.blockHeight || row.blockHash !== parent.blockHash ||
    row.module !== parent.module || row.method !== parent.method)
    return parent.data;
  if (row.transfer) return { ...(object(parent.data) ? parent.data : {}), ...row.transfer };
  return unexecutedBridgeCall(parent.data);
}

/** Keep raw multisig proposal bytes available without exposing them as an executed incoming transfer. */
export function unexecutedBridgeCall(data: unknown): unknown {
  if (!object(data)) return data;
  const { call, amount, amountUSD, assetId, requestHash, sidechainAddress, to, ...rest } = data;
  return call === undefined ? rest : { ...rest, rawCall: call };
}
