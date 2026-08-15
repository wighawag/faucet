# Spec: arbitrary call execution

Status: proposed
Scope: `packages/server`, `packages/client`, `packages/frontend`
Default: **off**. A faucet that does not set the enabling variable behaves exactly as it does today.

## 1. Motivation

Today `POST /api/claim` can do exactly one thing: send `chainConfig.amount` of native currency to a validated EOA address.

```ts
const txHash = await walletClient.sendTransaction({
	to: address as Address,
	value: chainConfig.amount,
	nonce,
});
```

The use case that motivates changing this is **emulating a credit card purchase provider**. Providers of that kind accept a call request from a buyer and execute it on chain on the buyer's behalf, paying for it themselves, usually against an allow-list of contracts and functions. A faucet that can execute a call rather than only push funds can stand in for such a provider in local and testnet development, which is exactly the gap the faucet CLI already fills for plain funding.

## 2. What this is not

This is not "make the faucet more useful by default". Executing arbitrary calldata from the faucet key is a qualitatively different power from dispensing a fixed amount, and the spec below is mostly about containing it. Every mechanism here exists because the naive version (accept `to` and `data`, send it) is drainable in at least four independent ways.

## 3. Threat model

Enabling arbitrary calls means an attacker who can pass the captcha gets to choose what the faucet key signs. The exposures, in rough order of how easily they are overlooked:

**3.1 The faucet address's authority, not just its balance.** Any call executes with `msg.sender == faucetAddress`. That reaches ERC20 balances the key holds, but also live approvals the key has granted (drainable through a third party even when the faucet's own token balance is zero), ownership and admin roles, ENS names, NFTs, and Safe signer positions.

**3.2 Retroactive exposure.** The exposure is not "what the key holds when the flag is enabled", it is "what the key is ever granted, for the lifetime of the key". A key that is harmless today becomes a liability the moment someone reuses it to deploy a contract or accept a role. Therefore: enabling arbitrary calls requires a key used for nothing else, ever. This must be documented as prominently as `FAUCET_PRIVATE_KEY` itself.

**3.3 Gas grief.** Independent of tokens and approvals. Arbitrary calldata means unbounded execution: a target that burns 30M gas in a loop costs the faucet a full block of gas per claim instead of 21000. Neither `MAX_RECIPIENT_BALANCE` nor the per-chain `amount` bounds this. Gas is *burned*, not extracted: nobody profits, which makes it pure grief and cheap for the attacker.

**3.4 Value extraction.** The `value` attached to the call is what the caller can walk away with. This is theft-shaped and it scales, and it is a different quantity from 3.3 with different acceptable limits.

**3.5 Borrowed captcha solves.** The client library opens a popup that a third-party dapp controls. The human contributes the captcha solve. With arbitrary calls, the dapp can spend that solve on a call the human never saw.

## 4. Modes

One variable, `ENABLE_ARBITRARY_CALLS`, with three values. It is deliberately not a boolean, so the dangerous mode has to be typed out in full.

| Value | Behaviour |
|---|---|
| unset / `off` | Default. `/api/execute` returns `404`. No behaviour change anywhere. |
| `allowlist` | `/api/execute` accepts calls whose `(to, selector)` pair appears in that chain's allow-list. |
| `unrestricted` | `/api/execute` accepts any `to` and any `data`. |

### 4.1 The allow-list is (contract, selector), never contract alone

A contract-only allow-list is unsafe for the case it looks designed for. If `to = tokenAddress` is allowed with any selector, the first call anyone makes is `transfer(attacker, balance)`. `approve`, `permit`, `increaseAllowance` and `transferFrom` are each independently sufficient to drain. Allow-listing a token contract at all is close to indefensible.

Consequently, **the faucet address should not hold ERC20 in either mode**. If the goal is to dispense test tokens, do it by allow-listing a single `mint` selector on a token you control where the faucet is minter and holds no balance, not by allow-listing transfers on a token the faucet holds.

### 4.2 Argument constraints are out of scope for v1

Real providers constrain arguments too, not just selectors: the mint recipient must be the buyer. Selector-only allow-listing permits a caller to mint to someone else. Acceptable for an emulator, recorded here as a known gap. See open question 12.1.

