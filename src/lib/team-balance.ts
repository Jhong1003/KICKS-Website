// Team balancing for the staff page /rate/balance (see AGENTS.md, "Team balance").
//
// Pure functions only, so tests/team-balance.test.mjs can run them on made-up
// rosters. Ratings come from /api/ratings with the staff key and are never
// stored in this repo.
//
// How a plan is chosen:
//  1. Hard rules, never relaxed: team sizes differ by at most one, locked
//     players stay where they were put.
//  2. Base rules: newcomers differ by at most one between teams, the top
//     group (top T by score, T = team count) and the second group (next T)
//     go one per team, every team has a player who said they can play GK.
//  3. If no plan keeps the team-average gap within 0.15, relax in this order
//     (each stage first at 0.15, then 0.25): newcomer split may differ by two,
//     top groups may go 2·1·0 with the second group compensating (a team with
//     two from the first group gets none from the second), GK rule dropped.
//  4. Among plans that pass, compare: average gap (in 0.05 steps), gap in the
//     summed scores of each team's top-six players, weeks that need an
//     attendance check, newcomer uncertainty, teammates repeated from last league.

export type Avail = "y" | "n" | "?";

/** One rater's result as /api/ratings returns it: scores keyed by player index. */
export interface RaterResult {
	who: string;
	s: Record<string, number>;
	/** "Who's better?" picks: [a, b, 0 = a better | 1 = b better | 2 = about the same]. */
	c?: [number, number, number][];
}

/** A player needs this many picks before the picks turn into a score. */
export const MIN_PICKS = 3;
/** ...and picks from at least this many different people. */
export const MIN_PICKERS = 2;

/**
 * Turn everyone's "who's better?" picks into a 1–5 score per player (null when
 * a player has fewer than MIN_PICKS picks). Bradley–Terry strengths, with a
 * same-as-average pick for each player so a few picks can't run away. The
 * strengths are put on the 1–5 scale using the 1–5 scores where they exist
 * (same mean and spread); with no scores, mean 3 and spread 1.
 */
export function pickScores(n: number, results: RaterResult[], anchor: (number | null)[] = []): { score: (number | null)[]; picks: number[]; pickers: number[] } {
	const games: [number, number, number][] = [];
	const by: Set<number>[] = Array.from({ length: n }, () => new Set());
	results.forEach((r, k) => {
		for (const [a, b, w] of r.c ?? []) {
			if (a >= 0 && b >= 0 && a < n && b < n && a !== b) { games.push([a, b, w]); by[a].add(k); by[b].add(k); }
		}
	});
	const picks = Array(n).fill(0);
	for (const [a, b] of games) { picks[a]++; picks[b]++; }
	const pickers = by.map((x) => x.size);
	const enough = (i: number) => picks[i] >= MIN_PICKS && pickers[i] >= MIN_PICKERS;
	if (!games.length) return { score: Array(n).fill(null), picks, pickers };
	// MM updates on strengths p (theta = log p); index n is the "average player" prior.
	const p = Array(n + 1).fill(1);
	const all: [number, number, number][] = [...games, ...Array.from({ length: n }, (_, i) => [i, n, 2] as [number, number, number])];
	for (let it = 0; it < 300; it++) {
		const wins = Array(n + 1).fill(0), denom = Array(n + 1).fill(0);
		for (const [a, b, w] of all) {
			const wa = w === 0 ? 1 : w === 1 ? 0 : 0.5;
			wins[a] += wa; wins[b] += 1 - wa;
			const d = 1 / (p[a] + p[b]);
			denom[a] += d; denom[b] += d;
		}
		let change = 0;
		for (let i = 0; i < n; i++) {
			const next = Math.max(1e-6, wins[i] / denom[i]);
			change = Math.max(change, Math.abs(Math.log(next) - Math.log(p[i])));
			p[i] = next;
		}
		if (change < 1e-6) break;
	}
	const theta = p.slice(0, n).map((x) => Math.log(x / p[n]));
	const used = theta.map((_, i) => i).filter(enough);
	if (!used.length) return { score: Array(n).fill(null), picks, pickers };
	const meanOf = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
	const sdOf = (xs: number[]) => { const m = meanOf(xs); return Math.sqrt(meanOf(xs.map((x) => (x - m) ** 2))); };
	const both = used.filter((i) => typeof anchor[i] === "number");
	let toScale: (t: number) => number;
	if (both.length >= 5) {
		// Same mean and spread as the 1–5 scores given for the same players.
		const tm = meanOf(used.map((i) => theta[i])), ts = sdOf(used.map((i) => theta[i])) || 1;
		const mean = meanOf(both.map((i) => anchor[i] as number)), sd = sdOf(both.map((i) => anchor[i] as number)) || 1;
		toScale = (t) => mean + ((t - tm) / ts) * sd;
	} else {
		// Picks only: place each player by rank on the score guide's rough shares
		// (1: bottom ~12.5%, 2: next ~22.5%, 3: middle ~30%, 4: ~22.5%, 5: top ~12.5%).
		const sorted = used.map((i) => theta[i]).sort((a, b) => a - b);
		const rankOf = (t: number) => {
			const below = sorted.filter((x) => x < t - 1e-9).length, same = sorted.filter((x) => Math.abs(x - t) <= 1e-9).length;
			return (below + (same - 1) / 2 + 0.5) / sorted.length;
		};
		const knots: [number, number][] = [[0.0625, 1], [0.2375, 2], [0.5, 3], [0.7625, 4], [0.9375, 5]];
		toScale = (t) => {
			const q = rankOf(t);
			if (q <= knots[0][0]) return 1;
			for (let k = 1; k < knots.length; k++) {
				const [q0, v0] = knots[k - 1], [q1, v1] = knots[k];
				if (q <= q1) return v0 + ((q - q0) / (q1 - q0)) * (v1 - v0);
			}
			return 5;
		};
	}
	const score = theta.map((t, i) => (enough(i) ? Math.min(5, Math.max(1, toScale(t))) : null));
	return { score, picks, pickers };
}

