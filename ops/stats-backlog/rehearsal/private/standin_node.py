#!/usr/bin/python3 -I
"""Disposable-VM stand-in for /opt/node-v24.22.2-linux-x64/bin/node. It is not the indexer and not the comparator.

The replica has no Node runtime, chain or real Kasumi store, so the program at the node path the launchers name is
this one. It runs in one of two modes.

Writer (`... node <options> <release>/dist/src/combined.js`, from a writer launcher). It behaves like the writer only
where the controller and the private-rehearsal tool look: it runs from the launcher's --chdir release, holds the
database MANIFEST open, maps the native Kasumi module, listens on HOST:PORT only and serves /metrics there (the
combined entry point opens no separate metrics listener), and follows a simulated finalized chain
(/etc/pi-rehearsal-standin-chain.json, accelerated). It persists one record per
indexed block, appended to the WAL file its database's MANIFEST generation names, so a clone or a reference copy
taken with clone.py's protocol carries exactly the blocks that were written, and a restart resumes from the last one.
Each record holds per-block history derived only from the height, and the chart sample when one was taken. At startup
it indexes the blocks it is behind with backfill semantics (no sample until the closing one), like the writer's
startup backfill, logging the writer's progress line `Indexed SORA block <h>/<target>` at every 25th block, and reports
ready only after it. With CHAIN_STATS_BACKLOG_THRESHOLD_BLOCKS set it prints the writer's session lines and gauges when
it finds more than that many blocks waiting, as after a freeze, and takes no sample inside the session. It answers the
tool's reads from height-derived data, so two stand-ins at one height agree except for the samples a backfill skipped.
SIGTERM logs the combined writer's handler line and stops it after the record in progress, with exit status 0.

Comparator (`... node <options> <helpers>/compare.mjs --release ... --out <receipt>`, from offline-compare). It takes
the real comparator's arguments (with `--startup-*` and `--rollback-*` windows and the repeated `--evidence-env
NAME=VALUE` entries, which it echoes but does not read) and writes a receipt in its complete
success schema, so the tool's sandbox, inputs, bindings, refusals and verdict handling run as on Pi. It first records
what the sandbox allows (its user and groups, a socket of each family, the processes it can see, the live database,
writes into both databases and /srv). It then reads both stand-in databases (MANIFEST and WAL records, a trailing
partial record ignored as a recovering writer would), aligns the reference to the private height P (reference-behind
when it does not reach it), and requires every record up to P to be identical except chart samples inside the named
windows. None of this stands for the writer's behaviour on real blocks or for the real comparator and Kasumi reader.
"""
import errno
import hashlib
import json
import mmap
import os
import re
import signal
import socket
import struct
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BASE = '/srv/services/pi-stats-recovery-20261107'
LIVE_DB = BASE + '/kasumi-20261109/data/live'
RECEIPT_SCHEMA = 'polkaswap-stats-backlog-offline-compare-v1'
TOOL_FILES = ['compare.mjs', 'lib/allowlist.mjs', 'lib/canonical.mjs', 'lib/engine.mjs', 'lib/evidence.mjs', 'lib/kasumi.mjs', 'lib/release.mjs']
HISTORY_GROUPS = ('historyElements', 'historyCalls', 'accountTransactions', 'accountTrades', 'vaultEvents', 'xorBurns', 'orderBookOrders',
                  'accountMeta', 'accountPointSystems', 'referrerRewards', 'accounts', 'networkBlockRows', 'historyWireAliases', 'statsCursor',
                  'tonswapCoverage', 'chainState', 'hourlyHistoryTargets')


def manifest_generation(directory):
    raw = open(os.path.join(directory, 'MANIFEST'), 'rb').read()
    if raw[:8] != b'KSLIVE03' or raw[-32:] != hashlib.sha256(raw[:-32]).digest():
        raise RuntimeError('invalid MANIFEST in ' + directory)
    count, sequence = struct.unpack_from('<QQ', raw, 8)
    uid = raw[24:40].hex()
    runs = [struct.unpack_from('<QQ', raw, 48 + i * 48) for i in range(count)]
    return {'databaseId': uid, 'sequence': sequence, 'wal': f'.kasumi-{uid}-wal-{sequence}-{runs[0][0]}',
            'sha256': hashlib.sha256(raw).hexdigest()}


