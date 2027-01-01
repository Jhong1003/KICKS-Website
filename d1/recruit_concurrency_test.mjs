// Application B-1 on wrangler's own local D1 — the same engine as Cloudflare's, run on
// this computer — rather than the SQLite stand-in of tests/application-submit.test.mjs.
//
//   node d1/recruit_concurrency_test.mjs
//
// Part 1 calls the server functions directly against the local D1 (getPlatformProxy):
// migrations, foreign keys, the version-keeping triggers, CHECKs, all-or-nothing saves
// and deletes, many copies of one request at once, a switch changed mid-request, a
// retry after a deletion, retries after a failed or unclear save.
// Part 2 runs the local-only Worker (d1/recruit_local_worker.mjs) with `wrangler dev`
// on 127.0.0.1 and sends it real HTTP requests at once, plus the 32 KB limit.
//
// Local only: d1/local_guard.mjs (RECRUIT_TARGET) stops it first if anything points
// anywhere but the throwaway local test database, and wrangler gets only the few
// variables in RECRUIT_ENV_ALLOW (no sign-ins of any kind, checked first below). The state folder .wrangler/recruit-test-state is wiped at the
// start and the end. Made-up applicants only. Turnstile is the local stand-in.
import { spawn, execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import assert from "node:assert/strict";
import { checkLocalOnly, RECRUIT_TARGET, RECRUIT_ENV, RECRUIT_ENV_ALLOW, RECRUIT_LOCAL_ARGS, recruitDevArgs } from "./local_guard.mjs";

checkLocalOnly(process.argv.slice(2), RECRUIT_TARGET);
// This process keeps only the allowed variables too (getPlatformProxy runs in it).
for (const k of Object.keys(process.env)) if (!(k in RECRUIT_ENV)) delete process.env[k];
Object.assign(process.env, RECRUIT_ENV);

const { getPlatformProxy } = await import("wrangler");
const { handleRecruit } = await import("../functions/api/recruit.js");
const { seedRecruitment, maxValidRequest, seedDefinitions, MAX_BODY_BYTES } = await import("../src/lib/application/definition.js");
const { updateRecruitment, deleteSubmission, sha256hex } = await import("../src/lib/application/submit.js");

/** The project's own wrangler (never npx, which could fetch a package by another name). */
const WRANGLER = "node_modules/.bin/wrangler";
if (!existsSync(WRANGLER)) { console.error("node_modules/.bin/wrangler is missing (npm ci first)"); process.exit(1); }
const PORT = 8798;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const S = "SP27";
const STATE = RECRUIT_TARGET.persist;

const results = [];
async function check(name, fn) {
	try { await fn(); results.push(["ok", name]); console.log(`  ok   ${name}`); }
	catch (e) { results.push(["FAIL", name]); console.log(`  FAIL ${name}\n       ${e.message.split("\n").slice(0, 6).join("\n       ")}`); }
}

const COMMON = {
	korean_name: { text: "테스트지원" }, english_name: "Test Applicant", email: "test.applicant@example.com", kakao_id: "test_kakao_1",
	major: "Statistics", academic_level: { choice: "junior" }, graduation_term: { term: "fall", year: 2028 },
};
const SAMPLE = {
	new_player: { ...COMMON, primary_position: { choice: "mf" }, soccer_experience: { choices: ["casual"] }, self_rated_skill: { choice: "3" },
		match_availability: { choice: "four" }, open_field_availability: { choice: "yes" }, motivation: "Made-up reason.",
		discovery_source: { choice: "friends" }, expectations: { choices: ["friends"] } },
	new_manager: { ...COMMON, discovery_source: { choice: "instagram" }, preferred_teams: { choices: ["club"] }, motivation: "Made-up reason.",
		activity_availability: { choice: "three" }, off_match_availability: { choice: "yes" }, desired_activity_type: { choice: "dual" } },
};
let keyN = 0;
const newKey = () => `local-d1-key-${process.pid}-${String(++keyN).padStart(8, "0")}`;
const body = (form, extra = {}) => ({ idempotencyKey: newKey(), season: S, form, version: 1, rev: 2, answers: structuredClone(SAMPLE[form]), turnstileToken: "pass", ...extra });
const post = (b, token) => new Request(`${ORIGIN}/api/recruit/submit`, {
	method: "POST", body: typeof b === "string" ? b : JSON.stringify(b),
	headers: { Origin: ORIGIN, "X-Kicks-Recruit": "1", "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" },
});
const standIn = (answer = { ok: true }) => async (token) => (typeof answer === "function" ? answer(token) : answer);

// ---- Part 1: the functions against the local D1 ----

rmSync(STATE, { recursive: true, force: true });
execFileSync(WRANGLER, ["d1", "migrations", "apply", RECRUIT_TARGET.db, ...RECRUIT_LOCAL_ARGS], { stdio: ["ignore", "ignore", "inherit"], env: RECRUIT_ENV });
const proxy = await getPlatformProxy({ configPath: RECRUIT_TARGET.config, persist: { path: `${STATE}/v3` } });
const db = proxy.env.MEMBERS_DB;
const count = async (table, where = "1", ...args) => (await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).bind(...args).first()).n;
const rev = async () => (await db.prepare("SELECT rev FROM recruitment_settings WHERE season = ?1").bind(S).first()).rev;
const send = async (b, deps = { verifyTurnstile: standIn() }) => {
	const res = await handleRecruit(post(b), { MEMBERS_DB: db }, deps);
	return { status: res.status, data: await res.json() };
};
const idOf = async (reference) => (await db.prepare("SELECT submission_id FROM submissions WHERE reference = ?1").bind(reference).first())?.submission_id;
const ALL_TABLES = ["submissions", "submission_requests", "selection_tracks", "email_outbox", "application_deletions"];
const totals = async () => Object.fromEntries(await Promise.all(ALL_TABLES.map(async (t) => [t, await count(t)])));

