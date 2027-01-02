// Ordinary members joining (src/lib/members/join.js, migrations-members/0010_member_players.sql)
// against SQLite (node:sqlite) with every members migration, through a D1 stand-in whose
// batch() is one transaction. Made-up people and players only.
// Run: node --test tests/members-join.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import {
	leaguePlayers, readMembers, setTerms, startJoin, submitJoin, listRequests, approveRequest, approveRequests, rejectRequest, renameRequest, renameMember, linkPlayer, unlinkPlayer, cleanName,
	BULK_MAX, MAX_PENDING, REQUEST_DAYS, TICKET_MINUTES, endSignIns, autoLinkPlayers } from "../src/lib/members/join.js";
import { createMember, grantRole, assign, setTerm, removeEmail, purgeMember, reapplyEntry } from "../src/lib/members/writes.js";
import { openSession, readSession, sha256hex, randomToken, rows } from "../src/lib/members/login.js";
import { handleMembersAdmin } from "../functions/api/members-admin.js";
import worker from "../worker/index.js";
import { readStaff } from "../src/lib/members/ops.js";
import { ACTIONS, decide, loadActorById } from "../src/lib/members/authz.js";
import { exportLists, reapplyLists, renderSqlFiles, checkRestored } from "../src/lib/members/restore.js";

const MIGRATIONS = new URL("../migrations-members/", import.meta.url);
const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
const S = "SP27";
const NOW = Date.parse("2027-01-20T01:00:00Z");
const AT = "2027-01-01T00:00:00Z";
const MIN = 60_000, DAY = 86400_000;
const mid = (k) => `M_${k.toUpperCase().padEnd(16, "0")}`;
const mail = (k) => `${k}@example.test`;
const PLAYERS = [
	{ playerId: "P001", name: "가나다", status: "active" }, { playerId: "P002", name: "라마바", status: "active" },
	{ playerId: "P003", name: "Test Kim", status: "new" }, { playerId: "P004", name: "떠난이", status: "inactive" },
	{ playerId: "P005", name: "같은이", status: "active" }, { playerId: "P006", name: "같은이", status: "active" },
];
const LEAGUE_TABLES = "CREATE TABLE players (player_id TEXT, name TEXT, status TEXT); CREATE TABLE change_log (table_name TEXT, row_key TEXT)";
let n = 0;
const wid = () => `t${++n}`;

function wrap(raw) {
	const isRead = (sql) => /^\s*(SELECT|WITH)\b/i.test(sql);
	const statement = (sql, args = []) => ({
		bind: (...next) => statement(sql, next),
		async first() { return raw.prepare(sql).get(...args) ?? null; },
		async all() { return { results: raw.prepare(sql).all(...args) }; },
		now() { return isRead(sql) ? { results: raw.prepare(sql).all(...args), meta: { changes: 0 } } : { results: [], meta: { changes: Number(raw.prepare(sql).run(...args).changes) } }; },
	});
	const db = {
		raw, before: null,
		prepare: (sql) => statement(sql),
		async batch(list) {
			const hook = db.before; db.before = null; // something that happens between the look and the batch
			if (hook) await hook();
			raw.exec("BEGIN");
			try { const out = list.map((s) => s.now()); raw.exec("COMMIT"); return out; }
			catch (e) { raw.exec("ROLLBACK"); throw e; }
		},
	};
	db.run = (pairs) => db.batch(pairs.map(([sql, p]) => db.prepare(sql).bind(...p)));
	return db;
}
async function setup() {
	const raw = new DatabaseSync(":memory:");
	raw.exec("PRAGMA foreign_keys = ON");
	for (const f of files) raw.exec(readFileSync(new URL(f, MIGRATIONS), "utf8"));
	const db = wrap(raw);
	for (const [k, role] of [["h", "H"], ["v", "V"], ["mm", "MM"]]) {
		await db.run(createMember({ memberId: mid(k), displayName: `Test ${k}`, email: mail(k), season: S, by: "setup", at: AT, writeId: wid() }));
		await db.run(grantRole({ memberId: mid(k), season: S, role, by: "setup", at: AT, writeId: wid() }));
	}
	return db;
}
const ctx = (extra = {}) => ({ actor: { memberId: mid("h") }, actorEmail: mail("h"), season: S, players: PLAYERS, now: NOW, ...extra });
const count = (db, table, where = "1", ...p) => Number(db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(...p).n);
/** Every table's rows, to show that nothing at all was written. */
const dump = (db) => JSON.stringify(db.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name <> 'sqlite_sequence' ORDER BY name").all()
	.map(({ name }) => [name, db.raw.prepare(`SELECT * FROM "${name}"`).all()]));

/** Takes back the member's live link, as a screen showing it would. */
const unlink = (db, memberId, c = ctx()) => unlinkPlayer(db, { memberId,
	linkId: db.raw.prepare("SELECT link_id FROM member_players WHERE member_id = ? AND unlinked_at IS NULL").get(memberId)?.link_id ?? 999 }, c);

/** Signs in with a made-up Google account and asks to join. Returns the request id. */
async function ask(db, who, name, { email = mail(who), now = NOW } = {}) {
	const s = await startJoin(db, { sub: `sub-${who}`, email, season: S, now });
	assert.equal(s.state, "name");
	assert.deepEqual(await submitJoin(db, { ticket: s.ticket, name, now }), { status: "pending" });
	return db.raw.prepare("SELECT request_id FROM join_requests WHERE sub = ?").get(`sub-${who}`).request_id;
}
/** Links as a fresh screen would (the newest link it knows of). */
const link = (db, o, c = ctx()) => linkPlayer(db, { lastLink: Number(db.raw.prepare("SELECT coalesce(max(link_id), 0) AS n FROM member_players").get().n), ...o }, c);
async function join(db, who, name, playerId = null) {
	const r = await approveRequest(db, { requestId: await ask(db, who, name), playerId }, ctx());
	assert.equal(r.status, "approved", r.status);
	return r.memberId;
}
async function signIn(db, who, { now = NOW, authoritative = false } = {}) {
	const raw = randomToken();
	const r = await openSession(db, { sub: `sub-${who}`, email: mail(who), authoritative, season: S, sessionHash: await sha256hex(raw), now, writeId: wid() });
	return { ...r, raw };
}

test("names: composed, trimmed, single spaces; nothing invisible, empty or too long", () => {
	assert.equal(cleanName("  Test   Kim "), "Test Kim");
	assert.equal(cleanName("가나다".normalize("NFD")), "가나다");
	for (const bad of ["", "   ", "a\u0000b", "a\u200bb", "a\u202eb", "가".repeat(51), null, 3, ["x"]]) assert.equal(cleanName(bad), null);
	assert.equal(cleanName("가".repeat(50)), "가".repeat(50));
});

test("before approval: no session, no member, the same answer whatever name is typed", async () => {
	const db = await setup();
	const members = count(db, "members");
	await ask(db, "a", "가나다");
	await ask(db, "b", "아무도아님");
	for (const who of ["a", "b"]) {
		assert.deepEqual(await startJoin(db, { sub: `sub-${who}`, email: mail(who), season: S, now: NOW }), { state: "pending" });
		const s = await signIn(db, who);
		assert.ok(s.error);
		assert.equal(await readSession(db, s.raw, NOW), null);
	}
	assert.equal(count(db, "members"), members);
	assert.equal(count(db, "login_sessions") + count(db, "login_identities") + count(db, "member_players"), 0);
	// An address that is a staff member's gives the same answers as any other.
	await ask(db, "c", "다른이", { email: mail("mm") });
});

test("the ticket: 30 minutes, once, kept after a wrong name, only its hash stored, the newest one per account", async () => {
	const db = await setup();
	const me = { sub: "sub-a", email: "A@Example.test ", season: S, now: NOW };
	const old = await startJoin(db, me), s = await startJoin(db, me);
	assert.equal(count(db, "join_tickets"), 1);
	assert.ok(!dump(db).includes(s.ticket));
	assert.deepEqual(await submitJoin(db, { ticket: old.ticket, name: "가나다", now: NOW }), { status: "expired" });
	assert.deepEqual(await submitJoin(db, { ticket: s.ticket, name: " ", now: NOW }), { status: "invalid_name" });
	assert.deepEqual(await submitJoin(db, { ticket: s.ticket, name: "가나다", now: NOW + TICKET_MINUTES * MIN }), { status: "expired" });
	assert.deepEqual(await submitJoin(db, { ticket: s.ticket, name: "가나다", now: NOW + MIN }), { status: "pending" });
	assert.equal(db.raw.prepare("SELECT email FROM join_requests").get().email, "a@example.test");
	assert.deepEqual(await submitJoin(db, { ticket: s.ticket, name: "라마바", now: NOW + MIN }), { status: "expired" });
	assert.equal(count(db, "join_requests"), 1);
	for (const ticket of [null, "", "x", ["x"]]) assert.equal((await submitJoin(db, { ticket, name: "가나다", now: NOW })).status, "expired");
});

test("a request nobody settled goes after 30 days, and the list is limited", async () => {
	const db = await setup();
	const id = await ask(db, "a", "가나다");
	const late = NOW + REQUEST_DAYS * DAY;
	assert.deepEqual(await approveRequest(db, { requestId: id, playerId: "P001" }, ctx({ now: late })), { status: "gone" });
	assert.equal((await startJoin(db, { sub: "sub-a", email: mail("a"), season: S, now: late })).state, "name");
	assert.deepEqual(await listRequests(db, ctx({ now: late })), []);
	assert.equal(count(db, "join_requests"), 0);
	const put = db.raw.prepare("INSERT INTO join_requests VALUES (?, ?, ?, 'x', ?)");
	for (let i = 0; i < MAX_PENDING; i++) put.run(i.toString(16).padStart(32, "0"), `s${i}`, `x${i}@example.test`, new Date(late).toISOString());
	const s = await startJoin(db, { sub: "sub-b", email: mail("b"), season: S, now: late });
	assert.deepEqual(await submitJoin(db, { ticket: s.ticket, name: "라마바", now: late }), { status: "full" });
	assert.equal(count(db, "join_tickets", "sub = 'sub-b'"), 1, "the ticket stays good");
});

