// Recruitment Admin-1: what the recruiting admin page reads and changes, database side.
// The HTTP side is functions/api/recruit-admin.js. Local only for now: nothing on the
// live site imports this file.
//
// Who may do what is decided from the kicks-members rows (src/lib/members/authz.js) on
// every request, for the club's current semester as the server knows it — never a
// semester sent by the page. What each person gets back is cut here, in the server's
// answer, not on the screen (15 §4):
//   * every part (general, academic, contact, returning players' opinions) ... STAFF
//     (operator, 2026-12-22); the opinions are still shown apart, never used for selection.
// A part someone may not read is left out of the answer entirely — the question too.
//
// Changes never overwrite a newer state: the switches are changed only while the
// settings `rev` is the one the screen showed, and a form is published only on top of
// the version the editor started from (one batch each; a stale request changes nothing).
// Deleting an application is the president's (operator decision): B-1's
// deleteSubmission, one batch, the id kept in application_deletions and nothing else —
// no name, time or reason is recorded.
import { ACCESS } from "./forms.js";
import { FORM_TRACK, validateDefinition, checkDefinitionChange } from "./definition.js";
import { WINDOWS, formWindows } from "./windows.js";
import { deleteSubmission } from "./submit.js";
import { loadActor, decide } from "../members/authz.js";
import { correctedAnswers, applicationState } from "./intake.js";

export const SEASON_RE = /^(SP|FA)\d\d$/;
const ID_RE = /^[0-9a-f]{32}$/;
export const WINDOW_STATES = Object.freeze(["scheduled", "open", "closed"]);

/** kicks-members rows through a D1 binding, in the `db.all(sql, ...params)` shape authz.js reads. */
export const rowsOf = (db) => ({ all: async (sql, ...params) => (await db.prepare(sql).bind(...params).all()).results });

/** The signed-in person as authz.js sees them for `roleSeason` (null = not a member). */
export const loadAdminActor = (db, email, roleSeason) => loadActor(rowsOf(db), email, roleSeason);

/**
 * What this person may do on the recruiting pages. `contacts` is "all" (EB), "assigned"
 * (a contact task: only the applications it covers) or "none".
 */
export function permissionsOf(actor) {
	const can = (action, target) => decide(actor, action, target).allow;
	const contactTask = actor?.active && actor.assignments.some((a) => a.kind === "contact");
	return {
		answers: can("applications.answers.read"),
		academic: can("applications.academic.read"),
		opinions: can("applications.returning_opinions.read"),
		contacts: decide(actor, "applications.contacts.read").via === "role" ? "all" : contactTask ? "assigned" : "none",
		window: can("recruitment.window.manage"),
		formEdit: can("recruitment.form.edit"),
		delete: can("applications.delete"),
	};
}

/** May this person read the contact part of this application (its tracks and id)? */
export function canReadContacts(actor, submissionId, tracks) {
	if (decide(actor, "applications.contacts.read", { applicationId: submissionId }).allow) return true;
	return tracks.some((track) => decide(actor, "applications.contacts.read", { track }).allow);
}

// ---- Recruiting switches ----

const forms = Object.keys(FORM_TRACK);

/** The semesters there are recruiting rows for, newest first. */
export async function listSeasons(db) {
	const rows = (await db.prepare("SELECT season FROM recruitment_settings").all()).results.map((r) => r.season);
	const key = (s) => Number(s.slice(2)) * 2 + (s.startsWith("FA") ? 1 : 0);
	return rows.sort((a, b) => key(b) - key(a));
}

/** Switches, windows, the version each form takes, and how many applications each form has. */
export async function readStatus(db, season) {
	const s = await db.prepare("SELECT rev, paused, open_field_phase FROM recruitment_settings WHERE season = ?1").bind(season).first();
	if (!s) return null;
	const windows = Object.fromEntries((await db.prepare("SELECT track, status FROM recruitment_windows WHERE season = ?1").bind(season).all()).results.map((r) => [r.track, r.status]));
	const active = Object.fromEntries((await db.prepare("SELECT form_code, version FROM form_active WHERE season = ?1").bind(season).all()).results.map((r) => [r.form_code, r.version]));
	const counts = Object.fromEntries((await db.prepare("SELECT form_code, COUNT(*) AS n FROM submissions WHERE season = ?1 GROUP BY form_code").bind(season).all()).results.map((r) => [r.form_code, r.n]));
	return {
		season,
		rev: s.rev,
		paused: s.paused === 1,
		openFieldPhase: s.open_field_phase,
		windows,
		forms: Object.fromEntries(forms.map((f) => [f, { version: active[f] ?? null, applications: counts[f] ?? 0, editable: editable(f, s.paused === 1, windows) }])),
	};
}

