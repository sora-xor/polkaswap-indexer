import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { decodeAddress, encodeAddress } from '@polkadot/util-crypto';
import { isNonzeroCanonicalSubstrateHash } from './soraIdentity.js';
import { statsEvidenceDigest, type StatsRecoveryAdmission } from './stats-recovery.js';

const MAX_IDS = 10_000;
const MAX_OPEN = 512;
const MAX_BYTES = 2 * 1024 * 1024;
const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const height = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 0x7fffffff;
const id = (value: unknown): value is string => typeof value === 'string' && /^[1-9][0-9]{0,4}$/.test(value) && Number(value) <= MAX_IDS;
const invalid = () => new Error('Invalid closed vault history archive');

export interface ClosedVaultHistory {
  sha256: string;
  admissionDigest: string;
  throughBlock: number;
  throughHash: string;
  throughTimestamp: number;
  lastIssued: string;
  openIds: string[];
  rows: Record<string, unknown>[];
}

/** Treat SS58 prefixes and 32-byte account hex as aliases of the same SORA account. */
export function vaultOwner(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 66) return null;
  try { const key = decodeAddress(value); return key.length === 32 ? encodeAddress(key, 69) : null; }
  catch { return null; }
}

/** Validate an exhaustive issued-ID partition and the precise public history fields before serving a single row. */
export function parseClosedVaultHistory(raw: Buffer, pin: string, admission: StatsRecoveryAdmission): ClosedVaultHistory {
  if (raw.length > MAX_BYTES || !digest(pin) || createHash('sha256').update(raw).digest('hex') !== pin) throw invalid();
  const text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  const v = JSON.parse(text);
  if (JSON.stringify(v) !== text.replace(/[\t\r\n ]/g, '') || !v || Object.keys(v).length !== 9 ||
      v.schema !== 'pi-closed-vault-history-v1' || v.admissionDigest !== statsEvidenceDigest(admission) ||
      !height(v.throughBlock) || v.throughBlock <= admission.prefix.block || !isNonzeroCanonicalSubstrateHash(v.throughHash) ||
      !height(v.throughTimestamp) || v.throughTimestamp < admission.prefix.timestamp || !digest(v.evidenceSha256) ||
      !(v.lastIssued === '0' || id(v.lastIssued)) || !Array.isArray(v.openIds) || v.openIds.length > MAX_OPEN ||
      !Array.isArray(v.rows) || v.rows.length + v.openIds.length !== Number(v.lastIssued)) throw invalid();
  const issued = new Set<string>();
  const add = (value: unknown, previous: number): number => {
    if (!id(value) || Number(value) <= previous || Number(value) > Number(v.lastIssued) || issued.has(value)) throw invalid();
    issued.add(value); return Number(value);
  };
  let previous = 0;
  for (const open of v.openIds) previous = add(open, previous);
  previous = 0;
  for (const row of v.rows) {
    if (!row || typeof row !== 'object' || Object.keys(row).length !== 9 || row.type !== 'Type2' ||
        !['Closed','Liquidated'].includes(row.status) || typeof row.ownerId !== 'string' || vaultOwner(row.ownerId) !== row.ownerId ||
        ![row.collateralAssetId,row.debtAssetId].every(value => typeof value === 'string' && /^0x[0-9a-f]{64}$/.test(value)) ||
        typeof row.collateralAmountReturned !== 'string' || !/^(?:0|[1-9][0-9]{0,38})(?:\.[0-9]{1,18})?$/.test(row.collateralAmountReturned) ||
        !height(row.createdAtBlock) || !height(row.updatedAtBlock) || row.createdAtBlock > row.updatedAtBlock || row.updatedAtBlock > v.throughBlock) throw invalid();
    previous = add(row.id, previous);
  }
  return { sha256: pin, admissionDigest: v.admissionDigest, throughBlock: v.throughBlock, throughHash: v.throughHash,
    throughTimestamp: v.throughTimestamp, lastIssued: v.lastIssued, openIds: v.openIds, rows: v.rows };
}

/** Load an optional digest-pinned, root-owned regular file at startup under a strict read budget. */
export function loadClosedVaultHistory(admission: StatsRecoveryAdmission | null | undefined, env: NodeJS.ProcessEnv): ClosedVaultHistory | null {
  const file = env.CLOSED_VAULT_HISTORY_FILE, pin = env.CLOSED_VAULT_HISTORY_SHA256;
  if (file === undefined && pin === undefined) return null;
  if (!admission || !file || !isAbsolute(file) || !digest(pin)) throw invalid();
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o022) !== 0 || stat.size < 1 || stat.size > MAX_BYTES) throw invalid();
    const bytes = Buffer.alloc(stat.size);
    for (let offset = 0; offset < bytes.length;) {
      const length = readSync(fd, bytes, offset, bytes.length-offset, offset);
      if (!length) throw invalid();
      offset += length;
    }
    if (fstatSync(fd).size !== bytes.length) throw invalid();
    return parseClosedVaultHistory(bytes, pin, admission);
  } finally { closeSync(fd); }
}

type VaultKey = { args: { toString(): string }[] };
type InventoryStorage = { nextCDPId(): Promise<{ toRawType(): string; toU8a(): Uint8Array }>;
  cdpDepository: { keysPaged(opts: { args: never[]; pageSize: number }): Promise<VaultKey[]> } };

/** A monotonically issued u128 and the entire active key set detect every creation or closure since the archive. */
export async function matchesFinalizedVaultInventory(history: ClosedVaultHistory, storage: InventoryStorage): Promise<boolean> {
  const [counter,keys] = await Promise.all([storage.nextCDPId(), storage.cdpDepository.keysPaged({ args: [], pageSize: history.openIds.length+1 })]);
  const bytes = counter.toU8a();
  if (counter.toRawType() !== 'u128' || bytes.length !== 16 || !Array.isArray(keys) || keys.length !== history.openIds.length) return false;
  const value = Buffer.from(bytes).reverse().toString('hex');
  if (BigInt('0x'+value).toString() !== history.lastIssued) return false;
  const found = new Set(keys.map(key => key.args.length === 1 ? key.args[0]!.toString() : ''));
  return found.size === history.openIds.length && history.openIds.every(open => found.has(open));
}

/** Require a top-level status restriction that covers only terminal vaults, even with other predicates present. */
export function closedVaultFilter(filter: Record<string, unknown> | null | undefined): boolean {
  const status = filter?.status as { equalTo?: unknown; in?: unknown } | null | undefined;
  if (!status || typeof status !== 'object') return false;
  const values = Array.isArray(status.in) ? status.in : [status.equalTo];
  return Object.keys(status).length === 1 && values.length > 0 && values.every(v => v === 'Closed' || v === 'Liquidated');
}
