# Full-service acceptance: from the partial mode to full service

This is an operator document. It describes how production gets from the
partial mode that `https://pi.soramitsu.io/graphql` serves today to full-service
acceptance. Writing it changed no service, database, pull request or deployed
file.

- Written on 28 November 2026 (workstation date, UTC−11). The live observation
  in §3.2 is stamped in UTC.
- Code references are to `master` at `581e557` unless another commit is named,
  in the form `path:line`. Branches called "local" were read in the working
  clone; none of them had a remote-tracking ref there.
- Every statement carries one of three standings:
  - **Implemented**: in the code at the cited line, or recorded as deployed in
    the cited document.
  - **Proposed**: designed here or on a branch; not run against production.
  - **Not established**: could not be verified for this document. The text says
    what would establish it.

## 1. Position and summary

### 1.1 The owner's position (27–28 November 2026)

Source: the description of draft PR #18 ("Owner decision (2026-11-27)") and the
brief for this document.

- The partial mode on `https://pi.soramitsu.io/graphql` was **not intended**.
  Production must return to **full service**. Wallet clients keep refusing the
  partial mode.
- The **default production smoke stays full-service**: it fails on
  `_health.ok=false`.
- The **Docker health check stays pinned to full**, so a partial-mode container
  never reports healthy.
- PR #18 stays a **draft**. Its `canonical-stats-history` option is an operator
  diagnostic. It is not acceptance.

### 1.2 Summary

- **Implemented.** `_health.ok` is `!statsOnly && statsPipelineReady`
  (`src/graphql/resolvers.ts:2130-2134`). `statsOnly` is the durable Stats
  admission row in the database (`src/stats-recovery.ts:111-122`). A database
  that carries that row can never report `ok=true`, however fresh its worker is.
- **Implemented, observed.** Pi serves `mode: canonical-stats-history` with
  `_health.ok=false`, a ready worker at lag 0, statistics, history and core
  views ready, current views and entitlements not ready (§3.2).
- **Consequence.** Full service is not a setting on the running writer. It needs
  a different database: a `full-recovery` database built by an isolated replay
  from block 1 under the pinned recovery policy (§2.4, §4 items 1–2).
- **Not established.** Whether that replay exists in a usable state, whether it
  fits on the available storage, and which code line can run it through the
  runtime upgrades enacted since the recovery (§4 items 2–3).
- **Open decision.** `indexerCapabilities.entitlementsReady` is the constant
  `false` in every mode (`src/stats-recovery.ts:44`, `:422`). The Polkaswap
  frontend's entitlement gate, as read in the neighbouring checkout, requires
  `true`. The owner has to decide whether entitlement certification is part of
  full-service acceptance (§4 item 4, §6 Gate 1).
- **In-flight work.** The Stats backlog layer, the Kasumi conversion of the
  rollback hold and PRs #19/#21 do not change the served mode. §5 says what each
  one feeds.
- The acceptance path in §6 is **proposed**. Its checks come from existing code
  and documents. Its ordering is this document's.

## 2. What "full service" means in code

### 2.1 `_health.ok`

**Implemented**, `src/graphql/resolvers.ts:2083-2162`.

| Term | Definition | Where |
| --- | --- | --- |
| `ok` | `!statsOnly && statsPipelineReady` | `src/graphql/resolvers.ts:2134` |
| `statsOnly` | `await statsRecoveryAdmission(context.repository)`: the validated `updatesStreams/canonicalStatsHistoryAdmission-v1` row, or `null` when the row is absent | `src/graphql/resolvers.ts:2130`, `src/stats-recovery.ts:12`, `:111-122` |
| `statsPipelineReady` | `readiness.ok && checkpointCoherent && checkpointFresh && workerCheckpointCoherent` | `src/graphql/resolvers.ts:2131` |
| `readiness.ok` | `repositoryReady && worker.ready === true` | `src/readiness.ts:195` |
| `worker.ready` | lifecycle `running`, startup complete, finalized head and indexed block known, lag within `maxLagBlocks`, last successful index within `maxStalenessSeconds` | `src/readiness.ts:132-142` |
| thresholds | `WORKER_READINESS_MAX_LAG_BLOCKS` default 25; `WORKER_READINESS_MAX_STALENESS_SECONDS` default 120, minimum 30 | `src/config.ts:727-730`, passed in at `src/server.ts:289-292` |
| `checkpointCoherent` | the stored `chainIdentity` and `chainState` are valid and coherent with each other, and the latest `BLOCK` snapshot is exactly `block-<height>` with the checkpoint's timestamp | `src/graphql/resolvers.ts:2088-2123` |
| `checkpointFresh` | the checkpoint timestamp is at most 300 s old and at most 30 s ahead | `src/graphql/resolvers.ts:2062-2063`, `:2124-2125` |
| `workerCheckpointCoherent` | the worker's `latestIndexedBlock` equals the stored checkpoint height | `src/graphql/resolvers.ts:2126-2129` |

Notes:

- The resolver returns `statsPipelineReady` and `checkpointCoherent`
  (`src/graphql/resolvers.ts:2135-2136`), but the public `Health` type does not
  declare them (`src/graphql/schema.ts:65-91`). A client cannot query them on
  `master`. They are internal inputs to `ok` and to `indexerCapabilities`.
- `src/server.ts` computes no health. It supplies the repository, the worker
  status provider and the thresholds to each execution
  (`src/server.ts:276-294`). The combined entry point passes the live indexer as
  that provider (`src/combined.ts:49-51`).
- The read-only hold reports a stopped worker by construction
  (`src/recovery-hold.ts:46-57`, started at
  `src/scripts/serve-recovery-hold.ts:23-30`), so its `ok` is false
  (`src/readiness.ts:132`). That is by design
  (`docs/post-fork-recovery-20261031.md:385-389`).
- No code path on `master` deletes the admission row. The Stats writer may write
  only the streams listed at `src/stats-recovery.ts:190-191` and may delete
  from no update stream (`src/stats-recovery.ts:254-258`). The row is built in
  one place, the seed step at `src/stats-recovery-admission.ts:107-108`.

### 2.2 `indexerCapabilities`

**Implemented**, `src/stats-recovery.ts:410-427`. The resolver passes
`statsPipelineReady` as `workerReady` (`src/graphql/resolvers.ts:2336-2337`).
The schema type is at `src/graphql/schema.ts:50-63`.

