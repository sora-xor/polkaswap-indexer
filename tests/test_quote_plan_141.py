"""Unit tests for the re-issued spec-141 acceptance chain (ops/quote-plan-141/stage).

The chain is #112 -> #111 -> #109 -> quote checker. Every file pins its successor by path and SHA-256, so a
stale pin would only show up on the production host; these tests prove the pins, the plan selection by the
observed runtime and that no re-issued verifier writes into the original, separately pinned stages.
"""
import importlib.util
import json
import re
import sys
import unittest
from decimal import Decimal, localcontext
from pathlib import Path
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'ops/campaign-prefix'))
import host as h  # noqa: E402

STAGE = ROOT / 'ops/quote-plan-141/stage'
OPS = STAGE / 'ops'
ORIGINAL = ROOT / 'tests/fixtures/quote-plan-141/quote-oracle-138.json'
CODE_138 = '0x5585b306f87edbeeb7329f52ca23d709ad6f9d6bd10bb9c5a07de5a8a63a7bf3'
CODE_141 = '0xca5328a1ad765f11685ef29312535ea5fa49dcfef028038fd61fa48d08deaef6'
TINY = '0x00378f1c907c65cfacf46574ec5285e91fc3ef80276f730cffc8d6f66bf5229f'
FTT = '0x00019977e20516b9f7112cd8cfef1a5be2e5344d2ef1aa5bc92bbb503e81146e'
XOR = '0x0200000000000000000000000000000000000000000000000000000000000000'
DAI = '0x0200060000000000000000000000000000000000000000000000000000000000'
KUSD = '0x02000c0000000000000000000000000000000000000000000000000000000000'
XSTUSD = '0x0200080000000000000000000000000000000000000000000000000000000000'


