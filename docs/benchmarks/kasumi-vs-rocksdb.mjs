#!/usr/bin/env node
// Kasumi versus RocksDB through the Polkaswap indexer's real repository, GraphQL resolvers and
// finalized BLOCK network snapshots. It needs a built pre-removal indexer (commit 3ed713b), which
// still contains both storage engines. See README.md in this directory.
//
//   node kasumi-vs-rocksdb.mjs --release DIR --addon /abs/kasumi_live_node.node \
//     --fixture network-blocks-28280001-28284096.jsonl.gz --work /scratch/dir --out results/x.json \
//     [--scale 1] [--rounds 3] [--query-iterations 40] [--scan-iterations 15] [--heavy-iterations 5]
//     [--warmup 3] [--after-maintenance-iterations 0] [--indexer-commit 3ed713b] [--indexer-git DIR]
//     [--kasumi-commit SHA] [--sync-addon FILE] [--kasumi-release DIR] [--kasumi-release-commit SHA]
//     [--kasumi-sync-interval-ms 1000] [--kasumi-read-cache-bytes 8388608] [--point-passes 5]
//     [--maintenance-samples 1] [--kasumi-note TEXT] [--limit-blocks N] [--deployed-cache-iterations N]
//     [--interval-phases]
//
// --kasumi-release runs the Kasumi engine through another built indexer (a Kasumi-only release with
// KasumiRepository), while RocksDB keeps running through --release. Without it both engines use --release,
// and the phases that need the Kasumi-only adapter (interval durability, the read cache, read-only handles)
// are skipped. The opt-in interval durability (a solo write phase and a maintenance variant) runs only with
// --interval-phases, and also needs --kasumi-release for the write phase. --limit-blocks shortens the fixture for a smoke test of this script; never report such a run.
//   node kasumi-vs-rocksdb.mjs --summarize results/a.json [results/b.json ...]
//
// Every phase runs in a fresh child process, and the engines of a phase are open in the same process and
// alternate, so they see the same machine load:
//   write "matched durability":  Kasumi (WAL synced per commit) and RocksDB with its WAL synced per transaction;
//   write "deployed settings":   Kasumi as deployed (WAL synced per commit) and RocksDB as deployed (no WAL sync);
//   write "solo":                Kasumi as deployed, Kasumi with the opt-in interval durability, and RocksDB as
//                                deployed, each alone in its own process, one after another in an order that
//                                rotates per round. The interval writer's background synchronization would
//                                otherwise land in, and be charged to, another engine's window. The interval run
//                                also measures how many acknowledged commits a power loss could take;
//   read "as deployed":          the GraphQL reads again with the deployed document cache (10,000 documents,
//                                256 MiB) on both engines, as the Stats writer and the RocksDB hold run (the
//                                schema's 2-second connection cache stays bypassed, so queries reach the repository);
//   read, point reads, maintenance: Kasumi and RocksDB (and the Kasumi variants named in each phase).
// Two RocksDB instances never share a process: they would share the binding's global block cache and
// write-buffer manager.
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {gunzipSync} from 'node:zlib';

const SELF = fileURLToPath(import.meta.url);
const FIXTURE_SHA256 = '7dc977b532aafb42ae07c4c9aa006cc56bb90ae04110f66daef4ea7e342b43dd';
const BASE_BLOCKS = 4096;
const FIRST_HEIGHT = 28_280_001;
const WINDOW = 64;
const POINT_CHUNK = 64;
const now = process.hrtime.bigint;
const sha = data => createHash('sha256').update(data).digest('hex');
const since = start => Number(now() - start);
const isKasumi = engine => engine.startsWith('kasumi');
const isInterval = engine => engine.startsWith('kasumi-interval');
const ENGINE_NAMES = Object.freeze({
  kasumi: 'Kasumi, WAL synced per commit (default; matched-durability phase)',
  rocks: 'RocksDB, WAL synced per transaction',
  'kasumi-deployed': 'Kasumi as deployed: WAL synced per commit',
  'kasumi-interval': 'Kasumi, opt-in interval durability (solo process)',
  'kasumi-solo': 'Kasumi as deployed: WAL synced per commit (solo process)',
  'rocks-nosync-solo': 'RocksDB as deployed: no WAL sync (solo process)',
  'rocks-nosync': 'RocksDB as deployed (no WAL sync)',
  'kasumi-cache': 'Kasumi writer handle with read cache',
  'kasumi-ro': 'Kasumi read-only handle (recovery hold)',
  'kasumi-ro-cache': 'Kasumi read-only handle with read cache',
  'kasumi-ordered': 'Kasumi checkpoint under interval durability, then sync()',
});

// The fixture harness settings (kasumi benchmarks/indexer-kv/application-stats.mjs) applied to the
// 3ed713b AppConfig. Brotli is the production Pi document mode; the repository document cache is off
// so reads reach storage.
const REPOSITORY_SETTINGS = Object.freeze({
  rocksdbDocumentCompression: 'brotli', rocksdbParallelism: 1, rocksdbEnableStats: false,
  rocksdbBlockCacheMb: 8, rocksdbWriteBufferManagerMb: 16, rocksdbWatchQueueMax: 64,
  rocksdbQueryMaxScannedRows: 100_000, rocksdbDocumentCacheMax: 0, rocksdbDocumentCacheMaxBytes: 0,
});

// What the deployed services set: the Kasumi Stats writer leaves the indexer default (10,000 documents,
// 256 MiB) and the RocksDB hold sets ROCKSDB_DOCUMENT_CACHE_MAX=10000, ROCKSDB_DOCUMENT_CACHE_MAX_BYTES=268435456.
const DEPLOYED_DOCUMENT_CACHE = Object.freeze({max: 10_000, bytes: 256 * 1024 * 1024});

/**
 * Which engines each phase of a round runs. Nothing uses interval durability unless intervalPhases is set: the
 * opt-in is never selected by default, here as anywhere else in the repository.
 */
function roundPlan({round, hasKasumiRelease, addonHasIntervalDurability, intervalPhases}) {
  const rotate = (list, by) => [...list.slice(by % list.length), ...list.slice(0, by % list.length)];
  const interval = intervalPhases === true && hasKasumiRelease && addonHasIntervalDurability;
  return {
    pair: round % 2 === 0 ? ['kasumi', 'rocks'] : ['rocks', 'kasumi'],
    deployed: rotate(['kasumi-deployed', 'rocks-nosync'], round),
    solo: rotate(['kasumi-solo', ...(interval ? ['kasumi-interval'] : []), 'rocks-nosync-solo'], round),
    point: hasKasumiRelease ? ['kasumi-cache', 'kasumi-ro', 'kasumi-ro-cache'] : [],
    maintain: ['rocks-nosync', ...(intervalPhases === true && addonHasIntervalDurability ? ['kasumi-ordered'] : [])],
  };
}

function parseArgs(argv) {
  const out = {_: []};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) { out._.push(arg); continue; }
    const name = arg.slice(2);
    if (name === 'summarize') { out.summarize = true; continue; }
    // The opt-in interval durability is measured only when asked for, like every other use of it.
    if (name === 'interval-phases') { out['interval-phases'] = true; continue; }
    const value = argv[++i];
    if (value === undefined) throw new Error(`missing value for ${arg}`);
    out[name] = value;
  }
  return out;
}

function load() {
  let uptime = null;
  try { uptime = execFileSync('uptime', {encoding: 'utf8'}).trim(); } catch {}
  return {at: new Date().toISOString(), uptime, loadavg: os.loadavg().map(v => Number(v.toFixed(2)))};
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
}

function stats(values, scale = 1) {
  const sorted = Float64Array.from(values).sort();
  const pick = p => percentile(sorted, p) / scale;
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {n: sorted.length, median: pick(0.5), p95: pick(0.95), p99: pick(0.99), min: sorted[0] / scale,
    max: sorted[sorted.length - 1] / scale, mean: sum / sorted.length / scale};
}

// Argument spreads overflow the stack above roughly 100,000 values (a scale-32 run has 131,072 blocks).
const append = (target, source) => { for (const value of source) target.push(value); return target; };
const maxOf = values => { let max = -Infinity; for (const value of values) if (value > max) max = value; return max; };

const round3 = value => value === null ? null : Number(value.toFixed(3));
const compact = s => Object.fromEntries(Object.entries(s).map(([k, v]) => [k, typeof v === 'number' && k !== 'n' ? round3(v) : v]));

function footprint(dir) {
  let allocated = 0, logical = 0, rocksInfoLogs = 0;
  const files = {};
  for (const name of fs.readdirSync(dir, {recursive: true})) {
    const stat = fs.lstatSync(path.join(dir, name));
    if (!stat.isFile()) continue;
    allocated += stat.blocks * 512;
    logical += stat.size;
    if (/^LOG(\.old\.\d+)?$/.test(path.basename(name))) rocksInfoLogs += stat.blocks * 512;
    files[name] = [stat.size, stat.blocks * 512];
  }
  return {allocated_bytes: allocated, logical_bytes: logical, rocksdb_info_log_allocated_bytes: rocksInfoLogs,
    file_count: Object.keys(files).length, files};
}

// ---------------------------------------------------------------- release, fixture and configuration

async function loadRelease(release) {
  const dep = createRequire(path.join(release, 'package.json'));
  const mod = name => import(pathToFileURL(path.join(release, 'dist', name)));
  const {RocksRepository} = await mod('src/repository/rocksdb.js');
  const {decodeRocksDocument} = await mod('src/repository/rocksdb-document.js');
  const {createSchema} = await mod('src/graphql/resolvers.js');
  const {readConfig} = await mod('src/config.js');
  const {PINNED_NETWORK_VOLUME_QUERIES} = await mod('tests/pinned-network-volume-fixture.js');
  // The same ESM class the release's RocksRepository imports.
  const rocksPackage = path.resolve(path.dirname(dep.resolve('@harperfast/rocksdb-js')), '..');
  const rocksEntry = JSON.parse(fs.readFileSync(path.join(rocksPackage, 'package.json'))).exports['.'].import;
  const {RocksDatabase} = await import(pathToFileURL(path.join(rocksPackage, rocksEntry)));
  return {dep, RocksRepository, decodeRocksDocument, createSchema, readConfig, PINNED_NETWORK_VOLUME_QUERIES,
    RocksDatabase, graphql: dep('graphql').graphql, unpack: dep('msgpackr').unpack,
    fromBufferKey: dep('ordered-binary').fromBufferKey,
    K: process.env.KASUMI_VS_ROCKSDB_KASUMI_RELEASE ? await loadKasumiRelease(process.env.KASUMI_VS_ROCKSDB_KASUMI_RELEASE) : null};
}

// A Kasumi-only release (after RocksDB was removed): its own repository, resolvers and GraphQL instance.
async function loadKasumiRelease(release) {
  const dep = createRequire(path.join(release, 'package.json'));
  const mod = name => import(pathToFileURL(path.join(release, 'dist', name)));
  const {KasumiRepository} = await mod('src/repository/kasumi.js');
  const {createSchema} = await mod('src/graphql/resolvers.js');
  const {readConfig} = await mod('src/config.js');
  return {release, KasumiRepository, createSchema, readConfig, graphql: dep('graphql').graphql};
}

// How each Kasumi engine name opens its repository through the Kasumi-only release. Everything not named
// here is that release's default: per-commit durability, strict WAL recovery, no read cache.
function kasumiVariant(engine, spec) {
  return {
    intervalMs: isInterval(engine) ? spec.kasumiSyncIntervalMs : undefined,
    cacheBytes: engine.endsWith('-cache') ? spec.kasumiReadCacheBytes : 0,
    readOnly: engine.startsWith('kasumi-ro'),
  };
}

