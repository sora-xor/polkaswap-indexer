# AGENTS.md

## Project Overview

This repository is the Polkaswap indexer for `polkaswap.io`.

The service exposes a SubQuery-compatible GraphQL API for the Polkaswap UI and
keeps blockchain access server-side. The chain worker reads finalized blocks and
storage from a configured SORA2 node. Unless overridden, it connects to:

```sh
SORA_WS_ENDPOINT=wss://mof2.sora.org
```

Pi's production API and canonical worker run in one combined process and
share the embedded Kasumi database. Kasumi is the only embedded storage engine
in this code (RocksDB support was removed after `3ed713b`; databases keep the
same on-disk keys and values). Pi's read-only rollback listener still runs its
own earlier RocksDB release. PostgreSQL serves as a migration source and
reference/development backend; its split API/worker topology is not the Kasumi
production deployment. See `README.md` for migration, validation, verified
copies (backup/restore) and the supported deployment topologies, and the
production target below for the effective release and database identities.

### Production stats API deployment target

The shipped Polkaswap configuration currently sets `POLKASWAP_INDEXER_ENDPOINT`
to `https://pi.soramitsu.io/graphql`, served by the approved OVH host
`141.94.30.127` (`mof-ovh`) since 6 November 2026. The earlier MacStadium host
`207.254.29.218` (MOF1) no longer serves Pi. On 8 November nginx switched to
`pi-canonical-stats-live.service` on `127.0.0.1:4039` at indexed
block 28,288,670. At that cutover the enabled unit ran as `pi-indexer` under
`/srv/services/pi-stats-recovery-20261107` with `release-v3-calendar`, database
`data/candidate`, and `worker-v3-cache2/live-admission.json`. Its admission
covers canonical statistics and history. Entitlements and full recovery remain
uncertified. The `mof_web_egress` nftables table permits nginx (UID 33) to reach
`127.0.0.1:4039` and the rollback listener on port 4010. Keep the active
`/etc/nftables.d/mof-web-egress.nft` and the matching nginx generation file
in sync. Verify a public POST and CORS preflight from the Polkaswap origin
when changing the upstream. A root-only loopback check bypasses this allowlist.

On 9 November 2026 the production Stats writer on port 4039 switched to
Kasumi master `e450e47e`. The original Kasumi release and current database are under
`/srv/services/pi-stats-recovery-20261107/kasumi-20261109/` at `release` and
`data/live`. The root-owned `rollout/transfer.json` binds this database to the
original Stats admission. The RocksDB writer directory `data/candidate` is
retained for rollback. Inspect the effective unit including `95-kasumi.conf`
and verify the active database handles before changing the service. The root-owned
`kasumi-20261109/rollout/cutover.py rollback` restores the original writer on
port 4039.

Later November 9 overrides extend coverage on the same Kasumi database. Inspect
all effective drop-ins in lexical order, including the `zz-` overrides. The
public Burn coverage now starts at block 28,194,044. Active-account period
totals require full coverage. The closed-vault wallet history is bound to the
finalized issued counter and complete open-ID inventory. The receipt documents
the live checkout, scope, canonical evidence and rollback steps.
See [production data verification](../polkaswap-exchange-web/docs/reports/data-integrity-2026-11-09.md).

The 104 API release adds `publicTonswapCampaignActivity` for a sealed historical
interval beginning at block 27,720,478. Its separate `publicBurnActivity` field
still reports the advancing recent interval beginning at 28,194,044. Preserve
the independent ranges and the entitlement guards. Inspect
`zz-104-historical-tonswap.conf` and the checked effective executable before
changing the writer. See [sealed campaign release](../polkaswap-exchange-web/docs/reports/tonswap-campaign-2026-11-09.md) for evidence
and the extension procedure.

### Public Burn activity on Pi

The November 9 Burn runtime adds the nullable `publicBurnActivity` field to the
canonical Stats writer. Show the inclusive `startBlock` and `throughBlock`
with the emitted XOR burn totals and their TONSWAP-marked subset. A complete
interval can have zero burns. Missing or stale coverage returns null. Account
points, burn claims and TS estimates require separately certified history.

