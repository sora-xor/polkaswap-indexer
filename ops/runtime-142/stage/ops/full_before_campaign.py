"""Check the actual data served by a single listener, using only public information."""
import json,subprocess,time,urllib.request
from decimal import Decimal
from pathlib import Path
root=Path('/srv/services/pi-stats-recovery-20261107');release=root/'wire-suffix-20261109'
def require(cond, msg):
 if not cond: raise RuntimeError(msg)
LEGACY_HASH='0xd6f5052e8060c18ba61b644fb0773d817be4fbdcec579da3e585ba16d3112237'
def gql(endpoint,q):
 data=json.dumps({'query':q})
 if endpoint=='public':
  args=['/usr/bin/curl','-q','-fsS','--noproxy','*','--max-time','12','--resolve','pi.soramitsu.io:443:141.94.30.127','-H','Origin: https://polkaswap.io','-H','Content-Type: application/json','--data-binary',data,'https://pi.soramitsu.io/graphql']
  return json.loads(subprocess.check_output(args,timeout=15))
 req=urllib.request.Request('http://127.0.0.1:'+str(endpoint)+'/graphql',data=data.encode(),headers={'Content-Type':'application/json'})
 return json.load(urllib.request.urlopen(req,timeout=12))
def await_fresh(endpoint, timeout, *, expanded):
 q='{_health{workerReady latestIndexedBlock latestIndexedBlockHash workerLag}indexerCapabilities{genesisHash mode statsReady historyReady entitlementsReady indexedBlock indexedBlockHash}publicBurnActivity{startBlock throughBlock throughTimestamp burnCount burnedXor tonswapCount tonswapXor}}'
 deadline=time.monotonic()+timeout; samples=[];last=None
 while time.monotonic()<deadline:
  try:
   raw=gql(endpoint,q)
   if raw.get('errors'):last='transient query error'
   else:
    dat=raw['data']; h=dat['_health'];c=dat['indexerCapabilities'];a=dat['publicBurnActivity']
    require(c['genesisHash']=='0x7e4e32d0feafd4f9c9414b0be86373f9a1efa904809b683453a9af6856d38ad5' and c['entitlementsReady'] is False and c['mode']=='canonical-stats-history','admission identity mismatch')
    last=(h['workerReady'],h['workerLag'],h['latestIndexedBlock'],a and a['startBlock'])
    if a and h['workerReady'] and h['workerLag'] in [0,1,2] and c['statsReady'] and c['historyReady'] and c['indexedBlock']==h['latestIndexedBlock']==a['throughBlock'] and h['latestIndexedBlockHash']==c['indexedBlockHash'] and -15<=time.time()-a['throughTimestamp']<=65 and (a['startBlock']==(28191817 if expanded else 28281700)) and (not expanded or (Decimal(a['burnedXor'])>=10 and a['burnCount']>=1)):
     if not samples or a['throughBlock']>samples[-1]['publicBurnActivity']['throughBlock']:samples.append(dat)
     if len(samples)>=2:return samples
  except (OSError,subprocess.SubprocessError,ValueError,KeyError):pass
  time.sleep(2)
 raise RuntimeError('Canonical data readiness timed out: '+str(last))

WIRE='0x4f4dea561eb222ac0716d5e26bb15149a8b21d75940ad09868260f5dde13f977'
STAKING_KEY='0x5f3e4907f716ac89b6347d15ececedcaf99b25852d3d69419882da651375cdb3'
def rpc(name,params):
 req=urllib.request.Request('http://127.0.0.1:9949',data=json.dumps(dict(jsonrpc='2.0',id=1,method=name,params=params)).encode(),headers={'Content-Type':'application/json'})
 return json.load(urllib.request.urlopen(req,timeout=15))['result']
