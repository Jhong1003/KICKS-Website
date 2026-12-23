// The staff page's 정산 (functions/api/staff.js over src/lib/staff/settle.js) against SQLite
// with every migrations-members file. Sessions are the real sign-in sessions (openSession);
// made-up people only.
// Run: node --test tests/staff-settle.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { handleStaff } from "../functions/api/staff.js";
import { splitEven, settlePeople } from "../src/lib/staff/settle.js";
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
const count = (t, table, where = "1", ...p) => Number(t.db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(...p).n);

const share = (t, id) => t.db.raw.prepare("SELECT * FROM settlement_shares WHERE share_id = ?").get(id);
const srev = (t, id) => t.db.raw.prepare("SELECT rev FROM settlements WHERE settle_id = ?").get(id).rev;
const logs = (t, action) => t.db.raw.prepare("SELECT * FROM settlement_log WHERE action = ? ORDER BY log_id").all(action);
/** A 송금했어요 report as My KICKS will write it (a later step): put in directly here. */
const report = (t, shareId, member) => Number(t.db.raw.prepare(`INSERT INTO settlement_reports (share_id, member_id, cents, client_id, reported_at, write_id) SELECT ?1, ?2, cents, ?3, ?4, ?5 FROM settlement_shares WHERE share_id = ?1`)
	.run(shareId, member, hex(), AT, "w-report").lastInsertRowid);
const DINNER = { title: "회식 고기집", spentOn: "2027-01-10", payNote: "Venmo @made-up" };
async function made(t, who = "pr", people = [["x", 2500], ["h", 2500]]) {
	const r = await client(t, who).post("settle/add", { clientId: hex(), ...DINNER, shares: people.map(([k, cents]) => ({ member: mid(k), cents })) });
	assert.equal(r.status, 200, JSON.stringify(r.body));
	const mine = (await client(t, who).get()).body.settlements.find((x) => x.id === r.body.id);
	return { id: r.body.id, s: mine, by: (k) => mine.shares.find((h) => h.member === mid(k)) };
}

test("splitting evenly: the extra cents go one each to the first people", () => {
	assert.deepEqual(splitEven(10000, 3), [3334, 3333, 3333]);
	assert.deepEqual(splitEven(10001, 4), [2501, 2500, 2500, 2500]);
});

test("registering: staff only, members of this semester only, never yourself; a resend adds nothing", async () => {
	const t = await setup();
	const pr = client(t, "pr");
	const body = { clientId: hex(), ...DINNER, shares: [{ member: mid("x"), cents: 2500 }, { member: mid("h"), cents: 2501 }] };
	const first = await pr.post("settle/add", body);
	assert.equal(first.status, 200);
	assert.deepEqual((await pr.post("settle/add", body)).body, first.body, "the same request again");
	assert.equal((await pr.post("settle/add", { ...body, title: "다른 제목" })).body.code, "conflict");
	assert.equal(count(t, "settlements"), 1);
	assert.equal(count(t, "settlement_shares"), 2);
	assert.deepEqual(logs(t, "add").map((l) => [l.after_cents, l.by_member]), [[5001, mid("pr")]]);
	for (const bad of [
		{ shares: [{ member: mid("pr"), cents: 100 }] }, // myself
		{ shares: [{ member: mid("x"), cents: 100 }, { member: mid("x"), cents: 100 }] }, // twice
		{ shares: [{ member: mid("x"), cents: 0 }] },
		{ shares: [{ member: mid("x"), cents: 1.5 }] },
		{ shares: [] },
		{ spentOn: "2027-01-13" }, // after today (Chicago)
		{ title: "" },
		{ payNote: "x".repeat(101) },
	]) assert.equal((await pr.post("settle/add", { ...body, clientId: hex(), ...bad })).status, 400, JSON.stringify(bad));
	// Someone who isn't an active member this semester.
	assert.equal((await pr.post("settle/add", { ...body, clientId: hex(), shares: [{ member: mid("nobody"), cents: 100 }] })).body.code, "changed");
	assert.equal((await client(t, "x").post("settle/add", { ...body, clientId: hex() })).body.code, "not_staff");
	const people = (await pr.get("settle/people")).body.people;
	assert.ok(people.some((p) => p.id === mid("x")) && people.some((p) => p.id === mid("pr")), "every active member, me too (the screen leaves me out of my own)");
	assert.equal((await client(t, "x").get("settle/people")).status, 403);
	// The list is read only while I still hold a role, in the same statement.
	await t.db.run(revokeRole({ memberId: mid("pr"), season: S, role: "PR", by: mid("h"), at: AT, writeId: wid() }));
	assert.deepEqual(await settlePeople(t.db, { memberId: mid("pr"), season: S }), { status: "forbidden" });
});

