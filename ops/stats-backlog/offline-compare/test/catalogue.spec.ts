import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';

import { HOURLY_HISTORY_ASSETS, assetHourlyCloseId } from '../../../../src/worker/hourly-history.js';
import { at, buildBase, closeHour, HEAVY_TIMEOUT_MS, runTool, scratch, timeFor, withRepository, writeEvidence } from './helpers.js';

vi.hoisted(() => vi.stubEnv('OFFLINE_COMPARE_TEST_HOUR_GAP', '1'));

it('rejects an unchanged catalogue restamped at the second of two genuine boundaries', async () => {
  const root = scratch('catalogue');
  try {
    const evidence = writeEvidence(join(root, 'evidence'));
    const privateDirectory = join(root, 'private'), referenceDirectory = join(root, 'reference');
    await buildBase(root, undefined, { keepCommon: false });
    const before = at(94);
    for (const directory of [privateDirectory, referenceDirectory]) await withRepository(directory, async (repo) => {
      const rows = [];
      for (const { id, symbol } of HOURLY_HISTORY_ASSETS) {
        const previous = await repo.get('assetSnapshots', assetHourlyCloseId(id, timeFor(before)));
        rows.push(closeHour(previous, id, before, symbol));
      }
      await repo.upsertMany(rows);
    });
    const compare = (file: string) => runTool({ privateDirectory, referenceDirectory, evidence, out: join(root, file) });
    const control = compare('control.json');
    expect(control.status, JSON.stringify(control.receipt?.error ?? control.receipt?.unexplained?.details)).toBe(0);
    expect(control.receipt!.requiredIdenticalEvidence.hourlyCloses.mandatory).toMatchObject({ boundaries: 2, rowsChecked: 14, replayed: 28 });
    for (const directory of [privateDirectory, referenceDirectory]) await withRepository(directory, async (repo) => {
      const catalogue = (await repo.get('updatesStreams', 'hourlyHistoryTargets-v1'))!;
      await repo.upsert({ ...catalogue, blockHeight: before + 1, timestamp: timeFor(before + 1) });
    });
    const result = compare('restamped.json');
    expect(result.status, JSON.stringify(result.receipt?.error ?? result.receipt?.unexplained?.details)).toBe(1);
    expect(result.receipt!.unexplained.details).toContainEqual(expect.objectContaining({
      id: 'hourlyHistoryTargets-v1', reason: expect.stringMatching(/preceding boundary already held every target/),
    }));
    expect(control.receipt!.requiredIdenticalEvidence.hourlyCloses.claimsChecked).toBe(28);
  } finally { rmSync(root, { recursive: true, force: true }); vi.unstubAllEnvs(); }
}, HEAVY_TIMEOUT_MS * 2);
