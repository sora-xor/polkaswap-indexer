"""The pre-activation private rehearsal of the Stats backlog layer: unit, preconditions, lifecycle and comparison."""
import errno
import fcntl
import hashlib
import importlib.util
import json
import os
import py_compile
import shutil
import re
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from collections import defaultdict
from contextlib import ExitStack
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'ops/campaign-prefix'))
import controller as c  # noqa: E402
import host as h  # noqa: E402

STAGE = ROOT / 'ops/stats-backlog/stage'
EXACT = {'zz-114-runtime-142.conf', 'zz-115-bridge-history.conf', 'zz-116-stats-backlog.conf'}
REPO_DROPS = {'zz-114-runtime-142.conf': ROOT / 'ops/runtime-142/stage/ops/zz-114-runtime-142.conf',
              'zz-115-bridge-history.conf': ROOT / 'ops/bridge-history/stage/ops/zz-115-bridge-history.conf'}
BYTE_CHECKS = ('verify_account_launch', 'verify_witness_launch', 'verify_complete_evidence', 'verify_archived_inputs',
               'verify_counter_extension', 'verify_creation_inputs', 'verify_upgrade_inputs', 'verify_appended_witness',
               'verify_quote_plan', 'verify_bridge_release', 'verify_backlog_release')


def module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    loaded = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(loaded)
    return loaded


tool = module('stats_backlog_private_rehearsal', ROOT / 'ops/stats-backlog/private-rehearsal.py')
# Stand-ins for the comparator files and the read-only addon, which travel in the bundle with pins filled in later.
HELPERS = {'compare.mjs': b'// stand-in comparator\n', 'lib/engine.mjs': b'// stand-in comparator module\n',
           'kasumi-live-readonly.node': b'\x7fELF stand-in addon\n'}
standins = module('stats_backlog_private_standins', ROOT / 'ops/stats-backlog/rehearsal/private/standins.py')
tool.bind(h, c)


def sha(data):
    return hashlib.sha256(data).hexdigest()


PRODUCTION = ROOT / 'tests/fixtures/stats-backlog-production-20261128'
# Pi's live base unit, byte for byte (the digest diag3.out recorded), and what systemd 257.13 makes of it on Debian 13.
BASE_UNIT = (PRODUCTION / 'pi-canonical-stats-live.service').read_bytes()
BASE_EDGES = {'Requires': 'system.slice sysinit.target pi-stats-canonical-gateway.service -.mount', 'Wants': 'network-online.target tmp.mount -.mount'}
PRODUCTION_RECORD = json.loads((PRODUCTION / 'private-safe-production-20261128.json').read_text())


def production_program(entry):
    """The fixture copy of a production preflight program, by its layer directory."""
    return PRODUCTION / 'programs' / (Path(entry['program']).parts[-3] + '.py')


BOOT = '5e1f0c2a-0000-4000-8000-000000000001'  # the test host's boot, as /proc/sys/kernel/random/boot_id reads


class FakeSystemd:
    """systemctl, systemd-analyze, systemd-run, ss and journalctl as the tool calls them."""

    def __init__(self):
        self.states = defaultdict(lambda: {'ActiveState': 'inactive', 'LoadState': 'not-found', 'FreezerState': 'running'})
        self.props, self.exec, self.calls = {}, defaultdict(dict), []
        self.listening, self.sockets, self.journal, self.clone, self.copiers = '', '', '', None, ''
        self.fail = {}
        # systemd's own messages (PID 1) about each unit invocation, and how the next stop of a unit ends.
        self.pid1, self.stop_result, self.version = [], defaultdict(lambda: 'success'), 'systemd 255 (255.4-1ubuntu8.6)'
        self.graceful, self.boot, self.job = True, BOOT.replace('-', ''), 76

    @staticmethod
    def operands(args):
        """What systemctl takes as operands and -p properties. An operand that begins with a dash is only one after `--`."""
        operands, properties, rest = [], [], list(args[2:])
        while rest:
            item = rest.pop(0)
            if item == '--':
                return operands + rest, properties
            if item == '-p':
                properties.append(rest.pop(0))
            elif item.startswith('-') and not item.startswith('--'):
                raise subprocess.CalledProcessError(1, args, stderr=f"systemctl: invalid option -- '{item[1]}'")
            elif not item.startswith('--'):
                operands.append(item)
        return operands, properties

    def entries(self, matches):
        """journalctl -o json: PID 1's rows matching every FIELD=value (time filters ignored)."""
        wanted = dict(item.split('=', 1) for item in matches if not item.startswith('-'))
        rows = [{'_BOOT_ID': self.boot, **row} for row in self.pid1]
        return '\n'.join(json.dumps(row) for row in rows if all(str(row.get(k)) == v for k, v in wanted.items()))

    def __call__(self, *args, timeout=90):
        self.calls.append(args)
        if args in self.fail:
            raise subprocess.CalledProcessError(1, args)
        if args[:2] == ('systemctl', '--version'):
            return self.version
        if args[:4] == ('journalctl', '-n', '0', '--show-cursor'):
            return f'-- No entries --\n-- cursor: s=fake;i={len(self.calls)}'
        if args == ('systemctl', 'show', '-p', 'UnitPath', '--value'):
            return f'{tool.UNIT_DIR} {tool.LIVE_DIR.parent}'
        if args[:5] == ('systemctl', '--show-transaction', '--no-block', '--job-mode=ignore-requirements', 'start'):
            self.job += 1  # systemd enqueues the job and runs it; the start itself is recorded as ('systemctl', 'start', unit)
            self.__call__('systemctl', 'start', args[5])
            return f'Enqueued anchor job {self.job} {args[5]}/start.'
        if args[:3] == ('systemctl', 'start', '--no-block'):
            args = ('systemctl', 'start', *args[3:])
        if args[:3] == ('journalctl', '-o', 'json'):
            return self.entries(args[3:])
        if args[:2] == ('systemctl', 'cancel'):
            for state in self.states.values():
                if state.get('Job') == args[2]:
                    state['Job'] = ''
            return ''
        if args[:2] == ('systemctl', 'list-jobs'):
            unit, = self.operands(args)[0]
            job = self.states[unit].get('Job')
            return f'{job} {unit} {self.states[unit].get("JobType", "start")} waiting' if job else ''
        if args[:2] == ('systemctl', 'show'):
            (unit,), properties = self.operands(args)
            lines = []
            for prop in properties:
                if prop in ('ExecStart', 'ExecStartPre') and prop in self.exec[unit]:
                    lines += [f'{prop}={{ path={cmd.split()[0]} ; argv[]={cmd} ; ignore_errors=no ; start_time=[n/a] }}'
                              for cmd in self.exec[unit][prop]]
                elif prop == 'ExecStartPreEx' and ('ExecStartPreEx' in self.exec[unit] or 'ExecStartPre' in self.exec[unit]):
                    # systemd's resolution with flags; without an explicit one, the preflights with none
                    pairs = self.exec[unit].get('ExecStartPreEx') or [(cmd, '') for cmd in self.exec[unit]['ExecStartPre']]
                    lines += [f'{prop}={{ path={cmd.split()[0]} ; argv[]={cmd} ; flags={flags} ; start_time=[n/a] }}' for cmd, flags in pairs]
                else:
                    lines.append(f'{prop}={self.props.get((unit, prop), self.states[unit].get(prop, ""))}')
            return '\n'.join(lines)
        if args[:2] == ('ss', '-ltnH'):
            return self.listening
        if args[:2] == ('ss', '-ltnpH'):
            return self.sockets
        if args[0] == 'systemd-run' and any(arg.startswith('--property=After=') for arg in args):
            keeper = next(arg.split('=', 1)[1] for arg in args if arg.startswith('--unit='))
            self.states[keeper].update(ActiveState='active', LoadState='loaded')
            self.props[(keeper, 'ExecStart')] = f'{{ path={tool.EMPTY_ENV} ; argv[]={tool.KEEPER_COMMAND} ; ignore_errors=no }}'
            return ''
        if args[0] == 'systemd-run':
            return self.clone(args)
        if args[:2] == ('systemctl', 'reset-failed') and args[2] in (tool.UNIT, tool.ROLLBACK_UNIT):
            if not tool.unit_files(args[2])[0].exists() and self.states[args[2]].get('ActiveState') in tool.IDLE:
                self.states[args[2]].update(LoadState='not-found', ActiveState='inactive')
        if args[:2] == ('systemctl', 'list-units'):
            return self.copiers
        if args[0] == 'journalctl':
            return self.journal
        if args[0] == 'systemctl' and args[1] in ('freeze', 'thaw', 'start', 'stop'):
            change = {'freeze': ('FreezerState', 'frozen'), 'thaw': ('FreezerState', 'running'),
                      'start': ('ActiveState', 'active'), 'stop': ('ActiveState', 'inactive')}[args[1]]
            self.states[args[2]][change[0]] = change[1]
            invocation = self.props.get((args[2], 'InvocationID'), '')
            if args[1] == 'start':
                self.pid1.append({'_PID': '1', 'UNIT': args[2], 'INVOCATION_ID': invocation, 'MESSAGE_ID': tool.UNIT_STARTED,
                                  'JOB_ID': str(self.job), 'MESSAGE': f'Started {args[2]}.'})
            if args[1] == 'stop':
                if self.graceful:
                    self.journal += f'\n{len(self.calls)}.500000 host node[7]: Received SIGTERM, shutting down combined Polkaswap indexer'
                result = self.stop_result[args[2]]
                self.pid1.append({'_PID': '1', 'UNIT': args[2], 'INVOCATION_ID': invocation,
                                  'MESSAGE_ID': tool.UNIT_SUCCESS if result == 'success' else tool.UNIT_FAILURE[0],
                                  'MESSAGE': f'{args[2]}: Deactivated successfully.' if result == 'success' else f"{args[2]}: Failed with result '{result}'."})
        return ''

    def verbs(self, *names):
        return [call[:3] for call in self.calls if call[:1] == ('systemctl',) and call[1] in names]


class Rig(unittest.TestCase):
    """A temporary Pi: installed bridge drop-ins (exact 114/115, structured stand-ins), the final campaign stage."""

    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        root = self.root = Path(self.stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        self.live = root / 'etc/pi-canonical-stats-live.service.d'
        for folder in (self.live, root / 'stages', root / 'state', root / 'db', root / 'run/systemd', root / 'volatile', root / 'proc'):
            folder.mkdir(parents=True)
        patch = lambda target, name, value: self.stack.enter_context(mock.patch.object(target, name, value))
        self.fake = FakeSystemd()
        for name, value in (('LIVE_DIR', self.live), ('UNITS', root / 'etc'), ('STAGES', root / 'stages'), ('STATE', root / 'state'),
                            ('DB', root / 'db'), ('trusted', lambda path: None), ('verify_pins', self.exact_only), ('run', self.fake)):
            patch(h, name, value)
        for name, value in (('JOURNAL', root / 'state/pending.json'), ('BASE_UNIT', root / 'volatile' / h.CANARY),
                            ('CANARY_DIR', root / 'volatile' / (h.CANARY + '.d')), ('DROP', self.live / h.DATA_OVERRIDE)):
            patch(c, name, value)
        for name, value in (('UNIT_DIR', root / 'run/systemd'), ('INSPECT_VIEW', root / 'run/pi-stats-backlog-rehearsal/inspect-view'),
                            ('RECEIPTS', root / 'receipts'),
                            ('VIEW', root / 'run/pi-stats-backlog-rehearsal/installed-view'), ('PROC', root / 'proc'),
                            ('STAGES', root / 'stages'), ('STATE', root / 'state'), ('LOCK', root / 'state/controller.lock'),
                            ('PENDING', root / 'state/pending.json'), ('DB', root / 'db'), ('LIVE_DIR', self.live),
                            ('VOLATILE', root / 'volatile'), ('root_owned', lambda path: None), ('run', self.fake),
                            ('MEMINFO', root / 'meminfo'), ('host_mount_namespace', lambda: True), ('HOST_RUN', root / 'run'),
                            ('mount_points', lambda: [root / 'run']),
                            ('staged_drop', lambda runtime: STAGE / 'ops' / runtime.drop_name),
                            ('ROLLBACK_VIEW', root / 'run/pi-stats-backlog-rehearsal/rollback-view'),
                            ('OFFLINE_PINS', {name: sha(data) for name, data in HELPERS.items()}),
                            ('OFFLINE', root / 'bundle/offline-compare'),
                            ('node_digest', lambda node: {'sha256': 'c' * 64, 'uid': 0, 'mode': '0o755'}), ('ROOT_UID', os.getuid()),
                            ('DYNAMIC_UIDS', {os.getuid()}), ('journal_tail', lambda unit, limit=20000: self.fake.journal[-limit:]),
                            ('TAG', {'run': 'none'}), ('BOOT_ID', root / 'boot_id')):
            patch(tool, name, value)
        for name, data in HELPERS.items():
            (tool.OFFLINE / name).parent.mkdir(parents=True, exist_ok=True)
            (tool.OFFLINE / name).write_bytes(data)
        tool.LOCK.touch()
        real_load = h.load
        patch(h, 'load', lambda path: real_load(path) if Path(path).exists() else {})
        # Reviewed preflight programs are read at their host paths, mapped into this temporary host.
        self.host = root / 'host'
        real_program = tool.preflight_program
        patch(tool, 'preflight_program', lambda path, pin: real_program(self.host / str(path).lstrip('/'), pin))
        # The service's EnvironmentFiles normally live at absolute Pi paths. Read their
        # declarations through the same parser, under the rig's host directory.
        env_names = tool.environment_file_names
        for path, key in {
                'worker-v3-cache2/live.env': 'SORA_RECOVERY_POLICY_FILE',
                'burn-activity-20261109/ops/prefix.env': 'PUBLIC_BURN_PREFIX_PATH',
                'burn-history-20261109/ops/history.env': 'PUBLIC_BURN_HISTORY_PATH',
                'closed-vaults-r2-20261109/ops/vaults.env': 'CLOSED_VAULT_HISTORY_FILE',
                'activity-coverage-20261109/ops/activity.env': 'STATS_ACTIVITY_COVERAGE_FILE',
                'historical-tonswap-20261109/ops/campaign.env': 'PUBLIC_TONSWAP_CAMPAIGN_PATH'}.items():
            target = self.host / str(tool.BASE / path).lstrip('/')
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(f'{key}=/srv/fixture.json\n{key.rsplit("_", 1)[0]}_SHA256={"a" * 64}\n')
        patch(tool, 'environment_file_names', lambda path: env_names(str(self.host / path.lstrip('/')))
              if Path(path).is_relative_to(tool.BASE) else env_names(path))
        self.fchown = patch(tool.os, 'fchown', mock.Mock())  # root's ownership changes are recorded, not made
        self.pinned = []
        (root / 'etc' / h.LIVE).write_bytes(BASE_UNIT)
        self.fake.props.update({(h.LIVE, key): value for key, value in BASE_EDGES.items()})
        for name in sorted({name for value in BASE_EDGES.values() for name in value.split()}):
            self.fake.states[name].update(ActiveState='active', LoadState='loaded')
        for name in h.runtime_drop_pins(h.BRIDGE_RUNTIME):
            (self.live / name).write_bytes(REPO_DROPS[name].read_bytes() if name in REPO_DROPS else standins.dropin(h, name))
        # Pi's nine 9 November drop-ins and the programs they run, byte for byte (28 November diagnostic).
        for entry in PRODUCTION_RECORD['entries']:
            (self.live / entry['source']).write_bytes((PRODUCTION / 'dropins' / entry['source']).read_bytes())
            self.place_program(entry['program'], production_program(entry).read_bytes())
        self.pin, files = standins.campaign_stage(h)
        patch(h, 'FINAL_CAMPAIGN_PIN', self.pin)
        self.stage = c.pinpath(self.pin)
        self.stage.mkdir()
        for name, data in files.items():
            (self.stage / name).write_bytes(data)
        (self.live / h.DATA_OVERRIDE).write_bytes(c.override(self.pin))
        # What systemd resolves for the live unit: the drop-ins' preflights in name order (the base unit's own first).
        self.fake.exec[h.LIVE]['ExecStartPre'] = [cmd for path in [root / 'etc' / h.LIVE, *sorted(self.live.iterdir())]
                                                  for cmd in tool.exec_lines(path.read_bytes())]
        (root / 'state/controller.lock').write_bytes(b'')
        (root / 'meminfo').write_text('MemTotal:       67108864 kB\nMemAvailable:   33554432 kB\n')
        (root / 'boot_id').write_text(BOOT + '\n')
        manifest, runs = standins.kasumi_generation(h.DB_ID)
        (root / 'db/MANIFEST').write_bytes(manifest)
        for name, data in runs.items():
            (root / 'db' / name).write_bytes(data)

    def seed_run(self, run_id):
        """Reserve the receipt directory of a fixture journal just as start does under the controller lock."""
        tool.ensure_receipts()
        folder = tool.RECEIPTS / 'runs' / run_id
        folder.mkdir(mode=0o750)
        return {'runIdentity': tool.identity(folder), 'stage': tool.stage_proof(self.pin), 'retainedOutputs': {}}

    def install_controller_fixture(self):
        import install
        code = self.root / 'installed-controller'
        code.mkdir()
        self.stack.enter_context(mock.patch.object(tool, 'CODE', code))
        for name in install.NAMES:
            (code / name).write_bytes((ROOT / 'ops/campaign-prefix' / name).read_bytes())
        (code / 'ARTIFACTS.sha256').write_text(''.join(f'{sha((code / n).read_bytes())}  {n}\n' for n in sorted(install.NAMES)))
        return code

    def place_program(self, program, data):
        """A preflight program at its host path in the temporary host."""
        target = self.host / program.lstrip('/')
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        os.chmod(target, 0o644)
        return target

    def exact_only(self, paths, limit=64 << 20):
        """Verify the drop-ins this repository holds byte for byte; skip every host-only pin."""
        for path, pin in paths:
            if Path(path).name in EXACT and Path(path).exists():
                self.assertLessEqual(len(Path(path).read_bytes()), limit)
                if sha(Path(path).read_bytes()) != pin:
                    raise ValueError('unexpected runtime file: ' + str(path))
                self.pinned.append(str(path))

    def byte_checks(self):
        return {name: self.stack.enter_context(mock.patch.object(h, name)) for name in BYTE_CHECKS}

    def view_files(self):
        self.byte_checks()
        with tool.as_installed():
            return tool.private_files(self.pin, tool.backlog_runtime())


class InventoryTests(unittest.TestCase):
    def test_mountinfo_decodes_single_backslash_octal_escapes(self):
        raw = br'144 89 0:40 / /run/a\040b\134c rw - tmpfs tmpfs rw' + b'\n'
        with mock.patch.object(Path, 'read_bytes', return_value=raw):
            self.assertEqual(tool.mount_points(), [Path('/run/a b\\c')])

    def test_expected_inventory_is_the_backlog_controller_of_this_branch(self):
        import install
        listing = ''.join(f'{sha((ROOT / "ops/campaign-prefix" / n).read_bytes())}  {n}\n' for n in sorted(install.NAMES)).encode()
        self.assertEqual(sha(listing), tool.CONTROLLER_INVENTORY)
        self.assertEqual(tool.DATABASE_ID, h.DB_ID)
        tool.agrees(h, c)  # every mirrored path is the controller's own

    def test_inventory_refuses_another_release_or_a_changed_file(self):
        import install
        with tempfile.TemporaryDirectory() as work:
            code = Path(work)
            for name in install.NAMES:
                (code / name).write_bytes((ROOT / 'ops/campaign-prefix' / name).read_bytes())
            listing = ''.join(f'{sha((code / n).read_bytes())}  {n}\n' for n in sorted(install.NAMES))
            (code / 'ARTIFACTS.sha256').write_text(listing)
            self.assertIn('host.py', tool.verify_inventory(code, trust=False))
            with self.assertRaisesRegex(ValueError, 'untrusted path'):
                tool.verify_inventory(code)  # a workstation temporary directory is not root-owned
            (code / 'host.py').write_bytes((code / 'host.py').read_bytes() + b'\n')
            with self.assertRaisesRegex(ValueError, 'differs from its inventory: host.py'):
                tool.verify_inventory(code, trust=False)
            (code / 'ARTIFACTS.sha256').write_text(listing.replace(listing.split('  ')[0], 'f' * 64, 1))
            with self.assertRaisesRegex(ValueError, 'install the backlog controller first'):
                tool.verify_inventory(code, trust=False)

    def test_controller_modules_are_imported_from_the_verified_release_only(self):
        import install
        with tempfile.TemporaryDirectory() as work:
            code = Path(work) / 'release'
            code.mkdir()
            for name in install.NAMES:
                (code / name).write_bytes((ROOT / 'ops/campaign-prefix' / name).read_bytes())
            (code / 'ARTIFACTS.sha256').write_text(''.join(f'{sha((code / n).read_bytes())}  {n}\n' for n in sorted(install.NAMES)))
            script = ('import importlib.util,sys;from pathlib import Path;'
                      f'spec=importlib.util.spec_from_file_location("t",{str(ROOT / "ops/stats-backlog/private-rehearsal.py")!r});'
                      't=importlib.util.module_from_spec(spec);spec.loader.exec_module(t);'
                      f't.load_controller(Path({str(code)!r}),trust=False);print(t.h.__file__,t.c.__file__,t.h.BACKLOG_RUNTIME.drop_name)')
            # Python normally accepts this unchecked cache even when its source changes.
            # Trusted controller code must execute only the buffers verified from ARTIFACTS.
            cache = Path(importlib.util.cache_from_source(str(code / 'host.py')))
            stand_in = code / 'benign-test-input.py'
            stand_in.write_text('unrelated_test_value = 1\n')
            py_compile.compile(str(stand_in), cfile=str(cache), doraise=True,
                               invalidation_mode=py_compile.PycInvalidationMode.UNCHECKED_HASH)
            out = subprocess.run([sys.executable, '-I', '-B', '-c', script], capture_output=True, text=True, check=True).stdout.split()
            self.assertEqual(out, [str(code / 'host.py'), str(code / 'controller.py'), 'zz-116-stats-backlog.conf'])
            (code / 'clone.py').write_bytes(b'# changed\n')
            failed = subprocess.run([sys.executable, '-I', '-B', '-c', script], capture_output=True, text=True)
            self.assertNotEqual(failed.returncode, 0)
            self.assertIn('differs from its inventory: clone.py', failed.stderr)


class AsInstalledTests(Rig):
    def test_view_holds_the_installed_drop_ins_plus_the_staged_layer_and_is_always_removed(self):
        installed = sorted(p.name for p in self.live.iterdir())
        with tool.as_installed() as view:
            self.assertIs(h.LIVE_DIR, view)
            self.assertEqual(sorted(p.name for p in view.iterdir()), sorted([*installed, 'zz-116-stats-backlog.conf']))
            self.assertEqual((view / 'zz-116-stats-backlog.conf').read_bytes(), (STAGE / 'ops/zz-116-stats-backlog.conf').read_bytes())
            for name in installed:
                self.assertEqual((view / name).read_bytes(), (self.live / name).read_bytes())
        self.assertIs(h.LIVE_DIR, self.live)
        self.assertFalse(view.exists())
        self.assertEqual(sorted(p.name for p in self.live.iterdir()), installed)
        with self.assertRaisesRegex(RuntimeError, 'inside'):
            with tool.as_installed() as view:
                raise RuntimeError('inside')
        self.assertIs(h.LIVE_DIR, self.live)
        self.assertFalse(view.exists())

    def test_view_selects_the_backlog_layer_while_the_installed_selection_stays_the_bridge_layer(self):
        checks = self.byte_checks()
        self.assertIs(h.verified_runtime(), h.BRIDGE_RUNTIME)
        with tool.as_installed():
            self.assertIs(tool.backlog_runtime(), h.BACKLOG_RUNTIME)
        checks['verify_backlog_release'].assert_called_once_with(h.BRIDGE_RUNTIME, h.BACKLOG_RUNTIME)
        self.assertIs(h.verified_runtime(), h.BRIDGE_RUNTIME)
        self.assertIn(str(self.live / 'zz-115-bridge-history.conf'), self.pinned)
        self.assertTrue(any(p.endswith('/zz-116-stats-backlog.conf') and str(self.live) not in p for p in self.pinned))

    def test_an_installed_or_changed_layer_is_refused(self):
        (self.live / 'zz-116-stats-backlog.conf').write_bytes((STAGE / 'ops/zz-116-stats-backlog.conf').read_bytes())
        with self.assertRaisesRegex(ValueError, 'already installed'):
            with tool.as_installed():
                pass
        (self.live / 'zz-116-stats-backlog.conf').unlink()
        changed = self.root / 'zz-116-stats-backlog.conf'
        changed.write_bytes((STAGE / 'ops/zz-116-stats-backlog.conf').read_bytes().replace(b'=64 ', b'=65 '))
        with mock.patch.object(tool, 'staged_drop', lambda runtime: changed), self.assertRaisesRegex(ValueError, 'unexpected runtime file'):
            with tool.as_installed():
                pass
        self.assertIs(h.LIVE_DIR, self.live)

    def test_a_view_that_does_not_select_the_layer_is_refused(self):
        with mock.patch.object(h, 'verified_runtime', return_value=h.BRIDGE_RUNTIME), self.assertRaisesRegex(ValueError, 'does not select'):
            with tool.as_installed():
                tool.backlog_runtime()


class PrivateUnitTests(Rig):
    def test_private_unit_is_the_controller_canary_after_activation_with_only_name_ports_listeners_and_view_added(self):
        """The same controller functions, run on the drop-ins as they will be once zz-116 is copied in."""
        self.byte_checks()
        actual = self.view_files()
        activated = self.root / 'activated'
        activated.mkdir()
        for path in self.live.iterdir():
            (activated / path.name).write_bytes(path.read_bytes())
        (activated / 'zz-116-stats-backlog.conf').write_bytes((STAGE / 'ops/zz-116-stats-backlog.conf').read_bytes())
        with mock.patch.object(h, 'LIVE_DIR', activated):
            self.assertIs(h.verified_runtime(), h.BACKLOG_RUNTIME)
            canary = {name: c.private_drop(name, h.BACKLOG_RUNTIME, self.pin) for name in h.runtime_drop_pins(h.BACKLOG_RUNTIME)}
            canary[h.DATA_OVERRIDE] = c.override(self.pin, True)
            canary_launch = c.private_launch(h.BACKLOG_RUNTIME, self.pin).decode()
        base, drops = tool.unit_files()
        self.assertEqual(set(actual), {base, *(drops / n for n in canary), drops / tool.LAUNCH})
        self.assertEqual(actual[base], (self.root / 'etc' / h.LIVE).read_bytes())
        for name, data in canary.items():
            self.assertEqual(actual[drops / name], data, name)
        expected = (canary_launch.replace(' PORT=4040 ', ' PORT=4041 ')
                    .replace(' WORKER_METRICS_PORT=9470 ', ' WORKER_METRICS_PORT=9471 HOST=127.0.0.1 WORKER_METRICS_HOST=127.0.0.1 ')
                    .replace('\nExecStart=\n', f'\nBindReadOnlyPaths={tool.VIEW}:{tool.LIVE_DIR}\nOOMScoreAdjust=1000\n'
                             f'MemoryMax={7 << 30}\nCPUWeight=20\nIOWeight=20\nSendSIGKILL=yes\nTimeoutStopSec=165\nExecStart=\n'))
        self.assertNotEqual(expected, canary_launch)
        launch = actual[drops / tool.LAUNCH].decode()
        self.assertEqual(launch, expected)
        self.assertIn(f'Restart=no\nBindPaths={self.stage}/canary/live:{h.DB}\n', launch)
        self.assertEqual(launch.count('CHAIN_STATS_BACKLOG_THRESHOLD_BLOCKS=64 /opt/node-v24.22.2-linux-x64/bin/node '), 1)
        self.assertIn('--chdir=/srv/services/pi-stats-recovery-20261107/stats-backlog-20261125/release ', launch)
        self.assertNotIn('4039', launch)
        self.assertNotIn('9469', launch)
        self.assertEqual(actual[drops / 'zz-116-stats-backlog.conf'], (STAGE / 'ops/zz-116-stats-backlog.conf').read_bytes())
        merged = b''.join(actual[drops / n] for n in canary).decode()
        self.assertEqual(merged.count(f' campaign-private {self.pin}\n'), 6)
        self.assertEqual(merged.count(f'/controller.py incoming-private {self.pin} '), 3)
        # The only production preflights left are the nine reviewed ones, exactly as Pi holds them.
        self.assertEqual([line for line in merged.splitlines() if line.endswith(' production')],
                         ['ExecStartPre=' + entry['directive'] for entry in PRODUCTION_RECORD['entries']])
        self.assertFalse((self.live / 'zz-116-stats-backlog.conf').exists())

    def test_launcher_must_have_the_canary_ports_and_no_listener_host(self):
        self.byte_checks()
        for text in ('ExecStart=/usr/bin/env PORT=4039 x\n',
                     '[Service]\nRestart=no\nBindPaths=a:b\nExecStart=\nExecStart=/usr/bin/env PORT=4040 WORKER_METRICS_PORT=9470 HOST=0.0.0.0 x\n'):
            with self.subTest(text), tool.as_installed(), mock.patch.object(c, 'private_launch', return_value=text.encode()):
                with self.assertRaisesRegex(ValueError, 'unexpected private launcher'):
                    tool.launch(h.BACKLOG_RUNTIME, self.pin)


class PreconditionTests(Rig):
    def test_dependency_directories_in_all_manager_paths_prevent_start_and_final_absence(self):
        for folder, unit, suffix in ((tool.UNIT_DIR, tool.UNIT, '.wants'), (tool.LIVE_DIR.parent, tool.ROLLBACK_UNIT, '.requires'),
                                     (tool.LIVE_DIR.parent, tool.COPIER_PREFIX + 'next.service', '.upholds')):
            path = folder / (unit + suffix)
            path.mkdir()
            (path / tool.ADMISSION).symlink_to('/nonexistent-admission')
            for read in (lambda: tool.rehearsal_absent(self.stage), tool.absence):
                with self.subTest(directory=path, read=read), self.assertRaisesRegex(ValueError, 'unexpected rehearsal dependency directory'):
                    read()
            (path / tool.ADMISSION).unlink()
            path.rmdir()

    def setUp(self):
        super().setUp()
        self.byte_checks()
        self.stack.enter_context(mock.patch.object(h, 'checked_host'))
        self.stack.enter_context(mock.patch.object(h, 'worker_identity', return_value=4242))
        self.stack.enter_context(mock.patch.object(tool, 'disk', return_value={'freeBytes': 1}))

    def test_check_reports_the_private_unit_without_writing_anything(self):
        report = tool.check()
        self.assertEqual((report['installedSelection'], report['asInstalledSelection']), ('zz-115-bridge-history.conf', 'zz-116-stats-backlog.conf'))
        self.assertEqual(report['campaignPin'], self.pin)
        self.assertEqual(report['ports'], {'api': 4041, 'metrics': 9471, 'host': '127.0.0.1'})
        self.assertEqual(report['memoryAvailable'], 32 << 30)
        self.assertIn('OnFailure', report['inheritedDirectives'])
        # One listing covers the clone copier and every other transient unit or rollback unit of a run.
        self.assertTrue(tool.COPIER_PREFIX.startswith(tool.TRANSIENT_PREFIX) and tool.ROLLBACK_UNIT.startswith(tool.TRANSIENT_PREFIX))
        self.assertIn(('systemctl', 'list-units', '--all', '--plain', '--no-legend', tool.TRANSIENT_PREFIX + '*'), self.fake.calls)
        self.assertIn('zz-116-stats-backlog.conf', report['asInstalledDropIns'])
        self.assertIn(' PORT=4041 ', ' ' + report['launcher'] + ' ')
        self.assertFalse(tool.UNIT_DIR.joinpath(tool.UNIT).exists())
        self.assertFalse((self.stage / 'canary').exists())
        self.assertFalse(tool.RECEIPTS.exists())
        self.assertFalse(tool.VIEW.exists())
        self.assertEqual(sorted(p.name for p in (self.root / 'run').iterdir()), ['systemd'])

    def test_inspection_refuses_changed_hooks_before_opening_its_view(self):
        reviewed = {'startupHooksComplete': True, 'resolved': '/python', 'sha256': 'a' * 64, 'startupHooks': []}
        with mock.patch.object(tool, 'interpreter_report', side_effect=[reviewed, {**reviewed, 'sha256': 'b' * 64}]), \
                mock.patch.object(tool, 'as_installed') as view, self.assertRaisesRegex(ValueError, 'not the reviewed'):
            tool.check(tool.hooks_digest(reviewed))
        view.assert_not_called()
        self.assertFalse(tool.RECEIPTS.exists())

    def test_refuses_while_the_controller_is_not_idle(self):
        cases = {
            'pending': lambda: tool.PENDING.write_text('{}'),
            'canary files': lambda: (tool.VOLATILE / h.CANARY).write_text(''),
            h.CANARY: lambda: self.fake.states[h.CANARY].update(ActiveState='active'),
            tool.ADMISSION: lambda: self.fake.states[tool.ADMISSION].update(ActiveState='activating'),
            tool.TIMER: lambda: self.fake.states[tool.TIMER].update(ActiveState='active'),
        }
        for label, make in cases.items():
            with self.subTest(label):
                make()
                with self.assertRaises(ValueError):
                    tool.check()
                tool.PENDING.unlink(missing_ok=True)
                (tool.VOLATILE / h.CANARY).unlink(missing_ok=True)
                self.fake.states.clear()
        tool.check()

    def test_refuses_an_existing_rehearsal_clone_listener_view_copier_or_selection(self):
        (self.stage / 'canary').mkdir()
        with self.assertRaisesRegex(ValueError, 'another private clone'):
            tool.check()
        (self.stage / 'canary').rmdir()
        self.fake.listening = 'LISTEN 0 511 127.0.0.1:4041 0.0.0.0:*'
        with self.assertRaisesRegex(ValueError, 'ports 4041/9471 are in use'):
            tool.check()
        self.fake.listening = ''
        self.fake.states[tool.UNIT].update(LoadState='loaded')
        with self.assertRaisesRegex(ValueError, 'still loaded'):
            tool.check()
        self.fake.states.clear()
        self.fake.copiers = 'pi-stats-backlog-rehearsal-clone-20261126T000000Z.service loaded active running'
        with self.assertRaisesRegex(ValueError, 'copier is still loaded'):
            tool.check()
        self.fake.copiers = ''
        tool.VIEW.mkdir(parents=True)
        with self.assertRaisesRegex(ValueError, 'view files exist'):
            tool.check()
        tool.VIEW.rmdir()
        tool.RECEIPTS.mkdir()
        (tool.RECEIPTS / 'active.json').write_text('{}')
        with self.assertRaisesRegex(ValueError, 'recorded as active'):
            tool.check()
        (tool.RECEIPTS / 'active.json').unlink()
        with mock.patch.object(h, 'verified_runtime', return_value=h.WITNESS_RUNTIME), self.assertRaisesRegex(ValueError, 'not the bridge layer'):
            tool.check()
        with mock.patch.object(h, 'FINAL_CAMPAIGN_PIN', 'e' * 64), self.assertRaisesRegex(ValueError, 'not the final admitted campaign'):
            tool.check()

    def test_a_second_writer_needs_its_memory_cap_available(self):
        (self.root / 'meminfo').write_text('MemAvailable:    7340032 kB\n')
        with self.assertRaisesRegex(ValueError, 'insufficient memory for a second writer'):
            tool.check()

    def test_disk_floor_is_the_controllers_plus_the_reference(self):
        """Start needs the controller's floor for its clone, max(16 GiB, twice the database), plus one more database for
        the reference copy the run makes later."""
        real = module('private_rehearsal_disk', ROOT / 'ops/stats-backlog/private-rehearsal.py')  # disk() is patched in this class
        real.bind(h, c)
        used = real.database_bytes(h.DB)
        self.assertGreater(used, 0)
        usage = mock.Mock(free=(16 << 30) + used)
        with mock.patch.object(real.shutil, 'disk_usage', return_value=usage), self.assertRaisesRegex(ValueError, 'insufficient space'):
            real.disk(self.stage)
        usage.free = (16 << 30) + used + 1
        with mock.patch.object(real.shutil, 'disk_usage', return_value=usage):
            self.assertEqual(real.disk(self.stage)['floorBytes'], (16 << 30) + used)
        with mock.patch.object(real, 'database_bytes', return_value=10 << 30), \
                mock.patch.object(real.shutil, 'disk_usage', return_value=mock.Mock(free=30 << 30)), self.assertRaisesRegex(ValueError, 'insufficient space'):
            real.disk(self.stage)  # 2 x 10 GiB + 10 GiB

    def test_the_controller_lock_is_taken_before_the_controller_is_loaded(self):
        with tool.LOCK.open('a') as other:
            fcntl.flock(other.fileno(), fcntl.LOCK_EX)
            with mock.patch.object(tool.os, 'geteuid', return_value=0), mock.patch.object(tool, 'load_controller') as loaded, \
                    mock.patch.object(sys, 'flags', mock.Mock(no_site=True, isolated=True)):
                for command in ('start', 'cleanup'):
                    with self.subTest(command), self.assertRaisesRegex(ValueError, 'controller lock is held'):
                        tool.main([command, *(['--startup-hooks-sha256', 'a' * 64] if command in ('start', 'rollback') else [])])
                loaded.assert_not_called()
        self.assertFalse(tool.RECEIPTS.exists())

    def test_owned_cleanup_and_stop_wait_out_the_controller_plan_lock(self):
        for command, action in (('cleanup', 'cleanup'), ('stop', 'stop_only')):
            with self.subTest(command=command), tool.LOCK.open('rb') as other:
                fcntl.flock(other, fcntl.LOCK_SH)
                released = threading.Event()
                def unlock():
                    released.set()
                    fcntl.flock(other, fcntl.LOCK_UN)
                release = threading.Timer(0.1, unlock)
                release.start()
                try:
                    with mock.patch.object(tool.os, 'geteuid', return_value=0), mock.patch('builtins.print'), \
                            mock.patch.object(sys, 'flags', mock.Mock(no_site=True, isolated=True)), \
                            mock.patch.object(tool, action, side_effect=lambda: self.assertTrue(released.is_set()) or {'unresolved': {}}) as called:
                        tool.main(['--owner', 'a' * 32, command])
                        called.assert_called_once()
                finally:
                    release.join()


class EffectiveRig(Rig):
    """The private unit as systemd would load it, from the files the tool generates."""

    def setUp(self):
        super().setUp()
        self.load()

    def load(self):
        self.files = self.view_files()
        base, drops = tool.unit_files()
        # Installed as start installs them: the admission is checked against the bytes on disk.
        if drops.exists():
            for path in drops.iterdir():
                path.unlink()
        drops.mkdir(parents=True, exist_ok=True)
        for path, data in self.files.items():
            path.write_bytes(data)
        live_drops = [self.root / 'etc' / h.LIVE, *sorted(self.live.iterdir())]
        self.live_pre = [cmd for path in live_drops for cmd in tool.exec_lines(path.read_bytes())]
        self.private_pre = [cmd for path in [base, *sorted(p for p in self.files if p.parent == drops)]
                            for cmd in tool.exec_lines(self.files[path])]
        unit = tool.UNIT
        self.fake.states[unit].update(LoadState='loaded')
        self.fake.props.update({(unit, 'FragmentPath'): str(base), (unit, 'DropInPaths'): ' '.join(str(p) for p in self.files if p.parent == drops),
                                (unit, 'User'): 'pi-indexer', (h.LIVE, 'User'): 'pi-indexer', (unit, 'Restart'): 'no',
                                (unit, 'BindPaths'): f'{self.stage}/canary/live:{h.DB}:rbind', (unit, 'RuntimeDirectory'): '',
                                (unit, 'BindReadOnlyPaths'): f'{tool.VIEW}:{tool.LIVE_DIR}:rbind'})
        self.fake.props.update({(unit, key): value for key, value in {**tool.RESOURCES, **tool.STOPPING_SHOWN, **BASE_EDGES}.items()})
        self.fake.exec[unit] = {'ExecStart': [tool.launch_command(self.files)], 'ExecStartPre': self.private_pre}
        self.fake.exec[h.LIVE] = {'ExecStartPre': self.live_pre}

    def verify(self):
        with tool.as_installed():
            return tool.verify_effective(self.pin, self.files)


class EffectiveUnitTests(EffectiveRig):
    def test_loaded_activation_and_stop_propagation_are_refused_before_either_writer_submission(self):
        for unit in (tool.UNIT, tool.ROLLBACK_UNIT):
            for prop in ('Wants', 'Requires', 'OnFailure', 'OnSuccessOf', 'Conflicts', 'BoundBy', 'PropagatesStopTo', 'RequiredBy', 'Upholds'):
                with self.subTest(unit=unit, prop=prop), mock.patch.dict(self.fake.props, {(unit, prop): tool.ADMISSION}):
                    with self.assertRaisesRegex(ValueError, 'unreviewed effective dependency'):
                        tool.start_monitored(unit, lambda: True, {}, {})
                    if unit == tool.UNIT:
                        with self.assertRaisesRegex(ValueError, 'unreviewed effective dependency'):
                            self.verify()
        self.assertFalse(self.fake.verbs('start', '--show-transaction'))

    def test_even_an_allowed_start_dependency_must_already_be_active_and_job_free(self):
        node = 'network.target'
        self.fake.props[tool.UNIT, 'Wants'] = node
        with self.assertRaisesRegex(ValueError, 'not already active'):
            self.verify()
        self.fake.states[node].update(ActiveState='active', Job='80')
        with self.assertRaisesRegex(ValueError, 'not already active'):
            self.verify()
        del self.fake.states[node]['Job']
        self.assertEqual(self.verify()['dependencies']['Wants'], node)

    def test_accepts_exactly_the_private_unit_in_order(self):
        result = self.verify()
        self.assertEqual(len(result['replacedProductionPreflights']), 10)
        self.assertEqual(self.private_pre[-1], f'/usr/bin/sha256sum --strict --status -c {h.BACKLOG_RUNTIME.app}/ops/backlog.sha256')

    def test_an_unrewritten_production_preflight_is_refused_unless_reviewed_exactly(self):
        """As on Pi (the db0958ae start): an inherited unit file whose production preflight the controller's
        private_drop() leaves unchanged. It is refused by name, unless that exact command from that unit file, with its
        pinned bytes, is in the reviewed allowance."""
        program = '/srv/services/pi-stats-recovery-20261107/kasumi-20261109/rollout/check.py'
        line = f'/usr/bin/python3 -I {program} {"d" * 64} production'
        drop = self.live / '95-kasumi.conf'
        drop.write_bytes(drop.read_bytes() + f'ExecStartPre={line}\n'.encode())
        self.place_program(program, b'print("reviewed")\n')
        self.load()
        with self.assertRaisesRegex(ValueError, 'a production preflight remains in the private unit: ' + re.escape(tool.brief_command(line))):
            self.verify()
        source = tool.unit_files()[1] / '95-kasumi.conf'
        reviewed = {'source': '95-kasumi.conf', 'sha256': sha(self.files[source]), 'directive': line, 'program': program,
                    'programSha256': sha(b'print("reviewed")\n'), 'checks': 'test'}
        with mock.patch.dict(tool.PRIVATE_SAFE_PRODUCTION, {line: reviewed}):
            self.verify()
        for label, change, refusal in (('other bytes', {'sha256': 'f' * 64}, 'not in its pinned unit file'),
                                       ('another unit file', {'source': '96-public-burn.conf'}, 'not in its pinned unit file'),
                                       # a privileged (+, !, !!) or error-ignoring (-) preflight is never admitted, even reviewed
                                       ('other execution flags', {'directive': '+' + line}, 'carries an execution flag'),
                                       ('another program', {'programSha256': 'f' * 64}, 'does not run its reviewed program')):
            with self.subTest(label), mock.patch.dict(tool.PRIVATE_SAFE_PRODUCTION, {line: {**reviewed, **change}}), \
                    self.assertRaisesRegex(ValueError, refusal):
                self.verify()
        self.assertNotIn(line, tool.PRIVATE_SAFE_PRODUCTION)  # nothing else is admitted until a reviewed entry is added
        # check reports it, and refuses it, before anything is copied.
        with self.assertRaisesRegex(ValueError, 'a production preflight remains in the private unit: ' + re.escape(tool.brief_command(line))):
            tool.production_preflights(self.files)
        with mock.patch.dict(tool.PRIVATE_SAFE_PRODUCTION, {line: reviewed}):
            self.assertEqual([row for row in tool.production_preflights(self.files) if row['command'] == line],
                             [{'command': line, 'source': str(source), 'directive': line, 'admitted': True, 'sourceSha256': reviewed['sha256'],
                               'program': program, 'programSha256': reviewed['programSha256']}])
        # A later drop-in that resets ExecStartPre= and repeats the command changes its origin: refused.
        later = tool.unit_files()[1] / 'zz-200-later.conf'
        files = {**self.files, later: f'[Service]\nExecStartPre=\nExecStartPre={line}\n'.encode()}
        with mock.patch.dict(tool.PRIVATE_SAFE_PRODUCTION, {line: reviewed}), self.assertRaisesRegex(ValueError, 'not in its pinned unit file'):
            tool.production_preflights(files)

    def test_the_parsed_preflights_must_be_systemds_own_resolution_flags_included(self):
        self.verify()
        pairs = [(cmd, '') for cmd in self.private_pre]
        pairs[0] = (pairs[0][0], 'privileged')  # systemd applies a flag the parser did not read
        self.fake.exec[tool.UNIT]['ExecStartPreEx'] = pairs
        with self.assertRaisesRegex(ValueError, 'flags included'):
            self.verify()

    def test_unit_files_are_parsed_as_systemd_reads_them(self):
        data = (b'[Service]\n# ExecStartPre=/bin/commented production\nExecStartPre = /usr/bin/python3 \\\n  -I /x/preflight.py production\n'
                b'ExecStartPre=\nExecStartPre=+/usr/bin/true\n')
        base, drops = tool.unit_files()
        files = {base: b'[Service]\nExecStartPre=/usr/bin/false\n', drops / '10-a.conf': data}
        self.assertEqual([(argv, path.name, value) for argv, path, value in tool.effective_preflights(files, tool.UNIT)],
                         [('/usr/bin/true', '10-a.conf', '+/usr/bin/true')])  # the reset drops the earlier ones; the flag is kept
        files[drops / '10-a.conf'] = data.replace(b'ExecStartPre=\nExecStartPre=+/usr/bin/true\n', b'')
        self.assertEqual([argv for argv, _, _ in tool.effective_preflights(files, tool.UNIT)],
                         ['/usr/bin/false', '/usr/bin/python3 -I /x/preflight.py production'])
        # Named by its executable and script, its other arguments by count and digest.
        with self.assertRaisesRegex(ValueError, r'remains in the private unit: /usr/bin/python3 -I /x/preflight.py <1 more arguments, sha256 [0-9a-f]{16}\\u2026> .from .*10-a.conf'):
            tool.production_preflights(files)
        with self.assertRaisesRegex(ValueError, 'origins are ambiguous'):
            tool.production_preflights(files, expected=['/usr/bin/false'])
        # Only [Service] lines count: an ExecStartPre= under [Unit] or [Install] is ignored by systemd, and so here.
        other = (b'[Unit]\nExecStartPre=+/x/preflight.py production\n[Service]\nExecStartPre=/x/preflight.py \\\n'
                 b'# a comment inside the continuation is skipped\n  production\n[Install]\nExecStartPre=/x/ignored\n')
        # systemd replaces the backslash with a space and appends the next raw line as it is, leading blanks included.
        self.assertEqual(tool.unit_lines(other), ['ExecStartPre=/x/preflight.py    production'])
        # Continuation by backslash parity on the raw line: an escaped backslash, or one followed by a blank, ends it.
        parity = (b'[Service]\nExecStartPre=/x/a production \\\\\nExecStartPre=+/x/b production\n'
                  b'ExecStartPre=/x/c \\ \nExecStartPre=/x/d\n')
        self.assertEqual(tool.unit_lines(parity), ['ExecStartPre=/x/a production \\\\', 'ExecStartPre=+/x/b production',
                                                   'ExecStartPre=/x/c \\', 'ExecStartPre=/x/d'])
        self.assertEqual(tool.directive_flags('-+/x'), frozenset({'ignore-failure', 'privileged'}))
        self.assertEqual(tool.directive_flags('!!@/x'), frozenset({'ambient'}))
        self.assertEqual(tool.directive_flags('/x'), frozenset())
        # A byte-order mark is dropped from the first non-comment line that starts with one, as systemd does.
        self.assertEqual(tool.unit_lines(b'\xef\xbb\xbf[Service]\nExecStartPre=/x production\n'), ['ExecStartPre=/x production'])
        self.assertEqual(tool.unit_lines(b'# note\n\xef\xbb\xbf[Service]\nExecStartPre=/x production\n'), ['ExecStartPre=/x production'])
        # Every unresolved production preflight is reported together.
        two = {base: b'[Service]\nExecStartPre=/x/one production\nExecStartPre=/x/two production\n'}
        with self.assertRaisesRegex(ValueError, '/x/one <1 more arguments.*; a production preflight remains in the private unit: /x/two <1 more arguments'):
            tool.production_preflights(two)
        self.assertEqual(tool.unit_lines(other, 'Unit'), ['ExecStartPre=+/x/preflight.py production'])
        self.assertEqual([argv for argv, _, _ in tool.effective_preflights({base: other}, tool.UNIT)], ['/x/preflight.py production'])

    def test_refuses_every_deviation(self):
        unit = tool.UNIT
        cases = {
            'fragment': ((unit, 'FragmentPath'), str(self.root / 'other.service')),
            'drop-in selection': ((unit, 'DropInPaths'), self.fake.props[(unit, 'DropInPaths')] + ' /etc/systemd/system/service.d/x.conf'),
            'user': ((unit, 'User'), 'root'),
            'restart': ((unit, 'Restart'), 'on-failure'),
            'runtime directory': ((unit, 'RuntimeDirectory'), 'pi-canonical-stats-live'),
            'bind mount': ((unit, 'BindPaths'), f'{self.stage}/canary/other:{h.DB}:rbind'),
            'view': ((unit, 'BindReadOnlyPaths'), ''),
            'OOM score': ((unit, 'OOMScoreAdjust'), '0'),
            'memory cap': ((unit, 'MemoryMax'), 'infinity'),
            'no kill': ((unit, 'SendSIGKILL'), 'no'),
            'endless stop': ((unit, 'TimeoutStopUSec'), 'infinity'),
            'stop failure mode': ((unit, 'TimeoutStopFailureMode'), 'abort'),
        }
        for label, (key, value) in cases.items():
            with self.subTest(label):
                saved = self.fake.props[key]
                self.fake.props[key] = value
                with self.assertRaises(ValueError):
                    self.verify()
                self.fake.props[key] = saved
        private = [i for i, cmd in enumerate(self.private_pre) if cmd.endswith(f' campaign-private {self.pin}')]
        duplicated = list(self.private_pre)
        duplicated[private[1]] = duplicated[private[0]]
        production = next(i for i, cmd in enumerate(self.live_pre) if cmd.endswith(' production') and 'controller.py' not in cmd and
                          cmd not in tool.PRIVATE_SAFE_PRODUCTION)  # one the controller rewrites
        left = list(self.private_pre)
        left[production] = self.live_pre[production]
        reordered = list(self.private_pre)
        reordered[private[0]], reordered[private[1]] = reordered[private[1]], reordered[private[0]]
        sequences = {
            'start command': ('ExecStart', [tool.launch_command(self.files).replace('PORT=4041', 'PORT=4039')]),
            'one private preflight duplicated in place of another': ('ExecStartPre', duplicated),
            'an inherited production preflight left in place': ('ExecStartPre', left),
            'reordered preflights': ('ExecStartPre', reordered),
            'missing checksum': ('ExecStartPre', self.private_pre[:-1]),
            'an unknown added preflight': ('ExecStartPre', [*self.private_pre, '/usr/bin/true']),
        }
        for label, (key, value) in sequences.items():
            with self.subTest(label):
                saved = self.fake.exec[unit][key]
                self.fake.exec[unit][key] = value
                with self.assertRaises(ValueError):
                    self.verify()
                self.fake.exec[unit][key] = saved
        self.verify()


class ProductionAllowanceTests(EffectiveRig):
    """Pi as the 28 November diagnostic recorded it: the nine 9 November drop-ins byte for byte, with their production
    preflights that private_drop() leaves unchanged, and the nine programs they run."""

    def test_writer_scan_limit_and_worker_settings_survive_both_rounds_and_unknown_settings_refuse(self):
        self.install_controller_fixture()
        env_file = self.root / 'app.env'
        env_file.write_text('ROCKSDB_QUERY_MAX_SCANNED_ROWS=17\nCHAIN_XOR_BURN_BACKFILL_RPC_RETRIES=2\n')
        base = tool.LIVE_DIR.parent / tool.LIVE
        base.write_bytes(base.read_bytes().replace(b'[Service]\n', f'[Service]\nEnvironmentFile={env_file}\n'.encode()))
        for unit, runtime, view in ((tool.UNIT, h.BACKLOG_RUNTIME, tool.VIEW), (tool.ROLLBACK_UNIT, h.BRIDGE_RUNTIME, tool.ROLLBACK_VIEW)):
            with self.subTest(unit=unit), tool.as_installed(staged=unit == tool.UNIT), mock.patch.object(tool, 'service_ids', return_value=(912, 912)):
                files = tool.private_files(self.pin, runtime, unit, view, 'a' * 64)
                writer = tool.launch_command(files, unit)
                preflights = tool.exec_lines(files[tool.unit_files(unit)[1] / tool.LAUNCH])[1:]
                self.assertTrue(preflights)
                for name in ('ROCKSDB_QUERY_MAX_SCANNED_ROWS', 'CHAIN_XOR_BURN_BACKFILL_RPC_RETRIES'):
                    self.assertTrue(all(f'{name}=${{{name}}}' in command.split() for command in (writer, *preflights)))
                raw = tool.private_files(self.pin, runtime, unit, view)
                launch = tool.unit_files(unit)[1] / tool.LAUNCH
                raw[launch] = raw[launch].replace(b' PORT=4041 ', b' PORT=4041 CHAIN_UNKNOWN=secret ')
                with self.assertRaisesRegex(ValueError, 'unclassified writer launcher settings: CHAIN_UNKNOWN$'):
                    tool.secured_launcher(raw, unit, 'a' * 64)
                (tool.PROC / '10').mkdir(exist_ok=True)
                (tool.PROC / '10/environ').write_bytes(b'ROCKSDB_QUERY_MAX_SCANNED_ROWS=17\0JOURNAL_STREAM=id\0')
                tool.check_live_settings(10, writer)
                (tool.PROC / '10/environ').write_bytes(b'CHAIN_UNCLASSIFIED=secret-value\0')
                with self.assertRaisesRegex(ValueError, 'missing from the reviewed launcher: CHAIN_UNCLASSIFIED$'):
                    tool.check_live_settings(10, writer)
                env_file.write_text(env_file.read_text() + 'CHAIN_UNCLASSIFIED=secret-value\n')
                with self.assertRaisesRegex(ValueError, 'unclassified service environment settings: CHAIN_UNCLASSIFIED$'):
                    tool.private_files(self.pin, runtime, unit, view, 'a' * 64)
                env_file.write_text('ROCKSDB_QUERY_MAX_SCANNED_ROWS=17\nCHAIN_XOR_BURN_BACKFILL_RPC_RETRIES=2\n')

    def setUp(self):
        super().setUp()
        for entry in PRODUCTION_RECORD['entries']:
            (self.live / entry['source']).write_bytes((PRODUCTION / 'dropins' / entry['source']).read_bytes())
            self.place_program(entry['program'], production_program(entry).read_bytes())
        self.load()
        self.commands = [entry['command'] for entry in PRODUCTION_RECORD['entries']]

    def entry(self, command=None):
        return tool.PRIVATE_SAFE_PRODUCTION[command or self.commands[0]]

    def rewrite(self, name, transform):
        """Change one installed drop-in, reload, and pin its entry to the new bytes, so only the intended property differs."""
        path = self.live / name
        path.write_bytes(transform(path.read_bytes()))
        self.load()
        return sha(path.read_bytes())

    def test_the_committed_allowance_is_exactly_the_reviewed_nine(self):
        self.assertEqual(len(PRODUCTION_RECORD['entries']), 9)
        self.assertEqual(list(tool.PRIVATE_SAFE_PRODUCTION), self.commands)
        for recorded in PRODUCTION_RECORD['entries']:
            with self.subTest(recorded['source']):
                entry = tool.PRIVATE_SAFE_PRODUCTION[recorded['command']]
                self.assertEqual({key: entry[key] for key in ('source', 'line', 'directive', 'program', 'programSha256')},
                                 {key: recorded[key] for key in ('source', 'line', 'directive', 'program', 'programSha256')})
                self.assertEqual(entry['sha256'], recorded['sourceSha256'])
                # The fixtures are the bytes Pi holds, and the controller pins the same drop-ins.
                self.assertEqual(sha((PRODUCTION / 'dropins' / entry['source']).read_bytes()), entry['sha256'])
                self.assertEqual(sha(production_program(recorded).read_bytes()), entry['programSha256'])
                self.assertEqual(h.runtime_drop_pins(h.BACKLOG_RUNTIME)[entry['source']], entry['sha256'])
                self.assertEqual(h.runtime_drop_pins(h.BRIDGE_RUNTIME)[entry['source']], entry['sha256'])
                self.assertEqual(entry['directive'], recorded['command'])  # no execution flag, no other spelling
                self.assertFalse(entry['directive'].startswith(tool.FLAG_PREFIXES))
                tokens = recorded['command'].split(' ')
                self.assertEqual((tokens[:3], tokens[-1]), (['/usr/bin/python3', '-I', entry['program']], 'production'))
                self.assertTrue(entry['checks'])
                # Each drop-in holds this one directive, on the recorded line.
                lines = (PRODUCTION / 'dropins' / entry['source']).read_text().splitlines()
                self.assertEqual(lines[entry['line'] - 1], 'ExecStartPre=' + entry['directive'])
                self.assertEqual(sum(line.startswith('ExecStartPre') for line in lines), 1)
                # The program's production mode reads files only, and its private mode is what the private unit cannot satisfy.
                program = production_program(recorded).read_text()
                self.assertIn("elif mode=='production':", program)
                self.assertIn("(d/'canary/live').stat().st_ino", program)
                self.assertNotRegex(program, r'subprocess|socket|urllib|open\([^)]*["\']w|unlink|rename|chmod|chown|os\.system')
        self.assertIn('private mode is not used', tool.SAFE_PRODUCTION_COMMON)

    def test_the_record_is_systemds_structured_resolution_of_the_live_unit(self):
        """diag3.out's ExecStartPreEx rows for the live unit (path, argv and flags, as systemctl show printed them on Pi): each of
        the nine is run by /usr/bin/python3 with that exact argv and no flag, exactly once."""
        rows = re.findall(r'ExecStartPreEx=\{ path=(\S+)\n   argv\[\]=(.*)\n   flags=(.*)\n',
                          (PRODUCTION / 'live-execstartpreex.txt').read_text())
        self.assertEqual(len(rows), 33)
        for command in self.commands:
            self.assertEqual([row for row in rows if row[1] == command], [('/usr/bin/python3', command, '')])
        # The production-mode ones the controller leaves unchanged are exactly the nine; it rewrites the others.
        self.assertEqual([argv for _, argv, _ in rows if argv.endswith(' production') and argv in tool.PRIVATE_SAFE_PRODUCTION], self.commands)

    def test_the_nine_are_admitted_exactly(self):
        result = self.verify()
        drops = tool.unit_files()[1]
        self.assertEqual([row['command'] for row in result['admittedProductionPreflights']], self.commands)
        for row, recorded in zip(result['admittedProductionPreflights'], PRODUCTION_RECORD['entries']):
            placed = (self.host / recorded['program'].lstrip('/')).stat()
            self.assertEqual(row, {'command': recorded['command'], 'source': str(drops / recorded['source']), 'directive': recorded['command'],
                                   'sourceSha256': recorded['sourceSha256'], 'program': recorded['program'],
                                   'programSha256': recorded['programSha256'], 'programIdentity': [placed.st_dev, placed.st_ino]})
        # The rewritten ones stay rewritten; the nine are the only production preflights left.
        self.assertEqual(len(result['replacedProductionPreflights']), 10)
        self.assertEqual([cmd for cmd in result['execStartPre'] if cmd.endswith(' production')], self.commands)
        # The rollback unit, generated from the installed drop-ins for the bridge runtime, admits the same nine.
        files = tool.private_files(self.pin, h.BRIDGE_RUNTIME, tool.ROLLBACK_UNIT, tool.ROLLBACK_VIEW)
        rows = tool.production_preflights(files, tool.ROLLBACK_UNIT)
        self.assertEqual([(row['command'], Path(row['source']).parent) for row in rows],
                         [(cmd, tool.unit_files(tool.ROLLBACK_UNIT)[1]) for cmd in self.commands])

    def test_check_reports_them_as_admitted_with_their_origins(self):
        self.fake.states[tool.UNIT]['LoadState'] = 'not-found'  # nothing is installed before check
        base, drops = tool.unit_files()
        for path in drops.iterdir():
            path.unlink()
        drops.rmdir()
        base.unlink()
        with mock.patch.object(h, 'checked_host'), mock.patch.object(h, 'worker_identity', return_value=4242), \
                mock.patch.object(tool, 'disk', return_value={'freeBytes': 1}):
            report = tool.check()
        drops = tool.unit_files()[1]
        self.assertEqual(report['productionPreflights'], [
            {'command': e['command'], 'source': str(drops / e['source']), 'directive': e['command'], 'admitted': True,
             'sourceSha256': e['sourceSha256'], 'program': e['program'], 'programSha256': e['programSha256']}
            for e in PRODUCTION_RECORD['entries']])

    def test_a_tenth_production_preflight_is_refused_by_name(self):
        tenth = '/usr/bin/python3 -I /srv/services/pi-stats-recovery-20261107/other-20261109/ops/preflight.py ' + 'e' * 64 + ' production'
        self.rewrite('zz-103-backed-books.conf', lambda data: data + f'ExecStartPre={tenth}\n'.encode())
        for read in (self.verify, lambda: tool.production_preflights(self.files)):
            with self.assertRaises(ValueError) as refused:
                read()
            message = str(refused.exception)
            self.assertIn('a production preflight remains in the private unit: ' + tool.brief_command(tenth), message)
            self.assertNotIn('e' * 64, message)  # an unfamiliar command's arguments are never quoted
            self.assertIn(f'zz-103-backed-books.conf (flags [], directive sha256 {sha(tenth.encode())[:16]}…)', message)

            # Its drop-in's bytes changed, so the reviewed preflight from that drop-in is refused too; no other is named.
            self.assertIn('not in its pinned unit file: ' + self.commands[7], message)
            self.assertEqual(message.count('; ') + 1, 2)

    def test_a_changed_drop_in_is_refused(self):
        name = self.entry()['source']
        self.rewrite(name, lambda data: data + b'# appended\n')
        with self.assertRaisesRegex(ValueError, 'not in its pinned unit file: ' + re.escape(self.commands[0])):
            self.verify()
        with self.assertRaisesRegex(ValueError, 'not in its pinned unit file: ' + re.escape(self.commands[0])):
            tool.production_preflights(self.files)

    def test_a_changed_or_untrusted_program_is_refused(self):
        entry = self.entry(self.commands[4])
        target = self.host / entry['program'].lstrip('/')
        original = target.read_bytes()
        cases = {
            'other bytes': lambda: target.write_bytes(original + b'\n'),
            'a symbolic link to the same bytes': lambda: (target.unlink(), (target.parent / 'real.py').write_bytes(original),
                                                          target.symlink_to(target.parent / 'real.py')),
            'group write': lambda: os.chmod(target, 0o664),
            'other write': lambda: os.chmod(target, 0o646),
            'a directory': lambda: (target.unlink(), target.mkdir()),
            'missing': lambda: target.unlink(),
        }
        for label, change in cases.items():
            with self.subTest(label):
                change()
                for read in (self.verify, lambda: tool.production_preflights(self.files)):
                    with self.assertRaisesRegex(ValueError, 'does not run its reviewed program: ' + re.escape(self.commands[4])):
                        read()
                if target.is_dir() and not target.is_symlink():
                    target.rmdir()
                else:
                    target.unlink(missing_ok=True)
                (target.parent / 'real.py').unlink(missing_ok=True)
                self.place_program(entry['program'], original)
                self.verify()
        with mock.patch.object(tool, 'ROOT_UID', os.getuid() + 1), \
                self.assertRaisesRegex(ValueError, "does not run its reviewed program: .*not a regular file of root's"):
            self.verify()  # a program another user owns
        # The trust rule of every path above it is the controller's (root_owned), applied to the program's own path.
        def untrusted(path):
            if path == target:
                raise ValueError(f'untrusted path: {path.parent}')
        with mock.patch.object(tool, 'root_owned', side_effect=untrusted) as trusted, \
                self.assertRaisesRegex(ValueError, 'does not run its reviewed program: .*untrusted path'):
            self.verify()
        self.assertIn(mock.call(target), trusted.call_args_list)
        # A reviewed command must name its program where the interpreter runs it.
        with mock.patch.dict(tool.PRIVATE_SAFE_PRODUCTION, {self.commands[4]: {**entry, 'program': self.entry(self.commands[5])['program'],
                                                                               'programSha256': self.entry(self.commands[5])['programSha256']}}), \
                self.assertRaisesRegex(ValueError, 'does not run its reviewed program'):
            self.verify()

    def test_another_directive_spelling_is_refused(self):
        entry, command = self.entry(), self.commands[0]
        for label, spelling in (('two spaces', command.replace(' -I ', '  -I ', 1)),
                                ('a quoted token', command.replace(' production', ' "production"'))):
            with self.subTest(label):
                digest = self.rewrite(entry['source'], lambda data: data.replace(f'ExecStartPre={command}\n'.encode(),
                                                                                 f'ExecStartPre={spelling}\n'.encode()))
                with mock.patch.dict(tool.PRIVATE_SAFE_PRODUCTION, {command: {**entry, 'sha256': digest}}):
                    origin = tool.unit_files()[1] / entry['source']
                    self.assertEqual([argv for argv, path, _ in tool.effective_preflights(self.files, tool.UNIT) if path == origin], [command])
                    with self.assertRaisesRegex(ValueError, 'not in its pinned unit file: ' + re.escape(command)):
                        self.verify()
                (self.live / entry['source']).write_bytes((PRODUCTION / 'dropins' / entry['source']).read_bytes())
        self.load()
        self.verify()

    def test_an_execution_flag_is_refused(self):
        entry, command = self.entry(), self.commands[0]
        # ('@' renames argv[0], so systemd's argv is not this command at all, and the parse disagrees with it: refused as ambiguous.)
        strip = lambda commands: [cmd.lstrip('-+!:') for cmd in commands]  # systemd reports the argv without the prefix
        for flag, resolved in (('-', 'ignore-failure'), ('+', 'privileged'), ('!', 'no-setuid'), (':', 'no-env-expand')):
            with self.subTest(flag):
                directive = flag + command
                digest = self.rewrite(entry['source'], lambda data: data.replace(f'ExecStartPre={command}\n'.encode(),
                                                                                 f'ExecStartPre={directive}\n'.encode()))
                self.fake.exec[tool.UNIT]['ExecStartPre'] = strip(self.private_pre)
                self.fake.exec[h.LIVE]['ExecStartPre'] = strip(self.live_pre)
                # systemd resolves the flag
                self.fake.exec[tool.UNIT]['ExecStartPreEx'] = [(cmd, resolved if cmd == command else '') for cmd in strip(self.private_pre)]
                self.fake.exec[h.LIVE]['ExecStartPreEx'] = [(cmd, resolved if cmd == command else '') for cmd in strip(self.live_pre)]
                with mock.patch.dict(tool.PRIVATE_SAFE_PRODUCTION, {command: {**entry, 'sha256': digest}}):
                    for read in (self.verify, lambda: tool.production_preflights(self.files)):
                        with self.assertRaisesRegex(ValueError, 'carries an execution flag: ' + re.escape(command)):
                            read()
                    # Even an entry that names the flagged directive is never admitted.
                    with mock.patch.dict(tool.PRIVATE_SAFE_PRODUCTION, {command: {**entry, 'sha256': digest, 'directive': directive}}), \
                            self.assertRaisesRegex(ValueError, 'carries an execution flag'):
                        self.verify()
                del self.fake.exec[tool.UNIT]['ExecStartPreEx']
                del self.fake.exec[h.LIVE]['ExecStartPreEx']
                (self.live / entry['source']).write_bytes((PRODUCTION / 'dropins' / entry['source']).read_bytes())
                self.load()

    def test_more_than_one_occurrence_is_refused(self):
        entry, command = self.entry(), self.commands[0]
        digest = self.rewrite(entry['source'], lambda data: data.replace(f'ExecStartPre={command}\n'.encode(),
                                                                         f'ExecStartPre={command}\nExecStartPre={command}\n'.encode()))
        with mock.patch.dict(tool.PRIVATE_SAFE_PRODUCTION, {command: {**entry, 'sha256': digest}}):
            for read in (self.verify, lambda: tool.production_preflights(self.files)):
                with self.assertRaisesRegex(ValueError, 'occurs more than once: ' + re.escape(command)):
                    read()
        (self.live / entry['source']).write_bytes((PRODUCTION / 'dropins' / entry['source']).read_bytes())
        # The same command from another drop-in too.
        self.rewrite('zz-103-backed-books.conf', lambda data: data + f'ExecStartPre={command}\n'.encode())
        with mock.patch.dict(tool.PRIVATE_SAFE_PRODUCTION, {self.commands[7]: {**self.entry(self.commands[7]),
                                                                               'sha256': sha((self.live / 'zz-103-backed-books.conf').read_bytes())}}):
            with self.assertRaisesRegex(ValueError, 'occurs more than once: ' + re.escape(command)):
                self.verify()

    def test_a_reset_by_a_later_drop_in_is_refused(self):
        """A later drop-in that empties ExecStartPre= and repeats one reviewed command moves its origin there: refused,
        whatever the later file is."""
        command = self.commands[2]
        later = tool.unit_files()[1] / 'zz-104a-later.conf'
        files = {**self.files, later: f'[Service]\nExecStartPre=\nExecStartPre={command}\n'.encode()}
        self.assertEqual([argv for argv, _, _ in tool.effective_preflights(files, tool.UNIT)][:1], [command])
        with self.assertRaisesRegex(ValueError, 'not in its pinned unit file: ' + re.escape(command) + r' \(from .*zz-104a-later.conf'):
            tool.production_preflights(files)
        with self.assertRaisesRegex(ValueError, 'not in its pinned unit file'):
            tool.allowed_production([command], files, tool.UNIT)
        # Systemd's own resolution of the installed files then differs from the live unit's: refused as ambiguous too.
        with self.assertRaisesRegex(ValueError, 'origins are ambiguous'):
            tool.production_preflights(files, expected=[argv for argv, _, _ in tool.effective_preflights(self.files, tool.UNIT)])

    def test_a_reset_without_replay_is_refused_for_every_reviewed_one_it_drops(self):
        later = tool.unit_files()[1] / 'zz-104a-later.conf'
        files = {**self.files, later: b'[Service]\nExecStartPre=\n'}
        with self.assertRaises(ValueError) as refused:
            tool.production_preflights(files)
        self.assertEqual([cmd for cmd in self.commands if 'missing from the private unit: ' + cmd in str(refused.exception)], self.commands)

    def test_an_argument_expanded_at_execution_is_refused(self):
        variable = '/usr/bin/python3 -I /srv/services/pi-stats-recovery-20261107/other-20261109/ops/preflight.py ${MODE}'
        self.rewrite('zz-103-backed-books.conf', lambda data: data + f'ExecStartPre={variable}\n'.encode())
        with self.assertRaisesRegex(ValueError, 'expands an argument at execution: ' + re.escape(tool.brief_command(variable))):
            self.verify()
        # check classifies the same directives, before anything is copied.
        with self.assertRaisesRegex(ValueError, 'expands an argument at execution: ' + re.escape(tool.brief_command(variable))):
            tool.production_preflights(self.files)
        # An escaped $$ and the ':' prefix expand nothing.
        self.assertFalse(tool.expands_at_execution('/x/a $$HOME'))
        self.assertFalse(tool.expands_at_execution(':/x/a $HOME'))
        self.assertTrue(tool.expands_at_execution('-/x/a $HOME'))

    def test_systemds_executable_must_be_the_directives(self):
        self.verify()
        pairs = [(cmd, '') for cmd in self.private_pre]
        with mock.patch.object(tool, 'resolved_preflights', return_value=[('/usr/bin/other' if i == 3 else directive_path, argv, frozenset())
                                                                           for i, (directive_path, argv, _) in enumerate(
                                                                               [(cmd.split(' ')[0], cmd, frozenset()) for cmd, _ in pairs])]), \
                self.assertRaisesRegex(ValueError, 'executables and flags included'):
            self.verify()

    def test_the_admission_describes_the_installed_bytes(self):
        """The unit files on disk must be exactly what the tool wrote, at verification and again after the start."""
        self.verify()
        source = tool.unit_files()[1] / self.entry()['source']
        source.write_bytes(source.read_bytes() + b'# changed after the install\n')
        with self.assertRaisesRegex(ValueError, 'is not the file this tool wrote'):
            self.verify()
        with self.assertRaisesRegex(ValueError, 'is not the file this tool wrote'):
            tool.installed_as_written(self.files, tool.UNIT)
        source.write_bytes(self.files[source])
        (tool.unit_files()[1] / 'zz-999-extra.conf').write_bytes(b'[Service]\n')
        with self.assertRaisesRegex(ValueError, 'holds other files than this tool wrote'):
            self.verify()

    def test_the_live_units_typed_resolution_must_match_at_check(self):
        rows = [(cmd.split(' ')[0], cmd, frozenset()) for cmd in self.live_pre]
        rows[0] = (rows[0][0], rows[0][1], frozenset({'privileged'}))  # systemd applies a flag the files do not show
        with mock.patch.object(tool, 'resolved_preflights', side_effect=lambda unit: rows if unit == h.LIVE else []), \
                self.assertRaisesRegex(ValueError, 'origins are ambiguous'):
            mapping = {}
            tool.production_preflights(self.files, expected=tool.typed_sequence(rows, mapping, [
                f'/usr/bin/sha256sum --strict --status -c {h.BACKLOG_RUNTIME.app}/ops/backlog.sha256']))

    def test_the_units_namespace_must_show_the_hosts_interpreter(self):
        namespace = self.root / 'proc/99/root'
        namespace.parent.mkdir(parents=True)
        namespace.symlink_to('/')
        tool.programs_unchanged([], 99)
        namespace.unlink()
        other = namespace / os.path.realpath(tool.SAFE_INTERPRETER[0]).lstrip('/')
        other.parent.mkdir(parents=True)
        other.write_bytes(b'not the interpreter\n')
        with self.assertRaisesRegex(ValueError, 'sees another file at'):
            tool.programs_unchanged([], 99)

    def test_a_refusal_of_the_installed_unit_names_its_production_preflights(self):
        tenth = '/usr/bin/python3 -I /srv/services/pi-stats-recovery-20261107/other-20261109/ops/preflight.py ' + 'e' * 64 + ' production'
        self.rewrite('zz-103-backed-books.conf', lambda data: data + f'ExecStartPre={tenth}\n'.encode())
        self.fake.states[tool.UNIT]['LoadState'] = 'not-found'
        with mock.patch.object(h, 'checked_host', side_effect=ValueError('unexpected runtime file: zz-103-backed-books.conf')), \
                mock.patch.object(h, 'worker_identity', return_value=4242), mock.patch.object(tool, 'disk', return_value={'freeBytes': 1}), \
                self.assertRaises(ValueError) as refused:
            tool.check()
        message = str(refused.exception)
        self.assertTrue(message.startswith('unexpected runtime file: zz-103-backed-books.conf; installed production preflights (on disk; '))
        self.assertIn(f'{tool.brief_command(tenth)} (from {self.live / "zz-103-backed-books.conf"}; not reviewed)', message)
        self.assertIn(f'{self.commands[7]} (from {self.live / "zz-103-backed-books.conf"}; reviewed, but its unit file or directive changed)', message)
        self.assertEqual(message.count('reviewed; directive and unit file as pinned, program not checked here'), 8)
        self.assertNotIn('e' * 64, message)
        # A refusal before the controller's checks (the campaign selection) names them too.
        with mock.patch.object(c, 'selected', side_effect=ValueError('unknown campaign configuration')), self.assertRaises(ValueError) as early:
            tool.check()
        self.assertIn('unknown campaign configuration; installed production preflights (on disk; ', str(early.exception))

    def test_no_mount_of_the_unit_may_cover_a_reviewed_program_or_its_interpreter(self):
        unit, program = tool.UNIT, self.entry()['program']
        saved = dict(self.fake.props)
        cases = {
            'a bind over the program': ((unit, 'BindReadOnlyPaths'), saved[(unit, 'BindReadOnlyPaths')] + f' /tmp/x:{program}'),
            'a bind over its directory': ((unit, 'BindPaths'), saved[(unit, 'BindPaths')] + f' /tmp/x:{Path(program).parents[1]}:rbind'),
            'a bind over the interpreter': ((unit, 'BindReadOnlyPaths'), saved[(unit, 'BindReadOnlyPaths')] + ' /tmp/x:/usr/bin'),
            'a temporary file system above it': ((unit, 'TemporaryFileSystem'), '/srv/services:ro'),
            'its own root': ((unit, 'RootDirectory'), '/var/lib/other'),
        }
        for label, (key, value) in cases.items():
            with self.subTest(label):
                self.fake.props[key] = value
                with self.assertRaisesRegex(ValueError, 'covers a reviewed program or its interpreter|own root, image or extension'):
                    self.verify()
                self.fake.props.clear()
                self.fake.props.update(saved)
        self.fake.props[(unit, 'BindReadOnlyPaths')] = saved[(unit, 'BindReadOnlyPaths')] + ' /tmp/x:/var/lib/elsewhere'
        self.verify()  # a bind elsewhere covers nothing reviewed

    def test_installed_controller_cache_package_or_extension_refuses_the_service_preflight(self):
        code = self.install_controller_fixture()
        probe = module('startup_inputs_test', tool.HOOK_PROBE)
        for validate in (lambda: tool.verify_inventory(code, for_unit=True),
                         lambda: probe.controller_inputs(code, tool.CONTROLLER_INVENTORY)):
            validate()
            # Ignore system-managed caches outside this private release directory.
            for name in ('__pycache__', 'host', 'host.so'):
                path = code / name
                if name == 'host.so':
                    path.touch()
                else:
                    path.mkdir()
                    (path / ('host.cpython-313.pyc' if name == '__pycache__' else '__init__.py')).touch()
                with self.subTest(entry=name), self.assertRaisesRegex(ValueError, 'controller import directory'):
                    validate()
                if path.is_dir():
                    shutil.rmtree(path)
                else:
                    path.unlink()
        (code / 'host.py').write_bytes(b'changed')
        with self.assertRaisesRegex(ValueError, 'controller file differs'):
            probe.controller_inputs(code, tool.CONTROLLER_INVENTORY)

    def test_service_identity_condition_and_hook_search_mounts_gate_the_effective_unit(self):
        pin = '9' * 64
        self.install_controller_fixture()
        with mock.patch.object(tool, 'service_ids', return_value=(912, 912)), tool.as_installed():
            files = tool.private_files(self.pin, h.BACKLOG_RUNTIME, hooks=pin)
            launch = tool.unit_files()[1] / tool.LAUNCH
            command = tool.hook_condition(pin)
            self.assertIn('ExecCondition=' + command, files[launch].decode().splitlines())
            self.assertEqual(command.split(), [str(tool.EMPTY_ENV), tool.SAFE_INTERPRETER[0], '-I', '-S', '-B',
                                               str(tool.HOOK_PROBE), tool.SAFE_INTERPRETER[0], pin, '912', str(tool.CODE), tool.CONTROLLER_INVENTORY])
            launch.write_bytes(files[launch])
            self.fake.exec[tool.UNIT] = {'ExecStart': [tool.launch_command(files)],
                                         'ExecStartPre': tool.exec_lines(files[launch])[1:]}
            start = tool.launch_command(files)
            self.fake.props[tool.UNIT, 'ExecStartEx'] = f'{{ path={tool.EMPTY_ENV} ; argv[]={start} ; flags= ; start_time=[n/a] }}'
            conditions = tool.UNIT, 'ExecConditionEx'
            def verify():
                return tool.verify_effective(self.pin, files, hooks=pin, interpreter={'searchPath': ['/etc/site-extra']})
            with self.assertRaisesRegex(ValueError, 'exact startup-hook condition'):
                verify()
            self.fake.props[conditions] = f'{{ path={tool.EMPTY_ENV} ; argv[]={command} ; flags= ; start_time=[n/a] }}'
            self.assertEqual(verify()['user'], 'pi-indexer')
            original = self.fake.props[tool.UNIT, 'BindReadOnlyPaths']
            for target in ('/etc/site-extra', tool.CODE / '__pycache__'):
                self.fake.props[tool.UNIT, 'BindReadOnlyPaths'] = original + f' /tmp/shadow:{target}'
                with self.assertRaisesRegex(ValueError, 'mount shadows startup-hook'):
                    verify()

    def test_each_round_scrubs_the_actual_writer_and_all_preflights_and_preserves_evidence(self):
        self.install_controller_fixture()
        pin = '9' * 64
        poison = {'NODE_OPTIONS': '--require=/unreviewed', 'LD_PRELOAD': '/unreviewed', 'PYTHONPATH': '/unreviewed'}
        for unit, runtime, view in ((tool.UNIT, h.BACKLOG_RUNTIME, tool.VIEW),
                                    (tool.ROLLBACK_UNIT, h.BRIDGE_RUNTIME, tool.ROLLBACK_VIEW)):
            with self.subTest(unit=unit), mock.patch.object(tool, 'service_ids', return_value=(912, 912)), \
                    tool.as_installed(staged=unit == tool.UNIT):
                files = tool.private_files(self.pin, runtime, unit, view, pin)
                commands = tool.exec_lines(files[tool.unit_files(unit)[1] / tool.LAUNCH])
                prefix = tool.service_prefix(files)
                self.assertEqual(prefix.split()[:2], [str(tool.EMPTY_ENV), '/usr/bin/env'])
                with self.assertRaisesRegex(ValueError, 'unclassified service environment settings: HTTP_PROXY'):
                    tool.service_prefix({Path('declared.conf'): b'[Service]\nEnvironment=HTTP_PROXY=proxy\n'})
                self.assertTrue(tool.launch_command(files, unit).startswith(prefix + '/usr/bin/env --chdir='))
                wanted = [cmd for cmd, _, _ in tool.effective_preflights(files, unit)]
                self.assertEqual(commands, ['', *(prefix + cmd for cmd in wanted)])
                self.assertEqual([row['command'] for row in tool.production_preflights(files, unit)], self.commands)
                self.assertIn('STATS_INCOMING_BRIDGE_FILE=${STATS_INCOMING_BRIDGE_FILE}', prefix)
                self.assertIn('PUBLIC_TONSWAP_CAMPAIGN_PATH=${PUBLIC_TONSWAP_CAMPAIGN_PATH}', prefix)
                # Off Linux, stand in for the verified static execve and systemd's single-token substitutions.
                rendered = [arg.replace('${PUBLIC_TONSWAP_CAMPAIGN_PATH}', '/pinned/manifest')
                            for arg in prefix.split()[1:]]
                probe = 'import json,os; print(json.dumps(dict(os.environ)))'
                done = subprocess.run(['/usr/bin/env', '-i', *rendered, sys.executable, '-I', '-S', '-c', probe],
                                      env={**os.environ, **poison}, capture_output=True, check=True)
                env = json.loads(done.stdout)
                self.assertTrue(poison.keys().isdisjoint(env))
                self.assertEqual(env['PUBLIC_TONSWAP_CAMPAIGN_PATH'], '/pinned/manifest')

    def test_a_program_replaced_while_the_unit_starts_refuses_the_run(self):
        admitted = self.verify()['admittedProductionPreflights']
        tool.programs_unchanged(admitted)
        target = self.host / admitted[2]['program'].lstrip('/')
        original = target.read_bytes()
        replacement = target.with_name('replacement.py')
        replacement.write_bytes(original)
        os.replace(replacement, target)  # the same bytes in another inode
        with self.assertRaisesRegex(ValueError, 'was replaced while the unit started'):
            tool.programs_unchanged(admitted)
        admitted = self.verify()['admittedProductionPreflights']
        target.write_bytes(original + b'# changed\n')
        with self.assertRaisesRegex(ValueError, 'changed while the unit started .*differs from its reviewed sha256'):
            tool.programs_unchanged(admitted)

    def test_check_reports_the_interpreter_and_its_startup_hooks(self):
        site_dir = self.root / 'site-packages'
        site_dir.mkdir()
        (site_dir / 'hook.pth').write_text('# local path configuration\n')
        (self.root / 'etc-python').mkdir()
        (self.root / 'etc-python/sitecustomize.py').write_text('raise AssertionError("must never run")\n')
        (site_dir / 'sitecustomize.py').symlink_to(self.root / 'etc-python/sitecustomize.py')
        real_run = subprocess.run
        def fixture_site(argv, **kwargs):
            self.assertEqual(argv[1:5], ['-I', '-S', '-B', '-c'])
            prologue = f'import site, sys; site.getsitepackages = lambda: [{str(site_dir)!r}]; sys.path.insert(0, {str(site_dir)!r})\n'
            return real_run([*argv[:5], prologue + argv[5], *argv[6:]], **kwargs)
        with mock.patch.object(tool, 'SAFE_INTERPRETER', (sys.executable, '-I')), \
                mock.patch.object(subprocess, 'run', side_effect=fixture_site):
            report = tool.interpreter_report()
            self.assertTrue(report['startupHooksComplete'])
            (site_dir / 'broken.pth').symlink_to(self.root / 'missing.pth')
            broken = tool.interpreter_report()
        self.assertFalse(broken['startupHooksComplete'])
        self.assertIn('error', {row['path']: row for row in broken['startupHooks']}[str(site_dir / 'broken.pth')])
        self.assertTrue(report['sameAsThisTool'])
        self.assertEqual(report['sha256'], sha(Path(os.path.realpath(sys.executable)).read_bytes()))
        hooks = {row['path']: row for row in report['startupHooks']}
        self.assertEqual(hooks[str(site_dir / 'hook.pth')], {'path': str(site_dir / 'hook.pth'), 'target': str(site_dir / 'hook.pth'),
                                                             'sha256': sha(b'# local path configuration\n')})
        self.assertEqual(hooks[str(site_dir / 'sitecustomize.py')],
                         {'path': str(site_dir / 'sitecustomize.py'), 'link': str(self.root / 'etc-python/sitecustomize.py'),
                          'target': str(self.root / 'etc-python/sitecustomize.py'), 'sha256': sha(b'raise AssertionError("must never run")\n')})


    def test_an_entry_removed_from_the_allowance_is_refused_by_name(self):
        with mock.patch.dict(tool.PRIVATE_SAFE_PRODUCTION, {}, clear=True), self.assertRaises(ValueError) as refused:
            self.verify()
        message = str(refused.exception)
        with mock.patch.dict(tool.PRIVATE_SAFE_PRODUCTION, {}, clear=True):
            named = [tool.brief_command(command) for command in self.commands]
        self.assertEqual([name for name in named if 'remains in the private unit: ' + name in message], named)


class LifecycleTests(Rig):
    def setUp(self):
        super().setUp()
        self.files = self.view_files()
        self.report = {'files': {str(p): sha(d) for p, d in self.files.items()}, 'ports': {'api': 4041, 'metrics': 9471, 'host': '127.0.0.1'},
                       'disk': {'databaseBytes': 1}}
        self.stack.enter_context(mock.patch.object(tool, 'inspect', return_value=(self.report, self.files)))
        self.effective = self.stack.enter_context(mock.patch.object(tool, 'verify_effective', return_value={'ok': True, 'admittedProductionPreflights': []}))
        self.identity = self.stack.enter_context(mock.patch.object(tool, 'private_identity', return_value=(777, ['127.0.0.1:4041', '127.0.0.1:9471'])))
        self.stack.enter_context(mock.patch.object(tool.pwd, 'getpwnam', return_value=mock.Mock(pw_uid=os.getuid(), pw_gid=os.getgid())))
        self.chown = self.stack.enter_context(mock.patch.object(tool.os, 'chown'))
        self.fake.clone = self.clone
        self.fake.props.update({(tool.UNIT, 'InvocationID'): 'f00d', (tool.UNIT, 'MainPID'): '777'})
        self.report['offline'] = {'node': '/opt/node-v24.22.2-linux-x64/bin/node', 'nodeFile': {'sha256': 'c' * 64, 'uid': 0, 'mode': '0o755'}}
        self.live_heights = iter([1000, 1003])
        self.stack.enter_context(mock.patch.object(tool, 'health', side_effect=lambda port: endpoint(next(self.live_heights, 1003), 1004)))
        (self.root / 'proc/777').mkdir(parents=True)
        (self.root / 'proc/777/environ').write_bytes(b'PORT=4041\0WORKER_METRICS_PORT=9471\0')
        (self.root / 'proc/777/root').symlink_to('/')  # the unit's namespace sees the host's interpreter

    def clone(self, args):
        """The pinned copier's contract in its named transient unit: it fills the empty destination root created,
        recorded and handed over (never its parent), from the pinned generation, and reports its identity."""
        journal = json.loads((tool.RECEIPTS / 'active.json').read_text())
        live = self.stage / 'canary/live'
        self.assertEqual((journal['phase'], journal['clone']), ('cloning', str(live)))
        self.assertEqual((journal['scratch'], journal['live']), (tool.identity(self.stage / 'canary'), tool.identity(live)))
        self.assertEqual(list(live.iterdir()), [])
        self.assertIn(mock.call(live, os.getuid(), os.getgid()), self.chown.call_args_list)
        self.assertNotIn(mock.call(live.parent, os.getuid(), os.getgid()), self.chown.call_args_list)  # the parent stays root's
        self.assertIn(f'--unit={journal["copier"]}', args)
        self.assertTrue(journal['copier'].startswith(tool.COPIER_PREFIX + journal['run']))
        self.assertIn('--uid=pi-indexer', args)
        for key, value in {**tool.RESOURCES, **tool.COPIER_SANDBOX, 'ReadOnlyPaths': str(tool.DB), 'ReadWritePaths': str(live)}.items():
            self.assertIn(f'--property={key}={value}', args)
        copier = tool.tools_dir(journal['run']) / 'database-copy.py'
        self.assertEqual(args[-8:], (str(tool.EMPTY_ENV), '/usr/bin/python3', '-I', '-S', '-B', str(copier), str(live), '{}:{}'.format(*journal['live'])))
        self.assertEqual(' '.join(args[-8:]), journal['copierCommand'])
        self.assertEqual(sha(copier.read_bytes()), tool.COPIER_PIN)
        self.assertEqual(journal['cloneLive']['indexedBefore'], 1000)  # sampled just before the copier starts
        for path in h.DB.iterdir():
            (live / path.name).write_bytes(path.read_bytes())
        return json.dumps({'databaseId': h.DB_ID, 'manifestSequence': 7, 'copiedRuns': 2, 'walBytes': 128, 'allocatedBaseBytes': 1})

    def test_start_journals_first_then_clones_writes_the_view_verifies_and_starts(self):
        result = tool.start()
        base, drops = tool.unit_files()
        for path, data in self.files.items():
            self.assertEqual(path.read_bytes(), data)
            self.assertEqual(path.stat().st_mode & 0o777, 0o644)
        self.assertEqual(drops.stat().st_mode & 0o777, 0o755)
        # The clone's parent always belongs to root, so the service user cannot rename the database it mounts.
        self.assertEqual((self.stage / 'canary').stat().st_mode & 0o777, 0o755)
        self.assertFalse([call for call in self.chown.call_args_list if call.args[0] == self.stage / 'canary'])
        self.assertEqual(sorted(p.name for p in tool.VIEW.iterdir()), sorted([*(p.name for p in self.live.iterdir()), 'zz-116-stats-backlog.conf']))
        journal = json.loads((tool.RECEIPTS / 'active.json').read_text())
        self.assertEqual((journal['viewIdentity'], journal['viewFiles']), (tool.identity(tool.VIEW), tool.view_inventory()))
        order = [call[:2] for call in self.fake.calls if call[0] in ('systemctl', 'systemd-analyze', 'systemd-run') and call[1] not in ('show', '--version')]
        self.assertEqual(order, [('systemd-run', '--quiet'), ('systemctl', 'daemon-reload'), ('systemd-analyze', 'verify'),
                                 ('systemctl', 'list-jobs'), ('systemctl', '--show-transaction'), ('systemctl', 'start')])
        self.effective.assert_called_once_with(self.pin, self.files, hooks=None, interpreter=None)
        self.identity.assert_called_once_with(self.stage / 'canary/live', guard=mock.ANY)
        self.assertIsInstance(self.identity.call_args.kwargs['guard'], tool.LiveGuard)  # the live writer is watched while it starts
        journal = json.loads((tool.RECEIPTS / 'active.json').read_text())
        self.assertEqual((journal['phase'], journal['pid'], journal['invocation']), ('running', 777, 'f00d'))
        self.assertEqual(journal['live'], tool.identity(self.stage / 'canary/live'))
        self.assertEqual(result['clone']['databaseId'], tool.DATABASE_ID)
        self.assertEqual(result['listeners'], ['127.0.0.1:4041', '127.0.0.1:9471'])
        # The startup backfill's evidence, from the private writer itself: ready at 1003, with no progress line.
        self.assertEqual((journal['startupBound']['readyIndexed'], journal['startupBound']['backfill']['targets'],
                          journal['startupBound']['backfill']['journalStart']), (1003, [], True))
        self.assertEqual(journal['dropsIdentity'], tool.identity(drops))
        self.assertTrue((tool.RECEIPTS / 'runs' / journal['run'] / 'start.json').is_file())
        self.assertFalse((self.live / 'zz-116-stats-backlog.conf').exists())

    def test_a_clone_of_another_database_stops_before_any_unit_exists(self):
        def other(args):
            return json.dumps({'databaseId': '0' * 32})
        self.fake.clone = other
        with self.assertRaisesRegex(ValueError, 'copied unexpected Kasumi database'):
            tool.start()
        self.assertFalse(tool.unit_files()[0].exists())
        self.assertFalse(tool.VIEW.exists())
        self.assertEqual(json.loads((tool.RECEIPTS / 'active.json').read_text())['phase'], 'failed')
        self.assertFalse(self.fake.verbs('start'))

    def loaded(self, **extra):
        base, drops = tool.unit_files()
        self.fake.states[tool.UNIT].update(LoadState='loaded', **extra)
        self.fake.props.update({(tool.UNIT, 'FragmentPath'): str(base),
                                (tool.UNIT, 'DropInPaths'): ' '.join(str(p) for p in self.files if p.parent == drops)})

    def test_a_refused_start_submission_stops_nothing_and_cleanup_removes_exactly_what_it_created(self):
        # systemctl reports an error before systemd enqueued any job: the unit never ran, so there is nothing to stop.
        self.fake.fail[('systemctl', '--show-transaction', '--no-block', '--job-mode=ignore-requirements', 'start', tool.UNIT)] = True
        self.loaded()
        with self.assertRaises(subprocess.CalledProcessError):
            tool.start()
        self.assertEqual(self.fake.verbs('stop', 'start'), [])
        journal = json.loads((tool.RECEIPTS / 'active.json').read_text())
        self.assertEqual(journal['phase'], 'failed')
        self.assertNotIn('startJob', journal)
        self.cleaned_up()

    def test_a_start_failing_after_systemd_ran_it_stops_the_unit_and_cleanup_removes_exactly_what_it_created(self):
        self.identity.side_effect = ValueError('the private writer listens on unexpected sockets')
        real_run = self.fake.__call__

        def reload(*args, timeout=90):
            if args == ('systemctl', 'daemon-reload') and tool.unit_files()[0].exists():
                self.loaded()
            return real_run(*args, timeout=timeout)
        with mock.patch.object(tool, 'run', side_effect=reload), self.assertRaisesRegex(ValueError, 'unexpected sockets'):
            tool.start()
        self.assertIn(('systemctl', 'stop', tool.UNIT), self.fake.verbs('stop'))
        journal = json.loads((tool.RECEIPTS / 'active.json').read_text())
        self.assertEqual((journal['phase'], journal['startJob'], journal['invocation']), ('failed', self.fake.job, 'f00d'))
        self.cleaned_up()

    def test_an_invocation_its_start_job_did_not_create_is_never_recorded_or_stopped(self):
        real_run = self.fake.__call__

        def other(*args, timeout=90):
            out = real_run(*args, timeout=timeout)
            if args == ('systemctl', 'daemon-reload') and tool.unit_files()[0].exists():
                self.loaded()
            if args[:2] == ('systemctl', '--show-transaction'):
                self.fake.pid1[-1]['INVOCATION_ID'] = 'beef'  # PID 1 names another invocation for this run's job
            return out
        with mock.patch.object(tool, 'run', side_effect=other), self.assertRaisesRegex(ValueError, 'did not create'):
            tool.start()
        journal = json.loads((tool.RECEIPTS / 'active.json').read_text())
        self.assertEqual(journal['phase'], 'failed')
        self.assertNotIn('invocation', journal)
        self.assertEqual(self.fake.verbs('stop'), [])  # unproven: left for review, never stopped
        self.assertIn('without an invocation this run recorded or witnessed', journal['stopError'])  # surfaced, not swallowed
        with self.assertRaisesRegex(ValueError, 'without an invocation this run recorded or witnessed'):
            tool.cleanup()

    def cleaned_up(self):
        result = tool.cleanup()
        self.assertTrue(result['removedClone'] and result['removedView'])
        self.assertEqual(sorted(result['removedUnitFiles']), sorted(str(p) for p in self.files))
        self.assertFalse(tool.UNIT_DIR.joinpath(tool.UNIT + '.d').exists())
        self.assertFalse((self.stage / 'canary').exists())
        self.assertFalse(tool.VIEW.exists())
        self.assertFalse((tool.RECEIPTS / 'active.json').exists())
        self.assertTrue(self.fake.verbs('daemon-reload'))
        self.fake.states.clear()
        self.assertEqual(tool.cleanup()['removedUnitFiles'], [])
        self.assertTrue((self.stage / 'stage.json').exists())
        self.assertTrue((self.live / 'zz-115-bridge-history.conf').exists())

    def test_cleanup_proves_ownership_before_it_stops_anything(self):
        tool.start()
        self.loaded(ActiveState='active', FreezerState='frozen')
        self.fake.calls.clear()
        extra = tool.unit_files()[1] / 'zz-999-operator.conf'
        extra.write_text('[Service]\n')
        with self.assertRaisesRegex(ValueError, 'unknown or changed rehearsal unit file'):
            tool.cleanup()
        self.assertFalse(self.fake.verbs('thaw', 'stop'))
        extra.unlink()
        changed = tool.unit_files()[1] / tool.LAUNCH
        changed.write_bytes(changed.read_bytes() + b'\n')
        with self.assertRaisesRegex(ValueError, 'unknown or changed'):
            tool.cleanup()
        changed.write_bytes(self.files[changed])
        self.fake.props[(tool.UNIT, 'FragmentPath')] = '/etc/systemd/system/someone-else.service'
        with self.assertRaisesRegex(ValueError, 'not the recorded rehearsal unit'):
            tool.cleanup()
        self.assertFalse(self.fake.verbs('thaw', 'stop'))
        self.fake.props[(tool.UNIT, 'FragmentPath')] = str(tool.unit_files()[0])
        self.fake.props[(tool.UNIT, 'InvocationID')] = 'beef'
        with self.assertRaisesRegex(ValueError, 'runs another invocation'):
            tool.cleanup()
        self.fake.props[(tool.UNIT, 'InvocationID')] = 'f00d'
        self.fake.props[(tool.UNIT, 'DropInPaths')] += ' /etc/systemd/system/service.d/global.conf'
        with self.assertRaisesRegex(ValueError, 'not the recorded rehearsal unit'):
            tool.cleanup()
        self.loaded(ActiveState='active', FreezerState='frozen')
        live = self.stage / 'canary/live'
        live.rename(self.root / 'moved-live')
        live.mkdir()
        with self.assertRaisesRegex(ValueError, 'not the database this tool copied'):
            tool.cleanup()
        self.assertFalse(self.fake.verbs('thaw', 'stop'))
        self.assertTrue(live.exists())
        (self.stage / 'canary').rename(self.root / 'moved-canary')
        (self.stage / 'canary').mkdir()
        with self.assertRaisesRegex(ValueError, 'not the clone this tool created'):
            tool.cleanup()
        self.assertTrue((tool.RECEIPTS / 'active.json').exists())

    def test_cleanup_never_recurses_into_a_mount_or_an_unexpected_entry(self):
        tool.start()
        self.loaded(ActiveState='active')
        live = self.stage / 'canary/live'
        with mock.patch.object(tool, 'mounts_at_or_below', side_effect=lambda path: [str(live / 'debug')] if path == live.parent else []):
            with self.assertRaisesRegex(ValueError, 'a mount exists'):
                tool.cleanup()
        self.assertFalse(self.fake.verbs('stop'))
        (live / 'nested').mkdir()
        (live / 'nested/keep').write_text('not the clone')
        with self.assertRaisesRegex(ValueError, 'unexpected entry'):
            tool.cleanup()
        self.assertTrue((live / 'nested/keep').exists())
        self.assertTrue((tool.RECEIPTS / 'active.json').exists())

    def test_a_start_beside_an_unhealthy_live_writer_fails_and_is_stopped(self):
        unready = {'capabilities': {'indexedBlock': 1003}, 'health': {**healthy(1003), 'workerReady': False}}
        self.loaded(ActiveState='inactive')
        with mock.patch.object(tool, 'health', side_effect=lambda port: endpoint(1000, 1000) if port == tool.LIVE_API and not self.fake.verbs('start')
                               else unready), mock.patch.object(tool.time, 'sleep'), self.assertRaisesRegex(ValueError, 'not healthy while'):
            self.fake.pid1.append({'_PID': '1', 'UNIT': tool.UNIT, 'INVOCATION_ID': 'f00d', 'MESSAGE_ID': tool.UNIT_STARTED})
            tool.start()
        self.assertIn(('systemctl', 'stop', tool.UNIT), self.fake.verbs('stop'))
        self.assertEqual(tool.journal()['phase'], 'failed')

    def test_cleanup_after_a_reboot_needs_no_volatile_file(self):
        """/run is empty after a reboot: the units, their drop-ins and the view are gone, the clone and the helpers stay.
        Within the same boot a missing recorded unit file is refused."""
        tool.start()
        launch = tool.unit_files()[1] / tool.LAUNCH
        kept = launch.read_bytes()
        launch.unlink()
        self.loaded(ActiveState='inactive')
        with self.assertRaisesRegex(ValueError, 'files are missing'):
            tool.cleanup()
        launch.write_bytes(kept)
        (self.root / 'boot_id').write_text('another-boot\n')
        base, drops = tool.unit_files()
        for path in sorted(drops.iterdir()):
            path.unlink()
        drops.rmdir()
        base.unlink()
        for path in tool.VIEW.iterdir():
            path.unlink()
        tool.VIEW.rmdir()
        self.fake.states.clear()
        result = tool.cleanup()
        self.assertTrue(result['removedClone'] and result['removedHelpers'] and not result['unexplained'])
        self.assertFalse((self.stage / 'canary').exists() or (tool.RECEIPTS / 'active.json').exists())

    def test_a_volatile_path_reappearing_after_a_reboot_is_never_taken_for_this_runs(self):
        """After a reboot nothing under /run is this run's: a unit file, drop-in directory or view found there now was
        made since, even with the recorded bytes, so cleanup refuses and removes nothing."""
        tool.start()
        (self.root / 'boot_id').write_text('another-boot\n')
        base, drops = tool.unit_files()
        kept = {path: path.read_bytes() for path in [base, *sorted(drops.iterdir())]}
        for path in sorted(drops.iterdir()):
            path.unlink()
        drops.rmdir()
        for path in tool.VIEW.iterdir():
            path.unlink()
        tool.VIEW.rmdir()
        self.fake.states.clear()
        self.assertTrue(base.exists())  # recreated at the fixed path with the very bytes the run recorded
        self.assertEqual(base.read_bytes(), kept[base])
        with self.assertRaisesRegex(ValueError, 'exists after a reboot'):
            tool.cleanup()
        self.assertTrue(base.exists() and (self.stage / 'canary/live').exists() and (tool.RECEIPTS / 'active.json').exists())
        base.unlink()
        tool.VIEW.mkdir()
        with self.assertRaisesRegex(ValueError, 'exists after a reboot'):
            tool.cleanup()
        tool.VIEW.rmdir()
        run_id = tool.journal()['run']
        leftover = tool.UNIT_DIR / f'.rehearsal-{run_id}-4242-{tool.UNIT}'
        leftover.write_bytes(kept[base])
        with self.assertRaisesRegex(ValueError, 'after a reboot'):
            tool.cleanup()
        self.assertTrue(leftover.exists())
        leftover.unlink()
        copier = tool.journal()['copier']  # a transient unit by this run's name, even running the recorded command
        self.fake.states[copier].update(LoadState='loaded', ActiveState='active')
        self.fake.props[(copier, 'ExecStart')] = f'{{ path={tool.EMPTY_ENV} ; argv[]=' + tool.journal()['copierCommand'] + ' ; ignore_errors=no }'
        with self.assertRaisesRegex(ValueError, 'exists after a reboot'):
            tool.cleanup()
        self.assertEqual(self.fake.verbs('stop'), [])
        self.fake.states.clear()
        self.assertTrue(tool.cleanup()['removedClone'])

    def test_every_stop_checks_the_unit_files_bytes(self):
        tool.start()
        self.loaded(ActiveState='active')
        self.fake.props[(tool.UNIT, 'InvocationID')] = 'f00d'
        launch = tool.unit_files()[1] / tool.LAUNCH
        launch.write_bytes(launch.read_bytes().replace(b'Restart=no', b'Restart=no\nExecStopPost=/bin/rm -rf /srv'))
        with self.assertRaisesRegex(ValueError, 'unknown or changed'):
            tool.stop_owned(tool.journal())
        self.assertFalse(self.fake.verbs('stop'))

    def test_cleanup_without_a_recorded_run_is_a_no_op_and_never_stops_a_unit_of_that_name(self):
        self.assertEqual(tool.cleanup()['note'], 'no recorded rehearsal')
        self.fake.states[tool.UNIT].update(LoadState='loaded', ActiveState='active')
        with self.assertRaisesRegex(ValueError, 'without a recorded run'):
            tool.cleanup()
        self.fake.states.clear()
        tool.VIEW.mkdir(parents=True)
        with self.assertRaisesRegex(ValueError, 'without a recorded run'):
            tool.cleanup()
        tool.VIEW.rmdir()
        drops = tool.unit_files()[1]
        drops.mkdir()
        (drops / 'zz-105-tonswap-campaign-data.conf').write_text('[Service]\n')
        with self.assertRaisesRegex(ValueError, 'unknown or changed'):
            tool.cleanup()
        self.assertTrue((drops / 'zz-105-tonswap-campaign-data.conf').exists())
        self.assertFalse(self.fake.verbs('thaw', 'stop', 'daemon-reload'))

    def test_an_interrupted_clone_leaves_a_recoverable_state(self):
        """A reboot before the clone directory's identity was journaled: nothing proves the directory the run's, so it is
        preserved and reported (the journal stays) until the operator removes it; then cleanup completes."""
        entry = {**self.seed_run('20261126T000000Z'), 'schema': tool.SCHEMA, 'boot': BOOT, 'unitInstalled': True, 'run': '20261126T000000Z', 'copier': tool.COPIER_PREFIX + '20261126T000000Z.service', 'phase': 'cloning', 'unit': tool.UNIT, 'pin': self.pin,
                 'clone': str(self.stage / 'canary/live'), 'view': str(tool.VIEW), 'files': {}}
        tool.write_journal(entry)
        (self.stage / 'canary').mkdir()
        # Without a recorded inode nothing proves it the run's: it is preserved for review, even empty.
        self.assertTrue(tool.cleanup()['unexplained'])
        self.assertTrue((self.stage / 'canary').exists())
        tool.write_journal({**entry, 'scratchPending': True})
        self.assertTrue(tool.cleanup()['unexplained'])
        self.assertTrue((self.stage / 'canary').exists())
        self.assertTrue((tool.RECEIPTS / 'active.json').exists())
        (self.stage / 'canary').rmdir()  # the operator, after review
        self.assertEqual(tool.cleanup()['unexplained'], [])
        self.assertFalse((tool.RECEIPTS / 'active.json').exists())

    def test_a_running_copier_is_stopped_before_its_destination_is_removed(self):
        def interrupted(args):
            (self.stage / 'canary/live/MANIFEST').write_bytes(b'partial')
            raise KeyboardInterrupt
        self.fake.clone = interrupted
        with self.assertRaises(KeyboardInterrupt):
            tool.start()
        journal = json.loads((tool.RECEIPTS / 'active.json').read_text())
        copier = journal['copier']
        self.fake.states[copier].update(ActiveState='active')
        self.fake.props[(copier, 'ExecStart')] = f'{{ path=/usr/bin/python3 ; argv[]=/usr/bin/python3 -I clone.py {self.stage}/canary/other ; }}'
        self.fake.calls.clear()
        with self.assertRaisesRegex(ValueError, 'not the recorded copier'):
            tool.cleanup()
        self.assertFalse(self.fake.verbs('thaw', 'stop'))
        self.fake.props[(copier, 'ExecStart')] = f'{{ path={tool.EMPTY_ENV} ; argv[]={journal["copierCommand"]} ; ignore_errors=no }}'
        tool.cleanup()
        self.assertEqual(self.fake.verbs('stop')[0], ('systemctl', 'stop', copier))
        self.assertFalse((self.stage / 'canary').exists())

    def test_the_journal_is_validated_before_root_acts_on_it(self):
        tool.ensure_receipts()
        good = {'schema': tool.SCHEMA, 'boot': BOOT, 'unitInstalled': True, 'run': '20261126T000000Z', 'copier': tool.COPIER_PREFIX + '20261126T000000Z.service', 'phase': 'failed', 'unit': tool.UNIT, 'pin': self.pin,
                'clone': str(self.stage / 'canary/live'), 'view': str(tool.VIEW), 'files': {}}
        for label, change in {'run path': {'run': '../../etc'}, 'clone path': {'clone': '/srv'}, 'unit': {'unit': 'nginx.service'},
                              'file outside the unit': {'files': {'/etc/passwd': 'a' * 64}}, 'pin': {'pin': '../x'},
                              'identity': {'scratch': ['a', 1]}, 'copier': {'copier': 'nginx.service'}}.items():
            with self.subTest(label):
                tool.write_journal({**good, **change})
                with self.assertRaisesRegex(ValueError, 'unrecognised rehearsal journal'):
                    tool.cleanup()

    # --- what the one-connection kit needs of the tool (fifth review) -----------------------------------------------

    HOOKS = {'executable': '/usr/bin/python3', 'resolved': '/usr/bin/python3.13', 'sha256': 'd' * 64, 'startupHooksComplete': True,
             'startupHooks': [{'path': '/usr/lib/python3/dist-packages/x.pth', 'target': '/usr/lib/python3/dist-packages/x.pth', 'sha256': 'e' * 64}]}

    def receipt_tree(self):
        return sorted((str(path), path.lstat().st_mtime_ns, path.lstat().st_size) for path in tool.RECEIPTS.rglob('*'))

    def test_a_launch_owner_is_recorded_by_start_and_no_other_launch_acts_on_the_run(self):
        mine, other = 'a' * 32, 'b' * 32
        with mock.patch.dict(tool.OWNER, {'token': mine}):
            tool.start()
        journal = tool.RECEIPTS / 'active.json'
        self.assertEqual(json.loads(journal.read_text())['owner'], mine)
        self.loaded(ActiveState='active')
        self.fake.calls.clear()
        before = self.receipt_tree()
        with mock.patch.dict(tool.OWNER, {'token': other}):
            for command in (tool.cleanup, tool.stop_only, tool.status, tool.pause, tool.resume, tool.compare, tool.halt, tool.reference,
                            tool.offline_compare, tool.rollback):
                with self.subTest(command.__name__), self.assertRaisesRegex(ValueError, 'does not belong to this launch'):
                    command()
        self.assertEqual(self.fake.verbs('thaw', 'stop', 'freeze', 'start', 'daemon-reload'), [])
        self.assertEqual(self.receipt_tree(), before)  # nothing written, nothing removed
        with self.assertRaisesRegex(ValueError, 'does not belong to this launch'):
            tool.cleanup()  # an unstamped manual cleanup cannot act on the driver's run either
        with mock.patch.dict(tool.OWNER, {'token': mine}):
            self.cleaned_up()

    def test_a_run_started_by_hand_is_no_launchs_and_a_malformed_owner_is_refused(self):
        tool.start()
        journal = tool.RECEIPTS / 'active.json'
        self.assertNotIn('owner', json.loads(journal.read_text()))
        self.loaded(ActiveState='active')
        self.fake.calls.clear()
        with mock.patch.dict(tool.OWNER, {'token': 'a' * 32}), self.assertRaisesRegex(ValueError, 'does not belong to this launch'):
            tool.cleanup()
        self.assertEqual(self.fake.verbs('thaw', 'stop'), [])
        tool.write_journal({**json.loads(journal.read_text()), 'owner': '../x'})
        with self.assertRaisesRegex(ValueError, 'unrecognised rehearsal journal owner'):
            tool.cleanup()
        with mock.patch.object(tool.os, 'geteuid', return_value=0), self.assertRaisesRegex(ValueError, '--owner must be'):
            tool.main(['--owner', 'A' * 32, 'cleanup'])

    def test_foreign_owner_has_a_distinct_cli_result_for_both_cleanup_and_stop(self):
        with mock.patch.dict(tool.OWNER, {'token': 'a' * 32}):
            tool.start()
        before = self.receipt_tree()
        self.fake.calls.clear()
        for command in ('cleanup', 'stop'):
            with self.subTest(command=command), mock.patch.object(tool.os, 'geteuid', return_value=0), \
                    mock.patch.object(sys, 'flags', mock.Mock(no_site=True, isolated=True)), \
                    mock.patch('builtins.print') as printed, self.assertRaises(SystemExit) as exited:
                tool.main(['--owner', 'b' * 32, command])
            self.assertEqual(exited.exception.code, 3)
            self.assertEqual(json.loads(printed.call_args_list[0].args[0]),
                             {'refusal': 'foreign-owner', 'command': command, 'owner': 'b' * 32})
        self.assertEqual(before, self.receipt_tree())
        self.assertEqual(self.fake.verbs('thaw', 'stop', 'freeze', 'start', 'daemon-reload'), [])

    def pin_fixture_files(self, pin):
        self.install_controller_fixture()
        with tool.as_installed():
            self.files = tool.private_files(self.pin, h.BACKLOG_RUNTIME, hooks=pin)
        self.report['files'] = {str(path): sha(data) for path, data in self.files.items()}
        tool.inspect.return_value = self.report, self.files

    def test_a_pinned_startup_hook_inventory_refuses_start_before_anything_is_written(self):
        pin = tool.hooks_digest(self.HOOKS)
        self.report['interpreter'] = self.HOOKS
        for label, found, wanted, message in (
                ('another inventory', self.HOOKS, '0' * 64, f'is {pin}, not the reviewed {"0" * 64}'),
                ('incomplete', {**self.HOOKS, 'startupHooksComplete': False}, pin, 'inventory is not complete'),
                ('a changed hook', {**self.HOOKS, 'startupHooks': [{**self.HOOKS['startupHooks'][0], 'sha256': 'f' * 64}]}, pin, 'not the reviewed')):
            with self.subTest(label), mock.patch.object(tool, 'interpreter_report', return_value=found), self.assertRaisesRegex(ValueError, message):
                tool.start(wanted)
        tool.inspect.assert_not_called()  # refused before the inspection writes its view
        self.assertFalse(tool.RECEIPTS.exists())
        self.assertEqual(self.fake.calls, [])
        # The inventory this run records is compared too: a change between the two reads writes nothing either.
        self.report['interpreter'] = {**self.HOOKS, 'startupHooks': []}
        with mock.patch.object(tool, 'interpreter_report', return_value=self.HOOKS), self.assertRaisesRegex(ValueError, 'not the reviewed'):
            tool.start(pin)
        self.assertFalse(tool.RECEIPTS.exists())
        self.assertFalse((self.stage / 'canary').exists())
        self.report['interpreter'] = self.HOOKS
        self.pin_fixture_files(pin)
        with mock.patch.object(tool, 'interpreter_report', return_value=self.HOOKS):
            tool.start(pin)
            with self.assertRaisesRegex(ValueError, 'not the reviewed'):
                tool.rollback('0' * 64)  # before it reads the journal
        self.assertEqual(json.loads((tool.RECEIPTS / 'active.json').read_text())['phase'], 'running')
        with mock.patch.object(tool.os, 'geteuid', return_value=0), self.assertRaisesRegex(ValueError, '--startup-hooks-sha256 must be'):
            tool.main(['start', '--startup-hooks-sha256', 'zz'])

    def test_live_read_works_without_a_journal_or_controller_lock(self):
        with mock.patch.object(tool.os, 'geteuid', return_value=0), mock.patch('builtins.print') as output:
            tool.main(['live'])
        report = json.loads(output.call_args.args[0])
        self.assertEqual(tool.indexed(report['live']), 1000)
        tool.health.assert_called_once_with(tool.LIVE_API)
        self.assertEqual(self.fake.calls, [])
        self.assertFalse(tool.RECEIPTS.exists())

    def test_hook_change_during_clone_prevents_private_unit_submission(self):
        self.report['interpreter'] = self.HOOKS
        pin = tool.hooks_digest(self.HOOKS)
        self.pin_fixture_files(pin)
        changed = {**self.HOOKS, 'startupHooks': []}
        with mock.patch.object(tool, 'interpreter_report', side_effect=[self.HOOKS, changed]), self.assertRaisesRegex(ValueError, 'not the reviewed'):
            tool.start(pin)
        self.assertEqual(self.fake.verbs('start'), [])
        self.assertEqual(tool.journal()['phase'], 'failed')
        self.cleaned_up()

    def test_tool_authenticates_the_probe_before_execution_and_requires_a_pin(self):
        altered = self.root / 'startup-hooks.py'
        altered.write_text('raise RuntimeError("unreviewed")')
        with mock.patch.object(tool, 'HOOK_PROBE', altered), mock.patch.object(subprocess, 'run') as execute:
            with self.assertRaisesRegex(ValueError, 'differs from the reviewed implementation'):
                tool.interpreter_report()
            execute.assert_not_called()
        with mock.patch.object(tool.os, 'geteuid', return_value=0), mock.patch.object(tool, 'controller_lock') as lock:
            for command in ('check', 'start', 'rollback'):
                with self.subTest(command), self.assertRaisesRegex(ValueError, 'startup-hooks-sha256 is required'):
                    tool.main([command])
            lock.assert_not_called()

    def test_absence_cannot_certify_unreadable_or_linked_resources(self):
        self.assertEqual(tool.absence()['absent'], tool.ABSENT)
        with mock.patch.object(tool, 'STAGES', self.root / 'missing'), self.assertRaises(FileNotFoundError):
            tool.absence()
        tool.INSPECT_VIEW.parent.mkdir(exist_ok=True)
        tool.INSPECT_VIEW.symlink_to(self.root / 'missing')
        with self.assertRaisesRegex(ValueError, 'interrupted check'):
            tool.absence()
        tool.INSPECT_VIEW.unlink()
        tool.RECEIPTS.mkdir()
        (tool.RECEIPTS / 'active.json').symlink_to(self.root / 'missing')
        with self.assertRaisesRegex(ValueError, 'journal is present'):
            tool.absence()

    def test_cleanup_without_a_journal_reports_what_check_refuses_and_leaves_it(self):
        result = tool.cleanup()
        self.assertEqual((result['unexplained'], result['receiptFoldersLeft']), ([], []))
        self.assertEqual(result['absent'], ['unit files', 'views', 'loaded units', 'transient units', 'private clones', 'journal',
                                            'receipt resources', 'receipt directories'])
        self.assertIn(('systemctl', 'list-units', '--all', '--plain', '--no-legend', tool.TRANSIENT_PREFIX + '*'), self.fake.calls)
        self.fake.copiers = tool.COPIER_PREFIX + '20261128T000000Z.service loaded active running copier'
        result = tool.cleanup()
        self.assertEqual(result['absent'], [])
        self.assertRegex(result['unexplained'][0], 'a rehearsal unit is loaded without a recorded run: ' + re.escape(tool.COPIER_PREFIX))
        self.fake.copiers = ''
        (self.stage / 'canary').mkdir()
        result = tool.cleanup()
        self.assertEqual(result['unexplained'], [f'{self.stage}/canary exists without a recorded run; review it by hand'])
        self.assertEqual(result['absent'], [])
        self.assertTrue((self.stage / 'canary').is_dir())  # left in place for review
        self.assertEqual(self.fake.verbs('thaw', 'stop', 'daemon-reload'), [])

    def test_no_journal_cleanup_inventories_orphan_copies_helpers_and_temporaries_without_removing_them(self):
        tool.start()
        run = tool.run_dir(tool.journal())
        self.loaded(ActiveState='active')
        self.cleaned_up()
        self.assertEqual(tool.absence()['absent'], tool.ABSENT)  # retained receipts have a directory closure record
        reference, helpers = run / 'reference', run / 'tools'
        (reference / 'live').mkdir(parents=True)
        helpers.mkdir()
        interrupted = tool.RECEIPTS / tool.temporary('active.json')
        interrupted.touch()
        unit_tmp = tool.UNIT_DIR / tool.temporary(tool.UNIT)
        unit_tmp.touch()
        expected = {str(item) for item in (reference, helpers, interrupted, unit_tmp)}
        result = tool.cleanup()
        self.assertEqual(set(result['unexplained']), expected)
        self.assertEqual(result['absent'], [])
        self.assertTrue(all(Path(path).exists() for path in expected))
        with mock.patch.object(tool, 'mounts_at_or_below', side_effect=lambda path: [str(helpers)] if path == tool.RECEIPTS else []):
            covered = tool.cleanup()
        self.assertEqual(covered['absent'], [])
        self.assertIn('mount that can hide receipt resources', str(covered['unexplained']))

    def test_no_journal_absence_holds_for_missing_or_changed_receipt_folder_restoration(self):
        tool.start()
        run = tool.run_dir(tool.journal())
        self.loaded(ActiveState='active')
        self.cleaned_up()
        os.chmod(run, tool.OPENED_MODE)
        self.assertEqual(tool.cleanup()['receiptFoldersLeft'], [str(run)])
        closure = run / 'cleanup.json'
        legacy = json.loads(closure.read_text())
        del legacy['restoredReceiptFolders']
        closure.write_text(json.dumps(legacy))
        result = tool.absence()
        self.assertEqual(result['absent'], [])
        self.assertEqual(set(result['receiptFoldersLeft']), {str(run), str(run.parent), str(tool.RECEIPTS)})
        self.assertEqual(stat.S_IMODE(run.stat().st_mode), tool.OPENED_MODE)  # unowned, left in place

    def test_no_journal_absence_refuses_partly_opened_empty_receipt_directories(self):
        tool.RECEIPTS.mkdir(mode=tool.OPENED_MODE)
        os.chmod(tool.RECEIPTS, tool.OPENED_MODE)
        result = tool.cleanup()
        self.assertEqual(result['receiptFoldersLeft'], [str(tool.RECEIPTS)])
        self.assertEqual(result['absent'], [])

    def test_start_cannot_adopt_partly_opened_receipt_directories(self):
        runs = tool.RECEIPTS / 'runs'
        runs.mkdir(parents=True)
        for folder in (tool.RECEIPTS, runs):
            os.chmod(folder, 0o710)
        self.assertEqual(set(tool.absence()['receiptFoldersLeft']), {str(runs), str(tool.RECEIPTS)})
        with self.assertRaisesRegex(ValueError, 'unrestored receipt resources'):
            tool.start()
        self.assertEqual(list(runs.iterdir()), [])
        self.assertFalse((tool.RECEIPTS / 'active.json').exists())
        self.assertEqual(set(tool.absence()['receiptFoldersLeft']), {str(runs), str(tool.RECEIPTS)})

    def test_a_clock_collision_preserves_the_closed_run_and_its_owner(self):
        mine, later = 'a' * 32, 'b' * 32
        stamp = '20261128T120000Z'
        folder = tool.RECEIPTS / 'runs' / stamp
        with mock.patch.object(tool.time, 'strftime', return_value=stamp):
            with mock.patch.dict(tool.OWNER, token=mine):
                tool.start()
                self.loaded(ActiveState='active')
                self.cleaned_up()
            before = {p: p.read_bytes() for p in folder.iterdir()}
            with mock.patch.dict(tool.OWNER, token=later), self.assertRaises(FileExistsError):
                tool.start()
        self.assertFalse((tool.RECEIPTS / 'active.json').exists())
        self.assertEqual({p: p.read_bytes() for p in folder.iterdir()}, before)
        self.assertEqual(json.loads((folder / 'cleanup.json').read_bytes())['owner'], mine)

    def test_a_stage_covering_the_clone_cannot_authorize_cleanup_or_absence(self):
        tool.start()
        self.loaded(ActiveState='active')
        hidden = self.root / 'hidden-stage'
        self.stage.rename(hidden)
        self.stage.mkdir()
        for mount in (self.stage, tool.STAGES, tool.STAGES.parent):
            with self.subTest(mount=mount), mock.patch.object(tool, 'mount_points', return_value=[Path('/'), mount]):
                with self.assertRaisesRegex(ValueError, 'mount that can hide'):
                    tool.cleanup()
                with self.assertRaisesRegex(ValueError, 'mount that can hide'):
                    tool.absence()
        with self.assertRaisesRegex(ValueError, 'stage identity is missing or changed'):
            tool.cleanup()
        self.assertTrue((hidden / 'canary/live').is_dir())
        self.assertTrue((tool.RECEIPTS / 'active.json').exists())
        self.stage.rmdir()
        hidden.rename(self.stage)
        self.cleaned_up()
        with mock.patch.object(tool, 'host_mount_namespace', return_value=False), self.assertRaisesRegex(ValueError, 'host mount namespace'):
            tool.absence()
        self.stage.rename(hidden)
        self.stage.mkdir()
        self.assertEqual(tool.absence()['absent'], [])
        self.assertIn('changed stage identity', str(tool.absence()['unexplained']))

    def test_volatile_view_or_unit_overmount_blocks_even_empty_absence(self):
        for mount in (tool.INSPECT_VIEW.parent, tool.INSPECT_VIEW, tool.UNIT_DIR, tool.UNIT_DIR / tool.UNIT):
            with self.subTest(mount=mount), mock.patch.object(tool, 'mount_points', return_value=[Path('/'), tool.HOST_RUN, mount]):
                for action in (tool.absence, tool.cleanup, tool.start):
                    with self.assertRaisesRegex(ValueError, 'mount that can hide'):
                        action()
                self.assertFalse((tool.RECEIPTS / 'active.json').exists())
        for mounts in ([], [tool.HOST_RUN, tool.HOST_RUN]):
            with mock.patch.object(tool, 'mount_points', return_value=mounts), self.assertRaisesRegex(ValueError, 'single host mount'):
                tool.absence()

    def test_absence_requires_the_reserved_tree_owner_and_directory_after_cleanup(self):
        owner = 'a' * 32
        path = self.root / 'stamp-reservation'
        path.write_text(json.dumps({'owner': owner, 'state': 'never-reserved'}))
        path.chmod(0o600)
        with mock.patch.dict(tool.OWNER, token=owner), path.open('r+b') as reservation:
            tool.start(reservation_fd=reservation.fileno())
            expected = json.loads(path.read_bytes())
            self.assertEqual(expected['identity'], tool.journal()['runIdentity'])
            self.loaded(ActiveState='active')
            self.cleaned_up()
            self.assertEqual(tool.absence(expected)['reservation'], expected)
            self.assertFalse(tool.absence({**expected, 'identity': [0, 1]})['absent'])
            self.assertFalse(tool.absence({'owner': owner, 'state': 'never-reserved'})['absent'])
            closure = tool.RECEIPTS / 'runs' / expected['run'] / 'cleanup.json'
            value = json.loads(closure.read_bytes())
            closure.write_text(json.dumps({**value, 'owner': 'b' * 32}))
            self.assertFalse(tool.absence(expected)['absent'])
            closure.write_text(json.dumps(value))
            tool.RECEIPTS.rename(self.root / 'moved-receipts')
            self.assertFalse(tool.absence(expected)['absent'])

    def test_unrecorded_numbered_receipts_hold_zero_attempt_closure(self):
        tool.start()
        folder = tool.run_dir(tool.journal())
        self.loaded(ActiveState='active')
        self.cleaned_up()
        names = ['comparator-session-999.json', 'offline-compare-rollback-1.json']
        for name in names:
            (folder / name).write_text('{}')
        result = tool.absence()
        self.assertCountEqual(result['unexplained'], [str(folder / name) for name in names])
        self.assertEqual(result['absent'], [])

    def test_absence_rejects_output_directories_from_unrecorded_attempts(self):
        tool.start()
        folder = tool.run_dir(tool.journal())
        self.loaded(ActiveState='active')
        self.cleaned_up()
        out = folder / 'offline-session-999'
        out.mkdir(mode=0o700)
        result = tool.absence()
        self.assertEqual(result['unexplained'], [str(out)])
        self.assertEqual(result['absent'], [])
        with self.assertRaisesRegex(ValueError, 'unexplained or unrestored receipt resources'):
            tool.start()
        self.assertTrue(out.exists())

    def test_stop_only_stops_the_proven_writer_without_writing_when_the_receipt_area_is_full(self):
        with self.assertRaisesRegex(ValueError, 'no recorded rehearsal'):
            tool.stop_only()
        tool.start()
        self.loaded(ActiveState='active', FreezerState='frozen')
        self.fake.calls.clear()
        before = self.receipt_tree()
        with mock.patch.object(tool, 'atomic', side_effect=OSError(errno.ENOSPC, 'No space left on device')):
            with self.assertRaises(OSError):
                tool.cleanup()  # it cannot record that it began: nothing is stopped
            self.assertEqual(self.fake.verbs('thaw', 'stop'), [])
            result = tool.stop_only()
        self.assertEqual(self.fake.verbs('thaw', 'stop'), [('systemctl', 'thaw', tool.UNIT), ('systemctl', 'stop', tool.UNIT)])
        self.assertEqual((result['units'][tool.UNIT], result['journalKept']), ('inactive', True))
        self.assertEqual(self.receipt_tree(), before)  # no journal transition, no receipt, no temporary
        self.assertEqual(json.loads((tool.RECEIPTS / 'active.json').read_text())['phase'], 'running')
        # It never stops what it cannot prove this run's.
        self.loaded(ActiveState='active')
        self.fake.props[(tool.UNIT, 'InvocationID')] = 'beef'
        self.fake.calls.clear()
        self.assertIn('runs another invocation', tool.stop_only()['unresolved'][tool.UNIT])
        self.assertEqual(self.fake.verbs('thaw', 'stop'), [])
        self.fake.props[(tool.UNIT, 'InvocationID')] = 'f00d'
        self.cleaned_up()  # the journal and the files stayed for cleanup

    def test_stop_only_stops_the_proven_writer_first_and_reports_each_unproven_helper(self):
        tool.start()
        self.loaded(ActiveState='active')
        entry = tool.journal()
        keeper = tool.keeper_unit(entry['run'], 'session')
        entry['keeper'] = {'unit': keeper, 'command': tool.KEEPER_COMMAND, 'after': tool.UNIT}
        tool.write_journal(entry)
        for unit in (entry['copier'], keeper):
            self.fake.states[unit].update(LoadState='loaded', ActiveState='active')
            self.fake.exec[unit]['ExecStart'] = ['/bin/sleep 888']
        self.fake.calls.clear()
        before = self.receipt_tree()
        result = tool.stop_only()
        self.assertEqual(result['units'][tool.UNIT], 'inactive')
        self.assertEqual(set(result['unresolved']), {entry['copier'], keeper})
        self.assertEqual(self.fake.verbs('thaw', 'stop'), [('systemctl', 'stop', tool.UNIT)])
        self.assertEqual(self.receipt_tree(), before)
        with mock.patch.object(tool.os, 'geteuid', return_value=0), mock.patch.object(tool, 'stop_only', return_value=result), \
                mock.patch('builtins.print') as output, self.assertRaises(SystemExit) as failed:
            tool.main(['stop'])
        self.assertEqual(failed.exception.code, 1)
        self.assertEqual(json.loads(output.call_args_list[0].args[0]), result)

    def test_stop_only_stops_nothing_of_another_boot(self):
        tool.start()
        self.loaded(ActiveState='inactive')
        for path in (*self.files, tool.unit_files()[1]):
            path.unlink() if path.is_file() else path.rmdir()
        for path in sorted(tool.VIEW.iterdir()):
            path.unlink()
        tool.VIEW.rmdir()
        self.fake.states.clear()
        (self.root / 'boot_id').write_text('5e1f0c2a-0000-4000-8000-000000000002\n')
        self.fake.calls.clear()
        result = tool.stop_only()
        self.assertEqual((result['units'], result['journalKept']), ({}, True))
        self.assertEqual(self.fake.verbs('thaw', 'stop', 'cancel'), [])

    def test_an_interruption_of_the_start_request_is_held_until_its_job_is_journaled(self):
        """The driver's SIGINT (or Ctrl-C) between systemd accepting the start and the tool journaling its job: held until the
        job is on record, so the tool's own compensation proves the unit by that job and stops it."""
        real_run = self.fake.__call__

        def interrupted(*args, timeout=90):
            out = real_run(*args, timeout=timeout)
            if args == ('systemctl', 'daemon-reload') and tool.unit_files()[0].exists():
                self.loaded()
            if args[:2] == ('systemctl', '--show-transaction'):
                os.kill(os.getpid(), signal.SIGINT)  # PID 1 has the job; the tool has not read it yet
                time.sleep(0.2)
            return out
        with mock.patch.object(tool, 'run', side_effect=interrupted), self.assertRaises(KeyboardInterrupt):
            tool.start()
        journal = json.loads((tool.RECEIPTS / 'active.json').read_text())
        self.assertEqual((journal['phase'], journal['startJob']), ('failed', self.fake.job))
        self.assertIn(('systemctl', 'stop', tool.UNIT), self.fake.verbs('stop'))  # proven by the journaled job, then stopped
        self.assertNotIn('stopError', journal)
        self.assertEqual(signal.pthread_sigmask(signal.SIG_BLOCK, []), set())  # nothing stays blocked
        self.assertIs(signal.getsignal(signal.SIGINT), signal.default_int_handler)
        self.cleaned_up()


class IdentityTests(Rig):
    def setUp(self):
        super().setUp()
        tool.VIEW.mkdir(parents=True)
        for name in ('90-calendar.conf', 'zz-116-stats-backlog.conf'):
            (tool.VIEW / name).write_text('[Service]\n')
        self.proc = self.root / 'proc/4242'
        seen = self.proc / 'root' / str(tool.LIVE_DIR)[1:]
        seen.parent.mkdir(parents=True)
        seen.symlink_to(tool.VIEW)
        self.environ = b'PORT=4041\0WORKER_METRICS_PORT=9471\0HOST=127.0.0.1\0WORKER_METRICS_HOST=127.0.0.1\0'
        (self.proc / 'environ').write_bytes(self.environ)
        self.fake.sockets = ('LISTEN 0 511 127.0.0.1:4041 0.0.0.0:* users:(("node",pid=4242,fd=20))\n'
                             'LISTEN 0 511 127.0.0.1:9471 0.0.0.0:* users:(("node",pid=4242,fd=21))')

    def test_worker_identity_runs_as_installed_and_requires_loopback_listeners_and_the_view(self):
        seen = []
        def identity(unit, database):
            seen.append((unit, database, h.LIVE_DIR))
            return 4242
        with mock.patch.object(h, 'worker_identity', side_effect=identity):
            self.assertEqual(tool.private_identity(self.stage / 'canary/live'), (4242, ['127.0.0.1:4041', '127.0.0.1:9471']))
            self.assertEqual(seen, [(tool.UNIT, self.stage / 'canary/live', tool.VIEW)])
            # The combined entry point serves /metrics on its API socket and opens no separate metrics listener.
            saved = self.fake.sockets
            self.fake.sockets = saved.splitlines()[0]
            self.assertEqual(tool.private_identity(self.stage / 'canary/live'), (4242, ['127.0.0.1:4041']))
            self.fake.sockets = saved
            self.assertIs(h.LIVE_DIR, self.live)
            refusals = {
                'wildcard listener': ('sockets', self.fake.sockets.replace('127.0.0.1:4041', '0.0.0.0:4041')),
                'foreign listener': ('sockets', self.fake.sockets.replace('pid=4242,fd=21', 'pid=9,fd=21')),
                'no API listener': ('sockets', self.fake.sockets.splitlines()[1]),
            }
            for label, (attribute, value) in refusals.items():
                saved = getattr(self.fake, attribute)
                setattr(self.fake, attribute, value)
                with self.subTest(label), mock.patch.object(tool, 'IDENTITY_TIMEOUT', 0), self.assertRaises(ValueError):
                    tool.private_identity(self.stage / 'canary/live')
                setattr(self.fake, attribute, saved)
            for environ in (self.environ.replace(b'PORT=4041', b'PORT=4039'), self.environ.replace(b'HOST=127.0.0.1\0', b'')):
                (self.proc / 'environ').write_bytes(environ)
                with mock.patch.object(tool, 'IDENTITY_TIMEOUT', 0), self.assertRaisesRegex(ValueError, 'does not select'):
                    tool.private_identity(self.stage / 'canary/live')
            (self.proc / 'environ').write_bytes(self.environ)
            (tool.VIEW / 'zz-117-extra.conf').write_text('')
            (self.root / 'elsewhere').mkdir()
            (self.proc / 'root' / str(tool.LIVE_DIR)[1:]).unlink()
            (self.proc / 'root' / str(tool.LIVE_DIR)[1:]).symlink_to(self.root / 'elsewhere')
            with mock.patch.object(tool, 'IDENTITY_TIMEOUT', 0), self.assertRaisesRegex(ValueError, 'does not see the as-installed'):
                tool.private_identity(self.stage / 'canary/live')

    def test_identity_is_retried_while_the_writer_starts(self):
        self.fake.states[tool.UNIT].update(ActiveState='active')
        attempts = iter([ValueError('writer has no open files in the selected database'), 4242])
        def identity(unit, database):
            outcome = next(attempts)
            if isinstance(outcome, Exception):
                raise outcome
            return outcome
        with mock.patch.object(h, 'worker_identity', side_effect=identity), mock.patch.object(tool.time, 'sleep') as sleep:
            self.assertEqual(tool.private_identity(self.stage / 'canary/live')[0], 4242)
            sleep.assert_called_once_with(5)
        self.fake.states[tool.UNIT].update(ActiveState='failed')
        with mock.patch.object(h, 'worker_identity', side_effect=ValueError('unexpected writer executable root')):
            with self.assertRaisesRegex(ValueError, 'executable root'):
                tool.private_identity(self.stage / 'canary/live')


def healthy(indexed, lag=0, ready=True):
    """A writer's _health: ready, at a height, with its finalized head `lag` blocks ahead."""
    return {'workerLag': lag, 'workerReady': ready, 'workerLatestIndexedBlock': indexed, 'workerLatestFinalizedBlock': indexed + lag}


def observation(private=100, live=100, lag=0, ready=True, found=(), gauges=None, same=True, failures=(), live_lag=0):
    return {'unit': {'ActiveState': 'active', 'FreezerState': 'running'}, 'sameInvocation': same,
            'private': {'health': {**healthy(private, lag), 'workerReady': ready}, 'capabilities': {'indexedBlock': private, 'coreViewsReady': ready}},
            'live': {'capabilities': {'indexedBlock': live}, 'health': healthy(live, live_lag)}, 'sessions': list(found), 'failures': list(failures),
            'metrics': gauges or {name: 0.0 for name in tool.METRIC_NAMES}}


def endpoint(indexed=None, finalized=None):
    return {'capabilities': {'indexedBlock': indexed},
            'health': {'workerLatestFinalizedBlock': finalized, 'workerLatestIndexedBlock': indexed, 'workerReady': True,
                       'workerLag': (finalized - indexed) if isinstance(indexed, int) and isinstance(finalized, int) else None}}


class PauseResumeTests(Rig):
    def setUp(self):
        super().setUp()
        tool.write_journal({**self.seed_run('20261126T000000Z'), 'schema': tool.SCHEMA, 'boot': BOOT, 'unitInstalled': True, 'run': '20261126T000000Z', 'copier': tool.COPIER_PREFIX + '20261126T000000Z.service', 'phase': 'running', 'unit': tool.UNIT, 'pin': self.pin,
                            'clone': str(self.stage / 'canary/live'), 'view': str(tool.VIEW), 'invocation': 'f00d', 'invocationWitnessed': True, 'files': {}})
        self.fake.states[tool.UNIT].update(ActiveState='active', LoadState='loaded')
        self.fake.props.update({(tool.UNIT, 'InvocationID'): 'f00d', (tool.UNIT, 'FragmentPath'): str(tool.unit_files()[0]),
                                (tool.UNIT, 'DropInPaths'): ''})

    def pause(self, private=1000, finalized=1002, seen=None):
        idle = {'capabilities': {'indexedBlock': private, 'coreViewsReady': True}, 'health': {'workerLatestFinalizedBlock': private}}
        replies = {tool.API: idle, tool.LIVE_API: endpoint(1001, finalized)}
        with mock.patch.object(tool, 'observe', return_value=seen or observation(private=private, live=1001)), \
                mock.patch.object(tool, 'health', side_effect=lambda port: replies[port]), mock.patch.object(tool.time, 'sleep'):
            return tool.pause()

    def test_pause_requires_a_caught_up_private_writer_and_bounds_its_height_after_the_freeze(self):
        for label, seen in {'behind': observation(private=90), 'lagging': observation(lag=5), 'core pending': observation(ready=False),
                            'already drained': observation(found=[{'first': 1, 'last': 70}]), 'failed': observation(failures=['x']),
                            'another invocation': observation(same=False)}.items():
            with self.subTest(label), self.assertRaises(ValueError):
                self.pause(seen=seen)
        self.assertFalse(self.fake.verbs('freeze'))
        result = self.pause(private=1000, finalized=1003)
        self.assertEqual((result['privateIndexed'], result['finalizedAfterFreeze'], result['bound']), (1000, 1003, 1003))
        self.assertLess(result['secondsSinceIdle'], 1)
        self.assertEqual(self.fake.states[tool.UNIT]['FreezerState'], 'frozen')
        self.assertEqual(tool.journal()['phase'], 'paused')

    def test_an_interrupted_freeze_is_finished_by_rerunning_pause(self):
        idle = {'capabilities': {'indexedBlock': 1000, 'coreViewsReady': True}, 'health': {'workerLatestFinalizedBlock': 1000}}
        replies = iter([idle, OSError('live writer timed out')])
        def reply(port):
            outcome = next(replies)
            if isinstance(outcome, Exception):
                return {'error': str(outcome)}
            return outcome
        with mock.patch.object(tool, 'observe', return_value=observation(private=1000, live=1001)), \
                mock.patch.object(tool, 'health', side_effect=reply), self.assertRaisesRegex(ValueError, 'rerun pause to finish it'):
            tool.pause()
        self.assertEqual((tool.journal()['phase'], self.fake.states[tool.UNIT]['FreezerState']), ('pausing', 'frozen'))
        with mock.patch.object(tool, 'health', return_value=endpoint(1002, 1004)):
            result = tool.pause()
        self.assertEqual((result['bound'], tool.journal()['phase']), (1004, 'paused'))
        self.assertEqual(len(self.fake.verbs('freeze')), 1)

    def test_pause_freezes_only_at_an_idle_moment(self):
        busy = iter([{'capabilities': {'indexedBlock': 999, 'coreViewsReady': True}, 'health': {'workerLatestFinalizedBlock': 1000}},
                     {'capabilities': {'indexedBlock': 1000, 'coreViewsReady': False}, 'health': {'workerLatestFinalizedBlock': 1000}},
                     {'capabilities': {'indexedBlock': 1000, 'coreViewsReady': True}, 'health': {'workerLatestFinalizedBlock': 1000}}])
        reply = lambda port: next(busy) if port == tool.API else endpoint(1001, 1001)
        with mock.patch.object(tool, 'observe', return_value=observation(private=1000, live=1001)), \
                mock.patch.object(tool, 'health', side_effect=reply), mock.patch.object(tool.time, 'sleep') as sleep:
            self.assertEqual(tool.pause()['privateIndexed'], 1000)
        self.assertEqual(sleep.call_count, 2)
        self.assertEqual(self.fake.verbs('freeze'), [('systemctl', 'freeze', tool.UNIT)])

    def test_resume_waits_for_more_than_threshold_plus_margin_blocks_beyond_the_bound(self):
        self.pause(private=1000, finalized=1002)
        need = int(h.BACKLOG_THRESHOLD[1]) + tool.MARGIN
        self.assertEqual(need, 72)
        with mock.patch.object(tool, 'health', return_value=endpoint(1002 + need)):
            with self.assertRaisesRegex(ValueError, 'backlog by height is 72 blocks; it must exceed 72'):
                tool.resume()
        self.assertEqual(self.fake.states[tool.UNIT]['FreezerState'], 'frozen')
        heights = iter([1050, 1060, 1075, 1075, 1075])
        with mock.patch.object(tool, 'health', side_effect=lambda port: endpoint(next(heights), 1076)), mock.patch.object(tool.time, 'sleep'):
            result = tool.resume(wait=600)
        self.assertEqual((result['gapByHeight'], result['required'], result['liveFinalized']), (73, 73, 1076))
        self.assertEqual(self.fake.states[tool.UNIT]['FreezerState'], 'running')
        self.assertEqual(tool.journal()['phase'], 'resumed')
        with self.assertRaisesRegex(ValueError, 'rehearsal is resumed'):
            tool.resume()

    def test_an_interrupted_thaw_is_finished_by_rerunning_resume(self):
        self.pause()
        entry = tool.journal()
        entry.update(phase='resuming', resuming={'live': endpoint(1100, 1100), 'gapByHeight': 98, 'thawAt': 5.0})
        tool.write_journal(entry)
        self.fake.states[tool.UNIT].update(FreezerState='running')
        result = tool.resume()
        self.assertEqual((result['gapByHeight'], result['thawedAt'], tool.journal()['phase']), (98, 5.0, 'resumed'))
        self.assertFalse(self.fake.verbs('thaw'))

    def test_a_late_unhealthy_live_only_sample_refuses_even_with_sufficient_backlog(self):
        self.pause()
        ready = endpoint(2000, 2000)
        unhealthy = endpoint(2000, 2050)
        with mock.patch.object(tool, 'health', side_effect=[ready, ready, unhealthy]) as read:
            with self.assertRaisesRegex(ValueError, 'immediately before the thaw'):
                tool.resume()
        self.assertEqual(read.call_args.args, (tool.LIVE_API,))
        self.assertEqual(self.fake.states[tool.UNIT]['FreezerState'], 'frozen')
        self.assertFalse(self.fake.verbs('thaw'))

    def test_advancing_head_proof_must_still_be_fresh_under_lock_at_thaw(self):
        self.pause()
        now = [100]
        def delayed(port):
            now[0] += 30
            return endpoint(2000, 2000)
        with mock.patch.object(tool.time, 'monotonic', side_effect=lambda: now[0]), mock.patch.object(tool, 'health', side_effect=delayed):
            with self.assertRaisesRegex(tool.AdvanceExpired, 'expired before the thaw'):
                tool.resume(advance_head=2000, advance_expires=175)
        self.assertEqual(now[0], 190)
        self.assertEqual(self.fake.states[tool.UNIT]['FreezerState'], 'frozen')
        self.assertFalse(self.fake.verbs('thaw'))
        with mock.patch.object(tool.time, 'monotonic', return_value=190), mock.patch.object(tool, 'health', return_value=endpoint(2000, 2000)):
            with self.assertRaisesRegex(ValueError, 'head regressed'):
                tool.resume(advance_head=2001, advance_expires=265)
            self.assertFalse(self.fake.verbs('thaw'))
            result = tool.resume(advance_head=2000, advance_expires=265)
        self.assertEqual((result['advanceHead'], result['advanceExpires']), (2000, 265))
        self.assertEqual(self.fake.verbs('thaw'), [('systemctl', 'thaw', tool.UNIT)])

    def test_controller_idle_refuses_queued_jobs_even_when_units_are_inactive(self):
        for unit in (tool.ADMISSION, tool.CANARY, tool.TIMER):
            with self.subTest(unit=unit):
                self.fake.states[unit].update(ActiveState='inactive', Job='17', JobType='start')
                with self.assertRaisesRegex(ValueError, 'still has a queued job'):
                    tool.controller_idle()
                self.fake.states[unit].pop('Job')
        tool.controller_idle()

    def test_first_unhealthy_or_stale_awaited_sample_after_two_bad_reads_stops_writer(self):
        for live, at in (({'health': healthy(1400, ready=False)}, 99), (endpoint(1400, 1400), 0), (endpoint(1390, 1390), 99)):
            sample = {**observation(), 'live': live}
            with self.subTest(live=live), mock.patch.object(tool.time, 'monotonic', return_value=100), \
                    mock.patch.object(tool, 'observe', return_value=sample) as read, \
                    mock.patch.object(tool, 'stop_for_live', side_effect=ValueError('stopped on third read')) as stop, \
                    self.assertRaisesRegex(ValueError, 'stopped on third read'):
                tool.status(wait_caught_up=100, prior_failures=2, prior_head=1400, prior_at=at)
            read.assert_called_once()
            stop.assert_called_once()

    def test_an_interrupted_thaw_of_a_frozen_writer_is_rechecked_before_thawing(self):
        self.pause()
        entry = tool.journal()
        entry.update(phase='resuming', resuming={'live': endpoint(1100, 1100), 'gapByHeight': 98, 'thawAt': 5.0})
        tool.write_journal(entry)
        self.fake.states[tool.TIMER].update(ActiveState='active')
        with mock.patch.object(tool, 'health', return_value=endpoint(5000)), self.assertRaisesRegex(ValueError, tool.TIMER):
            tool.resume()
        self.fake.states[tool.TIMER].update(ActiveState='inactive')
        with mock.patch.object(tool, 'health', return_value=endpoint(1010)), self.assertRaisesRegex(ValueError, 'must exceed'):
            tool.resume()
        self.assertFalse(self.fake.verbs('thaw'))
        with mock.patch.object(tool, 'health', return_value=endpoint(5000, 5000)):
            self.assertEqual(tool.resume()['gapByHeight'], 3998)
        self.assertEqual(self.fake.verbs('thaw'), [('systemctl', 'thaw', tool.UNIT)])

    def test_resume_rechecks_the_run_the_writer_and_the_controller_before_thawing(self):
        self.pause()
        cases = {'another invocation': lambda: self.fake.props.__setitem__((tool.UNIT, 'InvocationID'), 'beef'),
                 'thawed': lambda: self.fake.states[tool.UNIT].update(FreezerState='running'),
                 'admission timer': lambda: self.fake.states[tool.TIMER].update(ActiveState='active'),
                 'pending admission': lambda: tool.PENDING.write_text('{}')}
        for label, make in cases.items():
            with self.subTest(label):
                make()
                with mock.patch.object(tool, 'health', return_value=endpoint(5000)), self.assertRaises(ValueError):
                    tool.resume()
                self.assertNotIn(('systemctl', 'thaw', tool.UNIT), self.fake.verbs('thaw'))
                self.fake.props[(tool.UNIT, 'InvocationID')] = 'f00d'
                self.fake.states[tool.UNIT].update(FreezerState='frozen')
                self.fake.states[tool.TIMER].update(ActiveState='inactive')
                tool.PENDING.unlink(missing_ok=True)


class SessionTests(Rig):
    def test_session_lines_are_paired_from_the_writers_journal(self):
        lines = [
            'Failed to refresh the complete Stats core at SORA block 28600050 Error: before the pause',
            'Indexed SORA block 28600025/28600030',
            'Failed to index finalized block 28600101 Error: RPC timed out',
            'Stats backlog of 75 finalized blocks exceeds 64; indexing from SORA block 28600101 with backfill semantics',
            'Indexed SORA block 28600150/28600175 (Stats backlog)',
            'Stats backlog indexed through SORA block 28600181; resuming one complete refresh per block',
            'Failed to refresh the complete Stats core at SORA block 28600190 Error: x',
            'Stats backlog of 4000 finalized blocks exceeds 64; indexing from SORA block 28600200 with backfill semantics',
            'Stats backlog session reached its 3600-block bound at SORA block 28603799; published the core and continuing',
            'Stats backlog of 400 finalized blocks exceeds 64; indexing from SORA block 28603800 with backfill semantics',
            'Failed to drain finalized blocks Error: y',
            'Failed to persist the Stats cursor Error: disk']
        self.fake.journal = '\n'.join(f'{100 + i}.000000 host node[7]: {line}' for i, line in enumerate(lines))
        found = tool.sessions('f00d', thawed=101.5)
        self.assertEqual(found['sessions'], [
            {'backlog': 75, 'threshold': 64, 'first': 28600101, 'last': 28600181, 'bounded': False},
            {'backlog': 4000, 'threshold': 64, 'first': 28600200, 'last': 28603799, 'bounded': True},
            {'backlog': 400, 'threshold': 64, 'first': 28603800, 'last': None}])
        self.assertEqual(len(found['failures']), 4)
        late = tool.sessions('f00d', thawed=100 + len(lines) - 1.5)
        self.assertIn('Failed to persist the Stats cursor Error: disk', late['failures'])
        self.assertIn('before the pause', found['failures'][0])
        self.assertEqual(found['beforeSession'], ['Failed to index finalized block 28600101 Error: RPC timed out'])
        self.assertIn(('journalctl', '_SYSTEMD_INVOCATION_ID=f00d', '-o', 'short-unix', '--no-pager'), self.fake.calls)
        self.assertEqual(tool.sessions(None), {'sessions': [], 'failures': [], 'beforeSession': []})

    def test_a_session_is_complete_only_when_single_closed_published_failure_free_and_both_gauges_are_zero(self):
        session = [{'first': 101, 'last': 181}]
        done = {'indexer_worker_stats_backlog_sessions_total': 1.0, 'indexer_worker_stats_backlog_active': 0.0,
                'indexer_worker_stats_core_refresh_owed': 0.0}
        self.assertTrue(tool.session_complete(observation(private=182, found=session, gauges=done)))
        for label, seen in {
            'open': observation(private=182, found=[{'first': 101, 'last': None}], gauges=done),
            'two sessions': observation(private=500, found=session + [{'first': 300, 'last': 400}], gauges={**done, 'indexer_worker_stats_backlog_sessions_total': 2.0}),
            'active': observation(private=182, found=session, gauges={**done, 'indexer_worker_stats_backlog_active': 1.0}),
            'owed': observation(private=182, found=session, gauges={**done, 'indexer_worker_stats_core_refresh_owed': 1.0}),
            'gauge not published': observation(private=182, found=session, gauges={**done, 'indexer_worker_stats_core_refresh_owed': None}),
            'no counter': observation(private=182, found=session, gauges={**done, 'indexer_worker_stats_backlog_sessions_total': None}),
            'failure line': observation(private=182, found=session, gauges=done, failures=['Failed to index finalized block 150']),
            'another invocation': observation(private=182, found=session, gauges=done, same=False),
            'core pending': observation(private=182, ready=False, found=session, gauges=done),
            'not past the session': observation(private=180, found=session, gauges=done),
        }.items():
            with self.subTest(label):
                self.assertFalse(tool.session_complete(seen))

    def test_metrics_report_an_unpublished_series_as_absent(self):
        text = (b'indexer_worker_stats_backlog_sessions_total 1\nindexer_worker_stats_backlog_active 0\n'
                b'indexer_worker_stats_core_refresh_owed{} 0\nindexer_worker_stats_backlog_blocks_total 81\nother 5\n')
        with mock.patch.object(tool, 'http', return_value=text) as http:
            self.assertEqual(tool.metrics(9471), {'indexer_worker_stats_backlog_sessions_total': 1.0, 'indexer_worker_stats_backlog_active': 0.0,
                                                  'indexer_worker_stats_core_refresh_owed': 0.0, 'indexer_worker_stats_backlog_blocks_total': 81.0})
            http.assert_called_once_with('http://127.0.0.1:9471/metrics', timeout=5)
        with mock.patch.object(tool, 'http', return_value=b'other 1\n'):
            self.assertIsNone(tool.metrics(9471)['indexer_worker_stats_backlog_active'])

    def test_waiting_status_fails_when_its_condition_does_not_hold_in_time(self):
        tool.write_journal({**self.seed_run('20261126T000000Z'), 'schema': tool.SCHEMA, 'boot': BOOT, 'unitInstalled': True, 'run': '20261126T000000Z', 'copier': tool.COPIER_PREFIX + '20261126T000000Z.service', 'phase': 'resumed', 'unit': tool.UNIT, 'pin': self.pin,
                            'clone': str(self.stage / 'canary/live'), 'view': str(tool.VIEW), 'invocation': 'f00d', 'invocationWitnessed': True, 'files': {}})
        with mock.patch.object(tool, 'observe', return_value=observation(found=[{'first': 1, 'last': None}])), \
                mock.patch.object(tool.time, 'sleep'), mock.patch.object(tool.time, 'monotonic', side_effect=[0, 0, 0, 0, 100]):
            with self.assertRaisesRegex(ValueError, 'did not hold in time'):
                tool.status(wait_session=10)
        self.assertTrue((tool.RECEIPTS / 'runs/20261126T000000Z/observations.jsonl').read_text())

    def test_waiting_status_stops_the_private_writer_when_the_live_writer_falls_behind(self):
        tool.write_journal({**self.seed_run('20261126T000000Z'), 'schema': tool.SCHEMA, 'boot': BOOT, 'unitInstalled': True, 'run': '20261126T000000Z', 'copier': tool.COPIER_PREFIX + '20261126T000000Z.service', 'phase': 'resumed', 'unit': tool.UNIT, 'pin': self.pin,
                            'clone': str(self.stage / 'canary/live'), 'view': str(tool.VIEW), 'invocation': 'f00d', 'invocationWitnessed': True, 'files': {}})
        lagging = observation(found=[{'first': 1, 'last': None}], live_lag=40)
        fine = observation(found=[{'first': 1, 'last': None}], live_lag=1)
        unready = {**fine, 'live': {'capabilities': {}, 'health': healthy(100, 1, ready=False)}}
        sequence = iter([lagging, unready, fine, lagging, lagging, unready])
        self.fake.states[tool.UNIT].update(LoadState='loaded', ActiveState='active')
        self.fake.props.update({(tool.UNIT, 'FragmentPath'): str(tool.unit_files()[0]), (tool.UNIT, 'DropInPaths'): '',
                                (tool.UNIT, 'InvocationID'): 'f00d'})
        with mock.patch.object(tool, 'observe', side_effect=lambda entry: next(sequence)), mock.patch.object(tool.time, 'sleep'):
            with self.assertRaisesRegex(ValueError, 'the private writer was stopped'):
                tool.status(wait_session=3600)
        self.assertEqual(self.fake.verbs('stop'), [('systemctl', 'stop', tool.UNIT)])
        self.assertEqual(tool.journal()['phase'], 'stopped')
        self.assertEqual(tool.live_behind({'live': {'error': 'refused'}}), True)
        # Under the lock it rechecks the run: a replaced writer is never stopped.
        tool.write_journal({**tool.journal(), 'phase': 'resumed'})
        self.fake.props[(tool.UNIT, 'InvocationID')] = 'beef'
        self.fake.calls.clear()
        sequence = iter([lagging] * 3)
        with mock.patch.object(tool, 'observe', side_effect=lambda entry: next(sequence)), mock.patch.object(tool.time, 'sleep'):
            with self.assertRaisesRegex(ValueError, 'was not stopped'):
                tool.status(wait_session=3600)
        self.assertFalse(self.fake.verbs('stop'))


class PacingTests(unittest.TestCase):
    def test_live_requests_stay_at_two_per_second_after_the_burst(self):
        clock = {'now': 1000.0}
        def sleep(seconds):
            clock['now'] += seconds
        with mock.patch.dict(tool.PACE, {'tokens': float(tool.LIVE_BURST), 'at': 1000.0, 'limit': None, 'remaining': None, 'reset': 0.0}), \
                mock.patch.object(tool.time, 'monotonic', side_effect=lambda: clock['now']), \
                mock.patch.object(tool.time, 'sleep', side_effect=sleep):
            for _ in range(tool.LIVE_BURST):
                tool.pace(tool.LIVE_API)
            start = clock['now']
            for _ in range(100):
                tool.pace(tool.LIVE_API)
            self.assertAlmostEqual(100 / (clock['now'] - start), tool.LIVE_RATE, delta=0.05)
            before = clock['now']
            tool.pace(tool.API)  # the private writer is not paced
            self.assertEqual(clock['now'], before)

    def test_the_shared_budget_pauses_below_half(self):
        slept = []
        with mock.patch.dict(tool.PACE, {'tokens': 5.0, 'at': 0.0, 'limit': 600, 'remaining': 200, 'reset': 0.0}), \
                mock.patch.object(tool.time, 'monotonic', return_value=0.0), mock.patch.object(tool.time, 'time', return_value=-10.0), \
                mock.patch.object(tool.time, 'sleep', side_effect=slept.append):
            tool.pace(tool.LIVE_API)
        self.assertEqual(slept, [11.0])


class FakeWriter:
    """A GraphQL endpoint holding rows by collection and serving the tool's reads 100 rows at a time."""

    def __init__(self, head):
        self.head, self.rows, self.current, self.refuse = head, defaultdict(list), {}, {}

    def answer(self, query, variables):
        if '_health' in query:
            return {'data': {'_health': healthy(self.head), 'indexerCapabilities': {
                'indexedBlock': self.head, 'indexedBlockHash': f'0x{self.head:064x}', 'coreViewsReady': True}}}
        if 'publicBurnActivity' in query:
            return {'data': self.current}
        name = query.split('data: ', 1)[1].split('(', 1)[0]
        kind = re.search(r'type: \{equalTo: (\w+)\}', query)
        rows = [r for r in self.rows[name] if kind is None or r.get('type') == kind.group(1)]
        if name in self.refuse:
            return {'errors': [{'message': self.refuse[name]}]}
        if 'first' in variables:
            rows = sorted((r for r in rows if r.get('id', '').startswith('block-') and
                           variables['first'] <= int(r['id'][6:]) <= variables['last']), key=lambda r: int(r['id'][6:]))
        if 'floor' in variables:
            rows = sorted((r for r in rows if r.get('module') == 'bridgeMultisig' and r['timestamp'] > variables['floor']),
                          key=lambda r: r['timestamp'])
        elif name == 'historyElements':
            rows = [r for r in rows if r.get('module') != 'bridgeMultisig']
        if 'pool' in variables:
            rows = [r for r in rows if r.get('poolId') == variables['pool']]
        if 'asset' in variables:
            rows = [r for r in rows if variables['asset'] in r.get('dataAssets', [])]
        if 'start' in variables:
            rows = [r for r in rows if variables['start'] <= r['timestamp'] <= variables['end']]
        offset = int(variables.get('after') or 0)
        page = rows[offset:offset + 100]
        return {'data': {'data': {'nodes': page, 'pageInfo': {'hasNextPage': offset + 100 < len(rows), 'endCursor': str(offset + 100)}}}}


class CompareTests(Rig):
    FIRST, LAST = 1001, 1081
    real_consistent = staticmethod(tool.consistent)

    def setUp(self):
        super().setUp()
        tool.write_journal({**self.seed_run('20261126T000000Z'), 'schema': tool.SCHEMA, 'boot': BOOT, 'unitInstalled': True, 'run': '20261126T000000Z', 'copier': tool.COPIER_PREFIX + '20261126T000000Z.service', 'phase': 'resumed', 'unit': tool.UNIT, 'pin': self.pin,
                            'clone': str(self.stage / 'canary/live'), 'view': str(tool.VIEW), 'invocation': 'f00d', 'invocationWitnessed': True, 'files': {},
                            'pause': {'time': 10_000}})
        self.writers = {tool.API: FakeWriter(1090), tool.LIVE_API: FakeWriter(1090)}
        served = json.loads((self.stage / 'served-prefix.json').read_text())
        self.campaign = {key: served[key] for key in tool.CAMPAIGN_FIELDS}
        self.fake.props[(tool.UNIT, 'InvocationID')] = 'f00d'
        self.clock = clock = lambda height: 10_000 + 6 * (height - 900)
        for writer in self.writers.values():
            for height in range(700, 1091):
                writer.rows['networkSnapshots'].append({'id': f'block-{height}', 'type': 'BLOCK', 'timestamp': clock(height),
                                                        'accountCreations': height % 3})
            for height in (1010, 1050, 1080):
                writer.rows['historyElements'].append({'id': f'tx-{height}', 'blockHeight': height, 'timestamp': clock(height),
                                                       'module': 'liquidityProxy', 'dataAssets': ['xor', 'val']})
            writer.rows['historyElements'].append({'id': 'tx-before', 'blockHeight': 950, 'timestamp': clock(950), 'dataAssets': ['xor']})
            writer.rows['historyElements'].append({'id': 'bridge-1040', 'blockHeight': 1040, 'timestamp': clock(1040), 'module': 'bridgeMultisig'})
            # Chart rows carry their last sample time, as the writer stores them; the bucket start is only in the id.
            for height in range(700, 1091, 25):
                stamp = clock(height)
                writer.rows['assetSnapshots'].append({'id': f'xor-{stamp - stamp % 300}', 'type': 'DEFAULT', 'timestamp': stamp, 'priceUSD': {'open': '1'}})
                writer.rows['poolSnapshots'].append({'id': f'pool-{stamp - stamp % 300}', 'poolId': 'xor-val', 'type': 'DEFAULT', 'timestamp': stamp})
            # The hour [7200, 10800) last sampled at 10799 closed before the checkpoint; the hour from 10800 is still open.
            writer.rows['assetSnapshots'].append({'id': 'xor-hour-7200', 'type': 'HOUR', 'timestamp': 10_799, 'priceUSD': {'close': '1'}})
            writer.rows['assetSnapshots'].append({'id': 'xor-hour-10800', 'type': 'HOUR', 'timestamp': clock(1080), 'priceUSD': {'close': '2'}})
            writer.rows['networkSnapshots'].append({'id': 'hour', 'type': 'HOUR', 'timestamp': clock(1090), 'liquidityUSD': '5'})
            writer.rows['assets'] = [{'id': 'xor', 'priceUSD': '1', 'priceUSDExact': '1.0', 'supply': '9', 'priceChangeDay': 0.5},
                                     {'id': 'val', 'priceUSD': '0', 'priceUSDExact': '0', 'supply': '3', 'priceChangeDay': None}]
            writer.rows['orderBooks'] = [{'id': '0-xor-val', 'baseAssetId': 'xor', 'quoteAssetId': 'val', 'price': '2', 'priceChangeDay': 0.1}]
            writer.rows['poolXYKs'] = [{'id': 'xor-val', 'baseAssetId': 'xor', 'targetAssetId': 'val'}]
            writer.current = {'publicBurnActivity': {'startBlock': 28191817, 'throughBlock': 1090, 'burnCount': 3},
                              'publicTonswapCampaignActivity': dict(self.campaign), 'price': {'block': 1090, 'pricesExact': {'xor': '1'}}}
        self.stack.enter_context(mock.patch.object(tool, 'graphql', side_effect=lambda port, query, variables=None, timeout=20:
                                                   self.writers[port].answer(query, variables or {})))
        done = {'indexer_worker_stats_backlog_sessions_total': 1.0, 'indexer_worker_stats_backlog_active': 0.0,
                'indexer_worker_stats_core_refresh_owed': 0.0}
        session = {'first': self.FIRST, 'last': self.LAST, 'backlog': 81}
        self.stack.enter_context(mock.patch.object(tool, 'status', return_value={'sessionComplete': True, 'sessions': [session], 'metrics': done}))
        self.observe = self.stack.enter_context(mock.patch.object(tool, 'observe', return_value={
            'sameInvocation': True, 'sessions': [session], 'failures': []}))
        self.stack.enter_context(mock.patch.object(tool.time, 'time', return_value=clock(1090) + 3))
        self.stack.enter_context(mock.patch.object(tool.time, 'sleep'))

    def test_identical_per_block_rows_and_recorded_chart_and_daily_open_differences(self):
        private = self.writers[tool.API]
        inside = self.clock(1025)
        changed = next(r for r in private.rows['assetSnapshots'] if r['timestamp'] == inside)
        changed['priceUSD'] = {'open': None}
        private.rows['assets'][0]['priceChangeDay'] = None
        private.rows['orderBooks'][0]['priceChangeDay'] = None
        result = tool.compare()
        self.assertTrue(result['requiredIdentical'])
        self.assertTrue(result['required']['blockRows']['complete'] and result['required']['blockRows']['creationCountsProven'])
        self.assertEqual(result['required']['blockRows']['privateRows'], self.LAST - self.FIRST + 1)
        self.assertEqual(result['required']['swapHistory']['privateRows'], 3)
        self.assertEqual(result['required']['incomingBridgeHistory']['privateRows'], 1)
        self.assertTrue(result['required']['publicTonswapCampaignActivity']['identical'])
        self.assertTrue(result['currentIdentical'])
        self.assertEqual(result['chartSamples']['asset.DEFAULT']['differing'][0]['id'], changed['id'])
        self.assertEqual(result['chartSamples']['asset.DEFAULT']['differingFields'], ['priceUSD'])
        self.assertEqual(result['dailyOpens']['assets']['differingFields'], ['priceChangeDay'])
        self.assertEqual(result['dailyOpens']['orderBooks']['differingFields'], ['priceChangeDay'])
        self.assertTrue(result['chartSamples']['network.HOUR']['identical'])
        self.assertTrue(result['chartSamples']['pool.DEFAULT']['identical'] and result['chartSamples']['pool.DEFAULT']['pools'] == 1)
        self.assertEqual(result['checkpoint']['block'], 1090)
        self.assertIn('notCompared', result)
        self.assertTrue((tool.RECEIPTS / 'runs/20261126T000000Z/compare.json').is_file())

    def test_a_bucket_closes_at_its_boundary_not_at_its_last_sample(self):
        """An hour sampled at :59 closes at the next hour; the tool compares it as closed, not open."""
        stable = self.clock(1090)
        self.assertTrue(10_799 + 3600 > stable >= 10_800)  # a last-sample rule would still call the closed hour open
        self.writers[tool.API].rows['assetSnapshots'][-2]['priceUSD'] = {'close': None}
        result = tool.compare()
        closed, still_open = result['chartSamples']['asset.HOUR'], result['chartSamples']['asset.HOUR']['openAtCheckpoint']
        self.assertEqual((closed['privateRows'], closed['differing'][0]['id']), (1, 'xor-hour-7200'))
        self.assertEqual((still_open['privateRows'], still_open['identical']), (1, True))

    def test_a_differing_or_missing_per_block_row_fails_the_comparison(self):
        private = self.writers[tool.API]
        private.rows['historyElements'][1]['module'] = 'other'
        self.assertFalse(tool.compare()['requiredIdentical'])
        private.rows['historyElements'][1]['module'] = 'liquidityProxy'
        private.rows['networkSnapshots'] = [r for r in private.rows['networkSnapshots'] if r['id'] != 'block-1040']
        result = tool.compare()
        self.assertFalse(result['required']['blockRows']['complete'])
        self.assertEqual(result['required']['blockRows']['onlyLive'], ['block-1040'])
        self.assertFalse(result['requiredIdentical'])

    def test_unavailable_evidence_is_never_identical(self):
        for writer in self.writers.values():
            next(r for r in writer.rows['networkSnapshots'] if r['id'] == 'block-1030')['accountCreations'] = None
        result = tool.compare()
        self.assertFalse(result['required']['blockRows']['creationCountsProven'])
        self.assertFalse(result['requiredIdentical'])
        for writer in self.writers.values():
            next(r for r in writer.rows['networkSnapshots'] if r['id'] == 'block-1030')['accountCreations'] = 0
            writer.current = {**writer.current, 'publicBurnActivity': None, 'price': None}
        result = tool.compare()
        self.assertFalse(result['required']['publicBurnActivity']['identical'])
        self.assertFalse(result['current']['priceStream']['identical'])
        self.assertFalse(result['requiredIdentical'] or result['currentIdentical'])
        for writer in self.writers.values():
            writer.current = {**writer.current, 'publicBurnActivity': {'startBlock': 28191817, 'throughBlock': 1000, 'burnCount': 3},
                              'price': {'block': 1090, 'pricesExact': {'xor': '1'}}}
        result = tool.compare()
        self.assertFalse(result['required']['publicBurnActivity']['identical'])
        self.assertFalse(result['requiredIdentical'])

    def test_a_row_outside_the_session_does_not_count_and_burn_coverage_is_compared_at_the_checkpoint(self):
        next(r for r in self.writers[tool.API].rows['historyElements'] if r['id'] == 'tx-before')['module'] = 'changed-before-the-session'
        self.assertTrue(tool.compare()['requiredIdentical'])
        self.writers[tool.API].current['publicBurnActivity'] = {'throughBlock': 1090, 'burnCount': 4}
        result = tool.compare()
        self.assertFalse(result['required']['publicBurnActivity']['identical'])
        self.assertFalse(result['requiredIdentical'])

    def test_unpriced_assets_are_compared_too(self):
        self.writers[tool.API].rows['assets'][1]['supply'] = '4'
        result = tool.compare()
        self.assertFalse(result['current']['assets']['identical'])
        self.assertFalse(result['currentIdentical'])

    def test_an_unsupported_read_is_reported_not_compared(self):
        live = self.writers[tool.LIVE_API]
        real = live.answer
        live.answer = lambda query, variables: {'errors': [{'message': 'unsupported query plan'}]} if 'historyElements' in query else real(query, variables)
        result = tool.compare()
        self.assertEqual(result['required']['swapHistory'], {'identical': False, 'compared': False, 'privateErrors': None,
                                                             'liveErrors': [{'message': 'unsupported query plan'}], 'assets': 2})
        self.assertFalse(result['required']['incomingBridgeHistory']['compared'])
        self.assertFalse(result['requiredIdentical'])

    def test_a_failed_inventory_read_never_yields_a_comparison(self):
        """A refused core inventory must not turn into an empty, identical set of dependent reads."""
        self.writers[tool.LIVE_API].refuse['assets'] = 'STATS_CORE_NOT_READY'
        self.writers[tool.API].rows['historyElements'] = [r for r in self.writers[tool.API].rows['historyElements'] if r['id'] != 'tx-1050']
        with mock.patch.object(tool, 'consistent', wraps=lambda port, reads, target=None, attempts=120:
                               self.real_consistent(port, reads, target, attempts=3)):
            with self.assertRaisesRegex(ValueError, 'never read at one verified block'):
                tool.compare()
        self.assertFalse((tool.RECEIPTS / 'runs/20261126T000000Z/compare.json').exists())

    def test_stale_price_or_a_wrong_campaign_is_not_identical(self):
        for writer in self.writers.values():
            writer.current['price'] = {'block': 1000, 'pricesExact': {'xor': '1'}}
        self.assertFalse(tool.compare()['current']['priceStream']['identical'])
        for writer in self.writers.values():
            writer.current['price'] = {'block': 1090, 'pricesExact': None}
        self.assertFalse(tool.compare()['current']['priceStream']['identical'])
        for writer in self.writers.values():
            writer.current['price'] = {'block': 1090, 'pricesExact': {'xor': '1'}}
            writer.current['publicTonswapCampaignActivity'] = {**self.campaign, 'throughBlock': 28_000_000}
        result = tool.compare()
        self.assertFalse(result['required']['publicTonswapCampaignActivity']['identical'])
        self.assertFalse(result['requiredIdentical'])
        for writer in self.writers.values():
            writer.current['publicTonswapCampaignActivity'] = dict(self.campaign)
            writer.current['publicBurnActivity'] = {'startBlock': 28194044, 'throughBlock': 1090, 'burnCount': 3}
        self.assertFalse(tool.compare()['required']['publicBurnActivity']['identical'])

    def test_swaps_of_an_asset_without_a_pool_or_book_and_pool_values_are_compared(self):
        for writer in self.writers.values():
            writer.rows['assets'].append({'id': 'ceres', 'priceUSD': '0', 'supply': '1'})
        self.writers[tool.LIVE_API].rows['historyElements'].append({'id': 'tx-ceres', 'blockHeight': 1030, 'timestamp': self.clock(1030),
                                                                     'module': 'liquidityProxy', 'dataAssets': ['ceres', 'tbcd']})
        result = tool.compare()
        self.assertEqual(result['required']['swapHistory']['onlyLive'], ['tx-ceres'])
        self.assertFalse(result['requiredIdentical'])
        self.writers[tool.LIVE_API].rows['historyElements'].pop()
        self.writers[tool.API].rows['poolXYKs'][0]['baseAssetReserves'] = '0'
        self.writers[tool.LIVE_API].rows['poolXYKs'][0]['baseAssetReserves'] = '100'
        self.assertFalse(tool.compare()['current']['pools']['identical'])

    def test_a_session_record_that_changes_during_compare_refuses_the_receipt(self):
        self.observe.return_value = {'sameInvocation': True, 'failures': [],
                                     'sessions': [{'first': self.FIRST, 'last': self.LAST, 'backlog': 81}, {'first': 2000, 'last': None}]}
        with self.assertRaisesRegex(ValueError, 'session record changed'):
            tool.compare()
        self.observe.return_value = {'sameInvocation': True, 'sessions': [{'first': self.FIRST, 'last': self.LAST, 'backlog': 81}],
                                     'failures': ['Failed to index finalized block 1095']}
        with self.assertRaisesRegex(ValueError, 'session record changed'):
            tool.compare()
        self.assertFalse((tool.RECEIPTS / 'runs/20261126T000000Z/compare.json').exists())

    def test_the_campaign_expectation_must_be_the_pinned_bytes(self):
        (self.stage / 'served-prefix.json').write_bytes((self.stage / 'served-prefix.json').read_bytes() + b' ')
        with self.assertRaisesRegex(ValueError, 'does not hold the pinned campaign'):
            tool.compare()

    def test_compare_stops_when_the_live_writer_falls_behind(self):
        real = self.writers[tool.LIVE_API].answer
        def behind(query, variables):
            reply = real(query, variables)
            if '_health' in query:
                reply['data']['_health'] = healthy(self.writers[tool.LIVE_API].head, 40)
            return reply
        self.writers[tool.LIVE_API].answer = behind
        with self.assertRaisesRegex(tool.Stop, 'compare stopped'):
            tool.compare()

    def test_the_receipt_is_bound_to_the_run_and_both_writers(self):
        real_pages = tool.pages
        def restart(port, query, variables, stop=None):
            if 'publicBurnActivity' not in query and 'poolXYKs' in query:
                self.fake.props[(tool.UNIT, 'InvocationID')] = 'beef'
            return real_pages(port, query, variables, stop)
        with mock.patch.object(tool, 'pages', side_effect=restart), self.assertRaisesRegex((ValueError, tool.Stop), 'restarted during the comparison'):
            tool.compare()
        self.assertFalse((tool.RECEIPTS / 'runs/20261126T000000Z/compare.json').exists())

    def test_each_writer_is_read_while_its_own_block_holds_and_both_blocks_must_be_equal(self):
        a, b, cc = '0x' + 'a' * 64, '0x' + 'b' * 64, '0x' + 'c' * 64
        live = iter([(1090, b, False), (1090, b, True), (1090, b, True)])
        private = iter([(1089, a, True), (1090, b, False), (1090, b, True), (1091, cc, True),
                        (1090, b, True), (1090, b, True)])
        heads = {tool.LIVE_API: live, tool.API: private}
        with mock.patch.object(tool, 'checkpoint', side_effect=lambda port: next(heads[port])), mock.patch.object(tool.time, 'sleep'):
            where, mine, theirs = tool.at_checkpoint({'one': lambda port: port})
        self.assertEqual(where, {'block': 1090, 'hash': b})
        self.assertEqual((mine, theirs), ({'one': tool.API}, {'one': tool.LIVE_API}))
        # Writers that never share a block are never compared, whichever is read first.
        sequence = {tool.LIVE_API: iter([(5, '0x' + 'e' * 64, True)] * 400), tool.API: iter([(6, '0x' + 'f' * 64, True)] * 400)}
        with mock.patch.object(tool, 'checkpoint', side_effect=lambda port: next(sequence[port])), mock.patch.object(tool.time, 'sleep'):
            with self.assertRaisesRegex(ValueError, 'never read at one verified block'):
                tool.at_checkpoint({'one': lambda port: port}, attempts=3)
        # A read that fails is retried, never counted.
        flaky = iter([OSError('reset'), 'ok'])
        def read(port):
            outcome = next(flaky) if port == tool.LIVE_API else 'ok'
            if isinstance(outcome, Exception):
                raise outcome
            return outcome
        g = '0x' + '1' * 64
        with mock.patch.object(tool, 'checkpoint', return_value=(7, g, True)), mock.patch.object(tool.time, 'sleep'):
            self.assertEqual(tool.at_checkpoint({'one': read})[0], {'block': 7, 'hash': g})
        # A missing hash is never a verified block.
        with mock.patch.object(tool, 'checkpoint', return_value=(7, None, True)), mock.patch.object(tool.time, 'sleep'):
            with self.assertRaises(ValueError):
                tool.at_checkpoint({'one': lambda port: port}, attempts=2)

    def test_compare_requires_a_completed_session(self):
        with mock.patch.object(tool, 'status', return_value={'sessionComplete': False}), self.assertRaisesRegex(ValueError, 'has not completed'):
            tool.compare()


class QueryShapeTests(unittest.TestCase):
    """Every read is one of the shapes the writer's public query policy admits (src/graphql/query-policy.ts)."""

    def test_each_read_carries_the_policy_anchor(self):
        self.assertIn('{poolId: {equalTo: $pool}}', tool.POOL_WINDOW)
        self.assertIn('{dataAssets: {contains: $asset}}', tool.SWAPS)
        self.assertIn('module: {equalTo: "liquidityProxy"}, method: {equalTo: "swap"}', tool.SWAPS)
        self.assertIn('{timestamp: {greaterThanOrEqualTo: $start}}', tool.SWAPS)
        swap_filter = tool.SWAPS.split('filter: ', 1)[1]
        self.assertFalse(re.search(r'\b(address|blockHeight|type)\b', swap_filter.split(') {', 1)[0]))
        self.assertNotIn('filter', tool.POOLS)
        self.assertNotIn('filter', tool.ASSETS)
        self.assertNotIn('filter', tool.BOOKS)
        self.assertIn('orderBy: BLOCK_HEIGHT_ASC', tool.BLOCKS)
        self.assertIn('{type: {equalTo: BLOCK}}, {blockHeight: {greaterThanOrEqualTo: $first}}', tool.BLOCKS)
        bridge_filter = tool.BRIDGE.split('filter: ', 1)[1].split(') {', 1)[0]
        self.assertEqual(re.findall(r'(\w+): \{', bridge_filter), ['module', 'method', 'timestamp'])
        self.assertIn('{timestamp: {greaterThan: $floor}}', tool.BRIDGE)
        # Chart reads never select a flow field, which would project flows over every BLOCK row of the window.
        flows = {'accounts', 'transactions', 'fees', 'volumeUSD', 'swaps', 'bridgeIncomingTransactions',
                 'bridgeOutgoingTransactions', 'accountCreations'}
        self.assertFalse(flows & set(tool.NETWORK.split()))
        for collection in ('networkSnapshots', 'assetSnapshots', 'orderBookSnapshots'):
            query = tool.WINDOW % (collection, 'HOUR', 'id')
            self.assertIn('{timestamp: {lessThanOrEqualTo: $end}}', query)


class CommandLineTests(unittest.TestCase):
    def test_commands_need_root(self):
        if os.geteuid() == 0:
            self.skipTest('running as root')
        with self.assertRaisesRegex(ValueError, 'run as root'):
            tool.main(['check'])

    def test_unit_name_and_ports_never_collide_with_the_live_writer_or_the_controller_canary(self):
        self.assertNotIn(tool.UNIT, (h.CANARY, h.LIVE))
        self.assertTrue(tool.LAUNCH > 'zz-116-stats-backlog.conf' and tool.LAUNCH > h.DATA_OVERRIDE)
        self.assertNotIn(tool.API, (4039, 4040))
        self.assertNotIn(tool.METRICS, (9469, 9470))
        self.assertNotIn(f'{tool.API}'.encode(), h.PERM + h.TEMP)


NODE = '/opt/node-v24.22.2-linux-x64/bin/node'
SESSION = {'backlog': 81, 'threshold': 64, 'first': 1001, 'last': 1081, 'bounded': False}
SESSION_LINES = ('Stats backlog of 81 finalized blocks exceeds 64; indexing from SORA block 1001 with backfill semantics\n'
                 'Stats backlog indexed through SORA block 1081; resuming one complete refresh per block')
DONE = {'indexer_worker_stats_backlog_sessions_total': 1.0, 'indexer_worker_stats_backlog_active': 0.0,
        'indexer_worker_stats_core_refresh_owed': 0.0, 'indexer_worker_stats_backlog_blocks_total': 81.0}
GAUGE_OWED = 'indexer_worker_stats_core_refresh_owed'
NODE_FILE = {'sha256': 'c' * 64, 'uid': 0, 'mode': '0o755'}
ROLLBACK_OPTIONS = {'startup': ('--startup-start', '--startup-end'), 'rollback': ('--rollback-start', '--rollback-end')}


def idle_at(height, lag=0):
    return {'capabilities': {'indexedBlock': height, 'indexedBlockHash': f'0x{height:064x}', 'coreViewsReady': True},
            'health': {**healthy(height, lag), 'workerLatestFinalizedBlock': height}}


SERVICE_UID = os.getuid() + 4321  # the service user, never the test user (which plays root and the comparator's dynamic user)


def bound(ready, targets=(), first=None):
    """A restart's recorded startup evidence: its ready height and its progress lines (batch 25)."""
    return {'readyIndexed': ready, 'readyAt': 2.0, 'from': 'test',
            'backfill': {'targets': list(targets), 'firstLogged': first, 'lines': len(targets), 'batch': 25, 'interval': 25, 'journalStart': True}}


def native_receipt(argv, height=None, identical=True, **extra):
    """The real comparator's receipt for an argv, in its complete success schema (offline-compare/README.md), from the
    databases it names."""
    entry = tool.journal()
    halted = entry['halts'][entry['offline']['round']]
    height = halted['privateIndexed'] if height is None else height
    digest = halted['privateHash'] if height == halted['privateIndexed'] else '0x' + 'e' * 64
    given = dict(zip(argv[3::2], argv[4::2]))
    evidence = dict(argv[i + 1].split('=', 1) for i, arg in enumerate(argv) if arg == '--evidence-env')
    inputs = {'release': given['--release'], 'addon': given['--addon'], 'private': given['--private'], 'reference': given['--reference'],
              'sessionStart': int(given['--session-start']), 'sessionEnd': int(given['--session-end']), 'out': given['--out'],
              'evidenceEnv': evidence}
    windows = [{'name': 'session', 'exact': True, 'firstBlock': inputs['sessionStart'], 'lastBlock': inputs['sessionEnd'],
                'closingBlock': inputs['sessionEnd']}]
    for name, (first, last) in ROLLBACK_OPTIONS.items():
        if first in given:
            inputs.update({name + 'Start': int(given[first]), name + 'End': int(given[last])})
            windows.append({'name': name, 'exact': False, 'firstBlock': int(given[first]), 'lastBlock': int(given[last]), 'closingBlock': None})
    manifests = {side: tool.read_manifest(Path(given['--' + side])) for side in ('private', 'reference')}
    record = lambda side: {'sha256': manifests[side]['sha256'], 'manifestSequence': str(manifests[side]['sequence']),
                           'databaseId': manifests[side]['databaseId']}
    pins = entry['tools']['files']
    state = {'problems': [], 'capabilities': {'mode': 'canonical-stats-history', 'coreViewsReady': True, 'indexedBlock': height,
                                              'indexedBlockHash': digest}}
    return {'schema': tool.RECEIPT_SCHEMA, 'inputs': inputs, 'windows': windows,
            'checkpoint': {'height': height, 'hash': digest, 'timestamp': 1_764_000_000, 'chainIdentityEqual': True,
                           'statsState': {'private': state, 'reference': state}},
            'databases': {'private': {'directory': inputs['private'], 'manifest': record('private'), 'open': {'strict': True}},
                          'reference': {'directory': inputs['reference'], 'manifest': record('reference'), 'alignedSequence': '42',
                                        'sequenceBounds': {'checkpoint': '7', 'last': '60'},
                                        'open': {'allowIncompleteTail': True, 'throughSequence': '42'}},
                          'sameDatabaseId': True},
            'counts': {'keysScanned': 12345},
            'requiredIdenticalEvidence': {'historyGroups': {group: {'private': 3, 'reference': 3, 'identicalBytes': 2 if group == 'chainState' else 3,
                                                                    'encodingOnly': 0, 'allowlisted': 1 if group == 'chainState' else 0, 'unexplained': 0,
                                                                    'onlyPrivate': 0, 'onlyReference': 0} for group in tool.HISTORY_GROUPS}},
            'tool': {'files': [{'path': name, 'sha256': pin} for name, pin in pins.items() if name not in (tool.ADDON, tool.COPIER_SCRIPT)]},
            'addon': {'path': given['--addon'], 'sha256': pins[tool.ADDON], 'native': True},
            'unexplained': {'total': 0 if identical else 3, 'details': [] if identical else [{'kind': 'x'}] * 3},
            'verdicts': {'requiredIdentical': identical, 'historyIdentical': identical},
            **extra}


class OfflineRig(Rig):
    """A run past its session: the clone on disk, a v4 journal, the controller idle, fakes for every process the
    offline phases start. The copier copies the live stand-in database as database-copy.py would."""

    RUN = '20261127T000000Z'

    def setUp(self):
        super().setUp()
        self.stack.enter_context(mock.patch.object(tool.pwd, 'getpwnam', return_value=mock.Mock(pw_uid=SERVICE_UID, pw_gid=os.getgid())))
        self.chown = self.stack.enter_context(mock.patch.object(tool.os, 'chown'))
        self.stack.enter_context(mock.patch.object(tool.shutil, 'disk_usage', return_value=mock.Mock(free=1 << 40)))
        self.stack.enter_context(mock.patch.object(tool.time, 'sleep'))
        self.probes = self.stack.enter_context(mock.patch.object(tool, 'probe_sandboxes', return_value={'copier': {'uid': SERVICE_UID},
                                                                                                         'comparator': {'uid': os.getuid()}}))
        # The comparison's own dynamic uid, as systemd reports it for its invocation while it runs (watch_uid is tested
        # on its own): the test process's, which writes the stand-in receipts.
        self.observed = {'uid': os.getuid(), 'invocation': 'c0ffee'}
        self.released = []
        def watch(unit, command, gate_command, seen, done, release, persist):
            seen.update(self.observed)
            if 'uid' in seen:
                persist()
            release()
            self.released.append((unit, gate_command))
        self.stack.enter_context(mock.patch.object(tool, 'watch_uid', side_effect=watch))
        (self.root / 'proc/4040').mkdir(parents=True)
        (self.root / 'proc/4040/environ').write_bytes(b'PORT=4039\0STATS_ACCOUNT_CREATION_FILE=/srv/evidence/manifest.json\0'
                                                      b'STATS_ACCOUNT_CREATION_SHA256=' + b'a' * 64 + b'\0OTHER=1\0')
        self.clone = self.stage / 'canary/live'
        self.clone.mkdir(parents=True)
        for path in tool.DB.iterdir():
            (self.clone / path.name).write_bytes(path.read_bytes())
        self.fake.clone = self.copier
        self.copies = []
        self.entry = {**self.seed_run(self.RUN), 'schema': tool.SCHEMA, 'boot': BOOT, 'unitInstalled': True, 'run': self.RUN, 'copier': tool.COPIER_PREFIX + self.RUN + '.service', 'phase': 'resumed',
                      'unit': tool.UNIT, 'pin': self.pin, 'clone': str(self.clone), 'view': str(tool.VIEW), 'invocation': 'f00d',
                      'invocationWitnessed': True, 'files': {},
                      'scratch': tool.identity(self.clone.parent), 'live': tool.identity(self.clone), 'node': NODE, 'nodeFile': NODE_FILE,
                      'cloneLive': {'indexedBefore': 900}, 'startupBound': bound(960, [958], 925), 'resume': {'thawedAt': 50.0},
                      'startedAt': 1.0}
        tool.TAG['run'] = self.RUN
        self.entry['copierCommand'] = tool.copy_command(self.clone, self.entry['live'])
        tool.write_journal(self.entry)
        self.loaded(tool.UNIT, 'f00d')
        self.fake.props.update({(tool.LIVE, 'InvocationID'): 'beef', (tool.LIVE, 'MainPID'): '4040'})
        self.fake.journal = '\n'.join(f'{100 + i}.000000 host node[7]: {line}' for i, line in enumerate(SESSION_LINES.splitlines()))
        self.heights = {tool.API: 1090, tool.LIVE_API: 1090}
        self.stack.enter_context(mock.patch.object(tool, 'health', side_effect=lambda port: idle_at(self.heights[port])))

    def loaded(self, unit, invocation, **state):
        base, drops = tool.unit_files(unit)
        self.fake.states[unit].update(LoadState='loaded', ActiveState='active', **state)
        self.fake.props.update({(unit, 'FragmentPath'): str(base), (unit, 'DropInPaths'): '', (unit, 'InvocationID'): invocation,
                                (unit, 'Result'): 'success', (unit, 'ExecMainCode'): '1', (unit, 'ExecMainStatus'): '0'})

    def copier(self, args):
        """database-copy.py's contract in its sandboxed transient unit: the generation of the live database, copied into
        the empty destination root created, recorded and handed over."""
        journal = tool.journal()
        copy = journal['reference']
        dest = Path(args[-2])
        self.assertEqual((copy['state'], copy['scratch'], copy['live']), ('copying', tool.identity(dest.parent), tool.identity(dest)))
        self.assertEqual(list(dest.iterdir()), [])
        self.assertIn(mock.call(dest, SERVICE_UID, os.getgid()), self.chown.call_args_list)
        self.assertFalse([call for call in self.chown.call_args_list if call.args[0] == dest.parent])  # the parent stays root's
        self.assertIn(f'--unit={copy["copier"]}', args)
        self.assertIn('--uid=pi-indexer', args)
        for key, value in {**tool.RESOURCES, **tool.COPIER_SANDBOX, 'ReadOnlyPaths': str(tool.DB), 'ReadWritePaths': str(dest)}.items():
            self.assertIn(f'--property={key}={value}', args)
        self.assertEqual(' '.join(args[-8:]), copy['command'])
        self.assertEqual(args[-8:], (str(tool.EMPTY_ENV), '/usr/bin/python3', '-I', '-S', '-B', str(tool.tools_dir(self.RUN) / 'database-copy.py'), str(dest),
                                     '{}:{}'.format(*copy['live'])))
        self.copies.append(journal)
        written = {}
        for path in tool.DB.iterdir():
            data = path.read_bytes()
            (dest / path.name).write_bytes(data)
            written[path.name] = [sha(data), len(data)]
        return json.dumps({'databaseId': tool.DATABASE_ID, 'manifestSequence': 7, 'copiedRuns': 2, 'walBytes': 128, 'allocatedBaseBytes': 1,
                           'files': written})

    def compared(self, **extra):
        tool.receipt(self.entry, 'compare.json', {'schema': tool.COMPARE_SCHEMA, 'comparedAt': time.time(), 'run': self.RUN,
                                                   'invocation': 'f00d', 'session': SESSION, 'requiredIdentical': True,
                                                   'liveInvocation': 'beef', **extra})

    def halt(self, seen=None):
        self.compared()
        complete = seen or observation(private=1090, found=[SESSION], gauges=DONE)
        with mock.patch.object(tool, 'observe', return_value=complete):
            return tool.halt()

    def halted(self):
        """The session round halted, sealed and copied, through the tool itself."""
        self.halt()
        self.entry = tool.journal()
        return self.entry


class HaltTests(OfflineRig):
    def test_halt_stops_the_recorded_writer_at_an_idle_moment_then_seals_it_and_copies_the_reference_at_once(self):
        order = []
        real_run = self.fake.__call__
        inodes = {path.name: path.stat().st_ino for path in self.clone.iterdir()}

        def watch(*args, timeout=90):
            if args[:3] == ('systemctl', 'stop', tool.UNIT):
                order.append(('stop', tool.journal()['phase'], tool.journal()['halting']['privateIndexed']))
            if args[0] == 'systemd-run' and not any(arg.startswith('--property=After=') for arg in args):  # the copier, not the keeper
                halting = tool.journal()['halting']
                order.append(('copy', tool.journal()['phase'], halting['stop']['deactivatedSuccessfully'], halting['locked'],
                              halting.get('sealed'), stat.S_IMODE(self.clone.stat().st_mode)))
            return real_run(*args, timeout=timeout)
        with mock.patch.object(tool, 'run', side_effect=watch):
            result = self.halt()
        # Journaled before the stop; right after it, the exit evidence and the lock, then the copy, then the seal.
        self.assertEqual(order, [('stop', 'halting', 1090), ('copy', 'halting', True, True, None, 0o750)])
        self.probes.assert_called_once()
        journal = tool.journal()
        self.assertEqual((journal['phase'], journal['session']), ('halted', SESSION))
        halt = journal['halts']['session']
        self.assertTrue(halt['graceful'] and halt['sessionsAsRecorded'] and halt['failureCount'] == 0)
        self.assertEqual((halt['privateIndexed'], halt['liveIndexed'], halt['liveCheckpoint'], halt['liveInvocation']), (1090, 1090, 7, 'beef'))
        self.assertEqual(halt['stop'], {**halt['stop'], 'invocation': 'f00d', 'deactivatedSuccessfully': True, 'shutdownLine': True, 'failureMessages': [],
                                        'kept': True, 'properties': {'InvocationID': 'f00d', 'Result': 'success', 'ExecMainCode': '1', 'ExecMainStatus': '0'}})
        keeper = tool.keeper_unit(self.RUN, 'session')
        self.assertEqual([call for call in self.fake.verbs('stop') if call[2] == keeper], [('systemctl', 'stop', keeper)])  # ended after the read
        receipt = (tool.RECEIPTS / 'runs' / self.RUN / 'halt.json').read_bytes()
        self.assertEqual(halt['receiptSha256'], sha(receipt))
        self.assertEqual((json.loads(receipt)['compare']['session'], json.loads(receipt)['compare']['liveInvocation']), (SESSION, 'beef'))
        self.assertEqual(halt['private'], tool.database_digest(self.clone, journal['live']))
        self.assertTrue(all(stat.S_IMODE((self.clone / name).stat().st_mode) == 0o640 for name in halt['private']['files']))
        # Sealed into fresh inodes: no descriptor opened on the writer's files reaches the captured bytes.
        self.assertFalse(any((self.clone / name).stat().st_ino == inode for name, inode in inodes.items()))
        copy = journal['reference']
        self.assertEqual((copy['round'], copy['state'], copy['liveInvocation'], copy['liveInvocationAfter']), ('session', 'copied', 'beef', 'beef'))
        self.assertEqual(copy['digest'], tool.database_digest(tool.reference_path(self.RUN), copy['live'], exact=True))
        self.assertEqual(stat.S_IMODE(tool.reference_path(self.RUN).stat().st_mode), 0o750)  # sealed too
        self.assertEqual(result['reference']['verified']['files'], 4)
        for folder in (tool.RECEIPTS, tool.RECEIPTS / 'runs', tool.RECEIPTS / 'runs' / self.RUN):
            self.assertEqual(folder.stat().st_mode & 0o777, 0o710)
        self.assertEqual([item['path'] for item in journal['receiptsOpen']['folders']],
                         [str(tool.RECEIPTS), str(tool.RECEIPTS / 'runs'), str(tool.RECEIPTS / 'runs' / self.RUN)])
        for name in ('halt.json', 'reference.json'):
            self.assertTrue((tool.RECEIPTS / 'runs' / self.RUN / name).is_file())
        self.assertEqual(tool.helpers_inventory(tool.tools_dir(self.RUN)), tool.helper_pins())
        self.assertLess(len((tool.RECEIPTS / 'active.json').read_bytes()), tool.JOURNAL_LIMIT)

    def test_halt_needs_this_runs_passing_public_comparison_by_this_tool_of_the_same_session_and_live_invocation(self):
        with mock.patch.object(tool, 'observe', return_value=observation(private=1090, found=[SESSION], gauges=DONE)):
            with self.assertRaisesRegex(ValueError, 'run compare first'):
                tool.halt()
            for change, message in (({'invocation': 'beef'}, "not this run's comparison"), ({'requiredIdentical': False}, 'did not pass'),
                                    ({'schema': None}, 'not compared by this tool'),
                                    ({'session': {**SESSION, 'last': 1080}}, 'not complete as compared'),
                                    ({'liveInvocation': 'feed'}, 'live writer restarted since the public comparison')):
                self.compared(**change)
                with self.assertRaisesRegex(ValueError, message):
                    tool.halt()
        self.assertFalse(self.fake.verbs('stop'))

    def test_halt_refuses_another_writer_an_open_session_a_busy_controller_or_a_failed_sandbox_probe(self):
        cases = {
            'another invocation': lambda: self.fake.props.__setitem__((tool.UNIT, 'InvocationID'), 'beef'),
            'foreign drop-in': lambda: self.fake.props.__setitem__((tool.UNIT, 'DropInPaths'), '/etc/x.conf'),
            'admission timer': lambda: self.fake.states[tool.TIMER].update(ActiveState='active'),
            'a sandbox this host does not hold': lambda: setattr(self.probes, 'side_effect', ValueError('the comparator sandbox does not hold')),
        }
        for label, make in cases.items():
            with self.subTest(label):
                make()
                with self.assertRaises(ValueError):
                    self.halt()
                self.loaded(tool.UNIT, 'f00d')
                self.fake.states[tool.TIMER].update(ActiveState='inactive')
                self.probes.side_effect = None
        for label, seen in {'open session': observation(private=1090, found=[{**SESSION, 'last': None}], gauges=DONE),
                            'a second session': observation(private=1090, found=[SESSION, {**SESSION, 'first': 1085}], gauges=DONE),
                            'owed core': observation(private=1090, found=[SESSION], gauges={**DONE, GAUGE_OWED: 1.0})}.items():
            with self.subTest(label), self.assertRaisesRegex(ValueError, 'not complete as compared'):
                self.halt(seen)
        self.assertFalse(self.fake.verbs('stop'))
        self.assertEqual(tool.journal()['phase'], 'resumed')

    def test_halt_waits_for_an_idle_moment_and_thaws_a_frozen_writer_first(self):
        replies = iter([{'capabilities': {'indexedBlock': 1089, 'coreViewsReady': True}, 'health': {'workerLatestFinalizedBlock': 1090}},
                        {'capabilities': {'indexedBlock': 1090, 'coreViewsReady': False}, 'health': {'workerLatestFinalizedBlock': 1090}},
                        idle_at(1090)])
        self.fake.states[tool.UNIT].update(FreezerState='frozen')
        with mock.patch.object(tool, 'health', side_effect=lambda port: next(replies) if port == tool.API else idle_at(1091)):
            self.halt()
        self.assertEqual([v[1] for v in self.fake.verbs('thaw', 'stop') if v[2] == tool.UNIT], ['thaw', 'stop'])
        self.assertEqual(tool.journal()['halts']['session']['privateIndexed'], 1090)

    def ungraceful(self):
        with self.assertRaisesRegex(ValueError, 'did not exit gracefully with status 0'):
            self.halt()
        journal = tool.journal()
        self.assertEqual((journal['phase'], journal['halts']['session']['graceful']), ('halted', False))
        with self.assertRaisesRegex(ValueError, 'did not halt cleanly'):
            tool.offline_compare()
        with self.assertRaisesRegex(ValueError, 'did not halt cleanly'):
            tool.reference()

    def test_a_timed_out_stop_is_not_clean(self):
        self.fake.stop_result[tool.UNIT] = 'timeout'
        self.fake.props.update({(tool.UNIT, 'Result'): 'timeout', (tool.UNIT, 'ExecMainCode'): '2', (tool.UNIT, 'ExecMainStatus'): '9'})
        self.ungraceful()

    def test_a_stop_by_signal_is_not_clean_even_when_systemd_calls_it_success(self):
        # The process died of SIGTERM, which systemd calls success: the kept unit shows the signal.
        self.fake.props.update({(tool.UNIT, 'ExecMainCode'): '2', (tool.UNIT, 'ExecMainStatus'): '15'})
        self.ungraceful()

    def test_a_stop_after_the_handler_line_by_a_clean_signal_is_not_clean(self):
        # The handler ran, then the process died of a signal systemd counts as clean (SIGPIPE): only the kept exit shows it.
        self.fake.props.update({(tool.UNIT, 'ExecMainCode'): '2', (tool.UNIT, 'ExecMainStatus'): '13'})
        self.ungraceful()

    def test_a_stop_without_the_handler_line_is_not_clean(self):
        self.fake.graceful = False
        self.ungraceful()

    def test_a_nonzero_exit_is_not_clean(self):
        self.fake.stop_result[tool.UNIT] = 'exit-code'
        self.fake.props.update({(tool.UNIT, 'Result'): 'exit-code', (tool.UNIT, 'ExecMainStatus'): '1'})
        self.ungraceful()

    def test_without_the_keeper_no_exit_is_claimed(self):
        """systemd forgets a collected unit's exit: if the keeper is gone (an interruption past its limit), the halt is
        not clean rather than read from a reset unit."""
        real = tool.keep

        def gone(entry, unit, round_):
            real(entry, unit, round_)
            self.fake.states[tool.keeper_unit(self.RUN, round_)].update(ActiveState='inactive')
        with mock.patch.object(tool, 'keep', side_effect=gone):
            self.ungraceful()
        self.assertFalse(tool.journal()['halts']['session']['stop']['kept'])

    def test_the_stop_is_read_for_the_recorded_invocation_only(self):
        """After a stop systemd collects the unit and forgets its exit status; the journal keeps it per invocation."""
        self.fake.pid1.append({'_PID': '1', 'UNIT': tool.UNIT, 'INVOCATION_ID': 'other', 'MESSAGE_ID': tool.UNIT_SUCCESS})
        self.fake.stop_result[tool.UNIT] = 'timeout'
        with self.assertRaisesRegex(ValueError, 'did not exit gracefully'):
            self.halt()
        stop = tool.journal()['halts']['session']['stop']
        self.assertEqual((stop['invocation'], stop['deactivatedSuccessfully'], len(stop['failureMessages'])), ('f00d', False, 1))

    def test_failure_lines_after_compare_are_recorded_and_reported_with_the_comparison(self):
        """compare refuses any failure line up to the comparison; a later one (a retried RPC timeout in hours of serial
        running, or one at shutdown) is recorded with the halt and carried into the offline receipt for the decision."""
        self.fake.journal += '\n200.000000 host node[7]: Failed to unsubscribe from finalized SORA heads'
        failing = observation(private=1090, found=[SESSION], gauges=DONE, failures=['Failed to index finalized block 1085 Error: RPC'])
        result = self.halt(failing)
        halt = tool.journal()['halts']['session']
        self.assertEqual(result['halt']['failures'], ['Failed to unsubscribe from finalized SORA heads'])
        self.assertEqual(halt['failureCount'], 1)
        self.assertNotIn('failures', halt)  # the journal stays compact; the lines are in halt.json
        self.assertTrue(tool.clean_halt(halt))
        self.assertFalse(tool.clean_halt({**halt, 'sessionsAsRecorded': False}))

    def test_an_interrupted_halt_is_finished_and_copied_by_rerunning_it(self):
        self.compared()
        def interrupted(args):
            raise KeyboardInterrupt
        self.fake.clone = interrupted
        with mock.patch.object(tool, 'observe', return_value=observation(private=1090, found=[SESSION], gauges=DONE)), \
                self.assertRaises(KeyboardInterrupt):
            tool.halt()
        journal = tool.journal()
        self.assertEqual((journal['phase'], journal['reference']['state'], journal['halting']['locked'], journal['halting'].get('sealed'),
                          self.fake.states[tool.UNIT]['ActiveState']), ('halting', 'copying', True, None, 'inactive'))
        self.fake.clone = self.copier
        self.fake.calls.clear()
        result = tool.halt()
        self.assertFalse(self.fake.verbs('stop'))  # nothing left to stop; the empty copy was removed by identity first
        self.assertEqual((result['halt']['graceful'], result['reference']['state'], tool.journal()['phase']), (True, 'copied', 'halted'))
        self.assertEqual(len(tool.journal()['removedReferences']), 1)

    def test_an_interrupted_seal_is_finished_by_sealing_afresh(self):
        self.compared()
        real = tool.os.rename
        calls = []

        def rename(*args, **kwargs):
            calls.append(args)
            if len(calls) == 2:
                raise KeyboardInterrupt
            return real(*args, **kwargs)
        with mock.patch.object(tool.os, 'rename', side_effect=rename), \
                mock.patch.object(tool, 'observe', return_value=observation(private=1090, found=[SESSION], gauges=DONE)), \
                self.assertRaises(KeyboardInterrupt):
            tool.halt()
        self.assertTrue(any(name.startswith(tool.SEAL_PREFIX) for name in os.listdir(tool.reference_path(self.RUN))))
        result = tool.halt()
        self.assertEqual(result['reference']['state'], 'copied')
        for folder in (self.clone, tool.reference_path(self.RUN)):
            self.assertFalse(any(name.startswith(tool.SEAL_PREFIX) for name in os.listdir(folder)))

    def test_a_copy_interrupted_after_the_copier_finished_is_verified_not_repeated(self):
        self.compared()
        real = tool.finish_reference
        calls = []

        def interrupted(entry, round_):
            calls.append(round_)
            if len(calls) == 1:
                raise KeyboardInterrupt
            return real(entry, round_)
        with mock.patch.object(tool, 'finish_reference', side_effect=interrupted), \
                mock.patch.object(tool, 'observe', return_value=observation(private=1090, found=[SESSION], gauges=DONE)), \
                self.assertRaises(KeyboardInterrupt):
            tool.halt()
        self.assertIn('report', tool.journal()['reference'])
        with mock.patch.object(tool, 'finish_reference', side_effect=interrupted):
            result = tool.halt()
        self.assertEqual(len(self.copies), 1)
        self.assertEqual(result['reference']['state'], 'copied')

    def test_a_failed_copy_still_records_the_halt_and_reference_retries_it(self):
        def failing(args):
            raise subprocess.CalledProcessError(1, args)
        self.fake.clone = failing
        with self.assertRaisesRegex(ValueError, 'halted, but the reference copy failed'):
            self.halt()
        journal = tool.journal()
        self.assertEqual((journal['phase'], journal['reference']['state']), ('halted', 'copying'))
        self.fake.clone = self.copier
        self.assertEqual(tool.reference()['state'], 'copied')
        with self.assertRaisesRegex(ValueError, 'already copied'):
            tool.reference()

    def test_a_copy_that_fails_verification_is_rejected_and_copied_again(self):
        def short(args):
            report = self.copier(args)
            (Path(args[-2]) / 'stray').write_bytes(b'x')
            return report
        self.fake.clone = short
        with self.assertRaisesRegex(ValueError, 'reference copy failed'):
            self.halt()
        journal = tool.journal()
        self.assertEqual(journal['reference']['state'], 'rejected')
        self.assertIn('other files than its MANIFEST generation', journal['reference']['rejection'])
        self.fake.clone = self.copier
        self.assertEqual(tool.reference()['state'], 'copied')
        self.assertIn('other files', tool.journal()['removedReferences'][0]['rejection'])

    def test_a_copy_whose_reported_sizes_differ_file_by_file_is_rejected(self):
        real = self.copier

        def swapped(args):
            report = json.loads(real(args))
            names = sorted(report['files'], key=lambda name: report['files'][name][1])
            names = [names[0], names[-1]]  # two files of different sizes
            first, second = report['files'][names[0]], report['files'][names[1]]
            self.assertNotEqual(first[1], second[1])
            # the same total, each file's size wrong
            report['files'][names[0]], report['files'][names[1]] = [first[0], second[1]], [second[0], first[1]]
            return json.dumps(report)
        self.fake.clone = swapped
        with self.assertRaisesRegex(ValueError, 'not exactly what the copier wrote'):
            self.halt()
        self.assertEqual(tool.journal()['reference']['state'], 'rejected')

    def test_a_copy_changed_after_the_copier_wrote_it_is_rejected(self):
        def changed(args):
            report = self.copier(args)
            wal = next(p for p in Path(args[-2]).iterdir() if '-wal-' in p.name)
            wal.write_bytes(wal.read_bytes().replace(b'wal', b'WAL', 1))  # same size and generation, other bytes
            return report
        self.fake.clone = changed
        with self.assertRaisesRegex(ValueError, 'reference copy failed'):
            self.halt()
        self.assertIn('not exactly what the copier wrote', tool.journal()['reference']['rejection'])

    def test_a_live_restart_during_the_copy_rejects_it(self):
        def restarting(args):
            self.fake.props[(tool.LIVE, 'InvocationID')] = 'feed'
            return self.copier(args)
        self.fake.clone = restarting
        with self.assertRaisesRegex(ValueError, 'reference copy failed'):
            self.halt()
        self.assertIn('live writer restarted', tool.journal()['reference']['rejection'])
        with self.assertRaisesRegex(ValueError, 'restarted since the halt'):
            tool.reference()

    def test_reference_space_policy_is_the_controllers_floor_for_one_copy(self):
        self.compared()
        tool.shutil.disk_usage.return_value = mock.Mock(free=16 << 30)
        with mock.patch.object(tool, 'observe', return_value=observation(private=1090, found=[SESSION], gauges=DONE)), \
                self.assertRaisesRegex(ValueError, 'insufficient space for the reference copy'):
            tool.halt()
        self.assertFalse(self.fake.verbs('stop'))  # refused before the writer stops
        with mock.patch.object(tool, 'database_bytes', return_value=10 << 30), \
                mock.patch.object(tool, 'observe', return_value=observation(private=1090, found=[SESSION], gauges=DONE)):
            tool.shutil.disk_usage.return_value = mock.Mock(free=20 << 30)
            with self.assertRaisesRegex(ValueError, 'insufficient space'):
                tool.halt()


class ProbeTests(OfflineRig):
    """The sandboxes are probed with their exact properties before the writer stops."""

    REAL = staticmethod(tool.probe_sandboxes)

    def setUp(self):
        super().setUp()
        self.stack.enter_context(mock.patch.object(tool, 'probe_sandboxes', self.REAL))  # the real probes, with systemd-run faked
        self.stack.enter_context(mock.patch.object(tool, 'DYNAMIC_UIDS', range(61184, 65520)))
        self.stack.enter_context(mock.patch.object(tool.pwd, 'getpwnam', return_value=mock.Mock(pw_uid=999, pw_gid=988)))
        self.found = {'copier': {'uid': 999, 'groups': [988], 'sockets': {'unix': 97, 'inet': 97, 'inet6': 97, 'netlink': 97},
                                 'liveVisible': True, 'signal': 1, 'database': 'listed', 'databaseWritable': False, 'srvWritable': False,
                                 'socketpair': 1, 'ioUring': 1, 'readOnly': {'srv': True, 'database': True, 'clone': True}},
                      'comparator': {'uid': 64451, 'groups': [988, 64451], 'sockets': {'unix': 97, 'inet': 97, 'inet6': 97, 'netlink': 97},
                                     'liveVisible': False, 'signal': 3, 'database': 13, 'databaseWritable': False, 'srvWritable': False,
                                     'socketpair': 1, 'ioUring': 1, 'readOnly': {'srv': True, 'database': 2, 'clone': True}}}
        self.seen = []

    def systemd_run(self, args, input, capture_output, timeout):
        kind = 'copier' if '--uid=pi-indexer' in args else 'comparator'
        self.seen.append((kind, args, input, tool.journal().get('probes')))
        return subprocess.CompletedProcess(args, 0, json.dumps(self.found[kind]).encode(), b'')

    def test_both_sandboxes_must_hold_on_this_host(self):
        with mock.patch.object(tool.subprocess, 'run', side_effect=self.systemd_run):
            results = tool.probe_sandboxes(self.entry, 4040)
        self.assertEqual(results, self.found)
        copier, comparator = self.seen[0][1], self.seen[1][1]
        self.assertTrue(self.seen[0][3] and self.seen[0][3]['copier']['unit'] == tool.probe_unit(self.RUN, 'copier'))  # journaled first
        self.assertIn('--property=RestrictAddressFamilies=', copier)
        self.assertNotIn('--property=RestrictAddressFamilies=none', copier + comparator)  # systemd-run rejects the unit-file spelling
        for key, value in tool.OFFLINE_SANDBOX.items():
            self.assertIn(f'--property={key}={value}', comparator)
        self.assertNotIn('--property=PrivatePIDs=yes', comparator)  # systemd 255 has none
        self.assertEqual(tuple(self.seen[1][1][-9:]), (str(tool.EMPTY_ENV), '/usr/bin/python3', '-I', '-S', '-B', '-', '4040', str(tool.DB), str(self.clone)))
        command = ' '.join(self.seen[1][1][-9:])
        self.assertTrue(tool.probe_command(command, str(self.clone)) and tool.probe_command(command.rsplit(' ', 1)[0], str(self.clone)))
        self.assertFalse(tool.probe_command(command + 'x', str(self.clone)) or tool.probe_command(command, '/elsewhere'))
        for sandbox in (tool.COPIER_SANDBOX, tool.OFFLINE_SANDBOX):  # the socket() filter covers neither route
            self.assertTrue({'socketpair', 'io_uring_setup', 'io_uring_enter', 'io_uring_register'} <= set(sandbox['SystemCallFilter'].split()))
        self.assertEqual(self.seen[0][2], tool.PROBE_SCRIPT)
        bad = {'copier may signal the live writer': ('copier', 'signal', 'allowed'),
               'copier may open a socket': ('copier', 'sockets', {'unix': 'allowed', 'inet': 97, 'inet6': 97, 'netlink': 97}),
               'copier may open a socket pair': ('copier', 'socketpair', 'allowed'),
               'copier may set up an io_uring': ('copier', 'ioUring', 'allowed'),
               'comparator may open a socket pair': ('comparator', 'socketpair', 'allowed'),
               'comparator may set up an io_uring': ('comparator', 'ioUring', 'allowed'),
               'an io_uring result not reported': ('comparator', 'ioUring', None),
               # Read-only by the mount itself, not by permissions: the clone is the service user's to write.
               'copier may write the clone': ('copier', 'readOnly', {'srv': True, 'database': True, 'clone': False}),
               'copier may write the live database': ('copier', 'readOnly', {'srv': True, 'database': False, 'clone': True}),
               '/srv is not read-only for the copier': ('copier', 'readOnly', {'srv': False, 'database': True, 'clone': True}),
               'an older probe without mount flags': ('copier', 'readOnly', {}),
               'comparator may write the clone': ('comparator', 'readOnly', {'srv': True, 'database': 2, 'clone': False}),
               '/srv is not read-only for the comparator': ('comparator', 'readOnly', {'srv': 13, 'database': 2, 'clone': True}),
               'comparator runs as the service user': ('comparator', 'uid', 999),
               'comparator sees the live writer': ('comparator', 'liveVisible', True),
               'comparator reads the live database': ('comparator', 'database', 'listed'),
               'comparator outside the service group': ('comparator', 'groups', [64451])}
        for label, (kind, key, value) in bad.items():
            with self.subTest(label):
                saved = self.found[kind][key]
                self.found[kind][key] = value
                with mock.patch.object(tool.subprocess, 'run', side_effect=self.systemd_run), self.assertRaisesRegex(ValueError, 'does not hold'):
                    tool.probe_sandboxes(dict(self.entry), 4040)
                self.found[kind][key] = saved

    def test_systemd_257_adds_a_pid_namespace(self):
        self.fake.version = 'systemd 257 (257.9-1~deb13u1)'
        self.assertEqual(tool.comparator_properties({})['PrivatePIDs'], 'yes')
        self.fake.version = 'systemd 255 (255.4-1ubuntu8.6)'
        self.assertNotIn('PrivatePIDs', tool.comparator_properties({}))


class ReferenceCopyTests(OfflineRig):
    def test_the_copier_is_clone_py_with_its_own_destination_rule_and_its_pin(self):
        clone = (ROOT / 'ops/campaign-prefix/clone.py').read_text()
        copier = (ROOT / 'ops/stats-backlog/database-copy.py').read_text()
        self.assertEqual(sha((ROOT / 'ops/stats-backlog/database-copy.py').read_bytes()), tool.COPIER_PIN)
        steps = lambda text: [line.strip() for line in text[text.index('for _ in range(10):'):].splitlines()
                              if line.strip().startswith(('b=(src', 'if b[:8]', 'count,seq', 'assert 0<count', 'entries=', 'names=', 'try: files',
                                                          'if (src', 'wal=files', 'if length'))]
        self.assertEqual(steps(clone), steps(copier))  # the same pinned generation, opened before copying, WAL to its length
        self.assertNotIn('mkdir', copier)
        self.assertIn('os.O_EXCL', copier)
        self.assertIn('os.fsync(folder)', copier)
        for dest in ('/srv/services/pi-stats-recovery-20261107/kasumi-20261109/data/live',
                     '/srv/services/pi-stats-recovery-20261107/stats-backlog-rehearsal/runs/../reference/live',
                     '/srv/services/pi-stats-recovery-20261107/campaign-admission-v1/stages/x/canary/live',
                     '/srv/services/pi-stats-recovery-20261107/stats-backlog-rehearsal/runs/20261127T000000Z/reference/other',
                     '/srv/services/pi-stats-recovery-20261107/stats-backlog-rehearsal/runs/20261127T000000Z/reference/live',
                     '/srv/services/pi-stats-recovery-20261107/campaign-admission-v1/stages/' + 'a' * 64 + '/canary/live'):
            done = subprocess.run([sys.executable, '-I', '-B', str(ROOT / 'ops/stats-backlog/database-copy.py'), dest, '1:2'],
                                  capture_output=True, text=True)
            self.assertNotEqual(done.returncode, 0)
            self.assertTrue('invalid destination' in done.stderr or 'No such file' in done.stderr or 'unprotected' in done.stderr, done.stderr)
        done = subprocess.run([sys.executable, '-I', '-B', str(ROOT / 'ops/stats-backlog/database-copy.py'), '/tmp/x'], capture_output=True, text=True)
        self.assertIn('usage', done.stderr)

    def test_a_sealed_copy_sharing_an_inode_or_holding_other_files_is_refused(self):
        dest = tool.RECEIPTS / 'copy/live'
        dest.mkdir(parents=True)
        for path in tool.DB.iterdir():
            (dest / path.name).write_bytes(path.read_bytes())
        self.assertEqual(len(tool.database_digest(dest, tool.identity(dest), exact=True)['files']), 4)
        (dest / 'stray').write_text('x')
        with self.assertRaisesRegex(ValueError, 'other files than its MANIFEST generation'):
            tool.database_digest(dest, tool.identity(dest), exact=True)
        (dest / 'stray').unlink()
        wal = next(p for p in dest.iterdir() if '-wal-' in p.name)
        wal.unlink()
        os.link(tool.DB / wal.name, wal)  # a hard link into the live database
        with self.assertRaisesRegex(ValueError, 'unexpected database entry'):
            tool.seal(dest, tool.identity(dest))
        os.unlink(wal)
        wal.write_bytes((tool.DB / wal.name).read_bytes())
        with mock.patch.object(tool, 'service_ids', return_value=(SERVICE_UID, os.getgid())), \
                mock.patch.object(tool, 'mounts_at_or_below', return_value=[str(dest / 'nested')]), self.assertRaisesRegex(ValueError, 'a mount exists'):
            tool.seal(dest, tool.identity(dest))

    def test_cleanup_never_follows_a_link_put_in_place_of_a_copy(self):
        """An interrupted clone leaves canary/live unrecorded: a link to another directory there is refused before
        anything is stopped, and removal through descriptors never follows it either."""
        entry = dict(self.entry)
        entry.pop('live')
        entry.pop('copierCommand')
        tool.write_journal(entry)
        outside = self.root / 'outside'
        outside.mkdir()
        (outside / 'keep').write_text('not ours')
        for path in self.clone.iterdir():
            path.unlink()
        self.clone.rmdir()
        self.clone.symlink_to(outside)
        with self.assertRaisesRegex(ValueError, 'is not the database this tool copied'):
            tool.cleanup()
        self.assertFalse(self.fake.verbs('stop'))
        with self.assertRaisesRegex(ValueError, 'not a directory'):
            tool.remove_database(self.clone.parent, self.entry['scratch'], None)
        self.assertTrue((outside / 'keep').exists())

    def test_an_unrecorded_database_directory_is_removed_only_while_empty(self):
        entry = dict(self.entry)
        entry.pop('live')
        entry.pop('copierCommand')
        tool.write_journal(entry)
        self.fake.states[tool.UNIT].update(ActiveState='inactive')
        with self.assertRaisesRegex(ValueError, 'was not recorded by this run'):
            tool.cleanup()
        self.assertTrue(self.clone.exists() and any(self.clone.iterdir()))
        self.assertFalse(self.fake.verbs('stop'))
        with self.assertRaisesRegex(ValueError, 'was not recorded by this run'):
            tool.remove_database(self.clone.parent, self.entry['scratch'], None)
        for path in self.clone.iterdir():
            path.unlink()
        self.assertEqual(tool.remove_database(self.clone.parent, self.entry['scratch'], None), (True, []))

    def test_removal_closes_the_copy_before_reading_its_entries(self):
        events = []
        real_fchmod, real_listdir = tool.os.fchmod, tool.os.listdir

        def fchmod(fd, mode):
            events.append(('close', mode))
            return real_fchmod(fd, mode)

        def listdir(target):
            events.append(('list',))
            return real_listdir(target)
        with mock.patch.object(tool.os, 'fchmod', side_effect=fchmod), mock.patch.object(tool.os, 'listdir', side_effect=listdir):
            self.assertEqual(tool.remove_database(self.clone.parent, self.entry['scratch'], self.entry['live']), (True, []))
        # The scratch directory, then the copy itself, become root's alone before their entries are read.
        self.assertEqual(events, [('close', 0o755), ('list',), ('close', 0o700), ('list',)])
        self.assertFalse(self.clone.parent.exists())

    def test_the_previous_rounds_reference_is_removed_by_identity_before_the_rollback_round_copies(self):
        entry = self.halted()
        first = entry['reference']['digest']['sha256']
        rollback = {'unit': tool.ROLLBACK_UNIT, 'view': str(tool.ROLLBACK_VIEW), 'files': {}, 'invocation': 'cafe', 'invocationWitnessed': True, 'startedAt': 3.0, 'boot': BOOT,
                    'unitInstalled': True}
        entry.update(phase='rollback-halted', rollback=rollback,
                     halts={**entry['halts'], 'rollback': {**entry['halts']['session'], 'round': 'rollback'}})
        tool.write_journal(entry)
        copied = tool.reference()
        self.assertEqual(copied['round'], 'rollback')
        removed = tool.journal()['removedReferences'][0]
        self.assertEqual((removed['round'], removed['digest']), ('session', first))
        # A copy that is not the recorded one is never removed.
        entry = tool.journal()
        entry['reference']['state'] = 'copying'
        entry['reference'].pop('report')
        tool.write_journal(entry)
        live = tool.reference_path(self.RUN)
        for path in live.iterdir():
            path.unlink()
        live.rename(self.root / 'moved')
        live.mkdir()
        with self.assertRaisesRegex(ValueError, 'not the database this tool copied'):
            tool.reference()
        self.assertTrue(live.exists())

    def test_a_running_copier_is_proven_by_its_command_before_it_is_stopped(self):
        entry = self.halted()
        entry['reference'].update(state='copying')
        entry['reference'].pop('report')
        tool.write_journal(entry)
        copier = entry['reference']['copier']
        self.fake.states[copier].update(ActiveState='active')
        self.fake.props[(copier, 'ExecStart')] = '{ path=/usr/bin/python3 ; argv[]=/usr/bin/python3 -I other.py /srv ; ignore_errors=no }'
        self.fake.calls.clear()
        with self.assertRaisesRegex(ValueError, 'not the recorded copier'):
            tool.reference()
        self.assertFalse(self.fake.verbs('stop'))
        self.fake.props[(copier, 'ExecStart')] = f'{{ path={tool.EMPTY_ENV} ; argv[]={entry["reference"]["command"]} ; ignore_errors=no }}'
        tool.reference()
        self.assertEqual(self.fake.verbs('stop')[0], ('systemctl', 'stop', copier))

    def failed_attempt(self, code, digest=None, identity=None):
        entry = tool.journal()
        windows = tool.expected_windows(entry, 'session')
        entry['offline'] = {'round': 'session', 'attempt': 1, 'state': 'failed', 'errorCode': code,
                            'unit': tool.compare_unit(self.RUN, 'session', 1), 'out': str(tool.out_dir(self.RUN, 'session', 1)), 'windows': windows,
                            'command': ' '.join(tool.comparator_argv(entry, 'session', 1, windows)), 'uid': os.getuid(), 'invocation': 'c0ffee'}
        if code in tool.RECOPY_CODES:
            entry['offline']['recopy'] = {'code': code, 'digest': digest or entry['reference']['digest']['sha256'],
                                          'identity': identity or entry['reference']['live'], 'copiedAt': entry['reference']['copiedAt']}
        tool.write_journal(entry)

    def test_a_new_copy_is_allowed_only_once_for_the_copy_the_comparator_found_short(self):
        self.halted()
        self.failed_attempt('reference-not-covering')
        with self.assertRaisesRegex(ValueError, 'already copied'):
            tool.reference()
        self.failed_attempt('reference-behind', digest='f' * 64)  # bound to another copy
        with self.assertRaisesRegex(ValueError, 'already copied'):
            tool.reference()
        self.failed_attempt('reference-behind')
        self.assertEqual(tool.reference()['state'], 'copied')
        self.assertEqual(len(tool.journal()['removedReferences']), 1)
        # The permission was for the removed copy: the fresh one, never compared, is never removed by it.
        with self.assertRaisesRegex(ValueError, 'already copied'):
            tool.reference()

    def test_helpers_are_copied_once_with_their_pins_and_rechecked_at_every_use(self):
        entry = self.halted()
        tools = tool.tools_dir(self.RUN)
        self.assertEqual((tools / 'lib/engine.mjs').read_bytes(), HELPERS['lib/engine.mjs'])
        self.assertEqual(entry['tools']['files'], tool.helper_pins())
        self.assertEqual(entry['tools']['planned'], tool.helper_pins())
        (tools / 'lib/engine.mjs').write_bytes(b'// changed\n')
        with self.assertRaisesRegex(ValueError, 'not the helpers this run copied'):
            tool.ensure_tools(entry)
        # A changed helper is never deleted as if it were ours.
        with self.assertRaisesRegex(ValueError, 'holds other files'):
            tool.recorded_tools(entry)
        (tools / 'lib/engine.mjs').write_bytes(HELPERS['lib/engine.mjs'])
        (tool.OFFLINE / 'compare.mjs').write_bytes(b'// another comparator\n')
        other = '20261127T000001Z'
        fresh = {**entry, **self.seed_run(other), 'run': other}
        fresh.pop('tools')
        with self.assertRaisesRegex(ValueError, 'differs from its pin'):
            tool.ensure_tools(fresh)

    def test_placeholder_pins_refuse_every_command_that_starts_or_continues_a_run(self):
        with mock.patch.dict(tool.OFFLINE_PINS, {'compare.mjs': 'PLACEHOLDER: sha256 of compare.mjs'}):
            with self.assertRaisesRegex(ValueError, 'placeholder pins remain for compare.mjs'):
                tool.helper_pins()
            with self.assertRaisesRegex(ValueError, 'placeholder pins remain'):
                tool.check()
            with self.assertRaisesRegex(ValueError, 'placeholder pins remain'):
                self.halt()
        self.assertFalse(self.fake.verbs('stop'))
        real = module('private_rehearsal_pins', ROOT / 'ops/stats-backlog/private-rehearsal.py')
        comparator = {'compare.mjs', 'lib/allowlist.mjs', 'lib/canonical.mjs', 'lib/engine.mjs', 'lib/evidence.mjs', 'lib/kasumi.mjs', 'lib/release.mjs'}
        self.assertEqual(set(real.OFFLINE_PINS), comparator | {real.ADDON})
        # The read-only addon is pinned (linux-x64-gnu build of 163b75b2); the comparator's seven files wait for its final
        # commit, each on its own line.
        self.assertEqual(real.OFFLINE_PINS[real.ADDON], 'b15f22b0850f6fd293ce9fd739dc7ed547154584843b896ce09f4377b6193f85')
        self.assertTrue(all(real.OFFLINE_PINS[name] == f'PLACEHOLDER: sha256 of ops/stats-backlog/offline-compare/{name}' for name in comparator))
        source = (ROOT / 'ops/stats-backlog/private-rehearsal.py').read_text()
        self.assertTrue(all(source.count(f"'PLACEHOLDER: sha256 of ops/stats-backlog/offline-compare/{name}',\n") == 1 for name in comparator))
        with self.assertRaisesRegex(ValueError, 'placeholder pins remain for compare.mjs, lib/allowlist.mjs, lib/canonical.mjs, lib/engine.mjs, '
                                    'lib/evidence.mjs, lib/kasumi.mjs, lib/release.mjs; fill'):
            real.helper_pins()


class OfflineCompareTests(OfflineRig):
    WATCH = staticmethod(tool.watch_uid)

    def setUp(self):
        super().setUp()
        self.halted()
        self.stack.enter_context(mock.patch.object(tool, 'verify_staged_release', return_value={'files': 304}))
        self.runs, self.exit, self.receipt_extra, self.height = [], 0, {}, None
        self.stack.enter_context(mock.patch.object(tool, 'run_status', side_effect=self.comparator))

    def comparator(self, *args, timeout):
        """The comparator's contract in its sandboxed transient unit: read both databases, write one receipt, exit."""
        self.assertEqual(args[args.index(NODE)-1:args.index(NODE)+2], type(args)((str(tool.EMPTY_ENV), NODE, tool.COMPARE_ENTRY_CHECK)))
        argv = [NODE, *args[args.index(NODE)+2:]]
        properties = dict(arg[len('--property='):].split('=', 1) for arg in args if arg.startswith('--property='))
        out = Path(dict(zip(argv[3::2], argv[4::2]))['--out'])
        self.runs.append((list(args), argv, properties, tool.journal(), stat.S_IMODE(out.parent.stat().st_mode)))
        if self.exit != 2 or self.receipt_extra:
            out.write_text(json.dumps(native_receipt(argv, self.height, self.exit == 0, **self.receipt_extra)))
        return self.exit, '', ''

    def test_comparator_entry_checks_its_actual_environment_before_loading_the_module(self):
        node = shutil.which('node')
        self.assertIsNotNone(node)
        module = self.root / 'entry.mjs'
        module.write_text("console.log('entered comparator')\n")
        # CoreFoundation adds this value inside a clean macOS Node process. Model the
        # Linux environment before executing the production guard on this workstation.
        platform_args = ['--import=data:text/javascript,delete%20process.env.__CF_USER_TEXT_ENCODING'] if sys.platform == 'darwin' else []
        argv = [node, *platform_args, tool.COMPARE_ENTRY_CHECK, str(module)]
        clean = subprocess.run(argv, env={}, capture_output=True)
        self.assertEqual(clean.returncode, 0, clean.stderr)
        self.assertEqual(clean.stdout, b'entered comparator\n')
        dirty = subprocess.run(argv, env={'UNEXPECTED_MANAGER_VARIABLE': 'yes'}, capture_output=True)
        self.assertNotEqual(dirty.returncode, 0)
        self.assertIn(b'unexpected comparator environment', dirty.stderr)
        self.assertEqual(dirty.stdout, b'')

    def test_interrupted_attempt_retains_only_its_produced_numbered_bytes(self):
        # The raw comparator copy is already durable when judging is interrupted.
        with mock.patch.object(tool, 'judge', side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            tool.offline_compare()
        entry = tool.journal()
        folder = tool.run_dir(entry)
        path = folder / 'comparator-session-1.json'
        raw = path.read_bytes()
        self.assertEqual(entry['retainedReceipts'], {path.name: sha(raw)})
        path.write_bytes(b'{}')
        self.assertIn(str(path), tool.cleanup()['unexplained'])
        self.assertIsNotNone(tool.journal())
        path.write_bytes(raw)
        self.assertEqual(tool.cleanup()['absent'], tool.ABSENT)
        path.unlink()
        self.assertFalse(tool.absence()['absent'])

    def test_absence_matches_retained_comparator_outputs_to_their_recorded_inodes(self):
        tool.offline_compare()
        out = tool.out_dir(self.RUN, 'session', 1)
        expected = {out.name: tool.identity(out)}
        self.assertEqual(tool.journal()['retainedOutputs'], expected)
        self.assertEqual(tool.cleanup()['absent'], tool.ABSENT)
        closed = json.loads((out.parent / 'cleanup.json').read_bytes())
        self.assertEqual(closed['retainedOutputs'], expected)
        out.rename(self.root / 'original-output')
        out.mkdir(mode=0o700)
        result = tool.absence()
        self.assertEqual(result['unexplained'], [str(out)])
        self.assertEqual(result['absent'], [])

    def test_the_comparator_runs_sandboxed_as_its_own_user_with_exactly_its_inputs(self):
        published = []
        real_atomic = tool.atomic

        def atomic(path, data, mode=0o644, exclusive=False):
            if path.name == 'offline-compare.json':
                published.append(tool.journal().get('offlinePassed'))  # published only once the journal records the pass
            return real_atomic(path, data, mode, exclusive)
        with mock.patch.object(tool, 'atomic', side_effect=atomic):
            result = tool.offline_compare()
        self.assertTrue(result['passed'] and result['requiredIdentical'] and result['historyIdentical'])
        self.assertTrue(published and published[0]['session']['attempt'] == 1)
        args, argv, properties, journal, mode = self.runs[0]
        tools, out, unit = tool.tools_dir(self.RUN), tool.out_dir(self.RUN, 'session', 1), tool.compare_unit(self.RUN, 'session', 1)
        self.assertEqual(tuple(args[:5]), ('systemd-run', '--quiet', '--wait', '--collect', f'--unit={unit}'))
        self.assertNotIn('--pipe', args)  # its output goes to the journal, not through this process
        self.assertFalse([arg for arg in args if arg.startswith(('--uid', '--gid'))])  # never the service user
        self.assertEqual(argv, [NODE, '--max-old-space-size=6144', str(tools / 'compare.mjs'), '--release', str(tool.BACKLOG_RELEASE),
                                '--addon', str(tools / tool.ADDON), '--private', str(self.clone), '--reference', str(tool.reference_path(self.RUN)),
                                '--session-start', '1001', '--session-end', '1081', '--startup-start', '901', '--startup-end', '958',
                                # the live writer's evidence inputs, read from its environment at halt, in name order
                                '--evidence-env', 'STATS_ACCOUNT_CREATION_FILE=/srv/evidence/manifest.json',
                                '--evidence-env', 'STATS_ACCOUNT_CREATION_SHA256=' + 'a' * 64,
                                '--out', str(out / 'receipt.json')])
        for key, value in tool.OFFLINE_SANDBOX.items():
            self.assertEqual(properties[key], value)
        self.assertEqual((properties['DynamicUser'], properties['User'], properties['SupplementaryGroups']), ('yes', 'pi-stats-backlog-compare', 'pi-indexer'))
        self.assertEqual((properties['RestrictAddressFamilies'], properties['PrivateIPC'], properties['ProtectProc']), ('', 'yes', 'invisible'))
        self.assertTrue({'kill', 'tgkill', 'pidfd_send_signal', '@debug'} <= set(properties['SystemCallFilter'].lstrip('~').split()))
        self.assertEqual(properties['ReadWritePaths'], str(out))
        self.assertEqual(properties['ReadOnlyPaths'], f'{self.clone} {tool.reference_path(self.RUN)}')
        self.assertEqual(properties['InaccessiblePaths'], str(tool.DB))
        self.assertEqual((journal['offline']['state'], journal['offline']['command']), ('running', ' '.join(tool.comparison_command(argv))))
        self.assertEqual(mode, 0o1770)  # sticky, the service group's: nobody can replace the comparator's own file
        self.assertIn(mock.call(out, 0, os.getgid()), self.chown.call_args_list)
        self.assertEqual(out.stat().st_mode & 0o7777, 0o700)  # root's alone afterwards
        journal = tool.journal()
        self.assertEqual((journal['offline']['state'], journal['offlinePassed']['session']['privateHeight']), ('passed', 1090))
        canonical = (tool.RECEIPTS / 'runs' / self.RUN / 'offline-compare.json').read_bytes()
        self.assertEqual(canonical, (tool.RECEIPTS / 'runs' / self.RUN / 'offline-compare-session-1.json').read_bytes())
        self.assertEqual(journal['offlinePassed']['session']['summarySha256'], sha(canonical))
        saved = json.loads(canonical)
        self.assertEqual(saved['invocations'], {'session': 'f00d', 'rollback': None, 'live': 'beef'})
        self.assertEqual(saved['databases']['before'], saved['databases']['after'])
        self.assertEqual(saved['databases']['before']['private'], journal['halts']['session']['private'])
        copy = (tool.RECEIPTS / 'runs' / self.RUN / 'comparator-session-1.json').read_bytes()
        self.assertEqual(copy, (out / 'receipt.json').read_bytes())
        self.assertEqual(saved['comparator']['receiptSha256'], sha(copy))
        with self.assertRaisesRegex(ValueError, 'already passed'):
            tool.offline_compare()

    def test_every_disagreement_fails_the_comparison_and_keeps_its_receipt(self):
        state = lambda **change: {'problems': [], 'capabilities': {'mode': 'canonical-stats-history', 'coreViewsReady': True, 'indexedBlock': 1090,
                                                                    'indexedBlockHash': f'0x{1090:064x}', **change}}
        checkpoint = {'height': 1090, 'hash': f'0x{1090:064x}', 'timestamp': 1, 'chainIdentityEqual': True,
                      'statsState': {'private': state(), 'reference': state()}}
        cases = {
            'exit 1': lambda: setattr(self, 'exit', 1),
            'no receipt': lambda: setattr(self, 'exit', 2),
            'error': lambda: self.receipt_extra.update(error={'code': 'reference-not-covering', 'message': 'take a new copy'}),
            'other session': lambda: self.receipt_extra.update(inputs={'sessionStart': 1}),
            'other tool': lambda: self.receipt_extra.update(tool={'files': [{'path': 'compare.mjs', 'sha256': 'f' * 64}]}),
            'other addon': lambda: self.receipt_extra.update(addon={'sha256': 'f' * 64}),
            'a script addon': lambda: self.receipt_extra.update(addon={'sha256': tool.journal()['tools']['files'][tool.ADDON], 'native': False}),
            'other schema': lambda: self.receipt_extra.update(schema='other'),
            'history not identical': lambda: self.receipt_extra.update(verdicts={'requiredIdentical': True, 'historyIdentical': False}),
            'history verdict missing': lambda: self.receipt_extra.update(verdicts={'requiredIdentical': True}),
            'another private generation': lambda: self.receipt_extra.update(databases={'private': {'manifest': {'sha256': 'f' * 64}}}),
            'no aligned reference sequence': lambda: self.receipt_extra.update(databases={**native_receipt(self.argv())['databases'],
                                                                                          'reference': {**native_receipt(self.argv())['databases']['reference'], 'alignedSequence': None}}),
            'a private database opened leniently': lambda: self.receipt_extra.update(databases={**native_receipt(self.argv())['databases'],
                                                                                                'private': {**native_receipt(self.argv())['databases']['private'], 'open': {}}}),
            'other windows': lambda: self.receipt_extra.update(windows=[{'name': 'session', 'exact': True, 'firstBlock': 1001, 'lastBlock': 1081}]),
            'height below the halt': lambda: setattr(self, 'height', 1089),
            'same height, another hash': lambda: self.receipt_extra.update(checkpoint={**checkpoint, 'hash': '0x' + 'e' * 64}),
            'a higher height without a hash': lambda: self.receipt_extra.update(checkpoint={**checkpoint, 'height': 1095, 'hash': None}),
            'an unpublished reference core': lambda: self.receipt_extra.update(checkpoint={**checkpoint, 'statsState': {
                'private': state(), 'reference': state(coreViewsReady=False)}}),
            'a Stats problem': lambda: self.receipt_extra.update(checkpoint={**checkpoint, 'statsState': {
                'private': {**state(), 'problems': ['the Stats cursor lacks public Burn coverage through P']}, 'reference': state()}}),
            'unexplained differences with passing verdicts': lambda: self.receipt_extra.update(unexplained={'total': 2}),
            'unexplained details under a zero total': lambda: self.receipt_extra.update(unexplained={'total': 0, 'details': [{'kind': 'history'}]}),
            'no scan of the databases': lambda: self.receipt_extra.update(counts={}),
            'no history evidence': lambda: self.receipt_extra.update(requiredIdenticalEvidence={}),
            'a history group with a one-sided row': lambda: self.receipt_extra.update(requiredIdenticalEvidence={'historyGroups': {
                **native_receipt(self.argv())['requiredIdenticalEvidence']['historyGroups'],
                'historyElements': {'private': 4, 'reference': 3, 'identicalBytes': 3, 'encodingOnly': 0, 'allowlisted': 0, 'unexplained': 1,
                                    'onlyPrivate': 1, 'onlyReference': 0}}}),
            # Every row of a group is classified exactly once: identical, encoding-only or allowlisted.
            'a history group whose outcomes do not add up': lambda: self.receipt_extra.update(requiredIdenticalEvidence={'historyGroups': {
                **native_receipt(self.argv())['requiredIdenticalEvidence']['historyGroups'],
                'historyElements': {'private': 3, 'reference': 3, 'identicalBytes': 0, 'encodingOnly': 0, 'allowlisted': 0, 'unexplained': 0,
                                    'onlyPrivate': 0, 'onlyReference': 0}}}),
            'other evidence entries': lambda: self.receipt_extra.update(inputs={**native_receipt(self.argv())['inputs'], 'evidenceEnv': {}}),
            'a replay floor below the copied checkpoint': lambda: self.receipt_extra.update(databases={**native_receipt(self.argv())['databases'],
                'reference': {**native_receipt(self.argv())['databases']['reference'], 'sequenceBounds': {'checkpoint': '0', 'last': '60'}}}),
            'an alignment outside the replayable bounds': lambda: self.receipt_extra.update(databases={**native_receipt(self.argv())['databases'],
                'reference': {**native_receipt(self.argv())['databases']['reference'], 'alignedSequence': '0',
                              'open': {'allowIncompleteTail': True, 'throughSequence': '0'}}}),
        }
        for attempt, (label, make) in enumerate(cases.items(), start=1):
            with self.subTest(label):
                self.exit, self.receipt_extra, self.height = 0, {}, None
                make()
                with self.assertRaisesRegex(ValueError, 'did not pass'):
                    tool.offline_compare()
                journal = tool.journal()
                self.assertEqual((journal['offline']['attempt'], journal['offline']['state']), (attempt, 'failed'))
                self.assertNotIn('offlinePassed', journal)
                self.assertTrue((tool.RECEIPTS / 'runs' / self.RUN / f'offline-compare-session-{attempt}.json').is_file())
                self.assertIsNone(journal['offline'].get('recopy'))
        self.assertEqual(tool.journal()['offline']['errorCode'], None)
        self.assertFalse((tool.RECEIPTS / 'runs' / self.RUN / 'offline-compare.json').exists())
        self.exit, self.receipt_extra, self.height = 0, {}, None
        self.assertEqual(tool.offline_compare()['attempt'], len(cases) + 1)

    def argv(self):
        entry = tool.journal()
        windows = tool.expected_windows(entry, 'session')
        return tool.comparator_argv(entry, 'session', (entry.get('offline') or {}).get('attempt', 0) + 1, windows)

    def test_only_a_valid_receipt_with_a_recoverable_error_permits_a_new_copy(self):
        self.exit = 2
        self.receipt_extra = {'error': {'code': 'reference-behind', 'message': 'copy again'}, 'verdicts': {'requiredIdentical': False, 'historyIdentical': False}}
        with self.assertRaisesRegex(ValueError, 'did not pass'):
            tool.offline_compare()
        entry = tool.journal()
        self.assertEqual(entry['offline']['recopy'], {'code': 'reference-behind', 'digest': entry['reference']['digest']['sha256'],
                                                      'identity': entry['reference']['live'], 'copiedAt': entry['reference']['copiedAt']})
        self.receipt_extra = {'error': {'code': 'reference-behind', 'message': 'copy again'}, 'verdicts': {'requiredIdentical': False, 'historyIdentical': False},
                              'inputs': {'sessionStart': 1}}
        with self.assertRaisesRegex(ValueError, 'did not pass'):
            tool.offline_compare()
        self.assertIsNone(tool.journal()['offline'].get('recopy'))  # a receipt for other inputs grants nothing

    def test_a_database_that_changes_after_its_capture_or_while_the_comparator_runs_fails_it(self):
        wal = next(p for p in self.clone.iterdir() if '-wal-' in p.name)
        wal.write_bytes(wal.read_bytes() + b'x')
        with self.assertRaisesRegex(ValueError, 'changed since it was captured'):
            tool.offline_compare()
        self.assertFalse(self.runs)
        wal.write_bytes(wal.read_bytes()[:-1])
        def writes(*args, timeout):
            code = self.comparator(*args, timeout=timeout)
            copied = next(p for p in tool.reference_path(self.RUN).iterdir() if '-wal-' in p.name)
            copied.write_bytes(copied.read_bytes().replace(b'wal', b'WAL', 1))  # same size, same inode: only the bytes differ
            return code
        tool.run_status.side_effect = writes
        with self.assertRaisesRegex(ValueError, 'a database changed while the comparator ran'):
            tool.offline_compare()

    def test_an_unexpected_output_file_fails_the_comparison(self):
        def extra(*args, timeout):
            code = self.comparator(*args, timeout=timeout)
            (tool.out_dir(self.RUN, 'session', 1) / 'scratch.json').write_text('{}')
            return code
        tool.run_status.side_effect = extra
        with self.assertRaisesRegex(ValueError, 'output directory holds'):
            tool.offline_compare()

    def test_a_receipt_of_the_service_user_is_refused(self):
        with mock.patch.object(tool, 'service_ids', return_value=(os.getuid(), os.getgid())), self.assertRaisesRegex(ValueError, 'unexpected comparator receipt'):
            tool.offline_compare()

    def test_a_receipt_of_another_uid_than_the_comparisons_own_invocation_is_refused(self):
        self.observed = {'uid': os.getuid() + 1, 'invocation': 'c0ffee'}
        with mock.patch.object(tool, 'DYNAMIC_UIDS', {os.getuid(), os.getuid() + 1}):
            with self.assertRaisesRegex(ValueError, 'unexpected comparator receipt'):
                tool.offline_compare()
            self.assertEqual((tool.journal()['offline']['uid'], tool.journal()['offline']['invocation']), (os.getuid() + 1, 'c0ffee'))
            entry = tool.journal()
            entry['offline'].pop('uid')
            tool.write_journal(entry)
        self.observed = {}  # no uid observed while it ran: nothing binds the receipt to it
        with self.assertRaisesRegex(ValueError, 'unexpected comparator receipt'):
            tool.offline_compare()

    def test_the_comparators_uid_is_read_from_its_own_invocation_before_the_gate_lets_it_run(self):
        unit = tool.compare_unit(self.RUN, 'session', 1)
        command, gate = '/x/node /x/compare.mjs --out /x/receipt.json', '/usr/bin/flock -s /x/gate.lock /bin/true'
        exec_line = lambda cmd: f'{{ path={cmd.split()[0]} ; argv[]={cmd} ; ignore_errors=no ; start_time=[n/a] }}'
        seen, done, events = {}, threading.Event(), []
        self.fake.props.update({(unit, 'UID'): '[not set]', (unit, 'InvocationID'): '', (unit, 'ExecStart'): exec_line(command),
                                (unit, 'ExecStartPre'): exec_line(gate)})
        args = lambda: (unit, command, gate, seen, done, lambda: events.append(('released', dict(seen))), lambda: events.append(('persisted', dict(seen))))
        watcher = threading.Thread(target=self.WATCH, args=args())
        watcher.start()
        self.fake.props.update({(unit, 'UID'): str(os.getuid()), (unit, 'InvocationID'): 'c0ffee'})  # the rig's dynamic range
        watcher.join(10)
        self.assertEqual(seen, {'uid': os.getuid(), 'invocation': 'c0ffee'})
        self.assertEqual(events, [('persisted', seen), ('released', seen)])  # journaled before the gate opens
        for label, change in (('a uid outside the dynamic range', {(unit, 'UID'): str(os.getuid() + 1)}),
                              ('same argv, another executable', {(unit, 'ExecStart'): exec_line(command).replace('path=/x/node', 'path=/other')}),
                              ('another command', {(unit, 'ExecStart'): exec_line('/bin/sh -c true')}),
                              ('another gate', {(unit, 'ExecStartPre'): exec_line('/bin/true')})):
            with self.subTest(label):
                saved = dict(self.fake.props)
                self.fake.props.update(change)
                seen.clear()
                events.clear()
                done = threading.Event()
                watcher = threading.Thread(target=self.WATCH, args=args())
                watcher.start()
                threading.Event().wait(0.2)
                done.set()
                watcher.join(10)
                self.assertEqual((seen, events), ({}, [('released', {})]))  # never observed; the receipt is then bound to nothing
                self.fake.props.clear()
                self.fake.props.update(saved)

    def test_without_an_observation_the_comparator_is_stopped_at_its_gate_before_it_opens(self):
        unit = tool.compare_unit(self.RUN, 'session', 1)
        command = '/x/node /x/compare.mjs'
        self.fake.states[unit].update(LoadState='loaded', ActiveState='activating')
        self.fake.props.update({(unit, 'UID'): '[not set]', (unit, 'ExecStart'): f'{{ path=/x/node ; argv[]={command} ; ignore_errors=no }}'})
        seen, events = {}, []
        with mock.patch.object(tool, 'GATE_SECONDS', 0.2):
            self.WATCH(unit, command, '/usr/bin/flock -s /x/gate.lock /bin/true', seen, threading.Event(),
                       lambda: events.append(('released', self.fake.verbs('stop'))), lambda: events.append('persisted'))
        self.assertEqual(seen, {'timedOut': True})
        self.assertEqual(len(events), 1)
        self.assertIn(('systemctl', 'stop', unit), events[0][1])  # stopped first, then the gate opens

    def test_the_comparator_waits_at_its_gate_until_its_uid_was_read(self):
        modes, real_flock = [], tool.fcntl.flock

        def flock(fd, op):
            if op == tool.fcntl.LOCK_EX:
                modes.append(stat.S_IMODE(tool.out_dir(self.RUN, 'session', 1).stat().st_mode))
            return real_flock(fd, op)
        with mock.patch.object(tool.fcntl, 'flock', side_effect=flock):
            tool.offline_compare()
        self.assertEqual(modes, [0o700])  # locked while only root can enter, before the group may open the gate
        args = self.runs[0][0]
        out = tool.out_dir(self.RUN, 'session', 1)
        self.assertIn(f'--property=ExecStartPre={tool.EMPTY_ENV} /usr/bin/flock -s {out / tool.GATE} /bin/true', args)
        self.assertEqual(self.released, [(tool.compare_unit(self.RUN, 'session', 1), f'{tool.EMPTY_ENV} /usr/bin/flock -s {out / tool.GATE} /bin/true')])
        self.assertEqual(tool.journal()['offline']['uid'], os.getuid())
        gate = (out / tool.GATE).lstat()
        self.assertEqual((stat.S_ISREG(gate.st_mode), stat.S_IMODE(gate.st_mode)), (True, 0o640))

    def test_the_live_writers_evidence_entries_are_read_from_its_environment_at_the_halt(self):
        recorded = tool.journal()['halts']['session']['liveEvidenceEnv']
        self.assertEqual(recorded, {'STATS_ACCOUNT_CREATION_FILE': '/srv/evidence/manifest.json', 'STATS_ACCOUNT_CREATION_SHA256': 'a' * 64})
        (self.root / 'proc/4041').mkdir()
        (self.root / 'proc/4041/environ').write_bytes(b'STATS_ACCOUNT_CREATION_FILE=/srv/a b/manifest.json\0')
        with self.assertRaisesRegex(ValueError, 'unexpected live evidence entry'):
            tool.live_evidence(4041)
        (self.root / 'proc/4041/environ').write_bytes(b'UNRELATED_FILE=/x\0')
        self.assertEqual(tool.live_evidence(4041), {})
        self.assertFalse(tool.evidence_record({'UNRELATED_FILE': '/x'}) or tool.evidence_record({'STATS_ACCOUNT_CREATION_FILE': ''}))
        # The comparator's ten evidence specs (lib/evidence.mjs): each a path name and its SHA-256 name.
        names = list(tool.EVIDENCE_ENV)
        self.assertEqual((len(names), len(set(names))), (20, 20))
        self.assertEqual(names[1::2], [re.sub(r'_(FILE|PATH)$', '_SHA256', name) for name in names[0::2]])

    def test_a_malformed_verdict_never_reaches_a_summary(self):
        huge = 'x' * (2 << 20)
        extract = tool.receipt_extract({'verdicts': {'requiredIdentical': huge, 'historyIdentical': True}})
        self.assertEqual(extract['verdicts'], {'requiredIdentical': None, 'historyIdentical': True})
        self.assertLess(len(json.dumps(extract)), 4096)
        self.assertEqual(tool.receipt_extract({'verdicts': {'requiredIdentical': True}, 'windows': ['x'] * 10}, 2 << 20),
                         {'truncated': True, 'bytes': 2 << 20, 'verdicts': {'requiredIdentical': True, 'historyIdentical': None}})
        self.receipt_extra = {'verdicts': {'requiredIdentical': huge, 'historyIdentical': huge}}
        with self.assertRaisesRegex(ValueError, 'did not pass'):
            tool.offline_compare()
        summary = (tool.RECEIPTS / 'runs' / self.RUN / 'offline-compare-session-1.json').read_bytes()
        self.assertLess(len(summary), 1 << 20)
        self.assertNotIn(b'xxxxxxxx', summary)
        self.receipt_extra = {'schema': huge, 'checkpoint': {'height': huge}}  # diagnostics quoting malformed values stay bounded
        with self.assertRaisesRegex(ValueError, 'did not pass'):
            tool.offline_compare()
        problems = json.loads((tool.RECEIPTS / 'runs' / self.RUN / 'offline-compare-session-2.json').read_bytes())['problems']
        self.assertTrue(problems and len(problems) <= 65 and all(len(problem) <= 600 for problem in problems))

    def test_it_needs_this_rounds_copied_reference_no_writer_and_the_same_node(self):
        entry = tool.journal()
        entry['reference']['state'] = 'copying'
        tool.write_journal(entry)
        with self.assertRaisesRegex(ValueError, 'run reference'):
            tool.offline_compare()
        entry['reference']['state'] = 'copied'
        tool.write_journal(entry)
        self.fake.states[tool.UNIT].update(ActiveState='active')
        with self.assertRaisesRegex(ValueError, 'is running'):
            tool.offline_compare()
        self.fake.states[tool.UNIT].update(ActiveState='inactive')
        with mock.patch.object(tool, 'node_digest', return_value={**NODE_FILE, 'sha256': 'd' * 64}), self.assertRaisesRegex(ValueError, 'changed since'):
            tool.offline_compare()
        self.assertFalse(self.runs)

    def test_an_interrupted_comparison_is_settled_by_proving_its_comparator(self):
        def interrupted(*args, timeout):
            raise KeyboardInterrupt
        tool.run_status.side_effect = interrupted
        with self.assertRaises(KeyboardInterrupt):
            tool.offline_compare()
        entry = tool.journal()
        self.assertEqual(entry['offline']['state'], 'running')
        unit = entry['offline']['unit']
        self.fake.states[unit].update(ActiveState='active')
        self.fake.props[(unit, 'ExecStart')] = '{ path=/x ; argv[]=/opt/node/bin/node other.mjs ; ignore_errors=no }'
        tool.run_status.side_effect = self.comparator
        self.fake.calls.clear()
        with self.assertRaisesRegex(ValueError, 'not the recorded comparator'):
            tool.offline_compare()
        self.assertFalse(self.fake.verbs('stop'))
        self.fake.props[(unit, 'ExecStart')] = f'{{ path={tool.EMPTY_ENV} ; argv[]={entry["offline"]["command"]} ; ignore_errors=no }}'
        result = tool.offline_compare()
        self.assertEqual(self.fake.verbs('stop'), [('systemctl', 'stop', unit)])
        self.assertEqual((result['attempt'], result['passed']), (2, True))

    def test_a_durable_summary_is_reconciled_not_lost_or_contradicted(self):
        real = tool.write_journal
        calls = []

        def interrupted(value):
            calls.append(value.get('offline', {}).get('state'))
            if value.get('offline', {}).get('state') == 'passed':
                raise KeyboardInterrupt  # the summary is durable, the journal does not record it
            return real(value)
        with mock.patch.object(tool, 'write_journal', side_effect=interrupted), self.assertRaises(KeyboardInterrupt):
            tool.offline_compare()
        self.assertEqual(tool.journal()['offline']['state'], 'running')
        self.assertFalse((tool.RECEIPTS / 'runs' / self.RUN / 'offline-compare.json').exists())
        with self.assertRaisesRegex(ValueError, 'already passed'):
            tool.offline_compare()  # reconciled from the durable summary: attempt 1 passed
        journal = tool.journal()
        self.assertEqual((journal['offline']['state'], journal['offlinePassed']['session']['attempt']), ('passed', 1))
        self.assertTrue((tool.RECEIPTS / 'runs' / self.RUN / 'offline-compare.json').exists())
        self.assertEqual(len(self.runs), 1)

    def test_the_catch_up_windows_come_from_what_each_round_recorded_of_its_own_writer(self):
        entry = tool.journal()
        self.assertEqual(tool.catch_up_windows(entry, 'session'), [('startup', 901, 958)])
        # Progress lines name the target exactly; the first line bounds the first block from below.
        entry['startupBound'] = bound(1100, [970], 950)
        self.assertEqual(tool.catch_up_windows(entry, 'session'), [('startup', 926, 970)])
        entry['startupBound'] = bound(1100, [1050], 925)
        self.assertEqual(tool.catch_up_windows(entry, 'session'), [('startup', 901, 1000)])  # before the session
        # Without lines the backfill holds no multiple of the batch: it ends before the next one.
        entry['startupBound'] = bound(960)  # no line, and the sample height 925 between 901 and 960: indeterminate
        with self.assertRaisesRegex(ValueError, 'indeterminate'):
            tool.catch_up_windows(entry, 'session')
        entry['startupBound'] = bound(910)
        self.assertEqual(tool.catch_up_windows(entry, 'session'), [('startup', 901, 910)])
        entry['startupBound'] = bound(900)  # ready at the clone's own height: a proven empty backfill, its old tip at 900
        self.assertEqual(tool.catch_up_windows(entry, 'session'), [('startup', 901, 901)])
        entry['startupBound'] = bound(1100, [970, 990], 950)
        with self.assertRaisesRegex(ValueError, 'several targets'):
            tool.catch_up_windows(entry, 'session')
        entry['startupBound'] = bound(1100, [970], 950)
        entry['cloneLive']['indexedBefore'] = 1000
        with self.assertRaisesRegex(ValueError, 'is empty'):
            tool.catch_up_windows(entry, 'session')
        entry.pop('startupBound')
        with self.assertRaisesRegex(ValueError, 'startup backfill evidence'):
            tool.catch_up_windows(entry, 'session')

    def test_the_staged_release_must_select_the_bridge_releases_dependencies(self):
        real = module('private_rehearsal_release', ROOT / 'ops/stats-backlog/private-rehearsal.py')
        stage, bridge = self.root / 'stage', self.root / 'bridge/release'
        (stage / 'release/dist').mkdir(parents=True)
        (stage / 'ops').mkdir()
        (stage / 'release/dist/a.js').write_text('a')
        inventory = json.dumps({'files': {'dist/a.js': sha(b'a')}}).encode()
        (stage / 'ops/runtime.json').write_bytes(inventory)
        (self.root / 'modules').mkdir()
        (self.root / 'other').mkdir()
        bridge.mkdir(parents=True)
        (bridge / 'node_modules').symlink_to(self.root / 'modules')
        with mock.patch.multiple(real, BACKLOG_STAGE=stage, BACKLOG_RELEASE=stage / 'release', BRIDGE_RELEASE=bridge,
                                 BACKLOG_INVENTORY_PIN=sha(inventory), root_owned=lambda path: None):
            (stage / 'release/node_modules').symlink_to(self.root / 'modules')
            self.assertEqual(real.verify_staged_release()['files'], 1)
            (stage / 'release/node_modules').unlink()
            (stage / 'release/node_modules').symlink_to(self.root / 'other')
            with self.assertRaisesRegex(ValueError, 'another dependency directory'):
                real.verify_staged_release()

    def test_the_node_binary_and_every_directory_above_it_must_be_roots(self):
        real = module('private_rehearsal_node', ROOT / 'ops/stats-backlog/private-rehearsal.py')
        node = self.root / 'opt/node/bin/node'
        node.parent.mkdir(parents=True)
        node.write_bytes(b'#!node\n')
        os.chmod(node, 0o755)
        real_lstat = Path.lstat

        def lstat(path):
            """Above the test's own directory, the system's directories stand in for root's."""
            info = real_lstat(path)
            if self.root not in (path, *path.parents):
                return os.stat_result((stat.S_IFDIR | 0o755, info.st_ino, info.st_dev, 1, real.ROOT_UID, 0, 0, 0, 0, 0))
            return info
        self.stack.enter_context(mock.patch.object(Path, 'lstat', lstat))
        with mock.patch.object(real, 'ROOT_UID', os.getuid()):
            self.assertEqual(real.node_digest(str(node))['sha256'], sha(b'#!node\n'))
            os.chmod(node, 0o775)
            with self.assertRaisesRegex(ValueError, 'is not root-owned and protected'):
                real.node_digest(str(node))
            os.chmod(node, 0o755)
        with mock.patch.object(real, 'ROOT_UID', os.getuid() + 1), self.assertRaisesRegex(ValueError, 'is not root-owned and protected'):
            real.node_digest(str(node))  # owned by anyone but root (a tarball's uid), the binary could be replaced


class RollbackRig(OfflineRig):
    def setUp(self):
        super().setUp()
        self.byte_checks()
        self.stack.enter_context(mock.patch.object(h, 'checked_host'))
        self.stack.enter_context(mock.patch.object(h, 'worker_identity', return_value=4242))
        self.stack.enter_context(mock.patch.object(tool, 'verify_staged_release', return_value={'files': 304}))
        self.halted()
        self.stack.enter_context(mock.patch.object(tool, 'run_status', side_effect=lambda *args, timeout: self.passing(args)))
        tool.offline_compare()
        self.identity = self.stack.enter_context(mock.patch.object(tool, 'private_identity', return_value=(5151, ['127.0.0.1:4041'])))
        self.effective = self.stack.enter_context(mock.patch.object(tool, 'verify_effective', return_value={'ok': True, 'admittedProductionPreflights': []}))
        self.fake.props.update({(tool.ROLLBACK_UNIT, 'InvocationID'): 'cafe', (tool.ROLLBACK_UNIT, 'MainPID'): '5151'})
        (self.root / 'proc/5151').mkdir(parents=True)
        (self.root / 'proc/5151/environ').write_bytes(b'PORT=4041\0')
        (self.root / 'proc/5151/root').symlink_to('/')  # the unit's namespace sees the host's interpreter
        # The rolled-back writer's own startup: a backfill from 1091 to 1105 logged at 1100, ready at 1110.
        self.fake.journal = '250.000000 host node[8]: Indexed SORA block 1100/1105'
        self.heights[tool.API] = 1110

    def passing(self, args, height=None):
        self.assertEqual(args[args.index(NODE)-1:args.index(NODE)+2], type(args)((str(tool.EMPTY_ENV), NODE, tool.COMPARE_ENTRY_CHECK)))
        argv = [NODE, *args[args.index(NODE)+2:]]
        out = Path(dict(zip(argv[3::2], argv[4::2]))['--out'])
        out.write_text(json.dumps(native_receipt(argv, height)))
        return 0, '', ''

    def rollback_files(self):
        return tool.private_files(self.pin, h.BRIDGE_RUNTIME, tool.ROLLBACK_UNIT, tool.ROLLBACK_VIEW)


class RollbackTests(RollbackRig):
    def test_the_rollback_unit_is_what_start_canary_writes_today_with_only_name_ports_listeners_view_and_limits_added(self):
        actual = self.rollback_files()
        self.assertIs(h.verified_runtime(), h.BRIDGE_RUNTIME)  # the installed selection, read from the live drop-ins
        canary = {name: c.private_drop(name, h.BRIDGE_RUNTIME, self.pin) for name in h.runtime_drop_pins(h.BRIDGE_RUNTIME)}
        canary[h.DATA_OVERRIDE] = c.override(self.pin, True)
        canary_launch = c.private_launch(h.BRIDGE_RUNTIME, self.pin).decode()
        base, drops = tool.unit_files(tool.ROLLBACK_UNIT)
        self.assertEqual(set(actual), {base, *(drops / n for n in canary), drops / tool.LAUNCH})
        self.assertNotIn(drops / 'zz-116-stats-backlog.conf', actual)
        for name, data in canary.items():
            self.assertEqual(actual[drops / name], data, name)
        expected = (canary_launch.replace(' PORT=4040 ', ' PORT=4041 ')
                    .replace(' WORKER_METRICS_PORT=9470 ', ' WORKER_METRICS_PORT=9471 HOST=127.0.0.1 WORKER_METRICS_HOST=127.0.0.1 ')
                    .replace('\nExecStart=\n', f'\nBindReadOnlyPaths={tool.ROLLBACK_VIEW}:{tool.LIVE_DIR}\nOOMScoreAdjust=1000\n'
                             f'MemoryMax={7 << 30}\nCPUWeight=20\nIOWeight=20\nSendSIGKILL=yes\nTimeoutStopSec=165\nExecStart=\n'))
        self.assertEqual(actual[drops / tool.LAUNCH].decode(), expected)
        command = tool.launch_command(actual, tool.ROLLBACK_UNIT)
        self.assertEqual(tool.launcher_node(command, tool.BRIDGE_RELEASE), NODE)
        self.assertIn(f'--chdir={tool.BRIDGE_RELEASE} ', command)
        self.assertNotIn('CHAIN_STATS_BACKLOG_THRESHOLD_BLOCKS', command)
        self.assertIn(f'Restart=no\nBindPaths={self.stage}/canary/live:{h.DB}\n', expected)

    def test_rollback_journals_first_unseals_the_compared_clone_and_starts_the_bridge_release_on_it(self):
        files = self.rollback_files()
        order = []
        real_run = self.fake.__call__

        def watch(*args, timeout=90):
            if args[:2] in (('systemctl', 'daemon-reload'), ('systemctl', '--show-transaction')):
                order.append((args[1], tool.journal()['phase'], sorted(tool.journal()['rollback']['files']) == sorted(map(str, files)),
                              stat.S_IMODE(self.clone.stat().st_mode)))
            return real_run(*args, timeout=timeout)
        with mock.patch.object(tool, 'run', side_effect=watch):
            result = tool.rollback()
        self.assertEqual(order, [('daemon-reload', 'rollback-unit', True, 0o750), ('--show-transaction', 'rollback-starting', True, 0o700)])
        for path, data in files.items():
            self.assertEqual(path.read_bytes(), data)
        self.assertEqual(sorted(p.name for p in tool.ROLLBACK_VIEW.iterdir()), sorted(p.name for p in self.live.iterdir()))
        self.identity.assert_called_once_with(self.clone, tool.ROLLBACK_UNIT, tool.ROLLBACK_VIEW, release=tool.BRIDGE_RELEASE, guard=mock.ANY)
        self.effective.assert_called_once_with(self.pin, files, tool.ROLLBACK_UNIT, tool.ROLLBACK_VIEW, h.BRIDGE_RUNTIME, None, {})
        journal = tool.journal()
        self.assertEqual((journal['phase'], journal['rollback']['invocation'], journal['rollback']['pid']), ('rollback-running', 'cafe', 5151))
        self.assertEqual((journal['rollback']['startupBound']['readyIndexed'], journal['rollback']['startupBound']['backfill']['targets']), (1110, [1105]))
        self.assertEqual(journal['rollback']['viewFiles'], tool.view_inventory(tool.ROLLBACK_VIEW))
        self.assertEqual(journal['rollback']['dropsIdentity'], tool.identity(tool.unit_files(tool.ROLLBACK_UNIT)[1]))
        self.assertEqual(journal['rollback']['sessionPass']['attempt'], 1)
        self.assertEqual(result['installedSelection'], 'zz-115-bridge-history.conf')
        self.assertFalse(any(p.name.startswith('pi-stats-backlog-view-') for p in (self.root / 'run').iterdir()))  # no temporary view
        with self.assertRaisesRegex(ValueError, 'rehearsal is rollback-running'):
            tool.rollback()

    def test_rollback_refuses_before_a_passing_first_comparison_and_on_any_changed_precondition(self):
        entry = tool.journal()
        saved = json.loads(json.dumps(entry))
        wal = next(p for p in self.clone.iterdir() if '-wal-' in p.name)
        summary = tool.RECEIPTS / 'runs' / self.RUN / 'offline-compare-session-1.json'
        copy = tool.RECEIPTS / 'runs' / self.RUN / 'comparator-session-1.json'
        kept = {path: path.read_bytes() for path in (summary, copy)}
        cases = {
            'no passing comparison': lambda e: e.pop('offlinePassed'),
            'a comparison still running': lambda e: e['offline'].update(state='running'),
            'a pass of another attempt': lambda e: e['offlinePassed']['session'].update(attempt=2),
            'a pass with another receipt digest': lambda e: e['offlinePassed']['session'].update(receiptSha256='f' * 64),
            'a changed passing summary': lambda e: summary.write_bytes(kept[summary].replace(b'"passed": true', b'"passed": false')),
            "a changed comparator receipt's copy": lambda e: copy.write_bytes(kept[copy] + b' '),
            'a halt record the passing summary is not about': lambda e: e['halts']['session']['private'].update(sha256='f' * 64),
            'activated layer': lambda e: (self.live / 'zz-116-stats-backlog.conf').write_bytes((STAGE / 'ops/zz-116-stats-backlog.conf').read_bytes()),
            'another node': lambda e: e.update(node='/usr/local/bin/node'),
            'busy ports': lambda e: setattr(self.fake, 'listening', 'LISTEN 0 511 127.0.0.1:4041 0.0.0.0:*'),
            'backlog writer active': lambda e: self.fake.states[tool.UNIT].update(ActiveState='active'),
            'admission pending': lambda e: tool.PENDING.write_text('{}'),
            'a changed clone': lambda e: wal.write_bytes(wal.read_bytes() + b'x'),
            'no comparator option for the rollback window': lambda e: tool.WINDOW_OPTIONS.pop('rollback'),
        }
        content = wal.read_bytes()
        for label, make in cases.items():
            with self.subTest(label):
                current = json.loads(json.dumps(saved))
                make(current)
                tool.write_journal(current)
                with self.assertRaises(ValueError, msg=label):
                    tool.rollback()
                self.assertFalse(tool.unit_files(tool.ROLLBACK_UNIT)[0].exists())
                (self.live / 'zz-116-stats-backlog.conf').unlink(missing_ok=True)
                self.fake.listening = ''
                self.fake.states[tool.UNIT].update(ActiveState='inactive')
                tool.PENDING.unlink(missing_ok=True)
                wal.write_bytes(content)
                tool.WINDOW_OPTIONS.update(ROLLBACK_OPTIONS)
                for path, data in kept.items():
                    path.write_bytes(data)
        tool.write_journal(saved)
        self.assertFalse(self.fake.verbs('start'))

    def test_a_pass_an_earlier_revision_recorded_does_not_authorize_a_rollback(self):
        entry = tool.journal()
        entry['offline'].pop('uid')
        tool.write_journal(entry)
        with self.assertRaisesRegex(ValueError, 'recorded by an earlier revision'):
            tool.rollback()
        entry['offline']['uid'] = os.getuid()
        entry['halts']['session'].pop('liveEvidenceEnv')  # an earlier revision's halt, and its comparison passed no entries
        entry['offline']['command'] = ' '.join(tool.comparator_argv(entry, 'session', entry['offline']['attempt'], entry['offline']['windows']))
        tool.write_journal(entry)
        with self.assertRaisesRegex(ValueError, 'recorded by an earlier revision'):
            tool.rollback()
        self.assertFalse(tool.unit_files(tool.ROLLBACK_UNIT)[0].exists())

    def test_a_run_that_began_in_another_boot_is_not_rolled_back(self):
        (self.root / 'boot_id').write_text('another-boot\n')
        with self.assertRaisesRegex(ValueError, 'began in another boot'):
            tool.rollback()
        self.assertFalse(tool.unit_files(tool.ROLLBACK_UNIT)[0].exists())
        self.assertIsNone(tool.journal().get('rollback'))

    def test_the_node_binary_is_checked_again_just_before_the_clone_is_unsealed(self):
        with mock.patch.object(tool, 'node_digest', return_value={**NODE_FILE, 'sha256': 'd' * 64}), \
                self.assertRaisesRegex(ValueError, 'changed since the run began'):
            tool.rollback()
        self.assertEqual(stat.S_IMODE(self.clone.stat().st_mode), 0o750)  # still sealed
        self.assertFalse(self.fake.verbs('start'))

    def test_a_failed_rollback_start_stops_the_unit_and_cleanup_removes_everything(self):
        # systemd ran the job it enqueued; the writer then failed its identity check, so the started unit is stopped.
        self.identity.side_effect = ValueError('the rollback writer listens on unexpected sockets')
        base, drops = tool.unit_files(tool.ROLLBACK_UNIT)
        files = self.rollback_files()
        real_run = self.fake.__call__

        def reload(*args, timeout=90):
            if args == ('systemctl', 'daemon-reload') and base.exists():  # systemd loads the new unit
                self.fake.states[tool.ROLLBACK_UNIT].update(LoadState='loaded')
                self.fake.props.update({(tool.ROLLBACK_UNIT, 'FragmentPath'): str(base),
                                        (tool.ROLLBACK_UNIT, 'DropInPaths'): ' '.join(str(p) for p in files if p.parent == drops)})
            return real_run(*args, timeout=timeout)
        with mock.patch.object(tool, 'run', side_effect=reload), self.assertRaisesRegex(ValueError, 'unexpected sockets'):
            tool.rollback()
        self.assertIn(('systemctl', 'stop', tool.ROLLBACK_UNIT), self.fake.verbs('stop'))
        journal = tool.journal()
        self.assertEqual(journal['phase'], 'rollback-failed')
        self.assertEqual((journal['rollback']['startJob'], journal['rollback']['invocation']), (self.fake.job, 'cafe'))
        self.assertIn('unexpected sockets', journal['rollback']['error'])
        result = tool.cleanup()
        self.assertEqual(sorted(result['removedRollbackUnitFiles']), sorted(str(p) for p in files))
        self.assertTrue(result['removedRollbackView'] and result['removedReference'] and result['removedHelpers'] and result['removedClone'])
        self.assertFalse(drops.exists() or tool.ROLLBACK_VIEW.exists() or tool.tools_dir(self.RUN).exists())
        self.assertFalse(tool.reference_path(self.RUN).parent.exists())
        self.assertFalse((tool.RECEIPTS / 'active.json').exists())
        self.assertEqual(result['receiptFoldersLeft'], [])
        for folder in (tool.RECEIPTS, tool.RECEIPTS / 'runs', tool.RECEIPTS / 'runs' / self.RUN):
            self.assertEqual(folder.stat().st_mode & 0o777, 0o750)
        receipts = sorted(p.name for p in (tool.RECEIPTS / 'runs' / self.RUN).iterdir())
        self.assertIn('offline-compare.json', receipts)
        self.assertIn('offline-session-1', receipts)  # the comparator's own output stays as evidence
        self.fake.states.clear()  # systemd unloads both units once their files are gone
        self.assertEqual(tool.cleanup()['note'], 'no recorded rehearsal')


class RollbackRoundTests(RollbackRig):
    def setUp(self):
        super().setUp()
        tool.rollback()
        self.loaded(tool.ROLLBACK_UNIT, 'cafe')
        base, drops = tool.unit_files(tool.ROLLBACK_UNIT)
        self.fake.props[(tool.ROLLBACK_UNIT, 'DropInPaths')] = ' '.join(p for p in tool.journal()['rollback']['files'] if Path(p).parent == drops)
        self.heights = {tool.API: 1400, tool.LIVE_API: 1400}
        self.fake.journal = '300.000000 host node[8]: Indexed SORA block 1100/1105'
        self.fake.calls.clear()
        # The chain advances: every read of the live writer finds the next block, and the private writer keeps up.
        def advancing(port):
            if port == tool.LIVE_API:
                self.heights[tool.LIVE_API] += 1
                self.heights[tool.API] = self.heights[tool.LIVE_API]
            return idle_at(self.heights[port])
        tool.health.side_effect = advancing

    def caught(self, **extra):
        return {**observation(private=1400, live=1400, gauges={name: None for name in tool.METRIC_NAMES}), 'round': 'rollback',
                'live': idle_at(1400), **extra}

    def test_status_observes_the_rolled_back_writer_and_succeeds_only_beside_a_healthy_live_writer(self):
        with mock.patch.object(tool, 'metrics', return_value={name: None for name in tool.METRIC_NAMES}):
            seen = tool.status(wait_caught_up=60)
        self.assertEqual((seen['round'], seen['caughtUp'], seen['sameInvocation']), ('rollback', True, True))
        self.assertIn(('journalctl', '_SYSTEMD_INVOCATION_ID=cafe', '-o', 'short-unix', '--no-pager'), self.fake.calls)
        with self.assertRaisesRegex(ValueError, 'runs no backlog session'):
            tool.status(wait_session=60)
        for label, live in {'lagging': {'health': healthy(1400, 40), 'capabilities': {'indexedBlock': 1400}},
                            'not ready, lag 0': {'health': healthy(1400, 0, ready=False), 'capabilities': {'indexedBlock': 1400}},
                            'inconsistent heads': {'health': {**healthy(1400), 'workerLatestFinalizedBlock': 1500}, 'capabilities': {}}}.items():
            with self.subTest(label), mock.patch.object(tool, 'observe', return_value={**self.caught(), 'caughtUp': True, 'live': live}), \
                    mock.patch.object(tool.time, 'monotonic', side_effect=[0, 0, 0, 0, 100]), self.assertRaisesRegex(ValueError, 'did not hold in time'):
                tool.status(wait_caught_up=10)

    def test_a_stale_live_head_is_not_healthy_however_small_its_lag(self):
        clock = iter(range(0, 10000, 30))
        behind = {**observation(private=1300, live=1400, gauges={name: None for name in tool.METRIC_NAMES}), 'round': 'rollback', 'live': idle_at(1400)}
        with mock.patch.object(tool, 'observe', return_value=behind), \
                mock.patch.object(tool.time, 'monotonic', side_effect=lambda: next(clock)), mock.patch.object(tool, 'stop_for_live') as stop:
            stop.side_effect = ValueError('stopped')
            with self.assertRaisesRegex(ValueError, 'stopped'):
                tool.status(wait_caught_up=3600, interval=0)
        self.assertTrue((tool.RECEIPTS / 'runs' / self.RUN / 'observations.jsonl').read_text().count('"liveStale": true') >= 3)

    def test_a_wait_during_an_interrupted_stop_is_refused(self):
        tool.write_journal({**tool.journal(), 'phase': 'rollback-stopping', 'stopped': {'round': 'rollback'}})
        with self.assertRaisesRegex(ValueError, 'nothing can be awaited'):
            tool.status(wait_caught_up=60)

    def test_failure_lines_of_the_rolled_back_writer_are_recorded_and_a_session_line_is_refused(self):
        self.fake.journal += '\n301.000000 host node[8]: Failed to index finalized block 1101 Error: RPC timed out'
        with mock.patch.object(tool, 'metrics', return_value={}):
            seen = tool.observe(tool.journal())
        # No thaw in the rollback round: every failure line counts as one.
        self.assertEqual((seen['failures'], seen['beforeSession']), (['Failed to index finalized block 1101 Error: RPC timed out'], []))
        with mock.patch.object(tool, 'observe', return_value=self.caught(sessions=[SESSION])), \
                self.assertRaisesRegex(ValueError, 'ran a backlog session'):
            tool.halt()
        self.assertFalse(self.fake.verbs('stop'))
        with mock.patch.object(tool, 'observe', return_value=self.caught(failures=seen['failures'])):
            result = tool.halt()
        self.assertEqual(result['halt']['failures'], seen['failures'])
        self.assertTrue(tool.clean_halt(result['halt']))

    def test_the_watchdog_journals_the_stop_first_and_stops_the_rolled_back_writer_only(self):
        lagging = {**self.caught(caughtUp=False), 'private': {'health': {'workerLag': 50}, 'capabilities': {'indexedBlock': 1300}},
                   'live': {'health': healthy(1400, 40), 'capabilities': {}}}
        phases = []
        real_run = self.fake.__call__

        def watch(*args, timeout=90):
            if args[:2] == ('systemctl', 'stop'):
                phases.append(tool.journal()['phase'])
            return real_run(*args, timeout=timeout)
        with mock.patch.object(tool, 'observe', side_effect=lambda entry: dict(lagging)), mock.patch.object(tool, 'run', side_effect=watch), \
                self.assertRaisesRegex(ValueError, 'the private writer was stopped'):
            tool.status(wait_caught_up=3600)
        self.assertEqual(self.fake.verbs('stop'), [('systemctl', 'stop', tool.ROLLBACK_UNIT)])
        self.assertEqual(phases, ['rollback-stopping'])
        journal = tool.journal()
        self.assertEqual((journal['phase'], journal['stopped']['round']), ('rollback-stopped', 'rollback'))

    def test_the_second_round_needs_a_new_height_and_compares_the_same_session(self):
        with mock.patch.object(tool, 'observe', return_value=self.caught()):
            result = tool.halt()
        self.assertEqual((result['reference']['round'], tool.journal()['phase']), ('rollback', 'rollback-halted'))
        self.assertEqual(tool.journal()['removedReferences'][0]['round'], 'session')
        entry = tool.journal()
        self.assertEqual(tool.catch_up_windows(entry, 'rollback'), [('startup', 901, 958), ('rollback', 1091, 1105)])
        tool.run_status.side_effect = lambda *args, timeout: self.passing(args)
        result = tool.offline_compare()
        self.assertTrue(result['passed'])
        argv = result['comparator']['command']
        self.assertEqual(argv[argv.index('--rollback-start'):argv.index('--rollback-start') + 4], ['--rollback-start', '1091', '--rollback-end', '1105'])
        self.assertEqual(result['session'], SESSION)
        self.assertEqual((tool.RECEIPTS / 'runs' / self.RUN / 'offline-compare-rollback.json').read_bytes(),
                         (tool.RECEIPTS / 'runs' / self.RUN / 'offline-compare-rollback-1.json').read_bytes())
        self.assertEqual(tool.journal()['offlinePassed']['rollback']['privateHeight'], 1400)

    def test_the_bridge_release_must_have_continued_past_the_compared_session_height(self):
        with mock.patch.object(tool, 'observe', return_value=self.caught()):
            tool.halt()
        tool.run_status.side_effect = lambda *args, timeout: self.passing(args, height=1090)  # the height the session round compared
        with self.assertRaisesRegex(ValueError, 'did not continue to a new height'):
            tool.offline_compare()

    def test_without_a_comparator_option_for_its_window_the_round_is_refused_before_comparing(self):
        with mock.patch.object(tool, 'observe', return_value=self.caught()):
            tool.halt()
        tool.WINDOW_OPTIONS.pop('rollback')
        try:
            with self.assertRaisesRegex(ValueError, 'takes no option for the catch-up windows'):
                tool.offline_compare()
        finally:
            tool.WINDOW_OPTIONS.update(ROLLBACK_OPTIONS)
        self.assertEqual(tool.journal()['offline']['round'], 'session')  # no attempt was started

    def test_cleanup_proves_the_rollback_unit_before_stopping_anything(self):
        drops = tool.unit_files(tool.ROLLBACK_UNIT)[1]
        (drops / 'zz-999-operator.conf').write_text('[Service]\n')
        with self.assertRaisesRegex(ValueError, 'unknown or changed rehearsal unit file'):
            tool.cleanup()
        (drops / 'zz-999-operator.conf').unlink()
        self.fake.props[(tool.ROLLBACK_UNIT, 'InvocationID')] = 'beef'
        with self.assertRaisesRegex(ValueError, 'runs another invocation'):
            tool.cleanup()
        self.fake.props[(tool.ROLLBACK_UNIT, 'InvocationID')] = 'cafe'
        (tool.ROLLBACK_VIEW / 'zz-117-extra.conf').write_text('')
        with self.assertRaisesRegex(ValueError, 'holds other files'):
            tool.cleanup()
        (tool.ROLLBACK_VIEW / 'zz-117-extra.conf').unlink()
        (tool.tools_dir(self.RUN) / 'stray.mjs').write_text('')
        with self.assertRaisesRegex(ValueError, 'holds other files'):
            tool.cleanup()
        (tool.tools_dir(self.RUN) / 'stray.mjs').unlink()
        # Before cleanup has begun, a completed view must be complete, and a temporary without this run's name is foreign.
        first = sorted(tool.ROLLBACK_VIEW.iterdir())[0]
        kept = first.read_bytes()
        first.unlink()
        with self.assertRaisesRegex(ValueError, 'holds other files'):
            tool.cleanup()
        first.write_bytes(kept)
        (drops / '.rehearsal-abcd1234').write_text('partial')
        with self.assertRaisesRegex(ValueError, 'unknown or changed rehearsal unit file'):
            tool.cleanup()
        (drops / '.rehearsal-abcd1234').unlink()
        self.assertFalse(self.fake.verbs('stop', 'thaw'))
        self.assertNotIn('cleaning', tool.journal())
        # An interrupted cleanup may leave subsets and this run's own temporaries: both are still ours.
        real = tool.remove_flat

        def interrupted(directory, allowed=None, recorded=None):
            if directory == tool.ROLLBACK_VIEW:
                raise KeyboardInterrupt
            return real(directory, allowed, recorded)
        with mock.patch.object(tool, 'remove_flat', side_effect=interrupted), self.assertRaises(KeyboardInterrupt):
            tool.cleanup()
        self.assertIn('cleaning', tool.journal())
        first.unlink()
        (tool.ROLLBACK_VIEW / tool.temporary(first.name, self.RUN)).write_text('partial')
        (tool.UNIT_DIR / tool.temporary(tool.ROLLBACK_UNIT, self.RUN)).write_text('partial')
        result = tool.cleanup()
        self.assertIn(('systemctl', 'stop', tool.ROLLBACK_UNIT), self.fake.verbs('stop'))
        self.assertTrue(result['removedRollbackView'] and result['removedClone'] and result['removedReference'])
        self.assertFalse(tool.unit_files(tool.ROLLBACK_UNIT)[0].exists() or drops.exists() or tool.ROLLBACK_VIEW.exists())
        self.assertFalse((tool.UNIT_DIR / tool.temporary(tool.ROLLBACK_UNIT, self.RUN)).exists())

    def test_cleanup_without_a_journal_refuses_while_rollback_files_exist(self):
        (tool.RECEIPTS / 'active.json').unlink()
        with self.assertRaisesRegex(ValueError, 'unknown or changed rehearsal unit file'):
            tool.cleanup()
        self.assertFalse(self.fake.verbs('stop', 'daemon-reload'))


class CleanupOwnershipTests(OfflineRig):
    def test_missing_recorded_copy_never_becomes_a_cleanup_removal(self):
        entry = self.halted()
        ref = Path(entry['reference']['path'])
        entry['cleaning'] = {'startedAt': time.time()}  # a previous attempt stopped before deleting any copy
        tool.write_journal(entry)
        for path in (ref, ref.parent, self.clone, self.clone.parent):
            saved = self.root / 'copy-moved-aside'
            path.rename(saved)
            with self.assertRaisesRegex(ValueError, 'recorded but disappeared', msg=str(path)):
                tool.cleanup()
            self.assertTrue((tool.RECEIPTS / 'active.json').exists())
            self.assertTrue(saved.is_dir())
            saved.rename(path)
        with mock.patch.object(tool, 'remove_helpers', side_effect=OSError('interrupted after reference removal')):
            with self.assertRaisesRegex(OSError, 'interrupted'):
                tool.cleanup()
        removed = tool.journal()['cleaning']['removedDatabases']
        self.assertEqual(removed, {'reference': {key: entry['reference'][key] for key in ('live', 'scratch')}})
        self.assertTrue(self.clone.exists())
        self.assertFalse(ref.parent.exists())
        self.assertEqual(tool.cleanup()['absent'], tool.ABSENT)

    def test_a_run_without_a_rollback_never_removes_a_rollback_drop_in_directory(self):
        drops = tool.unit_files(tool.ROLLBACK_UNIT)[1]
        drops.mkdir(parents=True)
        self.fake.states[tool.UNIT].update(ActiveState='inactive')
        with self.assertRaisesRegex(ValueError, 'did not record'):
            tool.cleanup()
        self.assertTrue(drops.exists())

    def test_a_drop_in_directory_this_run_did_not_create_is_left(self):
        drops = tool.unit_files(tool.UNIT)[1]
        drops.mkdir(parents=True)  # an empty one someone else made: this run never began installing its unit
        self.fake.states[tool.UNIT].update(ActiveState='inactive', LoadState='not-found')
        tool.write_journal({**self.entry, 'phase': 'failed', 'error': 'x'})
        result = tool.cleanup()
        self.assertTrue(drops.exists())
        self.assertTrue(result['unexplained'])
        self.assertTrue((tool.RECEIPTS / 'active.json').exists())
        tool.write_journal({**tool.journal(), 'dropsIdentity': [1, 2]})
        with self.assertRaisesRegex(ValueError, 'not the drop-in directory this run created'):
            tool.cleanup()
        with mock.patch.object(tool, 'mounts_at_or_below', side_effect=lambda path: [str(path)] if path == drops else []), \
                self.assertRaisesRegex(ValueError, 'not a directory this tool created'):
            tool.cleanup()

    def test_receipt_folders_are_restored_from_every_state_this_tool_sets_and_only_those(self):
        self.halted()
        entry = tool.journal()
        root, group, before = os.getuid(), 988, [os.getuid(), 0, 0o750]
        with mock.patch.object(tool, 'service_ids', return_value=(SERVICE_UID, group)):
            for label, now, action in (('opened', (root, group, 0o710), 'restore'), ('interrupted while opening', (root, group, 0o750), 'restore'),
                                       ('interrupted while restoring', (root, 0, 0o710), 'restore'), ('restored', (root, 0, 0o750), 'restored'),
                                       ('changed by someone else', (root, group, 0o700), 'foreign'), ('another owner', (root + 1, group, 0o710), 'foreign')):
                with self.subTest(label):
                    self.assertEqual(tool.restore_action(now, before), action)
        run_dir = tool.RECEIPTS / 'runs' / self.RUN
        os.chmod(run_dir, 0o700)  # changed by someone else since
        self.assertEqual(tool.close_receipts(entry), [str(run_dir)])
        self.assertEqual(stat.S_IMODE(run_dir.stat().st_mode), 0o700)
        bad = json.loads(json.dumps(entry))
        bad['receiptsOpen']['folders'][0]['before'] = [0, 0, 0o4777]  # never a mode capture could have recorded
        tool.write_journal(bad)
        with self.assertRaisesRegex(ValueError, 'unrecognised rehearsal journal'):
            tool.journal()

    def test_the_journal_stays_while_a_receipt_folder_could_not_be_restored(self):
        self.halted()
        self.fake.states[tool.UNIT].update(ActiveState='inactive')
        with mock.patch.object(tool, 'close_receipts', return_value=[str(tool.RECEIPTS)]):
            result = tool.cleanup()
        self.assertEqual(result['receiptFoldersLeft'], [str(tool.RECEIPTS)])
        self.assertTrue((tool.RECEIPTS / 'active.json').exists())


class OfflineJournalTests(OfflineRig):
    def test_every_new_record_is_validated_before_root_acts_on_it(self):
        entry = self.halted()
        base = json.loads(json.dumps(entry))
        windows = tool.expected_windows(entry, 'session')
        good = {'round': 'session', 'attempt': 1, 'unit': tool.compare_unit(self.RUN, 'session', 1), 'state': 'running',
                'out': str(tool.out_dir(self.RUN, 'session', 1)), 'windows': windows,
                'command': ' '.join(tool.comparator_argv(entry, 'session', 1, windows))}
        cases = {
            'phase': lambda e: e.update(phase='frobnicating'),
            'reference path': lambda e: e['reference'].update(path='/srv'),
            'reference copier': lambda e: e['reference'].update(copier='nginx.service'),
            'reference command': lambda e: e['reference'].update(command='/bin/rm -rf /'),
            'reference identity': lambda e: e['reference'].update(scratch=['x', 1]),
            'copied without its digest': lambda e: e['reference'].pop('digest'),
            'initial copier command': lambda e: e.update(copierCommand='/bin/rm -rf /'),
            'helper path': lambda e: e['tools'].update(path='/etc'),
            'helper name': lambda e: e['tools'].update(files={'../x': 'a' * 64}),
            'node': lambda e: e.update(node='/bin/sh'),
            'session': lambda e: e.update(session={'first': '1', 'last': 2}),
            'halts': lambda e: e['halts'].update(other={'privateIndexed': 1}),
            'a halt without its receipt digest': lambda e: e['halts']['session'].pop('receiptSha256'),
            'startup bound': lambda e: e['startupBound'].update(readyIndexed='9'),
            'a started writer without its invocation': lambda e: e.pop('invocation'),
            'rollback unit': lambda e: e.update(rollback={'unit': 'nginx.service', 'view': str(tool.ROLLBACK_VIEW), 'files': {}, 'startedAt': 1.0}),
            'rollback files': lambda e: e.update(rollback={'unit': tool.ROLLBACK_UNIT, 'view': str(tool.ROLLBACK_VIEW), 'files': {'/etc/passwd': 'a' * 64},
                                                           'startedAt': 1.0}),
            'a running rollback without its invocation': lambda e: e.update(phase='rollback-running', rollback={
                'unit': tool.ROLLBACK_UNIT, 'view': str(tool.ROLLBACK_VIEW), 'files': {}, 'startedAt': 1.0}),
            'a rollback phase without a rollback': lambda e: e.update(phase='rollback-halted'),
            'comparator unit': lambda e: e.update(offline={**good, 'unit': 'x.service'}),
            'comparator command': lambda e: e.update(offline={**good, 'command': good['command'] + ' --startup-start 1'}),
            'comparator windows the record chose': lambda e: e.update(offline={**good, 'windows': [['startup', 1, 2, '--startup-start', '--startup-end']],
                                                                               'command': ' '.join(tool.comparator_argv(e, 'session', 1, [['startup', 1, 2, '--startup-start', '--startup-end']]))}),
            'comparator without windows': lambda e: e.update(offline={**good, 'windows': [], 'command': ' '.join(tool.comparator_argv(e, 'session', 1, []))}),
            'a pass without its summary digest': lambda e: e.update(offlinePassed={'session': {'attempt': 1, 'privateHeight': 1090, 'receiptSha256': 'a' * 64}}),
            'a recopy for another code': lambda e: e.update(offline={**good, 'state': 'failed', 'recopy': {'code': 'reference-not-covering', 'digest': 'a' * 64,
                                                                                                          'identity': [1, 2]}}),
            'receipt folders': lambda e: e['receiptsOpen']['folders'][0].update(path='/etc'),
            'receipt folder metadata root could not have captured': lambda e: e['receiptsOpen']['folders'][0].update(before=[1000, 0, 0o777]),
            'a probe of another command': lambda e: e.update(probes={'copier': {'unit': tool.probe_unit(self.RUN, 'copier'), 'command': '/bin/sh'}}),
            # A phase after installation needs its evidence, or cleanup could waive completeness.
            'a halted run without installation evidence': lambda e: e.pop('unitInstalled'),
            'a running rollback without installation evidence': lambda e: e.update(phase='rollback-running', rollback={
                'unit': tool.ROLLBACK_UNIT, 'view': str(tool.ROLLBACK_VIEW), 'files': {}, 'startedAt': 1.0, 'boot': BOOT, 'invocation': 'cafe'}),
            'a rollback without its boot': lambda e: e.update(phase='rollback-unit', rollback={
                'unit': tool.ROLLBACK_UNIT, 'view': str(tool.ROLLBACK_VIEW), 'files': {}, 'startedAt': 1.0}),
            'a halt with an unknown evidence entry': lambda e: e['halts']['session'].update(liveEvidenceEnv={'LD_PRELOAD': '/x'}),
            'a halt with a malformed comparator uid': lambda e: e['halts']['session'].update(comparatorUid='64451'),
            'a failed start without installation evidence': lambda e: e.update(phase='failed', startJob=81, startCursor='s=x',
                                                                               unitInstalled=None),
            'a keeper for another unit': lambda e: e.update(keeper={'unit': tool.keeper_unit(self.RUN, 'session'), 'command': tool.KEEPER_COMMAND,
                                                                    'after': 'nginx.service'}),
        }
        for label, change in cases.items():
            with self.subTest(label):
                broken = json.loads(json.dumps(base))
                change(broken)
                tool.write_journal(broken)
                with self.assertRaisesRegex(ValueError, 'unrecognised rehearsal journal'):
                    tool.cleanup()
        tool.write_journal({**base, 'offline': good})
        self.assertEqual(tool.journal()['offline'], good)
        # A run recorded without its boot (before ea1c161, VM only) is named, never cleaned up by guesswork.
        tool.write_journal({k: v for k, v in base.items() if k != 'boot'})
        with self.assertRaisesRegex(ValueError, 'recorded without its boot'):
            tool.cleanup()
        # A halt an earlier revision recorded (no evidence entries, no comparator uid) stays readable for cleanup, and
        # offline-compare and reference refuse it.
        earlier = json.loads(json.dumps(base))
        for key in ('liveEvidenceEnv', 'comparatorUid'):
            earlier['halts']['session'].pop(key)
        tool.write_journal(earlier)
        with self.assertRaisesRegex(ValueError, 'recorded by an earlier revision'):
            tool.offline_compare()
        with self.assertRaisesRegex(ValueError, 'recorded by an earlier revision'):
            tool.reference()
        # A keeper ea1c161 recorded (Wants= on the writer) stays readable, so its run can still be cleaned up.
        earlier = {'unit': tool.keeper_unit(self.RUN, 'session'), 'command': tool.KEEPER_COMMAND, 'wants': tool.UNIT}
        tool.write_journal({**base, 'keeper': earlier})
        self.assertEqual(tool.journal()['keeper'], earlier)

    def test_an_oversized_journal_is_never_written(self):
        entry = self.halted()
        before = (tool.RECEIPTS / 'active.json').read_bytes()
        with self.assertRaisesRegex(ValueError, 'would exceed'):
            tool.write_journal({**entry, 'error': 'x' * tool.JOURNAL_LIMIT})
        self.assertEqual((tool.RECEIPTS / 'active.json').read_bytes(), before)
        self.assertLessEqual(tool.JOURNAL_LIMIT, 1 << 20)  # what journal() reads

    def test_temporaries_are_run_specific_and_removed_only_by_their_run(self):
        target = tool.run_dir(self.entry) / 'x.json'
        stray = target.parent / tool.temporary('x.json', self.RUN)
        stray.write_text('interrupted')
        tool.atomic(target, b'{}')
        self.assertFalse(stray.exists())
        self.assertEqual(target.read_bytes(), b'{}')
        with self.assertRaises(FileExistsError):
            tool.atomic(target, b'{}', exclusive=True)
        self.assertEqual(tool.temporary('a.conf', self.RUN, 42), f'.rehearsal-{self.RUN}-42-a.conf')
        self.assertEqual(tool.temporary_of(f'.rehearsal-{self.RUN}-7-a.conf', {'a.conf'}, self.RUN), 'a.conf')
        self.assertIsNone(tool.temporary_of('.rehearsal-abcd1234', {'a.conf'}, self.RUN))  # no run, no name: not ours
        self.assertIsNone(tool.temporary_of(f'.rehearsal-20261127T000001Z-7-a.conf', {'a.conf'}, self.RUN))  # another run's


class InspectionViewTests(Rig):
    def test_an_inspection_view_left_behind_is_never_reclaimed(self):
        self.view_files()
        self.assertFalse(tool.INSPECT_VIEW.exists())  # a check removes its own view, proven by its inode
        tool.INSPECT_VIEW.mkdir(parents=True)
        (tool.INSPECT_VIEW / 'zz-115-bridge-history.conf').write_text('[Service]\n')
        with self.assertRaisesRegex(ValueError, 'left by an interrupted check'):
            self.view_files()
        self.assertTrue((tool.INSPECT_VIEW / 'zz-115-bridge-history.conf').exists())
        with self.assertRaisesRegex(ValueError, 'left by an interrupted check'):
            tool.cleanup()  # nor by a cleanup without a run

    def test_a_check_removes_only_the_files_it_planned_with_their_digests_and_never_below_a_mount(self):
        self.byte_checks()
        changes = {'an unplanned file': lambda view: (view / 'zz-999-other.conf').write_text('[Service]\n'),
                   'a planned file with other bytes': lambda view: (view / 'zz-115-bridge-history.conf').write_text('[Service]\n'),
                   'a mount below the view': lambda view: None}
        for label, change in changes.items():
            with self.subTest(label):
                mounts = (lambda path: [str(path / 'mnt')]) if label == 'a mount below the view' else (lambda path: [])
                with mock.patch.object(tool, 'mounts_at_or_below', side_effect=mounts), \
                        self.assertRaisesRegex(ValueError, 'unexpected entry|a mount exists'):
                    with tool.as_installed() as view:
                        change(view)
                self.assertTrue((tool.INSPECT_VIEW / 'zz-115-bridge-history.conf').exists())  # nothing was removed
                for path in tool.INSPECT_VIEW.iterdir():
                    path.unlink()
                tool.INSPECT_VIEW.rmdir()
        with self.assertRaisesRegex(ValueError, 'unexpected entry'):
            with tool.as_installed() as view:
                (view / tool.temporary('zz-115-bridge-history.conf', pid=os.getpid() + 1)).write_text('[Service]\n')
        for path in tool.INSPECT_VIEW.iterdir():
            path.unlink()
        tool.INSPECT_VIEW.rmdir()
        with tool.as_installed() as view:
            self.assertIn('zz-116-stats-backlog.conf', os.listdir(view))
            (view / tool.temporary('zz-115-bridge-history.conf')).write_text('interrupted write')  # this process's own
        self.assertFalse(tool.INSPECT_VIEW.exists())


class WitnessTests(Rig):
    """A start interrupted between `systemctl start` and the journaled invocation."""

    def setUp(self):
        super().setUp()
        base, drops = tool.unit_files()
        self.fake.states[tool.UNIT].update(LoadState='loaded', ActiveState='active')
        self.fake.props.update({(tool.UNIT, 'FragmentPath'): str(base), (tool.UNIT, 'DropInPaths'): '', (tool.UNIT, 'InvocationID'): 'f00d'})

    def test_only_the_single_invocation_systemd_recorded_for_the_submitted_job_in_this_boot_is_taken_as_ours(self):
        since = ('s=cursor', BOOT, 77)  # the cursor before the request, the boot, and the job systemctl reported
        started = {'_PID': '1', 'UNIT': tool.UNIT, 'INVOCATION_ID': 'f00d', 'MESSAGE_ID': tool.UNIT_STARTED, 'JOB_ID': '77'}
        with self.assertRaisesRegex(ValueError, 'without an invocation this run recorded or witnessed'):
            tool.owned(tool.UNIT, {}, None, True, None)
        with self.assertRaisesRegex(ValueError, 'without an invocation this run recorded or witnessed'):
            tool.owned(tool.UNIT, {}, None, True, since)  # systemd recorded none
        self.fake.pid1.append(started)
        self.assertEqual(tool.owned(tool.UNIT, {}, None, True, since)['InvocationID'], 'f00d')
        for message in (tool.UNIT_STARTING, tool.UNIT_STARTED):  # systemd's starting and started messages for that job only
            self.assertIn(('journalctl', '-o', 'json', '--no-pager', '--after-cursor=s=cursor', '_PID=1', f'UNIT={tool.UNIT}',
                           f'_BOOT_ID={BOOT.replace("-", "")}', 'JOB_ID=77', f'MESSAGE_ID={message}'), self.fake.calls)
        self.fake.pid1.append({**started, 'INVOCATION_ID': 'beef', 'MESSAGE_ID': tool.UNIT_STARTING})
        with self.assertRaisesRegex(ValueError, 'without an invocation this run recorded or witnessed'):
            tool.owned(tool.UNIT, {}, None, True, since)  # two invocations for one job: not provably ours
        self.fake.pid1[-1] = {**started, 'JOB_ID': '78'}  # another start job (someone else's) is not looked at
        self.assertEqual(tool.owned(tool.UNIT, {}, None, True, since)['InvocationID'], 'f00d')
        self.fake.pid1[:] = [{**started, 'JOB_ID': '78'}]  # the active invocation came from a job this run did not submit
        with self.assertRaisesRegex(ValueError, 'without an invocation this run recorded or witnessed'):
            tool.owned(tool.UNIT, {}, None, True, since)
        self.fake.pid1[:] = [{**started, '_BOOT_ID': 'another'}]
        with self.assertRaisesRegex(ValueError, 'without an invocation this run recorded or witnessed'):
            tool.owned(tool.UNIT, {}, None, True, since)  # a start of another boot is not this run's
        record = {'startRequestedAt': 100.0, 'startCursor': 's=cursor', 'startJob': 77, 'boot': tool.boot_id()}
        self.assertEqual(tool.witness_since(record), ('s=cursor', BOOT, 77))
        self.assertIsNone(tool.witness_since({'startRequestedAt': 100.0, 'boot': BOOT}))  # never before the start was requested
        self.assertIsNone(tool.witness_since({k: v for k, v in record.items() if k != 'startJob'}))  # nor before systemd answered
        self.assertIsNone(tool.witness_since({**record, 'startJob': '77'}))
        self.assertIsNone(tool.witness_since({**record, 'boot': 'another-boot'}))

    def test_readiness_is_accepted_only_on_a_healthy_live_sample(self):
        samples = iter([False, False, False, True])  # unhealthy, but short of the guard's abort threshold, then healthy
        seen = []

        def guard():
            seen.append('live')
            return next(samples)
        ready = {'health': {'workerReady': True, 'workerLatestIndexedBlock': 1003}}
        with mock.patch.object(tool, 'health', return_value=ready), mock.patch.object(tool.time, 'sleep'), \
                mock.patch.object(tool, 'backfill_evidence', return_value={'journalStart': True, 'targets': [], 'batch': 25}):
            bound = tool.startup_evidence(tool.UNIT, 'f00d', 777, guard=guard)
        self.assertEqual((len(seen), bound['readyIndexed']), (4, 1003))

    def test_a_queued_start_job_is_cancelled_by_its_id_only_when_it_is_the_one_this_run_submitted(self):
        since = ('s=cursor', BOOT, 81)
        prove = lambda: tool.owned(tool.UNIT, {}, None, True, since)
        self.fake.states[tool.UNIT].update(ActiveState='inactive', Job='81')
        tool.stop_proven([(tool.UNIT, prove)])
        self.assertEqual(self.fake.verbs('cancel'), [('systemctl', 'cancel', '81')])  # by its ID, not by the unit's name
        self.assertEqual(self.fake.verbs('stop'), [])  # nothing ran: nothing to stop
        self.fake.states[tool.UNIT]['Job'] = '82'  # a start job someone else queued: refused, never cancelled or stopped
        with self.assertRaisesRegex(ValueError, 'start job 82 this run did not submit'):
            tool.stop_proven([(tool.UNIT, prove)])
        with self.assertRaisesRegex(ValueError, 'start job 82 this run did not submit'):
            tool.owned(tool.UNIT, {}, None, True, None)
        self.assertEqual(len(self.fake.verbs('cancel')), 1)
        self.fake.states[tool.UNIT].update(Job='83', JobType='stop')  # a stop in progress only stops what is proven
        info = tool.owned(tool.UNIT, {}, None, True, None)
        self.assertEqual(info['pendingJob'], (83, 'stop'))
        with self.assertRaisesRegex(ValueError, 'did not stop'):  # a job that survives the stop is refused
            tool.stop_proven([(tool.UNIT, lambda: tool.owned(tool.UNIT, {}, None, True, None))])
        # A job that appears after the proof is never acted on: the stop is decided on the proof, and the end check refuses it.
        self.fake.states[tool.UNIT].update(Job='', JobType='start')
        late = {'n': 0}
        real_run = self.fake.__call__

        def arrives(*args, timeout=90):
            out = real_run(*args, timeout=timeout)
            if args[:2] == ('systemctl', 'list-jobs'):
                late['n'] += 1
                if late['n'] == 1:
                    self.fake.states[tool.UNIT]['Job'] = '84'  # queued just after the proof read the list
            return out
        with mock.patch.object(tool, 'run', side_effect=arrives), self.assertRaisesRegex(ValueError, 'did not stop|this run did not submit'):
            tool.stop_proven([(tool.UNIT, prove)])
        self.assertEqual(len(self.fake.verbs('stop')), 1)  # only the earlier, proven stop job's
        self.fake.states[tool.UNIT].update(Job='', JobType='start')
        for listing in ('81 other.service start waiting', '81 pi-stats-backlog-rehearsal.service', 'garbled',
                        '0 pi-stats-backlog-rehearsal.service start waiting', '81 pi-stats-backlog-rehearsal.service start pondering',
                        '81 pi-stats-backlog-rehearsal.service frobnicate waiting',
                        'No jobs running.\n81 pi-stats-backlog-rehearsal.service start waiting'):
            with self.subTest(listing), mock.patch.object(self.fake, 'states', self.fake.states), \
                    mock.patch.object(tool, 'run', side_effect=lambda *args, timeout=90: listing if args[1] == 'list-jobs' else self.fake(*args, timeout=timeout)), \
                    self.assertRaisesRegex(ValueError, 'unexpected job list'):
                tool.pending_job(tool.UNIT)  # anything but an empty list or one row for this unit is refused, never read as no job

    def test_an_invocation_an_earlier_revision_recorded_is_witnessed_again_before_it_is_stopped(self):
        since = ('s=cursor', BOOT, 77)
        with self.assertRaisesRegex(ValueError, 'no start job of this run is known to have created'):
            tool.owned(tool.UNIT, {}, 'f00d', True, since)  # recorded, but not witnessed, and systemd shows no message
        self.fake.pid1.append({'_PID': '1', 'UNIT': tool.UNIT, 'INVOCATION_ID': 'f00d', 'MESSAGE_ID': tool.UNIT_STARTED, 'JOB_ID': '77'})
        self.assertEqual(tool.owned(tool.UNIT, {}, 'f00d', True, since)['InvocationID'], 'f00d')
        self.assertEqual(tool.owned(tool.UNIT, {}, 'f00d', True, None, True)['InvocationID'], 'f00d')  # witnessed when recorded
        with self.assertRaisesRegex(ValueError, 'no start job of this run'):
            tool.owned(tool.UNIT, {}, 'f00d', True, None)


class RecordedUnitTests(unittest.TestCase):
    def test_every_unit_name_a_run_recorded_is_listed_even_before_its_command(self):
        entry = {'copier': 'c.service', 'reference': {'copier': 'r.service'}, 'probes': {'copier': {'unit': 'p.service'}},
                 'offline': {'unit': 'o.service'}, 'keeper': {'unit': 'k.service'}, 'rollback': {}}
        self.assertEqual(tool.recorded_units(entry), [tool.UNIT, 'c.service', tool.ROLLBACK_UNIT, 'r.service', 'p.service', 'o.service', 'k.service'])
        self.assertEqual(tool.recorded_units({'copier': 'c.service'}), [tool.UNIT, 'c.service'])


class RunTests(unittest.TestCase):
    REAL = staticmethod(tool.run)

    def test_the_start_submission_reads_the_job_systemctl_logs_on_standard_error(self):
        with mock.patch.object(tool.subprocess, 'check_output', return_value='Enqueued anchor job 81 x.service/start.\n') as call, \
                mock.patch.dict(tool.os.environ, {'SYSTEMD_LOG_LEVEL': 'warning', 'SYSTEMD_LOG_TARGET': 'journal'}):
            self.assertEqual(self.REAL('systemctl', '--show-transaction', '--no-block', 'start', 'x.service'),
                             'Enqueued anchor job 81 x.service/start.')
            kwargs = call.call_args.kwargs
            self.assertEqual((kwargs['stderr'], kwargs['env']['SYSTEMD_LOG_LEVEL'], kwargs['env']['SYSTEMD_LOG_TARGET']),
                             (subprocess.STDOUT, 'info', 'console'))
            self.REAL('systemctl', 'stop', 'x.service')
            self.assertEqual(call.call_args.kwargs, {'text': True, 'timeout': 90})  # every other command: standard output only


class PreviousToolTests(OfflineRig):
    def test_a_run_the_previous_tool_recorded_is_refused_as_a_whole(self):
        """db0958ae's journal (schema v3) is neither continued nor removed by this tool: that tool's cleanup removes it."""
        legacy = {k: v for k, v in self.entry.items() if k in ('run', 'copier', 'phase', 'unit', 'pin', 'clone', 'view', 'invocation', 'files',
                                                              'scratch', 'live', 'startedAt')}
        tool.write_journal({**legacy, 'schema': 'pi-stats-backlog-private-rehearsal-v3'})
        for command in (tool.cleanup, tool.halt, tool.compare, lambda: tool.status(), tool.offline_compare, tool.reference):
            with self.subTest(getattr(command, '__name__', 'status')), self.assertRaisesRegex(ValueError, 'previous tool .db0958ae. recorded this run'):
                command()
        self.assertFalse(self.fake.verbs('stop', 'thaw', 'daemon-reload'))
        self.assertTrue(self.clone.exists())


class LegacyRunTests(Rig):
    """The one retained run of the earlier tool (db0958ae) on Pi: exactly the fields its cleanup wrote."""
    CLOSURE = {'time': 1, 'removedUnitFiles': ['x'], 'removedClone': True, 'removedView': True, 'unitLoadState': 'not-found', 'unexplained': [],
               'finalPhase': 'failed', 'error': 'ValueError: a production preflight remains in the private unit', 'stopped': None}

    def setUp(self):
        super().setUp()
        self.stack.enter_context(mock.patch.object(tool, 'service_ids', lambda: (SERVICE_UID, 987654)))
        self.stack.enter_context(mock.patch.dict(tool.OWNER))
        self.run = tool.RECEIPTS / 'runs' / tool.LEGACY_RUN
        self.run.mkdir(parents=True)
        for folder in (tool.RECEIPTS, tool.RECEIPTS / 'runs', self.run):
            folder.chmod(0o750)
        (self.run / 'check.json').write_text('{"a": 1}\n')
        (self.run / 'cleanup.json').write_text(json.dumps(self.CLOSURE) + '\n')

    def test_it_is_refused_until_its_complete_record_is_approved_and_then_never_holds_anything(self):
        unexplained, left = tool.receipt_inventory()
        self.assertEqual(left, [])
        digest = tool.legacy_digest(tool.legacy_record(self.run))
        self.assertEqual(len(unexplained), 1)
        self.assertIn(f'admit it with --legacy-run-sha256 {digest}', unexplained[0])
        self.assertEqual(tool.absence()['absent'], [])
        tool.OWNER['legacy'] = 'f' * 64
        self.assertIn('not the approved', tool.receipt_inventory()[0][0])
        tool.OWNER['legacy'] = digest
        self.assertEqual(tool.receipt_inventory(), ([], []))
        self.assertEqual(tool.absence()['absent'], tool.ABSENT)
        # Another run's closure is judged as before, next to it.
        other = tool.RECEIPTS / 'runs/20261129T000000Z'
        other.mkdir(mode=0o750)
        (other / 'cleanup.json').write_text(json.dumps(self.CLOSURE))
        self.assertIn('missing successful closure', str(tool.receipt_inventory()[0]))

    def test_any_change_of_its_content_or_directory_needs_another_approval(self):
        tool.OWNER['legacy'] = tool.legacy_digest(tool.legacy_record(self.run))
        for label, change, undo in (
                ('bytes', lambda: (self.run / 'check.json').write_text('{"a": 2}\n'), lambda: (self.run / 'check.json').write_text('{"a": 1}\n')),
                ('mode', lambda: self.run.chmod(0o700), lambda: self.run.chmod(0o750)),
                ('another receipt', lambda: (self.run / 'start.json').write_text('{}'), lambda: (self.run / 'start.json').unlink())):
            with self.subTest(label):
                self.assertEqual(tool.receipt_inventory(), ([], []))
                change()
                self.assertIn('not the approved', tool.receipt_inventory()[0][0])
                undo()
        saved = self.run.with_name('moved')
        self.run.rename(saved)
        shutil.copytree(saved, self.run)  # same bytes in another directory
        shutil.rmtree(saved)
        self.assertIn('not the approved', tool.receipt_inventory()[0][0])

    def test_a_run_that_left_anything_behind_cannot_be_admitted_by_any_digest(self):
        def refused():
            found = tool.legacy_admission(self.run)
            tool.OWNER['legacy'] = found['sha256']
            self.assertFalse(found['admissible'])
            return tool.receipt_inventory()[0][0]
        (self.run / 'cleanup.json').write_text(json.dumps({**self.CLOSURE, 'unexplained': ['/x']}))
        self.assertIn('records something unexplained', refused())
        (self.run / 'cleanup.json').write_text(json.dumps({**self.CLOSURE, 'owner': 'a' * 32}))
        self.assertIn('other fields than the earlier tool wrote', refused())
        (self.run / 'cleanup.json').unlink()
        self.assertIn('cannot be admitted by digest', refused())
        (self.run / 'cleanup.json').write_text(json.dumps(self.CLOSURE))
        (self.run / 'offline-session-1').mkdir()
        self.assertIn("holds more than receipts: ['offline-session-1']", refused())
        (self.run / 'offline-session-1').rmdir()
        self.run.chmod(tool.OPENED_MODE)
        self.assertIn('left open to the service group', refused())

    def test_precheck_reports_it_precisely_and_changes_nothing(self):
        (self.root / 'etc').mkdir(exist_ok=True)
        before = sorted((str(p), p.lstat().st_mtime_ns) for p in tool.RECEIPTS.rglob('*'))
        report = tool.precheck()
        self.assertFalse(report['ready'])
        row, = report['runs']
        self.assertEqual(row['files']['cleanup.json']['sha256'], sha((self.run / 'cleanup.json').read_bytes()))
        self.assertEqual(row['closureFields'], sorted(self.CLOSURE))
        self.assertTrue(row['legacy']['admissible'])
        self.assertEqual([r['name'] for r in row['legacy']['record']['entries']], ['check.json', 'cleanup.json'])
        self.assertEqual([p for p in report['problems'] if 'receipts' in p], ['receipts: ' + report['unexplained'][0]])
        tool.OWNER['legacy'] = row['legacy']['sha256']
        report = tool.precheck()
        self.assertEqual((report['problems'], report['ready']), ([], True))
        self.assertEqual(before, sorted((str(p), p.lstat().st_mtime_ns) for p in tool.RECEIPTS.rglob('*')))
        self.assertFalse(self.fake.verbs('start', 'stop', 'daemon-reload', '--show-transaction'))

    def test_the_command_line_passes_the_approved_digest_to_the_inventory_only_for_its_call(self):
        seen = []
        with mock.patch.object(tool.os, 'geteuid', return_value=0), mock.patch('builtins.print'), \
                mock.patch.object(tool, 'precheck', side_effect=lambda: seen.append(tool.OWNER['legacy']) or {'ready': True}):
            tool.main(['--legacy-run-sha256', 'd' * 64, 'precheck'])
            self.assertEqual((seen, tool.OWNER['legacy']), (['d' * 64], None))
            with self.assertRaisesRegex(ValueError, 'sha256 digest'):
                tool.main(['--legacy-run-sha256', 'short', 'precheck'])


class PrecheckTests(Rig):
    """What the tool would refuse only after admission was stopped is refused before, read only."""

    def setUp(self):
        super().setUp()
        self.stack.enter_context(mock.patch.object(tool, 'service_ids', lambda: (SERVICE_UID, 987654)))

    def test_a_clean_host_is_ready_and_every_refusal_is_listed_at_once(self):
        report = tool.precheck()
        self.assertEqual((report['problems'], report['ready']), ([], True))
        self.assertIn('PUBLIC_BURN_PREFIX_PATH', report['environment']['declared'])
        self.assertIn('pi-stats-canonical-gateway.service', report['livePrerequisites']['Requires'])
        base = self.root / 'etc' / h.LIVE
        base.write_bytes(BASE_UNIT.replace(b'[Service]\n', b'[Service]\nEnvironment=CHAIN_UNKNOWN_SETTING=1\n'))
        self.fake.states['pi-stats-canonical-gateway.service'].update(ActiveState='failed')
        self.fake.listening = 'LISTEN 0 128 127.0.0.1:4041'
        (self.root / 'meminfo').write_text('MemAvailable: 1024 kB\n')
        tool.ensure_receipts()
        (tool.RECEIPTS / 'runs/stray').mkdir()
        report = tool.precheck()
        self.assertFalse(report['ready'])
        for expected in ('unclassified service environment settings: CHAIN_UNKNOWN_SETTING', 'pi-stats-canonical-gateway.service is not already active',
                         'ports 4041/9471 are in use', 'insufficient memory', str(tool.RECEIPTS / 'runs/stray')):
            self.assertIn(expected, str(report['problems']))
        (tool.RECEIPTS / 'active.json').write_text('{}')
        self.assertIn('a rehearsal is recorded', str(tool.precheck()['problems']))
        self.assertFalse(self.fake.verbs('start', 'stop', 'daemon-reload', '--show-transaction'))


class BaseUnitDependencyTests(EffectiveRig):
    """The private units carry Pi's live base unit, so they have its own reviewed Requires= and Wants= and nothing else."""

    def test_the_fixture_is_the_base_unit_recorded_on_pi(self):
        self.assertEqual(sha(BASE_UNIT), h.BASE_UNIT_PIN)
        self.assertIn(b'Requires=pi-stats-canonical-gateway.service\n', BASE_UNIT)
        for setting in (b'SendSIGKILL=no', b'TimeoutStopSec=infinity', b'KillMode=control-group', b'PrivateTmp=yes'):
            self.assertIn(setting, BASE_UNIT)

    def test_systemctl_reads_a_unit_that_begins_with_a_dash_as_options_unless_it_follows_the_end_of_them(self):
        for args in (('systemctl', 'show', '-.mount', '-p', 'ActiveState'), ('systemctl', 'list-jobs', '--no-legend', '--no-pager', '-.mount')):
            with self.subTest(args=args), self.assertRaises(subprocess.CalledProcessError):
                self.fake(*args)
        self.assertEqual(tool.state('-.mount'), 'active')
        self.assertIsNone(tool.pending_job('-.mount'))

    def test_the_live_units_own_edges_are_the_only_addition(self):
        self.assertEqual(self.verify()['dependencies']['Requires'], BASE_EDGES['Requires'])
        with mock.patch.dict(self.fake.props, {(h.LIVE, 'Requires'): '-.mount system.slice sysinit.target'}), \
                self.assertRaisesRegex(ValueError, r'Requires=.*\(pi-stats-canonical-gateway.service\)'):
            self.verify()  # no longer the reviewed live unit's: refused
        for unit in ('other.service', tool.ADMISSION):
            with self.subTest(unit=unit), mock.patch.dict(self.fake.props, {(tool.UNIT, 'Requires'): BASE_EDGES['Requires'] + ' ' + unit}), \
                    self.assertRaisesRegex(ValueError, 'unreviewed effective dependency'):
                self.verify()

    def test_the_gateway_must_run_without_a_job_and_an_unused_tmp_mount_is_no_obstacle(self):
        gateway, tmp = (self.fake.states[name] for name in ('pi-stats-canonical-gateway.service', 'tmp.mount'))
        gateway['ActiveState'] = 'inactive'
        with self.assertRaisesRegex(ValueError, 'pi-stats-canonical-gateway.service is not already active with no job'):
            self.verify()
        gateway.update(ActiveState='active', Job='9')
        with self.assertRaisesRegex(ValueError, 'pi-stats-canonical-gateway.service is not already active'):
            self.verify()
        gateway.pop('Job')
        tmp['ActiveState'] = 'inactive'  # /tmp on the root file system: PrivateTmp= still wants the mount unit
        self.verify()
        tmp['ActiveState'] = 'failed'
        with self.assertRaisesRegex(ValueError, 'tmp.mount is not already active or inactive'):
            self.verify()
        tmp['ActiveState'] = 'active'
        with mock.patch.dict(self.fake.props, {(h.LIVE, 'Wants'): 'network-online.target'}):
            self.verify()  # systemd's own PrivateTmp= edge needs no live counterpart

    def test_a_private_writer_that_ignores_sigterm_is_killed_within_the_stop_limit(self):
        drop = self.files[tool.unit_files()[1] / tool.LAUNCH].decode().splitlines()
        self.assertIn('SendSIGKILL=yes', drop)
        limit = int(next(line for line in drop if line.startswith('TimeoutStopSec=')).split('=')[1])
        self.assertLess(limit, tool.STOP_TIMEOUT)
        minutes, seconds = re.fullmatch(r'(\d+)min (\d+)s', tool.STOPPING_SHOWN['TimeoutStopUSec']).groups()
        self.assertEqual(limit, int(minutes) * 60 + int(seconds))
        self.assertTrue(all((tool.unit_files()[1] / tool.LAUNCH).name > path.name for path in self.files if path.parent == tool.unit_files()[1]
                            and path.name != tool.LAUNCH))  # the last drop-in: it overrides the base unit's settings


class LauncherNodeTests(unittest.TestCase):
    def test_the_node_binary_is_read_from_the_staged_and_installed_launchers(self):
        for drop, release in ((STAGE / 'ops/zz-116-stats-backlog.conf', tool.BACKLOG_RELEASE),
                              (REPO_DROPS['zz-115-bridge-history.conf'], tool.BRIDGE_RELEASE)):
            command = tool.exec_lines(drop.read_bytes(), 'ExecStart')[1]
            self.assertEqual(tool.launcher_node(command, release), NODE)
        for command in ('/usr/bin/env --chdir=/r node /r/dist/src/combined.js',
                        '/usr/bin/env --chdir=/r A=/x/node /x/node --flag /r/dist/src/combined.js /x/node',
                        '/usr/bin/env --chdir=/r /bin/sh -c /r/dist/src/combined.js'):
            with self.subTest(command), self.assertRaises(ValueError):
                tool.launcher_node(command, Path('/r'))


class NewCommandLineTests(Rig):
    def test_every_mutating_command_takes_the_lock_first_and_only_check_start_and_rollback_load_the_controller(self):
        with tool.LOCK.open('a') as other:
            fcntl.flock(other.fileno(), fcntl.LOCK_EX)
            with mock.patch.object(tool.os, 'geteuid', return_value=0), mock.patch.object(tool, 'load_controller') as loaded, \
                    mock.patch.object(sys, 'flags', mock.Mock(no_site=True, isolated=True)):
                for command in ('rollback', 'offline-compare', 'halt', 'reference'):
                    with self.subTest(command), self.assertRaisesRegex(ValueError, 'controller lock is held'):
                        tool.main([command, *(['--startup-hooks-sha256', 'a' * 64] if command in ('start', 'rollback') else [])])
                loaded.assert_not_called()


if __name__ == '__main__':
    unittest.main()
