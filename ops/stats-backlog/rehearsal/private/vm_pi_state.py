"""Disposable-VM only: bring the replica to the state Pi is in on 28 November, and run the nine production preflights.
Runs as root inside the lima VM pi-backlog-rehearsal (report §8.11.3).

  lay    re-verifies the replica the 26 November run left at report §7 step 3 (controller 6effeb2f installed, 865c612b
         retained, zz-115 selected, no zz-116, no rehearsal), stops the writers and the admission timer, and removes the
         old stage (its tree digest recorded), so that rehearse.py stages afresh as Pi did. It then lays every file of
         pi-state/manifest.json (each checked against its digest; the exact ones are the production bytes), the
         dependency layout Pi reports (the bridge release's node_modules resolving to release-v3-calendar/node_modules),
         the directory modes recon.out lists, and the shim with its rules: the nine drop-ins now verified byte for byte,
         and the recorded program substitutions (vm_shim.py). It reloads systemd and records what it replaced.
  nine   runs the nine production preflights exactly as systemd resolved them for the live unit, as pi-indexer, and
         records each exit, its output and the substitutions the shim applied in its process.
"""
import grp
from collections import Counter
import hashlib
import json
import os
import pwd
import re
import shutil
import site
import stat
import subprocess
import sys
import time
from pathlib import Path

SRC, STEP = Path(sys.argv[1]), sys.argv[2]
if os.uname().nodename != 'lima-pi-backlog-rehearsal' or not Path('/usr/local/bin/lima-guestagent').is_file():
    raise SystemExit('refusing: not the disposable lima VM')
sha = lambda data: hashlib.sha256(data).hexdigest()
BASE = Path('/srv/services/pi-stats-recovery-20261107')
STATE, LIVE = BASE / 'campaign-admission-v1', 'pi-canonical-stats-live.service'
LIVE_DIR = Path('/etc/systemd/system') / (LIVE + '.d')
STAGE = BASE / 'stats-backlog-20261125'
RULES = Path('/usr/local/lib/pi-rehearsal-standins/rules.json')
RECORDS = Path('/run/pi-rehearsal-standins/records')
INSTALLED = '6effeb2f6324aa5bae6fdc095225190d20fea212609d6fa8eb767ad19642ad8f'
PREVIOUS = '865c612b5736b0a24bd96d3d6a9389dcfef468c2a8d4a8b6e8a699fbf4fae1b7'
MANIFEST = json.loads((SRC / 'pi-state/manifest.json').read_text())
REPORT = SRC / 'pi-state-report'
REPORT.mkdir(exist_ok=True)


def run(*args, check=True, timeout=300):
    return subprocess.run(args, capture_output=True, text=True, check=check, timeout=timeout)


def tree(root):
    rows = []
    for path in sorted(Path(root).rglob('*')):
        info = path.lstat()
        content = os.readlink(path) if path.is_symlink() else sha(path.read_bytes()) if path.is_file() else 'dir'
        rows.append(f'{path} {oct(info.st_mode)} {info.st_uid}:{info.st_gid} {content}')
    return sha('\n'.join(rows).encode())


def records(mark=()):
    """The shim's per-process records not in `mark` (the names seen before), oldest first."""
    names = sorted(name for name in os.listdir(RECORDS) if name not in mark) if RECORDS.is_dir() else []
    return [json.loads((RECORDS / name).read_text()) for name in names]


def expected_substitutions(program):
    """The recorded inputs the shim may substitute in one program's process, by path."""
    return sorted(value['path'] for value in MANIFEST['programSubstitutions']['programs'][program]['inputs'].values())


