import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { Metadata, TypeRegistry } from '@polkadot/types';
import { encodeAddress } from '@polkadot/util-crypto';
import { vi } from 'vitest';

import { ATTACKER_ACCOUNT, RECOVERY_CHECKPOINT } from '../src/burn-recovery.js';
import { readConfig } from '../src/config.js';
import type { KasumiTransferReceipt } from '../src/kasumi-admission.js';
import * as burnActivity from '../src/public-burn-activity.js';
import { PRE_FORK_HISTORY_HOLD_CHECKPOINT } from '../src/recovery-hold.js';
import { MemoryRepository } from '../src/repository/memory.js';
import { INDEXER_COLLECTIONS, type IndexerDocument } from '../src/repository/types.js';
import { SORA_LEGACY_IDENTITY_ANCHOR, SORA_MAINNET_GENESIS_HASH } from '../src/soraIdentity.js';
import {
  STATS_ADMISSION_ID, STATS_CURSOR_ID, STATS_RECONCILIATION_ID, requireStatsRecoveryState, statsEvidenceDigest,
  type StatsRecoveryAdmission,
} from '../src/stats-recovery.js';
import { TONSWAP_START_BLOCK } from '../src/tonswap-burn.js';
import { ChainIndexer } from '../src/worker/chain.js';

/**
 * Shared fixture for the Stats finalized-backlog layer tests. It follows `chain-stats-backlog.spec.ts`:
 * the drain, `indexFetchedBlock`, the rolling windows, the Stats write guard and `ethereumSettlement`
 * are real, while chain reads (blocks, finalized heads, exact valuation state, `ethBridge.requests`)
 * are synthetic. Unlike that spec, the admitted copy is seeded one block past the prefix, at the
 * recovery checkpoint, by a writer that predates the coverage layers. That lets the pinned
 * account-creation and public Burn prefixes hand over on the first indexed block, as on the
 * production writer. Synthetic fixture rows are not qualification evidence.
 */
export const hash = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
export const prefix = PRE_FORK_HISTORY_HOLD_CHECKPOINT;
export const repair = JSON.parse(readFileSync(new URL('./fixtures/stats-prefix-volume-repair.json', import.meta.url), 'utf8')) as IndexerDocument;
export const admission: StatsRecoveryAdmission = {
  schema: 'sora-nexus-canonical-stats-history-v1', approvedForStatsHistory: true, entitlementsReady: false,
  sourceDatabasePath: '/qualified/original-prefix', databasePath: '/isolated/stats-copy',
  prefix: { ...prefix, genesisHash: SORA_MAINNET_GENESIS_HASH },
  qualification: { databaseFilesSha256: 'a'.repeat(64), nativeAuditSha256: 'b'.repeat(64), executorReceiptSha256: 'c'.repeat(64), volumeRepairMarkerSha256: statsEvidenceDigest(repair) },
  policy: { version: 1, policyHash: hash(1), releaseManifestHash: hash(2), genesisHash: SORA_MAINNET_GENESIS_HASH,
    checkpoint: RECOVERY_CHECKPOINT, postForkAnchor: { block: RECOVERY_CHECKPOINT.block + 2, hash: hash(5) },
    substitutions: [{ old: hash(3), new: hash(4) }], attackerAccounts: [ATTACKER_ACCOUNT],
    metadata: [{ firstBlock: RECOVERY_CHECKPOINT.block, lastBlock: RECOVERY_CHECKPOINT.block + 100,
      executionCodeHash: hash(6), metadataHash: hash(7) }] },
};
export const admissionDigest = statsEvidenceDigest(admission);
/** The admitted Stats storage: a verified Kasumi transfer of `admission.databasePath` (synthetic receipt, not evidence). */
export const KASUMI_PATH = '/isolated/stats-kasumi';
export const kasumiTransfer: KasumiTransferReceipt = { schema: 'pi-kasumi-verified-transfer-v1', sourcePath: admission.databasePath,
  destinationPath: KASUMI_PATH, databaseId: '01'.repeat(16), admissionDigest, rows: 1,
  sourceDigest: 'd'.repeat(64), destinationDigest: 'd'.repeat(64) };
export const THRESHOLD = 8;
export const BATCH = 5;
export const AGGREGATE_TYPES = ['DAY', 'DEFAULT', 'HOUR', 'MONTH'];
/** The seeded checkpoint; `at(n)` is the n-th block indexed after it. */
export const BASE = RECOVERY_CHECKPOINT.block;
export const at = (n: number) => BASE + n;
export const hashFor = (height: number): string => height === prefix.block ? prefix.hash
  : height === RECOVERY_CHECKPOINT.block ? RECOVERY_CHECKPOINT.hash
    : height === admission.policy.postForkAnchor.block ? admission.policy.postForkAnchor.hash
      : hash(0x1000_0000 + height);