// The same repository settings, named as the Kasumi-only release names them.
function kasumiReleaseConfig(K, dir, addon, documentCache) {
  const base = K.readConfig();
  assert.equal(base.storageEngine, 'postgres', 'run children with STORAGE_ENGINE unset');
  // Nothing in a child's environment may select a durability, recovery or cache: each variant sets its own.
  for (const name of ['kasumiDurability', 'kasumiSyncIntervalMs', 'kasumiWalRecovery', 'kasumiReadCacheBytes']) {
    assert.equal(base[name], undefined, `${name} must not come from the environment`);
  }
  return {...base, storageEngine: 'kasumi', kasumiPath: dir, kasumiNativeModule: addon,
    kasumiDocumentCompression: REPOSITORY_SETTINGS.rocksdbDocumentCompression,
    kasumiWatchQueueMax: REPOSITORY_SETTINGS.rocksdbWatchQueueMax,
    kasumiQueryMaxScannedRows: REPOSITORY_SETTINGS.rocksdbQueryMaxScannedRows,
    kasumiDocumentCacheMax: documentCache?.max ?? REPOSITORY_SETTINGS.rocksdbDocumentCacheMax,
    kasumiDocumentCacheMaxBytes: documentCache?.bytes ?? REPOSITORY_SETTINGS.rocksdbDocumentCacheMaxBytes};
}

// The real 4,096 finalized BLOCK documents. Scale k > 1 appends k-1 synthetic copies whose id,
// blockHeight and timestamp are shifted consistently (real document shapes, synthetic keys).
function loadDocs(L, fixture, scale, limit) {
  const raw = gunzipSync(fs.readFileSync(fixture));
  assert.equal(sha(raw), FIXTURE_SHA256, 'unexpected fixture');
  const lines = raw.toString('utf8').trimEnd().split('\n');
  assert.equal(lines.length, BASE_BLOCKS);
  const base = lines.map((line, i) => {
    const [op, key, value] = JSON.parse(line).ops[0];
    assert.equal(op, 'put');
    const [kind, collection, id] = L.fromBufferKey(Buffer.from(key, 'hex'));
    assert.deepEqual([kind, collection, id], ['d', 'networkSnapshots', 'block-' + (FIRST_HEIGHT + i)]);
    const doc = L.decodeRocksDocument(collection, id, L.unpack(Buffer.from(value, 'hex')), 3);
    assert.deepEqual(Object.keys(doc).sort(), ['blockHeight', 'collection', 'data', 'id', 'timestamp']);
    assert.equal(doc.data.id, doc.id);
    assert.equal(doc.data.timestamp, doc.timestamp);
    assert.equal(doc.data.type, 'BLOCK');
    return doc;
  });
  if (limit) base.length = Math.min(base.length, limit);
  const span = base.at(-1).timestamp - base[0].timestamp + 6;
  const docs = [];
  for (let copy = 0; copy < scale; copy++) {
    for (const doc of base) {
      if (copy === 0) { docs.push(doc); continue; }
      const blockHeight = doc.blockHeight + copy * base.length, timestamp = doc.timestamp + copy * span;
      const id = 'block-' + blockHeight;
      docs.push({...doc, id, blockHeight, timestamp, data: {...doc.data, id, timestamp}});
    }
  }
  for (let i = 1; i < docs.length; i++) {
    assert(docs[i].timestamp > docs[i - 1].timestamp && docs[i].blockHeight === docs[i - 1].blockHeight + 1);
  }
  return docs;
}

function benchConfig(L, engine, dir, documentCache) {
  const base = L.readConfig();
  assert.equal(base.storageEngine, 'postgres', 'run children with STORAGE_ENGINE unset');
  return {...base, ...REPOSITORY_SETTINGS, storageEngine: engine === 'kasumi' ? 'kasumi' : 'rocksdb',
    ...(engine === 'kasumi' ? {kasumiPath: dir} : {}), rocksdbPath: dir,
    ...(documentCache ? {rocksdbDocumentCacheMax: documentCache.max, rocksdbDocumentCacheMaxBytes: documentCache.bytes} : {})};
}

function loadSync(file) { return createRequire(import.meta.url)(file); }

// F_FULLFSYNC (fsync on Linux) of every regular file below dir, then of dir itself.
function syncDirectoryTree(dir, syncFile) {
  for (const name of fs.readdirSync(dir, {recursive: true})) {
    const file = path.join(dir, name);
    if (!fs.lstatSync(file).isFile()) continue;
    const fd = fs.openSync(file, 'r');
    try { syncFile(fd); } finally { fs.closeSync(fd); }
  }
  syncDirectory(dir, syncFile);
}

function syncDirectory(dir, syncFile) {
  const fd = fs.openSync(dir, 'r');
  try {
    try { syncFile(fd); return 'F_FULLFSYNC/fsync via sync addon'; }
    catch { fs.fsyncSync(fd); return 'fsync'; }
  } finally { fs.closeSync(fd); }
}

// The installed binding commits with RocksDB's default WriteOptions (sync=false). For durable parity
// with Kasumi, synchronize the WAL after every repository transaction: F_FULLFSYNC on macOS and
// fsync on Linux (sync.c), as kasumi benchmarks/indexer-kv/rocks-durable.mjs does. That helper rejects
// WAL rotation; this one follows it. The repository serializes writes, and RocksDB switches memtables
// (creating a new WAL) before it writes a batch, so a transaction either grew the active WAL or went to a
// newer one. When the active WAL did not grow, or on every 64th acknowledgement as a check, the directory
// is listed; after a switch the previous descriptor, every newer WAL and the directory are synchronized
// before the transaction is acknowledged.
function durableRocksWal(dir, syncFile) {
  const wals = () => fs.readdirSync(dir).filter(name => /^\d+\.log$/.test(name))
    .map(name => ({name, number: Number(name.slice(0, -4))})).sort((a, b) => a.number - b.number);
  const syncPath = file => {
    const fd = fs.openSync(file, 'r+');
    try { syncFile(fd); } finally { fs.closeSync(fd); }
  };
  // Persist the initialized database: prepare() wrote metadata through the unsynchronized WAL.
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    if (fs.lstatSync(file).isFile()) syncPath(file);
  }
  const directoryMethod = syncDirectory(dir, syncFile);
  let active = wals().at(-1);
  assert(active, 'RocksDB WAL not found');
  let fd = fs.openSync(path.join(dir, active.name), 'r+');
  let size = fs.fstatSync(fd).size;
  const counters = {acknowledged: 0, wal_syncs: 0, rotations: 0, rotated_wal_syncs: 0, directory_syncs: 1,
    directory_listings: 0, appended_before_rotation: 0, directory_sync_method: directoryMethod, wal_files_seen: [active.name]};
  return {
    counters,
    confirm() {
      const next = fs.fstatSync(fd).size;
      const check = ++counters.acknowledged % 64 === 0;
      counters.wal_syncs++;
      if (next > size && !check) {
        syncFile(fd);
        size = next;
        return;
      }
      counters.directory_listings++;
      const current = wals();
      const newest = current.at(-1);
      assert(newest && newest.number >= active.number, 'RocksDB active WAL disappeared');
      if (newest.number === active.number) {
        assert(next > size, 'buffered or missing RocksDB WAL write');
        syncFile(fd);
        size = next;
        return;
      }
      // Memtable switch. The previous descriptor stays valid even if RocksDB already deleted the file.
      if (next > size) counters.appended_before_rotation++;
      syncFile(fd);
      fs.closeSync(fd);
      counters.rotated_wal_syncs++;
      for (const wal of current) {
        if (wal.number <= active.number || wal.number >= newest.number) continue;
        try { syncPath(path.join(dir, wal.name)); counters.rotated_wal_syncs++; }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      const grewOld = next > size;
      active = newest;
      counters.wal_files_seen.push(active.name);
      fd = fs.openSync(path.join(dir, active.name), 'r+');
      syncFile(fd);
      syncDirectory(dir, syncFile);
      counters.directory_syncs++;
      counters.rotations++;
      size = fs.fstatSync(fd).size;
      assert(size > 0 || grewOld, 'acknowledged RocksDB transaction not found in any WAL');
    },
    close() { fs.closeSync(fd); },
  };
}

async function openRepository(L, engine, dir, addon, {create = false, spec = {}} = {}) {
  const kasumi = isKasumi(engine);
  if (create && kasumi) {
    const {LiveDatabase} = createRequire(import.meta.url)(addon);
    LiveDatabase.create(dir).close();
  }
  const opened = now();
  let repository;
  if (kasumi && L.K) {
    const variant = kasumiVariant(engine, spec);
    const config = {...kasumiReleaseConfig(L.K, dir, addon, spec.documentCache),
      ...(variant.intervalMs ? {kasumiDurability: 'interval', kasumiSyncIntervalMs: variant.intervalMs} : {}),
      ...(variant.cacheBytes ? {kasumiReadCacheBytes: variant.cacheBytes} : {})};
    // Only the service writer applies the configured durability, exactly as src/combined.ts asks for it.
    repository = variant.readOnly ? L.K.KasumiRepository.openReadOnly(config)
      : new L.K.KasumiRepository(config, {serviceWriter: variant.intervalMs !== undefined});
    assert.deepEqual(repository.db.durability, variant.intervalMs ? {mode: 'interval', syncIntervalMs: variant.intervalMs} : {mode: 'commit'});
    assert.equal(repository.db.readOnly, variant.readOnly);
  } else if (kasumi) {
    assert(['kasumi', 'kasumi-deployed', 'kasumi-solo'].includes(engine), `${engine} needs --kasumi-release`);
    repository = new L.RocksRepository(benchConfig(L, 'kasumi', dir, spec.documentCache));
  } else repository = new L.RocksRepository(benchConfig(L, 'rocksdb', dir, spec.documentCache));
  const openNs = since(opened);
  const preparing = now();
  await repository.prepare();
  return {repository, open_ns: openNs, prepare_ns: since(preparing)};
}

// ---------------------------------------------------------------- GraphQL workloads

function frontendQueries(release) {
  const file = path.join(release, 'tests/fixtures/stats-backlog/frontend-queries.json');
  return JSON.parse(fs.readFileSync(file, 'utf8')).queries.filter(q => q.query.includes('networkSnapshots'));
}

