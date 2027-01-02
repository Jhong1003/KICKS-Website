// Recruitment Admin-2: evaluations, contact records and selection records, database
// side (tables in migrations-members/0003_selection.sql). The HTTP side is
// functions/api/recruit-admin.js. Local only for now.
//
// Who may do what (15 PM-B, PM-C; 04 §§5-6), decided again here on every write and,
// for assignments and leads, again inside the SQL itself, so a task taken back a moment
// ago stops the write:
//   * evaluators: the president or vice president names them per application
//     (assignments 'evaluator', scope app:<id>); an evaluator writes only their own
//     evaluation, only while it is a draft, and sees only their own evaluations;
//   * the president and vice president see every evaluation, correct one only with a
//     reason (the values before are kept), and finalize submitted ones;
//   * proposals (accept / reject / waitlist): the president, or the board member named
//     lead for that track (selection_leads, named by H or V); the final decision: the
//     president only; the applicant's answer: EB or the contact person whose task covers
//     the application, and only after a final "accept";
//   * contact records: EB or that contact person — when, who, kind and status, no text.
// Nothing adds, averages, weights or ranks scores, and nothing decides a result; the
// waiting list has no order. Returning players' opinions are never read here. A withdrawn
// application or a live duplicate (Admin-3) takes no new evaluation or selection record —
// checked before and again inside the INSERT/UPDATE; earlier records stay as they are.
// Every write is one batch: it claims a fresh write_id, stamps it on what it really
// changed, and the audit row (ids and action codes only, never text) is added only where
// that write_id landed. A screen's old view never overwrites a newer one (`rev` for an
// evaluation, the last record id for a track's selection records).
import { BOARD, STAFF, decide } from "../members/authz.js";
import { ITEMS, KINDS, CRITERIA_VERSION, EVIDENCE_MAX, OVERALL_MAX, itemIds } from "./criteria.js";
import { assign, unassign, holdsRoleSql } from "../members/writes.js";

const APP_RE = /^[0-9a-f]{32}$/;
const MEMBER_RE = /^M_[0-9A-Z]{16}$/;
export const TRACKS = Object.freeze(["player", "pr", "club", "match"]);
export const PROPOSAL_VALUES = Object.freeze(["accept", "reject", "waitlist"]);
export const RESPONSE_VALUES = Object.freeze(["accepted", "declined", "no_response"]);
export const CONTACT_KINDS = Object.freeze(["interview", "open_field", "result"]);
export const CONTACT_STATUSES = Object.freeze(["contacted", "confirmed", "no_response"]);
const REASON_MAX = 500;

