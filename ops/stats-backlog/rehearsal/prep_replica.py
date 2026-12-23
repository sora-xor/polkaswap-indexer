"""Build the disposable Pi replica inputs for the controller pin and rollback rehearsal (runs on the workstation).

usage: prep_replica.py <scratch> <controller checkout> <shipped bridge overlay dir> <runtime-141 f9aa069 build dir>

Everything the new layer pins is copied byte for byte. Inherited host-only files that are not in the repository
are recorded as stand-ins in replica-manifest.json, and only those may be skipped by the rehearsal.
"""
import hashlib, json, os, shutil, subprocess, sys
from pathlib import Path

SP, CTRL, OVERLAY, REL141 = (Path(arg).resolve() for arg in sys.argv[1:5])
OUT = SP / 'rehearsal'
REPLICA = OUT / 'replica'
shutil.rmtree(REPLICA, ignore_errors=True)
for name in ('ops-new', 'ops-old'):
    shutil.rmtree(OUT / name, ignore_errors=True)
BASE = REPLICA / 'srv/services/pi-stats-recovery-20261107'
UNITS = REPLICA / 'etc/systemd/system'
sha = lambda data: hashlib.sha256(data).hexdigest()
manifest = {'exactFiles': {}, 'standInFiles': {}, 'testStandIns': []}


def put(path, data, exact=True, reason=None):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    rel = '/' + str(path.relative_to(REPLICA))
    (manifest['exactFiles'] if exact else manifest['standInFiles'])[rel] = sha(data) if exact else reason


def copy_tree(src, dest):
    for path in sorted(src.rglob('*')):
        if path.is_file() and '__pycache__' not in path.parts:
            put(dest / path.relative_to(src), path.read_bytes())


def git_show(commit, path):
    return subprocess.run(['git', '-C', str(CTRL), 'show', f'{commit}:{path}'], capture_output=True, check=True).stdout


# Controller sources: the installed release (7721d38) and the candidate (this worktree), each with its installer.
sys.path.insert(0, str(CTRL / 'ops/campaign-prefix'))
import host as h  # noqa: E402
import install  # noqa: E402

for label, read in (('ops-old', lambda rel: git_show('7721d38', rel)), ('ops-new', lambda rel: (CTRL / rel).read_bytes())):
    target = OUT / label
    names = [*install.NAMES, 'install.py']
    for name in names:
        (target / 'campaign-prefix').mkdir(parents=True, exist_ok=True)
        (target / 'campaign-prefix' / name).write_bytes(read('ops/campaign-prefix/' + name))
    inventory = ''.join(f'{sha((target / "campaign-prefix" / n).read_bytes())}  {n}\n' for n in sorted(install.NAMES)).encode()
    (target / 'campaign-prefix/ARTIFACTS.sha256').write_bytes(inventory)
    manifest[label + 'Inventory'] = sha(inventory)
shutil.copytree(CTRL / 'ops/stats-backlog', OUT / 'ops-new/stats-backlog', ignore=shutil.ignore_patterns('__pycache__'))

# The installed controller release and its state directory.
release = BASE / 'campaign-admission-v1/release'
for name in (*install.NAMES, 'ARTIFACTS.sha256'):
    put(release / name, (OUT / 'ops-old/campaign-prefix' / name).read_bytes())
(BASE / 'campaign-admission-v1/stages').mkdir(parents=True)
put(BASE / 'campaign-admission-v1/controller.lock', b'')
for name in (n for n in install.NAMES if n.endswith(('.service', '.timer'))):
    put(UNITS / name, (OUT / 'ops-old/campaign-prefix' / name).read_bytes())

# Stages of the inherited layers that the repository holds byte for byte.
for stage, src in (('runtime-142-20261120', CTRL / 'ops/runtime-142/stage'), ('quote-plan-141-20261116', CTRL / 'ops/quote-plan-141/stage')):
    copy_tree(src, BASE / stage)
