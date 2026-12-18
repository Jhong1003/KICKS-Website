// The homepage photo strip's swipe rules (src/lib/swipe-lock.ts).
// Run: node --test tests/swipe-lock.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { decideAxis, targetIndex } from "../src/lib/swipe-lock.ts";

test("the first move decides the direction: mostly sideways = strip, otherwise page", () => {
	assert.equal(decideAxis(0, 0), null);
	assert.equal(decideAxis(10, 4), "x");
	assert.equal(decideAxis(-10, 9), "x");
	assert.equal(decideAxis(4, 10), "y");
	assert.equal(decideAxis(5, -5), "y", "a tie scrolls the page");
});

test("settles on the next card only after a real swipe or a flick, never past the ends", () => {
	assert.equal(targetIndex(0, -20, 400, 3), 0, "short, slow: stays");
	assert.equal(targetIndex(0, -45, 400, 3), 1, "far enough left: next");
	assert.equal(targetIndex(1, 45, 400, 3), 0, "far enough right: previous");
	assert.equal(targetIndex(0, -25, 50, 3), 1, "quick flick");
	assert.equal(targetIndex(2, -200, 300, 3), 2, "no card after the last");
	assert.equal(targetIndex(0, 200, 300, 3), 0, "no card before the first");
});