def write_plain(target, data, mode=0o644):
    """A file replaced atomically: written to a new file beside it and renamed over it (a hard-linked or open old file
    is never modified), every parent a real directory of root's without group or other write (sticky ones excepted),
    the target absent or a regular file, never a link."""
    for folder in reversed(list(target.parents)):
        if folder.is_symlink() or (folder.exists() and not folder.is_dir()):
            raise SystemExit(f'unexpected entry where a directory goes: {folder}')
        if not folder.exists():
            folder.mkdir(mode=0o755)
        info = folder.lstat()
        if info.st_uid != 0 or (info.st_mode & 0o022 and not info.st_mode & stat.S_ISVTX):
            raise SystemExit(f'an untrusted directory above {target}: {folder}')
    if target.is_symlink() or (target.exists() and not target.is_file()):
        raise SystemExit(f'unexpected entry where a file goes: {target}')
    temporary = target.with_name(f'.{target.name}.lay-{os.getpid()}')
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)
    with os.fdopen(fd, 'wb') as out:
        out.write(data)
        os.fchown(out.fileno(), 0, 0)
        os.fchmod(out.fileno(), mode)
    os.replace(temporary, target)


def run_binding():
    """The run this step belongs to (run_pi_state.sh) and the inputs it was prepared from."""
    return {'run': os.environ.get('PI_STATE_RUN'), 'prep': sha((SRC / 'prep.json').read_bytes())}


def check_destination(target):
    """write_plain's rules, checked without writing: so nothing is removed before every destination is known good."""
    for folder in reversed(list(target.parents)):
        if folder.is_symlink() or (folder.exists() and not folder.is_dir()):
            raise SystemExit(f'unexpected entry where a directory goes: {folder}')
        if folder.exists():
            info = folder.lstat()
            if info.st_uid != 0 or (info.st_mode & 0o022 and not info.st_mode & stat.S_ISVTX):
                raise SystemExit(f'an untrusted directory above {target}: {folder}')
    if target.is_symlink() or (target.exists() and not target.is_file()):
        raise SystemExit(f'unexpected entry where a file goes: {target}')


def record(name, value):
    value = {**value, 'binding': run_binding()}
    (REPORT / f'{name}.json').write_text(json.dumps(value, indent=1, sort_keys=True))
    print(json.dumps(value, sort_keys=True)[:4000])


