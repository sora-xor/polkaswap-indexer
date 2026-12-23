"""Build the disposable-VM inputs that bring the replica to the state Pi is in on 28 November (runs on the workstation).

usage: prep_pi_state.py <out> <controller checkout> <read-only addon build>

Prerequisites, all checked before anything is written: the checkout's two compiled overlay modules
(ops/stats-backlog/stage/overlay/dist/src/config.js and worker/chain.js, Git-ignored, built as report §7 step 1 says)
with their staged pins; the addon with the tool's committed pin; the fixtures with their recorded digests. The guest
must hold the replica the 26 November run laid (vm_pi_state.py lay re-verifies it before changing anything).

Pi is after report §7 steps 1–3 (stage created, controller 6effeb2f installed and 865c612b retained, zz-115 selected).
The 28 November read-only diagnostic (diag3.out) recorded what the replica held only as stand-ins: the nine 9 November
drop-ins (96-public-burn … zz-104-historical-tonswap), byte for byte, with their production preflights, and the nine
programs those preflights run, byte for byte. This writes everything vm_pi_state.py lays into the VM, each file with
its digest and its kind in pi-state/manifest.json:

  exact       the nine drop-ins and the nine programs (tests/fixtures/stats-backlog-production-20261128, each equal to its
              recorded production sha256), and the two wire witnesses the repository holds byte for byte;
  generated   environment files whose text the programs fix exactly (paths and production pins) but whose Pi bytes
              were not recorded;
  stand-in    every other input those programs read: each layer's runtime manifest and release, the Burn prefix and
              history, the account coverage, the closed-vault archive, the baseline campaign and its source receipt,
              and the environment files the drop-ins name (computed exactly as the programs require them);
  substituted the stand-ins whose production digest a program pins: the VM shim's recorded pin-substitution rule
              (programSubstitutions) reports that production digest for exactly those bytes, in those nine programs
              only, each program for its own recorded inputs.

It also writes the dependency layout Pi reports (the bridge release's node_modules resolving to
release-v3-calendar/node_modules), the directory modes recon.out lists, the two controller releases and this
checkout's bundle for rehearse.py, and the offline-rehearsal bundle as prep_offline.py does, with the real read-only
addon (its committed pin) and stand-in comparator files.
"""
import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

OUT, CTRL, ADDON = (Path(arg).resolve() for arg in sys.argv[1:4])
HERE = Path(__file__).resolve().parent
sha = lambda data: hashlib.sha256(data).hexdigest()
BASE = '/srv/services/pi-stats-recovery-20261107'
DROPS = '/etc/systemd/system/pi-canonical-stats-live.service.d'
FIXTURES = CTRL / 'tests/fixtures/stats-backlog-production-20261128'
RECORD = json.loads((FIXTURES / 'private-safe-production-20261128.json').read_text())
DEPENDENCIES = f'{BASE}/release-v3-calendar/node_modules'
# Every input, before anything is written.
if OUT.exists():
    raise SystemExit(f'the output {OUT} already exists; give a fresh directory')
for entry in RECORD['entries']:
    if sha((FIXTURES / 'dropins' / entry['source']).read_bytes()) != entry['sourceSha256'] or \
            sha((FIXTURES / 'programs' / (Path(entry['program']).parts[-3] + '.py')).read_bytes()) != entry['programSha256']:
        raise SystemExit('a production fixture differs from its record: ' + entry['source'])
_runtime = json.loads((CTRL / 'ops/stats-backlog/stage/ops/runtime.json').read_text())
for _name, _pin in _runtime['overlay'].items():
    _module = CTRL / 'ops/stats-backlog/stage/overlay' / _name
    if not _module.is_file() or sha(_module.read_bytes()) != _pin:
        raise SystemExit(f'the compiled overlay module {_module} is missing or differs from its staged pin (report §7 step 1)')
_tool = (CTRL / 'ops/stats-backlog/private-rehearsal.py').read_text()
_addon_pin = next(line.split("'")[1] for line in _tool.splitlines() if line.startswith('    ADDON: '))
if sha(ADDON.read_bytes()) != _addon_pin:
    raise SystemExit(f'the addon {ADDON} is not the committed pin {_addon_pin}')
for _witness in ('docs/reports/history-wire-aliases-20261109.json', 'docs/reports/history-wire-post-recovery-20261109.json'):
    if not (CTRL / _witness).is_file():
        raise SystemExit('missing input ' + _witness)
