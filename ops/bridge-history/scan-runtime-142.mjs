/** Verify finalized blocks against the deployed decoder and the appended spec-142 witness. */
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
const STAGE = '/srv/services/pi-stats-recovery-20261107/runtime-141-20261115';
const require = createRequire(`${STAGE}/release/package.json`);
// Load the same ESM package instances that the release's own dist modules resolve.
const esm = (name) => import(pathToFileURL(`${dirname(require.resolve(`${name}/package.json`))}/index.js`).href);
const { WsProvider } = await esm('@polkadot/api');
const { blake2AsHex } = await esm('@polkadot/util-crypto');
const { compactToU8a, u8aToHex } = await esm('@polkadot/util');
const { loadBurnRecoveryPolicy } = await import(`${STAGE}/release/dist/src/burn-recovery.js`);
const { loadRecoveryRuntimeUpgrades, recoveryDecodingPolicy } = await import(`${STAGE}/release/dist/src/recovery-runtime-upgrades.js`);
const { RecoveryBlockDecoder, recoveryMetadataWitness, RECOVERY_EVENTS_KEY, RECOVERY_TIMESTAMP_KEY } =
  await import(`${STAGE}/release/dist/src/recovery-metadata.js`);
const { wireBlockHex, wireExtrinsicHex } = await import(`${STAGE}/release/dist/src/scale-block.js`);

const [endpoint, firstArg, lastArg] = process.argv.slice(2);
const UPGRADES_PIN = '8ab0cd70e28668e1a5e027ca7b416a93de0d730c7ddb6bb19ca65cf220e6f836';
const policy = loadBurnRecoveryPolicy('/srv/services/pi-stats-recovery-20261107/evidence/live-policy.json',
  '805a7874830d7fe19406730d0f5fec257fd6dca7df9c10e9077bf422b49e79b1');
const extension = loadRecoveryRuntimeUpgrades(`/srv/services/pi-stats-recovery-20261107/runtime-142-20261120/inputs/${UPGRADES_PIN}/runtime-upgrades.json`, UPGRADES_PIN, policy);
const effective = recoveryDecodingPolicy(policy, extension);
const decoder = new RecoveryBlockDecoder(effective);
const upgrade = extension.upgrades.at(-1);
const provider = new WsProvider(endpoint, false, {}, 60_000);
await provider.connect(); await provider.isReady;
const send = (method, params) => provider.send(method, params);
const CODE_KEY = '0x3a636f6465';
const SAMPLE = 997;
const first = Number(firstArg ?? 28430707);
const finalized = await send('chain_getHeader', [await send('chain_getFinalizedHead', [])]);
const last = Math.min(Number(lastArg ?? Number.MAX_SAFE_INTEGER), parseInt(finalized.number, 16));
const metadataByHash = new Map();
const report = { bridgeRows: [], revision: 3, endpoint, first, last, upgradesSha256: UPGRADES_PIN, blocks: 0, extrinsics: 0, signedExtrinsics: 0,
  generalV5Extrinsics: 0, events: 0, metadataFetches: 0, witnesses: {}, parentVersions: {}, eventCensus: {}, callCensus: {},
  failures: [], started: new Date().toISOString() };

