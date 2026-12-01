"""Unit tests for bounded admission, durable pointers and interruption/rollback state."""
import json
import os
import sys
import unittest
from contextlib import ExitStack
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'ops/campaign-prefix'))
import controller as c
import host as h

class CampaignHandoffTests(unittest.TestCase):
    def setUp(self):
        self.stack=ExitStack();self.addCleanup(self.stack.close)
        self.root=Path(self.stack.enter_context(TemporaryDirectory()))
        self.base=self.root/'base';self.base.mkdir()
        self.state=self.root/'state';self.state.mkdir()
        self.stages=self.state/'stages';self.stages.mkdir()
        self.code=self.state/'release';self.code.mkdir();(self.code/'ARTIFACTS.sha256').write_bytes(b'test inventory')
        self.live=self.root/'unit';self.live.mkdir()
        self.drop=self.live/h.DATA_OVERRIDE
        self.baseline=self.base/'campaign-proof-27720478-27728669-test'
        self.baseline.mkdir();self.pin='b'*64;self.prior='a'*64
        self.candidate=self.base/'campaign-proof-27720478-27753245-test'
        self.candidate.mkdir()
        for name,v in [('BASE',self.base),('STAGES',self.stages),('STATE',self.state),('CODE',self.code),('LIVE_DIR',self.live),('BASELINE',self.baseline),('BASELINE_SHA',self.prior)]:
            self.stack.enter_context(mock.patch.object(h,name,v))
        self.stack.enter_context(mock.patch.object(h,'trusted'))
        self.stack.enter_context(mock.patch.object(h,'verified_runtime',side_effect=h.legacy_runtime))
        for name,v in [('DROP',self.drop),('JOURNAL',self.state/'pending.json'),('FAILURES',self.state/'fail.json')]:
            self.stack.enter_context(mock.patch.object(c,name,v))
        self.stage=self.stages/self.pin;self.stage.mkdir()
        h.record(self.stage/'stage.json',{'package':self.candidate.name,'previous':self.baseline.name,'previousPin':self.prior,'sourceSha256':'f'*64,'previousEnd':27728669})

    def test_doubling_and_final_is_bounded(self):
        first=c.FIRST;end=first+8191
        for target,ok in [(end,False),(end-1,False),(first+16382,False),(first+16383,True),(first+32767,True),(c.END+1,False)]:
            self.assertEqual(c.eligible(end,target),ok)
        self.assertTrue(c.eligible(c.END-3,c.END))
        self.assertFalse(c.eligible(c.END,c.END))

    def test_only_recognized_package_names_and_larger_eligible_dirs(self):
        for suffix in ['27728670-test','27736861-two','27753244-other','28191817-later','bad','27799999-;touch']:
            (self.base/('campaign-proof-27720478-'+suffix)).mkdir()
        self.assertEqual([x.name for x in c.candidate_list(self.baseline,27728669)],[self.candidate.name,'campaign-proof-27720478-27753244-other','campaign-proof-27720478-27736861-two'])
        for value in ['../x','A'*64,'','a'*65]:
            with self.assertRaises(ValueError):c.pinpath(value)

    def test_data_override_keeps_inherited_command_and_private_preflights(self):
        self.assertEqual(c.selected(),(self.baseline,self.prior))
        live=c.override(self.pin)
        self.assertNotIn(b'ExecStart=',live);self.assertIn(b'ExecStartPre=/usr/bin/python3 -I',live);self.assertIn(b'campaign.env',live)
        c.set_drop(None,live);self.assertEqual(c.selected(),(self.candidate,self.pin))
        with self.assertRaises(ValueError):c.set_drop(None,None)
        c.set_drop(live,b'unknown')
        with self.assertRaises(ValueError):c.selected()

    def test_bounded_preflight_is_independent_of_upstream_loss_and_unadmitted_packages(self):
        previous=b'{"throughBlock":27728669}'
        source=b'{"source":true}';approval=b'{"independent":true}'
        m=json.dumps({'startBlock':c.FIRST,'throughBlock':27753245,'sourceSha256':h.sha(source)}).encode()
        pin=h.sha(m);stage=self.stages/pin
        marker=self.base/'campaign-proof-verified';marker.mkdir()
        (marker/(pin+'.json')).write_bytes(approval)
        (self.candidate/'campaign-prefix.json').write_bytes(m);(self.candidate/'campaign-source-receipt.json').write_bytes(source)
        (self.baseline/'campaign-prefix.json').write_bytes(previous)
        proof=dict(package=str(self.candidate),manifest=json.loads(m),sha256=pin,source_sha256=h.sha(source),approvalSha256=h.sha(approval))
        with mock.patch.object(os,'chown'),mock.patch.object(c.pwd,'getpwnam',return_value=mock.Mock(pw_gid=0)):
            built=c.record_stage(proof,self.baseline,h.sha(previous))
        self.assertEqual(built,stage)
        att=h.sha((stage/'stage.json').read_bytes());c.set_drop(None,c.override(pin))
        (self.candidate/'campaign-prefix.json').unlink();(marker/(pin+'.json')).unlink()
        d=self.root/'db';d.mkdir();(d/'MANIFEST').write_bytes(bytes(24)+bytes.fromhex(h.DB_ID))
        with mock.patch.object(c,'verify',side_effect=AssertionError('full archive read on boot')),mock.patch.object(h,'DB',d),mock.patch.dict(os.environ,{'PUBLIC_TONSWAP_CAMPAIGN_SHA256':pin,'PUBLIC_TONSWAP_CAMPAIGN_PATH':str(stage/'served-prefix.json')}):
            c.preflight(pin,att,'production')
            with self.assertRaises(ValueError):c.preflight(pin,'f'*64,'production')
            with mock.patch.dict(os.environ,{'PUBLIC_TONSWAP_CAMPAIGN_SHA256':self.prior}):
                with self.assertRaises(ValueError):c.preflight(pin,att,'production')
            h.atomic(stage/'served-prefix.json',b'{}')
            with self.assertRaises(ValueError):c.preflight(pin,att,'production')

    def test_recovery_preserves_other_operator_config_and_committed_generation(self):
        h.record(c.JOURNAL,{'pin':self.pin,'phase':'permanent'})
        h.atomic(c.DROP,b'operator-change')
        with self.assertRaises(ValueError):c.recover(True)
        h.atomic(c.DROP,c.override(self.pin))
        with mock.patch.object(c,'route_original'),mock.patch.object(h,'run') as run:
            c.recover(True);self.assertFalse(c.DROP.exists());run.assert_called_once_with('systemctl','daemon-reload')
            h.atomic(c.DROP,c.override(self.pin));h.record(self.stage/'accepted.json',{})
            c.recover(True);self.assertEqual(c.DROP.read_bytes(),c.override(self.pin))

    def test_failed_private_probe_keeps_previous_service_and_public_route(self):
        h.record(c.JOURNAL,{'pin':self.pin,'phase':'private'})
        with mock.patch.object(c,'route_original'),mock.patch.object(h,'clear_rule'),mock.patch.object(c,'clean_shadow_unit'),mock.patch.object(h,'reload_nginx') as reload,mock.patch.object(h,'run') as run:
            c.recover()
            reload.assert_not_called();run.assert_not_called()
        self.assertFalse(c.JOURNAL.exists());self.assertTrue((self.stage/'last-failure.json').exists())

    def test_rollout_serves_validated_clone_before_permanent_restart(self):
        proof={'sha256':self.pin,'package':str(self.candidate),'source_sha256':'c'*64}
        served={'historicalCampaign':{'indexerCapabilities':{'entitlementsReady':False}}}
        events=[]
        with ExitStack() as st:
            def replace(mod,name,fn=None):
                return st.enter_context(mock.patch.object(mod,name,side_effect=fn))
            replace(c,'record_stage',lambda *_:self.stage);replace(c,'selected',lambda:
                (self.candidate,self.pin) if c.active_drop() else (self.baseline,self.prior))
            replace(h,'checked_host');replace(h,'worker_identity',lambda *_:7);replace(c,'header_now')
            replace(h,'rule_handles',lambda:[]);replace(h,'routing_files',lambda:(b'permanent',b'temporary'))
            nginx=self.root/'nginx';nginx.write_bytes(b'permanent');st.enter_context(mock.patch.object(h,'ORIGIN',nginx))
            replace(c,'start_canary',lambda *_:events.append('start'))
            replace(c,'verify_api',lambda endpoint,_,_timeout:events.append(endpoint) or served)
            replace(h,'allow_shadow',lambda:events.append('allow'));replace(h,'route_to_shadow',lambda cb: events.append('route') or cb());replace(c,'wait_for_public_prefix',lambda path:None)
            replace(h,'reload_nginx',lambda:events.append('reload'));replace(h,'clear_rule',lambda:events.append('clear'))
            replace(c,'clean_shadow_unit',lambda *_:events.append('clean'))
            st.enter_context(mock.patch.object(h,'run',side_effect=lambda *a,**k: events.append('restart') if a[1:2]==('restart',) else ''))
            c.promote(proof,self.baseline,self.prior)
        self.assertEqual(events,['public','start',4040,'allow','route','public','restart',4039,'reload','public','clear','clean','public'])
        self.assertEqual(c.active_drop(),c.override(self.pin));self.assertTrue((self.stage/'accepted.json').is_file())
        self.assertFalse(c.JOURNAL.exists())

    def test_failure_after_permanent_selection_restores_previous_under_canary(self):
        h.atomic(c.DROP,c.override(self.pin));h.record(c.JOURNAL,{'pin':self.pin,'phase':'permanent'})
        events=[]
        with ExitStack() as st:
            def patch(mod,name,callback):st.enter_context(mock.patch.object(mod,name,side_effect=callback))
            patch(c,'route_original',lambda:None);patch(h,'active',lambda *_:True);patch(h,'worker_identity',lambda *_:5)
            patch(h,'rule_handles',lambda:[]);patch(h,'allow_shadow',lambda:events.append('allow'));patch(h,'route_to_shadow',lambda cb:events.append('shadow') or cb());patch(c,'wait_for_public_prefix',lambda path:None)
            patch(c,'verify_api',lambda endpoint,path,_timeout:events.append(endpoint));patch(h,'reload_nginx',lambda:events.append('reload'))
            patch(h,'clear_rule',lambda:events.append('clear'));patch(c,'clean_shadow_unit',lambda *_:events.append('clean'))
            st.enter_context(mock.patch.object(h,'run',side_effect=lambda *a,**k:events.append('restart') if a[1:2]==('restart',) else ''))
            c.recover()
        self.assertEqual(events,[4040,'allow','shadow','restart',4039,'reload','public','clear','clean'])
        self.assertFalse(c.DROP.exists());self.assertFalse(c.JOURNAL.exists())

    def test_asynchronous_nginx_reload_holds_exact_temporary_bytes_through_success_and_failure(self):
        nginx=self.root/'nginx.conf';old=b'proxy_pass http://127.0.0.1:4039;';new=old.replace(b'4039',b'4040')
        nginx.write_bytes(old)
        for fail in (False,True):
            events=[]
            def set_route(expected,data):
                self.assertEqual(nginx.read_bytes(),expected);nginx.write_bytes(data);events.append('write')
            # nginx -s reload only sends a signal. The master consumes configuration later during the first public response.
            def async_master_response():
                self.assertEqual(nginx.read_bytes(),new);events.append('public-response')
                if fail:raise RuntimeError('public response failed')
                return 'checked'
            with mock.patch.object(h,'routing_files',return_value=(old,new)),mock.patch.object(h,'set_route',side_effect=set_route),mock.patch.object(h,'reload_nginx',side_effect=lambda:events.append('signal')):
                if fail:
                    with self.assertRaisesRegex(RuntimeError,'public response failed'):h.route_to_shadow(async_master_response)
                else:self.assertEqual(h.route_to_shadow(async_master_response),'checked')
            self.assertEqual(events,['write','signal','public-response','write']);self.assertEqual(nginx.read_bytes(),old)

    def test_no_unsealed_checkpoint_can_start_a_rollout(self):
        (self.baseline/'campaign-prefix.json').write_bytes(b'{"throughBlock":27728669}')
        with mock.patch.object(h,'BASELINE_SHA',h.sha((self.baseline/'campaign-prefix.json').read_bytes())),mock.patch.object(h,'checked_host'),mock.patch.object(c,'promote') as promote:
            self.assertTrue(c.next_package()['unchanged']);promote.assert_not_called()

