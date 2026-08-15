import {describe, it, expect} from 'vitest';
import {
	checkConfig,
	getCallAllowlist,
	getCallLimits,
	getArbitraryCallsMode,
	isCallAllowed,
	parseCallRequest,
	parseChainId,
	planGas,
	DEFAULT_MAX_CALL_GAS,
	SIMPLE_TRANSFER_GAS,
	type CallLimits,
	type ChainConfig,
	type Env,
} from 'faucet-server-app';
import type {Address, Hex} from 'viem';

// The arithmetic every safety claim in docs/specs/arbitrary-calls.md rests on.
// Pure functions, so this needs no chain and no worker.

const contract = `0x${'aa'.repeat(20)}` as Address;
const other = `0x${'bb'.repeat(20)}` as Address;
const mint = '0x1249c58b';
const transfer = '0xa9059cbb';

const amount = 10_000_000_000_000_000n; // 0.01 ETH
const chainConfig: ChainConfig = {
	chainId: 1337,
	amount,
	rpcUrl: 'http://localhost:8545',
};

const gwei = 1_000_000_000n;

function limitsAt(feePerGas: bigint, env: Env = {}): CallLimits {
	const lookup = getCallLimits(env, chainConfig, feePerGas);
	if (lookup.status !== 'ok') {
		throw new Error(`unexpected invalid limits: ${lookup.details}`);
	}
	return lookup.limits;
}

describe('call budget', () => {
	it('defaults to exactly what the claim it replaces would have cost', () => {
		// the property the whole default rests on: enabling arbitrary calls does
		// not change the faucet's worst case spend per request
		for (const fee of [1n, gwei / 1000n, 20n * gwei, 500n * gwei]) {
			const limits = limitsAt(fee);
			expect(limits.totalSpend).toBe(amount + SIMPLE_TRANSFER_GAS * fee);
			expect(limits.maxValue).toBe(amount);
			expect(limits.maxGas).toBe(DEFAULT_MAX_CALL_GAS);
		}
	});

	it('lets a plain transfer of the full amount through at ANY gas price', () => {
		// the gas price appears in both the budget and the divisor, so it
		// cancels: this is what keeps /api/execute equivalent to /api/claim.
		// It lands exactly on the boundary, and only passes because the
		// comparison is strict.
		for (const fee of [1n, gwei / 1000n, 20n * gwei, 500n * gwei]) {
			const limits = limitsAt(fee);
			const plan = planGas({
				limits,
				value: amount,
				estimated: SIMPLE_TRANSFER_GAS,
				feePerGas: fee,
			});
			expect(plan.status).toBe('ok');
			if (plan.status !== 'ok') return;
			expect(plan.gasLimit).toBe(SIMPLE_TRANSFER_GAS);
			// and the worst case cost is the same as a claim's
			expect(plan.ceiling).toBe(amount + SIMPLE_TRANSFER_GAS * fee);
		}
	});

	it('charges only the gas BEYOND a plain transfer against the value', () => {
		// maxValue(callGas) = amount - (callGas - 21000) * feePerGas
		const fee = 20n * gwei;
		const limits = limitsAt(fee);
		const callGas = 200_000n;
		const expectedRoom = amount - (callGas - SIMPLE_TRANSFER_GAS) * fee;

		// a value that leaves exactly enough for the gas fits
		const fits = planGas({
			limits,
			value: expectedRoom,
			estimated: callGas,
			feePerGas: fee,
		});
		expect(fits.status).toBe('ok');

		// one wei more does not
		const doesNot = planGas({
			limits,
			value: expectedRoom + 1n,
			estimated: callGas,
			feePerGas: fee,
		});
		expect(doesNot.status).toBe('does-not-fit');
	});

	it('refuses a call that cannot fit, instead of burning the budget on it', () => {
		// an out of gas revert consumes the WHOLE gas limit, so broadcasting a
		// call that does not fit would spend the maximum for nothing
		const fee = 100n * gwei;
		const limits = limitsAt(fee);
		const plan = planGas({
			limits,
			value: 0n,
			estimated: 200_000n,
			feePerGas: fee,
		});
		expect(plan.status).toBe('does-not-fit');
		if (plan.status !== 'does-not-fit') return;
		expect(plan.details).toContain('200000 gas');
	});

	it('never fits the maximum value together with a call', () => {
		// documented consequence of the default: total extraction stays capped
		// at what a plain claim gives
		const fee = 20n * gwei;
		const plan = planGas({
			limits: limitsAt(fee),
			value: amount,
			estimated: 21_160n, // a transfer plus 4 bytes of calldata
			feePerGas: fee,
		});
		expect(plan.status).toBe('does-not-fit');
	});

	it('clamps to the estimate, so a call is not handed the whole budget', () => {
		// without this a target that burns gas conditionally spends the cap
		const fee = 20n * gwei;
		const plan = planGas({
			limits: limitsAt(fee),
			value: 0n,
			estimated: 50_000n,
			feePerGas: fee,
		});
		expect(plan.status).toBe('ok');
		if (plan.status !== 'ok') return;
		expect(plan.gasLimit).toBe((50_000n * 125n) / 100n);
		expect(plan.gasLimit).toBeLessThan(DEFAULT_MAX_CALL_GAS);
	});

	it('keeps the gas rail on a chain where gas is nearly free', () => {
		// on a cheap L2 the budget divided by a tiny fee is hundreds of
		// millions of gas, past the block limit: the rail is what survives
		const fee = 1n; // 1 wei per gas
		const limits = limitsAt(fee);
		expect(limits.totalSpend / fee).toBeGreaterThan(DEFAULT_MAX_CALL_GAS);
		const plan = planGas({
			limits,
			value: 0n,
			estimated: 10_000_000n,
			feePerGas: fee,
		});
		// the estimate is above the rail, so it is refused rather than granted
		expect(plan.status).toBe('does-not-fit');

		const withinRail = planGas({
			limits,
			value: 0n,
			estimated: 1_000_000n,
			feePerGas: fee,
		});
		expect(withinRail.status).toBe('ok');
		if (withinRail.status !== 'ok') return;
		expect(withinRail.gasLimit).toBeLessThanOrEqual(DEFAULT_MAX_CALL_GAS);
	});

	it('handles a zero gas price without dividing by zero', () => {
		const limits = limitsAt(0n);
		const plan = planGas({
			limits,
			value: 0n,
			estimated: 100_000n,
			feePerGas: 0n,
		});
		expect(plan.status).toBe('ok');
		if (plan.status !== 'ok') return;
		expect(plan.ceiling).toBe(0n);
	});

	it('refuses when the value alone eats the budget', () => {
		const fee = 20n * gwei;
		const limits = limitsAt(fee);
		const plan = planGas({
			limits,
			value: limits.totalSpend,
			estimated: SIMPLE_TRANSFER_GAS,
			feePerGas: fee,
		});
		expect(plan.status).toBe('does-not-fit');
	});

	it('honours explicit limits over the defaults', () => {
		const env: Env = {
			MAX_CALL_TOTAL_SPEND_1337: '5000000000000000000',
			MAX_CALL_VALUE_1337: '1',
			MAX_CALL_GAS: '300000',
		};
		const limits = limitsAt(20n * gwei, env);
		expect(limits.totalSpend).toBe(5_000_000_000_000_000_000n);
		expect(limits.maxValue).toBe(1n);
		expect(limits.maxGas).toBe(300_000n);
	});

	it('refuses a malformed limit rather than falling back to a wider one', () => {
		for (const env of [
			{MAX_CALL_TOTAL_SPEND_1337: '0.5'},
			{MAX_CALL_VALUE_1337: 'lots'},
			{MAX_CALL_GAS: '-1'},
			{MAX_CALL_GAS: '0'},
		] as Env[]) {
			expect(getCallLimits(env, chainConfig, 20n * gwei).status).toBe(
				'invalid',
			);
		}
	});
});

