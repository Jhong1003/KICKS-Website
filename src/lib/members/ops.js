// Staff operations, president only (tables in migrations-members/0005_staff_ops.sql;
// the HTTP side is functions/api/members-admin.js). Local only for now: no live members
// database exists and the live Worker has no route to this.
//
// One operation = ONE D1 batch, all of it or nothing:
//   * every step is an existing helper from writes.js with its own fresh write_id (each
//     helper claims its own id), and the operation row ties them together under the
//     page's operation id (same id + same request = answered from the first run, same
//     id + another request = refused);
//   * checks before and after the steps are INSERTs into op_guards whose `ok` must be 1
//     (CASE WHEN <condition> THEN 1 ELSE 0 END): a false condition rolls the whole batch
//     back. Before: the person running it is still a usable president of the current
//     semester, signing in with that exact address still live, and nothing about the
//     target member has changed since the look (no newer audit row for them). After: every step really changed something (its audit row is there),
//     the current semester still has a usable president, and what the operation
//     promises holds (an offboarded person has nothing left, a task goes only to staff);
//   * the same conditions are looked at first, outside the batch, only to give the page
//     a clear reason; the batch checks them again, so a change made in between stops it.
// Who may run it (H) is decided before, from the rows (authz.js `members.ops`). The vice
// president's existing rights (evaluators, track leads) are elsewhere and unchanged.
// Cloudflare Access is separate: its allow list and sessions are changed by hand in the
// Zero Trust dashboard, and this file never assumes they match the database.
import { ROLES, STAFF, normalizeEmail } from "./authz.js";
import {
	createMember, setTerm, grantRole, revokeRole, assign, unassign, usableH, seasonOrder, seasonOrderSql,
} from "./writes.js";

const isStr = (v) => typeof v === "string";

export const SEASON_RE = /^(SP|FA)\d\d$/;
export const OP_ID_RE = /^[0-9a-f]{32}$/;
const MEMBER_RE = /^M_[0-9A-Z]{16}$/;
const APP_RE = /^[0-9a-f]{32}$/;
export const OP_KINDS = Object.freeze(["register", "grant", "revoke", "offboard", "reactivate"]);
export const TASK_KINDS = Object.freeze(["evaluator", "contact", "intake", "withdrawal"]);
export const TASK_TRACKS = Object.freeze(["player", "pr", "club", "match"]);
/** Reason codes each kind of operation accepts. */
export const REASONS = Object.freeze({
	register: ["new_staff", "handover"],
	grant: ["role_change", "handover", "correction"],
	revoke: ["role_change", "handover", "correction"],
	offboard: ["left", "handover", "correction"],
	reactivate: ["returning", "correction"],
});
const NAME_MAX = 50;
const EMAIL_MAX = 254;
const MAX_TASKS = 20;

const BODY_KEYS = {
	register: ["opId", "kind", "season", "name", "email", "roles", "tasks", "reason", "identityChecked"],
	grant: ["opId", "kind", "season", "memberId", "roles", "tasks", "reason"],
	revoke: ["opId", "kind", "season", "memberId", "roles", "tasks", "reason"],
	offboard: ["opId", "kind", "memberId", "reason"],
	reactivate: ["opId", "kind", "season", "memberId", "reason"],
};

/** The semester after `season` (SP27 → FA27 → SP28). */
export function nextSeason(season) {
	const n = seasonOrder(season);
	if (n == null) return null;
	const next = n + 1;
	if (next > 99 * 2 + 1) return null;
	return `${next % 2 ? "FA" : "SP"}${String(Math.floor(next / 2)).padStart(2, "0")}`;
}

const nowIso = () => new Date().toISOString();
const randomHex = (bytes) => [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
const newWriteId = () => `ops-${randomHex(16)}`;
const ALNUM = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
/** A new permanent member id: M_ and 16 random characters 0-9A-Z. */
export function newMemberId() {
	const raw = crypto.getRandomValues(new Uint8Array(16));
	return `M_${[...raw].map((b) => ALNUM[b % 36]).join("")}`;
}

/** Same request = same hash: keys sorted at every level, nothing else changed. */
export async function requestHash(body) {
	const sort = (v) => Array.isArray(v) ? v.map(sort)
		: v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])])) : v;
	const { opId: _ignored, ...rest } = body;
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(sort(rest))));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const taskKey = (t) => `${t.kind}|${t.scope}`;

