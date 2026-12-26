import { createRequire } from 'node:module';
import { isAbsolute } from 'node:path';
import { Encoder, Unpackr } from 'msgpackr';
import { fromBufferKey, toBufferKey } from 'ordered-binary';
import { metrics } from '../metrics.js';

/** One component of an ordered-binary key; the on-disk keys predate the Kasumi migration unchanged. */
export type StorageKeyPart = string | number | boolean | Buffer | null;
export type StorageKey = StorageKeyPart | StorageKeyPart[];
/** The repository's range vocabulary. Reverse ranges name `start` as the upper and `end` as the lower endpoint. */
export type StorageRangeOptions = {
  key?: StorageKey;
  start?: StorageKey;
  end?: StorageKey;
  exclusiveStart?: boolean;
  inclusiveEnd?: boolean;
  reverse?: boolean;
  values?: boolean;
  limit?: number;
};
export type StorageEntry = { key: StorageKey; value?: unknown };
export type StorageReadView = {
  getSync(key: StorageKey): unknown;
  getRange(options?: StorageRangeOptions): Iterable<StorageEntry>;
  getKeysCount(options?: StorageRangeOptions): number;
};
export type StorageMutationView = Pick<StorageReadView, 'getSync' | 'getRange'> & {
  put(key: StorageKey, value: unknown): Promise<void>;
  remove(key: StorageKey): Promise<void>;
};
/** What a fenced writer reported: why, its commit sequence and the sequence its addon reported durable. */
export type KasumiFence = { cause: string; sequence: string; durable: string };
export type RepositoryStorage = StorageReadView & {
  readonly readOnly: boolean;
  readonly durability: KasumiDurability;
  /** Called once when the writer is first seen fenced, after the fence is logged. */
  onFence?: (fence: KasumiFence) => void;
  isOpen(): boolean;
  close(): void;
  flush(): Promise<void>;
  put(key: StorageKey, value: unknown): Promise<void>;
  sequence(): bigint;
  durableSequence(): bigint;
  transaction<T>(callback: (view: StorageMutationView) => Promise<T>): Promise<T>;
};

/** Node binding contract of `kasumi-live-node` (see its README). Bounds always describe ascending key space. */
export type KasumiRow = { key: Buffer; value: Buffer };
export type KasumiMutation = { key: Buffer; value?: Buffer };
export type KasumiRange = { limit: number; start?: Buffer; end?: Buffer; startExclusive?: boolean; endInclusive?: boolean; reverse?: boolean };
export type KasumiReadHandle = {
  get(key: Buffer): Buffer | null;
  /** Copies a present value into `destination` when it fits and returns its full length, or null when absent. */
  getInto?(key: Buffer, destination: Buffer): number | null;
  range(options: KasumiRange): KasumiRow[];
  /** One stable Buffer per page: four-byte big-endian key length, key, value length, value, per row. */
  rangePacked?(options: KasumiRange): Buffer;
  sequence(): bigint;
  close(): void;
};
export type KasumiWriteHandle = KasumiReadHandle & {
  enableBackgroundMerges?(): void;
  commit(operations: KasumiMutation[]): bigint;
  /** Interval durability only: makes every acknowledged commit durable now and returns the last sequence. */
  sync?(): bigint;
  /** Every commit through this sequence is durable against power loss. */
  durableSequence?(): bigint;
};
export type KasumiReadOnlyOptions = { throughSequence?: bigint; allowIncompleteTail?: boolean; cacheBytes?: number };

/**
 * When a writer's commits become durable against power loss.
 *
 * `commit` (the default): each commit returns only after its WAL frame is durable.
 *
 * `interval`: a commit returns once its frame is written, which a process crash does not lose by itself, and Kasumi
 * aims to start a device synchronization `syncIntervalMs` after the oldest commit that is not yet durable, one at a
 * time: a scheduling target, not a bound. A power loss, kernel crash or failed write-back can therefore lose every
 * acknowledged commit above the last synchronized sequence until a covering synchronization completes. What
 * survives is always a prefix of the commit order. `flush()` and `close()` synchronize before they return, as far as the addon
 * reports: the first unreleased build measured (addon 9f6ed075…) can report success after a failed write-back.
 */
