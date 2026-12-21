// League records API: /api/league/* on the kicks-league D1 (env.LEAGUE_DB).
// Managers record a week's matches on their phones; the owner approves a week
// to publish it. Write rules live in src/lib/league-writes.js (one D1 batch per
// operation, a fresh write_id per batch); see AGENTS.md "Moving league data to
// SQL (D1)".
//
// Sign-in is Cloudflare Access (email one-time PIN) in front of /admin and
// /api/league. Every request is checked here too, because a Worker can also
// be reached without Access (e.g. its workers.dev address): the Access JWT is
// verified against the team's public keys (env.ACCESS_TEAM_DOMAIN,
// env.ACCESS_AUD), and its email must be an enabled row in `accounts`
// (role owner | manager). For local `wrangler dev` only, env.LEAGUE_DEV_EMAIL
// stands in for the signed-in email when the request comes from localhost.
//
// Own sign-in (Google session, src/lib/members/login.js) is taken first. Then the
// rights come from the kicks-members rows for the club's current semester, not from
// `accounts`: H (회장) or MD (경기운영팀장) = owner (enter, fix and 확정), MM (Match
// 매니저) or V (부회장) = manager (enter and fix an open week; no 확정), anyone else
// nothing (club rule, 2026-12-20: the four of them enter together, 확정 stays H/MD).
// `canCorrect` (owner, or V with any role) opens correct / players / player-name.
// The session's address is what change_log records as `by`. A failed session lookup
// is 503, never Access.
//
//   GET  /api/league/public                      -> the records the site is built from (no sign-in; publishOpen)
//   GET  /api/league/me                          -> { email, role }
//   GET  /api/league/week?league=&week=          -> the week for the entry / approval screens
//   POST /api/league/goal         { clientId, matchId, forTeamId, minute, scorerId, assistId, ownGoal }
//   POST /api/league/goal/void    { clientId, reason }
//   POST /api/league/goal/replace { oldClientId, reason, ...goal }  (fix: new goal + void old, together)
//   POST /api/league/attendance   { league, week, playerId, teamId, games, from: { games, teamId } | null }
//   POST /api/league/match-status { matchId, status, from }
// Every answer is JSON with `status` (or `error`); the phone drops a queued
// write only on such an answer.
//   POST /api/league/approve      { league, week, seenVersion }            (owner only)
//   POST /api/league/correct      { league, week, seenVersion, requestId, reason, goals, voids, attendance, matches }
//                                 (canCorrect: a confirmed week, everything together; src/lib/league-corrections.js)
//   GET  /api/league/players      -> every player's id, name and status     (canCorrect)
//   POST /api/league/player-name  { playerId, from, name }                  (canCorrect)
// goal, goal/void, goal/replace, attendance and match-status: owner or manager only.
// POSTs also need same-origin + X-Kicks-League: 1.
import { staffSignIn, rows } from "../../src/lib/members/login.js";
import { loadActorById } from "../../src/lib/members/authz.js";
import {
	addGoal, classifyGoal, voidGoal, classifyVoid, replaceGoal, classifyReplace, setAttendance, setMatchStatus,
	approveWeek, classifyApproval, newWriteId, runBatch,
} from "../../src/lib/league-writes.js";
import {
	planCorrection, recordedByGoal, newcomerProblems, correctWeek, CORRECTION_DONE_SQL, cleanName, renamePlayer,
} from "../../src/lib/league-corrections.js";
import leagueConfig from "../../src/data/league-config.json" with { type: "json" };
import transfers from "../../src/data/transfers.json" with { type: "json" };

const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const respond = (body, status = 200) => Response.json(body, { status, headers });

export const LEAGUE_ID = /^[A-Z]{2}\d{2}-L\d{1,2}$/;
export const MATCH_ID = /^[A-Z]{2}\d{2}-L\d{1,2}-W\d{2}-M\d{2}$/;
export const CLIENT_ID = /^[A-Za-z0-9_-]{8,64}$/;
const ID = /^[A-Za-z0-9]{1,16}$/; // P001, T1
const MAX_BODY = 10_000;
const MAX_CORRECTION = 60_000; // a whole week's changes in one request

/** How long a match of this league runs (league-config.json). */
export const matchMinutes = (league) => leagueConfig[league]?.match_minutes ?? leagueConfig._default.match_minutes;
// The referee's whistle comes a little after the clock: a goal timed by it may fall this
// much later. The data update allows the same (EXTRA_MINUTES in scripts/validate_data.py).
export const EXTRA_MINUTES = 3;

// ---------------------------------------------------------------------------
// Sign-in
// ---------------------------------------------------------------------------

const b64url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")), (c) => c.charCodeAt(0));
const decodePart = (s) => JSON.parse(new TextDecoder().decode(b64url(s)));

let certCache = { at: 0, keys: [] };
async function accessKeys(teamDomain) {
	if (Date.now() - certCache.at < 3600_000 && certCache.keys.length) return certCache.keys;
	const res = await fetch(`${teamDomain}/cdn-cgi/access/certs`);
	if (!res.ok) throw new Error("certs");
	certCache = { at: Date.now(), keys: (await res.json()).keys ?? [] };
	return certCache.keys;
}

/** The email in a valid Access JWT for this app, or null. */
export async function verifyAccessJwt(token, env, keys) {
	const parts = token?.split(".");
	if (!parts || parts.length !== 3) return null;
	let head, payload;
	try { head = decodePart(parts[0]); payload = decodePart(parts[1]); } catch { return null; }
	const jwk = (keys ?? await accessKeys(env.ACCESS_TEAM_DOMAIN)).find((k) => k.kid === head.kid);
	if (!jwk || head.alg !== "RS256") return null;
	const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
	const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
	const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
	if (!ok || !aud.includes(env.ACCESS_AUD) || payload.iss !== env.ACCESS_TEAM_DOMAIN) return null;
	if (typeof payload.exp !== "number" || payload.exp * 1000 < Date.now()) return null;
	return typeof payload.email === "string" ? payload.email.toLowerCase() : null;
}

