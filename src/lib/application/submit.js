// Taking an application: the checks, the request key, and saving it in one batch.
// Also the recruiting switches (rev) and deleting an application. Database side only;
// the HTTP side is functions/api/recruit.js. Local only for now (Application B-1).
//
// A submission, in order (all reads before the one write):
//   1. shape: known fields only, a random request key (16+ bytes, base64url), a token;
//   2. the request key: if it was used before, the first answer comes back — the same
//      receipt for the same content, 409 for other content, 410 if its application
//      was deleted — whatever the switches say now, and without Turnstile again;
//   3. the form: open (not paused, its track or one of its teams open), and the
//      version and settings rev the page was showing are still the current ones;
//   4. the answers, checked against that stored version (validateWithDefinition);
//   5. Turnstile, through the verifier the caller passes in (never built in here);
//   6. one batch: the application row is inserted only if 3. still holds and the key
//      and reference are unused; the key row, the tracks and the receipt e-mail row
//      only if that insert happened;
//   7. read back: only an application row that is really there is a success.
// Same answer shape for a new submission and a resend: { ok: true, reference }.
//
// Fingerprint (B-F01): what the key is compared on. Object keys are put in order
// and nothing else is touched — no trimming, no Unicode normalising, no reordering or
// de-duplicating of lists, null kept as null — so two requests count as the same only
// if they are the same JSON. A resend is the same body sent again; anything else with
// the same key is a conflict. The answers kept are normalised separately (validate.js).
import { ACCESS } from "./forms.js";
import { usableH } from "../members/writes.js";
import { normalizeEmail } from "../members/authz.js";
import { definitionAvailability, validateWithDefinition } from "./validate.js";
import { KEY_MAX, TOKEN_MAX, MAX_QUESTIONS, TEAM_CODES, FORM_TRACK } from "./definition.js";
import { WINDOWS, formWindows } from "./windows.js";

export const KEY_RE = new RegExp(`^[A-Za-z0-9_-]{22,${KEY_MAX}}$`);
const SEASON_RE = /^(SP|FA)\d\d$/; // recruiting semesters: spring and fall only
const ID_RE = /^[0-9a-f]{32}$/;
const TOP_KEYS = ["idempotencyKey", "season", "form", "version", "rev", "answers", "turnstileToken"];
const FP_PREFIX = "kicks-recruit-fp-v1\n";
const REFERENCE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // Crockford base32: no I, L, O, U
const BUCKET = { [ACCESS.GENERAL]: "general", [ACCESS.CONTACT]: "contact", [ACCESS.ACADEMIC]: "academic", [ACCESS.RETURNING_OPINION]: "opinion" };

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

export async function sha256hex(text) {
	return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));
}

/** JSON with every object's keys in order; arrays and values exactly as given. */
export function canonicalJson(value) {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (isPlainObject(value)) return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
	return JSON.stringify(value);
}

/** The request's fingerprint: season, form, version, rev and answers, nothing else. */
export function fingerprint(body) {
	const { season, form, version, rev, answers } = body;
	return sha256hex(FP_PREFIX + canonicalJson({ season, form, version, rev, answers }));
}

/**
 * Siteverify's own idempotency key (B-F03), separate from the request key: tied to
 * the request key and to this token, so a new token is always checked afresh.
 */