export type KasumiDurability = { mode: 'commit' } | { mode: 'interval'; syncIntervalMs: number };
/**
 * What opening a writer does with a WAL frame that is not valid. `strict` (the default) truncates a recognizable torn
 * final frame, as every Kasumi writer always has, and refuses to open at a complete frame whose checksum is invalid or
 * at any other bytes that cannot begin the next frame.
 * `valid-prefix` also discards the whole suffix that starts at the first invalid frame, which a power loss can leave
 * in a WAL written with interval durability. Kasumi cannot tell such a tail from damage to frames that were durable,
 * so the discarded suffix can include acknowledged commits. Interval durability never implies it: after a power loss
 * a writer reopens with interval durability and strict recovery unless the operator names `valid-prefix`.
 */
export type KasumiWalRecovery = 'strict' | 'valid-prefix';
export type KasumiWriterOptions = {
  durability?: KasumiDurability;
  walRecovery?: KasumiWalRecovery;
  cacheBytes?: number;
  /** Allow the Stats service's default writer to use background merges on capable bindings. */
  statsWriter?: boolean;
};

/** The writer options object of `kasumi-live-node` (its README, "Interval durability"). */
type NativeWriterOptions = {
  durability?: 'interval';
  syncIntervalMs?: number;
  recovery?: 'strict' | 'valid-prefix';
  cacheBytes?: number;
};
export type KasumiBinding = {
  LiveDatabase: {
    prototype?: Partial<KasumiWriteHandle>;
    open(path: string, options?: NativeWriterOptions): KasumiWriteHandle;
    create?(path: string): KasumiWriteHandle;
  };
  ReadOnlyLiveDatabase?: {
    open(path: string, options?: KasumiReadOnlyOptions): KasumiReadHandle & { sequenceBounds?(): { checkpoint: bigint; last: bigint } };
  };
};

/**
 * The errors a fenced or closed native writer raises for every call: kasumi-live-node's "live writer requires reopen
 * after an uncertain effect" and "WAL synchronization failed: …", and a closed handle's error. Any other error, such as
 * an I/O error reading a level file, leaves the writer usable and is not a fence.
 */
const FENCE_ERROR = /requires reopen after an uncertain effect|WAL synchronization failed|database is closed/;
const isFenceError = (error: unknown): boolean => error instanceof Error && FENCE_ERROR.test(error.message);

const MIN_SYNC_INTERVAL_MS = 1;
const MAX_SYNC_INTERVAL_MS = 600_000;
/** A path that can never be a database directory, so a probe that reaches the filesystem fails there. */
const OPTION_PROBE_PATH = '/dev/null/kasumi-option-probe';

/**
 * Whether an `open` reads the named option. A build from before the option ignores the whole argument: a writer
 * would sync every commit when asked for interval durability, and a build with interval durability but without a
 * separate `recovery` option discards a damaged WAL tail without being asked. A build that reads the option rejects
 * an impossible value as an invalid argument before it touches the path; any other outcome means it did not look.
 */
type ProbedOption = 'durability' | 'recovery' | 'cacheBytes' | 'syncIntervalMs';
const OPTION_PROBES: Record<ProbedOption, Record<string, unknown>> = {
  durability: { durability: 'unsupported-probe' },
  recovery: { recovery: 'unsupported-probe' },
  cacheBytes: { cacheBytes: -1 },
  // Read only with interval durability: a build that synchronizes on its own schedule would accept 0.
  syncIntervalMs: { durability: 'interval', syncIntervalMs: 0 },
};
function opensWithOption(open: (path: string, options?: never) => { close(): void }, name: ProbedOption): boolean {
  try {
    open(OPTION_PROBE_PATH, OPTION_PROBES[name] as never).close();
  } catch (error) {
    return error instanceof Error && (error as Error & { code?: unknown }).code === 'InvalidArg' && error.message.includes(name);
  }
  return false;
}

function useStatsMerges(binding: KasumiBinding, options: KasumiWriterOptions): boolean {
  return options.statsWriter === true && options.durability?.mode !== 'interval' && options.walRecovery !== 'valid-prefix' &&
    options.cacheBytes === undefined && typeof binding.LiveDatabase.prototype?.enableBackgroundMerges === 'function';
}

/**
 * The only place that knows the binding's writer option names. Returns undefined for the defaults, so a default
 * writer is opened exactly as before the options existed: per-commit durability and strict recovery.
 */
