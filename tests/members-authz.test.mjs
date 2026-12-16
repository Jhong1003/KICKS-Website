// Members tables (migrations-members/), the permission check (src/lib/members/authz.js)
// and the write rules (src/lib/members/writes.js), on real SQLite with the migrations
// applied. Made-up people and example.test addresses only.
// Run: node --test tests/members-authz.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { ACTIONS, BOARD, STAFF, authorize, decide, loadActor, canChangeRole, normalizeEmail, scopeCovers } from "../src/lib/members/authz.js";
import {
	createMember, addEmail, removeEmail, setTerm, grantRole, revokeRole, assign, unassign, purgeMember,
	LEDGER_EXPORT_SQL, reapplyLedger,
} from "../src/lib/members/writes.js";

const DIR = new URL("../migrations-members/", import.meta.url);
const SCHEMA = readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort()
	.map((f) => readFileSync(new URL(f, DIR), "utf8")).join("\n");
const S = "SP27";
const AT = "2027-01-20T18:00:00Z";
let n = 0;
const wid = () => `w${++n}`;
const mid = (k) => `M_${k.toUpperCase().padEnd(16, "0")}`;
const mail = (k) => `${k}@example.test`;

function runBatch(db, statements) {
	db.exec("BEGIN");
	try {
		for (const [sql, params] of statements) db.prepare(sql).run(...params);
		db.exec("COMMIT");
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	}
}
const adapter = (db) => ({ all: async (sql, ...p) => db.prepare(sql).all(...p) });
const count = (db, sql, ...p) => Number(Object.values(db.prepare(sql).get(...p))[0]);
const audits = (db) => count(db, "SELECT COUNT(*) FROM audit_log");

// Fake club: one of each role, an evaluator, a contact, an inactive board member, a plain member.
const PEOPLE = { h: ["H"], v: ["V"], md: ["MD"], tr: ["TR"], td: ["TD"], pr: ["PR"], cl: ["CL"], mm: ["MM"], ev: [], ct: [], gone: ["MD"], plain: [] };

function setup() {
	const db = new DatabaseSync(":memory:");
	db.exec("PRAGMA foreign_keys = ON");
	db.exec(SCHEMA);
	for (const [k, roles] of Object.entries(PEOPLE)) {
		runBatch(db, createMember({ memberId: mid(k), displayName: `Test ${k}`, email: mail(k), season: S, by: "setup", at: AT, writeId: wid() }));
		for (const role of roles) runBatch(db, grantRole({ memberId: mid(k), season: S, role, by: "setup", at: AT, writeId: wid() }));
	}
	runBatch(db, assign({ memberId: mid("ev"), season: S, kind: "evaluator", scope: "Player", by: mid("h"), at: AT, writeId: wid() }));
	runBatch(db, assign({ memberId: mid("ct"), season: S, kind: "contact", scope: "app:A7", by: mid("h"), at: AT, writeId: wid() }));
	runBatch(db, setTerm({ memberId: mid("gone"), season: S, status: "inactive", from: "active", by: mid("h"), at: AT, writeId: wid() }));
	return db;
}

const can = (db, who, action, target) =>
	authorize(adapter(db), { email: mail(who), season: S, action, target }).then((r) => r.allow);

test("schema: ids, one owner per address, one live grant per role", () => {
	const db = setup();
	assert.throws(() => db.prepare("INSERT INTO members (member_id, display_name, created_at, created_by) VALUES ('x', 'a', ?, 'setup')").run(AT));
	assert.throws(() => db.prepare("INSERT INTO member_emails (member_id, email, added_at, added_by) VALUES (?, ?, ?, 'setup')").run(mid("v"), mail("h"), AT));
	assert.throws(() => db.prepare("INSERT INTO member_emails (member_id, email, added_at, added_by) VALUES (?, 'Upper@Example.test', ?, 'setup')").run(mid("v"), AT));
	assert.throws(() => db.prepare("INSERT INTO role_grants (member_id, season, role, granted_at, granted_by) VALUES (?, ?, 'H', ?, 'setup')").run(mid("h"), S, AT));
	assert.throws(() => db.prepare("INSERT INTO role_grants (member_id, season, role, granted_at, granted_by) VALUES (?, ?, 'EV', ?, 'setup')").run(mid("ev"), S, AT));
});

