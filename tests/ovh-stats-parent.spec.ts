import { describe, expect, it } from 'vitest';
import { OVH_STATS_DATABASE, ovhEvidenceSha256 } from '../src/ovh-stats-recovery-admission.js';
import { ovhStatsParentGuard, parseOvhProcessIdentity, type OvhParentBinding, type OvhParentObservation } from '../src/scripts/ovh-stats-parent.js';

function fixture() {
  const identity = { pid: 300, uid: 0, realUid: 0, startTicks: '123456', commandSha256: 'a'.repeat(64) };
  const binding: OvhParentBinding = { schema: 'sora-nexus-ovh-stats-parent-v1', databasePath: OVH_STATS_DATABASE,
    phase: 'initializer', identity, serviceUid: 995, serviceGid: 987, deadlineUnixMs: 1000 + 30 * 60 * 1000,
    minimumAvailableBytes: 100 * 1024 ** 3, drainHeadroomBytes: 1024 ** 3, operationRequestSha256: 'b'.repeat(64) };
  const observation: OvhParentObservation = { parentPid: () => 300, identity: () => identity,
    availableBytes: () => BigInt(102 * 1024 ** 3), now: () => 1000 };
  return { binding, observation };
}
const guard = (f: ReturnType<typeof fixture>) => { const raw = Buffer.from(JSON.stringify(f.binding));
  return ovhStatsParentGuard(raw, ovhEvidenceSha256(raw), 'initializer', f.observation); };
describe('OVH original root parent binding', () => {
  it('reads Linux proc birth ticks despite spaces and parentheses in command name', () => {
    const tail = Array.from({ length: 30 }, (_, i) => i === 18 ? '123456' : '1').join(' ');
    expect(parseOvhProcessIdentity(300, `300 (root (supervisor)) S ${tail}`, 'Uid:\t0\t0\t0\t0\n', Buffer.from('python3\0root.py\0')))
      .toMatchObject({ pid: 300, startTicks: '123456', uid: 0, realUid: 0 });
  });
  it('accepts a matching live root parent and sufficient reserve', () => { const f = fixture(); expect(guard(f)).not.toThrow(); });
  it.each(['pid', 'identity', 'deadline', 'reserve'] as const)('fails when %s changes after admission', kind => {
    const f = fixture(), check = guard(f);
    if (kind === 'pid') f.observation.parentPid = () => 1;
    if (kind === 'identity') f.observation.identity = () => ({ ...f.binding.identity, startTicks: '123457' });
    if (kind === 'deadline') f.observation.now = () => f.binding.deadlineUnixMs;
    if (kind === 'reserve') f.observation.availableBytes = () => BigInt(100 * 1024 ** 3);
    expect(check).toThrow();
  });
  it.each([{ minimumAvailableBytes: 99 * 1024 ** 3 }, { drainHeadroomBytes: 0 }, { serviceUid: 0 },
    { deadlineUnixMs: 1000 + 32 * 60 * 1000 }, { databasePath: '/srv/services/pi/data/canonical' },
    { phase: 'after' }])('rejects repinned unsafe scope %j', change => {
    const f = fixture(); Object.assign(f.binding, change); expect(() => guard(f)).toThrow();
  });
});
