"""Assemble the private-rehearsal bundle ($NEW) from exact commits, for the operator (report §8.11.2 step 1).

    python3 -B -I assemble-rehearsal-bundle.py --repo <git repository> --controller <commit> --tool-sha256 <reviewed digest> \\
        --comparator <commit> --addon <linux-x64-gnu kasumi_live_node.node> --addon-test <the binding's tests/live.mjs> \\
        --out <new directory>
    python3 -B -I assemble-rehearsal-bundle.py --repo <git repository> --comparator <commit> --print-pins

The bundle is the controller branch's tree at --controller: exactly the blobs of that commit's tree, read with git
cat-file with replacement objects disabled, so no attribute or replacement in the repository (export-subst,
export-ignore, filters, refs/replace) can change, add or drop a byte; a tree holding a link or a submodule is refused.
To it come the comparator's files from --comparator (its ops/stats-backlog/offline-compare directory: exactly the files
the tool pins, which must be the comparator's own TOOL_FILES, a plain literal list), the read-only addon as
ops/stats-backlog/offline-compare/kasumi-live-readonly.node, and the binding's own Node suite at the addon's commit
(crates/kasumi-live-node/tests/live.mjs, pinned in ADDON_SOURCE) as ops/stats-backlog/addon-test/live.mjs, so the
operator can run it against this addon on the host's Node before the rehearsal. Both commits are full 40-hex ids.

The bundle's tool is never executed here. Its bytes must first have the reviewed digest (--tool-sha256); its pins are
then read from its source as inert literals. Every pin is verified against the assembled files, and nothing is
assembled while one is a placeholder: the comparator's files and the addon (OFFLINE_PINS), the addon's recorded build
(ADDON_SOURCE: an x86-64 ELF shared object of exactly its size, and its Node suite), the database copier (COPIER_PIN),
and the controller inventory the tool requires installed (CONTROLLER_INVENTORY, recomputed from the bundle's
ops/campaign-prefix as report §7 step 1 does). The finished tree must hold exactly the commit's files and the helpers.

--out must not exist, in an existing directory with no link and no group or other write at any level (sticky
directories excepted), and root's at every level when run as root. The bundle is built in a fresh, exclusively created
sibling (`.<name>.partial-<random>`) and published by an atomic rename that never replaces anything (renameat2
RENAME_NOREPLACE on Linux, renamex_np RENAME_EXCL on macOS) only once everything holds. A failure removes only that
sibling; an interruption leaves it for removal by hand. Git never fetches (--no-lazy-fetch, replacements off): a
missing local object refuses the assembly. Nothing else is written. Run as root, every file and directory of
the bundle is made root's with no group or other write, as the tool requires of its checkout. The last line printed is
the bundle tool's `sha256sum`.

--print-pins writes nothing and reads no addon: it prints the seven comparator lines of OFFLINE_PINS for a comparator
commit (the addon's pin is already reviewed and committed).

The assembly also reports treeSha256, a digest of the whole bundle (every path, type, mode and file sha256). After a
transfer, `assemble-rehearsal-bundle.py --verify-bundle <dir> --tree-sha256 <digest>` checks the copy read only.

Commit and tree objects are read raw and checked against their ids, so a damaged local object cannot map a path to
other content; the comparator's files keep their modes.
"""
import argparse
import ast
import contextlib
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
from pathlib import Path

sys.dont_write_bytecode = True
COMMIT = re.compile(r'[0-9a-f]{40}')
HEX = re.compile(r'[0-9a-f]{64}')
TOOL = 'ops/stats-backlog/private-rehearsal.py'
COPIER = 'ops/stats-backlog/database-copy.py'
CAMPAIGN = 'ops/campaign-prefix'
BUNDLE_ROOT = 'ops/stats-backlog/'
# The controller files of the inventory, in the order report §7 step 1 lists them to sha256sum.
CONTROLLER_FILES = ('clone.py', 'controller.py', 'host.py', 'pi-campaign-prefix-admission.service', 'pi-campaign-prefix-admission.timer',
                    'pi-campaign-prefix-boot-recovery.service', 'verify_package.py')
