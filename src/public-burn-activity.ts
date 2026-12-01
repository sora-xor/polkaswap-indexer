import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { TONSWAP_START_BLOCK } from './tonswap-burn.js';
import { isAbsolute } from 'node:path';
import { burnAtoms, formatBurnAtoms } from './burn-recovery.js';
import type { IndexerDocument } from './repository/types.js';
import { isNonzeroCanonicalSubstrateHash } from './soraIdentity.js';
import { statsEvidenceDigest, STATS_CURSOR_ID, type StatsRecoveryAdmission } from './stats-recovery.js';

interface PublicBurnActivity {
  startBlock: number;
  throughBlock: number;
  throughTimestamp: number;
  burnCount: number;
  burnedXor: string;
  tonswapCount: number;
  tonswapXor: string;
}

export interface VerifiedPublicBurnPrefix {
  activity: PublicBurnActivity;
  admissionDigest: string;
  throughHash: string;
  startParentHash: string;
  sha256: string;
}

const SHA = /^[a-f0-9]{64}$/;
const uint = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 2_147_483_647;

function parseActivity(raw: unknown): PublicBurnActivity | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { startBlock, throughBlock, throughTimestamp, burnCount, burnedXor, tonswapCount, tonswapXor } = raw as Record<string, unknown>;
  if (!uint(startBlock) || !startBlock || !uint(throughBlock) || startBlock > throughBlock ||
      !uint(throughTimestamp) || !throughTimestamp || !uint(burnCount) || !uint(tonswapCount) ||
      tonswapCount > burnCount || typeof burnedXor !== 'string' || typeof tonswapXor !== 'string') return null;
  try {
    const all = burnAtoms(burnedXor), ts = burnAtoms(tonswapXor);
    if (formatBurnAtoms(all) !== burnedXor || formatBurnAtoms(ts) !== tonswapXor ||
        ts > all || (!burnCount && all !== 0n) || (!tonswapCount && ts !== 0n) ||
        (burnCount === tonswapCount && ts !== all)) return null;
  } catch { return null; }
  return { startBlock, throughBlock, throughTimestamp, burnCount, burnedXor, tonswapCount, tonswapXor };
}

/** Read the optional operator-pinned, owner-free archive aggregate once when the canonical worker starts. */
export function loadPublicBurnPrefix(path: string | undefined, pin: string | undefined,
  admission: StatsRecoveryAdmission): VerifiedPublicBurnPrefix | null {
  if (path === undefined && pin === undefined) return null;
  if (!path || !isAbsolute(path) || !pin || !SHA.test(pin)) throw new Error('Public burn prefix requires an absolute path and SHA-256 pin');
  return decodePublicBurnPrefix(readPrefixFile(path, pin, false), pin, admission, false);
}

/** Read only the bounded regular file selected by its configured checksum. */
function readPrefixFile(path: string, pin: string, requireRoot: boolean): Record<string, unknown> {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let raw: Buffer;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < 1 || stat.size > 8192 || (requireRoot && (stat.uid !== 0 || (stat.mode & 0o022) !== 0))) throw new Error('Invalid public burn prefix file');
    raw = readFileSync(fd);
  } finally { closeSync(fd); }
  if (raw.length > 8192 || createHash('sha256').update(raw).digest('hex') !== pin) throw new Error('Public burn prefix SHA-256 mismatch');
  const json = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  const row = JSON.parse(json) as Record<string, unknown>;
  // All accepted keys and scalar strings are whitespace-free. Allow pretty-printing, reject duplicate keys and lossy numbers.
  if (!row || Array.isArray(row) || typeof row !== 'object' || JSON.stringify(row) !== json.replace(/[ \t\r\n]/g, '')) throw new Error('Invalid public burn prefix JSON encoding');
  return row;
}

/** Both archive formats share exact amount, field, hash and recovery admission checks. */
function decodePublicBurnPrefix(row: Record<string, unknown>, pin: string, admission: StatsRecoveryAdmission, historical: boolean): VerifiedPublicBurnPrefix {
  const activity = parseActivity(row);
  const digest = statsEvidenceDigest(admission);
  if (!activity || Object.keys(row).length !== 14 || row.schema !== (historical ? 'pi-historical-burn-campaign-prefix-v1' : 'pi-public-burn-prefix-v1') ||
      row.genesisHash !== admission.policy.genesisHash || row.policyHash !== admission.policy.policyHash ||
      row.admissionDigest !== digest || !isNonzeroCanonicalSubstrateHash(row.startParentHash) ||
      !isNonzeroCanonicalSubstrateHash(row.throughHash) || typeof row.sourceSha256 !== 'string' || !SHA.test(row.sourceSha256) ||
      (historical
        ? activity.startBlock !== TONSWAP_START_BLOCK || activity.throughBlock > admission.prefix.block || activity.throughTimestamp > admission.prefix.timestamp
        : activity.startBlock <= admission.prefix.block || activity.throughTimestamp < admission.prefix.timestamp ||
          activity.startBlock < admission.policy.metadata[0].firstBlock ||
          activity.throughBlock > admission.policy.metadata[admission.policy.metadata.length - 1].lastBlock)) {
    throw new Error('Invalid public burn prefix scope, evidence or totals');
  }
  return { activity, throughHash: row.throughHash, startParentHash: row.startParentHash, admissionDigest: digest, sha256: pin };
}

