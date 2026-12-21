// Recruitment Admin-3: staff intake, answer corrections, duplicate links, withdrawals and
// retention dates, database side (tables in migrations-members/0004_intake.sql). The HTTP
// side is functions/api/recruit-admin.js; saving a staff-entered application is
// submitStaffApplication in submit.js. Local only for now.
//
// Who (15 PM-B, 05 R05–R07, §9):
//   * staff intake: H, V and a person with an intake task covering the tracks;
//   * applicant confirmed: the same people, recorded only when it really happened;
//   * answer corrections, duplicate links and unlinking: H and V;
//   * withdrawal: H, V and a person with a withdrawal task covering the application,
//     after a KakaoTalk or e-mail request and an identity check;
//   * the selection end date (once) and the retention list: the president;
//   * removing an application's evaluation and contact records after the retention date
//     (selection end + 6 months), the application itself kept: the president (0008).
//   * the activity end date (once, 0012) and deleting an application from the retention
//     list (not accepted or withdrawn: selection end + 6 months; accepted: activity end +
//     12 months): the president.
// Originals are never changed: corrections are added rows (the latest counts), a link is
// undone by marking it, a withdrawal is a row of its own. Every write is one batch with a
// claimed write_id and an ids-only audit row (no reasons, answers or names in the audit
// log). A withdrawn application or a live duplicate takes no new evaluation or selection
// record (selection.js checks this inside its SQL too).
import { decide, normalizeEmail } from "../members/authz.js";
import { validateWithDefinition } from "./validate.js";
import { FORM_TRACK } from "./definition.js";
import { ACCESS } from "./forms.js";
import { usableH } from "../members/writes.js";
import { presidentGuard, deleteSubmission } from "./submit.js";

const APP_RE = /^[0-9a-f]{32}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const REASON_MAX = 500;
const NO_CORRECTION = new Set(["preferred_teams"]); // decides the tracks: a structural field
const COLUMN = { [ACCESS.GENERAL]: "answers_general", [ACCESS.CONTACT]: "answers_contact", [ACCESS.ACADEMIC]: "answers_academic", [ACCESS.RETURNING_OPINION]: "answers_opinion" };

