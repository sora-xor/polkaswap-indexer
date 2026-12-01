"""Preserve every #111 gate and verify independently sourced creations plus atomic live continuation."""
from pathlib import Path
import hashlib,importlib.util,json,subprocess,sys,time
# The #112 creation bounds and approved sources stay in their original, separately pinned stage.
CREATION_OPS=Path('/srv/services/pi-stats-recovery-20261107/account-creations-20261111/ops')
if hashlib.sha256((CREATION_OPS/'creation_bound.py').read_bytes()).hexdigest()!='4d45ef294d3d3bf52c62e5e1728b6feac142b552bfcd433dded44079020075bb':
    raise ValueError('creation bounds changed')
sys.path.insert(0,str(CREATION_OPS));from creation_bound import *
QUOTE_OPS=base/'quote-plan-141-20261116/ops'
DEFAULT_PREFIX='9ecb392878904bf4b5a17700a4cec48e8f356d43b969adc645854b803a8d0325'
def predecessor(endpoint,timeout):
    """A separate interpreter preserves the old verifier's own bound module and immutable source namespace."""
    # Only the #111 verifier is re-issued (spec-141 quote plan); its bound and archive modules keep their original pins.
    bind(QUOTE_OPS/'verify_111.py','8eb069a5397611d7f4209c474c9943d7f426a5f0fbd3bb1e86876def8afc633a')
    for n,pin in [('bound.py','c83af814bf2680e0bd41b6bccd0ab3f24e0245c0613651b13327e3c7b9d2ed4f'),('archive_superset.py','bb5ab2faee47320ff5f95f708c54e943596fb3231cd30c2b26d1a5f1cfb28dbc')]:bind(prior_stage/'ops'/n,pin)
    code=f'import sys,json;sys.path.insert(0,{str(QUOTE_OPS)!r});import verify_111;print(json.dumps(verify_111.check(json.loads(sys.argv[1]),int(sys.argv[2]))))'
    return json.loads(subprocess.check_output([sys.executable,'-I','-B','-c',code,json.dumps(endpoint),str(timeout)],timeout=timeout+60))
def check(endpoint,timeout=1500,prefix_sha=None):
    pin=prefix_sha or DEFAULT_PREFIX;a,m,cold=approved_source(pin)
    inherited=predecessor(endpoint,timeout)
    path=base/'verified-incoming-bridge-20261109/ops/verify_incoming.py';bind(path,'270d73db6e5b38ae4eef2219a007ae712fa2cb6e9a3f90d68b88a583b154a939')
    spec=importlib.util.spec_from_file_location('creation_api_transport',path);api=importlib.util.module_from_spec(spec);spec.loader.exec_module(api)
    query='{target:networkSnapshots(first:1,filter:{id:{equalTo:"block-28315078"}}){nodes{id accounts accountCreations}} hour:networkSnapshots(first:1,filter:{id:{equalTo:"network-all-HOUR-1794315600"}}){nodes{id accounts accountCreations flowAggregation flowBucketStart flowBucketEnd}} old:networkSnapshots(first:1,filter:{id:{equalTo:"block-28305999"}}){nodes{accountCreations}} latest:networkSnapshots(first:1,filter:{type:{equalTo:BLOCK}},orderBy:[TIMESTAMP_DESC]){nodes{id accountCreations}} _health{latestIndexedBlock workerReady workerLag}indexerCapabilities{indexedBlock statsReady historyReady entitlementsReady}}'
    until=time.monotonic()+timeout
    while time.monotonic()<until:
        v=api.graphql(endpoint,query);t,=v['target']['nodes'];hour,=v['hour']['nodes'];old,=v['old']['nodes'];latest,=v['latest']['nodes']
        assert t['accounts']is None and hour['accounts']is None and old['accountCreations']is None
        assert t['accountCreations']==1 and hour['accountCreations']==sum(c for h,ts,c in m['counts']if 1794315600<=ts<1794319200)==1
        assert hour['flowAggregation']=='CALENDAR' and hour['flowBucketStart']==1794315600 and hour['flowBucketEnd']==1794319200
        h=int(latest['id'].removeprefix('block-'));count=latest['accountCreations'];health=v['_health'];caps=v['indexerCapabilities']
        assert caps['statsReady'] and caps['historyReady'] and caps['entitlementsReady']is False
        if h>m['throughBlock'] and h==health['latestIndexedBlock']==caps['indexedBlock'] and type(count)is int and count>=0 and health['workerReady'] and health['workerLag']<=2:break
        time.sleep(2)
    else:raise RuntimeError('account creation continuation did not become ready')
    return inherited|{'accountCreations':{'manifestSha256':pin,'sourceRole':'expected-count-oracle','throughBlock':m['throughBlock'],
      'coveredBlocks':cold['blocks'],'creationCount':cold['creations'],'affectedBlock':28315078,'affectedBlockCount':1,'affectedHourCount':1,
      'legacyAccountsUnavailable':True,'liveContinuationVerified':True,'entitlementsUnavailable':True,'latestObserved':latest,'health':health}}
if __name__=='__main__':
    # Report only; never replace receipts inside the original, separately pinned stages.
    print(json.dumps(check(4042),sort_keys=True),flush=True)
