// @ts-check
import { readFileSync } from 'node:fs';
import { defineConfig } from 'astro/config';
import { parseJsonc } from './d1/local_guard.mjs';

// The live build also makes the members screens (application forms, recruiting admin,
// recovery) as static pages, without the local stand-in switches; see
// src/lib/members/test-build.js. The live Turnstile site key (public) comes from
// wrangler.jsonc, so the page and the Worker's Siteverify use the same widget.
const sitekey = parseJsonc(readFileSync('wrangler.jsonc', 'utf8')).vars?.TURNSTILE_SITEKEY;
// A missing or malformed key stops the build: the page must never fall back to
// Cloudflare's always-passing test key on the live site.
if (typeof sitekey !== 'string' || !/^0x[0-9A-Za-z_-]{10,}$/.test(sitekey)) throw new Error('wrangler.jsonc vars.TURNSTILE_SITEKEY is missing or malformed');

// https://astro.build/config
export default defineConfig({
	// Lets Astro.site resolve absolute URLs (og:url, og:image) correctly
	// from any page, including nested routes like /players/[id].
	site: 'https://kicksuiuc.com',
	vite: {
		define: {
			__KICKS_MEMBERS_LIVE__: 'true',
			__KICKS_MEMBERS_LIVE_SITEKEY__: JSON.stringify(sitekey),
		},
	},
});
