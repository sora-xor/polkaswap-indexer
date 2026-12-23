'use strict';
// In-memory stand-in for the Kasumi Node bindings, for tests only. It exports both contracts:
//   LiveDatabase           the writer handle KasumiStorage opens (create/open/get/range/rangePacked/commit/sequence/checkpoint/close)
//   ReadOnlyLiveDatabase   the read-only handle the comparison tool opens (open(path, { throughSequence, allowIncompleteTail }))
// The directory layout mirrors the real one closely enough for the tool's MANIFEST reader and clone tests:
// a KSLIVE03 MANIFEST (count, sequence, 16-byte id, run table, SHA-256 trailer), one immutable run per checkpoint and
// a WAL of one checksummed frame per commit. A WAL may end inside a frame, as a copy of a running writer can.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MAGIC = Buffer.from('KSLIVE03');
const RUN_MAGIC = Buffer.from('FAKERUN1');
const MAX_ROWS = 4096;
const MAX_PAGE_BYTES = 64 << 20;
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest();

const compare = (left, right) => Buffer.compare(left, right);
function lowerBound(rows, key) {
  let low = 0, high = rows.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (compare(rows[middle].key, key) < 0) low = middle + 1; else high = middle;
  }
  return low;
}

class Store {
  constructor() { this.rows = []; }
  get(key) {
    const index = lowerBound(this.rows, key);
    const row = this.rows[index];
    return row && compare(row.key, key) === 0 ? row.value : null;
  }
  put(key, value) {
    const index = lowerBound(this.rows, key);
    const row = this.rows[index];
    if (row && compare(row.key, key) === 0) row.value = value;
    else this.rows.splice(index, 0, { key, value });
  }
  remove(key) {
    const index = lowerBound(this.rows, key);
    const row = this.rows[index];
    if (row && compare(row.key, key) === 0) this.rows.splice(index, 1);
  }
  range(options) {
    const limit = options.limit;
    if (!Number.isInteger(limit) || limit < 0 || limit > MAX_ROWS) throw new RangeError('range limit must be an integer from 0 through 4,096');
    const { start, end } = options;
    const startExclusive = options.startExclusive === true, endInclusive = options.endInclusive === true;
    const inStart = (key) => !start || compare(key, start) > 0 || (!startExclusive && compare(key, start) === 0);
    const inEnd = (key) => !end || compare(key, end) < 0 || (endInclusive && compare(key, end) === 0);
    const out = [];
    let bytes = 0;
    if (options.reverse) {
      let index = end ? lowerBound(this.rows, end) : this.rows.length;
      if (end && endInclusive && this.rows[index] && compare(this.rows[index].key, end) === 0) index += 1;
      for (index -= 1; index >= 0 && out.length < limit; index -= 1) {
        const row = this.rows[index];
        if (!inStart(row.key)) break;
        if (!inEnd(row.key)) continue;
        bytes += row.key.length + row.value.length + 8;
        if (bytes > MAX_PAGE_BYTES) throw new RangeError('range exceeds 64 MiB');
        out.push({ key: Buffer.from(row.key), value: Buffer.from(row.value) });
      }
    } else {
      for (let index = start ? lowerBound(this.rows, start) : 0; index < this.rows.length && out.length < limit; index += 1) {
        const row = this.rows[index];
        if (!inStart(row.key)) continue;
        if (!inEnd(row.key)) break;
        bytes += row.key.length + row.value.length + 8;
        if (bytes > MAX_PAGE_BYTES) throw new RangeError('range exceeds 64 MiB');
        out.push({ key: Buffer.from(row.key), value: Buffer.from(row.value) });
      }
    }
    return out;
  }
}

function pack(rows) {
  const chunks = [];
  for (const { key, value } of rows) {
    const keyLength = Buffer.alloc(4), valueLength = Buffer.alloc(4);
    keyLength.writeUInt32BE(key.length); valueLength.writeUInt32BE(value.length);
    chunks.push(keyLength, key, valueLength, value);
  }
  return Buffer.concat(chunks);
}

