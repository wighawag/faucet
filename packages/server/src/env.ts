export type Env = {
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
	// Dynamic env variables: CHAIN_<CHAIN_ID>=<amount>:<rpc_endpoint> for chain config
	[key: `CHAIN_${string}`]: string | undefined;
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

export function getNumberEnv(
	value: string | undefined,
	defaultValue: number,
): number {
	if (value === undefined || value === '') {
		return defaultValue;
	}
	const parsed = parseInt(value, 10);
	if (isNaN(parsed) || parsed < 0) {
		return defaultValue;
	}
	return parsed;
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
