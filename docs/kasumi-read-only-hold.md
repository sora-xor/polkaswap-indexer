# Moving the read-only recovery hold to Kasumi

The canonical rollback hold (`pi-canonical-hold.service`, `pi-indexer`,
`127.0.0.1:4010`) still serves the RocksDB database
`/srv/services/pi/data/canonical` through the pre-removal release at
`/srv/services/pi/release`. Releases built after `3ed713b` cannot open RocksDB.
This procedure produces an exhaustively verified Kasumi copy and serves it
through Kasumi's `ReadOnlyLiveDatabase`. It never writes, moves or deletes the
RocksDB database; keep it until the operator retires it separately.

Nothing here has been run against production. Every path below is the one
recorded in `AGENTS.md`; check the effective unit (`systemctl cat`, including
every drop-in) and the live manifest before starting.

## The qualification driver

`ops/kasumi-hold/qualify.py` runs steps 3–10 below and a rollback proof on the
production host, without a cutover, and writes one receipt per claim into a new
root-owned evidence directory. [`kasumi-hold-qualification.md`](kasumi-hold-qualification.md)
lists its inputs, how they get onto the host, every check and every receipt.
In short, a `QUALIFIED` run proves:

- **conversion**: under a shared lock on RocksDB's `LOCK` file, which excludes
  the writer but not a restart of the live hold, the source inventory before and
  after the transfer equals the retained 499-file manifest; the exporter and
  importer agree on rows, logical bytes and `state_sha256`; the Kasumi sequence
  is recorded;
- **full-history digest equality**: a second, independent export reproduces the
  digest; `export-read-only` of the raw transfer agrees; every primary row and the
  `chainState`/`chainIdentity` documents hash identically in the raw transfer and
  the prepared serving clone, and only derived index rows and counters differ;
  the exhaustive audit passes at the sequence the new manifest pins;
- **recovery**: after SIGKILL the private Kasumi hold restarts at the same
  sequence with identical answers, and an interrupted transfer publishes nothing
  and can be rerun from scratch;
- **rollback of the old hold**: 127.0.0.1:4010 kept its PID, unit, database
  inventory and answers throughout; a second instance of the old release, started
  from the live unit's directives on another loopback port, opens the untouched
  RocksDB database read-only and answers identically; the rollback commands are
  written out as a fail-fast script.

The live hold itself is asked only a light suite (health and
`indexerCapabilities`, answered without a scan); the full suite runs against that
second instance of the old release, which must first answer the light suite
exactly like the live hold, and the Kasumi hold is compared with it.

Its private holds are transient units with every directive of the live unit
(user, sandboxing, memory and task limits, environment, the `verify_database.py`
`ExecStartPre` within the unit's 300-second start deadline, and the unit's
conditions), on ports 4011 and 4012. The Kasumi hold differs from the live unit
only by the proposed cutover drop-in, the port, no automatic restart, a kept exit
status and low scheduling priority. The driver pins the live unit text and the
live manifest's SHA-256 and refuses to run if either differs. Only a qualified
run writes the cutover and rollback instructions.

It leaves the cutover (step 11) and the rollback (step 12) to the operator as
proposed texts, and it deletes no database. Deleting
`/srv/services/pi/data/canonical` or any other RocksDB directory needs a
separate, explicit yes for each directory, and a unit change first, because the
hold unit's condition and `ExecStartPre` name the RocksDB database. The driver has
been rehearsed on macOS only.

## Nothing changes before a deliberate cutover

This branch changes code, documentation and the ops sources in the repository
only. CI builds and tests; no workflow deploys. Each Pi service runs from its own
fixed release directory and environment, so the RocksDB hold
(`/srv/services/pi/release`, `pi-canonical-hold.service`) and the Kasumi Stats
writer on port 4039 (its `kasumi-20261109/release` and drop-ins) keep running
their current code until an operator installs a new release and changes that
service's drop-in. The root-installed host guard, storage preflight and launchers
change only when they are reinstalled. Nothing here writes, moves or deletes
`/srv/services/pi/data/canonical`, the Kasumi `data/live` database or the retained
RocksDB `data/candidate`.

