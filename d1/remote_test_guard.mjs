#!/usr/bin/env node
// Run before every command against the members TEST environment:
//
//   node d1/remote_test_guard.mjs            the config only
//   node d1/remote_test_guard.mjs --built    ...and the test build in dist-members-test/
//
// It stops (exit 1) if wrangler.members-test-remote.jsonc could touch anything of the
// live site: the live Worker's name, a live database's name or id (read from
// wrangler.jsonc), the live hosts, a binding other than MEMBERS_DB, the static files and the
// sign-in rate limit (in its own namespace),
// a workers.dev or preview address, a live Access audience, the recovery path's opening
// written into the file, or a database id not filled in yet. With --built it also stops
// if the test build has the local stand-in switches in it or is missing a screen. It
// reads files only: no wrangler, no network, nothing written.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseJsonc, PLACEHOLDER_ID } from "./local_guard.mjs";

export const REMOTE_CONFIG = "wrangler.members-test-remote.jsonc";
export const REMOTE_TARGET = Object.freeze({
	name: "kicks-members-test",
	main: "d1/members_test_worker.mjs",
	host: "members-test.kicksuiuc.com",
	db: "kicks-members-test",
	binding: "MEMBERS_DB",
	migrations: "migrations-members",
	out: "dist-members-test",
});
const KEYS = new Set(["$schema", "name", "main", "compatibility_date", "workers_dev", "preview_urls", "routes", "assets", "vars", "d1_databases", "ratelimits"]);
// No Access team or audience: the test host is Google sign-in only, so an Access token must
// never count there (the handlers would still accept one if these were set).
const VARS = new Set(["KICKS_CURRENT_SEASON", "TURNSTILE_SITEKEY", "GOOGLE_CLIENT_ID"]);
const LIVE_HOSTS = ["kicksuiuc.com", "www.kicksuiuc.com"];
/** Text that only the local Worker's stand-ins use; none of it may be in the test build. */
export const STAND_IN_MARKERS = ["kicks-local-as", "kicks-local-recovery-until", "XXXX.DUMMY.TOKEN.XXXX"];
/** One page of each dev-only screen that the test build must have, and text it must hold. */
export const BUILT_PAGES = Object.freeze({
	"admin/recruitment/index.html": "<h1>모집 관리</h1>",
	"admin/recovery/index.html": "<h1>복구</h1>",
	"apply-preview/new-player/index.html": "data-application=",
});

