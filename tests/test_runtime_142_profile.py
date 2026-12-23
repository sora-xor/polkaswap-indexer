"""Verify the shipped spec-142 controller profile against its staged artifacts."""
import hashlib
import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'ops/campaign-prefix'))
import host


class Runtime142Tests(unittest.TestCase):
    stage = ROOT / 'ops/runtime-142/stage'

    def test_release_preserves_the_running_decoder_and_all_staged_pins(self):
        old, current = host.UPGRADE_RUNTIME, host.WITNESS_RUNTIME
        self.assertEqual(host.incoming_chain(current)[:-1], host.incoming_chain(old))
        self.assertEqual((current.app, current.runtime_sha), (old.app, old.runtime_sha))
        for name, pin in host.WITNESS_STAGE_PINS.items():
            self.assertEqual(hashlib.sha256((self.stage / name).read_bytes()).hexdigest(), pin, name)
        self.assertTrue(set(old.receipt_pins).issubset(current.receipt_pins))
        self.assertEqual(current.incoming_verifier_sha, host.WITNESS_STAGE_PINS['ops/verify_112.py'])

    def test_witness_cannot_rewrite_an_earlier_boundary(self):
        old = json.loads((ROOT / 'tests/fixtures/runtime-141/runtime-upgrades.json').read_text())
        current = json.loads((self.stage / 'inputs' / host.WITNESS_PIN / 'runtime-upgrades.json').read_text())
        with patch.object(host, 'verify_upgrade_document') as validate:
            host.verify_appended_witness(old, current, 'policy')
            validate.assert_called_once_with(current, 'policy')
            current['upgrades'][0]['enactmentBlock'] -= 1
            with self.assertRaisesRegex(ValueError, 'witness history changed'):
                host.verify_appended_witness(old, current, 'policy')

    def test_new_launcher_changes_only_the_witness(self):
        current = host.WITNESS_RUNTIME
        line = next(line for line in (self.stage / 'ops' / current.drop_name).read_text().splitlines()
                    if line.startswith('ExecStart=/usr/bin/env '))
        before = line.replace(str(current.upgrades.file), str(host.UPGRADE_RUNTIME.upgrades.file)).replace(
            host.WITNESS_PIN, host.UPGRADE_PIN).split()
        with patch.object(host, 'launcher_tokens', side_effect=[before.copy(), line.split()]):
            host.verify_witness_launch(host.UPGRADE_RUNTIME, current)
        with patch.object(host, 'launcher_tokens', side_effect=[before.copy(), line.replace('PORT=4039', 'PORT=4000').split()]):
            with self.assertRaisesRegex(ValueError, 'protected input'):
                host.verify_witness_launch(host.UPGRADE_RUNTIME, current)
