// Members tables (migrations-members/), the permission check (src/lib/members/authz.js),
// the audit reader (audit.js) and the write rules (writes.js), on real SQLite with the
// migrations applied. Made-up people and example.test addresses only.
// Run: node --test tests/members-authz.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { ACTIONS, BOARD, STAFF, authorize, decide, loadActor, canChangeRole, normalizeEmail, scopeCovers } from "../src/lib/members/authz.js";
import { readAudit } from "../src/lib/members/audit.js";
import {
	createMember, addEmail, removeEmail, setTerm, grantRole, revokeRole, assign, unassign, purgeMember,
	LEDGER_EXPORT_SQL, reapplyLedger, reapplyEntry, writeOutcome,
} from "../src/lib/members/writes.js";

const DIR = new URL("../migrations-members/", import.meta.url);
const SCHEMA = readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort()
	.map((f) => readFileSync(new URL(f, DIR), "utf8")).join("\n");
const S = "SP27";
const AT = "2027-01-20T18:00:00Z";
const LATER = "2027-02-01T00:00:00Z";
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
/** Every row of every members table, to show a batch changed nothing. */
const TABLES = ["members", "member_emails", "member_terms", "role_grants", "assignments", "audit_log", "deletion_ledger", "write_claims"];
const dump = (db) => JSON.stringify(TABLES.map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));

// Fake club: one of each role, an evaluator, a contact, an inactive board member, a plain member.
const PEOPLE = { h: ["H"], v: ["V"], md: ["MD"], tr: ["TR"], td: ["TD"], pr: ["PR"], cl: ["CL"], mm: ["MM"], ev: [], ct: [], gone: ["MD"], plain: [] };

function setup(people = PEOPLE) {
	const db = new DatabaseSync(":memory:");
	db.exec("PRAGMA foreign_keys = ON");
	db.exec(SCHEMA);
	for (const [k, roles] of Object.entries(people)) {
		runBatch(db, createMember({ memberId: mid(k), displayName: `Test ${k}`, email: mail(k), season: S, by: "setup", at: AT, writeId: wid() }));
		for (const role of roles) runBatch(db, grantRole({ memberId: mid(k), season: S, role, by: "setup", at: AT, writeId: wid() }));
	}
	if (people === PEOPLE) {
		runBatch(db, assign({ memberId: mid("ev"), season: S, kind: "evaluator", scope: "Player", by: mid("h"), at: AT, writeId: wid() }));
		runBatch(db, assign({ memberId: mid("ct"), season: S, kind: "contact", scope: "app:A7", by: mid("h"), at: AT, writeId: wid() }));
		runBatch(db, setTerm({ memberId: mid("gone"), season: S, status: "inactive", from: "active", by: mid("h"), at: AT, writeId: wid() }));
	}
	return db;
}

const can = (db, who, action, target) =>
	authorize(adapter(db), { email: mail(who), season: S, action, target }).then((r) => r.allow);
/** Is `who` a working president this semester, as the permission check sees it? */
const isH = (db, who, season = S, email = mail(who)) =>
	authorize(adapter(db), { email, season, action: "selection.finalize" }).then((r) => r.allow);

test("schema: ids, one owner per address, one live grant per role, one ledger row per person", () => {
	const db = setup();
	assert.throws(() => db.prepare("INSERT INTO members (member_id, display_name, created_at, created_by) VALUES ('x', 'a', ?, 'setup')").run(AT));
	assert.throws(() => db.prepare("INSERT INTO member_emails (member_id, email, added_at, added_by) VALUES (?, ?, ?, 'setup')").run(mid("v"), mail("h"), AT));
	assert.throws(() => db.prepare("INSERT INTO member_emails (member_id, email, added_at, added_by) VALUES (?, 'Upper@Example.test', ?, 'setup')").run(mid("v"), AT));
	assert.throws(() => db.prepare("INSERT INTO role_grants (member_id, season, role, granted_at, granted_by) VALUES (?, ?, 'H', ?, 'setup')").run(mid("h"), S, AT));
	assert.throws(() => db.prepare("INSERT INTO role_grants (member_id, season, role, granted_at, granted_by) VALUES (?, ?, 'EV', ?, 'setup')").run(mid("ev"), S, AT));
	db.prepare("INSERT INTO deletion_ledger (subject_type, subject_id, reason_code, done_at, done_by, write_id) VALUES ('member', 'M_X', 'request', ?, 'h', 'l1')").run(AT);
	assert.throws(() => db.prepare("INSERT INTO deletion_ledger (subject_type, subject_id, reason_code, done_at, done_by, write_id) VALUES ('member', 'M_X', 'expired', ?, 'h', 'l2')").run(AT));
});

