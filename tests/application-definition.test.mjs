// Application B-1: stored form definitions. The seed matches the Application A forms,
// the server's checks and the preview page's agree, and a new version must keep the
// operator's rules (name/e-mail, D6 teams, D7 special types, D8 ids, POLICY_LOCKS)
// and fit in one request.
// Run: node --test tests/application-definition.test.mjs  (pure functions, no database)
import test from "node:test";
import assert from "node:assert/strict";
import { FORMS, FORM_CODES, OPTIONS, OPEN_FIELD, LIMITS } from "../src/lib/application/forms.js";
import {
	resolveQuestion, isVisible, definitionFromForm, definitionQuestion, definitionVisible, validateWithDefinition, validateApplication,
} from "../src/lib/application/validate.js";
import {
	seedDefinitions, validateDefinition, checkDefinitionChange, requestUpperBound, maxValidRequest, newQuestionId,
	MAX_BODY_BYTES, POLICY_LOCKS, LOCKED_QUESTIONS, TEAM_CODES,
} from "../src/lib/application/definition.js";

const clone = (o) => structuredClone(o);
const seeds = seedDefinitions();
const codesOf = (e) => e.errors.map((x) => x.code);
/** A copy of a seed with one change applied. */
const edit = (form, fn) => { const d = clone(seeds[form]); fn(d); return d; };
const q = (d, id) => d.questions.find((x) => x.id === id);

test("the four seeds are valid and are the Application A forms, question for question", () => {
	assert.deepEqual(Object.keys(seeds), FORM_CODES);
	for (const code of FORM_CODES) {
		const def = seeds[code], form = FORMS[code];
		assert.deepEqual(validateDefinition(def), { ok: true, errors: [] }, code);
		assert.equal(def.schema, 1);
		assert.equal(def.track, form.track);
		assert.equal(def.otherMax, LIMITS.other);
		assert.deepEqual(def.questions.map((x) => x.id), form.questions.map((x) => x.id), code);
		for (const fq of form.questions) {
			const dq = q(def, fq.id);
			for (const key of ["type", "required", "access", "noScore", "maxChars", "notSameAs", "teamChoice", "en", "ko"]) assert.deepEqual(dq[key], fq[key], `${code}.${fq.id}.${key}`);
			if (fq.options) assert.deepEqual(def.options[fq.options], JSON.parse(JSON.stringify(OPTIONS[fq.options])), `${code}.${fq.id} options`);
			if (fq.openField) {
				for (const phase of ["before", "after"]) {
					const w = OPEN_FIELD[fq.openField][phase];
					assert.deepEqual([dq.phases[phase].en, dq.phases[phase].ko], [w.en, w.ko]);
					assert.deepEqual(def.options[dq.phases[phase].options], JSON.parse(JSON.stringify(OPTIONS[w.options])));
				}
			}
		}
	}
	assert.deepEqual(q(seeds.new_manager, "has_camera").showIf, { question: "preferred_teams", anyOf: ["pr"] });
	assert.deepEqual(q(seeds.new_player, "open_field_absence_reason").showIf, { question: "open_field_availability", anyOf: { before: ["no", "depends"], after: ["no"] } });
	assert.equal(JSON.stringify(seeds.new_player), JSON.stringify(definitionFromForm("new_player")), "stable JSON (re-seeding compares strings)");
});

test("the preview page's wording and show/hide rules agree with the definitions", () => {
	const values = {
		open_field_availability: [undefined, { choice: "yes" }, { choice: "no" }, { choice: "depends" }, { choice: "nonsense" }, "no"],
		preferred_teams: [undefined, { choices: [] }, { choices: ["pr"] }, { choices: ["club", "pr"] }, { choices: ["match"] }, { choice: "pr" }],
	};
	for (const code of FORM_CODES) {
		const def = seeds[code];
		for (const fq of FORMS[code].questions) {
			const dq = q(def, fq.id);
			for (const phase of ["before", "after"]) {
				const ctx = { phase };
				const legacy = resolveQuestion(fq, ctx), fromDef = definitionQuestion(dq, ctx);
				assert.deepEqual([fromDef.en, fromDef.ko], [legacy.en, legacy.ko], `${code}.${fq.id} ${phase}`);
				if (fq.openField) assert.deepEqual(def.options[fromDef.options], JSON.parse(JSON.stringify(OPTIONS[legacy.options])));
				if (!fq.showIf) continue;
				for (const v of values[dq.showIf.question]) {
					const answers = { [dq.showIf.question]: v };
					assert.equal(definitionVisible(def, dq, answers, ctx), isVisible(fq, answers, ctx), `${code}.${fq.id} ${phase} ${JSON.stringify(v)}`);
				}
			}
		}
	}
});