A release built from this branch refuses some misconfigurations at startup
without changing data: `STORAGE_ENGINE=rocksdb` (the current hold's setting), a
writer without an existing `KASUMI_PATH`, and a `schemaVersion: 1` hold manifest.
That is not a guarantee against every accidental start. Started with the Stats
writer's valid environment after the current writer stops, it opens `data/live`
writable and serves it. That is a cutover; schedule it as one. For the Stats
writer the on-disk format, metric names, `ROCKSDB_*` setting aliases and
transfer-receipt admission are unchanged, and `KASUMI_NATIVE_MODULE` (which the
deployed unit sets) is now validated as an absolute path.

Retained RocksDB units need an explicit `STORAGE_ENGINE=rocksdb` in their
environment only if the new `ops/host-storage-guard.py` is installed to watch
them; the guard installed today is unaffected.

## What the new hold does

`serve-recovery-hold.js` accepts a `schemaVersion: 2` manifest with
`kasumiPath`, a mandatory `kasumiSequence` (decimal string), the existing
`checkpoint` and `observedFinalizedBlock`, and optional `dataStatus`; any other
field is refused. It requires `STORAGE_ENGINE=kasumi`, the same `KASUMI_PATH`
and an addon that exports `ReadOnlyLiveDatabase`. The handle opens every file
read-only, creates no lock file, and holds a shared `flock` on the directory:
Kasumi refuses a writer while the hold runs, and the hold refuses to start while
a writer holds the directory. It replays the WAL no further than
`kasumiSequence` and refuses to start if the exposed sequence differs.
`prepare()` in read-only mode requires the format marker and complete
swap-asset and burn-owner indexes, and the stored `chainState` must equal the
manifest checkpoint. It trusts the index completion markers; the exhaustive
index validation is the audit in step 8, bound to the same sequence.

The hold ignores `KASUMI_DURABILITY` and `KASUMI_WAL_RECOVERY`: a read-only
handle never commits, synchronizes or truncates a WAL, and it refuses a WAL
with an invalid frame whatever the environment says. The writers in step 7 are
offline commands and commit durably one commit at a time. Only
`KASUMI_READ_CACHE_BYTES` applies to the hold; it changes read latency and
memory, never results. Leave it unset on the production hold until a released
`kasumi-live-node` bounds the cache by its budget: the first unreleased build
measured on 28 November 2026 (addon `9f6ed075…`) can exceed it with large rows,
and the hold runs under a 6 GiB memory limit (`MemoryMax=6G`).

## Steps

Run every database command as `pi-indexer` with `umask 077`, except the lock
wrapper in step 4 which needs write access to the source's `LOCK` file (it
writes nothing). `$T` is a new owner-only work directory on the filesystem that
will hold the Kasumi databases.

1. **Build the binaries from one Kasumi commit that includes
   `ReadOnlyLiveDatabase`** (branch `claude/live-node-read-only-20261127`,
   commit `290665f8` or its merge into master): the Linux `kasumi-live-node`
   addon (`cargo build --locked --release -p kasumi-live-node`, copy
   `libkasumi_live_node.so` to `kasumi_live_node.node`) and
   `kasumi-live-transfer` (`cargo build --locked --release -p kasumi-frozen-run
   --bin kasumi-live-transfer`). Record both SHA-256 digests and the commit.
   Run `crates/kasumi-live-node/tests/live.mjs` against the addon on the host.
