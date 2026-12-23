import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync, chmodSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loadHistoricalTonswapCampaign, matchesHistoricalTonswapAnchors, readHistoricalTonswapActivity } from '../src/public-burn-activity.js';
import { STATS_CURSOR_ID, statsEvidenceDigest, type StatsRecoveryAdmission } from '../src/stats-recovery.js';
import { TONSWAP_START_BLOCK } from '../src/tonswap-burn.js';
import { ChainIndexer } from '../src/worker/chain.js';
import type { IndexerDocument } from '../src/repository/types.js';

const mocked = vi.hoisted(() => ({ uid:0 }));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, fstatSync: (fd:number) => Object.assign(fs.fstatSync(fd),{uid:mocked.uid}) };
});
const hash = (n:string) => '0x'+n.repeat(64);
const admission = {prefix:{block:28_191_816,timestamp:1792939554},policy:{genesisHash:hash('1'),policyHash:hash('2')}} as unknown as StatsRecoveryAdmission;
const activity = {startBlock:TONSWAP_START_BLOCK,throughBlock:27_728_669,throughTimestamp:1790028576,burnCount:28,burnedXor:'10263.4',tonswapCount:28,tonswapXor:'10263.4'};
const record = {schema:'pi-historical-burn-campaign-prefix-v1',genesisHash:hash('1'),policyHash:hash('2'),admissionDigest:statsEvidenceDigest(admission),
  ...activity,startParentHash:hash('3'),throughHash:hash('4'),sourceSha256:'a'.repeat(64)};
const digest = (data:string) => createHash('sha256').update(data).digest('hex');
const prefix = {activity,admissionDigest:record.admissionDigest,startParentHash:record.startParentHash,throughHash:record.throughHash,sha256:digest(JSON.stringify(record))};
const cursor = {collection:'updatesStreams',id:STATS_CURSOR_ID,blockHeight:28_300_000,data:{id:STATS_CURSOR_ID,block:28_300_000,hash:hash('6'),
  blockTimestamp:1794200000,admissionDigest:record.admissionDigest,tonswapCampaignSha256:prefix.sha256,entitlementsReady:false}} as IndexerDocument;

describe('historical public TONSWAP campaign interval',() => {
  it('requires the pinned root-owned file, exact campaign start and complete canonical aggregate fields',() => {
    const dir=mkdtempSync(join(tmpdir(),'ps-history-campaign-'));
    try {
      const path=join(dir,'archive.json'),link=join(dir,'link');
      const load=(text:string) => {writeFileSync(path,text,{mode:0o600});return loadHistoricalTonswapCampaign(admission,{PUBLIC_TONSWAP_CAMPAIGN_PATH:path,PUBLIC_TONSWAP_CAMPAIGN_SHA256:digest(text)});};
      const text=JSON.stringify(record);
      expect(load(text)).toEqual(prefix);
      for(const change of [{startBlock:TONSWAP_START_BLOCK+1},{throughBlock:TONSWAP_START_BLOCK-1},{throughBlock:admission.prefix.block+1},
        {throughTimestamp:admission.prefix.timestamp+1},{burnedXor:'10263.40'},{burnCount:27},{tonswapXor:'10263.3'},{sourceSha256:''},{admissionDigest:'f'.repeat(64)},{owner:'account'}]) {
        expect(()=>load(JSON.stringify({...record,...change}))).toThrow();
      }
      expect(()=>load(text.replace('"schema":','"schema":"same","schema":'))).toThrow();
      expect(loadHistoricalTonswapCampaign(null,{})).toBeNull();
      expect(()=>loadHistoricalTonswapCampaign(null,{PUBLIC_TONSWAP_CAMPAIGN_PATH:path})).toThrow();
      expect(()=>loadHistoricalTonswapCampaign(admission,{PUBLIC_TONSWAP_CAMPAIGN_PATH:path,PUBLIC_TONSWAP_CAMPAIGN_SHA256:'a'.repeat(64)})).toThrow();
      mocked.uid=42;expect(()=>load(text)).toThrow();mocked.uid=0;
      chmodSync(path,0o666);expect(()=>load(text)).toThrow();symlinkSync(path,link);
      expect(()=>loadHistoricalTonswapCampaign(admission,{PUBLIC_TONSWAP_CAMPAIGN_PATH:link,PUBLIC_TONSWAP_CAMPAIGN_SHA256:prefix.sha256})).toThrow();
    } finally {mocked.uid=0;rmSync(dir,{recursive:true,force:true});}
  });
  it('checks both boundary hashes and the historical end timestamp, and the worker retries failed confirmation',async () => {
    const h=vi.fn(async (n:number)=> n===activity.throughBlock?hash('4'):hash('3'));
    const t=vi.fn(async()=>activity.throughTimestamp);
    expect(await matchesHistoricalTonswapAnchors(prefix,h,t)).toBe(true);
    expect(h.mock.calls.map(c=>c[0])).toEqual([TONSWAP_START_BLOCK-1,activity.throughBlock]);
    expect(await matchesHistoricalTonswapAnchors(prefix,async()=>hash('5'),t)).toBe(false);
    expect(await matchesHistoricalTonswapAnchors(prefix,h,async()=>42)).toBe(false);
    const w=Object.create(ChainIndexer.prototype);
    w.historicalTonswapCampaign=prefix;w.historicalTonswapRetryAt=0;w.historicalTonswapVerified=false;
    w.withRpcTimeout=(request:()=>unknown)=>request();w.api={rpc:{chain:{getBlockHash:async(n:number)=>({toHex:()=>n===activity.throughBlock?hash('4'):hash('3')})}}};
    w.fetchBlockTimestamp=vi.fn().mockRejectedValueOnce(new Error('archive unavailable')).mockResolvedValue(activity.throughTimestamp);
    expect(await w.verifyHistoricalTonswapCampaign()).toBe(false);expect(await w.verifyHistoricalTonswapCampaign()).toBe(false);
    w.historicalTonswapRetryAt=0;expect(await w.verifyHistoricalTonswapCampaign()).toBe(true);
    expect(await w.verifyHistoricalTonswapCampaign()).toBe(true);expect(w.fetchBlockTimestamp).toHaveBeenCalledTimes(2);
  });
  it('returns the historical interval at a later checkpoint only for this exact cursor and recovery admission',() => {
    expect(readHistoricalTonswapActivity(prefix,cursor,admission)).toEqual(activity);
    expect(readHistoricalTonswapActivity(null,cursor,admission)).toBeNull();
    for(const data of [{tonswapCampaignSha256:null},{entitlementsReady:true},{block:1},{hash:hash('0')},{blockTimestamp:1},{admissionDigest:'f'.repeat(64)}]) {
      expect(readHistoricalTonswapActivity(prefix,{...cursor,data:{...cursor.data,...data}},admission)).toBeNull();
    }
  });
});
