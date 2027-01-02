// Ordinary members joining (tables in migrations-members/0010_member_players.sql). The
// president's side is routed by functions/api/members-admin.js (the recruiting page's 회원
// tab), the person's side (startJoin, submitJoin) by functions/api/auth.js for the page /my/,
// only while the MEMBER_JOIN switch is "on".
//
// The way in: a Google account the club doesn't know gets a ticket (startJoin), which
// opens only the name form; the name makes a request (submitJoin). The president approves
// requests, one or several at a time, or refuses them. Before approval there is no member,
// no link and no session, so nothing can be read. What the person asking is told never
// depends on the name they typed or on who is already registered.
//
// Approval goes by Google's account id (`sub`), checked by a person, so any Google account
// works here, unlike the staff sign-in, which finds people by address (googleOwnsAddress in
// login.js). It only ever makes a new member, or gives an account to a member who holds no
// role or task and has no live address: a request never reaches anyone's staff rights.
//
// Every president action is one batch: the president is checked again inside it (op_guards,
// as in ops.js), then each condition the answer relied on, and a false one rolls all of it
// back. The one change no president presses is autoLinkPlayers: it links a member to the
// player whose name is exactly theirs, only for people a president let in, and never where
// a president decided otherwise. Once sent, a name is corrected only by a president
// (renameRequest, renameMember); the name by then is the one all of this goes by. A request is settled under the write id `join-<request id>`, so it is settled once
// and a repeat is answered from that. Audit rows hold ids only, never a player id: it
// would name someone whose details were removed.
import { STAFF, normalizeEmail } from "./authz.js";
import { createMember, addEmail, setTerm, seasonOrderSql, usableH, RESTORED } from "./writes.js";
import { iso, randomToken, sha256hex } from "./login.js";
import { newMemberId } from "./ops.js";

export const TICKET_MINUTES = 30;
export const REQUEST_DAYS = 30;
/** Requests waiting at once, so made-up ones can't pile up without end. */
export const MAX_PENDING = 300;
/**
 * Requests settled in one call: the page sends a longer list in parts. At worst 4 queries each
 * plus about 10, under D1's 50 per request on the free plan (a batch counts as one).
 */
export const BULK_MAX = 8;
const NAME_MAX = 50;

const SEASON_RE = /^(SP|FA)\d\d$/;
const ID_RE = /^[0-9a-f]{32}$/;
const MEMBER_RE = /^M_[0-9A-Z]{16}$/;
const PLAYER_RE = /^P\d{3,7}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const is = (re, v) => typeof v === "string" && re.test(v);

