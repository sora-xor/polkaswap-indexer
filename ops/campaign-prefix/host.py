"""Pinned Pi 104 runtime, namespace, storage and nginx operations for data-only rollouts."""
from dataclasses import dataclass, fields as dataclass_fields, replace
import hashlib
import json
import os
import re
import shlex
import stat
import subprocess
import tempfile
from pathlib import Path

BASE = Path('/srv/services/pi-stats-recovery-20261107')
APP = BASE / 'historical-tonswap-20261109'
STATE = BASE / 'campaign-admission-v1'
CODE = STATE / 'release'
STAGES = STATE / 'stages'
LIVE = 'pi-canonical-stats-live.service'
CANARY = 'pi-campaign-data-canary.service'
HOLD = 'pi-canonical-hold.service'
UNITS = Path('/etc/systemd/system')
LIVE_DIR = UNITS / (LIVE + '.d')
VOLATILE = Path('/run/systemd/system')
DATA_OVERRIDE = 'zz-105-tonswap-campaign-data.conf'
DB = BASE / 'kasumi-20261109/data/live'
DB_ID = '928d76efeca14250869ae22c31854c11'
BASELINE = BASE / 'campaign-proof-27720478-27728669-20261109'
BASELINE_SHA = '1b5d65a120f725904c710976ee872cd7da13c08c862b4fe6d99caa99527c2732'
BASELINE_UNIT = 'zz-104-historical-tonswap.conf'
RUNTIME = '541fab92d870e4619825a3dc6f886ed14df2928fcba0432a1e8df603b2451678'
DROP_PINS = {
    '90-calendar.conf':'695b800ea834a038abacdd38446dde249e2f731049de752063a38c379fcfb4a5',
    '95-kasumi.conf':'1a7a2643bc5f4ecc97047bda472da4cf0c456e67426a02c06ab6e6e3312a28cb',
    '96-public-burn.conf':'b7d1583d2eaa0a20a1af175d75f0075e7bbd5922c86b1f1fb78ca9a71a1b75d0',
    '97-data-integrity.conf':'24c51ae7d21754ded796b4b364df62330a09fdb16028764d32bdc64710914358',
    '98-history-staking.conf':'9dca383f2c014f9a714420812183037f9cb939220ecebcc2e043bd265a367870',
    '99-activity-coverage.conf':'4e2825cb7ce344ef0aa1e89e81f283bccdd275a07a4663ab879366da055df9d4',
    'zz-100-wire-suffix.conf':'c95f8e2211b16ec195375902d6a0deea7dbc0415822dc44495ba1c6f137da6e0',
    'zz-101-closed-vaults.conf':'cd2595f18686d6fc8f0d826a6d5fe5551c05bd241095050c4bc847c807ec84cc',
    'zz-102-current-quotes.conf':'d6cacc06a66332158bb5421f9996d701cbada51badc81fb2719d1afd257b4095',
    'zz-103-backed-books.conf':'4977947aa19c1938e9505c92a9d5e3867d92f05d4f3286bfe201288e49e5e79d',
    BASELINE_UNIT:'21e14d7ddfba2bba012635fbdb7157bb39fcc782dc9cf6c5a0b3fea046181cd9',
}
BASE_UNIT_PIN = '92f2fc5abec59a9dfb88d1191cba70536640e19ebd14f33650d57e337a22adb7'
NATIVE_PIN = 'd0693e3136d627f9286e8312dc14cfad6fb6ab56c055150682f8a538c86cd36f'
VERIFY_API_PIN = 'f0faa01ccabda9c565cb8d25832440cef9ae629e8f1ecd8f0376a6c7437de030'
@dataclass(frozen=True)
class CompleteEvidence:
    stage: Path
    incoming_file: Path
    burn_file: Path
    checker_sha: str


@dataclass(frozen=True)
class ArchivedCounters:
    """Counter source and its independent, combined application verifier."""
    file: Path
    sha256: str
    extension_stage: Path | None = None


@dataclass(frozen=True)
class AccountCreations:
    """Complete canonical event prefix, independently reopened before admission."""
    file: Path
    sha256: str


@dataclass(frozen=True)
class RuntimeUpgrades:
    """Reviewed on-chain runtime upgrades appended after the admitted policy's open-ended witness."""
    file: Path
    sha256: str


@dataclass(frozen=True)
class QuotePlan:
    """Price-quote storage plan the inherited acceptance uses for the newest reviewed runtime, and its review."""
    file: Path
    sha256: str
    review: Path
    review_sha256: str


@dataclass(frozen=True)
class Runtime:
    app: Path
    drop_name: str
    runtime_sha: str
    drop_sha: str
    receipt_pins: tuple[tuple[Path, str], ...] = ()
    incoming_verifier: Path | None = None
    incoming_verifier_sha: str | None = None
    incoming_manifest_sha: str | None = None
    earlier_account_sha: str | None = None
    account_stage: Path | None = None
    complete: CompleteEvidence | None = None
    counters: ArchivedCounters | None = None
    creations: AccountCreations | None = None
    upgrades: RuntimeUpgrades | None = None
    quotes: QuotePlan | None = None
    bridge_repair: tuple[Path, str] | None = None


INCOMING_APP = BASE / 'verified-incoming-bridge-20261109'
INCOMING_PIN = '433f1b3250bae7282ac6bcda2823aad65c17fd8802aac378eb4fed4d88ec9f12'
INCOMING_INPUT = INCOMING_APP / 'inputs' / INCOMING_PIN
INCOMING_RUNTIME = Runtime(
    INCOMING_APP, 'zz-106-verified-incoming.conf',
    'eb03f44004657e06a154564e8fbc2adacb929d551d32cc42578788c8a97f93d4',
    '79a93356c2f030a4789edbe2cb722e76dfad47249c55ad644f3ba564a70f9072',
    ((INCOMING_INPUT / 'manifest.json', INCOMING_PIN),
     (INCOMING_INPUT / 'source.json', '70db8beb37040c448ef79dbc8a535266ded5fe7429b437a9f743a1fe39106f66'),
     (INCOMING_APP / 'ops/private-incoming.json', '7d1a10862c87243f011d0e098d85ab1cc9106397116d50749ea338ec9102ea27'),
     (INCOMING_APP / 'ops/preflight.py', 'a1b44144cc07e87c68788a15e9470d6738849d8a08fd4f196d58e29ba6f2944a'),
     (INCOMING_APP / 'ops/bridge-baseline.json', 'b3d48c6b2935ed2c17b037b8928ce595d72d9a03e797c96759b818ab9f128c13'),
     (INCOMING_APP / 'ops/incoming.env', 'b0908acb79c18878b63f4b06bc44a9748bfaf8943c6fc35f2518ad5875a58e85')),
    INCOMING_APP / 'ops/verify_incoming.py', '270d73db6e5b38ae4eef2219a007ae712fa2cb6e9a3f90d68b88a583b154a939',
    INCOMING_PIN,
)
EXTENDED_APP = BASE / 'incoming-bridge-extension-20261110'
EXTENDED_PIN = '2dd89907868b73f36a77d22db4b60fb96b70b8675c4dc80de7a5ab15059f2c8b'
EXTENDED_INPUT = INCOMING_APP / 'inputs' / EXTENDED_PIN
EXTENDED_RUNTIME = Runtime(
    EXTENDED_APP, 'zz-107-extended-incoming.conf',
    '1b037eb5e8b9cf219c03fac8e2585068d3b96a228de57e2e509b09ec05327f77',
    'a4e099eb545bf9ebf36ef2926b8bbe650e5115c126e82f49be2043ddab612734',
    ((EXTENDED_INPUT / 'manifest.json', EXTENDED_PIN),
     (EXTENDED_INPUT / 'source.json', '504080e3088bf723275aad7c9912b71117939c507ad14e3e13c3e7c72bfeca5c'),
     (EXTENDED_INPUT / 'sparse.json', '22a744a4de5110e122f26e69f57bc9cee7227d13e18761ca22baff6d9ec60f9c'),
     (EXTENDED_APP / 'ops/campaign-acceptance.json', 'deb5c4bcfc4fea18a0b5806788809ca16087347b9c41eabaf78e0b12d266976f'),
     (EXTENDED_APP / 'ops/preflight.py', '9830f8cfa0aa127ba96bb4c00f4c3d369a2420342674891ee707d8cc1fe7568c'),
     (EXTENDED_APP / 'ops/preflight.sha256', '350c2196926fdac0ab39ab925cc58708285addc311693b0bcaa2d69162a69a18'),
     (EXTENDED_APP / 'ops/previous-responses.json', '857c9db8e6ab5d13e44b79ed7d177d036dad470c93e38c327c7fe733d147a356'),
     (EXTENDED_APP / 'ops/incoming.env', '201e9145c9a3be54b1f956690136554c4748c6f4e698e7bf52214735a0c38f4e')),
    EXTENDED_APP / 'ops/verify_extended.py', '10ca5ce7d9bbc18855c042ce593d306959b4e7905dd0cd71b8613d922d5578b1',
    EXTENDED_PIN,
)


PARTICIPATION_APP = BASE / 'earlier-account-participation-20261110'
PARTICIPATION_PIN = 'b413d7d2ff7e51e5733a2255fa34466796da137d52cf303bfc700e060175c3b6'
PARTICIPATION_RUNTIME = Runtime(
    PARTICIPATION_APP, 'zz-108-earlier-accounts.conf',
    '89a8f123582371f1c233b80f172ff79dd39b8e878373f244af9b6ac55e8585a7',
    '8ebb61a4a52c6357aa899a4e365aa5994da9f1bd2b193e60c2599a7e362ac645',
    ((EXTENDED_INPUT / 'manifest.json', EXTENDED_PIN),
     (PARTICIPATION_APP / 'inputs' / PARTICIPATION_PIN / 'manifest.json', PARTICIPATION_PIN),
     (PARTICIPATION_APP / 'ops/campaign-acceptance.json', 'd9bd88b3382a5d625d77b549bb860d3dd9806fc16e83c290d7cf572abafad15a'),
     (PARTICIPATION_APP / 'ops/preflight.py', '1102d494fd5f968e1712c00d83862fc100d9c13f8bd4cb6590944b24e098066b'),
     (PARTICIPATION_APP / 'ops/preflight.sha256', '2d06697f8f0029dbaa47704c0d470bf092b7126ebae0bf3ce17d4b119da118ee'),
     (PARTICIPATION_APP / 'ops/earlier.env', '750eaeb9bc97fc286c7bb5cd51763a2082ebb969f623d5002ebadf559d4abb57'),
     (PARTICIPATION_APP / 'ops/verify_combined.py', 'ceebd578df56ded75a896cede5050a5fc46127666fe069d4795b5c3a3776e5e2'),
     (PARTICIPATION_APP / 'ops/verify_earlier.py', '98b03617cc39f660ed46133569174c6cc030bf6036dda507f04538404147d71e'),
     (PARTICIPATION_APP / 'ops/active-control-acceptance.json', '6fb8cdb9fd0fddd2fa37c1aa523747153e7a9aa7da5fdadc1dcc50bfbd2f7270')),
    PARTICIPATION_APP / 'ops/verify_both.py', '0e47c0f23121d0198151f4fd4d5885300eef89ae6457acd1556d20b24b4af99e',
    EXTENDED_PIN, PARTICIPATION_PIN,
)


ACCOUNT_REFRESH_APP = BASE / 'current-signer-evidence-20261110'
ACCOUNT_REFRESH_PIN = '6460428d318d7cdf8c97ae2859f8091826426364ded72068414a57adcd80c139'
ACCOUNT_REFRESH_INPUT = ACCOUNT_REFRESH_APP / 'inputs' / ACCOUNT_REFRESH_PIN
INTERMEDIATE_ACCOUNT_PIN = 'ec73c93911145e621db5436b96e00eea9670a5d59127cd712700bbd4c40e6df9'
ACCOUNT_REFRESH_RUNTIME = Runtime(
    PARTICIPATION_APP, 'zz-108a-current-participation.conf', PARTICIPATION_RUNTIME.runtime_sha,
    'f25739f9ba7af84d843ce3e3b0d7d9b886e2e4c869d97a40e14f8345a20ab56f',
    ((EXTENDED_INPUT / 'manifest.json', EXTENDED_PIN),
     (ACCOUNT_REFRESH_INPUT / 'manifest.json', ACCOUNT_REFRESH_PIN),
     (ACCOUNT_REFRESH_INPUT / 'source.json', '25f686e28157ad0769fae0bc3131792f99c2dd3a6aa93115b3f63dab53c6e06f'),
     (BASE / 'complete-evidence-scopes-20261110/inputs' / INTERMEDIATE_ACCOUNT_PIN / 'manifest.json', INTERMEDIATE_ACCOUNT_PIN),
     (ACCOUNT_REFRESH_APP / 'ops/campaign-acceptance.json', 'f7911e4e2fa984ad85f84a67b8d23ebcf4c90c5225097d54791616d807af3c37'),
     (ACCOUNT_REFRESH_APP / 'ops/preflight.py', 'e1807e58911c7e58e4f91370db2a458b83a1445abd79598c742b00223f480d8a'),
     (ACCOUNT_REFRESH_APP / 'ops/preflight.sha256', '25906ad8ce2802909831deffb3487872a58e887eb46fbdeaabddfa8aef0c0932'),
     (ACCOUNT_REFRESH_APP / 'ops/verify_combined.py', '5c48f22af01cd42bab3e08a34d971497d39f7d8d8b2b82e506beae8c51a77de8'),
     (ACCOUNT_REFRESH_APP / 'ops/verify_earlier.py', 'e7cc58ff19083924c26185ae5c4ff4dbf7423b34f5d5630130a5c591f78625e7')),
    ACCOUNT_REFRESH_APP / 'ops/verify_both.py', '25807ed3a34ea1c165dfff689f78d18d219c231e1c6bcb40594e48b02a410e4b',
    EXTENDED_PIN, ACCOUNT_REFRESH_PIN, ACCOUNT_REFRESH_APP,
)
BURN_HISTORY_INPUT = BASE / 'burn-history-20261109/ops/history.json'
BURN_HISTORY_PIN = 'de267ffa13d5f05de60e1de451c4d4adf6833f84a6fd243b246359711a1a8f0b'