Under `/srv/services/pi-stats-recovery-20261107/burn-activity-20261109`,
`backfill/verified/report.json` records two matching scans of blocks
28,281,700–28,296,140. The handoff extends this prefix to the stopped cursor,
checks its height, hash, timestamp and admission, and seals `ops/prefix.json`
with the SHA-256 in `ops/prefix.env`. The Burn drop-in is
`96-public-burn.conf`. Check the effective service and compare the public
field to the advancing Stats cursor before declaring availability.

For a Burn-only rollback, verify the SHA-256 of that drop-in against the
rollout receipt, stop `pi-canonical-stats-live.service`, remove the verified
drop-in, reload systemd and start the service. Preserve `95-kasumi.conf`, the
Kasumi `data/live` database, its transfer admission and the Burn prefix.
Verify Stats and history on the public endpoint after the previous runtime
resumes. Operational evidence and the field contract are documented in the
Burn release worktree at `docs/canonical-stats-history.md`.

### Canonical read-only rollback and API verification

The rollback service `pi-canonical-hold.service` runs as `pi-indexer` on
`127.0.0.1:4010`, using
`/srv/services/pi/release/dist/src/scripts/serve-recovery-hold.js`, admission
`/srv/services/pi/admission/hold-manifest.json`, and the native read-only database
`/srv/services/pi/data/canonical`. Keep the hold database read-only. Check the
live `env.json` before each
API release and verify against the endpoint the browser actually uses. The
separate MOF GraphQL service and `wss://ws.mof.sora.org` RPC node are distinct
services; a successful MOF API rollout does not update Pi's GraphQL service.

For an API-only correction, inspect Pi's actual launcher, process owner, release
path, and active database lock before stopping or replacing that service. Preserve
Pi's deployed functionality and persistent database. Confirm the public Pi
schema, health, canonical BLOCK totals, and the browser's exact stats queries
after restart. No frontend/IPFS publication is needed for an API-only change.
For the one-shot trading-volume repair, follow
`docs/network-volume-repair.md` and complete the offline
repair before starting a calendar-enabled worker.

SORA runtime upgrades after the admitted policy's open-ended witness are decoded
only through the separately pinned `SORA_RECOVERY_RUNTIME_UPGRADES_FILE`, never by
editing the policy or admission ([mechanism](docs/recovery-runtime-upgrades.md);
spec 141 at block 28,343,400: [restoration report](docs/reports/runtime-141-restoration-20261115.md)).

On 1 November 2026, Pi began serving the exhaustively audited canonical prefix
through block 28,191,816 in native read-only recovery hold. That canonical
service is the rollback target; the older abandoned-fork database remains
retained for incident evidence and must never resume its writer or have its
checkpoint rewound. MOF2 retains a 657 GiB old archive, separate from its public
recovery database. Preserve that archive and bound its historical use to the
shared prefix through block 28,191,817. See
`docs/post-fork-recovery-20261031.md` for exact service paths, evidence and
canonical rebuild prerequisites. For future releases, keep the candidate private
until its data and API checks pass. A preparation receipt alone does not
authorize public promotion or certify entitlements.

The restored canonical historical endpoint is `wss://mof2.sora.org/archive`
(`https://mof2.sora.org/archive` for HTTP). It combines the retained shared prefix
with recovery-chain heads and post-fork reads, rejects abandoned-fork hashes,
and preserves the runtime-metadata boundary. See `docs/archive-gateway.md` for
service isolation, branch pins, verification and rollback. Do not point the
indexer directly at the retained old node's unbounded head.

## Stack

- Node.js 24+
- Yarn 4 via Corepack
- TypeScript with `NodeNext` ESM output
- GraphQL Yoga plus `graphql-ws`
- `@polkadot/api` for SORA2 chain access
- Embedded Kasumi (the `kasumi-live-node` Node addon, loaded from the absolute
  `KASUMI_NATIVE_MODULE` path; not an npm dependency) for production storage
- PostgreSQL 16+ for migration sources and reference/development storage
- Vitest

