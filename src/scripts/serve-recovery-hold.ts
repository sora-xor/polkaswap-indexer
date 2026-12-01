/** Operator-only read-only API for a retained database during fork recovery.
 * Usage: node dist/src/scripts/serve-recovery-hold.js /absolute/hold-manifest.json
 * The manifest (schemaVersion 2) pins kasumiPath, kasumiSequence (the Kasumi commit sequence
 * the hold serves, as a decimal string), checkpoint, and an observed finalized height.
 * Optional dataStatus is abandoned-fork (default) or pre-fork-prefix; the latter
 * requires the fixed replay endpoint and independently verified replay evidence.
 * Stop the combined writer before starting this entrypoint. Kasumi's read-only handle
 * writes no file and excludes any writer while it is open. It has no worker,
 * chain connection, repair, or database mutation path.
 */
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

import { readConfig } from '../config.js';
import { createRecoveryHoldStatus, recoveryHoldStorageTarget } from '../recovery-hold.js';
import { KasumiRepository } from '../repository/kasumi.js';
import { startServer } from '../server.js';

const file = process.argv[2];
if (process.argv.length !== 3 || !file || !isAbsolute(file)) throw new Error('One absolute hold manifest is required');
const manifest = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
const config = readConfig();
const throughSequence = recoveryHoldStorageTarget(manifest, config);
const repository = KasumiRepository.openReadOnly(config, throughSequence);
try {
  await repository.prepare();
  if (repository.storageSequence() !== throughSequence) {
    throw new Error('Recovery hold Kasumi sequence changed');
  }
  const status = await createRecoveryHoldStatus(
    repository, manifest.checkpoint, manifest.observedFinalizedBlock as number,
    undefined, manifest.dataStatus,
  );
  const server = await startServer(config, repository, status);
  const shutdown = (): void => {
    server.stopAccepting();
    void server.stop().then(() => process.exit(0), () => process.exit(1));
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  console.info(`Recovery hold API started with read-only Kasumi at sequence ${repository.storageSequence()}; indexing is stopped`);
} catch (error) {
  await repository.close();
  throw error;
}
