// Applying kept deletions again after the members database is restored from an older
// copy (backup or Time Travel), so nothing removed comes back. Three lists, all ids,
// times and codes only, nothing about a person:
//   * members      — deletion_ledger (approved removals of a member's details), writes.js
//   * applications — application_deletions (whole applications deleted), submit.js
//   * records      — record_deletions (evaluation/contact records removed after the
//                    retention date, the application kept, 0008), intake.js
// Run as members, records, applications: a records entry puts its record_deletions row
// back only while the application is still there (the statement the database code shares),
// so an application deleted after its records were removed must go last, or the row with
// who removed the records and when would not come back. Applications and records use the statements the database code
// already uses (deletionReapplyStatements, recordReapplyStatements): each of their steps
// can be repeated on its own. Members use memberStatements below instead of writes.js's
// reapplyEntry, whose detail removals run only under the write id that marked the member
// purged: run as a file that stops after that mark, a rerun would leave the addresses.
//
// The live database is never written from here. For it, renderSqlFiles makes one SQL
// file per entry, which the president runs with wrangler (D1 does not document a whole
// file as one transaction, so each entry stands alone). Every statement can be repeated:
// a member already purged, an application already gone or records already removed change
// nothing more. Member and record files claim a fresh write id, so a file is never run
// twice as it is: when one stopped partway, render the lists again (new write ids) and
// run every new file. The audit row a stopped file did not reach is then written once,
// under the write id that file left on its rows. d1/members_restore.mjs is the command line.
import { LEDGER_EXPORT_SQL, RESTORED, usableH } from "./writes.js";
import { deletionReapplyStatements, exportDeletions } from "../application/submit.js";
import { recordReapplyStatements, exportRecordDeletions } from "../application/intake.js";

export const LISTS_KIND = "kicks-members-deletions";
export const LISTS_VERSION = 1;

const MEMBER_RE = /^M_[0-9A-Z]{16}$/;
const APP_RE = /^[0-9a-f]{32}$/;
// done_by may be 'setup' or a member id; done_at an ISO time. Nothing else is accepted,
// so a list can never carry free text into the SQL.
const BY_RE = /^(M_[0-9A-Z]{16}|setup)$/;
const AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
// Strings only (a regex test would turn ["M_…"] into "M_…"), and a real calendar time.
const isStr = (v, re) => typeof v === "string" && re.test(v);
const isTime = (v) => isStr(v, AT_RE) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().slice(0, 19) === v.slice(0, 19);
const REASONS = ["expired", "request"];

/** The three lists from a database (any object with D1's prepare/bind/all/first). */
export async function exportLists(db, { now = new Date().toISOString() } = {}) {
	const members = (await db.prepare(LEDGER_EXPORT_SQL).all()).results.map((r) => ({
		subject_type: r.subject_type, subject_id: r.subject_id, reason_code: r.reason_code, done_at: r.done_at, done_by: r.done_by,
	}));
	return {
		kind: LISTS_KIND, version: LISTS_VERSION, exportedAt: now,
		members, applications: await exportDeletions(db), records: await exportRecordDeletions(db),
	};
}

/**
 * Checks a lists object before anything is run: the exact shape, ids, times and codes,
 * no duplicates. Returns { ok: true, lists } (a clean copy) or { ok: false, problems }.
 */
