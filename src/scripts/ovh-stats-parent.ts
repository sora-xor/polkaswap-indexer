/** Linux root-parent and disk-reserve binding for bounded private OVH preparation. */
import { createHash } from 'node:crypto';
import { readFileSync, statfsSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { OVH_STATS_DATABASE, OVH_STATS_UID, OVH_STATS_GID, parseOvhProof } from '../ovh-stats-recovery-admission.js';

export type OvhProcessIdentity = { pid: number; uid: number; realUid: number; startTicks: string; commandSha256: string };
export type OvhParentBinding = { schema: 'sora-nexus-ovh-stats-parent-v1'; databasePath: string;
  phase: 'before' | 'initializer' | 'after'; identity: OvhProcessIdentity; serviceUid: number; serviceGid: number;
  deadlineUnixMs: number; minimumAvailableBytes: number; drainHeadroomBytes: number; operationRequestSha256: string };
export type OvhParentObservation = { parentPid: () => number; identity: (pid: number) => OvhProcessIdentity;
  availableBytes: () => bigint; now: () => number };
function need(value: unknown, message: string): asserts value {
  if (!value) throw new Error(`OVH statistics parent: ${message}`);
}
/** Parse the kernel birth tick rather than a wall-clock string, and hash the exact NUL-delimited argv. */
export function parseOvhProcessIdentity(pid: number, stat: string, status: string, command: Uint8Array): OvhProcessIdentity {
  const match = stat.match(/^(\d+) \(.*\) (\S) (.+)$/s);
  const ids = status.match(/^Uid:\s+(\d+)\s+(\d+)\s+\d+\s+\d+$/m);
  need(match && Number(match[1]) === pid && ids && command.byteLength > 0, 'missing process identity');
  const fields = match[3]!.trim().split(/\s+/);
  // The tail starts at field 4 (ppid); starttime is Linux proc field 22.
  const startTicks = fields[18];
  need(startTicks && /^\d+$/.test(startTicks), 'missing process birth ticks');
  return { pid, uid: Number(ids[2]), realUid: Number(ids[1]), startTicks,
    commandSha256: createHash('sha256').update(command).digest('hex') };
}
/** Read only process identity from the current procfs; environment and credentials are never inspected. */
export function readOvhProcessIdentity(pid: number): OvhProcessIdentity {
  need(Number.isSafeInteger(pid) && pid > 1, 'invalid process id');
  return parseOvhProcessIdentity(pid, readFileSync(`/proc/${pid}/stat`, 'utf8'),
    readFileSync(`/proc/${pid}/status`, 'utf8'), readFileSync(`/proc/${pid}/cmdline`));
}
/** Bind every phase to the same original root executor with a finite deadline and at least 100 GiB reserve. */
export function ovhStatsParentGuard(raw: Uint8Array, pin: string, phase: OvhParentBinding['phase'],
  observation: OvhParentObservation): () => void {
  const v = parseOvhProof(raw, pin) as unknown as OvhParentBinding;
  const maximumMs = (phase === 'initializer' ? 31 : 181) * 60 * 1000;
  need(Object.keys(v).sort().join(',') === 'databasePath,deadlineUnixMs,drainHeadroomBytes,identity,minimumAvailableBytes,operationRequestSha256,phase,schema,serviceGid,serviceUid' &&
    v.schema === 'sora-nexus-ovh-stats-parent-v1' && v.databasePath === OVH_STATS_DATABASE && v.phase === phase &&
    v.serviceUid === OVH_STATS_UID && v.serviceGid === OVH_STATS_GID &&
    Number.isSafeInteger(v.deadlineUnixMs) && v.deadlineUnixMs > observation.now() && v.deadlineUnixMs <= observation.now() + maximumMs &&
    Number.isSafeInteger(v.minimumAvailableBytes) && v.minimumAvailableBytes >= 100 * 1024 ** 3 &&
    Number.isSafeInteger(v.drainHeadroomBytes) && v.drainHeadroomBytes >= 1024 ** 3 && v.drainHeadroomBytes <= 20 * 1024 ** 3 &&
    /^[a-f0-9]{64}$/.test(v.operationRequestSha256), 'scope/deadline/reserve differs');
  const id = v.identity;
  need(id && Object.keys(id).sort().join(',') === 'commandSha256,pid,realUid,startTicks,uid' &&
    Number.isSafeInteger(id.pid) && id.pid > 1 && id.uid === 0 && id.realUid === 0 &&
    /^\d+$/.test(id.startTicks) && /^[a-f0-9]{64}$/.test(id.commandSha256), 'invalid root parent');
  return () => {
    need(observation.now() < v.deadlineUnixMs, 'deadline reached');
    need(observation.parentPid() === id.pid && isDeepStrictEqual(observation.identity(id.pid), id) &&
      observation.parentPid() === id.pid, 'original parent disappeared or changed');
    need(observation.availableBytes() >= BigInt(v.minimumAvailableBytes) + BigInt(v.drainHeadroomBytes),
      'protected filesystem reserve/headroom reached');
  };
}
/** Concrete observations are separate from the pure guard for deterministic failure tests. */
export function currentOvhParentObservation(): OvhParentObservation {
  return { parentPid: () => process.ppid, identity: readOvhProcessIdentity,
    availableBytes: () => { const fs = statfsSync(OVH_STATS_DATABASE, { bigint: true }); return fs.bavail * fs.bsize; }, now: Date.now };
}