// Builds the timed read set for this slice. "$NOW" is the newest indexed BLOCK timestamp, as for a
// browser reading the live tail. Queries that select no rows on a BLOCK-only slice are returned as dropped.
function buildQueries(L, release, docs, scale, iterations, requireRows = true) {
  const newest = docs.at(-1).timestamp;
  const nowHour = Math.floor(newest / 3600) * 3600;
  const windowDocs = docs.slice(-BASE_BLOCKS);
  const timed = [];
  const pinned = L.PINNED_NETWORK_VOLUME_QUERIES;
  for (const entry of pinned) assert.equal(sha(entry.query), entry.querySha256);
  const positive = (list, metric) => list.filter(doc => /[1-9]/.test(String(doc.data[metric])))
    .sort((a, b) => b.timestamp - a.timestamp).map(doc => [doc.timestamp, String(doc.data[metric])]);
  for (const entry of pinned.filter(q => q.type === 'BLOCK' && q.positiveOnly)) {
    const ranges = [{label: scale === 1 ? 'all 4,096 blocks' : 'newest 4,096 blocks', docs: windowDocs, iterations: iterations.query}];
    if (scale > 1) ranges.push({label: `all ${docs.length} blocks`, docs, iterations: iterations.heavy});
    for (const range of ranges) {
      const expected = positive(range.docs, entry.metric);
      timed.push({name: `${entry.operation} [${range.label}]`, source: entry.query, paginates: true,
        variables: {after: null, type: 'BLOCK', from: range.docs.at(-1).timestamp, to: range.docs[0].timestamp},
        iterations: range.iterations, origin: 'tests/pinned-network-volume-fixture.ts',
        check(pages) {
          const actual = pages.flatMap(p => p.data.edges.map(({node}) => [node.timestamp, String(node[entry.metric])]));
          assert.deepEqual(actual, expected, this.name);
          assert(actual.length > 0 || !requireRows, `${this.name} returned no rows`);
          return actual.length;
        }});
    }
  }
  const dropped = [];
  for (const q of frontendQueries(release)) {
    const variables = {};
    for (const [name, value] of Object.entries(q.variables ?? {})) {
      if (typeof value !== 'string' || !value.startsWith('$NOW')) { variables[name] = value; continue; }
      const match = /^\$(NOW|NOW_HOUR)(?:-(\d+))?$/.exec(value);
      assert(match, `unsupported placeholder ${value}`);
      variables[name] = (match[1] === 'NOW' ? newest : nowHour) - Number(match[2] ?? 0);
    }
    if (q.variables?.type === 'HOUR' || q.variables?.type === 'DAY') {
      dropped.push({name: q.name, source: q.query, variables, reason: `${q.variables.type} snapshots; this slice contains only BLOCK snapshots`});
      continue;
    }
    const inTail = docs.filter(doc => doc.timestamp >= variables.start && doc.timestamp <= variables.end)
      .sort((a, b) => b.timestamp - a.timestamp);
    if (q.operationName === 'NetworkChartGapAnchors') {
      const before = docs.filter(doc => doc.timestamp < variables.start).at(-1);
      const after = docs.find(doc => doc.timestamp > variables.end);
      timed.push({name: q.name, source: q.query, paginates: false, variables, iterations: iterations.query,
        origin: 'tests/fixtures/stats-backlog/frontend-queries.json',
        check(pages) {
          assert.equal(pages.length, 1);
          assert.deepEqual(pages[0].before.nodes, before ? [{id: before.id, timestamp: before.timestamp}] : []);
          assert.deepEqual(pages[0].after.nodes, after ? [{id: after.id, timestamp: after.timestamp}] : []);
          assert(pages[0].before.nodes.length + pages[0].after.nodes.length > 0 || !requireRows, `${this.name} returned no rows`);
          return pages[0].before.nodes.length + pages[0].after.nodes.length;
        }});
      continue;
    }
    assert(/GapBlocks$/.test(q.operationName), `unclassified networkSnapshots query ${q.name}`);
    timed.push({name: q.name, source: q.query, paginates: true, variables, iterations: iterations.query,
      origin: 'tests/fixtures/stats-backlog/frontend-queries.json',
      check(pages) {
        const nodes = pages.flatMap(p => p.data.edges.map(e => e.node));
        assert.deepEqual(nodes.map(n => [n.id, n.timestamp, String(n.volumeUSD), String(n.fees)]),
          inTail.map(d => [d.id, d.timestamp, String(d.data.volumeUSD), String(d.data.fees)]), this.name);
        assert(nodes.length > 0 || !requireRows, `${this.name} returned no rows`);
        return nodes.length;
      }});
  }
  // Pinned HOUR operations are also dropped on this slice.
  for (const entry of pinned.filter(q => q.type !== 'BLOCK')) {
    dropped.push({name: entry.operation, source: entry.query,
      variables: {after: null, type: entry.type, from: newest, to: newest - 86_400},
      reason: `${entry.type} snapshots; this slice contains only BLOCK snapshots`});
  }
  return {timed, dropped, newest, nowHour};
}

async function runQuery(L, schema, repository, query, variables = query.variables) {
  const pages = [];
  let after = variables.after ?? null;
  // A schema from another release must be executed by that release's GraphQL instance.
  const graphql = schema.__graphql ?? L.graphql;
  for (let page = 0; page < 10_000; page++) {
    const response = await graphql({schema, source: query.source,
      variableValues: query.paginates ? {...variables, after} : variables, contextValue: {repository}});
    if (response.errors) throw new Error(`${query.name}: ${JSON.stringify(response.errors)}`);
    const data = JSON.parse(JSON.stringify(response.data));
    pages.push(data);
    if (!query.paginates) return pages;
    if (!data.data.pageInfo.hasNextPage) return pages;
    after = data.data.pageInfo.endCursor;
  }
  throw new Error(`${query.name}: too many pages`);
}

// ---------------------------------------------------------------- scans

const canonical = value => JSON.stringify(value, (_key, item) => {
  if (typeof item === 'bigint') return `bigint:${item}`;
  if (item && item.type === 'Buffer' && Array.isArray(item.data)) return `bytes:${Buffer.from(item.data).toString('hex')}`;
  return item;
});

function rawScan(repository) {
  return repository.inspectCurrentSnapshot(db => {
    let rows = 0, keyParts = 0, defined = 0;
    for (const entry of db.getRange()) {
      rows++;
      keyParts += entry.key.length;
      if (entry.value !== undefined) defined++;
    }
    return {rows, key_parts: keyParts, values: defined};
  });
}

function rawDigest(repository) {
  return repository.inspectCurrentSnapshot(db => {
    const hash = createHash('sha256');
    let rows = 0;
    for (const entry of db.getRange()) {
      hash.update(canonical([entry.key, entry.value])).update('\n');
      rows++;
    }
    return {rows, sha256: hash.digest('hex')};
  });
}

async function listDigest(repository) {
  const documents = await repository.list('networkSnapshots');
  const hash = createHash('sha256');
  for (const doc of documents) hash.update(canonical(doc)).update('\n');
  return {rows: documents.length, sha256: hash.digest('hex')};
}

// ---------------------------------------------------------------- child phases

async function childWrite(spec) {
  const L = await loadRelease(spec.release);
  const docs = loadDocs(L, spec.fixture, spec.scale, spec.limit);
  const syncFile = loadSync(spec.syncAddon);
  const opened = {}, durable = {}, wal = {}, interval = {};
  // The storage handle of either release: KasumiStorage (with durableSequence in the Kasumi-only release).
  const sequences = repository => {
    const storage = repository.db;
    const sequence = typeof storage.sequence === 'function' ? storage.sequence() : storage.native.sequence();
    return {sequence, durable: typeof storage.durableSequence === 'function' ? storage.durableSequence() : null};
  };
  for (const engine of spec.engines) {
    opened[engine] = await openRepository(L, engine, spec.dirs[engine], spec.addon, {create: true, spec});
  }
  for (const engine of spec.engines) {
    const repository = opened[engine].repository;
    if (engine === 'rocks') {
      // Durable parity: the binding's own transaction promise resolves only after the WAL sync.
      const raw = repository.db;
      const tracker = durableRocksWal(spec.dirs[engine], syncFile);
      wal[engine] = tracker;
      const transaction = raw.transaction;
      tracker.sync_us = [];
      raw.transaction = async function durableTransaction(...args) {
        const result = await transaction.apply(this, args);
        const t = now();
        tracker.confirm();
        tracker.sync_us.push(Math.round(since(t) / 1000));
        return result;
      };
    }
    if (isKasumi(engine)) durable[engine] = {sequence_before: sequences(repository).sequence, durable_checks: 0};
    if (isInterval(engine)) {
      interval[engine] = {sync_interval_ms: spec.kasumiSyncIntervalMs, unsynced_after_commit: new Uint32Array(docs.length),
        first: sequences(repository).sequence + 1n, acknowledged_ns: new Float64Array(docs.length),
        durable_observed_ns: new Float64Array(docs.length).fill(-1), next: 0};
    }
  }
  const latencies = Object.fromEntries(spec.engines.map(e => [e, new Float64Array(docs.length)]));
  const windows = Object.fromEntries(spec.engines.map(e => [e, []]));
  // CPU per window: the JavaScript thread, and the whole process (which adds RocksDB's and Kasumi's own threads;
  // work another engine's threads still do in the background lands in whichever window is running).
  const threadCpu = () => { const u = process.threadCpuUsage(); return u.user + u.system; };
  const processCpu = () => { const u = process.cpuUsage(); return u.user + u.system; };
  const cpuWindows = Object.fromEntries(spec.engines.map(e => [e, {thread_us: [], process_us: []}]));
  // When each interval commit was first seen durable. It is looked for after every commit of every engine in
  // this process, so the observed delay is an upper bound: the real one, plus the wait for the next look.
  const observeDurable = () => {
    for (const [engine, state] of Object.entries(interval)) {
      const durableThrough = Number(sequences(opened[engine].repository).durable - state.first);
      const at = since(started);
      while (state.next < docs.length && state.next <= durableThrough && state.acknowledged_ns[state.next] > 0) {
        state.durable_observed_ns[state.next++] = at;
      }
    }
  };
  const loadSamples = [load()];
  const started = now();
  for (let start = 0, w = 0; start < docs.length; start += WINDOW, w++) {
    const end = Math.min(start + WINDOW, docs.length);
    // The orchestrator already rotates the engines per round; rotate by window here.
    const shift = w % spec.engines.length;
    const order = [...spec.engines.slice(shift), ...spec.engines.slice(0, shift)];
    for (const engine of order) {
      const repository = opened[engine].repository;
      const lat = latencies[engine];
      const lag = interval[engine]?.unsynced_after_commit;
      const windowStart = now(), threadStart = threadCpu(), processStart = processCpu();
      let bookkeepingNs = 0;
      for (let i = start; i < end; i++) {
        const t = now();
        await repository.upsertMany([docs[i]]);
        const done = now();
        lat[i] = Number(done - t);
        // Outside the timed latency: how many acknowledged commits a power loss right now would lose.
        if (lag) {
          const at = sequences(repository);
          lag[i] = Number(at.sequence - at.durable);
          interval[engine].acknowledged_ns[i] = Number(done - started);
        }
        observeDurable();
        bookkeepingNs += since(done);
      }
      windows[engine].push(since(windowStart) - bookkeepingNs);
      cpuWindows[engine].thread_us.push(threadCpu() - threadStart);
      cpuWindows[engine].process_us.push(processCpu() - processStart);
      if (isKasumi(engine) && !isInterval(engine)) {
        // A per-commit writer has nothing unsynchronized when a commit has returned.
        const at = sequences(repository);
        if (at.durable !== null) { assert.equal(at.durable, at.sequence, 'per-commit Kasumi writer left a commit unsynchronized'); durable[engine].durable_checks++; }
      }
    }
    if (w % 256 === 255) loadSamples.push(load());
  }
  const ingestWallNs = since(started);
  loadSamples.push(load());
  const before = {};
  for (const engine of spec.engines) {
    if (isKasumi(engine)) {
      const repository = opened[engine].repository;
      const at = sequences(repository);
      durable[engine].commits = Number(at.sequence - durable[engine].sequence_before);
      assert.equal(durable[engine].commits, docs.length, 'expected one Kasumi WAL commit per block');
      durable[engine].sequence_before = String(durable[engine].sequence_before);
      durable[engine].sequence_after = String(at.sequence);
      durable[engine].mode = isInterval(engine) ? `interval, ${spec.kasumiSyncIntervalMs} ms` : 'WAL synced per commit';
      if (interval[engine]) {
        // What a clean shutdown or flushWrites() adds: one synchronization of whatever is still pending.
        const pending = Number(at.sequence - at.durable);
        const t = now();
        await repository.flushWrites();
        const finalSyncNs = since(t);
        assert.equal(sequences(repository).durable, at.sequence, 'flushWrites() left an interval commit unsynchronized');
        observeDurable();
        const state = interval[engine];
        assert.equal(state.next, docs.length, 'an interval commit was never observed durable');
        const lag = Array.from(state.unsynced_after_commit);
        // The commits flushWrites() made durable waited for it, not for the interval: they are left out below.
        const delays = [];
        for (let i = 0; i < docs.length - pending; i++) delays.push(Math.round((state.durable_observed_ns[i] - state.acknowledged_ns[i]) / 1000));
        Object.assign(durable[engine], {sync_interval_ms: spec.kasumiSyncIntervalMs, unsynced_commits_at_end: pending,
          final_sync_ns: finalSyncNs, unsynced_after_commit: lag, unsynced_after_commit_max: maxOf(lag),
          acknowledged_to_durable_observed_us: delays});
      }
    }
    if (wal[engine]) {
      assert.equal(wal[engine].counters.acknowledged, docs.length, 'expected one synchronized RocksDB WAL write per block');
      durable[engine] = wal[engine].counters;
    }
    before[engine] = footprint(spec.dirs[engine]);
  }
  const close = {};
  for (const engine of spec.engines) {
    wal[engine]?.close();
    const t = now();
    await opened[engine].repository.close();
    close[engine] = since(t);
  }
  const engines = {};
  for (const engine of spec.engines) {
    const lat = Array.from(latencies[engine]);
    engines[engine] = {
      open_ns: opened[engine].open_ns, prepare_ns: opened[engine].prepare_ns,
      ingest_ns: lat.reduce((a, b) => a + b, 0), close_ns: close[engine],
      per_block_us: lat.map(ns => Math.round(ns / 1000)), window_ns: windows[engine],
      window_thread_cpu_us: cpuWindows[engine].thread_us, window_process_cpu_us: cpuWindows[engine].process_us,
      durability: durable[engine] ?? {mode: 'as deployed: RocksDB WriteOptions.sync=false, no WAL sync'},
      ...(wal[engine] ? {wal_sync_per_block_us: wal[engine].sync_us} : {}),
      footprint_before_close: before[engine], footprint_after_close: footprint(spec.dirs[engine]),
    };
  }
  return {blocks: docs.length, window_blocks: WINDOW, ingest_wall_ns: ingestWallNs, load_samples: loadSamples, engines};
}

