"""Verify a finite, owner-free TONSWAP aggregate before moving the public data pointer.

No package code is executed. A separately installed offline verifier certifies the native
ordered-trie, state and receipt replay on Pi. Its root-owned completion receipt outside
the candidate binds both hosts' raw-source hashes, the complete archive and the exact
cold-verifier program. This reader also rechecks both Timestamp proofs at each boundary.
"""
from contextlib import contextmanager
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import subprocess
import tarfile

BASE = Path('/srv/services/pi-stats-recovery-20261107')
FIRST, LAST = 27_720_478, 28_191_816
FIRST_HASH_PARENT = '0xcaf4231966207e54f02119a3f9eb3dc60063dbbd8edf7887b0071b788492beaf'
GENESIS = '0x7e4e32d0feafd4f9c9414b0be86373f9a1efa904809b683453a9af6856d38ad5'
POLICY = '0x1f4e11427a9c0a61a4868af40c9e0bdf263bb44a9ee59886a537c52164f3cdbb'
ADMISSION = '8808d6db905f40c8adb4dffa4d850eb05d2ccc035c7b8a02e6e64e250e8f1f99'
CHECKPOINT = {'height': LAST + 1, 'hash': '0x7f7c253fa72f32e7b03f32bdc9ae456fd7174fb131b689be6d876006124129f0'}
NATIVE = BASE / 'burn-activity-20261109/backfill/pi-burn-evidence'
NATIVE_PIN = '4164d5c3a7ad9c6be82b29f650dea708636d9465428aa26a6f7b4824d11aeaa8'
TIMESTAMP = '0xf0c365c3cf59d671eb72da0e7a4113c49f1f0515f462cdcf84e0f1d6045dfcbb'
EXTRACTOR_COMMIT = '4868a48988f3bcafdfeb9e54ea8b01013d827596'
# The original 8,192-block file was reproduced before the data-only admission scheme.
BOOTSTRAP_END = 27_728_669
BOOTSTRAP = {
    'archive': 'cd0070f6522bd6fded7b9b98abafe855453033af25c0e84244e310f0e4e25b6f',
    'manifest': '1b5d65a120f725904c710976ee872cd7da13c08c862b4fe6d99caa99527c2732',
    'source': 'd56698d90026912437caae9ec1f961279f64fbd7425f2d597e33ec05bff14bee',
}
ARCHIVE_LIMIT = 8 << 30
SIDECAR_LIMIT = 64 << 20
ARCHIVE_NAME = 'campaign-evidence.tar'
FILENAME = re.compile(r'campaign-proof-27720478-([1-9][0-9]{7})-([A-Za-z0-9][A-Za-z0-9._-]{0,63})')
SHA = re.compile(r'[0-9a-f]{64}')
HASH = re.compile(r'0x[0-9a-f]{64}')
QUANTITY = re.compile(r'(?:0|[1-9][0-9]{0,47})(?:\.[0-9]{0,17}[1-9])?')
MANIFEST_FIELDS = set('schema genesisHash policyHash admissionDigest startBlock startParentHash throughBlock throughHash throughTimestamp burnCount burnedXor tonswapCount tonswapXor sourceSha256'.split())
# Independent scope-specific pins are derived from the approved extractor checkout
# and the executed Wasm metadata witnesses retained in the public vault evidence.
EXTRACTOR_PINS = {
    "dist/src/burn-history-extraction.js": "5b6a0425b9f34dc3571e4f0f3236d37715744508a54431a1bf2f6c0af5bf160c",
    "dist/src/runtime/sora-legacy-types.json": "b522e7d503ad0ec6d9467f5413ee325e87155d6af83697f6dd22dc24d60129f1",
    "dist/src/scale-block.js": "b06fea7f24ead438cd2a1fc57c255a08ec9d8a0796c54e5b854f7b14263e219b",
    "dist/src/worker/chain.js": "a6ad9ba4cfaf6e2ab0af03b0151e8366caf8d3b3ccc1de3856378658460f2ba4",
    "src/burn-history-extraction.ts": "ea501cda6315fdd257c10be5020e8e15b0902938b59256c8c3e7d9d2a7a09ecf",
    "src/runtime/sora-legacy-types.json": "b522e7d503ad0ec6d9467f5413ee325e87155d6af83697f6dd22dc24d60129f1",
    "src/scale-block.ts": "61d4e5e6fb2b91499dc50a59113bedd71c16c68d2729563bb33ff12d778a09c5",
    "src/worker/chain.ts": "2c6588b4929c97e673170aaabba06140ffb4d15fd63c0ffb2f4fc10c9393c5cf"
}
METADATA_PINS = {
    "0x05993f1bd2a3bd4ec7c8c25a8363a52baf0c9fa42cedebc54083962a5502a8f5": "0xc1210d4a611d3bf256886e1afb5617d9e6a33c6965a96b7c9a00cc4ec6add6ac",
    "0x14da7b3f02562b5791f3698c4ad8d58164cc16968cd7aa636d2cdde3553c725b": "0x4d7ebf0d586c7bb477df60059a014df55d339aa799699e1cfca133d9638fb482",
    "0x1664074bdf0cad8d851c5082d303a37ab45b3580ec9f824faa2fea337aa43f42": "0x5aa0e309683655d8d760ac32bc2a957901b5a825f39b9c03dd66a4799d9e31e7",
    "0x18c16ce26f9a3370655c799ec70a12b8e3f91a6061b208264c5f289d6dc6a682": "0x44c3b6f9687c2b2a19a330d3ee2a3d279605a423b37fd3a04744e9dfc1220a2a",
    "0x265fc9eb37dab0cb4a366ab37c3b8ff7da71ee81f1d0ee79163462b737dec07c": "0x39822500d16c6122b37a10dd33f44d9241a4f8fb2557018783087c79353fd43e",
    "0x2827349a8af40d0aac0643b2eabdb3fb7677b57d2341f631eac8fc8c258b6508": "0x726bc6748fae9dfbd8521d103e30270fc577dfe1dfc6c1b73a06b09f31ba7cff",
    "0x36854d8deaaf3ed9353e238ea719474dbc4b3ffb49a36575bde8bff6b0b372a8": "0x8bc2122c47714388c9244094ecdfbdde84ab1008ae4eb5c0540d5173408ae365",
    "0x4e0e0bcee83661a9f2ccf0f792f0488e153e7b88763f4309792442f0787cf06a": "0x0dc279e21a21798013eecf0620a55cab2024105cabfc7667c65867e24dd8b606",
    "0x53729623c743764400eb7bdbc425c95adeda6fca4063d5675f7ba850590a79d6": "0xd202def8f6229cb3ada6151881749a5e765e5d8900295a38542ebe112be621d0",
    "0x5461c07c586aae0aeb7400fc2e6558ac611cbddf9b347a041ee7eef8ffd62611": "0x31980d21a2b220df9de474786e2f42ba440e23cc72b416febdc10861b0a4cc04",
    "0x5ffc723f9195d9ee4056805f66c480b9e94ee27e7aee7a2838c61e796fe306db": "0x3951d167b636651e87a0cc58b27d43e66159cab30f93e6f34a7f49fa971c60cb",
    "0x710143cd018bb655074a294014a882561c351f71370179f937fd306ed03768ba": "0x37e27a6eaf28e8703237ca072ad44882d786b9c5819ad7c4b6d0d030ff69dca5",
    "0x7475301b5ca898cedef2d58ac1d4038c9de5069d55968848b48f0f47b63ae67c": "0xad4c7af8a2a425fe03a5f4b76ec0116808255cdbfa44e8f53922c9c77d402f7e",
    "0x891fe7b6fbcf940f57408059f28aacf6d7e0b8ee0fd9c8860871028a4021ffb4": "0x6f5e29927b94da71ad33e6a8aa4f8089413156262ae38d86ebd6d3e50bb72ddd",
    "0x8b2a6cd01506ce2c70dfeded1b00b58544ed57554d4a814bbc6efe316e065a8d": "0xc2aae2fbdfe04782eeab492aaadec3ec34e2c8631dbdcd9a6271afd48b275749",
    "0xa3c4a833aff73bbbb05a2233f8d1d15222a8e019e1a6b6661e5181c3c14114e1": "0x9a870c166f643b11c8ff9c59b3ac4f423afc33ca20e8af6fc88adc6b745e70ed",
    "0xa9c079a9ac109ce009a229d2bcc715321d62a1006384d0f3683819f1c9a8867e": "0x4a46d70ca0110f41cfb1dfb29419ae61921fc38ad5697084ec54d109b96afce0",
    "0xc8eef964ffe3b52946b7c2c94d43363df42ed5b73d70b433171ac87dd756019e": "0x36e11030a382ed6d59e34fcba800b6b30fd331ae44938db11b60bc24b4d043a3",
    "0xcc1555a4da946cae6d76b3f8247c20083bbd0d255bdea7d514b4f5d8f53c1f8e": "0x0a87825fa28c06d7fde2b2e7413b8fade5a1fdf32fa79f25c009f59fccab1495",
    "0xcfcc92467e576a6d4fc61da7aaa4777c5245ab253a932b85beca39a2c46e075f": "0xcc6be2d2f57e4c687cb87af978b129ea35a0d2908e23cb3f5cfebf36d1befa93",
    "0xd8f1439d539878bc776d3145003635141dfc7aa626c186f94290e253ec7e6128": "0xc06263b18625af82a98cfc790b3280f9f479e5b2b7585bb9eb5c8779bb9c85a2",
    "0xddf6e7bbf7dacea8a0469841703b1a55b6f08238c5ad2afb53abb4eade480e3a": "0x5c2ae18b236e748aa30c524761084c9fe043c169c59b01715d9d82a687f383fd",
    "0xeed3f8bff2acb29465b072553bc8ec082718b714c53907e69337ea8e15d1df43": "0x719417b85ebb9e985b475bad8a1a433385ab0b2c940e6627d40e39e50b80e13a",
    "0xf062ed07861255f5ec443930de9c5066d1e4133036126d48462c8e233a75f27e": "0x4fee35107ef3b5d4092610f72aeabf61efe4dbd4b51099047311f788e582fe8f",
    "0xf362ca5c406e4ef2a2ed80130934e41b2b209a9694ff3f5839beff7ec3a03b9c": "0xdaae7e24f052b2bb600d42542f05ca7ce533837fde7b87391abf578dbc87f60d"
}
INITIAL_COLD_VERIFIER = '6f9746807c39db5c539bfeb7f34d702e89a2a3dde4a636b3485a8f0f41684036'
INITIAL_EXTENSION_MANIFEST = 'd9fef10ceffff9506be133746dda9ad6a2d97596ef9f6a0a268d85e9dea96879'
# This version accepts complete pages and the sole legal final partial page.
# It contains no checkpoint-specific package/total pins.
GENERAL_COLD_VERIFIER = 'b487ee95ad7b3da0d6281add96bb22c15e566b57cfe45b482618ddf981cc7ee0'
MILLISECOND_COLD_VERIFIER = 'c30a66db48f642a487aa0294e64b4d5dbdba33dc47037b98b7b4fcd13294ab05'
CAMPAIGN_COLD_VERIFIER = '8b1823823ee50e4bb37020d180a67ecd898a45b4b505058b804c51b84db34c22'
CAMPAIGN_ROSTER = '2ff3613ad83db10b499e9b47738fdec932877449700463ab2ab6e9ab1c1689a5'
CAMPAIGN_CERTIFICATES = 'dc09dd50dcaa8730f542731d9d1b161512a3fafdc435126f9e6a824167321c4f'
CAMPAIGN_V4_MIN_END = 27_851_549
COLD_VERIFIER_PINS = frozenset({
    INITIAL_COLD_VERIFIER, GENERAL_COLD_VERIFIER, MILLISECOND_COLD_VERIFIER, CAMPAIGN_COLD_VERIFIER,
})
METADATA_ROSTER_SHA256 = '6a1104c813c86cd6149e1db3a673ae8e2800e4cb32e6ee1affd1e9d21ea14d1e'


