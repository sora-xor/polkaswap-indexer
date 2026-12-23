"""Disposable-VM rehearsal of the zz-116 controller pin, activation and rollback. Runs as root inside the VM only.

The real controller (host.py, install.py, stage-host.py) runs against a replica of the Pi paths. Pin checks of
host-only inherited files listed as stand-ins in replica-manifest.json are skipped and reported; every file the
new layer, the bridge layer and the spec-142 quote plan pin is verified byte for byte.
"""
import contextlib, fcntl, hashlib, json, os, re, stat, subprocess, sys, time
from pathlib import Path

SRC, STEP = Path(sys.argv[1]), sys.argv[2]
MANIFEST = json.loads((SRC / 'replica-manifest.json').read_text())
BASE = Path('/srv/services/pi-stats-recovery-20261107')
STATE, LIVE = BASE / 'campaign-admission-v1', 'pi-canonical-stats-live.service'
CODE, LIVE_DIR = STATE / 'release', Path('/etc/systemd/system') / (LIVE + '.d')
OLD_PIN, NEW_PIN = MANIFEST['ops-oldInventory'], MANIFEST['ops-newInventory']
PROVIDED = [BASE / name for name in ('bridge-history-20261120', 'runtime-142-20261120', 'quote-plan-141-20261116',
            'stats-backlog-20261125', 'backed-books-20261109/ops/quote-oracle.json', 'runtime-141-20261115/inputs')] + \
    [LIVE_DIR / name for name in ('zz-114-runtime-142.conf', 'zz-115-bridge-history.conf', 'zz-116-stats-backlog.conf',
                                  *MANIFEST.get('exactDropIns', ()))]  # 28 November: the nine 9 November drop-ins, byte for byte
TEST_STANDINS = {str(BASE / stage / 'release' / name) for stage in ('bridge-history-20261120', 'stats-backlog-20261125')
                 for name in MANIFEST['testStandIns']}
INHERITED_CHECKS = ('verify_account_launch', 'verify_witness_launch', 'verify_complete_evidence', 'verify_archived_inputs',
                    'verify_counter_extension', 'verify_creation_inputs', 'verify_upgrade_inputs', 'verify_appended_witness')
REPORT = SRC / 'rehearsal-report'
REPORT.mkdir(exist_ok=True)
sha = lambda data: hashlib.sha256(data).hexdigest()


def provided(path):
    return any(path == root or root in path.parents for root in PROVIDED)


def controller(code):
    sys.path.insert(0, str(code))
    import host
    return host


def verified(code):
    """The real verified_runtime() of the controller in `code`, skipping only stand-in pins and inherited checks."""
    h = controller(code)
    exact, standin, stubbed = set(), set(), []
    real = h.verify_pins
    def verify_pins(paths, limit=64 << 20):
        checked = []
        for path, pin in paths:
            (exact if provided(path) and str(path) not in TEST_STANDINS else standin).add(str(path))
            if provided(path) and str(path) not in TEST_STANDINS:
                checked.append((path, pin))
        real(checked, limit)
    h.verify_pins = verify_pins
    for name in INHERITED_CHECKS:
        setattr(h, name, (lambda label: lambda *args, **kwargs: stubbed.append(label))(name))
    # The host-only live recovery policy is read only as an argument of the stubbed inherited witness check.
    real_load = h.load
    h.load = lambda path: {'standIn': str(path)} if path == h.LIVE_POLICY else real_load(path)
    try:
        runtime = h.verified_runtime()
    except ValueError as error:
        return h, None, {'refused': str(error)}
    return h, runtime, {'selected': runtime.drop_name, 'app': str(runtime.app), 'exactPins': len(exact),
                        'standInPins': len(standin), 'stubbedInheritedChecks': sorted(set(stubbed))}


def effective():
    """The unit as systemd resolves it: drop-in order, start command and every pre-start command."""
    out = subprocess.check_output(['systemctl', 'show', LIVE, '-p', 'DropInPaths', '-p', 'ExecStart', '-p', 'ExecStartPre',
                                   '-p', 'FragmentPath'], text=True)
    argv = lambda key: [line for line in re.findall(r'argv\[\]=(.*?) ; ignore_errors', '\n'.join(
        l for l in out.splitlines() if l.startswith(key + '=')))]
    drops = next(l for l in out.splitlines() if l.startswith('DropInPaths=')).split('=', 1)[1].split()
    return {'dropIns': [Path(path).name for path in drops], 'execStart': argv('ExecStart'), 'execStartPre': argv('ExecStartPre')}