test("two tabs: a ticket asked for while a request goes in is not left behind, nor any after a refusal", async () => {
	const db = await setup();
	const me = { sub: "sub-a", email: mail("a"), season: S, now: NOW };
	const s = await startJoin(db, me);
	db.before = async () => { assert.equal((await submitJoin(db, { ticket: s.ticket, name: "가나다", now: NOW })).status, "pending"); };
	assert.deepEqual(await startJoin(db, me), { state: "pending" });
	assert.equal(count(db, "join_tickets"), 0);
	const id = db.raw.prepare("SELECT request_id FROM join_requests").get().request_id;
	db.raw.prepare("INSERT INTO join_tickets VALUES (?, 'sub-a', ?, '2027-01-20T01:30:00Z')").run("a".repeat(64), mail("a"));
	assert.deepEqual(await rejectRequest(db, { requestId: id }, ctx()), { status: "rejected" });
	assert.equal(count(db, "join_tickets") + count(db, "join_requests"), 0);
});

test("approved or refused in between: the answer is the state by then, never a ticket that doesn't work", async () => {
	const db = await setup();
	const me = { sub: "sub-a", email: mail("a"), season: S, now: NOW };
	const meanwhile = (settle) => async () => settle(await ask(db, "a", "가나다"));
	db.before = meanwhile((requestId) => rejectRequest(db, { requestId }, ctx()));
	const s = await startJoin(db, me);
	assert.equal(s.state, "name");
	assert.equal((await submitJoin(db, { ticket: s.ticket, name: "가나다", now: NOW })).status, "pending");
	await rejectRequest(db, { requestId: db.raw.prepare("SELECT request_id FROM join_requests").get().request_id }, ctx());
	db.before = meanwhile((requestId) => approveRequest(db, { requestId, playerId: "P001" }, ctx()));
	assert.deepEqual(await startJoin(db, me), { state: "member" });
	assert.equal(count(db, "join_tickets"), 0);
});

test("the list: time, candidate by exact name, and what to look at", async () => {
	const db = await setup();
	await join(db, "z", "가나다", "P001");
	const at = (i) => ({ now: NOW + i * MIN });
	await ask(db, "a", "라마바", at(1));
	await ask(db, "b", "Test  Kim", at(2));
	await ask(db, "c", "가나다", at(3));
	await ask(db, "d", "떠난이", at(4));
	await ask(db, "e", "같은이", at(5));
	await ask(db, "f", "신입생", at(6));
	await ask(db, "g", "신입생", at(7));
	await ask(db, "i", "라마바사", { email: mail("mm"), ...at(8) });
	const list = await listRequests(db, ctx({ now: NOW + 9 * MIN }));
	assert.deepEqual(list.map((r) => [r.playerId, r.flags.join(), r.ready]), [
		["P002", "", true], ["P003", "", true], ["P001", "player_linked", false], [null, "no_player", false],
		[null, "several_players", false], [null, "no_player,same_name", false], [null, "no_player,same_name", false], [null, "no_player,address_taken", false],
	]);
	assert.equal(list[0].requestedAt, "2027-01-20T01:01:00Z");
	assert.deepEqual(Object.keys(list[0]).sort(), ["email", "flags", "name", "playerId", "ready", "requestId", "requestedAt"], "Google's account id stays on the server");
});

test("approval: member, address, link, semester and player together; then the account signs in, with no staff right", async () => {
	const db = await setup();
	const id = await join(db, "a", "가나다", "P001");
	assert.equal(count(db, "join_requests") + count(db, "op_guards"), 0);
	assert.equal(count(db, "member_players", "member_id = ? AND player_id = 'P001' AND unlinked_at IS NULL AND linked_by = ?", id, mid("h")), 1);
	assert.equal((await startJoin(db, { sub: "sub-a", email: mail("a"), season: S, now: NOW })).state, "member");
	assert.equal((await startJoin(db, { sub: "sub-a", email: mail("a"), season: "FA27", now: NOW })).state, "season_pending");
	// Any Google account, not only one whose address Google owns (authoritative: false above).
	const s = await signIn(db, "a");
	assert.equal(s.memberId, id);
	assert.equal((await readSession(db, s.raw, NOW)).memberId, id);
	const actor = await loadActorById(rows(db), id, S);
	assert.equal(actor.active, true);
	for (const action of Object.keys(ACTIONS)) assert.equal(decide(actor, action, { track: "player", applicationId: "x" }).allow, false, action);
	const log = db.raw.prepare("SELECT action, actor, target_id FROM audit_log WHERE actor = ?").all(mid("h"));
	assert.deepEqual(log.map((r) => r.action).sort(), ["join.approve", "member.create", "player.link"]);
	assert.doesNotMatch(JSON.stringify(db.raw.prepare("SELECT * FROM audit_log").all()), /P001|가나다|example\.test|sub-a/);
});

test("the same approval again answers the same and changes nothing; a settled request stays settled", async () => {
	const db = await setup();
	const a = await ask(db, "a", "가나다"), b = await ask(db, "b", "라마바");
	const r = await approveRequest(db, { requestId: a, playerId: "P001" }, ctx());
	assert.deepEqual(await rejectRequest(db, { requestId: b }, ctx()), { status: "rejected" });
	const before = dump(db);
	assert.deepEqual(await approveRequest(db, { requestId: a, playerId: "P001" }, ctx()), r);
	assert.deepEqual(await rejectRequest(db, { requestId: a }, ctx()), r);
	assert.deepEqual(await approveRequest(db, { requestId: b, playerId: "P002" }, ctx()), { status: "rejected" });
	assert.equal(dump(db), before);
	assert.ok(!before.includes(mail("b")) && !before.includes("sub-b") && !before.includes("라마바"), "a refused request leaves nothing about the person");
	assert.equal((await startJoin(db, { sub: "sub-b", email: mail("b"), season: S, now: NOW })).state, "name", "may ask again");
});

test("two copies of one approval at the same moment: one member", async () => {
	const db = await setup();
	const a = await ask(db, "a", "가나다");
	let inner;
	db.before = async () => { inner = await approveRequest(db, { requestId: a, playerId: "P001" }, ctx()); };
	const outer = await approveRequest(db, { requestId: a, playerId: "P001" }, ctx());
	assert.equal(inner.status, "approved");
	assert.deepEqual(outer, inner);
	assert.equal(count(db, "members"), 4);
});

test("refused: a player or address someone has, an unknown player, bad ids", async () => {
	const db = await setup();
	await join(db, "z", "가나다", "P001");
	const a = await ask(db, "a", "가나다"), c = await ask(db, "c", "라마바", { email: mail("mm") });
	const before = dump(db);
	const tries = [
		[{ requestId: a, playerId: "P001" }, "player_linked"], [{ requestId: a, playerId: "P999" }, "unknown_player"],
		[{ requestId: c, playerId: "P002" }, "address_taken"], [{ requestId: "f".repeat(32) }, "gone"],
		[{ requestId: "x" }, "invalid"], [{ requestId: a, playerId: "P1' --" }, "invalid"], [{ requestId: a, memberId: "M_x" }, "invalid"],
	];
	for (const [what, status] of tries) assert.deepEqual(await approveRequest(db, what, ctx()), { status });
	assert.equal(dump(db), before);
});

test("only a usable president: checked inside every batch", async () => {
	const db = await setup();
	const member = await join(db, "z", "가나다", "P001");
	const a = await ask(db, "a", "라마바");
	const acts = [
		(c) => approveRequest(db, { requestId: a, playerId: "P002" }, c), (c) => rejectRequest(db, { requestId: a }, c),
		(c) => link(db, { memberId: mid("mm"), playerId: "P003" }, c), (c) => unlink(db, member, c),
		(c) => endSignIns(db, { memberId: mid("v") }, c),
	];
	const before = dump(db);
	for (const act of acts) {
		for (const who of ["v", "mm"]) assert.deepEqual(await act(ctx({ actor: { memberId: mid(who) }, actorEmail: mail(who) })), { status: "stale" });
		assert.deepEqual(await act(ctx({ actorEmail: mail("v") })), { status: "stale" }, "an address that isn't theirs");
		assert.deepEqual(await act(ctx({ season: "FA27" })), { status: "stale" }, "not president that semester");
	}
	assert.equal(dump(db), before);
	db.raw.exec(`INSERT INTO recovery_state (id, initialized_at, operator_member, needs_recovery_since) VALUES (1, '${AT}', '${mid("h")}', '${AT}')`);
	for (const act of acts) assert.deepEqual(await act(ctx()), { status: "stale" }, "recovery needed");
	for (const a2 of Object.keys(ACTIONS).filter((k) => k.startsWith("members.join"))) assert.deepEqual(ACTIONS[a2].roles, ["H"]);
});

test("something changes between the look and the batch: nothing is written", async () => {
	const db = await setup();
	const a = await ask(db, "a", "가나다");
	const cases = [
		() => link(db, { memberId: mid("mm"), playerId: "P001" }, ctx()),
		() => db.run(createMember({ memberId: mid("new"), displayName: "Other", email: mail("a"), season: S, by: "setup", at: AT, writeId: wid() })),
	];
	for (const change of cases) {
		const members = count(db, "members");
		let after;
		db.before = async () => { await change(); after = dump(db); };
		assert.deepEqual(await approveRequest(db, { requestId: a, playerId: "P001" }, ctx()), { status: "stale" });
		assert.equal(dump(db), after);
		assert.ok(count(db, "members") - members <= 1);
		await unlink(db, mid("mm"));
	}
});

test("several at once: only clear ones, one failing doesn't stop the rest", async () => {
	const db = await setup();
	const ids = {};
	for (const [k, name] of [["a", "가나다"], ["b", "라마바"], ["c", "신입생"], ["d", "쌍둥이"], ["e", "쌍둥이"], ["f", "Test Kim"]]) ids[k] = await ask(db, k, name);
	const out = await approveRequests(db, [
		{ requestId: ids.a, playerId: "P001" }, { requestId: ids.b, playerId: "P003" }, // not the player the name gives
		{ requestId: ids.c, playerId: null }, { requestId: ids.d, playerId: null }, { requestId: "0".repeat(32), playerId: null },
		{ requestId: ids.f, playerId: "P003" },
	], ctx());
	assert.deepEqual(out.map((r) => r.status), ["approved", "needs_look", "approved", "needs_look", "gone", "approved"]);
	assert.equal(count(db, "member_players"), 2);
	assert.deepEqual((await listRequests(db, ctx())).map((r) => r.name).sort(), ["라마바", "쌍둥이", "쌍둥이"]);
	assert.equal((await approveRequest(db, { requestId: ids.d }, ctx())).status, "approved", "fine on its own, after a look");
	// The same list again: settled ones answer as before.
	assert.deepEqual((await approveRequests(db, [{ requestId: ids.a, playerId: "P001" }], ctx()))[0], out[0]);
	for (const bad of [null, [], Array(BULK_MAX + 1).fill({}), [{ requestId: ids.b }, { requestId: ids.b }]]) assert.equal(await approveRequests(db, bad, ctx()), null);
});