describe('allow-list', () => {
	it('parses contracts and selectors, case insensitively', () => {
		const lookup = getCallAllowlist(
			{CALL_ALLOWLIST_1337: `${contract.toUpperCase()}:${mint},${transfer}`},
			1337,
		);
		expect(lookup.status).toBe('ok');
		if (lookup.status !== 'ok') return;
		expect(isCallAllowed(lookup.allowlist, contract, mint as Hex)).toBe(true);
		expect(isCallAllowed(lookup.allowlist, contract, transfer as Hex)).toBe(
			true,
		);
		expect(isCallAllowed(lookup.allowlist, contract, '0xdeadbeef')).toBe(false);
		expect(isCallAllowed(lookup.allowlist, other, mint as Hex)).toBe(false);
	});

	it('accepts several contracts and merges repeats', () => {
		const lookup = getCallAllowlist(
			{
				CALL_ALLOWLIST_1337: `${contract}:${mint};${other}:${transfer};${contract}:${transfer}`,
			},
			1337,
		);
		expect(lookup.status).toBe('ok');
		if (lookup.status !== 'ok') return;
		expect(lookup.allowlist.size).toBe(2);
		expect(isCallAllowed(lookup.allowlist, contract, transfer as Hex)).toBe(
			true,
		);
	});

	it('refuses a bare contract, which would allow every function on it', () => {
		expect(getCallAllowlist({CALL_ALLOWLIST_1337: contract}, 1337).status).toBe(
			'invalid',
		);
		expect(
			getCallAllowlist({CALL_ALLOWLIST_1337: `${contract}:`}, 1337).status,
		).toBe('invalid');
	});

	it('refuses malformed entries', () => {
		expect(
			getCallAllowlist({CALL_ALLOWLIST_1337: `not-an-address:${mint}`}, 1337)
				.status,
		).toBe('invalid');
		// a full 32 byte hash is not a 4 byte selector
		expect(
			getCallAllowlist(
				{CALL_ALLOWLIST_1337: `${contract}:0x${'11'.repeat(32)}`},
				1337,
			).status,
		).toBe('invalid');
		expect(
			getCallAllowlist({CALL_ALLOWLIST_1337: `${contract}:1249c58b`}, 1337)
				.status,
		).toBe('invalid');
	});

	it('treats a call with no selector as not allowed', () => {
		const lookup = getCallAllowlist(
			{CALL_ALLOWLIST_1337: `${contract}:${mint}`},
			1337,
		);
		if (lookup.status !== 'ok') throw new Error('expected ok');
		expect(isCallAllowed(lookup.allowlist, contract, '0x')).toBe(false);
		expect(isCallAllowed(lookup.allowlist, contract, '0x1249c5')).toBe(false);
	});
});

