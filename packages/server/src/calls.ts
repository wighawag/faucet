import {isAddress, type Address, type Hex} from 'viem';
import {privateKeyToAccount} from 'viem/accounts';
import {getBigIntEnv, type Env} from './env.js';
import {parseChainId, type ChainConfig} from './chains.js';

/**
 * Arbitrary call execution, see docs/specs/arbitrary-calls.md.
 *
 * Anything other than 'off' lets a caller choose what the faucet key signs,
 * which is a different power from dispensing a fixed amount. Everything in
 * this module exists to bound it.
 */
export type ArbitraryCallsMode = 'off' | 'allowlist' | 'unrestricted';

// gas a plain value transfer costs, the yardstick the default budget uses
export const SIMPLE_TRANSFER_GAS = 21000n;

// absolute rail, so a budget divided by a tiny L2 gas price cannot hand out a
// gas limit past the block limit
export const DEFAULT_MAX_CALL_GAS = 2_000_000n;

// gas granted on top of the estimate, as a percentage. Without it every call
// is sent with the maximum the budget allows, which a target that burns gas
// conditionally would happily spend.
export const GAS_BUFFER_PERCENT = 125n;

export function getArbitraryCallsMode(
	env: Env,
): {status: 'ok'; mode: ArbitraryCallsMode} | {status: 'invalid'} {
	const raw = env.ENABLE_ARBITRARY_CALLS;
	if (raw === undefined || raw.trim() === '') {
		return {status: 'ok', mode: 'off'};
	}
	const value = raw.trim();
	if (value === 'off' || value === 'allowlist' || value === 'unrestricted') {
		return {status: 'ok', mode: value};
	}
	return {status: 'invalid'};
}

// ---------------------------------------------------------------------------
// allow-list
// ---------------------------------------------------------------------------

// contract -> set of 4 byte selectors. A contract with no selector is refused
// at parse time: allow-listing a whole contract is what makes `transfer` on a
// token reachable, which defeats the point.
export type CallAllowlist = Map<string, Set<string>>;

export type AllowlistLookup =
	| {status: 'ok'; allowlist: CallAllowlist}
	| {status: 'not-configured'}
	| {status: 'invalid'; details: string};

const SELECTOR_REGEX = /^0x[0-9a-f]{8}$/;

/**
 * CALL_ALLOWLIST_<CHAIN_ID>=<contract>:<selector>,<selector>;<contract>:<selector>
 */
export function getCallAllowlist(env: Env, chainId: number): AllowlistLookup {
	const key = `CALL_ALLOWLIST_${chainId}` as `CALL_ALLOWLIST_${string}`;
	const value = env[key];
	if (!value || value.trim() === '') {
		return {status: 'not-configured'};
	}

	const allowlist: CallAllowlist = new Map();
	for (const rawEntry of value.split(';')) {
		const entry = rawEntry.trim();
		if (entry === '') {
			continue;
		}
		const colonIndex = entry.indexOf(':');
		if (colonIndex === -1) {
			return {
				status: 'invalid',
				details: `entry "${entry}" has no selector, expected <contract>:<selector>[,<selector>]`,
			};
		}
		const contract = entry.substring(0, colonIndex).trim().toLowerCase();
		if (!isAddress(contract)) {
			return {status: 'invalid', details: `"${contract}" is not an address`};
		}
		const selectors = entry
			.substring(colonIndex + 1)
			.split(',')
			.map((v) => v.trim().toLowerCase())
			.filter((v) => v !== '');
		if (selectors.length === 0) {
			return {
				status: 'invalid',
				details: `contract ${contract} has no selector`,
			};
		}
		for (const selector of selectors) {
			if (!SELECTOR_REGEX.test(selector)) {
				return {
					status: 'invalid',
					details: `"${selector}" is not a 4 byte selector`,
				};
			}
		}
		const existing = allowlist.get(contract);
		if (existing) {
			for (const selector of selectors) {
				existing.add(selector);
			}
		} else {
			allowlist.set(contract, new Set(selectors));
		}
	}

	if (allowlist.size === 0) {
		return {status: 'not-configured'};
	}
	return {status: 'ok', allowlist};
}

