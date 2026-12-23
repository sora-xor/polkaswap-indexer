import * as burnActivity from '../src/public-burn-activity.js';
import { createHash } from 'node:crypto';
import * as vaultHistory from '../src/closed-vault-history.js';
import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ATTACKER_ACCOUNT, RECOVERY_CHECKPOINT } from '../src/burn-recovery.js';
import { readConfig } from '../src/config.js';
import { MemoryRepository } from '../src/repository/memory.js';
import type { IndexerDocument } from '../src/repository/types.js';
import { PRE_FORK_HISTORY_HOLD_CHECKPOINT as prefix } from '../src/recovery-hold.js';
import { createGraphQLHandler } from '../src/server.js';
import { SORA_MAINNET_GENESIS_HASH } from '../src/soraIdentity.js';
import { buildStatsRecoverySeedRows } from '../src/stats-recovery-admission.js';
import {
  STATS_ADMISSION_ID, STATS_CURSOR_ID, STATS_RECONCILIATION_ID, StatsPublicReadError,
  restrictStatsRecoveryWrites, statsBlockCursor, statsEvidenceDigest, statsReconciliationPending,
  verifyStatsCoreReconciliation, type StatsRecoveryAdmission,
} from '../src/stats-recovery.js';
import { createPersistedWorkerStatusDocument } from '../src/worker/status.js';
import { createHealthIdentityDocuments } from './sora-health-fixture.js';
import { kasumiEnvironment } from './support/kasumi.js';

const hash = (value: number) => `0x${value.toString(16).padStart(64, '0')}`;
const repair = JSON.parse(await readFile(new URL('./fixtures/stats-prefix-volume-repair.json', import.meta.url), 'utf8')) as IndexerDocument;
const admission: StatsRecoveryAdmission = {
  schema: 'sora-nexus-canonical-stats-history-v1', approvedForStatsHistory: true, entitlementsReady: false,
  sourceDatabasePath: '/qualified/original-prefix', databasePath: '/isolated/stats-copy',
  prefix: { ...prefix, genesisHash: SORA_MAINNET_GENESIS_HASH },
  qualification: { databaseFilesSha256: 'a'.repeat(64), nativeAuditSha256: 'b'.repeat(64),
    executorReceiptSha256: 'c'.repeat(64), volumeRepairMarkerSha256: statsEvidenceDigest(repair) },
  policy: { version: 1, policyHash: hash(1), releaseManifestHash: hash(2), genesisHash: SORA_MAINNET_GENESIS_HASH,
    checkpoint: RECOVERY_CHECKPOINT, postForkAnchor: { block: RECOVERY_CHECKPOINT.block + 2, hash: hash(5) },
    substitutions: [{ old: hash(3), new: hash(4) }], attackerAccounts: [ATTACKER_ACCOUNT],
    metadata: [{ firstBlock: RECOVERY_CHECKPOINT.block, lastBlock: RECOVERY_CHECKPOINT.block + 100,
      executionCodeHash: hash(6), metadataHash: hash(7) }] },
};
const entitlementMessage = 'Canonical stats/history: entitlements are unavailable in canonical stats/history mode';
const corePendingMessage = 'Canonical stats/history: core views are not ready at the current checkpoint';
const coreChangedMessage = 'Canonical stats/history: core view changed during the read';