/** Is this a task scope the operations accept? Never '*'; evaluators per application, intake per track. */
export function taskScopeOk(kind, scope) {
	if (typeof scope !== "string") return false;
	const isTrack = TASK_TRACKS.includes(scope);
	const isApp = scope.startsWith("app:") && APP_RE.test(scope.slice(4));
	if (kind === "evaluator") return isApp;
	if (kind === "intake") return isTrack;
	if (kind === "contact" || kind === "withdrawal") return isTrack || isApp;
	return false;
}

/**
 * Checks the shape of a request. Returns { op } with normalised values, or
 * { error: "invalid" }. `current` is the club's current semester (from the server).
 */
export function parseOp(body, current) {
	const bad = { error: "invalid" };
	if (!body || typeof body !== "object" || Array.isArray(body)) return bad;
	const kind = body.kind;
	if (!isStr(kind) || !OP_KINDS.includes(kind)) return bad;
	if (Object.keys(body).some((k) => !BODY_KEYS[kind].includes(k))) return bad;
	if (!isStr(body.opId) || !OP_ID_RE.test(body.opId)) return bad;
	if (!isStr(body.reason) || !REASONS[kind].includes(body.reason)) return bad;
	const cur = seasonOrder(current);
	const season = kind === "offboard" ? current : body.season;
	if (!isStr(season) || !SEASON_RE.test(season) || cur == null) return bad;
	// The current semester or the next one (a handover is prepared one semester ahead).
	if (seasonOrder(season) < cur || seasonOrder(season) > cur + 1) return bad;
	const op = { kind, opId: body.opId, season, reason: body.reason };
	if (kind === "register") {
		if (body.identityChecked !== true) return bad;
		if (typeof body.name !== "string" || !body.name.trim() || [...body.name.trim()].length > NAME_MAX) return bad;
		if (!isStr(body.email)) return bad;
		const email = normalizeEmail(body.email);
		if (!email || email.length > EMAIL_MAX || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return bad;
		op.name = body.name.trim();
		op.email = email;
	} else {
		if (!isStr(body.memberId) || !MEMBER_RE.test(body.memberId)) return bad;
		op.memberId = body.memberId;
	}
	if (kind === "register" || kind === "grant" || kind === "revoke") {
		const roles = body.roles ?? [];
		const tasks = body.tasks ?? [];
		if (!Array.isArray(roles) || !Array.isArray(tasks) || tasks.length > MAX_TASKS) return bad;
		if (roles.some((r) => !isStr(r) || !ROLES.includes(r)) || new Set(roles).size !== roles.length) return bad;
		for (const t of tasks) {
			if (!t || typeof t !== "object" || Array.isArray(t) || Object.keys(t).some((k) => k !== "kind" && k !== "scope")) return bad;
			if (!isStr(t.kind) || !TASK_KINDS.includes(t.kind) || !taskScopeOk(t.kind, t.scope)) return bad;
		}
		if (new Set(tasks.map(taskKey)).size !== tasks.length) return bad;
		if (kind === "register" && roles.length === 0) return bad;
		if (kind !== "register" && roles.length + tasks.length === 0) return bad;
		op.roles = [...roles].sort((a, b) => ROLES.indexOf(a) - ROLES.indexOf(b));
		op.tasks = tasks.map((t) => ({ kind: t.kind, scope: t.scope }));
	}
	return { op };
}

// ---- Reading ----

const all = async (db, sql, ...params) => (await db.prepare(sql).bind(...params).all()).results;
const first = (db, sql, ...params) => db.prepare(sql).bind(...params).first();

/** Live roles, tasks and track leads of one member in one semester. */
async function liveRights(db, memberId, season) {
	const [roles, tasks, leads] = await Promise.all([
		all(db, "SELECT role FROM role_grants WHERE member_id = ?1 AND season = ?2 AND revoked_at IS NULL", memberId, season),
		all(db, "SELECT kind, scope FROM assignments WHERE member_id = ?1 AND season = ?2 AND revoked_at IS NULL", memberId, season),
		all(db, "SELECT track FROM selection_leads WHERE member_id = ?1 AND season = ?2 AND revoked_at IS NULL", memberId, season),
	]);
	return { roles: roles.map((r) => r.role), tasks: tasks.map((t) => ({ kind: t.kind, scope: t.scope })), leads: leads.map((l) => l.track) };
}

/** How many usable presidents a semester has (see usableH in writes.js). */
export async function usablePresidents(db, season) {
	const row = await first(db, `SELECT COUNT(*) AS n FROM role_grants g WHERE g.role = 'H' AND g.revoked_at IS NULL AND g.season = ?1
		AND ${usableH("= g.member_id", "?1")}`, season);
	return Number(row?.n ?? 0);
}

/** Is this member the only usable president of `season` (so taking H away would leave none)? */
async function soleUsablePresident(db, memberId, season) {
	const me = await first(db, `SELECT 1 AS x WHERE ${usableH("= ?1", "?2")}`, memberId, season);
	return Boolean(me) && (await usablePresidents(db, season)) <= 1;
}

/**
 * Everyone not purged, with what they hold in the current and the next semester,
 * and how many usable presidents each of the two has. For the president's screen:
 * names and sign-in addresses included. `staff`: has ever held a role, task or track lead
 * (the staff tab lists only these; ordinary members are on the 회원 tab).
 */
export async function readStaff(db, current) {
	const seasons = [current, nextSeason(current)];
	// A fixed number of queries, grouped here by member and semester.
	const [people, emails, terms, roles, tasks, leads, ever] = await Promise.all([
		all(db, "SELECT member_id, display_name FROM members WHERE purged_at IS NULL ORDER BY display_name, member_id"),
		all(db, "SELECT member_id, email FROM member_emails WHERE removed_at IS NULL ORDER BY email_id"),
		all(db, "SELECT member_id, season, status FROM member_terms WHERE season IN (?1, ?2)", ...seasons),
		all(db, "SELECT member_id, season, role FROM role_grants WHERE season IN (?1, ?2) AND revoked_at IS NULL", ...seasons),
		all(db, "SELECT member_id, season, kind, scope FROM assignments WHERE season IN (?1, ?2) AND revoked_at IS NULL ORDER BY assignment_id", ...seasons),
		all(db, "SELECT member_id, season, track FROM selection_leads WHERE season IN (?1, ?2) AND revoked_at IS NULL", ...seasons),
		all(db, "SELECT member_id FROM role_grants UNION SELECT member_id FROM assignments UNION SELECT member_id FROM selection_leads"),
	]);
	const once = new Set(ever.map((r) => r.member_id));
	const byMember = new Map(people.map((p) => [p.member_id, {
		memberId: p.member_id, name: p.display_name, emails: [], staff: once.has(p.member_id),
		seasons: Object.fromEntries(seasons.map((x) => [x, { term: null, roles: [], tasks: [], leads: [] }])),
	}]));
	const slot = (r) => byMember.get(r.member_id)?.seasons[r.season];
	for (const e of emails) byMember.get(e.member_id)?.emails.push(e.email);
	for (const t of terms) { const x = slot(t); if (x) x.term = t.status; }
	for (const r of roles) slot(r)?.roles.push(r.role);
	for (const r of tasks) slot(r)?.tasks.push({ kind: r.kind, scope: r.scope });
	for (const r of leads) slot(r)?.leads.push(r.track);
	for (const p of byMember.values()) for (const x of Object.values(p.seasons)) x.roles.sort((a, b) => ROLES.indexOf(a) - ROLES.indexOf(b));
	const presidents = {};
	for (const x of seasons) presidents[x] = await usablePresidents(db, x);
	return { seasons, presidents, people: [...byMember.values()] };
}

/** The operations so far, newest first (ids and codes only). */
export async function readOperations(db, limit = 50) {
	const n = Math.min(Math.max(Math.trunc(Number(limit)) || 50, 1), 200);
	return (await all(db, `SELECT op_id, kind, actor, target_member, season, reason_code, identity_checked_at, at,
		(SELECT COUNT(*) FROM staff_op_steps s WHERE s.op_id = o.op_id) AS steps FROM staff_operations o ORDER BY at DESC, op_id LIMIT ?1`, n))
		.map((r) => ({ opId: r.op_id, kind: r.kind, actor: r.actor, member: r.target_member, season: r.season, reason: r.reason_code,
			identityCheckedAt: r.identity_checked_at, at: r.at, steps: Number(r.steps) }));
}

// ---- Building the batch ----

/** A check row: the batch stops unless `condition` (SQL, may use ?1 = op id) is true. */
const guard = (opId, step, condition, params = []) =>
	[`INSERT INTO op_guards (op_id, step, ok) SELECT ?1, '${step}', CASE WHEN ${condition} THEN 1 ELSE 0 END`, [opId, ...params]];

/** SQL: the member holds no live role, task or track lead, and is not active, in `season` or later. */
const NOTHING_LEFT = (later) => `NOT EXISTS (SELECT 1 FROM role_grants WHERE member_id = ?2 AND revoked_at IS NULL AND ${later("season")})
	AND NOT EXISTS (SELECT 1 FROM assignments WHERE member_id = ?2 AND revoked_at IS NULL AND ${later("season")})
	AND NOT EXISTS (SELECT 1 FROM selection_leads WHERE member_id = ?2 AND revoked_at IS NULL AND ${later("season")})
	AND NOT EXISTS (SELECT 1 FROM member_terms WHERE member_id = ?2 AND status = 'active' AND ${later("season")})`;

/** One track lead taken back (same rows as setLead in selection.js, as a step of its own). */
function revokeLead({ memberId, season, track, by, at, writeId }) {
	return [
		["INSERT INTO write_claims (write_id, at) VALUES (?1, ?2)", [writeId, at]],
		[`UPDATE selection_leads SET revoked_at = ?4, revoked_by = ?5, write_id = ?6
		  WHERE member_id = ?1 AND season = ?2 AND track = ?3 AND revoked_at IS NULL`, [memberId, season, track, at, by, writeId]],
		[`INSERT INTO audit_log (at, actor, action, target_type, target_id, write_id)
		  SELECT ?1, ?2, ?3, 'member', ?4, ?5 WHERE EXISTS (SELECT 1 FROM selection_leads WHERE write_id = ?5)`,
			[at, by, `lead.revoke.${track}`, memberId, writeId]],
	];
}

/**
 * Looks at the database and gives either { refuse: code } (why the operation can't run
 * as asked: the page shows it) or the plan: the steps and the after-checks.
 */
export async function planOp(db, op, { actor, current }) {
	const at = nowIso();
	const by = actor.memberId;
	const steps = [];
	const after = [];
	const step = (pairs) => steps.push(pairs);
	const memberId = op.kind === "register" ? newMemberId() : op.memberId;

	if (op.kind !== "register") {
		const m = await first(db, "SELECT member_id FROM members WHERE member_id = ?1 AND purged_at IS NULL", memberId);
		if (!m) return { refuse: "not_found" };
	}
	// The newest audit row about this member: the batch stops if any newer one appears.
	const seen = op.kind === "register" ? null
		: Number((await first(db, "SELECT coalesce(max(audit_id), 0) AS n FROM audit_log WHERE target_type = 'member' AND target_id = ?1", memberId))?.n ?? 0);
	const term = op.kind === "register" ? null
		: (await first(db, "SELECT status FROM member_terms WHERE member_id = ?1 AND season = ?2", memberId, op.season))?.status ?? null;
	const held = op.kind === "register" ? { roles: [], tasks: [], leads: [] } : await liveRights(db, memberId, op.season);

	if (op.kind === "register" || op.kind === "grant") {
		if (op.kind === "register") {
			const taken = await first(db, "SELECT 1 AS x FROM member_emails WHERE email = ?1 AND removed_at IS NULL", op.email);
			if (taken) return { refuse: "email_taken" };
		}
		if (term === "inactive") return { refuse: "inactive" };
		if (op.roles.some((r) => held.roles.includes(r))) return { refuse: "already" };
		if (op.tasks.some((t) => held.tasks.some((h) => taskKey(h) === taskKey(t)))) return { refuse: "already" };
		const willHold = [...held.roles, ...op.roles];
		if (op.tasks.length && !willHold.some((r) => STAFF.includes(r))) return { refuse: "not_staff" };
		// Only the president evaluates (2026-12-22): an evaluator task goes to an H only.
		if (op.tasks.some((t) => t.kind === "evaluator") && !willHold.includes("H")) return { refuse: "evaluator_president" };
		for (const t of op.tasks.filter((x) => x.scope.startsWith("app:"))) {
			const app = await first(db, "SELECT 1 AS x FROM submissions WHERE submission_id = ?1 AND season = ?2", t.scope.slice(4), op.season);
			if (!app) return { refuse: "no_application" };
			// Its evaluation and contact records were removed after the retention date (0008):
			// no new evaluator or contact task for it (a trigger refuses it too).
			if (["evaluator", "contact"].includes(t.kind) && await first(db, "SELECT 1 AS x FROM record_deletions WHERE submission_id = ?1", t.scope.slice(4))) {
				return { refuse: "records_deleted" };
			}
		}
		if (op.kind === "register") {
			step(createMember({ memberId, displayName: op.name, email: op.email, season: op.season, by, at, writeId: newWriteId() }));
		} else if (term == null) {
			step(setTerm({ memberId, season: op.season, status: "active", from: null, by, at, writeId: newWriteId() }));
		}
		for (const role of op.roles) step(grantRole({ memberId, season: op.season, role, by, at, writeId: newWriteId() }));
		for (const t of op.tasks) step(assign({ memberId, season: op.season, kind: t.kind, scope: t.scope, by, at, writeId: newWriteId(), onlyTo: t.kind === "evaluator" ? ["H"] : STAFF }));
		after.push(["active", "EXISTS (SELECT 1 FROM member_terms WHERE member_id = ?2 AND season = ?3 AND status = 'active')", [memberId, op.season]]);
		if (op.tasks.length) {
			after.push(["staff", `EXISTS (SELECT 1 FROM role_grants g JOIN member_terms t ON t.member_id = g.member_id AND t.season = g.season AND t.status = 'active'
				WHERE g.member_id = ?2 AND g.season = ?3 AND g.revoked_at IS NULL AND g.role IN (${STAFF.map((r) => `'${r}'`).join(", ")}))`, [memberId, op.season]]);
			for (const t of op.tasks.filter((x) => x.scope.startsWith("app:"))) {
				after.push(["application", "EXISTS (SELECT 1 FROM submissions WHERE submission_id = ?2 AND season = ?3)", [t.scope.slice(4), op.season]]);
			}
		}
		if (op.kind === "register") {
			after.push(["registered", `EXISTS (SELECT 1 FROM member_emails WHERE member_id = ?2 AND email = ?3 AND removed_at IS NULL)
				AND EXISTS (SELECT 1 FROM member_terms WHERE member_id = ?2 AND season = ?4 AND status = 'active')`, [memberId, op.email, op.season]]);
		}
	} else if (op.kind === "revoke") {
		if (op.roles.some((r) => !held.roles.includes(r))) return { refuse: "not_held" };
		if (op.tasks.some((t) => !held.tasks.some((h) => taskKey(h) === taskKey(t)))) return { refuse: "not_held" };
		if (op.roles.includes("H") && await soleUsablePresident(db, memberId, op.season)) return { refuse: "last_president" };
		for (const role of op.roles) step(revokeRole({ memberId, season: op.season, role, by, at, writeId: newWriteId() }));
		for (const t of op.tasks) step(unassign({ memberId, season: op.season, kind: t.kind, scope: t.scope, by, at, writeId: newWriteId() }));
	} else if (op.kind === "offboard") {
		// The current semester and every later one: roles, tasks, track leads, then the term.
		const later = (await all(db, `SELECT season FROM (
				SELECT season FROM role_grants WHERE member_id = ?1 AND revoked_at IS NULL
				UNION SELECT season FROM assignments WHERE member_id = ?1 AND revoked_at IS NULL
				UNION SELECT season FROM selection_leads WHERE member_id = ?1 AND revoked_at IS NULL
				UNION SELECT season FROM member_terms WHERE member_id = ?1 AND status = 'active')`, memberId))
			.map((r) => r.season).filter((s) => seasonOrder(s) != null && seasonOrder(s) >= seasonOrder(current))
			.sort((a, b) => seasonOrder(a) - seasonOrder(b));
		if (!later.length) return { refuse: "no_change" };
		for (const s of later) {
			const rights = await liveRights(db, memberId, s);
			if (rights.roles.includes("H") && await soleUsablePresident(db, memberId, s)) return { refuse: "last_president" };
			for (const track of rights.leads) step(revokeLead({ memberId, season: s, track, by, at, writeId: newWriteId() }));
			for (const t of rights.tasks) step(unassign({ memberId, season: s, kind: t.kind, scope: t.scope, by, at, writeId: newWriteId() }));
			for (const role of rights.roles) step(revokeRole({ memberId, season: s, role, by, at, writeId: newWriteId() }));
			const t = await first(db, "SELECT status FROM member_terms WHERE member_id = ?1 AND season = ?2", memberId, s);
			if (t?.status === "active") step(setTerm({ memberId, season: s, status: "inactive", from: "active", by, at, writeId: newWriteId() }));
		}
		const from = seasonOrderSql("?3");
		after.push(["nothing_left", NOTHING_LEFT((col) => `${seasonOrderSql(col)} >= ${from}`), [memberId, current]]);
	} else if (op.kind === "reactivate") {
		if (term !== "inactive") return { refuse: "not_inactive" };
		step(setTerm({ memberId, season: op.season, status: "active", from: "inactive", by, at, writeId: newWriteId() }));
		// Nothing comes back with it: offboarding took every right away.
		after.push(["no_rights", `NOT EXISTS (SELECT 1 FROM role_grants WHERE member_id = ?2 AND season = ?3 AND revoked_at IS NULL)
			AND NOT EXISTS (SELECT 1 FROM assignments WHERE member_id = ?2 AND season = ?3 AND revoked_at IS NULL)
			AND NOT EXISTS (SELECT 1 FROM selection_leads WHERE member_id = ?2 AND season = ?3 AND revoked_at IS NULL)`, [memberId, op.season]]);
	}
	if (!steps.length) return { refuse: "no_change" };
	return { memberId, at, steps, after, seen };
}

/**
 * The whole batch, as [sql, params] pairs, in this order: the president check, every
 * step, the operation row and its step list, the operation's own audit row, the
 * after-checks, and clearing op_guards.
 */
export function buildBatch(op, plan, { actor, actorEmail, current, hash }) {
	const { memberId, at, steps, after, seen } = plan;
	const opWrite = newWriteId();
	const writeIds = steps.map((pairs) => pairs[0][1][0]);
	const list = [
		guard(op.opId, "actor", usableH("= ?2", "?3"), [actor.memberId, current]),
		// Nothing runs while recovery is needed, even a request let in just before the lockout.
		guard(op.opId, "not_recovering", "NOT EXISTS (SELECT 1 FROM recovery_state WHERE needs_recovery_since IS NOT NULL)"),
		guard(op.opId, "actor_address", "EXISTS (SELECT 1 FROM member_emails WHERE member_id = ?2 AND email = ?3 AND removed_at IS NULL)",
			[actor.memberId, normalizeEmail(actorEmail)]),
		...(seen == null ? [] : [guard(op.opId, "fresh",
			"NOT EXISTS (SELECT 1 FROM audit_log WHERE target_type = 'member' AND target_id = ?2 AND audit_id > ?3)", [memberId, seen])]),
		...steps.flat(),
		[`INSERT INTO staff_operations (op_id, kind, actor, target_member, season, reason_code, identity_checked_at, request_hash, at)
		  VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
			[op.opId, op.kind, actor.memberId, memberId, op.season, op.reason, op.kind === "register" ? at : null, hash, at]],
		...writeIds.map((w, i) => ["INSERT INTO staff_op_steps (op_id, seq, write_id) VALUES (?1, ?2, ?3)", [op.opId, i, w]]),
		["INSERT INTO write_claims (write_id, at) VALUES (?1, ?2)", [opWrite, at]],
		[`INSERT INTO audit_log (at, actor, action, target_type, target_id, write_id)
		  SELECT ?1, ?2, ?3, 'member', ?4, ?5 WHERE EXISTS (SELECT 1 FROM staff_operations WHERE op_id = ?6)`,
			[at, actor.memberId, `ops.${op.kind}.${op.reason}`, memberId, opWrite, op.opId]],
		...writeIds.map((w) => guard(op.opId, "step", "EXISTS (SELECT 1 FROM audit_log WHERE write_id = ?2)", [w])),
		guard(op.opId, "president", `EXISTS (SELECT 1 FROM role_grants pg WHERE pg.role = 'H' AND pg.revoked_at IS NULL AND pg.season = ?2
			AND ${usableH("= pg.member_id", "?2")})`, [current]),
		...after.map(([name, condition, params]) => guard(op.opId, name, condition, params)),
		["DELETE FROM op_guards WHERE op_id = ?1", [op.opId]],
	];
	return { list, writeIds };
}

/**
 * Runs one operation. Answers { status: "applied", opId, memberId, steps },
 * { status: "done_before", … } (same id, same request, already run),
 * { status: "conflict" } (same id, another request), { status: <refusal code> }, or
 * { status: "stale" } (something changed between the look and the batch: nothing was
 * written). A database that can't be reached throws.
 */
export async function runOp(db, body, { actor, actorEmail, current }) {
	const parsed = parseOp(body, current);
	if (parsed.error) return { status: "invalid" };
	const { op } = parsed;
	const hash = await requestHash(body);
	const earlier = async () => {
		const row = await first(db, "SELECT request_hash, target_member FROM staff_operations WHERE op_id = ?1", op.opId);
		if (!row) return null;
		return row.request_hash === hash ? { status: "done_before", opId: op.opId, memberId: row.target_member } : { status: "conflict" };
	};
	const before = await earlier();
	if (before) return before;
	const plan = await planOp(db, op, { actor, current });
	// A copy of the same request may have finished while this one looked: answer from it.
	if (plan.refuse) return (await earlier()) ?? { status: plan.refuse };
	const { list, writeIds } = buildBatch(op, plan, { actor, actorEmail, current, hash });
	try {
		await db.batch(list.map(([sql, params]) => db.prepare(sql).bind(...params)));
	} catch (e) {
		// A batch that fails is rolled back as a whole. If a copy with the same id got there
		// first, answer from it; a failed check or a taken address is "stale" (nothing was
		// written, look again). Any other error is not known to be harmless: it goes up as
		// a 503, and the page keeps the operation id for the same request.
		const now = await earlier();
		if (now) return now;
		// Records removed after the retention date in the meantime (0008 trigger): no retry helps.
		if (/records_deleted/.test(String(e?.message ?? ""))) return { status: "records_deleted" };
		if (/constraint failed/i.test(String(e?.message ?? ""))) return { status: "stale" };
		throw e;
	}
	return { status: "applied", opId: op.opId, memberId: plan.memberId, steps: writeIds.length };
}
