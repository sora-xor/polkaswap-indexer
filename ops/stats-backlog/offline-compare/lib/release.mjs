// Loads the writer release's own compiled modules (`--release <root>`, which contains dist/ and node_modules/), so the
// tool decodes keys, values, documents and secondary-index keys with exactly the code that wrote them.
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import { createHash } from 'node:crypto';

import { fileSha256 } from './kasumi.mjs';

/**
 * The allowlist (lib/allowlist.mjs) was derived from the writer source of commit dd90c45 (the Stats backlog
 * release). These are the compiled files of a clean, verified build of that commit (Node 24.22.3, Yarn 4.10.3);
 * the staged production release carries the same chain.js and config.js (ops/stats-backlog/stage/evidence/
 * build-parity.json in the controller branch) and is byte-identical to that build elsewhere. A release with any
 * other bytes here is refused: its behaviour, and therefore the allowlist, would need a new review.
 */
export const ALLOWLIST_BASIS = {
  commit: 'dd90c456d22748e7296bfdce9c02b14d19fd4983',
  files: {
    // The writer the allowlist describes (sampling, sessions, hourly closes, bookkeeping); the tool does not import it.
    'dist/src/worker/chain.js': '40fbf3dc53d05f12d9110aaae83d6de0a7653672f84d057ec08fe45f8f742391',
    // Every module the tool imports, with its whole relative import closure (verified before any of it is loaded).
    'dist/src/account-activity-coverage.js': '4c4a26fb147aa62a53345f77a9f8512445139eda63cdb96f68e91fe4db2c1d20',
    'dist/src/account-creation-coverage.js': '7b71a11689014ee93203f6b96607c8134bd32d907ce96634abdf290e7b19eba5',
    'dist/src/archived-network-counters.js': '81306b9d8bea1c8db925c7905f585685c548cff07a25a5092e8f7a33bbbe874a',
    'dist/src/burn-recovery.js': 'c54cc335b1bbbcb6c55cb27fa0e98828bd2d426ff40e3ddc9c25eb538b1603cb',
    'dist/src/cache-weight.js': 'ebb3ba71bb057838b2ad8e305ab21ce64a5b05c9645376af77d9988e0624d078',
    'dist/src/closed-vault-history.js': 'cb645ab8425d1dbc6202d70c320b54a7f076170d53ddb26c80f3aa0c01d14618',
    'dist/src/decimal-number.js': '8a7b5c6e99bb4cf9b1fb5fae409aab4b0ab7f7f16589847eb0ffb85949d0b0ba',
    'dist/src/earlier-account-coverage.js': '81aec9a9c482493c7b3975cb5b6211fa3f2d7eda2619a879147073fc72dae152',
    'dist/src/ethereum-bridge-history.js': '491fd785cf0cacc429984c2ebd1c58d202c96a21cc7729770baef5ec8ba18ac0',
    'dist/src/graphql/filter.js': '4cc3887538ff3b85884fc456b7800fb4e9a975a698139b349a307c732677d108',
    'dist/src/graphql/order.js': '1d6b14ab09e7b38e7af67efb27f59592f998c85a3edc839f35f66cd96dee9eb7',
    'dist/src/history-transaction-alias.js': 'f71d7ddfbac76d851845800c7eeba501edb8971336fc535acab0fee5f22c13ad',
    'dist/src/incoming-bridge-coverage.js': '2e1ceba112490fbb9918ed5c28d1c6abc831744db5dd2dc7034cf4cf7c89f4ea',
    'dist/src/lexical.js': 'a68cf6e91ef972ac8c74f96b9272ecdcb033138ea578dd56c18c3c563d9bb9b2',
    'dist/src/metrics.js': 'a5a176a81393cf575c1b657faf7562676d62e8181e948e5ca6a91df742966198',
    'dist/src/points-recovery.js': 'c8d88c7c8eb5ca445645c7fdb991277de11997d855415a03d358334f38674bdf',
    'dist/src/public-burn-activity.js': 'a5efd04a311bb2e7832b981150ad7de6a5d367ab2c0a20a29d75ad7d25747661',
    'dist/src/recovery-hold.js': '2fcf190f7b1595c08307aad40727015748ba0f8faa361283814bb0635ef52f1a',
    'dist/src/repository/cursor.js': '5dec7b1a88b10df12d99ba9e210962826d02397cbbaffc24e6c49e4ef9179202',
    'dist/src/repository/incoming-bridge-history.js': 'e2a0eceaac7ea8553eb71f9b5a216b07efda3cb9a6a842db5650214ece740fa8',
    'dist/src/repository/kasumi-storage.js': 'd5ff05c0b4e130bade78f3489bdab44a8885ff7614925aae2e4af117d3abc6ca',
    'dist/src/repository/rocksdb-document.js': 'd6c2097f58498881304143b5a1cefe31739a7d6ccc57341ed318476ae616a996',
    'dist/src/repository/rocksdb.js': 'ca50cfc13ab90a12bb27c3b160e491d85bb6204785864ec11cc6047f3fda9aa8',
    'dist/src/repository/types.js': '561ed124f52ab96a6b67fcf7e2ee9d32cc4f3f4a641d1b35e0f84edd9cd9aab7',
    'dist/src/repository/validation.js': 'c0bd0ebc97bc9a00de212d8211bf4d56ee006ad8837ec9651d2b7f3a5dd32fcc',
    'dist/src/repository/watch-queue.js': 'e9b28ad2304b7ce51deb2cad1f62510453aa5f7ac32fa8a82e35695e3ce11192',
    'dist/src/scripts/postgres-rocksdb-capture.js': 'e58dbd11260522c9e1d951706e4d70f88f12599396c3a72f5d2d054e8a3f0c9c',
    'dist/src/scripts/rocksdb-migration-state.js': '0bc060543cc0f20a59216617f6526e4f8584cd668ab53aa49b28048a0a2dee82',
    'dist/src/soraIdentity.js': '0061c1fd19e214ddbeb6838ee5372c9f2036aaa257e97ab116ec0802caa91f89',
    'dist/src/stats-recovery.js': 'b6ff14898d14a576ca1b3123e584b3f06cd650a1ab15f97d7491a2968ba70994',
    'dist/src/tonswap-burn.js': '46c32d55075e3d778105d913499eb6e877bb081d5d88d65ecb51b1d9b4556c8d',
    'dist/src/worker/hourly-history.js': '9eab59fbb76a85b1212ab8eabadb405761ca6b6166ede1a6162b0d6a02af52f6',
    'dist/src/worker/status.js': 'acc8a5e829ef2fea316c63e3b7f1af0dd8540d675078a0989a5e7585eb487a12',
    // The rest of the writer's own import closure (the helpers whose behaviour the allowlist cites, such as
    // worker/denomination.js): pinned, never loaded.
    'dist/src/account-activity.js': '3695651934c1bc6c761d63d6a2491689ef98269f91044cdbbf12af4505d53ab8',
    'dist/src/account-creation-events.js': '6c0af16c47e4d64aadef61d07a1626fec2306c43bdd059816be6ca3ff99b14b9',
    'dist/src/config.js': '32ea7b419a69692949851ce727e6e99164468773b90f8916e2519128ae5a8a0a',
    'dist/src/kasumi-admission.js': '9f17cbd6ec51a465c2d9d5e8fd317b3343b22eaf280cf901c85b3f51464e0d73',
    'dist/src/postgres-session.js': '57470f669bb4838f8044e6d1433b4aac6cfae2bb26578fffae62d521f4ba6489',
    'dist/src/recovery-header.js': 'f200adbbe2c9156c3797f09ba187c1ee89a8e7f717a354439baf8c473184a297',
    'dist/src/recovery-metadata-cache.js': '86235d03ccc85c8b3ee484d6bccb1829f7e7959f501c648db1af4a90a43ae7a5',
    'dist/src/recovery-metadata.js': '0af506be911cb4c71573dc7ede3baf5c8b3e3d88496c7fa95db281c4b8f6c8f2',
    'dist/src/recovery-query-context.js': 'fb974f575c67ffa1e982a6934b222a3398eefa6bda7a353e0883ea6102c67d66',
    'dist/src/recovery-runtime-upgrades.js': 'c9a117603238e55e70155307853a99e35c3efeaa6200fb334477bb62c8c5ccf9',
    'dist/src/runtime/sora-legacy-types.json': 'b522e7d503ad0ec6d9467f5413ee325e87155d6af83697f6dd22dc24d60129f1',
    'dist/src/scale-block.js': 'b06fea7f24ead438cd2a1fc57c255a08ec9d8a0796c54e5b854f7b14263e219b',
    'dist/src/scripts/backfill-hourly-history.js': 'c90f881203913e67e81486ff5027d4f697bbf5cebf508a36dbd5fe545670fabd',
    'dist/src/scripts/hourly-backfill-archive.js': '39aae7a174c74e2cf89f1faa4b3c3dc76c9787c1697284ba42e3f5134796bacb',
    'dist/src/scripts/hourly-backfill-constants.js': 'c5eb2813fb1f073bc1e471933f954aa314af8bca5dc839ebc0a735ccf63b88d6',
    'dist/src/worker/checkpointRepair.js': '1f634fee7541f92261c2d4f323ffa41b4475e578894c98b95803d0fd0220f991',
    'dist/src/worker/denomination.js': '9b11015d326ce3abac5b63d634503a38ed2656054530b80ff10b0db1dee36d0d',
    'dist/src/worker/historicalTimestamp.js': '92ab805cad0e17a4bb6877acc6504819a3624132b5bad7090cc77dd23f72c8d3',
  },
};