export function checkLists(input) {
	const problems = [];
	const keys = ["kind", "version", "exportedAt", "members", "applications", "records"];
	if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, problems: ["not an object"] };
	// Unknown keys are counted, never echoed: a key could be anything.
	const unknown = Object.keys(input).filter((k) => !keys.includes(k)).length;
	if (unknown) problems.push(`unknown keys: ${unknown}`);
	if (input.kind !== LISTS_KIND) problems.push("kind");
	if (input.version !== LISTS_VERSION) problems.push("version");
	if (!isTime(input.exportedAt)) problems.push("exportedAt");
	for (const k of ["members", "applications", "records"]) if (!Array.isArray(input[k])) problems.push(`${k}: not a list`);
	if (problems.length) return { ok: false, problems };

	const seen = (list, key) => {
		const ids = list.map(key);
		return ids.length !== new Set(ids).size;
	};
	input.members.forEach((m, i) => {
		const exact = m && typeof m === "object" && Object.keys(m).sort().join() === "done_at,done_by,reason_code,subject_id,subject_type";
		if (!exact || m.subject_type !== "member" || !isStr(m.subject_id, MEMBER_RE) || !REASONS.includes(m.reason_code)
			|| !isTime(m.done_at) || !isStr(m.done_by, BY_RE)) problems.push(`members[${i}]`);
	});
	input.applications.forEach((id, i) => { if (!isStr(id, APP_RE)) problems.push(`applications[${i}]`); });
	input.records.forEach((r, i) => {
		const exact = r && typeof r === "object" && Object.keys(r).sort().join() === "doneAt,doneBy,submissionId";
		if (!exact || !isStr(r.submissionId, APP_RE) || !isTime(r.doneAt) || !isStr(r.doneBy, BY_RE)) problems.push(`records[${i}]`);
	});
	if (problems.length) return { ok: false, problems };
	if (seen(input.members, (m) => m.subject_id)) problems.push("members: duplicate");
	if (seen(input.applications, (id) => id)) problems.push("applications: duplicate");
	if (seen(input.records, (r) => r.submissionId)) problems.push("records: duplicate");
	if (problems.length) return { ok: false, problems };
	return { ok: true, lists: structuredClone(input) };
}

const checkBy = (by) => { if (!isStr(by, MEMBER_RE)) throw new Error("by: the member id of the president applying the lists"); };
const checked = (lists) => {
	const c = checkLists(lists);
	if (!c.ok) throw new Error(`lists: ${c.problems.join(", ")}`);
	return c.lists;
};

/**
 * One kept member removal, every step safe to repeat on its own (a file may stop partway):
 * the ledger row first (original reason, when and who; kept if there), then the details
 * go whatever state they are in — the member is on the approved list — and the member row
 * is marked last. The audit row ('member.purge.reapply', ids only) is written once for a
 * reapply that changed the member row or added the ledger row, even when the file that
 * made the change stopped before it. Same end state as purgeMember.
 */
export function memberStatements(m, { by, at, writeId: w }) {
	return [
		{ sql: "INSERT INTO write_claims (write_id, at) VALUES (?1, ?2)", params: [w, at] },
		{ sql: `INSERT INTO deletion_ledger (subject_type, subject_id, reason_code, done_at, done_by, write_id)
			SELECT 'member', ?1, ?2, ?3, ?4, ?5
			WHERE NOT EXISTS (SELECT 1 FROM deletion_ledger WHERE subject_type = 'member' AND subject_id = ?1)`,
			params: [m.subject_id, m.reason_code, m.done_at, m.done_by, w] },
		// Player links and anything waiting under their account or address (0010), while the
		// address rows that lead to it are still there; the purge trigger may not run here.
		{ sql: "DELETE FROM member_players WHERE member_id = ?1", params: [m.subject_id] },
		// Their "coming this week?" answers (0011), as the purge trigger does.
		{ sql: "DELETE FROM rsvp WHERE member_id = ?1", params: [m.subject_id] },
		// Their drawn character (0020), as its purge trigger does.
		{ sql: "DELETE FROM member_characters WHERE member_id = ?1", params: [m.subject_id] },
		{ sql: "DELETE FROM member_originals WHERE member_id = ?1", params: [m.subject_id] }, // 0021
		{ sql: "DELETE FROM member_managers WHERE member_id = ?1", params: [m.subject_id] }, // 0026
		...["join_tickets", "join_requests"].map((t) => ({ sql: `DELETE FROM ${t} WHERE sub IN (SELECT sub FROM login_identities WHERE member_id = ?1)
			OR email IN (SELECT email FROM member_emails WHERE member_id = ?1)`, params: [m.subject_id] })),
		{ sql: "DELETE FROM member_emails WHERE member_id = ?1", params: [m.subject_id] },
		{ sql: "UPDATE member_terms SET reason = NULL WHERE member_id = ?1 AND reason IS NOT NULL", params: [m.subject_id] },
		{ sql: `UPDATE role_grants SET revoked_at = coalesce(revoked_at, ?2), revoked_by = coalesce(revoked_by, ?3), revoke_reason = NULL
			WHERE member_id = ?1 AND (revoked_at IS NULL OR revoke_reason IS NOT NULL)`, params: [m.subject_id, at, by] },
		{ sql: "UPDATE assignments SET revoked_at = ?2, revoked_by = ?3 WHERE member_id = ?1 AND revoked_at IS NULL", params: [m.subject_id, at, by] },
		{ sql: `UPDATE members SET display_name = NULL, purged_at = coalesce(purged_at, ?2), write_id = ?3
			WHERE member_id = ?1 AND (purged_at IS NULL OR display_name IS NOT NULL)`, params: [m.subject_id, at, w] },
		// One audit row per reapply, under the write id it left on the member row or the
		// ledger row (this run's, or an earlier run's that stopped before its audit row):
		// only a write id with no audit row yet, and only while no reapply row covers either.
		{ sql: `INSERT INTO audit_log (at, actor, action, target_type, target_id, write_id)
			SELECT ?1, ?2, 'member.purge.reapply', 'member', ?3, x.w
			FROM (SELECT write_id AS w, 1 AS o FROM members WHERE member_id = ?3
			      UNION ALL SELECT write_id, 2 FROM deletion_ledger WHERE subject_type = 'member' AND subject_id = ?3) x
			WHERE x.w IS NOT NULL AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.write_id = x.w)
			  AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.action = 'member.purge.reapply' AND a.target_id = ?3 AND a.write_id IN (
			      SELECT write_id FROM members WHERE member_id = ?3 UNION SELECT write_id FROM deletion_ledger WHERE subject_type = 'member' AND subject_id = ?3))
			ORDER BY x.o LIMIT 1`,
			params: [at, by, m.subject_id] },
	];
}

