import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readConfig } from '../config.js';
import { repairHistoryWireAliases, type HistoryWireWitness } from '../history-transaction-alias.js';
import { KasumiRepository } from '../repository/kasumi.js';
import { SORA_MAINNET_GENESIS_HASH } from '../soraIdentity.js';
import { requireStatsRecoveryState, restrictStatsRecoveryWrites } from '../stats-recovery.js';

/** Validate an operator-pinned, previously verified finalized scan before opening an existing database. */
export function readHistoryWireWitnesses(
  bytes: Buffer,
  sha256: string,
): { last: number; records: HistoryWireWitness[] } {
  if (
    bytes.length > 1_048_576 ||
    !/^[a-f0-9]{64}$/.test(sha256) ||
    createHash('sha256').update(bytes).digest('hex') !== sha256
  )
    throw new Error('History alias manifest checksum differs');
  const value = JSON.parse(bytes.toString('utf8'));
  if (
    value.schema !== 'pi-history-wire-alias-scan-v1' ||
    value.genesisHash !== SORA_MAINNET_GENESIS_HASH ||
    !Number.isSafeInteger(value.first) ||
    !Number.isSafeInteger(value.last) ||
    value.first < 1 ||
    value.last < value.first ||
    value.blocksVerified !== value.last - value.first + 1 ||
    !Array.isArray(value.records) ||
    value.records.length > 128 ||
    !/^[a-f0-9]{64}$/.test(value.nativeSha256) ||
    !/^[a-f0-9]{64}$/.test(value.verifiedPageManifestSha256)
  ) {
    throw new Error('Incomplete history alias scan');
  }
  for (const row of value.records) {
    if (!row || !Number.isSafeInteger(row.height) || row.height < value.first || row.height > value.last) {
      throw new Error('History alias outside verified block range');
    }
  }
  return { last: value.last, records: value.records };
}

/** Apply one checked manifest to a stopped canonical Kasumi writer under its exclusive native lock. */
async function run(args: string[]): Promise<void> {
  const [database, path, sha256, flag] = args;
  if (args.length !== 4 || !isAbsolute(database) || !isAbsolute(path) || flag !== '--apply') {
    throw new Error('Expected: ABSOLUTE_KASUMI_DATABASE ABSOLUTE_MANIFEST MANIFEST_SHA256 --apply');
  }
  const file = await open(path, 'r');
  let manifest;
  try {
    if ((await file.stat()).size > 1_048_576) throw new Error('History alias manifest exceeds size bound');
    manifest = readHistoryWireWitnesses(await file.readFile(), sha256);
  } finally {
    await file.close();
  }
  const config = readConfig();
  const admission = config.statsRecoveryAdmission;
  if (config.storageEngine !== 'kasumi' || config.kasumiPath !== database || !config.kasumiTransfer || !admission) {
    throw new Error('Expected the exact transferred database from the canonical Kasumi writer environment');
  }
  const repository = new KasumiRepository(config);
  try {
    await repository.prepare();
    const state = await requireStatsRecoveryState(repository, admission);
    if (
      manifest.last > state.lastIndexedBlock ||
      manifest.records.some((row) => row.height <= admission.prefix.block)
    ) {
      throw new Error('Manifest lies outside writable canonical history');
    }
    const store = restrictStatsRecoveryWrites(repository, admission);
    const changed = await repairHistoryWireAliases(store, manifest.records);
    await repository.flushWrites();
    if ((await repairHistoryWireAliases(store, manifest.records)) !== 0) throw new Error('Alias readback differs');
    console.log(
      JSON.stringify({
        manifestSha256: sha256,
        checkpoint: state.lastIndexedBlock,
        changed,
        checked: manifest.records.length,
      }),
    );
  } finally {
    await repository.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await run(process.argv.slice(2));
}
