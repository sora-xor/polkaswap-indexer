// The only module that touches the read-only Kasumi binding. Tests substitute an in-memory implementation of the
// same contract (test/fake-kasumi.cjs); production passes the real addon with --addon.
//
// Contract (kasumi-readonly-node, claude/live-node-read-only-20261127):
//   const { ReadOnlyLiveDatabase } = require(<absolute addon path>)
//   ReadOnlyLiveDatabase.open(path, { throughSequence?: bigint, allowIncompleteTail?: boolean })
//   .sequence(): bigint   .sequenceBounds(): { checkpoint: bigint, last: bigint }
//   .get(key: Buffer): Buffer | null
//   .rangePacked({ limit, start?, end?, startExclusive?, endInclusive?, reverse? }): Buffer
//       rows of u32be keyLen, key, u32be valueLen, value; at most 4,096 rows and 64 MiB per page
//   .close()
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';

const require = createRequire(import.meta.url);
export const MAX_PAGE_ROWS = 4_096;
const MANIFEST_MAGICS = new Set(['KSLIVE03', 'KSLIVE04']);

/** Read a whole regular file without following a final symlink, refusing one that changes while it is read. */
export function readFileStable(path, maxBytes = 64 << 20) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(fd);
    if (!before.isFile()) throw new Error(`${path} is not a regular file`);
    if (before.size > maxBytes) throw new Error(`${path} exceeds ${maxBytes} bytes`);
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count <= 0) throw new Error(`${path} was truncated while it was read`);
      offset += count;
    }
    const after = fstatSync(fd);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw new Error(`${path} changed while it was read`);
    return bytes;
  } finally { closeSync(fd); }
}

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const fileSha256 = (path) => sha256(readFileStable(path, 1 << 30));

/**
 * The MANIFEST header the controller's clone.py pins: 'KSLIVE03' (or 'KSLIVE04' with Zstandard blocks), u64le run
 * count (0 for a database that has never checkpointed), u64le manifest sequence, 16-byte database id, u64le write
 * buffer budget, then 48-byte run entries (u64le tier, u64le sequence, 32-byte digest) and a SHA-256 trailer over
 * everything before it. The binding authenticates the rest; this is only the identity the receipt records.
 */
export function readManifest(directory) {
  const bytes = readFileStable(join(directory, 'MANIFEST'), 1 << 20);
  const magic = bytes.subarray(0, 8).toString('latin1');
  if (bytes.length < 48 + 32 || !MANIFEST_MAGICS.has(magic)) throw new Error(`${directory}/MANIFEST is not a KSLIVE03/KSLIVE04 manifest`);
  if (!bytes.subarray(bytes.length - 32).equals(createHash('sha256').update(bytes.subarray(0, bytes.length - 32)).digest())) {
    throw new Error(`${directory}/MANIFEST checksum mismatch`);
  }
  const count = bytes.readBigUInt64LE(8), sequence = bytes.readBigUInt64LE(16);
  if (count > 64n || bytes.length !== 48 + Number(count) * 48 + 32) throw new Error(`${directory}/MANIFEST has an invalid run table`);
  const runs = [];
  for (let index = 0; index < Number(count); index += 1) {
    const offset = 48 + index * 48;
    runs.push({ tier: bytes.readBigUInt64LE(offset).toString(), sequence: bytes.readBigUInt64LE(offset + 8).toString() });
  }
  return { magic, databaseId: bytes.subarray(24, 40).toString('hex'), manifestSequence: sequence.toString(),
    writeBufferBytes: bytes.readBigUInt64LE(40).toString(), runs, sha256: sha256(bytes) };
}

/**
 * The reviewed read-only Kasumi binding (kasumi-readonly-node, branch claude/live-node-read-only-20261127): the only
 * native addons the comparison loads, by the SHA-256 of each platform's build of that commit.
 */
export const READ_ONLY_BINDING = Object.freeze({
  commit: '163b75b2c858c4e48530b92f62f1a98440acd240',
  sha256: Object.freeze({
    'linux-x64-gnu': 'b15f22b0850f6fd293ce9fd739dc7ed547154584843b896ce09f4377b6193f85',
    'linux-arm64-gnu': 'd382abab8beee12160b1edab69cde7e091e736763d9237f72a15ff82b97e4b0d',
    'darwin-arm64': 'f3c43332cf27d8b68ea8b7d3b118774e00f7da85786a6f964604a5a469663e00',
  }),
});

let testReaders = false;
/**
 * Tests only: admit the tests' JavaScript stand-ins for the binding (test/compare-test-readers.mjs calls this before the
 * CLI). The shipped CLI never does, so it loads nothing but a reviewed native build.
 */
export function admitTestReaders() { testReaders = true; }

