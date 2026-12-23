"""Disposable-VM driver for the private rehearsal. Runs as root inside the VM only, after rehearse.py's baseline,
stage and upgrade steps have put the replica into the state of §7 step 3 (staged layer, backlog controller installed,
bridge layer selected).

  setup  writes the stand-ins that need the VM (incoming fixtures bound to the live database inode, the controller's
         own production campaign override), installs the stand-in rule, then starts the hold and the live stand-in
         writer under systemd with all of its real preflights.
  run    runs private-rehearsal.py from a root-owned bundle copy, exactly as the operator would, and records the
         result of every command, the private unit systemd resolved, every preflight's exit status, the private mount,
         and the before/after state of everything the tool must not change.
"""
import sys
sys.exit(f'{__file__} is superseded (26 November flow; the shim now writes per-process records): use prep_pi_state.py, vm_pi_state.py and vm_offline.py')

import hashlib
import json
import os
import shutil
import site
import subprocess
import sys
import time
from pathlib import Path

SRC, STEP = Path(sys.argv[1]), sys.argv[2]
if os.uname().nodename != 'lima-pi-backlog-rehearsal' or not Path('/usr/local/bin/lima-guestagent').is_file():
    raise SystemExit('refusing: not the disposable lima VM')
MANIFEST = json.loads((SRC / 'replica-manifest.json').read_text())
PIN = MANIFEST['privateRehearsal']['campaignPin']
REPORT = SRC / 'private-report'
BUNDLE = Path('/root/private-rehearsal-bundle')
sys.path.insert(0, str(SRC / 'ops-new/campaign-prefix'))
import controller as c  # noqa: E402  (the checkout copy, never shimmed)
import host as h  # noqa: E402
sha = lambda data: hashlib.sha256(data).hexdigest()
UNIT = 'pi-stats-backlog-rehearsal.service'
SHIM_LOG = Path('/run/pi-rehearsal-standins/log.jsonl')
INHERITED = ['verify_account_launch', 'verify_witness_launch', 'verify_complete_evidence', 'verify_archived_inputs',
             'verify_counter_extension', 'verify_creation_inputs', 'verify_upgrade_inputs', 'verify_appended_witness']


def run(*args, check=True, timeout=120):
    return subprocess.run(args, capture_output=True, text=True, check=check, timeout=timeout)


def show(unit, *props):
    out = run('systemctl', 'show', unit, *[a for p in props for a in ('-p', p)]).stdout
    return {line.split('=', 1)[0]: line.split('=', 1)[1] for line in out.splitlines() if '=' in line}


def exec_entries(unit, key):
    """systemd's own record of each command: argv and, once run, its exit code and status."""
    rows = []
    for line in run('systemctl', 'show', unit, '-p', key).stdout.splitlines():
        if not line.startswith(key + '={'):
            continue
        fields = dict(part.strip().split('=', 1) for part in line[len(key) + 2:-1].split(' ; ') if '=' in part)
        rows.append({'argv': fields.get('argv[]'), 'code': fields.get('code'), 'status': fields.get('status')})
    return rows


def tree(root):
    rows = []
    for path in sorted(Path(root).rglob('*')):
        info = path.lstat()
        content = os.readlink(path) if path.is_symlink() else sha(path.read_bytes()) if path.is_file() else 'dir'
        rows.append(f'{path} {oct(info.st_mode)} {info.st_uid}:{info.st_gid} {content}')
    return sha('\n'.join(rows).encode())


def wait_for(predicate, seconds, label):
    deadline = time.monotonic() + seconds
    while not predicate():
        if time.monotonic() > deadline:
            raise SystemExit('timed out waiting for ' + label)
        time.sleep(1)


def shim_entries(since=0):
    if not SHIM_LOG.exists():
        return []
    return [json.loads(line) for line in SHIM_LOG.read_text().splitlines()[since:]]


