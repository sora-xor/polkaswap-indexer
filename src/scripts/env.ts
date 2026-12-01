import { realpath } from 'node:fs/promises';
import path from 'node:path';

const INTEGER_PATTERN = /^[0-9]+$/;
const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);
const FALSE_VALUES = new Set(['0', 'false', 'no', 'off']);

export const readStrictBoolean = (
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: boolean
): boolean => {
  const raw = env[name];
  if (raw === undefined) return fallback;

  const value = raw.trim().toLowerCase();
  if (TRUE_VALUES.has(value)) return true;
  if (FALSE_VALUES.has(value)) return false;

  throw new Error(`${name} must be one of: 1, true, yes, on, 0, false, no, off`);
};

export const readPositiveSafeInteger = (
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number
): number => {
  const raw = env[name];
  if (raw === undefined) return fallback;

  const value = raw.trim();
  if (!INTEGER_PATTERN.test(value)) throw new Error(`${name} must be a positive integer`);

  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive safe integer`);
  }

  return parsed;
};

export const readOptionalPositiveSafeInteger = (
  env: NodeJS.ProcessEnv,
  name: string
): number | undefined => {
  if (env[name] === undefined) return undefined;
  return readPositiveSafeInteger(env, name, 1);
};

export const readNonNegativeSafeInteger = (
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number
): number => {
  const raw = env[name];
  if (raw === undefined) return fallback;

  const value = raw.trim();
  if (!INTEGER_PATTERN.test(value)) throw new Error(`${name} must be a non-negative integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error(`${name} must be a non-negative safe integer`);
  return parsed;
};

export const readStrictEnum = <T extends string>(
  env: NodeJS.ProcessEnv,
  name: string,
  values: readonly T[],
  fallback: T
): T => {
  const raw = env[name];
  if (raw === undefined) return fallback;

  const normalized = raw.trim().toLowerCase();
  const value = values.find((candidate) => candidate.toLowerCase() === normalized);
  if (!value) throw new Error(`${name} must be one of: ${values.join(', ')}`);

  return value;
};

const isPathInside = (parent: string, candidate: string): boolean => {
  const relative = path.relative(parent, candidate);
  // Only a leading `..` path component escapes; a child named `..backup` is inside.
  return relative === '' || (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..');
};

export const assertDisjointPaths = (
  firstName: string,
  firstPath: string,
  secondName: string,
  secondPath: string,
  cwd: string = process.cwd()
): void => {
  const first = path.resolve(cwd, firstPath);
  const second = path.resolve(cwd, secondPath);
  if (isPathInside(first, second) || isPathInside(second, first)) {
    throw new Error(`${firstName} and ${secondName} must not contain one another`);
  }
};

const canonicalizeThroughExistingAncestor = async (candidate: string, cwd: string): Promise<string> => {
  const missingSegments: string[] = [];
  let existingCandidate = path.resolve(cwd, candidate);

  while (true) {
    try {
      return path.join(await realpath(existingCandidate), ...missingSegments);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(existingCandidate);
      if (parent === existingCandidate) return path.resolve(cwd, candidate);
      missingSegments.unshift(path.basename(existingCandidate));
      existingCandidate = parent;
    }
  }
};

/** Resolves symlinked ancestors before applying the destructive-path guard. */
export const assertCanonicalDisjointPaths = async (
  firstName: string,
  firstPath: string,
  secondName: string,
  secondPath: string,
  cwd: string = process.cwd()
): Promise<void> => {
  const [first, second] = await Promise.all([
    canonicalizeThroughExistingAncestor(firstPath, cwd),
    canonicalizeThroughExistingAncestor(secondPath, cwd),
  ]);
  assertDisjointPaths(firstName, first, secondName, second, cwd);
};

export const assertPostgresReclaimConfirmation = (
  env: NodeJS.ProcessEnv,
  dryRun: boolean
): void => {
  if (dryRun) return;

  const expected = 'DROP:indexer_documents-secondary-indexes';
  if (env.POSTGRES_RECLAIM_CONFIRM !== expected) {
    throw new Error(`POSTGRES_RECLAIM_CONFIRM must exactly equal ${expected} when dry-run mode is disabled`);
  }
};

export const assertPostgresCaptureTableDropConfirmation = (
  env: NodeJS.ProcessEnv,
  dropChangeTable: boolean
): void => {
  if (!dropChangeTable) return;

  const expected = 'DROP:polkaswap_indexer_migration.rocksdb_changes';
  if (env.KASUMI_DROP_CHANGE_TABLE_CONFIRM !== expected) {
    throw new Error(`KASUMI_DROP_CHANGE_TABLE_CONFIRM must exactly equal ${expected}`);
  }
};

/**
 * Maintenance settings renamed with the RocksDB removal (ROCKSDB_X became KASUMI_X). A leftover old name must not
 * silently fall back to a default, for example turning a follow run into a sealing cutover, so it is refused.
 */
export const assertNoRenamedSettings = (env: NodeJS.ProcessEnv, names: readonly string[]): void => {
  for (const name of names) {
    if (env[`ROCKSDB_${name}`] !== undefined) {
      throw new Error(`ROCKSDB_${name} was renamed to KASUMI_${name}; set the new name and remove the old one`);
    }
  }
};
