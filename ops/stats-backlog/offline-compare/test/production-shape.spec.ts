import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { loadavg } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it, vi } from 'vitest';
import { rocksCompactIndexKeysForDocument } from '../../../../src/repository/rocksdb.js';
import { encodeRocksDocument } from '../../../../src/repository/rocksdb-document.js';
import type { IndexerDocument } from '../../../../src/repository/types.js';

const { enabled, historicalOrders, extraBlocks, historyStride } = vi.hoisted(() => {
  const enabled = process.env.OFFLINE_COMPARE_PRODUCTION_SHAPE === '1';
  const number = (name: string, fallback: number) => {
    const value = Number(process.env[name] ?? fallback);
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
    return value;
  };
  if (!enabled) return { enabled, historicalOrders: 0, extraBlocks: 0, historyStride: 25 };
  const extraBlocks = number('OFFLINE_COMPARE_SHAPE_EXTRA_BLOCKS', 10_000);
  if (extraBlocks % 25 !== 0) throw new Error('OFFLINE_COMPARE_SHAPE_EXTRA_BLOCKS must be a multiple of 25');
  process.env.OFFLINE_COMPARE_FIXTURE_EXTRA_BLOCKS = String(extraBlocks);
  // The stand-in materializes both sorted runs in V8 on open. Its older horizon must be smaller under the same cap.
  const defaultSpacing = process.env.OFFLINE_COMPARE_ADDON?.endsWith('.node') ? 6 : 12;
  process.env.OFFLINE_COMPARE_HISTORY_SPACING = String(number('OFFLINE_COMPARE_SHAPE_SPACING', defaultSpacing));
  const historicalOrders = number('OFFLINE_COMPARE_SHAPE_ORDERS', 50_000);
  if (historicalOrders < 2) throw new Error('OFFLINE_COMPARE_SHAPE_ORDERS must include an old and a recent order');
  const historyStride = number('OFFLINE_COMPARE_SHAPE_HISTORY_STRIDE', 25);
  if (historyStride % 25 !== 0) throw new Error('OFFLINE_COMPARE_SHAPE_HISTORY_STRIDE must be a multiple of 25');
  process.env.OFFLINE_COMPARE_FIXTURE_HISTORY_STRIDE = String(historyStride);
  return { enabled, historicalOrders, extraBlocks, historyStride };
});

import {
  ACCOUNT, ADDON, ASSETS, addDocuments, blockRow, checkpointDatabase, cloneDatabase, commonDocuments, createDatabase, doc,
  decodeRaw, encodeValue, FIRST, HISTORY_SPACING, keyOf, OLDEST, ORDER_BOOK, P, runTool, scratch, SESSION,
  sideDocumentGroups, timeFor, withRepository, writeEvidence,
} from './helpers.js';

afterAll(() => {
  if (enabled) {
    delete process.env.OFFLINE_COMPARE_FIXTURE_EXTRA_BLOCKS;
    delete process.env.OFFLINE_COMPARE_FIXTURE_HISTORY_STRIDE;
    delete process.env.OFFLINE_COMPARE_HISTORY_SPACING;
  }
});

const batchSize = 4_000;
const fileBytes = (directory: string) => readdirSync(directory).reduce((total, name) => total + statSync(join(directory, name)).size, 0);

/** Old versions span almost 28 million heights. Every tenth order is inside the MONTH input of the session's
 * first sample. These closed orders add zero volume, have the book's ordinary bid price and leave no live reserves. */
function inheritedOrder(i: number) {
  const recent = i % 10 === 0;
  const height = recent ? FIRST - 200 - (i % 12_000) : 1 + Math.floor((OLDEST - 2) * i / historicalOrders);
  const timestamp = recent ? timeFor(height) : timeFor(OLDEST) - (OLDEST - height) * 6;
  return doc('orderBookOrders', `${ORDER_BOOK}-${i}`, height, timestamp, {
    orderBookId: ORDER_BOOK, accountId: ACCOUNT, orderId: i, status: 'Canceled', type: 'Limit', isBuy: true,
    amount: '0', price: '5', amountUSD: '0', timestamp, createdAtBlock: height, updatedAtBlock: height,
    lifetime: 0, expiresAt: 0, amountFilled: '0',
  });
}

/** These are unique BLOCK and historical order keys on an initialized repository. Use the actual storage codecs and
 * append the immutable rows in batches, as in throughput.spec.ts. Increment all four counted index prefixes. */