test("several at once: another request with the same name arriving meanwhile stops that one", async () => {
	const db = await setup();
	const a = await ask(db, "a", "가나다");
	const put = (db2) => db2.raw.prepare("INSERT INTO join_requests VALUES (?, 'sub-x', 'x@example.test', '가나다', '2027-01-20T01:00:00Z')").run("e".repeat(32));
	const batch = db.batch;
	let calls = 0;
	db.batch = async (list) => { if (++calls === 2) put(db); return batch(list); }; // 1 = the list's clean-up, 2 = the approval
	assert.deepEqual(await approveRequests(db, [{ requestId: a, playerId: "P001" }], ctx()), [{ requestId: a, status: "stale" }]);
	assert.equal(count(db, "members"), 3);
});

test("several at once: a member whose name is corrected to that one meanwhile stops it", async () => {
	const db = await setup();
	const requestId = await ask(db, "a", "가나다"), item = { requestId, name: "가나다", playerId: "P001" };
	let state;
	// The first batch is the list's own clean-up, the second the approval.
	db.before = () => { db.before = async () => { await renameMember(db, { memberId: mid("mm"), name: "가나다", from: "Test mm" }, ctx()); state = dump(db); }; };
	assert.deepEqual(await approveRequests(db, [item], ctx()), [{ requestId, status: "stale" }]);
	assert.equal(dump(db), state, "nothing written");
	assert.deepEqual(await approveRequests(db, [item], ctx()), [{ requestId, status: "needs_look" }]);
	assert.equal((await approveRequest(db, item, ctx())).status, "approved", "on its own, by the president, it still goes");
});

test("several at once: a same-name request that has run out stops nobody", async () => {
	const db = await setup();
	const a = await ask(db, "a", "가나다");
	const old = new Date(NOW - REQUEST_DAYS * DAY).toISOString();
	const batch = db.batch;
	let calls = 0;
	db.batch = async (list) => { if (++calls === 2) db.raw.prepare("INSERT INTO join_requests VALUES (?, 'sub-x', 'x@example.test', '가나다', ?)").run("e".repeat(32), old.slice(0, 19) + "Z"); return batch(list); };
	assert.equal((await approveRequests(db, [{ requestId: a, playerId: "P001" }], ctx()))[0].status, "approved");
});

test("several at once: a database error on one is that one's answer", async () => {
	const db = await setup();
	const a = await ask(db, "a", "가나다"), b = await ask(db, "b", "라마바");
	const batch = db.batch;
	let calls = 0;
	db.batch = async (list) => { if (++calls === 2) throw new Error("D1_ERROR: network"); return batch(list); };
	assert.deepEqual((await approveRequests(db, [{ requestId: a, playerId: "P001" }, { requestId: b, playerId: "P002" }], ctx())).map((r) => r.status), ["unavailable", "approved"]);
});

test("a request never reaches a member with a role, a task, a lead or an account", async () => {
	const db = await setup();
	const plain = await join(db, "z", "가나다", "P001");
	const a = await ask(db, "a", "가나다");
	const to = (memberId, playerId = null) => approveRequest(db, { requestId: a, memberId, playerId }, ctx());
	assert.deepEqual(await to(mid("mm")), { status: "has_role" });
	assert.deepEqual(await to(mid("nobody")), { status: "not_found" });
	assert.deepEqual(await to(plain), { status: "has_account" });
	// Their address taken away, staff are still refused: this semester's role and a later one's.
	await db.run(removeEmail({ memberId: mid("mm"), email: mail("mm"), season: S, by: mid("h"), at: AT, writeId: wid() }));
	assert.deepEqual(await to(mid("mm")), { status: "has_role" });
	await db.run(removeEmail({ memberId: plain, email: mail("z"), season: S, by: mid("h"), at: AT, writeId: wid() }));
	await db.run(grantRole({ memberId: plain, season: "FA27", role: "PR", by: mid("h"), at: AT, writeId: wid() }));
	assert.deepEqual(await to(plain), { status: "has_role" });
	db.raw.prepare("UPDATE role_grants SET revoked_at = ?, revoked_by = 'setup' WHERE member_id = ?").run(AT, plain);
	await db.run(assign({ memberId: plain, season: S, kind: "contact", scope: "player", by: mid("h"), at: AT, writeId: wid() }));
	assert.deepEqual(await to(plain), { status: "has_role" });
	db.raw.prepare("UPDATE assignments SET revoked_at = ?, revoked_by = 'setup' WHERE member_id = ?").run(AT, plain);
	const lead = () => db.raw.prepare("INSERT INTO selection_leads (member_id, season, track, assigned_at, assigned_by, write_id) VALUES (?, ?, 'player', ?, 'setup', ?)").run(plain, S, AT, wid());
	const noLead = () => db.raw.prepare("UPDATE selection_leads SET revoked_at = ?, revoked_by = 'setup' WHERE revoked_at IS NULL").run(AT);
	lead();
	assert.deepEqual(await to(plain), { status: "has_role" });
	noLead();
	db.before = async () => { lead(); };
	assert.deepEqual(await to(plain), { status: "stale" });
	noLead();
	// The recovery operator holds no role that shows it.
	db.raw.prepare("INSERT INTO recovery_state (id, initialized_at, operator_member) VALUES (1, ?, ?)").run(AT, plain);
	assert.deepEqual(await to(plain), { status: "has_role" });
	db.raw.exec("DROP TRIGGER recovery_state_no_delete; DELETE FROM recovery_state");
	// A role given between the look and the batch stops it too.
	db.before = () => db.run(grantRole({ memberId: plain, season: S, role: "H", by: mid("h"), at: AT, writeId: wid() }));
	assert.deepEqual(await to(plain), { status: "stale" });
	db.raw.prepare("UPDATE role_grants SET revoked_at = ?, revoked_by = 'setup' WHERE member_id = ?").run(AT, plain);
	// Now an ordinary member without an account: a new Google account for the same person.
	assert.deepEqual(await to(plain, "P002"), { status: "member_linked" });
	assert.deepEqual(await to(plain), { status: "approved", memberId: plain });
	assert.equal((await signIn(db, "a")).memberId, plain);
	assert.ok((await signIn(db, "z")).error, "the old account no longer signs in");
	assert.equal(count(db, "member_players", "member_id = ? AND unlinked_at IS NULL", plain), 1);
});

test("a returning member's account is given this semester; one made inactive is not", async () => {
	const db = await setup();
	const id = await join(db, "z", "가나다", "P001");
	await db.run(removeEmail({ memberId: id, email: mail("z"), season: S, by: mid("h"), at: AT, writeId: wid() }));
	await db.run(setTerm({ memberId: id, season: S, status: "inactive", from: "active", by: mid("h"), at: AT, writeId: wid() }));
	const a = await ask(db, "a", "가나다");
	assert.deepEqual(await approveRequest(db, { requestId: a, memberId: id }, ctx()), { status: "inactive" });
	db.raw.prepare("UPDATE member_terms SET season = 'FA26' WHERE member_id = ?").run(id);
	assert.equal((await approveRequest(db, { requestId: a, memberId: id }, ctx())).status, "approved");
	assert.equal(count(db, "member_terms", "member_id = ? AND season = ? AND status = 'active'", id, S), 1);
});

test("an account once approved for the wrong person can be approved again as someone else; old sessions stay ended", async () => {
	const db = await setup();
	const wrong = await join(db, "a", "가나다", "P001");
	const s = await signIn(db, "a");
	await unlink(db, wrong);
	await db.run(removeEmail({ memberId: wrong, email: mail("a"), season: S, by: mid("h"), at: AT, writeId: wid() }));
	assert.equal(await readSession(db, s.raw, NOW), null);
	assert.equal((await signIn(db, "a", { authoritative: true })).error, "not_staff");
	const right = await join(db, "a", "라마바", "P002");
	assert.notEqual(right, wrong);
	assert.equal(await readSession(db, s.raw, NOW), null, "the session from before doesn't come back");
	for (const authoritative of [false, true]) assert.equal((await signIn(db, "a", { authoritative })).memberId, right);
	await join(db, "b", "가나다", "P001");
	// That address later belongs to another member: the old account can't follow it there.
	await db.run(removeEmail({ memberId: right, email: mail("a"), season: S, by: mid("h"), at: AT, writeId: wid() }));
	await db.run(createMember({ memberId: mid("other"), displayName: "Other", email: mail("a"), season: S, by: mid("h"), at: AT, writeId: wid() }));
	for (const authoritative of [false, true]) assert.ok((await signIn(db, "a", { authoritative })).error);
	assert.equal(count(db, "login_identities", "member_id = ?", mid("other")), 0);
});

test("links: one live link each way, staff included, taken back as shown and kept as history", async () => {
	const db = await setup();
	const id = await join(db, "a", "신입생");
	const pair = { memberId: id, playerId: "P001" };
	assert.deepEqual(await link(db, pair), { status: "linked" });
	const before = dump(db);
	assert.deepEqual(await linkPlayer(db, { ...pair, lastLink: 0 }, ctx()), { status: "linked" }, "the same request sent again");
	assert.deepEqual(await link(db, { memberId: id, playerId: "P002" }, ctx()), { status: "member_linked" });
	assert.deepEqual(await link(db, { memberId: mid("mm"), playerId: "P001" }, ctx()), { status: "player_linked" });
	assert.deepEqual(await link(db, { memberId: mid("mm"), playerId: "P999" }, ctx()), { status: "unknown_player" });
	assert.deepEqual(await link(db, { memberId: mid("none"), playerId: "P002" }, ctx()), { status: "not_found" });
	const linkId = db.raw.prepare("SELECT link_id FROM member_players").get().link_id;
	assert.deepEqual(await unlinkPlayer(db, { memberId: mid("mm"), linkId }, ctx()), { status: "not_linked" });
	for (const bad of [0, "1", null, 1.5]) assert.deepEqual(await unlinkPlayer(db, { memberId: id, linkId: bad }, ctx()), { status: "invalid" });
	assert.equal(dump(db), before);
	assert.throws(() => db.raw.prepare("INSERT INTO member_players (member_id, player_id, linked_at, linked_by, write_id) VALUES (?, 'P001', ?, 'x', 'w')").run(mid("mm"), AT), /UNIQUE/);
	assert.throws(() => db.raw.prepare("INSERT INTO member_players (member_id, player_id, linked_at, linked_by, write_id) VALUES (?, 'P1x2', ?, 'x', 'w')").run(mid("mm"), AT), /CHECK/);
	assert.deepEqual(await unlinkPlayer(db, { memberId: id, linkId }, ctx()), { status: "unlinked" });
	// The same pair linked again: an old tab still showing the first link undoes nothing.
	assert.deepEqual(await link(db, pair), { status: "linked" });
	assert.deepEqual(await unlinkPlayer(db, { memberId: id, linkId }, ctx()), { status: "not_linked" });
	assert.deepEqual(await unlink(db, id), { status: "unlinked" });
	assert.deepEqual(await link(db, { memberId: mid("mm"), playerId: "P001" }, ctx()), { status: "linked" });
	assert.equal(count(db, "member_players", "player_id = 'P001'"), 3);
	assert.equal(count(db, "op_guards"), 0);
});