export const timeFor = (height: number) => prefix.timestamp + (height - prefix.block) * 6;
export const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_item, index) => from + index);
export const XOR = '0x0200000000000000000000000000000000000000000000000000000000000000';
export const VAL = '0x0200040000000000000000000000000000000000000000000000000000000000';
const UNIT = 10n ** 18n;
/** Synthetic SORA (SS58 prefix 69) accounts; recovery mode decodes every touched account. */
export const ss58 = (byte: number) => encodeAddress(new Uint8Array(32).fill(byte), 69);
export const ACCOUNTS = { sender: ss58(0xa1), bridger: ss58(0xa2), burner: ss58(0xa3), peerA: ss58(0xc1), peerB: ss58(0xc2),
  peerC: ss58(0xc3), multisig: ss58(0xc9) };

const codec = (value: unknown) => ({ toJSON: () => value, toString: () => String(value ?? '') });
export const eventRecord = (section: string, method: string, data: Record<string, unknown>, extrinsicIndex = 0) => ({
  phase: { isApplyExtrinsic: true, asApplyExtrinsic: { toNumber: () => extrinsicIndex } },
  event: { section, method, data: { toArray: () => Object.values(data).map(codec) },
    meta: { fields: Object.keys(data).map((name) => ({ name: { isSome: true, unwrap: () => ({ toString: () => name }) } })) } },
});
const txHash = (height: number, index: number) => hash(0x2_0000_0000_0000 + (height - prefix.block) * 16 + index);
const signed = (height: number, index: number, signer: string, section: string, method: string,
  args: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  isSigned: true, signer: { toString: () => signer }, hash: { toString: () => txHash(height, index) },
  method: { section, method, args: Object.values(args), meta: { args: Object.keys(args).map((name) => ({ name })) }, ...extra } });
const fee = (who: string, index: number) => eventRecord('xorFee', 'FeeWithdrawn', { who, amount: '7000000000000000' }, index);

/** Stored `ethBridge.requests(network, hash)` value, in the shape the spec-142 runtime returns it. */
type StoredRequest = { incoming: [{ transfer: Record<string, unknown> }, string] };
type BridgeRow = { id: string; kind: 'outgoing' | 'failedOutgoing' | 'settled' | 'unexecuted'; module: string; method: string;
  address: string; data: Record<string, unknown> };
export type BlockContent = {
  extrinsics: any[]; events: any[];
  /** Distinct `system.NewAccount` accounts in the block. */
  creations: number;
  /** Emitted XOR burn events, in base units. */
  burns: Array<{ atoms: bigint; tonswap: boolean }>;
  /** Fee-paying signed transactions and their summed fee. */
  transactions: number; fees: bigint;
  bridgeIncoming: number; bridgeOutgoing: number;
  /** Expected bridge history rows, written out independently of the indexer's projection. */
  bridge: BridgeRow[];
  /** `ethBridge.requests` entries that exist in this block's state only. */
  requests: Map<string, StoredRequest>;
};

// A finalized mainnet block (28,449,202, spec 142) with four bridgeMultisig.asMulti extrinsics: an executed
// importIncomingRequest, a new proposal, an approval and an executed finalizeIncomingRequest. Its extrinsics
// and events are decoded with the real runtime metadata and re-hosted at one synthetic height.
const mainnet = JSON.parse(gunzipSync(readFileSync(new URL('./fixtures/ethereum-bridge/val-settlements.json.gz', import.meta.url))).toString()) as {
  block: { height: number; hash: string; block: { block: { extrinsics: string[] } }; events: string };
  requests: Record<string, StoredRequest> };
const mainnetRegistry = new TypeRegistry();
mainnetRegistry.setMetadata(new Metadata(mainnetRegistry,
  gunzipSync(readFileSync(new URL('./fixtures/runtime-142/spec-142.metadata.scale.gz', import.meta.url)))));
const mainnetExtrinsics = mainnet.block.block.block.extrinsics.map((raw) => mainnetRegistry.createType('Extrinsic', raw));
const mainnetEvents = [...(mainnetRegistry.createType('Vec<EventRecord>', mainnet.block.events) as unknown as Iterable<unknown>)];
/** Offset of the block that carries the re-hosted mainnet bridge extrinsics. */
export const MAINNET_BRIDGE_OFFSET = 10;
export const MAINNET_BRIDGE = {
  importHash: '0xf9864c1414bbf102354df711df8b7824fe1101f93c5511118d5c3724e492fd86',
  finalizeHash: '0x1ec5f007b8a88be8682f0b16bd66a1e47a087caea38b90e839c5e26a9e4f8e57',
  ids: mainnetExtrinsics.map((extrinsic) => extrinsic.hash.toHex()),
  requests: mainnet.requests,
};