class RuntimeAdmissionTests(unittest.TestCase):
    """The real disk verifier distinguishes two fixed baselines and refuses all other combinations."""
    def setUp(self):
        self.st = ExitStack()
        self.addCleanup(self.st.close)
        self.root = Path(self.st.enter_context(TemporaryDirectory()))
        units = self.root / 'systemd'
        units.mkdir()
        self.live = units / (h.LIVE+'.d')
        self.live.mkdir()
        self.st.enter_context(mock.patch.object(h,'trusted'))
        def pin(path, data):
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
            return h.sha(data)
        self.pin = pin
        self.old_app, self.new_app = self.root/'104', self.root/'106'
        self.legacy_unit='zz-104-test.conf'
        self.new_unit='zz-106-verified-incoming.conf'
        base_pin=pin(units/h.LIVE,b'known stable unit')
        n_pin=pin(self.root/'kasumi-20261109/tools/kasumi-live.node',b'known native')
        self.runtime_pin=pin(self.old_app/'ops/runtime.json',b'old runtime')
        api_pin=pin(self.old_app/'ops/verify_api.py',b'old acceptance')
        self.old_raw=f'ExecStart=/usr/bin/env --chdir={self.old_app}/release PORT=4039 METRICS_PORT=9469 node index.js\n'.encode()
        self.old_drop=pin(self.live/self.legacy_unit,self.old_raw)
        self.new_raw=f'ExecStart=/usr/bin/env --chdir={self.new_app}/release PORT=4039 METRICS_PORT=9469 node index.js\n'.encode()
        new_runtime=pin(self.new_app/'ops/runtime.json',b'new runtime')
        new_verifier=self.new_app/'ops/incoming.py'
        verify_pin=pin(new_verifier,b'new acceptance')
        self.manifest=self.new_app/'inputs/sealed.json'
        manifest_pin=pin(self.manifest,b'sealed incoming scope')
        install=self.new_app/'ops/seal.json'
        receipt=pin(install,b'fixed incoming input admission')
        self.profile=h.Runtime(self.new_app,self.new_unit,new_runtime,h.sha(self.new_raw),
                               ((install,receipt),(self.manifest,manifest_pin)),new_verifier,verify_pin,manifest_pin)
        for name,val in [('BASE',self.root),('APP',self.old_app),('LIVE_DIR',self.live),('UNITS',units),
                         ('BASELINE_UNIT',self.legacy_unit),('DROP_PINS',{self.legacy_unit:self.old_drop}),
                         ('BASE_UNIT_PIN',base_pin),('NATIVE_PIN',n_pin),('RUNTIME',self.runtime_pin),
                         ('VERIFY_API_PIN',api_pin),('INCOMING_RUNTIME',self.profile)]:
            self.st.enter_context(mock.patch.object(h,name,val))

    def test_both_runtime_inventories_restore_without_changing_the_selected_stage(self):
        selected = self.live/h.DATA_OVERRIDE
        selected.write_bytes(b'an immutable legacy-stage pointer')
        self.assertEqual(h.verified_runtime().runtime_sha,self.runtime_pin)
        self.pin(self.live/self.new_unit,self.new_raw)
        self.assertIs(h.verified_runtime(),self.profile)
        self.assertEqual(selected.read_bytes(),b'an immutable legacy-stage pointer')
        self.manifest.write_bytes(b'replacement')
        with self.assertRaisesRegex(ValueError,'unexpected runtime file'):
            h.verified_runtime()
        (self.live/self.new_unit).unlink()
        self.assertEqual(h.verified_runtime().runtime_sha,self.runtime_pin)
        unknown=self.live/'zz-evil.conf'; unknown.write_bytes(b'not recognized')
        with self.assertRaisesRegex(ValueError,'Pi unit config differs'):
            h.verified_runtime()

    def test_private_launch_is_last_and_rewrites_only_the_two_ports(self):
        self.pin(self.live/self.new_unit,self.new_raw)
        self.assertGreater(h.PRIVATE_LAUNCH,self.new_unit)
        expected=self.new_raw.replace(b'PORT=4039 ',b'PORT=4040 ').replace(b'PORT=9469 ',b'PORT=9470 ')
        pin='b'*64
        private=c.private_launch(h.verified_runtime(),pin)
        self.assertTrue(private.endswith(b'ExecStart=\n'+expected))
        self.assertIn(f'BindPaths={c.pinpath(pin)}/canary/live:{h.DB}\n'.encode(),private)
        self.assertIn(b'Restart=no\n',private)
        (self.live/self.new_unit).write_bytes(self.new_raw.replace(b'4039',b'9999'))
        with self.assertRaisesRegex(ValueError,'unexpected runtime file'):
            c.private_launch(self.profile,pin)

    def test_clone_replaces_only_the_permanent_inode_preflight(self):
        from dataclasses import replace
        text = (f'[Service]\nEnvironmentFile={self.new_app}/ops/incoming.env\n'
                f'ExecStartPre=/usr/bin/python3 -I {self.new_app}/ops/preflight.py {self.profile.runtime_sha} production\n'
                'ExecStart=\n').encode() + self.new_raw
        profile = replace(self.profile,drop_sha=self.pin(self.live/self.new_unit,text))
        pin='c'*64
        with mock.patch.object(h,'INCOMING_RUNTIME',profile):
            new=c.private_drop(self.new_unit,profile,pin)
            self.assertEqual(new.splitlines()[2],f'ExecStartPre=/usr/bin/python3 -I {h.CODE}/controller.py incoming-private {pin}'.encode())
            self.assertEqual(new.splitlines()[0:2]+new.splitlines()[3:],text.splitlines()[0:2]+text.splitlines()[3:])
            self.assertEqual(c.private_drop(self.legacy_unit,profile,pin),self.old_raw)
            (self.live/self.new_unit).write_bytes(text+b'unknown setting')
            with self.assertRaisesRegex(ValueError,'unexpected runtime file'):
                c.private_drop(self.new_unit,profile,pin)

    def test_clone_checks_input_environment_all_runtime_bytes_and_private_inode(self):
        from dataclasses import replace
        import hashlib
        def j(doc):return json.dumps(doc).encode()
        pin='c'*64;db=self.root/'db';db.mkdir()
        # Use a private test namespace equivalent to a bind mount.
        stage=self.root/'stages'/pin/'canary';stage.mkdir(parents=True)
        (stage/'live').symlink_to(db,target_is_directory=True)
        identity=bytes.fromhex(h.DB_ID)
        data=b'a'*24+identity+b'x'*5
        (db/'MANIFEST').write_bytes(data+hashlib.sha256(data).digest())
        artifact=self.new_app/'release/combined.js';artifact_sha=self.pin(artifact,b'release')
        source=b'original source'
        bound={'sourceSha256':h.sha(source),'predicateSha256':'b8b71dc36ba8480ce9b2d6d142f0158195480d63368c471c1e481f52fbf4d8ee'}
        m=j(bound);msha=h.sha(m);mf=self.new_app/'inputs'/msha/'manifest.json';self.pin(mf,m);self.pin(mf.parent/'source.json',source)
        inventory={'files':{'combined.js':artifact_sha},'permanentInode':db.stat().st_ino+1,'databaseId':h.DB_ID}
        def profile():
            return replace(self.profile,runtime_sha=self.pin(self.new_app/'ops/runtime.json',j(inventory)),incoming_manifest_sha=msha,
                           receipt_pins=((mf,msha),(mf.parent/'source.json',h.sha(source))))
        with mock.patch.object(h,'DB',db),mock.patch.object(h,'STAGES',stage.parent.parent),mock.patch.dict(os.environ,{
                'STATS_INCOMING_BRIDGE_FILE':str(mf),'STATS_INCOMING_BRIDGE_SHA256':msha}):
            prof=profile()
            with mock.patch.object(h,'INCOMING_RUNTIME',prof):
                c.verify_incoming_clone(prof,pin)
                with mock.patch.dict(os.environ,{'STATS_INCOMING_BRIDGE_SHA256':'a'*64}),self.assertRaisesRegex(ValueError,'environment'):
                    c.verify_incoming_clone(prof,pin)
                artifact.write_bytes(b'unreviewed')
                with self.assertRaisesRegex(ValueError,'unexpected runtime file'):
                    c.verify_incoming_clone(prof,pin)
                artifact.write_bytes(b'release')
            inventory['permanentInode']=db.stat().st_ino
            prof=profile()
            with mock.patch.object(h,'INCOMING_RUNTIME',prof),self.assertRaisesRegex(ValueError,'database identity'):
                c.verify_incoming_clone(prof,pin)

    def test_extended_clone_rejects_extra_or_missing_dist_files(self):
        artifact=self.new_app/'release/dist/main.js'
        self.pin(artifact,b'application')
        inventory={'files':{'package.json':'p','yarn.lock':'y','dist/main.js':'m'}}
        c.verify_extended_inventory(self.profile,inventory)
        other=artifact.parent/'unlisted.js'
        self.pin(other,b'unlisted')
        with self.assertRaisesRegex(ValueError,'file set'):
            c.verify_extended_inventory(self.profile,inventory)
        other.unlink()
        artifact.unlink()
        with self.assertRaisesRegex(ValueError,'file set'):
            c.verify_extended_inventory(self.profile,inventory)

    def test_extended_runtime_authenticates_both_inventories_and_selected_inputs(self):
        from dataclasses import replace
        first=self.profile
        old_checker=f'ExecStartPre=/usr/bin/python3 -I {first.app}/ops/preflight.py {first.runtime_sha} production\n'
        old_conf=b'[Service]\n'+old_checker.encode()+self.new_raw
        first=replace(first, drop_sha=self.pin(self.live/self.new_unit,old_conf))
        root=self.root/'107';manifest=b'combined final input'
        # Actual #107 keeps its selected immutable source in #106's input store.
        latest_manifest=first.app/'inputs'/h.sha(manifest)/'manifest.json'
        source_pin=self.pin(latest_manifest,manifest)
        verifier=root/'ops/check.py';verifier_pin=self.pin(verifier,b'107 acceptance')
        runtime_pin=self.pin(root/'ops/runtime.json',b'107 immutable inventory')
        new_checker=f'ExecStartPre=/usr/bin/python3 -I {root}/ops/preflight.py {source_pin} production\n'
        checksum_preflight=b'ExecStartPre=/usr/bin/sha256sum --check /sealed-preflight.sha256\n'
        new_raw=b'[Service]\n'+checksum_preflight+new_checker.encode()+f'ExecStart=/usr/bin/env --chdir={root}/release PORT=4039 METRICS_PORT=9469 node index.js\n'.encode()
        name='zz-107-extended-incoming.conf';drop_pin=self.pin(self.live/name,new_raw)
        extended=h.Runtime(root,name,runtime_pin,drop_pin,((latest_manifest,source_pin),),verifier,verifier_pin,source_pin)
        with mock.patch.object(h,'INCOMING_RUNTIME',first), mock.patch.object(h,'EXTENDED_RUNTIME',extended):
            self.assertEqual(h.incoming_chain(h.verified_runtime()),(first,extended))
            self.assertEqual(set(h.runtime_drop_pins(extended)),{self.legacy_unit,self.new_unit,name})
            pin='e'*64
            for layer in [first,extended]:
                self.assertIn(f'incoming-private {pin} {layer.runtime_sha}\n'.encode(),c.private_drop(layer.drop_name,extended,pin))
            self.assertIn(checksum_preflight,c.private_drop(extended.drop_name,extended,pin))
            self.assertIn(str(root/'release').encode(),c.private_launch(extended,pin))
            with self.assertRaisesRegex(ValueError,'exact runtime pin'):
                c.verify_incoming_clone(extended,pin)
            with self.assertRaisesRegex(ValueError,'unexpected private runtime inventory'):
                c.verify_incoming_clone(extended,pin,'x'*64)
            with mock.patch.object(c,'load_verifier') as load:
                load.return_value.verify_incoming.return_value={'manifestSha256':first.incoming_manifest_sha}
                with self.assertRaisesRegex(ValueError,'confirm the pinned scope'):c.incoming_acceptance(4040,extended)
                load.assert_called_once_with(verifier,verifier_pin,'pi106_acceptance')
                load.return_value.verify_incoming.return_value={'manifestSha256':source_pin}
                self.assertEqual(c.incoming_acceptance('public',extended)['incomingBridge']['manifestSha256'],source_pin)
            (self.live/self.new_unit).unlink()
            with self.assertRaisesRegex(ValueError,'Pi unit config differs'):h.verified_runtime()
            self.pin(self.live/self.new_unit,old_conf)
            self.manifest.write_bytes(b'altered prior release')
            with self.assertRaisesRegex(ValueError,'unexpected runtime file'):h.verified_runtime()
            self.pin(self.manifest,b'sealed incoming scope')
            (self.live/name).unlink()
            self.assertIs(h.verified_runtime(),first)
            (self.live/self.new_unit).unlink()
            self.assertEqual(h.verified_runtime().runtime_sha,self.runtime_pin)

    def test_participation_requires_both_pinned_scopes_and_restores_107(self):
        from dataclasses import replace
        original=self.profile
        self.pin(self.live/self.new_unit,self.new_raw)
        ext=replace(original,app=self.root/'107',drop_name='zz-107.conf')
        self.pin(ext.app/'ops/runtime.json',(original.app/'ops/runtime.json').read_bytes())
        self.pin(self.live/ext.drop_name,self.new_raw)
        app=self.root/'108'
        account={'throughBlock':28309560,'throughHash':'0x478f214dc215753a5ee9222b26438314e0cc1e4c98ded30dc0f69e4d7bb4d4b9',
                 'witnessSha256':'6cb68e586f1fb31823f27c96d9f6a6081a89e10035ce22f378207ca5875d0929'}
        data=json.dumps(account).encode();pin=h.sha(data);path=app/'inputs'/pin/'manifest.json';self.pin(path,data)
        checker=f'ExecStartPre=/usr/bin/python3 -I {app}/ops/preflight.py {pin} production\n'
        launch=f'ExecStart=/usr/bin/env --chdir={app}/release PORT=4039 METRICS_PORT=9469 node app.js\n'
        raw=(checker+launch).encode();name='zz-108.conf'
        newest=replace(ext,app=app,drop_name=name,drop_sha=self.pin(self.live/name,raw),
                       runtime_sha=self.pin(app/'ops/runtime.json',b'108 inventory'),earlier_account_sha=pin,
                       receipt_pins=(*ext.receipt_pins,(path,pin)))
        with mock.patch.object(h,'EXTENDED_RUNTIME',ext),mock.patch.object(h,'PARTICIPATION_RUNTIME',newest):
            self.assertEqual(h.incoming_chain(h.verified_runtime()),(original,ext,newest))
            self.assertIn(f'incoming-private {"c"*64} {newest.runtime_sha}\n'.encode(),c.private_drop(name,newest,'c'*64))
            with mock.patch.dict(os.environ,{'STATS_EARLIER_ACCOUNT_FILE':str(path),'STATS_EARLIER_ACCOUNT_SHA256':pin}):
                c.verify_earlier_account_clone(newest)
                with mock.patch.dict(os.environ,{'STATS_EARLIER_ACCOUNT_SHA256':ext.incoming_manifest_sha}):
                    with self.assertRaisesRegex(ValueError,'earlier-account clone environment'):
                        c.verify_earlier_account_clone(newest)
            with mock.patch.object(c,'load_verifier') as load:
                fn=load.return_value.verify_incoming
                fn.return_value={'manifestSha256':ext.incoming_manifest_sha}
                with self.assertRaisesRegex(ValueError,'earlier-account verifier'):
                    c.incoming_acceptance(4040,newest)
                fn.return_value['earlierAccounts']={'sha256':pin}
                self.assertEqual(c.incoming_acceptance(4040,newest)['incomingBridge'],fn.return_value)
            (self.live/ext.drop_name).unlink()
            with self.assertRaisesRegex(ValueError,'unit config differs'):h.verified_runtime()
            self.pin(self.live/ext.drop_name,self.new_raw)
            path.write_bytes(b'untrusted account manifest')
            with self.assertRaisesRegex(ValueError,'unexpected runtime file'):h.verified_runtime()
            (self.live/name).unlink()
            self.assertIs(h.verified_runtime(),ext)

    def account_refresh_fixture(self):
        """Set up a real four-drop chain whose last two selections run identical executable bytes."""
        from dataclasses import replace
        first=self.profile
        self.pin(self.live/first.drop_name,self.new_raw)
        ext=replace(first,app=self.root/'107',drop_name='zz-107.conf',
                    runtime_sha=self.pin(self.root/'107/ops/runtime.json',b'107 executable'))
        self.pin(self.live/ext.drop_name,self.new_raw)
        app=self.root/'108';stage=self.root/'108a';parent_pin=h.sha(b'previous account')
        parent_input=app/'inputs'/parent_pin/'manifest.json';self.pin(parent_input,b'previous account')
        launch=f'ExecStart=/usr/bin/env --chdir={app}/release PORT=4039 METRICS_PORT=9469 node index.js\n'
        parent=replace(first,app=app,drop_name='zz-108.conf',earlier_account_sha=parent_pin,
                       runtime_sha=self.pin(app/'ops/runtime.json',b'108 executable'),drop_sha=self.pin(self.live/'zz-108.conf',launch.encode()),
                       receipt_pins=(*first.receipt_pins,(parent_input,parent_pin)))
        account_pin=h.sha(b'refreshed account');account=stage/'inputs'/account_pin/'manifest.json'
        self.pin(account,b'refreshed account')
        arguments=f'STATS_EARLIER_ACCOUNT_FILE={account} STATS_EARLIER_ACCOUNT_SHA256={account_pin} '
        check=f'ExecStartPre=/usr/bin/python3 -I {stage}/ops/preflight.py {account_pin} production\n'
        drop=(check+launch.replace('node index.js',arguments+'node index.js')).encode()
        child=replace(parent,drop_name='zz-108a.conf',drop_sha=self.pin(self.live/'zz-108a.conf',drop),
                      receipt_pins=(*first.receipt_pins,(account,account_pin)),earlier_account_sha=account_pin,account_stage=stage)
        earlier=self.root/'old-burn';burn_pin=self.pin(earlier,b'old burn source')
        for key,value in [('EXTENDED_RUNTIME',ext),('PARTICIPATION_RUNTIME',parent),('ACCOUNT_REFRESH_RUNTIME',child),
                          ('INCOMING_APP',first.app),('BURN_HISTORY_INPUT',earlier),('BURN_HISTORY_PIN',burn_pin)]:
            self.st.enter_context(mock.patch.object(h,key,value))
        return parent,child,drop

    def test_exec_refresh_keeps_original_app_and_all_permanent_preflights(self):
        parent,child,drop=self.account_refresh_fixture()
        self.assertIs(h.verified_runtime(),child)
        self.assertEqual(h.incoming_chain(child)[-2:],(parent,child))
        pin='a'*64;cloned=c.private_drop(child.drop_name,child,pin)
        self.assertEqual(cloned,drop.replace(b' production\n',(' campaign-private '+pin+'\n').encode()))
        self.assertIn(b'PORT=4040 METRICS_PORT=9470',c.private_launch(child,pin))
        self.assertIn(str(h.account_path(child)).encode(),c.private_launch(child,pin))
        with self.assertRaisesRegex(ValueError,'production preflight'):
            c.private_drop(child.drop_name,child,'../bad')
        with mock.patch.object(h,'verify_pins',side_effect=RuntimeError('inspected original layer')) as verify:
            with self.assertRaisesRegex(RuntimeError,'inspected original layer'):
                c.verify_incoming_clone(child,pin,parent.runtime_sha)
            self.assertEqual(verify.call_args.args[0][0],(parent.app/'ops/runtime.json',parent.runtime_sha))
        (self.live/parent.drop_name).unlink()
        with self.assertRaisesRegex(ValueError,'unit config differs'):h.verified_runtime()
        (self.live/parent.drop_name).write_bytes(b'previous')
        (self.live/child.drop_name).unlink()
        with self.assertRaisesRegex(ValueError,'unexpected runtime file'):h.verified_runtime()

    def test_data_only_scope_refuses_old_evidence_and_unrelated_launch_changes(self):
        parent,child,drop=self.account_refresh_fixture()
        with mock.patch.object(c,'load_verifier') as load:
            result={'manifestSha256':child.incoming_manifest_sha,'earlierAccounts':{'sha256':parent.earlier_account_sha}}
            load.return_value.verify_incoming.return_value=result
            with self.assertRaisesRegex(ValueError,'earlier-account verifier'):
                c.incoming_acceptance('public',child)
            result['earlierAccounts']['sha256']=child.earlier_account_sha
            self.assertEqual(c.incoming_acceptance('public',child),{'incomingBridge':result})
        for old,new,reason in [(b'PORT=9469',b'PORT=8000','launcher differs'),
                               (b'node index.js',b'node another.js','launcher differs'),
                               (b'node index.js',b'STATS_EARLIER_ACCOUNT_SHA256=unexpected node index.js','account argument')]:
            self.pin(self.live/child.drop_name,drop.replace(old,new))
            with self.assertRaisesRegex(ValueError,reason):h.verify_account_launch(child)
        self.pin(self.live/child.drop_name,drop)
        h.account_path(child).write_bytes(b'corruption')
        with self.assertRaisesRegex(ValueError,'unexpected runtime file'):h.verified_runtime()
        (self.live/child.drop_name).unlink()
        self.assertIs(h.verified_runtime(),parent)

    def test_data_only_journal_and_effective_process_are_bound_to_the_actual_layer(self):
        parent,child,_=self.account_refresh_fixture()
        self.assertEqual(parent.runtime_sha,child.runtime_sha)
        old={'runtimeSha256':parent.runtime_sha};new={**old,**c.selection_receipt(child)}
        self.assertTrue(c.matches_selection(old,parent));self.assertTrue(c.matches_selection(new,child))
        self.assertFalse(c.matches_selection(old,child));self.assertFalse(c.matches_selection(new,parent))
        env=h.account_refresh_environment(child)
        encode=lambda values:b'\0'.join((key+'='+value).encode() for key,value in values.items())+b'\0'
        h.verify_account_process(child,encode(env))
        for field in env:
            with self.assertRaisesRegex(ValueError,'active process data selection'):
                h.verify_account_process(child,encode(dict(env,**{field:'old'})))
        with self.assertRaisesRegex(ValueError,'active process data selection'):
            h.verify_account_process(child,encode(env)+('STATS_EARLIER_ACCOUNT_SHA256='+child.earlier_account_sha).encode())

    def complete_evidence_fixture(self):
        from dataclasses import replace
        parent,current,launcher=self.account_refresh_fixture()
        app=self.root/'109';stages=self.root/'stages'
        encode=lambda value:json.dumps(value,separators=(',',':')).encode()
        common={'genesisHash':'genesis','policyHash':'policy','admissionDigest':'admission'}
        historical=dict(common,schema='pi-historical-burn-campaign-prefix-v1',startBlock=27720478,startParentHash='old',
                        throughBlock=28191816,throughHash='boundary',throughTimestamp=102,burnCount=77,burnedXor='14312.9922415',tonswapCount=60,tonswapXor='13934.4')
        final=h.sha(encode(historical));stage=stages/final
        self.pin(stage/'served-prefix.json',encode(historical));self.pin(self.live/h.DATA_OVERRIDE,('# campaign-prefix '+final+'\n').encode())
        cold=self.root/'campaign-proof-verified'/(final+'.json')
        archive='07fdabfd6fa947da067c7f46d43c42efaaa0244aaff8c2baa279094d121ad268'
        raw='5dea41302aaa344cea757d7587e413f48115aaf3c1f47e1feb65a9f3f4a7d9f4'
        approval=dict(manifestSha256=final,networkAccess=False,verifiedThrough=28191816,
                      previousManifestSha256='65b67fcd9f4240fa46605ba4ac06fcf7fb94afe8e9f60f7c4b6f356578ba8ed1',
                      piRawSourceSha256=raw,mof2RawSourceSha256=raw,archiveSha256=archive,piArchiveSha256=archive)
        cut=dict(manifestSha256=final,accepted={'pin':final,'pid':9},permanentPid=9,pending=False,canaryStopped=True,
                 cloneRemoved=True,temporaryRuleRemoved=True,results={'post-cleanup':{}},
                 cold={'nativeVerifiedBlocks':471339,'decodedBlocks':471339,'networkAccess':False,'externalApprovalSha256':h.sha(encode(approval))})
        fixed=[(path,self.pin(path,data)) for path,data in [(app/'ops/campaign-admission.json',encode(cut)),(cold,encode(approval))]]
        fresh=dict(common,schema='pi-public-burn-prefix-v1',startBlock=28191817,startParentHash='boundary',throughBlock=28281699,
                   throughHash='terminal',throughTimestamp=700,burnCount=1,burnedXor='10',tonswapCount=0,tonswapXor='0',sourceSha256=h.sha(b'burn evidence'))
        recent=app/'inputs/burn/manifest.json';burn_pin=self.pin(recent,encode(fresh));self.pin(recent.parent/'source.json',b'burn evidence')
        point=lambda height,hash,ms:dict(height=height,hash=hash,timestampMs=ms)
        last=point(28191816,'boundary',102999);first=point(28191817,'child',106000)
        left={'before':point(27720477,'old',1),'first':point(27720478,'first',2),'last':last,'after':first,'movements':[]}
        right={'before':last,'first':first,'last':point(28281699,'terminal',700003),'after':point(28281700,'next',712000),'movements':[]}
        attached=dict(common,schema='pi-verified-incoming-bridge-v1',segments=[left,right],sourceSha256=h.sha(b'sparse proof'))
        incoming=app/'inputs/bridge/manifest.json';pin=self.pin(incoming,encode(attached));self.pin(incoming.parent/'source.json',b'sparse proof')
        checker=self.pin(app/'ops/full_before_campaign.py',b'109 exact module')
        ins=f'STATS_INCOMING_BRIDGE_FILE={incoming} STATS_INCOMING_BRIDGE_SHA256={pin} PUBLIC_BURN_HISTORY_PATH={recent} PUBLIC_BURN_HISTORY_SHA256={burn_pin} '
        command=[x for x in launcher.decode().splitlines() if x.startswith('ExecStart=/usr/bin/env ')][0]
        drop=(f'ExecStartPre=/usr/bin/python3 -I {app}/ops/preflight.py {pin} production\n'+command.replace('node index.js',ins+'node index.js')+'\n').encode()
        unit='zz-109.conf';profile=replace(current,drop_name=unit,drop_sha=self.pin(self.live/unit,drop),incoming_manifest_sha=pin,
                         complete=h.CompleteEvidence(app,incoming,recent,checker),
                         receipt_pins=(*current.receipt_pins,(incoming,pin),*fixed))
        for name,v in [('STAGES',stages),('FINAL_CAMPAIGN_PIN',final),('FULL_POSTFORK_BURN_PIN',burn_pin),('COMPLETE_RUNTIME',profile)]:
            self.st.enter_context(mock.patch.object(h,name,v))
        return current,profile,stage,historical,attached

    def test_final_data_profile_preserves_accounts_and_expands_only_qualified_bridge_and_burn(self):
        old,profile,stage,_,_=self.complete_evidence_fixture()
        self.assertIs(h.verified_runtime(),profile)
        self.assertEqual(len(h.incoming_chain(profile)),5)
        private=c.private_drop(profile.drop_name,profile,stage.name)
        self.assertIn(f'{profile.incoming_manifest_sha} campaign-private {stage.name}\n'.encode(),private)
        launch=c.private_launch(profile,stage.name)
        actual=h.account_refresh_environment(profile)
        for key,val in actual.items():
            if not key.startswith('PUBLIC_TONSWAP_CAMPAIGN_'):self.assertIn(f'{key}={val}'.encode(),launch)
        self.assertEqual(actual['PUBLIC_TONSWAP_CAMPAIGN_SHA256'],stage.name)
        self.assertEqual(actual['PUBLIC_TONSWAP_CAMPAIGN_PATH'],str(stage/'served-prefix.json'))
        environment=b'\0'.join((key+'='+val).encode() for key,val in actual.items())+b'\0'
        h.verify_account_process(profile,environment)
        with self.assertRaisesRegex(ValueError,'active process data selection'):
            h.verify_account_process(profile,environment.replace(actual['PUBLIC_TONSWAP_CAMPAIGN_PATH'].encode(),b'/old/stage'))
        self.assertEqual(h.account_path(old),h.account_path(profile))
        self.assertFalse(c.matches_selection(dict(runtimeSha256=old.runtime_sha,**c.selection_receipt(old)),profile))
        with mock.patch.object(h,'verified_runtime',return_value=profile):
            with self.assertRaisesRegex(ValueError,'need the final campaign pin'):
                c.preflight('a'*64,'b'*64,'production')
        (self.live/old.drop_name).unlink()
        with self.assertRaisesRegex(ValueError,'Pi unit config differs'):h.verified_runtime()

    def test_final_scope_rejects_wrong_sparse_neighbor_uncertified_stage_or_changed_account_input(self):
        from dataclasses import replace
        old,profile,stage,_,incoming=self.complete_evidence_fixture()
        with self.assertRaisesRegex(ValueError,'missing final cold'):
            h.verify_complete_evidence(replace(profile,receipt_pins=old.receipt_pins))
        with self.assertRaisesRegex(ValueError,'qualified account scope'):
            h.verify_account_launch(replace(profile,earlier_account_sha='f'*64))
        incoming['segments'][1]['before']=dict(incoming['segments'][1]['before'],hash='different')
        digest=self.pin(profile.complete.incoming_file,json.dumps(incoming,separators=(',',':')).encode())
        with self.assertRaisesRegex(ValueError,'wrong post-fork'):
            h.verify_complete_evidence(replace(profile,incoming_manifest_sha=digest))
        self.pin(self.live/h.DATA_OVERRIDE,b'# campaign-prefix old\n')
        with self.assertRaisesRegex(ValueError,'needs the admitted final'):h.verify_complete_evidence(replace(profile,incoming_manifest_sha=digest))

    def test_final_api_uses_qualified_full_checker_and_exact_live_burn_minimum(self):
        old,profile,stage,history,_=self.complete_evidence_fixture()
        final=stage/'served-prefix.json';now=1794300000
        live=dict(startBlock=28191817,throughBlock=28310000,throughTimestamp=now,burnCount=1,burnedXor='10',tonswapCount=0,tonswapXor='0')
        cap={'indexedBlock':live['throughBlock'],'entitlementsReady':False}
        reply={'data':{'publicTonswapCampaignActivity':{k:history[k] for k in c.FIELDS.split()},'publicBurnActivity':live,'indexerCapabilities':cap}}
        with mock.patch.object(c.time,'time',return_value=now),mock.patch.object(h,'verified_runtime',return_value=profile),mock.patch.object(c,'load_verifier') as load,mock.patch.object(c,'incoming_acceptance',return_value={}),mock.patch.object(c,'acceptance_api') as legacy:
            api=load.return_value;api.full_before_campaign.return_value={'completePreviousChecks':True};api.gql.return_value=reply
            out=c.verify_api(4039,final,12);legacy.assert_not_called()
            load.assert_called_once_with(profile.complete.stage/'ops/full_before_campaign.py',profile.complete.checker_sha,'pi109_acceptance')
            self.assertTrue(out['completePreviousChecks']);self.assertEqual(out['historicalCampaign'],reply['data'])
            for changed in [dict(burnCount=0),dict(tonswapCount=1),dict(throughBlock=28310001),dict(throughTimestamp=now-66),
                            dict(burnedXor='1000000000000000000000000009.999999999999999999',tonswapXor='1000000000000000000000000000',burnCount=2,tonswapCount=1)]:
                with self.assertRaises(ValueError):c.verify_complete_recent(dict(live,**changed),cap)
            with self.assertRaisesRegex(ValueError,'unexpected complete campaign'):
                c.verify_api(4039,self.manifest,12)

    def archived_fixture(self):
        from dataclasses import replace
        _,previous,stage,_,_=self.complete_evidence_fixture()
        newapp=self.root/'110';encode=lambda obj:json.dumps(obj,sort_keys=True,separators=(',',':')).encode()
        common={'schema':'pi-verified-earlier-account-participation-v1','admissionDigest':'admitted','throughBlock':28309560,
                'uncertain':[[28300000+n,n] for n in range(6)]}
        before={**common,'witnessSha256':'previous','knownOwnerDigests':[h.sha(str(i).encode()) for i in range(36)]}
        fresh={**before,'witnessSha256':'expanded','knownOwnerDigests':[h.sha(str(i).encode()) for i in range(338)]}
        self.pin(h.account_path(previous),encode(before))
        account=h.sha(encode(fresh));newaccount=newapp/'inputs'/account/'manifest.json';self.pin(newaccount,encode(fresh))
        fields=['transactions','bridgeIncomingTransactions','bridgeOutgoingTransactions']
        source={'schema':'pi-qualified-utc-counter-days-v1','admissionDigest':'admitted','fields':fields,
                'days':[{'day':key,'firstBlock':1,'lastBlock':num} for key,num in h.ARCHIVED_DAY_SIZES.items()]}
        count=h.sha(encode(source));counter=newapp/'inputs'/count/'counters.json';self.pin(counter,encode(source))
        old={'files':{'package.json':h.sha(b'package'),'dist/src/graphql/schema.js':h.sha(b'schema'),'dist/src/graphql/resolvers.js':h.sha(b'resolvers')},
             'permanentInode':112,'sourceCommit':'old','databaseId':'same'}
        self.pin(previous.app/'ops/runtime.json',encode(old))
        overlay={name:self.pin(newapp/'release'/name,('qualified '+name).encode()) for name in h.ARCHIVED_JS}
        updated={'files':{**old['files'],**overlay},'overlay':overlay,'permanentInode':112,'sourceBase':'old',
                 'databaseId':'same','previousRuntimeSha256':previous.runtime_sha}
        runtime_pin=self.pin(newapp/'ops/runtime.json',encode(updated))
        base=(f'ExecStart=/usr/bin/env --chdir={previous.app}/release PORT=4039 METRICS_PORT=9469 '
              f'STATS_EARLIER_ACCOUNT_FILE={h.account_path(previous)} STATS_EARLIER_ACCOUNT_SHA256={previous.earlier_account_sha} '
              f'STATS_INCOMING_BRIDGE_SHA256={previous.incoming_manifest_sha} /opt/node-v24.22.2-linux-x64/bin/node {previous.app}/release/dist/src/combined.js')
        unit='zz-110-archived.conf'
        self.pin(self.live/previous.drop_name,(base+'\n').encode())
        changed=(base.replace(str(h.account_path(previous)),str(newaccount)).replace(previous.earlier_account_sha,account)
                 .replace(str(previous.app/'release'),str(newapp/'release')).replace(' /opt/node-',f' STATS_ARCHIVED_COUNTER_FILE={counter} STATS_ARCHIVED_COUNTER_SHA256={count} /opt/node-'))
        launch=(f'ExecStartPre=/usr/bin/python3 -I {newapp}/ops/preflight.py {count} production\n'+changed+'\n').encode()
        profile=replace(previous,app=newapp,drop_name=unit,drop_sha=self.pin(self.live/unit,launch),runtime_sha=runtime_pin,
                        receipt_pins=((counter,count),(newaccount,account)),earlier_account_sha=account,account_stage=newapp,counters=h.ArchivedCounters(counter,count))
        for key,value in [('ARCHIVED_RUNTIME',profile),('ARCHIVED_ROSTER_PIN',account),('ARCHIVED_ROSTER_SOURCE_PIN',h.sha(encode(fresh)+b'\n')),('ARCHIVED_COUNTER_PIN',count)]:
            self.st.enter_context(mock.patch.object(h,key,value))
        return previous,profile,stage,old,updated,launch

    def test_six_layers_preserve_complete_runtime_and_bind_all_effective_inputs(self):
        old,profile,stage,_,_,launch=self.archived_fixture()
        self.assertIs(h.selected_runtime(),profile)
        self.assertEqual(h.incoming_chain(profile)[-2:],(old,profile))
        h.verify_archived_inputs(old,profile);h.verify_account_launch(profile)
        env=h.account_refresh_environment(profile)
        self.assertEqual(env['PUBLIC_TONSWAP_CAMPAIGN_SHA256'],h.FINAL_CAMPAIGN_PIN)
        self.assertEqual(env['STATS_INCOMING_BRIDGE_FILE'],str(old.complete.incoming_file))
        raw=b'\0'.join((k+'='+v).encode() for k,v in env.items())+b'\0'
        h.verify_account_process(profile,raw)
        with self.assertRaisesRegex(ValueError,'process data selection'):
            h.verify_account_process(profile,raw.replace(profile.counters.sha256.encode(),b'old',1))
        private=c.private_drop(profile.drop_name,profile,h.FINAL_CAMPAIGN_PIN)
        self.assertIn((profile.counters.sha256+' campaign-private '+h.FINAL_CAMPAIGN_PIN+'\n').encode(),private)
        self.assertIn(b'PORT=4040 ',c.private_launch(profile,h.FINAL_CAMPAIGN_PIN))
        path=self.live/profile.drop_name
        for wrong in (launch.replace(old.incoming_manifest_sha.encode(),b'else'),
                      launch.replace(b'STATS_ARCHIVED_COUNTER_FILE=',b'FAKE='),
                      launch.replace(b'PORT=4039',b'PORT=4141')):
            path.write_bytes(wrong)
            with self.assertRaises(ValueError):h.verify_account_launch(profile)
        path.unlink()
        self.assertIs(h.selected_runtime(),old)

    def test_archive_inventory_requires_exactly_three_files_and_unchanged_native_database(self):
        old,profile,_,before,after,_=self.archived_fixture()
        h.verify_archived_inventory(before,after)
        for extra in ({**after,'files':{**after['files'],'dist/src/worker/chain.js':'changed'}},
                      {**after,'permanentInode':111},
                      {**after,'overlay':{}},
                      {**after,'files':{k:v for k,v in after['files'].items() if k!='package.json'}}):
            with self.assertRaises(ValueError):h.verify_archived_inventory(before,extra)
        path=h.account_path(profile);data=h.load(path);data['uncertain']=[];path.write_text(json.dumps(data))
        with self.assertRaises(ValueError):h.verify_archived_inputs(old,profile)

    def test_archive_api_requires_full_previous_scope_and_half_open_counter_evidence(self):
        _,profile,_,_,_,_=self.archived_fixture()
        prior={'incomingBridge':{'manifestSha256':profile.incoming_manifest_sha,'actualCases':370,'earlierAccounts':{'sha256':h.ACCOUNT_REFRESH_PIN},
                                'burnSha256':h.FULL_POSTFORK_BURN_PIN},'closedVaults':{'fullRowMatches':294},'currentPrices':{'bookQuotes':{str(i):None for i in range(18)}}}
        counter={'sha256':profile.counters.sha256,'sourceBlocks':81529,'dayCount':6,'missingSecondAbsent':True,'fullDays':[1,2,3,4,5,6],'clippedDays':[2,3]}
        accounts={'sha256':profile.earlier_account_sha,'sourcePackageSha256':h.ARCHIVED_ROSTER_SOURCE_PIN,'known':338,'unresolved':6}
        with mock.patch.object(c,'load_verifier') as check:
            check.return_value.check.return_value={'predecessorChecks':prior,'archivedCounters':counter,'earlierParticipants':accounts}
            self.assertEqual(c.archived_acceptance(4042,profile,10),{**prior,'archivedCounters':counter,'earlierParticipants':accounts})
            self.assertEqual(c.incoming_acceptance(4039,profile)['incomingBridge'],prior['incomingBridge'])
            for k,v in [('dayCount',5),('missingSecondAbsent',False),('fullDays',[]),('sha256','bad')]:
                check.return_value.check.return_value={'predecessorChecks':prior,'archivedCounters':{**counter,k:v},'earlierParticipants':accounts}
                with self.assertRaisesRegex(ValueError,'UTC day scope'):c.archived_acceptance(4039,profile,10)
            check.return_value.check.return_value={'predecessorChecks':prior,'archivedCounters':counter,'earlierParticipants':{**accounts,'unresolved':5}}
            with self.assertRaisesRegex(ValueError,'account source'):c.archived_acceptance(4039,profile,10)

    def counter_extension_fixture(self):
        from dataclasses import replace
        _,old,stage,_,_,_=self.archived_fixture()
        extra=self.root/'111'
        parent_doc=h.load(old.counters.file)
        sorted_new=[dict(day=k,firstBlock=101,lastBlock=100+vals[0],sourceArchiveSha256=vals[1],
                         daySha256=vals[2],coldDecisionsSha256=vals[3],sparse=[]) for k,vals in h.ADDED_COUNTER_DAYS.items()]
        new_doc={**parent_doc,'days':sorted(parent_doc['days']+sorted_new,key=lambda row:row['day'])}
        encode=lambda obj:json.dumps(obj,separators=(',',':'),ensure_ascii=False).encode()
        b=encode(new_doc);pin=h.sha(b);path=extra/'inputs'/pin/'counters.json';self.pin(path,b)
        prof=replace(old,drop_name='zz-111-verified-network-day-extension.conf',counters=h.ArchivedCounters(path,pin,extra),receipt_pins=((path,pin),))
        conf=(self.live/old.drop_name).read_bytes().replace(str(old.app/'ops/preflight.py').encode(),str(extra/'ops/preflight.py').encode())
        conf=conf.replace(str(old.counters.file).encode(),str(path).encode()).replace(old.counters.sha256.encode(),pin.encode())
        prof=replace(prof,drop_sha=self.pin(self.live/prof.drop_name,conf))
        for k,v in [('COUNTER_EXTENSION_RUNTIME',prof),('EXTENDED_COUNTER_PIN',pin)]:self.st.enter_context(mock.patch.object(h,k,v))
        return old,prof,stage,parent_doc,new_doc,encode,conf

    def test_nine_complete_dates_keep_every_source_and_every_sparse_row_in_the_original_order(self):
        old,new,stage,prior,current,enc,conf=self.counter_extension_fixture()
        h.verify_counter_extension(old,new)
        self.assertEqual(old.runtime_sha,new.runtime_sha)
        previous_receipt={'runtimeSha256':old.runtime_sha,**c.selection_receipt(old)}
        next_receipt={'runtimeSha256':new.runtime_sha,**c.selection_receipt(new)}
        self.assertTrue(c.matches_selection(previous_receipt,old));self.assertTrue(c.matches_selection(next_receipt,new))
        self.assertFalse(c.matches_selection(previous_receipt,new));self.assertFalse(c.matches_selection(next_receipt,old))
        self.assertEqual(h.incoming_chain(new)[-2:],(old,new));self.assertIs(h.selected_runtime(),new)
        h.verify_account_launch(new);env=h.account_refresh_environment(new)
        self.assertEqual(env['STATS_ARCHIVED_COUNTER_SHA256'],new.counters.sha256)
        self.assertEqual(env['STATS_EARLIER_ACCOUNT_FILE'],str(h.account_path(old)))
        expected=(str(new.counters.extension_stage/'ops/preflight.py')+' '+new.counters.sha256+' campaign-private '+h.FINAL_CAMPAIGN_PIN).encode()
        self.assertIn(expected,c.private_drop(new.drop_name,new,h.FINAL_CAMPAIGN_PIN))
        self.assertIn(b'PORT=4040 ',c.private_launch(new,h.FINAL_CAMPAIGN_PIN))
        testfile=self.live/new.drop_name
        for change in (conf.replace(old.earlier_account_sha.encode(),b'wrong'),conf.replace(b'METRICS_PORT=9469',b'METRICS_PORT=9470')):
            testfile.write_bytes(change)
            with self.assertRaisesRegex(ValueError,'counter-only launcher'):h.verify_account_launch(new)
        testfile.unlink();self.assertIs(h.selected_runtime(),old)

    def test_counter_preservation_rejects_equidistant_movements_relabeled_receipts_and_record_reordering(self):
        import copy
        old,new,stage,prior,current,enc,_=self.counter_extension_fixture()
        for variation in ('old_data','same_total_different_time','prefix_lexical_order','new_proof','day_order','extra','bool'):
            o=copy.deepcopy(prior);n=copy.deepcopy(current)
            matched=next(d for d in n['days'] if d['day']==o['days'][0]['day']);first=o['days'][0]
            added=next(d for d in n['days'] if d['day'] in h.ADDED_COUNTER_DAYS)
            if variation=='old_data':matched['daySha256']='f'*64
            elif variation=='same_total_different_time':
                first['sparse']=[[100,3000,1,0,0]]
                matched['sparse']=[[100,3001,1,0,0]]
            elif variation=='prefix_lexical_order':
                matched['day']=matched.pop('day')
            elif variation=='new_proof':added['coldDecisionsSha256']='f'*64
            elif variation=='day_order':n['days'].reverse()
            elif variation=='bool':matched['firstBlock']=True
            else:n['days'].append(copy.deepcopy(added))
            with self.subTest(variation),self.assertRaises(ValueError):h.verified_counter_superset(enc(o),enc(n))

    def test_counter_only_api_receipt_rejects_dropped_old_days_or_unchecked_midnight(self):
        _,new,_,_,_,_,_=self.counter_extension_fixture()
        old={'manifestSha256':new.incoming_manifest_sha,'actualCases':370,'earlierAccounts':{'sha256':h.ACCOUNT_REFRESH_PIN},'burnSha256':h.FULL_POSTFORK_BURN_PIN}
        previous={'incomingBridge':old,'closedVaults':{'fullRowMatches':294},'currentPrices':{'bookQuotes':list(range(18))}}
        days=dict(sha256=new.counters.sha256,sourceBlocks=119022,dayCount=9,previousSha256=h.ARCHIVED_COUNTER_PIN,unchangedDays=6,
                  addedDays=sorted(h.ADDED_COUNTER_DAYS),actualCases=245,missingSecondAbsent=True,fullDays=list(range(9)),clippedDays=[1,2])
        account=dict(sha256=new.earlier_account_sha,sourcePackageSha256=h.ARCHIVED_ROSTER_SOURCE_PIN,known=338,unresolved=6)
        with mock.patch.object(c,'load_verifier') as checker:
            def give(d):checker.return_value.check.return_value=dict(predecessorChecks=previous,archivedCounters=d,earlierParticipants=account)
            give(days);self.assertEqual(c.archived_acceptance(4039,new,30)['archivedCounters'],days)
            for key,bad in [('unchangedDays',5),('addedDays',list(reversed(days['addedDays']))),('actualCases',244),
                            ('previousSha256','f'*64),('missingSecondAbsent',False),('sourceBlocks',81529)]:
                give({**days,key:bad})
                with self.subTest(key),self.assertRaises(ValueError):c.archived_acceptance(4039,new,30)

    def creation_fixture(self):
        from dataclasses import replace
        _,parent,_,_,_,enc,_=self.counter_extension_fixture()
        app=self.root/'112';before=h.load(parent.app/'ops/runtime.json');before['sourceCommit']='111-source'
        self.pin(parent.app/'ops/runtime.json',enc(before))
        overlay={name:self.pin(app/'release'/name,('creation '+name).encode()) for name in h.CREATION_JS}
        after={**before,'files':{**before['files'],**overlay},'overlay':overlay,'sourceBase':'111-source','previousRuntimeSha256':parent.runtime_sha}
        for name in set(before['files'])-h.CREATION_JS:
            prior=parent.app/'release'/name
            self.pin(app/'release'/name,prior.read_bytes() if prior.exists() else b'package')
        runtime_pin=self.pin(app/'ops/runtime.json',enc(after))
        source=dict(schema='pi-account-creation-proof-source-v1',protocol='native-trie-proof-independent-live-finality',
                    first=28306000,through=28321084,blockCount=15085,creationCount=1,sparseBlocks=1)
        manifest=dict(schema='pi-account-creation-prefix-v1',admissionDigest='admitted',startBlock=28306000,
                      throughBlock=28321084,sourceSha256=h.sha(enc(source)),counts=[[28315078,1794316404,1]])
        pin=h.sha(enc(manifest));folder=app/'inputs'/pin;file=folder/'manifest.json'
        cold=dict(manifestSha256=pin,sourceSha256=manifest['sourceSha256'],through=28321084,blocks=15085,creations=1,
                  nativeAllRowsReopened=True,eventsReDecoded=True,independentLiveFinalityVerified=True,networkUsed=False)
        receipts=tuple((folder/name,self.pin(folder/name,enc(doc))) for name,doc in
                       [('manifest.json',manifest),('source.json',source),('cold-readback.json',cold)])
        self.st.enter_context(mock.patch.object(h,'BASE',self.root))
        escrow=self.root/'account-creation-source-20261111/retained/retention.json';archive=escrow.with_name('source.tar.gz')
        archive_pin=self.pin(archive,b'retained native proofs')
        retained=dict(manifestSha256=pin,sourceSha256=manifest['sourceSha256'],through=28321084,
                      remote=str(archive),bytes=archive.stat().st_size,files=150,archiveSha256=archive_pin)
        escrow_pin=self.pin(escrow,enc(retained));approval=app/'ops/approved-sources'/(pin+'.json')
        approved=dict(manifestSha256=pin,sourceSha256=manifest['sourceSha256'],coldSha256=h.sha(enc(cold)),
                      throughBlock=28321084,escrowReceipt=str(escrow),escrowReceiptSha256=escrow_pin)
        receipts+=((escrow,escrow_pin),(approval,self.pin(approval,enc(approved))))
        profile=replace(parent,app=app,drop_name='zz-112-account-creations.conf',runtime_sha=runtime_pin,
                        receipt_pins=receipts,creations=h.AccountCreations(file,pin))
        command=h.launcher_tokens(parent)
        command=[t.replace(str(parent.app/'release'),str(app/'release')) for t in command]
        pos=command.index('/opt/node-v24.22.2-linux-x64/bin/node')
        command[pos:pos]=['STATS_ACCOUNT_CREATION_FILE='+str(file),'STATS_ACCOUNT_CREATION_SHA256='+pin]
        launch=(f'ExecStartPre=/usr/bin/python3 -I {app}/ops/preflight.py {pin} production\n'+' '.join(command)+'\n').encode()
        profile=replace(profile,drop_sha=self.pin(self.live/profile.drop_name,launch))
        self.st.enter_context(mock.patch.object(h,'CREATION_RUNTIME',profile))
        return parent,profile,before,after,launch

    def test_creation_inventory_retains_all_files_and_only_seven_modules(self):
        import copy
        _,_,before,after,_=self.creation_fixture();h.verify_creation_inventory(before,after)
        for mutation in ('native','remove','identity','overlay'):
            bad=copy.deepcopy(after)
            if mutation=='native':bad['files']['native.node']='changed'
            elif mutation=='remove':bad['files'].pop('package.json')
            elif mutation=='identity':bad['permanentInode']+=1
            else:bad['overlay'].pop('dist/src/worker/chain.js')
            with self.subTest(mutation),self.assertRaises(ValueError):h.verify_creation_inventory(before,bad)

    def test_creation_selection_private_launcher_and_process_preserve_scopes(self):
        parent,new,_,_,launch=self.creation_fixture()
        self.assertIs(h.selected_runtime(),new);self.assertEqual(h.incoming_chain(new)[-2:],(parent,new))
        h.verify_account_launch(new);h.verify_creation_inputs(parent,new)
        self.assertIn((new.creations.sha256+' campaign-private '+h.FINAL_CAMPAIGN_PIN).encode(),c.private_drop(new.drop_name,new,h.FINAL_CAMPAIGN_PIN))
        env=h.account_refresh_environment(new);raw=b'\0'.join((k+'='+v).encode() for k,v in env.items())
        h.verify_account_process(new,raw)
        with self.assertRaises(ValueError):h.verify_account_process(new,raw.replace(new.creations.sha256.encode(),b'wrong'))
        for wrong in (launch.replace(b'PORT=4039',b'PORT=4042'),launch.replace(parent.earlier_account_sha.encode(),b'wrong'),
                      launch.replace(b'STATS_ACCOUNT_CREATION_FILE=',b'IGNORED='),
                      launch.replace(b' /opt/node-',b' STATS_ACCOUNT_CREATION_SHA256=duplicate /opt/node-',1)):
            (self.live/new.drop_name).write_bytes(wrong)
            with self.assertRaises(ValueError):h.verify_account_launch(new)
        (self.live/new.drop_name).unlink();self.assertIs(h.selected_runtime(),parent)

    def test_creation_proof_cannot_relabel_partial_or_network_dependent_readback(self):
        from dataclasses import replace
        parent,new,_,_,_=self.creation_fixture();path=new.creations.file.with_name('cold-readback.json');original=h.load(path)
        for key,bad in [('blocks',15084),('through',28321085),('creations',0),('nativeAllRowsReopened',False),
                        ('eventsReDecoded',False),('independentLiveFinalityVerified',False),('networkUsed',True),('manifestSha256','f'*64)]:
            pin=self.pin(path,json.dumps({**original,key:bad}).encode())
            changed=replace(new,receipt_pins=tuple((p,pin if p==path else s) for p,s in new.receipt_pins))
            with self.subTest(key),self.assertRaises(ValueError):h.verify_creation_inputs(parent,changed)

    def test_creation_source_and_legacy_scope_cannot_change(self):
        from dataclasses import replace
        parent,new,_,_,_=self.creation_fixture()
        for changed in (replace(new,counters=None),replace(new,earlier_account_sha='f'*64),replace(new,complete=None),
                        replace(new,receipt_pins=())):
            with self.assertRaises(ValueError):h.verify_creation_inputs(parent,changed)
        source=new.creations.file.with_name('source.json');source.write_bytes(b'{}')
        with self.assertRaisesRegex(ValueError,'unexpected runtime file'):h.verify_creation_inputs(parent,new)

    def test_creation_requires_complete_retained_native_archive(self):
        parent,new,_,_,_=self.creation_fixture()
        archive=self.root/'account-creation-source-20261111/retained/source.tar.gz'
        archive.write_bytes(b'changed native proofs')
        with self.assertRaises(ValueError):h.verify_creation_inputs(parent,new)

    def test_creation_acceptance_requires_old_guards_and_real_creation_counts(self):
        parent,new,_,_,_=self.creation_fixture()
        previous={'incomingBridge':dict(manifestSha256=new.incoming_manifest_sha,actualCases=370,
                       earlierAccounts={'sha256':h.ACCOUNT_REFRESH_PIN},burnSha256=h.FULL_POSTFORK_BURN_PIN),
                  'closedVaults':{'fullRowMatches':294},'currentPrices':{'bookQuotes':list(range(18))}}
        days=dict(sha256=new.counters.sha256,sourceBlocks=119022,dayCount=9,previousSha256=h.ARCHIVED_COUNTER_PIN,unchangedDays=6,
                  addedDays=sorted(h.ADDED_COUNTER_DAYS),actualCases=245,missingSecondAbsent=True,fullDays=list(range(9)),clippedDays=[1])
        account=dict(sha256=new.earlier_account_sha,sourcePackageSha256=h.ARCHIVED_ROSTER_SOURCE_PIN,known=338,unresolved=6)
        creation=dict(sourceRole='expected-count-oracle',manifestSha256=new.creations.sha256,throughBlock=28321084,coveredBlocks=15085,creationCount=1,
                      affectedBlock=28315078,affectedBlockCount=1,affectedHourCount=1,legacyAccountsUnavailable=True,
                      liveContinuationVerified=True,entitlementsUnavailable=True)
        with mock.patch.object(c,'load_verifier') as check:
            result=dict(predecessorChecks=previous,archivedCounters=days,earlierParticipants=account,accountCreations=creation)
            check.return_value.check.return_value=result
            self.assertEqual(c.incoming_acceptance(4039,new)['accountCreations'],creation)
            for key,bad in [('affectedBlockCount',0),('affectedHourCount',0),('legacyAccountsUnavailable',False),
                            ('liveContinuationVerified',False),('entitlementsUnavailable',False),('coveredBlocks',15084)]:
                check.return_value.check.return_value={**result,'accountCreations':{**creation,key:bad}}
                with self.subTest(key),self.assertRaises(ValueError):c.archived_acceptance(4039,new,30)

    def upgrade_fixture(self):
        """Spec-141 decoding runtime on top of the admitted account-creation runtime and its live policy."""
        from dataclasses import replace
        _,parent,_,_,_=self.creation_fixture()
        enc=lambda obj:json.dumps(obj,separators=(',',':')).encode()
        app=self.root/'113';before=h.load(parent.app/'ops/runtime.json');before['sourceCommit']='112-source'
        parent=replace(parent,runtime_sha=self.pin(parent.app/'ops/runtime.json',enc(before)))
        self.st.enter_context(mock.patch.object(h,'CREATION_RUNTIME',parent))
        overlay={name:self.pin(app/'release'/name,('upgrade '+name).encode()) for name in h.UPGRADE_JS}
        for name in set(before['files'])-h.UPGRADE_JS:
            prior=parent.app/'release'/name
            self.pin(app/'release'/name,prior.read_bytes() if prior.exists() else b'package')
        (parent.app/'release/node_modules').mkdir(parents=True,exist_ok=True)
        (app/'release/node_modules').symlink_to(parent.app/'release/node_modules')
        after={**before,'files':{**before['files'],**overlay},'overlay':overlay,'sourceBase':'112-source','previousRuntimeSha256':parent.runtime_sha}
        runtime_pin=self.pin(app/'ops/runtime.json',enc(after))
        h_=lambda n:'0x'+format(n,'064x')
        final={'firstBlock':28194043,'lastBlock':h.OPEN_ENDED_BLOCK,'executionCodeHash':h_(3),'metadataHash':h_(4)}
        policy={'genesisHash':h_(1),'policyHash':h_(2),'releaseManifestHash':h_(5),'postForkAnchor':{'block':28194043,'hash':h_(6)},
                'metadata':[{'firstBlock':28191818,'lastBlock':28194042,'executionCodeHash':h_(7),'metadataHash':h_(8)},final]}
        live=self.root/'evidence/live-policy.json';live_pin=self.pin(live,enc(policy))
        document={'schema':h.UPGRADE_SCHEMA,'genesisHash':h_(1),'policyHash':h_(2),'releaseManifestHash':h_(5),
                  'policyDigest':h.policy_digest(policy),'base':final,
                  'upgrades':[{'enactmentBlock':28343400,'enactmentBlockHash':h_(9),'previousSpecVersion':138,'specVersion':141,
                               'transactionVersion':134,'executionCodeHash':h_(10),'metadataHash':h_(11)}]}
        raw=enc(document);pin=h.sha(raw);file=app/'inputs'/pin/'runtime-upgrades.json';self.pin(file,raw)
        for name,value in [('LIVE_POLICY',live),('LIVE_POLICY_PIN',live_pin)]:
            self.st.enter_context(mock.patch.object(h,name,value))
        profile=replace(parent,app=app,drop_name='zz-113-runtime-141.conf',runtime_sha=runtime_pin,
                        receipt_pins=parent.receipt_pins+((file,pin),),upgrades=h.RuntimeUpgrades(file,pin))
        command=h.launcher_tokens(parent)
        command=[t.replace(str(parent.app/'release'),str(app/'release')) for t in command]
        position=command.index('/opt/node-v24.22.2-linux-x64/bin/node')
        command[position:position]=['SORA_RECOVERY_RUNTIME_UPGRADES_FILE='+str(file),'SORA_RECOVERY_RUNTIME_UPGRADES_SHA256='+pin]
        launch=(f'ExecStartPre=/usr/bin/python3 -I {app}/ops/preflight.py {pin} production\n'+' '.join(command)+'\n').encode()
        profile=replace(profile,drop_sha=self.pin(self.live/profile.drop_name,launch))
        self.st.enter_context(mock.patch.object(h,'UPGRADE_RUNTIME',profile))
        return parent,profile,before,after,launch,document

    def test_upgrade_inventory_retains_all_files_and_only_five_decoding_modules(self):
        import copy
        _,_,before,after,_,_=self.upgrade_fixture();h.verify_upgrade_inventory(before,after)
        for mutation in ('extra','remove','identity','overlay','source'):
            bad=copy.deepcopy(after)
            if mutation=='extra':bad['files']['dist/src/stats-recovery.js']='changed'
            elif mutation=='remove':bad['files'].pop('package.json')
            elif mutation=='identity':bad['databaseId']='other'
            elif mutation=='overlay':bad['overlay'].pop('dist/src/recovery-runtime-upgrades.js')
            else:bad['sourceBase']='other'
            with self.subTest(mutation),self.assertRaises(ValueError):h.verify_upgrade_inventory(before,bad)

    def test_upgrade_selection_launcher_process_and_private_drop_keep_every_scope(self):
        parent,new,_,_,launch,_=self.upgrade_fixture()
        self.assertIs(h.selected_runtime(),new);self.assertEqual(h.incoming_chain(new)[-2:],(parent,new))
        self.assertEqual(set(h.runtime_drop_pins(new))-set(h.runtime_drop_pins(parent)),{new.drop_name})
        h.verify_account_launch(new);h.verify_upgrade_inputs(parent,new)
        self.assertIn((new.upgrades.sha256+' campaign-private '+h.FINAL_CAMPAIGN_PIN).encode(),c.private_drop(new.drop_name,new,h.FINAL_CAMPAIGN_PIN))
        env=h.account_refresh_environment(new);raw=b'\0'.join((k+'='+v).encode() for k,v in env.items())
        self.assertEqual(env['SORA_RECOVERY_RUNTIME_UPGRADES_SHA256'],new.upgrades.sha256)
        self.assertEqual(env['STATS_ACCOUNT_CREATION_SHA256'],parent.creations.sha256)
        h.verify_account_process(new,raw)
        with self.assertRaises(ValueError):h.verify_account_process(new,raw.replace(new.upgrades.sha256.encode(),b'wrong'))
        for wrong in (launch.replace(b'PORT=4039',b'PORT=4042'),launch.replace(parent.creations.sha256.encode(),b'wrong'),
                      launch.replace(b'SORA_RECOVERY_RUNTIME_UPGRADES_FILE=',b'IGNORED='),
                      launch.replace(b' /opt/node-',b' SORA_RECOVERY_RUNTIME_UPGRADES_SHA256=duplicate /opt/node-',1),
                      launch.replace(str(new.app/'release/dist').encode(),str(parent.app/'release/dist').encode())):
            (self.live/new.drop_name).write_bytes(wrong)
            with self.subTest(wrong[-60:]),self.assertRaises(ValueError):h.verify_account_launch(new)
        (self.live/new.drop_name).unlink();self.assertIs(h.selected_runtime(),parent)

    def test_upgrade_document_only_extends_the_admitted_open_ended_witness(self):
        import copy
        parent,new,_,_,_,document=self.upgrade_fixture()
        policy=h.load(h.LIVE_POLICY);h.verify_upgrade_document(document,policy)
        def mutate(change):
            bad=copy.deepcopy(document);change(bad);return bad
        for label,bad in [('policy',mutate(lambda d:d.update(policyHash='0x'+'f'*64))),
                          ('manifest',mutate(lambda d:d.update(releaseManifestHash='0x'+'f'*64))),
                          ('digest',mutate(lambda d:d.update(policyDigest='f'*64))),
                          ('schema',mutate(lambda d:d.update(schema='other'))),
                          ('base',mutate(lambda d:d['base'].update(metadataHash='0x'+'f'*64))),
                          ('closed base',mutate(lambda d:d['base'].update(lastBlock=30000000))),
                          ('extra',mutate(lambda d:d.update(note=1))),
                          ('empty',mutate(lambda d:d.update(upgrades=[]))),
                          ('before anchor',mutate(lambda d:d['upgrades'][0].update(enactmentBlock=28194041))),
                          ('zero hash',mutate(lambda d:d['upgrades'][0].update(enactmentBlockHash='0x'+'0'*64))),
                          ('same code',mutate(lambda d:d['upgrades'][0].update(executionCodeHash=d['base']['executionCodeHash']))),
                          ('same metadata',mutate(lambda d:d['upgrades'][0].update(metadataHash=d['base']['metadataHash']))),
                          ('downgrade',mutate(lambda d:d['upgrades'][0].update(specVersion=137))),
                          ('string height',mutate(lambda d:d['upgrades'][0].update(enactmentBlock='28343400'))),
                          ('entry field',mutate(lambda d:d['upgrades'][0].update(note=1)))]:
            with self.subTest(label),self.assertRaises((ValueError,KeyError,TypeError)):h.verify_upgrade_document(bad,policy)
        closed=copy.deepcopy(policy);closed['metadata'][-1]['lastBlock']=30000000
        with self.assertRaises(ValueError):
            h.verify_upgrade_document({**document,'base':closed['metadata'][-1],'policyDigest':h.policy_digest(closed)},closed)
        earlier=copy.deepcopy(policy);earlier['metadata'][0]['metadataHash']='0x'+'c'*64
        anchor=copy.deepcopy(policy);anchor['postForkAnchor']['hash']='0x'+'d'*64
        for other in (earlier,anchor):
            with self.assertRaises(ValueError):h.verify_upgrade_document(document,other)
            h.verify_upgrade_document({**document,'policyDigest':h.policy_digest(other)},other)

    def test_upgrade_cannot_change_scopes_dependencies_input_or_policy(self):
        from dataclasses import replace
        parent,new,_,_,_,_=self.upgrade_fixture()
        for changed in (replace(new,creations=None),replace(new,counters=None),replace(new,earlier_account_sha='f'*64),
                        replace(new,complete=None),replace(new,receipt_pins=parent.receipt_pins),
                        replace(new,upgrades=h.RuntimeUpgrades(new.upgrades.file,'f'*64))):
            with self.assertRaises(ValueError):h.verify_upgrade_inputs(parent,changed)
        link=new.app/'release/node_modules';link.unlink();link.mkdir()
        with self.assertRaisesRegex(ValueError,'dependencies'):h.verify_upgrade_inputs(parent,new)
        link.rmdir();link.symlink_to(parent.app/'release/node_modules')
        h.verify_upgrade_inputs(parent,new)
        h.LIVE_POLICY.write_bytes(b'{}')
        with self.assertRaisesRegex(ValueError,'unexpected runtime file'):h.verify_upgrade_inputs(parent,new)

    def quote_fixture(self):
        """The upgrade profile with the original quote plan re-issued for the reviewed runtime, and its review."""
        from dataclasses import replace
        _,upgrade,_,_,_,document=self.upgrade_fixture()
        enc=lambda obj:(json.dumps(obj,indent=2)+'\n').encode()
        h_=lambda n:'0x'+format(n,'064x')
        storage={'pathKeys':{h_(20):[{'base':h_(21),'target':h_(20),'key':h_(22)}]},
                 'metadata':{h_(20):{'key':h_(23),'digest':h_(24),'precision':18},h_(21):{'key':h_(25),'digest':h_(26),'precision':18}},
                 'pools':[{'base':h_(21),'target':h_(27),'key':h_(28)}],
                 'books':[{'id':'3-'+h_(21)+'-'+h_(20),'bidPrefix':h_(29),'askPrefix':h_(30)}]}
        old={'height':28298409,'block':h_(31),'codeHash':document['base']['executionCodeHash'],**storage}
        original=self.root/'backed-books/ops/quote-oracle.json'
        for name,value in [('ORIGINAL_QUOTE_PLAN',original),('ORIGINAL_QUOTE_PIN',self.pin(original,enc(old)))]:
            self.st.enter_context(mock.patch.object(h,name,value))
        last=document['upgrades'][-1]
        new={'height':28392603,'block':h_(32),'codeHash':last['executionCodeHash'],**storage}
        stage=self.root/'quote-plan-141';verifier=stage/'ops/verify_112.py';self.pin(verifier,b'reissued acceptance')
        def issue(plan,change=lambda review:None):
            raw=enc(plan);pin=h.sha(raw);file=stage/'inputs'/pin/'quote-oracle.json';self.pin(file,raw)
            # The review mirrors the plan, so each plan mutation is refused by the plan check itself.
            nodes=[{'endpoint':url,'blockHash':plan['block'],'codeHash':plan['codeHash'],'specVersion':last['specVersion'],
                    'transactionVersion':last['transactionVersion'],'metadataHash':last['metadataHash']} for url in ('wss://one','wss://two')]
            review={'schema':h.QUOTE_REVIEW_SCHEMA,'planSha256':pin,'previousPlanSha256':h.ORIGINAL_QUOTE_PIN,
                    'runtimeUpgradesSha256':upgrade.upgrades.sha256,'changedFields':['block','codeHash','height'],
                    'unchangedStorageShapes':True,'bookDirectoryComplete':True,'height':plan['height'],'block':plan['block'],
                    'codeHash':plan['codeHash'],'nodes':nodes,
                    'witnessLayout':{**h.QUOTE_WITNESS_LAYOUT,'runtimes':[last['previousSpecVersion'],last['specVersion']]}}
            change(review)
            path=stage/'evidence/quote-plan-review.json';review_pin=self.pin(path,enc(review));verifier_pin=h.sha(verifier.read_bytes())
            receipts=((h.ORIGINAL_QUOTE_PLAN,h.ORIGINAL_QUOTE_PIN),(file,pin),(path,review_pin),(verifier,verifier_pin))
            return replace(upgrade,receipt_pins=upgrade.receipt_pins+receipts,incoming_verifier=verifier,
                           incoming_verifier_sha=verifier_pin,quotes=h.QuotePlan(file,pin,path,review_pin))
        return upgrade,issue,old,new,document

    def test_quote_plan_reissues_only_the_runtime_binding_of_the_original_storage(self):
        import copy
        _,issue,old,new,document=self.quote_fixture()
        h.verify_quote_plan(issue(new))
        last=document['upgrades'][-1]
        def mutate(change):
            bad=copy.deepcopy(new);change(bad);return bad
        first=lambda plan:next(iter(plan['metadata'].values()))
        for label,bad in [('previous runtime',mutate(lambda p:p.update(codeHash=old['codeHash']))),
                          ('unreviewed runtime',mutate(lambda p:p.update(codeHash='0x'+'e'*64))),
                          ('enactment block',mutate(lambda p:p.update(height=last['enactmentBlock']))),
                          ('string height',mutate(lambda p:p.update(height=str(new['height'])))),
                          ('zero block',mutate(lambda p:p.update(block='0x'+'0'*64))),
                          ('pool key',mutate(lambda p:p['pools'][0].update(key='0x'+'f'*64))),
                          ('route',mutate(lambda p:p['pathKeys'].clear())),
                          ('book prefix',mutate(lambda p:p['books'][0].update(bidPrefix='0x'+'f'*64))),
                          ('book removed',mutate(lambda p:p.update(books=[]))),
                          ('asset digest',mutate(lambda p:first(p).update(digest='0x'+'f'*64))),
                          ('precision',mutate(lambda p:first(p).update(precision=12))),
                          ('asset removed',mutate(lambda p:p['metadata'].popitem())),
                          ('extra field',mutate(lambda p:p.update(note='x'))),
                          ('field order',{k:new[k] for k in reversed(h.QUOTE_FIELDS)})]:
            with self.subTest(label),self.assertRaises(ValueError):h.verify_quote_plan(issue(bad))

    def test_quote_plan_requires_admitted_receipts_and_an_agreeing_two_node_review(self):
        from dataclasses import replace
        upgrade,issue,_,new,_=self.quote_fixture()
        good=issue(new);h.verify_quote_plan(good)
        without=lambda path:replace(good,receipt_pins=tuple((p,s) for p,s in good.receipt_pins if p!=path))
        elsewhere=self.root/'elsewhere/verify_112.py';moved=self.pin(elsewhere,b'reissued acceptance')
        for label,changed in [('plan receipt',without(good.quotes.file)),('review receipt',without(good.quotes.review)),
                              ('original receipt',without(h.ORIGINAL_QUOTE_PLAN)),('verifier receipt',without(good.incoming_verifier)),
                              ('upgrade receipt',without(good.upgrades.file)),
                              ('verifier outside the stage',replace(good,incoming_verifier=elsewhere,incoming_verifier_sha=moved,
                                                                    receipt_pins=good.receipt_pins+((elsewhere,moved),))),
                              ('unpinned plan',replace(good,quotes=replace(good.quotes,sha256='f'*64))),
                              ('no upgrade input',replace(good,upgrades=None)),('no plan',replace(upgrade,quotes=None))]:
            with self.subTest(label),self.assertRaises(ValueError):h.verify_quote_plan(changed)
        for label,change in [('schema',lambda r:r.update(schema='other')),('plan pin',lambda r:r.update(planSha256='f'*64)),
                             ('previous plan',lambda r:r.update(previousPlanSha256='f'*64)),
                             ('upgrade input',lambda r:r.update(runtimeUpgradesSha256='f'*64)),
                             ('changed fields',lambda r:r.update(changedFields=['block','codeHash','height','pools'])),
                             ('storage shapes',lambda r:r.update(unchangedStorageShapes=False)),
                             ('book directory',lambda r:r.update(bookDirectoryComplete=False)),
                             ('review height',lambda r:r.update(height=r['height']+1)),
                             ('one node',lambda r:r.update(nodes=r['nodes'][:1])),
                             ('same node twice',lambda r:r['nodes'][1].update(endpoint=r['nodes'][0]['endpoint'])),
                             ('fork',lambda r:r['nodes'][1].update(blockHash='0x'+'f'*64)),
                             ('previous spec',lambda r:r['nodes'][0].update(specVersion=138)),
                             ('transaction version',lambda r:r['nodes'][0].update(transactionVersion=135)),
                             ('metadata',lambda r:r['nodes'][1].update(metadataHash='0x'+'f'*64)),
                             ('code',lambda r:r['nodes'][1].update(codeHash='0x'+'f'*64)),
                             ('malformed node',lambda r:r['nodes'].append('wss://three')),
                             ('layout not proven',lambda r:r.pop('witnessLayout')),
                             ('different offsets',lambda r:r['witnessLayout'].update(amountBytes=[84,100])),
                             ('one runtime only',lambda r:r['witnessLayout'].update(runtimes=[141]))]:
            with self.subTest(label),self.assertRaises(ValueError):h.verify_quote_plan(issue(new,change))
        good=issue(new);good.quotes.file.write_bytes(good.quotes.file.read_bytes()+b' ')
        with self.assertRaisesRegex(ValueError,'unexpected runtime file'):h.verify_quote_plan(good)

    def test_original_quote_plan_must_belong_to_the_admitted_final_runtime(self):
        _,issue,old,new,_=self.quote_fixture()
        pin=self.pin(h.ORIGINAL_QUOTE_PLAN,(json.dumps({**old,'codeHash':'0x'+'d'*64},indent=2)+'\n').encode())
        with mock.patch.object(h,'ORIGINAL_QUOTE_PIN',pin),self.assertRaisesRegex(ValueError,'re-issue the original'):
            h.verify_quote_plan(issue(new))

    def test_selected_runtime_with_a_quote_plan_always_checks_it(self):
        from dataclasses import replace
        _,issue,_,new,_=self.quote_fixture()
        profile=issue(new);conf={f.name:None for f in self.live.glob('*.conf') if f.name!=h.DATA_OVERRIDE}
        names=('verify_pins','verify_account_launch','verify_complete_evidence','verify_archived_inputs',
               'verify_counter_extension','verify_creation_inputs','verify_upgrade_inputs')
        for runtime,calls in ((profile,1),(replace(profile,quotes=None),0)):
            with ExitStack() as st:
                for name in names:st.enter_context(mock.patch.object(h,name))
                st.enter_context(mock.patch.object(h,'selected_runtime',return_value=runtime))
                st.enter_context(mock.patch.object(h,'runtime_drop_pins',return_value=conf))
                st.enter_context(mock.patch.object(h,'incoming_chain',return_value=()))
                quote=st.enter_context(mock.patch.object(h,'verify_quote_plan'))
                self.assertIs(h.verified_runtime(),runtime)
                self.assertEqual(quote.call_count,calls)
                if calls:quote.assert_called_once_with(runtime)

    def test_upgrade_acceptance_requires_both_price_reads_under_the_reviewed_plan(self):
        upgrade,issue,_,new,_=self.quote_fixture()
        runtime=issue(new);pin=runtime.quotes.sha256
        prices={'bookQuotes':list(range(18)),'quotePlans':{'core':pin,'priceStream':pin}}
        previous={'incomingBridge':dict(manifestSha256=runtime.incoming_manifest_sha,actualCases=370,
                       earlierAccounts={'sha256':h.ACCOUNT_REFRESH_PIN},burnSha256=h.FULL_POSTFORK_BURN_PIN),
                  'closedVaults':{'fullRowMatches':294},'currentPrices':prices}
        days=dict(sha256=runtime.counters.sha256,sourceBlocks=119022,dayCount=9,previousSha256=h.ARCHIVED_COUNTER_PIN,unchangedDays=6,
                  addedDays=sorted(h.ADDED_COUNTER_DAYS),actualCases=245,missingSecondAbsent=True,fullDays=list(range(9)),clippedDays=[1])
        account=dict(sha256=runtime.earlier_account_sha,sourcePackageSha256=h.ARCHIVED_ROSTER_SOURCE_PIN,known=338,unresolved=6)
        creation=dict(sourceRole='expected-count-oracle',manifestSha256=runtime.creations.sha256,throughBlock=28321084,coveredBlocks=15085,
                      creationCount=1,affectedBlock=28315078,affectedBlockCount=1,affectedHourCount=1,legacyAccountsUnavailable=True,
                      liveContinuationVerified=True,entitlementsUnavailable=True)
        result=dict(predecessorChecks=previous,archivedCounters=days,earlierParticipants=account,accountCreations=creation)
        with mock.patch.object(c,'load_verifier') as check:
            check.return_value.check.return_value=result
            self.assertEqual(c.archived_acceptance(4039,runtime,30)['currentPrices']['quotePlans'],{'core':pin,'priceStream':pin})
            check.assert_called_with(runtime.incoming_verifier,runtime.incoming_verifier_sha,'pi110_acceptance')
            for label,plans in [('missing',None),('previous core',{'core':h.ORIGINAL_QUOTE_PIN,'priceStream':pin}),
                                ('previous stream',{'core':pin,'priceStream':h.ORIGINAL_QUOTE_PIN}),('one read',{'core':pin})]:
                changed={'bookQuotes':prices['bookQuotes'],**({} if plans is None else {'quotePlans':plans})}
                check.return_value.check.return_value={**result,'predecessorChecks':{**previous,'currentPrices':changed}}
                with self.subTest(label),self.assertRaisesRegex(ValueError,'reviewed runtime quote plan'):
                    c.archived_acceptance(4039,runtime,30)
            # A profile without a quote plan keeps its unchanged acceptance contract.
            check.return_value.check.return_value={**result,'predecessorChecks':{**previous,'currentPrices':{'bookQuotes':prices['bookQuotes']}}}
            c.archived_acceptance(4039,upgrade,30)

    def test_each_incoming_probe_requires_the_exact_admitted_manifest(self):
        with mock.patch.object(c,'load_verifier') as load:
            self.assertEqual(c.incoming_acceptance('public',h.legacy_runtime()),{})
            load.assert_not_called()
            load.return_value.verify_incoming.return_value={'manifestSha256':self.profile.incoming_manifest_sha,'rows':27}
            for endpoint in (4040,4039,'public'):
                result=c.incoming_acceptance(endpoint,self.profile)
                self.assertEqual(result['incomingBridge']['rows'],27)
                load.return_value.verify_incoming.assert_called_with(endpoint)
            load.return_value.verify_incoming.return_value={'manifestSha256':'f'*64}
            with self.assertRaisesRegex(ValueError,'confirm the pinned scope'):
                c.incoming_acceptance(4039,self.profile)

    def test_boot_refuses_cross_runtime_rollback_before_touching_routes_or_data(self):
        nd=self.root/'state';nd.mkdir();pin='b'*64
        stage=nd/pin;stage.mkdir();h.record(stage/'stage.json',{'previousPin':'a'*64})
        journal=nd/'journal.json';h.record(journal,{'pin':pin,'phase':'permanent','runtimeSha256':self.profile.runtime_sha})
        self.st.enter_context(mock.patch.object(h,'STAGES',nd))
        self.st.enter_context(mock.patch.object(c,'JOURNAL',journal))
        with mock.patch.object(c,'route_original') as route, mock.patch.object(c,'set_drop') as change:
            with self.assertRaisesRegex(ValueError,'different runtime'):
                c.recover(boot=True)
            route.assert_not_called();change.assert_not_called()
        h.record(journal,{'pin':pin,'phase':'staging'})
        self.pin(self.live/self.new_unit,self.new_raw)
        with self.assertRaisesRegex(ValueError,'different runtime'):
            c.recover(boot=True)


