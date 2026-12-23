"""Run the staged Stats backlog layer privately on a clone of the admitted live Kasumi database, before activation.

The campaign controller's private canary runs whatever `verified_runtime()` selects from the installed drop-ins, so it
reaches `zz-116-stats-backlog.conf` only after activation. This tool is its pre-activation counterpart. It evaluates
the installed controller as if the staged `zz-116` were installed: `h.LIVE_DIR` is pointed at a root-owned copy of the
installed drop-ins plus the staged one, and the controller's own `verified_runtime()`, `private_drop()`,
`private_launch()`, `override(pin, True)` and `worker_identity()` run unchanged against it. The private unit carries
exactly the files `start_canary()` would write for `BACKLOG_RUNTIME`, under its own unit name and ports, with loopback
listeners, plus one read-only bind of that copy over the drop-in directory so its own preflights, run by systemd as
the service user, select the backlog layer exactly as they will after activation.

It never writes the installed drop-in directory, the controller, nginx or the live writer. Run every command as root
from a root-owned checkout with umask 0022, with the admission timer stopped (operator procedure:
docs/reports/stats-backlog-layer-20261125.md §8.11.2):

    /usr/bin/python3 -B -I -S ops/stats-backlog/private-rehearsal.py check --startup-hooks-sha256 <digest>
    /usr/bin/python3 -B -I -S ops/stats-backlog/private-rehearsal.py start --startup-hooks-sha256 <digest>
    /usr/bin/python3 -B -I -S ops/stats-backlog/private-rehearsal.py status [--wait-caught-up S | --wait-session S]
    /usr/bin/python3 -B -I -S ops/stats-backlog/private-rehearsal.py pause
    /usr/bin/python3 -B -I -S ops/stats-backlog/private-rehearsal.py resume [--wait S]
    /usr/bin/python3 -B -I -S ops/stats-backlog/private-rehearsal.py compare
    /usr/bin/python3 -B -I -S ops/stats-backlog/private-rehearsal.py halt
    /usr/bin/python3 -B -I -S ops/stats-backlog/private-rehearsal.py reference
    /usr/bin/python3 -B -I -S ops/stats-backlog/private-rehearsal.py offline-compare
    /usr/bin/python3 -B -I -S ops/stats-backlog/private-rehearsal.py rollback --startup-hooks-sha256 <digest>
    /usr/bin/python3 -B -I -S ops/stats-backlog/private-rehearsal.py cleanup
    /usr/bin/python3 -B -I -S ops/stats-backlog/private-rehearsal.py stop

`stop` checks the journal's writers first and then its helpers. It reports each unresolved unit and exits nonzero on a
partial stop. The journal and every file stay for `cleanup`, even with a full receipt area. `--owner <token>` before the command binds a run
to one launch: `start` records it in the journal, and every command given one refuses a run recorded with another or
none. `check`, `start` and `rollback` take `--startup-hooks-sha256 <digest>` and then refuse, before they write
anything, unless the interpreter's startup-hook inventory is complete and exactly the reviewed one.

`live` reads live writer health without a journal. `absence` inventories rehearsal resources without modifying them.
`precheck` reads, before anything is stopped, what `check` and `start` would refuse only afterwards: the retained receipt
history, the service's declared environment names, the live unit's prerequisites, the mounts, the ports and the memory.
`--legacy-run-sha256 <digest>` before the command admits one retained run of the earlier tool by the owner-approved
digest of its complete record, as `precheck` prints it.
`check` creates a temporary inspection view and removes it. `status` and `compare` read both writers and write receipts; while waiting, `status` stops the
private writer (under the controller lock, after proving it is this run's) if the live writer is unready, stale or
falls behind. `start` records its journal before it creates anything, and every stop and removal first proves that
what it acts on is what the journal recorded, so `cleanup` removes exactly what this tool created and nothing else.
Only `check`, `start` and `rollback` load controller code. Requests to the live writer are paced, because it shares its
per-peer rate limit with nginx.

After the session, complete history equality is checked offline: `halt` stops the private writer gracefully at an
idle moment and at once copies the live database into the run's receipt area with clone.py's protocol (the pinned
database-copy.py, which also makes the initial clone; `reference` retries that copy), and `offline-compare` runs the
pinned comparator as its own dynamic user, sandboxed, on both sealed databases. `rollback` then restarts the same
session-written clone under the installed bridge-history selection; after it catches up, `halt` and
`offline-compare` run again for the same session interval. A run recorded by the previous tool (db0958ae, journal v3)
is never continued or removed by this one: that tool's own cleanup removes it.
"""
import argparse
import base64
import concurrent.futures
import contextlib
import errno
import fcntl
import hashlib
import types
import json
import os
import pwd
import re
import shlex
import shutil
import signal
import stat
import struct
import subprocess
import sys
import threading
import time
import math
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

sys.dont_write_bytecode = True

# Mirrors of host.py paths. load_controller() requires the installed controller to agree; cleanup needs no controller.
BASE = Path('/srv/services/pi-stats-recovery-20261107')
STATE = BASE / 'campaign-admission-v1'
CODE = STATE / 'release'
STAGES = STATE / 'stages'
LOCK = STATE / 'controller.lock'
PENDING = STATE / 'pending.json'
DB = BASE / 'kasumi-20261109/data/live'
LIVE = 'pi-canonical-stats-live.service'
LIVE_DIR = Path('/etc/systemd/system') / (LIVE + '.d')
CANARY = 'pi-campaign-data-canary.service'
HOST_RUN = Path('/run')
VOLATILE = HOST_RUN / 'systemd/system'
# The installed controller inventory that admits the backlog layer (§7 step 3 installs it).
CONTROLLER_INVENTORY = '6effeb2f6324aa5bae6fdc095225190d20fea212609d6fa8eb767ad19642ad8f'
DATABASE_ID = '928d76efeca14250869ae22c31854c11'
SCHEMA = 'pi-stats-backlog-private-rehearsal-v4'
# A run recorded by the previous tool (db0958ae) is refused as a whole: its own cleanup removes it.
LEGACY_SCHEMA = 'pi-stats-backlog-private-rehearsal-v3'
PHASES = ('cloning', 'unit', 'starting', 'running', 'pausing', 'paused', 'resuming', 'resumed', 'stopping', 'stopped', 'failed',
          'halting', 'halted', 'rollback-unit', 'rollback-starting', 'rollback-running', 'rollback-halting', 'rollback-halted',
          'rollback-stopping', 'rollback-stopped', 'rollback-failed')
# The comparison receipt this tool writes (compare.json); halt accepts no other.
COMPARE_SCHEMA = 'pi-stats-backlog-private-compare-v2'
UNIT = 'pi-stats-backlog-rehearsal.service'
# The retained run of the earlier tool (db0958ae2b6b..., 28 November) whose closure predates the fields this tool
# requires. It is admitted only by the owner-approved digest of its complete record (--legacy-run-sha256); without one,
# or with any other content, it is refused before anything is stopped. No other run is ever admitted this way.
LEGACY_RUN = '20261128T023736Z'
LEGACY_CLOSURE = frozenset(('time', 'removedUnitFiles', 'removedClone', 'removedView', 'unitLoadState', 'unexplained', 'finalPhase', 'error',
                            'stopped'))
# Every transient unit and the rollback unit of a run share this prefix, so one listing finds any that remain.
TRANSIENT_PREFIX = 'pi-stats-backlog-rehearsal-'
COPIER_PREFIX = TRANSIENT_PREFIX + 'clone-'
ROLLBACK_UNIT = TRANSIENT_PREFIX + 'rollback.service'
ROUNDS = ('session', 'rollback')
THRESHOLD = 64
UNIT_DIR = VOLATILE
VIEW = Path('/run/pi-stats-backlog-rehearsal/installed-view')
# check and start compute the as-installed selection in this fixed directory; one an interruption left is removed by
# the next check, start or cleanup (it only ever holds copies of drop-ins, and no unit binds it).
INSPECT_VIEW = Path('/run/pi-stats-backlog-rehearsal/inspect-view')
# The rollback unit's view: exactly the installed drop-ins, so its preflights select the bridge layer.
ROLLBACK_VIEW = Path('/run/pi-stats-backlog-rehearsal/rollback-view')
PROC = Path('/proc')
LAUNCH = 'zzzz-stats-backlog-rehearsal-launch.conf'
RECEIPTS = BASE / 'stats-backlog-rehearsal'
ADMISSION = 'pi-campaign-prefix-admission.service'
TIMER = 'pi-campaign-prefix-admission.timer'
# The live writer listens on 4039/9469 and the controller canary on 4040/9470. Nginx can only ever be routed to
# 4039 or 4040 (host.routing_files), and both rehearsal listeners are bound to loopback.
LIVE_API = 4039
CANARY_PORTS = ('PORT=4040 ', 'PORT=9470 ')
API, METRICS = 4041, 9471
LOOPBACK = '127.0.0.1'
# The private writer indexes only finalized blocks, so the finalized head read after the freeze bounds its height;
# the margin covers that head being stale or finality advancing in a batch. An underestimate shows as no session (the
# writer's own session line reports the exact backlog), never as a false pass.
MARGIN = 8
CAUGHT_UP = 2
BLOCK_SECONDS = 6
MIN_FREE = 16 << 30
COMPARE_SECONDS = 3600
THAW_ARTIFACT_SECONDS = 60
THAW_ARTIFACT = re.compile(r'Failed to (index finalized block \d+|drain finalized blocks)')
# The private writer must lose any contest for the host with the live writer: a heap of up to 6 GiB under a hard
# cap, the kernel's first OOM choice, and low CPU and IO weight. Starting needs that cap in available memory.
RESOURCES = {'OOMScoreAdjust': '1000', 'MemoryMax': str(7 << 30), 'CPUWeight': '20', 'IOWeight': '20'}
# The base unit waits for ever for its writer to stop and never kills it (TimeoutStopSec=infinity, SendSIGKILL=no). The
# private units run on a disposable clone beside the live writer, and one that ignores SIGTERM must end: systemd kills it
# within the client's STOP_TIMEOUT. A killed writer never passes a halt (clean_halt).
STOPPING = {'SendSIGKILL': 'yes', 'TimeoutStopSec': '165'}
STOPPING_SHOWN = {'SendSIGKILL': 'yes', 'TimeoutStopUSec': '2min 45s', 'TimeoutStopFailureMode': 'terminate', 'KillMode': 'control-group'}
MIN_MEMORY = 7 << 30
# While status waits, it stops the private writer if the live writer falls this far behind on consecutive reads.
LIVE_LAG_LIMIT, LIVE_LAG_READS = 10, 3
MEMINFO = Path('/proc/meminfo')
# The live writer counts requests per peer, and nginx reaches it from the same loopback peer: stay well inside it.
LIVE_RATE, LIVE_BURST = 2.0, 10
BURN_START = 28191817
CAMPAIGN_FIELDS = ('startBlock', 'throughBlock', 'throughTimestamp', 'burnCount', 'burnedXor', 'tonswapCount', 'tonswapXor')
CLONE_TIMEOUT = 1800
START_TIMEOUT = 660
STOP_TIMEOUT = 180
IDENTITY_TIMEOUT = 300
MAX_PAGES = 400
IDLE = ('inactive', 'failed')
RUN_ID = re.compile(r'[0-9]{8}T[0-9]{6}Z')
OWNER_TOKEN = re.compile(r'[0-9a-f]{32}')
# The launch a run belongs to (--owner): start records it, and every command given one requires it of the journal.
OWNER = {'token': None, 'baseline': None, 'imports': None, 'legacy': None}
HEX = re.compile(r'[0-9a-f]{64}')
BLOCK_HASH = re.compile(r'0x[0-9a-f]{64}')

# --- The offline comparison ---------------------------------------------------------------------------------------
# The staged backlog release supplies the comparator's decoder (its dist); it is mirrored here, load_controller()
# requires the controller to agree, and offline-compare verifies it against its pinned inventory without controller
# code. The comparator's node binary is not assumed: start reads it from the private launcher (the staged zz-116
# command) and journals it, and rollback requires the bridge launcher to name the same binary.
BACKLOG_STAGE = BASE / 'stats-backlog-20261125'
BACKLOG_RELEASE = BACKLOG_STAGE / 'release'
BACKLOG_INVENTORY_PIN = '794142192a6b3cef44bdb511da7e3b3e97ba0011dd632a9ed172b2a1f16eeccd'  # ops/runtime.json
BRIDGE_RELEASE = BASE / 'bridge-history-20261120/release'
NODE_PATH = re.compile(r'/[A-Za-z0-9._/+-]*/node')
NODE_HEAP = '--max-old-space-size=6144'
HERE = Path(__file__).resolve().parent
OFFLINE = HERE / 'offline-compare'
COPIER_SCRIPT = 'database-copy.py'
COPIER_PIN = '8b1fc375669e07bd0c8dc02a01fd3a4c347da62029823017890c1cf090d43783'
# The comparator's files keep their layout (its TOOL_FILES) under ops/stats-backlog/offline-compare; the addon is the
# read-only Kasumi binding for this host. Every command that starts or continues a run (check, start, halt, reference,
# offline-compare, rollback) refuses while any value here is not a sha256 digest.
#   - The addon: the linux-x64-gnu build of read-only binding commit 163b75b2c858c4e48530b92f62f1a98440acd240
#     (kasumi_live_node.node, 1,371,432 bytes, an x86-64 ELF shared object), copied in as kasumi-live-readonly.node.
#   - The seven comparator files: PLACEHOLDERS until the final comparator commit on the writer branch
#     (claude/stats-backlog-writer-fix-20261125). Each is one line: replace its value with the file's sha256 at that
#     commit; ops/stats-backlog/assemble-rehearsal-bundle.py then copies the files from that commit and verifies them.
COMPARATOR = 'compare.mjs'
ADDON = 'kasumi-live-readonly.node'
OFFLINE_PINS = {
    COMPARATOR: 'PLACEHOLDER: sha256 of ops/stats-backlog/offline-compare/compare.mjs',
    'lib/allowlist.mjs': 'PLACEHOLDER: sha256 of ops/stats-backlog/offline-compare/lib/allowlist.mjs',
    'lib/canonical.mjs': 'PLACEHOLDER: sha256 of ops/stats-backlog/offline-compare/lib/canonical.mjs',
    'lib/engine.mjs': 'PLACEHOLDER: sha256 of ops/stats-backlog/offline-compare/lib/engine.mjs',
    'lib/evidence.mjs': 'PLACEHOLDER: sha256 of ops/stats-backlog/offline-compare/lib/evidence.mjs',
    'lib/kasumi.mjs': 'PLACEHOLDER: sha256 of ops/stats-backlog/offline-compare/lib/kasumi.mjs',
    'lib/release.mjs': 'PLACEHOLDER: sha256 of ops/stats-backlog/offline-compare/lib/release.mjs',
    ADDON: 'b15f22b0850f6fd293ce9fd739dc7ed547154584843b896ce09f4377b6193f85',
}
# Where the bundle's helper files come from, for assemble-rehearsal-bundle.py: the comparator's directory at its
# commit, and the addon's build (checked as an x86-64 ELF shared object of exactly this size). The binding's own Node
# suite at that commit (its `test` file, self-contained) travels beside it, for the operator to run against this addon
# on the host's Node before the rehearsal (report §8.11.2 step 1).
COMPARATOR_SOURCE = 'ops/stats-backlog/offline-compare'
ADDON_SOURCE = {'commit': '163b75b2c858c4e48530b92f62f1a98440acd240', 'target': 'linux-x64-gnu', 'file': 'kasumi_live_node.node',
                'bytes': 1371432, 'test': {'path': 'crates/kasumi-live-node/tests/live.mjs',
                                           'sha256': '45c3647f8b1e1c93485d95d26eff59b9d71bdebed608602318d85f76653e0c30'}}
ADDON_TEST = 'ops/stats-backlog/addon-test/live.mjs'
# The comparator's receipt schema, and the options that name a catch-up window whose chart samples a backfill skips.
RECEIPT_SCHEMA = 'polkaswap-stats-backlog-offline-compare-v1'
# Production preflights that the controller's private_drop() leaves unchanged and that were reviewed as safe in the
# private unit's namespace (its database bind mount and view): the exact command as systemd resolves it, mapped to the
# unit file it comes from (a drop-in name, or 'base unit') with that file's sha256, the raw directive (which carries no
# execution flag), the program it runs with that program's sha256, and the review.
#
# Operator decision of 28 November 2026: exactly the nine production preflights of the 9 November layers, as Pi's
# read-only diagnostic recorded them (ops/stats-backlog/verification-20261128/production/, from diag3.out: each command
# is systemd's resolved ExecStartPreEx argv with empty flags; each drop-in sha256 equals the controller's own
# runtime_drop_pins; each program sha256 is the script diag3.out printed in full). The review of every script:
SAFE_PRODUCTION_COMMON = (
    'A review of the script bodies. In production mode the script only reads files under /srv/services/pi-stats-recovery-20261107 and prints one JSON '
    'line: its runtime manifest <layer>/ops/runtime.json, whose sha256 must be the pinned argument; the release file set '
    '(every file under release/dist, plus package.json and yarn.lock) against that manifest, and every file\'s sha256; '
    'release/node_modules resolving to release-v3-calendar/node_modules; root ownership with no group or other write '
    'and no symbolic link for the manifest, the script and every file it reads; and the immutable Burn prefix pin '
    '(burn-activity-20261109/ops/prefix.env naming prefix.json and its sha256). It opens no database, touches no '
    'service, process or network, and writes nothing. Its private mode is not used: it requires the layer\'s own '
    '<layer>/canary/live to be the mounted database (same inode as kasumi-20261109/data/live), and the private unit '
    'mounts the campaign stage\'s clone instead, which the campaign preflight (controller.py preflight ... private) and '
    'the incoming-private preflights verify. Production mode never reads the database path, so the clone mount does '
    'not change what it checks. The interpreter (/usr/bin/python3 -I, which keeps the system site directories) and its '
    'system-wide startup hooks are the host\'s and not part of this review: check reports them (interpreter) for the '
    'operator, and no mount of the unit may cover the interpreter or a program.')
PRIVATE_SAFE_PRODUCTION = {
    '/usr/bin/python3 -I /srv/services/pi-stats-recovery-20261107/burn-activity-20261109/ops/preflight.py '
    '6ed306342563791cf1cc089af47d41fd7679bb6ab67c6b698ddaefbd1f1ad58d production': {
        'source': '96-public-burn.conf', 'sha256': 'b7d1583d2eaa0a20a1af175d75f0075e7bbd5922c86b1f1fb78ca9a71a1b75d0', 'line': 3,
        'directive': '/usr/bin/python3 -I /srv/services/pi-stats-recovery-20261107/burn-activity-20261109/ops/preflight.py '
                     '6ed306342563791cf1cc089af47d41fd7679bb6ab67c6b698ddaefbd1f1ad58d production',
        'program': '/srv/services/pi-stats-recovery-20261107/burn-activity-20261109/ops/preflight.py',
        'programSha256': '06d92ecf14fe4f8b80021503111fc6a07a00cf6e9224daaf11c43698edcd5eaa',
        'checks': 'the common checks only (the Burn release and its prefix pin)'},
    '/usr/bin/python3 -I /srv/services/pi-stats-recovery-20261107/data-integrity-20261109/ops/preflight.py '
    'ba8706909c05a96b2b6d6aa1c28943ca858d5c023e4be59f022b33a8e0bf4e3c production': {
        'source': '97-data-integrity.conf', 'sha256': '24c51ae7d21754ded796b4b364df62330a09fdb16028764d32bdc64710914358', 'line': 3,
        'directive': '/usr/bin/python3 -I /srv/services/pi-stats-recovery-20261107/data-integrity-20261109/ops/preflight.py '
                     'ba8706909c05a96b2b6d6aa1c28943ca858d5c023e4be59f022b33a8e0bf4e3c production',
        'program': '/srv/services/pi-stats-recovery-20261107/data-integrity-20261109/ops/preflight.py',
        'programSha256': 'e8f31574d60afa1baa85356f95c901e5a4555ec6b436c77e31283a459a25f3ad',
        'checks': 'the common checks, and burn-history-20261109/ops/history.env naming history.json and its sha256'},
    '/usr/bin/python3 -I /srv/services/pi-stats-recovery-20261107/history-staking-20261109/ops/preflight.py '
    'dddf33fda3ae022938271d679687b660dbbc466b8c9ef4d474fe0d0b7fb75060 production': {
        'source': '98-history-staking.conf', 'sha256': '9dca383f2c014f9a714420812183037f9cb939220ecebcc2e043bd265a367870', 'line': 3,
        'directive': '/usr/bin/python3 -I /srv/services/pi-stats-recovery-20261107/history-staking-20261109/ops/preflight.py '
                     'dddf33fda3ae022938271d679687b660dbbc466b8c9ef4d474fe0d0b7fb75060 production',
        'program': '/srv/services/pi-stats-recovery-20261107/history-staking-20261109/ops/preflight.py',
        'programSha256': 'e60666e2169cf0438627fed6a6302ee9ea970af5e84cf48f73c73be647f82c01',
        'checks': 'the common checks, the Burn history pin, and ops/history-wire.json pinned at 3b303eba…'},
    '/usr/bin/python3 -I /srv/services/pi-stats-recovery-20261107/activity-coverage-20261109/ops/preflight.py '
    '31bb9cada5d1d53d87cccca46022340e7d3670bee1cf591e06ca12a14ccdcfd1 production': {
        'source': '99-activity-coverage.conf', 'sha256': '4e2825cb7ce344ef0aa1e89e81f283bccdd275a07a4663ab879366da055df9d4', 'line': 3,
        'directive': '/usr/bin/python3 -I /srv/services/pi-stats-recovery-20261107/activity-coverage-20261109/ops/preflight.py '
                     '31bb9cada5d1d53d87cccca46022340e7d3670bee1cf591e06ca12a14ccdcfd1 production',
        'program': '/srv/services/pi-stats-recovery-20261107/activity-coverage-20261109/ops/preflight.py',
        'programSha256': '3043e02f1881e418a05630c87953d3256750a04ee8a5809f76aa4e0fd0c40d90',
        'checks': 'the common checks, the Burn history pin, ops/account-coverage.json pinned at 304edcc9… and ops/activity.env naming it'},
    '/usr/bin/python3 -I /srv/services/pi-stats-recovery-20261107/wire-suffix-20261109/ops/preflight.py '
    '421435c473ff13a181e94c6f996e5394466826dcc1ed2d3f233ce99eccedc2cf production': {
        'source': 'zz-100-wire-suffix.conf', 'sha256': 'c95f8e2211b16ec195375902d6a0deea7dbc0415822dc44495ba1c6f137da6e0', 'line': 3,
        'directive': '/usr/bin/python3 -I /srv/services/pi-stats-recovery-20261107/wire-suffix-20261109/ops/preflight.py '
                     '421435c473ff13a181e94c6f996e5394466826dcc1ed2d3f233ce99eccedc2cf production',
        'program': '/srv/services/pi-stats-recovery-20261107/wire-suffix-20261109/ops/preflight.py',
        'programSha256': '2084d47f3af158abc115a1ae40474882af29a9b4a39c27244d97f12a5395f996',
        'checks': 'the common checks, the Burn history pin, the account coverage and its environment, and ops/history-wire.json pinned at 141dc50c…'},
    '/usr/bin/python3 -I /srv/services/pi-stats-recovery-20261107/closed-vaults-r2-20261109/ops/preflight.py '
    'c289cc3f88a089a85a24ef2e7f3e3d7a297851896c5bf4300ca8998648def075 production': {
        'source': 'zz-101-closed-vaults.conf', 'sha256': 'cd2595f18686d6fc8f0d826a6d5fe5551c05bd241095050c4bc847c807ec84cc', 'line': 3,
        'directive': '/usr/bin/python3 -I /srv/services/pi-stats-recovery-20261107/closed-vaults-r2-20261109/ops/preflight.py '
                     'c289cc3f88a089a85a24ef2e7f3e3d7a297851896c5bf4300ca8998648def075 production',
        'program': '/srv/services/pi-stats-recovery-20261107/closed-vaults-r2-20261109/ops/preflight.py',
        'programSha256': '4befb1f803e01003cecf773d72d6ed9d71bd89f30d0063829b25dfa45d065c5f',
        'checks': 'the common checks, the Burn history pin, the account coverage, the wire witness, and ops/vaults.json pinned at 16160efb… with ops/vaults.env naming it'},
    '/usr/bin/python3 -I /srv/services/pi-stats-recovery-20261107/current-quotes-20261109/ops/preflight.py '
    '2d793ad3a2a00355b2372d085bd51f26bb20e4dc6c84825858101adda886050d production': {
        'source': 'zz-102-current-quotes.conf', 'sha256': 'd6cacc06a66332158bb5421f9996d701cbada51badc81fb2719d1afd257b4095', 'line': 3,
        'directive': '/usr/bin/python3 -I /srv/services/pi-stats-recovery-20261107/current-quotes-20261109/ops/preflight.py '
                     '2d793ad3a2a00355b2372d085bd51f26bb20e4dc6c84825858101adda886050d production',
        'program': '/srv/services/pi-stats-recovery-20261107/current-quotes-20261109/ops/preflight.py',
        'programSha256': 'dd1c7d3a0b82499ef4ef5ffaf6c1f7e223b5cf61d68f23e07f4d840a5e3baa13',
        'checks': 'the common checks and the inherited evidence of zz-101 (history, account coverage, wire witness, closed vaults)'},
    '/usr/bin/python3 -I /srv/services/pi-stats-recovery-20261107/backed-books-20261109/ops/preflight.py '
    'a26eeb398f63e1d035f6cfa3cf823b28b7be7c34e976bee205267f4e43af4bf2 production': {
        'source': 'zz-103-backed-books.conf', 'sha256': '4977947aa19c1938e9505c92a9d5e3867d92f05d4f3286bfe201288e49e5e79d', 'line': 3,
        'directive': '/usr/bin/python3 -I /srv/services/pi-stats-recovery-20261107/backed-books-20261109/ops/preflight.py '
                     'a26eeb398f63e1d035f6cfa3cf823b28b7be7c34e976bee205267f4e43af4bf2 production',
        'program': '/srv/services/pi-stats-recovery-20261107/backed-books-20261109/ops/preflight.py',
        'programSha256': '74a71fd4ce8cc734962ce457949bb9d06e2f7cbc1f005a6b3534d222ac0bec8d',
        'checks': 'the common checks and the inherited evidence of zz-101 (history, account coverage, wire witness, closed vaults)'},
    '/usr/bin/python3 -I /srv/services/pi-stats-recovery-20261107/historical-tonswap-20261109/ops/preflight.py '
    '541fab92d870e4619825a3dc6f886ed14df2928fcba0432a1e8df603b2451678 production': {
        'source': 'zz-104-historical-tonswap.conf', 'sha256': '21e14d7ddfba2bba012635fbdb7157bb39fcc782dc9cf6c5a0b3fea046181cd9', 'line': 3,
        'directive': '/usr/bin/python3 -I /srv/services/pi-stats-recovery-20261107/historical-tonswap-20261109/ops/preflight.py '
                     '541fab92d870e4619825a3dc6f886ed14df2928fcba0432a1e8df603b2451678 production',
        'program': '/srv/services/pi-stats-recovery-20261107/historical-tonswap-20261109/ops/preflight.py',
        'programSha256': '2369fc8c10c89c022c7ff96e77dc574f961c0fa67e892d8a640656361fde437b',
        'checks': 'the common checks, the inherited evidence of zz-101, the baseline campaign (campaign-proof-27720478-27728669-20261109 '
                  'campaign-prefix.json pinned at 1b5d65a1… and its source receipt at d56698d9…, their fields, an 8,192-block closure '
                  'of 512 verified pages) and ops/campaign.env naming it'},
}
# The interpreter every admitted program runs under, and the bound on a program's size.
SAFE_INTERPRETER = ('/usr/bin/python3', '-I')
PROGRAM_LIMIT = 1 << 20
# The comparator's history groups (offline-compare lib/engine.mjs HISTORY_GROUPS): each must be reported, with nothing
# unexplained, allowlisted (bookkeeping only for chainState) or one-sided, and the same count on both sides.
HISTORY_GROUPS = ('historyElements', 'historyCalls', 'accountTransactions', 'accountTrades', 'vaultEvents', 'xorBurns', 'orderBookOrders',
                  'accountMeta', 'accountPointSystems', 'referrerRewards', 'accounts', 'networkBlockRows', 'historyWireAliases', 'statsCursor',
                  'tonswapCoverage', 'chainState', 'hourlyHistoryTargets')
# The comparator's restart-window options (offline-compare/README.md, "Catch-up windows").
WINDOW_OPTIONS = {'startup': ('--startup-start', '--startup-end'), 'rollback': ('--rollback-start', '--rollback-end')}
OFFLINE_SECONDS = 4 * 3600
# Both sandboxes' system-call filter: no signalling or tracing of another process, and no socket by the two routes
# RestrictAddressFamilies= (which filters socket() only, systemd.exec) does not cover: socketpair() and io_uring, whose
# socket operations bypass that filter. libuv falls back from io_uring to its thread pool when the setup is refused.
SANDBOX_FILTER = ('~@debug kill tkill tgkill pidfd_send_signal pidfd_getfd rt_sigqueueinfo rt_tgsigqueueinfo socketpair '
                  'io_uring_setup io_uring_enter io_uring_register')
# The comparator runs as its own dynamic user (never the live writer's), a member of the service group only to read
# the sealed databases, with no network and no socket of any family, read-only views of both databases and the live
# database hidden, write access to its own output directory only, and the private writer's memory, CPU and IO limits.
# It may neither signal nor trace another process (a seccomp filter), and other users' processes are invisible to it.
# Every option exists in systemd 255; on systemd 257 or later it also gets its own PID namespace (PrivatePIDs).
# An empty RestrictAddressFamilies= is systemd-run's empty allow list (it rejects the unit-file spelling `none`).
COMPARE_USER = 'pi-stats-backlog-compare'
DYNAMIC_UIDS = range(61184, 65520)  # systemd's dynamic service users
OFFLINE_SANDBOX = {
    'DynamicUser': 'yes', 'User': COMPARE_USER, 'SupplementaryGroups': 'pi-indexer',
    'PrivateNetwork': 'yes', 'IPAddressDeny': 'any', 'RestrictAddressFamilies': '', 'PrivateIPC': 'yes', 'ProtectSystem': 'strict',
    'ProtectHome': 'yes', 'PrivateTmp': 'yes', 'PrivateDevices': 'yes', 'NoNewPrivileges': 'yes', 'ProtectKernelTunables': 'yes',
    'ProtectKernelModules': 'yes', 'ProtectKernelLogs': 'yes', 'ProtectControlGroups': 'yes', 'ProtectProc': 'invisible', 'ProcSubset': 'pid',
    'RestrictSUIDSGID': 'yes', 'LockPersonality': 'yes', 'RestrictNamespaces': 'yes', 'SystemCallArchitectures': 'native',
    'SystemCallFilter': SANDBOX_FILTER, 'SystemCallErrorNumber': 'EPERM',
    'UMask': '0077', 'MemoryMax': str(7 << 30), 'MemorySwapMax': '0', 'CPUQuota': '100%', 'CPUWeight': '20', 'IOWeight': '20',
    'OOMScoreAdjust': '1000', 'TasksMax': '128', 'RuntimeMaxSec': str(OFFLINE_SECONDS),
}
# The reference copier reads the live database through a read-only view and writes only its destination.
# The copier must run as the service user to read the live database; it may not signal or trace the live writer either.
# SystemCallArchitectures=native closes the non-native socketcall() path for both sandboxes.
COPIER_SANDBOX = {'ProtectSystem': 'strict', 'ProtectHome': 'yes', 'PrivateTmp': 'yes', 'PrivateNetwork': 'yes', 'NoNewPrivileges': 'yes',
                  'RestrictAddressFamilies': '', 'PrivateDevices': 'yes', 'ProtectKernelTunables': 'yes', 'ProtectKernelModules': 'yes',
                  'ProtectControlGroups': 'yes', 'RestrictNamespaces': 'yes', 'LockPersonality': 'yes', 'RestrictSUIDSGID': 'yes',
                  'SystemCallArchitectures': 'native',
                  'SystemCallFilter': SANDBOX_FILTER, 'SystemCallErrorNumber': 'EPERM'}
# The comparator errors after which a new copy of the live database can succeed (offline-compare/README.md).
RECOPY_CODES = ('reference-behind', 'reference-not-published')
RECOPIES = 8
ROOT_UID = 0
MANIFEST_LIMIT = 48 + 64 * 48 + 32
# The journal stays compact: complete evidence lives in hashed receipts, and a journal over this size is never written,
# so the last readable journal is never replaced by one that cleanup could not read.
JOURNAL_LIMIT = 256 << 10
# A database being sealed gets fresh root-owned inodes under this prefix, renamed over the originals.
SEAL_PREFIX = '.seal-'
# The private writer reports readiness only after its startup backfill and maintenance (chain.ts startInternal).
READY_TIMEOUT = 3600
# systemd's own messages about a unit's invocation (journal MESSAGE_ID): deactivated successfully; failed with a result;
# a process exited; started.
UNIT_SUCCESS = '7ad2d189f7e94e70a38c781354912448'
# This boot: files under /run (the units, their drop-ins and the views) do not survive a reboot; the databases do.
BOOT_ID = Path('/proc/sys/kernel/random/boot_id')
UNIT_FAILURE = ('d9b373ed55a64feb8242e02dbe79a49c', '98e322203f7a4ed290d09fe03c09fe15')
UNIT_STARTED = '39f53479d3a045ac8e11786248231fbf'
# The combined writer's SIGTERM handler (src/combined.ts): it then stops every service and exits with its status.
SHUTDOWN_LINE = re.compile(r'Received SIGTERM, shutting down combined Polkaswap indexer')
# A startup backfill's progress line (chain.ts backfill): every batch-size block, with the backfill's target.
BACKFILL_LINE = re.compile(r'Indexed SORA block (\d+)/(\d+)$')

SESSION_START = re.compile(r'Stats backlog of (\d+) finalized blocks exceeds (\d+); indexing from SORA block (\d+) with backfill semantics')
SESSION_END = re.compile(r'Stats backlog indexed through SORA block (\d+); resuming one complete refresh per block')
SESSION_BOUND = re.compile(r'Stats backlog session reached its (\d+)-block bound at SORA block (\d+); published the core and continuing')
# Every error the writer records and continues past starts with "Failed to".
SESSION_FAILURE = re.compile(r'Failed to ')
GAUGES = ('indexer_worker_stats_backlog_active', 'indexer_worker_stats_core_refresh_owed')
METRIC_NAMES = ('indexer_worker_stats_backlog_sessions_total', *GAUGES, 'indexer_worker_stats_backlog_blocks_total')
HEALTH = ('{ _health { workerLatestFinalizedBlock workerLatestIndexedBlock workerLag workerReady workerReadinessReason '
          'workerLastError } indexerCapabilities { mode policyHash statsReady historyReady currentViewsReady coreViewsReady '
          'entitlementsReady indexedBlock indexedBlockHash reason } }')

h = c = None  # the installed controller's host and controller modules, bound by load_controller()


def sha(data):
    return hashlib.sha256(data).hexdigest()


def tool_digest():
    """This tool's own bytes, recorded in what it writes."""
    return sha(Path(__file__).read_bytes())


def require(condition, message):
    if not condition:
        raise ValueError(message)


class ForeignOwner(ValueError):
    """Only journal() raises this after checking the recorded owner."""


class AdvanceExpired(ValueError):
    """The driver must obtain a fresh advancing-head proof before retrying thaw."""


# --- Local primitives (no controller code) ------------------------------------------------------------------------

def run(*args, timeout=90):
    """A command's standard output. `systemctl --show-transaction` reports the job it enqueued as a log message on
    standard error (systemctl-start-unit.c), so that call reads both, with systemctl's logging pinned to the console
    at info level whatever the caller's environment says."""
    if args[:2] == ('systemctl', '--show-transaction'):
        env = {**os.environ, 'SYSTEMD_LOG_LEVEL': 'info', 'SYSTEMD_LOG_TARGET': 'console'}
        return subprocess.check_output(args, text=True, timeout=timeout, stderr=subprocess.STDOUT, env=env).strip()
    return subprocess.check_output(args, text=True, timeout=timeout).strip()


def root_owned(path):
    """The controller's trust rule: root-owned, no group or other write, no symlink anywhere on the path."""
    for item in (path, *path.parents):
        info = item.lstat()
        require(info.st_uid == 0 and not info.st_mode & 0o022 and not stat.S_ISLNK(info.st_mode), f'untrusted path: {item}')


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


# The run every temporary name carries, so that cleanup removes only this run's temporaries (set once a run is known).
TAG = {'run': 'none'}


def temporary(name, run_id=None, pid=None):
    """atomic()'s temporary for one target name: run-specific and process-specific (two commands of a run never share
    one), so an interrupted write is found by its run and target name."""
    return f'.rehearsal-{run_id or TAG["run"]}-{os.getpid() if pid is None else pid}-{name}'


def temporary_of(entry, names, run_id=None):
    """The target name an entry is this run's temporary of, if it is one of `names`; otherwise None."""
    match = re.fullmatch(r'\.rehearsal-' + re.escape(run_id or TAG['run']) + r'-[0-9]+-(.+)', entry)
    return match.group(1) if match and match.group(1) in names else None


def atomic(path, data, mode=0o644, exclusive=False):
    """Write a file through a fixed run-specific temporary, synced, then renamed over the target (or, exclusive, linked
    to a target that must not exist yet: an immutable receipt)."""
    tmp = path.parent / temporary(path.name)
    with contextlib.suppress(FileNotFoundError):
        info = tmp.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid(), f'unexpected temporary {tmp}; review it by hand')
        tmp.unlink()  # an interrupted write of this run
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)
    try:
        with os.fdopen(fd, 'wb') as out:
            os.fchmod(out.fileno(), mode)
            out.write(data)
            out.flush()
            os.fsync(out.fileno())
        if exclusive:
            os.link(tmp, path, follow_symlinks=False)  # fails if the receipt exists
        else:
            os.replace(tmp, path)
        sync_directory(path.parent)
    finally:
        tmp.unlink(missing_ok=True)


RECEIPT_LIMIT = 64 << 20  # what every reader of a receipt accepts


def record(path, value, exclusive=False):
    data = (json.dumps(value, sort_keys=True) + '\n').encode()
    require(len(data) <= RECEIPT_LIMIT, f'{path.name} would exceed {RECEIPT_LIMIT} bytes; it was not written')
    atomic(path, data, 0o640, exclusive)
    return sha(data)


def read_bounded(path, limit=1 << 20):
    """One root-owned regular file, opened without following a link."""
    root_owned(path)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as handle:
        info = os.fstat(handle.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_size <= limit, 'unexpected receipt file: ' + str(path))
        return handle.read(limit + 1)


def path_present(path):
    """Only ENOENT establishes absence. A symlink, including a broken one, is present."""
    try:
        path.lstat()
    except FileNotFoundError:
        return False
    return True


def mount_points():
    """Linux mountinfo escapes whitespace and backslashes using three octal digits."""
    return [Path(os.fsdecode(re.sub(rb'\\([0-7]{3})', lambda m: bytes([int(m[1], 8)]), line.split(b' ')[4])))
            for line in Path('/proc/self/mountinfo').read_bytes().splitlines()]


def mounts_at_or_below(path):
    return [str(point) for point in mount_points() if point == path or path in point.parents]


def host_mount_namespace():
    return all(os.path.samefile('/proc/self/' + name, '/proc/1/' + name) for name in ('ns/mnt', 'root'))


def host_storage_view():
    """A directory listing cannot establish absence beneath an overmount, including one above the stage or receipts."""
    require(host_mount_namespace(),
            'cannot prove the stage and receipt inventory from the host mount namespace and root')
    mounts = mount_points()
    for point in mounts:
        if point != Path('/') and any(point == tree or point in tree.parents or tree in point.parents for tree in (STAGES, RECEIPTS)):
            raise ValueError(f'{point} is a mount that can hide a private clone or receipt resources; review it by hand')

    volatile = (INSPECT_VIEW.parent, VIEW.parent, ROLLBACK_VIEW.parent, UNIT_DIR, VOLATILE)
    require(mounts.count(HOST_RUN) == 1, f'cannot prove a single host mount at {HOST_RUN}')
    for point in mounts:
        if point not in (HOST_RUN, Path('/')) and any(
                point == tree or point in tree.parents or tree in point.parents for tree in volatile):
            raise ValueError(f'{point} is a mount that can hide a volatile rehearsal view or unit file; review it by hand')


def stage_proof(pin):
    stage = STAGES / pin
    root_owned(stage)
    return {'pin': pin, 'stagesIdentity': identity(STAGES), 'stageIdentity': identity(stage)}


def remove_flat(directory, allowed_names=None, recorded=None):
    """Remove a directory holding only regular root-owned files, one by one, through its no-follow descriptor (its
    identity checked when recorded); never recurse into anything else. With allowed names, this run's temporaries of
    those names that an interruption left are removed too."""
    allowed = None if allowed_names is None else set(allowed_names)
    fd = open_dir(directory)
    try:
        info = os.fstat(fd)
        require(recorded is None or [info.st_dev, info.st_ino] == recorded, f'{directory} is not the directory this run recorded')
        entries = sorted(os.listdir(fd))
        for name in entries:
            item = os.stat(name, dir_fd=fd, follow_symlinks=False)
            require(stat.S_ISREG(item.st_mode) and item.st_uid == os.geteuid() and
                    (allowed is None or name in allowed or temporary_of(name, allowed) is not None),
                    f'unexpected entry {directory / name}; review it by hand')
        for name in entries:
            os.unlink(name, dir_fd=fd)
    finally:
        os.close(fd)
    directory.rmdir()


def identity(path):
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode), f'{path} is not a directory')
    return [info.st_dev, info.st_ino]


# --- The installed controller -------------------------------------------------------------------------------------

def verify_inventory(code, trust=True, for_unit=False):
    """Every installed controller file is listed in the expected inventory and has its listed bytes."""
    inventory = code / 'ARTIFACTS.sha256'
    if trust:
        root_owned(inventory)
    raw = inventory.read_bytes()
    require(sha(raw) == CONTROLLER_INVENTORY, f'installed controller inventory is {sha(raw)}, not {CONTROLLER_INVENTORY}; '
            'install the backlog controller first (§7 step 3)')
    entries = [line.split('  ', 1) for line in raw.decode().splitlines()]
    if for_unit:
        require(set(os.listdir(code)) == {'ARTIFACTS.sha256', *(name for _, name in entries)},
                'unexpected contents in the installed controller import directory')
    modules = {}
    for pin, name in entries:
        require('/' not in name and HEX.fullmatch(pin), 'malformed controller inventory')
        if trust:
            root_owned(code / name)
        data = (code / name).read_bytes()
        require(sha(data) == pin, 'installed controller file differs from its inventory: ' + name)
        if name in ('host.py', 'controller.py', 'clone.py'):
            modules[name] = data
    require(len(modules) == 3, 'controller inventory lacks a required module')
    return modules


def bind(host, controller):
    global h, c
    h, c = host, controller


def agrees(host, controller):
    """The mirrored paths this tool uses without the controller are the installed controller's."""
    require(host.STATE == STATE and host.CODE == CODE and host.STAGES == STAGES and host.DB == DB and host.LIVE == LIVE and
            host.LIVE_DIR == LIVE_DIR and host.CANARY == CANARY and host.VOLATILE == VOLATILE and
            controller.JOURNAL == PENDING and host.DB_ID == DATABASE_ID and
            host.BACKLOG_THRESHOLD == ('CHAIN_STATS_BACKLOG_THRESHOLD_BLOCKS', str(THRESHOLD)), 'the installed controller uses other paths')
    require(host.BACKLOG_STAGE == BACKLOG_STAGE and host.BACKLOG_RUNTIME.app == BACKLOG_STAGE and host.BACKLOG_RUNTIME.drop_name == STAGED_DROP and
            host.BACKLOG_STAGE_PINS['ops/runtime.json'] == BACKLOG_INVENTORY_PIN and host.BRIDGE_RUNTIME.app / 'release' == BRIDGE_RELEASE,
            'the installed controller stages other releases')


def load_controller(code=CODE, trust=True):
    """Import host.py and controller.py from the installed release, after checking its inventory byte for byte."""
    sources = verify_inventory(code, trust)
    # A SourceFileLoader may consume an unlisted .pyc even under -B. Execute exactly the
    # verified buffers. The controller imports host by name and inserts its folder on sys.path.
    original_path = sys.path[:]
    try:
        for name in ('host', 'controller'):
            filename = str(code / (name + '.py'))
            module = types.ModuleType(name)
            module.__file__ = filename
            sys.modules[name] = module
            exec(compile(sources[name + '.py'], filename, 'exec'), module.__dict__)
    finally:
        sys.path[:] = original_path
    host, controller = sys.modules['host'], sys.modules['controller']
    require(getattr(host, 'BACKLOG_RUNTIME', None) is not None, 'the installed controller does not know the backlog layer')
    if trust:
        agrees(host, controller)
    bind(host, controller)


# --- systemd and process helpers ----------------------------------------------------------------------------------

def show(unit, *properties):
    out = run('systemctl', 'show', *[arg for p in properties for arg in ('-p', p)], '--', unit)  # a unit name may begin with a dash
    values = {p: '' for p in properties}
    for line in out.splitlines():
        key, _, value = line.partition('=')
        if key in values:
            values[key] = value
    return values


def state(unit):
    return show(unit, 'ActiveState')['ActiveState']


def commands(unit, key):
    """The argv of every command of one exec property, in order, as systemd resolved the unit."""
    return re.findall(r'argv\[\]=(.*?) ; ignore_errors=', run('systemctl', 'show', '-p', key, '--', unit))


def unit_files(unit=UNIT):
    return UNIT_DIR / unit, UNIT_DIR / (unit + '.d')


def no_dependency_directories():
    """systemd's manager includes generator, transient, vendor and administrator lookup paths."""
    paths = run('systemctl', 'show', '-p', 'UnitPath', '--value').split()
    require(paths and all(path.startswith('/') and not re.search(r'[\\:]', path) for path in paths),
            'cannot inventory the systemd manager UnitPath')
    for path in map(Path, paths):
        try:
            names = os.listdir(path)
        except FileNotFoundError:  # many lookup directories only exist when needed
            continue
        for name in names:
            if name.startswith('pi-stats-backlog-rehearsal') and name.endswith(('.wants', '.requires', '.upholds')):
                raise ValueError(f'unexpected rehearsal dependency directory: {path / name}')


INFRASTRUCTURE = frozenset(('-.mount', 'system.slice', 'basic.target', 'sysinit.target', 'network.target', 'network-online.target',
                            'local-fs.target', 'systemd-journald.socket'))
# systemd itself wants the mount unit of /tmp for PrivateTmp=, whether or not it is the host's /tmp.
IMPLICIT_WANTS = frozenset(('tmp.mount',))
LIVE_EDGES = ('Requires', 'Wants', 'Requisite')


def live_prerequisites():
    """The live unit's own effective Requires=, Wants= and Requisite=, which the host baseline pins: the private units
    carry the same base unit, so they have exactly these, and nothing else is reviewed."""
    return {key: frozenset(value.split()) for key, value in show(LIVE, *LIVE_EDGES).items()}


def prerequisite_ready(unit, prop, target, expected=('active',)):
    """A prerequisite is already in its state with no job, so the writer's start neither starts nor waits for it. A
    mount unit that is only wanted may be unused (an inactive tmp.mount)."""
    allowed = ('active', 'inactive') if prop == 'Wants' and target.endswith('.mount') else expected
    require(state(target) in allowed and pending_job(target) is None,
            f'{unit} dependency {target} is not already {" or ".join(allowed)} with no job')


def writer_dependencies(unit):
    """Only the reviewed host prerequisites may participate. The writer may start none of them,
    stop no active conflicting unit, and acquire no reverse stop or failure propagation."""
    live = live_prerequisites()
    allowed = {'Requires': INFRASTRUCTURE | live['Requires'], 'Wants': INFRASTRUCTURE | IMPLICIT_WANTS | live['Wants'],
               'Requisite': INFRASTRUCTURE | live['Requisite'], 'Conflicts': {'shutdown.target'}, 'ConflictedBy': {'shutdown.target'}}
    properties = (*allowed, 'RequiredBy', 'WantedBy', 'RequisiteOf', 'BindsTo', 'BoundBy', 'PartOf', 'ConsistsOf',
                  'Upholds', 'UpheldBy', 'Triggers', 'TriggeredBy', 'OnSuccess', 'OnSuccessOf', 'OnFailure', 'OnFailureOf', 'PropagatesStopTo',
                  'StopPropagatedFrom', 'PropagatesReloadTo', 'ReloadPropagatedFrom', 'JoinsNamespaceOf')
    raw = run('systemctl', 'show', *(arg for prop in properties for arg in ('-p', prop)), '--all', '--', unit)
    relationships = dict(line.split('=', 1) for line in raw.splitlines())
    require(set(relationships) == set(properties), f'incomplete effective dependency properties for {unit}')
    for prop, value in relationships.items():
        targets = set(value.split())
        unexpected = targets - allowed.get(prop, set())
        require(not unexpected, f'unreviewed effective dependency of {unit}: {prop}={value} ({", ".join(sorted(unexpected))})')
        for target in sorted(targets):
            prerequisite_ready(unit, prop, target, ('inactive',) if target == 'shutdown.target' else ('active',))
    return relationships


@contextlib.contextmanager
def controller_lock(wait=False):
    """The campaign controller's own lock: no admission or controller installation runs while this tool mutates."""
    root_owned(LOCK)
    with LOCK.open('rb') as lock:
        try:
            # For an owned cleanup/stop the supervising driver bounds the whole child, including this wait.
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX if wait else fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError('the campaign controller lock is held; wait for the controller, or release an operator '
                             'shell lock (exec 9>&-), then retry') from None
        yield


def controller_idle():
    """Refuse while the controller's canary, an admission or its timer is active, or a handoff is pending."""
    require(not PENDING.exists(), f'a campaign admission is pending ({PENDING}); let the controller recover it first')
    require(not (VOLATILE / CANARY).exists() and not (VOLATILE / (CANARY + '.d')).exists(), 'controller canary unit files are present')
    for unit in (CANARY, ADMISSION, TIMER):
        current = state(unit)
        require(current in IDLE, f'{unit} is {current}; stop {TIMER} and wait until the controller is idle')
        require(pending_job(unit) is None, f'{unit} still has a queued job; wait until the controller is idle')


def campaign_pin():
    _, pin = c.selected()
    require(pin == h.FINAL_CAMPAIGN_PIN, 'the selected campaign is not the final admitted campaign')
    return pin


def clone_path(pin):
    require(isinstance(pin, str) and HEX.fullmatch(pin), 'invalid campaign pin')
    return STAGES / pin / 'canary/live'


# --- As if zz-116 were installed ----------------------------------------------------------------------------------

def staged_drop(runtime):
    """The drop-in stage-host.py installed beside the staged release; activation copies exactly these bytes."""
    return runtime.app / 'ops' / runtime.drop_name


def fill_view(view, staged=True):
    """Copy the installed drop-ins, and unless this is the rollback view the staged layer, into an empty root-owned
    directory."""
    runtime = h.BACKLOG_RUNTIME
    require(not (h.LIVE_DIR / runtime.drop_name).exists(),
            f'{runtime.drop_name} is already installed; after activation use the controller canary')
    if staged:
        layer = staged_drop(runtime)
        h.verify_pins([(layer, h.runtime_drop_pins(runtime)[runtime.drop_name])])
    for source in sorted(h.LIVE_DIR.glob('*.conf')):
        atomic(view / source.name, drop_in_bytes(source))
    if staged:
        atomic(view / runtime.drop_name, read_bounded(layer, DROP_LIMIT))


@contextlib.contextmanager
def pointed_at(view):
    """Controller code reads only `h.LIVE_DIR` for the installed selection."""
    saved = h.LIVE_DIR
    h.LIVE_DIR = view
    try:
        yield view
    finally:
        h.LIVE_DIR = saved


def remove_inspection(recorded, planned):
    """This process's inspection view, proven by the inode it created, with no mount at or below it and on a trusted
    path, holding only the drop-in copies it planned (with their digests) or this process's temporaries of them; removed
    flat only after all of that is proven."""
    require(not mounts_at_or_below(INSPECT_VIEW), f'a mount exists at or below {INSPECT_VIEW}; review it by hand')
    root_owned(INSPECT_VIEW)
    fd = open_dir(INSPECT_VIEW)
    try:
        info = os.fstat(fd)
        require([info.st_dev, info.st_ino] == recorded, f'{INSPECT_VIEW} is not the view this check created; review it by hand')
        names = os.listdir(fd)
        for name in names:
            item = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
            with os.fdopen(item, 'rb') as handle:
                found = os.fstat(handle.fileno())
                own = {temporary(target) for target in planned}  # this process's temporaries only
                require(stat.S_ISREG(found.st_mode) and found.st_uid == os.geteuid() and
                        (name in own or found.st_size <= DROP_LIMIT and planned.get(name) == sha(handle.read(DROP_LIMIT + 1))),
                        f'unexpected entry {INSPECT_VIEW / name}; review it by hand')
        for name in names:
            os.unlink(name, dir_fd=fd)
    finally:
        os.close(fd)
    INSPECT_VIEW.rmdir()


@contextlib.contextmanager
def as_installed(staged=True):
    """A root-owned inspection view at a fixed path, created and removed by this process under the controller lock:
    every check below runs exactly as after `zz-116` is copied in. One an interruption left is never reclaimed: it is
    refused for review."""
    created = not INSPECT_VIEW.parent.exists()
    INSPECT_VIEW.parent.mkdir(mode=0o755, exist_ok=True)
    root_owned(INSPECT_VIEW.parent)
    require(not (INSPECT_VIEW.exists() or INSPECT_VIEW.is_symlink()),
            f'{INSPECT_VIEW} was left by an interrupted check; review it and remove it by hand')
    planned = planned_view(staged)
    INSPECT_VIEW.mkdir(mode=0o755)
    os.chmod(INSPECT_VIEW, 0o755)
    recorded = identity(INSPECT_VIEW)
    try:
        fill_view(INSPECT_VIEW, staged)
        with pointed_at(INSPECT_VIEW):
            yield INSPECT_VIEW
    finally:
        # Only the files it planned; anything else stays for review, and the failure is reported.
        remove_inspection(recorded, planned)
        if created:
            with contextlib.suppress(OSError):
                INSPECT_VIEW.parent.rmdir()  # only while empty


def backlog_runtime():
    runtime = h.verified_runtime()
    require(runtime is h.BACKLOG_RUNTIME, f'the staged layer does not select as installed (selected {runtime.drop_name})')
    return runtime


def launch(runtime, pin, view=None):
    """The controller's private launcher, moved to this tool's ports, loopback listeners and as-installed view."""
    view = VIEW if view is None else view
    data = c.private_launch(runtime, pin).decode()
    for old, new in zip(CANARY_PORTS, (f'PORT={API} ', f'PORT={METRICS} ')):
        require(data.count(old) == 1, 'unexpected private launcher ports')
        data = data.replace(old, new)
    require(' HOST=' not in data and 'WORKER_METRICS_HOST=' not in data and data.count(f' WORKER_METRICS_PORT={METRICS} ') == 1,
            'unexpected private launcher listener settings')
    data = data.replace(f' WORKER_METRICS_PORT={METRICS} ', f' WORKER_METRICS_PORT={METRICS} HOST={LOOPBACK} WORKER_METRICS_HOST={LOOPBACK} ', 1)
    head, separator, tail = data.partition('\nExecStart=\n')
    require(separator and head.startswith('[Service]\nRestart=no\nBindPaths='), 'unexpected private launcher')
    limits = ''.join(f'\n{key}={value}' for key, value in {**RESOURCES, **STOPPING}.items())
    return f'{head}\nBindReadOnlyPaths={view}:{LIVE_DIR}{limits}{separator}{tail}'.encode()


# Application configuration inherited by the private unit in addition to EVIDENCE_ENV. Pin the names,
# not a wildcard namespace which could accidentally forward a proxy or a runtime instrumentation setting.
WRITER_SETTINGS = frozenset("""
CHAIN_ANALYTICS_INPUT_CACHE_MAX_BYTES CHAIN_BACKFILL_PREFETCH_CONCURRENCY CHAIN_BATCH_SIZE
CHAIN_DERIVED_STORAGE_CACHE_MAX_BYTES CHAIN_DERIVED_STORAGE_ENTRIES_PAGE_SIZE CHAIN_DERIVED_STORAGE_LOAD_MAX_BYTES
CHAIN_FINALIZED_CATCHUP_PREFETCH_CONCURRENCY CHAIN_HOURLY_REPAIR_FILE CHAIN_HOURLY_REPAIR_SHA256
CHAIN_LEGACY_SORA_BLOCK_TYPES CHAIN_PRICE_STREAM_REFRESH_INTERVAL_BLOCKS CHAIN_RPC_MAX_IN_FLIGHT
CHAIN_RPC_TIMEOUT_MS CHAIN_SHUTDOWN_TIMEOUT_MS CHAIN_SNAPSHOT_INTERVAL_BLOCKS CHAIN_SNAPSHOT_RETENTION_MODE
CHAIN_START_BLOCK CHAIN_STATE_FULL_RECONCILIATION_INTERVAL_BLOCKS CHAIN_STATE_REFRESH_INTERVAL_BLOCKS
CHAIN_XOR_BURN_BACKFILL_BATCH_SIZE CHAIN_XOR_BURN_BACKFILL_RETRY_DELAY_MS CHAIN_XOR_BURN_BACKFILL_RPC_CONCURRENCY
CHAIN_XOR_BURN_BACKFILL_RPC_RETRIES CHAIN_XOR_BURN_BACKFILL_RPC_RETRY_DELAY_MS
CHAIN_STATS_BACKLOG_THRESHOLD_BLOCKS DATABASE_URL GRAPHQL_ALLOW_INTROSPECTION GRAPHQL_CACHE_MAX_BYTES
GRAPHQL_CACHE_MAX_ENTRIES GRAPHQL_CACHE_TTL_MS GRAPHQL_EXECUTION_MEMORY_MAX_BYTES GRAPHQL_HTTP_MAX_BODY_BYTES
GRAPHQL_HTTP_MAX_IN_FLIGHT GRAPHQL_MAX_ALIASES GRAPHQL_MAX_DEPTH GRAPHQL_MAX_DOCUMENT_NODES GRAPHQL_MAX_FIELDS
GRAPHQL_MAX_FRAGMENT_SPREADS GRAPHQL_MAX_OPERATION_COST GRAPHQL_MAX_RESULT_BYTES GRAPHQL_PATH
GRAPHQL_WS_CONNECTION_INIT_TIMEOUT_MS GRAPHQL_WS_MAX_CONNECTIONS GRAPHQL_WS_MAX_CONNECTIONS_PER_CLIENT
GRAPHQL_WS_MAX_OPERATIONS GRAPHQL_WS_MAX_OPERATIONS_PER_CONNECTION GRAPHQL_WS_MAX_PAYLOAD_BYTES
GRAPHQL_WS_MAX_PENDING_MESSAGES_PER_CONNECTION HOST HTTP_HEADERS_TIMEOUT_MS HTTP_KEEP_ALIVE_TIMEOUT_MS
HTTP_LISTEN_BACKLOG HTTP_MAX_CONNECTIONS HTTP_MAX_HEADER_BYTES HTTP_MAX_REQUESTS_PER_SOCKET
HTTP_REQUEST_TIMEOUT_MS HTTP_SHUTDOWN_TIMEOUT_MS KASUMI_PATH KASUMI_TRANSFER_RECEIPT KASUMI_TRANSFER_SHA256
NODE_ENV PORT RATE_LIMIT_GLOBAL_MAX RATE_LIMIT_GLOBAL_WINDOW_MS RATE_LIMIT_MAX RATE_LIMIT_MAX_KEYS
RATE_LIMIT_WINDOW_MS SORA_ARCHIVE_WS_ENDPOINT SORA_RECOVERY_POLICY_FILE SORA_RECOVERY_POLICY_SHA256
SORA_RECOVERY_RUNTIME_UPGRADES_FILE SORA_RECOVERY_RUNTIME_UPGRADES_SHA256 SORA_STATS_RECOVERY_ADMISSION_FILE
SORA_STATS_RECOVERY_ADMISSION_SHA256 SORA_WS_ENDPOINT STORAGE_ENGINE WORKER_METRICS_HOST
WORKER_METRICS_MAX_IN_FLIGHT WORKER_METRICS_PORT WORKER_READINESS_MAX_LAG_BLOCKS
WORKER_READINESS_MAX_STALENESS_SECONDS MOBILE_CONFIG_NEXUS_AVAILABLE MOBILE_CONFIG_NEXUS_SENDS_AVAILABLE
MOBILE_CONFIG_POLKAMARKT_MUTATIONS_AVAILABLE MOBILE_CONFIG_POLKAMARKT_VISIBLE MOBILE_CONFIG_TAIRA_DEFAULT_VISIBLE
POSTGRES_CONNECTION_TIMEOUT_MS POSTGRES_LISTEN_POOL_MAX POSTGRES_MIGRATION_QUERY_TIMEOUT_MS
POSTGRES_MIGRATION_STATEMENT_TIMEOUT_MS POSTGRES_POOL_MAX POSTGRES_QUERY_TIMEOUT_MS POSTGRES_STATEMENT_TIMEOUT_MS
POSTGRES_WATCH_QUEUE_MAX POSTGRES_WATCH_RECONNECT_MAX_DELAY_MS POSTGRES_WATCH_RECONNECT_MIN_DELAY_MS SKIP_POSTGRES_MIGRATION
ROCKSDB_BLOCK_CACHE_MB ROCKSDB_COMPACTION_MIN_FREE_GB ROCKSDB_DOCUMENT_CACHE_MAX ROCKSDB_DOCUMENT_CACHE_MAX_BYTES
ROCKSDB_DOCUMENT_COMPRESSION ROCKSDB_ENABLE_STATS ROCKSDB_PARALLELISM ROCKSDB_PATH ROCKSDB_QUERY_MAX_SCANNED_ROWS
ROCKSDB_WATCH_QUEUE_MAX ROCKSDB_WRITE_BUFFER_MANAGER_MB
""".split())


def environment_file_names(path):
    """Only the simple assignment files used by the pinned Pi unit. Values never enter a receipt or unit file."""
    require(re.fullmatch(r'/[A-Za-z0-9_./-]+', path) and '..' not in Path(path).parts,
            'unexpected private service EnvironmentFile path')
    names = []
    for line in read_bounded(Path(path)).decode().splitlines():
        line = line.strip()
        if not line or line.startswith(('#', ';')):
            continue
        match = re.fullmatch(r"""([A-Za-z_][A-Za-z_0-9]*)=[^\\'"]*""", line)
        require(match, f'unsupported EnvironmentFile syntax in {path}; review the service environment')
        names.append(match[1])
    return names


def declared_names(files):
    """The variable names the service's unit files declare, directly or through their environment files."""
    names = set()
    for path, data in files.items():
        if path.name == LAUNCH:
            continue
        for line in unit_lines(data):
            key, _, value = line.partition('=')
            if key.strip() not in ('Environment', 'EnvironmentFile', 'UnsetEnvironment', 'PassEnvironment', 'PAMName'):
                continue
            require(value.strip() and key.strip() in ('Environment', 'EnvironmentFile'),
                    'unsupported private service environment reset, removal, manager import or PAM settings')
            if key.strip() == 'EnvironmentFile':
                names.update(environment_file_names(value.strip()))
            else:
                for assignment in shlex.split(value):
                    name, assigned, _ = assignment.partition('=')
                    require(assigned and re.fullmatch(r'[A-Za-z_][A-Za-z_0-9]*', name), 'unsupported service Environment assignment')
                    names.add(name)
    return names


def service_prefix(files):
    """Forward only application settings explicitly declared by the pinned service. systemd expands
    each ${NAME} into one fixed KEY=value argument; the static entry discards the entire incoming environment."""
    names = declared_names(files)
    # Application data and configuration. Arbitrary Node/Python, dynamic loader, shell,
    # environment-tool and systemd manager variables never reach a preflight or the writer.
    unclassified = names - WRITER_SETTINGS - set(EVIDENCE_ENV)
    require(not unclassified, 'unclassified service environment settings: ' + ', '.join(sorted(unclassified)))
    return ' '.join([str(EMPTY_ENV), '/usr/bin/env', 'PATH=/usr/sbin:/usr/bin:/sbin:/bin', 'LC_ALL=C',
                     *(f'{name}=${{{name}}}' for name in sorted(names))]) + ' '


def secured_launcher(files, unit, hooks):
    path = unit_files(unit)[1] / LAUNCH
    data = files[path].decode()
    start = launch_command(files, unit)
    require(start.startswith('/usr/bin/env ') and re.fullmatch(r'[A-Za-z0-9_./:=+ -]+', start), 'unsupported private writer launch syntax')
    assigned = {word.split('=', 1)[0] for word in start.split() if re.match(r'^[A-Za-z_][A-Za-z0-9_]*=', word)}
    unknown = assigned - WRITER_SETTINGS - set(EVIDENCE_ENV) - {'KASUMI_NATIVE_MODULE'}
    require(not unknown, 'unclassified writer launcher settings: ' + ', '.join(sorted(unknown)))
    prefix = service_prefix(files)
    require(data.count('ExecStart=' + start + '\n') == 1, 'ambiguous private launcher')
    data = data.replace('ExecStart=' + start + '\n', 'ExecStart=' + prefix + start + '\n')
    # Both private rounds receive the prospective credentials proved by discovery. Additional NSS
    # groups come from today's account database even if the live writer still has older groups.
    lines = ['User=pi-indexer', 'Group=pi-indexer', 'SupplementaryGroups=', 'DynamicUser=no', 'PAMName=',
             'ExecCondition=' + hook_condition(hooks), 'ExecStartPre=']
    for argv, source, raw in effective_preflights(files, unit):
        # The reviewed Pi commands are literal, have no special argument boundaries and no execution flags.
        require(raw == argv and argv.startswith('/') and re.fullmatch(r'[A-Za-z0-9_./:=+ -]+', raw),
                f'unsupported private preflight directive in {source}')
        lines.append('ExecStartPre=' + prefix + raw)
    return (data + '\n'.join(lines) + '\n').encode()


def check_live_settings(pid, launcher):
    """An assignment seen only in the live process (for example a manager default) would
    disappear in the static entry. Report names only. systemd's process metadata is scrubbed."""
    metadata = {'PATH', 'LANG', 'LC_ALL', 'USER', 'LOGNAME', 'HOME', 'SHELL', 'INVOCATION_ID', 'JOURNAL_STREAM',
                'SYSTEMD_EXEC_PID', 'MEMORY_PRESSURE_WATCH', 'MEMORY_PRESSURE_WRITE'}
    forwarded = {word.split('=', 1)[0] for word in launcher.split() if re.match(r'^[A-Z][A-Z_0-9]*=', word)}
    entries = read_bounded_any(PROC / str(pid) / 'environ').split(b'\0')
    require(len(entries) > 1 and not entries[-1] and all(b'=' in item for item in entries[:-1]),
            'cannot inventory the live writer environment')
    actual = {item.split(b'=', 1)[0].decode('ascii') for item in entries if item}
    missing = actual - metadata - forwarded
    require(not missing, 'live writer settings missing from the reviewed launcher: ' + ', '.join(sorted(missing)))


def private_files(pin, runtime, unit=UNIT, view=None, hooks=None):
    """The files start_canary() writes for this runtime, under this tool's unit name, ports and view."""
    base, drops = unit_files(unit)
    files = {base: (h.UNITS / h.LIVE).read_bytes()}
    for name in sorted(h.runtime_drop_pins(runtime)):
        files[drops / name] = c.private_drop(name, runtime, pin)
    files[drops / h.DATA_OVERRIDE] = c.override(pin, True)
    files[drops / LAUNCH] = launch(runtime, pin, view)
    if hooks is not None:
        files[drops / LAUNCH] = secured_launcher(files, unit, hooks)
    return files


def exec_lines(data, key='ExecStartPre'):
    return [' '.join(shlex.split(line.split('=', 1)[1])) for line in data.decode().splitlines() if line.startswith(key + '=')]


def launch_command(files, unit=UNIT):
    lines = exec_lines(files[unit_files(unit)[1] / LAUNCH], 'ExecStart')
    require(lines[:1] == [''] and len(lines) == 2, 'ambiguous private launcher')
    return lines[1]


def launcher_node(command, release):
    """The node binary a writer launcher runs the release with: the one token before its node options and entry point."""
    tokens = command.split(' ')
    entry = f'{release}/dist/src/combined.js'
    require(tokens.count(f'--chdir={release}') == 1 and tokens.count(entry) == 1, f'the private launcher does not run {release}')
    at = tokens.index(entry) - 1
    while at > 0 and tokens[at].startswith('--'):
        at -= 1
    node = tokens[at]
    require(NODE_PATH.fullmatch(node) is not None and '..' not in node.split('/') and tokens.count(node) == 1,
            f'the private launcher names no unambiguous node binary: {node}')
    return node


def replacements(pin, files, unit=UNIT):
    """Each production preflight the controller rewrote, mapped to its private form, from the generated drop-ins."""
    drops, mapping = unit_files(unit)[1], {}
    for path, data in files.items():
        if path.parent != drops or path.name == LAUNCH:
            continue
        before = exec_lines(c.override(pin) if path.name == h.DATA_OVERRIDE else (h.LIVE_DIR / path.name).read_bytes())
        after = exec_lines(data)
        require(len(before) == len(after), 'a private drop-in changed its preflight count: ' + path.name)
        mapping.update({old: new for old, new in zip(before, after) if old != new})
    return mapping


# --- Preconditions ------------------------------------------------------------------------------------------------

def rehearsal_absent(stage):
    host_storage_view()
    no_dependency_directories()
    for unit, view in ((UNIT, VIEW), (ROLLBACK_UNIT, ROLLBACK_VIEW)):
        base, drops = unit_files(unit)
        require(not base.exists() and not drops.exists() and not view.exists(), 'rehearsal unit or view files exist; run cleanup')
        loaded = show(unit, 'LoadState', 'ActiveState')
        require(loaded['LoadState'] in ('not-found', '') and loaded['ActiveState'] in IDLE, f'{unit} is still loaded; run cleanup')
    # The copiers, the comparator and the rollback unit all carry the run prefix.
    copiers = run('systemctl', 'list-units', '--all', '--plain', '--no-legend', TRANSIENT_PREFIX + '*')
    if copiers:
        raise ValueError('a rehearsal copier is still loaded: ' + copiers.splitlines()[0])
    require(not (RECEIPTS / 'active.json').exists(), 'an earlier rehearsal is recorded as active; run cleanup')
    require(not (stage / 'canary').exists(), f'{stage}/canary already exists; another private clone is present')


def ports_free():
    busy = run('ss', '-ltnH', f'( sport = :{API} or sport = :{METRICS} )')
    require(not busy, f'ports {API}/{METRICS} are in use')


def database_bytes(database=None):
    """The live database's size, counting each file's logical size where it exceeds its allocated size."""
    return sum(max(f.stat().st_size, f.stat().st_blocks * 512) for f in (database or DB).iterdir() if f.is_file())


def disk(stage):
    """Every copy needs the controller's own floor, max(16 GiB, twice the live database), when it starts. A run holds
    the private clone and, later, one reference copy at a time, so start also reserves the reference: it needs the
    floor plus one more database."""
    used = database_bytes(h.DB)
    floor, free = max(MIN_FREE, 2 * used) + used, shutil.disk_usage(stage).free
    require(free > floor, f'insufficient space for an isolated Kasumi copy and its reference: {free} free, {floor} needed')
    return {'databaseBytes': used, 'freeBytes': free, 'floorBytes': floor}


def memory():
    fields = dict(line.split(':', 1) for line in MEMINFO.read_text().splitlines() if ':' in line)
    available = int(fields['MemAvailable'].split()[0]) * 1024
    require(available > MIN_MEMORY, f'insufficient memory for a second writer: {available} available, {MIN_MEMORY} needed')
    return available


def inherited_directives():
    """Base-unit behaviour the private unit inherits verbatim, for the operator to read before starting it."""
    return show(h.LIVE, 'OnFailure', 'OnSuccess', 'ExecStopPost', 'ExecStop', 'StandardOutput', 'StandardError', 'Environment',
                'EnvironmentFiles', 'PIDFile', 'RuntimeDirectory', 'StateDirectory', 'Slice', 'Type')


def inspect(pin, hooks=None):
    """Every precondition, then the as-installed verification and the private unit it yields."""
    pins = helper_pins()  # a run that could not finish its offline comparison is never started
    controller_idle()
    h.checked_host()
    installed = h.verified_runtime()
    require(installed is h.BRIDGE_RUNTIME, f'installed selection is {installed.drop_name}, not the bridge layer')
    live_pid = h.worker_identity(h.LIVE, h.DB)
    stage = c.pinpath(pin)
    rehearsal_absent(stage)
    ports_free()
    space = disk(stage)
    available = memory()
    interpreter = interpreter_report()
    pinned_hooks(interpreter, hooks)  # authenticate this inspection before creating its temporary view
    with as_installed() as view:
        runtime = backlog_runtime()
        files = private_files(pin, runtime, hooks=hooks)
        view_names = sorted(path.name for path in view.iterdir())
        mapping = replacements(pin, files)
    node = launcher_node(launch_command(files), BACKLOG_RELEASE)
    if hooks is not None:
        check_live_settings(live_pid, launch_command(files))
    resolved = typed_sequence(resolved_preflights(h.LIVE), mapping, [f'/usr/bin/sha256sum --strict --status -c {h.BACKLOG_RUNTIME.app}/ops/backlog.sha256'])
    production = production_preflights(files, expected=resolved)  # refused here, before anything is copied, unless reviewed
    report = {'controllerInventory': CONTROLLER_INVENTORY, 'campaignPin': pin, 'installedSelection': installed.drop_name,
              'asInstalledSelection': runtime.drop_name, 'asInstalledDropIns': view_names,
              'runtimeSha256': runtime.runtime_sha, 'dropSha256': runtime.drop_sha, 'livePid': live_pid,
              'unit': UNIT, 'ports': {'api': API, 'metrics': METRICS, 'host': LOOPBACK}, 'clone': str(stage / 'canary/live'),
              'disk': space, 'memoryAvailable': available, 'resources': RESOURCES, 'productionPreflights': production,
              'interpreter': interpreter,
              'inheritedDirectives': inherited_directives(),
              'files': {str(path): sha(data) for path, data in files.items()}, 'launcher': launch_command(files),
              'offline': {'node': node, 'nodeFile': node_digest(node), 'helperPins': pins, 'stagedRelease': str(BACKLOG_RELEASE),
                          'sandbox': OFFLINE_SANDBOX}}
    return report, files


# --- Receipts -----------------------------------------------------------------------------------------------------

def ensure_receipts():
    for folder in (RECEIPTS, RECEIPTS / 'runs'):
        if not folder.exists():
            folder.mkdir(mode=0o750)
            sync_directory(folder.parent)
        root_owned(folder)
        require(folder.is_dir(), 'unexpected receipt directory: ' + str(folder))


def journal():
    """The recorded run, validated before root acts on any path it names."""
    path = RECEIPTS / 'active.json'
    try:
        path.lstat()
    except FileNotFoundError:
        return None
    root_owned(RECEIPTS)
    entry = json.loads(read_bounded(path))
    require(not isinstance(entry, dict) or entry.get('schema') != LEGACY_SCHEMA,
            'the previous tool (db0958ae) recorded this run; clean it up with that tool, then start again with this one')
    require(isinstance(entry, dict) and entry.get('schema') == SCHEMA and RUN_ID.fullmatch(str(entry.get('run'))) and
            HEX.fullmatch(str(entry.get('pin'))) and entry.get('unit') == UNIT and entry.get('clone') == str(clone_path(entry['pin'])) and
            isinstance(entry.get('files'), dict) and entry.get('view') == str(VIEW) and isinstance(entry.get('phase'), str),
            'unrecognised rehearsal journal; review it by hand')
    owner = entry.get('owner')
    require(owner is None or isinstance(owner, str) and OWNER_TOKEN.fullmatch(owner) is not None, 'unrecognised rehearsal journal owner')
    # Read under the controller lock by every command that changes anything: a run of another launch is never acted on.
    if owner != OWNER['token']:
        raise ForeignOwner(f"the recorded run {entry['run']} does not belong to this launch (--owner); it is left untouched")
    TAG['run'] = entry['run']
    require(entry['phase'] in PHASES, f"unrecognised rehearsal journal phase {entry['phase']!r}; review it by hand")
    require(unit_record(entry['files'], UNIT), 'unrecognised rehearsal journal files')
    require(entry.get('copier') == f"{COPIER_PREFIX}{entry['run']}.service", 'unrecognised rehearsal journal copier')
    require(identities(entry, ('scratch', 'live', 'viewIdentity', 'dropsIdentity', 'runIdentity')), 'unrecognised rehearsal journal identity')
    if 'stage' in entry:
        stage = entry['stage']
        require(isinstance(stage, dict) and stage.get('pin') == entry['pin'] and set(stage) == {'pin', 'stagesIdentity', 'stageIdentity'}
                and identities(stage, ('stagesIdentity', 'stageIdentity')), 'unrecognised rehearsal journal stage')
    # Once a writer was started and found, its invocation is on record; a start interrupted before that is witnessed by
    # systemd's own record of the unit's invocations since the run began (owned()).
    require(entry['phase'] not in STARTED or isinstance(entry.get('invocation'), str) and entry['invocation'],
            'unrecognised rehearsal journal invocation')
    require(entry.get('startedAt') is None or isinstance(entry['startedAt'], (int, float)), 'unrecognised rehearsal journal start time')
    # Every run of this tool records its boot; a journal without one is not this version's (no completeness to waive).
    require(isinstance(entry.get('boot'), str) and entry['boot'],
            'this run was recorded without its boot, by a revision before ea1c161 that only ran in the disposable VM; nothing '
            'here proves its volatile files or units: review it and remove it by hand')
    cleaning = entry.get('cleaning')
    require(cleaning is None or isinstance(cleaning, dict) and isinstance(cleaning.get('startedAt'), (int, float)),
            'unrecognised rehearsal journal cleanup')
    if cleaning is not None:
        removed = cleaning.get('removedDatabases', {})
        require(isinstance(removed, dict) and set(removed) <= {'clone', 'reference'} and all(
            isinstance(pair, dict) and set(pair) == {'scratch', 'live'} and identities(pair, ('scratch',))
            and (pair['live'] is None or identities(pair, ('live',))) for pair in removed.values()), 'unrecognised database removal record')
    try:
        offline_records(entry)
    except (KeyError, TypeError, AttributeError, ValueError) as error:
        raise ValueError(f'unrecognised rehearsal journal: {error}; review it by hand') from None
    return entry


def offline_records(entry):
    """What this schema adds, each record checked against what it must be for this run, rebuilt independently."""
    run_id, phase = entry['run'], entry['phase']
    node = entry.get('node')
    require(node is None or isinstance(node, str) and NODE_PATH.fullmatch(node) is not None and '..' not in node.split('/'), 'node')
    require(node is None or isinstance(entry.get('nodeFile'), dict) and HEX.fullmatch(str(entry['nodeFile'].get('sha256'))), 'node digest')
    command = entry.get('copierCommand')
    # The initial copy is recorded with its destination, before the copier can run.
    require(recorded_copy(command, Path(entry['clone']), entry['live']) if 'live' in entry else command is None, 'initial copier')
    for key in ('viewPlanned', 'viewFiles'):
        require(entry.get(key) is None or digests(entry[key]), 'view')
    session = entry.get('session')
    require(session is None or isinstance(session, dict) and all(type(session.get(k)) is int for k in ('first', 'last')) and
            0 < session['first'] <= session['last'], 'session')
    roll = entry.get('rollback')
    require(roll is None or isinstance(roll, dict) and roll.get('unit') == ROLLBACK_UNIT and roll.get('view') == str(ROLLBACK_VIEW) and
            unit_record(roll.get('files'), ROLLBACK_UNIT) and identities(roll, ('viewIdentity', 'dropsIdentity')) and
            all(roll.get(key) is None or digests(roll[key]) for key in ('viewPlanned', 'viewFiles')) and
            isinstance(roll.get('startedAt'), (int, float)) and isinstance(roll.get('boot'), str) and roll['boot'] and
            (phase not in ROLLBACK_STARTED or isinstance(roll.get('invocation'), str) and roll['invocation']) and
            (roll.get('startupBound') is None or bound_record(roll['startupBound'])), 'rollback')
    require(roll is not None or not phase.startswith('rollback'), 'rollback')
    # Phases after an installation need its evidence, so that completeness is never waived for a run that installed.
    # Evidence of a start request (made only after the installation) needs the installation flag in every phase,
    # failed ones included.
    started = lambda record: any((record or {}).get(key) is not None for key in ('startRequestedAt', 'startCursor', 'startJob', 'invocation',
                                                                                   'unsealed'))
    require((phase in ('cloning', 'unit', 'failed') and not started(entry)) or entry.get('unitInstalled') is True, 'installation')
    require((phase not in ('rollback-starting', *ROLLBACK_STARTED) and not started(roll)) or (roll or {}).get('unitInstalled') is True,
            'rollback installation')
    require(phase not in ('halting', 'halted', 'rollback-unit', 'rollback-starting', 'rollback-running', 'rollback-halting', 'rollback-halted',
                          'rollback-stopping', 'rollback-stopped', 'rollback-failed') or session is not None, 'session')
    for key in ('cloneLive',):
        require(entry.get(key) is None or isinstance(entry[key], dict) and type(entry[key].get('indexedBefore')) is int, key)
    require(entry.get('startupBound') is None or bound_record(entry['startupBound']), 'startup bound')
    copy = entry.get('reference')
    require(copy is None or isinstance(copy, dict) and copy.get('round') in ROUNDS and copy.get('copier') == reference_unit(run_id, copy['round']) and
            copy.get('path') == str(reference_path(run_id)) and copy.get('state') in ('copying', 'copied', 'removing', 'rejected') and
            identities(copy, ('scratch', 'live')) and
            (copy.get('command') is None and 'live' not in copy or 'live' in copy and recorded_copy(copy.get('command'), reference_path(run_id), copy['live'])) and
            (copy['state'] != 'copied' or all(key in copy for key in ('scratch', 'live', 'report', 'digest'))) and
            (copy.get('report') is None or isinstance(copy['report'], dict)), 'reference')
    removed = entry.get('removedReferences')
    require(removed is None or isinstance(removed, list) and len(removed) <= RECOPIES, 'removed references')
    halts = entry.get('halts')
    require(halts is None or isinstance(halts, dict) and set(halts) <= set(ROUNDS) and all(
        isinstance(value, dict) and type(value.get('privateIndexed')) is int and HEX.fullmatch(str(value.get('receiptSha256'))) and
        isinstance(value.get('private'), dict) and
        # an earlier revision's halt has neither; it stays readable for cleanup, and offline-compare refuses it
        (value.get('liveEvidenceEnv') is None or evidence_record(value['liveEvidenceEnv'])) and
        (value.get('comparatorUid') is None or type(value['comparatorUid']) is int)
        for value in halts.values()), 'halts')
    passed = entry.get('offlinePassed')
    require(passed is None or isinstance(passed, dict) and set(passed) <= set(ROUNDS) and all(
        isinstance(value, dict) and type(value.get('attempt')) is int and value['attempt'] > 0 and type(value.get('privateHeight')) is int and
        HEX.fullmatch(str(value.get('receiptSha256'))) and HEX.fullmatch(str(value.get('summarySha256'))) for value in passed.values()), 'passes')
    outputs = entry.get('retainedOutputs', {})
    require(valid_outputs(outputs), 'comparator output directories')
    require(valid_numbered(entry.get('retainedReceipts', {}), outputs), 'numbered comparator receipts')
    offline = entry.get('offline')
    if offline is not None:
        require(isinstance(offline, dict) and offline.get('round') in ROUNDS and type(offline.get('attempt')) is int and
                offline['attempt'] > 0 and session is not None and node is not None and
                offline.get('unit') == compare_unit(run_id, offline['round'], offline['attempt']) and
                offline.get('out') == str(out_dir(run_id, offline['round'], offline['attempt'])) and
                offline.get('state') in ('running', 'passed', 'failed', 'interrupted') and identities(offline, ('outIdentity',)) and
                (offline.get('uid') is None or type(offline['uid']) is int and offline['uid'] in DYNAMIC_UIDS) and
                (offline.get('invocation') is None or isinstance(offline['invocation'], str)), 'comparison')
        # The windows and their options are rebuilt for the round from the recorded bounds, never taken from the record.
        require(offline.get('windows') == expected_windows(entry, offline['round']), 'comparison windows')
        argv = comparator_argv(entry, offline['round'], offline['attempt'], offline['windows'])
        require(offline.get('command') in (' '.join(comparison_command(argv)), ' '.join(argv)), 'comparison command')
        recopy = offline.get('recopy')
        require(recopy is None or isinstance(recopy, dict) and recopy.get('code') in RECOPY_CODES and HEX.fullmatch(str(recopy.get('digest'))) and
                identities(recopy, ('identity',)) and isinstance(recopy.get('copiedAt'), (int, float)), 'recopy')
    tools = entry.get('tools')
    require(tools is None or isinstance(tools, dict) and tools.get('path') == str(tools_dir(run_id)) and identities(tools, ('identity',)) and
            all(tools.get(key) is None or digests(tools[key], nested=True) for key in ('planned', 'files')), 'helpers')
    halting = entry.get('halting')
    require(halting is None or isinstance(halting, dict) and halting.get('round') in ROUNDS and type(halting.get('privateIndexed')) is int,
            'halt')
    keeper = entry.get('keeper')
    require(keeper is None or isinstance(keeper, dict) and keeper.get('unit') in (keeper_unit(run_id, 'session'), keeper_unit(run_id, 'rollback')) and
            keeper.get('command') in (KEEPER_COMMAND, '/bin/sleep 900') and (keeper.get('after') or keeper.get('wants')) in (UNIT, ROLLBACK_UNIT), 'keeper')
    probes = entry.get('probes')
    require(probes is None or isinstance(probes, dict) and all(
        kind in PROBES and isinstance(value, dict) and value.get('unit') == probe_unit(run_id, kind) and probe_command(value.get('command'), entry.get('clone'))
        for kind, value in probes.items()), 'probes')
    opened = entry.get('receiptsOpen')
    expected = [str(RECEIPTS), str(RECEIPTS / 'runs'), str(RECEIPTS / 'runs' / run_id)]
    require(opened is None or isinstance(opened, dict) and isinstance(opened.get('folders'), list) and
            [item.get('path') for item in opened['folders'] if isinstance(item, dict)] == expected and
            all('identity' in item and identities(item, ('identity',)) and captured(item.get('before')) for item in opened['folders']),
            'receipt folders')


def captured(before):
    """A receipt directory's metadata as open_receipts can have captured it: root's, with no special bits and no group
    or other write (what root_owned() and the capture accept), and a valid group."""
    return (isinstance(before, list) and len(before) == 3 and all(type(v) is int for v in before) and before[0] == ROOT_UID and
            before[1] >= 0 and 0 <= before[2] <= 0o777 and not before[2] & 0o022)


def bound_record(bound):
    """A restart's recorded startup evidence: the height the writer reported when it first was ready, and its progress
    lines' targets and first logged height, with the batch and sample interval they imply."""
    backfill = bound.get('backfill') if isinstance(bound, dict) else None
    return (isinstance(bound, dict) and type(bound.get('readyIndexed')) is int and isinstance(backfill, dict) and
            isinstance(backfill.get('targets'), list) and all(type(t) is int for t in backfill['targets']) and
            (backfill.get('firstLogged') is None or type(backfill['firstLogged']) is int) and
            type(backfill.get('batch')) is int and backfill['batch'] > 0 and backfill.get('interval') == backfill['batch'] and
            backfill.get('journalStart') is True)


STARTED = ('running', 'pausing', 'paused', 'resuming', 'resumed', 'halting', 'halted', 'stopping', 'stopped', 'rollback-unit',
           'rollback-starting', 'rollback-running', 'rollback-halting', 'rollback-halted', 'rollback-stopping', 'rollback-stopped', 'rollback-failed')
ROLLBACK_STARTED = ('rollback-running', 'rollback-halting', 'rollback-halted', 'rollback-stopping', 'rollback-stopped')

def identities(record, keys):
    return all(key not in record or (isinstance(record[key], list) and len(record[key]) == 2 and all(type(v) is int for v in record[key]))
               for key in keys)


def digests(files, nested=False):
    """File names with sha256 digests; helper names may sit in one known subdirectory, view names may not."""
    return isinstance(files, dict) and all(isinstance(k, str) and helper_name(k, nested) and isinstance(v, str) and HEX.fullmatch(v)
                                           for k, v in files.items())


def helper_name(name, nested=True):
    parts = name.split('/')
    return (len(parts) == 1 or nested and len(parts) == 2 and parts[0] in HELPER_FOLDERS) and all(
        part and part not in ('.', '..') for part in parts)


def unit_record(files, unit):
    """Unit files recorded for one unit: its fragment and its drop-in directory only, each with a sha256."""
    base, drops = unit_files(unit)
    return (isinstance(files, dict) and all(Path(p) == base or Path(p).parent == drops for p in files) and
            all(isinstance(v, str) and HEX.fullmatch(v) for v in files.values()))


def write_journal(value):
    """The journal, never larger than cleanup reads: an oversized replacement is refused before it is written."""
    data = (json.dumps(value, sort_keys=True) + '\n').encode()
    require(len(data) <= JOURNAL_LIMIT, f'the journal would exceed {JOURNAL_LIMIT} bytes; it was not written (review the run)')
    atomic(RECEIPTS / 'active.json', data, 0o640)


def run_dir(entry):
    folder = RECEIPTS / 'runs' / entry['run']
    root_owned(folder)
    require(entry.get('runIdentity') == identity(folder), f'{folder} is not the receipt directory this run reserved')
    return folder


def receipt(entry, name, value, exclusive=False):
    receipt_sha(entry, name, value, exclusive)
    return value


WRITTEN_RECEIPTS = {}  # Digests of this CLI invocation's writes, returned to the owning driver.


def receipt_sha(entry, name, value, exclusive=False):
    digest = record(run_dir(entry) / name, value, exclusive)
    if OWNER['token'] is not None:
        WRITTEN_RECEIPTS[name] = digest
    return digest


def active_entry(*phases):
    entry = journal()
    require(entry is not None, 'no active rehearsal; run start')
    require(not phases or entry['phase'] in phases, f"rehearsal is {entry['phase']}, expected one of {list(phases)}")
    return entry


# --- start --------------------------------------------------------------------------------------------------------

def journal_json(*matches, timeout=60):
    """systemd journal entries matching every field, as dictionaries (journalctl -o json)."""
    rows = []
    for line in run('journalctl', '-o', 'json', '--no-pager', *matches, timeout=timeout).splitlines():
        with contextlib.suppress(ValueError):
            value = json.loads(line)
            if isinstance(value, dict):
                rows.append(value)
    return rows


def journal_lines(invocation):
    """One invocation's own log lines, as (time, message)."""
    found = []
    for row in run('journalctl', f'_SYSTEMD_INVOCATION_ID={invocation}', '-o', 'short-unix', '--no-pager', timeout=60).splitlines():
        stamp, _, rest = row.partition(' ')
        with contextlib.suppress(ValueError):
            found.append((float(stamp), rest.split(': ', 1)[1] if ': ' in rest else rest))
    return found


def writer_batch(pid):
    """The batch size and sample interval the writer runs with (chain.ts: progress lines every CHAIN_BATCH_SIZE blocks,
    serial samples every CHAIN_SNAPSHOT_INTERVAL_BLOCKS; both default to 25), from its own environment."""
    environ = dict(item.split(b'=', 1) for item in (PROC / str(pid) / 'environ').read_bytes().split(b'\0') if b'=' in item)
    batch = int(environ.get(b'CHAIN_BATCH_SIZE', b'25'))
    interval = int(environ.get(b'CHAIN_SNAPSHOT_INTERVAL_BLOCKS', b'25'))
    require(batch == interval > 0, 'the writer runs with a progress batch other than its sample interval; its backfill cannot be bounded')
    return batch


def backfill_evidence(unit, invocation, pid, until=None):
    """A restart's startup backfill as its own invocation logged it: the targets and first height of its progress lines
    (a line every batch-size block, chain.ts backfill; the session's lines are marked and excluded), up to `until`. The
    invocation's start must still be in the journal, so that no earlier line can be missing."""
    started = journal_json('_PID=1', f'UNIT={unit}', f'INVOCATION_ID={invocation}', f'MESSAGE_ID={UNIT_STARTED}')
    targets, first = [], None
    for at, line in journal_lines(invocation):
        if until is not None and at > until:
            break
        if SESSION_START.search(line):
            break
        if (match := BACKFILL_LINE.search(line)):
            targets.append(int(match.group(2)))
            first = int(match.group(1)) if first is None else first
    batch = writer_batch(pid)
    return {'targets': sorted(set(targets)), 'firstLogged': first, 'lines': len(targets), 'batch': batch, 'interval': batch,
            'journalStart': bool(started)}


class LiveGuard:
    """While a private writer starts: the live writer must stay ready, consistent and advancing, or the start fails (and
    is stopped). Called at every poll; a few unhealthy reads in a row stop it."""

    def __init__(self, unit):
        self.unit, self.behind, self.fresh = unit, 0, Freshness()

    def __call__(self):
        observation = {'live': health(LIVE_API)}
        self.behind = self.behind + 1 if live_behind(observation) or self.fresh.stale(observation) else 0
        require(self.behind < LIVE_LAG_READS, f'the live writer is not healthy while {self.unit} starts; it is stopped')
        return self.behind == 0


DEFERRED_SIGNALS = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)


@contextlib.contextmanager
def deferred_interrupts():
    """Hold an interruption (Ctrl-C, the driver's SIGINT, a hangup) pending until the block ends: between systemd
    accepting a start and its job being journaled, an interruption would leave a running unit that nothing proves this
    run's. The signal is delivered as soon as the block ends, and the usual compensation then stops what was started."""
    pending = []
    # Handlers are the process's (whichever thread a signal reaches); the mask is also inherited by the systemctl child.
    swap = threading.current_thread() is threading.main_thread()
    previous = {number: signal.signal(number, lambda signum, frame: pending.append(signum)) for number in DEFERRED_SIGNALS} if swap else {}
    held = signal.pthread_sigmask(signal.SIG_BLOCK, DEFERRED_SIGNALS)
    try:
        yield
    finally:
        signal.pthread_sigmask(signal.SIG_SETMASK, held)  # a signal held by the mask reaches the handler above here
        for number, handler in previous.items():
            signal.signal(number, signal.SIG_DFL if handler is None else handler)
        if pending:
            signal.raise_signal(pending[0])  # now, as if it had arrived here


def start_monitored(unit, guard, entry, holder):
    """systemctl start without blocking, then wait for the unit to be active while the live writer is watched. The job
    systemd enqueued is journaled at once, with interruptions held pending from the request until that record is
    durable; the invocation as soon as PID 1's own starting or started message for that job names it, and only then
    (an invocation of any other start is never taken for this run's)."""
    # Nothing may be queued for or running in the unit this run just installed, so the job systemd reports is this
    # request's own, never an existing one it merged into.
    require(pending_job(unit) is None and state(unit) in IDLE, f'{unit} has a job or runs before this run started it; review it by hand')
    no_dependency_directories()
    writer_dependencies(unit)
    with deferred_interrupts():
        # Do not enqueue extra jobs, including transitive jobs behind an already active prerequisite.
        out = run('systemctl', '--show-transaction', '--no-block', '--job-mode=ignore-requirements', 'start', unit)
        match = re.search(r'Enqueued anchor job (\d+) ' + re.escape(unit) + r'/start', out)
        require(match is not None, f'systemd reported no start job for {unit}: {out[-400:]}')
        holder['startJob'] = int(match.group(1))
        write_journal(entry)
    since = witness_since(holder)
    require(since is not None, f'the start of {unit} has no journal cursor in this boot')
    began = time.monotonic()
    while True:
        guard()
        info = show(unit, 'ActiveState', 'InvocationID')
        current = info['ActiveState']
        if info['InvocationID'] and not holder.get('invocation'):
            seen = witnessed(unit, since)
            require(seen in ([], [info['InvocationID']]), f'{unit} runs an invocation its start job did not create: {info["InvocationID"]} ({seen})')
            if seen:
                holder.update(invocation=info['InvocationID'], invocationWitnessed=True)
                write_journal(entry)
        if current == 'active' and holder.get('invocation'):
            return
        # A queued start shows inactive only for a moment; failed, or inactive after that, is a failed start.
        require(current != 'failed' and (current != 'inactive' or time.monotonic() - began < 10), f'{unit} failed to start ({current})')
        require(time.monotonic() - began < START_TIMEOUT, f'{unit} did not start within {START_TIMEOUT} s')
        time.sleep(1)


def startup_evidence(unit, invocation, pid, port=API, guard=None):
    """Once the writer is found: wait until it reports ready (after its startup backfill and maintenance, chain.ts
    startInternal), and record the height it then reports, which no backfill target can exceed, with its progress lines."""
    deadline = time.monotonic() + READY_TIMEOUT
    guard = guard or LiveGuard(unit)
    while True:
        healthy_now = guard()  # the live writer is sampled before any readiness is accepted, and must be healthy then
        report = (health(port).get('health') or {})
        if healthy_now and report.get('workerReady') is True and type(report.get('workerLatestIndexedBlock')) is int:
            break
        now = show(unit, 'ActiveState', 'InvocationID')
        require(now['ActiveState'] == 'active' and now['InvocationID'] == invocation, f'{unit} stopped or restarted while starting')
        require(time.monotonic() < deadline, f'{unit} did not report ready within {READY_TIMEOUT} s')
        time.sleep(1)
    ready_at = time.time()
    bound = {'readyIndexed': report['workerLatestIndexedBlock'], 'readyAt': ready_at,
             'backfill': backfill_evidence(unit, invocation, pid, ready_at), 'from': 'the writer\'s readiness and progress lines'}
    require(bound['backfill']['journalStart'], f'the start of {unit} is not in the journal; its backfill cannot be bounded')
    return bound


def restart_window(name, bound, lower, upper):
    """The block interval that contains a restart's backfill, from its recorded evidence; never one reaching a serial
    sample height after the backfill's target, which the comparator would otherwise excuse.
    - With progress lines, the target is exact (every line names it) and the first line's height minus the batch
      bounds the first block from below.
    - Without, the backfill contains no multiple of the batch (a line is logged at each). If no multiple lies between
      `lower` and the ready height either, [lower, ready] contains it and no serial sample height; otherwise the window is
      indeterminate and refused. A ready height below `lower` is the database's own: an empty backfill, passed as
      [lower, lower].
    `lower` never exceeds the backfill's first block; a lower start only covers rows the clone holds byte for byte."""
    backfill = bound['backfill']
    batch = backfill['batch']
    require(len(backfill['targets']) <= 1, f'the {name} backfill logged several targets {backfill["targets"]}; it cannot be bounded')
    if backfill['targets']:
        first, last = max(lower, backfill['firstLogged'] - (batch - 1)), backfill['targets'][0]
    elif bound['readyIndexed'] < lower:
        # Ready at the database's own height (never below it): nothing was backfilled. The comparator reads the
        # one-block interval [start, start] as such a restart, whose closing sample is at start - 1.
        first = last = lower
    else:
        # No line: the backfill holds no multiple of the batch. With none between `lower` and the ready height either,
        # [lower, ready] holds the whole backfill and no serial sample height; otherwise the window is indeterminate.
        multiple = -(-lower // batch) * batch
        require(multiple > bound['readyIndexed'], f'the {name} backfill logged no progress line and a sample height {multiple} lies between '
                f'{lower} and its ready height {bound["readyIndexed"]}: its window is indeterminate; start a new run')
        first, last = lower, bound['readyIndexed']
    last = min(last, upper)
    require(0 < first <= last, f'the {name} window [{first}, {last}] is empty; this round cannot be compared')
    return (name, first, last)


def verify_effective(pin, files, unit=UNIT, view=None, runtime=None, hooks=None, interpreter=None):
    """The unit systemd resolved: our fragment and drop-ins only, the private launcher, the private preflights. The
    backlog unit ends with the backlog checksum; the rollback unit runs exactly the installed preflights."""
    runtime, view = runtime or h.BACKLOG_RUNTIME, VIEW if view is None else view
    base, drops = unit_files(unit)
    installed_as_written(files, unit)  # what systemd loaded at the reload is on disk: exactly the bytes written
    info = show(unit, 'LoadState', 'FragmentPath', 'DropInPaths', 'User', 'Restart', 'BindPaths', 'BindReadOnlyPaths',
                'RuntimeDirectory', *SHADOWING, *RESOURCES, *STOPPING_SHOWN)
    require(info['LoadState'] == 'loaded' and info['FragmentPath'] == str(base), 'unexpected rehearsal unit fragment')
    expected = {str(path) for path in files if path.parent == drops}
    require(set(info['DropInPaths'].split()) == expected, 'unexpected rehearsal drop-in selection')
    dependencies = writer_dependencies(unit)
    require(info['User'] == show(h.LIVE, 'User')['User'], 'the rehearsal unit runs as a different user')
    require(info['Restart'] == 'no', 'the rehearsal unit restarts')
    require(not info['RuntimeDirectory'], 'the rehearsal unit declares a runtime directory that stopping it would remove')
    require(all(info[key] == value for key, value in RESOURCES.items()), 'the rehearsal unit lacks its resource limits')
    require(all(info[key] == value for key, value in STOPPING_SHOWN.items()), 'the rehearsal unit could not be ended if its writer ignored SIGTERM')
    require(any(entry.split(':')[:2] == [str(clone_path(pin)), str(h.DB)] for entry in info['BindPaths'].split()),
            'the private database bind mount is missing')
    require(any(entry.split(':')[:2] == [str(view), str(LIVE_DIR)] for entry in info['BindReadOnlyPaths'].split()),
            'the as-installed drop-in view is not bound into the rehearsal unit')
    starts = commands(unit, 'ExecStart')
    require(starts == [launch_command(files, unit)], 'the effective start command is not the private launcher')
    pre, live = commands(unit, 'ExecStartPre'), commands(h.LIVE, 'ExecStartPre')
    prefix = service_prefix(files) if hooks is not None else ''
    checksum = [f'/usr/bin/sha256sum --strict --status -c {h.BACKLOG_RUNTIME.app}/ops/backlog.sha256'] if runtime is h.BACKLOG_RUNTIME else []
    mapping = replacements(pin, files, unit)
    # Ordered and with multiplicity: each rewritten production preflight in its place, then the backlog checksum; also
    # typed, from systemd's own resolution of both units (executables, argv and flags).
    expected = [mapping.get(cmd, cmd) for cmd in live] + checksum
    require(pre == [prefix + cmd for cmd in expected], 'unexpected private preflight sequence')
    logical = typed_sequence(resolved_preflights(h.LIVE), mapping, checksum)
    if prefix:
        require(all(not flags and path == argv.split(' ')[0] for path, argv, flags in logical),
                'an inherited preflight has an unsupported flag or executable')
    wrapped = [(str(EMPTY_ENV), prefix + argv, flags) for _, argv, flags in logical] if prefix else logical
    require(resolved_preflights(unit) == wrapped,
            'the private preflights systemd resolved are not the live ones in their private forms, executables and flags included')
    require(set(mapping) <= set(live) and all(old.endswith(' production') for old in mapping),
            'a rewritten preflight is not a live production preflight')
    # The parser's reading of these files is systemd's, flags included, so every origin and flag reported is the one
    # systemd applies.
    parsed = [(directive_path(value), argv, directive_flags(value)) for argv, _, value in effective_preflights(files, unit)]
    require(parsed == logical, 'the private unit files do not parse to the preflights systemd resolved, executables and '
            'flags included; their origins are ambiguous, review them by hand')
    admitted = allowed_production([argv for _, argv, _ in logical], files, unit)
    hook_paths = []
    if hooks is not None:
        require(info['User'] == 'pi-indexer', 'the hook condition requires the private service account')
        require(resolved_preflights(unit, 'ExecStartEx') == [(str(EMPTY_ENV), starts[0], frozenset())] and starts[0].startswith(prefix),
                'the writer lacks its exact clean executable or flags')
        command = hook_condition(hooks)
        require(resolved_preflights(unit, 'ExecConditionEx') == [(str(EMPTY_ENV), command, frozenset())],
                'the private unit lacks its exact startup-hook condition under the service identity')
        hook_paths = [str(EMPTY_ENV), '/usr/bin/env', launcher_node(starts[0], runtime.app / 'release'), str(HOOK_PROBE), str(CODE), *(interpreter or {}).get('searchPath', [])]
        for row in (interpreter or {}).get('startupHooks', []):
            hook_paths.extend((row['path'], row['target']))
    unshadowed(info, admitted, [(str(clone_path(pin)), str(h.DB)), (str(view), str(LIVE_DIR))], hook_paths)
    return {'fragment': info['FragmentPath'], 'dropIns': info['DropInPaths'].split(), 'user': info['User'], 'dependencies': dependencies,
            'bindPaths': info['BindPaths'], 'bindReadOnlyPaths': info['BindReadOnlyPaths'], 'execStart': starts,
            'execStartPre': pre, 'replacedProductionPreflights': sorted(mapping), 'admittedProductionPreflights': admitted}


# Unit properties that can put other content at a path in the unit's namespace. None may cover a reviewed program or
# its interpreter, so the program systemd runs is the one the tool read.
SHADOWING = ('TemporaryFileSystem', 'RootDirectory', 'RootImage', 'MountImages', 'ExtensionImages', 'ExtensionDirectories')


def bind_targets(value):
    """The (source, destination) pairs of a BindPaths= or BindReadOnlyPaths= property as systemctl show reports it."""
    pairs = []
    for entry in value.split():
        parts = entry.lstrip('-').split(':')
        pairs.append((parts[0], parts[1] if len(parts) > 1 and parts[1] else parts[0]))
    return pairs


def unshadowed(info, admitted, expected, hook_paths=()):
    """No mount of the unit other than its expected binds is at, above or below a reviewed program or its interpreter,
    and the unit has no root directory, root image or other image or extension of its own."""
    covered = [Path(SAFE_INTERPRETER[0]), Path(os.path.realpath(SAFE_INTERPRETER[0])), *(Path(row['program']) for row in admitted)]
    require(not any(info.get(key) for key in SHADOWING if key != 'TemporaryFileSystem'),
            'the rehearsal unit has its own root, image or extension: review it by hand')
    destinations = [dst for pair in (bind_targets(info['BindPaths']) + bind_targets(info['BindReadOnlyPaths'])) if pair not in expected
                    for dst in (pair[1],)]
    destinations += [entry.split(':')[0] for entry in info.get('TemporaryFileSystem', '').split()]
    # Include lexical and resolved hook inputs even for the two expected mounts. Neither the
    # verifier nor its imports can come from the private copy or the drop-in view.
    all_targets = [dst for _, dst in bind_targets(info['BindPaths']) + bind_targets(info['BindReadOnlyPaths'])] + destinations
    for name in hook_paths:
        for path in (Path(name), Path(os.path.realpath(name))):
            require(all(path != dst and path not in dst.parents and dst not in path.parents
                        for dst in map(Path, all_targets)), f'a mount shadows startup-hook resolution at {path}')
    for destination in map(Path, destinations):
        clash = [str(path) for path in covered if path == destination or destination in path.parents or path in destination.parents]
        require(not clash, f'a mount of the rehearsal unit at {destination} covers a reviewed program or its interpreter: {", ".join(clash)}')


def programs_unchanged(admitted, pid=None):
    """After systemd ran the unit's preflights: every admitted program is still the file the tool read before the
    start (the same device and inode) with its reviewed bytes, so none was replaced while it was trusted; and, in the
    unit's own mount namespace (through its main process), each program and the interpreter are those same host files,
    whatever spelling a mount used, so no mount put other content there."""
    if pid is not None:
        # systemd builds each command's namespace from the same unit settings; the main process shows that result.
        interpreter = os.path.realpath(SAFE_INTERPRETER[0])
        for path in [SAFE_INTERPRETER[0], interpreter, *(row['program'] for row in admitted)]:
            try:
                seen, host = os.stat(PROC / str(pid) / 'root' / path.lstrip('/')), os.stat(path)
            except OSError as error:
                raise ValueError(f'the rehearsal unit\'s view of {path} cannot be compared with the host ({error}); the run is refused') from None
            require(os.path.samestat(seen, host), f'the rehearsal unit sees another file at {path} than the host; the run is refused')
    for row in admitted:
        try:
            again = reviewed_program(row['command'], PRIVATE_SAFE_PRODUCTION[row['command']])
        except (ValueError, OSError) as error:
            raise ValueError(f'the reviewed program {row["program"]} changed while the unit started ({error}); the run is refused') from None
        require(list(again) == [row['programSha256'], row['programIdentity']],
                f'the reviewed program {row["program"]} was replaced while the unit started; the run is refused')


def installed_as_written(files, unit):
    """The unit's files on disk are exactly the files this tool generated and wrote, byte for byte, with no other entry
    in its drop-in directory, so every digest the admission reports is of the bytes installed."""
    base, drops = unit_files(unit)
    require(sorted(os.listdir(drops)) == sorted(path.name for path in files if path.parent == drops),
            f'{drops} holds other files than this tool wrote')
    for path, data in files.items():
        require(read_bounded(path, DROP_LIMIT) == data, f'{path} is not the file this tool wrote; the run is refused')


def typed_sequence(rows, mapping, checksum):
    """A live unit's typed preflights (executable, argv, flags) mapped to the private forms: each rewritten argv in its
    place (its executable the rewrite's first word), then the backlog checksum when the unit has one."""
    mapped = [(mapping[argv].split(' ')[0] if argv in mapping else path, mapping.get(argv, argv), flags) for path, argv, flags in rows]
    return mapped + [(command.split(' ')[0], command, frozenset()) for command in checksum]


def effective_preflights(files, unit):
    """The controller's original private preflights in systemd order, before our final launch drop-in wraps them.
    Preserve every pinned origin, raw directive, execution flag and reset for comparison with the loaded command list."""
    base, drops = unit_files(unit)
    return preflights_of([(path, files[path]) for path in [base, *sorted((path for path in files if path.parent == drops and path.name != LAUNCH),
                                                                          key=lambda path: path.name)]])


def preflights_of(ordered):
    """ExecStartPre= directives of unit files in systemd's order, resets applied."""
    found = []
    for path, data in ordered:
        for line in unit_lines(data):
            match = re.fullmatch(r'ExecStartPre\s*=\s*(.*)', line)
            if match is None:
                continue
            value = match.group(1).strip()
            if not value:
                found = []
                continue
            found.append((' '.join(shlex.split(value.lstrip('-@+!:'))), path, value))
    return found


COMMAND_NOTE = 240  # the longest command quoted in a refusal


def brief_command(cmd):
    """A command as a refusal names it: a reviewed one in full; any other by its executable, options and first path
    argument (the script it runs), its remaining arguments only by count and digest, so an argument that carries a
    secret is never quoted. Printable and bounded either way."""
    if cmd not in PRIVATE_SAFE_PRODUCTION:
        words = cmd.split(' ')
        named, rest = [], []
        for at, word in enumerate(words):
            named.append(word)
            if at > 0 and word.startswith('/'):
                rest = words[at + 1:]
                break
        else:
            named, rest = words[:1], words[1:]
        cmd = ' '.join(named) + (f' <{len(rest)} more arguments, sha256 {sha(" ".join(rest).encode())[:16]}…>' if rest else '')
    text = cmd.encode('unicode_escape').decode('ascii')
    return text if len(text) <= COMMAND_NOTE else text[:COMMAND_NOTE] + f'… ({len(text)} characters)'


def installed_production_note():
    """For a refusal of the installed unit, read only: its production preflights as the files on disk give them, each
    with its origin and whether its directive and unit file are the reviewed ones (the program is not checked here),
    and whether the drop-ins systemd has loaded are the ones on disk."""
    try:
        base = h.UNITS / h.LIVE
        ordered = [(base, read_bounded(base, DROP_LIMIT))]
        ordered += [(path, read_bounded(path, DROP_LIMIT)) for path in sorted(h.LIVE_DIR.glob('*.conf'), key=lambda path: path.name)]
        data = dict(ordered)
        rows = []
        for argv, path, value in preflights_of(ordered):
            if not argv.endswith(' production'):
                continue
            allowed = PRIVATE_SAFE_PRODUCTION.get(argv)
            status = ('not reviewed' if allowed is None else
                      'reviewed; directive and unit file as pinned, program not checked here'
                      if (allowed['source'] == path.name and allowed['directive'] == value and sha(data[path]) == allowed['sha256'])
                      else 'reviewed, but its unit file or directive changed')
            rows.append(f'{brief_command(argv)} (from {path}; {status})')
        loaded = show(h.LIVE, 'DropInPaths')['DropInPaths'].split()
        disk = [str(path) for path, _ in ordered[1:]]
        state = 'systemd has loaded drop-ins of these paths (their loaded contents are not compared)' if loaded == disk else \
            f'systemd has loaded other drop-ins than the files on disk ({len(loaded)} loaded, {len(disk)} on disk): run daemon-reload after review'
        on_disk = {argv for argv, _, _ in preflights_of(ordered)}
        rows += [f'{brief_command(argv)} (loaded by systemd, not in the files on disk)'
                 for _, argv, _ in resolved_preflights(h.LIVE) if argv.endswith(' production') and argv not in on_disk]
        return f'; installed production preflights (on disk; {state}): ' + ('; '.join(rows) or 'none')
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        return f'; the installed production preflights could not be read: {error}'


@contextlib.contextmanager
def diagnosed():
    """A refusal of the installed unit (the controller's own pins, Pi unit config) names its production preflights."""
    try:
        yield
    except ValueError as error:
        raise ValueError(f'{error}{installed_production_note()}') from None


def unit_lines(data, section='Service'):
    """A unit file's logical lines of one section, as systemd's configuration parser reads them (conf-parser.c): a raw
    line whose first non-blank character is # or ; is a comment, also inside a continuation; a raw line ending in an
    unescaped backslash (odd parity, counted on that line as it is) continues: the backslash becomes a space and the
    next raw line is appended unchanged. Each logical line is then stripped; blank lines are dropped; section headers
    switch the section, and other sections are ignored."""
    lines, continuation, current = [], None, None

    def emit(text):
        nonlocal current
        logical = text.strip(' \t\n\r')
        if not logical or logical[0] in '#;':
            return
        if re.fullmatch(r'\[[^\]]+\]', logical):
            current = logical[1:-1]
        elif current == section:
            lines.append(logical)
    bom_seen = False
    for raw in re.split(r'\r\n|\n\r|\n|\r|\x00', data.decode()):
        stripped = raw.lstrip(' \t\n\r')
        if stripped and stripped[0] in '#;':
            continue
        if not bom_seen and raw.startswith('\ufeff'):
            # systemd drops the byte-order mark of the first non-comment line that starts with one (conf-parser.c).
            raw, bom_seen = raw[1:], True
        text = raw if continuation is None else continuation + raw
        escaped = False
        for char in raw:
            escaped = False if escaped else char == '\\'
        if escaped:
            continuation = text[:-1] + ' '
            continue
        continuation = None
        emit(text)
    if continuation is not None:
        emit(continuation)
    return lines


# A directive's execution prefixes, as systemd reports them in the Ex properties' flags (`@` only renames argv[0]).
PREFIX_FLAGS = {'-': 'ignore-failure', ':': 'no-env-expand', '+': 'privileged', '!': 'no-setuid', '@': None}


def directive_flags(value):
    """The flags systemd resolves from an Exec directive's prefixes."""
    flags, at = set(), 0
    while at < len(value) and value[at] in PREFIX_FLAGS:
        if value.startswith('!!', at):
            flags.add('ambient')
            at += 2
            continue
        flags.add(PREFIX_FLAGS[value[at]])
        at += 1
    flags.discard(None)
    return frozenset(flags)


def resolved_preflights(unit, prop='ExecStartPreEx'):
    """systemd's own resolution of a unit's preflights: each one's executable path, argv and flags (`systemctl show -p
    ExecStartPreEx`). systemd prints argv joined by spaces, so argument boundaries are those of the raw directives,
    which the reviewed nine pin exactly."""
    return [(path, argv, frozenset(flags.split())) for path, argv, flags in
            re.findall(r'path=(\S+) ; argv\[\]=(.*?) ; flags=(.*?) ; ', run('systemctl', 'show', '-p', prop, '--', unit))]


def directive_path(value):
    """The executable a raw Exec directive runs: its first word after the prefixes (with `@`, argv[0] follows it)."""
    words = shlex.split(value.lstrip('-@+!:'))
    return words[0] if words else ''


def expands_at_execution(value):
    """Whether systemd expands an environment variable in a raw directive when it runs it: a `$` that is not part of an
    escaped `$$`, unless the `:` prefix turns expansion off."""
    prefix = value[:len(value) - len(value.lstrip('-@+!:'))]
    return ':' not in prefix and '$' in value.replace('$$', '')


FLAG_PREFIXES = tuple(PREFIX_FLAGS)


def preflight_program(path, pin):
    """A reviewed preflight program as root trusts it: an absolute path that is root's at every level with no group or
    other write and no symbolic link (root_owned), opened through a no-follow descriptor whose file is itself a regular
    file of root's without group or other write, read bounded, with exactly its reviewed sha256. Returns the digest and
    the file's device and inode, from that same descriptor."""
    path = Path(path)
    require(path.is_absolute() and '..' not in path.parts, f'unexpected program path {path}')
    root_owned(path)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    with os.fdopen(fd, 'rb') as handle:
        info = os.fstat(handle.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == ROOT_UID and not info.st_mode & 0o022 and info.st_size <= PROGRAM_LIMIT,
                f'{path} is not a regular file of root\'s without group or other write')
        data = handle.read(PROGRAM_LIMIT + 1)
    require(len(data) == info.st_size and sha(data) == pin, f'{path} differs from its reviewed sha256 {pin}')
    return sha(data), [info.st_dev, info.st_ino]


def reviewed_program(cmd, allowed):
    """The program a reviewed command runs is exactly its reviewed program, under the reviewed interpreter, with its
    reviewed bytes."""
    tokens, program = cmd.split(' '), allowed['program']
    require(tuple(tokens[:2]) == SAFE_INTERPRETER and len(tokens) > 3 and tokens[2] == program and tokens.count(program) == 1,
            f'the command does not run its reviewed program {program}')
    return preflight_program(program, allowed['programSha256'])


def allowed_production(pre, files, unit):
    """Every preflight of the private unit still ending in ` production` must be one this tool reviewed as safe in the
    private namespace (PRIVATE_SAFE_PRODUCTION): that exact command, once, effective from the named unit file (no later
    reset or repeat) with its pinned bytes and exactly the reviewed directive, which carries no execution flag (a
    privileged or failure-ignoring preflight is never admitted), running exactly its reviewed program with that
    program's pinned bytes, read through a no-follow descriptor on a trusted path. Any other is refused, by name. Returns
    each admitted preflight with its origin and pins."""
    base, drops = unit_files(unit)
    effective = effective_preflights(files, unit)
    found = [cmd for cmd in pre if cmd.endswith(' production')]
    problems, admitted = [], []  # every unresolved preflight is reported together
    # An argument expanded from the environment at execution could select a mode the suffix does not show. Classified on
    # every effective directive, the same at check and at start.
    problems += [f'a preflight of the private unit expands an argument at execution: {brief_command(argv)} (from {path}); review it by hand'
                 for argv, path, value in effective if expands_at_execution(value)]
    # Exactly the reviewed set: a reset that drops one of them changes what the reviewed unit checks.
    problems += [f'a reviewed production preflight is missing from the private unit: {cmd}' for cmd in PRIVATE_SAFE_PRODUCTION if cmd not in found]
    for cmd in dict.fromkeys(found):  # each distinct command once; a repeat is refused below
        allowed = PRIVATE_SAFE_PRODUCTION.get(cmd)
        origins = [(path, value) for argv, path, value in effective if argv == cmd]
        where = ', '.join(f'{path} (flags {sorted(directive_flags(value))}, directive sha256 {sha(value.encode())[:16]}…)'
                          for path, value in origins) or 'an origin the files do not show'
        if allowed is None:
            problems.append(f'a production preflight remains in the private unit: {brief_command(cmd)} (from {where})')
            continue
        source = base if allowed['source'] == 'base unit' else drops / allowed['source']
        if allowed['directive'].startswith(FLAG_PREFIXES) or any(value.startswith(FLAG_PREFIXES) for _, value in origins):
            # A directive with an execution flag (privileged, ignore-failure, ...) is never admitted.
            problems.append(f'a reviewed production preflight carries an execution flag: {cmd} (from {where})')
        elif found.count(cmd) != 1 or len(origins) != 1:
            problems.append(f'a reviewed production preflight occurs more than once: {cmd} (from {where})')
        elif not (origins == [(source, allowed['directive'])] and source in files and sha(files[source]) == allowed['sha256']):
            problems.append(f'a reviewed production preflight is not in its pinned unit file: {cmd} (from {where})')
        else:
            try:
                digest, found_identity = reviewed_program(cmd, allowed)
            except (ValueError, OSError) as error:
                problems.append(f'a reviewed production preflight does not run its reviewed program: {cmd}: {error}')
                continue
            admitted.append({'command': cmd, 'source': str(source), 'directive': origins[0][1], 'sourceSha256': allowed['sha256'],
                             'program': allowed['program'], 'programSha256': digest, 'programIdentity': found_identity})
    require(not problems, '; '.join(problems))
    return admitted


def production_preflights(files, unit=UNIT, expected=None):
    """For check, before anything is copied: the private unit's effective production preflights, each with its origin,
    refused by name unless reviewed (allowed_production applies the same rule to the unit systemd loads), and reported
    as admitted with their pins. With `expected` (the sequence systemd resolved for the live unit, mapped to the private
    forms), the parsed sequence must be exactly it, or an origin could be ambiguous."""
    effective = effective_preflights(files, unit)
    require(expected is None or [(directive_path(value), argv, directive_flags(value)) for argv, _, value in effective] == expected,
            'the private unit files do not parse to the preflights systemd resolves, executables and flags included; '
            'their origins are ambiguous, review them by hand')
    rows = [{'command': argv, 'source': str(path), 'directive': value} for argv, path, value in effective if argv.endswith(' production')]
    admitted = {row['command']: row for row in allowed_production([argv for argv, _, _ in effective], files, unit)}
    return [{**row, 'admitted': True, 'sourceSha256': admitted[row['command']]['sourceSha256'],
             'program': admitted[row['command']]['program'], 'programSha256': admitted[row['command']]['programSha256']} for row in rows]


# The reviewed tool authenticates the code used to inspect a no-site interpreter before executing those bytes.
HOOK_PROBE = Path(__file__).parent / 'pi-transfer/startup-hooks.py'
HOOK_PROBE_SHA256 = '76f1883815913992b4499e227c9b3014775bd3fcc07663cfa009d493c30f9336'


EMPTY_ENV = HOOK_PROBE.with_name('empty-env-x86_64')
EMPTY_ENV_SHA256 = '4887c1fe08ec68c4b364848ea205cd25ae7f4b278fe3ea04cda36521acfd9cf1'


def verify_service_entry():
    # A static executable makes the first execve with zero environment entries before a
    # dynamic loader (Python, Node, flock or sleep) can inspect the manager environment.
    require(re.fullmatch(r'/[a-zA-Z0-9_./-]+', str(EMPTY_ENV)) and os.access(EMPTY_ENV, os.X_OK),
            'the service entry path must be absolute, plain and executable')
    read_pinned(EMPTY_ENV, EMPTY_ENV_SHA256, 4096)


def hook_condition(hooks):
    verify_service_entry()
    read_pinned(HOOK_PROBE, HOOK_PROBE_SHA256, 1 << 20)
    require(HEX.fullmatch(hooks), 'unsafe startup-hook pin')
    verify_inventory(CODE, for_unit=True)
    imports = ' ' + OWNER['imports'] if OWNER.get('imports') else ''
    return f'{EMPTY_ENV} {SAFE_INTERPRETER[0]} -I -S -B {HOOK_PROBE} {SAFE_INTERPRETER[0]} {hooks} {service_ids()[0]} {CODE} {CONTROLLER_INVENTORY}{imports}'


def interpreter_report():
    """Use the discovery probe's authenticated bytes and the current interpreter with site initialization disabled."""
    executable = SAFE_INTERPRETER[0]
    source = read_bounded_any(HOOK_PROBE)
    require(sha(source) == HOOK_PROBE_SHA256, 'the startup-hook probe differs from the reviewed implementation')
    mode = ['--host-baseline', 'self', *([OWNER['token']] if OWNER.get('token') else [])] if OWNER.get('baseline') else (['--service-view'] if os.geteuid() == 0 else [])
    done = subprocess.run([sys.executable, '-I', '-S', '-B', '-c', source.decode(), str(executable), *mode],
                          stdin=subprocess.DEVNULL, capture_output=True, timeout=240, check=False)
    require(done.returncode in (0, 3), 'the no-site startup-hook probe failed: ' + done.stderr.decode(errors='replace')[-400:])
    report = json.loads(done.stdout)
    require(isinstance(report, dict) and (done.returncode == 0) == (report.get('startupHooksComplete') is True),
            'inconsistent startup-hook inventory')
    report['startupHooksSha256'] = report['inventory']
    return report


def hooks_digest(report):
    """The reviewed form of an interpreter report: the resolved interpreter and its sha256, and each startup hook's
    full hook row, including link and cache metadata, and the ordered search path used by discovery."""
    value = {'resolved': report.get('resolved'), 'sha256': report.get('sha256'), 'searchPath': report.get('searchPath', []),
             'hooks': sorted(report.get('startupHooks') or [], key=lambda row: row['path'])}
    return sha(json.dumps(value, sort_keys=True, separators=(',', ':')).encode())


def pinned_hooks(report, pin):
    """With a reviewed inventory digest (--startup-hooks-sha256): the inventory must be complete and exactly that one."""
    if pin is None:
        return
    require(report.get('startupHooksComplete') is True, 'the interpreter startup-hook inventory is not complete')
    found = hooks_digest(report)
    if OWNER.get('baseline'):
        require(report.get('hostBaselineSha256') == OWNER['baseline'], 'host baseline differs from the reviewed digest')
        imports = report.get('serviceImportsSha256')
        require(isinstance(imports, str) and HEX.fullmatch(imports), 'no prospective import inventory')
        OWNER['imports'] = imports
    require(found == pin, f'the interpreter startup-hook inventory is {found}, not the reviewed {pin}')


def read_bounded_any(path, limit=1 << 20):
    """A regular file's bytes through a no-follow descriptor, bounded (for reports; no ownership rule)."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    with os.fdopen(fd, 'rb') as handle:
        require(stat.S_ISREG(os.fstat(handle.fileno()).st_mode), f'{path} is not a regular file')
        data = handle.read(limit + 1)
    require(len(data) <= limit, f'{path} exceeds {limit} bytes')
    return data


def listeners(pid):
    """The private writer's API socket listens on loopback, and anything on either rehearsal port is the private writer
    on loopback. The pinned writers run the combined entry point, which serves /metrics on its API socket and opens no
    separate metrics listener (src/combined.ts; only the standalone worker does), so the metrics port must merely be
    the writer's if it is open at all; the launcher still binds it to loopback."""
    rows = run('ss', '-ltnpH', f'( sport = :{API} or sport = :{METRICS} )').splitlines()
    found = {}
    for row in rows:
        fields = row.split()
        local = next((f for f in fields if f.endswith((f':{API}', f':{METRICS}'))), '')
        require(local.rsplit(':', 1)[0] == LOOPBACK and f'pid={pid},' in row, 'a rehearsal listener is not the private writer on loopback: ' + row)
        found[int(local.rsplit(':', 1)[1])] = local
    require(API in found, 'the private writer does not listen on its API port')
    return sorted(found.values())


def private_identity(clone, unit=UNIT, view=None, release=None, guard=None):
    """The controller's worker_identity() as installed: the selected release, native Kasumi, the clone mount; for the
    backlog unit also the threshold. With `release`, the process must also run from that release directory."""
    view = VIEW if view is None else view
    deadline = time.monotonic() + IDENTITY_TIMEOUT
    while True:
        try:
            with pointed_at(view):
                pid = h.worker_identity(unit, clone)
            if release is not None:
                require((PROC / str(pid) / 'cwd').resolve() == release, f'the private writer does not run {release}')
            environ = (PROC / str(pid) / 'environ').read_bytes().split(b'\0')
            for key, value in (('PORT', API), ('WORKER_METRICS_PORT', METRICS), ('HOST', LOOPBACK), ('WORKER_METRICS_HOST', LOOPBACK)):
                require([item for item in environ if item.startswith(key.encode() + b'=')] == [f'{key}={value}'.encode()],
                        f'private process does not select {key}={value}')
            seen = PROC / str(pid) / 'root' / str(LIVE_DIR)[1:]
            require(sorted(p.name for p in seen.iterdir()) == sorted(p.name for p in view.iterdir()) and
                    all(os.path.samestat((seen / p.name).stat(), p.stat()) for p in view.iterdir()),
                    'the private namespace does not see the as-installed drop-ins')
            return pid, listeners(pid)
        except (ValueError, OSError):
            if state(unit) != 'active' or time.monotonic() > deadline:
                raise
            if guard is not None:
                guard()  # the live writer is watched while the private one comes up
            time.sleep(5)


def install_unit(entry, files, unit=UNIT, holder=None):
    """The unit's fragment and drop-in directory, the directory's creation and identity journaled first."""
    holder = entry if holder is None else holder
    base, drops = unit_files(unit)
    holder['dropsPending'] = True
    write_journal(entry)
    drops.mkdir(mode=0o755)
    os.chmod(drops, 0o755)
    holder['dropsIdentity'] = identity(drops)
    write_journal(entry)
    for path, data in files.items():
        atomic(path, data, 0o644)
    sync_directory(UNIT_DIR)
    holder['unitInstalled'] = True  # from now on, in this boot, every file must be present until cleanup begins
    write_journal(entry)


def make_view(entry, view=None, holder=None, staged=True):
    """Create a view, journaling its intent, identity, planned inventory and inventory in `holder` (the journal itself
    for the backlog unit's view, its rollback record for the rollback view) before and as it is filled."""
    view, holder = VIEW if view is None else view, entry if holder is None else holder
    view.parent.mkdir(mode=0o755, exist_ok=True)
    root_owned(view.parent)
    holder['viewPending'] = True
    holder['viewPlanned'] = planned_view(staged)
    write_journal(entry)
    view.mkdir(mode=0o755)
    os.chmod(view, 0o755)
    holder['viewIdentity'] = identity(view)
    write_journal(entry)
    fill_view(view, staged)
    holder['viewFiles'] = view_inventory(view)
    require(holder['viewFiles'] == holder['viewPlanned'], 'the drop-ins changed while the view was filled')
    write_journal(entry)


def planned_view(staged):
    """What fill_view() will copy, by name with digests, from the same checks and bounded reads fill_view() applies."""
    planned = {source.name: sha(drop_in_bytes(source)) for source in sorted(h.LIVE_DIR.glob('*.conf'))}
    if staged:
        runtime = h.BACKLOG_RUNTIME
        layer = staged_drop(runtime)
        h.verify_pins([(layer, h.runtime_drop_pins(runtime)[runtime.drop_name])])
        planned[runtime.drop_name] = sha(read_bounded(layer, DROP_LIMIT))
    return planned


DROP_LIMIT = 1 << 20  # a drop-in is a few kilobytes
STAGED_DROP = 'zz-116-stats-backlog.conf'  # the controller's BACKLOG_RUNTIME.drop_name (agrees())


def drop_in_bytes(source):
    """One installed drop-in, as the controller trusts it: a regular file on a trusted path, read bounded."""
    h.trusted(source)
    require(source.is_file() and not source.is_symlink(), 'unexpected drop-in entry: ' + str(source))
    return read_bounded(source, DROP_LIMIT)


def view_inventory(view=None):
    files = {}
    view = VIEW if view is None else view
    for path in sorted(view.iterdir()):
        info = path.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and not info.st_mode & 0o022, f'unexpected view entry {path}')
        files[path.name] = sha(path.read_bytes())
    return files


def copy_command(dest, recorded):
    """The pinned copier from this run's helper directory, with its recorded destination."""
    run_id = TAG['run']
    return f'{EMPTY_ENV} /usr/bin/python3 -I -S -B {tools_dir(run_id) / COPIER_SCRIPT} {dest} {recorded[0]}:{recorded[1]}'


def recorded_copy(command, dest, recorded):
    current = copy_command(dest, recorded)
    legacy = current.removeprefix(str(EMPTY_ENV) + ' ').replace(' -I -S -B ', ' -I ', 1)
    return command in (current, legacy)


def run_copier(unit, command, dest):
    """The pinned copier as the service user in this run's own transient unit, capped like the writer, with no network
    and no socket, reading the live database through a read-only view and writing only its recorded destination."""
    verify_service_entry()
    out = run('systemd-run', '--quiet', '--wait', '--pipe', '--collect', f'--unit={unit}', '--expand-environment=no', '--uid=pi-indexer', '--gid=pi-indexer',
              f'--property=RuntimeMaxSec={CLONE_TIMEOUT}', *copier_properties(), f'--property=ReadOnlyPaths={DB}', f'--property=ReadWritePaths={dest}',
              *command.split(' '), timeout=CLONE_TIMEOUT + 60)
    return json.loads(out.splitlines()[-1])


def verify_clone(pin, live_identity):
    clone = clone_path(pin)
    require(identity(clone) == live_identity, 'the clone directory changed after copying')
    fd = os.open(clone / 'MANIFEST', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as handle:
        info = os.fstat(handle.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_size <= 1 << 16 and info.st_dev == live_identity[0], 'unexpected clone MANIFEST')
        manifest = handle.read(1 << 16)
    require(manifest[24:40].hex() == DATABASE_ID and not os.path.samestat(clone.stat(), h.DB.stat()),
            'the clone is not a separate copy of the admitted database')


UNIT_STARTING = '7d4958e842da4a758f6c1cdc7b36dcc5'


def journal_cursor():
    """The journal's current position: only entries after it can be about a start this run is about to request."""
    match = re.search(r'-- cursor: (\S+)', run('journalctl', '-n', '0', '--show-cursor', '--no-pager'))
    require(match is not None, 'the journal reports no cursor')
    return match.group(1)


def witnessed(unit, since):
    """systemd's own record of the start this run submitted: the distinct invocation IDs of the unit's messages, after
    the journal cursor taken before the request and in the recorded boot, its starting and started messages that carry
    the job ID systemctl reported for that request. `since` is (cursor, boot, job)."""
    cursor, boot, job = since
    rows = [row for message in (UNIT_STARTING, UNIT_STARTED)
            for row in journal_json(f'--after-cursor={cursor}', '_PID=1', f'UNIT={unit}', f'_BOOT_ID={boot.replace("-", "")}',
                                    f'JOB_ID={job}', f'MESSAGE_ID={message}')]
    return sorted({row['INVOCATION_ID'] for row in rows if isinstance(row.get('INVOCATION_ID'), str) and row['INVOCATION_ID']})


def pending_job(unit):
    """The unit's queued or running job, as (id, type), from systemd's job list filtered to it; None only when the list
    is empty. Any row that is not `<id> <unit> <type> <state>` for this unit is refused, never read as no job."""
    out = run('systemctl', 'list-jobs', '--no-legend', '--no-pager', '--', unit)
    lines = [line for line in out.splitlines() if line.strip()]
    if not lines or lines == ['No jobs running.']:
        return None
    row = lines[0].split()
    require(len(lines) == 1 and len(row) == 4 and re.fullmatch(r'[1-9][0-9]{0,9}', row[0]) is not None and int(row[0]) < 1 << 32 and
            row[1] == unit and row[2] in JOB_TYPES and row[3] in ('waiting', 'running'), f'unexpected job list for {unit}: {out[-400:]}')
    return int(row[0]), row[2]


JOB_TYPES = ('start', 'verify-active', 'stop', 'reload', 'restart', 'try-restart', 'try-reload', 'reload-or-start', 'nop')


def owned(unit, known, invocation, recorded_run=True, since=None, witnessed_record=False):
    """Refuse unless a loaded rehearsal unit is this run's: our fragment and exactly the recorded drop-ins, with their
    recorded bytes, and its recorded invocation. An active unit whose start was interrupted before its invocation was
    journaled is this run's only if systemd's messages for the start job this run submitted (`since`) name exactly one
    invocation, and that is the active one."""
    recorded_files(unit, known)
    base, drops = unit_files(unit)
    job = pending_job(unit)
    info = show(unit, 'LoadState', 'ActiveState', 'FragmentPath', 'DropInPaths', 'InvocationID', 'FreezerState')
    info['pendingJob'] = job
    # A queued or running start job must be the one this run submitted; a stop job only stops what is proven below.
    require(job is None or job[1] == 'stop' or (since is not None and job == (since[2], 'start')),
            f'{unit} has a {job and job[1]} job {job and job[0]} this run did not submit; review it by hand')
    if info['LoadState'] in ('not-found', ''):
        require(info['ActiveState'] in IDLE and job is None, f'{unit} is active without a unit file; review it by hand')
        return info
    recorded = {p for p in known if Path(p).parent == drops}
    require(recorded_run and info['FragmentPath'] == str(base) and set(info['DropInPaths'].split()) == recorded,
            f'{unit} is not the recorded rehearsal unit; review it by hand')
    if info['ActiveState'] not in IDLE:
        if invocation:
            require(info['InvocationID'] == invocation, f'{unit} runs another invocation; review it by hand')
            # An invocation recorded without PID 1's witness for this run's start job (by an earlier revision) must be
            # witnessed now.
            require(witnessed_record or (since is not None and witnessed(unit, since) == [invocation]),
                    f'{unit} runs an invocation no start job of this run is known to have created; review it by hand')
        else:
            require(since is not None and info['InvocationID'] and witnessed(unit, since) == [info['InvocationID']],
                    f'{unit} is active without an invocation this run recorded or witnessed; review it by hand')
    return info


def owned_unit(entry):
    record = entry or {}
    return owned(UNIT, record.get('files', {}), record.get('invocation'), entry is not None, witness_since(record),
                 record.get('invocationWitnessed') is True)


def owned_current(entry):
    """The private unit of the round the run is in, proven this run's."""
    return owned_rollback(entry) if entry['phase'].startswith('rollback') else owned_unit(entry)


def owned_rollback(entry):
    record = (entry or {}).get('rollback') or {}
    return owned(ROLLBACK_UNIT, record.get('files', {}), record.get('invocation'), entry is not None, witness_since(record),
                 record.get('invocationWitnessed') is True)


def witness_since(record):
    """The start this run submitted, in this boot: the journal cursor before the request and the job systemd enqueued for
    it. Without the job (an interruption before systemctl answered) nothing is witnessed."""
    if same_boot(record) and isinstance(record.get('startCursor'), str) and type(record.get('startJob')) is int:
        return record['startCursor'], record['boot'], record['startJob']
    return None


def exact_command(property_value, command):
    return isinstance(command, str) and re.findall(r'path=(\S+) ; argv\[\]=(.*?) ; ', property_value) == [(command.split(' ', 1)[0], command)]


def owned_command(unit, command, label='process'):
    """A transient unit of this run, proven by its exact recorded command while it is active."""
    job = pending_job(unit)
    info = show(unit, 'LoadState', 'ActiveState', 'ExecStart', 'FreezerState')
    info['pendingJob'] = job
    if info['ActiveState'] not in IDLE or job is not None:
        require(exact_command(info['ExecStart'], command), f'{unit} is not the recorded {label}; review it by hand')
    return info


def owned_copier(entry):
    return owned_command(entry['copier'], entry.get('copierCommand'), 'copier')


def stop_proven(targets):
    """Stop units by their proofs (`prove()` refuses unless the unit is this run's), thawing each first and deciding
    from the proof's own reading. A start job the proof admitted (this run's own, or a transient unit's with its exact
    command) is cancelled by its ID first, and the unit proven again; only then is a running unit stopped. systemd
    stops by unit, not by invocation: the proof right before the stop is the bound. Afterwards the unit must be
    inactive with no job, or it is refused for review."""
    for unit, prove in targets:
        info = prove()
        if info.get('FreezerState') not in ('running', '', None):
            run('systemctl', 'thaw', unit)
            info = prove()
        job = info.get('pendingJob')
        if job is not None and job[1] == 'start':
            with contextlib.suppress(subprocess.CalledProcessError):  # it may have finished meanwhile
                run('systemctl', 'cancel', str(job[0]))
            info = prove()
            require(info.get('pendingJob') is None or info['pendingJob'][1] == 'stop',
                    f'{unit} still has a start job after it was cancelled; review it by hand')
        if info['ActiveState'] not in IDLE or info.get('pendingJob') is not None:
            run('systemctl', 'stop', unit, timeout=STOP_TIMEOUT)  # right after the fresh proof
        require(state(unit) in IDLE and pending_job(unit) is None, f'{unit} did not stop')


def stop_owned(entry):
    """Stop every process this run started: the copiers, the sandbox probes, the comparator and both private units. All
    of them are proven to be this run's before any is stopped, and each is proven again immediately before its own."""
    provers = owned_provers(entry)
    for _, prove in provers:
        prove()
    for unit, prove in provers:
        stop_proven([(unit, prove)])


def nothing_volatile(entry):
    """After a reboot nothing under /run is this run's any more: whatever is there now, or any unit by one of this run's
    names, was made since, by someone else. Refused for review; checked again right before anything is deleted."""
    for path in (*unit_files(UNIT), *unit_files(ROLLBACK_UNIT), VIEW, ROLLBACK_VIEW):
        require(not (path.exists() or path.is_symlink()), f'{path} exists after a reboot; nothing proves it this run\'s; review it by hand')
    leftovers = sorted(name for name in (os.listdir(UNIT_DIR) if UNIT_DIR.is_dir() else []) if name.startswith(f'.rehearsal-{entry["run"]}-'))
    require(not leftovers, f'{UNIT_DIR} holds {leftovers} after a reboot; nothing proves them this run\'s; review them by hand')
    # Nor is any unit by one of this run's names: a transient unit with the recorded command is not proof either.
    for unit in recorded_units(entry):
        info = show(unit, 'LoadState', 'ActiveState')
        require(info['LoadState'] in ('not-found', '') and info['ActiveState'] in IDLE and pending_job(unit) is None,
                f'{unit} exists after a reboot; nothing proves it this run\'s; review it by hand')


def recorded_units(entry):
    """Every unit name this run recorded, whether or not its command was recorded yet."""
    roll, copy, offline, keeper = (entry.get(key) or {} for key in ('rollback', 'reference', 'offline', 'keeper'))
    names = [UNIT, entry['copier'], *((ROLLBACK_UNIT,) if entry.get('rollback') is not None else ()), copy.get('copier'),
             *(probe.get('unit') for probe in (entry.get('probes') or {}).values()), offline.get('unit'), keeper.get('unit')]
    return [name for name in dict.fromkeys(names) if name]


def owned_provers(entry):
    """Every process this run may have started, with the proof that it is this run's."""
    provers = [(entry['copier'], lambda: owned_copier(entry)), (UNIT, lambda: owned_unit(entry))]
    if entry.get('keeper') is not None:
        provers.append((entry['keeper']['unit'], lambda: owned_command(entry['keeper']['unit'], entry['keeper']['command'], 'keeper')))
    if entry.get('rollback') is not None:
        provers.append((ROLLBACK_UNIT, lambda: owned_rollback(entry)))
    if entry.get('reference') is not None and entry['reference'].get('command'):
        copy = entry['reference']
        provers.append((copy['copier'], lambda: owned_command(copy['copier'], copy['command'], 'copier')))
    for probe in (entry.get('probes') or {}).values():
        provers.append((probe['unit'], lambda probe=probe: owned_command(probe['unit'], probe['command'], 'sandbox probe')))
    if entry.get('offline') is not None:
        offline = entry['offline']
        provers.append((offline['unit'], lambda: owned_command(offline['unit'], offline['command'], 'comparator')))
    return provers


def compensate(entry, error, stop):
    """After a failed start: stop what it started. If that fails too, the failure is journaled and raised with the
    original one, never swallowed: the unit is then for review by hand."""
    try:
        stop()
    except Exception as failure:
        entry['stopError'] = f'{type(failure).__name__}: {failure}'[:2000]
        note = ''
        try:
            write_journal(entry)
        except Exception as unrecorded:
            note = f'; nor could that be journaled ({type(unrecorded).__name__}: {unrecorded})'
        raise ValueError(f'{type(error).__name__}: {error}; what it started could not be stopped ({failure}){note}; review it by hand') from error


def stamp_reservation(fd, before, after):
    """Persist the reservation in the driver's evidence area independently of this tool's movable receipt tree."""
    if fd is None:
        return
    require(fd > 2 and OWNER['token'] is not None, 'a stamped reservation requires the owning driver')
    info = os.fstat(fd)
    owner = {'owner': OWNER['token']}
    require(stat.S_ISREG(info.st_mode) and info.st_uid == ROOT_UID and info.st_nlink == 1
            and not info.st_mode & 0o077 and info.st_size <= 1024 and
            json.loads(os.pread(fd, 1024, 0)) == {**owner, **before}, 'invalid or reused stamped reservation')
    data = (json.dumps({**owner, **after}) + '\n').encode()
    require(os.pwrite(fd, data, 0) == len(data), 'short stamped reservation write')
    os.ftruncate(fd, len(data))
    os.fsync(fd)


def start(hooks=None, reservation_fd=None):
    if hooks is not None:
        pinned_hooks(interpreter_report(), hooks)  # before the inspection writes its view
    with diagnosed():  # a refusal before anything exists names the installed production preflights
        pin = campaign_pin()
        report, files = inspect(pin, hooks)
    pinned_hooks(report.get('interpreter') or {}, hooks)  # the inventory this run records, before anything is written
    stage = c.pinpath(pin)
    scratch, clone = stage / 'canary', clone_path(pin)
    host_storage_view()
    resources, unrestored = receipt_inventory()
    require(not resources and not unrestored, f'cannot start with unexplained or unrestored receipt resources: {resources + unrestored}')
    stage_record = stage_proof(pin)
    run_id = time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())
    folder = RECEIPTS / 'runs' / run_id
    if path_present(folder):
        raise FileExistsError(f'{folder} already exists')
    reserving = {'state': 'reserving', 'run': run_id}
    stamp_reservation(reservation_fd, {'state': 'never-reserved'}, reserving)
    ensure_receipts()
    folder.mkdir(mode=0o750)  # exclusive under the controller lock, even after a backwards clock step
    sync_directory(folder.parent)
    reservation_identity = identity(folder)
    stamp_reservation(reservation_fd, reserving, {'state': 'reserved', 'run': run_id, 'identity': reservation_identity})
    TAG['run'] = run_id
    entry = {'schema': SCHEMA, 'run': run_id, 'phase': 'cloning', 'unit': UNIT, 'copier': f'{COPIER_PREFIX}{run_id}.service',
             'runIdentity': reservation_identity, 'stage': stage_record, 'retainedOutputs': {}, 'retainedReceipts': {},
             'pin': pin, 'clone': str(clone), 'view': str(VIEW), 'files': report['files'], 'ports': report['ports'],
             'startedAt': time.time(), 'boot': boot_id(), 'node': report['offline']['node'], 'nodeFile': report['offline']['nodeFile']}
    if OWNER['token'] is not None:
        entry['owner'] = OWNER['token']  # under the controller lock: only this launch's commands act on the run
    write_journal(entry)  # before creating any rehearsal resource inside the reserved receipt directory
    receipt(entry, 'check.json', report)
    try:
        ensure_tools(entry)  # the pinned copier (and comparator) this run uses, in its own helper directory
        open_receipts(entry)  # so the service user can run the copier from there
        entry['scratchPending'] = True
        write_journal(entry)
        scratch.mkdir(mode=0o700)  # root-owned and empty until its identity is journaled
        entry['scratch'] = identity(scratch)
        write_journal(entry)
        os.chmod(scratch, 0o755)  # stays root's: the service user can neither rename nor replace what it holds
        clone.mkdir(mode=0o700)  # the copier's destination, created and recorded by root before it is handed over
        entry['live'] = identity(clone)
        entry['copierCommand'] = copy_command(clone, entry['live'])
        write_journal(entry)
        account = pwd.getpwnam('pi-indexer')
        os.chown(clone, account.pw_uid, account.pw_gid)
        # The clone holds at least the height the live writer has published now (published implies committed, and the
        # copier reads the WAL to its full length after this): the private writer's startup backfill starts above it.
        before = indexed(health(LIVE_API))
        require(isinstance(before, int), 'the live writer does not report its indexed height')
        entry['cloneLive'] = {'indexedBefore': before, 'time': time.time()}
        write_journal(entry)
        copy = run_copier(entry['copier'], entry['copierCommand'], clone)
        entry['cloneLive']['indexedAfter'] = indexed(health(LIVE_API))
        write_journal(entry)
        require(copy.get('databaseId') == h.DB_ID == DATABASE_ID, 'copied unexpected Kasumi database: ' + str(copy.get('databaseId')))
        verify_clone(pin, entry['live'])
        free = shutil.disk_usage(stage).free
        require(free > report['disk']['databaseBytes'], f'too little space left after copying for the private writer to grow: {free}')
        entry.update(phase='unit', cloneReport=copy)
        write_journal(entry)
        make_view(entry)
        with pointed_at(VIEW):
            require(backlog_runtime() is h.BACKLOG_RUNTIME and private_files(pin, h.BACKLOG_RUNTIME, hooks=hooks) == files,
                    'the as-installed view changed since the check')
        install_unit(entry, files)
        run('systemctl', 'daemon-reload')
        run('systemd-analyze', 'verify', UNIT)
        with pointed_at(VIEW):
            effective = verify_effective(pin, files, hooks=hooks, interpreter=report.get('interpreter'))
        verify_clone(pin, entry['live'])
        require(identity(VIEW) == entry['viewIdentity'] and view_inventory() == entry['viewFiles'], 'the as-installed view changed')
        entry.update(phase='starting', startRequestedAt=time.time(), startCursor=journal_cursor())
        write_journal(entry)
        guard = LiveGuard(UNIT)
        if hooks is not None:
            pinned_hooks(interpreter_report(), hooks)  # recheck after the live copy, before systemd runs the nine
        start_monitored(UNIT, guard, entry, entry)
        require(entry.get('invocation') == show(UNIT, 'InvocationID')['InvocationID'], f'{UNIT} runs another invocation than it started')
        pid, sockets = private_identity(clone, guard=guard)
        programs_unchanged(effective['admittedProductionPreflights'], pid)  # systemd has run them: still the files read
        installed_as_written(files, UNIT)  # and the unit files are still the bytes the admission describes
        started = show(UNIT, 'InvocationID', 'MainPID', 'ActiveEnterTimestamp')
        require(started['MainPID'] == str(pid) and started['InvocationID'] == entry['invocation'],
                'the private writer changed during its identity check')
        entry['startupBound'] = startup_evidence(UNIT, entry['invocation'], pid, guard=guard)
        entry.update(phase='running', pid=pid, invocation=started['InvocationID'], runningAt=time.time())
        write_journal(entry)
    except BaseException as error:
        entry.update(phase='failed', error=f'{type(error).__name__}: {error}'[:2000])
        with contextlib.suppress(Exception):
            write_journal(entry)
        compensate(entry, error, lambda: stop_owned(entry))  # whether or not the failure could be recorded
        raise
    return receipt(entry, 'start.json', {**report, 'run': entry['run'], 'clone': copy, 'effective': effective, 'pid': pid,
                                         'listeners': sockets, 'invocation': started['InvocationID'],
                                         'activeEnterTimestamp': started['ActiveEnterTimestamp'], 'startupBound': entry['startupBound']})


# --- Observation --------------------------------------------------------------------------------------------------

PACE = {'tokens': float(LIVE_BURST), 'at': 0.0, 'limit': None, 'remaining': None, 'reset': 0.0}


def pace(port):
    """A token bucket for the live writer, and a pause whenever its shared per-peer budget falls below half."""
    if port != LIVE_API:
        return
    now = time.monotonic()
    PACE['tokens'] = min(LIVE_BURST, PACE['tokens'] + (now - PACE['at']) * LIVE_RATE)
    PACE['at'] = now
    if PACE['limit'] and PACE['remaining'] is not None and PACE['remaining'] < PACE['limit'] / 2:
        time.sleep(max(0.0, min(60.0, PACE['reset'] - time.time())) + 1)
        PACE['remaining'] = None
    if PACE['tokens'] < 1:
        time.sleep((1 - PACE['tokens']) / LIVE_RATE)
        PACE['tokens'] = 1.0
        PACE['at'] = time.monotonic()  # the sleep earned exactly the missing token, no more
    PACE['tokens'] -= 1


def http(url, body=None, timeout=10):
    port = urllib.parse.urlsplit(url).port
    for attempt in range(4):
        pace(port)
        request = urllib.request.Request(url, data=body, headers={'content-type': 'application/json'} if body else {})
        try:
            with urllib.request.urlopen(request, timeout=timeout) as reply:
                if port == LIVE_API and reply.headers.get('x-ratelimit-limit'):
                    PACE.update(limit=int(reply.headers['x-ratelimit-limit']), remaining=int(reply.headers['x-ratelimit-remaining']),
                                reset=float(reply.headers.get('x-ratelimit-reset', 0)))
                return reply.read()
        except urllib.error.HTTPError as error:
            if error.code != 429 or attempt == 3:
                raise
            time.sleep(min(60, int(error.headers.get('retry-after') or 5)))


def graphql(port, query, variables=None, timeout=20):
    reply = json.loads(http(f'http://127.0.0.1:{port}/graphql', json.dumps({'query': query, 'variables': variables or {}}).encode(), timeout))
    require(isinstance(reply, dict), 'malformed GraphQL reply')
    return reply


def metrics(port):
    """Selected series of the writer's exposition; a series the writer has not published is None, never 0."""
    values = {name: None for name in METRIC_NAMES}
    for line in http(f'http://127.0.0.1:{port}/metrics', timeout=5).decode().splitlines():
        name, _, value = line.partition(' ')
        name = name.split('{', 1)[0]
        if name in values:
            values[name] = float(value)
    return values


def health(port):
    try:
        reply = graphql(port, HEALTH, timeout=5)
        data = reply.get('data') or {}
        return {'health': data.get('_health'), 'capabilities': data.get('indexerCapabilities'), 'errors': reply.get('errors')}
    except (OSError, ValueError) as error:
        return {'error': f'{type(error).__name__}: {error}'[:400]}


def indexed(endpoint):
    return ((endpoint or {}).get('capabilities') or {}).get('indexedBlock')


def finalized(endpoint):
    return ((endpoint or {}).get('health') or {}).get('workerLatestFinalizedBlock')


def sessions(invocation, thawed=None):
    """The writer's own session lines for this invocation: start, end or bound, and any failure. A failure logged after
    the thaw and before the first session line is a thaw-time RPC timeout and is kept apart; any other disqualifies."""
    if not invocation:
        return {'sessions': [], 'failures': [], 'beforeSession': []}
    found, failures, before, current = [], [], [], None
    for row in run('journalctl', f'_SYSTEMD_INVOCATION_ID={invocation}', '-o', 'short-unix', '--no-pager', timeout=60).splitlines():
        stamp, _, rest = row.partition(' ')
        line = rest.split(': ', 1)[1] if ': ' in rest else rest
        try:
            at = float(stamp)
        except ValueError:
            continue
        if (match := SESSION_START.search(line)):
            current = {'backlog': int(match.group(1)), 'threshold': int(match.group(2)), 'first': int(match.group(3)), 'last': None}
            found.append(current)
        elif (match := SESSION_END.search(line)) and current:
            current.update(last=int(match.group(1)), bounded=False)
            current = None
        elif (match := SESSION_BOUND.search(line)) and current:
            current.update(last=int(match.group(2)), bounded=True)
            current = None
        elif SESSION_FAILURE.search(line):
            artifact = (not found and thawed is not None and thawed <= at <= thawed + THAW_ARTIFACT_SECONDS and
                        THAW_ARTIFACT.search(line) is not None)
            (before if artifact else failures).append(line[:400])
    return {'sessions': found, 'failures': failures, 'beforeSession': before}


def current(entry):
    """The private unit of the round the run is in, with its recorded files and invocation."""
    if entry['phase'].startswith('rollback'):
        record = entry.get('rollback') or {}
        return ROLLBACK_UNIT, record.get('files', {}), record.get('invocation'), 'rollback'
    return UNIT, entry['files'], entry.get('invocation'), 'session'


def observe(entry, with_live=True):
    name, _, invocation, round_ = current(entry)
    unit = show(name, 'ActiveState', 'FreezerState', 'MainPID', 'InvocationID')
    result = {'time': time.time(), 'round': round_, 'unit': unit, 'controllerIdle': None,
              'sameInvocation': bool(invocation) and unit['InvocationID'] == invocation}
    if with_live:
        result['live'] = health(LIVE_API)
    else:
        result['liveWatchdog'] = 'driver'
    try:
        controller_idle()
        result['controllerIdle'] = True
    except ValueError as error:
        result['controllerIdle'] = str(error)
    if result['sameInvocation'] and unit['ActiveState'] == 'active' and unit['FreezerState'] in ('running', ''):
        result['private'] = health(API)
        try:
            result['metrics'] = metrics(API)  # the combined writer's API socket serves the worker's gauges
        except (OSError, ValueError) as error:
            result['metrics'] = {'error': str(error)[:400]}
    # Only the backlog writer was frozen; any failure line of the rolled-back writer disqualifies the run.
    result.update(sessions(invocation, (entry.get('resume') or {}).get('thawedAt') if round_ == 'session' else None))
    return result


def caught_up(observation):
    private, live = observation.get('private') or {}, observation.get('live') or {}
    mine, theirs = indexed(private), indexed(live)
    lag = (private.get('health') or {}).get('workerLag')
    ready = (private.get('capabilities') or {}).get('coreViewsReady')
    return (observation.get('sameInvocation') is True and isinstance(mine, int) and isinstance(theirs, int) and
            mine >= theirs - CAUGHT_UP and isinstance(lag, (int, float)) and lag <= CAUGHT_UP and ready is True)


def session_complete(observation):
    """Exactly one session, closed, no failure line, both gauges published and 0, the core published past its end."""
    found = observation.get('sessions') or []
    gauges = observation.get('metrics') or {}
    if observation.get('sameInvocation') is not True or len(found) != 1 or found[0].get('last') is None or observation.get('failures'):
        return False
    capabilities = ((observation.get('private') or {}).get('capabilities') or {})
    return (gauges.get('indexer_worker_stats_backlog_sessions_total') == 1 and all(gauges.get(name) == 0 for name in GAUGES) and
            capabilities.get('coreViewsReady') is True and (capabilities.get('indexedBlock') or 0) >= found[0]['last'])


def live_behind(observation):
    """The live writer is not healthy: not ready, no consistent numeric lag and heights, or more than the limit behind."""
    report = (observation.get('live') or {}).get('health') or {}
    lag, mine, head = report.get('workerLag'), report.get('workerLatestIndexedBlock'), report.get('workerLatestFinalizedBlock')
    return not (report.get('workerReady') is True and type(lag) in (int, float) and 0 <= lag <= LIVE_LAG_LIMIT and
                type(mine) is int and type(head) is int and 0 <= head - mine <= LIVE_LAG_LIMIT)


class Freshness:
    """The live writer's finalized head must keep advancing while a command waits on it: a head unchanged for this long
    (ten blocks) is stale, however small the lag it reports."""
    SECONDS = 10 * BLOCK_SECONDS

    def __init__(self):
        self.head, self.since, self.advanced = None, time.monotonic(), False

    def stale(self, observation):
        head = (((observation.get('live') or {}).get('health') or {}).get('workerLatestFinalizedBlock'))
        if type(head) is int and self.head is not None and head < self.head:
            return True
        if type(head) is int and (self.head is None or head > self.head):
            self.advanced = self.advanced or self.head is not None
            self.head, self.since = head, time.monotonic()
        return time.monotonic() - self.since > self.SECONDS


def append_observation(entry, observation):
    path = run_dir(entry) / 'observations.jsonl'
    fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW, 0o640)
    line = (json.dumps(observation, sort_keys=True) + '\n').encode()
    with os.fdopen(fd, 'ab') as log:
        info = os.fstat(log.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and info.st_nlink == 1, 'unexpected observation log')
        log.write(line)
    return line


def stop_for_live(entry, observation):
    """Under the controller lock, stop the private writer only if it is still this run's recorded invocation."""
    try:
        with controller_lock():
            now = journal()
            require(now is not None and now['run'] == entry['run'] and now['phase'] in ('running', 'resumed', 'rollback-running') and
                    current(now)[2] == current(entry)[2], 'the rehearsal changed')
            unit, files, invocation, round_ = current(now)
            info = owned_current(now)
            require(info['InvocationID'] == invocation, 'the private writer is another invocation')
            stopping = 'rollback-stopping' if round_ == 'rollback' else 'stopping'
            now.update(phase=stopping, stopped={'time': time.time(), 'round': round_, 'reason': 'live writer behind', 'live': observation['live']})
            write_journal(now)  # the transition first: after an interruption the run is only cleaned up
            info = owned_current(now)
            require(info['InvocationID'] == invocation and info['ActiveState'] not in IDLE, 'the private writer is another invocation')
            run('systemctl', 'stop', unit, timeout=STOP_TIMEOUT)
            now['phase'] = 'rollback-stopped' if round_ == 'rollback' else 'stopped'
            write_journal(now)
    except ValueError as error:
        raise ValueError(f'the live writer fell more than {LIVE_LAG_LIMIT} blocks behind, but the private writer was not stopped: {error}') from None
    raise ValueError(f'the live writer fell more than {LIVE_LAG_LIMIT} blocks behind; the private writer was stopped')


def status(wait_caught_up=0, wait_session=0, interval=2, entry=None, prior_failures=0, prior_head=None, prior_at=None,
           driver_watches_live=False):
    """Observe both writers and append the observation to the run's log. While waiting, stop the private writer if
    the live writer falls behind on consecutive reads (core readiness and the owed gauge change within every block,
    so the awaited condition is polled, not sampled once)."""
    entry = entry or active_entry()
    require(not wait_session or current(entry)[3] == 'session', 'the rolled-back writer runs no backlog session; use --wait-caught-up')
    waiting = bool(wait_caught_up or wait_session)
    require(not driver_watches_live or (OWNER['token'] and wait_session and not wait_caught_up),
            'only an owned comparison can delegate its session watchdog')
    # A wait is only meaningful while a writer runs; an interrupted stop is finished by cleanup, never reported as success.
    require(not waiting or entry['phase'] in ('running', 'resumed', 'rollback-running'),
            f"the rehearsal is {entry['phase']}; nothing can be awaited (run cleanup after an interrupted stop)")
    deadline = time.monotonic() + max(wait_caught_up, wait_session)
    require(0 <= prior_failures < LIVE_LAG_READS, 'invalid preceding live failure count')
    behind, fresh = prior_failures, Freshness()
    if prior_head is not None or prior_at is not None:
        require(type(prior_head) is int and prior_head >= 0 and prior_at is not None and 0 <= prior_at <= fresh.since,
                'invalid preceding live head sample')
        fresh.head, fresh.since = prior_head, prior_at
    observed, length = hashlib.sha256(), 0
    while True:
        observation = observe(entry, with_live=False) if driver_watches_live else observe(entry)
        if not driver_watches_live:
            observation['caughtUp'] = caught_up(observation)
            observation['liveStale'] = fresh.stale(observation)
        observation['sessionComplete'] = session_complete(observation)
        line = append_observation(entry, observation)
        if OWNER['token'] is not None:
            observed.update(line)
            length += len(line)
        lagging = waiting and not driver_watches_live and (live_behind(observation) or observation['liveStale'])
        # A private writer next to a lagging live writer has not caught up with anything: success needs a healthy live writer.
        # A wait succeeds only after the live head was seen to advance: a head that never moves is no evidence of health.
        done = not lagging and (not waiting or driver_watches_live or fresh.advanced) and (
            observation['sessionComplete'] if wait_session else observation['caughtUp'] if wait_caught_up else True)
        if done:
            span = {'observationSpan': {'bytes': length, 'sha256': observed.hexdigest()}} if OWNER['token'] is not None else {}
            return {'run': entry['run'], 'phase': entry['phase'], **observation, **span}
        behind = behind + 1 if lagging else 0
        if behind >= LIVE_LAG_READS:
            require(observation['sameInvocation'], 'the live writer failed consecutive reads and the private invocation changed')
            stop_for_live(entry, observation)
        require(time.monotonic() <= deadline, 'the awaited condition did not hold in time; see observations.jsonl')
        time.sleep(interval)


# --- pause and resume ---------------------------------------------------------------------------------------------

def pause():
    """Freeze the caught-up private writer at an idle moment; the transition is journaled first so a retry reconciles it."""
    with controller_lock():
        entry = active_entry('running', 'pausing')
        unit = show(UNIT, 'FreezerState', 'InvocationID', 'ActiveState')
        require(unit['InvocationID'] == entry.get('invocation') and unit['ActiveState'] == 'active', 'the private writer is not the recorded one')
        if entry['phase'] == 'pausing' and unit['FreezerState'] == 'frozen':
            return finish_pause(entry)
        if entry['phase'] == 'pausing':
            entry['phase'] = 'running'
            write_journal(entry)
        controller_idle()
        for _ in range(60):
            observation = observe(entry)
            if caught_up(observation):
                break
            time.sleep(2)
        else:
            raise ValueError('the private writer has not caught up with the live writer; wait (status --wait-caught-up)')
        require(not observation['sessions'] and not observation['failures'], 'the private writer already ran a backlog session or failed')
        # Freeze at an idle moment (nothing finalized is pending and the core is published) right after the check.
        for _ in range(120):
            now = health(API)
            height = indexed(now)
            if isinstance(height, int) and height == finalized(now) and (now.get('capabilities') or {}).get('coreViewsReady') is True:
                break
            time.sleep(0.5)
        else:
            raise ValueError('the private writer was never idle long enough to freeze; retry')
        entry.update(phase='pausing', pausing={'privateIndexed': height, 'idleAt': time.time(), 'observation': observation})
        write_journal(entry)
        info = owned_unit(entry)  # right before the freeze
        require(info['ActiveState'] == 'active' and info['InvocationID'] == entry.get('invocation'), 'the private writer is not the recorded one')
        run('systemctl', 'freeze', UNIT)
        require(show(UNIT, 'FreezerState')['FreezerState'] == 'frozen', 'the private writer did not freeze')
        return finish_pause(entry)


def finish_pause(entry):
    """The private writer indexes only finalized blocks: the finalized head read after the freeze, plus the blocks that
    can have finalized since the idle sample, bounds what it holds."""
    after = health(LIVE_API)
    head = finalized(after)
    require(isinstance(head, (int, float)), 'the finalized head is unavailable after the freeze; rerun pause to finish it')
    pausing = entry['pausing']
    elapsed = time.time() - pausing['idleAt']
    bound = max(pausing['privateIndexed'], int(head)) + math.ceil(max(0.0, elapsed - 1) / BLOCK_SECONDS)
    entry.update(phase='paused', pause={'time': time.time(), 'privateIndexed': pausing['privateIndexed'], 'finalizedAfterFreeze': int(head),
                                        'secondsSinceIdle': elapsed, 'bound': bound, 'liveIndexed': indexed(after)})
    write_journal(entry)
    return receipt(entry, 'pause.json', {**entry['pause'], 'observation': pausing['observation']})


def resume(wait=0, interval=10, advance_head=None, advance_expires=None):
    """Wait, without holding the lock, until the live writer's height exceeds the bound by more than threshold + margin
    blocks; then, under the lock, recheck everything and thaw. The thaw is journaled first so a retry reconciles it."""
    entry = active_entry('paused', 'resuming')
    has_proof = advance_expires is not None or advance_head is not None
    if has_proof or OWNER['token'] is not None:
        require(type(advance_head) is int and advance_head >= 0 and advance_expires is not None and math.isfinite(advance_expires)
                and advance_expires <= time.monotonic() + 75, 'a bounded advancing-head proof is required for the thaw')
    need = THRESHOLD + MARGIN
    if entry['phase'] == 'paused':
        deadline = time.monotonic() + wait
        while True:
            current = active_entry('paused')
            require(current['run'] == entry['run'] and current['pause'] == entry['pause'], 'the paused rehearsal changed')
            gap = (indexed(health(LIVE_API)) or 0) - entry['pause']['bound']
            if gap > need:
                break
            require(time.monotonic() <= deadline, f'backlog by height is {gap} blocks; it must exceed {need} (about {BLOCK_SECONDS * (need + 1 - gap)} s more)')
            time.sleep(interval)
    with controller_lock():
        current = active_entry('paused', 'resuming')
        require(current['run'] == entry['run'] and current.get('invocation') == entry.get('invocation') and current['pause'] == entry['pause'],
                'the paused rehearsal changed')
        unit = show(UNIT, 'FreezerState', 'InvocationID')
        require(unit['InvocationID'] == current.get('invocation'), 'the private writer is not the recorded one')
        if unit['FreezerState'] == 'frozen':
            # Before every thaw, including one that finishes an interrupted transition.
            controller_idle()
            live = health(LIVE_API)
            gap = (indexed(live) or 0) - current['pause']['bound']
            require(gap > need, f'backlog by height is {gap} blocks; it must exceed {need}')
            current.update(phase='resuming', resuming={'live': live, 'gapByHeight': gap, 'thawAt': time.time()})
            write_journal(current)
        else:
            require(current['phase'] == 'resuming', 'the private writer is not frozen')
        if show(UNIT, 'FreezerState')['FreezerState'] == 'frozen':
            info = owned_unit(current)  # right before the thaw
            require(info['ActiveState'] == 'active' and info['InvocationID'] == current.get('invocation'), 'the private writer is not the recorded one')
            live = health(LIVE_API)
            require(not live_behind({'live': live}), 'the live writer failed its health check immediately before the thaw')
            height = indexed(live)
            require(type(height) is int and height - current['pause']['bound'] > need, 'the live backlog no longer exceeds the thaw threshold')
            if has_proof:
                require(finalized(live) >= advance_head, 'the finalized live head regressed before the thaw')
                if time.monotonic() >= advance_expires:
                    raise AdvanceExpired('the advancing-head proof expired before the thaw')
            run('systemctl', 'thaw', UNIT)
            current['resuming'].update(live=live, gapByHeight=height - current['pause']['bound'])
            if has_proof:
                current['resuming'].update(advanceHead=advance_head, advanceExpires=advance_expires)
        require(show(UNIT, 'FreezerState')['FreezerState'] in ('running', ''), 'the private writer did not thaw')
        live, gap = current['resuming']['live'], current['resuming']['gapByHeight']
        current.update(phase='resumed', resume={'time': time.time(), 'thawedAt': current['resuming']['thawAt'], 'liveIndexed': indexed(live),
                                                'liveFinalized': finalized(live), 'gapByHeight': gap, 'required': need + 1,
                                                'pausedSeconds': time.time() - current['pause']['time']})
        if 'advanceHead' in current['resuming']:
            current['resume'].update(advanceHead=current['resuming']['advanceHead'], advanceExpires=current['resuming']['advanceExpires'])
        write_journal(current)
        return receipt(current, 'resume.json', {**current['resume'], 'live': live})


# --- compare ------------------------------------------------------------------------------------------------------

# Chart reads select stock fields only: flow fields make the writer project flows over every BLOCK row of the window.
BLOCK_FIELDS = ('id type timestamp accounts accountCreations transactions fees volumeUSD swaps bridgeIncomingTransactions '
                'bridgeOutgoingTransactions liquidityUSD poolLiquidityUSD orderBookLiquidityUSD activePools activeOrderBooks listedAssets')
NETWORK = 'id type timestamp liquidityUSD poolLiquidityUSD orderBookLiquidityUSD activePools activeOrderBooks listedAssets'
HISTORY = ('id txHash legacyId type timestamp blockHash blockHeight module method address networkFee execution data '
           'dataFrom dataTo dataAssets callNames calls { nodes { module method data } }')
ASSET_ROWS = 'id assetId timestamp type supply mint burn denominator closeEvidence priceUSD volume'
POOL_ROWS = ('id poolId timestamp type priceUSD baseAssetReserves targetAssetReserves chameleonAssetReserves baseAssetVolume '
             'targetAssetVolume chameleonAssetVolume poolTokenSupply poolTokenPriceUSD liquidityUSD volumeUSD')
BOOK_ROWS = 'id orderBookId timestamp type price baseAssetVolume quoteAssetVolume volumeUSD liquidityUSD'
BUCKET = {'DEFAULT': 300, 'HOUR': 3600, 'DAY': 86400, 'MONTH': 30 * 86400}
PAGE = '{ pageInfo { hasNextPage endCursor } nodes { %s } }'
# Each read below is a shape the public query policy admits (src/graphql/query-policy.ts) and an index serves.
BLOCKS = ('query K($after: Cursor, $first: Int!, $last: Int!) { data: networkSnapshots(first: 100, after: $after, orderBy: BLOCK_HEIGHT_ASC, '
          'filter: {and: [{type: {equalTo: BLOCK}}, {blockHeight: {greaterThanOrEqualTo: $first}}, {blockHeight: {lessThanOrEqualTo: $last}}]}) '
          + PAGE % BLOCK_FIELDS + ' }')
WINDOW = ('query W($after: Cursor, $start: Int!, $end: Int!) { data: %s(first: 100, after: $after, orderBy: TIMESTAMP_DESC, '
          'filter: {and: [{type: {equalTo: %s}}, {timestamp: {greaterThanOrEqualTo: $start}}, {timestamp: {lessThanOrEqualTo: $end}}]}) ' + PAGE + ' }')
POOL_WINDOW = ('query P($after: Cursor, $pool: String!, $start: Int!, $end: Int!) { data: poolSnapshots(first: 100, after: $after, '
               'orderBy: TIMESTAMP_DESC, filter: {and: [{poolId: {equalTo: $pool}}, {type: {equalTo: %s}}, '
               '{timestamp: {greaterThanOrEqualTo: $start}}, {timestamp: {lessThanOrEqualTo: $end}}]}) ' + PAGE + ' }')
SWAPS = ('query S($after: Cursor, $asset: String!, $start: Int!, $end: Int!) { data: historyElements(first: 100, after: $after, '
         'orderBy: [TIMESTAMP_DESC, ID_DESC], filter: {and: [{or: [{module: {equalTo: "liquidityProxy"}, method: {equalTo: "swap"}}]}, '
         '{dataAssets: {contains: $asset}}, {timestamp: {greaterThanOrEqualTo: $start}}, {timestamp: {lessThanOrEqualTo: $end}}]}) '
         + PAGE % HISTORY + ' }')
# The released incoming-bridge feed: account-free, ordered by time from an exclusive floor.
BRIDGE = ('query I($after: Cursor, $floor: Int!) { data: historyElements(first: 100, after: $after, orderBy: [TIMESTAMP_ASC], '
          'filter: {and: [{module: {equalTo: "bridgeMultisig"}}, {method: {equalTo: "asMulti"}}, {timestamp: {greaterThan: $floor}}]}) '
          + PAGE % HISTORY + ' }')
ASSETS = ('query A($after: Cursor) { data: assets(first: 100, after: $after) ' + PAGE %
          'id priceUSDExact priceUSD supply liquidity liquidityBooks priceChangeDay priceChangeWeek volumeDayUSD volumeWeekUSD velocity' + ' }')
BOOKS = ('query B($after: Cursor) { data: orderBooks(first: 100, after: $after) ' + PAGE %
         'id priceExact dexId baseAssetId quoteAssetId baseAssetReserves quoteAssetReserves status price priceChangeDay volumeDayUSD lastDeals updatedAtBlock' + ' }')
POOLS = ('query X($after: Cursor) { data: poolXYKs(first: 100, after: $after) ' + PAGE %
         'id priceUSDExact liquidityUSDExact baseAssetId targetAssetId baseAssetReserves targetAssetReserves chameleonAssetReserves '
         'multiplier priceUSD strategicBonusApy' + ' }')
CURRENT = ('{ indexerCapabilities { mode genesisHash policyHash statsReady historyReady currentViewsReady coreViewsReady '
           'entitlementsReady indexedBlock indexedBlockHash } '
           'publicBurnActivity { startBlock throughBlock throughTimestamp burnCount burnedXor tonswapCount tonswapXor } '
           'publicTonswapCampaignActivity { startBlock throughBlock throughTimestamp burnCount burnedXor tonswapCount tonswapXor } '
           'price: updatesStream(id: "price") { block pricesExact } }')
CORE_ASSET = ('id', 'priceUSDExact', 'priceUSD', 'supply', 'liquidity', 'liquidityBooks')
OPEN_ASSET = ('id', 'priceChangeDay', 'priceChangeWeek', 'volumeDayUSD', 'volumeWeekUSD', 'velocity')
CORE_BOOK = ('id', 'priceExact', 'dexId', 'baseAssetId', 'quoteAssetId', 'baseAssetReserves', 'quoteAssetReserves', 'status', 'price', 'updatedAtBlock')
OPEN_BOOK = ('id', 'priceChangeDay', 'volumeDayUSD', 'lastDeals')


GUARD = {'check': None}


class Stop(RuntimeError):
    """compare must stop; never retried."""


def guarded():
    if GUARD['check']:
        GUARD['check']()


def pages(port, query, variables, stop=None):
    """Every node of one connection read, or the read's errors; `stop` ends an ascending read early."""
    rows, after = [], None
    for _ in range(MAX_PAGES):
        guarded()
        reply = graphql(port, query, {**variables, 'after': after})
        if reply.get('errors'):
            return {'errors': reply['errors']}
        data = (reply.get('data') or {}).get('data') or {}
        rows.extend(data.get('nodes') or [])
        info = data.get('pageInfo') or {}
        if not info.get('hasNextPage') or (stop and rows and stop(rows[-1])):
            return {'rows': rows}
        after = info.get('endCursor')
    return {'errors': [f'more than {MAX_PAGES} pages']}


def retried(read, attempts=5):
    """A read of immutable rows, repeated across transport failures only; a GraphQL error is returned, not retried."""
    for attempt in range(attempts):
        try:
            return read()
        except (OSError, ValueError):
            if attempt == attempts - 1:
                raise
            time.sleep(2)


def checkpoint(port):
    try:
        capabilities = (graphql(port, HEALTH, timeout=10).get('data') or {}).get('indexerCapabilities') or {}
    except (OSError, ValueError):
        return None, None, None
    return capabilities.get('indexedBlock'), capabilities.get('indexedBlockHash'), capabilities.get('coreViewsReady')


def failed(result):
    return any(isinstance(value, dict) and value.get('errors') for value in result.values())


def consistent(port, reads, target=None, attempts=120):
    """The reads on one writer while its published block held across all of them, or None. A read that fails (a core
    read crossing a refresh is refused by the writer itself) is retried at the next published block."""
    for _ in range(attempts):
        guarded()
        before = checkpoint(port)
        held = isinstance(before[0], int) and isinstance(before[1], str) and BLOCK_HASH.fullmatch(before[1]) and before[2] is True
        if held and (target is None or before[0] == target):
            try:
                result = {name: read(port) for name, read in reads.items()}
            except (OSError, ValueError):
                result = None
            if result is not None and not failed(result) and checkpoint(port) == before:
                return before, result
        if target is not None and isinstance(before[0], int) and before[0] > target:
            return before, None
        time.sleep(0.25)
    return None, None


def at_checkpoint(reads, attempts=20):
    """The same reads on both writers at one published, verified block: each writer is read while its own block, hash
    and published core hold; the reads need not overlap in time. The writers are taken in alternating order, so one
    that runs ahead cannot keep missing the other's block."""
    for attempt in range(attempts):
        first, second = (LIVE_API, API) if attempt % 2 == 0 else (API, LIVE_API)
        held, one = consistent(first, reads)
        if one is None:
            continue
        other_held, other = consistent(second, reads, target=held[0])
        if other is not None and other_held[:2] == held[:2]:
            results = {first: one, second: other}
            return {'block': held[0], 'hash': held[1]}, results[API], results[LIVE_API]
    raise ValueError('the two writers were never read at one verified block')


def row_diff(mine, theirs, key='id', limit=200):
    left, right = {r[key]: r for r in mine}, {r[key]: r for r in theirs}
    differing = [{'id': k, 'timestamp': left[k].get('timestamp'),
                  'fields': {f: [left[k].get(f), right[k].get(f)] for f in sorted(set(left[k]) | set(right[k]))
                             if left[k].get(f) != right[k].get(f)}}
                 for k in sorted(set(left) & set(right)) if left[k] != right[k]]
    only_private, only_live = sorted(set(left) - set(right)), sorted(set(right) - set(left))
    return {'identical': not differing and not only_private and not only_live and len(left) == len(mine) and len(right) == len(theirs),
            'privateRows': len(mine), 'liveRows': len(theirs), 'onlyPrivate': only_private[:limit], 'onlyLive': only_live[:limit],
            'differing': differing[:limit], 'differingCount': len(differing),
            'differingFields': sorted({f for row in differing for f in row['fields']})}


def family(mine, theirs, select=lambda row: True, fields=None):
    if 'errors' in mine or 'errors' in theirs:
        return {'identical': False, 'compared': False, 'privateErrors': mine.get('errors'), 'liveErrors': theirs.get('errors')}
    project = (lambda row: {k: row.get(k) for k in fields}) if fields else (lambda row: row)
    return {'compared': True, **row_diff([project(r) for r in mine['rows'] if select(r)], [project(r) for r in theirs['rows'] if select(r)])}


def merged(results):
    """The union of several reads of one collection, by id, or the first error."""
    rows = {}
    for result in results:
        if 'errors' in result:
            return result
        rows.update({row['id']: row for row in result['rows']})
    return {'rows': list(rows.values())}


def block_height(row):
    match = re.fullmatch(r'block-(\d+)', str(row.get('id')))
    return int(match.group(1)) if match else None


def bucket_start(row, kind):
    """Rows carry their last sample time; the bucket is the aligned interval containing it."""
    stamp = row.get('timestamp') or 0
    return stamp - stamp % BUCKET[kind]


def both(read):
    with concurrent.futures.ThreadPoolExecutor(2) as pool:
        return tuple(pool.map(read, (API, LIVE_API)))


def pinned_campaign(pin):
    raw = read_bounded(STAGES / pin / 'served-prefix.json', 8192)
    require(sha(raw) == pin, 'the campaign stage does not hold the pinned campaign')
    served = json.loads(raw)
    return {key: served[key] for key in CAMPAIGN_FIELDS}


def binding(entry, live):
    """The run, the private invocation and the live writer this comparison is about; rechecked during and after it."""
    current = journal()
    require(current is not None and current['run'] == entry['run'] and current.get('invocation') == entry.get('invocation') and
            current['phase'] == 'resumed', 'the rehearsal changed during the comparison')
    require(show(UNIT, 'InvocationID')['InvocationID'] == entry.get('invocation') and
            show(LIVE, 'InvocationID')['InvocationID'] == live, 'a writer restarted during the comparison')


def compare_guard(entry, live, deadline, driver_watches_live):
    """Throughout compare: a deadline, the same run and writers every 30 s, and the live writer keeping up."""
    last = {'at': 0.0}

    fresh = Freshness()

    def check():
        if time.monotonic() >= deadline:
            raise Stop('compare ran out of time')
        if time.monotonic() - last['at'] >= 30:
            last['at'] = time.monotonic()
            try:
                binding(entry, live)
            except ValueError as error:
                raise Stop(str(error)) from None
            if not driver_watches_live:
                observation = {'live': health(LIVE_API)}
                if live_behind(observation) or fresh.stale(observation):
                    raise Stop(f'the live writer is not ready, fell more than {LIVE_LAG_LIMIT} blocks behind or stopped advancing; compare stopped')
    return check


def compare(wait=900, driver_watches_live=False):
    """Compare the first session [s, e] with the live writer.

    Required identical, read once after both writers have committed past e (these rows are immutable):
    every BLOCK row of [s, e] by height, complete and with proven creation counts (its counters for transactions,
    swaps, fees, volume, bridge transactions, accounts and account creations come from the block's own commit); every
    swap history row of [s, e] over every asset that has a pool or an order book; every incoming-bridge history row of
    [s, e]. At one published, verified block: public Burn (from the post-fork start through that block) and the
    campaign (equal to the pinned final campaign). Chart rows in buckets that closed before the lower checkpoint are
    compared once; open buckets, network rows, core current values and daily opens at one published block each.
    """
    entry = active_entry('resumed')
    require(not driver_watches_live or OWNER['token'], 'delegating the comparison watchdog requires the driver owner')
    live_invocation = show(LIVE, 'InvocationID')['InvocationID']
    GUARD['check'] = compare_guard(entry, live_invocation, time.monotonic() + COMPARE_SECONDS, driver_watches_live)
    try:
        return compare_run(entry, live_invocation, wait, driver_watches_live)
    finally:
        GUARD['check'] = None


def compare_run(entry, live_invocation, wait, driver_watches_live):
    try:
        observation = status(wait_session=120, entry=entry, driver_watches_live=driver_watches_live)
    except ValueError:
        raise ValueError('the backlog session has not completed; run status --wait-session first') from None
    require(observation.get('sessionComplete'), 'the backlog session has not completed; run status --wait-session first')
    session = observation['sessions'][0]
    first, last = session['first'], session['last']
    deadline = time.monotonic() + wait
    while True:
        heights = [checkpoint(API)[0], checkpoint(LIVE_API)[0]]
        if all(isinstance(height, int) and height > last for height in heights):
            break
        require(time.monotonic() < deadline, 'a writer has not indexed past the session')
        time.sleep(5)
    lowest = min(heights)
    inside = range(first, last + 1)
    block_rows = both(lambda port: retried(lambda: pages(port, BLOCKS, {'first': first, 'last': last})))
    anchors = both(lambda port: retried(lambda: pages(port, BLOCKS, {'first': lowest, 'last': lowest})))
    require(not any('errors' in side for side in (*block_rows, *anchors)), 'the BLOCK rows could not be read: ' +
            json.dumps([s.get('errors') for s in (*block_rows, *anchors)])[:400])
    stamps = [{block_height(row): row.get('timestamp') for row in side['rows'] + anchor['rows']} for side, anchor in zip(block_rows, anchors)]
    for height in (first, last, lowest):
        require(all(isinstance(side.get(height), int) for side in stamps), f'BLOCK row {height} is missing from a writer')
    require(stamps[0][first] == stamps[1][first] and stamps[0][last] == stamps[1][last], 'the writers disagree on block timestamps')
    stable, begin = min(stamps[0][lowest], stamps[1][lowest]), stamps[0][first] - 1800
    # Core inventories: each read within one published generation on each writer, at one block for both.
    inventory = {}
    for name, query in (('assets', ASSETS), ('pools', POOLS), ('orderBooks', BOOKS)):
        held, mine, theirs = at_checkpoint({'rows': lambda port: pages(port, query, {})})
        inventory[name] = {'checkpoint': held, 'mine': mine['rows'], 'theirs': theirs['rows']}
    require(inventory['assets']['theirs']['rows'], 'the live writer returned no assets')
    # Every asset either writer knows: a swap's assets need not have a pool or a book any longer.
    swap_assets = sorted({row['id'] for side in ('mine', 'theirs') for row in inventory['assets'][side]['rows']})
    pool_ids = sorted({row['id'] for side in ('mine', 'theirs') for row in inventory['pools'][side]['rows']})
    swaps = both(lambda port: merged([retried(lambda: pages(port, SWAPS, {'asset': asset, 'start': stamps[0][first], 'end': stamps[0][last]}))
                                      for asset in swap_assets]))
    bridge = both(lambda port: retried(lambda: pages(port, BRIDGE, {'floor': stamps[0][first] - 1},
                                                     stop=lambda row: (row.get('timestamp') or 0) > stamps[0][last])))
    charts = {}
    windows = {f'asset.{k}': ('assetSnapshots', ASSET_ROWS, k) for k in ('DEFAULT', 'HOUR')}
    windows |= {f'orderBook.{k}': ('orderBookSnapshots', BOOK_ROWS, k) for k in ('DEFAULT', 'HOUR')}
    for name, (collection, fields, kind) in windows.items():
        lower = begin - begin % BUCKET[kind]
        query = WINDOW % (collection, kind, fields)
        mine, theirs = both(lambda port: retried(lambda: pages(port, query, {'start': lower, 'end': stable})))
        closed = family(mine, theirs, lambda row: bucket_start(row, kind) + BUCKET[kind] <= stable)
        # The open buckets, to the time of the read, at one published block.
        held, now_mine, now_theirs = at_checkpoint({'rows': lambda port: pages(port, query, {'start': stable - stable % BUCKET[kind],
                                                                                             'end': int(time.time()) + 600})})
        charts[name] = {'closedBefore': stable, **closed, 'openAtCheckpoint': {'checkpoint': held, **family(
            now_mine['rows'], now_theirs['rows'], lambda row: bucket_start(row, kind) + BUCKET[kind] > stable)}}
    for kind in ('DEFAULT', 'HOUR'):
        lower = begin - begin % BUCKET[kind]
        query = POOL_WINDOW % (kind, POOL_ROWS)
        mine, theirs = both(lambda port: merged([retried(lambda: pages(port, query, {'pool': pool, 'start': lower, 'end': stable}))
                                                 for pool in pool_ids]))
        closed = family(mine, theirs, lambda row: bucket_start(row, kind) + BUCKET[kind] <= stable)
        opened = []
        for pool in pool_ids:
            held, now_mine, now_theirs = at_checkpoint({'rows': lambda port: pages(port, query, {'pool': pool, 'start': stable - stable % BUCKET[kind],
                                                                                                 'end': int(time.time()) + 600})})
            opened.append((now_mine['rows'], now_theirs['rows']))
        charts[f'pool.{kind}'] = {'closedBefore': stable, 'pools': len(pool_ids), **closed, 'openAtCheckpoint': family(
            merged([o[0] for o in opened]), merged([o[1] for o in opened]), lambda row: bucket_start(row, kind) + BUCKET[kind] > stable)}
    for kind in BUCKET:
        query = WINDOW % ('networkSnapshots', kind, NETWORK)
        held, mine, theirs = at_checkpoint({'rows': lambda port: pages(port, query, {'start': begin - begin % BUCKET[kind],
                                                                                     'end': int(time.time()) + 600})})
        charts[f'network.{kind}'] = {'checkpoint': held, **family(mine['rows'], theirs['rows'])}
    where, mine, theirs = at_checkpoint({'current': lambda port: graphql(port, CURRENT)})
    current = [mine['current'].get('data') or {}, theirs['current'].get('data') or {}]
    blocks = family(*block_rows, lambda row: block_height(row) in inside)
    proven = all(isinstance(row.get('accountCreations'), int) for side in block_rows for row in side['rows'] if block_height(row) in inside)
    complete = bool(blocks['compared'] and blocks['privateRows'] == blocks['liveRows'] == len(inside))
    swap_rows = family(*swaps, lambda row: row.get('blockHeight') in inside)
    bridge_rows = family(*bridge, lambda row: row.get('blockHeight') in inside)
    burn = [side.get('publicBurnActivity') for side in current]
    campaign = pinned_campaign(entry['pin'])
    coverage = {
        'publicBurnActivity': {'private': burn[0], 'live': burn[1], 'identical': burn[0] is not None and burn[0] == burn[1] and
                               burn[0].get('startBlock') == BURN_START and burn[0].get('throughBlock') == where['block']},
        'publicTonswapCampaignActivity': {'private': current[0].get('publicTonswapCampaignActivity'), 'live': current[1].get('publicTonswapCampaignActivity'),
                                          'pinned': campaign, 'identical': all({k: (side.get('publicTonswapCampaignActivity') or {}).get(k)
                                                                                for k in CAMPAIGN_FIELDS} == campaign for side in current)},
    }
    prices = [side.get('price') for side in current]
    price = {'private': prices[0], 'live': prices[1],
             'identical': prices[0] is not None and prices[0] == prices[1] and prices[0].get('block') == where['block'] and
             prices[0].get('pricesExact') not in (None, {}, [])}
    core = {'assets': {'checkpoint': inventory['assets']['checkpoint'], **family(inventory['assets']['mine'], inventory['assets']['theirs'], fields=CORE_ASSET)},
            'orderBooks': {'checkpoint': inventory['orderBooks']['checkpoint'],
                           **family(inventory['orderBooks']['mine'], inventory['orderBooks']['theirs'], fields=CORE_BOOK)},
            'pools': family(inventory['pools']['mine'], inventory['pools']['theirs']), 'priceStream': price}
    binding(entry, live_invocation)
    # The session approval must still hold for the same invocation: one closed session, no failure, both gauges at 0.
    again = observe(entry, with_live=False) if driver_watches_live else observe(entry)
    require(again['sameInvocation'] and again['sessions'][:1] == [session] and len(again['sessions']) == 1 and not again['failures'],
            'the session record changed during the comparison')
    result = {
        'schema': COMPARE_SCHEMA, 'tool': tool_digest(), 'comparedAt': time.time(),
        'run': entry['run'], 'invocation': entry['invocation'], 'liveInvocation': live_invocation, 'session': session,
        'checkpoint': where, 'lowestCommitted': lowest,
        'scope': ('Current reads, open buckets and network rows are compared at published blocks after e, not at e: a later '
                  'serial refresh can replace the closing publication before this comparison.'),
        'sessionTimestamps': {'first': stamps[0][first], 'last': stamps[0][last]},
        'required': {'blockRows': {**blocks, 'complete': complete, 'creationCountsProven': proven},
                     'swapHistory': {**swap_rows, 'assets': len(swap_assets)}, 'incomingBridgeHistory': bridge_rows, **coverage},
        'current': core,
        'chartSamples': charts,
        'dailyOpens': {'assets': family(inventory['assets']['mine'], inventory['assets']['theirs'], fields=OPEN_ASSET),
                       'orderBooks': family(inventory['orderBooks']['mine'], inventory['orderBooks']['theirs'], fields=OPEN_BOOK)},
        'thawArtifacts': observation.get('beforeSession'),
        'historyFeeds': {'swapHistory': 'outer liquidityProxy.swap rows, by asset, over every asset in the inventory',
                         'incomingBridgeHistory': 'bridgeMultisig.asMulti rows (the released incoming-bridge feed)'},
        'notCompared': ('Row by row: nested swaps and swap-transfer variants, bridgeProxy.mint and other incoming-bridge forms, '
                        'outgoing bridge, transfers, liquidity and every other operation. The public policy has no read of them by '
                        'block without an account. They are compared only through the per-block BLOCK counters, which two '
                        'different histories could share. Row-by-row equality of all history needs an isolated read of both databases.'),
    }
    result['requiredIdentical'] = bool(complete and proven and blocks['identical'] and swap_rows.get('compared') and swap_rows['identical'] and
                                       bridge_rows.get('compared') and bridge_rows['identical'] and all(item['identical'] for item in coverage.values()))
    result['currentIdentical'] = bool(all(item['identical'] for item in core.values()))
    with controller_lock():  # halt reads it under the same lock: never replaced while a halt relies on it
        binding(entry, live_invocation)
        receipt(entry, 'compare.json', result)
    if OWNER['token'] is not None:
        # The nested session wait appended observations before the public comparison reads.
        # Pass its proof to the owning driver without adding transport metadata to compare.json.
        result['observationSpan'] = observation['observationSpan']
    return result


# --- Stopped databases: identity, seal, digest and flat removal ---------------------------------------------------

def parse_manifest(raw, where):
    """A KSLIVE03 MANIFEST and the generation it names."""
    require(len(raw) >= 80 and raw[:8] == b'KSLIVE03' and raw[-32:] == hashlib.sha256(raw[:-32]).digest(), f'invalid MANIFEST in {where}')
    count, sequence = struct.unpack_from('<QQ', raw, 8)
    require(0 < count <= 64 and len(raw) == 48 + count * 48 + 32, f'invalid MANIFEST in {where}')
    runs = [struct.unpack_from('<QQ', raw, 48 + i * 48) for i in range(count)]
    uid = raw[24:40].hex()
    names = [f'.kasumi-{uid}-run-{number}-{tier}' for tier, number in runs] + [f'.kasumi-{uid}-wal-{sequence}-{runs[0][0]}', 'MANIFEST']
    return {'databaseId': uid, 'sequence': sequence, 'sha256': sha(raw), 'names': names}


def read_manifest(path, dir_fd=None):
    """A database directory's MANIFEST, read without following a link (through the directory's descriptor when given),
    and the generation it names."""
    fd = os.open('MANIFEST' if dir_fd is not None else path / 'MANIFEST', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
    with os.fdopen(fd, 'rb') as handle:
        info = os.fstat(handle.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_size <= MANIFEST_LIMIT, f'unexpected MANIFEST in {path}')
        raw = handle.read(MANIFEST_LIMIT + 1)
    return {**parse_manifest(raw, path), 'device': info.st_dev}


def open_dir(path, dir_fd=None):
    """A directory opened without following a link."""
    return os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=dir_fd)


def database_files(fd, owners=None):
    """The entries of a database directory through its descriptor: each a regular, single-linked file (of one of
    `owners`, when given)."""
    found = {}
    for name in sorted(os.listdir(fd)):
        info = os.stat(name, dir_fd=fd, follow_symlinks=False)
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and (owners is None or info.st_uid in owners), f'unexpected database entry {name}')
        found[name] = info
    return found


def opened_database(path, recorded):
    """A stopped database directory proven by identity through a no-follow descriptor; never the live database."""
    fd = open_dir(path)
    info = os.fstat(fd)
    if [info.st_dev, info.st_ino] != recorded or os.path.samestat(info, DB.stat()):
        os.close(fd)
        raise ValueError(f'{path} is not the database this run recorded')
    return fd


def service_ids():
    account = pwd.getpwnam('pi-indexer')
    return account.pw_uid, account.pw_gid


def lock_database(path, recorded):
    """At once after a stop or a copy: the database directory and its files become root's, readable by the service
    group, so no new descriptor can write them; the directory first, so its entries are fixed. Nested mounts refused."""
    require(not mounts_at_or_below(path), f'a mount exists at or below {path}; review it by hand')
    uid, group = service_ids()
    fd = opened_database(path, recorded)
    try:
        os.fchown(fd, 0, group)
        os.fchmod(fd, 0o750)
        for name in database_files(fd, (ROOT_UID, uid)):
            if name.startswith(SEAL_PREFIX):
                continue  # an interrupted seal's own copy, handled by seal()
            item = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
            try:
                info = os.fstat(item)
                require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, f'unexpected database entry {name}')
                os.fchown(item, 0, group)
                os.fchmod(item, 0o640)
            finally:
                os.close(item)
    finally:
        os.close(fd)


def seal(path, recorded):
    """The locked database is copied into fresh root-owned inodes renamed over the originals, so that no descriptor or
    mapping the service user may still hold reaches the bytes a comparison or a restart uses. An interrupted seal is
    finished by sealing again: its leftover copies are discarded and every file is copied afresh."""
    lock_database(path, recorded)
    _, group = service_ids()
    fd = opened_database(path, recorded)
    try:
        for name in sorted(os.listdir(fd)):
            if name.startswith(SEAL_PREFIX):
                info = os.stat(name, dir_fd=fd, follow_symlinks=False)
                require(stat.S_ISREG(info.st_mode) and info.st_uid == ROOT_UID and info.st_nlink == 1, f'unexpected database entry {name}')
                os.unlink(name, dir_fd=fd)
        for name in database_files(fd, (ROOT_UID,)):
            source = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
            try:
                require(stat.S_ISREG(os.fstat(source).st_mode), f'unexpected database entry {name}')
                target = os.open(SEAL_PREFIX + name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
                try:
                    for block in iter(lambda: os.read(source, 4 << 20), b''):
                        view = memoryview(block)
                        while view:
                            view = view[os.write(target, view):]
                    os.fchown(target, 0, group)
                    os.fchmod(target, 0o640)
                    os.fsync(target)
                finally:
                    os.close(target)
            finally:
                os.close(source)
            os.rename(SEAL_PREFIX + name, name, src_dir_fd=fd, dst_dir_fd=fd)
        os.fsync(fd)
    finally:
        os.close(fd)


def unseal(path, recorded):
    """Back to the service user as the copier and the writer leave it (files 0600, directory 0700), for the rollback."""
    uid, gid = service_ids()
    fd = opened_database(path, recorded)
    try:
        for name in database_files(fd, (ROOT_UID,)):
            item = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
            try:
                os.fchown(item, uid, gid)
                os.fchmod(item, 0o600)
            finally:
                os.close(item)
        os.fchown(fd, uid, gid)
        os.fchmod(fd, 0o700)
    finally:
        os.close(fd)


def database_digest(path, recorded, exact=False):
    """A sealed database's identity, MANIFEST generation and the sha256 of every file, all read through the one no-follow
    descriptor of its recorded directory: every file root's, regular and single-linked; with `exact`, exactly the files
    of its MANIFEST generation. The bytes a comparison or a restart uses are the bytes captured here."""
    fd = opened_database(path, recorded)
    try:
        files, total = {}, 0
        found = database_files(fd, (ROOT_UID,))
        for name, info in found.items():
            item = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
            try:
                require(os.path.samestat(os.fstat(item), info), f'{name} changed while it was read')
                digest = hashlib.sha256()
                for block in iter(lambda: os.read(item, 1 << 20), b''):
                    digest.update(block)
                files[name] = digest.hexdigest()
                total += info.st_size
            finally:
                os.close(item)
        manifest = read_manifest(path, fd)
        require(manifest['databaseId'] == DATABASE_ID and manifest['device'] == recorded[0] and files.get('MANIFEST') == manifest['sha256'],
                f'{path} is not a copy of the admitted database')
        require(not exact or sorted(files) == sorted(manifest['names']), f'{path} holds other files than its MANIFEST generation')
        require(sorted(os.listdir(fd)) == sorted(found), f'{path} changed while it was read')
    finally:
        os.close(fd)
    return {'identity': recorded, 'databaseId': manifest['databaseId'], 'manifestSequence': manifest['sequence'],
            'manifestSha256': manifest['sha256'], 'files': files, 'sizes': {name: info.st_size for name, info in found.items()}, 'bytes': total,
            'sha256': sha(json.dumps(sorted(files.items())).encode())}


def remove_database(scratch, scratch_identity, live_identity):
    """A copy directory (`<scratch>/live` holding regular files) as this run recorded it, removed through no-follow
    descriptors: `scratch` is proven by identity and made root's first, so nothing in it can be renamed; `live` must be
    a directory, never a link, proven by its recorded identity, and is made root's and closed to everyone else before
    its entries are read, so nothing can be added or replaced while they are removed; only single-linked regular files
    of root or the service user are unlinked, relative to its descriptor. Nothing is followed or recursed into. A
    `live` this run did not record is removed only while empty. Returns whether the copy was removed and what could not
    be explained."""
    if not path_present(scratch):
        require(scratch_identity is None and live_identity is None, f'{scratch} was recorded but disappeared; review it by hand')
        return False, []
    if scratch_identity is None:
        # Created and lost before its identity was journaled, or never this run's: without a recorded inode nothing
        # proves it ours, so it is preserved for review, even empty.
        return False, [f'{scratch} was not recorded by this run; review it and remove it by hand']
    require(not mounts_at_or_below(scratch), f'a mount exists at or below {scratch}; review it by hand')
    uid, _ = service_ids()
    fd = open_dir(scratch)
    try:
        info = os.fstat(fd)
        require([info.st_dev, info.st_ino] == scratch_identity, f'{scratch} is not the copy this tool created')
        os.fchown(fd, 0, 0)
        os.fchmod(fd, 0o755)
        names = os.listdir(fd)
        require(set(names) <= {'live'}, f'{scratch} holds more than the copy; review it by hand')
        require(live_identity is None or 'live' in names, f'{scratch}/live was recorded but disappeared; review it by hand')
        if names:
            found = os.stat('live', dir_fd=fd, follow_symlinks=False)
            require(stat.S_ISDIR(found.st_mode), f'{scratch}/live is not a directory; review it by hand')
            require(not os.path.samestat(found, DB.stat()), 'the copy overlaps the live database')
            live = open_dir('live', dir_fd=fd)
            try:
                opened = os.fstat(live)
                require(os.path.samestat(opened, found), f'{scratch}/live changed')
                if live_identity is None:
                    # Created and lost before its identity was journaled: only an empty directory of root's is this run's.
                    require(opened.st_uid == ROOT_UID and not os.listdir(live),
                            f'{scratch}/live was not recorded by this run; review it by hand')
                else:
                    require([opened.st_dev, opened.st_ino] == live_identity, f'{scratch}/live is not the database this tool copied')
                os.fchown(live, 0, 0)
                os.fchmod(live, 0o700)  # nothing can be added, renamed or replaced from now on
                entries = os.listdir(live)
                for name in entries:
                    item = os.stat(name, dir_fd=live, follow_symlinks=False)
                    require(stat.S_ISREG(item.st_mode) and item.st_nlink == 1 and item.st_uid in (ROOT_UID, uid),
                            f'unexpected entry {scratch}/live/{name}; review it by hand')
                for name in entries:
                    os.unlink(name, dir_fd=live)
            finally:
                os.close(live)
            os.rmdir('live', dir_fd=fd)
    finally:
        os.close(fd)
    scratch.rmdir()
    sync_directory(scratch.parent)
    return True, []


def proven_copy(scratch, live_identity):
    """Before anything is stopped: `<scratch>/live`, if present, is a directory (never a link), the recorded one, or,
    unrecorded, an empty one; never the live database and never a mount."""
    live = scratch / 'live'
    if not path_present(live):
        require(live_identity is None, f'{live} was recorded but disappeared; review it by hand')
        return
    info = live.lstat()
    require(stat.S_ISDIR(info.st_mode), f'{live} is not the database this tool copied')
    if live_identity is None:
        require(info.st_uid == ROOT_UID and not any(live.iterdir()),
                f'{live} was not recorded by this run; review it by hand')
    else:
        require([info.st_dev, info.st_ino] == live_identity, f'{live} is not the database this tool copied')
    require(not os.path.samestat(info, DB.stat()) and not os.path.ismount(live), 'the copy overlaps the live database')


def flat_inventory(folder, allowed):
    """The regular, root-owned files of one of this tool's directories, by name with their digests. A name must be
    allowed, or be this run's temporary of an allowed name that an interruption left (returned apart)."""
    files, temporaries = {}, []
    for path in sorted(folder.iterdir()):
        info = path.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and not info.st_mode & 0o022, f'unexpected entry {path}; review it by hand')
        if temporary_of(path.name, allowed) is not None:
            temporaries.append(path.name)
        else:
            require(path.name in allowed, f'{folder} holds other files than this tool wrote; review it by hand')
            files[path.name] = sha(path.read_bytes())
    return files, temporaries


# --- halt ---------------------------------------------------------------------------------------------------------

def idle(endpoint):
    """Nothing finalized is pending for the writer and its core is published."""
    height = indexed(endpoint)
    return isinstance(height, int) and height == finalized(endpoint) and (endpoint.get('capabilities') or {}).get('coreViewsReady') is True


def compare_receipt(entry):
    """This run's public comparison of this private invocation, written by this tool; it must have passed."""
    path = run_dir(entry) / 'compare.json'
    require(path.exists(), 'the session has not been compared; run compare first')
    raw = read_bounded(path, 64 << 20)
    value = json.loads(raw)
    require(isinstance(value, dict) and value.get('run') == entry['run'] and value.get('invocation') == entry.get('invocation') and
            isinstance(value.get('session'), dict), "compare.json is not this run's comparison of this writer")
    require(value.get('schema') == COMPARE_SCHEMA and isinstance(value.get('comparedAt'), (int, float)),
            'the session was not compared by this tool; run compare first')
    require(value.get('requiredIdentical') is True, 'the public comparison did not pass (requiredIdentical is false); do not continue')
    require(isinstance(value.get('liveInvocation'), str) and value['liveInvocation'], 'compare.json does not name the live invocation')
    return {'sha256': sha(raw), 'session': value['session'], 'requiredIdentical': True, 'currentIdentical': value.get('currentIdentical'),
            'liveInvocation': value['liveInvocation'], 'tool': value.get('tool')}


def clean_halt(result):
    """A graceful exit after the stop (systemd's own success for the recorded invocation and the writer's own SIGTERM
    handler line, no failure message), with the recorded session lines. Failure lines are recorded, not refused:
    compare already refused any up to the comparison, a later one (for example a retried RPC timeout during hours of
    serial running) does not make the database unreadable, and the decision of §8.11.2 still counts it."""
    return bool(isinstance(result, dict) and result.get('graceful') is True and result.get('sessionsAsRecorded') is True)


def graceful(stop, invocation):
    """A graceful exit with status 0 of the recorded invocation: its exit as systemd recorded it while the keeper held the
    unit (exited, status 0, result success, that invocation), systemd's own success message for the invocation, the
    writer's SIGTERM handler line, and no failure message."""
    properties = stop.get('properties') or {}
    return bool(stop.get('kept') is True and properties.get('InvocationID') == invocation and properties.get('Result') == 'success' and
                properties.get('ExecMainCode') == '1' and properties.get('ExecMainStatus') == '0' and stop.get('deactivatedSuccessfully') is True and
                stop.get('shutdownLine') is True and not stop.get('failureMessages'))


def stop_evidence(unit, invocation):
    """How the recorded invocation ended, from the journal, which binds every entry to an invocation and keeps it after
    systemd has collected the stopped unit (its exit properties do not survive that): systemd's own messages about the
    invocation (deactivated successfully, or failed with a result or a process exit), and the writer's own SIGTERM
    handler line. Once that handler runs, the writer leaves only through process.exit() with its status, so success
    with the line is an exit with status 0 (src/combined.ts)."""
    deadline = time.monotonic() + 30
    while True:
        rows = journal_json('_PID=1', f'UNIT={unit}', f'INVOCATION_ID={invocation}')
        success = any(row.get('MESSAGE_ID') == UNIT_SUCCESS for row in rows)
        failures = [str(row.get('MESSAGE'))[:400] for row in rows if row.get('MESSAGE_ID') in UNIT_FAILURE]
        if success or failures or time.monotonic() > deadline:
            break
        time.sleep(1)
    shutdown = any(SHUTDOWN_LINE.search(line) for _, line in journal_lines(invocation))
    return {'invocation': invocation, 'deactivatedSuccessfully': success, 'failureMessages': failures[:10], 'shutdownLine': shutdown,
            'time': time.time()}


# --- sandbox probes -----------------------------------------------------------------------------------------------

PROBES = ('copier', 'comparator')
# Run by each sandbox as its own user, before the writer is stopped: what it is, which sockets it may open (and whether
# socketpair() or io_uring, which RestrictAddressFamilies= does not cover, is allowed), whether the live writer is visible and
# signalable, whether the live database can be listed or written, and which paths its mounts make read-only. The
# read-only flag is the mount's own (statvfs ST_RDONLY), so ordinary permissions cannot explain it: the private clone,
# which the service user may write by its permissions, must be read-only in both sandboxes, as must /srv.
PROBE_SCRIPT = b'''import json, os, socket, sys
live, db = int(sys.argv[1]), sys.argv[2]
clone = sys.argv[3] if len(sys.argv) > 3 else None
out = {'uid': os.getuid(), 'groups': sorted(set(os.getgroups()) | {os.getgid()}), 'sockets': {}, 'readOnly': {}}
for name, family, kind in (('unix', socket.AF_UNIX, socket.SOCK_STREAM), ('inet', socket.AF_INET, socket.SOCK_STREAM),
                           ('inet6', socket.AF_INET6, socket.SOCK_STREAM), ('netlink', socket.AF_NETLINK, socket.SOCK_DGRAM)):
    try:
        socket.socket(family, kind).close()
        out['sockets'][name] = 'allowed'
    except OSError as error:
        out['sockets'][name] = error.errno
out['liveVisible'] = os.path.exists('/proc/%d' % live)
try:
    os.kill(live, 0)
    out['signal'] = 'allowed'
except OSError as error:
    out['signal'] = error.errno
try:
    os.listdir(db)
    out['database'] = 'listed'
except OSError as error:
    out['database'] = error.errno
out['databaseWritable'] = os.access(db, os.W_OK)
out['srvWritable'] = os.access('/srv', os.W_OK) or os.access(os.path.dirname(os.path.dirname(db)), os.W_OK)
try:
    for end in socket.socketpair():
        end.close()
    out['socketpair'] = 'allowed'
except OSError as error:
    out['socketpair'] = error.errno
try:
    import ctypes
    libc = ctypes.CDLL(None, use_errno=True)
    params = ctypes.create_string_buffer(120)  # struct io_uring_params, zeroed
    fd = libc.syscall(425, 1, params)  # io_uring_setup: 425 in the generic syscall table (x86-64 and arm64 alike)
    if fd >= 0:
        os.close(fd)
        out['ioUring'] = 'allowed'
    else:
        out['ioUring'] = ctypes.get_errno()
except OSError as error:
    out['ioUring'] = error.errno
for name, path in (('srv', '/srv'), ('database', db), ('clone', clone)):
    if path is None:
        continue
    try:
        out['readOnly'][name] = bool(os.statvfs(path).f_flag & os.ST_RDONLY)
    except OSError as error:
        out['readOnly'][name] = error.errno
print(json.dumps(out, sort_keys=True))
'''


def probe_unit(run_id, kind):
    return f'{TRANSIENT_PREFIX}probe-{run_id}-{kind}.service'


def probe_command(command, clone=None):
    """The probe's exact command: the live writer's PID, the live database and (since the probes check read-only
    mounts) the private clone."""
    tail = '' if clone is None else '( ' + re.escape(str(clone)) + ')?'
    old = '/usr/bin/python3 -I - '
    current = f'{EMPTY_ENV} /usr/bin/python3 -I -S -B - '
    return any(re.fullmatch(re.escape(prefix) + r'[1-9][0-9]* ' + re.escape(str(DB)) + tail, str(command))
               for prefix in (old, current))


def systemd_version():
    match = re.match(r'systemd (\d+)', run('systemctl', '--version').splitlines()[0])
    require(match is not None, 'unknown systemd version')
    return int(match.group(1))


def comparator_properties(paths):
    """The comparator's transient-unit properties; on systemd 257 or later also its own PID namespace."""
    properties = dict(OFFLINE_SANDBOX)
    if systemd_version() >= 257:
        properties['PrivatePIDs'] = 'yes'
    return {**properties, **paths}


def copier_properties():
    """The copier's transient-unit properties; on systemd 257 or later also its own PID namespace, so it cannot see the
    live writer that shares its user."""
    properties = {**RESOURCES, **COPIER_SANDBOX, **({'PrivatePIDs': 'yes'} if systemd_version() >= 257 else {})}
    return [f'--property={key}={value}' for key, value in properties.items()]


def closed_routes(found):
    """No socket by socketpair() or io_uring: socketpair() refused by the filter (EPERM), io_uring refused by it or absent
    from the kernel (ENOSYS); never allowed, unreported or failing for another reason (such as exhausted resources)."""
    pair, ring = found.get('socketpair'), found.get('ioUring')
    return type(pair) is int and pair == errno.EPERM and type(ring) is int and ring in (errno.EPERM, errno.ENOSYS)


def probe_sandboxes(entry, live_pid):
    """Before the writer is stopped: both sandboxes, with the exact properties the copy and the comparison will use, are
    accepted by this host's systemd and hold. The copier runs as the service user with no socket and may neither signal
    the live writer nor write the live database; the comparator runs as a dynamic user in the service group, with no
    socket, the live writer invisible and unsignalable and the live database hidden. Each probe is journaled first."""
    service = pwd.getpwnam('pi-indexer')
    verify_service_entry()
    command = f'{EMPTY_ENV} /usr/bin/python3 -I -S -B - {live_pid} {DB} {entry["clone"]}'
    entry['probes'] = {kind: {'unit': probe_unit(entry['run'], kind), 'command': command} for kind in PROBES}
    write_journal(entry)
    results = {}
    for kind in PROBES:
        if kind == 'copier':
            identity_args = ['--uid=pi-indexer', '--gid=pi-indexer', *copier_properties(), f'--property=ReadOnlyPaths={DB}']
        else:
            identity_args = [f'--property={k}={v}' for k, v in comparator_properties({'InaccessiblePaths': str(DB)}).items()]
        done = subprocess.run(['systemd-run', '--quiet', '--wait', '--pipe', '--collect', f'--unit={probe_unit(entry["run"], kind)}',
                               '--expand-environment=no', '--property=RuntimeMaxSec=60', *identity_args, *command.split(' ')],
                              input=PROBE_SCRIPT, capture_output=True, timeout=120)
        require(done.returncode == 0, f'the {kind} sandbox was not accepted or failed: {done.stderr.decode(errors="replace")[-400:]}')
        found = json.loads(done.stdout.decode().splitlines()[-1])
        sockets_closed = all(value != 'allowed' for value in found['sockets'].values())
        read_only = found.get('readOnly') if isinstance(found.get('readOnly'), dict) else {}
        if kind == 'copier':
            ok = (found['uid'] == service.pw_uid and sockets_closed and found['signal'] != 'allowed' and found['database'] == 'listed' and
                  found['databaseWritable'] is False and found['srvWritable'] is False and (systemd_version() < 257 or found['liveVisible'] is False) and
                  closed_routes(found) and all(read_only.get(name) is True for name in ('srv', 'database', 'clone')))
        else:
            ok = (found['uid'] in DYNAMIC_UIDS and found['uid'] != service.pw_uid and service.pw_gid in found['groups'] and sockets_closed and
                  found['liveVisible'] is False and found['signal'] != 'allowed' and found['database'] != 'listed' and found['databaseWritable'] is False and
                  found['srvWritable'] is False and closed_routes(found) and all(read_only.get(name) is True for name in ('srv', 'clone')))
        require(ok, f'the {kind} sandbox does not hold on this host: {json.dumps(found, sort_keys=True)}')
        results[kind] = found
    return results


def halt():
    """Stop the private writer gracefully at an idle moment, under the controller lock, after proving it is this run's
    recorded invocation and that both sandboxes hold; then at once lock it and copy the live database, and seal both.
    The session round needs this run's passing public comparison of the same single session, by this tool, from the
    live invocation still running; the rollback round needs the rolled-back writer caught up without a session line.
    Failure lines are recorded with the halt. The transition is journaled before the stop and each step after it, so a
    rerun finishes it. The sealed database is the comparator's --private."""
    with controller_lock():
        entry = active_entry('resumed', 'halting', 'rollback-running', 'rollback-halting')
        controller_idle()
        unit, files, invocation, round_ = current(entry)
        halting = 'rollback-halting' if round_ == 'rollback' else 'halting'
        compared = compare_receipt(entry) if round_ == 'session' else None
        info = owned_current(entry)
        if entry['phase'] == halting and info['ActiveState'] in IDLE:
            return after_stop(entry, compared, round_)  # stopped before an interruption
        require(info['LoadState'] == 'loaded' and info['ActiveState'] == 'active' and info['InvocationID'] == invocation,
                'the private writer is not the recorded one')
        if info['FreezerState'] not in ('running', ''):
            run('systemctl', 'thaw', unit)
            require(show(unit, 'FreezerState')['FreezerState'] in ('running', ''), 'the private writer did not thaw')
        observation = observe(entry)
        if round_ == 'session':
            # compare refused any failure line up to the comparison; a later one is recorded with the halt.
            require(session_complete({**observation, 'failures': []}) and observation['sessions'][0] == compared['session'],
                    'the session is not complete as compared; run status --wait-session and compare')
        else:
            require(caught_up(observation) and not observation['sessions'] and not live_behind(observation),
                    'the rolled-back writer has not caught up, or it ran a backlog session; run status --wait-caught-up')
        live = show(LIVE, 'InvocationID', 'MainPID')
        require(round_ != 'session' or live['InvocationID'] == compared['liveInvocation'],
                'the live writer restarted since the public comparison; run compare again')
        disk = prepare_reference(entry, round_)
        probes = probe_sandboxes(entry, int(live['MainPID']))
        for _ in range(120):
            now = health(API)
            if idle(now):
                break
            time.sleep(0.5)
        else:
            raise ValueError('the private writer was never idle long enough to halt; retry')
        endpoint = health(LIVE_API)
        entry.update(phase=halting, halting={'round': round_, 'privateIndexed': indexed(now),
                                             'privateHash': (now.get('capabilities') or {}).get('indexedBlockHash'), 'idleAt': time.time(),
                                             'liveIndexed': indexed(endpoint), 'liveCheckpoint': live_checkpoint(),
                                             'liveInvocation': live['InvocationID'], 'probes': probes,
                                             'liveEvidenceEnv': live_evidence(int(live['MainPID'])),
                                             'comparatorUid': (probes.get('comparator') or {}).get('uid')})
        if round_ == 'session':
            entry['session'] = observation['sessions'][0]
        write_journal(entry)
        keep(entry, unit, round_)
        info = owned_current(entry)  # the unit files and the invocation again, right before the stop
        require(info['ActiveState'] == 'active' and info['InvocationID'] == invocation, 'the private writer is not the recorded one')
        run('systemctl', 'stop', unit, timeout=STOP_TIMEOUT)
        require(state(unit) in IDLE, f'{unit} did not stop')
        return after_stop(entry, compared, round_, disk)


KEEPER_COMMAND = f'{EMPTY_ENV} /bin/sleep 900'


def keeper_unit(run_id, round_):
    return f'{TRANSIENT_PREFIX}keep-{run_id}-{round_}.service'


def keep(entry, unit, round_):
    """A transient unit ordered after the writer unit (After=: a reference that never starts it), so that systemd keeps the
    stopped unit loaded with its invocation and exit status until they are read (otherwise it collects the unit and
    forgets both; the VM shows both). Journaled first, proven by its command, and ended after the read or by its own
    15-minute limit."""
    keeper = {'unit': keeper_unit(entry['run'], round_), 'command': KEEPER_COMMAND, 'after': unit}
    if entry.get('keeper') != keeper:
        entry['keeper'] = keeper
        write_journal(entry)
    if owned_command(keeper['unit'], keeper['command'], 'keeper')['ActiveState'] not in IDLE:
        return  # an interrupted halt's
    require(state(unit) == 'active', f'{unit} is not active; no keeper is started')
    verify_service_entry()
    run('systemd-run', '--quiet', '--collect', f'--unit={keeper["unit"]}', f'--property=After={unit}', '--property=RuntimeMaxSec=900',
        *KEEPER_COMMAND.split(' '))
    require(state(keeper['unit']) == 'active', f'{keeper["unit"]} did not start')


def live_checkpoint():
    """The live database's checkpoint sequence (its MANIFEST), recorded with each halt; None when it cannot be read."""
    try:
        return read_manifest(DB)['sequence']
    except (OSError, ValueError):
        return None


def after_stop(entry, compared, round_, disk=None):
    """After the stop, in order and each journaled: the exit evidence of the recorded invocation, the private database
    locked, the reference copied (it cannot wait: the comparator aligns it to the private height only while the live
    writer has not checkpointed past it), the private database sealed into fresh inodes, then the halt record. A copy
    that fails leaves the halt recorded and is retried with reference."""
    unit, _, invocation, _ = current(entry)
    halting = entry['halting']
    require(state(unit) in IDLE, f'{unit} is still running')
    if 'stop' not in halting:
        keeper = entry.get('keeper') or {}
        kept = bool(keeper) and keeper.get('after') == unit and owned_command(keeper['unit'], keeper['command'], 'keeper')['ActiveState'] == 'active'
        # While the keeper holds it, the stopped unit still carries its invocation's exit; without it, none is claimed.
        properties = show(unit, 'InvocationID', 'Result', 'ExecMainCode', 'ExecMainStatus') if kept else {}
        halting['stop'] = {**stop_evidence(unit, invocation), 'kept': kept, 'properties': properties}
        write_journal(entry)
    require(halting['stop'].get('invocation') == invocation, 'the recorded stop is not of the recorded invocation')
    keeper = entry.get('keeper')
    if keeper:
        stop_proven([(keeper['unit'], lambda: owned_command(keeper['unit'], keeper['command'], 'keeper'))])
    if not halting.get('locked'):
        lock_database(Path(entry['clone']), entry['live'])
        halting['locked'] = True
        write_journal(entry)
    copied, error = None, None
    try:
        copy = entry.get('reference') or {}
        if copy.get('round') == round_ and copy.get('state') == 'copied':
            copied = copy
        elif copy.get('round') == round_ and copy.get('state') == 'copying' and 'report' in copy:
            copied = finish_reference(entry, round_)
        else:
            copied = take_reference(entry, round_, disk or prepare_reference(entry, round_))
    except Exception as failure:  # noqa: BLE001 - the halt record comes first; the copy is retried with reference
        error = failure
    if not halting.get('sealed'):
        seal(Path(entry['clone']), entry['live'])
        halting['sealed'] = True
        write_journal(entry)
    result = finish_halt(entry, compared)
    if error is not None:
        raise ValueError(f'the private writer halted, but the reference copy failed ({type(error).__name__}: {error}); '
                         'run reference to retry') from error
    return {'halt': result, 'reference': copied}


def finish_halt(entry, compared):
    """Record how the writer stopped, every failure line of its invocation and the sealed database's digest. The
    complete record is the halt receipt, written before the journal records the halt; the journal keeps a compact
    record bound to the receipt by its digest."""
    unit, _, invocation, round_ = current(entry)
    halting = entry['halting']
    stop = halting['stop']
    found = sessions(invocation, (entry.get('resume') or {}).get('thawedAt') if round_ == 'session' else None)
    expected = [entry['session']] if round_ == 'session' else []
    result = {**halting, 'time': time.time(), 'unit': unit, 'invocation': invocation,
              'graceful': graceful(stop, invocation),
              'failures': found['failures'], 'beforeSession': found['beforeSession'], 'sessions': found['sessions'],
              'sessionsAsRecorded': found['sessions'] == expected, 'compare': compared,
              'private': database_digest(Path(entry['clone']), entry['live'])}
    digest = receipt_sha(entry, 'halt-rollback.json' if round_ == 'rollback' else 'halt.json', {'run': entry['run'], **result})
    compact = {key: result[key] for key in ('round', 'privateIndexed', 'privateHash', 'idleAt', 'liveIndexed', 'liveCheckpoint', 'liveInvocation',
                                            'stop', 'time', 'unit', 'invocation', 'graceful', 'sessionsAsRecorded', 'private', 'liveEvidenceEnv',
                                            'comparatorUid')}
    compact.update(failureCount=len(found['failures']), failuresSha256=sha(json.dumps(found['failures']).encode()), receiptSha256=digest)
    entry.setdefault('halts', {})[round_] = compact
    entry['phase'] = 'rollback-halted' if round_ == 'rollback' else 'halted'
    entry.pop('halting')
    write_journal(entry)
    require(clean_halt(result), 'the private writer did not exit gracefully with status 0 (see the halt receipt); this round cannot be compared')
    return result


# --- reference ----------------------------------------------------------------------------------------------------

def tools_dir(run_id):
    return RECEIPTS / 'runs' / run_id / 'tools'


def reference_path(run_id):
    return RECEIPTS / 'runs' / run_id / 'reference' / 'live'


def reference_unit(run_id, round_):
    return f'{TRANSIENT_PREFIX}reference-{run_id}-{round_}.service'


def helper_pins():
    """The helpers a run copies and runs, by name, with their pins. A placeholder pin is refused."""
    pins = {COPIER_SCRIPT: COPIER_PIN, **OFFLINE_PINS}
    require(all(helper_name(name) for name in pins), 'unexpected helper name')
    missing = sorted(name for name, pin in pins.items() if not (isinstance(pin, str) and HEX.fullmatch(pin)))
    require(not missing, 'placeholder pins remain for ' + ', '.join(missing) + '; fill them from the final builds first')
    return pins


def helper_source(name):
    return HERE / name if name == COPIER_SCRIPT else OFFLINE / name


def read_pinned(path, pin, limit=256 << 20):
    """One root-owned regular file of the bundle, opened without following a link, with its pinned bytes."""
    root_owned(path)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as handle:
        info = os.fstat(handle.fileno())
        require(stat.S_ISREG(info.st_mode) and 0 < info.st_size <= limit, f'unexpected helper file {path}')
        data = handle.read(limit + 1)
    require(sha(data) == pin, f'{path} differs from its pin')
    return data


HELPER_FOLDERS = ('lib',)


def helpers_inventory(folder, allowed=None):
    """The helper directory's files by relative name with their digests: regular root-owned files, directly or in one
    known subdirectory; with `allowed`, also this run's temporaries of those names that an interruption left (returned
    apart)."""
    pins = allowed if allowed is not None else {COPIER_SCRIPT, *OFFLINE_PINS}
    top, temporaries = {}, []
    names = {name for name in pins if '/' not in name}
    for path in sorted(folder.iterdir()):
        info = path.lstat()
        if stat.S_ISDIR(info.st_mode) and path.name in HELPER_FOLDERS:
            require(info.st_uid == os.geteuid() and not info.st_mode & 0o022, f'unexpected helper entry {path}')
            inner, left = flat_inventory(path, {name.split('/', 1)[1] for name in pins if name.startswith(path.name + '/')})
            top.update({f'{path.name}/{name}': digest for name, digest in inner.items()})
            temporaries += [f'{path.name}/{name}' for name in left]
            continue
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and not info.st_mode & 0o022, f'unexpected helper entry {path}')
        if temporary_of(path.name, names) is not None:
            temporaries.append(path.name)
            continue
        require(path.name in names, f'{folder} holds other files than this tool wrote; review it by hand')
        top[path.name] = sha(path.read_bytes())
    require(allowed is not None or not temporaries, f'{folder} holds an interrupted write; review it')
    return (top, temporaries) if allowed is not None else top


def ensure_tools(entry):
    """The pinned helpers (the database copier, the comparator and the read-only addon), copied once per run into a
    root-owned directory the service user can read and execute from. The plan (every name with its pin) is journaled
    first; every later use rechecks the directory's identity and every file's bytes."""
    pins = helper_pins()
    folder = tools_dir(entry['run'])
    record = entry.get('tools')
    if record is not None and record.get('files') is not None:
        require(identity(folder) == record.get('identity') and record['files'] == pins and helpers_inventory(folder) == pins,
                f'{folder} is not the helpers this run copied; review it by hand')
        return folder
    run_dir(entry)
    if record is None:
        entry['tools'] = record = {'path': str(folder), 'planned': pins}
        write_journal(entry)
    require(record.get('planned') == pins, 'the helper pins changed during the run; review it by hand')
    if 'identity' in record:
        require(identity(folder) == record['identity'], f'{folder} is not the helper directory this run created')
    else:
        if folder.exists() or folder.is_symlink():
            # Created and lost before its identity was journaled: only an empty directory of ours is taken over.
            info = folder.lstat()
            require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid() and not any(folder.iterdir()),
                    f'{folder} was not created by this run; review it by hand')
        else:
            folder.mkdir(mode=0o755)
        os.chmod(folder, 0o755)
        record['identity'] = identity(folder)
        write_journal(entry)
    for name, pin in pins.items():
        target = folder / name
        if target.parent != folder:
            if not (target.parent.exists() or target.parent.is_symlink()):
                target.parent.mkdir(mode=0o755)
                os.chmod(target.parent, 0o755)
            info = target.parent.lstat()
            require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid(), f'unexpected helper entry {target.parent}')
        atomic(target, read_pinned(helper_source(name), pin), 0o644)
    require(helpers_inventory(folder) == pins, 'the helper copies differ from their pins')
    record['files'] = pins
    write_journal(entry)
    return folder


def receipt_folders(entry):
    return (RECEIPTS, RECEIPTS / 'runs', run_dir(entry))


OPENED_MODE = 0o710


def open_receipts(entry):
    """Let the service group traverse, not list, this run's receipt directories, so the copier can fill a destination
    there and the comparator can read the helpers and the sealed reference. Each directory's identity and metadata are
    journaled before the first change, and only as root_owned() admits them (root's, no special bits, no group or other
    write); cleanup restores exactly those, and only for the recorded directories in a state this tool sets."""
    _, group = service_ids()
    if entry.get('receiptsOpen') is None:
        folders = []
        for folder in receipt_folders(entry):
            root_owned(folder)
            info = folder.lstat()
            before = [info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)]
            require(stat.S_ISDIR(info.st_mode) and captured(before), f'unexpected receipt directory {folder}; review it by hand')
            folders.append({'path': str(folder), 'identity': [info.st_dev, info.st_ino], 'before': before})
        entry['receiptsOpen'] = {'folders': folders}
        write_journal(entry)
    for item in entry['receiptsOpen']['folders']:
        fd = open_dir(item['path'])
        try:
            info = os.fstat(fd)
            now = (info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode))
            # Reopened only from its recorded metadata or a state this tool sets; anything else someone changed since.
            require([info.st_dev, info.st_ino] == item['identity'] and restore_action(now, item['before']) in ('restore', 'restored'),
                    f'{item["path"]} is not the receipt directory this run recorded, in a state it set; review it by hand')
            os.fchown(fd, 0, group)
            os.fchmod(fd, OPENED_MODE)
        finally:
            os.close(fd)


def restore_action(now, before):
    """What a receipt directory's metadata calls for: 'restore' in a state this tool sets (opened, or interrupted
    between the owner and the mode change while opening or restoring), 'restored' at its recorded metadata, 'foreign'
    otherwise."""
    _, group = service_ids()
    uid, gid, mode = before
    if tuple(now) in ((ROOT_UID, group, OPENED_MODE), (ROOT_UID, group, mode), (ROOT_UID, gid, OPENED_MODE)) and tuple(now) != (uid, gid, mode):
        return 'restore'
    return 'restored' if tuple(now) == (uid, gid, mode) else 'foreign'


def close_receipts(entry):
    """Restore the receipt directories' recorded metadata where they are still the recorded directories in a state this
    tool sets; anything else is left and reported."""
    left = []
    for item in reversed(entry['receiptsOpen']['folders']):
        uid, gid, mode = item['before']
        try:
            fd = open_dir(item['path'])
        except OSError:
            left.append(item['path'])
            continue
        try:
            info = os.fstat(fd)
            action = restore_action((info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)), item['before'])
            if [info.st_dev, info.st_ino] != item['identity'] or action == 'foreign':
                left.append(item['path'])
            elif action == 'restore':
                os.fchown(fd, uid, gid)
                os.fchmod(fd, mode)
                os.fsync(fd)
        finally:
            os.close(fd)
    return left


def file_inodes(directory):
    found = set()
    for item in directory.iterdir():
        try:
            info = item.stat()
        except FileNotFoundError:
            continue
        if stat.S_ISREG(info.st_mode):
            found.add((info.st_dev, info.st_ino))
    return found


def remove_reference(entry):
    """Remove this run's reference copy: the removal is journaled, its copier proven by command and stopped, the copy
    proven by identity and removed flat. At most RECOPIES copies are ever removed in one run."""
    copy = entry['reference']
    removed = entry.get('removedReferences') or []
    require(len(removed) < RECOPIES, f'this run already removed {len(removed)} reference copies; review it by hand')
    copy['state'] = 'removing'
    write_journal(entry)
    if copy.get('command'):
        stop_proven([(copy['copier'], lambda: owned_command(copy['copier'], copy['command'], 'copier'))])
    done, unexplained = remove_database(Path(copy['path']).parent, copy.get('scratch'), copy.get('live'))
    require(not unexplained, '; '.join(unexplained) + '; review it by hand')
    entry['removedReferences'] = [*removed, {'round': copy['round'], 'identity': copy.get('live'), 'removed': done,
                                             'digest': (copy.get('digest') or {}).get('sha256'), 'rejection': copy.get('rejection'),
                                             'time': time.time()}]
    entry.pop('reference')
    write_journal(entry)


def summary_name(round_, attempt):
    return f'offline-compare-{round_}-{attempt}.json'


def canonical_name(round_):
    return 'offline-compare-rollback.json' if round_ == 'rollback' else 'offline-compare.json'


def publish_passed(entry):
    """Each passing round's immutable summary, published under its round's name once the journal has recorded the pass;
    nothing else is ever published there."""
    for round_, passed in (entry.get('offlinePassed') or {}).items():
        raw = read_bounded(run_dir(entry) / summary_name(round_, passed['attempt']), 64 << 20)
        require(sha(raw) == passed['summarySha256'], f'the summary of the passing {round_} comparison changed; review it by hand')
        target = run_dir(entry) / canonical_name(round_)
        if target.exists():
            require(sha(read_bounded(target, 64 << 20)) == passed['summarySha256'], f'{target} is not the passing summary; review it by hand')
        else:
            atomic(target, raw, 0o640)


def conclude(entry, summary, digest):
    """Record a comparison's durable summary in the journal, then publish it if it passed."""
    offline, round_ = entry['offline'], summary['round']
    offline.update(state='passed' if summary['passed'] else 'failed', exit=summary['exit'], finishedAt=time.time(),
                   receiptSha256=summary['comparator']['receiptSha256'], summarySha256=digest, errorCode=summary['errorCode'])
    if summary.get('recopy'):
        offline['recopy'] = summary['recopy']
    if summary['passed']:
        entry.setdefault('offlinePassed', {})[round_] = {'attempt': summary['attempt'], 'receiptSha256': summary['comparator']['receiptSha256'],
                                                         'summarySha256': digest, 'privateHeight': summary['privateHeight']}
    write_journal(entry)
    publish_passed(entry)


def settle_offline(entry):
    """An interrupted comparison: its comparator, proven by its command, is stopped and its output locked down. If its
    summary was already durable, the outcome is reconciled from it (run, round, attempt, command and the captured
    databases must be this attempt's); otherwise the attempt is recorded as interrupted."""
    offline = entry.get('offline')
    if offline is None or offline['state'] != 'running':
        publish_passed(entry)
        return
    stop_proven([(offline['unit'], lambda: owned_command(offline['unit'], offline['command'], 'comparator'))])
    lock_output(offline)
    reconcile_offline(entry)


def reconcile_offline(entry):
    """A comparison recorded as running whose comparator has stopped: its durable summary, if any, decides the outcome
    (run, round, attempt, command and the captured databases must be this attempt's); otherwise it was interrupted."""
    offline = entry['offline']
    path = run_dir(entry) / summary_name(offline['round'], offline['attempt'])
    if path.exists():
        raw = read_bounded(path, 64 << 20)
        require(entry.get('retainedReceipts', {}).get(path.name) == sha(raw), f"{path} differs from the producer's digest")
        summary = json.loads(raw)
        before = (summary.get('databases') or {}).get('before') or {}
        require(summary.get('run') == entry['run'] and summary.get('round') == offline['round'] and summary.get('attempt') == offline['attempt'] and
                (summary.get('comparator') or {}).get('command') == offline['command'].split(' ') and
                before.get('private') == entry['halts'][offline['round']]['private'] and
                before.get('reference') == (entry.get('reference') or {}).get('digest') and isinstance(summary.get('passed'), bool),
                f"{path} is not this attempt's summary; review it by hand")
        conclude(entry, summary, sha(raw))
        return
    offline['state'] = 'interrupted'
    write_journal(entry)


def lock_output(offline):
    """The comparator's output directory, proven by identity through a no-follow descriptor, becomes root's again."""
    out = Path(offline['out'])
    if 'outIdentity' not in offline or not (out.exists() or out.is_symlink()):
        return
    fd = open_dir(out)
    try:
        info = os.fstat(fd)
        require([info.st_dev, info.st_ino] == offline['outIdentity'], f'{out} is not the output directory this run created')
        os.fchown(fd, 0, 0)
        os.fchmod(fd, 0o700)  # root's alone: the comparator's own file, of a released dynamic user, is reachable by nobody else
    finally:
        os.close(fd)


def prepare_reference(entry, round_):
    """Everything a round's reference copy needs, done before the private writer stops so the copy can start at once:
    an interrupted comparison settled, a previous round's (or an incomplete or rejected) copy removed by identity, the
    pinned helpers, the receipt directories open to the service group, and the controller's floor for one copy,
    max(16 GiB, twice the live database), free."""
    settle_offline(entry)
    previous = entry.get('reference')
    if previous is not None:
        require(previous['round'] != round_ or previous['state'] != 'copied', "this round's reference is already copied; run offline-compare")
        remove_reference(entry)
    ensure_tools(entry)
    open_receipts(entry)
    used = database_bytes()
    floor, free = max(MIN_FREE, 2 * used), shutil.disk_usage(run_dir(entry)).free
    require(free > floor, f'insufficient space for the reference copy: {free} free, {floor} needed')
    return {'databaseBytes': used, 'freeBytes': free, 'floorBytes': floor}


def take_reference(entry, round_, disk):
    """Copy the live database into this run's receipt area with clone.py's protocol. Root creates both the copy's
    parent and its destination and journals their identities and the copier's exact command first; only the empty
    destination, under root-owned parents, is handed to the service user, which runs the pinned copier in this run's own
    sandboxed transient unit. The live writer's invocation is recorded before and after."""
    dest = reference_path(entry['run'])
    copy = {'round': round_, 'state': 'copying', 'copier': reference_unit(entry['run'], round_), 'path': str(dest), 'disk': disk,
            'startedAt': time.time(), 'liveInvocation': show(LIVE, 'InvocationID')['InvocationID']}
    entry['reference'] = copy
    write_journal(entry)  # before anything exists, so cleanup knows exactly what it may remove
    scratch = dest.parent
    scratch.mkdir(mode=0o700)  # root-owned and empty until its identity is journaled
    copy['scratch'] = identity(scratch)
    write_journal(entry)
    os.chmod(scratch, 0o755)
    dest.mkdir(mode=0o700)
    copy['live'] = identity(dest)
    copy['command'] = copy_command(dest, copy['live'])
    write_journal(entry)
    uid, gid = service_ids()
    os.chown(dest, uid, gid)
    copy['report'] = run_copier(copy['copier'], copy['command'], dest)
    copy['liveInvocationAfter'] = show(LIVE, 'InvocationID')['InvocationID']
    write_journal(entry)
    return finish_reference(entry, round_)


def finish_reference(entry, round_):
    """Seal the copy into fresh root-owned inodes, then verify it through its one descriptor: exactly the files of the
    copied MANIFEST generation, regular, single-linked, sharing no inode with the live database, copied while the live
    writer kept the invocation of the halt. A definitive failure marks the copy rejected (reference removes it and copies
    again); an interrupted one leaves it to be verified again. The receipt is written before the journal records it."""
    copy = entry['reference']
    dest, report = Path(copy['path']), copy['report']
    halted = (entry.get('halts') or {}).get(round_) or entry['halting']
    try:
        require(report.get('databaseId') == DATABASE_ID, 'copied unexpected Kasumi database: ' + str(report.get('databaseId')))
        require(copy.get('liveInvocation') == halted.get('liveInvocation') == copy.get('liveInvocationAfter'),
                'the live writer restarted between the halt and the end of the copy')
        seal(dest, copy['live'])
        digest = database_digest(dest, copy['live'], exact=True)
        require(digest['manifestSequence'] == report.get('manifestSequence'), 'the reference is not the copied generation')
        # Every sealed byte is a byte the copier wrote: each file's sha256 and size as it reported them.
        written = report.get('files') if isinstance(report.get('files'), dict) else {}
        require(sorted(written) == sorted(digest['files']) and all(
            isinstance(value, list) and len(value) == 2 and value[0] == digest['files'][name] and value[1] == digest['sizes'][name]
            for name, value in written.items()) and report.get('copiedRuns') == len(written) - 2,
            'the sealed reference is not exactly what the copier wrote')
        live, fd = file_inodes(DB), opened_database(dest, copy['live'])
        try:
            shared = [name for name in os.listdir(fd) if
                      (os.stat(name, dir_fd=fd, follow_symlinks=False).st_dev, os.stat(name, dir_fd=fd, follow_symlinks=False).st_ino) in live]
        finally:
            os.close(fd)
        require(not shared, f'the reference shares files with the live database: {shared}')
    except (ValueError, FileNotFoundError) as failure:  # definitive: a missing file never appears by verifying again
        copy.update(state='rejected', rejection=(str(failure) if isinstance(failure, ValueError) else f'{type(failure).__name__}: {failure}')[:2000])
        write_journal(entry)
        raise ValueError(copy['rejection']) from failure
    left = shutil.disk_usage(run_dir(entry)).free
    require(left > copy['disk']['databaseBytes'], f'too little space left after copying the reference: {left}')
    done = {**copy, 'state': 'copied', 'digest': digest, 'copiedAt': time.time(), 'freeAfter': left,
            'verified': {'manifestSha256': digest['manifestSha256'], 'manifestSequence': digest['manifestSequence'],
                         'files': len(digest['files']), 'bytes': digest['bytes']},
            'secondsAfterIdle': copy['startedAt'] - halted['idleAt']}
    result = receipt(entry, 'reference-rollback.json' if round_ == 'rollback' else 'reference.json',
                     {'run': entry['run'], **done, 'privateHalted': halted['privateIndexed'], 'liveCheckpointAtHalt': halted.get('liveCheckpoint')})
    copy.update(done)
    write_journal(entry)
    return result


def reference():
    """Copy the live database for this round again: after an interrupted, failed or rejected copy at halt, or after the
    comparator found that this very copy did not yet reach the private height or its publication (reference-behind,
    reference-not-published), a permission bound to the copy's identity and digest and consumed by the new copy; the
    failed attempt and its receipts stay. Any other completed copy is refused: a later copy can only be further ahead
    of the private height."""
    with controller_lock():
        entry = active_entry('halted', 'rollback-halted')
        require(entry['schema'] == SCHEMA, 'this run was started by an earlier tool; clean it up')
        round_ = 'rollback' if entry['phase'] == 'rollback-halted' else 'session'
        require(clean_halt((entry.get('halts') or {}).get(round_)), 'this round did not halt cleanly; run cleanup')
        current_halt(entry['halts'][round_])
        controller_idle()
        settle_offline(entry)
        require(round_ not in (entry.get('offlinePassed') or {}), 'this round has already passed its offline comparison')
        for unit in (UNIT, ROLLBACK_UNIT, entry['copier']):
            require(state(unit) in IDLE, f'{unit} is running')
        copy = entry.get('reference') or {}
        if copy.get('round') == round_ and copy.get('state') == 'copying' and 'report' in copy:
            return finish_reference(entry, round_)
        if copy.get('round') == round_ and copy.get('state') == 'copied':
            last = entry.get('offline') or {}
            recopy = last.get('recopy') or {}
            require(last.get('round') == round_ and last.get('state') == 'failed' and recopy.get('digest') == copy['digest']['sha256'] and
                    recopy.get('identity') == copy['live'] and recopy.get('copiedAt') == copy.get('copiedAt') and not recopy.get('used'),
                    "this round's reference is already copied; run offline-compare")
            # Only a comparison whose receipt was bound to its observed uid grants a new copy.
            require(type(last.get('uid')) is int, 'the comparison was recorded by an earlier revision without its observed uid; '
                    'clean the run up and start a new one')
            recopy['used'] = True
            copy['state'] = 'removing'
            write_journal(entry)  # consumed, and the copy marked for removal, in one write
            remove_reference(entry)
        halted = entry['halts'][round_]
        require(show(LIVE, 'InvocationID')['InvocationID'] == halted['liveInvocation'],
                'the live writer restarted since the halt; this round cannot be compared with a new copy')
        return take_reference(entry, round_, prepare_reference(entry, round_))


# --- offline-compare ----------------------------------------------------------------------------------------------

def compare_unit(run_id, round_, attempt):
    return f'{TRANSIENT_PREFIX}compare-{run_id}-{round_}-{attempt}.service'


def out_dir(run_id, round_, attempt):
    return RECEIPTS / 'runs' / run_id / f'offline-{round_}-{attempt}'


def catch_up_windows(entry, round_):
    """The restarts other than the session whose chart samples the private database lacks, as block intervals that
    contain their backfills, from what each round recorded about its own writer (restart_window):
    - startup: the private writer's start on the clone, from just above the live height published before the copy
      began (the copy holds at least that), before the session;
    - rollback: the bridge release's start on the session-written database, from just above the height the session
      round's comparison found in it (exactly where it resumes), not beyond its halt."""
    session, clone_live, bound = entry['session'], entry.get('cloneLive') or {}, entry.get('startupBound')
    require(type(clone_live.get('indexedBefore')) is int and bound_record(bound), 'this run did not record its startup backfill evidence')
    windows = [restart_window('startup', bound, clone_live['indexedBefore'] + 1, session['first'] - 1)]
    if round_ == 'rollback':
        rolled = (entry.get('rollback') or {}).get('startupBound')
        require(bound_record(rolled), "this run did not record the rolled-back writer's startup evidence")
        windows.append(restart_window('rollback', rolled, entry['offlinePassed']['session']['privateHeight'] + 1,
                                      entry['halts']['rollback']['privateIndexed']))
    return windows


def expected_windows(entry, round_):
    """The windows a round's comparison passes, each with its comparator options; a window without one is refused."""
    windows = catch_up_windows(entry, round_)
    missing = [name for name, _, _ in windows if name not in WINDOW_OPTIONS]
    require(not missing, f'the comparator takes no option for the catch-up windows {missing}; a comparison could not pass')
    return [[name, first, last, *WINDOW_OPTIONS[name]] for name, first, last in windows]


def comparator_argv(entry, round_, attempt, windows):
    """The comparator, exactly: the recorded node binary, the staged release's decoder, the pinned addon, both stopped
    databases, [s, e], the recorded catch-up windows with their options, and the live writer's pinned evidence entries
    as its process had them at this round's halt."""
    run_id, tools = entry['run'], tools_dir(entry['run'])
    options = [arg for _, first, last, start, end in windows for arg in (start, str(first), end, str(last))]
    evidence = ((entry.get('halts') or {}).get(round_) or {}).get('liveEvidenceEnv') or {}
    pairs = [arg for name in sorted(evidence) for arg in ('--evidence-env', f'{name}={evidence[name]}')]
    return [entry['node'], NODE_HEAP, str(tools / COMPARATOR), '--release', str(BACKLOG_RELEASE), '--addon', str(tools / ADDON),
            '--private', entry['clone'], '--reference', str(reference_path(run_id)), '--session-start', str(entry['session']['first']),
            '--session-end', str(entry['session']['last']), *options, *pairs, '--out', str(out_dir(run_id, round_, attempt) / 'receipt.json')]


# Run inside the actual Node process before the comparator module is imported. An unexpected
# entry environment causes a nonzero exit and cannot yield a passing receipt.
COMPARE_ENTRY_CHECK = '--import=data:text/javascript;base64,' + base64.b64encode(
    b"if(Object.keys(process.env).length)throw Error('unexpected comparator environment')"
).decode()


def comparison_command(argv):
    return [str(EMPTY_ENV), argv[0], COMPARE_ENTRY_CHECK, *argv[1:]]


# The comparator's pinned evidence entries (offline-compare lib/evidence.mjs EVIDENCE_SPECS, writer branch 66f4da0): the
# live writer's own environment names for each evidence file and its SHA-256.
EVIDENCE_ENV = ('STATS_ACCOUNT_CREATION_FILE', 'STATS_ACCOUNT_CREATION_SHA256', 'PUBLIC_TONSWAP_CAMPAIGN_PATH', 'PUBLIC_TONSWAP_CAMPAIGN_SHA256',
                'PUBLIC_BURN_PREFIX_PATH', 'PUBLIC_BURN_PREFIX_SHA256', 'PUBLIC_BURN_HISTORY_PATH', 'PUBLIC_BURN_HISTORY_SHA256',
                'CLOSED_VAULT_HISTORY_FILE', 'CLOSED_VAULT_HISTORY_SHA256', 'STATS_EARLIER_ACCOUNT_FILE', 'STATS_EARLIER_ACCOUNT_SHA256',
                'STATS_INCOMING_BRIDGE_FILE', 'STATS_INCOMING_BRIDGE_SHA256', 'STATS_ACTIVITY_COVERAGE_FILE', 'STATS_ACTIVITY_COVERAGE_SHA256',
                'STATS_ARCHIVED_COUNTER_FILE', 'STATS_ARCHIVED_COUNTER_SHA256', 'ETH_BRIDGE_HISTORY_REPAIR_FILE',
                'ETH_BRIDGE_HISTORY_REPAIR_SHA256')


def live_evidence(pid):
    """The live writer's pinned evidence entries, from its own process environment (launcher, drop-ins and environment
    files together, exactly as it runs): paths and digests without whitespace."""
    environ = dict(item.split(b'=', 1) for item in (PROC / str(pid) / 'environ').read_bytes().split(b'\0') if b'=' in item)
    found = {name: environ[name.encode()].decode() for name in EVIDENCE_ENV if name.encode() in environ}
    require(all(value and len(value) <= 4096 and not re.search(r'\s', value) for value in found.values()), 'unexpected live evidence entry')
    return found


def evidence_record(value):
    return isinstance(value, dict) and all(name in EVIDENCE_ENV and isinstance(item, str) and item and len(item) <= 4096 and
                                           not re.search(r'\s', item) for name, item in value.items())


def run_status(*args, timeout):
    """systemd-run's own result; the comparator's output goes to the journal, not through this process."""
    done = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
    return done.returncode, done.stdout[-4000:], done.stderr[-4000:]


def journal_tail(unit, limit=20000):
    """The last entries of a unit's log, streamed into a buffer that never holds more than `limit` bytes."""
    tail = bytearray()
    with subprocess.Popen(['journalctl', f'_SYSTEMD_UNIT={unit}', '-n', '200', '-o', 'cat', '--no-pager'], stdout=subprocess.PIPE) as reader:
        for block in iter(lambda: reader.stdout.read(1 << 16), b''):
            tail += block
            del tail[:-limit]
        reader.wait(timeout=60)
    return tail.decode(errors='replace')


def release_tree(release):
    """Regular files below a release by relative path, and every other entry there, without following links."""
    files, other = set(), set()

    def unreadable(error):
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


def verify_staged_release():
    """The comparator's decoder is the staged backlog release: exactly its pinned inventory plus one dependency link,
    resolving to the bridge release's own dependency directory as the controller requires, every file root-owned with
    its pinned bytes. Checked without controller code."""
    raw = read_bounded(BACKLOG_STAGE / 'ops/runtime.json')
    require(sha(raw) == BACKLOG_INVENTORY_PIN, 'the staged backlog inventory differs from its pin')
    files = json.loads(raw)['files']
    found, other = release_tree(BACKLOG_RELEASE)
    require(found == set(files) and other == {'node_modules'} and (BACKLOG_RELEASE / 'node_modules').is_symlink(),
            'the staged backlog release differs from its inventory')
    try:
        target, parent = (BACKLOG_RELEASE / 'node_modules').resolve(strict=True), (BRIDGE_RELEASE / 'node_modules').resolve(strict=True)
    except OSError:
        raise ValueError('the staged backlog release has no dependency directory') from None
    require(target == parent and target.is_dir(), 'the staged backlog release selects another dependency directory than the bridge release')
    for name, pin in sorted(files.items()):
        require(isinstance(pin, str) and HEX.fullmatch(pin) and sha(read_bounded(BACKLOG_RELEASE / name, 64 << 20)) == pin,
                'a staged release file differs from its pin: ' + name)
    return {'inventorySha256': BACKLOG_INVENTORY_PIN, 'files': len(files), 'dependencies': str(target)}


def node_digest(node):
    """The node binary the writer launchers name: a regular executable file, reached through no link, that only root
    owns and can change, as can every directory above it, with its owner, mode and digest."""
    path = Path(node)
    for item in (path, *path.parents):
        info = item.lstat()
        require(not stat.S_ISLNK(info.st_mode) and not info.st_mode & 0o022 and info.st_uid == ROOT_UID, f'{item} is not root-owned and protected')
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_mode & 0o111, f'{node} is not an executable file')
    digest = hashlib.sha256()
    with path.open('rb') as handle:
        for block in iter(lambda: handle.read(1 << 20), b''):
            digest.update(block)
    return {'sha256': digest.hexdigest(), 'uid': info.st_uid, 'mode': oct(stat.S_IMODE(info.st_mode))}


# The comparator's gate: its ExecStartPre= waits for a shared lock on this root-owned file in its output directory,
# which the tool holds exclusively until it has read the invocation's uid, so even a comparator that fails at once has
# its uid observed first.
GATE = 'gate.lock'
GATE_SECONDS = 120


def watch_uid(unit, command, gate_command, seen, done, release, persist):
    """While the comparison starts: the dynamic uid systemd allocated to its invocation, read while the gate holds it
    before the comparator itself runs, from the unit running exactly this attempt's gate and command; journaled, then
    the gate is released. Without an observation in GATE_SECONDS the comparator is stopped at its gate (proven by its
    command) before the gate opens, so it never runs unobserved."""
    deadline = time.monotonic() + GATE_SECONDS
    try:
        while not done.is_set() and time.monotonic() < deadline:
            with contextlib.suppress(Exception):
                info = show(unit, 'UID', 'InvocationID', 'ExecStart', 'ExecStartPre')
                if (info['UID'].isdigit() and int(info['UID']) in DYNAMIC_UIDS and info['InvocationID'] and
                        exact_command(info['ExecStart'], command) and exact_command(info['ExecStartPre'], gate_command)):
                    seen.update(uid=int(info['UID']), invocation=info['InvocationID'])
                    persist()
                    return
            done.wait(0.05)
        if not done.is_set():
            seen['timedOut'] = True
            with contextlib.suppress(Exception):
                stop_proven([(unit, lambda: owned_command(unit, command, 'comparator'))])
    finally:
        release()


def make_gate(out, group):
    """The comparator's gate file, root's and readable by the service group, created through the output directory's
    descriptor; the open descriptor is returned for the tool's own lock."""
    dirfd = open_dir(out)
    try:
        fd = os.open(GATE, os.O_RDONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o640, dir_fd=dirfd)
        os.fchown(fd, 0, group)
        os.fchmod(fd, 0o640)
        return fd
    finally:
        os.close(dirfd)


def comparator_receipt(out, entry, round_, attempt, uid=None):
    """The comparator's receipt, read through a no-follow descriptor: a regular single-linked file of the dynamic uid
    observed for the comparison's own invocation (never the service user or root), bounded. Its bytes are published unchanged as an immutable
    root-owned copy in the run's receipt directory; the original stays in the output directory, which only root can
    enter."""
    path = out / 'receipt.json'
    names = sorted(item.name for item in out.iterdir())
    if not (path.exists() or path.is_symlink()):
        return None, None, names
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as handle:
        info = os.fstat(handle.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid in DYNAMIC_UIDS and info.st_uid != service_ids()[0] and
                uid is not None and info.st_uid == uid and info.st_size <= 256 << 20, 'unexpected comparator receipt')
        raw = handle.read((256 << 20) + 1)
    digest = write_numbered(entry, f'comparator-{round_}-{attempt}.json', raw)
    try:
        value = json.loads(raw)
    except ValueError:
        value = None
    return value, digest, names


def receipt_extract(result, size=0):
    """What a summary quotes of the comparator's receipt, bounded: the receipt itself is kept once, by digest. A receipt
    over 1 MiB is quoted by its verdicts alone, never serialized again."""
    if not isinstance(result, dict):
        return None
    if size > 1 << 20:
        verdicts = result.get('verdicts') if isinstance(result.get('verdicts'), dict) else {}
        return {'truncated': True, 'bytes': size,
                'verdicts': {key: verdicts.get(key) if isinstance(verdicts.get(key), bool) else None for key in ('requiredIdentical', 'historyIdentical')}}
    quoted = {key: result.get(key) for key in ('schema', 'checkpoint', 'windows', 'error', 'sandbox')}
    verdicts = result.get('verdicts') if isinstance(result.get('verdicts'), dict) else {}
    quoted['verdicts'] = {key: verdicts.get(key) if isinstance(verdicts.get(key), bool) else None for key in ('requiredIdentical', 'historyIdentical')}
    quoted['unexplainedTotal'] = (result.get('unexplained') or {}).get('total') if isinstance(result.get('unexplained'), dict) else None
    quoted['keysScanned'] = (result.get('counts') or {}).get('keysScanned') if isinstance(result.get('counts'), dict) else None
    allowlisted = result.get('allowlisted') if isinstance(result.get('allowlisted'), dict) else {}
    quoted['allowlisted'] = {key: value for key, value in allowlisted.items() if key in ('total', 'byWindow', 'byFamily')}
    data = json.dumps(quoted, sort_keys=True)
    return quoted if len(data) <= 1 << 20 else {'truncated': True, 'verdicts': quoted['verdicts']}


def brief(value, limit=120):
    """A malformed value quoted in a diagnostic, bounded before it is formatted."""
    if isinstance(value, str):
        return repr(value[:limit]) + ('…' if len(value) > limit else '')
    if value is None or isinstance(value, (bool, int, float)):
        return repr(value)[:limit]
    return f'<{type(value).__name__} of {len(value) if hasattr(value, "__len__") else "?"} items>'


def judge(result, entry, round_, argv, pins, windows, before):
    """What the comparator's receipt must say for this run and round: the pinned comparator's complete success schema
    (offline-compare/README.md, "Receipt"). Exactly its inputs, the pinned files and native addon, no error, the
    databases captured at the halt and the copy (the private one opened strictly, the reference aligned at a recorded
    sequence through which it was opened), the checkpoint at the halted height or later with a valid hash (the halted
    hash when equal) that both databases' production readers serve with their core published and no Stats problem, the
    passed windows, nothing unexplained, and both verdicts true and consistent; in the rollback round a height beyond
    the session round's. Every problem is listed; none may remain. A receipt that is valid except for an error after
    which a new copy can succeed (RECOPY_CODES) is marked for a recopy."""
    problems = []
    if not isinstance(result, dict):
        return {'requiredIdentical': None, 'historyIdentical': None, 'privateHeight': None, 'errorCode': None, 'recopy': False,
                'problems': ['the comparator wrote no readable receipt']}
    verdicts = result.get('verdicts') if isinstance(result.get('verdicts'), dict) else {}
    given = dict(zip(argv[3::2], argv[4::2]))
    expected = {'release': given['--release'], 'addon': given['--addon'], 'private': given['--private'], 'reference': given['--reference'],
                'sessionStart': entry['session']['first'], 'sessionEnd': entry['session']['last'], 'out': given['--out'],
                'evidenceEnv': entry['halts'][round_].get('liveEvidenceEnv') or {}}
    for name, first, last, _, _ in windows:
        expected[name + 'Start'], expected[name + 'End'] = first, last
    if result.get('schema') != RECEIPT_SCHEMA:
        problems.append(f'the receipt schema is {brief(result.get("schema"))}')
    if result.get('inputs') != expected:
        problems.append('the receipt does not echo the inputs this run gave the comparator')
    tool = {item.get('path'): item.get('sha256') for item in ((result.get('tool') or {}).get('files') or []) if isinstance(item, dict)}
    if tool != {name: pin for name, pin in pins.items() if name not in (ADDON, COPIER_SCRIPT)}:
        problems.append('the comparator reports other files than the pinned ones')
    addon = result.get('addon') if isinstance(result.get('addon'), dict) else {}
    if addon.get('sha256') != pins[ADDON] or addon.get('native') is not True or addon.get('path') != given['--addon']:
        problems.append('the comparator loaded another addon than the pinned native one')
    error = result.get('error')
    if error is not None:
        code = error.get('code') if isinstance(error, dict) else None
        recopy = (not problems and code in RECOPY_CODES and verdicts == {'historyIdentical': False, 'requiredIdentical': False})
        problems.append('the comparator reported an error: ' + brief(error, 600))
        flag = lambda name: verdicts.get(name) if isinstance(verdicts.get(name), bool) else None
        return {'requiredIdentical': flag('requiredIdentical'), 'historyIdentical': flag('historyIdentical'), 'privateHeight': None,
                'errorCode': code if isinstance(code, str) and len(code) <= 64 else None, 'recopy': recopy, 'problems': problems}
    databases = result.get('databases') if isinstance(result.get('databases'), dict) else {}
    for side in ('private', 'reference'):
        record_ = databases.get(side) if isinstance(databases.get(side), dict) else {}
        manifest = record_.get('manifest') if isinstance(record_.get('manifest'), dict) else {}
        if (manifest.get('sha256'), manifest.get('manifestSequence'), manifest.get('databaseId')) != (
                before[side]['manifestSha256'], str(before[side]['manifestSequence']), DATABASE_ID):
            problems.append(f'the comparator read another {side} database generation than the one captured')
        if record_.get('directory') != expected[side]:
            problems.append(f'the comparator read another {side} directory')
    private, reference_ = databases.get('private') or {}, databases.get('reference') or {}
    aligned = reference_.get('alignedSequence') if isinstance(reference_, dict) else None
    if not isinstance(private, dict) or private.get('open') != {'strict': True}:
        problems.append('the private database was not opened strictly')
    bounds = reference_.get('sequenceBounds') if isinstance(reference_, dict) and isinstance(reference_.get('sequenceBounds'), dict) else {}
    decimal = lambda value: isinstance(value, str) and re.fullmatch(r'[0-9]+', value) is not None
    # The replay floor is the copied MANIFEST's own checkpoint sequence, not a bound the receipt chooses.
    if not (decimal(aligned) and decimal(bounds.get('checkpoint')) and decimal(bounds.get('last')) and
            bounds['checkpoint'] == str(before['reference']['manifestSequence']) and
            int(bounds['checkpoint']) <= int(aligned) <= int(bounds['last']) and
            reference_.get('open') == {'allowIncompleteTail': True, 'throughSequence': aligned}):
        problems.append('the reference was not aligned at a sequence within its replayable bounds and opened through it')
    if databases.get('sameDatabaseId') is not True:
        problems.append('the databases are not reported as one database')
    checkpoint = result.get('checkpoint') if isinstance(result.get('checkpoint'), dict) else {}
    height, digest, halted = checkpoint.get('height'), checkpoint.get('hash'), entry['halts'][round_]
    if (type(height) is not int or not isinstance(digest, str) or not BLOCK_HASH.fullmatch(digest) or height < halted['privateIndexed'] or
            height == halted['privateIndexed'] and digest != halted['privateHash']):
        problems.append(f'the private checkpoint {brief(height)} {brief(digest)} is not the halted one or later with a valid hash')
    if type(checkpoint.get('timestamp')) is not int or checkpoint.get('chainIdentityEqual') is not True:
        problems.append('the checkpoint lacks its block time or an equal chain identity')
    states = checkpoint.get('statsState') if isinstance(checkpoint.get('statsState'), dict) else {}
    for side in ('private', 'reference'):
        found = states.get(side) if isinstance(states.get(side), dict) else {}
        capabilities = found.get('capabilities') if isinstance(found.get('capabilities'), dict) else {}
        if found.get('problems') != [] or capabilities.get('coreViewsReady') is not True or capabilities.get('indexedBlock') != height or \
                capabilities.get('indexedBlockHash') != digest or capabilities.get('mode') != 'canonical-stats-history':
            problems.append(f'the {side} database does not serve its published core at the checkpoint without a Stats problem')
    if round_ == 'rollback' and (type(height) is not int or height <= entry['offlinePassed']['session']['privateHeight']):
        problems.append('the bridge release did not continue to a new height after the session round')
    found = sorted((w.get('name'), w.get('firstBlock'), w.get('lastBlock'), w.get('exact')) for w in (result.get('windows') or []) if isinstance(w, dict))
    if found != sorted([('session', entry['session']['first'], entry['session']['last'], True), *((n, f, l, False) for n, f, l, _, _ in windows)]):
        problems.append('the comparator used other windows than the ones passed')
    report = result.get('unexplained') if isinstance(result.get('unexplained'), dict) else {}
    unexplained = report.get('total')
    if unexplained != 0 or type(unexplained) is not int:
        problems.append(f'the comparator reports {brief(unexplained)} unexplained differences')
    if report.get('details') != []:
        problems.append('the comparator reports unexplained details, or none at all')
    # Evidence that it scanned both databases and compared history, not only a verdict.
    counts = result.get('counts') if isinstance(result.get('counts'), dict) else {}
    evidence = result.get('requiredIdenticalEvidence') if isinstance(result.get('requiredIdenticalEvidence'), dict) else {}
    groups = evidence.get('historyGroups') if isinstance(evidence.get('historyGroups'), dict) else {}
    if type(counts.get('keysScanned')) is not int or counts['keysScanned'] <= 0 or len(groups) != len(HISTORY_GROUPS) or \
            any(name not in groups for name in HISTORY_GROUPS):
        problems.append('the comparator reports no scan of the databases or not exactly the history groups')
    for name in HISTORY_GROUPS:
        counter = groups.get(name)
        fields = ('private', 'reference', 'identicalBytes', 'encodingOnly', 'allowlisted', 'unexplained', 'onlyPrivate', 'onlyReference')
        if not (isinstance(counter, dict) and all(type(counter.get(field)) is int and counter[field] >= 0 for field in fields) and
                counter['unexplained'] == counter['onlyPrivate'] == counter['onlyReference'] == 0 and counter['private'] == counter['reference'] and
                counter['identicalBytes'] + counter['encodingOnly'] + counter['allowlisted'] == counter['private'] and
                (counter['allowlisted'] == 0 or name == 'chainState')):
            problems.append(f'the comparator reports differences in the history group {name}')
    for name in ('requiredIdentical', 'historyIdentical'):
        if verdicts.get(name) is not True:
            problems.append(f'{name} is not true')
    if verdicts.get('requiredIdentical') is not (unexplained == 0) or (verdicts.get('historyIdentical') is True and verdicts.get('requiredIdentical') is not True):
        problems.append('the verdicts contradict the unexplained count')
    flag = lambda name: verdicts.get(name) if isinstance(verdicts.get(name), bool) else None
    return {'requiredIdentical': flag('requiredIdentical'), 'historyIdentical': flag('historyIdentical'),
            'privateHeight': height if type(height) is int else None, 'errorCode': None, 'recopy': False, 'problems': problems}


def current_halt(halted):
    """A halt this revision recorded: with the live writer's evidence entries. An earlier revision's is only cleaned up."""
    require(halted is None or isinstance(halted.get('liveEvidenceEnv'), dict), 'this halt was recorded by an earlier revision without the '
            'evidence entries; clean the run up and start a new one')


def offline_compare():
    """Run the pinned comparator on the sealed private database and this round's sealed reference: as its own dynamic
    user in the service group in a transient unit with no network and no socket, no signals or tracing of other
    processes and other users' processes invisible, read-only views of both databases, the live database hidden,
    write access to its own sticky output directory only, the writer's memory, CPU and IO limits and a runtime cap. Node
    is the binary the launchers name, unchanged since the run began, and the decoder is the staged backlog release. Both
    databases must still hold exactly the bytes captured at the halt and the copy, before and after. The summary binds
    the run, the invocations, both databases and the comparator's own receipt; it passes only with exit 0 and a receipt
    of the complete success schema (judge). Each attempt's summary is immutable and written before the journal records
    the outcome; a passing one is then published as offline-compare.json (offline-compare-rollback.json)."""
    entry = active_entry('halted', 'rollback-halted')
    require(entry['schema'] == SCHEMA, 'this run was started by an earlier tool; clean it up')
    round_ = 'rollback' if entry['phase'] == 'rollback-halted' else 'session'
    halted = (entry.get('halts') or {}).get(round_)
    require(clean_halt(halted), 'this round did not halt cleanly; run cleanup')
    current_halt(halted)
    controller_idle()
    settle_offline(entry)
    require(round_ not in (entry.get('offlinePassed') or {}), 'this round has already passed its offline comparison')
    copy = entry.get('reference')
    require(copy is not None and copy['round'] == round_ and copy['state'] == 'copied', "copy this round's reference first: run reference")
    for unit in (UNIT, ROLLBACK_UNIT, entry['copier'], copy['copier']):
        require(state(unit) in IDLE, f'{unit} is running')
    windows = expected_windows(entry, round_)
    available = memory()
    ensure_tools(entry)
    open_receipts(entry)
    release = verify_staged_release()
    node = node_digest(entry['node'])
    require(node['sha256'] == (entry.get('nodeFile') or {}).get('sha256'), f'{entry["node"]} changed since the run began')
    clone, reference_live = Path(entry['clone']), Path(copy['path'])
    before = {'private': database_digest(clone, entry['live']), 'reference': database_digest(reference_live, copy['live'], exact=True)}
    require(before['private'] == halted['private'] and before['reference'] == copy['digest'],
            'a database changed since it was captured at the halt and the copy')
    previous = entry.get('offline')
    attempt = previous['attempt'] + 1 if previous is not None and previous['round'] == round_ else 1
    out = out_dir(entry['run'], round_, attempt)
    argv = comparator_argv(entry, round_, attempt, windows)
    verify_service_entry()
    command = comparison_command(argv)
    offline = {'round': round_, 'attempt': attempt, 'unit': compare_unit(entry['run'], round_, attempt), 'out': str(out),
               'windows': windows, 'command': ' '.join(command), 'state': 'running', 'startedAt': time.time()}
    entry['offline'] = offline
    write_journal(entry)  # before the output directory or the comparator exists
    out.mkdir(mode=0o700)
    offline['outIdentity'] = identity(out)
    entry.setdefault('retainedOutputs', {})[out.name] = offline['outIdentity']
    write_journal(entry)
    # Sticky and writable by the service group only: the comparator (a dynamic user in that group) creates its receipt,
    # and no other member can rename, replace or remove a file it does not own.
    _, group = service_ids()
    # The gate is created and locked while only root can enter the directory, so nobody holds it first.
    gate = make_gate(out, group)
    fcntl.flock(gate, fcntl.LOCK_EX)
    os.chown(out, 0, group)
    os.chmod(out, 0o1770)
    gate_command = f'{EMPTY_ENV} /usr/bin/flock -s {out / GATE} /bin/true'
    properties = comparator_properties({'ReadWritePaths': str(out), 'ReadOnlyPaths': f'{clone} {reference_live}', 'InaccessiblePaths': str(DB),
                                        'ExecStartPre': gate_command})
    seen, done = {}, threading.Event()

    def persist():
        offline.update(uid=seen['uid'], invocation=seen['invocation'])
        write_journal(entry)  # before the gate opens
    watcher = threading.Thread(target=watch_uid, args=(offline['unit'], offline['command'], gate_command, seen, done,
                                                       lambda: fcntl.flock(gate, fcntl.LOCK_UN), persist), daemon=True)
    watcher.start()
    try:
        code, stdout, stderr = run_status('systemd-run', '--quiet', '--wait', '--collect', f'--unit={offline["unit"]}',
                                          '--expand-environment=no', *(f'--property={k}={v}' for k, v in properties.items()), *command, timeout=OFFLINE_SECONDS + 300)
    finally:
        done.set()
        watcher.join(STOP_TIMEOUT + 120)  # its last systemctl call, or its stop, ends within that
        if not watcher.is_alive():
            os.close(gate)
        lock_output(offline)
    require(not watcher.is_alive(), f'the watcher of {offline["unit"]} did not finish; review it by hand')
    require(state(offline['unit']) in IDLE, f'{offline["unit"]} is still running')
    log = journal_tail(offline['unit'])
    after = {'private': database_digest(clone, entry['live']), 'reference': database_digest(reference_live, copy['live'], exact=True)}
    result, digest, names = comparator_receipt(out, entry, round_, attempt, offline.get('uid'))
    copied = run_dir(entry) / f'comparator-{round_}-{attempt}.json'
    receipt_size = copied.stat().st_size if digest is not None else 0
    verdict = judge(result, entry, round_, argv, entry['tools']['files'], windows, before)
    if after != before:
        verdict['problems'].append('a database changed while the comparator ran')
        verdict['recopy'] = False
    if names != sorted([GATE, 'receipt.json']):
        verdict['problems'].append(f'the comparator output directory holds {names}')
        verdict['recopy'] = False
    # Diagnostics stay bounded whatever the receipt holds: at most 64 problems of at most 600 characters each.
    verdict['problems'] = [str(problem)[:600] for problem in verdict['problems'][:64]] + \
        ([f'{len(verdict["problems"]) - 64} more problems'] if len(verdict['problems']) > 64 else [])
    passed = code == 0 and verdict['requiredIdentical'] is True and verdict['historyIdentical'] is True and not verdict['problems']
    halt_receipt = read_bounded(run_dir(entry) / ('halt-rollback.json' if round_ == 'rollback' else 'halt.json'), 64 << 20)
    require(sha(halt_receipt) == halted['receiptSha256'] and sha(json.dumps(json.loads(halt_receipt)['failures']).encode()) == halted['failuresSha256'],
            'the halt receipt changed since the halt; review it by hand')
    summary = {'run': entry['run'], 'round': round_, 'attempt': attempt, 'passed': passed, 'requiredIdentical': verdict['requiredIdentical'],
               'historyIdentical': verdict['historyIdentical'], 'windows': windows, 'problems': verdict['problems'], 'errorCode': verdict['errorCode'],
               'recopy': {'code': verdict['errorCode'], 'digest': copy['digest']['sha256'], 'identity': copy['live'],
                          'copiedAt': copy['copiedAt']} if verdict['recopy'] and code == 2 else None,
               'failureLines': {'count': halted['failureCount'], 'sha256': halted['failuresSha256'],
                                'receipt': 'halt-rollback.json' if round_ == 'rollback' else 'halt.json'}, 'exit': code, 'systemdRun': {'stdout': stdout, 'stderr': stderr}, 'log': log,
               'session': entry['session'], 'privateHeight': verdict['privateHeight'], 'halted': halted, 'sessionHalt': entry['halts'].get('session'),
               'invocations': {'session': entry.get('invocation'), 'rollback': (entry.get('rollback') or {}).get('invocation'),
                               'live': halted['liveInvocation']},
               'databases': {'before': before, 'after': after}, 'reference': {k: copy.get(k) for k in ('round', 'report', 'verified', 'digest')},
               'comparator': {'unit': offline['unit'], 'command': command, 'properties': properties, 'pins': entry['tools']['files'],
                              'out': str(out), 'receiptSha256': digest, 'receiptCopy': f'comparator-{round_}-{attempt}.json',
                              'receipt': receipt_extract(result, receipt_size)},
               'node': node, 'release': release, 'memoryAvailable': available, 'tool': tool_digest()}
    name = summary_name(round_, attempt)
    raw = (json.dumps(summary, sort_keys=True) + '\n').encode()
    require(len(raw) <= RECEIPT_LIMIT, f'{name} would exceed {RECEIPT_LIMIT} bytes')
    conclude(entry, summary, write_numbered(entry, name, raw))
    require(passed, f'the offline comparison did not pass (exit {code}): ' + '; '.join(verdict['problems'] or ['the comparator failed']) + f'; see {name}')
    return summary


# --- rollback -----------------------------------------------------------------------------------------------------

def session_pass(entry):
    """The session round's pass, proven from durable records before anything is unsealed: the journal's pass and its
    last comparison are the same attempt, recorded as passed with the same receipt and summary digests, the immutable
    summary has that digest and says it passed for this run, round and attempt at that height with that receipt, and
    the comparator receipt's root-owned copy has that digest."""
    passed = (entry.get('offlinePassed') or {}).get('session')
    require(passed is not None, 'the session round has not passed its offline comparison; do not roll back')
    offline = entry.get('offline') or {}
    require(offline.get('round') == 'session' and offline.get('attempt') == passed['attempt'] and offline.get('state') == 'passed' and
            offline.get('receiptSha256') == passed['receiptSha256'] and offline.get('summarySha256') == passed['summarySha256'],
            'the recorded pass is not the last comparison of the session round; review it by hand')
    raw = read_bounded(run_dir(entry) / summary_name('session', passed['attempt']), 64 << 20)
    summary = json.loads(raw)
    require(sha(raw) == passed['summarySha256'] and summary.get('passed') is True and summary.get('run') == entry['run'] and
            summary.get('round') == 'session' and summary.get('attempt') == passed['attempt'] and
            summary.get('privateHeight') == passed['privateHeight'] and (summary.get('comparator') or {}).get('receiptSha256') == passed['receiptSha256'],
            'the passing summary does not match the recorded pass; review it by hand')
    # The database, session and invocations the pass was about are the ones the clone must still hold and the run recorded.
    require(((summary.get('databases') or {}).get('before') or {}).get('private') == entry['halts']['session']['private'] and
            summary.get('session') == entry['session'] and (summary.get('invocations') or {}).get('session') == entry['invocation'] and
            (summary.get('invocations') or {}).get('live') == entry['halts']['session']['liveInvocation'],
            'the passing summary is about another database, session or invocation; review it by hand')
    copy = read_bounded(run_dir(entry) / f'comparator-session-{passed["attempt"]}.json', 256 << 20)
    require(sha(copy) == passed['receiptSha256'], "the comparator receipt's copy does not match the recorded pass; review it by hand")
    return {**passed, 'summary': summary_name('session', passed['attempt'])}



def rollback(hooks=None):
    """Restart the same session-written clone under the installed bridge-history selection, after the session round
    passed its offline comparison: the files start_canary() would write today for the installed runtime, generated by
    the installed controller's own code from the installed drop-ins, then checked against a root-owned copy of exactly
    those drop-ins, which the unit binds read-only over its drop-in directory; the same private ports, loopback
    listeners and limits. The clone must still hold the bytes the session round compared. Journaled first, like
    start."""
    interpreter = interpreter_report() if hooks is not None else {}
    pinned_hooks(interpreter, hooks)  # before any rollback writes
    entry = active_entry('halted')
    require(entry['schema'] == SCHEMA, 'this run was started by an earlier tool; clean it up')
    require(entry.get('rollback') is None, 'this run has already been rolled back')
    # Both rounds in one boot: cleanup judges the run's volatile files by its recorded boot.
    require(same_boot(entry), 'the run began in another boot; clean it up and start a new run')
    require('rollback' in WINDOW_OPTIONS, "the comparator takes no option yet for the rolled-back writer's startup backfill; "
            'the rollback round could not be compared, so the clone is not restarted')
    passed = session_pass(entry)
    offline = entry['offline']
    current_halt(entry['halts']['session'])
    require(type(offline.get('uid')) is int, "the passing comparison was recorded by an earlier revision without the comparator's "
            'observed uid; clean the run up and start a new one')
    copy = entry.get('reference')
    require(copy is None or copy['state'] == 'copied', 'a reference copy is incomplete; run reference or cleanup')
    pin = entry['pin']
    with diagnosed():
        require(campaign_pin() == pin, 'the selected campaign changed during the rehearsal')
    controller_idle()
    with diagnosed():
        h.checked_host()
        installed = h.verified_runtime()
    require(installed is h.BRIDGE_RUNTIME, f'installed selection is {installed.drop_name}, not the bridge layer')
    live_pid = h.worker_identity(h.LIVE, h.DB)
    for unit in (entry['copier'], (copy or {}).get('copier'), offline['unit']):
        require(unit is None or state(unit) in IDLE, f'{unit} is running')
    require(owned_unit(entry)['ActiveState'] in IDLE, 'the backlog writer is still running')
    base, drops = unit_files(ROLLBACK_UNIT)
    require(not base.exists() and not drops.exists() and not ROLLBACK_VIEW.exists(), 'rollback unit or view files exist; run cleanup')
    loaded = show(ROLLBACK_UNIT, 'LoadState', 'ActiveState')
    require(loaded['LoadState'] in ('not-found', '') and loaded['ActiveState'] in IDLE, f'{ROLLBACK_UNIT} is still loaded; run cleanup')
    ports_free()
    available = memory()
    ensure_tools(entry)  # the pinned helpers the rollback round's comparison will run, rechecked
    stage = c.pinpath(pin)
    used, free = database_bytes(h.DB), shutil.disk_usage(stage).free
    require(free > used, f'too little space for the rolled-back writer to grow: {free} free')
    clone = clone_path(pin)
    require(identity(clone.parent) == entry['scratch'], 'the clone directory changed')
    verify_clone(pin, entry['live'])
    require(database_digest(clone, entry['live']) == entry['halts']['session']['private'], 'the clone changed since the session round was compared')
    files = private_files(pin, h.BRIDGE_RUNTIME, ROLLBACK_UNIT, ROLLBACK_VIEW, hooks)  # from the installed drop-ins themselves
    command = launch_command(files, ROLLBACK_UNIT)
    if hooks is not None:
        check_live_settings(live_pid, command)
    require(launcher_node(command, BRIDGE_RELEASE) == entry.get('node'), 'the bridge launcher names another node binary than the backlog launcher')
    record = {'unit': ROLLBACK_UNIT, 'view': str(ROLLBACK_VIEW), 'files': {str(path): sha(data) for path, data in files.items()},
              'launcher': command, 'livePid': live_pid, 'startedAt': time.time(), 'boot': boot_id(), 'sessionPass': passed}
    entry.update(phase='rollback-unit', rollback=record)
    write_journal(entry)  # before anything exists, so cleanup knows exactly what it may remove
    try:
        make_view(entry, ROLLBACK_VIEW, record, staged=False)
        with pointed_at(ROLLBACK_VIEW):
            require(h.verified_runtime() is h.BRIDGE_RUNTIME and private_files(pin, h.BRIDGE_RUNTIME, ROLLBACK_UNIT, ROLLBACK_VIEW, hooks) == files,
                    'the installed drop-ins changed since the rollback files were generated')
        install_unit(entry, files, ROLLBACK_UNIT, record)
        run('systemctl', 'daemon-reload')
        run('systemd-analyze', 'verify', ROLLBACK_UNIT)
        with pointed_at(ROLLBACK_VIEW):
            effective = verify_effective(pin, files, ROLLBACK_UNIT, ROLLBACK_VIEW, h.BRIDGE_RUNTIME, hooks, interpreter)
        verify_clone(pin, entry['live'])
        require(identity(ROLLBACK_VIEW) == record['viewIdentity'] and view_inventory(ROLLBACK_VIEW) == record['viewFiles'],
                'the installed view changed')
        # Immediately before the clone is handed back and started: the same compared bytes, run by the same node binary.
        require(database_digest(clone, entry['live']) == entry['halts']['session']['private'], 'the clone changed since the session round was compared')
        require(node_digest(entry['node'])['sha256'] == entry['nodeFile']['sha256'], f'{entry["node"]} changed since the run began')
        unseal(clone, entry['live'])
        record['unsealed'] = True
        entry['phase'] = 'rollback-starting'
        record.update(startRequestedAt=time.time(), startCursor=journal_cursor())
        write_journal(entry)
        guard = LiveGuard(ROLLBACK_UNIT)
        if hooks is not None:
            pinned_hooks(interpreter_report(), hooks)
        start_monitored(ROLLBACK_UNIT, guard, entry, record)
        require(record.get('invocation') == show(ROLLBACK_UNIT, 'InvocationID')['InvocationID'], f'{ROLLBACK_UNIT} runs another invocation than it started')
        pid, sockets = private_identity(clone, ROLLBACK_UNIT, ROLLBACK_VIEW, release=BRIDGE_RELEASE, guard=guard)
        programs_unchanged(effective['admittedProductionPreflights'], pid)  # systemd has run them: still the files read
        installed_as_written(files, ROLLBACK_UNIT)  # and the unit files are still the bytes the admission describes
        started = show(ROLLBACK_UNIT, 'InvocationID', 'MainPID', 'ActiveEnterTimestamp')
        require(started['MainPID'] == str(pid) and started['InvocationID'] == record['invocation'],
                'the rolled-back writer changed during its identity check')
        record.update(pid=pid, runningAt=time.time(), startupBound=startup_evidence(ROLLBACK_UNIT, record['invocation'], pid, guard=guard))
        result = receipt(entry, 'rollback.json', {'run': entry['run'], 'installedSelection': installed.drop_name, 'unit': ROLLBACK_UNIT,
                                                  'files': record['files'], 'viewFiles': record['viewFiles'], 'launcher': command,
                                                  'effective': effective, 'pid': pid, 'listeners': sockets, 'invocation': record['invocation'],
                                                  'activeEnterTimestamp': started['ActiveEnterTimestamp'], 'livePid': live_pid,
                                                  'memoryAvailable': available, 'freeBytes': free, 'clone': str(clone),
                                                  'startupBound': record['startupBound'], 'sessionHalt': entry['halts']['session'],
                                                  'sessionOffline': passed})
        entry['phase'] = 'rollback-running'
        write_journal(entry)
    except BaseException as error:
        record['error'] = f'{type(error).__name__}: {error}'[:2000]
        entry['phase'] = 'rollback-failed'
        with contextlib.suppress(Exception):
            write_journal(entry)
        compensate(entry, error, lambda: stop_proven([(ROLLBACK_UNIT, lambda: owned_rollback(entry))]))
        raise
    return result


# --- cleanup ------------------------------------------------------------------------------------------------------

def unit_temporaries(unit, known):
    """This run's temporaries of a unit's files that an interrupted write left: in its drop-in directory, and for the
    fragment directly in the unit directory."""
    base, drops = unit_files(unit)
    names = {Path(p).name for p in known if Path(p).parent == drops}
    found = [UNIT_DIR / name for name in sorted(os.listdir(UNIT_DIR)) if temporary_of(name, {base.name})]
    if drops.is_dir() and not drops.is_symlink():
        found += [drops / name for name in sorted(os.listdir(drops)) if temporary_of(name, names)]
    return found


def recorded_files(unit, known, complete=False):
    """A rehearsal unit's files, each proven to have the bytes the journal recorded (every recorded one present when
    `complete`), and this run's temporaries of those files that an interrupted write left, as regular root-owned
    files."""
    base, drops = unit_files(unit)
    require(not drops.is_symlink() and (not drops.exists() or drops.is_dir()), f'unexpected {drops}')
    stray = set(unit_temporaries(unit, known))
    present = ([base] if base.exists() or base.is_symlink() else []) + (sorted(drops.iterdir()) if drops.is_dir() else [])
    present += sorted(path for path in stray if path.parent == UNIT_DIR)
    for path in present:
        root_owned(path)
        require(not mounts_at_or_below(path), f'{path} is a mount; review it by hand')
        if path in stray:
            info = path.lstat()
            require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid(), f'unexpected rehearsal unit file {path}; review it by hand')
            continue
        require(known.get(str(path)) == sha(path.read_bytes()), f'unknown or changed rehearsal unit file {path}; review it by hand')
    require(not complete or {str(p) for p in present} >= set(known), f'recorded {unit} files are missing; review them by hand')
    return present


def recorded_unit_files(entry):
    """The backlog unit's files, each proven to have the bytes the journal recorded."""
    return recorded_files(UNIT, entry['files'] if entry else {})


def boot_id():
    return BOOT_ID.read_text().strip()


def same_boot(holder):
    """Whether the volatile files a record describes (under /run) can still exist: recorded in this boot."""
    return (holder or {}).get('boot') == boot_id()


def installed(holder):
    """Whether a unit's files were all installed in this boot (so all of them must still be present)."""
    return bool((holder or {}).get('unitInstalled')) and same_boot(holder)


def drops_owned(entry, unit, holder):
    """Whether a unit's drop-in directory is this run's to remove: never a link or a mount, and the identity this run
    recorded; or, created and lost before that identity was recorded (pending), empty. Anything else is left."""
    _, drops = unit_files(unit)
    if not (drops.exists() or drops.is_symlink()):
        return False
    require(not drops.is_symlink() and drops.is_dir() and not os.path.ismount(drops) and not mounts_at_or_below(drops),
            f'{drops} is not a directory this tool created; review it by hand')
    root_owned(drops)
    if holder is None:
        return False
    if 'dropsIdentity' in holder:
        require(identity(drops) == holder['dropsIdentity'], f'{drops} is not the drop-in directory this run created; review it by hand')
        return True
    return False  # without a recorded inode nothing proves it this run's: it is preserved and reported


def remove_unit_files(unit, known, drops_identity, take_dir):
    """The unit's fragment, this run's temporaries and (when this run's) its drop-in directory, removed through no-follow
    descriptors, each file's bytes proven again just before its unlink."""
    base, drops = unit_files(unit)
    removed = []
    stray = {path.name for path in unit_temporaries(unit, known) if path.parent == UNIT_DIR}
    parent = open_dir(UNIT_DIR)
    try:
        for name in (base.name, *sorted(stray)):
            removed += unlink_proven(parent, name, UNIT_DIR, known, {base.name})
        if take_dir:
            folder = open_dir(drops.name, dir_fd=parent)
            try:
                info = os.fstat(folder)
                require(drops_identity is None or [info.st_dev, info.st_ino] == drops_identity, f'{drops} changed; review it by hand')
                names = {Path(p).name for p in known if Path(p).parent == drops}
                for name in sorted(os.listdir(folder)):
                    removed += unlink_proven(folder, name, drops, known, names)
            finally:
                os.close(folder)
            info = os.stat(drops.name, dir_fd=parent, follow_symlinks=False)
            require(drops_identity is None or [info.st_dev, info.st_ino] == drops_identity, f'{drops} changed; review it by hand')
            os.rmdir(drops.name, dir_fd=parent)
    finally:
        os.close(parent)
    return removed


def unlink_proven(folder, name, where, known, names):
    """One regular root-owned file of a unit, with its recorded bytes or as this run's temporary of one of `names`,
    unlinked relative to its directory's descriptor."""
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
    except FileNotFoundError:
        return []
    with os.fdopen(fd, 'rb') as handle:
        info = os.fstat(handle.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid(), f'unexpected rehearsal unit file {where / name}; review it by hand')
        path = str(where / name)
        require(temporary_of(name, names) is not None or known.get(path) == sha(handle.read()),
                f'unknown or changed rehearsal unit file {path}; review it by hand')
    os.unlink(name, dir_fd=folder)
    return [path]


def recorded_view(entry, view=None, rollback=False, complete=False):
    """True if the view exists and is the one this run created, holding only files it copied with their recorded
    digests: exactly those once its inventory was recorded (a subset only after cleanup began), or, if interrupted while
    filling, a subset of its planned files with their planned digests; besides them only this run's own temporaries of
    those names. Refuse anything else. The backlog unit's view is journaled in
    the run itself, the rollback view in its record."""
    view = VIEW if view is None else view
    holder = (entry or {}).get('rollback') if rollback else entry
    if not view.exists() and not view.is_symlink():
        # A completed view lives under /run: before cleanup began it must still exist unless the host rebooted since.
        require(not complete or holder is None or holder.get('viewFiles') is None or not same_boot(holder),
                f'{view} is missing although this run recorded it; review it by hand')
        return False
    require(holder is not None and not os.path.ismount(view) and not mounts_at_or_below(view), f'{view} is not a view this tool recorded; review it by hand')
    root_owned(view)
    if 'viewIdentity' not in holder:
        return False  # created and lost before its inode was journaled, or not this run's: preserved and reported
    require(identity(view) == holder['viewIdentity'], f'{view} is not the view this tool created')
    recorded, planned = holder.get('viewFiles'), holder.get('viewPlanned')
    expected = recorded if recorded is not None else planned
    names = set(expected) if expected is not None else {Path(p).name for p in holder['files']}
    files, _ = flat_inventory(view, names)  # with this run's own temporaries of those names, which are removed too
    if recorded is not None:
        require(files == recorded if complete else all(recorded[name] == digest for name, digest in files.items()),
                f'{view} holds other files than this tool copied; review it by hand')
    else:
        require(expected is None or all(expected[name] == digest for name, digest in files.items()),
                f'{view} holds other files than this tool planned; review it by hand')
    return True


def recorded_tools(entry, complete=False):
    """True if the helper directory exists and is the one this run created, holding only helpers with their pinned
    digests: exactly those once they were recorded (a subset only after cleanup began), or, if interrupted while
    copying, a subset of the planned ones with their planned digests and this run's temporaries. Refuse anything else."""
    folder, record = tools_dir(entry['run']), entry.get('tools')
    if not folder.exists() and not folder.is_symlink():
        require(not complete or (record or {}).get('files') is None, f'{folder} is missing although this run recorded it; review it by hand')
        return False
    require(record is not None and not os.path.ismount(folder), f'{folder} is not a helper directory this tool recorded; review it by hand')
    root_owned(folder)
    if 'identity' in record:
        require(identity(folder) == record['identity'], f'{folder} is not the helper directory this tool created')
    pins = record.get('files') or record.get('planned')
    require(pins is not None, f'{folder} was created without a recorded plan; review it by hand')
    files, _ = helpers_inventory(folder, set(pins))  # with this run's own temporaries of those names
    if record.get('files') is not None:
        require(files == pins if complete else all(pins[name] == digest for name, digest in files.items()),
                f'{folder} holds other files than this tool copied; review it by hand')
    else:
        require(all(pins[name] == digest for name, digest in files.items()), f'{folder} holds other files than this tool planned; review it by hand')
    return True


def remove_helpers(entry):
    """The proven helper layout, removed flat: each known subdirectory's files, then the top level, with any
    interrupted temporaries of this run."""
    folder = tools_dir(entry['run'])
    allowed = set(entry['tools'].get('files') or entry['tools'].get('planned') or {})
    for sub in HELPER_FOLDERS:
        path = folder / sub
        if path.exists() or path.is_symlink():
            require(stat.S_ISDIR(path.lstat().st_mode), f'unexpected helper entry {path}; review it by hand')
            remove_flat(path, {name.split('/', 1)[1] for name in allowed if name.startswith(sub + '/')})
    remove_flat(folder, {name for name in allowed if '/' not in name}, entry['tools'].get('identity'))


ABSENT = ['unit files', 'views', 'loaded units', 'transient units', 'private clones', 'journal', 'receipt resources', 'receipt directories']
RETAINED_RECEIPT = re.compile(r'(observations\.jsonl|(?:check|start|pause|resume|compare|rollback|cleanup|'
                              r'(?:halt|reference|offline-compare)(?:-rollback)?)\.json)')
NUMBERED = re.compile(r'(?:comparator|offline-compare)-((?:session|rollback)-[1-9][0-9]*)\.json')
OUTPUT_NAME = re.compile(r'offline-(?:session|rollback)-[1-9][0-9]*')


def valid_outputs(outputs):
    return isinstance(outputs, dict) and all(isinstance(name, str) and OUTPUT_NAME.fullmatch(name)
                                              and identities(outputs, (name,)) for name in outputs)


def valid_numbered(receipts, outputs):
    return isinstance(receipts, dict) and all(isinstance(name, str) and (match := NUMBERED.fullmatch(name))
                                              and 'offline-' + match[1] in outputs and isinstance(digest, str) and HEX.fullmatch(digest)
                                              for name, digest in receipts.items())


def write_numbered(entry, name, data):
    """Record the producing attempt's digest before publishing, even if the comparison never reaches its summary."""
    path = run_dir(entry) / name
    current = entry['offline']
    require(name in (f'comparator-{current["round"]}-{current["attempt"]}.json', summary_name(current['round'], current['attempt']))
            and not path_present(path) and name not in entry.get('retainedReceipts', {}), f'unexpected existing numbered receipt {path}')
    digest = sha(data)
    entry.setdefault('retainedReceipts', {})[name] = digest
    write_journal(entry)
    atomic(path, data, 0o640, exclusive=True)
    if OWNER['token'] is not None:
        WRITTEN_RECEIPTS[name] = digest
    return digest


def numbered_problems(folder, recorded):
    """Only the numbered files for which this run's producers recorded exactly these bytes."""
    expected = dict(recorded)
    unexplained = []
    for item in sorted(folder.iterdir()):
        if not NUMBERED.fullmatch(item.name):
            continue
        digest = expected.pop(item.name, None)
        if digest is not None and stat.S_ISREG(item.lstat().st_mode):
            root_owned(item)
            fd = os.open(item, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
            with os.fdopen(fd, 'rb') as handle:
                info = os.fstat(fd)
                if (stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= 256 << 20
                        and hashlib.file_digest(handle, 'sha256').hexdigest() == digest):
                    continue
        unexplained.append(str(item))
    return unexplained + [f'{folder / name} was recorded but is missing' for name in sorted(expected)]


def receipt_folder_state(folder):
    root_owned(folder)
    info = folder.lstat()
    before = [info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)]
    require(stat.S_ISDIR(info.st_mode) and captured(before), f'{folder} is not a protected receipt directory')
    return {'path': str(folder), 'identity': [info.st_dev, info.st_ino], 'before': before}


def legacy_record(folder):
    """The complete content of the one retained run of the earlier tool: its directory and every entry in it. The
    owner approves its digest (--legacy-run-sha256) after reading it; nothing here is followed or changed."""
    root_owned(folder)
    info = folder.lstat()
    require(stat.S_ISDIR(info.st_mode), f'{folder} is not a directory')
    rows = []
    for item in sorted(folder.iterdir()):
        found = item.lstat()
        row = {'name': item.name, 'owner': [found.st_uid, found.st_gid], 'mode': stat.S_IMODE(found.st_mode)}
        if stat.S_ISREG(found.st_mode):
            data = read_bounded(item, RECEIPT_LIMIT)
            require(found.st_nlink == 1 and len(data) == found.st_size, f'{item} changed while it was read, or has other links')
            row.update(type='file', bytes=len(data), sha256=sha(data))
        else:
            row['type'] = 'directory' if stat.S_ISDIR(found.st_mode) else 'other'
        rows.append(row)
    return {'run': folder.name, 'path': str(folder), 'identity': [info.st_dev, info.st_ino], 'owner': [info.st_uid, info.st_gid],
            'mode': stat.S_IMODE(info.st_mode), 'entries': rows}


def legacy_digest(record):
    return sha(json.dumps(record, sort_keys=True, separators=(',', ':')).encode())


def legacy_problems(record):
    """Why the retained run is not the completed closure the earlier tool wrote, with nothing but receipts left. What else
    that run made (its unit, view and clone) is absent by the same inventories as any other run's."""
    problems = []
    other = sorted(row['name'] for row in record['entries'] if row['type'] != 'file' or not RETAINED_RECEIPT.fullmatch(row['name']))
    if other:
        problems.append(f'it holds more than receipts: {other}')
    if record['owner'][0] != ROOT_UID or record['mode'] & 0o022 or record['owner'][1] == service_ids()[1] or record['mode'] == OPENED_MODE:
        problems.append('its directory is not root\'s alone, or was left open to the service group')
    try:
        closed = json.loads(read_bounded(Path(record['path']) / 'cleanup.json', RECEIPT_LIMIT))
        require(isinstance(closed, dict) and set(closed) == LEGACY_CLOSURE, 'its closure has other fields than the earlier tool wrote')
        require(closed['unexplained'] == [], 'its closure records something unexplained')
    except (OSError, ValueError) as error:
        problems.append(f'cleanup.json: {error}')
    return problems


def legacy_admission(folder):
    """The legacy run's record, its digest, and why it is not admitted (None when it is the owner-approved one)."""
    record_ = legacy_record(folder)
    digest = legacy_digest(record_)
    problems = legacy_problems(record_)
    if problems:
        refused = 'it cannot be admitted by digest: ' + '; '.join(problems) + '; review it and move it out of runs/ (report §8.11.2)'
    elif OWNER.get('legacy') is None:
        refused = (f'its closure predates this tool; after the owner has reviewed its record, admit it with --legacy-run-sha256 {digest}, '
                   'or move it out of runs/ (report §8.11.2)')
    elif OWNER['legacy'] != digest:
        refused = f'its record is {digest}, not the approved {OWNER["legacy"]}'
    else:
        refused = None
    return {'record': record_, 'sha256': digest, 'admissible': not problems, 'problems': problems, 'refused': refused}


def receipt_inventory(expected=None):
    """Inspect retained runs without following links or changing anything. A clean run retains only its evidence,
    locked comparator output and proof of its restored directory identities and permissions. The one run of the earlier
    tool is admitted only as its owner-approved record."""
    try:
        RECEIPTS.lstat()
    except FileNotFoundError:
        root_owned(RECEIPTS.parent)
        if expected and expected['state'] == 'reserved':
            return ['the reserved receipt tree is missing'], [str(RECEIPTS)]
        return [], []
    covered = mounts_at_or_below(RECEIPTS)
    if covered:
        return [f'{point} is a mount that can hide receipt resources; review it by hand' for point in covered], [str(RECEIPTS)]
    runs = RECEIPTS / 'runs'
    root_state = receipt_folder_state(RECEIPTS)
    unexplained = [str(path) for path in sorted(RECEIPTS.iterdir()) if path != runs]
    left = set()
    try:
        runs.lstat()
    except FileNotFoundError:
        common, run_folders = [root_state], []
    else:
        common, run_folders = [root_state, receipt_folder_state(runs)], sorted(runs.iterdir())
    if not run_folders:
        # A receipt root without a closure record is also ambiguous in either state of a partial chown/chmod.
        group = service_ids()[1]
        left.update(item['path'] for item in common if item['before'][1] == group or item['before'][2] == OPENED_MODE)
    matched = False
    for folder in run_folders:
        if not RUN_ID.fullmatch(folder.name) or not stat.S_ISDIR(folder.lstat().st_mode):
            unexplained.append(str(folder))
            continue
        if folder.name == LEGACY_RUN:
            try:
                legacy = legacy_admission(folder)['refused']
            except (OSError, ValueError) as error:
                legacy = str(error)
            if legacy is None:
                # It restored nothing (the earlier tool opened no directory): the common ones must not be open either.
                group = service_ids()[1]
                left.update(item['path'] for item in common if item['before'][1] == group or item['before'][2] == OPENED_MODE)
            else:
                unexplained.append(f'{folder}: {legacy}')
            continue
        folder_state = [*common, receipt_folder_state(folder)]
        outputs, numbered = {}, {}
        try:
            closed = json.loads(read_bounded(folder / 'cleanup.json', RECEIPT_LIMIT))
            require(isinstance(closed, dict) and closed.get('run') == folder.name and closed.get('receiptFoldersLeft') == []
                    and closed.get('unexplained') == [], 'missing successful closure')
            if expected and (closed.get('owner') == OWNER['token'] or folder.name == expected.get('run')):
                require(expected['state'] == 'reserved' and closed.get('owner') == OWNER['token']
                        and expected['run'] == folder.name and expected['identity'] == folder_state[-1]['identity'],
                        'closure does not match this stamp and its reserved directory')
                matched = True
            proof = closed.get('restoredReceiptFolders')
            require(isinstance(proof, list) and len(proof) == len(folder_state), 'missing restoration metadata')
            left.update(item['path'] for item, recorded in zip(folder_state, proof) if item != recorded)
            stage = closed.get('stage')
            require(isinstance(stage, dict) and isinstance(stage.get('pin'), str) and HEX.fullmatch(stage['pin'])
                    and stage == stage_proof(stage['pin']), 'missing or changed stage identity')
            require('owner' in closed and (closed['owner'] is None or isinstance(closed['owner'], str)
                    and OWNER_TOKEN.fullmatch(closed['owner'])), 'missing or invalid closure owner')
            require(valid_outputs(closed.get('retainedOutputs')), 'missing comparator output inventory')
            outputs = dict(closed['retainedOutputs'])
            require(valid_numbered(closed.get('retainedReceipts'), outputs), 'missing numbered comparator receipt inventory')
            numbered = closed['retainedReceipts']
        except (OSError, ValueError) as error:
            unexplained.append(f'{folder}/cleanup.json: {error}')
            left.update(item['path'] for item in folder_state)
        unexplained.extend(numbered_problems(folder, numbered))
        for path in sorted(folder.iterdir()):
            if NUMBERED.fullmatch(path.name):
                continue
            info = path.lstat()
            if stat.S_ISREG(info.st_mode) and RETAINED_RECEIPT.fullmatch(path.name):
                root_owned(path)
                continue
            if stat.S_ISDIR(info.st_mode) and path.name in outputs:
                if outputs.pop(path.name) == [info.st_dev, info.st_ino] and info.st_uid == ROOT_UID and stat.S_IMODE(info.st_mode) == 0o700:
                    unexplained.extend(str(item) for item in sorted(path.iterdir())
                                       if item.name not in (GATE, 'receipt.json') or not stat.S_ISREG(item.lstat().st_mode))
                    continue
            unexplained.append(str(path))
        unexplained.extend(f'{folder / name} was recorded but is missing' for name in sorted(outputs))
    if expected and expected['state'] == 'reserved' and not matched:
        unexplained.append('the owner-matching closure of the stamped reserved run is missing')
    return unexplained, sorted(left)


def retained_runs():
    """What precheck reports about the receipt area, one entry per run, with every file's size and digest."""
    rows = []
    runs = RECEIPTS / 'runs'
    for folder in sorted(runs.iterdir()) if path_present(runs) else []:
        info = folder.lstat()
        row = {'name': folder.name, 'identity': [info.st_dev, info.st_ino], 'owner': [info.st_uid, info.st_gid], 'mode': stat.S_IMODE(info.st_mode)}
        rows.append(row)
        if not stat.S_ISDIR(info.st_mode):
            row['type'] = 'not a directory'
            continue
        row['files'] = {}
        for item in sorted(folder.iterdir()):
            found = item.lstat()
            if not stat.S_ISREG(found.st_mode):
                row['files'][item.name] = 'directory' if stat.S_ISDIR(found.st_mode) else 'neither a file nor a directory'
            elif found.st_size > RECEIPT_LIMIT:
                row['files'][item.name] = {'bytes': found.st_size}
            else:
                row['files'][item.name] = {'bytes': found.st_size, 'sha256': sha(read_bounded(item, RECEIPT_LIMIT))}
        try:
            closed = json.loads(read_bounded(folder / 'cleanup.json', RECEIPT_LIMIT))
            row['closure'] = {key: closed.get(key) for key in ('run', 'owner', 'schema', 'tool', 'finalPhase', 'unexplained', 'receiptFoldersLeft')}
            row['closureFields'] = sorted(closed)
        except (OSError, ValueError, AttributeError) as error:
            row['closure'] = f'unreadable: {error}'
        if folder.name == LEGACY_RUN:
            try:
                row['legacy'] = legacy_admission(folder)
            except (OSError, ValueError) as error:
                row['legacy'] = {'refused': str(error), 'sha256': None}
    return rows


def live_unit_files():
    """The live unit's installed files and the staged layer's drop-in: the declarations the private units are made from."""
    files = [LIVE_DIR.parent / LIVE, *sorted(LIVE_DIR.glob('*.conf'))]
    staged = BACKLOG_STAGE / 'ops' / STAGED_DROP
    return {path: read_bounded(path, DROP_LIMIT) for path in [*files, *([staged] if path_present(staged) else [])]}


def precheck():
    """Read only, with no lock and no controller code: everything `check` and `start` would refuse only after admission
    was stopped, as far as it can be read before. Every refusal is listed; `ready` requires that there is none."""
    problems, result = [], {'tool': tool_digest()}

    def attempt(label, action):
        try:
            return action()
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            problems.append(f'{label}: {error}')
            return None
    attempt('mounts', host_storage_view)
    present = attempt('journal', lambda: path_present(RECEIPTS / 'active.json'))
    if present:
        problems.append(f'a rehearsal is recorded ({RECEIPTS / "active.json"})')
    result['runs'] = attempt('retained runs', retained_runs)
    inventory = attempt('receipts', receipt_inventory)
    if inventory is not None:
        result['unexplained'], result['receiptFoldersLeft'] = ([item for item in found if item != str(RECEIPTS / 'active.json')] for found in inventory)
        problems.extend(f'receipts: {item}' for item in result['unexplained'])
        problems.extend(f'receipts: {item} is not restored' for item in result['receiptFoldersLeft'])
    names = attempt('service environment', lambda: declared_names(live_unit_files()))
    if names is not None:
        result['environment'] = {'declared': sorted(names), 'unclassified': sorted(names - WRITER_SETTINGS - set(EVIDENCE_ENV))}
        if result['environment']['unclassified']:
            problems.append('unclassified service environment settings: ' + ', '.join(result['environment']['unclassified']))
    edges = attempt('live unit', live_prerequisites)
    if edges is not None:
        result['livePrerequisites'] = {key: sorted(value) for key, value in edges.items()}
        for key, value in edges.items():
            for target in sorted(value):
                attempt('live unit', lambda: prerequisite_ready(LIVE, key, target))
    attempt('dependencies', no_dependency_directories)
    attempt('ports', ports_free)
    result['memoryAvailable'] = attempt('memory', memory)
    return {**result, 'problems': problems, 'ready': not problems}


def absence(expected=None):
    """Read-only inventory. The driver holds the campaign controller lock through this read and timer restoration."""
    host_storage_view()
    require(not path_present(RECEIPTS / 'active.json'), 'a rehearsal journal is present')
    no_dependency_directories()
    temporaries = [str(path) for path in sorted(UNIT_DIR.iterdir()) if path.name.startswith('.rehearsal-')]
    # Preserve cleanup's detailed diagnostic for a unit file with unrecognized bytes.
    for unit in (UNIT, ROLLBACK_UNIT):
        files = recorded_files(unit, {})
        require(all(str(path) in temporaries for path in files) and not any(path_present(path) for path in unit_files(unit)),
                'rehearsal files exist without a recorded run; review them by hand')
    for unit in (UNIT, ROLLBACK_UNIT):
        state_ = show(unit, 'LoadState', 'ActiveState')
        require(state_.get('LoadState') == 'not-found' and state_.get('ActiveState') in IDLE and pending_job(unit) is None,
                f'{unit} is loaded, active, has a job or has unknown state without a recorded run; review it by hand')
    require(not path_present(INSPECT_VIEW), f'{INSPECT_VIEW} was left by an interrupted check; review it and remove it by hand')
    for path in (VIEW, ROLLBACK_VIEW):
        require(not path_present(path), f'{path} exists without a recorded run; review it by hand')
    receipts, folders = receipt_inventory(expected)
    unexplained = temporaries + receipts
    units = run('systemctl', 'list-units', '--all', '--plain', '--no-legend', TRANSIENT_PREFIX + '*')
    if units:
        unexplained.append(f'a rehearsal unit is loaded without a recorded run: {units.splitlines()[0][:200]}; review it by hand')
    # A failed directory read, including a missing stage root, cannot prove the host is clear.
    root_owned(STAGES)
    require(stat.S_ISDIR(STAGES.lstat().st_mode), f'{STAGES} is not a plain stage directory')
    for stage in sorted(STAGES.iterdir()):
        mode = stage.lstat().st_mode
        if stat.S_ISLNK(mode):
            unexplained.append(f'{stage} is a linked stage; its contents are unverified')
        elif stat.S_ISDIR(mode) and path_present(stage / 'canary'):
            unexplained.append(f'{stage / "canary"} exists without a recorded run; review it by hand')
    host_storage_view()
    return {'unexplained': unexplained, 'receiptFoldersLeft': folders, 'absent': [] if unexplained or folders else list(ABSENT),
            **({'reservation': expected} if expected is not None and not unexplained and not folders else {})}


def cleanup():
    """Stop and remove only what this tool recorded creating: the copiers, the probes, the comparator, both private
    units and their views, the reference copy, the helper copies and the clone. Every target is proven to be this run's
    before anything is stopped or removed, with complete inventories unless an earlier cleanup was interrupted; the
    cleanup itself is journaled before the first stop or unlink. Without a journal nothing is changed. The receipts
    stay, and the journal stays while anything is unexplained or a receipt directory could not be restored. Without a
    journal, the absence inventory reports remaining rehearsal resources and any unprovable receipt directories."""
    host_storage_view()
    entry = journal()
    if entry is None:
        return {'time': time.time(), 'removedUnitFiles': [], 'removedClone': False, 'removedView': False,
                'note': 'no recorded rehearsal', **absence()}
    require(entry.get('stage') == stage_proof(entry['pin']), 'the recorded stage identity is missing or changed; review it by hand')
    run_dir(entry)  # validate the reserved directory before stopping or deleting any resource
    cleaning = entry.get('cleaning') is not None
    roll = entry.get('rollback')
    rebooted = not same_boot(entry) or (roll is not None and not same_boot(roll))
    if rebooted:
        nothing_volatile(entry)
    present = recorded_files(UNIT, entry['files'], complete=not cleaning and installed(entry))
    rolled = recorded_files(ROLLBACK_UNIT, (roll or {}).get('files', {}), complete=not cleaning and installed(roll))
    require(roll is not None or not rolled and not unit_files(ROLLBACK_UNIT)[1].exists(),
            f'{ROLLBACK_UNIT} files exist that this run did not record; review them by hand')
    drops = {UNIT: drops_owned(entry, UNIT, entry), ROLLBACK_UNIT: drops_owned(entry, ROLLBACK_UNIT, roll)}
    view = recorded_view(entry, complete=not cleaning)
    rollback_view = recorded_view(entry, ROLLBACK_VIEW, rollback=True, complete=not cleaning)
    helpers = recorded_tools(entry, complete=not cleaning)
    scratch = Path(entry['clone']).parent
    copy = entry.get('reference')
    copied = Path(copy['path']).parent if copy else None
    removed = (entry.get('cleaning') or {}).get('removedDatabases', {})
    # A general cleanup intent proves no deletion. Require both inodes until their own
    # synced removal is recorded. A crash between rmdir and that receipt needs attribution.
    for label, path, record_ in [('clone', scratch, entry), *([('reference', copied, copy)] if copy else [])]:
        if label in removed:
            require(removed[label] == {'scratch': record_.get('scratch'), 'live': record_.get('live')}
                    and not path_present(path), f'{path} differs from its recorded removal; review it by hand')
        elif 'scratch' in record_:
            require(path_present(path), f'{path} was recorded but disappeared before cleanup; review it by hand')
            require(identity(path) == record_['scratch'] and path.resolve() == path, f'{path} is not the {label} this tool created')
            proven_copy(path, record_.get('live'))
    if path_present(scratch):
        require(scratch.parent == c_pinpath(entry['pin']) and state(CANARY) in IDLE and not (VOLATILE / CANARY).exists(),
                'the controller canary is present or its stage is unexpected')
    for directory in (scratch, VIEW, ROLLBACK_VIEW, tools_dir(entry['run']), *([copied] if copied else []),
                      *(unit_files(unit)[1] for unit, ours in drops.items() if ours)):
        require(not mounts_at_or_below(directory), f'a mount exists at or below {directory}; review it by hand')
    for path in (*present, *rolled):
        require(not os.path.ismount(path), f'{path} is a mount; review it by hand')
    for _, prove in owned_provers(entry):
        prove()  # every unit, copier, probe and comparator is this run's, before the cleanup is recorded
    if not cleaning:
        entry['cleaning'] = {'startedAt': time.time()}
        write_journal(entry)  # from here on an interrupted cleanup may find subsets of what it proved complete
    if rebooted:
        nothing_volatile(entry)  # again, right before deletion: nothing of another boot is stopped, cancelled or thawed
    else:
        stop_owned(entry)  # proves every unit, copier, probe and comparator is this run's before stopping any, and each again
    if entry.get('offline') is not None:
        lock_output(entry['offline'])
        if entry['offline']['state'] == 'running':
            reconcile_offline(entry)  # a durable pass is recorded and published before the journal can go
        publish_passed(entry)
    unexplained = numbered_problems(run_dir(entry), entry.get('retainedReceipts', {}))
    removed_units = remove_unit_files(UNIT, entry['files'], entry.get('dropsIdentity'), drops[UNIT])
    removed_rollback = remove_unit_files(ROLLBACK_UNIT, (roll or {}).get('files', {}), (roll or {}).get('dropsIdentity'), drops[ROLLBACK_UNIT]) \
        if roll is not None else []
    for unit in (UNIT, ROLLBACK_UNIT):
        if unit_files(unit)[1].exists():
            unexplained.append(f'{unit_files(unit)[1]} was left: this run did not create it')
    run('systemctl', 'daemon-reload')
    if same_boot(entry):  # a failed unit of an earlier boot is gone; one by these names now is not this run's
        for unit in recorded_units(entry):
            with contextlib.suppress(Exception):
                run('systemctl', 'reset-failed', unit)
    if view:
        require(not mounts_at_or_below(VIEW), f'a mount exists at or below {VIEW}; review it by hand')
        remove_flat(VIEW, set(entry.get('viewFiles') or entry.get('viewPlanned') or {Path(p).name for p in entry['files']}), entry.get('viewIdentity'))
    if rollback_view:
        require(not mounts_at_or_below(ROLLBACK_VIEW), f'a mount exists at or below {ROLLBACK_VIEW}; review it by hand')
        remove_flat(ROLLBACK_VIEW, set(roll.get('viewFiles') or roll.get('viewPlanned') or {Path(p).name for p in roll['files']}), roll.get('viewIdentity'))
    def remove_recorded(label, path, record_):
        if label in removed:
            return True, []
        done, lost = remove_database(path, record_.get('scratch'), record_.get('live'))
        if done:
            entry['cleaning'].setdefault('removedDatabases', {})[label] = {'scratch': record_.get('scratch'), 'live': record_.get('live')}
            write_journal(entry)
        return done, lost

    removed_reference, lost = remove_recorded('reference', copied, copy) if copy else (False, [])
    unexplained += lost
    if helpers:
        remove_helpers(entry)
    host_storage_view()
    require(entry['stage'] == stage_proof(entry['pin']), 'the recorded stage identity changed during cleanup')
    removed_clone, lost = remove_recorded('clone', scratch, entry)
    unexplained += lost
    for path in (VIEW, ROLLBACK_VIEW, INSPECT_VIEW):
        if path.exists() or path.is_symlink():
            unexplained.append(f'{path} was left: nothing proves it this run\'s; review it and remove it by hand')
    left = close_receipts(entry) if entry.get('receiptsOpen') else []
    result = {'time': time.time(), 'removedUnitFiles': removed_units, 'removedClone': removed_clone and 'scratch' in entry,
              'removedView': view, 'unitLoadState': show(UNIT, 'LoadState')['LoadState'], 'unexplained': unexplained,
              'removedRollbackUnitFiles': removed_rollback, 'removedRollbackView': rollback_view,
              'rollbackUnitLoadState': show(ROLLBACK_UNIT, 'LoadState')['LoadState'], 'removedReference': removed_reference,
              'removedHelpers': helpers, 'receiptFoldersLeft': left, 'tool': tool_digest()}
    # Retain the original metadata after deleting the journal so a later no-journal absence check can still
    # compare all three directories. If this run never opened them, record their untouched state.
    folders = (entry.get('receiptsOpen') or {}).get('folders')
    if folders is None and not left and not unexplained:
        folders = [receipt_folder_state(folder) for folder in receipt_folders(entry)]
    receipt(entry, 'cleanup.json', {**result, 'run': entry['run'], 'owner': entry.get('owner'), 'stage': entry['stage'],
                                    'retainedOutputs': entry.get('retainedOutputs', {}), 'retainedReceipts': entry.get('retainedReceipts', {}),
                                    'restoredReceiptFolders': folders,
                                    'finalPhase': entry['phase'], 'error': entry.get('error'), 'stopped': entry.get('stopped'),
                                    'rollbackError': (roll or {}).get('error'), 'offline': entry.get('offline'),
                                    'offlinePassed': entry.get('offlinePassed'), 'schema': entry['schema']})
    if not unexplained and not left:
        (RECEIPTS / 'active.json').unlink()
        sync_directory(RECEIPTS)
        result.update(absence())
    else:
        result['absent'] = []
    return result


def stop_only():
    """Stop every process the recorded run started and nothing else, with cleanup's own proofs and no write anywhere: no
    journal transition and no receipt, so it works with no space left in the receipt area. The journal, the unit files,
    the views and the copies stay, for cleanup, which must still run."""
    entry = journal()
    require(entry is not None, 'no recorded rehearsal: there is nothing to stop')
    roll = entry.get('rollback')
    if not same_boot(entry) or (roll is not None and not same_boot(roll)):
        nothing_volatile(entry)  # nothing of another boot is this run's: nothing is stopped
        return {'run': entry['run'], 'units': {}, 'unresolved': {}, 'journalKept': True, 'note': 'recorded in another boot: nothing of this run runs'}
    units, unresolved = {}, {}
    # Stop the two writers first. A foreign invocation, helper or job must neither be touched nor veto
    # the stop of an independently proven writer. No deletion can follow this command.
    targets = sorted(owned_provers(entry), key=lambda item: item[0] not in (UNIT, ROLLBACK_UNIT))
    for unit, prove in targets:
        try:
            stop_proven([(unit, prove)])
            units[unit] = state(unit)
            require(units[unit] in IDLE, f'{unit} did not remain stopped')
        except Exception as error:
            unresolved[unit] = str(error)
    return {'run': entry['run'], 'units': units, 'unresolved': unresolved, 'journalKept': True}


def c_pinpath(pin):
    return STAGES / pin


# --- CLI ----------------------------------------------------------------------------------------------------------

def check(hooks=None):
    if hooks is not None:
        pinned_hooks(interpreter_report(), hooks)  # before the inspection writes its view
    with diagnosed():
        report = inspect(campaign_pin(), hooks)[0]
    pinned_hooks(report.get('interpreter') or {}, hooks)
    return report


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--owner', metavar='TOKEN', help='the launch this run belongs to: recorded by start, required by every other command')
    parser.add_argument('--legacy-run-sha256', metavar='DIGEST', help='the owner-approved digest of the record of the retained run of the earlier tool')
    sub = parser.add_subparsers(dest='command', required=True)
    pinned = {'check': sub.add_parser('check', help='read-only: every precondition and the private unit it would start'),
              'start': sub.add_parser('start', help='clone, write, verify and start the private unit')}
    observe_cmd = sub.add_parser('status', help='heights, lag, session lines and gauges of both writers, appended to the run log')
    observe_cmd.add_argument('--wait-caught-up', type=int, default=0, metavar='SECONDS')
    observe_cmd.add_argument('--wait-session', type=int, default=0, metavar='SECONDS')
    observe_cmd.add_argument('--prior-live-failures', type=int, default=0)
    observe_cmd.add_argument('--prior-live-head', type=int)
    observe_cmd.add_argument('--prior-live-at', type=float, metavar='MONOTONIC')
    sub.add_parser('pause', help='freeze the caught-up private writer at an idle moment and record its height bound')
    resume_cmd = sub.add_parser('resume', help='thaw it once the backlog by height exceeds the threshold')
    resume_cmd.add_argument('--wait', type=int, default=0, metavar='SECONDS')
    resume_cmd.add_argument('--advance-head', type=int)
    resume_cmd.add_argument('--advance-expires', type=float, metavar='MONOTONIC')
    compare_cmd = sub.add_parser('compare', help='compare the session with the live writer')
    compare_cmd.add_argument('--driver-watches-live', action='store_true',
                             help='owning driver samples live health throughout this comparison')
    sub.add_parser('halt', help='stop the private writer gracefully at an idle moment and copy the live database at once')
    sub.add_parser('reference', help='retry the live database copy of this round after an interrupted or failed one')
    sub.add_parser('offline-compare', help='compare the stopped private database with the reference, offline and sandboxed')
    pinned['rollback'] = sub.add_parser('rollback', help='restart the session-written clone under the installed bridge-history selection')
    absent_cmd = sub.add_parser('absence', help='read the complete rehearsal resource inventory after cleanup')
    absent_cmd.add_argument('--reservation', help='the stamped owner-bound reservation record')
    pinned['start'].add_argument('--reservation-fd', type=int, help='open descriptor of the owning driver stamp reservation')
    sub.add_parser('precheck', help='read-only: what check and start would refuse, before anything is stopped')
    sub.add_parser('live', help='read live writer health even while the private writer is being cloned')
    sub.add_parser('cleanup', help='stop and remove the private units, their views, the reference, the helpers and the clone')
    sub.add_parser('stop', help='stop only: what cleanup would stop, with no write anywhere; cleanup must still run')
    for command in pinned.values():
        command.add_argument('--host-baseline-sha256', metavar='DIGEST')
        command.add_argument('--startup-hooks-sha256', metavar='DIGEST', help='refuse unless the startup-hook inventory is complete and this one')
    args = parser.parse_args(argv)
    hooks = getattr(args, 'startup_hooks_sha256', None)
    require(hooks is None or HEX.fullmatch(hooks) is not None, '--startup-hooks-sha256 must be a sha256 digest')
    require(args.owner is None or OWNER_TOKEN.fullmatch(args.owner) is not None, '--owner must be 32 lowercase hexadecimal digits')
    require(args.legacy_run_sha256 is None or HEX.fullmatch(args.legacy_run_sha256) is not None, '--legacy-run-sha256 must be a sha256 digest')
    require(os.geteuid() == 0, 'run as root')
    if args.command in pinned:
        require(hooks is not None, '--startup-hooks-sha256 is required for check, start and rollback')
    baseline = getattr(args, 'host_baseline_sha256', None)
    if baseline is not None or args.owner and args.command in pinned:
        require(isinstance(baseline, str) and HEX.fullmatch(baseline), '--host-baseline-sha256 is required for an owner-bound pinned operation')
    if args.owner or hooks:
        require(sys.flags.no_site and sys.flags.isolated, 'invoke this tool with -I -S -B to avoid executing startup hooks')
    root_owned(Path(__file__).resolve())  # the operator runs a root-owned checkout of the reviewed commit
    os.umask(0o022)
    expected = None
    if args.command == 'absence' and args.reservation is not None:
        expected = json.loads(args.reservation)
        require(args.owner and isinstance(expected, dict) and expected.get('owner') == args.owner and
                (expected == {'owner': args.owner, 'state': 'never-reserved'} or
                 set(expected) == {'owner', 'state', 'run', 'identity'} and expected['state'] == 'reserved'
                 and RUN_ID.fullmatch(str(expected['run'])) and identities(expected, ('identity',))), 'invalid stamped reservation')
    actions = {'check': lambda: check(hooks), 'start': lambda: start(hooks, args.reservation_fd), 'pause': pause,
               'compare': lambda: compare(driver_watches_live=args.driver_watches_live), 'cleanup': cleanup,
               'halt': halt, 'reference': reference, 'offline-compare': offline_compare, 'rollback': lambda: rollback(hooks),
               'stop': stop_only, 'absence': lambda: absence(expected), 'precheck': precheck, 'live': lambda: {'live': health(LIVE_API)},
               'status': lambda: status(args.wait_caught_up, args.wait_session, prior_failures=args.prior_live_failures,
                                        prior_head=args.prior_live_head, prior_at=args.prior_live_at),
               'resume': lambda: resume(args.wait, advance_head=args.advance_head, advance_expires=args.advance_expires)}
    controller = args.command in ('check', 'start', 'rollback')
    # pause, resume, halt and reference take the lock themselves around their transitions; status takes it only
    # to stop the writer or to record its first catch-up.
    # check holds it too: the inspection view is shared with start and cleanup, which hold it.
    wait = args.owner is not None and args.command in ('cleanup', 'stop')
    with controller_lock(wait=wait) if args.command in ('check', 'start', 'cleanup', 'stop', 'offline-compare', 'rollback') else contextlib.nullcontext():
        previous = OWNER.copy()
        OWNER.update(token=args.owner, baseline=baseline, imports=None, legacy=args.legacy_run_sha256)
        try:
            if controller:
                if baseline:
                    pinned_hooks(interpreter_report(), hooks)  # authenticate the import tree before importing installed controller code
                load_controller()
            WRITTEN_RECEIPTS.clear()
            result = actions[args.command]()
            if args.owner and WRITTEN_RECEIPTS:
                result = {**result, 'writtenReceipts': WRITTEN_RECEIPTS}
            print(json.dumps(result, indent=1, sort_keys=True))
            if args.command == 'stop' and result['unresolved']:
                print('stop-only left unresolved units: ' + ', '.join(result['unresolved']), file=sys.stderr)
                raise SystemExit(1)
        except (ForeignOwner, AdvanceExpired) as error:
            reason = 'foreign-owner' if isinstance(error, ForeignOwner) else 'advance-expired'
            print(json.dumps({'refusal': reason, 'command': args.command, 'owner': args.owner}))
            print(str(error), file=sys.stderr)
            raise SystemExit(3) from None
        finally:
            OWNER.update(previous)


if __name__ == '__main__':
    main()
