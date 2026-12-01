import hashlib
import json
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch, Mock
from contextlib import ExitStack

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'ops/campaign-prefix'))
import install

class InstallOnceTests(unittest.TestCase):
    def test_repeat_install_and_refusal_to_replace_other_operator_bytes(self):
        with TemporaryDirectory() as folder,patch.object(install.h,'trusted'):
            file=Path(folder)/'entry'
            install.install_once(file,b'sealed');before=file.stat().st_ino
            install.install_once(file,b'sealed')
            self.assertEqual(file.stat().st_ino,before)
            with self.assertRaisesRegex(ValueError,'refusing to replace'):
                install.install_once(file,b'different')
            self.assertEqual(file.read_bytes(),b'sealed')

    def test_atomic_code_only_repair_retains_previous_release_and_live_configuration(self):
        with TemporaryDirectory() as folder,ExitStack() as st:
            root=Path(folder);state=root/'state';state.mkdir();code=state/'release';code.mkdir()
            source=root/'new';source.mkdir();units=root/'units';units.mkdir();names=('app.py','data.service')
            old,new=None,None
            for d,txt in [(code,b'old'),(source,b'new')]:
                vals={'app.py':txt,'data.service':b'same unit'}
                for name,data in vals.items():(d/name).write_bytes(data)
                manifest=''.join(hashlib.sha256(raw).hexdigest()+'  '+n+'\n' for n,raw in sorted(vals.items()))
                (d/'ARTIFACTS.sha256').write_text(manifest)
                if d==code:old=install.digest(d/'ARTIFACTS.sha256')
                else:new=install.digest(d/'ARTIFACTS.sha256')
            (units/'data.service').write_bytes(b'same unit')
            for n,v in [('STATE',state),('CODE',code),('UNITS',units),('LIVE_DIR',units)]:st.enter_context(patch.object(install.h,n,v))
            st.enter_context(patch.object(install,'NAMES',names));st.enter_context(patch.object(install.h,'active',return_value=False))
            st.enter_context(patch.object(install.h,'trusted'));st.enter_context(patch.object(install.os,'chown'))
            st.enter_context(patch.object(install.pwd,'getpwnam',return_value=Mock(pw_gid=0)))
            def exchange(a,b):
                tmp=a.parent/'simulated';a.rename(tmp);b.rename(a);tmp.rename(b)
            with patch.object(install,'exchange_directories',side_effect=exchange) as x:
                install.upgrade_idle(source,old,new);install.upgrade_idle(source,old,new)
                self.assertEqual(x.call_count,1)
            self.assertEqual((code/'app.py').read_bytes(),b'new')
            self.assertEqual((state/('retained-controller-'+old)/'app.py').read_bytes(),b'old')
            self.assertEqual((units/'data.service').read_bytes(),b'same unit')