def checker():
    """Load the re-issued quote checker without running any host I/O (it reads only when called)."""
    spec = importlib.util.spec_from_file_location('reissued_full_before_campaign', OPS / 'full_before_campaign.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def pinned(source, pattern):
    match = re.search(pattern, source)
    if match is None:
        raise AssertionError('missing pin ' + pattern)
    return match.group(1)


class ReissuedChainPinTests(unittest.TestCase):
    """Each re-issued verifier pins its re-issued successor; every other pin stays the original's."""

    def source(self, name):
        return (OPS / name).read_text()

    def test_each_verifier_pins_its_reissued_successor(self):
        top = self.source('verify_112.py')
        self.assertEqual(pinned(top, r"bind\(QUOTE_OPS/'verify_111\.py','([0-9a-f]{64})'\)"),
                         h.sha((OPS / 'verify_111.py').read_bytes()))
        days = self.source('verify_111.py')
        self.assertEqual(pinned(days, r"base/'quote-plan-141-20261116/ops/private-109\.py','([0-9a-f]{64})'"),
                         h.sha((OPS / 'private-109.py').read_bytes()))
        scopes = self.source('private-109.py')
        self.assertEqual(pinned(scopes, r"module\('full_before_campaign','([0-9a-f]{64})',quotes\)"),
                         h.sha((OPS / 'full_before_campaign.py').read_bytes()))
        plans = checker().QUOTE_PLANS
        self.assertEqual(plans, ((h.ORIGINAL_QUOTE_PLAN, h.ORIGINAL_QUOTE_PIN), (h.QUOTE_PLAN.file, h.QUOTE_PIN)))
        self.assertEqual(h.sha(ORIGINAL.read_bytes()), h.ORIGINAL_QUOTE_PIN)
        self.assertEqual(h.sha((STAGE / 'inputs' / h.QUOTE_PIN / 'quote-oracle.json').read_bytes()), h.QUOTE_PIN)
        self.assertEqual(h.sha((OPS / 'verify_112.py').read_bytes()), h.QUOTE_VERIFIER[1])

    def test_every_other_pin_is_the_admitted_original(self):
        creation = dict(h.CREATION_RUNTIME.receipt_pins)
        counters = dict(h.COUNTER_EXTENSION_RUNTIME.receipt_pins)
        top = self.source('verify_112.py')
        self.assertEqual(pinned(top, r"!='([0-9a-f]{64})':\n    raise ValueError\('creation bounds changed'\)"),
                         creation[h.BASE / 'account-creations-20261111/ops/creation_bound.py'])
        for name in ('bound.py', 'archive_superset.py'):
            self.assertEqual(pinned(top, r"\('" + re.escape(name) + r"','([0-9a-f]{64})'\)"),
                             counters[h.COUNTER_EXTENSION_APP / 'ops' / name])
        self.assertEqual(pinned(top, r"verify_incoming\.py';bind\(path,'([0-9a-f]{64})'\)"), h.INCOMING_RUNTIME.incoming_verifier_sha)
        days = self.source('verify_111.py')
        self.assertEqual(pinned(days, r"verify_incoming\.py','([0-9a-f]{64})'\)"), h.INCOMING_RUNTIME.incoming_verifier_sha)
        self.assertIn("Path('/srv/services/pi-stats-recovery-20261107/verified-network-day-extension-20261110/ops')", days)
        scopes = self.source('private-109.py')
        self.assertEqual(pinned(scopes, r"module\('verify_scopes','([0-9a-f]{64})'\)"), h.COMPLETE_RUNTIME.incoming_verifier_sha)

    def test_reissued_verifiers_never_write_into_pinned_stages(self):
        for name in ('verify_112.py', 'verify_111.py', 'private-109.py', 'full_before_campaign.py'):
            text = self.source(name)
            with self.subTest(name):
                self.assertNotIn('record(', text)
                self.assertNotIn('private-acceptance.json', text)
                self.assertNotIn('write_bytes', text)


class ReviewedPlanSelectionTests(unittest.TestCase):
    """The checker selects the reviewed plan of the runtime it observes and refuses any other runtime."""

    def setUp(self):
        self.tmp = Path(self.enterContext(TemporaryDirectory()))
        self.fbc = checker()

    def write(self, name, plan):
        path = self.tmp / name
        path.write_bytes((json.dumps(plan, indent=2) + '\n').encode())
        return path, h.sha(path.read_bytes())

    def test_real_plans_differ_only_in_their_runtime_binding(self):
        self.fbc.QUOTE_PLANS = ((ORIGINAL, h.ORIGINAL_QUOTE_PIN),
                                (STAGE / 'inputs' / h.QUOTE_PIN / 'quote-oracle.json', h.QUOTE_PIN))
        reviewed = self.fbc.reviewed_quote_plans()
        self.assertEqual({code: pin for code, (pin, _) in reviewed.items()},
                         {CODE_138: h.ORIGINAL_QUOTE_PIN, CODE_141: h.QUOTE_PIN})
        old, new = reviewed[CODE_138][1], reviewed[CODE_141][1]
        self.assertEqual({k for k in old if old[k] != new[k]}, {'height', 'block', 'codeHash'})

    def test_reviewed_plans_must_share_storage_and_runtime(self):
        plan = json.loads(ORIGINAL.read_bytes())
        first = self.write('first.json', plan)
        for label, other, message in [
                ('different storage', {**plan, 'codeHash': CODE_141, 'pools': plan['pools'][:1]}, 'sample different storage'),
                ('same runtime twice', {**plan, 'height': plan['height'] + 1}, 'duplicate quote witness runtime')]:
            self.fbc.QUOTE_PLANS = (first, self.write(label + '.json', other))
            with self.subTest(label), self.assertRaisesRegex(RuntimeError, message):
                self.fbc.reviewed_quote_plans()
        self.fbc.QUOTE_PLANS = ((first[0], 'f' * 64),)
        with self.assertRaisesRegex(RuntimeError, 'pin differs'):
            self.fbc.reviewed_quote_plans()

    def synthetic(self, core, stream, codes):
        """A minimal market whose API matches the chain exactly; `codes` maps each read height to its `:code`."""
        storage = {
            'pathKeys': {TINY: [{'base': XSTUSD, 'target': TINY, 'key': 'reserve-xstusd-tiny'}],
                         XOR: [{'base': XOR, 'target': DAI, 'key': 'reserve-xor-dai'}]},
            'metadata': {a: {'key': 'meta-' + a, 'digest': 'digest-' + a, 'precision': 18} for a in (TINY, FTT, XOR, DAI, KUSD, XSTUSD)},
            'pools': [{'base': XOR, 'target': FTT, 'key': 'reserve-xor-ftt'}, {'base': XOR, 'target': KUSD, 'key': 'reserve-xor-kusd'}],
            'books': [{'id': '3-' + XOR + '-' + KUSD, 'bidPrefix': '0x' + '11' * 64, 'askPrefix': '0x' + '22' * 64}]}
        old = self.write('old.json', {'height': 1, 'block': '0x' + '01' * 32, 'codeHash': CODE_138, **storage})
        new = self.write('new.json', {'height': 2, 'block': '0x' + '02' * 32, 'codeHash': CODE_141, **storage})
        self.fbc.QUOTE_PLANS = (old, new)
        e18 = 10 ** 18
        reserves = {'reserve-xstusd-tiny': (200 * e18, 200 * 10 ** 27), 'reserve-xor-dai': (100 * e18, 500 * e18),
                    'reserve-xor-ftt': (100 * e18, 1000 * e18), 'reserve-xor-kusd': (10 * e18, 50 * e18)}
        marks = {KUSD: Decimal(1), XSTUSD: Decimal(1), DAI: Decimal(1), TINY: Decimal('1E-9'), XOR: Decimal(5)}
        block = lambda height: '0x%064x' % height

        def rpc(method, params):
            if method == 'chain_getBlockHash':
                return block(params[0])
            if method == 'state_getStorageHash':
                return codes[int(params[1], 16)] if params[0] == '0x3a636f6465' else 'digest-' + params[0][5:]
            if method == 'state_getStorage':
                base, target = reserves[params[0]]
                return '0x' + (base.to_bytes(16, 'little') + target.to_bytes(16, 'little')).hex()
            if method == 'state_getKeysPaged':
                return []
            raise AssertionError(method)

        def pool(base, target, key):
            ra, rb = reserves[key]
            with localcontext() as context:
                context.prec = 120
                value = None if target == FTT else ra * marks[base] / e18 + rb * marks[target] / e18
            return {'id': base + '-' + target, 'baseAssetReserves': str(ra), 'targetAssetReserves': str(rb),
                    'priceUSD': str(marks.get(target, 0)), 'priceUSDExact': None if target == FTT else str(marks[target]),
                    'liquidityUSDExact': None if value is None else str(value)}

        assets = [{'id': a, 'priceUSD': str(m), 'priceUSDExact': str(m), 'liquidity': '1'} for a, m in marks.items()]
        assets.append({'id': FTT, 'priceUSD': '0', 'priceUSDExact': None, 'liquidity': '5'})
        exact = {a: str(m) for a, m in marks.items()}
        data = {'indexerCapabilities': {'indexedBlock': max(core, stream), 'indexedBlockHash': block(max(core, stream)), 'coreViewsReady': True},
                'updatesStream': {'block': stream, 'data': json.dumps({**exact, FTT: '0'}), 'pricesExact': exact},
                'assets': {'nodes': assets},
                'poolXYKs': {'nodes': [pool(XSTUSD, TINY, 'reserve-xstusd-tiny'), pool(XOR, DAI, 'reserve-xor-dai'),
                                       pool(XOR, FTT, 'reserve-xor-ftt'), pool(XOR, KUSD, 'reserve-xor-kusd')]},
                'orderBooks': {'nodes': [{'id': '3-' + XOR + '-' + KUSD, 'status': 'Trade', 'price': None, 'priceExact': None,
                                          'updatedAtBlock': core, 'lastDeals': '[]'}]}}
        self.fbc.rpc = rpc
        self.fbc.gql = lambda endpoint, query: {'data': data}
        return old[1], new[1]

    def test_both_reads_on_the_upgraded_runtime_use_its_plan(self):
        _, new = self.synthetic(100, 100, {100: CODE_141})
        result = self.fbc.verified_prices(4039, 60)
        self.assertEqual(result['quotePlans'], {'core': new, 'priceStream': new})
        self.assertEqual((result['coreBlock'], result['priceStreamBlock']), (100, 100))
        self.assertEqual(Decimal(result['assetQuotes'][TINY]), Decimal('1E-9'))

    def test_reads_on_either_side_of_the_upgrade_use_their_own_plans(self):
        old, new = self.synthetic(101, 99, {101: CODE_141, 99: CODE_138})
        self.assertEqual(self.fbc.verified_prices(4039, 60)['quotePlans'], {'core': new, 'priceStream': old})

    def test_an_unreviewed_runtime_is_refused(self):
        self.synthetic(100, 100, {100: '0x' + 'ee' * 32})
        with self.assertRaisesRegex(RuntimeError, 'unexpected runtime for quote witness'):
            self.fbc.verified_prices(4039, 60)


if __name__ == '__main__':
    unittest.main()