class ProductionQuotePlanTests(unittest.TestCase):
    """The installed runtime-141 profile pins exactly the repository's re-issued acceptance stage."""
    STAGE=Path(__file__).resolve().parents[1]/'ops/quote-plan-141/stage'
    FIXTURES=Path(__file__).resolve().parent/'fixtures'

    def staged(self):
        return {path:self.STAGE/path.relative_to(h.QUOTE_APP) for path,_ in h.QUOTE_RECEIPTS if path.is_relative_to(h.QUOTE_APP)}

    def test_runtime_141_profile_reissues_only_its_acceptance(self):
        runtime=h.UPGRADE_RUNTIME;pins=dict(runtime.receipt_pins)
        self.assertEqual(runtime.quotes,h.QUOTE_PLAN)
        self.assertEqual((runtime.incoming_verifier,runtime.incoming_verifier_sha),h.QUOTE_VERIFIER)
        self.assertEqual({path:pins.get(path) for path,_ in h.QUOTE_RECEIPTS},dict(h.QUOTE_RECEIPTS))
        # The writer layer itself is unchanged: same stage, drop-in, runtime inventory, upgrade input and data scopes.
        self.assertEqual((runtime.app,runtime.drop_name,runtime.runtime_sha,runtime.drop_sha,runtime.upgrades.sha256),
                         (h.UPGRADE_APP,'zz-113-runtime-141.conf','0ac45b25f5afdd29f288de50b0f0cd4085055ab3754ce2952b58d01581b36d01',
                          '87602d7391f7093294ed4bb7e5afbe22b199c5472912a6f84c9cab70fbe8f7ca',h.UPGRADE_PIN))
        for field in ('incoming_manifest_sha','earlier_account_sha','account_stage','complete','counters','creations'):
            self.assertEqual(getattr(runtime,field),getattr(h.CREATION_RUNTIME,field),field)
        self.assertEqual(len(runtime.receipt_pins),23+len(h.QUOTE_RECEIPTS))
        self.assertIsNone(h.CREATION_RUNTIME.quotes)
        self.assertEqual(h.CREATION_RUNTIME.incoming_verifier,h.BASE/'account-creations-20261111/ops/verify_112.py')

    def test_repository_stage_is_exactly_the_pinned_stage(self):
        for path,local in self.staged().items():
            self.assertEqual(h.sha(local.read_bytes()),dict(h.QUOTE_RECEIPTS)[path],str(local))
        self.assertEqual({p for p in self.STAGE.rglob('*') if p.is_file()},set(self.staged().values()))
        self.assertEqual(h.sha((self.FIXTURES/'quote-plan-141/quote-oracle-138.json').read_bytes()),h.ORIGINAL_QUOTE_PIN)
        self.assertEqual(h.sha((self.FIXTURES/'runtime-141/runtime-upgrades.json').read_bytes()),h.UPGRADE_PIN)

    def test_reviewed_plan_passes_the_controller_check_against_the_real_inputs(self):
        from dataclasses import replace
        runtime=h.UPGRADE_RUNTIME;quotes=runtime.quotes
        mapping={**self.staged(),h.ORIGINAL_QUOTE_PLAN:self.FIXTURES/'quote-plan-141/quote-oracle-138.json',
                 runtime.upgrades.file:self.FIXTURES/'runtime-141/runtime-upgrades.json'}
        local=replace(runtime,receipt_pins=tuple((mapping.get(p,p),s) for p,s in runtime.receipt_pins),
                      incoming_verifier=mapping[runtime.incoming_verifier],
                      upgrades=h.RuntimeUpgrades(mapping[runtime.upgrades.file],runtime.upgrades.sha256),
                      quotes=h.QuotePlan(mapping[quotes.file],quotes.sha256,mapping[quotes.review],quotes.review_sha256))
        with mock.patch.object(h,'trusted'),mock.patch.object(h,'ORIGINAL_QUOTE_PLAN',mapping[h.ORIGINAL_QUOTE_PLAN]):
            h.verify_quote_plan(local)
        review=h.load(mapping[quotes.review])
        self.assertEqual(sorted(review['storageShapes']),['Assets.AssetInfosV2','OrderBook.Asks','OrderBook.Bids',
                                                          'OrderBook.LimitOrders','OrderBook.OrderBooks','PoolXYK.Reserves'])
        self.assertTrue(all(s['shapeSha256Before']==s['shapeSha256After'] for s in review['storageShapes'].values()))
        host=h.load(mapping[h.QUOTE_APP/'evidence/host-rpc-check.json'])
        self.assertEqual((host['planSha256'],host['height'],host['block'],host['passed']),
                         (quotes.sha256,review['height'],review['block'],True))
        self.assertEqual(host['reserves'],review['reserves'])


if __name__=='__main__':unittest.main()
