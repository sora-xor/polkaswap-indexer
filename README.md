# polkaswap-indexer

Polkaswap-owned indexer service for the exchange UI.

The API intentionally exposes SubQuery-compatible GraphQL field names so the
static Polkaswap UI can use a single external endpoint without depending on
SubQuery or Subsquid from the browser.

Since 8 November 2026 the public Pi API serves live canonical statistics and
history at `https://pi.soramitsu.io/graphql`. Account entitlements remain
unavailable. See the [production runbook](AGENTS.md#production-stats-api-deployment-target)
for the live service and rollback target, and [post-fork recovery](docs/post-fork-recovery-20261031.md)
for the retained archive and full-recovery prerequisites.

## Runtime

- Node.js 24+
- PostgreSQL 16+
- Embedded Kasumi storage via `STORAGE_ENGINE=kasumi` (the only embedded engine;
  RocksDB support was removed after `3ed713b`)
- GraphQL HTTP and WebSocket endpoint: `/graphql`

## Local Setup

```sh
corepack enable
yarn install
yarn db:migrate
yarn dev
```

Run the chain worker separately:

```sh
yarn worker
```

The Compose deployment modes are mutually exclusive profiles because both
publish the GraphQL API on port `4350`. Start the split PostgreSQL API and
worker topology, including its one-shot migration service, with:

```sh
docker compose --profile postgres up --build
```

Start the embedded Kasumi combined process without PostgreSQL services with:

```sh
docker compose --profile kasumi up --build
```

The image does not contain the Kasumi Node addon. Build `kasumi-live-node` for
Linux on the image architecture (see the Kasumi repository's
`crates/kasumi-live-node/README.md`) and place it at
`./kasumi/kasumi_live_node.node`, or set `KASUMI_NATIVE_MODULE_HOST` to its
path; Compose mounts it read-only. The development profile sets
`KASUMI_CREATE_IF_MISSING=true` so the first start creates an empty database;
production refuses that option and opens only an existing database.

For targeted local development, Compose automatically enables the profile of
an explicitly named service. `docker compose up postgres` starts only the
database, while `docker compose up api worker --build` starts the split API and
worker plus their required migration and database dependencies. Do not enable
both complete profiles together because they intentionally publish the same
host port.

By default the worker reads finalized SORA blocks from `wss://mof2.sora.org`.
Before it constructs or migrates the database, startup proves both the reviewed
SORA mainnet genesis
`0x7e4e32d0feafd4f9c9414b0be86373f9a1efa904809b683453a9af6856d38ad5`
and audited history anchor block `26872383` with hash
`0x28dd415867e637e5c70056a564cfa4e81f0f3df3a18d1132ccc61fe5025c762c`.
The worker repeats that proof before any repository read, persists the fixed
audited anchor as an immutable `chainIdentity` checkpoint, and validates every
configured archive endpoint independently. There is no environment override or
skip switch for this proof.

The startup identity preflight reads the pinned anchor's `Timestamp.Now` storage
key directly and accepts only its exact eight-byte SCALE `u64` millisecond value.
It retains the fixed genesis, anchor hash, and audited timestamp checks without
downloading historical runtime metadata merely to decode that one known value.
Connection and individual RPC calls remain bounded at 15 seconds, with no
automatic reconnect. Normal block indexing still uses runtime metadata and its
separately configured `CHAIN_RPC_TIMEOUT_MS` budget.

Legacy archive decoding uses repository-owned, inert SCALE schema data in
`src/runtime/sora-legacy-types.json`; no external SORA JavaScript package is loaded.
The API serves the reviewed runtime-130 native aliases at
`/runtime/sora-mobile-types.json`, and `mobileConfig.substrateTypesUrl` points to
that route on `https://pi.soramitsu.io`. Ensure the production reverse proxy
forwards this route to the same API process before deploying the config change.
See `src/runtime/README.md` for provenance and schema validation.

For the embedded Kasumi backend, migrate existing Postgres documents first and
then run API and worker in one process so they share the same local database
handle. `KASUMI_PATH` and `KASUMI_NATIVE_MODULE` are absolute paths; the
migration creates its missing destination itself. It builds the new database
in a hidden sibling directory (`.<name>.creating-<uuid>`), installs the capture
and writes its incomplete-migration marker there, and only then renames it to
`KASUMI_PATH`. If creation fails before that, nothing appears at `KASUMI_PATH`.
An existing destination is rechecked under the writer lock before the first
write. The cutover sequence:

```sh
export STORAGE_ENGINE=kasumi KASUMI_PATH=/srv/indexer/kasumi KASUMI_NATIVE_MODULE=/opt/kasumi/kasumi_live_node.node
KASUMI_MIGRATION_FOLLOW=true yarn storage:migrate:postgres-to-kasumi
# stop the old Postgres API/worker
yarn storage:migrate:postgres-to-kasumi
yarn storage:verify:kasumi
backup=/mnt/indexer-backups/kasumi-$(date -u +%Y%m%dT%H%M%SZ)
(set -C; yarn storage:copy:kasumi backup "$KASUMI_PATH" "$backup" > "$backup.receipt.json")
yarn build
yarn start:combined
```

For local exchange development before a full worker backfill has completed, seed
the current XOR/DAI assets, price update stream, recent chart snapshots, and
SOLSWAP burn campaign history used by the burn page stats:

```sh
yarn seed:swap-chart
```

Run `yarn test:coverage` with `POSTGRES_TEST_DATABASE_URL` pointing at a disposable
test database to include the PostgreSQL integration tests. The command and CI
enforce at least 90.01% line, statement, function, and branch coverage over all `src/**/*.ts` production files,
including unimported worker and CLI entry points; only TypeScript declarations
are excluded. Reports are written to `coverage/index.html`,
`coverage/coverage-summary.json`, and `coverage/lcov.info`.

The UI should point `POLKASWAP_INDEXER_ENDPOINT` at the hosted GraphQL URL:
`https://pi.soramitsu.io/graphql`.

Explore views rely on `exploreStats` plus filtered `assets` and `poolXYKs`
connections. Keep the migration indexes current before serving production
traffic so count and order-by queries on liquidity, volume, price, and pool
reserves stay fast.

## Data Model

Documents are stored in `indexer_documents` as denormalized JSON. The GraphQL
schema projects those documents into the fields consumed by Polkaswap:

- account and transaction history
- per-account transaction activity for unique active-account stats
- asset prices and snapshots
- pool and order-book stats
- Polkamarkt prediction markets from runtime storage, including explicit SORA
  governance references encoded in condition resolution sources
- network snapshots
- vault, staking, referral, and stream records
- point-system account metadata
- update streams for fiat prices, APY, asset registration, accounts, and order books

When `STORAGE_ENGINE=kasumi`, the same document model is stored in Kasumi under
`KASUMI_PATH`, as ordered-binary keys and MessagePack values in one ordered key
space (the layout the RocksDB backend used, byte for byte; stored metadata names
such as `rocksdbFormatVersion` keep their original spelling). The repository keeps secondary indexes for common
timestamp, block-height, equality, and numeric sort query shapes. Public
GraphQL connections validate supported filter and order shapes before repository
execution. Asset connections support all declared numeric fields for filtering
and ordering: price and liquidity orders use existing indexes, while other Asset
orders and residual filters obey the configured native row-scan limit. Other
collections retain their indexed query policies.

Swap History seeks a compact timestamp/ID index for each distinct string asset
on `liquidityProxy.swap` documents. Its exact counts and remaining filter
predicates retain the configured row-scan limit. Existing address and address-OR
query plans retain priority over the new asset prefix. On the first writable open,
`prepare()` derives this index from existing history before the API or worker is
ready. Each native transaction processes at most 256 documents and stops after
an 8 MiB retained-value estimate (one larger document remains atomic). Index
keys and the resume position commit together, so interrupted preparation resumes
without rewriting history or chain checkpoints. Subsequent opens use its
completion marker; malformed markers fail closed. A read-only open requires the
index preparation to have completed. Preparation adds one key per distinct
string asset in a swap and does not duplicate document payloads.
Asset prefixes are fixed text of at most 43 characters, keeping keys small even
for large valid payloads. Ordinary prefixes are 43-character base64url digests. Well-formed strings without U+FFFD hash their exact
UTF-16 code units. Strings containing U+FFFD or an unpaired surrogate share one
distinct conservative bucket because the existing native document codec may replace lone
surrogates during persistence. Every candidate still passes the full filter,
preserving the existing persisted/cached results and exact counts while charging
all alias collisions and residual misses to the same scan limit.
The writable format-1 upgrade atomically sets storage format 2 and the initial
index progress marker before adding keys. Earlier indexer binaries reject format
2, preventing an older writer from invalidating the derived index. Rolling back
to an earlier binary requires restoration of a verified complete pre-upgrade
database backup; manually downgrading the format marker is unsafe.

For a **fresh** recovery database only, `KASUMI_DOCUMENT_COMPRESSION=brotli`
selects storage format 3. The default `none` keeps format 2 unchanged, including
its existing format-1 upgrade. Enabling compression against any existing
format-1/2 or nonempty unversioned database fails before preparation writes;
there is no in-place conversion. Every writable format-3 resume must retain the
`brotli` option. New read-only readers support formats 2 and 3 without a writer
option; older binaries reject the format-3 marker. Never downgrade that marker.
Compression changes physical document storage, not normalized amounts, query
indexes, receipt hashes, journal data or recovery admission. See
[`docs/document-compression.md`](docs/document-compression.md) for the format,
bounded decoding rules, compatible tooling and validation requirements.

Collection connections accept `first`, `last`, `offset`, and `after`. Both page
sizes are limited to 100, and explicit offsets and numeric continuation positions
are bounded by 100,000. Returned opaque cursors are scoped to the connection,
order, and filter; existing safe numeric positions remain accepted. `last` selects
the tail of the requested window before its response byte budget is applied.
`before` retains the previous API's ignored-argument behavior; it does not select
a backward cursor window. Asset day/week USD volumes retain their GraphQL `Float`
output types while their stored decimal values remain lossless.

Bots uses `assetHourlyCoverage` and `AssetSnapshot.closeEvidence` to distinguish
verified finalized hourly closes from missing, legacy, or invalid history.
Coverage reads at most 2160 completed UTC hours for one canonical asset ID through
bounded indexed pages. The worker commits each close with its adjacent finalized
block evidence and retains its tracked hourly rows in either retention
mode. Historical repair requires captured, verified archive evidence; see
[`docs/bot-history.md`](docs/bot-history.md).

The chain worker reads finalized SORA blocks for transaction history and uses
SORA storage refreshes to maintain the current asset, pool, order-book,
Polkamarkt market, vault, referral, staking, account-liquidity, snapshot, and
stream collections. Historical
backfill starts at `CHAIN_START_BLOCK` and resumes from the stored chain state.
The `accountTransactions` collection stores one row per account involved in an
indexed transaction. The `networkAccountActivity` GraphQL query counts distinct
accounts from that collection over a requested timestamp range for the exchange
stats page. It rejects ranges longer than 366 days and enforces one 100,000-row
scan budget across all pages and source collections. Public collection
connections also enforce collection-specific filter/order policies; unsupported
shapes fail before repository execution. The Asset query paths and trusted
internal scan/sort fallbacks retain the native row-scan and response byte limits.

`polkamarktSignals` likewise uses stable ID-keyset pagination rather than a
top-1,000 approximation. It detects repeated pages and enforces a separate
100,000-document ceiling for markets and Polkamarkt activity; exceeding either
ceiling fails the field instead of publishing incomplete volume, liquidity,
market, account, or accuracy aggregates.

## Production Notes

Run the API and worker as separate processes against the same PostgreSQL
database through distinct least-privilege logins. Production Compose requires
three separately managed URLs: `POLKASWAP_MIGRATION_OWNER_DATABASE_URL` for the
one-shot DDL owner, `POLKASWAP_API_DATABASE_URL` for the API reader, and
`POLKASWAP_WORKER_DATABASE_URL` for the worker writer and lease holder. Never
reuse the migration-owner login for either long-lived service, and do not reuse
one runtime login for both API and worker. The migration container receives all
three URLs only for a credential-safe preflight: it rejects an identical URL,
any repeated decoded PostgreSQL role identity, any different host/port/database
target, malformed URLs, and unaudited connection controls before reading
migration configuration. Only `sslmode` and `sslnegotiation` URL parameters are
accepted, and `sslmode=verify-full` is mandatory; plaintext, downgrade,
CA-only, and hostname-unverified modes are rejected. Client, statement, and
query deadlines cannot be overridden by a URL. Production also rejects
`NODE_OPTIONS`, `NODE_TLS_REJECT_UNAUTHORIZED`, and every `PG*` process
override so the reviewed URL, TLS policy, and startup options cannot be
silently replaced.
It then connects with every credential and requires the live PostgreSQL
`session_user` and `current_user` to match the URL role and
`current_database()` to match the shared target. Every application-controlled
PostgreSQL client pins and verifies `search_path=pg_catalog,public,pg_temp`, so
role/database defaults and temporary or attacker-owned schemas cannot redirect
an unqualified relation. Before DDL, the wrapper also requires a non-superuser
migration owner with schema-create access and no unrelated memberships, and
runtime roles with no membership in any other role (including predefined
server-file/program roles), elevated role attributes, direct or assumable DDL
access, migration-owner membership, or direct/assumable schema, relation,
routine, or type ownership. After DDL, the migration owner atomically replaces
the runtime ACLs: API gets `SELECT` on `indexer_documents` and no fence access;
worker gets
`SELECT`/`INSERT`/`UPDATE`/`DELETE` on `indexer_documents` and only
`SELECT`/`INSERT`/`UPDATE` on the worker fence. The wrapper reopens both runtime
sessions and verifies those exact privileges across the login and every role it
can assume, including table privileges, column privileges, every grant-option
path, `NOINHERIT` memberships, and a second complete identity check before
handoff. Its fixed diagnostics never print a URL, username, password, or host.
Every preflight/privilege connection and query, plus failed-client cleanup, has
a hard deadline. Actual migration DDL uses separately configured deadlines and
intentionally defaults to unlimited for production-scale validation and index
builds. The
owner URL is mounted only into the migration service; API and worker set
`SKIP_POSTGRES_MIGRATION=true`, run exact compiled entrypoints with no
shell/entrypoint override, and start only after that service exits successfully.
Direct non-Compose production launches still set `NODE_ENV=production` and
inject their role-specific URL as `DATABASE_URL`; production startup rejects
the development database fallback.

For a fresh production deployment, set `CHAIN_START_BLOCK` to the earliest
block you need indexed; a full-chain backfill is intentionally long. Primary
and archive SORA URLs must be
credential-free `wss:` endpoints without query strings or fragments. The
production worker requires an explicit `SORA_ARCHIVE_WS_ENDPOINT`; it may equal
`SORA_WS_ENDPOINT` when that node serves the required historical blocks,
metadata, events, timestamps, and storage. Both RPC handles retain the same
identity and payload checks when they use one endpoint, but this provides no
independent operator verification.
After the chain-neutral schema migration completes and before constructing,
reading, or writing its runtime repository, the worker proves the reviewed SORA
mainnet genesis and immutable history anchor on both RPC handles.
The in-process worker repeats the primary proof and validates a self-consistent
finalized head before it may persist even its first heartbeat. Every archived
block then has to match the primary endpoint by height/hash, raw SCALE block and
event bytes, and timestamp.

The one-shot `dist/src/scripts/production-migrate.js` wrapper validates the URL
topology, all three live database session identities, and pre-DDL role
privileges, then invokes the PostgreSQL schema migration with the owner
configuration, atomically applies the exact per-table runtime grants, and
verifies them. Storage-derived analytics still treat the reviewed primary RPC
as a trusted input, so operators must use a locally controlled verifying primary
and an independently operated archival endpoint rather than public convenience
RPCs for release evidence. The migration uses
`POSTGRES_MIGRATION_QUERY_TIMEOUT_MS` and
`POSTGRES_MIGRATION_STATEMENT_TIMEOUT_MS`, both defaulting to `0` (unlimited),
instead of the bounded runtime query deadlines. Check constraints are installed
as `NOT VALID` so new writes are protected immediately, then validated
separately. If a long validation is interrupted, rerunning the migration keeps
the correctly manifested constraint and retries validation without dropping and
re-adding it; PostgreSQL restarts that constraint's table scan. Set a positive
migration timeout only when an operator intentionally wants to cap these
production-scale scans and concurrent index builds.

In the GraphQL market contract, `probability` is an exact decimal percentage
from 0 through 100, while `priceYes` and `priceNo` are exact unit prices from 0
through 1. Every mobile-consumed balance, fee, pool, market, position, and trade
quantity is serialized through an explicit canonical decimal resolver; unsafe
legacy JavaScript numbers fail the GraphQL field instead of being rounded into
a string. Realized and unrealized P&L accept a minus sign; volumes and all other
mobile quantities remain unsigned. Asset price-change percentages remain
presentation-only GraphQL floats and are never used for balances or mutations.
Polkamarkt market identifiers, condition identifiers, and close blocks use the
custom `UInt32` scalar so the complete runtime `u32` domain remains
representable beyond GraphQL's signed 32-bit `Int` ceiling.

Batch-claim account trade rows expose every claimed market through the bounded,
ordered `marketIds` list while retaining `marketId` as the first market for
legacy clients. Worker projection, repository writes, GraphQL reads, and the
PostgreSQL check constraint all require those two representations to agree.
Successful trade and claim rows must have a canonical `marketId`; no-op batch
claim transactions still count as network activity but are excluded from the
account-trade connection. The migration removes the superseded v1 Polkamarkt
u32 constraint under its schema advisory lock only after installing and
validating the scoped v2 contract, so writes never pass through an unprotected
replacement gap.

The versioned `accountTransactionsBackfill-v2` projection repairs
already-indexed history instead of trusting a completed v1 marker. It first
pages source history and upserts canonical rows in bounded calls, then makes one
finalized-cutoff `ID_ASC` keyset pass over `accountTransactions`. Each bounded
transaction page loads only its referenced source-history rows and removes
obsolete v1-derived identifiers; rows whose source history is missing or cannot
reconstruct any canonical local account are retained for recovery. The
validated repository history key is authoritative over any conflicting
denormalized `data.id`, so corrupt payload metadata cannot redirect projection
or cleanup identifiers. Every canonical account projection is read back in
bounded batches after its idempotent upsert; stale-write rejection or partial
persistence aborts without a completion marker and before focused deletion.

Every keyset/seek page must advance monotonically; repeated, overlapping,
out-of-order, or invalid-cursor pages abort without a completion marker.
Reconstruction and pruning share the startup finalized-block cutoff, which is
recorded in the receipt; history finalized while the repair is running is left
to normal indexing and cannot abort the fixed snapshot or make it prune newer
account rows. The completion marker is written only after the full prune pass,
so interruption remains retry-safe and excluded external identifiers cannot
remain visible to active-account statistics after a completed upgrade.

Both migration receipts must agree with their validated envelope block;
malformed receipts are removed before conservative replay so a corrupt high
block cannot defeat stale-write protection. An account-projection receipt ahead
of startup finality is removed and replayed, while any source-history row ahead
of that checkpoint aborts without publishing completion. A structurally valid
bridge checkpoint ahead of endpoint finality is a hard identity/availability
error rather than permission to skip history. The later bridge-history repair
also derives obsolete account-row IDs directly from each verified history
record, re-reads those candidates in bounded batches, and removes only rows that
still reference that exact source after its canonical rows are durable. History
and account writes are independently call-capped; missing or inconsistent rows
are retained, and the repair never falls back to an unindexed collection scan.

Use `CHAIN_STATE_REFRESH_INTERVAL_BLOCKS` to control how often storage-derived
collections are refreshed during block processing, and
`CHAIN_SNAPSHOT_INTERVAL_BLOCKS` to control chart snapshot density. Both default
to `25` so stats aggregates stay close to finalized block progress. Between
refreshes, clean storage domains reuse their last RPC result while event-dirty
domains are reloaded at the next projection; a full
reconciliation defaults to every `250` blocks and is configurable with
`CHAIN_STATE_FULL_RECONCILIATION_INTERVAL_BLOCKS`. XYK swaps emit no
`poolXYK` event, so `technical.SwapSuccess` and liquidity-proxy swap events or
calls dirty Pool XYK reserves. A projection pinned below a later dirty block
reloads the domain again at the next refresh.

Backfill and finalized catch-up value each block from its exact parent-block
asset metadata and Pool XYK reserves. The initial archive state is consumed in
pages under one retained-byte ceiling. `CHAIN_DERIVED_STORAGE_ENTRIES_PAGE_SIZE`
selects 1–1,000 entries per pinned storage page (default 256); 1,000 reduces
archive round trips during recovery without changing the exact block/hash,
full-reload rules, pagination checks or `CHAIN_DERIVED_STORAGE_LOAD_MAX_BYTES`
ceiling. A larger page must still fit that existing byte budget and can be
reverted to 256 if it does not. Later blocks point-read only
canonical assets and both possible pool-key orientations touched by successful
events/calls. Ambiguous runtime mutations fail closed to a bounded full reload.
That includes every block with XYK swap evidence, because swap events do not
name a multi-hop route's pools. Valuation advances only after the block
documents and `chainState` commit atomically. Historical order-book USD stock cannot be reconstructed from pool
state alone, so `liquidityUSD`, `orderBookLiquidityUSD`, and
`activeOrderBooks` are `null` until a pinned full projection has recomputed raw
orders at the same height. The worker never substitutes a misleading zero.

`CHAIN_SNAPSHOT_RETENTION_MODE=all` is the default. It preserves historical
snapshots without age-based deletion and persists completed historical network
buckets during backfill. Asset, pool, order-book, and market chart projections
produce `DEFAULT`, `HOUR`, `DAY`, `MONTH`, and `BLOCK` at the configured snapshot
cadence. Network aggregates use the four time buckets, with a separate network
`BLOCK` row committed for every indexed block. Account-liquidity snapshots use
`DEFAULT`. Rolling analytics still reads its bounded time horizon without
deleting the historical inputs.

Explicitly setting `CHAIN_SNAPSHOT_RETENTION_MODE=rolling` changes history
availability: entity chart projections omit `BLOCK`, `DEFAULT` buckets are
retained for 48 hours, `HOUR` for 8 days, and network `BLOCK` inputs for 31 days.
`DAY` and `MONTH` remain available for all-time charts. Cleanup queries the
type/timestamp indexes and deletes bounded pages per refresh. Interrupted pages
remain visible to the next refresh; no retention cursor or migration state
document is stored. Use `all` when retaining existing historical queries is
required.

Worker backfill controls are parsed once into each indexer instance's runtime
configuration. `CHAIN_BACKFILL_PREFETCH_CONCURRENCY` defaults to `1`; finalized
catch-up inherits that value unless
`CHAIN_FINALIZED_CATCHUP_PREFETCH_CONCURRENCY` is set explicitly. Both are
bounded at `256`. In canonical Stats mode, a finalized backlog of more than
`CHAIN_STATS_BACKLOG_THRESHOLD_BLOCKS` blocks (default `64`, `0` disables it)
is drained with the startup backfill semantics and one closing complete
refresh, instead of a complete refresh per block; see
[Stats backlog catch-up](docs/stats-backlog-catchup.md). Set
`CHAIN_PRICE_STREAM_REFRESH_INTERVAL_BLOCKS` to a positive interval (maximum
`10,000,000`) to refresh the price stream independently; `0` keeps it coupled
to normal derived-state refreshes. Outside production,
`SORA_ARCHIVE_WS_ENDPOINT` optionally selects a validated historical block
endpoint, while
`CHAIN_LEGACY_SORA_BLOCK_TYPES=true` enables the legacy type bundle. Invalid or
out-of-range values abort startup.

Both combined and split deployments expose worker-aware GraphQL readiness.
The worker persists the strict versioned `updatesStreams/workerStatus-v1`
heartbeat every 15 seconds; the split API reads that same document. `_health.ok`
is false when the status is missing, stale, incompatible, internally
inconsistent, not running/startup-complete, more than
`WORKER_READINESS_MAX_LAG_BLOCKS` behind, or older than
`WORKER_READINESS_MAX_STALENESS_SECONDS`. The staleness threshold has a
30-second minimum. The standalone worker also exposes JSON health at `/health`
and Prometheus metrics at `/metrics` on
`WORKER_METRICS_HOST:WORKER_METRICS_PORT` (loopback port `9464` by default).
Every PostgreSQL-backed worker or combined process also holds one dedicated,
session-scoped advisory writer lease. Each worker mutation validates an
unpredictable lease epoch while holding a shared transaction fence; lease
handoff takes that fence exclusively, drains already-validated writes, and
rejects every old-token write after loss. A second worker fails startup, and
loss of the lease connection triggers fatal shutdown. The schema migration
creates `public.indexer_documents` and
`public.polkaswap_indexer_worker_lease_fence`. Provision the API login with
read-only access to indexed documents and the worker login with its required
document DML plus `SELECT`, `INSERT`, and `UPDATE` on the fence table. Neither
runtime login needs schema ownership or DDL privileges; grant both database
`CONNECT` and schema `USAGE`, then let the one-shot migration owner install and
verify the exact table/column ACLs and absence of grant options before handoff.
A
worker started against an unmigrated database fails closed with an instruction
to run the migration; it never attempts runtime DDL. API-only and administrative
repository instances are not fenced unless they are explicitly constructed with
a worker fencing token.

The public GraphQL boundary is fail-closed and resource bounded. HTTP POST
requests accept JSON only, with a default 256 KiB body cap; multipart uploads
and operation batching are disabled. At most `GRAPHQL_HTTP_MAX_IN_FLIGHT`
HTTP operations are admitted per process; excess requests receive HTTP 503 and
`Retry-After`. This is separate from WebSocket and ingress limits. Validation rejects excessive AST size,
depth, expanded fields, aliases, fragment spreads/cycles, and estimated nested
connection work before resolvers run. Schema introspection is disabled by
default and can be enabled explicitly with `GRAPHQL_ALLOW_INTROSPECTION=true`.
WebSocket payloads, `GRAPHQL_WS_MAX_CONNECTIONS`, total concurrent operations
across both supported protocols (`GRAPHQL_WS_MAX_OPERATIONS`), concurrent
operations per connection (`GRAPHQL_WS_MAX_OPERATIONS_PER_CONNECTION`), and
connection-initialization time are bounded separately. Both WebSocket framings
accept subscription operations only; queries use HTTP. See `.env.example` for
the defaults. Invalid or internally inconsistent HTTP/GraphQL limit values abort
startup rather than being coerced.

`GRAPHQL_MAX_RESULT_BYTES` is both the exact encoded response cap and the
per-operation repository materialization allowance. All connection, point, and
batch reads in one operation share that allowance: concurrent aliases are
serialized at the repository boundary and each query receives only the bytes
still available. A repository may retain one oversized first document so
keyset pagination can make progress, but that consumes the operation's entire
allowance and prevents any later alias from multiplying it.
`GRAPHQL_EXECUTION_MEMORY_MAX_BYTES` is the process-wide admission budget shared
by HTTP and emitted results from both WebSocket protocols. HTTP holds one
`GRAPHQL_MAX_RESULT_BYTES` reservation for the request lifetime. An idle
subscription holds no execution-memory reservation; after its source produces
an event, the server reserves capacity for field execution and retains it
through result serialization and the socket send. Startup requires the global
budget to be at least one maximum result.

Repository watch queues retain only bounded document identities and the latest
mutation type per id, never complete JSON documents. Subscription entities are
point-read during field execution after that emission reservation is acquired.
Polling fallback likewise hashes one legal document at a time and retains only
fixed-size SHA-256 fingerprints.

The server also applies bounded fixed-window request and WebSocket-upgrade rates
to the raw TCP peer, caps tracked peer identities, caps concurrent WebSockets
per raw peer, bounds header bytes and requests per keep-alive socket, and ignores
spoofable forwarding headers. A trusted loopback proxy is one raw peer, not the
end client: production Compose raises that peer bucket only to the process-wide
backstop, while the TLS edge must overwrite untrusted forwarding headers and
enforce the attested per-client request, upgrade, connection, body, and header
limits.

For Kasumi production deployment, use `start:combined` instead of separate API
and worker processes. Kasumi is embedded local storage with one exclusive writer;
the API and worker must share one process-local repository handle for fresh
reads and safe writes. The standalone API and worker entry points reject
`STORAGE_ENGINE=kasumi` before opening the database so a split deployment cannot
race accidentally. `STORAGE_ENGINE=rocksdb` is rejected at startup. The deprecated
`ROCKSDB_DOCUMENT_COMPRESSION`, `ROCKSDB_DOCUMENT_CACHE_MAX(_BYTES)`,
`ROCKSDB_WATCH_QUEUE_MAX` and `ROCKSDB_QUERY_MAX_SCANNED_ROWS` names remain
aliases of their `KASUMI_*` settings (conflicting values fail); the other
`ROCKSDB_*` tuning variables are ignored. Metric names keep their historical
`indexer_rocksdb_*`/`rocksdb_*` spelling for existing dashboards.

The ARM64 and AMD64 images use checksum-pinned Node 24.24.0 release archives.
The build runs on a digest-pinned Debian Forky toolchain. The final image
uses Chainguard's static base for certificates and filesystem layout.
The runtime assembler copies Node, the Debian loader and selected libraries
from a separate stage, retaining package records and licenses. Node runs
directly as UID 1000. Use the complete exec-form commands in Compose,
including the leading `node`. The runtime has no shell or package manager.

Update the stage digests and [Node checksums](https://nodejs.org/dist/v24.24.0/SHASUMS256.txt)
in `Dockerfile` and `scripts/audit-deployment-manifest.sh` together. Check
both target architectures. The `gcc-16` floor in `scripts/assemble-runtime.sh`
covers [CVE-2026-115456](https://security-tracker.debian.org/tracker/CVE-2026-115456)
and [CVE-2026-125709](https://security-tracker.debian.org/tracker/CVE-2026-125709).
Revisit it when changing compiler families.

### Kasumi write durability

By default every Kasumi commit is durable before it returns: a block the worker
has written is on stable storage (`F_FULLFSYNC` on macOS, `pwritev2(RWF_SYNC)` or
`fsync` on Linux) when its `upsertMany` resolves, and a WAL that is damaged
anywhere but in a cut final frame is refused at open. No Compose file, image,
launcher, workflow or script in this repository changes that, and
`tests/kasumi-durability.spec.ts` fails if one starts to.

Three settings exist for the operator to choose explicitly. None is recommended
here; `docs/benchmarks/README.md` has provisional measurements for the decision.
Interval durability and the read cache are new in `kasumi-live-node`. They were
measured only with unreleased builds of `cc24334c` plus uncommitted work.

- **The first snapshot, addon `9f6ed075…`,** lacks the properties stated below.
  It can acknowledge a commit after a recorded synchronization failure. An
  explicit `sync()` racing the background synchronization can report commits
  durable after a write-back error. Its cache can exceed `cacheBytes` with
  large rows. With it, neither a successful `flushWrites()` or close nor the
  reported durable sequence (in the fence log or the metrics) proves that
  anything is on stable storage.
- **WIP6, addon `cde29fb3…`,** is reported by its authors to address these after
  five review rounds, but it is still uncommitted.

Enable either option only with a released addon whose own review establishes
these properties. The adapter's option probe cannot tell these builds from a
release.

- `KASUMI_DURABILITY=interval` (default `commit`) with
  `KASUMI_SYNC_INTERVAL_MS` (default `1000`, 1 through 600000). A commit returns
  once its WAL frame is written. Kasumi aims to start a device synchronization
  the interval after the oldest commit that is not yet durable, and runs one at
  a time. That is a scheduling target, not a guarantee: a descheduled thread or
  a slow device delays it.
  - **Process crash, `SIGKILL`, out-of-memory kill:** the crash itself loses
    nothing acknowledged, because the frames are in the operating system's page
    cache. They remain exposed to a later power loss until a synchronization
    that reaches stable storage covers them: kernel write-back alone may stop at
    a volatile device cache. The next writer open synchronizes a recovered WAL.
  - **A failed background synchronization (write-back error, `EIO`):** the same
    window, without any power loss. The writer is fenced, and the commits above
    its durable sequence may exist only in the page cache, which some kernels
    already treat as clean after the failure. See the fence item below before
    reopening.
  - **Power loss, kernel crash, or a device that drops its cache:** every
    acknowledged commit above the last successfully synchronized sequence
    (`kasumi_durable_sequence`) can be lost, until a synchronization that covers
    it completes. Normally that is the commits of the last
    `KASUMI_SYNC_INTERVAL_MS` plus the synchronization that covers them, and one
    in flight. On a heavily loaded test host, with a 1 s interval, commits waited
    up to 2.15 s (`docs/benchmarks/README.md`). What survives is always a prefix
    of the commit order, never a later commit without an earlier one: the same
    states a process crash can leave with per-commit durability, only older. The
    worker then indexes the lost blocks again from the stored checkpoint. That
    checkpoint is committed with each block, but it is not a durability barrier
    either. The indexed height the service has already reported (`_health`,
    metrics, GraphQL) can therefore be ahead of what is durable, and can go back
    after a power loss.
  - **The loss is usually silent.** Most often the lost frames are simply
    absent from the WAL, or end in a torn final frame that a strict open
    truncates, and the service starts normally, with no error, at the older
    commit sequence. Only when the WAL ends in bytes that cannot begin the next
    frame (a complete frame that reached the device damaged, zeros, other data)
    does a default open refuse it (see `KASUMI_WAL_RECOVERY`). The startup
    warning logs the commit sequence, and the metrics export
    `kasumi_commit_sequence` and `kasumi_durable_sequence`: after an unclean stop,
    compare the new sequence and the indexed height with the last values
    scraped. Anything outside the database that recorded progress from an
    acknowledged write (GraphQL clients included, which may see heights go
    back) must tolerate the database being that far behind.
  - A clean shutdown (`SIGTERM`/`SIGINT`, handled from startup on, with later
    signals waiting for the first shutdown) and `flushWrites()` synchronize
    before they return, so with a released addon they leave no window. So does
    `prepare()`, the first time after index preparation and on every later call. A failed synchronization fences the writer: writes and storage reads
    fail (documents already in the repository's document cache can still be
    served), the GraphQL `_health` check reports the repository as not ready,
    `/metrics` reports `kasumi_open 0` and the unsynchronized commits, the fence
    is logged once with the commit sequence and the sequence the addon reported
    durable (also when the failure first shows at close), and the close error is
    logged with a non-zero exit. **Do not simply restart.** A reopen on the same
    running kernel can read the failed frames back from the page cache as if
    they were durable, and resume after them. When they later turn out missing
    on the device, a strict open refuses the WAL, and valid-prefix discards every
    commit after them, durable ones included.
    - Supervisors restart the service on their own. The shipped launchd job
      does so through `KeepAlive`, and every log rotation stops the process. So
      does any Compose service given a restart policy: the production Compose
      file gives its PostgreSQL services `restart: unless-stopped`, while the
      `combined-kasumi` service in `docker-compose.yml` sets none.
    - A fenced interval writer therefore writes the marker
      `<KASUMI_PATH>.fenced.json` beside the database directory, and synchronizes
      it, as soon as any call meets the fence (a read, a commit, a flush, a
      health check or the close), with the cause and the sequences. It does so
      while it still holds the writer lock. While the marker exists, every
      writer refuses to open the database, whatever its settings. A writer
      checks before it opens and again once it holds the lock, then releases the
      lock and refuses. Read-only opens still work. If the marker cannot be written, the log says
      so: stop the service yourself (`launchctl bootout
      system/org.polkaswap.indexer`, `docker compose stop`).
    - The marker narrows the hazard but does not remove it. Three cases leave
      no marker:
      - a writer killed after a failed background synchronization, before
        anything observed the failure, whose restart then looks like one after
        a crash;
      - a failed synchronization during a writer's own open, which the binding
        reports only as an open error;
      - a marker that could not be written.

      A writer whose marker appeared after its first check also runs native
      recovery before it refuses.
    - To resume: note the logged sequences; repair or replace the device;
      reboot, or otherwise make sure the page cache no longer holds the
      database's files; remove the marker; then start the service. Compare its
      commit sequence and indexed height with the logged ones, as after a power
      loss.
    - A per-commit writer (the default) fenced by a failed synchronization has
      the same hazard for its one unacknowledged commit. It writes no marker, so
      the shipped supervisors restart it on the same kernel: stop the service
      on the first `kasumi_open 0`.
  - Flushes and checkpoints inside Kasumi are ordered on the device but, like
    commits, may become durable only with the next synchronization.
- `KASUMI_WAL_RECOVERY=valid-prefix` (default `strict`). A strict open, like
  every Kasumi writer before these options, truncates a recognizable torn final
  frame and refuses a complete frame whose checksum is invalid, or any other
  bytes that cannot begin the next frame. With
  `valid-prefix` the service writer instead discards the whole WAL suffix that
  starts at the first invalid frame and opens. It is what restarts a service
  whose WAL a power loss left damaged under interval durability. **The discarded
  suffix can include acknowledged commits:** Kasumi cannot tell frames that never
  reached the device from damage to frames that were durable, so with
  per-commit durability this would discard commits that were reported durable.
  It is never implied by `KASUMI_DURABILITY`, and an interval writer asks the
  addon for strict recovery explicitly. Copy the database directory
  first, set it for the one restart, check the logged commit sequence and the
  indexed height, then remove it. Before opening, the service checks the WAL with
  a strict read-only open. When that check fails, it logs an error that
  valid-prefix may have discarded the tail; when it passes, a warning that
  nothing was discarded beyond a cut final frame, which a strict open truncates
  too.
- `KASUMI_READ_CACHE_BYTES` (default `0`, none): Kasumi's point-read cache for
  every repository handle the process opens, writer or read-only (the raw handles
  of the migration, copy and export commands do not take it). It changes memory
  use and read latency only, never results or durability. A released addon must
  bound the cache by the budget, with only Kasumi's own working buffers in
  addition; the first snapshot measured did not for large rows, so do not size
  memory limits from the budget alone until a release states its bound.

Only the combined service (`start:combined`) applies `KASUMI_DURABILITY` and
`KASUMI_WAL_RECOVERY`. Offline commands (migration, repairs, audit,
verification, copies, benchmarks) and the read-only recovery hold ignore both:
their writers commit durably one commit at a time and refuse a damaged WAL, and a
read-only handle never commits, synchronizes or truncates. Each non-default
setting needs a `kasumi-live-node` build that reads the corresponding option;
with an older addon the service refuses to start rather than silently run with
other semantics. `kasumi_sync_interval_ms` (0 for per-commit),
`kasumi_unsynced_commits`, `kasumi_commit_sequence` and `kasumi_durable_sequence`
(as the addon reports them) are exported with the repository metrics, and the
service logs a warning at startup whenever either non-default is active.

The following MacStadium/launchd instructions are a historical deployment
example. Pi now uses systemd on OVH. On the former host,
install `ops/run-combined.sh` as
`/Users/administrator/apps/polkaswap-indexer/run-combined.sh` and supervise it
with `ops/org.polkaswap.indexer.plist` under `/Library/LaunchDaemons`.
Install the bounded combined-log policy at the same time:

```sh
sudo install -d -o administrator -g staff -m 0750 \
  /Users/administrator/apps/polkaswap-indexer/logs
sudo install -o root -g wheel -m 0755 ops/run-combined.sh \
  /Users/administrator/apps/polkaswap-indexer/run-combined.sh
sudo install -o root -g wheel -m 0644 ops/org.polkaswap.indexer.plist \
  /Library/LaunchDaemons/org.polkaswap.indexer.plist
sudo install -o root -g wheel -m 0644 ops/org.polkaswap.indexer.newsyslog.conf \
  /etc/newsyslog.d/org.polkaswap.indexer.conf
sudo plutil -lint /Library/LaunchDaemons/org.polkaswap.indexer.plist
sudo newsyslog -nvv -f /etc/newsyslog.d/org.polkaswap.indexer.conf
sudo newsyslog -C -N -f /etc/newsyslog.d/org.polkaswap.indexer.conf
sudo launchctl bootout system/org.polkaswap.indexer 2>/dev/null || true
sudo launchctl bootstrap system /Library/LaunchDaemons/org.polkaswap.indexer.plist
```

Both stdout and stderr intentionally share `combined-launchd.log`. `newsyslog`
creates the replacement as `administrator:staff` mode `0640` and keeps five
100 MiB archives. On macOS, signal 31 is `SIGUSR2`: after renaming
the log, `newsyslog` signals the supervisor PID in `combined.pid`; the
supervisor sends `SIGTERM` to Node, waits for its graceful shutdown, and exits.
`KeepAlive` then starts a fresh supervisor with launchd descriptors opened on
the new pathname. Duplicate stop signals during that drain are ignored so Node
cannot be orphaned.

Verify the complete rotation handoff after installation:

```sh
log=/Users/administrator/apps/polkaswap-indexer/logs/combined-launchd.log
before=$(stat -f %i "$log")
old_pid=$(cat /Users/administrator/apps/polkaswap-indexer/combined.pid)
sudo newsyslog -Fv -f /etc/newsyslog.d/org.polkaswap.indexer.conf "$log"
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  new_pid=$(cat /Users/administrator/apps/polkaswap-indexer/combined.pid 2>/dev/null || true)
  [[ -n "$new_pid" && "$new_pid" != "$old_pid" ]] && break
  sleep 2
done
test "$(stat -f %i "$log")" != "$before"
sudo launchctl print system/org.polkaswap.indexer | grep 'state = running'
sudo lsof -a -p "$new_pid" -d 1,2
```

The final `lsof` output must name the current `combined-launchd.log`, not an
archived `.0` file. Never signal `api-4350.pid` separately: both PID files name
the same launchd supervisor.

The Postgres-to-Kasumi migrator installs a versioned capture generation under
`polkaswap_indexer_migration` before export. Source transactions are serialized
at their first `indexer_documents` statement and held through commit, so the
append-only 32-byte SHA-256 predecessor chain has the same order as commit
visibility without storing hexadecimal hashes twice as large in PostgreSQL.
Concurrent inserts, updates, and deletes—including inserts behind an already
exported keyset cursor—are replayed without a gap. Primary-key-changing updates
and source/change-log truncation are rejected. The migration database role must
be allowed to create its schema and triggers. Hashing uses PostgreSQL 16's core
`sha256(bytea)` function, so no extension-creation privilege is required.

For a low-downtime cutover, run with `KASUMI_MIGRATION_FOLLOW=true`, terminate
that follower, stop the old Postgres API/worker, then run once without follow
mode. Follow mode refuses an already sealed source, so a crash during final
publication must be recovered by rerunning final mode. Final mode takes an
exclusive source write fence, records an exact sealed high-water mark, replays
through that receipt, validates every compact index,
and exhaustively compares every PostgreSQL document and per-collection count in
bounded batches. Only then does it persist matching source/destination cutover
receipts and mark the Kasumi artifact `validated_complete`. A killed,
malformed, failed, or merely `in_progress` destination is refused by normal API,
worker, audit, and combined-process startup. The PostgreSQL capture objects
keep their original `rocksdb_*` names so an existing capture generation stays valid.

Migration export and change replay are bounded by both row count and encoded
bytes. PostgreSQL first returns only ordered identities and conservative JSON
sizes, then fetches that same prefix in a short repeatable-read snapshot; a
legal large history payload therefore cannot multiply a 5,000-row fetch into
unbounded Node memory. `KASUMI_MIGRATION_BATCH_BYTES` and
`KASUMI_CHANGE_REPLAY_BATCH_BYTES` default to the repository's 64 MiB write
limit and cannot exceed it. Row limits are capped at 10,000. Lower byte limits
are safe but must still fit the largest document present in the source plus the
4 KiB conservative canonical-envelope reserve.

PostgreSQL JSONB supports numeric precision that JavaScript and Kasumi documents cannot
represent. The first-release storage contract therefore rejects integer-valued
JSON numbers outside JavaScript's safe-integer range and rejects fractional
JSONB numbers unless their exact value equals the shortest decimal emitted by
the shared IEEE-754 representation. Numeric strings remain lossless and are not
subject to this IEEE-754 rule (normal indexed-field size limits still apply).
Numeric tokens are capped at 1,024 bytes to keep adversarial validation bounded.
PostgreSQL enforces this recursively with an immutable `CHECK`, and the
migrator and both verification modes read `data::text` and validate every
numeric token before `JSON.parse`; an unsafe source can never pass by comparing
two identically rounded values.

The PostgreSQL migrator writes ordinary format-2 compact documents/indexes
from the first row and requires `KASUMI_DOCUMENT_COMPRESSION=none`. It does not
create compressed recovery databases. There is no pre-v1 upgrade mode:
the migrator refuses a non-empty destination without its exact versioned
destination/run/source state. Rebuild an unversioned or incompatible artifact
from an empty path.

If the production disk cannot hold Postgres plus Kasumi at the same time, use a
dry run to inspect reclaimable secondary indexes:

```sh
yarn storage:reclaim:postgres-index-space
```

`POSTGRES_RECLAIM_MODE=large` selects the curated high-space indexes;
`POSTGRES_RECLAIM_MODE=all-secondary` selects every non-primary secondary
index. `POSTGRES_RECLAIM_EXTRA_DROP_INDEXES` and
`POSTGRES_RECLAIM_KEEP_INDEXES` accept comma-separated index-name overrides;
the keep list wins. Always inspect the dry-run output before supplying the
confirmation token.

Then explicitly disable dry-run mode to drop the selected large secondary
indexes while preserving the `(collection,id)` primary key used by the keyset
export:

```sh
POSTGRES_RECLAIM_DRY_RUN=false \
POSTGRES_RECLAIM_CONFIRM=DROP:indexer_documents-secondary-indexes \
yarn storage:reclaim:postgres-index-space
```

This is a migration tradeoff: Postgres remains authoritative, but some old
Postgres GraphQL queries may slow down until the Kasumi cutover is complete.
If you need to run a temporary Postgres-backed API after reclaiming indexes, set
`SKIP_POSTGRES_MIGRATION=true` so startup does not recreate the dropped indexes.
After the validated cutover is stable, stop change-log capture with:

```sh
yarn storage:cleanup:postgres-kasumi-capture
```

Cleanup uses the same process-wide advisory lock as the migrator, is
transactional, and refuses to run without a sealed validated cutover receipt.
It replaces the PostgreSQL `indexer_documents` writer guard with a
self-contained permanent post-cutover fence and freezes the retained receipt,
so ordinary updates, deletes, or truncation of capture state cannot reopen the
source. The append-only change table is retained for
analysis by default. Deleting only that table is a separate choice requiring
both `KASUMI_DROP_CHANGE_TABLE=true` and the exact acknowledgement
`KASUMI_DROP_CHANGE_TABLE_CONFIRM=DROP:polkaswap_indexer_migration.rocksdb_changes`;
the writer fence and cutover state still remain.

The capture protocol protects ordinary DML and `TRUNCATE`, not a privileged
`DROP TABLE`, `ALTER TABLE`, trigger disable, or direct catalog change. Restrict
DDL and trigger-management privileges to the migration operator; the runtime
worker role should have only the DML privileges it needs.

The one-shot `storage:repair:rocksdb-legacy-checkpoint` tool was removed with
RocksDB; it required a RocksDB destination and its applied receipts stay with
their databases (`git show 3ed713b:src/scripts/repair-rocksdb-legacy-checkpoint.ts`).
A legacy PostgreSQL history whose exact checkpoint `BLOCK` is missing can still
reach Kasumi through the migration; such a database needs that repair ported to
Kasumi (the projection logic in `src/worker/checkpointRepair.ts` and its tests
remain) before it is served. No current production database is known to need it.

Kasumi maintenance commands (`STORAGE_ENGINE=kasumi`, `KASUMI_PATH` and
`KASUMI_NATIVE_MODULE` set):

```sh
yarn storage:audit:kasumi
yarn storage:verify:kasumi
# backup: a verified copy of a stopped database into a new directory, with its own new receipt file
set -C   # never truncate an existing receipt
yarn storage:copy:kasumi backup /srv/indexer/kasumi /mnt/indexer-backups/kasumi-20261127 \
  > /mnt/indexer-backups/kasumi-20261127.receipt.json
# restore: copy only the backup that receipt pins, to a path that does not exist yet
yarn storage:copy:kasumi restore /mnt/indexer-backups/kasumi-20261127 /srv/indexer/kasumi-restored \
  /mnt/indexer-backups/kasumi-20261127.receipt.json
KASUMI_BENCHMARK_PATH=/path/to/offline/copy \
KASUMI_BENCHMARK_ITERATIONS=20 yarn storage:benchmark:kasumi
```

Audit, verification, copies and benchmarks open the database through Kasumi's
`ReadOnlyLiveDatabase` (the addon must include it): they write nothing, and
Kasumi refuses them while a writer holds the directory and refuses a writer
while they run. Stop `start:combined` first. The audit proves the exact format
marker, document/count metadata, exhaustive compact-index validation, and
worker lag from the finalized chain head, and reports the audited commit
sequence and allocated bytes. A sample is diagnostic only and cannot satisfy
the release gate. Ahead-of-finalized state and future-dated worker state are
invalid. Set `KASUMI_AUDIT_SKIP_CHAIN=true` only for an offline audit; configure
the lag and age bounds with `KASUMI_AUDIT_MAX_LAG_BLOCKS` and
`KASUMI_AUDIT_MAX_STATE_AGE_SECONDS`. Repeated point reads and worker write
comparisons use a bounded owned-clone cache; `KASUMI_DOCUMENT_CACHE_MAX=0`
disables it. Unindexed fallback queries also fail closed after
`KASUMI_QUERY_MAX_SCANNED_ROWS` documents instead of materializing and sorting
an unbounded collection; refine or index any query that reaches this guard.

`storage:copy:kasumi` keeps the source's shared read-only lock for the whole
copy. It claims the destination name as an empty directory, copies every
regular file into a private sibling, synchronizes it, compares SHA-256 file pins
of the source before and after and of the copy, opens the copy read-only beside
the source and compares the complete ordered key/value streams, and only then
renames the verified copy onto the empty claim. The final path never holds a
partial database; a failure removes only the staging directory and the empty
claim. Its JSON receipt records the commit sequence, the file pins, and `rows`,
`logicalBytes` and `stateSha256` in `kasumi-live-transfer`'s state digest
format (`kasumi-live-transfer export-read-only` reproduces it without a writer).
`restore` requires the backup's receipt and restores only the backup it
describes: the receipt must be complete, and the backup's path, files, sequence
and state must all match. It never
overwrites an existing directory, and it does not validate indexes: run
`storage:audit:kasumi` on a backup before relying on it.

A Stats/history writer is bound to its admitted path by its Kasumi transfer
receipt, so restore it at that path: stop the writer, rename the damaged
directory aside (never delete it), restore the pinned backup to the original
path, audit it, then start the writer. Restoring to a different path requires a
new, separately verified transfer receipt. Kasumi maintains its own files
inline; there is no separate compaction command. Benchmarking requires
`STORAGE_ENGINE=kasumi` with the live `KASUMI_PATH`, refuses that path and
opens an offline copy read-only.
Keep the old Postgres data directory until rollback is no longer required.

The recovery hold (`dist/src/scripts/serve-recovery-hold.js MANIFEST`) serves a
stopped database through `ReadOnlyLiveDatabase`. Its manifest uses
`schemaVersion: 2` with `kasumiPath` and the mandatory `kasumiSequence`, the
exact commit sequence to serve (Kasumi replays its log no further); unknown
fields are refused. Audit the database at that sequence before serving it. See
[`docs/kasumi-read-only-hold.md`](docs/kasumi-read-only-hold.md) for moving a
retained RocksDB hold onto Kasumi.

The public GraphQL runtime applies a 64 KiB HTTP/WS payload ceiling, disables
batching and multipart uploads, bounds query depth, expanded fields, aliases,
HTTP identities, total request rate, WebSocket connections, and operations per
connection, and disables introspection by default in production. Forwarding
headers are intentionally ignored; the local TLS proxy must reach the
loopback-published service from `docker-compose.production.yml`.
Because every proxied request has the proxy's raw socket identity, the Compose
contract sets the peer bucket equal to the process-wide ceiling; the TLS edge
must enforce its own client-IP request and WebSocket limits after replacing
untrusted forwarding headers. Direct deployments retain the stricter per-peer
defaults from the image.

Launch the hardened API and worker contract with externally managed service
configuration and immutable image evidence:

```sh
export POLKASWAP_INDEXER_IMAGE_REPOSITORY=registry.example/polkaswap-indexer
export POLKASWAP_INDEXER_IMAGE_DIGEST=<reviewed-64-hex-digest>
export POLKASWAP_MIGRATION_OWNER_DATABASE_URL=postgresql://pi_migration_owner:<owner-secret>@db.example/indexer?sslmode=verify-full
export POLKASWAP_API_DATABASE_URL=postgresql://pi_api:<api-secret>@db.example/indexer?sslmode=verify-full
export POLKASWAP_WORKER_DATABASE_URL=postgresql://pi_worker:<worker-secret>@db.example/indexer?sslmode=verify-full
export POLKASWAP_SORA_WS_ENDPOINT=wss://<controlled-verifying-primary>
export POLKASWAP_SORA_ARCHIVE_WS_ENDPOINT=wss://<independently-operated-archive>
export POLKASWAP_CHAIN_START_BLOCK=<reviewed-first-required-block>
export POLKASWAP_MOBILE_CONFIG_NEXUS_AVAILABLE=true
export POLKASWAP_MOBILE_CONFIG_NEXUS_SENDS_AVAILABLE=false
export POLKASWAP_MOBILE_CONFIG_POLKAMARKT_VISIBLE=true
export POLKASWAP_MOBILE_CONFIG_POLKAMARKT_MUTATIONS_AVAILABLE=false
export POLKASWAP_MOBILE_CONFIG_TAIRA_DEFAULT_VISIBLE=true
docker compose -f docker-compose.production.yml config --quiet
docker compose -f docker-compose.production.yml up -d
```

The five mobile capability values are required explicit production deployment
inputs; Compose validation fails if any value is missing or empty. The example
tester projection is `true,false,true,false,true` in the order shown above.
`MOBILE_CONFIG_NEXUS_SENDS_AVAILABLE=true` requires Nexus availability, while
Polkamarkt mutations require Polkamarkt visibility. Taira's remote default
remains independent because each mobile client applies the Nexus kill switch to
effective visibility. Keep send/mutation flags false until the external
candidate-bound release admission authorizes them; the public production smoke
validates presence, boolean shape, and these prerequisite relationships. Remote
capabilities never replace the mobile client's local signing and rollout gates.

Never run an unqualified `docker compose ... config` after exporting database
credentials because its rendered output contains the interpolated URLs. Use
`config --quiet` for validation. For a human-readable manifest review, run
`docker compose -f docker-compose.production.yml config --no-interpolate`
before loading secrets, then inspect the unresolved variable references.
`config --quiet` validates required inputs but cannot compare secret values;
the one-shot credential preflight is the fail-closed URL and live-session role
and privilege check and runs before every schema migration.
Production services retain four minutes of graceful-stop time—longer than the
internal 30-second shutdown deadline—and use bounded local log rotation.
The production worker overrides the image's API healthcheck with
`dist/src/scripts/worker-health.js`. This probe has no HTTP or API-container
dependency. It uses the worker's existing `DATABASE_URL` to require the exact
immutable SORA mainnet anchor, a strictly shaped `chainState`, and the exact
matching `BLOCK` snapshot. The state height/hash/timestamp must be coherent with
the anchor, and its timestamp may be at most 300 seconds old or 30 seconds
ahead. PostgreSQL connection, statement/query, and cleanup waits are bounded;
the 4-second hard process deadline remains below the 5-second container timeout.
Diagnostics contain only fixed failure codes and never include the database URL
or raw driver error text.

Before starting this worker against a legacy database without `chainIdentity`,
run the direct PostgreSQL preflight in [the release checklist](docs/release-checklist.md#legacy-database-identity-preflight).
The audited historical `BLOCK` row can expire under the worker's 31-day
retention policy. A healthy current checkpoint does not prove that the row is
still present; recover it from a verified backup or backfill an empty parallel
database before cutover.

During rollout, confirm worker health independently of GraphQL:

```sh
docker compose -f docker-compose.production.yml exec worker \
  node dist/src/scripts/worker-health.js
docker inspect --format '{{json .State.Health}}' <worker-container>
```

An empty database, an incomplete first block, a stopped or stale worker, a
future clock, a malformed row, or a snapshot that does not exactly match
`chainState` is intentionally unhealthy. The public API production smoke is a
separate release gate and must not replace this database-backed worker check.

Run `yarn audit:dependencies` for the complete dependency graph and
`yarn audit:dependencies:production` for the shipped runtime graph. Both fail on
security advisories at low severity or higher; `--no-deprecations` only excludes
non-security registry maintenance notices from the gate.

For every production deployment, run the smoke check against the public GraphQL
endpoint:

```sh
POLKASWAP_INDEXER_BASE_URL=https://pi.soramitsu.io/graphql yarn smoke:production
```

The smoke query requires `_health` to identify this service as
`serviceId=pi.soramitsu.io`, `ecosystem=sora2`, `chainId=sora:mainnet`,
`network=mainnet`, `schemaVersion=1`, `readOnly=true`, and
`publicBaseUrl=https://pi.soramitsu.io/graphql`. It intentionally fails if the
route points at the TON or Solana indexer contracts. Production smoke always
requires an available, ready, running, startup-complete worker with internally
consistent finalized, indexed, lag, heartbeat, and commit-time details.

The same request requires the exact reviewed genesis in `_health`, a strictly
shaped immutable `chainIdentity`, and a `chainState` containing the same genesis,
a positive block height, its nonzero lowercase 32-byte hash, and its chain
timestamp. `_health` must reproduce that checkpoint exactly, and the latest
filtered `BLOCK` snapshot must have ID `block-<height>` and the same timestamp.
The checkpoint may be at most 300 seconds old or 30 seconds ahead of the smoke
clock. Static `chainId`/`network` labels alone never satisfy the contract. The
client refuses
redirects, uses a 10-second total deadline, accepts exact JSON media types
(including `application/graphql-response+json`), and caps decoded responses at
1 MiB. Diagnostic overrides are bounded by 60 seconds, 5 MiB, and one hour via
`POLKASWAP_INDEXER_SMOKE_TIMEOUT_MS`,
`POLKASWAP_INDEXER_SMOKE_MAX_RESPONSE_BYTES`, and
`POLKASWAP_INDEXER_SMOKE_MAX_INDEXER_AGE_SEC`. The path from the partial mode Pi serves today to this smoke passing is in [full-service acceptance](docs/full-service-acceptance.md).

The worker's `workerLastSuccessfulIndexTimestamp` heartbeat obeys the same
300-second/30-second window as the checkpoint.

The same request reads `indexerCapabilities`, so the smoke needs a deployed
schema that exposes every `IndexerCapabilities` field; an older schema fails
GraphQL validation and is reported as missing those fields. Its `indexedBlock`
and `indexedBlockHash` must equal the `chainState` checkpoint exactly. That root
reads the checkpoint after the shared view, so a block landing mid-request can
move it ahead; such movement, and server errors that ask for the complete query
to be retried (`CHECKPOINT_VIEW_UNAVAILABLE`, a changed core view), are retried
with a fresh request, at most three requests within the one total deadline. A
moved response must still satisfy every other check before it is discarded, and
a later checkpoint lower than one already observed fails. `entitlementsReady` must
be false: no schema v1 mode certifies entitlements. A fully healthy service must
report `mode` `legacy` (with a null `policyHash`) or `full-recovery` (with a
pinned nonzero `policyHash`) and statistics, history, current and core views
ready.

The `canonical-stats-history` partial mode keeps `_health.ok=false` by design,
so the default smoke fails there and its message names the partial mode, its
readiness flags, its reason and the worker state instead of asking for a
redeploy (free-form worker error text is never printed). To verify that partial
mode deliberately, set
`POLKASWAP_INDEXER_SMOKE_EXPECTED_MODE=canonical-stats-history`: the smoke then
requires `ok=false`, `policyHash` equal to the shipped recovery policy
commitment
`0x1f4e11427a9c0a61a4868af40c9e0bdf263bb44a9ee59886a537c52164f3cdbb`
(see `docs/post-fork-recovery-20261031.md`), `statsReady` and `historyReady`
true, `currentViewsReady` false, and every other worker, identity and
freshness check above, and prints a distinct
`smoke ok in the canonical-stats-history partial mode` line. It rejects a
service that reports `ok=true` under that override. The only accepted values
are `full` (the default) and `canonical-stats-history`. The container
healthcheck pins `full`, so the override never turns a partial-mode container
healthy. Like the full smoke, this trusts the endpoint for which branch it
indexed; independent canonical-chain evidence comes from the attested
`soraRpcControls` below.

Current checkpoint fields share one bounded read per GraphQL execution context.
`_health`, explicit `chainState`/`chainIdentity` reads, and the stock-only latest
`BLOCK` connection (`first: 1`, `TIMESTAMP_DESC`, exact `type.equalTo: BLOCK`)
bypass the cross-request TTL cache. The API reads the actual persisted documents
between state and worker-status fences, retrying only observed movement at most
three times. Continued movement returns `CHECKPOINT_VIEW_UNAVAILABLE`; a caller
may issue a new bounded request. A stable disagreement remains unhealthy, and
missing or mismatched persisted BLOCK evidence cannot produce healthy status.
Historical connections retain their existing cache behavior. All capture and
retry reads consume the operation's existing materialization budget.

Production release evidence is tracked in
`scripts/production-deployment-evidence.json`. The committed manifest must stay
blocked on `production-deployment-evidence-missing` and
`live-production-smoke-failing` until the current public smoke passes and an
operator records the deployed image digest, git commit, deployment id, PI health
response, the exact five-boolean public `mobileConfig` readback, and live smoke
timestamp for the intended release. The attested health
response must
contain the exact SORA mainnet genesis hash
`0x7e4e32d0feafd4f9c9414b0be86373f9a1efa904809b683453a9af6856d38ad5`,
a positive safe-integer indexed block, its canonical nonzero lowercase 32-byte
hash, and an integer Unix-seconds checkpoint timestamp no more than 300 seconds
before or 30 seconds after `smokePassedAt`. The same record must include exact
`soraRpcControls`: canonical credential-free `wss` URLs on distinct non-public
hosts, the roles `locally-controlled-verifying-archive` and
`independently-operated-verifying-archive`, successful exact identity preflight,
and `height-hash-scale-block-events-timestamp` raw payload agreement. Public
`*.sora.org` convenience nodes are useful for diagnostics but cannot satisfy
that production trust attestation. Because the loopback service cannot
derive end-client identities behind the local proxy, the same record must attest
that the TLS edge terminates TLS, overwrites untrusted forwarded-client headers,
enforces 600 HTTP requests per client per 60 seconds, permits at most 600
WebSocket upgrades per client per 60 seconds, and caps concurrent WebSockets at
16 per client.

Prepare and test the evidence template before deployment:

```sh
yarn test:deployment-evidence-template
yarn generate:deployment-evidence-template --output build/reports/production-deployment-evidence-template.json
yarn test:deployment-evidence-audit
```

Deploy the reviewed image with its immutable digest on the provisioned target.
After the migration, API, worker, and internal health pass, route the public
endpoint to that candidate while keeping the previous service available for
rollback. Run the public smoke against the routed candidate, record the observed
health, five mobile booleans, image digest, deployment identity, RPC/TLS
controls, and smoke timestamp in operator-attested evidence, then run the ready
audit before declaring the deployment ready or enabling mobile release flags:

```sh
POLKASWAP_INDEXER_BASE_URL=https://pi.soramitsu.io/graphql yarn smoke:production
yarn audit:deployment-evidence --require-ready
```

### Pruned primary timestamp verification

A local pruned SORA primary remains authoritative for canonical hashes and
finality. If historical `timestamp.now.at` explicitly reports `State already
discarded`, identity and checkpoint checks may read that exact hash from the
configured `SORA_ARCHIVE_WS_ENDPOINT`. The archive must independently prove the
reviewed mainnet genesis and history anchor, and the timestamp must still match
the audited anchor or stored checkpoint. Connection failures, unknown hashes,
malformed timestamps, and conflicting identity never trigger this fallback.
All archive connection and query operations retain their existing time bounds.

The startup identity preflight also treats Substrate's
`Trie lookup error: Invalid state root: 0x…` at the history anchor as
unavailable state. The default primary `wss://mof2.sora.org` and
`wss://ws.mof.sora.org` answer this way because they no longer hold pre-fork
state at block 26,872,383, so a worker on the default primary needs
`SORA_ARCHIVE_WS_ENDPOINT=wss://mof2.sora.org/archive` to pass the preflight.
Without a separate archive, startup stops with an error that names the
missing setting. The archive gets no further fallback, and other trie errors
such as `Incomplete database` stay fatal. Checkpoint timestamp checks during
indexing still fall back only on `State already discarded`. Passing the
preflight does not make those nodes a backfill source: indexing still reads
each block's runtime version from the primary, which they refuse for
pre-fork blocks (`:code hash not found`). Backfill from an earlier
`CHAIN_START_BLOCK` needs a primary that holds that state, such as the
archive itself.

This timestamp fallback does not permit replay through a pruned primary:
`fetchBlockByHash` still requires primary/archive agreement on the complete
block, events, and timestamp. A restored checkpoint older than the primary's
retention therefore needs an explicitly approved historical recovery primary.
Keep that replay isolated from public routing, record the temporary endpoint,
and retain all identity and payload checks. A return to a pruned primary remains vulnerable to the next gap beyond its
retention. Use the approved archival endpoint for durable worker reads unless
a local node retains the full required recovery history. API/database placement
and the frontend RPC endpoint can remain local. Two handles to the same archive
retain consistency checks but do not provide independent operator verification.
Verify fresh progress and complete API qualification before public cutover.


Pi runs on the approved OVH host `141.94.30.127` (`mof-ovh`) since 6 November
2026; the earlier MacStadium host `207.254.29.218` (MOF1) no longer serves it. Since
8 November 2026 at 11:16:18 UTC, nginx routes the public API to
`pi-canonical-stats-live.service` on `127.0.0.1:4039/graphql`. The service
runs as `pi-indexer` under `/srv/services/pi-stats-recovery-20261107`, using
`release-v3-calendar`, `data/candidate` and `worker-v3-cache2/live.env`. The switch
receipt is `evidence/public-nginx-switch.json` under that directory.

The live unit’s `90-calendar.conf` drop-in selects the corrected historical
projection. Its additional preflight validates the runtime manifest. To roll back
the binary, use the retained base unit and the same current database.

The rollback unit is `/etc/systemd/system/pi-canonical-hold.service`, running as `pi-indexer` from
`/srv/services/pi/release`. It launches
`/srv/services/pi/release/dist/src/scripts/serve-recovery-hold.js` with
`/srv/services/pi/admission/hold-manifest.json`, serving `127.0.0.1:4010/graphql`
for rollback to the audited prefix through block 28,191,816. Its database is
`/srv/services/pi/data/canonical`; the unit verifies its admitted file manifest
before opening it read-only.

Keep any future recovery candidate private until its data and API checks
pass, and use the bounded canonical archive at `wss://mof2.sora.org/archive`
under [the archive gateway procedure](docs/archive-gateway.md), never the
retained abandoned-fork node's unbounded head.

The approved OVH MOF2 node (`51.161.218.175`, `wss://mof2.sora.org`) uses
`--state-pruning archive-canonical --blocks-pruning archive-canonical`, retaining
both canonical state and blocks.

### Pi host capacity safeguards

The former MacStadium deployment used a five-minute capacity and
explicit-retirement guard, maintenance free-space preflights, and supervised
log rotation. [Host storage safeguards](docs/host-storage-safeguards.md) retains
that historical policy. The current OVH hold uses systemd journal logging,
`MemoryHigh=5G`, `MemoryMax=6G`, and a read-only `/srv/services/pi` mount policy.

The [canonical statistics/history mode](docs/canonical-stats-history.md)
preserves full-recovery admission requirements, exposes partial capabilities and
never certifies point or burn entitlements. Independently qualify each new
private clone before running its initializer or worker.
