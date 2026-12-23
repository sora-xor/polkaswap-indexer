import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

// The midnight inside the session also ends a 30-day bucket, the block after it comes 306 seconds later (so the
// DEFAULT row of at(50) keeps showing how that refresh ran), and the retained block before the bucket is ten seconds
// older than it: every refresh up to the session's start still loaded that block.
vi.hoisted(() => {
  process.env.OFFLINE_COMPARE_TEST_MONTH_BOUNDARY = '1';
  process.env.OFFLINE_COMPARE_TEST_MIDNIGHT_GAP = '1';
  process.env.OFFLINE_COMPARE_HISTORY_SPACING = '611';
});
import { at, BOUNDARY, buildBase, cloneDatabase, HEAVY_TIMEOUT_MS, networkAggregate, runTool, scratch, sealedAggregate, SESSION, streamedRow, timeFor,
  useEvidence, withRepository, writeEvidence } from './helpers.js';

let root = '';
beforeAll(async () => {
  root = scratch('month');
  await buildBase(root, undefined, { keepCommon: false });
  useEvidence(writeEvidence(join(root, 'evidence')));
}, HEAVY_TIMEOUT_MS);
afterAll(() => {
  for (const name of ['MONTH_BOUNDARY', 'MIDNIGHT_GAP']) delete process.env[`OFFLINE_COMPARE_TEST_${name}`];
  delete process.env.OFFLINE_COMPARE_HISTORY_SPACING;
  useEvidence(null);
  if (root) rmSync(root, { recursive: true, force: true });
});

// calendar-writer.spec.ts drives the release over the same cases: the live writer's cache, loaded cold while it still
// reached the block before the month and updated since, completes the MONTH at the first refresh after it. A refresh
// that streamed dropped that cache, and the next cold load reaches 30 days back only.
it('accepts the MONTH a cache kept over its end completed, and not one completed after the cache was lost', async () => {
  const month = networkAggregate('MONTH', at(50));
  expect([month.id, timeFor(at(64)), timeFor(at(65)), SESSION.start]).toEqual([`network-all-MONTH-${BOUNDARY - 30 * 86_400}`, BOUNDARY - 6, BOUNDARY + 300, at(50)]);
  const pair = { privateDirectory: join(root, 'private'), referenceDirectory: join(root, 'reference') };
  const run = (name: string, referenceDirectory = pair.referenceDirectory) => runTool({ ...pair, referenceDirectory, out: join(root, `${name}.json`) });
  const kept = run('kept');
  expect(kept.status, JSON.stringify(kept.receipt?.error ?? kept.receipt?.unexplained?.details?.slice(0, 4))).toBe(0);
  expect(kept.receipt!.allowlisted.examples.find((item: { id: string }) => item.id === month.id)).toMatchObject({ state: 'differing' });
  await withRepository(pair.referenceDirectory, async (repository) => {
    expect((await repository.get('networkSnapshots', month.id))?.data.calendarFlows).toMatchObject({ complete: true, throughBlock: at(64) });
  });
  // The reference streamed at at(50). Its next refresh, after the month's end, still completes that HOUR and DAY.
  const streamed = async (name: string, sealMonth: boolean) => {
    const directory = join(root, name);
    cloneDatabase(pair.referenceDirectory, directory);
    await withRepository(directory, async (repository) => {
      const row = streamedRow(month), seal = sealedAggregate('MONTH', at(50)).data.calendarFlows;
      await repository.upsertMany([streamedRow(networkAggregate('DEFAULT', at(50))), sealMonth ? { ...row, data: { ...row.data, calendarFlows: seal } } : row]);
    });
    const result = run(`${name}-receipt`, directory);
    rmSync(directory, { recursive: true, force: true });
    return result;
  };
  const lost = await streamed('lost', false);
  expect(lost.status, JSON.stringify(lost.receipt?.error ?? lost.receipt?.unexplained?.details?.slice(0, 4))).toBe(0);
  expect(lost.receipt!.requiredIdenticalEvidence.calendarSeals.reference.refreshesStreamed).toBe(1);
  const sealed = await streamed('lost-sealed', true);
  expect(sealed.status).toBe(1);
  expect(sealed.receipt!.unexplained.details.filter((item: { id?: string }) => item.id === month.id).map((item: { reason: string }) => item.reason).join('\n'))
    .toMatch(/the reference completed calendar has no eligible cache-backed refresh/);
  expect(sealed.receipt!.restartHistories.surviving).toBe(0);
}, HEAVY_TIMEOUT_MS * 2);
