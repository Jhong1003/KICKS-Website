// Rules for the application forms in forms.js: what is shown, what is allowed, and
// the one normalized answer set a form produces. Pure functions only (no DOM, no
// Node APIs), so the preview page uses them now and the server will run the same
// checks on every submission later — the page's checks are a convenience, the
// server's are the rule.
//
// Answer shapes (by question type):
//   text / email / longtext   "string"
//   korean_name               { notApplicable: true } | { text: "..." }
//   single                    { choice: "code", otherText?: "..." }
//   multi                     { choices: ["code", ...], otherText?: "..." }
//   graduation                { undecided: true } | { term: "spring", year: 2028 }
//
// Context: { season: "SP27", phase: "before" | "after" (Open Field),
//            status: { paused, player, pr, club, match } each "scheduled" | "open" | "closed" }.
import { FORMS, OPTIONS, OPEN_FIELD, LIMITS, DEFINITION_VERSION } from "./forms.js";

/** Length as the limits count it: Unicode code points (a Korean syllable is 1, 😀 is 1, 👍🏽 is 2). */
export const countChars = (text) => [...String(text ?? "")].length;

/** Line ends as \n and no spaces at either end. */
export const cleanText = (text) => String(text ?? "").replace(/\r\n?/g, "\n").trim();

const TERMS = ["spring", "summer", "fall"];
const SEASON_TERM = { SP: "spring", SU: "summer", FA: "fall" };

/** The recruiting semester ("SP27") as its year and term; null if it isn't one. */
export function seasonStart(season) {
	const m = /^(SP|SU|FA)(\d\d)$/.exec(String(season ?? ""));
	return m ? { year: 2000 + Number(m[2]), term: SEASON_TERM[m[1]] } : null;
}

/** Graduation years offered: the recruiting year to six years later (D3). */
export function graduationYears(season) {
	const start = seasonStart(season);
	return start ? Array.from({ length: 7 }, (_, i) => start.year + i) : [];
}

/** Is this term on or after the recruiting semester and inside the year range? */
export function termAllowed(season, year, term) {
	const start = seasonStart(season);
	if (!start || !TERMS.includes(term) || !Number.isInteger(year)) return false;
	if (year < start.year || year > start.year + 6) return false;
	return year > start.year || TERMS.indexOf(term) >= TERMS.indexOf(start.term);
}

const phaseOf = (ctx) => (ctx?.phase === "after" ? "after" : "before");

/** A question as it appears in this phase (only Open Field text and choices change). */
export function resolveQuestion(question, ctx) {
	if (question.openField) {
		const wording = OPEN_FIELD[question.openField][phaseOf(ctx)];
		return { ...question, en: wording.en, ko: wording.ko, options: wording.options, reasonWhen: wording.reasonWhen };
	}
	if (question.id === "open_field_absence_reason") {
		const wording = OPEN_FIELD.new_player.reason[phaseOf(ctx)];
		return { ...question, en: wording.en, ko: wording.ko };
	}
	return question;
}

/** The questions of a form, in order, as shown in this phase. */
export const formQuestions = (formCode, ctx) => (FORMS[formCode]?.questions ?? []).map((q) => resolveQuestion(q, ctx));

export const optionsFor = (question) => OPTIONS[question.options] ?? [];

/** Should this question be shown (and its answer kept), given the other answers? */
export function isVisible(question, answers, ctx) {
	if (question.showIf === "openFieldReason") {
		const of = resolveQuestion(FORMS.new_player.questions.find((q) => q.id === "open_field_availability"), ctx);
		return of.reasonWhen.includes(answers?.open_field_availability?.choice);
	}
	if (question.showIf === "prChosen") {
		const teams = answers?.preferred_teams?.choices;
		return Array.isArray(teams) && teams.includes("pr");
	}
	return true;
}

/**
 * Whether a form takes applications now: "open", "scheduled", "closed" or "paused".
 * A manager form is open while at least one of its three teams is (F07).
 */
