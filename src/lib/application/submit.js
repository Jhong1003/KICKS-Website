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
import { definitionAvailability, validateWithDefinition } from "./validate.js";
import { KEY_MAX, TOKEN_MAX, MAX_QUESTIONS, TEAM_CODES, FORM_TRACK, formTracks } from "./definition.js";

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
		if (!["player", ...TEAM_CODES].includes(track) || !["scheduled", "open", "closed"].includes(status)) throw new Error("window");
		statements.push(db.prepare("UPDATE recruitment_windows SET status = ?3 WHERE season = ?1 AND track = ?2").bind(season, track, status));
	}
	if (!statements.length) throw new Error("nothing to change");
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

function saveStatements(db, row, tracks, formTrackList) {
	const marks = formTrackList.map((_, i) => `?${i + 14}`).join(", ");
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
				row.answers.general, row.answers.contact, row.answers.academic, row.answers.opinion, row.keyHash, ...formTrackList),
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
			await db.batch(saveStatements(db, row, tracks, formTracks(body.form)));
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

function deletionStatements(db, id) {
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
		db.prepare("UPDATE submission_requests SET state = 'gone', payload_hash = NULL, submission_id = NULL WHERE submission_id = ?1").bind(id),
		db.prepare("DELETE FROM submissions WHERE submission_id = ?1").bind(id),
	];
}

/**
 * Deletes one application and everything tied to it, in one batch: its id goes into
 * application_deletions (the id only), the pending receipt e-mail, the tracks and its
 * evaluations, contact and selection records (0003) go,
 * its request key turns "gone" (no fingerprint, no link), and the row itself goes.
 * Server function only (no route); who may call it is the Admin page's job.
 * Returns "deleted" | "no_change" (already deleted) | "not_found" | "invalid".
 */
export async function deleteSubmission(db, submissionId) {
	if (!ID_RE.test(submissionId ?? "")) return "invalid";
	const row = await db.prepare(`SELECT EXISTS (SELECT 1 FROM submissions WHERE submission_id = ?1) AS live,
		EXISTS (SELECT 1 FROM application_deletions WHERE submission_id = ?1) AS done`).bind(submissionId).first();
	if (!row.live && !row.done) return "not_found";
	await db.batch(deletionStatements(db, submissionId));
	return row.live ? "deleted" : "no_change";
}

/** Every deleted application id, sorted: the list to keep outside the database. */
export async function exportDeletions(db) {
	return (await db.prepare("SELECT submission_id FROM application_deletions ORDER BY submission_id").all()).results.map((r) => r.submission_id);
}

/**
 * Applies a kept deletion list again, e.g. after restoring an older copy of the
 * database: the same steps as deleteSubmission for every id, whether or not the row
 * is there. Running it twice changes nothing more.
 */
export async function reapplyDeletions(db, ids) {
	if (!Array.isArray(ids) || !ids.every((id) => ID_RE.test(id))) throw new Error("ids");
	for (let i = 0; i < ids.length; i += 20) {
		await db.batch(ids.slice(i, i + 20).flatMap((id) => deletionStatements(db, id)));
	}
	return { applied: ids.length };
}
