// Changes to the kicks-members rows. Each function returns the statements of ONE
// D1 batch ([sql, params] pairs; D1 runs a batch as one transaction). The caller
// passes a fresh `writeId` for every batch run.
//
// Same rule as src/lib/league-writes.js: a batch first claims its writeId in
// write_claims (a reused id fails there and the whole batch is rolled back), stamps
// writeId only on a row it really changes, and inserts the audit row only where that
// writeId is found. So a repeat, a no-op or a refused change leaves no audit row, and
// writeOutcome() can tell the three apart. Audit rows hold ids and action codes only —
// never a name, an e-mail address or free text. Who may run each change is decided
// before, in authz.js.
//
// A semester never loses its last usable president (usableH below: a live H grant,
// active that semester, not purged, at least one live sign-in address). The four
// changes that could remove one — revokeRole, setTerm, removeEmail, purgeMember — do
// nothing in that case. This only keeps such a row in the database; whether that
// address can actually pass Cloudflare Access is checked there, not here.
// revokeRole and setTerm guard the semester they change; removeEmail and
// purgeMember take `season`, the club's current semester, from the server (never
// from the request), and guard it and every later semester (in time order, see
// seasonOrderSql), so an old semester's grants never block a later clean-up while a
// president already named for the next semester is never left without an address.

const claim = (writeId, at) => ["INSERT INTO write_claims (write_id, at) VALUES (?1, ?2)", [writeId, at]];

const audit = (writeId, at, actor, action, targetType, targetId, table) => [
	`INSERT INTO audit_log (at, actor, action, target_type, target_id, write_id)
	 SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE EXISTS (SELECT 1 FROM ${table} WHERE write_id = ?6)`,
	[at, actor, action, targetType, targetId, writeId],
];

/** Audit action: an older copy of the database was put back (the restore tool's last file; read by join.js). */
export const RESTORED = "restore.done";

/** SQL: some member matching `who` (e.g. "= ?1") is a usable president in `season`. */
export const usableH = (who, season) => `EXISTS (SELECT 1 FROM role_grants uh
	JOIN members um ON um.member_id = uh.member_id AND um.purged_at IS NULL
	JOIN member_terms ut ON ut.member_id = uh.member_id AND ut.season = uh.season AND ut.status = 'active'
	WHERE uh.role = 'H' AND uh.revoked_at IS NULL AND uh.season = ${season} AND uh.member_id ${who}
	  AND EXISTS (SELECT 1 FROM member_emails ue WHERE ue.member_id = uh.member_id AND ue.removed_at IS NULL))`;

/** SQL: after changing `member`, `season` still has a usable president (or `member` wasn't one). */
const keepsH = (member, season, alsoOk = "") =>
	`(NOT ${usableH(`= ${member}`, season)} OR ${usableH(`<> ${member}`, season)}${alsoOk})`;

/**
 * SQL: a semester code ('SP27', 'FA27') as a number in time order: year × 2, plus 0 for
 * spring and 1 for fall. Text order is wrong here ('FA27' < 'SP27'). Any other prefix
 * is NULL, which the guards below treat as "not later" — season codes are checked
 * against /^(SP|FA)\d\d$/ before they reach a write.
 */
export const seasonOrderSql = (expr) =>
	`(CAST(substr(${expr}, 3, 2) AS INTEGER) * 2 + CASE substr(${expr}, 1, 2) WHEN 'SP' THEN 0 WHEN 'FA' THEN 1 END)`;

/** The same order in JavaScript (null for anything that isn't SPnn / FAnn). */
export function seasonOrder(season) {
	const m = /^(SP|FA)(\d\d)$/.exec(season ?? "");
	return m ? Number(m[2]) * 2 + (m[1] === "FA" ? 1 : 0) : null;
}

/** SQL: keepsH holds for `member` in `season` and in every later semester where they hold H. */
const keepsHFrom = (member, season, alsoOk = "") => `(${keepsH(member, season, alsoOk)} AND NOT EXISTS (SELECT 1 FROM role_grants kh
	WHERE kh.member_id = ${member} AND kh.role = 'H' AND kh.revoked_at IS NULL
	  AND ${seasonOrderSql("kh.season")} > ${seasonOrderSql(season)} AND NOT ${keepsH(member, "kh.season", alsoOk)}))`;