export interface RatedPlayer {
	index: number;
	name: string;
	newbie: boolean;
	/** Score used for balancing (average of the valid ratings, not rounded). */
	center: number;
	/** Range kept for newcomers rated by fewer than two staff (the default range). */
	lo: number;
	hi: number;
	raters: number;
	/** Valid ratings are 1.5 or more apart. */
	disagree: boolean;
	/** An existing player rated by fewer than two staff. */
	needsRating: boolean;
	/** Score from the "who's better?" picks (counted as one more rating), if any. */
	pickScore?: number | null;
	picks?: number;
	/** How many different people's picks include this player. */
	pickers?: number;
}

/** Combine every rater's scores into one score per player. */
export function aggregateRatings(
	players: [string, number, number?][],
	results: RaterResult[],
	newbieRange: [number, number],
	usePicks = true,
): RatedPlayer[] {
	const scoreOf = (index: number) => results.map((r) => r.s?.[String(index)]).filter((v): v is number => typeof v === "number" && v >= 1 && v <= 5);
	const anchor = players.map((_, i) => { const v = scoreOf(i); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; });
	const fromPicks = pickScores(players.length, usePicks ? results : [], anchor);
	return players.map(([name, newbie], index) => {
		const pickScore = fromPicks.score[index];
		const values = [...scoreOf(index), ...(pickScore != null ? [pickScore] : [])];
		const extra = { pickScore, picks: fromPicks.picks[index], pickers: fromPicks.pickers[index] };
		const raters = values.length;
		const disagree = raters >= 2 && Math.max(...values) - Math.min(...values) >= 1.5;
		// A picks score already pools 2+ people, so it is enough on its own.
		if (raters >= 2 || pickScore != null) {
			const mean = values.reduce((a, b) => a + b, 0) / raters;
			return { index, name, newbie: !!newbie, center: mean, lo: mean, hi: mean, raters, disagree, needsRating: false, ...extra };
		}
		if (newbie) {
			const [lo, hi] = newbieRange;
			return { index, name, newbie: true, center: (lo + hi) / 2, lo, hi, raters, disagree: false, needsRating: false, ...extra };
		}
		const one = values[0] ?? 3;
		return { index, name, newbie: false, center: one, lo: one, hi: one, raters, disagree: false, needsRating: true, ...extra };
	});
}

