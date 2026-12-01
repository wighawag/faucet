import {getBigIntEnv, getCooldowns, type Env} from './env.js';
import {checkArbitraryCallsConfig, type ConfigIssues} from './calls.js';
import {getFollowedChainEntry, readFollowedChainId} from './chains.js';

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

	const followed = getFollowedChainEntry(env);
	if (followed.status === 'invalid') {
		issues.errors.push(
			`CHAIN_FROM_NODE must be <amount_in_wei>:<rpc_endpoint>, ${followed.details}`,
		);
	}

	return issues;
}

/**
 * Asks the node CHAIN_FROM_NODE follows for its id, once, for the start up
 * log. An unreachable node is a warning, not an error: a dev stack starts the
 * node beside the faucet, and the id is read again on every request anyway.
 */
export async function probeFollowedChain(env: Env): Promise<ConfigIssues> {
	const issues: ConfigIssues = {errors: [], warnings: [], info: []};
	const followed = getFollowedChainEntry(env);
	if (followed.status !== 'ok') {
		return issues;
	}
	try {
		const chainId = await readFollowedChainId(followed.entry);
		const shadowed = env[`CHAIN_${chainId}` as `CHAIN_${string}`];
		issues.info.push(
			shadowed
				? `CHAIN_FROM_NODE: the node reports chain ${chainId}, which a CHAIN_${chainId} line configures: that line wins`
				: `CHAIN_FROM_NODE: following the node, which reports chain ${chainId}`,
		);
	} catch (err) {
		issues.warnings.push(
			`CHAIN_FROM_NODE: the node is not reachable yet (${
				err instanceof Error ? err.message.split('\n')[0] : String(err)
			}); its chain id is read on every request, so it is followed once it is up`,
		);
	}
	return issues;
}
