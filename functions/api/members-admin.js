// /api/members/admin/* — staff operations, president only (src/lib/members/ops.js).
//
//   GET  /api/members/admin/me           who is signed in, the current and next semester
//   GET  /api/members/admin/staff        everyone, with roles, tasks and leads per semester
//   GET  /api/members/admin/operations   the operations so far (ids and codes only)
//   GET  /api/members/admin/audit        the audit log (readAudit in audit.js)
//   POST /api/members/admin/op           { opId, kind, … }  one operation, one batch
//                                        (after a registration, `player`: the player they are linked to by now, or null)
//   GET  /api/members/admin/members      the 회원 tab: waiting requests, members, the league's players
//                                        (links members to the player with their name first, autoLinkPlayers)
//   POST /api/members/admin/join/approve       { requestId, name, playerId, noLink? }   one request (name: as the screen
//                                        showed it; playerId null = link later; noLink: and never by name alone)
//   POST /api/members/admin/join/approve-list  { items: [{ requestId, name, playerId }] }  at most BULK_MAX
//   POST /api/members/admin/join/reject        { requestId }
//   POST /api/members/admin/join/rename        { requestId, name, from }   corrects a waiting request's name
//   POST /api/members/admin/member/rename      { memberId, name, from }    corrects a member's (from: as the screen showed it)
//   POST /api/members/admin/player/link        { memberId, name, playerId, lastLink }   (name, lastLink: as the screen showed them)
//   POST /api/members/admin/player/unlink      { linkId, memberId }
//   POST /api/members/admin/sign-out           { memberId }   ends all their Google sign-ins, roles stay (no league database)
//   POST /api/members/admin/terms              { season, items: [{ memberId, rev, to }] }  this or the next semester
//        (src/lib/members/join.js; `members.join.manage`. The players come from the league
//        database (LEAGUE_DB), read only; without it these routes answer 503.)
//   POST /api/members/admin/signin-check  {}  a usable president signing in through this
//                                        app while recovery is needed (what "resume" on
//                                        the recovery path waits for); grants nothing
//   GET  /api/members/admin/login        a plain "signed in" note to open in a new tab:
//                                        reaching it at all makes Access sign the person in
//                                        to this app. No database, no address, nothing read
//                                        from the request, so it is answered before the
//                                        same-origin check (a typed address or the return
//                                        from Access's login is never same-origin).
//
// While recovery is needed (recovery_state.needs_recovery_since, set by an emergency
// lockout on /api/members/recovery/*) every route but signin-check answers 503
// recovery_needed, and so does /api/recruit/admin/*.
//
// And, for the person being registered, an address check with no database at all:
//   GET  /api/recruit/admin/whoami       the e-mail address in this sign-in, nothing else
// It sits under the recruiting admin path so the recruiting Access app (the one a new
// staff member is added to) covers it; handleWhoami below answers it.
//
// Routed on the live site by worker/members.js and on the test host by
// d1/members_test_worker.mjs, neither with any stand-in; on this computer the local
// Worker runs it against a local test database.
//
// Sign-in: by default the Cloudflare Access JWT checked with accessEmail from league.js
// against this API's own Access app (env.STAFF_ACCESS_AUD; the address check uses the
// recruiting app's env.RECRUIT_ACCESS_AUD), with no local stand-in. The local Worker
// passes deps.signedInEmail instead. A Google session (src/lib/members/login.js) counts
// first, as the staff address it came through; /whoami stays Access-only (recovery). Who may do anything here comes only from the
// kicks-members rows for the club's current semester (deps.roleSeason, else
// env.KICKS_CURRENT_SEASON), never from the request: `members.ops` (H). A failed lookup
// refuses (503). Every POST: same origin, X-Kicks-Members-Admin: 1, Sec-Fetch-Site
// same-origin when sent, JSON, at most MEMBERS_MAX_BYTES. Every answer is no-store.
import { accessEmail } from "./league.js";
import { staffSignIn, sameMember } from "../../src/lib/members/login.js";
import { readLimited } from "./recruit.js";
import { loadAdminActor, rowsOf } from "../../src/lib/application/admin.js";
import { decide } from "../../src/lib/members/authz.js";
import { readAudit } from "../../src/lib/members/audit.js";
import { SEASON_RE, nextSeason, readStaff, readOperations, runOp } from "../../src/lib/members/ops.js";
import { approveRequest, approveRequests, autoLinkPlayers, leaguePlayers, linkPlayer, linkedPlayer, listRequests, readMembers, rejectRequest, renameMember, renameRequest, setTerms, unlinkPlayer, endSignIns } from "../../src/lib/members/join.js";
import { recoveryNeeded, recordSignin } from "../../src/lib/members/recovery.js";

const HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const json = (body, status = 200) => Response.json(body, { status, headers: HEADERS });
const refuse = (status, code) => json({ ok: false, code }, status);

export const MEMBERS_MAX_BYTES = 16384;

/** The page GET /api/members/admin/login shows (plain text, Korean, the recruiting page links to it). */
export const LOGIN_NOTE = "운영진 로그인이 되었습니다. 이 탭을 닫고 모집 관리 화면으로 돌아가 '다시 확인'이나 같은 버튼을 다시 눌러 주세요.\n";
const PREFIX = "/api/members/admin/";
const STATUS_FOR = { no_member: 403, inactive: 403, no_permission: 403, unknown_action: 403, lookup_failed: 503 };

/** HTTP answer for each runOp status. */
const OUTCOME = {
	applied: 200, done_before: 200,
	invalid: [400, "bad_request"], not_found: [404, "not_found"], conflict: [409, "conflict"], stale: [409, "stale"],
	email_taken: [409, "email_taken"], inactive: [409, "inactive"], already: [409, "already"], not_held: [409, "not_held"],
	not_inactive: [409, "not_inactive"], no_change: [409, "no_change"], last_president: [409, "last_president"],
	not_staff: [422, "not_staff"], evaluator_president: [422, "evaluator_president"], no_application: [422, "no_application"], records_deleted: [409, "records_deleted"],
};

/** HTTP answer for each join.js status that did nothing; the others are the wanted outcome. */
const JOIN_REFUSED = {
	invalid: [400, "bad_request"], gone: [404, "gone"], not_found: [404, "not_found"], unknown_player: [422, "unknown_player"],
	already_member: [409, "already_member"], address_taken: [409, "address_taken"], player_linked: [409, "player_linked"],
	member_linked: [409, "member_linked"], stale: [409, "stale"], invalid_name: [422, "invalid_name"],
};
/** The 회원 tab's POST routes: the keys each takes, and what it runs. */
const JOIN_POST = {
	"join/approve": [["requestId", "name", "playerId", "noLink"], approveRequest],
	"join/approve-list": [["items"], async (db, body, ctx) => ({ results: await approveRequests(db, body.items, ctx) })],
	"join/reject": [["requestId"], rejectRequest],
	"join/rename": [["requestId", "name", "from"], renameRequest],
	"member/rename": [["memberId", "name", "from"], renameMember],
	"player/link": [["memberId", "name", "playerId", "lastLink"], linkPlayer],
	"player/unlink": [["linkId", "memberId"], unlinkPlayer],
	"sign-out": [["memberId"], endSignIns],
	terms: [["season", "items"], async (db, body, ctx) => ({
		results: [ctx.season, nextSeason(ctx.season)].includes(body.season) ? await setTerms(db, body, ctx) : null })],
};

const staffAccess = (request, env) => accessEmail(request, { ...env, ACCESS_AUD: env?.STAFF_ACCESS_AUD }, null);
const recruitAccess = (request, env) => accessEmail(request, { ...env, ACCESS_AUD: env?.RECRUIT_ACCESS_AUD }, null);

/** GET /api/recruit/admin/whoami: the signed-in address only. No database, no roles. */
export async function handleWhoami(request, env, deps = {}) {
	if (request.method !== "GET") return refuse(405, "method");
	const site = request.headers.get("Sec-Fetch-Site");
	if (site && site !== "same-origin" && site !== "none") return refuse(403, "forbidden");
	const email = await (deps.signedInEmail ?? recruitAccess)(request, env);
	return email ? json({ ok: true, email }) : refuse(401, "signed_out");
}

/** autoLinkPlayers, never in the way of what it follows: when it can't run, the hourly run tries again. */
const linkByName = async (db, players) => { try { await autoLinkPlayers(db, { players }); } catch { /* later */ } };