WITNESSES=[{'height': 28196494, 'blockHash': '0x6ef07e2f7873102b4003805cf3080bc388bb27a21c210dfa84102d18b92c2ab3', 'index': 1, 'wireHash': '0xa538198c6ce94bde6a39aa6beb2a97fde5c6a007e68ab41cb5e6a43910cfe11a', 'historyId': '0x637e53fbdc98861e76ec8a0e7f4c2011e213a0f21dfdd87ed78c9d72c85f8f28'}, {'height': 28242957, 'blockHash': '0x7a92bad6bc7c95ee9ee45b8b5aa7e30ad58a52f15a652074f4b1d0a2a31bcf6e', 'index': 1, 'wireHash': '0xe7fafbcc3df3ec3bcc0473f493283e4ddc7ca63f2824f969e7170c58f9e1e91f', 'historyId': '0xb67bf72b3574b35ebb6f779c2ec7d1e2e985f787b17644f71bd7f49302d1fb62'}, {'height': 28251954, 'blockHash': '0xc5a259bbececdf7b0e243932794a1fbf57fac307b6e182c069cd3835f526b7ce', 'index': 1, 'wireHash': '0xc02f4d7f6c944d63cb2a2adc9941e7efaad9a562abe8fd74763197230d89fcb8', 'historyId': '0x1ecc9bcc4b5dedbac36658d052b165a0ce1cce63c5ee3cee851ad4b1bd131124'}, {'height': 28259135, 'blockHash': '0x32b1ddbb22747771b287d9e96964859ccd47a0a3c5ae95156b95bcbbc4385a42', 'index': 1, 'wireHash': '0x32d9cc514d7ae5909414ea020f1579a5b5686e624340897419e88832d223ef93', 'historyId': '0xa3f53a0cd6bf97de15c4010a4cc9a62e04ad7534ecf3d8460d7f371e2e5e41a5'}, {'height': 28293308, 'blockHash': '0xf82a93544c8dd60df9402b63b6da226abbea82de10a2d0374dce35ae9dadef1b', 'index': 1, 'wireHash': '0x4f4dea561eb222ac0716d5e26bb15149a8b21d75940ad09868260f5dde13f977', 'historyId': '0xd6f5052e8060c18ba61b644fb0773d817be4fbdcec579da3e585ba16d3112237'}]
def verify_previous(endpoint,timeout):
 samples=await_fresh(endpoint,timeout,expanded=True)
 rows={}
 for witness in WITNESSES:
  counts={}
  expected=[dict(id=witness['wireHash'],legacyId=witness['historyId'],txHash=witness['wireHash'],blockHeight=witness['height'],blockHash=witness['blockHash'])]
  for key in ['wireHash','historyId']:
   raw=gql(endpoint,'{historyElements(first:1,orderBy:ID_ASC,filter:{id:{equalTo:'+json.dumps(witness[key])+'}}){totalCount nodes{id txHash legacyId blockHeight blockHash}}}')
   require(not raw.get('errors') and raw['data']['historyElements']=={'totalCount':1,'nodes':expected},'incorrect '+key+' lookup at '+str(witness['height']))
   counts[key]=raw['data']['historyElements']
  rows[str(witness['height'])]=counts
 miss=gql(endpoint,'{historyElements(first:1,orderBy:ID_ASC,filter:{id:{equalTo:"0x'+('f'*64)+'"}}){totalCount nodes{id}}}')
 require(not miss.get('errors') and miss['data']['historyElements']=={'totalCount':0,'nodes':[]},'unknown transaction returned a row')
 rows['absent']=miss['data']['historyElements']
 codes={}
 requirements=[('points','accountPointSystems(first:1){totalCount}','STATS_ENTITLEMENTS_UNAVAILABLE'),('burnClaims','xorBurns(first:1){totalCount}','STATS_ENTITLEMENTS_UNAVAILABLE'),('tonswapRewards','tonswapBurnSnapshot{fresh}','STATS_ENTITLEMENTS_UNAVAILABLE'),('referrals','referrerRewards(first:1){totalCount}','STATS_ENTITLEMENTS_UNAVAILABLE'),('stakingRows','stakingStakers(first:1){nodes{id}}','STATS_CURRENT_VIEW_UNAVAILABLE'),('stakingFiltered','stakingStakers(filter:{id:{equalTo:"sample"}}){totalCount}','STATS_CURRENT_VIEW_UNAVAILABLE'),('vaults','vaults(first:1){nodes{id}}','STATS_CURRENT_VIEW_UNAVAILABLE')]
 requirements.extend([('ownership','soratopiaPointOwnership(id:"cnRsfMpGQ24tCKDLBbwde6NrS9ttrXN3hjX3zMHnVDeQokoBA"){ready status}','STATS_ENTITLEMENTS_UNAVAILABLE'),('pointAccountMeta','accountMeta(id:"cnRsfMpGQ24tCKDLBbwde6NrS9ttrXN3hjX3zMHnVDeQokoBA"){id}','STATS_ENTITLEMENTS_UNAVAILABLE')])
 for name,query,code in requirements:
  raw=gql(endpoint,'{'+query+'}');errs=raw.get('errors',[])
  require(errs and all(e.get('extensions',{}).get('code')==code for e in errs) and not any((raw.get('data') or {}).values()),name+' wrong typed response '+str([e.get('extensions',{}).get('code') for e in errs]));codes[name]=code
 for attempt in range(15):
  raw=gql(endpoint,'{stakingStakers(orderBy:ID_DESC){totalCount} indexerCapabilities{indexedBlock indexedBlockHash} _health{workerReady}}')
  if raw.get('errors') or not raw['data']['_health']['workerReady']:time.sleep(2);continue
  value=raw['data'];height=value['indexerCapabilities']['indexedBlock'];block=value['indexerCapabilities']['indexedBlockHash']
  if rpc('chain_getBlockHash',[height])!=block:raise RuntimeError('checkpoint does not match RPC block hash')
  count_bytes=rpc('state_getStorage',[STAKING_KEY,block]);expected=int.from_bytes(bytes.fromhex(count_bytes[2:]),'little')
  require(len(count_bytes)==10,'staking counter encoding differs')
  require(value['stakingStakers']['totalCount']==expected,'finalized staking count mismatch')
  stake=dict(block=height,hash=block,api=expected,rpc=expected,key=STAKING_KEY);break
 else:raise RuntimeError('staking reconciliation unavailable')
 checks={}
 for row in ORACLE:
  query='networkAccountActivity(from:'+str(row['from'])+',to:'+str(row['to'])+'){from to indexedThroughTimestamp activeAccounts observedActiveAccounts}'
  result=gql(endpoint,'{'+query+'}')
  require(not result.get('errors'),'verified activity query failed: '+str(result.get('errors')))
  r=result['data']['networkAccountActivity']
  require(r['from']==row['from'] and r['to']==row['to'] and r['indexedThroughTimestamp']>=row['to'] and r['activeAccounts']==(row['observed'] if row['complete'] else None) and r['observedActiveAccounts']==row['observed'],'account totals differ from independent stopped database scan: '+row['name'])
  checks[row['name']]=r
 stop=int(time.time())
 result=gql(endpoint,'{networkAccountActivity(from:'+str(stop-86400)+',to:'+str(stop)+'){activeAccounts observedActiveAccounts from to indexedThroughTimestamp}}')
 require(not result.get('errors'),'near-live activity query failed')
 item=result['data']['networkAccountActivity'];require(isinstance(item['activeAccounts'],int) and item['activeAccounts']==item['observedActiveAccounts'] and stop-60 <= item['to'] <= stop and item['to']<=item['indexedThroughTimestamp'],'live activity does not clip to approved checkpoint')
 checks['liveDay']=item
 return dict(samples=samples,transactions=rows,staking=stake,accountActivity=checks,guarded=codes,verifiedAt=int(time.time()))