/** The writer the allowlist describes: its import closure is pinned with the tool's, but the tool never loads it. */
const WRITER_MODULE = 'dist/src/worker/chain.js';
const ENTRY_MODULES = [
  'dist/src/repository/rocksdb-document.js',
  'dist/src/repository/rocksdb.js',
  'dist/src/repository/types.js',
  'dist/src/repository/validation.js',
  'dist/src/stats-recovery.js',
  'dist/src/worker/status.js',
  'dist/src/worker/hourly-history.js',
  'dist/src/history-transaction-alias.js',
  'dist/src/soraIdentity.js',
  'dist/src/tonswap-burn.js',
  'dist/src/public-burn-activity.js',
  'dist/src/account-creation-coverage.js',
  'dist/src/closed-vault-history.js',
  'dist/src/earlier-account-coverage.js',
  'dist/src/incoming-bridge-coverage.js',
  'dist/src/account-activity-coverage.js',
  'dist/src/archived-network-counters.js',
  'dist/src/ethereum-bridge-history.js',
  'dist/src/account-activity.js',
];
const PACKAGES = ['msgpackr', 'ordered-binary'];
/**
 * The packages whose code decides a verdict: the decoders (msgpackr, run without its native string extractor, and
 * ordered-binary) and the address codec the closed-vault archive is parsed with (@polkadot/util-crypto), each with its
 * whole non-optional dependency tree. Their reviewed digests (`packageTreeDigest` over the clean dd90c45 build) are
 * verified before the release is loaded. Platform-specific native packages are not loaded for any verdict.
 */
