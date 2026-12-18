// Which build the members screens (application forms, recruiting admin, recovery) are
// in. Three cases, each a constant the bundler can see:
//   * `astro dev`: the local preview, with the local stand-in switches;
//   * the members test build, for the test Worker at members-test.kicksuiuc.com:
//       npx astro build --config astro.members-test.config.mjs --mode members-test
//     (MODE is "members-test" and only that config defines __KICKS_MEMBERS_TEST__, so
//     `astro build --mode members-test` with the live config is not a test build);
//   * the live build (`npm run build`, astro.config.mjs defines __KICKS_MEMBERS_LIVE__).
// Neither built case has the local switches; the switches exist only under `astro dev`.
export const MEMBERS_TEST_MODE = "members-test";
/* global __KICKS_MEMBERS_TEST__, __KICKS_MEMBERS_TEST_SITEKEY__ */
export const MEMBERS_TEST_BUILD = import.meta.env.MODE === MEMBERS_TEST_MODE && typeof __KICKS_MEMBERS_TEST__ !== "undefined" && __KICKS_MEMBERS_TEST__ === true;
/** The test Turnstile widget's site key (public), from wrangler.members-test-remote.jsonc. */
export const MEMBERS_TEST_SITEKEY = MEMBERS_TEST_BUILD && typeof __KICKS_MEMBERS_TEST_SITEKEY__ === "string" ? __KICKS_MEMBERS_TEST_SITEKEY__ : null;

// The live build (astro.config.mjs, `npm run build`): the same screens as the test
// build, made for kicksuiuc.com — no local switches, no test banners. Never true under
// `astro dev` (local preview, with its switches) or in the members test build.
/* global __KICKS_MEMBERS_LIVE__, __KICKS_MEMBERS_LIVE_SITEKEY__ */
export const MEMBERS_LIVE_BUILD = !import.meta.env.DEV && !MEMBERS_TEST_BUILD && typeof __KICKS_MEMBERS_LIVE__ !== "undefined" && __KICKS_MEMBERS_LIVE__ === true;
/** Pages for a real server (test or live): built, real Access and Turnstile, no switches. */
export const MEMBERS_SERVER_BUILD = MEMBERS_TEST_BUILD || MEMBERS_LIVE_BUILD;
/** The Turnstile site key (public) of the build's own widget; null under `astro dev`. */
export const MEMBERS_SITEKEY = MEMBERS_TEST_BUILD ? MEMBERS_TEST_SITEKEY
	: MEMBERS_LIVE_BUILD && typeof __KICKS_MEMBERS_LIVE_SITEKEY__ === "string" ? __KICKS_MEMBERS_LIVE_SITEKEY__ : null;