function nativeWriterOptions(binding: KasumiBinding, options: KasumiWriterOptions): NativeWriterOptions | undefined {
  const native: NativeWriterOptions = {};
  const { durability, walRecovery = 'strict', cacheBytes = useStatsMerges(binding, options) ? 64 << 20 : 0 } = options;
  const reads = (name: ProbedOption): boolean =>
    opensWithOption((path, probe) => binding.LiveDatabase.open(path, probe), name);
  if (walRecovery !== 'strict' && walRecovery !== 'valid-prefix') throw new Error('Unsupported Kasumi WAL recovery');
  if (durability !== undefined && durability.mode !== 'commit' && durability.mode !== 'interval') {
    throw new Error('Unsupported Kasumi durability');
  }
  if (!Number.isSafeInteger(cacheBytes) || cacheBytes < 0) throw new Error('Kasumi read cache bytes must be a non-negative integer');
  if (durability?.mode === 'interval') {
    const { syncIntervalMs } = durability;
    if (!Number.isInteger(syncIntervalMs) || syncIntervalMs < MIN_SYNC_INTERVAL_MS || syncIntervalMs > MAX_SYNC_INTERVAL_MS) {
      throw new Error(`Kasumi sync interval must be an integer from ${MIN_SYNC_INTERVAL_MS} through ${MAX_SYNC_INTERVAL_MS} ms`);
    }
    // Every option must be read: interval durability with an implied valid-prefix recovery, or with a schedule of the
    // build's own, is not what was asked.
    if (!reads('durability') || !reads('recovery') || !reads('syncIntervalMs')) {
      throw new Error('KASUMI_DURABILITY=interval needs a kasumi-live-node build with interval durability, its sync interval and a separate recovery option');
    }
    // A build without these methods is refused before it opens anything: the open itself could create a database or,
    // with valid-prefix recovery, truncate a WAL.
    const writer = binding.LiveDatabase as { prototype?: Partial<KasumiWriteHandle> };
    if (typeof writer.prototype?.sync !== 'function' || typeof writer.prototype?.durableSequence !== 'function') {
      throw new Error('KASUMI_DURABILITY=interval needs a kasumi-live-node build with sync() and durableSequence()');
    }
    native.durability = 'interval';
    native.syncIntervalMs = syncIntervalMs;
    // Named even when strict: an earlier build discarded a damaged tail whenever durability was "interval", and the
    // probe proves only that `recovery` is read, not what its absence means.
    native.recovery = walRecovery;
  }
  if (walRecovery === 'valid-prefix') {
    if (!reads('recovery')) {
      throw new Error('KASUMI_WAL_RECOVERY=valid-prefix needs a kasumi-live-node build with the recovery option');
    }
    native.recovery = 'valid-prefix';
  }
  if (cacheBytes > 0) {
    if (!reads('cacheBytes')) {
      throw new Error('KASUMI_READ_CACHE_BYTES needs a kasumi-live-node build with a writer point-read cache');
    }
    native.cacheBytes = cacheBytes;
  }
  return Object.keys(native).length ? native : undefined;
}

const MAX_OPERATIONS = 65_536;
const MAX_BATCH_BYTES = 64 << 20;
const MAX_KEY_BYTES = 4096;
const MAX_VALUE_BYTES = 32 << 20;
/** The first page of an unbounded scan; each full page doubles the next, up to the native page limit. */
const PAGE_SIZE = 128;
const MAX_PAGE_SIZE = 4096;
const allowedRangeOptions = new Set(['key', 'start', 'end', 'exclusiveStart', 'inclusiveEnd', 'reverse', 'values', 'limit']);
type Bounds = { start?: Buffer; end?: Buffer; startExclusive: boolean; endInclusive: boolean; reverse: boolean };
/**
 * ordered-binary returns a view into an encoding buffer that it never rewrites (it moves on to a fresh buffer when
 * full), so the view is stable and needs no copy. Its ArrayBuffer is private, as the addon requires.
 */
const encodeKey = (key: StorageKey): Buffer => toBufferKey(key as Parameters<typeof toBufferKey>[0]) as Buffer;

/**
 * msgpackr's default decoder, except that binary fields are copied: values are decoded in place from one page,
 * and a decoded document must not keep a whole page alive.
 */
const reader = new Unpackr({ useRecords: false, copyBuffers: true });
const unpack = (value: Buffer): unknown => reader.unpack(value);
/** A one-byte message (nil) that rebinds msgpackr's cached source so it stops referring to the last page. */
const RELEASE_PAGE = Buffer.from([0xc0]);
/** Point values up to this size are read into one reused buffer; a larger one gets a Buffer of its own. */
const POINT_BUFFER_BYTES = 64 << 10;

/**
 * Decodes a key exactly as `fromBufferKey` decodes a private Buffer of the key's length: the view ends at the key,
 * and its DataView (which ordered-binary caches on the buffer) is exactly as long, so no read can see the bytes
 * that follow the key in the page.
 */
