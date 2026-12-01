/**
 * Consistent, verified copy of a stopped Kasumi database: the backup and restore tool.
 * Usage: KASUMI_NATIVE_MODULE=/abs/addon node dist/src/scripts/kasumi-copy.js backup /abs/SOURCE /abs/NEW_DESTINATION
 *        KASUMI_NATIVE_MODULE=/abs/addon node dist/src/scripts/kasumi-copy.js restore /abs/BACKUP /abs/NEW_DESTINATION /abs/RECEIPT
 *
 * The source is opened through Kasumi's ReadOnlyLiveDatabase, whose shared directory lock refuses a running
 * writer and keeps one from starting while the files are copied. Every regular file is copied into a new private
 * directory, synchronized and hashed on both sides. The copy is then opened read-only beside the source and both
 * complete ordered key/value streams are hashed. `restore` copies a backup to a new path and requires the backup's
 * own receipt, so that only the pinned backup can be restored.
 * The SHA-256 uses kasumi-live-transfer's state digest (four-byte big-endian length before each key and value),
 * so `kasumi-live-transfer export-read-only DEST` reproduces the digest independently without a writer.
 */
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, rmdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import { loadKasumiBinding, type KasumiBinding, type KasumiReadHandle, type KasumiRow } from '../repository/kasumi-storage.js';

export type KasumiFilePin = { name: string; bytes: number; sha256: string };
export type KasumiStateDigest = { rows: number; logicalBytes: number; stateSha256: string };
export type KasumiCopyReceipt = KasumiStateDigest & {
  schema: 'polkaswap-indexer-kasumi-copy-v1';
  source: string;
  destination: string;
  sequence: string;
  files: KasumiFilePin[];
};

const PAGE_ROWS = 1024;
/** Receipts are bounded so that every receipt a backup publishes can be read back by its restore. */
const MAX_RECEIPT_BYTES = 16 << 20;
const need = (ok: unknown, message: string): void => { if (!ok) throw new Error(`Kasumi copy: ${message}`); };

const pinFile = async (path: string): Promise<{ bytes: number; sha256: string }> => {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(path)) { bytes += chunk.length; hash.update(chunk); }
  return { bytes, sha256: hash.digest('hex') };
};

/** Regular single-link files directly in the database directory, in name order. */
const databaseFiles = async (directory: string): Promise<string[]> => {
  const names: string[] = [];
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const info = await lstat(join(directory, entry.name));
    need(info.isFile() && !info.isSymbolicLink() && info.nlink === 1, `${entry.name} is not a regular single-link file`);
    names.push(entry.name);
  }
  need(names.includes('MANIFEST'), `${directory} is not a Kasumi database directory`);
  return names;
};

/** Hashes the complete ordered key/value stream of an open handle in kasumi-live-transfer's state format. */
export function kasumiStateDigest(handle: Pick<KasumiReadHandle, 'range'>): KasumiStateDigest {
  const hash = createHash('sha256');
  const length = Buffer.alloc(4);
  let rows = 0, logicalBytes = 0, limit = PAGE_ROWS;
  let start: Buffer | undefined;
  for (;;) {
    let page: KasumiRow[];
    for (;;) {
      try {
        page = handle.range({ limit, ...(start ? { start, startExclusive: true } : {}) });
        break;
      } catch (error) {
        // A page of large values can exceed the native 64 MiB page limit; retry it with fewer rows.
        if (limit === 1 || !(error instanceof Error) || !error.message.includes('range exceeds 64 MiB')) throw error;
        limit = Math.max(1, Math.floor(limit / 2));
      }
    }
    for (const { key, value } of page) {
      length.writeUInt32BE(key.length); hash.update(length).update(key);
      length.writeUInt32BE(value.length); hash.update(length).update(value);
      rows++;
      logicalBytes += key.length + value.length;
    }
    if (page.length < limit) break;
    start = page[page.length - 1]!.key;
  }
  return { rows, logicalBytes, stateSha256: hash.digest('hex') };
}

