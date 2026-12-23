# OVH private statistics preparation

> Historical record. `initialize-ovh-stats-recovery` and `audit-ovh-stats-recovery` opened RocksDB candidates and were removed
> with RocksDB after `3ed713b`; `git show 3ed713b` retains the commands described
> here. The databases they initialized are unchanged.

The SORA Nexus statistics candidate at
`/srv/services/pi-stats-recovery-20261107/data/candidate` is an independent
ordinary copy of `/srv/services/pi/data/canonical`. The latter remains the
active read-only public API and rollback database. These commands initialize
no production database, start no worker or server, and certify no entitlements.
Existing MOF2 and Darwin Pi initializer restrictions are unchanged.

The root executor must hold the source's POSIX writer lock while copying and
qualifying it, retain the active read-only service identity, and reject any
source file byte or metadata change. Every target file must be created
exclusively, hashed, and checked for independent inodes and link count one.
The exact retained source is 499 files, 18,786,660,488 logical bytes, manifest
SHA-256 `987715ca7ca04e77f4dd78d87aacf70a5c762d745e293f953deb5cbadb9ac8c6`.
The copy receipt schema is defined by `OvhStatsCopyReceipt`; the
`expectedOvhStatsCopyReceipt` function is a validation template, not evidence
that a copy has run.

Preparation keeps three distinct claims:

1. Original exhaustive native validation is inherited only through the exact
   immutable source bytes and original native audit pin. A raw native
   **read-only** before scan runs on the actual OVH clone, hashes every original
   normalized document, and must match all 27,428,271 records, collection counts,
   and the retained exchange/calendar repair marker. It does not run writable
   `prepare` or claim current derived indexes already exist.
2. The private initializer verifies the complete source and clone hashes again,
   allows normal writable preparation of derived indexes, verifies the exact
   checkpoint and absence of prior recovery classification, and atomically
   writes only admission, cursor and pending reconciliation rows. It emits its
   receipt only after the native writer closes successfully.
3. A separate read-only after scan proves the complete original normalized
   digest unchanged, binds all three seed payloads (including their generated
   reconciliation UUID) to the actual initializer receipt, and exhaustively
   validates current native indexes. The root executor must also compare
   complete clone file manifests before and after this read-only audit, retain
   the child's exit status, and prove all database holders drained.

All evidence lives in the fixed `evidence` directory beneath the candidate
root. Both directories and files must be root-owned, not group/world-writable,
and not symlinked. Original `database-files.json` and `source-native.json` retain
their exact raw encodings. New JSON proofs use compact `JSON.stringify` encoding
without a newline, duplicate keys or alternate numeric forms.

The root executor launches each child directly after dropping real/effective
UID/GID to `995:987`. Each phase has `<phase>-parent.json` and
`<phase>-request.json`, where phase is `before`, `initializer`, or `after`.
`ovhStatsOperationRequest` defines the exact request, binding command-line
admission/initializer pins. `OvhParentBinding` binds that request to the root
parent PID, kernel birth tick and exact argv hash. Every phase rechecks its
original parent, finite deadline, at least 100 GiB free reserve and at least
1 GiB drain headroom. Signals and failed guards cooperatively close the native
handle; no success receipt is emitted after interruption or a failed drain.

With `STORAGE_ENGINE=rocksdb`, `ROCKSDB_PATH` set to the exact candidate, and
`ROCKSDB_DOCUMENT_COMPRESSION=none`, run the following via that owned executor:

```sh
node dist/src/scripts/audit-ovh-stats-recovery.js before PARENT_SHA --audit-private-ovh-stats-copy
node dist/src/scripts/initialize-ovh-stats-recovery.js ADMISSION_SHA PARENT_SHA --apply-private-ovh-stats-copy
node dist/src/scripts/audit-ovh-stats-recovery.js after PARENT_SHA ADMISSION_SHA INITIALIZER_SHA --audit-private-ovh-stats-copy
```

Root captures successful stdout respectively as `normalized-before.json`,
`initializer-output.json` and `normalized-after.json`. Before initialization,
root creates `qualification.json` using `ovhStatsQualificationDocument` to bind
the actual `source-copy.json` and `normalized-before.json` byte hashes, then
creates the explicitly reviewed `stats-admission.json` with the authentic
finalized recovery policy. The admission keeps the original source file/native
audit pins and the new qualification receipt pin. No initializer is rerun on
an already prepared candidate.

A successful after audit is only initialization evidence. Private canonical
suffix replay, archive/runtime witnesses, actual swap valuation, current
Stats/core query acceptance, clean restart, protected entitlement preservation,
capacity and public cutover/rollback qualification remain separate work.