FINAL_CAMPAIGN_PIN = '19142694c3084918f435dba65aeb0279854b0e68347c79a7a947f92e74d2a569'
FULL_POSTFORK_BURN_PIN = 'e289ce86b8cfb90906867faaef18769e659acc983244f1aa9eda15a6c65317ac'
COMPLETE_APP = BASE / 'complete-evidence-scopes-20261110'
COMPLETE_INCOMING = 'b85d665387dfad00492cc71308cb284c04a1f3bdc11728d1ca5fb14fe8da21c3'
COMPLETE_RUNTIME = Runtime(
    PARTICIPATION_APP, 'zz-109-complete-evidence-scopes.conf', PARTICIPATION_RUNTIME.runtime_sha,
    '5e5f2237fbc28f07d228ac5ae284565d2d05df0865754a7b4f1dade6df1d7d58', (
     (COMPLETE_APP/'inputs/b85d665387dfad00492cc71308cb284c04a1f3bdc11728d1ca5fb14fe8da21c3/manifest.json', 'b85d665387dfad00492cc71308cb284c04a1f3bdc11728d1ca5fb14fe8da21c3'),
     (COMPLETE_APP/'inputs/b85d665387dfad00492cc71308cb284c04a1f3bdc11728d1ca5fb14fe8da21c3/source.json', 'b1bd273fc79ed02167c1f5758c3586a92c019065826e70e5de882d58f552faaa'),
     (COMPLETE_APP/'inputs/b85d665387dfad00492cc71308cb284c04a1f3bdc11728d1ca5fb14fe8da21c3/sparse.json', '37b2c3a9b585fabcdaae7492269a0281bc4ece3152e720bd6fcc3e4875dd82f3'),
     (COMPLETE_APP/'inputs/e289ce86b8cfb90906867faaef18769e659acc983244f1aa9eda15a6c65317ac/manifest.json', 'e289ce86b8cfb90906867faaef18769e659acc983244f1aa9eda15a6c65317ac'),
     (COMPLETE_APP/'inputs/e289ce86b8cfb90906867faaef18769e659acc983244f1aa9eda15a6c65317ac/source.json', '54b5938a1b4b87e5f70ecb6913d28bca2d90f707780fd9eedb133645d2349bc2'),
     (COMPLETE_APP/'ops/campaign-acceptance.json', 'e12519abd34bb5c3128654221e8b83075636adb0dd12f4e4341e409d6f61c6ae'),
     (COMPLETE_APP/'ops/campaign-admission.json', 'd5fa48bc7409df89d0021c24b2c4c9f0bffe8c3651d4eb5b22cae7a8bba5c0ef'),
     (COMPLETE_APP/'ops/cold-projection.json', '166350290c2c5d75b9f38739c4e67b6fea0887e344e194c21227586fa5ba646f'),
     (COMPLETE_APP/'ops/108a-baseline.json', '4cf0ccdab9631ea9b9d1713201d21276f63fd454b8edbd5d7d5b33b025761013'),
     (COMPLETE_APP/'ops/preflight.py', 'd1b508dae3417b260b7b9690a5e28203620df63e47ecdb83749e3036c65ffa1d'),
     (COMPLETE_APP/'ops/preflight.sha256', '37220f613531ab96e4a5d9e9516aa673afefb135c30427d0868f65caae43ab5e'),
     (COMPLETE_APP/'ops/verify_scopes.py', '8efd493bc3e13e3a57258086a4bda7de0253528e640072375c8af0da11c35185'),
     (COMPLETE_APP/'ops/full_before_campaign.py', '2e418ada0a16ba3e3dfd9746c6d2a28260ca950a827cdccd1b2555dfdf9f1131'),
     (ACCOUNT_REFRESH_INPUT/'manifest.json', ACCOUNT_REFRESH_PIN),
     (BASE/'campaign-proof-verified'/(FINAL_CAMPAIGN_PIN+'.json'), '7053bc61adf9b7aa74305bb1cb1df5d22af1fb7f40f8b85467e0457ea2188157'),
    ), COMPLETE_APP / 'ops/verify_scopes.py', '8efd493bc3e13e3a57258086a4bda7de0253528e640072375c8af0da11c35185', COMPLETE_INCOMING, ACCOUNT_REFRESH_PIN, ACCOUNT_REFRESH_APP,
    CompleteEvidence(COMPLETE_APP, COMPLETE_APP/'inputs'/COMPLETE_INCOMING/'manifest.json',
                     COMPLETE_APP/'inputs'/FULL_POSTFORK_BURN_PIN/'manifest.json', '2e418ada0a16ba3e3dfd9746c6d2a28260ca950a827cdccd1b2555dfdf9f1131'),
)


# This profile can select only after the full #109 public handoff and the #110 independent private acceptance.

ARCHIVED_COUNTER_PIN = 'aa62309e14525d3f4196aa2e916daef2b2bdc3704160028dd989ffd101162fdd'
ARCHIVED_ROSTER_PIN = 'ad1318fe0a3c0a2e8cfd9eb96c63f6ef1ad5429e8b33050c59fbc8053b83e3b1'
ARCHIVED_ROSTER_SOURCE_PIN = '292ce3907af99854d403f1957b7fc81c712fce954e59abe4f4a2dfe32c43d1d3'
ARCHIVED_JS = {'dist/src/archived-network-counters.js', 'dist/src/graphql/resolvers.js', 'dist/src/graphql/schema.js'}
ARCHIVED_DAY_SIZES = {'2025-11-09':14299,'2025-11-11':14319,'2025-11-12':14288,
                      '2025-11-13':14324,'2026-06-25':12397,'2026-07-20':11902}

ARCHIVED_APP = BASE/'archived-network-counter-days-20261110'
ARCHIVED_RUNTIME = Runtime(
    ARCHIVED_APP,'zz-110-archived-network-days.conf','853e412f7a1c03590345135a4715c20d550e3e270b3569bc516d792a9eeeb8b7','a6c9b8629a1b051b2d9e6e67a57706248346969057bfd040454f9d2c8deeb8d6',(
        (ARCHIVED_APP/'inputs/aa62309e14525d3f4196aa2e916daef2b2bdc3704160028dd989ffd101162fdd/counters.json', 'aa62309e14525d3f4196aa2e916daef2b2bdc3704160028dd989ffd101162fdd'),
        (ARCHIVED_APP/'inputs/ad1318fe0a3c0a2e8cfd9eb96c63f6ef1ad5429e8b33050c59fbc8053b83e3b1/manifest.json', 'ad1318fe0a3c0a2e8cfd9eb96c63f6ef1ad5429e8b33050c59fbc8053b83e3b1'),
        (ARCHIVED_APP/'inputs/292ce3907af99854d403f1957b7fc81c712fce954e59abe4f4a2dfe32c43d1d3/manifest.json', '292ce3907af99854d403f1957b7fc81c712fce954e59abe4f4a2dfe32c43d1d3'),
        (ARCHIVED_APP/'inputs/292ce3907af99854d403f1957b7fc81c712fce954e59abe4f4a2dfe32c43d1d3/source.private.json', '8802276020bdead0d78f05ce158e738b426efce8d367ba31813c42b8e5b17369'),
        (ARCHIVED_APP/'ops/preflight.py', '715ac0bb641f11434e2d4a7ae1c4e61e769743aae7dc6fd4f394f00c16267927'),
        (ARCHIVED_APP/'ops/preflight.sha256', 'f04ec826650809545644fbf5c698748a60b4a03f1d03bf3824dacfc33772850a'),
        (ARCHIVED_APP/'ops/verify_110.py', '4049d5e1669ff6a166a7405cc78256ac2002cb8b3230c1c7694ec5ded42ef412'),
        (ARCHIVED_APP/'ops/previous-complete.json', '3f3b182de25255d161d5cdf03627dc2cea174c665f537faf1fd6d824b8c4fb77'),
        (ARCHIVED_APP/'ops/parent-pins.json', '87aaad115000516eb0e3bf7044b3a1ec6e54550693795305bc7b966679bc59ad'),
        (ARCHIVED_APP/'ops/roster-escrow.json', '3c9fae58b1429ad472988d20a52b589d097543c57d34ebf3bd71fd9bd7d78e54'),
        (ARCHIVED_APP/'ops/roster-inventory.json', 'fdbae5a219fe79b2703a229697b6f617986350631df755c55b26218f308719f5'),
        (ARCHIVED_APP/'ops/campaign-acceptance.json', '787920f69bc4397a4462a6e9f22ffc4323d7558d6a7c6227454ebaad8cce1a62'),
        (COMPLETE_RUNTIME.complete.incoming_file,COMPLETE_RUNTIME.incoming_manifest_sha),
    ), ARCHIVED_APP/'ops/verify_110.py', '4049d5e1669ff6a166a7405cc78256ac2002cb8b3230c1c7694ec5ded42ef412',COMPLETE_RUNTIME.incoming_manifest_sha,ARCHIVED_ROSTER_PIN,
    ARCHIVED_APP,COMPLETE_RUNTIME.complete,ArchivedCounters(ARCHIVED_APP/'inputs'/ARCHIVED_COUNTER_PIN/'counters.json',ARCHIVED_COUNTER_PIN),
)

# Kept inactive until the exact nine-day source and a real post-#110 private service have qualified.
EXTENDED_COUNTER_PIN = 'c8dc36feb36a3058105cc6a86389bc484045776c29fd5ce900990a59d9389f22'
ADDED_COUNTER_DAYS = {
    '2025-11-10':(14333,'07aa9c151ff790c25e82606acbbbddacb71f0d16ef6ac244a8144d31ede480a2',
                  '956cc936b85c0ac720ba995fc90749c25b861eef6b7af9d25b98ed75e78b3e9d',
                  '18e23894698f3292f4fb7bf2761f9c4a85bf9b443f4c85b0af27bcd17285a4ce'),
    '2026-07-21':(11853,'3047594e01183128edf647fdaf8b5caa4d19b9ac7de781e6865cd61f79d7f7bb',
                  'c9bb48a1be60c6c3027b14fc322654f96d9bec54846ded9491d116b1f1077db5',
                  '367394a05130e05c82581f4d5a6de950511036f5d1aded1030252f5c7106c432'),
    '2026-07-22':(11307,'37bba5f45e8398b47040cbdc796ca8bad7aabfbeee4be6c5ce86cf134fc83bae',
                  '32a66ea56daf095c9d8fb6b6f3848ab96feb39448694375555ca3881f700e7ae',
                  'bfad1699176ba25c99128fb5b4e638a02823dac2d04c53531582b1f7fced6f09'),
}

COUNTER_EXTENSION_APP = BASE/'verified-network-day-extension-20261110'
COUNTER_EXTENSION_RUNTIME = Runtime(
    ARCHIVED_RUNTIME.app,'zz-111-verified-network-day-extension.conf',ARCHIVED_RUNTIME.runtime_sha,'d8c7e677d280c531af7f097011c845bd7bf5f27a34e7f11c7123ab52eeba03f0',(
        (COUNTER_EXTENSION_APP/'inputs/c8dc36feb36a3058105cc6a86389bc484045776c29fd5ce900990a59d9389f22/counters.json', 'c8dc36feb36a3058105cc6a86389bc484045776c29fd5ce900990a59d9389f22'),
        (COUNTER_EXTENSION_APP/'ops/campaign-acceptance.json', 'e6017ed98f6299c891d4abc103d022233759f45072a7511bdcc3441e95f33f6e'),
        (COUNTER_EXTENSION_APP/'ops/preflight.py', '6567115608dc8c5ebaf4adc75153cdf39a92fd8b406421a3f93e68d1b4704810'),
        (COUNTER_EXTENSION_APP/'ops/preflight.sha256', 'ed4293dc59bdc9ca872b42c8788beb01d4682e007c60de80c20407c39972773a'),
        (COUNTER_EXTENSION_APP/'ops/verify_111.py', 'c02848a399436d3ffafdfe3fd1abee236c9eb85a0acc48e898f444682ab72c6a'),
        (COUNTER_EXTENSION_APP/'ops/previous-complete.json', '496c61e0517440c9e8e6688fea89341a9c447c90553429dff1ab269b52574dd8'),
        (COUNTER_EXTENSION_APP/'ops/parent-pins.json', 'e117ef27f15eb5ede417d84b0e058d2a35b7607cf195792153a64ab03c934a68'),
        (COUNTER_EXTENSION_APP/'ops/source-qualification.json', '6a6cf4afa73396fd7778032695c1b07ca7f2c403beace2f42161773e9a0d7ab3'),
        (COUNTER_EXTENSION_APP/'ops/bound.py', 'c83af814bf2680e0bd41b6bccd0ab3f24e0245c0613651b13327e3c7b9d2ed4f'),
        (COUNTER_EXTENSION_APP/'ops/archive_superset.py', 'bb5ab2faee47320ff5f95f708c54e943596fb3231cd30c2b26d1a5f1cfb28dbc'),
        (COMPLETE_RUNTIME.complete.incoming_file,COMPLETE_RUNTIME.incoming_manifest_sha),
        (ARCHIVED_APP/'inputs'/ARCHIVED_ROSTER_PIN/'manifest.json',ARCHIVED_ROSTER_PIN),
    ),COUNTER_EXTENSION_APP/'ops/verify_111.py','c02848a399436d3ffafdfe3fd1abee236c9eb85a0acc48e898f444682ab72c6a',ARCHIVED_RUNTIME.incoming_manifest_sha,ARCHIVED_ROSTER_PIN,
    ARCHIVED_APP,COMPLETE_RUNTIME.complete,
    ArchivedCounters(COUNTER_EXTENSION_APP/'inputs'/EXTENDED_COUNTER_PIN/'counters.json',EXTENDED_COUNTER_PIN,COUNTER_EXTENSION_APP),
)

