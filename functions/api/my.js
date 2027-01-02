// GET /api/my/record: a signed-in member's own season record and dues, for My KICKS.
//
// Whose record is decided by the session alone: the member it belongs to, then the player
// the president linked them to (member_players). Nothing in the request chooses anyone, and
// a request that carries any parameter is refused. Read only.
//
//   200 { ok, season, name, player, leagues, dues }
//     player   { id, name } (id = the public /players/<id>/ address), or null: not linked to
//              a player (yet), or a manager
//     leagues  newest first, from the same generated file as the public player page, so only
//              approved weeks: { league, team: { name, color, mark? }, place: { rank, of } | null,
//              totals, weeks, badges } (place = the team's official standing, as on /league/)
//     dues     for this semester's book only: { status }, one of
//                paid (cents, paidOn) · unpaid (cents) · waived
//                none         no book for the semester yet, or no line for this player
//                checking     more than one line for this player: never a guess
//                unavailable  the books could not be read (the rest is still answered)
//              null without a linked player. Never another line, a note, a name or a total.
//
// GET /api/my/match: the next league week of this semester (schedule.json), for the 경기 날
// screen: date, place, the member's team and its matches, the member's own answer, and who
// on each team has answered. Answering (RSVP) is open to an active member linked to a player
// drawn into that league, until RSVP_CLOSE (Chicago time) before the day. Only "yes" counts
// as coming; it is a plan, never the league's attendance.
//   200 { ok, match: null | { league, week, date, time, location, closes, open, team,
//         fixtures, answer, teams: [{ name, color, mark?, yes: [names], no: [names] }] },
//         why: null | "no_link" | "not_drawn" | "no_week" }
// POST /api/my/rsvp { key, league, week, answer: "yes" | "no" }: only for that next week, while open.
//   200 { ok, answer } · 409 closed / not_yours / changed (the key is another member's)
// GET /api/my/perks: the member card (name, team) and the partner offers.
// POST /api/my/perk { perkId }: opening a coupon, logged like /api/perks/redeem (by player
//   id, or member id for a member who isn't a player), without the shared member code.
//   200 { ok, redeemedAt, now, name, team }: name and team of the member it was logged under.
// GET /api/my/settle: 정산 — this semester's dues and club charges that are the member's
//   (finance database) and their shares of staff members' settlements (members database), each
//   with its own report (송금했어요) and the reason of a turned-down one (src/lib/my-settle.js).
//   200 { ok, club: [...] | null (books unreadable), personal: [...] }
// POST /api/my/settle/report { kind: dues | charge | share, id, cents, clientId }: 송금했어요, at
//   the amount on screen. Never money. 200 { ok } · 409 not_yours / changed / already / conflict
// POST /api/my/settle/withdraw { kind, report }: take my own open report back. 200 · 409
// GET /api/my/character: 내 캐릭터 — the parts the member picked and what they wear (src/lib/my-character.js).
//   Only ever their own here. Saved, it is also drawn on their public player page once they are linked to a
//   player (functions/players.js); linked says whether they are. worn = socks, boots, ears, number, band.
//   listed: true only for a PR, Club or Match manager this semester, whose character is on /players/ as well.
//   200 { ok, key, linked, listed?, uniform: { kit, vest, team } of their team now (uniformNow), armband: may wear it,
//   look: { face, skin, hair, dye, eye, brow, mouth, glasses, ...worn } | null } and, only for a member who has a hand-drawn original, original: { drawing, shown, ...worn };
//   only for someone with a role this semester, or with one saved, manager: { look: { face, skin, hair, dye, eye, iris, brow, mouth, blush, glasses, headband, ears, prop, shirt } | null, shown }
// POST /api/my/character/save { key, look }, { key, original: worn } or { key, manager } · /api/my/character/remove
//   { key } (the parts) or { key, manager: true }: 200 { ok } · 409 changed (the key is another member's: someone else signed in meanwhile) /
//   not_yours (no longer active; no original of theirs; a first manager without a role; the armband on someone who isn't a captain)
//
//   401 signed_out · 403 season_pending (not active this semester) · 404 while MEMBER_JOIN
//   isn't "on" · 503 unavailable. POSTs need same-origin and X-Kicks-My: 1.
//   While MEMBER_JOIN is "preview" every route answers 404, exactly as when switched off, to
//   anyone but this semester's president and vice president (previewMember in login.js).
import profiles from "../../src/data/player_profiles.json" with { type: "json" };
import leagues from "../../src/data/leagues.json" with { type: "json" };
import matches from "../../src/data/matches.json" with { type: "json" };
import table from "../../src/data/league_table.json" with { type: "json" };
import schedule from "../../src/data/schedule.json" with { type: "json" };
import perks from "../../src/data/perks.json" with { type: "json" };
import teamInfo from "../../src/data/team-info.json" with { type: "json" };
import teamKits from "../../src/data/team-kits.json" with { type: "json" };
import { chicagoDate } from "./visits.js";
import { findPerk, perkIsOpen, REPEAT_WINDOW_MS, recentSQL, onceSQL } from "./perks.js";
import { loginEnabled, myOpenTo, previewMember, PREVIEW_ROLES, signedInMember, screenKey, rows } from "../../src/lib/members/login.js";
import { loadActorById } from "../../src/lib/members/authz.js";
import { LOGIN_HOSTS } from "./auth.js";
import { readMySettle, reportPaid, withdrawReport, previewGuard, owns } from "../../src/lib/my-settle.js";
import { LISTED, readCharacter, saveCharacter, removeCharacter } from "../../src/lib/my-character.js";
import { wornIn } from "../../src/lib/character/team-kit.js";
import { teamMark } from "../../src/lib/team-mark.js";