const person = async (db, k, name) => {
	await db.run(createMember({ memberId: mid(k), displayName: name, email: mail(k), season: S, by: mid("h"), at: AT, writeId: wid() }));
	return mid(k);
};
const auto = (db, players = PLAYERS) => autoLinkPlayers(db, { players, now: NOW });
/** What the 회원 tab is told about a member without a player: "none", "ready" or what to look at. */
const why = async (db, memberId, players = PLAYERS) => {
	const m = (await readMembers(db, { seasons: [S], players, now: NOW })).members.find((x) => x.memberId === memberId);
	return m.link ? `linked ${m.link.playerId}${m.link.auto ? " auto" : ""}` : m.match ? m.match.why ?? "ready" : "none";
};

test("linked by name alone: staff and members whose name is exactly one current player's, whichever came first; written down, once", async () => {
	const db = await setup();
	const a = await person(db, "a", " 가나다 "), k = await person(db, "k", "Test Kim"), manager = await person(db, "m", "매니저");
	const early = await join(db, "e", "늦게온선수");
	assert.deepEqual([await why(db, a), await why(db, k), await why(db, manager), await why(db, early)], ["ready", "ready", "none", "none"]);
	assert.deepEqual((await auto(db)).sort((x, y) => x.playerId.localeCompare(y.playerId)), [{ memberId: a, playerId: "P001" }, { memberId: k, playerId: "P003" }]);
	assert.deepEqual([await why(db, a), await why(db, manager)], ["linked P001 auto", "none"]);
	const rows = db.raw.prepare("SELECT p.linked_by, l.actor, l.action, l.target_id = p.member_id AS same FROM member_players p JOIN audit_log l ON l.write_id = p.write_id JOIN write_claims c ON c.write_id = p.write_id").all();
	assert.deepEqual(rows.map((r) => ({ ...r })), Array(2).fill({ linked_by: "auto", actor: "auto", action: "player.link", same: 1 }));
	const before = dump(db);
	assert.deepEqual(await auto(db), []);
	assert.equal(dump(db), before, "nothing more to do: nothing written");
	// Approved first, entered as a player later.
	const later = [...PLAYERS, { playerId: "P007", name: "늦게온선수", status: "new" }];
	assert.deepEqual(await auto(db, later), [{ memberId: early, playerId: "P007" }]);
	assert.equal(count(db, "role_grants", "member_id IN (?, ?, ?)", a, k, early), 0, "a link gives no right");
	// Undone on the 회원 tab: it stays undone, for that member and that player.
	assert.deepEqual(await unlink(db, a), { status: "unlinked" });
	assert.deepEqual([await auto(db), await why(db, a)], [[], "unlinked_before"]);
	assert.deepEqual(await link(db, { memberId: a, playerId: "P001" }), { status: "linked" }, "the president still can");
	assert.equal(await why(db, a), "linked P001");
});

test("a request is not ready while a member, a past link, a corrected name or a namesake who left speaks against it", async () => {
	const db = await setup();
	await person(db, "a", "가나다");
	const b = await person(db, "b", "다른이");
	await link(db, { memberId: b, playerId: "P002" });
	await unlink(db, b);
	const players = [...PLAYERS.map((p) => ({ ...p, renamed: p.playerId === "P003" })), { playerId: "P010", name: "동명이", status: "active" }, { playerId: "P011", name: "동명이 ", status: "inactive" },
		{ playerId: "P012", name: "깨끗한이", status: "active" }];
	for (const [i, name] of ["가나다", "라마바", "Test Kim", "동명이", "깨끗한이", "다른이"].entries()) await ask(db, `q${i}`, name);
	const list = await listRequests(db, { players, now: NOW });
	assert.deepEqual(Object.fromEntries(list.map((r) => [r.name, r.flags.join()])), { 가나다: "same_member", 라마바: "unlinked_before", "Test Kim": "renamed", 동명이: "several_players", 깨끗한이: "", 다른이: "no_player,same_member" });
	const results = await approveRequests(db, list.map((r) => ({ requestId: r.requestId, playerId: r.playerId })), ctx({ players }));
	assert.deepEqual(results.map((r) => r.status), list.map((r) => (r.name === "깨끗한이" ? "approved" : "needs_look")));
});

test("not by itself: anything that leaves a doubt is left for the president, with the reason", async () => {
	const db = await setup();
	const cases = [["several", "같은이"], ["left", "떠난이"], ["similar", "가 나 다"], ["similar", "라마바 (Lee)"], ["similar", "kim TEST"], ["none", "가나"], ["none", "Kim"]];
	const ids = [];
	for (const [i, [, name]] of cases.entries()) ids.push(await person(db, `c${i}`, name));
	assert.deepEqual(await auto(db), []);
	for (const [i, [want, name]] of cases.entries()) assert.equal(await why(db, ids[i]), want, name);

	// Two members with the name; one of them linked by hand; then one gone for good.
	const one = await person(db, "s1", "가나다"), two = await person(db, "s2", "가나다");
	assert.deepEqual([await auto(db), await why(db, one), await why(db, two)], [[], "same_member", "same_member"]);
	assert.deepEqual(await link(db, { memberId: one, playerId: "P001" }), { status: "linked" });
	assert.deepEqual([await auto(db), await why(db, two)], [[], "player_linked"]);
	assert.equal(await why(db, ids[2]), "none", "a near name is no hint once that player is someone's");

	// Someone else asking to join under the name.
	const three = await person(db, "r1", "라마바"), request = await ask(db, "r2", "라마바");
	assert.deepEqual([await auto(db), await why(db, three)], [[], "same_request"]);
	await rejectRequest(db, { requestId: request }, ctx());
	assert.deepEqual(await auto(db), [{ memberId: three, playerId: "P002" }]);
	// The link of another member taken back: whose that player is stays the president's call.
	await unlink(db, three);
	const four = await person(db, "r4", "새사람");
	await link(db, { memberId: four, playerId: "P002" });
	await unlink(db, four);
	assert.deepEqual([await auto(db), await why(db, four), await why(db, three)], [[], "none", "unlinked_before"]);

	// A player whose name the league staff corrected: they may do that, but not decide who a member is.
	const five = await person(db, "x5", "Test Kim"), renamed = PLAYERS.map((p) => ({ ...p, renamed: p.playerId === "P003" }));
	assert.deepEqual([await auto(db, renamed), await why(db, five, renamed)], [[], "renamed"]);
	assert.deepEqual(await auto(db), [{ memberId: five, playerId: "P003" }]);
});

test("a request that ran out stops nobody, though it is still in the table", async () => {
	const db = await setup();
	const a = await person(db, "a", "가나다");
	await ask(db, "z", "가나다", { now: NOW - (REQUEST_DAYS + 1) * DAY });
	assert.equal(count(db, "join_requests"), 1);
	assert.deepEqual(await auto(db), [{ memberId: a, playerId: "P001" }]);
});

test("after an older copy is put back, nobody in it is linked by name alone; people let in later are", async () => {
	const db = await setup();
	const old = await person(db, "a", "가나다"), linked = await person(db, "k", "Test Kim"), byHand = await person(db, "m", "손으로");
	assert.equal((await auto(db, PLAYERS.filter((p) => p.playerId === "P003"))).length, 1);
	await link(db, { memberId: byHand, playerId: "P005" });
	const lists = await exportLists(db), at = "2027-01-19T00:00:00.000Z";
	assert.deepEqual((await checkRestored(db, lists)).problems, ["copyNotMarked"]);
	const files = renderSqlFiles(lists, { by: mid("h"), at, newWriteId: wid });
	assert.equal(files.length, 1);
	db.raw.exec(files[0].sql);
	// A link made by name alone comes back unlinked (it may have been undone since), one the president made stays.
	assert.deepEqual([await why(db, linked), await why(db, byHand)], ["restored", "linked P005"]);
	assert.equal(count(db, "audit_log l JOIN member_players p ON p.write_id = l.write_id", "l.action = 'player.unlink' AND p.unlinked_by = l.actor AND l.actor = ?", mid("h")), 1);
	assert.deepEqual((await checkRestored(db, lists)).problems, []);
	const once = dump(db);
	db.raw.exec(files[0].sql); // run twice
	db.raw.exec(renderSqlFiles(lists, { by: mid("h"), at, newWriteId: wid })[0].sql); // and made again
	assert.equal(dump(db), once);
	assert.equal(count(db, "audit_log", "action = 'restore.done' AND actor = ?", mid("h")), 1);
	const later = await person(db, "b", "라마바");
	assert.deepEqual(await auto(db), [{ memberId: later, playerId: "P002" }]);
	assert.equal(await why(db, old), "restored");
	assert.deepEqual((await checkRestored(db, lists)).problems, ["copyNotMarked"], "an earlier mark doesn't cover someone let in since");
	assert.deepEqual(await link(db, { memberId: old, playerId: "P001" }), { status: "linked" });
	await reapplyLists(db, lists, { by: mid("h"), at, newWriteId: wid });
	assert.equal(count(db, "audit_log", "action = 'restore.done'"), 2, "someone was let in since: marked again");
	assert.deepEqual([await why(db, old), await why(db, later)], ["linked P001", "restored"]);
});