# The comparator's declaration of its files: a literal list of single-quoted relative names and nothing else.
TOOL_FILES = re.compile(r"^export const TOOL_FILES = \[\s*('[A-Za-z0-9_./-]+'(?:\s*,\s*'[A-Za-z0-9_./-]+')*)\s*,?\s*\];$", re.M)
TOOL_FILES_ANY = re.compile(r'^export const TOOL_FILES\b', re.M)
CONSTANTS = ('COMPARATOR', 'ADDON', 'OFFLINE_PINS', 'COMPARATOR_SOURCE', 'ADDON_SOURCE', 'ADDON_TEST', 'COPIER_PIN', 'CONTROLLER_INVENTORY')
ADDON_LIMIT = 64 << 20
TOOL_LIMIT = 16 << 20
EM_X86_64, ET_DYN = 62, 3
GIT_ENV = {**os.environ, 'GIT_NO_REPLACE_OBJECTS': '1', 'GIT_NO_LAZY_FETCH': '1', 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_TERMINAL_PROMPT': '0'}


def sha(data):
    return hashlib.sha256(data).hexdigest()


def refuse(message):
    raise SystemExit('refused: ' + message)


def git(repo, *args, data=None):
    done = subprocess.run(['git', '--no-replace-objects', '--no-lazy-fetch', '-C', str(repo), *args], capture_output=True, env=GIT_ENV,
                          input=data)
    if done.returncode:
        refuse(f'git {" ".join(args[:2])} failed: {done.stderr.decode(errors="replace").strip()[:400]}')
    return done.stdout


def commit(repo, value, label):
    """A full commit id that names a commit in the repository."""
    if not isinstance(value, str) or not COMMIT.fullmatch(value):
        refuse(f'--{label} must be a full 40-hex commit id')
    if git(repo, 'cat-file', '-t', value).decode().strip() != 'commit':
        refuse(f'--{label} {value} is not a commit')
    return value


def relative(path, label):
    """A plain relative path: no leading slash, no empty, '.', '..' or '.git' component."""
    parts = path.split('/') if isinstance(path, str) else ['']
    if not isinstance(path, str) or path.startswith('/') or any(part in ('', '.', '..', '.git') for part in parts):
        refuse(f'unexpected {label} path: {path!r}')
    return path


def git_object(repo, kind, obj):
    """One object's raw bytes, checked against its id (sha1 repositories), so a damaged local commit or tree cannot
    point a path at other content."""
    data = git(repo, 'cat-file', kind, obj)
    if hashlib.sha1(f'{kind} {len(data)}\0'.encode() + data).hexdigest() != obj:
        refuse(f'the {kind} object {obj} does not hash to its id; run git fsck')
    return data


def tree(repo, revision):
    """Every entry of a commit's tree, (path, mode, blob id), read from the commit and tree objects themselves, each
    verified against its id; regular files only (a link or a submodule is refused)."""
    commit_data = git_object(repo, 'commit', revision)
    first = commit_data.split(b'\n', 1)[0].decode()
    if not re.fullmatch(r'tree [0-9a-f]{40}', first):
        refuse(f'unexpected commit object {revision}')
    entries, pending = [], [('', first.split(' ')[1])]
    while pending:
        prefix, tree_id = pending.pop()
        data, at = git_object(repo, 'tree', tree_id), 0
        while at < len(data):
            space, nul = data.index(b' ', at), data.index(b'\0', at)
            mode, name, obj = data[at:space].decode(), data[space + 1:nul].decode(), data[nul + 1:nul + 21].hex()
            at = nul + 21
            path = relative(prefix + name, 'tree')
            if mode == '40000':
                pending.append((path + '/', obj))
            elif mode in ('100644', '100755'):
                entries.append((path, mode, obj))
            else:
                refuse(f'the commit {revision} holds {path} as mode {mode}; only regular files are assembled')
    return sorted(entries)


def git_blob_id(data):
    """git's object id of a blob (sha1 repositories)."""
    return hashlib.sha1(b'blob %d\0' % len(data) + data).hexdigest()


def blobs(repo, entries):
    """The bytes of each entry's blob, exactly as stored, each checked against its object id."""
    batch = git(repo, 'cat-file', '--batch', data=''.join(f'{obj}\n' for _, _, obj in entries).encode())
    found, at = {}, 0
    for path, _, obj in entries:
        end = batch.index(b'\n', at)
        header = batch[at:end].decode()
        if header.endswith(' missing'):
            refuse(f'{path} ({obj}) is not in the local repository; nothing is fetched')
        name, kind, size = header.split(' ')
        if name != obj or kind != 'blob':
            refuse(f'git returned another object for {path}')
        data = batch[end + 1:end + 1 + int(size)]
        at = end + 2 + int(size)
        if git_blob_id(data) != obj:
            refuse(f'{path} does not hash to its blob {obj}')
        found[path] = data
    return found


def blob(repo, revision, path, entries=None):
    """One regular file of a commit, by its verified tree entry (never a link or a submodule)."""
    matches = [entry for entry in (entries or tree(repo, revision)) if entry[0] == path]
    if len(matches) != 1:
        refuse(f'{path} is not in {revision}')
    return blobs(repo, matches)[path]


def blob_mode(entries, path):
    return next(mode for name, mode, _ in entries if name == path)


def tree_digest(root):
    """A bundle's whole tree, for checking a transferred copy: sha256 over every entry's relative path, type, mode and
    (for a file) sha256, in path order. A link is refused."""
    rows = []
    for path in sorted(root.rglob('*')):
        info = path.lstat()
        if stat.S_ISLNK(info.st_mode) or not (stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)):
            refuse(f'unexpected entry in the bundle: {path}')
        kind = 'f' if stat.S_ISREG(info.st_mode) else 'd'
        rows.append(f'{kind} {stat.S_IMODE(info.st_mode):o} {sha(path.read_bytes()) if kind == "f" else "-"} {path.relative_to(root)}\n')
    return sha(''.join(rows).encode()), len(rows)


