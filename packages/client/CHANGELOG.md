# faucet-client

## 0.1.1

### Patch Changes

- b57d77d: Released from CI (`.github/workflows/release.yml`) with npm provenance; each package names its repository.

## 0.1.0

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

## 0.0.2

### Patch Changes

- use shadcn-svelte

## 0.0.1

### Patch Changes

- client