if subprocess.run(['git', '-C', str(CTRL), 'cat-file', '-e', '7721d38^{commit}'], capture_output=True).returncode:
    raise SystemExit('the checkout lacks the installed controller commit 7721d38 (a shallow clone?)')
_dirty = subprocess.run(['git', '-C', str(CTRL), 'status', '--porcelain', '--', 'ops', 'tests/fixtures'], capture_output=True, text=True,
                        check=True).stdout.strip()
if _dirty:
    raise SystemExit('the checkout has uncommitted changes under ops/ or tests/fixtures/; the VM runs committed sources only:\n' + _dirty)
# Built in an exclusive staging directory beside OUT and renamed into place only when complete.
import tempfile
FINAL, OUT = OUT, Path(tempfile.mkdtemp(prefix=f'.{OUT.name}.partial-', dir=OUT.parent))
files, links, substitutions = {}, {}, {}
# Which recorded stand-ins each program reads (from its text; the review's 'checks'): its own runtime manifest, and
# the account coverage (99 and later), the closed-vault archive (zz-101 and later) and the baseline campaign (zz-104).
LATER = ('activity-coverage-20261109', 'wire-suffix-20261109', 'closed-vaults-r2-20261109', 'current-quotes-20261109',
         'backed-books-20261109', 'historical-tonswap-20261109')
VAULTS_LATER = LATER[2:]


def put(path, data, kind, reason, production=None):
    target = OUT / 'pi-state/files' / path.lstrip('/')
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(data)
    files[path] = {'sha256': sha(data), 'kind': kind, 'reason': reason}
    if production is not None:
        files[path]['productionSha256'] = production
        substitutions[sha(data)] = {'production': production, 'path': path}
    return path


def js(value):
    return (json.dumps(value, indent=1, sort_keys=True) + '\n').encode()


# The nine drop-ins and programs, exact.
programs = {}
for entry in RECORD['entries']:
    drop = (FIXTURES / 'dropins' / entry['source']).read_bytes()
    program = (FIXTURES / 'programs' / (Path(entry['program']).parts[-3] + '.py')).read_bytes()
    assert sha(drop) == entry['sourceSha256'] and sha(program) == entry['programSha256'], entry['source']
    put(f'{DROPS}/{entry["source"]}', drop, 'exact', 'production drop-in recorded by diag3.out')
    put(entry['program'], program, 'exact', 'production preflight program recorded by diag3.out')
    layer = str(Path(entry['program']).parents[1])
    # Each layer's release and runtime manifest, stand-ins with the structure the program checks; the manifest stands
    # for the production manifest whose sha256 is the directive's argument.
    release = {'package.json': js({'name': f'stand-in {Path(layer).name}', 'private': True}),
               'yarn.lock': f'# stand-in lockfile of {Path(layer).name}\n'.encode(),
               'dist/src/combined.js': f'// stand-in release of {Path(layer).name}: never executed\n'.encode()}
    for name, data in release.items():
        put(f'{layer}/release/{name}', data, 'stand-in', 'host-only layer release (the program checks its file set and checksums)')
    links[f'{layer}/release/node_modules'] = DEPENDENCIES
    manifest = js({'files': {name: sha(data) for name, data in sorted(release.items())}, 'overlay': [], 'standIn': True})
    put(f'{layer}/ops/runtime.json', manifest, 'substituted', 'host-only runtime manifest', entry['command'].split(' ')[3])
    programs[entry['program']] = {'sha256': entry['programSha256'], 'argv': entry['command'].split(' ')[3:], 'inputs': [f'{layer}/ops/runtime.json'],
                                  'reads': {}}

# What the programs read besides their own release, exactly as they require it.
prefix = put(f'{BASE}/burn-activity-20261109/ops/prefix.json', js({'schema': 'stand-in Burn prefix', 'standIn': True}),
             'stand-in', 'host-only Burn prefix (its digest is computed by the program)')
put(f'{BASE}/burn-activity-20261109/ops/prefix.env',
    f'PUBLIC_BURN_PREFIX_PATH={prefix}\nPUBLIC_BURN_PREFIX_SHA256={files[prefix]["sha256"]}\n'.encode(), 'stand-in',
    'the prefix pin the programs require for the stand-in prefix')
history = put(f'{BASE}/burn-history-20261109/ops/history.json', js({'schema': 'stand-in Burn history', 'standIn': True}),
              'stand-in', 'host-only Burn history (its digest is computed by the program)')
put(f'{BASE}/burn-history-20261109/ops/history.env',
    f'PUBLIC_BURN_HISTORY_PATH={history}\nPUBLIC_BURN_HISTORY_SHA256={files[history]["sha256"]}\n'.encode(), 'stand-in',
    'the history pin the programs require for the stand-in history')
