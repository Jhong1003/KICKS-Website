// My KICKS 정산 (src/lib/my-settle.js through functions/api/my.js): a member sees their own dues,
// club charges and shares of staff settlements, and says 송금했어요. Made-up people only.
//
//   node --test tests/my-settle.test.mjs
// A signed-in member's own record (functions/api/my.js) against SQLite with every
// migrations-members and migrations-finance file. The session comes from the real sign-in,
// name form and approval; only Google is a stand-in. Made-up people, records and money.
// Run: node --test tests/members-record.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { handleAuth } from "../functions/api/auth.js";
import { handleMy } from "../functions/api/my.js";
import { addSettlement, payShare, rejectReport } from "../src/lib/staff/settle.js";
import { reportPaid } from "../src/lib/my-settle.js";
import { approveRequest, unlinkPlayer, setTerms, endSignIns } from "../src/lib/members/join.js";
import { createMember, grantRole, purgeMember } from "../src/lib/members/writes.js";

const S = "SP27", HOST = "https://kicksuiuc.com", AT = "2026-12-16T12:00:00Z", PATH = "/api/my/settle";
const H = "M_H000000000000000";
const PLAYERS = [{ playerId: "P901", name: "김시험", status: "active" }, { playerId: "P902", name: "이가상", status: "active" }, { playerId: "P903", name: "박연습", status: "new" }];
const section = (league, goals) => ({ league, current_team_id: "T1", team_history: [], season_totals: { goals, assists: 1, attacking_points: goals + 1, weeks_attended: 1, weeks_played: 2 },
	weekly_stats: [{ week: 1, team_id: "T2", games: 6, goals, assists: 1, own_goals: 1 }, { week: 2, team_id: "T1", games: 0, goals: 0, assists: 0, own_goals: 0 }], play_style_tag: "Engine", badges: ["squad_member"] });
const PROFILES = [
	{ id: "aaaa1111", player_id: "P901", name: "김시험", status: "active", leagues: [section("ZZ99-L2", 3), section("ZZ99-L1", 1)] },
	{ id: "bbbb2222", player_id: "P902", name: "이가상", status: "active", leagues: [section("ZZ99-L2", 7)] },
];
const LEAGUES = ["ZZ99-L1", "ZZ99-L2"].map((id) => ({ id, teams: [{ team_id: "T1", name: `${id} 하나`, color: "#111111" }, { team_id: "T2", name: `${id} 둘`, color: "#222222" }] }));
let n = 0;
const wid = () => `t${++n}`;

function wrap(raw) {
	const statement = (sql, args = []) => ({
		bind: (...next) => statement(sql, next),
		async first() { return raw.prepare(sql).get(...args) ?? null; },
		async all() { return { results: raw.prepare(sql).all(...args) }; },
		async run() { return { meta: { changes: Number(raw.prepare(sql).run(...args).changes) } }; },
		now() { return /^\s*(SELECT|WITH)\b/i.test(sql) ? { results: raw.prepare(sql).all(...args), meta: { changes: 0 } } : { results: [], meta: { changes: Number(raw.prepare(sql).run(...args).changes) } }; },
	});
	const db = {
		raw, prepare: (sql) => statement(sql),
		async batch(list) {
			raw.exec("BEGIN");
			try { const out = list.map((s) => s.now()); raw.exec("COMMIT"); return out; } catch (e) { raw.exec("ROLLBACK"); throw e; }
		},
	};
	db.run = (pairs) => db.batch(pairs.map(([sql, p]) => db.prepare(sql).bind(...p)));
	return db;
}

