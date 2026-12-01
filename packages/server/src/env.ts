export type Env = {
	// 'true' includes the cause and stack of an unhandled error in the response.
	// Development only, and set as a flag rather than an env entry: the node cli
	// has --dev, the worker dev script passes --var DEV:true, so it cannot follow
	// you into a deployment.
	DEV?: string;
	PROSOPO_SITE_PRIVATE_KEY?: string;
	FAUCET_PRIVATE_KEY?: string;
	// Set to 'true' to disable captcha verification (useful for localhost development)
	DISABLE_CAPTCHA?: string;
	// Set to 'true' to keep dispensing when the captcha provider is unreachable.
	// Default is to fail closed: an unreachable provider means no funds go out.
	CAPTCHA_FAIL_OPEN?: string;
	// Comma separated list of origins allowed to call the API cross-origin,
	// or '*' to allow any. Defaults to DEFAULT_CORS_ORIGINS.
	CORS_ORIGINS?: string;
	// Cooldown in seconds between two claims for the same address (default: 1 day)
	CLAIM_COOLDOWN_SECONDS?: string;
	// Cooldown in seconds between two claims from the same ip (default: CLAIM_COOLDOWN_SECONDS)
	IP_COOLDOWN_SECONDS?: string;
	// Refuse to top up a recipient already holding this much (in wei).
	// Defaults to 10x the chain amount, set to '0' to disable the check.
	MAX_RECIPIENT_BALANCE?: string;
	// 'off' (default), 'allowlist' or 'unrestricted'. Anything but 'off' lets
	// callers choose what the faucet key signs, see docs/specs/arbitrary-calls.md
	ENABLE_ARBITRARY_CALLS?: string;
	// Absolute gas limit granted to an arbitrary call, whatever the budget says.
	MAX_CALL_GAS?: string;
	// CHAIN_FROM_NODE=<amount>:<rpc_endpoint>: serve whatever chain id the node
	// at that endpoint reports, for a local dev chain whose id is chosen when it
	// starts. A CHAIN_<id> line for the same id wins. Its rows are keyed by chain
	// identity (id and block 0's hash), see docs/specs/follow-the-dev-chain.md
	CHAIN_FROM_NODE?: string;
	// Dynamic env variables: CHAIN_<CHAIN_ID>=<amount>:<rpc_endpoint> for chain config
	[key: `CHAIN_${string}`]: string | undefined;
	// CALL_ALLOWLIST_<CHAIN_ID>=<contract>:<selector>,<selector>;<contract>:...
	[key: `CALL_ALLOWLIST_${string}`]: string | undefined;
	// MAX_CALL_TOTAL_SPEND_<CHAIN_ID>=<wei>, ceiling on value + gas for one call
	[key: `MAX_CALL_TOTAL_SPEND_${string}`]: string | undefined;
	// MAX_CALL_VALUE_<CHAIN_ID>=<wei>, ceiling on the value attached to a call
	[key: `MAX_CALL_VALUE_${string}`]: string | undefined;
};

export const DEFAULT_CORS_ORIGINS = ['https://jolly-roger.eth.limo'];

// one day
export const DEFAULT_CLAIM_COOLDOWN_SECONDS = 24 * 60 * 60;

// how long a captcha token stays burnt before being garbage collected.
// Prosopo tokens are short lived, an hour is plenty to block replays.
export const USED_TOKEN_RETENTION_SECONDS = 60 * 60;

// how long claim history is kept around, past every plausible cooldown
export const CLAIM_RETENTION_SECONDS = 30 * 24 * 60 * 60;

// how long a claim may hold the per chain send lock
export const CHAIN_LOCK_TIMEOUT_SECONDS = 30;

/**
 * Parses a non-negative integer, refusing anything else.
 *
 * Deliberately not parseInt: that partial parses, so CLAIM_COOLDOWN_SECONDS=1h
 * used to mean ONE SECOND rather than the 86400 default. A typo in a limit has
 * to be refused, not silently turned into a much weaker limit.
 */
export function getIntEnv(
	value: string | undefined,
): {status: 'unset'} | {status: 'ok'; value: number} | {status: 'invalid'} {
	if (value === undefined || value.trim() === '') {
		return {status: 'unset'};
	}
	const trimmed = value.trim();
	if (!/^[0-9]+$/.test(trimmed)) {
		return {status: 'invalid'};
	}
	const parsed = Number(trimmed);
	if (!Number.isSafeInteger(parsed)) {
		return {status: 'invalid'};
	}
	return {status: 'ok', value: parsed};
}

export type Cooldowns =
	| {status: 'ok'; addressCooldown: number; ipCooldown: number}
	| {status: 'invalid'; details: string};

/**
 * The two rate limiting windows. The ip window defaults to the address one, so
 * they are resolved together.
 */
export function getCooldowns(env: Env): Cooldowns {
	const claim = getIntEnv(env.CLAIM_COOLDOWN_SECONDS);
	if (claim.status === 'invalid') {
		return {
			status: 'invalid',
			details: `CLAIM_COOLDOWN_SECONDS must be a whole number of seconds, got "${env.CLAIM_COOLDOWN_SECONDS}"`,
		};
	}
	const addressCooldown =
		claim.status === 'ok' ? claim.value : DEFAULT_CLAIM_COOLDOWN_SECONDS;

	const ip = getIntEnv(env.IP_COOLDOWN_SECONDS);
	if (ip.status === 'invalid') {
		return {
			status: 'invalid',
			details: `IP_COOLDOWN_SECONDS must be a whole number of seconds, got "${env.IP_COOLDOWN_SECONDS}"`,
		};
	}
	const ipCooldown = ip.status === 'ok' ? ip.value : addressCooldown;

	return {status: 'ok', addressCooldown, ipCooldown};
}

/**
 * Parses a wei amount, refusing a malformed value instead of falling back:
 * every caller here is a spending limit and a typo must not silently widen it.
 */
export function getBigIntEnv(
	value: string | undefined,
): {status: 'unset'} | {status: 'ok'; value: bigint} | {status: 'invalid'} {
	if (value === undefined || value.trim() === '') {
		return {status: 'unset'};
	}
	const trimmed = value.trim();
	if (!/^[0-9]+$/.test(trimmed)) {
		return {status: 'invalid'};
	}
	return {status: 'ok', value: BigInt(trimmed)};
}

export function getCorsOrigins(env: Env): string[] | '*' {
	const configured = env.CORS_ORIGINS;
	if (configured === undefined || configured.trim() === '') {
		return DEFAULT_CORS_ORIGINS;
	}
	if (configured.trim() === '*') {
		return '*';
	}
	return configured
		.split(',')
		.map((v) => v.trim())
		.filter((v) => v.length > 0);
}
