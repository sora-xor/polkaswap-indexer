"""Admit a sealed pre-fork campaign prefix to the immutable Pi 104 executable."""
import fcntl
import importlib.util
import json
import os
import pwd
import re
import shutil
import stat
import subprocess
import sys
import time
from pathlib import Path

sys.dont_write_bytecode=True
sys.path.insert(0,str(Path(__file__).resolve().parent))
import host as h

FIRST=27_720_478
END=28_191_816
NAME=re.compile(r'campaign-proof-27720478-([1-9][0-9]{7})-[A-Za-z0-9-]+\Z')
HEX=re.compile(r'[0-9a-f]{64}\Z')
FIELDS='startBlock throughBlock throughTimestamp burnCount burnedXor tonswapCount tonswapXor'
BASE_UNIT=h.VOLATILE/h.CANARY
CANARY_DIR=h.VOLATILE/(h.CANARY+'.d')
JOURNAL=h.STATE/'pending.json'
FAILURES=h.STATE/'failures.json'
DROP=h.LIVE_DIR/h.DATA_OVERRIDE

def pinpath(value):
    h.require(isinstance(value,str) and bool(HEX.fullmatch(value)),'invalid stage identifier')
    return h.STAGES/value

def package_name(value):
    h.require(isinstance(value,str) and bool(NAME.fullmatch(value)),'invalid package directory')
    return h.BASE/value

def eligible(current,end):
    """Admit at least twice the current coverage or the final short interval."""
    return FIRST<=current<end<=END and (end==END or end-FIRST+1>=2*(current-FIRST+1))

def env_bytes(stage,pin):
    return f'PUBLIC_TONSWAP_CAMPAIGN_PATH={stage}/served-prefix.json\nPUBLIC_TONSWAP_CAMPAIGN_SHA256={pin}\n'.encode()

def override(pin,private=False):
    stage=pinpath(pin)
    mode='private' if private else 'production'
    attestation=h.sha(read_small(stage/'stage.json',16384))
    conf=(f'# campaign-prefix {pin}\n[Service]\nTimeoutStartSec=10min\nEnvironmentFile={stage}/campaign.env\n'
          f'ExecStartPre=/usr/bin/env --chdir={h.CODE} /usr/bin/sha256sum --strict --status -c ARTIFACTS.sha256\n'
          f'ExecStartPre=/usr/bin/python3 -I {h.CODE}/controller.py preflight {pin} {attestation} {mode}\n')
    return conf.encode()


def private_drop(name, runtime, pin):
    """A private #106 starts with its own clone inode and keeps its full artifact preflight."""
    path = h.LIVE_DIR / name
    h.verify_pins([(path, h.runtime_drop_pins(runtime)[name])])
    data = path.read_bytes()
    for layer in h.incoming_chain(runtime):
        if name != layer.drop_name:
            continue
        if layer is h.WITNESS_RUNTIME or layer is h.BRIDGE_RUNTIME or layer is h.BACKLOG_RUNTIME:
            # Only a content checksum and an exec-scoped witness, repair or threshold change in these layers.
            # The inherited preflights still verify the private database mount.
            continue
        if layer.account_stage is not None:
            # The account-only release provides its own authenticated private mount preflight.
            if layer.upgrades:
                program=layer.app/'ops/preflight.py'
                argument=layer.upgrades.sha256
            elif layer.creations:
                program=layer.app/'ops/preflight.py'
                argument=layer.creations.sha256
            elif layer.counters:
                program=(layer.counters.extension_stage or layer.app)/'ops/preflight.py'
                argument=layer.counters.sha256
            else:
                program = (layer.complete.stage if layer.complete else layer.account_stage) / 'ops/preflight.py'
                argument = layer.incoming_manifest_sha if layer.complete else layer.earlier_account_sha
            prefix = f'ExecStartPre=/usr/bin/python3 -I {program} {argument} '
            original = (prefix + 'production\n').encode()
            h.require(HEX.fullmatch(pin) and data.count(original)==1, 'unexpected account-only production preflight')
            data = data.replace(original,(prefix + 'campaign-private ' + pin + '\n').encode())
            continue
        # The 106 preflight pins its executable inventory. The 107 preflight pins its input and embeds its executable pin.
        argument = layer.runtime_sha if layer is h.INCOMING_RUNTIME else (layer.earlier_account_sha or layer.incoming_manifest_sha)
        original = f'ExecStartPre=/usr/bin/python3 -I {layer.app}/ops/preflight.py {argument} production\n'.encode()
        h.require(data.count(original)==1, 'unexpected incoming production preflight')
        layer_arg = '' if runtime is h.INCOMING_RUNTIME else ' ' + layer.runtime_sha
        replacement = f'ExecStartPre=/usr/bin/python3 -I {h.CODE}/controller.py incoming-private {pin}{layer_arg}\n'.encode()
        data = data.replace(original, replacement)
    return data