test("validateApplication and validateWithDefinition give the same answers", () => {
	const raw = {
		korean_name: { text: "  테스트 " }, english_name: "Test", email: "t@example.com", kakao_id: "k", major: "Stats",
		academic_level: { choice: "other", otherText: " 연구생 " }, graduation_term: { term: "fall", year: 2028 },
		primary_position: { choice: "mf" }, secondary_positions: { choices: ["df", "fw"] }, soccer_experience: { choices: ["casual"] },
		self_rated_skill: { choice: "3" }, match_availability: { choice: "four" }, open_field_availability: { choice: "depends" },
		open_field_absence_reason: "class", motivation: "fun", discovery_source: { choice: "friends", otherText: "dropped" },
		expectations: { choices: ["friends"] },
	};
	const ctx = { season: "SP27", phase: "before", status: { player: "open" } };
	const a = validateApplication("new_player", raw, ctx), b = validateWithDefinition(seeds.new_player, raw, ctx);
	assert.equal(a.ok, true);
	assert.deepEqual(b.data.answers, a.data.answers);
	assert.deepEqual(a.data.answers.secondary_positions, { choices: ["fw", "df"] }, "kept in option order");
	assert.equal(a.data.answers.discovery_source.otherText, undefined);
	assert.equal(b.data.openFieldPhase, "before");
	const dup = { ...raw, expectations: { choices: ["friends", "friends"] } };
	assert.deepEqual(validateWithDefinition(seeds.new_player, dup, ctx).errors, [{ id: "expectations", code: "invalid_value" }], "a repeated choice is refused, never merged");
});

test("refused: name and e-mail questions removed, made optional or conditional", () => {
	for (const id of LOCKED_QUESTIONS) {
		assert.ok(codesOf(validateDefinition(edit("new_player", (d) => { d.questions = d.questions.filter((x) => x.id !== id); }))).includes("locked_missing"), id);
		assert.ok(codesOf(validateDefinition(edit("new_player", (d) => { q(d, id).required = false; }))).includes("locked_changed"), id);
		assert.ok(codesOf(validateDefinition(edit("returning_player", (d) => { q(d, id).showIf = { question: "korean_name", anyOf: ["x"] }; }))).length, id);
	}
});

test("D6: manager forms keep preferred_teams — required, never conditional, exactly pr/club/match", () => {
	for (const form of ["new_manager", "returning_manager"]) {
		const has = (fn, code = "teams_changed") => assert.ok(codesOf(validateDefinition(edit(form, fn))).includes(code), `${form} ${fn}`);
		has((d) => { d.questions = d.questions.filter((x) => x.id !== "preferred_teams" && x.id !== "has_camera"); }, "teams_missing");
		has((d) => { q(d, "preferred_teams").required = false; });
		has((d) => { q(d, "preferred_teams").showIf = { question: "korean_name", anyOf: ["x"] }; });
		has((d) => { d.options.team = d.options.team.filter((o) => o.code !== "match"); });
		has((d) => { d.options.team.push({ code: "media", en: "Media", ko: "미디어" }); });
		has((d) => { d.options.team[0].code = "pr_team"; });
		has((d) => { delete q(d, "preferred_teams").teamChoice; });
		has((d) => { q(d, "preferred_teams").type = "single"; });
		// Wording, help, order and the shown team names may change.
		const ok = edit(form, (d) => {
			const pt = q(d, "preferred_teams");
			pt.en = "Which teams?"; pt.ko = "희망 팀"; pt.helpEn = "Pick any."; pt.helpKo = "복수 선택";
			d.options.team.reverse();
			d.options.team[0].en = "Match Ops"; d.options.team[0].ko = "경기 운영";
			const i = d.questions.indexOf(pt);
			const [moved] = d.questions.splice(i, 1);
			d.questions.splice(i - 1, 0, moved); // one place up (has_camera depends on it, so it can't go below that)
		});
		assert.deepEqual(validateDefinition(ok).errors, [], form);
	}
	assert.deepEqual(TEAM_CODES, ["pr", "club", "match"]);
	assert.ok(codesOf(validateDefinition(edit("new_player", (d) => { q(d, "expectations").teamChoice = true; }))).includes("team_choice_invalid"));
});