CREATION_RUNTIME = Runtime(
    BASE/'account-creations-20261111', 'zz-112-account-creations.conf',
    '4cbca62e49f111e9ff0113e1ff7640f0d5dc3845658db30d460d9439ff26403b', '25a47c9380bfe4fcb24adbde571f3f27ad25996c7befd2eb2918874214527a0f', (
        (Path('/srv/services/pi-stats-recovery-20261107/account-creation-source-20261111/528c01ae15c3adf91874/retention.json'), '0249127958f3d4dd979e8e76c7aa2b05c6286570d4626761c200943da829a7ac'),
        (Path('/srv/services/pi-stats-recovery-20261107/account-creation-source-20261111/672e0e6d27525c005496/retention.json'), '06785128990584616a188ddd0e63d6873f07553168e9b89294ac29c6f782623e'),
        (Path('/srv/services/pi-stats-recovery-20261107/account-creation-source-20261111/fc744f35cbc4d0d8bd58/retention.json'), 'bb9cf59af06b1d3090803c45168c9bdbce02e3da88e99e0318a992c778d1abe2'),
        (Path('/srv/services/pi-stats-recovery-20261107/account-creations-20261111/inputs/4ac3db4a95f428dd02340e920ef076f86094774d099c39558d2318e296090f8c/cold-readback.json'), 'd16ea384d4e83ccc11c06a0e7a90a2dfb4534880adc285f071a987c94d37cab1'),
        (Path('/srv/services/pi-stats-recovery-20261107/account-creations-20261111/inputs/4ac3db4a95f428dd02340e920ef076f86094774d099c39558d2318e296090f8c/manifest.json'), '4ac3db4a95f428dd02340e920ef076f86094774d099c39558d2318e296090f8c'),
        (Path('/srv/services/pi-stats-recovery-20261107/account-creations-20261111/inputs/4ac3db4a95f428dd02340e920ef076f86094774d099c39558d2318e296090f8c/source.json'), 'c3cb5acadd9b8191d66d12cd102679bed4fba0a3582c9740b2c105bd73b59dfc'),
        (Path('/srv/services/pi-stats-recovery-20261107/account-creations-20261111/inputs/9ecb392878904bf4b5a17700a4cec48e8f356d43b969adc645854b803a8d0325/cold-readback.json'), '9e8c92c9092140b8ced232a11a99a9c6eea4b80c0656cbeb955255bdd31a71cb'),
        (Path('/srv/services/pi-stats-recovery-20261107/account-creations-20261111/inputs/9ecb392878904bf4b5a17700a4cec48e8f356d43b969adc645854b803a8d0325/manifest.json'), '9ecb392878904bf4b5a17700a4cec48e8f356d43b969adc645854b803a8d0325'),
        (Path('/srv/services/pi-stats-recovery-20261107/account-creations-20261111/inputs/9ecb392878904bf4b5a17700a4cec48e8f356d43b969adc645854b803a8d0325/source.json'), '3895b4d4f0e952ae925b992048aeb8ab37382c3f1028964d458c92dd25467cdf'),
        (Path('/srv/services/pi-stats-recovery-20261107/account-creations-20261111/inputs/dc7b8cc9bbd2dc7c2d9412b7a9718dbe8edf5de9bd699a5a358505ff3160f515/cold-readback.json'), '1dae5802c87092e163a0cb2f7493cd21e686b7a7ff2208592cabff9730b0750d'),
        (Path('/srv/services/pi-stats-recovery-20261107/account-creations-20261111/inputs/dc7b8cc9bbd2dc7c2d9412b7a9718dbe8edf5de9bd699a5a358505ff3160f515/manifest.json'), 'dc7b8cc9bbd2dc7c2d9412b7a9718dbe8edf5de9bd699a5a358505ff3160f515'),
        (Path('/srv/services/pi-stats-recovery-20261107/account-creations-20261111/inputs/dc7b8cc9bbd2dc7c2d9412b7a9718dbe8edf5de9bd699a5a358505ff3160f515/source.json'), '646c9e63d75a107c60faa43d143e3f44871db6a0c11c0d716ebd26f8a8874204'),
        (Path('/srv/services/pi-stats-recovery-20261107/account-creations-20261111/ops/approved-sources/4ac3db4a95f428dd02340e920ef076f86094774d099c39558d2318e296090f8c.json'), '9d0fc6fbffd38ca9cef46a81ed843237e80adb0c7969548fcb4fd5ad0be11685'),
        (Path('/srv/services/pi-stats-recovery-20261107/account-creations-20261111/ops/approved-sources/9ecb392878904bf4b5a17700a4cec48e8f356d43b969adc645854b803a8d0325.json'), 'b1fd1e51d26f933d07ad4d624d2c1cd7f3190ac99f639a86bd16e3c1130fcc6d'),
        (Path('/srv/services/pi-stats-recovery-20261107/account-creations-20261111/ops/approved-sources/dc7b8cc9bbd2dc7c2d9412b7a9718dbe8edf5de9bd699a5a358505ff3160f515.json'), 'dd31d7bcded24a976381172265219e25fc3154b6bdfdf70e03271175a443789d'),
        (Path('/srv/services/pi-stats-recovery-20261107/account-creations-20261111/ops/creation_bound.py'), '4d45ef294d3d3bf52c62e5e1728b6feac142b552bfcd433dded44079020075bb'),
        (Path('/srv/services/pi-stats-recovery-20261107/account-creations-20261111/ops/cutover-2/frozen-cursor.json'), '83e132f5fd1a9e5a0277acd254c1dd72ba32700f0f5ef7674f00fc3a9288419e'),
        (Path('/srv/services/pi-stats-recovery-20261107/account-creations-20261111/ops/final-4ac3db4a95f428dd02340e920ef076f86094774d099c39558d2318e296090f8c.conf'), '25a47c9380bfe4fcb24adbde571f3f27ad25996c7befd2eb2918874214527a0f'),
        (Path('/srv/services/pi-stats-recovery-20261107/account-creations-20261111/ops/linux-offline.json'), 'a1693a58b9399eb9d33f64d2f480a89db49c09c5da260b80c54123234c5d3801'),
        (Path('/srv/services/pi-stats-recovery-20261107/account-creations-20261111/ops/preflight.py'), 'd03ee550a6771a5564b084f321d28571fcae64a6a2c0b90b9dae64aa30fa0899'),
        (Path('/srv/services/pi-stats-recovery-20261107/account-creations-20261111/ops/preflight.sha256'), '4910b1690b384e33c8873b14cf439ed1d25e206e3968b8a4879bed41addace2d'),
        (Path('/srv/services/pi-stats-recovery-20261107/account-creations-20261111/ops/previous-complete.json'), '55dac30147fc7f5b7cb40bf01f173eb5d39cb7ae6b54ba596ea10ce7dec809aa'),
        (Path('/srv/services/pi-stats-recovery-20261107/account-creations-20261111/ops/private-acceptance.json'), 'faf8a550c48fa8a6061da31892042a0b90f0a7ae9656f7b832a11695c67f08c1'),
        (Path('/srv/services/pi-stats-recovery-20261107/account-creations-20261111/ops/private-dc7b8cc9bbd2dc7c2d9412b7a9718dbe8edf5de9bd699a5a358505ff3160f515.conf'), '1f50f7e1447f8bd24244d46d28cf1115179a3de82f7a9aadd263fb3c5e8bee44'),
        (Path('/srv/services/pi-stats-recovery-20261107/account-creations-20261111/ops/private-source-admission.json'), '077964f145675eefc8638b1cfa2773bf50babcb83c81a43d829fe641d125959c'),
        (Path('/srv/services/pi-stats-recovery-20261107/account-creations-20261111/ops/readside-v2-transition.json'), 'caf008823a6cdd4bf78107ae59fcdc22a2354db3c5cdf8ce4ba31eaa4df5fefd'),
        (Path('/srv/services/pi-stats-recovery-20261107/account-creations-20261111/ops/refreshed-private-cursor.json'), 'dd004d37017c6fc7ab2a46507b03be15f3f82b0970312a1d385705d10412add6'),
        (Path('/srv/services/pi-stats-recovery-20261107/account-creations-20261111/ops/runtime.json'), '4cbca62e49f111e9ff0113e1ff7640f0d5dc3845658db30d460d9439ff26403b'),
        (Path('/srv/services/pi-stats-recovery-20261107/account-creations-20261111/ops/source-provenance.json'), 'e79227a3a7d1d5778ab2e00ab69d6d11a904d11b81d8f0becc5049e9b9636d47'),
        (Path('/srv/services/pi-stats-recovery-20261107/account-creations-20261111/ops/verify_112.py'), 'd33328c89568a17a6d3d02985195c28709bad8c223bf09c21ec9b08da852dac6'),
        (Path('/srv/services/pi-stats-recovery-20261107/archived-network-counter-days-20261110/inputs/ad1318fe0a3c0a2e8cfd9eb96c63f6ef1ad5429e8b33050c59fbc8053b83e3b1/manifest.json'), 'ad1318fe0a3c0a2e8cfd9eb96c63f6ef1ad5429e8b33050c59fbc8053b83e3b1'),
        (Path('/srv/services/pi-stats-recovery-20261107/complete-evidence-scopes-20261110/inputs/b85d665387dfad00492cc71308cb284c04a1f3bdc11728d1ca5fb14fe8da21c3/manifest.json'), 'b85d665387dfad00492cc71308cb284c04a1f3bdc11728d1ca5fb14fe8da21c3'),
    ), Path('/srv/services/pi-stats-recovery-20261107/account-creations-20261111/ops/verify_112.py'), 'd33328c89568a17a6d3d02985195c28709bad8c223bf09c21ec9b08da852dac6',
    COUNTER_EXTENSION_RUNTIME.incoming_manifest_sha, COUNTER_EXTENSION_RUNTIME.earlier_account_sha,
    COUNTER_EXTENSION_RUNTIME.account_stage, COUNTER_EXTENSION_RUNTIME.complete, COUNTER_EXTENSION_RUNTIME.counters,
    AccountCreations(Path('/srv/services/pi-stats-recovery-20261107/account-creations-20261111/inputs/4ac3db4a95f428dd02340e920ef076f86094774d099c39558d2318e296090f8c/manifest.json'), '4ac3db4a95f428dd02340e920ef076f86094774d099c39558d2318e296090f8c'),
)

CREATION_JS = {'dist/src/account-creation-events.js', 'dist/src/account-creation-coverage.js',
               'dist/src/worker/chain.js', 'dist/src/stats-recovery.js',
               'dist/src/graphql/network-flow.js', 'dist/src/graphql/resolvers.js', 'dist/src/graphql/schema.js'}


def verify_creation_inventory(before, after):
    """Permit only the seven event-projection modules while retaining every prior runtime file."""
    old,cur=before['files'],after['files']
    require(after['sourceBase']==before['sourceCommit'] and after['databaseId']==before['databaseId'] and
            after['permanentInode']==before['permanentInode'], 'creation runtime identity differs')
    require(set(old)<=set(cur) and {name for name,pin in cur.items() if old.get(name)!=pin}==CREATION_JS and
            after['overlay']=={name:cur[name] for name in CREATION_JS}, 'unexpected creation runtime overlay')


