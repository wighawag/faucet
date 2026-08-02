import {defineConfig, loadEnv} from 'vite';
import {svelte} from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import path from 'path';

export default defineConfig(({command, mode}) => {
	// The captcha site key is inlined at build time. Without it the widget can
	// never hand out a token and the deployed faucet is silently unusable, so we
	// refuse to produce such a build unless it is explicitly asked for.
	if (command === 'build') {
		const env = loadEnv(mode, process.cwd(), 'VITE_');
		if (!env.VITE_PROSOPO_SITE_KEY && process.env.ALLOW_NO_CAPTCHA !== 'true') {
			throw new Error(
				`VITE_PROSOPO_SITE_KEY is not set: the captcha widget would never produce a token and nobody could claim.\n` +
					`Set it in packages/frontend/.env.local (or in the build environment), or build with ALLOW_NO_CAPTCHA=true if the server runs with DISABLE_CAPTCHA=true.`,
			);
		}
	}

	return {
		plugins: [svelte(), tailwindcss()],
		resolve: {
			alias: {
				$lib: path.resolve('./src/lib'),
			},
		},
		build: {
			outDir: 'dist',
			assetsDir: 'assets',
			rollupOptions: {
				output: {
					entryFileNames: 'assets/[name]-[hash].js',
					chunkFileNames: 'assets/[name]-[hash].js',
					assetFileNames: 'assets/[name]-[hash].[ext]',
				},
			},
		},
		server: {
			proxy: {
				'/api': 'http://localhost:34005',
			},
		},
	};
});
