---
title: 'An allowlist of addresses or IPs exempt from the claim cooldowns'
slug: claim-cooldown-allowlist
type: idea
status: incubating
created: 2026-12-10
source: jolly-roger `work` docs/plans/demo-fixes.md, step DF17 (skipped there on the maintainer's word, recorded here instead)
---

# An allowlist exempt from the claim cooldowns

**The need.** The faucet limits claims per address and per IP (`CLAIM_COOLDOWN_SECONDS`, `IP_COOLDOWN_SECONDS`, default one day; `packages/server/src/env.ts`, enforced by `storage.reserveClaim` in `packages/server/src/api/index.ts`). That is right for strangers and wrong for the people testing an app built on the faucet: testing the demo at `demo.etherplay.io`, the maintainer was locked out for a day after a few runs. The workaround used then was to empty the `Claims` table of the production D1 by hand (`npx wrangler d1 execute faucet-db -e production --remote --command "DELETE FROM Claims"` from `platforms/cf-worker`), which resets everyone's cooldown, not only his.

**The idea.** A setting listing addresses (and maybe IPs) that skip the cooldowns, for example `COOLDOWN_EXEMPT_ADDRESSES=0xabc...,0xdef...` and `COOLDOWN_EXEMPT_IPS=...`. A claim for an exempt address (or from an exempt IP) still goes through every other check (the recipient's balance cap `MAX_RECIPIENT_BALANCE`, the captcha or token, the chain lock), and is still recorded, so the history stays complete; only the cutoff is not applied to it.

**Things to decide before building.**

- Addresses, IPs, or both. An address is what a tester controls across networks; an IP covers every account a tester's browsers generate (a burner per browser, a local signer per sign-in), which is how the demo's testing really goes, but an IP is shared (an office, a mobile carrier's NAT).
- Per chain or global (the cooldown is per address per chain today).
- Whether the exemption lifts both cooldowns or only the address one.
- Parsing like the other settings: strict, refusing a malformed entry with a clear error rather than ignoring it (`getIntEnv` is the model).
- A test in the server's suite: an exempt address claims twice in a row, a non-exempt one is refused, both against the same storage.
- Release through the repo's changesets, then a deploy of the Worker (`faucet.etherplay.io`), which is the maintainer's to run.
