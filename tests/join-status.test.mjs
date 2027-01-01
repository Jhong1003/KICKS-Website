// The Player card on /join (src/lib/join-status.js): what it says for each pair of states.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { playerCard } from "../src/lib/join-status.js";

const card = (player_status, returning_player_status) => playerCard({ season: "SP27", player_status, ...(returning_player_status ? { returning_player_status } : {}) });

test("the same for both: one status line; the button is the new players'", () => {
	assert.deepEqual(card("upcoming", "upcoming"), {
		button: "soon", link: false, note: null, summary: "player applications open soon",
		status: { en: "SP27 applications open soon", ko: "SP27 모집 예정" },
	});
	assert.deepEqual(card("upcoming"), card("upcoming", "upcoming"), "left out = not open yet");
	assert.deepEqual([card("open", "open").status.ko, card("open", "open").link, card("open", "open").button], ["SP27 지원 시작", true, "new"]);
	assert.deepEqual([card("closed", "closed").status.ko, card("closed", "closed").link, card("closed", "closed").button], ["모집 마감", false, "off"]);
});

test("only the returning player form open: it is linked, and the button says where new players stand", () => {
	for (const [fresh, button, ko, en] of [["upcoming", "soon", "모집 예정", "open soon"], ["closed", "off", "모집 마감", "closed"]]) {
		const c = card(fresh, "open");
		assert.deepEqual([c.button, c.link, c.note], [button, true, null]);
		assert.equal(c.status.ko, `SP27 기존 선수 지원 시작 · 신규 선수 ${ko}`);
		assert.equal(c.status.en, `SP27 returning player applications open · New player applications ${en}`);
		assert.equal(c.summary, `returning player applications open, new player applications ${en}`);
	}
});

test("only the new player form open (or its waitlist): returning players are told, with no link to a form that isn't open", () => {
	for (const [returning, ko, told] of [["upcoming", "모집 예정", "haven't opened yet"], ["closed", "모집 마감", "are closed"]]) {
		const c = card("open", returning);
		assert.deepEqual([c.button, c.link], ["new", false]);
		assert.equal(c.status.ko, `SP27 신규 선수 지원 시작 · 기존 선수 ${ko}`);
		assert.equal(c.note.en, `Played with KICKS before? Returning player applications ${told}.`);
	}
	assert.equal(card("waitlist", "upcoming").status.en, "SP27 new player waitlist open · Returning player applications open soon");
	const list = card("waitlist", "closed");
	assert.deepEqual([list.button, list.link, list.status.ko, list.note.ko], ["new", false, "SP27 신규 선수 대기명단 접수 중 · 기존 선수 모집 마감", "KICKS에서 뛴 적이 있나요? 기존 선수 모집은 마감되었습니다."]);
	const both = card("waitlist", "open");
	assert.deepEqual([both.button, both.link, both.note, both.status.ko], ["new", true, null, "SP27 기존 선수 지원 시작 · 신규 선수 대기명단 접수 중"]);
});

test("every pair: the button opens the new player form only while it takes applications, the link the returning one only while open", () => {
	for (const fresh of ["upcoming", "open", "waitlist", "closed"]) for (const returning of ["upcoming", "open", "closed"]) {
		const c = card(fresh, returning), name = `${fresh}/${returning}`;
		assert.equal(c.button, { upcoming: "soon", open: "new", waitlist: "new", closed: "off" }[fresh], name);
		assert.equal(c.link, returning === "open", name);
		assert.ok(!(c.link && c.note), `${name}: linked or told, not both`);
		if (fresh !== returning) for (const words of [c.status.ko, c.status.en.toLowerCase(), c.summary]) assert.match(words, /(신규 선수.*기존 선수|기존 선수.*신규 선수|new player.*returning player|returning player.*new player)/, name);
	}
});

test("recruitment.json holds states the card knows", () => {
	playerCard(JSON.parse(readFileSync(new URL("../src/data/recruitment.json", import.meta.url), "utf8")));
	for (const bad of [["maybe", "open"], ["open", "waitlist"], ["open", "soon"]]) assert.throws(() => card(...bad), /unknown status/);
});
