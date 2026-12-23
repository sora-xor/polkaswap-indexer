#!/bin/bash
# Disposable VM only: the offline-comparison and rollback rehearsal on the replica vm_offline.py re-verifies in place.
set -euo pipefail
SRC="$1"
[ "$(hostname)" = lima-pi-backlog-rehearsal ] && [ -x /usr/local/bin/lima-guestagent ] || { echo 'refusing: not the disposable lima VM' >&2; exit 2; }
echo "== setup"
python3 -I -B "$SRC/vm_offline.py" "$SRC" setup
echo "== offline rehearsal"
python3 -I -B "$SRC/vm_offline.py" "$SRC" run
