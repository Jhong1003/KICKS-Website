// Keeps the d1/ test scripts on this computer.
//
// remote_write_test.mjs and phone_test.mjs run only against a throwaway
// local D1 in .wrangler/test-state (kept apart from any other local state),
// through wrangler.league-test.jsonc. checkLocalOnly() stops a script before
// it runs anything if that setup has drifted: --remote on the command line,
// "remote": true in the test config, a database id or name that the live
// site uses (read from wrangler.jsonc), or any binding other than LEAGUE_DB
// and the static files. It reads two files and sends nothing anywhere.
//
// The members database (migrations-members/) has its own local test config,
// wrangler.members-test.jsonc, checked the same way with MEMBERS_TARGET: one
// MEMBERS_DB binding with a placeholder id, nothing else. The live config has
// no members database at all yet.
//
// The application form's server side (Application B-1) has its own config too,
// wrangler.recruit-test.jsonc, checked with RECRUIT_TARGET: the same placeholder
// MEMBERS_DB and nothing else, the local-only Worker d1/recruit_local_worker.mjs as
// its main, no static files, its own state folder (.wrangler/recruit-test-state), and
// `wrangler dev` started on 127.0.0.1 only (recruitDevArgs): any --ip/--host or
// tunnel option on the command line is refused, and the scripts pass wrangler only
// the few variables in RECRUIT_ENV_ALLOW (no sign-ins of any kind).
import { readFileSync } from "node:fs";

export const TEST_CONFIG = "wrangler.league-test.jsonc";
export const TEST_DB = "kicks-league-local-test";
/** Which local test config, database name and binding a check is about. */
export const LEAGUE_TARGET = Object.freeze({ config: TEST_CONFIG, db: TEST_DB, binding: "LEAGUE_DB" });
export const MEMBERS_TARGET = Object.freeze({ config: "wrangler.members-test.jsonc", db: "kicks-members-local-test", binding: "MEMBERS_DB" });
export const RECRUIT_TARGET = Object.freeze({
	config: "wrangler.recruit-test.jsonc",
	db: "kicks-members-local-test",
	binding: "MEMBERS_DB",
	main: "d1/recruit_local_worker.mjs",
	persist: ".wrangler/recruit-test-state",
	loopbackOnly: true,
});
/** The only database id a local test config may carry. */
export const PLACEHOLDER_ID = "00000000-0000-4000-8000-000000000000";
export const PERSIST = ".wrangler/test-state";
/** Every wrangler call from the test scripts carries these. */
export const LOCAL_ARGS = ["--local", "-c", TEST_CONFIG, "--persist-to", PERSIST];
/** ...and runs with these: no usage metrics, no download of Cloudflare's request-metadata file. */
export const LOCAL_ENV = { ...process.env, WRANGLER_SEND_METRICS: "false", CLOUDFLARE_CF_FETCH_ENABLED: "false" };
/**
 * The only variables the recruitment scripts pass on to wrangler (and keep for
 * themselves): named one by one, nothing by prefix. Everything else in the
 * environment — GitHub, cloud or session sign-ins, proxy settings — stays out, so a
 * child process never sees it. Nothing here needs the network.
 */
