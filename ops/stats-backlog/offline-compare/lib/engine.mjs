// Offline whole-database comparison of a private writer that drained a backlog session against the live writer.
import { calendarProofs, changingSeals } from './calendar-proofs.mjs';
import { sortCooperatively } from './cooperative-sort.mjs';
import { statSync, realpathSync } from 'node:fs';
import { setImmediate as nextTurn } from 'node:timers/promises';

import { addCoreVolume, AssetEconomics, coreVolumeFields } from './asset-economics.mjs';
import { canonical, diffPaths, pathPattern, preview, valueAt } from './canonical.mjs';
import {
  blockRowProblem, classifyBookkeeping, classifyChart, classifyDerived, classifyNetwork, classifyReconciliationMarker, countKeyParts,
  sharedBlockProblem, sharedChartProblem, verifyAbsentNetworkRow, verifyIdenticalNetworkRow, verifySharedDerived,
  decimalStringToScaled, FAMILY_DESCRIPTIONS, hasCloseEvidence, hourlyCloseProjection, parseChartId, parseNetworkAggregateId,
  NESTED_FLOWS, SampleModel, scaledToString, SNAPSHOT_INTERVAL_BLOCKS, SNAPSHOT_WINDOW_SECONDS, truncate8, WRITE_COLLECTIONS, WRITE_STREAMS,
} from './allowlist.mjs';
import { boundaryRouteProblem, completeAssetSampleInventory, corePublication, hourlyBoundaryEvidence, hourlyCloseReplayProblem, hourlyTargetSchedule, poolTokenPrice, selectedTargetProblem } from './allowlist.mjs';
import { bindingProblems, EVIDENCE_ENV, loadEvidence, requiredEvidence } from './evidence.mjs';
import { KasumiReader, readManifest } from './kasumi.mjs';
import { accountTransactionsFor } from './history-projections.mjs';
import { BlockFlowRanges, indexedHorizon } from './rolling-horizon.mjs';
import { marketSnapshotTracker } from './market-snapshots.mjs';

export { EVIDENCE_ENV };

export const RECEIPT_SCHEMA = 'polkaswap-stats-backlog-offline-compare-v1';
const DETAIL_LIMIT = 200;
const DIFF_PATH_LIMIT = 24;
const BUCKET_LIMIT = 2_000;
/** Retained per-difference state (deferred documents, expected index keys, count deltas, measurement) is bounded in bytes. */
const DEFAULT_RETAINED_BYTES = 1_536 * 1024 * 1024;
/**
 * Sample heap and external buffers independently of the logical budget. The unit enforces its own 7 GiB MemoryMax.
 */
const DEFAULT_HEAP_CAP_BYTES = 3 * 1024 * 1024 * 1024;
const MEMORY_CHECK_KEYS = 65_536;
/**
 * The binding returns pages and values above 4 KiB as external buffers that Node frees only after the event loop turns:
 * the scan yields to it every few pages (and long point-read loops every few thousand reads) so they are released.
 */
const YIELD_PAGES = 16;
const YIELD_BYTES = 64 * 1024 * 1024;

// Compact payload field order of the fixed constructors used by the difference allowlist.
// id, timestamp and blockHeight are restored from the envelope, so their decoded positions supply no evidence.
const chartFields = {
  assetSnapshots: ['assetId', 'denominator', 'type', 'supply', 'mint', 'burn', 'priceUSD', 'volume'],
  poolSnapshots: ['poolId', 'type', 'priceUSD', 'baseAssetReserves', 'targetAssetReserves', 'chameleonAssetReserves',
    'baseAssetVolume', 'targetAssetVolume', 'chameleonAssetVolume', 'poolTokenSupply', 'poolTokenPriceUSD', 'liquidityUSD', 'volumeUSD'],
  orderBookSnapshots: ['orderBookId', 'type', 'price', 'baseAssetVolume', 'quoteAssetVolume', 'volumeUSD', 'liquidityUSD'],
};
const coreFields = {
  assets: ['priceUSD', 'priceUSDExact', 'supply', 'liquidity', 'liquidityBooks', 'priceChangeDay', 'priceChangeWeek', 'volumeDayUSD', 'volumeWeekUSD', 'velocity'],
  orderBooks: ['dexId', 'baseAssetId', 'quoteAssetId', 'baseAssetReserves', 'quoteAssetReserves', 'status', 'price', 'priceExact', 'priceChangeDay', 'volumeDayUSD', 'lastDeals', 'updatedAtBlock'],
};
const networkFields = ['type', 'accounts', 'transactions', 'fees', 'calendarFlows', 'liquidityUSD', 'poolLiquidityUSD', 'orderBookLiquidityUSD',
  'volumeUSD', 'swaps', 'activePools', 'activeOrderBooks', 'listedAssets', 'bridgeIncomingTransactions', 'bridgeOutgoingTransactions', 'accountCountAvailable'];
const closeFields = ['kind', 'availability', 'marketStatus', 'genesisHash', 'completedAt', 'blockHeight', 'blockHash', 'timestamp', 'nextBlockHeight',
  'nextBlockHash', 'nextTimestamp', 'requestedSymbol', 'symbol', 'decimals', 'xorPool', 'poolObservationCount', 'poolObservationsTruncated', 'pools'];
const orderedFields = (data, fields) => {
  let last = -1;
  for (const key of Object.keys(data ?? {})) {
    const pos = fields.indexOf(key);
    if (pos < 0) continue;
    if (pos <= last) return false;
    last = pos;
  }
  return true;
};
function fixedLayoutMatches(release, collection, id, data) {
  if (chartFields[collection]) {
    if (data.closeEvidence) {
      // The boundary spreads previous.data and its price, but constructs this subdocument anew.
      const pools = data.closeEvidence.pools ?? [];
      return orderedFields(data.closeEvidence, closeFields) && Array.isArray(pools) && pools.every(pool =>
        orderedFields(pool, ['baseAssetId', 'targetAssetId', 'baseAssetReserves', 'targetAssetReserves']));
    }
    return orderedFields(data, chartFields[collection]) && orderedFields(data.priceUSD ?? data.price, ['open', 'high', 'low', 'close']) &&
      orderedFields(data.volume, ['amount', 'amountUSD']);
  }
  if (coreFields[collection]) return orderedFields(data, coreFields[collection]);
  if (collection === 'networkSnapshots' && !id.startsWith('block-')) {
    if (orderedFields(data, networkFields)) return true;
    // A later seal can append its calendar to a prior streamed sample or flush.
    return data.calendarFlows?.complete === true && orderedFields(data, [...networkFields.filter(k => k !== 'calendarFlows'), 'calendarFlows']);
  }
  if (collection === 'updatesStreams') {
    if (id === 'chainState') return orderedFields(data, ['block', 'data']);
    if (id === release.WORKER_STATUS_DOCUMENT_ID) return orderedFields(data, ['schemaVersion', 'heartbeatTimestamp', 'status']);
    if (id === release.STATS_RECONCILIATION_ID) return orderedFields(data, ['schema', 'admissionDigest', 'policyHash', 'block', 'hash',
      'generation', 'ready', 'rows', 'nominatorCount', 'closedVaultHistorySha256', 'normalizedRowsSha256', 'collections', 'streams']);
  }
  return true;
}

/** A failed native read (lib/kasumi.mjs) stops the comparison; it is never turned into a verdict about a row or a state. */
const isReadFailure = (error) => error?.code === 'read' || error?.code === 'key-order';
const CORE_MARKER_SCHEMA = 'sora-nexus-stats-core-reconciliation-v1';

/** Per-block history: written only in block transactions, so a session must reproduce it exactly. */
export const HISTORY_GROUPS = Object.freeze([
  'historyElements', 'historyCalls', 'accountTransactions', 'accountTrades', 'vaultEvents', 'xorBurns', 'orderBookOrders',
  'accountMeta', 'accountPointSystems', 'referrerRewards', 'accounts', 'networkBlockRows', 'historyWireAliases', 'statsCursor',
  'tonswapCoverage', 'chainState', 'hourlyHistoryTargets',
]);
const WINDOW_HISTORY_COLLECTIONS = new Set(['historyElements', 'historyCalls', 'accountTransactions', 'accountTrades', 'vaultEvents',
  'orderBookOrders', 'xorBurns']);
const CORE_COLLECTIONS = new Set(['assets', 'poolXYKs', 'orderBooks']);
const CORE_STREAMS = new Set(['price', 'apy', 'assetRegistration']);
const SAMPLE_RULES = new Set(['chartSample', 'networkAggregate', 'dailyOpen']);
const CHART_COLLECTIONS = new Set(['assetSnapshots', 'poolSnapshots', 'orderBookSnapshots']);
const CHART_PREFIXES = Object.freeze({ assetSnapshots: 'asset', poolSnapshots: 'pool', orderBookSnapshots: 'orderBook' });
const CHART_ENTITY_FIELDS = Object.freeze({ assetSnapshots: 'assetId', poolSnapshots: 'poolId', orderBookSnapshots: 'orderBookId' });
/** Projections one complete refresh writes beside its chart samples (createAssetDocuments ... createPolkamarktPositionDocuments). */
const REFRESH_COLLECTIONS = new Set(['assets', 'poolXYKs', 'orderBooks', 'markets', 'marketSnapshots', 'accountPositions']);
export const SCOPE = 'Every key of both databases is compared as stored at the private checkpoint P and at the reference\'s last ' +
  'sequence at P. Immutable per-block rows (history, BLOCK rows, aliases, hourly closes) are therefore compared for every block; ' +
  'documents that later blocks overwrite (accounts, the Stats cursor, chainState, core rows and streams, chart buckets) are ' +
  'compared only in the versions retained at P. A separate read-only integrity audit of a live database copy must be run and reviewed before activation.';

export class ComparisonError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

const newCounter = () => ({ private: 0, reference: 0, identicalBytes: 0, encodingOnly: 0, allowlisted: 0, unexplained: 0,
  onlyPrivate: 0, onlyReference: 0 });
const bump = (table, name) => (table[name] ??= newCounter());
const hex = (buffer) => buffer.toString('hex');
const isCount = (value) => Number.isSafeInteger(value) && value > 0;

/** Split an ordered-binary key of plain ASCII strings without decoding; null when ordered-binary must decode it. */
export function fastKeyParts(key) {
  const parts = [];
  let start = 0;
  for (let index = 0; index < key.length; index += 1) {
    const byte = key[index];
    if (byte === 0) {
      parts.push(key.latin1Slice(start, index));
      start = index + 1;
    } else if (byte < 28 || byte >= 0x80) return null;
  }
  parts.push(key.latin1Slice(start, key.length));
  return parts;
}

/** The block height of a stored envelope ([version, blockHeight, ...]) without decoding it; undefined if not plain. */
function peekInteger(value, offset) {
  const marker = value[offset];
  if (marker === undefined) return undefined;
  if (marker <= 0x7f) return [marker, offset + 1];
  if (marker === 0xc0) return [null, offset + 1];
  if (marker === 0xcc && value.length >= offset + 2) return [value[offset + 1], offset + 2];
  if (marker === 0xcd && value.length >= offset + 3) return [value.readUInt16BE(offset + 1), offset + 3];
  if (marker === 0xce && value.length >= offset + 5) return [value.readUInt32BE(offset + 1), offset + 5];
  return undefined;
}
/** The block height and timestamp of a stored envelope without decoding it; undefined if it is not plain MessagePack. */
export function peekEnvelope(value) {
  if (value.length < 3 || (value[0] !== 0x95 && value[0] !== 0x97) || (value[1] !== 0x02 && value[1] !== 0x03)) return undefined;
  const height = peekInteger(value, 2);
  const timestamp = height && peekInteger(value, height[1]);
  return height && timestamp ? { height: height[0], timestamp: timestamp[0] } : height ? { height: height[0], timestamp: undefined } : undefined;
}
export const peekEnvelopeHeight = (value) => peekEnvelope(value)?.height;

const CHART_TYPES = new Set(['DEFAULT', 'HOUR', 'DAY', 'MONTH', 'BLOCK']);
/** The TYPE of a `<prefix>-<id>-<TYPE>-<bucket>` id without a regular expression (grouping only). */
function chartTypeOf(id) {
  const end = id.lastIndexOf('-');
  const start = end > 0 ? id.lastIndexOf('-', end - 1) : -1;
  const type = start >= 0 ? id.slice(start + 1, end) : '';
  return CHART_TYPES.has(type) ? type : null;
}

class Side {
  constructor(name, reader, release, formatVersion) {
    Object.assign(this, { name, reader, release, formatVersion });
    this.adapter = { get: async (collection, id) => this.document(collection, id) };
  }
  decode(collection, id, value) {
    const document = this.release.decodeRocksDocument(collection, id, this.release.unpack(value), this.formatVersion);
    if (!document) throw new Error(`The stored value of ${collection}/${id} decodes to no document`);
    return document;
  }
  position(collection, id, value) {
    const fast = peekEnvelope(value);
    if (Number.isSafeInteger(fast?.height) && Number.isSafeInteger(fast.timestamp)) return fast;
    // A missing header position may be present in the data (validation.ts:481). Invalid stored bytes are
    // reported with their document by the scan. There is no native read in this fallback.
    try {
      const row = this.decode(collection, id, value);
      return { height: row?.blockHeight, timestamp: row?.timestamp };
    } catch { return {}; }
  }
  key(parts) { return Buffer.from(this.release.toBufferKey(parts)); }
  decodeAvailable(collection, id, value, onInvalid) {
    try { return this.decode(collection, id, value); } catch (error) {
      onInvalid?.(error);
      return null;
    }
  }
  document(collection, id, accountValue, onInvalid) {
    const value = this.reader.get(this.key(['d', collection, id]));
    accountValue?.(value?.length ?? 0);
    if (value === null) return null;
    // The scan reports malformed chart and core primaries. An order may predate the scanned suffix;
    // its consumer reports an unreadable indexed input. A native get failure above always propagates.
    if (CHART_COLLECTIONS.has(collection) || CORE_COLLECTIONS.has(collection) || collection === 'orderBookOrders' ||
        (collection === 'updatesStreams' && (CORE_STREAMS.has(id) || id === this.release.STATS_RECONCILIATION_ID))) return this.decodeAvailable(collection, id, value, onInvalid);
    return this.decode(collection, id, value);
  }
}

function readFormatVersion(reader, release) {
  const value = reader.get(Buffer.from(release.toBufferKey(['m', 'metadata', release.ROCKSDB_FORMAT_METADATA_KEY])));
  const version = value === null ? undefined : release.unpack(value);
  if (version !== 2 && version !== 3) throw new ComparisonError('format', `${reader.label}: unsupported repository format ${String(version)}`);
  return version;
}

function chainStateOf(side) {
  const row = side.document('updatesStreams', 'chainState');
  const state = row && typeof row.data?.data === 'string' ? side.release.parseStoredSoraChainState(JSON.parse(row.data.data)) : null;
  if (!row || !state || row.blockHeight !== state.lastIndexedBlock || row.data.block !== state.lastIndexedBlock) {
    throw new ComparisonError('chain-state', `${side.name}: missing or incoherent chainState`);
  }
  return { height: state.lastIndexedBlock, hash: state.blockHash, timestamp: state.blockTimestamp, genesisHash: state.genesisHash };
}

/** Open the reference at the last sequence whose chainState height is P. */
export async function alignReference(addon, directory, release, target, log = () => undefined, turn = nextTurn) {
  const probes = [], heights = new Map();
  // Each snapshot open is a synchronous binding call. Give the runtime a turn to release the last
  // handle's buffers before opening another, and reuse probes of the same immutable sequence.
  // Probes decode only chainState; format 3 admits both stored envelope versions. A state before the first block
  // commit (no chainState) sorts below every height.
  const heightAt = async (sequence) => {
    if (heights.has(sequence)) return heights.get(sequence);
    await turn();
    const reader = KasumiReader.open(addon, directory, 'reference', { allowIncompleteTail: true, throughSequence: sequence });
    try {
      const side = new Side('reference', reader, release, 3);
      const height = side.document('updatesStreams', 'chainState') ? chainStateOf(side).height : -1;
      heights.set(sequence, height);
      probes.push({ sequence: sequence.toString(), height });
      return height;
    } finally { reader.close(); }
  };
  await turn();
  const bare = KasumiReader.open(addon, directory, 'reference', { allowIncompleteTail: true });
  let bounds;
  try { bounds = bare.sequenceBounds(); } finally { bare.close(); }
  let strictOpen;
  await turn();
  try {
    KasumiReader.open(addon, directory, 'reference', {}).close();
    strictOpen = { completeWal: true };
  } catch (error) {
    strictOpen = { completeWal: false, error: error instanceof Error ? error.message : String(error) };
  }
  const lowHeight = await heightAt(bounds.checkpoint);
  const highHeight = await heightAt(bounds.last);
  log(`reference sequences ${bounds.checkpoint}..${bounds.last} hold heights ${lowHeight}..${highHeight}; aligning to ${target}`);
  const result = { bounds: { checkpoint: bounds.checkpoint.toString(), last: bounds.last.toString() }, heights: { checkpoint: lowHeight, last: highHeight },
    strictOpen, probes };
  if (lowHeight > target) {
    throw new ComparisonError('reference-not-covering', `The reference's checkpoint already holds height ${lowHeight} > P = ${target}: ` +
      'its WAL no longer holds P, and no later copy of the live database can. Stop the private writer at a new idle ' +
      'checkpoint (the restart is another startup window) and copy the live database at once.', result);
  }
  if (highHeight < target) {
    throw new ComparisonError('reference-behind', `The reference reaches only height ${highHeight} < P = ${target}. ` +
      'Take a new reference copy after the live writer has indexed and published P.', result);
  }
  // Largest sequence with height <= P; chainState advances by exactly one height per block commit.
  let low = bounds.checkpoint, high = bounds.last;
  if (highHeight <= target) low = high;
  while (low < high) {
    const middle = low + (high - low + 1n) / 2n;
    if (await heightAt(middle) <= target) low = middle;
    else high = middle - 1n;
  }
  const height = await heightAt(low);
  if (height !== target) throw new ComparisonError('reference-not-covering', `No reference sequence holds height ${target} (nearest ${height})`, result);
  return { ...result, sequence: low };
}

/** chainIdentityDocument (chain.ts:3330): the stored identity and its envelope at the verification block. */
function identityEnvelopeValid(release, row) {
  try {
    const identity = release.parseStoredSoraChainIdentity(JSON.parse(String(row.data?.data)));
    return Boolean(identity && row.blockHeight === identity.verificationBlock && row.timestamp === identity.verificationBlockTimestamp &&
      row.data.block === identity.verificationBlock && row.data.id === 'chainIdentity');
  } catch { return false; }
}

function directoryIdentity(path) {
  const real = realpathSync(path);
  const stat = statSync(real);
  if (!stat.isDirectory()) throw new ComparisonError('database-identity', `${path} is not a directory`);
  return { real, device: stat.dev, inode: stat.ino };
}

export function comparisonMemory({ maxRetainedBytes = DEFAULT_RETAINED_BYTES, heapCapBytes = DEFAULT_HEAP_CAP_BYTES } = {}) {
  // The peaks every check saw (the receipt's timing.memory): what a production-size run needs under the unit's MemoryMax.
  const memoryPeaks = { checks: 0, heapUsedBytes: 0, externalBytes: 0, heapPlusExternalBytes: 0, rssBytes: 0, retainedBytes: 0, maxTurnGapMs: 0, turns: 0 };
  const memorySample = () => {
    const usage = process.memoryUsage();
    memoryPeaks.checks += 1;
    memoryPeaks.heapUsedBytes = Math.max(memoryPeaks.heapUsedBytes, usage.heapUsed);
    memoryPeaks.externalBytes = Math.max(memoryPeaks.externalBytes, usage.external);
    memoryPeaks.heapPlusExternalBytes = Math.max(memoryPeaks.heapPlusExternalBytes, usage.heapUsed + usage.external);
    memoryPeaks.rssBytes = Math.max(memoryPeaks.rssBytes, usage.rss);
    return usage;
  };
  const memoryCheck = (where) => {
    const usage = memorySample();
    if (usage.heapUsed + usage.external > heapCapBytes) {
      throw new ComparisonError('memory-limit', `The comparison's heap and buffers exceed ${heapCapBytes} bytes ${where}`);
    }
  };
  let lastTurn = performance.now(), work = 0;
  const recordGap = () => {
    const now = performance.now();
    memoryPeaks.maxTurnGapMs = Math.max(memoryPeaks.maxTurnGapMs, now - lastTurn);
    return now;
  };
  const turn = async () => {
    await nextTurn();
    lastTurn = recordGap();
    work = 0;
    memoryPeaks.turns++;
    memoryCheck('at an event-loop turn');
  };
  // A microtask alone does not let native buffer finalizers run. Share this budget across nested folds.
  const cooperate = () => {
    if (++work >= 2048 || performance.now() - lastTurn >= 12) return turn();
  };
  let retainedBytes = 0;
  const retain = (bytes) => {
    retainedBytes += bytes;
    if (retainedBytes > memoryPeaks.retainedBytes) memoryPeaks.retainedBytes = retainedBytes;
    if (retainedBytes > maxRetainedBytes) {
      throw new ComparisonError('too-many-differences', `The differences retained for classification exceed ${maxRetainedBytes} bytes`);
    }
  };
  const snapshot = () => {
    recordGap();
    return { ...memoryPeaks, currentRetainedBytes: retainedBytes, heapCapBytes, maxRetainedBytes };
  };
  return { retain, cooperate, turn, memorySample, memoryCheck, snapshot, get retainedBytes() { return retainedBytes; } };
}

