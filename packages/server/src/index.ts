import {Hono} from 'hono';
import {cors} from 'hono/cors';
import {ServerOptions} from './types.js';
import {hc} from 'hono/client';
import {HTTPException} from 'hono/http-exception';
import {Env, getCorsOrigins} from './env.js';
import {getAPI} from './api/index.js';
import {RemoteSQL} from 'remote-sql';
import {RemoteSQLStorage} from './storage/RemoteSQLStorage.js';

export type {Env};
export {RemoteSQLStorage};
export {verifyProsopoCaptcha} from './captcha.js';
export type {CaptchaVerification} from './captcha.js';
export {DEFAULT_CORS_ORIGINS, DEFAULT_CLAIM_COOLDOWN_SECONDS} from './env.js';

/**
 * Creates the tables the faucet needs. Idempotent, safe to call on every boot.
 */
export async function setupDB(db: RemoteSQL): Promise<void> {
	await new RemoteSQLStorage(db).setup();
}

export function createServer<CustomEnv extends Env>(
	options: ServerOptions<CustomEnv>,
) {
	const app = new Hono<{Bindings: CustomEnv}>();

	const api = getAPI(options);

	// The frontend is served from the same origin as the api, so this only
	// controls which OTHER sites may drive the faucet from a browser.
	const corsSetup = cors({
		origin: (origin, c) => {
			const allowed = getCorsOrigins(options.getEnv(c as any));
			if (allowed === '*') {
				return origin || '*';
			}
			return allowed.includes(origin) ? origin : null;
		},
		allowHeaders: [
			'X-Custom-Header',
			'Upgrade-Insecure-Requests',
			'Content-Type',
			'SIGNATURE',
		],
		allowMethods: ['POST', 'GET', 'HEAD', 'OPTIONS'],
		exposeHeaders: ['Content-Length', 'X-Kuma-Revision', 'Retry-After'],
		maxAge: 600,
		credentials: true,
	});

	return app
		.use('/api/*', corsSetup)
		.route('/api/', api)
		.onError((err, c) => {
			const config = c.get('config');
			const env = config?.env || {};
			console.error(err);
			if (err instanceof HTTPException) {
				if (err.res) {
					return err.getResponse();
				}
			}

			return c.json(
				{
					success: false,
					errors: [
						{
							name: 'name' in err ? err.name : undefined,
							code: 'code' in err ? err.code : 5000,
							status: 'status' in err ? err.status : undefined,
							message: err.message,
							cause: env.DEV ? err.cause : undefined,
							stack: env.DEV ? err.stack : undefined,
						},
					],
				},
				500,
			);
		});
}

export type App = ReturnType<typeof createServer>;

// this is a trick to calculate the type when compiling
const client = hc<App>('');
export type Client = typeof client;
export const createClient = (...args: Parameters<typeof hc>): Client =>
	hc<App>(...args);
