import path from 'node:path';
import {defineConfig} from 'vitest/config';
import {
	cloudflareTest,
	readD1Migrations,
} from '@cloudflare/vitest-pool-workers';

export default defineConfig(async () => {
	// Read all migrations in the `migrations` directory
	const migrationsPath = path.join(
		__dirname,
		'../../packages/server/src/schema/sql',
	);
	const migrations = await readD1Migrations(migrationsPath);
	return {
		plugins: [
			cloudflareTest({
				wrangler: {
					configPath: './wrangler.toml',
					environment: 'production',
				},
				miniflare: {
					// Add a test-only binding for migrations, so we can apply them in a
					// setup file
					bindings: {TEST_MIGRATIONS: migrations},
				},
			}),
		],
		test: {
			setupFiles: ['./test/vitest/apply-migrations.ts'],
		},
	};
});