/** Routes /api/members/admin/*. deps: { signedInEmail?(request, env), roleSeason?, players? (the local Worker's made-up list) }. */
export async function handleMembersAdmin(request, env, deps = {}) {
	const url = new URL(request.url);
	const route = url.pathname.startsWith(PREFIX) ? url.pathname.slice(PREFIX.length) : null;
	const routes = { me: ["GET"], staff: ["GET"], operations: ["GET"], audit: ["GET"], op: ["POST"], "signin-check": ["POST"],
		members: ["GET"], ...Object.fromEntries(Object.keys(JOIN_POST).map((r) => [r, ["POST"]])) };
	if (route === "login") {
		if (request.method !== "GET") return refuse(405, "method");
		return new Response(LOGIN_NOTE, { headers: { ...HEADERS, "Content-Type": "text/plain; charset=utf-8" } });
	}
	if (!route || !Object.hasOwn(routes, route)) return refuse(404, "not_found");
	if (!routes[route].includes(request.method)) return refuse(405, "method");
	try {
		const site = request.headers.get("Sec-Fetch-Site");
		if (site && site !== "same-origin") return refuse(403, "forbidden");
		let body = null;
		if (request.method === "POST") {
			if (request.headers.get("Origin") !== url.origin || request.headers.get("X-Kicks-Members-Admin") !== "1") return refuse(403, "forbidden");
			if (!/^application\/json(\s*;|$)/i.test(request.headers.get("Content-Type") ?? "")) return refuse(415, "bad_request");
			const read = await readLimited(request, MEMBERS_MAX_BYTES);
			if (read.error === "too_large") return refuse(413, "too_large");
			if (read.error) return refuse(400, "bad_request");
			try { body = JSON.parse(read.text); } catch { return refuse(400, "bad_request"); }
			if (!body || typeof body !== "object" || Array.isArray(body)) return refuse(400, "bad_request");
		}
		const db = env?.MEMBERS_DB;
		const current = deps.roleSeason ?? env?.KICKS_CURRENT_SEASON;
		if (!db || !SEASON_RE.test(current ?? "")) return refuse(503, "unavailable");

		// The Google session (own sign-in) first, then this app's Access token.
		const who = await staffSignIn(request, env, deps.signedInEmail ?? staffAccess);
		if (!who) return refuse(401, "signed_out");
		const email = who.email;
		const blocked = await recoveryNeeded(db);
		if (blocked && route !== "signin-check") return refuse(503, "recovery_needed");
		let actor;
		try {
			actor = await loadAdminActor(db, email, current);
		} catch {
			return refuse(503, "unavailable");
		}
		if (!sameMember(who, actor)) return refuse(401, "signed_out");
		const joining = route === "members" || Object.hasOwn(JOIN_POST, route);
		const d = decide(actor, joining ? "members.join.manage" : "members.ops");
		if (!d.allow) return refuse(STATUS_FOR[d.status] ?? 403, d.status === "lookup_failed" ? "unavailable" : "no_permission");

		if (route === "signin-check") {
			if (Object.keys(body).length) return refuse(400, "bad_request");
			return json({ ok: true, recorded: await recordSignin(db, actor.memberId, email, current) });
		}

		if (joining) {
			// Cutting off a lost phone must not wait for the league database.
			const players = route === "sign-out" ? [] : deps.players ?? await leaguePlayers(env.LEAGUE_DB);
			if (route === "members") {
				const seasons = [current, nextSeason(current)];
				await linkByName(db, players);
				const [requests, list] = await Promise.all([listRequests(db, { players }), readMembers(db, { seasons, players })]);
				return json({ ok: true, seasons, requests, ...list, players });
			}
			const [keys, act] = JOIN_POST[route];
			if (Object.keys(body).some((k) => !keys.includes(k))) return refuse(400, "bad_request");
			const result = await act(db, body, { actor, actorEmail: email, season: current, players });
			if (result.results === null) return refuse(400, "bad_request");
			const no = JOIN_REFUSED[result.status];
			return no ? refuse(no[0], no[1]) : json({ ok: true, ...result });
		}
		if (route === "me") return json({ ok: true, memberId: actor.memberId, current, next: nextSeason(current) });
		if (route === "staff") return json({ ok: true, ...(await readStaff(db, current)) });
		if (route === "operations") return json({ ok: true, operations: await readOperations(db, url.searchParams.get("limit") ?? 50) });
		if (route === "audit") {
			const r = await readAudit(rowsOf(db), { email, season: current, limit: url.searchParams.get("limit") ?? 100, memberId: actor.memberId });
			if (!r.allow) return refuse(STATUS_FOR[r.status] ?? 403, r.status === "lookup_failed" ? "unavailable" : "no_permission");
			return json({ ok: true, scope: r.scope, rows: r.rows });
		}
		const result = await runOp(db, body, { actor, actorEmail: email, current });
		const out = OUTCOME[result.status] ?? [503, "unavailable"];
		if (out === 200) {
			if (body.kind === "register") {
				// Saved already: whatever happens here, the answer stays "registered".
				const players = deps.players ?? await leaguePlayers(env.LEAGUE_DB).catch(() => []);
				await linkByName(db, players);
				result.player = await linkedPlayer(db, players, result.memberId).catch(() => null);
			}
			return json({ ok: true, ...result, result: result.status });
		}
		return refuse(out[0], out[1]);
	} catch {
		return refuse(503, "unavailable");
	}
}