test("every action has a known rule; groups match the matrix", () => {
	assert.deepEqual([...BOARD], ["H", "V", "MD", "TR", "TD"]);
	assert.deepEqual([...STAFF], ["H", "V", "MD", "TR", "TD", "PR", "CL", "MM"]);
	for (const [name, rule] of Object.entries(ACTIONS)) {
		assert.ok(Array.isArray(rule.roles), name);
		assert.ok(rule.roles.length || rule.assignment, `${name} allows someone`);
	}
});

test("refused unless member, active, known action, and role or assignment", async () => {
	const db = setup();
	const a = adapter(db);
	assert.equal((await authorize(a, { email: "nobody@example.test", season: S, action: "audit.read" })).status, "no_member");
	assert.equal((await authorize(a, { email: mail("gone"), season: S, action: "applications.answers.read" })).status, "inactive");
	assert.equal((await authorize(a, { email: mail("h"), season: "FA27", action: "audit.read" })).status, "inactive");
	assert.equal((await authorize(a, { email: mail("h"), season: S, action: "anything.else" })).status, "unknown_action");
	assert.equal((await authorize(a, { email: mail("h"), season: S, action: "toString" })).status, "unknown_action");
	assert.equal((await authorize(a, { email: mail("plain"), season: S, action: "applications.answers.read" })).status, "no_permission");
	assert.equal((await authorize(a, { email: "  H@Example.TEST ", season: S, action: "audit.read" })).allow, true);
	assert.equal(normalizeEmail(null), "");
});

test("a failed lookup refuses", async () => {
	const broken = { all: async () => { throw new Error("db down"); } };
	assert.deepEqual(await authorize(broken, { email: mail("h"), season: S, action: "audit.read" }), { allow: false, status: "lookup_failed", memberId: null });
});

test("recruitment permissions follow 15 §4", async () => {
	const db = setup();
	const who = Object.keys(PEOPLE);
	const allowed = async (action, target) => (await Promise.all(who.map(async (k) => (await can(db, k, action, target)) ? k : null))).filter(Boolean);
	assert.deepEqual(await allowed("recruitment.window.manage"), ["h", "v"]);
	assert.deepEqual(await allowed("applications.answers.read"), ["h", "v", "md", "tr", "td", "pr", "cl", "mm"]);
	assert.deepEqual(await allowed("applications.returning_opinions.read"), ["h", "v", "md", "tr", "td"]);
	assert.deepEqual(await allowed("applications.contacts.read", { applicationId: "A7" }), ["h", "v", "md", "tr", "td", "ct"]);
	assert.deepEqual(await allowed("applications.contacts.read", { applicationId: "A8" }), ["h", "v", "md", "tr", "td"]);
	assert.deepEqual(await allowed("evaluations.assign"), ["h", "v"]);
	assert.deepEqual(await allowed("evaluations.read_all"), ["h", "v"]);
	assert.deepEqual(await allowed("evaluations.write_own", { track: "Player" }), ["ev"]);
	assert.deepEqual(await allowed("evaluations.write_own", { track: "Club" }), []);
	assert.deepEqual(await allowed("selection.finalize"), ["h"]);
	assert.deepEqual(await allowed("members.register"), ["h", "v"]);
	assert.deepEqual(await allowed("members.purge"), ["h"]);
	assert.deepEqual(await allowed("applications.withdraw", { applicationId: "A7" }), ["h", "v"]);
});

