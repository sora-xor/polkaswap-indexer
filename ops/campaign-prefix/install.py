"""Install one immutable updater release and its local systemd units on the approved Pi host."""
import argparse
import ctypes
import hashlib
import json
import os
import pwd
import re
import subprocess
import sys
from pathlib import Path

sys.dont_write_bytecode=True
sys.path.insert(0,str(Path(__file__).resolve().parent))
import host as h

NAMES=('clone.py','host.py','controller.py','verify_package.py','pi-campaign-prefix-admission.service',
       'pi-campaign-prefix-admission.timer','pi-campaign-prefix-boot-recovery.service')
def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()

def install_once(dest, data, mode=0o644):
    """A retry may finish the same installation, but cannot replace another release's bytes."""
    if dest.exists():
        h.trusted(dest)
        h.require(dest.is_file() and dest.read_bytes()==data,'refusing to replace existing file: '+str(dest))
    else:h.atomic(dest,data,mode)

def validate_inventory(directory,pin):
    manifest=directory/'ARTIFACTS.sha256';h.trusted(manifest)
    h.require(digest(manifest)==pin,'installed controller inventory differs')
    for line in manifest.read_text().splitlines():
        expected,name=line.split('  ',1)
        h.require(name in NAMES,'unrecognized controller file')
        file=directory/name;h.trusted(file);h.require(digest(file)==expected,'installed file differs: '+name)

def exchange_directories(a,b):
    """Linux renameat2 exchanges two complete directories on the same filesystem in one transaction."""
    libc=ctypes.CDLL(None,use_errno=True);exchange=libc.renameat2
    exchange.argtypes=[ctypes.c_int,ctypes.c_char_p,ctypes.c_int,ctypes.c_char_p,ctypes.c_uint]
    exchange.restype=ctypes.c_int
    if exchange(-100,os.fsencode(a),-100,os.fsencode(b),2):
        raise OSError(ctypes.get_errno(),'cannot exchange controller release directories')
    h.sync_directory(a.parent)

def upgrade_idle(source,oldpin,newpin):
    """Repair only a stopped campaign controller. Do not restart the writer or touch any data override."""
    h.require(oldpin!=newpin and len(oldpin)==64,'unknown prior controller revision')
    h.require(not h.active('pi-campaign-prefix-admission.timer') and not h.active('pi-campaign-prefix-admission.service') and
              not h.active(h.CANARY) and not (h.STATE/'pending.json').exists(),'campaign controller must first settle')
    current=digest(h.CODE/'ARTIFACTS.sha256')
    h.require(current in (oldpin,newpin),'unexpected currently installed inventory')
    saved=h.STATE/('retained-controller-'+oldpin)
    prepared=h.STATE/('incoming-controller-'+newpin)
    if current==oldpin:
        validate_inventory(h.CODE,oldpin);h.require(not saved.exists(),'unexpected controller backup')
        prepared.mkdir(mode=0o750,exist_ok=True);h.trusted(prepared)
        os.chown(prepared,0,pwd.getpwnam('pi-indexer').pw_gid)
        for name in [*NAMES,'ARTIFACTS.sha256']:
            install_once(prepared/name,(source/name).read_bytes())
        validate_inventory(prepared,newpin)
        for name in (n for n in NAMES if n.endswith(('.timer','.service'))):
            h.require((h.UNITS/name).read_bytes()==(source/name).read_bytes(),'this code-only repair cannot alter systemd units')
        selected=h.LIVE_DIR/h.DATA_OVERRIDE
        if selected.exists():
            h.trusted(selected)
            match=re.fullmatch(r'# campaign-prefix ([a-f0-9]{64})',selected.read_text().splitlines()[0])
            h.require(match is not None,'unknown active data override at upgrade')
            pin=match.group(1);stage=h.STAGES/pin
            h.trusted(stage/'stage.json')
            env=os.environ.copy()
            env.update(PUBLIC_TONSWAP_CAMPAIGN_PATH=str(stage/'served-prefix.json'),PUBLIC_TONSWAP_CAMPAIGN_SHA256=pin)
            subprocess.run(['runuser','-u','pi-indexer','--','/usr/bin/python3','-B','-I',str(prepared/'controller.py'),
                            'preflight',pin,digest(stage/'stage.json'),'production'],check=True,env=env,timeout=90)
        exchange_directories(h.CODE,prepared)
    validate_inventory(h.CODE,newpin)
    if not saved.exists():
        validate_inventory(prepared,oldpin)
        prepared.rename(saved);h.sync_directory(h.STATE)
    validate_inventory(saved,oldpin)
    print(json.dumps({'newInventory':newpin,'oldInventory':oldpin,'retained':str(saved),'writerRestarted':False}))

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--bundle-sha',required=True,help='SHA-256 of the independently transferred code-inventory file')
    parser.add_argument('--upgrade-idle-from',help='Exact prior inventory for an idle, data-only tool repair')
    args=parser.parse_args();source=Path(__file__).resolve().parent
    inventory=source/'ARTIFACTS.sha256'
    h.require(os.geteuid()==0 and digest(inventory)==args.bundle_sha,'unexpected controller inventory')
    rows={n:pin for pin,n in (line.split('  ',1) for line in inventory.read_text().splitlines())}
    h.require(set(rows)==set(NAMES),'unknown release file set')
    for name,pin in rows.items():
        h.require((source/name).is_file() and not (source/name).is_symlink() and digest(source/name)==pin,'wrong file '+name)
    h.checked_host();h.worker_identity(h.LIVE,h.DB)
    h.require(h.ORIGIN.read_bytes() and hashlib.sha256(h.ORIGIN.read_bytes()).hexdigest()==h.ORIGIN_PIN and not h.rule_handles(),'unexpected routing at install')
    if args.upgrade_idle_from:
        with (h.STATE/'controller.lock').open('a') as lock:
            import fcntl
            fcntl.flock(lock.fileno(),fcntl.LOCK_EX|fcntl.LOCK_NB)
            upgrade_idle(source,args.upgrade_idle_from,args.bundle_sha)
        return
    # Installation can safely resume after an interruption. A different inventory needs a separate deployment.
    gid=pwd.getpwnam('pi-indexer').pw_gid
    for path in (h.STATE,h.CODE,h.STAGES):
        if path.exists():
            h.trusted(path)
            h.require(path.is_dir() and path.stat().st_gid==gid,'unexpected existing admission directory')
        else:
            path.mkdir(mode=0o750);os.chown(path,0,gid)
    allowed=set(NAMES)|{'ARTIFACTS.sha256'}
    h.require(set(f.name for f in h.CODE.iterdir())<=allowed,'unknown contents in admission code directory')
    install_once(h.STATE/'controller.lock',b'',0o600)
    for n in [*NAMES,'ARTIFACTS.sha256']:
        install_once(h.CODE/n,(source/n).read_bytes())
    for n in (x for x in NAMES if x.endswith(('.timer','.service'))):
        install_once(h.UNITS/n,(source/n).read_bytes())
    subprocess.run(['systemctl','daemon-reload'],check=True)
    subprocess.run(['systemd-analyze','verify',*[n for n in NAMES if n.endswith(('.service','.timer'))]],check=True)
    # The caller validates a read-only plan before enabling these units.
    print(json.dumps({'release':str(h.CODE),'inventory':args.bundle_sha,'timerStartedByInstaller':False}))

if __name__=='__main__':main()