/** Synthetic admitted in-memory state; the real HTTP handler is used without opening a listener or an RPC connection. */
async function fixture(ready = false) {
  const repository = new MemoryRepository();
  const coreRows: IndexerDocument[] = [
    { collection: 'assets', id: 'asset', blockHeight: prefix.block, timestamp: prefix.timestamp,
      data: { id: 'asset', priceUSD: '1.00000001' } },
    { collection: 'poolXYKs', id: 'pool', blockHeight: prefix.block, timestamp: prefix.timestamp, data: { id: 'pool' } },
    { collection: 'orderBooks', id: 'book', blockHeight: prefix.block, timestamp: prefix.timestamp, data: { id: 'book' } },
    ...['price', 'apy', 'assetRegistration'].map((id): IndexerDocument => ({ collection: 'updatesStreams', id,
      blockHeight: prefix.block, timestamp: prefix.timestamp, data: { id, block: prefix.block, data: '{}' } })),
  ];
  await repository.upsertMany([
    ...createHealthIdentityDocuments(prefix.timestamp, prefix.block, prefix.hash), repair,
    ...buildStatsRecoverySeedRows(admission), ...coreRows,
    createPersistedWorkerStatusDocument({ lifecycle: 'running', startupComplete: true,
      latestFinalizedBlock: prefix.block, latestIndexedBlock: prefix.block, lag: 0,
      lastSuccessfulIndexTimestamp: prefix.timestamp, lastError: null, lastErrorTimestamp: null }, prefix.timestamp),
  ]);
  if (ready) await verifyStatsCoreReconciliation(repository, admission, prefix.block, prefix.hash, coreRows);
  const handler = createGraphQLHandler(readConfig(), repository);
  const post = async (query: string) => {
    const response = await handler.yoga.fetch('http://localhost/graphql', {
      method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ query }),
    });
    expect(response.status).toBe(200);
    return await response.json();
  };
  return { repository, coreRows, post, ...handler };
}

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'production');
  // An embedded production configuration needs no DATABASE_URL; readConfig never opens this database.
  for (const [name, value] of Object.entries(kasumiEnvironment('/srv/stats-graphql-errors/kasumi', false))) vi.stubEnv(name, value);
  vi.spyOn(Date, 'now').mockReturnValue(prefix.timestamp * 1000);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('intentional stats read errors through the production Yoga handler', () => {
  it.each([
    '{ accountMeta(id:"private") { id } }',
    '{ soratopiaPointOwnership(id:"cnRsfMpGQ24tCKDLBbwde6NrS9ttrXN3hjX3zMHnVDeQokoBA") { ready status } }',
    '{ accountPointSystems(first:1) { totalCount } }',
    '{ xorBurns(first:1) { totalCount } }',
    '{ referrerRewards(first:1) { totalCount } }',
    '{ tonswapBurnSnapshot { fresh } }',
    'query { ...Denied } fragment Denied on Query { claim:xorBurns(first:1) { totalCount } }',
  ])('reports an explicit safe entitlement denial for %s', async (query) => {
    const { post } = await fixture();
    const result = await post(query);
    expect(result.errors).toEqual([expect.objectContaining({ message: entitlementMessage,
      extensions: { code: 'STATS_ENTITLEMENTS_UNAVAILABLE' } })]);
    expect(JSON.stringify(result.data)).not.toContain('private');
  });

  it('serves a pinned finite historical window separately from the live burn counter and claim data',async () => {
    const activity={startBlock:27_720_478,throughBlock:27_728_669,throughTimestamp:1_790_028_576,burnCount:28,burnedXor:'10263.4',tonswapCount:28,tonswapXor:'10263.4'};
    const file={activity,sha256:'c'.repeat(64),admissionDigest:statsEvidenceDigest(admission),startParentHash:hash(3),throughHash:hash(4)};
    vi.spyOn(burnActivity,'loadHistoricalTonswapCampaign').mockReturnValue(file);
    const {repository,post}=await fixture();
    const query='{publicTonswapCampaignActivity{startBlock throughBlock throughTimestamp burnCount burnedXor tonswapCount tonswapXor} publicBurnActivity{startBlock}}';
    expect((await post(query)).data.publicTonswapCampaignActivity).toBeNull();
    const cursor=(await repository.get('updatesStreams',STATS_CURSOR_ID))!;
    await repository.upsert({...cursor,data:{...cursor.data,tonswapCampaignSha256:file.sha256}});
    expect(await post(query)).toMatchObject({data:{publicTonswapCampaignActivity:activity,publicBurnActivity:null}});
    expect((await post('{tonswapBurnSnapshot{fresh}}')).errors[0].extensions.code).toBe('STATS_ENTITLEMENTS_UNAVAILABLE');
  });

  it('reports pending core availability without materializing or returning stale assets', async () => {
    const { repository, post } = await fixture();
    const query = vi.spyOn(repository, 'query');
    const result = await post('{ assets(first:1) { nodes { id priceUSD } } }');
    expect(result).toMatchObject({ data: null, errors: [{ message: corePendingMessage,
      extensions: { code: 'STATS_CORE_NOT_READY' } }] });
    expect(query.mock.calls.some(([collection]) => collection === 'assets')).toBe(false);
  });

  it('catches a refresh between initial authorization and boundary capture', async () => {
    const { repository, post } = await fixture(true), get = repository.get.bind(repository);
    let receiptReads = 0;
    vi.spyOn(repository, 'get').mockImplementation(async (collection, id) => {
      if (collection === 'updatesStreams' && id === STATS_RECONCILIATION_ID && ++receiptReads === 2) {
        await repository.upsert(statsReconciliationPending(admission, prefix.block, prefix.hash));
      }
      return get(collection, id);
    });
    const result = await post('{ assets(first:1) { nodes { id } } }');
    expect(result).toMatchObject({ data: null, errors: [{ message: corePendingMessage,
      extensions: { code: 'STATS_CORE_NOT_READY' } }] });
  });

  it('rejects a refresh crossing materialization with a retryable changed code', async () => {
    const { repository, post } = await fixture(true), query = repository.query.bind(repository);
    vi.spyOn(repository, 'query').mockImplementation(async (collection, args) => {
      if (collection === 'assets') await repository.upsert(statsReconciliationPending(admission, prefix.block, prefix.hash));
      return query(collection, args);
    });
    const result = await post('{ assets(first:1) { nodes { id priceUSD } } }');
    expect(result).toMatchObject({ data: null, errors: [{ message: coreChangedMessage,
      extensions: { code: 'STATS_CORE_CHANGED' } }] });
  });

  it('reports a changed operation generation without treating a retryable race as bad input', async () => {
    const { repository, post, schema, coreRows } = await fixture(true);
    const fields = schema.getQueryType()!.getFields(), assets = fields.assets!.resolve!, pools = fields.poolXYKs!.resolve!;
    let complete!: () => void;
    const assetsCompleted = new Promise<void>(resolve => { complete = resolve; });
    fields.assets!.resolve = async (...args) => { const value = await assets(...args); complete(); return value; };
    fields.poolXYKs!.resolve = async (...args) => {
      await assetsCompleted;
      await repository.upsert(statsReconciliationPending(admission, prefix.block, prefix.hash));
      await verifyStatsCoreReconciliation(repository, admission, prefix.block, prefix.hash, coreRows);
      return pools(...args);
    };
    const result = await post('{ assets(first:1){nodes{id}} poolXYKs(first:1){nodes{id}} }');
    expect(result).toMatchObject({ data: null, errors: [{
      message: 'Stats core generation changed within the operation; retry the complete query',
      extensions: { code: 'STATS_CORE_CHANGED' },
    }] });
  });

  it('keeps capabilities and reconciled core reads successful with entitlement availability false', async () => {
    const { post } = await fixture(true);
    const result = await post('{ assets(first:1){nodes{id priceUSD}} indexerCapabilities{coreViewsReady entitlementsReady} }');
    expect(result.errors).toBeUndefined();
    expect(result.data).toEqual({ assets: { nodes: [{ id: 'asset', priceUSD: '1.00000001' }] },
      indexerCapabilities: { coreViewsReady: true, entitlementsReady: false } });
  });

  it.each(['admission', 'cursor', 'storage', 'lookalike', 'write'] as const)('keeps %s failures masked', async (failure) => {
    const { repository, post } = await fixture(true);
    if (failure === 'admission') {
      const row = (await repository.get('updatesStreams', STATS_ADMISSION_ID))!;
      await repository.upsert({ ...row, data: { ...row.data, admissionDigest: 'private-admission-secret' } });
    } else if (failure === 'cursor') {
      const row = (await repository.get('updatesStreams', STATS_CURSOR_ID))!;
      await repository.upsert({ ...row, data: { ...row.data, hash: hash(99) } });
    } else {
      const get = repository.get.bind(repository);
      vi.spyOn(repository, 'get').mockImplementation(async (collection, id) => {
        if (id === STATS_ADMISSION_ID) {
          if (failure === 'write') return restrictStatsRecoveryWrites(repository, admission)
            .upsert({ collection: 'xorBurns', id: 'private-write', data: {} }).then(() => null);
          throw failure === 'lookalike'
            ? Object.assign(new Error(entitlementMessage), { code: 'STATS_ENTITLEMENTS_UNAVAILABLE' })
            : new Error('private-storage-path-and-secret');
        }
        return get(collection, id);
      });
    }
    const result = await post('{ assets(first:1){nodes{id}} }');
    expect(result).toMatchObject({ data: null, errors: [{ message: 'Unexpected error.',
      extensions: { code: 'INTERNAL_SERVER_ERROR' } }] });
    expect(JSON.stringify(result)).not.toMatch(/private-|Canonical stats\/history/);
  });

  it('keeps write restrictions ordinary errors outside the public-read type', () => {
    try {
      restrictStatsRecoveryWrites(new MemoryRepository(), admission).upsert({ collection: 'xorBurns', id: 'claim', data: {} });
      expect.unreachable('protected write must reject');
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(StatsPublicReadError);
    }
  });
});

