#!/usr/bin/env node
// Seeds a DISPOSABLE, TEST-ONLY admitted canonical Stats copy at a real finalized block C.
//
// Structure follows tests/chain-stats-backlog.spec.ts fixture(): test-only admission, Stats cursor,
// chainState at C (real hash/timestamp), the pinned volume-repair marker fixture and a retained
// 30-day BLOCK horizon. Nothing here is qualification evidence; the admission is test-only.
//
// usage: KASUMI_NATIVE_MODULE=<absolute addon> node seed.mjs --release=<built release dir> --anchor=<anchor.json>
//          --out=<dir> --db=<new absolute seed db dir> --live-db=<absolute path every run will use> [--rows=432000]
// The release must be Kasumi-only (RocksDB was removed after 3ed713b; the 2026-11-26 evidence used RocksDB seeds).
// Copy the stopped seed directory to --live-db for each run (storage:copy:kasumi does it with verification).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const args = Object.fromEntries(process.argv.slice(2).map((a) => { const m = /^--([^=]+)=(.*)$/.exec(a); return [m[1], m[2]]; }));
const release = fs.realpathSync(args.release);
const load = (file) => import(pathToFileURL(path.join(release, 'dist/src', file)).href);
const anchor = JSON.parse(fs.readFileSync(args.anchor, 'utf8'));
const OUT = args.out;
const SEED_DB = args.db;
const LIVE_DB = args['live-db'];
const WINDOW_ROWS = Number(args.rows ?? 432_000);
fs.mkdirSync(OUT, { recursive: true });
if (fs.existsSync(SEED_DB)) throw new Error(`${SEED_DB} already exists`);

const { RECOVERY_CHECKPOINT, ATTACKER_ACCOUNT, validateBurnRecoveryPolicy } = await load('burn-recovery.js');
const { PRE_FORK_HISTORY_HOLD_CHECKPOINT } = await load('recovery-hold.js');
const { SORA_MAINNET_GENESIS_HASH, SORA_LEGACY_IDENTITY_ANCHOR } = await load('soraIdentity.js');
const stats = await load('stats-recovery.js');
const { validateRecoveryRuntimeUpgrades, recoveryDecodingPolicy } = await load('recovery-runtime-upgrades.js');
const { KasumiRepository } = await load('repository/kasumi.js');
const { readConfig } = await load('config.js');

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const testHash = (label) => `0x${sha256(`stats-backlog-rehearsal:${label}`)}`;
const writePinned = (name, value) => {
  const text = JSON.stringify(value);
  fs.writeFileSync(path.join(OUT, name), text);
  return { path: path.join(OUT, name), sha256: sha256(text) };
};

// The real reviewed upgrades (spec 141 at 28,343,400 and spec 142 at 28,430,707) and the real
// spec-138 base witness, copied from the repository fixture. Only their binding is test-only.
const reviewed = JSON.parse(fs.readFileSync(path.join(release, 'tests/fixtures/runtime-142/runtime-upgrades.json'), 'utf8'));
const policy = {
  version: 1,
  policyHash: testHash('policy'),
  releaseManifestHash: testHash('release-manifest'),
  genesisHash: SORA_MAINNET_GENESIS_HASH,
  checkpoint: { ...RECOVERY_CHECKPOINT },
  // Real finalized recovery-chain block (also recorded in tests/fixtures/pi-stats-qualification).
  postForkAnchor: { block: anchor.postForkAnchor.block, hash: anchor.postForkAnchor.hash },
  substitutions: [{ old: testHash('substituted-old'), new: testHash('substituted-new') }],
  attackerAccounts: [ATTACKER_ACCOUNT],
  metadata: [
    // Never decoded here: every indexed block lies in the spec-142 range.
    { firstBlock: RECOVERY_CHECKPOINT.block, lastBlock: reviewed.base.firstBlock - 1,
      executionCodeHash: testHash('pre-138-code'), metadataHash: testHash('pre-138-metadata') },
    { ...reviewed.base },
  ],
};
validateBurnRecoveryPolicy(policy);
const upgrades = {
  schema: reviewed.schema, genesisHash: SORA_MAINNET_GENESIS_HASH, policyHash: policy.policyHash,
  releaseManifestHash: policy.releaseManifestHash, policyDigest: stats.statsEvidenceDigest(policy),
  base: { ...reviewed.base }, upgrades: reviewed.upgrades,
};
validateRecoveryRuntimeUpgrades(upgrades, policy);
const decoding = recoveryDecodingPolicy(policy, upgrades);