describe('request parsing', () => {
	it('accepts a well formed call', () => {
		const parsed = parseCallRequest({to: contract, data: mint, value: '5'});
		expect(parsed.status).toBe('ok');
		if (parsed.status !== 'ok') return;
		expect(parsed.call.value).toBe(5n);
		expect(parsed.call.data).toBe(mint);
	});

	it('defaults data and value', () => {
		const parsed = parseCallRequest({to: contract});
		expect(parsed.status).toBe('ok');
		if (parsed.status !== 'ok') return;
		expect(parsed.call.data).toBe('0x');
		expect(parsed.call.value).toBe(0n);
	});

	it('refuses anything it cannot read exactly', () => {
		for (const body of [
			{},
			{to: 'nope'},
			{to: contract, data: 'zz'},
			{to: contract, data: '0x1'},
			{to: contract, value: '0x10'},
			{to: contract, value: '1.5'},
			{to: contract, value: '-1'},
			{to: contract, value: 5},
		]) {
			expect(parseCallRequest(body as never).status).toBe('invalid');
		}
	});
});

describe('chain id', () => {
	it('is strict about what looks like a number', () => {
		expect(parseChainId('1337')).toBe(1337);
		expect(parseChainId(1337)).toBe(1337);
		expect(parseChainId(' 1337 ')).toBe(1337);
		for (const bad of ['1337x', '0x539', '13.37', '-1', '0', '', 'abc', null]) {
			expect(parseChainId(bad)).toBe(null);
		}
	});
});

describe('boot checks', () => {
	it('says nothing when the feature is off', () => {
		const issues = checkConfig({CHAIN_1337: `1:http://localhost:8545`});
		expect(issues.errors).toEqual([]);
		expect(issues.warnings).toEqual([]);
		expect(issues.info).toEqual([]);
	});

	it('refuses allowlist mode with no list for a configured chain', () => {
		const issues = checkConfig({
			CHAIN_1337: `1:http://localhost:8545`,
			ENABLE_ARBITRARY_CALLS: 'allowlist',
		});
		expect(issues.errors.length).toBe(1);
		expect(issues.errors[0]).toContain('CALL_ALLOWLIST_1337');
	});

	it('refuses a mode it does not understand', () => {
		const issues = checkConfig({ENABLE_ARBITRARY_CALLS: 'sure'});
		expect(issues.errors.length).toBe(1);
		expect(getArbitraryCallsMode({ENABLE_ARBITRARY_CALLS: 'sure'}).status).toBe(
			'invalid',
		);
	});

	it('warns loudly about the unmetered combination', () => {
		const issues = checkConfig({
			CHAIN_1337: `1:http://localhost:8545`,
			ENABLE_ARBITRARY_CALLS: 'unrestricted',
			DISABLE_CAPTCHA: 'true',
		});
		expect(issues.errors).toEqual([]);
		expect(issues.warnings.join(' ')).toContain('UNRESTRICTED');
		expect(issues.warnings.join(' ')).toContain('DISABLED');
	});

	it('ignores a CHAIN_ variable that is not a chain', () => {
		const issues = checkConfig({
			CHAIN_1337: `1:http://localhost:8545`,
			CHAIN_1_TEST: 'junk',
			ENABLE_ARBITRARY_CALLS: 'allowlist',
			CALL_ALLOWLIST_1337: `${contract}:${mint}`,
		} as Env);
		expect(issues.errors).toEqual([]);
	});

	it('catches the limits that are not about arbitrary calls', () => {
		expect(
			checkConfig({MAX_RECIPIENT_BALANCE: 'nope'}).errors.join(' '),
		).toContain('MAX_RECIPIENT_BALANCE');
		expect(
			checkConfig({CLAIM_COOLDOWN_SECONDS: '1h'}).errors.join(' '),
		).toContain('CLAIM_COOLDOWN_SECONDS');
		expect(checkConfig({IP_COOLDOWN_SECONDS: '-5'}).errors.join(' ')).toContain(
			'IP_COOLDOWN_SECONDS',
		);
	});
});
