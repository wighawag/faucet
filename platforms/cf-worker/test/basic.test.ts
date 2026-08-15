import {describe, it, expect} from 'vitest';
import {setupWorker} from './utils';

const worker = setupWorker({DISABLE_CAPTCHA: 'false'});

describe('api', () => {
	it('reports whether captcha is enabled', async () => {
		const response = await worker.fetch('/api/config');
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({captchaDisabled: false});

		const disabled = setupWorker({DISABLE_CAPTCHA: 'true'});
		expect(await (await disabled.fetch('/api/config')).json()).toEqual({
			captchaDisabled: true,
		});
	});

	it('404s on a chain that is not configured', async () => {
		// deliberately an id nobody configures: a real one (11155111) makes this
		// fail on any machine whose .dev.vars happens to serve that chain
		const response = await worker.fetch('/api/chain/999999');
		expect(response.status).toBe(404);
	});

	it('parses a chain id strictly', async () => {
		// parseInt('1337x') is 1337, so a junk id used to resolve to a real chain
		const configured = setupWorker({
			DISABLE_CAPTCHA: 'false',
			CHAIN_1337: '10000000000000000:https://secret.example.com/with-api-key',
		});
		expect((await configured.fetch('/api/chain/1337')).status).toBe(200);
		expect((await configured.fetch('/api/chain/1337x')).status).toBe(400);
		expect((await configured.fetch('/api/chain/0x539')).status).toBe(400);
		expect((await configured.fetch('/api/chain/13.37')).status).toBe(400);
		expect((await configured.fetch('/api/chain/-1337')).status).toBe(400);
		// surrounding whitespace is trimmed, as everywhere else: it is
		// unambiguous, unlike a junk suffix that used to be silently truncated
		expect((await configured.fetch('/api/chain/%201337')).status).toBe(200);

		const claim = (chainId: unknown) =>
			configured.fetch('/api/claim', {
				method: 'POST',
				headers: {'Content-Type': 'application/json'},
				body: JSON.stringify({
					token: 'x',
					chainId,
					address: `0x${'11'.repeat(20)}`,
				}),
			});
		expect((await claim('1337x')).status).toBe(400);
		// a number is still accepted, a json body may carry either
		expect((await claim(1337)).status).not.toBe(400);
	});

	it('exposes the amount but never the rpc endpoint', async () => {
		const configured = setupWorker({
			DISABLE_CAPTCHA: 'false',
			CHAIN_1337: '10000000000000000:https://secret.example.com/with-api-key',
		});
		const response = await configured.fetch('/api/chain/1337');
		expect(response.status).toBe(200);
		const body = (await response.json()) as Record<string, unknown>;
		expect(body).toEqual({chainId: 1337, amount: '10000000000000000'});
		expect(JSON.stringify(body)).not.toContain('secret.example.com');
	});

	it('answers a malformed spending limit clearly, not with a stack', async () => {
		// BigInt('nope') throws, and used to do so outside any try: the claim came
		// back as a 500 carrying the exception, from a faucet that had booted fine
		const broken = setupWorker({
			DISABLE_CAPTCHA: 'true',
			FAUCET_PRIVATE_KEY: `0x${'11'.repeat(32)}`,
			CHAIN_1337: '10000000000000000:http://localhost:8545',
			MAX_RECIPIENT_BALANCE: 'nope',
		});
		const response = await broken.fetch('/api/claim', {
			method: 'POST',
			headers: {'Content-Type': 'application/json'},
			body: JSON.stringify({
				token: 'x',
				chainId: '1337',
				address: `0x${'11'.repeat(20)}`,
			}),
		});
		expect(response.status).toBe(500);
		const body = (await response.json()) as Record<string, unknown>;
		expect(body).toEqual({error: 'Faucet misconfigured'});
		expect(JSON.stringify(body)).not.toContain('BigInt');
	});

	it('refuses a cooldown it cannot parse, rather than shortening it', async () => {
		// parseInt('1h') is 1, so this used to mean a ONE SECOND cooldown: a
		// plausible typo silently removed the rate limit instead of falling back
		const broken = setupWorker({
			DISABLE_CAPTCHA: 'true',
			FAUCET_PRIVATE_KEY: `0x${'11'.repeat(32)}`,
			CHAIN_1337: '10000000000000000:http://localhost:8545',
			CLAIM_COOLDOWN_SECONDS: '1h',
		});
		const response = await broken.fetch('/api/claim', {
			method: 'POST',
			headers: {'Content-Type': 'application/json'},
			body: JSON.stringify({
				token: 'x',
				chainId: '1337',
				address: `0x${'11'.repeat(20)}`,
			}),
		});
		expect(response.status).toBe(500);
		expect(await response.json()).toEqual({error: 'Faucet misconfigured'});
	});

	it('rejects a malformed transaction hash', async () => {
		const response = await worker.fetch('/api/tx/1337/not-a-hash');
		expect(response.status).toBe(400);
	});

	it('validates claim input', async () => {
		const claim = (body: unknown) =>
			worker.fetch('/api/claim', {
				method: 'POST',
				headers: {'Content-Type': 'application/json'},
				body: JSON.stringify(body),
			});

		expect(
			(await claim({chainId: '1337', address: `0x${'11'.repeat(20)}`})).status,
		).toBe(400);
		expect(
			(await claim({token: 'x', address: `0x${'11'.repeat(20)}`})).status,
		).toBe(400);
		expect(
			(await claim({token: 'x', chainId: '1337', address: 'not-an-address'}))
				.status,
		).toBe(400);
		// valid input, but no chain configured
		const unconfigured = await claim({
			token: 'x',
			chainId: '1337',
			address: `0x${'11'.repeat(20)}`,
		});
		expect(unconfigured.status).toBe(400);
		expect(((await unconfigured.json()) as {error: string}).error).toContain(
			'not configured',
		);
	});
});