def records(path):
    """Complete records of a WAL file; a trailing partial line is ignored, as a writer's recovery would."""
    data = open(path, 'rb').read()
    complete, _, tail = data.rpartition(b'\n')
    found = {}
    for line in complete.split(b'\n'):
        try:
            item = json.loads(line)
        except ValueError:
            continue
        if isinstance(item, dict) and isinstance(item.get('height'), int):
            found[item['height']] = item
    return found, len(tail)


# --- Comparator mode ------------------------------------------------------------------------------------------------

class Behind(RuntimeError):
    """The reference does not reach the private height yet: a new copy can succeed."""


def probe(action):
    try:
        action()
        return 'allowed'
    except OSError as error:
        return errno.errorcode.get(error.errno, str(error.errno))


def compare(argv):
    import time
    time.sleep(2)  # the real comparator runs for minutes; the tool observes its invocation's uid while it runs
    options = {'--release': 'release', '--addon': 'addon', '--private': 'private', '--reference': 'reference',
               '--session-start': 'sessionStart', '--session-end': 'sessionEnd', '--startup-start': 'startupStart',
               '--startup-end': 'startupEnd', '--rollback-start': 'rollbackStart', '--rollback-end': 'rollbackEnd', '--out': 'out'}
    values = {'evidenceEnv': {}}
    for name, value in zip(argv[::2], argv[1::2]):
        if name == '--evidence-env':  # repeated NAME=VALUE: the live writer's evidence entries, echoed as given
            key, sep, item = value.partition('=')
            if not sep or key in values['evidenceEnv']:
                print(f'compare: bad --evidence-env {value}', file=sys.stderr)
                return 2
            values['evidenceEnv'][key] = item
            continue
        if name not in options or options[name] in values:
            print(f'compare: unexpected argument {name}', file=sys.stderr)
            return 2
        values[options[name]] = value
    for key in ('sessionStart', 'sessionEnd', 'startupStart', 'startupEnd', 'rollbackStart', 'rollbackEnd'):
        if key in values:
            values[key] = int(values[key])
    out = values['out']
    if os.path.exists(out):
        print(f'compare: refusing to overwrite {out}', file=sys.stderr)
        return 2
    here = os.path.dirname(os.path.realpath(sys.argv[2]))
    digest = lambda path: hashlib.sha256(open(path, 'rb').read()).hexdigest()
    receipt = {'schema': RECEIPT_SCHEMA, 'standIn': 'VM stand-in comparator in standin_node.py, not the real comparator',
               'inputs': values, 'tool': {'files': [{'path': name, 'sha256': digest(os.path.join(here, name))} for name in TOOL_FILES]},
               'addon': {'path': values['addon'], 'sha256': digest(values['addon']), 'native': True}}

    def write(path):
        with open(os.path.join(path, '.standin-write-probe'), 'xb'):
            pass

    def opened(family, kind):
        return lambda: socket.socket(family, kind).close()
    families = {'unix': (socket.AF_UNIX, socket.SOCK_STREAM), 'inet': (socket.AF_INET, socket.SOCK_STREAM),
                'inet6': (socket.AF_INET6, socket.SOCK_STREAM), 'netlink': (socket.AF_NETLINK, socket.SOCK_DGRAM)}
    # Every other process the sandbox lets it see (the live stand-in writer runs as pi-indexer).
    visible = [int(name) for name in os.listdir('/proc') if name.isdigit() and int(name) != os.getpid()]
    receipt['sandbox'] = {'uid': os.getuid(), 'groups': sorted(set(os.getgroups()) | {os.getgid()}),
                          'sockets': {name: probe(opened(*args)) for name, args in families.items()},
                          'visibleProcesses': len(visible), 'signalInit': probe(lambda: os.kill(1, 0)),
                          'liveDatabase': probe(lambda: os.listdir(LIVE_DB)),
                          'writePrivate': probe(lambda: write(values['private'])), 'writeReference': probe(lambda: write(values['reference'])),
                          'writeSrv': probe(lambda: write(BASE)), 'readPrivate': probe(lambda: os.listdir(values['private']))}
    status = 2
    try:
        private, reference = (manifest_generation(values[side]) for side in ('private', 'reference'))
        mine, _ = records(os.path.join(values['private'], private['wal']))
        theirs, partial = records(os.path.join(values['reference'], reference['wal']))
        height = max(mine)
        if height not in theirs:
            raise Behind(f'The reference reaches only height {max(theirs)} < P = {height}')
        windows = [('session', values['sessionStart'], values['sessionEnd'])]
        windows += [(name, values[name + 'Start'], values[name + 'End']) for name in ('startup', 'rollback') if name + 'Start' in values]
        unexplained, allowlisted, compared = [], {}, 0
        for h in sorted(set(mine) | {k for k in theirs if k <= height}):
            a, b = mine.get(h), theirs.get(h)
            compared += 1
            if a is None or b is None or a.get('history') != b.get('history') or a.get('timestamp') != b.get('timestamp'):
                unexplained.append({'height': h, 'kind': 'history', 'private': a, 'reference': b})
            elif a.get('sample') != b.get('sample'):
                name = next((n for n, first, last in windows if first <= h <= last), None)
                if name:
                    allowlisted[name] = allowlisted.get(name, 0) + 1
                else:
                    unexplained.append({'height': h, 'kind': 'chartSample', 'private': a.get('sample'), 'reference': b.get('sample')})
        identical = not unexplained
        manifest = lambda generation: {'sha256': generation['sha256'], 'manifestSequence': str(generation['sequence']),
                                       'databaseId': generation['databaseId']}
        digest = f'0x{height:064x}'
        state = {'problems': [], 'capabilities': {'mode': 'canonical-stats-history', 'coreViewsReady': True, 'indexedBlock': height,
                                                  'indexedBlockHash': digest}}
        # Sequences as the real reader reports them: the copied MANIFEST's checkpoint, then one per record.
        aligned = str(reference['sequence'] + max(position for position, key in enumerate(sorted(theirs)) if key <= height))
        receipt.update(checkpoint={'height': height, 'hash': digest, 'timestamp': mine[height]['timestamp'], 'chainIdentityEqual': True,
                                   'statsState': {'private': state, 'reference': state}},
                       windows=[{'name': n, 'exact': n == 'session', 'firstBlock': f, 'lastBlock': l, 'closingBlock': l if n == 'session' else None}
                                for n, f, l in windows],
                       databases={'private': {'directory': values['private'], 'manifest': manifest(private), 'open': {'strict': True}},
                                  'reference': {'directory': values['reference'], 'manifest': manifest(reference), 'alignedSequence': aligned,
                                                'sequenceBounds': {'checkpoint': str(reference['sequence']), 'last': str(reference['sequence'] + len(theirs) - 1)},
                                                'open': {'allowIncompleteTail': True, 'throughSequence': aligned},
                                                'partialTailBytes': partial, 'lastHeight': max(theirs)},
                                  'sameDatabaseId': private['databaseId'] == reference['databaseId']},
                       counts={'recordsCompared': compared, 'keysScanned': len(mine) + len(theirs)}, allowlisted={'byWindow': allowlisted},
                       requiredIdenticalEvidence={'historyGroups': {group: {
                           'private': len(mine), 'reference': len(mine), 'identicalBytes': len(mine), 'encodingOnly': 0,
                           'allowlisted': 0, 'unexplained': sum(u['kind'] == 'history' for u in unexplained), 'onlyPrivate': 0, 'onlyReference': 0}
                           for group in HISTORY_GROUPS}},
                       unexplained={'total': len(unexplained), 'details': unexplained[:50]},
                       verdicts={'requiredIdentical': identical, 'historyIdentical': identical})
        status = 0 if identical else 1
    except Exception as error:  # noqa: BLE001 - the receipt carries it, as the real comparator's does
        code = 'reference-behind' if isinstance(error, Behind) else 'error'
        receipt.update(error={'code': code, 'message': str(error)}, verdicts={'requiredIdentical': False, 'historyIdentical': False})
    fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
    with os.fdopen(fd, 'w') as handle:
        handle.write(json.dumps(receipt, indent=1, sort_keys=True) + '\n')
    print(f'compare: requiredIdentical={receipt["verdicts"]["requiredIdentical"]} -> {out}', file=sys.stderr)
    return status