class InvalidEvidence(ValueError):
    """A fixed, non-identifying reason safe to include in operator receipts."""


def require(condition, message):
    if not condition:
        raise InvalidEvidence(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def hexhash(data):
    return '0x' + hashlib.blake2b(data, digest_size=32).hexdigest()


def json_object(raw):
    """Reject duplicate keys and non-standard numbers before deciding scope or comparing pins."""
    def pairs(entries):
        obj = dict(entries)
        require(len(obj) == len(entries), 'duplicate JSON key')
        return obj

    def nonfinite(_):
        raise ValueError('non-finite JSON number')

    result = json.loads(raw.decode('utf-8'), object_pairs_hook=pairs, parse_constant=nonfinite)
    require(type(result) is dict, 'expected JSON object')
    return result


def canonical(obj):
    return json.dumps(obj, ensure_ascii=True, sort_keys=True, separators=(',', ':')).encode()


def integer(value, lo, hi):
    return type(value) is int and lo <= value <= hi


def amount(value):
    require(type(value) is str and QUANTITY.fullmatch(value), 'invalid exact XOR amount')
    whole, _, frac = value.partition('.')
    return int(whole) * 10**18 + int(frac.ljust(18, '0'))


def sha_field(value):
    require(type(value) is str and SHA.fullmatch(value), 'invalid SHA-256')


def hash_field(value):
    require(type(value) is str and HASH.fullmatch(value) and int(value[2:], 16), 'invalid chain hash')


def check_owner(st):
    require(st.st_uid == 0 and not (st.st_mode & 0o022), 'evidence path is writable or not root-owned')


def secure_dir(path):
    """Every ancestor is immutable to the worker; no symlinks or escaping components."""
    require(path.is_absolute() and '..' not in path.parts, 'invalid absolute evidence path')
    for item in reversed((path, *path.parents)):
        st = item.lstat()
        check_owner(st)
        require(stat.S_ISDIR(st.st_mode), 'expected real evidence directory')


@contextmanager
def open_regular(path, limit):
    secure_dir(path.parent)
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW | os.O_CLOEXEC)
    with os.fdopen(fd, 'rb') as stream:
        st = os.fstat(fd)
        check_owner(st)
        require(stat.S_ISREG(st.st_mode) and 0 < st.st_size <= limit, 'invalid evidence file or size')
        yield stream
        end = os.fstat(fd)
        require((st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns) ==
                (end.st_dev, end.st_ino, end.st_size, end.st_mtime_ns, end.st_ctime_ns), 'evidence changed during read')


