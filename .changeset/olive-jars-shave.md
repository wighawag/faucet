---
'faucet-server-app': minor
'faucet-server': minor
---

Refuse malformed limits instead of silently weakening them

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