def verify_creation_inputs(parent,runtime):
    """Bind a complete event interval to native proof escrow without changing legacy account semantics."""
    require(parent is not None and runtime.creations is not None and runtime.counters==parent.counters and
            runtime.complete==parent.complete and runtime.incoming_manifest_sha==parent.incoming_manifest_sha and
            runtime.earlier_account_sha==parent.earlier_account_sha and account_path(runtime)==account_path(parent),
            'creation runtime changed a protected scope')
    before=load(parent.app/'ops/runtime.json');after=load(runtime.app/'ops/runtime.json')
    require(after['previousRuntimeSha256']==parent.runtime_sha,'creation predecessor differs')
    verify_creation_inventory(before,after)
    verify_pins([(runtime.app/'release'/name,pin) for name,pin in after['files'].items()])
    prefix=runtime.creations;source_path=prefix.file.with_name('source.json');cold_path=prefix.file.with_name('cold-readback.json')
    pins=dict(runtime.receipt_pins)
    require(pins.get(prefix.file)==prefix.sha256 and source_path in pins and cold_path in pins,
            'creation prefix lacks independent source admission')
    verify_pins([(p,pins[p]) for p in (prefix.file,source_path,cold_path)],1<<20)
    manifest=load(prefix.file);source=load(source_path);cold=load(cold_path)
    require(manifest['schema']=='pi-account-creation-prefix-v1' and manifest['sourceSha256']==pins[source_path] and
            manifest['admissionDigest']==load(account_path(parent))['admissionDigest'], 'creation prefix source differs')
    require(source['schema']=='pi-account-creation-proof-source-v1' and
            source['protocol']=='native-trie-proof-independent-live-finality' and
            source['first']==manifest['startBlock']==28306000 and source['through']==manifest['throughBlock'] and
            source['blockCount']==manifest['throughBlock']-manifest['startBlock']+1 and
            source['creationCount']==sum(row[2] for row in manifest['counts']) and
            source['sparseBlocks']==len(manifest['counts']), 'creation prefix coverage differs')
    require(cold['manifestSha256']==prefix.sha256 and cold['sourceSha256']==pins[source_path] and
            cold['through']==manifest['throughBlock'] and cold['blocks']==source['blockCount'] and
            cold['creations']==source['creationCount'] and cold['nativeAllRowsReopened'] is True and
            cold['eventsReDecoded'] is True and cold['independentLiveFinalityVerified'] is True and
            cold['networkUsed'] is False, 'creation source was not independently reopened')
    approval_path=runtime.app/'ops/approved-sources'/(prefix.sha256+'.json')
    require(approval_path in pins,'creation source lacks retained-proof approval')
    verify_pins([(approval_path,pins[approval_path])],1<<20);approval=load(approval_path)
    require(approval['manifestSha256']==prefix.sha256 and approval['sourceSha256']==pins[source_path] and
            approval['coldSha256']==pins[cold_path] and approval['throughBlock']==manifest['throughBlock'],
            'creation approval differs from the reopened prefix')
    escrow=Path(approval['escrowReceipt'])
    require(escrow.is_relative_to(BASE/'account-creation-source-20261111') and
            pins.get(escrow)==approval['escrowReceiptSha256'],'creation escrow was not independently pinned')
    verify_pins([(escrow,pins[escrow])],1<<20);retained=load(escrow);archive=Path(retained['remote'])
    require(retained['manifestSha256']==prefix.sha256 and retained['sourceSha256']==pins[source_path] and
            retained['through']==manifest['throughBlock'] and archive.parent==escrow.parent and archive.name=='source.tar.gz' and
            type(retained['bytes']) is int and 0<retained['bytes']<=128<<20 and
            type(retained['files']) is int and retained['files']>0 and archive.stat().st_size==retained['bytes'],
            'creation retained proof identity differs')
    verify_pins([(archive,retained['archiveSha256'])],128<<20)


def verify_creation_launch(runtime,parent):
    """Keep the predecessor command except for its code directory and two exec-scoped prefix inputs."""
    before=launcher_tokens(parent);after=launcher_tokens(runtime)
    for key,value in (('STATS_ACCOUNT_CREATION_FILE',str(runtime.creations.file)),
                      ('STATS_ACCOUNT_CREATION_SHA256',runtime.creations.sha256)):
        matches=[i for i,t in enumerate(after) if t.startswith(key+'=')]
        require(len(matches)==1 and after[matches[0]]==key+'='+value and
                0<matches[0]<after.index('/opt/node-v24.22.2-linux-x64/bin/node'), 'wrong creation launcher argument')
        after.pop(matches[0])
    replacements={'--chdir='+str(parent.app/'release'):'--chdir='+str(runtime.app/'release'),
                  str(parent.app/'release/dist/src/combined.js'):str(runtime.app/'release/dist/src/combined.js')}
    require(all(before.count(k)==1 for k in replacements) and [replacements.get(t,t) for t in before]==after,
            'creation launcher changed a protected input')


# Reviewed SORA runtime upgrades (spec 138 -> 141 at block 28,343,400) for the canonical Stats writer.
# Only the execution-decoding view changes; the admitted policy, admission digest, database and every
# protected data scope of the account-creation runtime remain exactly those of CREATION_RUNTIME.
UPGRADE_JS = {'dist/src/recovery-runtime-upgrades.js', 'dist/src/recovery-metadata.js',
              'dist/src/recovery-query-context.js', 'dist/src/config.js', 'dist/src/worker/chain.js'}
UPGRADE_SCHEMA = 'sora-nexus-recovery-runtime-upgrades-v1'
UPGRADE_FIELDS = {'enactmentBlock', 'enactmentBlockHash', 'previousSpecVersion', 'specVersion',
                  'transactionVersion', 'executionCodeHash', 'metadataHash'}
LIVE_POLICY = BASE / 'evidence/live-policy.json'
LIVE_POLICY_PIN = '805a7874830d7fe19406730d0f5fec257fd6dca7df9c10e9077bf422b49e79b1'
OPEN_ENDED_BLOCK = 9007199254740991
HASH32 = re.compile(r'0x(?!0{64})[0-9a-f]{64}\Z')
UPGRADE_APP = BASE / 'runtime-141-20261115'
UPGRADE_PIN = '11d2c6ef68cf3332d65da969eaa26f24b874bd897b26e4054fc672eaf25e63d7'
# The inherited acceptance's price-quote witness reads asset metadata, XYK reserves and order books at the API's
# own block and refuses any runtime outside its pinned plans. Spec 141 leaves those storage shapes unchanged, so
# the reviewed plan re-issues the original one and rebinds only height, block and codeHash. Only the acceptance
# chain is re-issued (#112 -> #111 -> #109 -> quote checker); the writer, its runtime and every data scope are not.
ORIGINAL_QUOTE_PLAN = BASE / 'backed-books-20261109/ops/quote-oracle.json'
ORIGINAL_QUOTE_PIN = 'ff16e50a2bf4d180a7f814b773ce5339af818551510538911ad4d810b5a0e83b'
QUOTE_FIELDS = ('height', 'block', 'codeHash', 'pathKeys', 'metadata', 'pools', 'books')
QUOTE_BINDING = ('block', 'codeHash', 'height')
QUOTE_REVIEW_SCHEMA = 'pi-quote-plan-review-v1'
# Byte positions the quote witness reads from a LimitOrder and a price-level key; the review must prove them per runtime.
QUOTE_WITNESS_LAYOUT = {'limitOrderBytes': 120, 'idBytes': [0, 16], 'sideByte': 48, 'priceBytes': [49, 66],
                        'amountBytes': [83, 99], 'expiresAtBytes': [116, 120], 'priceKeyBytes': 33, 'buySide': 0, 'sellSide': 1}
QUOTE_APP = BASE / 'quote-plan-141-20261116'
QUOTE_PIN = 'b6cad3d486355bf3847f344bb4f3e7409e5f846530f471488dc639c7d7be1669'
QUOTE_PLAN = QuotePlan(QUOTE_APP / 'inputs' / QUOTE_PIN / 'quote-oracle.json', QUOTE_PIN,
                       QUOTE_APP / 'evidence/quote-plan-review.json', '265c4398f2e238ab395fc20c01cf04396c84a31480e34ca8410b34b51a821e50')
QUOTE_VERIFIER = (QUOTE_APP / 'ops/verify_112.py', '956317f630293f2ca75667346d495666a1d83ae8c9ccf983554f569651769991')
QUOTE_RECEIPTS = (
    (ORIGINAL_QUOTE_PLAN, ORIGINAL_QUOTE_PIN),
    (QUOTE_PLAN.file, QUOTE_PLAN.sha256),
    (QUOTE_PLAN.review, QUOTE_PLAN.review_sha256),
    (QUOTE_APP / 'evidence/host-rpc-check.json', 'efb75d65d5ae285f7b86e3273969771c9a27bbf342346428b7781d78e93826a8'),
    (QUOTE_APP / 'ops/full_before_campaign.py', 'c28561b72def3680d39a681f9a635b814fb4dc313b54844e85987eaf9bf96ffb'),
    (QUOTE_APP / 'ops/private-109.py', '526920205fdc42025a034693398839f9397246dcf7c25cd2d06eafc71142ba09'),
    (QUOTE_APP / 'ops/verify_111.py', '8eb069a5397611d7f4209c474c9943d7f426a5f0fbd3bb1e86876def8afc633a'),
    QUOTE_VERIFIER,
)
UPGRADE_RUNTIME = Runtime(
    UPGRADE_APP, 'zz-113-runtime-141.conf',
    '0ac45b25f5afdd29f288de50b0f0cd4085055ab3754ce2952b58d01581b36d01', '87602d7391f7093294ed4bb7e5afbe22b199c5472912a6f84c9cab70fbe8f7ca', (
        (Path('/srv/services/pi-stats-recovery-20261107/archived-network-counter-days-20261110/inputs/ad1318fe0a3c0a2e8cfd9eb96c63f6ef1ad5429e8b33050c59fbc8053b83e3b1/manifest.json'), 'ad1318fe0a3c0a2e8cfd9eb96c63f6ef1ad5429e8b33050c59fbc8053b83e3b1'),
        (Path('/srv/services/pi-stats-recovery-20261107/complete-evidence-scopes-20261110/inputs/b85d665387dfad00492cc71308cb284c04a1f3bdc11728d1ca5fb14fe8da21c3/manifest.json'), 'b85d665387dfad00492cc71308cb284c04a1f3bdc11728d1ca5fb14fe8da21c3'),
        (Path('/srv/services/pi-stats-recovery-20261107/runtime-141-20261115/cursor-reader/SHA256SUMS'), '8c4d0ebfc183c2a71a066e97f2c8de02e09229f6a860abfeddc3c7543d4df2a9'),
        (Path('/srv/services/pi-stats-recovery-20261107/runtime-141-20261115/cursor-reader/decode-cursor.mjs'), '340a8158a9e29143268279e6eb7c6767800a83a42094b3f7c1e987b9ec12c033'),
        (Path('/srv/services/pi-stats-recovery-20261107/runtime-141-20261115/cursor-reader/read-cursor.py'), '9d2b55211143bf2934a65a544dfbd8774b239bb7749eef874d50f2c796eff9d6'),
        (Path('/srv/services/pi-stats-recovery-20261107/runtime-141-20261115/cursor-reader/reader-linux'), '14ae1a6a99117562651970dbbe96ce491491ad52d78aac8b0d38e2c1e6a55add'),
        (Path('/srv/services/pi-stats-recovery-20261107/runtime-141-20261115/evidence/boundary-events.txt'), '3ca02f1e54a0a287588d580552772e1f8267883050fcef7a2b00305d30cc932a'),
        (Path('/srv/services/pi-stats-recovery-20261107/runtime-141-20261115/evidence/boundary-two-nodes.json'), '2ce0185a837ec83b5514e2fca4946ae35579006d56e3287f961aceecbd2ae745'),
        (Path('/srv/services/pi-stats-recovery-20261107/runtime-141-20261115/evidence/metadata-138-at-28343399.hex.gz'), 'ee2af97dbec35c6e3ce32ccb0da90019f74c8503e8a8a73ef176ea22a10453b4'),
        (Path('/srv/services/pi-stats-recovery-20261107/runtime-141-20261115/evidence/metadata-141-at-28343400.hex.gz'), '7ca7e8822b08ed6c01cffc0cc2d0c37d3c6889f1e6562ea80d11f91f4af4dbda'),
        (Path('/srv/services/pi-stats-recovery-20261107/runtime-141-20261115/evidence/metadata-diff-138-141.json'), 'aa3f609eb134d11cf16111db9fb496a198852166e5706207ea7a41613415f537'),
        (Path('/srv/services/pi-stats-recovery-20261107/runtime-141-20261115/evidence/verify-range-r1.json'), 'a48dbbabdfb6aaa4ad274dfb0e6347e7d4ac424b6423fd19d8290d7c1eb8f23e'),
        (Path('/srv/services/pi-stats-recovery-20261107/runtime-141-20261115/evidence/verify-range.json'), '5dc89353c52622eae0fb63c2789cf2c64e5ddce71038131733d7bf928451b1ea'),
        (Path('/srv/services/pi-stats-recovery-20261107/runtime-141-20261115/inputs/11d2c6ef68cf3332d65da969eaa26f24b874bd897b26e4054fc672eaf25e63d7/runtime-upgrades.json'), '11d2c6ef68cf3332d65da969eaa26f24b874bd897b26e4054fc672eaf25e63d7'),
        (Path('/srv/services/pi-stats-recovery-20261107/runtime-141-20261115/ops/cutover/db-copy.json'), '71189cb51ff3be3aa6aeb6f51e222df22970bc098b40aa66b22c01e52a8e0196'),
        (Path('/srv/services/pi-stats-recovery-20261107/runtime-141-20261115/ops/cutover/frozen-cursor.json'), '604c2e2a689c79c82fa30c9d4fdfe7314f6dccc2711bfad6f64f771a05263d74'),
        (Path('/srv/services/pi-stats-recovery-20261107/runtime-141-20261115/ops/preflight.py'), 'f8e8c4835a53344977e8ca5ea4c3062630f24be40ba3eeeb1ee0b696702f5b9e'),
        (Path('/srv/services/pi-stats-recovery-20261107/runtime-141-20261115/ops/preflight.sha256'), 'a4baf96460c11bd3a9b7910f4a73e6383f20d62b4123258186891e32ac7899e3'),
        (Path('/srv/services/pi-stats-recovery-20261107/runtime-141-20261115/ops/runtime.json'), '0ac45b25f5afdd29f288de50b0f0cd4085055ab3754ce2952b58d01581b36d01'),
        (Path('/srv/services/pi-stats-recovery-20261107/runtime-141-20261115/ops/source-provenance.json'), '3e34a64f4a3836e0bbff98e051d6a244274cb01270418f9023543d9bff811d24'),
        (Path('/srv/services/pi-stats-recovery-20261107/runtime-141-20261115/ops/source.bundle'), '6897cd8a46534dd033a849f8cc80be18c030b9bfb327c8a84ed5f1bc79b7d9d9'),
        (Path('/srv/services/pi-stats-recovery-20261107/runtime-141-20261115/ops/zz-113-runtime-141.conf'), '87602d7391f7093294ed4bb7e5afbe22b199c5472912a6f84c9cab70fbe8f7ca'),
        (Path('/srv/services/pi-stats-recovery-20261107/runtime-141-20261115/tools/verify-range.mjs'), '416ae79ba1b87bf31deff3b01914f5e4fc9b9b281501dcfed899061b10c94aea'),
        *QUOTE_RECEIPTS,
    ), *QUOTE_VERIFIER,
    CREATION_RUNTIME.incoming_manifest_sha, CREATION_RUNTIME.earlier_account_sha,
    CREATION_RUNTIME.account_stage, CREATION_RUNTIME.complete, CREATION_RUNTIME.counters, CREATION_RUNTIME.creations,
    RuntimeUpgrades(UPGRADE_APP / 'inputs' / UPGRADE_PIN / 'runtime-upgrades.json', UPGRADE_PIN),
    QUOTE_PLAN,
)


