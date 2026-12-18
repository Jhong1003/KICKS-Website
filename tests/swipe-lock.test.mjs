// The homepage photo strip's swipe rules (src/lib/swipe-lock.ts).
// Run: node --test tests/swipe-lock.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { decideAxis, targetIndex, glideMs, easeOut, releaseSpeed } from "../src/lib/swipe-lock.ts";

test("the first move decides the direction: mostly sideways = strip, otherwise page", () => {
	assert.equal(decideAxis(0, 0), null);
	assert.equal(decideAxis(10, 4), "x");
	assert.equal(decideAxis(-10, 9), "x");
	assert.equal(decideAxis(4, 10), "y");
	assert.equal(decideAxis(5, -5), "y", "a tie scrolls the page");
});

test("one card at a time: a flick or a quarter card moves on, anything less goes back", () => {
	const W = 280;
	assert.equal(targetIndex(0, -50, -0.1, 3, W), 0, "short and slow: back");
	assert.equal(targetIndex(0, -80, -0.1, 3, W), 1, "past a quarter: next");
	assert.equal(targetIndex(1, 80, 0.1, 3, W), 0, "past a quarter the other way: previous");
	assert.equal(targetIndex(0, -20, -0.8, 3, W), 1, "short flick: next");
	assert.equal(targetIndex(1, -200, 0.6, 3, W), 0, "the flick's direction wins over the distance");
	assert.equal(targetIndex(0, -600, -2, 3, W), 1, "never more than one card");
	assert.equal(targetIndex(2, -200, -1, 3, W), 2, "no card after the last");
	assert.equal(targetIndex(0, 200, 1, 3, W), 0, "no card before the first");
});

test("the glide starts at the finger's speed and settles smoothly", () => {
	assert.equal(glideMs(200, 0), 360, "no speed: a steady glide");
	assert.equal(glideMs(200, 2), 300, "3 × distance / speed");
	assert.equal(glideMs(200, 10), 220, "never faster than 220 ms");
	assert.equal(glideMs(200, 0.5), 420, "never slower than 420 ms");
	assert.equal(easeOut(0), 0);
	assert.equal(easeOut(1), 1);
	assert.ok(easeOut(0.5) > 0.5, "most of the way early");
});

test("the release speed comes from the last moves; a finger that stopped has none", () => {
	assert.equal(releaseSpeed([{ t: 0, x: 200 }], 50), 0, "one point: no speed");
	assert.equal(releaseSpeed([{ t: 0, x: 200 }, { t: 100, x: 160 }], 120), -0.4, "few moves: the last two");
	assert.equal(releaseSpeed([{ t: 0, x: 300 }, { t: 150, x: 200 }, { t: 180, x: 190 }, { t: 200, x: 180 }], 210), -0.4, "only the last 100 ms");
	assert.equal(releaseSpeed([{ t: 0, x: 200 }, { t: 50, x: 150 }], 400), 0, "held still before lifting");
});
