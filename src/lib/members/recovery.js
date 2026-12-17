// The first president and recovery (tables in migrations-members/0007_recovery.sql; the
// HTTP side is functions/api/members-recovery.js). Local only for now: no live members
// database exists and the live Worker has no route to this.
//
// Who may run it: the recovery path has its own Cloudflare Access app (only the recovery
// operator on its allow list) and is open only while MEMBERS_RECOVERY_UNTIL names a time
// less than 24 hours ahead (recoveryOpen below). Inside the database:
//   * the first registration ("bootstrap") runs once: only while recovery_state has no
//     row and no H grant was ever made. It creates the signed-in operator as a member with
//     H for the current semester and writes recovery_state (initialized, operator_member)
//     in the same batch. After that it is refused for good: no president left is a
//     recovery, never a second first registration;
//   * every other operation needs the signed-in address to be a live address of
//     recovery_state.operator_member, checked again inside the batch;
//   * grant_h gives H for the current semester to an existing member who is active then
//     and has a live address. Never to the operator (they never give themselves H here),
//     never a new member, nothing but H;
//   * revoke_h takes H back but, like the president's own operations, never the last
//     usable president (writes.js revokeRole keeps that guard);
//   * lockout takes H back even from the last usable president. Then, in the same batch,
//     recovery_state.needs_recovery_since is set, and the staff and recruiting admin APIs
//     refuse everything until "resume";
//   * email replaces a member's sign-in addresses with one new address: the person proved
//     it by signing in with it (a claim, recruit Access app, within CLAIM_MINUTES), and
//     the operator records two different kinds of evidence that it is the same person.
//     Roles, tasks and leads stay exactly as they were. Never the operator's own;
//   * resume clears needs_recovery_since once the current semester has a usable
//     president who signed in through the staff Access app after the lockout.
// Every operation except bootstrap and resume needs one of four reason codes and at
// least one kind of evidence (codes only); none takes free text. Same batch rules as
// ops.js: one D1 batch, existing writes.js helpers each with a fresh write_id, checks
// as INSERTs into op_guards whose `ok` must be 1, and the operation row keyed by the
// page's operation id (the same id runs once).
// Cloudflare Access is separate: its allow lists and sessions are changed by hand in the
// Zero Trust dashboard, and this file never assumes they match the database.
import { normalizeEmail } from "./authz.js";
import { createMember, grantRole, revokeRole, addEmail, removeEmail, usableH } from "./writes.js";
import { SEASON_RE, OP_ID_RE, newMemberId, requestHash } from "./ops.js";

export const RECOVERY_KINDS = Object.freeze(["bootstrap", "grant_h", "revoke_h", "lockout", "email", "resume"]);
/** Why an emergency operation is needed (no free text). */
export const REASON_CODES = Object.freeze(["unreachable", "lost_email", "compromised", "no_successor"]);
/** How the operator checked who the person is. */
export const EVIDENCE_CODES = Object.freeze(["in_person", "video_call", "club_channel", "staff_confirm"]);
/** The recovery path may be opened at most this far ahead. */
export const MAX_OPEN_MS = 24 * 60 * 60 * 1000;
/** A proved address is good for this long. */
export const CLAIM_MINUTES = 30;

const MEMBER_RE = /^M_[0-9A-Z]{16}$/;
const NAME_MAX = 50;
const EMAIL_MAX = 254;
const isStr = (v) => typeof v === "string";

const BODY_KEYS = {
	bootstrap: ["opId", "kind", "name"],
	grant_h: ["opId", "kind", "memberId", "reason", "evidence"],
	revoke_h: ["opId", "kind", "memberId", "reason", "evidence"],
	lockout: ["opId", "kind", "memberId", "reason", "evidence"],
	email: ["opId", "kind", "memberId", "newEmail", "reason", "evidence"],
	resume: ["opId", "kind"],
};
/** How many different kinds of evidence each operation needs. */
const EVIDENCE_MIN = { bootstrap: 0, grant_h: 1, revoke_h: 1, lockout: 1, email: 2, resume: 0 };