describe('admitted closed vault history', () => {
  it('preserves the ordinary unadmitted vault repository and open status reads', async () => {
    const repository = new MemoryRepository(), owner = vaultHistory.vaultOwner(hash(3))!;
    await repository.upsert({collection:'vaults',id:'2',data:{id:'2',status:'Opened',ownerId:owner,updatedAtBlock:7}});
    const handler=createGraphQLHandler(readConfig(),repository);
    const response=await handler.yoga.fetch('http://localhost/graphql',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({query:'{vaults(first:1,orderBy:[UPDATED_AT_BLOCK_DESC],filter:{ownerId:{equalTo:"'+owner+'"},status:{in:["Opened"]}}){nodes{id status} totalCount}}'})});
    expect(await response.json()).toMatchObject({data:{vaults:{nodes:[{id:'2',status:'Opened'}],totalCount:1}}});
  });

  it('serves the wallet fields, aliases, forward pages and real zero, and denies inventory changes or lag', async () => {
    const rawOwner = hash(3), owner = vaultHistory.vaultOwner(rawOwner)!;
    const block = RECOVERY_CHECKPOINT.block, blockHash = RECOVERY_CHECKPOINT.hash, time = prefix.timestamp + 1;
    const rows = [1,2].map(id => ({id:String(id), type:'Type2', status:id === 1 ? 'Closed' : 'Liquidated', ownerId:owner,
      collateralAssetId:hash(6), debtAssetId:hash(7), collateralAmountReturned:'0.000000000000000001', createdAtBlock:block-2, updatedAtBlock:block-id+1}));
    const raw = Buffer.from(JSON.stringify({schema:'pi-closed-vault-history-v1',admissionDigest:statsEvidenceDigest(admission),
      throughBlock:block,throughHash:blockHash,throughTimestamp:time,lastIssued:'3',openIds:['3'],evidenceSha256:'a'.repeat(64),rows}));
    const archive = vaultHistory.parseClosedVaultHistory(raw, createHash('sha256').update(raw).digest('hex'), admission);
    vi.spyOn(vaultHistory,'loadClosedVaultHistory').mockReturnValue(archive);
    const {repository,post,coreRows} = await fixture();
    vi.mocked(Date.now).mockReturnValue(time * 1000);
    const core = coreRows.map(row=>({...row,blockHeight:block}));
    await repository.upsertMany([await statsBlockCursor(repository,admission,block,blockHash,prefix.hash,time),
      ...createHealthIdentityDocuments(time,block,blockHash),...core,statsReconciliationPending(admission,block,blockHash),
      {collection:'networkSnapshots',id:`block-${block}`,blockHeight:block,timestamp:time,data:{id:`block-${block}`,type:'BLOCK',timestamp:time}}]);
    const status = (lag:number) => createPersistedWorkerStatusDocument({lifecycle:'running',startupComplete:true,
      latestFinalizedBlock:block+lag,latestIndexedBlock:block,lag,lastSuccessfulIndexTimestamp:time,lastError:null,lastErrorTimestamp:null},time);
    await repository.upsert(status(0));await verifyStatsCoreReconciliation(repository,admission,block,blockHash,core,null,archive.sha256);
    const query = (address:string,after?:string,statuses='["Closed","Liquidated"]') => '{vaults(first:1,orderBy:[UPDATED_AT_BLOCK_DESC],filter:{ownerId:{equalTo:"'+address+'"},status:{in:'+statuses+'}}'+(after?',after:"'+after+'"':'')+') {totalCount nodes{id type status ownerId collateralAssetId debtAssetId collateralAmountReturned createdAtBlock updatedAtBlock} pageInfo{hasNextPage endCursor}}}';
    const first=await post(query(rawOwner));expect(first.errors).toBeUndefined();expect(first.data.vaults).toMatchObject({totalCount:2,nodes:[rows[0]],pageInfo:{hasNextPage:true}});
    expect((await post(query(rawOwner,first.data.vaults.pageInfo.endCursor))).data.vaults).toMatchObject({totalCount:2,nodes:[rows[1]],pageInfo:{hasNextPage:false}});
    expect((await post(query(hash(4)))).data.vaults).toMatchObject({totalCount:0,nodes:[]});
    expect((await post(query(owner,undefined,'["Opened","Closed"]'))).errors[0].extensions.code).toBe('STATS_CURRENT_VIEW_UNAVAILABLE');
    await repository.upsert(status(1));expect((await post(query(owner))).data.vaults.totalCount).toBe(2);
    await repository.upsert(status(10000));expect((await post(query(owner))).errors[0].extensions.code).toBe('STATS_CORE_NOT_READY');
    await repository.upsert(status(0));await repository.upsert(statsReconciliationPending(admission,block,blockHash));
    await verifyStatsCoreReconciliation(repository,admission,block,blockHash,core,null,null);
    expect((await post(query(owner))).errors[0].extensions.code).toBe('STATS_CURRENT_VIEW_UNAVAILABLE');
  });
});
