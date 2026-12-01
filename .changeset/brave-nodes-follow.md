---
'faucet-server-app': minor
'faucet-server': minor
---

Follow a local dev chain: `CHAIN_FROM_NODE`, and its state keyed by chain identity

`CHAIN_FROM_NODE=<amount_in_wei>:<rpc_endpoint>` serves whatever chain id the node at that endpoint reports, for a local dev chain whose id is chosen when it starts (so it cannot be written in a `CHAIN_<id>` variable name). The id is asked on every request naming an id no `CHAIN_<id>` line configures, so a node restarted under a new id is followed without restarting the faucet. A `CHAIN_<id>` line for the same id wins. The per-chain variables (`CALL_ALLOWLIST_<id>`, `MAX_CALL_TOTAL_SPEND_<id>`, `MAX_CALL_VALUE_<id>`) are looked up with the reported id; none is inherited. The node cli warns at start when the node is not up yet, names the id it reports when it is, and refuses a malformed value.

For that followed entry only, the rate limits and the nonce lock are keyed by chain identity (the id and block 0's hash, read on every claim and every call), in the existing `chain_id` column as `<id>:<hash>`. A chain reset on the same id starts with no rate limit and no stale `last_nonce` (which a hardhat node rejected and an anvil node queued for ever), and a restart of a persistent chain keeps both, so a database file is now safe for a dev chain.

No change for `CHAIN_<id>` entries and public deployments: same rows, same answers, no extra rpc call, no schema change.

faucet-server: ldenv 0.7.0 (dotenv-expand 12), so a `.env` line such as `DB="${STATE_DIR:+$STATE_DIR/faucet.db}"` resolves when the faucet is run directly (it used to resolve to the literal `:+/faucet.db}`).
