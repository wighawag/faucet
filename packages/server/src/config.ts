import {getBigIntEnv, getCooldowns, type Env} from './env.js';
import {checkArbitraryCallsConfig, type ConfigIssues} from './calls.js';

/**
 * Every configuration check the server can make without touching the network,
 * so a typo in a spending limit stops the process instead of surfacing as a
 * failed claim later.
 *
 * Cloudflare Workers has no boot hook, so there the same problems surface as a
 * 500 plus a console error on the first request that reads them.
 */
export function checkConfig(env: Env): ConfigIssues {
	const issues = checkArbitraryCallsConfig(env);

	// A malformed ceiling used to throw out of BigInt() on every claim, which
	// reached the error handler as an unhandled exception: a 500 with a stack
	// instead of a clear answer, on a faucet that had started up happily.
	const maxRecipientBalance = getBigIntEnv(env.MAX_RECIPIENT_BALANCE);
	if (maxRecipientBalance.status === 'invalid') {
		issues.errors.push(
			`MAX_RECIPIENT_BALANCE must be a wei amount, got "${env.MAX_RECIPIENT_BALANCE}"`,
		);
	}

	// These used to go through parseInt, which partial parses: '1h' meant one
	// second, so a plausible looking typo removed the cooldown almost entirely.
	const cooldowns = getCooldowns(env);
	if (cooldowns.status === 'invalid') {
		issues.errors.push(cooldowns.details);
	}

	return issues;
}
