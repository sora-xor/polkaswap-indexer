"""Check the immutable Burn release, its inherited Kasumi binding and optional prefix."""
import hashlib,sys,json,os,stat
from pathlib import Path
p=Path('/srv/services/pi-stats-recovery-20261107')
d=p/'history-staking-20261109';base=p/'kasumi-20261109';release=d/'release'
def sha(b):return hashlib.sha256(b).hexdigest()
def trusted(path):
    for item in (path,*path.parents):
        s=item.lstat()
        if s.st_uid!=0 or s.st_mode&0o022 or stat.S_ISLNK(s.st_mode):raise RuntimeError('unsealed path '+str(item))
def check(pin,mode):
    manifest=d/'ops/runtime.json';trusted(manifest);trusted(Path(__file__).resolve())
    if sha(manifest.read_bytes())!=pin:raise RuntimeError('unexpected runtime manifest')
    m=json.loads(manifest.read_bytes());files={str(f.relative_to(release)) for f in (release/'dist').rglob('*') if f.is_file()}|{'package.json','yarn.lock'}
    if files!=set(m['files']):raise RuntimeError('runtime file set mismatch')
    if (release/'node_modules').resolve(strict=True)!=(p/'release-v3-calendar/node_modules').resolve(strict=True): raise RuntimeError('dependency path mismatch')
    for n,h in m['files'].items():
        f=release/n;trusted(f)
        if sha(f.read_bytes())!=h:raise RuntimeError('runtime checksum mismatch: '+n)
    history=p/'burn-history-20261109/ops/history.json';trusted(history)
    envfile=p/'burn-history-20261109/ops/history.env';trusted(envfile)
    if envfile.read_text()!=f'PUBLIC_BURN_HISTORY_PATH={history}\nPUBLIC_BURN_HISTORY_SHA256={sha(history.read_bytes())}\n':raise RuntimeError('history pin mismatch')
    witness=d/'ops/history-wire.json';trusted(witness)
    if sha(witness.read_bytes())!='3b303eba99055e71dc23b428ecbaad2ce1756cec9fb2771e12e78c8c9dc78d6d':raise RuntimeError('wire witness differs')
    if mode=='private':
        if (base/'data/live').stat().st_ino!=(d/'canary/live').stat().st_ino:raise RuntimeError('isolated database mount is missing')
    elif mode=='production':
        envfile=p/'burn-activity-20261109/ops/prefix.env';trusted(envfile)
        prefix=p/'burn-activity-20261109/ops/prefix.json';trusted(prefix)
        if envfile.read_text()!=f'PUBLIC_BURN_PREFIX_PATH={prefix}\nPUBLIC_BURN_PREFIX_SHA256={sha(prefix.read_bytes())}\n':raise RuntimeError('immutable prefix pin mismatch')
    else:raise RuntimeError('unrecognized release mode')
    print(json.dumps({'publicBurnReleaseVerified':True,'releaseMode':mode,'changedRuntimeModules':m['overlay'],'entitlementsCertified':False}))
if __name__=='__main__':check(*sys.argv[1:])