console.log("Part 0: what a child process of this script can see");
await check("a child gets only the allowed variables (no GitHub, cloud or session sign-ins)", async () => {
	const keys = JSON.parse(execFileSync(process.execPath, ["-e", "process.stdout.write(JSON.stringify(Object.keys(process.env)))"], { encoding: "utf8", env: RECRUIT_ENV }));
	const allowed = new Set([...RECRUIT_ENV_ALLOW, "WRANGLER_SEND_METRICS", "CLOUDFLARE_CF_FETCH_ENABLED"]);
	// macOS adds its text-encoding setting to every new process, even one started with an
	// empty environment; it holds no sign-in. Allowed in the child on macOS only.
	const childAllowed = new Set([...allowed, ...(process.platform === "darwin" ? ["__CF_USER_TEXT_ENCODING"] : [])]);
	assert.deepEqual(keys.filter((k) => !childAllowed.has(k)), []);
	assert.deepEqual(Object.keys(process.env).filter((k) => !allowed.has(k)), [], "this process too");
});

console.log("Part 1: server functions on wrangler's local D1");
try {
	await check("migrations applied; members tables there; foreign keys on", async () => {
		const names = (await db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'trigger')").all()).results.map((r) => r.name);
		for (const t of ["members", "deletion_ledger", ...ALL_TABLES, "recruitment_settings", "recruitment_windows", "form_versions", "form_active", "form_versions_no_update", "form_versions_no_delete"]) assert.ok(names.includes(t), t);
		assert.equal((await db.prepare("PRAGMA foreign_keys").first()).foreign_keys, 1);
	});
	await check("seed, and seeding again changes nothing", async () => {
		assert.ok((await seedRecruitment(db, S)).changes > 0);
		await updateRecruitment(db, S, { windows: { player: "open", returning_player: "open", pr: "open", club: "open", match: "open" } });
		assert.equal((await seedRecruitment(db, S)).changes, 0);
		assert.equal(await rev(), 2);
		assert.equal(await count("recruitment_windows", "status = 'open'"), 5);
	});
	await check("triggers: a form version can't be changed or deleted", async () => {
		await assert.rejects(db.prepare("UPDATE form_versions SET definition_json = '{}' WHERE form_code = 'new_player'").run(), /kept as they were/);
		await assert.rejects(db.prepare("DELETE FROM form_versions WHERE form_code = 'new_player'").run(), /kept as they were/);
		assert.equal(await count("form_versions"), 4);
	});
	await check("foreign keys and CHECKs refuse bad rows", async () => {
		await assert.rejects(db.prepare("UPDATE form_active SET version = 9 WHERE form_code = 'new_player'").run(), /FOREIGN KEY/);
		await assert.rejects(db.prepare("INSERT INTO selection_tracks (submission_id, track) VALUES ('0123456789abcdef0123456789abcdef', 'player')").run(), /FOREIGN KEY/);
		for (const bad of ["XX27", "SP2", "sp27", "SPAB", "SU27"]) await assert.rejects(db.prepare("INSERT INTO recruitment_settings (season) VALUES (?1)").bind(bad).run(), /CHECK/, bad);
		await assert.rejects(db.prepare("UPDATE recruitment_windows SET status = 'paused' WHERE track = 'player'").run(), /CHECK/);
		await assert.rejects(db.prepare("INSERT INTO submission_requests VALUES (?1, 'gone', 'x', NULL)").bind("a".repeat(64)).run(), /CHECK/);
	});
	await check("a save is all or nothing: one failing statement and no row of it stays", async () => {
		const failing = { prepare: (sql) => db.prepare(sql), batch: (list) => db.batch([...list, db.prepare("INSERT INTO recruitment_settings (season) VALUES ('bad!')")]) };
		const r = await send(body("new_manager"), { verifyTurnstile: standIn() }).catch(() => null);
		assert.equal(r.status, 200); // a normal one first
		const before = await totals();
		const res = await handleRecruit(post(body("new_manager")), { MEMBERS_DB: failing }, { verifyTurnstile: standIn() });
		assert.equal(res.status, 503);
		assert.deepEqual(await totals(), before);
	});
	await check("ten copies of one request at once: one application, ten identical receipts", async () => {
		const b = body("new_player");
		const before = await totals();
		const out = await Promise.all(Array.from({ length: 10 }, () => send(structuredClone(b), { verifyTurnstile: standIn(async () => { await new Promise((r) => setTimeout(r, Math.random() * 30)); return { ok: true }; }) })));
		assert.deepEqual(out.map((o) => o.status), Array(10).fill(200));
		assert.equal(new Set(out.map((o) => o.data.reference)).size, 1);
		const after = await totals();
		assert.equal(after.submissions - before.submissions, 1);
		assert.equal(after.submission_requests - before.submission_requests, 1);
		assert.equal(after.selection_tracks - before.selection_tracks, 1);
		assert.equal(after.email_outbox - before.email_outbox, 1);
	});
	await check("one key, six different contents at once: one saved, the rest 409", async () => {
		const b = body("new_player");
		const before = await count("submissions");
		const out = await Promise.all(Array.from({ length: 6 }, (_, i) => send({ ...structuredClone(b), answers: { ...b.answers, motivation: `Made-up reason ${i}.` } })));
		assert.deepEqual(out.map((o) => o.status).sort(), [200, 409, 409, 409, 409, 409]);
		assert.equal(await count("submissions") - before, 1);
	});
	await check("a switch changed during Turnstile or just before the save: 409, nothing saved", async () => {
		const before = await totals();
		const during = standIn(async () => { await updateRecruitment(db, S, { openFieldPhase: "after" }); return { ok: true }; });
		assert.equal((await send(body("new_player", { rev: await rev() }), { verifyTurnstile: during })).data.code, "settings_changed");
		const r = await rev();
		const justBefore = { prepare: (sql) => db.prepare(sql), batch: async (list) => { await updateRecruitment(db, S, { windows: { pr: "closed" } }); return db.batch(list); } };
		const res = await handleRecruit(post(body("new_manager", { rev: r })), { MEMBERS_DB: justBefore }, { verifyTurnstile: standIn() });
		assert.equal((await res.json()).code, "settings_changed");
		assert.deepEqual(await totals(), before);
	});
	await check("delete: all or nothing, then a resend of its key gets 410 and no receipt", async () => {
		const b = body("new_manager", { rev: await rev() });
		const r = await send(b);
		assert.equal(r.status, 200);
		const id = await idOf(r.data.reference);
		const before = await totals();
		const failing = { prepare: (sql) => db.prepare(sql), batch: (list) => db.batch([...list, db.prepare("INSERT INTO recruitment_settings (season) VALUES ('bad!')")]) };
		await assert.rejects(deleteSubmission(failing, id));
		assert.deepEqual(await totals(), before, "a failed delete leaves everything");
		assert.equal(await deleteSubmission(db, id), "deleted");
		assert.equal(await count("submissions", "submission_id = ?1", id), 0);
		assert.equal(await count("selection_tracks", "submission_id = ?1", id) + await count("email_outbox", "submission_id = ?1", id), 0);
		assert.equal(await count("application_deletions", "submission_id = ?1", id), 1);
		const key = await db.prepare("SELECT state, payload_hash, submission_id FROM submission_requests WHERE key_hash = ?1").bind(await sha256hex(b.idempotencyKey)).first();
		assert.deepEqual({ ...key }, { state: "gone", payload_hash: null, submission_id: null });
		const again = await send(b);
		assert.deepEqual([again.status, again.data], [410, { ok: false, code: "gone" }]);
		assert.equal(await deleteSubmission(db, id), "no_change");
	});
	await check("a resend still in flight when its application is deleted gets 410", async () => {
		const b = body("new_player", { rev: await rev() });
		let release;
		const gate = new Promise((r) => { release = r; });
		const late = send(structuredClone(b), { verifyTurnstile: standIn(async () => { await gate; return { ok: true }; }) });
		await new Promise((r) => setTimeout(r, 50));
		const first = await send(b);
		assert.equal(first.status, 200);
		assert.equal(await deleteSubmission(db, await idOf(first.data.reference)), "deleted");
		release();
		assert.deepEqual((await late).data, { ok: false, code: "gone" });
		assert.equal(await count("submissions", "reference = ?1", first.data.reference), 0);
	});
	await check("unclear outcomes: failed before saving → 503 then the retry saves once; saved but the answer lost → the receipt", async () => {
		const b = body("new_player", { rev: await rev() });
		const before = await count("submissions");
		const down = { prepare: (sql) => db.prepare(sql), batch: async () => { throw new Error("D1 unreachable"); } };
		assert.equal((await handleRecruit(post(b), { MEMBERS_DB: down }, { verifyTurnstile: standIn() })).status, 503);
		assert.equal(await count("submissions"), before);
		assert.equal((await send(b)).status, 200);
		const b2 = body("new_player", { rev: await rev() });
		const lost = { prepare: (sql) => db.prepare(sql), batch: async (list) => { await db.batch(list); throw new Error("connection reset"); } };
		const res = await handleRecruit(post(b2), { MEMBERS_DB: lost }, { verifyTurnstile: standIn() });
		const data = await res.json();
		assert.equal(res.status, 200);
		assert.deepEqual((await send(b2)).data, data);
		assert.equal(await count("submissions") - before, 2);
	});
	await check("two first registrations at once on wrangler's D1: one president, one state row, the other nothing", async () => {
		const { runRecovery, loadOperator } = await import("../src/lib/members/recovery.js");
		const before = await count("members");
		const go = async (who) => runRecovery(db, { opId: crypto.randomUUID().replaceAll("-", ""), kind: "bootstrap", name: `Test ${who}` },
			{ operator: await loadOperator(db, `${who}@example.test`), email: `${who}@example.test`, current: S });
		const out = await Promise.all(["race-a", "race-b", "race-c"].map(go));
		assert.equal(out.filter((o) => o.status === "applied").length, 1, JSON.stringify(out.map((o) => o.status)));
		assert.ok(out.every((o) => ["applied", "stale", "initialized"].includes(o.status)), JSON.stringify(out.map((o) => o.status)));
		assert.equal(await count("members") - before, 1);
		assert.equal(await count("recovery_state"), 1);
		assert.equal(await count("op_guards"), 0);
		assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM role_grants WHERE role = 'H'").first()).n, 1);
	});
} finally {
	await proxy.dispose();
}