## 5. Configuration

Following the existing `CHAIN_<CHAIN_ID>` convention. All budget variables are per chain, because gas economics differ by orders of magnitude between an L1 testnet and an L2.

| Variable | Required | Default | Description |
|---|---|---|---|
| `ENABLE_ARBITRARY_CALLS` | no | `off` | `off`, `allowlist`, or `unrestricted` |
| `CALL_ALLOWLIST_<chainId>` | in `allowlist` mode | | `0xcontract:0xsel,0xsel;0xcontract2:0xsel` |
| `MAX_CALL_TOTAL_SPEND_<chainId>` | no | `amount + 21000 * maxFeePerGas` | Hard ceiling in wei on `value + gasLimit * maxFeePerGas` for one call |
| `MAX_CALL_VALUE_<chainId>` | no | `amount` | Ceiling in wei on the `value` attached to the call |
| `MAX_CALL_GAS` | no | `2_000_000` | Absolute gas limit rail, global |

This feature adds **no new dev-mode variable and no new gate**. The existing `DISABLE_CAPTCHA` doubles as the localhost switch (see 8.2). On the nodejs platform the mode is also settable as a CLI flag, which is the preferred way to run it locally (see 10.1).

Throughout this spec `amount` means the per-chain dispensed amount already parsed out of `CHAIN_<CHAIN_ID>=<amount>:<rpc_endpoint>`, that is `chainConfig.amount`.

`MAX_CALL_VALUE` defaults to `amount`: the call path should not dispense more than a plain claim does. In `allowlist` mode with no chain entry, `/api/execute` refuses that chain.

### 5.1 The default budget is exactly the cost of a plain claim

The default for `MAX_CALL_TOTAL_SPEND` is the worst-case cost of the transaction `/api/claim` would have sent: `amount` plus the gas of a 21000 gas transfer. This is already computed by an existing function, so the default is literally `chainConfig.amount + estimateTransferCost(publicClient)`.

The property this buys is worth stating plainly: **enabling arbitrary calls does not change the faucet's worst-case spend per request.** An operator who turns the feature on does not have to re-reason about their funding or their drain rate, because a call cannot cost more than the claim it replaces. That makes it the right conservative default even though it is not the most useful one.

It is also less restrictive than it looks, because on a testnet the budget is dominated by `amount` rather than by the 21000 gas term. With `amount` at 0.01 ETH and gas at 20 gwei, a zero-value call gets roughly 520,000 gas, comfortably more than any plausible allow-listed `mint` or purchase call.

The tension is between `value` and gas, since they share one budget. At the extreme, `value == MAX_CALL_VALUE == amount` leaves only `21000 * maxFeePerGas` for gas, which is below the intrinsic cost of any call carrying calldata, so **the maximum value and a call never fit together under the default**. This is coherent (total extraction stays capped at what a plain claim gives) but it is exactly the case the credit card purchase emulation hits when the purchase price approaches `amount`. Such a deployment raises `MAX_CALL_TOTAL_SPEND` and leaves `MAX_CALL_VALUE` at `amount`, which is the intended way to separate "how much can be extracted" from "how much may be burned".

### 5.1.1 What the shared budget does and does not make gas-price dependent

Substituting the default budget into step 7.4 gives the whole behaviour in one line:

```
maxValue(callGas) = amount - (callGas - 21000) * maxFeePerGas
```

The value a caller can send is `amount` minus the gas the call needs **in excess of a plain transfer**, priced at market. Three consequences follow, and the first is the one that preserves today's guarantees:

**A plain transfer is completely unaffected by congestion.** At `callGas == 21000` the excess term is zero and `maxValue == amount` at any gas price. The gas price cancels out, because it appears in both the budget and the divisor. So an `/api/execute` request that is just a value transfer (`data` empty) delivers exactly `amount` whatever the network is doing, and the faucet absorbs the gas on top, which is precisely how `/api/claim` behaves today. **Enabling this feature changes nothing about the existing guarantee that the recipient gets the full `amount`.**

