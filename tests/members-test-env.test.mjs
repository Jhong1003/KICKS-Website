// The members test environment (members-test.kicksuiuc.com): the guard run before every
// command, the test Worker (no stand-ins), the test build of the dev-only screens, and
// the read-only schema check used after the emergency recovery procedure. Nothing here
// reaches Cloudflare: configs are read from disk, the Worker gets a made-up env, and the
// databases are SQLite in memory with made-up rows.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { parseJsonc, PLACEHOLDER_ID } from "../d1/local_guard.mjs";
import { builtProblems, REMOTE_CONFIG, remoteTestProblems, STAND_IN_MARKERS } from "../d1/remote_test_guard.mjs";
import { route, TEST_HOST } from "../d1/members_test_worker.mjs";
import { compareSchema, loadDatabase, migrationSchema, schemaObjects } from "../d1/members_restore.mjs";

const config = () => parseJsonc(readFileSync(REMOTE_CONFIG, "utf8"));
const live = parseJsonc(readFileSync("wrangler.jsonc", "utf8"));
const REAL_ID = "0f1e2d3c-4b5a-4687-9a8b-7c6d5e4f3a2b"; // made up
const filled = () => {
	const c = config();
	c.d1_databases[0].database_id = REAL_ID;
	return c;
};

test("guard: the committed config passes as it is: test values filled in, none of them live", () => {
	const c = config();
	assert.deepEqual(remoteTestProblems(c, live), []);
	assert.notEqual(c.d1_databases[0].database_id, PLACEHOLDER_ID);
	// No Cloudflare Access in front of the test host any more: staff sign in with Google only.
	for (const k of ["ACCESS_TEAM_DOMAIN", "STAFF_ACCESS_AUD", "RECRUIT_ACCESS_AUD", "RECOVERY_ACCESS_AUD"]) assert.equal(c.vars[k], undefined, k);
	assert.match(c.vars.GOOGLE_CLIENT_ID, /^\d+-[a-z0-9]+\.apps\.googleusercontent\.com$/);
	assert.match(c.vars.TURNSTILE_SITEKEY, /^0x[0-9A-Za-z_-]+$/, "a real site key, not the always-passing test key");
	const placeholder = config();
	placeholder.d1_databases[0].database_id = PLACEHOLDER_ID;
	assert.match(remoteTestProblems(placeholder, live).join("\n"), /placeholder/);
	assert.deepEqual(remoteTestProblems(filled(), live), []);
	const own = filled();
	own.vars.ACCESS_TEAM_DOMAIN = "https://made-up-team.cloudflareaccess.com";
	assert.match(remoteTestProblems(own, live).join("\n"), /ACCESS_TEAM_DOMAIN is not allowed/, "Google sign-in only: not even the club's own Access team");
	for (const k of ["STAFF_ACCESS_AUD", "RECRUIT_ACCESS_AUD", "RECOVERY_ACCESS_AUD"]) {
		const c = filled();
		c.vars[k] = "c".repeat(64);
		assert.match(remoteTestProblems(c, live).join("\n"), new RegExp(`${k} is not allowed`), k);
	}
});