test("approved without the player the name matched: never linked by itself; with no such player yet, later", async () => {
	const db = await setup();
	const no = await join(db, "a", "가나다"), later = await join(db, "b", "떠난이"), other = await join(db, "c", "신입");
	assert.equal(count(db, "audit_log", "action = 'player.decline'"), 1);
	assert.equal(count(db, "audit_log", "action = 'player.decline' AND target_id = ? AND actor = ?", no, mid("h")), 1);
	assert.deepEqual([await auto(db), await why(db, no), await why(db, later), await why(db, other)], [[], "declined", "left", "none"]);
	const back = PLAYERS.map((p) => (p.playerId === "P004" ? { ...p, status: "active" } : p));
	assert.deepEqual(await auto(db, back), [{ memberId: later, playerId: "P004" }], "that player came back");
	// What the screen said counts, also when the league list changed since: "never by itself" stays so.
	const said = await approveRequest(db, { requestId: await ask(db, "f", "다시온이"), playerId: null, noLink: true }, ctx());
	const now = [...PLAYERS, { playerId: "P009", name: "다시온이", status: "active" }];
	assert.deepEqual([await auto(db, now), await why(db, said.memberId, now)], [[], "declined"]);
	for (const bad of [{ noLink: "yes" }, { noLink: true, playerId: "P002" }]) assert.equal((await approveRequest(db, { requestId: await ask(db, `g${count(db, "join_requests")}`, "라마바"), ...bad }, ctx())).status, "invalid");
	db.raw.exec("DELETE FROM join_requests");
	// An account given to a member who has none: the same, unless they have a player already.
	await db.run(setTerm({ memberId: await person(db, "k1", "라마바"), season: S, status: "active", from: null, by: mid("h"), at: AT, writeId: wid() })).catch(() => {});
	db.raw.prepare("DELETE FROM member_emails WHERE member_id = ?").run(mid("k1"));
	assert.equal((await approveRequest(db, { requestId: await ask(db, "k2", "라마바"), memberId: mid("k1") }, ctx())).status, "approved");
	assert.equal(await why(db, mid("k1")), "declined");
	// Several at once with no player of the name is "later", never a refusal.
	const r = await ask(db, "d", "다음선수");
	const [{ memberId }] = await approveRequests(db, [{ requestId: r, playerId: null }], ctx());
	assert.deepEqual(await auto(db, [...PLAYERS, { playerId: "P008", name: "다음선수", status: "active" }]), [{ memberId, playerId: "P008" }]);
});

/** Every row that holds `text` anywhere, by table: an old name must be in none. */
const holding = (db, text) => JSON.parse(dump(db)).filter(([, list]) => JSON.stringify(list).includes(text)).map(([t]) => t);

test("a waiting request's name corrected: the list looks at the new name, and that is the name approved", async () => {
	const db = await setup();
	const requestId = await ask(db, "a", "가나댜"), other = await ask(db, "b", "라마바");
	const seen = async () => Object.fromEntries((await listRequests(db, { players: PLAYERS, now: NOW })).map((r) => [r.name, [r.playerId, r.flags.join()]]));
	assert.deepEqual(await seen(), { 가나댜: [null, "no_player"], 라마바: ["P002", ""] });
	const logged = count(db, "audit_log");
	assert.deepEqual(await renameRequest(db, { requestId, name: "  가나다".normalize("NFD"), from: "가나댜" }, ctx()), { status: "saved" });
	assert.deepEqual(await seen(), { 가나다: ["P001", ""], 라마바: ["P002", ""] });
	assert.deepEqual({ ...db.raw.prepare("SELECT actor, action, target_type, target_id FROM audit_log ORDER BY audit_id DESC LIMIT 1").get() }, { actor: mid("h"), action: "join.rename", target_type: "join_request", target_id: requestId });
	assert.deepEqual([holding(db, "가나댜"), holding(db, "가나다")], [[], ["join_requests"]], "neither name is in the log");
	// Sent again: the same answer, nothing more written.
	const once = dump(db);
	assert.deepEqual(await renameRequest(db, { requestId, name: "가나다", from: "가나댜" }, ctx()), { status: "saved" });
	assert.equal(dump(db), once);
	// A screen still showing the old name approves nothing, on its own or in a list.
	assert.deepEqual(await approveRequest(db, { requestId, name: "가나댜", playerId: null }, ctx()), { status: "stale" });
	assert.deepEqual(await approveRequests(db, [{ requestId, name: "가나댜", playerId: "P001" }], ctx()), [{ requestId, status: "stale" }]);
	assert.equal(dump(db), once);
	// The same name as another request's, a member's or several players': said at once.
	await renameRequest(db, { requestId, name: "라마바", from: "가나다" }, ctx());
	assert.deepEqual((await listRequests(db, { players: PLAYERS, now: NOW })).map((r) => r.flags.join()), ["same_name", "same_name"]);
	await renameRequest(db, { requestId: other, name: "Test mm", from: "라마바" }, ctx());
	await renameRequest(db, { requestId, name: "같은이", from: "라마바" }, ctx());
	assert.deepEqual(await seen(), { 같은이: [null, "several_players"], "Test mm": [null, "no_player,same_member"] });
	await renameRequest(db, { requestId, name: "가나다", from: "같은이" }, ctx());
	const [done] = await approveRequests(db, [{ requestId, name: "가나다", playerId: "P001" }], ctx());
	assert.equal(done.status, "approved");
	assert.equal(db.raw.prepare("SELECT display_name FROM members WHERE member_id = ?").get(done.memberId).display_name, "가나다");
	assert.deepEqual(await renameRequest(db, { requestId, name: "다른이", from: "가나다" }, ctx()), { status: "gone" }, "settled by now");
	assert.equal(count(db, "audit_log", "action = 'join.rename'"), 5);
	assert.equal(count(db, "audit_log"), logged + 5 + 3, "besides those: the member, the link and the approval");
	assert.ok((await signIn(db, "a")).ok, "the account is the one that asked");
});

test("a member's name corrected: looked at again by the same rules, and nothing but the name changes", async () => {
	const db = await setup();
	const rest = () => JSON.stringify(JSON.parse(dump(db)).filter(([t]) => !["members", "audit_log", "write_claims"].includes(t)));
	// A typo on approval: no player has the name; corrected, the link is made by itself.
	const a = await join(db, "a", "가나댜");
	assert.deepEqual([await auto(db), await why(db, a)], [[], "none"]);
	const before = rest(), others = db.raw.prepare("SELECT * FROM members WHERE member_id <> ? ORDER BY member_id");
	const same = JSON.stringify(others.all(a));
	assert.deepEqual(await renameMember(db, { memberId: a, name: " 가나다 ", from: "가나댜" }, ctx()), { status: "saved" });
	assert.equal(rest(), before);
	assert.equal(JSON.stringify(others.all(a)), same);
	assert.deepEqual({ ...db.raw.prepare("SELECT l.actor, l.action, l.target_type, l.target_id, m.display_name FROM audit_log l JOIN members m ON m.write_id = l.write_id ORDER BY l.audit_id DESC LIMIT 1").get() },
		{ actor: mid("h"), action: "member.rename", target_type: "member", target_id: a, display_name: "가나다" });
	assert.deepEqual([holding(db, "가나댜"), holding(db, "가나다")], [[], ["members"]], "neither name is in the log");
	assert.equal(await why(db, a), "ready");
	assert.deepEqual(await auto(db), [{ memberId: a, playerId: "P001" }]);

	// Linked already: the player and the link stay, whatever the name is now, someone else's included.
	const linked = () => JSON.stringify(db.raw.prepare("SELECT * FROM member_players").all()), links = linked();
	for (const [name, from] of [["라마바", "가나다"], ["Test Kim", "라마바"]]) {
		assert.deepEqual(await renameMember(db, { memberId: a, name, from }, ctx()), { status: "saved" });
		assert.deepEqual([await auto(db), await why(db, a), linked()], [[], "linked P001 auto", links]);
	}
	// Every doubt still holds: the same name twice, a decision not to link, a link taken back.
	const b = await join(db, "b", "비슷한이");
	await renameMember(db, { memberId: b, name: "Test Kim", from: "비슷한이" }, ctx());
	assert.deepEqual([await auto(db), await why(db, b)], [[], "same_member"]);
	await renameMember(db, { memberId: a, name: "가나다", from: "Test Kim" }, ctx());
	assert.deepEqual(await auto(db), [{ memberId: b, playerId: "P003" }]);
	await unlink(db, b);
	await renameMember(db, { memberId: b, name: "라마바", from: "Test Kim" }, ctx());
	assert.deepEqual([await auto(db), await why(db, b)], [[], "unlinked_before"]);
	const c = await join(db, "c", "라마바");
	await renameMember(db, { memberId: b, name: "비슷한이", from: "라마바" }, ctx());
	assert.deepEqual([await auto(db), await why(db, c)], [[], "declined"]);
	// Staff too, the president's own name included; roles stay.
	const grants = JSON.stringify(db.raw.prepare("SELECT * FROM role_grants").all());
	for (const k of ["mm", "h"]) assert.deepEqual(await renameMember(db, { memberId: mid(k), name: `새이름 ${k}`, from: `Test ${k}` }, ctx()), { status: "saved" });
	assert.equal(JSON.stringify(db.raw.prepare("SELECT * FROM role_grants").all()), grants);
	assert.ok(decide(await loadActorById(rows(db), mid("h"), S), "members.join.manage").allow);
});

