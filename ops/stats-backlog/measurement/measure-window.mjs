#!/usr/bin/env node
// Times one Stats backlog session's fixed cost: rebuilding the rolling network windows from the stored 30-day
// BLOCK horizon (initializeNetworkBackfillWindows) on a disposable, test-only seeded copy (see seed.mjs).
//
// usage: KASUMI_NATIVE_MODULE=<absolute addon> node measure-window.mjs --release=<built Kasumi-only release> --summary=<seed summary.json>
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const args = Object.fromEntries(process.argv.slice(2).map((a) => { const m = /^--([^=]+)=(.*)$/.exec(a); return [m[1], m[2]]; }));
const release = fs.realpathSync(args.release);
const load = (file) => import(pathToFileURL(path.join(release, 'dist/src', file)).href);
const summary = JSON.parse(fs.readFileSync(args.summary, 'utf8'));
const admission = JSON.parse(fs.readFileSync(summary.files.admission.path, 'utf8'));
const { ChainIndexer } = await load('worker/chain.js');
const { KasumiRepository } = await load('repository/kasumi.js');
const { readConfig } = await load('config.js');
process.env.STORAGE_ENGINE = 'kasumi';
process.env.KASUMI_PATH = summary.liveDatabasePath;
// Test-only: the disposable copy stands in for the verified transfer of the admitted database.
const kasumiTransfer = { schema: 'pi-kasumi-verified-transfer-v1', sourcePath: admission.databasePath,
  destinationPath: summary.liveDatabasePath };
const config = { ...readConfig(), storageEngine: 'kasumi', kasumiPath: summary.liveDatabasePath, kasumiTransfer,
  chainStartBlock: admission.prefix.block + 1, statsRecoveryAdmission: admission, burnRecoveryPolicy: admission.policy,
  chainBatchSize: 25, snapshotIntervalBlocks: 25, statsBacklogThresholdBlocks: 64 };
// Read-only: the measurement never writes the copy, and Kasumi refuses a writer while it runs.
const repository = KasumiRepository.openReadOnly(config);
await repository.prepare();
const worker = new ChainIndexer(config, repository);
const before = { load: os.loadavg(), rssMiB: process.memoryUsage().rss / 2 ** 20 };
const cpu = process.cpuUsage();
const started = performance.now();
const windows = await worker.initializeNetworkBackfillWindows(summary.checkpoint.block);
const milliseconds = performance.now() - started;
const cpuUsed = process.cpuUsage(cpu);
const after = { load: os.loadavg(), rssMiB: process.memoryUsage().rss / 2 ** 20 };
await repository.close();
console.log(JSON.stringify({ checkpoint: summary.checkpoint.block, horizonRows: summary.blockHorizon.rows, windows: windows.length,
  milliseconds: Math.round(milliseconds), cpuMilliseconds: Math.round((cpuUsed.user + cpuUsed.system) / 1000), before, after }));
