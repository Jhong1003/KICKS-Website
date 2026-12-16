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
//
// Two ways in: the forms.js helpers (formQuestions, isVisible, validateApplication —
// the local preview page) and the definition ones (validateWithDefinition and
// friends — the server, which checks against the stored version of a form). Both run
// the same checks: validateApplication goes through validateWithDefinition.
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

// ---- Definitions ----
// A definition is one form as plain JSON: what the server stores for each version
// (form_versions in migrations-members/0002) and checks every submission against.
// It carries its own copy of the choice lists it uses (`options`), the Open Field
// wording for both phases inside the question (`phases`), and conditions as data:
//   showIf { question: "<earlier id>", anyOf: ["code", ...] | { before: [...], after: [...] } }
// (shown when that question's answer includes one of the codes in this phase).
// definitionFromForm() turns forms.js into this shape; the checks below work on it,
// and validateApplication() (the preview page's entry point) goes through them too.

const SHOW_IF = {
	openFieldReason: () => ({
		question: "open_field_availability",
		anyOf: { before: [...OPEN_FIELD.new_player.before.reasonWhen], after: [...OPEN_FIELD.new_player.after.reasonWhen] },
	}),
	prChosen: () => ({ question: "preferred_teams", anyOf: ["pr"] }),
};

const fromFormCache = new Map();

/** One forms.js form as a definition (plain JSON, the initial seed). null for an unknown form. */
export function definitionFromForm(formCode) {
	const form = FORMS[formCode];
	if (!form) return null;
	if (fromFormCache.has(formCode)) return fromFormCache.get(formCode);
	const used = [];
	const use = (name) => { if (name && !used.includes(name)) used.push(name); };
	const questions = form.questions.map((q) => {
		const { showIf, openField, ...out } = q;
		if (openField) {
			const w = OPEN_FIELD[openField];
			delete out.options;
			out.openField = true;
			out.phases = {
				before: { en: w.before.en, ko: w.before.ko, options: w.before.options, ...(w.noteBefore ? { noteEn: w.noteBefore.en, noteKo: w.noteBefore.ko } : {}) },
				after: { en: w.after.en, ko: w.after.ko, options: w.after.options },
			};
			use(w.before.options);
			use(w.after.options);
		}
		if (q.id === "open_field_absence_reason") {
			const r = OPEN_FIELD.new_player.reason;
			out.phases = { before: { en: r.before.en, ko: r.before.ko }, after: { en: r.after.en, ko: r.after.ko } };
		}
		if (showIf) out.showIf = SHOW_IF[showIf]();
		use(out.options);
		return out;
	});
	const def = JSON.parse(JSON.stringify({
		schema: 1,
		form: form.code,
		track: form.track,
		slug: form.slug,
		en: form.en,
		ko: form.ko,
		...(form.intro ? { intro: form.intro } : {}),
		otherMax: LIMITS.other,
		options: Object.fromEntries(used.map((name) => [name, OPTIONS[name]])),
		questions,
	}));
	fromFormCache.set(formCode, def);
	return def;
}

/** A definition's question as it reads in this phase (Open Field text and choices). */
export const definitionQuestion = (question, ctx) => (question.phases ? { ...question, ...question.phases[phaseOf(ctx)] } : question);

/** A definition's questions, in order, as shown in this phase. */
export const definitionQuestions = (def, ctx) => (def?.questions ?? []).map((q) => definitionQuestion(q, ctx));

const definitionOptions = (def, question) => def?.options?.[question.options] ?? [];

/** Should this question of a definition be shown (and its answer kept)? */
export function definitionVisible(def, question, answers, ctx) {
	const cond = question.showIf;
	if (!cond) return true;
	const ref = (def?.questions ?? []).find((q) => q.id === cond.question);
	if (!ref) return false;
	const codes = Array.isArray(cond.anyOf) ? cond.anyOf : cond.anyOf?.[phaseOf(ctx)] ?? [];
	const value = answers?.[cond.question];
	if (ref.type === "multi") return Array.isArray(value?.choices) && value.choices.some((c) => codes.includes(c));
	return codes.includes(value?.choice);
}

/** formAvailability for a definition ("open", "scheduled", "closed" or "paused"). */
export function definitionAvailability(def, status = {}) {
	if (!def) return "closed";
	if (status.paused) return "paused";
	const tracks = def.track === "player" ? [status.player] : [status.pr, status.club, status.match];
	if (tracks.includes("open")) return "open";
	if (tracks.includes("scheduled")) return "scheduled";
	return "closed";
}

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

function checkOther(q, value, chosen, errors, options, otherMax) {
	if (value.otherText === undefined) return undefined;
	if (typeof value.otherText !== "string") return void errors.push({ id: q.id, code: "invalid_value" });
	const text = cleanText(value.otherText);
	const allowsOther = options.some((opt) => opt.other && chosen.includes(opt.code));
	if (!text || !allowsOther) return undefined; // nothing typed, or "Other" not chosen: dropped
	if (countChars(text) > otherMax) return void errors.push({ id: q.id, code: "too_long", max: otherMax });
	return text;
}