test("a name is corrected only as the screen showed it, only by a usable president, and a removed person gets none", async () => {
	const db = await setup();
	const member = await join(db, "a", "가나다", "P001"), requestId = await ask(db, "b", "라마바");
	const both = [["member", (o, c = ctx()) => renameMember(db, { memberId: member, name: "새이름", from: "가나다", ...o }, c)], ["request", (o, c = ctx()) => renameRequest(db, { requestId, name: "새이름", from: "라마바", ...o }, c)]];
	const before = dump(db);
	for (const [what, rename] of both) {
		for (const name of ["", "  ", "가".repeat(51), "a\u200bb", null, 7]) assert.deepEqual(await rename({ name }), { status: "invalid_name" }, `${what} ${name}`);
		for (const bad of [{ from: undefined }, { from: 3 }, { memberId: "x", requestId: "x" }]) assert.deepEqual(await rename(bad), { status: "invalid" }, what);
		assert.deepEqual(await rename({ from: "다른이" }), { status: "stale" }, what);
		for (const k of ["v", "mm"]) assert.deepEqual(await rename({}, ctx({ actor: { memberId: mid(k) }, actorEmail: mail(k) })), { status: "stale" }, `${what} by ${k}`);
		assert.deepEqual(await rename({}, ctx({ actorEmail: "other@example.test" })), { status: "stale" }, what);
	}
	assert.deepEqual(await renameMember(db, { memberId: mid("nobody"), name: "새이름", from: "가나다" }, ctx()), { status: "not_found" });
	assert.deepEqual(await renameRequest(db, { requestId: "0".repeat(32), name: "새이름", from: "가나다" }, ctx()), { status: "gone" });
	assert.equal(dump(db), before, "nothing written");

	// Something changes between the look and the batch: nothing is written over it.
	for (const [what, change, rename, then] of [
		["corrected elsewhere", () => both[0][1]({ name: "먼저" }), both[0][1], "stale"],
		["corrected to the same name elsewhere", () => both[0][1]({ name: "새이름", from: "먼저" }), () => both[0][1]({ from: "먼저" }), "saved"],
		["the request corrected elsewhere", () => both[1][1]({ name: "먼저" }), both[1][1], "stale"],
		["the request refused", () => rejectRequest(db, { requestId }, ctx()), () => both[1][1]({ from: "먼저" }), "gone"],
		["removed for good", () => db.run(purgeMember({ memberId: member, season: S, reasonCode: "request", by: mid("h"), at: AT, writeId: wid() })), () => both[0][1]({ name: "되살림", from: "새이름" }), "not_found"],
	]) {
		let state;
		db.before = async () => { await change(); state = dump(db); };
		assert.deepEqual(await rename({}), { status: then }, what);
		assert.equal(dump(db), state, `${what}: nothing written`);
	}
	assert.deepEqual(await renameMember(db, { memberId: member, name: "되살림", from: "새이름" }, ctx()), { status: "not_found" });
	assert.equal(db.raw.prepare("SELECT display_name FROM members WHERE member_id = ?").get(member).display_name, null);

	// The other way round: a name corrected while it is being approved, or linked by name.
	const r = await ask(db, "c", "라마바");
	db.before = () => renameRequest(db, { requestId: r, name: "Test Kim", from: "라마바" }, ctx());
	assert.deepEqual(await approveRequest(db, { requestId: r, playerId: "P002" }, ctx()), { status: "stale" });
	assert.equal(count(db, "member_players"), 0);
	const d = await person(db, "d", "가나다");
	db.before = () => renameMember(db, { memberId: d, name: "다른이", from: "가나다" }, ctx());
	assert.deepEqual([await auto(db), await why(db, d)], [[], "none"]);
	// An older screen still offers the player of the old name: that link isn't made, before or during the batch.
	assert.deepEqual(await link(db, { memberId: d, name: "가나다", playerId: "P001" }), { status: "stale" });
	db.before = () => renameMember(db, { memberId: d, name: "가나다", from: "다른이" }, ctx());
	assert.deepEqual(await link(db, { memberId: d, name: "다른이", playerId: "P002" }), { status: "stale" });
	assert.equal(count(db, "member_players"), 0);
	assert.deepEqual(await link(db, { memberId: d, name: 3, playerId: "P002" }), { status: "invalid" });
	await renameMember(db, { memberId: d, name: "다른이", from: "가나다" }, ctx());
	assert.deepEqual(await link(db, { memberId: d, name: "다른이", playerId: "P002" }), { status: "linked" }, "by hand, whatever the names");
	const now = dump(db);
	assert.deepEqual(await link(db, { memberId: d, name: "가나다", playerId: "P002" }), { status: "stale" }, "the same link, but a screen with the old name isn't told it was its doing");
	assert.deepEqual(await link(db, { memberId: d, name: "다른이", playerId: "P002" }), { status: "linked" });
	assert.equal(dump(db), now);
	db.raw.prepare("INSERT INTO recovery_state (id, initialized_at, operator_member, needs_recovery_since) VALUES (1, ?, ?, ?)").run(AT, mid("v"), AT);
	assert.deepEqual(await renameMember(db, { memberId: d, name: "가나다", from: "다른이" }, ctx()), { status: "stale" });
	assert.equal(count(db, "op_guards"), 0);
});

test("something changes between the look and the batch: no link by name is written, and the next run looks again", async () => {
	for (const [name, change, then] of [
		["another member with the name", (db) => person(db, "z", "가나다"), "same_member"],
		["a request with the name", (db) => ask(db, "z", "가나다"), "same_request"],
		["the president linked and undid it", async (db) => { await link(db, { memberId: mid("a"), playerId: "P001" }); await unlink(db, mid("a")); }, "unlinked_before"],
		["linked by the president", (db) => link(db, { memberId: mid("a"), playerId: "P002" }), "linked P002"],
		["the player given to someone else", (db) => link(db, { memberId: mid("mm"), playerId: "P001" }), "player_linked"],
		["the same run twice at once", (db) => auto(db), "linked P001 auto"],
	]) {
		const db = await setup();
		await person(db, "a", "가나다");
		let state;
		db.before = async () => { await change(db); state = dump(db); };
		assert.deepEqual(await auto(db), [], name);
		assert.equal(dump(db), state, `${name}: nothing written`);
		assert.deepEqual(await auto(db), [], name);
		assert.equal(await why(db, mid("a")), then, name);
	}
	// Removed for good in between, and while recovery is needed.
	const db = await setup();
	await person(db, "a", "가나다");
	db.before = () => db.run(purgeMember({ memberId: mid("a"), season: S, reasonCode: "request", by: mid("h"), at: AT, writeId: wid() }));
	assert.deepEqual(await auto(db), []);
	assert.equal(count(db, "member_players"), 0);
	await person(db, "b", "라마바");
	db.raw.prepare("INSERT INTO recovery_state (id, initialized_at, operator_member, needs_recovery_since) VALUES (1, ?, ?, ?)").run(AT, mid("v"), AT);
	assert.deepEqual(await auto(db), []);
	assert.equal(count(db, "member_players"), 0);
});