if len(sys.argv) > 2 and sys.argv[2].endswith('/compare.mjs'):
    sys.exit(compare(sys.argv[3:]))


# --- Writer mode ----------------------------------------------------------------------------------------------------

print('REHEARSAL STAND-IN WRITER (not the indexer):', os.getcwd(), ' '.join(sys.argv[1:]), flush=True)
CHAIN = json.load(open('/etc/pi-rehearsal-standin-chain.json'))
THRESHOLD = int(os.environ.get('CHAIN_STATS_BACKLOG_THRESHOLD_BLOCKS', '0'))
DATABASE = os.environ['KASUMI_PATH']
MANIFEST = open(os.path.join(DATABASE, 'MANIFEST'), 'rb')
NATIVE = open(os.environ['KASUMI_NATIVE_MODULE'], 'rb')
MAPPED = mmap.mmap(NATIVE.fileno(), 0, prot=mmap.PROT_READ)
WAL_PATH = os.path.join(DATABASE, manifest_generation(DATABASE)['wal'])
LOCK = threading.Lock()
ASSETS = ('0x0200000000000000000000000000000000000000000000000000000000000000',
          '0x0200040000000000000000000000000000000000000000000000000000000000')
POOL, BOOK = f'{ASSETS[0]}-{ASSETS[1]}', f'0-{ASSETS[0]}-{ASSETS[1]}'
BUCKET = {'DEFAULT': 300, 'HOUR': 3600, 'DAY': 86400, 'MONTH': 30 * 86400}
HISTORY_FLOOR = CHAIN['h0'] - int(4 * 3600 * CHAIN['rate'])
CAMPAIGN = {key: value for key, value in json.load(open(os.environ['PUBLIC_TONSWAP_CAMPAIGN_PATH'])).items()
            if key in ('startBlock', 'throughBlock', 'throughTimestamp', 'burnCount', 'burnedXor', 'tonswapCount', 'tonswapXor')}
