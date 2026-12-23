import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { rocksCompactIndexKeysForDocument } from '../../../../src/repository/rocksdb.js';
import { encodeRocksDocument } from '../../../../src/repository/rocksdb-document.js';
import type { IndexerDocument } from '../../../../src/repository/types.js';
import {
  ADDON, buildBase, decodeRaw, encodeValue, FIRST, keyOf, P, runTool, scratch, timeFor, writeEvidence, XOR,
} from './helpers.js';

/**
 * Throughput on a large database. Opt-in: OFFLINE_COMPARE_BENCH_DOCS=<history documents> (and a real addon through
 * OFFLINE_COMPARE_ADDON). Each document is a ~0.7 KB historyElements row with its two compact index keys, written
 * with the writer's own key and value codecs; counts and index counts stay consistent. The pair differs as the
 * synthetic session pair does (the session's chart samples and network flushes).
 */
const DOCUMENTS = Number(process.env.OFFLINE_COMPARE_BENCH_DOCS ?? 0);
const require = createRequire(import.meta.url);
const ADDRESSES = 1_000;

describe.runIf(DOCUMENTS > 0)('throughput on a large synthetic database', () => {
  it(`compares ${DOCUMENTS} extra history documents`, async () => {
    const keep = process.env.OFFLINE_COMPARE_BENCH_KEEP;
    const root = keep ?? scratch('bench');
    try {
      const base = join(root, 'base');
      const privateDirectory = join(base, 'private'), referenceDirectory = join(base, 'reference');
      let generationMs = 0;
      await buildBase(base, (common) => {
      const { LiveDatabase } = require(ADDON);
      const database = LiveDatabase.open(common);
      const generated = Date.now();
      const perAddress = new Map<string, number>();
      try {
        // Distinct, incompressible payload per row (slices of a 2 MiB random pool), so on-disk size is realistic.
        const pool = randomBytes(1 << 20).toString('hex');
        for (let offset = 0; offset < DOCUMENTS; offset += 2_000) {
          const operations: Array<{ key: Buffer; value: Buffer }> = [];
          for (let index = offset; index < Math.min(DOCUMENTS, offset + 2_000); index += 1) {
            // Immutable history lies at or below the checkpoint: below the synthetic windows, four rows a block.
            const height = FIRST - 2 - Math.floor(index / 4);
            const address = `cnBench${(index % ADDRESSES).toString().padStart(6, '0')}`;
            perAddress.set(address, (perAddress.get(address) ?? 0) + 1);
            const id = `0x${(index * 2_654_435_761 % 2 ** 32).toString(16).padStart(8, '0')}${index.toString(16).padStart(56, '0')}`;
            const document: IndexerDocument = { collection: 'historyElements', id, blockHeight: height, timestamp: 1_700_000_000 + height * 6,
              data: { id, blockHeight: height, blockHash: `0x${height.toString(16).padStart(64, '0')}`, module: 'assets', method: 'transfer',
                address, timestamp: 1_700_000_000 + height * 6, networkFee: '7000000000000000', execution: { success: true },
                data: { from: address, to: `cnPeer${index % 97}`, amount: String(index), assetId: XOR,
                  memo: pool.slice((index * 7_919) % (pool.length - 320), (index * 7_919) % (pool.length - 320) + 320) } } };
            operations.push({ key: keyOf(['d', 'historyElements', id]), value: encodeValue(encodeRocksDocument(document)) });
            for (const key of rocksCompactIndexKeysForDocument(document)) operations.push({ key: keyOf(key), value: encodeValue(1) });
          }
          database.commit(operations);
        }
        const countKey = keyOf(['m', 'count', 'historyElements']);
        const counts = [{ key: countKey, value: encodeValue(Number(decodeRaw(database.get(countKey))) + DOCUMENTS) }];
        for (const [address, count] of perAddress) counts.push({ key: keyOf(['m', 'indexCount', 'historyElements', 'a-t', address]), value: encodeValue(count) });
        database.commit(counts);
        database.checkpoint?.();
      } finally { database.close(); }
      generationMs = Date.now() - generated;
      }, { keepCommon: false });
      const evidence = writeEvidence(join(root, 'evidence'));
      const bytes = Number(execFileSync('du', ['-sk', privateDirectory], { encoding: 'utf8' }).split('\t')[0]) * 1024;
      const out = join(root, 'receipt.json');
      // /usr/bin/time -l reports the comparison's own CPU time and peak RSS on this (shared, oversubscribed) host.
      const { status, receipt, stderr } = runTool({ privateDirectory, referenceDirectory, out, evidence, wrapper: ['/usr/bin/time', '-l'] });
      const resource = (pattern: RegExp) => Number(pattern.exec(stderr)?.[1] ?? NaN);
      expect(status, JSON.stringify(receipt?.error ?? receipt?.unexplained?.details?.slice(0, 3))).toBe(0);
      const result = { documents: DOCUMENTS, keysScanned: receipt!.timing.keysScanned, databaseBytesOnDisk: bytes, generationMs,
        timing: receipt!.timing, elapsedMs: receipt!.elapsedMs, addon: ADDON, allowlisted: receipt!.allowlisted.total,
        process: { realSeconds: resource(/([\d.]+) real/), userSeconds: resource(/([\d.]+) user/), systemSeconds: resource(/([\d.]+) sys/),
          maxResidentBytes: resource(/(\d+)\s+maximum resident set size/) },
        load: execFileSync('sysctl', ['-n', 'vm.loadavg'], { encoding: 'utf8' }).trim(), firstSessionBlock: FIRST, at: timeFor(P) };
      if (process.env.OFFLINE_COMPARE_BENCH_OUT) writeFileSync(process.env.OFFLINE_COMPARE_BENCH_OUT, `${JSON.stringify(result, null, 2)}\n`);
      console.log(JSON.stringify(result));
    } finally { if (!keep) rmSync(root, { recursive: true, force: true }); }
  }, 6 * 60 * 60 * 1000);
});