/** Load an independently sealed, owner-free historical aggregate starting at the exact campaign activation. */
export function loadHistoricalTonswapCampaign(admission: StatsRecoveryAdmission | null | undefined, env: NodeJS.ProcessEnv): VerifiedPublicBurnPrefix | null {
  const path = env.PUBLIC_TONSWAP_CAMPAIGN_PATH, pin = env.PUBLIC_TONSWAP_CAMPAIGN_SHA256;
  if (path === undefined && pin === undefined) return null;
  if (!admission || !path || !isAbsolute(path) || !pin || !SHA.test(pin)) throw new Error('Historical TONSWAP activity requires a pinned absolute path and Stats admission');
  return decodePublicBurnPrefix(readPrefixFile(path, pin, true), pin, admission, true);
}

/** Verify the finite interval against canonical block hashes and its own end timestamp. */
export async function matchesHistoricalTonswapAnchors(prefix: VerifiedPublicBurnPrefix,
  canonicalHash: (height: number) => Promise<string>, timestamp: (hash: string) => Promise<number>): Promise<boolean> {
  const [parent, end] = await Promise.all([canonicalHash(prefix.activity.startBlock - 1), canonicalHash(prefix.activity.throughBlock)]);
  return parent === prefix.startParentHash && end === prefix.throughHash && await timestamp(end) === prefix.activity.throughTimestamp;
}

/** A snapshot may be old by design. The current cursor must carry the confirmation of its exact immutable archive. */
export function readHistoricalTonswapActivity(prefix: VerifiedPublicBurnPrefix | null, cursor: IndexerDocument | null, admission: StatsRecoveryAdmission) {
  if (!prefix || !cursor || cursor.id !== STATS_CURSOR_ID || cursor.collection !== 'updatesStreams' || cursor.data.id !== STATS_CURSOR_ID ||
      cursor.data.entitlementsReady !== false || cursor.data.admissionDigest !== statsEvidenceDigest(admission) ||
      cursor.data.admissionDigest !== prefix.admissionDigest || cursor.data.tonswapCampaignSha256 !== prefix.sha256 ||
      !isNonzeroCanonicalSubstrateHash(cursor.data.hash) || cursor.blockHeight !== cursor.data.block ||
      !uint(cursor.blockHeight) || cursor.blockHeight < prefix.activity.throughBlock || !uint(cursor.data.blockTimestamp) ||
      cursor.data.blockTimestamp < prefix.activity.throughTimestamp) return null;
  return prefix.activity;
}

export interface VerifiedPublicBurnHistory {
  earlier: VerifiedPublicBurnPrefix;
  writerSeed: VerifiedPublicBurnPrefix;
}

/** Pin the archive ending immediately before the immutable seed used by the production writer. */
export function loadPublicBurnHistory(admission: StatsRecoveryAdmission | null | undefined, env: NodeJS.ProcessEnv): VerifiedPublicBurnHistory | null {
  if (env.PUBLIC_BURN_HISTORY_PATH === undefined && env.PUBLIC_BURN_HISTORY_SHA256 === undefined) return null;
  if (!admission) throw new Error('Public burn history requires an admitted stats database');
  const earlier = loadPublicBurnPrefix(env.PUBLIC_BURN_HISTORY_PATH, env.PUBLIC_BURN_HISTORY_SHA256, admission);
  const writerSeed = loadPublicBurnPrefix(env.PUBLIC_BURN_PREFIX_PATH, env.PUBLIC_BURN_PREFIX_SHA256, admission);
  if (!earlier || !writerSeed || earlier.activity.throughBlock + 1 !== writerSeed.activity.startBlock ||
      earlier.throughHash !== writerSeed.startParentHash || earlier.activity.throughTimestamp > writerSeed.activity.throughTimestamp) {
    throw new Error('Public burn history must end at the parent of the admitted writer seed');
  }
  return { earlier, writerSeed };
}

function seal(cursor: IndexerDocument, activity: PublicBurnActivity): string {
  return statsEvidenceDigest({ schema: 'public-burn-activity-v1', hash: cursor.data.hash,
    admission: cursor.data.admissionDigest, prefix: cursor.data.publicBurnPrefixSha256 ?? null, activity });
}