STOPPING = threading.Event()


def head():
    return CHAIN['h0'] + int((time.time() - CHAIN['t0']) * CHAIN['rate'])


def stamp(height):
    return int(CHAIN['t0'] + (height - CHAIN['h0']) / CHAIN['rate'])


def price(height):
    return str(1 + (height % 97) / 100)


EXISTING, _ = records(WAL_PATH)
SAMPLED = {h: item.get('sample') is not None for h, item in EXISTING.items()}
WAL = open(WAL_PATH, 'ab')
STATE = {'indexed': max(EXISTING) if EXISTING else head(), 'core': True, 'sessions': 0, 'active': 0, 'owed': 0, 'blocks': 0,
         'ready': False}


def sampled(height):
    """Persisted for every block this database holds; otherwise every 25th block, as the serial writer samples."""
    return SAMPLED.get(height, height % 25 == 0)


def commit(height, sample):
    """One block's record, appended and synced: the block's whole effect on the stand-in database."""
    record = {'height': height, 'timestamp': stamp(height),
              'history': {'transactions': height % 5, 'accountCreations': height % 3, 'swap': height % 7 == 0, 'bridge': height % 50 == 0},
              'sample': {ASSETS[0]: price(height)} if sample else None}
    WAL.write((json.dumps(record, sort_keys=True) + '\n').encode())
    WAL.flush()
    os.fsync(WAL.fileno())
    SAMPLED[height] = sample
    STATE['indexed'] = height


def backfill(session):
    """Index every block behind the head with backfill semantics: no sample until the closing one, with the writer's
    progress line at every 25th block."""
    target = head()
    while STATE['indexed'] < target and not STOPPING.is_set():
        time.sleep(0.05)
        with LOCK:
            commit(STATE['indexed'] + 1, STATE['indexed'] + 1 == target)
            STATE['blocks'] += 1 if session else 0
            if STATE['indexed'] % 25 == 0:
                print(f'Indexed SORA block {STATE["indexed"]}/{target}' + (' (Stats backlog)' if session else ''), flush=True)


