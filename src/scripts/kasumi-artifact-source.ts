import { lstat } from 'node:fs/promises';

import {
  STORAGE_FORMAT_METADATA_KEY,
  STORAGE_SUPPORTED_FORMAT_VERSIONS,
  storageFormatIsSupported,
  SWAP_ASSET_INDEX_METADATA_KEY,
  swapAssetIndexIsReady,
} from '../repository/kasumi.js';
import {
  assertServeablePostgresKasumiMigrationState,
  POSTGRES_KASUMI_MIGRATION_STATE_KEY,
} from './kasumi-migration-state.js';

import type { KasumiReadView } from '../repository/kasumi.js';

/** Rejects a typo before any open; a writable Kasumi open never creates a missing source. */
export const assertExistingKasumiDirectory = async (sourcePath: string): Promise<void> => {
  let source;
  try {
    source = await lstat(sourcePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`Kasumi artifact source does not exist: ${sourcePath}`);
    }
    throw error;
  }
  if (!source.isDirectory() || source.isSymbolicLink()) {
    throw new Error(`Kasumi artifact source must be a real database directory: ${sourcePath}`);
  }
};

/** Validates an explicitly supported reader format marker and refuses a useless document-empty artifact. */
export const assertCurrentKasumiArtifactSource = (db: KasumiReadView, sourcePath: string): 2 | 3 => {
  const formatVersion = db.getSync(['m', 'metadata', STORAGE_FORMAT_METADATA_KEY]);
  if (!storageFormatIsSupported(formatVersion)) {
    throw new Error(
      `Kasumi artifact source ${sourcePath} has unsupported format ${String(formatVersion)}; expected ${STORAGE_SUPPORTED_FORMAT_VERSIONS.join(', ')}`
    );
  }
  if (!swapAssetIndexIsReady(db.getSync(['m', 'metadata', SWAP_ASSET_INDEX_METADATA_KEY]))) {
    throw new Error(`Kasumi artifact source ${sourcePath} has an incomplete or malformed swap-asset index`);
  }
  for (const _entry of db.getRange({ start: ['i'], end: ['i', Buffer.from([0xff])], limit: 1, values: false })) {
    throw new Error(`Kasumi artifact source ${sourcePath} contains unsupported index namespace keys`);
  }
  try {
    assertServeablePostgresKasumiMigrationState(
      db.getSync(['m', 'metadata', POSTGRES_KASUMI_MIGRATION_STATE_KEY])
    );
  } catch (error) {
    throw new Error(`Kasumi artifact source ${sourcePath} is not a validated migration destination`, {
      cause: error,
    });
  }
  let hasDocument = false;
  for (const _entry of db.getRange({ start: ['d'], end: ['d', Buffer.from([0xff])], limit: 1, values: false })) {
    hasDocument = true;
  }
  if (!hasDocument) {
    throw new Error(`Kasumi artifact source ${sourcePath} contains no indexed documents`);
  }
  return formatVersion;
};
