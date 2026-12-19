// Ordinary members joining (src/lib/members/join.js, migrations-members/0010_member_players.sql)
// against SQLite (node:sqlite) with every members migration, through a D1 stand-in whose
// batch() is one transaction. Made-up people and players only.
// Run: node --test tests/members-join.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import {
	startJoin, submitJoin, listRequests, approveRequest, approveRequests, rejectRequest, linkPlayer, unlinkPlayer, cleanName,
	BULK_MAX, MAX_PENDING, REQUEST_DAYS, TICKET_MINUTES,
} from "../src/lib/members/join.js";
import { createMember, grantRole, assign, setTerm, removeEmail, purgeMember, reapplyEntry } from "../src/lib/members/writes.js";
import { openSession, readSession, sha256hex, randomToken, rows } from "../src/lib/members/login.js";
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
		(c) => linkPlayer(db, { memberId: mid("mm"), playerId: "P003" }, c), (c) => unlink(db, member, c),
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
		() => linkPlayer(db, { memberId: mid("mm"), playerId: "P001" }, ctx()),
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
	assert.deepEqual(await linkPlayer(db, pair, ctx()), { status: "linked" });
	const before = dump(db);
	assert.deepEqual(await linkPlayer(db, pair, ctx()), { status: "linked" });
	assert.deepEqual(await linkPlayer(db, { memberId: id, playerId: "P002" }, ctx()), { status: "member_linked" });
	assert.deepEqual(await linkPlayer(db, { memberId: mid("mm"), playerId: "P001" }, ctx()), { status: "player_linked" });
	assert.deepEqual(await linkPlayer(db, { memberId: mid("mm"), playerId: "P999" }, ctx()), { status: "unknown_player" });
	assert.deepEqual(await linkPlayer(db, { memberId: mid("none"), playerId: "P002" }, ctx()), { status: "not_found" });
	const linkId = db.raw.prepare("SELECT link_id FROM member_players").get().link_id;
	assert.deepEqual(await unlinkPlayer(db, { memberId: mid("mm"), linkId }, ctx()), { status: "not_linked" });
	for (const bad of [0, "1", null, 1.5]) assert.deepEqual(await unlinkPlayer(db, { memberId: id, linkId: bad }, ctx()), { status: "invalid" });
	assert.equal(dump(db), before);
	assert.throws(() => db.raw.prepare("INSERT INTO member_players (member_id, player_id, linked_at, linked_by, write_id) VALUES (?, 'P001', ?, 'x', 'w')").run(mid("mm"), AT), /UNIQUE/);
	assert.throws(() => db.raw.prepare("INSERT INTO member_players (member_id, player_id, linked_at, linked_by, write_id) VALUES (?, 'P1x2', ?, 'x', 'w')").run(mid("mm"), AT), /CHECK/);
	assert.deepEqual(await unlinkPlayer(db, { memberId: id, linkId }, ctx()), { status: "unlinked" });
	// The same pair linked again: an old tab still showing the first link undoes nothing.
	assert.deepEqual(await linkPlayer(db, pair, ctx()), { status: "linked" });
	assert.deepEqual(await unlinkPlayer(db, { memberId: id, linkId }, ctx()), { status: "not_linked" });
	assert.deepEqual(await unlink(db, id), { status: "unlinked" });
	assert.deepEqual(await linkPlayer(db, { memberId: mid("mm"), playerId: "P001" }, ctx()), { status: "linked" });
	assert.equal(count(db, "member_players", "player_id = 'P001'"), 3);
	assert.equal(count(db, "op_guards"), 0);
});

test("purge removes the links, history included, and anything still waiting; also after a restore", async () => {
	const purge = (id) => purgeMember({ memberId: id, reasonCode: "request", season: S, by: mid("h"), at: AT, writeId: wid() });
	/** A member with a link, an old link, and a request under their address from another account. */
	const person = async (db) => {
		const id = await join(db, "a", "가나다", "P001");
		await unlink(db, id);
		await linkPlayer(db, { memberId: id, playerId: "P002" }, ctx());
		await ask(db, "a2", "가나다", { email: mail("a") });
		await ask(db, "b", "Test Kim");
		await startJoin(db, { sub: "sub-c", email: mail("c"), season: S, now: NOW });
		return id;
	};
	const gone = (db, id, restored = false) => {
		assert.equal(count(db, "member_players", "member_id = ?", id) + count(db, "login_identities", "member_id = ?", id), 0);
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
		for (const t of ["members", "member_emails", "member_terms", "member_players", "login_identities"]) db.raw.prepare(`UPDATE ${t} SET member_id = ? WHERE member_id = ?`).run(id, was);
		db.raw.exec("PRAGMA foreign_keys = ON");
		return db;
	};
	const copy = await older();
	for (const p of ["memberPlayersLeft", "joinRowsLeft"]) assert.ok((await checkRestored(copy, lists)).problems.includes(p), p);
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
});