test("D7: special types only on their own question", () => {
	const add = (form, extra) => edit(form, (d) => { d.questions.push({ id: "q_extra", en: "x", ko: "x", required: false, access: "general", ...extra }); });
	assert.ok(codesOf(validateDefinition(add("new_player", { type: "email", maxChars: 254 }))).includes("special_type"));
	assert.ok(codesOf(validateDefinition(add("new_player", { type: "graduation" }))).includes("special_type"));
	assert.ok(codesOf(validateDefinition(add("new_player", { type: "korean_name", maxChars: 50 }))).includes("special_type"));
	assert.ok(codesOf(validateDefinition(add("new_player", { type: "date" }))).includes("type_invalid"));
	for (const extra of [{ type: "text", maxChars: 100 }, { type: "longtext", maxChars: 500 }, { type: "single", options: "yes_no" }, { type: "multi", options: "position" }]) {
		const d = add("new_player", extra);
		if (extra.options === "yes_no") d.options.yes_no = clone(OPTIONS.yes_no);
		assert.deepEqual(validateDefinition(d).errors, [], extra.type);
	}
});

test("POLICY_LOCKS: who reads an existing answer, and never-scored, can't be changed by editing", () => {
	for (const [id, lock] of Object.entries(POLICY_LOCKS)) {
		const form = FORM_CODES.find((c) => q(seeds[c], id));
		if (lock.access) assert.ok(codesOf(validateDefinition(edit(form, (d) => { q(d, id).access = "general"; }))).includes("policy_access"), id);
		if (lock.noScore) assert.ok(codesOf(validateDefinition(edit(form, (d) => { q(d, id).noScore = false; }))).includes("policy_no_score"), id);
	}
	assert.deepEqual(Object.keys(POLICY_LOCKS).sort(), ["academic_level", "email", "graduation_term", "has_camera", "improvement_feedback", "kakao_id", "major", "previous_satisfaction", "self_rated_skill"]);
	// Deleting such a question (other than e-mail) is still an edit the president may make.
	assert.deepEqual(validateDefinition(edit("new_player", (d) => { d.questions = d.questions.filter((x) => x.id !== "self_rated_skill"); })).errors, []);
	// A new question needs a reader level, one of the four.
	assert.ok(codesOf(validateDefinition(edit("new_player", (d) => { d.questions.push({ id: "q_new", type: "text", en: "x", ko: "x", required: false, maxChars: 10 }); }))).includes("access_missing"));
	assert.ok(codesOf(validateDefinition(edit("new_player", (d) => { d.questions.push({ id: "q_new", type: "text", en: "x", ko: "x", required: false, maxChars: 10, access: "public" }); }))).includes("access_invalid"));
});