test("only the registrant sees and handles it; other staff, the president included, get nothing", async () => {
	const t = await setup();
	const { id, by } = await made(t);
	for (const k of ["h", "v", "tr"]) assert.deepEqual((await client(t, k).get()).body.settlements, [], k);
	const x = by("x");
	for (const k of ["h", "v"]) {
		const c = client(t, k);
		// The same answer as for a settlement that doesn't exist: nothing tells them it does.
		assert.equal((await c.post("settle/pay", { share: x.id, rev: x.rev })).body.code, "not_found", k);
		assert.equal((await c.post("settle/pay", { share: 99999, rev: 0 })).body.code, "not_found", k);
		assert.equal((await c.post("settle/cancel", { settle: id, rev: 0 })).body.code, "not_found", k);
		assert.equal((await c.post("settle/amount", { share: x.id, rev: x.rev, cents: 1 })).body.code, "not_found", k);
		assert.equal((await c.post("settle/share-add", { settle: id, rev: 0, shares: [{ member: mid("tr"), cents: 1 }] })).body.code, "not_found", k);
	}
	assert.equal(share(t, x.id).state, "open");
	assert.equal(count(t, "settlement_log", "action <> 'add'"), 0, "refused writes leave no trace");
});

test("payments: as the screen saw them; a report is accepted by the payment; amounts and removal wait for a report's answer", async () => {
	const t = await setup();
	const pr = client(t, "pr");
	const { by } = await made(t, "pr", [["x", 2500], ["h", 2500], ["v", 1000]]);
	const x = by("x"), h = by("h"), v = by("v");
	// The amount on screen moved on: nothing is paid.
	assert.equal((await pr.post("settle/amount", { share: x.id, rev: x.rev, cents: 3000 })).status, 200);
	assert.equal((await pr.post("settle/pay", { share: x.id, rev: x.rev })).body.code, "changed");
	assert.equal((await pr.post("settle/pay", { share: x.id, rev: x.rev + 1 })).status, 200);
	assert.deepEqual(logs(t, "amount").map((l) => [l.before_cents, l.after_cents]), [[2500, 3000]]);
	assert.deepEqual(logs(t, "pay").map((l) => l.after_cents), [3000]);
	// h says they sent it: amount and removal wait; the payment accepts the report.
	const rep = report(t, h.id, mid("h"));
	assert.throws(() => report(t, h.id, mid("h")), /UNIQUE/, "one open report per share");
	assert.equal((await pr.post("settle/amount", { share: h.id, rev: h.rev, cents: 1 })).body.code, "has_report");
	assert.equal((await pr.post("settle/remove", { share: h.id, rev: h.rev })).body.code, "has_report");
	assert.equal((await pr.post("settle/pay", { share: h.id, rev: h.rev })).status, 200);
	assert.equal(t.db.raw.prepare("SELECT state FROM settlement_reports WHERE report_id = ?").get(rep).state, "accepted");
	// v's report is turned down with a reason the screen shows.
	const rv = report(t, v.id, mid("v"));
	assert.equal((await pr.post("settle/reject", { report: rv, reason: "" })).status, 400);
	assert.equal((await pr.post("settle/reject", { report: rv, reason: "아직 안 들어왔어요" })).status, 200);
	assert.equal((await pr.post("settle/reject", { report: rv, reason: "두 번" })).body.code, "changed");
	const shown = (await pr.get()).body.settlements[0].shares.find((s) => s.member === mid("v"));
	assert.deepEqual([shown.report, shown.rejected], [null, "아직 안 들어왔어요"]);
	// Taken off before any money, then back with a new amount.
	assert.equal((await pr.post("settle/remove", { share: v.id, rev: v.rev })).status, 200);
	assert.equal((await pr.get()).body.settlements[0].shares.find((s) => s.member === mid("v")).rejected, null, "taken off: no reason shown");
	const sid = share(t, v.id).settle_id;
	const back = await pr.post("settle/share-add", { settle: sid, rev: srev(t, sid), shares: [{ member: mid("v"), cents: 1200 }, { member: mid("tr"), cents: 800 }] });
	assert.deepEqual([back.status, back.body.added], [200, 2]);
	assert.deepEqual([share(t, v.id).state, share(t, v.id).cents], ["open", 1200]);
	assert.equal((await pr.get()).body.settlements[0].shares.find((s) => s.member === mid("v")).rejected, null, "back again: the old reason isn't");
	const again = await pr.post("settle/share-add", { settle: sid, rev: srev(t, sid), shares: [{ member: mid("v"), cents: 1 }] });
	assert.deepEqual([again.status, again.body.added, share(t, v.id).cents], [200, 0, 1200], "someone already in it stays as they are");
});

