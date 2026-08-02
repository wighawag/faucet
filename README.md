# Faucet Server

A configurable EVM faucet server that dispenses testnet/devnet tokens with Prosopo captcha protection. Supports multiple chains and deploys to Cloudflare Workers or Node.js.

## Quick Start

Run a local faucet server with a single command:

```bash
npx faucet-server --port 3000
```

Or install globally:

```bash
npm install -g faucet-server
faucet --port 3000
```

For local development without internet (disables captcha verification):

```bash
npx faucet-server --port 3000 --no-captcha
```

**Configure via environment variables:**

```bash
# Required: Prosopo captcha keys (get from https://prosopo.io/)
export PROSOPO_SITE_PRIVATE_KEY=your_secret_key
export VITE_PROSOPO_SITE_KEY=your_site_key

# Required: Wallet with funds to dispense
export FAUCET_PRIVATE_KEY=0x...your_wallet_private_key

# Required: Configure chains (format: amount_in_wei:rpc_endpoint)
export CHAIN_31337=10000000000000000:http://localhost:8545
export CHAIN_11155111=10000000000000000:https://eth-sepolia.g.alchemy.com/v2/KEY

# Recommended: persist rate limits across restarts (default is :memory:)
export DB=./faucet.db
```

Then access the faucet at: `http://localhost:3000?chainId=31337&address=0x...`

## Features

