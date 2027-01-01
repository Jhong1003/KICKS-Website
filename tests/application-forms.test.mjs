// Application A: the four form definitions (src/lib/application/forms.js) and their
// shared checks (validate.js), against the approved spec and decisions D1–D8.
// Made-up answers only. Run: node --test tests/application-forms.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FORMS, FORM_CODES, COMMON_IDS, OPTIONS, LIMITS, ACCESS, DEFINITION_VERSION, OPEN_FIELD, UI, ERRORS, PRIVACY, CLUB_EMAIL, RETURNING_OPINION_NOTE } from "../src/lib/application/forms.js";
import {
	countChars, cleanText, seasonStart, graduationYears, termAllowed, formQuestions, isVisible, formAvailability,
	validateApplication, validateQuestions,
} from "../src/lib/application/validate.js";

const OPEN = { player: "open", returning_player: "open", pr: "open", club: "open", match: "open" };
const CTX = { season: "SP27", phase: "before", status: OPEN };

const BASIC = {
	korean_name: { text: "테스트" },
	english_name: "Test Applicant",
	email: "applicant@example.test",
	kakao_id: "test_kakao_01",
	major: "Statistics",
	academic_level: { choice: "junior" },
	graduation_term: { term: "spring", year: 2028 },
};
const VALID = {
	new_player: {
		...BASIC,
		primary_position: { choice: "mf" },
		soccer_experience: { choices: ["casual"] },
		self_rated_skill: { choice: "3" },
		match_availability: { choice: "four" },
		open_field_availability: { choice: "yes" },
		motivation: "가상 답변",
		discovery_source: { choice: "friends" },
		expectations: { choices: ["friends"] },
	},
	new_manager: {
		...BASIC,
		discovery_source: { choice: "instagram" },
		preferred_teams: { choices: ["club"] },
		motivation: "가상 답변",
		activity_availability: { choice: "three" },
		off_match_availability: { choice: "yes" },
		desired_activity_type: { choice: "manager_only" },
	},
	returning_player: { ...BASIC, match_availability: { choice: "four" }, open_field_availability: { choice: "no" } },
	returning_manager: {
		...BASIC,
		preferred_teams: { choices: ["match"] },
		activity_availability: { choice: "four" },
		off_match_availability: { choice: "depends" },
		desired_activity_type: { choice: "dual" },
	},
};
const check = (form, answers, ctx = CTX) => validateApplication(form, answers, ctx);
const codes = (r) => r.errors.map((e) => `${e.id}:${e.code}`);

// ── Definitions ──────────────────────────────────────────────────────────────────

test("four forms: 18+1 / 14+1 / 12 / 14, common seven first and in order", () => {
	const counts = Object.fromEntries(FORM_CODES.map((c) => {
		const qs = FORMS[c].questions;
		return [c, [qs.filter((q) => !q.conditional).length, qs.filter((q) => q.conditional).length]];
	}));
	assert.deepEqual(counts, { new_player: [18, 1], new_manager: [14, 1], returning_player: [12, 0], returning_manager: [14, 0] });
	assert.deepEqual([...COMMON_IDS], ["korean_name", "english_name", "email", "kakao_id", "major", "academic_level", "graduation_term"]);
	for (const c of FORM_CODES) {
		assert.deepEqual(FORMS[c].questions.slice(0, 7).map((q) => q.id), [...COMMON_IDS], c);
		assert.equal(FORMS[c].base, counts[c][0]);
		assert.equal(FORMS[c].conditional, counts[c][1]);
	}
});

test("question ids per form are fixed (nothing added or dropped)", () => {
	const ids = (c) => FORMS[c].questions.slice(7).map((q) => q.id);
	assert.deepEqual(ids("new_player"), [
		"primary_position", "secondary_positions", "soccer_experience", "self_rated_skill", "favorite_team_player",
		"match_availability", "open_field_availability", "open_field_absence_reason", "motivation", "discovery_source",
		"expectations", "additional_info",
	]);
	assert.deepEqual(ids("new_manager"), [
		"discovery_source", "preferred_teams", "has_camera", "motivation", "activity_availability", "off_match_availability",
		"desired_activity_type", "additional_info",
	]);
	assert.deepEqual(ids("returning_player"), ["match_availability", "open_field_availability", "previous_satisfaction", "improvement_feedback", "additional_info"]);
	assert.deepEqual(ids("returning_manager"), [
		"preferred_teams", "activity_availability", "off_match_availability", "desired_activity_type", "previous_satisfaction",
		"improvement_feedback", "additional_info",
	]);
	for (const c of FORM_CODES) assert.equal(new Set(FORMS[c].questions.map((q) => q.id)).size, FORMS[c].questions.length, c);
	assert.equal(FORMS.new_manager.questions.some((q) => q.id === "open_field_availability"), false, "managers: no Open Field");
	assert.equal(FORMS.returning_manager.questions.some((q) => q.id === "open_field_availability"), false);
});