const HEADERS = {
	"Cache-Control": "private, no-store",
	"X-Content-Type-Options": "nosniff",
	"X-Robots-Tag": "noindex, nofollow",
	"X-Frame-Options": "DENY",
	"Referrer-Policy": "no-referrer",
};
const json = (body, status = 200) => Response.json(body, { status, headers: HEADERS });
const refuse = (status, code) => json({ ok: false, code }, status);

export const isMyPath = (pathname) => pathname === "/api/my" || pathname.startsWith("/api/my/");

/** A team as the page shows it: its name, its one colour and, if it has a uniform, the small picture's colours. */
function shownTeam(data, league, t) {
	const mark = teamMark(data.teamKits?.kits, league, t.team_id);
	return { name: t.name, color: mark?.color ?? t.color, ...(mark && { mark }) };
}

function leagueRecords(profile, data, standings = table) {
	return (profile?.leagues ?? []).map((s) => {
		const teams = data.leagues.find((l) => l.id === s.league)?.teams ?? [];
		const team = (id) => {
			const t = teams.find((x) => x.team_id === id);
			return t ? shownTeam(data, s.league, t) : null;
		};
		return {
			league: s.league, team: team(s.current_team_id),
			place: (() => {
				const rows = standings.filter((r) => r.league === s.league), row = rows.find((r) => r.team_id === s.current_team_id);
				return row && rows.some((r) => r.played > 0) ? { rank: row.rank, of: rows.length } : null;
			})(),
			totals: { goals: s.season_totals.goals, assists: s.season_totals.assists, weeksAttended: s.season_totals.weeks_attended, weeksPlayed: s.season_totals.weeks_played },
			weeks: s.weekly_stats.map((w) => ({ week: w.week, team: team(w.team_id)?.name ?? null, games: w.games, goals: w.goals, assists: w.assists, ownGoals: w.own_goals })),
			badges: s.badges,
		};
	});
}

/** The member's own dues line in the semester's book. */
async function ownDues(db, season, me) {
	try {
		// The member's line: one with their member_ref, or with none and their linked player (the same rule as 정산).
		const { results } = await db.prepare(`SELECT d.cents, d.waived, e.cents AS paid, e.occurred_on AS paid_on
			FROM dues_members d LEFT JOIN entries e ON e.dues_member_id = d.member_id AND e.voided_at IS NULL AND e.cents > 0
			WHERE d.book_id = ?1 AND ${owns("d")} LIMIT 2`).bind(season, me.member_id, me.player_id ?? null).all();
		if (!results.length) return { status: "none" };
		if (results.length > 1) return { status: "checking" };
		const [line] = results;
		if (line.paid != null) return { status: "paid", cents: Number(line.paid), paidOn: line.paid_on };
		return Number(line.waived) ? { status: "waived" } : { status: "unpaid", cents: Number(line.cents) };
	} catch {
		return { status: "unavailable" };
	}
}