def verify_extended_inventory(layer, inventory):
    """The 107 preflight also rejects files outside its signed dist inventory, for both generations."""
    release = layer.app / 'release'
    actual = {str(path.relative_to(release)) for path in (release / 'dist').rglob('*') if path.is_file()}
    h.require(set(inventory['files']) == actual | {'package.json', 'yarn.lock'}, 'unexpected incoming runtime file set')


def verify_earlier_account_clone(layer):
    """Require the 108 participation input and its authenticated terminal height in the private service environment."""
    pin = layer.earlier_account_sha
    path = layer.app / 'inputs' / pin / 'manifest.json'
    h.verify_pins([(path, pin)])
    h.require(os.environ.get('STATS_EARLIER_ACCOUNT_FILE') == str(path) and
              os.environ.get('STATS_EARLIER_ACCOUNT_SHA256') == pin, 'incorrect earlier-account clone environment')
    source = h.load(path)
    h.require(source.get('throughBlock') == 28309560 and
              source.get('throughHash') == '0x478f214dc215753a5ee9222b26438314e0cc1e4c98ded30dc0f69e4d7bb4d4b9' and
              source.get('witnessSha256') == '6cb68e586f1fb31823f27c96d9f6a6081a89e10035ce22f378207ca5875d0929',
              'unexpected earlier-account witness')


def verify_incoming_clone(runtime, pin, required_runtime_sha=None):
    """Each inherited preflight checks its own executable and the selected input on the campaign clone."""
    # An exec-only data layer shares the #108 executable pin. Its separate signed
    # preflight checks the new selection; the original layers retain their own selectors.
    layers=tuple(layer for layer in h.incoming_chain(runtime) if layer.account_stage is None)
    if required_runtime_sha is None:
        h.require(len(layers)==1, 'an inherited private preflight needs its exact runtime pin')
        layer=layers[0]
    else:
        matched=[layer for layer in layers if layer.runtime_sha==required_runtime_sha]
        h.require(len(matched)==1, 'unexpected private runtime inventory')
        layer=matched[0]
    h.verify_pins(((layer.app/'ops/runtime.json',layer.runtime_sha), *layer.receipt_pins, *runtime.receipt_pins))
    # Both #106 and #107 locate a selected manifest inside #106's immutable inputs directory.
    inherited_pin=layers[-1].incoming_manifest_sha
    evidence=h.INCOMING_RUNTIME.app/'inputs'/inherited_pin/'manifest.json'
    h.require(os.environ.get('STATS_INCOMING_BRIDGE_FILE')==str(evidence) and
              os.environ.get('STATS_INCOMING_BRIDGE_SHA256')==inherited_pin,
              'incorrect incoming clone environment')
    inventory=h.load(layer.app/'ops/runtime.json')
    if h.EXTENDED_RUNTIME in layers:
        verify_extended_inventory(layer, inventory)
    if h.EXTENDED_RUNTIME is not None and layer is h.EXTENDED_RUNTIME:
        h.require(inventory['previousRuntimeSha256']==h.INCOMING_RUNTIME.runtime_sha, 'incorrect extended runtime predecessor')
    if layer.earlier_account_sha:
        parent = h.load(h.EXTENDED_RUNTIME.app/'ops/runtime.json')
        h.require(inventory['previousRuntimeSha256'] == h.EXTENDED_RUNTIME.runtime_sha and
                  inventory['sourceBase'] == parent['sourceCommit'] and inventory['files'] == parent['files'] | inventory['overlay'],
                  'incorrect participation runtime ancestry')
        verify_earlier_account_clone(layer)
    h.verify_pins([(layer.app/'release'/name,digest) for name,digest in inventory['files'].items()])
    source=h.load(evidence)
    h.require(source['predicateSha256']=='b8b71dc36ba8480ce9b2d6d142f0158195480d63368c471c1e481f52fbf4d8ee' and
              h.sha((evidence.parent/'source.json').read_bytes())==source['sourceSha256'], 'wrong incoming clone source')
    manifest=(h.DB/'MANIFEST').read_bytes()
    h.require(h.sha(manifest[:-32])==manifest[-32:].hex() and manifest[24:40].hex()==inventory['databaseId']==h.DB_ID and
              os.path.samestat(h.DB.stat(),(pinpath(pin)/'canary/live').stat()) and h.DB.stat().st_ino!=inventory['permanentInode'],
              'wrong incoming clone database identity')


def private_launch(runtime, pin):
    """The canary's final drop-in supplies the selected executable and both private ports."""
    drop = h.LIVE_DIR / runtime.drop_name
    h.verify_pins([(drop, runtime.drop_sha)])
    commands = [line for line in drop.read_text().splitlines() if line.startswith('ExecStart=/usr/bin/env ')]
    h.require(len(commands) == 1 and str(runtime.app/'release') in commands[0], 'unexpected selected launcher')
    cmd = commands[0]
    for old, new in [('PORT=4039 ', 'PORT=4040 '), ('PORT=9469 ', 'PORT=9470 ')]:
        h.require(cmd.count(old) == 1, 'unexpected application ports')
        cmd = cmd.replace(old, new)
    conf = f'[Service]\nRestart=no\nBindPaths={pinpath(pin)}/canary/live:{h.DB}\nExecStart=\n{cmd}\n'
    return conf.encode()