function decodePageKey(page: Buffer, start: number, end: number): StorageKey {
  const view = page.subarray(start, end) as Buffer & { dataView?: DataView };
  view.dataView = new DataView(view.buffer, view.byteOffset, view.length);
  return fromBufferKey(view) as StorageKey;
}

/**
 * One row of a `rangePacked` page (four-byte big-endian key length, key, value length, value): byte ranges of the
 * page. Values decode in place; keys decode from a view bounded to the key. The iterator reuses one cursor object.
 */
type PageCursor = { page: Buffer; keyStart: number; keyEnd: number; valueStart: number; valueEnd: number };

/** The packed layout of `range` rows, for a binding without `rangePacked`. */
function packRows(rows: KasumiRow[]): Buffer {
  let size = 0;
  for (const row of rows) size += 8 + row.key.length + row.value.length;
  const page = Buffer.allocUnsafe(size);
  let at = 0;
  for (const row of rows) {
    page.writeUInt32BE(row.key.length, at); at += 4; at += row.key.copy(page, at);
    page.writeUInt32BE(row.value.length, at); at += 4; at += row.value.copy(page, at);
  }
  return page;
}

/** Loads the native addon (or a module implementing the same contract) by absolute path. */
export function loadKasumiBinding(addon: string | undefined): KasumiBinding {
  if (!addon || !isAbsolute(addon)) throw new Error('KASUMI_NATIVE_MODULE must be an absolute native addon path');
  const binding = createRequire(import.meta.url)(addon) as Partial<KasumiBinding> | null;
  if (!binding || typeof binding.LiveDatabase?.open !== 'function') {
    throw new Error('KASUMI_NATIVE_MODULE does not export the Kasumi LiveDatabase binding');
  }
  return binding as KasumiBinding;
}

/**
 * Translates the repository's range vocabulary, which was RocksDB JS 2.4.0's, into ascending Kasumi bounds.
 * The stored databases and every query plan depend on exactly these endpoint rules.
 */
function boundsFor(options: StorageRangeOptions): Bounds {
  for (const name of Object.keys(options)) {
    if (!allowedRangeOptions.has(name)) throw new Error(`Unsupported Kasumi repository range option: ${name}`);
  }
  const reverse = options.reverse === true;
  // An exact key takes priority over both endpoints.
  const start = options.key ?? (reverse ? options.end : options.start);
  const end = options.key ?? (reverse ? options.start : options.end);
  return {
    start: start === undefined ? undefined : encodeKey(start),
    end: end === undefined ? undefined : encodeKey(end),
    // Reverse ranges swap the endpoint values, then apply these flags to the
    // ascending bounds. Their defaults are true.
    startExclusive: options.exclusiveStart ?? reverse,
    // Forward exact-key iteration always includes the end. Reverse iteration
    // keeps both endpoint flags at their reverse defaults or explicit values.
    endInclusive: !reverse && options.key !== undefined ? true : options.inclusiveEnd ?? reverse,
    reverse,
  };
}

function inBounds(key: Buffer, bounds: Bounds): boolean {
  if (bounds.start) {
    const cmp = key.compare(bounds.start);
    if (cmp < 0 || (cmp === 0 && bounds.startExclusive)) return false;
  }
  if (bounds.end) {
    const cmp = key.compare(bounds.end);
    if (cmp > 0 || (cmp === 0 && !bounds.endInclusive)) return false;
  }
  return true;
}

/** Physical adapter for the indexer's ordered-binary keys and MessagePack values. */
export class KasumiStorage implements RepositoryStorage {
  private open = true;
  private fenceReported = false;
  /** Why this handle stopped vouching for writes: the fence's native error, or that it was closed. */
  private stopReason = 'the handle is closed';
  onFence?: (fence: KasumiFence) => void;
  private writer: Promise<void> = Promise.resolve();
  private readonly encoder = new Encoder({ copyBuffers: true });
  /** The destination of `getInto`; never handed out, and the decoder copies every binary field out of it. */
  private readonly point = Buffer.allocUnsafeSlow(POINT_BUFFER_BYTES);
  private constructor(private readonly native: KasumiReadHandle | KasumiWriteHandle, readonly readOnly: boolean,
    /** How this handle's commits become durable; a read-only handle never commits. */
    readonly durability: KasumiDurability = { mode: 'commit' }) {}