export const RECRUIT_ENV_ALLOW = Object.freeze(["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "TZ"]);
/** The environment for the recruitment scripts, built from `source` with RECRUIT_ENV_ALLOW only. */
export function recruitEnv(source = process.env) {
	const env = {};
	for (const k of RECRUIT_ENV_ALLOW) if (typeof source[k] === "string") env[k] = source[k];
	env.WRANGLER_SEND_METRICS = "false";
	env.CLOUDFLARE_CF_FETCH_ENABLED = "false";
	return env;
}
export const RECRUIT_ENV = Object.freeze(recruitEnv());
/** wrangler d1 arguments for the recruitment test database. */
export const RECRUIT_LOCAL_ARGS = ["--local", "-c", RECRUIT_TARGET.config, "--persist-to", RECRUIT_TARGET.persist];
/** Arguments after `wrangler` for the recruitment Worker: `dev` on this computer's loopback address only. */
export const recruitDevArgs = (port) => ["dev", ...RECRUIT_LOCAL_ARGS, "--ip", "127.0.0.1", "--port", String(port)];
/** Command-line options that would open the local Worker to other machines. */
const NOT_LOOPBACK = /^--(ip|host|local-upstream|routes?|tunnel|share|public)(=|$)|tunnel/i;

const ALLOWED_KEYS = new Set(["$schema", "name", "main", "compatibility_date", "workers_dev", "preview_urls", "assets", "d1_databases"]);

/** JSONC → JSON: drops // and /* *\/ comments outside strings, then trailing commas. */
export function parseJsonc(text) {
	let out = "", inString = false;
	for (let i = 0; i < text.length; i++) {
		const c = text[i], next = text[i + 1];
		if (inString) {
			out += c;
			if (c === "\\") { out += next ?? ""; i++; } else if (c === "\"") inString = false;
		} else if (c === "\"") { inString = true; out += c; }
		else if (c === "/" && next === "/") { while (i < text.length && text[i] !== "\n") i++; out += "\n"; }
		else if (c === "/" && next === "*") { i += 2; while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++; i++; }
		else out += c;
	}
	return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

/** What is wrong with running locally; empty means safe. */
export function localOnlyProblems(argv, testConfig, liveConfig, target = LEAGUE_TARGET) {
	const { config: TEST_CONFIG, db: TEST_DB, binding } = target;
	const problems = [];
	if (argv.some((a) => a === "--remote" || a.startsWith("--remote="))) problems.push("--remote is not allowed");
	if (/"remote"\s*:\s*true/.test(JSON.stringify(testConfig))) problems.push(`${TEST_CONFIG} has "remote": true`);
	if (target.loopbackOnly) {
		for (const a of argv) if (NOT_LOOPBACK.test(a)) problems.push(`${a} is not allowed (127.0.0.1 only)`);
		if (testConfig.assets !== undefined) problems.push(`${TEST_CONFIG} must not serve static files`);
	}
	if (target.main !== undefined && testConfig.main !== target.main) problems.push(`${TEST_CONFIG} main must be ${target.main}`);
	for (const key of Object.keys(testConfig)) if (!ALLOWED_KEYS.has(key)) problems.push(`${TEST_CONFIG} has "${key}" (only ${binding} and static files are allowed)`);
	const live = liveConfig.d1_databases ?? [];
	const liveIds = new Set(live.map((d) => d.database_id)), liveNames = new Set(live.map((d) => d.database_name));
	const dbs = testConfig.d1_databases ?? [];
	if (dbs.length !== 1) problems.push(`${TEST_CONFIG} must have exactly one D1 database`);
	for (const d of dbs) {
		if (liveIds.has(d.database_id)) problems.push(`${TEST_CONFIG} uses a live database_id`);
		if (liveNames.has(d.database_name)) problems.push(`${TEST_CONFIG} uses a live database_name (${d.database_name})`);
		if (d.database_name !== TEST_DB) problems.push(`${TEST_CONFIG} database_name must be ${TEST_DB}`);
		if (d.binding !== binding) problems.push(`${TEST_CONFIG} binding must be ${binding}`);
		if (d.database_id !== PLACEHOLDER_ID) problems.push(`${TEST_CONFIG} database_id must be the placeholder`);
		if (d.preview_database_id !== undefined) problems.push(`${TEST_CONFIG} must not have a preview_database_id`);
	}
	return problems;
}

/** Stops the script (exit 1) unless it is safely local. */
export function checkLocalOnly(argv = process.argv.slice(2), target = LEAGUE_TARGET) {
	let problems;
	try {
		problems = localOnlyProblems(argv, parseJsonc(readFileSync(target.config, "utf8")), parseJsonc(readFileSync("wrangler.jsonc", "utf8")), target);
	} catch (e) {
		problems = [`could not read the configs: ${e.message}`];
	}
	if (problems.length) {
		console.error("Refusing to run (local test only):\n  - " + problems.join("\n  - "));
		process.exit(1);
	}
}