def selected():
    """Read the exact package selected by the one managed systemd drop-in."""
    if not DROP.exists():
        return h.BASELINE,h.BASELINE_SHA
    h.trusted(DROP)
    raw=DROP.read_bytes()
    first=raw.splitlines()[0].decode()
    match=re.fullmatch('# campaign-prefix ([a-f0-9]{64})',first)
    h.require(match is not None,'unexpected campaign drop-in')
    pin=match.group(1)
    h.require(raw==override(pin),'unknown campaign configuration')
    ref=pinpath(pin)/'stage.json';h.trusted(ref)
    return package_name(h.load(ref)['package']),pin

def candidate_list(previous,end):
    options=[]
    for folder in h.BASE.iterdir():
        match=NAME.fullmatch(folder.name)
        if match and folder!=previous and eligible(end,int(match.group(1))):
            options.append((int(match.group(1)),folder))
    return [folder for _,folder in sorted(options,reverse=True)]

def read_small(path,limit):
    """Read exactly one trusted, bounded, non-symlink regular file without blocking on a device."""
    h.trusted(path)
    fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
    with os.fdopen(fd,'rb') as f:
        info=os.fstat(f.fileno())
        h.require(stat.S_ISREG(info.st_mode) and 0<info.st_size<=limit,'invalid admission sidecar: '+str(path))
        data=f.read(limit+1)
        h.require(len(data)==info.st_size,'admission sidecar changed: '+str(path))
        return data

def immutable(path,data):
    if path.exists():
        h.require(read_small(path,len(data))==data,'existing immutable admission bytes differ')
    else:h.atomic(path,data,0o444)

def verify(candidate,previous,*,end=None):
    from verify_package import verify_package
    m=read_small(candidate/'campaign-prefix.json',8192);pin=h.sha(m)
    approval_path=h.BASE/'campaign-proof-verified'/(pin+'.json')
    approval=read_small(approval_path,131072)
    data=verify_package(candidate,previous)
    h.require(data['sha256']==pin and approval==read_small(approval_path,131072),'approval changed during verification')
    data['approvalSha256']=h.sha(approval)
    h.require(Path(data['package'])==candidate and HEX.fullmatch(data['sha256']) and HEX.fullmatch(data['source_sha256']),'unbound package result')
    m=data['manifest']
    h.require(h.sha((candidate/'campaign-prefix.json').read_bytes())==data['sha256'] and
              h.sha((candidate/'campaign-source-receipt.json').read_bytes())==data['source_sha256']==m['sourceSha256'],
              'package changed after verification')
    h.require(m['startBlock']==FIRST and m['throughBlock']==int(NAME.fullmatch(candidate.name).group(1)),'package directory and interval differ')
    if end is not None:h.require(eligible(end,m['throughBlock']),'campaign increment outside publication policy')
    return data

def preflight(pin,attestation,mode):
    """Verify the promoted local attestation in bounded reads; the original raw tar is read only during admission."""
    runtime=h.verified_runtime()
    if runtime.complete:
        h.require(pin==h.FINAL_CAMPAIGN_PIN,'complete sources need the final campaign pin')
    stage=pinpath(pin)
    raw=read_small(stage/'stage.json',16384)
    h.require(bool(HEX.fullmatch(attestation)) and h.sha(raw)==attestation,'wrong admission attestation')
    ref=json.loads(raw)
    h.require(ref['pin']==pin and ref['runtime']==h.RUNTIME and ref['databaseId']==h.DB_ID and
              package_name(ref['package']).name==ref['package'] and package_name(ref['previous']).name==ref['previous'],
              'wrong admission scope')
    mraw=read_small(stage/'served-prefix.json',8192)
    source=read_small(stage/'source-receipt.json',1<<20)
    approval=read_small(stage/'approval.json',131072)
    m=json.loads(mraw)
    h.require(h.sha(mraw)==pin and h.sha(source)==m['sourceSha256']==ref['sourceSha256'] and
              h.sha(approval)==ref['approvalSha256'] and eligible(ref['previousEnd'],m['throughBlock']) and
              m['startBlock']==FIRST and m['throughBlock']==ref['end'],'invalid sealed campaign proof or progression')
    ef=read_small(stage/'campaign.env',1024)
    h.require(ef==env_bytes(stage,pin),'stage environment changed')
    h.require(os.environ.get('PUBLIC_TONSWAP_CAMPAIGN_PATH')==str(stage/'served-prefix.json') and
              os.environ.get('PUBLIC_TONSWAP_CAMPAIGN_SHA256')==pin,'effective startup environment differs')
    h.require((h.DB/'MANIFEST').read_bytes()[24:40].hex()==h.DB_ID,'Kasumi identity changed')
    if mode=='private':
        h.require(os.path.samestat(h.DB.stat(),(stage/'canary/live').stat()),'private service must mount its own clone')
    elif mode=='production':
        h.require(DROP.exists() and DROP.read_bytes()==override(pin),'production drop-in changed')
        h.require(not os.path.ismount(h.DB),'permanent writer unexpectedly uses a bind-mounted database')
    else:raise ValueError('unknown campaign release mode')

