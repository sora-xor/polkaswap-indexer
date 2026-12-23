# Finalized account creations

`NetworkSnapshot.accountCreations` counts canonical `system.NewAccount` observations. The worker deduplicates AccountId32 aliases within each block. Creation of an account again after its removal counts again in a later block. This is not a count of first-ever owners, first participation, or personal reward eligibility. The previous `accounts` field and its independent participation witnesses remain unchanged.

The API starts from one canonical, SHA-256-bound `pi-account-creation-prefix-v1` document selected by `STATS_ACCOUNT_CREATION_FILE` and `STATS_ACCOUNT_CREATION_SHA256`. The document must match the Stats recovery admission and contain a fully verified Events interval. Its sparse `[height, timestampSeconds, count]` rows omit zeros only inside that complete interval. An external native source audit remains required before a manifest is admitted; the loader does not treat a hash as proof of its contents.

Each subsequent finalized BLOCK stores `accountCreationEvents` with version, admission digest, header/parent hashes and count. The same atomic Stats transaction writes `accountCreationCoverage` inside the canonical cursor. Coverage seeds only at the admitted prefix and advances through matching parents. The Stats repository fence rejects a coverage cursor without its matching BLOCK marker. Owner history, Points rows and entitlement readiness are not used.

Calendar projection requires full time and height coverage. It retains half-open seconds and the snapshot's finalized height cap, including blocks sharing a timestamp. Missing source, an unmarked contained BLOCK, an invalid marker, a gap or a changed admission yields null. A quiet interval between adjacent canonical blocks can be zero without inspecting excluded boundary events. The GraphQL field trusts only an in-process validated projection; old participation zeros do not authorize it.

For a handoff, the independently verified initial prefix must cover the exact stopped original cursor before its first new worker commit. The private shadow can keep serving while the short final source extension is sealed. A gap between the seed and the original cursor is never filled by assumed zeros.

The persisted coverage checkpoint prevents a fixed-prefix expiry after restarts: recent queries validate only their requested interval, not all blocks since the initial source. A per-repository, admission/prefix-bound cache retains at most 512 validated ranges and 100,000 nonzero count rows. Concurrent reads share an in-flight range; subsequent heads append only new rows. Each request may cold-read at most 500,000 BLOCKs. This is a bounded query budget, not a 500,000-block lifetime limit. Requests exceeding the budget remain unavailable instead of blocking the writer indefinitely. Prefix and cached range totals use sparse cumulative counts and binary search.

The cache relies on canonical BLOCK rows being immutable within an admitted database generation. Repair/replacement of an already validated BLOCK requires a new source generation or process restart. Header regression, same-height hash change, source/admission change, failed validation and failed loads discard the relevant cache. No performance results from the earlier #108a/#110/#111 workers are claimed for this changed worker.

A closed calendar bucket may end between canonical blocks. The projector reads
its next-block timestamp witness up to the captured canonical cursor, while
requiring the bucket cap to cover every earlier block. The witness block and
any events exactly at the end timestamp are excluded. Without a next witness,
only a cap at the captured cursor can certify the final second; an older cap
could omit another block with that same timestamp.