/** A form can be edited while it takes no applications: not paused, and none of its windows open. */
const editable = (form, paused, windows) => !paused && formWindows(form).every((w) => windows[w] !== "open");

/**
 * Change the switches, only if the settings are still at `rev` (what the screen showed).
 * changes: { paused?: boolean, openFieldPhase?: "before"|"after", windows?: { track: state } }.
 * All of it or nothing: a switch this semester has no row for (a database from before its
 * migration) stops the whole change.
 * Returns { status: "saved", rev } | { status: "stale" } | { status: "invalid" } | { status: "not_found" } | { status: "no_window" }.
 */
export async function changeStatus(db, season, rev, changes) {
	if (!Number.isInteger(rev) || rev < 1 || !changes || typeof changes !== "object" || Array.isArray(changes)) return { status: "invalid" };
	if (Object.keys(changes).some((k) => !["paused", "openFieldPhase", "windows"].includes(k))) return { status: "invalid" };
	const asked = JSON.stringify(Object.keys(changes.windows ?? {}));
	const missing = (s, list) => `EXISTS (SELECT 1 FROM json_each(${list}) a WHERE NOT EXISTS (SELECT 1 FROM recruitment_windows w WHERE w.season = ${s} AND w.track = a.value))`;
	const statements = [];
	const set = (sql, ...values) => statements.push(db.prepare(`${sql} AND (SELECT rev FROM recruitment_settings WHERE season = ?1) = ?2 AND NOT ${missing("?1", "?3")}`).bind(season, rev, asked, ...values));
	if (changes.paused !== undefined) {
		if (typeof changes.paused !== "boolean") return { status: "invalid" };
		set("UPDATE recruitment_settings SET paused = ?4 WHERE season = ?1", changes.paused ? 1 : 0);
	}
	if (changes.openFieldPhase !== undefined) {
		if (!["before", "after"].includes(changes.openFieldPhase)) return { status: "invalid" };
		set("UPDATE recruitment_settings SET open_field_phase = ?4 WHERE season = ?1", changes.openFieldPhase);
	}
	if (changes.windows !== undefined) {
		if (!changes.windows || typeof changes.windows !== "object" || Array.isArray(changes.windows)) return { status: "invalid" };
		for (const [track, state] of Object.entries(changes.windows)) {
			if (!WINDOWS.includes(track) || !WINDOW_STATES.includes(state)) return { status: "invalid" };
			set("UPDATE recruitment_windows SET status = ?4 WHERE season = ?1 AND track = ?5", state, track);
		}
	}
	if (!statements.length) return { status: "invalid" };
	if (!(await db.prepare("SELECT 1 AS ok FROM recruitment_settings WHERE season = ?1").bind(season).first())) return { status: "not_found" };
	// Last: the rev moves only if it was still `rev`; every earlier statement checked the same.
	set("UPDATE recruitment_settings SET rev = rev + 1 WHERE season = ?1");
	const results = await db.batch(statements);
	if (results.at(-1)?.meta?.changes === 1) return { status: "saved", rev: rev + 1 };
	return (await db.prepare(`SELECT 1 AS missing WHERE ${missing("?1", "?2")}`).bind(season, asked).first()) ? { status: "no_window" } : { status: "stale" };
}

// ---- Forms ----

/** The form's active definition and its version list (for the editor). */
export async function readForm(db, season, form) {
	if (!FORM_TRACK[form]) return null;
	const versions = (await db.prepare("SELECT version FROM form_versions WHERE season = ?1 AND form_code = ?2 ORDER BY version").bind(season, form).all()).results.map((r) => r.version);
	const active = await db.prepare(`SELECT a.version, v.definition_json FROM form_active a
		JOIN form_versions v ON v.season = a.season AND v.form_code = a.form_code AND v.version = a.version
		WHERE a.season = ?1 AND a.form_code = ?2`).bind(season, form).first();
	const status = await readStatus(db, season);
	if (!active || !status) return null;
	return { season, form, version: active.version, versions, editable: status.forms[form].editable, definition: JSON.parse(active.definition_json) };
}

