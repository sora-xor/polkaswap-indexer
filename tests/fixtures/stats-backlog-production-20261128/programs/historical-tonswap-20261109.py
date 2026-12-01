"""Check the immutable Burn release, its inherited Kasumi binding and optional prefix."""
import hashlib,sys,json,os,stat
from pathlib import Path
p=Path('/srv/services/pi-stats-recovery-20261107')
d=p/'historical-tonswap-20261109';base=p/'kasumi-20261109';release=d/'release'
def sha(b):return hashlib.sha256(b).hexdigest()
def trusted(path):
    for item in (path,*path.parents):
        s=item.lstat()
        if s.st_uid!=0 or s.st_mode&0o022 or stat.S_ISLNK(s.st_mode):raise RuntimeError('unsealed path '+str(item))
PIN='16160efb470abe65637be13ac17e7a9c3fcea48a6d0f0204297fdb9ef5cc7c42'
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
    witness=p/'activity-coverage-20261109/ops/account-coverage.json';trusted(witness)
    if sha(witness.read_bytes())!='304edcc98a192bd2bf671723da0cc10c070d1a7617ba99a7673e0a4350a049ce':raise RuntimeError('retained account witness differs')
    envfile=p/'activity-coverage-20261109/ops/activity.env';trusted(envfile)
    if envfile.read_text()!=f'STATS_ACTIVITY_COVERAGE_FILE={witness}\nSTATS_ACTIVITY_COVERAGE_SHA256=304edcc98a192bd2bf671723da0cc10c070d1a7617ba99a7673e0a4350a049ce\n':raise RuntimeError('account activity environment differs')
    witness=p/'wire-suffix-20261109/ops/history-wire.json';trusted(witness)
    if sha(witness.read_bytes())!='141dc50c6d0eaea6392d8447928bc8a02e036f01854ea76f83524f2a63fa1c3a':raise RuntimeError('full wire envelope checksum differs')
    archive=p/'closed-vaults-r2-20261109/ops/vaults.json';trusted(archive)
    envfile=p/'closed-vaults-r2-20261109/ops/vaults.env';trusted(envfile)
    if sha(archive.read_bytes())!=PIN or envfile.read_text()!=f'CLOSED_VAULT_HISTORY_FILE={archive}\nCLOSED_VAULT_HISTORY_SHA256={PIN}\n':raise RuntimeError('closed vault evidence differs')
    campaign=p/'campaign-proof-27720478-27728669-20261109/campaign-prefix.json';trusted(campaign)
    receipt=p/'campaign-proof-27720478-27728669-20261109/campaign-source-receipt.json';trusted(receipt);info=json.loads(receipt.read_bytes());data=json.loads(campaign.read_bytes())
    if sha(campaign.read_bytes())!='1b5d65a120f725904c710976ee872cd7da13c08c862b4fe6d99caa99527c2732' or sha(receipt.read_bytes())!='d56698d90026912437caae9ec1f961279f64fbd7425f2d597e33ec05bff14bee' or data['sourceSha256']!=sha(receipt.read_bytes()):raise RuntimeError('campaign or source hash differs')
    for field in ('genesisHash','policyHash','admissionDigest','startParentHash','throughBlock','throughTimestamp','throughHash','burnCount','burnedXor','tonswapCount','tonswapXor'):
        if info[field]!=data[field]:raise RuntimeError('campaign differs from source receipt')
    if data['startBlock']!=info['firstBlock'] or data['startBlock']!=27720478 or info['throughBlock']-info['firstBlock']+1!=8192 or info['native']['verifiedPages']!=512:raise RuntimeError('unexpected campaign closure')
    envfile=d/'ops/campaign.env';trusted(envfile)
    if envfile.read_text()!=f'PUBLIC_TONSWAP_CAMPAIGN_PATH={campaign}\nPUBLIC_TONSWAP_CAMPAIGN_SHA256=1b5d65a120f725904c710976ee872cd7da13c08c862b4fe6d99caa99527c2732\n':raise RuntimeError('campaign environment differs')
    if mode=='private':
        if (base/'data/live').stat().st_ino!=(d/'canary/live').stat().st_ino:raise RuntimeError('isolated database mount is missing')
    elif mode=='production':
        envfile=p/'burn-activity-20261109/ops/prefix.env';trusted(envfile)
        prefix=p/'burn-activity-20261109/ops/prefix.json';trusted(prefix)
        if envfile.read_text()!=f'PUBLIC_BURN_PREFIX_PATH={prefix}\nPUBLIC_BURN_PREFIX_SHA256={sha(prefix.read_bytes())}\n':raise RuntimeError('immutable prefix pin mismatch')
    else:raise RuntimeError('unrecognized release mode')
    print(json.dumps({'publicBurnReleaseVerified':True,'releaseMode':mode,'changedRuntimeModules':m['overlay'],'entitlementsCertified':False}))
if __name__=='__main__':check(*sys.argv[1:])
