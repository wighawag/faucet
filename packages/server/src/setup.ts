import {MiddlewareHandler} from 'hono/types';
import {ServerOptions} from './types.js';
import {Env} from './env.js';
import {RemoteSQLStorage} from './storage/RemoteSQLStorage.js';
import {checkConfig} from './config.js';

export type SetupOptions<CustomEnv extends Env> = {
	serverOptions: ServerOptions<CustomEnv>;
};

export type Config<CustomEnv extends Env> = {
	storage: RemoteSQLStorage;
	env: CustomEnv;
};

declare module 'hono' {
	interface ContextVariableMap {
		config: Config<Env>; // We cannot use generics here, but that is fine as server code is expected to only use Env
	}
}

// Cloudflare Workers has no boot hook, so the configuration is reported once
// per isolate instead: an operator gets the same errors and warnings the node
// cli prints at startup, on the first request the isolate serves.
let configReported = false;

function reportConfigOnce(env: Env): void {
	if (configReported) {
		return;
	}
	configReported = true;
	const issues = checkConfig(env);
	for (const line of issues.info) {
		console.log(line);
	}
	for (const warning of issues.warnings) {
		console.warn(`WARNING: ${warning}`);
	}
	for (const error of issues.errors) {
		console.error(`ERROR: ${error}`);
	}
}

export function setup<CustomEnv extends Env>(
	options: SetupOptions<CustomEnv>,
): MiddlewareHandler {
	const {getDB, getEnv} = options.serverOptions;

	return async (c, next) => {
		const env = getEnv(c);
		reportConfigOnce(env);
		const db = getDB(c);
		const storage = new RemoteSQLStorage(db);

		c.set('config', {
			storage,
			env,
		});

		return next();
	};
}