- 🔗 **Multi-chain support** — Configure any EVM chain via environment variables
- 🤖 **Bot protection** — Integrated [Prosopo](https://prosopo.io/) captcha verification, fail closed, single use tokens
- 🚰 **Abuse control** — Per address and per ip cooldowns, plus a recipient balance ceiling
- 🔒 **Secret rpc** — The rpc endpoint never leaves the server, clients follow their transaction through the api
- 🚀 **Multiple deployment targets** — Cloudflare Workers or Node.js
- ⚡ **Modern stack** — Svelte frontend, Hono API server, Viem for transactions
- 📦 **Monorepo architecture** — Clean separation of frontend, server, and platform concerns
- 🔧 **Development mode** — Disable captcha for localhost testing without internet

---

## Development

Want to contribute or customize the faucet? Follow the development setup below.

### Prerequisites

- [Node.js](https://nodejs.org/) >= 18
- [pnpm](https://pnpm.io/) >= 8
- A Prosopo account with site keys ([sign up](https://prosopo.io/))
- An EVM wallet with funds for the faucet

### Installation

```bash
# Clone the repository
git clone https://github.com/wighawag/faucet.git
cd faucet

# Install dependencies
pnpm install
```

### Configuration

#### Environment Variables

The faucet requires configuration via environment variables. Copy the example files and fill in your values:

**Frontend** ([`packages/frontend/.env`](packages/frontend/.env)):

```bash
VITE_PROSOPO_SITE_KEY=your_prosopo_site_key
```

This one is inlined into the bundle at **build time**, not read at runtime. `pnpm build` refuses to produce a bundle without it (build with `ALLOW_NO_CAPTCHA=true` if the server runs with `DISABLE_CAPTCHA=true`). Remember to allowlist the domain you deploy to in the Prosopo portal for that site key.

**Server** (choose your platform):

For Node.js ([`platforms/nodejs/.env`](platforms/nodejs/.env)):

```bash
PROSOPO_SITE_PRIVATE_KEY=your_prosopo_secret_key
FAUCET_PRIVATE_KEY=0x...your_wallet_private_key
CHAIN_31337=10000000000000000:http://localhost:8545
DB=./faucet.db
```

For localhost development, pass `--no-captcha` on the command line (`pnpm nodejs:dev` already does) rather than putting `DISABLE_CAPTCHA=true` in a committed `.env`, so it can never follow you into a deployment.

For Cloudflare Workers ([`platforms/cf-worker/.dev.vars`](platforms/cf-worker/.dev.vars.default)):

```bash
PROSOPO_SITE_PRIVATE_KEY=your_prosopo_secret_key
FAUCET_PRIVATE_KEY=0x...your_wallet_private_key
CHAIN_31337=10000000000000000:http://localhost:8545

# Optional: Disable captcha for local development
DISABLE_CAPTCHA=true
```

##### All server variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `FAUCET_PRIVATE_KEY` | yes | | Wallet dispensing the funds |
| `PROSOPO_SITE_PRIVATE_KEY` | yes (unless captcha disabled) | | Prosopo secret key |
| `CHAIN_<CHAIN_ID>` | yes, at least one | | `<amount_in_wei>:<rpc_endpoint>` |
| `DB` (node only) | no | `:memory:` | libsql url or file path. In memory means rate limits reset on restart |
| `DISABLE_CAPTCHA` | no | `false` | `true` skips captcha entirely. Localhost only |
| `CAPTCHA_FAIL_OPEN` | no | `false` | `true` keeps dispensing when Prosopo is unreachable |
| `CORS_ORIGINS` | no | `https://jolly-roger.eth.limo` | Comma separated origins allowed to call the api cross-origin, or `*` |
| `CLAIM_COOLDOWN_SECONDS` | no | `86400` | Cooldown between two claims for the same address on the same chain |
| `IP_COOLDOWN_SECONDS` | no | same as above | Cooldown for the same ip |
| `MAX_RECIPIENT_BALANCE` | no | 10x the chain amount | Refuse addresses already holding this much (wei). `0` disables |

#### Chain Configuration

Chains are configured using the `CHAIN_<CHAIN_ID>` environment variable format:

```
CHAIN_<CHAIN_ID>=<amount_in_wei>:<rpc_endpoint>
```

**Examples:**

```bash
# Local development (anvil/hardhat)
CHAIN_31337=10000000000000000:http://localhost:8545

# Sepolia testnet (0.01 ETH)
CHAIN_11155111=10000000000000000:https://eth-sepolia.g.alchemy.com/v2/YOUR_KEY

# Multiple chains
CHAIN_421614=10000000000000000:https://sepolia-rollup.arbitrum.io/rpc
```

The rpc endpoint is treated as a **secret**: it is never returned to clients, so it is safe to embed a provider api key in it. Set it with `wrangler secret put` rather than as a plain var.

#### Abuse protection

Every claim goes through, in order:

1. **Captcha token replay check** — each Procaptcha token can only be spent once.
2. **Captcha verification** — Prosopo answers `verified: true, score: 0` when *their* provider times out, which is a fail open. The server treats that as "unavailable" and refuses to dispense unless `CAPTCHA_FAIL_OPEN=true`. Prosopo Premium customers also get a real `score` of 0 for genuine humans, so those accounts should set `CAPTCHA_FAIL_OPEN=true` and lean on the rate limiter.
3. **Recipient balance ceiling** — addresses already holding `MAX_RECIPIENT_BALANCE` are turned away.
4. **Rate limit** — one claim per address and per ip per `CLAIM_COOLDOWN_SECONDS`, reserved atomically before the transaction is sent and released if it fails.
5. **Faucet balance preflight** — an empty faucet answers `503` with a clear message instead of a raw rpc error.
6. **Per chain send lock** — concurrent claims cannot pick the same nonce. The lock is time boxed (30s) so a crashed request cannot wedge the faucet.

Steps 1, 4 and 6 need the database, so a faucet without a real `DB` (node) or D1 binding (workers) will not start dispensing.

### Running Locally

Start the full development environment using Zellij:

```bash
pnpm start
```

Or run individual services:

```bash
# Frontend only
pnpm frontend:dev

# Server only (Node.js)
pnpm nodejs:dev

# Server only (Cloudflare Workers)
pnpm cf-worker:dev
```

### Building

```bash
# Build everything
pnpm build

# Build frontend only
pnpm build:frontend

# Build server only
pnpm build:server
```

### Deployment

#### Cloudflare Workers

1. Create the D1 database once and paste the returned id into [`wrangler.toml`](platforms/cf-worker/wrangler.toml) (`env.production.d1_databases[0].database_id`):

   ```bash
   pnpm cf-worker:create-db
   ```

2. Create the tables:

   ```bash
   pnpm cf-worker:init-db
   ```

3. Set the secrets. They are environment scoped, and deployment uses `-e production`:

   ```bash
   cd platforms/cf-worker
   wrangler secret put PROSOPO_SITE_PRIVATE_KEY --env production
   wrangler secret put FAUCET_PRIVATE_KEY --env production
   # the rpc url usually holds an api key, so it is a secret too
   wrangler secret put CHAIN_11155111 --env production   # 10000000000000000:https://...
   ```

4. Build with the captcha site key and deploy:

   ```bash
   VITE_PROSOPO_SITE_KEY=your_site_key pnpm build
   pnpm deploy:cf
   ```

5. Fund the `FAUCET_PRIVATE_KEY` address on every chain you configured, and keep an eye on it: the faucet answers `503` once it can no longer cover amount plus gas.

#### Node.js

Build and run the Node.js server:

```bash
VITE_PROSOPO_SITE_KEY=your_site_key pnpm build
cd platforms/nodejs
DB=./faucet.db node dist/cli.js --port 3000
```

Put it behind a proxy that sets `X-Forwarded-For` (or `CF-Connecting-IP`), otherwise the per ip rate limit is skipped and only the per address one applies.

---

## Usage

Users access the faucet via URL with query parameters:

```
https://your-faucet.example.com?chainId=11155111&address=0x...
```

**Query Parameters:**
| Parameter | Description | Example |
|-----------|-------------|---------|
| `chainId` | Target chain ID | `11155111` (Sepolia) |
| `address` | Recipient wallet address | `0x742d35Cc6634C0532925a3b844Bc9e7595f...` |

## API Reference

### GET `/api/config`

```json
{"captchaDisabled": false}
```

### GET `/api/chain/:chainId`

Amount dispensed on that chain, in wei. `404` when the chain is not configured. The rpc endpoint is deliberately not exposed.

```json
{"chainId": 11155111, "amount": "10000000000000000"}
```

### GET `/api/tx/:chainId/:txHash`

Follows a dispensed transaction server side.

```json
{"status": "pending"}
{"status": "success", "blockNumber": "5123456"}
{"status": "failed", "blockNumber": "5123456"}
```

### POST `/api/claim`

Request funds from the faucet.

**Request Body:**

```json
{
  "token": "prosopo_captcha_token",
  "chainId": "11155111",
  "address": "0x742d35Cc6634C0532925a3b844Bc9e7595f..."
}
```

**Success Response:**

```json
{
  "success": true,
  "txHash": "0x..."
}
```

**Error Response:**

```json
{
  "error": "Error message"
}
```

| Status | Meaning |
|--------|---------|
| `400` | Bad input, unconfigured chain, or recipient already funded |
| `401` | Captcha failed or token already used |
| `429` | Cooldown still running, see the `Retry-After` header and `retryAfter` field |
| `503` | Captcha provider unreachable, rpc unreachable, faucet empty, or faucet busy |

## Project Structure

```
faucet/
├── packages/
│   ├── client/            # Popup client library for dapps
│   ├── frontend/          # Svelte SPA with captcha integration
│   └── server/            # Hono API server (platform-agnostic)
├── platforms/
│   ├── cf-worker/         # Cloudflare Workers deployment
│   └── nodejs/            # Node.js deployment
└── package.json           # Root workspace config
```

## Tech Stack

- **Frontend:** [Svelte](https://svelte.dev/), [Vite](https://vitejs.dev/)
- **Server:** [Hono](https://hono.dev/)
- **Blockchain:** [Viem](https://viem.sh/)
- **Captcha:** [Prosopo](https://prosopo.io/)
- **Monorepo:** [pnpm workspaces](https://pnpm.io/workspaces)

## Contributing

Contributions are welcome! Please feel free to submit a Pull Request.

1. Fork the repository
2. Create your feature branch (`git checkout -b feature/amazing-feature`)
3. Commit your changes (`git commit -m 'Add some amazing feature'`)
4. Push to the branch (`git push origin feature/amazing-feature`)
5. Open a Pull Request

## License

[MIT](LICENSE)
