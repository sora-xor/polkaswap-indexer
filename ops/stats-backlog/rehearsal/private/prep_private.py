"""Build the disposable-VM inputs for the private-rehearsal run (runs on the workstation).

usage: prep_private.py <out> <replica dir from prep_replica.py> <controller checkout> <overlay dir>

The replica dir is the output of ../prep_replica.py (replica/, replica-manifest.json, ops-old/). Every exact file is
re-verified against its manifest. The controller and stats-backlog sources are taken from the checkout, the two
compiled overlay modules from <overlay dir>/dist/src. The replica then gains the stand-ins the private rehearsal needs,
each recorded with its reason in replica-manifest.json under "privateRehearsal": structured stand-ins for the nine
host-only drop-ins whose production preflights private_drop() rewrites, a final campaign stage, a KSLIVE03 database
generation, the native module, the host-only preflight programs, the hold unit and the stand-in writer.
"""
import sys
sys.exit(f'{__file__} is superseded (26 November flow; the shim now writes per-process records): use prep_pi_state.py, vm_pi_state.py and vm_offline.py')

import hashlib
import importlib.util
import json
import shutil
import sys
from pathlib import Path

OUT, SOURCE, CTRL, OVERLAY = (Path(arg).resolve() for arg in sys.argv[1:5])
HERE = Path(__file__).resolve().parent
sha = lambda data: hashlib.sha256(data).hexdigest()
sys.path.insert(0, str(CTRL / 'ops/campaign-prefix'))
import host as h  # noqa: E402
import install  # noqa: E402

spec = importlib.util.spec_from_file_location('standins', HERE / 'standins.py')
standins = importlib.util.module_from_spec(spec)
spec.loader.exec_module(standins)

for given in (SOURCE, CTRL, OVERLAY, HERE):
    if OUT == given or OUT in given.parents or given in OUT.parents:
        raise SystemExit(f'the output {OUT} overlaps an input {given}')
if OUT.exists():
    raise SystemExit(f'the output {OUT} already exists; give a fresh directory')
OUT.mkdir(parents=True)
manifest = json.loads((SOURCE / 'replica-manifest.json').read_text())
shutil.copytree(SOURCE / 'replica', OUT / 'replica', symlinks=True)
REPLICA = OUT / 'replica'
for rel, pin in manifest['exactFiles'].items():
    if sha((REPLICA / rel.lstrip('/')).read_bytes()) != pin:
        raise SystemExit('replica file differs from its manifest: ' + rel)
for rel in manifest['standInFiles']:
    if not (REPLICA / rel.lstrip('/')).is_file():
        raise SystemExit('replica stand-in missing: ' + rel)

# Controller releases: the installed one (from the replica source) and this checkout's, each with its installer.
shutil.copytree(SOURCE / 'ops-old', OUT / 'ops-old')
new = OUT / 'ops-new/campaign-prefix'
new.mkdir(parents=True)
for name in (*install.NAMES, 'install.py'):
    (new / name).write_bytes((CTRL / 'ops/campaign-prefix' / name).read_bytes())
inventory = ''.join(f'{sha((new / n).read_bytes())}  {n}\n' for n in sorted(install.NAMES)).encode()
(new / 'ARTIFACTS.sha256').write_bytes(inventory)
old_inventory = sha((OUT / 'ops-old/campaign-prefix/ARTIFACTS.sha256').read_bytes())
if old_inventory != manifest['ops-oldInventory'] or sha(inventory) != manifest['ops-newInventory']:
    raise SystemExit('controller inventories differ from the replica manifest')
shutil.copytree(CTRL / 'ops/stats-backlog', OUT / 'ops-new/stats-backlog',
                ignore=shutil.ignore_patterns('__pycache__', 'verification-*'))
runtime = json.loads((CTRL / 'ops/stats-backlog/stage/ops/runtime.json').read_text())
for name, pin in runtime['overlay'].items():
    data = (OVERLAY / name).read_bytes()
    if sha(data) != pin:
        raise SystemExit('overlay module differs from the staged inventory: ' + name)
    target = OUT / 'ops-new/stats-backlog/stage/overlay' / name
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(data)
for name in ('rehearse.py', 'run_rehearsal.sh'):
    shutil.copy2(CTRL / 'ops/stats-backlog/rehearsal' / name, OUT / name)
for name in ('run_private.sh', 'vm_driver.py', 'standins.py', 'vm_shim.py'):
    shutil.copy2(HERE / name, OUT / name)

added = {}


def put(path, data, reason):
    target = REPLICA / str(path).lstrip('/')
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(data)
    added[str(path)] = reason
    manifest['standInFiles'][str(path)] = reason


live_dir = Path('/etc/systemd/system') / (h.LIVE + '.d')
for layer in standins.rewritten_layers(h):
    put(live_dir / layer.drop_name, standins.dropin(h, layer.drop_name),
        'structured stand-in for a host-only drop-in: its production preflight and unit environment')
    program, _ = standins.production_preflight(h, layer)
    put(program, (HERE / 'standin_preflight.py').read_bytes(), 'host-only layer preflight program (mount contract only)')
pin, stage = standins.campaign_stage(h)
for name, data in stage.items():
    put(h.STAGES / pin / name, data, 'stand-in final campaign stage (host-only served prefix and receipts)')
database, runs = standins.kasumi_generation(h.DB_ID)
put(h.DB / 'MANIFEST', database, 'KSLIVE03 generation with the admitted database id (host-only live database)')
for name, data in runs.items():
    put(h.DB / name, data, 'KSLIVE03 generation file')
put(h.BASE / 'kasumi-20261109/tools/kasumi-live.node', b'stand-in native module\n' * 512, 'host-only native Kasumi module')
put(Path('/etc/systemd/system') / h.HOLD, b'[Unit]\nDescription=Pi canonical hold (disposable rehearsal stand-in)\n\n'
    b'[Service]\nExecStart=/bin/sleep infinity\n', 'host-only read-only hold unit')
put(Path('/opt/node-v24.22.2-linux-x64/bin/node'), (HERE / 'standin_node.py').read_bytes(), 'stand-in writer process (not the indexer)')
manifest['privateRehearsal'] = {'campaignPin': pin, 'addedStandIns': added}
(OUT / 'replica-manifest.json').write_text(json.dumps(manifest, indent=1, sort_keys=True))
print(json.dumps({'exactFiles': len(manifest['exactFiles']), 'standInFiles': len(manifest['standInFiles']),
                  'privateStandIns': len(added), 'campaignPin': pin, 'oldInventory': old_inventory,
                  'newInventory': sha(inventory)}, indent=1))