const runName = (uid, sequence) => `.kasumi-${uid}-run-${sequence}-0`;
const walName = (uid, sequence) => `.kasumi-${uid}-wal-${sequence}-0`;

function writeManifest(directory, uid, sequence) {
  const body = Buffer.alloc(96);
  MAGIC.copy(body, 0);
  body.writeBigUInt64LE(1n, 8);
  body.writeBigUInt64LE(BigInt(sequence), 16);
  Buffer.from(uid, 'hex').copy(body, 24);
  body.writeBigUInt64LE(0n, 48);
  body.writeBigUInt64LE(BigInt(sequence), 56);
  const temporary = path.join(directory, 'MANIFEST.tmp');
  fs.writeFileSync(temporary, Buffer.concat([body, sha256(body)]));
  fs.renameSync(temporary, path.join(directory, 'MANIFEST'));
}

function readManifest(directory) {
  const bytes = fs.readFileSync(path.join(directory, 'MANIFEST'));
  if (!bytes.subarray(0, 8).equals(MAGIC) || !bytes.subarray(bytes.length - 32).equals(sha256(bytes.subarray(0, bytes.length - 32)))) {
    throw new Error('corrupt MANIFEST');
  }
  return { uid: bytes.subarray(24, 40).toString('hex'), sequence: Number(bytes.readBigUInt64LE(16)) };
}

function writeRun(file, rows) {
  const chunks = [RUN_MAGIC];
  const count = Buffer.alloc(4); count.writeUInt32LE(rows.length); chunks.push(count, pack(rows));
  const body = Buffer.concat(chunks);
  fs.writeFileSync(file, Buffer.concat([body, sha256(body)]), { flag: 'wx' });
}

function readRun(file, store) {
  const bytes = fs.readFileSync(file);
  const body = bytes.subarray(0, bytes.length - 32);
  if (!body.subarray(0, 8).equals(RUN_MAGIC) || !bytes.subarray(bytes.length - 32).equals(sha256(body))) throw new Error('corrupt run');
  let offset = 12;
  const count = body.readUInt32LE(8);
  for (let index = 0; index < count; index += 1) {
    const keyLength = body.readUInt32BE(offset); offset += 4;
    const key = Buffer.from(body.subarray(offset, offset + keyLength)); offset += keyLength;
    const valueLength = body.readUInt32BE(offset); offset += 4;
    const value = Buffer.from(body.subarray(offset, offset + valueLength)); offset += valueLength;
    store.rows.push({ key, value });
  }
}

function encodeFrame(sequence, operations) {
  const parts = [];
  const header = Buffer.alloc(12); header.writeBigUInt64LE(BigInt(sequence), 0); header.writeUInt32LE(operations.length, 8);
  parts.push(header);
  for (const operation of operations) {
    const key = Buffer.from(operation.key);
    const value = operation.value === undefined || operation.value === null ? null : Buffer.from(operation.value);
    const head = Buffer.alloc(5); head.writeUInt8(value ? 1 : 0, 0); head.writeUInt32LE(key.length, 1);
    parts.push(head, key);
    if (value) { const length = Buffer.alloc(4); length.writeUInt32LE(value.length); parts.push(length, value); }
  }
  const body = Buffer.concat(parts);
  const length = Buffer.alloc(4); length.writeUInt32LE(body.length);
  return Buffer.concat([length, body, sha256(body)]);
}