/** A new member with their sign-in address and an active term for the season. */
export function createMember({ memberId, displayName, email, season, by, at, writeId }) {
	return [
		claim(writeId, at),
		[`INSERT INTO members (member_id, display_name, created_at, created_by, write_id)
		  SELECT ?1, ?2, ?3, ?4, ?5 WHERE NOT EXISTS (SELECT 1 FROM members WHERE member_id = ?1)`,
			[memberId, displayName, at, by, writeId]],
		[`INSERT INTO member_emails (member_id, email, added_at, added_by, write_id)
		  SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM members WHERE member_id = ?1 AND write_id = ?5)`,
			[memberId, email, at, by, writeId]],
		[`INSERT INTO member_terms (member_id, season, status, changed_at, changed_by, write_id)
		  SELECT ?1, ?2, 'active', ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM members WHERE member_id = ?1 AND write_id = ?5)`,
			[memberId, season, at, by, writeId]],
		audit(writeId, at, by, "member.create", "member", memberId, "members"),
	];
}

/** Add a sign-in address (nothing happens if someone already has it). */
export function addEmail({ memberId, email, by, at, writeId }) {
	return [
		claim(writeId, at),
		[`INSERT INTO member_emails (member_id, email, added_at, added_by, write_id)
		  SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM members WHERE member_id = ?1 AND purged_at IS NULL)
		    AND NOT EXISTS (SELECT 1 FROM member_emails WHERE email = ?2 AND removed_at IS NULL)`,
			[memberId, email, at, by, writeId]],
		audit(writeId, at, by, "email.add", "member", memberId, "member_emails"),
	];
}

/**
 * Stop an address from signing in (kept as history). Not the last address of the last
 * usable president of the current semester or a later one: add the new address first,
 * then remove the old one.
 */
export function removeEmail({ memberId, email, season, by, at, writeId }) {
	return [
		claim(writeId, at),
		[`UPDATE member_emails SET removed_at = ?3, removed_by = ?4, write_id = ?5
		  WHERE member_id = ?1 AND email = ?2 AND removed_at IS NULL
		    AND ${keepsHFrom("?1", "?6", ` OR EXISTS (SELECT 1 FROM member_emails x WHERE x.member_id = ?1
		      AND x.removed_at IS NULL AND x.email <> ?2)`)}`, [memberId, email, at, by, writeId, season]],
		audit(writeId, at, by, "email.remove", "member", memberId, "member_emails"),
	];
}

/** Set a member's status for a semester. `from` is what the screen showed (null = no row yet). */
export function setTerm({ memberId, season, status, from, by, at, writeId }) {
	const change = from == null
		? [`INSERT INTO member_terms (member_id, season, status, changed_at, changed_by, write_id)
		    SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE NOT EXISTS (SELECT 1 FROM member_terms WHERE member_id = ?1 AND season = ?2)
		      AND EXISTS (SELECT 1 FROM members WHERE member_id = ?1 AND purged_at IS NULL)`,
			[memberId, season, status, at, by, writeId]]
		: [`UPDATE member_terms SET status = ?3, changed_at = ?4, changed_by = ?5, write_id = ?6
		    WHERE member_id = ?1 AND season = ?2 AND status = ?7 AND status <> ?3
		      AND (?3 <> 'inactive' OR ${keepsH("?1", "?2")})`,
			[memberId, season, status, at, by, writeId, from]];
	return [claim(writeId, at), change, audit(writeId, at, by, `term.${status}`, "member", memberId, "member_terms")];
}

/** Give a role for a semester; nothing happens if the member already holds it. */
export function grantRole({ memberId, season, role, by, at, writeId }) {
	return [
		claim(writeId, at),
		[`INSERT INTO role_grants (member_id, season, role, granted_at, granted_by, write_id)
		  SELECT ?1, ?2, ?3, ?4, ?5, ?6
		  WHERE EXISTS (SELECT 1 FROM members WHERE member_id = ?1 AND purged_at IS NULL)
		    AND NOT EXISTS (SELECT 1 FROM role_grants WHERE member_id = ?1 AND season = ?2 AND role = ?3 AND revoked_at IS NULL)`,
			[memberId, season, role, at, by, writeId]],
		audit(writeId, at, by, `role.grant.${role}`, "member", memberId, "role_grants"),
	];
}