def comparator_names(repo, comparator, source, entries=None):
    """The comparator's own list of its files (compare.mjs TOOL_FILES, a plain literal list) at its commit."""
    text = blob(repo, comparator, f'{source}/compare.mjs', entries).decode()
    found = TOOL_FILES.findall(text)
    if len(found) != 1 or len(TOOL_FILES_ANY.findall(text)) != 1:
        refuse('compare.mjs does not declare its TOOL_FILES exactly once as a plain literal list')
    names = [relative(name, 'TOOL_FILES') for name in re.findall(r"'([^']+)'", found[0])]
    if len(set(names)) != len(names) or 'compare.mjs' not in names:
        refuse('compare.mjs declares unexpected TOOL_FILES')
    return names


def read_file(path, limit, label):
    """A regular file read through a no-follow descriptor, bounded."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    with os.fdopen(fd, 'rb') as handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            refuse(f'{label} {path} is not a regular file of at most {limit} bytes')
        data = handle.read(limit + 1)
    if len(data) > limit:
        refuse(f'{label} {path} exceeds {limit} bytes')
    return data


def addon(path, size):
    """The read-only addon build: an x86-64 ELF shared object of exactly its recorded size."""
    data = read_file(path, ADDON_LIMIT, 'the addon')
    if len(data) != size:
        refuse(f'{path} has {len(data)} bytes, not the recorded {size}')
    header = data[:20]
    if not (header[:4] == b'\x7fELF' and header[4] == 2 and header[5] == 1 and int.from_bytes(header[16:18], 'little') == ET_DYN and
            int.from_bytes(header[18:20], 'little') == EM_X86_64):
        refuse(f'{path} is not an x86-64 ELF shared object (the linux-x64-gnu build)')
    return data


def addon_test(path, pin):
    """The binding's Node suite, with its pinned sha256."""
    data = read_file(path, ADDON_LIMIT, 'the addon test')
    if sha(data) != pin:
        refuse(f'{path} is {sha(data)}, not the pinned {pin} (the binding suite at its commit)')
    return data


def evaluate(node, known):
    """A literal, or a dictionary of literals whose keys may name constants already read."""
    if isinstance(node, ast.Name) and node.id in known:
        return known[node.id]
    if isinstance(node, ast.Dict):
        return {evaluate(key, known): evaluate(value, known) for key, value in zip(node.keys, node.values)}
    return ast.literal_eval(node)