def follow():
    if head() > STATE['indexed']:
        with LOCK:
            STATE['core'] = False
        backfill(False)
        with LOCK:
            STATE['core'] = True
    with LOCK:
        STATE['ready'] = True  # after the startup backfill and its closing refresh, as startInternal reports
    while not STOPPING.is_set():
        with LOCK:
            backlog = head() - STATE['indexed']
        if THRESHOLD and backlog > THRESHOLD:
            print(f'Stats backlog of {backlog} finalized blocks exceeds {THRESHOLD}; indexing from SORA block {STATE["indexed"] + 1} '
                  'with backfill semantics', flush=True)
            with LOCK:
                STATE.update(sessions=STATE['sessions'] + 1, active=1, owed=1, core=False)
            backfill(True)
            with LOCK:
                STATE.update(active=0, owed=0, core=True)
            print(f'Stats backlog indexed through SORA block {STATE["indexed"]}; resuming one complete refresh per block', flush=True)
        else:
            with LOCK:
                if STATE['indexed'] < head():
                    commit(STATE['indexed'] + 1, (STATE['indexed'] + 1) % 25 == 0)
            time.sleep(0.25)


def heights(variables, done):
    """Block heights whose timestamps fall in the read's window, up to the indexed height."""
    lo, hi = HISTORY_FLOOR, done
    if 'start' in variables:
        lo = max(lo, CHAIN['h0'] + int((variables['start'] - CHAIN['t0']) * CHAIN['rate']) - 1)
        hi = min(hi, CHAIN['h0'] + int((variables['end'] - CHAIN['t0']) * CHAIN['rate']) + 1)
    return [h for h in range(lo, hi + 1) if 'start' not in variables or variables['start'] <= stamp(h) <= variables['end']]


def buckets(kind, owner, prefix, variables, done):
    """One row per bucket holding a sample, carrying its last sample's time and values."""
    rows = {}
    for height in heights(variables, done):
        if sampled(height) or kind != 'DEFAULT' and height == done:
            start = stamp(height) - stamp(height) % BUCKET[kind]
            row = rows.setdefault(start, {'id': f'{prefix}-{kind}-{start}', owner[0]: owner[1], 'type': kind, 'open': None,
                                          'volume': {'samples': 0}})
            if sampled(height):
                row['open'] = row['open'] or price(height)
                row['volume'] = {'samples': row['volume']['samples'] + 1}
                row.update(timestamp=stamp(height), priceUSD={'open': row['open'], 'close': price(height)})
            row.setdefault('timestamp', stamp(height))
    return sorted(({k: v for k, v in row.items() if k != 'open'} for row in rows.values()), key=lambda r: -r['timestamp'])