**Only the excess gas is exposed to the gas price.** A call needing more than 21000 gas eats into the value budget by `(callGas - 21000) * maxFeePerGas`, so the maximum value it can carry shrinks as the network gets more expensive. With `amount` at 0.01 ETH and a 200,000 gas call, the excess of 179,000 gas costs 0.00358 ETH at 20 gwei, leaving 0.0064 ETH of value.

**A gas-hungry call can stop fitting at all.** The same 200,000 gas call at 100 gwei needs 0.0179 ETH of gas, more than the entire 0.01 ETH budget, so it is refused with `400` even at zero value. This is the default doing exactly what it promises (never spend more than a claim would), but it means a deployment that needs expensive calls to keep working under congestion must set `MAX_CALL_TOTAL_SPEND` explicitly. To guarantee a call of `G` gas carrying value `V` always succeeds, set the budget to at least `V + G * (highest gas price you are willing to pay)`.

**Implementation precision.** The plain-transfer case lands exactly on the boundary: `floor(21000 * maxFeePerGas / maxFeePerGas) == 21000 == estimated`, which passes `gasLimit < estimated` only because the comparison is strict. That means the budget and the gas limit **must be derived from a single fee reading**. Fetching fees twice, or letting viem re-estimate at send time, can make a bare transfer fail spuriously on a fee tick. One `estimateFeesPerGas` result feeds the budget default, the division, and the sent `maxFeePerGas`.

One operational consequence of the default overall: because it depends on the live gas price, it is not a constant. It cannot be printed at boot as a resolved number (see section 10), and a call that fit yesterday can return `400` under congestion. That failure is safe and visible rather than silent, and the error message must include the computed numbers so it is diagnosable.

### 5.2 Why total-spend and a gas rail are both needed

`MAX_CALL_TOTAL_SPEND` is the operator-facing knob: "one call costs me at most X wei", directly comparable to `amount`. `MAX_CALL_GAS` is not redundant with it, because a wei budget only becomes a gas bound after dividing by a gas price, and that swings badly in both directions.

**On a cheap L2**, a 0.01 ETH budget at 0.001 gwei derives a gas limit in the hundreds of millions, past the block gas limit. The budget alone provides effectively no gas bound and a griefer burns a whole block per claim. `MAX_CALL_GAS` is the rail that survives this.

**On a congested chain**, the same budget derives a gas limit below what the call needs. This is the failure mode that must be handled explicitly: the transaction is not rejected by the network, it runs and hits out-of-gas, and **an out-of-gas revert consumes the entire gas limit**. A budget cap without the feasibility precheck in 7.4 does not cap the loss, it guarantees it.

## 6. API

A new endpoint rather than extending `/api/claim`, so existing clients, their response shape and their abuse rules are untouched.

### POST `/api/execute`

```json
{
  "token": "prosopo_captcha_token",
  "chainId": "11155111",
  "to": "0x...",
  "data": "0x...",
  "value": "0"
}
```

`value` is a decimal wei string, defaulting to `"0"`. There is deliberately no caller-supplied beneficiary or recipient field: see section 8.

Success is the same shape as a claim, so clients can follow the transaction through the existing `GET /api/tx/:chainId/:txHash`:

```json
{"success": true, "txHash": "0x..."}
```

| Status | Meaning |
|---|---|
| `404` | Arbitrary calls are disabled on this server |
| `400` | Bad input, unconfigured chain, target or selector not allow-listed, `value` over `MAX_CALL_VALUE`, or the call does not fit the budget |
| `401` | Captcha failed or token already used |
| `429` | Cooldown still running |
| `503` | Captcha provider unreachable, rpc unreachable, faucet cannot cover the budget, or faucet busy |

`GET /api/config` gains `arbitraryCalls` and `faucetAddress`, **only when the feature is enabled**, so a faucet that leaves it off answers exactly what it always did. `faucetAddress` is the address a call is signed by, which section 9 needs: it is public, being the sender of every dispensed transaction. An `ENABLE_ARBITRARY_CALLS` value that cannot be parsed answers `500` here as well as on `/execute`, rather than quietly reporting `off` for a mode the operator clearly meant to set.

