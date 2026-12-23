'use strict';
// In-memory implementation of the kasumi-live-node binding contract for the repository test suite.
// It mirrors the native semantics the indexer relies on: ascending byte-order keys, ascending bounds
// in both directions (start inclusive, end exclusive by default), page limits of 0..4,096 rows, the
// 64 MiB page limit, key/value/batch limits, all-or-nothing batches applied in array order, a bigint
// commit sequence that advances on every commit (including empty batches), an exclusive writer lock,
// shared read-only locks, and read-only views fixed at open or at `throughSequence`.
// Each database is a directory holding a MANIFEST and an append-only batch log, cached in memory by
// directory identity, so close/reopen, copies of the directory and fresh test processes behave like the native
// store. Limitation: locks are process-local (the native lock is an flock visible to other processes), and the
// native engine's automatic checkpoints and WAL frame overhead are not modelled; native-only behaviour is
// covered by the tests that run when KASUMI_NATIVE_MODULE names the real addon.
// Durability is modelled, not performed: the log file always holds every commit, and `durable` records the
// sequence a power loss would keep. A per-commit writer advances it with every commit, unless memoryKasumi.failNextSync
// makes that commit's synchronization fail, which fences the writer. An interval writer advances
// it only when it synchronizes: sync(), close(), or memoryKasumi.syncDue(), which stands in for the background
// thread's timer. memoryKasumi.powerLoss() then cuts the log back to `durable`. As on the device, the commits lost
// either vanish at a frame boundary (the default, `tail: 'clean'`), and every open, strict included, starts at the
// older sequence without an error, or leave a tail of damaged frames (`tail: 'damaged'`) that a default open and a
// read-only open refuse and { recovery: "valid-prefix" } discards.
const { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { isAbsolute, join } = require('node:path');

const MAX_KEY = 4096;
const MAX_VALUE = 32 << 20;
const MAX_BATCH_OPS = 65_536;
const MAX_BATCH_BYTES = 64 << 20;
const MAX_RANGE_ROWS = 4096;
const MAX_RANGE_BYTES = 64 << 20;
const REGISTRY = Symbol.for('polkaswap-indexer.memory-kasumi');
const stores = globalThis[REGISTRY] ??= new Map();
const MANIFEST = 'MANIFEST';
const LOG = 'memory-kasumi.log';
const CHECKPOINT = 'memory-kasumi.checkpoint';
const DAMAGED_TAIL = 'memory-kasumi.damaged-tail';
const MAGIC = 'MEMKASUMI1\n';

const invalid = (message) => Object.assign(new Error(message), { code: 'InvalidArg' });
const storage = (context, message) => new Error(`Kasumi ${context}: ${message}`);
const requireBuffer = (value, what) => {
  if (!Buffer.isBuffer(value)) throw invalid(`${what} must be a Buffer`);
  return value;
};
const requireKey = (key) => {
  requireBuffer(key, 'key');
  if (key.length > MAX_KEY) throw invalid('key exceeds the Kasumi byte limit');
  return key;
};

/** Sorted rows with binary search; values are private copies. */
class SortedRows {
  constructor() { this.keys = []; this.values = new Map(); }
  clone() {
    const copy = new SortedRows();
    copy.keys = this.keys.slice();
    copy.values = new Map(this.values);
    return copy;
  }
  index(key) {
    let low = 0, high = this.keys.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (Buffer.compare(this.keys[mid], key) < 0) low = mid + 1;
      else high = mid;
    }
    return low;
  }
  get(key) { return this.values.get(key.toString('hex')); }
  apply(key, value) {
    const id = key.toString('hex');
    const exists = this.values.has(id);
    if (value === undefined) {
      if (!exists) return;
      this.values.delete(id);
      this.keys.splice(this.index(key), 1);
      return;
    }
    if (!exists) this.keys.splice(this.index(key), 0, Buffer.from(key));
    this.values.set(id, Buffer.from(value));
  }
}

const decodeBatch = (operations) => {
  if (!Array.isArray(operations)) throw invalid('a Kasumi batch must be an array');
  if (operations.length > MAX_BATCH_OPS) throw invalid('too many operations in a Kasumi batch');
  let bytes = 0;
  return operations.map((item) => {
    if (!item || typeof item !== 'object') throw invalid('missing Kasumi batch operation');
    const key = Buffer.from(requireKey(item.key));
    bytes += key.length;
    if (bytes > MAX_BATCH_BYTES) throw invalid('Kasumi batch exceeds the byte limit');
    if (!('value' in item)) return [key, undefined];
    const value = requireBuffer(item.value, 'value');
    if (value.length > MAX_VALUE || bytes + value.length > MAX_BATCH_BYTES) throw invalid('Kasumi value or batch exceeds the byte limit');
    bytes += value.length;
    return [key, Buffer.from(value)];
  });
};