def acceptance_api():
    return load_verifier(h.APP/'ops/verify_api.py', h.VERIFY_API_PIN, 'pi104_acceptance')


def load_verifier(path, pin, name):
    h.verify_pins([(path, pin)])
    spec=importlib.util.spec_from_file_location(name,path)
    mod=importlib.util.module_from_spec(spec);spec.loader.exec_module(mod);return mod


def archived_acceptance(endpoint,runtime,timeout):
    """Confirm the complete #109 evidence, six independently reconstructed days, and bounded participant roster."""
    check=load_verifier(runtime.incoming_verifier,runtime.incoming_verifier_sha,'pi110_acceptance').check
    combined=check(endpoint,timeout,runtime.creations.sha256) if runtime.creations else check(endpoint,timeout)
    prior=combined['predecessorChecks'];incoming=prior['incomingBridge'];days=combined['archivedCounters'];accounts=combined['earlierParticipants']
    h.require(incoming['manifestSha256']==runtime.incoming_manifest_sha and incoming['actualCases']==370 and
              incoming['earlierAccounts']['sha256']==h.ACCOUNT_REFRESH_PIN and incoming['burnSha256']==h.FULL_POSTFORK_BURN_PIN and
              prior['closedVaults']['fullRowMatches']==294 and len(prior['currentPrices']['bookQuotes'])==18,
              'archive verifier lost the complete release predecessor')
    if runtime.quotes:
        # Both on-chain price reads must have run under the reviewed plan of the selected runtime.
        h.require(prior['currentPrices'].get('quotePlans')=={'core':runtime.quotes.sha256,'priceStream':runtime.quotes.sha256},
                  'price witness did not use the reviewed runtime quote plan')
    if runtime.counters.extension_stage is None:
        h.require(days['sourceBlocks']==81529 and days['dayCount']==6 and isinstance(days['clippedDays'],list) and len(days['clippedDays'])==2,
                  'archive verifier did not confirm UTC day scope')
    else:
        h.require(days['sourceBlocks']==119022 and days['dayCount']==9 and days['previousSha256']==h.ARCHIVED_COUNTER_PIN and
                  days['unchangedDays']==6 and days['addedDays']==sorted(h.ADDED_COUNTER_DAYS) and days['actualCases']==245 and
                  isinstance(days['clippedDays'],list) and len(days['clippedDays'])>0,
                  'counter verifier did not confirm the full previous and additional UTC days')
    h.require(days['sha256']==runtime.counters.sha256 and days['missingSecondAbsent'] is True and
              isinstance(days['fullDays'],list) and len(days['fullDays'])==days['dayCount'],
              'archive verifier did not confirm UTC day scope and missing seconds')
    h.require(accounts['sha256']==runtime.earlier_account_sha and accounts['sourcePackageSha256']==h.ARCHIVED_ROSTER_SOURCE_PIN and
              accounts['known']==338 and accounts['unresolved']==6,'archive verifier did not confirm account source')
    result={**prior,'archivedCounters':days,'earlierParticipants':accounts}
    if runtime.creations:
        creation=combined['accountCreations'];prefix=h.load(runtime.creations.file)
        h.require(creation['sourceRole']=='expected-count-oracle' and creation['manifestSha256']==runtime.creations.sha256 and
                  creation['throughBlock']==prefix['throughBlock'] and
                  creation['coveredBlocks']==prefix['throughBlock']-prefix['startBlock']+1 and
                  creation['creationCount']==sum(row[2] for row in prefix['counts']) and
                  creation['affectedBlock']==28315078 and creation['affectedBlockCount']==1 and
                  creation['affectedHourCount']==1 and creation['legacyAccountsUnavailable'] is True and
                  creation['liveContinuationVerified'] is True and creation['entitlementsUnavailable'] is True,
                  'creation verifier did not confirm independent events and protected scopes')
        result['accountCreations']=creation
    return result

def incoming_acceptance(endpoint, runtime):
    if runtime.counters:
        accepted=archived_acceptance(endpoint,runtime,260)
        return {key:accepted[key] for key in ('incomingBridge','archivedCounters','earlierParticipants','accountCreations') if key in accepted}
    if not h.incoming_chain(runtime):
        return {}
    verifier = load_verifier(runtime.incoming_verifier, runtime.incoming_verifier_sha, 'pi106_acceptance')
    result = verifier.verify_incoming(endpoint)
    h.require(isinstance(result, dict) and result.get('manifestSha256') == runtime.incoming_manifest_sha,
              'incoming verifier did not confirm the pinned scope')
    if runtime.earlier_account_sha:
        accounts = result.get('earlierAccounts')
        h.require(isinstance(accounts, dict) and accounts.get('sha256') == runtime.earlier_account_sha,
                  'earlier-account verifier did not confirm the pinned scope')
    return {'incomingBridge': result}

