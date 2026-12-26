import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createMaterializationBudgetedRepository } from '../src/graphql/materialization-budget.js';
import { MemoryRepository } from '../src/repository/memory.js';
import type { IndexerDocument } from '../src/repository/types.js';
import { STATS_CURSOR_ID, statsEvidenceDigest, type StatsRecoveryAdmission } from '../src/stats-recovery.js';
import { accountCreationMarker, loadAccountCreationPrefix, observeAccountCreationCoverage, parseAccountCreationPrefix, projectAccountCreations, provenAccountCreations } from '../src/account-creation-coverage.js';

const hash = (height: number) => '0x' + height.toString(16).padStart(64, '0');
// A synthetic unit-test admission only; it is never deployment evidence.
const admission = { prefix: { block: 100, timestamp: 1000, hash: hash(100) },
  policy: { checkpoint: { block: 100 } }, entitlementsReady: false } as unknown as StatsRecoveryAdmission;
const pin = statsEvidenceDigest(admission);
const raw = { schema: 'pi-account-creation-prefix-v1', admissionDigest: pin, startBlock: 101,
  startParentHash: hash(100), startParentTimestamp: 1000, throughBlock: 104, throughHash: hash(104), throughTimestamp: 1040,
  sourceSha256: 'f'.repeat(64), counts: [[102, 1020, 1]] };
const parse = (value = raw) => { const bytes = Buffer.from(JSON.stringify(value));
  return parseAccountCreationPrefix(bytes, createHash('sha256').update(bytes).digest('hex'), admission); };
const block = (height: number, creations?: number): IndexerDocument => ({ collection: 'networkSnapshots', id: `block-${height}`,
  blockHeight: height, timestamp: height * 10, data: { id: `block-${height}`, type: 'BLOCK', timestamp: height * 10, accounts: null,
    ...(creations === undefined ? {} : { accountCreationEvents: accountCreationMarker(hash(height), hash(height - 1), creations, pin) }) } });
const calendar = (start: number, end: number, cap = 108): IndexerDocument => ({ collection: 'networkSnapshots', id: `calendar-${start}-${end}`,
  blockHeight: cap, timestamp: cap * 10, data: { type: 'HOUR', accounts: null, flowAggregation: 'CALENDAR',
    flowBucketStart: start, flowBucketEnd: end, flowThroughBlock: cap } });