ORACLE=[{'name': 'day', 'from': 1794112191, 'to': 1794198590, 'observed': 14, 'complete': True}, {'name': 'month', 'from': 1791606591, 'to': 1794198590, 'observed': 106, 'complete': True}, {'name': 'year', 'from': 1762662591, 'to': 1794198590, 'observed': 438, 'complete': False}, {'name': 'early', 'from': 1619542261, 'to': 1619544719, 'observed': 0, 'complete': True}]

def verify_vaults(endpoint,timeout):
 import collections,hashlib
 base=verify_previous(endpoint,timeout)
 archive=root/'closed-vaults-r2-20261109/ops/vaults.json'
 assert hashlib.sha256(archive.read_bytes()).hexdigest()=='16160efb470abe65637be13ac17e7a9c3fcea48a6d0f0204297fdb9ef5cc7c42'
 rows=json.loads(archive.read_bytes())['rows']
 counts=collections.Counter(r['status'] for r in rows)
 require(counts=={'Closed':268,'Liquidated':26},'unexpected archived disposition')
 selection='id ownerId type status collateralAssetId debtAssetId collateralAmountReturned createdAtBlock updatedAtBlock'
 pages='totalCount pageInfo{hasNextPage endCursor} nodes{'+selection+'}'
 common='filter:{status:{in:["Closed","Liquidated"]}'
 def checked(q):
  answer=gql(endpoint,q)
  if answer.get('errors'):
   codes={x.get('extensions',{}).get('code') for x in answer['errors']}
   if codes<={'STATS_CORE_CHANGED','STATS_CORE_NOT_READY','STATS_CORE_CURSOR_STALE','STATS_CURRENT_VIEW_UNAVAILABLE','STATS_CORE_CURSOR_EXPIRED'}:raise LookupError(str(codes))
   if all(x.get('message')=='Stats core generation changed; restart pagination' and x.get('extensions',{}).get('code')=='BAD_USER_INPUT' for x in answer['errors']):raise LookupError('generation advanced')
   raise RuntimeError('vault query errors '+str(answer['errors'])[:320])
  return answer['data']
 # Compare the complete terminal history, the six migrated positions and the exact wallet query on one generation.
 limit=time.monotonic()+max(50,min(timeout,300));last=None
 alreadyChecked={}
 while time.monotonic()<limit:
  try:
   def fetch(filt,page_size,expected):
    received=[];after=''
    while True:
     reply=checked('{vaults(first:'+str(page_size)+after+',orderBy:UPDATED_AT_BLOCK_DESC,'+filt+'}){'+pages+'}}')['vaults']
     require(reply['totalCount']==len(expected),'vault filtered count differs')
     received.extend(reply['nodes']);info=reply['pageInfo']
     if not info['hasNextPage']:break
     require(received and info['endCursor'] and len(received)<len(expected),'vault pagination failed')
     after=',after:'+json.dumps(info['endCursor'])
    require(sorted(received,key=lambda r:r['id'])==sorted(expected,key=lambda r:r['id']) and [r['updatedAtBlock'] for r in received]==sorted((r['updatedAtBlock'] for r in received),reverse=True),'vault row or ordering differs')
    return len(received)
   owners=collections.Counter(r['ownerId'] for r in rows)
   for wallet in owners:
    if wallet not in alreadyChecked:
     alreadyChecked[wallet]=fetch(common+',ownerId:{equalTo:'+json.dumps(wallet)+'}',100,[r for r in rows if r['ownerId']==wallet])
   total=sum(alreadyChecked.values())
   owner=next(k for k,v in owners.items() if 3<=v<=6)
   owned=[r for r in rows if r['ownerId']==owner]
   fetch(common+',ownerId:{equalTo:'+json.dumps(owner)+'}',2,owned)
   fetch(common+',ownerId:{equalTo:"0x'+'11'*32+'"}',2,[])
   base['closedVaults']=dict(issued=303,openAtCheckpoint=9,closed=counts['Closed'],liquidated=counts['Liquidated'],verifiedOwners=len(owners),fullRowMatches=total,administrativeClosuresChecked=sum(r['updatedAtBlock']==26009454 for r in rows),ownerPaginationRows=len(owned),emptyOwnerRows=0)
   return base
  except LookupError as e:last=str(e);time.sleep(.6)
 raise RuntimeError('terminal vault archive not ready or generation changed during audit: '+str(last))

