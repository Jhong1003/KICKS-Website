// Application form definitions as stored data: the initial seed (from forms.js), the
// checks every new version must pass, and putting versions into the database.
//
// A definition is the plain JSON described in validate.js (definitionFromForm). Each
// version is kept for good in form_versions (migrations-members/0002); a submission
// records the version it was checked against, so its answers keep their meaning
// after the form changes. Editing happens later on the admin page (president only,
// while the form is scheduled or closed); this file holds the rules it must follow:
//
//   * name and e-mail questions stay and stay required (operator decision);
//   * manager forms keep preferred_teams: required, never conditional, choices
//     exactly pr / club / match, at least one picked (D6) — every manager
//     application needs at least one selection track;
//   * the special types (korean_name, email, graduation) stay on their own
//     question only; new questions use text, longtext, single or multi (D7);
//   * ids are made by the editor, a deleted id never comes back, an id keeps its
//     type for good (D8; to change a type, delete the question and add a new one);
//   * who may read an answer, and "never scored", stay as decided for the existing
//     questions (POLICY_LOCKS) — changing those is a policy decision, not an edit;
//   * every valid answer set must fit in one request (requestUpperBound).
import { FORM_CODES, ACCESS } from "./forms.js";
import { definitionFromForm, seasonStart } from "./validate.js";
import { WINDOWS, formWindows } from "./windows.js";

/** Largest request body the submit route reads (bytes). */
export const MAX_BODY_BYTES = 32768;
/** Longest request key and Turnstile token the submit route accepts. */
export const KEY_MAX = 64;
export const TOKEN_MAX = 2048;
/** Most questions in one form (and so answers in one request). */
export const MAX_QUESTIONS = 100;
/** Longest answer a definition may allow, in code points. */
export const MAX_CHARS_LIMIT = 2000;

export const QUESTION_TYPES = Object.freeze(["korean_name", "text", "email", "longtext", "single", "multi", "graduation"]);
/** Types a new question may use (D7). */
export const GENERAL_TYPES = Object.freeze(["text", "longtext", "single", "multi"]);
/** Special type → the one question that may carry it (D7). */
export const SPECIAL_TYPES = Object.freeze({ korean_name: "korean_name", email: "email", graduation: "graduation_term" });
/** Never deleted, never optional, never conditional (operator decision). */
export const LOCKED_QUESTIONS = Object.freeze(["korean_name", "english_name", "email"]);
/** Settled policy for the existing questions: who reads the answer, and never scored. */
export const POLICY_LOCKS = Object.freeze({
	email: { access: ACCESS.CONTACT },
	kakao_id: { access: ACCESS.CONTACT },
	major: { access: ACCESS.ACADEMIC },
	academic_level: { access: ACCESS.ACADEMIC },
	graduation_term: { access: ACCESS.ACADEMIC },
	previous_satisfaction: { access: ACCESS.RETURNING_OPINION, noScore: true },
	improvement_feedback: { access: ACCESS.RETURNING_OPINION },
	self_rated_skill: { noScore: true },
	has_camera: { noScore: true },
});
export const TEAM_CODES = Object.freeze(["pr", "club", "match"]);
/** Which kind of selection each form is for (fixed per form). */
export const FORM_TRACK = Object.freeze({ new_player: "player", returning_player: "player", new_manager: "manager", returning_manager: "manager" });

const TEXT_TYPES = new Set(["korean_name", "text", "email", "longtext"]);
const CHOICE_TYPES = new Set(["single", "multi"]);
const ACCESS_VALUES = new Set(Object.values(ACCESS));
const ID_RE = /^[a-z][a-z0-9_]{0,47}$/;
const CODE_RE = /^[a-z0-9_]{1,40}$/;
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isText = (v) => typeof v === "string" && v.trim().length > 0;
const isCount = (v, max) => Number.isInteger(v) && v >= 1 && v <= max;

/** The four initial definitions (version 1), keyed by form code. */
export function seedDefinitions() {
	return Object.fromEntries(FORM_CODES.map((code) => [code, definitionFromForm(code)]));
}

// ---- Size ----

/** One code point that takes the most room in JSON: a control character, sent as \u0001 (6 bytes). */
const WIDE = "\u0001";
const wide = (n) => WIDE.repeat(Math.max(0, n));
const byteLength = (text) => new TextEncoder().encode(text).length;

/** The request envelope around the answers, at its largest. */
function envelope(def, answers) {
	return {
		idempotencyKey: "k".repeat(KEY_MAX),
		season: "SP99",
		form: def.form,
		version: 999999999,
		rev: 999999999,
		answers,
		turnstileToken: "t".repeat(TOKEN_MAX),
	};
}

