// The president's SQL keys (d1/members_runbook.mjs) run statement by statement, the way
// `wrangler d1 execute --file` does, against SQLite with every migrations-members file.
// Made-up people only. Run: node --test tests/members-runbook.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync, mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { checkSql, firstPresidentStatements, grantHStatements, clearFlagStatements, fileStatements } from "../d1/members_runbook.mjs";
import { createMember, setTerm } from "../src/lib/members/writes.js";

const MIGRATIONS = new URL("../migrations-members/", import.meta.url);
const S = "SP27";
const AT = "2026-12-18T12:00:00Z";

function fresh() {
	const db = new DatabaseSync(":memory:");
	db.exec("PRAGMA foreign_keys = ON");
	for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) db.exec(readFileSync(new URL(f, MIGRATIONS), "utf8"));
	return db;
}
/** Like wrangler running a file: one statement at a time, stopping at the first error. */
function runFile(db, statements) {
	for (const text of fileStatements(statements)) db.exec(text);
}
const run = (db, statements) => { for (const [sql, params] of statements) db.prepare(sql).run(...params); };
const check = (db) => db.prepare(checkSql(S)).get();

test("first president: once, on an empty database; a second file or a taken address does nothing", () => {
	const db = fresh();
	assert.deepEqual({ ...check(db) }, { h_ever_granted: 0, set_up: 0, usable_presidents: 0, recovery_flagged: 0, missing_audit: 0 });
	const { memberId, statements } = firstPresidentStatements({ season: S, name: "Test H", email: "Pres@Example.test ", at: AT });
	runFile(db, statements);
	assert.deepEqual({ ...check(db) }, { h_ever_granted: 1, set_up: 1, usable_presidents: 1, recovery_flagged: 0, missing_audit: 0 });
	assert.equal(db.prepare("SELECT email FROM member_emails WHERE member_id = ?").get(memberId).email, "pres@example.test");
	assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE actor = 'setup'").get().n, 2, "member.create and role.grant.H");
	assert.equal(db.prepare("SELECT operator_member FROM recovery_state").get().operator_member, memberId);
	// The same file again stops at its first statement (write id taken): nothing changes.
	assert.throws(() => runFile(db, statements));
	// A new file for someone else: refused inside the SQL (an H was granted, set up).
	runFile(db, firstPresidentStatements({ season: S, name: "Other", email: "other@example.test", at: AT }).statements);
	assert.equal(db.prepare("SELECT COUNT(*) AS n FROM members").get().n, 1);
	assert.equal(check(db).usable_presidents, 1);
});

test("first president refused where someone already has the address", () => {
	const db = fresh();
	run(db, createMember({ memberId: "M_X000000000000000", displayName: "X", email: "taken@example.test", season: S, by: "setup", at: AT, writeId: "w1" }));
	runFile(db, firstPresidentStatements({ season: S, name: "Test H", email: "taken@example.test", at: AT }).statements);
	assert.equal(db.prepare("SELECT COUNT(*) AS n FROM members").get().n, 1);
	assert.equal(check(db).h_ever_granted, 0);
});

test("grant-h: an active member with a live address gets H; finishes a stopped first-president file", () => {
	const db = fresh();
	// A first-president file that stopped right after creating the member.
	const { memberId, statements } = firstPresidentStatements({ season: S, name: "Test H", email: "h@example.test", at: AT });
	const stop = statements.findIndex(([sql]) => /INSERT INTO role_grants/.test(sql)) - 1; // before the grant's own claim
	runFile(db, statements.slice(0, stop));
	assert.equal(check(db).usable_presidents, 0);
	runFile(db, grantHStatements({ season: S, memberId, at: AT }).statements);
	assert.equal(check(db).usable_presidents, 1);
	// Marked inactive that semester, or unknown: nothing.
	run(db, createMember({ memberId: "M_Y000000000000000", displayName: "Y", email: "y@example.test", season: "FA26", by: "setup", at: AT, writeId: "w2" }));
	run(db, setTerm({ memberId: "M_Y000000000000000", season: S, status: "inactive", from: null, by: "setup", at: AT, writeId: "w2b" }));
	runFile(db, grantHStatements({ season: S, memberId: "M_Y000000000000000", at: AT }).statements);
	runFile(db, grantHStatements({ season: S, memberId: "M_Z000000000000000", at: AT }).statements);
	assert.equal(db.prepare("SELECT COUNT(*) AS n FROM role_grants WHERE role = 'H'").get().n, 1);
	// No row for that semester at all: made active, then H.
	run(db, createMember({ memberId: "M_W000000000000000", displayName: "W", email: "w@example.test", season: "FA26", by: "setup", at: AT, writeId: "w2c" }));
	runFile(db, grantHStatements({ season: S, memberId: "M_W000000000000000", at: AT }).statements);
	assert.equal(check(db).usable_presidents, 2);
});