  /**
   * Opening an existing migrated directory fails closed on a missing or incompatible store. Without `options` every
   * commit is durable when it returns and a damaged WAL is refused; anything else is an explicit choice of the
   * caller and needs a binding that provides it.
   */
  static openExisting(directory: string | undefined, addon: string | KasumiBinding | undefined,
    options: KasumiWriterOptions = {}): KasumiStorage {
    const binding = typeof addon === 'object' ? addon : loadKasumiBinding(addon);
    if (!directory || !isAbsolute(directory)) throw new Error('KASUMI_PATH must be absolute');
    const native = nativeWriterOptions(binding, options);
    const handle = native ? binding.LiveDatabase.open(directory, native) : binding.LiveDatabase.open(directory);
    if (useStatsMerges(binding, options)) {
      try {
        handle.enableBackgroundMerges!();
      } catch (error) {
        try { handle.close(); } catch (closeError) {
          throw new AggregateError([error, closeError], 'Kasumi background merge setup and close failed');
        }
        throw error;
      }
    }
    if (native?.durability !== 'interval') return new KasumiStorage(handle, false);
    if (typeof handle.sync !== 'function' || typeof handle.durableSequence !== 'function') {
      handle.close();
      throw new Error('KASUMI_DURABILITY=interval needs a kasumi-live-node build with sync() and durableSequence()');
    }
    return new KasumiStorage(handle, false, { mode: 'interval', syncIntervalMs: native.syncIntervalMs! });
  }

  /**
   * Throws exactly as `openExisting` would for these options and this binding, without opening anything, so a caller
   * can refuse an unsupported option before it creates a database.
   */
  static checkWriterOptions(addon: string | KasumiBinding | undefined, options: KasumiWriterOptions = {}): void {
    nativeWriterOptions(typeof addon === 'object' ? addon : loadKasumiBinding(addon), options);
  }

  /**
   * Opens a stopped database or a copy without writing anything. Kasumi takes a shared directory lock that
   * excludes a writer for this handle's lifetime; the view is fixed at `throughSequence` or the last complete frame.
   * A read-only handle never commits, synchronizes or recovers a WAL, so it takes no durability or recovery option.
   */
  static openReadOnly(directory: string | undefined, addon: string | KasumiBinding | undefined,
    options: KasumiReadOnlyOptions = {}): KasumiStorage {
    const binding = typeof addon === 'object' ? addon : loadKasumiBinding(addon);
    if (!directory || !isAbsolute(directory)) throw new Error('KASUMI_PATH must be absolute');
    const readOnly = binding.ReadOnlyLiveDatabase;
    if (typeof readOnly?.open !== 'function') {
      throw new Error('KASUMI_NATIVE_MODULE does not provide ReadOnlyLiveDatabase; build kasumi-live-node with read-only support');
    }
    const cacheBytes = options.cacheBytes ?? 0;
    if (!Number.isSafeInteger(cacheBytes) || cacheBytes < 0) throw new Error('Kasumi read cache bytes must be a non-negative integer');
    if (cacheBytes > 0 && !opensWithOption((path, probe) => readOnly.open(path, probe), 'cacheBytes')) {
      throw new Error('KASUMI_READ_CACHE_BYTES needs a kasumi-live-node build with a read-only point-read cache');
    }
    const native = readOnly.open(directory, {
      ...(options.throughSequence === undefined ? {} : { throughSequence: options.throughSequence }),
      ...(options.allowIncompleteTail ? { allowIncompleteTail: true } : {}),
      ...(cacheBytes > 0 ? { cacheBytes } : {}),
    });
    return new KasumiStorage(native, true);
  }

  /**
   * False once the handle is closed or fenced. A per-commit writer learns of a failed synchronization from the
   * commit that made it. With interval durability the failure happens on Kasumi's background thread and fences the
   * handle with no call in flight, so this asks the handle.
   */
  isOpen(): boolean {
    if (this.open && this.durability.mode === 'interval') {
      const error = this.probeFence();
      if (error) this.fence('a background synchronization failed', undefined, error);
    }
    return this.open;
  }

  /**
   * Marks the handle unusable and, once, logs how far it had committed and how far its addon reported durable: after
   * a failed synchronization the commits above that may exist only in the page cache, where a reopen would read them
   * back as if they were durable. `known` carries sequences read before a close that has since made them unreadable.
   */
  private fence(cause: string, known?: { sequence: string; durable: string }, error?: unknown): void {
    this.open = false;
    if (this.fenceReported) return;
    this.fenceReported = true;
    this.stopReason = error instanceof Error ? `${cause}: ${error.message}` : cause;
    let sequence = known?.sequence ?? 'unknown', durable = known?.durable ?? 'unknown';
    if (!known) {
      try { sequence = String(this.native.sequence()); } catch { /* closed */ }
      try { durable = String(this.durableSequence()); } catch { /* closed */ }
    }
    console.error(`Kasumi writer fenced (${cause}) at commit sequence ${sequence}; the addon reported it durable through ${
      durable}. Commits above that may not be on stable storage; see README "Kasumi write durability" before reopening`);
    try { this.onFence?.({ cause, sequence, durable }); } catch (error) { console.error('Kasumi fence handler failed', error); }
  }

