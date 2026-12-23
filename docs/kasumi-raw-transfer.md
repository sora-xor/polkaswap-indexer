# Copying a RocksDB index into Kasumi

RocksDB was removed from the indexer after `3ed713b`. Its exporter,
`scripts/transfer-kasumi-source.mjs`, is no longer in this tree because it needs
`@harperfast/rocksdb-js`. Run it from a pre-removal release that has that
package installed: take the script with
`git show 3ed713b:scripts/transfer-kasumi-source.mjs` and place it in a new
directory whose `node_modules` is the RocksDB release's (for example a symlink
to the release that serves the database). Below, `$exporter` is that copy.
[`kasumi-read-only-hold.md`](kasumi-read-only-hold.md) applies this to the
read-only hold.

Use the service owner for every database command. The source must be a
consistent, immutable snapshot of the live, admitted RocksDB index. The native
indexer stores its physical key/value pairs in the default column family.
Confirm the source's latest `OPTIONS-*` contains exactly one
`[CFOptions "default"]` section. Keep the source, snapshot and new target on
separate paths. Keep the snapshot and original writer available for rollback.

To take a Rocks checkpoint from a stopped writer, run the deployed Node
runtime with the installed RocksDB package. The checkpoint destination must
not exist. This command acquires the native RocksDB writer lock and creates
a normal self-contained checkpoint with a flushed memtable. On the same file
system its SST files may share disk blocks with the live database. Record the
snapshot's canonical chain checkpoint, original database path and original
release, then resume the original writer if the migration uses shadow catch-up.

```sh
node "$exporter" snapshot "$rocks_source" "$rocks_checkpoint"
```

Build `kasumi-live-transfer` from the exact Kasumi master source used for the
deployed addon. Pipe raw sorted bytes directly into the native importer,
retaining the two independent receipts and the shell pipeline status. The
destination must not exist. The process creates it privately, and will not
overwrite anything. Production key and value limits are 4 KiB and 32 MiB.
Any conversion error or size violation makes the pipeline fail.

```bash
set -euo pipefail
umask 077
node "$exporter" export "$rocks_checkpoint" 2>"$export_log" |
  "$transfer_binary" import "$kasumi_destination" >"$import_receipt" 2>"$import_log"
```

The exporter hashes the complete physical key/value stream with SHA-256.
Each key and value is prefixed with its own four-byte, big-endian length.
The importer validates strict key order, size limits, source count, total
logical bytes, the final digest, and EOF before publishing its base. It
reopens the finished database under the native lock and checks the entire
ordered digest, count, and distributed point and descending range probes.
The last exporter log line and importer receipt must agree on `rows`,
`logical_bytes` and `state_sha256`. Re-check the destination with the read-only
reader and compare its `rows`, `logical_bytes`, `state_sha256` and
`kasumi_sequence` with the import receipt:

```sh
"$transfer_binary" export-read-only "$kasumi_destination" > /dev/null
```

Do not use `"$transfer_binary" verify` on a copy that must stay byte-for-byte
unchanged: it opens the writer, which can recover a torn WAL tail.

Sequence 1 is Kasumi's first physical commit. The independently encoded chain
checkpoint and all original repository metadata are ordinary preserved rows.
The base is one immutable file. Normal indexing writes younger tiers. An
explicit full Kasumi checkpoint may need temporary space and I/O to rewrite
the base. The live and rollback database directories remain separate during
conversion. Check the imported admission, canonical chain checkpoint and public
API via the normal cutover procedure before promoting the candidate.

## Pi production cutover on 9 November 2026

Pi switched its canonical Stats and history service on port 4039 to Kasumi
master `e450e47e` with indexer code `4f2fdb7`. The database is
`/srv/services/pi-stats-recovery-20261107/kasumi-20261109/data/live`.
The sibling `rollout` directory holds both source bundles, the release and
transfer proofs, the public acceptance receipts, and the root-owned
`cutover.py rollback` helper. The original RocksDB writer data remains at
`/srv/services/pi-stats-recovery-20261107/data/candidate`.

All 111,151,194 source rows reproduced the same SHA-256 after two reopen scans.
The enabled writer advanced to block 28,295,858 during public verification.
The public Stats page passed the daily, monthly and annual WebKit checks.
The root-owned `rollout/public-verification.json` SHA-256 is
`08cce125997a84c88199c4795288a687c686cc13ad3f4d491308cd003d97c8b2`.