async function childRead(spec) {
  const L = await loadRelease(spec.release);
  const docs = loadDocs(L, spec.fixture, spec.scale, spec.limit);
  // A shortened smoke-test fixture may leave a query without rows; the full fixture may not.
  const {timed, dropped, newest, nowHour} = buildQueries(L, spec.release, docs, spec.scale, spec.iterations, !spec.limit);
  const repos = {}, schemas = {}, opening = {};
  const baseConfig = L.readConfig();
  for (const engine of spec.engines) {
    const {repository, open_ns, prepare_ns} = await openRepository(L, engine, spec.dirs[engine], spec.addon, {spec});
    repos[engine] = repository;
    opening[engine] = {open_ns, prepare_ns};
    // A fresh schema per engine with the 2-second GraphQL connection cache bypassed (TTL 0), so
    // every timed call reaches the repository.
    if (isKasumi(engine) && L.K) {
      schemas[engine] = L.K.createSchema({...L.K.readConfig(), graphqlCacheTtlMs: 0});
      Object.defineProperty(schemas[engine], '__graphql', {value: L.K.graphql});
    } else schemas[engine] = L.createSchema({...baseConfig, graphqlCacheTtlMs: 0});
  }
  // spec.engines is already the round's pair order; alternate per iteration from it.
  const orderFor = i => i % 2 === 0 ? spec.engines : [...spec.engines].reverse();
  const cpu = () => { const u = process.threadCpuUsage(); return u.user + u.system; };
  // Dropped queries must actually be empty on this slice.
  const droppedResults = [];
  for (const query of dropped) {
    for (const engine of spec.engines) {
      const pages = await runQuery(L, schemas[engine], repos[engine], {...query, paginates: true});
      const rows = pages.reduce((n, p) => n + p.data.edges.length, 0);
      assert.equal(rows, 0, `${query.name} unexpectedly returned rows on ${engine}`);
    }
    droppedResults.push({name: query.name, variables: query.variables, rows: 0, reason: query.reason});
  }
  const queries = [];
  for (const [index, query] of timed.entries()) {
    const result = {name: query.name, origin: query.origin, variables: query.variables, iterations: query.iterations, engines: {}};
    for (const engine of orderFor(index)) {
      const t = now();
      const pages = await runQuery(L, schemas[engine], repos[engine], query);
      const coldNs = since(t);
      const rows = query.check(pages);
      result.engines[engine] = {cold_ns: coldNs, rows, pages: pages.length, response_sha256: sha(JSON.stringify(pages)), wall_ns: [], cpu_us: []};
    }
    const digests = new Set(Object.values(result.engines).map(e => e.response_sha256));
    assert.equal(digests.size, 1, `${query.name}: engines returned different responses`);
    for (let i = 0; i < spec.warmup; i++) {
      for (const engine of orderFor(i)) await runQuery(L, schemas[engine], repos[engine], query);
    }
    for (let i = 0; i < query.iterations; i++) {
      for (const engine of orderFor(i)) {
        const c = cpu(), t = now();
        await runQuery(L, schemas[engine], repos[engine], query);
        result.engines[engine].wall_ns.push(since(t));
        result.engines[engine].cpu_us.push(cpu() - c);
      }
    }
    queries.push(result);
  }
  const scans = {raw: {engines: {}}, list: {engines: {}}};
  // The as-deployed pass repeats only the GraphQL reads: neither scan reads through the document cache.
  assert(!spec.skipScans || !(spec.verifyOnly ?? []).length, 'verifying a database needs the scan digests');
  for (const engine of spec.skipScans ? [] : spec.engines) {
    scans.raw.engines[engine] = {...rawDigest(repos[engine]), wall_ns: [], cpu_us: []};
    scans.list.engines[engine] = {...await listDigest(repos[engine]), wall_ns: [], cpu_us: []};
  }
  for (const kind of spec.skipScans ? [] : ['raw', 'list']) {
    const digests = new Set(Object.values(scans[kind].engines).map(e => `${e.rows}:${e.sha256}`));
    assert.equal(digests.size, 1, `${kind} scan differs between engines`);
  }
  if (!spec.skipScans) assert.equal(scans.list.engines[spec.engines[0]].rows, docs.length);
  for (let i = 0; !spec.skipScans && i < spec.scanWarmup + spec.scanIterations; i++) {
    for (const engine of orderFor(i)) {
      let c = cpu(), t = now();
      const raw = rawScan(repos[engine]);
      const rawNs = since(t), rawCpu = cpu() - c;
      assert.equal(raw.rows, scans.raw.engines[engine].rows);
      c = cpu(); t = now();
      const listed = await repos[engine].list('networkSnapshots');
      const listNs = since(t), listCpu = cpu() - c;
      assert.equal(listed.length, docs.length);
      if (i < spec.scanWarmup) continue;
      scans.raw.engines[engine].wall_ns.push(rawNs);
      scans.raw.engines[engine].cpu_us.push(rawCpu);
      scans.list.engines[engine].wall_ns.push(listNs);
      scans.list.engines[engine].cpu_us.push(listCpu);
    }
  }
  const close = {};
  for (const engine of spec.engines) {
    const t = now();
    await repos[engine].close();
    close[engine] = since(t);
  }
  // Content check of the databases the other write phase produced (not timed): the as-deployed RocksDB
  // database, and the Kasumi databases written as deployed and with interval durability.
  const verified = {};
  for (const engine of spec.verifyOnly ?? []) {
    const {repository} = await openRepository(L, isInterval(engine) ? 'kasumi-deployed' : engine, spec.dirs[engine], spec.addon, {spec});
    try {
      verified[engine] = {raw: rawDigest(repository), list: await listDigest(repository)};
      assert.deepEqual(verified[engine].raw, {rows: scans.raw.engines[spec.engines[0]].rows, sha256: scans.raw.engines[spec.engines[0]].sha256});
      assert.deepEqual(verified[engine].list, {rows: scans.list.engines[spec.engines[0]].rows, sha256: scans.list.engines[spec.engines[0]].sha256});
    } finally { await repository.close(); }
  }
  return {now_timestamp: newest, now_hour: nowHour, document_cache: spec.documentCache ?? null, opening, queries, dropped: droppedResults,
    scans: spec.skipScans ? null : scans, close_ns: close, verified};
}