def wait_for_public_prefix(path,timeout=60):
    """Observe the exact snapshot during reload. The previously active nginx worker may still answer briefly."""
    expected=json.loads(read_small(path,8192));want={k:expected[k] for k in FIELDS.split()}
    query='{publicTonswapCampaignActivity{'+FIELDS+'}}'
    api=acceptance_api();deadline=time.monotonic()+timeout
    while time.monotonic()<deadline:
        try:
            reply=api.gql('public',query)
            if not reply.get('errors') and (reply.get('data') or {}).get('publicTonswapCampaignActivity')==want:return
        except (OSError,ValueError,subprocess.SubprocessError):
            pass
        time.sleep(1)
    raise RuntimeError('public nginx listener did not serve the expected prefix during reload')

def verify_complete_recent(burn, capabilities):
    """Bind the advancing post-fork row to the admitted seed and the same live finalized head."""
    from verify_package import amount
    direct,marked=(amount(burn[key]) for key in ('burnedXor','tonswapXor'))
    h.require(burn['throughBlock']==capabilities['indexedBlock'] and burn['throughBlock']>=28281699 and
              type(burn['throughTimestamp']) is int and -15<=time.time()-burn['throughTimestamp']<=65 and
              type(burn['burnCount']) is int and type(burn['tonswapCount']) is int and
              1<=burn['burnCount'] and 0<=burn['tonswapCount']<burn['burnCount'] and
              direct-marked>=10*10**18,
              'recent public Burn changed its seed, scope or finalized head')


def verify_api(endpoint,path,timeout):
    runtime=h.verified_runtime()
    api=(load_verifier(runtime.complete.stage/'ops/full_before_campaign.py',runtime.complete.checker_sha,'pi109_acceptance')
         if runtime.complete else acceptance_api())
    result=archived_acceptance(endpoint,runtime,timeout) if runtime.counters else api.full_before_campaign(endpoint,timeout)
    manifest=read_small(path if path.is_file() else path/'campaign-prefix.json',8192)
    if runtime.complete:
        h.require(h.sha(manifest)==h.FINAL_CAMPAIGN_PIN,'unexpected complete campaign API expectation')
    snapshot=json.loads(manifest)
    expected={k:snapshot[k] for k in FIELDS.split()}
    recent_fields=FIELDS if runtime.complete else 'startBlock throughBlock burnCount burnedXor'
    q='{publicTonswapCampaignActivity{'+FIELDS+'} publicBurnActivity{'+recent_fields+'} indexerCapabilities{entitlementsReady indexedBlock}}'
    for _ in range(45):
        data=api.gql(endpoint,q).get('data') or {}
        if data.get('publicTonswapCampaignActivity') is not None:
            h.require(data['publicTonswapCampaignActivity']==expected,'served historical interval differs')
            burn=data.get('publicBurnActivity')
            expected_start=28191817 if runtime.complete else 28194044
            if burn and burn['startBlock']==expected_start:
                if runtime.complete:
                    verify_complete_recent(burn,data['indexerCapabilities'])
                h.require(data['indexerCapabilities']['entitlementsReady'] is False,'entitlements changed')
                result['historicalCampaign']=data
                h.require(h.verified_runtime()==runtime,'application data selection changed during verification')
                if not runtime.counters:
                    result.update(incoming_acceptance(endpoint,runtime))
                return result
        time.sleep(1)
    raise RuntimeError('new historical cursor unavailable')

def served_input(pin):
    return h.BASELINE/'campaign-prefix.json' if pin==h.BASELINE_SHA else pinpath(pin)/'served-prefix.json'

def header_now(path):
    """Bind both ends of a sealed receipt to the archive serving the active Stats worker."""
    m=h.load(path/'campaign-prefix.json');rpc=acceptance_api().rpc
    h.require(rpc('chain_getBlockHash',[0])==m['genesisHash'] and
              rpc('chain_getBlockHash',[FIRST-1])==m['startParentHash'] and
              rpc('chain_getBlockHash',[m['throughBlock']])==m['throughHash'],'canonical RPC campaign boundary changed')

