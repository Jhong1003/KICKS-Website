// Which semester a schedule date belongs to, and which one the Schedule page opens.
// Run: node --test tests/schedule-season.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { seasonOf, openSeason } from "../src/lib/season.ts";

test("August–December is fall, January–July spring", () => {
	assert.equal(seasonOf("2026-08-01"), "FA26");
	assert.equal(seasonOf("2026-12-31"), "FA26");
	assert.equal(seasonOf("2027-01-02"), "SP27");
	assert.equal(seasonOf("2027-07-31"), "SP27");
});

test("opens today's semester, else the next one, else the last", () => {
	const seasons = ["FA26", "SP27"];
	assert.equal(openSeason(seasons, "2026-12-18"), "FA26");
	assert.equal(openSeason(seasons, "2027-01-01"), "SP27");
	assert.equal(openSeason(seasons, "2026-06-01"), "FA26", "before any: the first one after");
	assert.equal(openSeason(seasons, "2027-09-01"), "SP27", "after all: the last");
});