# One reviewed plan per runtime. A runtime upgrade re-issues the same sampled storage; only its binding differs.
QUOTE_PLANS=((root/'backed-books-20261109/ops/quote-oracle.json','ff16e50a2bf4d180a7f814b773ce5339af818551510538911ad4d810b5a0e83b'),
             (root/'quote-plan-141-20261116/inputs/b6cad3d486355bf3847f344bb4f3e7409e5f846530f471488dc639c7d7be1669/quote-oracle.json','b6cad3d486355bf3847f344bb4f3e7409e5f846530f471488dc639c7d7be1669'),
             (root/'runtime-142-20261120/inputs/4c9a1b11d492c9b2521e2bd1fdf186fb960781b28b3b4ab72bf32cd828d4ee92/quote-oracle.json','4c9a1b11d492c9b2521e2bd1fdf186fb960781b28b3b4ab72bf32cd828d4ee92'))
RUNTIME_BINDING=('height','block','codeHash')
LIMIT_PREFIX='0x4e04d9c3cc1e5a471e23399df978ca14489946c8ce2752c0ebce53f167f6ef2e'
def reviewed_quote_plans():
 """Return {codeHash: (sha256, plan)} for the pinned plans; all of them must sample identical storage."""
 import hashlib
 reviewed={}
 for path,pin in QUOTE_PLANS:
  raw=path.read_bytes();require(hashlib.sha256(raw).hexdigest()==pin,'quote witness pin differs');plan=json.loads(raw)
  require(plan['codeHash'] not in reviewed,'duplicate quote witness runtime');reviewed[plan['codeHash']]=(pin,plan)
 sampled={json.dumps({k:v for k,v in plan.items() if k not in RUNTIME_BINDING},sort_keys=True) for _,plan in reviewed.values()}
 require(len(sampled)==1,'reviewed quote plans sample different storage')
 return reviewed
