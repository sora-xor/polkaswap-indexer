import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import type { AppConfig } from '../../src/config.js';
import type { KasumiBinding } from '../../src/repository/kasumi-storage.js';

/**
 * Absolute path of the in-memory binding. The repository loads it exactly as it loads the native addon,
 * through `KASUMI_NATIVE_MODULE`, so every Kasumi code path except the Rust library itself runs in tests.
 */
export const MEMORY_KASUMI_MODULE = fileURLToPath(new URL('./memory-kasumi.cjs', import.meta.url));

type MemoryHelpers = {
  dump(path: string): Array<[string, string]>;
  exists(path: string): boolean;
  failNextCommit(path: string, error: Error): void;
  /** The next device synchronization fails with `error` and fences the writer. */
  failNextSync(path: string, error: Error): void;
  /** Runs the interval writer's background synchronization, as its timer does when the interval has elapsed. */
  syncDue(path: string): void;
  /** The sequence a power loss right now would keep. */
  durableSequence(path: string): bigint;
  /** Kills every handle and cuts the log back to the durable commits; returns the number of commits lost. */
  powerLoss(path: string, options?: { tail?: 'clean' | 'damaged' }): bigint;
  drop(path: string): void;
};

const loaded = createRequire(import.meta.url)(MEMORY_KASUMI_MODULE) as KasumiBinding & { memoryKasumi: MemoryHelpers };
export const memoryKasumiBinding: KasumiBinding = loaded;
export const memoryKasumi: MemoryHelpers = loaded.memoryKasumi;

/** The real addon, when `KASUMI_NATIVE_MODULE` names one, for the gated native integration tests. */
export const NATIVE_KASUMI_MODULE = process.env.KASUMI_NATIVE_MODULE && process.env.KASUMI_NATIVE_MODULE !== MEMORY_KASUMI_MODULE
  ? process.env.KASUMI_NATIVE_MODULE : undefined;

/** Creates an empty database at the absolute `path` with `module` (in-memory by default). */
export function createKasumiDatabase(path: string, module = MEMORY_KASUMI_MODULE): void {
  const binding = createRequire(import.meta.url)(module) as Required<Pick<KasumiBinding, 'LiveDatabase'>> & KasumiBinding;
  binding.LiveDatabase.create!(path).close();
}

/**
 * Repository settings for a new or existing database at `path`. The database is created unless `create` is false.
 * The document cache defaults to off so tests observe storage reads.
 */
export function kasumiConfig(path: string, overrides: Partial<AppConfig> & { create?: boolean } = {}): Pick<AppConfig,
  'storageEngine' | 'kasumiPath' | 'kasumiNativeModule' | 'kasumiDocumentCacheMax'> & Partial<AppConfig> {
  const { create = true, ...rest } = overrides;
  const module = rest.kasumiNativeModule ?? MEMORY_KASUMI_MODULE;
  if (create) createKasumiDatabase(path, module);
  return { storageEngine: 'kasumi', kasumiPath: path, kasumiNativeModule: module, kasumiDocumentCacheMax: 0, ...rest };
}

/** Environment for `readConfig()`-driven tests: a new in-memory database at `path`. */
export function kasumiEnvironment(path: string, create = true): Record<string, string> {
  if (create) createKasumiDatabase(path);
  return { STORAGE_ENGINE: 'kasumi', KASUMI_PATH: path, KASUMI_NATIVE_MODULE: MEMORY_KASUMI_MODULE };
}

/** The bindings every storage-level case runs on: always in-memory, plus the native addon when configured. */
export const KASUMI_TEST_BINDINGS: Array<[name: string, module: string]> = [
  ['memory', MEMORY_KASUMI_MODULE],
  ...(NATIVE_KASUMI_MODULE ? [['native', NATIVE_KASUMI_MODULE] as [string, string]] : []),
];