const isText = (v, max) => typeof v === "string" && v.trim().length > 0 && [...v].length <= max;
const randomHex = (bytes = 12) => [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
const newWriteId = () => `in-${randomHex()}`;
const nowIso = () => new Date().toISOString();
const can = (actor, action, target) => decide(actor, action, target).allow;
const claim = (db, w, at) => db.prepare("INSERT INTO write_claims (write_id, at) VALUES (?1, ?2)").bind(w, at);
const audit = (db, w, at, actor, action, targetId, table) => db.prepare(
	`INSERT INTO audit_log (at, actor, action, target_type, target_id, write_id)
	 SELECT ?1, ?2, ?3, 'application', ?4, ?5 WHERE EXISTS (SELECT 1 FROM ${table} WHERE write_id = ?5)`).bind(at, actor, action, targetId, w);

/**
 * May this actor enter applications for all of these tracks (H/V, or an intake task covering
 * each)? No tracks at all is not "every one covered": then only the H or V role allows it,
 * never a task (not even one with scope `*`).
 */
export const mayEnter = (actor, tracks) => (Array.isArray(tracks) && tracks.length
	? tracks.every((track) => can(actor, "applications.manual_intake", { track }))
	: !!actor?.active && (actor.roles?.has?.("H") || actor.roles?.has?.("V")) && can(actor, "applications.manual_intake"));
/** May this actor take staff entries at all (H/V or any intake task)? */
export const mayIntake = (actor) => can(actor, "applications.manual_intake") || !!actor?.active && actor.assignments.some((a) => a.kind === "intake");

async function app(db, season, id) {
	if (!APP_RE.test(id ?? "")) return null;
	const row = await db.prepare(`SELECT s.submission_id, s.reference, s.form_code, s.version, s.open_field_phase,
		s.answers_general, s.answers_contact, s.answers_academic, s.answers_opinion, v.definition_json,
		(SELECT group_concat(track) FROM (SELECT track FROM selection_tracks t WHERE t.submission_id = s.submission_id ORDER BY track)) AS tracks
		FROM submissions s JOIN form_versions v ON v.season = s.season AND v.form_code = s.form_code AND v.version = s.version
		WHERE s.submission_id = ?1 AND s.season = ?2`).bind(id, season).first();
	return row ? { ...row, tracks: row.tracks ? row.tracks.split(",") : [], definition: JSON.parse(row.definition_json) } : null;
}

// ---- Staff intake ----

/** The active form a staff entry is made on (definition, version, Open Field phase). */
export async function intakeForm(db, season, form) {
	if (!FORM_TRACK[form]) return null;
	const row = await db.prepare(`SELECT a.version, v.definition_json, s.open_field_phase FROM form_active a
		JOIN form_versions v ON v.season = a.season AND v.form_code = a.form_code AND v.version = a.version
		JOIN recruitment_settings s ON s.season = a.season WHERE a.season = ?1 AND a.form_code = ?2`).bind(season, form).first();
	return row ? { season, form, version: row.version, openFieldPhase: row.open_field_phase, definition: JSON.parse(row.definition_json) } : null;
}

/**
 * Other applications of the same semester and the same kind (player or manager form)
 * with the same e-mail — a possible duplicate, never merged by itself. A player and a
 * manager application by one person are normal and not listed.
 */
export async function possibleDuplicates(db, season, id) {
	const me = await db.prepare("SELECT form_code, lower(trim(json_extract(answers_contact, '$.email'))) AS email FROM submissions WHERE submission_id = ?1 AND season = ?2").bind(id, season).first();
	if (!me?.email) return [];
	const forms = Object.keys(FORM_TRACK).filter((f) => FORM_TRACK[f] === FORM_TRACK[me.form_code]);
	const rows = (await db.prepare(`SELECT submission_id, reference, form_code FROM submissions
		WHERE season = ?1 AND submission_id <> ?2 AND lower(trim(json_extract(answers_contact, '$.email'))) = ?3
		AND form_code IN (${forms.map((_, i) => `?${i + 4}`).join(", ")}) ORDER BY submitted_at`).bind(season, id, me.email, ...forms).all()).results;
	return rows.map((r) => ({ id: r.submission_id, reference: r.reference, form: r.form_code }));
}

/** Record that the applicant confirmed a staff-entered application (only once, when it happened). */
export async function confirmApplicant(db, { actor, season, submissionId }) {
	const a = await app(db, season, submissionId);
	if (!a) return { status: "not_found" };
	if (!mayEnter(actor, a.tracks)) return { status: "forbidden" };
	const at = nowIso(), w = newWriteId();
	const r = await db.batch([
		claim(db, w, at),
		db.prepare("UPDATE intake_records SET confirmed_at = ?2, confirmed_by = ?3, write_id = ?4 WHERE submission_id = ?1 AND confirmed_at IS NULL").bind(submissionId, at, actor.memberId, w),
		audit(db, w, at, actor.memberId, "intake.confirm", submissionId, "intake_records"),
	]);
	if (r[1].meta?.changes === 1) return { status: "saved" };
	return (await db.prepare("SELECT 1 AS x FROM intake_records WHERE submission_id = ?1").bind(submissionId).first()) ? { status: "no_change" } : { status: "not_staff_entry" };
}

// ---- Corrections ----

/** Latest correction per question: { qid: { value, history: [{ at, by, byName, reason, value }] } }. */
async function correctionsOf(db, submissionId) {
	const rows = (await db.prepare(`SELECT c.question_id, c.value_json, c.reason, c.at, c.by, m.display_name AS by_name FROM answer_corrections c
		LEFT JOIN members m ON m.member_id = c.by WHERE c.submission_id = ?1 ORDER BY c.correction_id`).bind(submissionId).all()).results;
	const out = {};
	for (const r of rows) {
		const value = JSON.parse(r.value_json);
		(out[r.question_id] ??= { history: [] }).history.push({ at: r.at, by: r.by, byName: r.by_name, reason: r.reason, value });
		out[r.question_id].value = value;
	}
	return out;
}

/**
 * The answers of an application with its corrections, cut to the parts `allowed` (a set
 * of ACCESS values): { answers, corrections: { qid: { original, history } } } — a
 * question outside `allowed` is left out of both, its history and reasons too.
 */
export async function correctedAnswers(db, row, allowed) {
	const def = row.definition ?? JSON.parse(row.definition_json);
	const corrections = await correctionsOf(db, row.submission_id);
	const answers = {};
	for (const access of allowed) Object.assign(answers, JSON.parse(row[COLUMN[access]]));
	const shown = {};
	for (const [qid, c] of Object.entries(corrections)) {
		const q = def.questions.find((x) => x.id === qid);
		if (!q || !allowed.has(q.access)) continue;
		shown[qid] = { original: answers[qid] ?? null, history: c.history };
		if (c.value === null) delete answers[qid];
		else answers[qid] = c.value;
	}
	return { answers, corrections: shown };
}

/**
 * H/V correct one answer: the new value is checked with the question's own rules (the
 * application's own form version and Open Field phase), with a reason. The original and
 * earlier corrections stay. `value: null` clears an answer that isn't required. The teams
 * question (it decides the tracks) is never corrected this way.
 */
export async function correctAnswer(db, { actor, season, submissionId, questionId, value, reason }) {
	if (!can(actor, "applications.correct_merge")) return { status: "forbidden" };
	if (!isText(reason, REASON_MAX) || typeof questionId !== "string") return { status: "invalid" };
	const a = await app(db, season, submissionId);
	if (!a) return { status: "not_found" };
	const q = a.definition.questions.find((x) => x.id === questionId);
	if (!q || NO_CORRECTION.has(questionId)) return { status: "invalid" };
	const all = new Set(Object.values(ACCESS));
	const { answers } = await correctedAnswers(db, a, all);
	const next = { ...answers };
	if (value === null) delete next[questionId];
	else next[questionId] = value;
	// Only this question's rules matter here: the others keep what they are (a backup form may have left some empty).
	const def = { ...a.definition, questions: a.definition.questions.map((x) => (x.id === questionId ? x : { ...x, required: false })) };
	const checked = validateWithDefinition(def, next, { season, phase: a.open_field_phase ?? "before" });
	const mine = checked.errors.filter((e) => e.id === questionId);
	if (mine.length) return { status: "invalid_value", errors: mine };
	if (!checked.ok) return { status: "invalid_value", errors: [{ id: questionId, code: "other_answers" }] };
	const clean = checked.data.answers[questionId];
	if (value !== null && clean === undefined) return { status: "invalid_value", errors: [{ id: questionId, code: "hidden" }] };
	const at = nowIso(), w = newWriteId();
	const r = await db.batch([
		claim(db, w, at),
		db.prepare(`INSERT INTO answer_corrections (submission_id, question_id, value_json, reason, at, by, write_id)
			SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE EXISTS (SELECT 1 FROM submissions WHERE submission_id = ?1)`)
			.bind(submissionId, questionId, JSON.stringify(clean ?? null), reason.trim(), at, actor.memberId, w),
		audit(db, w, at, actor.memberId, "answer.correct", submissionId, "answer_corrections"),
	]);
	return r[1].meta?.changes === 1 ? { status: "saved" } : { status: "not_found" };
}

// ---- Duplicate links ----

/**
 * H/V link a duplicate application to the one kept (same person, checked by them): same
 * semester, same kind of form, never itself, never a chain (the kept one is not a live
 * duplicate; the duplicate is not kept for others), one live link per duplicate. All of
 * it re-checked in the INSERT. Both originals and their records stay.
 */
export async function linkDuplicate(db, { actor, season, duplicateId, primaryId, reason }) {
	if (!can(actor, "applications.correct_merge")) return { status: "forbidden" };
	if (!isText(reason, REASON_MAX) || !APP_RE.test(duplicateId ?? "") || !APP_RE.test(primaryId ?? "")) return { status: "invalid" };
	if (duplicateId === primaryId) return { status: "self" };
	const [d, p] = [await app(db, season, duplicateId), await app(db, season, primaryId)];
	if (!d || !p) return { status: "not_found" };
	if (FORM_TRACK[d.form_code] !== FORM_TRACK[p.form_code]) return { status: "different_kind" };
	const at = nowIso(), w = newWriteId();
	const forms = Object.keys(FORM_TRACK).filter((f) => FORM_TRACK[f] === FORM_TRACK[d.form_code]);
	const r = await db.batch([
		claim(db, w, at),
		db.prepare(`INSERT INTO submission_links (duplicate_id, primary_id, reason, linked_at, linked_by, write_id)
			SELECT ?1, ?2, ?3, ?4, ?5, ?6
			WHERE EXISTS (SELECT 1 FROM submissions WHERE submission_id = ?1 AND season = ?7 AND form_code IN (${forms.map((_, i) => `?${i + 8}`).join(", ")}))
			AND EXISTS (SELECT 1 FROM submissions WHERE submission_id = ?2 AND season = ?7 AND form_code IN (${forms.map((_, i) => `?${i + 8}`).join(", ")}))
			AND NOT EXISTS (SELECT 1 FROM submission_links WHERE duplicate_id = ?1 AND unlinked_at IS NULL)
			AND NOT EXISTS (SELECT 1 FROM submission_links WHERE duplicate_id = ?2 AND unlinked_at IS NULL)
			AND NOT EXISTS (SELECT 1 FROM submission_links WHERE primary_id = ?1 AND unlinked_at IS NULL)`)
			.bind(duplicateId, primaryId, reason.trim(), at, actor.memberId, w, season, ...forms),
		audit(db, w, at, actor.memberId, "link.duplicate", duplicateId, "submission_links"),
	]).catch(() => null);
	if (r?.[1].meta?.changes === 1) return { status: "saved" };
	return { status: "conflict" }; // already linked, a chain, or changed meanwhile
}

/** H/V undo a live link (reason kept). Nothing else about either application changes. */
export async function unlinkDuplicate(db, { actor, season, duplicateId, reason }) {
	if (!can(actor, "applications.correct_merge")) return { status: "forbidden" };
	if (!isText(reason, REASON_MAX) || !APP_RE.test(duplicateId ?? "")) return { status: "invalid" };
	if (!(await app(db, season, duplicateId))) return { status: "not_found" };
	const at = nowIso(), w = newWriteId();
	const r = await db.batch([
		claim(db, w, at),
		db.prepare("UPDATE submission_links SET unlinked_at = ?2, unlinked_by = ?3, unlink_reason = ?4, write_id = ?5 WHERE duplicate_id = ?1 AND unlinked_at IS NULL")
			.bind(duplicateId, at, actor.memberId, reason.trim(), w),
		audit(db, w, at, actor.memberId, "link.undo", duplicateId, "submission_links"),
	]);
	return r[1].meta?.changes === 1 ? { status: "saved" } : { status: "no_change" };
}

// ---- Withdrawal ----

/** Withdraw at the applicant's request (KakaoTalk or e-mail, identity checked). Not a delete; no undo. */
export async function withdraw(db, { actor, season, submissionId, channel, identityVerified }) {
	const a = await app(db, season, submissionId);
	if (!a) return { status: "not_found" };
	const allowed = can(actor, "applications.withdraw", { applicationId: submissionId }) || a.tracks.some((track) => can(actor, "applications.withdraw", { track }));
	if (!allowed) return { status: "forbidden" };
	if (!["kakao", "email"].includes(channel) || identityVerified !== true) return { status: "invalid" };
	const at = nowIso(), w = newWriteId();
	const r = await db.batch([
		claim(db, w, at),
		db.prepare(`INSERT INTO withdrawals (submission_id, channel, identity_verified, at, by, write_id)
			SELECT ?1, ?2, 1, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM submissions WHERE submission_id = ?1)
			AND NOT EXISTS (SELECT 1 FROM withdrawals WHERE submission_id = ?1)`).bind(submissionId, channel, at, actor.memberId, w),
		audit(db, w, at, actor.memberId, "application.withdraw", submissionId, "withdrawals"),
	]);
	return r[1].meta?.changes === 1 ? { status: "saved" } : { status: "no_change" };
}

// ---- What is true of an application now ----

/**
 * Intake, withdrawal and link facts of one application for its detail view. The intake
 * reason is H/V only; duplicate candidates are for H/V (who decide links).
 */
export async function applicationState(db, { actor, season, submissionId }) {
	const hv = can(actor, "applications.correct_merge");
	const intake = await db.prepare(`SELECT i.*, m.display_name AS by_name, c.display_name AS confirmed_name FROM intake_records i
		LEFT JOIN members m ON m.member_id = i.entered_by LEFT JOIN members c ON c.member_id = i.confirmed_by WHERE i.submission_id = ?1`).bind(submissionId).first();
	const withdrawal = await db.prepare("SELECT w.channel, w.at, w.by, m.display_name AS by_name FROM withdrawals w LEFT JOIN members m ON m.member_id = w.by WHERE w.submission_id = ?1").bind(submissionId).first();
	const mergedInto = await db.prepare(`SELECT s.submission_id, s.reference, l.linked_at FROM submission_links l JOIN submissions s ON s.submission_id = l.primary_id
		WHERE l.duplicate_id = ?1 AND l.unlinked_at IS NULL`).bind(submissionId).first();
	const duplicates = (await db.prepare(`SELECT s.submission_id, s.reference FROM submission_links l JOIN submissions s ON s.submission_id = l.duplicate_id
		WHERE l.primary_id = ?1 AND l.unlinked_at IS NULL ORDER BY l.link_id`).bind(submissionId).all()).results;
	return {
		intake: intake ? {
			source: intake.source, enteredAt: intake.entered_at, enteredBy: intake.by_name ?? intake.entered_by,
			confirmedAt: intake.confirmed_at, confirmedBy: intake.confirmed_name ?? intake.confirmed_by,
			sourceResponseId: intake.source_response_id, sourceSubmittedAt: intake.source_submitted_at, sourceFormLabel: intake.source_form_label,
			notCollected: JSON.parse(intake.not_collected_json), reason: hv ? intake.reason : undefined,
		} : null,
		withdrawal: withdrawal ? { channel: withdrawal.channel, at: withdrawal.at, by: withdrawal.by_name ?? withdrawal.by } : null,
		mergedInto: mergedInto ? { id: mergedInto.submission_id, reference: mergedInto.reference, at: mergedInto.linked_at } : null,
		duplicates: duplicates.map((r) => ({ id: r.submission_id, reference: r.reference })),
		candidates: hv ? await possibleDuplicates(db, season, submissionId) : undefined,
		// Not for a later member registration while withdrawn or a duplicate (that step is not built).
		registrable: !withdrawal && !mergedInto,
	};
}

// ---- Retention (president) ----

/** `date` plus `months` calendar months; a day past the month's end becomes its last day. */
export function addMonths(date, months) {
	const [y, m, d] = date.split("-").map(Number);
	const total = (m - 1) + months;
	const year = y + Math.floor(total / 12), month = (total % 12 + 12) % 12;
	const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
	return `${String(year).padStart(4, "0")}-${String(month + 1).padStart(2, "0")}-${String(Math.min(d, last)).padStart(2, "0")}`;
}
const validDate = (s) => DATE_RE.test(s ?? "") && addMonths(s, 0) === s;

/** Today in Chicago (the club's dates), as YYYY-MM-DD. */
export const chicagoToday = (now = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);

/** The president records the day a semester's selection ended — once, never later than today. */
export async function setSelectionEnd(db, { actor, actorEmail, roleSeason, season, date, today }) {
	if (!can(actor, "recruitment.retention.manage")) return { status: "forbidden" };
	if (!validDate(date) || date > today || typeof actorEmail !== "string") return { status: "invalid" };
	const at = nowIso(), w = newWriteId();
	// President, signed-in address and "no recovery" checked again inside the batch.
	const guard = presidentGuard(db, { memberId: actor.memberId, email: actorEmail, roleSeason });
	let r;
	try {
		r = await db.batch([
		guard.first,
		claim(db, w, at),
		db.prepare(`INSERT INTO selection_periods (season, selection_ended_on, set_at, set_by, write_id) SELECT ?1, ?2, ?3, ?4, ?5
			WHERE EXISTS (SELECT 1 FROM recruitment_settings WHERE season = ?1) AND NOT EXISTS (SELECT 1 FROM selection_periods WHERE season = ?1)`)
			.bind(season, date, at, actor.memberId, w),
		db.prepare(`INSERT INTO audit_log (at, actor, action, target_type, target_id, write_id)
			SELECT ?1, ?2, 'retention.selection_end', 'season', ?3, ?4 WHERE EXISTS (SELECT 1 FROM selection_periods WHERE write_id = ?4)`).bind(at, actor.memberId, season, w),
		guard.last,
		]);
	} catch (e) {
		if (await guard.refused(e)) return { status: "stale" };
		throw e;
	}
	return r[2].meta?.changes === 1 ? { status: "saved" } : { status: "already_set" };
}

/**
 * The president records the day a semester's activity ended (0012) — once, on or after its
 * selection end, never later than today. Accepted applications of that semester are kept
 * until a year after it.
 */
export async function setActivityEnd(db, { actor, actorEmail, roleSeason, season, date, today }) {
	if (!can(actor, "recruitment.retention.manage")) return { status: "forbidden" };
	if (!validDate(date) || date > today || typeof actorEmail !== "string") return { status: "invalid" };
	const period = await db.prepare("SELECT selection_ended_on FROM selection_periods WHERE season = ?1").bind(season).first();
	if (!period) return { status: "no_end_date" };
	if (date < period.selection_ended_on) return { status: "invalid" };
	const at = nowIso(), w = newWriteId();
	const guard = presidentGuard(db, { memberId: actor.memberId, email: actorEmail, roleSeason });
	let r;
	try {
		r = await db.batch([
		guard.first,
		claim(db, w, at),
		db.prepare(`INSERT INTO activity_periods (season, activity_ended_on, set_at, set_by, write_id) SELECT ?1, ?2, ?3, ?4, ?5
			WHERE EXISTS (SELECT 1 FROM selection_periods WHERE season = ?1 AND selection_ended_on <= ?2) AND NOT EXISTS (SELECT 1 FROM activity_periods WHERE season = ?1)`)
			.bind(season, date, at, actor.memberId, w),
		db.prepare(`INSERT INTO audit_log (at, actor, action, target_type, target_id, write_id)
			SELECT ?1, ?2, 'retention.activity_end', 'season', ?3, ?4 WHERE EXISTS (SELECT 1 FROM activity_periods WHERE write_id = ?4)`).bind(at, actor.memberId, season, w),
		guard.last,
		]);
	} catch (e) {
		if (await guard.refused(e)) return { status: "stale" };
		throw e;
	}
	return r[2].meta?.changes === 1 ? { status: "saved" } : { status: "already_set" };
}

// What an application is, for its retention date: withdrawn, or with no final "accept" on
// any track (kept until selection end + 6 months), or accepted (activity end + 12 months).
// By its own state, never by a duplicate link. The same SQL is checked again inside the
// deleting batch (retentionGuard).
const WITHDRAWN_SQL = "EXISTS (SELECT 1 FROM withdrawals w WHERE w.submission_id = s.submission_id)";
const ACCEPTED_SQL = `EXISTS (SELECT 1 FROM selection_tracks t WHERE t.submission_id = s.submission_id AND
	(SELECT value FROM selection_records r WHERE r.submission_id = s.submission_id AND r.track = t.track AND r.kind = 'final' ORDER BY record_id DESC LIMIT 1) = 'accept')`;

/**
 * Read-only retention list for the president (§9). With a selection end date E, the
 * limit is E + 6 calendar months; anything is listed only after that day. Applications:
 * withdrawn, or with no final "accept" on any track (not accepted) — by their own state,
 * never by a duplicate link. Evaluation and contact records: by the same date for every
 * application, accepted ones included — listing them never means deleting the
 * application. Accepted applications themselves wait for the membership step (activity
 * end + 1 year). Reference, form and counts only.
 */
export async function retentionList(db, { actor, season, today }) {
	if (!can(actor, "recruitment.retention.manage")) return { status: "forbidden" };
	const period = await db.prepare("SELECT selection_ended_on, set_at FROM selection_periods WHERE season = ?1").bind(season).first();
	const empty = { applications: [], records: [], accepted: [] };
	if (!period) return { status: "ok", selectionEndedOn: null, expiresAfter: null, activityEndedOn: null, acceptedExpiresAfter: null, today, ...empty };
	const limit = addMonths(period.selection_ended_on, 6);
	const activity = await db.prepare("SELECT activity_ended_on FROM activity_periods WHERE season = ?1").bind(season).first();
	const acceptedLimit = activity ? addMonths(activity.activity_ended_on, 12) : null;
	const base = { status: "ok", selectionEndedOn: period.selection_ended_on, expiresAfter: limit, activityEndedOn: activity?.activity_ended_on ?? null, acceptedExpiresAfter: acceptedLimit, today };
	if (today <= limit) return { ...base, ...empty };
	const rows = (await db.prepare(`SELECT s.submission_id, s.reference, s.form_code,
		${WITHDRAWN_SQL} AS withdrawn,
		${ACCEPTED_SQL} AS accepted,
		(SELECT COUNT(*) FROM evaluations e WHERE e.submission_id = s.submission_id) AS evaluations,
		(SELECT COUNT(*) FROM contact_log c WHERE c.submission_id = s.submission_id) AS contacts,
		(SELECT COUNT(*) FROM assignments a WHERE a.scope = 'app:' || s.submission_id AND a.kind IN ('evaluator', 'contact')) AS tasks
		FROM submissions s WHERE s.season = ?1 ORDER BY s.submitted_at`).bind(season).all()).results;
	return {
		...base,
		applications: rows.filter((r) => r.withdrawn || !r.accepted).map((r) => ({ id: r.submission_id, reference: r.reference, form: r.form_code, category: r.withdrawn ? "withdrawn" : "not_accepted" })),
		// An application whose only trace is an evaluator or contact task (live or taken back)
		// is listed too: removing its records removes those tasks.
		records: rows.filter((r) => r.evaluations || r.contacts || r.tasks).map((r) => ({ id: r.submission_id, reference: r.reference, form: r.form_code, evaluations: r.evaluations, contacts: r.contacts, tasks: r.tasks, accepted: !!r.accepted && !r.withdrawn })),
		// Accepted and not withdrawn: only once today is past activity end + 12 months.
		accepted: acceptedLimit && today > acceptedLimit
			? rows.filter((r) => r.accepted && !r.withdrawn).map((r) => ({ id: r.submission_id, reference: r.reference, form: r.form_code, category: "accepted" }))
			: [],
	};
}

/**
 * The check the deleting batch runs first (deleteSubmission's `due`): the application is
 * still in this semester and of the same kind, and the date its limit came from is the one
 * read here. A false condition breaks op_guards' CHECK and the whole batch is rolled back.
 */
function retentionGuard(db, { submissionId, season, category, ended, activityEnded }) {
	const tag = `rg-${crypto.randomUUID()}`;
	const condition = category === "accepted"
		? `EXISTS (SELECT 1 FROM submissions s WHERE s.submission_id = ?2 AND s.season = ?3 AND ${ACCEPTED_SQL} AND NOT ${WITHDRAWN_SQL})
			AND EXISTS (SELECT 1 FROM activity_periods WHERE season = ?3 AND activity_ended_on = ?5)`
		: `EXISTS (SELECT 1 FROM submissions s WHERE s.submission_id = ?2 AND s.season = ?3 AND (${WITHDRAWN_SQL} OR NOT ${ACCEPTED_SQL}))`;
	const full = `${condition} AND EXISTS (SELECT 1 FROM selection_periods WHERE season = ?3 AND selection_ended_on = ?4)`;
	// Exactly as many values as the condition names (?5 only for an accepted application).
	const values = category === "accepted" ? [submissionId, season, ended, activityEnded] : [submissionId, season, ended];
	const params = [tag, ...values];
	const holds = async () => !!(await db.prepare(`SELECT 1 AS x WHERE ${full.replaceAll("?2", "?1").replaceAll("?3", "?2").replaceAll("?4", "?3").replaceAll("?5", "?4")}`)
		.bind(...values).first());
	return {
		first: db.prepare(`INSERT INTO op_guards (op_id, step, ok) SELECT ?1, 'retention', CASE WHEN ${full} THEN 1 ELSE 0 END`).bind(...params),
		last: db.prepare("DELETE FROM op_guards WHERE op_id = ?1").bind(tag),
		refused: async (e) => /CHECK constraint failed: ok = 1/i.test(String(e?.message ?? "")) || !(await holds()),
	};
}

/**
 * The president deletes one application from the retention list (two taps on the page):
 * not accepted or withdrawn once today is past selection end + 6 months, accepted once
 * past activity end + 12 months. The same deletion as anywhere else (deleteSubmission: the
 * id into application_deletions, every record of it removed), with the president and the
 * retention date checked again inside its batch. Returns { status: "deleted" | "no_change" |
 * "forbidden" | "invalid" | "not_found" | "no_end_date" | "not_due" | "stale" |
 * "has_duplicates" }.
 */
export async function retentionDelete(db, { actor, actorEmail, roleSeason, season, submissionId, today }) {
	if (!can(actor, "recruitment.retention.manage") || !can(actor, "applications.delete")) return { status: "forbidden" };
	if (!APP_RE.test(submissionId ?? "") || !validDate(today) || typeof actorEmail !== "string") return { status: "invalid" };
	if (await db.prepare("SELECT 1 AS x FROM application_deletions WHERE submission_id = ?1").bind(submissionId).first()) return { status: "no_change" };
	const row = await db.prepare(`SELECT p.selection_ended_on AS ended, a.activity_ended_on AS activity,
		${WITHDRAWN_SQL} AS withdrawn, ${ACCEPTED_SQL} AS accepted
		FROM submissions s LEFT JOIN selection_periods p ON p.season = s.season LEFT JOIN activity_periods a ON a.season = s.season
		WHERE s.submission_id = ?1 AND s.season = ?2`).bind(submissionId, season).first();
	if (!row) return { status: "not_found" };
	if (!row.ended) return { status: "no_end_date" };
	const category = row.accepted && !row.withdrawn ? "accepted" : "expired";
	if (category === "accepted" && !row.activity) return { status: "no_end_date" };
	const limit = category === "accepted" ? addMonths(row.activity, 12) : addMonths(row.ended, 6);
	if (today <= limit) return { status: "not_due" };
	const due = retentionGuard(db, { submissionId, season, category, ended: row.ended, activityEnded: row.activity });
	const r = await deleteSubmission(db, submissionId, { signedIn: { memberId: actor.memberId, email: actorEmail, roleSeason }, due });
	return { status: r };
}

// ---- Removing evaluation and contact records (president, 0008) ----

/**
 * The statements that remove one application's evaluation and contact records: scores
 * (with their written evidence), corrections (reason and the values before), the
 * evaluations (overall note), contact records, and the application's evaluator and
 * contact tasks. Each runs only once a record_deletions row for the application exists,
 * so a batch whose first INSERT was refused removes nothing. Selection records and the
 * application stay. Also used to apply a kept removal again after a restore.
 */
export function recordDeletionStatements(db, id) {
	const done = "EXISTS (SELECT 1 FROM record_deletions WHERE submission_id = ?1)";
	return [
		db.prepare(`DELETE FROM evaluation_scores WHERE evaluation_id IN (SELECT evaluation_id FROM evaluations WHERE submission_id = ?1) AND ${done}`).bind(id),
		db.prepare(`DELETE FROM evaluation_corrections WHERE evaluation_id IN (SELECT evaluation_id FROM evaluations WHERE submission_id = ?1) AND ${done}`).bind(id),
		db.prepare(`DELETE FROM evaluations WHERE submission_id = ?1 AND ${done}`).bind(id),
		db.prepare(`DELETE FROM contact_log WHERE submission_id = ?1 AND ${done}`).bind(id),
		db.prepare(`DELETE FROM assignments WHERE scope = 'app:' || ?1 AND kind IN ('evaluator', 'contact') AND ${done}`).bind(id),
	];
}

/** Has this application's evaluation and contact records already been removed? */
export async function recordsDeleted(db, submissionId) {
	return !!(await db.prepare("SELECT 1 AS x FROM record_deletions WHERE submission_id = ?1").bind(submissionId).first());
}

/**
 * The president removes one application's evaluation and contact records once today is
 * past its semester's selection end + 6 months. One batch: the record_deletions row goes
 * in only if, inside the INSERT itself, the application is still there, the selection end
 * is the one checked here, the actor is still a usable president of the club's current
 * semester, signed in with an address that is still theirs (`actorEmail`), no recovery
 * is needed and nothing was removed yet; every removal and the
 * ids-only audit row hang on that row. Returns { status: "deleted" | "no_change" |
 * "forbidden" | "invalid" | "not_found" | "no_end_date" | "not_due" | "stale" }.
 */
export async function deleteRecords(db, { actor, actorEmail, roleSeason, season, submissionId, today }) {
	if (!can(actor, "applications.records.delete")) return { status: "forbidden" };
	if (!APP_RE.test(submissionId ?? "") || !validDate(today) || typeof actorEmail !== "string") return { status: "invalid" };
	const row = await db.prepare(`SELECT p.selection_ended_on AS ended,
		EXISTS (SELECT 1 FROM record_deletions r WHERE r.submission_id = s.submission_id) AS done
		FROM submissions s LEFT JOIN selection_periods p ON p.season = s.season
		WHERE s.submission_id = ?1 AND s.season = ?2`).bind(submissionId, season).first();
	if (!row) return { status: "not_found" };
	if (row.done) return { status: "no_change" };
	if (!row.ended) return { status: "no_end_date" };
	if (today <= addMonths(row.ended, 6)) return { status: "not_due" };
	const at = nowIso(), w = newWriteId();
	const r = await db.batch([
		claim(db, w, at),
		db.prepare(`INSERT INTO record_deletions (submission_id, done_at, done_by, write_id) SELECT ?1, ?2, ?3, ?4
			WHERE EXISTS (SELECT 1 FROM submissions WHERE submission_id = ?1 AND season = ?5)
			  AND EXISTS (SELECT 1 FROM selection_periods WHERE season = ?5 AND selection_ended_on = ?6)
			  AND ${usableH("= ?3", "?7")}
			  AND EXISTS (SELECT 1 FROM member_emails WHERE member_id = ?3 AND email = ?8 AND removed_at IS NULL)
			  AND NOT EXISTS (SELECT 1 FROM recovery_state WHERE needs_recovery_since IS NOT NULL)
			  AND NOT EXISTS (SELECT 1 FROM record_deletions WHERE submission_id = ?1)`)
			.bind(submissionId, at, actor.memberId, w, season, row.ended, roleSeason, normalizeEmail(actorEmail)),
		...recordDeletionStatements(db, submissionId),
		audit(db, w, at, actor.memberId, "applications.records.delete", submissionId, "record_deletions"),
	]);
	if (r[1].meta?.changes === 1) return { status: "deleted" };
	if (await recordsDeleted(db, submissionId)) return { status: "no_change" };
	return { status: "stale" };
}

/** Every kept removal, sorted: ids, when and by whom — the list to keep with the backups. */
export async function exportRecordDeletions(db) {
	return (await db.prepare("SELECT submission_id, done_at, done_by FROM record_deletions ORDER BY submission_id").all()).results
		.map((r) => ({ submissionId: r.submission_id, doneAt: r.done_at, doneBy: r.done_by }));
}

/**
 * After restoring an older copy: applies every kept removal again (the list from
 * exportRecordDeletions, taken before the restore). The original when and by whom stay;
 * a new ids-only audit row ('applications.records.reapply', actor `by`) says it was
 * applied again. An application that no longer exists is skipped (its own deletion is
 * re-applied with reapplyDeletions). Returns { applied, skipped }.
 */
export async function reapplyRecordDeletions(db, entries, { by }) {
	let applied = 0, skipped = 0;
	for (const e of entries) {
		const r = await db.batch(recordReapplyStatements(db, e, { by, at: nowIso(), w: newWriteId() }));
		if (r[1].meta?.changes === 1) applied++; else skipped++;
	}
	return { applied, skipped };
}

/**
 * One kept record removal as one batch (statement 1 is the record_deletions INSERT):
 * also rendered as SQL by src/lib/members/restore.js, one file per entry, so every
 * statement can be repeated on its own. Throws on a malformed entry.
 */
export function recordReapplyStatements(db, e, { by, at, w }) {
	if (!APP_RE.test(e?.submissionId ?? "") || typeof e.doneAt !== "string" || typeof e.doneBy !== "string") throw new Error("bad record deletion entry");
	return [
		claim(db, w, at),
		db.prepare(`INSERT INTO record_deletions (submission_id, done_at, done_by, write_id) SELECT ?1, ?2, ?3, ?4
			WHERE EXISTS (SELECT 1 FROM submissions WHERE submission_id = ?1)
			  AND NOT EXISTS (SELECT 1 FROM record_deletions WHERE submission_id = ?1)`).bind(e.submissionId, e.doneAt, e.doneBy, w),
		...recordDeletionStatements(db, e.submissionId),
		// Under the write id on the record_deletions row, once: this run's, or an earlier
		// file's that stopped before reaching this row. A row kept from before the restore
		// already has its own audit row, so nothing is added for it.
		db.prepare(`INSERT INTO audit_log (at, actor, action, target_type, target_id, write_id)
			SELECT ?1, ?2, 'applications.records.reapply', 'application', ?3, rd.write_id FROM record_deletions rd
			WHERE rd.submission_id = ?3 AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.write_id = rd.write_id)`).bind(at, by, e.submissionId),
	];
}