// Point reads by primary key. Every engine is open in this process; the keys are read in chunks of
// POINT_CHUNK, one engine after another, in an order that rotates with the chunk. Pass 0 is "cold": the
// first read of each key after open (empty engine caches; the operating system's page cache is whatever
// the preceding phases left, which nothing here can drop without privileges). Later passes are "warm".
async function childPoint(spec) {
  const L = await loadRelease(spec.release);
  const docs = loadDocs(L, spec.fixture, spec.scale, spec.limit);
  const cpu = () => { const u = process.threadCpuUsage(); return u.user + u.system; };
  // Every engine reads its own directory, and none starts with pages still in write-back (the copies are fresh).
  const syncFile = loadSync(spec.syncAddon);
  for (const engine of spec.engines) syncDirectoryTree(spec.dirs[engine], syncFile);
  assert.equal(new Set(spec.engines.map(engine => spec.dirs[engine])).size, spec.engines.length, 'point engines share a directory');
  const repos = {}, opening = {};
  for (const engine of spec.engines) {
    const {repository, open_ns, prepare_ns} = await openRepository(L, engine, spec.dirs[engine], spec.addon, {spec});
    repos[engine] = repository;
    opening[engine] = {open_ns, prepare_ns};
  }
  // A fixed pseudo-random order per pass (mulberry32), the same for every engine and run.
  const shuffled = seed => {
    const order = Uint32Array.from(docs.keys());
    let a = seed >>> 0;
    const random = () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
    return order;
  };
  const kinds = {
    // The indexer's own point read: repository.get() decodes the stored document (document cache off).
    repository: async (repository, order, from, to, out) => {
      for (let i = from; i < to; i++) {
        const doc = docs[order[i]];
        const t = now();
        const found = await repository.get('networkSnapshots', doc.id);
        out[i] = Number(now() - t);
        if (found?.id !== doc.id || found.blockHeight !== doc.blockHeight) throw new Error(`point read of ${doc.id} returned ${found?.id}`);
      }
    },
    // The storage read under it: one getSync of the primary key, MessagePack-decoded by the binding or adapter.
    storage: async (repository, order, from, to, out) => {
      repository.inspectCurrentSnapshot(db => {
        for (let i = from; i < to; i++) {
          const key = ['d', 'networkSnapshots', docs[order[i]].id];
          const t = now();
          const value = db.getSync(key);
          out[i] = Number(now() - t);
          if (value === undefined) throw new Error(`storage point read of ${key[2]} found nothing`);
        }
      });
    },
  };
  // One process holds every engine, so this is their sum: the cache budgets are nominal, not measured per engine.
  const rssAfterOpen = process.memoryUsage().rss;
  const results = {};
  for (const [kind, read] of Object.entries(kinds)) {
    const perEngine = Object.fromEntries(spec.engines.map(engine => [engine, {passes: []}]));
    // The storage kind runs second, so its pass 0 is no longer a first touch: only its warm passes are reported.
    for (let pass = 0; pass < spec.pointPasses; pass++) {
      const order = shuffled(0x9E3779B9 ^ (pass * 7919 + (kind === 'storage' ? 104729 : 0)));
      const lat = Object.fromEntries(spec.engines.map(engine => [engine, new Float64Array(docs.length)]));
      const cpuUs = Object.fromEntries(spec.engines.map(engine => [engine, 0]));
      for (let from = 0, chunk = 0; from < docs.length; from += POINT_CHUNK, chunk++) {
        const to = Math.min(from + POINT_CHUNK, docs.length);
        const shift = (chunk + spec.rotation) % spec.engines.length;
        for (const engine of [...spec.engines.slice(shift), ...spec.engines.slice(0, shift)]) {
          const c = cpu();
          await read(repos[engine], order, from, to, lat[engine]);
          cpuUs[engine] += cpu() - c;
        }
      }
      for (const engine of spec.engines) {
        perEngine[engine].passes.push({pass, cold: kind === 'repository' && pass === 0, reads: docs.length,
          latency_ns: Array.from(lat[engine], Math.round), thread_cpu_us: cpuUs[engine]});
      }
    }
    results[kind] = perEngine;
  }
  // Every engine must hold the same documents.
  const digests = {};
  for (const engine of spec.engines) {
    const hash = createHash('sha256');
    for (const doc of docs) hash.update(canonical(await repos[engine].get('networkSnapshots', doc.id))).update('\n');
    digests[engine] = hash.digest('hex');
  }
  assert.equal(new Set(Object.values(digests)).size, 1, 'point reads differ between engines');
  // Before any close: a closed handle's native caches may already be back with the operating system.
  const rssAfterReads = process.memoryUsage().rss;
  const close = {};
  for (const engine of spec.engines) { const t = now(); await repos[engine].close(); close[engine] = since(t); }
  return {reads_per_pass: docs.length, passes: spec.pointPasses, chunk: POINT_CHUNK, opening, kinds: results,
    process_rss_bytes: {after_open: rssAfterOpen, after_reads: rssAfterReads},
    documents_sha256: digests[spec.engines[0]], close_ns: close};
}

// Explicit maintenance: Kasumi checkpoint() against RocksDB flushSync() + compactSync(). Sample 0 runs on
// the databases the write phases produced (and leaves them maintained for the phases that follow); each
// further sample runs on a copy of the same closed directory made before sample 0. "kasumi-ordered" is the
// same Kasumi database opened with interval durability, where checkpoint() orders its files on the device
// without waiting for its cache, followed by the sync() that makes it durable; both parts are timed.
async function childMaintain(spec) {
  const L = await loadRelease(spec.release);
  const {LiveDatabase} = createRequire(import.meta.url)(spec.addon);
  L.RocksDatabase.config({
    blockCacheSize: REPOSITORY_SETTINGS.rocksdbBlockCacheMb * 1024 * 1024,
    writeBufferManagerSize: REPOSITORY_SETTINGS.rocksdbWriteBufferManagerMb * 1024 * 1024,
    writeBufferManagerAllowStall: false, writeBufferManagerCostToCache: false,
  });
  const samples = Math.max(1, spec.maintenanceSamples ?? 1);
  const source = engine => spec.dirs[engine === 'kasumi-ordered' ? 'kasumi' : engine];
  const copies = {};
  for (const engine of spec.engines) {
    copies[engine] = [];
    for (let sample = engine === 'kasumi-ordered' ? 0 : 1; sample < samples; sample++) {
      const copy = `${spec.dirs[engine === 'kasumi-ordered' ? 'kasumi' : engine]}.maintain-${engine}-${sample}`;
      fs.cpSync(source(engine), copy, {recursive: true, errorOnExist: true});
      copies[engine][sample] = copy;
    }
  }
  // Every sample starts from files already on stable storage: fresh copies would otherwise still have dirty pages
  // in write-back while the originals had none.
  const syncFile = loadSync(spec.syncAddon);
  const syncTree = dir => syncDirectoryTree(dir, syncFile);
  const syncStarted = now();
  for (const engine of spec.engines) {
    if (engine !== 'kasumi-ordered') syncTree(spec.dirs[engine]);
    for (const copy of copies[engine]) if (copy) syncTree(copy);
  }
  const syncBeforeNs = since(syncStarted);
  const engines = Object.fromEntries(spec.engines.map(engine => [engine, {
    operation: engine === 'kasumi' ? 'LiveDatabase.checkpoint()'
      // On macOS an interval-durability checkpoint orders its files without F_FULLFSYNC; on Linux it syncs as usual.
      : engine === 'kasumi-ordered' ? 'LiveDatabase.open(dir, {durability: "interval"}).checkpoint(), then sync()'
      : 'flushSync() + compactSync()',
    samples: []}]));
  try {
    for (let sample = 0; sample < samples; sample++) {
      const shift = (sample + spec.rotation) % spec.engines.length;
      for (const engine of [...spec.engines.slice(shift), ...spec.engines.slice(0, shift)]) {
        const dir = copies[engine][sample] ?? spec.dirs[engine];
        const before = footprint(dir);
        const begin = now();
        const db = engine === 'kasumi' ? LiveDatabase.open(dir)
          // Strict recovery by name: a build without a separate recovery option would discard an invalid tail here.
          : engine === 'kasumi-ordered' ? LiveDatabase.open(dir, {durability: 'interval', syncIntervalMs: 600_000, recovery: 'strict'})
          : L.RocksDatabase.open(dir, {enableStats: false, parallelismThreads: REPOSITORY_SETTINGS.rocksdbParallelism, verificationTable: true});
        const openNs = since(begin);
        let t = now(), maintenanceNs, syncNs = null, closeNs;
        try {
          if (isKasumi(engine)) db.checkpoint();
          else { db.flushSync(); db.compactSync(); }
          maintenanceNs = since(t);
          if (engine === 'kasumi-ordered') { t = now(); db.sync(); syncNs = since(t); }
        } finally {
          t = now();
          db.close();
          closeNs = since(t);
        }
        let sstCompression;
        if (!isKasumi(engine)) {
          const optionsFile = fs.readdirSync(dir).filter(name => /^OPTIONS-\d+$/.test(name)).sort().at(-1);
          sstCompression = optionsFile && fs.readFileSync(path.join(dir, optionsFile), 'utf8').split('\n')
            .map(line => line.trim()).filter(line => /^(bottommost_)?compression=/.test(line));
        }
        if (sstCompression) engines[engine].rocksdb_options_compression = sstCompression;
        engines[engine].samples.push({sample, on_copy: dir !== spec.dirs[engine], open_ns: openNs, maintenance_ns: maintenanceNs,
          ...(syncNs === null ? {} : {sync_ns: syncNs}), close_ns: closeNs, total_ns: since(begin),
          footprint_before: before, footprint_after: footprint(dir), load: load()});
      }
    }
  } finally {
    for (const list of Object.values(copies)) for (const copy of list) if (copy) fs.rmSync(copy, {recursive: true, force: true});
  }
  // The first sample of each engine, in the earlier result layout.
  for (const engine of Object.values(engines)) {
    const {open_ns, maintenance_ns, close_ns, total_ns, footprint_before, footprint_after} = engine.samples[0];
    Object.assign(engine, {open_ns, maintenance_ns, close_ns, total_ns, footprint_before, footprint_after});
  }
  return {sync_before_samples_ns: syncBeforeNs, engines};
}

// ---------------------------------------------------------------- orchestration

function runChild(work, phase, spec, env) {
  const specFile = path.join(work, `spec-${process.pid}-${Date.now()}.json`);
  const outFile = specFile.replace(/spec-/, 'out-');
  fs.writeFileSync(specFile, JSON.stringify({...spec, out: outFile}));
  const loadBefore = load();
  const t = now();
  const child = spawnSync(process.execPath, [SELF, '--child', phase, '--spec', specFile], {env, stdio: ['ignore', 'inherit', 'inherit']});
  const wallNs = since(t);
  const loadAfter = load();
  fs.rmSync(specFile, {force: true});
  if (child.status !== 0) throw new Error(`${phase} child failed with status ${child.status} signal ${child.signal}`);
  const result = JSON.parse(fs.readFileSync(outFile, 'utf8'));
  fs.rmSync(outFile, {force: true});
  return {phase, engines: spec.engines, label: spec.label, child_wall_ns: wallNs, load_before: loadBefore, load_after: loadAfter, result};
}

function packageVersion(dep, name) {
  let dir = path.dirname(dep.resolve(name));
  while (dir !== path.dirname(dir)) {
    const file = path.join(dir, 'package.json');
    if (fs.existsSync(file)) {
      const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (pkg.name === name) return {version: pkg.version, rocksdb: pkg.rocksdb?.version, dir};
    }
    dir = path.dirname(dir);
  }
  throw new Error(`package ${name} not found`);
}

function codecVersions(dep) {
  return Object.fromEntries(['graphql', 'msgpackr', 'ordered-binary'].map(name => [name, packageVersion(dep, name).version]));
}

