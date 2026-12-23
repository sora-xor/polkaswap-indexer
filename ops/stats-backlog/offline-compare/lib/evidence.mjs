// The pinned evidence files the production reader and writer start with (README: "Pinned evidence"), loaded with the
// release's own loaders (which verify each file's SHA-256 pin and its binding to the Stats admission) and bound to the
// state each database stores.
import { isAbsolute } from 'node:path';
import { decimalStringToScaled } from './allowlist.mjs';
import { fileSha256, readFileStable, sha256 } from './kasumi.mjs';

/** Each evidence file by the live writer's environment names (the release reads exactly these). */
export const EVIDENCE_SPECS = Object.freeze([
  { name: 'accountCreation', path: 'STATS_ACCOUNT_CREATION_FILE', pin: 'STATS_ACCOUNT_CREATION_SHA256' },
  { name: 'tonswapCampaign', path: 'PUBLIC_TONSWAP_CAMPAIGN_PATH', pin: 'PUBLIC_TONSWAP_CAMPAIGN_SHA256' },
  { name: 'publicBurnPrefix', path: 'PUBLIC_BURN_PREFIX_PATH', pin: 'PUBLIC_BURN_PREFIX_SHA256' },
  { name: 'publicBurnHistory', path: 'PUBLIC_BURN_HISTORY_PATH', pin: 'PUBLIC_BURN_HISTORY_SHA256' },
  { name: 'closedVaultHistory', path: 'CLOSED_VAULT_HISTORY_FILE', pin: 'CLOSED_VAULT_HISTORY_SHA256' },
  { name: 'earlierAccounts', path: 'STATS_EARLIER_ACCOUNT_FILE', pin: 'STATS_EARLIER_ACCOUNT_SHA256' },
  { name: 'incomingBridge', path: 'STATS_INCOMING_BRIDGE_FILE', pin: 'STATS_INCOMING_BRIDGE_SHA256' },
  { name: 'activityCoverage', path: 'STATS_ACTIVITY_COVERAGE_FILE', pin: 'STATS_ACTIVITY_COVERAGE_SHA256' },
  { name: 'archivedCounters', path: 'STATS_ARCHIVED_COUNTER_FILE', pin: 'STATS_ARCHIVED_COUNTER_SHA256' },
  { name: 'ethereumBridgeHistory', path: 'ETH_BRIDGE_HISTORY_REPAIR_FILE', pin: 'ETH_BRIDGE_HISTORY_REPAIR_SHA256' },
  // Comparator input: a route asset need not itself be an hourly target that attests its precision.
  { name: 'hourlyMetadata', path: 'OFFLINE_COMPARE_HOURLY_METADATA_FILE', pin: 'OFFLINE_COMPARE_HOURLY_METADATA_SHA256' },
]);
export const EVIDENCE_ENV = new Set(EVIDENCE_SPECS.flatMap((spec) => [spec.path, spec.pin]));

const failure = (code, message) => Object.assign(new Error(message), { code });
const message = (error) => (error instanceof Error ? error.message : String(error));

function loadHourlyMetadata(release, admission, path, pin) {
  if (!isAbsolute(path)) throw new Error('expected an absolute path');
  const bytes = readFileStable(path, 16 << 20);
  if (sha256(bytes) !== pin) throw new Error('boundary metadata SHA-256 differs from its pin');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const value = JSON.parse(text);
  const fields = (object, keys) => object && typeof object === 'object' && Object.keys(object).sort().join(',') === keys;
  // Ignore formatting between tokens, but refuse duplicate JSON object fields hidden by the parser.
  const compact = text.replace(/"(?:[^"\\]|\\.)*"|[ \t\r\n]+/g, (token) => token.startsWith('"') ? token : '');
  if (JSON.stringify(value) !== compact || !fields(value, 'admissionDigest,blocks,genesisHash,schema') ||
      value.schema !== 'offline-compare-hourly-metadata-v1' || value.genesisHash !== release.HOURLY_HISTORY_GENESIS ||
      value.admissionDigest !== release.statsEvidenceDigest(admission) || !Array.isArray(value.blocks)) throw new Error('invalid pinned boundary metadata');
  const blocks = new Map();
  for (const block of value.blocks) {
    if (!fields(block, 'assets,hash,height') || !Number.isSafeInteger(block.height) || block.height < 1 || blocks.has(block.height) ||
        typeof block.hash !== 'string' || !/^0x(?!0{64}$)[0-9a-f]{64}$/.test(block.hash) || !Array.isArray(block.assets)) throw new Error('invalid or duplicate pinned boundary block');
    const decimals = new Map();
    for (const item of block.assets) {
      if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== 'string' || !/^0x[0-9a-f]{64}$/.test(item[0]) ||
          decimals.has(item[0]) || !Number.isSafeInteger(item[1]) || item[1] < 0 || item[1] > 255) throw new Error('invalid or duplicate pinned asset precision');
      decimals.set(item[0], item[1]);
    }
    blocks.set(block.height, { hash: block.hash, decimals });
  }
  return blocks;
}

