# Spec: follow a local dev chain (an id read from the node, state keyed by chain identity)

Status: implemented (faucet-server-app and faucet-server 0.3.0)
Scope: `packages/server`, `platforms/nodejs`
Default: **unchanged**. A faucet configured only with `CHAIN_<id>` lines behaves exactly as it does today, on every database.
Companion: jolly-roger, branch `work`, `work/specs/proposed/local-dev-environment.md` (an optional per-checkout local dev environment; this spec is the faucet's step in it, "Part 4" and step 2 there). Decided by the maintainer on 2026-12-01: purgatory and the faucet "learn to key by chain identity themselves", so the dev stacks' scripts need no POSIX `sh -c` one-liners and stay Windows-friendly.

## 1. Motivation

The template tree's dev stack runs `faucet --no-captcha --port 34010` with `CHAIN_31337=<amount>:http://localhost:8545`. A new optional local dev mode gives each checkout a persistent anvil with its OWN chain id (`31337` followed by 10 digits, generated once per chain state, e.g. 313370028853228) and a per-chain state directory, and the human wants the faucet's rate limits to survive a restart there. A prototype made that work with a shell one-liner (`export CHAIN_$DEV_CHAIN_ID=$CHAIN_31337; export DB=$CHAIN_DIR/faucet.db`), which is POSIX-only and hard to read. Two things in the faucet stand in the way of doing it with plain configuration:

1. **The chain id is in the variable NAME** (`CHAIN_<id>`), so a stack whose id is chosen at start time cannot be configured from a `.env` file.
2. **Rows are keyed by chain id only** (`Claims.chain_id`, `ChainLocks.chain_id`). A dev chain can be reset on the SAME id (every hardhat node restart is a new chain with id 31337), so a persisted database would carry (a) rate limits into a chain where the address has never claimed, and worse (b) `ChainLocks.last_nonce` into a chain whose faucet account is back at nonce 0: the next claim signs with `max(lastNonce + 1, pendingNonce)` (`packages/server/src/api/index.ts`), a nonce from the future, which a hardhat node rejects and an anvil node queues for ever. That is why an in-memory database is the only safe choice for a dev chain today.

The database path itself needs nothing new: `DB` is already a variable, and the dev stack writes `DB="${STATE_DIR:+$STATE_DIR/faucet.db}"` in its `.env` (`STATE_DIR` is the local dev tool's state generation, one chain per generation; empty, so in memory, when no state directory is given; measured with dotenv-expand 12, which ldenv 0.7.0 uses).

## 2. What this is not

Not a change for public deployments: `CHAIN_<id>` entries keep their exact behaviour and their rows (no migration of existing rows, no reset of existing rate limits). Not a multi-node router: one follow-the-node entry follows one endpoint.

## 3. Design

### 3.1 A chain entry that takes its id from the node

A new variable, `CHAIN_FROM_NODE=<amount_in_wei>:<rpc_endpoint>` (name to settle in review; the shape mirrors `CHAIN_<id>`). The faucet asks the endpoint `eth_chainId` and serves that id as if it were configured with `CHAIN_<id>=<amount>:<rpc_endpoint>`.

- The id is read lazily (the faucet's pane may start before the node) and re-read whenever a claim names an id the faucet does not currently serve, and after an RPC error, so a node restarted under a new id is followed without restarting the faucet.
- A `CHAIN_<id>` line for the same id wins over the follow-the-node entry (explicit configuration beats discovery). `/config` and the frontend list the followed id like any configured one.
- The per-id variables (`CALL_ALLOWLIST_<id>`, `MAX_CALL_TOTAL_SPEND_<id>`, `MAX_CALL_VALUE_<id>`, and any future one) are looked up with the followed id at claim time, exactly as for a configured id. For a freshly generated id none exist, so arbitrary calls stay off on it unless the operator sets them for that id; nothing is inherited from `CHAIN_FROM_NODE`.
- `checkConfig` validates the amount and the url at start as it does for `CHAIN_<id>`; an unreachable node is a warning at start, not an error (the dev stack starts the node beside the faucet).
- The dev stack then writes `CHAIN_FROM_NODE=10000000000000000:http://localhost:${PORT_RPC}` (the port from the committed `dev/ports.env`, overridden by the tool's allocation) in its `.env` instead of `CHAIN_31337=...`; against a 31337 node that is today's behaviour.

### 3.2 A followed chain's state is keyed by chain identity

A chain identity is the pair (chain id, block 0's hash). For the follow-the-node entry ONLY, the faucet keys `Claims` and `ChainLocks` by identity instead of id: e.g. a composite key `<chainId>:<genesisHash>` in the existing `chain_id` column (no schema change, and `CHAIN_<id>` rows are untouched), or a new nullable `genesis_hash` column used only by followed chains. Which of the two is a task decision. Block 0's hash is read on EVERY claim for a followed chain, before the chain lock is taken and before `last_nonce` is used (one cheap call; caching it with an invalidation on error is not enough: after a hardhat restart on the same id the first claim would sign with the old chain's nonce and fail, and on anvil the queued transaction returns no error at all). Requirements:

- a chain reset on the same id (new genesis) starts with NO rate limits and NO `last_nonce` for the faucet;
- a restart of a persistent chain (same id, same genesis) keeps both;
- a `CHAIN_<id>` entry behaves exactly as today (its rows keyed by id).

## 4. Tests

- Follow the node: a faucet with only `CHAIN_FROM_NODE` serves a claim for the id the node reports (31337, and an in-range id such as 313370000000001); a node restarted with a new id is followed on the next claim without a faucet restart; a `CHAIN_<id>` line for the same id wins; a per-id variable set for the followed id applies, and none is inherited.
- Identity keying: with a database file, a claim, then the node replaced by a fresh one on the SAME id: the FIRST following claim by the same address succeeds and signs with nonce 0 (not `last_nonce + 1`); the node restarted from its persisted state (same genesis): the address is refused ("already claimed recently") and the nonce continues.
- Unchanged: a configuration with only `CHAIN_<id>` lines gives today's answers on the existing test suite, with an in-memory database and with a file.

## 5. Out of scope

- Path routing (`/<chainId>`) or a gateway in front of several nodes: a later step of the companion spec.
- The Cloudflare Workers platform: `CHAIN_FROM_NODE` is meant for local nodes; it may work there, but nothing here requires it.
- A `--db` option: the companion uses the existing `DB` variable.

## 6. Decisions (maintainer, 2026-12-01, while building)

1. The name stays `CHAIN_FROM_NODE`. Its url does not depend on the chain id (the dev tool gives each checkout its ports, kept across resets), only the id does.
2. `/chain/<id>`, `/tx/<id>/<hash>`, `/claim` and `/execute` serve the followed id exactly like a configured one. `/config` is unchanged: no chain list (every caller already knows its chain, and a list would advertise every configured chain of a public faucet).
3. No cached id: the node is asked `eth_chainId` on every request naming an id that no `CHAIN_<id>` line configures (only when `CHAIN_FROM_NODE` is set, so public deployments make no extra call). A cached id would send a request for the old id to a node restarted under a new one.
4. Keying: `<chainId>:<block 0 hash, lower case>` in the existing `chain_id` column, for followed entries only. No schema change, no migration; `CHAIN_<id>` rows keep the bare id. Block 0's hash is read before the captcha (an unreachable node does not burn the token), before the rate-limit reservation, the lock and the nonce.
5. `/execute` is keyed the same way (it shares the rate-limit rows and the nonce lock).
6. faucet-server moves to ldenv 0.7.0 (dotenv-expand 12), so `DB="${STATE_DIR:+$STATE_DIR/faucet.db}"` resolves when the faucet is run directly.
7. Tests: a vitest suite in `platforms/nodejs` driving the app against real anvil nodes, run in CI (foundry installed there); the cf-worker suite is unchanged.
8. Release: minor for both packages.
9. No re-check of block 0 after taking the send lock. A reset to a new id between the checks and the send is refused by the new node (the transaction is signed for the old id). A reset on the same id inside that window can give one claim a stale nonce; the next claim reads the new block 0. Known limits, also in the README: anvil's block 0 differs only by its start time in seconds, so two fresh nodes on the same id started within the same second are one identity; one `ChainLocks` row per reset is never cleaned up.