/** Validate the complete interval and its binding to the canonical cursor before publishing or extending it. */
export function readPublicBurnActivity(cursor: IndexerDocument | null): PublicBurnActivity | null {
  if (!cursor || cursor.collection !== 'updatesStreams' || cursor.id !== STATS_CURSOR_ID ||
      cursor.data.id !== STATS_CURSOR_ID || cursor.data.entitlementsReady !== false ||
      !isNonzeroCanonicalSubstrateHash(cursor.data.hash) || cursor.blockHeight !== cursor.data.block) return null;
  const pin = cursor.data.publicBurnPrefixSha256;
  if (pin !== undefined && (typeof pin !== 'string' || !SHA.test(pin))) return null;
  const activity = parseActivity(cursor.data.publicBurnActivity);
  if (!activity || activity.throughBlock !== cursor.blockHeight || activity.throughTimestamp !== cursor.data.blockTimestamp ||
      seal(cursor, activity) !== cursor.data.publicBurnActivitySha256) return null;
  return activity;
}

/** Extend the published interval only while the current cursor still descends from the same verified seed. */
export function readPublishedBurnActivity(cursor: IndexerDocument, history: VerifiedPublicBurnHistory | null): PublicBurnActivity | null {
  const current = readPublicBurnActivity(cursor);
  if (!current || !history) return current;
  const { earlier, writerSeed } = history;
  if (cursor.data.publicBurnPrefixSha256 !== writerSeed.sha256 || cursor.data.admissionDigest !== writerSeed.admissionDigest ||
      current.startBlock !== writerSeed.activity.startBlock || current.throughBlock < writerSeed.activity.throughBlock) return current;
  const previous = earlier.activity;
  return parseActivity({
    ...current,
    startBlock: previous.startBlock,
    burnCount: previous.burnCount + current.burnCount,
    burnedXor: formatBurnAtoms(burnAtoms(previous.burnedXor) + burnAtoms(current.burnedXor)),
    tonswapCount: previous.tonswapCount + current.tonswapCount,
    tonswapXor: formatBurnAtoms(burnAtoms(previous.tonswapXor) + burnAtoms(current.tonswapXor)),
  });
}

/** Commit only economic totals with the stats cursor. A missing receipt breaks coverage for that block. */
export function observePublicBurnActivity(previous: IndexerDocument | null, cursor: IndexerDocument,
  receipts: () => readonly IndexerDocument[], prefix: VerifiedPublicBurnPrefix | null = null): void {
  cursor.data.publicBurnActivity = null;
  if (!previous || previous.id !== STATS_CURSOR_ID || previous.blockHeight !== Number(cursor.blockHeight) - 1 ||
      previous.data.hash !== cursor.data.parentHash || previous.data.admissionDigest !== cursor.data.admissionDigest) return;
  let prior = readPublicBurnActivity(previous);
  if (previous.data.publicBurnActivity != null && !prior) return;
  let prefixPin = prior ? previous.data.publicBurnPrefixSha256 : undefined;
  if (!prior && previous.data.publicBurnActivity === undefined && prefix) {
    if (previous.blockHeight !== prefix.activity.throughBlock || previous.data.hash !== prefix.throughHash ||
        previous.data.admissionDigest !== prefix.admissionDigest || previous.data.blockTimestamp !== prefix.activity.throughTimestamp) return;
    prior = prefix.activity;
    prefixPin = prefix.sha256;
  }
  // An ambiguous event suspends these figures while the rest of Stats continues indexing.
  try {
    const startBlock = prior?.startBlock ?? Number(cursor.blockHeight);
    let all = burnAtoms(prior?.burnedXor ?? '0'), ts = burnAtoms(prior?.tonswapXor ?? '0');
    let burnCount = prior?.burnCount ?? 0, tonswapCount = prior?.tonswapCount ?? 0;
    for (const receipt of receipts()) {
      const raw = receipt.data.amount;
      if (typeof raw !== 'string') return;
      const amount = burnAtoms(raw);
      all += amount;
      burnCount++;
      if (receipt.data.campaign === 'tonswap') { ts += amount; tonswapCount++; }
    }
    if (!uint(burnCount) || !uint(tonswapCount)) return;
    const activity = { startBlock, throughBlock: Number(cursor.blockHeight), throughTimestamp: Number(cursor.data.blockTimestamp),
      burnCount, burnedXor: formatBurnAtoms(all), tonswapCount, tonswapXor: formatBurnAtoms(ts) };
    if (prefixPin !== undefined) cursor.data.publicBurnPrefixSha256 = prefixPin;
    cursor.data.publicBurnActivity = activity;
    cursor.data.publicBurnActivitySha256 = seal(cursor, activity);
  } catch { /* This block cannot establish a complete interval of burn events. */ }
}