test("structure: ids, choices, conditions only on earlier questions, limits", () => {
	const has = (form, fn, code) => assert.ok(codesOf(validateDefinition(edit(form, fn))).includes(code), code);
	has("new_player", (d) => { d.questions[5].id = "korean_name"; }, "id_duplicate");
	has("new_player", (d) => { d.questions[5].id = "Bad-Id"; }, "id_invalid");
	has("new_player", (d) => { q(d, "motivation").maxChars = 5000; }, "max_chars_invalid");
	has("new_player", (d) => { q(d, "motivation").maxChars = 0; }, "max_chars_invalid");
	has("new_player", (d) => { q(d, "primary_position").options = "nope"; }, "options_invalid");
	has("new_player", (d) => { d.options.position.push({ code: "fw", en: "x", ko: "x" }); }, "option_duplicate");
	has("new_player", (d) => { d.options.experience[1].exclusive = true; }, "option_exclusive_many");
	has("new_player", (d) => { q(d, "open_field_absence_reason").showIf.anyOf.before = ["maybe"]; }, "show_if_invalid");
	has("new_player", (d) => { q(d, "open_field_absence_reason").showIf = { question: "nope", anyOf: ["x"] }; }, "show_if_invalid");
	has("new_player", (d) => { q(d, "secondary_positions").showIf = { question: "secondary_positions", anyOf: ["fw"] }; }, "show_if_order");
	has("new_player", (d) => { q(d, "primary_position").showIf = { question: "expectations", anyOf: ["friends"] }; }, "show_if_order");
	has("new_player", (d) => { q(d, "motivation").showIf = { question: "english_name", anyOf: ["x"] }; }, "show_if_invalid");
	has("new_player", (d) => { q(d, "secondary_positions").notSameAs = "expectations"; }, "not_same_as_invalid");
	has("new_player", (d) => { q(d, "motivation").noScore = "yes"; }, "no_score_invalid");
	has("new_player", (d) => { d.questions.push({ ...clone(q(d, "open_field_availability")), id: "q_second_of" }); }, "open_field_many");
	has("new_manager", (d) => { d.track = "player"; }, "track");
	assert.deepEqual(codesOf(validateDefinition({ ...clone(seeds.new_player), form: "coach" })), ["form_unknown"]);
});

test("size: every valid application fits in one request, and a definition that wouldn't is refused", () => {
	const enc = (o) => new TextEncoder().encode(JSON.stringify(o)).length;
	for (const code of FORM_CODES) {
		const def = seeds[code];
		for (const phase of ["before", "after"]) {
			const req = maxValidRequest(def, "SP27", phase);
			const r = validateWithDefinition(def, req.answers, { season: "SP27", phase });
			assert.equal(r.ok, true, `${code} ${phase}: ${JSON.stringify(r.errors)}`);
			assert.ok(enc(req) <= requestUpperBound(def), `${code} ${phase}: the bound covers the largest valid request`);
		}
		assert.ok(requestUpperBound(def) <= MAX_BODY_BYTES, code);
	}
	const big = edit("new_player", (d) => { for (let i = 0; i < 4; i++) d.questions.push({ id: `q_long${i}`, type: "longtext", en: "x", ko: "x", required: false, access: "general", maxChars: 2000 }); });
	assert.ok(codesOf(validateDefinition(big)).includes("too_large"));
});

test("D8: ids keep their type, deleted ids never come back, new questions get a V01 review note", () => {
	const v1 = seeds.new_player;
	const v2 = edit("new_player", (d) => { d.questions = d.questions.filter((x) => x.id !== "favorite_team_player"); });
	assert.deepEqual(checkDefinitionChange([v1], v2), { ok: true, errors: [], warnings: [] });
	const back = edit("new_player", () => {});
	assert.deepEqual(checkDefinitionChange([v1, v2], back).errors, [{ id: "favorite_team_player", code: "id_reused" }]);
	const retyped = edit("new_player", (d) => { const m = q(d, "motivation"); m.type = "text"; });
	assert.deepEqual(checkDefinitionChange([v1], retyped).errors, [{ id: "motivation", code: "type_changed" }]);
	const added = edit("new_player", (d) => { d.questions.push({ id: "q_abcdefghij", type: "text", en: "x", ko: "x", required: false, access: "contact", maxChars: 30 }); });
	assert.deepEqual(checkDefinitionChange([v1], added), { ok: true, errors: [], warnings: [{ id: "q_abcdefghij", code: "v01_review", access: "contact" }] });
	assert.ok(codesOf(checkDefinitionChange([v1], edit("new_manager", () => {}))).includes("form_changed"));
	const used = new Set(v1.questions.map((x) => x.id));
	const id = newQuestionId(used);
	assert.match(id, /^q_[a-z2-7]{10}$/);
	let n = 0;
	const fixed = (len) => new Uint8Array(len).fill(n++ < 2 ? 0 : 1); // first two draws collide
	used.add("q_aaaaaaaaaa");
	assert.equal(newQuestionId(used, fixed), "q_bbbbbbbbbb");
});