def tool_constants(source):
    """The pins of the bundle's tool, read from its source as inert literals (the tool is never executed here)."""
    known = {}
    for node in ast.parse(source).body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name) and node.targets[0].id in CONSTANTS:
            name = node.targets[0].id
            if name in known:
                refuse(f'the tool assigns {name} more than once')
            try:
                known[name] = evaluate(node.value, known)
            except (ValueError, TypeError, SyntaxError):
                refuse(f'the tool does not declare {name} as a literal')
    missing = [name for name in CONSTANTS if name not in known]
    if missing:
        refuse('the tool does not declare ' + ', '.join(missing))
    for label in ('COMPARATOR_SOURCE', 'ADDON_TEST'):
        if not (isinstance(known[label], str) and relative(known[label], label).startswith(BUNDLE_ROOT)):
            refuse(f'{label} is not below {BUNDLE_ROOT}')
    pins = known['OFFLINE_PINS']
    if not isinstance(pins, dict) or not all(isinstance(name, str) for name in pins) or known['ADDON'] not in pins:
        refuse('OFFLINE_PINS is not a dictionary of names with the addon')
    for name in pins:
        relative(name, 'OFFLINE_PINS')
    build = known['ADDON_SOURCE']
    if not (isinstance(build, dict) and isinstance(build.get('bytes'), int) and isinstance(build.get('test'), dict) and
            isinstance(build['test'].get('sha256'), str) and HEX.fullmatch(build['test']['sha256'])):
        refuse('ADDON_SOURCE does not record the build and its suite')
    return known


def trusted_parent(path):
    """The output's parent: an existing directory with no link at any level, and no group or other write at any level
    unless sticky; when run as root, also root's at every level with no group or other write (the tool's own rule for
    its checkout)."""
    for item in (path, *path.parents):
        info = item.lstat()
        if stat.S_ISLNK(info.st_mode) or (item == path and not stat.S_ISDIR(info.st_mode)):
            refuse(f'the output directory {path} is not a plain directory path')
        if info.st_mode & 0o022 and not (info.st_mode & stat.S_ISVTX and item != path):
            refuse(f'untrusted path above the output (group or other write): {item}')
        if os.geteuid() == 0 and (info.st_uid != 0 or info.st_mode & 0o022):
            refuse(f'untrusted path above the output: {item}')


def rename_noreplace(source, target):
    """Rename that fails if the target exists, atomically (no window between a check and the rename)."""
    import ctypes
    import ctypes.util
    libc = ctypes.CDLL(ctypes.util.find_library('c'), use_errno=True)
    if sys.platform.startswith('linux'):
        result = libc.renameat2(-100, os.fsencode(source), -100, os.fsencode(target), 1)  # AT_FDCWD, RENAME_NOREPLACE
    elif sys.platform == 'darwin':
        result = libc.renamex_np(os.fsencode(source), os.fsencode(target), 0x4)  # RENAME_EXCL
    else:
        refuse('no atomic no-replace rename on this platform')
    if result != 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error), str(target))


def seal(root):
    """Root's, with no group or other write, as the tool requires of its checkout (ownership only when run as root)."""
    for path in [root, *sorted(root.rglob('*'))]:
        info = path.lstat()
        if stat.S_ISLNK(info.st_mode):
            refuse(f'unexpected link in the bundle: {path}')
        if os.geteuid() == 0:
            os.lchown(path, 0, 0)
        os.chmod(path, (stat.S_IMODE(info.st_mode) | (0o755 if stat.S_ISDIR(info.st_mode) else 0o644)) & ~0o022)


def place(target, data, mode=0o644):
    target.parent.mkdir(parents=True, exist_ok=True)
    with open(target, 'xb') as handle:
        handle.write(data)
    os.chmod(target, mode)