export const PINNED_PACKAGES = Object.freeze({
  'msgpackr': '2e682a390d742718fad1fdb78e916888ac47186abe64dea25b7c47e13264ffbf',
  'ordered-binary': 'a10e0203e247eaec0725299aa6fcfc894913e9a0b8380dc8f14ae2d1443843e2',
  '@polkadot/util-crypto': '8877fae1eb483f070eeb987b91e8797db4e887f8923417023922959b3f6161b0',
});

/** One digest over a package and every non-optional dependency it resolves to, as installed under the release root. */
export function packageTreeDigest(root, name, from = root) {
  const seen = new Map();
  const visit = (packageName, from) => {
    let directory = null;
    for (let base = from; ; base = dirname(base)) {
      const candidate = join(base, 'node_modules', packageName);
      try { if (statSync(join(candidate, 'package.json')).isFile()) { directory = candidate; break; } } catch { /* look further up */ }
      if (base === root || dirname(base) === base) break;
    }
    if (!directory) throw new Error(`${packageName} is not installed under ${root}`);
    const real = realpathSync(directory);
    if (seen.has(real)) return;
    const manifest = JSON.parse(readFileSync(join(real, 'package.json'), 'utf8'));
    seen.set(real, `${manifest.name}@${manifest.version} ${packageDigest(real).filesSha256}`);
    for (const dependency of Object.keys(manifest.dependencies ?? {}).sort()) visit(dependency, real);
  };
  visit(name, from);
  const lines = [...seen.values()].sort().join('\n');
  return { packages: seen.size, sha256: createHash('sha256').update(lines).digest('hex') };
}