def process_environment(command):
    tokens = command.split(' ')
    assignments = []
    for token in tokens[1:]:
        if token.startswith('--'):
            continue
        if '=' not in token:
            break
        assignments.append(token)
    return '\0'.join(assignments).encode() + b'\0'


def run_as_indexer(command):
    return subprocess.run(['runuser', '-u', 'pi-indexer', '--', *command.split(' ')], capture_output=True, text=True).returncode


def inventory_digest(directory):
    return sha((directory / 'ARTIFACTS.sha256').read_bytes())


def tree_digest(root):
    rows = []
    for path in sorted(root.rglob('*')):
        info = path.lstat()
        rows.append(f'{path} {oct(info.st_mode)} {info.st_uid}:{info.st_gid} ' +
                    (os.readlink(path) if path.is_symlink() else sha(path.read_bytes()) if path.is_file() else 'dir'))
    return sha('\n'.join(rows).encode())


def installer(source, new):
    """The bundle's install.py, after main()'s own inventory checks. (The VM calls upgrade_idle directly, so the
    installer's host, live-writer and routing checks of main() are not part of this rehearsal.)"""
    sys.path.insert(0, str(source))
    import install
    h = install.h
    inventory = source / 'ARTIFACTS.sha256'
    h.require(install.digest(inventory) == new, 'unexpected controller inventory')
    rows = {name: pin for pin, name in (line.split('  ', 1) for line in inventory.read_text().splitlines())}
    h.require(set(rows) == set(install.NAMES) and all(install.digest(source / n) == p for n, p in rows.items()), 'wrong release file')
    return install


@contextlib.contextmanager
def controller_lock():
    with (STATE / 'controller.lock').open('a') as lock:
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def upgrade(source, old, new):
    """install.py's code-only repair under the controller lock."""
    install = installer(source, new)
    with controller_lock():
        install.upgrade_idle(source, old, new)
    return {'installed': inventory_digest(CODE), 'retained': sorted(p.name for p in STATE.glob('retained-controller-*'))}


def same_release(one, other, pin):
    """Two controller release directories, real directories of root's holding regular files of root's, with the same
    names and bytes, both with the inventory `pin`."""
    def files(folder):
        info = folder.lstat()
        assert stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022, folder
        found = {}
        for path in folder.iterdir():
            item = path.lstat()
            assert stat.S_ISREG(item.st_mode) and item.st_uid == 0 and not item.st_mode & 0o022, path
            found[path.name] = sha(path.read_bytes())
        return found
    return files(one) == files(other) and inventory_digest(one) == inventory_digest(other) == pin


def require_all(verdicts):
    """A step's required verdicts, recorded before this, each fatal."""
    failed = sorted(name for name, value in verdicts.items() if value is not True)
    if failed:
        raise SystemExit(f'{STEP}: required verdicts failed: ' + ', '.join(failed))


def record(result):
    result = {**result, 'binding': {'run': os.environ.get('PI_STATE_RUN'), 'prep': sha((SRC / 'prep.json').read_bytes())
                                    if (SRC / 'prep.json').exists() else None}}
    (REPORT / f'{STEP}.json').write_text(json.dumps(result, indent=1, sort_keys=True))
    print(json.dumps(result, sort_keys=True))


if STEP == 'baseline':
    _, runtime, report = verified(CODE)
    assert runtime is not None and runtime.drop_name == 'zz-115-bridge-history.conf', report
    record({**report, 'controller': inventory_digest(CODE), 'unit': effective(), 'units': tree_digest(Path('/etc/systemd/system'))})
elif STEP in ('stage', 'stage_rerun'):
    stage_host = SRC / 'ops-new/stats-backlog/stage-host.py'
    sys.path.insert(0, str(stage_host.parent))
    import importlib.util
    spec = importlib.util.spec_from_file_location('stage_host', stage_host)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    real_require, tolerated = module.h.require, []
    def require(condition, message):
        # Only the inherited test modules the replica cannot reproduce byte for byte are tolerated.
        if not condition and any(message == prefix + n for n in MANIFEST['testStandIns']
                                 for prefix in ('bridge release file differs: ', 'staged release file differs: ')):
            tolerated.append(message)
            return
        real_require(condition, message)
    module.h.require = require
    real_pins = module.h.verify_pins
    module.h.verify_pins = lambda paths, limit=64 << 20: real_pins(
        [(path, pin) for path, pin in paths if str(path) not in TEST_STANDINS], limit)
    import grp
    result = module.stage(Path('/'), module.HERE / 'stage', grp.getgrnam('pi-indexer').gr_gid)
    app = BASE / 'stats-backlog-20261125'
    modes = sorted({f'{oct(p.lstat().st_mode & 0o7777)} {p.lstat().st_uid}:{grp.getgrgid(p.lstat().st_gid).gr_name}'
                    for p in [app, *app.rglob('*')] if not p.is_symlink()})
    readable = run_as_indexer(f'/usr/bin/sha256sum --strict --status -c {app}/ops/backlog.sha256') == 0
    record({'stage': result, 'toleratedTestModules': tolerated, 'modesAndOwners': modes, 'readableByIndexer': readable})
    require_all({'created': result['created'] == (313 if STEP == 'stage' else 0), 'readableByIndexer': readable,
                 'onlyTheTestModulesTolerated': all(m.endswith(tuple(MANIFEST['testStandIns'])) for m in tolerated)})
