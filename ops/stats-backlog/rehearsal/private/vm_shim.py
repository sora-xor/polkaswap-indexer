"""Disposable-VM only: the replica's stand-in rule for the installed controller, in every process that imports it.

rehearse.py applies this rule in-process. The private unit's preflights are separate processes that systemd starts
(`controller.py preflight ... private`, `controller.py incoming-private ...`), so a `.pth` file imports this module at
interpreter start and patches `host` right after it executes from the installed release. The rule is the same:
pins are checked for every file the replica holds byte for byte (the bridge, runtime-142, quote-plan and backlog
stages and drop-ins, and their view copies); pins of host-only files the repository does not hold are skipped and
counted; the eight inherited checks of layers zz-113 and earlier are skipped; the host-only live recovery policy is a
stand-in; and the stand-in campaign stage replaces the host-only final campaign pin. Each process appends what it
checked and skipped to /run/pi-rehearsal-standins/log.jsonl.

The recorded pin-substitution rule (rules.json "programSubstitutions", 28 November): the nine production preflights of
the 9 November layers run as their exact production scripts (each program's bytes must have its recorded production
sha256, or nothing is substituted), but the VM cannot hold the production files those scripts pin (each layer's
ops/runtime.json, the account coverage, the closed-vault archive and the baseline campaign with its source receipt).
The replica holds recorded stand-ins for them instead, and in a process running one of those nine programs, and no
other, hashlib.sha256 reports for exactly the bytes of each stand-in the production digest it stands for. Every other
digest is real. The rule is scoped per program: each program has its own recorded inputs, and only those digests are
substituted in its process. Each process writes one record of its own (a new file it creates exclusively under
/run/pi-rehearsal-standins/records, read only once written) with every substitution it applied, its program, argv,
uid, systemd invocation ($INVOCATION_ID) and the identity of the database mounted at the live path (which shows whether
it ran in a private namespace). A controller process records every pin it skipped, by path.
"""
import atexit
import importlib.abc
import importlib.machinery
import json
import os
import sys
from pathlib import Path

RULES = Path('/usr/local/lib/pi-rehearsal-standins/rules.json')
RECORDS = Path('/run/pi-rehearsal-standins/records')


def emit(value):
    """One record of this process, in a file it creates exclusively and leaves read only."""
    import time
    try:
        fd = os.open(RECORDS / f'{time.time_ns():020d}-{os.getpid()}.json', os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o444)
        with os.fdopen(fd, 'w') as out:
            out.write(json.dumps({'pid': os.getpid(), 'uid': os.getuid(), 'argv': sys.argv,
                                  'invocation': os.environ.get('INVOCATION_ID'), **value}) + '\n')
    except OSError:
        pass


def apply(h, rules):
    roots = [Path(p) for p in rules['providedRoots']]
    tests = set(rules['testStandIns'])
    record = {'kind': 'controller', 'exactPins': 0, 'standInPins': 0, 'standInPaths': [], 'stubbed': []}

    def provided(path):
        path = Path(path)
        if str(path) in tests:
            return False
        # The drop-in directory, the tool's inspection view and its two persistent views (installed-view, rollback-view).
        if path.name in rules['exactDropIns'] and (path.parent.name.endswith('.service.d') or path.parent.name.startswith('pi-stats-backlog-view-') or
                                                   path.parent.name in ('inspect-view', 'installed-view', 'rollback-view')):
            return True
        return any(path == root or root in path.parents for root in roots)

    real_pins = h.verify_pins

    def verify_pins(paths, limit=64 << 20):
        checked = []
        for path, pin in paths:
            if provided(path):
                checked.append((path, pin))
                record['exactPins'] += 1
            else:
                record['standInPins'] += 1
                record['standInPaths'].append(str(path))
        real_pins(checked, limit)

    def stub(name):
        return lambda *args, **kwargs: record['stubbed'].append(name)

    h.verify_pins = verify_pins
    for name in rules['inheritedChecks']:
        setattr(h, name, stub(name))
    real_load = h.load
    h.load = lambda path: {'standIn': str(path)} if path == h.LIVE_POLICY else real_load(path)
    h.FINAL_CAMPAIGN_PIN = rules['campaignPin']
    real_verified = h.verified_runtime

    def verified_runtime():
        runtime = real_verified()
        record['selected'] = runtime.drop_name
        return runtime
    h.verified_runtime = verified_runtime

    def write():
        emit({**record, 'stubbed': sorted(set(record['stubbed'])), 'standInPaths': sorted(set(record['standInPaths']))})
    atexit.register(write)


def controller_release(origin, code):
    """host.py of the installed controller release, or of a release install.py prepares or retains beside it (its
    incoming-controller-<pin> and retained-controller-<pin> directories): install.py runs that release's own preflight
    before exchanging it, so the same stand-in rule applies there."""
    import re
    if origin == (code / 'host.py').resolve():
        return True
    return (origin.name == 'host.py' and origin.parent.parent == code.parent.resolve() and
            re.fullmatch(r'(incoming|retained)-controller-[0-9a-f]{64}', origin.parent.name) is not None)


class Finder(importlib.abc.MetaPathFinder):
    def find_spec(self, name, path=None, target=None):
        if name != 'host' or not RULES.exists():
            return None
        spec = importlib.machinery.PathFinder.find_spec(name, path)
        rules = json.loads(RULES.read_text())
        if spec is None or spec.origin is None or not controller_release(Path(spec.origin).resolve(), Path(rules['code'])):
            return None
        original = spec.loader.exec_module

        def exec_module(module):
            original(module)
            apply(module, rules)
        spec.loader.exec_module = exec_module
        return spec


def substitute(rules):
    """The recorded pin substitution, in a process that runs one of the nine reviewed production programs only."""
    table = rules.get('programSubstitutions') or {}
    if not sys.argv or sys.argv[0] not in table.get('programs', {}):
        return
    import hashlib
    program = sys.argv[0]
    real = hashlib.sha256
    entry = table['programs'][program]
    if sys.argv[1:] != entry.get('argv'):
        return  # not the recorded invocation of the program: nothing is substituted
    with open(program, 'rb') as handle:
        if real(handle.read()).hexdigest() != entry['sha256']:
            return  # not the exact production script: nothing is substituted
    mapping, applied = entry['inputs'], []  # this program's own recorded inputs only

    class Substituted:
        def __init__(self, data=b''):
            self.inner = real(data)

        def update(self, data):
            self.inner.update(data)

        def hexdigest(self):
            found = self.inner.hexdigest()
            if found in mapping:
                applied.append({'standIn': found, 'production': mapping[found]['production'], 'path': mapping[found]['path']})
                return mapping[found]['production']
            return found

        def digest(self):
            return bytes.fromhex(self.hexdigest())

    hashlib.sha256 = Substituted

    def write():
        database = Path('/srv/services/pi-stats-recovery-20261107/kasumi-20261109/data/live')
        try:
            info = database.stat()
            mounted = [info.st_dev, info.st_ino]
        except OSError as error:
            mounted = str(error)
        emit({'kind': 'program', 'program': program, 'programSha256': entry['sha256'], 'substituted': applied, 'liveDatabase': mounted})
    atexit.register(write)


sys.meta_path.insert(0, Finder())
if RULES.exists():
    substitute(json.loads(RULES.read_text()))