## 7. Execution algorithm

Steps 1 to 3 (captcha burn, captcha verification, rate limit reservation) and steps 5 to 6 (chain lock, nonce) are reused unchanged from `/api/claim`. The recipient balance ceiling of step 2 is **skipped**: it has no meaning when `to` is a contract, and applying it silently would refuse targets that legitimately hold funds.

The call-specific part replaces step 4 (the `estimateTransferCost` preflight, which hardcodes a 21000 gas transfer):

```
7.1  if mode == allowlist and (to, selector(data)) not allow-listed -> 400
7.2  if value > MAX_CALL_VALUE                                      -> 400
7.3  budgetForGas = MAX_CALL_TOTAL_SPEND - value
     if budgetForGas <= 0                                           -> 400

7.4  estimated = estimateGas({from: faucet, to, data, value})
     // a call that reverts fails here, for free, before any gas is spent
     // rpc unreachable -> 503, revert -> 400 with the revert reason

     gasLimit = min(
         MAX_CALL_GAS,                          // absolute rail
         floor(budgetForGas / maxFeePerGas),    // budget rail
         estimated * GAS_BUFFER                 // GAS_BUFFER = 1.25
     )
     if gasLimit < estimated                                        -> 400
         "this call does not fit in the faucet budget"

7.5  ceiling = value + gasLimit * maxFeePerGas
     if faucetBalance < ceiling                                     -> 503
     // under the default budget this is the same inequality the claim
     // path already checks, so the two endpoints reserve the same worst case

7.6  send({to, data, value, gas: gasLimit, maxFeePerGas, nonce})
```

Four properties this relies on:

**The `gasLimit < estimated` check is mandatory.** It is the only thing that stops the congested-chain case from burning the full budget on a transaction that cannot succeed.

**The clamp to `estimated * GAS_BUFFER` matters as much as the caps.** Without it every call is sent with the maximum gas limit, and a target that burns gas conditionally (checks `gasleft()`, or behaves differently at mine time than during `eth_call`) spends the whole cap every time. The estimate is advisory, the caps are the guarantee, and both are needed.

**`gas` and `maxFeePerGas` must both be set explicitly.** The ceiling `value + gasLimit * maxFeePerGas` is only a real bound because the server chooses both numbers. Letting viem fill either in re-opens the hole. Chains without EIP-1559 use `gasPrice` with identical arithmetic, mirroring the existing fallback in `estimateTransferCost`.

**The cap is a worst-case reservation, not the spend.** Actual cost is `gasUsed * effectiveGasPrice + value`, normally well under the ceiling. That is fine for a per-call limit. A future per-period budget would reserve the ceiling and reconcile against the receipt.

An on-chain revert after a successful broadcast does **not** refund the cooldown: it cost the faucet real gas. This differs from a failed broadcast, which already releases the reservation via `abort()`.

## 8. Rate limiting

The existing cooldown keys on the recipient address, which does not transfer to this endpoint. `to` is a shared contract, so keying on it would be both useless against an attacker (who rotates nothing) and a denial of service against everyone else (the first caller locks the contract for a day).

A caller-declared beneficiary address was considered and **rejected**: nothing binds such a field to the call, so it is rotated for free and enforces nothing. A limit that cannot be enforced is worse than no limit, because it reads like protection in the config table and in the logs.

**The cooldown on this endpoint is therefore keyed on ip alone**, and the captcha is the only other gate. Operators enabling this feature on a public deployment must understand that this is a genuinely weaker perimeter than `/api/claim` has, which is why section 10 insists the resulting posture is spelled out in the boot log.

`MAX_RECIPIENT_BALANCE`, the other anti-farming mechanism, does not apply here at all.

### 8.1 Two consequences in the storage layer

**The address bucket must be disabled, not left empty.** `Claims.address` is `TEXT NOT NULL` and the reservation query matches it unconditionally:

```sql
(address = ? AND claimed_at > ?)
OR (ip <> '' AND ip = ? AND claimed_at > ?)
```

