# Pi archive gateway: wait before starting

Installed on Pi on 23 December 2026 at 18:54 JST. No service was restarted for it.

## Why

`pi-stats-canonical-gateway.service` exits when it cannot verify the archive, and systemd restarts it after 10 seconds. Each restart also restarts `pi-canonical-stats-live.service`, which requires it and is allowed three starts in 30 minutes. On 23 December the archive was unreachable for about five minutes. The writer used its three starts in one minute and stayed down until an operator started it, so `/graphql` returned 502 for 31 minutes.

## What it does

The drop-in `20-wait-for-archive.conf` runs `main.mjs` before the gateway starts. It uses the gateway's own router checks and waits until they pass three times in a row, about 10 seconds when the archive is healthy.

- An outage of any length now costs the writer one start. The writer starts again by itself once the archive is back.
- Any failure keeps the gateway closed, including a genesis, checkpoint or recovery-branch mismatch. It serves nothing while it waits.
- If the archive keeps dropping, starts are paced to two in 31 minutes. That leaves one of the writer's three for an operator or the campaign controller.
- Start times are kept in `/run/pi-stats-canonical-gateway/releases.json` and cleared at boot.

`/graphql` still returns 502 while the archive is unreachable. A writer that stops for its own reasons, such as an unpinned runtime upgrade, still needs a person.

## Files on Pi

- `/srv/services/pi-stats-recovery-20261107/ops/gateway/wait-1223/`, with `files.sha256`
- `/etc/systemd/system/pi-stats-canonical-gateway.service.d/20-wait-for-archive.conf`

The writer's unit and drop-ins are unchanged. The campaign controller rejects any it does not know.

## Checks

- `node --test wait.test.mjs`: 7 tests, passed locally and on Pi with its Node 24.
- `rehearse.sh old` and `rehearse.sh new`: dummy units in a private user-level systemd on Pi (257). The old setup ended in `start-limit-hit` and stayed down. The new one started the writer once after the outage.
- The real step ran as `pi-indexer` in the gateway's sandbox. It passed in 10 seconds against the real archive. With its network blocked it kept waiting and stopped at once on request.
- After installation both services kept their processes, and the campaign controller accepted the host.

The production gateway has not restarted since, so the step has not yet run in a real outage.

## Operating it

See why the gateway is waiting:

    sudo journalctl -u pi-stats-canonical-gateway.service -n 20

Skip pacing for one start, after confirming the archive is stable, by deleting `/run/pi-stats-canonical-gateway/releases.json`.

To roll back, hold the campaign controller lock, delete the drop-in and run `systemctl daemon-reload`. No restart is needed.
