"""The interpreter's startup-hook inventory, read without running any hook (report §8.11.2).

    /usr/bin/python3 -I -S -B startup-hooks.py <interpreter> --service-view
    /usr/bin/python3 -I -S -B startup-hooks.py <interpreter> --discover-host <entry pid>
    /usr/bin/python3 -I -S -B startup-hooks.py <interpreter> --host-baseline[-detail] <entry pid> [<owner>]
    /usr/bin/python3 -I -S -B startup-hooks.py [<interpreter> [<required pin> <required service uid> <controller directory> <controller inventory>]]

Without the site module (-S) no .pth line and no sitecustomize has run before this code, so a hook installed since the
review is listed and never executed; it refuses to run any other way. It applies the reviewed tool's rules
(private-rehearsal.py interpreter_report): the .pth files of the system site directories, sorted, and the sitecustomize
module the interpreter would load, each through its link to a regular file of at most 1 MiB read through a no-follow
descriptor; a hook that cannot be read that way, a sitecustomize without a file, or another interpreter than the one
asked about makes the inventory incomplete. Look up sitecustomize on the path site would build (its site directories
and the paths their .pth files name) without importing it. An executable .pth line can change that search path or install an import finder, and cannot be resolved statically.
Such a file, a .start entry point, or an unreadable site directory is reported and prevents a pin. Imports made by
sitecustomize itself are outside this inventory.

It prints one JSON object and writes nothing:

    executable, resolved, sha256      the interpreter asked about (default /usr/bin/python3), its file and digest
    searchPath                        the ordered search path used to resolve sitecustomize
    startupHooks                      all direct .pth, source and cache inputs with path, link, target and digest
    startupHooksComplete              whether every hook was read
    inventory                         the digest to pin (--startup-hooks-sha256): only when complete, else null
    problems                          why it is not complete

and exits 0 only with a complete inventory (3 when incomplete). The digest is the driver's and the tool's hooks_digest of
the same rows. With --service-view it also verifies the live pi-indexer credentials, the objects exposed by its mount
namespace, its hook digest and its controller inputs before returning that pin. The host modes add the host baseline's digest (and, with
--discover-host or -detail, its content). The probe writes no files or unit state.
"""
import errno
import grp
import hashlib
import importlib.util
import importlib.machinery
import json
import locale
import marshal
import pwd
import re
import os
import select
import shutil
import stat
import subprocess
import sys
import time
from pathlib import Path

HOOK_LIMIT = 1 << 20  # the tool's read_bounded_any default
INTERPRETER_LIMIT = 256 << 20