export function formAvailability(formCode, status = {}) {
	const form = FORMS[formCode];
	if (!form) return "closed";
	if (status.paused) return "paused";
	const tracks = form.track === "player" ? [status.player] : [status.pr, status.club, status.match];
	if (tracks.includes("open")) return "open";
	if (tracks.includes("scheduled")) return "scheduled";
	return "closed";
}

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const onlyKeys = (value, keys) => Object.keys(value).every((k) => keys.includes(k));

function checkText(q, raw, errors, out) {
	if (raw !== undefined && typeof raw !== "string") return void errors.push({ id: q.id, code: "invalid_value" });
	const text = cleanText(raw);
	if (!text) {
		if (q.required) errors.push({ id: q.id, code: "required" });
		return;
	}
	if (countChars(text) > q.maxChars) return void errors.push({ id: q.id, code: "too_long", max: q.maxChars });
	if (q.type === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) return void errors.push({ id: q.id, code: "invalid_email" });
	out[q.id] = text;
}

function checkOther(q, value, chosen, errors) {
	if (value.otherText === undefined) return undefined;
	if (typeof value.otherText !== "string") return void errors.push({ id: q.id, code: "invalid_value" });
	const text = cleanText(value.otherText);
	const allowsOther = optionsFor(q).some((opt) => opt.other && chosen.includes(opt.code));
	if (!text || !allowsOther) return undefined; // nothing typed, or "Other" not chosen: dropped
	if (countChars(text) > LIMITS.other) return void errors.push({ id: q.id, code: "too_long", max: LIMITS.other });
	return text;
}

function checkSingle(q, raw, errors, out) {
	if (raw === undefined || raw === null) {
		if (q.required) errors.push({ id: q.id, code: "required" });
		return;
	}
	if (!isPlainObject(raw) || !onlyKeys(raw, ["choice", "otherText"])) return void errors.push({ id: q.id, code: "invalid_value" });
	if (raw.choice === undefined || raw.choice === "") {
		if (q.required) errors.push({ id: q.id, code: "required" });
		return;
	}
	if (!optionsFor(q).some((opt) => opt.code === raw.choice)) return void errors.push({ id: q.id, code: "invalid_choice" });
	const before = errors.length;
	const otherText = checkOther(q, raw, [raw.choice], errors);
	if (errors.length > before) return;
	out[q.id] = otherText ? { choice: raw.choice, otherText } : { choice: raw.choice };
}

function checkMulti(q, raw, answers, errors, out) {
	if (raw === undefined || raw === null) {
		if (q.required) errors.push({ id: q.id, code: "required" });
		return;
	}
	if (!isPlainObject(raw) || !onlyKeys(raw, ["choices", "otherText"]) || !Array.isArray(raw.choices)) return void errors.push({ id: q.id, code: "invalid_value" });
	const choices = raw.choices;
	if (new Set(choices).size !== choices.length) return void errors.push({ id: q.id, code: "invalid_value" });
	const options = optionsFor(q);
	if (!choices.every((c) => options.some((opt) => opt.code === c))) return void errors.push({ id: q.id, code: "invalid_choice" });
	if (!choices.length) {
		if (q.required) errors.push({ id: q.id, code: "required" });
		return;
	}
	const exclusive = options.filter((opt) => opt.exclusive).map((opt) => opt.code);
	if (choices.length > 1 && choices.some((c) => exclusive.includes(c))) return void errors.push({ id: q.id, code: "exclusive_choice" });
	if (q.notSameAs && choices.includes(answers?.[q.notSameAs]?.choice)) return void errors.push({ id: q.id, code: "duplicate_position" });
	const before = errors.length;
	const otherText = checkOther(q, raw, choices, errors);
	if (errors.length > before) return;
	// Kept in the order the options are listed, whatever order they were ticked in.
	const ordered = options.map((opt) => opt.code).filter((c) => choices.includes(c));
	out[q.id] = otherText ? { choices: ordered, otherText } : { choices: ordered };
}