export interface BalancePlayer extends RatedPlayer {
	gk: boolean;
	/** Locked team (0-based) or null. */
	lock: number | null;
	/** One entry per league week. */
	avail: Avail[];
	/** Share of weeks attended last league, or null when unknown (e.g. a newcomer). */
	pastRate: number | null;
	/** Team id in the previous league, for "teammates again" (null = not in it). */
	pastTeam: string | null;
	/** Staff override of the top groups: 1, 2, 0 = neither, null = by score. */
	tierOverride?: 0 | 1 | 2 | null;
	/** Main outfield position, null when unknown. Kept even across teams when possible. */
	pos?: Position | null;
}

export type Position = "DF" | "MF" | "FW";

export interface Settings {
	teams: number;
	seed?: number;
	/** Expected turnout for an unconfirmed newcomer. */
	newbieTurnout?: number;
	/** Expected turnout for an unconfirmed player with no history. */
	defaultTurnout?: number;
	restarts?: number;
}

export const MIN_PLAYERS = 7;
export const EXPECTED_OK = 7.5;
export const GAP_TARGET = 0.15;
export const GAP_LIMIT = 0.25;

export interface Stage {
	id: number;
	newbieSpread: number;
	compensate: boolean;
	requireGk: boolean;
	label: { en: string; ko: string };
}

export const STAGES: Stage[] = [
	{ id: 1, newbieSpread: 1, compensate: false, requireGk: true, label: { en: "All rules kept", ko: "기본 조건 모두 지킴" } },
	{ id: 3, newbieSpread: 2, compensate: false, requireGk: true, label: { en: "Newcomer split relaxed (up to 2 apart)", ko: "신입 배정 완화 (최대 2명 차이)" } },
	{ id: 4, newbieSpread: 2, compensate: true, requireGk: true, label: { en: "Top groups 2·1·0 with compensation", ko: "상위권 2·1·0 보상 배정 허용" } },
	{ id: 5, newbieSpread: 2, compensate: true, requireGk: false, label: { en: "GK rule relaxed", ko: "골키퍼 조건 완화" } },
];

/** 1 = top group, 2 = second group, 0 = neither, for every player. */
export function tiers(players: BalancePlayer[], teams: number): number[] {
	const order = players
		.map((p, i) => ({ i, c: p.center }))
		.filter(({ i }) => players[i].tierOverride == null)
		.sort((a, b) => b.c - a.c || a.i - b.i);
	const forced1 = players.filter((p) => p.tierOverride === 1).length;
	const forced2 = players.filter((p) => p.tierOverride === 2).length;
	const out = players.map((p) => (p.tierOverride == null ? 0 : p.tierOverride));
	let need1 = Math.max(0, teams - forced1);
	let need2 = Math.max(0, teams - forced2);
	for (const { i } of order) {
		if (need1 > 0) { out[i] = 1; need1--; }
		else if (need2 > 0) { out[i] = 2; need2--; }
	}
	return out;
}

/** Players tied across a group boundary, which staff should settle before balancing. */
export function boundaryTies(players: BalancePlayer[], teams: number): string[] {
	const t = tiers(players, teams);
	const ties = new Set<string>();
	players.forEach((a, i) => players.forEach((b, j) => {
		if (i < j && a.tierOverride == null && b.tierOverride == null && t[i] !== t[j] && Math.abs(a.center - b.center) < 1e-9) {
			ties.add(a.name); ties.add(b.name);
		}
	}));
	return [...ties];
}

export type WeekStatus = "ok" | "expected" | "check" | "short";

export interface TeamSummary {
	size: number;
	mean: number;
	top1: number;
	top2: number;
	/** Sum of the scores of this team's players who are in the top two groups. */
	topSum: number;
	newbies: number;
	/** Sum of (hi − lo) over this team's players. */
	width: number;
	disagree: number;
	gk: number;
	/** Defenders and forwards (by main position). */
	df: number;
	fw: number;
	repeats: number;
	weeks: { confirmed: number; expected: number; possible: number; status: WeekStatus }[];
}