put(f'{BASE}/history-staking-20261109/ops/history-wire.json', (CTRL / 'docs/reports/history-wire-aliases-20261109.json').read_bytes(),
    'exact', 'docs/reports/history-wire-aliases-20261109.json (3b303eba…, the pin of 98)')
put(f'{BASE}/wire-suffix-20261109/ops/history-wire.json', (CTRL / 'docs/reports/history-wire-post-recovery-20261109.json').read_bytes(),
    'exact', 'docs/reports/history-wire-post-recovery-20261109.json (141dc50c…, the pin of zz-100)')
ACCOUNT = '304edcc98a192bd2bf671723da0cc10c070d1a7617ba99a7673e0a4350a049ce'
coverage = put(f'{BASE}/activity-coverage-20261109/ops/account-coverage.json', js({'schema': 'stand-in account coverage', 'standIn': True}),
               'substituted', 'host-only retained account witness', ACCOUNT)
put(f'{BASE}/activity-coverage-20261109/ops/activity.env',
    f'STATS_ACTIVITY_COVERAGE_FILE={coverage}\nSTATS_ACTIVITY_COVERAGE_SHA256={ACCOUNT}\n'.encode(), 'generated',
    'the text the programs require (paths and the production pin)')
VAULTS = '16160efb470abe65637be13ac17e7a9c3fcea48a6d0f0204297fdb9ef5cc7c42'
vaults = put(f'{BASE}/closed-vaults-r2-20261109/ops/vaults.json', js({'schema': 'stand-in closed-vault archive', 'standIn': True}),
             'substituted', 'host-only closed-vault archive', VAULTS)
put(f'{BASE}/closed-vaults-r2-20261109/ops/vaults.env', f'CLOSED_VAULT_HISTORY_FILE={vaults}\nCLOSED_VAULT_HISTORY_SHA256={VAULTS}\n'.encode(),
    'generated', 'the text the programs require (paths and the production pin)')
CAMPAIGN, SOURCE = '1b5d65a120f725904c710976ee872cd7da13c08c862b4fe6d99caa99527c2732', 'd56698d90026912437caae9ec1f961279f64fbd7425f2d597e33ec05bff14bee'
fields = {'genesisHash': '0x' + '7' * 64, 'policyHash': '0x' + '1' * 64, 'admissionDigest': '2' * 64, 'startParentHash': '0x' + '3' * 64,
          'throughBlock': 27728669, 'throughTimestamp': 1762650000, 'throughHash': '0x' + '4' * 64, 'burnCount': 1, 'burnedXor': '1',
          'tonswapCount': 0, 'tonswapXor': '0'}
proof = f'{BASE}/campaign-proof-27720478-27728669-20261109'
put(f'{proof}/campaign-source-receipt.json', js({**fields, 'firstBlock': 27720478, 'native': {'verifiedPages': 512}, 'standIn': True}),
    'substituted', 'host-only baseline campaign source receipt', SOURCE)
campaign = put(f'{proof}/campaign-prefix.json', js({**fields, 'startBlock': 27720478, 'sourceSha256': SOURCE, 'standIn': True}),
               'substituted', 'host-only baseline campaign (its sourceSha256 is the production receipt digest)', CAMPAIGN)
put(f'{BASE}/historical-tonswap-20261109/ops/campaign.env',
    f'PUBLIC_TONSWAP_CAMPAIGN_PATH={campaign}\nPUBLIC_TONSWAP_CAMPAIGN_SHA256={CAMPAIGN}\n'.encode(), 'generated',
    'the text zz-104 requires (paths and the production pin)')

for program, entry in programs.items():
    layer = Path(program).parts[-3]
    entry['inputs'] += ([coverage] if layer in LATER else []) + ([vaults] if layer in VAULTS_LATER else []) + \
        ([f'{proof}/campaign-prefix.json', f'{proof}/campaign-source-receipt.json'] if layer == 'historical-tonswap-20261109' else [])
    # How many times each script hashes each substituted input (its text: zz-104 hashes the source receipt twice).
    entry['reads'] = {path: 2 if path.endswith('campaign-source-receipt.json') else 1 for path in entry['inputs']}
    entry['inputs'] = {files[path]['sha256']: substitutions[files[path]['sha256']] for path in entry['inputs']}

