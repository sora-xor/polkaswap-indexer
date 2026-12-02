# Pi XOR account history

Pi serves `GET /xor-history/v1/accounts/{ss58}` on its production hostname. This reader has its own index and Unix socket. The Stats GraphQL worker can restart independently. The history service reads finalized SORA block bodies and raw runtime events. Its source has no explorer API dependency.

The feed accepts `first` (1–100), an opaque `after` cursor, an optional extrinsic `hash`, and an optional `throughBlock` to resume a fixed snapshot. Each response includes `genesisHash`, `fromBlock`, `throughBlock`, `complete`, `edges` and `hasNextPage`. Cursors bind the account, hash filter, snapshot and last ledger position. A missing hash or empty account yields a successful empty page only when the replay has caught up. While replaying or disconnected from finality, the API sends HTTP 503 with its last checkpoint. It never promotes a sparse set of example transactions into a complete account history.

Amounts and fees are decimal strings in raw XOR base units. Each transfer appears once per participating account. The Balances pallet records ordinary transfers and movements of reserved or held native XOR between accounts. A failed direct XOR send with an explicit amount belongs to its sender. A successful direct self-send can appear even when the ledger emits no movement. When available, XorFee supplies the fee actually withdrawn and identifies its payer. For single-leg transactions `ordinal` is zero. Multiple legs for an account retain their original event positions. Transfer rows emitted outside an extrinsic use the canonical block hash.

## Run a separate replay

Use Node 24 with the indexer's installed JavaScript dependencies. Run the following commands from the project root. The worker checks the genesis and post-fork identity of its inputs, commits contiguous blocks and resumes from its last committed parent. A historical runtime decoding error leaves the checkpoint before that block.

```sh
node --test ops/xor-history/*.test.mjs
node ops/xor-history/replay.mjs /var/lib/pi-xor-history/history-v2.sqlite https://mof2.sora.org/archive http://127.0.0.1:9944
node ops/xor-history/serve.mjs /var/lib/pi-xor-history/history-v2.sqlite /run/pi-xor-history/api.sock
```

The replay accepts a separate optional block-body endpoint. Production uses the canonical node on Pi for bodies and the canonical historical gateway for event state. Both inputs must agree on network and fork. To check specific finalized blocks without advancing a checkpoint, set `XOR_SAMPLE_HEIGHTS` to comma-separated heights and use an isolated database path.

## Import from a retained historical node

A trusted operator can export blocks 1 through 28,191,817 from an isolated loopback archive. The exporter verifies the genesis and shared checkpoint and runs the same event decoder as Pi. It writes a gzip file and publishes its manifest after the file is complete. Each span starts at `1 + 4096 × n`. Independent exporter processes may handle interleaved spans using the final stride argument.

```sh
node ops/xor-history/export.mjs /path/to/private-output http://127.0.0.1:PORT 1 28191817
```

Install the gzip files in Pi's private `XOR_HISTORY_SPANS` directory, followed by their manifests. Only the deploying operator should have write access. The worker checks the installed decoder identity, file SHA-256, contiguous parent hashes, and every height against Pi's local canonical block mapping. It independently checks both boundaries and replays a populated block from the historical gateway when the span has transfers. Only then can a span extend the production checkpoint. Missing spans use ordinary canonical RPC replay. The recovery-chain suffix always uses the live canonical reader.

## Production

The systemd units and nginx location are in `deploy/`. The root-owned release under `/opt/pi-xor-history/current` contains the replay, reader and legacy runtime definitions. The reader opens the SQLite database read-only. The worker alone writes it. The `www-data` group can connect to the reader's Unix socket. Keep the existing nginx Pi routes in place. Validate with `nginx -t` before a reload.

For a code update, stage a new immutable release, run the store tests with the production Node executable, switch the release symlink atomically and restart these two units. A rollback restores the previous release symlink and restarts the same units. Keep the database and check the new worker's reported checkpoint before making further changes.