/** SQL: the copy is marked, and nobody was let in after the mark (an older mark the copy brought may not cover everyone). */
const COPY_MARKED = `EXISTS (SELECT 1 FROM audit_log WHERE action = '${RESTORED}'
	AND audit_id > (SELECT coalesce(max(audit_id), 0) FROM audit_log WHERE action = 'member.create'))`;
// Links made by name alone (join.js) that the copy brought, or that were made before it was marked.
const COPY_AUTO_LINKS = `SELECT p.link_id FROM member_players p JOIN audit_log l ON l.write_id = p.write_id WHERE p.linked_by = 'auto' AND p.unlinked_at IS NULL
	AND l.audit_id < (SELECT max(audit_id) FROM audit_log WHERE action = '${RESTORED}')`;

/**
 * The last step after the lists: every join request and ticket of the copy goes (0010). One
 * may have been refused since the copy was made, and no list says which; people ask again.
 * And the copy is marked, so autoLinkPlayers leaves everyone in it to the president, and the
 * links it had made itself are taken back: the president may have undone one since the copy.
 */
const joinClear = ({ by, at, writeId }) => [
	// The mark comes first. Once is enough until someone else is let in, so running the files again changes nothing.
	{ sql: `INSERT INTO audit_log (at, actor, action, target_type, target_id, write_id) SELECT ?1, ?2, '${RESTORED}', 'members', 'copy', ?3
		WHERE NOT ${COPY_MARKED}`, params: [at, by, writeId] },
	{ sql: `UPDATE member_players SET unlinked_at = ?1, unlinked_by = ?2, write_id = ?3 || '-' || link_id WHERE link_id IN (${COPY_AUTO_LINKS})`, params: [at, by, `${writeId}-u`] },
	{ sql: `INSERT INTO audit_log (at, actor, action, target_type, target_id, write_id) SELECT ?1, ?2, 'player.unlink', 'member', p.member_id, p.write_id
		FROM member_players p WHERE p.unlinked_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.write_id = p.write_id)`, params: [at, by] },
	{ sql: "DELETE FROM join_requests", params: [] }, { sql: "DELETE FROM join_tickets", params: [] },
	// One-time join links not used in the copy: one may have been used or taken back since.
	{ sql: "DELETE FROM join_invites WHERE used_at IS NULL", params: [] }];

/** A stand-in for D1 that records each prepared statement as { sql, params }. */
const RECORDER = { prepare: (sql) => ({ bind: (...params) => ({ sql, params }) }) };

/**
 * Every entry as its own list of { sql, params }, in the order they must run: members,
 * then records, then applications (see the top of this file). One entry = one batch / one file.
 */