The ip clause is guarded by `ip <> ''`, the address clause has no such guard. So inserting execute rows with `address = ''` would make every one of them collide with every other, turning the address bucket into a single global lock: the first call anywhere would block all callers for a full cooldown. The fix is symmetry, adding `address <> ''` to the address clause. **This needs no schema change and no migration**, only the `WHERE` clause in `reserveClaim` and `getRateLimitHit`, and it cannot affect existing rows because `/api/claim` validates with `isAddress` and never writes an empty address.

**An unknown client ip must refuse the request, unless captcha is off.** `getClientIp` returns `''` when no proxy forwards it, which the README already documents as "the per ip limit is skipped". For `/api/claim` that is tolerable because the address bucket still applies. For `/api/execute`, with the address bucket deliberately disabled, an empty ip means **no rate limit whatsoever**: unlimited calls for the price of one captcha solve each. So `/api/execute` returns `503` when the client ip cannot be determined. See 8.2 for the development case.

### 8.2 Development uses the captcha switch, not a new one

ip-keyed limiting is unusable locally, since every account on a dev machine shares one ip and there is no per-address bucket to fall back on. A dedicated `DISABLE_IP_LIMIT` variable was specced here and then **removed**: `DISABLE_CAPTCHA` is already the single "this is localhost, there is no perimeter" switch, and a second flag restates it without adding safety while doubling the ways to misconfigure a deployment.

So the rule is: **when captcha is disabled, `/api/execute` skips the ip cooldown and the empty-ip refusal of 8.1.** When captcha is enabled, both apply.

Two corrections to the reasoning that got us here, because the obvious justifications for this are both wrong:

**Disabling captcha does not currently skip the ip check.** In `/api/claim` the `if (!captchaDisabled)` block covers only the token burn and the provider verification. The recipient balance ceiling and `reserveClaim` run unconditionally, so `--no-captcha` today still rate limits by address and by ip. The behaviour above is therefore a **new rule this spec introduces for `/api/execute`**, not an existing one being inherited. It is deliberately scoped to `/api/execute` and does not change `/api/claim`, where the address bucket keeps working fine in dev because each account is a different address.

**In dev the client ip is empty, not `127.0.0.1`.** Verified against miniflare `4.20260317.3`: its only references to `CF-Connecting-IP` are in `strip-cf-connecting-ip.worker.js`, which *deletes* that header from **outbound** fetches so a worker cannot impersonate a client ip. Nothing injects it, `x-real-ip` or `x-forwarded-for` on the inbound request. So under both `wrangler dev` and `tsx watch src/cli.ts --no-captcha`, a direct browser request gives `getClientIp() === ''`.

That changes which failure the rule prevents. The dev problem is **not** every local account colliding in a shared `127.0.0.1` bucket, since the bucket is skipped when the ip is empty. It is the empty-ip `503` of 8.1 refusing every local call outright. The rule is still required, and it additionally covers a developer working through a tunnel (ngrok, cloudflared) or any proxy that does set the header, where the collision problem is real.

Also worth knowing, and deliberately not used as the mechanism: `IP_COOLDOWN_SECONDS=0` already disables the bucket in practice, since `getNumberEnv` accepts `0` and the predicate `claimed_at > now` is then false for every existing row. That is an accident of the implementation rather than a stated feature, and it is silent.

## 9. Consent in the popup

Because of 3.5, the frontend must display `to`, `value`, the signing address, and at minimum the selector of `data` before the confirm button does anything, so the human can see what their captcha solve is authorising. The signing address matters most of all: it is the thing actually being lent (3.1). Decoding calldata into a readable form is out of scope; showing the raw fields is not.

Those fields arrive as url parameters, so they must be validated in script rather than in the template. `formatEther(BigInt(value))` throws on anything that is not a decimal string, and a throw during render leaves a blank popup, which the opener only ever sees as "closed before completion".

The client library gains a parallel entry point to `claimFund`, taking `{to, data, value}` and resolving to the same `txHash`. The existing `FaucetSuccessMessage` shape carries over, minus the `address` field, which has no meaning for a call.

## 10. Startup behaviour