test("refunds never more than paid; a confirmation with a refund isn't taken back; the same value is done", async () => {
	const t = await setup();
	const pr = client(t, "pr");
	const { by } = await made(t);
	let x = by("x");
	assert.equal((await pr.post("settle/refund", { share: x.id, rev: x.rev, cents: 100 })).body.code, "changed", "nothing paid yet");
	assert.equal((await pr.post("settle/pay", { share: x.id, rev: x.rev })).status, 200);
	let rev = share(t, x.id).rev;
	assert.equal((await pr.post("settle/refund", { share: x.id, rev, cents: 2501 })).body.code, "too_much");
	assert.equal((await pr.post("settle/refund", { share: x.id, rev, cents: 1000 })).status, 200);
	rev = share(t, x.id).rev;
	assert.equal((await pr.post("settle/refund", { share: x.id, rev, cents: 1000 })).status, 200, "already that");
	assert.equal((await pr.post("settle/unpay", { share: x.id, rev })).body.code, "has_refund");
	assert.equal((await pr.post("settle/refund", { share: x.id, rev, cents: 0 })).status, 200);
	assert.deepEqual(logs(t, "refund").map((l) => [l.before_cents, l.after_cents]), [[0, 1000], [1000, 0]]);
	rev = share(t, x.id).rev;
	assert.equal((await pr.post("settle/unpay", { share: x.id, rev })).status, 200);
	assert.deepEqual([share(t, x.id).state, share(t, x.id).paid_at], ["open", null]);
	assert.deepEqual(logs(t, "unpay").map((l) => [l.before_cents, l.after_cents]), [[2500, null]]);
});

test("cancelling keeps what was paid and cancels the rest; not while a report waits; nothing is paid after", async () => {
	const t = await setup();
	const pr = client(t, "pr");
	const { id, by } = await made(t, "pr", [["x", 2500], ["h", 2500], ["v", 1000]]);
	const x = by("x"), h = by("h"), v = by("v");
	await pr.post("settle/pay", { share: x.id, rev: x.rev });
	const rv = report(t, v.id, mid("v"));
	assert.equal((await pr.post("settle/cancel", { settle: id, rev: srev(t, id) })).body.code, "has_report");
	await pr.post("settle/reject", { report: rv, reason: "확인 필요" });
	assert.equal((await pr.post("settle/cancel", { settle: id, rev: srev(t, id) + 1 })).body.code, "changed", "rev as the screen saw it");
	assert.equal((await pr.post("settle/cancel", { settle: id, rev: srev(t, id) })).status, 200);
	assert.deepEqual([x, h, v].map((s) => share(t, s.id).state), ["paid", "cancelled", "cancelled"]);
	assert.equal((await pr.post("settle/pay", { share: h.id, rev: share(t, h.id).rev })).body.code, "changed");
	assert.equal((await pr.post("settle/share-add", { settle: id, rev: srev(t, id), shares: [{ member: mid("tr"), cents: 1 }] })).body.code, "changed");
	assert.equal((await pr.post("settle/edit", { settle: id, rev: 1, ...DINNER })).body.code, "changed");
	// A paid share taken back after the cancel is cancelled, not owed again.
	assert.equal((await pr.post("settle/unpay", { share: x.id, rev: share(t, x.id).rev })).status, 200);
	assert.equal(share(t, x.id).state, "cancelled");
});

