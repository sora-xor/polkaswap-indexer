"""Stand-ins for host-only Pi files that the private-rehearsal replica and its unit tests need.

Nothing here is used on Pi. Each stand-in has the structure the real controller code reads, so the controller's own
`private_drop()`, `override()`, `preflight()`, `verify_incoming_clone()` and `clone.py` run unchanged against it.
"""
import hashlib
import json
import struct

FIRST, END = 27_720_478, 28_191_816


def sha(data):
    return hashlib.sha256(data).hexdigest()


def rewritten_layers(h):
    """Layers whose production preflight private_drop() rewrites, in drop-in order."""
    return [layer for layer in h.incoming_chain(h.BRIDGE_RUNTIME)
            if layer not in (h.WITNESS_RUNTIME, h.BRIDGE_RUNTIME, h.BACKLOG_RUNTIME)]


def production_preflight(h, layer):
    """The one production preflight line private_drop() requires in a layer's drop-in (mirrors its selection)."""
    if layer.account_stage is not None:
        if layer.upgrades:
            program, argument = layer.app / 'ops/preflight.py', layer.upgrades.sha256
        elif layer.creations:
            program, argument = layer.app / 'ops/preflight.py', layer.creations.sha256
        elif layer.counters:
            program, argument = (layer.counters.extension_stage or layer.app) / 'ops/preflight.py', layer.counters.sha256
        else:
            program = (layer.complete.stage if layer.complete else layer.account_stage) / 'ops/preflight.py'
            argument = layer.incoming_manifest_sha if layer.complete else layer.earlier_account_sha
    else:
        program = layer.app / 'ops/preflight.py'
        argument = layer.runtime_sha if layer is h.INCOMING_RUNTIME else (layer.earlier_account_sha or layer.incoming_manifest_sha)
    return program, f'ExecStartPre=/usr/bin/python3 -I {program} {argument} production\n'


def incoming_environment(h, layer):
    """Unit-level environment the inherited private preflights read (production supplies it from each layer's env file)."""
    if layer is h.EXTENDED_RUNTIME:
        evidence = h.INCOMING_RUNTIME.app / 'inputs' / h.EXTENDED_PIN / 'manifest.json'
        return {'STATS_INCOMING_BRIDGE_FILE': str(evidence), 'STATS_INCOMING_BRIDGE_SHA256': h.EXTENDED_PIN}
    if layer is h.PARTICIPATION_RUNTIME:
        path = layer.app / 'inputs' / layer.earlier_account_sha / 'manifest.json'
        return {'STATS_EARLIER_ACCOUNT_FILE': str(path), 'STATS_EARLIER_ACCOUNT_SHA256': layer.earlier_account_sha}
    return {}


def dropin(h, name):
    """A stand-in for one host-only drop-in: its production preflight and unit environment, and no start command."""
    lines = ['[Service]', f'# private-rehearsal stand-in for host-only {name}']
    for layer in rewritten_layers(h):
        if layer.drop_name == name:
            lines += [f'Environment={key}={value}' for key, value in incoming_environment(h, layer).items()]
            lines.append(production_preflight(h, layer)[1].rstrip('\n'))
            break
    return ('\n'.join(lines) + '\n').encode()


def kasumi_generation(database_id, sequence=7, runs=((0, 5), (1, 3))):
    """A KSLIVE03 manifest generation as clone.py reads it: runs, one WAL, and the checksum trailer."""
    body = b'KSLIVE03' + struct.pack('<QQ', len(runs), sequence) + bytes.fromhex(database_id) + b'\0' * 8
    for tier, number in runs:
        body += struct.pack('<QQ', tier, number) + b'\0' * 32
    manifest = body + hashlib.sha256(body).digest()
    files = {f'.kasumi-{database_id}-run-{number}-{tier}': f'run {number} tier {tier}\n'.encode() * 64 for tier, number in runs}
    files[f'.kasumi-{database_id}-wal-{sequence}-{runs[0][0]}'] = b'wal\n' * 32
    return manifest, files