/**
 * Publish `def` as the next version, only on top of `baseVersion` (the version the
 * editor opened). Refused while the form is open or recruitment is paused — checked
 * again inside the INSERT. The new version becomes the active one and the settings rev
 * goes up, in the same batch. Earlier versions and the answers given to them stay as
 * they are (form_versions rows are never changed).
 * Returns { status: "published", version, warnings } | "invalid" (errors) | "locked" | "stale" | "not_found".
 */
export async function publishForm(db, season, form, baseVersion, def) {
	if (!FORM_TRACK[form] || !Number.isInteger(baseVersion) || baseVersion < 1) return { status: "invalid", errors: [{ code: "request" }] };
	if (def?.form !== form) return { status: "invalid", errors: [{ code: "form_unknown" }] };
	const check = validateDefinition(def);
	if (!check.ok) return { status: "invalid", errors: check.errors };
	const rows = (await db.prepare("SELECT version, definition_json FROM form_versions WHERE season = ?1 AND form_code = ?2 ORDER BY version").bind(season, form).all()).results;
	if (!rows.length) return { status: "not_found" };
	if (rows.at(-1).version !== baseVersion) return { status: "stale" };
	const change = checkDefinitionChange(rows.map((r) => JSON.parse(r.definition_json)), def);
	if (!change.ok) return { status: "invalid", errors: change.errors };
	const status = await readStatus(db, season);
	if (!status.forms[form].editable) return { status: "locked" };
	const version = baseVersion + 1;
	const windows = formWindows(form);
	const marks = windows.map((_, i) => `?${i + 6}`).join(", ");
	const written = "EXISTS (SELECT 1 FROM form_versions WHERE season = ?1 AND form_code = ?2 AND version = ?3)";
	let results;
	try {
		results = await db.batch([
			db.prepare(`INSERT INTO form_versions (season, form_code, version, definition_json)
				SELECT ?1, ?2, ?3, ?4
				WHERE (SELECT paused FROM recruitment_settings WHERE season = ?1) = 0
				AND NOT EXISTS (SELECT 1 FROM recruitment_windows WHERE season = ?1 AND status = 'open' AND track IN (${marks}))
				AND (SELECT version FROM form_active WHERE season = ?1 AND form_code = ?2) = ?5
				AND NOT EXISTS (SELECT 1 FROM form_versions WHERE season = ?1 AND form_code = ?2 AND version >= ?3)`)
				.bind(season, form, version, JSON.stringify(def), baseVersion, ...windows),
			db.prepare(`UPDATE form_active SET version = ?3 WHERE season = ?1 AND form_code = ?2 AND version = ?4 AND ${written}`).bind(season, form, version, baseVersion),
			db.prepare(`UPDATE recruitment_settings SET rev = rev + 1 WHERE season = ?1 AND (SELECT version FROM form_active WHERE season = ?1 AND form_code = ?2) = ?3`).bind(season, form, version),
		]);
	} catch {
		return { status: "stale" }; // another editor wrote this version number first
	}
	if (results[0]?.meta?.changes === 1) return { status: "published", version, warnings: change.warnings };
	const now = await readStatus(db, season);
	return now.forms[form].version !== baseVersion ? { status: "stale" } : { status: "locked" };
}

// ---- Applications ----

const nameOf = (general) => {
	const korean = general.korean_name?.text;
	const english = typeof general.english_name === "string" ? general.english_name : "";
	return [korean, english].filter(Boolean).join(" · ") || null;
};

/**
 * Applications of a semester (optionally one form), newest first: reference, form,
 * version, time, tracks and the name (general answers, STAFF). Nothing else.
 */