function optionLists(def, q) {
	if (q.phases && q.openField) return ["before", "after"].map((p) => def.options?.[q.phases[p].options] ?? []);
	return [def.options?.[q.options] ?? []];
}

/**
 * Bytes of the largest request any answers to this definition could need: every
 * question answered (hidden ones too, which a request may still carry), every text at
 * its limit in the widest characters, every choice ticked, and the "Other" text full
 * wherever the list has an "Other". (Text the checks drop anyway — an "Other" text on
 * a list without one — is not counted: it is not part of any application.)
 * validateDefinition refuses a definition whose bound is over MAX_BODY_BYTES, so a
 * valid application always fits.
 */
export function requestUpperBound(def) {
	const answers = {};
	for (const q of def.questions ?? []) {
		if (q.type === "korean_name") answers[q.id] = { notApplicable: false, text: wide(q.maxChars) };
		else if (TEXT_TYPES.has(q.type)) answers[q.id] = wide(q.maxChars);
		else if (q.type === "graduation") answers[q.id] = { term: "summer", year: 9999, undecided: false };
		else if (CHOICE_TYPES.has(q.type)) {
			const options = optionLists(def, q).flat();
			const codes = options.map((o) => o.code);
			const value = q.type === "single" ? { choice: codes.reduce((a, b) => (b.length > a.length ? b : a), "") } : { choices: codes };
			answers[q.id] = options.some((o) => o.other) ? { ...value, otherText: wide(def.otherMax) } : value;
		}
	}
	return byteLength(JSON.stringify(envelope(def, answers)));
}

/**
 * The largest request that is also a valid application (for the size tests): every
 * question shown and answered at its limit in the widest characters that still pass
 * the checks, "Other" chosen and described wherever it exists.
 */
export function maxValidRequest(def, season, phase = "before") {
	const start = seasonStart(season);
	const answers = {};
	const longest = (options) => options.reduce((a, b) => (b.code.length > a.code.length ? b : a), options[0]);
	for (const q of def.questions) {
		const options = q.openField ? def.options[q.phases[phase].options] : def.options?.[q.options] ?? [];
		if (q.type === "korean_name") answers[q.id] = { text: wide(q.maxChars) };
		else if (q.type === "email") answers[q.id] = wide(q.maxChars - 4) + "@" + WIDE + "." + WIDE;
		else if (TEXT_TYPES.has(q.type)) answers[q.id] = wide(q.maxChars);
		else if (q.type === "graduation") answers[q.id] = { term: "summer", year: start.year + 6 };
		else if (q.type === "single") {
			const showsReason = def.questions.find((x) => x.showIf?.question === q.id && !Array.isArray(x.showIf.anyOf));
			const other = options.find((o) => o.other);
			const pick = showsReason ? options.find((o) => showsReason.showIf.anyOf[phase].includes(o.code)) : other ?? longest(options);
			answers[q.id] = pick.other ? { choice: pick.code, otherText: wide(def.otherMax) } : { choice: pick.code };
		} else if (q.type === "multi") {
			const taken = q.notSameAs ? answers[q.notSameAs]?.choice : undefined;
			const choices = options.filter((o) => !o.exclusive && o.code !== taken).map((o) => o.code);
			answers[q.id] = options.some((o) => o.other && choices.includes(o.code)) ? { choices, otherText: wide(def.otherMax) } : { choices };
		}
	}
	return { ...envelope(def, answers), season };
}

// ---- Checks ----

function checkOptions(def, errors) {
	if (!isPlainObject(def.options)) return void errors.push({ code: "options_missing" });
	for (const [name, list] of Object.entries(def.options)) {
		if (!Array.isArray(list) || !list.length) { errors.push({ code: "options_empty", list: name }); continue; }
		const seen = new Set();
		for (const o of list) {
			if (!isPlainObject(o) || !CODE_RE.test(o.code ?? "") || !isText(o.en) || !isText(o.ko)) errors.push({ code: "option_invalid", list: name });
			else if (seen.has(o.code)) errors.push({ code: "option_duplicate", list: name, option: o.code });
			else seen.add(o.code);
			if (isPlainObject(o) && ((o.other !== undefined && typeof o.other !== "boolean") || (o.exclusive !== undefined && typeof o.exclusive !== "boolean"))) {
				errors.push({ code: "option_invalid", list: name });
			}
		}
		if (list.filter((o) => o?.exclusive).length > 1) errors.push({ code: "option_exclusive_many", list: name });
	}
}