if STEP == 'setup':
    REPORT.mkdir(exist_ok=True)
    spec = __import__('importlib.util').util.spec_from_file_location('standins', SRC / 'standins.py')
    standins = __import__('importlib.util').util.module_from_spec(spec)
    spec.loader.exec_module(standins)
    inode = h.DB.stat().st_ino
    for path, data in standins.incoming_fixtures(h, inode).items():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        os.chmod(path, 0o644)
    (h.LIVE_DIR / h.DATA_OVERRIDE).write_bytes(c.override(PIN))
    os.chmod(h.LIVE_DIR / h.DATA_OVERRIDE, 0o644)
    packages = next(p for p in site.getsitepackages() if p.startswith('/usr/local/'))
    Path(packages).mkdir(parents=True, exist_ok=True)
    shutil.copy2(SRC / 'vm_shim.py', Path(packages) / 'pi_rehearsal_standins.py')
    (Path(packages) / 'pi-rehearsal-standins.pth').write_text('import pi_rehearsal_standins\n')
    rules = Path('/usr/local/lib/pi-rehearsal-standins')
    rules.mkdir(parents=True, exist_ok=True)
    provided = [h.BASE / name for name in ('bridge-history-20261120', 'runtime-142-20261120', 'quote-plan-141-20261116',
                'stats-backlog-20261125', 'backed-books-20261109/ops/quote-oracle.json', 'runtime-141-20261115/inputs')]
    tests = [str(h.BASE / stage / 'release' / name) for stage in ('bridge-history-20261120', 'stats-backlog-20261125')
             for name in MANIFEST['testStandIns']]
    (rules / 'rules.json').write_text(json.dumps({
        'code': str(h.CODE), 'providedRoots': [str(p) for p in provided], 'testStandIns': tests, 'inheritedChecks': INHERITED,
        'exactDropIns': ['zz-114-runtime-142.conf', 'zz-115-bridge-history.conf', 'zz-116-stats-backlog.conf'],
        'campaignPin': PIN}, indent=1, sort_keys=True))
    for path in (Path(packages) / 'pi_rehearsal_standins.py', Path(packages) / 'pi-rehearsal-standins.pth', rules / 'rules.json'):
        os.chmod(path, 0o644)
    SHIM_LOG.parent.mkdir(exist_ok=True)
    os.chmod(SHIM_LOG.parent, 0o1777)
    # One block every two seconds: three times Pi's pace, so the backlog builds in minutes and reads keep realistic slack.
    Path('/etc/pi-rehearsal-standin-chain.json').write_text(json.dumps({'t0': time.time(), 'h0': 28_600_000, 'rate': 0.5}))
    run('systemctl', 'daemon-reload')
    run('systemctl', 'start', h.HOLD)
    started = run('systemctl', 'start', h.LIVE, check=False, timeout=700)
    if started.returncode:
        print(run('journalctl', '-u', h.LIVE, '-n', '80', '--no-pager', check=False).stdout)
        raise SystemExit('live stand-in writer did not start: ' + started.stderr)
    wait_for(lambda: show(h.LIVE, 'ActiveState')['ActiveState'] == 'active', 60, 'live writer')
    result = {'liveExecStartPre': exec_entries(h.LIVE, 'ExecStartPre'), 'liveExecStart': exec_entries(h.LIVE, 'ExecStart'),
              'liveDropIns': show(h.LIVE, 'DropInPaths')['DropInPaths'].split(), 'shim': shim_entries(),
              'campaignOverrideSha256': sha((h.LIVE_DIR / h.DATA_OVERRIDE).read_bytes()), 'liveDatabaseInode': inode,
              'chain': json.loads(Path('/etc/pi-rehearsal-standin-chain.json').read_text())}
    (REPORT / 'setup.json').write_text(json.dumps(result, indent=1, sort_keys=True))
    print(json.dumps({'liveActive': True, 'livePreflights': [(e['argv'].split()[-1], e['status']) for e in result['liveExecStartPre']]}))