test("clear-flag: only while the current semester has a usable president", () => {
	const db = fresh();
	const first = firstPresidentStatements({ season: S, name: "Test H", email: "h@example.test", at: AT });
	runFile(db, first.statements);
	run(db, createMember({ memberId: "M_V000000000000000", displayName: "V", email: "v@example.test", season: S, by: "setup", at: AT, writeId: "w3" }));
	// The president's grant taken back by hand with the flag set (as the old lockout did).
	db.exec("UPDATE role_grants SET revoked_at = '2026-12-18T13:00:00Z', revoked_by = 'setup' WHERE role = 'H'");
	db.exec("UPDATE recovery_state SET needs_recovery_since = '2026-12-18T13:00:00Z'");
	assert.equal(check(db).usable_presidents, 0);
	runFile(db, clearFlagStatements({ current: S }).statements);
	assert.equal(check(db).recovery_flagged, 1, "no president yet: the flag stays");
	// A president for the next semester does not clear it for this one.
	run(db, setTerm({ memberId: "M_V000000000000000", season: "FA27", status: "active", from: null, by: "setup", at: AT, writeId: "w5" }));
	runFile(db, grantHStatements({ season: "FA27", memberId: "M_V000000000000000", at: AT }).statements);
	runFile(db, clearFlagStatements({ current: S }).statements);
	assert.equal(check(db).recovery_flagged, 1, "grant-h never clears it; FA27's president doesn't count for SP27");
	runFile(db, grantHStatements({ season: S, memberId: "M_V000000000000000", at: AT }).statements);
	assert.equal(check(db).recovery_flagged, 1, "grant-h never clears it");
	runFile(db, clearFlagStatements({ current: S }).statements);
	assert.deepEqual({ ...check(db) }, { h_ever_granted: 3, set_up: 1, usable_presidents: 1, recovery_flagged: 0, missing_audit: 0 });
});

test("check: next semester's presidents counted on their own (before switching KICKS_CURRENT_SEASON)", () => {
	const db = fresh();
	runFile(db, firstPresidentStatements({ season: S, name: "Test H", email: "h@example.test", at: AT }).statements);
	assert.equal(db.prepare(checkSql("FA27")).get().usable_presidents, 0, "no FA27 president yet: switching now locks everyone out");
	const id = db.prepare("SELECT member_id FROM members").get().member_id;
	run(db, setTerm({ memberId: id, season: "FA27", status: "active", from: null, by: id, at: AT, writeId: "w4" }));
	runFile(db, grantHStatements({ season: "FA27", memberId: id, at: AT }).statements);
	assert.equal(db.prepare(checkSql("FA27")).get().usable_presidents, 1);
});

test("two first-president files run side by side: one president", () => {
	const db = fresh();
	const a = firstPresidentStatements({ season: S, name: "A", email: "a@example.test", at: AT }).statements;
	const b = firstPresidentStatements({ season: S, name: "B", email: "b@example.test", at: AT }).statements;
	const cut = (st) => st.findIndex(([sql]) => /INSERT INTO role_grants/.test(sql)) - 1;
	runFile(db, a.slice(0, cut(a)));
	runFile(db, b.slice(0, cut(b)));
	runFile(db, a.slice(cut(a)));
	runFile(db, b.slice(cut(b)));
	assert.equal(db.prepare("SELECT COUNT(*) AS n FROM role_grants WHERE role = 'H'").get().n, 1);
	assert.equal(check(db).usable_presidents, 1);
});