def record_stage(proof,previous,prior_pin):
    stage=pinpath(proof['sha256']);stage.mkdir(mode=0o750,exist_ok=True)
    h.trusted(stage)
    os.chown(stage,0,pwd.getpwnam('pi-indexer').pw_gid)
    package=Path(proof['package'])
    raw=read_small(package/'campaign-prefix.json',8192);receipt=read_small(package/'campaign-source-receipt.json',1<<20)
    approval=read_small(h.BASE/'campaign-proof-verified'/(proof['sha256']+'.json'),131072)
    h.require(h.sha(raw)==proof['sha256'] and h.sha(receipt)==proof['source_sha256'] and
              h.sha(approval)==proof['approvalSha256'],'input changed since full admission verification')
    # Existing 104 stages and new compatible stages have one data/DB contract. The actual
    # executing binary is independently bound in every journal and final handoff receipt.
    manifest={'package':package.name,'pin':proof['sha256'],'sourceSha256':proof['source_sha256'],
              'approvalSha256':proof['approvalSha256'],'runtime':h.RUNTIME,'databaseId':h.DB_ID,
              'end':proof['manifest']['throughBlock'],'previous':previous.name,'previousPin':prior_pin,
              'previousEnd':json.loads(read_small(previous/'campaign-prefix.json',8192))['throughBlock']}
    immutable(stage/'served-prefix.json',raw);immutable(stage/'source-receipt.json',receipt)
    immutable(stage/'approval.json',approval)
    immutable(stage/'stage.json',(json.dumps(manifest,sort_keys=True)+'\n').encode())
    immutable(stage/'campaign.env',env_bytes(stage,proof['sha256']))
    return stage

def clean_shadow_unit(pin):
    """Remove only this controller's private runtime unit and separately cloned Kasumi data."""
    stage=pinpath(pin)
    if BASE_UNIT.exists():
        h.trusted(BASE_UNIT)
        h.require(BASE_UNIT.read_bytes()==(h.UNITS/h.LIVE).read_bytes(),'private unit contents changed')
    files = list(CANARY_DIR.iterdir()) if CANARY_DIR.exists() else []
    if files:
        runtime=h.verified_runtime()
        pins=h.runtime_drop_pins(runtime)
        for f in files:
            h.trusted(f)
            if f.name == h.PRIVATE_LAUNCH:
                h.require(f.read_bytes()==private_launch(runtime, pin),'unknown private launcher')
            elif f.name == h.DATA_OVERRIDE:
                h.require(f.read_bytes()==override(pin,True),'private unit configuration changed')
            else:
                h.require(f.name in pins and f.read_bytes()==private_drop(f.name,runtime,pin),'unknown private drop-in')
    if h.active(h.CANARY):
        h.require(BASE_UNIT.exists(), 'active canary has no known unit')
        h.run('systemctl','stop',h.CANARY)
    for f in files:
        f.unlink()
    if CANARY_DIR.exists():
        CANARY_DIR.rmdir()
    BASE_UNIT.unlink(missing_ok=True)
    h.run('systemctl','daemon-reload')
    clone=stage/'canary'
    if clone.exists():
        h.require(clone.is_dir() and clone.resolve()==clone and not h.active(h.CANARY),'unsafe private clone cleanup')
        if (clone/'live').exists():
            h.require(not os.path.samestat((clone/'live').stat(),h.DB.stat()) and not os.path.ismount(clone/'live'),'private clone overlaps permanent data')
        shutil.rmtree(clone)

def start_canary(pin):
    stage=pinpath(pin)
    h.require(not h.run('systemctl','show',h.CANARY,'-p','FragmentPath','--value') and
              not BASE_UNIT.exists() and not CANARY_DIR.exists() and not h.active(h.CANARY) and
              not h.run('ss','-ltnH','( sport = :4040 or sport = :9470 )'),'shadow listener unavailable')
    floor=max(16<<30,2*sum(f.stat().st_blocks*512 for f in h.DB.iterdir() if f.is_file()))
    h.require(shutil.disk_usage(stage).free>floor,'insufficient space for isolated Kasumi copy')
    scratch=stage/'canary';scratch.mkdir(mode=0o700);acct=pwd.getpwnam('pi-indexer');os.chown(scratch,acct.pw_uid,acct.pw_gid)
    copy=json.loads(h.run('runuser','-u','pi-indexer','--','/usr/bin/python3','-I',str(h.CODE/'clone.py'),str(scratch/'live'),timeout=180))
    h.require(copy['databaseId']==h.DB_ID,'copied unexpected Kasumi database')
    h.record(stage/'clone.json',copy)
    h.atomic(BASE_UNIT,(h.UNITS/h.LIVE).read_bytes());CANARY_DIR.mkdir(mode=0o755)
    runtime=h.verified_runtime()
    pins=h.runtime_drop_pins(runtime)
    for name in pins:h.atomic(CANARY_DIR/name,private_drop(name,runtime,pin))
    h.atomic(CANARY_DIR/h.PRIVATE_LAUNCH,private_launch(runtime, pin))
    h.atomic(CANARY_DIR/h.DATA_OVERRIDE,override(pin,True))
    h.run('systemctl','daemon-reload');h.run('systemd-analyze','verify',h.CANARY)
    expected={str(CANARY_DIR/name) for name in [*pins,h.DATA_OVERRIDE,h.PRIVATE_LAUNCH]}
    actual=set(h.run('systemctl','show',h.CANARY,'-p','DropInPaths','--value').split())
    h.require(actual==expected and h.run('systemctl','show',h.CANARY,'-p','FragmentPath','--value')==str(BASE_UNIT),
              'unexpected private service selection')
    h.run('systemctl','start',h.CANARY,timeout=660)

def active_drop():
    if not DROP.exists():return None
    h.trusted(DROP);return DROP.read_bytes()