| Field | Value | Where |
| --- | --- | --- |
| `mode` | `canonical-stats-history` when the Stats admission row exists; otherwise `full-recovery` when `updatesStreams/burnRecoveryIdentity-v1` exists; otherwise `legacy` | `src/stats-recovery.ts:414-418` |
| `policyHash` | the admitted policy's `policyHash` in either recovery mode; `null` in `legacy` | `src/stats-recovery.ts:415-417` |
| `statsReady`, `historyReady` | a stored checkpoint exists and `workerReady` | `src/stats-recovery.ts:419` |
| `currentViewsReady` | `false` whenever the Stats admission exists; otherwise the same as `statsReady` | `src/stats-recovery.ts:420` |
| `coreViewsReady` | in Stats mode: a `ready: true` core reconciliation receipt at exactly the current checkpoint, with `workerReady`; otherwise the same as `statsReady` | `src/stats-recovery.ts:421`, `:329-341` |
| `entitlementsReady` | the constant `false`, in the type and in the returned value | `src/stats-recovery.ts:44`, `:422` |
| `indexedBlock`, `indexedBlockHash` | the stored checkpoint | `src/stats-recovery.ts:423` |
| `reason` | one of two fixed strings, chosen by mode | `src/stats-recovery.ts:424-425` |

The comment above the function states the limit: "no current code path can
certify the missing external entitlement gate" (`src/stats-recovery.ts:409`).
`docs/canonical-stats-history.md:72-74` says the same: `entitlementsReady` is
false in every currently implemented mode.

### 2.3 What the partial mode withholds

**Implemented** on `master`:

| Withheld | Mechanism | Where |
| --- | --- | --- |
| `accountMeta`, `accountPointSystems`, `xorBurns`, `referrerRewards` | rejected as entitlement collections | `src/stats-recovery.ts:348`, `:367` |
| `tonswapBurnSnapshot` | `assertEntitlementQueriesAvailable` | `src/graphql/resolvers.ts:2223`, `src/stats-recovery.ts:344-346` |
| Soratopia point ownership and point queries | `pointsQueryIdentity` refuses a Stats database | `src/points-recovery.ts:428-429` |
| `orderBookOrders`, `markets`, `accountPositions`, `accountLiquiditySnapshots`, `stakingStakers`, `stakingValidators`, `vaults` | only the core collections `assets`, `poolXYKs`, `orderBooks` pass the current-view guard | `src/stats-recovery.ts:265`, `:349-350`, `:372-374` |
| update streams other than `chainState`, `chainIdentity` and the core streams `price`, `apy`, `assetRegistration` | rejected | `src/stats-recovery.ts:266`, `:368-374` |
| account creation counts | stored and returned as `null`; filters and ordering on them rejected | `src/stats-recovery.ts:208-210`, `:353-360`, `src/graphql/resolvers.ts:2391-2392` |
| entitlement, point and referral writes | the Stats writer cannot write outside its collections | `src/stats-recovery.ts:184-198` |

The deployed line serves more than `master` does in Stats mode, for example
`publicBurnActivity`, `publicTonswapCampaignActivity` and closed-vault wallet
history (`AGENTS.md:47-69`). Those fields are not in
`master`'s schema (`src/graphql/schema.ts:987-1024`). They add public totals and
history. They do not change `mode`, `ok`, `currentViewsReady` or
`entitlementsReady`: the same formulas are in the local commit `8e0f3d9`, which
the Stats backlog report names as the deployed base
(`src/graphql/resolvers.ts:2159-2163` and `src/stats-recovery.ts:457-474` at
that commit).

### 2.4 Only `full-recovery` can be healthy at today's head

**Implemented.**

- A worker without a pinned recovery policy stops at startup once the finalized
  head is past the recovery checkpoint, block 28,191,817
  (`src/worker/chain.ts:2958-2960`, `src/burn-recovery.ts:7-10`). The chain head
  is far past it (§3.2). A `legacy` database therefore has no running worker,
  and `readiness.ok` fails.
- A worker without a Stats admission refuses a database that carries one
  (`src/worker/chain.ts:2963`, `src/stats-recovery.ts:125-127`). A Stats
  database refuses any full-recovery identity
  (`src/stats-recovery.ts:147-149`). The running Stats database cannot be
  converted in place.
- A full-recovery database must start empty: "Recovery requires an isolated
  empty database, not a rewound checkpoint" (`src/worker/chain.ts:3460-3461`).
  The point replay must start at block 1 and cannot be retrofitted onto an
  existing checkpoint (`src/points-recovery.ts:150`, `:157`).
  `docs/soratopia-recovery.md:7` and `docs/burn-recovery.md:23-30` say the same.

So, in code, full service at the current head means: a `full-recovery` database,
built by an isolated replay from block 1 under the pinned recovery policy, with
its worker at the head. Then `ok=true`, `mode=full-recovery`, a non-null
`policyHash`, and statistics, history, current and core views ready.
`entitlementsReady` stays `false` (§2.2).

### 2.5 The default production smoke

**Implemented**, `src/scripts/production-smoke.ts`; run as
`yarn smoke:production` (`package.json:49`).

- Target: the first argument, else `POLKASWAP_INDEXER_BASE_URL`, else
  `https://pi.soramitsu.io/graphql` (`src/scripts/production-smoke.ts:79`,
  `:706`).
- One request reads `_health`, `mobileConfig`, `chainIdentity`, `chainState` and
  the latest `BLOCK` snapshot (`src/scripts/production-smoke.ts:98-152`). It
  does not read `indexerCapabilities`.
- It throws unless `health.ok === true`
  (`src/scripts/production-smoke.ts:490-494`). The unit test for that is
  `tests/production-smoke.spec.ts:702-708`.
- It then requires the service identity, a ready running worker with consistent
  lag, the five `mobileConfig` booleans, an exact `chainIdentity` and
  `chainState`, the matching `BLOCK` snapshot, and a checkpoint at most 300 s
  old or 30 s ahead (`src/scripts/production-smoke.ts:495-548`, `:551-572`,
  `:642-701`).
- It has no notion of a mode and no option that accepts `ok=false`.
- Three bounded overrides exist: `POLKASWAP_INDEXER_SMOKE_TIMEOUT_MS`,
  `POLKASWAP_INDEXER_SMOKE_MAX_RESPONSE_BYTES` and
  `POLKASWAP_INDEXER_SMOKE_MAX_INDEXER_AGE_SEC`, the last up to one hour
  (`src/scripts/production-smoke.ts:83-88`, `:591-610`). An acceptance run uses
  none of them (§7).