/**
 * The last minute for answering, Chicago time: 23:59 two days before the match day (Thursday
 * 11:59 PM for a Saturday). That minute itself still counts (`rsvpOpen`); the screen shows it.
 */
export const RSVP_CLOSE = { daysBefore: 2, time: "23:59" };

/** Still open at `now` for a match on `date`: up to and including the closing minute. */
export const rsvpOpen = (now, date) => chicagoClock(now) <= rsvpCloses(date);

/** "YYYY-MM-DD HH:MM" in Chicago, comparable as text. */
export function chicagoClock(now) {
	const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
		.formatToParts(new Date(now)).map((x) => [x.type, x.value]));
	return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

export function rsvpCloses(date) {
	const d = new Date(`${date}T12:00:00Z`);
	d.setUTCDate(d.getUTCDate() - RSVP_CLOSE.daysBefore);
	return `${d.toISOString().slice(0, 10)} ${RSVP_CLOSE.time}`;
}

/** This semester's next league week: the first one dated today or later (Chicago). */
export function nextWeek(season, now, data) {
	const today = chicagoDate(new Date(now));
	return data.schedule.filter((e) => e.type === "league" && e.league?.startsWith(`${season}-`) && e.date && e.date >= today)
		.sort((a, b) => a.date.localeCompare(b.date))[0] ?? null;
}

const teamOf = (data, league, id) => {
	const t = data.leagues.find((l) => l.id === league)?.teams.find((x) => x.team_id === id);
	return t ? shownTeam(data, league, t) : null;
};
const section = (data, playerId, league) => data.profiles.find((p) => p.player_id === playerId)?.leagues.find((s) => s.league === league) ?? null;

/**
 * Whether this player is the captain of their team now: in the newest league that has players in it, by the
 * name team-info.json gives. So last league's captains are captains until the next league's teams are in.
 */
export function isCaptain(data, playerId) {
	const league = data.leagues.findLast((l) => data.profiles.some((p) => p.leagues.some((s) => s.league === l.id)));
	const mine = playerId && league ? section(data, playerId, league.id) : null;
	return Boolean(mine) && data.teamInfo[league.id]?.[mine.current_team_id]?.captain === data.profiles.find((p) => p.player_id === playerId).name;
}

/**
 * What this player wears now: the uniform or vest of the team they last played for (their newest league), so it
 * changes by itself with a new league's rosters. { kit, vest, team }: team null = no team ever, or not a player.
 */
export function uniformNow(data, playerId) {
	const last = playerId ? data.profiles.find((p) => p.player_id === playerId)?.leagues[0] : null;
	return { ...wornIn(data.teamKits, last?.league, last?.current_team_id, playerId), team: last ? teamOf(data, last.league, last.current_team_id)?.name ?? null : null };
}

/** The 경기 날 screen's week, as the member may see it. */
async function readMatch(db, season, me, now, data) {
	const e = nextWeek(season, now, data);
	if (!e) return { match: null, why: "no_week" };
	const mine = me.player_id ? section(data, me.player_id, e.league) : null;
	const closes = rsvpCloses(e.date);
	const base = {
		league: e.league, week: e.week, date: e.date, time: e.time_ko ?? e.time ?? null, location: e.location ?? null,
		closes, open: !!mine && rsvpOpen(now, e.date),
	};
	if (!mine) return { match: { ...base, team: null, fixtures: [], answer: null, teams: [] }, why: me.player_id ? "not_drawn" : "no_link" };
	const fixtures = data.matches.filter((m) => m.league === e.league && m.week === e.week
		&& (m.home_team_id === mine.current_team_id || m.away_team_id === mine.current_team_id))
		.map((m) => ({ round: m.round ?? null, status: m.status, against: teamOf(data, e.league, m.home_team_id === mine.current_team_id ? m.away_team_id : m.home_team_id) }));
	// Everyone who has answered: an active member of this semester whose player is in the league.
	const { results } = await db.prepare(`SELECT r.answer, p.player_id FROM rsvp r
		JOIN member_players p ON p.member_id = r.member_id AND p.unlinked_at IS NULL
		JOIN member_terms t ON t.member_id = r.member_id AND t.season = ?3 AND t.status = 'active'
		JOIN members m ON m.member_id = r.member_id AND m.purged_at IS NULL
		WHERE r.league_id = ?1 AND r.week = ?2`).bind(e.league, e.week, season).all();
	const league = data.leagues.find((l) => l.id === e.league);
	const teams = (league?.teams ?? []).map((t) => ({ id: t.team_id, ...shownTeam(data, e.league, t), yes: [], no: [] }));
	for (const row of results) {
		const s = section(data, row.player_id, e.league), p = data.profiles.find((x) => x.player_id === row.player_id);
		const t = s && teams.find((x) => x.id === s.current_team_id);
		if (t) t[row.answer].push(p.name);
	}
	for (const t of teams) { t.yes.sort((a, b) => a.localeCompare(b, "ko")); t.no.sort((a, b) => a.localeCompare(b, "ko")); }
	const own = await db.prepare("SELECT answer FROM rsvp WHERE member_id = ?1 AND league_id = ?2 AND week = ?3").bind(me.member_id, e.league, e.week).first();
	return {
		match: { ...base, team: teamOf(data, e.league, mine.current_team_id), fixtures, answer: own?.answer ?? null,
			teams: teams.map(({ id, ...t }) => ({ ...t, mine: id === mine.current_team_id })) },
		why: null,
	};
}