  /** A fenced or closed native handle refuses every read with a fence error; another read error is not a fence. */
  private probeFence(): Error | undefined {
    try { this.native.get(Buffer.alloc(0)); } catch (error) { if (isFenceError(error)) return error as Error; }
    return undefined;
  }

  /** A writer's read that failed because the writer is fenced fences this handle too, wherever it was seen. */
  private readFailed(error: unknown): never {
    if (!this.readOnly && this.open && isFenceError(error)) this.fence('a read found the writer fenced', undefined, error);
    throw error;
  }

  /**
   * Releases the directory lock. Kasumi first makes every acknowledged commit durable; when that fails, or the
   * handle was fenced, it closes all the same and the error is thrown from here. A writer's sequences are read first:
   * a failure that shows up only here is logged with them, and a closed handle can no longer report them.
   */
  close(): void {
    let known: { sequence: string; durable: string } | undefined;
    if (!this.readOnly && this.open) {
      try { known = { sequence: String(this.native.sequence()), durable: String(this.durableSequence()) }; } catch { /* fenced */ }
    }
    try {
      // An interval writer synchronizes before it closes, while it still holds the writer lock, so that a failure is
      // fenced (and its marker written) before any other writer could open the directory.
      let failure: unknown;
      if (known && this.durability.mode === 'interval') {
        // The handle still reports its sequences here, and a background synchronization may have advanced them.
        try { (this.native as KasumiWriteHandle).sync!(); } catch (error) { failure = error; this.fence('the closing synchronization failed', undefined, error); }
      }
      this.native.close();
      if (failure !== undefined) throw failure;
    } catch (error) {
      if (!this.readOnly) this.fence('the closing synchronization failed', known, error);
      throw error;
    } finally { this.open = false; }
  }

  /** The commit sequence this handle observes; fixed for a read-only handle. */
  sequence(): bigint { return this.native.sequence(); }

  /**
   * The last sequence the addon reports durable against power loss: its own answer when it has one (with per-commit
   * durability it equals `sequence()`), otherwise every commit, which a per-commit binding guarantees. It is the
   * addon's report, not a proof: the first unreleased build measured (addon 9f6ed075…) can advance it past a failed
   * write-back.
   */
  durableSequence(): bigint {
    const native = this.native as KasumiWriteHandle;
    return !this.readOnly && typeof native.durableSequence === 'function' ? native.durableSequence() : native.sequence();
  }

  getSync(key: StorageKey): unknown { return this.read(encodeKey(key)); }

  /**
   * One stored value, decoded, or undefined. `getInto` copies the value into a reused buffer, which spares the
   * Buffer that `get` allocates for every call; it is decoded in place exactly as a page row is. An empty value, one
   * that does not fit, and a binding without `getInto` take the allocating read.
   */
  private read(key: Buffer): unknown {
    const native = this.native;
    let length: number | null | undefined, value: Buffer | null | undefined;
    try {
      if (typeof native.getInto === 'function') length = native.getInto(key, this.point);
      if (length === null) return undefined;
      // A view of exactly the stored bytes: the decoder can see nothing past them, not even through its DataView.
      if (length !== undefined && length > 0 && length <= this.point.length) return reader.unpack(this.point.subarray(0, length));
      value = native.get(key);
    } catch (error) { return this.readFailed(error); }
    return value === null ? undefined : unpack(value);
  }

  private page(options: KasumiRange): Buffer {
    const packed = this.native.rangePacked;
    try {
      return packed ? packed.call(this.native, options) : packRows(this.native.range(options));
    } catch (error) { return this.readFailed(error); }
  }