function packageEntry(root, name) {
  const directory = join(root, 'node_modules', name);
  const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
  const exported = manifest.exports?.['.'] ?? manifest.exports;
  const pick = (value) => typeof value === 'string' ? value : value && typeof value === 'object'
    ? pick(value.node) ?? pick(value.import) ?? pick(value.default) : undefined;
  const entry = pick(exported) ?? manifest.module ?? manifest.main;
  if (!entry) throw new Error(`Cannot resolve the ESM entry of ${name} in ${root}`);
  return { directory, version: manifest.version, entry: resolve(directory, entry), manifestPath: join(directory, 'package.json') };
}

/** Every file of a package directory (its whole decoder, not only the entry point), as one digest. */
function packageDigest(directory) {
  const files = [];
  const walk = (path) => {
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) { if (entry.name !== 'node_modules') walk(full); } else if (entry.isFile()) files.push(full);
    }
  };
  walk(directory);
  const lines = files.map((file) => `${fileSha256(file)}  ${relative(directory, file).split(sep).join('/')}\n`).join('');
  return { files: files.length, filesSha256: createHash('sha256').update(lines).digest('hex') };
}

/** Relative static and dynamic import specifiers of one compiled module. */
function relativeImports(source) {
  const found = new Set();
  for (const pattern of [/\bfrom\s*['"](\.{1,2}\/[^'"]+)['"]/g, /\bimport\s*['"](\.{1,2}\/[^'"]+)['"]/g, /\bimport\s*\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g]) {
    for (const match of source.matchAll(pattern)) found.add(match[1]);
  }
  return [...found];
}