2. **Build the indexer release from this branch** in a new release directory
   (`yarn install --immutable && yarn build`), and run
   `KASUMI_NATIVE_MODULE=<addon> yarn vitest run tests/kasumi-storage.spec.ts
   tests/kasumi-compat.spec.ts tests/kasumi-copy.spec.ts` there so the native
   cases execute on Linux (set `KASUMI_COMPAT_DIRECTORIES` to a copy of the
   generator's physical `db-none`/`db-brotli` directories to include them).
3. **Prepare the exporter.** `git show 3ed713b:scripts/transfer-kasumi-source.mjs
   > $T/exporter/transfer-kasumi-source.mjs`, then
   `ln -s /srv/services/pi/release/node_modules $T/exporter/node_modules`.
   Confirm it resolves `@harperfast/rocksdb-js` 2.4.0 and that the source's
   newest `OPTIONS-*` has exactly one `[CFOptions "default"]` section.
4. **Lock and identify the source.** RocksDB's writer lock is a POSIX `fcntl`
   lock on `/srv/services/pi/data/canonical/LOCK`; read-only opens (the current
   hold and the exporter) do not take it. Run steps 4–6 under a wrapper that
   holds it, for example
   `python3 -c 'import fcntl,os,subprocess,sys; fd=os.open(sys.argv[1], os.O_RDWR); fcntl.lockf(fd, fcntl.LOCK_EX | fcntl.LOCK_NB); sys.exit(subprocess.call(sys.argv[2:]))' /srv/services/pi/data/canonical/LOCK bash $T/transfer.sh`,
   so no writer can open the source while it is pinned and scanned. If opening
   `LOCK` needs elevated rights, keep only the lock in the privileged parent and
   run the child as the service account, for example
   `subprocess.call(['runuser', '-u', 'pi-indexer', '--', *sys.argv[2:]])` (which
   runs `bash $T/transfer.sh` from the invocation above),
   so the transfer and its outputs belong to `pi-indexer`. Inside the
   lock, record the complete file inventory (name, type, size, inode, mtime,
   SHA-256) and require it to equal the retained 499-file manifest
   (18,786,660,488 logical bytes, manifest SHA-256
   `987715ca7ca04e77f4dd78d87aacf70a5c762d745e293f953deb5cbadb9ac8c6`) in that
   manifest's format. A mismatch stops the procedure: two later scans could
   otherwise agree on the wrong database.
   The driver takes the lock shared instead (`LOCK_SH` on a read-only
   descriptor): it still excludes RocksDB's writer, which locks exclusively, and
   right after taking it the driver runs the live unit's `ExecStartPre`
   verification as the unit would, to prove that the lock does not block a
   restart of the live hold (if it does, the lock is released at once).
5. **Transfer** (inside the lock). The destination must not exist:

   ```bash
   set -euo pipefail
   umask 077
   node $T/exporter/transfer-kasumi-source.mjs export /srv/services/pi/data/canonical \
       2>$T/export-1.log |
     $T/bin/kasumi-live-transfer import /srv/services/pi/data/canonical-kasumi-raw \
       >$T/import-receipt.json 2>$T/import.log
   ```

   The exporter opens RocksDB read-only and refuses rows above Kasumi's 4 KiB key
   / 32 MiB value limits. The importer checks order, limits, row count, logical
   bytes, the final SHA-256 and EOF before publishing, then reopens and re-checks
   the full digest with point and reverse probes. The last `export-1.log` line
   and `import-receipt.json` must agree on `rows`, `logical_bytes` and
   `state_sha256`; record `kasumi_sequence`. Before starting, check free space:
   the destination needs about the logical bytes after LZ4, the serving clone
   (step 7) the same again plus index preparation, and the 75 GiB host reserve
   must remain. Measure rather than assume: the RocksDB file size is not a bound.
6. **Verify independently** (the export inside the lock).
   - Run the exporter a second time with its stream sent to `/dev/null`; its last
     log line must report the same `rows`, `logical_bytes` and `state_sha256`.
   - Re-record the source inventory; it must equal step 4's. Release the lock.
   - `kasumi-live-transfer export-read-only /srv/services/pi/data/canonical-kasumi-raw > /dev/null`
     must report `"read_only":true` and the same `rows`, `logical_bytes`,
     `state_sha256` and `kasumi_sequence` as `import-receipt.json`. Do not use
     `kasumi-live-transfer verify` here: it opens the writer, which may recover
     a WAL tail. The raw transfer is evidence and is never opened writable.
7. **Prepare a serving clone.** The retained database predates the current
   derived indexes (see `ovh-stats-initialization.md`), and the new release's
   read-only open refuses missing indexes rather than serve incomplete results.
   - `(set -C; KASUMI_NATIVE_MODULE=<addon> yarn storage:copy:kasumi backup
     /srv/services/pi/data/canonical-kasumi-raw /srv/services/pi/data/canonical-kasumi
     > $T/serving-copy.json)`.
   - Open the clone writable once with the new release so `prepare()` derives
     the swap-asset and burn-owner indexes, then close it:
     `STORAGE_ENGINE=kasumi KASUMI_PATH=/srv/services/pi/data/canonical-kasumi
     KASUMI_NATIVE_MODULE=<addon> node --input-type=module -e "const {readConfig}=await import('./dist/src/config.js');const {KasumiRepository}=await import('./dist/src/repository/kasumi.js');const r=new KasumiRepository(readConfig());await r.prepare();await r.close()"`.
   - Prove that preparation touched only derived rows: with two read-only
     handles, hash every primary-document row (`['d', …]`) and the
     `updatesStreams/chainState` and `chainIdentity` documents of the raw transfer
     and the clone; they must be identical. Only `['x', …]` index rows,
     `['m', 'indexCount', …]` counters and the index progress metadata may differ.
8. **Audit the serving clone, read-only, at a fixed sequence.**

   ```sh
   STORAGE_ENGINE=kasumi KASUMI_PATH=/srv/services/pi/data/canonical-kasumi \
   KASUMI_NATIVE_MODULE=<addon> KASUMI_AUDIT_SKIP_CHAIN=true \
     node dist/src/scripts/audit-kasumi.js > $T/audit.json
   ```

   The audit must pass its release gate (format, counts, exhaustive compact-index
   validation, swap-asset and burn-owner indexes). Record its `sequence`: that is
   the hold's `kasumiSequence`. Compare its document count with the Nov 1 audit
   (27,428,271 documents). Nothing may write the clone after this point.
9. **Write the new manifest** next to the old one, without editing it:
   `hold-manifest-kasumi.json` = the current manifest with `schemaVersion: 2`,
   `kasumiPath: "/srv/services/pi/data/canonical-kasumi"`, `kasumiSequence` set to
   the audited sequence, `rocksdbPath` removed, and `checkpoint`,
   `observedFinalizedBlock` and `dataStatus` unchanged. Make it root-owned and
   read-only for `pi-indexer`, and record its SHA-256.
10. **Rehearse privately.** Start the new release's hold as `pi-indexer` with
    `HOST=127.0.0.1`, an unused port (for example `PORT=4011`),
    `STORAGE_ENGINE=kasumi`, `KASUMI_PATH`, `KASUMI_NATIVE_MODULE` and the new
    manifest. Compare it with the running RocksDB hold on 127.0.0.1:4010 for
    `indexerCapabilities`, the checkpoint fields of `_health` (the health error
    timestamp is the process start and differs), the frontend queries in
    `tests/fixtures/stats-backlog/frontend-queries.json` and the fourteen
    statistics queries from the Nov 1 validation. Stop the rehearsal.
11. **Cut over.** Add a drop-in for `pi-canonical-hold.service` that switches only
    the release path, the environment above and the manifest path, keeping the
    user, `HOST=127.0.0.1`, port 4010 and sandboxing. The driver writes exactly
    this drop-in as `proposals/cutover-drop-in.conf` (`WorkingDirectory`,
    `STORAGE_ENGINE`, `KASUMI_PATH`, `KASUMI_NATIVE_MODULE`,
    `UnsetEnvironment=ROCKSDB_PATH`, `ExecStart`) and rehearsed the unit it gives. `systemctl daemon-reload`,
    inspect `systemctl cat` with every drop-in, restart, and check that the
    process on 127.0.0.1:4010 is the new release (`ps`/`lsof`). Validate the
    checkpoint fields and queries directly on 127.0.0.1:4010 first; the public
    endpoint is served by the Stats writer on 4039 and can be green while the
    hold is down, so check it separately (schema, health, a public POST and a
    CORS preflight from the Polkaswap origin).
12. **Rollback.** Remove the drop-in, reload systemd and restart: the previous
    release reopens the untouched RocksDB database read-only. The Kasumi copies
    are not needed by the old release and can stay in place. The driver writes
    the exact commands as the fail-fast script `proposals/rollback.sh`.

Keep `$T` (inventories, export and import logs, receipts, the copy receipt,
audit, manifest digests and comparison outputs) with the release evidence.
Deleting `/srv/services/pi/data/canonical` or the raw transfer is a separate,
explicit operator decision after the Kasumi hold has served long enough to be
trusted.
