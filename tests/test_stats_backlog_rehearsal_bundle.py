"""The operator's bundle assembly for the private rehearsal: exact commits, the addon, every pin verified."""
import contextlib
import hashlib
import importlib.util
import io
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / 'ops/stats-backlog/assemble-rehearsal-bundle.py'
spec = importlib.util.spec_from_file_location('assemble_rehearsal_bundle', SCRIPT)
bundle = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bundle)
NAMES = ['compare.mjs', 'lib/allowlist.mjs', 'lib/engine.mjs']


def sha(data):
    return hashlib.sha256(data).hexdigest()


def elf(machine=62, kind=3, size=4096):
    header = b'\x7fELF' + bytes([2, 1, 1]) + b'\0' * 9 + kind.to_bytes(2, 'little') + machine.to_bytes(2, 'little')
    return header + b'\0' * (size - len(header))


SUITE = b"// the binding's Node suite\n"


def tool_source(pins, copier, inventory, size, suite=None):
    """A tool with the constants the assembly reads, as the real one declares them."""
    lines = ["COMPARATOR = 'compare.mjs'", "ADDON = 'kasumi-live-readonly.node'", 'OFFLINE_PINS = {']
    lines += [f'    {name!r}: {pin!r},' for name, pin in pins.items()]
    lines += ['}', "COMPARATOR_SOURCE = 'ops/stats-backlog/offline-compare'",
              f"ADDON_SOURCE = {{'commit': '163b75b2', 'target': 'linux-x64-gnu', 'file': 'kasumi_live_node.node', 'bytes': {size}, "
              f"'test': {{'path': 'crates/kasumi-live-node/tests/live.mjs', 'sha256': {suite or sha(SUITE)!r}}}}}",
              "ADDON_TEST = 'ops/stats-backlog/addon-test/live.mjs'",
              f'COPIER_PIN = {copier!r}', f'CONTROLLER_INVENTORY = {inventory!r}',
              # Never executed by the assembly: importing it would leave this marker.
              "open(__import__('os').environ.get('BUNDLE_MARKER', '/dev/null'), 'w').write('executed')"]
    return '\n'.join(lines) + '\n'


