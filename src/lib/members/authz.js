// Who may do what, decided on every request from the kicks-members rows
// (migrations-members/0001_members_core.sql). Not connected to any live API yet.
//
// A request is allowed only when every check passes, in this order:
//   1. the signed-in e-mail belongs to a member (an address not removed);
//   2. that member is active this semester (member_terms) and not purged;
//   3. the action is in ACTIONS (anything else is refused);
//   4. the member holds one of the action's roles this semester (not revoked), or,
//      for actions that allow it, holds a live assignment of the action's kind whose
//      scope covers the target.
// Roles and assignments are separate: a role says what kind of work someone may do,
// an assignment names the particular track or application they were given. Actions
// that need no assignment never ask for one. A failed lookup refuses ("lookup_failed",
// which an API should answer with 503, never with "allowed").
//
// Role codes come from the 15 Permission Matrix §2. EV (evaluator) and CT (contact
// person) are assignments, not roles.

export const BOARD = Object.freeze(["H", "V", "MD", "TR", "TD"]);          // EB
export const MANAGER_ROLES = Object.freeze(["PR", "CL", "MM"]);
export const STAFF = Object.freeze([...BOARD, ...MANAGER_ROLES]);           // STAFF = EB + PR, CL, MM
export const ROLES = STAFF;

/**
 * Each action: `roles` that allow it, and optionally `assignment`, a kind of task
 * that allows it for the assigned scope only. Recruitment rows follow 15 §4 and
 * PM-B/C/G; account rows follow §7 and PM-I. Selection decisions other than the
 * president's final say are left out until that step is designed.
 */
export const ACTIONS = Object.freeze({
	// Operator decision 2026-12-22: every staff member (EB and managers) reads applications in
	// full, contacts and academic details included; everything that changes recruiting —
	// switches, forms, entries, corrections, withdrawals, evaluations, contacts, selection,
	// deletion, receipt e-mail — is the president's alone. Tasks (intake, contact, withdrawal)
	// grant nothing here any more; an evaluator task counts only for the president
	// (selection.js). Returning members' opinions are read by every staff member too (operator,
	// 2026-12-22), still shown apart and never used for evaluation or selection.
	"recruitment.window.manage": { roles: ["H"] },
	"recruitment.form.edit": { roles: ["H"] },
	"applications.delete": { roles: ["H"] },
	"applications.answers.read": { roles: STAFF },
	"applications.academic.read": { roles: STAFF },
	"applications.contacts.read": { roles: STAFF },
	"applications.returning_opinions.read": { roles: STAFF },
	"applications.manual_intake": { roles: ["H"] },
	"applications.correct_merge": { roles: ["H"] },
	"applications.withdraw": { roles: ["H"] },
	"evaluations.assign": { roles: ["H"] },
	"evaluations.read_all": { roles: ["H"] },
	// An evaluator task counts only for someone who also holds H (`withRole`): nobody else evaluates.
	"evaluations.read_assigned": { roles: [], assignment: "evaluator", withRole: ["H"] },
	"evaluations.write_own": { roles: [], assignment: "evaluator", withRole: ["H"] },
	"evaluations.correct": { roles: ["H"] },
	"evaluations.finalize": { roles: ["H"] },
	"selection.finalize": { roles: ["H"] },
	"selection.contact_log.write": { roles: ["H"] },
	// Recruitment Admin-2 (PM-B): proposals come from the president and the track's lead
	// board member (selection_leads, checked in src/lib/application/selection.js), whom the
	// president or vice president names; the applicant's answer is recorded by EB or the
	// contact person for that application.
	"selection.propose": { roles: ["H"] },
	"selection.leads.manage": { roles: ["H"] },
	"selection.response.write": { roles: ["H"] },
	// Recruitment Admin-3 (§9): the selection end date and the retention list are the president's.
	"recruitment.retention.manage": { roles: ["H"] },
	// §9: removing an application's evaluation and contact records after the retention date.
	"applications.records.delete": { roles: ["H"] },
	// Receipt e-mail (Application C): H/V see the sending state and settle unclear sends
	// (mark sent after checking the club Gmail, or send once more); the president alone
	// sends the test message to their own address and resumes sending after a stop.
	"recruitment.mail.manage": { roles: ["H"] },
	"recruitment.mail.admin": { roles: ["H"] },
	// No route uses this yet: kept for the deletion-request removal (purgeMember in writes.js).
	"members.purge": { roles: ["H"] },
	// Staff operations (src/lib/members/ops.js): registering staff, roles and tasks given
	// or taken back, offboarding — the president only (operator decision 2026-12-16).
	"members.ops": { roles: ["H"] },
	// Ordinary members (src/lib/members/join.js): join requests seen, approved and refused,
	// and members linked to their league player, the president only. No route uses it yet.
	"members.join.manage": { roles: ["H"] },
	// §7: manager role and task changes H, V; everything else (board roles, accounts,
	// removals) H only. What each one returns is limited in audit.js, not only here.
	"audit.read_manager": { roles: ["H", "V"] },
	"audit.read_all": { roles: ["H"] },
});