def set_drop(expected,new):
    h.require(active_drop()==expected,'concurrent permanent override change')
    if new is None:
        DROP.unlink(missing_ok=True);h.sync_directory(DROP.parent)
    else:h.atomic(DROP,new)

def route_original():
    original,temp=h.routing_files()
    if h.ORIGIN.read_bytes()==temp:h.set_route(temp,original)

def selection_receipt(runtime):
    """Data-only applications share an executable, so bind their exact effective drop too."""
    return {'runtimeDropSha256':runtime.drop_sha} if runtime.account_stage is not None else {}


def matches_selection(receipt, runtime):
    return (receipt.get('runtimeSha256',h.RUNTIME)==runtime.runtime_sha and
            receipt.get('runtimeDropSha256')==selection_receipt(runtime).get('runtimeDropSha256'))


def journal(pin,phase):
    runtime = h.verified_runtime()
    if JOURNAL.exists():
        old=h.load(JOURNAL)
        h.require(old['pin']==pin and matches_selection(old,runtime),
                  'runtime changed during active campaign handoff')
    h.record(JOURNAL,{'pin':pin,'phase':phase,'runtimeSha256':runtime.runtime_sha,**selection_receipt(runtime)})

def recover(boot=False):
    if not JOURNAL.exists():return
    h.trusted(JOURNAL);j=h.load(JOURNAL);pin=j['pin'];stage=pinpath(pin);ref=h.load(stage/'stage.json')
    runtime=h.verified_runtime()
    h.require(matches_selection(j,runtime),'interrupted handoff belongs to a different runtime')
    last=ref['previousPin'];before=None if last==h.BASELINE_SHA else override(last)
    ours=override(pin);actual=active_drop()
    h.require(actual in (before,ours),'concurrent writer configuration blocks recovery')
    route_original()
    # A durable success receipt precedes cleanup. A reboot keeps a committed new release.
    committed=(stage/'accepted.json').exists()
    if not committed and actual==ours:
        set_drop(ours,before);h.run('systemctl','daemon-reload')
    if boot:return
    if not committed and j['phase'] in ('permanent','verified'):
        if h.active(h.CANARY):
            h.worker_identity(h.CANARY,stage/'canary/live')
            verify_api(4040,package_name(ref['package']),120)
            if not h.rule_handles():h.allow_shadow()
            h.route_to_shadow(lambda: wait_for_public_prefix(served_input(pin)))
        h.run('systemctl','restart',h.LIVE,timeout=660)
        verify_api(4039,served_input(last),680)
    if j['phase'] not in ('staging','private'):
        h.reload_nginx()
        verify_api('public',served_input(pin if committed else last),120)
    h.clear_rule()
    clean_shadow_unit(pin)
    if committed:
        wait_for_public_prefix(served_input(pin))
        h.record(stage/'post-cleanup.json',verify_api('public',served_input(pin),120))
    if not committed:
        h.record(stage/'last-failure.json',{'time':int(time.time()),'phase':j['phase'],'controller':h.sha((h.CODE/'ARTIFACTS.sha256').read_bytes())})
    JOURNAL.unlink();h.sync_directory(JOURNAL.parent)