def answer(query, variables):
    with LOCK:
        final, done, core = head(), STATE['indexed'], STATE['core']
    if '_health' in query:
        return {'data': {
            '_health': {'workerLatestFinalizedBlock': final, 'workerLatestIndexedBlock': done, 'workerLag': final - done,
                        'workerReady': STATE['ready'] and final - done <= 25, 'workerReadinessReason': None, 'workerLastError': None},
            'indexerCapabilities': {'mode': 'canonical-stats-history', 'policyHash': None, 'statsReady': True, 'historyReady': True,
                                    'currentViewsReady': core, 'coreViewsReady': core, 'entitlementsReady': False,
                                    'indexedBlock': done, 'indexedBlockHash': f'0x{done:064x}', 'reason': None}}}
    if 'publicBurnActivity' in query:
        return {'data': {'indexerCapabilities': {'indexedBlock': done, 'indexedBlockHash': f'0x{done:064x}', 'coreViewsReady': core},
                         'publicBurnActivity': {'startBlock': 28191817, 'throughBlock': done, 'throughTimestamp': stamp(done),
                                                'burnCount': 1, 'burnedXor': '10', 'tonswapCount': 0, 'tonswapXor': '0'},
                         'publicTonswapCampaignActivity': CAMPAIGN,
                         'price': {'block': done, 'pricesExact': {ASSETS[0]: price(done)}} if core else None}}
    name = query.split('data: ', 1)[1].split('(', 1)[0]
    kind = (re.search(r'type: \{equalTo: (\w+)\}', query) or [None, None])[1]
    if name == 'networkSnapshots' and kind == 'BLOCK':
        span = range(max(variables['first'], HISTORY_FLOOR), min(variables['last'], done) + 1)
        rows = [{'id': f'block-{h}', 'type': 'BLOCK', 'timestamp': stamp(h), 'transactions': h % 5, 'accountCreations': h % 3,
                 'bridgeIncomingTransactions': int(h % 50 == 0), 'swaps': int(h % 7 == 0), 'fees': str(h % 11)} for h in span]
    elif name == 'historyElements' and 'floor' in variables:
        rows = [{'id': f'0xb{h:063x}', 'blockHeight': h, 'timestamp': stamp(h), 'module': 'bridgeMultisig', 'method': 'asMulti',
                 'data': {'to': ASSETS[0]}} for h in range(HISTORY_FLOOR, done + 1) if h % 50 == 0 and stamp(h) > variables['floor']]
    elif name == 'historyElements':
        rows = [{'id': f'0x{h:064x}', 'blockHeight': h, 'timestamp': stamp(h), 'module': 'liquidityProxy', 'method': 'swap',
                 'dataAssets': list(ASSETS), 'data': {'amount': str(h)}} for h in reversed(heights(variables, done))
                if h % 7 == 0 and variables.get('asset') in ASSETS]
    elif name in ('networkSnapshots', 'assetSnapshots', 'poolSnapshots', 'orderBookSnapshots'):
        owner = {'networkSnapshots': ('network', 'all'), 'assetSnapshots': ('assetId', ASSETS[0]),
                 'poolSnapshots': ('poolId', POOL), 'orderBookSnapshots': ('orderBookId', BOOK)}[name]
        rows = buckets(kind, owner, name, variables, done) if variables.get('pool', POOL) == POOL else []
    elif name == 'assets':
        rows = [{'id': a, 'priceUSD': price(done), 'priceUSDExact': price(done), 'supply': str(done), 'liquidity': '1',
                 'priceChangeDay': float(price(max(h for h in range(done - 600, done + 1) if sampled(h))))} for a in ASSETS]
    elif name == 'orderBooks':
        rows = [{'id': BOOK, 'baseAssetId': ASSETS[0], 'quoteAssetId': ASSETS[1], 'price': price(done),
                 'priceChangeDay': float(price(max(h for h in range(done - 600, done + 1) if sampled(h))))}]
    elif name == 'poolXYKs':
        rows = [{'id': POOL, 'baseAssetId': ASSETS[0], 'targetAssetId': ASSETS[1]}]
    else:
        return {'errors': [{'message': 'the stand-in writer does not serve this read'}]}
    offset = int(variables.get('after') or 0)
    return {'data': {'data': {'nodes': rows[offset:offset + 100],
                              'pageInfo': {'hasNextPage': offset + 100 < len(rows), 'endCursor': str(offset + 100)}}}}


class Api(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, code, body, kind='application/json'):
        data = body.encode()
        self.send_response(code)
        self.send_header('content-type', kind)
        self.send_header('content-length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers.get('content-length', 0))) or b'{}')
        self.reply(200, json.dumps(answer(request.get('query', ''), request.get('variables') or {})))

    def do_GET(self):
        if self.path != '/metrics':
            return self.reply(404, '{}')
        with LOCK:
            lines = ([f'indexer_worker_stats_backlog_sessions_total {STATE["sessions"]}',
                      f'indexer_worker_stats_backlog_blocks_total {STATE["blocks"]}'] if STATE['sessions'] else [])
            if THRESHOLD:
                lines += [f'indexer_worker_stats_backlog_active {STATE["active"]}', f'indexer_worker_stats_core_refresh_owed {STATE["owed"]}']
        self.reply(200, '\n'.join(lines) + '\n', 'text/plain')


def stop(signum, frame):
    print('Received SIGTERM, shutting down combined Polkaswap indexer', flush=True)  # the combined writer's handler line
    STOPPING.set()


signal.signal(signal.SIGTERM, stop)
# The combined entry point serves the API (with /metrics) on HOST:PORT only.
threading.Thread(target=ThreadingHTTPServer((os.environ.get('HOST', '0.0.0.0'), int(os.environ['PORT'])), Api).serve_forever,
                 daemon=True).start()
follow()
# Graceful stop: the record in progress has completed; the process exits 0.
with LOCK:
    WAL.close()
os._exit(0)
