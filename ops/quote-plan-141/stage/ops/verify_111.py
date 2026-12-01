"""Read every protected metric and individual interval from the actual private, permanent or public GraphQL endpoint."""
from pathlib import Path
import hashlib,importlib.util,json,sys,time
# The #111 day bounds and archive comparison stay in their original, separately pinned stage.
here=Path('/srv/services/pi-stats-recovery-20261107/verified-network-day-extension-20261110/ops');sys.path.insert(0,str(here))
from bound import *
def load(name,f,pin):
 bind(f,pin);spec=importlib.util.spec_from_file_location(name,f);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m);return m
def totals(data,lo,hi):
 """Use the verified source ledger as an independent oracle, including independently clipped seconds."""
 rows=[]
 for d in data['days']:
  a,b=max(lo,d['start']),min(hi,d['end'])
  if a<b:
   sparse=[x for x in d['sparse'] if a<=x[1]<b]
   rows.append({'start':a,'end':b,**{k:sum(x[j+2] for x in sparse) for j,k in enumerate(data['fields'])}})
 return rows
def intervals(s):
 """Exercise nine full days, 216 hours, 18 clipping cases, adjacent days, and a genuinely missing second."""
 ranges=[]
 for d in s['days']:
  a,b=d['start'],d['end'];ranges += [(a,b),(a+7,b-13),(b-1,b),*[(a+i*3600,a+(i+1)*3600) for i in range(24)]]
 nov=next(d for d in s['days'] if d['day']=='2025-11-10');june=next(d for d in s['days'] if d['day']=='2026-06-25')
 ranges.extend([(june['end'],june['end']+1),(nov['end']-3600,nov['end']+3600)])
 return ranges
def check(endpoint,timeout=260):
 before,s=validate()
 parent=load('protected109',base/'quote-plan-141-20261116/ops/private-109.py','526920205fdc42025a034693398839f9397246dcf7c25cd2d06eafc71142ba09').check(endpoint,timeout)
 assert parent['incomingBridge']['actualCases']==370 and parent['incomingBridge']['status']['_health']['workerReady']
 transport=load('transport111',base/'verified-incoming-bridge-20261109/ops/verify_incoming.py','270d73db6e5b38ae4eef2219a007ae712fa2cb6e9a3f90d68b88a583b154a939')
 cases=intervals(s);assert len(cases)==245 and len(set(cases))==245
 results=[];blocks=[]
 for start in range(0,245,5):
  sub=cases[start:start+5]
  fields=' indexerCapabilities{indexedBlock statsReady historyReady entitlementsReady} _health{latestIndexedBlock workerReady workerLag}'
  # Five aliases keep these bounded reads below the production query limits.
  query='{'+ ' '.join(f'x{i}:verifiedNetworkCounterDays(start:{a},end:{b})'+'{start end '+' '.join(s['fields'])+'}' for i,(a,b) in enumerate(sub))+fields+'}'
  answer=transport.graphql(endpoint,query);cap=answer['indexerCapabilities'];h=answer['_health']
  assert cap['indexedBlock']==h['latestIndexedBlock'] and cap['statsReady'] and cap['historyReady'] and not cap['entitlementsReady'] and h['workerReady'] and h['workerLag']<=2
  blocks.append(cap['indexedBlock'])
  for i,(a,b) in enumerate(sub):
   v=answer['x'+str(i)];assert v==totals(s,a,b),(a,b);results.append(v)
 assert blocks==sorted(blocks) and results[-2]==[] and len(results[-1])==2
 m=bind(app/'inputs'/roster/'manifest.json',roster);raw=hashlib.sha256(m+b'\n').hexdigest();assert raw=='292ce3907af99854d403f1957b7fc81c712fce954e59abe4f4a2dfe32c43d1d3'
 accounts=json.loads(m);assert len(accounts['knownOwnerDigests'])==338 and len(accounts['uncertain'])==6
 return {'predecessorChecks':parent,'archivedCounters':{'sha256':pin,'previousSha256':prior,'unchangedDays':6,'addedDays':added,'sourceBlocks':119022,'dayCount':9,'missingSecondAbsent':True,'fullDays':[results[i*27][0] for i in range(9)],'clippedDays':results[-1],'actualCases':len(results),'health':h,'firstIndexed':blocks[0],'lastIndexed':blocks[-1]},'earlierParticipants':{'sha256':roster,'sourcePackageSha256':raw,'known':338,'unresolved':6}}
if __name__=='__main__':
 # Report only; never replace receipts inside the original, separately pinned stages.
 print(json.dumps(check(4042,1500),sort_keys=True),flush=True)
