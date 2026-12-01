import { PostgresRepository } from './postgres.js';
import { KasumiRepository } from './kasumi.js';

import type { AppConfig } from '../config.js';
import type { IndexerRepository } from './types.js';

export type RepositoryFactoryOptions = {
  postgresWorkerFencingToken?: string | null;
  /**
   * The combined API and worker process only: its Kasumi writer applies the operator's `KASUMI_DURABILITY` and
   * `KASUMI_WAL_RECOVERY`. Every other caller gets per-commit durability and strict recovery.
   */
  kasumiServiceWriter?: boolean;
};

export const createRepository = (
  config: AppConfig,
  options: RepositoryFactoryOptions = {}
): IndexerRepository => {
  if (config.storageEngine === 'kasumi') return new KasumiRepository(config, { serviceWriter: options.kasumiServiceWriter === true });

  return new PostgresRepository(config, {
    workerFencingToken: options.postgresWorkerFencingToken,
  });
};

export const shouldRunPostgresMigration = (config: AppConfig): boolean => config.storageEngine === 'postgres';