export function selectorOf(data: Hex): string | null {
	// '0x' + 8 hex chars
	if (data.length < 10) {
		return null;
	}
	return data.substring(0, 10).toLowerCase();
}

export function isCallAllowed(
	allowlist: CallAllowlist,
	to: Address,
	data: Hex,
): boolean {
	const selectors = allowlist.get(to.toLowerCase());
	if (!selectors) {
		return false;
	}
	const selector = selectorOf(data);
	if (selector === null) {
		// a call with no selector is a plain transfer, which /api/claim does
		return false;
	}
	return selectors.has(selector);
}

// ---------------------------------------------------------------------------
// budget
// ---------------------------------------------------------------------------

export type CallLimits = {
	// ceiling on value + gasLimit * feePerGas for one call
	totalSpend: bigint;
	// ceiling on the value attached to the call
	maxValue: bigint;
	// absolute gas rail
	maxGas: bigint;
};

export type CallLimitsLookup =
	| {status: 'ok'; limits: CallLimits}
	| {status: 'invalid'; details: string};

/**
 * Defaults make an arbitrary call cost the faucet exactly what the claim it
 * replaces would have cost: `amount` plus the gas of a plain transfer. So
 * turning the feature on does not change the worst case spend per request.
 *
 * `feePerGas` must be the SAME fee reading used to derive the gas limit and to
 * send the transaction, otherwise a bare transfer (which lands exactly on the
 * boundary) can fail on a fee tick.
 */
export function getCallLimits(
	env: Env,
	chainConfig: ChainConfig,
	feePerGas: bigint,
): CallLimitsLookup {
	const chainId = chainConfig.chainId;

	const totalSpendEnv = getBigIntEnv(
		env[`MAX_CALL_TOTAL_SPEND_${chainId}` as `MAX_CALL_TOTAL_SPEND_${string}`],
	);
	if (totalSpendEnv.status === 'invalid') {
		return {
			status: 'invalid',
			details: `MAX_CALL_TOTAL_SPEND_${chainId} is not a wei amount`,
		};
	}
	const maxValueEnv = getBigIntEnv(
		env[`MAX_CALL_VALUE_${chainId}` as `MAX_CALL_VALUE_${string}`],
	);
	if (maxValueEnv.status === 'invalid') {
		return {
			status: 'invalid',
			details: `MAX_CALL_VALUE_${chainId} is not a wei amount`,
		};
	}
	const maxGasEnv = getBigIntEnv(env.MAX_CALL_GAS);
	if (maxGasEnv.status === 'invalid') {
		return {status: 'invalid', details: `MAX_CALL_GAS is not a number`};
	}
	if (maxGasEnv.status === 'ok' && maxGasEnv.value === 0n) {
		return {
			status: 'invalid',
			details: `MAX_CALL_GAS must be greater than zero`,
		};
	}

	return {
		status: 'ok',
		limits: {
			totalSpend:
				totalSpendEnv.status === 'ok'
					? totalSpendEnv.value
					: chainConfig.amount + SIMPLE_TRANSFER_GAS * feePerGas,
			maxValue:
				maxValueEnv.status === 'ok' ? maxValueEnv.value : chainConfig.amount,
			maxGas:
				maxGasEnv.status === 'ok' ? maxGasEnv.value : DEFAULT_MAX_CALL_GAS,
		},
	};
}

export type GasPlan =
	| {status: 'ok'; gasLimit: bigint; ceiling: bigint}
	| {status: 'does-not-fit'; details: string};

/**
 * Turns a wei budget into a gas limit, which is the only thing the evm can
 * actually be told.
 *
 * The `gasLimit < estimated` refusal is not a nicety: an out of gas revert
 * consumes the WHOLE gas limit, so sending a call that cannot fit does not
 * save the budget, it guarantees spending it for nothing.
 */