for sub in ('ops', 'inputs', 'evidence'):
    copy_tree(CTRL / 'ops/bridge-history/stage' / sub, BASE / 'bridge-history-20261120' / sub)
put(BASE / 'backed-books-20261109/ops/quote-oracle.json', (CTRL / 'tests/fixtures/quote-plan-141/quote-oracle-138.json').read_bytes())
put(BASE / 'runtime-141-20261115/inputs' / h.UPGRADE_PIN / 'runtime-upgrades.json', (CTRL / 'tests/fixtures/runtime-141/runtime-upgrades.json').read_bytes())

# The bridge release: the rebuilt runtime-141 base (f9aa069) plus the shipped bridge overlay.
inventory = json.loads((CTRL / 'ops/bridge-history/stage/ops/runtime.json').read_text())
rel141, overlay = REL141, OVERLAY
for name, pin in inventory['files'].items():
    data = (overlay / name if name in inventory['overlay'] else rel141 / name).read_bytes()
    put(BASE / 'bridge-history-20261120/release' / name, data)
    if sha(data) != pin:
        if not name.startswith('dist/tests/'):
            raise SystemExit(f'runtime module does not reproduce: {name}')
        manifest['testStandIns'].append(name)
# The runtime-141 inventory as verify_bridge_release reads it: every inherited pin, and the f9aa069 build of the
# modules the bridge overlay replaced. Its byte pin (0ac45b25…) is host-only, so it is a stand-in.
parent = {'databaseId': inventory['databaseId'], 'permanentInode': inventory['permanentInode'],
          'files': {name: pin for name, pin in inventory['files'].items() if name not in inventory['overlay']}}
for name in inventory['overlay']:
    if (rel141 / name).is_file():
        parent['files'][name] = sha((rel141 / name).read_bytes())
put(BASE / 'runtime-141-20261115/ops/runtime.json', json.dumps(parent, sort_keys=True).encode(), exact=False,
    reason='runtime-141 inventory reconstructed from the bridge inventory and the f9aa069 build')
(BASE / 'runtime-141-20261115/release/node_modules').mkdir(parents=True)
os.symlink('../../runtime-141-20261115/release/node_modules', BASE / 'bridge-history-20261120/release/node_modules')

# systemd: a stand-in base unit, stand-ins for the earlier host-only drop-ins, the exact 114 and 115 drop-ins.
put(UNITS / h.LIVE, b'[Unit]\nDescription=Pi canonical Stats writer (disposable rehearsal stand-in)\n\n[Service]\n'
    b'User=pi-indexer\nExecStart=/bin/false\n', exact=False, reason='host-only base unit (BASE_UNIT_PIN)')
for name in sorted(h.runtime_drop_pins(h.BRIDGE_RUNTIME)):
    if name in ('zz-114-runtime-142.conf', 'zz-115-bridge-history.conf'):
        stage = 'runtime-142-20261120' if name.startswith('zz-114') else 'bridge-history-20261120'
        put(UNITS / (h.LIVE + '.d') / name, (BASE / stage / 'ops' / name).read_bytes())
    else:
        put(UNITS / (h.LIVE + '.d') / name, f'[Service]\n# stand-in for {name}\n'.encode(),
            exact=False, reason='host-only earlier layer drop-in')
manifest['bridgeDropIns'] = sorted(h.runtime_drop_pins(h.BRIDGE_RUNTIME))
manifest['backlogDropIns'] = sorted(h.runtime_drop_pins(h.BACKLOG_RUNTIME))
(OUT / 'replica-manifest.json').write_text(json.dumps(manifest, indent=1, sort_keys=True))
print(json.dumps({'exactFiles': len(manifest['exactFiles']), 'standInFiles': len(manifest['standInFiles']),
                  'testStandIns': manifest['testStandIns'], 'oldInventory': manifest['ops-oldInventory'],
                  'newInventory': manifest['ops-newInventory']}, indent=1))