function codesOf(def, listName) {
	return (def.options?.[listName] ?? []).map((o) => o.code);
}

function checkQuestion(def, q, index, byId, errors) {
	const id = q.id;
	const bad = (code, extra = {}) => errors.push({ id, code, ...extra });
	if (!QUESTION_TYPES.includes(q.type)) return bad("type_invalid");
	if (typeof q.required !== "boolean") bad("required_invalid");
	if (q.access === undefined) bad("access_missing");
	else if (!ACCESS_VALUES.has(q.access)) bad("access_invalid");
	if (q.noScore !== undefined && typeof q.noScore !== "boolean") bad("no_score_invalid");
	if (!isText(q.en) || !isText(q.ko)) bad("text_missing");
	// D7: special types stay on their own question.
	if (SPECIAL_TYPES[q.type] && SPECIAL_TYPES[q.type] !== id) bad("special_type");
	if (TEXT_TYPES.has(q.type)) {
		if (!isCount(q.maxChars, MAX_CHARS_LIMIT)) bad("max_chars_invalid");
	} else if (q.maxChars !== undefined) bad("max_chars_invalid");
	// Choices: a list name, or for the Open Field question one per phase.
	if (q.openField !== undefined) {
		if (q.openField !== true || q.type !== "single") bad("open_field_invalid");
		const ok = isPlainObject(q.phases) && ["before", "after"].every((p) => isPlainObject(q.phases[p]) && isText(q.phases[p].en) && isText(q.phases[p].ko) && def.options?.[q.phases[p].options]);
		if (!ok) bad("phases_invalid");
		if (q.options !== undefined) bad("options_invalid");
	} else {
		if (q.phases !== undefined) {
			const ok = isPlainObject(q.phases) && ["before", "after"].every((p) => isPlainObject(q.phases[p]) && isText(q.phases[p].en) && isText(q.phases[p].ko) && q.phases[p].options === undefined);
			if (!ok) bad("phases_invalid");
		}
		if (CHOICE_TYPES.has(q.type)) {
			if (!def.options?.[q.options]) bad("options_invalid");
		} else if (q.options !== undefined) bad("options_invalid");
	}
	if (q.showIf !== undefined) {
		const c = q.showIf;
		const ref = isPlainObject(c) ? byId.get(c.question) : undefined;
		if (!isPlainObject(c) || Object.keys(c).some((k) => k !== "question" && k !== "anyOf") || !ref) bad("show_if_invalid");
		else if (ref.index >= index) bad("show_if_order"); // only an earlier question: no loops possible
		else if (!CHOICE_TYPES.has(ref.q.type)) bad("show_if_invalid");
		else if (ref.q.openField) {
			const ok = isPlainObject(c.anyOf) && Object.keys(c.anyOf).every((p) => p === "before" || p === "after")
				&& ["before", "after"].every((p) => Array.isArray(c.anyOf[p]) && c.anyOf[p].every((code) => codesOf(def, ref.q.phases?.[p]?.options).includes(code)));
			if (!ok) bad("show_if_invalid");
		} else {
			const ok = Array.isArray(c.anyOf) && c.anyOf.length > 0 && c.anyOf.every((code) => codesOf(def, ref.q.options).includes(code));
			if (!ok) bad("show_if_invalid");
		}
	}
	if (q.notSameAs !== undefined) {
		const ref = byId.get(q.notSameAs);
		if (!ref || ref.index >= index || ref.q.type !== "single" || q.type !== "multi") bad("not_same_as_invalid");
	}
	if (q.teamChoice !== undefined && (q.teamChoice !== true || id !== "preferred_teams" || FORM_TRACK[def.form] !== "manager")) bad("team_choice_invalid");
	const lock = POLICY_LOCKS[id];
	if (lock) {
		if (lock.access && q.access !== lock.access) bad("policy_access");
		if (lock.noScore && q.noScore !== true) bad("policy_no_score");
	}
}

/**
 * Is this a definition the server may store? Returns { ok, errors: [{ code, id?, ... }] }.
 * Structure, references, the locks above and the size bound; nothing about earlier
 * versions (checkDefinitionChange does that).
 */
