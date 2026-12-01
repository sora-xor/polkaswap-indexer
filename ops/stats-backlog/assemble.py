"""Assemble the Stats backlog stage from the bridge-history stage and a clean writer build, and print every pin.

The stage is the admitted bridge-history runtime with exactly two rebuilt modules and one launcher assignment.
Rerun this after any writer change, then copy the printed pins into BACKLOG_STAGE_PINS in ops/campaign-prefix/host.py.
"""
import argparse
import hashlib
import json
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
BASE = '/srv/services/pi-stats-recovery-20261107'
PARENT = BASE + '/bridge-history-20261120'
STAGE = BASE + '/stats-backlog-20261125'
PARENT_DROP, PARENT_CHECKS = 'zz-115-bridge-history.conf', 'bridge.sha256'
DROP, CHECKS = 'zz-116-stats-backlog.conf', 'backlog.sha256'
MODULES = ('dist/src/config.js', 'dist/src/worker/chain.js')
THRESHOLD = 'CHAIN_STATS_BACKLOG_THRESHOLD_BLOCKS=64'
NODE = '/opt/node-v24.22.2-linux-x64/bin/node'
SCHEMA = 'pi-stats-backlog-runtime-v1'
# The deployed bridge-history source, and that source plus the Stats backlog drain, the deployed formatting patch
# and the reviewed publication fix.
SOURCE_BASE = '8e0f3d9a5f35751a9da4164196d201bd2aad4299'
SOURCE_COMMIT = 'dd90c456d22748e7296bfdce9c02b14d19fd4983'
FORMAT_PATCH = 'indexer-release-source-format.patch'
DEPENDENCIES = ('package.json', 'yarn.lock')
# Everything the writer build reads besides its locked dependencies.
SOURCE_PATHS = ('src', 'package.json', 'yarn.lock', 'tsconfig.json', 'scripts/copy-runtime.mjs')


