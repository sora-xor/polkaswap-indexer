#!/usr/bin/env node
// Offline whole-database comparison for the Stats backlog rehearsal. See README.md.
//
//   node compare.mjs --release <release root containing dist/> --addon <read-only Kasumi addon>
//     --private <stopped private writer database> --reference <copy of the live database>
//     --session-start <s> --session-end <e> [--startup-start <a> --startup-end <b>] [--rollback-start <c> --rollback-end <d>]
//     [--evidence-env NAME=VALUE ...] --out <receipt.json>
//
// Exit status: 0 only when requiredIdentical; 1 when the comparison ran and found an unexplained difference;
// 2 when it could not run or could not decide (the receipt, if one could be written, carries the error and its code).
import { existsSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { compareDatabases, comparisonMemory, ComparisonError, EVIDENCE_ENV, RECEIPT_SCHEMA } from './lib/engine.mjs';
import { fileSha256, loadReadOnlyAddon } from './lib/kasumi.mjs';
import { loadRelease } from './lib/release.mjs';

const TOOL_DIRECTORY = dirname(fileURLToPath(import.meta.url));
export const TOOL_FILES = ['compare.mjs', 'lib/allowlist.mjs', 'lib/asset-economics.mjs', 'lib/calendar-proofs.mjs', 'lib/canonical.mjs', 'lib/cooperative-sort.mjs', 'lib/engine.mjs', 'lib/evidence.mjs', 'lib/history-projections.mjs', 'lib/kasumi.mjs', 'lib/market-snapshots.mjs', 'lib/release.mjs', 'lib/rolling-horizon.mjs'];

const OPTIONS = {
  '--release': 'release', '--addon': 'addon', '--private': 'private', '--reference': 'reference',
  '--session-start': 'sessionStart', '--session-end': 'sessionEnd', '--startup-start': 'startupStart', '--startup-end': 'startupEnd',
  '--rollback-start': 'rollbackStart', '--rollback-end': 'rollbackEnd', '--out': 'out',
};
const REQUIRED = ['release', 'addon', 'private', 'reference', 'sessionStart', 'sessionEnd', 'out'];
/** Restart backfills, named by intervals that contain them (README: "Catch-up windows"). */
export const RESTART_WINDOWS = [['startup', 'startupStart', 'startupEnd'], ['rollback', 'rollbackStart', 'rollbackEnd']];
const flag = (name) => `--${name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;

export function parseArguments(argv) {
  const values = {};
  const evidence = {};
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--evidence-env') {
      // The live writer's own environment entry for one pinned evidence file or its SHA-256 (README: "Pinned evidence").
      const entry = argv[index + 1];
      const match = typeof entry === 'string' ? /^([A-Z0-9_]+)=(.*)$/s.exec(entry) : null;
      if (!match || !EVIDENCE_ENV.has(match[1])) throw new Error(`--evidence-env needs NAME=VALUE with NAME one of ${[...EVIDENCE_ENV].join(', ')}`);
      if (Object.hasOwn(evidence, match[1])) throw new Error(`--evidence-env ${match[1]} given twice`);
      evidence[match[1]] = match[2];
      index += 1;
      continue;
    }
    const name = OPTIONS[argv[index]];
    if (!name) throw new Error(`Unknown argument ${argv[index]}`);
    if (Object.hasOwn(values, name)) throw new Error(`${argv[index]} given twice`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${argv[index]} needs a value`);
    values[name] = value;
    index += 1;
  }
  for (const name of REQUIRED) if (values[name] === undefined) throw new Error(`Missing ${flag(name)}`);
  const height = (name) => {
    if (!/^[1-9][0-9]{0,9}$/.test(values[name])) throw new Error(`${flag(name)} must be a block height`);
    return Number(values[name]);
  };
  for (const name of ['release', 'addon', 'private', 'reference', 'out']) {
    if (!isAbsolute(values[name])) throw new Error(`${flag(name)} must be an absolute path`);
    values[name] = resolve(values[name]);
  }
  const session = { start: height('sessionStart'), end: height('sessionEnd') };
  if (session.start > session.end) throw new Error('--session-start must not exceed --session-end');
  const windows = [];
  for (const [window, startName, endName] of RESTART_WINDOWS) {
    if ((values[startName] === undefined) !== (values[endName] === undefined)) throw new Error(`${flag(startName)} and ${flag(endName)} go together`);
    if (values[startName] === undefined) continue;
    const start = height(startName), end = height(endName);
    if (start > end) throw new Error(`${flag(startName)} must not exceed ${flag(endName)}`);
    windows.push({ name: window, start, end });
  }
  if (new Set([values.private, values.reference, values.out]).size !== 3) throw new Error('--private, --reference and --out must differ');
  return { ...values, session, windows, evidence };
}

export function toolRecord() {
  const files = TOOL_FILES.map((path) => ({ path, sha256: fileSha256(join(TOOL_DIRECTORY, path)) }));
  const digest = createHash('sha256').update(files.map((file) => `${file.sha256}  ${file.path}\n`).join('')).digest('hex');
  return { files, sha256: digest };
}