  /**
   * Live rows in bounds, in order. Pages start at `pageSize` (so a small limit reads little), double after every
   * full page up to the native maximum, and never exceed `budget` rows in total unless the caller keeps reading.
   */
  private *rows(bounds: Bounds, pageSize: number, budget = Infinity): Generator<PageCursor> {
    const options = { ...bounds };
    if (options.start && options.end && (options.start.compare(options.end) > 0 ||
        (options.start.equals(options.end) && (options.startExclusive || !options.endInclusive)))) return;
    const sequence = this.native.sequence();
    let ceiling = MAX_PAGE_SIZE, fetched = 0, yielded = 0;
    const cursor: PageCursor = { page: Buffer.alloc(0), keyStart: 0, keyEnd: 0, valueStart: 0, valueEnd: 0 };
    for (;;) {
      if (this.native.sequence() !== sequence) throw new Error('Kasumi range changed during iteration');
      let page: Buffer;
      for (;;) {
        try {
          page = this.page({ ...options, limit: pageSize });
          break;
        } catch (error) {
          if (pageSize === 1 || !(error instanceof Error) || !error.message.includes('range exceeds 64 MiB')) throw error;
          pageSize = ceiling = Math.max(1, Math.floor(pageSize / 2));
        }
      }
      let rows = 0;
      cursor.page = page;
      for (let at = 0; at < page.length; rows++) {
        // As often as with 128-row pages: a commit while the caller is iterating fails the read.
        if (yielded > 0 && yielded % PAGE_SIZE === 0 && this.native.sequence() !== sequence) {
          throw new Error('Kasumi range changed during iteration');
        }
        cursor.keyStart = at + 4;
        cursor.keyEnd = at = cursor.keyStart + page.readUInt32BE(at);
        cursor.valueStart = at + 4;
        cursor.valueEnd = at = cursor.valueStart + page.readUInt32BE(at);
        yielded++;
        yield cursor;
      }
      if (rows < pageSize) return;
      fetched += rows;
      // A copy, so the next page's bound does not keep this page alive.
      const last = Buffer.from(page.subarray(cursor.keyStart, cursor.keyEnd));
      if (options.reverse) { options.end = last; options.endInclusive = false; }
      else { options.start = last; options.startExclusive = true; }
      pageSize = Math.max(1, Math.min(pageSize * 2, ceiling, budget - fetched));
    }
  }

  private *range(options: StorageRangeOptions, changes?: ReadonlyMap<string, KasumiMutation>): Generator<StorageEntry> {
    const bounds = boundsFor(options);
    const limit = options.limit ?? Infinity;
    if (limit !== Infinity && (!Number.isSafeInteger(limit) || limit < 0)) throw new Error('Invalid Kasumi range limit');
    if (!limit) return;
    // Capture pending values for this iterator. Mutations staged while it is consumed
    // apply to the next range/point read, never to rows already being traversed.
    const pending = changes ? [...changes.values()].filter(op => inBounds(op.key, bounds))
      .sort((a, b) => (bounds.reverse ? b.key.compare(a.key) : a.key.compare(b.key))) : [];
    // Each yielded row consumes at most one source row and each pending entry shadows at most one.
    const source = this.rows(bounds, Math.min(PAGE_SIZE, limit), limit + pending.length);
    let item = source.next(), at = 0, count = 0;
    try {
      while (!item.done || at < pending.length) {
        const candidate = pending[at];
        const cursor = item.done ? null : item.value;
        const order = !cursor || !candidate ? 0
          : candidate.key.compare(cursor.page, cursor.keyStart, cursor.keyEnd) * (bounds.reverse ? -1 : 1);
        const takePending = !!candidate && (!cursor || order <= 0);
        const advanceSource = !!cursor && (!takePending || order === 0);
        if (takePending && candidate) {
          at++;
          if (candidate.value !== undefined) {
            const key = fromBufferKey(candidate.key) as StorageKey;
            yield options.values === false ? {key} : {key, value:unpack(candidate.value)};
            if (++count === limit) return;
          }
        } else if (cursor) {
          // The cursor is only read before the source advances.
          const key = decodePageKey(cursor.page, cursor.keyStart, cursor.keyEnd);
          yield options.values === false ? {key}
            : {key, value: reader.unpack(cursor.page, { start: cursor.valueStart, end: cursor.valueEnd })};
          if (++count === limit) return;
        } else break;
        // Yield before advancing so a limit:1 query never loads a second page.
        if (advanceSource) item = source.next();
      }
    } finally {
      if (options.values !== false) reader.unpack(RELEASE_PAGE);
    }
  }