def require(condition, message):
    if not condition:
        raise ValueError(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def launcher(parent_conf):
    """The bridge drop-in with its checksum list and code directory moved and one assignment before node."""
    lines = parent_conf.split('\n')
    require(len(lines) == 5 and lines[0] == '[Service]' and lines[2] == 'ExecStart=' and lines[4] == '' and
            lines[1] == f'ExecStartPre=/usr/bin/sha256sum --strict --status -c {PARENT}/ops/{PARENT_CHECKS}' and
            lines[3].startswith('ExecStart=/usr/bin/env '), 'unexpected bridge drop-in')
    tokens = lines[3].split(' ')
    moved = {f'--chdir={PARENT}/release': f'--chdir={STAGE}/release',
             f'{PARENT}/release/dist/src/combined.js': f'{STAGE}/release/dist/src/combined.js'}
    require(all(tokens.count(token) == 1 for token in (*moved, NODE)) and
            not any(token.startswith(THRESHOLD.split('=')[0] + '=') for token in tokens) and
            '' not in tokens, 'unexpected bridge launcher')
    tokens = [moved.get(token, token) for token in tokens]
    tokens.insert(tokens.index(NODE), THRESHOLD)
    return '\n'.join((lines[0], f'ExecStartPre=/usr/bin/sha256sum --strict --status -c {STAGE}/ops/{CHECKS}',
                      lines[2], ' '.join(tokens), ''))


def inventory(parent, parent_sha, overlay, source_base, source_commit, patch_sha):
    """The parent inventory with exactly the overlay entries replaced, in the parent's own serialization."""
    require(sorted(overlay) == sorted(MODULES) and set(overlay) <= set(parent['files']) and
            all(parent['files'][name] != pin for name, pin in overlay.items()), 'unexpected overlay')
    require(source_base == parent['sourceCommit'], 'source base is not the parent release')
    document = {'schema': SCHEMA, 'previousRuntimeSha256': parent_sha, 'databaseId': parent['databaseId'],
                'permanentInode': parent['permanentInode'], 'sourceBase': source_base, 'sourceCommit': source_commit,
                'formattingPatch': FORMAT_PATCH, 'formattingPatchSha256': patch_sha,
                'files': parent['files'] | overlay, 'overlay': dict(sorted(overlay.items()))}
    return (json.dumps(document, indent=2, sort_keys=True) + '\n').encode()


def checksums(runtime_sha, overlay):
    """What the drop-in's ExecStartPre checks on every start: the inventory and both replaced modules."""
    rows = [(runtime_sha, f'{STAGE}/ops/runtime.json'),
            *((overlay[name], f'{STAGE}/release/{name}') for name in sorted(overlay))]
    return ''.join(f'{pin}  {path}\n' for pin, path in rows).encode()


def compare(parent, dist):
    """Require a build whose runtime modules equal the parent inventory except for exactly the two modules."""
    require((dist / 'src').is_dir(), 'writer dist has no src directory')
    built = {path.relative_to(dist.parent).as_posix(): sha(path.read_bytes())
             for path in sorted((dist / 'src').rglob('*')) if path.is_file()}
    runtime = {name: pin for name, pin in parent['files'].items() if name.startswith('dist/src/')}
    require(set(built) == set(runtime), 'writer build adds or drops a runtime file: ' +
            str(sorted(set(built) ^ set(runtime))[:8]))
    changed = sorted(name for name in built if built[name] != runtime[name])
    require(changed == sorted(MODULES), 'writer build changes other runtime modules: ' + str(changed[:8]))
    for name in DEPENDENCIES:
        require(sha((dist.parent / name).read_bytes()) == parent['files'][name],
                'writer build changes the dependency selection: ' + name)
    return {name: built[name] for name in MODULES}, len(built)


def verify_source(writer, source_commit, repository=HERE):
    """The build's sources are byte for byte the labelled commit's, so the label cannot name another build."""
    git = lambda *args: subprocess.run(['git', '-C', str(repository), *args], capture_output=True, check=True).stdout
    names = [name.decode() for name in git('ls-tree', '--full-tree', '-r', '-z', '--name-only', source_commit, '--', *SOURCE_PATHS).split(b'\0') if name]
    require(any(name.startswith('src/') for name in names), 'source commit lists no writer sources')
    for name in names:
        path = writer / name
        require(path.is_file() and not path.is_symlink() and path.read_bytes() == git('cat-file', 'blob', f'{source_commit}:{name}'),
                f'writer source differs from {source_commit}: {name}')
    present = {path.relative_to(writer).as_posix() for path in (writer / 'src').rglob('*') if path.is_file() or path.is_symlink()}
    require(present <= set(names), f'writer sources hold files outside {source_commit}: {sorted(present - set(names))[:8]}')
    return len(names)


def assemble(bridge, dist, source_base=SOURCE_BASE, source_commit=SOURCE_COMMIT):
    """Return every staged file as bytes, keyed by its path below the stage."""
    verify_source(dist.parent, source_commit)
    raw = (bridge / 'ops/runtime.json').read_bytes()
    parent, parent_sha = json.loads(raw), sha(raw)
    listed = dict(reversed(line.split('  ', 1)) for line in (bridge / 'ops' / PARENT_CHECKS).read_text().splitlines())
    require(listed.get(f'{PARENT}/ops/runtime.json') == parent_sha and
            all(listed.get(f'{PARENT}/release/{name}') == pin for name, pin in parent['overlay'].items()),
            'bridge stage is not self-consistent')
    overlay, compared = compare(parent, dist)
    patch_sha = sha((bridge / 'evidence' / FORMAT_PATCH).read_bytes())
    runtime = inventory(parent, parent_sha, overlay, source_base, source_commit, patch_sha)
    parity = {'schema': 'pi-stats-backlog-build-parity-v1', 'sourceBase': source_base, 'sourceCommit': source_commit,
              'formattingPatch': FORMAT_PATCH, 'formattingPatchSha256': patch_sha,
              'parentRuntimeSha256': parent_sha, 'runtimeInventorySha256': sha(runtime),
              'comparedRuntimeFiles': compared, 'byteIdenticalToParent': compared - len(overlay),
              'dependencySelectionUnchanged': list(DEPENDENCIES),
              'inheritedEntriesNotRebuilt': len(parent['files']) - compared - len(DEPENDENCIES),
              'replacedModules': {name: {'parentSha256': parent['files'][name], 'sha256': overlay[name]}
                                  for name in sorted(overlay)}}
    return {
        'ops/runtime.json': runtime,
        'ops/' + CHECKS: checksums(sha(runtime), overlay),
        'ops/' + DROP: launcher((bridge / 'ops' / PARENT_DROP).read_text()).encode(),
        'evidence/build-parity.json': (json.dumps(parity, indent=2, sort_keys=True) + '\n').encode(),
        **{'overlay/' + name: (dist.parent / name).read_bytes() for name in MODULES},
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--writer-dist', type=Path, required=True,
                        help='dist directory of a clean writer build; package.json and yarn.lock are read beside it')
    parser.add_argument('--bridge-stage', type=Path, default=HERE.parent / 'bridge-history/stage')
    parser.add_argument('--output', type=Path, default=HERE / 'stage')
    parser.add_argument('--source-base', default=SOURCE_BASE)
    parser.add_argument('--source-commit', default=SOURCE_COMMIT)
    parser.add_argument('--check', action='store_true', help='compare the existing stage instead of writing it')
    args = parser.parse_args(argv)
    files = assemble(args.bridge_stage.resolve(), args.writer_dist.resolve(), args.source_base, args.source_commit)
    stale = []
    for name, data in files.items():
        path = args.output / name
        if args.check:
            if not path.is_file() or path.read_bytes() != data:
                stale.append(name)
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
    print(json.dumps({'stage': str(args.output), 'hostStage': STAGE, 'checked': args.check, 'stale': stale,
                      'sha256': {name: sha(data) for name, data in sorted(files.items())}}, indent=2))
    return 1 if stale else 0


if __name__ == '__main__':
    sys.exit(main())