elif STEP == 'run':
    shutil.rmtree(BUNDLE, ignore_errors=True)
    shutil.copytree(SRC / 'ops-new', BUNDLE / 'ops')
    run('chown', '-R', 'root:root', str(BUNDLE))
    run('chmod', '-R', 'go-w', str(BUNDLE))
    tool_path = BUNDLE / 'ops/stats-backlog/private-rehearsal.py'
    evidence = {'steps': {}, 'campaignPin': PIN, 'unit': UNIT}

    assertions = {}

    def expect(label, condition):
        assertions[label] = bool(condition)
        if not condition:
            evidence['assertions'] = assertions
            (REPORT / 'run-partial.json').write_text(json.dumps(evidence, indent=1, sort_keys=True))
            raise SystemExit('assertion failed: ' + label)

    def tool(label, *args, expect_ok=True, timeout=900):
        done = subprocess.run(['/usr/bin/python3', '-B', '-I', str(tool_path), *args], capture_output=True, text=True, timeout=timeout)
        entry = {'command': ['private-rehearsal.py', *args], 'exit': done.returncode,
                 'result': json.loads(done.stdout) if done.returncode == 0 else None,
                 'error': done.stderr.strip().splitlines()[-1] if done.returncode else None}
        evidence['steps'][label] = entry
        if (done.returncode == 0) != expect_ok:
            (REPORT / 'run-partial.json').write_text(json.dumps(evidence, indent=1, sort_keys=True))
            raise SystemExit(f'{label}: unexpected exit {done.returncode}: {done.stderr[-2000:]}')
        print(f'== {label}: exit {done.returncode} {entry["error"] or ""}', flush=True)
        return entry

    def snapshot():
        return {'units': tree('/etc/systemd/system'), 'controller': tree(h.CODE), 'backlogStage': tree(h.BACKLOG_STAGE),
                'campaignStage': tree(h.STAGES / PIN), 'liveDropIns': sorted(p.name for p in h.LIVE_DIR.iterdir()),
                'livePid': show(h.LIVE, 'MainPID')['MainPID'], 'liveActive': show(h.LIVE, 'ActiveState')['ActiveState'],
                'liveDatabase': tree(h.DB)}

    before = snapshot()
    c.JOURNAL.write_text('{}')
    tool('refusedWhileAdmissionPending', 'check', expect_ok=False)
    c.JOURNAL.unlink()
    run('systemctl', 'start', 'pi-campaign-prefix-admission.timer')
    tool('refusedWhileAdmissionTimerActive', 'check', expect_ok=False)
    run('systemctl', 'stop', 'pi-campaign-prefix-admission.timer')
    wait_for(lambda: show('pi-campaign-prefix-admission.service', 'ActiveState')['ActiveState'] in ('inactive', 'failed'), 300, 'admission idle')
    evidence['admissionServiceAfterTimerProbe'] = {**show('pi-campaign-prefix-admission.service', 'ActiveState', 'Result'),
        'journalTail': run('journalctl', '-u', 'pi-campaign-prefix-admission.service', '-n', '6', '-o', 'cat', '--no-pager', check=False).stdout.splitlines()}
    tool('check', 'check')
    mark = len(shim_entries())
    tool('start', 'start')
    info = show(UNIT, 'MainPID', 'FragmentPath', 'DropInPaths', 'User', 'Restart', 'BindPaths', 'InvocationID', 'ActiveState')
    pid, clone = int(info['MainPID']), h.STAGES / PIN / 'canary/live'
    journal = run('journalctl', f'_SYSTEMD_INVOCATION_ID={info["InvocationID"]}', '-o', 'cat', '--no-pager').stdout.splitlines()
    evidence['privateUnit'] = {
        'show': info, 'files': {str(p): sha(p.read_bytes()) for p in sorted(Path('/run/systemd/system').glob(UNIT + '*')) if p.is_file()} |
        {str(p): sha(p.read_bytes()) for p in sorted(Path('/run/systemd/system', UNIT + '.d').iterdir())},
        'execStartPre': exec_entries(UNIT, 'ExecStartPre'), 'execStart': exec_entries(UNIT, 'ExecStart'),
        'analyzeVerify': run('systemd-analyze', 'verify', UNIT, check=False).returncode,
        'standInPreflightLines': [line for line in journal if line.startswith('stand-in preflight')],
        'controllerPreflightProcesses': [e for e in shim_entries(mark) if any('controller.py' in a for a in e['argv'])],
        'privateMount': {'pid': pid, 'databaseIsClone': os.path.samestat(os.stat(f'/proc/{pid}/root{h.DB}'), clone.stat()),
                         'dropInsSeenByUnit': sorted(os.listdir(f'/proc/{pid}/root{h.LIVE_DIR}')),
                         'databaseIsNotLive': not os.path.samestat(os.stat(f'/proc/{pid}/root{h.DB}'), h.DB.stat()),
                         'cloneDatabaseId': (clone / 'MANIFEST').read_bytes()[24:40].hex(),
                         'cwd': os.readlink(f'/proc/{pid}/cwd'),
                         'listening': run('ss', '-ltnH', '( sport = :4041 or sport = :9471 )').stdout.split('\n')}}
    evidence['allPrivatePreflightsExitedZero'] = all(e['code'] == 'exited' and e['status'] in ('0', '0/0')
                                                     for e in evidence['privateUnit']['execStartPre'])
    evidence['liveDuringRehearsal'] = {'pid': show(h.LIVE, 'MainPID')['MainPID'], 'cwd': os.readlink(f'/proc/{show(h.LIVE, "MainPID")["MainPID"]}/cwd')}
    mount = evidence['privateUnit']['privateMount']
    expect('allPrivatePreflightsExitedZero', evidence['allPrivatePreflightsExitedZero'] and len(evidence['privateUnit']['execStartPre']) == 14)
    expect('controllerPreflightsSelectedTheBacklogLayer',
           len(evidence['privateUnit']['controllerPreflightProcesses']) == 4 and
           all(p.get('selected') == 'zz-116-stats-backlog.conf' for p in evidence['privateUnit']['controllerPreflightProcesses']))
    expect('privateMountIsTheClone', mount['databaseIsClone'] and mount['databaseIsNotLive'] and mount['cloneDatabaseId'] == h.DB_ID)
    expect('unitSeesTheStagedLayer', 'zz-116-stats-backlog.conf' in mount['dropInsSeenByUnit'] and
           'zz-116-stats-backlog.conf' not in os.listdir(h.LIVE_DIR))
    expect('loopbackListeners', sorted(evidence['steps']['start']['result']['listeners']) == ['127.0.0.1:4041', '127.0.0.1:9471'])
    expect('liveWriterUntouched', evidence['liveDuringRehearsal']['pid'] == before['livePid'])
    tool('refusedSecondStart', 'start', expect_ok=False)
    expect('caughtUp', tool('statusCaughtUp', 'status', '--wait-caught-up', '180')['result']['caughtUp'])
    paused = tool('pause', 'pause')['result']
    expect('pauseBound', paused['bound'] >= paused['privateIndexed'])
    tool('refusedEarlyResume', 'resume', expect_ok=False)
    resumed = tool('resume', 'resume', '--wait', '300')['result']
    expect('resumedBeyondThreshold', resumed['gapByHeight'] > 72)
    session = tool('statusSession', 'status', '--wait-session', '300')['result']
    expect('oneCompleteSession', session['sessionComplete'] and len(session['sessions']) == 1 and session['sessions'][0]['backlog'] > 64)
    compared = tool('compare', 'compare', timeout=1800)['result']
    expect('requiredIdentical', compared['requiredIdentical'] and compared['required']['blockRows']['complete'])
    expect('currentIdentical', compared['currentIdentical'])
    samples = compared['chartSamples']['asset.DEFAULT']
    window = compared['sessionTimestamps']
    affected = lambda stamp: stamp is not None and stamp - stamp % 300 <= window['last'] and stamp - stamp % 300 + 300 > window['first']
    in_session = [row for result in (samples, samples['openAtCheckpoint']) if result.get('compared')
                  for row in result['differing'] if affected(row['timestamp'])]
    expect('sessionSamplesRecordedAsDifferences', samples.get('compared') and samples['openAtCheckpoint'].get('compared') and in_session)
    expect('swapAndBridgeHistoryCompared', compared['required']['swapHistory']['privateRows'] > 0 and
           compared['required']['incomingBridgeHistory']['compared'])
    receipts = h.BASE / 'stats-backlog-rehearsal'
    cleaned = tool('cleanup', 'cleanup')['result']
    expect('cleanupRemovedEverything', cleaned['removedClone'] and cleaned['removedView'] and len(cleaned['removedUnitFiles']) == 26)
    expect('cleanupIdempotent', tool('cleanupAgain', 'cleanup')['result']['removedUnitFiles'] == [])
    evidence['receipts'] = sorted(str(p.relative_to(receipts)) for p in receipts.rglob('*') if p.is_file())
    after = snapshot()
    evidence['unchanged'] = {key: before[key] == after[key] for key in before}
    expect('nothingElseChanged', all(evidence['unchanged'].values()))
    evidence['afterCleanup'] = {'unitLoadState': show(UNIT, 'LoadState')['LoadState'], 'cloneExists': clone.parent.exists(),
                                'unitFilesExist': any(Path('/run/systemd/system').glob(UNIT + '*')),
                                'viewExists': Path('/run/pi-stats-backlog-rehearsal/installed-view').exists()}
    expect('afterCleanupClean', evidence['afterCleanup'] == {'unitLoadState': 'not-found', 'cloneExists': False,
                                                             'unitFilesExist': False, 'viewExists': False})
    # After activation the controller canary is the right tool: this one refuses.
    drop = h.LIVE_DIR / 'zz-116-stats-backlog.conf'
    shutil.copy2(h.BACKLOG_STAGE / 'ops/zz-116-stats-backlog.conf', drop)
    os.chmod(drop, 0o644)
    run('systemctl', 'daemon-reload')
    tool('refusedAfterActivation', 'check', expect_ok=False)
    drop.unlink()
    run('systemctl', 'daemon-reload')
    expect('refusals', all(evidence['steps'][k]['exit'] != 0 for k in ('refusedWhileAdmissionPending', 'refusedWhileAdmissionTimerActive',
                                                                        'refusedSecondStart', 'refusedEarlyResume', 'refusedAfterActivation')))
    evidence['assertions'] = assertions
    evidence['source'] = {'tool': sha(tool_path.read_bytes()), 'driver': sha(Path(__file__).read_bytes()),
                          'shim': sha((SRC / 'vm_shim.py').read_bytes()), 'replicaManifest': sha((SRC / 'replica-manifest.json').read_bytes())}
    evidence['environment'] = {'os': run('lsb_release', '-ds', check=False).stdout.strip(), 'kernel': os.uname().release,
                               'systemd': run('systemctl', '--version').stdout.splitlines()[0], 'python': sys.version.split()[0],
                               'hostname': os.uname().nodename}
    (REPORT / 'run.json').write_text(json.dumps(evidence, indent=1, sort_keys=True))
    print(json.dumps({'assertions': assertions}, indent=1))
