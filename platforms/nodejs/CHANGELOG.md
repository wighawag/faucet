# faucet-server

## 0.4.2

### Patch Changes

- b57d77d: Released from CI (`.github/workflows/release.yml`) with npm provenance; each package names its repository.
- Updated dependencies [b57d77d]
  - faucet-server-app@0.3.1

## 0.4.1

### Patch Changes

- fc74ba4: 0.4.0 was published without its build (no `dist/`, no `static/`), so its `faucet` bin could not start. 0.4.1 is the same code, built. The package's `prepublishOnly` now refuses to publish when `dist/cli.js` or `static/index.html` is missing.

## 0.4.0

### Minor Changes

- 672c62e: The `faucet` CLI loads its `.env` files with ldenv 0.10 (was 0.7), so a `.env` names its extra files in `LDENV_EXTRA_FILES` (a dev stack's ports file, say) and a `${PORT_X}` reference from one of them expands to its value. Breaking for an env file written for ldenv 0.7: `ENV_EXTRA_FILES` is refused (renamed `LDENV_EXTRA_FILES`), so is `ENV_ROOT_FOLDER` (replaced by `LDENV_OVERRIDE_FOLDER` or `LDENV_BASE_FOLDER`), `.root.env` and `MODE_ENV` are no longer read, `${X}` resolves to X's final value whichever file sets it, and a reference cycle is an error. An env file ldenv refuses stops the CLI with `faucet: <reason>`, the reason naming the file, exit 1. The process env still wins over every file, and `.env.default` still sits below `.env`.

## 0.3.0

### Minor Changes

- c3a5c6e: Follow a local dev chain: `CHAIN_FROM_NODE`, and its state keyed by chain identity

  `CHAIN_FROM_NODE=<amount_in_wei>:<rpc_endpoint>` serves whatever chain id the node at that endpoint reports, for a local dev chain whose id is chosen when it starts (so it cannot be written in a `CHAIN_<id>` variable name). The id is asked on every request naming an id no `CHAIN_<id>` line configures, so a node restarted under a new id is followed without restarting the faucet. A `CHAIN_<id>` line for the same id wins. The per-chain variables (`CALL_ALLOWLIST_<id>`, `MAX_CALL_TOTAL_SPEND_<id>`, `MAX_CALL_VALUE_<id>`) are looked up with the reported id; none is inherited. The node cli warns at start when the node is not up yet, names the id it reports when it is, and refuses a malformed value.

  For that followed entry only, the rate limits and the nonce lock are keyed by chain identity (the id and block 0's hash, read on every claim and every call), in the existing `chain_id` column as `<id>:<hash>`. A chain reset on the same id starts with no rate limit and no stale `last_nonce` (which a hardhat node rejected and an anvil node queued for ever), and a restart of a persistent chain keeps both, so a database file is now safe for a dev chain.

  No change for `CHAIN_<id>` entries and public deployments: same rows, same answers, no extra rpc call, no schema change.

  faucet-server: ldenv 0.7.0 (dotenv-expand 12), so a `.env` line such as `DB="${STATE_DIR:+$STATE_DIR/faucet.db}"` resolves when the faucet is run directly (it used to resolve to the literal `:+/faucet.db}`).

### Patch Changes

- Updated dependencies [c3a5c6e]
  - faucet-server-app@0.3.0

## 0.2.0

### Minor Changes

- 3fcbb81: Add opt-in arbitrary call execution

  A faucet can now execute a call the caller chooses and pay for it, instead of
  only sending funds. The use case is emulating a credit card purchase provider,
  which executes a call on the buyer's behalf.

  Off by default: `/api/execute` answers `404` and nothing else changes unless
  `ENABLE_ARBITRARY_CALLS` (or `--arbitrary-calls` on the node cli) says
  otherwise. `allowlist` mode executes only `(contract, selector)` pairs from
  `CALL_ALLOWLIST_<CHAIN_ID>`, `unrestricted` executes anything.

  Enabling it lends the faucet key's authority to whoever passes the captcha, so
  it is bounded by a per call spend ceiling (`MAX_CALL_TOTAL_SPEND_<CHAIN_ID>`,
  defaulting to what the equivalent claim would have cost), a value ceiling and a
  gas rail. `faucet-client` gains `executeCall`, and the popup shows the contract,
  value, calldata and signing address before the captcha is solved.

  Two notes for consumers:

  `FaucetSuccessMessage.address` is now optional, since an arbitrary call has no
  single recipient. Code reading `msg.address` from that message will need a null
  check. `claimFund` still resolves to the transaction hash exactly as before.

  `GET /api/config` gains `arbitraryCalls` and `faucetAddress`, but only when the
  feature is enabled: a faucet that leaves it off answers exactly what it always
  did. On the node cli, `--no-captcha` together with `--arbitrary-calls
unrestricted` now binds `127.0.0.1` rather than every interface, since that
  combination has nothing in front of the faucet key. Pass `--host 0.0.0.0` to
  override.

- 3fcbb81: Refuse malformed limits instead of silently weakening them

  **Upgrade note: a faucet with one of these typos used to boot and serve, and now
  refuses.** On node it exits at startup naming the variable. On Cloudflare
  Workers, which has no boot hook, the affected endpoint answers `500` with
  `Faucet misconfigured` and the reason is logged, so the first signal is failing
  claims rather than a failed deploy. Check these variables before deploying.

  `CLAIM_COOLDOWN_SECONDS` and `IP_COOLDOWN_SECONDS` went through `parseInt`,
  which partial parses: `1h` meant **one second**, so a plausible typo removed the
  rate limit almost entirely instead of falling back to the default. Both now have
  to be a whole number of seconds.

  `MAX_RECIPIENT_BALANCE` was passed straight to `BigInt()` outside any try, so a
  typo made every claim fail with a 500 carrying the exception, from a faucet that
  had started up perfectly happily.

  Chain ids are parsed strictly as well, in url segments, json bodies and
  `CHAIN_<id>` variable names. `parseInt` meant `/api/chain/1337x` resolved to
  chain 1337, and a `CHAIN_1_TEST` variable registered itself as chain 1. Numbers
  are still accepted in a json body alongside strings, and surrounding whitespace
  is still trimmed.

  All of this configuration is now parsed at the top of the request, before any
  network work, so a misconfigured faucet answers immediately instead of first
  talking to the rpc.

  Also in this release: `DEV` now actually does something. It gates the cause and
  stack of unhandled errors in api responses, but was set by nothing, so the dev
  server gave production-shaped errors with no stack. It is set as a flag rather
  than an env entry, so it cannot follow anyone into a deployment: `--dev` on the
  node cli, `--var DEV:true` on the worker dev script. It is also read as
  `DEV === 'true'` instead of a truthy check, so a deployment setting `DEV=false`
  to turn it off no longer gets the opposite and leaks stack traces.

### Patch Changes

- Updated dependencies [3fcbb81]
- Updated dependencies [3fcbb81]
  - faucet-server-app@0.2.0

## 0.1.0

### Minor Changes

- 08bf08c: Harden the faucet for public deployments.
  - The rpc endpoint is no longer exposed: `GET /api/chain/:chainId` returns the amount only, and the new `GET /api/tx/:chainId/:txHash` follows a dispensed transaction server side, so a provider api key in `CHAIN_<id>` stays secret.
  - Claims are now rate limited per address and per ip (`CLAIM_COOLDOWN_SECONDS`, `IP_COOLDOWN_SECONDS`), reserved atomically before sending and released when the transaction fails.
  - Recipients already holding `MAX_RECIPIENT_BALANCE` (default 10x the dispensed amount) are turned away.
  - Captcha tokens can only be spent once, and Prosopo's own fail-open answer (`verified: true, score: 0`) is treated as "provider unavailable" and fails closed unless `CAPTCHA_FAIL_OPEN=true`.
  - Concurrent claims are serialised per chain with an explicit nonce, so they no longer collide and drop transactions.
  - The faucet balance is checked before sending, answering 503 with a clear message instead of a raw rpc error.
  - CORS defaults to `https://jolly-roger.eth.limo` instead of `*`, override with `CORS_ORIGINS`.

  These need a database: node platforms create the tables on boot (set `DB` to a real path, the default `:memory:` forgets rate limits on restart) and the Cloudflare worker needs its D1 binding plus `pnpm init-db:remote`.

### Patch Changes

- 79236fd: Bump `@hono/node-server` from `^1.19.12` to `^2.0.12`, clearing GHSA-frvp-7c67-39w9, which has no fix on the 1.x line.

  This is a runtime dependency of the published `faucet-server` binary, so consumers pick up the new major on install. The API surface used here (`serve({fetch, port})` and `serveStatic({root})`, including the SPA `path: '/index.html'` fallback) is unchanged in 2.x; the server was started and verified to answer requests. Note that `@hono/node-server` 2.x requires **Node >= 20**.

- Updated dependencies [08bf08c]
  - faucet-server-app@0.1.0

## 0.0.7

### Patch Changes

- use shadcn-svelte
- Updated dependencies
  - faucet-server-app@0.0.6

## 0.0.6

### Patch Changes

- client
- Updated dependencies
  - faucet-server-app@0.0.5

## 0.0.5

### Patch Changes

- Updated dependencies
  - faucet-server-app@0.0.4

## 0.0.4

### Patch Changes

- forgot to publish static folder

## 0.0.3

### Patch Changes

- fix
- Updated dependencies
  - faucet-server-app@0.0.3

## 0.0.2

### Patch Changes

- c5047e7: latest deps
- Updated dependencies [c5047e7]
  - faucet-server-app@0.0.2

## 0.0.1

### Patch Changes

- initial release
- Updated dependencies
  - faucet-server-app@0.0.1