# Runtime 142 uses the deployed decoder and a second parent-state execution witness.
WITNESS_STAGE = BASE / 'runtime-142-20261120'
WITNESS_PIN = '8ab0cd70e28668e1a5e027ca7b416a93de0d730c7ddb6bb19ca65cf220e6f836'
WITNESS_FILE = WITNESS_STAGE / 'inputs' / WITNESS_PIN / 'runtime-upgrades.json'
# Stage pins are materialized from the independently verified release receipts.
WITNESS_STAGE_PINS = {
    'evidence/boundary-two-nodes.json': '29383c35fffbbe78386f9c7ab4e8ff4ef1c3380cd07014256d31ff688a9adb74',
    'evidence/host-rpc-check.json': '7565dafced60c7761212eb760cde15cd631b7cb20b7828992809371cdde1e840',
    'evidence/quote-plan-review.json': 'c6f3f3648ada8e8b9bc6a251e6e19ad19ad2e554049eb9ff7487552e6ede6ffd',
    'evidence/semantic-diff.json': '90c970388d37b05816cf2f2a1efbcaa316b6cf6e8c6e709be2b8a172251afd05',
    'inputs/4c9a1b11d492c9b2521e2bd1fdf186fb960781b28b3b4ab72bf32cd828d4ee92/quote-oracle.json': '4c9a1b11d492c9b2521e2bd1fdf186fb960781b28b3b4ab72bf32cd828d4ee92',
    'inputs/8ab0cd70e28668e1a5e027ca7b416a93de0d730c7ddb6bb19ca65cf220e6f836/runtime-upgrades.json': '8ab0cd70e28668e1a5e027ca7b416a93de0d730c7ddb6bb19ca65cf220e6f836',
    'ops/full_before_campaign.py': '2a8fb12214ba8823064d5ddbfc5815760da11914e0f12d6451ac47af41e5ae03',
    'ops/private-109.py': '38d27f546a885fd64ed4f07ad8b79da2b1e737c56fe5c2cc9b8b2edef0c06a5d',
    'ops/verify-range.mjs': '49a2def763b6e1cc89a2b96455a16d6ec2524329475d3933e7a3bb43abf27284',
    'ops/verify_111.py': '0b6769017caf9d0b85b4db54cd4e201e4f2bb0f815e0c2a8a1fd905f98f39974',
    'ops/verify_112.py': '78e243718260bf8ce23b5e26462aecd398457666ff475e882c9814222c019074',
    'ops/witness.sha256': 'f36ba1b5411ad0ba34a97a477d977709eaf167e36fc28e8b828764bafa987b25',
    'ops/zz-114-runtime-142.conf': 'de88eea64a673098f78be80458b38ca81cff87f1b842336d9013f033d83c9cff',
}
WITNESS_QUOTE_PIN = '4c9a1b11d492c9b2521e2bd1fdf186fb960781b28b3b4ab72bf32cd828d4ee92'
WITNESS_QUOTE = QuotePlan(WITNESS_STAGE / 'inputs' / WITNESS_QUOTE_PIN / 'quote-oracle.json', WITNESS_QUOTE_PIN,
                          WITNESS_STAGE / 'evidence/quote-plan-review.json', WITNESS_STAGE_PINS['evidence/quote-plan-review.json'])
WITNESS_RUNTIME = replace(
    UPGRADE_RUNTIME, drop_name='zz-114-runtime-142.conf', drop_sha=WITNESS_STAGE_PINS['ops/zz-114-runtime-142.conf'],
    upgrades=RuntimeUpgrades(WITNESS_FILE, WITNESS_PIN), quotes=WITNESS_QUOTE,
    incoming_verifier=WITNESS_STAGE / 'ops/verify_112.py', incoming_verifier_sha=WITNESS_STAGE_PINS['ops/verify_112.py'],
    receipt_pins=(*UPGRADE_RUNTIME.receipt_pins, *((WITNESS_STAGE / name, pin) for name, pin in WITNESS_STAGE_PINS.items())),
)


BRIDGE_STAGE = BASE / 'bridge-history-20261120'
BRIDGE_REPAIR_PIN = 'd23a3edcfe37b2190f8b25ada26e52fcbea91fdc5108064140401080c3a56a0a'
BRIDGE_REPAIR = BRIDGE_STAGE / 'inputs' / BRIDGE_REPAIR_PIN / 'bridge-history.json'
BRIDGE_RUNTIME = replace(
    WITNESS_RUNTIME, app=BRIDGE_STAGE, drop_name='zz-115-bridge-history.conf',
    drop_sha='dd2ce8fdde6304d7bb1263c030a142c00ef23c5ed390ab5d3c6362cbf91ab067',
    runtime_sha='1d964953a507f75730f90b12d9ada348992a931c2cf3012b7c84b6ce69558d36', bridge_repair=(BRIDGE_REPAIR, BRIDGE_REPAIR_PIN),
    receipt_pins=(*WITNESS_RUNTIME.receipt_pins, (BRIDGE_REPAIR, BRIDGE_REPAIR_PIN),
        (BRIDGE_STAGE / 'ops/bridge.sha256', 'b1431765774f344e11f3e66f29d06f515306456aaa626652fb15dd9cbd5fc0d1'),
        (BRIDGE_STAGE / 'ops/runtime.json', '1d964953a507f75730f90b12d9ada348992a931c2cf3012b7c84b6ce69558d36'),
        (BRIDGE_STAGE / 'ops/zz-115-bridge-history.conf', 'dd2ce8fdde6304d7bb1263c030a142c00ef23c5ed390ab5d3c6362cbf91ab067'),
    ),
)


def verify_bridge_release(parent, runtime):
    """Bind the bridge-only overlay to the qualified executable and its exact launcher."""
    before, after = load(parent.app / 'ops/runtime.json'), load(runtime.app / 'ops/runtime.json')
    overlay = after['overlay']
    require(after['previousRuntimeSha256'] == parent.runtime_sha and
            after['databaseId'] == before['databaseId'] and after['permanentInode'] == before['permanentInode'] and
            after['files'] == before['files'] | overlay and
            all(path.startswith('dist/src/') and path.endswith('.js') and '..' not in Path(path).parts
                for path in overlay), 'bridge runtime inventory differs')
    verify_pins([(runtime.app / 'release' / name, pin) for name, pin in after['files'].items()])
    require((runtime.app / 'release/node_modules').resolve() == (parent.app / 'release/node_modules').resolve(),
            'bridge runtime dependency selection differs')
    expected = launcher_tokens(parent)
    replacements = {'--chdir=' + str(parent.app / 'release'): '--chdir=' + str(runtime.app / 'release'),
                    str(parent.app / 'release/dist/src/combined.js'): str(runtime.app / 'release/dist/src/combined.js')}
    for old, new in replacements.items():
        require(expected.count(old) == 1, 'missing predecessor bridge launcher token')
        expected[expected.index(old)] = new
    repair, digest = runtime.bridge_repair
    require(repair == runtime.app / 'inputs' / digest / 'bridge-history.json' and
            (repair, digest) in runtime.receipt_pins, 'bridge history repair is not pinned')
    node = expected.index('/opt/node-v24.22.2-linux-x64/bin/node')
    expected[node:node] = [f'ETH_BRIDGE_HISTORY_REPAIR_FILE={repair}', f'ETH_BRIDGE_HISTORY_REPAIR_SHA256={digest}']
    require(launcher_tokens(runtime) == expected, 'bridge launcher changed a protected input')


# The Stats backlog drain: the bridge runtime with two rebuilt modules and one explicit threshold assignment.
# Its quote plan, runtime witness, bridge repair, acceptance module and every data scope are the bridge layer's.
BACKLOG_STAGE = BASE / 'stats-backlog-20261125'
BACKLOG_JS = {'dist/src/config.js', 'dist/src/worker/chain.js'}
BACKLOG_THRESHOLD = ('CHAIN_STATS_BACKLOG_THRESHOLD_BLOCKS', '64')
BACKLOG_LAYER_FIELDS = {'app', 'drop_name', 'drop_sha', 'runtime_sha', 'receipt_pins'}
# Regenerate with ops/stats-backlog/assemble.py whenever the writer build changes.
BACKLOG_STAGE_PINS = {
    'ops/backlog.sha256': '1435d1c0997230dbb25bf9ac71c2a367700463e765c0e835434221e0ae252fe9',
    'ops/runtime.json': '794142192a6b3cef44bdb511da7e3b3e97ba0011dd632a9ed172b2a1f16eeccd',
    'ops/zz-116-stats-backlog.conf': '207ba2c58f672c9c3c1dd4a63f6b34ae2adad5942fc0a0ac83512edfa5be3978',
}
BACKLOG_RUNTIME = replace(
    BRIDGE_RUNTIME, app=BACKLOG_STAGE, drop_name='zz-116-stats-backlog.conf',
    drop_sha=BACKLOG_STAGE_PINS['ops/zz-116-stats-backlog.conf'], runtime_sha=BACKLOG_STAGE_PINS['ops/runtime.json'],
    receipt_pins=(*BRIDGE_RUNTIME.receipt_pins, *((BACKLOG_STAGE / name, pin) for name, pin in BACKLOG_STAGE_PINS.items())),
)


def verify_backlog_inventory(parent_sha, before, after):
    """Permit only the two backlog-drain modules while retaining every other file of the bridge runtime."""
    old, cur, overlay = before['files'], after['files'], after['overlay']
    require(after['previousRuntimeSha256'] == parent_sha and after['sourceBase'] == before['sourceCommit'] and
            after['databaseId'] == before['databaseId'] and after['permanentInode'] == before['permanentInode'],
            'backlog runtime identity differs')
    require(set(overlay) == BACKLOG_JS and
            all(path.startswith('dist/src/') and path.endswith('.js') and '..' not in Path(path).parts
                for path in overlay) and
            cur == old | overlay and set(cur) == set(old) and all(old[name] != pin for name, pin in overlay.items()),
            'backlog runtime inventory differs')


def backlog_launcher(parent, runtime, tokens):
    """The predecessor command in the new code directory, with the one threshold assignment directly before node."""
    expected = list(tokens)
    replacements = {'--chdir=' + str(parent.app / 'release'): '--chdir=' + str(runtime.app / 'release'),
                    str(parent.app / 'release/dist/src/combined.js'): str(runtime.app / 'release/dist/src/combined.js')}
    for old, new in replacements.items():
        require(expected.count(old) == 1, 'missing predecessor backlog launcher token')
        expected[expected.index(old)] = new
    node = '/opt/node-v24.22.2-linux-x64/bin/node'
    require(expected.count(node) == 1 and not any(token.startswith(BACKLOG_THRESHOLD[0] + '=') for token in expected),
            'predecessor launcher already selects a backlog threshold')
    expected.insert(expected.index(node), '='.join(BACKLOG_THRESHOLD))
    return expected


def release_tree(release):
    """Regular files below a release by relative path, and every other entry there, without following links."""
    files, other = set(), set()
    def unreadable(error):
        # A subtree that cannot be listed could hide an unlisted module.
        raise error
    for folder, folders, names in os.walk(release, followlinks=False, onerror=unreadable):
        here = Path(folder)
        for name in [*folders, *names]:
            path = here / name
            relative = path.relative_to(release).as_posix()
            mode = path.lstat().st_mode
            if stat.S_ISREG(mode):
                files.add(relative)
            elif not stat.S_ISDIR(mode):
                other.add(relative)
    return files, other


def dependency_target(app):
    """The existing dependency directory a release selects, or None when its link is dangling or absent."""
    try:
        target = (app / 'release/node_modules').resolve(strict=True)
    except OSError:
        return None
    return target if target.is_dir() else None


def verify_backlog_release(parent, runtime):
    """Bind the two-module backlog overlay to the bridge executable, its scopes and its exact launcher."""
    pins = dict(runtime.receipt_pins)
    require(all(getattr(runtime, field.name) == getattr(parent, field.name)
                for field in dataclass_fields(Runtime) if field.name not in BACKLOG_LAYER_FIELDS) and
            runtime.receipt_pins[:len(parent.receipt_pins)] == parent.receipt_pins,
            'backlog runtime changed a protected scope')
    require(pins.get(runtime.app / 'ops/runtime.json') == runtime.runtime_sha and
            pins.get(runtime.app / 'ops' / runtime.drop_name) == runtime.drop_sha and
            runtime.app / 'ops/backlog.sha256' in pins, 'backlog stage is not pinned')
    before, after = load(parent.app / 'ops/runtime.json'), load(runtime.app / 'ops/runtime.json')
    verify_backlog_inventory(parent.runtime_sha, before, after)
    # The release holds exactly its listed files and one dependency link, so no unlisted module can be loaded.
    files, other = release_tree(runtime.app / 'release')
    require(files == set(after['files']) and other == {'node_modules'} and (runtime.app / 'release/node_modules').is_symlink(),
            'backlog release tree differs from its inventory')
    verify_pins([(runtime.app / 'release' / name, pin) for name, pin in after['files'].items()])
    target = dependency_target(runtime.app)
    require(target is not None and target == dependency_target(parent.app), 'backlog runtime dependency selection differs')
    require(launcher_tokens(runtime) == backlog_launcher(parent, runtime, launcher_tokens(parent)),
            'backlog launcher changed a protected input')