const repair = JSON.parse(fs.readFileSync(path.join(release, 'tests/fixtures/stats-prefix-volume-repair.json'), 'utf8'));
const admission = {
  schema: 'sora-nexus-canonical-stats-history-v1', approvedForStatsHistory: true, entitlementsReady: false,
  sourceDatabasePath: path.join(path.dirname(LIVE_DB), 'test-only-unqualified-source'), databasePath: LIVE_DB,
  prefix: { ...PRE_FORK_HISTORY_HOLD_CHECKPOINT, genesisHash: SORA_MAINNET_GENESIS_HASH },
  qualification: { databaseFilesSha256: sha256('test-only: no database file manifest'),
    nativeAuditSha256: sha256('test-only: no native audit'), executorReceiptSha256: sha256('test-only: no executor receipt'),
    volumeRepairMarkerSha256: stats.statsEvidenceDigest(repair) },
  policy,
};
stats.validateStatsRecoveryAdmission(admission);
const admissionDigest = stats.statsEvidenceDigest(admission);

const C = anchor.block;
const first = C - WINDOW_ROWS - 1; // boundary anchor: one block (6 s) before the 30-day window
const timeOf = (height) => anchor.timestamp - (C - height) * 6;
const hashOf = (height) => height === C ? anchor.hash : height === C - 1 ? anchor.parentHash : testHash(`block-${height}`);