test("guard: anything that could reach the live site is refused", () => {
	const liveDb = live.d1_databases[0];
	// The live config has no Access values any more: stand-ins check that the guard still compares.
	const liveAud = "d".repeat(64);
	const cases = {
		"live Worker name": (c) => { c.name = "kicks-website"; },
		"another main": (c) => { c.main = "worker/index.js"; },
		"live database id": (c) => { c.d1_databases[0].database_id = liveDb.database_id; },
		"live database name": (c) => { c.d1_databases[0].database_name = liveDb.database_name; },
		"other binding name": (c) => { c.d1_databases[0].binding = "LEAGUE_DB"; },
		"second database": (c) => { c.d1_databases.push({ ...c.d1_databases[0], binding: "X" }); },
		"preview database": (c) => { c.d1_databases[0].preview_database_id = REAL_ID; },
		"other migrations": (c) => { c.d1_databases[0].migrations_dir = "migrations"; },
		"bad id": (c) => { c.d1_databases[0].database_id = "kicks-members"; },
		"R2": (c) => { c.r2_buckets = [{ binding: "RECEIPTS", bucket_name: "kicks-receipts" }]; },
		"AI": (c) => { c.ai = { binding: "AI" }; },
		"KV": (c) => { c.kv_namespaces = [{ binding: "K", id: "x" }]; },
		"keep_vars": (c) => { c.keep_vars = true; },
		"remote dev": (c) => { c.dev = { remote: true }; },
		"workers.dev on": (c) => { c.workers_dev = true; },
		"preview URLs unset": (c) => { delete c.preview_urls; },
		"live apex host": (c) => { c.routes = [{ pattern: "kicksuiuc.com", custom_domain: true }]; },
		"live www host": (c) => { c.routes = [{ pattern: "www.kicksuiuc.com", custom_domain: true }]; },
		"zone route": (c) => { c.routes = [{ pattern: "members-test.kicksuiuc.com/*", zone_name: "kicksuiuc.com" }]; },
		"string route": (c) => { c.routes = ["members-test.kicksuiuc.com"]; },
		"two routes": (c) => { c.routes.push({ pattern: "members-test2.kicksuiuc.com", custom_domain: true }); },
		"no route": (c) => { delete c.routes; },
		"single route key": (c) => { c.route = "kicksuiuc.com/*"; },
		"live build folder": (c) => { c.assets.directory = "./dist"; },
		"assets first": (c) => { c.assets.run_worker_first = ["/api/*"]; },
		"recovery opening in the file": (c) => { c.vars.MEMBERS_RECOVERY_UNTIL = "2099-01-01T00:00:00Z"; },
		"secret in vars": (c) => { c.vars.TURNSTILE_SECRET = "x"; },
		"local stand-in var": (c) => { c.vars.LEAGUE_DEV_EMAIL = "a@example.test"; },
		"live audience": (c) => { c.vars.STAFF_ACCESS_AUD = liveAud; },
		"finance audience": (c) => { c.vars.RECOVERY_ACCESS_AUD = "e".repeat(64); },
		"same audience twice": (c) => { c.vars.STAFF_ACCESS_AUD = "a".repeat(64); c.vars.RECOVERY_ACCESS_AUD = "a".repeat(64); },
		"bad season": (c) => { c.vars.KICKS_CURRENT_SEASON = "2027"; },
		"other Access team": (c) => { c.vars.ACCESS_TEAM_DOMAIN = "https://someone-else.cloudflareaccess.com"; },
		"not an Access team": (c) => { c.vars.ACCESS_TEAM_DOMAIN = "https://keys.example.test"; },
		"number var": (c) => { c.vars.KICKS_CURRENT_SEASON = 27; },
		"live sign-in limit namespace": (c) => { c.ratelimits = [{ name: "LOGIN_LIMIT", namespace_id: live.ratelimits.find((l) => l.name === "LOGIN_LIMIT").namespace_id, simple: { limit: 20, period: 60 } }]; },
		"another rate limit": (c) => { c.ratelimits = [{ name: "RECRUIT_SUBMIT_LIMIT", namespace_id: "9999", simple: { limit: 10, period: 60 } }]; },
		"not a Google client id": (c) => { c.vars.GOOGLE_CLIENT_ID = "https://evil.example.test"; },
		"client secret in vars": (c) => { c.vars.GOOGLE_CLIENT_SECRET = "x"; },
	};
	for (const [label, change] of Object.entries(cases)) {
		const c = filled();
		change(c);
		assert.notDeepEqual(remoteTestProblems(c, live), [], label);
	}
});

const guard = (args, extraEnv = {}) => {
	try { return { code: 0, out: execFileSync("node", ["d1/remote_test_guard.mjs", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...extraEnv } }) }; }
	catch (e) { return { code: e.status, out: String(e.stderr) }; }
};

test("guard: the command line passes the committed config and stops on unknown options", () => {
	assert.deepEqual(guard([]), { code: 0, out: "ok\n" });
	const unknown = guard(["--remote"]);
	assert.equal(unknown.code, 1);
	assert.match(unknown.out, /unknown option --remote/);
});

