"""Ensure the Bridge History release preserves the prior runtime and all unrelated writer inputs."""
from dataclasses import replace
from pathlib import Path
import json
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'ops/campaign-prefix'))
import host as h


class BridgeProfileTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        base = Path(work.name)
        app, prior, deps = base / 'new', base / 'old', base / 'dependencies'
        deps.mkdir()
        for path in (app, prior):
            (path / 'ops').mkdir(parents=True)
            (path / 'release').mkdir()
            (path / 'release/node_modules').symlink_to(deps)
        self.old = replace(h.WITNESS_RUNTIME, app=prior)
        old_files = {'package.json': h.sha(b'package'), 'dist/src/worker.js': h.sha(b'old')}
        old_manifest = {'databaseId': 'original', 'permanentInode': 42, 'files': old_files}
        (prior / 'ops/runtime.json').write_text(json.dumps(old_manifest))
        repair = app / 'inputs' / ('a' * 64) / 'bridge-history.json'
        self.new = replace(self.old, app=app, bridge_repair=(repair, 'a' * 64), receipt_pins=((repair, 'a' * 64),))
        self.manifest = dict(old_manifest, previousRuntimeSha256=self.old.runtime_sha,
                             files=old_files | {'dist/src/worker.js': h.sha(b'new')},
                             overlay={'dist/src/worker.js': h.sha(b'new')})
        (app / 'release/dist/src').mkdir(parents=True)
        (app / 'release/dist/src/worker.js').write_bytes(b'new')
        (app / 'release/package.json').write_bytes(b'package')
        self.before = ['ExecStart=/usr/bin/env', '--chdir=' + str(prior/'release'), 'PORT=4039',
                       '/opt/node-v24.22.2-linux-x64/bin/node', str(prior/'release/dist/src/combined.js')]
        self.after = ['ExecStart=/usr/bin/env', '--chdir=' + str(app/'release'), 'PORT=4039',
                      'ETH_BRIDGE_HISTORY_REPAIR_FILE=' + str(repair), 'ETH_BRIDGE_HISTORY_REPAIR_SHA256=' + 'a'*64,
                      '/opt/node-v24.22.2-linux-x64/bin/node', str(app/'release/dist/src/combined.js')]

    def verify(self):
        (self.new.app / 'ops/runtime.json').write_text(json.dumps(self.manifest))
        with patch.object(h, 'trusted'), patch.object(h, 'launcher_tokens', side_effect=[self.before.copy(), self.after]):
            h.verify_bridge_release(self.old, self.new)

    def test_only_the_bridge_artifacts_change(self):
        self.verify()
        self.after[2] = 'PORT=4043'
        with self.assertRaisesRegex(ValueError, 'protected input'):
            self.verify()

    def test_cannot_drop_an_inherited_file(self):
        del self.manifest['files']['package.json']
        with self.assertRaisesRegex(ValueError, 'inventory differs'):
            self.verify()
