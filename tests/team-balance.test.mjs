// Team balancing (src/lib/team-balance.ts) on made-up rosters: no real
// ratings exist in this repo, on purpose.
import { test } from "node:test";
import assert from "node:assert/strict";
import { aggregateRatings, tiers, preCheck, solve, evaluate, STAGES, teamsCsv, weekStatus, boundaryTies } from "../src/lib/team-balance.ts";

const weeks = (s = "yyyyy") => [...s];
function roster(n, opts = {}) {
	const scores = opts.scores ?? Array.from({ length: n }, (_, i) => 1.5 + ((i * 7) % 7) * 0.5);
	return Array.from({ length: n }, (_, i) => ({
		index: i, name: `P${String(i + 1).padStart(2, "0")}`, newbie: (opts.newbies ?? []).includes(i),
		center: scores[i], lo: scores[i], hi: scores[i], raters: 3, disagree: false, needsRating: false,
		gk: (opts.gk ?? [0, 1, 2]).includes(i), lock: opts.locks?.[i] ?? null, avail: weeks(opts.avail?.[i]),
		pastRate: 0.9, pastTeam: opts.pastTeam?.[i] ?? null, tierOverride: null,
	}));
}

test("ratings: averaged, not rounded; disagreement flagged; newcomer default range", () => {
	const players = [["A", 0], ["B", 0], ["C", 1], ["D", 0]];
	const results = [{ who: "x", s: { 0: 3, 1: 2, 3: 4 } }, { who: "y", s: { 0: 3.5, 1: 4 } }, { who: "z", s: { 0: 4 } }];
	const r = aggregateRatings(players, results, [2, 3.5]);
	assert.equal(r[0].center, 3.5);
	assert.equal(r[0].raters, 3);
	assert.equal(r[1].disagree, true);
	assert.deepEqual([r[2].lo, r[2].hi, r[2].center], [2, 3.5, 2.75]);
	assert.equal(r[3].needsRating, true);
});

test("tiers: top T then next T by score; overrides respected", () => {
	const p = roster(9, { scores: [5, 4.5, 4.5, 4, 3.5, 3, 3, 2, 2] });
	assert.deepEqual(tiers(p, 3), [1, 1, 1, 2, 2, 2, 0, 0, 0]);
	p[8].tierOverride = 1;
	assert.deepEqual(tiers(p, 3), [1, 1, 2, 2, 2, 0, 0, 0, 1]);
});

test("boundary ties are reported", () => {
	const p = roster(9, { scores: [5, 4.5, 4, 4, 3.5, 3, 3, 2, 2] });
	assert.deepEqual(boundaryTies(p, 3).sort(), ["P03", "P04", "P06", "P07"]); // 4 = 4 across group 1|2, 3 = 3 across group 2|none
});

test("week status: confirmed 7, expected 7.5, possible below 7", () => {
	assert.equal(weekStatus(7, 7, 9), "ok");
	assert.equal(weekStatus(5, 7.6, 9), "expected");
	assert.equal(weekStatus(4, 6.4, 7), "check");
	assert.equal(weekStatus(4, 6, 6), "short");
});

test("pre-check: too many locked, two top players locked together, too few GKs", () => {
	const p = roster(9, { scores: [5, 4.5, 4, 3.5, 3, 3, 2, 2, 2], locks: { 0: 0, 1: 0 }, gk: [0] });
	const c = preCheck(p, { teams: 3 });
	assert.ok(c.some((x) => !x.fatal && /1그룹/.test(x.ko)));
	assert.ok(c.some((x) => /골키퍼/.test(x.ko)));
	const crowd = roster(9, { locks: { 0: 0, 1: 0, 2: 0, 3: 0 } });
	assert.ok(preCheck(crowd, { teams: 3 }).some((x) => x.fatal));
});

test("solve: 30 players, base rules hold and the gap is within 0.15", () => {
	const scores = Array.from({ length: 30 }, (_, i) => [5, 4.5, 4.5, 4, 4, 3.5, 3.5, 3.5, 3, 3, 3, 3, 2.5, 2.5, 2.5, 2.5, 2, 2, 2, 1.5][i % 20]);
	const p = roster(30, { scores, newbies: [20, 21, 22, 23, 24, 25, 26], gk: [3, 9, 15, 27] });
	const r = solve(p, { teams: 3, restarts: 120 });
	assert.equal(r.stage?.id, 1);
	assert.equal(r.threshold, 0.15);
	const best = r.plans[0];
	assert.deepEqual(best.broken, []);
	assert.ok(best.gap <= 0.15 + 1e-9);
	assert.deepEqual(best.summaries.map((s) => s.size), [10, 10, 10]);
	assert.deepEqual(best.summaries.map((s) => [s.top1, s.top2]), [[1, 1], [1, 1], [1, 1]]);
	assert.ok(Math.max(...best.summaries.map((s) => s.newbies)) - Math.min(...best.summaries.map((s) => s.newbies)) <= 1);
	assert.ok(best.summaries.every((s) => s.gk >= 1));
	// Seeded: the same input gives the same plans.
	assert.deepEqual(solve(p, { teams: 3, restarts: 120 }).plans[0].teams, best.teams);
});