## Main Entry Points

- `src/combined.ts` starts the production API and chain worker with one shared
  Kasumi repository handle.
- `src/index.ts` starts the standalone PostgreSQL-backed GraphQL API.
- `src/server.ts` configures GraphQL HTTP/WebSocket serving at `GRAPHQL_PATH`.
- `src/worker/index.ts` starts the standalone PostgreSQL-backed chain worker.
- `src/worker/chain.ts` contains the SORA2 block indexing, event handling,
  storage refreshes, price derivation, snapshots, and update stream generation.
- `src/graphql/schema.ts` and `src/graphql/resolvers.ts` define the
  SubQuery-compatible GraphQL surface consumed by the Polkaswap UI.
- `src/repository/types.ts` defines the repository contract.
- `src/repository/kasumi.ts` (`KasumiRepository`) stores compact documents and
  query-specific indexes in Kasumi; `src/repository/kasumi-storage.ts` adapts the
  addon (writer `LiveDatabase`, read-only `ReadOnlyLiveDatabase`).
- `src/repository/postgres.ts` implements the PostgreSQL reference backend.
- `src/scripts/migrate-postgres-to-kasumi.ts` owns the captured, sealed, and
  exhaustively verified PostgreSQL-to-Kasumi cutover.
- `src/scripts/serve-recovery-hold.ts` serves a stopped database read-only; see
  `docs/kasumi-read-only-hold.md` for moving the RocksDB hold to Kasumi.
- `src/repository/memory.ts` is used by tests; `tests/support/memory-kasumi.cjs`
  is an in-memory binding with the Kasumi addon's contract for the repository
  test suite (native tests run when `KASUMI_NATIVE_MODULE` names a real addon).

## Data Model

Documents share a repository contract keyed by `collection` and `id`, with
block height, timestamp, and a `data` payload. Production Kasumi stores compact
document envelopes and secondary indexes under `KASUMI_PATH` as ordered-binary
keys and MessagePack values, restoring deduplicated fields when reading. Stored
metadata names (`rocksdbFormatVersion`, `historySwapAssetIndex`,
`postgresToRocksdbMigration`) are on-disk strings: never rename them. The PostgreSQL reference/source representation
uses `indexer_documents` with `block_height`, `timestamp`, and JSONB `data`.
The GraphQL schema projects those documents into collections such as:

- accounts and account point metadata
- assets and asset snapshots
- Pool XYK pools and pool snapshots
- order books, orders, and order-book snapshots
- network snapshots
- history elements and calls
- vault, staking, referral, liquidity, and update stream records

Prefer keeping collection changes compatible with the existing GraphQL field
names because the UI expects SubQuery-style names.

## Runtime Configuration

Configuration is read in `src/config.ts`.

- `STORAGE_ENGINE`: set explicitly to `kasumi` for production; the configuration
  default remains `postgres` for reference/development commands; `rocksdb` is
  rejected
- `KASUMI_PATH` and `KASUMI_NATIVE_MODULE`: required absolute paths of the
  database directory and the addon. A writable open needs an existing database;
  `KASUMI_CREATE_IF_MISSING=true` (refused in production) creates an empty one
- `KASUMI_DURABILITY` (default `commit`: every commit is durable before it
  returns), `KASUMI_SYNC_INTERVAL_MS`, `KASUMI_WAL_RECOVERY` (default `strict`)
  and `KASUMI_READ_CACHE_BYTES` (default `0`): explicit operator opt-ins that
  nothing shipped sets. Only the combined service applies the first three;
  offline commands and read-only handles always use the defaults. Never enable
  `interval` or `valid-prefix` in a Compose file, launcher, workflow or script:
  the owner decides per deployment (README, "Kasumi write durability"). A fenced
  interval writer leaves `<KASUMI_PATH>.fenced.json`; no writer opens the database
  until an operator has followed that README section and removed it
- `KASUMI_DOCUMENT_COMPRESSION`, `KASUMI_DOCUMENT_CACHE_MAX(_BYTES)`,
  `KASUMI_WATCH_QUEUE_MAX`, `KASUMI_QUERY_MAX_SCANNED_ROWS`; their old `ROCKSDB_*`
  names remain aliases (conflicting values fail)