/** Frames of a WAL: complete frames, and whether the file ends inside one. A complete damaged frame always fails. */
function readFrames(bytes, checkpoint) {
  const frames = [];
  let offset = 0, expected = checkpoint + 1, incomplete = false;
  while (offset < bytes.length) {
    if (offset + 4 > bytes.length) { incomplete = true; break; }
    const length = bytes.readUInt32LE(offset);
    if (offset + 4 + length + 32 > bytes.length) { incomplete = true; break; }
    const body = bytes.subarray(offset + 4, offset + 4 + length);
    if (!bytes.subarray(offset + 4 + length, offset + 4 + length + 32).equals(sha256(body))) throw new Error('damaged WAL frame');
    const sequence = Number(body.readBigUInt64LE(0));
    if (sequence !== expected) throw new Error(`WAL sequence ${sequence} where ${expected} was expected`);
    const count = body.readUInt32LE(8);
    const operations = [];
    let at = 12;
    for (let index = 0; index < count; index += 1) {
      const kind = body.readUInt8(at); const keyLength = body.readUInt32LE(at + 1); at += 5;
      const key = Buffer.from(body.subarray(at, at + keyLength)); at += keyLength;
      let value = null;
      if (kind === 1) { const valueLength = body.readUInt32LE(at); at += 4; value = Buffer.from(body.subarray(at, at + valueLength)); at += valueLength; }
      operations.push({ key, value });
    }
    frames.push({ sequence, operations, end: offset + 4 + length + 32 });
    offset += 4 + length + 32;
    expected += 1;
  }
  return { frames, incomplete, completeBytes: frames.length ? frames[frames.length - 1].end : 0 };
}

/** Above this many operations a commit is merged into the sorted rows in one pass instead of one insertion each. */
const MERGE_OPERATIONS = 256;
function apply(store, operations) {
  if (operations.length < MERGE_OPERATIONS) {
    for (const { key, value } of operations) {
      if (value === null || value === undefined) store.remove(key); else store.put(key, value);
    }
    return;
  }
  // The last operation on a key decides (a stable sort keeps the commit's order within one key).
  const ordered = operations.map((operation, index) => ({ ...operation, index })).sort((left, right) => compare(left.key, right.key) || left.index - right.index);
  const merged = [];
  let at = 0;
  for (let index = 0; index < ordered.length; index += 1) {
    if (index + 1 < ordered.length && compare(ordered[index + 1].key, ordered[index].key) === 0) continue;
    const { key, value } = ordered[index];
    while (at < store.rows.length && compare(store.rows[at].key, key) < 0) merged.push(store.rows[at++]);
    if (at < store.rows.length && compare(store.rows[at].key, key) === 0) at += 1;
    if (value !== null && value !== undefined) merged.push({ key, value });
  }
  while (at < store.rows.length) merged.push(store.rows[at++]);
  store.rows = merged;
}

function loadDirectory(directory) {
  const manifest = readManifest(directory);
  const store = new Store();
  readRun(path.join(directory, runName(manifest.uid, manifest.sequence)), store);
  const walPath = path.join(directory, walName(manifest.uid, manifest.sequence));
  return { manifest, store, walPath, wal: readFrames(fs.readFileSync(walPath), manifest.sequence) };
}

const budgetFile = (directory) => path.join(directory, '.fake-kasumi.json');

class LiveDatabase {
  static create(directory, bytes) {
    if (fs.existsSync(directory) && fs.readdirSync(directory).length) throw new Error('database directory is not empty');
    fs.mkdirSync(directory, { recursive: true });
    const uid = crypto.randomBytes(16).toString('hex');
    writeRun(path.join(directory, runName(uid, 0)), []);
    fs.writeFileSync(path.join(directory, walName(uid, 0)), Buffer.alloc(0));
    fs.writeFileSync(budgetFile(directory), JSON.stringify({ budget: bytes ?? 4 << 20 }));
    writeManifest(directory, uid, 0);
    return LiveDatabase.open(directory);
  }

  static open(directory) {
    const { manifest, store, walPath, wal } = loadDirectory(directory);
    for (const frame of wal.frames) apply(store, frame.operations);
    // A writer's recovery keeps the complete frames and drops a partial tail.
    if (wal.incomplete) fs.truncateSync(walPath, wal.completeBytes);
    let budget = 4 << 20;
    try { budget = JSON.parse(fs.readFileSync(budgetFile(directory), 'utf8')).budget; } catch { /* default */ }
    return new LiveDatabase(directory, manifest.uid, manifest.sequence, wal.frames.length ? wal.frames.at(-1).sequence : manifest.sequence,
      store, walPath, budget);
  }