/** Take a role back; it stops counting on the next request. Never the semester's last usable president. */
export function revokeRole({ memberId, season, role, reason = null, by, at, writeId }) {
	return [
		claim(writeId, at),
		[`UPDATE role_grants SET revoked_at = ?4, revoked_by = ?5, revoke_reason = ?6, write_id = ?7
		  WHERE member_id = ?1 AND season = ?2 AND role = ?3 AND revoked_at IS NULL
		    AND (?3 <> 'H' OR ${keepsH("?1", "?2")})`,
			[memberId, season, role, at, by, reason, writeId]],
		audit(writeId, at, by, `role.revoke.${role}`, "member", memberId, "role_grants"),
	];
}

/** SQL: member ?1 holds one of `roles` in season ?2, active that semester and not purged. */
export const holdsRoleSql = (roles) => `EXISTS (SELECT 1 FROM role_grants hg
	JOIN member_terms ht ON ht.member_id = hg.member_id AND ht.season = hg.season AND ht.status = 'active'
	JOIN members hm ON hm.member_id = hg.member_id AND hm.purged_at IS NULL
	WHERE hg.member_id = ?1 AND hg.season = ?2 AND hg.revoked_at IS NULL AND hg.role IN (${roles.map((r) => `'${r}'`).join(", ")}))`;

/**
 * Give one task (evaluator, contact, intake, withdrawal) for a track, an application or '*'.
 * `onlyTo` (role codes) = only if the member holds one of them that semester, checked in
 * the INSERT itself, so someone taken off the staff a moment ago gets nothing.
 */
export function assign({ memberId, season, kind, scope, by, at, writeId, onlyTo = null }) {
	return [
		claim(writeId, at),
		[`INSERT INTO assignments (member_id, season, kind, scope, assigned_at, assigned_by, write_id)
		  SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
		  WHERE EXISTS (SELECT 1 FROM members WHERE member_id = ?1 AND purged_at IS NULL)${onlyTo ? `
		    AND ${holdsRoleSql(onlyTo)}` : ""}
		    AND NOT EXISTS (SELECT 1 FROM assignments WHERE member_id = ?1 AND season = ?2 AND kind = ?3 AND scope = ?4 AND revoked_at IS NULL)`,
			[memberId, season, kind, scope, at, by, writeId]],
		audit(writeId, at, by, `assign.${kind}`, "member", memberId, "assignments"),
	];
}

/** Take a task back. */
export function unassign({ memberId, season, kind, scope, by, at, writeId }) {
	return [
		claim(writeId, at),
		[`UPDATE assignments SET revoked_at = ?5, revoked_by = ?6, write_id = ?7
		  WHERE member_id = ?1 AND season = ?2 AND kind = ?3 AND scope = ?4 AND revoked_at IS NULL`,
			[memberId, season, kind, scope, at, by, writeId]],
		audit(writeId, at, by, `unassign.${kind}`, "member", memberId, "assignments"),
	];
}

// What a purge removes once the members row carries writeId: every sign-in address,
// free-text reasons, live roles and tasks. ?1 member, ?2 writeId, ?3 at, ?4 by.
const purgeDetails = (memberId, writeId, at, by) => {
	const done = "EXISTS (SELECT 1 FROM members WHERE member_id = ?1 AND write_id = ?2)";
	return [
		[`DELETE FROM member_emails WHERE member_id = ?1 AND ${done}`, [memberId, writeId]],
		[`UPDATE member_terms SET reason = NULL WHERE member_id = ?1 AND ${done}`, [memberId, writeId]],
		[`UPDATE role_grants SET revoked_at = coalesce(revoked_at, ?3), revoked_by = coalesce(revoked_by, ?4), revoke_reason = NULL
		  WHERE member_id = ?1 AND ${done}`, [memberId, writeId, at, by]],
		[`UPDATE assignments SET revoked_at = ?3, revoked_by = ?4 WHERE member_id = ?1 AND revoked_at IS NULL AND ${done}`,
			[memberId, writeId, at, by]],
	];
};

/**
 * Approved removal of a member's personal details (expiry or a deletion request,
 * president only): the name goes, every sign-in address row goes, free-text reasons
 * go, live roles and tasks end, and one deletion_ledger row records it (ids only).
 * The member_id stays so other records still point at something. Already purged, or
 * the last usable president of the current semester or a later one = nothing happens. Not for everyday
 * work: originals are otherwise never deleted.
 */