function provenance(opts, release, addon, syncAddon) {
  const dep = createRequire(path.join(release, 'package.json'));
  const rocks = packageVersion(dep, '@harperfast/rocksdb-js');
  const native = `@harperfast/rocksdb-js-${process.platform}-${process.arch}${process.platform === 'linux' ? '-glibc' : ''}`;
  let nativeFile = null;
  try { nativeFile = createRequire(path.join(rocks.dir, 'package.json')).resolve(native); } catch {}
  const modules = Object.fromEntries(['src/repository/rocksdb.js', 'src/repository/kasumi-storage.js', 'src/repository/rocksdb-document.js',
    'src/graphql/resolvers.js', 'src/config.js', 'tests/pinned-network-volume-fixture.js']
    .map(name => [name, sha(fs.readFileSync(path.join(release, 'dist', name)))]));
  let sourceMatchesCommit = null;
  if (opts['indexer-git'] && opts['indexer-commit']) {
    sourceMatchesCommit = {};
    // Checked below, as for the Kasumi release: a report must never carry a commit its baseline does not match.
    for (const name of ['src/repository/rocksdb.ts', 'src/repository/kasumi-storage.ts', 'src/repository/rocksdb-document.ts',
      'src/graphql/resolvers.ts', 'src/config.ts', 'tests/pinned-network-volume-fixture.ts']) {
      const committed = execFileSync('git', ['-C', opts['indexer-git'], 'show', `${opts['indexer-commit']}:${name}`]);
      sourceMatchesCommit[name] = sha(committed) === sha(fs.readFileSync(path.join(release, name)));
    }
    assert(Object.values(sourceMatchesCommit).every(Boolean), `the RocksDB release does not match ${opts['indexer-commit']}`);
  }
  // The Kasumi-only release: its key sources must equal the named commit, as for the RocksDB baseline.
  let kasumiSourceMatchesCommit = null;
  if (opts['kasumi-release'] && opts['kasumi-release-commit'] && opts['indexer-git']) {
    kasumiSourceMatchesCommit = {};
    for (const name of ['src/repository/kasumi.ts', 'src/repository/kasumi-storage.ts', 'src/repository/kasumi-document.ts',
      'src/repository/factory.ts', 'src/graphql/resolvers.ts', 'src/config.ts']) {
      const committed = execFileSync('git', ['-C', opts['indexer-git'], 'show', `${opts['kasumi-release-commit']}:${name}`]);
      kasumiSourceMatchesCommit[name] = sha(committed) === sha(fs.readFileSync(path.join(opts['kasumi-release'], name)));
    }
    assert(Object.values(kasumiSourceMatchesCommit).every(Boolean), `the Kasumi release does not match ${opts['kasumi-release-commit']}`);
  }
  return {
    indexer_commit: opts['indexer-commit'] ?? null, indexer_release_dir_basename: path.basename(release),
    indexer_source_matches_commit: sourceMatchesCommit, indexer_dist_sha256: modules,
    kasumi_commit: opts['kasumi-commit'] ?? null, kasumi_addon_sha256: sha(fs.readFileSync(addon)),
    kasumi_release: opts['kasumi-release'] ? {dir_basename: path.basename(opts['kasumi-release']),
      commit: opts['kasumi-release-commit'] ?? null, source_matches_commit: kasumiSourceMatchesCommit,
      dist_sha256: Object.fromEntries(['src/repository/kasumi.js', 'src/repository/kasumi-storage.js', 'src/repository/kasumi-document.js',
        'src/graphql/resolvers.js'].map(name => [name, sha(fs.readFileSync(path.join(opts['kasumi-release'], 'dist', name)))])),
      // Kasumi's repository, codecs and GraphQL execution all come from this release.
      package_versions: codecVersions(createRequire(path.join(opts['kasumi-release'], 'package.json')))} : null,
    rocksdb_js_version: rocks.version, rocksdb_bundled_version: rocks.rocksdb, rocksdb_js_native_package: native,
    rocksdb_js_native_sha256: nativeFile ? sha(fs.readFileSync(nativeFile)) : null,
    graphql_version: packageVersion(dep, 'graphql').version, msgpackr_version: packageVersion(dep, 'msgpackr').version,
    package_versions: codecVersions(dep),
    fixture_sha256_uncompressed: FIXTURE_SHA256, sync_addon_sha256: sha(fs.readFileSync(syncAddon)),
    sync_c_sha256: sha(fs.readFileSync(new URL('./sync.c', import.meta.url))), script_sha256: sha(fs.readFileSync(SELF)),
  };
}

function buildSyncAddon(work, given) {
  if (given) return fs.realpathSync(given);
  const out = path.join(work, 'sync.node');
  const headers = process.env.NODE_INCLUDE || path.resolve(path.dirname(process.execPath), '../include/node');
  execFileSync(process.env.CC || 'cc', ['-O2', '-shared', '-fPIC', ...(process.platform === 'darwin' ? ['-undefined', 'dynamic_lookup'] : []),
    '-I', headers, fileURLToPath(new URL('./sync.c', import.meta.url)), '-o', out]);
  return out;
}

function summarize(result) {
  const writes = {}, reads = {}, scans = {}, maintenance = {}, opening = {}, pairs = {}, points = {}, phaseLoad = [], soloRounds = {};
  const push = (map, key, value) => { (map[key] ??= []).push(value); };
  for (const round of result.rounds) {
    for (const phase of round.phases) {
      phaseLoad.push({round: round.round, phase: phase.phase, label: phase.label ?? null, engines: phase.engines,
        wall_s: round3(phase.child_wall_ns / 1e9), load_before: phase.load_before.loadavg, load_after: phase.load_after.loadavg});
      if (phase.phase === 'write') {
        if (phase.label === 'solo') {
          for (const [engine, e] of Object.entries(phase.result.engines)) (soloRounds[round.round] ??= {})[engine] = e.ingest_ns;
        }
        for (const [engine, e] of Object.entries(phase.result.engines)) {
          const w = writes[engine] ??= {phase: phase.label, per_block_us: [], ingest_ns: [], close_ns: [], before_close: [], after_close: []};
          append(w.per_block_us, e.per_block_us);
          w.ingest_ns.push(e.ingest_ns);
          if (e.window_thread_cpu_us) {
            w.thread_cpu_us = (w.thread_cpu_us ?? 0) + e.window_thread_cpu_us.reduce((a, b) => a + b, 0);
            w.process_cpu_us = (w.process_cpu_us ?? 0) + e.window_process_cpu_us.reduce((a, b) => a + b, 0);
            w.cpu_blocks = (w.cpu_blocks ?? 0) + e.per_block_us.length;
          }
          w.close_ns.push(e.close_ns);
          w.before_close.push(e.footprint_before_close);
          w.after_close.push(e.footprint_after_close);
          if (e.durability?.rotations !== undefined) push(w, 'wal_rotations', e.durability.rotations);
          if (e.wal_sync_per_block_us) append(w.wal_sync_us ??= [], e.wal_sync_per_block_us);
          if (e.durability?.unsynced_after_commit) {
            append(w.unsynced_after_commit ??= [], e.durability.unsynced_after_commit);
            append(w.acknowledged_to_durable_us ??= [], e.durability.acknowledged_to_durable_observed_us ?? []);
            push(w, 'final_sync_ns', e.durability.final_sync_ns);
            push(w, 'unsynced_commits_at_end', e.durability.unsynced_commits_at_end);
            w.sync_interval_ms = e.durability.sync_interval_ms;
          }
        }
        // Every pair of engines that alternated in this process: time of the first over time of the second, per window.
        const names = Object.keys(phase.result.engines);
        for (const slow of names) for (const fast of names) {
          if (slow === fast) continue;
          const ratios = pairs[`${slow} / ${fast}`] ??= [];
          phase.result.engines[fast].window_ns.forEach((ns, i) => ratios.push(phase.result.engines[slow].window_ns[i] / ns));
        }
      } else if (phase.phase === 'read') {
        const label = phase.label;
        for (const q of phase.result.queries) {
          for (const [engine, e] of Object.entries(q.engines)) {
            const r = (reads[label] ??= {})[q.name] ??= {};
            const x = r[engine] ??= {wall_ns: [], cpu_us: [], cold_ns: [], rows: e.rows, pages: e.pages, response_sha256: e.response_sha256};
            append(x.wall_ns, e.wall_ns); append(x.cpu_us, e.cpu_us); x.cold_ns.push(e.cold_ns);
            assert.equal(x.response_sha256, e.response_sha256, 'response changed between rounds');
          }
        }
        for (const kind of phase.result.scans ? ['raw', 'list'] : []) {
          for (const [engine, e] of Object.entries(phase.result.scans[kind].engines)) {
            const x = ((scans[label] ??= {})[kind] ??= {})[engine] ??= {wall_ns: [], cpu_us: [], rows: e.rows, sha256: e.sha256};
            append(x.wall_ns, e.wall_ns); append(x.cpu_us, e.cpu_us);
          }
        }
        for (const [engine, o] of Object.entries(phase.result.opening)) {
          const x = (opening[label] ??= {})[engine] ??= {open_ns: [], prepare_ns: []};
          x.open_ns.push(o.open_ns); x.prepare_ns.push(o.prepare_ns);
        }
      } else if (phase.phase === 'point') {
        for (const [kind, byEngine] of Object.entries(phase.result.kinds)) {
          for (const [engine, e] of Object.entries(byEngine)) {
            const x = ((points[phase.label] ??= {})[kind] ??= {})[engine] ??= {cold_ns: [], warm_ns: [], cold_cpu_us: 0, cold_reads: 0, warm_cpu_us: 0, warm_reads: 0};
            for (const pass of e.passes) {
              // The storage kind has no first touch of its own (it runs after the repository kind): its pass 0 is dropped.
              if (pass.pass === 0 && !pass.cold) continue;
              const which = pass.cold ? 'cold' : 'warm';
              append(x[`${which}_ns`], pass.latency_ns);
              x[`${which}_cpu_us`] += pass.thread_cpu_us;
              x[`${which}_reads`] += pass.reads;
            }
          }
        }
      } else if (phase.phase === 'maintain') {
        for (const [engine, e] of Object.entries(phase.result.engines)) {
          const m = maintenance[engine] ??= {operation: e.operation, open_ns: [], maintenance_ns: [], sync_ns: [], close_ns: [], total_ns: [], after: []};
          for (const sample of e.samples ?? [e]) {
            m.open_ns.push(sample.open_ns); m.maintenance_ns.push(sample.maintenance_ns); m.close_ns.push(sample.close_ns);
            m.total_ns.push(sample.total_ns); m.after.push(sample.footprint_after);
            if (sample.sync_ns !== undefined) m.sync_ns.push(sample.sync_ns);
          }
        }
      }
    }
  }
  const range = (values, scale) => compact(stats(values, scale));
  const bytes = list => ({allocated: range(list.map(f => f.allocated_bytes), 1), logical: range(list.map(f => f.logical_bytes), 1),
    rocksdb_info_logs_allocated: range(list.map(f => f.rocksdb_info_log_allocated_bytes), 1)});
  const out = {engines: ENGINE_NAMES, phases: phaseLoad, write: {}, write_pairs: {}, write_solo: {}, read: {}, scan: {}, point: {}, open_prepare: {}, disk: {}, maintenance: {}};
  for (const [engine, w] of Object.entries(writes)) {
    out.write[engine] = {phase: w.phase, per_block_ms: range(w.per_block_us, 1000), ingest_total_s_per_round: range(w.ingest_ns, 1e9),
      blocks_per_s_median_round: round3(result.inputs.blocks / (stats(w.ingest_ns).median / 1e9)),
      ...(w.cpu_blocks ? {thread_cpu_ms_per_block: round3(w.thread_cpu_us / w.cpu_blocks / 1000),
        process_cpu_ms_per_block: round3(w.process_cpu_us / w.cpu_blocks / 1000)} : {}),
      close_ms_per_round: range(w.close_ns, 1e6), ...(w.wal_rotations ? {wal_rotations_per_round: w.wal_rotations} : {}),
      ...(w.wal_sync_us ? {harness_wal_sync_per_block_ms: range(w.wal_sync_us, 1000)} : {}),
      ...(w.unsynced_after_commit ? {interval: {sync_interval_ms: w.sync_interval_ms,
        // Acknowledged commits a power loss would have lost, sampled after every commit.
        unsynced_commits_after_commit: range(w.unsynced_after_commit, 1), final_sync_ms_per_round: range(w.final_sync_ns, 1e6),
        // An upper bound: looked for after every commit of every engine in the process.
        ...(w.acknowledged_to_durable_us?.length ? {acknowledged_to_durable_observed_ms: range(w.acknowledged_to_durable_us, 1000)} : {}),
        unsynced_commits_at_end_per_round: w.unsynced_commits_at_end}} : {})};
    out.disk[engine] = {before_close: bytes(w.before_close), after_close: bytes(w.after_close)};
  }
  for (const [pair, ratios] of Object.entries(pairs)) {
    out.write_pairs[pair] = {...range(ratios, 1), windows: ratios.length, first_slower_in: ratios.filter(r => r > 1).length};
  }
  if (pairs['rocks / kasumi']) out.write.paired_window_ratio_rocks_over_kasumi = range(pairs['rocks / kasumi'], 1);
  // Solo processes are not window-paired: compare their per-round totals, which ran back to back in one round.
  out.write_solo = {};
  for (const [a, b] of [['kasumi-solo', 'kasumi-interval'], ['kasumi-solo', 'rocks-nosync-solo'], ['rocks-nosync-solo', 'kasumi-interval']]) {
    const ratios = Object.values(soloRounds).filter(r => r[a] && r[b]).map(r => r[a] / r[b]);
    if (ratios.length) out.write_solo[`${a} / ${b}`] = {per_round_total_ratio: ratios.map(round3), ...range(ratios, 1)};
  }
  for (const [label, byQuery] of Object.entries(reads)) {
    out.read[label] = {};
    for (const [name, byEngine] of Object.entries(byQuery)) {
      out.read[label][name] = Object.fromEntries(Object.entries(byEngine).map(([engine, x]) => [engine, {
        rows: x.rows, pages: x.pages, wall_ms: range(x.wall_ns, 1e6), thread_cpu_ms: range(x.cpu_us, 1e3), cold_ms_per_round: range(x.cold_ns, 1e6)}]));
    }
  }
  for (const [label, byKind] of Object.entries(scans)) {
    out.scan[label] = {};
    for (const [kind, byEngine] of Object.entries(byKind)) {
      out.scan[label][kind] = Object.fromEntries(Object.entries(byEngine).map(([engine, x]) => [engine, {
        rows: x.rows, sha256: x.sha256, wall_ms: range(x.wall_ns, 1e6), thread_cpu_ms: range(x.cpu_us, 1e3)}]));
    }
  }
  for (const [label, byKind] of Object.entries(points)) {
    out.point[label] = {};
    for (const [kind, byEngine] of Object.entries(byKind)) {
      out.point[label][kind] = Object.fromEntries(Object.entries(byEngine).map(([engine, x]) => [engine, {
        ...(x.cold_ns.length ? {cold_us: range(x.cold_ns, 1e3), cold_thread_cpu_us_per_read: round3(x.cold_cpu_us / x.cold_reads)} : {}),
        ...(x.warm_ns.length ? {warm_us: range(x.warm_ns, 1e3), warm_thread_cpu_us_per_read: round3(x.warm_cpu_us / x.warm_reads)} : {})}]));
    }
  }
  for (const [label, byEngine] of Object.entries(opening)) {
    out.open_prepare[label] = Object.fromEntries(Object.entries(byEngine).map(([engine, x]) => [engine, {
      open_ms: range(x.open_ns, 1e6), prepare_ms: range(x.prepare_ns, 1e6)}]));
  }
  for (const [engine, m] of Object.entries(maintenance)) {
    out.maintenance[engine] = {operation: m.operation, open_ms: range(m.open_ns, 1e6), maintenance_ms: range(m.maintenance_ns, 1e6),
      ...(m.sync_ns.length ? {sync_ms: range(m.sync_ns, 1e6)} : {}), close_ms: range(m.close_ns, 1e6), total_ms: range(m.total_ns, 1e6)};
    (out.disk[engine] ??= {}).after_maintenance = bytes(m.after);
  }
  return out;
}