export interface PlanEval {
	teams: number[][];
	summaries: TeamSummary[];
	gap: number;
	topSumGap: number;
	widthGap: number;
	attendIssues: number;
	/** How far defender and forward counts go past a one-player spread. */
	posIssues: number;
	shortWeeks: number;
	repeats: number;
	/** Rule problems, empty when the plan follows the given stage. */
	broken: { en: string; ko: string }[];
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const spread = (xs: number[]) => (xs.length ? Math.max(...xs) - Math.min(...xs) : 0);

export function weekStatus(confirmed: number, expected: number, possible: number): WeekStatus {
	if (possible < MIN_PLAYERS) return "short";
	if (confirmed >= MIN_PLAYERS) return "ok";
	if (expected >= EXPECTED_OK) return "expected";
	return "check";
}

export function summarize(players: BalancePlayer[], team: number[], tier: number[], settings: Settings): TeamSummary {
	const ps = team.map((i) => players[i]);
	const weeks = (players[0]?.avail.length ?? 0);
	const newbieTurnout = settings.newbieTurnout ?? 0.8;
	const defaultTurnout = settings.defaultTurnout ?? 0.8;
	let repeats = 0;
	for (let a = 0; a < ps.length; a++) for (let b = a + 1; b < ps.length; b++) {
		if (ps[a].pastTeam && ps[a].pastTeam === ps[b].pastTeam) repeats++;
	}
	return {
		size: ps.length,
		mean: ps.length ? sum(ps.map((p) => p.center)) / ps.length : 0,
		top1: team.filter((i) => tier[i] === 1).length,
		top2: team.filter((i) => tier[i] === 2).length,
		topSum: sum(team.filter((i) => tier[i] > 0).map((i) => players[i].center)),
		newbies: ps.filter((p) => p.newbie).length,
		width: sum(ps.map((p) => p.hi - p.lo)),
		disagree: ps.filter((p) => p.disagree).length,
		gk: ps.filter((p) => p.gk).length,
		df: ps.filter((p) => p.pos === "DF").length,
		fw: ps.filter((p) => p.pos === "FW").length,
		repeats,
		weeks: Array.from({ length: weeks }, (_, w) => {
			const confirmed = ps.filter((p) => p.avail[w] === "y").length;
			const unknown = ps.filter((p) => p.avail[w] === "?");
			const expected = confirmed + sum(unknown.map((p) => (p.newbie ? newbieTurnout : p.pastRate ?? defaultTurnout)));
			const possible = confirmed + unknown.length;
			return { confirmed, expected, possible, status: weekStatus(confirmed, expected, possible) };
		}),
	};
}

/** Team sizes allowed: floor or ceil of players / teams. */
export function sizeBounds(n: number, teams: number): [number, number] {
	return [Math.floor(n / teams), Math.ceil(n / teams)];
}

/** Check a plan against the hard rules and one stage's rules. */
export function evaluate(players: BalancePlayer[], teams: number[][], settings: Settings, stage: Stage): PlanEval {
	const T = settings.teams;
	const tier = tiers(players, T);
	const summaries = teams.map((team) => summarize(players, team, tier, settings));
	const broken: { en: string; ko: string }[] = [];
	const [lo, hi] = sizeBounds(players.length, T);
	if (summaries.some((s) => s.size < lo || s.size > hi)) broken.push({ en: "Team sizes differ by more than one", ko: "팀 인원 차이가 1명을 넘어요" });
	teams.forEach((team, t) => team.forEach((i) => {
		const lock = players[i].lock;
		if (lock != null && lock !== t) broken.push({ en: `${players[i].name} is locked to team ${lock + 1}`, ko: `${players[i].name}은(는) ${lock + 1}팀 고정이에요` });
	}));
	if (spread(summaries.map((s) => s.newbies)) > stage.newbieSpread) broken.push({ en: `Newcomers differ by more than ${stage.newbieSpread}`, ko: `신입 수 차이가 ${stage.newbieSpread}명을 넘어요` });
	const g1 = summaries.map((s) => s.top1);
	const g2 = summaries.map((s) => s.top2);
	if (!stage.compensate) {
		if (g1.some((c) => c !== 1) || g2.some((c) => c !== 1)) broken.push({ en: "Top groups are not one per team", ko: "상위권 그룹이 팀마다 한 명씩이 아니에요" });
	} else if (g1.some((c, t) => c > 2 || g2[t] > 2 || c + g2[t] !== 2)) {
		broken.push({ en: "Top groups break the compensation rule", ko: "상위권 보상 배정 규칙이 깨졌어요" });
	}
	const gkTotal = players.filter((p) => p.gk).length;
	if (stage.requireGk && gkTotal >= T && summaries.some((s) => s.gk === 0)) broken.push({ en: "A team has no GK-capable player", ko: "골키퍼 가능 선수가 없는 팀이 있어요" });
	const means = summaries.map((s) => s.mean);
	return {
		teams,
		summaries,
		gap: spread(means),
		topSumGap: spread(summaries.map((s) => s.topSum)),
		widthGap: spread(summaries.map((s) => s.width)),
		posIssues: Math.max(0, spread(summaries.map((s) => s.df)) - 1) + Math.max(0, spread(summaries.map((s) => s.fw)) - 1),
		attendIssues: sum(summaries.map((s) => s.weeks.filter((w) => w.status === "check" || w.status === "short").length)),
		shortWeeks: sum(summaries.map((s) => s.weeks.filter((w) => w.status === "short").length)),
		repeats: sum(summaries.map((s) => s.repeats)),
		broken,
	};
}

/** Smaller is better: the order used to pick between plans that pass. */
export function rankKey(e: PlanEval): number[] {
	return [e.broken.length, Math.ceil(e.gap / 0.05 - 1e-9), e.posIssues, e.topSumGap, e.attendIssues, e.widthGap, e.repeats, e.gap];
}

export function compareKeys(a: number[], b: number[]): number {
	for (let i = 0; i < a.length; i++) {
		if (Math.abs(a[i] - b[i]) > 1e-9) return a[i] - b[i];
	}
	return 0;
}

export function makeRandom(seed: number): () => number {
	let s = seed >>> 0 || 1;
	return () => {
		s = (Math.imul(1664525, s) + 1013904223) >>> 0;
		return s / 4294967296;
	};
}

export interface Conflict {
	en: string;
	ko: string;
	/** Stops every stage (true) or only the base one (false). */
	fatal: boolean;
}

/** Problems that make a rule impossible before any search, shown to staff first. */
export function preCheck(players: BalancePlayer[], settings: Settings): Conflict[] {
	const T = settings.teams;
	const out: Conflict[] = [];
	const [, hi] = sizeBounds(players.length, T);
	const tier = tiers(players, T);
	for (let t = 0; t < T; t++) {
		const locked = players.filter((p) => p.lock === t);
		if (locked.length > hi) out.push({ en: `${locked.length} players locked to team ${t + 1}, more than ${hi}`, ko: `${t + 1}팀에 고정한 선수가 ${locked.length}명으로 정원(${hi}명)보다 많아요`, fatal: true });
		const l1 = locked.filter((p) => tier[players.indexOf(p)] === 1).length;
		const l2 = locked.filter((p) => tier[players.indexOf(p)] === 2).length;
		if (l1 > 1 || l2 > 1) out.push({ en: `Team ${t + 1} has ${l1 > 1 ? "two top-group" : "two second-group"} players locked, so one-per-team is impossible`, ko: `${t + 1}팀에 ${l1 > 1 ? "1그룹" : "2그룹"} 선수가 2명 고정돼 있어서 팀마다 한 명씩은 불가능해요`, fatal: false });
		if (l1 + l2 > 2 || l1 > 2 || l2 > 2 || (l1 === 2 && l2 > 0)) out.push({ en: `Team ${t + 1}'s locked top players break the compensation rule`, ko: `${t + 1}팀에 고정한 상위권 선수가 보상 배정 규칙도 지킬 수 없어요`, fatal: true });
	}
	if (players.some((p) => p.lock != null && p.lock >= T)) out.push({ en: "A player is locked to a team that doesn't exist", ko: "없는 팀에 고정된 선수가 있어요", fatal: true });
	const gk = players.filter((p) => p.gk).length;
	if (gk < T) out.push({ en: `Only ${gk} GK-capable player(s) for ${T} teams`, ko: `골키퍼 가능 선수가 ${gk}명이라 ${T}팀에 한 명씩 둘 수 없어요`, fatal: false });
	const weeks = players[0]?.avail.length ?? 0;
	for (let w = 0; w < weeks; w++) {
		const possible = players.filter((p) => p.avail[w] !== "n").length;
		if (possible < MIN_PLAYERS * T) out.push({ en: `Week ${w + 1}: at most ${possible} players, fewer than ${MIN_PLAYERS * T} for ${T} teams`, ko: `${w + 1}주차: 다 와도 ${possible}명이라 ${T}팀 × ${MIN_PLAYERS}명(${MIN_PLAYERS * T}명)이 안 돼요`, fatal: false });
	}
	return out;
}

/** A random plan that keeps sizes and locks, and tries to meet the stage's counts. */
function construct(players: BalancePlayer[], settings: Settings, stage: Stage, tier: number[], random: () => number): number[][] {
	const T = settings.teams;
	const n = players.length;
	const [lo, hi] = sizeBounds(n, T);
	const extra = n - lo * T;
	const teamOrder = shuffle([...Array(T).keys()], random);
	const cap = Array(T).fill(lo);
	teamOrder.slice(0, extra).forEach((t) => (cap[t] = hi));
	const teams: number[][] = Array.from({ length: T }, () => []);
	const placed = new Set<number>();
	players.forEach((p, i) => {
		if (p.lock != null && p.lock < T) { teams[p.lock].push(i); placed.add(i); }
	});
	const room = (t: number) => teams[t].length < cap[t];
	const count = (t: number, f: (i: number) => boolean) => teams[t].filter(f).length;

	// Top groups: first group spread out, second group fills up to 2 per team (compensation) or 1.
	const put = (group: number[], limit: (t: number) => number) => {
		for (const i of shuffle(group, random)) {
			const options = [...Array(T).keys()].filter((t) => room(t) && count(t, (j) => tier[j] === tier[i]) < limit(t));
			const pick = options.sort((a, b) => count(a, (j) => tier[j] === tier[i]) - count(b, (j) => tier[j] === tier[i]) || random() - 0.5)[0];
			if (pick !== undefined) { teams[pick].push(i); placed.add(i); }
		}
	};
	const free = (f: (i: number) => boolean) => players.map((_, i) => i).filter((i) => !placed.has(i) && f(i));
	if (stage.compensate && random() < 0.5) {
		// Try an uneven first group now and then: 2·1·0 is only reachable this way.
		put(free((i) => tier[i] === 1), () => 2);
	} else {
		put(free((i) => tier[i] === 1), () => 1);
	}
	put(free((i) => tier[i] === 2), (t) => (stage.compensate ? Math.max(0, 2 - count(t, (j) => tier[j] === 1)) : 1));
	// Newcomers, fewest first; then GK-capable players to teams without one; then the rest.
	for (const i of shuffle(free((i) => players[i].newbie), random)) {
		const options = [...Array(T).keys()].filter(room);
		const pick = options.sort((a, b) => count(a, (j) => players[j].newbie) - count(b, (j) => players[j].newbie) || random() - 0.5)[0];
		if (pick !== undefined) { teams[pick].push(i); placed.add(i); }
	}
	for (const i of shuffle(free((i) => players[i].gk), random)) {
		const options = [...Array(T).keys()].filter(room);
		const pick = options.sort((a, b) => count(a, (j) => players[j].gk) - count(b, (j) => players[j].gk) || random() - 0.5)[0];
		if (pick !== undefined) { teams[pick].push(i); placed.add(i); }
	}
	for (const i of shuffle(free(() => true), random)) {
		const options = [...Array(T).keys()].filter(room);
		const pick = options[Math.floor(random() * options.length)] ?? teamOrder[0];
		teams[pick].push(i); placed.add(i);
	}
	return teams;
}

function shuffle<X>(xs: X[], random: () => number): X[] {
	for (let i = xs.length - 1; i > 0; i--) {
		const j = Math.floor(random() * (i + 1));
		[xs[i], xs[j]] = [xs[j], xs[i]];
	}
	return xs;
}

/** Swaps between teams of two unlocked players; moves of one player keep sizes within bounds. */
function improve(players: BalancePlayer[], start: number[][], settings: Settings, stage: Stage): PlanEval {
	const T = settings.teams;
	let teams = start.map((t) => [...t]);
	let best = evaluate(players, teams, settings, stage);
	let bestKey = rankKey(best);
	const [lo, hi] = sizeBounds(players.length, T);
	for (let pass = 0; pass < 40; pass++) {
		let move: number[][] | null = null;
		let moveKey = bestKey;
		let moveEval = best;
		for (let a = 0; a < T; a++) for (let b = 0; b < T; b++) {
			if (a === b) continue;
			for (let x = 0; x < teams[a].length; x++) {
				const i = teams[a][x];
				if (players[i].lock != null) continue;
				// Move one player when sizes allow (lets the bigger teams change).
				if (teams[a].length - 1 >= lo && teams[b].length + 1 <= hi) {
					const trial = teams.map((t) => [...t]);
					trial[a].splice(x, 1);
					trial[b].push(i);
					const e = evaluate(players, trial, settings, stage);
					const k = rankKey(e);
					if (compareKeys(k, moveKey) < 0) { move = trial; moveKey = k; moveEval = e; }
				}
				if (a > b) continue;
				for (let y = 0; y < teams[b].length; y++) {
					const j = teams[b][y];
					if (players[j].lock != null) continue;
					const trial = teams.map((t) => [...t]);
					trial[a][x] = j;
					trial[b][y] = i;
					const e = evaluate(players, trial, settings, stage);
					const k = rankKey(e);
					if (compareKeys(k, moveKey) < 0) { move = trial; moveKey = k; moveEval = e; }
				}
			}
		}
		if (!move) break;
		teams = move;
		best = moveEval;
		bestKey = moveKey;
	}
	return best;
}

const planKey = (teams: number[][]) => teams.map((t) => [...t].sort((a, b) => a - b).join(",")).sort().join("|");

export interface SolveResult {
	stage: Stage | null;
	/** Threshold met: 0.15 or 0.25, null when nothing within 0.25 was found. */
	threshold: number | null;
	plans: PlanEval[];
	/** Best plan found at all (shown when nothing met the rules). */
	closest: PlanEval | null;
	conflicts: Conflict[];
	tries: number;
}

/**
 * Stage by stage, 0.15 then 0.25. Seeded, so the same input always gives
 * the same plans. Stops a stage's search after `restarts` starts or 100 starts
 * without a better plan.
 */
export function solve(players: BalancePlayer[], settings: Settings): SolveResult {
	const conflicts = preCheck(players, settings);
	if (players.length < settings.teams * 2 || conflicts.some((c) => c.fatal)) {
		return { stage: null, threshold: null, plans: [], closest: null, conflicts, tries: 0 };
	}
	const tier = tiers(players, settings.teams);
	const restarts = settings.restarts ?? 300;
	let closest: PlanEval | null = null;
	let tries = 0;
	for (const stage of STAGES) {
		const random = makeRandom((settings.seed ?? 2027) + stage.id * 7919);
		const found = new Map<string, PlanEval>();
		let bestKey: number[] | null = null;
		let sinceBetter = 0;
		for (let r = 0; r < restarts && sinceBetter < 100; r++) {
			tries++;
			const plan = improve(players, construct(players, settings, stage, tier, random), settings, stage);
			const key = rankKey(plan);
			if (!bestKey || compareKeys(key, bestKey) < 0) { bestKey = key; sinceBetter = 0; } else sinceBetter++;
			if (plan.broken.length === 0) found.set(planKey(plan.teams), plan);
			if (!closest || compareKeys(key, rankKey(closest)) < 0) closest = plan;
		}
		const passing = [...found.values()].sort((a, b) => compareKeys(rankKey(a), rankKey(b)));
		for (const threshold of [GAP_TARGET, GAP_LIMIT]) {
			const ok = passing.filter((p) => p.gap <= threshold + 1e-9);
			if (ok.length) return { stage, threshold, plans: ok.slice(0, 3), closest, conflicts, tries };
		}
	}
	return { stage: null, threshold: null, plans: [], closest, conflicts, tries };
}

/** CSV with team and name only — nothing about scores. */
export function teamsCsv(players: BalancePlayer[], teams: number[][]): string {
	const quote = (v: string) => `"${(/^[=+\-@\s]/.test(v) ? "'" + v : v).replace(/"/g, '""')}"`;
	const rows = teams.flatMap((team, t) => [...team].sort((a, b) => players[a].name.localeCompare(players[b].name, "ko")).map((i) => [`${t + 1}팀`, players[i].name]));
	return "﻿" + [["팀", "선수"], ...rows].map((r) => r.map(quote).join(",")).join("\r\n");
}
