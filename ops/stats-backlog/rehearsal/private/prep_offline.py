"""Build the disposable-VM inputs for the offline-comparison and rollback rehearsal (runs on the workstation).

usage: prep_offline.py <out> <controller checkout>

The VM keeps the replica laid on 26 November at the state of report §7 step 3 (see vm_offline.py, which re-verifies
it). This writes everything the run adds, each with its digest in prep.json:

  bundle-new/ops       this checkout's ops/campaign-prefix and ops/stats-backlog, with stand-in comparator files and a
                       stand-in addon under ops/stats-backlog/offline-compare (the layout the tool pins);
  standins/            the stand-in node (writer and comparator modes), the controller shim and the stand-in helpers;
  vm_offline.py        the driver.
"""
import hashlib
import json
import shutil
import subprocess
import sys
from pathlib import Path

# Superseded on 28 November by prep_pi_state.py: the addon now has its committed pin (a stand-in addon is refused),
# and vm_offline.py needs Pi's recorded state. Kept for the record of the 27 November runs.
raise SystemExit('prep_offline.py is superseded: use prep_pi_state.py <out> <controller checkout> <read-only addon build>')

OUT, CTRL = (Path(arg).resolve() for arg in sys.argv[1:3])
HERE = Path(__file__).resolve().parent
sha = lambda data: hashlib.sha256(data).hexdigest()
if OUT.exists():
    raise SystemExit(f'the output {OUT} already exists; give a fresh directory')
OUT.mkdir(parents=True)

# This checkout's bundle, with the stand-in helpers the tool pins.
for sub in ('campaign-prefix', 'stats-backlog'):
    shutil.copytree(CTRL / 'ops' / sub, OUT / 'bundle-new/ops' / sub,
                    ignore=shutil.ignore_patterns('__pycache__', 'verification-*', 'overlay'))
helpers = OUT / 'bundle-new/ops/stats-backlog/offline-compare'
names = ['compare.mjs', 'lib/allowlist.mjs', 'lib/canonical.mjs', 'lib/engine.mjs', 'lib/evidence.mjs', 'lib/kasumi.mjs', 'lib/release.mjs']
for name in names:
    (helpers / name).parent.mkdir(parents=True, exist_ok=True)
    (helpers / name).write_text(f'// VM stand-in for the comparator file {name}: never executed; standin_node.py interprets the call.\n')
(helpers / 'kasumi-live-readonly.node').write_bytes(b'VM stand-in for the read-only Kasumi addon: pinned and copied, never loaded.\n')

(OUT / 'standins').mkdir()
for name in ('standin_node.py', 'vm_shim.py', 'standins.py'):
    shutil.copy2(HERE / name, OUT / 'standins' / name)
shutil.copy2(HERE / 'vm_offline.py', OUT / 'vm_offline.py')
shutil.copy2(HERE / 'run_offline.sh', OUT / 'run_offline.sh')

files = {str(path.relative_to(OUT)): sha(path.read_bytes()) for path in sorted(OUT.rglob('*')) if path.is_file()}
head = subprocess.run(['git', '-C', str(CTRL), 'rev-parse', 'HEAD'], capture_output=True, text=True, check=True).stdout.strip()
dirty = subprocess.run(['git', '-C', str(CTRL), 'status', '--porcelain'], capture_output=True, text=True, check=True).stdout.splitlines()
prep = {'checkoutHead': head, 'checkoutUncommitted': dirty, 'tool': files['bundle-new/ops/stats-backlog/private-rehearsal.py'],
        'helperStandIns': {name: files[f'bundle-new/ops/stats-backlog/offline-compare/{name}'] for name in [*names, 'kasumi-live-readonly.node']},
        'files': files}
(OUT / 'prep.json').write_text(json.dumps(prep, indent=1, sort_keys=True))
print(json.dumps({k: v for k, v in prep.items() if k != 'files'}, indent=1))