def verified_prices(endpoint,timeout):
 from decimal import localcontext
 import hashlib
 reviewed=reviewed_quote_plans();plans=list(reviewed.values())[-1][1];selected={}
 tiny='0x00378f1c907c65cfacf46574ec5285e91fc3ef80276f730cffc8d6f66bf5229f'
 ftt='0x00019977e20516b9f7112cd8cfef1a5be2e5344d2ef1aa5bc92bbb503e81146e'
 xor='0x0200000000000000000000000000000000000000000000000000000000000000'
 dai='0x0200060000000000000000000000000000000000000000000000000000000000'
 kusd='0x02000c0000000000000000000000000000000000000000000000000000000000'
 xstusd='0x0200080000000000000000000000000000000000000000000000000000000000'
 allp={p['key']:p for p in plans['pools']+sum(plans['pathKeys'].values(),[])}
 ids={p['base']+'-'+p['target'] for p in allp.values()}
 coreAssets=set(plans['metadata'])
 q='{indexerCapabilities{indexedBlock indexedBlockHash coreViewsReady} updatesStream(id:"price"){block data pricesExact} assets(first:16,filter:{id:{in:'+json.dumps(sorted(coreAssets))+'}}){nodes{id priceUSD priceUSDExact liquidity}} poolXYKs(first:16,filter:{id:{in:'+json.dumps(sorted(ids))+'}}){nodes{id baseAssetReserves targetAssetReserves priceUSD priceUSDExact liquidityUSDExact}} orderBooks(first:32){nodes{id status price priceExact updatedAtBlock lastDeals}}}'
 last=None
 end=time.monotonic()+max(60,min(timeout,270))
 while time.monotonic()<end:
  response=gql(endpoint,q)
  if response.get('errors'):
   last=[e.get('extensions',{}).get('code') for e in response['errors']]
   if not set(last)<={'STATS_CORE_NOT_READY','STATS_CORE_CHANGED'}:raise RuntimeError('quote query errors: '+str(response['errors'])[:450])
  else:
   data=response['data']; stream=data['updatesStream']
   if stream and isinstance(stream.get('pricesExact'),dict) and data['indexerCapabilities']['coreViewsReady']:break
   last='generation does not yet publish exact prices'
  time.sleep(1)
 else:raise RuntimeError('price projection unavailable: '+str(last))
 books=data['orderBooks']['nodes'];assets={r['id']:r for r in data['assets']['nodes']};pools={r['id']:r for r in data['poolXYKs']['nodes']}
 require(set(assets)==coreAssets and set(pools)==ids,'missing sampled rows')
 generation={b['updatedAtBlock'] for b in books};require(len(generation)==1 and isinstance(next(iter(generation)),int),'inconsistent market generation')
 core_height=generation.pop(); stream_height=stream['block']
 cap=data['indexerCapabilities'];require(core_height<=cap['indexedBlock'] and stream_height<=cap['indexedBlock'] and rpc('chain_getBlockHash',[cap['indexedBlock']])==cap['indexedBlockHash'],'unfinalized API observation')
 def from_chain(height,with_books):
  block=rpc('chain_getBlockHash',[height]); scale=10**18
  code=rpc('state_getStorageHash',['0x3a636f6465',block]);require(code in reviewed,'unexpected runtime for quote witness');selected[height]=reviewed[code][0]
  prec={}
  for asset,meta in plans['metadata'].items():
   require(rpc('state_getStorageHash',[meta['key'],block])==meta['digest'],'asset metadata changed')
   prec[asset]=meta['precision']
  reserves={}
  for key,p in allp.items():
   v=bytes.fromhex(rpc('state_getStorage',[key,block])[2:]);require(len(v)==32,'unexpected XYK reserve shape')
   reserves[p['base']+'-'+p['target']]=[int.from_bytes(v[:16],'little'),int.from_bytes(v[16:],'little')]
  prices={id:scale for id in [kusd,xstusd,dai]}
  for desired,route in plans['pathKeys'].items():
   for entry in route:
    a,b=entry['base'],entry['target'];ra,rb=reserves[a+'-'+b]
    if a not in prices:a,b=b,a;ra,rb=rb,ra
    require(a in prices and ra>0 and rb>0,'unanchored quote')
    anchor=ra*scale//10**prec[a]; target=rb*scale//10**prec[b]
    usd=anchor*prices[a]//scale;require(usd>=100*scale,'anchor below minimum liquidity');prices[b]=usd*scale//target
   require(desired in prices,'route failed')
  marks={k:Decimal(n)/scale for k,n in prices.items()}
  if not with_books:return (block,marks)
  native={}
  require(set(b['id'] for b in plans['books'])==set(b['id'] for b in books),'active book directory differs')
  for book in plans['books']:
   book_status=next(r['status'] for r in books if r['id']==book['id'])
   def levels(prefix,side):
    keys=rpc('state_getKeysPaged',[prefix,256,None,block]);require(len(keys)<256,'book sample would truncate')
    out=[]
    for key in keys:
     value=bytes.fromhex(rpc('state_getStorage',[key,block])[2:]);extra=bytes.fromhex(key[len(prefix):])
     require(len(extra)==33 and value and extra[-1] in [0,1],'unsupported book encoding')
     require(hashlib.blake2b(extra[16:],digest_size=16).digest()==extra[:16],'bad price key digest')
     mode=value[0]&3;require(mode<3,'order vector exceeds bound');width=(1,2,4)[mode]
     n=int.from_bytes(value[:width],'little')>>2;require(n<=4096 and len(value)==width+16*n,'invalid order refs')
     for idx in range(n):
      order_id=value[width+idx*16:width+(idx+1)*16]
      suffix=hashlib.blake2b(order_id,digest_size=16).hexdigest()+order_id.hex()
      raw=rpc('state_getStorage',[LIMIT_PREFIX+prefix[66:]+suffix,block])
      if raw is None:continue
      order=bytes.fromhex(raw[2:]);require(len(order)==120,'unsupported limit order encoding')
      if (order_id==order[:16] and order[48]==side and order[49:66]==extra[16:] and extra[-1]==1
          and int.from_bytes(order[83:99],'little')>0 and int.from_bytes(order[116:120],'little')>height
          and book_status=='Trade'):
       out.append(Decimal(int.from_bytes(extra[16:32],'little'))/scale);break
    return out
   bids=levels(book['bidPrefix'],0);asks=levels(book['askPrefix'],1)
   if bids and asks: mark=(max(bids)+min(asks))/2
   elif bids:mark=max(bids)
   elif asks:mark=min(asks)
   else:mark=None
   native[book['id']]=mark
  return block,marks,reserves,native
 with localcontext() as cx:
  cx.prec=120
  block,marks,reserves,native=from_chain(core_height,True)
  stream_hash,stream_marks=(block,marks) if stream_height==core_height else from_chain(stream_height,False)
  for k,v in marks.items():
   require(Decimal(assets[k]['priceUSDExact'])==v==Decimal(assets[k]['priceUSD']),'asset price differs: '+k)
  require(assets[ftt]['priceUSDExact'] is None and Decimal(assets[ftt]['priceUSD'])==0 and int(assets[ftt]['liquidity'])>0,'unsourced mark published')
  require(0<marks[tiny]<Decimal('1e-8'),'expected genuine micro-quote')
  old=json.loads(stream['data'])
  for k,v in stream_marks.items():require(Decimal(stream['pricesExact'][k])==v==Decimal(old[k]),'wallet quote differs')
  require(ftt not in stream['pricesExact'] and Decimal(old[ftt])==0,'wallet missing quote differs')
  valuations={}
  for key,p in allp.items():
   a,b=p['base'],p['target'];id=a+'-'+b;row=pools[id];ra,rb=reserves[id]
   require(row['baseAssetReserves']==str(ra) and row['targetAssetReserves']==str(rb),'raw pool reserves differ')
   expected=marks.get(b);require((None if row['priceUSDExact'] is None else Decimal(row['priceUSDExact']))==expected,'pool unit price differs')
   expected=None if any(n and token not in marks for token,n in [(a,ra),(b,rb)]) else sum(Decimal(n)*marks.get(token,0)/10**plans['metadata'][token]['precision'] for token,n in [(a,ra),(b,rb)])
   actual=row['liquidityUSDExact'];require((None if actual is None else Decimal(actual))==expected,'pool complete valuation differs')
   valuations[id]=actual
  book_results={}
  for row in books:
   id=row['id'];expected=native[id];deals=json.loads(row['lastDeals'])
   if expected is None and deals:
    fills=[r for r in deals if Decimal(r['price'])>0]
    if fills:expected=Decimal(max(fills,key=lambda r:r['timestamp'])['price'])
   require(expected==(None if row['priceExact'] is None else Decimal(row['priceExact'])),'book quote differs')
   book_results[id]=row['priceExact']
  return dict(coreBlock=core_height,coreHash=block,priceStreamBlock=stream_height,priceStreamHash=stream_hash,assetQuotes={k:assets[k]['priceUSDExact'] for k in sorted(coreAssets)},poolValuations=valuations,bookQuotes=book_results,legacyCompatibility=True,availableStreamMarks=len(stream['pricesExact']),streamAssetCount=len(old),quotePlans=dict(core=selected[core_height],priceStream=selected[stream_height]))