if STEP == 'lay':
    retained = sorted(p.name for p in STATE.iterdir() if p.name.startswith('retained-controller-'))
    state = {'installedInventory': sha((STATE / 'release/ARTIFACTS.sha256').read_bytes()), 'retained': retained,
             'liveDropIns': sorted(p.name for p in LIVE_DIR.iterdir()), 'stage': STAGE.is_dir(),
             'journal': (BASE / 'stats-backlog-rehearsal/active.json').exists(),
             'rehearsalUnits': sorted(p.name for p in Path('/run/systemd/system').glob('pi-stats-backlog-rehearsal*')),
             'pending': (STATE / 'pending.json').exists()}
    if not (state['installedInventory'] == INSTALLED and f'retained-controller-{PREVIOUS}' in retained and state['stage'] and
            'zz-115-bridge-history.conf' in state['liveDropIns'] and 'zz-116-stats-backlog.conf' not in state['liveDropIns'] and
            not state['journal'] and not state['rehearsalUnits'] and not state['pending']):
        raise SystemExit('the replica is not at report section 7 step 3 as the 26 November run left it: ' + json.dumps(state))
    # Every input is checked before the guest changes: the files, their destinations, and the guest's shim rules, which
    # must be the reviewed preparation's (no wider exception may be carried over from an earlier run).
    for path, meta in MANIFEST['files'].items():
        if sha((SRC / 'pi-state/files' / path.lstrip('/')).read_bytes()) != meta['sha256']:
            raise SystemExit('pi-state file differs from its manifest: ' + path)
        check_destination(Path(path))
    for path in (RULES, Path(next(p for p in site.getsitepackages() if p.startswith('/usr/local/'))) / 'pi_rehearsal_standins.py'):
        check_destination(path)
    guest = json.loads(RULES.read_text())
    reviewed = MANIFEST['rules']
    differing = sorted(key for key in ('campaignPin', 'code', 'inheritedChecks', 'providedRoots', 'testStandIns') if guest.get(key) != reviewed[key])
    if differing:
        raise SystemExit('the guest shim rules differ from the reviewed preparation: ' + ', '.join(differing))
    if RECORDS.is_symlink() or RECORDS.parent.is_symlink():
        raise SystemExit(f'unexpected link at {RECORDS}')
    units = ('pi-campaign-prefix-admission.timer', 'pi-campaign-prefix-admission.service', LIVE, 'pi-canonical-hold.service')
    run('systemctl', 'stop', *units, check=False)
    still = {unit: run('systemctl', 'is-active', unit, check=False).stdout.strip() for unit in units}
    if any(value not in ('inactive', 'failed', 'unknown') for value in still.values()):
        raise SystemExit('a unit did not stop: ' + json.dumps(still))
    # A rerun after a controller rollback: the backup of the rolled-back release that rollback made is set aside (kept),
    # so that the next rollback starts from Pi's state (only the earlier releases retained).
    archived = []
    for stale in sorted(STATE.glob(f'retained-controller-{INSTALLED}')):
        aside = STATE / f'vm-archive-{time.time_ns()}-{stale.name}'
        if aside.exists() or stale.is_symlink() or not stale.is_dir() or sha((stale / 'ARTIFACTS.sha256').read_bytes()) != INSTALLED:
            raise SystemExit(f'unexpected entry: {stale} or {aside}')
        stale.rename(aside)
        archived.append([str(stale), str(aside)])
    run('systemctl', 'reset-failed', check=False)
    before = {'units': tree('/etc/systemd/system'), 'stage': tree(STAGE), 'stageDependencies': os.readlink(STAGE / 'release/node_modules'),
              'bridgeDependencies': os.readlink(BASE / 'bridge-history-20261120/release/node_modules'),
              'runtime141Dependencies': os.readlink(BASE / 'runtime-141-20261115/release/node_modules')
              if (BASE / 'runtime-141-20261115/release/node_modules').is_symlink() else 'directory'}
    group = grp.getgrnam('pi-indexer').gr_gid
    layout = MANIFEST['layout']
    dependencies = Path(layout['dependencies'])
    link = Path(layout['runtime141Link'])
    # The dependency layout is checked before anything is removed.
    if link.is_symlink():
        if os.readlink(link) != str(dependencies):
            raise SystemExit(f'{link} links elsewhere than {dependencies}')
    elif not (link.is_dir() and not any(link.iterdir())):
        raise SystemExit(f'{link} is not the empty stand-in directory the replica laid')
    # Stage afresh, as Pi did (stage-host.py links the stage to the dependency directory it resolves).
    shutil.rmtree(STAGE)
    dependencies.mkdir(parents=True, exist_ok=True)
    if not link.is_symlink():
        link.rmdir()
        os.symlink(dependencies, link)
    replaced = {}
    for path, meta in sorted(MANIFEST['files'].items()):
        target = Path(path)
        if target.is_file() and not target.is_symlink():
            replaced[path] = sha(target.read_bytes())
        write_plain(target, (SRC / 'pi-state/files' / path.lstrip('/')).read_bytes())
    for path, destination in sorted(MANIFEST['links'].items()):
        target = Path(path)
        if target.is_symlink() and os.readlink(target) == destination:
            continue  # laid by an earlier run of this step
        if target.is_symlink() or target.exists():
            raise SystemExit('unexpected entry where a dependency link goes: ' + path)
        os.symlink(destination, target)
    modes = {**layout['reconModes'], **layout['assumedModes']}
    for path, mode in sorted(modes.items()):
        if Path(path).is_dir() and not Path(path).is_symlink():
            os.chown(path, 0, group)
            os.chmod(path, int(mode, 8))
    rules = MANIFEST['rules']  # complete, from the reviewed preparation
    write_plain(RULES, json.dumps(rules, indent=1, sort_keys=True).encode())
    packages = next(p for p in site.getsitepackages() if p.startswith('/usr/local/'))
    write_plain(Path(packages) / 'pi_rehearsal_standins.py', (SRC / 'standins/vm_shim.py').read_bytes())
    shutil.rmtree(Path(packages) / '__pycache__', ignore_errors=True)
    for folder, mode in ((RECORDS.parent, 0o755), (RECORDS, 0o1777)):  # each process creates its own record; sticky
        folder.mkdir(exist_ok=True)
        fd = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fchown(fd, 0, 0)
            os.fchmod(fd, mode)
        finally:
            os.close(fd)
    run('systemctl', 'daemon-reload')
    laid = {path: {'sha256': sha(Path(path).read_bytes()), 'mode': oct(Path(path).lstat().st_mode & 0o7777),
                   'owner': [Path(path).lstat().st_uid, Path(path).lstat().st_gid]} for path in MANIFEST['files']}
    record('lay', {'before': state, 'archivedBackups': archived, 'beforeTrees': before, 'removedStage': str(STAGE), 'replacedFiles': replaced,
                   'laid': {kind: sorted(p for p, m in MANIFEST['files'].items() if m['kind'] == kind)
                            for kind in ('exact', 'generated', 'stand-in', 'substituted')},
                   'laidFiles': laid, 'allLaidAsRecorded': all(laid[p]['sha256'] == m['sha256'] for p, m in MANIFEST['files'].items()),
                   'links': MANIFEST['links'], 'runtime141Link': [str(link), os.readlink(link)], 'stopped': still,
                   'modes': {path: [oct(Path(path).stat().st_mode & 0o7777), Path(path).stat().st_gid] for path in modes if Path(path).is_dir()},
                   'shim': sha((SRC / 'standins/vm_shim.py').read_bytes()),
                   'rules': {'exactDropIns': rules['exactDropIns'], 'programs': sorted(rules['programSubstitutions']['programs'])},
                   'afterTrees': {'units': tree('/etc/systemd/system')}})
    if not all(laid[p]['sha256'] == m['sha256'] for p, m in MANIFEST['files'].items()):
        raise SystemExit('a laid file differs from its manifest')