`README.md:820-848` and `docs/release-checklist.md:197-211` describe the same
contract.

### 2.6 The Docker health check

**Implemented**, `Dockerfile:84-85`. The image `HEALTHCHECK` spawns
`dist/src/scripts/production-smoke.js` against
`http://127.0.0.1:${PORT}${GRAPHQL_PATH}` with a 4,000 ms deadline and
propagates its exit status. A container is healthy only when the full smoke of
§2.5 passes on loopback. A partial-mode container is unhealthy.
`scripts/audit-deployment-manifest.sh:204-212` enforces the shape of that
command, and `scripts/test-deployment-manifest.sh:133-155` holds the negative
tests.

- The health check passes the container environment through
  (`...process.env`, `Dockerfile:85`), so the three overrides of §2.5 reach it.
  On `master` none of them can accept `ok=false`.
- In the Compose production topology the API container inherits this check and
  the worker container replaces it with the database-only
  `dist/src/scripts/worker-health.js`
  (`docker-compose.production.yml:38-40`, `:89-94`; `README.md:784-793`).
- **Not established.** Pi is documented as systemd units, not containers
  (`AGENTS.md:26-29`, `:89-93`). Whether any container runs in production, and
  therefore how "the Docker health check healthy in full mode" is observed
  there, is not recorded in this repository. §7 gives the equivalent command.

### 2.7 Draft PR #18

Branch `origin/hotfix/pi-smoke-partial-mode-20261125`, head `d1b3444`; open,
draft, base `master` (read with `gh pr view 18` and
`git diff origin/master...origin/hotfix/pi-smoke-partial-mode-20261125`). Line
numbers below are in `src/scripts/production-smoke.ts` at `d1b3444`.

- The default mode is `full` (`:478-484`). It still throws on `ok !== true`,
  with a diagnosis in place of redeploy advice (`:621-624`, `:576-594`).
- It reads `indexerCapabilities`. In `full` it requires `mode` `legacy` or
  `full-recovery`, a null `policyHash` for `legacy` and a non-null one for
  `full-recovery`, and statistics, history, current and core views all true
  (`:123`, `:749-761`).
- In every mode it requires `entitlementsReady === false` (`:730-733`).
- `POLKASWAP_INDEXER_SMOKE_EXPECTED_MODE=canonical-stats-history` requires
  `ok=false`, the shipped policy commitment, statistics and history ready and
  current views false, and prints a distinct line (`:611-620`, `:735-748`).
  This is the operator diagnostic. It confirms which partial mode is deployed.
  It is not acceptance.
- The `Dockerfile` change adds `POLKASWAP_INDEXER_SMOKE_EXPECTED_MODE:'full'` to
  the health check's environment, and the manifest audit requires that literal
  with a negative test. The pin matters only once the variable exists: without
  it, a container environment could select the diagnostic and turn a
  partial-mode container healthy.

The PR is not merged. Nothing in it is in force on `master`.

### 2.8 `master` is not the deployed line

- **Implemented.** `master` has no Kasumi storage code (the only mentions are in
  `AGENTS.md`), no `publicBurnActivity` and no runtime-upgrade input: the
  recovery decoder accepts a block only under a metadata witness in the admitted
  policy (`src/recovery-metadata.ts:14-18`, `:34-37`).
- **Recorded, not verified here.** PR #18's description states that
  `pi-canonical-stats-live.service` runs `STORAGE_ENGINE=kasumi`, was started on
  21 November, and that "that release's source is in no GitHub ref". The Stats
  backlog report names the deployed writer base as local commit `8e0f3d9`
  (branch `codex/bridge-history-runtime-142-20261120`). No remote branch
  contains `8e0f3d9` (`git branch -r --contains 8e0f3d9` is empty).
- **Consequence.** A release built from `master` cannot open the running
  writer's Kasumi database. With the admitted policy, whose final witness is
  open-ended, a recovery worker fails closed at block 28,343,401, the first
  block executed by spec 141, as the Stats writer did on 13 November
  (`docs/recovery-runtime-upgrades.md:6-9` and
  `docs/reports/runtime-141-restoration-20261115.md:1-38` at `8e0f3d9`). The
  reviewed way through, the runtime-upgrade input
  (`src/recovery-runtime-upgrades.ts`), exists only on the local line. This was
  read from those reports, not tested for this document.

## 3. What Pi serves now

### 3.1 Recorded in documents

| Fact | Source |
| --- | --- |
| The shipped Polkaswap configuration sets `POLKASWAP_INDEXER_ENDPOINT` to `https://pi.soramitsu.io/graphql`, on OVH host `141.94.30.127` | `AGENTS.md:23-25` |
| Since 8 November nginx routes the public API to `pi-canonical-stats-live.service` on `127.0.0.1:4039`, user `pi-indexer`, under `/srv/services/pi-stats-recovery-20261107` | `AGENTS.md:25-29`, `README.md:947-952` |
| "Its admission covers canonical statistics and history. Entitlements and full recovery remain uncertified." | `AGENTS.md:29-31` |
| Since 9 November the writer runs on Kasumi, database `kasumi-20261109/data/live`; the RocksDB `data/candidate` is retained for rollback; `kasumi-20261109/rollout/cutover.py rollback` restores the original writer | `AGENTS.md:37-45` |
| Later drop-ins extend coverage on the same database: public Burn activity from block 28,194,044, closed-vault wallet history, the sealed TONSWAP campaign interval | `AGENTS.md:47-61` |
| "Account points, burn claims and TS estimates require separately certified history." | `AGENTS.md:68-69` |
| The rollback hold `pi-canonical-hold.service` serves the audited prefix through block 28,191,816 on `127.0.0.1:4010`, read-only | `AGENTS.md:89-93`, `:108-110`; `README.md:958-964` |
| The Stats mode "does not replace the independent full-history replay or certify recovery entitlements"; `_health.ok` stays false for it | `docs/canonical-stats-history.md:3-5`, `:75-76` |
| The Stats database's history is the retained canonical prefix plus the suffix. Neither claims every block since genesis is present | `docs/canonical-stats-history.md:35-37`, `docs/post-fork-recovery-20261031.md:268-270` |
| Before public activation, the frontend must enforce a network-only capability check before points, burns, referral scoring and TONSWAP claims | `docs/canonical-stats-history.md:96-101` |
| Any future candidate stays private until its data and API checks pass; a preparation receipt does not authorize promotion | `AGENTS.md:116-118`, `README.md:966-969` |
| The committed deployment evidence is `blocked` on `production-deployment-evidence-missing` and `live-production-smoke-failing` | `scripts/production-deployment-evidence.json:6-11`, `README.md:861-867` |