export function planGas(params: {
	limits: CallLimits;
	value: bigint;
	estimated: bigint;
	feePerGas: bigint;
}): GasPlan {
	const {limits, value, estimated, feePerGas} = params;

	const budgetForGas = limits.totalSpend - value;
	if (budgetForGas <= 0n) {
		return {
			status: 'does-not-fit',
			details: `the value alone (${value} wei) uses the whole ${limits.totalSpend} wei budget, leaving nothing for gas`,
		};
	}

	// a chain reporting a zero fee cannot bound gas by budget, the rail does it
	const budgetRail = feePerGas > 0n ? budgetForGas / feePerGas : limits.maxGas;
	const bufferRail = (estimated * GAS_BUFFER_PERCENT) / 100n;

	let gasLimit = limits.maxGas;
	if (budgetRail < gasLimit) {
		gasLimit = budgetRail;
	}
	if (bufferRail < gasLimit) {
		gasLimit = bufferRail;
	}

	if (gasLimit < estimated) {
		return {
			status: 'does-not-fit',
			details: `this call needs ${estimated} gas but the faucet budget only allows ${gasLimit} at the current gas price`,
		};
	}

	return {status: 'ok', gasLimit, ceiling: value + gasLimit * feePerGas};
}

// ---------------------------------------------------------------------------
// request validation
// ---------------------------------------------------------------------------

const DATA_REGEX = /^0x([0-9a-fA-F]{2})*$/;
const DECIMAL_REGEX = /^[0-9]+$/;

export type ParsedCall = {to: Address; data: Hex; value: bigint};

export function parseCallRequest(body: {
	to?: unknown;
	data?: unknown;
	value?: unknown;
}): {status: 'ok'; call: ParsedCall} | {status: 'invalid'; error: string} {
	const {to, data, value} = body;

	if (typeof to !== 'string' || to === '') {
		return {status: 'invalid', error: 'Missing to'};
	}
	if (!isAddress(to)) {
		return {status: 'invalid', error: 'Invalid to address'};
	}

	const dataValue = data === undefined || data === null ? '0x' : data;
	if (typeof dataValue !== 'string' || !DATA_REGEX.test(dataValue)) {
		return {status: 'invalid', error: 'Invalid data, expected a hex string'};
	}

	let parsedValue = 0n;
	if (value !== undefined && value !== null && value !== '') {
		if (typeof value !== 'string' || !DECIMAL_REGEX.test(value)) {
			return {
				status: 'invalid',
				error: 'Invalid value, expected a decimal wei string',
			};
		}
		parsedValue = BigInt(value);
	}

	return {
		status: 'ok',
		call: {to: to as Address, data: dataValue as Hex, value: parsedValue},
	};
}

// ---------------------------------------------------------------------------
// configuration validation, for boot time
// ---------------------------------------------------------------------------

export type ConfigIssues = {
	errors: string[];
	warnings: string[];
	// one line per fact worth seeing in the first screen of the log
	info: string[];
};

/**
 * Called at boot by the node cli. Cloudflare Workers has no boot hook, so the
 * same problems surface there as a 500 on the endpoint plus a console error.
 */
