# Spec: follow a local dev chain (an id read from the node, state keyed by chain identity)

Status: proposed
Scope: `packages/server`, `platforms/nodejs`
Default: **unchanged**. A faucet configured only with `CHAIN_<id>` lines and no `--db` behaves exactly as it does today.
Companion: jolly-roger, branch `work`, `work/specs/proposed/local-dev-environment.md` (an optional per-checkout local dev environment; this spec is the faucet's step in it, "Part 4" there). Decided by the maintainer on 2026-12-01: purgatory and the faucet "learn to key by chain identity themselves", so the dev stacks' scripts need no POSIX `sh -c` one-liners and stay Windows-friendly.

## 1. Motivation

The template tree's dev stack runs `faucet --no-captcha --port 34010` with `CHAIN_31337=<amount>:http://localhost:8545`. A new optional local dev mode gives each checkout a persistent anvil with its OWN chain id (`31337` followed by 10 digits, generated once per chain state, e.g. 313370028853228) and a per-chain state directory, and the human wants the faucet's rate limits to survive a restart. A prototype made that work with a shell one-liner (`export CHAIN_$DEV_CHAIN_ID=$CHAIN_31337; export DB=$CHAIN_DIR/faucet.db`), which is POSIX-only and hard to read. Three things in the faucet stand in the way of doing it with plain arguments:

1. **The chain id is in the variable NAME** (`CHAIN_<id>`), so a stack whose id is chosen at start time cannot be configured from a `.env` file.
2. **Rows are keyed by chain id only** (`Claims.chain_id`, `ChainLocks.chain_id`). A dev chain can be reset on the SAME id (every hardhat node restart is a new chain with id 31337), so a persisted database would carry (a) rate limits into a chain where the address has never claimed, and worse (b) `ChainLocks.last_nonce` into a chain whose faucet account is back at nonce 0: the next claim signs with `max(lastNonce + 1, pendingNonce)` (`packages/server/src/api/index.ts`), a nonce from the future, which a hardhat node rejects and an anvil node queues for ever. That is why an in-memory database is the only safe choice for a dev chain today.
3. **No `--db` option**: the database is the `DB` variable only, so a script cannot pass a path built from another variable without a shell.

## 2. What this is not

Not a change for public deployments: a `CHAIN_<id>` configuration with a libsql url keeps its exact behaviour (the identity of a real chain never changes, so the new key column is constant there). Not a multi-node router: one follow-the-node entry follows one endpoint.

## 3. Design

### 3.1 A chain entry that takes its id from the node

A new variable, `CHAIN_FROM_NODE=<amount_in_wei>:<rpc_endpoint>` (name to settle in review; the shape mirrors `CHAIN_<id>`). The faucet asks the endpoint `eth_chainId` and serves that id as if it were configured with `CHAIN_<id>=<amount>:<rpc_endpoint>`.

- The id is read lazily (the faucet's pane may start before the node), cached, and re-read after a failed send or an RPC error, and at most every few seconds when a claim names an id the faucet does not have, so a node restarted under a new id is followed without restarting the faucet.
- A `CHAIN_<id>` line for the same id wins over the follow-the-node entry (explicit configuration beats discovery). `/config` and the frontend list the followed id like any configured one.
- `checkConfig` validates the amount and the url at start as it does for `CHAIN_<id>`; an unreachable node is a warning at start, not an error (the dev stack starts the node beside the faucet).
- The dev stack then writes `CHAIN_FROM_NODE=10000000000000000:http://localhost:${PORT_RPC:-8545}` in its `.env` instead of `CHAIN_31337=...`; against a 31337 node that is today's behaviour.

### 3.2 State keyed by chain identity

A chain identity is the pair (chain id, block 0's hash). The faucet reads block 0's hash with the chain id (one call each, cached the same way) and uses the identity, not the id alone, as the key of `Claims` and `ChainLocks`: e.g. a `genesis_hash` column added to both (nullable for rows written before the migration, which then match no identity and are inert), or a composite key string `<chainId>:<genesisHash>` in the existing `chain_id` column. Which of the two is a task decision; the requirement is:

- a chain reset on the same id (new genesis) starts with NO rate limits and NO `last_nonce` for the faucet;
- a restart of a persistent chain (same id, same genesis) keeps both;
- a public chain behaves as today (its genesis never changes).

`setupDB` migrates an existing database in place (the tables are already `CREATE TABLE IF NOT EXISTS`).

### 3.3 `--db <path>`

A CLI option on the node platform, overriding `DB`, taking a plain path or a libsql url exactly as `DB` does. It lets a script write `--db @@CHAIN_DIR@:.@:/faucet.db` through ldenv's argument substitution, with no shell. With 3.2 in place a database FILE is safe on a dev chain, so the dev stack can always pass one (default `./faucet.db`, a per-chain file when the dev environment provides a chain directory).

## 4. Tests

- Follow the node: a faucet with only `CHAIN_FROM_NODE` serves a claim for the id the node reports (31337, and an in-range id such as 313370000000001); a node restarted with a new id is followed on the next claim without a faucet restart; a `CHAIN_<id>` line for the same id wins.
- Identity keying: with a database file, a claim, then the node replaced by a fresh one on the SAME id: the same address can claim again and the faucet signs with nonce 0 (not `last_nonce + 1`); the node restarted from its persisted state (same genesis): the address is refused ("already claimed recently") and the nonce continues.
- `--db` beats `DB`; a plain path and a libsql url both work.
- Unchanged: a configuration with only `CHAIN_<id>` lines and no `--db` gives today's answers on the existing test suite.

## 5. Out of scope

- Path routing (`/<chainId>`) or a gateway in front of several nodes: a later step of the companion spec.
- The Cloudflare Workers platform: `CHAIN_FROM_NODE` is meant for local nodes; it may work there, but nothing here requires it.