test("a registrant who leaves the staff hands their settlements to the president, and gets them back with a role", async () => {
	const t = await setup();
	const { id, by } = await made(t, "pr", [["x", 2500]]);
	const x = by("x");
	await t.db.run(revokeRole({ memberId: mid("pr"), season: S, role: "PR", by: mid("h"), at: AT, writeId: wid() }));
	assert.equal((await client(t, "pr").get()).status, 403);
	const seen = (await client(t, "h").get()).body.settlements;
	assert.deepEqual(seen.map((s) => [s.id, s.handedOn, s.by]), [[id, true, mid("pr")]]);
	assert.deepEqual((await client(t, "v").get()).body.settlements, [], "the president only");
	assert.equal((await client(t, "v").post("settle/pay", { share: x.id, rev: x.rev })).body.code, "not_found");
	assert.equal((await client(t, "h").post("settle/pay", { share: x.id, rev: x.rev })).status, 200);
	assert.deepEqual(logs(t, "pay").map((l) => [l.by_member, l.for_other]), [[mid("h"), 1]]);
	// The president handling it never puts the registrant in their own settlement, but may join it.
	const h = client(t, "h");
	assert.equal((await h.post("settle/share-add", { settle: id, rev: srev(t, id), shares: [{ member: mid("pr"), cents: 500 }] })).body.code, "bad_request");
	assert.equal(count(t, "settlement_shares", "member_id = ?", mid("pr")), 0);
	assert.deepEqual((await h.post("settle/share-add", { settle: id, rev: srev(t, id), shares: [{ member: mid("h"), cents: 500 }] })).body.added, 1);
	await t.db.run(grantRole({ memberId: mid("pr"), season: S, role: "PR", by: mid("h"), at: AT, writeId: wid() }));
	assert.deepEqual((await client(t, "h").get()).body.settlements, []);
	assert.equal((await client(t, "pr").get()).body.settlements[0].id, id);
});

test("a role taken away while the request is on its way changes nothing", async () => {
	const t = await setup();
	const { id, by } = await made(t);
	const x = by("x");
	// Revoked between the sign-in check and the write's batch.
	t.db.before = () => t.db.run(revokeRole({ memberId: mid("pr"), season: S, role: "PR", by: mid("h"), at: AT, writeId: wid() }));
	const r = await client(t, "pr").post("settle/pay", { share: x.id, rev: x.rev });
	assert.notEqual(r.status, 200);
	assert.equal(share(t, x.id).state, "open");
	assert.equal(count(t, "settlement_log", "action = 'pay'"), 0);
	assert.ok(id);
});

test("a purged person's share stays, without a name", async () => {
	const t = await setup();
	const { by } = await made(t);
	const x = by("x");
	await t.db.run(purgeMember({ memberId: mid("x"), reasonCode: "request", season: S, by: mid("h"), at: AT, writeId: wid() }));
	const shown = (await client(t, "pr").get()).body.settlements[0].shares.find((s) => s.id === x.id);
	assert.deepEqual([shown.name, shown.cents, shown.state], [null, 2500, "open"]);
});

test("adding people goes by the settlement's rev: a late resend never brings back someone taken off", async () => {
	const t = await setup();
	const pr = client(t, "pr");
	const { id } = await made(t);
	const add = { settle: id, rev: srev(t, id), shares: [{ member: mid("tr"), cents: 2000 }] };
	assert.equal((await pr.post("settle/share-add", add)).body.added, 1);
	const tr = t.db.raw.prepare("SELECT * FROM settlement_shares WHERE member_id = ?").get(mid("tr"));
	assert.equal((await pr.post("settle/remove", { share: tr.share_id, rev: tr.rev })).status, 200);
	// The first request again, its answer lost on the way: refused, tr stays off.
	assert.equal((await pr.post("settle/share-add", add)).body.code, "changed");
	assert.equal(share(t, tr.share_id).state, "removed");
	assert.equal((await pr.post("settle/share-add", { ...add, rev: undefined })).status, 400, "rev is required");
});