test("every action has a known rule; groups match the matrix", () => {
	assert.deepEqual([...BOARD], ["H", "V", "MD", "TR", "TD"]);
	assert.deepEqual([...STAFF], ["H", "V", "MD", "TR", "TD", "PR", "CL", "MM"]);
	for (const [name, rule] of Object.entries(ACTIONS)) {
		assert.ok(Array.isArray(rule.roles), name);
		assert.ok(rule.roles.length || rule.assignment, `${name} allows someone`);
	}
	assert.equal(ACTIONS["audit.read"], undefined);
});

test("refused unless member, active, known action, and role or assignment", async () => {
	const db = setup();
	const a = adapter(db);
	assert.equal((await authorize(a, { email: "nobody@example.test", season: S, action: "audit.read_all" })).status, "no_member");
	assert.equal((await authorize(a, { email: mail("gone"), season: S, action: "applications.answers.read" })).status, "inactive");
	assert.equal((await authorize(a, { email: mail("h"), season: "FA27", action: "audit.read_all" })).status, "inactive");
	assert.equal((await authorize(a, { email: mail("h"), season: S, action: "anything.else" })).status, "unknown_action");
	assert.equal((await authorize(a, { email: mail("h"), season: S, action: "toString" })).status, "unknown_action");
	assert.equal((await authorize(a, { email: mail("plain"), season: S, action: "applications.answers.read" })).status, "no_permission");
	assert.equal((await authorize(a, { email: "  H@Example.TEST ", season: S, action: "audit.read_all" })).allow, true);
	assert.equal(normalizeEmail(null), "");
});

test("a failed lookup refuses", async () => {
	const broken = { all: async () => { throw new Error("db down"); } };
	assert.deepEqual(await authorize(broken, { email: mail("h"), season: S, action: "audit.read_all" }), { allow: false, status: "lookup_failed", memberId: null });
	assert.equal((await readAudit(broken, { email: mail("h"), season: S })).allow, false);
});

test("recruitment permissions: every staff member reads applications in full; changes are the president's (2026-12-22)", async () => {
	const db = setup();
	const who = Object.keys(PEOPLE);
	const allowed = async (action, target) => (await Promise.all(who.map(async (k) => (await can(db, k, action, target)) ? k : null))).filter(Boolean);
	const STAFF_KEYS = ["h", "v", "md", "tr", "td", "pr", "cl", "mm"];
	assert.deepEqual(await allowed("recruitment.window.manage"), ["h"]);
	assert.deepEqual(await allowed("applications.answers.read"), STAFF_KEYS);
	assert.deepEqual(await allowed("applications.academic.read"), STAFF_KEYS);
	assert.deepEqual(await allowed("applications.returning_opinions.read"), ["h", "v", "md", "tr", "td"]);
	assert.deepEqual(await allowed("applications.contacts.read", { applicationId: "A7" }), STAFF_KEYS, "a contact task alone (ct, no role) reads nothing");
	assert.deepEqual(await allowed("applications.contacts.read", { applicationId: "A8" }), STAFF_KEYS);
	for (const action of ["applications.manual_intake", "applications.correct_merge", "evaluations.correct", "evaluations.finalize",
		"selection.contact_log.write", "selection.response.write", "selection.leads.manage", "selection.propose", "recruitment.mail.manage", "recruitment.form.edit", "applications.delete"]) {
		assert.deepEqual(await allowed(action, { applicationId: "A7" }), ["h"], action);
	}
	assert.deepEqual(await allowed("evaluations.assign"), ["h"]);
	assert.deepEqual(await allowed("evaluations.read_all"), ["h"]);
	// ev holds an evaluator task without H: it counts for nothing (only the president evaluates).
	assert.deepEqual(await allowed("evaluations.read_assigned", { track: "Player" }), []);
	assert.deepEqual(await allowed("evaluations.read_assigned", { track: "Club" }), []);
	assert.deepEqual(await allowed("evaluations.write_own", { track: "Player" }), []);
	assert.deepEqual(await allowed("evaluations.write_own", { track: "Club" }), []);
	assert.deepEqual(await allowed("selection.finalize"), ["h"]);
	assert.deepEqual(await allowed("members.register"), [], "removed (members.ops covers staff registration): unknown actions are refused");
	assert.deepEqual(await allowed("members.purge"), ["h"]);
	assert.deepEqual(await allowed("audit.read_manager"), ["h", "v"]);
	assert.deepEqual(await allowed("audit.read_all"), ["h"]);
	assert.deepEqual(await allowed("applications.withdraw", { applicationId: "A7" }), ["h"]);
});