export function validateDefinition(def) {
	const errors = [];
	if (!isPlainObject(def)) return { ok: false, errors: [{ code: "not_an_object" }] };
	if (def.schema !== 1) errors.push({ code: "schema" });
	if (!FORM_TRACK[def.form]) return { ok: false, errors: [...errors, { code: "form_unknown" }] };
	const track = FORM_TRACK[def.form];
	if (def.track !== track) errors.push({ code: "track" });
	if (!isText(def.en) || !isText(def.ko)) errors.push({ code: "text_missing" });
	if (!isCount(def.otherMax, MAX_CHARS_LIMIT)) errors.push({ code: "other_max_invalid" });
	checkOptions(def, errors);
	if (!Array.isArray(def.questions) || !def.questions.length || def.questions.length > MAX_QUESTIONS) {
		return { ok: false, errors: [...errors, { code: "questions_invalid" }] };
	}
	const byId = new Map();
	def.questions.forEach((q, index) => {
		if (!isPlainObject(q) || !ID_RE.test(q.id ?? "")) return void errors.push({ code: "id_invalid", index });
		if (byId.has(q.id)) return void errors.push({ id: q.id, code: "id_duplicate" });
		byId.set(q.id, { q, index });
	});
	if (errors.some((e) => e.code === "id_invalid" || e.code === "id_duplicate")) return { ok: false, errors };
	def.questions.forEach((q, index) => checkQuestion(def, q, index, byId, errors));
	if (def.questions.filter((q) => q.openField).length > 1) errors.push({ code: "open_field_many" });
	for (const id of LOCKED_QUESTIONS) {
		const q = byId.get(id)?.q;
		if (!q) errors.push({ id, code: "locked_missing" });
		else if (q.required !== true || q.showIf !== undefined) errors.push({ id, code: "locked_changed" });
	}
	if (byId.get("english_name") && byId.get("english_name").q.type !== "text") errors.push({ id: "english_name", code: "locked_changed" });
	if (track === "manager") {
		const q = byId.get("preferred_teams")?.q;
		if (!q) errors.push({ id: "preferred_teams", code: "teams_missing" });
		else {
			const codes = q.options ? codesOf(def, q.options) : [];
			const exact = codes.length === TEAM_CODES.length && TEAM_CODES.every((c) => codes.includes(c));
			if (q.type !== "multi" || q.required !== true || q.showIf !== undefined || q.teamChoice !== true || !exact) errors.push({ id: "preferred_teams", code: "teams_changed" });
		}
	}
	if (!errors.length && requestUpperBound(def) > MAX_BODY_BYTES) errors.push({ code: "too_large", bytes: requestUpperBound(def) });
	return { ok: errors.length === 0, errors };
}

/**
 * Rules between versions (D8). `previous` = the form's earlier definitions, oldest
 * first. Returns { ok, errors, warnings }: an id keeps its type for good, and an id
 * deleted earlier never comes back; every new question gets a V01 (privacy notice)
 * review warning.
 */
export function checkDefinitionChange(previous, next) {
	const errors = [], warnings = [];
	if (!previous.length) return { ok: true, errors, warnings };
	if (previous.some((d) => d.form !== next.form)) errors.push({ code: "form_changed" });
	const latest = new Set(previous.at(-1).questions.map((q) => q.id));
	const typeOf = new Map();
	for (const d of previous) for (const q of d.questions) typeOf.set(q.id, q.type);
	for (const q of next.questions) {
		if (typeOf.has(q.id) && typeOf.get(q.id) !== q.type) errors.push({ id: q.id, code: "type_changed" });
		if (typeOf.has(q.id) && !latest.has(q.id)) errors.push({ id: q.id, code: "id_reused" });
		if (!typeOf.has(q.id)) {
			if (!GENERAL_TYPES.includes(q.type)) errors.push({ id: q.id, code: "special_type" });
			warnings.push({ id: q.id, code: "v01_review", access: q.access });
		}
	}
	return { ok: errors.length === 0, errors, warnings };
}

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** A new question id the form has never used (D8: made here, never typed by hand). */
export function newQuestionId(used, random = (n) => crypto.getRandomValues(new Uint8Array(n))) {
	for (;;) {
		const id = "q_" + [...random(10)].map((b) => ID_ALPHABET[b & 31]).join("");
		if (!used.has(id)) return id;
	}
}

// ---- Database ----

const SEASON_RE = /^(SP|FA)\d\d$/; // recruiting semesters: spring and fall only

/**
 * Puts a semester's starting rows in place: settings (rev 1, not paused, Open Field
 * "before"), every window "scheduled", and version 1 of each form, active. Safe to
 * run again: nothing that exists is changed (INSERT OR IGNORE), and a version 1 that
 * differs from the seed stops it instead of being replaced.
 */
