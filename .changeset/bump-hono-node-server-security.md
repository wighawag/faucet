---
'faucet-server': patch
---

Bump `@hono/node-server` from `^1.19.12` to `^2.0.12`, clearing GHSA-frvp-7c67-39w9, which has no fix on the 1.x line.

This is a runtime dependency of the published `faucet-server` binary, so consumers pick up the new major on install. The API surface used here (`serve({fetch, port})` and `serveStatic({root})`, including the SPA `path: '/index.html'` fallback) is unchanged in 2.x; the server was started and verified to answer requests. Note that `@hono/node-server` 2.x requires **Node >= 20**.