test("audit rows: the server query gives V manager changes only, H everything, others nothing", async () => {
	const db = setup();
	runBatch(db, grantRole({ memberId: mid("plain"), season: S, role: "TD", by: mid("h"), at: AT, writeId: wid() }));
	runBatch(db, grantRole({ memberId: mid("plain"), season: S, role: "MM", by: mid("v"), at: AT, writeId: wid() }));
	runBatch(db, revokeRole({ memberId: mid("plain"), season: S, role: "MM", by: mid("v"), at: AT, writeId: wid() }));
	runBatch(db, unassign({ memberId: mid("ct"), season: S, kind: "contact", scope: "app:A7", by: mid("h"), at: AT, writeId: wid() }));
	const a = adapter(db);
	const h = await readAudit(a, { email: mail("h"), season: S, limit: 500 });
	assert.equal(h.scope, "all");
	assert.equal(h.rows.length, audits(db));
	const v = await readAudit(a, { email: mail("v"), season: S, limit: 500 });
	assert.equal(v.scope, "manager");
	const managerish = /^(role\.(grant|revoke)\.(PR|CL|MM)|assign\.|unassign\.)/;
	assert.ok(v.rows.length >= 4);
	assert.ok(v.rows.every((r) => managerish.test(r.action)), JSON.stringify(v.rows.map((r) => r.action)));
	assert.ok(!v.rows.some((r) => /^(member\.|term\.|email\.|role\.(grant|revoke)\.(H|V|MD|TR|TD))/.test(r.action)));
	assert.equal((await readAudit(a, { email: mail("md"), season: S })).status, "no_permission");
	assert.equal((await readAudit(a, { email: mail("gone"), season: S })).status, "inactive");
	assert.equal((await readAudit(a, { email: mail("h"), season: S, limit: 2 })).rows.length, 2);
	// The member already checked for the request must still own the address.
	assert.equal((await readAudit(a, { email: mail("h"), season: S, memberId: "M_SOMEONE_ELSE" })).status, "no_member");
	assert.equal((await readAudit(a, { email: mail("h"), season: S, limit: 2, memberId: mid("h") })).rows.length, 2);
	assert.equal((await readAudit(a, { email: mail("v"), season: S, memberId: mid("h") })).status, "no_member");
	assert.ok(!JSON.stringify(h.rows).includes("@"));
});

test("assignments: scope, revocation, and per-season", async () => {
	const db = setup();
	assert.equal(scopeCovers("*", {}), true);
	assert.equal(scopeCovers("Player", {}), false);
	// An evaluator task counts only together with H: the role alone isn't enough, nor the task alone.
	assert.equal(await can(db, "h", "evaluations.write_own", { applicationId: "A1" }), false, "H without the task");
	runBatch(db, assign({ memberId: mid("h"), season: S, kind: "evaluator", scope: "*", by: mid("h"), at: AT, writeId: wid() }));
	assert.equal(await can(db, "h", "evaluations.write_own", { applicationId: "A1" }), true);
	runBatch(db, unassign({ memberId: mid("h"), season: S, kind: "evaluator", scope: "*", by: mid("h"), at: AT, writeId: wid() }));
	assert.equal(await can(db, "h", "evaluations.write_own", { applicationId: "A1" }), false);
	runBatch(db, assign({ memberId: mid("plain"), season: S, kind: "evaluator", scope: "*", by: mid("h"), at: AT, writeId: wid() }));
	assert.equal(await can(db, "plain", "evaluations.write_own", { applicationId: "A1" }), false, "the task without H");
	// A withdrawal task grants nothing any more (withdrawals are the president's).
	runBatch(db, assign({ memberId: mid("pr"), season: S, kind: "withdrawal", scope: "*", by: mid("h"), at: AT, writeId: wid() }));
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
	runBatch(db, removeEmail({ memberId: mid("v"), email: mail("v"), season: S, by: mid("h"), at: AT, writeId: wid() }));
	assert.equal(await can(db, "v", "audit.read_manager"), false);
});

