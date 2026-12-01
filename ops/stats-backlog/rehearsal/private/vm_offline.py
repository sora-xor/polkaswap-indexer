"""Disposable-VM driver for the offline comparison and the layer rollback. Runs as root inside the VM only.

The VM keeps the replica the 26 November run laid and brought to report §7 step 3 (backlog controller installed,
staged layer, bridge layer selected); `setup` re-verifies that state instead of laying it again, because the
replica's build inputs no longer exist on the workstation. The installed controller re-verifies every exact pin it
holds whenever the tool runs it. Since 28 November vm_pi_state.py lays Pi's recorded state over it first (the nine
9 November drop-ins and programs byte for byte; pi-state/manifest.json), and this driver then also proves that check,
start and rollback admit exactly those nine production preflights and that systemd ran them in each private namespace.

  setup  stops the stand-in writers, gives the live database a fresh stand-in generation owned by the service user,
         installs the extended stand-in node and the controller shim, starts a new simulated chain, and starts the hold
         and the live stand-in writer under systemd with all of their real preflights.
  run    drives a whole run with this checkout's tool (pins filled with the stand-in helpers' digests), as on Pi: check,
         start, catch-up, pause, resume, the session, compare, halt with its sandbox probes and reference copy,
         offline-compare, rollback to the bridge layer, catch-up, halt, offline-compare and cleanup, recording every
         command, the units systemd resolved, the sandboxes' own probes, and everything the tool must not change.
"""
import difflib
import hashlib
import json
import os
import pwd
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
sys.path.insert(0, str(SRC / 'bundle-new/ops/campaign-prefix'))
import controller as c  # noqa: E402  (the checkout copy, never shimmed)
import host as h  # noqa: E402
sha = lambda data: hashlib.sha256(data).hexdigest()
REPORT = SRC / 'offline-report'
RULES = Path('/usr/local/lib/pi-rehearsal-standins/rules.json')
RECORDS = Path('/run/pi-rehearsal-standins/records')
RECEIPTS = h.BASE / 'stats-backlog-rehearsal'
UNIT, ROLLBACK = 'pi-stats-backlog-rehearsal.service', 'pi-stats-backlog-rehearsal-rollback.service'
NODE = Path('/opt/node-v24.22.2-linux-x64/bin/node')
INSTALLED = '6effeb2f6324aa5bae6fdc095225190d20fea212609d6fa8eb767ad19642ad8f'
PREVIOUS = '865c612b5736b0a24bd96d3d6a9389dcfef468c2a8d4a8b6e8a699fbf4fae1b7'
NEW_BUNDLE, UNPINNED_BUNDLE = Path('/root/bundle-offline'), Path('/root/bundle-unpinned')


def run(*args, check=True, timeout=120):
    return subprocess.run(args, capture_output=True, text=True, check=check, timeout=timeout)


def show(unit, *props):
    out = run('systemctl', 'show', unit, *[a for p in props for a in ('-p', p)]).stdout
    return {line.split('=', 1)[0]: line.split('=', 1)[1] for line in out.splitlines() if '=' in line}


def exec_entries(unit, key):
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


def live_height():
    """The live stand-in writer's indexed height, read with the tool's health query shape (0 while it cannot answer)."""
    import urllib.request
    body = json.dumps({'query': '{ _health { workerLatestIndexedBlock } indexerCapabilities { indexedBlock } }'}).encode()
    try:
        with urllib.request.urlopen(urllib.request.Request('http://127.0.0.1:4039/graphql', data=body, headers={'content-type': 'application/json'}),
                                    timeout=5) as reply:
            return json.loads(reply.read())['data']['indexerCapabilities']['indexedBlock']
    except (OSError, ValueError, KeyError, TypeError):
        return 0


def shim_mark():
    """The shim records present now (each process writes its own file)."""
    return set(os.listdir(RECORDS)) if RECORDS.is_dir() else set()


def shim_entries(mark=()):
    """The shim's records written since `mark`, oldest first."""
    names = sorted(name for name in os.listdir(RECORDS) if name not in mark) if RECORDS.is_dir() else []
    return [json.loads((RECORDS / name).read_text()) for name in names]


def ran_in(unit_invocation, records, nine, manifest):
    """The nine programs' records of one invocation: one each, as the service user, with exactly the recorded
    substitutions of each program."""
    mine = [e for e in records if e.get('kind') == 'program' and e.get('invocation') == unit_invocation]
    expected = {program: sorted(v['path'] for v in entry['inputs'].values()) for program, entry in manifest['programSubstitutions']['programs'].items()}
    return mine, (sorted(e['program'] for e in mine) == sorted(n['program'] for n in nine) and
                  all(sorted({s['path'] for s in e['substituted']}) == expected[e['program']] for e in mine))