const json = (value) => JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? item.toString() : item), 2);
/** Exclusive creation, and every byte written. */
const writeReceipt = (path, receipt) => writeFileSync(path, `${json(receipt)}\n`, { flag: 'wx', mode: 0o644 });

/**
 * The receipt must not land inside either database, by path and by filesystem identity: every ancestor of the receipt's
 * directory is compared (device and inode) with each input, which also catches a bind-mounted alias of an input.
 */
function outsideInputs(out, inputs) {
  const parent = realpathSync(dirname(out));
  const identities = [];
  for (const input of inputs) {
    let real;
    try { real = realpathSync(input); } catch { continue; }
    if (parent === real || parent.startsWith(`${real}${sep}`)) throw new Error(`--out must not be inside ${input}`);
    const stat = statSync(real);
    identities.push({ input, dev: stat.dev, ino: stat.ino });
  }
  for (let directory = parent; ; directory = dirname(directory)) {
    const stat = statSync(directory);
    const alias = identities.find((identity) => identity.dev === stat.dev && identity.ino === stat.ino);
    if (alias) throw new Error(`--out must not be inside ${alias.input} (${directory} is the same directory)`);
    if (dirname(directory) === directory) break;
  }
}

export async function main(argv, { log = (line) => process.stderr.write(`${line}\n`) } = {}) {
  const startedAt = new Date();
  const receipt = { schema: RECEIPT_SCHEMA, startedAt: startedAt.toISOString() };
  let args = null, out = null, status = 2;
  try {
    // An argument error still leaves a receipt when --out names a new file in an existing directory.
    const index = argv.indexOf('--out');
    if (index >= 0 && typeof argv[index + 1] === 'string' && isAbsolute(argv[index + 1])) out = resolve(argv[index + 1]);
    if (out && existsSync(out)) {
      log(`compare: refusing to overwrite ${out}`);
      return 2;
    }
    receipt.tool = toolRecord();
    args = parseArguments(argv);
    outsideInputs(args.out, [args.private, args.reference]);
    receipt.inputs = { release: args.release, addon: args.addon, private: args.private, reference: args.reference,
      sessionStart: args.session.start, sessionEnd: args.session.end,
      ...Object.fromEntries(args.windows.flatMap((window) => [[`${window.name}Start`, window.start], [`${window.name}End`, window.end]])),
      evidenceEnv: args.evidence, out: args.out };
    const release = await loadRelease(args.release);
    receipt.release = release.record;
    const addon = loadReadOnlyAddon(args.addon);
    receipt.addon = { path: addon.path, sha256: addon.sha256, native: addon.native, binding: addon.binding };
    const result = await compareDatabases({ release, addon, privateDirectory: args.private, referenceDirectory: args.reference,
      session: args.session, windows: args.windows, evidence: args.evidence, log });
    Object.assign(receipt, result);
    status = result.verdicts.requiredIdentical ? 0 : 1;
  } catch (error) {
    // Operational read failures of the native reader carry their own code (lib/kasumi.mjs).
    const typed = error instanceof ComparisonError || error?.code === 'read' || error?.code === 'key-order';
    receipt.error = { code: typed ? error.code : args ? 'error' : 'arguments',
      message: error instanceof Error ? error.message : String(error), ...(error?.details ? { details: error.details } : {}) };
    if (error?.timing) receipt.timing = error.timing;
    else {
      // Argument, release or addon errors precede the scan. Record the one available sample.
      const memory = comparisonMemory();
      memory.memorySample();
      receipt.timing = { memory: memory.snapshot() };
    }
    receipt.verdicts = { historyIdentical: false, requiredIdentical: false };
    log(`compare: ${receipt.error.message}`);
    status = 2;
  }
  // getrusage high-water mark through this point. Serialization and the write follow the sample.
  receipt.process = { maxRssBytes: process.resourceUsage().maxRSS * 1024 };
  receipt.finishedAt = new Date().toISOString();
  receipt.elapsedMs = Date.now() - startedAt.getTime();
  if (!out) return status;
  try {
    // Never inside either database, whether or not the arguments parsed.
    // Every occurrence of either input, even when the arguments did not parse.
    const inputs = argv.flatMap((item, at) => ((item === '--private' || item === '--reference') && typeof argv[at + 1] === 'string' ? [resolve(argv[at + 1])] : []));
    outsideInputs(out, inputs);
    writeReceipt(out, receipt);
  } catch (error) {
    log(`compare: could not write ${out}: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
  log(`compare: requiredIdentical=${receipt.verdicts.requiredIdentical} historyIdentical=${receipt.verdicts.historyIdentical} -> ${out}`);
  return status;
}

const invokedDirectly = () => {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
};
if (invokedDirectly()) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    process.stderr.write(`compare: ${error instanceof Error ? error.stack : String(error)}\n`);
    process.exitCode = 2;
  });
}