export function purgeMember({ memberId, reasonCode, season, by, at, writeId }) {
	return [
		claim(writeId, at),
		[`UPDATE members SET display_name = NULL, purged_at = ?3, write_id = ?2
		  WHERE member_id = ?1 AND purged_at IS NULL AND ${keepsHFrom("?1", "?4")}`, [memberId, writeId, at, season]],
		...purgeDetails(memberId, writeId, at, by),
		[`INSERT INTO deletion_ledger (subject_type, subject_id, reason_code, done_at, done_by, write_id)
		  SELECT 'member', ?1, ?3, ?4, ?5, ?2 WHERE EXISTS (SELECT 1 FROM members WHERE member_id = ?1 AND write_id = ?2)`,
			[memberId, writeId, reasonCode, at, by]],
		audit(writeId, at, by, `member.purge.${reasonCode}`, "member", memberId, "members"),
	];
}

/** The ledger as plain rows (no personal details), to keep with the encrypted backups. */
export const LEDGER_EXPORT_SQL =
	"SELECT subject_type, subject_id, reason_code, done_at, done_by FROM deletion_ledger ORDER BY ledger_id";

/**
 * Apply one exported ledger entry again, after restoring an older backup. Removes the
 * member's details if the restored copy still has them (purged_at = now, when this
 * copy lost them), and records the entry with its ORIGINAL done_at/done_by/reason even
 * when the member isn't in this copy at all. The president guard does not apply: the
 * removal was already approved and done. Already recorded and purged = nothing
 * happens. The audit row ('member.purge.reapply') carries the time and person of the
 * reapplying.
 */
export function reapplyEntry(entry, { by, at, writeId }) {
	const { subject_type: type, subject_id: memberId, reason_code: reason, done_at: doneAt, done_by: doneBy } = entry;
	if (type !== "member" || !memberId || !reason || !doneAt || !doneBy) throw new Error("ledger entry is incomplete");
	return [
		claim(writeId, at),
		["UPDATE members SET display_name = NULL, purged_at = ?3, write_id = ?2 WHERE member_id = ?1 AND purged_at IS NULL",
			[memberId, writeId, at]],
		...purgeDetails(memberId, writeId, at, by),
		[`INSERT INTO deletion_ledger (subject_type, subject_id, reason_code, done_at, done_by, write_id)
		  SELECT 'member', ?1, ?3, ?4, ?5, ?2
		  WHERE NOT EXISTS (SELECT 1 FROM deletion_ledger WHERE subject_type = 'member' AND subject_id = ?1)`,
			[memberId, writeId, reason, doneAt, doneBy]],
		[`INSERT INTO audit_log (at, actor, action, target_type, target_id, write_id)
		  SELECT ?1, ?2, 'member.purge.reapply', 'member', ?3, ?4
		  WHERE EXISTS (SELECT 1 FROM members WHERE write_id = ?4) OR EXISTS (SELECT 1 FROM deletion_ledger WHERE write_id = ?4)`,
			[at, by, memberId, writeId]],
	];
}

/** One batch per exported entry, each with its own fresh write id from `nextWriteId`. */
export function reapplyLedger(entries, { by, at, nextWriteId }) {
	return entries.map((entry) => reapplyEntry(entry, { by, at, writeId: nextWriteId() }));
}

/**
 * What the batch that claimed `writeId` did: "applied" (changed something, audited),
 * "no_change" (ran, nothing to do or refused by a guard) or "not_run" (no batch ever
 * claimed this id). A batch that threw — a reused id included — claimed nothing, so
 * the caller answers with that error and never asks here: this only ever describes
 * the one batch that owns the id. `db.all(sql, ...params)` as in authz.js.
 */
export async function writeOutcome(db, writeId) {
	const [row] = await db.all(
		`SELECT (SELECT COUNT(*) FROM write_claims WHERE write_id = ?1) AS claimed,
		        (SELECT COUNT(*) FROM audit_log WHERE write_id = ?1) AS audited`, writeId);
	if (!Number(row?.claimed)) return "not_run";
	return Number(row.audited) ? "applied" : "no_change";
}