function database(folder) {
	const dir = new URL(`../${folder}/`, import.meta.url), raw = new DatabaseSync(":memory:");
	raw.exec("PRAGMA foreign_keys = ON");
	for (const f of readdirSync(dir).filter((x) => x.endsWith(".sql")).sort()) raw.exec(readFileSync(new URL(f, dir), "utf8"));
	return wrap(raw);
}
const ctx = () => ({ actor: { memberId: H }, actorEmail: "h@example.test", season: S, players: PLAYERS, now: Date.now() });
async function setup() {
	const db = database("migrations-members"), money = database("migrations-finance");
	await db.run(createMember({ memberId: H, displayName: "Test h", email: "h@example.test", season: S, by: "setup", at: AT, writeId: wid() }));
	await db.run(grantRole({ memberId: H, season: S, role: "H", by: "setup", at: AT, writeId: wid() }));
	const always = { limit: async () => ({ success: true }) };
	const env = { MEMBERS_DB: db, FINANCE_DB: money, GOOGLE_CLIENT_ID: "1234567890-abcdefghijklmnop.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "test-secret-value",
		KICKS_CURRENT_SEASON: S, LOGIN_LIMIT: always, JOIN_LIMIT: always, MEMBER_JOIN: "on" };
	return { db, money, env };
}
/** A browser with its own cookies: signs in from /my/ and asks for the record. */
function browser(env) {
	const jar = new Map();
	const cookies = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
	const auth = async (path, init = {}, deps = {}) => {
		const res = await handleAuth(new Request(`${HOST}${path}`, { ...init, headers: { Cookie: cookies(), ...init.headers } }), env, deps);
		for (const c of res.headers.getSetCookie()) {
			const [, k, v] = /^([^=]+)=([^;]*)/.exec(c);
			if (/Max-Age=0$/.test(c)) jar.delete(k); else jar.set(k, v);
		}
		return res;
	};
	return {
		cookies,
		async signIn(k, email = `${k}@gmail.com`, hd) {
			const to = new URL((await auth("/auth/login?next=/my/")).headers.get("Location"));
			await auth(`/auth/callback?${new URLSearchParams({ code: "c", state: to.searchParams.get("state") })}`, {},
				{ fetch: async () => Response.json({ id_token: "t" }), verifyIdToken: async () => ({ email_verified: true, nonce: to.searchParams.get("nonce"), sub: `sub-${k}`, email, hd }) });
		},
		async ask(name) {
			const { form } = await (await auth("/api/auth/join")).json();
			const res = await auth("/api/auth/join", { method: "POST", body: JSON.stringify({ name, form }), headers: { Origin: HOST, "X-Kicks-Auth": "1", "Content-Type": "application/json" } });
			assert.equal(res.status, 200);
		},
		async record({ path = PATH, method = "GET", headers = {}, body, e = env, deps = {} } = {}) {
			const res = await handleMy(new Request(`${HOST}${path}`, { method, body, headers: { Cookie: cookies(), ...headers } }), e, { profiles: PROFILES, leagues: LEAGUES, ...deps });
			assert.equal(res.headers.get("Cache-Control"), "private, no-store");
			assert.equal(res.headers.get("Access-Control-Allow-Origin"), null);
			return [res.status, await res.json()];
		},
	};
}
/** Signed in, asked, approved, signed in again: a member, linked to `playerId` or not. */
async function member({ db, env }, k, name, playerId) {
	const b = browser(env);
	await b.signIn(k);
	await b.ask(name);
	const r = await approveRequest(db, { requestId: db.raw.prepare("SELECT request_id FROM join_requests WHERE sub = ?").get(`sub-${k}`).request_id, playerId }, ctx());
	assert.equal(r.status, "approved");
	await b.signIn(k);
	b.memberId = r.memberId;
	return b;
}
function book(money, id = S) {
	money.raw.prepare("INSERT INTO books (book_id, default_dues_cents, created_at, created_by) VALUES (?, 5000, ?, 'x')").run(id, AT);
	return Number(money.raw.prepare("INSERT INTO money_accounts (book_id, name, opening_cents, opening_on, sort_order) VALUES (?, 'Main', 0, '2027-01-01', 0)").run(id).lastInsertRowid);
}
const line = (money, name, player, { id = S, cents = 5000, waived = 0 } = {}) =>
	Number(money.raw.prepare("INSERT INTO dues_members (book_id, name, player_id, cents, waived, sort_order) VALUES (?, ?, ?, ?, ?, 0)").run(id, name, player, cents, waived).lastInsertRowid);
const pay = (money, account, dues, { id = S, cents = 5000, on = "2027-01-25" } = {}) =>
	Number(money.raw.prepare(`INSERT INTO entries (book_id, client_id, account_id, source, occurred_on, category, cents, dues_member_id, note, recorded_at, recorded_by)
		VALUES (?, ?, ?, 'dues', ?, 'dues', ?, ?, 'SECRET-NOTE', ?, 'treasurer@example.test')`).run(id, wid(), account, on, cents, dues, AT).lastInsertRowid);