def verify_appended_witness(previous, current, policy):
    """Accept one new decoding boundary and retain every earlier witness verbatim."""
    verify_upgrade_document(current, policy)
    require({k: v for k, v in current.items() if k != 'upgrades'} ==
            {k: v for k, v in previous.items() if k != 'upgrades'} and
            current['upgrades'][:-1] == previous['upgrades'], 'runtime witness history changed')


def verify_witness_launch(previous, current):
    """The new launcher may replace only the predecessor's witness path and digest."""
    expected = launcher_tokens(previous)
    for key, before, after in (
        ('SORA_RECOVERY_RUNTIME_UPGRADES_FILE', previous.upgrades.file, current.upgrades.file),
        ('SORA_RECOVERY_RUNTIME_UPGRADES_SHA256', previous.upgrades.sha256, current.upgrades.sha256),
    ):
        original = f'{key}={before}'
        require(expected.count(original) == 1, 'missing predecessor witness argument')
        expected[expected.index(original)] = f'{key}={after}'
    require(launcher_tokens(current) == expected, 'witness launcher changed a protected input')


def verify_upgrade_inventory(before, after):
    """Permit only the five runtime-upgrade decoding modules while retaining every prior runtime file."""
    old,cur=before['files'],after['files']
    require(after['sourceBase']==before['sourceCommit'] and after['databaseId']==before['databaseId'] and
            after['permanentInode']==before['permanentInode'], 'upgrade runtime identity differs')
    require(set(old)<=set(cur) and {name for name,pin in cur.items() if old.get(name)!=pin}==UPGRADE_JS and
            after['overlay']=={name:cur[name] for name in UPGRADE_JS}, 'unexpected upgrade runtime overlay')


def policy_digest(policy):
    """The worker's statsEvidenceDigest: SHA-256 of compact JSON with recursively sorted keys."""
    return sha(json.dumps(policy,sort_keys=True,separators=(',',':'),ensure_ascii=False).encode())


def verify_upgrade_document(document, policy):
    """Mirror the worker: only extend the admitted open-ended final witness with ordered, distinct runtimes."""
    final=policy['metadata'][-1]
    require(isinstance(document,dict) and
            set(document)=={'schema','genesisHash','policyHash','releaseManifestHash','policyDigest','base','upgrades'} and
            document['schema']==UPGRADE_SCHEMA and document['genesisHash']==policy['genesisHash'] and
            document['policyHash']==policy['policyHash'] and document['releaseManifestHash']==policy['releaseManifestHash'] and
            document['policyDigest']==policy_digest(policy) and
            document['base']==final and final['lastBlock']==OPEN_ENDED_BLOCK,
            'runtime upgrades do not extend the admitted policy')
    rows=document['upgrades']
    require(isinstance(rows,list) and 1<=len(rows)<=16,'invalid runtime upgrade count')
    previous=(final['firstBlock']-1,None,final['executionCodeHash'],final['metadataHash'])
    for row in rows:
        require(isinstance(row,dict) and set(row)==UPGRADE_FIELDS and type(row['enactmentBlock']) is int and
                previous[0]<row['enactmentBlock']<OPEN_ENDED_BLOCK-1 and row['enactmentBlock']>=policy['postForkAnchor']['block'] and
                all(isinstance(row[k],str) and HASH32.fullmatch(row[k]) for k in ('enactmentBlockHash','executionCodeHash','metadataHash')) and
                all(type(row[k]) is int and 0<=row[k]<=0xffffffff for k in ('previousSpecVersion','specVersion','transactionVersion')) and
                row['specVersion']>row['previousSpecVersion'] and previous[1] in (None,row['previousSpecVersion']) and
                row['executionCodeHash']!=previous[2] and row['metadataHash']!=previous[3],
                'invalid reviewed runtime upgrade')
        previous=(row['enactmentBlock'],row['specVersion'],row['executionCodeHash'],row['metadataHash'])


def verify_upgrade_inputs(parent,runtime):
    """Bind the reviewed upgrade witness to the unchanged account-creation scopes and the admitted live policy."""
    require(parent is not None and runtime.upgrades is not None and runtime.creations==parent.creations and
            runtime.counters==parent.counters and runtime.complete==parent.complete and
            runtime.incoming_manifest_sha==parent.incoming_manifest_sha and runtime.earlier_account_sha==parent.earlier_account_sha and
            runtime.account_stage==parent.account_stage and account_path(runtime)==account_path(parent),
            'upgrade runtime changed a protected scope')
    before=load(parent.app/'ops/runtime.json');after=load(runtime.app/'ops/runtime.json')
    require(after['previousRuntimeSha256']==parent.runtime_sha,'upgrade predecessor differs')
    verify_upgrade_inventory(before,after)
    verify_pins([(runtime.app/'release'/name,pin) for name,pin in after['files'].items()])
    require((runtime.app/'release/node_modules').resolve()==(parent.app/'release/node_modules').resolve(),
            'upgrade runtime changed its dependencies')
    upgrades=runtime.upgrades
    require(dict(runtime.receipt_pins).get(upgrades.file)==upgrades.sha256 and upgrades.file.is_relative_to(runtime.app/'inputs'),
            'runtime upgrades lack an admitted receipt')
    verify_pins([(upgrades.file,upgrades.sha256),(LIVE_POLICY,LIVE_POLICY_PIN)],1<<20)
    verify_upgrade_document(load(upgrades.file),load(LIVE_POLICY))


def verify_quote_plan(runtime):
    """Re-issue the original quote storage plan for the newest reviewed runtime, with its two-node review."""
    plan,upgrades=runtime.quotes,runtime.upgrades
    pins=dict(runtime.receipt_pins)
    stage=plan.review.parent.parent if plan is not None else None
    require(plan is not None and upgrades is not None and pins.get(plan.file)==plan.sha256 and
            pins.get(plan.review)==plan.review_sha256 and pins.get(ORIGINAL_QUOTE_PLAN)==ORIGINAL_QUOTE_PIN and
            pins.get(upgrades.file)==upgrades.sha256 and pins.get(runtime.incoming_verifier)==runtime.incoming_verifier_sha and
            plan.file==stage/'inputs'/plan.sha256/'quote-oracle.json' and runtime.incoming_verifier.parent==stage/'ops',
            'reviewed quote plan lacks an admitted receipt')
    verify_pins([(ORIGINAL_QUOTE_PLAN,ORIGINAL_QUOTE_PIN),(plan.file,plan.sha256),(plan.review,plan.review_sha256),
                 (upgrades.file,upgrades.sha256)],1<<20)
    old,new,review,document=(load(path) for path in (ORIGINAL_QUOTE_PLAN,plan.file,plan.review,upgrades.file))
    last=document['upgrades'][-1]
    require(list(old)==list(new)==list(QUOTE_FIELDS) and old['codeHash']==document['base']['executionCodeHash'] and
            new['codeHash']==last['executionCodeHash'] and type(new['height']) is int and new['height']>last['enactmentBlock'] and
            isinstance(new['block'],str) and HASH32.fullmatch(new['block']) is not None and
            all(new[k]==old[k] for k in QUOTE_FIELDS if k not in QUOTE_BINDING),
            'quote plan does not re-issue the original storage for the reviewed runtime')
    nodes=review.get('nodes')
    require(review.get('schema')==QUOTE_REVIEW_SCHEMA and review.get('planSha256')==plan.sha256 and
            review.get('previousPlanSha256')==ORIGINAL_QUOTE_PIN and review.get('runtimeUpgradesSha256')==upgrades.sha256 and
            review.get('changedFields')==list(QUOTE_BINDING) and review.get('unchangedStorageShapes') is True and
            review.get('bookDirectoryComplete') is True and all(review.get(k)==new[k] for k in QUOTE_BINDING) and
            review.get('witnessLayout')=={**QUOTE_WITNESS_LAYOUT,'runtimes':[last['previousSpecVersion'],last['specVersion']]} and
            isinstance(nodes,list) and all(isinstance(n,dict) for n in nodes) and
            len({n.get('endpoint') for n in nodes})==len(nodes)>=2 and
            all(n.get('blockHash')==new['block'] and n.get('codeHash')==new['codeHash'] and
                n.get('specVersion')==last['specVersion'] and n.get('transactionVersion')==last['transactionVersion'] and
                n.get('metadataHash')==last['metadataHash'] for n in nodes),
            'quote plan lacks its two-node runtime review')


def verify_upgrade_launch(runtime,parent):
    """Keep the predecessor command except for its code directory and the two exec-scoped upgrade inputs."""
    before=launcher_tokens(parent);after=launcher_tokens(runtime)
    for key,value in (('SORA_RECOVERY_RUNTIME_UPGRADES_FILE',str(runtime.upgrades.file)),
                      ('SORA_RECOVERY_RUNTIME_UPGRADES_SHA256',runtime.upgrades.sha256)):
        matches=[i for i,t in enumerate(after) if t.startswith(key+'=')]
        require(len(matches)==1 and after[matches[0]]==key+'='+value and
                0<matches[0]<after.index('/opt/node-v24.22.2-linux-x64/bin/node'), 'wrong runtime upgrade launcher argument')
        after.pop(matches[0])
    replacements={'--chdir='+str(parent.app/'release'):'--chdir='+str(runtime.app/'release'),
                  str(parent.app/'release/dist/src/combined.js'):str(runtime.app/'release/dist/src/combined.js')}
    require(all(before.count(k)==1 for k in replacements) and [replacements.get(t,t) for t in before]==after,
            'upgrade launcher changed a protected input')


def verified_counter_superset(old_bytes,new_bytes):
    """Verify canonical byte-for-byte retention of all original records and all three independent new day sources."""
    encode=lambda row:json.dumps(row,separators=(',',':'),ensure_ascii=False,allow_nan=False).encode()
    before=json.loads(old_bytes);after=json.loads(new_bytes)
    require(encode(before)==old_bytes and encode(after)==new_bytes,'counter manifest is not canonical JSON')
    prior=before.pop('days');current=after.pop('days')
    require(before==after and before['schema']=='pi-qualified-utc-counter-days-v1',
            'counter schema, recovery admission or fields changed')
    expected=ARCHIVED_DAY_SIZES.keys()|ADDED_COUNTER_DAYS.keys()
    require(len(prior)==6 and [r['day'] for r in prior]==sorted(ARCHIVED_DAY_SIZES) and len(current)==9 and
            [r['day'] for r in current]==sorted(expected), 'archive extension did not contain the exact ordered UTC dates')
    current_by_date={v['day']:v for v in current}
    for old in prior:
        require(encode(old)==encode(current_by_date[old['day']]),'previous cold UTC-day bytes changed')
    for date,pins in ADDED_COUNTER_DAYS.items():
        day=current_by_date[date]
        require((day['lastBlock']-day['firstBlock']+1,day['sourceArchiveSha256'],day['daySha256'],day['coldDecisionsSha256'])==pins,
                'extended UTC day lost independent source and decision binding')
    require(sum(r['lastBlock']-r['firstBlock']+1 for r in current)==119022,'unexpected nine-day source extent')

def verify_counter_extension(parent,runtime):
    """Require the same executable, roster, incoming and Burn intervals, and the approved additive counter source."""
    require(parent is not None and parent.counters is not None and parent.counters.extension_stage is None and
            runtime.runtime_sha==parent.runtime_sha and runtime.app==parent.app and
            runtime.earlier_account_sha==parent.earlier_account_sha and account_path(runtime)==account_path(parent) and
            runtime.incoming_manifest_sha==parent.incoming_manifest_sha and runtime.complete==parent.complete,
            'counter-only application changed a protected scope')
    old,new=parent.counters,runtime.counters
    require(old.sha256==ARCHIVED_COUNTER_PIN and new.sha256==EXTENDED_COUNTER_PIN and
            new.file==new.extension_stage/'inputs'/EXTENDED_COUNTER_PIN/'counters.json' and
            (new.file,new.sha256) in runtime.receipt_pins, 'unadmitted counter-only manifest')
    verify_pins([(old.file,old.sha256),(new.file,new.sha256)],1<<20)
    verified_counter_superset(old.file.read_bytes(),new.file.read_bytes())

def verify_counter_launch(runtime,parent):
    """Only two exec-local archived-counter values may differ from the admitted #110 launcher."""
    before=launcher_tokens(parent);after=launcher_tokens(runtime)
    old=parent.counters;new=runtime.counters
    desired={'STATS_ARCHIVED_COUNTER_FILE='+str(old.file):'STATS_ARCHIVED_COUNTER_FILE='+str(new.file),
             'STATS_ARCHIVED_COUNTER_SHA256='+old.sha256:'STATS_ARCHIVED_COUNTER_SHA256='+new.sha256}
    require(all(before.count(token)==1 for token in desired) and [desired.get(t,t) for t in before]==after,
            'counter-only launcher changed the executable or a previous scope')


def verify_archived_inventory(before, after):
    """The three read-side modules are the entire allowed runtime delta from the publication predecessor."""
    old,cur=before['files'],after['files']
    require(after['sourceBase']==before['sourceCommit'] and after['databaseId']==before['databaseId'] and
            after['permanentInode']==before['permanentInode'], 'archive runtime identity differs')
    require(set(old)<=set(cur) and {name for name,pin in cur.items() if old.get(name)!=pin}==ARCHIVED_JS and
            after['overlay']=={name:cur[name] for name in ARCHIVED_JS}, 'unexpected archive runtime overlay')

