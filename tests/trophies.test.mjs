// The Hall of Fame's trophies and poses: every award that has one can be drawn, for a season or league yet to come too.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { benchNumber, KITS } from "../src/lib/character/outfit.js";
import { blocksOf, hasTrophy, heldAt, scopeOf, sizeOf, writingOf } from "../src/lib/character/trophies.js";

const read = (at) => fs.readFileSync(new URL(`../src/${at}`, import.meta.url), "utf8");
const pack = JSON.parse(read("lib/character/pack.json"));
const awards = [...read("lib/awards.ts").match(/export type AwardKey =([^;]+);/)[1].matchAll(/"(\w+)"/g)].map((m) => m[1]);

test("every personal award has a trophy, but the one everybody can get; the champions have the cup", () => {
	assert.ok(awards.length >= 8);
	assert.deepEqual(awards.filter((award) => !hasTrophy(award)), ["champion", "participation"]);
	for (const no of ["", "gone", "constructor", "__proto__"]) assert.equal(hasTrophy(no), false, no);
});

test("a trophy: whole dots in its own size, in hands there are pictures of, on the sheet", () => {
	for (const award of awards.filter(hasTrophy)) {
		const [columns, rows] = sizeOf(award), taken = new Set();
		for (const [x, y, w, h, colour] of blocksOf(award)) {
			assert.match(colour, /^#[0-9a-f]{6}$/, award);
			for (let i = x; i < x + w; i++) for (let j = y; j < y + h; j++) {
				assert.ok(Number.isInteger(i) && i >= 0 && i < columns && Number.isInteger(j) && j >= 0 && j < rows, award);
				assert.ok(!taken.has(`${i} ${j}`), `${award}: one colour a dot`);
				taken.add(`${i} ${j}`);
			}
		}
		assert.ok(taken.size > columns * rows * 0.3, award);
		const { hands, column, row } = heldAt(award);
		assert.ok(column >= 0 && (column + columns) * 13 <= 963 && (row + rows) * 13 <= 1632, `${award}: on the characters' sheet`);
		for (const part of ["arm", "hand"]) for (const side of ["left", "right"]) assert.ok(pack[`pose-${part}-${side}-${hands}`], `${award}: ${part} ${side}`);
	}
	const hands = [...new Set(awards.filter(hasTrophy).map((award) => heldAt(award).hands))], sides = ["arm-left", "arm-right", "hand-left", "hand-right"].flatMap((part) => hands.map((h) => `${part}-${h}`));
	assert.deepEqual(Object.keys(pack).filter((name) => name.startsWith("pose-")).sort(), [...sides, "arm-thumb", "arm-two", "bench", "bench-arms", "bench-cup", "bench-hands", "bench-knees", "cut-arms", "cut-top"].map((part) => `pose-${part}`).sort(), "each pose's pictures, and no others");
});

test("what is written on it: the league only where the award is each league's; any season or league to come", () => {
	for (const award of awards.filter(hasTrophy)) {
		const each = ["golden_boot", "playmaker"].includes(award), [columns, rows] = sizeOf(award);
		assert.deepEqual([scopeOf(award, "FA26-L2"), scopeOf(award, "SP27")], [each ? "FA26 L2" : "FA26", "SP27"], award);
		for (const season of ["FA", "SP"]) for (let n = 0; n < 100; n += 9) for (const scope of [`${season}${String(n).padStart(2, "0")}`, `${season}${String(n).padStart(2, "0")}-L${(n % 9) + 1}`]) {
			const all = writingOf(award, scope);
			assert.equal(all.length, writingOf(award, scope.includes("-") ? "FA26-L1" : "FA26").length, `${award} ${scope}: no letter left out`);
			for (const { x, y, scale, d } of all) {
				assert.ok(d.startsWith("M") && scale > 0 && x > 0 && x < columns && y > 0 && y <= rows, `${award} ${scope}: every letter is there, and on the trophy`);
			}
		}
		assert.notDeepEqual(writingOf(award, "FA26"), writingOf(award, "SP27"), award);
	}
	assert.notDeepEqual(writingOf("golden_boot", "FA26-L1"), writingOf("golden_boot", "FA26-L2"));
});

test("sitting down, a uniform's number is on the thigh, a vest's is not", () => {
	for (const kit of Object.keys(KITS)) for (let number = 0; number <= 99; number++) {
		const blocks = benchNumber({ number, kit });
		assert.equal(blocks.length > 0, !kit.startsWith("vest-"), `${kit} ${number}`);
		for (const [x, y, size] of blocks) assert.ok(x >= 690 && x + size <= 830 && y >= 1110 && y + size <= 1215, `${kit} ${number}: ${x} ${y}`);
	}
	assert.deepEqual(benchNumber({ number: null, kit: "white" }), []);
});
