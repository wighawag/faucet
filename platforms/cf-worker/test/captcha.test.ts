import {describe, it, expect, vi, afterEach} from 'vitest';
import {verifyProsopoCaptcha} from 'faucet-server-app';

function mockFetch(impl: () => Promise<Response> | Response) {
	vi.stubGlobal('fetch', vi.fn(impl));
}

function jsonResponse(body: unknown, status = 200) {
	return new Response(JSON.stringify(body), {
		status,
		headers: {'Content-Type': 'application/json'},
	});
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('captcha verification', () => {
	it('accepts a verified token', async () => {
		mockFetch(() => jsonResponse({status: 'ok', verified: true}));
		expect(await verifyProsopoCaptcha('t', 's', {failOpen: false})).toEqual({
			ok: true,
		});
	});

	it('rejects a token the provider did not verify', async () => {
		mockFetch(() => jsonResponse({status: 'ok', verified: false, score: 0}));
		expect(await verifyProsopoCaptcha('t', 's', {failOpen: false})).toEqual({
			ok: false,
			reason: 'failed',
		});
	});

	it('fails closed on the provider fail-open signature', async () => {
		// what Prosopo answers when THEIR provider timed out
		mockFetch(() => jsonResponse({status: 'ok', verified: true, score: 0}));
		const result = await verifyProsopoCaptcha('t', 's', {failOpen: false});
		expect(result.ok).toBe(false);
		expect(result.ok === false && result.reason).toBe('unavailable');

		// unless explicitly told otherwise
		expect(await verifyProsopoCaptcha('t', 's', {failOpen: true})).toEqual({
			ok: true,
		});
	});

	it('treats an unreachable provider as unavailable', async () => {
		mockFetch(() => {
			throw new Error('network down');
		});
		const result = await verifyProsopoCaptcha('t', 's', {failOpen: false});
		expect(result.ok === false && result.reason).toBe('unavailable');
		expect(await verifyProsopoCaptcha('t', 's', {failOpen: true})).toEqual({
			ok: true,
		});
	});

	it('treats an integration error as unavailable, not as a user failure', async () => {
		mockFetch(() =>
			jsonResponse(
				{error: {code: 400, key: 'API.INVALID_SITE_KEY', message: 'nope'}},
				400,
			),
		);
		const result = await verifyProsopoCaptcha('t', 's', {failOpen: false});
		expect(result.ok === false && result.reason).toBe('unavailable');
	});
});