elif STEP == 'upgrade':
    record(upgrade(SRC / 'ops-new/campaign-prefix', OLD_PIN, NEW_PIN))
elif STEP == 'reupgrade':
    # After a controller rollback both retained directories exist. install.py refuses an upgrade from 865c612b while
    # retained-controller-865c612b is present ('unexpected controller backup'). Only that refusal is handled: under the
    # same controller lock the stale backup is proven byte for byte the installed release, moved aside to a new name,
    # and the upgrade repeated; if the repeat fails, the backup is moved back.
    attempts, source = {}, SRC / 'ops-new/campaign-prefix'
    install = installer(source, NEW_PIN)
    with controller_lock():
        try:
            install.upgrade_idle(source, OLD_PIN, NEW_PIN)
            attempts['first'] = 'upgraded'
        except ValueError as error:
            if str(error) != 'unexpected controller backup':
                raise
            attempts['first'] = {'refused': str(error)}
            stale = STATE / f'retained-controller-{OLD_PIN}'
            attempts['staleBackupIsTheInstalledRelease'] = same_release(stale, CODE, OLD_PIN)
            if not attempts['staleBackupIsTheInstalledRelease']:
                raise SystemExit('the retained backup is not the installed release; review it by hand')
            aside = STATE / f'superseded-retained-controller-{OLD_PIN}-{time.time_ns()}'
            if aside.exists() or aside.is_symlink():
                raise SystemExit(f'{aside} exists')
            stale.rename(aside)
            attempts['movedAside'] = [str(stale), str(aside)]
            try:
                install.upgrade_idle(source, OLD_PIN, NEW_PIN)
            except BaseException:
                if not (stale.exists() or stale.is_symlink()):
                    aside.rename(stale)
                raise
            attempts['second'] = 'upgraded'
    attempts['retained'] = sorted(p.name for p in STATE.glob('retained-controller-*'))
    _, runtime, report = verified(CODE)
    baseline = json.loads((REPORT / 'baseline.json').read_text())
    record({**attempts, **report, 'controllerIsTheUpgrade': inventory_digest(CODE) == NEW_PIN,
            'unitEqualsBaseline': effective() == baseline['unit'],
            'unitFilesEqualBaseline': tree_digest(Path('/etc/systemd/system')) == baseline['units'],
            'retainedNow': sorted(p.name for p in STATE.iterdir() if 'controller-' in p.name)})
    require_all({'refusedThenRetried': attempts['first'] == {'refused': 'unexpected controller backup'} and attempts.get('second') == 'upgraded',
                 'controllerIsTheUpgrade': inventory_digest(CODE) == NEW_PIN, 'selected': runtime is not None and runtime.drop_name == 'zz-115-bridge-history.conf',
                 'unitEqualsBaseline': effective() == baseline['unit'], 'unitFilesEqualBaseline': tree_digest(Path('/etc/systemd/system')) == baseline['units'],
                 'previousRetained': (STATE / f'retained-controller-{OLD_PIN}').is_dir()})