def campaign_stage(h, package_end=END, previous_end=28_000_000):
    """A stand-in final campaign stage that the controller's bounded preflight accepts; returns (pin, files)."""
    source = json.dumps({'schema': 'private-rehearsal-stand-in-source', 'note': 'host-only source receipt'}).encode() + b'\n'
    approval = json.dumps({'schema': 'private-rehearsal-stand-in-approval'}).encode() + b'\n'
    served = json.dumps({'schema': 'pi-historical-burn-campaign-prefix-v1', 'standIn': True, 'startBlock': FIRST,
                         'throughBlock': package_end, 'throughTimestamp': 1_762_000_000, 'burnCount': 1, 'burnedXor': '1',
                         'tonswapCount': 0, 'tonswapXor': '0', 'sourceSha256': sha(source)}, sort_keys=True).encode()
    pin = sha(served)
    stage = h.STAGES / pin
    ref = {'package': f'campaign-proof-{FIRST}-{package_end}-standin', 'pin': pin, 'sourceSha256': sha(source),
           'approvalSha256': sha(approval), 'runtime': h.RUNTIME, 'databaseId': h.DB_ID, 'end': package_end,
           'previous': f'campaign-proof-{FIRST}-{previous_end}-standin', 'previousPin': 'f' * 64, 'previousEnd': previous_end}
    env = f'PUBLIC_TONSWAP_CAMPAIGN_PATH={stage}/served-prefix.json\nPUBLIC_TONSWAP_CAMPAIGN_SHA256={pin}\n'.encode()
    return pin, {'served-prefix.json': served, 'source-receipt.json': source, 'approval.json': approval,
                 'stage.json': (json.dumps(ref, sort_keys=True) + '\n').encode(), 'campaign.env': env}


def incoming_fixtures(h, permanent_inode):
    """Host-only inputs verify_incoming_clone() reads for the three original incoming layers; returns {path: bytes}."""
    files = {}
    package = {'package.json': 'a' * 64, 'yarn.lock': 'b' * 64}
    common = {'databaseId': h.DB_ID, 'permanentInode': permanent_inode, 'files': package, 'overlay': {}}
    files[h.INCOMING_RUNTIME.app / 'ops/runtime.json'] = {**common, 'sourceCommit': 'stand-in-106'}
    files[h.EXTENDED_RUNTIME.app / 'ops/runtime.json'] = {**common, 'sourceCommit': 'stand-in-107',
                                                          'previousRuntimeSha256': h.INCOMING_RUNTIME.runtime_sha}
    files[h.PARTICIPATION_RUNTIME.app / 'ops/runtime.json'] = {**common, 'sourceBase': 'stand-in-107', 'sourceCommit': 'stand-in-108',
                                                               'previousRuntimeSha256': h.EXTENDED_RUNTIME.runtime_sha}
    files[h.PARTICIPATION_RUNTIME.app / 'inputs' / h.PARTICIPATION_PIN / 'manifest.json'] = {
        'throughBlock': 28309560, 'throughHash': '0x478f214dc215753a5ee9222b26438314e0cc1e4c98ded30dc0f69e4d7bb4d4b9',
        'witnessSha256': '6cb68e586f1fb31823f27c96d9f6a6081a89e10035ce22f378207ca5875d0929', 'standIn': True}
    evidence = h.INCOMING_RUNTIME.app / 'inputs' / h.EXTENDED_PIN
    source = b'{"standIn": true}\n'
    files[evidence / 'source.json'] = source
    files[evidence / 'manifest.json'] = {'predicateSha256': 'b8b71dc36ba8480ce9b2d6d142f0158195480d63368c471c1e481f52fbf4d8ee',
                                         'sourceSha256': sha(source), 'standIn': True}
    return {path: value if isinstance(value, bytes) else (json.dumps(value, sort_keys=True) + '\n').encode()
            for path, value in files.items()}
