# faucet-server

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
