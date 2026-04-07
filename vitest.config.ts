import { defineConfig } from 'vitest/config';
import { cloudflareTest } from '@cloudflare/vitest-pool-workers';

export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: { configPath: './wrangler.toml' },
			// fp-2ru: provide a deterministic CSRF allowlist for the
			// originCheck tests. Production sets ALLOWED_ORIGINS via wrangler
			// secrets/vars; .dev.vars stays local-only.
			miniflare: {
				bindings: {
					ALLOWED_ORIGINS: 'https://files.filepilot.cloud',
				},
			},
		}),
	],
});