/** Calls the synthetic multisig proposals wrap. The stubbed registry decodes exactly these bytes. */
const syntheticCalls = new Map<string, { section: string; method: string; args: unknown[]; meta: { args: Array<{ name: string }> } }>();
export const registryCalls: Array<{ type: string; raw: string }> = [];
const syntheticRegistry = { createType: (type: string, raw: string) => {
  registryCalls.push({ type, raw });
  const call = syntheticCalls.get(raw);
  if (type !== 'Call' || !call) throw new Error(`Unknown synthetic call ${raw}`);
  return call;
} };
const finalizeCall = (soraHash: string) => {
  const raw = `0x6305${soraHash.slice(2)}00000000`;
  syntheticCalls.set(raw, { section: 'ethBridge', method: 'finalizeIncomingRequest', args: [soraHash, 0],
    meta: { args: [{ name: 'hash' }, { name: 'networkId' }] } });
  return { toHex: () => raw, toJSON: () => raw, toString: () => raw };
};

/**
 * Deterministic content of the block `offset` blocks after the seeded checkpoint: signed transfers with
 * account creations, outgoing and failed Ethereum bridge transfers, multisig approvals, executed and
 * failed incoming requests, plain and TONSWAP-marked XOR burns, and one re-hosted mainnet bridge block.
 */