  getRange(options: StorageRangeOptions = {}): Iterable<StorageEntry> { return this.range(options); }
  /** Counts without decoding keys or values; the same rows `getRange` would yield. */
  getKeysCount(options: StorageRangeOptions = {}): number {
    const bounds = boundsFor(options);
    const limit = options.limit ?? Infinity;
    if (limit !== Infinity && (!Number.isSafeInteger(limit) || limit < 0)) throw new Error('Invalid Kasumi range limit');
    let count = 0;
    if (!limit) return count;
    for (const _ of this.rows(bounds, Math.min(PAGE_SIZE, limit), limit)) if (++count === limit) break;
    return count;
  }
  /**
   * Waits for queued commits and returns once the binding reports every one of them durable. With per-commit
   * durability each already was when it returned; with interval durability this synchronizes now instead of waiting
   * for the interval. A failed synchronization fences the handle: nothing after it counts as durable, and the
   * database must not be reopened before the page cache no longer holds the failed writes (README, "Kasumi write
   * durability"). These are the binding's contract; this adapter cannot check them.
   */
  async flush(): Promise<void> {
    await this.writer;
    if (this.durability.mode !== 'interval') {
      // A writer fenced by a failed commit (or closed) vouches for nothing; the queue above swallowed that rejection.
      // An interval writer's sync() below reports its own failure.
      if (!this.readOnly && !this.isOpen()) {
        throw new Error(`Kasumi writer is fenced or closed (${this.stopReason}): nothing after it counts as durable`);
      }
      return;
    }
    if (!this.open) throw new Error(`Kasumi writer is fenced or closed (${this.stopReason}): nothing after it counts as durable`);
    try {
      (this.native as KasumiWriteHandle).sync!();
    } catch (error) {
      // A closed or fenced handle cannot vouch for anything it acknowledged.
      if (this.open) this.fence('a synchronization failed in flush()', undefined, error);
      throw error;
    }
  }

  async put(key: StorageKey, value: unknown): Promise<void> {
    await this.transaction(tx => tx.put(key, value));
  }

  transaction<T>(callback: (view: StorageMutationView) => Promise<T>): Promise<T> {
    if (this.readOnly) return Promise.reject(new Error('Kasumi storage is read-only'));
    const native = this.native as KasumiWriteHandle;
    const execute = async (): Promise<T> => {
      const changes = new Map<string, KasumiMutation>();
      let bytes = 0, active = true;
      const check = () => { if (!active) throw new Error('Kasumi transaction has ended'); };
      const stage = (key: StorageKey, value?: Buffer): void => {
        check();
        const encoded = encodeKey(key), id = encoded.toString('hex'), old = changes.get(id);
        const nextBytes = bytes + encoded.length + (value?.length ?? 0) - (old ? old.key.length + (old.value?.length ?? 0) : 0);
        if (encoded.length > MAX_KEY_BYTES || (value?.length ?? 0) > MAX_VALUE_BYTES ||
            nextBytes > MAX_BATCH_BYTES || (!old && changes.size >= MAX_OPERATIONS)) {
          throw new RangeError('Kasumi transaction exceeds native key/value or atomic batch limits');
        }
        bytes = nextBytes;
        changes.set(id, value === undefined ? {key: encoded} : {key: encoded, value});
      };
      try {
        const result = await callback({
          getSync: key => {
            check();
            const raw = encodeKey(key), item = changes.get(raw.toString('hex'));
            if (!item) return this.read(raw);
            return item.value === undefined ? undefined : unpack(item.value);
          },
          getRange: (options = {}) => { check(); return this.range(options, changes); },
          put: async (key, value) => {
            // The original RocksDB binding's reusable MessagePack record encoding; stored values keep these bytes.
            const data = this.encoder.encode(value, 1536) as Buffer & { start: number; end: number };
            stage(key, Buffer.from(data.subarray(data.start, data.end)));
          },
          remove: async key => stage(key),
        });
        if (changes.size) {
          // Once this handle has declared a fence, nothing more is acknowledged, whatever the native handle allows.
          if (!this.open) throw new Error(`Kasumi writer is fenced or closed (${this.stopReason}): the commit was not made`);
          const batch = [...changes.values()];
          const started = performance.now();
          try {
            native.commit(batch);
          } catch (error) {
            // An I/O error after an uncertain WAL write fences the native handle.
            // Validation failures leave it usable; an affected writer must surface unhealthy.
            if (isFenceError(error) || this.probeFence()) this.fence('a commit failed', undefined, error);
            throw error;
          } finally {
            metrics.observe('indexer_kasumi_native_commit_duration_seconds', {}, (performance.now() - started) / 1_000);
          }
        }
        return result;
      } finally { active = false; }
    };
    const next = this.writer.then(execute);
    this.writer = next.then(() => undefined, () => undefined);
    return next;
  }
}
