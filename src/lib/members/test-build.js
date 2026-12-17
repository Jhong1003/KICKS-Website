// Whether this is the members test build, which makes the dev-only screens
// (application forms, recruiting admin, recovery) as static pages for the test Worker
// at members-test.kicksuiuc.com:
//
//   npx astro build --config astro.members-test.config.mjs --mode members-test
//
// Vite writes import.meta.env.MODE into the code as a constant ("production" in the
// live build), so in the live build this is the constant false and the screens, their
// scripts and styles are dropped from dist/ exactly as before. The test config refuses
// to build in any other mode. The mode alone is not enough: __KICKS_MEMBERS_TEST__ is
// defined only by that config, so `astro build --mode members-test` with the live
// config still makes no screens.
export const MEMBERS_TEST_MODE = "members-test";
/* global __KICKS_MEMBERS_TEST__, __KICKS_MEMBERS_TEST_SITEKEY__ */
export const MEMBERS_TEST_BUILD = import.meta.env.MODE === MEMBERS_TEST_MODE && typeof __KICKS_MEMBERS_TEST__ !== "undefined" && __KICKS_MEMBERS_TEST__ === true;
/** The test Turnstile widget's site key (public), from wrangler.members-test-remote.jsonc. */
export const MEMBERS_TEST_SITEKEY = MEMBERS_TEST_BUILD && typeof __KICKS_MEMBERS_TEST_SITEKEY__ === "string" ? __KICKS_MEMBERS_TEST_SITEKEY__ : null;