// ---- Part 2: the Worker over HTTP on 127.0.0.1 ----

function sql(command) {
	const out = execFileSync(WRANGLER, ["d1", "execute", RECRUIT_TARGET.db, ...RECRUIT_LOCAL_ARGS, "--json", "--command", command],
		{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: RECRUIT_ENV });
	return JSON.parse(out).flatMap((r) => r.results ?? []);
}
/** Addresses listening on PORT, as text ("127.0.0.1", or anything else, which fails the check). */
function listeners() {
	if (process.platform === "darwin") {
		// macOS has no /proc: ask lsof (the system's own copy) for the listening sockets.
		let out = "";
		try {
			out = execFileSync("/usr/sbin/lsof", ["-nP", `-iTCP:${PORT}`, "-sTCP:LISTEN", "-Fn"], { encoding: "utf8" });
		} catch (e) {
			if (e.status !== 1) throw e; // 1 = nothing listening; anything else is an error
		}
		return out.split("\n").filter((l) => l.startsWith("n")).map((l) => l.slice(1).replace(/:\d+$/, ""));
	}
	const hexPort = PORT.toString(16).toUpperCase().padStart(4, "0");
	return ["/proc/net/tcp", "/proc/net/tcp6"].filter(existsSync).flatMap((f) => readFileSync(f, "utf8").split("\n").slice(1)
		.map((l) => l.trim().split(/\s+/)).filter((c) => c[1]?.endsWith(`:${hexPort}`) && c[3] === "0A").map((c) => c[1].split(":")[0]))
		.map((hex) => hex === "0100007F" ? "127.0.0.1" : `hex:${hex}`);
}
async function waitForServer(child) {
	for (let i = 0; i < 90; i++) {
		if (child.exitCode !== null) throw new Error("wrangler dev stopped");
		try { const r = await fetch(`${ORIGIN}/api/recruit/form?season=${S}&form=new_player`); if (r.status) return; } catch { /* not up yet */ }
		await new Promise((r) => setTimeout(r, 1000));
	}
	throw new Error("wrangler dev did not start");
}
const http = async (b, headers = {}, init = {}) => {
	const res = await fetch(`${ORIGIN}/api/recruit/submit`, {
		method: "POST", body: typeof b === "string" || b instanceof ReadableStream ? b : JSON.stringify(b), ...init,
		headers: { Origin: ORIGIN, "X-Kicks-Recruit": "1", "Content-Type": "application/json", ...headers },
	});
	return { status: res.status, data: await res.json().catch(() => null) };
};