def promote(proof,previous,prior_pin):
    pin=proof['sha256'];candidate=Path(proof['package']);stage=record_stage(proof,previous,prior_pin)
    h.require(not (stage/'accepted.json').exists(),'previously accepted campaign receipt must be retained')
    old_raw=active_drop()
    immutable(stage/'previous-override.json',(json.dumps({'present':old_raw is not None,'sha256':h.sha(old_raw) if old_raw else None},sort_keys=True)+'\n').encode())
    if old_raw is not None:immutable(stage/'previous.conf',old_raw)
    # A retry keeps the failed attempt's diagnostics and the initial private result.
    if (stage/'last-failure.json').is_file():
        stamp=int(h.load(stage/'last-failure.json')['time'])
        failed=stage/f'failed-at-{stamp}';failed.mkdir(mode=0o750,exist_ok=True)
        for n in ('clone.json','private.json','public-canary.json','permanent.json','public.json','last-failure.json'):
            if (stage/n).is_file() and not (failed/n).exists():
                immutable(failed/n,read_small(stage/n,2<<20))
    h.require(old_raw==(None if prior_pin==h.BASELINE_SHA else override(prior_pin)),'previous selection changed')
    h.require(not h.rule_handles(),'preexisting private routing rule')
    original,_=h.routing_files();h.require(h.ORIGIN.read_bytes()==original,'expected permanent routing')
    h.checked_host();h.worker_identity(h.LIVE,h.DB);header_now(previous);header_now(candidate)
    h.run('runuser','-u','pi-indexer','--','test','-r',str(stage/'served-prefix.json'))
    # Re-admit only against the currently served predecessor.
    verify_api('public',served_input(prior_pin),120)
    journal(pin,'staging')
    try:
        start_canary(pin)
        shadow=verify_api(4040,served_input(pin),600);h.worker_identity(h.CANARY,stage/'canary/live')
        h.record(stage/'private.json',shadow);journal(pin,'private')
        # Re-run preconditions after cloning to prevent promotion over another release.
        h.checked_host();h.worker_identity(h.LIVE,h.DB);h.require(selected()==(previous,prior_pin),'active prefix changed')
        journal(pin,'routed');h.allow_shadow()
        def verify_shadow_route():
            wait_for_public_prefix(served_input(pin))
            return verify_api('public',served_input(pin),120)
        h.record(stage/'public-canary.json',h.route_to_shadow(verify_shadow_route))
        journal(pin,'permanent');set_drop(old_raw,override(pin));h.run('systemctl','daemon-reload')
        h.run('systemctl','restart',h.LIVE,timeout=660)
        permanent=verify_api(4039,served_input(pin),680);pid=h.worker_identity(h.LIVE,h.DB);h.checked_host()
        h.record(stage/'permanent.json',permanent)
        h.reload_nginx()
        public=verify_api('public',served_input(pin),150);h.record(stage/'public.json',public)
        h.require(selected()==(candidate,pin),'permanent configuration changed')
        accepted_runtime=h.verified_runtime()
        h.record(stage/'accepted.json',{'time':int(time.time()),'pin':pin,'priorPin':prior_pin,
                 'runtimeSha256':accepted_runtime.runtime_sha,**selection_receipt(accepted_runtime),'dropinSha256':h.sha(override(pin)),'pid':pid,
                 'scope':public['historicalCampaign'],'sourceSha256':proof['source_sha256']})
        journal(pin,'verified');h.clear_rule();clean_shadow_unit(pin)
        wait_for_public_prefix(served_input(pin))
        h.record(stage/'post-cleanup.json',verify_api('public',served_input(pin),120))
        JOURNAL.unlink();h.sync_directory(JOURNAL.parent)
    except BaseException:
        recover()
        raise

def has_external_approval(candidate):
    """An unfinished private freeze can have a source or cold result before the trusted independent approval exists."""
    if not (candidate/'offline-reconstruction.json').is_file():
        return False
    path=candidate/'campaign-prefix.json'
    if not path.exists():return False
    h.trusted(path)
    fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
    try:
        info=os.fstat(fd)
        h.require(stat.S_ISREG(info.st_mode) and 0<info.st_size<=8192,'invalid campaign manifest file')
        data=os.read(fd,8193)
        h.require(len(data)==info.st_size,'campaign manifest changed')
    finally:os.close(fd)
    return (h.BASE/'campaign-proof-verified'/(h.sha(data)+'.json')).is_file()

def next_package(dry=False):
    h.checked_host();previous,prior_pin=selected()
    h.trusted(previous/'campaign-prefix.json')
    h.require(h.sha((previous/'campaign-prefix.json').read_bytes())==prior_pin,'previous public pin differs')
    end=h.load(previous/'campaign-prefix.json')['throughBlock'];errors=[]
    for candidate in candidate_list(previous,end):
        # Completeness is independently recorded after cold replay, and partial packages are never served.
        try:
            if not has_external_approval(candidate):continue
            proof=verify(candidate,previous,end=end)
        except (ValueError,OSError,KeyError,TypeError) as exc:
            errors.append({'package':candidate.name,'reason':str(exc)[:400]});continue
        stage=pinpath(proof['sha256'])
        last=stage/'last-failure.json'
        if last.exists():
            failure=h.load(last)
            if failure.get('controller')==h.sha((h.CODE/'ARTIFACTS.sha256').read_bytes()) and time.time()-failure['time']<1800:continue
        if errors and not dry:h.record(FAILURES,errors)
        if not dry:promote(proof,previous,prior_pin)
        return {'selected':candidate.name,'through':proof['manifest']['throughBlock'],'dry':dry}
    if errors:
        if not dry:h.record(FAILURES,errors)
        raise ValueError('no admissible larger package: '+str(errors))
    return {'selected':previous.name,'through':end,'dry':dry,'unchanged':True}

def main():
    cmd=sys.argv[1]
    if cmd=='incoming-private':
        verify_incoming_clone(h.verified_runtime(),*sys.argv[2:]);return
    if cmd=='preflight':
        preflight(*sys.argv[2:]);return
    h.require(os.geteuid()==0,'root operation required')
    h.require(cmd in ('run','plan','recover','boot'),'unknown mode')
    # An outstanding run owns the lock through verification and rollback. Cleanup follows only after it exits.
    with (h.STATE/'controller.lock').open('rb' if cmd=='plan' else 'a') as lock:
        fcntl.flock(lock.fileno(),fcntl.LOCK_SH if cmd=='plan' else fcntl.LOCK_EX)
        if cmd=='plan':
            h.require(not JOURNAL.exists(),'unfinished promotion');print(json.dumps(next_package(True)));return
        recover(cmd=='boot')
        if cmd=='run':print(json.dumps(next_package()),flush=True)
if __name__=='__main__':
    main()