test("when it runs: a staff registration, the 회원 tab and every hour; registering never waits for the league database", async () => {
	const db = await setup();
	const league = new DatabaseSync(":memory:");
	league.exec(LEAGUE_TABLES);
	const enter = (p) => league.prepare("INSERT INTO players VALUES (?, ?, ?)").run(p.playerId, p.name, p.status);
	PLAYERS.forEach(enter);
	const env = { MEMBERS_DB: db, LEAGUE_DB: wrap(league), KICKS_CURRENT_SEASON: S };
	const call = async (path, body, { as = "h", e = env } = {}) => {
		const r = await handleMembersAdmin(new Request(`https://kicksuiuc.com/api/members/admin/${path}`, body && { method: "POST", body: JSON.stringify(body),
			headers: { Origin: "https://kicksuiuc.com", "Content-Type": "application/json", "X-Kicks-Members-Admin": "1" } }), e, { signedInEmail: () => mail(as) });
		return [r.status, await r.json()];
	};
	const register = (n, name) => ({ opId: String(n).repeat(32), kind: "register", season: S, name, email: mail(`staff${n}`), roles: ["CL"], tasks: [], reason: "new_staff", identityChecked: true });
	const before = dump(db);
	assert.equal((await call("op", register(1, "가나다"), { as: "v" }))[0], 403);
	assert.equal((await call("members", undefined, { as: "v" }))[0], 403);
	assert.equal(dump(db), before);
	const [status, done] = await call("op", register(1, "가나다"));
	assert.deepEqual([status, done.result, done.player], [200, "applied", "가나다"]);
	assert.equal(await why(db, done.memberId), "linked P001 auto");
	const [, again] = await call("op", register(1, "가나다"));
	assert.deepEqual([again.result, again.player], ["done_before", "가나다"], "sent again: the link there is");
	assert.equal((await call("op", register(2, "매니저")))[1].player, null, "not a player");
	// The league database away: registered all the same, linked when the tab opens.
	const away = { ...env, LEAGUE_DB: { prepare() { throw new Error("down"); } } };
	const [ok, late] = await call("op", register(3, "라마바"), { e: away });
	assert.deepEqual([ok, late.result, late.player], [200, "applied", null]);
	assert.equal((await call("op", register(4, "Test Lee"), { e: { ...env, LEAGUE_DB: undefined } }))[1].result, "applied");
	assert.equal(await why(db, late.memberId), "ready");
	const [, screen] = await call("members");
	assert.deepEqual(screen.members.find((m) => m.memberId === late.memberId).link, { linkId: 2, playerId: "P002", name: "라마바", auto: true });
	// A corrected name in the league records is seen.
	league.prepare("INSERT INTO change_log VALUES ('players', 'P003')").run();
	const [, typo] = await call("op", register(5, "Test Kim"));
	assert.deepEqual([typo.player, await why(db, typo.memberId, await leaguePlayers(env.LEAGUE_DB))], [null, "renamed"]);
	// Entered as a player later: the hourly run.
	enter({ playerId: "P009", name: "매니저", status: "new" });
	await worker.scheduled({ cron: "7 * * * *" }, env);
	assert.equal(count(db, "member_players", "player_id = 'P009' AND linked_by = 'auto' AND unlinked_at IS NULL"), 1);
	await assert.rejects(worker.scheduled({}, away), /down/, "a run that fails is seen as failed");
	assert.match(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"), /"triggers": \{ "crons": \["7 \* \* \* \*"\] \}/);
});

test("purge removes the links, history included, and anything still waiting; also after a restore", async () => {
	const purge = (id) => purgeMember({ memberId: id, reasonCode: "request", season: S, by: mid("h"), at: AT, writeId: wid() });
	/** A member with a link, an old link, and a request under their address from another account. */
	const person = async (db) => {
		const id = await join(db, "a", "가나다", "P001");
		await unlink(db, id);
		await link(db, { memberId: id, playerId: "P002" }, ctx());
		await ask(db, "a2", "가나다", { email: mail("a") });
		await ask(db, "b", "Test Kim");
		await startJoin(db, { sub: "sub-c", email: mail("c"), season: S, now: NOW });
		db.raw.prepare("INSERT INTO rsvp (member_id, league_id, week, answer, answered_at) VALUES (?, 'SP27-L1', 1, 'yes', ?)").run(id, AT);
		db.raw.prepare("INSERT INTO member_characters (member_id, face, skin, hair, eye, brow, glasses, updated_at) VALUES (?, '05', '3', 'short', 'default', 'default', 'none', ?)").run(id, AT);
		db.raw.prepare("INSERT INTO member_originals (member_id, drawing, updated_at) VALUES (?, '1', ?)").run(id, AT);
		db.raw.prepare("INSERT INTO member_managers (member_id, face, hair, eye, brow, mouth, headband, shirt, updated_at) VALUES (?, 'oval', 'bun', 'cat', 'arch', 'big', 'daisy', 'white', ?)").run(id, AT);
		return id;
	};
	const gone = (db, id, restored = false) => {
		assert.equal(count(db, "member_players", "member_id = ?", id) + count(db, "login_identities", "member_id = ?", id), 0);
		assert.equal(count(db, "rsvp", "member_id = ?", id), 0, "their answers go too");
		assert.equal(count(db, "member_characters", "member_id = ?", id), 0, "their character goes too");
		assert.equal(count(db, "member_originals", "member_id = ?", id), 0, "and what they had on their original");
		assert.equal(count(db, "member_managers", "member_id = ?", id), 0, "and their manager");
		assert.deepEqual(db.raw.prepare("SELECT name FROM join_requests").all().map((r) => r.name), restored ? [] : ["Test Kim"],
			"others keep theirs, but after a restore nothing waits: it may have been refused since");
		assert.deepEqual(db.raw.prepare("PRAGMA foreign_key_check").all(), []);
	};
	const live = await setup(), id = await person(live);
	await live.run(purge(id));
	gone(live, id);
	const entry = { subject_type: "member", subject_id: id, reason_code: "request", done_at: AT, done_by: mid("h") };
	const lists = await exportLists(live);

	// An older copy that still has the person, the same member id.
	const older = async () => {
		const db = await setup(), was = await person(db);
		db.raw.exec("PRAGMA foreign_keys = OFF");
		for (const t of ["members", "member_emails", "member_terms", "member_players", "login_identities", "rsvp", "member_characters", "member_originals", "member_managers"]) db.raw.prepare(`UPDATE ${t} SET member_id = ? WHERE member_id = ?`).run(id, was);
		db.raw.exec("PRAGMA foreign_keys = ON");
		return db;
	};
	const copy = await older();
	for (const p of ["memberPlayersLeft", "memberRsvpLeft", "memberCharactersLeft", "memberOriginalsLeft", "memberManagersLeft", "joinRowsLeft"]) assert.ok((await checkRestored(copy, lists)).problems.includes(p), p);
	await reapplyLists(copy, lists, { by: mid("h"), newWriteId: wid });
	gone(copy, id, true);
	assert.equal(count(copy, "join_tickets"), 0);
	assert.deepEqual((await checkRestored(copy, lists)).problems, []);
	const other = await older();
	await other.run(reapplyEntry(entry, { by: mid("h"), at: AT, writeId: wid() }));
	gone(other, id);
	// The same through the SQL files, run one statement after another as wrangler would.
	const byFile = await older();
	const made = renderSqlFiles(lists, { by: mid("h"), at: AT, newWriteId: wid });
	assert.match(made.at(-1).name, /-4-joins-clear\.sql$/);
	for (const f of made) byFile.raw.exec(f.sql);
	gone(byFile, id, true);
	assert.deepEqual((await checkRestored(byFile, lists)).problems, []);
	// Rows left behind of someone the copy already has as purged: no trigger fires for them, the statements remove them.
	const left = async () => {
		const db = await older();
		await db.run(purge(id));
		db.raw.prepare("INSERT INTO rsvp (member_id, league_id, week, answer, answered_at) VALUES (?, 'SP27-L1', 1, 'yes', ?)").run(id, AT);
		db.raw.prepare("INSERT INTO member_characters (member_id, face, skin, hair, eye, brow, glasses, updated_at) VALUES (?, '05', '3', 'short', 'default', 'default', 'none', ?)").run(id, AT);
		db.raw.prepare("INSERT INTO member_originals (member_id, drawing, updated_at) VALUES (?, '1', ?)").run(id, AT);
		db.raw.prepare("INSERT INTO member_managers (member_id, face, hair, eye, brow, mouth, headband, shirt, updated_at) VALUES (?, 'oval', 'bun', 'cat', 'arch', 'big', 'daisy', 'white', ?)").run(id, AT);
		return db;
	};
	const direct = await left(), files = await left();
	await reapplyLists(direct, lists, { by: mid("h"), newWriteId: wid });
	for (const f of renderSqlFiles(lists, { by: mid("h"), at: AT, newWriteId: wid })) files.raw.exec(f.sql);
	for (const db of [direct, files]) gone(db, id, true);
});

// ---- Step 2: the president's 회원 tab ----

const NEXT = "FA27";
const termOf = (db, memberId, season) => db.raw.prepare("SELECT status FROM member_terms WHERE member_id = ? AND season = ?").get(memberId, season)?.status ?? null;

test("members list: terms per semester, the live link with its id, staff marked; the staff tab knows who was ever staff", async () => {
	const db = await setup();
	const a = await join(db, "a", "가나다", "P001");
	const b = await join(db, "b", "신입");
	const { members: list } = await readMembers(db, { seasons: [S, NEXT], players: PLAYERS });
	const of = (id) => list.find((m) => m.memberId === id);
	for (const m of list) for (const x of Object.values(m.seasons)) { assert.equal(x.rev === null, x.term === null); delete x.rev; }
	assert.deepEqual(of(a).seasons, { [S]: { term: "active", staff: false }, [NEXT]: { term: null, staff: false } });
	assert.equal(of(a).link.name, "가나다");
	assert.equal((await unlinkPlayer(db, { linkId: of(a).link.linkId, memberId: a }, ctx())).status, "unlinked");
	assert.equal(of(b).link, null);
	assert.deepEqual(of(mid("mm")).seasons[S], { term: "active", staff: true });
	const staff = Object.fromEntries((await readStaff(db, S)).people.map((p) => [p.memberId, p.staff]));
	assert.deepEqual([staff[a], staff[b], staff[mid("h")], staff[mid("mm")]], [false, false, true, true]);
	db.raw.prepare("UPDATE role_grants SET revoked_at = ?, revoked_by = 'x' WHERE member_id = ?").run(AT, mid("mm"));
	assert.equal((await readStaff(db, S)).people.find((p) => p.memberId === mid("mm")).staff, true, "kept on the staff tab once the role is gone");
	await db.run(purgeMember({ memberId: b, reasonCode: "request", season: S, by: mid("h"), at: AT, writeId: wid() }));
	assert.equal((await readMembers(db, { seasons: [S], players: PLAYERS })).members.some((m) => m.memberId === b), false);
});

test("activity for a semester: several at once, a repeat writes nothing more, never over staff or a newer state", async () => {
	const db = await setup();
	const a = await join(db, "a", "가나다", "P001"), b = await join(db, "b", "신입");
	const set = (items, c = ctx(), season = NEXT) => setTerms(db, { season, items }, c);
	const rev = (memberId, season = NEXT) => db.raw.prepare("SELECT write_id FROM member_terms WHERE member_id = ? AND season = ?").get(memberId, season)?.write_id ?? null;
	const on = (memberId) => ({ memberId, rev: null, to: "active" });
	assert.deepEqual((await set([on(a), on(b), on("M_NOBODY0000000000")])).map((r) => r.status), ["saved", "saved", "not_found"]);
	assert.equal(termOf(db, a, NEXT), "active");
	assert.equal(count(db, "audit_log", "action = 'term.active' AND target_id = ?", a), 1);
	const before = dump(db);
	assert.deepEqual((await set([on(a), on(b)])).map((r) => r.status), ["saved", "saved"]);
	assert.equal(dump(db), before, "a repeat changes nothing");
	const old = rev(a);
	assert.deepEqual(await set([{ memberId: a, rev: old, to: "inactive" }]), [{ memberId: a, status: "saved" }]);
	assert.deepEqual(await set([on(a)]), [{ memberId: a, status: "stale" }], "an old screen doesn't undo it");
	assert.deepEqual(await set([{ memberId: a, rev: rev(a), to: "active" }]), [{ memberId: a, status: "saved" }]);
	assert.deepEqual(await set([{ memberId: a, rev: old, to: "inactive" }]), [{ memberId: a, status: "stale" }], "nor one from before it went there and back");
	for (const k of ["h", "mm"]) assert.deepEqual(await set([{ memberId: mid(k), rev: rev(mid(k), S), to: "inactive" }], ctx(), S), [{ memberId: mid(k), status: "has_role" }]);
	assert.equal(termOf(db, mid("h"), S), "active");

	// A role given between the look and the batch stops it; so does the president losing theirs.
	db.before = () => { db.raw.prepare("INSERT INTO role_grants (member_id, season, role, granted_at, granted_by, write_id) VALUES (?, ?, 'MM', ?, 'x', ?)").run(b, NEXT, AT, wid()); };
	const off = [{ memberId: b, rev: rev(b), to: "inactive" }];
	assert.deepEqual(await set(off), [{ memberId: b, status: "stale" }]);
	assert.equal(termOf(db, b, NEXT), "active");
	const c = await join(db, "c", "셋째");
	db.before = () => { db.raw.prepare("UPDATE role_grants SET revoked_at = ?, revoked_by = 'x' WHERE member_id = ?").run(AT, mid("h")); };
	assert.deepEqual(await set([on(c)]), [{ memberId: c, status: "stale" }]);
	assert.equal(termOf(db, c, NEXT), null);
	assert.equal(count(db, "op_guards"), 0);
	for (const bad of [[], null, [on(a), on(a)], [{ memberId: a, rev: null, to: "gone" }], [{ memberId: a, to: "active" }], [{ memberId: "x", rev: null, to: "active" }],
		Array.from({ length: BULK_MAX + 1 }, (_, i) => on(mid(`z${i}`)))]) assert.equal(await set(bad), null);
});

test("an old screen's link is refused once either side was linked since, even if taken back again", async () => {
	const db = await setup();
	const a = await join(db, "a", "신입"), b = await join(db, "b", "둘째");
	const { lastLink } = await readMembers(db, { seasons: [S], players: PLAYERS });
	assert.equal((await link(db, { memberId: a, playerId: "P001" })).status, "linked");
	assert.equal((await unlink(db, a)).status, "unlinked");
	for (const o of [{ memberId: a, playerId: "P001" }, { memberId: a, playerId: "P002" }, { memberId: b, playerId: "P001" }]) {
		assert.equal((await linkPlayer(db, { ...o, lastLink }, ctx())).status, "stale");
	}
	assert.equal((await linkPlayer(db, { memberId: b, playerId: "P002", lastLink }, ctx())).status, "linked", "others are not held up");
	assert.equal((await linkPlayer(db, { memberId: a, playerId: "P001" }, ctx())).status, "invalid");
	assert.equal(count(db, "member_players", "unlinked_at IS NULL"), 1);
});

test("a full part stays under D1's 50 queries a request, even when every batch fails", async () => {
	const db = await setup();
	const items = [];
	for (let i = 0; i < BULK_MAX; i++) items.push({ requestId: await ask(db, `q${i}`, `이름${i}`, { now: Date.now() }), playerId: null });
	let queries = 0;
	const counted = (d, fail) => ({
		prepare: (sql) => { const wrapS = (s) => ({ bind: (...p) => wrapS(s.bind(...p)), first: () => { queries++; return s.first(); }, all: () => { queries++; return s.all(); }, s }); return wrapS(d.prepare(sql)); },
		batch: (l) => { queries++; return fail && l.length > 5 ? Promise.reject(new Error("CHECK constraint failed: ok = 1")) : d.batch(l.map((x) => x.s)); },
	});
	const league = new DatabaseSync(":memory:");
	league.exec(LEAGUE_TABLES);
	for (const fail of [true, false]) {
		queries = 0;
		const env = { MEMBERS_DB: counted(db, fail), LEAGUE_DB: counted(wrap(league)), KICKS_CURRENT_SEASON: S };
		const res = await handleMembersAdmin(new Request("https://kicksuiuc.com/api/members/admin/join/approve-list", { method: "POST", body: JSON.stringify({ items }),
			headers: { Origin: "https://kicksuiuc.com", "Content-Type": "application/json", "X-Kicks-Members-Admin": "1" } }), env, { signedInEmail: () => mail("h") });
		assert.deepEqual([...new Set((await res.json()).results.map((r) => r.status))], [fail ? "stale" : "approved"]);
		assert.ok(queries <= 46, `${queries} queries`);
	}
});

test("the 회원 tab's routes: president only, from the same origin, players read from the league database", async () => {
	const db = await setup();
	const member = await join(db, "a", "가나다", "P001");
	const ORIGIN = "https://kicksuiuc.com";
	const league = new DatabaseSync(":memory:");
	league.exec(LEAGUE_TABLES);
	for (const p of PLAYERS) league.prepare("INSERT INTO players VALUES (?, ?, ?)").run(p.playerId, p.name, p.status);
	const env = { MEMBERS_DB: db, LEAGUE_DB: wrap(league), KICKS_CURRENT_SEASON: S };
	const call = async (as, path, body, { headers = {}, e = env } = {}) => {
		const init = body === undefined ? { headers } : { method: "POST", body: JSON.stringify(body),
			headers: { Origin: ORIGIN, "Content-Type": "application/json", "X-Kicks-Members-Admin": "1", ...headers } };
		const r = await handleMembersAdmin(new Request(`${ORIGIN}/api/members/admin/${path}`, init), e, { signedInEmail: () => as && mail(as) });
		return [r.status, await r.json()];
	};
	const id = (who, name) => ask(db, who, name, { now: Date.now() });
	const r1 = await id("b", "라마바"), r2 = await id("c", "신입"), r3 = await id("d", "Test Kim"), r4 = await id("e", "다섯째");
	const posts = { "join/approve": { requestId: r1, playerId: "P002" }, "join/approve-list": { items: [{ requestId: r2, playerId: null }, { requestId: r3, playerId: "P003" }] },
		"join/rename": { requestId: r4, name: "다섯", from: "다섯째" }, "member/rename": { memberId: member, name: "가나다라", from: "가나다" },
		"join/reject": { requestId: r4 }, "player/link": { memberId: mid("mm"), playerId: "P004", lastLink: 1 }, "player/unlink": { linkId: 1, memberId: member },
		terms: { season: NEXT, items: [{ memberId: member, rev: null, to: "active" }] } };
	const before = dump(db);
	for (const [as, status] of [["v", 403], ["mm", 403], ["a", 403], ["nobody", 403], [null, 401]]) {
		assert.equal((await call(as, "members"))[0], status, `${as} members`);
		for (const [path, body] of Object.entries(posts)) assert.equal((await call(as, path, body))[0], status, `${as} ${path}`);
	}
	for (const [path, body] of Object.entries(posts)) {
		assert.equal((await call("h", path, body, { headers: { Origin: "https://evil.test" } }))[0], 403, path);
		assert.equal((await call("h", path, body, { headers: { "X-Kicks-Members-Admin": "0" } }))[0], 403, path);
		assert.equal((await call("h", path, { ...body, extra: 1 }))[0], 400, path);
		assert.equal((await call("h", path))[0], 405, path);
		assert.equal((await call("h", path, body, { e: { ...env, LEAGUE_DB: undefined } }))[0], 503, `${path} without the players`);
	}
	assert.equal((await call("h", "terms", { ...posts.terms, season: "SP28" }))[0], 400, "only this and the next semester");
	assert.equal(dump(db), before, "nothing refused wrote anything");

	const [status, screen] = await call("h", "members");
	assert.equal(status, 200);
	assert.deepEqual(screen.seasons, [S, NEXT]);
	assert.deepEqual(screen.requests.map((r) => [r.name, r.playerId, r.ready]), [["라마바", "P002", true], ["신입", null, false], ["Test Kim", "P003", true], ["다섯째", null, false]].sort((x, y) =>
		screen.requests.findIndex((r) => r.name === x[0]) - screen.requests.findIndex((r) => r.name === y[0])));
	assert.doesNotMatch(JSON.stringify(screen), /sub-/, "Google's account ids stay on the server");
	assert.equal((await leaguePlayers(env.LEAGUE_DB)).length, PLAYERS.length);

	assert.equal((await call("h", "join/approve", posts["join/approve"]))[1].status, "approved");
	assert.equal((await call("h", "join/approve", posts["join/approve"]))[1].status, "approved", "sent again");
	assert.deepEqual((await call("h", "join/approve-list", posts["join/approve-list"]))[1].results.map((r) => r.status), ["approved", "approved"]);
	assert.deepEqual(await call("h", "join/rename", { ...posts["join/rename"], name: " " }), [422, { ok: false, code: "invalid_name" }]);
	assert.deepEqual(await call("h", "join/rename", { ...posts["join/rename"], from: "여섯째" }), [409, { ok: false, code: "stale" }]);
	assert.deepEqual(await call("h", "join/rename", posts["join/rename"]), [200, { ok: true, status: "saved" }]);
	assert.deepEqual(await call("h", "join/approve", { requestId: r4, name: "다섯째", playerId: null }), [409, { ok: false, code: "stale" }]);
	assert.deepEqual(await call("h", "member/rename", posts["member/rename"]), [200, { ok: true, status: "saved" }]);
	assert.deepEqual((await call("h", "members"))[1].members.filter((m) => m.memberId === member).map((m) => [m.name, m.link.playerId, m.link.name]), [["가나다라", "P001", "가나다"]]);
	assert.equal((await call("h", "join/reject", posts["join/reject"]))[1].status, "rejected");
	assert.deepEqual(await call("h", "join/rename", posts["join/rename"]), [404, { ok: false, code: "gone" }]);
	assert.equal((await call("h", "player/link", posts["player/link"]))[1].status, "linked");
	assert.deepEqual(await call("h", "player/link", { memberId: mid("v"), playerId: "P004", lastLink: 99 }), [409, { ok: false, code: "player_linked" }]);
	const [, after] = await call("h", "members");
	assert.equal((await call("h", "player/unlink", { memberId: member, linkId: after.members.find((m) => m.memberId === member).link.linkId }))[1].status, "unlinked");
	assert.deepEqual((await call("h", "terms", posts.terms))[1].results, [{ memberId: member, status: "saved" }]);
	assert.equal(after.requests.length, 0);
	// Ending someone's sign-ins: the same rules, and it works without the league database.
	const away = { e: { ...env, LEAGUE_DB: undefined } };
	const held = dump(db);
	for (const [as, status] of [["v", 403], ["mm", 403], ["a", 403], [null, 401]]) assert.equal((await call(as, "sign-out", { memberId: member }))[0], status, as);
	assert.equal((await call("h", "sign-out", { memberId: member }, { headers: { Origin: "https://evil.test" } }))[0], 403);
	assert.equal((await call("h", "sign-out", { memberId: member, extra: 1 }))[0], 400);
	assert.equal((await call("h", "sign-out", { memberId: "x" }))[0], 400);
	assert.equal((await call("h", "sign-out"))[0], 405);
	assert.equal(dump(db), held);
	await signIn(db, "a", { now: Date.now() });
	assert.deepEqual(await call("h", "sign-out", { memberId: member }, away), [200, { ok: true, status: "ended" }]);
	db.raw.prepare("INSERT INTO recovery_state (id, initialized_at, operator_member, needs_recovery_since) VALUES (1, ?, ?, ?)").run(AT, mid("v"), AT);
	assert.equal((await call("h", "members"))[1].code, "recovery_needed");
	assert.equal((await call("h", "sign-out", { memberId: member }))[0], 503);
});

test("ending one person's sign-ins: every device at once, nobody else's, roles and link kept", async () => {
	const db = await setup();
	const member = await join(db, "a", "가나다", "P001");
	const phone = await signIn(db, "a"), laptop = await signIn(db, "a"), other = await signIn(db, "mm", { authoritative: true }), own = await signIn(db, "h", { authoritative: true });
	const kept = () => JSON.stringify(["members", "member_emails", "member_terms", "role_grants", "member_players", "login_identities"].map((t) => db.raw.prepare(`SELECT * FROM ${t}`).all()));
	const before = kept(), live = (s) => readSession(db, s.raw, NOW + MIN);
	assert.ok(await live(phone) && await live(laptop));
	assert.deepEqual(await endSignIns(db, { memberId: member }, ctx()), { status: "ended" });
	assert.equal(await live(phone), null);
	assert.equal(await live(laptop), null);
	assert.ok(await live(other) && await live(own), "nobody else is signed out");
	assert.equal(kept(), before);
	assert.equal(count(db, "audit_log", "action = 'login.end' AND actor = ? AND target_id = ?", mid("h"), member), 1);
	assert.equal(count(db, "op_guards"), 0);
	// Pressed again: nothing to end, no second audit row.
	assert.deepEqual(await endSignIns(db, { memberId: member }, ctx()), { status: "none" });
	assert.equal(count(db, "audit_log", "action = 'login.end'"), 1);
	// A visit at the same moment doesn't bring an ended session back; signing in again works.
	assert.equal(await readSession(db, phone.raw, NOW + 5 * DAY), null);
	assert.ok(await live(await signIn(db, "a")));
	// Signed in between the press and the batch: ended, and said so.
	await endSignIns(db, { memberId: member }, ctx());
	let late;
	db.before = async () => { late = await signIn(db, "a"); };
	assert.deepEqual(await endSignIns(db, { memberId: member }, ctx()), { status: "ended" });
	assert.equal(await live(late), null);
	// A staff member's role stays, and the president may end their own.
	assert.deepEqual(await endSignIns(db, { memberId: mid("mm") }, ctx()), { status: "ended" });
	assert.equal(count(db, "role_grants", "member_id = ? AND revoked_at IS NULL", mid("mm")), 1);
	assert.deepEqual(await endSignIns(db, { memberId: mid("h") }, ctx()), { status: "ended" });
	assert.equal(await live(own), null);
	assert.deepEqual(await endSignIns(db, { memberId: mid("nobody") }, ctx()), { status: "not_found" });
	assert.deepEqual(await endSignIns(db, { memberId: "x" }, ctx()), { status: "invalid" });
});
