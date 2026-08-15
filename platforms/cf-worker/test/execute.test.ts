import {describe, it, expect} from 'vitest';
import {setupWorker} from './utils';

const contract = `0x${'aa'.repeat(20)}`;
const otherContract = `0x${'bb'.repeat(20)}`;
// mint(uint256), the shape an allow-listed call is expected to have
const selector = '0x1249c58b';

// a funded anvil key, only used so the endpoint gets past its config checks
const faucetKey =
	'0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

const baseEnv = {
	DISABLE_CAPTCHA: 'true',
	FAUCET_PRIVATE_KEY: faucetKey,
	CHAIN_1337: '10000000000000000:http://localhost:8545',
};

function execute(
	worker: {fetch(req: string, init?: RequestInit): Promise<Response>},
	body: unknown,
) {
	return worker.fetch('/api/execute', {
		method: 'POST',
		headers: {'Content-Type': 'application/json'},
		body: JSON.stringify(body),
	});
}

describe('arbitrary calls', () => {
	it('is off by default: the endpoint does not exist', async () => {
		const worker = setupWorker(baseEnv);
		const response = await execute(worker, {
			token: 'x',
			chainId: '1337',
			to: contract,
			data: selector,
		});
		expect(response.status).toBe(404);
	});

	it('only advertises itself in /api/config once enabled', async () => {
		// a faucet that never turns this on answers exactly what it always did
		const off = setupWorker({...baseEnv, DISABLE_CAPTCHA: 'false'});
		expect(await (await off.fetch('/api/config')).json()).toEqual({
			captchaDisabled: false,
		});

		const on = setupWorker({
			...baseEnv,
			DISABLE_CAPTCHA: 'false',
			ENABLE_ARBITRARY_CALLS: 'unrestricted',
		});
		expect(await (await on.fetch('/api/config')).json()).toEqual({
			captchaDisabled: false,
			arbitraryCalls: 'unrestricted',
			// the address a call is signed by, so the popup can show what is
			// being lent. Public: it is the sender of every dispensed tx
			faucetAddress: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
		});
	});

	it('answers a mode it cannot parse the same way everywhere', async () => {
		// /api/config used to report 'off' for a mode the operator clearly set
		const worker = setupWorker({
			...baseEnv,
			ENABLE_ARBITRARY_CALLS: 'yes-please',
		});
		const response = await worker.fetch('/api/config');
		expect(response.status).toBe(500);
		expect(await response.json()).toEqual({error: 'Faucet misconfigured'});
	});

	it('refuses a mode it does not understand instead of guessing', async () => {
		const worker = setupWorker({
			...baseEnv,
			ENABLE_ARBITRARY_CALLS: 'yes-please',
		});
		const response = await execute(worker, {
			token: 'x',
			chainId: '1337',
			to: contract,
		});
		expect(response.status).toBe(500);
	});

	it('validates the call', async () => {
		const worker = setupWorker({
			...baseEnv,
			ENABLE_ARBITRARY_CALLS: 'unrestricted',
		});

		const missingTo = await execute(worker, {token: 'x', chainId: '1337'});
		expect(missingTo.status).toBe(400);

		const badTo = await execute(worker, {
			token: 'x',
			chainId: '1337',
			to: 'not-an-address',
		});
		expect(badTo.status).toBe(400);

		const badData = await execute(worker, {
			token: 'x',
			chainId: '1337',
			to: contract,
			data: 'zzzz',
		});
		expect(badData.status).toBe(400);

		// odd number of hex digits is not a byte string
		const oddData = await execute(worker, {
			token: 'x',
			chainId: '1337',
			to: contract,
			data: '0x123',
		});
		expect(oddData.status).toBe(400);

		// value is wei, decimal, never hex or a float
		const badValue = await execute(worker, {
			token: 'x',
			chainId: '1337',
			to: contract,
			value: '0x10',
		});
		expect(badValue.status).toBe(400);

		const unconfiguredChain = await execute(worker, {
			token: 'x',
			chainId: '4242',
			to: contract,
			data: selector,
		});
		expect(unconfiguredChain.status).toBe(400);
		expect(
			((await unconfiguredChain.json()) as {error: string}).error,
		).toContain('not configured');
	});

	describe('allowlist mode', () => {
		const allowlistEnv = {
			...baseEnv,
			ENABLE_ARBITRARY_CALLS: 'allowlist',
			CALL_ALLOWLIST_1337: `${contract}:${selector}`,
		};

		it('refuses a contract that is not on the list', async () => {
			const worker = setupWorker(allowlistEnv);
			const response = await execute(worker, {
				token: 'x',
				chainId: '1337',
				to: otherContract,
				data: selector,
			});
			expect(response.status).toBe(400);
			expect(((await response.json()) as {error: string}).error).toContain(
				'does not allow',
			);
		});

		it('refuses another selector on a listed contract', async () => {
			// the whole point of listing (contract, selector) pairs: allowing a
			// contract wholesale would make transfer() reachable on a token
			const worker = setupWorker(allowlistEnv);
			const response = await execute(worker, {
				token: 'x',
				chainId: '1337',
				to: contract,
				data: '0xa9059cbb',
			});
			expect(response.status).toBe(400);
		});

		it('refuses a plain transfer, which is what /api/claim is for', async () => {
			const worker = setupWorker(allowlistEnv);
			const response = await execute(worker, {
				token: 'x',
				chainId: '1337',
				to: contract,
				data: '0x',
			});
			expect(response.status).toBe(400);
		});

		it('reports a chain with no allow-list as a misconfiguration', async () => {
			const worker = setupWorker({
				...baseEnv,
				ENABLE_ARBITRARY_CALLS: 'allowlist',
			});
			const response = await execute(worker, {
				token: 'x',
				chainId: '1337',
				to: contract,
				data: selector,
			});
			// not a 400: the caller did nothing wrong, the operator did
			expect(response.status).toBe(500);
		});

		it('refuses an allow-list that is not (contract, selector) pairs', async () => {
			const worker = setupWorker({
				...baseEnv,
				ENABLE_ARBITRARY_CALLS: 'allowlist',
				// a bare contract, which would allow every function on it
				CALL_ALLOWLIST_1337: contract,
			});
			const response = await execute(worker, {
				token: 'x',
				chainId: '1337',
				to: contract,
				data: selector,
			});
			expect(response.status).toBe(500);
		});
	});

	it('refuses to execute when it cannot determine the client ip', async () => {
		// the ip is the only cooldown key this endpoint has, so serving a
		// request without one would mean no rate limit at all
		const worker = setupWorker({
			...baseEnv,
			DISABLE_CAPTCHA: 'false',
			PROSOPO_SITE_PRIVATE_KEY: 'test-secret',
			ENABLE_ARBITRARY_CALLS: 'unrestricted',
		});
		const response = await execute(worker, {
			token: 'x',
			chainId: '1337',
			to: contract,
			data: selector,
		});
		expect(response.status).toBe(503);
		expect(((await response.json()) as {error: string}).error).toContain('ip');
	});
});