test("solve: locked players stay; two top players locked together moves to the compensation stage", () => {
	const scores = [5, 4.8, 4.6, 4.2, 4, 3.8, ...Array(21).fill(3)];
	const p = roster(27, { scores, locks: { 0: 0, 1: 0 }, gk: [6, 7, 8] });
	const r = solve(p, { teams: 3, restarts: 120 });
	assert.ok(r.stage && r.stage.compensate, "needs the compensation stage");
	const best = r.plans[0];
	assert.ok(best.teams[0].includes(0) && best.teams[0].includes(1));
	assert.equal(best.summaries[0].top1, 2);
	assert.equal(best.summaries[0].top2, 0, "a team with two from the first group gets none from the second");
});

test("evaluate: a manual swap that breaks a rule is reported, not hidden", () => {
	const p = roster(9, { scores: [5, 4.5, 4, 3.5, 3, 3, 2, 2, 2] });
	const teams = [[0, 3, 6], [1, 4, 7], [2, 5, 8]];
	assert.deepEqual(evaluate(p, teams, { teams: 3 }, STAGES[0]).broken, []);
	const swapped = [[0, 1, 6], [3, 4, 7], [2, 5, 8]];
	assert.ok(evaluate(p, swapped, { teams: 3 }, STAGES[0]).broken.length > 0);
});

test("attendance: a week where a team can't reach 7 even if everyone unconfirmed comes", () => {
	const avail = {};
	for (let i = 0; i < 21; i++) avail[i] = "yyyyy";
	for (const i of [0, 3, 6, 9]) avail[i] = "yyynn";
	const p = roster(21, { avail });
	const teams = [[0, 3, 6, 9, 12, 15, 18], [1, 4, 7, 10, 13, 16, 19], [2, 5, 8, 11, 14, 17, 20]];
	const e = evaluate(p, teams, { teams: 3 }, STAGES[3]);
	assert.equal(e.summaries[0].weeks[3].status, "short");
	assert.equal(e.shortWeeks, 2);
});

test("CSV: team and name only", () => {
	const p = roster(4);
	const csv = teamsCsv(p, [[1, 0], [3, 2]]);
	assert.equal(csv, '﻿"팀","선수"\r\n"1팀","P01"\r\n"1팀","P02"\r\n"2팀","P03"\r\n"2팀","P04"');
	assert.ok(!/[0-9]\.[0-9]/.test(csv));
});

test("positions: defenders and attackers spread within one per team", () => {
	const scores = Array.from({ length: 27 }, (_, i) => [5, 4.5, 4.5, 4, 4, 3.5, 3.5, 3.5, 3, 3, 3, 2.5, 2.5, 2, 2, 1.5][i % 16]);
	const p = roster(27, { scores, gk: [4, 10, 20] });
	// Defenders bunched at the low end and attackers at the top, so a score-only split would cluster them.
	p.forEach((x, i) => { x.pos = i % 3 === 0 ? "FW" : i % 3 === 1 ? "DF" : "MF"; });
	const best = solve(p, { teams: 3, restarts: 120 }).plans[0];
	assert.equal(best.posIssues, 0);
	const df = best.summaries.map((s) => s.df), fw = best.summaries.map((s) => s.fw);
	assert.ok(Math.max(...df) - Math.min(...df) <= 1);
	assert.ok(Math.max(...fw) - Math.min(...fw) <= 1);
	assert.ok(best.gap <= 0.15 + 1e-9);
});

test("picks: who's-better picks become a 1–5 score in the right order and count as one rating", async () => {
	const { pickScores } = await import("../src/lib/team-balance.ts");
	// True order 0 > 1 > ... > 7; every pair picked once by two raters.
	const c = [];
	for (let a = 0; a < 8; a++) for (let b = a + 1; b < 8; b++) c.push([a, b, b - a === 1 && a % 3 === 0 ? 2 : 0]);
	const res = [{ who: "A", s: {}, c }, { who: "B", s: {}, c }];
	const { score, picks } = pickScores(8, res);
	assert.ok(picks.every((x) => x === 14));
	for (let i = 0; i < 7; i++) assert.ok(score[i] >= score[i + 1], `order ${i}`);
	assert.ok(score[0] > 4 && score[7] < 2);
	// Anchored to someone's 1–5 scores: same mean as the scores.
	const anchor = [5, 4.5, 4, 3.5, 3, 2.5, 2, 1.5];
	const anchored = pickScores(8, res, anchor).score;
	const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
	assert.ok(Math.abs(mean(anchored) - 3.25) < 0.05);
	// Combined with one rater's scores: two "ratings" per player, no re-rate flag.
	const players = Array.from({ length: 8 }, (_, i) => [`P${i}`, 0]);
	const rated = aggregateRatings(players, [{ who: "J", s: Object.fromEntries(anchor.map((v, i) => [i, v])) }, ...res], [2, 3.5]);
	assert.ok(rated.every((p) => p.raters === 2 && !p.needsRating && p.picks === 14));
	// Too few picks: no score from picks.
	assert.equal(pickScores(8, [{ who: "A", s: {}, c: [[0, 1, 0]] }]).score[0], null);
});

test("picks: one person's picks alone don't make a score", async () => {
	const { pickScores } = await import("../src/lib/team-balance.ts");
	const c = [];
	for (let a = 0; a < 6; a++) for (let b = a + 1; b < 6; b++) c.push([a, b, 0]);
	const one = pickScores(6, [{ who: "A", s: {}, c }]);
	assert.ok(one.score.every((x) => x === null));
	assert.ok(one.pickers.every((x) => x === 1));
	const two = pickScores(6, [{ who: "A", s: {}, c }, { who: "B", s: {}, c: c.slice(0, 8) }]);
	assert.ok(two.score.some((x) => x !== null));
});
