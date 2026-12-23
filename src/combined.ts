import {
  assertExplicitProductionWorkerChainInputs,
  readConfig,
  readSoraArchiveWsEndpoint,
} from './config.js';
import { migrate } from './db/migrate.js';
import { createRepository, shouldRunPostgresMigration } from './repository/factory.js';
import { startServer } from './server.js';
import { idempotentShutdown, runShutdownGroup, runShutdownSteps } from './shutdown.js';
import { ChainIndexer } from './worker/chain.js';
import { preflightSoraMainnetIdentity } from './worker/identityPreflight.js';
import { acquirePostgresWorkerLease, stopOnWorkerLeaseLoss } from './worker/lease.js';

const config = readConfig();
assertExplicitProductionWorkerChainInputs();

// Signals are handled from the start and for as long as the process runs: a signal during startup still closes
// whatever storage is open (which synchronizes an interval-durability writer), and a second signal during the drain
// waits for the same shutdown instead of killing the process half-way.
let stopServices: (() => Promise<void>) | undefined;
let openedRepository: { close(): Promise<void> | void } | undefined;
let openedLease: { release(): Promise<void> | void } | null | undefined;
const stopBeforeStart = idempotentShutdown(() =>
  runShutdownSteps([() => openedRepository?.close(), () => openedLease?.release()]));
let stopping: Promise<void> | undefined;
const shutdown = (signal: NodeJS.Signals): void => {
  console.info(`Received ${signal}, shutting down combined Polkaswap indexer`);
  // Every later signal waits for the first shutdown, whichever kind it was.
  if (stopping) return;
  stopping = (stopServices ?? stopBeforeStart)();
  stopping
    .then(() => {
      process.exit(typeof process.exitCode === 'number' ? process.exitCode : 0);
    })
    .catch((error: unknown) => {
      console.error(error);
      process.exit(1);
    });
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

const archiveSoraWsEndpoint = readSoraArchiveWsEndpoint(process.env.NODE_ENV === 'production');
await Promise.all([
  preflightSoraMainnetIdentity(config.soraWsEndpoint, {
    requireAnchorTimestamp: true, historicalEndpoint: archiveSoraWsEndpoint || undefined,
  }),
  ...(archiveSoraWsEndpoint ? [preflightSoraMainnetIdentity(archiveSoraWsEndpoint)] : []),
]);
console.info(
  archiveSoraWsEndpoint
    ? 'Verified reviewed primary and archive SORA mainnet identities before storage initialization'
    : 'Verified reviewed SORA mainnet identity before storage initialization'
);

const migratedBeforeLease = !config.skipPostgresMigration && shouldRunPostgresMigration(config);
if (migratedBeforeLease) await migrate(config);
const workerLease = openedLease =
  config.storageEngine === 'postgres'
    ? await acquirePostgresWorkerLease(config.databaseUrl, {
        connectionTimeoutMs: config.postgresConnectionTimeoutMs,
        queryTimeoutMs: config.postgresQueryTimeoutMs,
        statementTimeoutMs: config.postgresStatementTimeoutMs,
      })
    : null;
const repository = openedRepository = await Promise.resolve()
  .then(() =>
    createRepository(config, {
      postgresWorkerFencingToken: workerLease?.fencingToken,
      kasumiServiceWriter: true,
    })
  )
  .catch(async (error) => {
    await workerLease?.release().catch(() => undefined);
    throw error;
  });
const indexer = new ChainIndexer(config, repository);
const serverConfig = migratedBeforeLease ? { ...config, skipPostgresMigration: true } : config;
const server = await startServer(serverConfig, repository, indexer).catch(async (error) => {
  await runShutdownSteps([
    () => indexer.stop(),
    () => runShutdownGroup([() => repository.close(), () => workerLease?.release()]),
  ]).catch(() => undefined);
  throw error;
});
if (stopping) {
  // A signal arrived during startup: the pending shutdown closes storage and exits; this listener must not serve,
  // and the worker must not start.
  server.stopAccepting();
  await server.stop().catch(() => undefined);
  await stopping.catch(() => undefined);
}
stopServices = idempotentShutdown(() => {
  server.stopAccepting();
  return runShutdownSteps([
    () => indexer.stop(),
    () => runShutdownGroup([() => server.stop(), () => workerLease?.release()]),
  ]);
});
const leaseLossShutdown = stopOnWorkerLeaseLoss(workerLease, stopServices, (error) => {
  console.error(error);
  process.exitCode = 1;
});
void leaseLossShutdown?.catch((error: unknown) => {
  console.error('Failed to shut down after losing the PostgreSQL worker lease', error);
  process.exitCode = 1;
});


if (!stopping) await indexer.start().catch(async (error) => {
  console.error(error);
  await stopServices().catch((shutdownError: unknown) => {
    console.error('Failed to shut down combined Polkaswap indexer', shutdownError);
  });
  process.exitCode = 1;
});
