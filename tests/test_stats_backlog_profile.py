"""Ensure the Stats backlog layer is the bridge runtime plus exactly two modules and one threshold assignment."""
import copy
import importlib.util
import io
import json
import os
import shlex
import stat
import subprocess
import sys
import tempfile
import unittest
from contextlib import ExitStack, redirect_stdout
from dataclasses import fields, replace
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'ops/campaign-prefix'))
import controller as c  # noqa: E402
import host as h  # noqa: E402

STAGE = ROOT / 'ops/stats-backlog/stage'
BRIDGE = ROOT / 'ops/bridge-history/stage'
NODE = '/opt/node-v24.22.2-linux-x64/bin/node'
KEY = 'CHAIN_STATS_BACKLOG_THRESHOLD_BLOCKS'
THRESHOLD = KEY + '=64'
MODULES = ('dist/src/config.js', 'dist/src/worker/chain.js')


def tool(name):
    """Load one ops/stats-backlog script under a private module name; the staging script has no importable name."""
    spec = importlib.util.spec_from_file_location('stats_backlog_' + name.replace('-', '_'), ROOT / 'ops/stats-backlog' / (name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


assemble = tool('assemble')
stage_host = tool('stage-host')


def launcher_line(text):
    lines = [line for line in text.splitlines() if line.startswith('ExecStart=/usr/bin/env ')]
    assert len(lines) == 1
    return lines[0]


class BacklogReleaseTests(unittest.TestCase):
    """Synthetic releases: every way the inventory, the release or the launcher may not differ from the bridge layer."""

    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        base = Path(work.name)
        prior, app, self.deps = base / 'bridge', base / 'backlog', base / 'dependencies'
        self.deps.mkdir()
        for path in (app, prior):
            (path / 'ops').mkdir(parents=True)
            (path / 'release').mkdir()
            (path / 'release/node_modules').symlink_to(self.deps)
        self.old = replace(h.BRIDGE_RUNTIME, app=prior)
        inherited = {'package.json': b'package', 'yarn.lock': b'lock', 'dist/src/graphql/schema.js': b'schema',
                     'dist/tests/config.spec.js': b'spec'}
        old_files = {name: h.sha(data) for name, data in inherited.items()} | {name: h.sha(b'old ' + name.encode()) for name in MODULES}
        self.before = {'databaseId': 'original', 'permanentInode': 42, 'sourceCommit': 'bridge-source', 'files': old_files}
        (prior / 'ops/runtime.json').write_text(json.dumps(self.before))
        modules = {name: b'new ' + name.encode() for name in MODULES}
        overlay = {name: h.sha(data) for name, data in modules.items()}
        self.manifest = {'databaseId': 'original', 'permanentInode': 42, 'sourceBase': 'bridge-source',
                         'sourceCommit': 'backlog-source', 'previousRuntimeSha256': self.old.runtime_sha,
                         'files': old_files | overlay, 'overlay': overlay}
        for name, data in (inherited | modules).items():
            (app / 'release' / name).parent.mkdir(parents=True, exist_ok=True)
            (app / 'release' / name).write_bytes(data)
        drop = 'zz-116-stats-backlog.conf'
        self.new = replace(self.old, app=app, drop_name=drop, drop_sha='d' * 64, runtime_sha='e' * 64,
                           receipt_pins=(*self.old.receipt_pins, (app / 'ops/backlog.sha256', 'c' * 64),
                                         (app / 'ops/runtime.json', 'e' * 64), (app / 'ops' / drop, 'd' * 64)))
        shared = ['PORT=4039', 'WORKER_METRICS_PORT=9469', 'STORAGE_ENGINE=kasumi', 'ETH_BRIDGE_HISTORY_REPAIR_SHA256=' + 'a' * 64]
        self.before_cmd = ['ExecStart=/usr/bin/env', '--chdir=' + str(prior / 'release'), *shared,
                           NODE, '--max-old-space-size=6144', str(prior / 'release/dist/src/combined.js')]
        self.after_cmd = ['ExecStart=/usr/bin/env', '--chdir=' + str(app / 'release'), *shared, THRESHOLD,
                          NODE, '--max-old-space-size=6144', str(app / 'release/dist/src/combined.js')]

    def verify(self, runtime=None, manifest=None, after=None, before=None):
        runtime = runtime or self.new
        (self.new.app / 'ops/runtime.json').write_text(json.dumps(manifest or self.manifest))
        tokens = {self.old.drop_name: before or self.before_cmd, runtime.drop_name: after or self.after_cmd}
        with mock.patch.object(h, 'trusted'), \
                mock.patch.object(h, 'launcher_tokens', side_effect=lambda layer: list(tokens[layer.drop_name])):
            h.verify_backlog_release(self.old, runtime)

    def changed(self, change):
        manifest = copy.deepcopy(self.manifest)
        change(manifest)
        return manifest

    def test_only_the_two_modules_and_the_threshold_change(self):
        self.verify()
        self.assertEqual(h.backlog_launcher(self.old, self.new, self.before_cmd), self.after_cmd)

    def test_inventory_admits_exactly_the_two_modules(self):
        other = h.sha(b'other')
        def third(m):
            m['overlay']['dist/src/graphql/schema.js'] = m['files']['dist/src/graphql/schema.js'] = other
        def brand_new(m):
            m['overlay']['dist/src/extra.js'] = m['files']['dist/src/extra.js'] = other
        def unreplaced(m):
            m['overlay'][MODULES[0]] = m['files'][MODULES[0]] = self.before['files'][MODULES[0]]
        cases = {
            'a third module': third,
            'a third module that is a new file': brand_new,
            'only one module': lambda m: m['overlay'].pop(MODULES[1]),
            'no overlay': lambda m: m.update(overlay={}),
            'a dropped inherited file': lambda m: m['files'].pop('package.json'),
            'a dropped test artifact': lambda m: m['files'].pop('dist/tests/config.spec.js'),
            'an added file': lambda m: m['files'].update({'dist/src/added.js': other}),
            'a changed inherited module': lambda m: m['files'].update({'dist/src/graphql/schema.js': other}),
            'a changed dependency lock': lambda m: m['files'].update({'yarn.lock': other}),
            'a module that is not replaced': unreplaced,
            'an overlay that disagrees with the files': lambda m: m['overlay'].update({MODULES[0]: other}),
        }
        for label, change in cases.items():
            with self.subTest(label), self.assertRaisesRegex(ValueError, 'backlog runtime inventory differs'):
                self.verify(manifest=self.changed(change))
        identity = {'databaseId': 'other', 'permanentInode': 43, 'previousRuntimeSha256': 'f' * 64, 'sourceBase': 'other-source'}
        for key, value in identity.items():
            with self.subTest(key), self.assertRaisesRegex(ValueError, 'backlog runtime identity differs'):
                self.verify(manifest=self.changed(lambda m: m.update({key: value})))
        self.verify()

    def test_overlay_must_stay_inside_the_compiled_sources(self):
        # Even an edited module set cannot name a file outside dist/src.
        moved = {MODULES[0], 'dist/tests/config.spec.js'}
        manifest = self.changed(lambda m: m.update(
            overlay={name: h.sha(b'moved ' + name.encode()) for name in moved}))
        manifest['files'] = self.before['files'] | manifest['overlay']
        with mock.patch.object(h, 'BACKLOG_JS', moved), self.assertRaisesRegex(ValueError, 'inventory differs'):
            self.verify(manifest=manifest)

    def test_every_release_file_is_pinned(self):
        release = self.new.app / 'release'
        for name in ('package.json', 'dist/src/graphql/schema.js', 'dist/tests/config.spec.js', *MODULES):
            original = (release / name).read_bytes()
            (release / name).write_bytes(original + b' ')
            with self.subTest(name), self.assertRaisesRegex(ValueError, 'unexpected runtime file'):
                self.verify()
            (release / name).unlink()
            with self.subTest(name + ' missing'), self.assertRaisesRegex(ValueError, 'release tree differs'):
                self.verify()
            (release / name).write_bytes(original)
        self.verify()

    def test_dependency_selection_is_the_parents(self):
        link = self.new.app / 'release/node_modules'
        elsewhere = self.deps.with_name('other-dependencies')
        elsewhere.mkdir()
        link.unlink()
        link.symlink_to(elsewhere)
        with self.assertRaisesRegex(ValueError, 'dependency selection differs'):
            self.verify()
        link.unlink()
        link.mkdir()
        with self.assertRaisesRegex(ValueError, 'release tree differs'):
            self.verify()
        link.rmdir()
        link.symlink_to(self.deps)
        self.verify()

    def test_release_tree_holds_exactly_the_listed_files(self):
        release = self.new.app / 'release'
        # A nested dependency or any other unlisted file could change what the writer loads.
        for name in ('dist/src/node_modules/@polkadot/api/index.js', 'notes.txt', 'dist/src/worker/chain.js.map'):
            (release / name).parent.mkdir(parents=True, exist_ok=True)
            (release / name).write_bytes(b'unlisted')
            with self.subTest(name), self.assertRaisesRegex(ValueError, 'release tree differs'):
                self.verify()
            (release / name).unlink()
        (release / 'dist/src/linked.js').symlink_to(release / 'package.json')
        with self.assertRaisesRegex(ValueError, 'release tree differs'):
            self.verify()
        (release / 'dist/src/linked.js').unlink()
        self.verify()

    @unittest.skipIf(os.geteuid() == 0, 'root can list an unreadable directory')
    def test_an_unreadable_subtree_is_never_skipped(self):
        hidden = self.new.app / 'release/dist/src/hidden'
        hidden.mkdir()
        (hidden / 'module.js').write_bytes(b'unlisted')
        hidden.chmod(0)
        try:
            with self.assertRaises(PermissionError):
                self.verify()
            with self.assertRaises(PermissionError):
                stage_host.scan(self.new.app / 'release')
        finally:
            hidden.chmod(0o755)

    def test_dangling_dependency_selection_is_refused(self):
        missing = self.deps.with_name('missing-dependencies')
        for app in (self.old.app, self.new.app):
            (app / 'release/node_modules').unlink()
            (app / 'release/node_modules').symlink_to(missing)
        with self.assertRaisesRegex(ValueError, 'dependency selection differs'):
            self.verify()

    def test_every_scope_and_receipt_of_the_bridge_layer_is_kept(self):
        new = self.new
        scopes = dict(quotes=None, upgrades=None, bridge_repair=None, incoming_verifier=new.app / 'ops/verify_112.py',
                      incoming_verifier_sha='f' * 64, incoming_manifest_sha='f' * 64, earlier_account_sha='f' * 64,
                      account_stage=new.app, complete=None, counters=None, creations=None)
        self.assertEqual(set(scopes) | h.BACKLOG_LAYER_FIELDS, {field.name for field in fields(h.Runtime)})
        for name, value in scopes.items():
            with self.subTest(name), self.assertRaisesRegex(ValueError, 'protected scope'):
                self.verify(runtime=replace(new, **{name: value}))
        own = new.receipt_pins[len(self.old.receipt_pins):]
        for label, receipts in {'dropped': (*self.old.receipt_pins[1:], *own),
                                'reordered': (*own, *self.old.receipt_pins),
                                'repinned': ((self.old.receipt_pins[0][0], 'f' * 64), *self.old.receipt_pins[1:], *own)}.items():
            with self.subTest(label), self.assertRaisesRegex(ValueError, 'protected scope'):
                self.verify(runtime=replace(new, receipt_pins=receipts))
        for label, receipts in {'none': self.old.receipt_pins, 'no inventory': (*self.old.receipt_pins, own[0], own[2]),
                                'no drop-in': (*self.old.receipt_pins, *own[:2]), 'no checksums': (*self.old.receipt_pins, *own[1:]),
                                'other inventory': (*self.old.receipt_pins, own[0], (own[1][0], 'f' * 64), own[2])}.items():
            with self.subTest(label), self.assertRaisesRegex(ValueError, 'backlog stage is not pinned'):
                self.verify(runtime=replace(new, receipt_pins=receipts))

    def test_launcher_changes_only_the_code_directory_and_one_threshold(self):
        good = self.after_cmd
        node = good.index(NODE)
        self.assertEqual(good[node - 1], THRESHOLD)
        without = [*good[:node - 1], *good[node:]]
        def insert(position, token=THRESHOLD, base=without):
            return [*base[:position], token, *base[position:]]
        cases = {
            'port': ['PORT=4043' if token == 'PORT=4039' else token for token in good],
            'metrics port': [token.replace('9469', '9470') for token in good],
            'storage engine': ['STORAGE_ENGINE=rocksdb' if token.startswith('STORAGE_ENGINE=') else token for token in good],
            'bridge repair': [token.replace('a' * 64, 'b' * 64) for token in good],
            'node binary': [token.replace('v24.22.2', 'v24.22.3') for token in good],
            'node option': [token.replace('6144', '8192') for token in good],
            'dropped assignment': [token for token in good if not token.startswith('STORAGE_ENGINE=')],
            'added assignment': insert(node - 1, 'CHAIN_BATCH_SIZE=1', good),
            'added argument': [*good, '--inspect'],
            'parent code directory': [good[0], self.before_cmd[1], *good[2:]],
            'parent entry point': [*good[:-1], self.before_cmd[-1]],
            'threshold missing': without,
            'threshold duplicated': insert(node, THRESHOLD, good),
            'threshold preceded by another value': insert(node - 1, KEY + '=1', good),
            'threshold overridden by another value': insert(node, KEY + '=1', good),
            'threshold moved to the front': insert(1),
            'threshold moved earlier': insert(node - 2),
            'threshold moved after node': insert(node),
            'threshold moved to the end': [*without, THRESHOLD],
            'threshold changed': insert(node - 1, KEY + '=65'),
            'threshold disabled': insert(node - 1, KEY + '=0'),
            'threshold empty': insert(node - 1, KEY + '='),
            'threshold renamed': insert(node - 1, 'CHAIN_STATS_BACKLOG_THRESHOLD=64'),
        }
        self.assertEqual(insert(node - 1), good)
        for label, tokens in cases.items():
            self.assertNotEqual(tokens, good, label)
            with self.subTest(label), self.assertRaisesRegex(ValueError, 'backlog launcher changed a protected input'):
                self.verify(after=tokens)
        with self.assertRaisesRegex(ValueError, 'already selects a backlog threshold'):
            self.verify(before=[*self.before_cmd[:2], KEY + '=1', *self.before_cmd[2:]])
        with self.assertRaisesRegex(ValueError, 'missing predecessor backlog launcher token'):
            self.verify(before=self.before_cmd[:1] + self.before_cmd[2:])
        with self.assertRaisesRegex(ValueError, 'missing predecessor backlog launcher token'):
            self.verify(before=[*self.before_cmd, self.before_cmd[-1]])
        self.verify()


class BacklogProfileTests(unittest.TestCase):
    """The shipped profile against the staged artifacts and the staged bridge layer it derives from."""
    old, new = h.BRIDGE_RUNTIME, h.BACKLOG_RUNTIME

    def test_pins_equal_the_staged_bytes(self):
        for name, pin in h.BACKLOG_STAGE_PINS.items():
            self.assertEqual(h.sha((STAGE / name).read_bytes()), pin, name)
        self.assertEqual({path.name for path in (STAGE / 'ops').iterdir()},
                         {Path(name).name for name in h.BACKLOG_STAGE_PINS})
        self.assertEqual((self.new.app, self.new.drop_name), (h.BASE / 'stats-backlog-20261125', 'zz-116-stats-backlog.conf'))
        self.assertEqual(self.new.runtime_sha, h.sha((STAGE / 'ops/runtime.json').read_bytes()))
        self.assertEqual(self.new.drop_sha, h.sha((STAGE / 'ops' / self.new.drop_name).read_bytes()))
        self.assertGreater(h.PRIVATE_LAUNCH, self.new.drop_name)
        self.assertGreater(self.new.drop_name, self.old.drop_name)

    def test_profile_inherits_every_bridge_scope(self):
        old, new = self.old, self.new
        self.assertEqual(h.incoming_chain(new)[:-1], h.incoming_chain(old))
        self.assertIs(h.incoming_chain(new)[-1], new)
        self.assertEqual(h.BACKLOG_LAYER_FIELDS, {'app', 'drop_name', 'drop_sha', 'runtime_sha', 'receipt_pins'})
        for field in fields(h.Runtime):
            if field.name not in h.BACKLOG_LAYER_FIELDS:
                self.assertEqual(getattr(new, field.name), getattr(old, field.name), field.name)
        self.assertEqual((new.quotes, new.upgrades, new.bridge_repair), (h.WITNESS_QUOTE, h.WITNESS_RUNTIME.upgrades, old.bridge_repair))
        self.assertEqual((new.incoming_verifier, new.incoming_verifier_sha), (old.incoming_verifier, old.incoming_verifier_sha))
        self.assertTrue(set(old.receipt_pins) < set(new.receipt_pins))
        self.assertEqual(new.receipt_pins[:len(old.receipt_pins)], old.receipt_pins)
        self.assertEqual(dict(new.receipt_pins[len(old.receipt_pins):]),
                         {new.app / name: pin for name, pin in h.BACKLOG_STAGE_PINS.items()})

    def test_inventory_replaces_exactly_the_two_modules(self):
        raw, staged = (BRIDGE / 'ops/runtime.json').read_bytes(), (STAGE / 'ops/runtime.json').read_bytes()
        self.assertEqual(h.sha(raw), self.old.runtime_sha)
        before, after = json.loads(raw), json.loads(staged)
        h.verify_backlog_inventory(self.old.runtime_sha, before, after)
        self.assertEqual(h.BACKLOG_JS, set(MODULES))
        self.assertEqual({name for name in after['files'] if after['files'][name] != before['files'].get(name)}, set(MODULES))
        self.assertEqual((len(after['files']), set(after['files'])), (306, set(before['files'])))
        self.assertEqual(after['overlay'], {name: after['files'][name] for name in MODULES})
        self.assertEqual((after['schema'], after['previousRuntimeSha256'], after['databaseId'], after['permanentInode']),
                         ('pi-stats-backlog-runtime-v1', self.old.runtime_sha, h.DB_ID, before['permanentInode']))
        self.assertEqual((after['sourceBase'], after['sourceCommit']),
                         ('8e0f3d9a5f35751a9da4164196d201bd2aad4299', 'dd90c456d22748e7296bfdce9c02b14d19fd4983'))
        self.assertEqual(after['sourceBase'], before['sourceCommit'])
        patch = BRIDGE / 'evidence' / after['formattingPatch']
        self.assertEqual(h.sha(patch.read_bytes()), after['formattingPatchSha256'])
        self.assertEqual(json.loads((BRIDGE / 'evidence/build-parity.json').read_text())['reproducedBuild']['formattingPatchSha256'],
                         after['formattingPatchSha256'])
        self.assertEqual(staged, (json.dumps(after, indent=2, sort_keys=True) + '\n').encode())

    @unittest.skipUnless((STAGE / 'overlay').is_dir(), 'the overlay is untracked build output under dist/; '
                         'rebuild it with ops/stats-backlog/assemble.py')
    def test_overlay_hashes_equal_the_overlay_files(self):
        after = json.loads((STAGE / 'ops/runtime.json').read_text())
        for name, pin in after['overlay'].items():
            self.assertEqual(h.sha((STAGE / 'overlay' / name).read_bytes()), pin, name)
        self.assertEqual({path.relative_to(STAGE / 'overlay').as_posix() for path in (STAGE / 'overlay').rglob('*') if path.is_file()},
                         set(after['overlay']))

    def test_startup_checksum_list_is_the_inventory_and_both_modules(self):
        after = json.loads((STAGE / 'ops/runtime.json').read_text())
        expected = [(self.new.runtime_sha, self.new.app / 'ops/runtime.json'),
                    *((after['overlay'][name], self.new.app / 'release' / name) for name in MODULES)]
        self.assertEqual((STAGE / 'ops/backlog.sha256').read_text(), ''.join(f'{pin}  {path}\n' for pin, path in expected))

    def test_launcher_derives_from_the_staged_bridge_drop_in(self):
        parent = (BRIDGE / 'ops' / self.old.drop_name).read_text()
        staged = (STAGE / 'ops' / self.new.drop_name).read_text()
        self.assertEqual(h.sha(parent.encode()), self.old.drop_sha)
        old_app, new_app = str(self.old.app), str(self.new.app)
        self.assertEqual(staged.split('\n')[:3] + staged.split('\n')[4:],
                         ['[Service]', f'ExecStartPre=/usr/bin/sha256sum --strict --status -c {new_app}/ops/backlog.sha256',
                          'ExecStart=', ''])
        # Byte for byte: the bridge line with two moved tokens and one inserted token, single spaces throughout.
        before, after = launcher_line(parent).split(' '), launcher_line(staged).split(' ')
        moved = {f'--chdir={old_app}/release': f'--chdir={new_app}/release',
                 f'{old_app}/release/dist/src/combined.js': f'{new_app}/release/dist/src/combined.js'}
        expected = [moved.get(token, token) for token in before]
        expected.insert(expected.index(NODE), THRESHOLD)
        self.assertEqual(after, expected)
        self.assertEqual(sum(token in moved for token in before), 2)
        self.assertEqual([token for token in after if token not in before],
                         [f'--chdir={new_app}/release', THRESHOLD, f'{new_app}/release/dist/src/combined.js'])
        self.assertEqual(after[after.index(NODE) - 1], THRESHOLD)
        self.assertEqual(staged, assemble.launcher(parent))
        # The controller's own derivation, through its real launcher reader.
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(h, 'LIVE_DIR', Path(folder)):
            (Path(folder) / self.old.drop_name).write_text(parent)
            (Path(folder) / self.new.drop_name).write_text(staged)
            tokens = h.launcher_tokens(self.new)
            self.assertEqual(tokens, h.backlog_launcher(self.old, self.new, h.launcher_tokens(self.old)))
        self.assertEqual(tokens, shlex.split(launcher_line(staged)))
        # The repair input stays in the bridge stage; only the executable moved.
        self.assertIn(f'ETH_BRIDGE_HISTORY_REPAIR_FILE={self.old.bridge_repair[0]}', tokens)
        self.assertEqual([token for token in tokens if new_app in token], list(moved.values()))

    def test_assembler_reproduces_the_staged_files(self):
        self.assertEqual((assemble.PARENT, assemble.STAGE, assemble.DROP, assemble.PARENT_DROP),
                         (str(self.old.app), str(self.new.app), self.new.drop_name, self.old.drop_name))
        self.assertEqual((set(assemble.MODULES), assemble.THRESHOLD, assemble.NODE), (h.BACKLOG_JS, '='.join(h.BACKLOG_THRESHOLD), NODE))
        raw = (BRIDGE / 'ops/runtime.json').read_bytes()
        after = json.loads((STAGE / 'ops/runtime.json').read_text())
        runtime = assemble.inventory(json.loads(raw), h.sha(raw), after['overlay'], assemble.SOURCE_BASE, assemble.SOURCE_COMMIT,
                                     h.sha((BRIDGE / 'evidence' / assemble.FORMAT_PATCH).read_bytes()))
        self.assertEqual(runtime, (STAGE / 'ops/runtime.json').read_bytes())
        self.assertEqual(assemble.checksums(h.sha(runtime), after['overlay']), (STAGE / 'ops/backlog.sha256').read_bytes())
        parity = json.loads((STAGE / 'evidence/build-parity.json').read_text())
        self.assertEqual((parity['runtimeInventorySha256'], parity['parentRuntimeSha256'], parity['sourceCommit']),
                         (self.new.runtime_sha, self.old.runtime_sha, after['sourceCommit']))
        self.assertEqual({name: row['sha256'] for name, row in parity['replacedModules'].items()}, after['overlay'])

    def test_assembler_binds_the_label_to_the_exact_writer_sources(self):
        known = subprocess.run(['git', '-C', str(ROOT), 'cat-file', '-e', assemble.SOURCE_COMMIT + '^{commit}'], capture_output=True)
        if known.returncode:
            self.skipTest('the writer commit is not in this clone')
        with tempfile.TemporaryDirectory() as folder:
            writer = Path(folder)
            archive = subprocess.run(['git', '-C', str(ROOT), 'archive', assemble.SOURCE_COMMIT, *assemble.SOURCE_PATHS],
                                     capture_output=True, check=True).stdout
            subprocess.run(['tar', '-x', '-C', str(writer)], input=archive, check=True)
            self.assertGreater(assemble.verify_source(writer, assemble.SOURCE_COMMIT), 100)
            with self.assertRaisesRegex(ValueError, 'writer source differs'):
                assemble.verify_source(writer, assemble.SOURCE_BASE)
            (writer / 'src/extra.ts').write_text('export {};')
            with self.assertRaisesRegex(ValueError, 'outside'):
                assemble.verify_source(writer, assemble.SOURCE_COMMIT)
            (writer / 'src/extra.ts').unlink()
            chain = writer / 'src/worker/chain.ts'
            chain.write_bytes(chain.read_bytes() + b'\n')
            with self.assertRaisesRegex(ValueError, 'writer source differs'):
                assemble.verify_source(writer, assemble.SOURCE_COMMIT)

    def test_assembler_refuses_a_build_that_changes_anything_else(self):
        parent = json.loads((BRIDGE / 'ops/runtime.json').read_text())
        with tempfile.TemporaryDirectory() as folder:
            dist = Path(folder) / 'dist'
            def build(extra=()):
                files = {'package.json': b'package', 'yarn.lock': b'lock', 'dist/src/config.js': b'config',
                         'dist/src/worker/chain.js': b'chain', 'dist/src/server.js': b'server', **dict(extra)}
                for name, data in files.items():
                    (Path(folder) / name).parent.mkdir(parents=True, exist_ok=True)
                    (Path(folder) / name).write_bytes(data)
            build()
            small = dict(parent, files={'package.json': h.sha(b'package'), 'yarn.lock': h.sha(b'lock'),
                                        'dist/src/config.js': h.sha(b'old'), 'dist/src/worker/chain.js': h.sha(b'old'),
                                        'dist/src/server.js': h.sha(b'server'), 'dist/tests/kept.spec.js': h.sha(b'kept')})
            overlay, compared = assemble.compare(small, dist)
            self.assertEqual((overlay, compared), ({'dist/src/config.js': h.sha(b'config'), 'dist/src/worker/chain.js': h.sha(b'chain')}, 3))
            for label, extra, reason in [('third module', {'dist/src/server.js': b'changed'}, 'changes other runtime modules'),
                                         ('unchanged module', {'dist/src/config.js': b'old'}, 'changes other runtime modules'),
                                         ('added file', {'dist/src/new.js': b'new'}, 'adds or drops a runtime file'),
                                         ('dependencies', {'yarn.lock': b'other'}, 'dependency selection')]:
                build(extra)
                with self.subTest(label), self.assertRaisesRegex(ValueError, reason):
                    assemble.compare(small, dist)
                (dist / 'src/new.js').unlink(missing_ok=True)
                build()
            (dist / 'src/server.js').unlink()
            with self.assertRaisesRegex(ValueError, 'adds or drops a runtime file'):
                assemble.compare(small, dist)
        for broken in ('[Service]\nExecStart=\n', (BRIDGE / 'ops' / self.old.drop_name).read_text().replace(' PORT=4039 ', '  PORT=4039 '),
                       (STAGE / 'ops' / self.new.drop_name).read_text()):
            with self.assertRaises(ValueError):
                assemble.launcher(broken)


class BacklogSelectionTests(unittest.TestCase):
    """Selection, rollback and the effective process, with the real profiles in a temporary unit directory."""

    def setUp(self):
        self.st = ExitStack()
        self.addCleanup(self.st.close)
        self.root = Path(self.st.enter_context(tempfile.TemporaryDirectory()))
        self.live = self.root / 'units'
        self.live.mkdir()
        self.st.enter_context(mock.patch.object(h, 'LIVE_DIR', self.live))
        self.st.enter_context(mock.patch.object(h, 'trusted'))
        self.old, self.new = h.BRIDGE_RUNTIME, h.BACKLOG_RUNTIME
        for name in h.runtime_drop_pins(self.old):
            (self.live / name).write_bytes(b'installed')
        self.drop = self.live / self.new.drop_name

    def install(self):
        self.drop.write_bytes((STAGE / 'ops' / self.new.drop_name).read_bytes())

    def checks(self):
        """Replace every byte-level check; selection, drop-in pins and the admission chain stay real."""
        names = ('verify_pins', 'verify_account_launch', 'verify_witness_launch', 'verify_complete_evidence',
                 'verify_archived_inputs', 'verify_counter_extension', 'verify_creation_inputs', 'verify_upgrade_inputs',
                 'verify_appended_witness', 'verify_quote_plan', 'verify_bridge_release', 'verify_backlog_release', 'load')
        stack = ExitStack()
        self.addCleanup(stack.close)
        return {name: stack.enter_context(mock.patch.object(h, name)) for name in names}

    def test_drop_ins_select_the_backlog_layer_and_removing_it_restores_the_bridge_layer(self):
        self.assertIs(h.selected_runtime(), self.old)
        self.install()
        self.assertIs(h.selected_runtime(), self.new)
        self.assertEqual([layer.drop_name for layer in h.incoming_chain(self.new)[-4:]],
                         ['zz-113-runtime-141.conf', 'zz-114-runtime-142.conf', 'zz-115-bridge-history.conf', 'zz-116-stats-backlog.conf'])
        self.assertEqual(h.runtime_drop_pins(self.new), {**h.runtime_drop_pins(self.old), self.new.drop_name: self.new.drop_sha})
        self.assertEqual(h.sha(self.drop.read_bytes()), h.runtime_drop_pins(self.new)[self.new.drop_name])
        self.assertNotIn(self.new.drop_name, h.runtime_drop_pins(self.old))
        self.drop.unlink()
        self.assertIs(h.selected_runtime(), self.old)

    def test_selected_backlog_layer_checks_both_overlays_and_every_inherited_scope(self):
        self.install()
        m = self.checks()
        self.assertIs(h.verified_runtime(), self.new)
        m['verify_bridge_release'].assert_called_once_with(h.WITNESS_RUNTIME, h.BRIDGE_RUNTIME)
        m['verify_backlog_release'].assert_called_once_with(h.BRIDGE_RUNTIME, self.new)
        m['verify_quote_plan'].assert_called_once_with(self.new)
        m['verify_account_launch'].assert_called_once_with(h.UPGRADE_RUNTIME)
        m['verify_witness_launch'].assert_called_once_with(h.UPGRADE_RUNTIME, h.WITNESS_RUNTIME)
        m['verify_upgrade_inputs'].assert_called_once_with(h.CREATION_RUNTIME, h.UPGRADE_RUNTIME)
        m['verify_creation_inputs'].assert_called_once_with(h.COUNTER_EXTENSION_RUNTIME, h.CREATION_RUNTIME)
        m['verify_counter_extension'].assert_called_once_with(h.ARCHIVED_RUNTIME, h.COUNTER_EXTENSION_RUNTIME)
        m['verify_archived_inputs'].assert_called_once_with(h.COMPLETE_RUNTIME, h.ARCHIVED_RUNTIME)
        m['verify_complete_evidence'].assert_called_once_with(h.COMPLETE_RUNTIME)
        self.assertEqual(m['verify_appended_witness'].call_count, 1)
        pinned = {path: pin for call in m['verify_pins'].call_args_list for path, pin in call.args[0]}
        self.assertEqual(pinned[self.drop], self.new.drop_sha)
        self.assertEqual(pinned[self.live / self.old.drop_name], self.old.drop_sha)
        for name, pin in h.BACKLOG_STAGE_PINS.items():
            self.assertEqual(pinned[self.new.app / name], pin, name)
        self.assertEqual(pinned[self.old.app / 'ops/runtime.json'], self.old.runtime_sha)
        self.assertEqual(pinned[self.old.bridge_repair[0]], self.old.bridge_repair[1])
        # Rollback: without the drop-in the same controller admits the bridge layer and reads nothing of the new stage.
        self.drop.unlink()
        for check in m.values():
            check.reset_mock()
        self.assertIs(h.verified_runtime(), self.old)
        m['verify_bridge_release'].assert_called_once_with(h.WITNESS_RUNTIME, h.BRIDGE_RUNTIME)
        m['verify_backlog_release'].assert_not_called()
        m['verify_quote_plan'].assert_called_once_with(self.old)
        paths = {path for call in m['verify_pins'].call_args_list for path, _ in call.args[0]}
        self.assertFalse([path for path in paths if path.is_relative_to(self.new.app) or path == self.drop])

    def test_unit_configuration_must_be_exactly_the_selected_chain(self):
        self.install()
        m = self.checks()
        self.assertIs(h.verified_runtime(), self.new)
        ancestor = self.live / self.old.drop_name
        ancestor.unlink()
        with self.assertRaisesRegex(ValueError, 'Pi unit config differs'):
            h.verified_runtime()
        ancestor.write_bytes(b'installed')
        (self.live / 'zz-117-unknown.conf').write_bytes(b'unknown')
        with self.assertRaisesRegex(ValueError, 'Pi unit config differs'):
            h.verified_runtime()
        (self.live / 'zz-117-unknown.conf').unlink()
        # A controller that predates this layer refuses the drop-in, so the controller is installed first
        # and rolled back last.
        with mock.patch.object(h, 'BACKLOG_RUNTIME', None), self.assertRaisesRegex(ValueError, 'Pi unit config differs'):
            h.verified_runtime()
        # None of the refused configurations reached a byte-level check.
        self.assertEqual(m['verify_backlog_release'].call_count, 1)
        self.assertEqual(m['verify_bridge_release'].call_count, 1)
        self.assertIs(h.verified_runtime(), self.new)

    def test_changed_drop_in_bytes_are_refused(self):
        self.install()
        pins = h.runtime_drop_pins(self.new)
        h.verify_pins([(self.drop, pins[self.new.drop_name])])
        self.drop.write_bytes(self.drop.read_bytes().replace(b'=64 ', b'=65 '))
        with self.assertRaisesRegex(ValueError, 'unexpected runtime file'):
            h.verify_pins([(self.drop, pins[self.new.drop_name])])

    def encode(self, values):
        return b'\0'.join(f'{key}={value}'.encode() for key, value in values.items()) + b'\0'

    def test_process_environment_must_carry_exactly_the_threshold(self):
        env, bridge = h.account_refresh_environment(self.new), h.account_refresh_environment(self.old)
        self.assertEqual(env, {**bridge, KEY: '64'})
        self.assertNotIn(KEY, bridge)
        h.verify_account_process(self.new, self.encode(env))
        refused = 'incorrect active process data selection: ' + KEY
        with self.assertRaisesRegex(ValueError, refused):
            h.verify_account_process(self.new, self.encode(bridge))
        for wrong in ('0', '65', '064', '64 ', ''):
            with self.subTest(wrong), self.assertRaisesRegex(ValueError, refused):
                h.verify_account_process(self.new, self.encode({**env, KEY: wrong}))
        with self.assertRaisesRegex(ValueError, refused):
            h.verify_account_process(self.new, self.encode(env) + (THRESHOLD + '\0').encode())
        # After a rollback the bridge layer's process is admitted without it.
        h.verify_account_process(self.old, self.encode(bridge))
        # The staged launcher sets every expected value itself; only the campaign pair comes from the data override.
        tokens = shlex.split(launcher_line((STAGE / 'ops' / self.new.drop_name).read_text()))
        assigned = [token.split('=', 1) for token in tokens[2:tokens.index(NODE)]]
        self.assertEqual(len(assigned), len(dict(assigned)))
        self.assertEqual({key: value for key, value in env.items() if not key.startswith('PUBLIC_TONSWAP_CAMPAIGN_')},
                         {key: value for key, value in assigned if key in env})

    def test_worker_identity_binds_the_new_release_root_and_the_threshold(self):
        env = h.account_refresh_environment(self.new)
        proc = self.root / 'proc/4242'
        database = self.root / 'database'
        mounted = proc / 'root' / str(h.DB)[1:]
        for folder in (proc / 'fd', database, mounted.parent):
            folder.mkdir(parents=True)
        (database / 'MANIFEST').write_bytes(b'\0' * 24 + bytes.fromhex(h.DB_ID) + b'\0' * 8)
        mounted.symlink_to(database)
        (proc / 'fd/7').symlink_to(database / 'MANIFEST')
        (proc / 'maps').write_text(f'7f0000000000-7f0000001000 r-xp {h.BASE}/kasumi-20261109/tools/kasumi-live.node\n')
        (proc / 'cwd').symlink_to(self.new.app / 'release')
        (proc / 'environ').write_bytes(self.encode(env))
        located = lambda *parts: self.root / 'proc' if parts == ('/proc',) else Path(*parts)
        with mock.patch.object(h, 'run', return_value='4242'), mock.patch.object(h, 'verified_runtime', return_value=self.new), \
                mock.patch.object(h, 'Path', side_effect=located):
            self.assertEqual(h.worker_identity(h.LIVE, database), 4242)
            (proc / 'environ').write_bytes(self.encode(h.account_refresh_environment(self.old)))
            with self.assertRaisesRegex(ValueError, 'active process data selection: ' + KEY):
                h.worker_identity(h.LIVE, database)
            (proc / 'environ').write_bytes(self.encode({**env, KEY: '1'}))
            with self.assertRaisesRegex(ValueError, 'active process data selection: ' + KEY):
                h.worker_identity(h.LIVE, database)
            (proc / 'environ').write_bytes(self.encode(env))
            (proc / 'cwd').unlink()
            (proc / 'cwd').symlink_to(self.old.app / 'release')
            with self.assertRaisesRegex(ValueError, 'unexpected writer executable root'):
                h.worker_identity(h.LIVE, database)

    def test_private_canary_keeps_the_layer_and_rewrites_only_the_two_ports(self):
        self.install()
        staged = self.drop.read_bytes()
        pin = 'b' * 64
        self.assertEqual(c.private_drop(self.new.drop_name, self.new, pin), staged)
        bridge = (BRIDGE / 'ops' / self.old.drop_name).read_bytes()
        (self.live / self.old.drop_name).write_bytes(bridge)
        self.assertEqual(c.private_drop(self.old.drop_name, self.new, pin), bridge)
        line = launcher_line(staged.decode())
        private = c.private_launch(self.new, pin).decode()
        expected = line.replace(' PORT=4039 ', ' PORT=4040 ').replace('_PORT=9469 ', '_PORT=9470 ')
        self.assertEqual(private, f'[Service]\nRestart=no\nBindPaths={c.pinpath(pin)}/canary/live:{h.DB}\nExecStart=\n{expected}\n')
        self.assertEqual(private.count(THRESHOLD + ' ' + NODE + ' '), 1)
        self.assertEqual(c.selection_receipt(self.new), {'runtimeDropSha256': self.new.drop_sha})
        self.assertTrue(c.matches_selection({'runtimeSha256': self.new.runtime_sha, 'runtimeDropSha256': self.new.drop_sha}, self.new))
        self.assertFalse(c.matches_selection({'runtimeSha256': self.old.runtime_sha, 'runtimeDropSha256': self.old.drop_sha}, self.new))


class StageHostTests(unittest.TestCase):
    """The inert staging script against a disposable replica of the host's bridge release."""

    def setUp(self):
        self.st = ExitStack()
        self.addCleanup(self.st.close)
        self.root = Path(self.st.enter_context(tempfile.TemporaryDirectory())).resolve()
        real_old, real_new = h.BRIDGE_RUNTIME, h.BACKLOG_RUNTIME
        self.old_app, self.new_app = stage_host.target(self.root, real_old.app), stage_host.target(self.root, real_new.app)
        self.inherited = {'package.json': b'package', 'yarn.lock': b'lock', 'dist/src/combined.js': b'entry',
                          'dist/src/graphql/schema.js': b'schema', 'dist/tests/fixtures/kept.json': b'{}'}
        parent_modules = {name: b'bridge ' + name.encode() for name in MODULES}
        self.modules = {name: b'backlog ' + name.encode() for name in MODULES}
        before = {'databaseId': h.DB_ID, 'permanentInode': 7, 'sourceCommit': assemble.SOURCE_BASE, 'schema': 'parent',
                  'files': {name: h.sha(data) for name, data in (self.inherited | parent_modules).items()}}
        raw = (json.dumps(before, indent=2, sort_keys=True) + '\n').encode()
        self.write(self.old_app / 'ops/runtime.json', raw)
        self.write(self.old_app / 'ops' / real_old.drop_name, (BRIDGE / 'ops' / real_old.drop_name).read_bytes())
        for name, data in (self.inherited | parent_modules).items():
            self.write(self.old_app / 'release' / name, data)
        self.deps = self.old_app.parent / 'runtime-141-20261115/release/node_modules'
        self.deps.mkdir(parents=True)
        (self.old_app / 'release/node_modules').symlink_to('../../runtime-141-20261115/release/node_modules')
        # The assembled stage a host receives, built by the generator from the same parent.
        self.source = self.root / 'checkout/stage'
        overlay = {name: h.sha(data) for name, data in self.modules.items()}
        runtime = assemble.inventory(before, h.sha(raw), overlay, assemble.SOURCE_BASE, assemble.SOURCE_COMMIT, 'f' * 64)
        staged = {'ops/runtime.json': runtime, 'ops/backlog.sha256': assemble.checksums(h.sha(runtime), overlay),
                  'ops/' + real_new.drop_name: (STAGE / 'ops' / real_new.drop_name).read_bytes(),
                  'evidence/build-parity.json': b'{"synthetic": true}\n',
                  **{'overlay/' + name: data for name, data in self.modules.items()}}
        for name, data in staged.items():
            self.write(self.source / name, data)
        self.old = replace(real_old, runtime_sha=h.sha(raw))
        self.new = replace(real_new, runtime_sha=h.sha(runtime), receipt_pins=(
            *real_old.receipt_pins, *((real_new.app / name, h.sha(staged[name])) for name in h.BACKLOG_STAGE_PINS)))
        self.st.enter_context(mock.patch.object(h, 'BRIDGE_RUNTIME', self.old))
        self.st.enter_context(mock.patch.object(h, 'BACKLOG_RUNTIME', self.new))
        self.files = len(self.inherited) + len(MODULES)

    def write(self, path, data):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)

    def snapshot(self, skip=None):
        """Every path below the replica with its type, mode and bytes, optionally without one subtree."""
        result = {}
        for folder, folders, names in os.walk(self.root):
            for path in (Path(folder) / name for name in [*folders, *names]):
                if skip is not None and (path == skip or path.is_relative_to(skip)):
                    continue
                info = path.lstat()
                # A directory's own modification time changes when the new stage appears beside its entries.
                result[str(path)] = (stat.S_IFMT(info.st_mode), stat.S_IMODE(info.st_mode), info.st_ino,
                                     None if stat.S_ISDIR(info.st_mode) else info.st_mtime_ns,
                                     os.readlink(path) if path.is_symlink() else path.read_bytes() if path.is_file() else None)
        return result

    def run_stage(self, **options):
        return stage_host.stage(self.root, self.source, None, **options)

    def test_stages_the_parent_release_with_exactly_the_two_modules_replaced(self):
        outside = self.snapshot()
        mask = os.umask(0o077)
        try:
            # Through the command line, as an unprivileged operator of a disposable replica.
            with mock.patch.object(stage_host.os, 'geteuid', return_value=1000), \
                    redirect_stdout(io.StringIO()) as printed:
                stage_host.main(['--root', str(self.root), '--stage', str(self.source)])
        finally:
            os.umask(mask)
        report = json.loads(printed.getvalue())
        new = self.new_app
        self.assertEqual((report['stage'], report['releaseFiles'], report['replaced']), (str(new), self.files, sorted(MODULES)))
        self.assertNotIn('unlistedCopied', report)
        self.assertEqual((report['created'], report['systemdTouched'], report['writerTouched']), (self.files + 4, False, False))
        self.assertEqual((report['runtimeSha256'], report['dropSha256']), (self.new.runtime_sha, self.new.drop_sha))
        for name, data in (self.inherited | self.modules).items():
            self.assertEqual((new / 'release' / name).read_bytes(), data, name)
        self.assertEqual({path.name for path in new.iterdir()}, {'release', 'ops', 'evidence'})
        self.assertEqual({path.name for path in (new / 'ops').iterdir()}, {'runtime.json', 'backlog.sha256', self.new.drop_name})
        for name in ('runtime.json', 'backlog.sha256', self.new.drop_name):
            self.assertEqual((new / 'ops' / name).read_bytes(), (self.source / 'ops' / name).read_bytes())
        self.assertEqual((new / 'evidence/build-parity.json').read_bytes(), b'{"synthetic": true}\n')
        # The same dependency selection as the parent, whatever chain of links the parent uses.
        self.assertTrue((new / 'release/node_modules').is_symlink())
        self.assertEqual((new / 'release/node_modules').resolve(), (self.old_app / 'release/node_modules').resolve())
        self.assertEqual((new / 'release/node_modules').resolve(), self.deps)
        # 0750 directories and 0640 files, although the operator's umask was 077.
        modes = {str(path.relative_to(new)): stat.S_IMODE(path.lstat().st_mode)
                 for folder, folders, names in os.walk(new) for path in (Path(folder) / name for name in [*folders, *names])
                 if not path.is_symlink()}
        self.assertEqual(stat.S_IMODE(new.stat().st_mode), 0o750)
        self.assertEqual({mode for name, mode in modes.items() if (new / name).is_dir()}, {0o750})
        self.assertEqual({mode for name, mode in modes.items() if (new / name).is_file()}, {0o640})
        self.assertIn('release/dist/src/worker', modes)
        # Nothing outside the new stage changed: not the parent release, not its links, nothing else.
        self.assertEqual(self.snapshot(skip=new), outside)
        # A rerun creates nothing and leaves every inode in place.
        before = self.snapshot()
        self.assertEqual(self.run_stage()['created'], 0)
        self.assertEqual(self.snapshot(), before)

    def test_staged_tree_passes_the_controller_release_check(self):
        self.run_stage()
        # The same profiles at the replica's paths, with the launchers the two drop-ins would have there.
        moved = lambda path: stage_host.target(self.root, path)
        old = replace(self.old, app=self.old_app)
        new = replace(self.new, app=self.new_app, receipt_pins=(
            *old.receipt_pins, *((moved(path), pin) for path, pin in self.new.receipt_pins[len(old.receipt_pins):])))
        relocate = lambda text: [token.replace(str(h.BASE), str(moved(h.BASE))) for token in shlex.split(launcher_line(text))]
        tokens = {old.drop_name: relocate((self.old_app / 'ops' / old.drop_name).read_text()),
                  new.drop_name: relocate((self.new_app / 'ops' / new.drop_name).read_text())}
        with mock.patch.object(h, 'trusted'), mock.patch.object(h, 'launcher_tokens', side_effect=lambda layer: list(tokens[layer.drop_name])):
            h.verify_backlog_release(old, new)
            h.verify_pins([(new.app / 'ops' / name, pin) for name, pin in
                           ((Path(key).name, dict(new.receipt_pins)[new.app / key]) for key in h.BACKLOG_STAGE_PINS)], limit=1 << 20)
            (self.new_app / 'release' / MODULES[1]).write_bytes(b'bridge ' + MODULES[1].encode())
            with self.assertRaisesRegex(ValueError, 'unexpected runtime file'):
                h.verify_backlog_release(old, new)

    def test_a_looser_umask_does_not_widen_the_modes(self):
        mask = os.umask(0o000)
        try:
            self.run_stage()
        finally:
            os.umask(mask)
        found = {stat.S_IMODE(path.lstat().st_mode) for folder, folders, names in os.walk(self.new_app)
                 for path in (Path(folder) / name for name in [*folders, *names]) if not path.is_symlink()}
        self.assertEqual(found, {0o750, 0o640})

    def test_existing_different_bytes_are_never_replaced(self):
        self.run_stage()
        for name in ('release/package.json', 'release/' + MODULES[1], 'ops/runtime.json', 'ops/' + self.new.drop_name,
                     'evidence/build-parity.json'):
            path = self.new_app / name
            original = path.read_bytes()
            path.write_bytes(b'another operator')
            with self.subTest(name), self.assertRaisesRegex(ValueError, 'refusing to replace existing file'):
                self.run_stage()
            self.assertEqual(path.read_bytes(), b'another operator')
            path.write_bytes(original)
        self.assertEqual(self.run_stage()['created'], 0)
        extra = self.new_app / 'release/dist/src/unknown.js'
        extra.write_bytes(b'unknown')
        with self.assertRaisesRegex(ValueError, 'unexpected entry in the staged release'):
            self.run_stage()
        self.assertEqual(extra.read_bytes(), b'unknown')
        extra.unlink()
        link = self.new_app / 'release/node_modules'
        link.unlink()
        link.symlink_to(self.root)
        with self.assertRaisesRegex(ValueError, 'staged dependency selection differs'):
            self.run_stage()
        self.assertEqual(link.resolve(), self.root)

    def test_refuses_a_parent_or_stage_that_is_not_the_pinned_one(self):
        def absent(reason, **options):
            with self.assertRaisesRegex(ValueError, reason):
                self.run_stage(**options)
            self.assertFalse(self.new_app.exists(), reason)
        schema = self.old_app / 'release/dist/src/graphql/schema.js'
        schema.write_bytes(b'tampered')
        absent('bridge release file differs')
        schema.unlink()
        absent('bridge release differs from its inventory')
        schema.write_bytes(self.inherited['dist/src/graphql/schema.js'])
        (self.old_app / 'release/dist/src/linked.js').symlink_to(schema)
        absent('bridge release differs from its inventory')
        (self.old_app / 'release/dist/src/linked.js').unlink()
        unlisted = self.old_app / 'release/notes.txt'
        unlisted.write_bytes(b'not in the inventory')
        absent('files outside its inventory')
        # Staging never copies an unlisted file: the controller would refuse a release tree beyond its inventory.
        with self.assertRaises(TypeError):
            self.run_stage(allow_unlisted=True)
        self.assertFalse((self.new_app / 'release/notes.txt').exists())

    def test_refuses_staged_files_the_controller_does_not_pin(self):
        def absent(reason):
            with self.assertRaisesRegex(ValueError, reason):
                self.run_stage()
            self.assertFalse(self.new_app.exists(), reason)
        module = self.source / 'overlay' / MODULES[0]
        module.write_bytes(b'rebuilt differently')
        absent('staged module differs from the inventory')
        module.write_bytes(self.modules[MODULES[0]])
        for name in ('runtime.json', 'backlog.sha256', self.new.drop_name):
            path = self.source / 'ops' / name
            original = path.read_bytes()
            path.write_bytes(original + b'\n')
            absent('staged file differs from the controller pin')
            path.write_bytes(original)
        with mock.patch.object(h, 'BRIDGE_RUNTIME', replace(self.old, runtime_sha='f' * 64)):
            absent('unexpected bridge release on this host')
        drop = self.old_app / 'ops' / self.old.drop_name
        drop.write_bytes(drop.read_bytes().replace(b'PORT=4039', b'PORT=4043'))
        absent('unexpected bridge release on this host')

    def test_ownership_needs_root_and_production_needs_root(self):
        with mock.patch.object(stage_host.os, 'geteuid', return_value=1000), self.assertRaisesRegex(ValueError, 'run as root'):
            stage_host.main([])
        self.assertFalse(self.new_app.exists())
        # As root the script requests root:<group> for every entry and then reads the owner back.
        with mock.patch.object(stage_host.os, 'chown') as chown, mock.patch.object(stage_host.os, 'fchown') as fchown, \
                self.assertRaisesRegex(ValueError, 'unexpected mode or owner'):
            stage_host.stage(self.root, self.source, 4321)
        self.assertEqual({call.args[1:] for call in [*chown.call_args_list, *fchown.call_args_list]}, {(0, 4321)})
        self.assertEqual(fchown.call_count, self.files + 4)
        self.assertIn(mock.call(self.new_app / 'release/node_modules', 0, 4321, follow_symlinks=False), chown.call_args_list)


if __name__ == '__main__':
    unittest.main()