def verify(bundle, known, comparator_files, addon_data, expected):
    """Every pin the bundle's tool holds, against the assembled files, and exactly the expected file set."""
    pins = dict(known['OFFLINE_PINS'])
    placeholders = sorted(name for name, pin in pins.items() if not (isinstance(pin, str) and HEX.fullmatch(pin)))
    if placeholders:
        found = {name: sha(data) for name, data in comparator_files.items()}
        refuse('placeholder pins remain in the tool for ' + ', '.join(placeholders) + '; the comparator commit holds ' +
               json.dumps(found, sort_keys=True))
    if set(pins) != {*comparator_files, known['ADDON']}:
        refuse('the tool pins other files than the comparator declares: ' + ', '.join(sorted(set(pins) ^ {*comparator_files, known['ADDON']})))
    checked = {}
    for name, data in sorted(comparator_files.items()):
        if sha(data) != pins[name]:
            refuse(f'{name} at the comparator commit is {sha(data)}, not the pinned {pins[name]}')
        checked[name] = pins[name]
    if sha(addon_data) != pins[known['ADDON']]:
        refuse(f'the addon is {sha(addon_data)}, not the pinned {pins[known["ADDON"]]}')
    checked[known['ADDON']] = pins[known['ADDON']]
    offline = bundle / known['COMPARATOR_SOURCE']
    for name, pin in checked.items():
        if sha((offline / name).read_bytes()) != pin:
            refuse(f'the assembled {name} differs from its pin')
    if sha((bundle / known['ADDON_TEST']).read_bytes()) != known['ADDON_SOURCE']['test']['sha256']:
        refuse('the assembled addon test differs from its pin')
    copier = (bundle / COPIER).read_bytes()
    if sha(copier) != known['COPIER_PIN']:
        refuse(f'{COPIER} is {sha(copier)}, not the pinned {known["COPIER_PIN"]}')
    listing = ''.join(f'{sha((bundle / CAMPAIGN / name).read_bytes())}  {name}\n' for name in CONTROLLER_FILES).encode()
    if sha(listing) != known['CONTROLLER_INVENTORY']:
        refuse(f'the bundle controller inventory is {sha(listing)}, not the {known["CONTROLLER_INVENTORY"]} the tool requires installed')
    present = {}
    for path in bundle.rglob('*'):
        info = path.lstat()
        if stat.S_ISREG(info.st_mode):
            present[str(path.relative_to(bundle))] = (sha(path.read_bytes()), bool(info.st_mode & 0o100))
        elif not stat.S_ISDIR(info.st_mode):
            refuse(f'unexpected entry in the bundle: {path}')
    if present != expected:
        differing = sorted(set(present) ^ set(expected)) + sorted(name for name in set(present) & set(expected) if present[name] != expected[name])
        refuse('the assembled tree differs from the commit and its helpers: ' + ', '.join(differing[:8]))
    return {'offlinePins': checked, 'copierPin': known['COPIER_PIN'], 'controllerInventory': known['CONTROLLER_INVENTORY'],
            'addonTest': {'path': known['ADDON_TEST'], 'sha256': known['ADDON_SOURCE']['test']['sha256']}, 'files': len(present)}


def verify_bundle(root, digest):
    """A transferred bundle, read only: exactly the tree the assembly reported (every path, type, mode and file sha256)."""
    found, entries = tree_digest(Path(root).absolute())
    if found != digest:
        refuse(f'{root} is not the assembled bundle: its tree is {found} ({entries} entries), not {digest}')
    print(json.dumps({'bundle': str(root), 'treeSha256': found, 'treeEntries': entries, 'verified': True}))


def print_pins(repo, comparator):
    source = 'ops/stats-backlog/offline-compare'
    for name in comparator_names(repo, comparator, source):
        key = 'COMPARATOR' if name == 'compare.mjs' else repr(name)
        print(f"    {key}: '{sha(blob(repo, comparator, f'{source}/{name}'))}',")


