"""Offline regression tests for campaign package validation; no chain or signing key is needed."""
from copy import deepcopy
import hashlib
import io
import json
import os
from pathlib import Path
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'ops/campaign-prefix'))
import verify_package as v


class Packages(unittest.TestCase):
    def setUp(self):
        self.end = v.FIRST + 32767
        self.m = {
            'schema':'pi-historical-burn-campaign-prefix-v1','genesisHash':v.GENESIS,
            'policyHash':v.POLICY,'admissionDigest':v.ADMISSION,'startBlock':v.FIRST,
            'startParentHash':v.FIRST_HASH_PARENT,'throughBlock':self.end,'throughHash':'0x'+'ab'*32,
            'throughTimestamp':1790260000,'burnCount':29,'burnedXor':'11463.4',
            'tonswapCount':28,'tonswapXor':'10263.4','sourceSha256':'a'*64,
        }
        self.old_m={**self.m,'throughBlock':v.BOOTSTRAP_END,'throughTimestamp':1790028576,
                    'burnCount':28,'burnedXor':'10263.4'}
        self.source={'distinctTransactions':28,'matchedArchiveHeaderCount':2050,'firstTimestamp':1789952064,'native':{'nativePageChainSha256':'5'*64,'compressedPageChainSha256':'6'*64},
                     'receiptIndexDigest':'7'*64}
        self.decoded={'headerHashesSha256':'4'*64,'executionCodeHashes':['0x'+'c'*64]}
        self.selected=v.Package(self.old_m,'2'*64,self.source,self.decoded,'3'*64,None,{}, {str(v.BOOTSTRAP_END):self.old_m['throughTimestamp']*1000})
        self.prior=v.prior_summary(self.selected)
        self.new=v.BASE/f'campaign-proof-{v.FIRST}-{self.end}-20261109'
        self.old=v.BASE/f'campaign-proof-{v.FIRST}-{v.BOOTSTRAP_END}-20261109'

    def test_exact_manifest_and_unshared_owner_fields(self):
        v.verify_manifest(self.m,self.end)
        for changed in [
            {'schema':'other'},{'genesisHash':'0x'+'1'*64},{'throughHash':'0x'+'0'*64},
            {'startBlock':True},{'burnCount':True},{'burnedXor':'NaN'},{'burnedXor':'1e9'},
            {'tonswapCount':30},{'burnedXor':'100'},{'sourceSha256':'A'*64},{'extra':'private'},
            {'tonswapCount':0},{'throughTimestamp':2147483648},
        ]:
            with self.subTest(changed=changed),self.assertRaises(ValueError):
                v.verify_manifest({**self.m,**changed},self.end)
        self.assertEqual(v.amount('0.000000000000000001'),1)
        with self.assertRaises(ValueError):
            v.amount('1.00')

    def test_only_final_checkpoint_may_end_in_a_partial_native_page(self):
        def name(n): return v.BASE/f'campaign-proof-{v.FIRST}-{n}-20261109'
        self.assertEqual(v.package_end(name(v.LAST)),v.LAST)
        with self.assertRaises(ValueError):v.package_end(name(self.end-1))
        with self.assertRaises(ValueError):v.package_end(name(v.LAST+1))
        with self.assertRaises(ValueError):v.package_end(Path('/tmp')/name(self.end).name)
        with self.assertRaises(ValueError):v.package_end(v.BASE/(name(self.end).name+'/../../../bin'))

    def test_prior_boundary_reproduction_and_strict_advance(self):
        def execute(manifest=None, prior=None, stamp=None):
            timestamp={'hash':self.old_m['throughHash'],'milliseconds':self.old_m['throughTimestamp']*1000}
            p=v.Package(manifest or self.m,'9'*64,self.source,self.decoded,'8'*64,prior or self.prior,stamp or timestamp,{str(self.end):(manifest or self.m)['throughTimestamp']*1000})
            with patch.object(v,'_read_package',side_effect=[p,self.selected]):
                return v.verify_package(self.new,self.old)
        self.assertEqual(set(execute()), {'manifest','sha256','source_sha256','package'})
        for k in ['manifestSha256','sourceSha256','receiptIndexDigest','throughHash','headerHashesSha256',
                  'compressedPageChainSha256','nativePageChainSha256','burnedXor','tonswapCount']:
            with self.subTest(k=k),self.assertRaises(ValueError):execute(prior={**self.prior,k:'0'*64})
        with self.assertRaises(ValueError):v.verify_package(self.old,self.new)
        with self.assertRaises(ValueError):execute(stamp={'hash':self.old_m['throughHash'],'milliseconds':self.old_m['throughTimestamp']*1000+1})
        with self.assertRaises(ValueError):execute(manifest={**self.m,'burnCount':28})
        with self.assertRaises(ValueError):execute(manifest={**self.m,'tonswapXor':'11463.4'})
        with self.assertRaises(ValueError):execute(manifest={**self.m,'throughTimestamp':self.old_m['throughTimestamp']})

    def test_cold_output_needs_every_binding_including_previous_replay(self):
        att={'archiveSha256':'2'*64,'offlineScriptSha256':'3'*64,'manifestSha256':'4'*64}
        offline={
            'inputBundleSha256':'2'*64,'offlineScriptSha256':'3'*64,'sourceManifestSha256':'4'*64,
            'sourceSha256':'a'*64,'nativeVerifiedBlocks':32768,'decodedBlocks':32768,'pageCount':2048,
            'headerHash':self.m['throughHash'],'receiptIndexDigest':self.source['receiptIndexDigest'],
            'distinctTransactions':28,'directBurns':29,'directXor':'11463.4',
            'tonswapBurns':28,'tonswapXor':'10263.4','networkAccess':False,'previousProof':self.prior,
        }
        offline.update(nativeSha256=v.NATIVE_PIN,extractorCommit=v.EXTRACTOR_COMMIT,metadataWitnessesSha256=v.METADATA_ROSTER_SHA256,
                       extractorFileSha256={k:h for k,h in v.EXTRACTOR_PINS.items() if k.startswith('dist/')},
                       compressedPageChainSha256='6'*64,nativePageChainSha256='5'*64,headerHashesSha256='4'*64,
                       executionCodeHashes=self.decoded['executionCodeHashes'],checkedArchiveHeaders=2050,
                       timestamps={str(v.FIRST):1789952064,str(self.end):self.m['throughTimestamp'],
                                   str(v.BOOTSTRAP_END):self.old_m['throughTimestamp']})
        source={**self.source,'distinctTransactions':28}
        def check(r):v.verify_cold(r,att,self.m,source,self.decoded,self.prior)
        check(offline)
        for k,val in [('networkAccess',True),('pageCount',2047),('nativeVerifiedBlocks',32767),
                      ('tonswapXor','10263.5'),('headerHash','0x'+'1'*64),('offlineScriptSha256','b'*64),
                      ('previousProof',{**self.prior,'receiptIndexDigest':'e'*64}),('directXor',11463.4)]:
            with self.subTest(k=k),self.assertRaises(ValueError):check({**offline,k:val})

    def test_cold_replay_requires_the_v4_campaign_roster_and_certificates(self):
        end = v.CAMPAIGN_V4_MIN_END
        m = {**self.m, 'throughBlock': end}
        att = {'offlineScriptSha256': v.CAMPAIGN_COLD_VERIFIER, 'manifestSha256': '1'*64, 'archiveSha256': '2'*64}
        offline = {
            'sourceManifestSha256': att['manifestSha256'], 'inputBundleSha256': att['archiveSha256'],
            'offlineScriptSha256': att['offlineScriptSha256'], 'sourceSha256': m['sourceSha256'],
            'nativeVerifiedBlocks': end-v.FIRST+1, 'decodedBlocks': end-v.FIRST+1, 'pageCount': 8192,
            'headerHash': m['throughHash'], 'receiptIndexDigest': self.source['receiptIndexDigest'],
            'distinctTransactions': 28, 'directBurns': 29, 'directXor': '11463.4', 'tonswapBurns': 28,
            'tonswapXor': '10263.4', 'networkAccess': False, 'previousProof': self.prior,
            'nativeSha256': v.NATIVE_PIN, 'extractorCommit': v.EXTRACTOR_COMMIT,
            'extractorFileSha256': {k: h for k,h in v.EXTRACTOR_PINS.items() if k.startswith('dist/')},
            'metadataWitnessesSha256': v.CAMPAIGN_ROSTER, 'campaignRuntimeCertificatesSha256': v.CAMPAIGN_CERTIFICATES,
            **self.source['native'], **self.decoded, 'checkedArchiveHeaders': 2050,
            'timestamps': {str(v.FIRST): self.source['firstTimestamp'], str(end): m['throughTimestamp'],
                           str(v.BOOTSTRAP_END): self.old_m['throughTimestamp']},
        }

        def check(candidate):
            v.verify_cold(candidate, att, m, self.source, self.decoded, self.prior)

        check(offline)
        for key, wrong in [('metadataWitnessesSha256', v.METADATA_ROSTER_SHA256),
                           ('campaignRuntimeCertificatesSha256', 'f'*64)]:
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, 'commitments differ'):
                check({**offline, key: wrong})

    def test_v4_checks_the_external_wasm_and_metadata_bytes_and_runtime_census(self):
        wasm, scale = b'authenticated wasm', b'executed SCALE metadata'
        code, metadata_hash = v.hexhash(wasm), v.hexhash(scale)
        future = '0x' + '1'*64
        members = {}
        blakes = {}
        for name, data in [('metadata/'+code[2:], wasm), ('metadata/'+code[2:]+'.scale', scale)]:
            members[name] = (v.digest(data), len(data))
            blakes[name] = v.hexhash(data)
        cert = {'metadataHash': metadata_hash, 'parentHeight': v.FIRST-1, 'executionBlock': v.FIRST,
                'metadataVersion': 14, 'wasmSha256': v.digest(wasm), 'wasmBytes': len(wasm),
                'metadataSha256': v.digest(scale), 'metadataBytes': len(scale)}
        certs = {code: cert, future: {**cert, 'parentHeight': v.LAST-1, 'executionBlock': v.LAST}}
        roster = {k: {'at': str(c['parentHeight']), 'version': 14, 'metadataHash': metadata_hash} for k,c in certs.items()}
        cert_raw, roster_raw = v.canonical(certs), v.canonical(roster)
        tables = {'campaign-program-certificates-v4.json': cert_raw, 'campaign-metadata-witnesses-v4.json': roster_raw}
        pins = {'executedScaleMetadataHash': metadata_hash, 'wasmSha256': v.digest(wasm), 'metadataSha256': v.digest(scale)}
        source = {'metadataWitnesses': {code: pins}, 'campaignRuntimeCertificatesSha256': v.digest(cert_raw),
                  'campaignMetadataRosterSha256': v.digest(roster_raw)}
        def check(script=v.CAMPAIGN_COLD_VERIFIER, end=v.CAMPAIGN_V4_MIN_END, codes=None, entries=None, receipt=None):
            return v.verify_runtime_metadata(receipt or source, codes if codes is not None else [code],
                                             entries or members, blakes, script, end)

        with patch.object(v, 'read_file', side_effect=lambda path, limit: tables[path.name]), \
                patch.object(v, 'CAMPAIGN_CERTIFICATES', v.digest(cert_raw)), patch.object(v, 'CAMPAIGN_ROSTER', v.digest(roster_raw)):
            self.assertEqual(check(), set(members))
            for script in [None, v.INITIAL_COLD_VERIFIER, v.GENERAL_COLD_VERIFIER, v.MILLISECOND_COLD_VERIFIER]:
                with self.subTest(script=script), self.assertRaises(ValueError): check(script)
            for end, codes in [(v.CAMPAIGN_V4_MIN_END-1, [code]), (v.LAST, [code]),
                               (v.CAMPAIGN_V4_MIN_END, [code, future]), (v.CAMPAIGN_V4_MIN_END, [])]:
                with self.subTest(end=end, codes=codes), self.assertRaises(ValueError): check(end=end, codes=codes)
            for key, original in members.items():
                for bad in [('a'*64, original[1]), (original[0], original[1]+1)]:
                    with self.subTest(key=key, bad=bad), self.assertRaisesRegex(ValueError, 'reproduced certificates'):
                        check(entries={**members, key: bad})
            for field in ['campaignRuntimeCertificatesSha256', 'campaignMetadataRosterSha256']:
                with self.subTest(field=field), self.assertRaisesRegex(ValueError, 'source runtime certificate'):
                    check(receipt={**source, field: 'f'*64})
            for name in tables:
                with self.subTest(name=name), patch.dict(tables, {name: b'{}'}), self.assertRaisesRegex(ValueError, 'certificate bytes'):
                    check()

    def test_residual_milliseconds_bind_both_source_and_cold_result(self):
        exact={'27786013':1790413578003}
        result={'timestamps':{'27786013':1790413578},'timestampMilliseconds':dict(exact)}
        for script in [v.MILLISECOND_COLD_VERIFIER, v.CAMPAIGN_COLD_VERIFIER]:
            v.verify_cold_times(result,script,exact)
            with self.subTest(script=script), self.assertRaises(ValueError):
                v.verify_cold_times(result,script,{'27786013':1790413578004})
        for milliseconds in (1790413578000,1790413578004):
            with self.subTest(ms=milliseconds),self.assertRaises(ValueError):
                v.verify_cold_times(result,v.MILLISECOND_COLD_VERIFIER,{'27786013':milliseconds})
        with self.assertRaises(ValueError):
            v.verify_cold_times(result,v.GENERAL_COLD_VERIFIER,exact)
        with self.assertRaises(ValueError):
            v.verify_cold_times({**result,'timestamps':{'27786013':1790413579}},v.MILLISECOND_COLD_VERIFIER,exact)

    def test_external_completion_requires_raw_replication_and_known_verifier(self):
        raw=b'cold';native={'sourceTarSha256':'4'*64,'sourceTarBytes':1234}
        att={'manifestSha256':'1'*64,'sourceSha256':self.m['sourceSha256'],'archiveSha256':'2'*64,
             'archiveBytes':2400,'piArchiveSha256':'2'*64,'previousManifestSha256':'8'*64,'networkAccess':False,
             'offlineSha256':v.digest(raw),'offlineScriptSha256':'7'*64,'verifiedThrough':self.end,
             'piRawSourceSha256':'4'*64,'mof2RawSourceSha256':'4'*64,'rawSourceBytes':1234}
        def check(a):v.verify_retention(a,'1'*64,self.m,'2'*64,2400,native,raw,'8'*64)
        with patch.object(v,'COLD_VERIFIER_PINS',{'7'*64}):
            check(att)
            for key in ['previousManifestSha256','mof2RawSourceSha256','piRawSourceSha256',
                        'piArchiveSha256','offlineSha256','offlineScriptSha256','archiveBytes']:
                with self.subTest(key=key),self.assertRaises(ValueError):check({**att,key:'0'*64})

    def test_general_verifier_accepts_an_independently_sealed_next_and_final_manifest(self):
        raw=b'sealed native response'
        native={'sourceTarSha256':'a'*64,'sourceTarBytes':123}
        for end,pin in [(self.end+32768,'1'*64),(v.LAST,'2'*64)]:
            with self.subTest(end=end):
                m={**self.m,'throughBlock':end,'sourceSha256':'c'*64}
                v.verify_manifest(m,end)
                a={'manifestSha256':pin,'sourceSha256':m['sourceSha256'],'archiveSha256':'3'*64,
                   'archiveBytes':456,'piArchiveSha256':'3'*64,'previousManifestSha256':'4'*64,
                   'networkAccess':False,'offlineSha256':v.digest(raw),'offlineScriptSha256':v.GENERAL_COLD_VERIFIER,
                   'verifiedThrough':end,'piRawSourceSha256':'a'*64,'mof2RawSourceSha256':'a'*64,
                   'rawSourceBytes':123}
                v.verify_retention(a,pin,m,'3'*64,456,native,raw,'4'*64)
                with self.assertRaises(ValueError):
                    v.verify_retention({**a,'offlineScriptSha256':v.INITIAL_COLD_VERIFIER},pin,m,'3'*64,456,native,raw,'4'*64)
                with self.assertRaises(ValueError):
                    v.verify_retention({**a,'offlineScriptSha256':'9'*64},pin,m,'3'*64,456,native,raw,'4'*64)

    def test_archive_cannot_shadow_a_hashed_member_or_follow_a_link(self):
        def make(names):
            f=io.BytesIO()
            with tarfile.open(fileobj=f,mode='w') as tar:
                for name,kind in names:
                    entry=tarfile.TarInfo(name);entry.size=1;entry.type=kind
                    tar.addfile(entry,io.BytesIO(b'a'))
            return f
        m,_,c=v.archive_members(make([('campaign-prefix.json',tarfile.REGTYPE)]))
        self.assertEqual(m['campaign-prefix.json'],(hashlib.sha256(b'a').hexdigest(),1))
        self.assertEqual(c['campaign-prefix.json'],b'a')
        for pairs in [[('../escape',tarfile.REGTYPE)],[('a',tarfile.SYMTYPE)],
                      [('a',tarfile.REGTYPE),('a',tarfile.REGTYPE)]]:
            with self.subTest(pairs=pairs),self.assertRaises(ValueError):v.archive_members(make(pairs))

    def test_duplicate_json_and_untrusted_files(self):
        with self.assertRaises(ValueError):v.json_object(b'{"a":1,"a":2}')
        with self.assertRaises(ValueError):v.json_object(b'{"a":NaN}')
        for unsafe in [os.stat_result((0o100666,1,1,1,0,0,0,0,0,0)),
                       os.stat_result((0o100444,1,1,1,123,0,0,0,0,0))]:
            with self.subTest(unsafe=unsafe),self.assertRaises(ValueError):v.check_owner(unsafe)
        with tempfile.TemporaryDirectory() as name:
            p=Path(name);f=p/'r';f.write_bytes(b'x');(p/'link').symlink_to(f)
            with patch.object(v,'check_owner',lambda st:None):
                with self.assertRaises((ValueError,OSError)):v.read_file(p/'link')
                with self.assertRaises(ValueError):v.read_file(p/'r',0)

    def test_archive_milliseconds_must_agree_even_when_the_public_seconds_match(self):
        # The native proof decoder is isolated here so both valid-but-disagreeing
        # native values reach the cross-archive comparison.
        end = v.FIRST + 15
        heights = [v.FIRST - 1, v.FIRST, end]
        hashes = {str(i): '0x' + format(i, '064x') for i in heights}
        hashes[str(v.FIRST - 1)] = v.FIRST_HASH_PARENT
        times = {}
        for pos, height in enumerate(heights):
            hh = hashes[str(height)]
            ms = 1790413578003 - (len(heights) - 1 - pos) * 6000
            header = {'number': hex(height), 'testHash': hh, 'stateRoot': hh,
                      'parentHash': v.FIRST_HASH_PARENT}
            times[str(height)] = {'header': header, 'parentHash': v.FIRST_HASH_PARENT,
                                  'hash': hh, 'milliseconds': ms,
                                  'proof': {'at': hh, 'proof': ['0x' + ms.to_bytes(8, 'little').hex()]}}
        witness = {'checkpoint': v.LAST + 1, 'checkpointHash': v.CHECKPOINT['hash'],
                   'heights': heights, 'hashes': hashes, 'timestamps': times}
        archives = {'pi': witness, 'mof2': deepcopy(witness)}
        manifest = {'throughBlock': end, 'throughHash': hashes[str(end)], 'throughTimestamp': 1790413578}
        source = {'headerBoundariesSha256': v.digest(v.canonical(hashes)),
                  'firstTimestamp': times[str(v.FIRST)]['milliseconds'] // 1000}

        def decode(queries):
            return [int.from_bytes(bytes.fromhex(q['proof'][0][2:]), 'little') for q in queries]

        with patch.object(v, 'timestamp_proofs', side_effect=decode), \
                patch.object(v, 'substrate_header_hash', side_effect=lambda header: header['testHash']):
            self.assertEqual(v.verify_witnesses(archives, source, manifest, v.FIRST), times[str(v.FIRST)])
            changed = archives['mof2']['timestamps'][str(end)]
            changed['milliseconds'] = 1790413578004
            changed['proof']['proof'] = ['0x' + (1790413578004).to_bytes(8, 'little').hex()]
            with self.assertRaisesRegex(ValueError, 'proven archive timestamps differ'):
                v.verify_witnesses(archives, source, manifest, v.FIRST)

    def test_continuous_header_and_native_timestamp_checks_are_compulsory(self):
        self.assertEqual(v.compact(63),bytes([252]));self.assertEqual(v.compact(64),bytes([1,1]))
        header={'number':hex(v.FIRST),'parentHash':v.FIRST_HASH_PARENT,'stateRoot':'0x'+'2'*64,
                'extrinsicsRoot':'0x'+'3'*64,'digest':{'logs':[]}}
        hash1=v.substrate_header_hash(header)
        header['extrinsicsRoot']='0x'+'4'*64
        self.assertNotEqual(v.substrate_header_hash(header),hash1)
        with self.assertRaises(ValueError):v.substrate_header_hash({**header,'parentHash':'not hex'})

    def test_errors_never_include_untrusted_package_data(self):
        with patch.object(v,'_read_package',side_effect=ValueError('SENSITIVE EXAMPLE')):
            with self.assertRaisesRegex(ValueError,'^malformed, missing or unsafe campaign evidence$'):
                v.verify_package(self.new,self.old)


if __name__=='__main__':
    unittest.main()