export async function compareDatabases({ release, addon, privateDirectory, referenceDirectory, session, windows: extraWindows = [],
  evidence: evidenceEnv = {}, log = () => undefined, maxRetainedBytes = DEFAULT_RETAINED_BYTES, heapCapBytes = DEFAULT_HEAP_CAP_BYTES }) {
  const memory = comparisonMemory({ maxRetainedBytes, heapCapBytes });
  const { retain, cooperate, turn, memoryCheck } = memory;
  const started = Date.now();
  const readers = [];
  let keys = 0, scanStarted, scanMs;
  const timing = () => {
    const elapsed = scanMs ?? (scanStarted === undefined ? 0 : Date.now() - scanStarted);
    const pageBytesRead = Object.fromEntries(readers.map((reader) => [reader.label, reader.bytesRead]));
    return { elapsedMs: Date.now() - started, scanMs: elapsed, keysScanned: keys, pageBytesRead,
      pagesRead: Object.fromEntries(readers.map((reader) => [reader.label, reader.pagesRead])),
      keysPerSecond: elapsed ? Math.round(keys * 1000 / elapsed) : null,
      pageBytesPerSecond: elapsed ? Math.round(Object.values(pageBytesRead).reduce((sum, bytes) => sum + bytes, 0) * 1000 / elapsed) : null,
      memory: memory.snapshot() };
  };
  try {
    memoryCheck('at comparison start');
    const identities = { private: directoryIdentity(privateDirectory), reference: directoryIdentity(referenceDirectory) };
    if (identities.private.device === identities.reference.device && identities.private.inode === identities.reference.inode) {
      throw new ComparisonError('database-identity', '--private and --reference name the same directory');
    }
    const manifests = { private: readManifest(privateDirectory), reference: readManifest(referenceDirectory) };
    if (manifests.private.databaseId !== manifests.reference.databaseId) {
      throw new ComparisonError('database-identity', `The databases are not copies of one database (${manifests.private.databaseId} and ` +
        `${manifests.reference.databaseId})`);
    }
    const privateReader = KasumiReader.open(addon, privateDirectory, 'private', {});
    readers.push(privateReader);
    const privateSide = new Side('private', privateReader, release, readFormatVersion(privateReader, release));
    const privateState = chainStateOf(privateSide);
    log(`private: P = ${privateState.height} ${privateState.hash}`);
    const alignment = await alignReference(addon, referenceDirectory, release, privateState.height, log, turn);
    await turn();
    const referenceReader = KasumiReader.open(addon, referenceDirectory, 'reference', { allowIncompleteTail: true, throughSequence: alignment.sequence });
    readers.push(referenceReader);
    await turn();
    const referenceSide = new Side('reference', referenceReader, release, readFormatVersion(referenceReader, release));
    const referenceState = chainStateOf(referenceSide);
    if (referenceState.height !== privateState.height || referenceState.hash !== privateState.hash ||
        referenceState.timestamp !== privateState.timestamp || referenceState.genesisHash !== privateState.genesisHash) {
      throw new ComparisonError('checkpoint-mismatch', `The reference holds ${referenceState.height} ${referenceState.hash} at the aligned ` +
        `sequence, the private database ${privateState.height} ${privateState.hash}`);
    }
    const sides = [privateSide, referenceSide];
    const P = privateState.height;
    for (const side of sides) {
      // A copy (or a stop) taken after the block commit at P but before its publication can be retaken; say so.
      const marker = side.document('updatesStreams', release.STATS_RECONCILIATION_ID);
      if (marker?.data?.block === P && marker.data.ready === false) {
        throw new ComparisonError(`${side.name}-not-published`, `The ${side.name} database had committed P = ${P} but not yet published ` +
          `its core. ${side.name === 'reference' ? 'Copy the live database again once it has published P.' : 'Stop the private writer only when idle.'}`);
      }
    }
    const privateIdentity = privateSide.document('updatesStreams', 'chainIdentity');
    const referenceIdentity = referenceSide.document('updatesStreams', 'chainIdentity');
    if (!privateIdentity || !referenceIdentity || canonical(privateIdentity) !== canonical(referenceIdentity) ||
        !identityEnvelopeValid(release, privateIdentity)) {
      throw new ComparisonError('chain-identity', 'chainIdentity is missing, invalid or differs between the databases');
    }

    // Stats state: each database must be an admitted Stats copy whose core the production reader serves at P.
    const unexplainedList = [];
    const unexplained = { total: 0, byKind: {}, byCollection: {} };
    const addUnexplained = (entry) => {
      unexplained.total += 1;
      unexplained.byKind[entry.kind] = (unexplained.byKind[entry.kind] ?? 0) + 1;
      if (entry.collection) unexplained.byCollection[entry.collection] = (unexplained.byCollection[entry.collection] ?? 0) + 1;
      if (unexplainedList.length < DETAIL_LIMIT) unexplainedList.push(entry);
    };
    const statsState = {};
    const admissions = {};
    for (const side of sides) {
      const problems = [];
      const state = (statsState[side.name] = { problems });
      try {
        const admission = await release.statsRecoveryAdmission(side.adapter);
        if (!admission) throw new Error('no Stats admission');
        admissions[side.name] = admission;
        const recovery = await release.requireStatsRecoveryState(side.adapter, admission);
        if (recovery.lastIndexedBlock !== P) problems.push('the Stats state is not at P');
        const capabilities = await release.indexerCapabilities(side.adapter, true);
        state.capabilities = capabilities;
        if (capabilities.mode !== 'canonical-stats-history' || capabilities.coreViewsReady !== true || capabilities.indexedBlock !== P ||
            capabilities.indexedBlockHash !== privateState.hash) {
          problems.push(`the production reader does not serve the core at P (${JSON.stringify(capabilities)})`);
        }
        const digest = release.statsEvidenceDigest(admission);
        const cursor = side.document('updatesStreams', release.STATS_CURSOR_ID)?.data ?? {};
        const creation = cursor.accountCreationCoverage, burn = cursor.publicBurnActivity;
        if (!creation || creation.version !== 1 || creation.admissionDigest !== digest || creation.throughBlock !== P ||
            creation.throughHash !== privateState.hash || creation.throughTimestamp !== privateState.timestamp) {
          problems.push('the Stats cursor lacks account-creation coverage through P');
        }
        const burnRead = release.readPublicBurnActivity(side.document('updatesStreams', release.STATS_CURSOR_ID));
        if (!burn || !burnRead || burnRead.throughBlock !== P || burnRead.throughTimestamp !== privateState.timestamp) {
          problems.push('the Stats cursor lacks public Burn coverage through P');
        }
        if (typeof creation?.prefixSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(creation.prefixSha256)) problems.push('the account-creation coverage lacks its prefix digest');
        const status = release.parsePersistedWorkerStatus(side.document('updatesStreams', release.WORKER_STATUS_DOCUMENT_ID));
        if (!status) problems.push('the worker status is missing or does not parse');
        // The writer reports a block indexed only after committing it (chain.ts:6252): never beyond P.
        else if (Number.isSafeInteger(status.status?.latestIndexedBlock) && status.status.latestIndexedBlock > P) problems.push('the worker status reports a block indexed after P');
        // The writer records a block as indexed before it records the success time (updateIndexedStatus, chain.ts:2832).
        else if (status.status?.lastSuccessfulIndexTimestamp !== null && status.status?.lastSuccessfulIndexTimestamp !== undefined &&
            !Number.isSafeInteger(status.status?.latestIndexedBlock)) problems.push('the worker status reports a successful index without an indexed block');
        // The writer enters running together with a completed startup (setLifecycle('running', true), chain.ts:3118).
        else if (status.status?.lifecycle === 'running' && status.status?.startupComplete !== true) problems.push('the worker status reports running before its startup completed');
        // ...and starts with an incomplete one (setLifecycle('starting', false), chain.ts:3026).
        else if (status.status?.lifecycle === 'starting' && status.status?.startupComplete !== false) problems.push('the worker status reports a completed startup while starting');
        // The BLOCK row at P is the row of P: key, envelope, type and timestamp (requireMatchingBlockSnapshot, chain.ts:3481).
        const blockAtP = side.document('networkSnapshots', `block-${P}`);
        if (!blockAtP || blockAtP.blockHeight !== P || blockAtP.timestamp !== privateState.timestamp || blockAtP.data?.type !== 'BLOCK' ||
            blockAtP.data?.timestamp !== privateState.timestamp || blockAtP.data?.id !== `block-${P}`) problems.push('the BLOCK row at P is not the row of P');
        const chainState = side.document('updatesStreams', 'chainState');
        if (!Number.isSafeInteger(chainState?.timestamp) || chainState.timestamp <= 0) problems.push('the chainState commit time is not a positive integer');
        if (typeof cursor.tonswapCampaignSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(cursor.tonswapCampaignSha256)) {
          problems.push('the Stats cursor lacks the verified TONSWAP campaign digest');
        }
        state.coverage = { accountCreationThrough: creation?.throughBlock ?? null, publicBurnStart: burnRead?.startBlock ?? null,
          publicBurnThrough: burn?.throughBlock ?? null, publicBurnSeedSha256: cursor.publicBurnPrefixSha256 ?? null,
          tonswapCampaignSha256: cursor.tonswapCampaignSha256 ?? null };
      } catch (error) {
        if (isReadFailure(error) || error instanceof ComparisonError) throw error;
        problems.push(error instanceof Error ? error.message : String(error));
      }
    }
    if (admissions.private && admissions.reference && canonical(admissions.private) !== canonical(admissions.reference)) {
      statsState.private.problems.push('the admissions differ');
    }
    const admissionDigest = admissions.private ? release.statsEvidenceDigest(admissions.private) : null;

    // The admitted anchors (the recovery prefix, the policy checkpoint and the post-fork anchor) are canonical blocks.
    const anchors = [admissions.private?.prefix, admissions.private?.policy?.checkpoint, admissions.private?.policy?.postForkAnchor]
      .filter((anchor) => anchor && Number.isSafeInteger(anchor.block) && typeof anchor.hash === 'string');
    // Pinned evidence: required where a database's own state was written from it, refused unless its pin matches.
    const cursors = Object.fromEntries(sides.map((side) => [side.name, side.document('updatesStreams', release.STATS_CURSOR_ID)]));
    const publishedMarkers = Object.fromEntries(sides.map((side) => [side.name, side.document('updatesStreams', release.STATS_RECONCILIATION_ID)]));
    let evidence = { loaded: {}, record: [] };
    const markerAt = (side, height) => {
      const row = side.document('networkSnapshots', `block-${height}`);
      const marker = row?.data?.accountCreationEvents;
      const positioned = Boolean(row) && row.blockHeight === height && row.data?.id === `block-${height}` && row.data?.type === 'BLOCK' &&
        Number.isSafeInteger(row.timestamp) && row.timestamp > 0 && row.data?.timestamp === row.timestamp;
      const valid = positioned && marker !== null && typeof marker === 'object' && marker.version === 1 && marker.admissionDigest === admissionDigest &&
        Number.isSafeInteger(marker.count) && marker.count >= 0 && marker.count <= 2_147_483_647 &&
        release.isNonzeroCanonicalSubstrateHash(marker.blockHash) && release.isNonzeroCanonicalSubstrateHash(marker.parentHash);
      const present = Object.hasOwn(row?.data ?? {}, 'accountCreationEvents');
      return { row, raw: marker, marker: valid ? marker : null, malformed: present && !valid, timestamp: positioned ? row.timestamp : null };
    };
    // Older BLOCKs may genuinely have no marker. A present malformed marker is evidence of damage even if a
    // different observation supplies the right hash. Keep all hashes and the endpoint's timestamp independent.
    const reportedMalformed = new Set();
    const observationsAt = (side, height) => {
      const own = markerAt(side, height), child = markerAt(side, height + 1);
      for (const [at, observation] of [[height, own], [height + 1, child]]) {
        if (!observation.malformed || reportedMalformed.has(`${side.name}:${at}`)) continue;
        reportedMalformed.add(`${side.name}:${at}`);
        statsState[side.name].problems.push(`the retained BLOCK row at ${at} carries a malformed account-creation marker`);
      }
      const hashes = [own.raw?.blockHash, child.raw?.parentHash,
        ...anchors.filter((anchor) => anchor.block === height).map((anchor) => anchor.hash)];
      const creation = evidence.loaded.accountCreation;
      if (height === creation?.throughBlock) hashes.push(creation.throughHash);
      if (creation && height === creation.startBlock - 1) hashes.push(creation.startParentHash);
      return { hashes: hashes.filter((hash) => hash !== undefined), timestamp: own.timestamp, retained: Boolean(own.row) };
    };
    if (admissions.private) {
      try { evidence = loadEvidence(release, admissions.private, evidenceEnv); } catch (error) {
        throw new ComparisonError(error.code ?? 'evidence', error instanceof Error ? error.message : String(error));
      }
      // Release loaders return JSON trees and coverage maps. Most are needed only for these
      // admission checks. Count their actual container shapes before dropping the large projections.
      const evidenceSize = async (value) => {
        await cooperate();
        if (typeof value === 'string') return 24 + 2 * value.length;
        if (value === null || typeof value !== 'object') return 16;
        if (ArrayBuffer.isView(value)) return 64 + value.byteLength;
        let bytes = 64;
        if (value instanceof Map) {
          for (const [key, item] of value) bytes += 48 + await evidenceSize(key) + await evidenceSize(item);
        } else if (Array.isArray(value) || value instanceof Set) {
          for (const item of value) bytes += (Array.isArray(value) ? 8 : 48) + await evidenceSize(item);
        } else {
          for (const key in value) if (Object.hasOwn(value, key)) bytes += 24 + key.length * 2 + await evidenceSize(value[key]);
        }
        return bytes;
      };
      const evidenceCharges = {};
      for (const [name, value] of Object.entries(evidence.loaded)) {
        evidenceCharges[name] = await evidenceSize(value);
        retain(evidenceCharges[name]);
      }
      const missing = [...requiredEvidence(Object.values(cursors), Object.values(publishedMarkers))].filter((name) => !evidence.loaded[name]);
      if (missing.length) {
        throw new ComparisonError('evidence-missing', `The databases were written from pinned evidence the comparison was not given: ${missing.join(', ')} ` +
          '(pass the live writer\'s environment entries with --evidence-env)');
      }
      // A closed-vault digest is published only when the archive is current (matchesFinalizedVaultInventory,
      // closed-vault-history.ts:90): no retained vault creation beyond its last issued id, and no closure of a vault it
      // lists as open after its end.
      const archive = evidence.loaded.closedVaultHistory;
      if (archive && sides.some((side) => typeof publishedMarkers[side.name]?.data?.closedVaultHistorySha256 === 'string')) {
        const open = new Set();
        let openBytes = 0;
        for (const raw of archive.openIds) {
          await cooperate();
          const id = String(raw);
          if (!open.has(id)) {
            const bytes = 48 + id.length * 2;
            retain(bytes); openBytes += bytes; open.add(id);
          }
        }
        const prefix = ['d', 'vaultEvents'];
        let contradiction = null;
        for (const row of privateReader.scan({ start: privateSide.key(prefix), end: privateSide.key([...prefix, Buffer.from([0xff])]), endInclusive: true })) {
          const parts = release.fromBufferKey(row.key);
          const event = privateSide.decode('vaultEvents', String(parts[2]), row.value);
          const vault = String(event?.data?.vaultId ?? '');
          if (event?.blockHeight <= P && event?.data?.type === 'Created' && /^[0-9]+$/.test(vault) && BigInt(vault) > BigInt(archive.lastIssued)) contradiction = `vault ${vault} was created after the archive's last issued id`;
          if (event?.blockHeight > archive.throughBlock && event?.blockHeight <= P && event?.data?.type === 'Closed' && open.has(vault)) {
            contradiction = `vault ${vault}, open in the archive, closed after its end`;
          }
          if (contradiction) break;
          await cooperate();
        }
        open.clear(); retain(-openBytes);
        if (contradiction) {
          for (const side of sides) {
            if (typeof publishedMarkers[side.name]?.data?.closedVaultHistorySha256 === 'string') statsState[side.name].problems.push(`the published closed-vault digest is not current: ${contradiction}`);
          }
        }
      }
      for (const side of sides) {
        statsState[side.name].problems.push(...bindingProblems({ release, evidence: evidence.loaded, admission: admissions.private,
          cursorDocument: cursors[side.name], marker: publishedMarkers[side.name], P: privateState.height, hash: privateState.hash,
          timestamp: privateState.timestamp,
          canonicalHashAt: (height) => {
            const { hashes, timestamp, retained } = observationsAt(side, height);
            const hash = hashes[0];
            if (hashes.some((value) => value !== hash)) {
              statsState[side.name].problems.push(`the canonical hash observations at the evidence endpoint ${height} disagree`);
            }
            return { hash: typeof hash === 'string' && release.isNonzeroCanonicalSubstrateHash(hash) ? hash : undefined,
              timestamp: retained ? timestamp : undefined };
          } }));
      }
      for (const [name, bytes] of Object.entries(evidenceCharges)) {
        if (name === 'hourlyMetadata') continue;
        delete evidence.loaded[name];
        retain(-bytes);
      }
      // The rest of the check only needs the account-creation endpoints. They also go in the receipt.
      evidence.loaded.accountCreation = evidence.record.find((item) => item.name === 'accountCreation')?.summary;
      retain(await evidenceSize(evidence.record));

    }

    // Catch-up windows: the session exactly, and restart backfills by containing intervals.
    const blockCache = new Map();
    let blockCacheBytes = 0;
    const blockRow = (height) => {
      if (blockCache.has(height)) return blockCache.get(height);
      let value = null;
      try {
        const row = privateSide.document('networkSnapshots', `block-${height}`);
        value = row && row.blockHeight === height && row.data?.id === `block-${height}` && row.data.type === 'BLOCK' &&
          Number.isSafeInteger(row.timestamp) && row.timestamp > 0 && row.data.timestamp === row.timestamp ? {
          timestamp: row.timestamp,
          accounts: Number(row.data.accounts ?? 0),
          transactions: Number(row.data.transactions ?? 0), fees: BigInt(String(row.data.fees ?? '0')),
          volumeUSD: decimalStringToScaled(row.data.volumeUSD ?? '0'), swaps: Number(row.data.swaps ?? 0),
          bridgeIncomingTransactions: Number(row.data.bridgeIncomingTransactions ?? 0),
          bridgeOutgoingTransactions: Number(row.data.bridgeOutgoingTransactions ?? 0),
        } : null;
      } catch (error) {
        if (isReadFailure(error) || error instanceof ComparisonError) throw error;
        addUnexplained({ kind: 'rolling-block', side: 'private', collection: 'networkSnapshots', id: `block-${height}`,
          reason: `the retained BLOCK cannot supply rolling inputs: ${error.message}` });
      }
      if (blockCache.size >= 700_000) {
        blockCache.clear();
        retain(-blockCacheBytes);
        blockCacheBytes = 0;
      }
      // Map slot, numeric fields, object and two variable-size BigInt limbs. The cache also remembers misses.
      const bytes = value ? 200 + Math.ceil((value.fees.toString(16).length + value.volumeUSD.toString(16).length) / 2) : 64;
      retain(bytes);
      blockCacheBytes += bytes;
      blockCache.set(height, value);
      return value;
    };
    const blockTimestamp = (height) => blockRow(height)?.timestamp ?? Number.NaN;
    const windowFor = async (name, first, last, exact) => {
      if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || first > last) {
        throw new ComparisonError('window', `${name} window [${first}, ${last}] is invalid`);
      }
      if (last > P) throw new ComparisonError('window', `${name} window ends at ${last}, after P = ${P}`);
      for (let height = first - 1; height <= last; height += 1) {
        for (const side of sides) {
          let row;
          try { row = side.document('networkSnapshots', `block-${height}`); } catch (error) {
            if (isReadFailure(error) || error instanceof ComparisonError) throw error;
            throw new ComparisonError('window', `BLOCK row ${height} of the ${name} window cannot be decoded in the ${side.name} database: ${error.message}`);
          }
          if (!row || row.data?.type !== 'BLOCK' || row.timestamp !== blockTimestamp(height)) {
            throw new ComparisonError('window', `BLOCK row ${height} of the ${name} window is missing or differs in the ${side.name} database`);
          }
        }
        await cooperate();
      }
      // A restart that backfilled nothing samples its old tip, first - 1, so its chart samples can start there.
      return { name, exact, firstBlock: first, lastBlock: last, closingBlock: exact ? last : null,
        firstTimestamp: blockTimestamp(exact ? first : first - 1), lastTimestamp: blockTimestamp(last), precedingTimestamp: blockTimestamp(first - 1) };
    };
    /** A rollback interval [P, P] after a session that ended at P: an empty restart at the session's own last block. */
    const restartAtSessionEnd = (window) => window.name === 'rollback' && session.end === P && (window.start ?? window.firstBlock) === P;
    for (const window of extraWindows) {
      if (window.name === 'startup' && window.end >= session.start) throw new ComparisonError('window', 'the startup window must end before the session starts');
      // (A restart that resampled the checkpoint itself, when the session ended there, has no later block to start at: its
      // interval may then be the checkpoint alone.)
      if (window.name === 'rollback' && window.start <= session.end && !restartAtSessionEnd(window)) throw new ComparisonError('window', 'the rollback window must start after the session ends');
    }
    const windows = [await windowFor('session', session.start, session.end, true)];
    for (const window of extraWindows) windows.push(await windowFor(window.name, window.start, window.end, false));
    for (const [index, window] of windows.entries()) {
      for (const other of windows.slice(index + 1)) {
        if (window.firstBlock <= other.lastBlock && other.firstBlock <= window.lastBlock && !restartAtSessionEnd(window) && !restartAtSessionEnd(other)) {
          throw new ComparisonError('window', `the ${window.name} and ${other.name} windows overlap`);
        }
      }
    }
    const inWindow = (height) => windows.some((window) => height >= window.firstBlock && height <= window.lastBlock);
    // Account-creation markers (accountCreationMarker, account-creation-coverage.ts:88), as the reader projects them
    // (projectAccountCreations :149): every BLOCK row of each window and of P carries this admission's marker at its own
    // position (key, height, type, timestamp), linked to its parent's hash with timestamps that never decrease. With the
    // pinned account-creation prefix the reader requires a marker on every block after the prefix's end, so a window may
    // begin after an unmarked parent only at or before that end (an earlier writer did not mark blocks).
    const creation = evidence.loaded.accountCreation;
    const markedAfter = creation ? creation.throughBlock : Number.POSITIVE_INFINITY;
    const markerChecks = {};
    // A retained marker at an anchor, or its child's parent link, names the anchor's hash.
    for (const side of sides) {
      for (const anchor of anchors) {
        if (observationsAt(side, anchor.block).hashes.some((hash) => hash !== anchor.hash)) {
          statsState[side.name].problems.push(`the account-creation markers at the admitted anchor ${anchor.block} name another hash`);
        }
      }
    }
    for (const side of sides) {
      const cursor = cursors[side.name]?.data ?? {};
      const atP = markerAt(side, P);
      if (!atP.marker || atP.marker.blockHash !== privateState.hash || atP.marker.blockHash !== cursor.hash || atP.marker.parentHash !== cursor.parentHash ||
          atP.timestamp !== privateState.timestamp) {
        statsState[side.name].problems.push('the BLOCK row at P lacks a valid account-creation marker matching the cursor');
      }
      for (const window of windows) {
        const parent = markerAt(side, window.firstBlock - 1);
        let previous = parent.marker ? { hash: parent.marker.blockHash, timestamp: parent.timestamp } : null;
        if (parent.malformed || (!previous && window.firstBlock - 1 > markedAfter)) {
          statsState[side.name].problems.push(`the parent of the ${window.name} window (${window.firstBlock - 1}) lacks a valid account-creation marker`);
        }
        for (let height = window.firstBlock; height <= window.lastBlock; height += 1) {
          const current = markerAt(side, height);
          if (!current.marker || (previous && (current.marker.parentHash !== previous.hash || current.timestamp < previous.timestamp))) {
            statsState[side.name].problems.push(`the account-creation markers of the ${window.name} window are invalid or unlinked at ${height}`);
            break;
          }
          previous = { hash: current.marker.blockHash, timestamp: current.timestamp };
          await cooperate();
        }
      }
    }
    // With the pinned account-creation prefix: the whole chain the reader projects, from the prefix's end to P, walked
    // through the BLOCK height index it queries (type BLOCK by block height, projectAccountCreations :190): exactly one
    // correctly keyed row per height, each with a valid, linked marker. The private database's index and rows are
    // walked; the reference's must equal them byte for byte (or are unexplained).
    if (creation) {
      for (const side of sides) {
        for (const [label, height, hash, time] of [
          ['start parent', creation.startBlock - 1, creation.startParentHash, creation.startParentTimestamp],
          ['end', creation.throughBlock, creation.throughHash, creation.throughTimestamp],
        ]) {
          const observed = observationsAt(side, height);
          if (observed.hashes.some((value) => value !== hash) || (observed.retained && observed.timestamp !== time)) {
            statsState[side.name].problems.push(`the BLOCK row at the pinned account-creation prefix's ${label} ${height} names another hash or time`);
          }
        }
      }
    }
    if (creation && P > creation.throughBlock) {
      const orderOf = (height) => release.rocksCompactIndexKeysForDocument({ collection: 'networkSnapshots', id: `block-${height}`, blockHeight: height,
        timestamp: 0, data: { id: `block-${height}`, type: 'BLOCK', timestamp: 0 } }).find((parts) => parts[2] === 'y-b')[4];
      const prefix = ['x', 'networkSnapshots', 'y-b', 'BLOCK'];
      let previous = { hash: creation.throughHash, timestamp: creation.throughTimestamp };
      let expected = creation.throughBlock + 1, problem = null;
      for (const row of privateReader.scan({ start: privateSide.key([...prefix, orderOf(expected)]),
        end: privateSide.key([...prefix, orderOf(P), Buffer.from([0xff])]), endInclusive: true })) {
        const parts = release.fromBufferKey(row.key);
        const id = String(parts[parts.length - 1]);
        const indexed = Number(String(parts[4]).split(':')[2]);
        const canonicalKey = privateSide.key([...prefix, orderOf(expected), `block-${expected}`]);
        if (id !== `block-${expected}` || indexed !== expected || !row.key.equals(canonicalKey) || release.unpack(row.value) !== 1) {
          problem = `the BLOCK height index holds ${id} at ${indexed} where block-${expected} belongs`;
          break;
        }
        const current = markerAt(privateSide, expected);
        if (!current.marker || current.marker.parentHash !== previous.hash || current.timestamp < previous.timestamp) {
          problem = `the account-creation marker chain from the pinned prefix breaks at ${expected}`;
          break;
        }
        previous = { hash: current.marker.blockHash, timestamp: current.timestamp };
        expected += 1;
        await cooperate();
      }
      if (!problem && expected !== P + 1) problem = `the BLOCK height index lacks block-${expected}`;
      if (problem) statsState.private.problems.push(problem);
      markerChecks.accountCreationChain = { from: creation.throughBlock + 1, through: P, blocksChecked: expected - creation.throughBlock - 1 };
    }
    const model = new SampleModel(windows);

    // Rolling flows and calendar totals are recomputed from the BLOCK rows (identical in both databases).
    const flowCache = new Map();
    let flowCacheBytes = 0;
    const flowRanges = new BlockFlowRanges(blockRow, cooperate, retain);
    const rollingFlows = async (type, height) => {
      const cacheKey = `${type}:${height}`;
      if (flowCache.has(cacheKey)) return flowCache.get(cacheKey);
      const cutoff = blockTimestamp(height) - SNAPSHOT_WINDOW_SECONDS[type];
      const { total, incomplete } = await flowRanges.sum(height, cutoff);
      const flows = { transactions: total.transactions, fees: total.fees.toString(), volumeUSD: scaledToString(total.volumeUSD, 8),
        swaps: total.swaps, bridgeIncomingTransactions: total.bridgeIncomingTransactions,
        bridgeOutgoingTransactions: total.bridgeOutgoingTransactions, ...(incomplete ? { incomplete: true } : {}) };
      if (flowCache.size >= 512) {
        flowCache.clear();
        retain(-flowCacheBytes);
        flowCacheBytes = 0;
      }
      const bytes = 192 + 2 * (cacheKey.length + flows.fees.length + flows.volumeUSD.length);
      retain(bytes);
      flowCacheBytes += bytes;
      flowCache.set(cacheKey, flows);
      return flows;
    };
    const calendarProblem = async (type, bucket, flows, rowHeight, legacyAccounts = false) => {
      const width = SNAPSHOT_WINDOW_SECONDS[type];
      if (!flows || typeof flows !== 'object' || flows.version !== 1 || flows.bucketStart !== bucket || flows.bucketEnd !== bucket + width ||
          typeof flows.complete !== 'boolean' || !Number.isSafeInteger(flows.throughBlock)) return 'is malformed';
      const through = blockRow(flows.throughBlock);
      if (!through || through.timestamp < bucket || through.timestamp >= bucket + width || flows.throughTimestamp !== through.timestamp) {
        return 'ends at a block outside its bucket';
      }
      const { total, first, incomplete } = await flowRanges.sum(flows.throughBlock, bucket);
      if (incomplete) return 'has no BLOCK row before its bucket';
      if (first < 1) return 'has no first block';
      const expected = { ...(legacyAccounts ? { accounts: total.accounts } : { accounts: null, accountCountAvailable: false }), transactions: total.transactions, fees: total.fees.toString(),
        volumeUSD: scaledToString(total.volumeUSD, 8), swaps: total.swaps, bridgeIncomingTransactions: total.bridgeIncomingTransactions,
        bridgeOutgoingTransactions: total.bridgeOutgoingTransactions };
      for (const [field, value] of Object.entries(expected)) {
        if (canonical(flows[field]) !== canonical(value)) return `hold ${field} ${JSON.stringify(flows[field])}, not ${JSON.stringify(value)}`;
      }
      const fields = new Set(['version', 'bucketStart', 'bucketEnd', 'throughBlock', 'throughTimestamp', 'complete', ...Object.keys(expected)]);
      if (Object.keys(flows).some((field) => !fields.has(field))) return 'carry unknown fields';
      if (flows.complete) {
        const next = blockRow(flows.throughBlock + 1);
        if (!next || next.timestamp < bucket + width) return 'claim completion without the following block';
        if (flows.throughBlock < rowHeight) return 'end before the block that wrote them';
      } else if (flows.throughBlock !== rowHeight) return 'are unsealed but do not reach the block that wrote them';
      return null;
    };
    // The block heights of a time bucket, by binary search over the BLOCK timestamps (monotonic in height).
    const firstHeightFrom = (timestamp) => {
      let low = 1, high = P + 1;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        const at = blockTimestamp(middle);
        if (Number.isNaN(at) || at < timestamp) low = middle + 1; else high = middle;
      }
      return low;
    };
    /**
     * Each side's last write of a network bucket, by write time. The reference wrote serial samples only (full rows). The
     * private writer wrote serial samples outside every window's skipped heights [S, C - 1]; for a window whose catch-up
     * indexed the block after the bucket's last block, the flow-only flush of the bucket's pending row (at its last block,
     * written while indexing the next one, so after any serial sample there; chain.ts:6188); and a window's closing
     * refresh at C (full, after its target's flush). A window is a set of histories (S, C): the session's is exact, a
     * restart's are those its samples admit. Every combination is evaluated; more than one outcome is an uncertainty.
     */
    const historiesOf = new Map();
    const none = { height: null, kind: null };
    // One admissible history per window for the whole database: every network row (and every bucket neither holds) must
    // be explained by one common combination (the restart starts and closes the samples admit), so the surviving set
    // narrows as rows are checked. Shared non-serial samples from before the databases diverged (the live writer's own
    // restart before the clone) are full writes on both sides.
    let combos = [windows.map(() => null)];
    let liveCombos = new Set([0]);
    // One combination's catch-ups: where its databases diverged (its earliest catch-up start), the serial heights its
    // catch-ups skipped ([S, C - 1] of each) and its closing refreshes.
    const comboStart = (combo) => Math.min(...windows.map((window, index) => combos[combo][index]?.first ?? window.firstBlock));
    const comboSkips = (combo, height) => combos[combo].some((history) => history && height >= history.first && height < history.closing);
    const comboClosings = (combo) => combos[combo].filter(Boolean).map((history) => history.closing);
    // Once a row excludes every surviving combination no history explains the database: the receipt then reports none
    // surviving. Later rows are still decided against the last surviving set, so each keeps its own reason.
    let combosExhausted = false;
    let divergedAt = Number.POSITIVE_INFINITY;
    let combinationProduct = 1;
    const sharedWrites = [];
    const lowerBoundHeight = (heights, height) => {
      let low = 0, high = heights.length;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (heights[middle] < height) low = middle + 1; else high = middle;
      }
      return low;
    };
    const sampledNetworkBuckets = { private: new Map(), reference: new Map() };
    const serialAtOrAbove = (height) => Math.ceil(height / SNAPSHOT_INTERVAL_BLOCKS) * SNAPSHOT_INTERVAL_BLOCKS;
    const serialAtOrBelow = (height) => Math.floor(height / SNAPSHOT_INTERVAL_BLOCKS) * SNAPSHOT_INTERVAL_BLOCKS;
    const networkWrites = async (type, bucket) => {
      const first = firstHeightFrom(bucket), last = Math.min(P, firstHeightFrom(bucket + SNAPSHOT_WINDOW_SECONDS[type]) - 1);
      let result;
      if (first > last) result = { first, last, reference: none, outcomes: combos.map(() => none) };
      else {
        const lastSerial = serialAtOrBelow(last);
        const shared = sharedWrites[lowerBoundHeight(sharedWrites, last + 1) - 1];
        const latestOf = (writes) => {
          const latest = writes.reduce((best, write) => (best === null || write.time > best.time ? write : best), null);
          return latest ? { height: latest.height, kind: latest.kind, origin: latest.origin, ...(latest.kind === 'flow' ? { sealed: latest.sealed } : {}) } : none;
        };
        // Each write's origin says when it happened: a serial or shared sample at its height, a flush while indexing the
        // block after its bucket's last one, a closing refresh after its catch-up (a restart's own, after the clone).
        // Of all shared full writes in this bucket, only the last can win on either side.
        const sharedFull = shared >= first ? [{ time: shared + 0.9, height: shared, kind: 'full', origin: 'shared' }] : [];
        const reference = latestOf([...(lastSerial >= first ? [{ time: lastSerial + 0.5, height: lastSerial, kind: 'full', origin: 'serial' }] : []), ...sharedFull]);
        const effectMemo = new Map();
        const effectOf = (history) => {
          if (effectMemo.has(history)) return effectMemo.get(history);
          const { first: start, closing } = history;
          const lo = serialAtOrAbove(Math.max(start, first)), hi = serialAtOrBelow(Math.min(closing - 1, last));
          const flow = start <= last + 1 && last + 1 <= closing;
          // The catch-up's windows are rebuilt from the first block of its 30-day horizon (initializeNetworkBackfillWindows,
          // chain.ts:5125); a flush seals its bucket's calendar exactly when that rebuild saw the bucket's preceding block.
          const sealed = flow && first - 1 >= firstHeightFrom(blockTimestamp(start - 1) - SNAPSHOT_WINDOW_SECONDS.MONTH);
          const effect = { skip: lo <= hi ? [lo, hi] : null, flow, sealed, closing: closing >= first && closing <= last ? closing : null };
          effectMemo.set(history, effect);
          return effect;
        };
        const outcomes = [];
        for (const combo of combos) {
          await cooperate();
          const chosen = combo.filter(Boolean).map(effectOf);
          let serial = lastSerial;
          for (;;) {
            if (serial < first) { serial = null; break; }
            const hit = chosen.find((effect) => effect.skip && serial >= effect.skip[0] && serial <= effect.skip[1]);
            if (!hit) break;
            serial = hit.skip[0] - SNAPSHOT_INTERVAL_BLOCKS;
          }
          // Write times: a serial sample after indexing h, a flush while indexing last + 1, a closing refresh after C.
          const writes = [...(serial === null ? [] : [{ time: serial + 0.5, height: serial, kind: 'full', origin: 'serial' }]), ...sharedFull];
          for (const effect of chosen) {
            if (effect.flow) writes.push({ time: last + 1, height: last, kind: 'flow', origin: 'flow', sealed: effect.sealed });
            if (effect.closing !== null) writes.push({ time: effect.closing + 0.9, height: effect.closing, kind: 'full', origin: 'closing' });
          }
          outcomes.push(latestOf(writes));
        }
        result = { first, last, reference, outcomes };
      }
      result.observed = Object.fromEntries(['private', 'reference'].map((side) => [side, sampledNetworkBuckets[side].get(`${type}:${bucket}`)]));
      return result;
    };
    // A possible cache must explain all its writes together. For HOUR/DAY, once a cache has
    // seen the successor, all retained completed rows within its contiguous range are sealed.
    // Among failed rows ending by a refresh, the latest predecessor is the easiest one to reach.
    const changing = {}, compatible = {}, failedCalendars = {};
    let failedCalendarBytes = 0;
    const cacheConflict = async (side, height) => {
      if (!failedCalendars[side]) {
        const failures = [];
        for (const { type, bucket, id } of calendarRows[side]) {
          await cooperate();
          const next = firstHeightFrom(bucket + SNAPSHOT_WINDOW_SECONDS[type]), before = firstHeightFrom(bucket) - 1;
          if (next > P || before + 1 >= next || before < windowEvidence.rollingHorizon.contiguousFrom) continue;
          const seal = await sealedCalendar(side, type, bucket);
          if (!seal?.problem) continue;
          const bytes = 128 + 2 * id.length;
          retain(bytes); failedCalendarBytes += bytes;
          failures.push({ next, before, id, problem: seal.problem });
        }
        await sortCooperatively(failures, (a, b) => a.next - b.next, cooperate, retain);
        let count = 0;
        for (const failure of failures) {
          await cooperate();
          if (count && failure.before <= failures[count - 1].before) {
            const bytes = 128 + 2 * failure.id.length;
            retain(-bytes); failedCalendarBytes -= bytes;
          } else failures[count++] = failure;
        }
        failures.length = count;
        failedCalendars[side] = failures;
      }
      const time = blockTimestamp(height), from = cacheOf[side].get(height)?.from ?? Infinity;
      const reaches = (before) => before >= from || (before >= windowEvidence.rollingHorizon.contiguousFrom &&
        blockTimestamp(before) >= time - SNAPSHOT_WINDOW_SECONDS.MONTH);
      const failures = failedCalendars[side];
      let lo = 0, hi = failures.length;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (failures[mid].next <= height) lo = mid + 1; else hi = mid;
      }
      const latest = failures[lo - 1];
      if (latest && reaches(latest.before)) return latest;
      // For DEFAULT and MONTH only the immediately preceding bucket is sealed.
      for (const type of ['DEFAULT', 'MONTH']) {
        const width = SNAPSHOT_WINDOW_SECONDS[type], bucket = Math.floor(time / width) * width - width;
        const first = firstHeightFrom(bucket), next = firstHeightFrom(bucket + width);
        if (first >= next || !reaches(first - 1)) continue;
        const seal = await sealedCalendar(side, type, bucket);
        if (seal?.problem) return { id: `network-all-${type}-${bucket}`, problem: seal.problem };
      }
      return null;
    };
    // Combinations that share their restart closings look for the same witness from different starts on. The first
    // refresh found from one start on is also the first from every later start up to it; none found stays none.
    const witnesses = { row: '', known: new Map() };
    const sealWitness = async (side, combo, type, bucket) => {
      const restarts = side === 'private' ? historiesIn(combo).filter((history) => !history.exact).map((history) => history.closing) : [];
      const start = side === 'private' ? Math.min(comboStart(combo), ...comboClosings(combo)) : comboStart(combo);
      const row = `${type}:${bucket}`, key = `${side}:${restarts.join()}`;
      if (witnesses.row !== row) { witnesses.row = row; witnesses.known.clear(); }
      const known = witnesses.known.get(key);
      if (known?.start <= start && !((known.result.height ?? known.result.refused) < start)) return known.result;
      const result = await findSealWitness(side, combo, type, bucket, start, restarts);
      witnesses.known.set(key, { start, result });
      return result;
    };
    const findSealWitness = async (side, combo, type, bucket, start, restarts) => {
      const before = firstHeightFrom(bucket) - 1, precedingTime = blockTimestamp(before);
      if (!Number.isSafeInteger(precedingTime)) return {};
      const width = SNAPSHOT_WINDOW_SECONDS[type];
      const options = { start, through: P, closing: [], restarts, before, precedingTime, end: bucket + width, width,
        historical: type === 'HOUR' || type === 'DAY', warm: type === 'MONTH' };
      const index = eligible => changingSeals(sampling[side], cacheOf[side], lastEarlierCache[side], blockTimestamp,
        SNAPSHOT_WINDOW_SECONDS.MONTH, cooperate, retain, eligible);
      const processAt = height => {
        const closing = Math.max(-Infinity, ...restarts.filter(at => at <= height));
        return windows.find((window, index) => !window.exact && combos[combo][index]?.closing === closing);
      };
      changing[side] ??= await index();
      const first = await changing[side].first(options);
      if (first === undefined) return {};
      const conflict = await cacheConflict(side, first);
      if (!conflict) return { height: first, window: processAt(first) };
      // A later refresh can explain the same seal without owing the earlier refresh's previous
      // DEFAULT or MONTH. Keep every compatible candidate before rejecting the history.
      compatible[side] ??= await index(async height => !await cacheConflict(side, height));
      const height = await compatible[side].first(options);
      return height === undefined ? { conflict, refused: first, window: processAt(first), side } : { height, window: processAt(height) };
    };

    const documents = {}, groups = {}, indexKeys = {}, metaKeys = {}, otherKeys = newCounter();
    const encoding = { total: 0, byCollection: {}, examples: [] };
    const allowlisted = { total: 0, byFamily: {}, examples: [] };
    const measurement = {};
    // One numeric position and a few flags per differing chart row. Long catch-ups share the series
    // string across thousands of rows. Both readers are pinned, so the classifier can reread the owner.
    const series = new Map(), differing = new Map(), deferred = [];
    const CONSISTENT = 1, ALLOWED = 2, PRIVATE = 4, REFERENCE = 8, UNDECIDED = 16;
    const countUndecided = counter => { counter.undecided = (counter.undecided ?? 0) + 1; };
    const unresolvedCollections = new Set();
    const differenceSlot = (collection, id, chart, create = false) => {
      if (!chart) return { states: differing, key: `${collection}\u0000${id}` };
      const prefix = `${chart.prefix}-${chart.entity}-${chart.type}-`, seriesKey = `${collection}\u0000${prefix}`;
      let group = series.get(seriesKey);
      if (!group && create) {
        group = { collection, prefix, states: new Map() };
        series.set(seriesKey, group);
        retain(256 + 2 * seriesKey.length);
      }
      return { states: group?.states, key: chart.bucket, group };
    };
    const flagsOf = (collection, id) => {
      const { states, key } = differenceSlot(collection, id, parseChartId(collection, id));
      return states?.get(key);
    };
    // Preserve the original classification order, even if a different kind of item splits a run.
    const deferChart = (group, bucket) => {
      let run = deferred.at(-1);
      if (run?.group !== group) {
        run = { group, buckets: [] };
        deferred.push(run);
        retain(144);
      }
      run.buckets.push(bucket);
      retain(16);
    };
    function* deferredRows() {
      for (let index = 0; index < deferred.length; index++) {
        const item = deferred[index];
        deferred[index] = null;
        if (item.group) {
          const { collection, prefix, states } = item.group;
          for (const bucket of item.buckets) {
            const id = prefix + bucket;
            yield { collection, id, chart: parseChartId(collection, id), flags: states.get(bucket) };
          }
          retain(-144 - 16 * item.buckets.length);
        } else {
          yield item;
          retain(-item.charge);
        }
      }
      deferred.length = 0;
    }
    const deferRow = (item) => {
      item.charge = 160 + 2 * item.id.length;
      deferred.push(item);
      retain(item.charge);
    };
    const coreDigests = { private: [], reference: [] };
    const countValues = { private: {}, reference: {} };
    const metadataValues = { private: {}, reference: {} };
    const markers = {};
    const windowHistory = {};
    const hourlyCloses = { rowsChecked: 0, closedOnBoth: 0, closeFieldsIdentical: 0, claimsChecked: 0 };
    const blockEvidence = { privateOnly: new Set(), referenceOnly: new Set() };
    const consistency = { differingDocumentIndexKeys: { documents: 0, keysChecked: 0, mismatches: 0 } };
    const oneSidedUnexplained = {};
    const expectedCountDelta = new Map();
    /**
     * Documents a side provably inserted after the clone: their ids name a block, or a time bucket, that began after the
     * last block the clone can have held (the session's parent, or a restart interval's end when a restart comes first).
     * Each insertion incremented its collection's count and its counted index prefixes (rocksdb.ts:1920, :1937), so a
     * stored count is at least their number, whatever drift both databases inherited.
     */
    const earliestWindow = windows.reduce((best, window) => (window.firstBlock < best.firstBlock ? window : best));
    const insertedAfter = earliestWindow.exact ? earliestWindow.firstBlock - 1 : earliestWindow.lastBlock;
    const insertedAfterTimestamp = blockTimestamp(insertedAfter);
    const provableInsertions = { private: {}, reference: {} };
    const provablePrefixes = new Map();
    const prefixesOfShape = new Map();
    const insertionPrefix = (parts) => {
      const countParts = countKeyParts(parts);
      if (!countParts) return null;
      const keyHex = hex(Buffer.from(release.toBufferKey(countParts)));
      if (!provablePrefixes.has(keyHex)) {
        provablePrefixes.set(keyHex, { parts: countParts, private: 0, reference: 0 });
        retain(keyHex.length * 2 + 256);
      }
      return provablePrefixes.get(keyHex);
    };
    // A suffix height by itself proves only the last update. These writer keys bind the ID to the block or
    // time bucket (chain.ts:6014, :8466, :8826, :8948, :11721, :13081). Use the actual row for conditional
    // indexes such as historyElements/ab-b, whose equality fields depend on the retained transaction.
    const noteQualifiedInsertion = (row, holders) => {
      const { collection, id, blockHeight: height, timestamp, data } = row;
      if (!(height > insertedAfter && height <= P)) return;
      if (collection === 'vaultEvents') {
        const key = /^(.+)-([1-9][0-9]*)-([A-Za-z][A-Za-z0-9_]*)(?:-([1-9][0-9]*))?$/.exec(id);
        if (!key || key[1] !== data.vaultId || key[2] !== String(height) || data.block !== height ||
            (key[4] && !(Number.isSafeInteger(Number(key[4])) && Number(key[4]) >= 2))) return;
        const type = key[3] === 'CDPCreated' ? 'Created' : key[3] === 'CDPClosed' ? 'Closed' : key[3];
        if (data.type !== type) return;
      } else if (collection === 'historyElements' || collection === 'accountTransactions' || collection === 'historyCalls') {
        const source = collection === 'historyElements' ? id : data.historyElementId;
        if (typeof source !== 'string' || !source.startsWith(`${height}-`) || !/^(0|[1-9][0-9]*)$/.test(source.slice(String(height).length + 1))) return;
        if (collection === 'accountTransactions' && id !== `${source}-${data.accountId}`) return;
        if (collection === 'historyCalls' && (!id.startsWith(`${source}-`) || !/^(0|[1-9][0-9]*)$/.test(id.slice(source.length + 1)))) return;
      } else if (collection === 'marketSnapshots' || collection === 'accountLiquiditySnapshots') {
        const type = data.type, market = collection === 'marketSnapshots';
        if (!CHART_TYPES.has(type) || (!market && type !== 'DEFAULT')) return;
        const position = type === 'BLOCK' ? height : Math.floor(timestamp / SNAPSHOT_WINDOW_SECONDS[type]) * SNAPSHOT_WINDOW_SECONDS[type];
        if (type !== 'BLOCK' && !(position > insertedAfterTimestamp)) return;
        if (id !== `${market ? 'market' : 'accountLiquidity'}-${market ? data.marketId : data.accountLiquidityId}-${type}-${position}`) return;
      } else return;
      for (const side of holders) {
        provableInsertions[side.name][collection] = (provableInsertions[side.name][collection] ?? 0) + 1;
      }
      for (const parts of release.rocksCompactIndexKeysForDocument(row)) {
        const prefix = insertionPrefix(parts);
        if (prefix) for (const side of holders) prefix[side.name] += 1;
      }
    };
    const noteInsertion = (collection, id, privateValue, referenceValue) => {
      let fields;
      if (CHART_COLLECTIONS.has(collection)) {
        const type = chartTypeOf(id);
        const position = type ? Number(id.slice(id.lastIndexOf('-') + 1)) : Number.NaN;
        if (!Number.isSafeInteger(position) || !(position > (type === 'BLOCK' ? insertedAfter : insertedAfterTimestamp))) return;
        fields = { type, [CHART_ENTITY_FIELDS[collection]]: chartEntityOf(collection, id) };
      } else if (collection === 'networkSnapshots') {
        const aggregate = id.startsWith('block-') ? null : parseNetworkAggregateId(id);
        const position = aggregate ? aggregate.bucket : id.startsWith('block-') && /^[1-9][0-9]*$/.test(id.slice(6)) ? Number(id.slice(6)) : Number.NaN;
        if (!Number.isSafeInteger(position) || !(position > (aggregate ? insertedAfterTimestamp : insertedAfter))) return;
        fields = { type: aggregate ? aggregate.type : 'BLOCK' };
      } else return;
      const shape = `${collection}\u0000${Object.values(fields).join('\u0000')}`;
      let prefixes = prefixesOfShape.get(shape);
      if (!prefixes) {
        // The counted prefixes depend only on the equality fields the id names (type and entity).
        prefixes = [];
        for (const parts of release.rocksCompactIndexKeysForDocument({ collection, id, blockHeight: 0, timestamp: 0, data: { id, timestamp: 0, ...fields } })) {
          const prefix = insertionPrefix(parts);
          if (prefix) prefixes.push(prefix);
        }
        prefixesOfShape.set(shape, prefixes);
        retain(shape.length * 2 + prefixes.length * 8 + 128);
      }
      for (const [side, value] of [['private', privateValue], ['reference', referenceValue]]) {
        if (!value) continue;
        provableInsertions[side][collection] = (provableInsertions[side][collection] ?? 0) + 1;
        for (const prefix of prefixes) prefix[side] += 1;
      }
    };
    const differingCountKeys = new Map();
    const pendingCounts = new Map();
    const indexVerdicts = { allowlisted: 0, unexplained: 0 };
    const renderDiffs = (diffs) => diffs.slice(0, DIFF_PATH_LIMIT).map((diff) => ({ path: diff.path,
      private: preview(diff.private), reference: preview(diff.reference), ...(diff.missing ? { missing: diff.missing } : {}) }));
    const lookup = (sideName, collection, id) => (sideName === 'private' ? privateSide : referenceSide).document(collection, id);
    // A network row that does not decode supplies no evidence; the document scan reports it.
    const availableNetworkRow = (sideName, id) => {
      try { return lookup(sideName, 'networkSnapshots', id); } catch (error) {
        if (isReadFailure(error) || error instanceof ComparisonError) throw error;
        return null;
      }
    };
    // Chart samples per entity and side, from the entity's own BLOCK rows (they sort before its time rows; every sample
    // writes the entity's row of every type). Only samples from the horizon on are kept: every bucket that meets a window
    // starts after it.
    const lastSamples = new Map();
    const dayInfo = new Map();
    let dayInfoBytes = 0;
    const sampleHorizon = Math.min(...windows.map((window) => window.precedingTimestamp)) - SNAPSHOT_WINDOW_SECONDS.MONTH - 86_400;
    const windowsFrom = Math.min(...windows.map((window) => window.firstBlock - 1));
    const firstSampleTime = Math.min(...windows.map((window) => window.firstTimestamp));
    // A subsequent serial refresh writes the same four buckets even when the last catch-up has already closed.
    const trackedBucket = (bucket, width) => bucket + width > firstSampleTime && bucket <= privateState.timestamp;
    const trackedNetworkBucket = (bucket, width) => trackedBucket(bucket, width) || model.windowsMeetingNetwork(bucket, width).length > 0;
    const firstClosingHour = Math.floor(blockTimestamp(windowsFrom) / 3_600) * 3_600;
    const dayOfP = Math.floor(privateState.timestamp / 86_400) * 86_400;
    const restartRanges = windows.filter((window) => !window.exact).map((window) => [window.firstBlock - 1, window.lastBlock]);
    const exactSkips = windows.filter((window) => window.exact).map((window) => [window.firstBlock, window.lastBlock - 1]);
    const closingRanges = [...restartRanges, ...windows.filter((window) => window.exact).map((window) => [window.lastBlock, window.lastBlock])];
    const privateSampleHeights = new Set();
    const bookIntervals = new Map();
    const closingWitnesses = [];
    const sharedBookRows = [];
    const sharedOffSerial = new Map();
    const sampledAtP = { private: { assetSnapshots: new Set(), poolSnapshots: new Set(), orderBookSnapshots: new Set() },
      reference: { assetSnapshots: new Set(), poolSnapshots: new Set(), orderBookSnapshots: new Set() } };
    // Each side's sampling refreshes from the windows on: a refresh samples every chart entity that exists then
    // (createAssetDocuments :11121, createPoolDocuments :11215, createOrderBookDocuments :11909), every asset with the one
    // denomination it read (readSnapshotDenominator, denomination.ts:12; chain.ts:9546), and its full network rows count
    // those assets (listedAssets is assets.size, chain.ts:9541).
    const sampling = { private: new Map(), reference: new Map() };
    let uncertainPoolRegistration = null;
    const refreshAt = (side, height) => {
      let entry = sampling[side].get(height);
      if (!entry) {
        entry = { assets: 0, denominators: new Set(), pools: 0, poolsPositive: 0, poolLiquidity: 0n, booksPositive: 0, bookLiquidity: 0n };
        sampling[side].set(height, entry);
        retain(160);
      }
      return entry;
    };
    const DENOMINATOR = /^[1-9][0-9]{0,119}$/;
    let entity = null;
    const sortSamples = async (state) => {
      if (state.sorted) return;
      for (const side of ['private', 'reference']) await sortCooperatively(state.samples[side], (a, b) => a[0] - b[0], cooperate, retain);
      state.sorted = true;
    };
    /**
     * Both sides' samples of the current entity inside one bucket: first and last; every height for a DEFAULT bucket and
     * for a book (whose extremes include each sample's rolling order window); otherwise the
     * smaller buckets the samples fall in (the price rule reads those rows).
     */
    const CHILD_WIDTH = { HOUR: SNAPSHOT_WINDOW_SECONDS.DEFAULT, DAY: SNAPSHOT_WINDOW_SECONDS.HOUR, MONTH: SNAPSHOT_WINDOW_SECONDS.DAY };
    const sampleInfo = async (state, bucket, width, type) => {
      const info = {};
      let bytes = 448;
      retain(bytes);
      for (const side of ['private', 'reference']) {
        const samples = state.samples[side];
        let low = 0, high = samples.length;
        while (low < high) { const middle = (low + high) >> 1; if (samples[middle][1] < bucket) low = middle + 1; else high = middle; }
        let first = null, last = null, count = 0;
        const heights = [], childBuckets = [];
        const book = state.collection === 'orderBookSnapshots', direct = book || type === 'DEFAULT';
        for (let index = low; index < samples.length && samples[index][1] < bucket + width; index += 1) {
          await cooperate();
          const [height, timestamp] = samples[index];
          if (first === null) first = height;
          last = height;
          count += 1;
          if (direct) { heights.push(height); bytes += 16; retain(16); }
          else {
            const child = Math.floor(timestamp / CHILD_WIDTH[type]) * CHILD_WIDTH[type];
            if (childBuckets.at(-1) !== child) { childBuckets.push(child); bytes += 16; retain(16); }
          }
        }
        info[side] = { first, last, count, heights, childBuckets };
      }
      info.retainedBytes = bytes;
      return info;
    };
    const saveSampleInfo = (collection, chart, info) => {
      const key = `${collection}\u0000${chart.entity}\u0000${chart.type}\u0000${chart.bucket}`;
      const keyBytes = key.length * 2 + 64;
      retain(keyBytes);
      info.retainedBytes += keyBytes;
      lastSamples.set(key, info);
    };
    const TIME_TYPES = ['DEFAULT', 'HOUR', 'DAY', 'MONTH'];
    /** A side's last sample ([height, timestamp]) inside a bucket, or null (samples sorted by height, so by time). */
    const lastSampleIn = (samples, bucket, width) => {
      let low = 0, high = samples.length;
      while (low < high) { const middle = (low + high) >> 1; if (samples[middle][1] < bucket + width) low = middle + 1; else high = middle; }
      return low > 0 && samples[low - 1][1] >= bucket ? samples[low - 1] : null;
    };
    /**
     * The samples of the current entity whose time rows the comparison depends on, per side: every sample from the
     * windows on, and the last sample of each bucket that meets a window.
     */
    const relevantSamples = async (state) => {
      const relevant = { private: new Set(), reference: new Set() };
      const remember = (side, height) => {
        if (relevant[side].has(height)) return;
        relevant[side].add(height);
        retain(48);
        state.bytes += 48;
      };
      for (const side of ['private', 'reference']) {
        const samples = state.samples[side];
        for (const [index, [height, timestamp]] of samples.entries()) {
          await cooperate();
          if (height >= windowsFrom) { remember(side, height); continue; }
          for (const type of TIME_TYPES) {
            const width = SNAPSHOT_WINDOW_SECONDS[type], bucket = Math.floor(timestamp / width) * width;
            const last = index + 1 === samples.length || samples[index + 1][1] >= bucket + width;
            if (last && trackedBucket(bucket, width)) { remember(side, height); break; }
          }
        }
      }
      return relevant;
    };
    const economics = new AssetEconomics(release.HOURLY_HISTORY_ASSETS[0].id, cooperate, retain);
    const economicsEvidence = { complete: true, rows: 0, historyElements: 0, poolPriceJoins: 0, stablePrices: 0 };
    // Pool charts follow history primaries in key order. Replay their last samples while the timestamp
    // index subsequently streams, reading the same indexed movements as the release. The gate separately
    // requires equality of every history element and index entry, so a single input suffices for both timelines.
    const poolEconomics = new AssetEconomics(null, cooperate, retain, 'poolSnapshots');
    const coreVolumes = new Map();
    const differingEconomics = { complete: true, indexedHistoryElements: 0, poolRows: 0, coreAssets: 0 };
    let flowLowerOrder, flowUpperOrder;
    const finishEntity = async () => {
      const state = entity;
      entity = null;
      if (!state) return;
      await sortSamples(state);
      // A sample writes the entity's row of every time type, through P.
      for (const side of ['private', 'reference']) {
        for (const [height, timestamp] of state.samples[side]) {
          await cooperate();
          for (const type of TIME_TYPES) {
            const width = SNAPSHOT_WINDOW_SECONDS[type], bucket = Math.floor(timestamp / width) * width;
            const key = `${type}:${bucket}`;
            if (state.seen.has(key) || !trackedBucket(bucket, width)) continue;
            state.seen.add(key);
            const bytes = key.length * 2 + 64;
            retain(bytes);
            state.bytes += bytes;
            addUnexplained({ kind: 'chart-sample', collection: state.collection, id: `${state.prefix}-${state.entity}-${type}-${bucket}`,
              reason: `neither database holds the ${type} row the ${side} sample at ${height} wrote` });
            combosExhausted = true;
          }
        }
      }
      for (const [key, group] of state.nested) {
        await cooperate();
        const present = TIME_TYPES.filter((type) => group[type]);
        for (let index = 1; index < present.length; index += 1) {
          const smaller = group[present[index - 1]], larger = group[present[index]];
          const wrong = NESTED_FLOWS[state.collection].find((path, at) => {
            const [low, high] = [smaller.flows[at], larger.flows[at]];
            return typeof low === 'string' && typeof high === 'string' && /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(low) &&
              /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(high) && decimalStringToScaled(high) < decimalStringToScaled(low);
          });
          if (wrong) {
            addUnexplained({ kind: 'chart-sample', side: key.slice(0, key.indexOf(':')), collection: state.collection, id: larger.id,
              reason: `its ${wrong} is below the ${present[index - 1]} row's that the same sample wrote (${smaller.id})` });
          }
        }
      }
      // A closing refresh samples every chart entity that exists then (createAssetDocuments :11121, createPoolDocuments
      // :11215, createOrderBookDocuments :11909). Witnesses of existence: the entity's earliest and latest samples on either
      // side, and the private writer's sample heights where a closing may lie.
      if (state.samples.private.length || state.samples.reference.length) {
        const earliest = Math.min(...['private', 'reference'].map((side) => state.samples[side][0]?.[0] ?? Infinity));
        const latest = Math.max(...['private', 'reference'].map((side) => state.samples[side].at(-1)?.[0] ?? -Infinity));
        const heights = [], own = {};
        for (const side of ['private', 'reference']) {
          const samples = state.samples[side];
          let low = 0, high = samples.length;
          while (low < high) {
            const middle = Math.floor((low + high) / 2);
            if (samples[middle][0] < windowsFrom) low = middle + 1;
            else high = middle;
          }
          own[side] = new Int32Array(samples.length - low);
          for (let at = low; at < samples.length; at++) {
            await cooperate();
            const height = samples[at][0];
            own[side][at - low] = height;
            if (side === 'private' && closingRanges.some(([from, to]) => height >= from && height <= to)) heights.push(height);
          }
        }
        closingWitnesses.push({ collection: state.collection, prefix: state.prefix, entity: state.entity, earliest, latest, heights, own });
        retain(160 + heights.length * 8 + (own.private.length + own.reference.length) * 4);
      }
      // The daily-open rule: each side's latest sample earlier on P's UTC day (its DAY row existed before the refresh at P).
      if (state.collection !== 'poolSnapshots') {
        const latest = {};
        for (const side of ['private', 'reference']) {
          let found = null;
          for (let at = state.samples[side].length - 1; at >= 0; at--) {
            await cooperate();
            const [height, timestamp] = state.samples[side][at];
            if (timestamp >= dayOfP && height < P) { found = [height, timestamp]; break; }
          }
          latest[side] = found;
        }
        const key = `${state.collection}\u0000${state.entity}`;
        const bytes = key.length * 2 + 256;
        retain(bytes);
        dayInfoBytes += bytes;
        dayInfo.set(key, latest);
      }
      retain(-state.bytes);
    };
    const chartEntityOf = (collection, id) => {
      const end = id.lastIndexOf('-'), start = end > 0 ? id.lastIndexOf('-', end - 1) : -1;
      const prefix = CHART_PREFIXES[collection];
      return start > prefix.length ? id.slice(prefix.length + 1, start) : null;
    };
    const noteChartRow = async (collection, id, privateValue, referenceValue, identical, rows) => {
      const entityId = chartEntityOf(collection, id);
      const key = `${collection}\u0000${entityId}`;
      if (!entity || entity.key !== key) {
        await finishEntity();
        entity = { key, collection, prefix: CHART_PREFIXES[collection], entity: entityId, samples: { private: [], reference: [] }, sorted: true, seen: new Set(),
          nested: new Map(), bytes: 0 };
      }
      if (chartTypeOf(id) === 'BLOCK') {
        let height = null;
        for (const [side, row] of Object.entries(rows)) {
          if (!row) continue;
          if (!Number.isSafeInteger(row.blockHeight) || !Number.isSafeInteger(row.timestamp)) continue;
          height = row.blockHeight;
          // The release prices a registered stable at one even without pools; no other asset is fixed in that way.
          if (collection === 'assetSnapshots') {
            entity.fixedPrice ??= release.deriveAssetPrices(new Map([[entityId, { id: entityId, decimals: 18 }]]), []).has(entityId);
            if (entity.fixedPrice) {
              economicsEvidence.stablePrices++;
              if (row.data?.priceUSD?.close !== '1') addUnexplained({ kind: 'chart-sample', side, collection, id,
                reason: `the sampled stable asset at ${height} must close at the writer's fixed USD price of 1` });
            }
          } else if (collection === 'poolSnapshots') {
            const pair = /^(0x[0-9a-f]{64})-(0x[0-9a-f]{64})$/.exec(entityId);
            const asset = pair && ctx.blockSample(side, 'assetSnapshots', pair[2], height);
            const expected = asset?.data?.priceUSD?.close;
            economicsEvidence.poolPriceJoins++;
            if (pair && !asset && row.data?.priceUSD?.close === '0') {
              // Prices contain only registered assets. A reserve entry can outlive or precede its
              // target's registration. A complete inventory of the same state proves its absence.
              const other = side === 'private' ? 'reference' : 'private';
              if (ctx.blockSample(other, 'assetSnapshots', pair[2], height) || (height === P && coreDocuments[side].assets?.has(pair[2]))) {
                addUnexplained({ kind: 'chart-sample', side, collection, id, reason: `the registered pool target at ${height} lacks its matching asset BLOCK` });
              } else if (height !== P && (height >= windowsFrom || !identical)) {
                const sampled = height >= windowsFrom ? sampling[side].get(height)?.assets ?? 0 : null;
                const complete = completeAssetSampleInventory(height, row.timestamp, sampled, (key) => availableNetworkRow(side, key));
                if (!complete) uncertainPoolRegistration ??= { side, height, pool: entityId, target: pair[2] };
              }
            } else if (!pair || asset?.blockHeight !== height || asset.data.assetId !== pair[2] || asset.data.type !== 'BLOCK' ||
                asset.timestamp !== row.timestamp || typeof expected !== 'string' || row.data?.priceUSD?.close !== expected) {
              addUnexplained({ kind: 'chart-sample', side, collection, id, reason:
                `the sampled pool price at ${height} does not match its target asset's BLOCK price at that height (${preview(expected)})` });
            }
          }
          if (row.timestamp >= sampleHorizon) {
            for (const type of TIME_TYPES) {
              const width = SNAPSHOT_WINDOW_SECONDS[type], key = `${type}:${Math.floor(row.timestamp / width) * width}`;
              const last = sampledNetworkBuckets[side].get(key);
              if (last === undefined) retain(80);
              if (last === undefined || last < height) sampledNetworkBuckets[side].set(key, height);
            }
            const list = entity.samples[side];
            if (list.length && list.at(-1)[0] > row.blockHeight) entity.sorted = false;
            list.push([row.blockHeight, row.timestamp]);
            retain(96);
            entity.bytes += 96;
          }
          if (side === 'private' && !privateSampleHeights.has(height) && restartRanges.some(([from, to]) => height >= from && height <= to)) {
            retain(48);
            privateSampleHeights.add(height);
          }
          if (row.blockHeight >= windowsFrom) {
            const refresh = refreshAt(side, row.blockHeight);
            if (collection === 'assetSnapshots') {
              refresh.assets += 1;
              const denominator = row?.data?.denominator ?? null;
              if (!refresh.denominators.has(denominator)) {
                retain(48 + (typeof denominator === 'string' ? denominator.length * 2 : 0));
                refresh.denominators.add(denominator);
              }
            } else {
              // The pools' and books' sampled liquidity, which the same refresh's network stocks sum (chain.ts:9521, :9536).
              const text = String(row?.data?.liquidityUSD ?? '');
              const value = /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(text) ? decimalStringToScaled(text) : 0n;
              if (collection === 'poolSnapshots') {
                refresh.pools += 1; refresh.poolLiquidity += value; if (value > 0n) refresh.poolsPositive += 1;
              } else {
                refresh.bookLiquidity += value; if (value > 0n) refresh.booksPositive += 1;
              }
            }
          }
        }
        // A sample both databases hold is impossible where either writer took none: the private writer takes no sample on a
        // session's skipped heights, and after the databases diverged the live writer samples serially only (decided once
        // the restart histories say where they diverged: earlier non-serial samples are shared history). It is a fresh one.
        if (identical && height !== null && height >= windowsFrom) {
          const fresh = sharedBlockProblem(ctx, collection, id, rows.private);
          if (fresh) addUnexplained({ kind: 'chart-sample', collection, id, reason: `the sample both databases hold ${fresh}` });
          if (exactSkips.some(([from, to]) => height >= from && height <= to)) {
            addUnexplained({ kind: 'chart-sample', collection, id, reason: 'both databases hold a sample at a height the session skipped' });
          }
        }
        if (identical && height !== null && height % SNAPSHOT_INTERVAL_BLOCKS !== 0 && !sharedOffSerial.has(height) &&
            blockTimestamp(height) >= sampleHorizon) {
          sharedOffSerial.set(height, { collection, id, height });
          retain(collection.length + id.length + 64);
        }
        for (const [side, row] of Object.entries(rows)) if (row?.blockHeight === P && !sampledAtP[side][collection].has(entityId)) {
          retain(entityId.length * 2 + 64);
          sampledAtP[side][collection].add(entityId);
        }
        return;
      }
      // The time rows one sample wrote (one height on one side) hold rolling flows that nest: a larger window's cover a
      // smaller one's (chain.ts:10905). The rows of every sample that matters to the comparison are kept per entity until
      // it finishes: a sample from the windows on, and the last sample of a bucket that meets a window, however long
      // before the windows it was taken (it wrote the row the comparison reads). An hour the block transaction closed
      // afterwards keeps the flows of the last sample before its close (hourly-history.ts:344): that side's last sample
      // in the hour, not the block that stamped the close.
      await sortSamples(entity);
      const chart = parseChartId(collection, id);
      if (!chart) return;
      {
        const relevant = (entity.relevant ??= await relevantSamples(entity));
        const hour = collection === 'assetSnapshots' && chart.type === 'HOUR';
        for (const [side, row] of Object.entries(rows)) {
          if (!row) continue;
          const preClose = hour ? lastSampleIn(entity.samples[side], chart.bucket, SNAPSHOT_WINDOW_SECONDS.HOUR) : null;
          if (!relevant[side].has(row.blockHeight) && !(preClose && relevant[side].has(preClose[0]))) continue;
          if (row.data?.type !== chart.type) continue;
          const closed = hour && hasCloseEvidence(row);
          if (closed && !Object.hasOwn(row.data, 'supply')) continue; // closed without a sample: it holds no flows
          const sample = closed ? preClose : [row.blockHeight, row.timestamp];
          if (!sample || !relevant[side].has(sample[0])) continue;
          const groupKey = `${side}:${sample[0]}`;
          let group = entity.nested.get(groupKey);
          if (!group) {
            group = {};
            entity.nested.set(groupKey, group);
            const bytes = groupKey.length * 2 + 128;
            retain(bytes);
            entity.bytes += bytes;
          }
          const flows = NESTED_FLOWS[collection].map((path) => valueAt(row.data, path));
          group[chart.type] = { id, flows };
          const bytes = id.length * 2 + 160 + flows.reduce((sum, value) => sum + (typeof value === 'string' ? value.length * 2 : 8), 0);
          retain(bytes);
          entity.bytes += bytes;
          if (collection === 'assetSnapshots') {
            economics.watch(chart.entity, chart.type, sample[0], sample[1], side, id, row.data, (side === 'private' ? privateValue : referenceValue).length);
          } else if (!identical && collection === 'poolSnapshots') {
            poolEconomics.watch(chart.entity, chart.type, sample[0], sample[1], side, id, row.data, (side === 'private' ? privateValue : referenceValue).length);
          }
        }
      }
      const width = SNAPSHOT_WINDOW_SECONDS[chart.type];
      if (!trackedBucket(chart.bucket, width)) {
        // A differing asset row outside every window is explained only by its own side's samples (one side's unavailable
        // denomination): what each side sampled in its bucket is kept for that rule.
        if (!identical && privateValue && referenceValue && collection === 'assetSnapshots') {
          const info = await sampleInfo(entity, chart.bucket, width, chart.type);
          saveSampleInfo(collection, chart, info);
        }
        return;
      }
      const bucketKey = `${chart.type}:${chart.bucket}`;
      entity.seen.add(bucketKey);
      retain(bucketKey.length * 2 + 64);
      entity.bytes += bucketKey.length * 2 + 64;
      const info = await sampleInfo(entity, chart.bucket, width, chart.type);
      if (collection === 'orderBookSnapshots') {
        let intervals = bookIntervals.get(chart.entity);
        if (!intervals) {
          intervals = [];
          bookIntervals.set(chart.entity, intervals);
          retain(chart.entity.length * 2 + 128);
        }
        for (const side of ['private', 'reference']) {
          if (info[side].first === null) continue;
          // All samples in a bucket span at most its width, so their order windows overlap.
          const from = blockTimestamp(info[side].first) - width, to = blockTimestamp(info[side].last);
          intervals.push([Number.isNaN(from) ? -Infinity : from, Number.isNaN(to) ? Infinity : to]);
          retain(96);
        }
      }
      if (!identical) {
        saveSampleInfo(collection, chart, info);
        return;
      }
      // A row both databases hold must be each side's own last sample (a closed hour: sampled fields exactly when sampled).
      const document = rows.private;
      const closed = collection === 'assetSnapshots' && chart.type === 'HOUR' && hasCloseEvidence(document);
      for (const side of ['private', 'reference']) {
        const last = info[side].last;
        const reason = closed
          ? (Object.hasOwn(document.data ?? {}, 'supply') === (last !== null) ? null
            : last === null ? `the closed hour carries sampled fields although the ${side} writer took no sample in it`
              : `the closed hour lacks the fields of the ${side} writer's samples`)
          : last === null ? `both databases hold a row the ${side} writer never sampled`
            : document.blockHeight !== last ? `both databases hold the row written at ${document.blockHeight}, but the ${side} writer last sampled this bucket at ${last}`
              : null;
        if (reason) {
          addUnexplained({ kind: 'chart-sample', collection, id, reason });
          combosExhausted = true;
          retain(-info.retainedBytes);
          return;
        }
      }
      // Its open, high and low must be what each side's own samples produced; a closed hour last sampled at different
      // blocks holds a supply both last samples recorded.
      if (collection === 'orderBookSnapshots') {
        const bytes = id.length * 2 + chart.entity.length * 2 + 256;
        retain(bytes);
        sharedBookRows.push({ collection, id, chart, info, bytes: bytes + info.retainedBytes });
      } else {
        const price = await sharedChartProblem(ctx, collection, chart, id, document, info);
        retain(-info.retainedBytes);
        if (price) { addUnexplained({ kind: 'chart-sample', collection, id, reason: `the row both databases hold: ${price}` }); return; }
      }
      if (closed) {
        for (const side of ['private', 'reference']) {
          const block = lookup(side, collection, `${CHART_PREFIXES[collection]}-${chart.entity}-BLOCK-${info[side].last}`);
          if (info[side].last !== null && canonical(block?.data?.supply) !== canonical(document.data?.supply)) {
            addUnexplained({ kind: 'chart-sample', collection, id, reason: `both databases hold a closed hour whose supply is not the ${side} writer's last sample's at ${info[side].last}` });
            return;
          }
        }
      }
    };
    const CHART_PRICE_PATH = { assetSnapshots: 'priceUSD', orderBookSnapshots: 'price' };
    // The writer queries orders in timestamp order with stable ties. Keep only prices in the
    // union of compared samples' windows and the lifetime last rewrite height for each book.
    const ordersOf = new Map(), lastOrderRewriteOf = new Map();
    let orderBytes = 0;
    const orderHistory = { indexEntriesRead: 0, versionsInSampleWindows: 0, retainedVersionBytes: 0 };
    const notes = {};
    const invalidOrders = new Set();
    const rememberInvalidOrder = id => {
      if (invalidOrders.has(id)) return false;
      retain(64 + id.length * 2);
      invalidOrders.add(id);
      return true;
    };
    const orderForAnalytics = id => privateSide.document('orderBookOrders', id, undefined, error => {
      if (!rememberInvalidOrder(id)) return;
      addUnexplained({ kind: 'undecodable', side: 'private', collection: 'orderBookOrders', id,
        reason: `the indexed order used for book analytics does not decode: ${error.message}` });
    });
    const loadOrders = async (bookId, ranges) => {
      await sortCooperatively(ranges, (left, right) => left[0] - right[0], cooperate, retain);
      let count = 0;
      for (const range of ranges) {
        await cooperate();
        const previous = ranges[count - 1];
        if (previous && range[0] <= previous[1]) previous[1] = Math.max(previous[1], range[1]);
        else ranges[count++] = range;
      }
      const before = ranges.length;
      ranges.length = count;
      retain(-(before - count) * 96);
      const prefix = ['x', 'orderBookOrders', 'o-t', bookId];
      const orders = [];
      const rewrites = [];
      let sorted = true;
      for (const row of privateReader.scan({ start: privateSide.key(prefix), end: privateSide.key([...prefix, Buffer.from([0xff])]), endInclusive: true })) {
        await cooperate();
        const parts = release.fromBufferKey(row.key);
        orderHistory.indexEntriesRead++;
        const order = orderForAnalytics(String(parts.at(-1)));
        const [dexId, base, quote] = String(order?.data?.orderBookId ?? '').split('-');
        if (!order || !dexId || !base || !quote) continue;
        const at = Number(order.data.timestamp ?? order.timestamp ?? 0), written = Number(order.blockHeight);
        const price = String(order.data.price ?? '0');
        if (String(order.data.status ?? '') !== 'Active' || !(decimalStringToScaled(price) > 0n)) {
          // A distinct stored order can supply one hidden placement price. Only four
          // final operands (two sides, high and low) can need such a witness.
          if (!rewrites.some((entry) => entry.id === order.id) && (rewrites.length < 4 || written > rewrites[3].written)) {
            const bytes = 64 + order.id.length * 2;
            retain(bytes);
            rewrites.push({ written, id: order.id, bytes });
            rewrites.sort((left, right) => right.written - left.written);
            if (rewrites.length > 4) retain(-rewrites.pop().bytes);
          }
        }
        let low = 0, high = count;
        while (low < high) {
          const middle = Math.floor((low + high) / 2);
          if (ranges[middle][1] < at) low = middle + 1;
          else high = middle;
        }
        if (low === count || ranges[low][0] > at) continue;
        if (orders.length && orders.at(-1)[0] > at) sorted = false;
        const bytes = 128 + price.length * 2;
        retain(bytes);
        orderBytes += bytes;
        orderHistory.versionsInSampleWindows++;
        orderHistory.retainedVersionBytes += bytes;
        orders.push([at, price, written]);
      }
      if (!sorted) await sortCooperatively(orders, (a, b) => a[0] - b[0], cooperate, retain);
      ordersOf.set(bookId, orders);
      lastOrderRewriteOf.set(bookId, rewrites.map(({ written }) => written));
      for (const entry of rewrites) retain(-entry.bytes);
      retain(bookId.length * 2 + 256);
      orderBytes += bookId.length * 2 + 256;
      bookIntervals.delete(bookId);
      retain(-(count * 96 + bookId.length * 2 + 128));
    };
    const ctx = { model, P, cooperate, retain, ids: release, lookup, blockTimestamp, rollingFlows, calendarProblem, networkWrites, sealWitness,
      knownFrom: Number(admissions.private?.prefix?.timestamp ?? Number.POSITIVE_INFINITY),
      note: (name) => { notes[name] = (notes[name] ?? 0) + 1; },
      liveCombos: () => liveCombos,
      diverged: () => divergedAt, comboStart,
      // Whether a refresh of that side provably held the calendar cache that completes this bucket (it sealed the row).
      owedSeal: (side, type, bucket) => owedSeals.has(`${side}:network-all-${type}-${bucket}`),
      narrow: (matched) => { if (matched.length) liveCombos = new Set(matched); else combosExhausted = true; },
      // The surviving combinations of restart histories under which each writer itself wrote a chart sample at this
      // height: the reference a serial sample after the databases diverged (it samples serially only, chain.ts:6272) or,
      // before they diverged, the row the clone held; the private writer a serial sample after the divergence that no
      // catch-up skipped, or a closing refresh (the session's, a restart's).
      sampleWriters: (height) => [...liveCombos].filter((combo) => {
        const histories = historiesIn(combo);
        const diverged = Math.min(...histories.map((history) => history.first));
        const serial = height % SNAPSHOT_INTERVAL_BLOCKS === 0;
        return (serial || height < diverged) && (histories.some((history) => history.closing === height) ||
          (serial && height >= diverged && !histories.some((history) => height >= history.first && height < history.closing)));
      }),
      // Whether, under this combination, the private refresh at P ran twice: a restart that backfilled nothing resampled
      // its tip P (S = P + 1, C = P; runStartupMaintenance, chain.ts:3767) after a refresh that had sampled at P itself (a
      // serial height, or another catch-up's closing block). The second refresh read what the first had published.
      resampledAtP: (combo) => {
        const histories = historiesIn(combo);
        const restart = histories.find((history) => !history.exact && history.closing === P && history.first === P + 1);
        return Boolean(restart) && (P % SNAPSHOT_INTERVAL_BLOCKS === 0 || histories.some((history) => history !== restart && history.closing === P));
      },
      exclude: () => { combosExhausted = true; },
      // The surviving histories under which both writers sampled this block themselves, each with its own optional reads:
      // a serial height after the databases diverged that the private writer did not skip, or a closing refresh of the
      // private writer (which may resample the tip both share).
      independentCombos: (height) => [...liveCombos].filter((combo) =>
        (height >= comboStart(combo) && height % SNAPSHOT_INTERVAL_BLOCKS === 0 && !comboSkips(combo, height)) ||
        (height >= comboStart(combo) - 1 && comboClosings(combo).includes(height))),
      bookOrders: (bookId) => ordersOf.get(bookId) ?? [],
      lastOrderRewrite: (bookId) => lastOrderRewriteOf.get(bookId)?.[0],
      orderRewrites: (bookId) => lastOrderRewriteOf.get(bookId) ?? [],
      parseWorkerStatus: (document) => release.parsePersistedWorkerStatus(document),
      sampleInfo: (collection, entityId, type, bucket) => lastSamples.get(`${collection}\u0000${entityId}\u0000${type}\u0000${bucket}`),
      blockSample: (side, collection, entityId, height) => lookup(side, collection, `${CHART_PREFIXES[collection]}-${entityId}-BLOCK-${height}`),
      earlierSampleToday: (side, collection, entityId) => dayInfo.get(`${collection}\u0000${entityId}`)?.[side] ?? null,
      // The prices the refresh at P may have compared each open with (classifyDerived requires one to explain both sides).
      priceCandidates: (collection, entityId, document) => {
        const chartCollection = collection === 'assets' ? 'assetSnapshots' : 'orderBookSnapshots';
        let sampled = null;
        for (const side of ['reference', 'private']) {
          const row = lookup(side, chartCollection, `${CHART_PREFIXES[chartCollection]}-${entityId}-BLOCK-${P}`);
          const close = row?.data?.[CHART_PRICE_PATH[chartCollection]]?.close;
          if (typeof close === 'string') { sampled = { price: close, source: `the ${side} BLOCK sample at P` }; break; }
        }
        const viable = viablePrices(collection, entityId, document);
        if (!sampled) return viable;
        // One refresh wrote the core and the sample at P: the sampled close must be a price the stored row admits.
        return viable.some((candidate) => candidate.price === sampled.price) ? [sampled] : [];
      } };
    /** One combination's histories: the session's own, and the one it takes for each restart window. */
    const historiesIn = (combo) => windows.map((window, index) => (window.exact ? { first: window.firstBlock, closing: window.lastBlock, exact: true }
      : combos[combo]?.[index] ?? null)).filter(Boolean);
    const viablePrices = (collection, entityId, document) => {
        const data = document?.data ?? {};
        if (collection === 'assets') {
          // priceUSD is priceUSDExact (scaledToString(price, 18)) or, without it, the 8-decimal price (createAssetDocuments :11144).
          return [{ price: data.priceUSDExact === null || data.priceUSDExact === undefined ? String(data.priceUSD) : truncate8(String(data.priceUSDExact)),
            source: 'the asset price at P' }];
        }
        // Without an exact price the book stored its price itself. Levels exist only for a book in Trade status; with them
        // the exact price is the levels' (whose 8-decimal truncation is the price). Without them the exact price is the
        // last fill's (the latest positive deal of lastDeals, :11956) and the price the DAY aggregate's close: the day's
        // latest order (buildAnalytics :11046-:11080).
        if (data.priceExact === null || data.priceExact === undefined) return [{ price: String(data.price), source: 'the book price at P' }];
        let deals = [];
        try { deals = JSON.parse(String(data.lastDeals ?? '[]')); } catch { deals = []; }
        const lastFill = (Array.isArray(deals) ? deals : []).filter((deal) => decimalStringToScaled(String(deal?.price ?? '0')) > 0n)
          .reduce((latest, deal) => (!latest || deal.timestamp > latest.timestamp ? deal : latest), undefined);
        const candidates = data.status === 'Trade' ? [{ price: truncate8(String(data.priceExact)), source: 'the best levels at P' }] : [];
        if (lastFill && String(lastFill.price) === String(data.priceExact)) {
          candidates.push({ price: latestOrderPrice(entityId, Number(document.timestamp)), source: 'the latest order of the day before P' });
        }
        return candidates;
    };
    /** The DAY aggregate close of a book: its latest order in the 86,400 s up to the timestamp, else 0. */
    const latestOrderPrice = (bookId, timestamp) => {
      const prefix = ['x', 'orderBookOrders', 'o-t', bookId];
      const page = privateReader.page({ start: privateSide.key(prefix), end: privateSide.key([...prefix, Buffer.from([0xff])]), endInclusive: true,
        reverse: true, limit: 64 });
      for (const row of page.rows) {
        const parts = release.fromBufferKey(row.key);
        const order = orderForAnalytics(String(parts[parts.length - 1]));
        if (!order) continue;
        const at = Number(order?.data?.timestamp ?? order?.timestamp ?? 0);
        if (at > timestamp) continue;
        return at >= timestamp - 86_400 ? String(order.data.price ?? '0') : '0';
      }
      return '0';
    };

    const groupOf = (collection, id) => {
      switch (collection) {
        case 'networkSnapshots':
          return id.startsWith('block-') ? 'networkBlockRows' : id.startsWith('network-all-') ? 'networkAggregateRows' : 'networkSnapshots:other';
        case 'assetSnapshots': case 'poolSnapshots': case 'orderBookSnapshots': {
          const type = chartTypeOf(id);
          return type ? `${collection}:${type}` : `${collection}:other`;
        }
        case 'updatesStreams':
          if (id === 'chainState' || id === 'chainIdentity') return id;
          if (id === release.STATS_CURSOR_ID) return 'statsCursor';
          if (id === release.STATS_ADMISSION_ID) return 'statsAdmission';
          if (id === release.STATS_VOLUME_REPAIR_ID) return 'statsVolumeRepair';
          if (id === release.STATS_RECONCILIATION_ID) return 'statsReconciliation';
          if (id === release.WORKER_STATUS_DOCUMENT_ID) return 'workerStatus';
          if (id === 'hourlyHistoryTargets-v1') return 'hourlyHistoryTargets';
          if (CORE_STREAMS.has(id)) return 'coreStreams';
          if (id === release.TONSWAP_COVERAGE_ID) return 'tonswapCoverage';
          if (release.isHistoryWireAlias(id)) return 'historyWireAliases';
          return 'updatesStreams:other';
        default:
          return collection;
      }
    };
    // The Stats write scope (stats-recovery.ts:202, :215): admitted-prefix history and BLOCK rows are never rewritten.
    const prefixBlock = admissions.private?.prefix?.block ?? Number.POSITIVE_INFINITY;
    const marketSnapshots = marketSnapshotTracker({ sides, cooperate, trackedBucket, blockTimestamp, windowsFrom, prefixBlock, retain, problem: (side, id, reason) => {
      addUnexplained({ kind: 'chart-sample', side, collection: 'marketSnapshots', id, reason });
      combosExhausted = true;
    } });
    const PREFIX_GUARDED = new Set(['historyCalls', 'historyElements', 'accountTransactions', 'accountTrades', 'vaultEvents']);
    const writable = (collection, id, document) => {
      // A wire alias is written only with its history row (stats-recovery.ts:230), so the row's prefix guard applies to it.
      if (collection === 'updatesStreams' && release.isHistoryWireAlias(id)) {
        return Number.isSafeInteger(document?.blockHeight) && document.blockHeight > prefixBlock;
      }
      if (collection === 'updatesStreams') return WRITE_STREAMS.has(id);
      if (!WRITE_COLLECTIONS.has(collection)) return false;
      const guarded = PREFIX_GUARDED.has(collection) || (collection === 'networkSnapshots' && document?.data?.type === 'BLOCK');
      return !guarded || (Number.isSafeInteger(document?.blockHeight) && document.blockHeight > prefixBlock);
    };

    const leafPaths = (value, prefix, out = []) => {
      if (value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Uint8Array)) {
        for (const key of Object.keys(value)) leafPaths(value[key], prefix ? `${prefix}.${key}` : key, out);
      } else out.push(prefix);
      return out;
    };
    const record = (windowName, family, state, bucket, type, fields, id) => {
      const byWindow = (measurement[windowName] ??= {});
      if (!byWindow[family]) retain(1_024);
      const entry = (byWindow[family] ??= { rows: 0, onlyReference: 0, onlyPrivate: 0, differing: 0, buckets: new Map(), bucketsOmitted: 0,
        rowsInOmittedBuckets: 0, fields: new Map(), examples: [] });
      entry.rows += 1;
      entry[state] += 1;
      if (bucket !== undefined) {
        // At most BUCKET_LIMIT buckets are itemized per family; rows of later buckets are counted only.
        let bucketEntry = entry.buckets.get(bucket);
        if (!bucketEntry && entry.buckets.size < BUCKET_LIMIT) {
          bucketEntry = { onlyReference: 0, onlyPrivate: 0, differing: 0 };
          entry.buckets.set(bucket, bucketEntry);
          retain(128);
        }
        if (bucketEntry) bucketEntry[state] += 1;
        else entry.rowsInOmittedBuckets += 1;
        entry.bucketType = type;
      }
      for (const diff of fields) {
        const key = pathPattern(diff.path);
        if (!entry.fields.has(key)) {
          if (entry.fields.size >= 4_096) continue;
          retain(256 + key.length * 2);
        }
        const field = entry.fields.get(key) ?? { missingInPrivate: 0, missingInReference: 0, differs: 0 };
        if (diff.missing === 'private') field.missingInPrivate += 1;
        else if (diff.missing === 'reference') field.missingInReference += 1;
        else field.differs += 1;
        entry.fields.set(key, field);
      }
      if (entry.examples.length < 20) entry.examples.push({ id, state, ...(fields.length ? { fields: renderDiffs(fields) } : {}) });
    };
    const measure = (classification, id, privateDoc, referenceDoc, diffs) => {
      const state = !privateDoc ? 'onlyReference' : !referenceDoc ? 'onlyPrivate' : 'differing';
      if (classification.rule === 'dailyOpen') {
        for (const item of classification.derived) record(item.windows, item.family, 'differing', undefined, undefined, diffs.filter((diff) => diff.path === item.path), id);
        return;
      }
      // A one-sided row lacks every field of the row that exists.
      const fields = state === 'differing' ? diffs : leafPaths(privateDoc ?? referenceDoc, '').map((path) => ({ path,
        missing: privateDoc ? 'reference' : 'private' }));
      record(classification.window, classification.family, state, classification.bucket, classification.type, fields, id);
    };

    const indexKeyMap = (document) => {
      const keys = new Map();
      if (!document) return keys;
      for (const key of release.rocksCompactIndexKeysForDocument(document)) keys.set(hex(Buffer.from(release.toBufferKey(key))), key);
      return keys;
    };
    /**
     * The index entries of a differing document must be exactly its own version's entries in each database; the
     * entries only one version has are the only index keys that may differ, and each counted one moves its prefix count.
     */
    const checkDocumentIndexes = (collection, id, privateDoc, referenceDoc) => {
      const expected = { private: indexKeyMap(privateDoc), reference: indexKeyMap(referenceDoc) };
      const all = new Map([...expected.private, ...expected.reference]);
      const mismatches = [];
      for (const [keyHex, parts] of all) {
        const key = Buffer.from(keyHex, 'hex');
        for (const side of sides) {
          const value = side.reader.get(key);
          let present = false;
          try { present = value !== null && release.unpack(value) === 1; } catch { /* malformed stored index value */ }
          const wanted = expected[side.name].has(keyHex);
          consistency.differingDocumentIndexKeys.keysChecked += 1;
          if (present !== wanted || (value !== null && !present)) {
            mismatches.push({ side: side.name, key: preview(parts), expected: wanted, present: value !== null });
          }
        }
        const countParts = countKeyParts(parts);
        if (countParts) {
          const countHex = hex(Buffer.from(release.toBufferKey(countParts)));
          const delta = (expected.private.has(keyHex) ? 1 : 0) - (expected.reference.has(keyHex) ? 1 : 0);
          if (delta) {
            const entry = expectedCountDelta.get(countHex) ?? { parts: countParts, delta: 0, documents: [], own: { private: 0, reference: 0 } };
            if (!expectedCountDelta.has(countHex)) retain(countHex.length * 2 + 200);
            entry.delta += delta;
            entry.own[delta > 0 ? 'private' : 'reference'] += 1;
            if (entry.documents.length < 8) {
              const identity = `${collection}/${id}`;
              retain(identity.length * 2 + 32);
              entry.documents.push(identity);
            }
            expectedCountDelta.set(countHex, entry);
          }
        }
      }
      consistency.differingDocumentIndexKeys.documents += 1;
      if (mismatches.length) {
        consistency.differingDocumentIndexKeys.mismatches += mismatches.length;
        addUnexplained({ kind: 'index-inconsistent', collection, id, reason: 'index entries do not match the stored document', mismatches: mismatches.slice(0, 20) });
      }
      return !mismatches.length;
    };

    const settle = (collection, id, privateDoc, referenceDoc, diffs, classification) => {
      const counter = bump(documents, collection), groupCounter = bump(groups, groupOf(collection, id));
      const { states, key } = differenceSlot(collection, id, parseChartId(collection, id));
      if (classification.verdict === 'allowlisted') states.set(key, states.get(key) | ALLOWED);
      if (classification.verdict === 'allowlisted') {
        counter.allowlisted += 1; groupCounter.allowlisted += 1; allowlisted.total += 1;
        for (const family of classification.rule === 'dailyOpen' ? classification.derived.map((item) => item.family) : [classification.family]) {
          allowlisted.byFamily[family] = (allowlisted.byFamily[family] ?? 0) + 1;
        }
        if (allowlisted.examples.length < DETAIL_LIMIT) {
          allowlisted.examples.push({ collection, id, family: classification.family, rule: classification.rule, window: classification.window,
            state: !privateDoc ? 'onlyReference' : !referenceDoc ? 'onlyPrivate' : 'differing', fields: renderDiffs(diffs),
            ...(classification.derived ? { derived: classification.derived.map(({ path, evidence }) => ({ path, evidence })) } : {}),
            ...(classification.uncertain ? { uncertain: true } : {}), ...(classification.seal ? { seal: true } : {}),
            ...(classification.denominationUnavailable ? { denominationUnavailable: true } : {}) });
        }
        if (classification.uncertain) allowlisted.uncertain = (allowlisted.uncertain ?? 0) + 1;
        if (SAMPLE_RULES.has(classification.rule)) measure(classification, id, privateDoc, referenceDoc, diffs);
        else {
          const run = ((measurement.run ??= {})[classification.family] ??= { documents: 0, fields: {} });
          run.documents += 1;
          for (const diff of diffs) run.fields[diff.path] = (run.fields[diff.path] ?? 0) + 1;
        }
      } else {
        counter.unexplained += 1; groupCounter.unexplained += 1;
        if (!privateDoc || !referenceDoc) oneSidedUnexplained[collection] = (oneSidedUnexplained[collection] ?? 0) + 1;
        if (classification.sealConflict) {
          const { side, window, conflict } = classification.sealConflict;
          addUnexplained({ kind: 'network-sample', side, collection, id: conflict.id,
            reason: `the ${window ? window.name + ' restart' : side + ' refresh'} sealed the retained calendars from its cache on, but left this completed bucket ${conflict.problem === 'is unsealed' ? 'unsealed' : 'with a row that ' + conflict.problem}` });
        }
        addUnexplained({ kind: 'document', collection, id, group: groupOf(collection, id), reason: classification.reason, family: classification.family,
          state: !privateDoc ? 'onlyReference' : !referenceDoc ? 'onlyPrivate' : 'differing', fields: renderDiffs(diffs),
          ...(classification.disallowed ? { disallowed: renderDiffs(classification.disallowed) } : {}),
          ...(classification.evidence ? { evidence: classification.evidence } : {}), ...(classification.opens ? { opens: classification.opens } : {}),
          ...(classification.stored !== undefined ? { stored: classification.stored } : {}) });
      }
    };

    const handleDocument = (collection, id, privateValue, referenceValue, chartRows) => {
      const counter = bump(documents, collection), groupCounter = bump(groups, groupOf(collection, id));
      let privateDoc = null, referenceDoc = null;
      try {
        if (privateValue) privateDoc = chartRows?.private ?? privateSide.decode(collection, id, privateValue);
        if (referenceValue) referenceDoc = chartRows?.reference ?? referenceSide.decode(collection, id, referenceValue);
      } catch (error) {
        counter.unexplained += 1; groupCounter.unexplained += 1;
        addUnexplained({ kind: 'undecodable', collection, id, reason: error instanceof Error ? error.message : String(error) });
        return;
      }
      if (privateDoc && referenceDoc && canonical(privateDoc) === canonical(referenceDoc)) {
        if (!writable(collection, id, privateDoc)) {
          // Retained evidence no writer of this release touches must keep its exact bytes.
          counter.unexplained += 1; groupCounter.unexplained += 1;
          addUnexplained({ kind: 'immutable-reencoded', collection, id, reason: 'a row outside the Stats write scope was re-encoded' });
          return;
        }
        // A per-block row written before the databases diverged is the clone's, unchanged: it keeps its bytes. The writers
        // diverged after the windows' earliest parent; rows between it and the divergence are decided once that is known.
        // So does a chart row (a sample's row is written at its block; a time row by the sample or hourly close at its
        // height) and a history wire alias (written with its history row).
        const chartSample = CHART_COLLECTIONS.has(collection);
        const aggregateRow = collection === 'networkSnapshots' ? parseNetworkAggregateId(id) : null;
        // Comparing field order is meaningful only for the compact payload: decoding restores id and
        // positions from the envelope. Encoding both normalized rows in one format removes that artifact.
        // writerBytes reuses one encoder buffer, so preserve the first result before encoding the second.
        const sameLayout = (left, right) => Buffer.from(release.writerBytes(left, 2)).equals(release.writerBytes(right, 2));
        const differentOrder = !sameLayout(privateDoc, referenceDoc);
        if (WINDOW_HISTORY_COLLECTIONS.has(collection) || (collection === 'networkSnapshots' && privateDoc.data?.type === 'BLOCK') || chartSample ||
            (collection === 'updatesStreams' && (release.isHistoryWireAlias(id) || id === 'hourlyHistoryTargets-v1'))) {
          if (!(privateDoc.blockHeight > windowsFrom)) {
            counter.unexplained += 1; groupCounter.unexplained += 1;
            addUnexplained({ kind: 'immutable-reencoded', collection, id, reason: 'a per-block row the clone held was re-encoded' });
            return;
          }
          retain(collection.length + id.length + 64);
          const closedHour = collection === 'assetSnapshots' && privateDoc.data.closeEvidence && parseChartId(collection, id)?.type === 'HOUR';
          let closeInputs;
          if (differentOrder && closedHour && Object.hasOwn(privateDoc.data, 'supply') &&
              JSON.stringify(privateDoc.data.closeEvidence) === JSON.stringify(referenceDoc.data.closeEvidence)) {
            // A finalized close spreads the last sample. Only a freshly sampled body compared with a
            // common inherited body can preserve different input field orders for identical contents.
            const bucket = parseChartId(collection, id).bucket;
            closeInputs = [lastSampleIn(entity.samples.private, bucket, SNAPSHOT_WINDOW_SECONDS.HOUR)?.[0] ?? -Infinity,
              lastSampleIn(entity.samples.reference, bucket, SNAPSHOT_WINDOW_SECONDS.HOUR)?.[0] ?? -Infinity];
          }
          reencodedHistory.push({ collection, id, height: privateDoc.blockHeight, chartSample, fixedOrderDiffers: differentOrder, closeInputs });
        } else if (aggregateRow) {
          // A network row keeps the height of its last sample or flush when a later refresh seals its calendar: it is
          // decided once the restart histories are known, by that write and by the seals that can have followed it.
          retain(id.length + 96);
          const withoutCalendar = (row) => {
            const { calendarFlows, ...data } = row.data;
            return { ...row, data };
          };
          const sealPosition = (row) => {
            const keys = Object.keys(row.data).filter(field => field !== 'id' && field !== 'timestamp' && field !== 'blockHeight');
            return keys[keys.indexOf('fees') + 1] === 'calendarFlows' || keys.at(-1) === 'calendarFlows';
          };
          reencodedNetwork.push({ differentOrder, sealPositions: sealPosition(privateDoc) && sealPosition(referenceDoc),
            otherFieldsDiffer: !sameLayout(withoutCalendar(privateDoc), withoutCalendar(referenceDoc)), id, type: aggregateRow.type, bucket: aggregateRow.bucket, height: privateDoc.blockHeight,
            sealed: privateDoc.data?.calendarFlows?.complete === true,
            sealBytes: Object.fromEntries([[privateSide, privateDoc, privateValue], [referenceSide, referenceDoc, referenceValue]].map(([side, row, value]) => {
              const flows = row.data.calendarFlows;
              if (!flows?.complete) return [side.name, false];
              // serializeNetworkCalendarBucket, then restrictStatsRecoveryWrites: a seal's exact field order.
              const calendarFlows = Object.fromEntries(['version', 'bucketStart', 'bucketEnd', 'throughBlock', 'throughTimestamp', 'complete',
                'accounts', 'transactions', 'fees', 'volumeUSD', 'swaps', 'bridgeIncomingTransactions', 'bridgeOutgoingTransactions',
                'accountCountAvailable'].map((field) => [field, flows[field]]));
              return [side.name, release.writerBytes({ ...row, data: { ...row.data, calendarFlows } }, side.formatVersion).equals(value)];
            })) });
        } else if (collection === 'updatesStreams' && id === release.WORKER_STATUS_DOCUMENT_ID && differentOrder) {
          counter.unexplained += 1; groupCounter.unexplained += 1;
          addUnexplained({ kind: 'writer-field-order', collection, id, reason: 'the worker heartbeat constructor cannot write the same status in this field order' });
          return;
        } else if (Number.isSafeInteger(privateDoc.blockHeight) && !(collection === 'updatesStreams' && id === release.WORKER_STATUS_DOCUMENT_ID)) {
          // Every other document is versioned by the block that last wrote it (the worker heartbeat by its wall clock):
          // one the clone held, which no later block rewrote, keeps its bytes.
          if (!(privateDoc.blockHeight > windowsFrom)) {
            counter.unexplained += 1; groupCounter.unexplained += 1;
            addUnexplained({ kind: 'immutable-reencoded', collection, id, reason: 'a block-versioned row the clone held was re-encoded' });
            return;
          }
          retain(collection.length + id.length + 64);
          // A projection a refresh writes with its samples (the core rows and streams, markets and positions:
          // chain.ts:9591-:9599) is also rewritten by a closing refresh that resamples its own tip.
          reencodedHistory.push({ collection, id, height: privateDoc.blockHeight, fixedOrderDiffers: differentOrder,
            chartSample: REFRESH_COLLECTIONS.has(collection) || (collection === 'updatesStreams' && CORE_STREAMS.has(id)) });
        }
        // Each side's own copy is decoded: the row is bound to its block and checked for its index entries on both.
        inspectSuffixDocument(collection, id, privateDoc, sides);
        // Mark the at most two invalid-byte observations for this row if it is initially counted as encoding-only.
        for (let i = invalidEncodings.length - 1; i >= 0 && invalidEncodings[i].collection === collection && invalidEncodings[i].id === id; i--) {
          invalidEncodings[i].encodingOnly = true;
        }
        counter.encodingOnly += 1; groupCounter.encodingOnly += 1; encoding.total += 1;
        encoding.byCollection[collection] = (encoding.byCollection[collection] ?? 0) + 1;
        const kind = canonical(release.unpack(privateValue)) === canonical(release.unpack(referenceValue)) ? 'messagepack' : 'envelope';
        if (encoding.examples.length < DETAIL_LIMIT) encoding.examples.push({ collection, id, kind, privateBytes: privateValue.length, referenceBytes: referenceValue.length });
        return;
      }
      // Differing versions get their forward index check together below. Bind their suffix history and projections
      // on the side that actually stores each version as well.
      for (const [side, document] of [[privateSide, privateDoc], [referenceSide, referenceDoc]]) {
        if (document) inspectSuffixDocument(collection, id, document, [side], true);
      }
      if (!privateDoc) { counter.onlyReference += 1; groupCounter.onlyReference += 1; }
      if (!referenceDoc) { counter.onlyPrivate += 1; groupCounter.onlyPrivate += 1; }
      const diffs = privateDoc && referenceDoc ? diffPaths(privateDoc, referenceDoc) : [];
      const chart = CHART_COLLECTIONS.has(collection) ? parseChartId(collection, id) : null;
      const aggregate = collection === 'networkSnapshots' ? parseNetworkAggregateId(id) : null;
      const isMarker = collection === 'updatesStreams' && id === release.STATS_RECONCILIATION_ID;
      const consistent = checkDocumentIndexes(collection, id, privateDoc, referenceDoc);
      const flags = (consistent ? CONSISTENT : 0) | (privateDoc ? PRIVATE : 0) | (referenceDoc ? REFERENCE : 0);
      const { states, key, group } = differenceSlot(collection, id, chart, true);
      states.set(key, flags);
      retain(group ? 64 : key.length * 2 + 96);
      if (chart || aggregate || isMarker || collection === 'assets' || collection === 'orderBooks') {
        if (chart) deferChart(group, chart.bucket);
        else deferRow({ collection, id, flags, aggregate, isMarker });
        if (chart?.type === 'BLOCK' && (!privateDoc || !referenceDoc)) {
          const heights = blockEvidence[privateDoc ? 'privateOnly' : 'referenceOnly'];
          if (!heights.has(chart.bucket)) { heights.add(chart.bucket); retain(48); }
        }
        return;
      }
      const classification = collection === 'updatesStreams' && (id === release.WORKER_STATUS_DOCUMENT_ID || id === 'chainState')
        ? classifyBookkeeping(ctx, id, privateDoc, referenceDoc, diffs)
        : { verdict: 'unexplained', reason: collection === 'networkSnapshots' && id.startsWith('block-') ? 'network BLOCK row differs'
          : privateDoc && referenceDoc ? 'document differs' : 'document exists on one side only' };
      settle(collection, id, privateDoc, referenceDoc, diffs, classification);
    };

    /**
     * A canonical block's hash for the history written in it: its BLOCK row's account-creation marker (the marker chain
     * is walked from the pinned prefix's end to P). The rows are read once each, through a small bounded cache.
     */
    const blockHashCache = new Map();
    let hashBytes = 0;
    const canonicalHashOf = (height) => {
      if (blockHashCache.has(height)) return blockHashCache.get(height);
      const row = privateSide.document('networkSnapshots', `block-${height}`);
      const hash = row?.data?.type === 'BLOCK' && row.blockHeight === height ? row.data?.accountCreationEvents?.blockHash : undefined;
      const value = typeof hash === 'string' && release.isNonzeroCanonicalSubstrateHash(hash) ? hash : null;
      if (blockHashCache.size >= 16_384) {
        blockHashCache.clear(); retain(-hashBytes); hashBytes = 0;
      }
      const bytes = 64 + 2 * (value?.length ?? 0);
      retain(bytes); hashBytes += bytes;
      blockHashCache.set(height, value);
      return value;
    };
    const suffixChecks = { documents: 0, historyRowsBound: 0, projectionsChecked: 0, indexKeysChecked: 0, reverseIndexKeysChecked: 0, indexMismatches: 0 };
    /**
     * A block-transaction history row written from the windows on is the row of its block: the block's height, its
     * timestamp (every history document is stamped with its block's; createHistoryElementDocument chain.ts:8328,
     * :8469, :8896, :8947) and, where the row names one (a history element always does), its canonical hash.
     */
    const suffixHistoryProblem = (collection, row) => {
      const height = row.blockHeight, data = row.data ?? {};
      const block = blockRow(height);
      if (!block) return `is stamped at block ${height}, which has no BLOCK row`;
      if (row.timestamp !== block.timestamp) return `is stamped ${preview(row.timestamp)}, but its block ${height} at ${block.timestamp}`;
      if (data.blockHeight !== undefined && data.blockHeight !== height) return `names block ${preview(data.blockHeight)}, but is stamped at ${height}`;
      if (collection === 'historyElements' && data.timestamp !== row.timestamp) return `names the time ${preview(data.timestamp)}, but its block ${height} is at ${block.timestamp}`;
      if (data.blockHash !== undefined || collection === 'historyElements') {
        const expected = canonicalHashOf(height);
        if (!expected) return `cannot be bound to its block ${height}: the BLOCK row carries no canonical hash`;
        if (typeof data.blockHash !== 'string' || data.blockHash.toLowerCase() !== expected) return `names the block hash ${preview(data.blockHash)}, but its block ${height} is ${expected}`;
      }
      return null;
    };
    // Parent lookup and projection construction use only the retained source fields. A missing/damaged counterpart
    // cannot supply a link. The stream separately reports its own decode error and every native failure propagates.
    const linkedDocument = (side, collection, id) => {
      if (typeof id !== 'string' || !id) return null;
      try { return side.document(collection, id); } catch (error) { if (isReadFailure(error) || error instanceof ComparisonError) throw error; return null; }
    };
    const checkHistoryLinks = (side, row) => {
      const { collection, id, data } = row;
      const problem = (reason) => addUnexplained({ kind: 'history-link', side: side.name, collection, id, reason });
      if (collection === 'historyElements') {
        let projections;
        try { projections = accountTransactionsFor(release, row); } catch (error) {
          problem(`cannot build the account transaction projections of this history: ${error.message}`); return;
        }
        for (const expected of projections) {
          suffixChecks.projectionsChecked += 1;
          const stored = linkedDocument(side, expected.collection, expected.id);
          if (canonical(stored) !== canonical(expected)) problem(`the mandatory account projection ${expected.id} is missing or differs from its history`);
          const account = linkedDocument(side, 'accounts', expected.data.accountId);
          if (!(account?.blockHeight >= row.blockHeight)) {
            problem(`the participating account ${expected.data.accountId} has no account state at or after its transaction`);
          } else if (account.blockHeight === row.blockHeight) {
            // Only fallback IDs retain an extrinsic index (chain.ts:6014). Hash IDs in one block do not prove order.
            const latest = String(account.data.latestHistoryElementId).split('-'), current = row.id.split('-');
            if (latest.length === 2 && current.length === 2 && latest[0] === String(row.blockHeight) && current[0] === latest[0] &&
                /^(0|[1-9][0-9]*)$/.test(current[1]) && /^(0|[1-9][0-9]*)$/.test(latest[1]) && BigInt(current[1]) > BigInt(latest[1])) {
              problem(`the participating account ${expected.data.accountId} names an earlier extrinsic of the same block`);
            }
          }
        }
      } else if (collection === 'accounts') {
        const latest = data.latestHistoryElementId;
        const parent = linkedDocument(side, 'historyElements', latest);
        if (data.latest_history_element_id !== latest || !parent || parent.blockHeight !== row.blockHeight || parent.timestamp !== row.timestamp) {
          problem('the latest history ids of the account do not identify a history element at its own height and timestamp');
        } else {
          let participant = false;
          try { participant = accountTransactionsFor(release, parent).some((expected) => expected.data.accountId === id); } catch { /* malformed history */ }
          if (!participant) problem('the account does not participate in its named latest history element');
        }
      } else if (collection === 'accountTransactions' || collection === 'historyCalls' || (collection === 'accountTrades' && Object.hasOwn(data, 'historyElementId'))) {
        const parent = linkedDocument(side, 'historyElements', data.historyElementId);
        if (!parent || parent.blockHeight !== row.blockHeight || parent.timestamp !== row.timestamp) {
          problem('the historyElementId does not identify a retained history element at the same height and timestamp');
        } else if (collection === 'historyCalls') {
          const prefix = parent.id + '-';
          if (!id.startsWith(prefix) || !/^(0|[1-9][0-9]*)$/.test(id.slice(prefix.length))) problem('the call key does not identify its history element and call index');
        } else if (collection === 'accountTransactions') {
          let agrees = false;
          try { agrees = accountTransactionsFor(release, parent).some((expected) => expected.id === id && canonical(expected) === canonical(row)); } catch { /* malformed source */ }
          if (!agrees) problem('the account transaction key or projection does not match its history element');
        }
      }
    };
    /** Every index entry the repository writes with a document (rocksdb.ts:1925) exists in each database holding it. */
    const missingIndexEntries = (document, holders) => {
      const mismatches = [];
      for (const parts of release.rocksCompactIndexKeysForDocument(document)) {
        const key = Buffer.from(release.toBufferKey(parts));
        for (const side of holders) {
          const value = side.reader.get(key);
          suffixChecks.indexKeysChecked += 1;
          let valid = false;
          try { valid = value !== null && release.unpack(value) === 1; } catch { /* malformed stored index value */ }
          if (!valid) mismatches.push({ side: side.name, key: preview(parts), expected: true, present: value !== null });
        }
      }
      return mismatches;
    };
    /**
     * A document written from the windows on (its envelope height after the windows' earliest parent) is decoded, bound to
     * its block and checked for its index entries, on each side that holds it: equal bytes are no evidence that the
     * row can be read, belongs to its block or is found by the queries (damage both databases share).
     */
    const inspectSuffixDocument = (collection, id, document, holders, indexesCheckedTogether = false) => {
      if (collection === 'updatesStreams' && id === release.WORKER_STATUS_DOCUMENT_ID) return; // stamped with its wall clock
      const height = document?.blockHeight;
      if (!Number.isSafeInteger(height) || height <= windowsFrom || height > P) return;
      suffixChecks.documents += 1;
      noteQualifiedInsertion(document, holders);
      if (collection === 'accounts' || WINDOW_HISTORY_COLLECTIONS.has(collection)) {
        for (const side of holders) checkHistoryLinks(side, document);
      }
      if (collection === 'assetSnapshots' && Object.hasOwn(document.data, 'closeEvidence') && parseChartId(collection, id)?.type !== 'HOUR') {
        hourlyCloses.claimsChecked += holders.length;
        addUnexplained({ kind: 'chart-sample', collection, id, reason: 'a finalized close is claimed outside an asset HOUR row' });
      }
      if (WINDOW_HISTORY_COLLECTIONS.has(collection)) {
        suffixChecks.historyRowsBound += 1;
        const problem = suffixHistoryProblem(collection, document);
        if (problem) addUnexplained({ kind: 'document', collection, id, group: groupOf(collection, id), reason: `a history row written from the windows on ${problem}` });
      }
      if (indexesCheckedTogether) return;
      const mismatches = missingIndexEntries(document, holders);
      if (mismatches.length) {
        suffixChecks.indexMismatches += mismatches.length;
        addUnexplained({ kind: 'index-inconsistent', collection, id, reason: 'a row written from the windows on lacks index entries of its stored document',
          mismatches: mismatches.slice(0, 20) });
      }
    };
    const invalidEncodings = [];
    const rejectedEncodings = new Set();
    const rejectEncoding = (collection, id, undecided = false) => {
      const key = `${collection}\u0000${id}`;
      if (rejectedEncodings.has(key)) return;
      rejectedEncodings.add(key);
      retain(collection.length + id.length + 64);
      const counter = bump(documents, collection), groupCounter = bump(groups, groupOf(collection, id));
      counter.encodingOnly -= 1; groupCounter.encodingOnly -= 1; encoding.total -= 1; encoding.byCollection[collection] -= 1;
      if (undecided) { countUndecided(counter); countUndecided(groupCounter); }
      else { counter.unexplained += 1; groupCounter.unexplained += 1; }
      encoding.examples = encoding.examples.filter((example) => example.collection !== collection || example.id !== id);
    };
    const invalidChartKeys = new Set();
    const invalidSampleHeights = { private: new Set(), reference: new Set() };
    const reencodedHistory = [];
    const reencodedNetwork = [];
    const retainedCloses = new Map();
    const coreRowProblems = { private: 0, reference: 0 };
    const seenNetwork = new Set();
    // Each side's full network rows from the windows on, by the refresh that wrote them (their height): whether that
    // refresh held its calendar cache shows in the calendar it gave them.
    const refreshRows = { private: new Map(), reference: new Map() };
    const lastEarlierCache = { private: -Infinity, reference: -Infinity };
    const cacheOf = { private: new Map(), reference: new Map() };
    const owedSeals = new Map();
    const calendarRows = { private: [], reference: [] };
    // A completed calendar used as seal evidence is the exact Stats projection of the BLOCK range. This also
    // applies to rows whose rolling and stock fields were last written before any of the named windows.
    const checkedSeals = { private: new Map(), reference: new Map() };
    const storedCalendarProblem = async (row, type, bucket, complete) => {
      const id = `network-all-${type}-${bucket}`;
      if (row?.data?.id !== id || row.data.type !== type || !Number.isSafeInteger(row.blockHeight) ||
          row.timestamp !== blockTimestamp(row.blockHeight) || row.data.timestamp !== row.timestamp ||
          row.timestamp < bucket || row.timestamp >= bucket + SNAPSHOT_WINDOW_SECONDS[type]) return 'does not match its key and write block';
      const flows = row.data.calendarFlows;
      if (flows?.complete !== complete) return complete ? 'is unsealed' : 'lacks an open calendar';
      // A calendar in the admitted prefix can match the writer's raw serializer before Stats normalization
      // (chain.ts:12219). Its numeric account count and the complete set of fields must match in that case.
      const legacy = admissions.private && flows.throughBlock + Number(complete) <= Math.min(prefixBlock, windowsFrom) &&
        !Object.hasOwn(flows, 'accountCountAvailable') && Number.isSafeInteger(flows.accounts) && flows.accounts >= 0;
      const bad = await calendarProblem(type, bucket, flows, row.blockHeight, legacy);
      return bad ? `has calendarFlows that ${bad}` : null;
    };
    const sealedCalendar = async (side, type, bucket) => {
      const id = `network-all-${type}-${bucket}`;
      if (checkedSeals[side].has(id)) return checkedSeals[side].get(id);
      const row = availableNetworkRow(side, id);
      if (!row) return null;
      const result = { problem: await storedCalendarProblem(row, type, bucket, true) };
      checkedSeals[side].set(id, result);
      retain(id.length + 96);
      return result;
    };
    const coreDocuments = { private: {}, reference: {} };
    const blockMarkerProblems = { private: 0, reference: 0 };
    /** Rows every comparison inspects even when their bytes are equal. */
    const inspect = async (collection, id, privateValue, referenceValue, identical, shared, chartRows) => {
      if (identical) {
        // Equal bytes: the row is decoded when its envelope cannot be read in place or names a block after the windows'
        // earliest parent. One that does not decode is a finding, not an identical row.
        const peeked = chartRows ? chartRows.private.blockHeight : peekEnvelopeHeight(privateValue);
        if (!Number.isSafeInteger(peeked) || peeked > windowsFrom) {
          let document;
          try { document = chartRows?.private ?? privateSide.decode(collection, id, privateValue); } catch (error) {
            bump(documents, collection).unexplained += 1; bump(groups, groupOf(collection, id)).unexplained += 1;
            addUnexplained({ kind: 'undecodable', collection, id, reason: `both databases hold a row that does not decode: ${error instanceof Error ? error.message : String(error)}` });
            if (collection === 'historyElements') {
              const time = peekEnvelope(privateValue)?.timestamp;
              if (!Number.isSafeInteger(time) || time >= economics.from) economicsEvidence.complete = false;
            }
            return;
          }
          inspectSuffixDocument(collection, id, document, sides);
        }
      }
      if (CORE_COLLECTIONS.has(collection) || (collection === 'updatesStreams' && CORE_STREAMS.has(id))) {
        for (const [side, value] of [[privateSide, privateValue], [referenceSide, referenceValue]]) {
          if (!value) continue;
          const document = chartRows?.[side.name] ?? side.decode(collection, id, value);
          if (document.blockHeight !== P) coreRowProblems[side.name] += 1;
          retain(256 + 2 * (collection.length + id.length));
          coreDigests[side.name].push({ key: `${collection}/${id}`, sha256: release.statsEvidenceDigest(document) });
          if (CORE_COLLECTIONS.has(collection)) {
            ((coreDocuments[side.name][collection] ??= new Map())).set(id, document);
            retain(value.length * 4 + 128);
          }
        }
        if ((collection === 'assets' || collection === 'orderBooks') && shared) {
          deferRow({ collection, id, sharedCore: true });
        }
      }
      if (collection === 'assets' && !shared) {
        coreVolumes.set(id, { day: 0n, week: 0n });
        retain(id.length * 2 + 192);
      }
      if (collection === 'updatesStreams' && id === release.STATS_RECONCILIATION_ID) {
        markers.private = privateValue && privateSide.decode(collection, id, privateValue);
        markers.reference = referenceValue && referenceSide.decode(collection, id, referenceValue);
      }
      if (collection === 'historyElements' && economics.count) {
        // Any difference between these immutable inputs is independently unexplained.
        const value = privateValue ?? referenceValue, peeked = peekEnvelope(value);
        if (!Number.isSafeInteger(peeked?.timestamp) || peeked.timestamp >= economics.from) {
          try {
            await economics.history((privateValue ? privateSide : referenceSide).decode(collection, id, value));
          } catch (error) {
            if (isReadFailure(error) || error instanceof ComparisonError) throw error;
            economicsEvidence.complete = false;
            addUnexplained({ kind: 'chart-sample', collection, id, reason: `asset economics cannot replay this retained history input: ${error.message}` });
          }
        }
      }
      const alias = collection === 'updatesStreams' && release.isHistoryWireAlias(id);
      // The canonical height: the envelope's, or the decoded document's where the envelope carries none (a v2 envelope
      // keeps it in data.blockHeight; validation.ts:481). Every document is versioned by the block that wrote it, except
      // the worker heartbeat (its wall clock; status.ts:69): none lies beyond the checkpoint.
      const heights = [[privateSide, privateValue], [referenceSide, referenceValue]].filter(([, value]) => value).map(([side, value]) => {
        if (chartRows) return chartRows[side.name].blockHeight;
        const peeked = peekEnvelopeHeight(value);
        if (Number.isSafeInteger(peeked)) return peeked;
        try { return side.decode(collection, id, value)?.blockHeight; } catch { return undefined; }
      });
      // Preserve legacy encodings before the clone. A post-clone write uses this release's canonical
      // envelope, its configured compression and Kasumi's MessagePack record encoder.
      for (const [side, value] of [[privateSide, privateValue], [referenceSide, referenceValue]]) {
        if (!value || (identical && side === referenceSide)) continue;
        const height = chartRows ? chartRows[side.name].blockHeight : side.position(collection, id, value).height;
        if (!(height >= windowsFrom) || !Number.isSafeInteger(height)) continue;
        let row;
        try { row = chartRows?.[side.name] ?? side.decode(collection, id, value); } catch { continue; }
        const framing = release.writerBytes(row, side.formatVersion).equals(value);
        const fieldOrder = !shared && side === privateSide && !fixedLayoutMatches(release, collection, id, row.data);
        if (framing && !fieldOrder) continue;
        const flow = collection === 'networkSnapshots' && !STOCK_KEYS.some((field) => Object.hasOwn(row.data, field)) ? parseNetworkAggregateId(id) : null;
        invalidEncodings.push({ collection, id, side: side.name, height, identical, flow, fieldOrder });
        retain(collection.length + id.length + 96);
      }
      if (!(collection === 'updatesStreams' && id === release.WORKER_STATUS_DOCUMENT_ID) && heights.some((height) => Number.isSafeInteger(height) && height > P)) {
        addUnexplained({ kind: 'history-after-P', collection, id, reason: 'a block-transaction row is stamped after P' });
      }
      if (WINDOW_HISTORY_COLLECTIONS.has(collection) || (collection === 'networkSnapshots' && id.startsWith('block-')) || alias) {
        // A wire alias is written only with its history row, as historyWireAlias(row) (stats-recovery.ts:230): its source
        // must exist and give exactly this alias.
        if (alias) {
          for (const [side, value] of [[privateSide, privateValue], [referenceSide, referenceValue]]) {
            if (!value) continue;
            let stored = null, source = null, expected;
            try { stored = side.decode(collection, id, value); } catch { stored = null; }
            if (typeof stored?.data?.historyId === 'string') source = linkedDocument(side, 'historyElements', stored.data.historyId);
            try { expected = source ? release.historyWireAlias(source) : undefined; } catch { expected = undefined; }
            if (!expected || canonical(expected) !== canonical(stored)) {
              addUnexplained({ kind: 'document', side: side.name, collection, id, reason: `the ${side.name} history wire alias is not the alias its history row gives` });
            }
          }
        }
        if (WINDOW_HISTORY_COLLECTIONS.has(collection) && heights.some((height) => Number.isSafeInteger(height) && inWindow(height))) {
          const sample = privateValue ? privateSide.decode(collection, id, privateValue) : referenceSide.decode(collection, id, referenceValue);
          const variants = (windowHistory[collection] ??= { rows: 0, byVariant: {} });
          variants.rows += 1;
          const data = sample?.data ?? {};
          const variant = typeof data.module === 'string' || typeof data.method === 'string' ? `${data.module ?? ''}.${data.method ?? ''}`
            : typeof data.type === 'string' ? `type:${data.type}` : '*';
          const entry = (variants.byVariant[variant] ??= { private: 0, reference: 0, identical: 0 });
          if (privateValue) entry.private += 1;
          if (referenceValue) entry.reference += 1;
          if (identical) entry.identical += 1;
        }
        // A history row written from the windows on with a wire hash has exactly the alias that row gives, on each side; the
        // writer omits the field when the hash is the row's own id (stats-recovery.ts:233 rejects a field without an alias).
        if (collection === 'historyElements' && heights.some((height) => Number.isSafeInteger(height) && height > windowsFrom)) {
          for (const [side, value] of [[privateSide, privateValue], [referenceSide, referenceValue]]) {
            if (!value) continue;
            let row = null, expected;
            try { row = side.decode(collection, id, value); } catch { row = null; }
            if (!row || row.data?.historyWireHashV1 === undefined) continue;
            try { expected = release.historyWireAlias(row); } catch { expected = undefined; }
            const stored = expected ? side.document('updatesStreams', expected.id) : null;
            if (!expected || canonical(stored) !== canonical(expected)) {
              addUnexplained({ kind: 'document', side: side.name, collection, id, reason: `the ${side.name} history row lacks the wire alias it gives` });
            }
          }
        }
      }
      // The Stats write path clears every network row's account counts (stats-recovery.ts:222): a BLOCK row the writers
      // wrote from the windows on carries none (the admitted copy's seeded rows before them may).
      if (collection === 'networkSnapshots' && id.startsWith('block-')) {
        for (const [side, value] of [[privateSide, privateValue], [referenceSide, referenceValue]]) {
          if (!value) continue;
          const peeked = side.position(collection, id, value).height;
          if (!(Number.isSafeInteger(peeked) && peeked > prefixBlock && peeked > windowsFrom)) continue;
          let row = null;
          try { row = side.decode(collection, id, value); } catch { row = null; }
          if (row && (row.data?.accounts !== null || row.data?.accountCountAvailable !== false)) {
            addUnexplained({ kind: 'document', side: side.name, collection, id, reason: `the ${side.name} BLOCK row carries the account counts the Stats write path clears` });
          }
        }
      }
      if (collection === 'networkSnapshots' && id.startsWith('block-')) {
        const height = Number(id.slice(6));
        if (inWindow(height) || height === P) {
          if (inWindow(height)) {
            const entry = (windowHistory.networkBlockRows ??= { rows: 0, byVariant: { BLOCK: { private: 0, reference: 0, identical: 0 } } });
            entry.rows += 1;
            if (privateValue) entry.byVariant.BLOCK.private += 1;
            if (referenceValue) entry.byVariant.BLOCK.reference += 1;
            if (identical) entry.byVariant.BLOCK.identical += 1;
          }
          // Every BLOCK row of a window and of P carries this admission's account-creation marker.
          for (const [side, value] of [[privateSide, privateValue], [referenceSide, referenceValue]]) {
            const marker = value && side.decode(collection, id, value).data?.accountCreationEvents;
            if (!marker || marker.version !== 1 || marker.admissionDigest !== admissionDigest || !Number.isSafeInteger(marker.count) ||
                marker.count < 0 || !/^0x[0-9a-f]{64}$/.test(String(marker.blockHash)) || !/^0x[0-9a-f]{64}$/.test(String(marker.parentHash)) ||
                (height === P && marker.blockHash !== privateState.hash)) blockMarkerProblems[side.name] += 1;
          }
        }
      }
      // Network aggregate rows of buckets that meet a window: each side's row must be its own last write, so a row both
      // databases hold is checked as well (after the scan, once restart histories are known), and a bucket neither holds.
      if (collection === 'networkSnapshots' && id.startsWith('network-all-')) {
        const aggregate = parseNetworkAggregateId(id);
        const meets = Boolean(aggregate && trackedNetworkBucket(aggregate.bucket, SNAPSHOT_WINDOW_SECONDS[aggregate.type]));
        if (meets) {
          seenNetwork.add(id); retain(id.length * 2 + 64);
          if (shared) {
            deferRow({ collection, id, aggregate, identical: true });
          }
        }
        // A full row a refresh wrote from the windows on shows whether that refresh held its calendar cache: it then
        // carries the calendar of its bucket through its own block, until a later refresh completes it (chain.ts:12102).
        for (const [side, value] of [[privateSide, privateValue], [referenceSide, referenceValue]]) {
          const stamped = value && aggregate ? side.position(collection, id, value).height : undefined;
          if (!Number.isSafeInteger(stamped) || stamped <= lastEarlierCache[side.name]) continue;
          let row = null;
          try { row = side.decode(collection, id, value); } catch { row = null; }
          if (!row || !STOCK_KEYS.every((field) => row.data?.[field] !== undefined)) continue; // a flush is no refresh's row
          const flows = row.data.calendarFlows;
          if (stamped < windowsFrom) {
            if (flows?.complete === false && flows.throughBlock === stamped) lastEarlierCache[side.name] = stamped;
            continue;
          }
          const rowsAt = refreshRows[side.name].get(stamped) ?? [];
          if (!rowsAt.length) refreshRows[side.name].set(stamped, rowsAt);
          rowsAt.push({ id, type: aggregate.type, bucket: aggregate.bucket,
            calendar: flows === undefined ? 'none' : flows?.complete === false && flows.throughBlock === stamped ? 'open' : 'other' });
          retain(id.length + 128);
        }
        // Check the actual row when a cache-backed refresh or a candidate restart owes its seal.
        if (aggregate && (aggregate.type === 'HOUR' || aggregate.type === 'DAY') && aggregate.bucket >= sampleHorizon) {
          for (const [side, value] of [[privateSide, privateValue], [referenceSide, referenceValue]]) {
            if (!value) continue;
            calendarRows[side.name].push({ id, type: aggregate.type, bucket: aggregate.bucket });
            retain(id.length + 96);
          }
        }
      }
      // Every retained hourly close from the horizon on: the targets it names, from the earliest such close.
      if (collection === 'assetSnapshots' && chartTypeOf(id) === 'HOUR') {
        const chart = parseChartId(collection, id);
        if ((chart?.type === 'HOUR' && chart.bucket >= sampleHorizon) || heights.some((height) => height > windowsFrom)) {
          for (const side of sides) {
            const row = chartRows[side.name];
            if (!row?.data || !Object.hasOwn(row.data, 'closeEvidence')) continue;
            const height = row.blockHeight;
            if (height > windowsFrom || (chart?.type === 'HOUR' && chart.bucket >= firstClosingHour)) {
              hourlyCloses.claimsChecked += 1;
              const previous = Number.isSafeInteger(height) && height > windowsFrom && height <= P ? blockTimestamp(height - 1) : NaN;
              if (!hasCloseEvidence(row) || chart?.type !== 'HOUR' || chart.entity !== row.data.assetId || row.data.type !== 'HOUR' ||
                  !(previous >= chart.bucket && previous < chart.bucket + 3_600 && blockTimestamp(height) >= chart.bucket + 3_600)) {
                addUnexplained({ kind: 'chart-sample', side: side.name, collection, id,
                  reason: `the ${side.name} database claims a finalized close without adjacent finalized blocks bracketing its hour at its write height` });
              }
            }
            if (chart?.type === 'HOUR' && hasCloseEvidence(row) && typeof row.data.assetId === 'string' && !(retainedCloses.get(row.data.assetId) <= chart.bucket)) {
              if (!retainedCloses.has(row.data.assetId)) retain(row.data.assetId.length + 64);
              retainedCloses.set(row.data.assetId, chart.bucket);
            }
          }
        }
      }
      if (collection === 'assetSnapshots' && privateValue && referenceValue && chartTypeOf(id) === 'HOUR') {
        const chart = parseChartId(collection, id);
        const from = Math.min(...windows.map((window) => window.firstTimestamp)) - SNAPSHOT_WINDOW_SECONDS.HOUR;
        const to = Math.max(...windows.map((window) => window.lastTimestamp)) + SNAPSHOT_WINDOW_SECONDS.HOUR;
        if (chart?.type === 'HOUR' && chart.bucket >= from && chart.bucket <= to) {
          const { private: left, reference: right } = chartRows;
          hourlyCloses.rowsChecked += 1;
          if (hasCloseEvidence(left) && hasCloseEvidence(right)) {
            hourlyCloses.closedOnBoth += 1;
            if (canonical(hourlyCloseProjection(left)) === canonical(hourlyCloseProjection(right))) hourlyCloses.closeFieldsIdentical += 1;
          }
        }
      }
    };

    /**
     * The stocks of a refresh's full rows against the pools and books it sampled at that height: every pool is sampled,
     * so its active pools lie between those sampled with a positive liquidity and all of them, and its pool liquidity
     * (the truncated exact sum) at most n - 1 steps above their truncated sum; every book sampled with a positive
     * liquidity is active and inside the book liquidity, which, when those are all the active books, exceeds their sum
     * by at most k - 1 steps (summarizeExactPoolLiquidity :2545, :9536).
     */
    const STEP = 10_000_000_000n;
    const sampledStockProblem = (stock, refresh) => {
      const decimal = (text) => (/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(String(text)) ? decimalStringToScaled(String(text)) : null);
      const pool = decimal(stock.poolLiquidityUSD), book = decimal(stock.orderBookLiquidityUSD);
      if (pool === null || book === null) return 'reported malformed liquidity stocks';
      if (stock.activePools < refresh.poolsPositive || stock.activePools > refresh.pools || pool < refresh.poolLiquidity ||
          pool > refresh.poolLiquidity + BigInt(Math.max(0, refresh.pools - 1)) * STEP) {
        return `reported ${stock.activePools} active pools and pool liquidity ${stock.poolLiquidityUSD}, which its ${refresh.pools} sampled pools ` +
          `(${refresh.poolsPositive} with liquidity, ${scaledToString(refresh.poolLiquidity, 8)} in all) contradict`;
      }
      if (stock.activeOrderBooks < refresh.booksPositive || book < refresh.bookLiquidity || (book > 0n && stock.activeOrderBooks < 1) ||
          (stock.activeOrderBooks === refresh.booksPositive && book > refresh.bookLiquidity + BigInt(Math.max(0, refresh.booksPositive - 1)) * STEP)) {
        return `reported book liquidity ${stock.orderBookLiquidityUSD} with ${stock.activeOrderBooks} active books, which its sampled books ` +
          `(${refresh.booksPositive} with liquidity, ${scaledToString(refresh.bookLiquidity, 8)} in all) contradict`;
      }
      return null;
    };
    /** After the last document key: infer restart closing blocks, then classify the deferred documents. */
    const windowEvidence = {};
    const STOCK_KEYS = ['liquidityUSD', 'poolLiquidityUSD', 'orderBookLiquidityUSD', 'activePools', 'activeOrderBooks', 'listedAssets'];
    let scheduleUncertainty = null;
    const classifyDeferred = async () => {
      let processed = 0;
      for (const item of deferredRows()) {
        if (++processed % 256 === 0) await turn();
        if (processed % 4_096 === 0) memoryCheck('while classifying deferred documents');
        const { collection, id } = item;
        if (item.identical || item.sharedCore) {
          if (scheduleUncertainty) continue;
          let problem;
          try {
            const document = privateSide.document(collection, id);
            problem = item.sharedCore ? verifySharedDerived(ctx, collection, id, document) : await verifyIdenticalNetworkRow(ctx, id, document);
          } catch (error) {
            if (isReadFailure(error) || error instanceof ComparisonError) throw error;
            problem = `classification failed: ${error instanceof Error ? error.message : String(error)}`;
          }
          if (problem) addUnexplained({ kind: item.sharedCore ? 'derived' : 'network-sample', collection, id, reason: problem });
          // No history explains a network row that is unexplained: none survives.
          if (problem && !item.sharedCore) combosExhausted = true;
          continue;
        }
        const privateDoc = (item.flags & PRIVATE) ? privateSide.document(collection, id) : null;
        const referenceDoc = (item.flags & REFERENCE) ? referenceSide.document(collection, id) : null;
        const diffs = privateDoc && referenceDoc ? diffPaths(privateDoc, referenceDoc) : [];
        if (item.isMarker) { markers.differing = { privateDoc, referenceDoc, diffs }; continue; }
        let classification;
        try {
          classification = item.chart ? await classifyChart(ctx, collection, id, privateDoc, referenceDoc, diffs)
            : item.aggregate ? await classifyNetwork(ctx, id, privateDoc, referenceDoc, diffs)
              : classifyDerived(ctx, collection, id, privateDoc, referenceDoc, diffs);
        } catch (error) {
          if (isReadFailure(error) || error instanceof ComparisonError) throw error;
          classification = { verdict: 'unexplained', reason: `classification failed: ${error instanceof Error ? error.message : String(error)}` };
        }
        if (!classification && scheduleUncertainty) {
          const { states, key } = differenceSlot(collection, id, item.chart);
          states.set(key, states.get(key) | UNDECIDED);
          countUndecided(bump(documents, collection));
          countUndecided(bump(groups, groupOf(collection, id)));
          if (!privateDoc || !referenceDoc) unresolvedCollections.add(collection);
          continue;
        }
        // Rows of one sample height allowed to differ by one side's unavailable denomination: both writers sampled that
        // block themselves under the histories that survive.
        if (item.chart && classification.verdict === 'allowlisted' && privateDoc && referenceDoc && privateDoc.blockHeight === referenceDoc.blockHeight &&
            diffs.some((diff) => diff.path === 'data.denominator')) {
          const independent = ctx.independentCombos(privateDoc.blockHeight);
          if (independent.length) liveCombos = new Set(independent);
          else classification = { verdict: 'unexplained', family: classification.family,
            reason: 'the rows differ by an unavailable denomination, but under no surviving restart history did both writers sample this block themselves' };
        }
        settle(collection, id, privateDoc, referenceDoc, diffs, classification);
        if (item.aggregate && classification.verdict !== 'allowlisted') combosExhausted = true;
      }
    };
    const finishDocuments = async () => {
      blockHashCache.clear(); retain(-hashBytes); hashBytes = 0;
      await finishEntity();
      await marketSnapshots.finish();
      const flowFrom = Math.min(poolEconomics.from, coreVolumes.size ? privateState.timestamp - SNAPSHOT_WINDOW_SECONDS.MONTH : Infinity);
      if (Number.isFinite(flowFrom)) {
        const order = timestamp => release.rocksCompactIndexKeysForDocument({ collection: 'historyElements', id: 'bound',
          timestamp, blockHeight: P, data: {} }).find(parts => parts[2] === 't')[3];
        flowLowerOrder = order(Math.max(0, flowFrom));
        flowUpperOrder = order(privateState.timestamp);
      }
      economicsEvidence.historyElements = economics.histories;
      for (const { check, problems } of economics.results(economicsEvidence.complete)) {
        economicsEvidence.rows++;
        await cooperate();
        for (const { field, expected, actual } of problems) {
          const source = field === 'mint' ? 'assets.mint history' : 'retained history';
          addUnexplained({ kind: 'chart-sample', side: check.side, collection: 'assetSnapshots', id: check.id,
            reason: `its ${field} ${preview(actual)} is not ${expected}, the ${source} of the rolling window its ${check.side} sample at ${check.height} summed` });
        }
      }
      {
        // The cache holds at most 700,000 rows: the most recent 650,000 of the horizon are read ahead with turns.
        const from = Math.max(1, firstHeightFrom(sampleHorizon) - 1, P - 650_000);
        {
          for (let height = from; height <= P; height += 1) {
            blockRow(height);
            await cooperate();
          }
        }
      }
      // Catch-up histories. The session is exact. A restart, named by an interval [A, B] that contains it, closed at one
      // block C in [A - 1, B] (its maintenance refresh, which samples every chart entity) after a catch-up over [S, C] that
      // skipped the serial samples in [S, C - 1]. The samples fix C: a private-only sample at a non-serial height, or else
      // a serial height the private writer sampled after every skipped one; and they bound S: after the last height the
      // private writer sampled below C (a serial sample, or one both share from before the clone), at or before the first
      // skipped one (at most 26 starts per closing). A height another window's closing explains is attributed to it first.
      /**
       * A non-empty catch-up from S rebuilds its rolling windows from the retained BLOCK rows before it indexes S
       * (initializeNetworkBackfillWindows, chain.ts:5101): the row of S - 1, a row strictly before the 30-day cutoff, and
       * from that row on one row per height with timestamps that never decrease. Without them the writer throws ('Stats
       * history lacks the rolling-window boundary anchor', 'Stats rolling history has a gap or malformed BLOCK'), so no
       * catch-up started there. The rows are walked once, down from the latest start any window admits.
       */
      const horizonTop = Math.max(...windows.map((window) => (window.exact ? window.firstBlock - 1 : window.lastBlock)));
      let horizonFrom = horizonTop, horizonTimestamp = blockTimestamp(horizonTop);
      {
        const lowest = blockTimestamp(windowsFrom) - SNAPSHOT_WINDOW_SECONDS.MONTH;
        while (horizonFrom > 1 && !(horizonTimestamp < lowest)) {
          const row = blockRow(horizonFrom - 1);
          if (!row || !(row.timestamp <= horizonTimestamp)) break;
          horizonFrom -= 1; horizonTimestamp = row.timestamp;
          await cooperate();
        }
      }
      const indexPrerequisites = [];
      const indexes = {};
      for (const side of sides) {
        const evidence = indexes[side.name] = { heightEntries: 0, boundaryQueries: 0, boundaryTieEntries: 0 };
        indexPrerequisites.push([side.name, await indexedHorizon({ side, release, from: horizonFrom, through: horizonTop,
          blockTimestamp, firstHeightFrom, retain, evidence, yieldCheck: cooperate })]);
      }
      const rollingPrerequisite = async (start, exact = true) => {
        const cutoff = blockTimestamp(start - 1) - SNAPSHOT_WINDOW_SECONDS.MONTH;
        if (start - 1 <= horizonTop && horizonTimestamp < cutoff) {
          for (const [side, prerequisite] of indexPrerequisites) {
            const problem = await prerequisite(start, cutoff, exact);
            if (problem) return `a catch-up from ${start} cannot rebuild the ${side} rolling window: ${problem}`;
          }
          return null;
        }
        return `a catch-up from ${start} rebuilds its rolling windows from a BLOCK row before ${cutoff} (30 days before block ${start - 1}), ` +
            `but the retained BLOCK rows are contiguous only from ${horizonFrom} (${horizonTimestamp})`;
      };
      windowEvidence.rollingHorizon = { contiguousFrom: horizonFrom, timestamp: horizonTimestamp, through: horizonTop, indexes };
      for (const window of windows.filter((candidate) => candidate.exact)) {
        const problem = await rollingPrerequisite(window.firstBlock);
        if (problem) {
          combosExhausted = true;
          addUnexplained({ kind: 'window-evidence', reason: `the ${window.name} cannot have run: ${problem}` });
        }
      }
      // The source sets deduplicate heights as rows stream. A new array owns one slot per selected height.
      const sortedHeights = async (source, include = () => true) => {
        const values = [];
        for (const height of source) {
          await cooperate();
          if (include(height)) { values.push(height); retain(8); }
        }
        return sortCooperatively(values, (a, b) => a - b, cooperate, retain);
      };
      const dropHeights = heights => { retain(-8 * heights.length); heights.length = 0; };
      const holds = (heights, height) => heights[lowerBoundHeight(heights, height)] === height;
      const lacksClosing = (witness, closing) => witness.earliest < closing && (witness.collection === 'assetSnapshots' || witness.latest > closing) &&
        !holds(witness.heights, closing);
      /**
       * A pool or a book missing from a refresh between two of its samples may have left storage and returned (a drained
       * pool's reserves entry, a book deleted and created again; the refresh samples what storage holds, chain.ts:9480,
       * :11935): no stored row records that, so the model can neither reproduce the refresh nor call it wrong, and the
       * comparison stops undecided. It is decided where the same refresh also lacks an asset (assets never leave storage:
       * the refresh is damaged) or the other writer sampled the entity at that very height (it existed).
       */
      const lifecycleUndecided = (witness, side, height) => {
        const id = `${witness.prefix}-${witness.entity}-BLOCK-${height}`;
        if (invalidChartKeys.has(`${witness.collection}/${id}`) || witness.collection === 'assetSnapshots' ||
            holds(witness.own[side === 'private' ? 'reference' : 'private'], height)) return;
        throw new ComparisonError('inconclusive-entity-lifecycle', `The ${side} refresh at ${height} sampled other chart entities but not ` +
          `${witness.prefix}-${witness.entity}, which that database samples before and after it. A pool or book that left storage and returned between ` +
          'two refreshes leaves exactly this, and no stored row records it: the comparison cannot decide this pair (README: Known limits). Compare a ' +
          'range in which the entity is sampled throughout.', { side, height, collection: witness.collection, entity: witness.entity });
      };
      const claimed = new Set();
      for (const window of windows.filter((candidate) => candidate.exact)) {
        historiesOf.set(window, [{ first: window.firstBlock, closing: window.lastBlock }]);
        claimed.add(window.lastBlock);
        const inside = height => height >= window.firstBlock && height <= window.lastBlock;
        windowEvidence[window.name] = { privateOnlyBlockSamples: await sortedHeights(blockEvidence.privateOnly, inside),
          referenceOnlyBlockSamples: await sortedHeights(blockEvidence.referenceOnly, inside), closingBlock: window.closingBlock };
      }
      for (const window of windows.filter((candidate) => !candidate.exact).sort((a, b) => a.firstBlock - b.firstBlock)) {
        const from = window.firstBlock - 1, to = window.lastBlock;
        const inside = (height) => height >= from && height <= to;
        const privateOnly = await sortedHeights(blockEvidence.privateOnly, height => inside(height) && !claimed.has(height));
        const referenceOnly = await sortedHeights(blockEvidence.referenceOnly, height => height >= window.firstBlock && height <= to);
        const privateSampled = await sortedHeights(privateSampleHeights, inside);
        const privateSerial = [];
        for (const height of privateSampled) {
          if (height % SNAPSHOT_INTERVAL_BLOCKS === 0) privateSerial.push(height);
          if (privateSerial.length === 200) break; // only the bounded evidence examples need these
          await cooperate();
        }
        let candidates = [];
        if (privateOnly.length > 1) {
          addUnexplained({ kind: 'window-evidence', reason: `the ${window.name} window holds private-only samples at several heights`, heights: privateOnly.slice(0, 20) });
        } else if (privateOnly.length === 1) { candidates.push(privateOnly[0]); retain(8); }
        else {
          // A closing on a serial height, or on another window's closing block, leaves no private-only sample of its own.
          const lastSkipped = referenceOnly.at(-1) ?? -Infinity;
          for (const height of privateSampled) {
            await cooperate();
            if (height > lastSkipped) { candidates.push(height); retain(8); }
          }
          for (const height of claimed) if (inside(height) && height > lastSkipped && !holds(privateSampled, height)) {
            candidates.push(height); retain(8);
          }
          await sortCooperatively(candidates, (a, b) => a - b, cooperate, retain);
        }
        // The closing refresh sampled every entity that existed then.
        const lifecycleOnly = [], closings = [];
        for (const closing of candidates) {
          let missing = null, missingAsset = false;
          for (const witness of closingWitnesses) {
            await cooperate();
            if (!lacksClosing(witness, closing)) continue;
            missing ??= witness;
            if (witness.collection === 'assetSnapshots') { missingAsset = true; break; }
          }
          if (!missing) { closings.push(closing); retain(8); }
          else if (!missingAsset) { lifecycleOnly.push([closing, missing]); retain(64); }
        }
        dropHeights(candidates);
        if (closings.length > 64) {
          addUnexplained({ kind: 'window-evidence', reason: `the ${window.name} window admits ${closings.length} closing blocks; name a tighter interval` });
        }
        // These closing candidates all share the same private non-serial sample floor.
        let lastShared = -Infinity;
        for (const height of sharedOffSerial.keys()) {
          if (inside(height)) lastShared = Math.max(lastShared, height);
          await cooperate();
        }
        const histories = [], feasible = [];
        for (const closing of closings.slice(-64)) {
          if (referenceOnly.length && referenceOnly.at(-1) >= closing) continue;
          const below = privateSampled[lowerBoundHeight(privateSampled, closing) - 1];
          let low = Math.max(window.firstBlock, (below ?? -Infinity) + 1, lastShared + 1);
          if (window.name === 'rollback') low = Math.max(low, session.end + 1);
          const high = referenceOnly.length ? referenceOnly[0] : closing + 1;
          // A restart that indexed blocks ([S, C] with C >= S) started only where its rolling prerequisite held.
          const previousCount = histories.length;
          for (let start = low; start <= high; start++) {
            await cooperate();
            if (closing < start || !await rollingPrerequisite(start, false)) {
              retain(64);
              histories.push({ first: start, closing });
            }
          }
          if (histories.length > previousCount) feasible.push(closing);
        }
        dropHeights(closings);
        // No closing is left, but one was set aside only for a pool or book missing from it: not decided (see above).
        if (!histories.length) for (const [closing, witness] of lifecycleOnly) {
          await cooperate();
          lifecycleUndecided(witness, 'private', closing);
        }
        retain(-lifecycleOnly.length * 64);
        lifecycleOnly.length = 0;
        if (!histories.length) {
          combosExhausted = true;
          addUnexplained({ kind: 'window-evidence', reason: `no restart history inside the ${window.name} window [${window.firstBlock}, ${window.lastBlock}] fits the samples`,
            privateOnly: privateOnly.slice(0, 20), referenceOnly: referenceOnly.slice(0, 20), privateSerial: privateSerial.slice(0, 20) });
        }
        if (feasible.length === 1) { window.closingBlock = feasible[0]; claimed.add(feasible[0]); }
        historiesOf.set(window, histories);
        let low = Number.POSITIVE_INFINITY, high = Number.NEGATIVE_INFINITY;
        for (const history of histories) { await cooperate(); low = Math.min(low, history.first); high = Math.max(high, history.first); }
        windowEvidence[window.name] = { privateOnlyBlockSamples: privateOnly.slice(0, 200), referenceOnlyBlockSamples: referenceOnly.slice(0, 200),
          privateSerialSamples: privateSerial.slice(0, 200), closingCandidates: feasible.slice(0, 200), startRange: histories.length ? [low, high] : null,
          closingBlock: window.closingBlock, uncertain: feasible.length > 1 };
        retain(8 * (Math.min(200, privateOnly.length) + Math.min(200, referenceOnly.length) + privateSerial.length + feasible.length));
        for (const heights of [privateSampled, privateOnly, referenceOnly]) dropHeights(heights);
      }
      for (const heights of [privateSampleHeights, blockEvidence.privateOnly, blockEvidence.referenceOnly]) {
        retain(-heights.size * 48);
        heights.clear();
      }
      for (const [, prerequisite] of indexPrerequisites) prerequisite.dispose();
      // The databases diverged at the earliest block any window's catch-up may have indexed.
      let diverged = Number.POSITIVE_INFINITY;
      for (const window of windows) {
        const histories = window.exact ? [] : historiesOf.get(window) ?? [];
        let start = histories.length ? Number.POSITIVE_INFINITY : window.firstBlock;
        for (const history of histories) { await cooperate(); start = Math.min(start, history.first); }
        diverged = Math.min(diverged, start);
      }
      divergedAt = diverged;
      // A complete refresh that fails after its block committed leaves its snapshots owed; when a newer block is indexed
      // before the retry, that block's own refresh takes them over (chain.ts:5361, :5493, :6244, :6272): the owed sample
      // (a serial one, or a session's closing one) is then missing and the samples stand at the next refreshed block, a
      // height no rule gives. Nothing stored records the failure, so such a pair can neither be reproduced nor be called
      // wrong: the comparison stops undecided. The evidence is the displaced sample itself: one at a non-serial height
      // after the divergence, whose side holds no sample from its last owed refresh on. Only the private writer
      // defers refreshes during the session and may close a named catch-up at a non-serial height.
      let displaced = null;
      const displacedPrivateClosings = new Set();
      const sampleHeights = {};
      {
        const exactClosings = windows.filter((window) => window.exact).map((window) => window.lastBlock);
        const skipped = (height) => windows.some((window) => window.exact && height >= window.firstBlock && height < window.lastBlock) ||
          restartRanges.some(([from, to]) => height >= from && height <= to);
        for (const side of ['private', 'reference']) {
          const heights = sampleHeights[side] = await sortedHeights(sampling[side].keys());
          const corrupt = await sortedHeights(invalidSampleHeights[side]);
          for (const [index, height] of heights.entries()) {
            await cooperate();
            if (height % SNAPSHOT_INTERVAL_BLOCKS === 0 || height < diverged || height > P ||
                (side === 'private' && (skipped(height) || exactClosings.includes(height)))) continue;
            // The last refresh that side owed before this height: a serial one (the private writer's outside its session),
            // or the session's closing one.
            const serial = serialAtOrBelow(height - 1);
            const owed = Math.max(side === 'private' && skipped(serial) ? Number.NEGATIVE_INFINITY : serial,
              ...(side === 'private' ? exactClosings.filter((closing) => closing < height) : []));
            const last = index > 0 ? heights[index - 1] : Number.NEGATIVE_INFINITY;
            if (!(owed >= diverged) || last >= owed || corrupt[lowerBoundHeight(corrupt, height) - 1] >= owed) continue;
            if (side === 'private' && exactClosings.includes(owed)) displacedPrivateClosings.add(owed);
            displaced ??= new ComparisonError('inconclusive-refresh-displaced', `The ${side} database holds chart samples at ${height}, a height no rule samples on that side, ` +
              `and none from its owed refresh at ${owed} on. A complete refresh that failed after its block committed and was taken over by a later block's ` +
              'refresh leaves exactly this, and no stored row records it: the comparison cannot decide this pair (README: Known limits). Compare a range ' +
              'in which neither writer logged a failed Stats core refresh.', { side, height, owedRefresh: owed, lastSampleBefore: Number.isFinite(last) ? last : null });
          }
          dropHeights(corrupt);
        }
      }
      for (const window of windows.filter((candidate) => candidate.exact)) {
        // A completely displaced closing has no samples at its original height.
        if (displacedPrivateClosings.has(window.lastBlock)) continue;
        let assetGap = false;
        for (const witness of closingWitnesses) {
          await cooperate();
          if (witness.collection === 'assetSnapshots' && lacksClosing(witness, window.lastBlock)) { assetGap = true; break; }
        }
        for (const witness of closingWitnesses) {
          await cooperate();
          if (lacksClosing(witness, window.lastBlock)) {
            if (!assetGap && sampling.private.has(window.lastBlock)) lifecycleUndecided(witness, 'private', window.lastBlock);
            combosExhausted = true;
            addUnexplained({ kind: 'chart-sample', collection: witness.collection, id: `${witness.prefix}-${witness.entity}-BLOCK-${window.lastBlock}`,
              reason: `the ${window.name} closing refresh sampled every chart entity, but the private database holds no sample of this one there` });
          }
        }
      }
      if (displaced) throw displaced;
      // Every sampling refresh after the divergence sampled every chart entity that existed then: an asset sampled earlier,
      // a pool or book sampled before and after (on either side). Each side's refreshes are the heights at which it holds
      // any chart sample; within one refresh every asset sample carries the one denomination it read. What a refresh owes
      // depends on where the databases diverged, so each such obligation is decided per restart history below.
      const obligations = [];
      {
        const assetGaps = { private: new Set(), reference: new Set() };
        let firstAsset = Infinity;
        for (const witness of closingWitnesses) {
          const asset = witness.collection === 'assetSnapshots';
          if (asset) firstAsset = Math.min(firstAsset, witness.earliest);
          for (const side of ['private', 'reference']) {
            const heights = sampleHeights[side];
            const from = lowerBoundHeight(heights, Math.max(witness.earliest + 1, diverged));
            const end = asset ? heights.length : lowerBoundHeight(heights, witness.latest);
            for (let index = from; index < end; index++) {
              await cooperate();
              const height = heights[index];
              if (!holds(witness.own[side], height)) {
                // (Assets sort before books and pools in the key space: a refresh that lacks one is known by now.) A pool or book
                // missing from a refresh that lacks no asset is the undecidable lifecycle case, but only where no surviving
                // history excuses the obligation (it is decided per history below).
                if (asset && !assetGaps[side].has(height)) { assetGaps[side].add(height); retain(48); }
                const lifecycle = !asset && !assetGaps[side].has(height) ? { witness, side, height } : null;
                obligations.push({ height, skippable: false, lifecycle, entry: { kind: 'chart-sample', side, collection: witness.collection, id: `${witness.prefix}-${witness.entity}-BLOCK-${height}`,
                  reason: `the ${side} refresh at ${height} sampled the chart entities that existed then, but not this one` } });
                retain(256);
              }
            }
          }
        }
        // ...and each writer refreshed where it must have: the live writer at every serial height after the divergence (it
        // writes serially only, chain.ts:6272), the private writer at every serial height outside the windows' catch-up
        // ranges, once any asset existed.
        for (const side of ['private', 'reference']) {
          dropHeights(sampleHeights[side]);
          retain(-48 * assetGaps[side].size);
          assetGaps[side].clear();
        }
        for (let height = serialAtOrAbove(diverged); height <= P; height += SNAPSHOT_INTERVAL_BLOCKS) {
          await cooperate();
          if (!(firstAsset < height)) continue;
          for (const side of ['private', 'reference']) {
            if (sampling[side].has(height)) continue;
            // The private writer takes no serial sample on the heights one of its own catch-ups skipped (a session's
            // under every history, a restart's under the histories that skipped them).
            if (side === 'private' && exactSkips.some(([from, to]) => height >= from && height <= to)) continue;
            obligations.push({ height, skippable: side === 'private', entry: { kind: 'chart-sample', side, collection: 'assetSnapshots', id: `block-${height}`,
              reason: `the ${side} writer refreshed serially at ${height}, but the ${side} database holds no chart sample there` } });
            retain(256);
          }
        }
        for (const side of ['private', 'reference']) {
          for (const [height, refresh] of sampling[side]) {
            await cooperate();
            let malformed;
            for (const value of refresh.denominators) {
              if (value !== null && !(typeof value === 'string' && DENOMINATOR.test(value))) { malformed = value; break; }
              await cooperate();
            }
            if (refresh.denominators.size > 1 || malformed !== undefined) {
              addUnexplained({ kind: 'chart-sample', side, collection: 'assetSnapshots', reason: `the ${side} refresh at ${height} sampled assets with ` +
                (malformed !== undefined ? `a malformed denomination ${preview(malformed)}` : 'different denominations') });
            }
          }
        }
      }
      let sharedEvidenceBytes = 0;
      for (const { collection, id, height } of sharedOffSerial.values()) {
        await cooperate();
        sharedEvidenceBytes += collection.length + id.length + 64;
        if (height >= diverged) {
          addUnexplained({ kind: 'chart-sample', collection, id, reason: 'both databases hold a sample at a height the serial live writer never samples' });
        } else { sharedWrites.push(height); retain(8); }
      }
      sharedOffSerial.clear();
      retain(-sharedEvidenceBytes);
      await sortCooperatively(sharedWrites, (a, b) => a - b, cooperate, retain);
      // Every combination of one admissible history per restart window (the session's is fixed).
      combos = [[]];
      let product = 1;
      for (const window of windows) product *= (historiesOf.get(window) ?? []).length;
      combinationProduct = product;
      if (product > 4_096) {
        addUnexplained({ kind: 'window-evidence', reason: `the named restart windows admit ${product} combined histories (more than 4,096); name tighter intervals` });
      }
      let comboBytes = 0;
      for (const window of windows) {
        const histories = historiesOf.get(window) ?? [];
        const next = [];
        let nextBytes = 0;
        for (const combo of combos) {
          for (const history of histories) {
            if (next.length >= 4_096) break;
            await cooperate();
            const bytes = 64 + 8 * (combo.length + 1);
            retain(bytes); nextBytes += bytes;
            next.push([...combo, history]);
          }
        }
        combos = next;
        retain(-comboBytes); comboBytes = nextBytes;
      }
      liveCombos = new Set(combos.map((_combo, index) => index));
      // An obligation of a refresh at a height binds the histories under which the databases had diverged by then (and,
      // for the private writer's serial sample, under which none of its catch-ups skipped that height): a history it
      // contradicts is excluded, and one that no surviving history satisfies is unexplained. Naming a wider restart
      // interval adds histories and takes none away.
      await sortCooperatively(obligations, (left, right) => right.height - left.height, cooperate, retain);
      for (const obligation of obligations) {
        await cooperate();
        const keep = [...liveCombos].filter((combo) => obligation.height < comboStart(combo) || (obligation.skippable && comboSkips(combo, obligation.height)));
        if (keep.length) { liveCombos = new Set(keep); continue; }
        if (obligation.lifecycle) lifecycleUndecided(obligation.lifecycle.witness, obligation.lifecycle.side, obligation.lifecycle.height);
        combosExhausted = true;
        addUnexplained(obligation.entry);
      }
      retain(-256 * obligations.length);
      obligations.length = 0;
      for (const witness of closingWitnesses) {
        retain(-(160 + witness.heights.length * 8 + (witness.own.private.length + witness.own.reference.length) * 4));
        await cooperate();
      }
      closingWitnesses.length = 0;
      let encodingBytes = 0;
      for (const entry of invalidEncodings) {
        await cooperate();
        encodingBytes += entry.collection.length + entry.id.length + 96;
        const refreshRow = CHART_COLLECTIONS.has(entry.collection) || REFRESH_COLLECTIONS.has(entry.collection) ||
          (entry.collection === 'networkSnapshots' && !entry.id.startsWith('block-')) ||
          (entry.collection === 'updatesStreams' && CORE_STREAMS.has(entry.id));
        const own = entry.side === 'private' || entry.identical;
        const expected = own && entry.flow ? await networkWrites(entry.flow.type, entry.flow.bucket) : null;
        const keep = [...liveCombos].filter((combo) => {
          const start = comboStart(combo);
          if (entry.height >= start || (own && refreshRow && comboClosings(combo).includes(entry.height))) return false;
          // A parent-bucket flush at S-1 was written during block S, even though it retains the parent's height.
          const write = expected?.outcomes[combo];
          return !(entry.height + 1 === start && write?.kind === 'flow' && write.height === entry.height);
        });
        if (keep.length) { liveCombos = new Set(keep); continue; }
        combosExhausted = true;
        if (entry.encodingOnly) rejectEncoding(entry.collection, entry.id);
        addUnexplained({ kind: entry.fieldOrder ? 'writer-field-order' : 'writer-encoding', collection: entry.collection, id: entry.id, side: entry.side,
          reason: entry.fieldOrder ? 'the field order of this fresh private row differs from its writer constructor' : 'a fresh write has bytes the pinned document and Kasumi encoders cannot emit' });
      }
      invalidEncodings.length = 0; retain(-encodingBytes);
      // A per-block row the private writer re-encoded was written by it: at or after its first catch-up's start (a chart
      // sample also at a closing refresh), so only the histories that start by then survive.
      {
        const startOf = (combo) => Math.min(...windows.map((window, index) => (window.exact ? window.firstBlock : combos[combo][index]?.first ?? window.firstBlock)));
        const closingsOf = (combo) => windows.map((window, index) => (window.exact ? window.lastBlock : combos[combo][index]?.closing)).filter(Number.isSafeInteger);
        let historyBytes = 0;
        for (const { collection, id, height, chartSample, fixedOrderDiffers, closeInputs } of reencodedHistory) {
          await cooperate();
          historyBytes += collection.length + id.length + 64;
          const keep = [...liveCombos].filter((combo) => height >= startOf(combo) || (chartSample && closingsOf(combo).includes(height)));
          // Both fresh writes run the same constructor. A closing refresh at an inherited tip may be
          // compared with the original inherited encoding on the reference.
          const possible = keep.filter(combo => {
            const start = startOf(combo);
            return !fixedOrderDiffers || (chartSample && height < start) ||
              (closeInputs && (closeInputs[0] >= start) !== (closeInputs[1] >= start));
          });
          if (possible.length) { liveCombos = new Set(possible); continue; }
          rejectEncoding(collection, id);
          addUnexplained(keep.length ? { kind: 'writer-field-order', collection, id,
            reason: 'fresh writes of the same fixed-layout document disagree on field order' }
            : { kind: 'immutable-reencoded', collection, id, reason: 'a per-block row the clone held was re-encoded: no surviving history wrote it again' });
          combosExhausted = true;
        }
        reencodedHistory.length = 0; retain(-historyBytes);
      }
      // One refresh writes every network row it samples with the same stock fields, and a calendar for every bucket whose
      // inputs its cache holds (createNetworkSnapshotDocuments :12090): rows of a later-starting bucket need no more inputs.
      const refreshes = new Map();
      for (const item of deferred) {
        await cooperate();
        if (!item.aggregate) continue;
        for (const side of ['private', 'reference']) {
          if (!item.identical && !(item.flags & (side === 'private' ? PRIVATE : REFERENCE))) continue;
          const document = lookup(side, item.collection, item.id);
          if (!STOCK_KEYS.every((field) => document.data?.[field] !== undefined)) continue;
          const key = `${side}:${document.blockHeight}`;
          const group = refreshes.get(key) ?? [];
          const stock = STOCK_KEYS.map((field) => document.data[field]);
          const charge = 256 + JSON.stringify(stock).length * 2;
          retain(charge);
          const flows = document.data.calendarFlows;
          group.push({ id: item.id, bucket: item.aggregate.bucket, stock, charge,
            present: flows !== undefined, open: flows?.complete === false && flows.throughBlock === document.blockHeight });
          refreshes.set(key, group);
        }
      }
      for (const [key, group] of refreshes) {
        // Its full rows count the assets that refresh sampled (listedAssets is assets.size, chain.ts:9541).
        const [side, at] = [key.slice(0, key.indexOf(':')), Number(key.slice(key.indexOf(':') + 1))];
        let wrong, disagreeing, earliestOpen;
        const refresh = sampling[side].get(at), sampled = refresh?.assets ?? 0;
        const stockText = JSON.stringify(group[0].stock);
        for (const row of group) {
          await cooperate();
          if (!wrong && row.stock[STOCK_KEYS.indexOf('listedAssets')] !== sampled) wrong = row;
          if (!disagreeing && JSON.stringify(row.stock) !== stockText) disagreeing = row;
          if (row.open && (!earliestOpen || row.bucket < earliestOpen.bucket)) earliestOpen = row;
        }
        if (at >= windowsFrom) {
          if (wrong) {
            addUnexplained({ kind: 'network-sample', side, collection: 'networkSnapshots', id: wrong.id,
              reason: `the ${side} refresh at ${at} counted ${wrong.stock[STOCK_KEYS.indexOf('listedAssets')]} listed assets but sampled ${sampled}` });
            combosExhausted = true;
          }
          const stock = Object.fromEntries(STOCK_KEYS.map((field, index) => [field, group[0].stock[index]]));
          const problem = refresh ? sampledStockProblem(stock, refresh) : null;
          if (problem) {
            addUnexplained({ kind: 'network-sample', side, collection: 'networkSnapshots', id: group[0].id, reason: `the ${side} refresh at ${at} ${problem}` });
            combosExhausted = true;
          }
        }
        if (disagreeing) addUnexplained({ kind: 'network-sample', collection: 'networkSnapshots', id: disagreeing.id, reason: `the full rows one refresh wrote (${key}) disagree in their stock fields` });
        for (const row of group) {
          await cooperate();
          const witness = !row.present && earliestOpen?.bucket <= row.bucket ? earliestOpen : null;
          if (witness) addUnexplained({ kind: 'network-sample', collection: 'networkSnapshots', id: row.id, reason: `the refresh at ${key} wrote ${witness.id} with a calendar but this later-starting bucket without one` });
          retain(-row.charge);
        }
        refreshes.delete(key);
      }
      // Which refreshes held the calendar cache. A full row still carrying its bucket's calendar through its own block got
      // it from the refresh that wrote it: that refresh held the cache from the bucket's preceding block on (the earliest
      // such bucket among its rows; networkCalendarFlows, chain.ts:12181). A full DEFAULT, HOUR or DAY row without a
      // calendar, although its bucket's preceding block lies inside the contiguous 30-day horizon a cache holds, was
      // written by a refresh that streamed its analytics without the cache (buildAnalytics, :10845).
      for (const side of ['private', 'reference']) {
        for (const [height, rowsAt] of refreshRows[side]) {
          await cooperate();
          const at = blockTimestamp(height);
          let from = Number.POSITIVE_INFINITY, proof = null, streaming = false;
          for (const row of rowsAt) {
            await cooperate();
            const preceding = firstHeightFrom(row.bucket) - 1;
            if (row.calendar === 'open' && preceding < from) {
              const problem = await storedCalendarProblem(lookup(side, 'networkSnapshots', row.id), row.type, row.bucket, false);
              if (problem) {
                addUnexplained({ kind: 'network-sample', side, collection: 'networkSnapshots', id: row.id,
                  reason: `the open calendar used as evidence for the ${side} refresh at ${height} ${problem}` });
                combosExhausted = true;
              } else { from = preceding; proof = row.id; }
            }
            else if (row.calendar === 'none' && row.type !== 'MONTH' && preceding >= horizonFrom && blockTimestamp(preceding) >= at - SNAPSHOT_WINDOW_SECONDS.MONTH) streaming = true;
          }
          if (proof && streaming) {
            addUnexplained({ kind: 'network-sample', side, collection: 'networkSnapshots', id: proof,
              reason: `the ${side} refresh at ${height} has an open calendar but lacks a calendar for another bucket within its retained 30-day range` });
            combosExhausted = true;
          }
          cacheOf[side].set(height, proof ? { from, proof } : { streaming });
          retain(96);
          refreshRows[side].delete(height);
          for (const row of rowsAt) retain(-row.id.length - 128);
        }

      }
      // A refresh that held the cache completed, in the same write, the calendar of every row its cache completes and the
      // database holds: the bucket before its own, of each type (createCompletedNetworkCalendarDocuments, :12198), and
      // every HOUR and DAY bucket that ended since the last refresh of its process that held the cache (:12205). The
      // first such refresh of a process, at or before this one, completed every HOUR and DAY bucket its cold 30-day
      // cache held, so by this refresh every retained HOUR and DAY row is sealed whose bucket had ended and whose
      // preceding block lies within the 30 days before it. A row keeps its height and no later write reopens an ended
      // bucket: whatever else explains such a row, it is sealed.
      windowEvidence.calendarSeals = {};
      for (const side of ['private', 'reference']) {
        const proofs = await calendarProofs(cacheOf[side], blockTimestamp, cooperate, retain);
        let sealsOwed = 0, refreshesWithCache = 0, refreshesStreamed = 0, sealsVerified = 0;
        const owe = async (type, bucket, height, cache) => {
          const id = `network-all-${type}-${bucket}`;
          if (owedSeals.has(`${side}:${id}`)) return;
          const seal = await sealedCalendar(side, type, bucket);
          if (!seal) return;
          owedSeals.set(`${side}:${id}`, height);
          retain(id.length * 2 + 64);
          ++sealsOwed;
          if (seal.problem) {
            addUnexplained({ kind: 'network-sample', side, collection: 'networkSnapshots', id,
              reason: `the ${side} refresh at ${height} held the calendar cache from block ${cache.from} on (its row ${cache.proof} carries a calendar), ` +
                `so the calendar of this ended bucket was completed by then, but the row ${seal.problem}` });
            combosExhausted = true;
          }
        };
        for (const [height, cache] of cacheOf[side]) {
          await cooperate();
          if (cache.streaming) ++refreshesStreamed;
          if (!cache.proof) continue;
          ++refreshesWithCache;
          const at = blockTimestamp(height);
          for (const type of TIME_TYPES) {
            const width = SNAPSHOT_WINDOW_SECONDS[type], bucket = Math.floor(at / width) * width - width;
            const id = `network-all-${type}-${bucket}`;
            if (owedSeals.has(`${side}:${id}`)) continue;
            const first = firstHeightFrom(bucket), next = firstHeightFrom(bucket + width), before = first - 1;
            if (first < next && next <= height && (before >= cache.from ||
                ((type === 'HOUR' || type === 'DAY') && before >= horizonFrom && blockTimestamp(before) >= at - SNAPSHOT_WINDOW_SECONDS.MONTH))) {
              await owe(type, bucket, height, cache);
            }
          }
        }
        for (const { type, bucket } of calendarRows[side]) {
          await cooperate();
          const first = firstHeightFrom(bucket), next = firstHeightFrom(bucket + SNAPSHOT_WINDOW_SECONDS[type]);
          if (first >= next) continue;
          const before = first - 1;
          const height = proofs.first(next, before, before >= horizonFrom ? blockTimestamp(before) + SNAPSHOT_WINDOW_SECONDS.MONTH : -Infinity);
          if (height !== undefined) await owe(type, bucket, height, cacheOf[side].get(height));
        }
        retain(-proofs.bytes);
        for (const seal of checkedSeals[side].values()) { await cooperate(); if (!seal.problem) ++sealsVerified; }
        windowEvidence.calendarSeals[side] = { refreshesWithCache, refreshesStreamed, sealsOwed, sealsVerified };
      }
      // Re-encoded network rows can keep an old stamp. A seal must reach the predecessor, change the
      // calendar before Stats normalization, and produce the bytes on that side. The historical HOUR/DAY
      // loop also skips buckets ended by the last cache-backed refresh of this process (chain.ts:12205).
      const writesAfter = (write, start) => write.height !== null &&
        (write.origin === 'closing' || (write.origin === 'flow' ? write.height + 1 : write.height) >= start);
      for (const { id, type, bucket, height, sealed, sealBytes, differentOrder, otherFieldsDiffer, sealPositions } of reencodedNetwork) {
        await cooperate();
        const expected = await networkWrites(type, bucket);
        const sealer = async (side, combo) => sealBytes[side] && !(await sealedCalendar(side, type, bucket))?.problem &&
          (await sealWitness(side, combo, type, bucket)).height !== undefined;
        const keep = [];
        for (const combo of liveCombos) {
          await cooperate();
          const start = comboStart(combo);
          const own = expected.outcomes[combo], ref = expected.reference;
          const written = [['private', own], ['reference', ref]].filter(([, write]) => write.height === height && writesAfter(write, start));
          if (!written.length) continue;
          // A later seal can replace or append calendarFlows. It preserves every other field's order.
          // An unsealed sample or flush has a single constructor on both sides.
          if (written.length === 2 && (otherFieldsDiffer || (differentOrder && !(sealed && sealPositions)))) continue;
          let possible = true;
          if (sealed) for (const [side, write] of written) {
            if (!(write.kind === 'flow' ? write.sealed : await sealer(side, combo))) { possible = false; break; }
          }
          if (possible) keep.push(combo);
        }
        if (keep.length) { liveCombos = new Set(keep); continue; }
        rejectEncoding('networkSnapshots', id);
        addUnexplained({ kind: 'immutable-reencoded', collection: 'networkSnapshots', id,
          reason: 'a network row was re-encoded although no sample, flush or seal of any surviving history explains its bytes and field order after the databases diverged' });
        combosExhausted = true;
      }
      for (const item of reencodedNetwork) { await cooperate(); retain(-item.id.length - 96); }
      reencodedNetwork.length = 0;
      for (const [bookId, ranges] of bookIntervals) await loadOrders(bookId, ranges);
      for (let index = 0; index < sharedBookRows.length; index++) {
        await cooperate();
        const row = sharedBookRows[index];
        const problem = await sharedChartProblem(ctx, row.collection, row.chart, row.id, privateSide.document(row.collection, row.id), row.info);
        if (problem) addUnexplained({ kind: 'chart-sample', collection: row.collection, id: row.id, reason: `the row both databases hold: ${problem}` });
        sharedBookRows[index] = null;
        retain(-row.bytes);
      }
      sharedBookRows.length = 0;
      await classifyDeferred();
      dayInfo.clear();
      retain(-dayInfoBytes);
      ordersOf.clear();
      lastOrderRewriteOf.clear();
      retain(-orderBytes);
      for (const [key, info] of lastSamples) {
        await cooperate();
        lastSamples.delete(key);
        retain(-info.retainedBytes);
      }
      // Network buckets through P that neither database holds, including the earlier bucket a catch-up could flush or seal.
      for (const type of TIME_TYPES) {
        const width = SNAPSHOT_WINDOW_SECONDS[type];
        const from = Math.floor((Math.min(...windows.map((window) => window.precedingTimestamp)) - width) / width) * width;
        for (let bucket = from; bucket <= privateState.timestamp; bucket += width) {
          await cooperate();
          const id = `network-all-${type}-${bucket}`;
          if (seenNetwork.has(id) || !trackedNetworkBucket(bucket, width)) continue;
          const problem = await verifyAbsentNetworkRow(ctx, type, bucket);
          if (problem) { addUnexplained({ kind: 'network-sample', collection: 'networkSnapshots', id, reason: problem }); combosExhausted = true; }
        }
      }
      for (const index of [...Object.values(changing), ...Object.values(compatible)]) index.dispose();
      for (const failures of Object.values(failedCalendars)) failures.length = 0;
      retain(-failedCalendarBytes);
      for (const side of ['private', 'reference']) {
        retain(-96 * cacheOf[side].size);
        cacheOf[side].clear();
        for (const row of calendarRows[side]) { await cooperate(); retain(-row.id.length - 96); }
        calendarRows[side].length = 0;
        for (const id of checkedSeals[side].keys()) { await cooperate(); retain(-id.length - 96); }
        checkedSeals[side].clear();
      }
      for (const key of owedSeals.keys()) {
        await cooperate(); retain(-64 - 2 * (key.length - key.indexOf(':') - 1));
      }
      owedSeals.clear();
      for (const id of seenNetwork) { await cooperate(); retain(-id.length * 2 - 64); }
      seenNetwork.clear();
      flowRanges.clear();
      flowCache.clear();
      retain(-flowCacheBytes);
      flowCacheBytes = 0;
    };
    /**
     * What survived: the restart histories one combination needs to explain every network row. Derived once every check
     * has run (the stocks of a refresh's rows and the rows at P included): an unexplained network row leaves none.
     */
    const summarizeHistories = () => {
      const none = combosExhausted || unexplained.total > 0;
      for (const [index, window] of windows.entries()) {
        if (!windowEvidence[window.name]) continue;
        const surviving = none ? [] : [...liveCombos].map((combo) => combos[combo][index]).filter(Boolean);
        const closings = [...new Set(surviving.map((history) => history.closing))].sort((a, b) => a - b);
        let low = Number.POSITIVE_INFINITY, high = Number.NEGATIVE_INFINITY;
        for (const history of surviving) { low = Math.min(low, history.first); high = Math.max(high, history.first); }
        windowEvidence[window.name].surviving = { count: new Set(surviving).size, closings: closings.slice(0, 200), startRange: surviving.length ? [low, high] : null };
      }
      windowEvidence.combinations = { admitted: combinationProduct, evaluated: combos.length, surviving: none ? 0 : liveCombos.size };
    };

    // Schedule-dependent classifications stop when no retained row can decide the schedule.
    // The remaining index, count, publication and hourly-boundary checks still have independent inputs.
    const finishDocumentScan = async () => {
      try { await finishDocuments(); } catch (error) {
        if (!(error instanceof ComparisonError) ||
            !['inconclusive-refresh-displaced', 'inconclusive-entity-lifecycle'].includes(error.code)) throw error;
        scheduleUncertainty = error;
        ctx.scheduleUncertain = true;
        combosExhausted = true;
        // The exact session fixes an upper bound on the clone height even if the refresh
        // schedule is uncertain. Both writers used the pinned encoder after that point.
        for (const entry of invalidEncodings) {
          await cooperate();
          if (entry.height < session.start) continue;
          if (entry.encodingOnly) rejectEncoding(entry.collection, entry.id);
          addUnexplained({ kind: entry.fieldOrder ? 'writer-field-order' : 'writer-encoding', collection: entry.collection,
            id: entry.id, side: entry.side, reason: 'a post-clone record cannot be reproduced by the pinned writer and encoder' });
        }
        for (const entry of reencodedHistory) {
          await cooperate();
          const impossible = entry.height >= session.start && entry.fixedOrderDiffers &&
            (!entry.closeInputs || entry.closeInputs.every(height => height >= session.start));
          rejectEncoding(entry.collection, entry.id, !impossible);
          if (impossible) addUnexplained({ kind: 'writer-field-order', collection: entry.collection, id: entry.id,
            reason: 'fresh writes of the same fixed-layout document disagree on field order' });
        }
        for (const entry of reencodedNetwork) { await cooperate(); rejectEncoding('networkSnapshots', entry.id, true); }
        await classifyDeferred();
      }
    };

    const suffixTimestamp = blockTimestamp(windowsFrom);
    const suffixBounds = release.rocksCompactIndexKeysForDocument({ collection: 'networkSnapshots', id: 'bound',
      blockHeight: windowsFrom, timestamp: suffixTimestamp, data: { type: 'BLOCK' } });
    const timestampOrder = suffixBounds.find((parts) => parts[2] === 'y-t')[4];
    const heightOrder = suffixBounds.find((parts) => parts[2] === 'y-b')[4];
    let reversePointBytes = 0;
    let phase = 'd';
    const onRow = async (key, parts, privateValue, referenceValue) => {
      const namespace = Array.isArray(parts) ? parts[0] : undefined;
      const identical = Boolean(privateValue && referenceValue && privateValue.equals(referenceValue));
      // Rows both databases hold in another encoding are shared rows too (the encoding is classified separately).
      let shared = identical;
      if (!identical && privateValue && referenceValue && Array.isArray(parts) && parts[0] === 'd' &&
          ((parts[1] === 'networkSnapshots' && String(parts[2]).startsWith('network-all-')) || CORE_COLLECTIONS.has(parts[1]))) {
        try { shared = canonical(privateSide.decode(parts[1], parts[2], privateValue)) === canonical(referenceSide.decode(parts[1], parts[2], referenceValue)); } catch { shared = false; }
      }
      if (namespace === 'd') {
        if (phase !== 'd') throw new ComparisonError('key-order', 'a document key follows the index or metadata keys');
        if (parts.length === 3 && typeof parts[1] === 'string' && typeof parts[2] === 'string' && release.INDEXER_COLLECTIONS.includes(parts[1])) {
          const [, collection, id] = parts;
          const counter = bump(documents, collection), groupCounter = bump(groups, groupOf(collection, id));
          if (privateValue) { counter.private += 1; groupCounter.private += 1; }
          if (referenceValue) { counter.reference += 1; groupCounter.reference += 1; }
          if (collection === 'marketSnapshots') await marketSnapshots.observe(id, privateValue, referenceValue);
          let rows;
          const chartCollection = CHART_COLLECTIONS.has(collection);
          const coreRow = CORE_COLLECTIONS.has(collection) || (collection === 'updatesStreams' &&
            (CORE_STREAMS.has(id) || id === release.STATS_RECONCILIATION_ID));
          if (chartCollection || coreRow || (collection === 'orderBookOrders' &&
              (!identical || !(peekEnvelopeHeight(privateValue) <= windowsFrom)))) {
            // These primaries are consumed by point lookups as well as the merge. Record corruption
            // before any consumer uses the payload. A native failure happens outside this decoder.
            rows = { private: null, reference: null };
            const errors = [];
            for (const [side, value] of [[privateSide, privateValue], [referenceSide, referenceValue]]) {
              if (!value || (identical && side === referenceSide)) continue;
              rows[side.name] = side.decodeAvailable(collection, id, value, error => errors.push({ side: side.name, message: error.message }));
            }
            if (identical) {
              rows.reference = rows.private;
              if (errors.length) errors.push({ side: 'reference', message: errors[0].message });
            }
            if (errors.length) {
              const chart = parseChartId(collection, id);
              if (chart?.type === 'BLOCK') for (const { side } of errors) invalidSampleHeights[side].add(chart.bucket);
              counter.unexplained += 1; groupCounter.unexplained += 1;
              if (chartCollection) {
                invalidChartKeys.add(`${collection}/${id}`);
                retain(collection.length + id.length + 128);
              }
              if (collection === 'orderBookOrders') rememberInvalidOrder(id);
              addUnexplained({ kind: 'undecodable', collection, id, reason: `the stored ${chartCollection ? 'chart row' : 'row'} does not decode: ${errors[0].message}`, errors });
              if (rows.private || rows.reference) {
                if (chartCollection) await noteChartRow(collection, id, rows.private && privateValue, rows.reference && referenceValue, false, rows);
                if (coreRow) await inspect(collection, id, rows.private && privateValue, rows.reference && referenceValue, false, false, rows);
              }
              return;
            }
            if (!identical && rows.private && rows.reference) shared = canonical(rows.private) === canonical(rows.reference);
            if (chartCollection) await noteChartRow(collection, id, privateValue, referenceValue, shared, rows);
          }
          noteInsertion(collection, id, privateValue, referenceValue);
          await inspect(collection, id, privateValue, referenceValue, identical, shared, rows);
          if (identical) { counter.identicalBytes += 1; groupCounter.identicalBytes += 1; return; }
          handleDocument(collection, id, privateValue, referenceValue, rows);
          return;
        }
      }
      if (namespace === 'x' && typeof parts[1] === 'string') {
        // Every document key precedes every index key, so each differing entry is classified as it streams.
        const counter = bump(indexKeys, parts[1]);
        if (privateValue) counter.private += 1;
        if (referenceValue) counter.reference += 1;
        // Reverse membership: read the owner as the index streams. An orphan has no height from which to infer
        // inheritance. For an existing row, inspect both indexes of suffix owners and entries claiming a suffix
        // time/height (an old owner can also be returned by a forged new ordering key).
        const checked = [];
        for (const [side, value] of [[privateSide, privateValue], [referenceSide, referenceValue]]) {
          if (!value) continue;
          const collection = parts[1], id = parts.at(-1);
          const raw = typeof id === 'string' ? side.reader.get(side.key(['d', collection, id])) : null;
          if (!raw) { checked.push({ side: side.name, reason: 'index entry names a missing document' }); continue; }
          reversePointBytes += raw.length;
          const peeked = peekEnvelopeHeight(raw), code = parts[2], order = parts.at(-2);
          let owner;
          if (side === privateSide && collection === 'historyElements' && code === 't' && flowLowerOrder !== undefined &&
              order >= flowLowerOrder && order <= flowUpperOrder) {
            try {
              owner = side.decode(collection, id, raw);
              if (poolEconomics.count) await poolEconomics.history(owner);
              addCoreVolume(coreVolumes, owner, P, privateState.timestamp);
              differingEconomics.indexedHistoryElements++;
            } catch (error) {
              if (isReadFailure(error) || error instanceof ComparisonError) throw error;
              differingEconomics.complete = false;
              addUnexplained({ kind: 'chart-sample', collection, id, reason: `cannot replay indexed analytics input: ${error.message}` });
            }
          }
          // These are lexically ordered strings; the NULL sentinel '3' follows every canonical positive
          // timestamp. Parsing the numeric component can hide a forged query hit beyond the cutoff.
          const suffixPosition = typeof code === 'string' && ((code === 't' || code.endsWith('-t')) && (typeof order !== 'string' || order >= timestampOrder) ||
            (code.endsWith('-b') || code === 'o-u') && (typeof order !== 'string' || order > heightOrder) ||
            collection === 'accountMeta' && code === 'c' && (typeof order !== 'number' || order >= suffixTimestamp));
          if (identical && !suffixPosition && Number.isSafeInteger(peeked) && peeked <= windowsFrom) continue;
          try { owner ??= side.decode(collection, id, raw); } catch {
            if (!identical || suffixPosition) checked.push({ side: side.name, reason: 'suffix index entry names an undecodable document' });
            continue;
          }
          const suffix = suffixPosition || owner.blockHeight > windowsFrom;
          if (identical && !suffix) continue;
          if (suffix) suffixChecks.reverseIndexKeysChecked += 1;
          let valid = false;
          try { valid = release.unpack(value) === 1 && release.rocksCompactIndexKeysForDocument(owner).some((entry) => side.key(entry).equals(key)); }
          catch { /* invalid stored value */ }
          if (!valid) checked.push({ side: side.name, reason: 'index entry is not a writer index of its stored document' });
        }
        if (checked.length) {
          if (!privateValue) counter.onlyReference += 1;
          if (!referenceValue) counter.onlyPrivate += 1;
          counter.unexplained += 1; indexVerdicts.unexplained += 1; suffixChecks.indexMismatches += checked.length;
          addUnexplained({ kind: identical ? 'index-inconsistent' : 'index', collection: parts[1], id: parts.at(-1), key: preview(parts, 400), reason: checked[0].reason, mismatches: checked });
          return;
        }
        if (identical) { counter.identicalBytes += 1; return; }
        if (!privateValue) counter.onlyReference += 1;
        if (!referenceValue) counter.onlyPrivate += 1;
        const collection = parts[1], id = parts[parts.length - 1];
        const flags = flagsOf(collection, id);
        let reason = null;
        if (privateValue && referenceValue) reason = 'an index entry has different values';
        else if (flags === undefined) reason = 'an index entry differs for a document that is identical';
        // The reverse check above established ownership on the present side. The forward check checked
        // every key either owner generates on BOTH sides, including absence on the opposite side.
        else if (!(flags & CONSISTENT)) reason = "the document's index entries are inconsistent";
        else if (flags & UNDECIDED) {
          countUndecided(counter);
          countUndecided(indexVerdicts);
          return;
        } else if (!(flags & ALLOWED)) reason = 'the index entry belongs to an unexplained document';
        if (reason) {
          counter.unexplained += 1; indexVerdicts.unexplained += 1;
          if (flags === undefined || (flags & ALLOWED)) addUnexplained({ kind: 'index', collection, id, key: preview(parts, 400), reason });
        } else {
          counter.allowlisted += 1; indexVerdicts.allowlisted += 1;
        }
        return;
      }
      if (namespace === 'm') {
        const kind = parts[1] === 'count' || parts[1] === 'indexCount' || parts[1] === 'metadata' ? parts[1] : 'other';
        const counter = bump(metaKeys, kind);
        if (privateValue) counter.private += 1;
        if (referenceValue) counter.reference += 1;
        if (kind === 'count') {
          // Every streamed collection count key gets exactly one disposition.
          const known = parts.length === 3 && release.INDEXER_COLLECTIONS.includes(parts[2]);
          let malformed = false;
          const values = {};
          for (const [side, value] of [['private', privateValue], ['reference', referenceValue]]) {
            if (!value) continue;
            const count = release.unpack(value);
            if (!known || !Number.isSafeInteger(count) || count < 0) {
              malformed = true;
              addUnexplained({ kind: 'meta-count', side, key: preview(parts, 400), reason: 'a collection count key is malformed or not a non-negative integer' });
            } else { countValues[side][parts[2]] = count; values[side] = count; }
          }
          if (malformed) { counter.unexplained += 1; return; }
          if (!privateValue) counter.onlyReference += 1;
          if (!referenceValue) counter.onlyPrivate += 1;
          if (!identical && !WRITE_COLLECTIONS.has(parts[2])) {
            counter.unexplained += 1;
            addUnexplained({ kind: 'meta-count', key: preview(parts, 400), reason: 'a collection count outside the Stats write scope differs' });
            return;
          }
          pendingCounts.set(parts[2], identical ? 'identicalBytes' : privateValue && referenceValue && values.private === values.reference ? 'encodingOnly'
            : !privateValue || !referenceValue ? 'presence' : 'allowlisted');
          return;
        }
        if (kind === 'metadata') {
          if (privateValue) metadataValues.private[String(parts[2])] = preview(release.unpack(privateValue), 400);
          if (referenceValue) metadataValues.reference[String(parts[2])] = preview(release.unpack(referenceValue), 400);
        }
        if (identical) { counter.identicalBytes += 1; return; }
        if (!privateValue) counter.onlyReference += 1;
        if (!referenceValue) counter.onlyPrivate += 1;
        if (kind === 'indexCount') {
          retain(key.length * 2 + 200);
          differingCountKeys.set(hex(key), { parts });
          return;
        }
        let reason = 'an unrecognized metadata key differs';
        if (kind === 'metadata') reason = 'repository metadata differs';
        if (reason) {
          counter.unexplained += 1;
          addUnexplained({ kind: `meta-${kind}`, key: preview(parts, 400), reason,
            private: privateValue ? preview(release.unpack(privateValue)) : null, reference: referenceValue ? preview(release.unpack(referenceValue)) : null });
        }
        return;
      }
      if (privateValue) otherKeys.private += 1;
      if (referenceValue) otherKeys.reference += 1;
      if (identical) { otherKeys.identicalBytes += 1; return; }
      otherKeys.unexplained += 1;
      addUnexplained({ kind: 'unknown-key', key: preview(parts, 400), reason: 'a key outside the repository layout differs' });
    };

    // Streaming merge-join over the complete key space of both databases.
    scanStarted = Date.now();
    const privateRows = privateReader.scan(), referenceRows = referenceReader.scan();
    let left = privateRows.next(), right = referenceRows.next();
    let pagesAtTurn = 0, bytesAtTurn = 0;
    while (!left.done || !right.done) {
      const order = left.done ? 1 : right.done ? -1 : Buffer.compare(left.value.key, right.value.key);
      const key = order <= 0 ? left.value.key : right.value.key;
      const parts = fastKeyParts(key) ?? release.fromBufferKey(key);
      // Every document key sorts before every index and metadata key: the documents are classified at that boundary.
      if (phase === 'd' && !(Array.isArray(parts) && parts[0] === 'd')) { phase = 'rest'; await finishDocumentScan(); }
      if (order === 0) {
        await onRow(key, parts, left.value.value, right.value.value);
        left = privateRows.next(); right = referenceRows.next();
      } else if (order < 0) {
        await onRow(key, parts, left.value.value, null);
        left = privateRows.next();
      } else {
        await onRow(key, parts, null, right.value.value);
        right = referenceRows.next();
      }
      const pages = privateReader.pagesRead + referenceReader.pagesRead, bytes = privateReader.bytesRead + referenceReader.bytesRead;
      if (pages - pagesAtTurn >= YIELD_PAGES || bytes - bytesAtTurn + reversePointBytes >= YIELD_BYTES) {
        pagesAtTurn = pages; bytesAtTurn = bytes; reversePointBytes = 0; await turn();
      }
      ++keys;
      await cooperate();
      if (keys % MEMORY_CHECK_KEYS === 0) {
        memoryCheck(`after ${keys} keys`);
        if (keys % 1_048_576 === 0) log(`scanned ${keys} keys`);
      }
    }
    if (phase === 'd') await finishDocumentScan();
    scanMs = Date.now() - scanStarted;
    for (const { check, problems } of poolEconomics.results(differingEconomics.complete)) {
      await cooperate();
      differingEconomics.poolRows++;
      for (const { field, expected, actual } of problems) {
        addUnexplained({ kind: 'chart-sample', side: check.side, collection: 'poolSnapshots', id: check.id,
          reason: `its ${field} ${preview(actual)} is not ${expected}, the indexed movement total for this pool at ${check.height}` });
      }
    }


    /**
     * The pool stocks of a full row at P against the pools that refresh published (summarizeExactPoolLiquidity, chain.ts
     * :2545): activePools counts pools whose exact liquidity is positive, which a positive 8-decimal liquidityUSD implies
     * and a zero exact liquidityUSDExact excludes; poolLiquidityUSD truncates the exact sum, which lies within one
     * 10^-8 step per pool above the sum of the published, truncated liquidities.
     */
    const poolStockProblem = (data, pools = new Map(), books = new Map(), bookSamples = []) => {
      let lower = 0, upper = 0, sum = 0n;
      for (const pool of pools.values()) {
        const liquidity = String(pool.data?.liquidityUSD ?? '');
        const exact = pool.data?.liquidityUSDExact;
        if (!/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(liquidity)) return `publishes pool ${pool.id} with a malformed liquidityUSD`;
        const value = decimalStringToScaled(liquidity);
        sum += value;
        if (value > 0n) lower += 1;
        if (exact === null || exact === undefined || /[1-9]/.test(String(exact))) upper += 1;
      }
      if (!Number.isSafeInteger(data.activePools) || data.activePools < lower || data.activePools > upper) {
        return `counted ${data.activePools} active pools, outside the [${lower}, ${upper}] its published pools allow`;
      }
      // The truncation of a sum exceeds the sum of the truncations by less than one step per pool, so by at most n - 1.
      const total = decimalStringToScaled(String(data.poolLiquidityUSD));
      if (total < sum || total > sum + BigInt(Math.max(0, pools.size - 1)) * 10_000_000_000n) {
        return `reported pool liquidity ${data.poolLiquidityUSD}, which its published pools (${scaledToString(sum, 8)} truncated per pool) cannot sum to`;
      }
      if (!Number.isSafeInteger(data.activeOrderBooks) || data.activeOrderBooks > books.size) return `counted ${data.activeOrderBooks} active books of ${books.size} published`;
      // Book liquidity is the exact sum of the books' active reserves, each sampled truncated (createOrderBookDocuments):
      // it covers the sampled books' liquidity, and every book sampled with a positive liquidity is active.
      let bookSum = 0n, bookActive = 0;
      for (const sample of bookSamples) {
        const value = String(sample?.data?.liquidityUSD ?? '');
        if (!/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(value)) return `sampled book ${sample?.id} with a malformed liquidityUSD`;
        bookSum += decimalStringToScaled(value);
        if (decimalStringToScaled(value) > 0n) bookActive += 1;
      }
      const bookTotal = decimalStringToScaled(String(data.orderBookLiquidityUSD));
      if (bookTotal < bookSum || data.activeOrderBooks < bookActive || (bookTotal > 0n && data.activeOrderBooks < 1) ||
          (data.activeOrderBooks === bookActive && bookTotal > bookSum + BigInt(Math.max(0, bookActive - 1)) * 10_000_000_000n)) {
        return `reported book liquidity ${data.orderBookLiquidityUSD} with ${data.activeOrderBooks} active books, which its sampled books ` +
          `(${scaledToString(bookSum, 8)}, ${bookActive} with liquidity) contradict`;
      }
      return null;
    };
    // Each database's core at P is one refresh's: an asset's and a pool's displayed price is its exact price, or '0' when
    // it has none (priceUSD: priceUSDExact ?? priceUSD, chain.ts:11159, :11251), and the core streams name exactly the
    // published assets and pools with their prices and APYs (createUpdateStreams :13163, createPriceStreamDocument :13137).
    const coreCoherence = { checked: 0 };
    const sourcePublication = {};
    for (const side of sides) {
      const problem = (id, reason) => addUnexplained({ kind: 'core-publication-inconsistent', side: side.name, collection: 'updatesStreams', id,
        reason: `the ${side.name} core at P ${reason}` });
      const assets = coreDocuments[side.name].assets ?? new Map(), pools = coreDocuments[side.name].poolXYKs ?? new Map();
      for (const [collection, rows] of [['assets', assets], ['poolXYKs', pools]]) {
        for (const [id, row] of rows) {
          coreCoherence.checked += 1;
          const exact = row.data?.priceUSDExact;
          const coherent = exact === null || exact === undefined ? row.data?.priceUSD === '0'
            : typeof exact === 'string' && /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(exact) && row.data?.priceUSD === exact;
          if (!coherent) problem(id, `publishes ${collection} ${id} with price ${preview(row.data?.priceUSD)} and exact price ${preview(exact)}, which one price map cannot give`);
        }
      }
      const stream = (id) => {
        const row = side.document('updatesStreams', id);
        if (!row || row.blockHeight !== P) return null;
        try { const data = JSON.parse(String(row.data?.data)); return data !== null && typeof data === 'object' && !Array.isArray(data) ? { row, data } : { row, data: null }; } catch { return { row, data: null }; }
      };
      const sameKeys = (data, keys) => data !== null && Object.keys(data).length === keys.size && Object.keys(data).every((key) => keys.has(key));
      const price = stream('price'), apy = stream('apy'), registration = stream('assetRegistration');
      if (price) {
        const exactPrices = price.row.data?.pricesExact;
        const wrong = !sameKeys(price.data, new Set(assets.keys())) || [...assets].some(([id, row]) => price.data[id] !== row.data?.priceUSD) ||
          exactPrices === null || typeof exactPrices !== 'object' ||
          !sameKeys(exactPrices, new Set([...assets].filter(([, row]) => typeof row.data?.priceUSDExact === 'string').map(([id]) => id))) ||
          [...assets].some(([id, row]) => typeof row.data?.priceUSDExact === 'string' && exactPrices[id] !== row.data.priceUSDExact);
        if (wrong) problem('price', 'publishes a price stream that is not its published assets\' prices');
      }
      if (apy && (!sameKeys(apy.data, new Set(pools.keys())) || [...pools].some(([id, row]) => apy.data[id] !== row.data?.strategicBonusApy))) {
        problem('apy', 'publishes an APY stream that is not its published pools\' APYs');
      }
      // Each registration is the asset's own: its address, name, symbol and decimals (createUpdateStreams :13169).
      const registered = (id, text) => {
        try {
          const value = JSON.parse(String(text));
          return value !== null && typeof value === 'object' && Object.keys(value).sort().join(',') === 'address,decimals,name,symbol' && value.address === id &&
            typeof value.name === 'string' && typeof value.symbol === 'string' && Number.isSafeInteger(value.decimals) && value.decimals >= 0;
        } catch { return false; }
      };
      if (registration && (!sameKeys(registration.data, new Set(assets.keys())) || [...assets.keys()].some((id) => !registered(id, registration.data[id])))) {
        problem('assetRegistration', 'publishes an asset registration stream that is not its published assets');
      }
      // An asset's pool liquidity is its reserves across the published pools (assetPoolLiquidity, chain.ts:9519).
      const reserves = new Map();
      const integer = (text) => (/^(?:0|[1-9][0-9]*)$/.test(String(text)) ? BigInt(String(text)) : null);
      for (const pool of pools.values()) {
        for (const [asset, field] of [[pool.data?.baseAssetId, 'baseAssetReserves'], [pool.data?.targetAssetId, 'targetAssetReserves']]) {
          const amount = integer(pool.data?.[field]);
          if (typeof asset === 'string' && amount !== null) reserves.set(asset, (reserves.get(asset) ?? 0n) + amount);
        }
      }
      for (const [id, row] of assets) {
        if (integer(row.data?.liquidity) !== (reserves.get(id) ?? 0n)) problem(id, `publishes asset ${id} with pool liquidity ${preview(row.data?.liquidity)}, not its reserves in the published pools`);
      }
      // Prices and liquidity from their sources. The refresh priced the assets it read (the ids and decimals its
      // assetRegistration stream records, createUpdateStreams :13169) from the reserves of the pools it published, with
      // the release's own deriveAssetPrices (the writer's derivePrices, chain.ts:9860), and valued each pool from those
      // marks (:9493-:9516, :11234): every published price and pool liquidity is recomputed, never only compared with
      // another published value. A core that cannot be recomputed is unexplained.
      {
        const registry = new Map(), poolReserves = [];
        let unusable = registration?.data ? null : 'publishes no usable asset registration stream';
        for (const id of assets.keys()) {
          let decimals;
          try { decimals = JSON.parse(String(registration?.data?.[id]))?.decimals; } catch { decimals = undefined; }
          // A precision is a u8 on chain (Number(human.precision), chain.ts:9455).
          if (id === release.HOURLY_HISTORY_ASSETS[0].id && decimals !== 18) {
            problem('assetRegistration', 'registers canonical XOR with a precision other than 18, contradicting its fee-burn and hourly-boundary unit');
          }
          if (Number.isSafeInteger(decimals) && decimals >= 0 && decimals <= 255) registry.set(id, { id, decimals });
          else unusable ??= `registers asset ${id} without usable decimals`;
        }
        for (const [id, pool] of pools) {
          const base = integer(pool.data?.baseAssetReserves), target = integer(pool.data?.targetAssetReserves);
          if (typeof pool.data?.baseAssetId !== 'string' || typeof pool.data?.targetAssetId !== 'string' ||
              id !== `${pool.data.baseAssetId}-${pool.data.targetAssetId}` || base === null || target === null || integer(pool.data?.poolTokenSupply) === null) {
            unusable ??= `publishes pool ${id} without its own assets, integer reserves or an integer token supply`;
          } else poolReserves.push({ baseAssetId: pool.data.baseAssetId, targetAssetId: pool.data.targetAssetId, baseAssetReserves: base, targetAssetReserves: target });
        }
        let derived = null;
        if (!unusable) {
          try { derived = corePublication(release.deriveAssetPrices, registry, poolReserves); } catch (error) {
            unusable = `holds registrations and reserves the release's price discovery rejects (${error instanceof Error ? error.message : String(error)})`;
          }
        }
        if (unusable) problem('assetRegistration', `${unusable}: its prices and liquidity cannot be recomputed from their sources`);
        else {
          sourcePublication[side.name] = derived;
          (coreCoherence.fromSources ??= {})[side.name] = { assets: registry.size, pools: poolReserves.length,
            priced: [...derived.assets.values()].filter((asset) => asset.priceUSDExact !== null).length };
          const given = (value) => (value === undefined ? null : value);
          for (const [id, row] of assets) {
            const expected = derived.assets.get(id);
            if (differingEconomics.complete && coreVolumes.has(id)) {
              const fields = coreVolumeFields(coreVolumes.get(id), reserves.get(id) ?? 0n, registry.get(id).decimals, expected.priceUSDExact);
              differingEconomics.coreAssets++;
              for (const [field, value] of Object.entries(fields)) {
                if (row.data?.[field] !== value) problem(id, `publishes asset ${id} with ${field} ${preview(row.data?.[field])}, but its indexed history and valued reserves give ${preview(value)}`);
              }
            }
            if (row.data?.priceUSD !== expected.priceUSD || given(row.data?.priceUSDExact) !== expected.priceUSDExact) {
              problem(id, `publishes asset ${id} at ${preview(row.data?.priceUSD)} (exact ${preview(row.data?.priceUSDExact)}), but its registered assets and ` +
                `published reserves give ${expected.priceUSDExact === null ? 'it no price' : expected.priceUSDExact}`);
            }
          }
          for (const [id, row] of pools) {
            const expected = { ...derived.pools.get(id) };
            expected.poolTokenPriceUSD = poolTokenPrice(expected.liquidityUSD, integer(row.data.poolTokenSupply));
            const wrong = Object.entries(expected).find(([field, value]) => given(row.data?.[field]) !== value);
            if (wrong) {
              problem(id, `publishes pool ${id} with ${wrong[0]} ${preview(row.data?.[wrong[0]])}, but its registered assets and published reserves ` +
                `give ${preview(wrong[1])}`);
            }
          }
        }
      }
    }
    for (const id of coreVolumes.keys()) { await cooperate(); retain(-(id.length * 2 + 192)); }
    coreVolumes.clear();
    for (const id of invalidOrders) { await cooperate(); retain(-(64 + id.length * 2)); }
    invalidOrders.clear();
    // A refresh that sampled at P sampled every asset, pool and book of the core it published at P, from the same state
    // (createAssetDocuments :11121, createPoolDocuments :11215, createOrderBookDocuments :11909).
    const inventory = { checked: 0 };
    for (const side of sides) {
      if (!(scheduleUncertainty ? sampling[side.name].has(P) : model.sampledAt(side.name, P))) continue;
      for (const [collection, chartCollection] of [['assets', 'assetSnapshots'], ['poolXYKs', 'poolSnapshots'], ['orderBooks', 'orderBookSnapshots']]) {
        for (const [id, core] of coreDocuments[side.name][collection] ?? new Map()) {
          inventory.checked += 1;
          const block = side.document(chartCollection, `${CHART_PREFIXES[chartCollection]}-${id}-BLOCK-${P}`);
          if (!block) {
            addUnexplained({ kind: 'chart-sample', side: side.name, collection: chartCollection, id, reason: `the ${side.name} refresh at P published this core row but holds no sample of it at P` });
            continue;
          }
          const data = core.data ?? {};
          const exactPrice = data.priceUSDExact === null || data.priceUSDExact === undefined ? String(data.priceUSD) : truncate8(String(data.priceUSDExact));
          const pairs = collection === 'assets'
            ? [['supply', data.supply, block.data?.supply], ['price', data.priceUSDExact === null || data.priceUSDExact === undefined ? String(data.priceUSD) : truncate8(String(data.priceUSDExact)), block.data?.priceUSD?.close]]
            : collection === 'poolXYKs' ? [...['baseAssetReserves', 'targetAssetReserves', 'poolTokenSupply', 'poolTokenPriceUSD', 'liquidityUSD']
              .map((field) => [field, data[field], block.data?.[field]]), ['price', exactPrice, block.data?.priceUSD?.close]]
              : data.priceExact === null || data.priceExact === undefined ? [['price', String(data.price), block.data?.price?.close]] : [];
          const wrong = pairs.find(([, left, right]) => canonical(left) !== canonical(right));
          if (wrong) addUnexplained({ kind: 'chart-sample', side: side.name, collection: chartCollection, id, reason: `the ${side.name} sample at P records ${wrong[0]} ${preview(wrong[2])}, but its core at P ${preview(wrong[1])}` });
        }
      }
    }
    // ...and nothing else: every sample at P is of an entity that refresh published, and its full network rows count the
    // assets it published (listedAssets is assets.size, chain.ts:9541).
    for (const side of sides) {
      if (!(scheduleUncertainty ? sampling[side.name].has(P) : model.sampledAt(side.name, P))) continue;
      for (const [collection, chartCollection] of [['assets', 'assetSnapshots'], ['poolXYKs', 'poolSnapshots'], ['orderBooks', 'orderBookSnapshots']]) {
        const published = coreDocuments[side.name][collection] ?? new Map();
        for (const entityId of sampledAtP[side.name][chartCollection]) {
          if (!published.has(entityId)) {
            addUnexplained({ kind: 'chart-sample', side: side.name, collection: chartCollection, id: entityId, reason: `the ${side.name} sample at P is of an entity its core at P does not publish` });
          }
        }
      }
      const assetsAtP = (coreDocuments[side.name].assets ?? new Map()).size;
      for (const type of TIME_TYPES) {
        const width = SNAPSHOT_WINDOW_SECONDS[type];
        const row = side.document('networkSnapshots', `network-all-${type}-${Math.floor(privateState.timestamp / width) * width}`);
        // The sampling refresh at P wrote the full row of every type (createNetworkSnapshotDocuments :12096).
        if (row?.blockHeight !== P || row.timestamp !== privateState.timestamp || row.data?.listedAssets === undefined) {
          addUnexplained({ kind: 'network-sample', side: side.name, collection: 'networkSnapshots', id: `network-all-${type}-${Math.floor(privateState.timestamp / width) * width}`,
            reason: `the ${side.name} refresh at P sampled but its full ${type} row at P is missing` });
          continue;
        }
        if (row.data.listedAssets !== assetsAtP) {
          addUnexplained({ kind: 'network-sample', side: side.name, collection: 'networkSnapshots', id: row.id, reason: `the ${side.name} refresh at P counted ${row.data.listedAssets} listed assets but published ${assetsAtP}` });
        }
        const bookSamples = [...(coreDocuments[side.name].orderBooks ?? new Map()).keys()]
          .map((id) => side.document('orderBookSnapshots', `orderBook-${id}-BLOCK-${P}`)).filter(Boolean);
        const stock = poolStockProblem(row.data, coreDocuments[side.name].poolXYKs, coreDocuments[side.name].orderBooks, bookSamples);
        if (stock) addUnexplained({ kind: 'network-sample', side: side.name, collection: 'networkSnapshots', id: row.id, reason: `the ${side.name} refresh at P ${stock}` });
        // ...and its pool stocks are exactly what its registered assets and published reserves give (summarizeExactPoolLiquidity
        // over the exact liquidity of every pool, chain.ts:9525): not only within the published, truncated values' bounds.
        const derived = sourcePublication[side.name];
        if (derived && (row.data.poolLiquidityUSD !== derived.poolLiquidityUSD || row.data.activePools !== derived.activePools)) {
          addUnexplained({ kind: 'network-sample', side: side.name, collection: 'networkSnapshots', id: row.id, reason: `the ${side.name} refresh at P reported ` +
            `${preview(row.data.activePools)} active pools and pool liquidity ${preview(row.data.poolLiquidityUSD)}, but its registered assets and published ` +
            `reserves give ${derived.activePools} and ${derived.poolLiquidityUSD}` });
        }
      }
    }
    // Every hour that completed after the databases' windows began is closed for every target of the hourly catalogue
    // (prepareAssetHourlyCloseDocuments :6338, in the block transaction of the hour's next block) once the catalogue
    // held that target.
    const closes = { boundaries: 0, rowsChecked: 0, replayed: 0 };
    let missingHourlyMetadata = null;
    let uncertainHourlyPool = null;
    {
      const catalogue = privateSide.document('updatesStreams', 'hourlyHistoryTargets-v1');
      const catalogued = Array.isArray(catalogue?.data?.targets) ? catalogue.data.targets.filter((target) => typeof target?.id === 'string') : [];
      const base = (release.HOURLY_HISTORY_ASSETS ?? []).map((target) => ({ id: target.id, symbol: target.symbol }));
      // The stored catalogue is the writer's (readHourlyHistoryTargets :6305): validated, and it always holds the base targets.
      for (const side of sides) {
        const stored = side.document('updatesStreams', 'hourlyHistoryTargets-v1');
        if (!stored) continue;
        let problem = null;
        try {
          if (stored.data?.id !== 'hourlyHistoryTargets-v1' || !Number.isSafeInteger(stored.blockHeight) || stored.blockHeight < 0 || stored.blockHeight > P) problem = 'is malformed';
          else {
            const targets = release.validateHourlyHistoryTargets(stored.data.targets);
            if (!base.every((target) => targets.some((item) => item.id === target.id && item.symbol === target.symbol))) problem = 'lacks a base target';
          }
        } catch (error) { problem = `is invalid (${error instanceof Error ? error.message : String(error)})`; }
        if (problem) addUnexplained({ kind: 'stats-state', side: side.name, collection: 'updatesStreams', id: 'hourlyHistoryTargets-v1', reason: `the ${side.name} hourly target catalogue ${problem}` });
      }
      const baseIds = new Set(base.map((target) => target.id));
      /**
       * The writer's evidence of one close (buildAssetHourlyCloseDocumentsAtBoundary, hourly-history.ts:326): its
       * availability, the market status it implies, the metadata it read (none exactly when unavailable), and the
       * boundary's denomination (a positive integer, read exactly; chain.ts:6364).
       */
      const closeEvidenceProblem = (evidence, denominator, target) => {
        const availability = evidence.availability, status = evidence.marketStatus;
        if (!['priced', 'metadata-unavailable', 'price-unavailable'].includes(availability)) return 'holds a close with an unknown availability';
        if ((availability === 'priced') !== (status === 'priced') ||
            !['priced', 'unknown', 'liquidity-gate-or-route-unavailable', 'no-observed-pool'].includes(status)) {
          return 'holds a close whose market status contradicts its availability';
        }
        const metadata = availability !== 'metadata-unavailable';
        if (!metadata && target.id === base[0]?.id) return 'holds a boundary close without the canonical XOR metadata required to select targets';
        if (metadata !== (typeof evidence.symbol === 'string' && evidence.symbol.length > 0) ||
            metadata !== (Number.isSafeInteger(evidence.decimals) && evidence.decimals >= 0 && evidence.decimals <= 36) ||
            (!metadata && (evidence.symbol !== null || evidence.decimals !== null))) return 'holds a close whose metadata contradicts its availability';
        // A base target's metadata is its canonical one (validateMetadata, hourly-history.ts:105); XOR has 18 decimals (:135).
        if (metadata && baseIds.has(target.id) && (evidence.symbol !== target.symbol || (target.id === base[0]?.id && evidence.decimals !== 18))) {
          return 'holds a close whose metadata is not its target\'s canonical one';
        }
        // The boundary reads every pool (xorPoolsComplete), so each close records its pool observations (:352).
        const count = evidence.poolObservationCount;
        const reserves = /^(?:0|[1-9][0-9]*)$/;
        if (!Number.isSafeInteger(count) || count < 0 || evidence.poolObservationsTruncated !== (count > 16) || !Array.isArray(evidence.pools) ||
            evidence.pools.length !== Math.min(count, 16) || !evidence.pools.every((pool) => pool && typeof pool.baseAssetId === 'string' &&
              typeof pool.targetAssetId === 'string' && reserves.test(String(pool.baseAssetReserves)) && reserves.test(String(pool.targetAssetReserves)))) {
          return 'holds a close whose pool observations are malformed';
        }
        if (typeof denominator !== 'string' || !DENOMINATOR.test(denominator)) return 'holds a close without the boundary\'s exact denomination';
        return null;
      };
      const hashAt = (height) => privateSide.document('networkSnapshots', `block-${height}`)?.data?.accountCreationEvents?.blockHash;
      // The boundaries: every block from the windows on that completed an hour, with the times of the block before it and its own.
      const boundaries = [];
      let previous = blockTimestamp(windowsFrom);
      for (let height = windowsFrom + 1; height <= P; height += 1) {
        const at = blockTimestamp(height);
        await cooperate();
        if (Math.floor(at / 3_600) > Math.floor(previous / 3_600)) {
          boundaries.push({ height, previous, at });
          retain(96);
        }
        previous = at;
      }
      closes.boundaries = boundaries.length;
      // Each boundary's closes are read once per side (the cache holds one boundary's rows at a time).
      const closeRows = new Map();
      let closeBytes = 0;
      const clearCloses = () => {
        closeRows.clear();
        retain(-closeBytes);
        closeBytes = 0;
      };
      const closeRow = (side, id) => {
        const key = `${side.name}\u0000${id}`;
        if (!closeRows.has(key)) closeRows.set(key, side.document('assetSnapshots', id, (length) => {
          const bytes = key.length * 2 + length * 4 + 256;
          retain(bytes);
          closeBytes += bytes;
        }));
        return closeRows.get(key);
      };
      // The catalogue only grows; it is rewritten in the transaction of the boundary that changed it, stamped at that block.
      // A catalogued target is closed at every boundary from the first one that closed it (on either side) on, and at
      // every boundary from the catalogue's own block on (hourlyTargetSchedule).
      const schedule = hourlyTargetSchedule({ boundaries, base, windowsFrom, cooperate, firstClose: (assetId) => retainedCloses.get(assetId),
        catalogue: catalogue ? { blockHeight: catalogue.blockHeight, timestamp: catalogue.timestamp, targets: catalogued } : null,
        closed: (assetId, index) => sides.some((side) => hasCloseEvidence(side.document('assetSnapshots', release.assetHourlyCloseId(assetId, boundaries[index].previous)))) });
      for (const [index, { height, previous, at }] of boundaries.entries()) {
        clearCloses();
        const { required, grown } = await schedule.atBoundary(index);
        {
          const before = height - 1;
          const denominators = new Set();
          const pinned = evidence.loaded.hourlyMetadata?.get(before);
          const canonicalHash = hashAt(before) ?? privateSide.document('networkSnapshots', `block-${height}`)?.data?.accountCreationEvents?.parentHash;
          if (pinned && pinned.hash !== canonicalHash) throw new ComparisonError('evidence', `Pinned hourly metadata at ${before} does not match the canonical boundary block`);
          const boundaryState = {};
          for (const side of sides) {
            const entries = [];
            for (const target of required.values()) {
              await cooperate();
              entries.push([target.id, closeRow(side, release.assetHourlyCloseId(target.id, previous))?.data?.closeEvidence]);
            }
            const state = hourlyBoundaryEvidence(base[0].id, entries, pinned?.decimals);
            if (!state.reason && !state.missing) Object.assign(state, boundaryRouteProblem(release, state));
            boundaryState[side.name] = state;
            if (state.reason) addUnexplained({ kind: 'chart-sample', side: side.name, collection: 'assetSnapshots',
              id: release.assetHourlyCloseId(state.target, previous), reason: `the ${side.name} database ${state.reason} at boundary ${height}` });
            else if (state.missing) missingHourlyMetadata ??= { side: side.name, height: before, assetId: state.missing };
            else if (state.uncertain) uncertainHourlyPool ??= { side: side.name, height: before, ...state.uncertain };
          }
          for (const target of required.values()) {
            await cooperate();
            const id = release.assetHourlyCloseId(target.id, previous);
            closes.rowsChecked += 1;
            for (const side of sides) {
              const row = closeRow(side, id);
              const evidence = row?.data?.closeEvidence;
              const state = boundaryState[side.name];
              const close = row?.data?.priceUSD?.close;
              const sampleDenominator = sampling[side.name].get(before)?.denominators.values().next().value;
              const wrong = !hasCloseEvidence(row) ? 'lacks the close'
                : row.blockHeight !== height || row.timestamp !== previous || evidence.blockHeight !== before || evidence.nextBlockHeight !== height ||
                  evidence.timestamp !== previous || evidence.nextTimestamp !== at || evidence.completedAt !== (Math.floor(previous / 3_600) + 1) * 3_600 ||
                  evidence.genesisHash !== release.HOURLY_HISTORY_GENESIS || evidence.requestedSymbol !== target.symbol ||
                  (hashAt(before) !== undefined && evidence.blockHash !== hashAt(before)) || (hashAt(height) !== undefined && evidence.nextBlockHash !== hashAt(height))
                  ? 'holds a close whose evidence is not the boundary\'s blocks'
                  : (evidence.availability === 'priced') !== (typeof close === 'string' && /^(?:[1-9][0-9]*(?:\.[0-9]*[1-9])?|0\.[0-9]*[1-9])$/.test(close)) || (evidence.availability !== 'priced' && close !== null)
                    ? 'holds a close whose price contradicts its availability'
                    : closeEvidenceProblem(evidence, row.data?.denominator, target)
                      ?? (sampleDenominator != null && sampleDenominator !== row.data?.denominator
                        ? `holds a denomination that disagrees with its successful asset BLOCK read at ${before}` : null)
                      // ...and it is exactly the close the release's own boundary writer builds from what it records: its
                      // price from its recorded route, its market status, direct XOR pool and pool observations.
                      ?? (!state.reason && !state.missing ? hourlyCloseReplayProblem(release, row, target, (assetId) => state.decimals.get(assetId)) : null)
                      // A target first closed here, after a boundary that did not close it, was selected from this boundary's
                      // pinned state: its metadata and a direct XOR pool above one XOR (selectHourlyHistoryTargets :155).
                      ?? (grown.has(target.id) ? selectedTargetProblem(evidence) : null);
              if (wrong) addUnexplained({ kind: 'chart-sample', side: side.name, collection: 'assetSnapshots', id, reason: `the ${side.name} database ${wrong} of the hour that completed at ${height}` });
              else if (!state.reason && !state.missing) {
                closes.replayed += 1;
                const sample = ctx.blockSample(side.name, 'assetSnapshots', target.id, before);
                if (sample && sample.data?.priceUSD?.close !== (close === null ? '0' : truncate8(close))) {
                  addUnexplained({ kind: 'chart-sample', side: side.name, collection: 'assetSnapshots', id: sample.id,
                    reason: `its sampled price at ${before} disagrees with its finalized price at that same block` });
                }
              }
              if (row?.data?.denominator !== undefined) denominators.add(`${side.name}:${row.data.denominator}`);
            }
          }
          if (new Set([...denominators].map((item) => item.split(':').slice(1).join(':'))).size > 1) {
            addUnexplained({ kind: 'chart-sample', collection: 'assetSnapshots', reason: `the closes of the hour that completed at ${height} name different denominations` });
          }
        }
      }
      clearCloses();
      retain(-boundaries.length * 96);
      boundaries.length = 0;
      for (const reason of schedule.problems) {
        addUnexplained({ kind: 'stats-state', collection: 'updatesStreams', id: 'hourlyHistoryTargets-v1', reason: `the hourly target catalogue ${reason}` });
      }
      // The catalogue only grows: every target a retained close names is in it.
      const catalogueIds = new Set(catalogued.map((target) => target.id));
      for (const [assetId] of retainedCloses) {
        await cooperate();
        if (!baseIds.has(assetId) && !catalogueIds.has(assetId)) {
          addUnexplained({ kind: 'stats-state', collection: 'updatesStreams', id: 'hourlyHistoryTargets-v1',
            reason: `a retained hourly close names ${assetId}, which the final hourly target catalogue lacks` });
        }
      }
      // The writer stores the catalogue in the transaction of the first boundary it closes (prepareAssetHourlyCloseDocuments
      // :6386): once a boundary completed, each database holds it.
      if (closes.boundaries) {
        for (const side of sides) {
          if (!side.document('updatesStreams', 'hourlyHistoryTargets-v1')) {
            addUnexplained({ kind: 'stats-state', side: side.name, collection: 'updatesStreams', id: 'hourlyHistoryTargets-v1',
              reason: `the ${side.name} database closed hours but holds no hourly target catalogue` });
          }
        }
      }
    }

    // Each database's published core must be the one the production reader serves, and digest its own core rows.
    const recompute = (rows) => release.statsEvidenceDigest(rows.slice().sort((a, b) => (a.key < b.key ? -1 : 1)));
    const recomputed = { private: recompute(coreDigests.private), reference: recompute(coreDigests.reference) };
    const coreConsistency = {};
    const markerValid = {};
    for (const side of sides) {
      const marker = markers[side.name];
      const data = marker?.data ?? {};
      const streams = CORE_STREAMS.size === [...CORE_STREAMS].filter((id) => coreDigests[side.name].some((row) => row.key === `updatesStreams/${id}`)).length;
      markerValid[side.name] = Boolean(marker && marker.blockHeight === P && marker.timestamp === null && data.id === release.STATS_RECONCILIATION_ID &&
        data.schema === CORE_MARKER_SCHEMA && data.admissionDigest === admissionDigest && data.policyHash === admissions[side.name]?.policy?.policyHash &&
        data.block === P && data.hash === privateState.hash && data.ready === true && typeof data.generation === 'string' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(data.generation) &&
        Number.isSafeInteger(data.rows) && data.rows >= CORE_STREAMS.size && Object.hasOwn(data, 'nominatorCount') &&
        (data.nominatorCount === null || (Number.isSafeInteger(data.nominatorCount) && data.nominatorCount >= 0 && data.nominatorCount <= 0x7fffffff)) &&
        Object.hasOwn(data, 'closedVaultHistorySha256') &&
        (data.closedVaultHistorySha256 === null || (typeof data.closedVaultHistorySha256 === 'string' && /^[a-f0-9]{64}$/.test(data.closedVaultHistorySha256))));
      const holds = markerValid[side.name] && streams && coreRowProblems[side.name] === 0 &&
        data.normalizedRowsSha256 === recomputed[side.name] && data.rows === coreDigests[side.name].length;
      coreConsistency[side.name] = { coreRows: coreDigests[side.name].length, coreRowsNotAtP: coreRowProblems[side.name], streams,
        recomputedSha256: recomputed[side.name], publishedSha256: data.normalizedRowsSha256 ?? null, publishedRows: data.rows ?? null,
        markerValid: markerValid[side.name], holds };
      if (!holds) {
        addUnexplained({ kind: 'core-publication-inconsistent', collection: 'updatesStreams', id: release.STATS_RECONCILIATION_ID,
          reason: `the ${side.name} database's published core is not a valid receipt of its stored core rows at P` });
      }
      for (const problem of statsState[side.name].problems) addUnexplained({ kind: 'stats-state', side: side.name, reason: problem });
      if (blockMarkerProblems[side.name]) {
        addUnexplained({ kind: 'stats-state', side: side.name, reason: `${blockMarkerProblems[side.name]} BLOCK rows of the windows or of P lack a valid account-creation marker` });
      }
    }
    if (markers.differing) {
      const { privateDoc, referenceDoc, diffs } = markers.differing;
      settle('updatesStreams', release.STATS_RECONCILIATION_ID, privateDoc, referenceDoc, diffs,
        privateDoc && referenceDoc ? classifyReconciliationMarker({ diffs, privateDoc, referenceDoc, recomputed, valid: markerValid })
          : { verdict: 'unexplained', reason: 'a reconciliation marker exists on one side only' });
    }

    // Collection counts may differ only by their documents; a drift both inherit is recorded, not a session difference.
    const countChecks = {};
    for (const collection of release.INDEXER_COLLECTIONS) {
      const counter = documents[collection] ?? newCounter();
      const stored = { private: countValues.private[collection] ?? 0, reference: countValues.reference[collection] ?? 0 };
      const actual = { private: counter.private, reference: counter.reference };
      const valid = [stored.private, stored.reference].every((value) => Number.isSafeInteger(value) && value >= 0);
      const drift = valid ? { private: stored.private - actual.private, reference: stored.reference - actual.reference } : null;
      const check = (countChecks[collection] = { stored, actual, drift, consistent: valid && drift.private === drift.reference });
      let reason = check.consistent ? null : 'the stored collection counts differ by other than their documents';
      if (!reason && stored.private !== stored.reference && oneSidedUnexplained[collection]) reason = 'the collection counts differ through unexplained documents';
      // The repository writes a collection's count key in every transaction that inserts into it (rocksdb.ts:1934): a side
      // holding documents the other lacks inserted them, so it holds the key.
      if (!reason && ((counter.onlyPrivate > 0 && countValues.private[collection] === undefined) ||
          (counter.onlyReference > 0 && countValues.reference[collection] === undefined))) {
        reason = 'a side holds documents of this collection the other lacks, but no collection count';
      }
      // Each insertion after the clone incremented the count (rocksdb.ts:1937): it is at least their number.
      const inserted = { private: provableInsertions.private[collection] ?? 0, reference: provableInsertions.reference[collection] ?? 0 };
      if (inserted.private || inserted.reference) check.insertedAfterClone = inserted;
      if (!reason && (stored.private < inserted.private || stored.reference < inserted.reference)) {
        reason = 'a stored collection count is below the documents that side inserted after the clone';
      }
      // The repository rewrites a count only in a transaction that inserts or deletes (rocksdb.ts:1937, :1990), and both
      // writers encode an integer alike: equal counts in other bytes were rewritten by no modelled write.
      if (!reason && pendingCounts.get(collection) === 'encodingOnly') {
        reason = 'a collection count was re-encoded although its value agrees: no insertion or deletion of either writer rewrote it';
      }
      if (reason) addUnexplained({ kind: 'count-inconsistent', collection, reason, stored, actual });
      if (pendingCounts.has(collection)) {
        const metaCounter = bump(metaKeys, 'count');
        // A count key one side lacks is explained only by documents that differ.
        const presence = pendingCounts.get(collection) === 'presence';
        if (!reason && presence && counter.private === counter.reference && counter.onlyPrivate === 0 && counter.onlyReference === 0) {
          reason = 'a collection count key exists on one side only although its documents agree';
          addUnexplained({ kind: 'count-inconsistent', collection, reason, stored, actual });
        }
        if (reason) metaCounter.unexplained += 1;
        else if (unresolvedCollections.has(collection) && (presence || stored.private !== stored.reference)) countUndecided(metaCounter);
        else metaCounter[presence ? 'allowlisted' : pendingCounts.get(collection)] += 1;
      }
      check.consistent = !reason;
    }

    // Index prefix counts: every prefix a differing document moves, and every differing one, must differ by exactly
    // that movement; a differing count key outside the counted definitions is unexplained.
    const indexCountChecks = [];
    const countKeyVerdicts = { allowlisted: 0, unexplained: 0 };
    const affected = expectedCountDelta;
    for (const [keyHex, item] of differingCountKeys) {
      await cooperate();
      if (!affected.has(keyHex)) affected.set(keyHex, { parts: item.parts, delta: 0, documents: [] });
    }
    for (const [keyHex, entry] of affected) {
      await cooperate();
      const key = Buffer.from(keyHex, 'hex');
      const defined = canonical(countKeyParts(['x', ...entry.parts.slice(2), 'order', 'id'])) === canonical(entry.parts);
      const raw = Object.fromEntries(sides.map((side) => [side.name, side.reader.get(key)]));
      // An absent prefix count is zero; a present one is a positive integer (the repository removes it at zero).
      const values = Object.fromEntries(sides.map((side) => [side.name, raw[side.name] === null ? 0 : release.unpack(raw[side.name])]));
      const valid = sides.every((side) => raw[side.name] === null || isCount(values[side.name]));
      const relevant = differingCountKeys.has(keyHex) || entry.delta !== 0;
      let allowed = true, undecided = false;
      for (const identity of entry.documents) {
        const slash = identity.indexOf('/');
        const flags = flagsOf(identity.slice(0, slash), identity.slice(slash + 1));
        if (flags & UNDECIDED) undecided = true;
        else if (!(flags & ALLOWED)) { allowed = false; break; }
      }
      let reason = null;
      if (!defined) reason = 'an index prefix count outside the counted index definitions';
      else if (!valid) reason = 'an index prefix count is not a positive integer';
      else if (values.private - values.reference !== entry.delta) reason = `an index prefix count differs by ${values.private - values.reference}, its documents by ${entry.delta}`;
      // A side counts at least the entries only its own documents hold: it inserted them (rocksdb.ts:1878).
      else if (entry.own && (values.private < entry.own.private || values.reference < entry.own.reference)) reason = 'an index prefix count is below the entries only its own documents hold';
      else if (!allowed && values.private !== values.reference) reason = 'an index prefix count differs through unexplained documents';
      // Only a document that moves a prefix rewrites its count: one no differing document moves keeps its bytes.
      else if (differingCountKeys.has(keyHex) && !entry.documents.length) reason = 'an index prefix count was rewritten although no differing document moves it';
      if (relevant && indexCountChecks.length < DETAIL_LIMIT) indexCountChecks.push({ key: preview(entry.parts, 300), stored: values, expectedDelta: entry.delta });
      if (reason) {
        countKeyVerdicts.unexplained += 1;
        if (differingCountKeys.has(keyHex)) bump(metaKeys, 'indexCount').unexplained += 1;
        addUnexplained({ kind: 'meta-indexCount', key: preview(entry.parts, 400), reason, stored: values, expectedDelta: entry.delta });
      } else if (differingCountKeys.has(keyHex)) {
        if (undecided) {
          countUndecided(countKeyVerdicts);
          countUndecided(bump(metaKeys, 'indexCount'));
        } else {
          countKeyVerdicts.allowlisted += 1;
          bump(metaKeys, 'indexCount').allowlisted += 1;
        }
      }
    }

    // ...and every counted prefix holds at least the entries its side inserted after the clone, differing or not.
    for (const [keyHex, entry] of provablePrefixes) {
      await cooperate();
      const key = Buffer.from(keyHex, 'hex');
      for (const side of sides) {
        const raw = side.reader.get(key);
        const value = raw === null ? 0 : release.unpack(raw);
        if (!entry[side.name] || (isCount(value) && value >= entry[side.name])) continue;
        countKeyVerdicts.unexplained += 1;
        addUnexplained({ kind: 'meta-indexCount', side: side.name, key: preview(entry.parts, 400),
          reason: `an index prefix count is below the ${entry[side.name]} entries the ${side.name} writer inserted after the clone`, stored: preview(value) });
      }
    }

    const historyGroups = {};
    for (const group of HISTORY_GROUPS) historyGroups[group] = groups[group] ?? newCounter();
    const historyClean = HISTORY_GROUPS.every((group) => {
      const counter = historyGroups[group];
      const bookkeeping = group === 'chainState' ? counter.allowlisted : 0;
      return counter.unexplained === 0 && counter.allowlisted === bookkeeping && counter.onlyPrivate === 0 && counter.onlyReference === 0;
    });
    if (!scheduleUncertainty) summarizeHistories();
    if (scheduleUncertainty && !unexplained.total) throw scheduleUncertainty;
    if (missingHourlyMetadata && !unexplained.total) {
      throw new ComparisonError('inconclusive-hourly-metadata',
        `No boundary close or independently pinned metadata supplies precision for route asset ${missingHourlyMetadata.assetId} at ${missingHourlyMetadata.height}`,
        missingHourlyMetadata);
    }
    if (uncertainHourlyPool && !unexplained.total) {
      throw new ComparisonError('inconclusive-hourly-pool-state',
        `The boundary close for ${uncertainHourlyPool.assetId} at ${uncertainHourlyPool.height} depends on ${uncertainHourlyPool.input}`,
        uncertainHourlyPool);
    }
    if (uncertainPoolRegistration && !unexplained.total) {
      throw new ComparisonError('inconclusive-pool-target-registration',
        `No complete registration inventory establishes the zero-priced pool target ${uncertainPoolRegistration.target} at ${uncertainPoolRegistration.height}`,
        uncertainPoolRegistration);
    }
    const requiredIdentical = unexplained.total === 0;
    const historyIdentical = requiredIdentical && historyClean;

    const renderMeasurement = () => {
      const output = {};
      for (const [windowName, families] of Object.entries(measurement)) {
        output[windowName] = {};
        for (const [family, entry] of Object.entries(families)) {
          if (windowName === 'run') { output[windowName][family] = entry; continue; }
          const buckets = [...entry.buckets.entries()].sort((a, b) => a[0] - b[0]);
          output[windowName][family] = {
            rows: entry.rows, onlyReference: entry.onlyReference, onlyPrivate: entry.onlyPrivate, differing: entry.differing,
            bucketCount: buckets.length, bucketsItemizedLimit: BUCKET_LIMIT, rowsInOmittedBuckets: entry.rowsInOmittedBuckets,
            buckets: buckets.map(([bucket, counts]) => ({ bucket,
              ...(entry.bucketType && entry.bucketType !== 'BLOCK' ? { start: new Date(bucket * 1000).toISOString() } : {}), ...counts })),
            fields: Object.fromEntries([...entry.fields.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))),
            examples: entry.examples,
          };
        }
      }
      return output;
    };

    return {
      scope: SCOPE,
      databases: {
        private: { directory: privateDirectory, realPath: identities.private.real, manifest: manifests.private, sequence: privateReader.sequence().toString(),
          sequenceBounds: (({ checkpoint, last }) => ({ checkpoint: checkpoint.toString(), last: last.toString() }))(privateReader.sequenceBounds()),
          formatVersion: privateSide.formatVersion, open: { strict: true } },
        reference: { directory: referenceDirectory, realPath: identities.reference.real, manifest: manifests.reference,
          alignedSequence: alignment.sequence.toString(), sequenceBounds: alignment.bounds, heightsAtBounds: alignment.heights,
          strictOpen: alignment.strictOpen, probes: alignment.probes, formatVersion: referenceSide.formatVersion,
          open: { allowIncompleteTail: true, throughSequence: alignment.sequence.toString() } },
        sameDatabaseId: true,
      },
      checkpoint: { height: P, hash: privateState.hash, timestamp: privateState.timestamp, genesisHash: privateState.genesisHash,
        chainIdentityEqual: true, admissionDigest, statsState, evidence: evidence.record, markerChecks },
      windows: windows.map((window) => ({ ...window, evidence: windowEvidence[window.name] })),
      restartHistories: scheduleUncertainty ? null : windowEvidence.combinations ?? null,
      ...(scheduleUncertainty ? { scheduleUncertainty: { code: scheduleUncertainty.code, details: scheduleUncertainty.details } } : {}),
      sampleIntervalBlocks: SNAPSHOT_INTERVAL_BLOCKS,
      counts: { documents, groups, indexKeys, metaKeys, otherKeys, keysScanned: keys },
      requiredIdenticalEvidence: { historyGroups, windowHistory, rollingHorizon: windowEvidence.rollingHorizon ?? null,
        calendarSeals: windowEvidence.calendarSeals ?? null,
        hourlyCloses: { ...hourlyCloses, mandatory: closes }, inventoryAtP: inventory, notes,
        coreCoherence, orderHistory, assetEconomics: economicsEvidence, differingEconomics, refreshes: { private: sampling.private.size, reference: sampling.reference.size },
        metadata: metadataValues },
      consistency: { ...consistency, suffixDocuments: suffixChecks, collectionCounts: countChecks, indexCounts: indexCountChecks, coreReconciliation: coreConsistency,
        indexVerdicts, countKeyVerdicts, retainedBytes: memory.retainedBytes },
      encodingOnly: encoding,
      allowlisted: { ...allowlisted, families: FAMILY_DESCRIPTIONS },
      measurement: renderMeasurement(),
      unexplained: { ...unexplained, details: unexplainedList },
      timing: (memoryCheck('before returning the comparison'), timing()),
      verdicts: { historyIdentical, requiredIdentical },
    };
  } catch (error) {
    memory.memorySample();
    error.timing = timing();
    throw error;
  } finally {
    for (const reader of readers) reader.close();
  }
}
