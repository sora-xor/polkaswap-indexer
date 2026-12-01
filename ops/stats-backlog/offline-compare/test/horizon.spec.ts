import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, describe, expect, it, vi } from 'vitest';

// The whole rolling horizon as six-second blocks: helpers.ts reads the spacing when it is loaded.
vi.hoisted(() => { process.env.OFFLINE_COMPARE_HISTORY_SPACING = '6'; });

// eslint-disable-next-line import/first
import {
  addDocuments, ADDON, checkpointDatabase, cloneDatabase, commonDocuments, createDatabase, EARLIEST, FAKE_ADDON, HEAVY_TIMEOUT_MS, HISTORY_SPACING, OLDEST, P,
  RELEASE, runTool, scratch, SESSION, sideDocuments, timeFor, withRepository, writeEvidence,
} from './helpers.js';

/**
 * The writer-consistent pair of test/synthetic.spec.ts with the horizon a production database holds: every block of the
 * 31 days before the session, six seconds apart (464,420 BLOCK rows before the first synthetic height instead of 18,920).
 * The other specs keep the older part of that horizon at ten-minute spacing, which the writer accepts alike
 * (initializeNetworkBackfillWindows, chain.ts:5101) and which keeps each of their several hundred pairs small. This one
 * is built once, in bulk, and compared twice; it is opt-in (OFFLINE_COMPARE_DENSE_HORIZON=1) because of its cost, which
 * it records (README: "Tests").
 */
const enabled = process.env.OFFLINE_COMPARE_DENSE_HORIZON === '1';
let root = '';
afterAll(() => { delete process.env.OFFLINE_COMPARE_HISTORY_SPACING; if (root) rmSync(root, { recursive: true, force: true }); });

describe.skipIf(!enabled)('offline comparison over a 30-day horizon of six-second blocks', () => {
  it('passes the pair, walks the whole horizon the session rebuilt from, and misses no lost block of it', async () => {
    expect(RELEASE, 'OFFLINE_COMPARE_RELEASE must name the release root (use run-tests.sh)').not.toBe('');
    expect([HISTORY_SPACING, EARLIEST - OLDEST]).toEqual([6, 450_000]);
    root = scratch('horizon');
    const timing: Record<string, number> = {};
    const timed = async <T>(name: string, run: () => Promise<T> | T): Promise<T> => {
      const started = Date.now();
      const result = await run();
      timing[name] = Date.now() - started;
      return result;
    };
    const common = join(root, 'common'), privateDirectory = join(root, 'private'), referenceDirectory = join(root, 'reference');
    const documents = await timed('generateCommonMs', () => commonDocuments());
    const blocks = documents.filter((row) => row.collection === 'networkSnapshots' && row.data.type === 'BLOCK').length;
    await timed('writeCommonMs', async () => {
      // 5,000 documents a commit, folded into the sorted runs at the end. The binding takes a write buffer of at most
      // 16 MiB; the in-memory stand-in rewrites its one run at every checkpoint, so it gets a buffer it never fills.
      createDatabase(common, ADDON === FAKE_ADDON ? 1 << 30 : 16 << 20);
      await addDocuments(common, documents, 5_000);
      checkpointDatabase(common);
    });
    documents.length = 0;
    await timed('cloneMs', () => { cloneDatabase(common, privateDirectory); renameSync(common, referenceDirectory); });
    await timed('writeSidesMs', async () => {
      for (const [side, directory] of [['private', privateDirectory], ['reference', referenceDirectory]] as const) {
        await addDocuments(directory, sideDocuments(side), 5_000);
        checkpointDatabase(directory);
      }
    });
    const evidence = writeEvidence(join(root, 'evidence'));
    const passed = await timed('compareMs', () => runTool({ privateDirectory, referenceDirectory, out: join(root, 'receipt.json'), evidence }));
    expect(passed.status, JSON.stringify(passed.receipt?.error ?? passed.receipt?.unexplained?.details?.slice(0, 4))).toBe(0);
    expect(passed.receipt!.verdicts).toEqual({ historyIdentical: true, requiredIdentical: true });
    // The session's catch-up rebuilt its windows from the block before the 30-day cutoff: 432,001 blocks below its parent.
    const horizon = passed.receipt!.requiredIdenticalEvidence.rollingHorizon;
    expect(horizon).toMatchObject({ contiguousFrom: SESSION.start - 1 - 432_001, timestamp: timeFor(SESSION.start - 1) - 30 * 86_400 - 6, through: SESSION.start - 1 });
    expect(passed.receipt!.counts.groups.networkBlockRows.identicalBytes).toBe(blocks);
    // One block of that horizon lost from both copies, 25 days before the session: the writer would not have started.
    const lost = `block-${SESSION.start - 360_000}`;
    for (const directory of [privateDirectory, referenceDirectory]) await withRepository(directory, async (repository) => { await repository.deleteMany('networkSnapshots', [lost]); });
    const failed = await timed('compareWithGapMs', () => runTool({ privateDirectory, referenceDirectory, out: join(root, 'receipt-gap.json'), evidence }));
    expect(failed.status).toBe(1);
    expect(failed.receipt!.unexplained.details.map((item: { reason: string }) => item.reason).join('\n'))
      .toMatch(new RegExp(`the session cannot have run: a catch-up from ${SESSION.start} .*contiguous only from ${SESSION.start - 360_000 + 1} `));
    const record = { blockRows: blocks, keysScanned: passed.receipt!.counts.keysScanned, pageBytesRead: passed.receipt!.timing.pageBytesRead, timing,
      compare: { elapsedMs: passed.receipt!.timing.elapsedMs, scanMs: passed.receipt!.timing.scanMs }, P };
    process.stdout.write(`dense horizon: ${JSON.stringify(record)}\n`);
    if (process.env.OFFLINE_COMPARE_EVIDENCE_DIR) writeFileSync(join(process.env.OFFLINE_COMPARE_EVIDENCE_DIR, 'dense-horizon.json'), `${JSON.stringify(record, null, 1)}\n`);
  }, HEAVY_TIMEOUT_MS * 12);
});