/** Load the read-only binding. The returned digest binds the receipt to the exact addon bytes. */
export function loadReadOnlyAddon(addonPath) {
  if (!addonPath || !isAbsolute(addonPath)) throw new Error('--addon must be an absolute path to the read-only Kasumi addon');
  if (!addonPath.endsWith('.node') && !testReaders) throw new Error('--addon must be a native .node addon');
  const digest = fileSha256(addonPath);
  const platform = Object.entries(READ_ONLY_BINDING.sha256).find(([, sha]) => sha === digest)?.[0] ?? null;
  if (addonPath.endsWith('.node') && !platform) {
    throw new Error(`${addonPath} (SHA-256 ${digest}) is not a reviewed build of the read-only binding ${READ_ONLY_BINDING.commit}`);
  }
  const loaded = require(addonPath);
  const ReadOnlyLiveDatabase = loaded?.ReadOnlyLiveDatabase;
  if (typeof ReadOnlyLiveDatabase?.open !== 'function') throw new Error(`${addonPath} does not export ReadOnlyLiveDatabase.open`);
  return { ReadOnlyLiveDatabase, path: addonPath, sha256: digest, native: addonPath.endsWith('.node'),
    binding: platform ? { commit: READ_ONLY_BINDING.commit, platform } : null };
}

/** Parse one rangePacked page into row views over the stable page buffer. */
export function parsePackedPage(page) {
  const rows = [];
  let offset = 0;
  while (offset < page.length) {
    if (offset + 4 > page.length) throw new Error('Truncated packed key length');
    const keyLength = page.readUInt32BE(offset); offset += 4;
    if (offset + keyLength + 4 > page.length) throw new Error('Truncated packed key');
    const key = page.subarray(offset, offset + keyLength); offset += keyLength;
    const valueLength = page.readUInt32BE(offset); offset += 4;
    if (offset + valueLength > page.length) throw new Error('Truncated packed value');
    rows.push({ key, value: page.subarray(offset, offset + valueLength) });
    offset += valueLength;
  }
  return rows;
}

export class KasumiReader {
  constructor(native, label, options) {
    this.native = native;
    this.label = label;
    this.options = options;
    this.closed = false;
    this.pagesRead = 0;
    this.bytesRead = 0;
    this.rowsRead = 0;
  }

  static open(addon, directory, label, options = {}) {
    const native = addon.ReadOnlyLiveDatabase.open(directory, {
      ...(options.throughSequence === undefined ? {} : { throughSequence: BigInt(options.throughSequence) }),
      ...(options.allowIncompleteTail ? { allowIncompleteTail: true } : {}),
    });
    return new KasumiReader(native, label, options);
  }

  sequence() { return BigInt(this.native.sequence()); }

  sequenceBounds() {
    const bounds = this.native.sequenceBounds();
    return { checkpoint: BigInt(bounds.checkpoint), last: BigInt(bounds.last) };
  }

  /** A failed native read stops the comparison with its own code (`read`); it is never a verdict about a row. */
  readFailure(error) {
    return Object.assign(new Error(`${this.label}: ${error instanceof Error ? error.message : String(error)}`), { code: 'read' });
  }

  get(key) {
    let value;
    try { value = this.native.get(key); } catch (error) { throw this.readFailure(error); }
    return value === null || value === undefined ? null : value;
  }

  page(options) {
    let limit = options.limit ?? MAX_PAGE_ROWS;
    for (;;) {
      try {
        const page = this.native.rangePacked({ ...options, limit });
        this.pagesRead += 1;
        this.bytesRead += page.length;
        return { rows: parsePackedPage(page), limit };
      } catch (error) {
        // A page above 64 MiB of keys and values throws; retry the same position with fewer rows.
        if (limit === 1 || !(error instanceof Error) || !/64 MiB/.test(error.message)) throw this.readFailure(error);
        limit = Math.max(1, Math.floor(limit / 2));
      }
    }
  }

  /** Every row in ascending key order, optionally within [start, end); keys are checked to be strictly increasing. */
  *scan({ start, end, endInclusive = false } = {}) {
    let options = { ...(start ? { start } : {}), ...(end ? { end, endInclusive } : {}) };
    let previous = null;
    for (;;) {
      const { rows, limit } = this.page({ ...options, limit: MAX_PAGE_ROWS });
      for (const row of rows) {
        if (previous && Buffer.compare(previous, row.key) >= 0) throw Object.assign(new Error(`${this.label}: keys are not strictly ascending`), { code: 'key-order' });
        previous = row.key;
        this.rowsRead += 1;
        yield row;
      }
      if (rows.length < limit) return;
      options = { ...options, start: previous, startExclusive: true };
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.native.close();
  }
}