test("a cancel from a screen that hasn't seen the latest shares is refused", async () => {
	const t = await setup();
	const pr = client(t, "pr");
	const { id, by } = await made(t);
	const seen = srev(t, id), x = by("x");
	// Elsewhere: someone added, an amount changed, a payment taken back — each moves the settlement on.
	for (const step of [
		() => pr.post("settle/share-add", { settle: id, rev: srev(t, id), shares: [{ member: mid("tr"), cents: 10000 }] }),
		() => pr.post("settle/amount", { share: x.id, rev: share(t, x.id).rev, cents: 4000 }),
		() => pr.post("settle/pay", { share: x.id, rev: share(t, x.id).rev }),
		() => pr.post("settle/unpay", { share: x.id, rev: share(t, x.id).rev }),
	]) {
		const before = srev(t, id);
		assert.equal((await step()).status, 200);
		assert.equal(srev(t, id), before + 1);
	}
	assert.equal((await pr.post("settle/cancel", { settle: id, rev: seen })).body.code, "changed");
	assert.equal(count(t, "settlement_shares", "settle_id = ? AND state = 'cancelled'", id), 0);
});

test("reports: only on the reporter's own share; after a turned-down one, an accepted one clears the reason", async () => {
	const t = await setup();
	const pr = client(t, "pr");
	const { by } = await made(t);
	const x = by("x");
	assert.throws(() => report(t, x.id, mid("h")), /FOREIGN KEY/, "someone else's share");
	const first = report(t, x.id, mid("x"));
	await pr.post("settle/reject", { report: first, reason: "아직이에요" });
	assert.equal((await pr.get()).body.settlements[0].shares.find((s) => s.id === x.id).rejected, "아직이에요");
	const second = report(t, x.id, mid("x"));
	assert.equal((await pr.post("settle/pay", { share: x.id, rev: share(t, x.id).rev })).status, 200);
	const shown = (await pr.get()).body.settlements[0].shares.find((s) => s.id === x.id);
	assert.deepEqual([shown.state, shown.report, shown.rejected], ["paid", null, null]);
	const row = t.db.raw.prepare("SELECT state, write_id FROM settlement_reports WHERE report_id = ?").get(second);
	assert.deepEqual([row.state, row.write_id], ["accepted", share(t, x.id).write_id], "stamped by the payment's batch");
});

test("a turn-down shows even when the person was added in the same second; a share put back after it starts clean", async () => {
	const t = await setup();
	const pr = client(t, "pr");
	const { id } = await made(t, "pr", [["x", 2500]]);
	// Added, reported and turned down within one second (every call here runs at NOW).
	assert.equal((await pr.post("settle/share-add", { settle: id, rev: srev(t, id), shares: [{ member: mid("h"), cents: 1200 }] })).status, 200);
	const sid = (k) => t.db.raw.prepare("SELECT share_id FROM settlement_shares WHERE settle_id = ? AND member_id = ?").get(id, mid(k)).share_id;
	const rep = report(t, sid("h"), mid("h"));
	assert.equal((await pr.post("settle/reject", { report: rep, reason: "아직 안 들어왔어요" })).status, 200);
	const seen = async () => (await pr.get()).body.settlements.find((s) => s.id === id).shares.find((h) => h.member === mid("h"));
	assert.equal((await seen()).rejected, "아직 안 들어왔어요");
	// Taken off and put back, still in that same second: the old reason is gone.
	assert.equal((await pr.post("settle/remove", { share: sid("h"), rev: share(t, sid("h")).rev })).status, 200);
	assert.equal((await pr.post("settle/share-add", { settle: id, rev: srev(t, id), shares: [{ member: mid("h"), cents: 1200 }] })).status, 200);
	assert.equal((await seen()).rejected, null);
});