async function readBody(request) {
	if (request.headers.get("X-Kicks-My") !== "1" || request.headers.get("Origin") !== new URL(request.url).origin) return null;
	const text = await request.text();
	if (text.length > 1000) return null;
	try { const b = JSON.parse(text); return b && typeof b === "object" && !Array.isArray(b) ? b : null; } catch { return null; }
}

const ROUTES = { "/api/my/record": "GET", "/api/my/match": "GET", "/api/my/rsvp": "POST", "/api/my/perks": "GET", "/api/my/perk": "POST",
	"/api/my/settle": "GET", "/api/my/settle/report": "POST", "/api/my/settle/withdraw": "POST",
	"/api/my/character": "GET", "/api/my/character/save": "POST", "/api/my/character/remove": "POST" };
const WRITE_STATUS = { bad_request: 400, not_yours: 409, changed: 409, already: 409, conflict: 409, unavailable: 503 };

/**
 * deps: { hosts?, allowHttp?, now?, profiles?, leagues?, matches?, schedule?, perks?, teamInfo?, teamKits?, table?, visits? } — stand-ins for
 * tests and the local preview. `now` is a time or a function giving one (read again after a POST body has arrived).
 */
export async function handleMy(request, env, deps = {}) {
	const url = new URL(request.url);
	const open = myOpenTo(env);
	if (!loginEnabled(env) || !open || !(deps.hosts ?? LOGIN_HOSTS).includes(url.hostname) || (url.protocol !== "https:" && !deps.allowHttp)
		|| !ROUTES[url.pathname]) return refuse(404, "not_found");
	// Preview: anyone else gets the switched-off answer, before anything else is looked at.
	if (open === "preview" && !(await previewMember(request, env, typeof deps.now === "function" ? deps.now() : deps.now ?? Date.now()))) return refuse(404, "not_found");
	if (request.method !== ROUTES[url.pathname]) return refuse(405, "method");
	const site = request.headers.get("Sec-Fetch-Site");
	if (site && site !== "same-origin") return refuse(403, "forbidden");
	if (url.search) return refuse(400, "bad_request");
	const db = env.MEMBERS_DB, season = env.KICKS_CURRENT_SEASON;
	if (!/^(SP|FA)\d\d$/.test(season ?? "")) return refuse(503, "unavailable");
	if (ROUTES[url.pathname] === "POST" && !(request.headers.get("Origin") === url.origin && request.headers.get("X-Kicks-My") === "1")) return refuse(403, "forbidden");
	try {
		const clock = typeof deps.now === "function" ? deps.now : () => deps.now ?? Date.now();
		const who = await signedInMember(request, env, clock());
		if (!who) return refuse(401, "signed_out");
		const actor = await loadActorById(rows(db), who.memberId, season);
		if (!actor?.active) return refuse(403, "season_pending");
		const me = await db.prepare(`SELECT m.member_id, m.display_name, p.player_id FROM members m
			LEFT JOIN member_players p ON p.member_id = m.member_id AND p.unlinked_at IS NULL
			WHERE m.member_id = ?1 AND m.purged_at IS NULL`).bind(who.memberId).first();
		if (!me) return refuse(401, "signed_out");
		const now = clock(), key = await screenKey(me.member_id);
		const data = { profiles: deps.profiles ?? profiles, leagues: deps.leagues ?? leagues, matches: deps.matches ?? matches, schedule: deps.schedule ?? schedule, perks: deps.perks ?? perks, teamInfo: deps.teamInfo ?? teamInfo, teamKits: deps.teamKits ?? teamKits };
		if (url.pathname !== "/api/my/record") return await memberRoute(url.pathname, request, env, { db, season, me, key, now, clock, data, staff: actor.roles.size > 0, listed: [...actor.roles].some((r) => Object.hasOwn(LISTED, r)), visits: deps.visits ?? env.VISITS_DB, preview: open === "preview" });
		const base = { ok: true, key, season, name: me.display_name };
		if (!me.player_id) return json({ ...base, player: null, leagues: [], dues: null });
		// No profile yet: a player drawn into a league whose rosters the site doesn't have.
		const profile = (deps.profiles ?? profiles).find((p) => p.player_id === me.player_id);
		return json({
			...base,
			player: profile ? { id: profile.id, name: profile.name } : { id: null, name: null },
			leagues: leagueRecords(profile, data, deps.table ?? table),
			dues: await ownDues(env.FINANCE_DB, season, me),
		});
	} catch {
		return refuse(503, "unavailable");
	}
}

