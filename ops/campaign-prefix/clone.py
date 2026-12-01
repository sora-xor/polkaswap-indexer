"""Copy a pinned Kasumi manifest generation into an isolated canary directory."""
from pathlib import Path
from contextlib import ExitStack
import hashlib,json,os,shutil,struct,sys,time
base=Path('/srv/services/pi-stats-recovery-20261107')
src=base/'kasumi-20261109/data/live'
dest=Path(sys.argv[1]);parent=base/'campaign-admission-v1/stages'
if dest.parent.parent.parent!=parent or dest.name!='live' or dest.parent.name!='canary' or dest.parent.resolve()!=dest.parent:
    raise RuntimeError('invalid shadow destination')
if dest.exists():raise RuntimeError('existing canary copy')
for _ in range(10):
    with ExitStack() as opened:
        b=(src/'MANIFEST').read_bytes()
        if b[:8]!=b'KSLIVE03' or b[-32:]!=hashlib.sha256(b[:-32]).digest():raise RuntimeError('source checksum')
        count,seq=struct.unpack_from('<QQ',b,8);uid=b[24:40].hex()
        assert 0<count<=64 and len(b)==48+count*48+32
        entries=[struct.unpack_from('<QQ',b,48+i*48) for i in range(count)]
        names=[f'.kasumi-{uid}-run-{s}-{tier}' for tier,s in entries]+[f'.kasumi-{uid}-wal-{seq}-{entries[0][0]}']
        try: files=[opened.enter_context((src/n).open('rb')) for n in names]
        except FileNotFoundError:continue
        if (src/'MANIFEST').read_bytes()!=b:continue
        # A checkpoint owns the immutable runs and a WAL whose prefix can be recovered
        # independently. Pin all fds before copying so rotation cannot mix generations.
        wal=files[-1]; length=os.fstat(wal.fileno()).st_size; data=wal.read(length)
        if length!=len(data) or length!=os.fstat(wal.fileno()).st_size:continue
        dest.mkdir(mode=0o700)
        for name,f in zip(names[:-1],files[:-1]):
            with (dest/name).open('xb') as out:
                shutil.copyfileobj(f,out,4<<20);os.fchmod(out.fileno(),0o600)
        (dest/names[-1]).write_bytes(data);(dest/'MANIFEST').write_bytes(b)
        assert all((dest/n).stat().st_ino!=(src/n).stat().st_ino for n in [names[0],'MANIFEST'] if (src/n).exists())
        print(json.dumps({'databaseId':uid,'manifestSequence':seq,'copiedRuns':count,'walBytes':length,'allocatedBaseBytes':(dest/names[count-1]).stat().st_size}));break
else:raise RuntimeError('could not pin a generation')