function checkSingle(q, raw, errors, out, options, otherMax) {
	if (raw === undefined || raw === null) {
		if (q.required) errors.push({ id: q.id, code: "required" });
		return;
	}
	if (!isPlainObject(raw) || !onlyKeys(raw, ["choice", "otherText"])) return void errors.push({ id: q.id, code: "invalid_value" });
	if (raw.choice === undefined || raw.choice === "") {
		if (q.required) errors.push({ id: q.id, code: "required" });
		return;
	}
	if (!options.some((opt) => opt.code === raw.choice)) return void errors.push({ id: q.id, code: "invalid_choice" });
	const before = errors.length;
	const otherText = checkOther(q, raw, [raw.choice], errors, options, otherMax);
	if (errors.length > before) return;
	out[q.id] = otherText ? { choice: raw.choice, otherText } : { choice: raw.choice };
}

function checkMulti(q, raw, answers, errors, out, options, otherMax) {
	if (raw === undefined || raw === null) {
		if (q.required) errors.push({ id: q.id, code: "required" });
		return;
	}
	if (!isPlainObject(raw) || !onlyKeys(raw, ["choices", "otherText"]) || !Array.isArray(raw.choices)) return void errors.push({ id: q.id, code: "invalid_value" });
	const choices = raw.choices;
	if (new Set(choices).size !== choices.length) return void errors.push({ id: q.id, code: "invalid_value" });
	if (!choices.every((c) => options.some((opt) => opt.code === c))) return void errors.push({ id: q.id, code: "invalid_choice" });
	if (!choices.length) {
		if (q.required) errors.push({ id: q.id, code: "required" });
		return;
	}
	const exclusive = options.filter((opt) => opt.exclusive).map((opt) => opt.code);
	if (choices.length > 1 && choices.some((c) => exclusive.includes(c))) return void errors.push({ id: q.id, code: "exclusive_choice" });
	if (q.notSameAs && choices.includes(answers?.[q.notSameAs]?.choice)) return void errors.push({ id: q.id, code: "duplicate_position" });
	const before = errors.length;
	const otherText = checkOther(q, raw, choices, errors, options, otherMax);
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
 * Check answers against a definition (no open/closed check: the caller decides that).
 * Returns { ok, errors, data }: `errors` lists { id, code, max? } (unknown ids first,
 * then question order); `data` = { answers, openFieldPhase? } — only shown questions,
 * nothing empty — set only when ok. Unknown question ids are errors, never ignored;
 * answers to hidden questions are dropped.
 */
export function validateWithDefinition(def, rawAnswers, ctx = {}) {
	if (!def || !Array.isArray(def.questions)) return { ok: false, errors: [{ id: null, code: "form_closed" }], data: null };
	if (!isPlainObject(rawAnswers)) return { ok: false, errors: [{ id: null, code: "invalid_value" }], data: null };
	const otherMax = def.otherMax;
	const questions = definitionQuestions(def, ctx);
	const known = new Set(questions.map((q) => q.id));
	// A key set to undefined (never in JSON) counts as absent.
	const errors = Object.keys(rawAnswers).filter((id) => rawAnswers[id] !== undefined && !known.has(id)).map((id) => ({ id, code: "unknown_field" }));
	const answers = {};
	for (const q of questions) {
		if (!definitionVisible(def, q, rawAnswers, ctx)) continue; // hidden: its answer is not part of the submission
		const raw = rawAnswers[q.id];
		const options = definitionOptions(def, q);
		if (q.type === "korean_name") checkKoreanName(q, raw, errors, answers);
		else if (q.type === "graduation") checkGraduation(q, raw, ctx, errors, answers);
		else if (q.type === "single") checkSingle(q, raw, errors, answers, options, otherMax);
		else if (q.type === "multi") checkMulti(q, raw, rawAnswers, errors, answers, options, otherMax);
		else checkText(q, raw, errors, answers);
	}
	if (errors.length) return { ok: false, errors, data: null };
	const data = { answers };
	if (questions.some((q) => q.openField)) data.openFieldPhase = phaseOf(ctx);
	return { ok: true, errors: [], data };
}

/**
 * Check one whole application to a forms.js form (the preview page). Returns
 * { ok, errors, data } as validateWithDefinition, with data = { form, version,
 * answers, openFieldPhase? }, after checking that the form is open.
 */
export function validateApplication(formCode, rawAnswers, ctx = {}) {
	const form = FORMS[formCode];
	if (!form) return { ok: false, errors: [{ id: null, code: "form_closed" }], data: null };
	if (formAvailability(formCode, ctx.status) !== "open") return { ok: false, errors: [{ id: null, code: "form_closed" }], data: null };
	const result = validateWithDefinition(definitionFromForm(formCode), rawAnswers, ctx);
	if (!result.ok) return result;
	const data = { form: formCode, version: DEFINITION_VERSION, answers: result.data.answers };
	if (result.data.openFieldPhase) data.openFieldPhase = result.data.openFieldPhase;
	return { ok: true, errors: [], data };
}

/** The errors for one set of questions only (a step of the form), same rules. */
export function validateQuestions(formCode, ids, rawAnswers, ctx = {}) {
	const full = validateApplication(formCode, rawAnswers, { ...ctx, status: { player: "open", pr: "open", club: "open", match: "open" } });
	return full.errors.filter((e) => ids.includes(e.id));
}