test("required / optional as in the spec", () => {
	const optional = (c) => FORMS[c].questions.filter((q) => !q.required).map((q) => q.id);
	assert.deepEqual(optional("new_player"), ["secondary_positions", "favorite_team_player", "additional_info"]);
	assert.deepEqual(optional("new_manager"), ["has_camera", "additional_info"]);
	assert.deepEqual(optional("returning_player"), ["previous_satisfaction", "improvement_feedback", "additional_info"]);
	assert.deepEqual(optional("returning_manager"), ["previous_satisfaction", "improvement_feedback", "additional_info"]);
});

test("every question and choice has both languages; choice codes unique", () => {
	for (const c of FORM_CODES) {
		assert.ok(FORMS[c].en && FORMS[c].ko);
		for (const q of FORM_CODES.flatMap((f) => FORMS[f].questions)) {
			assert.ok(q.en?.trim() && q.ko?.trim(), q.id);
			if (q.options) assert.ok(OPTIONS[q.options], `${q.id} options`);
		}
	}
	for (const [name, list] of Object.entries(OPTIONS)) {
		assert.equal(new Set(list.map((o) => o.code)).size, list.length, name);
		for (const o of list) assert.ok(o.code && o.en?.trim() && o.ko?.trim(), `${name}.${o.code}`);
	}
	for (const form of ["new_player", "returning_player"]) for (const p of ["before", "after"]) assert.ok(OPEN_FIELD[form][p].en && OPEN_FIELD[form][p].ko);
	for (const [k, v] of Object.entries({ ...UI, ...ERRORS })) assert.ok(v.en && v.ko, k);
	assert.equal(DEFINITION_VERSION, "SP27-1");
});

test("D8: who may read each answer (general / contact / academic / returning opinion)", () => {
	const byAccess = {};
	for (const q of FORM_CODES.flatMap((c) => FORMS[c].questions)) {
		assert.ok(Object.values(ACCESS).includes(q.access), `${q.id} has an access level`);
		(byAccess[q.access] ??= new Set()).add(q.id);
	}
	assert.deepEqual([...byAccess.contact].sort(), ["email", "kakao_id"]);
	assert.deepEqual([...byAccess.academic].sort(), ["academic_level", "graduation_term", "major"]);
	assert.deepEqual([...byAccess.returning_opinion].sort(), ["improvement_feedback", "previous_satisfaction"]);
	assert.ok(byAccess.general.has("korean_name") && byAccess.general.has("motivation"));
	const noScore = FORM_CODES.flatMap((c) => FORMS[c].questions).filter((q) => q.noScore).map((q) => q.id);
	assert.deepEqual([...new Set(noScore)].sort(), ["has_camera", "previous_satisfaction", "self_rated_skill"]);
});

test("D1, D2: text limits", () => {
	assert.deepEqual({ ...LIMITS }, { korean_name: 50, english_name: 50, email: 254, kakao_id: 50, major: 100, favorite_team_player: 100, other: 200, reason: 500, long: 1000 });
	const q = (c, id) => FORMS[c].questions.find((x) => x.id === id);
	assert.equal(q("new_player", "motivation").maxChars, 1000);
	assert.equal(q("new_player", "open_field_absence_reason").maxChars, 500);
	for (const c of ["returning_player", "returning_manager"]) assert.equal(q(c, "improvement_feedback").maxChars, 1000);
});