function loadOne(release, admission, spec, env) {
  const subset = { [spec.path]: env[spec.path], [spec.pin]: env[spec.pin] };
  switch (spec.name) {
    case 'accountCreation': return release.loadAccountCreationPrefix(admission, subset);
    case 'tonswapCampaign': return release.loadHistoricalTonswapCampaign(admission, subset);
    case 'publicBurnPrefix': return release.loadPublicBurnPrefix(env[spec.path], env[spec.pin], admission);
    // The history is the archive that ends at the parent of the writer's seed: the loader reads both.
    case 'publicBurnHistory': return release.loadPublicBurnHistory(admission, { ...subset, PUBLIC_BURN_PREFIX_PATH: env.PUBLIC_BURN_PREFIX_PATH,
      PUBLIC_BURN_PREFIX_SHA256: env.PUBLIC_BURN_PREFIX_SHA256 });
    case 'closedVaultHistory': return release.loadClosedVaultHistory(admission, subset);
    case 'earlierAccounts': return release.loadEarlierAccountCoverage(admission, subset);
    case 'incomingBridge': return release.loadIncomingBridgeCoverage(admission, subset);
    case 'activityCoverage': return release.loadActivityCoverage(admission, subset);
    case 'archivedCounters': return release.loadArchivedNetworkCounters(admission, subset);
    case 'ethereumBridgeHistory': return release.loadEthereumBridgeHistory(subset);
    case 'hourlyMetadata': return loadHourlyMetadata(release, admission, env[spec.path], env[spec.pin]);
    default: throw new Error(`unknown evidence ${spec.name}`);
  }
}

function summary(name, value) {
  switch (name) {
    case 'accountCreation': return { startBlock: value.startBlock, startParentHash: value.startParentHash, startParentTimestamp: value.startParentTimestamp,
      throughBlock: value.throughBlock, throughHash: value.throughHash, throughTimestamp: value.throughTimestamp, countRows: value.counts.length };
    case 'tonswapCampaign': case 'publicBurnPrefix': return { activity: value.activity, startParentHash: value.startParentHash, throughHash: value.throughHash };
    case 'publicBurnHistory': return { earlier: value.earlier.activity, writerSeed: value.writerSeed.activity };
    case 'closedVaultHistory': return { throughBlock: value.throughBlock, throughHash: value.throughHash, lastIssued: value.lastIssued,
      rows: value.rows.length, openIds: value.openIds.length };
    case 'earlierAccounts': return { firstBlock: value.first, throughBlock: value.through.height, throughHash: value.throughHash };
    case 'incomingBridge': return { liveAfter: value.liveAfter, segments: value.segments.length };
    case 'activityCoverage': return { throughBlock: value.throughBlock, throughHash: value.throughHash, ranges: value.ranges.length };
    case 'archivedCounters': return { days: value.days.length };
    case 'ethereumBridgeHistory': return { records: value.size };
    case 'hourlyMetadata': return { blocks: value.size };
    default: return null;
  }
}

/**
 * Load every configured evidence file. A file and its pin go together; a file the loader refuses (modified bytes, a
 * symlink, another admission, a non-root owner where the release requires one) stops the comparison.
 */
export function loadEvidence(release, admission, env = {}) {
  const loaded = {}, record = [];
  for (const spec of EVIDENCE_SPECS) {
    const path = env[spec.path], pin = env[spec.pin];
    const entry = { name: spec.name, env: [spec.path, spec.pin] };
    if (path === undefined && pin === undefined) { record.push({ ...entry, configured: false }); continue; }
    if (path === undefined || pin === undefined) throw failure('evidence', `${spec.name}: ${spec.path} and ${spec.pin} go together`);
    let value;
    try { value = loadOne(release, admission, spec, env); } catch (error) { throw failure('evidence', `${spec.name} (${path}): ${message(error)}`); }
    if (!value) throw failure('evidence', `${spec.name} (${path}) did not load`);
    let digest = null;
    try { digest = fileSha256(path); } catch (error) { throw failure('evidence', `${spec.name} (${path}): ${message(error)}`); }
    if (digest !== pin) throw failure('evidence', `${spec.name} (${path}) has SHA-256 ${digest}, not its pin ${pin}`);
    loaded[spec.name] = value;
    record.push({ ...entry, configured: true, path, sha256: pin, summary: summary(spec.name, value) });
  }
  return { loaded, record };
}