const assertCanonicalDirectory = async (path: string, label: string): Promise<void> => {
  need(isAbsolute(path) && resolve(path) === path, `${label} must be an absolute normalized path`);
  const info = await lstat(path);
  need(info.isDirectory() && !info.isSymbolicLink() && await realpath(path) === path, `${label} must be a real directory`);
};

/** True when `child` is `parent` or lies below it (a name such as `..backup` is not an escape). */
const within = (parent: string, child: string): boolean => {
  const path = relative(parent, child);
  return path === '' || (!isAbsolute(path) && path.split(sep)[0] !== '..');
};

const sameJson = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
const SHA256 = /^[0-9a-f]{64}$/;
const isCount = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;

/** A receipt must be a complete copy receipt before any database is opened; anything else is refused. */
export function assertKasumiCopyReceipt(value: unknown): asserts value is KasumiCopyReceipt {
  const receipt = value as Partial<KasumiCopyReceipt> | null;
  need(!!receipt && typeof receipt === 'object' && !Array.isArray(receipt) &&
    receipt.schema === 'polkaswap-indexer-kasumi-copy-v1' && typeof receipt.source === 'string' &&
    typeof receipt.destination === 'string' && isAbsolute(receipt.destination) &&
    typeof receipt.sequence === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(receipt.sequence) &&
    isCount(receipt.rows) && isCount(receipt.logicalBytes) && typeof receipt.stateSha256 === 'string' &&
    SHA256.test(receipt.stateSha256) && Array.isArray(receipt.files) && receipt.files.length > 0 &&
    receipt.files.every((file) => !!file && typeof file === 'object' && typeof file.name === 'string' &&
      isCount(file.bytes) && typeof file.sha256 === 'string' && SHA256.test(file.sha256)),
  'the expected receipt is not a complete copy receipt');
}

/** Checks a source against the receipt that created it (for a restore from a backup). */
const assertExpected = (expected: KasumiCopyReceipt, source: string, sequence: bigint, files: KasumiFilePin[],
  state: KasumiStateDigest | null): void => {
  need(expected.destination === source, 'the expected receipt does not describe this source');
  need(expected.sequence === sequence.toString(), 'the source sequence differs from its receipt');
  need(expected.files.length === files.length && expected.files.every((file, index) => file.name === files[index]!.name &&
    file.bytes === files[index]!.bytes && file.sha256 === files[index]!.sha256), 'the source files differ from their receipt');
  if (state) {
    need(expected.rows === state.rows && expected.logicalBytes === state.logicalBytes && expected.stateSha256 === state.stateSha256,
      'the source key/value state differs from its receipt');
  }
};

/**
 * Copies `source` into the new directory `destination` and proves both hold the same Kasumi state. The copy is
 * assembled and verified in a private sibling, then renamed onto an empty claimed destination, so the final path
 * never holds a partial or unverified database. `expected` (the receipt that created `source`) pins a restore.
 */