/** The routes after the record: same member, same checks done. */
async function memberRoute(path, request, env, { db, season, me, key, now: readAt, clock, data, staff, listed, visits, preview }) {
	// A POST is judged at the time its body has arrived, not when the request started.
	const now = ROUTES[path] === "POST" ? null : readAt;
	// Preview: whether this is still a president or vice president is asked again once the body is in.
	const stillPreview = async () => !preview || Boolean(await previewMember(request, env, clock()));
	if (path === "/api/my/match") {
		// 다가오는 일정: the next three dated events of the season calendar, as the Schedule page shows them.
		const today = chicagoDate(new Date(now));
		const upcoming = data.schedule.filter((e) => e.date && e.date >= today).sort((a, b) => a.date.localeCompare(b.date)).slice(0, 3)
			.map((e) => ({ date: e.date, type: e.type, league: e.league ?? null, week: e.week ?? null, title: e.title, titleKo: e.title_ko ?? null }));
		// This semester's league weeks and their dates, for 내 시즌's week list.
		const calendar = data.schedule.filter((e) => e.type === "league" && e.league?.startsWith(`${season}-`) && e.date)
			.map((e) => ({ league: e.league, week: e.week, date: e.date }));
		return json({ ok: true, key, ...(await readMatch(db, season, me, now, data)), upcoming, calendar });
	}
	if (path === "/api/my/rsvp") {
		const b = await readBody(request);
		if (!(await stillPreview())) return refuse(404, "not_found");
		if (!b || typeof b.key !== "string" || !["yes", "no"].includes(b.answer) || typeof b.league !== "string" || !Number.isInteger(b.week)) return refuse(400, "bad_request");
		// Drawn for someone else, before another sign-in in that browser: not this member's answer.
		if (b.key !== key) return refuse(409, "changed");
		const at = clock();
		const e = nextWeek(season, at, data);
		// Only the week the screen offers, only for someone on a team in it, only before it closes.
		if (!e || e.league !== b.league || e.week !== b.week || !me.player_id || !section(data, me.player_id, e.league)) return refuse(409, "not_yours");
		if (!rsvpOpen(at, e.date)) return refuse(409, "closed");
		// Written only while the member is still what was checked above: not purged, active this
		// semester, linked to the same player. A purge, a deactivation or an unlink that lands while
		// this request is on its way leaves nothing behind. The same answer again keeps its time.
		// In preview, also only while they still hold the president's or vice president's role.
		const r = await db.prepare(`INSERT INTO rsvp (member_id, league_id, week, answer, answered_at)
			SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM members m
				JOIN member_terms t ON t.member_id = m.member_id AND t.season = ?6 AND t.status = 'active'
				JOIN member_players p ON p.member_id = m.member_id AND p.unlinked_at IS NULL AND p.player_id = ?7
				WHERE m.member_id = ?1 AND m.purged_at IS NULL)
			AND (?8 = 0 OR EXISTS (SELECT 1 FROM role_grants g WHERE g.member_id = ?1 AND g.season = ?6 AND g.revoked_at IS NULL
				AND g.role IN (${PREVIEW_ROLES.map((r) => `'${r}'`).join(", ")})))
			ON CONFLICT (member_id, league_id, week) DO UPDATE SET answer = excluded.answer,
				answered_at = CASE WHEN rsvp.answer = excluded.answer THEN rsvp.answered_at ELSE excluded.answered_at END`)
			.bind(me.member_id, e.league, e.week, b.answer, new Date(at).toISOString(), season, me.player_id, preview ? 1 : 0).run();
		if (!r.meta?.changes) return refuse(409, "not_yours");
		return json({ ok: true, answer: b.answer });
	}
	if (path.startsWith("/api/my/settle")) {
		const finance = env.FINANCE_DB ?? null;
		if (path === "/api/my/settle") {
			const { club, personal } = await readMySettle({ finance, members: db, season, me });
			return json({ ok: true, key, club, personal });
		}
		const body = await readBody(request);
		if (!(await stillPreview())) return refuse(404, "not_found");
		const args = { finance, members: db, season, me, body, now: clock() };
		const r = path === "/api/my/settle/report" ? await reportPaid({ ...args, guard: previewGuard(preview ? PREVIEW_ROLES : null) }) : await withdrawReport(args);
		return r.status === "ok" ? json({ ok: true }) : refuse(WRITE_STATUS[r.status] ?? 503, r.status);
	}
	const captain = path.startsWith("/api/my/character") && isCaptain(data, me.player_id) ? me.player_id : null; // whose armband it is: asked again inside the save
	if (path === "/api/my/character") return json({ ok: true, key, linked: Boolean(me.player_id), ...(listed && { listed }), uniform: uniformNow(data, me.player_id), ...(await readCharacter({ db, me, captain, staff })) });
	if (path.startsWith("/api/my/character/")) {
		const body = await readBody(request);
		if (!(await stillPreview())) return refuse(404, "not_found");
		const args = { db, season, me, key, body, now: clock() };
		const r = path === "/api/my/character/save" ? await saveCharacter({ ...args, captain, guard: previewGuard(preview ? PREVIEW_ROLES : null) }) : await removeCharacter(args);
		return r.status === "ok" ? json({ ok: true }) : refuse(WRITE_STATUS[r.status] ?? 503, r.status);
	}
	const profile = me.player_id ? data.profiles.find((p) => p.player_id === me.player_id) : null;
	const latest = profile?.leagues[0];
	const card = { name: me.display_name, team: latest ? teamOf(data, latest.league, latest.current_team_id) : null };
	if (path === "/api/my/perks") {
		const today = chicagoDate(new Date(now));
		return json({
			ok: true, season, ...card,
			perks: data.perks.map((p) => ({ id: p.perk_id, name: p.name, short: p.short_ko ?? p.short, offer: p.offer_ko, offerEn: p.offer_en, until: p.valid_until ?? null, open: perkIsOpen(p, today) })),
		});
	}
	// path === "/api/my/perk": the same log as the member-code screen, one row per 30 minutes.
	// The answer carries whose card it was logged under, so the page shows that, not what it last drew.
	const b = await readBody(request);
	if (!(await stillPreview())) return refuse(404, "not_found");
	const at = clock();
	const perk = b && typeof b.perkId === "string" ? findPerk(b.perkId, data.perks) : null;
	const date = chicagoDate(new Date(at));
	if (!perkIsOpen(perk, date)) return refuse(404, "perk");
	if (!visits) return refuse(503, "unavailable");
	const who = me.player_id ?? me.member_id, since = new Date(at - REPEAT_WINDOW_MS).toISOString(), iso = new Date(at).toISOString();
	// One statement: two opens at once log one row, as do two within the window one after the other.
	await visits.prepare(onceSQL).bind(perk.perk_id, who, iso, date, since).run();
	const row = await visits.prepare(recentSQL).bind(who, perk.perk_id, since).first();
	return json({ ok: true, redeemedAt: row?.redeemed_at ?? iso, now: at, ...card });
}