def verify_archived_inputs(prior,runtime):
    """Authenticate the selected six UTC days, original native launch context, and exact expansion of known participants."""
    require(prior is not None and prior.complete is not None and runtime.complete==prior.complete and
            runtime.incoming_manifest_sha==prior.incoming_manifest_sha, 'archive runtime changed the admitted bridge or Burn')
    before=load(prior.app/'ops/runtime.json');after=load(runtime.app/'ops/runtime.json')
    require(after['previousRuntimeSha256']==prior.runtime_sha, 'archive runtime predecessor changed')
    verify_archived_inventory(before,after)
    verify_pins([(runtime.app/'release'/name,pin) for name,pin in after['overlay'].items()])
    path=account_path(runtime);account=load(path);old=load(account_path(prior))
    require(runtime.earlier_account_sha==ARCHIVED_ROSTER_PIN and sha(path.read_bytes()+b'\n')==ARCHIVED_ROSTER_SOURCE_PIN,
            'earlier participant format or raw source differs')
    comparable=set(old)-{'knownOwnerDigests','witnessSha256'}
    require(set(account)==set(old) and all(account[k]==old[k] for k in comparable) and len(account['uncertain'])==6 and
            len(old['knownOwnerDigests'])==36 and len(account['knownOwnerDigests'])==len(set(account['knownOwnerDigests']))==338 and
            set(old['knownOwnerDigests'])<=set(account['knownOwnerDigests']), 'archive runtime regressed account coverage')
    counter=runtime.counters
    require(counter.sha256==ARCHIVED_COUNTER_PIN and (counter.file,counter.sha256) in runtime.receipt_pins,
            'unadmitted archived counter input')
    stats=load(counter.file);days=stats['days']
    require(stats['schema']=='pi-qualified-utc-counter-days-v1' and stats['admissionDigest']==account['admissionDigest'] and
            stats['fields']==['transactions','bridgeIncomingTransactions','bridgeOutgoingTransactions'] and len(days)==6 and
            {d['day']:d['lastBlock']-d['firstBlock']+1 for d in days}==ARCHIVED_DAY_SIZES,
            'wrong archived day source or counter dimensions')

