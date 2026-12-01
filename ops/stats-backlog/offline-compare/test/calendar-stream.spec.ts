import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';

// At midnight the writer advances 306 seconds. The retained DEFAULT is now two buckets behind the next
// cached refresh, while the preceding HOUR and DAY can both be completed by that later refresh.
vi.hoisted(() => { process.env.OFFLINE_COMPARE_TEST_MIDNIGHT_GAP = '1'; });
import { at, buildBase, HEAVY_TIMEOUT_MS, networkAggregate, runTool, scratch, useEvidence, withRepository, writeEvidence } from './helpers.js';

afterAll(() => { delete process.env.OFFLINE_COMPARE_TEST_MIDNIGHT_GAP; useEvidence(null); });

it('attributes a completed HOUR and DAY to the later seal of a streaming refresh', async () => {
  const root = scratch('streaming-midnight');
  try {
    await buildBase(root, undefined, { keepCommon: false });
    useEvidence(writeEvidence(join(root, 'evidence')));
    const pair = { privateDirectory: join(root, 'private'), referenceDirectory: join(root, 'reference') };
    const run = (name: string) => runTool({ ...pair, out: join(root, name + '.json') });
    const control = run('control');
    expect(control.status, JSON.stringify(control.receipt?.unexplained)).toBe(0);
    const full = networkAggregate('DEFAULT', at(50));
    const { calendarFlows: _open, ...streamed } = full.data;
    await withRepository(pair.referenceDirectory, async (repository) => {
      await repository.upsert({ ...full, data: streamed });
      for (const type of ['HOUR', 'DAY'] as const) {
        const row = await repository.get('networkSnapshots', networkAggregate(type, at(50)).id);
        expect(row?.blockHeight).toBe(at(50));
        expect(row?.data.calendarFlows).toMatchObject({ complete: true, throughBlock: at(64) });
      }
    });
    const result = run('later-seal');
    expect(result.status, JSON.stringify(result.receipt?.unexplained)).toBe(0);
    expect(result.receipt!.requiredIdenticalEvidence.calendarSeals.reference.refreshesStreamed).toBeGreaterThan(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, HEAVY_TIMEOUT_MS);