test("guard --built: checks the folder it deploys; a missing, empty, wrong or stand-in build fails, a clean one passes", () => {
	// A folder of its own: the test config with a made-up id, a made-up live config, and
	// dist-members-test/ — the guard always checks that folder, nothing else.
	const dir = mkdtempSync(join(tmpdir(), "members-test-guard-"));
	const out = join(dir, "dist-members-test");
	const put = (page, text) => { mkdirSync(join(out, page, ".."), { recursive: true }); writeFileSync(join(out, page), text); };
	const fakeLive = { name: "kicks-website", vars: { ACCESS_TEAM_DOMAIN: "https://made-up-team.cloudflareaccess.com", ACCESS_AUD: "b".repeat(64) },
		d1_databases: [{ binding: "LEAGUE_DB", database_name: "kicks-league", database_id: "11111111-2222-4333-8444-555555555555" }] };
	writeFileSync(join(dir, "wrangler.jsonc"), JSON.stringify(fakeLive));
	writeFileSync(join(dir, REMOTE_CONFIG), JSON.stringify(filled()));
	const run = (args = ["--built"]) => {
		try { return { code: 0, out: execFileSync("node", [join(process.cwd(), "d1/remote_test_guard.mjs"), ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) }; }
		catch (e) { return { code: e.status, out: String(e.stderr) }; }
	};
	try {
		assert.deepEqual(run([]), { code: 0, out: "ok\n" }, "the config alone is fine");
		let r = run();
		assert.equal(r.code, 1);
		assert.match(r.out, /dist-members-test\/ is missing/);
		mkdirSync(out);
		r = run();
		assert.equal(r.code, 1);
		assert.match(r.out, /admin\/recovery\/index\.html is missing/);
		put("admin/recruitment/index.html", "");
		put("admin/recovery/index.html", "<main><h1>모집 관리</h1></main>"); // the other screen copied over it
		put("apply-preview/new-player/index.html", '<div data-application="new_player">');
		r = run();
		assert.equal(r.code, 1);
		assert.match(r.out, /admin\/recruitment\/index\.html is not the test screen/);
		assert.match(r.out, /admin\/recovery\/index\.html is not the test screen/);
		put("admin/recruitment/index.html", "<main><h1>모집 관리</h1></main>");
		put("admin/recovery/index.html", "<main><h1>복구</h1></main>");
		assert.deepEqual(run(), { code: 0, out: "ok\n" }, "a clean build passes");
		// Stand-in code is found in any file, whatever its name.
		put("_astro/x.Ab12.weird", "document.cookie = 'kicks-local-as=H'");
		put("icon.svg", "<svg>kicks-local-recovery-until</svg>");
		r = run();
		assert.equal(r.code, 1);
		assert.match(r.out, /x\.Ab12\.weird has local stand-in code \(kicks-local-as\)/);
		assert.match(r.out, /icon\.svg has local stand-in code \(kicks-local-recovery-until\)/);
		// An environment variable cannot point it elsewhere.
		r = (() => { try { execFileSync("node", [join(process.cwd(), "d1/remote_test_guard.mjs"), "--built"], { cwd: dir, stdio: "pipe", env: { ...process.env, MEMBERS_TEST_BUILT_DIR: join(dir, "nowhere") } }); return 0; } catch (e) { return e.status; } })();
		assert.equal(r, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

const env = (extra = {}) => ({
	MEMBERS_DB: { prepare() { throw new Error("no database in this test"); }, batch() { throw new Error("no database in this test"); } },
	ASSETS: { fetch: async (req) => new Response(`asset ${new URL(req.url).pathname}`, { status: 200 }) },
	ACCESS_TEAM_DOMAIN: "", STAFF_ACCESS_AUD: "", RECRUIT_ACCESS_AUD: "", RECOVERY_ACCESS_AUD: "",
	KICKS_CURRENT_SEASON: "SP27",
	...extra,
});
const at = (path, init = {}) => new Request(`https://${TEST_HOST}${path}`, init);

test("test Worker: other hosts and other pages are not served", async () => {
	assert.equal((await route(new Request("https://kicksuiuc.com/admin/recovery/"), env())).status, 404);
	assert.equal((await route(new Request("https://kicks-members-test.example.workers.dev/"), env())).status, 404);
	for (const p of ["/", "/league/", "/players/", "/admin/", "/admin/finance/", "/admin/recovery/", "/rate/admin/", "/benefits/admin/", "/api/league/me", "/api/finance/x", "/api/perks/x"]) {
		assert.equal((await route(at(p), env())).status, 404, p);
	}
	for (const p of ["/admin/recruitment/", "/apply-preview/new-player/", "/_astro/x.Ab12.js", "/favicon.svg", "/404.html"]) {
		assert.equal(await (await route(at(p), env())).text(), `asset ${p}`, p);
	}
	assert.equal((await route(at("/admin/recruitment/", { method: "POST" }), env())).status, 405);
});

test("test Worker: no stand-in sign-in, no stand-in Turnstile, no web recovery whatever is set", async () => {
	const cookie = { Cookie: `kicks-local-as=H; kicks-local-recovery-until=${new Date(Date.now() + 3600e3).toISOString()}` };
	for (const p of ["/api/recruit/admin/me", "/api/members/admin/me", "/api/recruit/admin/whoami"]) {
		const res = await route(at(p, { headers: cookie }), env());
		assert.ok([401, 403, 503].includes(res.status), `${p} answered ${res.status}`);
		assert.doesNotMatch(await res.text(), /h@example\.test/);
	}
	// No web recovery, as on the live site: missing paths, whatever the cookie or the deploy variable says.
	const open = env({ MEMBERS_RECOVERY_UNTIL: new Date(Date.now() + 3600e3).toISOString() });
	for (const p of ["/api/members/recovery/state", "/api/recruit/admin/claim", "/admin/recovery/"]) {
		assert.equal((await route(at(p, { headers: cookie }), open)).status, 404, p);
	}
	// No TURNSTILE_SECRET: nothing is accepted (and the stand-in token means nothing).
	const submit = await route(at("/api/recruit/submit", {
		method: "POST",
		headers: { Origin: `https://${TEST_HOST}`, "X-Kicks-Recruit": "1", "Content-Type": "application/json" },
		body: JSON.stringify({ turnstile: "XXXX.DUMMY.TOKEN.XXXX" }),
	}), env());
	assert.equal(submit.status, 503);
	const src = readFileSync("d1/members_test_worker.mjs", "utf8").replace(/^\/\/.*$/gm, "");
	for (const m of [...STAND_IN_MARKERS, "signedInEmail", "recoveryUntil", "LEAGUE_DEV_EMAIL", "Cookie"]) assert.equal(src.includes(m), false, m);
});

test("test Worker: an Access team domain that is not Cloudflare Access closes the APIs", async () => {
	for (const p of ["/api/recruit/admin/me", "/api/members/recovery/state", "/api/recruit/form?season=SP27&form=new_player"]) {
		const res = await route(at(p), env({ ACCESS_TEAM_DOMAIN: "https://keys.example.test" }));
		assert.equal(res.status, 503, p);
	}
	assert.equal((await route(at("/admin/recruitment/"), env({ ACCESS_TEAM_DOMAIN: "https://keys.example.test" }))).status, 200);
});

test("test Worker: every answer is noindex and not framed", async () => {
	const { default: worker } = await import("../d1/members_test_worker.mjs");
	for (const p of ["/", "/admin/recovery/", "/api/members/recovery/state"]) {
		const res = await worker.fetch(at(p), env());
		assert.equal(res.headers.get("X-Robots-Tag"), "noindex, nofollow", p);
		assert.equal(res.headers.get("X-Frame-Options"), "DENY", p);
	}
});

test("test build: the screens are there, without the local switches", { skip: !existsSync("dist-members-test") && "no dist-members-test/ (npx astro build --config astro.members-test.config.mjs --mode members-test)" }, () => {
	assert.deepEqual(builtProblems(), []);
	const page = readFileSync("dist-members-test/admin/recovery/index.html", "utf8");
	assert.match(page, /시험 환경 전용 화면/);
	assert.doesNotMatch(page, /시험 로그인|복구 경로 열기/);
	assert.doesNotMatch(readFileSync("dist-members-test/apply-preview/new-player/index.html", "utf8"), /미리보기 전환/);
});

test("test build: every application page says it is the test environment, never a local preview", { skip: !existsSync("dist-members-test") && "no dist-members-test/ (npx astro build --config astro.members-test.config.mjs --mode members-test)" }, () => {
	for (const slug of ["new-player", "new-manager", "returning-player", "returning-manager"]) {
		const page = readFileSync(`dist-members-test/apply-preview/${slug}/index.html`, "utf8");
		assert.match(page, /data-banner="test"/, slug);
		assert.match(page, /시험 환경 — 가상 데이터만 입력하세요\. 동아리 시험용 데이터베이스에만 저장되며, 시험이 끝나면 모두 삭제됩니다\./, slug);
		assert.match(page, /Test environment — made-up data only\. Saved only in the club(&#39;|')s test database, and deleted when testing ends\./, slug);
		assert.match(page, /<title>[^<]* · test environment<\/title>/, slug);
		// The local banners are not drawn at all (the page script only names them), and their texts are gone.
		assert.doesNotMatch(page, /<p[^>]*data-banner="(preview|server)"/, slug);
		assert.doesNotMatch(page, /로컬 미리보기 — |로컬 시험 — |Local preview — |Local test — |this computer|이 컴퓨터/, slug);
	}
});

test("test build config: refuses to build in any other mode", () => {
	const text = readFileSync("astro.members-test.config.mjs", "utf8");
	assert.match(text, /outDir: '\.\/dist-members-test'/);
	assert.doesNotMatch(readFileSync("astro.config.mjs", "utf8"), /members-test|__KICKS_MEMBERS_TEST__/);
	const load = (...args) => {
		try { return { code: 0, out: execFileSync("node", ["--input-type=module", "-e", "const c = (await import('./astro.members-test.config.mjs')).default; console.log(c.outDir + ' ' + c.vite.define.__KICKS_MEMBERS_TEST__)", "--", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) }; }
		catch (e) { return { code: e.status, out: String(e.stderr) }; }
	};
	for (const args of [[], ["--mode", "production"], ["--mode=development"]]) {
		const r = load(...args);
		assert.notEqual(r.code, 0, args.join(" "));
		assert.match(r.out, /build the members test site with --mode members-test/, args.join(" "));
	}
	for (const args of [["--mode", "members-test"], ["--mode=members-test"]]) {
		const r = load(...args);
		assert.equal(r.code, 0, `${args.join(" ")}: ${r.out}`);
		assert.equal(r.out.trim(), "./dist-members-test true");
	}
});

// ---------------------------------------------------------------------------
// The schema check (`node d1/members_restore.mjs schema <export>`)
// ---------------------------------------------------------------------------

function migrated() {
	const db = new DatabaseSync(":memory:");
	for (const f of ["0001_members_core", "0002_recruitment", "0003_selection", "0004_intake", "0005_staff_ops", "0006_receipt_mail", "0007_recovery", "0008_record_deletions", "0009_login", "0010_member_players", "0011_rsvp", "0012_activity_periods"]) {
		db.exec(readFileSync(`migrations-members/${f}.sql`, "utf8"));
	}
	return db;
}
const TRIGGER = readFileSync("migrations-members/0007_recovery.sql", "utf8").match(/CREATE TRIGGER IF NOT EXISTS recovery_state_fixed[\s\S]*?END;/)[0];

test("schema: a database made by the migrations matches them; 32 triggers", () => {
	const expected = migrationSchema();
	assert.equal([...expected.keys()].filter((k) => k.startsWith("trigger ")).length, 32);
	const r = compareSchema(schemaObjects(migrated()), expected);
	assert.equal(r.ok, true);
	assert.equal(r.same, expected.size);
});

test("schema: a dropped, changed or extra object is found", () => {
	const expected = migrationSchema();
	const dropped = migrated();
	dropped.exec("DROP TRIGGER recovery_state_fixed");
	assert.deepEqual(compareSchema(schemaObjects(dropped), expected).missing, ["trigger recovery_state_fixed"]);
	const changed = migrated();
	changed.exec("DROP TRIGGER recovery_state_fixed");
	changed.exec(TRIGGER.replace("BEGIN", "  BEGIN"));
	assert.deepEqual(compareSchema(schemaObjects(changed), expected).changed, ["trigger recovery_state_fixed"]);
	const extra = migrated();
	extra.exec("CREATE TABLE notes (x TEXT)");
	assert.deepEqual(compareSchema(schemaObjects(extra), expected).extra, ["table notes"]);
	// D1's own tables are left out, but never a trigger, whatever its name.
	const d1 = migrated();
	d1.exec("CREATE TABLE _cf_KV (key TEXT PRIMARY KEY, value BLOB); CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT, applied_at TEXT)");
	assert.equal(compareSchema(schemaObjects(d1), expected).ok, true);
	d1.exec("CREATE TRIGGER _cf_hidden BEFORE UPDATE ON recovery_state BEGIN SELECT 1; END;");
	d1.exec("CREATE TRIGGER d1_kv_watch BEFORE INSERT ON _cf_KV BEGIN SELECT 1; END;");
	d1.exec("CREATE TABLE _cf_notes (x TEXT)");
	assert.deepEqual(compareSchema(schemaObjects(d1), expected).extra.sort(), ["table _cf_notes", "trigger _cf_hidden", "trigger d1_kv_watch"]);
});

test("schema: a .sqlite export keeps every trigger, sqlite-like names included", () => {
	const dir = mkdtempSync(join(tmpdir(), "members-schema-"));
	try {
		const file = join(dir, "export.sqlite");
		const db = new DatabaseSync(file);
		for (const f of ["0001_members_core", "0002_recruitment", "0003_selection", "0004_intake", "0005_staff_ops", "0006_receipt_mail", "0007_recovery", "0008_record_deletions", "0009_login", "0010_member_players", "0011_rsvp", "0012_activity_periods"]) {
			db.exec(readFileSync(`migrations-members/${f}.sql`, "utf8"));
		}
		db.close();
		assert.equal(compareSchema(schemaObjects(loadDatabase(file).raw), migrationSchema()).ok, true);
		const again = new DatabaseSync(file);
		again.exec("CREATE TRIGGER sqliteXhidden BEFORE UPDATE ON recovery_state BEGIN SELECT 1; END;");
		again.close();
		assert.deepEqual(compareSchema(schemaObjects(loadDatabase(file).raw), migrationSchema()).extra, ["trigger sqliteXhidden"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("schema: the emergency change of the recovery operator leaves the schema exactly as it was", () => {
	const db = migrated();
	const OLD = "M_0000000000000OLD", NEW = "M_0000000000000NEW", at = "2027-01-01T00:00:00.000Z";
	for (const id of [OLD, NEW]) db.prepare("INSERT INTO members (member_id, display_name, created_at, created_by) VALUES (?, 'Test', ?, 'setup')").run(id, at);
	db.prepare("INSERT INTO recovery_state (id, initialized_at, operator_member) VALUES (1, ?, ?)").run(at, OLD);
	assert.throws(() => db.prepare("UPDATE recovery_state SET operator_member = ?").run(NEW), /only needs_recovery_since changes/);
	const w = "0123456789abcdef0123456789abcdef";
	const file = `DROP TRIGGER IF EXISTS recovery_state_fixed;
UPDATE recovery_state SET operator_member = '${NEW}' WHERE id = 1 AND operator_member = '${OLD}';
${TRIGGER}
INSERT OR IGNORE INTO write_claims (write_id, at) VALUES ('${w}', '${at}');
INSERT INTO audit_log (at, actor, action, target_type, target_id, write_id)
  SELECT '${at}', '${NEW}', 'recovery.operator.manual', 'member', '${NEW}', '${w}'
  WHERE EXISTS (SELECT 1 FROM recovery_state WHERE operator_member = '${NEW}')
    AND NOT EXISTS (SELECT 1 FROM audit_log WHERE write_id = '${w}');`;
	db.exec(file);
	db.exec(file); // run again: nothing more changes
	assert.equal(db.prepare("SELECT operator_member FROM recovery_state").get().operator_member, NEW);
	assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'recovery.operator.manual'").get().n, 1);
	assert.equal(compareSchema(schemaObjects(db), migrationSchema()).ok, true);
	assert.throws(() => db.prepare("UPDATE recovery_state SET operator_member = ?").run(OLD), /only needs_recovery_since changes/);
	// Stopped after the DROP: the same file run again repairs everything.
	db.exec("DROP TRIGGER recovery_state_fixed");
	assert.equal(compareSchema(schemaObjects(db), migrationSchema()).ok, false);
	db.exec(file);
	assert.equal(compareSchema(schemaObjects(db), migrationSchema()).ok, true);
	assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'recovery.operator.manual'").get().n, 1);
});

test("test Worker: the Google sign-in answers on the test host only, and only when switched on", async () => {
	// Off without the client id and secret: like the live site, 404.
	for (const p of ["/auth/login", "/auth/callback", "/api/auth/me"]) assert.equal((await route(at(p), env())).status, 404, p);
	const on = env({ GOOGLE_CLIENT_ID: "1-abc.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "made-up-test-secret", LOGIN_LIMIT: { limit: async () => ({ success: true }) } });
	const res = await route(at("/auth/login?next=/admin/recruitment/"), on);
	assert.equal(res.status, 302);
	const to = new URL(res.headers.get("Location"));
	assert.equal(to.origin, "https://accounts.google.com");
	assert.equal(to.searchParams.get("redirect_uri"), `https://${TEST_HOST}/auth/callback`);
	assert.equal(to.searchParams.get("scope"), "openid email");
	assert.equal(res.headers.get("X-Robots-Tag"), "noindex, nofollow");
	// Another host gets nothing, even switched on.
	assert.equal((await route(new Request("https://kicksuiuc.com/auth/login"), on)).status, 404);
});