function addBulkRows(directory: string) {
  const database = createRequire(import.meta.url)(ADDON).LiveDatabase.open(directory);
  try {
    const append = (count: number, rowAt: (index: number) => IndexerDocument) => {
      const indexValue = encodeValue(1);
      for (let offset = 0; offset < count; offset += batchSize) {
        const operations = [];
        for (let i = offset; i < Math.min(count, offset + batchSize); i++) {
          const row = rowAt(i);
          operations.push({ key: keyOf(['d', row.collection, row.id]), value: encodeValue(encodeRocksDocument(row)) });
          for (const key of rocksCompactIndexKeysForDocument(row)) operations.push({ key: keyOf(key), value: indexValue });
        }
        database.commit(operations);
      }
    };
    const blocks = P - OLDEST + 1;
    append(blocks, i => blockRow(OLDEST + i));
    append(historicalOrders, inheritedOrder);
    const increment = (parts: string[], delta: number) => {
      const key = keyOf(parts);
      return { key, value: encodeValue(Number(decodeRaw(database.get(key))) + delta) };
    };
    database.commit([
      increment(['m', 'count', 'networkSnapshots'], blocks),
      increment(['m', 'indexCount', 'networkSnapshots', 'y-t', 'BLOCK'], blocks),
      increment(['m', 'indexCount', 'networkSnapshots', 'y-b', 'BLOCK'], blocks),
      increment(['m', 'count', 'orderBookOrders'], historicalOrders),
      increment(['m', 'indexCount', 'orderBookOrders', 'o-t', ORDER_BOOK], historicalOrders),
      increment(['m', 'indexCount', 'orderBookOrders', 'a-t', ACCOUNT], historicalOrders),
    ]);
    database.checkpoint();
  } finally { database.close(); }
}

