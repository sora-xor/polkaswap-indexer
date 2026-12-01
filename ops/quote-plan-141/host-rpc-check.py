"""Repeat the quote witness's own storage reads for one reviewed plan through the Pi host's RPC gateway.

Read-only and standard library only. ``full_before_campaign.verified_prices`` reads the chain through
``http://127.0.0.1:9949``. At the plan's own block this check performs the same reads: ``:code``, asset
metadata digests, XYK reserves, and for every order book its price levels, order-id vectors and referenced
120-byte limit orders at the witness's fixed byte offsets (apart from the API book status, which it reads
separately). The review's two public nodes and the verifier's actual gateway can then be compared.

Usage: python3 -I host-rpc-check.py <quote-oracle.json> <sha256>
"""
import hashlib
import json
import sys
import urllib.request

RPC = 'http://127.0.0.1:9949'
CODE_KEY = '0x3a636f6465'
LIMIT_PREFIX = '0x4e04d9c3cc1e5a471e23399df978ca14489946c8ce2752c0ebce53f167f6ef2e'


def rpc(method, params):
    body = json.dumps({'jsonrpc': '2.0', 'id': 1, 'method': method, 'params': params}).encode()
    request = urllib.request.Request(RPC, data=body, headers={'Content-Type': 'application/json'})
    with urllib.request.urlopen(request, timeout=30) as response:
        reply = json.load(response)
    if 'error' in reply:
        raise RuntimeError(method + ' failed: ' + str(reply['error'])[:200])
    return reply['result']


def check(path, pin):
    raw = open(path, 'rb').read()
    if hashlib.sha256(raw).hexdigest() != pin:
        raise ValueError('plan pin differs')
    plan = json.loads(raw)
    block = rpc('chain_getBlockHash', [plan['height']])
    if block != plan['block']:
        raise ValueError('gateway block differs from the reviewed block')
    if rpc('state_getStorageHash', [CODE_KEY, block]) != plan['codeHash']:
        raise ValueError('gateway runtime differs from the reviewed runtime')
    for asset, meta in plan['metadata'].items():
        if rpc('state_getStorageHash', [meta['key'], block]) != meta['digest']:
            raise ValueError('asset metadata digest differs: ' + asset)
    reserves = {}
    for pool in plan['pools'] + sum(plan['pathKeys'].values(), []):
        value = bytes.fromhex(rpc('state_getStorage', [pool['key'], block])[2:])
        if len(value) != 32:
            raise ValueError('unexpected XYK reserve shape')
        reserves[pool['base'] + '-' + pool['target']] = [str(int.from_bytes(value[:16], 'little')),
                                                         str(int.from_bytes(value[16:], 'little'))]
    books = {}
    for book in plan['books']:
        bids = side(book['bidPrefix'], 0, plan['height'], block)
        asks = side(book['askPrefix'], 1, plan['height'], block)
        books[book['id']] = {'bidLevels': bids['levels'], 'askLevels': asks['levels'], 'orders': bids['orders'] + asks['orders'],
                             'missingOrders': bids['missing'] + asks['missing'], 'liveBids': bids['live'], 'liveAsks': asks['live']}
    return {'schema': 'pi-quote-plan-host-rpc-check-v2', 'rpc': RPC, 'planSha256': pin, 'height': plan['height'],
            'block': block, 'codeHash': plan['codeHash'], 'assetDigestsMatched': len(plan['metadata']),
            'reserves': reserves, 'books': books, 'passed': True}


def side(prefix, flag, height, block):
    """The witness's levels(): price keys, order-id vectors and 120-byte limit orders at its fixed offsets."""
    keys = rpc('state_getKeysPaged', [prefix, 256, None, block])
    if len(keys) >= 256:
        raise ValueError('order-book sample would truncate')
    result = {'levels': 0, 'orders': 0, 'missing': 0, 'live': []}
    for key in keys:
        value = bytes.fromhex(rpc('state_getStorage', [key, block])[2:])
        extra = bytes.fromhex(key[len(prefix):])
        if len(extra) != 33 or not value or extra[-1] not in (0, 1) or \
                hashlib.blake2b(extra[16:], digest_size=16).digest() != extra[:16]:
            raise ValueError('unsupported book encoding')
        mode = value[0] & 3
        width = (1, 2, 4)[mode] if mode < 3 else 0
        count = int.from_bytes(value[:width], 'little') >> 2 if width else -1
        if not 0 <= count <= 4096 or len(value) != width + 16 * count:
            raise ValueError('invalid order refs')
        result['levels'] += 1
        for index in range(count):
            order_id = value[width + index * 16:width + (index + 1) * 16]
            suffix = hashlib.blake2b(order_id, digest_size=16).hexdigest() + order_id.hex()
            raw = rpc('state_getStorage', [LIMIT_PREFIX + prefix[66:] + suffix, block])
            if raw is None:
                result['missing'] += 1
                continue
            order = bytes.fromhex(raw[2:])
            if len(order) != 120:
                raise ValueError('unsupported limit order encoding')
            result['orders'] += 1
            if (order_id == order[:16] and order[48] == flag and order[49:66] == extra[16:] and extra[-1] == 1
                    and int.from_bytes(order[83:99], 'little') > 0 and int.from_bytes(order[116:120], 'little') > height):
                result['live'].append(str(int.from_bytes(extra[16:32], 'little')))
                break
    return result


if __name__ == '__main__':
    print(json.dumps(check(sys.argv[1], sys.argv[2]), indent=2, sort_keys=True))