export function checkArbitraryCallsConfig(env: Env): ConfigIssues {
	const errors: string[] = [];
	const warnings: string[] = [];
	const info: string[] = [];

	const modeLookup = getArbitraryCallsMode(env);
	if (modeLookup.status === 'invalid') {
		errors.push(
			`ENABLE_ARBITRARY_CALLS must be 'off', 'allowlist' or 'unrestricted', got "${env.ENABLE_ARBITRARY_CALLS}"`,
		);
		return {errors, warnings, info};
	}
	const mode = modeLookup.mode;
	if (mode === 'off') {
		return {errors, warnings, info};
	}

	const chainIds: number[] = [];
	for (const key of Object.keys(env)) {
		if (key.startsWith('CHAIN_')) {
			// strict, so CHAIN_1_TEST does not register itself as chain 1
			const chainId = parseChainId(key.substring('CHAIN_'.length));
			if (chainId !== null) {
				chainIds.push(chainId);
			}
		}
	}

	if (mode === 'allowlist') {
		for (const chainId of chainIds) {
			const lookup = getCallAllowlist(env, chainId);
			if (lookup.status === 'not-configured') {
				errors.push(
					`ENABLE_ARBITRARY_CALLS=allowlist but CALL_ALLOWLIST_${chainId} is not set: every call on chain ${chainId} would be refused`,
				);
			} else if (lookup.status === 'invalid') {
				errors.push(`CALL_ALLOWLIST_${chainId} is invalid: ${lookup.details}`);
			}
		}
	}

	// One warning per distinct fact, so that the dangerous combination reads as
	// one loud line rather than three overlapping ones.
	const captchaOff = env.DISABLE_CAPTCHA === 'true';
	if (mode === 'unrestricted' && captchaOff) {
		warnings.push(
			`arbitrary calls are UNRESTRICTED and captcha is DISABLED: anyone who can reach this server can make the faucet key call any contract with any calldata, with no rate limit. Never do this outside localhost. That key must hold no ERC20, hold no role, and have granted no approval, now or ever.`,
		);
	} else if (mode === 'unrestricted') {
		warnings.push(
			`arbitrary calls are UNRESTRICTED: anyone passing the captcha can make the faucet key call any contract with any calldata. That key must hold no ERC20, hold no role, and have granted no approval, now or ever.`,
		);
	} else if (captchaOff) {
		warnings.push(
			`captcha is disabled, so /api/execute applies NO rate limit at all (the ip cooldown is the only one it has)`,
		);
	}

	// The posture in one screen, so a dangerous configuration is impossible to
	// miss in the first lines of the log.
	info.push(
		`arbitrary calls: ${mode}, captcha: ${
			captchaOff ? 'DISABLED' : 'enabled'
		}, rate limit: ${captchaOff ? 'NONE' : 'ip only'}`,
	);
	// the address whose authority is being lent out, which is the thing an
	// operator most needs to recognise in the log
	try {
		const account = privateKeyToAccount(env.FAUCET_PRIVATE_KEY as Hex);
		info.push(`  calls are signed by: ${account.address}`);
	} catch (err) {
		info.push(`  calls are signed by: <FAUCET_PRIVATE_KEY missing or invalid>`);
	}
	const maxGas = getBigIntEnv(env.MAX_CALL_GAS);
	info.push(
		`  max gas per call: ${
			maxGas.status === 'ok' ? maxGas.value : DEFAULT_MAX_CALL_GAS
		}`,
	);
	for (const chainId of chainIds.sort((a, b) => a - b)) {
		const totalSpend = getBigIntEnv(
			env[
				`MAX_CALL_TOTAL_SPEND_${chainId}` as `MAX_CALL_TOTAL_SPEND_${string}`
			],
		);
		const maxValue = getBigIntEnv(
			env[`MAX_CALL_VALUE_${chainId}` as `MAX_CALL_VALUE_${string}`],
		);
		// the default is not a constant: it tracks the gas price, so that a call
		// can never cost more than the claim it replaces
		info.push(
			`  chain ${chainId}: spend at most ${
				totalSpend.status === 'ok'
					? `${totalSpend.value} wei`
					: `amount + ${SIMPLE_TRANSFER_GAS} * gas price (default, varies)`
			} per call, of which at most ${
				maxValue.status === 'ok' ? `${maxValue.value} wei` : 'amount (default)'
			} as value${
				mode === 'allowlist' ? `, ${describeAllowlist(env, chainId)}` : ''
			}`,
		);
	}

	return {errors, warnings, info};
}

function describeAllowlist(env: Env, chainId: number): string {
	const lookup = getCallAllowlist(env, chainId);
	if (lookup.status !== 'ok') {
		return 'no allow-list';
	}
	let selectors = 0;
	for (const set of lookup.allowlist.values()) {
		selectors += set.size;
	}
	return `${selectors} selector(s) on ${lookup.allowlist.size} contract(s)`;
}