test("assignments: scope, revocation, and per-season", async () => {
	const db = setup();
	assert.equal(scopeCovers("*", {}), true);
	assert.equal(scopeCovers("Player", {}), false);
	runBatch(db, assign({ memberId: mid("pr"), season: S, kind: "withdrawal", scope: "*", by: mid("h"), at: AT, writeId: wid() }));
	assert.equal(await can(db, "pr", "applications.withdraw", { applicationId: "A1" }), true);
	runBatch(db, unassign({ memberId: mid("pr"), season: S, kind: "withdrawal", scope: "*", by: mid("h"), at: AT, writeId: wid() }));
	assert.equal(await can(db, "pr", "applications.withdraw", { applicationId: "A1" }), false);
	runBatch(db, assign({ memberId: mid("plain"), season: "FA27", kind: "evaluator", scope: "Player", by: mid("h"), at: AT, writeId: wid() }));
	assert.equal(await can(db, "plain", "evaluations.write_own", { track: "Player" }), false);
});

test("revoking a role or ending a term takes effect on the next request", async () => {
	const db = setup();
	assert.equal(await can(db, "md", "applications.returning_opinions.read"), true);
	runBatch(db, revokeRole({ memberId: mid("md"), season: S, role: "MD", by: mid("h"), at: AT, writeId: wid() }));
	assert.equal(await can(db, "md", "applications.returning_opinions.read"), false);
	runBatch(db, setTerm({ memberId: mid("tr"), season: S, status: "inactive", from: "active", by: mid("h"), at: AT, writeId: wid() }));
	assert.equal(await can(db, "tr", "applications.answers.read"), false);
	runBatch(db, removeEmail({ memberId: mid("v"), email: mail("v"), by: mid("h"), at: AT, writeId: wid() }));
	assert.equal(await can(db, "v", "audit.read"), false);
});

test("who may change roles: board H only, managers H or V, never oneself", async () => {
	const db = setup();
	const actor = async (k) => loadActor(adapter(db), mail(k), S);
	const [h, v, md] = await Promise.all(["h", "v", "md"].map(actor));
	assert.equal(canChangeRole(h, "TD", mid("plain")), true);
	assert.equal(canChangeRole(h, "PR", mid("plain")), true);
	assert.equal(canChangeRole(h, "V", mid("h")), false);
	assert.equal(canChangeRole(v, "PR", mid("plain")), true);
	assert.equal(canChangeRole(v, "MM", mid("plain")), true);
	for (const role of BOARD) assert.equal(canChangeRole(v, role, mid("plain")), false, role);
	assert.equal(canChangeRole(v, "PR", mid("v")), false);
	assert.equal(canChangeRole(md, "PR", mid("plain")), false);
	assert.equal(canChangeRole(h, "EV", mid("plain")), false);
	assert.equal(canChangeRole(null, "PR", mid("plain")), false);
	const gone = await actor("gone");
	assert.equal(decide(gone, "audit.read").status, "inactive");
});

test("writes: an audit row only where something changed, never personal details", () => {
	const db = setup();
	const before = audits(db);
	runBatch(db, grantRole({ memberId: mid("pr"), season: S, role: "PR", by: mid("h"), at: AT, writeId: wid() })); // already held
	runBatch(db, revokeRole({ memberId: mid("plain"), season: S, role: "CL", by: mid("h"), at: AT, writeId: wid() })); // not held
	runBatch(db, addEmail({ memberId: mid("plain"), email: mail("h"), by: mid("h"), at: AT, writeId: wid() })); // taken
	runBatch(db, setTerm({ memberId: mid("plain"), season: S, status: "inactive", from: "inactive", by: mid("h"), at: AT, writeId: wid() })); // stale
	runBatch(db, createMember({ memberId: mid("h"), displayName: "Dup", email: "dup@example.test", season: S, by: "setup", at: AT, writeId: wid() })); // exists
	assert.equal(audits(db), before);
	runBatch(db, grantRole({ memberId: mid("plain"), season: S, role: "CL", by: mid("h"), at: AT, writeId: wid() }));
	assert.equal(audits(db), before + 1);
	const text = JSON.stringify(db.prepare("SELECT * FROM audit_log").all());
	assert.ok(!text.includes("@") && !text.includes("Test "));
});