export function blockContent(height: number): BlockContent {
  const n = height - BASE;
  const content: BlockContent = { extrinsics: [], events: [], creations: 0, burns: [], transactions: 0, fees: 0n,
    bridgeIncoming: 0, bridgeOutgoing: 0, bridge: [], requests: new Map() };
  if (n < 1) return content;
  const add = (extrinsic: (index: number) => any, events: (index: number) => any[], paysFee: string | null) => {
    const index = content.extrinsics.length;
    content.extrinsics.push(extrinsic(index));
    content.events.push(...events(index), ...(paysFee ? [fee(paysFee, index)] : []));
    if (paysFee) { content.transactions += 1; content.fees += 7_000_000_000_000_000n; }
    return txHash(height, index);
  };
  if (n === MAINNET_BRIDGE_OFFSET) {
    content.extrinsics.push(...mainnetExtrinsics);
    content.events.push(...mainnetEvents);
    content.bridgeIncoming += 2;
    const [imported, finalized] = [MAINNET_BRIDGE.requests[MAINNET_BRIDGE.importHash]!, MAINNET_BRIDGE.requests[MAINNET_BRIDGE.finalizeHash]!];
    content.requests.set(`0:${MAINNET_BRIDGE.importHash}`, imported).set(`0:${MAINNET_BRIDGE.finalizeHash}`, finalized);
    const settled = (index: number, request: StoredRequest, amount: string): BridgeRow => ({ id: MAINNET_BRIDGE.ids[index]!, kind: 'settled',
      module: 'bridgeMultisig', method: 'asMulti', address: mainnetExtrinsics[index]!.signer.toString(),
      data: { amount, assetId: (request.incoming[0].transfer.assetId as { code: string }).code, to: request.incoming[0].transfer.to,
        sidechainAddress: request.incoming[0].transfer.from, requestHash: request.incoming[0].transfer.txHash } });
    const pending = (index: number): BridgeRow => ({ id: MAINNET_BRIDGE.ids[index]!, kind: 'unexecuted', module: 'bridgeMultisig',
      method: 'asMulti', address: mainnetExtrinsics[index]!.signer.toString(),
      data: { rawCall: (mainnetExtrinsics[index]!.method.args[2] as { toHex(): string }).toHex() } });
    content.bridge.push(settled(1, imported, '46'), pending(2), pending(3), settled(4, finalized, '3000'));
    return content;
  }
  if (n % 3 === 0) {
    const recipient = ss58(0xb0 + (n / 3) % 3);
    add((index) => signed(height, index, ACCOUNTS.sender, 'assets', 'transfer',
      { assetId: XOR, to: recipient, amount: String(UNIT) }),
    (index) => [eventRecord('system', 'NewAccount', { account: recipient }, index)], ACCOUNTS.sender);
    content.creations += 1;
  }
  if (n % 7 === 2 || n % 7 === 4) {
    const failed = n % 7 === 4;
    const requestHash = hash(0x4000_0000 + height), to = `0x${(0xe0_0000 + n).toString(16).padStart(40, '0')}`;
    const amount = BigInt(n) * UNIT;
    const id = add((index) => signed(height, index, ACCOUNTS.bridger, 'ethBridge', 'transferToSidechain',
      { assetId: { code: VAL }, to, amount: String(amount), networkId: 0 }),
    (index) => failed ? [eventRecord('system', 'ExtrinsicFailed', { dispatchError: { module: { index: 50, error: '0x02000000' } } }, index)]
      : [eventRecord('ethBridge', 'RequestRegistered', { arg0: requestHash }, index),
        eventRecord('bridgeProxy', 'RequestStatusUpdate', { arg0: requestHash, arg1: 'Pending' }, index)], ACCOUNTS.bridger);
    if (!failed) content.bridgeOutgoing += 1;
    content.bridge.push({ id, kind: failed ? 'failedOutgoing' : 'outgoing', module: 'ethBridge', method: 'transferToSidechain',
      address: ACCOUNTS.bridger, data: failed ? { networkId: 0 }
        : { amount: String(n), assetId: VAL, sidechainAddress: to, requestHash, status: 'Pending' } });
  }
  if (n % 11 === 5 || n % 13 === 6) {
    const soraHash = hash(0x5000_0000 + height), ethHash = hash(0x6000_0000 + height);
    const recipient = ss58(0xd0 + n % 4), sidechain = `0x${(0xf0_0000 + n).toString(16).padStart(40, '0')}`;
    const amount = BigInt(n) * 1000n * UNIT;
    const timepoint = { height: { thischain: height - 3 }, index: 1 };
    const proposal = () => ({ id: ACCOUNTS.multisig, maybeTimepoint: timepoint, call: finalizeCall(soraHash), storeCall: true,
      maxWeight: { refTime: 34_565_000_000, proofSize: 3_688_220 } });
    const raw = proposal().call.toHex();
    const unexecuted = { id: ACCOUNTS.multisig, maybeTimepoint: timepoint, storeCall: true,
      maxWeight: { refTime: 34_565_000_000, proofSize: 3_688_220 }, rawCall: raw };
    const multisig = (index: number, peer: string) =>
      signed(height, index, peer, 'bridgeMultisig', 'asMulti', proposal(), { registry: syntheticRegistry });
    if (n % 13 === 6) {
      // A peer's execution attempt that the runtime rejected.
      const id = add((index) => multisig(index, ACCOUNTS.peerC),
        (index) => [eventRecord('system', 'ExtrinsicFailed', { dispatchError: { module: { index: 51, error: '0x05000000' } } }, index)], null);
      content.bridge.push({ id, kind: 'unexecuted', module: 'bridgeMultisig', method: 'asMulti', address: ACCOUNTS.peerC, data: unexecuted });
    }
    if (n % 11 === 5) {
      const approval = add((index) => multisig(index, ACCOUNTS.peerA),
        (index) => [eventRecord('bridgeMultisig', 'MultisigApproval', { arg0: ACCOUNTS.peerA, arg1: timepoint, arg2: ACCOUNTS.multisig, arg3: hash(0x7000_0000 + height) }, index)], null);
      content.bridge.push({ id: approval, kind: 'unexecuted', module: 'bridgeMultisig', method: 'asMulti', address: ACCOUNTS.peerA, data: unexecuted });
      const executed = add((index) => multisig(index, ACCOUNTS.peerB), (index) => [
        eventRecord('tokens', 'Transfer', { currency_id: { code: VAL }, from: ACCOUNTS.multisig, to: recipient, amount: String(amount) }, index),
        eventRecord('assets', 'Transfer', { arg0: ACCOUNTS.multisig, arg1: recipient, arg2: { code: VAL }, arg3: String(amount) }, index),
        eventRecord('bridgeProxy', 'RequestStatusUpdate', { arg0: ethHash, arg1: 'Done' }, index),
        eventRecord('ethBridge', 'IncomingRequestFinalized', { arg0: soraHash }, index),
        eventRecord('bridgeMultisig', 'MultisigExecuted', { arg0: ACCOUNTS.peerB, arg1: timepoint, arg2: ACCOUNTS.multisig, arg3: hash(0x7000_0000 + height), arg4: null }, index),
      ], null);
      content.bridgeIncoming += 1;
      content.requests.set(`0:${soraHash}`, { incoming: [{ transfer: { from: sidechain, to: recipient, assetId: { code: VAL },
        assetKind: 'SidechainOwned', amount: `0x${amount.toString(16).padStart(32, '0')}`, author: ACCOUNTS.peerA, txHash: ethHash,
        atHeight: 26_000_000 + n, timepoint, networkId: 0, shouldTakeFee: false } }, soraHash] });
      content.bridge.push({ id: executed, kind: 'settled', module: 'bridgeMultisig', method: 'asMulti', address: ACCOUNTS.peerB,
        data: { amount: String(n * 1000), assetId: VAL, to: recipient, sidechainAddress: sidechain, requestHash: ethHash } });
    }
  }
  if (n % 5 === 1) {
    const atoms = BigInt(n) * UNIT / 4n;
    add((index) => signed(height, index, ACCOUNTS.burner, 'assets', 'burn', { assetId: XOR, amount: String(atoms) }),
      (index) => [eventRecord('assets', 'Burn', { arg0: ACCOUNTS.burner, arg1: { code: XOR }, arg2: String(atoms) }, index)], ACCOUNTS.burner);
    content.burns.push({ atoms, tonswap: false });
  }
  if (n % 9 === 8) {
    const atoms = BigInt(n) * UNIT;
    const marker = JSON.stringify({ app: 'polkaswap', kind: 'tonswap-xor-burn', version: 1 });
    add((index) => signed(height, index, ACCOUNTS.burner, 'utility', 'batchAll', { calls: [
      { module: 'assets', method: 'burn', args: { assetId: XOR, amount: String(atoms) } },
      { module: 'system', method: 'remark', args: { remark: marker } }] }),
    (index) => [eventRecord('assets', 'Burn', { arg0: ACCOUNTS.burner, arg1: { code: XOR }, arg2: String(atoms) }, index)], ACCOUNTS.burner);
    content.burns.push({ atoms, tonswap: true });
  }
  return content;
}

