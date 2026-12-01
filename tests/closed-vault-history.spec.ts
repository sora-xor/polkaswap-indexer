import { createHash } from 'node:crypto';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { encodeAddress } from '@polkadot/util-crypto';
import { stringCamelCase } from '@polkadot/util';
import { closedVaultFilter, loadClosedVaultHistory, matchesFinalizedVaultInventory, parseClosedVaultHistory, vaultOwner } from '../src/closed-vault-history.js';
import { statsEvidenceDigest, type StatsRecoveryAdmission } from '../src/stats-recovery.js';
import { ChainIndexer } from '../src/worker/chain.js';

const hash = (n:string) => '0x'+n.repeat(64);
const owner = encodeAddress(hash('5'),69);
// The pure archive parser consumes only the prefix and the digest of its already-validated admission.
const admission = {prefix:{block:10,timestamp:100}} as unknown as StatsRecoveryAdmission;
const row = {id:'1',type:'Type2',status:'Closed',ownerId:owner,collateralAssetId:hash('1'),debtAssetId:hash('2'),collateralAmountReturned:'123.000000000000000001',createdAtBlock:3,updatedAtBlock:11};
const archive = {schema:'pi-closed-vault-history-v1',admissionDigest:statsEvidenceDigest(admission),throughBlock:12,throughTimestamp:102,
  throughHash:hash('3'),evidenceSha256:'4'.repeat(64),lastIssued:'3',openIds:['2','3'],rows:[row]};
const parse = (data:unknown) => { const bytes=Buffer.from(JSON.stringify(data));return parseClosedVaultHistory(bytes,createHash('sha256').update(bytes).digest('hex'),admission); };
const counter = (n:bigint) => { const buf=Buffer.alloc(16);buf.writeBigUInt64LE(n);return {toRawType:()=> 'u128',toU8a:()=>buf}; };
const keys = (ids:string[]) => ids.map(v => ({args:[{toString:()=>v}]}));

it('parses only complete sorted partitions, closed statuses, canonical owners, sealed anchors and exact quantities', () => {
  expect(parse(archive).rows).toEqual([row]);
  const invalid=[{openIds:['3','2']},{openIds:['1','3']},{lastIssued:'4'},{openIds:['3','3']},{admissionDigest:'a'.repeat(64)},{throughBlock:10},
    {rows:[{...row,id:'03'}]},{rows:[{...row,type:'Other'}]},{rows:[{...row,status:'Opened'}]},{rows:[{...row,ownerId:hash('5')}]},
    {rows:[{...row,collateralAmountReturned:'1e20'}]},{rows:[{...row,updatedAtBlock:13}]},{rows:[{...row,address:owner}]}];
  for(const changed of invalid) expect(()=>parse({...archive,...changed})).toThrow();
  const duplicate=Buffer.from(JSON.stringify(archive).replace('"schema":','"schema":"duplicate","schema":'));
  expect(()=>parseClosedVaultHistory(duplicate,createHash('sha256').update(duplicate).digest('hex'),admission)).toThrow();
  expect(vaultOwner(encodeAddress(hash('5'),42))).toBe(owner);expect(vaultOwner('bad')).toBeNull();
  expect(closedVaultFilter({status:{equalTo:'Closed'}})).toBe(true);expect(closedVaultFilter({status:{in:[]}})).toBe(false);
  expect(closedVaultFilter({status:{equalTo:'Closed',notEqualTo:'Opened'}})).toBe(false);
});

it('requires a root-owned immutable regular archive with the supplied pin and rejects symlinks',async () => {
  expect(loadClosedVaultHistory(admission,{})).toBeNull();expect(()=>loadClosedVaultHistory(admission,{CLOSED_VAULT_HISTORY_FILE:'/missing'})).toThrow();
  const folder=await mkdtemp(join(tmpdir(),'vault-archive-'));try {
    const file=join(folder,'archive.json'),alias=join(folder,'symlink');const bytes=Buffer.from(JSON.stringify(archive));await writeFile(file,bytes,{mode:0o666});await symlink(file,alias);
    const pin=createHash('sha256').update(bytes).digest('hex');expect(()=>loadClosedVaultHistory(admission,{CLOSED_VAULT_HISTORY_FILE:alias,CLOSED_VAULT_HISTORY_SHA256:pin})).toThrow();
    if(process.getuid?.()!==0)expect(()=>loadClosedVaultHistory(admission,{CLOSED_VAULT_HISTORY_FILE:file,CLOSED_VAULT_HISTORY_SHA256:pin})).toThrow();
    expect(()=>loadClosedVaultHistory(admission,{CLOSED_VAULT_HISTORY_FILE:file,CLOSED_VAULT_HISTORY_SHA256:'a'.repeat(64)})).toThrow();
  }finally{await rm(folder,{recursive:true,force:true});}
});

it('reads one bounded complete keys page, verifies the u128, and denies new IDs, incomplete pages and replacements',async () => {
  const history=parse(archive),nextCDPId=vi.fn(async()=>counter(3n)),keysPaged=vi.fn(async()=>keys(['3','2']));const storage={nextCDPId,cdpDepository:{keysPaged}};
  expect(Object.hasOwn(storage, stringCamelCase('NextCDPId'))).toBe(true);
  expect(Object.hasOwn(storage, stringCamelCase('CDPDepository'))).toBe(true);
  expect(await matchesFinalizedVaultInventory(history,storage)).toBe(true);expect(keysPaged).toHaveBeenCalledWith({args:[],pageSize:3});
  nextCDPId.mockResolvedValueOnce(counter(4n));expect(await matchesFinalizedVaultInventory(history,storage)).toBe(false);
  for(const ids of [['2'],['1','2'],['2','2'],['1','2','3']]){keysPaged.mockResolvedValueOnce(keys(ids));expect(await matchesFinalizedVaultInventory(history,storage)).toBe(false);}
  const malformed={...counter(3n),toRawType:()=> 'u64'};nextCDPId.mockResolvedValueOnce(malformed);expect(await matchesFinalizedVaultInventory(history,storage)).toBe(false);
});

it('checks the archive anchor and finalized query together, treating unavailable historical reads as an unavailable vault view',async () => {
  const history=parse(archive);const worker=Object.assign(Object.create(ChainIndexer.prototype),{closedVaultHistory:history,
    withRpcTimeout:(read:()=>unknown)=>read(),api:{rpc:{chain:{getBlockHash:vi.fn(async()=>({toHex:()=>history.throughHash}))}}}});
  const query={kensetsu:{nextCDPId:vi.fn(async()=>counter(3n)),cdpDepository:{keysPaged:vi.fn(async()=>keys(['2','3']))}}};
  expect(await worker.readClosedVaultHistoryPin(query,20,110)).toBe(history.sha256);
  worker.api.rpc.chain.getBlockHash.mockResolvedValueOnce({toHex:()=>hash('1')});expect(await worker.readClosedVaultHistoryPin(query,20,110)).toBeNull();
  expect(await worker.readClosedVaultHistoryPin(query,10,100)).toBeNull();query.kensetsu.nextCDPId.mockRejectedValueOnce(new Error('offline'));
  expect(await worker.readClosedVaultHistoryPin(query,20,110)).toBeNull();
});