export async function copyKasumiDatabase(source: string, destination: string,
  addon: string | KasumiBinding | undefined, expected?: KasumiCopyReceipt): Promise<KasumiCopyReceipt> {
  if (expected !== undefined) assertKasumiCopyReceipt(expected);
  const binding = typeof addon === 'object' ? addon : loadKasumiBinding(addon);
  need(typeof binding.ReadOnlyLiveDatabase?.open === 'function', 'the Kasumi binding has no ReadOnlyLiveDatabase');
  await assertCanonicalDirectory(source, 'source');
  need(isAbsolute(destination) && resolve(destination) === destination, 'destination must be an absolute normalized path');
  await assertCanonicalDirectory(dirname(destination), 'destination parent');
  need(!within(source, destination) && !within(destination, source), 'source and destination must be disjoint');

  const original = binding.ReadOnlyLiveDatabase!.open(source);
  let claimed = false;
  let staging: string | null = null;
  try {
    const sequence = original.sequence();
    const names = await databaseFiles(source);
    const before = await Promise.all(names.map(async (name) => ({ name, ...await pinFile(join(source, name)) })));
    if (expected !== undefined) assertExpected(expected, source, sequence, before, null);
    // Claim the final name first; an empty directory is not a Kasumi database, so nothing can open it meanwhile.
    await mkdir(destination, { mode: 0o700 });
    claimed = true;
    staging = await mkdtemp(join(dirname(destination), `.${basename(destination)}.partial-`));
    for (const name of names) {
      const target = join(staging, name);
      await copyFile(join(source, name), target, constants.COPYFILE_EXCL);
      await chmod(target, 0o600);
      const file = await open(target, 'r');
      try { await file.sync(); } finally { await file.close(); }
    }
    const after = await Promise.all(names.map(async (name) => ({ name, ...await pinFile(join(source, name)) })));
    const copied = await Promise.all(names.map(async (name) => ({ name, ...await pinFile(join(staging!, name)) })));
    need(sameJson(after, before) && sameJson(copied, before) && sameJson(await databaseFiles(source), names),
      'source files changed during the copy or the copied bytes differ');
    need(sameJson(await databaseFiles(staging), names), 'copied file set differs');

    let state: KasumiStateDigest;
    const copy = binding.ReadOnlyLiveDatabase!.open(staging);
    try {
      need(copy.sequence() === sequence, 'copy exposes a different commit sequence');
      state = kasumiStateDigest(original);
      need(sameJson(kasumiStateDigest(copy), state), 'copy holds a different key/value state');
      need(original.sequence() === sequence, 'source sequence changed during the copy');
    } finally { copy.close(); }
    if (expected !== undefined) assertExpected(expected, source, sequence, before, state);
    const receipt: KasumiCopyReceipt = { schema: 'polkaswap-indexer-kasumi-copy-v1', source, destination,
      sequence: sequence.toString(), files: before, ...state };
    need(Buffer.byteLength(JSON.stringify(receipt, null, 2)) < MAX_RECEIPT_BYTES, 'the receipt would exceed its size bound');
    const stagingDirectory = await open(staging, 'r');
    try { await stagingDirectory.sync(); } finally { await stagingDirectory.close(); }
    // rename(2) replaces only an empty directory, so a destination that gained content is never overwritten.
    await rename(staging, destination);
    staging = null;
    const parent = await open(dirname(destination), 'r');
    try { await parent.sync(); } finally { await parent.close(); }
    return receipt;
  } catch (error) {
    // Only what this run created is removed: its private staging directory and its still-empty claim.
    if (staging) await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    if (claimed) await rmdir(destination).catch(() => undefined);
    throw error;
  } finally { original.close(); }
}

/** Reads a bounded regular receipt file. */
const readReceipt = async (path: string): Promise<unknown> => {
  need(isAbsolute(path), 'the receipt path must be absolute');
  const info = await lstat(path);
  need(info.isFile() && !info.isSymbolicLink() && info.size > 0 && info.size <= MAX_RECEIPT_BYTES, 'the receipt must be a regular file');
  return JSON.parse(await readFile(path, 'utf8')) as unknown;
};

/** The command line: `backup SOURCE NEW_DESTINATION` or `restore BACKUP NEW_DESTINATION BACKUP_RECEIPT`. */
export async function runKasumiCopyCli(args: readonly string[], addon: string | KasumiBinding | undefined): Promise<KasumiCopyReceipt> {
  const [mode, source, destination, receiptPath, ...extra] = args;
  need((mode === 'backup' && source && destination && receiptPath === undefined) ||
    (mode === 'restore' && source && destination && receiptPath && !extra.length),
  'usage: kasumi-copy.js backup ABSOLUTE_SOURCE ABSOLUTE_NEW_DESTINATION | restore ABSOLUTE_BACKUP ABSOLUTE_NEW_DESTINATION ABSOLUTE_BACKUP_RECEIPT');
  let expected: KasumiCopyReceipt | undefined;
  if (mode === 'restore') {
    const value = await readReceipt(receiptPath!);
    assertKasumiCopyReceipt(value);
    expected = value;
  }
  return copyKasumiDatabase(source!, destination!, addon, expected);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const receipt = await runKasumiCopyCli(process.argv.slice(2), process.env.KASUMI_NATIVE_MODULE);
  process.stdout.write(JSON.stringify(receipt, null, 2) + '\n');
}
