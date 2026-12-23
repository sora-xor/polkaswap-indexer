import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip, createGunzip } from 'node:zlib';
import { appendBlocks, checkpoint, genesisHash, isHash } from './store.mjs';
import { rpc } from './reader.mjs';

export const prefixEnd = 28191817;
export const prefixHash = '0x7f7c253fa72f32e7b03f32bdc9ae456fd7174fb131b689be6d876006124129f0';
export const spanSize = 4096;
export const spanStart = (n) => Math.floor((n - 1) / spanSize) * spanSize + 1;
const digest = (data) => createHash('sha256').update(data).digest('hex');
const projection = createHash('sha256');
for (const path of ['./spans.mjs', './reader.mjs', './decode.mjs', './store.mjs', '../../src/runtime/sora-legacy-types.json'])
  projection.update(readFileSync(new URL(path, import.meta.url)));
const sourceHash = projection.digest('hex');

export function spanPaths(directory, first) {
  const base = join(directory, String(first).padStart(8, '0') + '.' + sourceHash.slice(0, 16));
  return { data: base + '.jsonl.gz', manifest: base + '.json' };
}

export async function exportSpan(directory, first, fetchChunk) {
  const through = Math.min(first + spanSize - 1, prefixEnd);
  const paths = spanPaths(directory, first);
  if (!Number.isSafeInteger(first) || first <= 0 || spanStart(first) !== first || through < first)
    throw Error('Invalid historical span');
  if (existsSync(paths.manifest)) {
    const old = JSON.parse(readFileSync(paths.manifest));
    if (old.projection === sourceHash && old.first === first && old.through === through &&
        existsSync(paths.data) && digest(readFileSync(paths.data)) === old.sha256) return old;
    throw Error('Conflicting finalized span at ' + first);
  }
  let parent, lastHash, rows = 0;
  const tmp = paths.data + '.' + process.pid + '.part';
  async function* lines() {
    for (let next = first; next <= through; next += 128) {
      for (const block of await fetchChunk(next, Math.min(128, through - next + 1))) {
        if (lastHash && block.parent !== lastHash) throw Error('Local archive span disconnected at ' + block.height);
        parent ??= block.parent;
        lastHash = block.hash;
        rows += block.rows.length;
        yield JSON.stringify(block) + '\n';
      }
    }
  }
  await pipeline(Readable.from(lines()), createGzip({ level: 1 }), createWriteStream(tmp, { mode: 0o640 }));
  const manifest = {
    schema: 1, genesis: genesisHash, projection: sourceHash, first, through, parent,
    lastHash, rows, sha256: digest(readFileSync(tmp)),
  };
  renameSync(tmp, paths.data);
  const marker = paths.manifest + '.' + process.pid + '.part';
  writeFileSync(marker, JSON.stringify(manifest) + '\n', { mode: 0o640 });
  renameSync(marker, paths.manifest);
  return manifest;
}

async function* blocks(buffer) {
  const unzip = Readable.from([buffer]).pipe(createGunzip());
  const lines = createInterface({ input: unzip, crlfDelay: Infinity });
  try {
    for await (const line of lines) yield JSON.parse(line);
  } finally {
    lines.close();
    unzip.destroy();
  }
}

// Only the operator can install spans in this private directory. Validate every
// block against Pi's own canonical height map before writing any of the span.
export async function importSpan(db, directory, next, target, checked, archive, local, liveBlock) {
  const first = spanStart(next);
  const paths = spanPaths(directory, first);
  if (!existsSync(paths.manifest)) return null;
  const m = JSON.parse(readFileSync(paths.manifest));
  const through = Math.min(first + spanSize - 1, prefixEnd);
  if (m.schema !== 1 || m.genesis !== genesisHash || m.projection !== sourceHash || m.first !== first ||
      m.through !== through || through > target || !isHash(m.parent) || !isHash(m.lastHash))
    throw Error('Unrecognized archive span at ' + first);
  // An unusually dense span can still be replayed using the bounded RPC path.
  if (statSync(paths.data).size > 128 * 1024 * 1024) return null;
  const buf = readFileSync(paths.data);
  if (digest(buf) !== m.sha256) throw Error('Archive span checksum mismatch at ' + first);
  const [anchor, parent] = await rpc(archive, [
    ['chain_getBlockHash', [through]], ['chain_getBlockHash', [first - 1]],
  ]);
  if (anchor !== m.lastHash || parent !== m.parent) throw Error('Archive span is off the canonical branch');
  const committed = checkpoint(db);
  let height = first - 1, hash = m.parent, rowCount = 0, pending = [], inspected;
  async function checkHashes() {
    const hashes = await rpc(local, pending.map((b) => ['chain_getBlockHash', [b.height]]));
    if (hashes.some((h, i) => pending[i].hash !== h)) throw Error('Archive span disagrees with Pi at ' + pending[0].height);
    pending = [];
  }
  for await (const b of blocks(buf)) {
    if (b.height !== ++height || b.height > through || b.parent !== hash || !isHash(b.hash) ||
        !Array.isArray(b.rows) || !Number.isSafeInteger(b.timestamp) || b.timestamp <= 0)
      throw Error('Invalid block in archive span at ' + height);
    if (height === committed.height && b.hash !== committed.hash) throw Error('Archive span conflicts with replay checkpoint');
    hash = b.hash;
    rowCount += b.rows.length;
    if (!inspected || (!inspected.rows.length && b.rows.length)) inspected = b;
    pending.push({ height, hash });
    if (pending.length >= 32) await checkHashes();
  }
  if (pending.length) await checkHashes();
  if (height !== through || hash !== anchor || rowCount !== m.rows) throw Error('Incomplete archive span');
  // Cross-check a populated block whenever the span contains any movements.
  const [live] = await liveBlock(inspected.height, 1);
  if (JSON.stringify(inspected) !== JSON.stringify(live)) throw Error('Archive projection mismatch at ' + inspected.height);
  let batch = [];
  for await (const b of blocks(buf)) {
    if (b.height < next) continue;
    batch.push(b);
    if (batch.length >= 128) {
      appendBlocks(db, batch, target, checked);
      batch = [];
    }
  }
  if (batch.length) appendBlocks(db, batch, target, checked);
  return through;
}

export async function checkPrefix(read) {
  const [first] = await read(1, 1);
  const [end] = await read(prefixEnd, 1);
  if (first.parent !== genesisHash || end.hash !== prefixHash) throw Error('Wrong historical archive');
}