export const fetchedBlock = (height: number, content: Pick<BlockContent, 'extrinsics' | 'events'> = blockContent(height)) => ({
  requestedHash: hashFor(height), timestamp: timeFor(height), events: content.events,
  signedBlock: { block: { extrinsics: content.extrinsics, header: { number: { toNumber: () => height },
    hash: { toString: () => hashFor(height) }, parentHash: { toString: () => hashFor(height - 1) } } } } });
export const emptyBlock = (height: number) => fetchedBlock(height, { extrinsics: [], events: [] });
const assetInfo = (id: string, symbol: string) => [id, { id, symbol, name: symbol, decimals: 18, supply: 0n }] as const;
export const exactState = (height: number) => ({ blockHeight: height, blockHash: hashFor(height),
  assets: new Map([assetInfo(XOR, 'XOR'), assetInfo(VAL, 'VAL')]), pools: new Map(),
  prices: new Map([[XOR, 3n * UNIT]]), orderBookLiquidityComplete: false, networkLiquidityStats: { liquidityUSD: '0', poolLiquidityUSD: '0',
    orderBookLiquidityUSD: '0', activePools: 0, activeOrderBooks: 0, listedAssets: 0 } });

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
/**
 * Operator evidence the production writer pins: the account-creation prefix and the public Burn prefix are
 * real files read by the real loaders. The historical TONSWAP campaign file must be root-owned, so its
 * loader returns the verified value directly.
 */
export function coverageEvidence() {
  const directory = mkdtempSync(join(tmpdir(), 'pi-stats-backlog-layer-'));
  const creation = { schema: 'pi-account-creation-prefix-v1', admissionDigest, startBlock: at(1), startParentHash: hashFor(BASE),
    startParentTimestamp: timeFor(BASE), throughBlock: at(3), throughHash: hashFor(at(3)), throughTimestamp: timeFor(at(3)),
    sourceSha256: 'd'.repeat(64), counts: [[at(3), timeFor(at(3)), 1]] };
  const burn = { schema: 'pi-public-burn-prefix-v1', genesisHash: SORA_MAINNET_GENESIS_HASH, policyHash: admission.policy.policyHash,
    admissionDigest, startBlock: BASE, throughBlock: BASE, throughTimestamp: timeFor(BASE), burnCount: 3, burnedXor: '12.5',
    tonswapCount: 1, tonswapXor: '2', startParentHash: prefix.hash, throughHash: hashFor(BASE), sourceSha256: 'e'.repeat(64) };
  const write = (name: string, value: unknown) => {
    const text = JSON.stringify(value), path = join(directory, name);
    writeFileSync(path, text, { mode: 0o600 });
    return { path, sha256: sha256(text) };
  };
  const creationFile = write('account-creations.json', creation), burnFile = write('public-burn-prefix.json', burn);
  const campaignActivity = { startBlock: TONSWAP_START_BLOCK, throughBlock: 27_728_669, throughTimestamp: 1_790_028_576, burnCount: 28,
    burnedXor: '10263.4', tonswapCount: 28, tonswapXor: '10263.4' };
  const campaign = { activity: campaignActivity, admissionDigest, startParentHash: hash(0x31), throughHash: hash(0x32), sha256: 'f'.repeat(64) };
  return { creation, creationSha256: creationFile.sha256, burn, burnSha256: burnFile.sha256, campaign,
    env: { STATS_ACCOUNT_CREATION_FILE: creationFile.path, STATS_ACCOUNT_CREATION_SHA256: creationFile.sha256,
      PUBLIC_BURN_PREFIX_PATH: burnFile.path, PUBLIC_BURN_PREFIX_SHA256: burnFile.sha256 },
    remove: () => rmSync(directory, { recursive: true, force: true }) };
}
export type CoverageEvidence = ReturnType<typeof coverageEvidence>;