async function check(height) {
  const hash = await send('chain_getBlockHash', [height]);
  const header = await send('chain_getHeader', [hash]);
  const parent = header.parentHash;
  const witness = recoveryMetadataWitness(effective, height);
  const [block, events, timestamp, parentVersion, parentCode] = await Promise.all([
    send('chain_getBlock', [hash]), send('state_getStorage', [RECOVERY_EVENTS_KEY, hash]),
    send('state_getStorage', [RECOVERY_TIMESTAMP_KEY, hash]), send('state_getRuntimeVersion', [parent]),
    send('state_getStorageHash', [CODE_KEY, parent])]);
  if (parentCode !== witness.executionCodeHash) throw new Error(`parent code ${parentCode} differs from witness ${witness.executionCodeHash}`);
  const upgraded = height > upgrade.enactmentBlock;
  if (upgraded ? parentVersion.specVersion !== upgrade.specVersion || parentVersion.transactionVersion !== upgrade.transactionVersion
    : parentVersion.specVersion !== upgrade.previousSpecVersion) {
    throw new Error(`parent runtime ${parentVersion.specVersion}/${parentVersion.transactionVersion} differs from the reviewed range`);
  }
  let metadata = metadataByHash.get(witness.metadataHash);
  if (!metadata || height === witness.firstBlock || height === first || height % SAMPLE === 0) {
    const fetched = await send('state_getMetadata', [parent]); report.metadataFetches += 1;
    if (blake2AsHex(fetched, 256) !== witness.metadataHash) throw new Error('parent metadata differs from witness');
    metadataByHash.set(witness.metadataHash, fetched); metadata = fetched;
  }
  const decoded = decoder.decode(effective, hash, height, metadata, block, events, timestamp);
  if (decoded.events.toHex() !== events) throw new Error('events do not re-encode byte for byte');
  const raw = block.block.extrinsics;
  const extrinsics = decoded.signedBlock.block.extrinsics;
  if (extrinsics.length !== raw.length) throw new Error('extrinsic count differs');
  extrinsics.forEach((extrinsic, index) => {
    if (wireExtrinsicHex(extrinsic) !== raw[index]) throw new Error(`extrinsic ${index} wire bytes differ`);
    const call = `${extrinsic.method.section}.${extrinsic.method.method}`;
    if (call === 'bridgeMultisig.asMulti' || call === 'ethBridge.transferToSidechain') {
      const phased = decoded.events.filter(r => r.phase.isApplyExtrinsic && r.phase.asApplyExtrinsic.toNumber() === index);
      report.bridgeRows.push({ id: extrinsic.hash.toHex(), blockHeight:height, blockHash:hash, index, call,
        finalized: phased.some(r => r.event.section === 'ethBridge' && r.event.method === 'IncomingRequestFinalized') });
    }
    report.callCensus[call] = (report.callCensus[call] ?? 0) + 1;
    if (extrinsic.isSigned) report.signedExtrinsics += 1;
    if (extrinsic.version === 0x45 && extrinsic.isGeneral?.()) report.generalV5Extrinsics += 1;
  });
  const assembled = decoded.signedBlock.block.header.toHex() + u8aToHex(compactToU8a(raw.length)).slice(2) +
    raw.map((row) => row.slice(2)).join('');
  if (wireBlockHex(decoded.signedBlock.block, `block ${height}`) !== assembled) throw new Error('wire block bytes differ');
  for (const record of decoded.events) {
    const name = `${record.event.section}.${record.event.method}`;
    report.eventCensus[name] = (report.eventCensus[name] ?? 0) + 1;
  }
  report.blocks += 1; report.extrinsics += raw.length; report.events += decoded.events.length;
  const key = `${witness.firstBlock}-${witness.lastBlock}:${witness.metadataHash}`;
  report.witnesses[key] = (report.witnesses[key] ?? 0) + 1;
  const version = `${parentVersion.specVersion}/${parentVersion.transactionVersion}`;
  report.parentVersions[version] = (report.parentVersions[version] ?? 0) + 1;
}

let next = first;
async function worker() {
  for (;;) {
    const height = next++;
    if (height > last) return;
    try { await check(height); } catch (error) {
      report.failures.push({ height, error: String(error?.message ?? error).slice(0, 300) });
      if (report.failures.length > 20) throw new Error('too many failures');
    }
  }
}
// The private gateway closes a connection with 16 pending requests; three workers keep at most 15 in flight.
await Promise.all(Array.from({ length: 3 }, worker));
report.finished = new Date().toISOString();
report.passed = report.failures.length === 0 && report.blocks === last - first + 1;
await provider.disconnect();
console.log(JSON.stringify(report, null, 1));
process.exit(report.passed ? 0 : 1);