const isText = (v, max) => typeof v === "string" && v.trim().length > 0 && [...v].length <= max;
const randomHex = (bytes = 16) => [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
const newWriteId = () => `sel-${randomHex(12)}`;
const nowIso = () => new Date().toISOString();
const claim = (db, writeId, at) => db.prepare("INSERT INTO write_claims (write_id, at) VALUES (?1, ?2)").bind(writeId, at);
const audit = (db, writeId, at, actor, action, targetType, targetId, table) => db.prepare(
	`INSERT INTO audit_log (at, actor, action, target_type, target_id, write_id)
	 SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE EXISTS (SELECT 1 FROM ${table} WHERE write_id = ?6)`).bind(at, actor, action, targetType, targetId, writeId);
/** Were this application's evaluation and contact records removed after the retention date (0008)? */
const recordsGone = async (db, submissionId) => !!(await db.prepare("SELECT 1 AS x FROM record_deletions WHERE submission_id = ?1").bind(submissionId).first());
const isH = (actor) => actor?.active && actor.roles.has("H");
const can = (actor, action, target) => decide(actor, action, target).allow;

/** The application's tracks, or null if there is no such application in this semester. */
export async function applicationTracks(db, season, submissionId) {
	if (!APP_RE.test(submissionId ?? "")) return null;
	const row = await db.prepare(`SELECT s.form_code,
		(SELECT group_concat(track) FROM (SELECT track FROM selection_tracks t WHERE t.submission_id = s.submission_id ORDER BY track)) AS tracks
		FROM submissions s WHERE s.submission_id = ?1 AND s.season = ?2`).bind(submissionId, season).first();
	return row ? { form: row.form_code, tracks: row.tracks ? row.tracks.split(",") : [] } : null;
}

/** SQL: the application (parameter `p`) is neither withdrawn nor a live duplicate (Admin-3, 0004). */
export const takesRecords = (p) => `NOT EXISTS (SELECT 1 FROM withdrawals WHERE submission_id = ${p})
	AND NOT EXISTS (SELECT 1 FROM submission_links WHERE duplicate_id = ${p} AND unlinked_at IS NULL)`;

/** "withdrawn" | "merged" | null — why an application takes no new evaluation or selection record. */
export async function closedReason(db, submissionId) {
	const r = await db.prepare(`SELECT EXISTS (SELECT 1 FROM withdrawals WHERE submission_id = ?1) AS w,
		EXISTS (SELECT 1 FROM submission_links WHERE duplicate_id = ?1 AND unlinked_at IS NULL) AS m`).bind(submissionId).first();
	return r.w ? "withdrawn" : r.m ? "merged" : null;
}

/** May this actor record contacts / answers for this application (EB, or a contact task covering it)? */
const coversContact = (actor, action, submissionId, tracks) =>
	can(actor, action, { applicationId: submissionId }) || tracks.some((track) => can(actor, action, { track }));

/** Live leads of a semester: { track: [member_id] }. */
export async function readLeads(db, roleSeason) {
	const rows = (await db.prepare("SELECT member_id, track FROM selection_leads WHERE season = ?1 AND revoked_at IS NULL ORDER BY track, member_id").bind(roleSeason).all()).results;
	const out = Object.fromEntries(TRACKS.map((t) => [t, []]));
	for (const r of rows) out[r.track].push(r.member_id);
	return out;
}

/** Is this actor the lead board member of `track` this semester (a board role and a live lead row)? */
export async function isLead(db, actor, roleSeason, track) {
	if (!actor?.active || !BOARD.some((r) => actor.roles.has(r))) return false;
	return !!(await db.prepare("SELECT 1 AS x FROM selection_leads WHERE member_id = ?1 AND season = ?2 AND track = ?3 AND revoked_at IS NULL").bind(actor.memberId, roleSeason, track).first());
}

/** Staff of the semester for the president's and vice president's pickers: id, name, roles, lead tracks. */
export async function listStaff(db, roleSeason) {
	const rows = (await db.prepare(`SELECT m.member_id, m.display_name, group_concat(g.role) AS roles
		FROM members m JOIN member_terms t ON t.member_id = m.member_id AND t.season = ?1 AND t.status = 'active'
		JOIN role_grants g ON g.member_id = m.member_id AND g.season = ?1 AND g.revoked_at IS NULL
		WHERE m.purged_at IS NULL GROUP BY m.member_id ORDER BY m.display_name`).bind(roleSeason).all()).results;
	const leads = await readLeads(db, roleSeason);
	return rows.map((r) => ({
		memberId: r.member_id,
		name: r.display_name,
		roles: r.roles.split(",").sort(),
		leads: TRACKS.filter((t) => leads[t].includes(r.member_id)),
	}));
}

const staffRoles = async (db, roleSeason, memberId) => {
	const rows = (await db.prepare(`SELECT g.role FROM role_grants g JOIN member_terms t ON t.member_id = g.member_id AND t.season = g.season AND t.status = 'active'
		JOIN members m ON m.member_id = g.member_id AND m.purged_at IS NULL
		WHERE g.member_id = ?1 AND g.season = ?2 AND g.revoked_at IS NULL`).bind(memberId, roleSeason).all()).results;
	return rows.map((r) => r.role);
};

// ---- Leads and evaluators (H, V) ----

/** Name or take back a track's lead board member. Returns "applied" | "no_change" | "invalid". */
export async function setLead(db, { actor, roleSeason, memberId, track, on }) {
	if (!can(actor, "selection.leads.manage")) return "forbidden";
	if (!MEMBER_RE.test(memberId ?? "") || !TRACKS.includes(track) || typeof on !== "boolean") return "invalid";
	if (on && !(await staffRoles(db, roleSeason, memberId)).some((r) => BOARD.includes(r))) return "not_board";
	const at = nowIso(), w = newWriteId();
	const change = on
		? db.prepare(`INSERT INTO selection_leads (member_id, season, track, assigned_at, assigned_by, write_id)
			SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE NOT EXISTS (SELECT 1 FROM selection_leads WHERE member_id = ?1 AND season = ?2 AND track = ?3 AND revoked_at IS NULL)
			  AND ${holdsRoleSql(BOARD)}`)
			.bind(memberId, roleSeason, track, at, actor.memberId, w)
		: db.prepare("UPDATE selection_leads SET revoked_at = ?4, revoked_by = ?5, write_id = ?6 WHERE member_id = ?1 AND season = ?2 AND track = ?3 AND revoked_at IS NULL")
			.bind(memberId, roleSeason, track, at, actor.memberId, w);
	const r = await db.batch([claim(db, w, at), change, audit(db, w, at, actor.memberId, `lead.${on ? "assign" : "revoke"}.${track}`, "member", memberId, "selection_leads")]);
	return r[1].meta?.changes === 1 ? "applied" : "no_change";
}

/** Live evaluators of an application: [member_id]. */
export async function readEvaluators(db, roleSeason, submissionId) {
	return (await db.prepare("SELECT member_id FROM assignments WHERE season = ?1 AND kind = 'evaluator' AND scope = ?2 AND revoked_at IS NULL ORDER BY member_id")
		.bind(roleSeason, `app:${submissionId}`).all()).results.map((r) => r.member_id);
}

/** Name or take back an evaluator for one application (a staff member this semester). */
export async function setEvaluator(db, { actor, roleSeason, season, submissionId, memberId, on }) {
	if (!can(actor, "evaluations.assign")) return "forbidden";
	if (!MEMBER_RE.test(memberId ?? "") || typeof on !== "boolean") return "invalid";
	if (!(await applicationTracks(db, season, submissionId))) return "not_found";
	if (on && await recordsGone(db, submissionId)) return "records_deleted";
	// Only the president evaluates (2026-12-22): nobody else can be named.
	if (on && !(await staffRoles(db, roleSeason, memberId)).includes("H")) return "not_staff";
	const at = nowIso(), writeId = newWriteId();
	// The board / staff check is repeated inside the write: a lead or an evaluator task never
	// lands on someone taken off the staff after the look above.
	const pairs = on
		? assign({ memberId, season: roleSeason, kind: "evaluator", scope: `app:${submissionId}`, by: actor.memberId, at, writeId, onlyTo: ["H"] })
		: unassign({ memberId, season: roleSeason, kind: "evaluator", scope: `app:${submissionId}`, by: actor.memberId, at, writeId });
	const r = await db.batch(pairs.map(([sql, params]) => db.prepare(sql).bind(...params)));
	return r[1].meta?.changes === 1 ? "applied" : "no_change";
}

// ---- Evaluations ----

/** Is this actor a live evaluator of this application (SQL kept for re-checking inside a write)? */
const EVALUATOR_LIVE = `EXISTS (SELECT 1 FROM assignments a WHERE a.member_id = ?MEMBER AND a.season = ?SEASON AND a.kind = 'evaluator'
	AND a.revoked_at IS NULL AND a.scope IN ('*', 'app:' || ?APP))`;
const evaluatorLive = (member, season, app) => EVALUATOR_LIVE.replace("?MEMBER", member).replace("?SEASON", season).replace("?APP", app);

const canReadAll = (actor) => can(actor, "evaluations.read_all");
// Only the president evaluates (2026-12-22): an evaluator task held by anyone else counts for nothing.
const assignedTo = (actor, submissionId) => isH(actor) && can(actor, "evaluations.write_own", { applicationId: submissionId });

async function evaluationRows(db, where, ...params) {
	const evals = (await db.prepare(`SELECT e.*, m.display_name AS evaluator_name FROM evaluations e JOIN members m ON m.member_id = e.evaluator
		WHERE ${where} ORDER BY e.track, e.kind, e.created_at`).bind(...params).all()).results;
	const out = [];
	for (const e of evals) {
		const scores = (await db.prepare("SELECT item, score, na, evidence FROM evaluation_scores WHERE evaluation_id = ?1 ORDER BY item").bind(e.evaluation_id).all()).results;
		const corrections = (await db.prepare("SELECT correction_id, at, by, reason FROM evaluation_corrections WHERE evaluation_id = ?1 ORDER BY correction_id").bind(e.evaluation_id).all()).results;
		out.push({
			id: e.evaluation_id, track: e.track, kind: e.kind, evaluator: e.evaluator, evaluatorName: e.evaluator_name,
			criteriaVersion: e.criteria_version, state: e.state, overall: e.overall, rev: e.rev, createdAt: e.created_at, updatedAt: e.updated_at,
			scores: Object.fromEntries(scores.map((s) => [s.item, { score: s.score, na: s.na === 1, evidence: s.evidence }])),
			corrections: corrections.map((c) => ({ id: c.correction_id, at: c.at, by: c.by, reason: c.reason })),
		});
	}
	return out;
}

/**
 * The evaluation part of one application for this actor, or null if they have none
 * (not H/V and not its evaluator). H/V: every evaluation and the evaluators; an
 * evaluator: their own evaluations only.
 */
export async function readEvaluations(db, { actor, roleSeason, season, submissionId }) {
	const app = await applicationTracks(db, season, submissionId);
	if (!app) return { status: "not_found" };
	const all = canReadAll(actor);
	const mine = assignedTo(actor, submissionId);
	if (!all && !mine) return { status: "forbidden" };
	const evaluations = all
		? await evaluationRows(db, "e.submission_id = ?1", submissionId)
		: await evaluationRows(db, "e.submission_id = ?1 AND e.evaluator = ?2", submissionId, actor.memberId);
	return {
		status: "ok",
		tracks: app.tracks,
		kinds: Object.fromEntries(app.tracks.map((t) => [t, Object.keys(KINDS).filter((k) => KINDS[k].tracks.includes(t))])),
		evaluators: all ? await readEvaluators(db, roleSeason, submissionId) : undefined,
		canWrite: mine,
		canCorrect: can(actor, "evaluations.correct"),
		canFinalize: can(actor, "evaluations.finalize"),
		evaluations,
	};
}

/** Checks and normalises item scores. `complete` = every item scored or N/A. */
function cleanScores(kind, scores) {
	if (!scores || typeof scores !== "object" || Array.isArray(scores)) return null;
	const ids = itemIds(kind);
	if (Object.keys(scores).some((k) => !ids.includes(k))) return null;
	const out = {};
	for (const id of ids) {
		const s = scores[id];
		if (s === undefined || s === null) { out[id] = { score: null, na: false, evidence: null }; continue; }
		if (typeof s !== "object" || Array.isArray(s) || Object.keys(s).some((k) => !["score", "na", "evidence"].includes(k))) return null;
		const na = s.na === true;
		if (s.na !== undefined && typeof s.na !== "boolean") return null;
		const score = s.score ?? null;
		if (score !== null && !(Number.isInteger(score) && score >= 1 && score <= 5)) return null;
		if (na && score !== null) return null; // N/A is never a number
		const evidence = s.evidence === undefined || s.evidence === null || s.evidence === "" ? null : s.evidence;
		if (evidence !== null && !isText(evidence, EVIDENCE_MAX)) return null;
		out[id] = { score, na, evidence };
	}
	return { scores: out, complete: ids.every((id) => out[id].na || out[id].score !== null) };
}
const cleanOverall = (v) => (v === undefined || v === null || v === "" ? { ok: true, value: null } : isText(v, OVERALL_MAX) ? { ok: true, value: v } : { ok: false });

const scoreStatements = (db, evaluationId, writeId, scores) => [
	db.prepare("DELETE FROM evaluation_scores WHERE evaluation_id = ?1 AND EXISTS (SELECT 1 FROM evaluations WHERE evaluation_id = ?1 AND write_id = ?2)").bind(evaluationId, writeId),
	...Object.entries(scores).map(([item, s]) => db.prepare(`INSERT INTO evaluation_scores (evaluation_id, item, score, na, evidence)
		SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM evaluations WHERE evaluation_id = ?1 AND write_id = ?6)`)
		.bind(evaluationId, item, s.score, s.na ? 1 : 0, s.evidence, writeId)),
];

/**
 * The assigned evaluator writes their own evaluation (new, or their draft at `rev`).
 * submit: true makes it "submitted" — then only H/V corrections change it. Every item
 * must be scored or N/A to submit. Returns { status: "saved", id, rev, state } |
 * "forbidden" | "invalid" | "incomplete" | "stale" | "locked" | "not_found".
 */
export async function saveOwnEvaluation(db, { actor, roleSeason, season, submissionId, track, kind, scores, overall, submit = false, rev = null }) {
	const app = await applicationTracks(db, season, submissionId);
	if (!app) return { status: "not_found" };
	if (!assignedTo(actor, submissionId)) return { status: "forbidden" };
	if (!app.tracks.includes(track) || !KINDS[kind]?.tracks.includes(track) || typeof submit !== "boolean") return { status: "invalid" };
	const clean = cleanScores(kind, scores);
	const note = cleanOverall(overall);
	if (!clean || !note.ok) return { status: "invalid" };
	if (submit && !clean.complete) return { status: "incomplete" };
	const closed = await closedReason(db, submissionId);
	if (closed) return { status: closed };
	if (await recordsGone(db, submissionId)) return { status: "records_deleted" };
	const existing = await db.prepare("SELECT evaluation_id, state, rev FROM evaluations WHERE submission_id = ?1 AND track = ?2 AND kind = ?3 AND evaluator = ?4")
		.bind(submissionId, track, kind, actor.memberId).first();
	if (existing && existing.state !== "draft") return { status: "locked" };
	if ((existing?.rev ?? null) !== rev) return { status: "stale" };
	const at = nowIso(), w = newWriteId();
	const id = existing?.evaluation_id ?? randomHex(16);
	const state = submit ? "submitted" : "draft";
	const live = evaluatorLive("?7", "?8", "?9");
	const write = existing
		? db.prepare(`UPDATE evaluations SET state = ?2, overall = ?3, rev = rev + 1, updated_at = ?4, write_id = ?5
			WHERE evaluation_id = ?1 AND state = 'draft' AND rev = ?6 AND evaluator = ?7 AND ${live} AND ${takesRecords("?9")}`)
			.bind(id, state, note.value, at, w, rev, actor.memberId, roleSeason, submissionId)
		: db.prepare(`INSERT INTO evaluations (evaluation_id, submission_id, track, kind, evaluator, criteria_version, state, overall, rev, created_at, updated_at, write_id)
			SELECT ?1, ?9, ?2, ?3, ?7, ?4, ?5, ?6, 1, ?10, ?10, ?11
			WHERE ${live} AND ${takesRecords("?9")} AND EXISTS (SELECT 1 FROM submissions WHERE submission_id = ?9 AND season = ?12)
			AND NOT EXISTS (SELECT 1 FROM evaluations WHERE submission_id = ?9 AND track = ?2 AND kind = ?3 AND evaluator = ?7)`)
			.bind(id, track, kind, CRITERIA_VERSION, state, note.value, actor.memberId, roleSeason, submissionId, at, w, season);
	const results = await db.batch([
		claim(db, w, at), write, ...scoreStatements(db, id, w, clean.scores),
		audit(db, w, at, actor.memberId, submit ? "evaluation.submit" : "evaluation.save", "evaluation", id, "evaluations"),
	]);
	if (results[1].meta?.changes !== 1) {
		const nowClosed = await closedReason(db, submissionId);
		if (nowClosed) return { status: nowClosed };
		const still = assignedTo(actor, submissionId) && !!(await db.prepare(`SELECT 1 AS x WHERE ${evaluatorLive("?1", "?2", "?3")}`).bind(actor.memberId, roleSeason, submissionId).first());
		return { status: still ? "stale" : "forbidden" };
	}
	return { status: "saved", id, rev: existing ? rev + 1 : 1, state };
}

/**
 * President or vice president: an exception fix to someone's evaluation (any state),
 * with a reason; the values before go into evaluation_corrections, kept for good.
 */
export async function correctEvaluation(db, { actor, evaluationId, scores, overall, reason, rev, season }) {
	if (!can(actor, "evaluations.correct")) return { status: "forbidden" };
	if (!APP_RE.test(evaluationId ?? "") || !Number.isInteger(rev) || !isText(reason, REASON_MAX)) return { status: "invalid" };
	const e = await db.prepare(`SELECT e.* FROM evaluations e JOIN submissions s ON s.submission_id = e.submission_id AND s.season = ?2 WHERE e.evaluation_id = ?1`).bind(evaluationId, season).first();
	if (!e) return { status: "not_found" };
	const clean = cleanScores(e.kind, scores);
	const note = cleanOverall(overall);
	if (!clean || !note.ok) return { status: "invalid" };
	if (e.state !== "draft" && !clean.complete) return { status: "incomplete" };
	if (e.rev !== rev) return { status: "stale" };
	const before = (await db.prepare("SELECT item, score, na, evidence FROM evaluation_scores WHERE evaluation_id = ?1 ORDER BY item").bind(evaluationId).all()).results;
	const beforeJson = JSON.stringify({ state: e.state, overall: e.overall, rev: e.rev, scores: Object.fromEntries(before.map((s) => [s.item, { score: s.score, na: s.na === 1, evidence: s.evidence }])) });
	const at = nowIso(), w = newWriteId();
	const results = await db.batch([
		claim(db, w, at),
		db.prepare("UPDATE evaluations SET overall = ?2, rev = rev + 1, updated_at = ?3, write_id = ?4 WHERE evaluation_id = ?1 AND rev = ?5").bind(evaluationId, note.value, at, w, rev),
		db.prepare(`INSERT INTO evaluation_corrections (evaluation_id, at, by, reason, before_json, write_id)
			SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE EXISTS (SELECT 1 FROM evaluations WHERE evaluation_id = ?1 AND write_id = ?6)`).bind(evaluationId, at, actor.memberId, reason.trim(), beforeJson, w),
		...scoreStatements(db, evaluationId, w, clean.scores),
		audit(db, w, at, actor.memberId, "evaluation.correct", "evaluation", evaluationId, "evaluations"),
	]);
	return results[1].meta?.changes === 1 ? { status: "saved", rev: rev + 1 } : { status: "stale" };
}

/** President or vice president: close a submitted evaluation (after this, only corrections). */
export async function finalizeEvaluation(db, { actor, evaluationId, rev, season }) {
	if (!can(actor, "evaluations.finalize")) return { status: "forbidden" };
	if (!APP_RE.test(evaluationId ?? "") || !Number.isInteger(rev)) return { status: "invalid" };
	const e = await db.prepare("SELECT e.state, e.rev FROM evaluations e JOIN submissions s ON s.submission_id = e.submission_id AND s.season = ?2 WHERE e.evaluation_id = ?1").bind(evaluationId, season).first();
	if (!e) return { status: "not_found" };
	if (e.state !== "submitted") return { status: e.state === "finalized" ? "no_change" : "not_submitted" };
	if (e.rev !== rev) return { status: "stale" };
	const at = nowIso(), w = newWriteId();
	const results = await db.batch([
		claim(db, w, at),
		db.prepare("UPDATE evaluations SET state = 'finalized', rev = rev + 1, updated_at = ?2, write_id = ?3 WHERE evaluation_id = ?1 AND state = 'submitted' AND rev = ?4").bind(evaluationId, at, w, rev),
		audit(db, w, at, actor.memberId, "evaluation.finalize", "evaluation", evaluationId, "evaluations"),
	]);
	return results[1].meta?.changes === 1 ? { status: "saved", rev: rev + 1 } : { status: "stale" };
}

// ---- Contacts ----

/** Add one contact record (EB or the covering contact person). No text, ever. */
export async function addContact(db, { actor, roleSeason, season, submissionId, track = null, kind, status }) {
	const app = await applicationTracks(db, season, submissionId);
	if (!app) return { status: "not_found" };
	if (!coversContact(actor, "selection.contact_log.write", submissionId, app.tracks)) return { status: "forbidden" };
	if ((track !== null && !app.tracks.includes(track)) || !CONTACT_KINDS.includes(kind) || !CONTACT_STATUSES.includes(status)) return { status: "invalid" };
	if (await recordsGone(db, submissionId)) return { status: "records_deleted" };
	const at = nowIso(), w = newWriteId();
	const r = await db.batch([
		claim(db, w, at),
		db.prepare(`INSERT INTO contact_log (submission_id, track, kind, status, at, by, write_id) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
			WHERE EXISTS (SELECT 1 FROM submissions WHERE submission_id = ?1)`).bind(submissionId, track, kind, status, at, actor.memberId, w),
		audit(db, w, at, actor.memberId, `contact.${kind}.${status}`, "application", submissionId, "contact_log"),
	]);
	return r[1].meta?.changes === 1 ? { status: "saved" } : { status: "not_found" };
}

// ---- Selection records ----

/** Latest proposal per proposer, the final decision and the answer, per track. */
function summarise(rows, tracks) {
	return Object.fromEntries(tracks.map((track) => {
		const mine = rows.filter((r) => r.track === track);
		const latest = (kind) => mine.filter((r) => r.kind === kind).at(-1) ?? null;
		const proposals = new Map();
		for (const r of mine.filter((r) => r.kind === "proposal")) proposals.set(r.by, r);
		const view = (r) => (r ? { value: r.value, at: r.at, by: r.by, byName: r.by_name } : null);
		return [track, {
			lastRecord: mine.at(-1)?.record_id ?? 0,
			proposals: [...proposals.values()].map(view),
			final: view(latest("final")),
			response: view(latest("response")),
			history: mine.map((r) => ({ kind: r.kind, ...view(r) })),
		}];
	}));
}

/**
 * The selection part of one application as this actor may see it. H and a track's lead:
 * proposals, final and answers for that track. EB or the covering contact person: the
 * final decision and answers (what they need to contact the applicant). Contact records:
 * EB and the covering contact person. Anyone else: nothing (forbidden).
 */
export async function readSelection(db, { actor, roleSeason, season, submissionId }) {
	const app = await applicationTracks(db, season, submissionId);
	if (!app) return { status: "not_found" };
	const rows = (await db.prepare(`SELECT r.*, m.display_name AS by_name FROM selection_records r LEFT JOIN members m ON m.member_id = r.by
		WHERE r.submission_id = ?1 ORDER BY r.record_id`).bind(submissionId).all()).results;
	const all = summarise(rows, app.tracks);
	const contactOk = coversContact(actor, "selection.contact_log.write", submissionId, app.tracks);
	const responseOk = coversContact(actor, "selection.response.write", submissionId, app.tracks);
	const tracks = {};
	for (const track of app.tracks) {
		const full = isH(actor); // proposals are the president's alone (2026-12-22); a lead no longer adds anything
		if (full) tracks[track] = { ...all[track], canPropose: true, canFinalize: isH(actor), canRespond: responseOk };
		else if (responseOk) tracks[track] = { lastRecord: all[track].lastRecord, final: all[track].final, response: all[track].response, canPropose: false, canFinalize: false, canRespond: true };
	}
	if (!Object.keys(tracks).length && !contactOk) return { status: "forbidden" };
	const contacts = contactOk
		? (await db.prepare(`SELECT c.contact_id, c.track, c.kind, c.status, c.at, c.by, m.display_name AS by_name FROM contact_log c LEFT JOIN members m ON m.member_id = c.by
			WHERE c.submission_id = ?1 ORDER BY c.contact_id`).bind(submissionId).all()).results.map((c) => ({ id: c.contact_id, track: c.track, kind: c.kind, status: c.status, at: c.at, by: c.by, byName: c.by_name }))
		: undefined;
	return { status: "ok", tracks, contacts, canContact: contactOk };
}

/**
 * Add one selection record for a track, only if the track's latest record is still
 * `seen` (what the screen showed; 0 = none). proposal: H or the track's lead; final: H;
 * response: EB or the covering contact person, after a final "accept".
 */
export async function recordSelection(db, { actor, roleSeason, season, submissionId, track, kind, value, seen }) {
	const app = await applicationTracks(db, season, submissionId);
	if (!app) return { status: "not_found" };
	if (!app.tracks.includes(track) || !["proposal", "final", "response"].includes(kind) || !Number.isInteger(seen) || seen < 0) return { status: "invalid" };
	if (!(kind === "response" ? RESPONSE_VALUES : PROPOSAL_VALUES).includes(value)) return { status: "invalid" };
	let allowed;
	if (kind === "proposal") allowed = isH(actor);
	else if (kind === "final") allowed = can(actor, "selection.finalize");
	else allowed = coversContact(actor, "selection.response.write", submissionId, [track]);
	if (!allowed) return { status: "forbidden" };
	const closed = await closedReason(db, submissionId);
	if (closed) return { status: closed };
	const last = "COALESCE((SELECT MAX(record_id) FROM selection_records WHERE submission_id = ?1 AND track = ?2), 0)";
	const accepted = `(SELECT value FROM selection_records WHERE submission_id = ?1 AND track = ?2 AND kind = 'final' ORDER BY record_id DESC LIMIT 1) = 'accept'`;
	if (kind === "response" && !(await db.prepare(`SELECT 1 AS x WHERE ${accepted}`).bind(submissionId, track).first())) return { status: "not_accepted" };
	const leadLive = kind === "proposal" && !isH(actor)
		? " AND EXISTS (SELECT 1 FROM selection_leads WHERE member_id = ?6 AND season = ?9 AND track = ?2 AND revoked_at IS NULL)" : "";
	const at = nowIso(), w = newWriteId();
	const r = await db.batch([
		claim(db, w, at),
		db.prepare(`INSERT INTO selection_records (submission_id, track, kind, value, at, by, write_id)
			SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE ${last} = ?8 AND ?9 IS NOT NULL AND ${takesRecords("?1")} AND EXISTS (SELECT 1 FROM submissions WHERE submission_id = ?1)
			${kind === "response" ? ` AND ${accepted}` : ""}${leadLive}`)
			.bind(submissionId, track, kind, value, at, actor.memberId, w, seen, roleSeason),
		audit(db, w, at, actor.memberId, `selection.${kind}`, "application", submissionId, "selection_records"),
	]);
	if (r[1].meta?.changes === 1) return { status: "saved" };
	return { status: (await closedReason(db, submissionId)) ?? "stale" };
}