test("who may change roles: H any (own too), V managers for others only, nobody else", async () => {
	const db = setup();
	const actor = async (k) => loadActor(adapter(db), mail(k), S);
	const [h, v, md] = await Promise.all(["h", "v", "md"].map(actor));
	assert.equal(canChangeRole(h, "TD", mid("plain")), true);
	assert.equal(canChangeRole(h, "PR", mid("plain")), true);
	assert.equal(canChangeRole(h, "TR", mid("h")), true);
	assert.equal(canChangeRole(h, "H", mid("h")), true);
	assert.equal(canChangeRole(v, "PR", mid("plain")), true);
	assert.equal(canChangeRole(v, "MM", mid("plain")), true);
	for (const role of BOARD) assert.equal(canChangeRole(v, role, mid("plain")), false, role);
	assert.equal(canChangeRole(v, "PR", mid("v")), false);
	assert.equal(canChangeRole(v, "V", mid("v")), false);
	assert.equal(canChangeRole(md, "PR", mid("plain")), false);
	assert.equal(canChangeRole(h, "EV", mid("plain")), false);
	assert.equal(canChangeRole(null, "PR", mid("plain")), false);
	assert.equal(decide(await actor("gone"), "audit.read_all").status, "inactive");
	// H taking back their own H: allowed by the check, kept by the SQL while they're the last one.
	runBatch(db, revokeRole({ memberId: mid("h"), season: S, role: "H", by: mid("h"), at: AT, writeId: wid() }));
	assert.equal(await isH(db, "h"), true);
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

// ── FA-C03: the last usable president ────────────────────────────────────────────

test("FA-C03: the only president can't be revoked, made inactive, lose the last address or be purged", async () => {
	const db = setup();
	const before = dump(db);
	runBatch(db, revokeRole({ memberId: mid("h"), season: S, role: "H", by: mid("v"), at: AT, writeId: wid() }));
	runBatch(db, setTerm({ memberId: mid("h"), season: S, status: "inactive", from: "active", by: mid("v"), at: AT, writeId: wid() }));
	runBatch(db, removeEmail({ memberId: mid("h"), email: mail("h"), season: S, by: mid("v"), at: AT, writeId: wid() }));
	runBatch(db, purgeMember({ memberId: mid("h"), reasonCode: "request", season: S, by: mid("h"), at: AT, writeId: wid() }));
	const strip = (s) => JSON.parse(s).slice(0, -1); // write_claims grows by one row per batch
	assert.deepEqual(strip(dump(db)), strip(before));
	assert.equal(await isH(db, "h"), true);
});

test("FA-C03: a second president only counts while usable (active, not purged, with an address)", async () => {
	for (const spoil of [
		(db) => runBatch(db, setTerm({ memberId: mid("h2"), season: S, status: "inactive", from: "active", by: mid("h"), at: AT, writeId: wid() })),
		(db) => runBatch(db, removeEmail({ memberId: mid("h2"), email: mail("h2"), season: S, by: mid("h"), at: AT, writeId: wid() })),
		(db) => runBatch(db, purgeMember({ memberId: mid("h2"), reasonCode: "request", season: S, by: mid("h"), at: AT, writeId: wid() })),
	]) {
		const db = setup({ h: ["H"], h2: ["H"], v: ["V"] });
		spoil(db);
		assert.equal(await isH(db, "h2"), false);
		runBatch(db, revokeRole({ memberId: mid("h"), season: S, role: "H", by: mid("h"), at: AT, writeId: wid() }));
		runBatch(db, setTerm({ memberId: mid("h"), season: S, status: "inactive", from: "active", by: mid("v"), at: AT, writeId: wid() }));
		runBatch(db, removeEmail({ memberId: mid("h"), email: mail("h"), season: S, by: mid("v"), at: AT, writeId: wid() }));
		assert.equal(await isH(db, "h"), true);
	}
});

test("FA-C03: mixed order — two presidents, changes one after another never leave none", async () => {
	const db = setup({ h: ["H"], h2: ["H"] });
	runBatch(db, removeEmail({ memberId: mid("h2"), email: mail("h2"), season: S, by: mid("h"), at: AT, writeId: wid() })); // h2 had another usable H: allowed
	assert.equal(await isH(db, "h2"), false);
	runBatch(db, revokeRole({ memberId: mid("h"), season: S, role: "H", by: mid("h"), at: AT, writeId: wid() })); // refused
	runBatch(db, addEmail({ memberId: mid("h2"), email: "h2-new@example.test", by: mid("h"), at: AT, writeId: wid() }));
	runBatch(db, revokeRole({ memberId: mid("h"), season: S, role: "H", by: mid("h2"), at: AT, writeId: wid() })); // now allowed
	assert.equal(await isH(db, "h"), false);
	assert.equal(await isH(db, "h2", S, "h2-new@example.test"), true);
	runBatch(db, setTerm({ memberId: mid("h2"), season: S, status: "inactive", from: "active", by: mid("h2"), at: AT, writeId: wid() })); // refused
	assert.equal(await isH(db, "h2", S, "h2-new@example.test"), true);
});

test("FA-C03: what stays allowed — a second address, a non-usable president, other roles", async () => {
	const db = setup({ h: ["H"], v: ["V"], old: ["H"] });
	runBatch(db, addEmail({ memberId: mid("h"), email: "h-new@example.test", by: mid("h"), at: AT, writeId: wid() }));
	runBatch(db, removeEmail({ memberId: mid("h"), email: mail("h"), season: S, by: mid("h"), at: AT, writeId: wid() }));
	assert.equal(count(db, "SELECT COUNT(*) FROM member_emails WHERE member_id = ? AND removed_at IS NULL", mid("h")), 1);
	runBatch(db, revokeRole({ memberId: mid("v"), season: S, role: "V", by: mid("h"), at: AT, writeId: wid() }));
	assert.equal(count(db, "SELECT COUNT(*) FROM role_grants WHERE role = 'V' AND revoked_at IS NULL"), 0);
	runBatch(db, setTerm({ memberId: mid("old"), season: S, status: "inactive", from: "active", by: mid("h"), at: AT, writeId: wid() }));
	runBatch(db, revokeRole({ memberId: mid("old"), season: S, role: "H", by: mid("h"), at: AT, writeId: wid() })); // not usable: no protection needed
	assert.equal(count(db, "SELECT COUNT(*) FROM role_grants WHERE member_id = ? AND role = 'H' AND revoked_at IS NULL", mid("old")), 0);
});

test("FA-C03: a past semester's only president never blocks clean-up in the current one", async () => {
	// FA26: the old president alone; SP27 (current): a new president. Nobody closed FA26.
	const db = setup({ newh: ["H"] });
	runBatch(db, createMember({ memberId: mid("oldh"), displayName: "Test oldh", email: mail("oldh"), season: "FA26", by: "setup", at: AT, writeId: wid() }));
	runBatch(db, grantRole({ memberId: mid("oldh"), season: "FA26", role: "H", by: "setup", at: AT, writeId: wid() }));
	assert.equal(await isH(db, "oldh", "FA26"), true);
	runBatch(db, removeEmail({ memberId: mid("oldh"), email: mail("oldh"), season: S, by: mid("newh"), at: AT, writeId: wid() }));
	assert.equal(count(db, "SELECT COUNT(*) FROM member_emails WHERE member_id = ? AND removed_at IS NULL", mid("oldh")), 0);
	const db2 = setup({ newh: ["H"] });
	runBatch(db2, createMember({ memberId: mid("oldh"), displayName: "Test oldh", email: mail("oldh"), season: "FA26", by: "setup", at: AT, writeId: wid() }));
	runBatch(db2, grantRole({ memberId: mid("oldh"), season: "FA26", role: "H", by: "setup", at: AT, writeId: wid() }));
	runBatch(db2, purgeMember({ memberId: mid("oldh"), reasonCode: "expired", season: S, by: mid("newh"), at: AT, writeId: wid() }));
	assert.equal(count(db2, "SELECT COUNT(*) FROM members WHERE member_id = ? AND purged_at IS NOT NULL", mid("oldh")), 1);
	// Changes named for FA26 itself still keep FA26's only president (the semester is not closed by anyone here).
	const db3 = setup({ newh: ["H"] });
	runBatch(db3, createMember({ memberId: mid("oldh"), displayName: "Test oldh", email: mail("oldh"), season: "FA26", by: "setup", at: AT, writeId: wid() }));
	runBatch(db3, grantRole({ memberId: mid("oldh"), season: "FA26", role: "H", by: "setup", at: AT, writeId: wid() }));
	runBatch(db3, revokeRole({ memberId: mid("oldh"), season: "FA26", role: "H", by: mid("newh"), at: AT, writeId: wid() }));
	assert.equal(await isH(db3, "oldh", "FA26"), true);
});

// ── FA-C01: the deletion ledger ──────────────────────────────────────────────────

test("purge removes personal details, keeps the id, and is logged without them", async () => {
	const db = setup();
	runBatch(db, setTerm({ memberId: mid("plain"), season: "FA27", status: "inactive", from: null, by: mid("h"), at: AT, writeId: wid() }));
	db.prepare("UPDATE member_terms SET reason = 'free text' WHERE member_id = ?").run(mid("plain"));
	runBatch(db, purgeMember({ memberId: mid("plain"), reasonCode: "request", season: S, by: mid("h"), at: AT, writeId: wid() }));
	const row = db.prepare("SELECT display_name, purged_at FROM members WHERE member_id = ?").get(mid("plain"));
	assert.equal(row.display_name, null);
	assert.equal(row.purged_at, AT);
	assert.equal(count(db, "SELECT COUNT(*) FROM member_emails WHERE member_id = ?", mid("plain")), 0);
	assert.equal(count(db, "SELECT COUNT(*) FROM member_terms WHERE reason IS NOT NULL AND member_id = ?", mid("plain")), 0);
	assert.equal(await can(db, "plain", "applications.answers.read"), false);
	const ledger = db.prepare(LEDGER_EXPORT_SQL).all().map((r) => ({ ...r }));
	assert.deepEqual(ledger, [{ subject_type: "member", subject_id: mid("plain"), reason_code: "request", done_at: AT, done_by: mid("h") }]);
	const auditsBefore = audits(db);
	runBatch(db, purgeMember({ memberId: mid("plain"), reasonCode: "request", season: S, by: mid("h"), at: AT, writeId: wid() }));
	assert.equal(audits(db), auditsBefore);
	assert.equal(count(db, "SELECT COUNT(*) FROM deletion_ledger"), 1);
});

function purgedLedger() {
	const live = setup();
	runBatch(live, purgeMember({ memberId: mid("cl"), reasonCode: "expired", season: S, by: mid("h"), at: AT, writeId: wid() }));
	const exported = live.prepare(LEDGER_EXPORT_SQL).all().map((r) => ({ ...r }));
	assert.ok(!JSON.stringify(exported).includes("@"));
	return exported;
}

test("FA-C01: reapplied to an older restore — details gone, original time and person kept, reapply in the audit", () => {
	const exported = purgedLedger();
	const restored = setup(); // stands in for a backup taken before the purge
	assert.equal(count(restored, "SELECT COUNT(*) FROM member_emails WHERE member_id = ?", mid("cl")), 1);
	for (const batch of reapplyLedger(exported, { by: mid("v"), at: LATER, nextWriteId: wid })) runBatch(restored, batch);
	assert.equal(count(restored, "SELECT COUNT(*) FROM member_emails WHERE member_id = ?", mid("cl")), 0);
	assert.equal(restored.prepare("SELECT purged_at FROM members WHERE member_id = ?").get(mid("cl")).purged_at, LATER);
	assert.deepEqual(restored.prepare(LEDGER_EXPORT_SQL).all().map((r) => ({ ...r })), exported);
	const re = restored.prepare("SELECT at, actor, action, target_id FROM audit_log WHERE action = 'member.purge.reapply'").all().map((r) => ({ ...r }));
	assert.deepEqual(re, [{ at: LATER, actor: mid("v"), action: "member.purge.reapply", target_id: mid("cl") }]);
});

test("FA-C01: reapplied where the member doesn't exist — the ledger row is still kept", () => {
	const exported = purgedLedger();
	const older = setup({ h: ["H"] });
	for (const batch of reapplyLedger(exported, { by: mid("h"), at: LATER, nextWriteId: wid })) runBatch(older, batch);
	assert.deepEqual(older.prepare(LEDGER_EXPORT_SQL).all().map((r) => ({ ...r })), exported);
	assert.equal(count(older, "SELECT COUNT(*) FROM members WHERE member_id = ?", mid("cl")), 0);
	assert.equal(count(older, "SELECT COUNT(*) FROM audit_log WHERE action = 'member.purge.reapply'"), 1);
});

test("FA-C01: applying the same ledger again (or to the live copy) changes nothing", () => {
	const exported = purgedLedger();
	for (const db of [setup(), setup({ h: ["H"] })]) {
		for (const batch of reapplyLedger(exported, { by: mid("h"), at: LATER, nextWriteId: wid })) runBatch(db, batch);
		const once = dump(db);
		for (const batch of reapplyLedger(exported, { by: mid("h"), at: "2027-03-01T00:00:00Z", nextWriteId: wid })) runBatch(db, batch);
		const strip = (s) => JSON.parse(s).slice(0, -1);
		assert.deepEqual(strip(dump(db)), strip(once));
	}
	assert.throws(() => reapplyEntry({ subject_type: "member", subject_id: mid("cl") }, { by: mid("h"), at: LATER, writeId: wid() }));
});

test("FA-C01: reapply is not stopped by the president guard (the removal was already approved)", () => {
	const restored = setup({ h: ["H"] });
	const entry = { subject_type: "member", subject_id: mid("h"), reason_code: "request", done_at: AT, done_by: mid("h2") };
	runBatch(restored, reapplyEntry(entry, { by: mid("h"), at: LATER, writeId: wid() }));
	assert.equal(count(restored, "SELECT COUNT(*) FROM member_emails WHERE member_id = ?", mid("h")), 0);
});

// ── FA-C04: write ids, resends, outcome ──────────────────────────────────────────

test("FA-C04: a reused write id rolls the whole batch back, whatever it would have done", async () => {
	const db = setup();
	const w = wid();
	runBatch(db, grantRole({ memberId: mid("plain"), season: S, role: "PR", by: mid("h"), at: AT, writeId: w }));
	assert.equal(await writeOutcome(adapter(db), w), "applied");
	const before = dump(db);
	const reuse = [
		grantRole({ memberId: mid("plain"), season: S, role: "PR", by: mid("h"), at: AT, writeId: w }), // would be a no-op
		grantRole({ memberId: mid("plain"), season: S, role: "CL", by: mid("h"), at: AT, writeId: w }), // would change
		assign({ memberId: mid("plain"), season: S, kind: "contact", scope: "*", by: mid("h"), at: AT, writeId: w }), // other table
		createMember({ memberId: mid("new"), displayName: "Test new", email: mail("new"), season: S, by: mid("h"), at: AT, writeId: w }),
		purgeMember({ memberId: mid("plain"), reasonCode: "request", season: S, by: mid("h"), at: AT, writeId: w }),
		reapplyEntry({ subject_type: "member", subject_id: mid("plain"), reason_code: "request", done_at: AT, done_by: mid("h") }, { by: mid("h"), at: AT, writeId: w }),
	];
	for (const batch of reuse) assert.throws(() => runBatch(db, batch), /UNIQUE|PRIMARY KEY/);
	assert.equal(dump(db), before);
	assert.equal(await writeOutcome(adapter(db), w), "applied"); // still the first batch's answer, nothing new
});

test("FA-C04: resends with fresh ids change nothing and say so", async () => {
	const db = setup();
	const a = adapter(db);
	const first = [
		(w) => assign({ memberId: mid("pr"), season: S, kind: "intake", scope: "*", by: mid("h"), at: AT, writeId: w }),
		(w) => unassign({ memberId: mid("ev"), season: S, kind: "evaluator", scope: "Player", by: mid("h"), at: AT, writeId: w }),
		(w) => removeEmail({ memberId: mid("plain"), email: mail("plain"), season: S, by: mid("h"), at: AT, writeId: w }),
		(w) => purgeMember({ memberId: mid("mm"), reasonCode: "request", season: S, by: mid("h"), at: AT, writeId: w }),
	];
	for (const make of first) {
		const w1 = wid();
		runBatch(db, make(w1));
		assert.equal(await writeOutcome(a, w1), "applied");
		const before = [audits(db), count(db, "SELECT COUNT(*) FROM deletion_ledger"), dump(db).length];
		const w2 = wid();
		runBatch(db, make(w2)); // the same request again
		assert.equal(await writeOutcome(a, w2), "no_change");
		assert.deepEqual([audits(db), count(db, "SELECT COUNT(*) FROM deletion_ledger")], before.slice(0, 2));
	}
	assert.equal(await writeOutcome(a, "never-used"), "not_run");
	const refused = wid();
	runBatch(db, revokeRole({ memberId: mid("h"), season: S, role: "H", by: mid("h"), at: AT, writeId: refused }));
	assert.equal(await writeOutcome(a, refused), "no_change");
});
