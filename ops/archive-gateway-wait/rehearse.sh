#!/bin/bash
# Rehearse gateway/writer restart coupling with dummy units in a private user-level systemd. Touches no system unit.
set -u; MODE=$1; P=ps-heal-$MODE; U=$XDG_RUNTIME_DIR/systemd/user; T=$(mktemp -d /tmp/ps-heal-$MODE.XXXXXX); mkdir -p $U
trap 'systemctl --user stop $P-writer $P-gateway 2>/dev/null; systemctl --user reset-failed "$P-*" 2>/dev/null; rm -f $U/$P-gateway.service $U/$P-writer.service; systemctl --user daemon-reload; rm -rf $T' EXIT
cat > $T/gw.sh <<G
#!/bin/bash
# Like server.mjs: verify once, serve, recheck, exit 1 on failure.
sleep 0.3; [ -e $T/up ] || { echo "verify failed"; exit 1; }
while sleep 0.5; do [ -e $T/up ] || { echo "recheck failed"; exit 1; }; done
G
cat > $T/pre.sh <<G
#!/bin/bash
until [ -e $T/up ]; do sleep 0.5; done
G
chmod +x $T/*.sh
{ printf '[Service]\nType=simple\nRestart=on-failure\nRestartSec=1\n'; [ $MODE = new ] && printf "ExecStartPre=$T/pre.sh\nTimeoutStartSec=infinity\n"; printf "ExecStart=$T/gw.sh\n"; } > $U/$P-gateway.service
printf "[Unit]\nRequires=$P-gateway.service\nAfter=$P-gateway.service\nStartLimitIntervalSec=1800\nStartLimitBurst=3\n[Service]\nType=simple\nRestart=on-failure\nRestartSec=1\nExecStartPre=/bin/sh -c 'echo start >> $T/starts'\nExecStart=/bin/sleep 1000\n" > $U/$P-writer.service
systemctl --user daemon-reload; touch $T/up; systemctl --user start $P-writer
st(){ echo "$1 gateway=$(systemctl --user is-active $P-gateway) writer=$(systemctl --user is-active $P-writer) result=$(systemctl --user show $P-writer -p Result --value) writer-starts=$(wc -l < $T/starts) gateway-restarts=$(systemctl --user show $P-gateway -p NRestarts --value)"; }
sleep 1; st "[$MODE] healthy      "
rm $T/up; sleep 14; st "[$MODE] in outage    "
touch $T/up; sleep 5; st "[$MODE] archive back "
