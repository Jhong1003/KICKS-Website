// The small uniform before a team's name, and the team's one colour (src/lib/team-mark.js).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { KITS } from "../src/lib/character/outfit.js";
import { teamMark } from "../src/lib/team-mark.js";

const { kits } = JSON.parse(readFileSync(new URL("../src/data/team-kits.json", import.meta.url)));
const contrastOnWhite = (hex) => {
	const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
	return 1.05 / (0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05);
};

test("the three uniforms as chosen: a white shirt is outlined in its navy trim", () => {
	const mark = (kit) => teamMark({ A: { T1: kit } }, "A", "T1");
	assert.deepEqual(mark("white"), { body: "#ffffff", line: "#1f2a52", stripes: "#1f2a52", color: "#1f2a52" });
	assert.deepEqual(mark("blue"), { body: "#1163ad", line: "#1163ad", stripes: "#ffffff", color: "#1163ad" });
	assert.deepEqual(mark("burgundy"), { body: "#741d26", line: "#741d26", stripes: "#cca55e", color: "#741d26" });
});

test("every uniform shows on a white page, by its outline and its one colour; a vest has no mark", () => {
	for (const [code, kit] of Object.entries(KITS)) {
		const mark = teamMark({ A: { T1: code } }, "A", "T1");
		if (kit.vest) { assert.equal(mark, null, code); continue; }
		for (const colour of [mark.line, mark.color]) assert.ok(contrastOnWhite(colour) >= 4.5, `${code} ${colour}`);
	}
});

test("only teams with a uniform: FA26 keeps its squares, an unknown league, team or code has none", () => {
	for (const league of ["FA26-L1", "FA26-L2"]) for (const id of Object.keys(kits[league])) assert.equal(teamMark(kits, league, id), null, `${league} ${id}`);
	for (const id of Object.keys(kits["SP27-L1"])) assert.ok(teamMark(kits, "SP27-L1", id), id);
	for (const [data, league, id] of [[kits, "ZZ99-L1", "T1"], [kits, "SP27-L1", "T9"], [kits, "SP27-L1", null], [{ A: { T1: "nope" } }, "A", "T1"], [undefined, "A", "T1"]]) assert.equal(teamMark(data, league, id), null);
});
