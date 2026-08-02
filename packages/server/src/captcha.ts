const PROSOPO_VERIFY_ENDPOINT = 'https://api.prosopo.io/siteverify';
const VERIFY_TIMEOUT_MS = 10000;

type VerifyResponse = {
	status?: string;
	verified?: boolean;
	score?: number;
	reason?: string;
	error?: {code?: number; key?: string; message?: string};
};

export type CaptchaVerification =
	| {ok: true}
	// the user did not pass the challenge, telling them so is safe
	| {ok: false; reason: 'failed'}
	// we could not get a trustworthy answer out of the provider
	| {ok: false; reason: 'unavailable'; details: string};

/**
 * Verifies a Procaptcha token against the Prosopo API.
 *
 * Prosopo fails OPEN: when their own verification provider times out they
 * answer `{verified: true, score: 0}`, which would let a bot through. We treat
 * that signature as "provider unavailable" and fail CLOSED unless `failOpen`
 * is set.
 *
 * Note for Premium tier accounts: a genuine human also scores 0 (the score
 * grows towards 1 for bots), so those accounts should either set
 * CAPTCHA_FAIL_OPEN=true or rely on the rate limiter alone.
 */
export async function verifyProsopoCaptcha(
	token: string,
	secret: string,
	options: {failOpen: boolean; ip?: string},
): Promise<CaptchaVerification> {
	const {failOpen, ip} = options;

	const unavailable = (details: string): CaptchaVerification =>
		failOpen ? {ok: true} : {ok: false, reason: 'unavailable', details};

	let response: Response;
	try {
		response = await fetch(PROSOPO_VERIFY_ENDPOINT, {
			method: 'POST',
			headers: {'Content-Type': 'application/json'},
			body: JSON.stringify(ip ? {token, secret, ip} : {token, secret}),
			signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return unavailable(`request to captcha provider failed: ${message}`);
	}

	let result: VerifyResponse;
	try {
		result = (await response.json()) as VerifyResponse;
	} catch (err) {
		return unavailable(
			`captcha provider returned a non JSON response (status ${response.status})`,
		);
	}

	if (!response.ok || result.error) {
		// 4xx here means our own integration is wrong (bad secret, malformed body),
		// 5xx means their side is down. Neither is the user's fault.
		return unavailable(
			`captcha provider error (status ${response.status}): ${
				result.error?.key ?? 'unknown'
			} ${result.error?.message ?? ''}`.trim(),
		);
	}

	if (result.verified !== true) {
		return {ok: false, reason: 'failed'};
	}

	if (result.score === 0) {
		return unavailable(
			'captcha provider returned its fail-open signature (verified with score 0)',
		);
	}

	return {ok: true};
}

export async function hashToken(token: string): Promise<string> {
	const data = new TextEncoder().encode(token);
	const digest = await crypto.subtle.digest('SHA-256', data);
	return Array.from(new Uint8Array(digest))
		.map((b) => b.toString(16).padStart(2, '0'))
		.join('');
}