describe.runIf(enabled)('offline comparison at scaled production shape', () => {
  it('certifies the long catch-up and records CLI resource peaks and page throughput', async () => {
    const keep = process.env.OFFLINE_COMPARE_SHAPE_KEEP;
    const root = keep ?? scratch('production-shape');
    // The CLI creates its receipt exclusively. Keep output and pinned evidence unique even when reusing the pair.
    const run = scratch('production-shape-receipt');
    if (keep) mkdirSync(root, { recursive: true });
    try {
      const common = join(root, 'common'), privateDirectory = join(root, 'private'), referenceDirectory = join(root, 'reference');
      // Reuse the same stopped pair when measuring another comparator revision. Only the completed pair has a marker.
      const fixture = { version: 1, binding: ADDON.endsWith('.node') ? ADDON : 'stand-in', historicalOrders, extraBlocks, HISTORY_SPACING,
        ...(historyStride === 25 ? {} : { historyStride }) };
      const marker = join(root, 'fixture.json');
      let generationMs: number;
      if (existsSync(marker)) {
        const previous = JSON.parse(readFileSync(marker, 'utf8'));
        expect(previous.fixture).toEqual(fixture);
        generationMs = previous.generationMs;
      } else {
        const start = Date.now();
        createDatabase(common, ADDON.endsWith('.node') ? 16 << 20 : 1 << 30);
        await addDocuments(common, commonDocuments(FIRST - 1, false), batchSize);
        addBulkRows(common);
        cloneDatabase(common, privateDirectory);
        renameSync(common, referenceDirectory);
        for (const [side, dir] of [['private', privateDirectory], ['reference', referenceDirectory]] as const) {
          await withRepository(dir, async repository => {
            for (const group of sideDocumentGroups(side)) {
              for (let i = 0; i < group.length; i += batchSize) await repository.upsertMany(group.slice(i, i + batchSize));
            }
          });
          checkpointDatabase(dir);
        }
        generationMs = Date.now() - start;
        writeFileSync(marker, JSON.stringify({ fixture, generationMs }), { flag: 'wx' });
      }
      const databaseBytes = { private: fileBytes(privateDirectory), reference: fileBytes(referenceDirectory) };
      expect(Math.max(databaseBytes.private, databaseBytes.reference)).toBeLessThan(3 * 2 ** 30);
      const loadBefore = loadavg();
      const { status, receipt, stderr } = runTool({ privateDirectory, referenceDirectory, out: join(run, 'receipt.json'),
        evidence: writeEvidence(join(run, 'evidence')), env: {
          // Keep the ownership shim loaded by runTool. The V8 old-space setting matches the transient unit.
          NODE_OPTIONS: [process.env.NODE_OPTIONS, '--max-old-space-size=3072'].filter(Boolean).join(' '),
        } });
      const loadAfter = loadavg();
      // A controlled stop is a failed positive fixture. Preserve its partial counters for capacity analysis.
      if (status !== 0 && process.env.OFFLINE_COMPARE_SHAPE_OUT) {
        writeFileSync(process.env.OFFLINE_COMPARE_SHAPE_OUT, JSON.stringify({ status, fixture, databaseBytes, generationMs,
          loadBefore, loadAfter, toolSha256: receipt?.tool?.sha256, error: receipt?.error, timing: receipt?.timing,
          process: receipt?.process, elapsedMs: receipt?.elapsedMs, unexplained: receipt?.unexplained?.details?.slice(0, 4),
          ...(receipt ? {} : { stderr }) }, null, 2) + '\n');
      }
      expect(status, JSON.stringify(receipt?.error ?? receipt?.unexplained?.details?.slice(0, 4) ?? stderr)).toBe(0);
      expect(receipt!.verdicts).toEqual({ historyIdentical: true, requiredIdentical: true });
      const assetBlocks = receipt!.counts.groups['assetSnapshots:BLOCK'];
      const serialHeightsSkipped = Math.ceil(SESSION.end / 25) - Math.ceil(SESSION.start / 25);
      expect(assetBlocks.onlyReference).toBe(ASSETS.length * serialHeightsSkipped);
      expect(ASSETS).toHaveLength(40);
      expect(receipt!.counts.documents.orderBookOrders.identicalBytes).toBeGreaterThanOrEqual(historicalOrders);
      const { timing, process: processUsage } = receipt!;
      expect(timing.memory.maxTurnGapMs).toBeGreaterThan(0);
      expect(timing.pageBytesPerSecond).toBeGreaterThan(0);
      expect(timing.memory.heapPlusExternalBytes).toBeLessThanOrEqual(3 * 2 ** 30);
      expect(timing.memory.retainedBytes).toBeLessThanOrEqual(1.5 * 2 ** 30);
      expect(processUsage.maxRssBytes).toBeGreaterThan(0);
      expect(processUsage.maxRssBytes).toBeLessThan(7 * 2 ** 30);
      const horizon = receipt!.requiredIdenticalEvidence.rollingHorizon;
      const horizonBlocks = horizon.through - horizon.contiguousFrom + 1;
      if (HISTORY_SPACING === 6) expect(horizonBlocks).toBe(432_002);
      const orderHistory = receipt!.requiredIdenticalEvidence.orderHistory;
      expect(orderHistory.versionsInSampleWindows).toBeGreaterThan(0);
      expect(orderHistory.versionsInSampleWindows).toBeLessThan(orderHistory.indexEntriesRead);
      const record = { toolSha256: receipt!.tool.sha256, node: process.version, platform: process.platform, arch: process.arch,
        binding: ADDON.endsWith('.node') ? ADDON : 'stand-in', databaseBytes, generationMs, loadBefore, loadAfter,
        oldestHeight: OLDEST, checkpoint: P, historySpacingSeconds: HISTORY_SPACING,
        horizonBlocks, blockRows: receipt!.counts.groups.networkBlockRows.identicalBytes,
        extraBlocks, historyStride, sessionBlocks: SESSION.end - SESSION.start + 1, assets: ASSETS.length, assetBlocksOnlyReference: assetBlocks.onlyReference,
        orders: receipt!.counts.documents.orderBookOrders.identicalBytes, orderHistory, timing, process: processUsage,
        endToEndKeysPerSecond: Math.round(timing.keysScanned * 1000 / receipt!.elapsedMs), elapsedMs: receipt!.elapsedMs };
      console.log('production shape', JSON.stringify(record));
      if (process.env.OFFLINE_COMPARE_SHAPE_OUT) writeFileSync(process.env.OFFLINE_COMPARE_SHAPE_OUT, JSON.stringify(record, null, 2) + '\n');
    } finally {
      rmSync(run, { recursive: true, force: true });
      if (!keep) rmSync(root, { recursive: true, force: true });
    }
  }, 6 * 60 * 60 * 1000);
});