Exactly one boot-time refusal survives (item 3), and it is a configuration error rather than a safety gate. Everything else is visibility. The deliberate position is that an operator who has explicitly asked for a dangerous mode gets it, loudly logged, rather than being made to type a third token.

1. **`unrestricted` together with `DISABLE_CAPTCHA` is allowed, and only warned about.** It is an unauthenticated drain of the faucet key's entire authority, so an earlier draft of this spec required a third variable (`DEV=true`) to reach it. That is rejected, for three reasons.

   Both variables are already deliberate: nobody types `ENABLE_ARBITRARY_CALLS=unrestricted` or `DISABLE_CAPTCHA=true` by accident, so a third token is a speed bump rather than a boundary, and it mostly teaches operators to paste one more flag when the server refuses to start.

   `DEV` is too generic to carry a safety meaning. It currently means "include error `cause` and `stack` in responses". Overloading it would give one variable two unrelated powers, and would create an incentive to set `DEV=true` on a staging box for debugging, which would then *also* unlock the executor. The guard would have made that outcome more likely, not less.

   It taxes the wrong user. `npx faucet-server --port 3000 --no-captcha` is a headline flow of this project, and requiring an env var to make the local flow work is friction exactly where the tool is meant to be zero-config.

   This also matches existing precedent rather than inventing a policy. The nodejs CLI already takes exactly this position for the analogous case, logging `WARNING: captcha verification is DISABLED, anyone can drain this faucet. Never do this outside localhost.` and then serving anyway (`platforms/nodejs/src/cli.ts`). Warning loudly and proceeding is how this project already treats a deliberately unsafe operator choice.

2. **Log the mode loudly at boot**, including the faucet address and the per-chain budgets. Where a budget is left at its default it is not a constant (see 5.1), so log the formula and a sample resolved value at the current gas price rather than pretending it is fixed.

Two further boot-time checks:

3. Refuse to start in `allowlist` mode when a configured chain has no `CALL_ALLOWLIST_<chainId>` entry, rather than silently refusing every call at request time.
4. Warn at boot when arbitrary calls are enabled, since the ip is the only cooldown key (section 8) and an unknown ip disables it entirely. That condition is per request and cannot be checked at boot, so it is a warning plus the per-request `503`, not a startup refusal.

The boot log should state the resulting posture in one line, for example `arbitrary calls: unrestricted, cooldown: ip only (600s), captcha: DISABLED, ip limit: not enforced (dev)`, so that an unmetered configuration is impossible to miss.

### 10.0 Where the checks run on each platform

The node cli runs them at boot and exits non-zero on an error. Cloudflare Workers has no boot hook, so the same errors and warnings are reported **once per isolate**, on the first request it serves, from the setup middleware. An operator gets the same text either way, and per-request checks still answer `500` for the configuration they depend on.

### 10.1 A CLI flag is the real containment, not another variable

The repo already has the right pattern for this, and the README already states the principle for `DISABLE_CAPTCHA`: pass `--no-captcha` on the command line "rather than putting `DISABLE_CAPTCHA=true` in a committed `.env`, so it can never follow you into a deployment".

That property is what actually contains the danger, and it is stronger than any extra variable. An env var is written once into a `.env`, a `wrangler.toml` or a secret store and then persists into every subsequent deploy, silently. A CLI flag is per invocation and cannot be inherited by a deployment that nobody re-typed it for.

So the nodejs platform gains `--arbitrary-calls <mode>`, mirroring how `--no-captcha` already sets `process.env.DISABLE_CAPTCHA` in `platforms/nodejs/src/cli.ts`, and the dev script uses the flag rather than an env entry. `ENABLE_ARBITRARY_CALLS` remains for Cloudflare Workers, which has no command line, and for anyone who genuinely wants the mode fixed in a deployment's configuration.

### 10.2 The one bind that does change

`serve({fetch, port})` passes no hostname, so the node server listens on every interface. That is tolerable for a captcha protected faucet and was already true, but `--no-captcha --arbitrary-calls unrestricted` would otherwise be an unauthenticated, unmetered executor reachable from the whole network, which is a long way from the "localhost only" this feature assumes.

