// Keeps the d1/ test scripts on this computer.
//
// remote_write_test.mjs and phone_test.mjs run only against a throwaway
// local D1 in .wrangler/test-state (kept apart from any other local state),
// through wrangler.league-test.jsonc. checkLocalOnly() stops a script before
// it runs anything if that setup has drifted: --remote on the command line,
// "remote": true in the test config, a database id or name that the live
// site uses (read from wrangler.jsonc), or any binding other than LEAGUE_DB
// and the static files. It reads two files and sends nothing anywhere.
import { readFileSync } from "node:fs";

export const TEST_CONFIG = "wrangler.league-test.jsonc";
export const TEST_DB = "kicks-league-local-test";
export const PERSIST = ".wrangler/test-state";
/** Every wrangler call from the test scripts carries these. */
export const LOCAL_ARGS = ["--local", "-c", TEST_CONFIG, "--persist-to", PERSIST];
/** ...and runs with these: no usage metrics, no download of Cloudflare's request-metadata file. */
export const LOCAL_ENV = { ...process.env, WRANGLER_SEND_METRICS: "false", CLOUDFLARE_CF_FETCH_ENABLED: "false" };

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
export function localOnlyProblems(argv, testConfig, liveConfig) {
	const problems = [];
	if (argv.some((a) => a === "--remote" || a.startsWith("--remote="))) problems.push("--remote is not allowed");
	if (/"remote"\s*:\s*true/.test(JSON.stringify(testConfig))) problems.push(`${TEST_CONFIG} has "remote": true`);
	for (const key of Object.keys(testConfig)) if (!ALLOWED_KEYS.has(key)) problems.push(`${TEST_CONFIG} has "${key}" (only LEAGUE_DB and static files are allowed)`);
	const live = liveConfig.d1_databases ?? [];
	const liveIds = new Set(live.map((d) => d.database_id)), liveNames = new Set(live.map((d) => d.database_name));
	const dbs = testConfig.d1_databases ?? [];
	if (dbs.length !== 1) problems.push(`${TEST_CONFIG} must have exactly one D1 database`);
	for (const d of dbs) {
		if (liveIds.has(d.database_id)) problems.push(`${TEST_CONFIG} uses a live database_id`);
		if (liveNames.has(d.database_name)) problems.push(`${TEST_CONFIG} uses a live database_name (${d.database_name})`);
		if (d.database_name !== TEST_DB) problems.push(`${TEST_CONFIG} database_name must be ${TEST_DB}`);
		if (d.binding !== "LEAGUE_DB") problems.push(`${TEST_CONFIG} binding must be LEAGUE_DB`);
	}
	return problems;
}

/** Stops the script (exit 1) unless it is safely local. */
export function checkLocalOnly(argv = process.argv.slice(2)) {
	let problems;
	try {
		problems = localOnlyProblems(argv, parseJsonc(readFileSync(TEST_CONFIG, "utf8")), parseJsonc(readFileSync("wrangler.jsonc", "utf8")));
	} catch (e) {
		problems = [`could not read the configs: ${e.message}`];
	}
	if (problems.length) {
		console.error("Refusing to run (local test only):\n  - " + problems.join("\n  - "));
		process.exit(1);
	}
}