/** A sign-in address as stored: trimmed, lower case. */
export function normalizeEmail(email) {
	return typeof email === "string" ? email.trim().toLowerCase() : "";
}

/**
 * What the database says about this e-mail for this semester, or null when no
 * member owns it. `db.all(sql, ...params)` returns the rows (D1 or a test stand-in).
 */
export async function loadActor(db, email, season) {
	const address = normalizeEmail(email);
	if (!address) return null;
	const [owner] = await db.all(
		`SELECT m.member_id, m.purged_at FROM member_emails e JOIN members m ON m.member_id = e.member_id
		 WHERE e.email = ?1 AND e.removed_at IS NULL`, address);
	if (!owner) return null;
	return actorOf(db, owner, season);
}

/**
 * The same for a member found another way (a Google sign-in session): their rows for
 * `season`, or null when there is no such member.
 */
export async function loadActorById(db, memberId, season) {
	if (typeof memberId !== "string" || !memberId) return null;
	const [owner] = await db.all("SELECT member_id, purged_at FROM members WHERE member_id = ?1", memberId);
	return owner ? actorOf(db, owner, season) : null;
}

async function actorOf(db, owner, season) {
	const [term] = await db.all("SELECT status FROM member_terms WHERE member_id = ?1 AND season = ?2", owner.member_id, season);
	const roles = await db.all("SELECT role FROM role_grants WHERE member_id = ?1 AND season = ?2 AND revoked_at IS NULL", owner.member_id, season);
	const tasks = await db.all("SELECT kind, scope FROM assignments WHERE member_id = ?1 AND season = ?2 AND revoked_at IS NULL", owner.member_id, season);
	return {
		memberId: owner.member_id,
		active: owner.purged_at == null && term?.status === "active",
		roles: new Set(roles.map((r) => r.role)),
		assignments: tasks.map((t) => ({ kind: t.kind, scope: t.scope })),
	};
}

/** Does an assignment's scope cover the target? '*' covers all; otherwise the track or the application. */
export function scopeCovers(scope, target = {}) {
	if (scope === "*") return true;
	if (target.applicationId != null && scope === `app:${target.applicationId}`) return true;
	return target.track != null && scope === target.track;
}

/** The decision for an already loaded actor (null = no member). */
export function decide(actor, action, target = {}) {
	if (!actor) return { allow: false, status: "no_member" };
	if (!actor.active) return { allow: false, status: "inactive" };
	const rule = Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : null;
	if (!rule) return { allow: false, status: "unknown_action" };
	if (rule.roles.some((r) => actor.roles.has(r))) return { allow: true, status: "ok", via: "role" };
	if (rule.assignment && (!rule.withRole || rule.withRole.some((r) => actor.roles.has(r)))
		&& actor.assignments.some((a) => a.kind === rule.assignment && scopeCovers(a.scope, target))) {
		return { allow: true, status: "ok", via: "assignment" };
	}
	return { allow: false, status: "no_permission" };
}

/** Load and decide in one call; any lookup error refuses. */
export async function authorize(db, { email, season, action, target }) {
	let actor;
	try {
		actor = await loadActor(db, email, season);
	} catch {
		return { allow: false, status: "lookup_failed", memberId: null };
	}
	return { ...decide(actor, action, target), memberId: actor?.memberId ?? null };
}

/**
 * May this actor give or take back this role for that member (15 §7, PM-I)? The
 * president: any role, their own included (an approved second role). The vice
 * president: PR/CL/MM for someone else only — never their own roles and never a board
 * role. Nobody else. A semester's last usable president is kept by the SQL in
 * writes.js, not here; the first president row is put in by hand at setup.
 */
export function canChangeRole(actor, role, targetMemberId) {
	if (!actor?.active || !ROLES.includes(role)) return false;
	if (actor.roles.has("H")) return true;
	if (targetMemberId === actor.memberId || BOARD.includes(role)) return false;
	return actor.roles.has("V");
}