test("the last president of a semester stays", () => {
	const db = setup();
	runBatch(db, revokeRole({ memberId: mid("h"), season: S, role: "H", by: mid("v"), at: AT, writeId: wid() }));
	assert.equal(count(db, "SELECT COUNT(*) FROM role_grants WHERE role = 'H' AND revoked_at IS NULL"), 1);
	runBatch(db, purgeMember({ memberId: mid("h"), reasonCode: "request", by: mid("h"), at: AT, writeId: wid() }));
	assert.equal(count(db, "SELECT COUNT(*) FROM members WHERE purged_at IS NOT NULL"), 0);
	assert.equal(count(db, "SELECT COUNT(*) FROM deletion_ledger"), 0);
});

test("purge removes personal details, keeps the id, and is logged without them", async () => {
	const db = setup();
	runBatch(db, setTerm({ memberId: mid("plain"), season: "FA27", status: "inactive", from: null, by: mid("h"), at: AT, writeId: wid() }));
	db.prepare("UPDATE member_terms SET reason = 'free text' WHERE member_id = ?").run(mid("plain"));
	runBatch(db, purgeMember({ memberId: mid("plain"), reasonCode: "request", by: mid("h"), at: AT, writeId: wid() }));
	const row = db.prepare("SELECT display_name, purged_at FROM members WHERE member_id = ?").get(mid("plain"));
	assert.equal(row.display_name, null);
	assert.equal(row.purged_at, AT);
	assert.equal(count(db, "SELECT COUNT(*) FROM member_emails WHERE member_id = ?", mid("plain")), 0);
	assert.equal(count(db, "SELECT COUNT(*) FROM member_terms WHERE reason IS NOT NULL AND member_id = ?", mid("plain")), 0);
	assert.equal(await can(db, "plain", "applications.answers.read"), false);
	const ledger = db.prepare(LEDGER_EXPORT_SQL).all();
	assert.deepEqual(ledger.map((r) => ({ ...r })), [{ subject_type: "member", subject_id: mid("plain"), reason_code: "request", done_at: AT }]);
	const auditsBefore = audits(db);
	runBatch(db, purgeMember({ memberId: mid("plain"), reasonCode: "request", by: mid("h"), at: AT, writeId: wid() }));
	assert.equal(audits(db), auditsBefore);
	assert.equal(count(db, "SELECT COUNT(*) FROM deletion_ledger"), 1);
});

test("ledger reapplied to an older restore purges again, once", () => {
	const live = setup();
	runBatch(live, purgeMember({ memberId: mid("cl"), reasonCode: "expired", by: mid("h"), at: AT, writeId: wid() }));
	const exported = live.prepare(LEDGER_EXPORT_SQL).all().map((r) => ({ ...r }));
	assert.ok(!JSON.stringify(exported).includes("@"));

	const restored = setup(); // stands in for a backup taken before the purge
	assert.equal(count(restored, "SELECT COUNT(*) FROM member_emails WHERE member_id = ?", mid("cl")), 1);
	const opts = { by: mid("h"), at: "2027-02-01T00:00:00Z", nextWriteId: wid };
	for (const batch of reapplyLedger(exported, opts)) runBatch(restored, batch);
	assert.equal(count(restored, "SELECT COUNT(*) FROM member_emails WHERE member_id = ?", mid("cl")), 0);
	assert.equal(count(restored, "SELECT COUNT(*) FROM members WHERE member_id = ? AND purged_at IS NOT NULL", mid("cl")), 1);
	const after = [audits(restored), count(restored, "SELECT COUNT(*) FROM deletion_ledger")];
	for (const batch of reapplyLedger(exported, opts)) runBatch(restored, batch);
	assert.deepEqual([audits(restored), count(restored, "SELECT COUNT(*) FROM deletion_ledger")], after);
});
