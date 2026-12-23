import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
const f = vi.hoisted(() => ({ uid: 0, mode: 0o755, symlink: false, changedPath: false, realFiles: false,
  files: new Map<string, Buffer>(), reads: [] as string[], now: 1000 }));
// Synthetic root-owned evidence; `realFiles` routes the bounded reader to the real filesystem instead.
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, lstat: async () => ({ uid: f.uid, mode: f.mode, isSymbolicLink: () => f.symlink }),
    realpath: async (path: string) => f.changedPath ? `${path}-changed` : path,
    open: async (path: string, flags: number) => {
      if (f.realFiles) return actual.open(path, flags);
      f.reads.push(path);
      const bytes = f.files.get(path) ?? Buffer.from('{}'), stat = { isFile: () => true, size: bytes.length, mtimeMs: 1, ctimeMs: 1 };
      return { stat: async () => stat, close: async () => undefined,
        read: async (raw: Buffer, offset: number, length: number, position: number) =>
          ({ bytesRead: bytes.copy(raw, offset, position, position + length) }) };
    } };
});
vi.mock('../src/scripts/ovh-stats-parent.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/scripts/ovh-stats-parent.js')>(),
  currentOvhParentObservation: () => ({ parentPid: () => 300, identity: () => ({ pid: 300, uid: 0, realUid: 0,
    startTicks: '123456', commandSha256: 'a'.repeat(64) }), availableBytes: () => BigInt(102 * 1024 ** 3), now: () => f.now }),
}));
import { OVH_STATS_EVIDENCE, OVH_STATS_DATABASE, ovhEvidenceSha256 } from '../src/ovh-stats-recovery-admission.js';
import { readOvhStatsEvidence, readOvhStatsQualification, readOvhStatsParent, ovhStatsOperationRequest,
  readStatsQualificationFile, requireOvhStatsUser } from '../src/scripts/ovh-stats-evidence.js';
const raw = (value: unknown) => Buffer.from(JSON.stringify(value));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); Object.assign(f, { uid: 0, mode: 0o755,
  symlink: false, changedPath: false, realFiles: false, now: 1000 }); f.files.clear(); f.reads.length = 0; });
describe('OVH root-owned evidence boundary', () => {
  it('reads only the five fixed qualification artifacts through the bounded reader', async () => {
    const proofs = await readOvhStatsQualification(); expect(Object.keys(proofs)).toHaveLength(5);
    expect(f.reads).toEqual(['database-files.json', 'source-native.json', 'source-copy.json', 'normalized-before.json', 'qualification.json']
      .map(name => `${OVH_STATS_EVIDENCE}/${name}`));
  });
  it.each([{ uid: 995 }, { mode: 0o775 }, { symlink: true }, { changedPath: true }])('rejects %j before reading proof bytes', async change => {
    Object.assign(f, change); await expect(readOvhStatsEvidence('source-copy.json')).rejects.toThrow('ownership/path');
    expect(f.reads).toHaveLength(0);
  });
  it('rejects filename traversal and non-json evidence', async () => {
    for (const name of ['../source-copy.json', 'source-copy.txt', 'a/b.json']) await expect(readOvhStatsEvidence(name)).rejects.toThrow('name');
  });
  it('binds the exact request bytes and actual phase pins before returning the live parent guard', async () => {
    const request = raw(ovhStatsOperationRequest('initializer', 'c'.repeat(64)));
    const parent = raw({ schema: 'sora-nexus-ovh-stats-parent-v1', databasePath: OVH_STATS_DATABASE, phase: 'initializer',
      identity: { pid: 300, uid: 0, realUid: 0, startTicks: '123456', commandSha256: 'a'.repeat(64) },
      serviceUid: 995, serviceGid: 987, deadlineUnixMs: 1000 + 30 * 60 * 1000,
      minimumAvailableBytes: 100 * 1024 ** 3, drainHeadroomBytes: 1024 ** 3, operationRequestSha256: ovhEvidenceSha256(request) });
    f.files.set(`${OVH_STATS_EVIDENCE}/initializer-request.json`, request);
    f.files.set(`${OVH_STATS_EVIDENCE}/initializer-parent.json`, parent);
    const check = await readOvhStatsParent('initializer', ovhEvidenceSha256(parent), 'c'.repeat(64)); expect(check).not.toThrow();
    await expect(readOvhStatsParent('initializer', ovhEvidenceSha256(parent), 'd'.repeat(64))).rejects.toThrow('actual phase');
    f.files.set(`${OVH_STATS_EVIDENCE}/initializer-request.json`, raw(ovhStatsOperationRequest('before')));
    await expect(readOvhStatsParent('initializer', ovhEvidenceSha256(parent), 'c'.repeat(64))).rejects.toThrow('pin');
  });
  it('requires real and effective service identity', () => {
    const original = process;
    const substitute = (effectiveUid: number) => vi.stubGlobal('process', new Proxy(original, { get(target, key) {
      if (key === 'platform') return 'linux';
      if (key === 'getuid') return () => 995;
      if (key === 'geteuid') return () => effectiveUid;
      if (key === 'getgid' || key === 'getegid') return () => 987;
      return Reflect.get(target, key);
    } }));
    substitute(995); expect(requireOvhStatsUser).not.toThrow(); substitute(0); expect(requireOvhStatsUser).toThrow('UID995/GID987');
  });
});

describe('bounded Stats qualification file reader', () => {
  async function withFiles(run: (root: string) => Promise<void>) {
    f.realFiles = true;
    const root = await mkdtemp(join(tmpdir(), 'stats-qualification-file-'));
    try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
  }
  it('returns the exact bytes of a bounded regular evidence file', () => withFiles(async root => {
    await writeFile(join(root, 'retained.json'), 'retained bytes');
    expect((await readStatsQualificationFile(join(root, 'retained.json'))).toString()).toBe('retained bytes');
    await writeFile(join(root, 'empty.json'), '');
    expect(await readStatsQualificationFile(join(root, 'empty.json'))).toEqual(Buffer.alloc(0));
  }));
  it.each(['symlink', 'directory', 'missing'] as const)('rejects a %s instead of following or reading it', kind => withFiles(async root => {
    const target = join(root, 'evidence.json');
    await writeFile(join(root, 'retained.json'), 'retained bytes');
    if (kind === 'symlink') await symlink(join(root, 'retained.json'), target);
    if (kind === 'directory') await mkdir(target);
    await expect(readStatsQualificationFile(target)).rejects.toThrow(kind === 'directory' ? 'evidence file bound/type' : /ELOOP|ENOENT|symbolic/);
  }));
});