/** An admitted Stats copy at the recovery checkpoint with its retained 30-day rolling BLOCK horizon. */
export async function seededRepository() {
  const repo = new MemoryRepository();
  const state = { lastIndexedBlock: BASE, blockHash: hashFor(BASE), blockTimestamp: timeFor(BASE), genesisHash: SORA_MAINNET_GENESIS_HASH };
  const monthStart = prefix.timestamp - 30 * 86_400;
  const retained = (height: number, timestamp: number): IndexerDocument => ({ collection: 'networkSnapshots',
    id: `block-${height}`, blockHeight: height, timestamp, data: { id: `block-${height}`, type: 'BLOCK', timestamp,
      accounts: 0, transactions: 1, swaps: 0, fees: '7', volumeUSD: '1.00000001', bridgeIncomingTransactions: 0, bridgeOutgoingTransactions: 0 } });
  await repo.upsertMany([
    repair,
    { collection: 'updatesStreams', id: STATS_ADMISSION_ID, blockHeight: prefix.block, timestamp: null,
      data: { id: STATS_ADMISSION_ID, admission, admissionDigest } },
    { collection: 'updatesStreams', id: STATS_CURSOR_ID, blockHeight: BASE, timestamp: null,
      data: { id: STATS_CURSOR_ID, admissionDigest, block: BASE, hash: hashFor(BASE), parentHash: prefix.hash,
        blockTimestamp: timeFor(BASE), entitlementsReady: false } },
    { collection: 'updatesStreams', id: 'chainState', blockHeight: BASE, timestamp: timeFor(BASE),
      data: { id: 'chainState', block: BASE, data: JSON.stringify(state) } },
    // The API reports a coherent checkpoint only beside the verified chain identity.
    { collection: 'updatesStreams', id: 'chainIdentity', blockHeight: SORA_LEGACY_IDENTITY_ANCHOR.block,
      timestamp: SORA_LEGACY_IDENTITY_ANCHOR.timestamp, data: { id: 'chainIdentity', block: SORA_LEGACY_IDENTITY_ANCHOR.block,
        data: JSON.stringify({ schemaVersion: 1, genesisHash: SORA_MAINNET_GENESIS_HASH,
          verificationBlock: SORA_LEGACY_IDENTITY_ANCHOR.block, verificationBlockHash: SORA_LEGACY_IDENTITY_ANCHOR.hash,
          verificationBlockTimestamp: SORA_LEGACY_IDENTITY_ANCHOR.timestamp, migration: 'fresh-database' }) } },
    retained(prefix.block - 3, monthStart - 1), retained(prefix.block - 2, monthStart + 1),
    retained(prefix.block - 1, prefix.timestamp - 6), retained(prefix.block, prefix.timestamp), retained(BASE, timeFor(BASE)),
  ]);
  return repo;
}

export type IndexCall = { block: number; refresh?: boolean; windows?: unknown; flush?: boolean; retire?: boolean; parentState?: number };
export type SettlementRead = { blockHash: string; label: string; network?: number; requestHash?: string; found?: boolean };

/**
 * No connection is started; the real drain runs against synthetic finalized heads. `threshold: null` leaves
 * the switch unset and `0` disables it. `refresh: 'real'` keeps the complete refresh and stubs only its
 * storage reads, as the core-readiness case of `chain-stats-backlog.spec.ts` does.
 */