/** Every dist module reachable through relative imports from the entry modules, with its digest. */
function moduleClosure(root, entries) {
  const seen = new Map();
  const pending = entries.map((entry) => join(root, entry));
  while (pending.length) {
    const file = pending.pop();
    if (seen.has(file)) continue;
    const source = readFileSync(file, 'utf8');
    seen.set(file, fileSha256(file));
    for (const specifier of relativeImports(source)) pending.push(resolve(dirname(file), specifier));
  }
  return [...seen.entries()].map(([file, digest]) => ({ path: relative(root, file).split(sep).join('/'), sha256: digest }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
}

export async function loadRelease(releaseRoot) {
  if (!releaseRoot) throw new Error('--release is required');
  const root = realpathSync(releaseRoot);
  if (!statSync(join(root, 'dist', 'src')).isDirectory()) throw new Error(`${root} has no dist/src`);
  const mismatched = [];
  for (const [path, expected] of Object.entries(ALLOWLIST_BASIS.files)) {
    let actual = null;
    try { actual = fileSha256(join(root, path)); } catch { actual = null; }
    if (actual !== expected) mismatched.push({ path, expected, actual });
  }
  // The whole import closure must be pinned before anything is loaded: a verdict-producing dependency cannot change.
  const closure = moduleClosure(root, [...ENTRY_MODULES, WRITER_MODULE]);
  for (const file of closure) {
    if (ALLOWLIST_BASIS.files[file.path] !== file.sha256) mismatched.push({ path: file.path, expected: ALLOWLIST_BASIS.files[file.path] ?? null, actual: file.sha256 });
  }
  // Node resolves a bare import from the importing file's directory upwards: verify the tree each importer would load.
  // The comparator imports the decoders itself from the release root (packageEntry): that copy is verified as well.
  for (const [name, expected] of Object.entries(PINNED_PACKAGES)) {
    const importers = closure.filter((file) => new RegExp(`from\\s*['"]${name.replace('/', '\\/')}['"]`).test(readFileSync(join(root, file.path), 'utf8')))
      .map((file) => ({ label: file.path, from: dirname(join(root, file.path)) }));
    const resolutions = importers.length ? importers : [{ label: 'dist/src/stats-recovery.js', from: join(root, 'dist', 'src') }];
    if (PACKAGES.includes(name)) resolutions.push({ label: '(comparator)', from: root });
    for (const { label, from } of resolutions) {
      let actual = null;
      try { actual = packageTreeDigest(root, name, from).sha256; } catch { actual = null; }
      if (actual !== expected) mismatched.push({ path: `${label} -> ${name}`, expected, actual });
    }
  }
  if (mismatched.length) {
    const error = new Error(`Release ${root} differs from the reviewed allowlist basis ${ALLOWLIST_BASIS.commit}: ` +
      mismatched.map((item) => item.path).join(', '));
    error.details = mismatched;
    throw error;
  }
  // The pinned pure-JavaScript decoder decides every value, never a platform-specific native string extractor.
  process.env.MSGPACKR_NATIVE_ACCELERATION_DISABLED = 'true';
  const load = (path) => import(pathToFileURL(join(root, path)).href);
  const [documentModule, rocksModule, typesModule, validationModule, statsModule, statusModule, hourlyModule, aliasModule,
    identityModule, tonswapModule, burnModule, creationModule, closedVaultModule, earlierModule, bridgeModule, activityModule,
    countersModule, ethereumModule, accountActivityModule] = await Promise.all(ENTRY_MODULES.map(load));
  const packages = {};
  const packageRecords = [];
  for (const name of PACKAGES) {
    const resolved = packageEntry(root, name);
    packages[name] = await import(pathToFileURL(resolved.entry).href);
    packageRecords.push({ name, version: resolved.version, entry: relative(root, resolved.entry).split(sep).join('/'),
      entrySha256: fileSha256(resolved.entry), packageJsonSha256: fileSha256(resolved.manifestPath), ...packageDigest(resolved.directory) });
  }
  // The same bounded document encoder and physical framing as rocksdb.ts:1923 and kasumi-storage.ts:193.
  const encoder = new packages.msgpackr.Encoder({ copyBuffers: true });
  const required = {
    writerBytes: (document, formatVersion) => {
      const envelope = documentModule.encodeRocksDocument(document, formatVersion === 3 ? 'brotli' : 'none');
      const bytes = encoder.encode(envelope, 1536);
      return bytes.subarray(bytes.start, bytes.end);
    },
    decodeRocksDocument: documentModule.decodeRocksDocument,
    rocksCompactIndexKeysForDocument: rocksModule.rocksCompactIndexKeysForDocument,
    ROCKSDB_FORMAT_METADATA_KEY: rocksModule.ROCKSDB_FORMAT_METADATA_KEY,
    INDEXER_COLLECTIONS: typesModule.INDEXER_COLLECTIONS,
    normalizeIndexerDocument: validationModule.normalizeIndexerDocument,
    parseRuntimeUInt32: validationModule.parseRuntimeUInt32,
    uniqueIndexedAccountIds: accountActivityModule.uniqueIndexedAccountIds,
    statsEvidenceDigest: statsModule.statsEvidenceDigest,
    statsRecoveryAdmission: statsModule.statsRecoveryAdmission,
    requireStatsRecoveryState: statsModule.requireStatsRecoveryState,
    indexerCapabilities: statsModule.indexerCapabilities,
    parsePersistedWorkerStatus: statusModule.parsePersistedWorkerStatus,
    STATS_ADMISSION_ID: statsModule.STATS_ADMISSION_ID,
    STATS_CURSOR_ID: statsModule.STATS_CURSOR_ID,
    STATS_RECONCILIATION_ID: statsModule.STATS_RECONCILIATION_ID,
    STATS_VOLUME_REPAIR_ID: statsModule.STATS_VOLUME_REPAIR_ID,
    WORKER_STATUS_DOCUMENT_ID: statusModule.WORKER_STATUS_DOCUMENT_ID,
    assetHourlyCloseId: hourlyModule.assetHourlyCloseId,
    HOURLY_HISTORY_ASSETS: hourlyModule.HOURLY_HISTORY_ASSETS,
    HOURLY_HISTORY_GENESIS: hourlyModule.HOURLY_HISTORY_GENESIS,
    validateHourlyHistoryTargets: hourlyModule.validateHourlyHistoryTargets,
    // The writer's own price discovery and boundary close builder (the pinned worker/hourly-history.js it imports).
    deriveAssetPrices: hourlyModule.deriveAssetPrices,
    buildAssetHourlyCloseDocumentsAtBoundary: hourlyModule.buildAssetHourlyCloseDocumentsAtBoundary,
    isHistoryWireAlias: aliasModule.isHistoryWireAlias,
    historyWireAlias: aliasModule.historyWireAlias,
    parseStoredSoraChainState: identityModule.parseStoredSoraChainState,
    parseStoredSoraChainIdentity: identityModule.parseStoredSoraChainIdentity,
    TONSWAP_COVERAGE_ID: tonswapModule.TONSWAP_COVERAGE_ID,
    readPublicBurnActivity: burnModule.readPublicBurnActivity,
    readPublishedBurnActivity: burnModule.readPublishedBurnActivity,
    readHistoricalTonswapActivity: burnModule.readHistoricalTonswapActivity,
    loadHistoricalTonswapCampaign: burnModule.loadHistoricalTonswapCampaign,
    loadPublicBurnPrefix: burnModule.loadPublicBurnPrefix,
    loadPublicBurnHistory: burnModule.loadPublicBurnHistory,
    loadAccountCreationPrefix: creationModule.loadAccountCreationPrefix,
    loadClosedVaultHistory: closedVaultModule.loadClosedVaultHistory,
    loadEarlierAccountCoverage: earlierModule.loadEarlierAccountCoverage,
    loadIncomingBridgeCoverage: bridgeModule.loadIncomingBridgeCoverage,
    loadActivityCoverage: activityModule.loadActivityCoverage,
    activityCheckpoint: activityModule.activityCheckpoint,
    loadArchivedNetworkCounters: countersModule.loadArchivedNetworkCounters,
    loadEthereumBridgeHistory: ethereumModule.loadEthereumBridgeHistory,
    isNonzeroCanonicalSubstrateHash: identityModule.isNonzeroCanonicalSubstrateHash,
    unpack: packages.msgpackr.unpack,
    toBufferKey: packages['ordered-binary'].toBufferKey,
    fromBufferKey: packages['ordered-binary'].fromBufferKey,
  };
  for (const [name, value] of Object.entries(required)) {
    if (value === undefined) throw new Error(`Release ${root} does not export ${name}`);
  }
  // msgpackr may load the native msgpackr-extract string decoder: bind every such package too.
  for (const name of ['msgpackr-extract', ...(() => {
    try { return readdirSync(join(root, 'node_modules', '@msgpackr-extract')).map((entry) => `@msgpackr-extract/${entry}`); } catch { return []; }
  })()]) {
    const directory = join(root, 'node_modules', name);
    try { statSync(directory); } catch { continue; }
    packageRecords.push({ name, version: JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')).version, ...packageDigest(directory) });
  }
  return {
    root,
    ...required,
    record: {
      root,
      allowlistBasis: ALLOWLIST_BASIS.commit,
      pinnedFiles: Object.entries(ALLOWLIST_BASIS.files).map(([path, sha]) => ({ path, sha256: sha })),
      importedFiles: closure,
      packages: packageRecords,
      pinnedPackages: Object.entries(PINNED_PACKAGES).map(([name, sha256]) => ({ name, sha256 })),
    },
  };
}