const hex = () => [...crypto.getRandomValues(new Uint8Array(16))].map((x) => x.toString(16).padStart(2, "0")).join("");
const staff = { memberId: H, season: S };
const NOW = Date.now();
/** A club charge in this book with one line per [name, member_ref, player_id, cents]. */
function charge(money, title, lines, { cancelled = false } = {}) {
	const id = Number(money.raw.prepare(`INSERT INTO charges (book_id, client_id, title, due_on, pay_note, category, created_at, created_by, cancelled_at, cancelled_by)
		VALUES (?, ?, ?, '2027-01-30', 'Zelle 회계', 'event', ?, 'tr@example.test', ?, ?)`).run(S, hex(), title, AT, cancelled ? AT : null, cancelled ? "tr@example.test" : null).lastInsertRowid);
	return lines.map(([name, ref, player, cents], i) => Number(money.raw.prepare(`INSERT INTO charge_lines (charge_id, name, member_ref, player_id, cents, sort_order) VALUES (?, ?, ?, ?, ?, ?)`)
		.run(id, name, ref, player, cents, i).lastInsertRowid));
}
/** A staff settlement by the president with the given [memberId, cents] shares. */
async function settlement(db, title, shares) {
	const r = await addSettlement(db, staff, { clientId: hex(), title, spentOn: "2026-12-01", payNote: "Venmo @made-up", shares: shares.map(([member, cents]) => ({ member, cents })) }, NOW);
	assert.equal(r.status, "ok");
	return db.raw.prepare("SELECT share_id, member_id, cents, rev FROM settlement_shares WHERE settle_id = ? ORDER BY sort_order").all(r.id);
}
const post = (b, path, body) => b.record({ path, method: "POST", body: JSON.stringify(body), headers: { Origin: HOST, "X-Kicks-My": "1", "Content-Type": "application/json" } });
const report = (b, body) => post(b, "/api/my/settle/report", { clientId: hex(), ...body });
const withdraw = (b, body) => post(b, "/api/my/settle/withdraw", body);
const reports = (money) => money.raw.prepare("SELECT * FROM pay_reports ORDER BY report_id").all();

test("a member sees their own dues, club charges and settlement shares, and nothing of anyone else", async () => {
	const all = await setup(), { db, money } = all;
	book(money);
	const mine = line(money, "김시험", "P901"), theirs = line(money, "이가상", "P902", { cents: 4321 });
	const a = await member(all, "a", "김시험", "P901"), b = await member(all, "b", "이가상", "P902");
	const [byRef, byPlayer, other] = charge(money, "종강 회식", [["김시험", a.memberId, null, 2000], ["김시험2", null, "P901", 1500], ["이가상", b.memberId, "P902", 1999]]);
	const [sa, sb] = await settlement(db, "고기집", [[a.memberId, 1250], [b.memberId, 1251]]);
	const [status, got] = await a.record();
	assert.equal(status, 200);
	assert.deepEqual(Object.keys(got).sort(), ["club", "ok", "personal"]);
	assert.deepEqual(got.club.map((x) => [x.kind, x.id, x.cents, x.status]), [["dues", mine, 5000, "unpaid"], ["charge", byRef, 2000, "unpaid"], ["charge", byPlayer, 1500, "unpaid"]]);
	assert.deepEqual(got.club[1], { kind: "charge", id: byRef, title: "종강 회식", due: "2027-01-30", payNote: "Zelle 회계", cents: 2000, status: "unpaid", paidOn: null, refunded: 0, report: null, rejected: null });
	assert.deepEqual(got.personal, [{ kind: "share", id: sa.share_id, title: "고기집", date: "2026-12-01", payNote: "Venmo @made-up", to: "Test h", cents: 1250, status: "unpaid", paidOn: null, refunded: 0, report: null, rejected: null }]);
	assert.doesNotMatch(JSON.stringify(got), /이가상|4321|1999|1251|P90|M_|@example|tr@/, "nothing of anyone else, no internal member or player id");
	assert.ok(!got.club.some((x) => x.id === other) && !got.personal.some((x) => x.id === sb.share_id), "not their lines");
	assert.ok(!got.club.some((x) => x.kind === "dues" && x.id === theirs));
	const [, theirsSeen] = await b.record();
	assert.deepEqual(theirsSeen.club.map((x) => x.cents), [4321, 1999]);
	// No books for the semester: nothing to show, not an error. No finance database: club is null.
	const [, without] = await a.record({ e: { ...all.env, FINANCE_DB: undefined } });
	assert.deepEqual([without.club, without.personal.length], [null, 1]);
});