export function entryStatements(lists, { by, at, newWriteId }) {
	const l = checked(lists);
	checkBy(by);
	if (!AT_RE.test(at ?? "")) throw new Error("at");
	return [
		...l.members.map((m) => ({ list: "members", id: m.subject_id, statements: memberStatements(m, { by, at, writeId: newWriteId() }) })),
		...l.records.map((r) => ({ list: "records", id: r.submissionId, statements: recordReapplyStatements(RECORDER, r, { by, at, w: newWriteId() }) })),
		...l.applications.map((id) => ({ list: "applications", id, statements: deletionReapplyStatements(RECORDER, id) })),
	];
}

/**
 * Applies the lists to a database this code can reach (a local copy, a test): each entry
 * one batch, in order. Returns how many entries of each list changed something.
 */
export async function reapplyLists(db, lists, { by, at = new Date().toISOString(), newWriteId }) {
	const entries = entryStatements(lists, { by, at, newWriteId });
	const counts = { members: 0, records: 0, applications: 0 };
	for (const e of entries) {
		const results = await db.batch(e.statements.map(({ sql, params }) => db.prepare(sql).bind(...params)));
		// A write-id claim alone is not a change.
		if (results.some((r, i) => !e.statements[i].sql.startsWith("INSERT INTO write_claims") && (r.meta?.changes ?? 0) > 0)) counts[e.list]++;
	}
	await db.batch(joinClear({ by, at, writeId: newWriteId() }).map(({ sql, params }) => db.prepare(sql).bind(...params)));
	return counts;
}

/** One SQL literal. Only what the lists and the code produce: text without control characters, integers, null. */
export function sqlLiteral(v) {
	if (v === null || v === undefined) return "NULL";
	if (typeof v === "number" && Number.isSafeInteger(v)) return String(v);
	if (typeof v === "string" && !/[\u0000-\u001f\u007f]/.test(v)) return `'${v.replaceAll("'", "''")}'`;
	throw new Error("value that can't be written as SQL");
}

/** A statement with its ?N placeholders replaced by literals (placeholders inside quotes are left alone). */
export function renderStatement({ sql, params }) {
	let out = "", quote = null;
	for (let i = 0; i < sql.length; i++) {
		const c = sql[i];
		if (quote) {
			out += c;
			if (c === quote) quote = null;
			continue;
		}
		if (c === "'" || c === '"') { quote = c; out += c; continue; }
		if (c === "?") {
			const m = /^\d+/.exec(sql.slice(i + 1));
			if (!m) throw new Error("a bare ? placeholder");
			const n = Number(m[0]);
			if (n < 1 || n > params.length) throw new Error(`placeholder ?${n} has no value`);
			out += sqlLiteral(params[n - 1]);
			i += m[0].length;
			continue;
		}
		out += c;
	}
	if (quote) throw new Error("unclosed quote");
	return `${out.trim()};`;
}

/**
 * The lists as SQL files for the president to run with wrangler, one per entry, named so
 * that sorting them gives the order to run them in. Returns [{ name, sql }]. No file
 * contains anything but ids, times, codes and the statements. The last file is joinClear.
 */
export function renderSqlFiles(lists, { by, at, newWriteId }) {
	const entries = entryStatements(lists, { by, at, newWriteId });
	const step = { members: 1, records: 2, applications: 3 };
	const files = entries.map((e, i) => ({
		name: `${String(i + 1).padStart(5, "0")}-${step[e.list]}-${e.list}-${e.id}.sql`,
		sql: `-- KICKS members restore: ${e.list} ${e.id}. To retry, render the lists again and run the new files.\n${e.statements.map(renderStatement).join("\n")}\n`,
	}));
	files.push({
		name: `${String(files.length + 1).padStart(5, "0")}-4-joins-clear.sql`,
		sql: `-- KICKS members restore: join requests, tickets and unused join links of the copy are cleared; people ask again, the president makes new links. Links made by name alone are taken back for the president to look at.\n${joinClear({ by, at, writeId: newWriteId() }).map(renderStatement).join("\n")}\n`,
	});
	return files;
}

/**
 * After applying: is anything on the lists back? Counts only. `problems` lists the
 * checks that are not zero. recordLedgerMissing counts records entries whose application
 * was deleted as a whole and whose record_deletions row is not there: with the files run in
 * order that happens only when the copy was restored to before the application existed. With `season` (the club's current
 * semester), `info.presidents` counts its usable presidents by the rule staff writes use
 * (usableH: H grant, active term, not purged, a live address); without it, null. A reapply
 * never skips an approved removal, so 0 means recovery's grant_h is next (see the runbook).
 */