export async function setup(head: number, evidence: CoverageEvidence,
  options: { threshold?: number | null; refresh?: 'recorded' | 'real'; seedRows?: IndexerDocument[] } = {}) {
  const threshold = options.threshold === undefined ? THRESHOLD : options.threshold;
  for (const [name, value] of Object.entries(evidence.env)) vi.stubEnv(name, value);
  vi.spyOn(burnActivity, 'loadHistoricalTonswapCampaign').mockReturnValue(evidence.campaign);
  // `seedRows` continues from a copy written by another run (for example another release's), instead of the seed.
  const repo = options.seedRows ? new MemoryRepository() : await seededRepository();
  if (options.seedRows) await repo.upsertMany(options.seedRows);
  const config = { ...readConfig(), storageEngine: 'kasumi' as const, kasumiPath: KASUMI_PATH, kasumiTransfer,
    chainStartBlock: prefix.block + 1, statsRecoveryAdmission: admission, burnRecoveryPolicy: admission.policy,
    chainBatchSize: BATCH, snapshotIntervalBlocks: 25, finalizedCatchupPrefetchConcurrency: 4,
    statsBacklogThresholdBlocks: threshold ?? undefined };
  const worker = new ChainIndexer(config, repo) as any;
  worker.observedGenesisHash = SORA_MAINNET_GENESIS_HASH;
  // The historical TONSWAP campaign is confirmed against these two canonical boundary hashes.
  const boundaryHash = (height: number) => height === evidence.campaign.activity.throughBlock ? evidence.campaign.throughHash
    : height === evidence.campaign.activity.startBlock - 1 ? evidence.campaign.startParentHash : hashFor(height);
  worker.api = { rpc: { chain: { getBlockHash: async (height: number) => ({ toHex: () => boundaryHash(height), toString: () => boundaryHash(height) }) } } };
  vi.spyOn(worker, 'fetchBlockTimestamp').mockImplementation(async (blockHash: unknown) =>
    blockHash === evidence.campaign.throughHash ? evidence.campaign.activity.throughTimestamp : 0);
  worker.pendingFinalizedBlock = head;
  const chain = { head, failFetch: new Set<number>(), failCommit: new Set<number>(), contentFor: blockContent,
    afterCommit: (_block: number): unknown => undefined, beforeRefresh: (_block: number): unknown => undefined };
  vi.spyOn(worker, 'fetchBlockByNumber').mockImplementation(async (height: unknown) => {
    if (chain.failFetch.delete(Number(height))) throw new Error(`archive unavailable at ${height}`);
    return fetchedBlock(Number(height), chain.contentFor(Number(height)));
  });
  const poll = vi.spyOn(worker, 'getIndexableFinalizedBlock').mockImplementation(async () => chain.head);
  vi.spyOn(worker, 'loadHistoricalValuationBaseline').mockImplementation(async (height: unknown) => exactState(Number(height)));
  // `ethereumSettlement` reads `ethBridge.requests` through the block-data API at the settlement block.
  // Only that state read is synthetic: a request exists solely in the state of the block that settled it.
  const settlements: SettlementRead[] = [];
  vi.spyOn(worker, 'fetchApiAtFrom').mockImplementation(async (_api: unknown, blockHash: unknown, label: unknown) => {
    const read: SettlementRead = { blockHash: String(blockHash), label: String(label) };
    settlements.push(read);
    const height = range(at(1), chain.head + 64).find((candidate) => hashFor(candidate) === blockHash);
    const requests = height === undefined ? new Map<string, StoredRequest>() : chain.contentFor(height).requests;
    return { query: { ethBridge: { requests: async (network: number, requestHash: string) => {
      const stored = requests.get(`${network}:${requestHash}`) ?? null;
      Object.assign(read, { network, requestHash, found: stored !== null });
      return stored;
    } } } };
  });
  const windows = vi.spyOn(worker, 'initializeNetworkBackfillWindows');
  // The complete refresh is either a recorded no-op or the real one over stubbed storage reads.
  const refreshed: number[] = [];
  const completeRefresh = worker.refreshDerivedState.bind(worker);
  const refresh = vi.spyOn(worker, 'refreshDerivedState').mockImplementation(async (...args: unknown[]) => {
    await chain.beforeRefresh(Number(args[0]));
    if (options.refresh === 'real') await completeRefresh(...args);
    refreshed.push(Number(args[0]));
  });
  const storage = {
    projection: vi.spyOn(worker, 'getProjectionQueryAt').mockResolvedValue({}),
    assets: vi.spyOn(worker, 'loadAssetStorageDomain').mockResolvedValue({ assetInfos: [], tokenIssuances: [], nativeXorIssuance: 0n,
      assetMetadataAuthoritative: true }),
    pools: vi.spyOn(worker, 'loadPoolStorageDomain').mockResolvedValue({ poolProperties: [], poolReserves: [], poolIssuances: [],
      poolReservesAuthoritative: true }),
    orderBooks: vi.spyOn(worker, 'loadDerivedStorageDomainWithStatus').mockResolvedValue({ value: { orderBooks: [], orderBookBids: [],
      orderBookAsks: [], orderBookLimitOrders: [] }, refreshed: true, authoritativeForGeneration: true }),
    derived: vi.spyOn(worker, 'loadDerivedStorageDomain').mockResolvedValue([]),
    analytics: vi.spyOn(worker, 'buildAnalytics').mockResolvedValue({ orderBookActiveReserves: new Map(), network: new Map() }),
  };
  const retry = vi.spyOn(worker, 'scheduleFinalizedHeadRetry').mockImplementation(() => undefined);
  const calls: IndexCall[] = [];
  const index = worker.indexFetchedBlock.bind(worker);
  vi.spyOn(worker, 'indexFetchedBlock').mockImplementation(async (fetched: any, indexOptions: any = {}) => {
    const block = fetched.signedBlock.block.header.number.toNumber();
    calls.push({ block, refresh: indexOptions.refreshDerivedState, windows: indexOptions.networkAggregateWindows,
      flush: indexOptions.flushNetworkAggregates, retire: indexOptions.retireExpiredNetworkBlocks,
      parentState: indexOptions.historicalValuationState?.blockHeight });
    await index(fetched, indexOptions);
    await chain.afterCommit(block);
  });
  // The guard forwards each validated block transaction to the backend as one upsertMany. `failCommit`
  // rejects that transaction in the backend, after the guard validated it and before anything is stored.
  const commits: IndexerDocument[][] = [];
  const writes: Array<{ kind: 'upsert' | 'upsertMany' | 'deleteMany'; rows: number; cursor: number | null }> = [];
  const upsertMany = repo.upsertMany.bind(repo), upsert = repo.upsert.bind(repo), deleteMany = repo.deleteMany.bind(repo);
  vi.spyOn(repo, 'upsertMany').mockImplementation(async (rows: IndexerDocument[]) => {
    const cursor = rows.find((row) => row.id === STATS_CURSOR_ID);
    if (cursor && chain.failCommit.delete(Number(cursor.data.block))) {
      throw new Error(`storage rejected the transaction of block ${cursor.data.block}`);
    }
    writes.push({ kind: 'upsertMany', rows: rows.length, cursor: cursor ? Number(cursor.data.block) : null });
    if (cursor) commits.push(structuredClone(rows));
    return upsertMany(rows);
  });
  vi.spyOn(repo, 'upsert').mockImplementation(async (row: IndexerDocument) => {
    writes.push({ kind: 'upsert', rows: 1, cursor: null });
    return upsert(row);
  });
  vi.spyOn(repo, 'deleteMany').mockImplementation(async (...args: Parameters<MemoryRepository['deleteMany']>) => {
    writes.push({ kind: 'deleteMany', rows: args[1].length, cursor: null });
    return deleteMany(...args);
  });
  const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  /** Moves the finalized head as the subscription and the archive poll would. */
  const finalize = (block: number) => {
    chain.head = Math.max(chain.head, block);
    worker.pendingFinalizedBlock = Math.max(worker.pendingFinalizedBlock, block);
    worker.updateFinalizedStatus(block);
  };
  return { repo, worker, config, chain, poll, windows, refresh, refreshed, storage, retry, calls, commits, writes, settlements, info, error, finalize };
}
export type Layer = Awaited<ReturnType<typeof setup>>;

export const indexedBlock = async (repo: MemoryRepository) => (await requireStatsRecoveryState(repo, admission)).lastIndexedBlock;
export const aggregateRows = async (repo: MemoryRepository) =>
  (await repo.list('networkSnapshots')).filter((row) => row.data.type !== 'BLOCK');
export const flushedBlocks = (calls: IndexCall[]) => calls.filter((call) => call.flush).map((call) => call.block);

/** Every stored row by collection, sorted by id. The marker's random generation is the only masked value. */
export async function snapshot(repo: MemoryRepository, comparable: (row: IndexerDocument) => IndexerDocument | null = (row) => row) {
  const rows: Record<string, IndexerDocument[]> = {};
  for (const collection of INDEXER_COLLECTIONS) {
    rows[collection] = (await repo.list(collection))
      .map((row) => row.id === STATS_RECONCILIATION_ID ? { ...row, data: { ...row.data, generation: null } } : row)
      .map(comparable).filter((row): row is IndexerDocument => row !== null).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  }
  return rows;
}
