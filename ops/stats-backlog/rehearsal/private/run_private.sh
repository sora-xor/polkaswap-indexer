#!/bin/bash
# Disposable VM only: lays the replica as run_rehearsal.sh does, brings it to §7 step 3 with rehearse.py (baseline,
# stage, controller upgrade), then runs the private rehearsal tool end to end with vm_driver.py.
set -euo pipefail
echo 'run_private.sh is superseded (26 November flow): use run_pi_state.sh' >&2; exit 2
SRC="$1"
[ "$(hostname)" = lima-pi-backlog-rehearsal ] && [ -x /usr/local/bin/lima-guestagent ] || { echo 'refusing: not the disposable lima VM' >&2; exit 2; }
PACKAGES=$(python3 -I -c 'import site; print(next(p for p in site.getsitepackages() if p.startswith("/usr/local/")))')
# Remove a previous private run first, so rehearse.py runs without the stand-in rule: stop its copier and unit
# before any of their files or the replica they use is removed.
systemctl thaw pi-stats-backlog-rehearsal.service 2>/dev/null || true
systemctl stop 'pi-stats-backlog-rehearsal*' pi-canonical-stats-live.service pi-canonical-hold.service 2>/dev/null || true
rm -rf /run/systemd/system/pi-stats-backlog-rehearsal.service /run/systemd/system/pi-stats-backlog-rehearsal.service.d \
  /run/pi-stats-backlog-rehearsal \
  /run/pi-rehearsal-standins "$PACKAGES/pi_rehearsal_standins.py" "$PACKAGES/pi-rehearsal-standins.pth" \
  /usr/local/lib/pi-rehearsal-standins /opt/node-v24.22.2-linux-x64 /etc/systemd/system/pi-canonical-hold.service \
  /etc/pi-rehearsal-standin-chain.json /root/private-rehearsal-bundle "$SRC/private-report"
systemctl daemon-reload
systemctl reset-failed 2>/dev/null || true
# The preamble of run_rehearsal.sh, plus the stand-in writer under /opt.
id pi-indexer >/dev/null 2>&1 || { groupadd --system pi-indexer; useradd --system -g pi-indexer -M -s /usr/sbin/nologin pi-indexer; }
rm -rf /srv/services/pi-stats-recovery-20261107 /etc/systemd/system/pi-canonical-stats-live.service.d "$SRC/rehearsal-report"
mkdir -p /srv/services /opt
cp -R "$SRC/replica/srv/." /srv/
cp -R "$SRC/replica/etc/." /etc/
cp -R "$SRC/replica/opt/." /opt/
chown -R root:root /srv/services /etc/systemd/system/pi-canonical-stats-live.service /etc/systemd/system/pi-canonical-stats-live.service.d \
  /etc/systemd/system/pi-campaign-prefix-* /etc/systemd/system/pi-canonical-hold.service /opt/node-v24.22.2-linux-x64
chmod -R u+rwX,go+rX,go-w /srv/services /etc/systemd/system/pi-canonical-stats-live.service.d /opt/node-v24.22.2-linux-x64
chmod 0755 /opt/node-v24.22.2-linux-x64/bin/node
STATE=/srv/services/pi-stats-recovery-20261107/campaign-admission-v1
chgrp pi-indexer "$STATE" "$STATE/release" "$STATE/stages" && chmod 0750 "$STATE" "$STATE/release" "$STATE/stages"
chmod 0600 "$STATE/controller.lock"
systemctl daemon-reload
for step in baseline stage upgrade; do
  echo "== $step"
  python3 -I -B "$SRC/rehearse.py" "$SRC" "$step"
done
echo "== setup"
python3 -I -B "$SRC/vm_driver.py" "$SRC" setup
echo "== private rehearsal"
python3 -I -B "$SRC/vm_driver.py" "$SRC" run
