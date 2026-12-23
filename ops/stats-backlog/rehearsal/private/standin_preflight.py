"""Disposable-VM stand-in for a host-only layer preflight (`<layer>/ops/preflight.py <pin> <mode> [campaign pin]`).

The real host-only scripts are not in the repository. This stand-in keeps only their database-mount contract, so the
private unit's rewritten preflights are executed by systemd in the private namespace: `production` requires the
permanent, unmounted database; `campaign-private <pin>` requires the database path to be the campaign stage's clone.
"""
import os
import sys
from pathlib import Path

BASE = Path('/srv/services/pi-stats-recovery-20261107')
DB = BASE / 'kasumi-20261109/data/live'
args = sys.argv[1:]
if len(args) == 2 and args[1] == 'production':
    ok = not os.path.ismount(DB)
elif len(args) == 3 and args[1] == 'campaign-private':
    ok = os.path.samestat(DB.stat(), (BASE / 'campaign-admission-v1/stages' / args[2] / 'canary/live').stat())
else:
    ok = False
print(f'stand-in preflight {sys.argv[0]} {" ".join(args)}: {"ok" if ok else "refused"}', flush=True)
sys.exit(0 if ok else 1)
