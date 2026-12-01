"""Verify the real API, independent raw projections and the exact existing website reader against the same listener."""
from pathlib import Path
import hashlib,importlib.util,json,sys,subprocess,time
root=Path('/srv/services/pi-stats-recovery-20261107');ops=root/'complete-evidence-scopes-20261110/ops';quotes=root/'quote-plan-141-20261116/ops'
sys.path.insert(0,str(root/'campaign-admission-v1/release'));import controller as c
def module(name,pin,folder=ops):
 f=folder/(name+'.py');assert hashlib.sha256(f.read_bytes()).hexdigest()==pin
 s=importlib.util.spec_from_file_location(name,f);v=importlib.util.module_from_spec(s);s.loader.exec_module(v);return v
def check(port,timeout=260):
 # The spec-141 quote plan is the only change; every other #109 check and input keeps its original pin.
 api=module('full_before_campaign','c28561b72def3680d39a681f9a635b814fb4dc313b54844e85987eaf9bf96ffb',quotes)
 limit=time.monotonic()+timeout
 while time.monotonic()<limit:
  try:
   q=api.gql(port,'{_health{workerReady workerLag}indexerCapabilities{historyReady statsReady entitlementsReady} publicBurnActivity{startBlock}}')['data']
   if q['_health']['workerReady'] and q['_health']['workerLag']<=2 and q['indexerCapabilities']=={'historyReady':True,'statsReady':True,'entitlementsReady':False} and q['publicBurnActivity']['startBlock']==28191817:break
  except (OSError,subprocess.SubprocessError,ValueError,KeyError,TypeError):pass
  time.sleep(3)
 else:raise RuntimeError('private worker not ready for the restored recent interval')
 v=api.full_before_campaign(port,timeout)
 v['incomingBridge']=module('verify_scopes','8efd493bc3e13e3a57258086a4bda7de0253528e640072375c8af0da11c35185').verify_incoming(port)
 if port in (4039,4042):
  fixed=root/'earlier-account-participation-20261110/ops/fixed-reader.mjs'
  assert hashlib.sha256(fixed.read_bytes()).hexdigest()=='31723b5bd3d8b338609ca08df66dbb9236e4d06879ff52c20910f8299054244f'
  v['shippedNetworkReader']=json.loads(subprocess.check_output(['/opt/node-v24.22.2-linux-x64/bin/node',str(fixed),str(port)],timeout=180))
 return v
if __name__=='__main__':
 # Report only; never replace receipts inside the original, separately pinned stages.
 print(json.dumps(check(4042,1500),sort_keys=True),flush=True)
