// Changes to the kicks-members rows. Each function returns the statements of ONE
// D1 batch ([sql, params] pairs; D1 runs a batch as one transaction). The caller
// passes a fresh `writeId` for every batch run and never reuses it.
//
// Same rule as src/lib/league-writes.js: the first statement stamps writeId only on a
// row it really changes; the audit row (and anything that depends on the change) is
// inserted only where that writeId is found. So a repeat, a no-op or a refused change
// leaves no audit row. Audit rows hold ids and action codes only — never a name, an
// e-mail address or free text. Who may run each change is decided before, in authz.js.

const audit = (writeId, at, actor, action, targetType, targetId, table) => [
	`INSERT INTO audit_log (at, actor, action, target_type, target_id, write_id)
	 SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE EXISTS (SELECT 1 FROM ${table} WHERE write_id = ?6)`,
	[at, actor, action, targetType, targetId, writeId],
];

/** A new member with their sign-in address and an active term for the season. */
export function createMember({ memberId, displayName, email, season, by, at, writeId }) {
	return [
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

/** Add a sign-in address (refused by the unique index if someone else has it). */
export function addEmail({ memberId, email, by, at, writeId }) {
	return [
		[`INSERT INTO member_emails (member_id, email, added_at, added_by, write_id)
		  SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM members WHERE member_id = ?1 AND purged_at IS NULL)
		    AND NOT EXISTS (SELECT 1 FROM member_emails WHERE email = ?2 AND removed_at IS NULL)`,
			[memberId, email, at, by, writeId]],
		audit(writeId, at, by, "email.add", "member", memberId, "member_emails"),
	];
}

/** Stop an address from signing in (kept as history). */
export function removeEmail({ memberId, email, by, at, writeId }) {
	return [
		[`UPDATE member_emails SET removed_at = ?3, removed_by = ?4, write_id = ?5
		  WHERE member_id = ?1 AND email = ?2 AND removed_at IS NULL`, [memberId, email, at, by, writeId]],
		audit(writeId, at, by, "email.remove", "member", memberId, "member_emails"),
	];
}

/** Set a member's status for a semester. `from` is what the screen showed (null = no row yet). */
export function setTerm({ memberId, season, status, from, by, at, writeId }) {
	const statements = from == null
		? [[`INSERT INTO member_terms (member_id, season, status, changed_at, changed_by, write_id)
		     SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE NOT EXISTS (SELECT 1 FROM member_terms WHERE member_id = ?1 AND season = ?2)
		       AND EXISTS (SELECT 1 FROM members WHERE member_id = ?1 AND purged_at IS NULL)`,
			[memberId, season, status, at, by, writeId]]]
		: [[`UPDATE member_terms SET status = ?3, changed_at = ?4, changed_by = ?5, write_id = ?6
		     WHERE member_id = ?1 AND season = ?2 AND status = ?7 AND status <> ?3`,
			[memberId, season, status, at, by, writeId, from]]];
	return [...statements, audit(writeId, at, by, `term.${status}`, "member", memberId, "member_terms")];
}

/** Give a role for a semester; nothing happens if the member already holds it. */
export function grantRole({ memberId, season, role, by, at, writeId }) {
	return [
		[`INSERT INTO role_grants (member_id, season, role, granted_at, granted_by, write_id)
		  SELECT ?1, ?2, ?3, ?4, ?5, ?6
		  WHERE EXISTS (SELECT 1 FROM members WHERE member_id = ?1 AND purged_at IS NULL)
		    AND NOT EXISTS (SELECT 1 FROM role_grants WHERE member_id = ?1 AND season = ?2 AND role = ?3 AND revoked_at IS NULL)`,
			[memberId, season, role, at, by, writeId]],
		audit(writeId, at, by, `role.grant.${role}`, "member", memberId, "role_grants"),
	];
}

/** Take a role back; it stops counting on the next request. The semester's last president is never taken back. */
export function revokeRole({ memberId, season, role, reason = null, by, at, writeId }) {
	return [
		[`UPDATE role_grants SET revoked_at = ?4, revoked_by = ?5, revoke_reason = ?6, write_id = ?7
		  WHERE member_id = ?1 AND season = ?2 AND role = ?3 AND revoked_at IS NULL
		    AND (?3 <> 'H' OR EXISTS (SELECT 1 FROM role_grants o WHERE o.season = ?2 AND o.role = 'H'
		      AND o.revoked_at IS NULL AND o.member_id <> ?1))`,
			[memberId, season, role, at, by, reason, writeId]],
		audit(writeId, at, by, `role.revoke.${role}`, "member", memberId, "role_grants"),
	];
}

/** Give one task (evaluator, contact, intake, withdrawal) for a track, an application or '*'. */
export function assign({ memberId, season, kind, scope, by, at, writeId }) {
	return [
		[`INSERT INTO assignments (member_id, season, kind, scope, assigned_at, assigned_by, write_id)
		  SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
		  WHERE EXISTS (SELECT 1 FROM members WHERE member_id = ?1 AND purged_at IS NULL)
		    AND NOT EXISTS (SELECT 1 FROM assignments WHERE member_id = ?1 AND season = ?2 AND kind = ?3 AND scope = ?4 AND revoked_at IS NULL)`,
			[memberId, season, kind, scope, at, by, writeId]],
		audit(writeId, at, by, `assign.${kind}`, "member", memberId, "assignments"),
	];
}

/** Take a task back. */
export function unassign({ memberId, season, kind, scope, by, at, writeId }) {
	return [
		[`UPDATE assignments SET revoked_at = ?5, revoked_by = ?6, write_id = ?7
		  WHERE member_id = ?1 AND season = ?2 AND kind = ?3 AND scope = ?4 AND revoked_at IS NULL`,
			[memberId, season, kind, scope, at, by, writeId]],
		audit(writeId, at, by, `unassign.${kind}`, "member", memberId, "assignments"),
	];
}

/**
 * Approved removal of a member's personal details (expiry or a deletion request,
 * president only): the name goes, every sign-in address row goes, free-text reasons
 * go, live roles and tasks end, and one deletion_ledger row records it (ids only).
 * The member_id stays so other records still point at something. Already purged, or
 * the last president of a semester = nothing happens. Not for everyday work: originals are otherwise never deleted.
 */
export function purgeMember({ memberId, reasonCode, by, at, writeId }) {
	const done = "EXISTS (SELECT 1 FROM members WHERE member_id = ?1 AND write_id = ?2)";
	return [
		[`UPDATE members SET display_name = NULL, purged_at = ?3, write_id = ?2 WHERE member_id = ?1 AND purged_at IS NULL
		  AND NOT EXISTS (SELECT 1 FROM role_grants g WHERE g.member_id = ?1 AND g.role = 'H' AND g.revoked_at IS NULL
		    AND NOT EXISTS (SELECT 1 FROM role_grants o WHERE o.season = g.season AND o.role = 'H'
		      AND o.revoked_at IS NULL AND o.member_id <> ?1))`,
			[memberId, writeId, at]],
		[`DELETE FROM member_emails WHERE member_id = ?1 AND ${done}`, [memberId, writeId]],
		[`UPDATE member_terms SET reason = NULL WHERE member_id = ?1 AND ${done}`, [memberId, writeId]],
		[`UPDATE role_grants SET revoked_at = coalesce(revoked_at, ?3), revoked_by = coalesce(revoked_by, ?4), revoke_reason = NULL
		  WHERE member_id = ?1 AND ${done}`, [memberId, writeId, at, by]],
		[`UPDATE assignments SET revoked_at = ?3, revoked_by = ?4 WHERE member_id = ?1 AND revoked_at IS NULL AND ${done}`,
			[memberId, writeId, at, by]],
		[`INSERT INTO deletion_ledger (subject_type, subject_id, reason_code, done_at, done_by, write_id)
		  SELECT 'member', ?1, ?3, ?4, ?5, ?2 WHERE ${done}`, [memberId, writeId, reasonCode, at, by]],
		audit(writeId, at, by, `member.purge.${reasonCode}`, "member", memberId, "members"),
	];
}

/** The ledger as plain rows (no personal details), to keep with the encrypted backups. */
export const LEDGER_EXPORT_SQL =
	"SELECT subject_type, subject_id, reason_code, done_at FROM deletion_ledger ORDER BY ledger_id";

/**
 * After restoring an older backup: purge again everything a newer ledger lists.
 * Returns one batch per entry (each with its own fresh write id from `nextWriteId`);
 * entries already purged in the restored copy change nothing and add no rows.
 */
export function reapplyLedger(entries, { by, at, nextWriteId }) {
	return entries
		.filter((e) => e.subject_type === "member")
		.map((e) => purgeMember({ memberId: e.subject_id, reasonCode: e.reason_code, by, at, writeId: nextWriteId() }));
}