/** Which evidence the databases' own state requires (it was written from that evidence). */
export function requiredEvidence(cursors, markers) {
  const required = new Set();
  for (const cursor of cursors) {
    const data = cursor?.data ?? {};
    if (data.accountCreationCoverage !== undefined) required.add('accountCreation');
    if (data.tonswapCampaignSha256 !== undefined) required.add('tonswapCampaign');
    if (data.publicBurnPrefixSha256 !== undefined) required.add('publicBurnPrefix');
  }
  for (const marker of markers) if (typeof marker?.data?.closedVaultHistorySha256 === 'string') required.add('closedVaultHistory');
  return required;
}

/**
 * What the production reader requires of one database's cursor and core marker for each loaded evidence file:
 * account-creation coverage (coveredCursor, account-creation-coverage.ts:100), the historical TONSWAP campaign
 * (readHistoricalTonswapActivity, public-burn-activity.ts:106), the public Burn seed and history
 * (observePublicBurnActivity :171, readPublishedBurnActivity :153) and the closed-vault archive (resolvers.ts:2276).
 */
export function bindingProblems({ release, evidence, admission, cursorDocument, marker, P, hash, timestamp, canonicalHashAt }) {
  const problems = [];
  const cursor = cursorDocument?.data ?? {};
  const creation = evidence.accountCreation;
  if (creation) {
    const coverage = cursor.accountCreationCoverage;
    const covered = coverage !== null && typeof coverage === 'object' && !Array.isArray(coverage) && coverage.version === 1 &&
      coverage.admissionDigest === release.statsEvidenceDigest(creation.admission) && coverage.prefixSha256 === creation.sha256 &&
      coverage.startBlock === creation.startBlock && coverage.startParentHash === creation.startParentHash &&
      coverage.startParentTimestamp === creation.startParentTimestamp && coverage.throughBlock === cursor.block &&
      coverage.throughHash === cursor.hash && coverage.throughTimestamp === cursor.blockTimestamp;
    if (!covered) problems.push('the account-creation coverage is not the pinned prefix carried through the cursor (coveredCursor)');
    if (P < creation.throughBlock || (P === creation.throughBlock && hash !== creation.throughHash) ||
        !(Number(cursor.blockTimestamp) >= creation.throughTimestamp)) problems.push('the cursor precedes the end of the pinned account-creation prefix');
  }
  if (evidence.tonswapCampaign && !release.readHistoricalTonswapActivity(evidence.tonswapCampaign, cursorDocument, admission)) {
    problems.push('the historical TONSWAP campaign is not the pinned archive the cursor confirmed');
  }
  // The seed binds a cursor that carries a seed pin. After an ambiguous event interrupted the interval, the writer starts
  // an unseeded one at a later clean block (observePublicBurnActivity :171), whose cursor carries no pin.
  const seed = cursor.publicBurnPrefixSha256 === undefined ? null : evidence.publicBurnPrefix;
  const activity = release.readPublicBurnActivity(cursorDocument);
  if (cursor.publicBurnPrefixSha256 !== undefined && !evidence.publicBurnPrefix) {
    problems.push('the cursor carries a public Burn seed pin the comparison was not given');
  } else if (seed && (cursor.publicBurnPrefixSha256 !== seed.sha256 || cursor.admissionDigest !== seed.admissionDigest || !activity ||
      activity.startBlock !== seed.activity.startBlock || activity.throughBlock < seed.activity.throughBlock)) {
    problems.push('the public Burn interval does not descend from the pinned writer seed');
  } else if (seed) {
    // The writer carries the seed forward and only adds receipts (observePublicBurnActivity :171): no total may fall below it.
    const atoms = (text) => decimalStringToScaled(text);
    const below = activity.burnCount < seed.activity.burnCount || activity.tonswapCount < seed.activity.tonswapCount ||
      activity.burnCount - activity.tonswapCount < seed.activity.burnCount - seed.activity.tonswapCount ||
      atoms(activity.burnedXor) < atoms(seed.activity.burnedXor) || atoms(activity.tonswapXor) < atoms(seed.activity.tonswapXor) ||
      atoms(activity.burnedXor) - atoms(activity.tonswapXor) < atoms(seed.activity.burnedXor) - atoms(seed.activity.tonswapXor);
    if (below) problems.push('the public Burn totals fall below the pinned writer seed they carry forward');
    // Every amount added comes with a receipt that also adds to its count: an unchanged count keeps its amount.
    const other = (value) => [value.burnCount - value.tonswapCount, atoms(value.burnedXor) - atoms(value.tonswapXor)];
    if ((activity.tonswapCount === seed.activity.tonswapCount && atoms(activity.tonswapXor) !== atoms(seed.activity.tonswapXor)) ||
        (other(activity)[0] === other(seed.activity)[0] && other(activity)[1] !== other(seed.activity)[1])) {
      problems.push('a public Burn amount grew without a receipt that adds to its count');
    }
    // One receipt burns at most a u128 balance: the amounts each count added cannot exceed that many maximal receipts.
    const MAX_RECEIPT = (1n << 128n) - 1n;
    const added = (now, then) => [BigInt(now[0] - then[0]), now[1] - then[1]];
    for (const [count, amount] of [added([activity.tonswapCount, atoms(activity.tonswapXor)], [seed.activity.tonswapCount, atoms(seed.activity.tonswapXor)]),
      added(other(activity), other(seed.activity))]) {
      if (count >= 0n && amount > count * MAX_RECEIPT) problems.push('a public Burn amount grew by more than its added receipts can burn');
    }
    // The seed hands over at its end block, which is on the canonical chain the BLOCK rows record.
    // The writer adopts the seed from the cursor at its end (a later cursor carries it): that block's hash and time.
    const handover = canonicalHashAt(seed.activity.throughBlock);
    if (!(P > seed.activity.throughBlock)) problems.push('a cursor carries the pinned public Burn seed at or before its end');
    if (handover?.hash === undefined || handover?.timestamp === undefined) {
      problems.push('the canonical hash and time of the pinned public Burn seed\'s end block cannot be established');
    }
    if ((handover?.hash !== undefined && handover.hash !== seed.throughHash) ||
        (handover?.timestamp !== undefined && handover.timestamp !== seed.activity.throughTimestamp)) {
      problems.push('the pinned public Burn seed does not end on the canonical chain');
    }
  }
  // An unseeded interval starts from zero: each component's amount is at most its count of maximal (u128) receipts.
  if (activity && cursor.publicBurnPrefixSha256 === undefined) {
    // The admitted cursor holds no interval at the recovery checkpoint: an unseeded one starts after it.
    if (admission?.prefix && !(activity.startBlock > admission.prefix.block)) problems.push('an unseeded public Burn interval starts at or before the admitted checkpoint');
    const atoms = (text) => decimalStringToScaled(text);
    const MAX_RECEIPT = (1n << 128n) - 1n;
    if (atoms(activity.tonswapXor) > BigInt(activity.tonswapCount) * MAX_RECEIPT ||
        atoms(activity.burnedXor) - atoms(activity.tonswapXor) > BigInt(activity.burnCount - activity.tonswapCount) * MAX_RECEIPT) {
      problems.push('a public Burn amount exceeds what its receipts can burn');
    }
  }
  if (evidence.publicBurnHistory && cursorDocument && !release.readPublishedBurnActivity(cursorDocument, evidence.publicBurnHistory)) {
    problems.push('the public Burn interval cannot be extended by the pinned Burn history');
  }
  // The writer publishes the archive's digest only when it is current at P, and null otherwise (its inventory changed or
  // the lookup failed; chain.ts:12958): a digest must be this archive's, ending at or before P on the canonical chain.
  const closed = evidence.closedVaultHistory;
  const claimed = marker?.data?.closedVaultHistorySha256;
  if (closed && typeof claimed === 'string') {
    const data = marker.data;
    const endpoint = canonicalHashAt(closed.throughBlock);
    if (claimed !== closed.sha256 || data.admissionDigest !== closed.admissionDigest || closed.throughBlock > P ||
        closed.throughTimestamp > timestamp || (closed.throughBlock === P && (closed.throughHash !== hash || closed.throughTimestamp !== timestamp)) ||
        endpoint?.hash !== closed.throughHash || (endpoint.timestamp !== undefined && endpoint.timestamp !== closed.throughTimestamp)) {
      problems.push('the published core does not bind the pinned closed-vault history');
    }
  }
  return problems;
}
