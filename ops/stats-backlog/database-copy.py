"""Copy a pinned Kasumi manifest generation of the live database into a private-rehearsal run's recorded destination.

The copy protocol is the controller's clone.py, line for line: one pinned MANIFEST generation, every file of it opened
before anything is copied, the immutable runs copied and the WAL read to its current length, then the MANIFEST. Only
the destination rule differs. The destination is a run's initial clone `<stages>/<pin>/canary/live` or its reference
`<receipts>/runs/<run>/reference/live`, never anything else. Root has already created it, empty, owned by the service
user and recorded by device and inode (the second argument), under parents that are root's and writable by nobody
else, so the copier creates no directory and nothing outside it. Every output is created exclusively through the
destination's no-follow descriptor and synced, with the directory, before the report is printed. The report names the
sha256 and size of every byte it wrote, so root can bind the sealed copy to exactly what was copied.
private-rehearsal.py runs it as the service user in the run's own sandboxed transient unit and pins its bytes.
"""
from pathlib import Path
from contextlib import ExitStack
import hashlib,json,os,re,stat,struct,sys
base=Path('/srv/services/pi-stats-recovery-20261107')
src=base/'kasumi-20261109/data/live'
runs=base/'stats-backlog-rehearsal/runs';stages=base/'campaign-admission-v1/stages'
if len(sys.argv)!=3 or re.fullmatch(r'[0-9]+:[0-9]+',sys.argv[2]) is None:raise RuntimeError('usage: database-copy.py <destination> <device>:<inode>')
dest=Path(sys.argv[1]);parent=dest.parent
reference=parent.name=='reference' and parent.parent.parent==runs and re.fullmatch(r'[0-9]{8}T[0-9]{6}Z',parent.parent.name) is not None
initial=parent.name=='canary' and parent.parent.parent==stages and re.fullmatch(r'[0-9a-f]{64}',parent.parent.name) is not None
if dest.name!='live' or str(dest)!=os.path.normpath(str(dest)) or not dest.is_absolute() or not (reference or initial):
    raise RuntimeError('invalid destination')
# Every parent is root's, a directory, never a link, and writable by nobody else: the path cannot be redirected.
for item in (parent,*parent.parents):
    info=os.lstat(item)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid!=0 or info.st_mode&0o022:raise RuntimeError('unprotected destination parent: '+str(item))
# The recorded destination: an empty directory of this user's, never a link, with the device and inode root recorded.
folder=os.open(dest,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
info=os.fstat(folder)
if f'{info.st_dev}:{info.st_ino}'!=sys.argv[2] or info.st_uid!=os.getuid() or os.listdir(folder):raise RuntimeError('invalid destination')
written={}
def create(name):
    return os.fdopen(os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=folder),'wb')
def put(name,chunks):
    out=create(name);digest=hashlib.sha256();size=0
    for chunk in chunks:
        out.write(chunk);digest.update(chunk);size+=len(chunk)
    out.flush();os.fsync(out.fileno());out.close();written[name]=[digest.hexdigest(),size]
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
        for name,f in zip(names[:-1],files[:-1]):
            put(name,iter(lambda f=f:f.read(4<<20),b''))
        for name,raw in ((names[-1],data),('MANIFEST',b)):
            put(name,[raw])
        os.fsync(folder)
        assert all(os.stat(n,dir_fd=folder,follow_symlinks=False).st_ino!=(src/n).stat().st_ino for n in [names[0],'MANIFEST'] if (src/n).exists())
        print(json.dumps({'databaseId':uid,'manifestSequence':seq,'copiedRuns':count,'walBytes':length,
                          'allocatedBaseBytes':os.stat(names[count-1],dir_fd=folder).st_size,'files':written}));break
else:raise RuntimeError('could not pin a generation')