export async function checkRestored(db, lists, { season } = {}) {
	if (season !== undefined && !isStr(season, /^[A-Z]{2}\d{2}$/)) throw new Error("season");
	const l = checked(lists);
	const n = async (sql, ...p) => Number((await db.prepare(sql).bind(...p).first())?.n ?? 0);
	const unaudited = (from) => `(SELECT COUNT(*) FROM (${from}) x WHERE x.w IS NOT NULL AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.write_id = x.w))`;
	const counts = {
		membersNotPurged: 0, memberAddressesLeft: 0, memberReasonsLeft: 0, memberRolesLeft: 0, memberTasksLeft: 0, memberPlayersLeft: 0, memberRsvpLeft: 0, memberCharactersLeft: 0, memberOriginalsLeft: 0, memberManagersLeft: 0,
		membersNotInLedger: 0, ledgerDiffers: 0, memberAuditMissing: 0,
		applicationsLeft: 0, applicationRowsLeft: 0, applicationsNotInLedger: 0,
		recordsLeft: 0, recordsNotInLedger: 0, recordLedgerMissing: 0, recordLedgerDiffers: 0, recordAuditMissing: 0, orphanRows: 0, joinRowsLeft: 0, copyNotMarked: 0, autoLinksLeft: 0,
	};
	for (const m of l.members) {
		const id = m.subject_id;
		counts.membersNotPurged += await n("SELECT COUNT(*) AS n FROM members WHERE member_id = ?1 AND (purged_at IS NULL OR display_name IS NOT NULL)", id);
		counts.memberAddressesLeft += await n("SELECT COUNT(*) AS n FROM member_emails WHERE member_id = ?1", id);
		counts.memberReasonsLeft += await n("SELECT COUNT(*) AS n FROM member_terms WHERE member_id = ?1 AND reason IS NOT NULL", id);
		counts.memberRolesLeft += await n("SELECT COUNT(*) AS n FROM role_grants WHERE member_id = ?1 AND (revoked_at IS NULL OR revoke_reason IS NOT NULL)", id);
		counts.memberTasksLeft += await n("SELECT COUNT(*) AS n FROM assignments WHERE member_id = ?1 AND revoked_at IS NULL", id);
		counts.memberPlayersLeft += await n("SELECT COUNT(*) AS n FROM member_players WHERE member_id = ?1", id);
		counts.memberRsvpLeft += await n("SELECT COUNT(*) AS n FROM rsvp WHERE member_id = ?1", id);
		counts.memberCharactersLeft += await n("SELECT COUNT(*) AS n FROM member_characters WHERE member_id = ?1", id);
		counts.memberOriginalsLeft += await n("SELECT COUNT(*) AS n FROM member_originals WHERE member_id = ?1", id);
		counts.memberManagersLeft += await n("SELECT COUNT(*) AS n FROM member_managers WHERE member_id = ?1", id);
		counts.membersNotInLedger += await n("SELECT 1 - COUNT(*) AS n FROM deletion_ledger WHERE subject_type = 'member' AND subject_id = ?1", id);
		counts.ledgerDiffers += await n(`SELECT COUNT(*) AS n FROM deletion_ledger WHERE subject_type = 'member' AND subject_id = ?1
			AND (reason_code IS NOT ?2 OR done_at IS NOT ?3 OR done_by IS NOT ?4)`, id, m.reason_code, m.done_at, m.done_by);
		// Same rule as the audit row in memberStatements: a write id left without an audit
		// row and no reapply row covering the entry.
		const ws = `SELECT write_id AS w FROM members WHERE member_id = ?1
			UNION SELECT write_id FROM deletion_ledger WHERE subject_type = 'member' AND subject_id = ?1`;
		counts.memberAuditMissing += await n(`SELECT CASE WHEN ${unaudited(ws)} > 0 AND NOT EXISTS (SELECT 1 FROM audit_log a
			WHERE a.action = 'member.purge.reapply' AND a.target_id = ?1 AND a.write_id IN (SELECT w FROM (${ws}))) THEN 1 ELSE 0 END AS n`, id);
	}
	for (const id of l.applications) {
		counts.applicationsLeft += await n("SELECT COUNT(*) AS n FROM submissions WHERE submission_id = ?1", id);
		counts.applicationRowsLeft += await n(`SELECT
			  (SELECT COUNT(*) FROM email_outbox WHERE submission_id = ?1) + (SELECT COUNT(*) FROM selection_tracks WHERE submission_id = ?1)
			+ (SELECT COUNT(*) FROM evaluations WHERE submission_id = ?1) + (SELECT COUNT(*) FROM contact_log WHERE submission_id = ?1)
			+ (SELECT COUNT(*) FROM selection_records WHERE submission_id = ?1) + (SELECT COUNT(*) FROM intake_records WHERE submission_id = ?1)
			+ (SELECT COUNT(*) FROM answer_corrections WHERE submission_id = ?1) + (SELECT COUNT(*) FROM withdrawals WHERE submission_id = ?1)
			+ (SELECT COUNT(*) FROM submission_links WHERE duplicate_id = ?1 OR primary_id = ?1) + (SELECT COUNT(*) FROM join_invites WHERE submission_id = ?1)
			+ (SELECT COUNT(*) FROM assignments WHERE scope = 'app:' || ?1)
			+ (SELECT COUNT(*) FROM submission_requests WHERE submission_id = ?1) AS n`, id);
		counts.applicationsNotInLedger += await n("SELECT 1 - COUNT(*) AS n FROM application_deletions WHERE submission_id = ?1", id);
	}
	for (const r of l.records) {
		counts.recordsLeft += await n(`SELECT (SELECT COUNT(*) FROM evaluations WHERE submission_id = ?1)
			+ (SELECT COUNT(*) FROM contact_log WHERE submission_id = ?1)
			+ (SELECT COUNT(*) FROM assignments WHERE scope = 'app:' || ?1 AND kind IN ('evaluator', 'contact')) AS n`, r.submissionId);
		counts.recordsNotInLedger += await n(`SELECT CASE WHEN EXISTS (SELECT 1 FROM record_deletions WHERE submission_id = ?1)
			OR NOT EXISTS (SELECT 1 FROM submissions WHERE submission_id = ?1) THEN 0 ELSE 1 END AS n`, r.submissionId);
		counts.recordLedgerMissing += await n(`SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM record_deletions WHERE submission_id = ?1)
			AND NOT EXISTS (SELECT 1 FROM submissions WHERE submission_id = ?1)
			AND EXISTS (SELECT 1 FROM application_deletions WHERE submission_id = ?1) THEN 1 ELSE 0 END AS n`, r.submissionId);
		counts.recordLedgerDiffers += await n(`SELECT COUNT(*) AS n FROM record_deletions WHERE submission_id = ?1
			AND (done_at IS NOT ?2 OR done_by IS NOT ?3)`, r.submissionId, r.doneAt, r.doneBy);
		counts.recordAuditMissing += await n(`SELECT ${unaudited("SELECT write_id AS w FROM record_deletions WHERE submission_id = ?1")} AS n`, r.submissionId);
	}
	// Scores and corrections whose evaluation is gone (the rows that point at nothing).
	counts.orphanRows = await n(`SELECT (SELECT COUNT(*) FROM evaluation_scores WHERE evaluation_id NOT IN (SELECT evaluation_id FROM evaluations))
		+ (SELECT COUNT(*) FROM evaluation_corrections WHERE evaluation_id NOT IN (SELECT evaluation_id FROM evaluations)) AS n`);
	// Right after a restore nothing may wait here (joinClear).
	counts.joinRowsLeft = await n("SELECT (SELECT COUNT(*) FROM join_requests) + (SELECT COUNT(*) FROM join_tickets) + (SELECT COUNT(*) FROM join_invites WHERE used_at IS NULL) AS n");
	counts.copyNotMarked = await n(`SELECT 1 - ${COPY_MARKED} AS n`);
	counts.autoLinksLeft = await n(`SELECT COUNT(*) AS n FROM (${COPY_AUTO_LINKS})`);
	const presidents = season === undefined ? null
		: await n(`SELECT COUNT(*) AS n FROM members pm WHERE ${usableH("= pm.member_id", "?1")}`, season);
	const problems = Object.entries(counts).filter(([, v]) => v !== 0).map(([k]) => k);
	return { ok: problems.length === 0, counts, problems, info: { presidents } };
}