/** `framing` counts rangePacked's eight length bytes per row toward the 64 MiB page limit, as the addon does. */
const visit = (rows, options, framing = 0) => {
  if (!options || typeof options !== 'object') throw invalid('range options are required');
  const { limit } = options;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 0 || limit > MAX_RANGE_ROWS) {
    throw invalid(`limit must be an integer between 0 and ${MAX_RANGE_ROWS}`);
  }
  const start = options.start === undefined || options.start === null ? undefined : requireKey(options.start);
  const end = options.end === undefined || options.end === null ? undefined : requireKey(options.end);
  const startExclusive = options.startExclusive === true, endInclusive = options.endInclusive === true;
  const inRange = (key) => {
    if (start) { const c = Buffer.compare(key, start); if (c < 0 || (c === 0 && startExclusive)) return false; }
    if (end) { const c = Buffer.compare(key, end); if (c > 0 || (c === 0 && !endInclusive)) return false; }
    return true;
  };
  const result = [];
  let bytes = 0;
  const emit = (key) => {
    const value = rows.get(key);
    bytes += key.length + value.length + framing;
    if (bytes > MAX_RANGE_BYTES) throw storage('range', 'range exceeds 64 MiB; reduce limit or narrow key bounds');
    result.push({ key: Buffer.from(key), value: Buffer.from(value) });
  };
  if (options.reverse === true) {
    let i = end ? rows.index(end) + 1 : rows.keys.length;
    for (i = Math.min(i, rows.keys.length) - 1; i >= 0 && result.length < limit; i--) {
      const key = rows.keys[i];
      if (start && Buffer.compare(key, start) < 0) break;
      if (inRange(key)) emit(key);
    }
  } else {
    for (let i = start ? rows.index(start) : 0; i < rows.keys.length && result.length < limit; i++) {
      const key = rows.keys[i];
      if (end && Buffer.compare(key, end) > 0) break;
      if (inRange(key)) emit(key);
    }
  }
  return result;
};

const pack = (rows) => {
  let size = 0;
  for (const row of rows) size += 8 + row.key.length + row.value.length;
  const page = Buffer.alloc(size);
  let at = 0;
  for (const row of rows) {
    page.writeUInt32BE(row.key.length, at); at += 4; row.key.copy(page, at); at += row.key.length;
    page.writeUInt32BE(row.value.length, at); at += 4; row.value.copy(page, at); at += row.value.length;
  }
  return page;
};

class Handle {
  constructor(path, store, view) { this.path = path; this.store = store; this.view = view; this.closed = false; }
  rows() {
    if (this.closed) throw new Error('Kasumi database is closed');
    return this.view ? this.view.rows : this.store.rows;
  }
  get(key) {
    requireKey(key);
    const value = this.rows().get(key);
    return value === undefined ? null : Buffer.from(value);
  }
  getInto(key, destination) {
    requireBuffer(destination, 'destination');
    const value = this.get(key);
    if (value === null) return null;
    if (value.length <= destination.length) value.copy(destination);
    return value.length;
  }
  range(options) { return visit(this.rows(), options); }
  rangePacked(options) { return pack(visit(this.rows(), options, 8)); }
  sequence() {
    this.rows();
    return this.view ? this.view.sequence : this.store.sequence;
  }
}

/** A directory's identity: its real path and inode, so a replaced directory is reloaded rather than reused. */
const identity = (path) => {
  const real = realpathSync(path);
  const info = statSync(real);
  return { real, key: `${real}\0${info.dev}:${info.ino}` };
};

const newStore = (path) => ({ path, rows: new SortedRows(), sequence: 0n, durable: 0n, checkpoint: 0n, history: [],
  writer: null, readers: 0, faults: [], syncFaults: [] });

/** The cached store for `path`, loaded from its directory when this process has not opened it yet. */
const load = (path) => {
  if (typeof path !== 'string' || !isAbsolute(path)) throw invalid('path must be absolute');
  if (!existsSync(join(path, MANIFEST)) || readFileSync(join(path, MANIFEST), 'utf8') !== MAGIC) {
    stores.delete(path);
    throw storage('open', `no such database: ${path}`);
  }
  // Locks and cached state belong to the directory, not to the spelling of its path.
  const { real, key } = identity(path);
  let store = stores.get(key);
  if (store) return store;
  store = newStore(real);
  for (const line of readFileSync(join(path, LOG), 'utf8').split('\n')) {
    if (!line) continue;
    const batch = JSON.parse(line).map(([key, value]) => [Buffer.from(key, 'hex'), value === null ? undefined : Buffer.from(value, 'hex')]);
    for (const [key, value] of batch) store.rows.apply(key, value);
    store.history.push(batch);
    store.sequence += 1n;
  }
  // Everything a fresh process finds in the log survived whatever stopped the last one.
  store.durable = store.sequence;
  if (existsSync(join(real, CHECKPOINT))) store.checkpoint = BigInt(readFileSync(join(real, CHECKPOINT), 'utf8'));
  stores.set(key, store);
  return store;
};