/** What is wrong with the test config; empty means it may be used. */
export function remoteTestProblems(config, live, { allowPlaceholder = false } = {}) {
	const t = REMOTE_TARGET;
	const problems = [];
	const liveDbs = live.d1_databases ?? [];
	if (config.name !== t.name || config.name === live.name) problems.push(`name must be ${t.name}`);
	if (config.main !== t.main) problems.push(`main must be ${t.main}`);
	if (config.workers_dev !== false) problems.push("workers_dev must be false");
	if (config.preview_urls !== false) problems.push("preview_urls must be false");
	for (const key of Object.keys(config)) if (!KEYS.has(key)) problems.push(`"${key}" is not allowed (only MEMBERS_DB, the static files and the listed vars)`);
	const routes = config.routes ?? [];
	if (routes.length !== 1) problems.push("exactly one route (the test host)");
	for (const r of routes) {
		const pattern = typeof r === "string" ? r : r?.pattern;
		if (typeof r !== "object" || r.custom_domain !== true) problems.push("the route must be a custom domain");
		if (pattern !== t.host) problems.push(`the route must be ${t.host}`);
		if (LIVE_HOSTS.some((h) => String(pattern ?? "").replace(/\/.*$/, "").replace(/^\*\.?/, "") === h)) problems.push("the route is a live host");
		if (r?.zone_id !== undefined || r?.zone_name !== undefined) problems.push("the route must not name a zone");
	}
	const a = config.assets ?? {};
	if (a.directory !== `./${t.out}`) problems.push(`assets.directory must be ./${t.out}`);
	if (a.binding !== "ASSETS") problems.push("assets.binding must be ASSETS");
	if (a.run_worker_first !== true) problems.push("assets.run_worker_first must be true (the Worker decides what is served)");
	const vars = config.vars ?? {};
	for (const [k, v] of Object.entries(vars)) {
		if (!VARS.has(k)) problems.push(`vars.${k} is not allowed${k === "MEMBERS_RECOVERY_UNTIL" ? " (pass it with --var on one deploy)" : ""}`);
		if (typeof v !== "string") problems.push(`vars.${k} must be text`);
	}
	if (!/^[A-Z]{2}\d{2}$/.test(vars.KICKS_CURRENT_SEASON ?? "")) problems.push("vars.KICKS_CURRENT_SEASON looks like SP27");
	// The Access signing keys are fetched from this address: only the club's own team
	// (the one the live config names) or empty while the test apps don't exist yet.
	if (vars.ACCESS_TEAM_DOMAIN && vars.ACCESS_TEAM_DOMAIN !== live.vars?.ACCESS_TEAM_DOMAIN) problems.push("vars.ACCESS_TEAM_DOMAIN must be empty or the club's own Access team (as in wrangler.jsonc)");
	const liveAuds = new Set(Object.entries(live.vars ?? {}).filter(([k]) => /AUD$/.test(k)).map(([, v]) => v).filter(Boolean));
	const auds = ["STAFF_ACCESS_AUD", "RECRUIT_ACCESS_AUD", "RECOVERY_ACCESS_AUD"].map((k) => vars[k]).filter(Boolean);
	if (auds.some((v) => liveAuds.has(v))) problems.push("an Access audience is a live app's: each test path needs its own test app");
	if (new Set(auds).size !== auds.length) problems.push("the three Access audiences must differ");
	if (vars.GOOGLE_CLIENT_ID !== undefined && !/^\d+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(vars.GOOGLE_CLIENT_ID)) problems.push("vars.GOOGLE_CLIENT_ID does not look like a Google OAuth client id");
	// Only the sign-in limit, in a namespace of its own (sharing the live one would let test
	// traffic use up live sign-ins).
	const limits = config.ratelimits ?? [];
	const liveNs = new Set((live.ratelimits ?? []).map((l) => String(l.namespace_id)));
	if (!Array.isArray(limits)) problems.push("ratelimits must be a list");
	else for (const l of limits) {
		if (l?.name !== "LOGIN_LIMIT") problems.push("ratelimits may hold LOGIN_LIMIT only");
		if (liveNs.has(String(l?.namespace_id))) problems.push("LOGIN_LIMIT's namespace_id is a live one");
	}
	const dbs = config.d1_databases ?? [];
	if (dbs.length !== 1) problems.push("exactly one D1 database");
	for (const d of dbs) {
		if (d.binding !== t.binding) problems.push(`the database binding must be ${t.binding}`);
		if (d.database_name !== t.db) problems.push(`database_name must be ${t.db}`);
		if (liveDbs.some((l) => l.database_name === d.database_name)) problems.push("database_name is a live database's");
		if (liveDbs.some((l) => l.database_id === d.database_id)) problems.push("database_id is a live database's");
		if (d.database_id === PLACEHOLDER_ID && !allowPlaceholder) problems.push("database_id is still the placeholder (fill it in after creating the test database)");
		if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(String(d.database_id))) problems.push("database_id does not look like a D1 id");
		if (d.migrations_dir !== t.migrations) problems.push(`migrations_dir must be ${t.migrations}`);
		if (d.preview_database_id !== undefined) problems.push("no preview_database_id");
	}
	return problems;
}

function* files(dir) {
	for (const name of readdirSync(dir)) {
		const full = join(dir, name);
		if (statSync(full).isDirectory()) yield* files(full);
		else yield full;
	}
}

/** What is wrong with the test build folder; empty means it may be deployed. */
export function builtProblems(dir = REMOTE_TARGET.out) {
	if (!existsSync(dir)) return [`${dir}/ is missing: npx astro build --config astro.members-test.config.mjs`];
	const problems = [];
	for (const [page, text] of Object.entries(BUILT_PAGES)) {
		const f = join(dir, page);
		if (!existsSync(f) || !statSync(f).isFile()) problems.push(`${dir}/${page} is missing`);
		else if (!readFileSync(f, "utf8").includes(text)) problems.push(`${dir}/${page} is not the test screen`);
	}
	// Every file, whatever its name: anything in the folder can be served.
	for (const f of files(dir)) {
		const text = readFileSync(f).toString("latin1");
		for (const m of STAND_IN_MARKERS) if (text.includes(m)) problems.push(`${f} has local stand-in code (${m})`);
	}
	return problems;
}

export function main(argv = process.argv.slice(2)) {
	let problems;
	try {
		problems = remoteTestProblems(parseJsonc(readFileSync(REMOTE_CONFIG, "utf8")), parseJsonc(readFileSync("wrangler.jsonc", "utf8")));
		// Always the folder the config deploys (assets.directory is checked above).
		if (argv.includes("--built")) problems.push(...builtProblems());
		for (const a of argv) if (a !== "--built") problems.push(`unknown option ${a}`);
	} catch {
		problems = ["could not read the configs (run from the repository folder)"];
	}
	if (problems.length) {
		console.error("Stop (members test environment):\n  - " + problems.join("\n  - "));
		process.exitCode = 1;
		return;
	}
	console.log("ok");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