async function fixture() {
  const repo = new MemoryRepository();
  await repo.upsertMany([...[100,101,102,103,104].map(h => block(h)), block(105,2),block(106,0),block(107,1),block(108,0),
    { collection: 'updatesStreams', id: STATS_CURSOR_ID, blockHeight: 108, timestamp: null,
      data: { id: STATS_CURSOR_ID, admissionDigest: pin, block: 108, blockTimestamp: 1080, hash: hash(108), entitlementsReady: false } }]);
  let previous: IndexerDocument = { collection: 'updatesStreams', id: STATS_CURSOR_ID, blockHeight: 104, timestamp: null,
    data: { id: STATS_CURSOR_ID, admissionDigest: pin, block: 104, blockTimestamp: 1040, hash: hash(104), entitlementsReady: false } };
  for (let height = 105; height <= 108; height++) {
    const next: IndexerDocument = { ...previous, blockHeight: height, data: { id: STATS_CURSOR_ID, admissionDigest: pin,
      block: height, blockTimestamp: height * 10, hash: hash(height), parentHash: hash(height - 1), entitlementsReady: false } };
    observeAccountCreationCoverage(previous,next,parse());previous=next;
  }
  await repo.upsert(previous);
  return repo;
}
async function counts(repo: MemoryRepository, rows: IndexerDocument[]) {
  return (await projectAccountCreations(repo, parse(), rows)).map(row => provenAccountCreations(row.data));
}
describe('finalized account-creation coverage', () => {
  it('combines a proved prefix and atomically marked tail without personal entitlements or owner rows', async () => {
    const repo = await fixture();
    expect(await counts(repo,[block(102),block(103),calendar(1001,1081),calendar(1001,1041,104)])).toEqual([1,0,4,1]);
    expect(await repo.list('accountMeta')).toEqual([]);
    expect(await repo.list('accountPointSystems')).toEqual([]);
    expect((await repo.get('updatesStreams',STATS_CURSOR_ID))?.data.entitlementsReady).toBe(false);
  });
  it('returns zero for a fully bracketed quiet interval and excludes the right boundary', async () => {
    const repo = await fixture();
    expect(await counts(repo,[calendar(1031,1040),calendar(1020,1021),calendar(1021,1030)])).toEqual([0,1,0]);
  });
  it('uses the next canonical block to prove a closed hour without counting its boundary events', async () => {
    const repo = new MemoryRepository();
    const evidence = parse({ ...raw, startBlock: 28306000, startParentHash: hash(28305999), startParentTimestamp: 1794255162,
      throughBlock: 28315492, throughHash: hash(28315492), throughTimestamp: 1794319200,
      counts: [[28315078,1794316404,1],[28315491,1794319200,7],[28315492,1794319200,3]] });
    const exact = (height: number, timestamp: number): IndexerDocument => ({ ...block(height), timestamp,
      data: { ...block(height).data, timestamp } });
    await repo.upsertMany([exact(28314958,1794315594),exact(28315078,1794316404),exact(28315489,1794319188),
      exact(28315490,1794319194),exact(28315491,1794319200),exact(28315492,1794319200),
      { collection:'updatesStreams',id:STATS_CURSOR_ID,blockHeight:28315492,timestamp:null,
        data:{id:STATS_CURSOR_ID,admissionDigest:pin,block:28315492,hash:hash(28315492),blockTimestamp:1794319200,entitlementsReady:false} }]);
    const hour = calendar(1794315600,1794319200,28315490);
    hour.timestamp = 1794319176; // Stored calendar row clock predates its final included BLOCK.
    const incomplete = { ...hour, data:{...hour.data,flowThroughBlock:28315488} };
    const projected = await projectAccountCreations(repo,evidence,[hour,incomplete]);
    expect(projected.map(row => provenAccountCreations(row.data))).toEqual([1,null]);
  });
  it('requires the closed-bucket cap to cover every block before the next witness', async () => {
    const repo = await fixture();
    expect(await counts(repo,[calendar(1001,1035,103),calendar(1001,1035,102),calendar(1041,1065,106)])).toEqual([1,null,2]);
  });
  it('does not infer a complete final second from an older cap when later blocks share that second', async () => {
    const repo = await fixture();
    for (const height of [107,108]) {
      const row = block(height,height === 107 ? 1 : 0);row.timestamp=1060;row.data.timestamp=1060;await repo.upsert(row);
    }
    const cursor = (await repo.get('updatesStreams',STATS_CURSOR_ID))!;
    cursor.data.blockTimestamp=1060;
    (cursor.data.accountCreationCoverage as Record<string,unknown>).throughTimestamp=1060;
    await repo.upsert(cursor);
    expect(await counts(repo,[calendar(1041,1061,106),calendar(1041,1061,108)])).toEqual([null,3]);
  });
  it('preserves missing history as null even when legacy participation says zero', async () => {
    const repo = await fixture(), old = calendar(990,1081);old.data.accounts=0;
    expect(await counts(repo,[old,block(100),calendar(1000,1021)])).toEqual([null,null,null]);
    expect(provenAccountCreations({accountCreations:0,accountCreationEvents:{version:1,count:0}})).toBeNull();
    expect(await projectAccountCreations(repo,null,[old])).toEqual([old]);
  });
  it('fails closed on a missing or wrong-admission marker without poisoning covered prefix rows', async () => {
    const repo = await fixture();await repo.upsert(block(106));
    expect(await counts(repo,[calendar(1001,1081),calendar(1001,1041,104),block(106)])).toEqual([null,1,null]);
    const wrong = block(106,0);(wrong.data.accountCreationEvents as Record<string,unknown>).admissionDigest='e'.repeat(64);
    await repo.upsert(wrong);expect(await counts(repo,[calendar(1041,1081)])).toEqual([null]);
  });
  it('checks contiguous heights, linked tail hashes and terminal cursor hash', async () => {
    const repo = await fixture(), wrong = block(106,0);
    (wrong.data.accountCreationEvents as Record<string,unknown>).parentHash=hash(999);await repo.upsert(wrong);
    expect(await counts(repo,[calendar(1041,1081)])).toEqual([null]);
    await repo.upsert(block(106,0));const last=block(108,0);
    (last.data.accountCreationEvents as Record<string,unknown>).blockHash=hash(999);await repo.upsert(last);
    expect(await counts(repo,[block(108),calendar(1041,1081)])).toEqual([null,null]);
  });
  it('rejects a prefix from another admission, unordered rows, malformed counts and changed bytes', () => {
    expect(() => parse({...raw, admissionDigest:'e'.repeat(64)})).toThrow();
    expect(() => parse({...raw, counts:[[102,1020,1],[102,1020,1]]})).toThrow();
    expect(() => parse({...raw, counts:[[102,1020,0]]})).toThrow();
    expect(() => parse({...raw, counts:[[105,1050,1]]})).toThrow();
    expect(() => parse({...raw, startBlock:100})).toThrow();
    expect(() => parseAccountCreationPrefix(Buffer.from(JSON.stringify(raw)),'e'.repeat(64),admission)).toThrow();
  });
  it('rejects malformed marker metadata instead of manufacturing a zero', () => {
    expect(() => accountCreationMarker(hash(1),hash(2),-1,pin)).toThrow();
    expect(() => accountCreationMarker(hash(1),'0x',0,pin)).toThrow();
    expect(() => accountCreationMarker(hash(1),hash(2),0,'x')).toThrow();
  });
  it('seeds coverage only at a proven boundary and never bridges a restart gap', () => {
    const before: IndexerDocument = { collection:'updatesStreams',id:STATS_CURSOR_ID,blockHeight:104,timestamp:null,
      data:{id:STATS_CURSOR_ID,admissionDigest:pin,block:104,hash:hash(104),blockTimestamp:1040,entitlementsReady:false} };
    const next: IndexerDocument = {...before,blockHeight:105,data:{...before.data,block:105,hash:hash(105),parentHash:hash(104),blockTimestamp:1050}};
    observeAccountCreationCoverage(before,next,parse());expect(next.data.accountCreationCoverage).toMatchObject({throughBlock:105,prefixSha256:parse().sha256});
    const gap={...next,data:{...next.data}};delete gap.data.accountCreationCoverage;
    const later:IndexerDocument={...gap,blockHeight:106,data:{...gap.data,block:106,hash:hash(106),parentHash:hash(105),blockTimestamp:1060}};
    observeAccountCreationCoverage(gap,later,parse());expect(later.data.accountCreationCoverage).toBeUndefined();
    const resumed:IndexerDocument={...later,data:{...later.data}};
    observeAccountCreationCoverage(next,resumed,parse());expect(resumed.data.accountCreationCoverage).toMatchObject({throughBlock:106});
  });
  it('uses cached sparse counts and only reads the newly appended block at the next cursor', async () => {
    const repo=await fixture();const query=vi.spyOn(repo,'query');
    expect(await counts(repo,[calendar(1041,1081)])).toEqual([3]);
    const scans=()=>query.mock.calls.filter(([,args])=>Array.isArray(args?.orderBy) && args.orderBy[0]==='BLOCK_HEIGHT_ASC');
    expect(scans()).toHaveLength(1);
    expect(await counts(repo,[calendar(1041,1081)])).toEqual([3]);expect(scans()).toHaveLength(1);
    const previous=(await repo.get('updatesStreams',STATS_CURSOR_ID))!;
    const next:IndexerDocument={...previous,blockHeight:109,data:{...previous.data,block:109,hash:hash(109),parentHash:hash(108),blockTimestamp:1090}};
    observeAccountCreationCoverage(previous,next,parse());await repo.upsertMany([next,block(109,2)]);
    expect(await counts(repo,[calendar(1041,1091,109)])).toEqual([5]);
    expect(scans()).toHaveLength(2);expect(scans()[1]![1]?.filter?.blockHeight).toEqual({greaterThanOrEqualTo:109,lessThanOrEqualTo:109});
  });
  it('shares validated counts across request wrappers but keeps reads budgeted and invalidates a replaced head', async () => {
    const repo = await fixture(), prefix = parse();
    const query = vi.spyOn(repo, 'query');
    const scans = () => query.mock.calls.filter(([, args]) => Array.isArray(args.orderBy) && args.orderBy[0] === 'BLOCK_HEIGHT_ASC');
    const read = async (bytes = 1_000_000) => {
      const { repository, budget } = createMaterializationBudgetedRepository(repo, bytes);
      const [row] = await projectAccountCreations(repository, prefix, [calendar(1041, 1081)], repo);
      return { count: provenAccountCreations(row!.data), charged: budget.usedBytes };
    };
    const cold = await read(), warm = await read();
    expect([cold.count, warm.count]).toEqual([3, 3]);
    expect(warm.charged).toBeGreaterThan(0);
    expect(warm.charged).toBeLessThan(cold.charged);
    expect(scans()).toHaveLength(1);
    await expect(read(1)).rejects.toMatchObject({ extensions: { code: 'GRAPHQL_EXECUTION_MEMORY_LIMIT_EXCEEDED' } });
    const cursor = (await repo.get('updatesStreams', STATS_CURSOR_ID))!;
    cursor.data.hash = hash(900);
    (cursor.data.accountCreationCoverage as Record<string, unknown>).throughHash = hash(900);
    await repo.upsert(cursor);
    expect((await read()).count).toBeNull();
    expect(scans()).toHaveLength(2);
  });

  it('does not share pending reads or their budget failures between operations', async () => {
    const repo = await fixture(), prefix = parse();
    const first = createMaterializationBudgetedRepository(repo, 1_000_000).repository;
    const second = createMaterializationBudgetedRepository(repo, 1_000_000).repository;
    let release!: () => void, enter!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const original = first.query!;
    vi.spyOn(first, 'query').mockImplementation(async (collection, args) => {
      if (Array.isArray(args.orderBy) && args.orderBy[0] === 'BLOCK_HEIGHT_ASC') {
        enter();
        await gate;
        throw new Error('first operation exhausted its budget');
      }
      return original(collection, args);
    });
    const pending = projectAccountCreations(first, prefix, [calendar(1041, 1081)], repo);
    await entered;
    const other = projectAccountCreations(second, prefix, [calendar(1041, 1081)], repo);
    await new Promise<void>(resolve => setImmediate(resolve));
    release();
    await expect(pending).rejects.toThrow('first operation exhausted');
    const [row] = await other;
    expect(provenAccountCreations(row!.data)).toBe(3);
  });

  it('yields to queued work between costly BLOCK pages while keeping exact counts', async () => {
    const repo = await fixture(), original = repo.query.bind(repo);
    let clock = 0, pages = 0, turns = 0;
    const now = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    try {
      vi.spyOn(repo, 'query').mockImplementation(async (collection, args) => {
        if (!Array.isArray(args.orderBy) || args.orderBy[0] !== 'BLOCK_HEIGHT_ASC') return original(collection, args);
        expect(turns).toBe(pages++);
        if (pages < 4) setImmediate(() => { turns++; });
        clock += 20;
        return original(collection, { ...args, first: 1 });
      });
      expect(await counts(repo, [calendar(1041, 1081)])).toEqual([3]);
      expect(pages).toBe(4);
    } finally { now.mockRestore(); }
  });

  it('requires the atomic coverage cursor and does not expire based on distance from the prefix', async () => {
    const repo=await fixture();const previous=(await repo.get('updatesStreams',STATS_CURSOR_ID))!;
    const height=600105;
    const next:IndexerDocument={...previous,blockHeight:height,data:{...previous.data,block:height,hash:hash(height),blockTimestamp:height*10,
      accountCreationCoverage:{...(previous.data.accountCreationCoverage as Record<string,unknown>),throughBlock:height,throughHash:hash(height),throughTimestamp:height*10}}};
    await repo.upsertMany([next,block(height,1)]);expect(await counts(repo,[block(height)])).toEqual([1]);
    const changed={...next,data:{...next.data}};delete changed.data.accountCreationCoverage;await repo.upsert(changed);
    expect(await counts(repo,[block(height)])).toEqual([null]);
  });

  it('loads only complete explicit pinned configuration and rejects symlinks or changed bytes', () => {
    const dir=mkdtempSync(join(tmpdir(),'account-prefix-'));
    try {
      const file=join(dir,'prefix.json'),bytes=JSON.stringify(raw);writeFileSync(file,bytes);
      const env={STATS_ACCOUNT_CREATION_FILE:file,STATS_ACCOUNT_CREATION_SHA256:createHash('sha256').update(bytes).digest('hex')};
      expect(loadAccountCreationPrefix(admission,env)?.counts).toEqual([[102,1020,1]]);
      expect(loadAccountCreationPrefix(admission,{})).toBeNull();
      expect(()=>loadAccountCreationPrefix(undefined,env)).toThrow();
      expect(()=>loadAccountCreationPrefix(admission,{STATS_ACCOUNT_CREATION_FILE:file})).toThrow();
      const link=join(dir,'link');symlinkSync(file,link);
      expect(()=>loadAccountCreationPrefix(admission,{...env,STATS_ACCOUNT_CREATION_FILE:link})).toThrow();
      writeFileSync(file,bytes+' ');expect(()=>loadAccountCreationPrefix(admission,env)).toThrow();
    }finally{rmSync(dir,{recursive:true,force:true});}
  });

  it('serializes three overlapping waiters so only one suffix extension is read', async () => {
    const repo=await fixture(),original=repo.query.bind(repo);
    let enterFirst!:()=>void,enterSecond!:()=>void,releaseFirst!:()=>void,releaseSecond!:()=>void;
    const firstEntered=new Promise<void>(resolve=>{enterFirst=resolve;});
    const secondEntered=new Promise<void>(resolve=>{enterSecond=resolve;});
    const firstGate=new Promise<void>(resolve=>{releaseFirst=resolve;});
    const secondGate=new Promise<void>(resolve=>{releaseSecond=resolve;});
    let scans=0;
    vi.spyOn(repo,'query').mockImplementation(async (collection,args)=>{
      if(Array.isArray(args?.orderBy)&&args.orderBy[0]==='BLOCK_HEIGHT_ASC'){
        scans++;
        if(scans===1){enterFirst();await firstGate;}
        else if(scans===2){enterSecond();await secondGate;}
      }
      return original(collection,args);
    });
    const first=counts(repo,[calendar(1041,1061,106)]);await firstEntered;
    const second=counts(repo,[calendar(1041,1081,108)]);
    // Register the wider waiter first despite its additional terminal-boundary read.
    await new Promise<void>(resolve=>setImmediate(resolve));
    const third=counts(repo,[calendar(1041,1071,107)]);
    await new Promise<void>(resolve=>setImmediate(resolve));releaseFirst();await secondEntered;
    await new Promise<void>(resolve=>setImmediate(resolve));expect(scans).toBe(2);releaseSecond();
    expect(await Promise.all([first,second,third])).toEqual([[2],[3],[3]]);expect(scans).toBe(2);
  });

});