test("송금했어요 on a club line: once, at the amount on screen, taken back by its owner only", async () => {
	const all = await setup(), { money } = all;
	book(money);
	const dues = line(money, "김시험", "P901");
	const a = await member(all, "a", "김시험", "P901"), b = await member(all, "b", "이가상", "P902");
	const sent = { kind: "dues", id: dues, cents: 5000, clientId: hex() };
	assert.deepEqual(await report(a, sent), [200, { ok: true }]);
	assert.deepEqual(await report(a, sent), [200, { ok: true }], "the same request again");
	assert.deepEqual((await report(a, { ...sent, id: dues + 1 }))[1].code, "conflict", "the same client id for something else");
	assert.equal((await report(a, { kind: "dues", id: dues, cents: 5000 }))[1].code, "already", "one open report per line");
	assert.deepEqual(reports(money).map((r) => [r.dues_member_id, r.member_ref, r.cents, r.state]), [[dues, a.memberId, 5000, "open"]]);
	const [, seen] = await a.record();
	assert.ok(seen.club[0].report?.id);
	assert.equal((await withdraw(b, { kind: "dues", report: seen.club[0].report.id }))[1].code, "not_yours");
	assert.deepEqual(await withdraw(a, { kind: "charge", report: seen.club[0].report.id }), [409, { ok: false, code: "not_yours" }], "the kind must match");
	assert.deepEqual(await withdraw(a, { kind: "dues", report: seen.club[0].report.id }), [200, { ok: true }]);
	assert.deepEqual(await withdraw(a, { kind: "dues", report: seen.club[0].report.id }), [200, { ok: true }], "already taken back");
	assert.equal(reports(money)[0].state, "withdrawn");
	assert.deepEqual(await report(a, { kind: "dues", id: dues, cents: 5000 }), [200, { ok: true }], "and said again");
	for (const bad of [{ kind: "x", id: dues, cents: 5000 }, { kind: "dues", id: 0, cents: 5000 }, { kind: "dues", id: dues, cents: 0 }, { kind: "dues", id: dues, cents: 5000, clientId: "short" }])
		assert.equal((await report(a, bad))[0], 400, JSON.stringify(bad));
});

test("nothing is reported on a line that isn't mine, moved on, is paid, waived, cancelled or unclear", async () => {
	const all = await setup(), { money } = all;
	const account = book(money);
	const a = await member(all, "a", "김시험", "P901"), b = await member(all, "b", "이가상", "P902");
	const theirs = line(money, "이가상", "P902");
	const [open, waived] = charge(money, "회식", [["김시험", a.memberId, null, 2000], ["김시험 2", null, "P901", 100]]);
	money.raw.prepare("UPDATE charge_lines SET waived = 1 WHERE line_id = ?").run(waived);
	const [gone] = charge(money, "취소된 회식", [["김시험", a.memberId, null, 2000]], { cancelled: true });
	assert.equal((await report(a, { kind: "dues", id: theirs, cents: 5000 }))[1].code, "not_yours");
	assert.equal((await report(a, { kind: "dues", id: 99999, cents: 5000 }))[1].code, "not_yours", "the same answer as for a line that doesn't exist");
	assert.equal((await report(a, { kind: "charge", id: open, cents: 1999 }))[1].code, "changed", "the amount moved on");
	assert.equal((await report(a, { kind: "charge", id: waived, cents: 100 }))[1].code, "changed");
	assert.equal((await report(a, { kind: "charge", id: gone, cents: 2000 }))[1].code, "changed");
	assert.equal((await report(a, { kind: "dues", id: open, cents: 2000 }))[1].code, "not_yours", "a charge line isn't a dues line");
	pay(money, account, theirs);
	assert.equal((await report(b, { kind: "dues", id: theirs, cents: 5000 }))[1].code, "changed", "paid already");
	// Two dues lines for one person: never a guess.
	const one = line(money, "김시험", "P901"), two = line(money, "김시험 (다시)", "P901");
	assert.equal((await report(a, { kind: "dues", id: one, cents: 5000 }))[1].code, "changed");
	const [, seen] = await a.record();
	assert.deepEqual(seen.club.filter((x) => x.kind === "dues").map((x) => [x.id, x.status]), [[one, "checking"], [two, "checking"]]);
	assert.equal(reports(money).length, 0);
});

test("a club report taken back at once when the player link changed on the way", async () => {
	const all = await setup(), { db, money } = all;
	book(money);
	const dues = line(money, "김시험", "P901");
	const a = await member(all, "a", "김시험", "P901");
	const link = db.raw.prepare("SELECT link_id FROM member_players WHERE member_id = ? AND unlinked_at IS NULL").get(a.memberId).link_id;
	// Read with the link, then the president unlinks before the write lands.
	const me = { member_id: a.memberId, player_id: "P901" };
	db.raw.prepare("UPDATE member_players SET unlinked_at = ?, unlinked_by = ? WHERE link_id = ?").run(AT, H, link);
	const r = await reportPaid({ finance: money, members: db, season: S, me, body: { kind: "dues", id: dues, cents: 5000, clientId: hex() }, now: NOW });
	assert.equal(r.status, "not_yours");
	assert.deepEqual(reports(money).map((x) => x.state), ["withdrawn"]);
});