// Deterministic counters. Stock fields are constants; flow fields follow a fixed-seed PRNG.
let state = 0x5eed_2026;
const random = () => { state |= 0; state = (state + 0x6d2b79f5) | 0; let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const FEE = 700_000_000_000_000n; // 0.0007 XOR per fee-paying signed transaction
const STOCK = { liquidityUSD: '2500000.00000000', poolLiquidityUSD: '2500000.00000000', orderBookLiquidityUSD: '0.00000000',
  activePools: 120, activeOrderBooks: 0, listedAssets: 250 };
const totals = { transactions: 0, swaps: 0, fees: 0n, volumeUSD8: 0n, creations: 0, bridgeIn: 0, bridgeOut: 0 };
function blockRow(height) {
  const draw = random();
  const transactions = draw < 0.80 ? 0 : draw < 0.95 ? 1 : draw < 0.99 ? 2 : 3;
  let swaps = 0, volume = 0n;
  for (let i = 0; i < transactions; i++) if (random() < 0.3) { swaps++; volume += BigInt(Math.floor(random() * 500 * 1e8)) + 100_000_000n; }
  const creations = random() < 0.01 ? 1 : 0;
  const bridgeIn = random() < 0.0005 ? 1 : 0, bridgeOut = random() < 0.0005 ? 1 : 0;
  const fees = FEE * BigInt(transactions);
  totals.transactions += transactions; totals.swaps += swaps; totals.fees += fees; totals.volumeUSD8 += volume;
  totals.creations += creations; totals.bridgeIn += bridgeIn; totals.bridgeOut += bridgeOut;
  const timestamp = timeOf(height);
  const whole = volume / 100_000_000n, fraction = (volume % 100_000_000n).toString().padStart(8, '0');
  return { collection: 'networkSnapshots', id: `block-${height}`, blockHeight: height, timestamp, data: {
    id: `block-${height}`, type: 'BLOCK', timestamp,
    // Exactly what the Stats write guard stores for suffix BLOCK rows.
    accounts: null, accountCountAvailable: false,
    accountCreationEvents: { version: 1, blockHash: hashOf(height), parentHash: hashOf(height - 1), count: creations, admissionDigest },
    transactions, fees: fees.toString(), ...STOCK, volumeUSD: `${whole}.${fraction}`, swaps,
    bridgeIncomingTransactions: bridgeIn, bridgeOutgoingTransactions: bridgeOut } };
}

process.env.STORAGE_ENGINE = 'kasumi';
process.env.KASUMI_PATH = SEED_DB;
const repository = new KasumiRepository({ ...readConfig(), storageEngine: 'kasumi', kasumiPath: SEED_DB, kasumiCreateIfMissing: true });
await repository.prepare();
const started = Date.now();
const chainState = { lastIndexedBlock: C, genesisHash: SORA_MAINNET_GENESIS_HASH, blockHash: anchor.hash, blockTimestamp: anchor.timestamp };
const identity = { schemaVersion: 1, genesisHash: SORA_MAINNET_GENESIS_HASH, verificationBlock: SORA_LEGACY_IDENTITY_ANCHOR.block,
  verificationBlockHash: SORA_LEGACY_IDENTITY_ANCHOR.hash, verificationBlockTimestamp: SORA_LEGACY_IDENTITY_ANCHOR.timestamp,
  migration: 'legacy-production-anchor-v1' };
await repository.upsertMany([
  repair,
  { collection: 'updatesStreams', id: stats.STATS_ADMISSION_ID, blockHeight: PRE_FORK_HISTORY_HOLD_CHECKPOINT.block, timestamp: null,
    data: { id: stats.STATS_ADMISSION_ID, admission, admissionDigest } },
  { collection: 'updatesStreams', id: stats.STATS_CURSOR_ID, blockHeight: C, timestamp: null,
    data: { id: stats.STATS_CURSOR_ID, admissionDigest, block: C, hash: anchor.hash, parentHash: anchor.parentHash,
      blockTimestamp: anchor.timestamp, entitlementsReady: false } },
  { collection: 'updatesStreams', id: 'chainState', blockHeight: C, timestamp: anchor.timestamp,
    data: { id: 'chainState', block: C, data: JSON.stringify(chainState) } },
  { collection: 'updatesStreams', id: 'chainIdentity', blockHeight: identity.verificationBlock, timestamp: identity.verificationBlockTimestamp,
    data: { id: 'chainIdentity', block: identity.verificationBlock, data: JSON.stringify(identity) } },
]);
const BATCH = 4_000;
let written = 0;
for (let from = first; from <= C; from += BATCH) {
  const rows = [];
  for (let height = from; height <= Math.min(C, from + BATCH - 1); height++) rows.push(blockRow(height));
  await repository.upsertMany(rows);
  written += rows.length;
}
await repository.flushWrites?.();
const check = await stats.requireStatsRecoveryState(repository, admission);
await repository.close();

const files = { policy: writePinned('policy.json', policy), admission: writePinned('admission.json', admission),
  runtimeUpgrades: writePinned('runtime-upgrades.json', upgrades) };
const summary = {
  testOnly: true, seededAt: new Date().toISOString(), seedSeconds: (Date.now() - started) / 1000, release,
  checkpoint: { block: C, hash: anchor.hash, parentHash: anchor.parentHash, timestamp: anchor.timestamp,
    iso: new Date(anchor.timestamp * 1000).toISOString() },
  verifiedState: check, admissionDigest, liveDatabasePath: LIVE_DB, seedDatabasePath: SEED_DB, files,
  policy: { policyHash: policy.policyHash, postForkAnchor: policy.postForkAnchor, policyDigest: upgrades.policyDigest,
    decodingWitnesses: decoding.metadata },
  blockHorizon: { rows: written, firstBlock: first, lastBlock: C, boundaryAnchor: { block: first, timestamp: timeOf(first) },
    windowFirstBlock: first + 1, windowFirstTimestamp: timeOf(first + 1), cadenceSeconds: 6,
    oldestWindowTimestamp: anchor.timestamp - 30 * 86_400,
    counters: { prng: 'mulberry32 seed 0x5eed2026', transactionsPerBlock: 'P(0)=0.80 P(1)=0.15 P(2)=0.04 P(3)=0.01',
      feePerTransaction: FEE.toString(), swapProbabilityPerTransaction: 0.3, swapVolumeUSD: 'uniform 1..501 USD (8 decimals)',
      accountCreationProbability: 0.01, bridgeIncomingProbability: 0.0005, bridgeOutgoingProbability: 0.0005, stock: STOCK,
      syntheticHashes: 'sha256("stats-backlog-rehearsal:block-<height>") except C (real) and C-1 (real parent of C)' },
    totals: { ...totals, fees: totals.fees.toString(), volumeUSD8: totals.volumeUSD8.toString() } },
};
fs.writeFileSync(path.join(OUT, 'seed-summary.json'), JSON.stringify(summary, null, 1));
console.log(JSON.stringify({ seeded: true, rows: written, seconds: summary.seedSeconds, checkpoint: summary.checkpoint }));