test("a first-president file stopped after any statement: grant-h finishes it, audit and set-up included", () => {
	const probe = firstPresidentStatements({ season: S, name: "H", email: "h@example.test", at: AT });
	for (let stop = 1; stop < probe.statements.length; stop++) {
		const db = fresh();
		const { memberId, statements } = firstPresidentStatements({ season: S, name: "H", email: "h@example.test", at: AT });
		runFile(db, statements.slice(0, stop));
		const hasAddress = db.prepare("SELECT COUNT(*) AS n FROM member_emails WHERE member_id = ?").get(memberId).n === 1;
		if (!hasAddress) continue; // stopped before the address: nothing usable yet; a new first-president file starts over
		runFile(db, grantHStatements({ season: S, memberId, at: AT }).statements);
		const c = check(db);
		assert.deepEqual({ p: c.usable_presidents, s: c.set_up, a: c.missing_audit }, { p: 1, s: 1, a: 0 }, `stopped after statement ${stop}`);
	}
	// Stopped before the address: a new first-president file still works.
	const db = fresh();
	runFile(db, probe.statements.slice(0, 2));
	runFile(db, firstPresidentStatements({ season: S, name: "H", email: "h@example.test", at: AT }).statements);
	assert.equal(check(db).usable_presidents, 1);
});

test("another file's repairs fill in an audit row first: the paused file still finishes", () => {
	const db = fresh();
	const a = firstPresidentStatements({ season: S, name: "A", email: "a@example.test", at: AT });
	const audit = a.statements.findIndex(([sql]) => /INSERT INTO audit_log/.test(sql));
	runFile(db, a.statements.slice(0, audit)); // member, address and term in; its audit not yet
	assert.equal(check(db).missing_audit, 1, "one write id missing its audit, counted once");
	runFile(db, grantHStatements({ season: "FA27", memberId: "M_Q000000000000000", at: AT }).statements); // any file: its repairs run
	assert.equal(check(db).missing_audit, 0);
	runFile(db, a.statements.slice(audit)); // resumes: no UNIQUE stop
	assert.equal(check(db).usable_presidents, 1);
	assert.equal(check(db).missing_audit, 0);
});

test("the tool: bad input refused, files only outside the repo and never overwritten", () => {
	assert.throws(() => firstPresidentStatements({ season: "2027", name: "x", email: "a@b.co" }));
	assert.throws(() => firstPresidentStatements({ season: S, name: "", email: "a@b.co" }));
	assert.throws(() => firstPresidentStatements({ season: S, name: "x", email: "not an address" }));
	assert.throws(() => grantHStatements({ season: S, memberId: "M_short" }));
	assert.throws(() => checkSql("SP27'; DROP TABLE members; --"));
	const tool = new URL("../d1/members_runbook.mjs", import.meta.url).pathname;
	const node = (args) => { try { execFileSync(process.execPath, [tool, ...args], { stdio: "pipe" }); return 0; } catch (e) { return e.status; } };
	assert.equal(node(["grant-h", "--season", S, "--member", "M_A000000000000000", "--out", new URL("../d1/out-runbook-test", import.meta.url).pathname]), 2, "inside the repo: refused");
	assert.equal(existsSync(new URL("../d1/out-runbook-test", import.meta.url)), false, "no folder made inside the repo either");
	const dir = mkdtempSync(join(tmpdir(), "kicks-runbook-"));
	assert.equal(node(["grant-h", "--season", S, "--member", "M_A000000000000000", "--out", dir]), 0);
	assert.equal(node(["grant-h", "--season", S, "--member", "M_A000000000000000", "--out", dir]), 2, "never overwrites");
});
