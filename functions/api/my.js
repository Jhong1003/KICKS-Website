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
//              approved weeks: { league, team: { name, color }, totals, weeks, badges }
//     dues     for this semester's book only: { status }, one of
//                paid (cents, paidOn) · unpaid (cents) · waived
//                none         no book for the semester yet, or no line for this player
//                checking     more than one line for this player: never a guess
//                unavailable  the books could not be read (the rest is still answered)
//              null without a linked player. Never another line, a note, a name or a total.
//   401 signed_out · 403 season_pending (not active this semester) · 404 while MEMBER_JOIN
//   isn't "on" · 503 unavailable
import profiles from "../../src/data/player_profiles.json" with { type: "json" };
import leagues from "../../src/data/leagues.json" with { type: "json" };
import { loginEnabled, memberJoinOpen, signedInMember, rows } from "../../src/lib/members/login.js";
import { loadActorById } from "../../src/lib/members/authz.js";
import { LOGIN_HOSTS } from "./auth.js";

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

function leagueRecords(profile, allLeagues) {
	return (profile?.leagues ?? []).map((s) => {
		const teams = allLeagues.find((l) => l.id === s.league)?.teams ?? [];
		const team = (id) => {
			const t = teams.find((x) => x.team_id === id);
			return t ? { name: t.name, color: t.color } : null;
		};
		return {
			league: s.league, team: team(s.current_team_id),
			totals: { goals: s.season_totals.goals, assists: s.season_totals.assists, weeksAttended: s.season_totals.weeks_attended, weeksPlayed: s.season_totals.weeks_played },
			weeks: s.weekly_stats.map((w) => ({ week: w.week, team: team(w.team_id)?.name ?? null, games: w.games, goals: w.goals, assists: w.assists, ownGoals: w.own_goals })),
			badges: s.badges,
		};
	});
}

/** This player's own line in the semester's book. */
async function ownDues(db, season, playerId) {
	try {
		const { results } = await db.prepare(`SELECT d.cents, d.waived, e.cents AS paid, e.occurred_on AS paid_on
			FROM dues_members d LEFT JOIN entries e ON e.dues_member_id = d.member_id AND e.voided_at IS NULL
			WHERE d.book_id = ?1 AND d.player_id = ?2 LIMIT 2`).bind(season, playerId).all();
		if (!results.length) return { status: "none" };
		if (results.length > 1) return { status: "checking" };
		const [line] = results;
		if (line.paid != null) return { status: "paid", cents: Number(line.paid), paidOn: line.paid_on };
		return Number(line.waived) ? { status: "waived" } : { status: "unpaid", cents: Number(line.cents) };
	} catch {
		return { status: "unavailable" };
	}
}

/** deps: { hosts?, now?, profiles?, leagues? } — stand-ins for tests. */
export async function handleMy(request, env, deps = {}) {
	const url = new URL(request.url);
	if (!loginEnabled(env) || !memberJoinOpen(env) || !(deps.hosts ?? LOGIN_HOSTS).includes(url.hostname) || url.protocol !== "https:"
		|| url.pathname !== "/api/my/record") return refuse(404, "not_found");
	if (request.method !== "GET") return refuse(405, "method");
	const site = request.headers.get("Sec-Fetch-Site");
	if (site && site !== "same-origin") return refuse(403, "forbidden");
	if (url.search) return refuse(400, "bad_request");
	const db = env.MEMBERS_DB, season = env.KICKS_CURRENT_SEASON;
	if (!/^(SP|FA)\d\d$/.test(season ?? "")) return refuse(503, "unavailable");
	try {
		const who = await signedInMember(request, env, deps.now ?? Date.now());
		if (!who) return refuse(401, "signed_out");
		const actor = await loadActorById(rows(db), who.memberId, season);
		if (!actor?.active) return refuse(403, "season_pending");
		const me = await db.prepare(`SELECT m.display_name, p.player_id FROM members m
			LEFT JOIN member_players p ON p.member_id = m.member_id AND p.unlinked_at IS NULL
			WHERE m.member_id = ?1 AND m.purged_at IS NULL`).bind(who.memberId).first();
		if (!me) return refuse(401, "signed_out");
		const base = { ok: true, season, name: me.display_name };
		if (!me.player_id) return json({ ...base, player: null, leagues: [], dues: null });
		// No profile yet: a player drawn into a league whose rosters the site doesn't have.
		const profile = (deps.profiles ?? profiles).find((p) => p.player_id === me.player_id);
		return json({
			...base,
			player: profile ? { id: profile.id, name: profile.name } : { id: null, name: null },
			leagues: leagueRecords(profile, deps.leagues ?? leagues),
			dues: await ownDues(env.FINANCE_DB, season, me.player_id),
		});
	} catch {
		return refuse(503, "unavailable");
	}
}