So that **one combination** binds `127.0.0.1` unless `--host` says otherwise, and says so in the log. It is deliberately scoped to a combination that could not exist before this feature, so no existing deployment moves. A new `--host <host>` flag covers the cases that genuinely need the network (a container, a phone on the LAN), which is why this is a default rather than an enforcement.

Unrelated pre-existing finding, now fixed: `DEV` was declared in `Env` and read in `packages/server/src/index.ts`, but **set by nothing**. Not by `platforms/nodejs`, not by `wrangler.toml`, not by `.dev.vars`, so a developer running the dev server silently got production-shaped error responses with no stack or cause. It is now wired up the same way as the rest of this spec, as a flag rather than an env entry: `--dev` on the node cli and `--var DEV:true` on the worker dev script, neither of which can follow anyone into a deployment.

The same change also fixed a latent leak in how it was read. `env.DEV ? ...` is a truthy test, so `DEV=false` would have *enabled* dev mode and returned stack traces from a deployment that explicitly tried to turn it off. It now tests `env.DEV === 'true'`.

## 11. Rejected alternative: a forwarder contract

The cleanest fix for section 3.1 and 3.2 is a `FaucetForwarder` contract: the faucet key sends value and calldata into it, and the forwarder makes the call from its **own** address. `msg.sender` is then the forwarder, which holds nothing and is granted nothing, so the faucet key's authority is never lent out and the retroactive exposure disappears. It is also a more faithful emulation, since real purchase providers settle from a relayer contract rather than from a key whose authority the buyer borrows.

Not adopted for v1: the repo ships no Solidity at all, so this adds a contract, a build step, a deployment per chain, and an address to configure per chain. Revisit if `unrestricted` mode sees real public use, where it is the only mechanism that genuinely contains 3.1.

## 12. Open questions

**12.1** Argument constraints (4.2). A v2 could pin a chosen argument position of an allow-listed selector, for example forcing a mint recipient to a specific address. Note this is also the only credible way to get an enforceable per-user cooldown back (section 8): a beneficiary that the allow-list constrains is one the server can key on, unlike a self-declared field.

**12.2** Should `allowlist` mode also allow-list `value`, per entry? A mint selector probably wants `value == 0` exactly, and a purchase selector wants a range.

**12.3** Per-period spend budget (a daily cap across all callers), which would make the reservation/reconciliation of 7.6 necessary rather than optional.

**12.4** Whether `GET /api/config` exposing the allow-list is desirable or just noise for clients that already know what they want to call.

## 13. Acceptance

- With the variable unset, every existing test passes unchanged and `/api/execute` is `404`.
- In `allowlist` mode, a call to a non-allow-listed contract, and a non-allow-listed selector on an allow-listed contract, both return `400`.
- A call whose `estimateGas` exceeds the derived `gasLimit` returns `400` and broadcasts nothing.
- A call to a gas-burning target is capped: the mined transaction's `gasUsed` is at most `MAX_CALL_GAS`, and total cost is at most `MAX_CALL_TOTAL_SPEND`.
- A reverting call is refused before broadcast, and the cooldown reservation is released.
- `unrestricted` plus `DISABLE_CAPTCHA` starts and serves, having logged a warning naming both.
- `faucet --port 3000 --no-captcha --arbitrary-calls unrestricted` needs no environment variable to work.
- No environment variable is required for any local development flow that works today.
- With the default budget, the worst-case spend of an `/api/execute` request equals the worst-case spend of an `/api/claim` request on the same chain.
- A second call from the same ip within the cooldown returns `429`, and two calls from different ips to the same `to` both succeed (no shared-contract lockout).
- With captcha enabled, a request whose client ip cannot be determined returns `503` and broadcasts nothing.
- With captcha disabled, many `/api/execute` calls in a row from the same ip all succeed, on both the nodejs and `wrangler dev` paths.
- `/api/claim` rate limiting is unchanged when captcha is disabled: the new rule is scoped to `/api/execute`.
- An `/api/execute` request with empty `data` and `value == amount` succeeds at any gas price, delivering exactly `amount`, matching `/api/claim`.
- Existing claim rate limiting is unchanged by the `address <> ''` guard: the existing test suite passes untouched.