elif STEP == 'activate':
    drop = (BASE / 'stats-backlog-20261125/ops/zz-116-stats-backlog.conf').read_bytes()
    (LIVE_DIR / 'zz-116-stats-backlog.conf').write_bytes(drop)
    os.chmod(LIVE_DIR / 'zz-116-stats-backlog.conf', 0o644)
    subprocess.run(['systemctl', 'daemon-reload'], check=True)
    h, runtime, report = verified(CODE)
    unit = effective()
    starts = unit['execStart']
    pre = {command: run_as_indexer(command) for command in unit['execStartPre'] if command.startswith('/usr/bin/sha256sum ')}
    # The campaign variables reach the process through the zz-105 data override, which the replica stands in for.
    campaign = {key: value for key, value in h.account_refresh_environment(h.BRIDGE_RUNTIME).items() if key.startswith('PUBLIC_TONSWAP_CAMPAIGN_')}
    env = process_environment(starts[-1]) + b''.join(f'{key}={value}'.encode() + b'\0' for key, value in campaign.items())
    checks = {}
    bridge_line = next(l for l in (LIVE_DIR / 'zz-115-bridge-history.conf').read_text().splitlines() if l.startswith('ExecStart=/usr/bin/env '))
    stale = process_environment(bridge_line.split('=', 1)[1]) + b''.join(f'{key}={value}'.encode() + b'\0' for key, value in campaign.items())
    for label, layer, raw in (('backlog', h.BACKLOG_RUNTIME, env), ('bridge', h.BRIDGE_RUNTIME, env),
                              ('backlogSelectionWithBridgeProcess', h.BACKLOG_RUNTIME, stale)):
        try:
            h.verify_account_process(layer, raw)
            checks[label] = 'accepted'
        except ValueError as error:
            checks[label] = 'refused: ' + str(error)
    old_controller = STATE / f'retained-controller-{OLD_PIN}'
    probe = subprocess.run([sys.executable, '-I', '-B', '-c', f'import sys; sys.path.insert(0, {str(SRC)!r}); sys.argv=["x", {str(SRC)!r}, "probe"];'
                            f'exec(open({str(SRC / "rehearse.py")!r}).read().split("if STEP ==")[0]); print(verified(Path({str(old_controller)!r}))[2])'],
                           capture_output=True, text=True)
    analyze = subprocess.run(['systemd-analyze', 'verify', LIVE], capture_output=True, text=True)
    record({**report, 'unit': unit, 'sha256sumPreStarts': pre, 'processEnvironment': checks,
            'oldControllerWithZz116': probe.stdout.strip() or probe.stderr.strip()[-400:],
            'systemdAnalyze': {'exit': analyze.returncode, 'output': analyze.stderr.strip()[-600:]}})
    require_all({'selected': runtime is not None and runtime.drop_name == 'zz-116-stats-backlog.conf',
                 'checksumsPass': len(pre) == 3 and all(code == 0 for code in pre.values()), 'analyzeClean': analyze.returncode == 0,
                 'backlogProcessAccepted': checks['backlog'] == 'accepted', 'bridgeProcessAccepted': checks['bridge'] == 'accepted',
                 'staleProcessRefused': checks['backlogSelectionWithBridgeProcess'].startswith('refused'),
                 'oldControllerRefusesZz116': 'refused' in (probe.stdout or '')})
elif STEP == 'rollback_layer':
    (LIVE_DIR / 'zz-116-stats-backlog.conf').unlink()
    subprocess.run(['systemctl', 'daemon-reload'], check=True)
    _, runtime, report = verified(CODE)
    baseline = json.loads((REPORT / 'baseline.json').read_text())
    record({**report, 'unit': effective(), 'unitEqualsBaseline': effective() == baseline['unit'],
            'unitFilesEqualBaseline': tree_digest(Path('/etc/systemd/system')) == baseline['units']})
    require_all({'selected': runtime is not None and runtime.drop_name == 'zz-115-bridge-history.conf', 'unitEqualsBaseline': effective() == baseline['unit'],
                 'unitFilesEqualBaseline': tree_digest(Path('/etc/systemd/system')) == baseline['units']})
elif STEP == 'rollback_controller':
    # The operator runs the previous bundle's own installer; the retained directory stays as the backup it was.
    result = upgrade(SRC / 'ops-old/campaign-prefix', NEW_PIN, OLD_PIN)
    _, runtime, report = verified(CODE)
    baseline = json.loads((REPORT / 'baseline.json').read_text())
    record({**result, **report, 'controllerEqualsBaseline': inventory_digest(CODE) == baseline['controller'],
            'controllerIsThePrevious': inventory_digest(CODE) == OLD_PIN,
            'unitEqualsBaseline': effective() == baseline['unit'],
            'unitFilesEqualBaseline': tree_digest(Path('/etc/systemd/system')) == baseline['units'],
            'stageRetained': (BASE / 'stats-backlog-20261125/ops/runtime.json').exists()})
    require_all({'controllerIsThePrevious': inventory_digest(CODE) == OLD_PIN, 'selected': runtime is not None and runtime.drop_name == 'zz-115-bridge-history.conf',
                 'unitEqualsBaseline': effective() == baseline['unit'], 'unitFilesEqualBaseline': tree_digest(Path('/etc/systemd/system')) == baseline['units'],
                 'rolledBackReleaseRetained': (STATE / f'retained-controller-{NEW_PIN}').is_dir(),
                 'stageRetained': (BASE / 'stats-backlog-20261125/ops/runtime.json').exists()})
