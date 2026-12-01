#!/bin/bash
# Disposable VM only: lays the replica over /srv and /etc/systemd/system, then runs every rehearsal step as root.
set -euo pipefail
SRC="$1"
[ "$(hostname)" = lima-pi-backlog-rehearsal ] && [ -x /usr/local/bin/lima-guestagent ] || { echo 'refusing: not the disposable lima VM' >&2; exit 2; }
id pi-indexer >/dev/null 2>&1 || { groupadd --system pi-indexer; useradd --system -g pi-indexer -M -s /usr/sbin/nologin pi-indexer; }
rm -rf /srv/services/pi-stats-recovery-20261107 /etc/systemd/system/pi-canonical-stats-live.service.d "$SRC/rehearsal-report"
mkdir -p /srv/services
cp -R "$SRC/replica/srv/." /srv/
cp -R "$SRC/replica/etc/." /etc/
chown -R root:root /srv/services /etc/systemd/system/pi-canonical-stats-live.service /etc/systemd/system/pi-canonical-stats-live.service.d \
  /etc/systemd/system/pi-campaign-prefix-*
chmod -R u+rwX,go+rX,go-w /srv/services /etc/systemd/system/pi-canonical-stats-live.service.d
STATE=/srv/services/pi-stats-recovery-20261107/campaign-admission-v1
chgrp pi-indexer "$STATE" "$STATE/release" "$STATE/stages" && chmod 0750 "$STATE" "$STATE/release" "$STATE/stages"
chmod 0600 "$STATE/controller.lock"
systemctl daemon-reload
for step in baseline stage upgrade activate rollback_layer rollback_controller; do
  echo "== $step"
  python3 -I -B "$SRC/rehearse.py" "$SRC" "$step"
done