test("the shared code is pure: no DOM, storage, network or Node APIs", () => {
	for (const f of ["forms.js", "validate.js"]) {
		const src = readFileSync(new URL(`../src/lib/application/${f}`, import.meta.url), "utf8").replace(/\/\/.*$/gm, "");
		assert.doesNotMatch(src, /\b(document|window|localStorage|sessionStorage|indexedDB|fetch|XMLHttpRequest|process|require)\b|from "node:/, f);
	}
});

// ── D7: counting ─────────────────────────────────────────────────────────────────

test("D7: length in Unicode code points", () => {
	assert.equal(countChars("가나다"), 3);
	assert.equal(countChars("abc"), 3);
	assert.equal(countChars("😀"), 1); // 2 UTF-16 units
	assert.equal(countChars("👍🏽"), 2); // emoji + skin tone
	assert.equal(countChars("👨‍👩‍👧"), 5); // ZWJ family: 3 people + 2 joiners
	assert.equal(countChars("é"), 2); // e + combining accent
	assert.equal(cleanText("  a\r\nb  "), "a\nb");
	const motivation = (text) => check("new_player", { ...VALID.new_player, motivation: text });
	assert.equal(motivation("가".repeat(1000)).ok, true);
	assert.deepEqual(codes(motivation("가".repeat(1001))), ["motivation:too_long"]);
	assert.equal(motivation("😀".repeat(1000)).ok, true, "1000 emoji = 1000, though 2000 UTF-16 units");
	assert.deepEqual(codes(motivation("😀".repeat(1001))), ["motivation:too_long"]);
	assert.equal(motivation("👍🏽".repeat(500)).ok, true);
	assert.deepEqual(codes(motivation("👍🏽".repeat(500) + "a")), ["motivation:too_long"]);
	assert.equal(motivation(`  ${"a".repeat(1000)}\n `).ok, true, "ends trimmed before counting");
});

test("D1/D2 boundaries: names 50, email 254, Kakao 50, major/favorite 100, Other 200, reason 500", () => {
	const at = (form, patch) => check(form, { ...VALID[form], ...patch });
	assert.equal(at("new_player", { english_name: "a".repeat(50), korean_name: { text: "가".repeat(50) } }).ok, true);
	assert.deepEqual(codes(at("new_player", { english_name: "a".repeat(51) })), ["english_name:too_long"]);
	assert.deepEqual(codes(at("new_player", { korean_name: { text: "가".repeat(51) } })), ["korean_name:too_long"]);
	assert.equal(at("new_player", { email: `${"a".repeat(241)}@example.test` }).ok, true); // 254
	assert.deepEqual(codes(at("new_player", { email: `${"a".repeat(242)}@example.test` })), ["email:too_long"]);
	assert.deepEqual(codes(at("new_player", { kakao_id: "k".repeat(51) })), ["kakao_id:too_long"]);
	assert.equal(at("new_player", { major: "m".repeat(100), favorite_team_player: "f".repeat(100) }).ok, true);
	assert.deepEqual(codes(at("new_player", { major: "m".repeat(101), favorite_team_player: "f".repeat(101) })), ["major:too_long", "favorite_team_player:too_long"]);
	assert.equal(at("new_player", { discovery_source: { choice: "other", otherText: "기".repeat(200) } }).ok, true);
	assert.deepEqual(codes(at("new_player", { discovery_source: { choice: "other", otherText: "기".repeat(201) } })), ["discovery_source:too_long"]);
	assert.equal(at("new_player", { open_field_availability: { choice: "no" }, open_field_absence_reason: "사".repeat(500) }).ok, true);
	assert.deepEqual(codes(at("new_player", { open_field_availability: { choice: "no" }, open_field_absence_reason: "사".repeat(501) })), ["open_field_absence_reason:too_long"]);
});

// ── Valid forms and the normalized result ────────────────────────────────────────

test("a complete made-up application passes for each form, normalized", () => {
	for (const c of FORM_CODES) {
		const r = check(c, VALID[c]);
		assert.equal(r.ok, true, `${c}: ${codes(r)}`);
		assert.equal(r.data.form, c);
		assert.equal(r.data.version, DEFINITION_VERSION);
		assert.equal("openFieldPhase" in r.data, c.endsWith("player"));
	}
	const r = check("new_player", { ...VALID.new_player, english_name: "  Spaced  ", expectations: { choices: ["events", "skills"] } });
	assert.equal(r.data.answers.english_name, "Spaced");
	assert.deepEqual(r.data.answers.expectations, { choices: ["skills", "events"] }, "kept in option order");
	assert.equal("favorite_team_player" in r.data.answers, false, "unanswered optional left out");
});

// ── Required, types, unknown ids and codes ───────────────────────────────────────

test("required: missing or whitespace-only answers", () => {
	assert.deepEqual(codes(check("returning_player", {})), [
		"korean_name:required", "english_name:required", "email:required", "kakao_id:required", "major:required",
		"academic_level:required", "graduation_term:required", "match_availability:required", "open_field_availability:required",
	]);
	assert.deepEqual(codes(check("returning_player", { ...VALID.returning_player, english_name: " \n\t ", motivation: undefined })), ["english_name:required"]);
	assert.deepEqual(codes(check("new_player", { ...VALID.new_player, soccer_experience: { choices: [] } })), ["soccer_experience:required"]);
	assert.deepEqual(codes(check("new_player", { ...VALID.new_player, primary_position: { choice: "" } })), ["primary_position:required"]);
	assert.deepEqual(codes(check("new_player", { ...VALID.new_player, email: "not-an-email" })), ["email:invalid_email"]);
});

test("unknown questions, codes and shapes are refused, never ignored", () => {
	assert.deepEqual(codes(check("returning_player", { ...VALID.returning_player, discovery_source: { choice: "friends" } })), ["discovery_source:unknown_field"]);
	assert.deepEqual(codes(check("returning_player", { ...VALID.returning_player, nationality: "x" })), ["nationality:unknown_field"]);
	assert.deepEqual(codes(check("new_player", { ...VALID.new_player, primary_position: { choice: "striker" } })), ["primary_position:invalid_choice"]);
	assert.deepEqual(codes(check("new_player", { ...VALID.new_player, expectations: { choices: ["friends", "money"] } })), ["expectations:invalid_choice"]);
	assert.deepEqual(codes(check("new_player", { ...VALID.new_player, expectations: { choices: ["friends", "friends"] } })), ["expectations:invalid_value"]);
	assert.deepEqual(codes(check("new_player", { ...VALID.new_player, primary_position: { choice: "mf", extra: 1 } })), ["primary_position:invalid_value"]);
	assert.deepEqual(codes(check("new_player", { ...VALID.new_player, primary_position: "mf" })), ["primary_position:invalid_value"]);
	assert.deepEqual(codes(check("new_player", { ...VALID.new_player, motivation: 42 })), ["motivation:invalid_value"]);
	assert.deepEqual(codes(check("new_player", { ...VALID.new_player, self_rated_skill: { choice: "6" } })), ["self_rated_skill:invalid_choice"]);
	assert.deepEqual(codes(check("new_player", [])), ["null:invalid_value"]);
	assert.equal(check("nope", {}).ok, false);
});

// ── Korean name, Other, positions, experience ────────────────────────────────────

test("Korean name: a name or 'Not applicable'", () => {
	assert.deepEqual(check("returning_player", { ...VALID.returning_player, korean_name: { notApplicable: true } }).data.answers.korean_name, { notApplicable: true });
	assert.deepEqual(check("returning_player", { ...VALID.returning_player, korean_name: { notApplicable: true, text: "무시" } }).data.answers.korean_name, { notApplicable: true });
	assert.deepEqual(codes(check("returning_player", { ...VALID.returning_player, korean_name: { notApplicable: false, text: "  " } })), ["korean_name:required"]);
	assert.deepEqual(codes(check("returning_player", { ...VALID.returning_player, korean_name: { notApplicable: "yes" } })), ["korean_name:invalid_value"]);
});

test("Other: description optional, kept only with Other chosen", () => {
	const r = (patch) => check("new_player", { ...VALID.new_player, ...patch });
	assert.deepEqual(r({ discovery_source: { choice: "other" } }).data.answers.discovery_source, { choice: "other" });
	assert.deepEqual(r({ discovery_source: { choice: "friends", otherText: "버려짐" } }).data.answers.discovery_source, { choice: "friends" });
	assert.deepEqual(r({ expectations: { choices: ["other"], otherText: " 기타 설명 " } }).data.answers.expectations, { choices: ["other"], otherText: "기타 설명" });
	assert.deepEqual(r({ academic_level: { choice: "other", otherText: "편입" } }).data.answers.academic_level, { choice: "other", otherText: "편입" });
});

test("positions: no repeat of the primary; experience: 'none' alone", () => {
	const r = (patch) => check("new_player", { ...VALID.new_player, ...patch });
	assert.deepEqual(codes(r({ primary_position: { choice: "gk" }, secondary_positions: { choices: ["df", "gk"] } })), ["secondary_positions:duplicate_position"]);
	assert.equal(r({ primary_position: { choice: "gk" }, secondary_positions: { choices: ["df"] } }).ok, true);
	assert.deepEqual(codes(r({ soccer_experience: { choices: ["none", "casual"] } })), ["soccer_experience:exclusive_choice"]);
	assert.equal(r({ soccer_experience: { choices: ["none"] } }).ok, true);
	assert.equal(r({ soccer_experience: { choices: ["casual", "club", "competitive"] } }).ok, true);
});

// ── D3, D4: graduation ───────────────────────────────────────────────────────────

test("D3: graduation term from the recruiting semester to +6 years, or fully undecided", () => {
	assert.deepEqual(seasonStart("SP27"), { year: 2027, term: "spring" });
	assert.deepEqual(graduationYears("SP27"), [2027, 2028, 2029, 2030, 2031, 2032, 2033]);
	assert.deepEqual(graduationYears("FA28"), [2028, 2029, 2030, 2031, 2032, 2033, 2034], "follows the season setting");
	assert.equal(termAllowed("SP27", 2027, "spring"), true, "the current semester is allowed");
	assert.equal(termAllowed("FA27", 2027, "summer"), false, "a past term is not");
	assert.equal(termAllowed("FA27", 2027, "fall"), true);
	assert.equal(termAllowed("SP27", 2033, "fall"), true);
	assert.equal(termAllowed("SP27", 2034, "spring"), false);
	assert.equal(termAllowed("SP27", 2026, "fall"), false);
	const g = (value, season = "SP27") => check("returning_player", { ...VALID.returning_player, graduation_term: value }, { ...CTX, season });
	assert.deepEqual(g({ undecided: true }).data.answers.graduation_term, { undecided: true });
	assert.deepEqual(codes(g({ undecided: true, year: 2028 })), ["graduation_term:invalid_value"], "undecided = no year, no term");
	assert.deepEqual(codes(g({ undecided: true, term: "fall" })), ["graduation_term:invalid_value"]);
	assert.deepEqual(codes(g({ term: "fall" })), ["graduation_term:required"]);
	assert.deepEqual(codes(g({ term: "undecided", year: 2028 })), ["graduation_term:out_of_range"]);
	assert.deepEqual(codes(g({ term: "winter", year: 2028 })), ["graduation_term:out_of_range"]);
	assert.deepEqual(codes(g({ term: "fall", year: 2034 })), ["graduation_term:out_of_range"]);
	assert.deepEqual(codes(g({ term: "spring", year: 2027 }, "FA27")), ["graduation_term:out_of_range"]);
	assert.deepEqual(g({ term: "fall", year: "2029" }).data.answers.graduation_term, { term: "fall", year: 2029 });
	assert.equal(OPTIONS.academic_level.some((o) => /graduat(ed|e alum)/i.test(o.en) && o.code !== "graduate"), false, "no 'already graduated' choice");
});

test("D4: exchange-student note text", () => {
	const g = FORMS.new_player.questions.find((q) => q.id === "graduation_term");
	assert.equal(g.noteIf, "exchange");
	assert.equal(g.noteKo, "교환학생의 경우, UIUC 교환 기간이 끝나는 학기를 선택해 주세요.");
	assert.equal(g.noteEn, "If you are an exchange student, please select the term your exchange program at UIUC ends.");
});

// ── D5: Open Field ───────────────────────────────────────────────────────────────

test("D5: new player Open Field — reason before (No / Depends) and after (No), 500 max", () => {
	const np = (patch, phase = "before") => check("new_player", { ...VALID.new_player, ...patch }, { ...CTX, phase });
	assert.deepEqual(codes(np({ open_field_availability: { choice: "depends" } })), ["open_field_absence_reason:required"]);
	assert.deepEqual(codes(np({ open_field_availability: { choice: "no" } })), ["open_field_absence_reason:required"]);
	const yes = np({ open_field_availability: { choice: "yes" }, open_field_absence_reason: "숨겨진 답변" });
	assert.equal(yes.ok, true);
	assert.equal("open_field_absence_reason" in yes.data.answers, false, "hidden answer dropped");
	// After the event: attended yes / no only.
	assert.deepEqual(codes(np({ open_field_availability: { choice: "depends" } }, "after")), ["open_field_availability:invalid_choice"]);
	assert.deepEqual(codes(np({ open_field_availability: { choice: "no" } }, "after")), ["open_field_absence_reason:required"]);
	const after = np({ open_field_availability: { choice: "no" }, open_field_absence_reason: "가상 사유" }, "after");
	assert.equal(after.ok, true);
	assert.equal(after.data.openFieldPhase, "after");
	assert.equal(np({ open_field_availability: { choice: "yes" } }, "after").ok, true);
	const q = formQuestions("new_player", { phase: "after" }).find((x) => x.id === "open_field_availability");
	assert.equal(q.ko, "Open Field에 참여하셨나요?");
	assert.equal(formQuestions("new_player", { phase: "after" }).find((x) => x.id === "open_field_absence_reason").ko, "Open Field에 참여하지 못한 이유를 알려주세요.");
});

test("D5: returning player Open Field — required question, never a reason", () => {
	const rp = (patch, phase = "before") => check("returning_player", { ...VALID.returning_player, ...patch }, { ...CTX, phase });
	assert.equal(rp({ open_field_availability: { choice: "no" } }).ok, true);
	assert.equal(rp({ open_field_availability: { choice: "depends" } }).ok, true);
	assert.deepEqual(codes(rp({ open_field_availability: { choice: "no" }, open_field_absence_reason: "x" })), ["open_field_absence_reason:unknown_field"]);
	assert.equal(rp({ open_field_availability: { choice: "no" } }, "after").ok, true);
	assert.deepEqual(codes(rp({ open_field_availability: { choice: "depends" } }, "after")), ["open_field_availability:invalid_choice"]);
	assert.match(formQuestions("returning_player", { phase: "after" })[8].ko, /참여하셨나요/);
});

// ── Managers: teams, camera, closing ─────────────────────────────────────────────

test("PR camera: only with PR chosen, optional, dropped otherwise", () => {
	const nm = (patch) => check("new_manager", { ...VALID.new_manager, ...patch });
	assert.equal("has_camera" in nm({ has_camera: { choice: "yes" } }).data.answers, false);
	assert.deepEqual(nm({ preferred_teams: { choices: ["pr", "club"] }, has_camera: { choice: "no" } }).data.answers.has_camera, { choice: "no" });
	assert.equal(nm({ preferred_teams: { choices: ["pr"] } }).ok, true, "camera stays optional");
	const camera = FORMS.new_manager.questions.find((q) => q.id === "has_camera");
	assert.equal(isVisible(camera, { preferred_teams: { choices: ["match"] } }, CTX), false);
	assert.equal(isVisible(camera, { preferred_teams: { choices: ["pr"] } }, CTX), true);
});

test("recruiting state: closed teams still selectable, all closed = form closed", () => {
	const prClosed = { ...CTX, status: { ...OPEN, pr: "closed" } };
	assert.equal(formAvailability("new_manager", prClosed.status), "open");
	assert.equal(check("new_manager", { ...VALID.new_manager, preferred_teams: { choices: ["pr"] } }, prClosed).ok, true);
	const allClosed = { ...OPEN, pr: "closed", club: "closed", match: "closed" };
	for (const c of ["new_manager", "returning_manager"]) {
		assert.equal(formAvailability(c, allClosed), "closed");
		assert.deepEqual(codes(check(c, VALID[c], { ...CTX, status: allClosed })), ["null:form_closed"]);
	}
	assert.equal(formAvailability("new_player", allClosed), "open", "player recruiting is separate");
	assert.equal(formAvailability("new_player", { ...OPEN, player: "closed" }), "closed");
	assert.equal(formAvailability("returning_player", { ...OPEN, player: "scheduled" }), "open", "the returning player form has its own switch");
	assert.equal(formAvailability("returning_player", { ...OPEN, returning_player: "scheduled" }), "scheduled");
	assert.equal(formAvailability("new_player", { ...OPEN, returning_player: "closed" }), "open");
	assert.equal(formAvailability("new_player", { returning_player: "open" }), "closed", "a switch that isn't there is not open");
	assert.equal(formAvailability("returning_player", { player: "open" }), "closed");
	assert.equal(formAvailability("new_manager", { player: "open", pr: "scheduled", club: "closed", match: "closed" }), "scheduled");
	assert.equal(formAvailability("new_player", { ...OPEN, paused: true }), "paused");
	assert.deepEqual(codes(check("new_player", VALID.new_player, { ...CTX, status: { ...OPEN, paused: true } })), ["null:form_closed"]);
	assert.equal(formAvailability("new_player", undefined), "closed", "no status = not open");
});

test("checking one step only reports that step's questions", () => {
	const errs = validateQuestions("new_player", COMMON_IDS, { ...BASIC, motivation: undefined }, CTX);
	assert.deepEqual(errs, []);
	const errs2 = validateQuestions("new_player", ["motivation", "primary_position"], { ...BASIC }, CTX);
	assert.deepEqual(errs2.map((e) => e.id), ["primary_position", "motivation"]);
});

test("V01 privacy notice: both languages, one short line on screen, the decided facts under Details", () => {
	for (const k of ["title", "summary", "more"]) assert.ok(PRIVACY[k].en?.trim() && PRIVACY[k].ko?.trim(), k);
	assert.equal(PRIVACY.items.length, 11);
	for (const item of PRIVACY.items) for (const lang of ["en", "ko"]) {
		assert.equal(item[lang].length, 2, lang);
		assert.ok(item[lang][0].trim() && item[lang][1].trim(), item.en[0]);
	}
	// The line on screen (operator, 2026-12-18): who sees it, deleted after a set period, where to ask.
	for (const lang of ["en", "ko"]) {
		const line = PRIVACY.summary[lang];
		assert.ok(line.includes(CLUB_EMAIL), `${lang}: the club email in the line`);
		assert.ok(line.length <= 140, `${lang}: one short line (${line.length})`);
	}
	assert.match(PRIVACY.summary.ko, /운영진만/);
	assert.match(PRIVACY.summary.en, /Only KICKS staff/);
	const details = (lang) => PRIVACY.items.map((i) => i[lang].join(" ")).join(" ");
	for (const lang of ["en", "ko"]) {
		const text = details(lang);
		assert.ok(text.includes(CLUB_EMAIL), `${lang}: the club email under Details`);
		assert.match(text, /90/, `${lang}: backups up to 90 days`);
		assert.match(text, /30/, `${lang}: automatic recovery records up to 30 days`);
		assert.match(text, /UIN/, `${lang}: UIN and NetID not asked for`);
		assert.match(text, /NetID/);
	}
	// Who can see it (operator's wording, 2026-12-22): KICKS staff only, one plain line. The
	// The returning-opinion note (returning forms) names the same readers: KICKS staff (2026-12-22).
	const who = PRIVACY.items.find((i) => i.en[0] === "Who can see it");
	assert.equal(who.ko[1], "지원서 내용은 KICKS 운영진만 봅니다.");
	assert.equal(who.en[1], "Your application is viewed only by KICKS staff (officers and managers).");
	assert.match(RETURNING_OPINION_NOTE.en, /only to KICKS staff/);
	assert.match(RETURNING_OPINION_NOTE.ko, /KICKS 운영진만/);
	assert.match(details("ko"), /6개월/);
	assert.match(details("ko"), /1년/);
	assert.match(details("ko"), /선발/, "ko: what it is used for");
	assert.match(details("en"), /6 months/);
	assert.match(details("en"), /1 year/);
	assert.match(details("en"), /select KICKS players and managers/, "en: what it is used for");
	assert.equal(CLUB_EMAIL, "kicks.uiuc@gmail.com");
	assert.match(details("ko"), /접수 확인 메일.*Google/, "ko: the receipt e-mail goes through Google");
	assert.match(details("en"), /Confirmation email.*Google/, "en: the receipt e-mail goes through Google");
	// The opinions are read by every staff member since 2026-12-22.
	assert.doesNotMatch(RETURNING_OPINION_NOTE.ko, /임원진/, "the note no longer limits the opinions to the board");
	assert.ok(UI.sensitiveHelp.en.includes("UIN") && UI.sensitiveHelp.ko.includes("UIN"));
	assert.equal("privacyDraft" in UI, false, "the draft placeholder is gone");
});

test("V01: no question asks for a UIN, NetID or student ID", () => {
	for (const q of FORM_CODES.flatMap((c) => FORMS[c].questions)) {
		assert.doesNotMatch(`${q.id} ${q.en} ${q.ko}`, /\b(uin|netid)\b|student id|학번/i, q.id);
	}
});