- `HOST`, default `0.0.0.0`
- `PORT`, default `4350`
- `GRAPHQL_PATH`, default `/graphql`
- `DATABASE_URL`, used by PostgreSQL migration/reference commands, default
  `postgres://polkaswap:polkaswap@127.0.0.1:5432/polkaswap_indexer`
- `SORA_WS_ENDPOINT`, default `wss://mof2.sora.org`
- `CHAIN_START_BLOCK`, default `0`
- `CHAIN_BATCH_SIZE`, default `25`
- `CHAIN_STATE_REFRESH_INTERVAL_BLOCKS`, default `25`
- `CHAIN_SNAPSHOT_INTERVAL_BLOCKS`, default `25`
- `CHAIN_SNAPSHOT_RETENTION_MODE`, default `all`; `rolling` explicitly reduces
  historical snapshot availability

The worker resumes from verified `updatesStreams/chainState` and
`updatesStreams/chainIdentity` checkpoints. Never blindly clear or rewind
`chainState`, business counters, or indexed history. Re-index into an isolated
artifact, or use an explicit verified repair procedure, and preserve the source
and its receipts until validation proves the replacement.

## Local Development

```sh
corepack enable
yarn install
yarn build
STORAGE_ENGINE=kasumi KASUMI_PATH="$PWD/data/polkaswap-indexer.kasumi" \
KASUMI_NATIVE_MODULE=/absolute/path/kasumi_live_node.node KASUMI_CREATE_IF_MISSING=true \
  yarn start:combined
```

Use a new Kasumi path for a fresh indexer. To retain an existing PostgreSQL
history, follow the captured migration and verification procedure in `README.md`
before starting the combined process.

For the PostgreSQL reference/development topology, use a reachable
`DATABASE_URL`, migrate once, and start the API and worker separately:

```sh
yarn db:migrate
yarn dev
# In another terminal:
yarn worker
```

Useful commands:

```sh
yarn test
yarn build
docker compose --profile kasumi up --build
docker compose --profile postgres up --build
```

The two complete Compose profiles are mutually exclusive because both publish
port `4350`. Standalone API and worker entry points reject Kasumi; use the
combined entry point for that backend. Chain workers require a reachable SORA2
WebSocket endpoint and enforce the reviewed chain identity and history anchor.
Production workers also require an independently validated archive endpoint.

## Git branch naming

Use descriptive, task-based branch names such as `refactor/wallet-simplifications`.
Never use `claude` or `codex` anywhere in a branch name, regardless of capitalization.

## Implementation Notes

- Keep API and worker concerns separate. The API should read from the repository;
  the worker should write indexed documents and update chain state.
- The worker indexes finalized blocks, then subscribes to finalized heads. Avoid
  indexing non-finalized data unless the product requirement explicitly changes.
- `upsert` and `upsertMany` make writes idempotent by `collection` and `id`.
  Preserve stable document IDs when adding or changing indexed records.
- `src/worker/chain.ts` handles Polkadot codec normalization. Reuse the existing
  helpers for codec, asset id, decimal, and event parsing instead of adding
  ad-hoc conversions.
- Most numeric values exposed to GraphQL are strings to match UI expectations and
  avoid floating-point loss. Keep large chain amounts as `bigint` internally.
- Storage-derived collections are refreshed every
  `CHAIN_STATE_REFRESH_INTERVAL_BLOCKS`; snapshots are emitted according to
  `CHAIN_SNAPSHOT_INTERVAL_BLOCKS`.
- Keep GraphQL filters and ordering compatible with SubQuery-style query shapes
  used by the Polkaswap frontend.

## Verification

For code changes, run at least:

```sh
yarn test
yarn build
```

For worker changes, prefer adding focused Vitest coverage around pure helpers or
repository behavior. Live chain checks depend on `SORA_WS_ENDPOINT` and may be
slow because the worker can backfill from `CHAIN_START_BLOCK`.