`docs/kasumi-read-only-hold.md` is not on `master`. It exists on the local
branches `claude/kasumi-only-storage-20261127` and
`claude/kasumi-hold-qualification-20261128` (§5).

### 3.2 Observed

One read-only request, no authentication:

```sh
curl -sS -X POST https://pi.soramitsu.io/graphql \
  -H 'content-type: application/json' \
  -H 'accept: application/graphql-response+json, application/json' \
  -H 'cache-control: no-store' \
  -H 'origin: https://polkaswap.io' \
  --data-binary '{"query":"query FullServiceAcceptanceObservation { _health { ok repositoryReady service serviceId schemaVersion ecosystem chainId network publicBaseUrl readOnly genesisHash latestIndexedBlock latestIndexedBlockHash latestIndexedAt workerAvailable workerReady workerReadinessReason workerLifecycle workerStartupComplete workerLatestFinalizedBlock workerLatestIndexedBlock workerLag workerLastSuccessfulIndexTimestamp workerLastError workerLastErrorTimestamp } indexerCapabilities { schemaVersion genesisHash policyHash mode statsReady historyReady currentViewsReady coreViewsReady entitlementsReady indexedBlock indexedBlockHash reason } }"}'
```

Response at `2026-11-29T08:29:27Z` (the server's `Date` header), HTTP 200 from
`141.94.30.127` in 1.07 s. Headers of note:
`content-type: application/graphql-response+json; charset=utf-8`,
`access-control-allow-origin: https://polkaswap.io`, `vary: Origin`. Body:

```json
{"data":{"_health":{"ok":false,"repositoryReady":true,"service":"polkaswap-indexer","serviceId":"pi.soramitsu.io","schemaVersion":1,"ecosystem":"sora2","chainId":"sora:mainnet","network":"mainnet","publicBaseUrl":"https://pi.soramitsu.io/graphql","readOnly":true,"genesisHash":"0x7e4e32d0feafd4f9c9414b0be86373f9a1efa904809b683453a9af6856d38ad5","latestIndexedBlock":28547117,"latestIndexedBlockHash":"0xc7213934f38ad5b5ea0fde9ccb2dc6f8236fa3f042153eaebbe2d8dfcfc83c08","latestIndexedAt":1795940940,"workerAvailable":true,"workerReady":true,"workerReadinessReason":null,"workerLifecycle":"running","workerStartupComplete":true,"workerLatestFinalizedBlock":28547117,"workerLatestIndexedBlock":28547117,"workerLag":0,"workerLastSuccessfulIndexTimestamp":1795940953,"workerLastError":null,"workerLastErrorTimestamp":null},"indexerCapabilities":{"schemaVersion":1,"genesisHash":"0x7e4e32d0feafd4f9c9414b0be86373f9a1efa904809b683453a9af6856d38ad5","policyHash":"0x1f4e11427a9c0a61a4868af40c9e0bdf263bb44a9ee59886a537c52164f3cdbb","mode":"canonical-stats-history","statsReady":true,"historyReady":true,"currentViewsReady":false,"coreViewsReady":true,"entitlementsReady":false,"indexedBlock":28547117,"indexedBlockHash":"0xc7213934f38ad5b5ea0fde9ccb2dc6f8236fa3f042153eaebbe2d8dfcfc83c08","reason":"Canonical statistics/history only; account creation counts and recovery entitlements are unavailable."}}}
```

Reading:

- `ok=false` although the worker is ready at lag 0 and the checkpoint was 27 s
  old (`latestIndexedAt` 1795940940 is 08:29:00Z). `statsReady: true` means
  `statsPipelineReady` was true (§2.2). By §2.1 the only remaining cause is the
  Stats admission, which `mode: canonical-stats-history` confirms.
- `policyHash` equals the shipped recovery commitment
  (`docs/post-fork-recovery-20261031.md:56-58`).
- The default smoke fails on this response at
  `src/scripts/production-smoke.ts:490-494`. The smoke was not run for this
  document. PR #18's description records `exit 1` from `master`'s smoke at
  09:46Z on 27 November.
- `master` configures CORS as `origin: '*'` (`src/server.ts:316-319`). The
  response echoed the request origin instead. Which layer does that (nginx or
  the deployed code) is not established here.

### 3.3 Not verified

No host was contacted other than the one request above. The following are
taken from the documents in §3.1 and from local branch reports, and were not
checked against Pi:

- the effective unit, its drop-ins in lexical order, the release directory and
  the open database handles of the process on port 4039;
- that the deployed writer is the bridge-history layer `zz-115` over commit
  `8e0f3d9`, and that the Stats backlog stage and controller `6effeb2f…` are
  installed while the layer is not selected (Stats backlog report on
  `claude/stats-backlog-controller-20261125`, §8.11.1, "Production diagnosis
  and decision (28 November)");
- the state of the hold on port 4010, the retained RocksDB directories and the
  nftables/nginx allowlist;
- the CORS preflight (`OPTIONS`) and the live `env.json` (§7 gives both
  checks);
- which wallet clients exist and what each one checks (§4 item 5).

## 4. The gap, item by item

Each row is one thing full service needs and does not have. The labels in the
cells are those defined at the top of this document.

| # | Full service needs | Today | What closes it | Fed by in-flight work |
| --- | --- | --- | --- | --- |
| 1 | A database without the Stats admission, so that `ok` can be true (§2.1) | The served database carries it: `mode: canonical-stats-history` (§3.2). **Implemented:** it cannot be removed or converted (§2.1, §2.4) | A separate `full-recovery` database (item 2) and a public cutover to it (Gate 6) | None |
| 2 | A `full-recovery` database: empty isolated start, replay from block 1 under the pinned recovery policy, worker at the head | A private full replay ran on MOF2 from 1 November and was last recorded resumed from block 168,867 (`docs/claude-recovery-coordination-20261031.md:1086-1091`, `:1138-1141`). **Not established:** its state since. On 1 November full-history capacity was "unproved" and MOF2's free space "insufficient for a safe full replay" (`docs/post-fork-recovery-20261031.md:110-117`, `:288-289`) | A completed replay to the finalized head with startup complete, a stopped-copy exhaustive document and index audit with identical before/after file manifests (as done for the prefix, `docs/post-fork-recovery-20261031.md:259-272`), and measured capacity on the serving host | None |
| 3 | A release that can run that worker to today's head, from a source of record | `master` has no runtime-upgrade input and no Kasumi code; the deployed line is in no GitHub ref (§2.8). The runtime-upgrade input was qualified for the Stats writer (runtime-141 restoration report at `8e0f3d9`). **Not established:** that the full-recovery worker has been run through spec 141 and 142, and on which storage engine | One reviewed release commit, reachable from a GitHub ref, that contains the full-recovery path and the witnesses for every runtime enacted since the anchor; tests, build and the manifest audit green on it | PRs #19 and #21 bring `develop` up to `master`, which the branch flow requires before a release PR (§5). `claude/kasumi-only-storage-20261127` concerns the storage engine only |
| 4 | Entitlement certification: account points, burn claims, TS estimates, referral rewards | `entitlementsReady` is constant `false` (§2.2). "Entitlements and full recovery remain uncertified" (`AGENTS.md:30-31`). The native complete-history and valuation authentication pipeline is not provided (`docs/soratopia-recovery.md:62-66`). Burn entitlements need the bound release verification (`docs/burn-recovery.md:101-115`) | (a) The owner's decision whether this is part of acceptance (Gate 1). If yes: (b) the independent complete-history certification, run afresh; (c) a reviewed indexer change that reports the certified state, since no code path does today; (d) the matching change to the smoke in PR #18, which requires `false` | None |
| 5 | The wallet client's own check accepts the mode | The Polkaswap frontend gate, as read in `../polkaswap-exchange-web/src/indexer/queries/capabilities.ts:42-70`, rejects `canonical-stats-history` and on mainnet requires `mode: full-recovery`, the approved policy `0x1f4e…cbb`, `indexedBlock >= 28,194,043` and `entitlementsReady: true`. That file is untracked in that checkout and is not the release source of record (`../polkaswap-exchange-web/docs/reports/deployment-2026-11-01-entitlements.md:13-23`, `:58-60`). **Not established:** the shipped bytes; any other wallet client and its check | A written definition of the check that counts (Gate 1), then that check passing against the public endpoint (Gate 7). With item 4 open, a healthy `full-recovery` service still shows entitlements as unavailable in that frontend | None |
| 6 | Current views: account positions, individual orders, provider liquidity, vaults, staking, markets | `currentViewsReady: false` (§3.2). Withheld on `master` (§2.3); "until their own authoritative reconciliation is implemented and qualified" (`docs/canonical-stats-history.md:69-71`). The deployed line serves some scoped data (`AGENTS.md:47-53`) without changing the flag | In `full-recovery` the ordinary worker reconciles them (`docs/recovery-api-state-audit-20261101.md:26-36`). Evidence: the comparison at one finalized post-activation height P of issuance, reserves, providers, orders, staking sets, CDP owners and Polkamarkt records, with counts and digests including removals (`docs/recovery-api-state-audit-20261101.md:107-114`) | None |
| 7 | Account creation counts | `null` in Stats mode on `master` (§2.3). The deployed line records account-creation coverage (`docs/account-creations.md` at `8e0f3d9`). **Not established:** what the public endpoint returns today; it was not queried | Native counts from the block-1 replay (item 2), compared with the Stats writer's coverage over the shared range | None |
| 8 | Complete history | The Stats database was seeded from the retained prefix, which has 2,133,341 `BLOCK` rows in total and is "not a claim that every block from genesis is stored" (`docs/post-fork-recovery-20261031.md:268-270`) | Item 2, plus equality of canonical `BLOCK` totals and the browser's exact statistics queries between the candidate and the Stats writer at one block (`AGENTS.md:101-103`) | None |
| 9 | A public route to the full-service process | nginx routes to port 4039; the nftables table permits nginx to reach 4039 and the hold on 4010 (`AGENTS.md:31-35`) | The cutover of Gate 6, with the allowlist and the nginx generation file changed together | None |
| 10 | Release evidence | `blocked`, `releaseEnabled: false` (`scripts/production-deployment-evidence.json:6-11`). The required fields include an image digest; Pi is documented as systemd units. **Not established:** how the evidence record maps to that deployment | The operator-attested record after the public smoke passes, then `yarn audit:deployment-evidence --require-ready` (`README.md:861-905`, `docs/release-checklist.md:221-246`) | None |

Two things are deliberately not gaps:

- The default smoke and the Docker health check already fail closed on the
  partial mode (§2.5, §2.6). Nothing has to change in them to reach acceptance.
- The Stats writer's freshness. It was at lag 0 when observed (§3.2).

## 5. In-flight work and what it feeds

Branch tips are as read on 2026-11-29 at 08:35Z. The writer branch moved during
the reading, so check the tips again before relying on them.

| Work | Where | What it is | State | Feeds | Does not |
| --- | --- | --- | --- | --- | --- |
| Stats backlog layer, writer | local `claude/stats-backlog-writer-fix-20261125` (`f3cee5d`); writer source pinned at `dd90c45` on `8e0f3d9` | While more than 64 finalized blocks are pending, the Stats drain uses the startup backfill path, then publishes the verified core once (`docs/stats-backlog-catchup.md:11-45` on the branch) | **Proposed.** The offline comparator's last review has open findings (`ops/stats-backlog/offline-compare/README.md`, "Open findings of the last review") | Keeps the partial service fresh after a long backlog, so `statsPipelineReady` recovers sooner | Change `mode`, `ok` or any guard: "Entitlement guards. Nothing changes" (`docs/stats-backlog-catchup.md:78-79`); after activation `indexerCapabilities` is "unchanged" (`docs/reports/stats-backlog-layer-20261125.md:168` on the controller branch) |
| Stats backlog layer, controller | local `claude/stats-backlog-controller-20261125` (`6238fff`) | The controller-pinned layer `zz-116-stats-backlog.conf`, its stage, the private rehearsal tool and the operator procedure (`docs/reports/stats-backlog-layer-20261125.md` §7, §8.10, §8.11) | **Recorded, not verified here:** stage and controller `6effeb2f…` installed on Pi, selection still `zz-115`; one rehearsal start failed on 27 November and was cleaned up (§8.11.1). **Open:** the seven comparator pins are placeholders (§8.11.4); the rehearsal has not completed on Pi | Same as above | Same as above |
| Kasumi-only storage | local `claude/kasumi-only-storage-20261127` (`3fe9df0`) | Removes RocksDB from the indexer code; adds the read-only Kasumi hold (`docs/kasumi-read-only-hold.md` on the branch) | **Proposed.** "Nothing here has been run against production" (`docs/kasumi-read-only-hold.md:11`) | The storage engine of future releases; the rollback hold | Change any service until an operator installs a release and a drop-in (`docs/kasumi-read-only-hold.md:15-26`) |
| Kasumi hold qualification | local `claude/kasumi-hold-qualification-20261128` (`fad0359`) | `ops/kasumi-hold/qualify.py`: converts and verifies the hold database on the host and proves the old hold can be returned to, without a cutover (`docs/kasumi-hold-qualification.md:1-19`) | **Proposed.** Rehearsed end to end on macOS only, 15 cases (`docs/kasumi-hold-qualification.md:21-22`, `ops/kasumi-hold/rehearsal/results-20261128.json`). Per the brief for this document, qualification on Pi is permitted; the cutover is a separate decision | The rollback target under every later gate | Serve live data or certify anything: "Entitlements or anything about the live chain; the hold serves retained history only" (`docs/kasumi-hold-qualification.md:408-409`). The hold's `ok` stays false (§2.1) |
| PR #19 | `hotfix/pi-local-runtime-types-20261125` → `develop`, head `7b44fda` | Back-merge of hotfix #17 into `develop` | Open, checks green, review required (`gh pr view 19`) | The branch flow: `develop` must contain `master` before a release PR (`CONTRIBUTING.md:19-21`, `docs/release-checklist.md:8-9`) | Change code on `master` or anything deployed |
| PR #21 | `hotfix/pi-preflight-replay-errors-20261127-backmerge` → `develop`, head `581e557` | Back-merge of hotfix #20 into `develop`; merge after #19 | Open, review required (`gh pr view 21`) | Same as #19 | Same as #19 |
| PR #18 | `hotfix/pi-smoke-partial-mode-20261125` → `master`, head `d1b3444` | §2.7 | Open, draft, by the owner's decision | A clearer failure message and an operator diagnostic | Make the partial mode acceptable. A pass of its `canonical-stats-history` option is not acceptance |

`origin/develop` is at `28f8c80` and 41 commits behind `origin/master`.

The decisions recorded for the Stats backlog layer
(`docs/reports/stats-backlog-layer-20261125.md:584-590` on the controller
branch): activation needs complete history equality between the private session
and the live writer, proven offline, and a rollback proven on real data. The
public-API comparison alone is not enough. Activation is then a separate
decision.

## 6. The acceptance path: ordered gates

This path is **proposed**. Each check is taken from the cited code or document.
A gate is passed only when its check has been run and its result recorded. "Owner"
is the person who set the position in §1.1. "Operator" is whoever acts on the
Pi host with the owner's authorization. The records of 27–28 November show the
owner making the operator decisions as well.

### Gate 0: hold the contract (in force now, until acceptance)

- **Entry.** None.
- **Check.**
  - On any candidate release, review
    `git diff 581e557 <candidate> -- src/scripts/production-smoke.ts Dockerfile scripts/audit-deployment-manifest.sh scripts/test-deployment-manifest.sh tests/production-smoke.spec.ts`.
    The smoke's default must still throw unless `health.ok === true`
    (`src/scripts/production-smoke.ts:490-494`), and the `HEALTHCHECK` must
    still run that smoke with no mode other than full (`Dockerfile:84-85`).
  - `yarn test:production-smoke` and `yarn test:deployment-manifest` pass.
  - `gh pr view 18 --json isDraft,state` returns `"isDraft":true`.
  - Against today's endpoint the default smoke exits 1. That is the expected
    result while the partial mode is served.
- **Decides.** Owner.
- **Rollback.** None; the gate changes nothing.

### Gate 1: decisions that define the target

- **Entry.** This document reviewed.
- **Check.** Three decisions recorded in writing:
  1. Whether entitlement certification (§4 item 4) is part of full-service
     acceptance. If it is not, the acceptance criterion must say what the
     wallet client is expected to show while `entitlementsReady` is `false`.
  2. Which wallet client check counts, its exact pass condition, and who runs
     it (§4 item 5).
  3. Where the full-recovery database is built and served: host, storage
     engine, and the capacity to be measured first (§4 items 2–3).
- **Decides.** Owner.
- **Rollback.** None.

### Gate 2: one source of record

- **Entry.** Gate 1.
- **Check.**
  - `gh pr view 19 --json state` and `gh pr view 21 --json state` return
    `MERGED`, #19 first; `git rev-list --count origin/develop..origin/master`
    prints `0`.
  - The release commit is reachable from GitHub:
    `git branch -r --contains <release-commit>` is not empty.
  - On that commit: `yarn install --immutable`, `yarn test`, `yarn build`,
    `yarn test:production-smoke`, `yarn test:deployment-manifest`,
    `bash scripts/audit-branch-flow.sh` all pass
    (`docs/release-checklist.md:35-60`).
  - The commit contains the full-recovery worker path and a reviewed witness for
    every runtime enacted after the post-fork anchor (§2.8). Decode every
    finalized block from each enactment to the head with the staged code before
    use, as `docs/recovery-runtime-upgrades.md:56-58` at `8e0f3d9` requires for
    the Stats writer.
  - The Gate 0 diff review on that commit.
- **Decides.** Code owners for review; owner for merge and release.
- **Rollback.** Revert or close the PR. Production is untouched: no workflow
  deploys, and each Pi service runs from its own fixed release directory until
  an operator installs another (`docs/kasumi-read-only-hold.md:15-22` on
  `claude/kasumi-only-storage-20261127`).

### Gate 3: a private full-recovery candidate

- **Entry.** Gate 2; the reviewed policy file and its SHA-256 (the final policy
  accepted on 1 November, `docs/post-fork-recovery-20261031.md:299-304`); the
  runtime-upgrade document; measured free space above the host reserve; the
  operator's go-ahead to start a private unit.
- **Work.** A new, empty, isolated database. A worker with
  `SORA_RECOVERY_POLICY_FILE` and `SORA_RECOVERY_POLICY_SHA256`
  (`src/config.ts:686`), without the Stats admission variables
  (`src/config.ts:687`), with `CHAIN_START_BLOCK` at most 1
  (`src/points-recovery.ts:150`) and `CHAIN_LEGACY_SORA_BLOCK_TYPES=true`
  (`docs/recovery-api-state-audit-20261101.md:92-95`), reading the bounded
  canonical archive (`AGENTS.md:120-125`). Loopback only, on a port nginx does
  not route.
- **Check**, on loopback with the query of §3.2:
  - `indexerCapabilities.mode` is `full-recovery` and `policyHash` is
    `0x1f4e11427a9c0a61a4868af40c9e0bdf263bb44a9ee59886a537c52164f3cdbb`;
  - while it replays, `_health.ok` is `false` with a worker reason such as
    `startup-incomplete` or `lag-exceeded` (`src/readiness.ts:133`, `:137`);
  - at the end, `workerStartupComplete` is `true` and `workerLag` is within the
    threshold;
  - a stopped-copy exhaustive document and index audit passes with identical
    file manifests before and after;
  - the host's free-space reserve was never crossed (75 GiB on Pi,
    `docs/kasumi-read-only-hold.md:170-173` on the qualification branch).
- **Decides.** Operator for starting and stopping the private unit; owner for
  host and capacity.
- **Rollback.** Stop the private unit. Delete nothing. No public service
  changed.
- **Not established.** Duration, storage need, and whether the existing MOF2
  replay can be continued instead of a new start.

### Gate 4: data qualification of the candidate

- **Entry.** Gate 3 at the head and audited.
- **Check.**
  - Canonical `BLOCK` totals and the browser's exact statistics queries are
    equal between the candidate and the Stats writer on port 4039, at one block
    (`AGENTS.md:101-103`).
  - The current-state comparison at one finalized post-activation height P
    (`docs/recovery-api-state-audit-20261101.md:107-114`).
  - Point ownership: `soratopiaPointOwnership` answers for a sample of active,
    replacement, retired and extinguished accounts; the checkpoint projection
    is complete (`src/points-recovery.ts:474-478`, `:500-528`).
  - If Gate 1 put entitlements in scope: the bound burn release verification
    (`docs/burn-recovery.md:109-112`) and the Soratopia native verification
    (`docs/soratopia-recovery.md:62-66`). The second is not implemented, so
    this check cannot pass today.
- **Decides.** Owner for scope and result; operator runs.
- **Rollback.** As Gate 3.

### Gate 5: private full-service checks

- **Entry.** Gate 4.
- **Check**, on the host, with the compiled smoke of the candidate release (the
  smoke accepts plain HTTP only for loopback,
  `src/scripts/production-smoke.ts:166-169`):

  ```sh
  node dist/src/scripts/production-smoke.js http://127.0.0.1:<candidate-port>/graphql
  # the default smoke; expected: exit 0 and
  # "polkaswap production smoke ok: http://127.0.0.1:<candidate-port>/graphql"

  POLKASWAP_INDEXER_SMOKE_TIMEOUT_MS=4000 \
    node dist/src/scripts/production-smoke.js http://127.0.0.1:<candidate-port>/graphql
  # the command the image HEALTHCHECK spawns (Dockerfile:84-85); expected: exit 0
  ```

  - Negative control: the same two commands against `127.0.0.1:4039` exit 1.
  - With the query of §3.2: `_health.ok` `true`; `mode` `full-recovery`;
    `statsReady`, `historyReady`, `currentViewsReady` and `coreViewsReady`
    `true`; `indexedBlock` equal to `_health.latestIndexedBlock`.
- **Decides.** Operator runs; owner reviews.
- **Rollback.** None needed. A loopback check does not prove the public route
  (`AGENTS.md:35`).

### Side tracks: each has its own decision

Neither is a prerequisite of full service in code (§5). Both change what the
rollback targets of Gate 6 run. This document proposes that each is either
finished and accepted, or deferred in writing, before Gate 6, and that neither
is in motion during the cutover.

- **S1, Stats backlog layer.**
  - Entry: the comparator's final commit and its seven pins; the launch file
    made from that commit; the binding suite on Pi's Node
    (`docs/reports/stats-backlog-layer-20261125.md:958-961` on the controller
    branch).
  - Check: the private rehearsal of §8.11.2 of that report, including both
    offline comparisons proving complete history equality over the session and
    the layer rollback on real data.
  - Decides: operator for the rehearsal; then a separate activation decision.
  - Rollback: layer only. Remove `zz-116-stats-backlog.conf` under the
    controller lock, reload, confirm `zz-115` is selected, restart
    (`docs/reports/stats-backlog-layer-20261125.md:172-173`).
- **S2, Kasumi hold.**
  - Entry: the Linux builds and inputs of `docs/kasumi-hold-qualification.md`
    ("Inputs") on the qualification branch.
  - Check: a `QUALIFIED` run of `ops/kasumi-hold/qualify.py` on Pi, which
    installs no drop-in and restarts nothing
    (`docs/kasumi-hold-qualification.md:6-19`).
  - Decides: operator for the qualification, which is permitted; then a
    separate cutover decision.
  - Rollback after a cutover: remove the drop-in, reload, restart; the previous
    release reopens the untouched RocksDB database
    (`docs/kasumi-read-only-hold.md:236-239` on the qualification branch).

### Gate 6: public cutover (a separate decision)

- **Entry.** Gates 0–5 passed and recorded. S1 and S2 finished or deferred in
  writing. The live `env.json` checked (§7). The switch back rehearsed.
- **Work.** Point the nginx upstream for `pi.soramitsu.io` at the candidate's
  loopback port. Change `/etc/nftables.d/mof-web-egress.nft` and the matching
  nginx generation file together (`AGENTS.md:31-34`). Leave
  `pi-canonical-stats-live.service` (4039) and `pi-canonical-hold.service`
  (4010) as they are.
- **Check.** The four parts of §7, immediately.
- **Decides.** Owner.
- **Rollback.** Switch the upstream and the allowlist back to `127.0.0.1:4039`.
  Then confirm with the query of §3.2 that the endpoint again reports
  `canonical-stats-history`, with a public POST and a CORS preflight. That
  restores the state of §3.2, which is the partial mode, not acceptance. The
  deeper rollbacks stay as documented:
  `kasumi-20261109/rollout/cutover.py rollback` for the original writer
  (`AGENTS.md:43-45`) and the hold on 4010 (`AGENTS.md:89-93`). Follow
  `docs/rollback-checklist.md`.

### Gate 7: acceptance

- **Entry.** Gate 6 held through an observation window. The window is the
  owner's to set; none is recorded.
- **Check.** §7, then the evidence record and
  `yarn audit:deployment-evidence --require-ready` (`README.md:894-905`).
- **Decides.** Owner.
- **Rollback.** As Gate 6.

## 7. The acceptance criterion

Full service is accepted when all four parts below hold against the endpoint
the browser uses, and Gate 0's review shows that none of the checks was relaxed
to get there.

First fix the endpoint. Read `POLKASWAP_INDEXER_ENDPOINT` from the `env.json`
the live site serves (`AGENTS.md:93-95`) and use that URL in every command
below. The neighbouring checkout has `https://pi.soramitsu.io/graphql` at
`../polkaswap-exchange-web/public/env.json:20`. The live file was not fetched
for this document.

1. **The default smoke passes, with no overrides.**

   ```sh
   env -u POLKASWAP_INDEXER_SMOKE_TIMEOUT_MS \
       -u POLKASWAP_INDEXER_SMOKE_MAX_RESPONSE_BYTES \
       -u POLKASWAP_INDEXER_SMOKE_MAX_INDEXER_AGE_SEC \
       -u POLKASWAP_INDEXER_SMOKE_EXPECTED_MODE \
     POLKASWAP_INDEXER_BASE_URL=https://pi.soramitsu.io/graphql yarn smoke:production
   ```

   Expected: exit 0 and
   `polkaswap production smoke ok: https://pi.soramitsu.io/graphql`
   (`src/scripts/production-smoke.ts:702`). With the query of §3.2: `ok` `true`,
   `mode` `full-recovery`, and statistics, history, current and core views
   `true`.
2. **The Docker health check is healthy in full mode.** For a container:
   `docker inspect --format '{{json .State.Health}}' <container>` shows
   `"Status":"healthy"`, on an image whose `HEALTHCHECK` is unchanged from
   `Dockerfile:84-85` or carries PR #18's `full` pin. Where the service is a
   systemd unit, run the command the health check spawns (Gate 5) on the host.
   Which of the two applies to Pi is not established (§2.6).
3. **A public POST and a CORS preflight from the Polkaswap origin succeed.** The
   POST is the request of §3.2. The preflight:

   ```sh
   curl -sS -o /dev/null -D - -X OPTIONS https://pi.soramitsu.io/graphql \
     -H 'Origin: https://polkaswap.io' \
     -H 'Access-Control-Request-Method: POST' \
     -H 'Access-Control-Request-Headers: content-type'
   ```

   Expected: a 2xx status, `access-control-allow-origin` naming
   `https://polkaswap.io` or `*`, and `POST` and `content-type` allowed. The
   preflight was not run for this document, so its current headers are not
   recorded here. Run both from outside the host: a root loopback check bypasses
   the allowlist (`AGENTS.md:35`).
4. **The wallet client's own check accepts the mode**, as defined at Gate 1. For
   the Polkaswap frontend gate read in §4 item 5 that means a fresh
   `indexerCapabilities` with `mode: full-recovery`, the approved policy,
   `indexedBlock >= 28,194,043` and `entitlementsReady: true`. The last
   condition cannot be met by any code that exists today (§2.2).

Parts 1–3 can be met by the path in §6. Part 4 depends on the decision at
Gate 1.

## 8. What must not happen

- **Relaxing the default smoke.** No change that lets
  `yarn smoke:production` exit 0 while `_health.ok` is `false`. No acceptance
  run with `POLKASWAP_INDEXER_SMOKE_MAX_INDEXER_AGE_SEC` or another override
  set.
- **Relaxing the Docker health check.** No health check that stops running the
  full smoke. If PR #18's smoke is ever merged, its `full` pin and the manifest
  audit line go in with it; the variable must not exist without the pin (§2.7).
- **Treating the diagnostic as acceptance.** A passing
  `POLKASWAP_INDEXER_SMOKE_EXPECTED_MODE=canonical-stats-history` run says the
  partial mode is deployed as described. It is never recorded as a production
  smoke pass, and `scripts/production-deployment-evidence.json` stays `blocked`
  on it.
- **Changing `_health.ok` or `indexerCapabilities` to report more than was
  observed.** In particular, no change that returns `ok=true` for a database
  with the Stats admission, and no change that returns
  `entitlementsReady: true` without the certification of §4 item 4.
- **Converting the Stats database in place.** No removal of the admission row,
  no rewound `chainState`, no full-recovery identity written into it (§2.4,
  `AGENTS.md:199-202`).
- **Activating the Stats backlog layer without its own decision.** Not on the
  public comparison alone, and not before the offline equality and the real
  layer rollback are proven (§5).
- **Cutting the hold over to Kasumi as part of qualification.** Qualification
  installs no drop-in. The cutover is its own decision (S2).
- **Deleting a RocksDB rollback database without a yes for that item.** This
  covers `/srv/services/pi/data/canonical`,
  `/srv/services/pi-stats-recovery-20261107/data/candidate` and the
  abandoned-fork evidence, each separately
  (`docs/kasumi-hold-qualification.md:371-375` on the qualification branch).
- **Promoting on a preparation receipt.** A staged release, a passed rehearsal
  or a private candidate at the head does not authorize the public cutover
  (`AGENTS.md:116-118`).
- **Merging or closing PR #18, or merging PRs #19/#21 without their required
  review**, as a side effect of this work.

## 9. Verification record

| Claim | How it was checked | Result |
| --- | --- | --- |
| The formulas in §2.1–§2.4 | Read on `master` at `581e557` | As cited |
| The same `ok` and capability formulas on the local line | `git show 8e0f3d9:…`, also at `dd90c45` and `3ed713b` | Identical expressions |
| The default smoke and the health check | Read `src/scripts/production-smoke.ts`, `Dockerfile`, the manifest audit | As cited. The smoke was not run |
| PR #18 | `git diff origin/master...origin/hotfix/pi-smoke-partial-mode-20261125`, `gh pr view 18` | Head `d1b3444`, open, draft |
| PRs #19 and #21 | `gh pr view` | Open, review required |
| The live mode | One public POST at 2026-11-29T08:29:27Z | §3.2 |
| In-flight branches | `git log`, `git show <branch>:<path>` | §5; tips move |
| The frontend gate | Read in the neighbouring checkout's working tree | Untracked file; shipped bytes not established |

Not done, and why:

- No SSH and no host inspection, by instruction. Everything about the Pi host
  beyond §3.2 comes from documents.
- The CORS preflight and the live `env.json` were not requested. Network access
  for this document was limited to the `_health` and `indexerCapabilities`
  query.
- The state of the MOF2 full replay after 1 November, and the storage it needs,
  are not in this repository's documents.
- The wallet clients other than the Polkaswap frontend were not identified.