const requireCacheBytes = (options) => {
  const { cacheBytes } = options;
  if (cacheBytes !== undefined && (typeof cacheBytes !== 'number' || !Number.isSafeInteger(cacheBytes) || cacheBytes < 0)) {
    throw invalid('cacheBytes must be a non-negative integer byte count');
  }
};

/** Validates writer options as the addon does, before the path is touched. */
const writerOptions = (options) => {
  if (options === undefined || options === null) return { interval: null, validPrefix: false };
  if (typeof options !== 'object') throw invalid('writer options must be an object');
  const { durability, syncIntervalMs, recovery } = options;
  let interval = null;
  if (durability === 'interval') {
    interval = syncIntervalMs ?? 1000;
    if (!Number.isInteger(interval) || interval < 1 || interval > 600000) throw invalid('syncIntervalMs must be an integer from 1 through 600000');
  } else if (durability !== undefined && durability !== 'commit') {
    throw invalid('durability must be "commit" or "interval"');
  } else if (syncIntervalMs !== undefined) {
    throw invalid('syncIntervalMs requires durability "interval"');
  }
  if (recovery !== undefined && recovery !== 'strict' && recovery !== 'valid-prefix') throw invalid('recovery must be "strict" or "valid-prefix"');
  requireCacheBytes(options);
  return { interval, validPrefix: recovery === 'valid-prefix' };
};

class LiveDatabase extends Handle {
  static create(path) {
    if (typeof path !== 'string' || !isAbsolute(path)) throw invalid('path must be absolute');
    mkdirSync(path, { mode: 0o700 });
    writeFileSync(join(path, LOG), '', { mode: 0o600 });
    writeFileSync(join(path, MANIFEST), MAGIC, { mode: 0o600 });
    const { real, key } = identity(path);
    stores.set(key, newStore(real));
    return LiveDatabase.open(path);
  }
  /** `options` choose durability, recovery and the read cache as the addon's do; the cache itself is not modelled. */
  static open(path, options) {
    const { interval, validPrefix } = writerOptions(options);
    const store = load(path);
    if (store.writer || store.readers) throw storage('open', 'operation would block');
    if (existsSync(join(store.path, DAMAGED_TAIL))) {
      if (!validPrefix) throw storage('open', 'invalid WAL frame');
      rmSync(join(store.path, DAMAGED_TAIL));
    }
    const handle = new LiveDatabase(path, store, null);
    handle.interval = interval;
    handle.failure = null;
    store.writer = handle;
    return handle;
  }
  /** A fenced handle refuses every call until it is reopened, as the addon does after an uncertain effect. */
  rows() {
    const rows = super.rows();
    if (this.failure) throw storage('writer', `WAL synchronization failed: ${this.failure.message}`);
    return rows;
  }
  /** One device synchronization: everything written so far becomes durable, or the handle is fenced. */
  synchronize() {
    const fault = this.store.syncFaults.shift();
    if (fault) {
      this.failure = fault;
      throw storage('sync', fault.message);
    }
    this.store.durable = this.store.sequence;
  }
  sync() {
    this.rows();
    if (this.interval !== null) this.synchronize();
    return this.store.sequence;
  }
  /** Like the addon, the sequences answer on a fenced handle; only a closed one refuses. */
  sequence() {
    if (this.closed) throw new Error('Kasumi database is closed');
    return this.store.sequence;
  }
  durableSequence() {
    if (this.closed) throw new Error('Kasumi database is closed');
    return this.interval === null ? this.store.sequence : this.store.durable;
  }
  commit(operations) {
    this.rows();
    const fault = this.store.faults.shift();
    if (fault) throw fault;
    const decoded = decodeBatch(operations);
    appendFileSync(join(this.store.path, LOG), JSON.stringify(decoded.map(([key, value]) =>
      [key.toString('hex'), value === undefined ? null : value.toString('hex')])) + '\n');
    if (this.interval === null) {
      // A per-commit synchronization that fails: the frame is in the log (a reopen on this kernel reads it back), but
      // it was never acknowledged, the handle's sequence does not advance, and the handle is fenced.
      const syncFault = this.store.syncFaults.shift();
      if (syncFault) {
        this.failure = syncFault;
        throw storage('commit', `WAL synchronization failed: ${syncFault.message}`);
      }
    }
    for (const [key, value] of decoded) this.store.rows.apply(key, value);
    this.store.history.push(decoded);
    this.store.sequence += 1n;
    if (this.interval === null) this.store.durable = this.store.sequence;
    return this.store.sequence;
  }
  commitGroup(groups) {
    if (!Array.isArray(groups) || groups.length > 64) throw invalid('too many batches in live group');
    // Every block is validated before any is applied.
    for (const operations of groups) decodeBatch(operations);
    return groups.map((operations) => this.commit(operations));
  }
  /** Merges the log into the immutable levels: earlier sequences can no longer be read. */
  checkpoint() {
    this.rows();
    this.store.checkpoint = this.store.sequence;
    writeFileSync(join(this.store.path, CHECKPOINT), String(this.store.sequence), { mode: 0o600 });
  }
  blockCodec() { return 'lz4'; }
  /** Synchronizes, then releases the lock; it closes even when that fails or the handle was fenced, and then throws. */
  close() {
    if (this.closed) return;
    let error = this.failure ? storage('close', `WAL synchronization failed: ${this.failure.message}`) : null;
    if (!error && this.interval !== null) {
      try { this.synchronize(); } catch (failure) { error = failure; }
    }
    this.closed = true;
    this.store.writer = null;
    if (error) throw error;
  }
}