test("송금했어요 on a settlement share: the registrant turns it down or confirms it; the member sees which", async () => {
	const all = await setup(), { db } = all;
	const a = await member(all, "a", "김시험", "P901"), b = await member(all, "b", "이가상", "P902");
	const [sa, sb] = await settlement(db, "고기집", [[a.memberId, 1250], [b.memberId, 1251]]);
	assert.equal((await report(a, { kind: "share", id: sb.share_id, cents: 1251 }))[1].code, "not_yours");
	assert.equal((await report(a, { kind: "share", id: sa.share_id, cents: 1251 }))[1].code, "changed");
	assert.deepEqual(await report(a, { kind: "share", id: sa.share_id, cents: 1250 }), [200, { ok: true }]);
	assert.equal((await report(a, { kind: "share", id: sa.share_id, cents: 1250 }))[1].code, "already");
	let [, seen] = await a.record();
	const rep = seen.personal[0].report.id;
	assert.equal((await rejectReport(db, staff, { report: rep, reason: "아직 안 들어왔어요" }, NOW)).status, "ok");
	[, seen] = await a.record();
	assert.deepEqual([seen.personal[0].report, seen.personal[0].rejected], [null, "아직 안 들어왔어요"]);
	assert.deepEqual(await report(a, { kind: "share", id: sa.share_id, cents: 1250 }), [200, { ok: true }], "said again");
	[, seen] = await a.record();
	assert.equal(seen.personal[0].rejected, null);
	assert.deepEqual(await withdraw(b, { kind: "share", report: seen.personal[0].report.id }), [409, { ok: false, code: "not_yours" }]);
	const rev = db.raw.prepare("SELECT rev FROM settlement_shares WHERE share_id = ?").get(sa.share_id).rev;
	assert.equal((await payShare(db, staff, { share: sa.share_id, rev }, NOW)).status, "ok");
	[, seen] = await a.record();
	assert.deepEqual([seen.personal[0].status, seen.personal[0].report, seen.personal[0].rejected], ["paid", null, null]);
	assert.equal((await report(a, { kind: "share", id: sa.share_id, cents: 1250 }))[1].code, "changed", "paid: nothing to report");
});

test("preview: only the president and vice president, and only while they hold the role", async () => {
	const all = await setup(), { db, money, env } = all;
	book(money);
	const V = "M_V000000000000000";
	await db.run(createMember({ memberId: V, displayName: "Test v", email: "v@example.test", season: S, by: "setup", at: AT, writeId: wid() }));
	await db.run(grantRole({ memberId: V, season: S, role: "V", by: "setup", at: AT, writeId: wid() }));
	const a = await member(all, "a", "김시험", "P901");
	const [sa, sv] = await settlement(db, "점심", [[a.memberId, 900], [V, 901]]);
	const pv = { ...env, MEMBER_JOIN: "preview" };
	const headers = { Origin: HOST, "X-Kicks-My": "1", "Content-Type": "application/json" };
	for (const path of ["/api/my/settle", "/api/my/settle/report", "/api/my/settle/withdraw"]) {
		const method = path === "/api/my/settle" ? "GET" : "POST";
		const r = await a.record({ path, method, e: pv, ...(method === "POST" ? { headers, body: JSON.stringify({ kind: "share", id: sa.share_id, cents: 900, clientId: hex() }) } : {}) });
		assert.deepEqual(r, [404, { ok: false, code: "not_found" }], path);
	}
	const v = browser(pv);
	await v.signIn("v", "v@example.test", "example.test"); // the staff sign-in, as the preview asks
	const [status, seen] = await v.record({ e: pv });
	assert.equal(status, 200);
	assert.deepEqual(seen.personal.map((x) => [x.id, x.cents]), [[sv.share_id, 901]]);
	assert.deepEqual(await v.record({ path: "/api/my/settle/report", method: "POST", e: pv, headers, body: JSON.stringify({ kind: "share", id: sv.share_id, cents: 901, clientId: hex() }) }), [200, { ok: true }]);
	// The written report checks the role in its own statement: without it nothing goes in.
	db.raw.prepare("DELETE FROM settlement_reports").run();
	const r = await reportPaid({ members: db, finance: money, season: S, me: { member_id: a.memberId, player_id: "P901" }, now: NOW,
		body: { kind: "share", id: sa.share_id, cents: 900, clientId: hex() }, guard: "EXISTS (SELECT 1 FROM role_grants g WHERE g.member_id = ?1 AND g.season = ?2 AND g.revoked_at IS NULL AND g.role IN ('H', 'V'))" });
	assert.notEqual(r.status, "ok");
	assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM settlement_reports").get().n, 0);
});