def verify_complete_evidence(runtime):
    """Require the final published campaign and the two adjacent, independently sealed coverage segments."""
    scope=runtime.complete
    stage=STAGES / FINAL_CAMPAIGN_PIN
    historical_file=stage/'served-prefix.json'
    external=BASE/'campaign-proof-verified'/(FINAL_CAMPAIGN_PIN+'.json')
    # Individual controller receipts stay root:root 0640. The signed, read-only
    # publication report binds their verified data for unprivileged writer preflights.
    publication=scope.stage/'ops/campaign-admission.json'
    signed={path for path,digest in runtime.receipt_pins if re.fullmatch('[0-9a-f]{64}',digest)}
    require({publication,external} <= signed, 'missing final cold, permanent or cleanup admission')
    cutover=load(publication)
    require(cutover['manifestSha256']==cutover['accepted']['pin']==FINAL_CAMPAIGN_PIN and
            cutover['accepted']['pid']==cutover['permanentPid'] and cutover['pending'] is False and
            cutover['canaryStopped'] is True and cutover['cloneRemoved'] is True and
            cutover['temporaryRuleRemoved'] is True and 'post-cleanup' in cutover['results'],
            'wrong permanent final campaign or incomplete cleanup')
    approval=load(external)
    proof=cutover['cold']
    require(proof['nativeVerifiedBlocks']==proof['decodedBlocks']==471339 and proof['networkAccess'] is False and
            proof['externalApprovalSha256']==sha(external.read_bytes()), 'incomplete native final campaign readback')
    require(approval['manifestSha256']==FINAL_CAMPAIGN_PIN and approval['networkAccess'] is False and
            approval['verifiedThrough']==28191816 and
            approval['previousManifestSha256']=='65b67fcd9f4240fa46605ba4ac06fcf7fb94afe8e9f60f7c4b6f356578ba8ed1' and
            approval['piRawSourceSha256']==approval['mof2RawSourceSha256']=='5dea41302aaa344cea757d7587e413f48115aaf3c1f47e1feb65a9f3f4a7d9f4' and
            approval['archiveSha256']==approval['piArchiveSha256']=='07fdabfd6fa947da067c7f46d43c42efaaa0244aaff8c2baa279094d121ad268',
            'complete evidence lacks the final two-site cold reproduction')

    verify_pins([(historical_file,FINAL_CAMPAIGN_PIN),(scope.burn_file,FULL_POSTFORK_BURN_PIN),
                 (scope.incoming_file,runtime.incoming_manifest_sha),(scope.stage/'ops/full_before_campaign.py',scope.checker_sha)])
    override=LIVE_DIR / DATA_OVERRIDE
    trusted(override)
    require(override.read_bytes().splitlines()[0]==('# campaign-prefix '+FINAL_CAMPAIGN_PIN).encode(),
            'complete evidence needs the admitted final campaign')
    campaign=load(historical_file);recent=load(scope.burn_file);incoming=load(scope.incoming_file)
    require(all(campaign[k]==recent[k]==incoming[k] for k in ('genesisHash','policyHash','admissionDigest')),
            'complete evidence belongs to a different chain or policy')
    require(recent['schema']=='pi-public-burn-prefix-v1' and campaign['schema']=='pi-historical-burn-campaign-prefix-v1' and
            incoming['schema']=='pi-verified-incoming-bridge-v1' and len(incoming['segments'])==2,
            'wrong complete source contract')
    verify_pins([(scope.incoming_file.parent/'source.json',incoming['sourceSha256']),
                 (scope.burn_file.parent/'source.json',recent['sourceSha256'])])
    history,suffix=incoming['segments']
    require(history['first']['height']==campaign['startBlock']==27720478 and history['before']['hash']==campaign['startParentHash'] and
            history['last']['height']==campaign['throughBlock']==28191816 and
            history['last']['hash']==campaign['throughHash']==recent['startParentHash'] and
            history['last']['timestampMs']//1000==campaign['throughTimestamp'], 'wrong final historical boundary')
    require(history['last']==suffix['before'] and history['after']==suffix['first'] and
            suffix['first']['height']==recent['startBlock']==28191817 and
            suffix['last']['height']==recent['throughBlock']==28281699 and suffix['last']['hash']==recent['throughHash'] and
            suffix['last']['timestampMs']//1000==recent['throughTimestamp'] and not suffix['movements'],
            'wrong post-fork bridge or Burn boundary')
    require((recent['burnCount'],recent['burnedXor'],recent['tonswapCount'],recent['tonswapXor'])==(1,'10',0,'0'),
            'wrong sealed post-fork Burn seed')


def account_path(runtime):
    return (runtime.account_stage or runtime.app) / 'inputs' / runtime.earlier_account_sha / 'manifest.json'


def account_refresh_environment(runtime):
    """Actual process inputs for the qualified account-only layer, including its two inherited scopes."""
    require(runtime.account_stage is not None, 'no exec-scoped account source')
    result = {
        'STATS_EARLIER_ACCOUNT_FILE': str(account_path(runtime)),
        'STATS_EARLIER_ACCOUNT_SHA256': runtime.earlier_account_sha,
        'STATS_INCOMING_BRIDGE_FILE': str(runtime.complete.incoming_file if runtime.complete else
                                          INCOMING_APP / 'inputs' / runtime.incoming_manifest_sha / 'manifest.json'),
        'STATS_INCOMING_BRIDGE_SHA256': runtime.incoming_manifest_sha,
        'PUBLIC_BURN_HISTORY_PATH': str(runtime.complete.burn_file if runtime.complete else BURN_HISTORY_INPUT),
        'PUBLIC_BURN_HISTORY_SHA256': FULL_POSTFORK_BURN_PIN if runtime.complete else BURN_HISTORY_PIN,
    }
    if runtime.complete:
        result['PUBLIC_TONSWAP_CAMPAIGN_PATH']=str(STAGES/FINAL_CAMPAIGN_PIN/'served-prefix.json')
        result['PUBLIC_TONSWAP_CAMPAIGN_SHA256']=FINAL_CAMPAIGN_PIN
    if runtime.counters:
        result['STATS_ARCHIVED_COUNTER_FILE']=str(runtime.counters.file)
        result['STATS_ARCHIVED_COUNTER_SHA256']=runtime.counters.sha256
    if runtime.creations:
        result['STATS_ACCOUNT_CREATION_FILE']=str(runtime.creations.file)
        result['STATS_ACCOUNT_CREATION_SHA256']=runtime.creations.sha256
    if runtime.bridge_repair:
        repair, digest = runtime.bridge_repair
        result['ETH_BRIDGE_HISTORY_REPAIR_FILE'] = str(repair)
        result['ETH_BRIDGE_HISTORY_REPAIR_SHA256'] = digest
    if runtime.upgrades:
        result['SORA_RECOVERY_RUNTIME_UPGRADES_FILE']=str(runtime.upgrades.file)
        result['SORA_RECOVERY_RUNTIME_UPGRADES_SHA256']=runtime.upgrades.sha256
    if BACKLOG_RUNTIME is not None and runtime is BACKLOG_RUNTIME:
        result[BACKLOG_THRESHOLD[0]] = BACKLOG_THRESHOLD[1]
    return result


def launcher_tokens(layer):
    """Require one concrete effective env launcher in the immutable release drop."""
    lines=(LIVE_DIR/layer.drop_name).read_text().splitlines()
    commands=[shlex.split(line) for line in lines if line.startswith('ExecStart=/usr/bin/env ')]
    require(len(commands)==1,'ambiguous application launcher')
    return commands[0]

def verify_archived_launch(runtime, parent):
    """Only the code location, accepted account roster and two new counter parameters may differ."""
    cmd=launcher_tokens(runtime);before=launcher_tokens(parent)
    env=account_refresh_environment(runtime)
    for key in ('STATS_ARCHIVED_COUNTER_FILE','STATS_ARCHIVED_COUNTER_SHA256'):
        matches=[i for i,token in enumerate(cmd) if token.startswith(key+'=')]
        require(len(matches)==1 and cmd[matches[0]]==key+'='+env[key] and 0<matches[0]<cmd.index('/opt/node-v24.22.2-linux-x64/bin/node'),
                'wrong archive counter launcher argument')
        cmd.pop(matches[0])
    replacements={
        '--chdir='+str(parent.app/'release'):'--chdir='+str(runtime.app/'release'),
        str(parent.app/'release/dist/src/combined.js'):str(runtime.app/'release/dist/src/combined.js'),
        'STATS_EARLIER_ACCOUNT_FILE='+str(account_path(parent)):'STATS_EARLIER_ACCOUNT_FILE='+str(account_path(runtime)),
        'STATS_EARLIER_ACCOUNT_SHA256='+parent.earlier_account_sha:'STATS_EARLIER_ACCOUNT_SHA256='+runtime.earlier_account_sha,
    }
    require(all(before.count(k)==1 for k in replacements) and [replacements.get(t,t) for t in before]==cmd,
            'archive runtime changed inherited launcher or data inputs')


def verify_account_launch(runtime):
    """Only two new assignments may precede the existing #108 executable and arguments."""
    if runtime.upgrades:
        verify_creation_launch(CREATION_RUNTIME,COUNTER_EXTENSION_RUNTIME)
        verify_upgrade_launch(runtime,CREATION_RUNTIME)
        return
    if runtime.creations:
        verify_creation_launch(runtime,COUNTER_EXTENSION_RUNTIME)
        return
    if runtime.counters:
        if runtime.counters.extension_stage is not None:
            verify_counter_launch(runtime,ARCHIVED_RUNTIME)
        else:
            verify_archived_launch(runtime,COMPLETE_RUNTIME)
        return
    parent = ACCOUNT_REFRESH_RUNTIME if runtime.complete else PARTICIPATION_RUNTIME
    require(parent is not None and runtime.app==parent.app and runtime.runtime_sha==parent.runtime_sha,
            'data-only selection changed the executable')
    if runtime.complete:
        require(runtime.earlier_account_sha==parent.earlier_account_sha and account_path(runtime)==account_path(parent),
                'complete evidence changed the qualified account scope')
    else:
        require(runtime.incoming_manifest_sha==parent.incoming_manifest_sha,'account-only incoming scope changed')
    prior=launcher_tokens(parent)
    command=launcher_tokens(runtime)
    fields=('STATS_INCOMING_BRIDGE_', 'PUBLIC_BURN_HISTORY_') if runtime.complete else ('STATS_EARLIER_ACCOUNT_',)
    expected={k:v for k,v in account_refresh_environment(runtime).items() if k.startswith(fields)}
    for key,value in expected.items():
        arg=key+'='+value
        keys=[index for index,token in enumerate(command) if token.startswith(key+'=')]
        require(len(keys)==1 and command[keys[0]]==arg, 'wrong exec-scoped account argument')
        program=next((i for i,t in enumerate(command[1:],1) if not t.startswith('-') and '=' not in t),0)
        require(0 < keys[0] < program, 'account assignment is outside env command')
        command.pop(keys[0])
    require(command==prior, 'account-only launcher differs from its executable predecessor')


def verify_account_process(runtime, raw):
    """Read the real worker environment after the exec-only account override takes effect."""
    for key,value in account_refresh_environment(runtime).items():
        fields=[item for item in raw.split(b'\0') if item.startswith((key+'=').encode())]
        require(fields==[(key+'='+value).encode()], 'incorrect active process data selection: '+key)


def incoming_chain(runtime):
    if BACKLOG_RUNTIME is not None and runtime is BACKLOG_RUNTIME:
        return (*incoming_chain(BRIDGE_RUNTIME), runtime)
    if BRIDGE_RUNTIME is not None and runtime is BRIDGE_RUNTIME:
        return (*incoming_chain(WITNESS_RUNTIME), runtime)
    if WITNESS_RUNTIME is not None and runtime is WITNESS_RUNTIME:
        return (*incoming_chain(UPGRADE_RUNTIME), runtime)
    if UPGRADE_RUNTIME is not None and runtime is UPGRADE_RUNTIME:
        require(CREATION_RUNTIME is not None,'upgrade profile needs the account-creation predecessor')
        return (*incoming_chain(CREATION_RUNTIME),UPGRADE_RUNTIME)
    if CREATION_RUNTIME is not None and runtime is CREATION_RUNTIME:
        require(COUNTER_EXTENSION_RUNTIME is not None,'creation profile needs the complete counter predecessor')
        return (*incoming_chain(COUNTER_EXTENSION_RUNTIME),CREATION_RUNTIME)
    if COUNTER_EXTENSION_RUNTIME is not None and runtime is COUNTER_EXTENSION_RUNTIME:
        require(ARCHIVED_RUNTIME is not None,'counter extension needs the archived-counter predecessor')
        return (*incoming_chain(ARCHIVED_RUNTIME),COUNTER_EXTENSION_RUNTIME)
    if ARCHIVED_RUNTIME is not None and runtime is ARCHIVED_RUNTIME:
        require(COMPLETE_RUNTIME is not None,'archive profile needs the complete predecessor')
        return (*incoming_chain(COMPLETE_RUNTIME),ARCHIVED_RUNTIME)
    if COMPLETE_RUNTIME is not None and runtime is COMPLETE_RUNTIME:
        return (INCOMING_RUNTIME, EXTENDED_RUNTIME, PARTICIPATION_RUNTIME, ACCOUNT_REFRESH_RUNTIME, COMPLETE_RUNTIME)
    if ACCOUNT_REFRESH_RUNTIME is not None and runtime is ACCOUNT_REFRESH_RUNTIME:
        return (INCOMING_RUNTIME, EXTENDED_RUNTIME, PARTICIPATION_RUNTIME, ACCOUNT_REFRESH_RUNTIME)
    if PARTICIPATION_RUNTIME is not None and runtime is PARTICIPATION_RUNTIME:
        return (INCOMING_RUNTIME, EXTENDED_RUNTIME, PARTICIPATION_RUNTIME)
    if EXTENDED_RUNTIME is not None and runtime is EXTENDED_RUNTIME:
        return (INCOMING_RUNTIME, EXTENDED_RUNTIME)
    return (INCOMING_RUNTIME,) if runtime is INCOMING_RUNTIME else ()


PRIVATE_LAUNCH = 'zzzz-campaign-private-launch.conf'


def legacy_runtime():
    return Runtime(APP, BASELINE_UNIT, RUNTIME, DROP_PINS[BASELINE_UNIT])


def selected_runtime():
    """An unknown additional startup drop-in never selects an implicit application."""
    for current in (BACKLOG_RUNTIME, BRIDGE_RUNTIME, WITNESS_RUNTIME, UPGRADE_RUNTIME, CREATION_RUNTIME, COUNTER_EXTENSION_RUNTIME, ARCHIVED_RUNTIME, COMPLETE_RUNTIME, ACCOUNT_REFRESH_RUNTIME, PARTICIPATION_RUNTIME, EXTENDED_RUNTIME, INCOMING_RUNTIME):
        if current is not None and (LIVE_DIR / current.drop_name).exists():
            return current
    return legacy_runtime()


def runtime_drop_pins(runtime):
    pins = dict(DROP_PINS)
    for layer in incoming_chain(runtime):
        pins[layer.drop_name] = layer.drop_sha
    return pins


def verify_pins(paths, limit=64<<20):
    for item, pin in paths:
        trusted(item)
        info = item.stat()
        require(stat.S_ISREG(info.st_mode) and 0 < info.st_size <= limit, 'unexpected runtime file extent: ' + str(item))
        require(sha(item.read_bytes()) == pin, 'unexpected runtime file: ' + str(item))


def verified_runtime():
    """Authenticate the full executable and data selection, including on cold boot before the writer runs."""
    runtime = selected_runtime()
    base = UNITS / LIVE
    pins = runtime_drop_pins(runtime)
    actual = {f.name for f in LIVE_DIR.glob('*.conf')} - {DATA_OVERRIDE}
    require(actual == set(pins), 'Pi unit config differs')
    verify_pins([(base, BASE_UNIT_PIN),
                 *((LIVE_DIR / name, pin) for name, pin in pins.items()),
                 (APP / 'ops/runtime.json', RUNTIME), (APP / 'ops/verify_api.py', VERIFY_API_PIN),
                 (BASE / 'kasumi-20261109/tools/kasumi-live.node', NATIVE_PIN)])
    for layer in incoming_chain(runtime):
        require(layer.incoming_verifier and layer.incoming_verifier_sha and
                re.fullmatch('[a-f0-9]{64}', layer.incoming_manifest_sha or '') and
                any(digest == layer.incoming_manifest_sha for _, digest in layer.receipt_pins),
                'incomplete runtime admission')
        if layer.earlier_account_sha:
            account = account_path(layer)
            require((account,layer.earlier_account_sha) in layer.receipt_pins, 'missing earlier-account manifest admission')
        receipts = layer.receipt_pins
        if layer.bridge_repair:
            require(layer.bridge_repair in receipts, 'missing bridge repair receipt')
            verify_pins([layer.bridge_repair], limit=16 << 20)
            receipts = tuple(item for item in receipts if item != layer.bridge_repair)
        verify_pins([(layer.app / 'ops/runtime.json', layer.runtime_sha),
                     (layer.incoming_verifier, layer.incoming_verifier_sha), *receipts], limit=1<<20)
    backlog = BACKLOG_RUNTIME is not None and runtime is BACKLOG_RUNTIME
    # The bridge and backlog layers keep the witness layer's decoder, runtime upgrades and quote plan.
    decoder = WITNESS_RUNTIME if runtime is BRIDGE_RUNTIME or backlog else runtime
    if runtime.account_stage is not None:
        verify_pins([(BURN_HISTORY_INPUT, BURN_HISTORY_PIN)])
        verify_account_launch(UPGRADE_RUNTIME if decoder is WITNESS_RUNTIME else runtime)
        if decoder is WITNESS_RUNTIME:
            verify_witness_launch(UPGRADE_RUNTIME, decoder)
    if runtime.complete:
        verify_complete_evidence(COMPLETE_RUNTIME if runtime.counters else runtime)
    if runtime.counters:
        if runtime.counters.extension_stage is None:
            verify_archived_inputs(COMPLETE_RUNTIME,runtime)
        else:
            verify_archived_inputs(COMPLETE_RUNTIME,ARCHIVED_RUNTIME)
            verify_counter_extension(ARCHIVED_RUNTIME,COUNTER_EXTENSION_RUNTIME if runtime.creations else runtime)
    if runtime.creations:
        verify_creation_inputs(COUNTER_EXTENSION_RUNTIME,CREATION_RUNTIME if runtime.upgrades else runtime)
    if runtime.upgrades:
        verify_upgrade_inputs(CREATION_RUNTIME, UPGRADE_RUNTIME if decoder is WITNESS_RUNTIME else runtime)
        if decoder is WITNESS_RUNTIME:
            verify_appended_witness(load(UPGRADE_RUNTIME.upgrades.file), load(decoder.upgrades.file), load(LIVE_POLICY))
    if runtime.quotes:
        verify_quote_plan(runtime)
    if runtime is BRIDGE_RUNTIME or backlog:
        # The bridge drop-in stays installed beneath the backlog layer, which derives its launcher from it.
        verify_bridge_release(WITNESS_RUNTIME, BRIDGE_RUNTIME)
    if backlog:
        verify_backlog_release(BRIDGE_RUNTIME, runtime)
    return runtime


ORIGIN = Path('/etc/nginx/migration-generations/final-six-20261104/snippets/pi-locations.conf')
ORIGIN_PIN = 'bf00521153352a859b28133480b15ec684e5ccc7db2d59ddbf3c6aee45e3d17d'
RULE = 'pi-campaign-data-admission-v1'
PERM = b'proxy_pass http://127.0.0.1:4039;'
TEMP = b'proxy_pass http://127.0.0.1:4040;'

def require(condition, message):
    if not condition:
        raise ValueError(message)

def sha(content):
    return hashlib.sha256(content).hexdigest()

def trusted(path):
    """Reject intermediate symlinks and paths that can be modified without root."""
    for item in (path, *path.parents):
        info = item.lstat()
        require(info.st_uid == 0 and not info.st_mode & 0o022 and not stat.S_ISLNK(info.st_mode),
                f'untrusted path: {item}')

def run(*args, timeout=90):
    return subprocess.check_output(args, text=True, timeout=timeout).strip()

def active(name):
    return run('systemctl', 'show', name, '-p', 'ActiveState', '--value') == 'active'

def atomic(path, data, mode=0o644):
    """Persist a whole file and its directory entry across interruption."""
    fd, tmp = tempfile.mkstemp(prefix='.admission-', dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as out:
            os.fchmod(out.fileno(), mode)
            out.write(data)
            out.flush()
            os.fsync(out.fileno())
        os.replace(tmp, path)
        sync_directory(path.parent)
    finally:
        Path(tmp).unlink(missing_ok=True)

def sync_directory(path):
    fd=os.open(path,os.O_RDONLY|os.O_DIRECTORY)
    try: os.fsync(fd)
    finally: os.close(fd)

def load(path):
    return json.loads(path.read_bytes())

def record(path, value):
    atomic(path, (json.dumps(value, sort_keys=True) + '\n').encode(), 0o640)

def checked_host():
    runtime = verified_runtime()
    base = UNITS / LIVE
    expected = {str(LIVE_DIR/n) for n in runtime_drop_pins(runtime)}
    if (LIVE_DIR/DATA_OVERRIDE).exists():expected.add(str(LIVE_DIR/DATA_OVERRIDE))
    actual=set(run('systemctl','show',LIVE,'-p','DropInPaths','--value').split())
    require(actual==expected,'unexpected effective systemd override')
    require(run('systemctl','show',LIVE,'-p','FragmentPath','--value')==str(base),'unexpected Pi unit')
    require(active(HOLD) and active(LIVE),'Pi writer or rollback hold unavailable')

def worker_identity(unit, database):
    pid=int(run('systemctl','show',unit,'-p','MainPID','--value'))
    proc=Path('/proc')/str(pid)
    runtime = verified_runtime()
    require(pid>1 and (proc/'cwd').resolve()==runtime.app/'release','unexpected writer executable root')
    if runtime.account_stage is not None:
        verify_account_process(runtime,(proc/'environ').read_bytes())
    require(str(BASE/'kasumi-20261109/tools/kasumi-live.node') in (proc/'maps').read_text(),'native Kasumi is missing')
    require(os.path.samestat((proc/'root'/str(DB)[1:]).stat(),database.stat()), 'wrong writer database mount')
    require((database/'MANIFEST').read_bytes()[24:40].hex()==DB_ID,'wrong Kasumi identity')
    inodes=set()
    for f in database.iterdir():
        try:st=f.stat()
        except FileNotFoundError:continue
        if stat.S_ISREG(st.st_mode):inodes.add((st.st_dev,st.st_ino))
    handles=0
    for fd in (proc/'fd').iterdir():
        try:st=fd.stat()
        except FileNotFoundError:continue
        handles+=int((st.st_dev,st.st_ino) in inodes)
    require(handles>0,'writer has no open files in the selected database')
    return pid

def routing_files():
    """The only permissible on-disk routing bytes are the known permanent and private variants."""
    trusted(ORIGIN)
    raw=ORIGIN.read_bytes()
    if sha(raw)==ORIGIN_PIN:
        original=raw
    else:
        require(raw.count(TEMP)==1 and PERM not in raw,'unrecognized nginx upstream')
        original=raw.replace(TEMP,PERM)
    require(sha(original)==ORIGIN_PIN and original.count(PERM)==1,'unexpected nginx configuration')
    return original,original.replace(PERM,TEMP)

def set_route(expected, data):
    require(ORIGIN.read_bytes()==expected and not ORIGIN.is_symlink(),'nginx changed concurrently')
    st=ORIGIN.stat()
    require(st.st_uid==0 and st.st_gid==0,'unexpected nginx config owner')
    atomic(ORIGIN,data,stat.S_IMODE(st.st_mode))

def reload_nginx():
    run('nginx','-t')
    run('systemctl','reload','nginx')

def route_to_shadow(confirm):
    """Keep the candidate upstream installed until nginx actually serves it; a successful HUP is asynchronous."""
    original,temp=routing_files()
    set_route(original,temp)
    try:
        reload_nginx()
        return confirm()
    finally:
        set_route(temp,original)

def rule_handles():
    lines=[s for s in run('nft','-a','list','chain','inet','mof_web_egress','output').splitlines()
           if f'comment "{RULE}"' in s]
    require(len(lines)<=1,'duplicate temporary nginx egress')
    if not lines:return []
    s=lines[0]
    require('meta skuid 33' in s and 'oifname "lo"' in s and 'ip daddr 127.0.0.1 tcp dport 4040 accept' in s,'unexpected temporary rule')
    return [re.search(r'# handle (\d+)$',s).group(1)]

def allow_shadow():
    require(not rule_handles(),'temporary nginx route already exists')
    run('nft','insert','rule','inet','mof_web_egress','output','meta','skuid','33','oifname','lo','ip','daddr','127.0.0.1','tcp','dport','4040','accept','comment','"'+RULE+'"')
    require(len(rule_handles())==1,'temporary nginx route missing')

def clear_rule():
    for handle in rule_handles():
        run('nft','delete','rule','inet','mof_web_egress','output','handle',handle)