/**
 * Is the recovery path open? `until` is MEMBERS_RECOVERY_UNTIL: a UTC time
 * (YYYY-MM-DDTHH:MM[:SS[.sss]]Z). Open only while it is ahead of `now` and at most
 * MAX_OPEN_MS ahead; anything else (missing, malformed, past, too far) is closed.
 */
export function recoveryOpen(until, now = Date.now()) {
	const m = isStr(until) ? /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d)(?:\.\d{1,3})?)?Z$/.exec(until) : null;
	if (!m) return false;
	const t = Date.parse(until);
	if (!Number.isFinite(t) || !Number.isFinite(now)) return false;
	// A date that doesn't exist (Feb 30, hour 24) is closed, not rolled over to the next day.
	const d = new Date(t);
	const parts = [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()];
	if (m.slice(1, 7).some((v, i) => v !== undefined && Number(v) !== parts[i])) return false;
	return t > now && t - now <= MAX_OPEN_MS;
}

/** SHA-256 of a normalised address, as hex (what recovery_claims keeps). */
export async function emailHash(email) {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(normalizeEmail(email)));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const validEmail = (e) => Boolean(e) && e.length <= EMAIL_MAX && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

/** Checks the shape of a request: { op } with normalised values, or { error: "invalid" }. */
export function parseRecovery(body, current) {
	const bad = { error: "invalid" };
	if (!body || typeof body !== "object" || Array.isArray(body)) return bad;
	const kind = body.kind;
	if (!isStr(kind) || !RECOVERY_KINDS.includes(kind)) return bad;
	if (Object.keys(body).some((k) => !BODY_KEYS[kind].includes(k))) return bad;
	if (!isStr(body.opId) || !OP_ID_RE.test(body.opId)) return bad;
	if (!isStr(current) || !SEASON_RE.test(current)) return bad;
	const op = { kind, opId: body.opId, season: current, reason: kind === "bootstrap" ? "initial" : kind === "resume" ? "resolved" : body.reason, evidence: [] };
	if (kind === "bootstrap") {
		if (!isStr(body.name) || !body.name.trim() || [...body.name.trim()].length > NAME_MAX) return bad;
		op.name = body.name.trim();
		return { op };
	}
	if (kind === "resume") return { op };
	if (!isStr(body.reason) || !REASON_CODES.includes(body.reason)) return bad;
	if (!isStr(body.memberId) || !MEMBER_RE.test(body.memberId)) return bad;
	op.memberId = body.memberId;
	const evidence = body.evidence;
	if (!Array.isArray(evidence) || evidence.some((c) => !isStr(c) || !EVIDENCE_CODES.includes(c))) return bad;
	if (new Set(evidence).size !== evidence.length || evidence.length < EVIDENCE_MIN[kind]) return bad;
	op.evidence = [...evidence].sort((a, b) => EVIDENCE_CODES.indexOf(a) - EVIDENCE_CODES.indexOf(b));
	if (kind === "email") {
		if (!isStr(body.newEmail)) return bad;
		const email = normalizeEmail(body.newEmail);
		if (!validEmail(email)) return bad;
		op.newEmail = email;
	}
	return { op };
}

// ---- Reading ----

const all = async (db, sql, ...params) => (await db.prepare(sql).bind(...params).all()).results;
const first = (db, sql, ...params) => db.prepare(sql).bind(...params).first();

/** The recovery_state row as { initializedAt, operatorMember, needsRecoverySince }, or null. */
export async function readState(db) {
	const row = await first(db, "SELECT initialized_at, operator_member, needs_recovery_since FROM recovery_state WHERE id = 1");
	return row ? { initializedAt: row.initialized_at, operatorMember: row.operator_member, needsRecoverySince: row.needs_recovery_since ?? null } : null;
}