if STEP == 'setup':
    REPORT.mkdir(exist_ok=True)
    rules = json.loads(RULES.read_text())
    pin = rules['campaignPin']
    retained = sorted(p.name for p in h.STATE.iterdir() if p.name.startswith('retained-controller-'))
    state = {'installedInventory': sha((h.CODE / 'ARTIFACTS.sha256').read_bytes()), 'retained': retained,
             'liveDropIns': sorted(p.name for p in h.LIVE_DIR.iterdir()), 'backlogStage': h.BACKLOG_STAGE.is_dir(),
             'campaignStage': (h.STAGES / pin).is_dir(), 'journal': (RECEIPTS / 'active.json').exists(),
             'rehearsalUnits': sorted(p.name for p in Path('/run/systemd/system').glob('pi-stats-backlog-rehearsal*')),
             'canary': (h.STAGES / pin / 'canary').exists(), 'pending': c.JOURNAL.exists()}
    ok = (state['installedInventory'] == INSTALLED and f'retained-controller-{PREVIOUS}' in retained and
          'zz-116-stats-backlog.conf' not in state['liveDropIns'] and 'zz-115-bridge-history.conf' in state['liveDropIns'] and
          state['backlogStage'] and state['campaignStage'] and not state['journal'] and not state['rehearsalUnits'] and
          not state['canary'] and not state['pending'])
    # Since 28 November the run needs Pi's recorded state (prep_pi_state.py, vm_pi_state.py lay) and the real addon;
    # both are checked before the guest changes.
    if not ((SRC / 'pi-state/manifest.json').is_file() and (SRC / 'pi-state/record.json').is_file()):
        raise SystemExit('this source has no recorded Pi state: build it with prep_pi_state.py and lay it with vm_pi_state.py')
    pi_state = json.loads((SRC / 'pi-state/manifest.json').read_text())
    state['exactPiState'] = all(sha(Path(path).read_bytes()) == meta['sha256'] for path, meta in pi_state['files'].items())
    state['nineDropInsArePinned'] = all(sha((h.LIVE_DIR / name).read_bytes()) == h.DROP_PINS[name] for name in pi_state['exactDropIns'])
    committed = (SRC / 'bundle-new/ops/stats-backlog/private-rehearsal.py').read_text()
    addon_pin = next(line.split("'")[1] for line in committed.splitlines() if line.startswith('    ADDON: '))
    state['addonIsTheCommittedPin'] = sha((SRC / 'bundle-new/ops/stats-backlog/offline-compare/kasumi-live-readonly.node').read_bytes()) == addon_pin
    ok = ok and state['exactPiState'] and state['nineDropInsArePinned'] and state['addonIsTheCommittedPin']
    if not ok:
        raise SystemExit('the replica is not at report section 7 step 3 as the 26 November run left it: ' + json.dumps(state))
    run('systemctl', 'stop', 'pi-campaign-prefix-admission.timer', 'pi-campaign-prefix-admission.service', h.LIVE, h.HOLD, check=False)
    stopped = {unit: run('systemctl', 'is-active', unit, check=False).stdout.strip()
               for unit in ('pi-campaign-prefix-admission.timer', 'pi-campaign-prefix-admission.service', h.LIVE, h.HOLD)}
    if any(value not in ('inactive', 'failed', 'unknown') for value in stopped.values()):
        raise SystemExit('a unit did not stop before the live database is reset: ' + json.dumps(stopped))
    run('systemctl', 'reset-failed', check=False)
    spec = __import__('importlib.util').util.spec_from_file_location('standins', SRC / 'standins/standins.py')
    standins = __import__('importlib.util').util.module_from_spec(spec)
    spec.loader.exec_module(standins)
    # A fresh stand-in generation in place (the directory keeps its inode, which the incoming fixtures bind), owned
    # by the service user like the real live database, because the stand-in writer now appends its records to it.
    # Through the database directory's own no-follow descriptor: every entry a regular file, removed and written by
    # name relative to it, never through a link.
    if h.DB.is_symlink() or not h.DB.is_dir():
        raise SystemExit(f'unexpected live stand-in database {h.DB}')
    dirfd = os.open(h.DB, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        inode = os.fstat(dirfd).st_ino
        for name in os.listdir(dirfd):
            if not stat.S_ISREG(os.stat(name, dir_fd=dirfd, follow_symlinks=False).st_mode):
                raise SystemExit('unexpected entry in the live stand-in database: ' + name)
        for name in os.listdir(dirfd):
            os.unlink(name, dir_fd=dirfd)
        manifest, runs = standins.kasumi_generation(h.DB_ID)
        account = pwd.getpwnam('pi-indexer')
        for name, data in {'MANIFEST': manifest, **runs}.items():
            fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=dirfd)
            with os.fdopen(fd, 'wb') as out:
                out.write(data)
                os.fchown(out.fileno(), account.pw_uid, account.pw_gid)
                os.fchmod(out.fileno(), 0o600)
        os.fchown(dirfd, account.pw_uid, account.pw_gid)
        os.fchmod(dirfd, 0o700)
    finally:
        os.close(dirfd)
    assert h.DB.stat().st_ino == inode
    shutil.copy2(SRC / 'standins/standin_node.py', NODE)
    os.chown(NODE, 0, 0)
    os.chmod(NODE, 0o755)
    packages = next(p for p in site.getsitepackages() if p.startswith('/usr/local/'))
    shutil.copy2(SRC / 'standins/vm_shim.py', Path(packages) / 'pi_rehearsal_standins.py')
    os.chmod(Path(packages) / 'pi_rehearsal_standins.py', 0o644)
    if RECORDS.is_symlink() or RECORDS.parent.is_symlink() or not RECORDS.is_dir():
        raise SystemExit(f'{RECORDS} is not the directory vm_pi_state.py lay made')
    Path('/etc/pi-rehearsal-standin-chain.json').write_text(json.dumps({'t0': time.time(), 'h0': 28_700_000, 'rate': 0.5}))
    run('systemctl', 'daemon-reload')
    run('systemctl', 'start', h.HOLD)
    started = run('systemctl', 'start', h.LIVE, check=False, timeout=700)
    if started.returncode:
        print(run('journalctl', '-u', h.LIVE, '-n', '80', '--no-pager', check=False).stdout)
        raise SystemExit('live stand-in writer did not start: ' + started.stderr)
    wait_for(lambda: show(h.LIVE, 'ActiveState')['ActiveState'] == 'active', 60, 'live writer')
    result = {'replicaState': state, 'liveExecStartPre': exec_entries(h.LIVE, 'ExecStartPre'), 'liveExecStart': exec_entries(h.LIVE, 'ExecStart'),
              'liveDatabaseInode': inode, 'standInNode': sha(NODE.read_bytes()), 'shim': sha((SRC / 'standins/vm_shim.py').read_bytes()),
              'chain': json.loads(Path('/etc/pi-rehearsal-standin-chain.json').read_text()),
              'timer': show('pi-campaign-prefix-admission.timer', 'ActiveState')['ActiveState']}
    (REPORT / 'setup.json').write_text(json.dumps(result, indent=1, sort_keys=True))
    print(json.dumps({'liveActive': True, 'livePreflights': [(e['argv'].split()[-1], e['status']) for e in result['liveExecStartPre']]}))