def full_before_campaign(endpoint,timeout):
 result=verify_vaults(endpoint,timeout)
 result['currentPrices']=verified_prices(endpoint,timeout)
 return result

def full(endpoint,timeout):
 result=full_before_campaign(endpoint,timeout)
 expected=dict(startBlock=27720478,throughBlock=27728669,throughTimestamp=1790028576,burnCount=28,burnedXor='10263.4',tonswapCount=28,tonswapXor='10263.4')
 assert rpc('chain_getBlockHash',[27720477])=='0xcaf4231966207e54f02119a3f9eb3dc60063dbbd8edf7887b0071b788492beaf' and rpc('chain_getBlockHash',[27728669])=='0x21db47cbb752a2199d159d2bdfd6e384c7e212fbcae214a583fd3a4bf1994491'
 end=time.monotonic()+max(80,min(timeout,260))
 while time.monotonic()<end:
  r=gql(endpoint,'{publicTonswapCampaignActivity{startBlock throughBlock throughTimestamp burnCount burnedXor tonswapCount tonswapXor} publicBurnActivity{startBlock throughBlock burnCount burnedXor} indexerCapabilities{entitlementsReady indexedBlock}}')
  if not r.get('errors') and r.get('data',{}).get('publicTonswapCampaignActivity'):
   v=r['data']
   require(v['publicTonswapCampaignActivity']==expected,'historical campaign amount/window differs')
   require(v['indexerCapabilities']['entitlementsReady'] is False,'entitlements changed')
   if v['publicBurnActivity'] and v['publicBurnActivity']['startBlock']==28194044 and v['publicBurnActivity']['throughBlock']>expected['throughBlock']:
    result['historicalCampaign']=v;return result
  time.sleep(2)
 raise RuntimeError('timed out waiting for authenticated historical campaign cursor')