/** Is recovery needed (the staff and recruiting admin APIs refuse everything then)? */
export async function recoveryNeeded(db) {
	return Boolean((await readState(db))?.needsRecoverySince);
}

/** Who is signed in on the recovery path: { initialized, isOperator, operatorMember }. */
export async function loadOperator(db, email) {
	const state = await readState(db);
	if (!state) return { initialized: false, isOperator: false, operatorMember: null };
	const live = await first(db, `SELECT 1 AS x FROM member_emails e JOIN members m ON m.member_id = e.member_id AND m.purged_at IS NULL
		WHERE e.member_id = ?1 AND e.email = ?2 AND e.removed_at IS NULL`, state.operatorMember, normalizeEmail(email));
	return { initialized: true, isOperator: Boolean(live), operatorMember: state.operatorMember };
}

/** Usable presidents of a semester (usableH in writes.js). */
async function presidents(db, season) {
	return Number((await first(db, `SELECT COUNT(*) AS n FROM role_grants g WHERE g.role = 'H' AND g.revoked_at IS NULL AND g.season = ?1
		AND ${usableH("= g.member_id", "?1")}`, season))?.n ?? 0);
}

/** For the operator's screen: the state, the members (names and addresses included) and the operations. */
export async function readRecovery(db, current) {
	const state = await readState(db);
	const [people, emails, terms, roles, ops, evidence] = await Promise.all([
		all(db, "SELECT member_id, display_name FROM members WHERE purged_at IS NULL ORDER BY display_name, member_id"),
		all(db, "SELECT member_id, email FROM member_emails WHERE removed_at IS NULL ORDER BY email_id"),
		all(db, "SELECT member_id, status FROM member_terms WHERE season = ?1", current),
		all(db, "SELECT member_id, role FROM role_grants WHERE season = ?1 AND revoked_at IS NULL", current),
		all(db, "SELECT op_id, kind, operator, target_member, season, reason_code, presidents_after, at FROM recovery_operations ORDER BY at DESC, op_id LIMIT 50"),
		all(db, "SELECT op_id, code FROM recovery_evidence"),
	]);
	const byMember = new Map(people.map((p) => [p.member_id, { memberId: p.member_id, name: p.display_name, emails: [], term: null, roles: [] }]));
	for (const e of emails) byMember.get(e.member_id)?.emails.push(e.email);
	for (const t of terms) { const p = byMember.get(t.member_id); if (p) p.term = t.status; }
	for (const r of roles) byMember.get(r.member_id)?.roles.push(r.role);
	const lastSignin = state?.needsRecoverySince
		? (await first(db, `SELECT max(s.at) AS at FROM recovery_signins s WHERE ${validSignin("s", "?1", "?2")}`, current, state.needsRecoverySince))?.at ?? null
		: null;
	return {
		current,
		initialized: Boolean(state),
		initializedAt: state?.initializedAt ?? null,
		operatorMember: state?.operatorMember ?? null,
		needsRecoverySince: state?.needsRecoverySince ?? null,
		lastSignin,
		presidents: await presidents(db, current),
		people: [...byMember.values()],
		operations: ops.map((o) => ({
			opId: o.op_id, kind: o.kind, operator: o.operator, member: o.target_member, season: o.season, reason: o.reason_code,
			presidentsAfter: Number(o.presidents_after), at: o.at,
			evidence: evidence.filter((e) => e.op_id === o.op_id).map((e) => e.code).sort((a, b) => EVIDENCE_CODES.indexOf(a) - EVIDENCE_CODES.indexOf(b)),
		})),
	};
}

// ---- Writes outside an operation ----

/**
 * The signed-in address proves itself (e-mail recovery, step 1): keeps its hash and the
 * time. Answers "saved" or "used" (an address already used by a recovery is not claimed
 * again).
 */