// The small tools below are also invite.js's (one-time join links), which joins people by the same rules.
export const all = async (db, sql, ...p) => (await db.prepare(sql).bind(...p).all()).results ?? [];
export const first = async (db, sql, ...p) => (await db.prepare(sql).bind(...p).first()) ?? null;
export const run = (db, list) => db.batch(list.map(([sql, p]) => db.prepare(sql).bind(...p)));
export const randomHex = (bytes = 16) => [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
export const newWriteId = () => `mj-${randomHex()}`;
export const requestCutoff = (now) => iso(now - REQUEST_DAYS * 86400_000);

/** A name as stored and compared: composed Hangul, single spaces. Null when it can't be one. */
export function cleanName(name) {
	if (typeof name !== "string") return null;
	const n = name.normalize("NFC").replace(/\s+/g, " ").trim();
	if (!n || [...n].length > NAME_MAX || /[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/u.test(n)) return null;
	return n;
}

// SQL: this Google account (`sub`) signs a member in: its address row is live, the member isn't purged.
export const liveAccount = (sub) => `EXISTS (SELECT 1 FROM login_identities li
	JOIN member_emails le ON le.email_id = li.email_id AND le.removed_at IS NULL AND le.member_id = li.member_id
	JOIN members lm ON lm.member_id = li.member_id AND lm.purged_at IS NULL WHERE li.sub = ${sub})`;

// ---- The person asking ----

/**
 * After Google has vouched for { sub, email } (googleIdentity in login.js):
 *   { state: "member" }          — known, active this semester: the normal sign-in goes on
 *   { state: "season_pending" }  — known, not (yet) active this semester
 *   { state: "pending" }         — a request is waiting
 *   { state: "name", ticket }    — unknown: the name form opens with this ticket, once
 */
export async function startJoin(db, { sub, email, season, now = Date.now() }) {
	if (!is(SEASON_RE, season) || typeof sub !== "string" || !sub) throw new Error("startJoin: sub and season");
	const address = normalizeEmail(email);
	// Looked at again when another tab or the president got there between the look and the batch.
	for (let tries = 0; tries < 3; tries++) {
		const known = await first(db, `SELECT (SELECT t.status FROM member_terms t JOIN login_identities i ON i.member_id = t.member_id
			WHERE i.sub = ?1 AND t.season = ?2) AS term WHERE ${liveAccount("?1")}`, sub, season);
		if (known) return { state: known.term === "active" ? "member" : "season_pending" };
		if (await first(db, "SELECT 1 AS x FROM join_requests WHERE sub = ?1 AND requested_at > ?2", sub, requestCutoff(now))) return { state: "pending" };
		const ticket = randomToken();
		const done = await run(db, [
			["DELETE FROM join_tickets WHERE sub = ?1 OR expires_at <= ?2", [sub, iso(now)]],
			// Not while a request waits or the account is known by now: no ticket is left behind to
			// ask again with once that request is refused.
			[`INSERT INTO join_tickets (ticket_hash, sub, email, expires_at) SELECT ?1, ?2, ?3, ?4
			  WHERE NOT EXISTS (SELECT 1 FROM join_requests WHERE sub = ?2 AND requested_at > ?5) AND NOT ${liveAccount("?2")}`,
				[await sha256hex(ticket), sub, address, iso(now + TICKET_MINUTES * 60_000), requestCutoff(now)]],
		]);
		if (Number(done[1].meta.changes)) return { state: "name", ticket };
	}
	throw new Error("startJoin: kept changing");
}

/**
 * Where a ticket stands: { state: "name", email } while it can be used, { state: "pending" }
 * while the request made with it waits, or null (unknown, too old, or settled: sign in again).
 */
export async function ticketState(db, ticket, now = Date.now()) {
	if (!is(TOKEN_RE, ticket)) return null;
	const open = await first(db, "SELECT email FROM join_tickets WHERE ticket_hash = ?1 AND expires_at > ?2", await sha256hex(ticket), iso(now));
	if (open) return { state: "name", email: open.email };
	return (await first(db, "SELECT 1 AS x FROM join_requests WHERE request_id = ?1 AND requested_at > ?2", await formId(ticket), requestCutoff(now))) ? { state: "pending" } : null;
}

/** A ticket's public id: the name form carries it and its request gets it. It can't be used as the ticket. */
export const formId = async (ticket) => (await sha256hex(`form:${ticket}`)).slice(0, 32);

/** The person leaves the name form: the ticket is gone. */
export async function dropTicket(db, ticket) {
	if (is(TOKEN_RE, ticket)) await run(db, [["DELETE FROM join_tickets WHERE ticket_hash = ?1", [await sha256hex(ticket)]]]);
}

/**
 * The typed name with the ticket: { status: "pending" }, "invalid_name" (the ticket stays
 * good), "expired" (no such ticket any more: sign in again) or "full".
 */
export async function submitJoin(db, { ticket, name, now = Date.now() }) {
	const clean = cleanName(name);
	if (!clean) return { status: "invalid_name" };
	if (!is(TOKEN_RE, ticket)) return { status: "expired" };
	const hash = await sha256hex(ticket), at = iso(now);
	const mine = await first(db, "SELECT sub FROM join_tickets WHERE ticket_hash = ?1 AND expires_at > ?2", hash, at);
	if (!mine) return { status: "expired" };
	await run(db, [
		["DELETE FROM join_requests WHERE requested_at <= ?1", [requestCutoff(now)]],
		[`INSERT INTO join_requests (request_id, sub, email, name, requested_at)
		  SELECT ?1, t.sub, t.email, ?2, ?3 FROM join_tickets t
		  WHERE t.ticket_hash = ?4 AND t.expires_at > ?3 AND NOT ${liveAccount("t.sub")}
		    AND NOT EXISTS (SELECT 1 FROM join_requests r WHERE r.sub = t.sub)
		    AND (SELECT COUNT(*) FROM join_requests) < ?5`, [await formId(ticket), clean, at, hash, MAX_PENDING]],
		// Used up once its request is in.
		["DELETE FROM join_tickets WHERE ticket_hash = ?1 AND EXISTS (SELECT 1 FROM join_requests r WHERE r.sub = join_tickets.sub)", [hash]],
	]);
	if (await first(db, "SELECT 1 AS x FROM join_requests WHERE sub = ?1", mine.sub)) return { status: "pending" };
	return { status: await first(db, "SELECT 1 AS x FROM join_tickets WHERE ticket_hash = ?1", hash)
		&& !(await first(db, `SELECT 1 AS x WHERE ${liveAccount("?1")}`, mine.sub)) ? "full" : "expired" };
}

// ---- The president ----

/**
 * The waiting requests, oldest first, for the president's screen. `players` is the league's
 * list, [{ playerId, name, status, renamed }]. Each request carries `playerId` when its name is
 * exactly one current player's, and `flags`, what to look at before approving:
 *   no_player, several_players, same_name (another request has this name), player_linked
 *   (someone already is that player), address_taken (a member, perhaps staff, has the address),
 *   same_member (a member has this name), unlinked_before (that player's link was taken back once),
 *   renamed (that player's name was corrected in the league records).
 * `ready` = no flags: the page ticks only these beforehand.
 */
export async function listRequests(db, { players, now = Date.now() }) {
	const cutoff = requestCutoff(now);
	await run(db, [["DELETE FROM join_requests WHERE requested_at <= ?1", [cutoff]], ["DELETE FROM join_tickets WHERE expires_at <= ?1", [iso(now)]]]);
	const [requests, links, members] = await Promise.all([
		all(db, `SELECT request_id, name, email, requested_at,
			EXISTS (SELECT 1 FROM member_emails e WHERE e.email = r.email AND e.removed_at IS NULL) AS taken
			FROM join_requests r ORDER BY requested_at, request_id`),
		all(db, "SELECT player_id, unlinked_at FROM member_players"),
		all(db, "SELECT display_name FROM members WHERE purged_at IS NULL"),
	]);
	const linked = new Set(links.filter((l) => l.unlinked_at === null).map((l) => l.player_id)), before = new Set(links.map((l) => l.player_id));
	const named = new Set(members.map((m) => cleanName(m.display_name)));
	const asked = Map.groupBy(requests, (r) => r.name);
	return requests.map((r) => {
		const found = currentNamed(players, r.name), namesakes = players.filter((p) => cleanName(p.name) === r.name).length;
		const playerId = found.length === 1 ? found[0].playerId : null;
		const flags = [
			!found.length && "no_player", found.length > 0 && namesakes > 1 && "several_players", asked.get(r.name).length > 1 && "same_name",
			playerId && linked.has(playerId) && "player_linked", Number(r.taken) && "address_taken",
			!linked.has(playerId) && named.has(r.name) && "same_member", !linked.has(playerId) && before.has(playerId) && "unlinked_before", found.length === 1 && found[0].renamed && "renamed",
		].filter(Boolean);
		return { requestId: r.request_id, name: r.name, email: r.email, requestedAt: r.requested_at, playerId, flags, ready: !flags.length };
	});
}

/** The league's current players with exactly this name. */
export const currentNamed = (players, name) => players.filter((p) => p.status !== "inactive" && cleanName(p.name) === cleanName(name));
/** Audit action: approved without the player that was there to pick. */
export const DECLINED = "player.decline";

export const STALE = /constraint failed/i;

/** Conditions of one batch (from ?2 on): a false one rolls all of it back. `close` clears them at its end. */
export function checks() {
	const tag = `mj-${randomHex()}`;
	return {
		check: (step, condition, params = []) =>
			[`INSERT INTO op_guards (op_id, step, ok) SELECT ?1, '${step}', CASE WHEN ${condition} THEN 1 ELSE 0 END`, [tag, ...params]],
		close: ["DELETE FROM op_guards WHERE op_id = ?1", [tag]],
	};
}

/** The checks every president batch starts with, and the line that clears them at its end. */
function guards({ actor, actorEmail, season }) {
	const { check, close } = checks();
	return {
		check,
		open: [
			check("actor", usableH("= ?2", "?3"), [actor.memberId, season]),
			check("actor_address", "EXISTS (SELECT 1 FROM member_emails WHERE member_id = ?2 AND email = ?3 AND removed_at IS NULL)",
				[actor.memberId, normalizeEmail(actorEmail)]),
			check("not_recovering", "NOT EXISTS (SELECT 1 FROM recovery_state WHERE needs_recovery_since IS NOT NULL)"),
		],
		close,
	};
}

export const claim = (w, at) => ["INSERT INTO write_claims (write_id, at) VALUES (?1, ?2)", [w, at]];
export const audit = (w, at, by, action, type, id) =>
	["INSERT INTO audit_log (at, actor, action, target_type, target_id, write_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6)", [at, by, action, type, id, w]];

// SQL: member `m` has a role, a task or a track lead in semester `season` or a later one, or
// is the recovery operator, whose right is in no role.
const hasRights = (m, season) => `(${["role_grants", "assignments", "selection_leads"].map((t) =>
	`EXISTS (SELECT 1 FROM ${t} WHERE member_id = ${m} AND revoked_at IS NULL AND ${seasonOrderSql("season")} >= ${seasonOrderSql(season)})`).join(" OR ")}
	OR EXISTS (SELECT 1 FROM recovery_state WHERE operator_member = ${m}))`;
const hasAddress = (m) => `EXISTS (SELECT 1 FROM member_emails WHERE member_id = ${m} AND removed_at IS NULL)`;

/** How a request was settled before: { status: "approved", memberId }, "rejected", or null. */
async function settled(db, requestId) {
	const row = await first(db, "SELECT action, target_id FROM audit_log WHERE write_id = ?1", `join-${requestId}`);
	if (!row) return null;
	return row.action === "join.approve" ? { status: "approved", memberId: row.target_id } : { status: "rejected" };
}

/**
 * This Google account signs that member in from now on, through their live address row. An
 * account whose old address was removed is moved; every session from before ends.
 */
export const giveAccount = ({ sub, memberId, email, w, at }) => [
	["UPDATE login_sessions SET ended_at = ?2 WHERE sub = ?1 AND ended_at IS NULL", [sub, at]],
	[`INSERT INTO login_identities (sub, email_id, member_id, linked_at, write_id)
	  SELECT ?1, email_id, member_id, ?4, ?5 FROM member_emails WHERE member_id = ?2 AND email = ?3 AND removed_at IS NULL
	  ON CONFLICT (sub) DO UPDATE SET email_id = excluded.email_id, member_id = excluded.member_id, linked_at = excluded.linked_at, write_id = excluded.write_id`,
		[sub, memberId, email, at, w]],
];
/** Condition (from ?2 on): that account signs that member in, active this semester. */
export const SIGNS_IN = `${liveAccount("?2")} AND EXISTS (SELECT 1 FROM login_identities WHERE sub = ?2 AND member_id = ?3)
			AND EXISTS (SELECT 1 FROM member_terms WHERE member_id = ?3 AND season = ?4 AND status = 'active')`;

/** The player link rows of one batch. The partial unique indexes keep one link each way. */
const linkRows = (memberId, playerId, w, at, by) => [
	["INSERT INTO member_players (member_id, player_id, linked_at, linked_by, write_id) VALUES (?1, ?2, ?3, ?4, ?5)", [memberId, playerId, at, by, w]],
	audit(w, at, by, "player.link", "member", memberId),
];

/**
 * Approve one request: the member, address, Google link, active semester and player link
 * go in together, and the request goes. ctx = { actor, actorEmail, season, players, now }
 * (who may call it is decided before: authz.js `members.join.manage`).
 *   name     — the request's name as the screen showed it: corrected since = "stale" (null = not compared)
 *   playerId — the player picked, or null to link one later (a newcomer, a manager)
 *   memberId — give this account to an existing member instead of making one
 *   noLink   — no player, and autoLinkPlayers never makes that link itself either; also when a
 *              current player has the request's name and wasn't picked
 * Answers { status: "approved", memberId }, "rejected" (settled before), a reason nothing
 * was done, or "stale" (changed in between: nothing was written, look again).
 */
export async function approveRequest(db, { requestId, name = null, playerId = null, memberId = null, noLink = false }, ctx, { alone = false } = {}) {
	const { actor, season, players, now = Date.now() } = ctx;
	if (!is(SEASON_RE, season) || !is(ID_RE, requestId) || (playerId !== null && !is(PLAYER_RE, playerId))
		|| (memberId !== null && !is(MEMBER_RE, memberId)) || typeof noLink !== "boolean" || (noLink && playerId)
		|| (name !== null && typeof name !== "string")) return { status: "invalid" };
	const before = await settled(db, requestId);
	if (before) return before;
	const cutoff = requestCutoff(now);
	const r = await first(db, `SELECT r.sub, r.email, r.name, ${liveAccount("r.sub")} AS known,
		EXISTS (SELECT 1 FROM member_emails WHERE email = r.email AND removed_at IS NULL) AS taken,
		EXISTS (SELECT 1 FROM member_players WHERE player_id = ?3 AND unlinked_at IS NULL) AS linked
		FROM join_requests r WHERE r.request_id = ?1 AND r.requested_at > ?2`, requestId, cutoff, playerId);
	if (!r) return (await settled(db, requestId)) ?? { status: "gone" };
	if (name !== null && name !== r.name) return { status: "stale" };
	if (Number(r.known)) return { status: "already_member" };
	if (Number(r.taken)) return { status: "address_taken" };
	if (playerId && !players.some((p) => p.playerId === playerId)) return { status: "unknown_player" };
	if (playerId && Number(r.linked)) return { status: "player_linked" };

	const at = iso(now), by = actor.memberId, w = `join-${requestId}`;
	const g = guards(ctx);
	const list = [...g.open,
		g.check("request", `EXISTS (SELECT 1 FROM join_requests WHERE request_id = ?2 AND requested_at > ?3 AND name = ?5) AND NOT ${liveAccount("?4")}`, [requestId, cutoff, r.sub, r.name]),
		g.check("address", "NOT EXISTS (SELECT 1 FROM member_emails WHERE email = ?2 AND removed_at IS NULL)", [r.email]),
		// In a list approved together, a name that another request or a member has by now needs a look.
		...(alone ? [g.check("only_one", `NOT EXISTS (SELECT 1 FROM join_requests WHERE name = ?2 AND request_id <> ?3 AND requested_at > ?4)
			AND NOT EXISTS (SELECT 1 FROM members WHERE display_name = ?2 AND purged_at IS NULL)`, [r.name, requestId, cutoff])] : []),
	];
	const id = memberId ?? newMemberId();
	let hasPlayer = Boolean(playerId);
	if (memberId) {
		const m = await first(db, `SELECT (SELECT status FROM member_terms WHERE member_id = ?1 AND season = ?2) AS term,
			${hasRights("?1", "?2")} AS rights, ${hasAddress("?1")} AS address,
			(SELECT player_id FROM member_players WHERE member_id = ?1 AND unlinked_at IS NULL) AS player
			FROM members WHERE member_id = ?1 AND purged_at IS NULL`, id, season);
		if (!m) return { status: "not_found" };
		if (Number(m.rights)) return { status: "has_role" };
		if (Number(m.address)) return { status: "has_account" };
		if (m.term === "inactive") return { status: "inactive" };
		if (m.player && playerId) return { status: "member_linked" };
		hasPlayer ||= Boolean(m.player);
		list.push(g.check("member", `NOT ${hasRights("?2", "?3")} AND NOT ${hasAddress("?2")}`, [id, season]),
			...addEmail({ memberId: id, email: r.email, by, at, writeId: newWriteId() }));
		if (m.term == null) list.push(...setTerm({ memberId: id, season, status: "active", from: null, by, at, writeId: newWriteId() }));
	} else {
		list.push(...createMember({ memberId: id, displayName: r.name, email: r.email, season, by, at, writeId: newWriteId() }));
	}
	list.push(
		claim(w, at),
		...giveAccount({ sub: r.sub, memberId: id, email: r.email, w, at }),
	);
	const pw = newWriteId();
	if (playerId) list.push(claim(pw, at), ...linkRows(id, playerId, pw, at, by));
	else if (!hasPlayer && (noLink || currentNamed(players, r.name).length)) list.push(claim(pw, at), audit(pw, at, by, DECLINED, "member", id));
	list.push(
		["DELETE FROM join_requests WHERE request_id = ?1", [requestId]],
		["DELETE FROM join_tickets WHERE sub = ?1", [r.sub]],
		audit(w, at, by, "join.approve", "member", id),
		g.check("done", SIGNS_IN, [r.sub, id, season]),
		g.close,
	);
	try {
		await run(db, list);
	} catch (e) {
		const now2 = await settled(db, requestId);
		if (now2) return now2;
		if (STALE.test(String(e?.message ?? ""))) return { status: "stale" };
		throw e;
	}
	return { status: "approved", memberId: id };
}

/**
 * Approve several ([{ requestId, name, playerId }], at most BULK_MAX), each in its own batch, so
 * one that can't go through stops none of the others. Only requests with nothing to look
 * at: the player its name gives, or no player when the name is nobody's yet. Anything else
 * is "needs_look" and is approved on its own. Returns [{ requestId, status, memberId? }].
 */
export async function approveRequests(db, items, ctx) {
	if (!Array.isArray(items) || !items.length || items.length > BULK_MAX
		|| new Set(items.map((i) => i?.requestId)).size !== items.length) return null;
	const waiting = new Map((await listRequests(db, ctx)).map((r) => [r.requestId, r]));
	const out = [];
	for (const item of items) {
		const requestId = item?.requestId, playerId = item?.playerId ?? null;
		const r = waiting.get(requestId);
		const clear = !r || (r.ready && playerId === r.playerId) || (r.flags.join() === "no_player" && playerId === null);
		let res;
		try {
			res = clear ? await approveRequest(db, { requestId, name: item.name, playerId }, ctx, { alone: true }) : { status: "needs_look" };
		} catch {
			res = { status: "unavailable" };
		}
		out.push({ requestId, ...res });
	}
	return out;
}

/** Refuse a request: the row goes at once and the person may ask again. */
export async function rejectRequest(db, { requestId }, ctx) {
	const { actor, season, now = Date.now() } = ctx;
	if (!is(SEASON_RE, season) || !is(ID_RE, requestId)) return { status: "invalid" };
	const before = await settled(db, requestId);
	if (before) return before;
	if (!(await first(db, "SELECT 1 AS x FROM join_requests WHERE request_id = ?1", requestId))) return (await settled(db, requestId)) ?? { status: "gone" };
	const at = iso(now), w = `join-${requestId}`, g = guards(ctx);
	try {
		await run(db, [...g.open,
			g.check("request", "EXISTS (SELECT 1 FROM join_requests WHERE request_id = ?2)", [requestId]),
			claim(w, at),
			["DELETE FROM join_tickets WHERE sub IN (SELECT sub FROM join_requests WHERE request_id = ?1)", [requestId]],
			["DELETE FROM join_requests WHERE request_id = ?1", [requestId]],
			audit(w, at, actor.memberId, "join.reject", "join_request", requestId),
			g.close]);
	} catch (e) {
		const now2 = await settled(db, requestId);
		if (now2) return now2;
		if (STALE.test(String(e?.message ?? ""))) return { status: "stale" };
		throw e;
	}
	return { status: "rejected" };
}

/**
 * Correct one name: { status: "saved" } (also when it already reads so, with no second audit
 * row), "invalid_name" or a reason. `from` is the name the screen showed: another one by now is
 * "stale" and stays. The audit row says whose name was corrected, never either name.
 */
async function rename(db, { id, name, from }, ctx, { re, table, key, column, live, stamp, action, type, missing }) {
	const { actor, season, now = Date.now() } = ctx;
	if (!is(SEASON_RE, season) || !is(re, id) || typeof from !== "string") return { status: "invalid" };
	const clean = cleanName(name);
	if (!clean) return { status: "invalid_name" };
	const look = async () => {
		const row = await first(db, `SELECT ${column} AS name FROM ${table} WHERE ${key} = ?1 AND ${live}`, id);
		return !row ? missing : row.name === clean ? "saved" : row.name === from ? null : "stale";
	};
	const before = await look();
	if (before) return { status: before };
	const at = iso(now), w = newWriteId(), g = guards(ctx);
	try {
		await run(db, [...g.open,
			g.check("seen", `EXISTS (SELECT 1 FROM ${table} WHERE ${key} = ?2 AND ${live} AND ${column} = ?3)`, [id, from]),
			claim(w, at),
			[`UPDATE ${table} SET ${column} = ?2${stamp ? ", write_id = ?3" : ""} WHERE ${key} = ?1 AND ${live}`, stamp ? [id, clean, w] : [id, clean]],
			audit(w, at, actor.memberId, action, type, id), g.close]);
	} catch (e) {
		if (STALE.test(String(e?.message ?? ""))) return { status: (await look()) ?? "stale" };
		throw e;
	}
	return { status: "saved" };
}

/** The name on a waiting request, before it is approved. listRequests looks at the new one from then on. */
export const renameRequest = (db, { requestId, name, from }, ctx) => rename(db, { id: requestId, name, from }, ctx,
	{ re: ID_RE, table: "join_requests", key: "request_id", column: "name", live: "1", action: "join.rename", type: "join_request", missing: "gone" });

/**
 * A member's own name, staff included. Only this name: a player they are linked to, that link
 * and the league records stay as they are. Without a link, nameMatches and autoLinkPlayers go by
 * the new name from then on, by the same rules as ever.
 */
export const renameMember = (db, { memberId, name, from }, ctx) => rename(db, { id: memberId, name, from }, ctx,
	{ re: MEMBER_RE, table: "members", key: "member_id", column: "display_name", live: "purged_at IS NULL", stamp: true, action: "member.rename", type: "member", missing: "not_found" });

/**
 * Link a member to their player, staff included: "linked" (again for the same pair),
 * "member_linked" / "player_linked" (take that link back first), or a reason. `lastLink` is
 * the newest link the screen knew of (readMembers): when either side was linked since, even if
 * taken back again, it is "stale", so an old screen never brings back an undone link. So it is
 * when the member's name was corrected since (`name`, as the screen showed it; null = not compared):
 * the player it offered came from the old one.
 */
export async function linkPlayer(db, { memberId, playerId, lastLink, name = null }, ctx) {
	const { actor, season, players, now = Date.now() } = ctx;
	if (!is(SEASON_RE, season) || !is(MEMBER_RE, memberId) || !is(PLAYER_RE, playerId)
		|| !Number.isSafeInteger(lastLink) || lastLink < 0 || (name !== null && typeof name !== "string")) return { status: "invalid" };
	if (!players.some((p) => p.playerId === playerId)) return { status: "unknown_player" };
	const look = async () => {
		const member = await first(db, "SELECT display_name AS name FROM members WHERE member_id = ?1 AND purged_at IS NULL", memberId);
		if (!member) return "not_found";
		if (name !== null && name !== member.name) return "stale";
		const rows = await all(db, "SELECT member_id, player_id FROM member_players WHERE unlinked_at IS NULL AND (member_id = ?1 OR player_id = ?2)", memberId, playerId);
		if (rows.some((r) => r.member_id === memberId && r.player_id === playerId)) return "linked";
		if (rows.some((r) => r.member_id === memberId)) return "member_linked";
		return rows.length ? "player_linked" : null;
	};
	const before = await look();
	if (before) return { status: before };
	const at = iso(now), w = newWriteId(), g = guards(ctx);
	try {
		await run(db, [...g.open,
			g.check("member", "EXISTS (SELECT 1 FROM members WHERE member_id = ?2 AND purged_at IS NULL AND (?3 IS NULL OR display_name = ?3))", [memberId, name]),
			g.check("seen", "NOT EXISTS (SELECT 1 FROM member_players WHERE (member_id = ?2 OR player_id = ?3) AND link_id > ?4)", [memberId, playerId, lastLink]),
			claim(w, at), ...linkRows(memberId, playerId, w, at, actor.memberId), g.close]);
	} catch (e) {
		if (STALE.test(String(e?.message ?? ""))) return { status: (await look()) ?? "stale" };
		throw e;
	}
	return { status: "linked" };
}

/**
 * Take a link back: exactly the link the screen showed (`linkId`, member_players.link_id), so
 * an old tab never undoes the same pair linked again since. It stops counting at once.
 */
export async function unlinkPlayer(db, { linkId, memberId }, ctx) {
	const { actor, season, now = Date.now() } = ctx;
	if (!is(SEASON_RE, season) || !Number.isSafeInteger(linkId) || linkId < 1 || !is(MEMBER_RE, memberId)) return { status: "invalid" };
	const live = "SELECT 1 AS x FROM member_players WHERE link_id = ?1 AND member_id = ?2 AND unlinked_at IS NULL";
	if (!(await first(db, live, linkId, memberId))) return { status: "not_linked" };
	const at = iso(now), w = newWriteId(), g = guards(ctx);
	try {
		await run(db, [...g.open,
			g.check("link", "EXISTS (SELECT 1 FROM member_players WHERE link_id = ?2 AND member_id = ?3 AND unlinked_at IS NULL)", [linkId, memberId]),
			claim(w, at),
			["UPDATE member_players SET unlinked_at = ?3, unlinked_by = ?4, write_id = ?5 WHERE link_id = ?1 AND member_id = ?2 AND unlinked_at IS NULL",
				[linkId, memberId, at, actor.memberId, w]],
			audit(w, at, actor.memberId, "player.unlink", "member", memberId), g.close]);
	} catch (e) {
		if (STALE.test(String(e?.message ?? ""))) return { status: (await first(db, live, linkId, memberId)) ? "stale" : "not_linked" };
		throw e;
	}
	return { status: "unlinked" };
}

/** A name for pointing at a likely player only: no brackets, spaces, marks or case, words in any order. */
const looseNames = (name) => {
	const words = (name ?? "").normalize("NFKC").toLowerCase().replace(/\(.*?\)/g, " ").split(/[^\p{L}\p{N}]+/u).filter(Boolean);
	return words.length ? [words.join(""), words.sort().join("")] : [];
};

/**
 * What a name alone says about every member without a player: Map memberId → { name, playerId, why }.
 * `why` null = exactly one player has the name and nothing speaks against it (autoLinkPlayers links
 * them); otherwise what to look at first: several, left (that player left the club), player_linked,
 * same_member, same_request (someone else with the name), renamed (the league staff corrected that
 * player's name, and only the president decides who a member is), unlinked_before, declined (a
 * president decided so), restored (the member is from a backup put back, which may have forgotten
 * such a decision), similar (only nearly the name). Nobody by that name = not in the map.
 */
async function nameMatches(db, players, now) {
	const [people, links, requests, declined, restored] = await Promise.all([
		all(db, "SELECT member_id, display_name FROM members WHERE purged_at IS NULL"),
		all(db, "SELECT member_id, player_id, unlinked_at FROM member_players"),
		all(db, "SELECT name FROM join_requests WHERE requested_at > ?1", requestCutoff(now)),
		all(db, "SELECT target_id FROM audit_log WHERE action = ?1", DECLINED),
		all(db, `SELECT target_id FROM audit_log WHERE action = 'member.create' AND audit_id < (SELECT max(audit_id) FROM audit_log WHERE action = ?1)`, RESTORED),
	]);
	const live = links.filter((l) => l.unlinked_at === null), linked = new Set(live.map((l) => l.member_id)), taken = new Set(live.map((l) => l.player_id));
	const before = new Set(links.flatMap((l) => [l.member_id, l.player_id]));
	const asking = new Set(requests.map((r) => r.name)), no = new Set(declined.map((d) => d.target_id)), old = new Set(restored.map((d) => d.target_id));
	const members = Map.groupBy(people, (p) => cleanName(p.display_name)), byName = Map.groupBy(players, (p) => cleanName(p.name));
	const out = new Map();
	for (const { member_id: id, display_name } of people) {
		const name = cleanName(display_name);
		if (!name || linked.has(id)) continue;
		const same = byName.get(name) ?? [], loose = looseNames(name);
		const found = same.length ? same : players.filter((p) => p.status !== "inactive" && !taken.has(p.playerId) && looseNames(p.name).some((n, i) => n === loose[i]));
		if (!found.length) continue;
		const playerId = found.length === 1 ? found[0].playerId : null;
		out.set(id, { name, playerId, why: found.length > 1 ? "several" : !same.length ? "similar" : taken.has(playerId) ? "player_linked"
			: found[0].status === "inactive" ? "left" : members.get(name).length > 1 ? "same_member" : asking.has(name) ? "same_request"
			: found[0].renamed ? "renamed" : old.has(id) ? "restored" : before.has(id) || before.has(playerId) ? "unlinked_before" : no.has(id) ? "declined" : null });
	}
	return out;
}

/**
 * Links every member whose name is exactly one current player's (nameMatches), staff included,
 * whichever of the two was there first: after a staff registration, when the 회원 tab opens and
 * every hour (worker/index.js). Members only get in with a president's approval, under the name
 * the president saw. Written as 'auto' (linked_by, and the audit row's actor); taken back on the
 * 회원 tab, it stays taken back. Returns the new links, [{ memberId, playerId }].
 */
export async function autoLinkPlayers(db, { players, now = Date.now() }) {
	// Read first: anything changed about a member after this has a newer audit row, and then nothing is written.
	const seen = Number((await first(db, "SELECT coalesce(max(audit_id), 0) AS n FROM audit_log")).n);
	const ready = [...(await nameMatches(db, players, now))].filter(([, m]) => !m.why);
	if (!ready.length) return [];
	const at = iso(now), list = JSON.stringify(ready.map(([m, { name, playerId }]) => ({ m, p: playerId, n: name, w: newWriteId() })));
	const field = (k) => `json_extract(j.value, '$.${k}')`;
	const done = await run(db, [
		[`INSERT INTO write_claims (write_id, at) SELECT ${field("w")}, ?2 FROM json_each(?1) j
			WHERE (SELECT coalesce(max(audit_id), 0) FROM audit_log) = ?3
			AND NOT EXISTS (SELECT 1 FROM join_requests r WHERE r.name = ${field("n")} AND r.requested_at > ?4)
			AND NOT EXISTS (SELECT 1 FROM recovery_state WHERE needs_recovery_since IS NOT NULL)`, [list, at, seen, requestCutoff(now)]],
		[`INSERT INTO member_players (member_id, player_id, linked_at, linked_by, write_id) SELECT ${field("m")}, ${field("p")}, ?2, 'auto', ${field("w")}
			FROM json_each(?1) j WHERE EXISTS (SELECT 1 FROM write_claims c WHERE c.write_id = ${field("w")})`, [list, at]],
		[`INSERT INTO audit_log (at, actor, action, target_type, target_id, write_id) SELECT ?2, 'auto', 'player.link', 'member', member_id, write_id
			FROM member_players WHERE write_id IN (SELECT ${field("w")} FROM json_each(?1) j)`, [list, at]],
		[`SELECT member_id, player_id FROM member_players WHERE write_id IN (SELECT ${field("w")} FROM json_each(?1) j)`, [list]],
	]);
	return done[3].results.map((l) => ({ memberId: l.member_id, playerId: l.player_id }));
}

/**
 * End every Google sign-in of one member, on every device, at once (a lost phone). Roles,
 * addresses and the Google link stay, so they can sign in again. "ended", or "none" when
 * nothing was signed in; one audit row only when something was.
 */
export async function endSignIns(db, { memberId }, ctx) {
	const { actor, season, now = Date.now() } = ctx;
	if (!is(SEASON_RE, season) || !is(MEMBER_RE, memberId)) return { status: "invalid" };
	if (!(await first(db, "SELECT 1 AS x FROM members WHERE member_id = ?1 AND purged_at IS NULL", memberId))) return { status: "not_found" };
	const at = iso(now), w = newWriteId(), g = guards(ctx);
	const theirs = "ended_at IS NULL AND sub IN (SELECT sub FROM login_identities WHERE member_id = ?1)";
	let done;
	try {
		done = await run(db, [...g.open, claim(w, at),
			[`INSERT INTO audit_log (at, actor, action, target_type, target_id, write_id) SELECT ?2, ?3, 'login.end', 'member', ?1, ?4
				WHERE EXISTS (SELECT 1 FROM login_sessions WHERE ${theirs} AND expires_at > ?2)`, [memberId, at, actor.memberId, w]],
			[`UPDATE login_sessions SET ended_at = ?2 WHERE ${theirs}`, [memberId, at]], g.close]);
	} catch (e) {
		if (STALE.test(String(e?.message ?? ""))) return { status: "stale" };
		throw e;
	}
	// The audit row is written exactly when something was signed in at that moment.
	return { status: done[g.open.length + 1].meta.changes ? "ended" : "none" };
}

// ---- The president's list of members ----

/**
 * The league's players, [{ playerId, name, status, renamed }], `renamed` = the name was ever corrected on
 * the league page (renamePlayer in league-corrections.js). Read only, from the league database.
 */
export async function leaguePlayers(leagueDb) {
	return (await all(leagueDb, `SELECT player_id, name, status, EXISTS (SELECT 1 FROM change_log c WHERE c.table_name = 'players' AND c.row_key = p.player_id) AS renamed
		FROM players p ORDER BY name, player_id`))
		.map((p) => ({ playerId: p.player_id, name: p.name, status: p.status, renamed: Boolean(Number(p.renamed)) }));
}

/** The name of the player a member is linked to now, or null. */
export async function linkedPlayer(db, players, memberId) {
	const l = await first(db, "SELECT player_id FROM member_players WHERE member_id = ?1 AND unlinked_at IS NULL", memberId);
	return players.find((p) => p.playerId === l?.player_id)?.name ?? null;
}

// SQL: member `m` has a role, a task or a track lead in exactly semester `season`.
const rightsIn = (m, season) => `(${["role_grants", "assignments", "selection_leads"].map((t) =>
	`EXISTS (SELECT 1 FROM ${t} WHERE member_id = ${m} AND revoked_at IS NULL AND season = ${season})`).join(" OR ")})`;

/**
 * { members, lastLink }. Every member not purged, by name: sign-in addresses, the live player link (`linkId` is what
 * unlinkPlayer takes, `auto` = made by autoLinkPlayers) or, without one, `match` (nameMatches: { playerId, why }, null = nobody by that name) and, for each of `seasons`, the term ("active", "inactive" or null), its
 * `rev` (what setTerms takes: new on every change, null = no term yet) and whether they hold a role or task then (`staff`: their activity is changed on the staff tab).
 */
export async function readMembers(db, { seasons, players, now = Date.now() }) {
	// Read first: a link made while the rest is read is then newer than `lastLink`, never hidden by it.
	const lastLink = Number((await first(db, "SELECT coalesce(max(link_id), 0) AS n FROM member_players")).n);
	const [people, emails, links, matches, terms] = await Promise.all([
		all(db, "SELECT member_id, display_name FROM members WHERE purged_at IS NULL ORDER BY display_name, member_id"),
		all(db, "SELECT member_id, email FROM member_emails WHERE removed_at IS NULL ORDER BY email_id"),
		all(db, "SELECT link_id, member_id, player_id, linked_by FROM member_players WHERE unlinked_at IS NULL"),
		nameMatches(db, players, now),
		Promise.all(seasons.map((s) => all(db, `SELECT m.member_id, ${rightsIn("m.member_id", "?1")} AS staff,
			t.status AS term, t.write_id AS rev FROM members m LEFT JOIN member_terms t ON t.member_id = m.member_id AND t.season = ?1
			WHERE m.purged_at IS NULL`, s))),
	]);
	const name = new Map(players.map((p) => [p.playerId, p.name]));
	const mails = Map.groupBy(emails, (e) => e.member_id), link = new Map(links.map((l) => [l.member_id, l]));
	const at = terms.map((list) => new Map(list.map((t) => [t.member_id, { term: t.term ?? null, rev: t.rev ?? null, staff: Boolean(Number(t.staff)) }])));
	const members = people.map((p) => {
		const l = link.get(p.member_id), m = l ? null : matches.get(p.member_id);
		return {
			memberId: p.member_id, name: p.display_name, emails: (mails.get(p.member_id) ?? []).map((e) => e.email),
			link: l ? { linkId: Number(l.link_id), playerId: l.player_id, name: name.get(l.player_id) ?? null, auto: l.linked_by === "auto" } : null,
			match: m ? { playerId: m.playerId, why: m.why } : null,
			seasons: Object.fromEntries(seasons.map((s, i) => [s, at[i].get(p.member_id) ?? { term: null, rev: null, staff: false }])),
		};
	});
	return { members, lastLink };
}

/**
 * Mark members active or not for one semester ([{ memberId, rev, to }], at most BULK_MAX;
 * `rev` is the term's the screen showed, null = none yet), each in its own batch. Never
 * someone with a role or task that semester: taking those back belongs to the staff tab.
 * Returns [{ memberId, status }]: "saved" (also when it already was so), "has_role",
 * "not_found", "stale" or "unavailable"; null when the request itself is wrong.
 */
export async function setTerms(db, { season, items }, ctx) {
	const { actor, now = Date.now() } = ctx;
	if (!is(SEASON_RE, season) || !Array.isArray(items) || !items.length || items.length > BULK_MAX
		|| items.some((i) => !is(MEMBER_RE, i?.memberId) || !(i.rev === null || (typeof i.rev === "string" && i.rev && i.rev.length <= 100)) || !["active", "inactive"].includes(i.to))
		|| new Set(items.map((i) => i.memberId)).size !== items.length) return null;
	const look = (memberId) => first(db, `SELECT ${rightsIn("?1", "?2")} AS rights, t.status AS term, t.write_id AS rev
		FROM members m LEFT JOIN member_terms t ON t.member_id = m.member_id AND t.season = ?2 WHERE m.member_id = ?1 AND m.purged_at IS NULL`, memberId, season);
	const one = async ({ memberId, rev, to }) => {
		const m = await look(memberId);
		if (!m) return "not_found";
		if (m.term === to) return "saved";
		if (Number(m.rights)) return "has_role";
		if ((m.rev ?? null) !== rev) return "stale";
		const g = guards(ctx);
		try {
			await run(db, [...g.open,
				g.check("no_rights", `NOT ${rightsIn("?2", "?3")}`, [memberId, season]),
				g.check("seen", "(SELECT write_id FROM member_terms WHERE member_id = ?2 AND season = ?3) IS ?4", [memberId, season, rev]),
				...setTerm({ memberId, season, status: to, from: m.term ?? null, by: actor.memberId, at: iso(now), writeId: newWriteId() }),
				g.check("done", "EXISTS (SELECT 1 FROM member_terms WHERE member_id = ?2 AND season = ?3 AND status = ?4)", [memberId, season, to]),
				g.close]);
		} catch (e) {
			if (STALE.test(String(e?.message ?? ""))) return (await look(memberId))?.term === to ? "saved" : "stale";
			throw e;
		}
		return "saved";
	};
	const out = [];
	for (const item of items) {
		let status;
		try { status = await one(item); } catch { status = "unavailable"; }
		out.push({ memberId: item.memberId, status });
	}
	return out;
}