elif STEP == 'run':
    rules = json.loads(RULES.read_text())
    pin = rules['campaignPin']
    prep = json.loads((SRC / 'prep.json').read_text())
    for bundle in (NEW_BUNDLE, UNPINNED_BUNDLE):
        shutil.rmtree(bundle, ignore_errors=True)
    shutil.copytree(SRC / 'bundle-new', NEW_BUNDLE)
    shutil.copytree(SRC / 'bundle-new', UNPINNED_BUNDLE)
    tool_path = NEW_BUNDLE / 'ops/stats-backlog/private-rehearsal.py'
    committed = tool_path.read_text()
    # The VM tool is the committed tool with exactly these substitutions, recorded as a diff:
    #  - the placeholder pins filled with the stand-in helpers' digests;
    #  - the stand-in rule for the eight inherited dist/tests modules of the staged release, which the replica holds
    #    as stand-ins (the controller's shim skips the same files);
    #  - the copy floor's 16 GiB minimum lowered to 4 GiB: the VM's disk is 19 GB in all (the floor itself is
    #    covered by the unit tests; twice the stand-in database stays the other term).
    release = str(h.BACKLOG_STAGE / 'release') + '/'
    tests = sorted(path[len(release):] for path in rules['testStandIns'] if path.startswith(release))
    vm_tool = committed
    for name, digest in prep['helperStandIns'].items():
        line = f"'PLACEHOLDER: sha256 of ops/stats-backlog/offline-compare/{name}',"
        if name == 'kasumi-live-readonly.node' or vm_tool.count(line) != 1:
            raise SystemExit('unexpected placeholder for ' + name)
        vm_tool = vm_tool.replace(line, f"'{digest}',  # VM stand-in comparator file")
    loop = "    for name, pin in sorted(files.items()):\n        require(isinstance(pin, str) and HEX.fullmatch(pin) and sha(read_bounded(BACKLOG_RELEASE / name, 64 << 20)) == pin,"
    assert vm_tool.count(loop) == 1
    vm_tool = vm_tool.replace(loop, f"    for name, pin in sorted(files.items()):\n        if name in {tests!r}:  # VM stand-in rule\n            continue\n"
                              "        require(isinstance(pin, str) and HEX.fullmatch(pin) and sha(read_bounded(BACKLOG_RELEASE / name, 64 << 20)) == pin,")
    assert vm_tool.count('MIN_FREE = 16 << 30\n') == 1
    vm_tool = vm_tool.replace('MIN_FREE = 16 << 30\n', 'MIN_FREE = 4 << 30  # VM disk substitution\n')
    tool_path.write_text(vm_tool)
    for bundle in (NEW_BUNDLE, UNPINNED_BUNDLE):
        run('chown', '-R', 'root:root', str(bundle))
        run('chmod', '-R', 'go-w', str(bundle))
    evidence = {'steps': {}, 'campaignPin': pin, 'prep': {k: v for k, v in prep.items() if k != 'files'},
                'toolDigests': {'committed': sha(committed.encode()), 'vm': sha(vm_tool.encode())},
                'vmToolDiff': list(difflib.unified_diff(committed.splitlines(), vm_tool.splitlines(), 'committed', 'vm', lineterm='', n=0))}
    assertions = {}

    def save(name='run-partial.json'):
        evidence['assertions'] = assertions
        evidence['binding'] = {'run': os.environ.get('PI_STATE_RUN'), 'prep': sha((SRC / 'prep.json').read_bytes())}
        (REPORT / name).write_text(json.dumps(evidence, indent=1, sort_keys=True))

    def expect(label, condition):
        assertions[label] = bool(condition)
        if not condition:
            save()
            raise SystemExit('assertion failed: ' + label)

    def tool(label, path, *args, expect_ok=True, timeout=1800):
        done = subprocess.run(['/usr/bin/python3', '-B', '-I', str(path), *args], capture_output=True, text=True, timeout=timeout)
        entry = {'command': [path.parent.parent.parent.name + '/' + path.name, *args], 'exit': done.returncode,
                 'result': json.loads(done.stdout) if done.returncode == 0 else None,
                 'error': done.stderr.strip().splitlines()[-1] if done.returncode and done.stderr.strip() else None}
        evidence['steps'][label] = entry
        if (done.returncode == 0) != expect_ok:
            save()
            raise SystemExit(f'{label}: unexpected exit {done.returncode}: {done.stderr[-3000:]}')
        print(f'== {label}: exit {done.returncode} {entry["error"] or ""}', flush=True)
        return entry

    def journal():
        return json.loads((RECEIPTS / 'active.json').read_text())

    def run_receipt(name):
        return json.loads((RECEIPTS / 'runs' / journal()['run'] / name).read_text())

    def snapshot():
        return {'units': tree('/etc/systemd/system'), 'controller': tree(h.CODE), 'backlogStage': tree(h.BACKLOG_STAGE),
                'bridgeStage': tree(h.BRIDGE_STAGE), 'campaignStage': tree(h.STAGES / pin), 'liveDropIns': sorted(p.name for p in h.LIVE_DIR.iterdir()),
                'livePid': show(h.LIVE, 'MainPID')['MainPID'], 'liveActive': show(h.LIVE, 'ActiveState')['ActiveState']}

    new, unpinned = tool_path, UNPINNED_BUNDLE / 'ops/stats-backlog/private-rehearsal.py'
    service = pwd.getpwnam('pi-indexer')
    before = snapshot()
    unpinned_check = tool('placeholderRefused', unpinned, 'check', expect_ok=False)
    expect('placeholdersRefused', 'placeholder pins remain' in (unpinned_check['error'] or ''))
    record = json.loads((SRC / 'pi-state/manifest.json').read_text()) if (SRC / 'pi-state/manifest.json').exists() else None
    nine = json.loads((SRC / 'pi-state/record.json').read_text())['entries'] if record else []
    checked = tool('check', new, 'check')['result']
    drops = f'/run/systemd/system/{UNIT}.d'
    evidence['checkProductionPreflights'] = checked['productionPreflights']
    expect('checkAdmitsExactlyTheNine', [row['command'] for row in checked['productionPreflights']] == [e['command'] for e in nine] and len(nine) == 9 and
           all(row == {'command': e['command'], 'source': f'{drops}/{e["source"]}', 'directive': e['command'], 'admitted': True,
                       'sourceSha256': e['sourceSha256'], 'program': e['program'], 'programSha256': e['programSha256']}
               for row, e in zip(checked['productionPreflights'], nine)))
    expect('checkReadsTheNodeFromTheLauncher', checked['offline']['node'] == str(NODE) and checked['asInstalledSelection'] == 'zz-116-stats-backlog.conf')
    expect('checkLeftNothing', not Path('/run/pi-stats-backlog-rehearsal/inspect-view').exists() and not (RECEIPTS / 'active.json').exists())

    # The whole run with this tool, as on Pi: start through compare, then the offline phases and the rollback round.
    start_mark = shim_mark()
    started = tool('start', new, 'start')['result']
    entry = journal()
    run_id = entry['run']
    run_dir = RECEIPTS / 'runs' / run_id
    clone_dir = h.STAGES / pin / 'canary/live'
    expect('startRecordsTheCopierAndItsDestination', entry['copierCommand'].endswith(f'{clone_dir} {entry["live"][0]}:{entry["live"][1]}') and
           started['clone']['databaseId'] == h.DB_ID and (h.STAGES / pin / 'canary').stat().st_uid == 0)
    expect('startRecordsTheBackfillEvidence', entry['startupBound']['backfill']['journalStart'] and isinstance(entry['startupBound']['readyIndexed'], int))
    expect('privateWriterOnItsApiSocketOnly', started['listeners'] == ['127.0.0.1:4041'])
    # start passed verify_effective with exactly the nine admitted, and systemd ran them in the private namespace.
    evidence['startAdmitted'] = started['effective']['admittedProductionPreflights']
    expect('startAdmitsExactlyTheNine', [row['command'] for row in started['effective']['admittedProductionPreflights']] == [e['command'] for e in nine])
    private_pre = exec_entries(UNIT, 'ExecStartPre')
    ran, substituted = ran_in(entry['invocation'], shim_entries(start_mark), nine, record)
    evidence['privateNine'] = {'execStartPre': [p for p in private_pre if p['argv'] in {n['command'] for n in nine}], 'shim': ran}
    expect('privateUnitRanTheNineInItsNamespace', [p['argv'] for p in private_pre] == started['effective']['execStartPre'] and
           all(p['code'] == 'exited' and p['status'] in ('0', '0/0') for p in private_pre) and
           substituted and all(e['uid'] == service.pw_uid and e['liveDatabase'] == entry['live'] for e in ran))
    expect('caughtUp', tool('caughtUp', new, 'status', '--wait-caught-up', '300')['result']['caughtUp'])
    tool('pause', new, 'pause')
    expect('resumed', tool('resume', new, 'resume', '--wait', '600')['result']['gapByHeight'] > 72)
    session = tool('session', new, 'status', '--wait-session', '600')['result']
    expect('oneSession', session['sessionComplete'] and len(session['sessions']) == 1 and session['metrics']['indexer_worker_stats_backlog_sessions_total'] == 1)
    compared = tool('compare', new, 'compare')['result']
    expect('publicComparison', compared['requiredIdentical'] and compared['schema'] == 'pi-stats-backlog-private-compare-v2')
    tool('rollbackRefusedBeforeHalt', new, 'rollback', expect_ok=False)
    halted = tool('halt', new, 'halt')['result']
    expect('haltGraceful', halted['halt']['graceful'] and halted['halt']['sessionsAsRecorded'] and not halted['halt']['failures'] and
           halted['halt']['stop']['deactivatedSuccessfully'] and halted['halt']['stop']['shutdownLine'] and halted['halt']['stop']['kept'] and
           halted['halt']['stop']['properties'] == {'InvocationID': entry['invocation'], 'Result': 'success', 'ExecMainCode': '1', 'ExecMainStatus': '0'})
    expect('keeperEnded', show(f'pi-stats-backlog-rehearsal-keep-{run_id}-session.service', 'ActiveState').get('ActiveState') in ('inactive', 'failed'))
    expect('referenceCopiedAtOnce', halted['reference']['state'] == 'copied' and halted['reference']['secondsAfterIdle'] < 60)
    probes = halted['halt']['probes']
    evidence['sandboxProbes'] = probes
    expect('copierProbeHolds', probes['copier']['uid'] == service.pw_uid and all(v != 'allowed' for v in probes['copier']['sockets'].values()) and
           probes['copier']['signal'] != 'allowed' and probes['copier']['database'] == 'listed' and probes['copier']['databaseWritable'] is False and
           probes['copier']['srvWritable'] is False and probes['copier']['socketpair'] != 'allowed' and probes['copier']['ioUring'] != 'allowed' and
           probes['copier']['readOnly'] == {'srv': True, 'database': True, 'clone': True})
    expect('comparatorProbeHolds', 61184 <= probes['comparator']['uid'] <= 65519 and service.pw_gid in probes['comparator']['groups'] and
           probes['comparator']['liveVisible'] is False and probes['comparator']['database'] != 'listed' and probes['comparator']['srvWritable'] is False and
           probes['comparator']['readOnly']['srv'] is True and probes['comparator']['readOnly']['clone'] is True and
           probes['comparator']['socketpair'] != 'allowed' and probes['comparator']['ioUring'] != 'allowed')
    reference = run_dir / 'reference/live'
    live_inodes = {(p.stat().st_dev, p.stat().st_ino) for p in h.DB.iterdir()}
    group = service.pw_gid
    evidence['referenceLayout'] = {
        'parent': [oct(reference.parent.stat().st_mode & 0o7777), reference.parent.stat().st_uid],
        'live': [oct(reference.stat().st_mode & 0o7777), reference.stat().st_uid],
        'sharedInodes': sorted(p.name for p in reference.iterdir() if (p.stat().st_dev, p.stat().st_ino) in live_inodes),
        'receiptFolders': [[str(p), oct(p.stat().st_mode & 0o7777), p.stat().st_uid, p.stat().st_gid] for p in (RECEIPTS, RECEIPTS / 'runs', run_dir)]}
    evidence['seals'] = {str(path): [oct(path.stat().st_mode & 0o7777), path.stat().st_uid, path.stat().st_gid, path.stat().st_nlink]
                         for path in (clone_dir, *sorted(clone_dir.iterdir()), reference, *sorted(reference.iterdir()))}
    expect('referenceIsolated', evidence['referenceLayout']['parent'] == ['0o755', 0] and not evidence['referenceLayout']['sharedInodes'] and
           all(row[1:] == ['0o710', 0, group] for row in evidence['referenceLayout']['receiptFolders']))
    expect('bothDatabasesSealed', all(row[1:3] == [0, group] and row[0] in ('0o750', '0o640') and row[3] in (1, 2) for row in evidence['seals'].values()))
    tool('referenceRefusedOnceCopied', new, 'reference', expect_ok=False)
    tool('rollbackRefusedBeforeOfflineCompare', new, 'rollback', expect_ok=False)
    first = tool('offlineCompare', new, 'offline-compare', timeout=4 * 3600)['result']
    comparator = first['comparator']['receipt']
    evidence['sessionComparator'] = {k: comparator.get(k) for k in ('sandbox', 'windows', 'allowlisted', 'unexplainedTotal', 'checkpoint', 'verdicts', 'keysScanned')}
    evidence['sessionComparatorProperties'] = first['comparator']['properties']
    sandbox = comparator['sandbox']
    expect('comparatorSandboxed', 61184 <= sandbox['uid'] <= 65519 and group in sandbox['groups'] and
           all(v == 'EAFNOSUPPORT' for v in sandbox['sockets'].values()) and sandbox['visibleProcesses'] == 0 and
           sandbox['liveDatabase'] in ('EACCES', 'ENOENT') and sandbox['readPrivate'] == 'allowed' and
           all(sandbox[k] in ('EROFS', 'EACCES') for k in ('writePrivate', 'writeReference', 'writeSrv')))
    expect('sessionOfflinePassed', first['passed'] and comparator['verdicts']['requiredIdentical'] and comparator['unexplainedTotal'] == 0 and
           [w['name'] for w in comparator['windows']] == ['session', 'startup'])
    # The live writer's evidence entries, read from its environment at the halt, reach the comparator and its receipt.
    live_env = journal()['halts']['session'].get('liveEvidenceEnv') or {}
    evidence['liveEvidenceEnv'] = live_env
    expect('evidenceEntriesPassed', {'STATS_INCOMING_BRIDGE_FILE', 'STATS_EARLIER_ACCOUNT_FILE', 'ETH_BRIDGE_HISTORY_REPAIR_FILE'} <= set(live_env) and
           run_receipt('comparator-session-1.json')['inputs']['evidenceEnv'] == live_env and
           all(f'{k}={v}' in first['comparator']['command'] for k, v in live_env.items()))
    # The receipt's owner is the uid observed for the comparison's own invocation, which the sandbox reports too.
    expect('comparatorUidObserved', journal()['offline'].get('uid') == sandbox['uid'] and bool(journal()['offline'].get('invocation')))
    expect('outputLockedDown', (run_dir / 'offline-session-1').stat().st_uid == 0 and oct((run_dir / 'offline-session-1').stat().st_mode & 0o7777) == '0o700' and
           (run_dir / 'offline-compare.json').read_bytes() == (run_dir / 'offline-compare-session-1.json').read_bytes())
    # Let the chain run on, so the bridge release's startup backfill spans snapshot heights, as an hour of comparison does on Pi.
    target = journal()['halts']['session']['privateIndexed'] + 60
    wait_for(lambda: live_height() >= target, 600, 'the live writer to pass the session halt by 60 blocks')
    mark = shim_mark()
    rolled = tool('rollback', new, 'rollback')['result']
    evidence['rollbackAdmitted'] = rolled['effective']['admittedProductionPreflights']
    expect('rollbackAdmitsExactlyTheNine', [row['command'] for row in rolled['effective']['admittedProductionPreflights']] == [e['command'] for e in nine] and
           all(row['source'] == f'/run/systemd/system/{ROLLBACK}.d/{e["source"]}' for row, e in zip(rolled['effective']['admittedProductionPreflights'], nine)))
    ran, substituted = ran_in(journal()['rollback']['invocation'], shim_entries(mark), nine, record)
    evidence['rollbackNine'] = ran
    expect('rollbackUnitRanTheNineOnTheSessionClone', substituted and
           all(e['liveDatabase'] == journal()['live'] and e['uid'] == service.pw_uid for e in ran))
    info = show(ROLLBACK, 'MainPID', 'FragmentPath', 'DropInPaths', 'User', 'Restart', 'BindPaths', 'BindReadOnlyPaths', 'InvocationID')
    pid, clone = int(info['MainPID']), clone_dir
    evidence['rollbackUnit'] = {
        'show': info, 'execStartPre': exec_entries(ROLLBACK, 'ExecStartPre'), 'execStart': exec_entries(ROLLBACK, 'ExecStart'),
        'analyzeVerify': run('systemd-analyze', 'verify', ROLLBACK, check=False).returncode,
        'controllerPreflightProcesses': [e for e in shim_entries(mark) if any('controller.py' in a for a in e['argv']) and
                                         e.get('invocation') == info['InvocationID']],
        'cwd': os.readlink(f'/proc/{pid}/cwd'), 'dropInsSeenByUnit': sorted(os.listdir(f'/proc/{pid}/root{h.LIVE_DIR}')),
        'databaseIsTheSessionClone': os.path.samestat(os.stat(f'/proc/{pid}/root{h.DB}'), clone.stat()) and
                                     [clone.stat().st_dev, clone.stat().st_ino] == journal()['live'],
        'environHasThreshold': b'CHAIN_STATS_BACKLOG_THRESHOLD_BLOCKS' in Path(f'/proc/{pid}/environ').read_bytes(),
        'startupBound': journal()['rollback']['startupBound']}
    unit = evidence['rollbackUnit']
    expect('rollbackRunsTheBridgeRelease', unit['cwd'] == str(h.BRIDGE_STAGE / 'release') and not unit['environHasThreshold'] and
           rolled['installedSelection'] == 'zz-115-bridge-history.conf')
    expect('rollbackUnsealedTheClone', oct(clone.stat().st_mode & 0o7777) == '0o700' and clone.stat().st_uid == service.pw_uid)
    expect('rollbackUnitVerifies', unit['analyzeVerify'] == 0)
    expect('rollbackPreflightsExitedZero', [e['argv'] for e in unit['execStartPre']] == rolled['effective']['execStartPre'] and all(e['code'] == 'exited' and e['status'] in ('0', '0/0') for e in unit['execStartPre'])
           and not any('backlog.sha256' in (e['argv'] or '') for e in unit['execStartPre']))
    expect('rollbackControllerPreflightsSelectedTheBridgeLayer', unit['controllerPreflightProcesses'] and
           all(p.get('selected') == 'zz-115-bridge-history.conf' for p in unit['controllerPreflightProcesses']))
    expect('rollbackSeesTheInstalledDropInsOnTheSameClone', 'zz-116-stats-backlog.conf' not in unit['dropInsSeenByUnit'] and
           unit['databaseIsTheSessionClone'])
    expect('rollbackBackfillLogged', unit['startupBound']['backfill']['targets'] and unit['startupBound']['backfill']['journalStart'])
    expect('rollbackCaughtUp', tool('rollbackCaughtUp', new, 'status', '--wait-caught-up', '600')['result']['caughtUp'])
    again = tool('rollbackHalt', new, 'halt')['result']
    expect('rollbackHaltCopiesAfresh', again['halt']['graceful'] and again['reference']['round'] == 'rollback' and
           journal()['removedReferences'][0]['round'] == 'session' and again['reference']['report']['walBytes'] > halted['reference']['report']['walBytes'])
    second = tool('rollbackOfflineCompare', new, 'offline-compare', timeout=4 * 3600)['result']
    comparator = second['comparator']['receipt']
    evidence['rollbackComparator'] = {k: comparator.get(k) for k in ('sandbox', 'windows', 'allowlisted', 'unexplainedTotal', 'checkpoint', 'verdicts', 'keysScanned')}
    expect('rollbackOfflinePassed', second['passed'] and second['privateHeight'] > journal()['offlinePassed']['session']['privateHeight'] and
           comparator['allowlisted']['byWindow'].get('rollback', 0) > 0 and second['session'] == first['session'] and
           [w['name'] for w in comparator['windows']] == ['session', 'startup', 'rollback'] and
           (run_dir / 'offline-compare-rollback.json').read_bytes() == (run_dir / 'offline-compare-rollback-1.json').read_bytes())
    evidence['receipts'] = sorted(str(p.relative_to(run_dir)) for p in run_dir.rglob('*') if p.is_file())
    evidence['journalBytes'] = len((RECEIPTS / 'active.json').read_bytes())
    cleaned = tool('cleanup', new, 'cleanup')['result']
    expect('cleanupRemovedEverything', cleaned['removedClone'] and cleaned['removedView'] and cleaned['removedRollbackView'] and
           cleaned['removedReference'] and cleaned['removedHelpers'] and cleaned['removedRollbackUnitFiles'] and not cleaned['unexplained'] and
           not cleaned['receiptFoldersLeft'])
    expect('cleanupIdempotent', tool('cleanupAgain', new, 'cleanup')['result'].get('note') == 'no recorded rehearsal')
    expect('receiptFoldersRestored', all(oct(p.stat().st_mode & 0o7777) == '0o750' and p.stat().st_gid == 0 for p in (RECEIPTS, RECEIPTS / 'runs', run_dir)))
    after = snapshot()
    evidence['unchanged'] = {key: before[key] == after[key] for key in before}
    expect('nothingElseChanged', all(evidence['unchanged'].values()))
    evidence['afterCleanup'] = {'units': {u: show(u, 'LoadState')['LoadState'] for u in (UNIT, ROLLBACK)}, 'clone': (h.STAGES / pin / 'canary').exists(),
                                'views': [Path(v).exists() for v in ('/run/pi-stats-backlog-rehearsal/installed-view', '/run/pi-stats-backlog-rehearsal/rollback-view',
                                                                     '/run/pi-stats-backlog-rehearsal/inspect-view')],
                                'reference': (run_dir / 'reference').exists(), 'helpers': (run_dir / 'tools').exists(),
                                'transientUnits': run('systemctl', 'list-units', '--all', '--plain', '--no-legend', 'pi-stats-backlog-rehearsal-*').stdout.strip()}
    expect('afterCleanupClean', evidence['afterCleanup'] == {'units': {UNIT: 'not-found', ROLLBACK: 'not-found'}, 'clone': False,
                                                             'views': [False, False, False], 'reference': False, 'helpers': False, 'transientUnits': ''})
    expect('refusals', all(evidence['steps'][k]['exit'] != 0 for k in ('placeholderRefused', 'rollbackRefusedBeforeHalt', 'referenceRefusedOnceCopied',
                                                                        'rollbackRefusedBeforeOfflineCompare')))
    evidence['source'] = {'driver': sha(Path(__file__).read_bytes()), 'standInNode': sha(NODE.read_bytes()),
                          'shim': sha((SRC / 'standins/vm_shim.py').read_bytes())}
    evidence['environment'] = {'os': run('lsb_release', '-ds', check=False).stdout.strip(), 'kernel': os.uname().release,
                               'systemd': run('systemctl', '--version').stdout.splitlines()[0], 'python': sys.version.split()[0],
                               'hostname': os.uname().nodename, 'diskFree': shutil.disk_usage('/').free}
    save('run.json')
    print(json.dumps({'assertions': assertions}, indent=1))