def read_file(path, limit=SIDECAR_LIMIT):
    with open_regular(path, limit) as stream:
        return stream.read()


def file_hash(stream):
    h = hashlib.sha256()
    for block in iter(lambda: stream.read(1 << 20), b''):
        h.update(block)
    return h.hexdigest()


def package_end(path):
    match = FILENAME.fullmatch(path.name)
    require(path.parent == BASE and match, 'unexpected package location')
    end = int(match.group(1))
    require(BOOTSTRAP_END <= end <= LAST, 'package height outside historical coverage')
    require(end == LAST or (end-FIRST+1) % 16 == 0, 'partial intermediate proof page')
    return end


def verify_manifest(m, end):
    require(set(m) == MANIFEST_FIELDS and m['schema'] == 'pi-historical-burn-campaign-prefix-v1', 'invalid public manifest')
    require((m['genesisHash'], m['policyHash'], m['admissionDigest'], m['startParentHash']) ==
            (GENESIS, POLICY, ADMISSION, FIRST_HASH_PARENT), 'incorrect recovery identity')
    require(integer(m['startBlock'], FIRST, FIRST) and integer(m['throughBlock'], end, end), 'incorrect interval')
    require(integer(m['throughTimestamp'], 1_789_952_064, 2**31-1), 'invalid through timestamp')
    hash_field(m['throughHash'])
    sha_field(m['sourceSha256'])
    require(integer(m['burnCount'], 0, 2**31-1) and integer(m['tonswapCount'], 0, m['burnCount']),
            'invalid event counts')
    direct, marked = amount(m['burnedXor']), amount(m['tonswapXor'])
    require(marked <= direct and (m['burnCount'] or direct == 0) and (m['tonswapCount'] or marked == 0),
            'invalid event amounts')