# Directory modes recon.out lists for Pi (root:pi-indexer), the dependency layout steps123.out reports, and the
# directories created here that recon.out does not list (assumed as their siblings).
recon = {BASE: '0750', **{f'{BASE}/{name}': '0750' for name in (
    'activity-coverage-20261109', 'archived-network-counter-days-20261110', 'backed-books-20261109', 'bridge-history-20261120',
    'burn-activity-20261109', 'burn-history-20261109', 'campaign-proof-27720478-27728669-20261109', 'closed-vaults-r2-20261109',
    'complete-evidence-scopes-20261110', 'current-quotes-20261109', 'current-signer-evidence-20261110', 'data-integrity-20261109',
    'earlier-account-participation-20261110')}, f'{BASE}/account-creations-20261111': '0755'}
assumed = {f'{BASE}/{name}': '0750' for name in ('historical-tonswap-20261109', 'history-staking-20261109', 'wire-suffix-20261109',
                                                 'release-v3-calendar')}
layout = {'dependencies': DEPENDENCIES, 'runtime141Link': f'{BASE}/runtime-141-20261115/release/node_modules',
          'reconModes': recon, 'assumedModes': assumed, 'group': 'pi-indexer'}

# rehearse.py's inputs: the installed and the previous controller release, this checkout's bundle with the pinned overlay.
sys.path.insert(0, str(CTRL / 'ops/campaign-prefix'))
import install  # noqa: E402
inventories = {}
for label, read in (('ops-old', lambda rel: subprocess.run(['git', '-C', str(CTRL), 'show', f'7721d38:{rel}'], capture_output=True, check=True).stdout),
                    ('ops-new', lambda rel: (CTRL / rel).read_bytes())):
    target = OUT / label / 'campaign-prefix'
    target.mkdir(parents=True)
    for name in (*install.NAMES, 'install.py'):
        (target / name).write_bytes(read('ops/campaign-prefix/' + name))
    inventory = ''.join(f'{sha((target / n).read_bytes())}  {n}\n' for n in sorted(install.NAMES)).encode()
    (target / 'ARTIFACTS.sha256').write_bytes(inventory)
    inventories[label] = sha(inventory)
assert inventories == {'ops-old': '865c612b5736b0a24bd96d3d6a9389dcfef468c2a8d4a8b6e8a699fbf4fae1b7',
                       'ops-new': '6effeb2f6324aa5bae6fdc095225190d20fea212609d6fa8eb767ad19642ad8f'}, inventories
shutil.copytree(CTRL / 'ops/stats-backlog', OUT / 'ops-new/stats-backlog', ignore=shutil.ignore_patterns('__pycache__', 'verification-*'))
runtime = json.loads((CTRL / 'ops/stats-backlog/stage/ops/runtime.json').read_text())
for name, pin in runtime['overlay'].items():
    assert sha((OUT / 'ops-new/stats-backlog/stage/overlay' / name).read_bytes()) == pin, name  # checked above as well
TESTS = ('chain-market-staking-boundaries', 'chain-projection-boundaries', 'chain-projection-refresh', 'config', 'deployment',
         'network-calendar-flow', 'stats-graphql-errors', 'stats-recovery')
(OUT / 'replica-manifest.json').write_text(json.dumps({
    'ops-oldInventory': inventories['ops-old'], 'ops-newInventory': inventories['ops-new'],
    'testStandIns': [f'dist/tests/{name}.spec.js' for name in TESTS],
    'exactDropIns': sorted(entry['source'] for entry in RECORD['entries']),
    'note': 'the keys rehearse.py reads; the replica itself was laid on 26 November (report §8.10.3) and is re-verified by its pins'},
    indent=1, sort_keys=True))
for name in ('rehearse.py',):
    shutil.copy2(CTRL / 'ops/stats-backlog/rehearsal' / name, OUT / name)

# The offline-rehearsal bundle, as prep_offline.py builds it, with the real read-only addon.
for sub in ('campaign-prefix', 'stats-backlog'):
    shutil.copytree(CTRL / 'ops' / sub, OUT / 'bundle-new/ops' / sub, ignore=shutil.ignore_patterns('__pycache__', 'verification-*', 'overlay'))
helpers = OUT / 'bundle-new/ops/stats-backlog/offline-compare'
names = ['compare.mjs', 'lib/allowlist.mjs', 'lib/canonical.mjs', 'lib/engine.mjs', 'lib/evidence.mjs', 'lib/kasumi.mjs', 'lib/release.mjs']
for name in names:
    (helpers / name).parent.mkdir(parents=True, exist_ok=True)
    (helpers / name).write_text(f'// VM stand-in for the comparator file {name}: never executed; standin_node.py interprets the call.\n')