export async function listApplications(db, season, form = null) {
	if (form !== null && !FORM_TRACK[form]) return null;
	const rows = (await db.prepare(`SELECT s.submission_id, s.reference, s.form_code, s.version, s.submitted_at, s.answers_general,
		(SELECT group_concat(track) FROM (SELECT track FROM selection_tracks t WHERE t.submission_id = s.submission_id ORDER BY track)) AS tracks,
		(SELECT json_group_object(question_id, json(value_json)) FROM (SELECT question_id, value_json FROM answer_corrections c
			WHERE c.submission_id = s.submission_id AND c.question_id IN ('korean_name', 'english_name') ORDER BY c.correction_id)) AS name_fixes,
		EXISTS (SELECT 1 FROM withdrawals w WHERE w.submission_id = s.submission_id) AS withdrawn,
		(SELECT p.reference FROM submission_links l JOIN submissions p ON p.submission_id = l.primary_id
			WHERE l.duplicate_id = s.submission_id AND l.unlinked_at IS NULL) AS merged_into,
		(SELECT source FROM intake_records i WHERE i.submission_id = s.submission_id) AS intake
		FROM submissions s WHERE s.season = ?1 AND (?2 IS NULL OR s.form_code = ?2) ORDER BY s.submitted_at DESC, s.reference`).bind(season, form).all()).results;
	return rows.map((r) => ({
		id: r.submission_id,
		reference: r.reference,
		form: r.form_code,
		version: r.version,
		submittedAt: r.submitted_at,
		tracks: r.tracks ? r.tracks.split(",") : [],
		name: nameOf({ ...JSON.parse(r.answers_general), ...JSON.parse(r.name_fixes ?? "{}") }), // the latest corrected name counts
		withdrawn: r.withdrawn === 1,
		mergedInto: r.merged_into ?? null,
		intake: r.intake ?? null,
	}));
}

/**
 * One application as this person may read it, with the definition of the version it
 * was submitted on (only the questions they may read). null when there is no such
 * application in this semester.
 */
export async function readApplication(db, season, id, actor) {
	if (!ID_RE.test(id ?? "")) return null;
	const row = await db.prepare(`SELECT s.*, v.definition_json,
		(SELECT group_concat(track) FROM (SELECT track FROM selection_tracks t WHERE t.submission_id = s.submission_id ORDER BY track)) AS tracks
		FROM submissions s JOIN form_versions v ON v.season = s.season AND v.form_code = s.form_code AND v.version = s.version
		WHERE s.submission_id = ?1 AND s.season = ?2`).bind(id, season).first();
	if (!row) return null;
	const tracks = row.tracks ? row.tracks.split(",") : [];
	const perms = permissionsOf(actor);
	const allowed = new Set();
	if (perms.answers) allowed.add(ACCESS.GENERAL);
	if (perms.academic) allowed.add(ACCESS.ACADEMIC);
	if (perms.opinions) allowed.add(ACCESS.RETURNING_OPINION);
	if (canReadContacts(actor, id, tracks)) allowed.add(ACCESS.CONTACT);
	// Admin-3: the latest corrections, only for questions this person may read (originals and history with them).
	const { answers, corrections } = await correctedAnswers(db, row, allowed);
	const def = JSON.parse(row.definition_json);
	const questions = def.questions.filter((q) => allowed.has(q.access));
	const lists = new Set(questions.flatMap((q) => [q.options, q.phases?.before?.options, q.phases?.after?.options]).filter(Boolean));
	const options = Object.fromEntries(Object.entries(def.options ?? {}).filter(([name]) => lists.has(name)));
	return {
		id: row.submission_id,
		reference: row.reference,
		form: row.form_code,
		version: row.version,
		submittedAt: row.submitted_at,
		openFieldPhase: row.open_field_phase,
		tracks,
		parts: [...allowed],
		definition: { ...def, options, questions },
		answers,
		corrections,
		state: await stateFor(db, actor, season, id, new Set(questions.map((q) => q.id))),
	};
}

/** The application's intake/withdrawal/link facts, with not-collected questions cut to those this reader sees. */
async function stateFor(db, actor, season, id, visible) {
	const state = await applicationState(db, { actor, season, submissionId: id });
	if (state.intake?.notCollected) state.intake.notCollected = state.intake.notCollected.filter((q) => visible.has(q));
	return state;
}

/** Delete one application of this semester (president only — checked by the caller). */
export async function removeApplication(db, season, id, signedIn = null) {
	if (!ID_RE.test(id ?? "")) return "invalid";
	const row = await db.prepare(`SELECT
		EXISTS (SELECT 1 FROM submissions WHERE submission_id = ?1 AND season = ?2) AS here,
		EXISTS (SELECT 1 FROM submissions WHERE submission_id = ?1) AS live,
		EXISTS (SELECT 1 FROM application_deletions WHERE submission_id = ?1) AS done`).bind(id, season).first();
	if (row.live && !row.here) return "not_found"; // another semester's application
	return deleteSubmission(db, id, { signedIn });
}