class BundleTests(unittest.TestCase):
    def setUp(self):
        self.temp = Path(tempfile.mkdtemp()).resolve()  # no link above the output (macOS: /var -> private/var)
        self.addCleanup(subprocess.run, ['rm', '-rf', str(self.temp)])
        self.repo = self.temp / 'repo'
        self.repo.mkdir()
        self.git('init', '-q', '-b', 'main')
        self.git('config', 'user.email', 'rehearsal@example.invalid')
        self.git('config', 'user.name', 'rehearsal')
        # The comparator commit.
        self.helpers = {name: f'// {name}\n'.encode() for name in NAMES}
        self.helpers['compare.mjs'] += ("export const TOOL_FILES = [" + ', '.join(repr(n) for n in NAMES) + "];\n").encode()
        for name, data in self.helpers.items():
            self.write(f'ops/stats-backlog/offline-compare/{name}', data)
        self.comparator = self.commit('comparator')
        self.git('rm', '-q', '-r', 'ops/stats-backlog/offline-compare')
        # The controller commit.
        self.addon = self.temp / 'kasumi_live_node.node'
        self.addon.write_bytes(elf())
        self.suite = self.temp / 'live.mjs'
        self.suite.write_bytes(SUITE)
        self.controller = self.controller_commit()

    def git(self, *args):
        return subprocess.run(['git', '-C', str(self.repo), *args], capture_output=True, check=True, text=True).stdout.strip()

    def write(self, rel, data):
        path = self.repo / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)

    def commit(self, message):
        self.git('add', '-A')
        self.git('commit', '-q', '-m', message)
        return self.git('rev-parse', 'HEAD')

    def controller_commit(self, **change):
        copier = b'# the database copier\n'
        campaign = {name: f'# {name}\n'.encode() for name in bundle.CONTROLLER_FILES}
        listing = ''.join(f'{sha(campaign[name])}  {name}\n' for name in bundle.CONTROLLER_FILES).encode()
        pins = {**{name: sha(data) for name, data in self.helpers.items()}, 'kasumi-live-readonly.node': sha(self.addon.read_bytes())}
        pins.update(change.get('pins', {}))
        self.write('ops/stats-backlog/database-copy.py', copier)
        for name, data in campaign.items():
            self.write(f'ops/campaign-prefix/{name}', data)
        source = tool_source(pins, change.get('copier', sha(copier)), change.get('inventory', sha(listing)), change.get('size', 4096),
                             change.get('suite')).encode()
        self.write('ops/stats-backlog/private-rehearsal.py', source)
        self.tool_digest = sha(source)
        for rel, data in change.get('extra', {}).items():
            self.write(rel, data)
        return self.commit('controller')

    def setUp_marker(self):
        marker = self.temp / 'executed'
        os.environ['BUNDLE_MARKER'] = str(marker)
        self.addCleanup(os.environ.pop, 'BUNDLE_MARKER', None)
        return marker

    def assemble(self, out=None, **override):
        args = {'--repo': str(self.repo), '--controller': self.controller, '--comparator': self.comparator, '--tool-sha256': self.tool_digest,
                '--addon': str(self.addon), '--addon-test': str(self.suite), '--out': str(out or self.temp / 'NEW'), **override}
        printed = io.StringIO()
        with contextlib.redirect_stdout(printed):
            result = bundle.main([item for pair in args.items() for item in pair])
        return result, printed.getvalue()

    def refused(self, pattern, **override):
        with self.assertRaisesRegex(SystemExit, pattern):
            self.assemble(**override)
        self.assertFalse((self.temp / 'NEW').exists())
        self.assertEqual([p.name for p in self.temp.iterdir() if p.name.startswith('.NEW')], [])  # the partial bundle is removed

    def test_a_bundle_is_the_controller_commit_plus_the_comparator_files_and_the_addon_with_every_pin_verified(self):
        marker = self.setUp_marker()
        result, printed = self.assemble()
        self.assertFalse(marker.exists())  # the tool was read as data, never executed
        out = self.temp / 'NEW'
        tool = out / 'ops/stats-backlog/private-rehearsal.py'
        self.assertEqual(printed.splitlines()[-1], f'{sha(tool.read_bytes())}  {tool}')
        self.assertEqual(result['tool'], sha(tool.read_bytes()))
        offline = out / 'ops/stats-backlog/offline-compare'
        self.assertEqual(sorted(str(p.relative_to(offline)) for p in offline.rglob('*') if p.is_file()), sorted([*NAMES, 'kasumi-live-readonly.node']))
        for name, data in self.helpers.items():
            self.assertEqual((offline / name).read_bytes(), data)
        self.assertEqual((offline / 'kasumi-live-readonly.node').read_bytes(), self.addon.read_bytes())
        self.assertEqual((result['controllerCommit'], result['comparatorCommit']), (self.controller, self.comparator))
        self.assertEqual(set(result['offlinePins']), {*NAMES, 'kasumi-live-readonly.node'})
        # Exactly the tracked files of the controller commit, plus the helpers.
        tracked = self.git('ls-tree', '-r', '--name-only', self.controller).splitlines()
        found = sorted(str(p.relative_to(out)) for p in out.rglob('*') if p.is_file() and offline not in p.parents)
        self.assertEqual(found, sorted([*tracked, 'ops/stats-backlog/addon-test/live.mjs']))
        self.assertEqual((out / 'ops/stats-backlog/addon-test/live.mjs').read_bytes(), SUITE)
        self.assertEqual(result['addonTest'], {'path': 'ops/stats-backlog/addon-test/live.mjs', 'sha256': sha(SUITE)})
        self.assertTrue(all(not p.stat().st_mode & 0o022 for p in [out, *out.rglob('*')]))

    def test_placeholders_refuse_the_bundle_and_name_the_digests_to_pin(self):
        self.controller = self.controller_commit(pins={'lib/engine.mjs': 'PLACEHOLDER: sha256 of lib/engine.mjs'})
        self.refused('placeholder pins remain in the tool for lib/engine.mjs; the comparator commit holds .*' + sha(self.helpers['lib/engine.mjs']))

    def test_every_pin_must_match(self):
        cases = {
            'a comparator file': ({'pins': {'lib/allowlist.mjs': 'a' * 64}}, 'lib/allowlist.mjs at the comparator commit'),
            'the addon': ({'pins': {'kasumi-live-readonly.node': 'b' * 64}}, 'the addon is'),
            'the copier': ({'copier': 'c' * 64}, 'database-copy.py is'),
            'the controller inventory': ({'inventory': 'd' * 64}, 'the bundle controller inventory'),
            'the addon size': ({'size': 4097}, 'has 4096 bytes, not the recorded 4097'),
            'another file set': ({'pins': {'lib/other.mjs': 'e' * 64}}, 'pins other files than the comparator declares'),
            "the binding's suite": ({'suite': 'f' * 64}, 'not the pinned f{64} .the binding suite'),
        }
        for label, (change, pattern) in cases.items():
            with self.subTest(label):
                self.controller = self.controller_commit(**change)
                self.refused(pattern)
                self.git('reset', '-q', '--hard', 'HEAD~1')

    def test_the_addon_must_be_the_x86_64_shared_object(self):
        for label, data in (('another machine', elf(machine=183)), ('an executable', elf(kind=2)), ('not ELF', b'\0' * 4096)):
            with self.subTest(label):
                self.addon.write_bytes(data)
                self.controller = self.controller_commit()
                self.refused('not an x86-64 ELF shared object')
        link = self.temp / 'link.node'
        link.symlink_to(self.addon)
        with self.assertRaises(OSError):
            self.assemble(**{'--addon': str(link)})  # never through a link

    def test_commits_must_be_exact_and_the_output_new(self):
        self.refused('full 40-hex commit id', **{'--controller': self.controller[:12]})
        self.refused('full 40-hex commit id', **{'--comparator': 'HEAD'})
        tree = self.git('rev-parse', 'HEAD^{tree}')
        self.refused('is not a commit', **{'--controller': tree})
        (self.temp / 'NEW').mkdir()
        with self.assertRaisesRegex(SystemExit, 'exists; give a new directory'):
            self.assemble()

    def test_helpers_come_from_the_comparator_commit_only(self):
        original = self.controller
        self.controller = self.controller_commit(extra={'ops/stats-backlog/offline-compare/compare.mjs': b'// stand-in\n'})
        self.refused('already holds ops/stats-backlog/offline-compare')
        self.git('reset', '-q', '--hard', 'HEAD~1')
        self.controller = original
        # A comparator commit whose TOOL_FILES lack a file the tool pins.
        self.git('checkout', '-q', self.comparator, '--', 'ops/stats-backlog/offline-compare')
        self.write('ops/stats-backlog/offline-compare/compare.mjs', b"export const TOOL_FILES = ['compare.mjs', 'lib/engine.mjs'];\n")
        self.comparator = self.commit('comparator without allowlist')
        self.refused('pins other files than the comparator declares: lib/allowlist.mjs')

    def test_the_tree_is_the_commits_blobs_whatever_the_repositorys_attributes(self):
        # Attributes in the repository (not in the commit) would make git archive substitute or drop files.
        (self.repo / '.git/info').mkdir(exist_ok=True)
        (self.repo / '.git/info/attributes').write_text('* export-subst\ndocs/* export-ignore\n')
        self.controller = self.controller_commit(extra={'docs/note.txt': b'$Format:%H$\n', 'ops/version.txt': b'$Format:%H$\n'})
        self.assemble()
        out = self.temp / 'NEW'
        self.assertEqual((out / 'docs/note.txt').read_bytes(), b'$Format:%H$\n')
        self.assertEqual((out / 'ops/version.txt').read_bytes(), b'$Format:%H$\n')
        tracked = self.git('ls-tree', '-r', '--name-only', self.controller).splitlines()
        self.assertIn('docs/note.txt', tracked)

    def test_a_link_or_submodule_in_the_controller_commit_is_refused(self):
        (self.repo / 'ops/link').symlink_to('campaign-prefix')
        self.controller = self.commit('a link')
        self.refused('holds ops/link as mode 120000; only regular files')

    def test_print_pins_writes_nothing_and_prints_one_line_per_file(self):
        printed = io.StringIO()
        with contextlib.redirect_stdout(printed):
            bundle.main(['--repo', str(self.repo), '--comparator', self.comparator, '--print-pins'])
        lines = printed.getvalue().splitlines()
        self.assertEqual(lines[0], f"    COMPARATOR: '{sha(self.helpers['compare.mjs'])}',")
        self.assertEqual(lines[1], f"    'lib/allowlist.mjs': '{sha(self.helpers['lib/allowlist.mjs'])}',")
        self.assertEqual(sorted(p.name for p in self.temp.iterdir()), ['kasumi_live_node.node', 'live.mjs', 'repo'])
        self.assertEqual(len(lines), len(NAMES))  # the comparator's lines only; the addon's pin is already reviewed

    def test_the_tool_must_be_the_reviewed_one_and_is_never_executed(self):
        marker = self.setUp_marker()
        self.refused('not the reviewed ' + 'a' * 64, **{'--tool-sha256': 'a' * 64})
        self.refused('--tool-sha256 must be', **{'--tool-sha256': 'abc'})
        self.assertFalse(marker.exists())
        # A tool whose pins are not literals is refused, never evaluated.
        self.write('ops/stats-backlog/private-rehearsal.py', (self.repo / 'ops/stats-backlog/private-rehearsal.py').read_bytes()
                   .replace(b"COPIER_PIN = '", b"COPIER_PIN = __import__('os').getcwd() or '"))
        self.tool_digest = sha((self.repo / 'ops/stats-backlog/private-rehearsal.py').read_bytes())
        self.controller = self.commit('a computed pin')
        self.refused('does not declare COPIER_PIN as a literal')

    def test_replacement_objects_in_the_repository_change_nothing(self):
        tool = 'ops/stats-backlog/private-rehearsal.py'
        original = (self.repo / tool).read_bytes()
        blob_id = self.git('rev-parse', f'{self.controller}:{tool}')
        other = subprocess.run(['git', '-C', str(self.repo), 'hash-object', '-w', '--stdin'], input=b'print("replaced")\n',
                               capture_output=True, check=True).stdout.decode().strip()
        self.git('replace', blob_id, other)
        self.assemble()
        self.assertEqual((self.temp / 'NEW' / tool).read_bytes(), original)

    def test_publication_never_replaces_what_appeared_meanwhile(self):
        out = self.temp / 'NEW'
        real_verify = bundle.verify

        def racing(*args):
            result = real_verify(*args)
            out.mkdir()  # another process creates the name between the check and the rename
            (out / 'theirs').write_text('kept')
            return result
        from unittest import mock
        with mock.patch.object(bundle, 'verify', side_effect=racing), self.assertRaisesRegex(SystemExit, 'appeared while the bundle was assembled'):
            self.assemble()
        self.assertEqual([p.name for p in out.iterdir()], ['theirs'])
        self.assertEqual([p.name for p in self.temp.iterdir() if p.name.startswith('.NEW')], [])

    def test_a_missing_local_object_is_never_fetched(self):
        self.controller = self.controller_commit(extra={'docs/large.txt': b'only here\n'})
        blob_id = self.git('rev-parse', f'{self.controller}:docs/large.txt')
        (self.repo / '.git/objects' / blob_id[:2] / blob_id[2:]).unlink()
        self.refused('docs/large.txt .* is not in the local repository; nothing is fetched')

    def test_a_transferred_bundle_is_checked_against_the_assembled_tree(self):
        result, _ = self.assemble()
        out = self.temp / 'NEW'
        printed = io.StringIO()
        with contextlib.redirect_stdout(printed):
            bundle.main(['--verify-bundle', str(out), '--tree-sha256', result['treeSha256']])
        self.assertIn('"verified": true', printed.getvalue())
        (out / 'stale.txt').write_text('left from another copy\n')
        with self.assertRaisesRegex(SystemExit, 'is not the assembled bundle'):
            bundle.main(['--verify-bundle', str(out), '--tree-sha256', result['treeSha256']])

    def test_the_comparators_file_modes_are_kept(self):
        self.git('checkout', '-q', self.comparator, '--', 'ops/stats-backlog/offline-compare')
        os.chmod(self.repo / 'ops/stats-backlog/offline-compare/compare.mjs', 0o755)
        self.comparator = self.commit('an executable comparator')
        self.git('rm', '-q', '-r', 'ops/stats-backlog/offline-compare')
        self.controller = self.commit('controller again')
        self.tool_digest = sha((self.repo / 'ops/stats-backlog/private-rehearsal.py').read_bytes())
        self.assemble()
        mode = (self.temp / 'NEW/ops/stats-backlog/offline-compare/compare.mjs').stat().st_mode
        self.assertTrue(mode & 0o100)

    def test_the_output_parent_must_be_a_plain_directory(self):
        real = self.temp / 'real'
        real.mkdir()
        link = self.temp / 'link'
        link.symlink_to(real)
        with self.assertRaisesRegex(SystemExit, 'not a plain directory path'):
            self.assemble(out=link / 'NEW')
        self.assertEqual(list(real.iterdir()), [])
        os.chmod(real, 0o777)  # writable by others, not sticky
        with self.assertRaisesRegex(SystemExit, 'group or other write'):
            self.assemble(out=real / 'NEW')
        self.assertEqual(list(real.iterdir()), [])

    def test_tool_files_must_be_a_plain_literal_list(self):
        self.git('checkout', '-q', self.comparator, '--', 'ops/stats-backlog/offline-compare')
        compare = self.repo / 'ops/stats-backlog/offline-compare/compare.mjs'
        compare.write_bytes(compare.read_bytes().replace(b"export const TOOL_FILES = ['compare.mjs',", b"export const TOOL_FILES = [...EXTRA, 'compare.mjs',"))
        self.comparator = self.commit('a spread in TOOL_FILES')
        self.refused('plain literal list')

    def test_the_real_tool_declares_what_the_assembly_reads(self):
        real = type('Real', (), bundle.tool_constants((ROOT / 'ops/stats-backlog/private-rehearsal.py').read_text()))
        self.assertEqual(real.COMPARATOR_SOURCE, 'ops/stats-backlog/offline-compare')
        self.assertEqual(real.ADDON_SOURCE, {'commit': '163b75b2c858c4e48530b92f62f1a98440acd240', 'target': 'linux-x64-gnu',
                                             'file': 'kasumi_live_node.node', 'bytes': 1371432,
                                             'test': {'path': 'crates/kasumi-live-node/tests/live.mjs',
                                                      'sha256': '45c3647f8b1e1c93485d95d26eff59b9d71bdebed608602318d85f76653e0c30'}})
        self.assertEqual(real.ADDON_TEST, 'ops/stats-backlog/addon-test/live.mjs')
        self.assertEqual(real.OFFLINE_PINS[real.ADDON], 'b15f22b0850f6fd293ce9fd739dc7ed547154584843b896ce09f4377b6193f85')
        self.assertEqual(sha((ROOT / bundle.COPIER).read_bytes()), real.COPIER_PIN)
        listing = ''.join(f'{sha((ROOT / bundle.CAMPAIGN / name).read_bytes())}  {name}\n' for name in bundle.CONTROLLER_FILES).encode()
        self.assertEqual(sha(listing), real.CONTROLLER_INVENTORY)


if __name__ == '__main__':
    unittest.main()
