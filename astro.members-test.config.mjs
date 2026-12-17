// @ts-check
// The members TEST build: the same site with the dev-only screens (application forms,
// recruiting admin, recovery) made as static pages, for the test Worker at
// members-test.kicksuiuc.com. Written to dist-members-test/, never dist/: the live
// build (astro.config.mjs) is unchanged and still has none of these screens.
//
//   npx astro build --config astro.members-test.config.mjs --mode members-test
//
// The mode is what src/lib/members/test-build.js reads; this file stops any other mode,
// so the screens are never built half-way.
// The screens are built without the local stand-in switches (made-up sign-in, opening
// the recovery path by cookie). The Turnstile site key (public) comes from
// wrangler.members-test-remote.jsonc; while it is empty, Cloudflare's always-passing
// test key is used, which the real Siteverify then refuses.
import { readFileSync } from 'node:fs';
import { defineConfig } from 'astro/config';
import { parseJsonc } from './d1/local_guard.mjs';

/** Same value as MEMBERS_TEST_MODE in src/lib/members/test-build.js. */
const MODE = 'members-test';
const argv = process.argv;
const i = argv.findIndex((a) => a === '--mode' || a.startsWith('--mode='));
const mode = i < 0 ? undefined : argv[i].includes('=') ? argv[i].slice(7) : argv[i + 1];
if (mode !== MODE) throw new Error(`build the members test site with --mode ${MODE}`);
const sitekey = parseJsonc(readFileSync('wrangler.members-test-remote.jsonc', 'utf8')).vars?.TURNSTILE_SITEKEY || null;

export default defineConfig({
	site: 'https://members-test.kicksuiuc.com',
	outDir: './dist-members-test',
	vite: {
		define: {
			__KICKS_MEMBERS_TEST__: 'true',
			__KICKS_MEMBERS_TEST_SITEKEY__: JSON.stringify(sitekey),
		},
	},
});