export async function seedRecruitment(db, season) {
	if (!SEASON_RE.test(season)) throw new Error("season");
	const defs = seedDefinitions();
	for (const def of Object.values(defs)) {
		const check = validateDefinition(def);
		if (!check.ok) throw new Error(`seed definition ${def.form}: ${JSON.stringify(check.errors)}`);
	}
	const existing = (await db.prepare("SELECT form_code, definition_json FROM form_versions WHERE season = ?1 AND version = 1").bind(season).all()).results;
	for (const row of existing) {
		if (row.definition_json !== JSON.stringify(defs[row.form_code])) throw new Error(`seed_conflict: ${row.form_code} version 1 differs from the seed`);
	}
	const statements = [
		db.prepare("INSERT OR IGNORE INTO recruitment_settings (season) VALUES (?1)").bind(season),
		...WINDOWS.map((track) => db.prepare("INSERT OR IGNORE INTO recruitment_windows (season, track, status) VALUES (?1, ?2, 'scheduled')").bind(season, track)),
		...FORM_CODES.flatMap((code) => [
			db.prepare("INSERT OR IGNORE INTO form_versions (season, form_code, version, definition_json) VALUES (?1, ?2, 1, ?3)").bind(season, code, JSON.stringify(defs[code])),
			db.prepare("INSERT OR IGNORE INTO form_active (season, form_code, version) VALUES (?1, ?2, 1)").bind(season, code),
		]),
	];
	const results = await db.batch(statements);
	// OR IGNORE also skips a switch the table doesn't know (a database from before its migration).
	const have = new Set((await db.prepare("SELECT track FROM recruitment_windows WHERE season = ?1").bind(season).all()).results.map((r) => r.track));
	if (WINDOWS.some((w) => !have.has(w))) throw new Error("seed_incomplete: apply the migrations first");
	return { changes: results.reduce((n, r) => n + (r.meta?.changes ?? 0), 0) };
}

/**
 * Stores a new version of a form and makes it the active one (the admin page's save,
 * later). Refused while the form is open or recruitment is paused — checked again in
 * the INSERT itself, so a window opening at the same moment wins. Raises the
 * settings rev in the same batch. Returns { status: "published", version, warnings }
 * | { status: "invalid", errors } | { status: "locked" } | { status: "not_found" }.
 */
export async function publishFormVersion(db, season, formCode, def) {
	if (!FORM_TRACK[formCode] || def?.form !== formCode) return { status: "invalid", errors: [{ code: "form_unknown" }] };
	const check = validateDefinition(def);
	if (!check.ok) return { status: "invalid", errors: check.errors };
	const rows = (await db.prepare("SELECT version, definition_json FROM form_versions WHERE season = ?1 AND form_code = ?2 ORDER BY version").bind(season, formCode).all()).results;
	if (!rows.length) return { status: "not_found" };
	const change = checkDefinitionChange(rows.map((r) => JSON.parse(r.definition_json)), def);
	if (!change.ok) return { status: "invalid", errors: change.errors };
	const version = rows.at(-1).version + 1;
	const windows = formWindows(formCode);
	const marks = windows.map((_, i) => `?${i + 5}`).join(", ");
	const unlocked = `(SELECT paused FROM recruitment_settings WHERE season = ?1) = 0
		AND NOT EXISTS (SELECT 1 FROM recruitment_windows WHERE season = ?1 AND status = 'open' AND track IN (${marks}))`;
	const written = "EXISTS (SELECT 1 FROM form_versions WHERE season = ?1 AND form_code = ?2 AND version = ?3)";
	await db.batch([
		db.prepare(`INSERT INTO form_versions (season, form_code, version, definition_json) SELECT ?1, ?2, ?3, ?4 WHERE ${unlocked}`).bind(season, formCode, version, JSON.stringify(def), ...windows),
		db.prepare(`UPDATE form_active SET version = ?3 WHERE season = ?1 AND form_code = ?2 AND ${written}`).bind(season, formCode, version),
		db.prepare(`UPDATE recruitment_settings SET rev = rev + 1 WHERE season = ?1 AND (SELECT version FROM form_active WHERE season = ?1 AND form_code = ?2) = ?3 AND ${written}`).bind(season, formCode, version),
	]);
	const saved = await db.prepare("SELECT 1 AS ok FROM form_versions WHERE season = ?1 AND form_code = ?2 AND version = ?3").bind(season, formCode, version).first();
	return saved ? { status: "published", version, warnings: change.warnings } : { status: "locked" };
}