  constructor(directory, uid, checkpointSequence, sequence, store, walPath, budget) {
    Object.assign(this, { directory, uid, checkpointSequence, currentSequence: sequence, store, walPath, budget, open: true });
    this.fd = fs.openSync(walPath, 'a');
    this.walBytes = fs.fstatSync(this.fd).size;
  }

  assertOpen() { if (!this.open) throw new Error('database is closed'); }
  get(key) { this.assertOpen(); const value = this.store.get(Buffer.from(key)); return value === null ? null : Buffer.from(value); }
  range(options) { this.assertOpen(); return this.store.range(options); }
  rangePacked(options) { this.assertOpen(); return pack(this.store.range(options)); }
  sequence() { this.assertOpen(); return BigInt(this.currentSequence); }

  commit(operations) {
    this.assertOpen();
    if (!Array.isArray(operations) || operations.length > 65_536) throw new RangeError('invalid batch');
    const sequence = this.currentSequence + 1;
    const frame = encodeFrame(sequence, operations);
    fs.writeSync(this.fd, frame);
    this.walBytes += frame.length;
    apply(this.store, operations.map((operation) => ({ key: Buffer.from(operation.key),
      value: operation.value === undefined || operation.value === null ? null : Buffer.from(operation.value) })));
    this.currentSequence = sequence;
    if (this.walBytes > this.budget) this.checkpoint();
    return BigInt(sequence);
  }

  checkpoint() {
    this.assertOpen();
    if (this.currentSequence === this.checkpointSequence) return;
    const previous = { run: runName(this.uid, this.checkpointSequence), wal: walName(this.uid, this.checkpointSequence) };
    writeRun(path.join(this.directory, runName(this.uid, this.currentSequence)), this.store.rows);
    fs.writeFileSync(path.join(this.directory, walName(this.uid, this.currentSequence)), Buffer.alloc(0));
    writeManifest(this.directory, this.uid, this.currentSequence);
    fs.closeSync(this.fd);
    fs.rmSync(path.join(this.directory, previous.run));
    fs.rmSync(path.join(this.directory, previous.wal));
    this.checkpointSequence = this.currentSequence;
    this.walPath = path.join(this.directory, walName(this.uid, this.currentSequence));
    this.fd = fs.openSync(this.walPath, 'a');
    this.walBytes = 0;
  }

  close() {
    if (!this.open) return;
    this.open = false;
    fs.closeSync(this.fd);
  }
}

class ReadOnlyLiveDatabase {
  static open(directory, options = {}) {
    const { manifest, store, wal } = loadDirectory(directory);
    if (wal.incomplete && options.allowIncompleteTail !== true) throw new Error('the WAL ends inside a frame');
    const last = wal.frames.length ? wal.frames.at(-1).sequence : manifest.sequence;
    const through = options.throughSequence === undefined ? last : Number(options.throughSequence);
    if (options.throughSequence !== undefined && typeof options.throughSequence !== 'bigint') throw new TypeError('throughSequence must be a bigint');
    if (through < manifest.sequence) throw new RangeError(`through_sequence ${through} is below the checkpoint sequence ${manifest.sequence}`);
    if (through > last) throw new RangeError(`through_sequence ${through} is beyond the last complete WAL sequence ${last}`);
    for (const frame of wal.frames) if (frame.sequence <= through) apply(store, frame.operations);
    return new ReadOnlyLiveDatabase(store, through, manifest.sequence, last);
  }

  constructor(store, sequence, checkpoint, last) { Object.assign(this, { store, at: sequence, checkpoint, last, open: true }); }
  assertOpen() { if (!this.open) throw new Error('database is closed'); }
  sequence() { this.assertOpen(); return BigInt(this.at); }
  sequenceBounds() { this.assertOpen(); return { checkpoint: BigInt(this.checkpoint), last: BigInt(this.last) }; }
  get(key) { this.assertOpen(); const value = this.store.get(Buffer.from(key)); return value === null ? null : Buffer.from(value); }
  range(options) { this.assertOpen(); return this.store.range(options); }
  rangePacked(options) { this.assertOpen(); return pack(this.store.range(options)); }
  close() { this.open = false; }
}

module.exports = { LiveDatabase, ReadOnlyLiveDatabase };
