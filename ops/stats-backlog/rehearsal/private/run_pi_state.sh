#!/bin/bash
# Disposable VM only (28 November): lay Pi's recorded state over the replica, stage afresh as Pi did, then in order
# (a) the stage rerun (verify only), (b) activation of zz-116 and the layer rollback, (c) the controller rollback and
# the re-upgrade, and (d) the whole private rehearsal with the reviewed allowance. Each step's report is kept under
# $SRC/rehearsal-report, $SRC/pi-state-report and $SRC/offline-report.
set -euo pipefail
SRC="$1"
# Every report of this sequence carries this run's id (and its preparation's digest); the summary refuses a mix.
PI_STATE_RUN="$(cat /proc/sys/kernel/random/uuid)"
export PI_STATE_RUN
echo "run $PI_STATE_RUN"
[ "$(hostname)" = lima-pi-backlog-rehearsal ] && [ -x /usr/local/bin/lima-guestagent ] || { echo 'refusing: not the disposable lima VM' >&2; exit 2; }
echo "== lay"
python3 -I -B "$SRC/vm_pi_state.py" "$SRC" lay
for step in baseline stage stage_rerun; do
  echo "== $step"
  python3 -I -B "$SRC/rehearse.py" "$SRC" "$step"
done
echo "== nine"
python3 -I -B "$SRC/vm_pi_state.py" "$SRC" nine
echo "== activate"
python3 -I -B "$SRC/rehearse.py" "$SRC" activate
echo "== nine_activated"
python3 -I -B "$SRC/vm_pi_state.py" "$SRC" nine_activated
for step in rollback_layer rollback_controller reupgrade; do
  echo "== $step"
  python3 -I -B "$SRC/rehearse.py" "$SRC" "$step"
done
echo "== setup"
python3 -I -B "$SRC/vm_offline.py" "$SRC" setup
echo "== offline rehearsal"
python3 -I -B "$SRC/vm_offline.py" "$SRC" run