export async function siteverifyKey(keyHash, token) {
	const h = await sha256hex(`${keyHash}:${await sha256hex(token)}`);
	const v = ((parseInt(h[16], 16) & 3) | 8).toString(16);
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${v}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function makeReference(season, random) {
	const chars = [...random(8)].map((b) => REFERENCE_ALPHABET[b & 31]).join("");
	return `${season}-${chars.slice(0, 4)}-${chars.slice(4)}`;
}

const okAnswerValue = (v, depth) => {
	if (v === null || typeof v === "string" || typeof v === "boolean") return true;
	if (typeof v === "number") return Number.isFinite(v);
	if (Array.isArray(v)) return depth > 0 && v.length <= 50 && v.every((x) => typeof x === "string");
	if (isPlainObject(v)) return depth > 0 && Object.keys(v).length <= 10 && Object.values(v).every((x) => okAnswerValue(x, depth - 1));
	return false;
};

/** null when the body has the right shape, otherwise a short reason (never shown with input). */
export function shapeProblem(body) {
	if (!isPlainObject(body)) return "body";
	if (Object.keys(body).some((k) => !TOP_KEYS.includes(k))) return "field";
	if (typeof body.idempotencyKey !== "string" || !KEY_RE.test(body.idempotencyKey)) return "key";
	if (typeof body.season !== "string" || !SEASON_RE.test(body.season)) return "season";
	if (typeof body.form !== "string" || !FORM_TRACK[body.form]) return "form";
	for (const k of ["version", "rev"]) if (!Number.isInteger(body[k]) || body[k] < 1 || body[k] > 999999999) return k;
	if (!isPlainObject(body.answers) || Object.keys(body.answers).length > MAX_QUESTIONS) return "answers";
	if (!Object.values(body.answers).every((v) => okAnswerValue(v, 2))) return "answers";
	if (typeof body.turnstileToken !== "string" || !body.turnstileToken || body.turnstileToken.length > TOKEN_MAX) return "token";
	return null;
}

// ---- Reading the switches ----

const SNAPSHOT_SQL = `SELECT s.rev, s.paused, s.open_field_phase,
	(SELECT json_group_object(track, status) FROM recruitment_windows w WHERE w.season = s.season) AS windows,
	a.version, v.definition_json
	FROM recruitment_settings s
	LEFT JOIN form_active a ON a.season = s.season AND a.form_code = ?2
	LEFT JOIN form_versions v ON v.season = a.season AND v.form_code = a.form_code AND v.version = a.version
	WHERE s.season = ?1`;

/** Settings, windows and the active version of one form, read in one statement (one point in time). */
export const readSnapshot = (db, season, form) => db.prepare(SNAPSHOT_SQL).bind(season, form).first();

export function statusOf(snap) {
	return { paused: snap.paused === 1, ...JSON.parse(snap.windows ?? "{}") };
}

/** What the applicant page needs to show one form: GET /api/recruit/form. */
export async function getForm(db, season, form) {
	if (!SEASON_RE.test(season ?? "") || !FORM_TRACK[form]) return { status: 404, body: { ok: false, code: "not_found" } };
	const snap = await readSnapshot(db, season, form);
	if (!snap?.definition_json) return { status: 404, body: { ok: false, code: "not_found" } };
	const definition = JSON.parse(snap.definition_json);
	const status = statusOf(snap);
	const body = { ok: true, season, form, version: snap.version, rev: snap.rev, availability: definitionAvailability(definition, status), openFieldPhase: snap.open_field_phase, definition };
	if (definition.track === "manager") body.teams = Object.fromEntries(TEAM_CODES.map((t) => [t, status[t]]));
	return { status: 200, body };
}

/**
 * Changes the recruiting switches in one batch and raises the rev (the Admin page's
 * job later; used by the tests now). changes: { paused?, openFieldPhase?, windows? }.
 */
export async function updateRecruitment(db, season, changes) {
	const statements = [];
	if (changes.paused !== undefined) {
		if (typeof changes.paused !== "boolean") throw new Error("paused");
		statements.push(db.prepare("UPDATE recruitment_settings SET paused = ?2 WHERE season = ?1").bind(season, changes.paused ? 1 : 0));
	}
	if (changes.openFieldPhase !== undefined) {
		if (!["before", "after"].includes(changes.openFieldPhase)) throw new Error("openFieldPhase");
		statements.push(db.prepare("UPDATE recruitment_settings SET open_field_phase = ?2 WHERE season = ?1").bind(season, changes.openFieldPhase));
	}
	for (const [track, status] of Object.entries(changes.windows ?? {})) {
		if (!WINDOWS.includes(track) || !["scheduled", "open", "closed"].includes(status)) throw new Error("window");
		statements.push(db.prepare("UPDATE recruitment_windows SET status = ?3 WHERE season = ?1 AND track = ?2").bind(season, track, status));
	}
	if (!statements.length) throw new Error("nothing to change");
	for (const track of Object.keys(changes.windows ?? {})) {
		if (!(await db.prepare("SELECT 1 AS ok FROM recruitment_windows WHERE season = ?1 AND track = ?2").bind(season, track).first())) throw new Error("window");
	}
	statements.push(db.prepare("UPDATE recruitment_settings SET rev = rev + 1 WHERE season = ?1").bind(season));
	await db.batch(statements);
	return (await db.prepare("SELECT rev FROM recruitment_settings WHERE season = ?1").bind(season).first())?.rev ?? null;
}

// ---- Submitting ----

const KEY_SQL = `SELECT r.state, r.payload_hash, s.reference FROM submission_requests r
	LEFT JOIN submissions s ON s.submission_id = r.submission_id WHERE r.key_hash = ?1`;

const answer = (status, body, outcome) => ({ status, body, outcome });
const CLOSED = () => answer(403, { ok: false, code: "form_closed" }, "form_closed");
const CHANGED = () => answer(409, { ok: false, code: "settings_changed" }, "settings_changed");
const UNAVAILABLE = (outcome) => answer(503, { ok: false, code: "unavailable" }, outcome);

/** The answer an already-used key gets, or null for a key never used. */
function keyAnswer(row, fp) {
	if (!row) return null;
	if (row.state === "gone") return answer(410, { ok: false, code: "gone" }, "gone");
	if (row.payload_hash === fp && row.reference) return answer(200, { ok: true, reference: row.reference }, "resent");
	return answer(409, { ok: false, code: "key_conflict" }, "key_conflict");
}

function saveStatements(db, row, tracks, windows) {
	const marks = windows.map((_, i) => `?${i + 14}`).join(", ");
	const exists = "EXISTS (SELECT 1 FROM submissions WHERE submission_id = ?1)";
	return [
		db.prepare(`INSERT INTO submissions (submission_id, reference, season, form_code, version, rev, open_field_phase, submitted_at,
			answers_general, answers_contact, answers_academic, answers_opinion)
			SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12
			WHERE (SELECT rev FROM recruitment_settings WHERE season = ?3) = ?6
			AND (SELECT paused FROM recruitment_settings WHERE season = ?3) = 0
			AND (SELECT version FROM form_active WHERE season = ?3 AND form_code = ?4) = ?5
			AND EXISTS (SELECT 1 FROM recruitment_windows WHERE season = ?3 AND status = 'open' AND track IN (${marks}))
			AND NOT EXISTS (SELECT 1 FROM submission_requests WHERE key_hash = ?13)
			AND NOT EXISTS (SELECT 1 FROM submissions WHERE reference = ?2)
			AND NOT EXISTS (SELECT 1 FROM application_deletions WHERE submission_id = ?1)`)
			.bind(row.submissionId, row.reference, row.season, row.form, row.version, row.rev, row.phase, row.at,
				row.answers.general, row.answers.contact, row.answers.academic, row.answers.opinion, row.keyHash, ...windows),
		db.prepare(`INSERT INTO submission_requests (key_hash, state, payload_hash, submission_id) SELECT ?2, 'done', ?3, ?1 WHERE ${exists}`)
			.bind(row.submissionId, row.keyHash, row.fp),
		...tracks.map((track) => db.prepare(`INSERT INTO selection_tracks (submission_id, track) SELECT ?1, ?2 WHERE ${exists}`).bind(row.submissionId, track)),
		db.prepare(`INSERT INTO email_outbox (outbox_id, submission_id, kind) SELECT ?2, ?1, 'receipt' WHERE ${exists}`).bind(row.submissionId, row.outboxId),
	];
}

/**
 * POST /api/recruit/submit, after the HTTP checks. deps.verifyTurnstile(token,
 * { idempotencyKey }) → { ok: true } | { ok: false, code: "duplicate" | "invalid" |
 * "unavailable" } is required: without it nothing is accepted. Returns
 * { status, body, outcome } — `outcome` is for logs and tests, never sent.
 */
export async function submitApplication(db, body, deps = {}) {
	const random = deps.random ?? randomBytes;
	const now = deps.now ?? (() => new Date().toISOString());
	if (typeof deps.verifyTurnstile !== "function") return UNAVAILABLE("no_verifier");
	if (shapeProblem(body)) return answer(400, { ok: false, code: "bad_request" }, "bad_request");

	const keyHash = await sha256hex(body.idempotencyKey);
	const fp = await fingerprint(body);
	const lookup = async () => keyAnswer(await db.prepare(KEY_SQL).bind(keyHash).first(), fp);
	const earlier = await lookup();
	if (earlier) return earlier;

	const snap = await readSnapshot(db, body.season, body.form);
	if (!snap?.definition_json) return CLOSED();
	const def = JSON.parse(snap.definition_json);
	const status = statusOf(snap);
	if (definitionAvailability(def, status) !== "open") return CLOSED();
	if (body.version !== snap.version || body.rev !== snap.rev) return CHANGED();

	const checked = validateWithDefinition(def, body.answers, { season: body.season, phase: snap.open_field_phase, status });
	if (!checked.ok) return answer(422, { ok: false, code: "invalid", errors: checked.errors.map(({ id, code, max }) => (max === undefined ? { id, code } : { id, code, max })) }, "invalid");
	const answers = checked.data.answers;
	const tracks = def.track === "player" ? ["player"] : TEAM_CODES.filter((t) => answers.preferred_teams?.choices?.includes(t));
	if (!tracks.length) return answer(500, { ok: false, code: "unavailable" }, "definition_invalid"); // D6 makes this impossible

	let verdict;
	try {
		verdict = await deps.verifyTurnstile(body.turnstileToken, { idempotencyKey: await siteverifyKey(keyHash, body.turnstileToken) });
	} catch {
		verdict = { ok: false, code: "unavailable" };
	}
	if (verdict?.ok !== true) {
		if (verdict?.code === "duplicate") {
			const again = await lookup(); // the same token already used: maybe by this very application
			if (again) return again;
		}
		if (verdict?.code === "unavailable") return UNAVAILABLE("turnstile_unavailable");
		return answer(403, { ok: false, code: "turnstile_failed" }, "turnstile_failed");
	}

	const split = { general: {}, contact: {}, academic: {}, opinion: {} };
	for (const [id, value] of Object.entries(answers)) split[BUCKET[def.questions.find((q) => q.id === id).access]][id] = value;
	const row = {
		season: body.season, form: body.form, version: body.version, rev: body.rev, keyHash, fp,
		phase: checked.data.openFieldPhase ?? null, at: now(),
		answers: Object.fromEntries(Object.entries(split).map(([k, v]) => [k, JSON.stringify(v)])),
	};
	const tries = deps.referenceTries ?? 3;
	for (let attempt = 0; attempt < tries; attempt++) {
		row.submissionId = hex(random(16));
		row.outboxId = hex(random(16));
		row.reference = makeReference(body.season, random);
		let threw = false;
		try {
			await db.batch(saveStatements(db, row, tracks, formWindows(body.form)));
		} catch {
			threw = true; // failed, or committed and the answer was lost: the read below tells which
		}
		try {
			const mine = await db.prepare("SELECT reference FROM submissions WHERE submission_id = ?1").bind(row.submissionId).first();
			if (mine) return answer(200, { ok: true, reference: mine.reference }, threw ? "saved_after_error" : "saved");
			const other = await lookup();
			if (other) return other;
			const current = await readSnapshot(db, body.season, body.form);
			if (!current || current.rev !== body.rev || current.version !== body.version) return CHANGED();
			if (definitionAvailability(def, statusOf(current)) !== "open") return CLOSED();
			const taken = await db.prepare("SELECT 1 AS taken FROM submissions WHERE reference = ?1").bind(row.reference).first();
			if (taken && !threw) continue; // reference already used: draw another
			return UNAVAILABLE(threw ? "d1_failed" : "not_saved");
		} catch {
			return UNAVAILABLE("d1_unknown");
		}
	}
	return UNAVAILABLE("reference_exhausted");
}

// ---- Deleting ----

/**
 * Checked again inside a president-only batch (`signedIn` = { memberId, email, roleSeason }):
 * still a usable president of the club's current semester, signed in with an address
 * that is still theirs (not one replaced since the request began), and no recovery
 * needed. `first` goes at the start of the batch: a false condition breaks op_guards'
 * CHECK (ok = 1) and the whole batch is rolled back. `last` empties op_guards again in
 * the same batch. `holds()` reads the same condition, to tell a refused batch from a failure.
 */
/** Thrown by a batch the president guard refused (functions/api/recruit-admin.js): never caught as an ordinary failure. */
export class PresidentLost extends Error {}

export function presidentGuard(db, { memberId, email, roleSeason }) {
	const tag = `pg-${crypto.randomUUID()}`;
	const condition = `${usableH("= ?2", "?3")}
		AND EXISTS (SELECT 1 FROM member_emails WHERE member_id = ?2 AND email = ?4 AND removed_at IS NULL)
		AND NOT EXISTS (SELECT 1 FROM recovery_state WHERE needs_recovery_since IS NOT NULL)`;
	const params = [tag, memberId, roleSeason, normalizeEmail(email ?? "")];
	const holds = async () => !!(await db.prepare(`SELECT 1 AS x WHERE ${condition.replaceAll("?2", "?1").replaceAll("?3", "?2").replaceAll("?4", "?3")}`).bind(memberId, roleSeason, normalizeEmail(email ?? "")).first());
	return {
		first: db.prepare(`INSERT INTO op_guards (op_id, step, ok) SELECT ?1, 'president', CASE WHEN ${condition} THEN 1 ELSE 0 END`).bind(...params),
		last: db.prepare("DELETE FROM op_guards WHERE op_id = ?1").bind(tag),
		// The guard's own CHECK (ok = 1) failing, or the condition false when read again.
		refused: async (e) => /CHECK constraint failed: ok = 1/i.test(String(e?.message ?? "")) || !(await holds()),
		holds,
	};
}

function deletionStatements(db, id, { reapply = false } = {}) {
	return [
		db.prepare("INSERT OR IGNORE INTO application_deletions (submission_id) VALUES (?1)").bind(id),
		db.prepare("DELETE FROM email_outbox WHERE submission_id = ?1").bind(id),
		db.prepare("DELETE FROM selection_tracks WHERE submission_id = ?1").bind(id),
		// Admin-2 records (0003) go with their application, in the same batch.
		db.prepare("DELETE FROM evaluation_scores WHERE evaluation_id IN (SELECT evaluation_id FROM evaluations WHERE submission_id = ?1)").bind(id),
		db.prepare("DELETE FROM evaluation_corrections WHERE evaluation_id IN (SELECT evaluation_id FROM evaluations WHERE submission_id = ?1)").bind(id),
		db.prepare("DELETE FROM evaluations WHERE submission_id = ?1").bind(id),
		db.prepare("DELETE FROM contact_log WHERE submission_id = ?1").bind(id),
		db.prepare("DELETE FROM selection_records WHERE submission_id = ?1").bind(id),
		// Admin-3 records (0004). A live duplicate link pointing at this application stops a
		// normal delete (trigger submissions_keep_linked_primary: undo the link first, so no
		// duplicate wakes up unseen); re-applying a kept deletion after a restore removes those
		// links too, as the live database had already done.
		db.prepare("DELETE FROM intake_records WHERE submission_id = ?1").bind(id),
		db.prepare("DELETE FROM answer_corrections WHERE submission_id = ?1").bind(id),
		db.prepare("DELETE FROM withdrawals WHERE submission_id = ?1").bind(id),
		db.prepare("DELETE FROM join_invites WHERE submission_id = ?1").bind(id), // 0025: its one-time join link
		reapply
			? db.prepare("DELETE FROM submission_links WHERE duplicate_id = ?1 OR primary_id = ?1").bind(id)
			: db.prepare("DELETE FROM submission_links WHERE duplicate_id = ?1 OR (primary_id = ?1 AND unlinked_at IS NOT NULL)").bind(id),
		// Its tasks (evaluator, contact, withdrawal with scope 'app:<id>'), live or taken
		// back: a link between a staff member and an application that no longer exists.
		db.prepare("DELETE FROM assignments WHERE scope = 'app:' || ?1").bind(id),
		db.prepare("UPDATE submission_requests SET state = 'gone', payload_hash = NULL, submission_id = NULL WHERE submission_id = ?1").bind(id),
		db.prepare("DELETE FROM submissions WHERE submission_id = ?1").bind(id),
	];
}

/**
 * Deletes one application and everything tied to it, in one batch: its id goes into
 * application_deletions (the id only), the pending receipt e-mail, the tracks and its
 * evaluations, contact and selection records (0003), its intake record, corrections,
 * withdrawal and duplicate links (0004) and its 'app:<id>' tasks go,
 * its request key turns "gone" (no fingerprint, no link), and the row itself goes.
 * Who may call it is the Admin page's job; the admin route passes `signedIn`, so the
 * president, their signed-in address and "no recovery" are checked again in the batch.
 * Returns "deleted" | "no_change" (already deleted) | "not_found" | "invalid" |
 * "has_duplicates" (live duplicates point at it: nothing was deleted).
 */
export async function deleteSubmission(db, submissionId, { signedIn = null, due = null } = {}) {
	if (!ID_RE.test(submissionId ?? "")) return "invalid";
	const row = await db.prepare(`SELECT EXISTS (SELECT 1 FROM submissions WHERE submission_id = ?1) AS live,
		EXISTS (SELECT 1 FROM application_deletions WHERE submission_id = ?1) AS done`).bind(submissionId).first();
	if (!row.live && !row.done) return "not_found";
	// From the retention list (intake.js retentionDelete) only while still live: a kept deletion
	// answers no_change there, never a second run.
	if (due && !row.live) return "no_change";
	const guard = signedIn ? presidentGuard(db, signedIn) : null;
	// `due`: one more check inside the batch (retentionGuard in intake.js): the application is
	// still past its retention date as the list showed it. False = nothing removed, "stale".
	const checks = [guard, due].filter(Boolean);
	try {
		await db.batch([...checks.map((c) => c.first), ...deletionStatements(db, submissionId), ...checks.map((c) => c.last)]);
	} catch (e) {
		if (guard && await guard.refused(e)) return "stale";
		if (due && await due.refused(e)) return "stale";
		const linked = await db.prepare("SELECT 1 AS x FROM submission_links WHERE primary_id = ?1 AND unlinked_at IS NULL").bind(submissionId).first();
		if (linked) return "has_duplicates";
		throw e;
	}
	return row.live ? "deleted" : "no_change";
}

/** Every deleted application id, sorted: the list to keep outside the database. */
export async function exportDeletions(db) {
	return (await db.prepare("SELECT submission_id FROM application_deletions ORDER BY submission_id").all()).results.map((r) => r.submission_id);
}

/** The statements reapplyDeletions runs for one kept id (also rendered as SQL by src/lib/members/restore.js). */
export const deletionReapplyStatements = (db, id) => deletionStatements(db, id, { reapply: true });

/**
 * Applies a kept deletion list again, e.g. after restoring an older copy of the
 * database: the same steps as deleteSubmission for every id, whether or not the row
 * is there. Running it twice changes nothing more.
 */
export async function reapplyDeletions(db, ids) {
	if (!Array.isArray(ids) || !ids.every((id) => ID_RE.test(id))) throw new Error("ids");
	for (let i = 0; i < ids.length; i += 20) {
		await db.batch(ids.slice(i, i + 20).flatMap((id) => deletionReapplyStatements(db, id)));
	}
	return { applied: ids.length };
}

// ---- Applications entered by staff (Admin-3) ----
//
// An approved exception (R05) or a response moved over from the backup Google Form (R06),
// entered by H/V or a person with an intake task (checked by the caller). The general
// switches are not touched and not consulted: a staff entry is taken while a form is
// closed or paused; the version the screen showed must still be the active one. The same
// request key rules as a submission (same key + same content = the same receipt; other
// content 409; deleted 410), the same tracks and pending receipt row, and one batch with
// the intake record. A backup response id is taken once per semester. Nothing is guessed:
// questions the backup form did not collect are listed as such and left empty; the
// applicant's own sending time and the form's label are kept only when known.

const INTAKE_KEYS = ["idempotencyKey", "season", "form", "version", "answers", "source", "reason", "applicantConfirmed",
	"sourceResponseId", "sourceSubmittedAt", "sourceFormLabel", "notCollected"];
const INTAKE_FP_PREFIX = "kicks-intake-fp-v1\n";
const NEVER_NOT_COLLECTED = new Set(["korean_name", "english_name", "email", "preferred_teams"]);
const PRINTABLE = /^[\x20-\x7e]+$/;
const isShortText = (v, max) => typeof v === "string" && v.trim().length > 0 && [...v].length <= max;

/** null when an intake body has the right shape, otherwise a short reason. */
export function intakeShapeProblem(body) {
	if (!isPlainObject(body)) return "body";
	if (Object.keys(body).some((k) => !INTAKE_KEYS.includes(k))) return "field";
	if (typeof body.idempotencyKey !== "string" || !KEY_RE.test(body.idempotencyKey)) return "key";
	if (typeof body.season !== "string" || !SEASON_RE.test(body.season)) return "season";
	if (typeof body.form !== "string" || !FORM_TRACK[body.form]) return "form";
	if (!Number.isInteger(body.version) || body.version < 1) return "version";
	if (!isPlainObject(body.answers) || Object.keys(body.answers).length > MAX_QUESTIONS || !Object.values(body.answers).every((v) => okAnswerValue(v, 2))) return "answers";
	if (!["exception", "backup_form"].includes(body.source)) return "source";
	if (!isShortText(body.reason, 500)) return "reason";
	if (typeof body.applicantConfirmed !== "boolean") return "confirmed";
	const backup = body.source === "backup_form";
	if (backup) {
		if (typeof body.sourceResponseId !== "string" || body.sourceResponseId.length > 200 || !PRINTABLE.test(body.sourceResponseId)) return "response_id";
		if (body.sourceSubmittedAt != null && (typeof body.sourceSubmittedAt !== "string" || Number.isNaN(Date.parse(body.sourceSubmittedAt)) || body.sourceSubmittedAt.length > 40)) return "submitted_at";
		if (body.sourceFormLabel != null && !isShortText(body.sourceFormLabel, 100)) return "form_label";
		if (body.notCollected != null && (!Array.isArray(body.notCollected) || body.notCollected.length > MAX_QUESTIONS || !body.notCollected.every((q) => typeof q === "string" && q.length <= 48))) return "not_collected";
	} else if (body.sourceResponseId != null || body.sourceSubmittedAt != null || body.sourceFormLabel != null || (body.notCollected != null && body.notCollected.length)) {
		return "backup_fields";
	}
	return null;
}

/**
 * Save an application entered by staff. deps.actor (member id) is recorded as the person
 * who entered it (and confirmed it, when applicantConfirmed). Returns { status, body,
 * outcome } like submitApplication; body may carry { reference }.
 */
export async function submitStaffApplication(db, body, deps = {}) {
	const random = deps.random ?? randomBytes;
	const now = deps.now ?? (() => new Date().toISOString());
	const by = deps.actor;
	if (typeof by !== "string" || !by) return UNAVAILABLE("no_actor");
	const problem = intakeShapeProblem(body);
	if (problem) return answer(400, { ok: false, code: "bad_request", field: problem }, "bad_request");
	const backup = body.source === "backup_form";

	// Checked before a resend's earlier receipt is handed back too: someone whose intake task
	// no longer covers these tracks gets no reference. (Checked again below on the stored
	// definition's own tracks.)
	if (deps.mayEnter) {
		const asked = FORM_TRACK[body.form] === "player" ? ["player"] : TEAM_CODES.filter((t) => Array.isArray(body.answers?.preferred_teams?.choices) && body.answers.preferred_teams.choices.includes(t));
		if (!deps.mayEnter(asked)) return answer(403, { ok: false, code: "no_permission" }, "no_permission");
	}
	const keyHash = await sha256hex(body.idempotencyKey);
	const { idempotencyKey, ...rest } = body;
	const fp = await sha256hex(INTAKE_FP_PREFIX + canonicalJson(rest));
	const lookup = async () => keyAnswer(await db.prepare(KEY_SQL).bind(keyHash).first(), fp);
	const earlier = await lookup();
	if (earlier) return earlier;

	const snap = await readSnapshot(db, body.season, body.form);
	if (!snap?.definition_json) return answer(404, { ok: false, code: "not_found" }, "not_found");
	if (body.version !== snap.version) return CHANGED();
	const def = JSON.parse(snap.definition_json);

	// Questions the backup form did not collect: known ids, never name/e-mail/teams, and no answer given.
	const notCollected = backup ? [...new Set(body.notCollected ?? [])] : [];
	const ids = new Set(def.questions.map((q) => q.id));
	if (notCollected.some((q) => !ids.has(q) || NEVER_NOT_COLLECTED.has(q) || body.answers[q] !== undefined)) {
		return answer(422, { ok: false, code: "invalid", errors: [{ id: null, code: "not_collected_invalid" }] }, "invalid");
	}
	// Left out of the check altogether: some types (graduation term) are always answered on the live form.
	const checkDef = notCollected.length ? { ...def, questions: def.questions.filter((q) => !notCollected.includes(q.id)) } : def;
	const status = statusOf(snap);
	const checked = validateWithDefinition(checkDef, body.answers, { season: body.season, phase: snap.open_field_phase, status });
	if (!checked.ok) return answer(422, { ok: false, code: "invalid", errors: checked.errors.map(({ id, code, max }) => (max === undefined ? { id, code } : { id, code, max })) }, "invalid");
	const answers = checked.data.answers;
	const tracks = def.track === "player" ? ["player"] : TEAM_CODES.filter((t) => answers.preferred_teams?.choices?.includes(t));
	if (!tracks.length) return answer(500, { ok: false, code: "unavailable" }, "definition_invalid");
	if (deps.mayEnter && !deps.mayEnter(tracks)) return answer(403, { ok: false, code: "no_permission" }, "no_permission");

	const split = { general: {}, contact: {}, academic: {}, opinion: {} };
	for (const [id, value] of Object.entries(answers)) split[BUCKET[def.questions.find((q) => q.id === id).access]][id] = value;
	const at = now();
	const row = {
		season: body.season, form: body.form, version: body.version, rev: snap.rev, keyHash, fp,
		phase: checked.data.openFieldPhase ?? null, at,
		answers: Object.fromEntries(Object.entries(split).map(([k, v]) => [k, JSON.stringify(v)])),
	};
	const intake = [body.source, body.reason.trim(), at, by, body.applicantConfirmed ? at : null, body.applicantConfirmed ? by : null,
		backup ? body.sourceResponseId : null, backup ? body.sourceSubmittedAt ?? null : null, backup ? body.sourceFormLabel?.trim() ?? null : null,
		JSON.stringify(notCollected)];
	for (let attempt = 0; attempt < (deps.referenceTries ?? 3); attempt++) {
		row.submissionId = hex(random(16));
		row.outboxId = hex(random(16));
		row.reference = makeReference(body.season, random);
		const exists = "EXISTS (SELECT 1 FROM submissions WHERE submission_id = ?1)";
		let threw = false;
		try {
			await db.batch([
				db.prepare(`INSERT INTO submissions (submission_id, reference, season, form_code, version, rev, open_field_phase, submitted_at,
					answers_general, answers_contact, answers_academic, answers_opinion)
					SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12
					WHERE (SELECT version FROM form_active WHERE season = ?3 AND form_code = ?4) = ?5
					AND NOT EXISTS (SELECT 1 FROM submissions WHERE reference = ?2)
					AND NOT EXISTS (SELECT 1 FROM application_deletions WHERE submission_id = ?1)`)
					.bind(row.submissionId, row.reference, row.season, row.form, row.version, row.rev, row.phase, row.at,
						row.answers.general, row.answers.contact, row.answers.academic, row.answers.opinion),
				db.prepare(`INSERT INTO submission_requests (key_hash, state, payload_hash, submission_id) SELECT ?2, 'done', ?3, ?1 WHERE ${exists}`)
					.bind(row.submissionId, keyHash, fp),
				...tracks.map((track) => db.prepare(`INSERT INTO selection_tracks (submission_id, track) SELECT ?1, ?2 WHERE ${exists}`).bind(row.submissionId, track)),
				db.prepare(`INSERT INTO email_outbox (outbox_id, submission_id, kind) SELECT ?2, ?1, 'receipt' WHERE ${exists}`).bind(row.submissionId, row.outboxId),
				db.prepare(`INSERT INTO intake_records (submission_id, season, source, reason, entered_at, entered_by, confirmed_at, confirmed_by,
					source_response_id, source_submitted_at, source_form_label, not_collected_json)
					SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12 WHERE ${exists}`)
					.bind(row.submissionId, row.season, ...intake),
			]);
		} catch (e) {
			if (e instanceof PresidentLost) throw e; // no longer the president: refused, never looked up as someone else's save
			threw = true; // the key, the backup response id or the reference was taken meanwhile — or the answer was lost
		}
		const mine = await db.prepare("SELECT reference FROM submissions WHERE submission_id = ?1").bind(row.submissionId).first();
		if (mine) return answer(200, { ok: true, reference: mine.reference }, "saved");
		const other = await lookup();
		if (other) return other;
		if (backup) {
			const imported = await db.prepare(`SELECT s.reference FROM intake_records i JOIN submissions s ON s.submission_id = i.submission_id
				WHERE i.season = ?1 AND i.source_response_id = ?2`).bind(body.season, body.sourceResponseId).first();
			if (imported) return answer(409, { ok: false, code: "already_imported", reference: imported.reference }, "already_imported");
		}
		const current = await readSnapshot(db, body.season, body.form);
		if (!current || current.version !== body.version) return CHANGED();
		if (threw) return UNAVAILABLE("d1_failed");
	}
	return UNAVAILABLE("reference_exhausted");
}