async function main(opts) {
  for (const name of ['release', 'addon', 'fixture', 'work', 'out']) if (!opts[name]) throw new Error(`--${name} is required`);
  assert.equal(Number(process.versions.node.split('.')[0]), 24, 'run with Node 24 (the indexer release runtime)');
  const release = fs.realpathSync(opts.release);
  const addon = fs.realpathSync(opts.addon);
  const fixture = fs.realpathSync(opts.fixture);
  if (opts['kasumi-release']) opts['kasumi-release'] = fs.realpathSync(opts['kasumi-release']);
  // Every run works in a new private directory below --work and never removes anything it did not create.
  fs.mkdirSync(opts.work, {recursive: true});
  const work = fs.mkdtempSync(path.join(fs.realpathSync(opts.work), 'kasumi-vs-rocksdb-'));
  assert(!fs.existsSync(opts.out), '--out must name a new file');
  const scale = Number(opts.scale ?? 1), rounds = Number(opts.rounds ?? 3);
  assert(Number.isSafeInteger(scale) && scale >= 1 && scale <= 64);
  assert(Number.isSafeInteger(rounds) && rounds >= 1);
  const iterations = {query: Number(opts['query-iterations'] ?? 40), heavy: Number(opts['heavy-iterations'] ?? 5)};
  // An empty sample would summarize to zeros.
  for (const [name, value] of [['query-iterations', iterations.query], ['heavy-iterations', iterations.heavy],
    ['scan-iterations', Number(opts['scan-iterations'] ?? 15)]]) {
    assert(Number.isSafeInteger(value) && value >= 1, `--${name} must be a positive integer`);
  }
  const afterMaintenance = Number(opts['after-maintenance-iterations'] ?? 0);
  const kasumiSyncIntervalMs = Number(opts['kasumi-sync-interval-ms'] ?? 1000);
  const kasumiReadCacheBytes = Number(opts['kasumi-read-cache-bytes'] ?? REPOSITORY_SETTINGS.rocksdbBlockCacheMb * 1024 * 1024);
  const pointPasses = Number(opts['point-passes'] ?? 5), maintenanceSamples = Number(opts['maintenance-samples'] ?? 1);
  const deployedCacheIterations = Number(opts['deployed-cache-iterations'] ?? Math.ceil(iterations.query / 3));
  assert(Number.isSafeInteger(deployedCacheIterations) && deployedCacheIterations >= 0);
  const limit = opts['limit-blocks'] === undefined ? null : Number(opts['limit-blocks']);
  for (const value of [kasumiSyncIntervalMs, kasumiReadCacheBytes, pointPasses, maintenanceSamples]) assert(Number.isSafeInteger(value) && value >= 1);
  assert(limit === null || (Number.isSafeInteger(limit) && limit >= WINDOW && limit <= BASE_BLOCKS));
  const blocks = (limit ?? BASE_BLOCKS) * scale;
  // The Kasumi-only adapter provides interval durability, the read cache and read-only handles.
  const hasKasumiRelease = Boolean(opts['kasumi-release']);
  // Interval durability is measured only with a build that also reads a separate recovery option, which a probe with
  // an impossible value proves without touching any database.
  const binding = createRequire(import.meta.url)(addon);
  const readsOption = (options, name) => {
    try { binding.LiveDatabase.open('/dev/null/kasumi-option-probe', options).close(); } catch (error) {
      return error?.code === 'InvalidArg' && String(error.message).includes(name);
    }
    return false;
  };
  const addonHasIntervalDurability = typeof binding.LiveDatabase.prototype.sync === 'function' &&
    readsOption({durability: 'unsupported-probe'}, 'durability') && readsOption({recovery: 'unsupported-probe'}, 'recovery');
  const intervalPhases = opts['interval-phases'] === true;
  const syncAddon = buildSyncAddon(work, opts['sync-addon']);
  const tmp = path.join(work, 'tmp');
  fs.mkdirSync(tmp, {recursive: true});
  const env = {PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: os.homedir(), TMPDIR: tmp, LANG: 'C',
    KASUMI_NATIVE_MODULE: addon,
    ...(opts['kasumi-release'] ? {KASUMI_VS_ROCKSDB_KASUMI_RELEASE: fs.realpathSync(opts['kasumi-release'])} : {})};
  const result = {
    benchmark: 'Polkaswap indexer repository: Kasumi versus RocksDB (BLOCK networkSnapshots)',
    created_at: new Date().toISOString(),
    environment: {node: process.version, node_abi: process.versions.modules, platform: process.platform, arch: process.arch,
      os_release: os.release(), os_version: os.version?.(), cpu_model: os.cpus()[0]?.model, cpus: os.cpus().length,
      total_memory_bytes: os.totalmem()},
    inputs: {...provenance(opts, release, addon, syncAddon), scale, blocks,
      synthetic_blocks: blocks - (limit ?? BASE_BLOCKS), rounds, window_blocks: WINDOW, warmup: Number(opts.warmup ?? 3),
      ...(limit === null ? {} : {limit_blocks: limit, smoke_test_only: true}),
      kasumi_note: opts['kasumi-note'] ?? null, kasumi_sync_interval_ms: kasumiSyncIntervalMs,
      kasumi_read_cache_bytes: kasumiReadCacheBytes, point_passes: pointPasses, point_chunk: POINT_CHUNK,
      maintenance_samples: maintenanceSamples, deployed_cache_iterations: deployedCacheIterations, interval_phases: intervalPhases,
      deployed_document_cache: DEPLOYED_DOCUMENT_CACHE, kasumi_release_phases: hasKasumiRelease, addon_interval_durability: addonHasIntervalDurability,
      iterations, scan_iterations: Number(opts['scan-iterations'] ?? 15), after_maintenance_iterations: afterMaintenance,
      repository_settings: REPOSITORY_SETTINGS, kasumi_create: 'LiveDatabase.create(dir) defaults (4 MiB write buffer, LZ4 blocks)',
      graphql_cache: 'createSchema({...config, graphqlCacheTtlMs: 0}) (connection cache bypassed)'},
    load: {start: load()},
    rounds: [],
  };
  console.error(`[bench] scale=${scale} blocks=${blocks} rounds=${rounds} load ${result.load.start.loadavg.join(' ')}`);
  const rotate = (list, by) => [...list.slice(by % list.length), ...list.slice(0, by % list.length)];
  for (let round = 0; round < rounds; round++) {
    const dir = path.join(work, `scale${scale}-round${round}`);
    fs.mkdirSync(dir);
    const dirs = Object.fromEntries(['kasumi', 'rocks', 'rocks-nosync', 'kasumi-deployed', 'kasumi-solo', 'kasumi-interval',
      'rocks-nosync-solo', 'kasumi-cache', 'kasumi-ro', 'kasumi-ro-cache']
      .map(name => [name, path.join(dir, name)]));
    const plan = roundPlan({round, hasKasumiRelease, addonHasIntervalDurability, intervalPhases});
    const pair = plan.pair;
    const common = {release, addon, fixture, scale, round, rotation: round, dirs, syncAddon, limit, kasumiSyncIntervalMs,
      kasumiReadCacheBytes, pointPasses, maintenanceSamples};
    const record = {round, pair_order_first: pair[0], load_start: load(), phases: []};
    const phase = (name, spec) => {
      console.error(`[bench] round ${round} ${name} ${spec.label ?? ''} ${spec.engines.join('+')}; load ${os.loadavg().map(v => v.toFixed(0)).join(' ')}`);
      record.phases.push(runChild(work, name, spec, env));
    };
    // Kasumi variants read copies of the Kasumi database as the preceding phase left it (no handle is open here).
    const pointSpec = label => {
      // Each variant reads its own copy: one sharing another's directory would find its pages already loaded.
      for (const name of ['kasumi-cache', 'kasumi-ro', 'kasumi-ro-cache']) {
        fs.rmSync(dirs[name], {recursive: true, force: true});
        if (hasKasumiRelease) fs.cpSync(dirs.kasumi, dirs[name], {recursive: true, errorOnExist: true});
      }
      return {...common, label, engines: rotate([...pair, ...plan.point], round)};
    };
    try {
      const deployed = plan.deployed;
      const writes = [{...common, engines: pair, label: 'matched durability'}, {...common, engines: deployed, label: 'deployed settings'}];
      for (const spec of round % 2 === 0 ? writes : writes.reverse()) phase('write', spec);
      // One engine per process, never paused by another: no background work lands in another engine's time.
      const solo = plan.solo;
      for (const engine of solo) phase('write', {...common, engines: [engine], label: 'solo'});
      const readSpec = {...common, engines: pair, verifyOnly: [...deployed, ...solo],
        iterations, warmup: Number(opts.warmup ?? 3),
        scanWarmup: 1, scanIterations: Number(opts['scan-iterations'] ?? 15), label: 'after writer close'};
      phase('read', readSpec);
      if (deployedCacheIterations > 0) {
        phase('read', {...readSpec, verifyOnly: [], skipScans: true, documentCache: DEPLOYED_DOCUMENT_CACHE,
          // Its "cold" first runs are not cold: earlier queries in the pass have already filled the document cache.
          label: 'as deployed: document cache 10,000 / 256 MiB, GraphQL 2 s cache bypassed',
          iterations: {query: deployedCacheIterations, heavy: Math.max(1, Math.ceil(iterations.heavy / 2))}, warmup: 1});
      }
      phase('point', pointSpec('after writer close'));
      phase('maintain', {...common, engines: [...pair, ...plan.maintain]});
      if (afterMaintenance > 0) {
        phase('read', {...readSpec, verifyOnly: [], label: 'after maintenance',
          iterations: {query: afterMaintenance, heavy: Math.max(1, Math.ceil(iterations.heavy / 2))},
          warmup: 1, scanIterations: Math.max(1, Math.ceil(readSpec.scanIterations / 3))});
      }
      phase('point', pointSpec('after maintenance'));
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
    record.load_end = load();
    result.rounds.push(record);
    console.error(`[bench] round ${round} done; load ${record.load_end.loadavg.join(' ')}`);
  }
  result.load.end = load();
  result.summary = summarize(result);
  fs.mkdirSync(path.dirname(path.resolve(opts.out)), {recursive: true});
  fs.writeFileSync(opts.out, JSON.stringify(result) + '\n', {flag: 'wx'});
  fs.rmSync(work, {recursive: true, force: true});
  console.error(`[bench] wrote ${opts.out}`);
}

// ---------------------------------------------------------------- markdown summary

function markdown(files) {
  const lines = [];
  const ms = x => x === null || x === undefined ? 'n/a' : x >= 100 ? x.toFixed(0) : x >= 10 ? x.toFixed(1) : x.toFixed(2);
  const kib = n => `${(n / 1024).toFixed(0)} KiB`;
  const pct = (a, b) => `${a >= b ? '+' : ''}${((a / b - 1) * 100).toFixed(0)}%`;
  for (const file of files) {
    const r = JSON.parse(fs.readFileSync(file, 'utf8'));
    const s = r.summary;
    const name = engine => s.engines[engine] ?? engine;
    lines.push(`### ${path.basename(file)}: ${r.inputs.blocks} blocks, ${r.rounds.length} round(s), ${r.environment.platform}/${r.environment.arch}, Node ${r.environment.node}`);
    lines.push(`Kasumi ${r.inputs.kasumi_commit ?? 'unknown commit'}, addon sha256 ${r.inputs.kasumi_addon_sha256}${r.inputs.kasumi_note ? ` (${r.inputs.kasumi_note})` : ''}.`);
    lines.push(`Load averages: start ${r.load.start.loadavg.join(' / ')}, end ${r.load.end.loadavg.join(' / ')}.`, '');
    if (s.phases) {
      lines.push('| Round | Phase | Engines (order) | Wall s | Load before (1/5/15 min) | Load after |', '|---|---|---|---:|---|---|');
      for (const p of s.phases) lines.push(`| ${p.round} | ${p.phase}${p.label ? `: ${p.label}` : ''} | ${p.engines.join(', ')} | ${p.wall_s.toFixed(0)} | ${p.load_before.join(' / ')} | ${p.load_after.join(' / ')} |`);
      lines.push('');
    }
    lines.push('| Write (one `upsertMany` per block) | phase | per-block median ms | p95 ms | p99 ms | blocks/s (median round) | CPU ms/block: JS thread / process | total s (median, min-max over rounds) | close ms (median) |', '|---|---|---:|---:|---:|---:|---:|---:|---:|');
    for (const [engine, w] of Object.entries(s.write)) {
      if (engine === 'paired_window_ratio_rocks_over_kasumi') continue;
      lines.push(`| ${name(engine)} | ${w.phase ?? ''} | ${ms(w.per_block_ms.median)} | ${ms(w.per_block_ms.p95)} | ${ms(w.per_block_ms.p99)} | ${w.blocks_per_s_median_round.toFixed(1)} | ${w.thread_cpu_ms_per_block === undefined ? 'n/a' : `${ms(w.thread_cpu_ms_per_block)} / ${ms(w.process_cpu_ms_per_block)}`} | ${w.ingest_total_s_per_round.median.toFixed(1)} (${w.ingest_total_s_per_round.min.toFixed(1)}-${w.ingest_total_s_per_round.max.toFixed(1)}) | ${ms(w.close_ms_per_round.median)} |`);
    }
    const sync = s.write.rocks?.harness_wal_sync_per_block_ms;
    if (sync) lines.push('', `Of the durable RocksDB per-block time, the harness WAL synchronization took median ${ms(sync.median)} ms, p95 ${ms(sync.p95)} ms (rotations per round: ${s.write.rocks.wal_rotations_per_round?.join(', ') ?? 0}).`);
    for (const [engine, label] of [['kasumi-interval', 'solo process at full speed']]) {
    const interval = s.write[engine]?.interval;
    if (interval) lines.push('', `Kasumi interval durability (${interval.sync_interval_ms} ms), ${label}: acknowledged commits not yet durable, sampled after every commit: median ${interval.unsynced_commits_after_commit.median}, p95 ${interval.unsynced_commits_after_commit.p95}, max ${interval.unsynced_commits_after_commit.max}; at the end of each round ${interval.unsynced_commits_at_end_per_round.join(', ')}, made durable by flushWrites() in median ${ms(interval.final_sync_ms_per_round.median)} ms.${interval.acknowledged_to_durable_observed_ms ? ` Observed time from acknowledgement to durable (an upper bound, looked for after every commit in the process): median ${ms(interval.acknowledged_to_durable_observed_ms.median)} ms, p95 ${ms(interval.acknowledged_to_durable_observed_ms.p95)} ms, max ${ms(interval.acknowledged_to_durable_observed_ms.max)} ms.` : ''}`);
    }
    if (s.write_pairs && Object.keys(s.write_pairs).length) {
      lines.push('', '| Paired 64-block windows: time of first / time of second | median | min | p95 | max | first slower in |', '|---|---:|---:|---:|---:|---:|');
      for (const [pair, x] of Object.entries(s.write_pairs)) lines.push(`| ${pair} | ${x.median.toFixed(2)} | ${x.min.toFixed(2)} | ${x.p95.toFixed(2)} | ${x.max.toFixed(2)} | ${x.first_slower_in}/${x.windows} |`);
    }
    if (s.write_solo && Object.keys(s.write_solo).length) {
      lines.push('', '| Solo processes, per-round total time of first / second (back to back, not window-paired) | per round | median |', '|---|---|---:|');
      for (const [pair, x] of Object.entries(s.write_solo)) lines.push(`| ${pair} | ${x.per_round_total_ratio.map(v => v.toFixed(2)).join(', ')} | ${x.median.toFixed(2)} |`);
    }
    for (const [label, byQuery] of Object.entries(s.read)) {
      lines.push('', `| Read (${label}) | rows | Kasumi wall median / p95 ms | RocksDB wall median / p95 ms | Kasumi / RocksDB thread CPU median ms | Kasumi CPU vs RocksDB | cold first run, Kasumi / RocksDB ms |`, '|---|---:|---:|---:|---:|---:|---:|');
      const row = (title, e) => `| ${title} | ${e.kasumi.rows} | ${ms(e.kasumi.wall_ms.median)} / ${ms(e.kasumi.wall_ms.p95)} | ${ms(e.rocks.wall_ms.median)} / ${ms(e.rocks.wall_ms.p95)} | ${ms(e.kasumi.thread_cpu_ms.median)} / ${ms(e.rocks.thread_cpu_ms.median)} | ${pct(e.kasumi.thread_cpu_ms.median, e.rocks.thread_cpu_ms.median)} | ${e.kasumi.cold_ms_per_round ? `${ms(e.kasumi.cold_ms_per_round.median)} / ${ms(e.rocks.cold_ms_per_round.median)}` : 'n/a'} |`;
      for (const [query, e] of Object.entries(byQuery)) lines.push(row(query, e));
      for (const [kind, e] of Object.entries(s.scan[label] ?? {})) {
        lines.push(row(`full scan: ${kind === 'raw' ? 'raw key/value (inspectCurrentSnapshot getRange)' : "list('networkSnapshots')"}`, e));
      }
    }
    for (const [label, byKind] of Object.entries(s.point ?? {})) {
      for (const [kind, byEngine] of Object.entries(byKind)) {
        lines.push('', `| Point reads (${label}; ${kind === 'repository' ? "repository.get('networkSnapshots', id)" : "storage getSync(['d', collection, id])"}) | cold p50 / p95 / p99 µs | cold CPU µs/read | warm p50 / p95 / p99 µs | warm CPU µs/read |`, '|---|---:|---:|---:|---:|');
        for (const [engine, e] of Object.entries(byEngine)) {
          const three = x => x ? `${ms(x.median)} / ${ms(x.p95)} / ${ms(x.p99)}` : 'n/a';
          lines.push(`| ${name(engine)} | ${three(e.cold_us)} | ${e.cold_thread_cpu_us_per_read ?? 'n/a'} | ${three(e.warm_us)} | ${e.warm_thread_cpu_us_per_read ?? 'n/a'} |`);
        }
      }
    }
    lines.push('', '| Disk, allocated (logical), median over rounds | writer open | after close | after maintenance |', '|---|---:|---:|---:|');
    const size = d => d ? `${kib(d.allocated.median)} (${kib(d.logical.median)})` : 'n/a';
    for (const [engine, d] of Object.entries(s.disk)) {
      if (engine === 'kasumi-ordered') continue;
      lines.push(`| ${name(engine)} | ${size(d.before_close)} | ${size(d.after_close)} | ${size(d.after_maintenance)} |`);
    }
    lines.push('', '| Maintenance | operation | samples | median ms | min-max ms | sync() after, median ms | open / close median ms |', '|---|---|---:|---:|---:|---:|---:|');
    for (const [engine, m] of Object.entries(s.maintenance)) {
      lines.push(`| ${name(engine)} | ${m.operation ?? ''} | ${m.maintenance_ms.n} | ${ms(m.maintenance_ms.median)} | ${ms(m.maintenance_ms.min)}-${ms(m.maintenance_ms.max)} | ${m.sync_ms ? ms(m.sync_ms.median) : 'n/a'} | ${ms(m.open_ms.median)} / ${ms(m.close_ms.median)} |`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------- entry point

export {durableRocksWal, roundPlan};
const opts = process.argv[1] && fs.realpathSync(process.argv[1]) === SELF ? parseArgs(process.argv.slice(2)) : null;
if (!opts) {
  // Imported (for example by a WAL-rotation self-test); run nothing.
} else if (opts.child) {
  const spec = JSON.parse(fs.readFileSync(opts.spec, 'utf8'));
  const phases = {write: childWrite, read: childRead, point: childPoint, maintain: childMaintain};
  const output = await phases[opts.child](spec);
  fs.writeFileSync(spec.out, JSON.stringify(output));
  process.exit(0);
} else if (opts.summarize) {
  console.log(markdown(opts._));
} else {
  await main(opts);
}