class ReadOnlyLiveDatabase extends Handle {
  static open(path, options = {}) {
    if (options === null || typeof options !== 'object') throw invalid('read-only options must be an object');
    requireCacheBytes(options);
    const store = load(path);
    if (store.writer) throw storage('open', 'live database is open for writing');
    // A read-only handle never truncates: bytes that cannot begin the next frame fail either way.
    if (existsSync(join(store.path, DAMAGED_TAIL))) throw storage('open', 'invalid WAL frame');
    const last = store.sequence;
    const through = options.throughSequence;
    if (through !== undefined && (typeof through !== 'bigint' || through < store.checkpoint || through > last)) {
      throw storage('open', `throughSequence must lie between ${store.checkpoint} and ${last}`);
    }
    let rows = store.rows.clone(), sequence = last;
    if (through !== undefined && through !== last) {
      rows = new SortedRows();
      for (const batch of store.history.slice(0, Number(through))) for (const [key, value] of batch) rows.apply(key, value);
      sequence = through;
    }
    store.readers += 1;
    return new ReadOnlyLiveDatabase(path, store, { rows, sequence, bounds: { checkpoint: store.checkpoint, last } });
  }
  sequenceBounds() {
    this.rows();
    return { ...this.view.bounds };
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.store.readers -= 1;
  }
}

/** Test helpers outside the native contract. */
const memoryKasumi = {
  /** Every key/value pair in ascending key order, as hex strings. */
  dump(path) {
    const store = load(path);
    return store.rows.keys.map((key) => [key.toString('hex'), store.rows.get(key).toString('hex')]);
  },
  exists: (path) => existsSync(join(path, MANIFEST)),
  /** The next commit of this database throws `error` instead of applying (an injected native write failure). */
  failNextCommit(path, error) { load(path).faults.push(error); },
  /** The next device synchronization of this database fails with `error` and fences its writer. */
  failNextSync(path, error) { load(path).syncFaults.push(error); },
  /**
   * What the interval writer's background thread does when the interval has elapsed: one synchronization. A failure
   * fences the handle without throwing here; the owner sees it at its next call.
   */
  syncDue(path) {
    const { writer } = load(path);
    if (!writer || writer.interval === null || writer.failure) return;
    try { writer.synchronize(); } catch { /* recorded on the handle */ }
  },
  /** The sequence a power loss right now would keep. */
  durableSequence: (path) => load(path).durable,
  /**
   * A power loss: the process state is gone (any open handle is dead and holds no lock) and the log keeps only the
   * commits that were durable. With `tail: 'damaged'`, and when that dropped commits, the log ends in frames that never
   * fully reached the device; with the default `tail: 'clean'` it simply ends earlier. Returns the number of commits lost.
   */
  powerLoss(path, { tail = 'clean' } = {}) {
    if (tail !== 'clean' && tail !== 'damaged') throw new Error('tail must be "clean" or "damaged"');
    const store = load(path);
    const lost = store.sequence - store.durable;
    for (const handle of [store.writer].filter(Boolean)) handle.closed = true;
    const kept = readFileSync(join(store.path, LOG), 'utf8').split('\n').filter(Boolean).slice(0, Number(store.durable));
    writeFileSync(join(store.path, LOG), kept.map((line) => line + '\n').join(''), { mode: 0o600 });
    if (lost > 0n && tail === 'damaged') writeFileSync(join(store.path, DAMAGED_TAIL), '', { mode: 0o600 });
    stores.delete(identity(store.path).key);
    return lost;
  },
  /** Forget a database and remove its directory; any open handle keeps its detached state. */
  drop(path) {
    if (existsSync(path)) stores.delete(identity(path).key);
    rmSync(path, { recursive: true, force: true });
  },
};

module.exports = { LiveDatabase, ReadOnlyLiveDatabase, memoryKasumi };