shutil.copyfile(ADDON, helpers / 'kasumi-live-readonly.node')
(OUT / 'standins').mkdir()
for name in ('standin_node.py', 'vm_shim.py', 'standins.py'):
    shutil.copy2(HERE / name, OUT / 'standins' / name)
for name in ('vm_pi_state.py', 'vm_offline.py', 'run_pi_state.sh'):
    shutil.copy2(HERE / name, OUT / name)

shutil.copyfile(FIXTURES / 'private-safe-production-20261128.json', OUT / 'pi-state/record.json')
# The complete shim rules the guest must hold (the 26 November values, which vm_pi_state.py compares before it changes
# anything), with the nine drop-ins exact and the program substitutions.
sys.path.insert(0, str(HERE))
import standins as _standins  # noqa: E402
_pin, _ = _standins.campaign_stage(install.h)
TESTS_RELEASE = [f'{BASE}/{stage}/release/dist/tests/{name}.spec.js' for stage in ('bridge-history-20261120', 'stats-backlog-20261125') for name in TESTS]
rules = {'campaignPin': _pin, 'code': f'{BASE}/campaign-admission-v1/release',
         'exactDropIns': sorted({'zz-114-runtime-142.conf', 'zz-115-bridge-history.conf', 'zz-116-stats-backlog.conf',
                                 *(entry['source'] for entry in RECORD['entries'])}),
         'inheritedChecks': ['verify_account_launch', 'verify_witness_launch', 'verify_complete_evidence', 'verify_archived_inputs',
                             'verify_counter_extension', 'verify_creation_inputs', 'verify_upgrade_inputs', 'verify_appended_witness'],
         'providedRoots': [f'{BASE}/bridge-history-20261120', f'{BASE}/runtime-142-20261120', f'{BASE}/quote-plan-141-20261116',
                           f'{BASE}/stats-backlog-20261125', f'{BASE}/backed-books-20261109/ops/quote-oracle.json', f'{BASE}/runtime-141-20261115/inputs'],
         'testStandIns': TESTS_RELEASE, 'programSubstitutions': {'programs': programs}}
(OUT / 'pi-state/manifest.json').write_text(json.dumps({
    'files': files, 'links': links, 'layout': layout,
    'programSubstitutions': {'programs': programs}, 'rules': rules,
    'substitutedFiles': substitutions,
    'exactDropIns': sorted(entry['source'] for entry in RECORD['entries']),
    'source': {'diag3': '82b9cdc0e0eb339c0db956911767a59e28a266dec193805ed50b06718cc6897c', 'record': sha((FIXTURES / 'private-safe-production-20261128.json').read_bytes())}},
    indent=1, sort_keys=True))
listing = {str(path.relative_to(OUT)): sha(path.read_bytes()) for path in sorted(OUT.rglob('*')) if path.is_file()}
head = subprocess.run(['git', '-C', str(CTRL), 'rev-parse', 'HEAD'], capture_output=True, text=True, check=True).stdout.strip()
dirty = subprocess.run(['git', '-C', str(CTRL), 'status', '--porcelain'], capture_output=True, text=True, check=True).stdout.splitlines()
prep = {'checkoutHead': head, 'checkoutUncommitted': dirty, 'tool': listing['bundle-new/ops/stats-backlog/private-rehearsal.py'],
        'helperStandIns': {name: listing[f'bundle-new/ops/stats-backlog/offline-compare/{name}'] for name in names},
        'addon': listing['bundle-new/ops/stats-backlog/offline-compare/kasumi-live-readonly.node'], 'inventories': inventories,
        'piState': {'files': len(files), 'exact': sum(f['kind'] == 'exact' for f in files.values()),
                    'standIn': sum(f['kind'] == 'stand-in' for f in files.values()), 'generated': sum(f['kind'] == 'generated' for f in files.values()),
                    'substituted': len(substitutions), 'links': len(links)},
        'files': listing}
# The bundle's tool is the committed blob.
_blob = subprocess.run(['git', '-C', str(CTRL), 'show', 'HEAD:ops/stats-backlog/private-rehearsal.py'], capture_output=True, check=True).stdout
if sha(_blob) != prep['tool']:
    raise SystemExit('the bundle tool is not the committed one')
prep['toolIsTheCommittedBlob'] = True
(OUT / 'prep.json').write_text(json.dumps(prep, indent=1, sort_keys=True))
os.rename(OUT, FINAL)  # FINAL did not exist when this began; a rename never merges into another directory
print(json.dumps({k: v for k, v in prep.items() if k != 'files'}, indent=1))
