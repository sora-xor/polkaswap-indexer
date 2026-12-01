"""Stage the Stats backlog release beside the bridge-history release on the approved Pi host.

Inert: it only creates stats-backlog-20261125/{release,ops,evidence}. It never touches systemd, a unit drop-in,
the controller, the writer or its database. Run it as root from a root-owned checkout:

    /usr/bin/python3 -B -I ops/stats-backlog/stage-host.py

A rerun verifies the same tree again. Existing files with other bytes are never replaced.
"""
import argparse
import grp
import json
import os
import shlex
import stat
import sys
import tempfile
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'campaign-prefix'))
import host as h  # noqa: E402

DIRECTORY, FILE = 0o750, 0o640


def target(root, path):
    """A production path, or the same path below a disposable replica root."""
    return root / path.relative_to('/')


def own(path, gid, mode):
    os.chmod(path, mode)
    if gid is not None:
        os.chown(path, 0, gid)


def directory(path, gid):
    h.require(not path.is_symlink() and (path.is_dir() or not path.exists()), 'refusing to replace: ' + str(path))
    path.mkdir(exist_ok=True)
    own(path, gid, DIRECTORY)


def install(dest, data, gid):
    """Create one file with its final mode and owner, or confirm the bytes that are already there."""
    try:
        info = dest.lstat()
    except FileNotFoundError:
        fd, tmp = tempfile.mkstemp(prefix='.stage-', dir=dest.parent)
        try:
            with os.fdopen(fd, 'wb') as out:
                out.write(data)
                out.flush()
                os.fchmod(out.fileno(), FILE)
                if gid is not None:
                    os.fchown(out.fileno(), 0, gid)
                os.fsync(out.fileno())
            os.link(tmp, dest)  # unlike a rename, this cannot replace a file that appeared meanwhile
        finally:
            Path(tmp).unlink(missing_ok=True)
        return True
    h.require(stat.S_ISREG(info.st_mode) and dest.read_bytes() == data, 'refusing to replace existing file: ' + str(dest))
    own(dest, gid, FILE)
    return False


def scan(release):
    """Regular files below a release, and anything else there, apart from its top-level dependency selection."""
    files, other = set(), []
    def unreadable(error):
        raise error
    for folder, folders, names in os.walk(release, onerror=unreadable):
        here = Path(folder)
        if here == release and 'node_modules' in folders:
            folders.remove('node_modules')
        for name in [*folders, *names]:
            path = here / name
            relative = path.relative_to(release).as_posix()
            if relative == 'node_modules':
                continue
            if path.is_symlink() or not (path.is_dir() or path.is_file()):
                other.append(relative)
            elif path.is_file():
                files.add(relative)
    return files, sorted(other)


def command(text):
    rows = [shlex.split(line) for line in text.splitlines() if line.startswith('ExecStart=/usr/bin/env ')]
    h.require(len(rows) == 1, 'ambiguous application launcher')
    return rows[0]