function cookie(request, name) {
	const match = (request.headers.get("Cookie") ?? "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
	return match ? match[1] : null;
}

/**
 * The email Cloudflare Access signed in, checked against the team's keys, or
 * null. `devEmail` stands in for it only on localhost (wrangler dev, tests).
 * Shared with /api/finance, which has its own list of who may do what.
 */
export async function accessEmail(request, env, devEmail) {
	const { hostname } = new URL(request.url);
	if (devEmail && (hostname === "localhost" || hostname === "127.0.0.1")) return devEmail.toLowerCase();
	if (!env.ACCESS_AUD || !env.ACCESS_TEAM_DOMAIN) return null;
	const token = request.headers.get("Cf-Access-Jwt-Assertion") ?? cookie(request, "CF_Authorization");
	try { return await verifyAccessJwt(token, env); } catch { return null; }
}

/** { email, role } of the signed-in staff member, or null. */
export async function signedIn(request, env) {
	const who = await staffSignIn(request, env, (r, e) => accessEmail(r, e, e.LEAGUE_DEV_EMAIL));
	if (!who) return null;
	if (who.memberId) return sessionAccount(env, who);
	const email = who.email;
	const row = await env.LEAGUE_DB.prepare(
		"SELECT role, name FROM accounts WHERE lower(account_id) = ?1 AND disabled_at IS NULL",
	).bind(email).first();
	return row ? { email, role: row.role, name: row.name, canCorrect: row.role === "owner" } : null;
}

/**
 * League rights for a Google session's member, from the kicks-members rows of the
 * server's current semester: H or MD → owner, MM or V → manager, anyone else null.
 * canCorrect: owner, or V.
 */
async function sessionAccount(env, who) {
	const season = env.KICKS_CURRENT_SEASON;
	if (!/^(SP|FA)\d\d$/.test(season ?? "")) return null;
	const actor = await loadActorById(rows(env.MEMBERS_DB), who.memberId, season);
	if (!actor?.active) return null;
	const has = (r) => actor.roles.has(r);
	const role = has("H") || has("MD") ? "owner" : has("MM") || has("V") ? "manager" : null;
	if (!role) return null;
	const m = await env.MEMBERS_DB.prepare("SELECT display_name FROM members WHERE member_id = ?1").bind(who.memberId).first();
	const account = { email: who.email, role, name: m?.display_name ?? "", canCorrect: role === "owner" || has("V") };
	Object.defineProperty(account, "viaSession", { value: true });
	return account;
}

// ---------------------------------------------------------------------------
// Reading a week
// ---------------------------------------------------------------------------

/** Everything the entry and approval screens need for one league week. */
export async function readWeek(db, league, week) {
	const all = async (sql, ...args) => (await db.prepare(sql).bind(...args).all()).results;
	const state = await db.prepare("SELECT * FROM league_weeks WHERE league_id = ?1 AND week = ?2").bind(league, week).first();
	if (!state) return null;
	const [teams, matches, goals, attendance] = await Promise.all([
		all("SELECT team_id, name, color FROM teams WHERE league_id = ?1 ORDER BY sort_order", league),
		all(`SELECT match_id, round, home_team_id, away_team_id, home_score, away_score, status
			FROM matches WHERE league_id = ?1 AND week = ?2 ORDER BY sort_order`, league, week),
		all(`SELECT g.client_id, g.match_id, g.for_team_id, g.minute, g.elapsed_s, g.scorer_player_id, g.assist_player_id,
				g.own_goal, g.created_by, g.voided_at, g.void_reason
			FROM goal_events g JOIN matches m ON m.match_id = g.match_id
			WHERE m.league_id = ?1 AND m.week = ?2 ORDER BY g.sort_order`, league, week),
		all(`SELECT a.player_id, p.name, a.team_id, a.games FROM attendance a JOIN players p ON p.player_id = a.player_id
			WHERE a.league_id = ?1 AND a.week = ?2 ORDER BY a.sort_order`, league, week),
	]);
	// The week's squad: everyone marked so far, then last week's players who
	// aren't marked yet (games null), so nobody drops off the list half-way.
	let squad = attendance.map((a) => ({ ...a })), squadFromWeek = week;
	// Week 1 (no earlier week) takes the league's drawn roster instead (squadFromWeek 0).
	const prev = await db.prepare("SELECT MAX(week) AS w FROM attendance WHERE league_id = ?1 AND week < ?2").bind(league, week).first();
	const marked = new Set(attendance.map((a) => a.player_id));
	let last = [];
	if (prev?.w != null) {
		squadFromWeek = prev.w;
		last = await all(`SELECT a.player_id, p.name, a.team_id, NULL AS games FROM attendance a JOIN players p ON p.player_id = a.player_id
			WHERE a.league_id = ?1 AND a.week = ?2 AND p.status <> 'inactive' ORDER BY a.sort_order`, league, prev.w);
	} else {
		last = await all(`SELECT r.player_id, p.name, r.team_id, NULL AS games FROM league_rosters r JOIN players p ON p.player_id = r.player_id
			WHERE r.league_id = ?1 AND p.status <> 'inactive' ORDER BY r.sort_order`, league);
		if (last.length) squadFromWeek = 0;
	}
	squad = [...squad, ...last.filter((r) => !marked.has(r.player_id))];
	const players = await all("SELECT player_id, name FROM players WHERE status <> 'inactive' ORDER BY name");
	// A team move nobody listed in transfers.json would stop every data update after 확정. Checked
	// against every recorded week, and against the confirmed weeks alone: an open week in between
	// may never be on the site, and then the confirmed weeks meet each other directly.
	const others = await all(`SELECT a.player_id, a.team_id, a.week, w.approved_at IS NOT NULL AS confirmed FROM attendance a
		JOIN league_weeks w ON w.league_id = a.league_id AND w.week = a.week WHERE a.league_id = ?1 AND a.week <> ?2`, league, week);
	const names = new Map(attendance.map((a) => [a.player_id, a.name]));
	const teamNames = new Map(teams.map((t) => [t.team_id, t.name]));
	const moved = new Set([others, others.filter((r) => r.confirmed)].flatMap((rows) =>
		unlistedMoves(league, week, attendance, rows, (id) => names.get(id), (id) => teamNames.get(id))));
	const moves = [...moved].map((playerId) => ({ level: "block", code: "team_moved", playerId }));
	return {
		league, week, draftVersion: state.draft_version, approved: state.approved_at != null,
		approvedVersion: state.approved_version, teams, matches, goals, attendance, squad, squadFromWeek, players,
		byGoal: recordedByGoal(matches, goals),
		problems: [...weekProblems(matches, goals, attendance, squad, matchMinutes(league)), ...moves],
	};
}

/**
 * What the owner sees before approving. `block` ones also stop the approval
 * on the server (the approve route refuses while any is left, checked at the
 * draft_version being approved); `check` ones are worth a look but allowed.
 * Every goal must make sense against the week's attendance: scorer and
 * assist marked present, the goal on the scorer's side (the other side for
 * an own goal), no live goal in a cancelled match. Goal times: all of the week's
 * goals have one or none does, and within the match. The data update refuses
 * anything else, so it would leave the site as it was.
 */
export function weekProblems(matches, goals, attendance, squad = attendance, minutes = matchMinutes()) {
	const out = [];
	if (!attendance.length) out.push({ level: "block", code: "attendance_missing" });
	const unmarked = new Map();
	for (const p of squad) if (p.games == null) unmarked.set(p.team_id, (unmarked.get(p.team_id) ?? 0) + 1);
	if (attendance.length) for (const [teamId, count] of unmarked) out.push({ level: "block", code: "attendance_unmarked", teamId, count });
	const live = goals.filter((g) => !g.voided_at);
	const team = new Map(attendance.map((a) => [a.player_id, a]));
	for (const m of matches) {
		if (m.status === "scheduled") out.push({ level: "block", code: "match_not_finished", matchId: m.match_id });
	}
	const timed = live.some((g) => g.minute != null);
	for (const g of live) {
		if (timed && g.minute == null) out.push({ level: "block", code: "goal_time_missing", clientId: g.client_id, matchId: g.match_id, playerId: g.scorer_player_id });
		if (g.minute > minutes + (g.elapsed_s != null ? EXTRA_MINUTES : 0)) {
			out.push({ level: "block", code: "goal_time_late", clientId: g.client_id, matchId: g.match_id, playerId: g.scorer_player_id });
		}
		if (!g.scorer_player_id) { out.push({ level: "block", code: "unknown_scorer", clientId: g.client_id, matchId: g.match_id }); continue; }
		const m = matches.find((x) => x.match_id === g.match_id);
		if (m?.status === "cancelled") out.push({ level: "block", code: "goal_in_cancelled_match", clientId: g.client_id, matchId: g.match_id });
		const a = team.get(g.scorer_player_id);
		if (!a) { out.push({ level: "block", code: "scorer_not_marked_present", clientId: g.client_id, playerId: g.scorer_player_id }); continue; }
		if (a.games === 0) out.push({ level: "block", code: "scorer_marked_absent", clientId: g.client_id, playerId: g.scorer_player_id });
		const plays = m && [m.home_team_id, m.away_team_id].includes(a.team_id);
		const expected = g.own_goal ? (a.team_id === m?.home_team_id ? m?.away_team_id : m?.home_team_id) : a.team_id;
		if (m && (!plays || g.for_team_id !== expected)) out.push({ level: "block", code: "goal_team_mismatch", clientId: g.client_id, playerId: g.scorer_player_id });
		if (g.assist_player_id) {
			const b = team.get(g.assist_player_id);
			if (!b || b.games === 0) out.push({ level: "block", code: "assist_not_present", clientId: g.client_id, playerId: g.assist_player_id });
			else if (b.team_id !== a.team_id || g.own_goal) out.push({ level: "block", code: "assist_team_mismatch", clientId: g.client_id, playerId: g.assist_player_id });
		}
	}
	return out;
}

/**
 * Players whose team this week differs from their team in the nearest earlier or later
 * recorded week of the league, with no such move in src/data/transfers.json (player name,
 * the first week for the new team, to team name): the data update's check_team_changes
 * refuses exactly these, and with them every update after. rows: this week's attendance;
 * others: the league's other weeks ({ player_id, team_id, week }). Player ids, once each.
 */
export function unlistedMoves(league, week, rows, others, playerName, teamName) {
	const listed = (playerId, w, teamId) => (transfers[league] ?? []).some((t) =>
		t.player === playerName(playerId) && Number(t.week) === w && t.to === teamName(teamId));
	const out = [];
	for (const a of rows) {
		const mine = others.filter((r) => r.player_id === a.player_id && r.week !== week);
		const before = mine.filter((r) => r.week < week).reduce((x, r) => (!x || r.week > x.week ? r : x), null);
		const after = mine.filter((r) => r.week > week).reduce((x, r) => (!x || r.week < x.week ? r : x), null);
		if ((before && before.team_id !== a.team_id && !listed(a.player_id, week, a.team_id))
			|| (after && after.team_id !== a.team_id && !listed(a.player_id, after.week, after.team_id))) out.push(a.player_id);
	}
	return out;
}

/**
 * The public records with the matches of open weeks that may already be shown (club rule,
 * 2026-12-20: a match is on the site once it has ended, 확정 is the week's closing check).
 * A match of an open week is published when it is played or cancelled and nothing in it
 * would stop 확정 (weekProblems on that match against the week's attendance: unknown
 * scorer, scorer or assist not marked present, a goal on the wrong side, a goal in a
 * cancelled match, a goal timed past the match). All the published matches of one week
 * have every goal timed or none, as the data update requires. A published match gets its
 * score from its live goals, as at 확정, and `provisional: 1`; its week's attendance and its
 * goals join the records (a 'new' player marked there counts as active, and in week 1 a
 * marked player's drawn-roster row gives way to the real one). A week with an unlisted team
 * move (unlistedMoves, against the weeks already in the records) waits whole: the data
 * update would refuse it, and so every update after it. Nothing else of 'open' is served. Pure: takes and returns the parsed snapshot.
 */
export function publishOpen(snapshot) {
	const { open, ...snap } = snapshot;
	if (!open) return snap;
	const key = (league, week) => `${league}|${week}`;
	const live = new Map();
	for (const g of open.goals) live.set(g.match_id, [...(live.get(g.match_id) ?? []), { ...g, voided_at: null }]);
	const goalsOf = (id) => live.get(id) ?? [];
	const weeks = new Map();
	const leagueAt = new Map();
	for (const m of open.matches) if (!leagueAt.has(m.league_id)) leagueAt.set(m.league_id, leagueAt.size);
	const inOrder = [...open.matches].sort((a, b) => leagueAt.get(a.league_id) - leagueAt.get(b.league_id) || a.week - b.week);
	for (const m of inOrder) weeks.set(key(m.league_id, m.week), [...(weeks.get(key(m.league_id, m.week)) ?? []), m]);
	const playerName = new Map(snap.players.map((p) => [p.player_id, p.name]));
	const teamName = new Map(snap.teams.map((t) => [key(t.league_id, t.team_id), t.name]));
	const published = new Map(), addedPlayers = new Set();
	for (const matches of weeks.values()) {
		const [league, week] = [matches[0].league_id, matches[0].week];
		const attendance = open.attendance.filter((a) => a.league_id === league && a.week === week);
		if (!attendance.length) continue;
		const others = snap.attendance.filter((r) => r.league_id === league && r.week !== week);
		if (unlistedMoves(league, week, attendance, others, (id) => playerName.get(id), (id) => teamName.get(key(league, id))).length) continue;
		let ok = matches.filter((m) => m.status !== "scheduled"
			&& !weekProblems([m], goalsOf(m.match_id), attendance, attendance, matchMinutes(league)).some((x) => x.level === "block"));
		if (ok.some((m) => goalsOf(m.match_id).some((g) => g.minute != null))) ok = ok.filter((m) => goalsOf(m.match_id).every((g) => g.minute != null));
		if (!ok.length) continue;
		for (const m of ok) published.set(m.match_id, m);
		const marked = new Set(attendance.map((a) => a.player_id));
		snap.attendance = snap.attendance.filter((a) => !(a.league_id === league && a.week === week && marked.has(a.player_id)));
		for (const a of attendance) {
			snap.attendance.push({ league_id: league, week, player_id: a.player_id, team_id: a.team_id, games: a.games, goals: null, assists: null, own_goals: null });
			addedPlayers.add(a.player_id);
		}
	}
	snap.matches = snap.matches.map((m) => {
		const o = published.get(m.match_id);
		if (!o) return m;
		const count = (team) => goalsOf(m.match_id).filter((g) => g.for_team_id === team).length;
		return o.status === "cancelled"
			? { ...m, home_score: null, away_score: null, cancelled: 1, provisional: 1 }
			: { ...m, home_score: count(m.home_team_id), away_score: count(m.away_team_id), cancelled: 0, provisional: 1 };
	});
	for (const m of open.matches) {
		if (published.get(m.match_id)?.status !== "played") continue;
		for (const g of goalsOf(m.match_id)) {
			snap.goal_events.push({ match_id: g.match_id, scorer_player_id: g.scorer_player_id, assist_player_id: g.assist_player_id,
				own_goal: g.own_goal, minute: g.minute, elapsed_s: g.elapsed_s });
		}
	}
	snap.players = snap.players.map((p) => (p.status === "new" && addedPlayers.has(p.player_id) ? { ...p, status: "active" } : p));
	return snap;
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

// The same text as d1/public_snapshot.sql, where it is explained: change both together
// (tests/worker.test.mjs compares them).
export const SNAPSHOT_SQL = `SELECT json_object(
	'published_version', (SELECT published_version FROM publish_state WHERE id = 1),
	'teams', json((SELECT json_group_array(json_object(
			'league_id', league_id, 'team_id', team_id, 'name', name, 'color', color))
		FROM (SELECT * FROM teams ORDER BY sort_order))),
	'players', json((SELECT json_group_array(json_object(
			'player_id', player_id, 'name', name,
			'status', CASE WHEN status = 'new' AND EXISTS (SELECT 1 FROM attendance a
				JOIN league_weeks w ON w.league_id = a.league_id AND w.week = a.week
				WHERE a.player_id = p.player_id AND w.approved_at IS NOT NULL) THEN 'active' ELSE status END,
			'primary_position', primary_position, 'secondary_position', secondary_position,
			'joined_week', joined_week, 'sheet_team', sheet_team))
		FROM (SELECT * FROM players ORDER BY sort_order) p)),
	'matches', json((SELECT json_group_array(json_object(
			'match_id', match_id, 'league_id', league_id, 'week', week, 'round', round,
			'home_team_id', home_team_id, 'away_team_id', away_team_id,
			'home_score', CASE WHEN approved THEN home_score END, 'away_score', CASE WHEN approved THEN away_score END,
			'cancelled', CASE WHEN approved AND status = 'cancelled' THEN 1 ELSE 0 END))
		FROM (SELECT m.*, EXISTS (SELECT 1 FROM league_weeks w WHERE w.league_id = m.league_id AND w.week = m.week
				AND w.approved_at IS NOT NULL) AS approved
			FROM matches m ORDER BY m.sort_order))),
	'attendance', json((SELECT json_group_array(json_object(
			'league_id', a.league_id, 'week', a.week, 'player_id', a.player_id, 'team_id', a.team_id,
			'games', a.games, 'goals', t.goals, 'assists', t.assists, 'own_goals', t.own_goals))
		FROM (SELECT a.league_id, a.week, a.player_id, a.team_id, a.games, 0 AS drawn, a.sort_order
				FROM attendance a JOIN league_weeks w ON w.league_id = a.league_id AND w.week = a.week
				WHERE w.approved_at IS NOT NULL
			UNION ALL
			SELECT r.league_id, 1, r.player_id, r.team_id, 0, 1, r.sort_order
				FROM league_rosters r
				WHERE NOT EXISTS (SELECT 1 FROM league_weeks w WHERE w.league_id = r.league_id AND w.approved_at IS NOT NULL)
			ORDER BY drawn, sort_order) a
		LEFT JOIN weekly_totals t ON a.drawn = 0 AND t.league_id = a.league_id AND t.week = a.week AND t.player_id = a.player_id)),
	'goal_events', json((SELECT json_group_array(json_object(
			'match_id', match_id, 'scorer_player_id', scorer_player_id, 'assist_player_id', assist_player_id,
			'own_goal', own_goal, 'minute', minute, 'elapsed_s', elapsed_s))
		FROM (SELECT g.* FROM goal_events g JOIN matches m ON m.match_id = g.match_id
			JOIN league_weeks w ON w.league_id = m.league_id AND w.week = m.week
			WHERE w.approved_at IS NOT NULL AND g.voided_at IS NULL ORDER BY g.sort_order))),
	'open', json_object(
		'matches', json((SELECT json_group_array(json_object(
				'match_id', match_id, 'league_id', league_id, 'week', week,
				'home_team_id', home_team_id, 'away_team_id', away_team_id, 'status', status))
			FROM (SELECT m.* FROM matches m JOIN league_weeks w ON w.league_id = m.league_id AND w.week = m.week
				WHERE w.approved_at IS NULL ORDER BY m.sort_order))),
		'goals', json((SELECT json_group_array(json_object(
				'client_id', client_id, 'match_id', match_id, 'for_team_id', for_team_id,
				'minute', minute, 'elapsed_s', elapsed_s, 'scorer_player_id', scorer_player_id,
				'assist_player_id', assist_player_id, 'own_goal', own_goal))
			FROM (SELECT g.* FROM goal_events g JOIN matches m ON m.match_id = g.match_id
				JOIN league_weeks w ON w.league_id = m.league_id AND w.week = m.week
				WHERE w.approved_at IS NULL AND g.voided_at IS NULL ORDER BY g.sort_order))),
		'attendance', json((SELECT json_group_array(json_object(
				'league_id', league_id, 'week', week, 'player_id', player_id, 'team_id', team_id, 'games', games))
			FROM (SELECT a.* FROM attendance a JOIN league_weeks w ON w.league_id = a.league_id AND w.week = a.week
				WHERE w.approved_at IS NULL ORDER BY a.sort_order))))
) AS snapshot`;

/**
 * The public records (d1/public_snapshot.sql through publishOpen), for the data workflow
 * (scripts/league_source.py). Open to anyone: names, teams, results and attendance of
 * approved weeks and of the ended matches publishOpen lets through, all of which the site
 * shows; never the rest of an open week, accounts or the change log.
 * Kept for a minute at the edge, so repeated calls don't each read the database.
 */
async function publicSnapshot(request, env) {
	const cache = globalThis.caches?.default;
	const key = new Request(new URL("/api/league/public", request.url));
	const kept = await cache?.match(key);
	if (kept) return kept;
	const row = await env.LEAGUE_DB.prepare(SNAPSHOT_SQL).first();
	const response = new Response(JSON.stringify(publishOpen(JSON.parse(row.snapshot))), {
		headers: { ...headers, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=60", "X-Robots-Tag": "noindex" },
	});
	await cache?.put(key, response.clone());
	return response;
}

const intOrNull = (v, lo, hi) => (v === null || v === undefined ? null : Number.isInteger(v) && v >= lo && v <= hi ? v : undefined);
const idOrNull = (v) => (v === null || v === undefined || v === "" ? null : typeof v === "string" && ID.test(v) ? v : undefined);

export async function onRequest({ request, env }) {
	if (!env.LEAGUE_DB) return respond({ unavailable: true }, 503);
	const url = new URL(request.url);
	const route = url.pathname.replace(/^\/api\/league\/?/, "");
	if (route === "public" && request.method === "GET") {
		try { return await publicSnapshot(request, env); } catch { return respond({ unavailable: true }, 503); }
	}
	let me;
	try {
		me = await signedIn(request, env);
	} catch {
		return respond({ unavailable: true }, 503);
	}
	if (!me) return respond({ error: "sign_in" }, 401);

	if (request.method === "GET") {
		if (route === "me") return respond(me);
		if (route === "weeks") {
			// Every league week the admin page can open, newest league first.
			const rows = (await env.LEAGUE_DB.prepare(
				`SELECT w.league_id, w.week, w.approved_at IS NOT NULL AS approved
				FROM league_weeks w JOIN leagues l ON l.league_id = w.league_id
				ORDER BY l.sort_order DESC, w.week`,
			).all()).results;
			return respond({ weeks: rows.map((r) => ({ league: r.league_id, week: r.week, approved: r.approved === 1 })) });
		}
		if (route === "week") {
			const league = url.searchParams.get("league"), week = Number(url.searchParams.get("week"));
			if (!LEAGUE_ID.test(league ?? "") || !Number.isInteger(week) || week < 1 || week > 20) return respond({ error: "bad_week" }, 400);
			const data = await readWeek(env.LEAGUE_DB, league, week);
			return data ? respond(data) : respond({ error: "no_week" }, 404);
		}
		if (route === "players") {
			if (!me.canCorrect) return respond({ error: "owner_only" }, 403);
			return respond({ players: (await env.LEAGUE_DB.prepare("SELECT player_id, name, status FROM players ORDER BY name").all()).results });
		}
		return respond({ error: "not_found" }, 404);
	}
	if (request.method !== "POST") return respond({ error: "method" }, 405);

	// Blocks cross-site forms/fetches, not a determined caller forging HTTP headers.
	const site = request.headers.get("Sec-Fetch-Site");
	if (request.headers.get("Origin") !== url.origin || request.headers.get("X-Kicks-League") !== "1" || (site && site !== "same-origin")) {
		return respond({ error: "origin" }, 403);
	}
	// Only someone who may enter a week writes to an open one (no role does otherwise now:
	// a 부회장 is a manager since 2026-12-20; kept so a role without entry stays read-only).
	if (me.role !== "owner" && me.role !== "manager" && route !== "correct" && route !== "player-name") {
		return respond({ error: "no_entry" }, 403);
	}
	const text = await request.text();
	if (text.length > (route === "correct" ? MAX_CORRECTION : MAX_BODY)) return respond({ error: "body" }, 413);
	let body;
	try { body = JSON.parse(text); } catch { return respond({ error: "body" }, 400); }
	const db = env.LEAGUE_DB;
	const base = { writeId: newWriteId(), by: me.email, at: new Date().toISOString() };
	// change_log.account_id must name an accounts row. A session user's address gets a
	// row that is disabled from the start, in the same batch as the write itself (so a
	// refused or malformed request stores nothing): it only labels their changes and lets
	// no one in through Access (signedIn above skips disabled rows). An existing row stays.
	const write = (statements) => runBatch(db, me.viaSession
		? [[`INSERT INTO accounts (account_id, name, role, created_at, disabled_at) VALUES (?1, ?2, 'manager', ?3, ?3)
			ON CONFLICT (account_id) DO NOTHING`, [me.email, me.name || "-", base.at]], ...statements]
		: statements);
	const one = (sql, ...args) => db.prepare(sql).bind(...args).first();

	/** The goal in a goal / goal/replace body, or null if it isn't a valid one. */
	const readGoal = async () => {
		const g = {
			...base, clientId: body.clientId, matchId: body.matchId, forTeamId: body.forTeamId,
			minute: intOrNull(body.minute, 1, 60), elapsedS: intOrNull(body.elapsedS, 0, 3600),
			scorerId: idOrNull(body.scorerId), assistId: idOrNull(body.assistId), ownGoal: body.ownGoal === true,
		};
		// With the time to the second, the minute is always the elapsed minute it falls in (5:20 -> 6).
		if (g.elapsedS != null) g.minute = Math.min(60, Math.max(1, Math.ceil(g.elapsedS / 60)));
		if (!CLIENT_ID.test(g.clientId ?? "") || !MATCH_ID.test(g.matchId ?? "") || [g.minute, g.elapsedS, g.scorerId, g.assistId].includes(undefined)) return null;
		const match = await one("SELECT home_team_id, away_team_id FROM matches WHERE match_id = ?1", g.matchId);
		if (!match || ![match.home_team_id, match.away_team_id].includes(g.forTeamId)) return null;
		if (g.scorerId && g.scorerId === g.assistId) return null;
		const known = await db.prepare("SELECT player_id FROM players WHERE player_id IN (?1, ?2)").bind(g.scorerId, g.assistId).all();
		if ((g.scorerId && !known.results.some((r) => r.player_id === g.scorerId)) || (g.assistId && !known.results.some((r) => r.player_id === g.assistId))) return null;
		return g;
	};

	if (route === "goal/replace") {
		const g = await readGoal();
		const r = g && { ...g, oldClientId: body.oldClientId, reason: typeof body.reason === "string" ? body.reason.slice(0, 200) : null };
		if (!r || !CLIENT_ID.test(r.oldClientId ?? "") || r.oldClientId === r.clientId) return respond({ error: "bad_goal" }, 400);
		await write(replaceGoal(r));
		const result = classifyReplace(await one("SELECT * FROM goal_events WHERE client_id = ?1", r.clientId),
			await one("SELECT * FROM goal_events WHERE client_id = ?1", r.oldClientId), r);
		return respond(result, ["saved", "already_saved"].includes(result.status) ? 200 : 409);
	}

	if (route === "goal") {
		const g = await readGoal();
		if (!g) return respond({ error: "bad_goal" }, 400);
		await write(addGoal(g));
		const result = classifyGoal(await one("SELECT * FROM goal_events WHERE client_id = ?1", g.clientId), g);
		return respond(result, ["saved", "already_saved"].includes(result.status) ? 200 : 409);
	}

	if (route === "goal/void") {
		const v = { ...base, clientId: body.clientId, reason: typeof body.reason === "string" ? body.reason.slice(0, 200) : null };
		if (!CLIENT_ID.test(v.clientId ?? "")) return respond({ error: "bad_void" }, 400);
		await write(voidGoal(v));
		const result = classifyVoid(await one("SELECT * FROM goal_events WHERE client_id = ?1", v.clientId), v);
		return respond(result, ["voided", "already_voided"].includes(result.status) ? 200 : 409);
	}

	if (route === "attendance") {
		const f = body.from;
		const from = f === null ? null : f && typeof f === "object" && Number.isInteger(f.games) && ID.test(f.teamId ?? "") ? { games: f.games, teamId: f.teamId } : undefined;
		const a = { ...base, league: body.league, week: body.week, playerId: body.playerId, teamId: body.teamId, games: intOrNull(body.games, 0, 6), from };
		if (!LEAGUE_ID.test(a.league ?? "") || !Number.isInteger(a.week) || !ID.test(a.playerId ?? "") || !ID.test(a.teamId ?? "") || a.games == null || from === undefined) {
			return respond({ error: "bad_attendance" }, 400);
		}
		const ok = await one(`SELECT (SELECT 1 FROM players WHERE player_id = ?1) AS p, (SELECT 1 FROM teams WHERE league_id = ?2 AND team_id = ?3) AS t`,
			a.playerId, a.league, a.teamId);
		if (!ok?.p || !ok?.t) return respond({ error: "bad_attendance" }, 400);
		const before = await one("SELECT approved_at FROM league_weeks WHERE league_id = ?1 AND week = ?2", a.league, a.week);
		if (!before) return respond({ error: "no_week" }, 404);
		await write(setAttendance(a));
		const row = await one("SELECT team_id, games, write_id FROM attendance WHERE league_id = ?1 AND week = ?2 AND player_id = ?3", a.league, a.week, a.playerId);
		if (row?.write_id === a.writeId) return respond({ status: "saved" });
		if (row && row.games === a.games && row.team_id === a.teamId) return respond({ status: "unchanged" });
		if (before.approved_at) return respond({ status: "week_closed" }, 409);
		// Someone changed it after this phone looked: keep theirs, show this one to check.
		return respond({ status: "changed_elsewhere", now: row ? { games: row.games, teamId: row.team_id } : null }, 409);
	}

	if (route === "match-status") {
		const STATUSES = ["scheduled", "played", "cancelled"];
		const s = { ...base, matchId: body.matchId, status: body.status, from: body.from };
		if (!MATCH_ID.test(s.matchId ?? "") || !STATUSES.includes(s.status) || !STATUSES.includes(s.from)) return respond({ error: "bad_status" }, 400);
		await write(setMatchStatus(s));
		const row = await one("SELECT status, write_id FROM matches WHERE match_id = ?1", s.matchId);
		if (!row) return respond({ error: "no_match" }, 404);
		if (row.write_id === s.writeId) return respond({ status: "saved" });
		if (row.status === s.status) return respond({ status: "unchanged" });
		const open = await one(`SELECT 1 AS o FROM matches m JOIN league_weeks w ON w.league_id = m.league_id AND w.week = m.week
			WHERE m.match_id = ?1 AND w.approved_at IS NULL`, s.matchId);
		if (!open) return respond({ status: "week_closed" }, 409);
		return respond({ status: "changed_elsewhere", now: row.status }, 409);
	}

	if (route === "approve") {
		if (me.role !== "owner") return respond({ error: "owner_only" }, 403);
		const p = { ...base, league: body.league, week: body.week, seenVersion: body.seenVersion };
		if (!LEAGUE_ID.test(p.league ?? "") || !Number.isInteger(p.week) || !Number.isInteger(p.seenVersion)) return respond({ error: "bad_approve" }, 400);
		// Every write bumps draft_version, and approveWeek only closes the week
		// at p.seenVersion, so the problems read here are those of exactly the
		// records being approved.
		const now = await readWeek(db, p.league, p.week);
		if (!now) return respond({ error: "no_week" }, 404);
		if (!now.approved && now.draftVersion === p.seenVersion) {
			const blocks = now.problems.filter((x) => x.level === "block");
			if (blocks.length) return respond({ status: "blocked", problems: blocks }, 409);
		}
		await write(approveWeek(p));
		const result = classifyApproval(await one("SELECT * FROM league_weeks WHERE league_id = ?1 AND week = ?2", p.league, p.week), p);
		if (result.status === "approved") {
			result.publishedVersion = (await one("SELECT published_version FROM publish_state WHERE id = 1")).published_version;
		}
		if (result.status === "blocked") result.problems = (await readWeek(db, p.league, p.week)).problems.filter((x) => x.level === "block");
		return respond(result, result.status === "approved" ? 200 : 409);
	}

	if (route === "correct") {
		if (!me.canCorrect) return respond({ error: "owner_only" }, 403);
		const c = readCorrection(body);
		if (!c) return respond({ error: "bad_correction" }, 400);
		const now = await readWeek(db, c.league, c.week);
		if (!now) return respond({ error: "no_week" }, 404);
		const stale = async () => {
			// The same request sent again because its answer got lost is not a conflict.
			const done = await one(CORRECTION_DONE_SQL, `${c.league}|${c.week}`, c.requestId);
			return done ? respond({ status: "already_saved" }) : respond({ status: "stale" }, 409);
		};
		if (now.draftVersion !== c.seenVersion) return stale();
		if (!now.approved) return respond({ status: "not_confirmed" }, 409);
		if (!now.byGoal) return respond({ status: "not_by_goal" }, 409);
		const plan = planCorrection(now, c);
		if (plan.error) return respond({ error: plan.error }, 400);
		// Only what the correction itself would break: a week confirmed long ago may carry an old oddity.
		const old = new Set(now.problems.map((x) => JSON.stringify(x)));
		const problems = weekProblems(plan.matches, plan.goals, plan.attendance, plan.squad, matchMinutes(c.league))
			.filter((x) => x.level === "block" && !old.has(JSON.stringify(x)));
		if (plan.newcomers.length) {
			const others = (await db.prepare(`SELECT player_id, week, team_id FROM attendance WHERE league_id = ?1 AND week <> ?2
				AND player_id IN (SELECT value FROM json_each(?3))`).bind(c.league, c.week, JSON.stringify(plan.newcomers.map((a) => a.playerId))).all()).results;
			const confirmed = (await db.prepare("SELECT week FROM league_weeks WHERE league_id = ?1 AND approved_at IS NOT NULL")
				.bind(c.league).all()).results.map((r) => r.week);
			problems.push(...newcomerProblems(plan.newcomers, c.week, others, confirmed));
		}
		if (problems.length) return respond({ status: "blocked", problems }, 409);
		const before = now.matches.map((m) => ({ match_id: m.match_id, home: m.home_score, away: m.away_score }));
		await write(correctWeek({ ...base, ...c, newcomers: plan.newcomers, before, after: plan.scores }));
		const week = await one("SELECT write_id FROM league_weeks WHERE league_id = ?1 AND week = ?2", c.league, c.week);
		return week.write_id === base.writeId ? respond({ status: "saved" }) : stale();
	}

	if (route === "player-name") {
		if (!me.canCorrect) return respond({ error: "owner_only" }, 403);
		const n = { ...base, playerId: body.playerId, from: body.from, name: cleanName(body.name) };
		if (!ID.test(n.playerId ?? "") || typeof n.from !== "string" || !n.name) return respond({ error: "bad_name" }, 400);
		await write(renamePlayer(n));
		const player = await one("SELECT name FROM players WHERE player_id = ?1", n.playerId);
		if (!player) return respond({ error: "no_player" }, 404);
		if (player.name === n.name) return respond({ status: "saved", name: n.name });
		if (player.name !== n.from) return respond({ status: "changed_elsewhere", now: player.name }, 409);
		return respond({ status: "name_taken" }, 409);
	}

	return respond({ error: "not_found" }, 404);
}

/** A correction request in the shape planCorrection takes, or null. What it says is checked against the week there. */
function readCorrection(body) {
	const lists = ["goals", "voids", "attendance", "matches"].map((k) => body?.[k] ?? []);
	if (!lists.every((l) => Array.isArray(l) && l.length <= 100) || !lists.some((l) => l.length)) return null;
	if (!LEAGUE_ID.test(body.league ?? "") || !Number.isInteger(body.week) || !Number.isInteger(body.seenVersion) || !CLIENT_ID.test(body.requestId ?? "")) return null;
	const [goals, voids, attendance, matches] = lists;
	const readGoal = (x) => {
		const g = {
			clientId: x?.clientId, matchId: x?.matchId, forTeamId: x?.forTeamId, minute: intOrNull(x?.minute, 1, 60), elapsedS: intOrNull(x?.elapsedS, 0, 3600),
			scorerId: idOrNull(x?.scorerId), assistId: idOrNull(x?.assistId), ownGoal: x?.ownGoal === true, replaces: x?.replaces ?? null,
		};
		if (g.elapsedS != null) g.minute = Math.min(60, Math.max(1, Math.ceil(g.elapsedS / 60)));
		const bad = !CLIENT_ID.test(g.clientId ?? "") || !MATCH_ID.test(g.matchId ?? "") || !ID.test(g.forTeamId ?? "")
			|| (g.replaces !== null && !CLIENT_ID.test(g.replaces)) || [g.minute, g.elapsedS, g.scorerId, g.assistId].includes(undefined);
		return bad ? null : g;
	};
	const c = {
		league: body.league, week: body.week, seenVersion: body.seenVersion, requestId: body.requestId,
		reason: (typeof body.reason === "string" && body.reason.trim().slice(0, 200)) || null,
		goals: goals.map(readGoal), voids,
		attendance: attendance.map((a) => ({ playerId: a?.playerId, teamId: a?.teamId, games: a?.games })),
		matches: matches.map((m) => ({ matchId: m?.matchId, status: m?.status })),
	};
	const once = (ids) => new Set(ids).size === ids.length;
	const ok = !c.goals.includes(null) && voids.every((id) => CLIENT_ID.test(typeof id === "string" ? id : ""))
		&& c.attendance.every((a) => ID.test(a.playerId ?? "") && ID.test(a.teamId ?? "") && intOrNull(a.games, 0, 6) != null) && once(c.attendance.map((a) => a.playerId))
		&& c.matches.every((m) => MATCH_ID.test(m.matchId ?? "") && ["played", "cancelled"].includes(m.status)) && once(c.matches.map((m) => m.matchId));
	return ok ? c : null;
}