def read_bounded(path, limit):
    """A regular file's bytes through a no-follow descriptor, bounded (the tool's read_bounded_any)."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    with os.fdopen(fd, 'rb') as handle:
        if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
            raise ValueError(f'{path} is not a regular file')
        data = handle.read(limit + 1)
    if len(data) > limit:
        raise ValueError(f'{path} exceeds {limit} bytes')
    return data


def sha(data):
    return hashlib.sha256(data).hexdigest()


def site_directories():
    import site  # under -S importing it defines its functions and runs nothing
    folders = []
    for folder in dict.fromkeys(site.getsitepackages()):
        try:
            mode = os.stat(folder).st_mode
        except FileNotFoundError:
            continue
        if stat.S_ISDIR(mode):
            folders.append(folder)
    return folders


def inventory(executable):
    resolved = os.path.realpath(executable)
    same = os.path.realpath(sys.executable) == resolved
    hooks, problems = [], []
    path = list(sys.path)  # -I -S: only the interpreter's original search path
    known = set(path)

    def add(item):
        absolute = os.path.abspath(item)
        if absolute not in known:
            try:
                os.stat(absolute)
            except FileNotFoundError:
                return
            path.append(absolute)
            known.add(absolute)

    def read_hook(name):
        row = {'path': name}
        hooks.append(row)
        try:
            if os.path.islink(name):
                row['link'] = os.readlink(name)
            target = os.path.realpath(name)
            data = read_bounded(target, HOOK_LIMIT)
            row.update(target=target, sha256=sha(data))
            return data
        except (OSError, ValueError) as error:
            row['error'] = str(error)
            problems.append(f'{name}: {error}')
            return None

    try:
        if not same:
            raise ValueError(f'this interpreter is {os.path.realpath(sys.executable)}, not {resolved}')
        # site can append base-interpreter roots according to pyvenv.cfg, even on versions that
        # set sys.prefix before importing site. getsitepackages() under -S cannot certify those roots.
        binary_dir = os.path.dirname(os.path.abspath(sys.executable))
        for folder in (binary_dir, os.path.dirname(binary_dir)):
            try:
                os.lstat(os.path.join(folder, 'pyvenv.cfg'))
            except FileNotFoundError:
                continue
            raise ValueError('virtualenv site roots cannot be certified by the system-interpreter probe')
        for folder in site_directories():
            add(folder)
            for name in sorted(os.listdir(folder)):
                if not name.endswith(('.pth', '.start')):
                    continue
                filename = os.path.join(folder, name)
                data = read_hook(filename)
                if data is None:
                    continue
                if name.startswith('.'):
                    # Recent site skips dotfiles. Older interpreter patch levels disagree. Pin the file
                    # in either case, but never guess whether its paths precede the customization.
                    if sys.version_info < (3, 11):
                        problems.append(f'{filename}: ambiguous hidden startup file on this interpreter')
                    continue
                if name.endswith('.start'):
                    problems.append(f'{filename}: startup entry points cannot be resolved without executing code')
                    continue
                # Python 3.13 first tries UTF-8 with optional BOM; earlier versions use the locale.
                encoding = 'utf-8-sig' if sys.version_info >= (3, 13) else locale.getpreferredencoding(False)
                for line in data.decode(encoding).splitlines():
                    if not line.strip() or line.startswith('#'):
                        continue
                    if line.startswith(('import ', 'import\t')):
                        problems.append(f'{filename}: executable .pth line can change startup-hook resolution')
                        break
                    add(os.path.join(folder, line.rstrip()))
        # PathFinder treats an unreadable directory as empty. Distinguish it from a missing
        # path (such as the conventional pythonXY.zip) before accepting its answer.
        for item in path:
            try:
                mode = os.stat(item).st_mode
            except FileNotFoundError:
                continue
            if stat.S_ISDIR(mode):
                with os.scandir(item) as entries:
                    next(entries, None)
        spec = (importlib.machinery.BuiltinImporter.find_spec('sitecustomize')
                or importlib.machinery.FrozenImporter.find_spec('sitecustomize')
                or importlib.machinery.PathFinder.find_spec('sitecustomize', path))
        if spec is not None:
            if spec.origin and os.path.isfile(spec.origin):
                if type(spec.loader) not in (importlib.machinery.SourceFileLoader, importlib.machinery.SourcelessFileLoader,
                                             importlib.machinery.ExtensionFileLoader):
                    raise ValueError('unsupported sitecustomize loader')
                read_hook(spec.origin)
                if type(spec.loader) is importlib.machinery.SourceFileLoader:
                    # -B suppresses writes, not reads. The loader may choose cached bytecode, including
                    # unchecked-hash pycs. Bind both inputs and the timestamp used to select a timestamp pyc.
                    try:
                        os.lstat(spec.cached)
                    except FileNotFoundError:
                        pass
                    else:
                        hooks[-1]['sourceMtime32'] = int(os.stat(spec.origin).st_mtime) & 0xffffffff
                        read_hook(spec.cached)
            else:
                hooks.append({'path': '<sitecustomize without a file origin>', 'error': 'unsupported origin'})
                problems.append('sitecustomize has no regular file origin')
    except (OSError, ValueError) as error:
        problems.append(str(error))
    report = {'executable': executable, 'resolved': resolved, 'sha256': sha(read_bounded(resolved, INTERPRETER_LIMIT)),
              'sameAsThisTool': same, 'startupHooks': hooks, 'startupHooksComplete': not problems, 'problems': problems}
    report['searchPath'] = path
    value = {'resolved': resolved, 'sha256': report['sha256'], 'searchPath': path, 'hooks': sorted(hooks, key=lambda row: row['path'])}
    digest = sha(json.dumps(value, sort_keys=True, separators=(',', ':')).encode())
    report['inventory'] = digest if not problems else None
    return report


def controller_inputs(directory, pin):
    """The controller prepends its directory and imports host. Verify its installer's complete
    file set in the service view so a cache, package or extension cannot override pinned source."""
    manifest = 'ARTIFACTS.sha256'
    raw = read_bounded(os.path.join(directory, manifest), HOOK_LIMIT)
    if sha(raw) != pin:
        raise ValueError('installed controller inventory differs in the service view')
    entries = [line.split('  ', 1) for line in raw.decode().splitlines()]
    if set(os.listdir(directory)) != {manifest, *(name for _, name in entries)}:
        raise ValueError('unexpected contents in the installed controller import directory')
    for expected, name in entries:
        if sha(read_bounded(os.path.join(directory, name), HOOK_LIMIT)) != expected:
            raise ValueError('installed controller file differs in the service view: ' + name)


BASE = Path('/srv/services/pi-stats-recovery-20261107')
LIVE_UNIT = 'pi-canonical-stats-live.service'
CGROUP = Path('/sys/fs/cgroup/system.slice') / LIVE_UNIT
CODE = BASE / 'campaign-admission-v1/release'
CONTROLLER = '6effeb2f6324aa5bae6fdc095225190d20fea212609d6fa8eb767ad19642ad8f'


HOST_PATH = '/usr/sbin:/usr/bin:/sbin:/bin'
SHELL_ENV = {'PATH': HOST_PATH, 'LC_ALL': 'C'}
LOADER_PRELOAD = Path('/etc/ld.so.preload')
COMMAND_NAMES = ('awk base64 bash cat cc curl date env flock gcc git grep journalctl ld ldconfig mkdir nginx nft node '
                 'objdump python3 runuser sed sh sha256sum sleep sort ss sudo test systemctl systemd-analyze systemd-run '
                 'tail true uname').split()
# The root shell also uses absolute programs, sometimes with the same basename as a different
# PATH match. The Git-backed assembler narrows PATH to the directory of the verified Git.
FIXED_EXECUTABLES = (
    '/bin/bash', '/bin/sh', '/bin/sleep', '/bin/true', '/sbin/ldconfig', '/usr/bin/curl', '/usr/bin/env',
    '/usr/bin/flock', '/usr/bin/git', '/usr/bin/journalctl', '/usr/bin/python3', '/usr/bin/sha256sum',
    '/usr/bin/sudo', '/usr/bin/systemctl', '/usr/bin/systemd-run', '/opt/node-v24.22.2-linux-x64/bin/node',
)
ASSEMBLER_PATH = '/usr/bin'
ASSEMBLER_COMMANDS = ('git', 'gcc', 'cc', 'ld', 'objdump')  # includes ctypes.util.find_library('c') fallbacks
UNIT_PREFIXES = ('pi-stats-backlog-rehearsal', 'stats-backlog-node-version-', 'stats-backlog-binding-suite-',
                 'stats-backlog-rehearsal-driver-')
HOST_UNITS = (LIVE_UNIT, 'pi-campaign-prefix-admission.timer', 'pi-campaign-prefix-admission.service',
              'pi-campaign-data-canary.service')
LIVE_EDGES = ('Requires', 'Wants', 'Requisite', 'BindsTo')
# The live unit's settings that systemd implements with a system-call filter. The first group denies calls that read no
# file content, so the probe (which runs without them) reads what the writer reads; a setting of the second group is an
# arbitrary filter, and discovery refuses it.
SECCOMP_HARDENING = {'RestrictNamespaces': 'no', 'RestrictAddressFamilies': '', 'RestrictRealtime': 'no', 'RestrictSUIDSGID': 'no',
                     'LockPersonality': 'no', 'SystemCallArchitectures': '', 'PrivateDevices': 'no', 'ProtectKernelModules': 'no',
                     'ProtectKernelTunables': 'no', 'ProtectKernelLogs': 'no', 'ProtectClock': 'no', 'ProtectHostname': 'no'}
SECCOMP_FILTERS = {'SystemCallFilter': ('', '~'), 'SystemCallLog': ('', '~'), 'MemoryDenyWriteExecute': ('no',)}
GRAPH_READS, GRAPH_PAUSE = 5, 2  # the unit graph is read again, boundedly, when ordinary unit churn changes it meanwhile
DEPENDENCIES = ('Wants Requires Requisite BindsTo Upholds PartOf Conflicts PropagatesStopTo StopPropagatedFrom '
                'OnFailure OnSuccess OnFailureOf OnSuccessOf Triggers TriggeredBy RequiresMountsFor WantsMountsFor').split()


class Churn(ValueError):
    """Units came, went or changed state between the reads of one unit graph: read it again."""


def kit_unit(name):
    return name.startswith(UNIT_PREFIXES) or name in HOST_UNITS


def canonical_digest(value):
    return sha(json.dumps(value, sort_keys=True, separators=(',', ':')).encode())


def protected_metadata(info, path, owner=0):
    if info.st_uid != owner or (not stat.S_ISLNK(info.st_mode) and info.st_mode & 0o022):
        raise ValueError(f'baseline input is writable outside the trusted owner: {path}')
    return [info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)]


def file_inventory(roots, owner=0, *, unit_masks=False):
    """Record every import candidate, including non-Python package data, extension modules, caches and link targets.
    Follow package directory symlinks, checking both the lexical ancestors and each target's ancestors."""
    rows = {}
    directories = set()
    contents = {}

    def ancestors(path):
        for parent in reversed(path.parents):
            if parent in directories:
                continue
            info = parent.lstat()
            protected_metadata(info, parent, owner)
            if stat.S_ISLNK(info.st_mode):
                target = parent.resolve(strict=True)
                ancestors(target)
                protected_metadata(target.stat(), target, owner)
            directories.add(parent)

    def visit(path, stack):
        name = str(path)
        if name in stack:
            raise ValueError(f'cycle in baseline inputs at {name}')
        if name in rows:
            return
        if len(rows) >= 250000:
            raise ValueError('baseline file inventory exceeds 250000 entries')
        try:
            info = path.lstat()
        except FileNotFoundError:
            rows[name] = None
            return
        ancestors(path)
        if unit_masks and path == Path('/dev/null') and stat.S_ISCHR(info.st_mode) and info.st_uid == 0 and os.major(info.st_rdev) == 1 and os.minor(info.st_rdev) == 3:
            rows[name] = ['unit-mask']
            return
        meta = protected_metadata(info, path, owner)
        if stat.S_ISLNK(info.st_mode):
            link = os.readlink(path)
            target = Path(os.path.normpath(path.parent / link))
            if os.path.realpath(target) != os.path.realpath(path):
                raise ValueError(f'lexical link normalization changes the target at {path}')
            rows[name] = ['link', meta, link]
            visit(target, stack | {name})
        elif stat.S_ISDIR(info.st_mode):
            rows[name] = ['directory', meta]
            for child in sorted(path.iterdir()):
                visit(child, stack | {name})
        elif stat.S_ISREG(info.st_mode):
            with os.fdopen(os.open(path, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as stream:
                before = os.fstat(stream.fileno())
                if not stat.S_ISREG(before.st_mode) or not os.path.samestat(before, info):
                    raise ValueError(f'baseline input changed: {path}')
                key = before.st_dev, before.st_ino, before.st_ctime_ns
                if key not in contents:
                    contents[key] = hashlib.file_digest(stream, 'sha256').hexdigest()
                digest = contents[key]
                after = os.fstat(stream.fileno())
                if before.st_ctime_ns != after.st_ctime_ns or not os.path.samestat(after, path.stat()):
                    raise ValueError(f'baseline input changed while being read: {path}')
            rows[name] = ['file', meta, digest]
            if path.suffix == '.py':
                rows[name].extend([after.st_size, after.st_mtime_ns])
        else:
            raise ValueError(f'unsupported baseline input {path}')

    for root in roots:
        visit(Path(root), set())
    return rows


def show_properties(unit, properties):
    # A unit name may begin with a dash (-.mount): it follows the end of the options.
    args = ['/usr/bin/systemctl', 'show', '--all', *['--property=' + key for key in properties], *(['--', unit] if unit else [])]
    result = subprocess.run(args, capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=25)
    rows = {}
    for line in result.stdout.splitlines():
        key, separator, value = line.partition('=')
        if not separator or key in rows and key != 'EnvironmentFiles':
            raise ValueError(f'ambiguous system manager property {key!r}')
        rows[key] = (rows[key] + ' ' + value) if key in rows else value
    if ((result.returncode != 0 and not (result.returncode == 4 and rows.get('LoadState') == 'not-found'))
            or set(rows) != set(properties)):
        raise ValueError(f'cannot resolve systemd properties for {unit or "manager"}')
    return rows


def credentials():
    """The generated units specify User= and Group=pi-indexer and reset SupplementaryGroups=.
    systemd adds the account's current NSS groups. Never reuse the older live process's group vector."""
    account = pwd.getpwnam('pi-indexer')
    group = grp.getgrnam('pi-indexer')
    if group.gr_gid != account.pw_gid or not account.pw_uid or not group.gr_gid:
        raise ValueError('unexpected primary identity for pi-indexer')
    return {'uid': account.pw_uid, 'gid': group.gr_gid, 'groups': sorted(set(os.getgrouplist(account.pw_name, group.gr_gid)))}


TRANSIENT_UNITS = Path('/run/systemd/transient')
RUNTIME_UNITS = Path('/run/systemd/system')
# The reverse of LIVE_EDGES: a private unit carries the live unit's own base, so it acquires exactly these edges with it.
MIRRORED = ('RequiredBy', 'WantedBy', 'RequisiteOf', 'BoundBy')
PRIVATE_UNITS = ('pi-stats-backlog-rehearsal.service', 'pi-stats-backlog-rehearsal-rollback.service')


def owned_unit_paths(owner):
    """Only the current stamped driver and its journaled on-disk private unit bytes can be
    omitted from the host-state comparison. A new alias, dependency or drop-in is never omitted."""
    omitted = set()
    cgroup = Path('/proc/self/cgroup').read_text().strip()
    match = re.fullmatch(r'0::/system.slice/(stats-backlog-rehearsal-driver-[0-9]{8}T[0-9]{6}Z\.service)', cgroup)
    if match and owner:
        name = match[1]
        props = show_properties(name, ['FragmentPath', 'Transient', 'ControlGroup', 'MainPID'])
        fragment = TRANSIENT_UNITS / name
        if (props['FragmentPath'] != str(fragment) or props['Transient'] != 'yes' or
                props['ControlGroup'] != '/system.slice/' + name or not props['MainPID'].isdigit()):
            raise ValueError('cannot attribute the current driver unit')
        expected = Path('/var/lib/pi-stats-backlog-transfer') / name[len('stats-backlog-rehearsal-driver-'):-len('.service')] / 'new/ops/stats-backlog/pi-transfer/driver.py'
        command = Path('/proc', props['MainPID'], 'cmdline').read_bytes().split(b'\0')
        if command[:5] != [b'/usr/bin/python3', b'-B', b'-I', b'-S', os.fsencode(expected)]:
            raise ValueError('current driver fragment belongs to a different command')
        omitted.add(fragment)
    if not owner:
        return omitted
    journal = BASE / 'stats-backlog-rehearsal/active.json'
    try:
        info = journal.lstat()
    except FileNotFoundError:
        return omitted
    protected_metadata(info, journal)
    state = json.loads(read_bounded(journal, 256 << 10))
    # A foreign run may be inspected by stamped status, never excluded from a launch or recovery proof.
    if state.get('owner') != owner:
        raise ValueError('the rehearsal journal is not owned by this launch')
    for name, record in zip(PRIVATE_UNITS, (state, state.get('rollback') or {})):
        if not record.get('unitInstalled'):
            continue
        fragment = RUNTIME_UNITS / name
        drops = fragment.with_name(name + '.d')
        files = {Path(k): v for k, v in record['files'].items()}
        if fragment not in files or any(k != fragment and k.parent != drops for k in files):
            raise ValueError('invalid private unit file proof')
        if not os.path.lexists(fragment) and not os.path.lexists(drops) and state.get('cleaning'):
            continue  # both absent; no path to omit
        stat_drop = drops.lstat()
        if record.get('dropsIdentity') != [stat_drop.st_dev, stat_drop.st_ino] or not stat.S_ISDIR(stat_drop.st_mode):
            raise ValueError(f'private drop-in directory differs from its reservation: {drops}')
        if set(drops.iterdir()) != set(files) - {fragment}:
            raise ValueError(f'private unit has unrecorded drop-ins: {name}')
        for path, digest in files.items():
            protected_metadata(path.lstat(), path)
            if digest != sha(read_bounded(path, HOOK_LIMIT)):
                raise ValueError(f'private unit differs from the ownership journal: {path}')
        omitted.update((fragment, drops))
    for name, command in recorded_transients(state):
        fragment = TRANSIENT_UNITS / name
        if not os.path.lexists(fragment):
            continue
        props = show_properties(name, ['FragmentPath', 'Transient', 'DropInPaths', 'ExecStart'])
        if (props['FragmentPath'] != str(fragment) or props['Transient'] != 'yes' or props['DropInPaths']
                or re.findall(r'path=(\S+) ; argv\[\]=(.*?) ; ', props['ExecStart']) != [(command.split(' ', 1)[0], command)]):
            raise ValueError(f'transient unit differs from the command the ownership journal recorded: {name}')
        omitted.add(fragment)
    return omitted


def recorded_transients(state):
    """(unit, exact command) of every transient unit the owner's journal recorded before it was submitted."""
    copy, offline, keeper = (state.get(key) or {} for key in ('reference', 'offline', 'keeper'))
    pairs = [(state.get('copier'), state.get('copierCommand')), (copy.get('copier'), copy.get('command')),
             (offline.get('unit'), offline.get('command')), (keeper.get('unit'), keeper.get('command')),
             *((probe.get('unit'), probe.get('command')) for probe in (state.get('probes') or {}).values())]
    return [(name, command) for name, command in pairs if isinstance(name, str) and isinstance(command, str)
            and re.fullmatch(r'pi-stats-backlog-rehearsal-[A-Za-z0-9-]+\.service', name)]


def manager_relationships(generated):
    """Capture already loaded relationships even if a unit has changed on disk since daemon-reload.
    Only a reviewed implicit systemd edge, or the live unit's own edge mirrored by a private unit made from the same
    base, can disappear with a verified kit-generated unit. A unit without an edge to a kit or host unit contributes
    nothing, so one that came, went or changed state between the listing and its properties is ignored."""
    base = ['/usr/bin/systemctl', '--no-pager']
    listing = subprocess.check_output([*base, 'list-units', '--all', '--full', '--plain', '--no-legend'],
                                      stdin=subprocess.DEVNULL, text=True, timeout=25)
    listed = {}
    for line in listing.splitlines():
        if not line.strip():
            continue
        fields = line.split(None, 4)
        if len(fields) < 4 or fields[0] in listed:
            raise ValueError('ambiguous system manager unit listing')
        listed[fields[0]] = fields[1]  # full plain output: UNIT LOAD ACTIVE SUB DESCRIPTION
    if not listed:
        raise ValueError('empty system manager unit listing')
    names = sorted(listed)
    relations = [*DEPENDENCIES, 'ConsistsOf', 'RequiredBy', 'WantedBy', 'RequisiteOf', 'BoundBy', 'UpheldBy',
                 'ConflictedBy', 'PropagatesReloadTo', 'ReloadPropagatedFrom', 'JoinsNamespaceOf']
    prerequisites = ('-.mount', 'system.slice', 'sysinit.target', 'basic.target', 'network.target',
                     'network-online.target', 'local-fs.target', 'systemd-journald.socket')
    implicit = {name: {'RequiredBy', 'WantedBy', 'RequisiteOf'} for name in prerequisites}
    implicit['shutdown.target'] = {'Conflicts', 'ConflictedBy'}
    result = {}
    for at in range(0, len(names), 100):
        batch = names[at:at + 100]
        properties = ('Id', 'LoadState', *relations)
        reply = subprocess.run([*base, 'show', '--all', *['--property=' + k for k in properties], '--', *batch],
                               stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=25)
        if reply.returncode not in (0, 4):
            raise ValueError(f'system manager dependency query failed: exit {reply.returncode}')
        seen, missing = set(), 0
        for block in reply.stdout.strip().split('\n\n'):
            pairs = [line.split('=', 1) for line in block.splitlines()]
            info = dict(pairs)
            subject = info.get('Id')
            if len(pairs) != len(properties) or set(info) != set(properties) or subject not in batch or subject in seen:
                raise Churn('incomplete or changed system manager dependency graph')
            seen.add(subject)
            missing += info['LoadState'] == 'not-found'
            if subject in generated:
                continue  # private writer edges independently checked immediately before start
            edges = {}
            for key in relations:
                related = info[key].split()
                targets = [v for v in related if kit_unit(v)
                           and not (v in generated and (key in implicit.get(subject, set())
                                                        or key in MIRRORED and LIVE_UNIT in related))]
                if targets:
                    edges[key] = sorted(targets)
            if edges:
                if info['LoadState'] != listed[subject]:
                    raise Churn('changed system manager dependency graph')
                result[subject] = edges
        if seen != set(batch) or (reply.returncode == 4 and not missing):
            raise Churn('system manager dependency output does not account for every listed unit')
    return result


def drop_in_applies(name, related):
    """Whether a <name>.d directory configures a kit or host unit: its own, a dash-truncated prefix of it or its type."""
    stem, dot, kind = name.rpartition('.')
    if name in ('service', 'timer', 'slice', 'mount', 'target', 'socket', 'scope'):
        return True
    if not dot:
        return False
    units = (*HOST_UNITS, *(prefix + 'x.service' for prefix in UNIT_PREFIXES), *related)
    return name in units or stem.endswith('-') and any(unit.startswith(stem) and unit.endswith(dot + kind) for unit in units)


def mentions(data):
    return any(name.encode() in data for name in (*UNIT_PREFIXES, *HOST_UNITS))


def related_files(path, related):
    """What of one entry of a unit lookup directory can act on a kit or host unit: the units it belongs to and the
    live unit's own dependencies, drop-ins that apply to them, links that name them, and any unit or drop-in that names
    one. Other units, which change with ordinary package and deployment work on a shared host, are not inputs."""
    name = path.name
    if path.is_symlink() and not path.is_dir():
        target = os.readlink(path)
        return [path] if name in related or kit_unit(Path(target).name) or kit_unit(name) else \
            [path] if path.is_file() and mentions(read_bounded(os.path.realpath(path), HOOK_LIMIT)) else []
    if path.is_dir():
        owner, _, kind = name.rpartition('.')
        if kind == 'd' and drop_in_applies(owner, related):
            return [path]
        if kind in ('wants', 'requires', 'upholds') and kit_unit(owner):
            return [path]
        found = []
        for child in sorted(path.iterdir()):
            if kit_unit(child.name) or child.is_symlink() and kit_unit(Path(os.readlink(child)).name):
                found.append(child)
            elif kind == 'd' and child.is_file() and mentions(read_bounded(os.path.realpath(child), HOOK_LIMIT)):
                found.append(child)
        return found
    if not path.is_file():
        return []
    return [path] if name in related or kit_unit(name) or mentions(read_bounded(path, HOOK_LIMIT)) else []


def unit_inputs(owner):
    for attempt in range(GRAPH_READS):
        try:
            return read_units(owner)
        except (Churn, FileNotFoundError) as error:
            # Sessions, timers and other services on the host load and unload units at any moment; only a state that
            # persists across several whole reads is refused.
            if attempt + 1 == GRAPH_READS:
                raise ValueError(f'{error} (in each of {GRAPH_READS} reads)') from error
            time.sleep(GRAPH_PAUSE)


def read_units(owner):
    roots = [Path(p) for p in show_properties(None, ['UnitPath'])['UnitPath'].split()]
    if not roots or any(not p.is_absolute() for p in roots):
        raise ValueError('unsupported system manager UnitPath')
    host_files = []
    omitted = owned_unit_paths(owner)
    effective = {}
    for unit in HOST_UNITS:
        props = ['LoadState', 'FragmentPath', 'DropInPaths', *DEPENDENCIES]
        if unit == LIVE_UNIT:
            props += ['User', 'Group', 'DynamicUser', 'PAMName', 'SupplementaryGroups', 'Environment', 'EnvironmentFiles',
                      *SECCOMP_HARDENING, *SECCOMP_FILTERS]
        info = show_properties(unit, props)
        if unit == LIVE_UNIT and (info['User'] != 'pi-indexer' or info['Group'] not in ('', 'pi-indexer')
                or info['DynamicUser'] != 'no' or info['PAMName'] or info['SupplementaryGroups']):
            raise ValueError('unsupported live service credential policy')
        if unit == LIVE_UNIT:
            info['Environment'] = canonical_digest(info['Environment'])  # values can be sensitive
            paths = re.findall(r'(/[^\s\\]+) \(ignore_errors=(?:yes|no)\)', info['EnvironmentFiles'])
            if ' '.join(re.findall(r'/[^\s\\]+ \(ignore_errors=(?:yes|no)\)', info['EnvironmentFiles'])) != info['EnvironmentFiles'].strip():
                raise ValueError('cannot resolve all live EnvironmentFiles')
            host_files.extend(map(Path, paths))
        for key in DEPENDENCIES:
            info[key] = sorted(info[key].split())
        host_files.extend(Path(p) for p in [info['FragmentPath'], *info['DropInPaths'].split()] if p)
        effective[unit] = info
    # The units the live unit itself depends on: the private units, made from the same base, are allowed exactly these.
    related = sorted({name for key in LIVE_EDGES for name in effective[LIVE_UNIT].get(key, [])})
    prerequisites = {}
    for unit in related:
        info = show_properties(unit, ['LoadState', 'FragmentPath', 'DropInPaths'])
        host_files.extend(Path(p) for p in [info['FragmentPath'], *info['DropInPaths'].split()] if p)
        prerequisites[unit] = info
    # Resolve the fixed units before enumerating manager relationships. Reading an unloaded
    # unit can bring it and its graph into the manager even though no job has been submitted.
    incoming = manager_relationships({p.name for p in omitted})
    for root in roots:
        try:
            names = os.listdir(root)
        except FileNotFoundError:
            continue
        for name in names:
            path = root / name
            if path in omitted:
                continue
            if name.startswith(UNIT_PREFIXES):
                raise ValueError(f'unattributed rehearsal unit, dependency or drop-in at {path}')
            host_files.extend(related_files(path, related))
    return {'lookupPath': list(map(str, roots)), 'effective': effective, 'prerequisites': prerequisites, 'incoming': incoming,
            'manager': show_properties(None, ['Version', 'Architecture']),
            'files': file_inventory(host_files, unit_masks=True)}


MANAGER_CONFIGURATION = tuple(f'{root}/systemd/{name}' for root in ('/etc', '/run', '/usr/local/lib', '/usr/lib')
                              for name in ('system.conf', 'system.conf.d'))


def mapped_files():
    """The executable files mapped into this interpreter: itself, the loader and its libraries."""
    return sorted({Path(parts[5]) for parts in (line.split(None, 5) for line in Path('/proc/self/maps').read_text().splitlines())
                   if len(parts) == 6 and parts[5].startswith('/') and 'x' in parts[1]})


def shared_libraries(path):
    """The libraries the loader itself resolves for a dynamic ELF executable (its PT_INTERP --list), none for anything
    else. The loader and the executable are root's, and --list does not run the executable."""
    if not os.path.isfile(path):
        return []
    with open(path, 'rb') as stream:
        head = stream.read(64)
        if head[:6] not in (b'\x7fELF\x02\x01', b'\x7fELF\x02\x02'):
            return []
        order = 'little' if head[5] == 1 else 'big'
        at, size, count = (int.from_bytes(head[a:b], order) for a, b in ((32, 40), (54, 56), (56, 58)))
        stream.seek(at)
        headers = [stream.read(size) for _ in range(count)]
        loader = None
        for header in headers:
            if int.from_bytes(header[:4], order) == 3:  # PT_INTERP
                stream.seek(int.from_bytes(header[8:16], order))
                loader = stream.read(int.from_bytes(header[32:40], order)).rstrip(b'\0').decode()
    if not loader or not loader.startswith('/'):
        return []
    listed = subprocess.run([loader, '--list', path], capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=25,
                            env=SHELL_ENV, cwd='/')
    if listed.returncode:
        return [loader]
    return [loader, *(match[1] for match in re.finditer(r'(/\S+) \(0x[0-9a-f]+\)', listed.stdout))]


def command_inputs():
    directories = HOST_PATH.split(':')
    # Also record absolute systemd execs and alternate /usr/local candidates even though the
    # clean root PATH excludes them. The assembler uses /usr/bin alone for its git subprocesses.
    candidates = list(dict.fromkeys([*directories, '/usr/local/sbin', '/usr/local/bin', '/opt/node-v24.22.2-linux-x64/bin']))
    locations = {name: [str(Path(folder) / name) for folder in candidates
                        if os.access(Path(folder) / name, os.X_OK) and (Path(folder) / name).is_file()]
                 for name in COMMAND_NAMES}
    fixed = {path: os.path.realpath(path) if os.path.isfile(path) and os.access(path, os.X_OK) else None
             for path in FIXED_EXECUTABLES}
    assembler = {name: shutil.which(name, path=ASSEMBLER_PATH) for name in ASSEMBLER_COMMANDS}
    inputs = [*fixed, *(path for paths in locations.values() for path in paths), *(p for p in assembler.values() if p)]
    if os.path.lexists(LOADER_PRELOAD) and any(line.split(b'#')[0].strip() for line in read_bounded(LOADER_PRELOAD, HOOK_LIMIT).splitlines()):
        raise ValueError('cannot certify a host with active global loader preloads')
    inputs.extend(map(str, mapped_files()))
    inputs.extend(library for path in sorted({os.path.realpath(p) for p in inputs}) for library in shared_libraries(path))
    inputs.extend(['/usr/lib/git-core', str(LOADER_PRELOAD), '/etc/ld.so.cache', '/etc/ld.so.conf', '/etc/ld.so.conf.d'])
    inputs.extend(MANAGER_CONFIGURATION)
    return {'searchPath': directories, 'candidates': locations,
            'resolved': {name: shutil.which(name, path=HOST_PATH) for name in COMMAND_NAMES},
            'absoluteExecutables': fixed, 'assemblerPath': ASSEMBLER_PATH, 'assemblerResolutions': assembler,
            'files': file_inventory(inputs)}


def shell_environment(pid):
    raw = Path(f'/proc/{pid}/environ').read_bytes()
    pairs = [item.decode().split('=', 1) for item in raw.rstrip(b'\0').split(b'\0')]
    observed = dict(pairs)
    if len(observed) != len(pairs) or observed != SHELL_ENV:
        raise ValueError('the privileged entry environment differs from the clean PATH and LC_ALL')
    return observed


# Directories the kit writes into, or whose complete content it lists as evidence of absence: nothing may be mounted below.
KIT_TREES = (BASE / 'stats-backlog-rehearsal', BASE / 'campaign-admission-v1', BASE / 'kasumi-20261109/data/live',
             Path('/var/lib/pi-stats-backlog-transfer'), Path('/run/pi-stats-backlog-rehearsal'), RUNTIME_UNITS)
VOLATILE_MOUNT_OPTIONS = ('fd=', 'pgrp=', 'pipe_ino=')


def mount_point(row):
    return Path(re.sub(r'\\([0-7]{3})', lambda match: chr(int(match[1], 8)), row.split()[4]))


def covering_mounts(table, inputs, trees=KIT_TREES):
    """The mounts an input is read through (at it or above it) and those inside a directory the kit writes: where, what
    is mounted, and how. Mount IDs, peer groups and anonymous device numbers, which another service's start or a reboot
    changes, are not part of it."""
    paths = {Path(path) for path in inputs}
    paths.update(Path(os.path.realpath(path)) for path in list(paths))
    # Test each candidate mount against the inputs and their ancestors. This also catches a
    # file bind replacing a single interpreter package, executable or unit fragment.
    ancestors = {parent for path in (*paths, *trees) for parent in path.parents}
    result = []
    for row in table.splitlines():
        point = mount_point(row)
        if point in ancestors or point in paths or any(point == tree or tree in point.parents for tree in trees):
            fields = row.split()
            kind, source, options = fields[fields.index('-', 6) + 1:][:3]
            result.append([str(point), fields[3], fields[5], kind, source,
                           ','.join(o for o in options.split(',') if not o.startswith(VOLATILE_MOUNT_OPTIONS))])
    return sorted(result)


def host_inputs(pid, owner=None):
    if not os.path.samefile('/proc/1/ns/mnt', '/proc/self/ns/mnt') or not os.path.samefile('/proc/1/root', '/'):
        raise ValueError('cannot read host mount topology from this namespace')
    accounts = {'pi-indexer': credentials()}
    for name in ('root', 'pi-stats-backlog-compare', 'pi-stats-backlog-binding'):
        try:
            user = pwd.getpwnam(name)
        except KeyError:
            if name == 'root':
                raise
            try:
                grp.getgrnam(name)
            except KeyError:
                accounts[name] = 'dynamic user and group names are unallocated'
                continue
            raise ValueError(f'the dynamic group name {name} already exists')
        accounts[name] = {'uid': user.pw_uid, 'gid': user.pw_gid, 'groups': sorted(set(os.getgrouplist(name, user.pw_gid)))}
        if name != 'root':
            raise ValueError(f'the dynamic user name {name} already exists')
    commands, units = command_inputs(), unit_inputs(owner)
    inputs = {'/run/stats-backlog-rehearsal-driver.lock', str(CODE), *units['lookupPath'], *commands['files'], *units['files']}
    host = os.uname()
    return {'host': {'nodename': host.nodename, 'kernel': host.release, 'machine': host.machine},
            'shellEnvironment': shell_environment(pid), 'commandsAndLoader': commands,
            'systemd': units, 'accounts': accounts}, inputs


# The bytes of the customization Debian 13 itself packages: sha256 to the module it tries to import. This is the
# unmodified conffile of libpython3.13-minimal (3.13.5-2+deb13u5; dpkg records it with md5 d6b276695157bde06a56ba1b2bc53670).
# It acts only if that module exists, which is proven not to, on the search path it would be imported from.
PACKAGED_CUSTOMIZATIONS = {'43d81125d92376b1a69d53a71126a041cc9a18d8080e92dea0a2ae23be138b1e': 'apport_python_hook'}


def importable(name, path):
    return (importlib.machinery.BuiltinImporter.find_spec(name) or importlib.machinery.FrozenImporter.find_spec(name)
            or importlib.machinery.PathFinder.find_spec(name, path)) is not None


def imports_for(report):
    import ast
    # Neither discovery nor launch runs a system hook. If sitecustomize contains code that
    # could change sys.path or install a finder, even a source inventory cannot infer the
    # resulting search path. Certify inert source, or the packaged one, and a cache that compiles to the same code.
    inert = []
    for row in report['startupHooks']:
        if Path(row['path']).name.startswith('sitecustomize'):
            path = Path(row['target'])
            if path.suffix == '.pyc':
                body = read_bounded(path, HOOK_LIMIT)
                if (body[:4] != importlib.util.MAGIC_NUMBER or len(body) < 16 or not inert
                        or marshal.loads(body[16:]) not in inert):
                    raise ValueError(f'customization bytecode differs from reviewed inert source: {path}')
                continue
            if path.suffix != '.py':
                raise ValueError(f'cannot certify the import path after executable customization {path}')
            source = read_bounded(path, HOOK_LIMIT)
            code = ast.parse(source)
            packaged = PACKAGED_CUSTOMIZATIONS.get(sha(source))
            if packaged is not None:
                if importable(packaged, report['searchPath']):
                    raise ValueError(f'{path} would import {packaged}, which is installed')
            elif any(not isinstance(stmt, ast.Pass) and not (
                    isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Constant)
                    and isinstance(stmt.value.value, str)) for stmt in code.body):
                raise ValueError(f'cannot certify the import path after executable customization {path}')
            inert.extend(compile(source, filename, 'exec', dont_inherit=True) for filename in (row['path'], row['target']))
    return {'searchPath': report['searchPath'], 'files': file_inventory([*report['searchPath'], CODE])}


def visible_objects(paths):
    """The object at each name in this mount namespace, including the result of resolving symlinks."""
    found = {}
    for path in paths:
        for name in (path, Path(os.path.realpath(path))):
            try:
                info = name.stat()
                found[name] = (info.st_dev, info.st_ino)
            except FileNotFoundError:
                found[name] = None
    return found


def runtime_mounts(paths, table):
    """Every mount above or within a runtime input. A file bind inside stdlib can replace a single module."""
    mounts = set()
    for row in table.splitlines():
        point = mount_point(row)
        if any(point == path or point in path.parents or path in point.parents for path in paths):
            mounts.add(point)
    return mounts


def reviewed_seccomp(settings, status):
    """The live process carries exactly the kind of system-call filter its reviewed unit implies: hardening filters,
    which deny no file read, or none. The private units' own hook condition then reads the same inputs under the actual
    filters of a unit made from the same base."""
    for key, allowed in SECCOMP_FILTERS.items():
        if settings[key] not in allowed:
            raise ValueError(f'cannot reproduce the live service filter {key}={settings[key]} in a read-only probe')
    implied = sorted(key for key, off in SECCOMP_HARDENING.items() if settings[key] != off)
    mode, filters = status['Seccomp'].strip(), int(status.get('Seccomp_filters', '0').strip() or 0)
    if (mode != '2' or filters < 1) if implied else (mode != '0' or filters):
        raise ValueError(f'the live writer has seccomp mode {mode} with {filters} filters, which its unit ({", ".join(implied) or "no filter"}) does not imply')
    return {'mode': mode, 'filters': filters, 'implied': implied}


def service_view(inputs):
    """Enter the running writer's filesystem and credentials in this disposable no-site probe.
    The kernel's service cgroup identifies the process; a restart, extra process, or missing proof refuses discovery."""
    pids = (CGROUP / 'cgroup.procs').read_text().split()
    if len(pids) != 1 or not pids[0].isdigit() or int(pids[0]) <= 1:
        raise ValueError('the live service cgroup does not identify one writer')
    proc = Path('/proc') / pids[0]
    target = credentials()
    settings = show_properties(LIVE_UNIT, [*SECCOMP_HARDENING, *SECCOMP_FILTERS])
    # Open the namespace and root before verifying the PID. These descriptors pin a single view through setns/chroot.
    generation = os.pidfd_open(int(pids[0]))
    directory = os.open(proc, os.O_DIRECTORY | os.O_RDONLY)
    try:
        ns = os.open('ns/mnt', os.O_RDONLY, dir_fd=directory)
        root = os.open('root', os.O_DIRECTORY | os.O_RDONLY, dir_fd=directory)
        try:
            def proc_text(name):
                with os.fdopen(os.open(name, os.O_RDONLY, dir_fd=directory)) as stream:
                    return stream.read()
            if proc_text('cgroup').splitlines() != ['0::/system.slice/' + LIVE_UNIT]:
                raise ValueError('live writer changed cgroup')
            # setns here reproduces the service's mount namespace only. Another user namespace or security label,
            # or an arbitrary syscall filter, could grant or deny file access independently of uid/gid.
            if os.readlink('ns/user', dir_fd=directory) != os.readlink('/proc/self/ns/user'):
                raise ValueError('live writer has a different user namespace')
            def security_label(name):
                try:
                    return proc_text(name)
                except OSError as error:
                    if error.errno in (errno.ENOENT, errno.EINVAL, errno.EOPNOTSUPP):
                        return None
                    raise
            if security_label('attr/current') != security_label('/proc/self/attr/current'):
                raise ValueError('live writer has a different security label')
            status = dict(line.split(':', 1) for line in proc_text('status').splitlines() if ':' in line)
            seccomp = reviewed_seccomp(settings, status)
            uid, gid, groups = target['uid'], target['gid'], target['groups']
            if (not uid or not gid or status['Uid'].split() != [str(uid)] * 4 or
                    status['Gid'].split() != [str(gid)] * 4 or any(int(status[k], 16) for k in ('CapEff', 'CapPrm', 'CapAmb'))):
                raise ValueError('live writer does not use the unprivileged pi-indexer credentials')
            # Both views may legitimately add read-only mounts of the same objects. Compare the actual object for every
            # mount from either table that overlaps an input, including individual .py, .so and cache files. A mask
            # elsewhere (ProtectKernelModules= hides /usr/lib/modules) is no input's.
            paths = set(visible_objects(inputs))
            self_table = Path('/proc/self/mountinfo')
            target_mounts = runtime_mounts(paths, proc_text('mountinfo'))
            before = visible_objects(paths | target_mounts | runtime_mounts(paths, self_table.read_text()))
            os.setns(ns, os.CLONE_NEWNS)
            os.fchdir(root)
            os.chroot('.')
            os.chdir('/')
        finally:
            os.close(root)
            os.close(ns)
    finally:
        os.close(directory)
    os.setgroups(groups)
    os.setresgid(gid, gid, gid)
    os.setresuid(uid, uid, uid)
    if os.getresuid() != (uid,) * 3 or os.getresgid() != (gid,) * 3 or sorted(os.getgroups()) != sorted(groups):
        raise ValueError('could not reproduce the service credentials')
    if runtime_mounts(paths, self_table.read_text()) != target_mounts or visible_objects(before) != before:
        raise ValueError('pi-indexer sees different interpreter, library, hook, search directory or controller objects')
    return {'pid': int(pids[0]), **target, 'seccomp': seccomp, 'pidfd': generation}


def confirm_generation(view):
    pidfd = view.pop('pidfd')
    try:
        poll = select.poll()
        poll.register(pidfd, select.POLLIN)
        if (CGROUP / 'cgroup.procs').read_text().split() != [str(view['pid'])] or poll.poll(0):
            raise ValueError('live writer generation changed during the prospective service probe')
    finally:
        os.close(pidfd)


def fresh_inventory(executable, source, *, with_imports=False):
    # Start after proving the filesystem and dropping all credentials. No imported root module,
    # cached finder, sys.prefix or sys.path from the first probe can affect this second interpreter.
    result = subprocess.run([executable, '-I', '-S', '-B', '-', executable, *(['--imports'] if with_imports else [])], input=source, cwd='/',
                            env={'LC_ALL': 'C'}, capture_output=True, timeout=110)
    if result.returncode not in (0, 3):
        raise ValueError(f'service interpreter exited {result.returncode}')
    report = json.loads(result.stdout)
    if not isinstance(report, dict) or (result.returncode == 0) != (report.get('startupHooksComplete') is True):
        raise ValueError('inconsistent service interpreter report')
    return report


def current_source():
    if sys.argv[0] == '-c':
        return sys.orig_argv[sys.orig_argv.index('-c') + 1].encode()
    return read_bounded(__file__, HOOK_LIMIT)


def paired_inventory(executable, baseline_pid=None, detail=False, owner=None):
    root = inventory(executable)
    if not root['startupHooksComplete']:
        return root
    try:
        baseline = None
        if baseline_pid:
            baseline, mount_inputs = host_inputs(baseline_pid, owner)
            baseline.update(rootImports=imports_for(root), startupHooks=root['inventory'])
            mount_inputs.update(root['searchPath'])
            mount_inputs.update(baseline['rootImports']['files'])
            mount_inputs.update(row[key] for row in root['startupHooks'] for key in ('path', 'target') if key in row)
            baseline['hostMountinfo'] = covering_mounts(Path('/proc/self/mountinfo').read_text(), mount_inputs)
        source = current_source()  # the reviewed in-memory or sealed-file program, retained before switching views
        inputs = {Path(executable), Path(root['resolved']), CODE, *map(Path, root['searchPath'])}
        for row in root['startupHooks']:
            inputs.update((Path(row['path']), Path(row['target'])))
        # What the child reads: the interpreter and the modules above, the mapped loader and libraries with the
        # directories they come from (the extension modules' own libraries are beside them) and the loader configuration,
        # so a replaced stdlib file, loader or individual library bind cannot execute in it.
        mapped = mapped_files() if os.path.exists('/proc/self/maps') else []
        runtime = {*mapped, *(path.parent for path in mapped if '.so' in path.name), Path('/usr/local/lib'), Path('/etc/ld.so.cache'),
                   Path('/etc/ld.so.preload'), Path('/etc/ld.so.conf'), Path('/etc/ld.so.conf.d')}
        view = service_view(inputs | runtime)
        service = fresh_inventory(executable, source, with_imports=True) if baseline is not None else fresh_inventory(executable, source)
        root['serviceView'] = dict({k: v for k, v in view.items() if k != 'pidfd'}, inventory=service['inventory'], problems=service['problems'])
        if not service['startupHooksComplete'] or service['inventory'] != root['inventory']:
            raise ValueError('pi-indexer startup-hook inventory incomplete or different: ' + str(service['problems']))
        # Private units inherit the live unit's filesystem settings. They add a database bind and a
        # drop-in view and may get per-unit scratch/credentials. None may supply an interpreter input.
        targets = (BASE / 'kasumi-20261109/data/live', Path('/etc/systemd/system') / (LIVE_UNIT + '.d'),
                   Path('/tmp'), Path('/var/tmp'), Path('/run/credentials'))
        for path in visible_objects(inputs):
            if any(path == target or path in target.parents or target in path.parents for target in targets):
                raise ValueError(f'private service mount could change the startup input {path}')
        controller_inputs(CODE, CONTROLLER)
        if baseline is not None:
            if baseline['accounts']['pi-indexer'] != {k: view[k] for k in ('uid', 'gid', 'groups')}:
                raise ValueError('new service credentials changed while probing')
            if service.get('imports') != baseline['rootImports']:
                raise ValueError('prospective service imports differ from the reviewed root view')
            # Same complete files and order, independently read under the prospective credentials.
            baseline['serviceImportsSha256'] = canonical_digest({'imports': service['imports'], 'credentials': baseline['accounts']['pi-indexer']})
        confirm_generation(view)
        if baseline is not None:
            root['hostBaselineSha256'] = canonical_digest(baseline)
            root['serviceImportsSha256'] = baseline['serviceImportsSha256']
            if detail:
                root['hostBaseline'] = baseline
    except (AttributeError, EOFError, IndexError, KeyError, OSError, SyntaxError, ValueError, subprocess.SubprocessError) as error:
        root['startupHooksComplete'] = False
        root['inventory'] = None
        root['problems'].append('service view: ' + str(error))
    return root


def main(argv):
    if not (sys.flags.isolated and sys.flags.no_site) or 'sitecustomize' in sys.modules or 'usercustomize' in sys.modules:
        sys.exit('startup-hooks: run with -I -S, so that no startup hook runs before the inventory')
    baseline_pid, detail, owner = None, False, None
    modes = {'--discover-host': True, '--host-baseline': False, '--host-baseline-detail': True}
    if len(argv) == 4 and argv[1] in ('--host-baseline', '--host-baseline-detail') and re.fullmatch(r'[0-9a-f]{32}', argv[3]):
        owner, argv = argv[3], argv[:3]
    if len(argv) == 3 and argv[1] in modes:
        arg, detail = argv[2], modes[argv[1]]
        if arg != 'self' and not arg.isdecimal():
            raise ValueError('invalid entry process for baseline')
        baseline_pid, argv = arg, [argv[0], '--service-view']
    imports = argv[-1:] == ['--imports']
    if imports:
        argv = argv[:-1]
    paired = argv[-1:] == ['--service-view']
    if paired:
        argv = argv[:-1]
    if len(argv) not in (0, 1, 5, 6) or paired and len(argv) != 1:
        sys.exit('usage: startup-hooks.py [<interpreter> [<required pin> <required service uid> <controller directory> <controller inventory>]]')
    executable = argv[0] if argv else '/usr/bin/python3'
    report = paired_inventory(executable, baseline_pid, detail, owner) if paired else inventory(executable)
    if imports and report['startupHooksComplete']:
        try:
            report['imports'] = imports_for(report)
        except (EOFError, OSError, ValueError, SyntaxError) as error:
            report.update(startupHooksComplete=False, inventory=None)
            report['problems'].append(str(error))
    sys.stdout.write(json.dumps(report, indent=1, sort_keys=True) + '\n')
    if len(argv) >= 5:
        if report['inventory'] != argv[1] or str(os.geteuid()) != argv[2] or os.geteuid() == 0:
            return 255
        try:
            controller_inputs(argv[3], argv[4])
            if len(argv) == 6 and canonical_digest({'imports': imports_for(report), 'credentials': {
                    'uid': os.geteuid(), 'gid': os.getegid(), 'groups': sorted(set(os.getgroups()) | {os.getegid()})}}) != argv[5]:
                raise ValueError('actual private service import inventory differs')
        except (OSError, ValueError) as error:
            print(error, file=sys.stderr)
            return 255  # unit failure before any site-enabled preflight
    return 0 if report['startupHooksComplete'] else 3


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
