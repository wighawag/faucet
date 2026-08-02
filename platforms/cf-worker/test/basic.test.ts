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
		const response = await worker.fetch('/api/chain/11155111');
		expect(response.status).toBe(404);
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