export async function claimAddress(db, email, at = null) {
	const hash = await emailHash(email);
	// Stamped with the database's own clock (the one CLAIM_FRESH reads); `at` only in tests.
	const r = await db.prepare(`INSERT INTO recovery_claims (email_hash, claimed_at) VALUES (?1, coalesce(?2, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))
		ON CONFLICT (email_hash) DO UPDATE SET claimed_at = excluded.claimed_at WHERE recovery_claims.used_by_op IS NULL`).bind(hash, at).run();
	return Number(r?.meta?.changes ?? 0) > 0 ? "saved" : "used";
}

/**
 * A usable president of `season` signed in through the staff Access app while recovery
 * is needed (what "resume" waits for). Answers true when it was recorded.
 */
export async function recordSignin(db, memberId, email, season, at = new Date().toISOString()) {
	// The address signed in with must be one of the member's live addresses at that moment
	// (checked in the INSERT itself); its row id is kept, never the address.
	const r = await db.prepare(`INSERT INTO recovery_signins (member_id, email_id, season, at)
		SELECT ?1, e.email_id, ?3, ?4 FROM member_emails e
		WHERE e.member_id = ?1 AND e.email = ?2 AND e.removed_at IS NULL
		  AND EXISTS (SELECT 1 FROM recovery_state WHERE id = 1 AND needs_recovery_since IS NOT NULL)
		  AND ${usableH("= ?1", "?3")}`).bind(memberId, normalizeEmail(email), season, at).run();
	return Number(r?.meta?.changes ?? 0) > 0;
}

/**
 * SQL: sign-in row `s` counts for resume — this semester, made at or after the lockout
 * (`since`), by someone who is a usable president now, with the address row it was made
 * with still live and still theirs.
 */
function validSignin(s, season, since) {
	return `${s}.season = ${season} AND ${s}.at >= ${since} AND ${usableH(`= ${s}.member_id`, season)}
		AND EXISTS (SELECT 1 FROM member_emails se WHERE se.email_id = ${s}.email_id AND se.member_id = ${s}.member_id AND se.removed_at IS NULL)`;
}

