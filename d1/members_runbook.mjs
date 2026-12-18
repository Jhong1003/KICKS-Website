// The president's own keys to kicks-members, now that there is no web recovery page.
// Makes SQL for the president to run with wrangler on their own computer (Cloudflare
// admin rights are theirs alone, so that is the last key). Korean steps:
// docs/members-runbook.md. This tool never runs wrangler and never writes inside the repo
// (the files hold a member id and, for the first president, an e-mail address).
//
//   node d1/members_runbook.mjs check --season SP27
//       prints one read-only SELECT: has an H ever been granted, is the database set up,
//       how many usable presidents the semester has, is recovery flagged. Run it with
//       wrangler d1 execute kicks-members --remote --command "<that SELECT>"
//   node d1/members_runbook.mjs first-president --season SP27 --name "<name>" --email <gmail> --out <dir outside the repo>
//       the first president, once: refused inside the SQL if an H was ever granted, the
//       database is set up, or the address is someone's. Writes <dir>/first-president.sql.
//   node d1/members_runbook.mjs grant-h --season SP27 --member <M_…> --out <dir outside the repo>
//       emergency: an existing member with a live address gets H (made active for that
//       semester first if they have no row for it; an inactive row stops it). Also
//       finishes a stopped first-president file, and fills in any audit row or
//       recovery_state a stopped file of this tool left out.
//   node d1/members_runbook.mjs clear-flag --current-season SP27 --out <dir outside the repo>
//       clears the old "recovery needed" flag (which shuts the staff APIs), only while
//       that semester — KICKS_CURRENT_SEASON's value — has a usable president.
//
// Every statement is guarded on its own (D1 does not promise a file is one transaction),
// so a stopped file can be followed by `check` and, if needed, `grant-h`. A file run a
// second time stops at its first statement (its write id is already claimed): make a new
// one instead. Audit rows carry ids and action codes only, actor 'setup'.
import { writeFileSync, mkdirSync, realpathSync, existsSync } from "node:fs";
import { resolve, join, sep, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { createMember, grantRole, setTerm, usableH } from "../src/lib/members/writes.js";
import { newMemberId, SEASON_RE } from "../src/lib/members/ops.js";
import { renderStatement, sqlLiteral } from "../src/lib/members/restore.js";

const REPO = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const MEMBER_RE = /^M_[0-9A-Z]{16}$/;
const EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;
const writeId = () => `runbook-${[...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;

/** A guard added to the first INSERT of a builder's statements (its own WHERE stays). */
function guardFirstInsert(statements, extra, which = /^\s*INSERT INTO (members|role_grants)\b/) {
	let done = false;
	return statements.map(([sql, params]) => {
		if (done || !which.test(sql)) return [sql, params];
		done = true;
		return [`${sql}\n\t\t    AND ${extra}`, params];
	});
}

/**
 * The SQL text of one file: each statement on its own, literals in place of ?N. An audit
 * row is skipped when its write id already has one (another file's repairs got there
 * first), so that never stops this file.
 */
export const fileStatements = (statements) => statements.map(([sql, params]) => {
	const text = /^\s*INSERT INTO audit_log\b/.test(sql) && /\?6\)\s*$/.test(sql) ? `${sql} AND NOT EXISTS (SELECT 1 FROM audit_log seen WHERE seen.write_id = ?6)` : sql;
	return renderStatement({ sql: text, params }).replace(/;?\s*$/, ";");
});
const render = (statements) => fileStatements(statements).join("\n\n") + "\n";

export function checkSql(season) {
	if (!SEASON_RE.test(season ?? "")) throw new Error("season must look like SP27 or FA27");
	return `SELECT
	(SELECT COUNT(*) FROM role_grants WHERE role = 'H') AS h_ever_granted,
	(SELECT COUNT(*) FROM recovery_state) AS set_up,
	(SELECT COUNT(DISTINCT member_id) FROM role_grants p WHERE ${usableH("= p.member_id", `'${season}'`)}) AS usable_presidents,
	(SELECT COUNT(*) FROM recovery_state WHERE needs_recovery_since IS NOT NULL) AS recovery_flagged,
	(${MISSING_AUDIT_COUNT}) AS missing_audit`;
}

// Rows this tool wrote whose audit row is missing (a file that stopped between the two).
const RUNBOOK_ROWS = [
	["members", "created_at", "'member.create'"],
	["member_terms", "changed_at", "'term.' || status"],
	["role_grants", "granted_at", "'role.grant.' || role"],
];
const MISSING_AUDIT_COUNT = `SELECT COUNT(DISTINCT write_id) FROM (${RUNBOOK_ROWS.map(([t]) => `SELECT write_id FROM ${t}`).join(" UNION ALL ")})
	WHERE write_id LIKE 'runbook-%' AND write_id NOT IN (SELECT write_id FROM audit_log)`;

/**
 * Finishes what a stopped file left: the missing audit rows of this tool's own writes
 * (same write id, the row's own time) and recovery_state once a president exists. Safe
 * to run any number of times.
 */
const repairs = (at) => [
	...RUNBOOK_ROWS.map(([table, time, action]) => [
		`INSERT INTO audit_log (at, actor, action, target_type, target_id, write_id)
		 SELECT ${time}, 'setup', ${action}, 'member', member_id, write_id FROM ${table}
		 WHERE write_id LIKE 'runbook-%' AND write_id NOT IN (SELECT write_id FROM audit_log)
		 GROUP BY write_id`, []]),
	[`INSERT INTO recovery_state (id, initialized_at, operator_member)
	  SELECT 1, ?1, member_id FROM role_grants WHERE role = 'H' AND revoked_at IS NULL AND NOT EXISTS (SELECT 1 FROM recovery_state)
	  ORDER BY granted_at LIMIT 1`, [at]],
];

const NO_PRESIDENT_YET = "NOT EXISTS (SELECT 1 FROM role_grants WHERE role = 'H') AND NOT EXISTS (SELECT 1 FROM recovery_state)";

export function firstPresidentStatements({ season, name, email, at = new Date().toISOString(), memberId = newMemberId() }) {
	if (!SEASON_RE.test(season ?? "")) throw new Error("season must look like SP27 or FA27");
	const display = String(name ?? "").trim();
	if (!display || display.length > 50 || /[\u0000-\u001f\u007f]/.test(display)) throw new Error("name: 1-50 characters");
	const address = String(email ?? "").trim().toLowerCase();
	if (!EMAIL_RE.test(address) || address.length > 254) throw new Error("email: one plain address");
	const w1 = writeId(), w2 = writeId();
	const create = guardFirstInsert(createMember({ memberId, displayName: display, email: address, season, by: "setup", at, writeId: w1 }),
		`${NO_PRESIDENT_YET}
		    AND NOT EXISTS (SELECT 1 FROM member_emails WHERE email = ${sqlLiteral(address)} AND removed_at IS NULL)`);
	// Checked again here: two first-president files run side by side give one president.
	const grant = guardFirstInsert(grantRole({ memberId, season, role: "H", by: "setup", at, writeId: w2 }),
		`EXISTS (SELECT 1 FROM members WHERE member_id = ?1 AND write_id = ${sqlLiteral(w1)})
		    AND EXISTS (SELECT 1 FROM member_terms WHERE member_id = ?1 AND season = ?2 AND status = 'active')
		    AND ${NO_PRESIDENT_YET}`);
	const state = ["INSERT INTO recovery_state (id, initialized_at, operator_member) SELECT 1, ?1, ?2 WHERE NOT EXISTS (SELECT 1 FROM recovery_state) AND EXISTS (SELECT 1 FROM role_grants WHERE member_id = ?2 AND role = 'H' AND write_id = ?3)",
		[at, memberId, w2]];
	return { memberId, statements: [...create, ...grant, state, ...repairs(at)] };
}

/**
 * Emergency: an existing member gets H for `season`. A member with no row for that
 * semester is made active first (only with a live address; an `inactive` row is left
 * alone and stops it). Then the repairs. Never clears the recovery flag (clear-flag).
 */
export function grantHStatements({ season, memberId, at = new Date().toISOString() }) {
	if (!SEASON_RE.test(season ?? "")) throw new Error("season must look like SP27 or FA27");
	if (!MEMBER_RE.test(memberId ?? "")) throw new Error("member: an id like M_ and 16 characters 0-9A-Z");
	const live = "EXISTS (SELECT 1 FROM member_emails WHERE member_id = ?1 AND removed_at IS NULL)";
	const term = guardFirstInsert(setTerm({ memberId, season, status: "active", from: null, by: "setup", at, writeId: writeId() }), live, /^\s*INSERT INTO member_terms\b/);
	const grant = guardFirstInsert(grantRole({ memberId, season, role: "H", by: "setup", at, writeId: writeId() }),
		`EXISTS (SELECT 1 FROM member_terms WHERE member_id = ?1 AND season = ?2 AND status = 'active') AND ${live}`);
	return { statements: [...term, ...grant, ...repairs(at)] };
}

/** Clears the old "recovery needed" flag, only while `current` (KICKS_CURRENT_SEASON) has a usable president. */
export function clearFlagStatements({ current }) {
	if (!SEASON_RE.test(current ?? "")) throw new Error("current season must look like SP27 or FA27");
	return { statements: [[`UPDATE recovery_state SET needs_recovery_since = NULL WHERE needs_recovery_since IS NOT NULL AND ${usableH("IS NOT NULL", "?1")}`, [current]]] };
}

/** Refuses any folder inside this repository, before anything is made. */
function outDir(path) {
	if (!path) throw new Error("--out <folder outside the repo> is needed");
	const inRepo = (real) => real === REPO || real.startsWith(REPO + sep);
	const dir = resolve(path);
	let existing = dir;
	while (!existsSync(existing)) existing = dirname(existing);
	if (inRepo(join(realpathSync(existing), relative(existing, dir)))) throw new Error("--out must be outside the repository");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const real = realpathSync(dir);
	if (inRepo(real)) throw new Error("--out must be outside the repository");
	return real;
}

function writeFile(dir, name, text) {
	const file = join(dir, name);
	if (existsSync(file)) throw new Error(`${name} is already there: pick a new folder`);
	writeFileSync(file, text, { mode: 0o600, flag: "wx" });
	return file;
}

function main(argv) {
	const [cmd, ...rest] = argv;
	const opt = {};
	for (let i = 0; i < rest.length; i += 2) {
		if (!rest[i]?.startsWith("--") || rest[i + 1] == null) throw new Error(`unexpected argument ${rest[i] ?? ""}`);
		opt[rest[i].slice(2)] = rest[i + 1];
	}
	if (cmd === "check") {
		console.log(checkSql(opt.season).replace(/\s+/g, " "));
		return;
	}
	if (cmd === "first-president") {
		const { memberId, statements } = firstPresidentStatements({ season: opt.season, name: opt.name, email: opt.email });
		const file = writeFile(outDir(opt.out), "first-president.sql", render(statements));
		console.log(`wrote ${file}\nmember id: ${memberId}\nnext: wrangler d1 execute kicks-members --remote --file <that file>, then the check above`);
		return;
	}
	if (cmd === "grant-h") {
		const { statements } = grantHStatements({ season: opt.season, memberId: opt.member });
		const file = writeFile(outDir(opt.out), "grant-h.sql", render(statements));
		console.log(`wrote ${file}\nnext: wrangler d1 execute kicks-members --remote --file <that file>, then the check above`);
		return;
	}
	if (cmd === "clear-flag") {
		const { statements } = clearFlagStatements({ current: opt["current-season"] });
		const file = writeFile(outDir(opt.out), "clear-flag.sql", render(statements));
		console.log(`wrote ${file}\nnext: wrangler d1 execute kicks-members --remote --file <that file>, then the check above`);
		return;
	}
	throw new Error("commands: check, first-president, grant-h, clear-flag (see the top of this file)");
}

if (import.meta.url === `file://${process.argv[1]}`) {
	try {
		main(process.argv.slice(2));
	} catch (e) {
		console.error(`stopped: ${e.message}`);
		process.exit(2);
	}
}
