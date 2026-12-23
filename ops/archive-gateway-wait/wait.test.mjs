import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_RELEASES, PASSES, WINDOW_SECONDS, pacingDelay, recentReleases, waitForArchive } from './wait.mjs';

/** The writer's systemd rule: a start is refused when three already began within 30 minutes. */
const LIMIT = { starts: 3, seconds: 30 * 60 };

/** Simulated clock: `down(t)` says whether the archive fails at second `t`. */
function world(down, start = 10_000) {
  const state = { t: start, releases: [], logs: [], checks: 0 };
  state.deps = {
    now: () => state.t,
    wait: async (ms) => { state.t += ms / 1_000; },
    verify: async () => { state.checks += 1; state.t += 1; if (down(state.t)) throw Error('Archive status 503'); },
    load: async () => state.releases,
    save: async (value) => { state.releases = value; },
    log: (message) => state.logs.push(message),
  };
  return state;
}

test('a healthy archive releases the gateway after consecutive passes', async () => {
  const w = world(() => false);
  const result = await waitForArchive(w.deps);
  assert.equal(w.checks, PASSES);
  assert.equal(result.failures, 0);
  assert.ok(w.t - 10_000 < 20, 'a normal start stays short');
  assert.equal(w.releases.length, 1);
});

test('an outage of any length costs one release', async () => {
  for (const seconds of [60, 330, 4 * 3_600]) {
    const w = world((t) => t < 10_000 + seconds);
    await waitForArchive(w.deps);
    assert.equal(w.releases.length, 1);
    assert.ok(w.t >= 10_000 + seconds && w.t < 10_000 + seconds + 45, 'it recovers soon after the archive');
    assert.ok(w.logs.length <= 3 + seconds / 300, 'logging stays bounded');
  }
});

test('passes must be consecutive', async () => {
  let call = 0;
  const pattern = [true, true, false, true, false, true, true, true];
  const w = world(() => false);
  w.deps.verify = async () => { if (!pattern[call++]) throw Error('blip'); };
  assert.equal((await waitForArchive(w.deps)).failures, 2);
  assert.equal(call, pattern.length);
});

test('an identity mismatch never releases the gateway', async () => {
  const w = world(() => false);
  let calls = 0;
  const stop = Error('end of test');
  w.deps.verify = async () => { calls += 1; throw Error('Archive/recovery shared checkpoint mismatch'); };
  w.deps.wait = async (ms) => { w.t += ms / 1_000; if (calls >= 500) throw stop; };
  await assert.rejects(waitForArchive(w.deps), stop);
  assert.equal(w.releases.length, 0);
});

test('a flapping archive never exceeds the writer start limit', async () => {
  // The gateway fails again 40 s after every release, for a whole day.
  const w = world(() => false);
  const starts = [];
  while (w.t < 10_000 + 86_400) {
    await waitForArchive(w.deps);
    starts.push(w.t);
    w.t += 40 + 10;
  }
  for (const at of starts) {
    const recent = starts.filter((other) => other <= at && at - other < LIMIT.seconds);
    assert.ok(recent.length <= MAX_RELEASES && recent.length < LIMIT.starts);
  }
  assert.ok(starts.length > 80, 'it keeps recovering all day');
});

test('pacing ignores damaged, future and expired records', () => {
  for (const value of [null, {}, 'x', [Number.NaN, 'a', null, -5], [9e9, 9e9 + 1], [1, 2]]) {
    assert.equal(pacingDelay(value, 10_000), 0);
  }
  assert.deepEqual(recentReleases([9_990, 5, 9_000], 10_000), [9_000, 9_990]);
  assert.equal(pacingDelay([9_000, 9_990], 10_000), WINDOW_SECONDS - 1_000);
});

test('a failed record does not keep a verified gateway closed', async () => {
  const w = world(() => false);
  w.deps.save = async () => { throw Error('read-only'); };
  await waitForArchive(w.deps);
  assert.ok(w.logs.some((line) => line.includes('not recorded')));
});