console.log("Part 2: the local Worker over HTTP (wrangler dev, 127.0.0.1 only)");
const dev = spawn(WRANGLER, recruitDevArgs(PORT), { stdio: ["ignore", "ignore", "inherit"], env: RECRUIT_ENV, detached: true });
try {
	await waitForServer(dev);
	await check("listening on 127.0.0.1 only", async () => {
		const addrs = listeners();
		assert.ok(addrs.length > 0, "found the listener");
		assert.ok(addrs.every((a) => a === "127.0.0.1"), `listening on ${addrs.join(", ")}`);
	});
	const current = () => sql(`SELECT rev FROM recruitment_settings WHERE season = '${S}'`)[0].rev;
	await check("GET form works and shows no applications", async () => {
		const res = await fetch(`${ORIGIN}/api/recruit/form?season=${S}&form=new_manager`);
		const data = await res.json();
		assert.equal(res.status, 200);
		assert.equal(data.rev, current());
		assert.ok(!JSON.stringify(data).includes("example.com"));
	});
	await check("eight copies of one request over HTTP at once: one application", async () => {
		const b = body("new_player", { rev: current(), turnstileToken: "wait-300" });
		const out = await Promise.all(Array.from({ length: 8 }, () => http(b)));
		assert.deepEqual(out.map((o) => o.status), Array(8).fill(200));
		assert.equal(new Set(out.map((o) => o.data.reference)).size, 1);
		assert.equal(sql(`SELECT COUNT(*) AS n FROM submissions WHERE reference = '${out[0].data.reference}'`)[0].n, 1);
	});
	await check("one key, two contents over HTTP at once: one 200, one 409", async () => {
		const b = body("new_player", { rev: current(), turnstileToken: "wait-200" });
		const out = await Promise.all([http(b), http({ ...b, answers: { ...b.answers, motivation: "Another made-up reason." } })]);
		assert.deepEqual(out.map((o) => o.status).sort(), [200, 409]);
	});
	await check("a switch flipped while a request waits on Turnstile: 409, nothing saved", async () => {
		const b = body("new_player", { rev: current(), turnstileToken: "wait-6000" });
		const before = sql("SELECT COUNT(*) AS n FROM submissions")[0].n;
		const pending = http(b);
		await new Promise((r) => setTimeout(r, 300));
		sql(`UPDATE recruitment_settings SET open_field_phase = 'before', rev = rev + 1 WHERE season = '${S}'`);
		const r = await pending;
		assert.deepEqual([r.status, r.data?.code], [409, "settings_changed"]);
		assert.equal(sql("SELECT COUNT(*) AS n FROM submissions")[0].n, before);
	});
	await check("the largest valid application of each form is accepted over HTTP", async () => {
		const r = current();
		for (const [form, def] of Object.entries(seedDefinitions())) {
			const big = { ...maxValidRequest(def, S, "before"), version: 1, rev: r, idempotencyKey: newKey(), turnstileToken: "pass" };
			const res = await http(big);
			assert.equal(res.status, 200, `${form}: ${JSON.stringify(res.data)}`);
		}
	});
	await check("POST from another origin, without the header, or of another type: refused", async () => {
		const b = body("new_player", { rev: current() });
		assert.equal((await http(b, { Origin: "https://example.com" })).status, 403);
		assert.equal((await http(b, { "X-Kicks-Recruit": "" })).status, 403);
		assert.equal((await http(b, { "Content-Type": "text/plain" })).status, 415);
	});
	// Last on purpose: when a Worker answers 413 before the client has finished
	// sending a chunked body, wrangler's local dev proxy drops the next request on
	// that connection ("Network connection lost") — seen with and without cancelling
	// the body, so it is the local proxy, not this code. How the live edge behaves
	// here is not checked (no live route).
	await check("32 KB: over the limit with Content-Length → 413; sent in chunks with no length → 413", async () => {
		const big = "x".repeat(MAX_BODY_BYTES + 1);
		const withLength = await http(big);
		const chunks = new ReadableStream({ start(c) { for (let i = 0; i < 40; i++) c.enqueue(new TextEncoder().encode(" ".repeat(1024))); c.close(); } });
		const chunked = await http(chunks, {}, { duplex: "half" });
		assert.deepEqual({ withLength: [withLength.status, withLength.data?.code], chunked: [chunked.status, chunked.data?.code] }, { withLength: [413, "too_large"], chunked: [413, "too_large"] });
	});
} finally {
	try { process.kill(-dev.pid, "SIGTERM"); } catch { /* already gone */ }
	await new Promise((r) => setTimeout(r, 1500));
	try { process.kill(-dev.pid, "SIGKILL"); } catch { /* already gone */ }
	rmSync(STATE, { recursive: true, force: true });
}

const failed = results.filter(([s]) => s === "FAIL").length;
console.log(`\n${results.length - failed} ok, ${failed} failed (local D1 only; the local state was wiped)`);
process.exit(failed ? 1 : 0);