/** SQL: a claim row's time is inside the last CLAIM_MINUTES by the database's own clock (not ahead of it). */
const CLAIM_FRESH = `claimed_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-${CLAIM_MINUTES} minutes')
	AND claimed_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;

// ---- Building the batch ----

/**
 * The failures that mean "something changed between the look and the batch": a guard
 * row (ok = 1), an address or a write id taken meanwhile, a second first registration,
 * a claim used meanwhile. Anything else (a foreign key, NOT NULL or other CHECK, a
 * missing table) is a real fault and goes up as 503.
 */
const STALE_ERROR = /CHECK constraint failed: ok = 1|UNIQUE constraint failed: (member_emails\.email|write_claims\.write_id|recovery_state\.id|recovery_operations\.op_id)\b|recovery_claims: used once/;

const nowIso = () => new Date().toISOString();
const randomHex = (bytes) => [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
const newWriteId = () => `rec-${randomHex(16)}`;

/** A check row: the batch stops unless `condition` (SQL, may use ?1 = op id) is true. */
const guard = (opId, step, condition, params = []) =>
	[`INSERT INTO op_guards (op_id, step, ok) SELECT ?1, '${step}', CASE WHEN ${condition} THEN 1 ELSE 0 END`, [opId, ...params]];

/** SQL: how many live roles, tasks and track leads `m` holds in season `s` (placeholders). */
const rightsCount = (m, s) => `((SELECT COUNT(*) FROM role_grants WHERE member_id = ${m} AND season = ${s} AND revoked_at IS NULL)
	+ (SELECT COUNT(*) FROM assignments WHERE member_id = ${m} AND season = ${s} AND revoked_at IS NULL)
	+ (SELECT COUNT(*) FROM selection_leads WHERE member_id = ${m} AND season = ${s} AND revoked_at IS NULL))`;
/** SQL: every live right of `m`, any semester (for "nothing else changed"). */
const allRightsCount = (m) => `((SELECT COUNT(*) FROM role_grants WHERE member_id = ${m} AND revoked_at IS NULL)
	+ (SELECT COUNT(*) FROM assignments WHERE member_id = ${m} AND revoked_at IS NULL)
	+ (SELECT COUNT(*) FROM selection_leads WHERE member_id = ${m} AND revoked_at IS NULL))`;

/** H taken back with no last-president guard (lockout only). Same rows as writes.js revokeRole. */
function lockoutRevoke({ memberId, season, by, at, writeId }) {
	return [
		["INSERT INTO write_claims (write_id, at) VALUES (?1, ?2)", [writeId, at]],
		[`UPDATE role_grants SET revoked_at = ?3, revoked_by = ?4, revoke_reason = 'lockout', write_id = ?5
		  WHERE member_id = ?1 AND season = ?2 AND role = 'H' AND revoked_at IS NULL`, [memberId, season, at, by, writeId]],
		[`INSERT INTO audit_log (at, actor, action, target_type, target_id, write_id)
		  SELECT ?1, ?2, 'role.revoke.H', 'member', ?3, ?4 WHERE EXISTS (SELECT 1 FROM role_grants WHERE write_id = ?4)`,
			[at, by, memberId, writeId]],
	];
}

/**
 * Looks at the database and gives either { refuse: code } (why it can't run as asked:
 * the page shows it) or the plan. `operator` = { initialized, isOperator, operatorMember }
 * from loadOperator, `email` the signed-in address.
 */
export async function planRecovery(db, op, { operator, email, current }) {
	const at = nowIso();
	const steps = [];
	const before = [];
	const after = [];
	const tail = [];
	const step = (pairs) => steps.push(pairs);
	const signedIn = normalizeEmail(email);

	if (op.kind === "bootstrap") {
		if (operator.initialized) return { refuse: "initialized" };
		if (await first(db, "SELECT 1 AS x FROM role_grants WHERE role = 'H' LIMIT 1")) return { refuse: "presidents_exist" };
		if (!validEmail(signedIn)) return { refuse: "invalid" };
		if (await first(db, "SELECT 1 AS x FROM member_emails WHERE email = ?1 AND removed_at IS NULL", signedIn)) return { refuse: "email_taken" };
		const memberId = newMemberId();
		before.push(["first", "NOT EXISTS (SELECT 1 FROM recovery_state) AND NOT EXISTS (SELECT 1 FROM role_grants WHERE role = 'H')", []]);
		step(createMember({ memberId, displayName: op.name, email: signedIn, season: current, by: "setup", at, writeId: newWriteId() }));
		step(grantRole({ memberId, season: current, role: "H", by: "setup", at, writeId: newWriteId() }));
		tail.push(["INSERT INTO recovery_state (id, initialized_at, operator_member) VALUES (1, ?1, ?2)", [at, memberId]]);
		after.push(["president", usableH("= ?2", "?3"), [memberId, current]]);
		after.push(["state", "EXISTS (SELECT 1 FROM recovery_state WHERE id = 1 AND operator_member = ?2)", [memberId]]);
		return { memberId, by: memberId, auditBy: "setup", at, steps, before, after, tail };
	}

	if (!operator.initialized) return { refuse: "not_initialized" };
	if (!operator.isOperator) return { refuse: "not_operator" };
	const by = operator.operatorMember;
	// The operator is still the operator, signing in with that exact address.
	before.push(["operator", `EXISTS (SELECT 1 FROM recovery_state s JOIN members m ON m.member_id = s.operator_member AND m.purged_at IS NULL
		WHERE s.id = 1 AND s.operator_member = ?2 AND EXISTS (SELECT 1 FROM member_emails e WHERE e.member_id = ?2 AND e.email = ?3 AND e.removed_at IS NULL))`,
		[by, signedIn]]);

	if (op.kind === "resume") {
		const state = await readState(db);
		if (!state.needsRecoverySince) return { refuse: "not_needed" };
		const signer = await first(db, `SELECT s.signin_id, s.member_id FROM recovery_signins s WHERE ${validSignin("s", "?1", "?2")}
			ORDER BY s.at DESC, s.signin_id DESC LIMIT 1`, current, state.needsRecoverySince);
		if (!(await presidents(db, current))) return { refuse: "no_president" };
		if (!signer) return { refuse: "no_signin" };
		// The same lockout is still the one open, and the sign-in this resume names still counts.
		before.push(["same_lockout", "EXISTS (SELECT 1 FROM recovery_state WHERE id = 1 AND needs_recovery_since = ?2)", [state.needsRecoverySince]]);
		before.push(["signin", `EXISTS (SELECT 1 FROM recovery_signins s WHERE s.signin_id = ?2 AND ${validSignin("s", "?3", "?4")})`,
			[signer.signin_id, current, state.needsRecoverySince]]);
		tail.push(["UPDATE recovery_state SET needs_recovery_since = NULL WHERE id = 1 AND needs_recovery_since = ?1", [state.needsRecoverySince]]);
		after.push(["resumed", "EXISTS (SELECT 1 FROM recovery_state WHERE id = 1 AND needs_recovery_since IS NULL)", []]);
		return { memberId: signer.member_id, by, auditBy: by, at, steps, before, after, tail };
	}

	const memberId = op.memberId;
	const target = await first(db, "SELECT member_id FROM members WHERE member_id = ?1 AND purged_at IS NULL", memberId);
	if (!target) return { refuse: "not_found" };
	// The newest audit row about this member: the batch stops if any newer one appears.
	const seen = Number((await first(db, "SELECT coalesce(max(audit_id), 0) AS n FROM audit_log WHERE target_type = 'member' AND target_id = ?1", memberId))?.n ?? 0);
	before.push(["fresh", "NOT EXISTS (SELECT 1 FROM audit_log WHERE target_type = 'member' AND target_id = ?2 AND audit_id > ?3)", [memberId, seen]]);
	const holdsH = Boolean(await first(db, "SELECT 1 AS x FROM role_grants WHERE member_id = ?1 AND season = ?2 AND role = 'H' AND revoked_at IS NULL", memberId, current));
	const rights = Number((await first(db, `SELECT ${rightsCount("?1", "?2")} AS n`, memberId, current))?.n ?? 0);

	if (op.kind === "grant_h") {
		if (memberId === by) return { refuse: "self" };
		if (holdsH) return { refuse: "already" };
		const term = (await first(db, "SELECT status FROM member_terms WHERE member_id = ?1 AND season = ?2", memberId, current))?.status;
		if (term !== "active") return { refuse: "inactive" };
		if (!(await first(db, "SELECT 1 AS x FROM member_emails WHERE member_id = ?1 AND removed_at IS NULL", memberId))) return { refuse: "no_email" };
		before.push(["not_operator", "?2 <> ?3", [memberId, by]]);
		step(grantRole({ memberId, season: current, role: "H", by, at, writeId: newWriteId() }));
		after.push(["president", usableH("= ?2", "?3"), [memberId, current]]);
		after.push(["only_h", `${rightsCount("?2", "?3")} = ?4`, [memberId, current, rights + 1]]);
	} else if (op.kind === "revoke_h") {
		if (memberId === by) return { refuse: "self" };
		if (!holdsH) return { refuse: "not_held" };
		before.push(["not_operator", "?2 <> ?3", [memberId, by]]);
		if ((await presidents(db, current)) <= 1 && await first(db, `SELECT 1 AS x WHERE ${usableH("= ?1", "?2")}`, memberId, current)) return { refuse: "last_president" };
		step(revokeRole({ memberId, season: current, role: "H", reason: "recovery", by, at, writeId: newWriteId() }));
		after.push(["kept", `EXISTS (SELECT 1 FROM role_grants g WHERE g.role = 'H' AND g.revoked_at IS NULL AND g.season = ?2 AND ${usableH("= g.member_id", "?2")})`, [current]]);
		after.push(["only_h", `${rightsCount("?2", "?3")} = ?4`, [memberId, current, rights - 1]]);
	} else if (op.kind === "lockout") {
		if (memberId === by) return { refuse: "self" };
		if (!holdsH) return { refuse: "not_held" };
		before.push(["not_operator", "?2 <> ?3", [memberId, by]]);
		step(lockoutRevoke({ memberId, season: current, by, at, writeId: newWriteId() }));
		tail.push([`UPDATE recovery_state SET needs_recovery_since = coalesce(needs_recovery_since, ?1)
			WHERE id = 1 AND NOT EXISTS (SELECT 1 FROM role_grants g WHERE g.role = 'H' AND g.revoked_at IS NULL AND g.season = ?2
			AND ${usableH("= g.member_id", "?2")})`, [at, current]]);
		after.push(["only_h", `${rightsCount("?2", "?3")} = ?4`, [memberId, current, rights - 1]]);
		// Either a usable president is left, or the database now says recovery is needed.
		after.push(["blocked", `EXISTS (SELECT 1 FROM role_grants g WHERE g.role = 'H' AND g.revoked_at IS NULL AND g.season = ?2 AND ${usableH("= g.member_id", "?2")})
			OR EXISTS (SELECT 1 FROM recovery_state WHERE id = 1 AND needs_recovery_since IS NOT NULL)`, [current]]);
	} else if (op.kind === "email") {
		if (memberId === by) return { refuse: "self" };
		if (await first(db, "SELECT 1 AS x FROM member_emails WHERE email = ?1 AND removed_at IS NULL", op.newEmail)) return { refuse: "email_taken" };
		const hash = await emailHash(op.newEmail);
		const claim = await first(db, `SELECT 1 AS x FROM recovery_claims WHERE email_hash = ?1 AND used_by_op IS NULL AND ${CLAIM_FRESH}`, hash);
		if (!claim) return { refuse: "no_claim" };
		const old = (await all(db, "SELECT email FROM member_emails WHERE member_id = ?1 AND removed_at IS NULL ORDER BY email_id", memberId)).map((r) => r.email);
		const allRights = Number((await first(db, `SELECT ${allRightsCount("?1")} AS n`, memberId))?.n ?? 0);
		before.push(["not_operator", "?2 <> ?3", [memberId, by]]);
		step(addEmail({ memberId, email: op.newEmail, by, at, writeId: newWriteId() }));
		for (const e of old) step(removeEmail({ memberId, email: e, season: current, by, at, writeId: newWriteId() }));
		// Marked used only after the operation row exists (it points at it).
		// Fresh by the database's clock when the batch runs, not when it was planned.
		tail.push([`UPDATE recovery_claims SET used_by_op = ?1 WHERE email_hash = ?2 AND used_by_op IS NULL AND ${CLAIM_FRESH}`, [op.opId, hash]]);
		after.push(["claim", "EXISTS (SELECT 1 FROM recovery_claims WHERE email_hash = ?2 AND used_by_op = ?1)", [hash]]);
		after.push(["address", `EXISTS (SELECT 1 FROM member_emails WHERE member_id = ?2 AND email = ?3 AND removed_at IS NULL)
			AND NOT EXISTS (SELECT 1 FROM member_emails WHERE member_id = ?2 AND email <> ?3 AND removed_at IS NULL)`, [memberId, op.newEmail]]);
		after.push(["rights_kept", `${allRightsCount("?2")} = ?3`, [memberId, allRights]]);
	}
	return { memberId, by, auditBy: by, at, steps, before, after, tail };
}

/**
 * The whole batch, as [sql, params] pairs: the checks before, every step, the operation
 * row with its evidence and step list, its own audit row, the state change, the checks
 * after (every step changed something, plus the operation's own), and clearing op_guards.
 */
export function buildRecoveryBatch(op, plan, { current, hash }) {
	const { memberId, by, auditBy, at, steps, before, after, tail } = plan;
	const opWrite = newWriteId();
	const writeIds = steps.map((pairs) => pairs[0][1][0]);
	const list = [
		...before.map(([name, condition, params]) => guard(op.opId, name, condition, params)),
		...steps.flat(),
		[`INSERT INTO recovery_operations (op_id, kind, operator, target_member, season, reason_code, presidents_after, request_hash, at)
		  SELECT ?1, ?2, ?3, ?4, ?5, ?6, (SELECT COUNT(*) FROM role_grants g WHERE g.role = 'H' AND g.revoked_at IS NULL AND g.season = ?5
		    AND ${usableH("= g.member_id", "?5")}), ?7, ?8`,
			[op.opId, op.kind, by, memberId, current, op.reason, hash, at]],
		...op.evidence.map((code) => ["INSERT INTO recovery_evidence (op_id, code) VALUES (?1, ?2)", [op.opId, code]]),
		...writeIds.map((w, i) => ["INSERT INTO recovery_op_steps (op_id, seq, write_id) VALUES (?1, ?2, ?3)", [op.opId, i, w]]),
		["INSERT INTO write_claims (write_id, at) VALUES (?1, ?2)", [opWrite, at]],
		[`INSERT INTO audit_log (at, actor, action, target_type, target_id, write_id)
		  SELECT ?1, ?2, ?3, 'member', ?4, ?5 WHERE EXISTS (SELECT 1 FROM recovery_operations WHERE op_id = ?6)`,
			[at, auditBy, `recovery.${op.kind}.${op.reason}`, memberId, opWrite, op.opId]],
		...tail,
		...writeIds.map((w) => guard(op.opId, "step", "EXISTS (SELECT 1 FROM audit_log WHERE write_id = ?2)", [w])),
		...after.map(([name, condition, params]) => guard(op.opId, name, condition, params)),
		["DELETE FROM op_guards WHERE op_id = ?1", [op.opId]],
	];
	return { list, writeIds };
}

/**
 * Runs one recovery operation. Answers { status: "applied", opId, memberId, steps },
 * { status: "done_before", … } (same id, same request, already run), { status:
 * "conflict" } (same id, another request), { status: <refusal code> }, or { status:
 * "stale" } (something changed between the look and the batch: nothing was written).
 * A database that can't be reached throws.
 */
export async function runRecovery(db, body, { operator, email, current }) {
	const parsed = parseRecovery(body, current);
	if (parsed.error) return { status: "invalid" };
	const { op } = parsed;
	const hash = await requestHash(body);
	const earlier = async () => {
		const row = await first(db, `SELECT request_hash, target_member, (SELECT COUNT(*) FROM recovery_op_steps WHERE op_id = ?1) AS steps
			FROM recovery_operations WHERE op_id = ?1`, op.opId);
		if (!row) return null;
		return row.request_hash === hash ? { status: "done_before", opId: op.opId, memberId: row.target_member, steps: Number(row.steps) } : { status: "conflict" };
	};
	const seenBefore = await earlier();
	if (seenBefore) return seenBefore;
	const plan = await planRecovery(db, op, { operator, email, current });
	if (plan.refuse) return (await earlier()) ?? { status: plan.refuse };
	const { list, writeIds } = buildRecoveryBatch(op, plan, { current, hash });
	try {
		await db.batch(list.map(([sql, params]) => db.prepare(sql).bind(...params)));
	} catch (e) {
		// Rolled back as a whole. A copy with the same id that got there first answers;
		// a failed check, a taken address or a second first registration is "stale".
		const now = await earlier();
		if (now) return now;
		if (STALE_ERROR.test(String(e?.message ?? ""))) return { status: "stale" };
		throw e;
	}
	return { status: "applied", opId: op.opId, memberId: plan.memberId, steps: writeIds.length };
}