function checkKoreanName(q, raw, errors, out) {
	if (raw === undefined || raw === null) return void errors.push({ id: q.id, code: "required" });
	if (!isPlainObject(raw) || !onlyKeys(raw, ["notApplicable", "text"])) return void errors.push({ id: q.id, code: "invalid_value" });
	if (raw.notApplicable === true) return void (out[q.id] = { notApplicable: true });
	if (raw.notApplicable !== undefined && raw.notApplicable !== false) return void errors.push({ id: q.id, code: "invalid_value" });
	const holder = {};
	checkText({ ...q, type: "text", required: true }, raw.text, errors, holder);
	if (holder[q.id] !== undefined) out[q.id] = { text: holder[q.id] };
}

function checkGraduation(q, raw, ctx, errors, out) {
	if (raw === undefined || raw === null) return void errors.push({ id: q.id, code: "required" });
	if (!isPlainObject(raw)) return void errors.push({ id: q.id, code: "invalid_value" });
	if (raw.undecided === true) {
		if (!onlyKeys(raw, ["undecided"])) return void errors.push({ id: q.id, code: "invalid_value" }); // undecided = no year, no term
		return void (out[q.id] = { undecided: true });
	}
	if (!onlyKeys(raw, ["term", "year", "undecided"]) || (raw.undecided !== undefined && raw.undecided !== false)) return void errors.push({ id: q.id, code: "invalid_value" });
	if (!raw.term || raw.year === undefined || raw.year === "") return void errors.push({ id: q.id, code: "required" });
	const year = typeof raw.year === "string" && /^\d{4}$/.test(raw.year) ? Number(raw.year) : raw.year;
	if (!termAllowed(ctx?.season, year, raw.term)) return void errors.push({ id: q.id, code: "out_of_range" });
	out[q.id] = { term: raw.term, year };
}

/**
 * Check one whole application. Returns { ok, errors, data }: `errors` lists
 * { id, code, max? } in question order; `data` is the normalized submission (only
 * shown questions, nothing empty) and is set only when ok. Unknown question ids are
 * errors, never ignored; answers to hidden questions are dropped.
 */
export function validateApplication(formCode, rawAnswers, ctx = {}) {
	const form = FORMS[formCode];
	if (!form) return { ok: false, errors: [{ id: null, code: "form_closed" }], data: null };
	if (formAvailability(formCode, ctx.status) !== "open") return { ok: false, errors: [{ id: null, code: "form_closed" }], data: null };
	if (!isPlainObject(rawAnswers)) return { ok: false, errors: [{ id: null, code: "invalid_value" }], data: null };

	const questions = formQuestions(formCode, ctx);
	const known = new Set(questions.map((q) => q.id));
	// A key set to undefined (never in JSON) counts as absent.
	const errors = Object.keys(rawAnswers).filter((id) => rawAnswers[id] !== undefined && !known.has(id)).map((id) => ({ id, code: "unknown_field" }));
	const answers = {};
	for (const q of questions) {
		if (!isVisible(q, rawAnswers, ctx)) continue; // hidden: its answer is not part of the submission
		const raw = rawAnswers[q.id];
		if (q.type === "korean_name") checkKoreanName(q, raw, errors, answers);
		else if (q.type === "graduation") checkGraduation(q, raw, ctx, errors, answers);
		else if (q.type === "single") checkSingle(q, raw, errors, answers);
		else if (q.type === "multi") checkMulti(q, raw, rawAnswers, errors, answers);
		else checkText(q, raw, errors, answers);
	}
	if (errors.length) return { ok: false, errors, data: null };
	const data = { form: formCode, version: DEFINITION_VERSION, answers };
	if (questions.some((q) => q.openField)) data.openFieldPhase = phaseOf(ctx);
	return { ok: true, errors: [], data };
}

/** The errors for one set of questions only (a step of the form), same rules. */
export function validateQuestions(formCode, ids, rawAnswers, ctx = {}) {
	const full = validateApplication(formCode, rawAnswers, { ...ctx, status: { player: "open", pr: "open", club: "open", match: "open" } });
	return full.errors.filter((e) => ids.includes(e.id));
}