def stage(root, source, gid):
    parent, runtime = h.BRIDGE_RUNTIME, h.BACKLOG_RUNTIME
    pins = dict(runtime.receipt_pins)
    old, new = target(root, parent.app), target(root, runtime.app)

    # 1. The files to install are exactly the ones the new controller pins.
    ops = {name: (source / 'ops' / name).read_bytes() for name in ('runtime.json', 'backlog.sha256', runtime.drop_name)}
    for name, data in ops.items():
        h.require(pins.get(runtime.app / 'ops' / name) == h.sha(data), 'staged file differs from the controller pin: ' + name)
    h.require(h.sha(ops['runtime.json']) == runtime.runtime_sha and h.sha(ops[runtime.drop_name]) == runtime.drop_sha,
              'controller profile and its receipts disagree')
    after = json.loads(ops['runtime.json'])
    overlay = {name: (source / 'overlay' / name).read_bytes() for name in after['overlay']}
    for name, data in overlay.items():
        h.require(h.sha(data) == after['overlay'][name], 'staged module differs from the inventory: ' + name)
    expected = [(runtime.runtime_sha, runtime.app / 'ops/runtime.json'),
                *((after['overlay'][name], runtime.app / 'release' / name) for name in sorted(overlay))]
    h.require(ops['backlog.sha256'].decode() == ''.join(f'{pin}  {path}\n' for pin, path in expected),
              'startup checksum list differs from the inventory')

    # 2. The parent on this host is the admitted bridge release, and the new layer derives from it.
    raw = (old / 'ops/runtime.json').read_bytes()
    drop = (old / 'ops' / parent.drop_name).read_bytes()
    h.require(h.sha(raw) == parent.runtime_sha and h.sha(drop) == parent.drop_sha, 'unexpected bridge release on this host')
    before = json.loads(raw)
    h.verify_backlog_inventory(parent.runtime_sha, before, after)
    h.require(command(ops[runtime.drop_name].decode()) == h.backlog_launcher(parent, runtime, command(drop.decode())),
              'staged launcher is not derived from the bridge launcher')
    modules = (old / 'release/node_modules').resolve(strict=True)
    h.require(modules.is_dir(), 'bridge dependency selection is not a directory')
    present, other = scan(old / 'release')
    listed = set(after['files'])
    unlisted = sorted(present - listed)
    h.require(not other and listed <= present, 'bridge release differs from its inventory: ' +
              str([*other, *sorted(listed - present)][:8]))
    # The controller admits exactly the listed files, so an unlisted file is never copied into the stage.
    h.require(not unlisted, 'bridge release has files outside its inventory: ' + str(unlisted[:8]))
    release = {}
    for name in sorted(present):
        data = (old / 'release' / name).read_bytes()
        h.require(h.sha(data) == before['files'][name], 'bridge release file differs: ' + name)
        release[name] = overlay.get(name, data)

    # 3. Nothing else may already be in the new release.
    if (new / 'release').exists():
        existing, other = scan(new / 'release')
        h.require(not other and existing <= set(release), 'unexpected entry in the staged release: ' +
                  str([*other, *sorted(existing - set(release))][:8]))

    # 4. Create. Modes and owners are explicit, so the operator's umask does not matter.
    created = 0
    for folder in (new, new / 'release', new / 'ops', new / 'evidence'):
        directory(folder, gid)
    for name, data in release.items():
        for folder in reversed(list(Path(name).parents)[:-1]):
            directory(new / 'release' / folder, gid)
        created += install(new / 'release' / name, data, gid)
    for name, data in ops.items():
        created += install(new / 'ops' / name, data, gid)
    evidence = sorted(path for path in (source / 'evidence').glob('*') if path.is_file())
    for path in evidence:
        created += install(new / 'evidence' / path.name, path.read_bytes(), gid)
    link = new / 'release/node_modules'
    if link.is_symlink():
        h.require(link.resolve() == modules, 'staged dependency selection differs')
    else:
        h.require(not link.exists(), 'refusing to replace: ' + str(link))
        os.symlink(modules, link)
        if gid is not None:
            os.chown(link, 0, gid, follow_symlinks=False)

    # 5. Read everything back the way the controller and the drop-in will.
    staged, other = scan(new / 'release')
    h.require(staged == set(release) and not other, 'staged release file set differs')
    for name, pin in after['files'].items():
        h.require(h.sha((new / 'release' / name).read_bytes()) == pin, 'staged release file differs: ' + name)
    for pin, path in expected:
        h.require(h.sha(target(root, path).read_bytes()) == pin, 'startup checksum would fail: ' + str(path))
    for name in ops:
        h.require(h.sha((new / 'ops' / name).read_bytes()) == pins[runtime.app / 'ops' / name], 'staged file differs: ' + name)
    h.require((new / 'release/node_modules').resolve() == (old / 'release/node_modules').resolve(),
              'staged dependency selection differs')
    for folder, folders, names in os.walk(new):
        for path in (Path(folder) / name for name in [*folders, *names]):
            info = path.lstat()
            if stat.S_ISLNK(info.st_mode):
                continue
            mode = DIRECTORY if stat.S_ISDIR(info.st_mode) else FILE
            inside = path.is_relative_to(new / 'release') or path.is_relative_to(new / 'ops')
            h.require(not inside or (stat.S_IMODE(info.st_mode) == mode and (gid is None or (info.st_uid, info.st_gid) == (0, gid))),
                      'unexpected mode or owner: ' + str(path))
    if root == Path('/'):
        # The controller's own trust rule: root-owned, no group or other write, no symlink on the way.
        h.verify_pins([(runtime.app / 'release' / name, pin) for name, pin in after['files'].items()])
        h.verify_pins([(runtime.app / 'ops' / name, pins[runtime.app / 'ops' / name]) for name in ops], limit=1 << 20)
    return {'stage': str(new), 'parent': str(old), 'runtimeSha256': runtime.runtime_sha, 'dropSha256': runtime.drop_sha,
            'checksumsSha256': h.sha(ops['backlog.sha256']), 'releaseFiles': len(release), 'replaced': sorted(overlay),
'dependencies': str(modules), 'evidence': [path.name for path in evidence],
            'created': created, 'controllerHostSha256': h.sha(Path(h.__file__).read_bytes()),
            'systemdTouched': False, 'writerTouched': False}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--root', type=Path, default=Path('/'),
                        help='stage below a disposable replica of / instead of the production paths')
    parser.add_argument('--stage', type=Path, default=HERE / 'stage', help='assembled stage to install')
    parser.add_argument('--group', default='pi-indexer', help='group that may read the staged release')
    args = parser.parse_args(argv)
    root = args.root.resolve()
    h.require(os.geteuid() == 0 or root != Path('/'), 'run as root, or stage a disposable replica with --root')
    # Ownership needs root. An unprivileged replica keeps the modes and the invoking owner.
    gid = grp.getgrnam(args.group).gr_gid if os.geteuid() == 0 else None
    print(json.dumps(stage(root, args.stage.resolve(), gid), indent=2))


if __name__ == '__main__':
    main()