elif STEP.startswith('nine'):
    # Direct execution as the service user, outside any unit (systemd's own runs are recorded by vm_offline.py).
    out = run('systemctl', 'show', LIVE, '-p', 'ExecStartPreEx').stdout
    resolved = re.findall(r'argv\[\]=(.*?) ; flags=(.*?) ; ', out)
    expected = [entry['command'] for entry in json.loads((SRC / 'pi-state/record.json').read_text())['entries']]
    programs = MANIFEST['programSubstitutions']['programs']
    nine = [(cmd, flags) for cmd, flags in resolved if cmd.endswith(' production') and cmd.split(' ')[2] in programs]
    if [cmd for cmd, _ in nine] != expected or any(flags for _, flags in nine):
        raise SystemExit('systemd does not resolve exactly the nine recorded preflights, without flags: ' + json.dumps(nine)[:2000])
    mark = set(os.listdir(RECORDS)) if RECORDS.is_dir() else set()
    rows = []
    for cmd, flags in nine:
        done = run('runuser', '-u', 'pi-indexer', '--', *cmd.split(' '), check=False)
        rows.append({'command': cmd, 'flags': flags, 'exit': done.returncode, 'stdout': done.stdout.strip()[-600:], 'stderr': done.stderr.strip()[-600:]})
    ran = [entry for entry in records(mark) if entry.get('kind') == 'program']
    service = pwd.getpwnam('pi-indexer').pw_uid
    verdicts = {
        'theNineInOrderWithoutFlags': [cmd for cmd, _ in nine] == expected and all(flags == '' for _, flags in nine),
        'allExitedZero': len(rows) == 9 and all(row['exit'] == 0 for row in rows),
        'oneRecordEach': sorted(entry['program'] for entry in ran) == sorted(programs),
        'asTheServiceUser': all(entry['uid'] == service for entry in ran),
        'exactlyTheRecordedSubstitutions': all(sorted({s['path'] for s in entry['substituted']}) == expected_substitutions(entry['program'])
                                               for entry in ran),
        'eachInputAsOftenAsTheScriptReadsIt': all(Counter(s['path'] for s in entry['substituted']) ==
                                                  Counter(programs[entry['program']]['reads']) for entry in ran),
    }
    record(STEP, {'resolvedProductionPreflights': [cmd for cmd, _ in resolved if cmd.endswith(' production')], 'nine': rows,
                  'records': ran, 'verdicts': verdicts})
    if not all(verdicts.values()):
        raise SystemExit('the nine production preflights did not run as recorded: ' + json.dumps(verdicts))
else:
    raise SystemExit('unknown step ' + STEP)
