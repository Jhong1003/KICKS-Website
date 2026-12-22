// The staff page's work lists (functions/api/staff.js over src/lib/staff/board.js) against
// SQLite with every migrations-members file. Sessions are the real sign-in sessions
// (openSession); made-up people only.
// Run: node --test tests/staff-board.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import worker from "../worker/index.js";
import { handleStaff, isStaffPath } from "../functions/api/staff.js";
import { nextDue, addDays, chicagoDate, cleanUrl, cleanLine, validDate, DEFAULT_DUE_DAYS, weekOf, chicagoToUtc } from "../src/lib/staff/board.js";
import { createMember, grantRole, revokeRole, purgeMember } from "../src/lib/members/writes.js";
import { openSession, sha256hex, randomToken, SESSION_COOKIE } from "../src/lib/members/login.js";

const S = "SP27", HOST = "https://kicksuiuc.com", AT = "2026-12-16T12:00:00Z";
const NOW = Date.parse("2027-01-12T18:00:00Z"); // a Tuesday noon in Chicago
let n = 0;
const wid = () => `t${++n}`;
const mid = (k) => `M_${k.toUpperCase().padEnd(16, "0")}`;
const hex = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");

// The database's own clock ("now" in SQL) is the test's: db.clock, apart from the request's time.
const DB_NOW = "strftime('%Y-%m-%dT%H:%M:%SZ', 'now')";
function wrap(raw) {
	const statement = (text, args = []) => { const sql = text.replaceAll(DB_NOW, `'${db.clock}'`); return {
		bind: (...next) => statement(sql, next),
		async first() { return raw.prepare(sql).get(...args) ?? null; },
		async all() { return { results: raw.prepare(sql).all(...args) }; },
		async run() {
			const hook = db.before; db.before = null; // a single-statement write: the same moment
			if (hook) await hook();
			return { meta: { changes: Number(raw.prepare(sql).run(...args).changes) } };
		},
		now() { return /^\s*(SELECT|WITH)\b/i.test(sql) ? { results: raw.prepare(sql).all(...args), meta: { changes: 0 } } : { results: [], meta: { changes: Number(raw.prepare(sql).run(...args).changes) } }; },
	}; };
	const db = {
		raw, before: null, clock: new Date(NOW).toISOString().replace(/\.\d{3}Z$/, "Z"), prepare: (sql) => statement(sql),
		async batch(list) {
			const hook = db.before; db.before = null; // something that happens between the look and the batch
			if (hook) await hook();
			raw.exec("BEGIN");
			try { const out = list.map((s) => s.now()); raw.exec("COMMIT"); return out; } catch (e) { raw.exec("ROLLBACK"); throw e; }
		},
	};
	db.run = (pairs) => db.batch(pairs.map(([sql, p]) => db.prepare(sql).bind(...p)));
	return db;
}
function database() {
	const dir = new URL("../migrations-members/", import.meta.url), raw = new DatabaseSync(":memory:");
	raw.exec("PRAGMA foreign_keys = ON");
	for (const f of readdirSync(dir).filter((x) => x.endsWith(".sql")).sort()) raw.exec(readFileSync(new URL(f, dir), "utf8"));
	return wrap(raw);
}
const PEOPLE = { h: "H", v: "V", tr: "TR", pr: "PR", mm: "MM" };
async function setup() {
	const db = database();
	for (const [k, role] of Object.entries(PEOPLE)) {
		await db.run(createMember({ memberId: mid(k), displayName: `Test ${k}`, email: `${k}@example.test`, season: S, by: "setup", at: AT, writeId: wid() }));
		await db.run(grantRole({ memberId: mid(k), season: S, role, by: "setup", at: AT, writeId: wid() }));
	}
	// An ordinary member: active this semester, no role.
	await db.run(createMember({ memberId: mid("x"), displayName: "Test x", email: "x@example.test", season: S, by: "setup", at: AT, writeId: wid() }));
	const env = { MEMBERS_DB: db, GOOGLE_CLIENT_ID: "1234567890-abcdefghijklmnop.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "test-secret-value", KICKS_CURRENT_SEASON: S };
	const cookies = {};
	for (const k of [...Object.keys(PEOPLE), "x"]) {
		const raw = randomToken();
		const r = await openSession(db, { sub: `sub-${k}`, email: `${k}@example.test`, authoritative: true, season: S, sessionHash: await sha256hex(raw), now: NOW, writeId: wid() });
		assert.ok(!r.error, r.error);
		cookies[k] = raw;
	}
	return { db, env, cookies };
}
function client(t, who) {
	const headers = (extra = {}) => ({ Cookie: `${SESSION_COOKIE}=${t.cookies[who]}`, ...extra });
	return {
		get: async (path = "board") => {
			const res = await handleStaff(new Request(`${HOST}/api/staff/${path}`, { headers: headers() }), t.env, { now: NOW });
			return { status: res.status, body: await res.json() };
		},
		post: async (path, body, extra = {}) => {
			const res = await handleStaff(new Request(`${HOST}/api/staff/${path}`, { method: "POST", body: JSON.stringify(body),
				headers: headers({ Origin: HOST, "X-Kicks-Staff": "1", "Content-Type": "application/json", ...extra }) }), t.env, { now: NOW });
			return { status: res.status, body: await res.json() };
		},
	};
}
const areaOf = (t, role) => Number(t.db.raw.prepare("SELECT area_id FROM staff_areas WHERE role = ? ORDER BY area_id LIMIT 1").get(role).area_id);
const task = (t, id) => t.db.raw.prepare("SELECT * FROM staff_tasks WHERE task_id = ?").get(id);
const count = (t, table, where = "1", ...p) => Number(t.db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(...p).n);

test("dates: next rounds, defaults and what counts as a date", () => {
	assert.equal(nextDue("2027-01-15", "week"), "2027-01-22");
	assert.equal(nextDue("2027-01-31", "month"), "2027-02-28");
	assert.equal(nextDue("2027-12-15", "month"), "2028-01-15");
	assert.equal(nextDue("2027-04-15", "semester"), "2027-11-15");
	assert.equal(nextDue("2027-09-10", "semester"), "2028-02-10");
	assert.equal(addDays("2027-01-12", DEFAULT_DUE_DAYS), "2027-01-19");
	assert.equal(chicagoDate(Date.parse("2027-01-13T03:00:00Z")), "2027-01-12");
	for (const bad of ["2027-02-30", "27-01-01", "2027-1-1", null, 20270101]) assert.equal(validDate(bad), false);
	assert.equal(cleanUrl("javascript:alert(1)"), null);
	assert.equal(cleanUrl("https://user:pw@example.com/"), null);
	assert.equal(cleanUrl("https://drive.google.com/x"), "https://drive.google.com/x");
	assert.equal(cleanLine("  a   b ", 10), "a b");
	assert.equal(cleanLine("a\u202eb", 10), null);
});

test("closed: off without the sign-in, on other hosts, without a session, for an ordinary member", async () => {
	const t = await setup();
	assert.equal((await handleStaff(new Request(`${HOST}/api/staff/board`), { ...t.env, GOOGLE_CLIENT_ID: "" }, { now: NOW })).status, 404);
	assert.equal((await handleStaff(new Request("https://kicks-website.example.workers.dev/api/staff/board"), t.env, { now: NOW })).status, 404);
	assert.equal((await handleStaff(new Request(`${HOST}/api/staff/board`), t.env, { now: NOW })).status, 401);
	const x = await client(t, "x").get();
	assert.equal(x.status, 403);
	assert.equal(x.body.code, "not_staff");
	assert.equal((await handleStaff(new Request(`${HOST}/api/staff/nope`), t.env)).status, 404);
	assert.equal((await handleStaff(new Request(`${HOST}/api/staff/board?x=1`, { headers: { Cookie: `${SESSION_COOKIE}=${t.cookies.h}` } }), t.env, { now: NOW })).status, 400);
	assert.ok(isStaffPath("/api/staff/board"));
});

test("posts: same origin, the header and JSON only", async () => {
	const t = await setup();
	const c = client(t, "pr");
	const body = { clientId: hex(), role: "PR", area: areaOf(t, "PR"), title: "포스터", repeat: null };
	assert.equal((await c.post("task/add", body, { Origin: "https://evil.example" })).status, 403);
	assert.equal((await c.post("task/add", body, { "X-Kicks-Staff": "0" })).status, 403);
	assert.equal((await c.post("task/add", body, { "Sec-Fetch-Site": "cross-site" })).status, 403);
	assert.equal((await c.post("task/add", body, { "Content-Type": "text/plain" })).status, 415);
	assert.equal(count(t, "staff_tasks"), 0);
	const big = await c.post("task/add", { ...body, title: "x".repeat(20000) });
	assert.equal(big.status, 413);
});

test("a role works on its own list; another role reads it but changes nothing", async () => {
	const t = await setup();
	const pr = client(t, "pr"), mm = client(t, "mm");
	const add = await pr.post("task/add", { clientId: hex(), role: "PR", area: areaOf(t, "PR"), title: "신학기 포스터", repeat: null });
	assert.equal(add.status, 200);
	assert.equal(add.body.due, "2027-01-19"); // seven days from today in Chicago
	const id = add.body.id;
	// Match manager: sees it, may not add, tick, note, repeat, edit or delete on PR's list.
	const board = await mm.get();
	assert.equal(board.status, 200);
	assert.ok(board.body.tasks.some((x) => x.id === id && x.title === "신학기 포스터"));
	assert.equal((await mm.post("task/add", { clientId: hex(), role: "PR", area: null, title: "몰래", repeat: null })).status, 403);
	assert.equal((await mm.post("task/check", { task: id, from: "open" })).status, 403);
	assert.equal((await mm.post("note/add", { clientId: hex(), task: id, body: "x" })).status, 403);
	assert.equal((await mm.post("task/repeat", { task: id, rev: 0, repeat: "week" })).status, 403);
	assert.equal((await mm.post("area/add", { role: "PR", name: "몰래" })).status, 403);
	assert.equal((await mm.post("handover", { role: "PR", rev: 0, what: "x", links: [], contacts: [] })).status, 403);
	// Only the president edits a title or a date, deletes, renames an area, sets club links.
	assert.equal((await pr.post("task/edit", { task: id, rev: 0, title: "고친 제목", due: "2027-01-30" })).status, 403);
	assert.equal((await pr.post("task/delete", { task: id, rev: 0 })).status, 403);
	assert.equal((await pr.post("area/rename", { area: areaOf(t, "PR"), from: "포스트", name: "새 이름" })).status, 403);
	assert.equal((await pr.post("links", { rev: 0, links: [["로고", "https://example.com/logo"]] })).status, 403);
	assert.equal((await pr.post("task/add", { clientId: hex(), role: "PR", area: null, title: "날짜 지정", repeat: null, due: "2027-02-01" })).status, 403);
	// The role itself: note, tick.
	assert.equal((await pr.post("note/add", { clientId: hex(), task: id, body: "로고 크게" })).status, 200);
	assert.equal((await pr.post("task/check", { task: id, from: "open" })).status, 200);
	assert.equal(task(t, id).status, "done");
	assert.equal(task(t, id).done_by, mid("pr"));
	const log = t.db.raw.prepare("SELECT kind, for_other FROM staff_task_log WHERE task_id = ? ORDER BY log_id").all(id);
	assert.deepEqual(log.map((r) => [r.kind, r.for_other]), [["add", 0], ["done", 0]]);
});

test("the president works on any list; work for another role is counted as done for it", async () => {
	const t = await setup();
	const h = client(t, "h");
	const add = await h.post("task/add", { clientId: hex(), role: "MM", area: areaOf(t, "MM"), title: "조끼 개수 확인", repeat: null, due: "2027-01-16" });
	assert.equal(add.status, 200);
	const id = add.body.id;
	assert.equal((await h.post("task/edit", { task: id, rev: 0, title: "조끼·공 개수 확인", due: "2027-01-17" })).status, 200);
	assert.equal(task(t, id).due, "2027-01-17");
	assert.equal((await h.post("task/check", { task: id, from: "open" })).status, 200);
	const log = t.db.raw.prepare("SELECT kind, for_other FROM staff_task_log WHERE task_id = ? ORDER BY log_id").all(id);
	assert.deepEqual(log.map((r) => [r.kind, r.for_other]), [["add", 1], ["edit", 1], ["done", 1]]);
	// Own role's task: not counted as for another.
	const own = await h.post("task/add", { clientId: hex(), role: "H", area: null, title: "안건 정리", repeat: null });
	assert.equal(t.db.raw.prepare("SELECT for_other FROM staff_task_log WHERE task_id = ?").get(own.body.id).for_other, 0);
	assert.equal((await h.post("links", { rev: 0, links: [["로고 원본", "https://example.com/logo"]] })).status, 200);
	assert.equal((await h.post("links", { rev: 0, links: [] })).status, 409); // on top of what it saw
	assert.equal((await h.post("links", { rev: 1, links: [["x", "javascript:alert(1)"]] })).status, 400);
	assert.equal((await h.post("task/delete", { task: id, rev: 2 })).status, 200);
	assert.ok(!(await h.get()).body.tasks.some((x) => x.id === id));
});

test("repeating: done makes the next round once; undoing takes it back while untouched", async () => {
	const t = await setup();
	const mm = client(t, "mm");
	const add = await mm.post("task/add", { clientId: hex(), role: "MM", area: areaOf(t, "MM"), title: "경기 공지", repeat: "week" });
	const id = add.body.id;
	const done = await mm.post("task/check", { task: id, from: "open" });
	assert.equal(done.status, 200);
	assert.equal(done.body.next.due, nextDue(add.body.due, "week"));
	assert.equal((await mm.post("task/check", { task: id, from: "open" })).status, 409); // already done
	assert.equal(count(t, "staff_tasks", "spawned_from = ? AND deleted_at IS NULL", id), 1);
	// Back to open: the untouched next round goes.
	assert.equal((await mm.post("task/check", { task: id, from: "done" })).status, 200);
	assert.equal(count(t, "staff_tasks", "spawned_from = ? AND deleted_at IS NULL", id), 0);
	// Done again: a next round again; with a note on it, undoing keeps it.
	const again = await mm.post("task/check", { task: id, from: "open" });
	await mm.post("note/add", { clientId: hex(), task: again.body.next.task_id, body: "목요일까지" });
	await mm.post("task/check", { task: id, from: "done" });
	assert.equal(count(t, "staff_tasks", "spawned_from = ? AND deleted_at IS NULL", id), 1);
	assert.equal((await mm.post("task/repeat", { task: again.body.next.task_id, rev: 0, repeat: "month" })).status, 200);
});

test("resends and races: the same add once; a stale edit or tick is refused", async () => {
	const t = await setup();
	const pr = client(t, "pr"), h = client(t, "h");
	const body = { clientId: hex(), role: "PR", area: null, title: "릴스", repeat: null };
	const a = await pr.post("task/add", body), b = await pr.post("task/add", body);
	assert.equal(a.body.id, b.body.id);
	assert.equal(count(t, "staff_tasks"), 1);
	assert.equal((await pr.post("task/add", { ...body, title: "다른 것" })).status, 409);
	const noteBody = { clientId: hex(), task: a.body.id, body: "30초 안으로" };
	assert.equal((await pr.post("note/add", noteBody)).body.id, (await pr.post("note/add", noteBody)).body.id);
	assert.equal(count(t, "staff_task_notes"), 1);
	await h.post("task/edit", { task: a.body.id, rev: 0, title: "하이라이트 릴스", due: "2027-01-20" });
	assert.equal((await h.post("task/edit", { task: a.body.id, rev: 0, title: "옛 화면", due: "2027-01-21" })).status, 409);
	assert.equal(task(t, a.body.id).title, "하이라이트 릴스");
});

test("a role taken back while a request is on its way changes nothing", async () => {
	const t = await setup();
	const pr = client(t, "pr");
	const id = (await pr.post("task/add", { clientId: hex(), role: "PR", area: null, title: "게시물", repeat: null })).body.id;
	t.db.before = async () => { await t.db.run(revokeRole({ memberId: mid("pr"), season: S, role: "PR", by: mid("h"), at: AT, writeId: wid() })); };
	const r = await pr.post("task/check", { task: id, from: "open" });
	assert.notEqual(r.status, 200);
	assert.equal(task(t, id).status, "open");
	assert.equal(count(t, "staff_task_log", "kind = 'done'"), 0);
	assert.equal((await pr.get()).status, 403); // no role left: not staff
});

test("notes: the writer or the president edits and removes them", async () => {
	const t = await setup();
	const pr = client(t, "pr"), h = client(t, "h");
	const id = (await pr.post("task/add", { clientId: hex(), role: "PR", area: null, title: "게시물", repeat: null })).body.id;
	const note = (await h.post("note/add", { clientId: hex(), task: id, body: "회장 메모" })).body.id;
	assert.equal((await pr.post("note/edit", { note, rev: 0, body: "고침" })).status, 403);
	const own = (await pr.post("note/add", { clientId: hex(), task: id, body: "내 메모" })).body.id;
	assert.equal((await pr.post("note/edit", { note: own, rev: 0, body: "내 메모 고침" })).status, 200);
	// Two screens on the same note: the older one is refused, never saved over the newer.
	assert.equal((await h.post("note/edit", { note: own, rev: 0, body: "옛 화면에서 고침" })).status, 409);
	assert.equal((await h.post("note/delete", { note: own, rev: 0 })).status, 409);
	assert.equal(t.db.raw.prepare("SELECT body FROM staff_task_notes WHERE note_id = ?").get(own).body, "내 메모 고침");
	assert.equal((await h.post("note/delete", { note: own, rev: 1 })).status, 200);
	assert.equal((await pr.post("note/delete", { note: own, rev: 2 })).status, 404);
	const board = (await pr.get()).body;
	assert.deepEqual(board.notes.map((x) => x.body), ["회장 메모"]);
	assert.equal(board.names[mid("h")], "Test h");
});

test("handover and areas: the role writes, the president renames; links are checked", async () => {
	const t = await setup();
	const tr = client(t, "tr"), h = client(t, "h");
	const hand = { role: "TR", rev: 0, what: "장부·회비 관리\n\nSORF 신청", links: [["회계 화면", "https://kicksuiuc.com/admin/finance/"]], contacts: [["SORF 사무실", "학교", "홈페이지 문의"]] };
	assert.equal((await tr.post("handover", hand)).status, 200);
	assert.equal((await tr.post("handover", hand)).status, 409); // rev 0 again: someone wrote it already
	assert.equal((await tr.post("handover", { ...hand, rev: 1, links: [["x", "ftp://example.com/"]] })).status, 400);
	assert.equal((await tr.post("handover", { ...hand, rev: 1, links: [["이름만", ""]] })).status, 400);
	assert.equal((await h.post("handover", { ...hand, rev: 1, what: "회장이 고침" })).status, 200);
	const board = (await tr.get()).body;
	assert.equal(board.handover.TR.what, "회장이 고침");
	assert.equal(board.handover.TR.rev, 2);
	const area = (await tr.post("area/add", { role: "TR", name: "굿즈 판매" })).body.id;
	assert.equal((await tr.post("area/add", { role: "TR", name: "굿즈 판매" })).body.id, area);
	assert.equal((await h.post("area/rename", { area, from: "굿즈 판매", name: "굿즈" })).status, 200);
	assert.equal((await h.post("area/rename", { area, from: "굿즈 판매", name: "다시" })).status, 409);
	assert.equal((await h.post("area/rename", { area, from: "굿즈", name: "재무제표" })).status, 409); // taken
});

test("a purged member's work stays, without their name", async () => {
	const t = await setup();
	const pr = client(t, "pr");
	const id = (await pr.post("task/add", { clientId: hex(), role: "PR", area: null, title: "게시물", repeat: null })).body.id;
	await pr.post("note/add", { clientId: hex(), task: id, body: "메모" });
	await t.db.run(revokeRole({ memberId: mid("pr"), season: S, role: "PR", by: mid("h"), at: AT, writeId: wid() }));
	await t.db.run(purgeMember({ memberId: mid("pr"), reasonCode: "request", season: S, by: mid("h"), at: AT, writeId: wid() }));
	const board = (await client(t, "h").get()).body;
	assert.ok(board.tasks.some((x) => x.id === id));
	assert.equal(board.names[mid("pr")], null);
});

test("the live Worker routes /api/staff/ here", async () => {
	const t = await setup();
	const res = await worker.fetch(new Request(`${HOST}/api/staff/board`), { ...t.env, ASSETS: { fetch: () => new Response("asset") } });
	assert.equal(res.status, 401);
	assert.equal(res.headers.get("Cache-Control"), "private, no-store");
});

test("a role taken back mid-request, another role kept: the SQL still refuses (each write)", async () => {
	const t = await setup();
	const pr = client(t, "pr");
	await t.db.run(grantRole({ memberId: mid("pr"), season: S, role: "MM", by: "setup", at: AT, writeId: wid() }));
	const id = (await pr.post("task/add", { clientId: hex(), role: "PR", area: null, title: "게시물", repeat: null })).body.id;
	const revoke = async () => { await t.db.run(revokeRole({ memberId: mid("pr"), season: S, role: "PR", by: mid("h"), at: AT, writeId: wid() })); };
	t.db.before = revoke;
	assert.equal((await pr.post("task/check", { task: id, from: "open" })).status, 403);
	assert.equal(task(t, id).status, "open");
	assert.equal(count(t, "staff_task_log", "kind = 'done'"), 0);
	// Still MM, no longer PR: a PR task's repeat and notes are refused too.
	assert.equal((await pr.post("task/repeat", { task: id, rev: 0, repeat: "week" })).status, 403);
	assert.equal((await pr.post("note/add", { clientId: hex(), task: id, body: "메모" })).status, 403);
	assert.equal(count(t, "staff_task_notes"), 0);
	// The same for the president who keeps another role (a second president first: the last
	// usable one can't be taken back).
	const h = client(t, "h");
	await t.db.run(grantRole({ memberId: mid("v"), season: S, role: "H", by: "setup", at: AT, writeId: wid() }));
	await t.db.run(grantRole({ memberId: mid("h"), season: S, role: "TR", by: "setup", at: AT, writeId: wid() }));
	const mm = (await client(t, "mm").post("task/add", { clientId: hex(), role: "MM", area: null, title: "장비", repeat: null })).body.id;
	t.db.before = async () => { await t.db.run(revokeRole({ memberId: mid("h"), season: S, role: "H", by: "setup", at: AT, writeId: wid() })); };
	assert.equal((await h.post("task/check", { task: mm, from: "open" })).status, 403);
	assert.equal(t.db.raw.prepare("SELECT COUNT(*) AS n FROM role_grants WHERE member_id = ? AND role = 'H' AND revoked_at IS NULL").get(mid("h")).n, 0);
	assert.equal(task(t, mm).status, "open");
});

test("a tick on top of an older look is refused: the next round is never missing or misdated", async () => {
	const t = await setup();
	const mm = client(t, "mm"), h = client(t, "h");
	const id = (await mm.post("task/add", { clientId: hex(), role: "MM", area: null, title: "경기 공지", repeat: null })).body.id;
	// Someone sets it to repeat weekly between the look and the tick.
	t.db.before = async () => { await t.db.run([["UPDATE staff_tasks SET repeat = 'week', rev = rev + 1 WHERE task_id = ?", [id]]]); };
	assert.equal((await mm.post("task/check", { task: id, from: "open" })).status, 409);
	assert.equal(task(t, id).status, "open");
	// Done now: its next round is there, dated from the current due date.
	await h.post("task/edit", { task: id, rev: 1, title: "경기 공지", due: "2027-02-01" });
	const done = await mm.post("task/check", { task: id, from: "open" });
	assert.equal(done.status, 200);
	assert.equal(done.body.next.due, "2027-02-08");
});

test("a resend must be the same request: other area, repeat, date or person is a conflict", async () => {
	const t = await setup();
	const mm = client(t, "mm"), h = client(t, "h");
	const body = { clientId: hex(), role: "MM", area: areaOf(t, "MM"), title: "공 확인", repeat: "week" };
	const a = await mm.post("task/add", body);
	assert.equal(a.status, 200);
	for (const other of [{ repeat: "month" }, { area: null }]) assert.equal((await mm.post("task/add", { ...body, ...other })).status, 409);
	assert.equal((await h.post("task/add", body)).status, 409); // another person, same id
	// The president renames it; the first request sent again still gets its task.
	await h.post("task/edit", { task: a.body.id, rev: 0, title: "공·조끼 확인", due: a.body.due });
	assert.equal((await mm.post("task/add", body)).body.id, a.body.id);
	assert.equal(count(t, "staff_tasks"), 1);
	const note = { clientId: hex(), task: a.body.id, body: "목요일" };
	assert.equal((await mm.post("note/add", note)).status, 200);
	assert.equal((await h.post("note/add", note)).status, 409);
});

test("trial log: repeat changes are logged; for_other is read when the row is written", async () => {
	const t = await setup();
	const pr = client(t, "pr"), h = client(t, "h");
	const id = (await pr.post("task/add", { clientId: hex(), role: "PR", area: null, title: "게시물", repeat: null })).body.id;
	assert.equal((await h.post("task/repeat", { task: id, rev: 0, repeat: "month" })).status, 200);
	assert.equal((await pr.post("task/repeat", { task: id, rev: 1, repeat: null })).status, 200);
	const log = t.db.raw.prepare("SELECT kind, for_other FROM staff_task_log WHERE task_id = ? ORDER BY log_id").all(id);
	assert.deepEqual(log.map((r) => [r.kind, r.for_other]), [["add", 0], ["edit", 1], ["edit", 0]]);
	// The president who also holds PR, PR taken back on the way: logged as for another role.
	await t.db.run(grantRole({ memberId: mid("h"), season: S, role: "PR", by: "setup", at: AT, writeId: wid() }));
	t.db.before = async () => { await t.db.run(revokeRole({ memberId: mid("h"), season: S, role: "PR", by: "setup", at: AT, writeId: wid() })); };
	assert.equal((await h.post("task/check", { task: id, from: "open" })).status, 200);
	assert.equal(t.db.raw.prepare("SELECT for_other FROM staff_task_log WHERE task_id = ? AND kind = 'done'").get(id).for_other, 1);
});

test("POST takes application/json only", async () => {
	const t = await setup();
	const pr = client(t, "pr");
	const body = { clientId: hex(), role: "PR", area: null, title: "x", repeat: null };
	assert.equal((await pr.post("task/add", body, { "Content-Type": "application/json-invalid" })).status, 415);
	assert.equal((await pr.post("task/add", body, { "Content-Type": "application/json; charset=utf-8" })).status, 200);
});

// Each write on its own, with the role taken back between the look and the batch while the
// person keeps another role: the SQL alone must refuse it.
for (const [name, role, keep, act] of [
	["task/check", "PR", "MM", async (c, id) => c.post("task/check", { task: id, from: "open" })],
	["task/repeat", "PR", "MM", async (c, id) => c.post("task/repeat", { task: id, rev: 0, repeat: "week" })],
	["note/add", "PR", "MM", async (c, id) => c.post("note/add", { clientId: hex(), task: id, body: "메모" })],
	["task/add with a date (H taken back, the task's role kept)", "H", "PR", async (c) => c.post("task/add", { clientId: hex(), role: "PR", area: null, title: "날짜", repeat: null, due: "2027-02-01" })],
]) {
	test(`mid-request: ${name} writes nothing`, async () => {
		const t = await setup();
		const who = role === "H" ? "h" : "pr";
		await t.db.run(grantRole({ memberId: mid(who), season: S, role: keep, by: "setup", at: AT, writeId: wid() }));
		if (role === "H") await t.db.run(grantRole({ memberId: mid("v"), season: S, role: "H", by: "setup", at: AT, writeId: wid() }));
		const id = (await client(t, "pr").post("task/add", { clientId: hex(), role: "PR", area: null, title: "게시물", repeat: null })).body.id;
		const before = { tasks: count(t, "staff_tasks"), notes: count(t, "staff_task_notes"), log: count(t, "staff_task_log"), rev: task(t, id).rev };
		t.db.before = async () => { await t.db.run(revokeRole({ memberId: mid(who), season: S, role, by: "setup", at: AT, writeId: wid() })); };
		const r = await act(client(t, who), id);
		assert.equal(r.status, 403, JSON.stringify(r.body));
		assert.deepEqual({ tasks: count(t, "staff_tasks"), notes: count(t, "staff_task_notes"), log: count(t, "staff_task_log"), rev: task(t, id).rev }, before);
	});
}

test("a note's task deleted meanwhile: the edit or removal writes nothing", async () => {
	const t = await setup();
	const pr = client(t, "pr"), h = client(t, "h");
	const id = (await pr.post("task/add", { clientId: hex(), role: "PR", area: null, title: "게시물", repeat: null })).body.id;
	const note = (await pr.post("note/add", { clientId: hex(), task: id, body: "메모" })).body.id;
	const gone = async () => { t.db.raw.prepare("UPDATE staff_tasks SET deleted_at = ?, deleted_by = ? WHERE task_id = ?").run(AT, mid("h"), id); };
	t.db.before = gone; // between the look and the UPDATE
	assert.equal((await pr.post("note/edit", { note, rev: 0, body: "고침" })).status, 409);
	t.db.raw.prepare("UPDATE staff_tasks SET deleted_at = NULL, deleted_by = NULL WHERE task_id = ?").run(id);
	t.db.before = gone;
	assert.equal((await h.post("note/delete", { note, rev: 0 })).status, 409);
	const row = t.db.raw.prepare("SELECT body, rev, deleted_at FROM staff_task_notes WHERE note_id = ?").get(note);
	assert.deepEqual([row.body, row.rev, row.deleted_at], ["메모", 0, null]);
});

test("meeting decisions: the president writes them; one with a role is that role's task", async () => {
	const t = await setup();
	const h = client(t, "h"), cl = client(t, "pr"), v = client(t, "v");
	const d = { clientId: hex(), meetingOn: "2027-01-14", topic: "개강 회식", body: "고기집, 1/31 저녁 7시", role: "PR" };
	const a = await h.post("decision/add", d);
	assert.equal(a.status, 200);
	assert.ok(a.body.task);
	const again = await h.post("decision/add", d); // resend: once, with the same task
	assert.deepEqual([again.body.id, again.body.task], [a.body.id, a.body.task]);
	assert.equal((await h.post("decision/add", { ...d, role: "MM" })).status, 409);
	const k = task(t, a.body.task);
	assert.deepEqual([k.role, k.title, k.due, k.decision_id], ["PR", "고기집, 1/31 저녁 7시", addDays(chicagoDate(NOW), DEFAULT_DUE_DAYS), a.body.id]);
	assert.deepEqual(t.db.raw.prepare("SELECT kind, for_other FROM staff_task_log WHERE task_id = ?").all(a.body.task).map((r) => [r.kind, r.for_other]), [["add", 1]]);
	// Record only, and with a date.
	const rec = await h.post("decision/add", { clientId: hex(), meetingOn: "2027-01-14", topic: "포스터 인쇄비", body: "$30까지 동아리 돈", role: null });
	assert.equal(rec.body.task, null);
	assert.equal((await h.post("decision/add", { clientId: hex(), meetingOn: "2027-01-14", topic: "x", body: "y", role: null, due: "2027-02-01" })).status, 400);
	const dated = await h.post("decision/add", { clientId: hex(), meetingOn: "2027-01-14", topic: "CRCE 연락", body: "사무실 직접 방문", role: "V", due: "2027-01-20" });
	assert.equal(task(t, dated.body.task).due, "2027-01-20");
	// Others read them, never write them.
	assert.equal((await v.post("decision/add", { ...d, clientId: hex() })).status, 403);
	assert.equal((await cl.post("decision/delete", { decision: a.body.id, rev: 0 })).status, 403);
	const board = (await cl.get()).body;
	assert.deepEqual(board.decisions.map((x) => [x.topic, x.role, !!x.task]), [["개강 회식", "PR", true], ["포스터 인쇄비", null, false], ["CRCE 연락", "V", true]]);
	assert.equal(board.tasks.find((x) => x.id === a.body.task).decision, a.body.id);
	// Removing a decision keeps the work it made once someone has touched it (a note here) ...
	assert.equal((await cl.post("note/add", { clientId: hex(), task: a.body.task, body: "예약 문의함" })).status, 200);
	assert.equal((await h.post("decision/delete", { decision: a.body.id, rev: 1 })).status, 409);
	const del = await h.post("decision/delete", { decision: a.body.id, rev: 0 });
	assert.deepEqual([del.status, del.body.taskKept], [200, true]);
	assert.equal(task(t, a.body.task).deleted_at, null);
	assert.equal((await cl.get()).body.decisions.length, 2);
	// ... and takes it along while untouched (a role picked by mistake).
	const del2 = await h.post("decision/delete", { decision: dated.body.id, rev: 0 });
	assert.deepEqual([del2.status, del2.body.taskKept], [200, false]);
	assert.ok(task(t, dated.body.task).deleted_at);
	assert.deepEqual(t.db.raw.prepare("SELECT kind FROM staff_task_log WHERE task_id = ? ORDER BY log_id").all(dated.body.task).map((r) => r.kind), ["add", "delete"]);
});

test("meeting decisions: the president's role taken back on the way writes no decision and no task", async () => {
	const t = await setup();
	const h = client(t, "h");
	await t.db.run(grantRole({ memberId: mid("v"), season: S, role: "H", by: "setup", at: AT, writeId: wid() }));
	await t.db.run(grantRole({ memberId: mid("h"), season: S, role: "PR", by: "setup", at: AT, writeId: wid() }));
	t.db.before = async () => { await t.db.run(revokeRole({ memberId: mid("h"), season: S, role: "H", by: "setup", at: AT, writeId: wid() })); };
	const r = await h.post("decision/add", { clientId: hex(), meetingOn: "2027-01-14", topic: "회식", body: "고기집", role: "PR" });
	assert.equal(r.status, 403);
	assert.equal(count(t, "staff_decisions"), 0);
	assert.equal(count(t, "staff_tasks"), 0);
	assert.equal(count(t, "staff_task_log"), 0);
});

test("전체: the trial's numbers, counted from the rows, for the president only", async () => {
	const t = await setup();
	const h = client(t, "h"), pr = client(t, "pr"), mm = client(t, "mm");
	const a = await pr.post("task/add", { clientId: hex(), role: "PR", area: null, title: "포스터", repeat: null });
	assert.equal((await pr.post("task/check", { task: a.body.id, from: "open" })).status, 200); // own tick, on time
	const b = await h.post("task/add", { clientId: hex(), role: "PR", area: null, title: "인쇄", repeat: null });
	assert.equal((await h.post("task/check", { task: b.body.id, from: "open" })).status, 200); // the president for PR
	const late = await h.post("task/add", { clientId: hex(), role: "MM", area: null, title: "공 정리", repeat: null, due: "2027-01-05" });
	assert.equal((await h.post("task/edit", { task: late.body.id, rev: 0, title: "공 정리하기", due: "2027-01-05" })).status, 200); // for MM
	const own = await h.post("task/add", { clientId: hex(), role: "H", area: null, title: "회의 준비", repeat: null });
	assert.equal((await h.post("task/check", { task: own.body.id, from: "open" })).status, 200); // the president's own

	const board = (await h.get()).body;
	assert.equal(board.trial.weeks.length, 1); // only since the first recorded task
	const wk = board.trial.weeks.at(-1);
	assert.equal(wk.week, "2027-01-11");
	assert.equal(weekOf("2027-01-17"), "2027-01-11");
	assert.deepEqual([wk.done, wk.onTime, wk.selfRoles, wk.forOther], [3, 3, 2, 2]); // PR and H ticked their own
	// An older row: the weeks since then, at most six.
	t.db.raw.prepare("UPDATE staff_task_log SET at = '2026-12-01T18:00:00Z' WHERE task_id = ? AND kind = 'add'").run(a.body.id);
	const weeks = (await h.get()).body.trial.weeks;
	assert.equal(weeks.length, 6);
	assert.equal(weeks[0].week, "2026-12-07");
	assert.equal(board.trial.lateNow, 1);
	// Nobody else gets them.
	assert.equal("trial" in (await pr.get()).body, false);
	assert.equal("trial" in (await mm.get()).body, false);
});

test("전체: a president who loses the role while the board is read gets no numbers; an empty trial has no weeks", async () => {
	const t = await setup();
	const h = client(t, "h");
	const empty = (await h.get()).body.trial;
	assert.deepEqual(empty, { weeks: [], lateNow: 0 });
	await t.db.run(grantRole({ memberId: mid("v"), season: S, role: "H", by: "setup", at: AT, writeId: wid() }));
	await t.db.run(grantRole({ memberId: mid("h"), season: S, role: "TR", by: "setup", at: AT, writeId: wid() }));
	await h.post("task/add", { clientId: hex(), role: "TR", area: null, title: "영수증", repeat: null });
	t.db.before = async () => { await t.db.run(revokeRole({ memberId: mid("h"), season: S, role: "H", by: "setup", at: AT, writeId: wid() })); };
	const r = await h.get();
	assert.equal(r.status, 200);
	assert.equal("trial" in r.body, false);
	assert.deepEqual(r.body.me.roles, ["TR"]);
	// H was all they held: not staff any more.
	await t.db.run(grantRole({ memberId: mid("h"), season: S, role: "H", by: "setup", at: AT, writeId: wid() }));
	await t.db.run(revokeRole({ memberId: mid("h"), season: S, role: "TR", by: "setup", at: AT, writeId: wid() }));
	t.db.before = async () => { await t.db.run(revokeRole({ memberId: mid("h"), season: S, role: "H", by: "setup", at: AT, writeId: wid() })); };
	const gone = await h.get();
	assert.deepEqual([gone.status, gone.body.code], [403, "not_staff"]);
});

test("polls: anyone on the staff makes one and votes; who picked what and why; the maker or the president closes it", async () => {
	const t = await setup();
	const pr = client(t, "pr"), mm = client(t, "mm"), tr = client(t, "tr"), h = client(t, "h"), member = client(t, "x");
	const body = { clientId: hex(), kind: "choice", title: "개강 회식 어디로 갈까요?", options: ["고기집", "치킨집", "고기집", "한식당"], closes: null, toAgenda: true };
	const made = await pr.post("poll/add", body);
	assert.equal(made.status, 200);
	assert.equal((await pr.post("poll/add", body)).body.id, made.body.id); // resend: once
	assert.equal((await pr.post("poll/add", { ...body, title: "다른 것" })).status, 409);
	assert.equal((await member.post("poll/add", { ...body, clientId: hex() })).status, 403);
	assert.equal((await pr.post("poll/add", { ...body, clientId: hex(), options: ["하나", "하나"] })).status, 400);
	assert.equal((await pr.post("poll/add", { ...body, clientId: hex(), closes: "2027-01-12 11:00" })).status, 400); // in the past
	const id = made.body.id;
	// Choice: one pick each; a reason after voting.
	assert.equal((await mm.post("poll/vote", { poll: id, picks: [0, 1] })).status, 400);
	assert.equal((await mm.post("poll/reason", { poll: id, reason: "싸요" })).status, 409); // not voted yet
	assert.equal((await mm.post("poll/vote", { poll: id, picks: [1] })).status, 200);
	assert.equal((await mm.post("poll/reason", { poll: id, reason: "제일 싸요" })).status, 200);
	assert.equal((await tr.post("poll/vote", { poll: id, picks: [0] })).status, 200);
	assert.equal((await tr.post("poll/vote", { poll: id, picks: [9] })).status, 400);
	assert.equal((await member.post("poll/vote", { poll: id, picks: [0] })).status, 403);
	let p = (await tr.get()).body.polls.find((x) => x.id === id);
	assert.deepEqual(p.options, ["고기집", "치킨집", "한식당"]);
	assert.deepEqual(p.votes.map((v) => [v.by, v.picks, v.reason]), [[mid("mm"), [1], "제일 싸요"], [mid("tr"), [0], null]]);
	assert.equal(p.toAgenda, true);
	assert.equal(p.closed, false);
	// Taking a vote back removes the reason with it.
	assert.equal((await mm.post("poll/vote", { poll: id, picks: [] })).status, 200);
	assert.equal(t.db.raw.prepare("SELECT count(*) n FROM staff_poll_votes WHERE poll_id = ?").get(id).n, 1);
	// Only the maker or the president closes it, at the rev seen.
	assert.equal((await tr.post("poll/close", { poll: id, rev: 0 })).status, 403);
	assert.equal((await pr.post("poll/close", { poll: id, rev: 1 })).status, 409);
	assert.equal((await pr.post("poll/close", { poll: id, rev: 0 })).status, 200);
	assert.deepEqual([(await tr.post("poll/vote", { poll: id, picks: [2] })).status, (await tr.post("poll/vote", { poll: id, picks: [2] })).body.code], [409, "closed"]);
	assert.equal((await tr.post("poll/reason", { poll: id, reason: "늦었어요" })).status, 409);
	p = (await h.get()).body.polls.find((x) => x.id === id);
	assert.equal(p.closed, true);
	// Time: every time that works, kept in time order; the president closes someone else's.
	const time = await mm.post("poll/add", { clientId: hex(), kind: "time", title: "인펄슨 미팅 시간", options: ["2027-01-16 17:00", "2027-01-15 19:00"], closes: "2027-01-13 23:59", toAgenda: false });
	assert.equal(time.status, 200);
	assert.equal((await mm.post("poll/add", { clientId: hex(), kind: "time", title: "x", options: ["2027-01-16 25:00", "2027-01-15 19:00"], closes: null, toAgenda: false })).status, 400);
	assert.equal((await tr.post("poll/vote", { poll: time.body.id, picks: [0, 1] })).status, 200);
	const q = (await tr.get()).body.polls.find((x) => x.id === time.body.id);
	assert.deepEqual([q.options, q.closes, q.votes[0].picks], [["2027-01-15 19:00", "2027-01-16 17:00"], "2027-01-13 23:59", [0, 1]]);
	assert.equal((await h.post("poll/close", { poll: time.body.id, rev: 0 })).status, 200);
});

test("polls: a closing time passes by itself; a role taken back on the way writes nothing", async () => {
	const t = await setup();
	const pr = client(t, "pr"), tr = client(t, "tr");
	const soon = await pr.post("poll/add", { clientId: hex(), kind: "choice", title: "곧 마감", options: ["가", "나"], closes: "2027-01-12 12:01", toAgenda: false });
	const later = (path, b) => handleStaff(new Request(`${HOST}/api/staff/${path}`, { method: "POST", body: JSON.stringify(b),
		headers: { Cookie: `${SESSION_COOKIE}=${t.cookies.tr}`, Origin: HOST, "X-Kicks-Staff": "1", "Content-Type": "application/json" } }), t.env, { now: NOW + 2 * 60000 });
	assert.equal((await later("poll/vote", { poll: soon.body.id, picks: [0] })).status, 409);
	const open = await pr.post("poll/add", { clientId: hex(), kind: "choice", title: "열림", options: ["가", "나"], closes: null, toAgenda: false });
	t.db.before = async () => { await t.db.run(revokeRole({ memberId: mid("tr"), season: S, role: "TR", by: "setup", at: AT, writeId: wid() })); };
	assert.equal((await tr.post("poll/vote", { poll: open.body.id, picks: [0] })).status, 403);
	assert.equal(t.db.raw.prepare("SELECT count(*) n FROM staff_poll_votes").get().n, 0);
	t.db.before = async () => { await t.db.run(revokeRole({ memberId: mid("pr"), season: S, role: "PR", by: "setup", at: AT, writeId: wid() })); };
	assert.equal((await pr.post("poll/close", { poll: open.body.id, rev: 0 })).status, 403);
	assert.equal(t.db.raw.prepare("SELECT closed_at FROM staff_polls WHERE poll_id = ?").get(open.body.id).closed_at, null);
});

test("polls: a closing time is one exact moment; resends and odd ids", async () => {
	assert.equal(chicagoToUtc("2027-01-13 23:59"), "2027-01-14T05:59:00Z");
	assert.equal(chicagoToUtc("2027-07-01 12:00"), "2027-07-01T17:00:00Z");
	assert.equal(chicagoToUtc("2027-03-14 02:30"), null); // skipped when clocks go forward
	assert.equal(chicagoToUtc("2027-11-07 01:30"), "2027-11-07T06:30:00Z"); // twice in November: the first
	const t = await setup();
	const pr = client(t, "pr");
	assert.equal((await pr.post("poll/add", { clientId: hex(), kind: "choice", title: "x", options: ["가", "나"], closes: "2027-03-14 02:30", toAgenda: false })).status, 400);
	assert.equal((await pr.post("poll/add", { clientId: [hex()], kind: "choice", title: "x", options: ["가", "나"], closes: null, toAgenda: false })).status, 400);
	assert.equal((await pr.post("task/add", { clientId: [hex()], role: "PR", area: null, title: "x", repeat: null })).status, 400);
	const body = { clientId: hex(), kind: "choice", title: "곧 마감", options: ["가", "나"], closes: "2027-01-12 12:01", toAgenda: false };
	const made = await pr.post("poll/add", body);
	assert.equal(t.db.raw.prepare("SELECT closes_at FROM staff_polls WHERE poll_id = ?").get(made.body.id).closes_at, "2027-01-12T18:01:00Z");
	// The answer was lost; the same request again after the closing time still gets the poll.
	const later = (b) => handleStaff(new Request(`${HOST}/api/staff/poll/add`, { method: "POST", body: JSON.stringify(b),
		headers: { Cookie: `${SESSION_COOKIE}=${t.cookies.pr}`, Origin: HOST, "X-Kicks-Staff": "1", "Content-Type": "application/json" } }), t.env, { now: NOW + 5 * 60000 });
	const again = await later(body);
	assert.deepEqual([again.status, (await again.json()).id], [200, made.body.id]);
	assert.equal((await later({ ...body, title: "다른 것" })).status, 409);
	assert.equal((await later({ ...body, clientId: hex() })).status, 400); // a new one must close ahead
});

test("board: someone whose last staff role goes while the board is read gets nothing", async () => {
	const t = await setup();
	const pr = client(t, "pr");
	// The role goes while the board's reads run (right after the votes are read).
	const orig = t.db.prepare;
	let reads = 0;
	t.db.prepare = (sql) => {
		const st = orig(sql);
		if (/FROM staff_poll_votes/.test(sql) && reads++ === 0) t.db.raw.exec(`UPDATE role_grants SET revoked_at = '${AT}', revoked_by = 'setup' WHERE member_id = '${mid("pr")}' AND role = 'PR'`);
		return st;
	};
	const r = await pr.get();
	t.db.prepare = orig;
	assert.deepEqual([r.status, r.body.code], [403, "not_staff"]);
});

test("polls: the database's clock past the closing time refuses a late vote as closed; options must exist in Chicago", async () => {
	const t = await setup();
	const pr = client(t, "pr"), tr = client(t, "tr");
	assert.equal((await pr.post("poll/add", { clientId: hex(), kind: "time", title: "x", options: ["2027-03-14 02:30", "2027-03-14 03:30"], closes: null, toAgenda: false })).status, 400);
	const p = await pr.post("poll/add", { clientId: hex(), kind: "choice", title: "곧 마감", options: ["가", "나"], closes: "2027-01-12 12:01", toAgenda: false });
	assert.equal((await tr.post("poll/vote", { poll: p.body.id, picks: [0] })).status, 200);
	// The request was read at 12:00, but the statements run after 12:01.
	t.db.clock = "2027-01-12T18:01:30Z";
	const late = await tr.post("poll/vote", { poll: p.body.id, picks: [1] });
	assert.deepEqual([late.status, late.body.code], [409, "closed"]);
	assert.deepEqual((await tr.post("poll/reason", { poll: p.body.id, reason: "늦게" })).body.code, "closed");
	assert.deepEqual((await pr.post("poll/vote", { poll: p.body.id, picks: [] })).body.code, "closed"); // nothing to take back, but closed
	assert.deepEqual((await pr.post("poll/close", { poll: p.body.id, rev: 0 })).body.code, "closed");
	assert.equal(t.db.raw.prepare("SELECT picks FROM staff_poll_votes WHERE poll_id = ?").get(p.body.id).picks, "[0]");
	assert.equal((await pr.post("poll/add", { clientId: hex(), kind: "choice", title: "y", options: ["가", "나"], closes: "2027-01-12 12:01", toAgenda: false })).status, 400);
});

// ---- meetings (migrations-members/0016_staff_meetings.sql) ----
const agendaRow = (t, id) => t.db.raw.prepare("SELECT * FROM staff_agenda WHERE item_id = ?").get(id);

test("meetings: anyone puts items on the agenda and answers questions; the president plans, runs and ends it", async () => {
	const t = await setup();
	const h = client(t, "h"), pr = client(t, "pr"), tr = client(t, "tr"), x = client(t, "x");
	// The next meeting's day and time: the president only, not in the past, a time needs a day.
	assert.equal((await pr.post("meeting/next", { meeting: null, rev: 0, date: "2027-01-14", time: "20:00" })).status, 403);
	assert.equal((await h.post("meeting/next", { meeting: null, rev: 0, date: "2027-01-11", time: null })).status, 400);
	assert.equal((await h.post("meeting/next", { meeting: null, rev: 0, date: null, time: "20:00" })).status, 400);
	assert.equal((await h.post("meeting/next", { meeting: null, rev: 0, date: "2027-01-14", time: "20:00" })).status, 200);
	let b = (await pr.get()).body;
	assert.deepEqual([b.meeting.date, b.meeting.time, b.meeting.started], ["2027-01-14", "20:00", false]);
	assert.equal((await h.post("meeting/next", { meeting: null, rev: 0, date: "2027-01-15", time: null })).status, 409); // one is planned already
	assert.equal((await h.post("meeting/next", { meeting: b.meeting.id, rev: 0, date: "2027-01-15", time: "19:30" })).status, 200);
	assert.equal((await h.post("meeting/next", { meeting: b.meeting.id, rev: 0, date: "2027-01-16", time: null })).status, 409); // stale
	// Items: anyone on the staff, not an ordinary member; resends add nothing.
	const add = { clientId: hex(), title: "개강 회식", ask: false };
	const i1 = await pr.post("agenda/add", add);
	assert.equal(i1.status, 200);
	assert.equal((await pr.post("agenda/add", add)).body.id, i1.body.id);
	assert.equal((await pr.post("agenda/add", { ...add, title: "다른 것" })).status, 409);
	assert.equal((await x.post("agenda/add", { clientId: hex(), title: "x", ask: false })).status, 403);
	assert.equal((await pr.post("agenda/add", { clientId: hex(), title: "가".repeat(41), ask: false })).status, 400);
	const i2 = await tr.post("agenda/add", { clientId: hex(), title: "펀드레이징으로 해 볼 만한 것", ask: true });
	assert.equal(agendaRow(t, i2.body.id).ask, "펀드레이징으로 해 볼 만한 것");
	// A question: whoever put it there or the president, once; not by someone else.
	assert.equal((await tr.post("agenda/ask", { item: i1.body.id, ask: "가고 싶은 곳" })).status, 403);
	assert.equal((await pr.post("agenda/ask", { item: i1.body.id, ask: "가고 싶은 곳 하나씩" })).status, 200);
	assert.equal((await h.post("agenda/ask", { item: i1.body.id, ask: "또 다른 질문" })).status, 409);
	// Answers: everyone on the staff, one each; "" takes it back.
	assert.equal((await tr.post("agenda/answer", { item: i1.body.id, body: "고기집" })).status, 200);
	assert.equal((await tr.post("agenda/answer", { item: i1.body.id, body: "치킨집" })).status, 200);
	assert.equal((await h.post("agenda/answer", { item: i1.body.id, body: "한식당" })).status, 200);
	assert.equal((await h.post("agenda/answer", { item: i1.body.id, body: "" })).status, 200);
	assert.equal((await x.post("agenda/answer", { item: i1.body.id, body: "나도" })).status, 403);
	const i3 = await tr.post("agenda/add", { clientId: hex(), title: "질문 없는 것", ask: false });
	assert.equal((await pr.post("agenda/answer", { item: i3.body.id, body: "답" })).status, 400);
	// Taking an item off: whoever put it there or the president.
	assert.equal((await pr.post("agenda/remove", { item: i3.body.id, rev: 0 })).status, 403);
	assert.equal((await tr.post("agenda/remove", { item: i3.body.id, rev: 0 })).status, 200);
	assert.equal((await tr.post("agenda/answer", { item: i3.body.id, body: "답" })).status, 404);
	// A poll put on the agenda gets its own item; one without doesn't.
	const p1 = await pr.post("poll/add", { clientId: hex(), kind: "choice", title: "회식 장소", options: ["고기집", "치킨집"], closes: null, toAgenda: true });
	await pr.post("poll/add", { clientId: hex(), kind: "choice", title: "안 올림", options: ["가", "나"], closes: null, toAgenda: false });
	b = (await tr.get()).body;
	assert.deepEqual(b.agenda.map((a) => [a.title, a.poll === p1.body.id, a.ask, a.answers.map((y) => y.body)]),
		[["개강 회식", false, "가고 싶은 곳 하나씩", ["치킨집"]], ["펀드레이징으로 해 볼 만한 것", false, "펀드레이징으로 해 볼 만한 것", []], ["회식 장소", true, null, []]]);
	assert.equal((await pr.post("agenda/ask", { item: b.agenda[2].id, ask: "?" })).status, 400); // a poll asks already
	// 회의 전 할 일: the president gives one; the role (or the president) marks it done.
	assert.equal((await pr.post("prep/add", { clientId: hex(), role: "TR", body: "x" })).status, 403);
	const prep = await h.post("prep/add", { clientId: hex(), role: "TR", body: "1월 지출 정리해 오기" });
	assert.equal((await pr.post("prep/done", { prep: prep.body.id, done: true })).status, 403);
	assert.equal((await tr.post("prep/done", { prep: prep.body.id, done: true })).status, 200);
	assert.equal((await tr.post("prep/done", { prep: prep.body.id, done: true })).status, 200); // already so
	assert.equal((await pr.get()).body.prep[0].doneBy, mid("tr"));
	// The 논의 내용 and decisions wait for the meeting to start.
	assert.equal((await h.post("decision/add", { clientId: hex(), meetingOn: "2027-01-12", item: i1.body.id, body: "고기집", role: "CL" })).status, 409);
	const early = await h.post("agenda/talk", { item: i1.body.id, rev: (await h.get()).body.agenda.find((a) => a.id === i1.body.id).rev, talk: "x" });
	assert.deepEqual([early.status, early.body.code], [409, "not_started"]);
	b = (await h.get()).body;
	assert.equal((await pr.post("meeting/start", { meeting: b.meeting.id, rev: b.meeting.rev })).status, 403);
	assert.equal((await h.post("meeting/end", { meeting: b.meeting.id, rev: b.meeting.rev })).status, 409); // not started
	assert.equal((await h.post("meeting/start", { meeting: b.meeting.id, rev: b.meeting.rev })).status, 200);
	b = (await h.get()).body;
	assert.deepEqual([b.meeting.started, b.meeting.heldOn], [true, "2027-01-12"]);
	assert.equal((await h.post("meeting/next", { meeting: b.meeting.id, rev: b.meeting.rev, date: "2027-01-20", time: null })).status, 409); // started
	assert.equal((await pr.post("agenda/talk", { item: i1.body.id, rev: 2, talk: "x" })).status, 403);
	const item1 = b.agenda.find((a) => a.id === i1.body.id);
	assert.equal((await h.post("agenda/talk", { item: i1.body.id, rev: item1.rev, talk: "인원부터\n알아야 해요" })).status, 200);
	assert.equal((await h.post("agenda/talk", { item: i1.body.id, rev: item1.rev, talk: "덮어쓰기" })).status, 409);
	const dec = await h.post("decision/add", { clientId: hex(), meetingOn: "2027-01-12", item: i1.body.id, body: "고기집, 1/31 저녁", role: "CL" });
	assert.equal(dec.status, 200);
	const drow = t.db.raw.prepare("SELECT topic, item_id FROM staff_decisions WHERE decision_id = ?").get(dec.body.id);
	assert.deepEqual([drow.topic, drow.item_id], ["개강 회식", i1.body.id]);
	// An item with a decision on it stays: removing it would leave the decision with nowhere to show.
	const irev = t.db.raw.prepare("SELECT rev FROM staff_agenda WHERE item_id = ?").get(i1.body.id).rev;
	const kept = await h.post("agenda/remove", { item: i1.body.id, rev: irev });
	assert.deepEqual([kept.status, kept.body.code], [409, "decided"]);
	assert.equal((await h.post("decision/add", { clientId: hex(), meetingOn: "2027-01-13", item: i1.body.id, body: "x", role: null })).status, 409); // not the day it's held
	// Ending it: the agenda and the 회의 전 할 일 become its record and take no more writes.
	assert.equal((await h.post("meeting/end", { meeting: b.meeting.id, rev: b.meeting.rev })).status, 200);
	b = (await tr.get()).body;
	assert.equal(b.meeting, null);
	assert.deepEqual(b.meetings.map((m) => m.heldOn), ["2027-01-12"]);
	const ended = b.meetings[0].id;
	assert.deepEqual(b.agenda.map((a) => a.meeting), [ended, ended, ended]);
	assert.equal(b.agenda[0].talk, "인원부터\n알아야 해요");
	assert.equal(b.prep[0].meeting, ended);
	assert.equal((await tr.post("agenda/answer", { item: i1.body.id, body: "늦은 답" })).status, 409);
	assert.equal((await h.post("agenda/talk", { item: i1.body.id, rev: 3, talk: "나중에" })).status, 409);
	assert.equal((await tr.post("prep/done", { prep: prep.body.id, done: false })).status, 409);
	assert.equal((await h.post("decision/add", { clientId: hex(), meetingOn: "2027-01-12", item: i1.body.id, body: "x", role: null })).status, 409);
	// New items go to the next meeting; starting without a planned one makes one held today.
	const i4 = await pr.post("agenda/add", { clientId: hex(), title: "다음 것", ask: false });
	assert.equal(agendaRow(t, i4.body.id).meeting_id, null);
	assert.equal((await h.post("meeting/start", { meeting: null, rev: 0 })).status, 200);
	assert.equal((await h.get()).body.meeting.heldOn, "2027-01-12");
});

test("meetings: a write whose writer loses the role on the way, or meets the meeting's end, changes nothing", async () => {
	const t = await setup();
	const h = client(t, "h"), pr = client(t, "pr");
	const i = await pr.post("agenda/add", { clientId: hex(), title: "안건", ask: true });
	const revoke = (k, role) => async () => { await t.db.run(revokeRole({ memberId: mid(k), season: S, role, by: "setup", at: AT, writeId: wid() })); };
	t.db.before = revoke("pr", "PR");
	assert.equal((await pr.post("agenda/answer", { item: i.body.id, body: "답" })).status, 403);
	assert.equal(t.db.raw.prepare("SELECT count(*) n FROM staff_agenda_answers").get().n, 0);
	// The meeting ends between the look and the write: the answer goes nowhere.
	const v = client(t, "v");
	await h.post("meeting/start", { meeting: null, rev: 0 });
	const m = (await h.get()).body.meeting;
	t.db.before = async () => { await h.post("meeting/end", { meeting: m.id, rev: m.rev }); };
	const late = await v.post("agenda/answer", { item: i.body.id, body: "늦게" });
	assert.deepEqual([late.status, late.body.code], [409, "closed"]);
	// The president's role taken back on the way: the meeting doesn't end.
	await h.post("meeting/start", { meeting: null, rev: 0 });
	const m2 = (await h.get()).body.meeting;
	// (raw: the members rules never let a semester lose its last president)
	t.db.before = async () => { t.db.raw.exec(`UPDATE role_grants SET revoked_at = '${AT}', revoked_by = 'setup' WHERE member_id = '${mid("h")}' AND role = 'H'`); };
	assert.equal((await h.post("meeting/end", { meeting: m2.id, rev: m2.rev })).status, 403);
	assert.equal(t.db.raw.prepare("SELECT ended_at FROM staff_meetings WHERE meeting_id = ?").get(m2.id).ended_at, null);
});

test("확정 사항: the president writes one in and takes it off; closed polls carry the day they closed", async () => {
	const t = await setup();
	const h = client(t, "h"), pr = client(t, "pr");
	const one = { clientId: hex(), on: "2027-01-10", body: "  회식은 고기집  " };
	assert.equal((await pr.post("settled/add", { ...one, clientId: hex() })).status, 403);
	assert.equal((await h.post("settled/add", { ...one, on: "2027-1-10" })).status, 400);
	assert.equal((await h.post("settled/add", { ...one, body: " " })).status, 400);
	assert.equal((await h.post("settled/add", { ...one, on: "2027-01-13" })).status, 400); // not a day ahead
	const a = await h.post("settled/add", one);
	assert.equal(a.status, 200);
	assert.equal((await h.post("settled/add", one)).body.id, a.body.id); // resend: once
	assert.equal((await h.post("settled/add", { ...one, body: "다른 것" })).status, 409);
	const board = (await pr.get()).body; // everyone on the staff reads it
	assert.deepEqual(board.settled, [{ id: a.body.id, on: "2027-01-10", body: "회식은 고기집", rev: 0 }]);
	assert.equal((await pr.post("settled/delete", { settled: a.body.id, rev: 0 })).status, 403);
	assert.equal((await h.post("settled/delete", { settled: a.body.id, rev: 1 })).status, 409);
	// The president's role taken back between the look and the write: nothing removed.
	t.db.before = async () => { t.db.raw.exec(`UPDATE role_grants SET revoked_at = '${AT}', revoked_by = 'setup' WHERE member_id = '${mid("h")}' AND role = 'H'`); };
	assert.equal((await h.post("settled/delete", { settled: a.body.id, rev: 0 })).status, 403);
	t.db.before = null;
	t.db.raw.exec(`UPDATE role_grants SET revoked_at = NULL, revoked_by = NULL WHERE member_id = '${mid("h")}' AND role = 'H'`);
	assert.equal((await h.post("settled/delete", { settled: a.body.id, rev: 0 })).status, 200);
	assert.equal((await h.post("settled/delete", { settled: a.body.id, rev: 1 })).status, 404);
	assert.deepEqual((await h.get()).body.settled, []);
	// A poll closed early carries the Chicago day it closed; an open one none.
	const p = await pr.post("poll/add", { clientId: hex(), kind: "choice", title: "장소", options: ["A", "B"], closes: null, toAgenda: false });
	assert.equal((await h.get()).body.polls.find((x) => x.id === p.body.id).closedOn, null);
	await pr.post("poll/vote", { poll: p.body.id, picks: [0] });
	assert.equal((await pr.post("poll/close", { poll: p.body.id, rev: 0 })).status, 200);
	assert.equal((await h.get()).body.polls.find((x) => x.id === p.body.id).closedOn, "2027-01-12");
});

test("행사: the president makes an event from a template, and every role's tasks appear with their due dates", async () => {
	const t = await setup();
	const h = client(t, "h"), pr = client(t, "pr");
	const board = (await h.get()).body;
	assert.deepEqual(board.templates.map((x) => x.name), ["개강 행사", "리그 주간", "종강 시상식"]);
	assert.equal("templates" in (await pr.get()).body, false); // the president's list only
	const tpl = board.templates[0];
	const ev = { clientId: hex(), template: tpl.id, rev: tpl.rev, name: " 봄 개강 행사 ", on: "2027-01-25" };
	assert.equal((await pr.post("event/add", { ...ev, clientId: hex() })).status, 403);
	assert.equal((await h.post("event/add", { ...ev, on: "2027-01-11" })).status, 400); // a past day
	const a = await h.post("event/add", ev);
	assert.equal(a.status, 200);
	assert.equal(a.body.tasks, 7);
	const again = await h.post("event/add", ev); // resend: once
	assert.deepEqual([again.body.id, again.body.tasks], [a.body.id, 7]);
	assert.equal((await h.post("event/add", { ...ev, name: "다른 이름" })).status, 409);
	const after = (await pr.get()).body;
	assert.deepEqual(after.events, [{ id: a.body.id, template: tpl.id, name: "봄 개강 행사", on: "2027-01-25" }]);
	const mine = after.tasks.filter((x) => x.event === a.body.id).map((x) => [x.role, x.title, x.due]);
	assert.deepEqual(mine.sort(), [
		["CL", "장소·음식 정하기", "2027-01-12"], // 14 days before is past: today
		["H", "당일 역할 나누기", "2027-01-22"],
		["MM", "장비 챙기기", "2027-01-24"],
		["PR", "행사 사진 올리기", "2027-01-27"], // 2 days after
		["PR", "행사 포스터 올리기", "2027-01-15"],
		["TR", "행사 예산 확인", "2027-01-12"],
		["V", "필드 예약하기", "2027-01-12"],
	].sort());
	// Each is logged as added, for another role where the president doesn't hold it.
	const log = t.db.raw.prepare("SELECT role, for_other FROM staff_task_log WHERE kind = 'add' ORDER BY role").all().map((x) => [x.role, x.for_other]);
	assert.equal(log.length, 7);
	assert.deepEqual(log.find((x) => x[0] === "H"), ["H", 0]);
	assert.deepEqual(log.find((x) => x[0] === "PR"), ["PR", 1]);
	// Made from the template as it stood: a changed template refuses an old look.
	const edit = await h.post("template/save", { template: tpl.id, rev: tpl.rev, name: "개강 행사", items: [["CL", "장소 정하기", 10]] });
	assert.equal(edit.status, 200);
	assert.equal((await h.post("event/add", { ...ev, clientId: hex() })).status, 409);
	assert.equal((await h.post("template/save", { template: tpl.id, rev: tpl.rev, name: "x", items: [["CL", "y", 1]] })).status, 409);
});

test("행사: templates are the president's; bad rows are refused; a template taken off makes no event", async () => {
	const t = await setup();
	const h = client(t, "h"), pr = client(t, "pr");
	const one = { template: null, clientId: hex(), name: "MT", items: [["CL", "숙소 예약", 30], ["TR", "회비 걷기", 14]] };
	assert.equal((await pr.post("template/save", { ...one, clientId: hex() })).status, 403);
	for (const items of [[], [["XX", "a", 1]], [["CL", " ", 1]], [["CL", "a", 1.5]], [["CL", "a", 181]], [["CL", "a"]], Array.from({ length: 21 }, () => ["CL", "a", 1])])
		assert.equal((await h.post("template/save", { ...one, clientId: hex(), items })).status, 400, JSON.stringify(items).slice(0, 40));
	const a = await h.post("template/save", one);
	assert.equal(a.status, 200);
	assert.equal((await h.post("template/save", one)).body.id, a.body.id);
	assert.equal((await h.post("template/save", { ...one, name: "다른 것" })).status, 409);
	assert.equal((await pr.post("template/delete", { template: a.body.id, rev: 0 })).status, 403);
	// The president's role taken back between the look and the write: nothing is made.
	t.db.before = async () => { t.db.raw.exec(`UPDATE role_grants SET revoked_at = '${AT}', revoked_by = 'setup' WHERE member_id = '${mid("h")}' AND role = 'H'`); };
	assert.equal((await h.post("event/add", { clientId: hex(), template: a.body.id, rev: 0, name: "MT", on: "2027-02-20" })).status, 403);
	t.db.before = null;
	t.db.raw.exec(`UPDATE role_grants SET revoked_at = NULL, revoked_by = NULL WHERE member_id = '${mid("h")}' AND role = 'H'`);
	assert.equal(t.db.raw.prepare("SELECT count(*) n FROM staff_events").get().n, 0);
	assert.equal(t.db.raw.prepare("SELECT count(*) n FROM staff_tasks WHERE event_id IS NOT NULL").get().n, 0);
	assert.equal((await h.post("template/delete", { template: a.body.id, rev: 0 })).status, 200);
	assert.equal((await h.post("event/add", { clientId: hex(), template: a.body.id, rev: 1, name: "MT", on: "2027-02-20" })).status, 404);
	assert.equal((await h.get()).body.templates.some((x) => x.id === a.body.id), false);
});

test("review fixes: a meeting's polls close with it; a resend after midnight; a task already gone is not 'kept'", async () => {
	const t = await setup();
	const h = client(t, "h"), pr = client(t, "pr"), tr = client(t, "tr");
	// A poll on the agenda closes when the meeting ends, so its record never moves afterwards.
	const poll = await pr.post("poll/add", { clientId: hex(), kind: "choice", title: "회식 장소", options: ["가", "나"], closes: null, toAgenda: true });
	const other = await pr.post("poll/add", { clientId: hex(), kind: "choice", title: "안건 아님", options: ["가", "나"], closes: null, toAgenda: false });
	assert.equal((await tr.post("poll/vote", { poll: poll.body.id, picks: [0] })).status, 200);
	await h.post("meeting/next", { meeting: null, rev: 0, date: "2027-01-12", time: null });
	let b = (await h.get()).body;
	assert.equal((await h.post("meeting/start", { meeting: b.meeting.id, rev: b.meeting.rev })).status, 200);
	b = (await h.get()).body;
	assert.equal((await h.post("meeting/end", { meeting: b.meeting.id, rev: b.meeting.rev })).status, 200);
	b = (await h.get()).body;
	assert.deepEqual([b.polls.find((p) => p.id === poll.body.id).closed, b.polls.find((p) => p.id === other.body.id).closed], [true, false]);
	assert.equal((await tr.post("poll/vote", { poll: poll.body.id, picks: [1] })).body.code, "closed");
	// An event made late on its own day, answered after midnight: the same answer, nothing twice.
	const tpl = b.templates[0];
	const late = Date.parse("2027-01-13T05:50:00Z"); // 23:50 on the 12th in Chicago
	const send = async (now) => {
		const res = await handleStaff(new Request(`${HOST}/api/staff/event/add`, { method: "POST", body: JSON.stringify(ev),
			headers: { Cookie: `${SESSION_COOKIE}=${t.cookies.h}`, Origin: HOST, "X-Kicks-Staff": "1", "Content-Type": "application/json" } }), t.env, { now });
		return { status: res.status, body: await res.json() };
	};
	const ev = { clientId: hex(), template: tpl.id, rev: tpl.rev, name: "당일 행사", on: "2027-01-12" };
	const first = await send(late);
	assert.equal(first.status, 200);
	const again = await send(late + 20 * 60e3);
	assert.deepEqual([again.status, again.body.id], [200, first.body.id]);
	assert.equal(count(t, "staff_events"), 1);
	// Deleting a decision whose task was deleted already: nothing is "kept".
	const d = await h.post("decision/add", { clientId: hex(), meetingOn: "2027-01-12", topic: "포스터", body: "금요일까지", role: "PR" });
	assert.equal((await h.post("task/delete", { task: d.body.task, rev: 0 })).status, 200);
	const del = await h.post("decision/delete", { decision: d.body.id, rev: 0 });
	assert.deepEqual([del.status, del.body.taskKept], [200, false]);
});