def assemble(repo, controller, tool_digest, comparator, addon_path, test_path, out):
    if not HEX.fullmatch(tool_digest or ''):
        refuse('--tool-sha256 must be the reviewed sha256 of the bundle tool')
    out = Path(out).absolute()
    trusted_parent(out.parent)
    if out.exists() or out.is_symlink():
        refuse(f'{out} exists; give a new directory')
    import tempfile
    partial = Path(tempfile.mkdtemp(prefix=f'.{out.name}.partial-', dir=out.parent))  # created exclusively by this run
    created = os.lstat(partial)
    try:
        entries = tree(repo, controller)
        files = blobs(repo, entries)
        tool_source = files.get(TOOL)
        if tool_source is None or len(tool_source) > TOOL_LIMIT:
            refuse(f'{TOOL} is not in the controller commit')
        if sha(tool_source) != tool_digest:
            refuse(f"the controller commit's tool is {sha(tool_source)}, not the reviewed {tool_digest}")
        known = tool_constants(tool_source.decode())
        for name in (COPIER, *(f'{CAMPAIGN}/{name}' for name in CONTROLLER_FILES)):
            if name not in files:
                refuse(f'{name} is not a regular file of the controller commit')
        source, suite_dir = known['COMPARATOR_SOURCE'], str(Path(known['ADDON_TEST']).parent)
        if any(path.startswith(source + '/') or path.startswith(suite_dir + '/') for path in files):
            refuse(f'the controller commit already holds {source} or {suite_dir}; the helpers come from their sources only')
        comparator_entries = tree(repo, comparator)
        names = comparator_names(repo, comparator, source, comparator_entries)
        helpers = {name: blob(repo, comparator, f'{source}/{name}', comparator_entries) for name in names}
        helper_modes = {name: blob_mode(comparator_entries, f'{source}/{name}') for name in names}
        data = addon(addon_path, known['ADDON_SOURCE']['bytes'])
        suite = addon_test(test_path, known['ADDON_SOURCE']['test']['sha256'])
        modes = {path: mode for path, mode, _ in entries}
        for path, content in files.items():
            place(partial / path, content, 0o755 if modes[path] == '100755' else 0o644)
        for name, content in helpers.items():
            place(partial / source / name, content, 0o755 if helper_modes[name] == '100755' else 0o644)  # the comparator's own modes
        place(partial / source / known['ADDON'], data)
        place(partial / known['ADDON_TEST'], suite)
        expected = {path: (sha(content), modes[path] == '100755') for path, content in files.items()}
        expected.update({f'{source}/{name}': (sha(content), helper_modes[name] == '100755') for name, content in helpers.items()})
        expected[f'{source}/{known["ADDON"]}'] = (sha(data), False)
        expected[known['ADDON_TEST']] = (sha(suite), False)
        result = verify(partial, known, helpers, data, expected)
        seal(partial)
        result['treeSha256'], result['treeEntries'] = tree_digest(partial)
        try:
            rename_noreplace(partial, out)  # never replaces anything that appeared meanwhile
        except FileExistsError:
            refuse(f'{out} appeared while the bundle was assembled; nothing was replaced')
    except BaseException:
        with contextlib.suppress(OSError):
            now = os.lstat(partial)
            if (now.st_dev, now.st_ino) == (created.st_dev, created.st_ino):
                shutil.rmtree(partial)  # only the directory this run created
        raise
    result.update(bundle=str(out), controllerCommit=controller, comparatorCommit=comparator, addonBuild=known['ADDON_SOURCE'],
                  rootOwned=os.geteuid() == 0, tool=tool_digest)
    print(json.dumps(result, indent=1, sort_keys=True))
    print(f'{tool_digest}  {out / TOOL}')
    return result


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--repo')
    parser.add_argument('--verify-bundle')
    parser.add_argument('--tree-sha256')
    parser.add_argument('--controller')
    parser.add_argument('--tool-sha256')
    parser.add_argument('--comparator')
    parser.add_argument('--addon')
    parser.add_argument('--addon-test')
    parser.add_argument('--out')
    parser.add_argument('--print-pins', action='store_true')
    args = parser.parse_args(argv)
    if args.verify_bundle:
        if not HEX.fullmatch(args.tree_sha256 or ''):
            refuse('--verify-bundle needs the assembly\'s --tree-sha256')
        return verify_bundle(args.verify_bundle, args.tree_sha256)
    if not (args.repo and args.comparator):
        refuse('--repo and --comparator are required')
    repo = Path(args.repo).absolute()
    comparator = commit(repo, args.comparator, 'comparator')
    if args.print_pins:
        return print_pins(repo, comparator)
    if not (args.controller and args.out and args.addon and args.addon_test and args.tool_sha256):
        refuse('--controller, --tool-sha256, --addon, --addon-test and --out are required to assemble a bundle')
    os.umask(0o022)
    return assemble(repo, commit(repo, args.controller, 'controller'), args.tool_sha256, comparator, args.addon, args.addon_test, args.out)


if __name__ == '__main__':
    main()