def checked_equal(record, fields, message):
    require(isinstance(record, dict), message)
    for name, value in fields.items():
        require(name in record and type(record[name]) is type(value) and record[name] == value, message)


def archive_members(stream):
    """Hash streamed regular files; retain only bounded verification metadata in memory."""
    members = {}
    blake = {}
    contents = {}
    stream.seek(0)
    with tarfile.open(fileobj=stream, mode='r|') as outer:
        for entry in outer:
            n = entry.name
            path = PurePosixPath(n)
            require(len(members) < 4096 and entry.isreg() and not entry.pax_headers and
                    not path.is_absolute() and str(path) == n and '..' not in path.parts and
                    re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._/-]{0,195}', n), 'invalid archive member')
            require(0 < entry.size <= ARCHIVE_LIMIT and n not in members, 'duplicate or oversized member')
            keep = n in {'campaign-prefix.json','campaign-source-receipt.json','campaign-headers-pi.json',
                         'campaign-headers-mof2.json','decoded-subset.json','retained-slice.json','previous-campaign-source-receipt.json'}
            require(not keep or entry.size <= SIDECAR_LIMIT, 'oversized archive metadata')
            b = hashlib.blake2b(digest_size=32) if n.startswith('metadata/') else None
            sha = hashlib.sha256()
            raw = bytearray()
            size = 0
            with outer.extractfile(entry) as f:
                for part in iter(lambda: f.read(1 << 20), b''):
                    size += len(part)
                    sha.update(part)
                    if keep:
                        raw.extend(part)
                    if b is not None:
                        b.update(part)
            require(size == entry.size, 'truncated archive member')
            members[n] = (sha.hexdigest(), size)
            if b is not None:
                blake[n] = '0x' + b.hexdigest()
            if keep:
                contents[n] = bytes(raw)
    return members, blake, contents


def compact(n):
    require(integer(n, 0, (1 << 30)-1), 'invalid SCALE length')
    if n < 64:
        return bytes([n << 2])
    if n < 16384:
        return ((n << 2) | 1).to_bytes(2, 'little')
    return ((n << 2) | 2).to_bytes(4, 'little')


def substrate_header_hash(h):
    for name in ('parentHash','stateRoot','extrinsicsRoot'):
        hash_field(h[name])
    logs = h['digest']['logs']
    require(isinstance(logs, list) and len(logs) <= 256, 'invalid digest')
    for item in logs:
        require(isinstance(item, str) and re.fullmatch(r'0x(?:[0-9a-f]{2})+', item), 'invalid digest log')
    raw = bytes.fromhex(h['parentHash'][2:]) + compact(int(h['number'], 16))
    raw += bytes.fromhex(h['stateRoot'][2:]) + bytes.fromhex(h['extrinsicsRoot'][2:]) + compact(len(logs))
    return hexhash(raw + b''.join(bytes.fromhex(item[2:]) for item in logs))


def timestamp_proofs(requests):
    with open_regular(NATIVE, 16 << 20) as binary:
        require(file_hash(binary) == NATIVE_PIN, 'wrong native proof verifier')
    wire = canonical(requests) + b'\n'
    result = subprocess.run([str(NATIVE)], input=wire, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            cwd='/', env={'LANG':'C'}, timeout=60)
    require(result.returncode == 0 and len(result.stdout) <= 8192, 'timestamp proof rejected')
    answers = json.loads(result.stdout)
    require(isinstance(answers,list) and len(answers) == len(requests), 'missing timestamp proof answer')
    values = []
    for answer in answers:
        value = answer.get('values')
        require(type(value) is list and len(value) == 1 and isinstance(value[0],str) and
                re.fullmatch(r'0x[0-9a-f]{16}',value[0]), 'invalid Timestamp.Now encoding')
        values.append(int.from_bytes(bytes.fromhex(value[0][2:]),'little'))
    return values


def verify_witnesses(w, source, m, previous_end):
    end = m['throughBlock']
    heights = sorted({FIRST-1, FIRST, end, *range(FIRST+15,end+1,16)})
    required_times = sorted({FIRST-1, FIRST, end, previous_end})
    queries, expected = [], []
    common_hashes = None
    for host in ('pi','mof2'):
        witness = w[host]
        checked_equal(witness, {'checkpoint':LAST+1,'checkpointHash':CHECKPOINT['hash'],'heights':heights}, 'invalid archive anchor')
        hashes = witness['hashes']
        require(isinstance(hashes,dict) and set(hashes) == {str(h) for h in heights}, 'incomplete archive hash inventory')
        for h in hashes.values():
            hash_field(h)
        require(hashes[str(FIRST-1)]==FIRST_HASH_PARENT and hashes[str(end)]==m['throughHash'], 'incorrect archive boundary')
        require(digest(canonical(hashes)) == source['headerBoundariesSha256'], 'incorrect header inventory digest')
        if common_hashes is not None:
            require(hashes == common_hashes, 'archive endpoints disagree')
        common_hashes = hashes
        times = witness['timestamps']
        require(type(times) is dict and set(times) == {str(n) for n in required_times}, 'right timestamps not witnessed')
        for n in required_times:
            row = times[str(n)]
            hdr, proof = row['header'], row['proof']
            hh = hashes[str(n)]
            require(substrate_header_hash(hdr)==hh and int(hdr['number'],16)==n and
                    proof['at']==row['hash']==hh and hdr['parentHash']==row['parentHash'], 'timestamp header mismatch')
            require(integer(row['milliseconds'],1,2**53-1), 'invalid timestamp')
            require(isinstance(proof['proof'],list) and 0 < len(proof['proof']) <= 2048 and all(
                isinstance(x,str) and re.fullmatch(r'0x(?:[0-9a-f]{2})+',x) for x in proof['proof']), 'malformed timestamp proof')
            queries.append({'stateRoot':hdr['stateRoot'],'proof':proof['proof'],'keys':[TIMESTAMP]})
            expected.append(row['milliseconds'])
        require(times[str(FIRST)]['parentHash']==FIRST_HASH_PARENT and
                times[str(FIRST)]['milliseconds']//1000==source['firstTimestamp'] and
                times[str(end)]['milliseconds']//1000==m['throughTimestamp'],'timestamp scope differs')
    require(timestamp_proofs(queries)==expected and expected[:len(required_times)]==expected[len(required_times):],
            'proven archive timestamps differ')
    return w['pi']['timestamps'][str(previous_end)]


@dataclass(frozen=True)
class Package:
    manifest: dict
    sha256: str
    source: dict
    decoded: dict
    archive_pin: str
    prior: dict | None
    prior_timestamp: dict
    exact_timestamps: dict


def prior_summary(p):
    """The previous archive is compared at its exact final block during the new cold replay."""
    m, s = p.manifest, p.source
    return {
        'manifestSha256': p.sha256, 'sourceSha256': m['sourceSha256'],
        **{k:m[k] for k in ('startBlock','throughBlock','throughHash','throughTimestamp','burnCount','burnedXor','tonswapCount','tonswapXor')},
        'distinctTransactions':s['distinctTransactions'],
        'receiptIndexDigest': s['receiptIndexDigest'],
        'headerHashesSha256': p.decoded['headerHashesSha256'],
        **{k:s['native'][k] for k in ('nativePageChainSha256','compressedPageChainSha256')},
    }


def verify_retention(att, pin, m, archive_pin, archive_bytes, native, offline_bytes, prior_pin):
    require(att['offlineScriptSha256'] in COLD_VERIFIER_PINS, 'unreviewed cold verifier')
    if att['offlineScriptSha256'] == INITIAL_COLD_VERIFIER:
        require(pin == INITIAL_EXTENSION_MANIFEST, 'initial cold verifier is scoped to its reviewed package')
    if att['offlineScriptSha256'] == CAMPAIGN_COLD_VERIFIER:
        require(CAMPAIGN_V4_MIN_END <= m['throughBlock'] <= LAST, 'campaign cold verifier outside reviewed interval')
    checked_equal(att, {
        'manifestSha256':pin,'sourceSha256':m['sourceSha256'],'archiveSha256':archive_pin,
        'archiveBytes':archive_bytes,'piArchiveSha256':archive_pin,
        'offlineSha256':digest(offline_bytes),'verifiedThrough':m['throughBlock'],
        'previousManifestSha256':prior_pin,'networkAccess':False,
        'piRawSourceSha256':native['sourceTarSha256'],'mof2RawSourceSha256':native['sourceTarSha256'],
        'rawSourceBytes':native['sourceTarBytes'],
    }, 'external retention or isolated verifier completion mismatch')


def verify_cold(offline, att, m, s, decoded, prior):
    blocks = m['throughBlock'] - FIRST + 1
    checked_equal(offline, {
        'inputBundleSha256':att['archiveSha256'],'offlineScriptSha256':att['offlineScriptSha256'],
        'sourceManifestSha256':att['manifestSha256'],'sourceSha256':m['sourceSha256'],
        'nativeVerifiedBlocks':blocks,'decodedBlocks':blocks,'pageCount':(blocks+15)//16,
        'headerHash':m['throughHash'],'receiptIndexDigest':s['receiptIndexDigest'],
        'distinctTransactions':s['distinctTransactions'],'directBurns':m['burnCount'],
        'directXor':m['burnedXor'],'tonswapBurns':m['tonswapCount'],'tonswapXor':m['tonswapXor'],
        'networkAccess':False,
    }, 'offline native replay differs from retained inputs')
    checked_equal(offline['previousProof'],{k:v for k,v in prior.items() if k != 'startBlock'},
                  'offline proof of prior extent differs')
    metadata = {'metadataWitnessesSha256': METADATA_ROSTER_SHA256}
    if att['offlineScriptSha256'] == CAMPAIGN_COLD_VERIFIER:
        metadata = {'metadataWitnessesSha256': CAMPAIGN_ROSTER, 'campaignRuntimeCertificatesSha256': CAMPAIGN_CERTIFICATES}
    checked_equal(offline,{
        'nativeSha256':NATIVE_PIN,'extractorCommit':EXTRACTOR_COMMIT, **metadata,
        'extractorFileSha256':{k:v for k,v in EXTRACTOR_PINS.items() if k.startswith('dist/')},
        'nativePageChainSha256':s['native']['nativePageChainSha256'],
        'compressedPageChainSha256':s['native']['compressedPageChainSha256'],
        'headerHashesSha256':decoded['headerHashesSha256'],'checkedArchiveHeaders':s['matchedArchiveHeaderCount'],
    }, 'cold verifier, decoder or canonical commitments differ')
    require(sorted(offline['executionCodeHashes'])==sorted(decoded['executionCodeHashes']),
            'cold execution runtime list differs')
    checked_equal(offline['timestamps'],{
        str(FIRST):s['firstTimestamp'],str(prior['throughBlock']):prior['throughTimestamp'],
        str(m['throughBlock']):m['throughTimestamp'],
    }, 'reconstructed timestamp differs')


def verify_cold_times(cold, script, exact):
    """The API publishes whole seconds. Every independent native witness still binds each millisecond."""
    seconds={h:ms//1000 for h,ms in exact.items()}
    checked_equal(cold['timestamps'],seconds,'cold archive second values differ')
    if script in (MILLISECOND_COLD_VERIFIER, CAMPAIGN_COLD_VERIFIER):
        require(cold['timestampMilliseconds']==exact,'cold archive millisecond values differ')
    else:
        require(all(ms%1000==0 for ms in exact.values()),'historical residual milliseconds require the exact-ms verifier')


def certified_runtimes(source, end):
    """Read the two fixed, separately reproduced parent-state code and executed-metadata certificates."""
    require(CAMPAIGN_V4_MIN_END <= end <= LAST, 'campaign cold verifier outside reviewed interval')
    checked_equal(source, {'campaignMetadataRosterSha256': CAMPAIGN_ROSTER,
                           'campaignRuntimeCertificatesSha256': CAMPAIGN_CERTIFICATES},
                  'source runtime certificate identity differs')

    def pinned_table(name, expected):
        raw = read_file(BASE / 'campaign-proof-verified' / name, 64 << 10)
        require(digest(raw) == expected, 'untrusted campaign runtime certificate bytes')
        return json_object(raw)

    roster = pinned_table('campaign-metadata-witnesses-v4.json', CAMPAIGN_ROSTER)
    certs = pinned_table('campaign-program-certificates-v4.json', CAMPAIGN_CERTIFICATES)
    require(certs and set(roster) == set(certs), 'campaign runtime certificate inventory differs')
    for code, cert in certs.items():
        hash_field(code)
        checked_equal(roster[code], {'metadataHash': cert['metadataHash'], 'version': cert['metadataVersion'],
                                     'at': str(cert['parentHeight'])}, 'campaign code and metadata certificates differ')
        require(cert['executionBlock'] == cert['parentHeight'] + 1, 'campaign runtime execution height differs')
    return {code: cert for code, cert in certs.items() if cert['executionBlock'] <= end}


def verify_runtime_metadata(source, codes, members, blakes, script, end):
    """Verify the archived Wasm and metadata bytes for every runtime that actually executed in the prefix."""
    allowed = set()
    certs = None
    metadata = METADATA_PINS
    if script == CAMPAIGN_COLD_VERIFIER:
        certs = certified_runtimes(source, end)
        metadata = {code: cert['metadataHash'] for code, cert in certs.items()}
        require(isinstance(codes, list) and set(codes) == set(certs), 'incomplete campaign runtime census')
    require(type(codes) is list and 1 <= len(codes) <= len(metadata) and len(set(codes)) == len(codes),
            'invalid executing runtime inventory')
    for code in codes:
        require(code in metadata, 'execution runtime has no independently executed metadata witness')
        wasm = 'metadata/' + code[2:]
        scale = wasm + '.scale'
        require(blakes.get(wasm) == code and blakes.get(scale) == metadata[code],
                'historical Wasm or its independently executed SCALE metadata differs')
        if certs is not None:
            cert = certs[code]
            require(members[wasm] == (cert['wasmSha256'], cert['wasmBytes']) and
                    members[scale] == (cert['metadataSha256'], cert['metadataBytes']),
                    'archived runtime bytes differ from reproduced certificates')
        allowed.update((wasm, scale))
        pins = {'executedScaleMetadataHash': metadata[code], 'wasmSha256': members[wasm][0],
                'metadataSha256': members[scale][0]}
        if 'metadataWitnesses' in source:
            checked_equal(source['metadataWitnesses'][code], pins, 'incorrect runtime witness table')
        if source.get('executionWasmHash') == code:
            checked_equal(source, pins, 'incorrect leading runtime metadata pins')
    if 'metadataWitnesses' in source:
        require(set(source['metadataWitnesses']) == set(codes), 'incomplete runtime metadata table')
    else:
        require(codes == [source.get('executionWasmHash')], 'single-runtime witness differs')
    return allowed


def verify_sources(s, m, decoded, members, blakes, contents, script=None):
    end = m['throughBlock']
    n = end-FIRST+1
    checked_equal(s, {
        'genesisHash':GENESIS,'policyHash':POLICY,'admissionDigest':ADMISSION,
        'anchorCheckpoint':CHECKPOINT,'firstBlock':FIRST,'startParentHash':FIRST_HASH_PARENT,
        'throughBlock':end,'throughHash':m['throughHash'],'throughTimestamp':m['throughTimestamp'],
        'verifiedBlocks':n,'burnCount':m['burnCount'],'burnedXor':m['burnedXor'],
        'tonswapCount':m['tonswapCount'],'tonswapXor':m['tonswapXor'],
        'extractorCommit':EXTRACTOR_COMMIT,'extractorSha256':EXTRACTOR_PINS,
    }, 'source receipt and manifest differ')
    require(integer(s['distinctTransactions'],0,m['burnCount']) and
            bool(s['distinctTransactions'])==bool(m['burnCount']), 'invalid count of distinct transactions')
    for k in ('headerBoundariesSha256','receiptIndexDigest','aggregateSummarySha256'):
        sha_field(s[k])
    checked_equal(decoded, {
        'first':FIRST,'through':end,'blocks':n,'throughHash':m['throughHash'],
        'directBurns':m['burnCount'],'distinctTransactions':s['distinctTransactions'],'totalXOR':m['burnedXor'],
        'tonswapBurns':m['tonswapCount'],'tonswapXOR':m['tonswapXor'],'receiptIndexDigest':s['receiptIndexDigest'],
    }, 'decoded campaign and manifest differ')
    sha_field(decoded['headerHashesSha256'])
    require(members['decoded-subset.json'][0]==s['aggregateSummarySha256'], 'decoded summary hash mismatch')
    require(s['unmarkedCount']==m['burnCount']-m['tonswapCount'], 'incorrect unmarked event count')

    require(amount(s['unmarkedXor'])==amount(m['burnedXor'])-amount(m['tonswapXor']),
            'incorrect unmarked XOR subtotal')
    allowed = set(contents)
    for name,wanted in EXTRACTOR_PINS.items():
        full = 'extractor/'+name
        require(members[full][0]==wanted, 'archived extractor differs from approved source')
        allowed.add(full)
    allowed.update(verify_runtime_metadata(s, decoded['executionCodeHashes'], members, blakes, script, end))
    chunks=s['decodedSourcePayloadSha256']
    require(isinstance(chunks,dict) and 1<=len(chunks)<=((n+15)//16), 'invalid decoded payload inventory')
    offset=FIRST
    batch_pattern=re.compile(r'source-([1-9][0-9]{7})-([1-9][0-9]{0,2})\.json\.gz')
    for chunk in sorted(chunks):
        match=batch_pattern.fullmatch(chunk);require(match and int(match[1])==offset, 'decoded payload gap or overlap')
        pages=int(match[2]);require(1<=pages<=256,'invalid payload page count')
        sha_field(chunks[chunk])
        require(members[chunk][0]==chunks[chunk], 'decoded payload hash mismatch')
        offset+=pages*16
        allowed.add(chunk)
    require(offset == FIRST+((n+15)//16)*16, 'decoded payloads miss the archive endpoint')
    native=s['native']
    checked_equal(native,{'first':FIRST,'through':end,'throughHash':m['throughHash'],'verifiedPages':(n+15)//16},
                  'native page inventory mismatch')
    for k in ('compressedPageChainSha256','nativePageChainSha256','sourceTarSha256','inventorySha256','objectsAndFilesSha256'):
        sha_field(native[k])
    require(integer(native['sourceTarBytes'],1,ARCHIVE_LIMIT) and
            members['source.tar.gz']==(native['sourceTarSha256'],native['sourceTarBytes']), 'raw proof source tar mismatch')
    require(json_object(contents['retained-slice.json'])==native, 'native retention record differs')
    allowed.add('source.tar.gz')
    for name,expected in s['reproductionSha256'].items():
        require(re.fullmatch(r'[a-zA-Z0-9_-]+\.(?:py|mjs)',name) and members[name][0]==expected,'unbound reproduction file')
        allowed.add(name)
    return allowed


def _read_package(path):
    end = package_end(path)
    secure_dir(path)
    mb, sb = read_file(path/'campaign-prefix.json'), read_file(path/'campaign-source-receipt.json')
    m,s = json_object(mb), json_object(sb)
    verify_manifest(m,end)
    pin=digest(mb)
    require(digest(sb)==m['sourceSha256'], 'source identity differs from manifest')
    baseline=end==BOOTSTRAP_END
    if baseline:
        require(path.name==f'campaign-proof-{FIRST}-{BOOTSTRAP_END}-20261109' and
                (pin,m['sourceSha256'])==(BOOTSTRAP['manifest'],BOOTSTRAP['source']),'unknown bootstrap')
        prior=None
        prev_end=end
        att=None
    else:
        prior=s['priorPrefix']
        require(isinstance(prior,dict) and integer(prior.get('throughBlock'),BOOTSTRAP_END,end-1),
                'invalid previous package interval')
        prev_end=prior['throughBlock']
        sha_field(prior.get('manifestSha256'))
        sealed=read_file(BASE/'campaign-proof-verified'/(pin+'.json'),64<<10)
        require(read_file(path/'extended-package.json',64<<10)==sealed, 'completion record differs from external root-owned attestation')
        att=json_object(sealed)
    with open_regular(path/ARCHIVE_NAME, ARCHIVE_LIMIT) as stream:
        size=os.fstat(stream.fileno()).st_size
        archive_pin=file_hash(stream)
        trusted_pin=BOOTSTRAP['archive'] if baseline else att['archiveSha256']
        sha_field(trusted_pin)
        require(trusted_pin==archive_pin,'archive does not match independently retained bytes')
        members,blakes,contents=archive_members(stream)
    require(contents['campaign-prefix.json']==mb and contents['campaign-source-receipt.json']==sb,
            'standalone aggregate or receipt differs from archived bytes')
    decoded=json_object(contents['decoded-subset.json'])
    allowed=verify_sources(s,m,decoded,members,blakes,contents,att['offlineScriptSha256'] if att else None)

    witnesses={}
    for host in ('pi','mof2'):
        name='campaign-headers-'+host+'.json'
        require(s['timestampWitnessesSha256'][host]==members[name][0],'timestamp inventory hash mismatch')
        witnesses[host]=json_object(contents[name])
    require(s['matchedArchiveHeaderCount']==len(witnesses['pi']['hashes']) and
            s['independentlyProvenTimestamps']==sorted({FIRST-1,FIRST,prev_end,end}),
            'incorrect archive checkpoint or timestamp inventory')
    timestamp=verify_witnesses(witnesses,s,m,prev_end)
    exact_timestamps={height:row['milliseconds'] for height,row in witnesses['pi']['timestamps'].items()}
    if not baseline:
        pmanifest='previous-campaign-prefix.json'
        psource='previous-campaign-source-receipt.json'
        pdata='previous-decoded-subset.json'
        require(members[pmanifest][0]==prior['manifestSha256'] and members[psource][0]==prior['sourceSha256'],
                'prior aggregate and receipt not archived')
        require(members[pdata][0]==json_object(contents[psource])['aggregateSummarySha256'],
                'previous decoded source differs')
        allowed.update((pmanifest,psource,pdata))
        offline_bytes = read_file(path/'offline-reconstruction.json')
        verify_retention(att,pin,m,archive_pin,size,s['native'],offline_bytes,prior['manifestSha256'])
        cold=json_object(offline_bytes)
        verify_cold(cold,att,m,s,decoded,prior)
        verify_cold_times(cold,att['offlineScriptSha256'],exact_timestamps)
    require(set(members)==allowed,'undeclared archive member')
    return Package(m,pin,s,decoded,archive_pin,prior,timestamp,exact_timestamps)


def verify_package(candidate: Path, previous: Path) -> dict:
    """Admit only a strictly larger exact prefix reproduced through the active prior checkpoint."""
    try:
        current_end,prior_end=package_end(candidate),package_end(previous)
        require(current_end>prior_end,'candidate must strictly extend the selected prefix')
        current,old=_read_package(candidate),_read_package(previous)
        checked_equal(current.prior,prior_summary(old),'prior aggregate or receipt chain mismatch')
        before,after=old.manifest,current.manifest
        checked_equal(current.prior_timestamp,{'hash':before['throughHash'],'milliseconds':old.exact_timestamps[str(prior_end)]},
                      'previous finalized timestamp or block changed')
        require(current.exact_timestamps[str(current_end)]>old.exact_timestamps[str(prior_end)],'time did not advance')
        for count,qty in [('burnCount','burnedXor'),('tonswapCount','tonswapXor')]:
            diff=after[count]-before[count]
            atoms=amount(after[qty])-amount(before[qty])
            require(diff>=0 and atoms>=0 and (diff or atoms==0), 'historical count or total regressed')
        require(after['tonswapCount']-before['tonswapCount']<=after['burnCount']-before['burnCount']
                and amount(after['tonswapXor'])-amount(before['tonswapXor'])<=amount(after['burnedXor'])-amount(before['burnedXor']),
                'incremental marked totals exceed all direct events')
        return {'manifest':after,'sha256':current.sha256,'source_sha256':after['sourceSha256'],'package':str(candidate)}
    except InvalidEvidence:
        raise
    except (ValueError, KeyError, IndexError, TypeError, AttributeError, OverflowError, OSError,
            EOFError, tarfile.TarError, subprocess.SubprocessError):
        # Package content and native errors can contain historical public account data.
        raise ValueError('malformed, missing or unsafe campaign evidence') from None
