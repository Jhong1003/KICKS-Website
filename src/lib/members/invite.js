// One-time join links for accepted players (table in migrations-members/0025_join_invites.sql).
// The president presses 합격 on a player's application and gets a link to send; whoever signs in
// with Google through it becomes a member at once, under the name on that application. It stands
// in for the two steps of join.js it makes unnecessary: the name form and the approval. The
// president's side is routed by functions/api/recruit-admin.js, the person's by
// functions/api/auth.js, only while MEMBER_JOIN is "on".
//
// What a link is worth is decided when it is used, never when it was made (LIVE): not used, not
// older than INVITE_DAYS, this semester, the application still there, still accepted, not
// withdrawn and no duplicate, and the president who made it still one. So another decision, a
// withdrawal or a deletion ends a link by itself. Looking at a link or pressing its button uses
// nothing up; only the batch that makes the member does, and it goes in whole or not at all, so
// of two at the same moment one is refused.
//
// An account the club already knows is never changed by a link: that person just signs in and
// the link stays unused. Nor does a link ever reach an existing member: with a member of that
// name, or with the address, it makes nobody and the president looks. What a link answers never
// says whose it is. The token is shown once, when it is made, and only its SHA-256 is stored;
// the page keeps it behind the # of the address, which no browser sends to a server.
import { decide } from "./authz.js";
import { createMember, usableH } from "./writes.js";
import { iso, sha256hex } from "./login.js";
import { newMemberId } from "./ops.js";
import { takesRecords, closedReason, applicationTracks } from "../application/selection.js";
import {
	all, first, run, randomHex, newWriteId, cleanName, requestCutoff, liveAccount, currentNamed, checks, claim, audit, giveAccount,
	SIGNS_IN, STALE, DECLINED, REQUEST_DAYS,
} from "./join.js";

/** As long as a join request waits. */
export const INVITE_DAYS = REQUEST_DAYS;
/** Only the players' track: a manager is registered by the president, with a role. */
const TRACK = "player";
/** 24 random bytes as hex: letters and digits only, so a chat app never cuts the link short. */
const TOKEN_RE = /^[0-9a-f]{48}$/;
const ID_RE = /^[0-9a-f]{32}$/;
const SEASON_RE = /^(SP|FA)\d\d$/;
const is = (re, v) => typeof v === "string" && re.test(v);

export const isInviteToken = (token) => is(TOKEN_RE, token);
/** Where a link opens: the members' page, the token behind the #. */
export const invitePath = (token) => `/my/#join=${token}`;

const LAST_FINAL = (what, p) => `(SELECT ${what} FROM selection_records WHERE submission_id = ${p} AND track = '${TRACK}' AND kind = 'final' ORDER BY record_id DESC LIMIT 1)`;
// SQL: link `i` can make a member now.
const LIVE = (season, at) => `i.used_at IS NULL AND i.expires_at > ${at} AND i.season = ${season}
	AND NOT EXISTS (SELECT 1 FROM selection_records f WHERE f.submission_id = i.submission_id AND f.track = '${TRACK}' AND f.kind = 'final' AND f.record_id > i.record_id AND f.value <> 'accept')
	AND ${takesRecords("i.submission_id")} AND ${usableH("= i.created_by", season)}
	AND NOT EXISTS (SELECT 1 FROM recovery_state WHERE needs_recovery_since IS NOT NULL)`;
// SQL: which corrections of application `p` were read.
const FIXES = (p) => `coalesce((SELECT max(correction_id) FROM answer_corrections WHERE submission_id = ${p}), 0)`;

/** The applicant's name as the club writes it: Korean, or English without one; the latest correction counts. Null = none that can be a member's. */
async function applicantName(db, submissionId) {
	const row = await first(db, `SELECT answers_general, (SELECT json_group_object(question_id, json(value_json)) FROM (SELECT question_id, value_json FROM answer_corrections
		WHERE submission_id = ?1 AND question_id IN ('korean_name', 'english_name') ORDER BY correction_id)) AS fixes FROM submissions WHERE submission_id = ?1`, submissionId);
	if (!row) return null;
	const a = { ...JSON.parse(row.answers_general), ...JSON.parse(row.fixes ?? "{}") };
	return cleanName(a.korean_name?.text) ?? cleanName(a.english_name);
}
/** A new player with the name of someone in the league: perhaps another person. Without the list nobody can tell. */
const someoneElse = (form, name, players) => form === "new_player" && (!players || players.some((p) => cleanName(p.name) === name));
// SQL: the last thing recorded about any member. Every name written has its audit row, so the
// same number later = nobody was registered or renamed since memberNamed looked.
const MEMBERS_AT = "coalesce((SELECT max(audit_id) FROM audit_log WHERE target_type = 'member'), 0)";
const memberNamed = async (db, name) => (await all(db, "SELECT display_name FROM members WHERE purged_at IS NULL")).some((m) => cleanName(m.display_name) === name);

// ---- The president ----

/** Why no link can be made for this application, or null: not_player, join_closed, other_season, withdrawn, merged, not_accepted, no_name, same_member. */
async function whyNot(db, { open, season, roleSeason, submissionId, app, name }) {
	if (!app.tracks.includes(TRACK)) return "not_player";
	if (!open) return "join_closed";
	if (season !== roleSeason) return "other_season";
	const closed = await closedReason(db, submissionId);
	if (closed) return closed;
	if ((await first(db, `SELECT ${LAST_FINAL("value", "?1")} AS v`, submissionId)).v !== "accept") return "not_accepted";
	if (!name) return "no_name";
	return (await memberNamed(db, name)) ? "same_member" : null;
}

/**
 * For the application's panel: { status: "ok", why, asking, invite }.
 *   why    — whyNot above (null = a link can be made)
 *   asking — a join request with this name is waiting on the 회원 tab
 *   invite — null, or { id, state: "live" | "used" | "over", until, usedAt, lookFirst }
 * `open`: members can join at all now (memberJoinOpen); while they can't, no link can be used or made.
 */
export async function readInvite(db, { actor, open, season, roleSeason, submissionId, now = Date.now() }) {
	if (!decide(actor, "members.join.manage").allow) return { status: "forbidden" };
	const app = await applicationTracks(db, season, submissionId);
	if (!app) return { status: "not_found" };
	const name = await applicantName(db, submissionId), why = await whyNot(db, { open, season, roleSeason, submissionId, app, name });
	const i = await first(db, `SELECT invite_id, expires_at, used_at, look_first, (${LIVE("?2", "?3")}) AS live FROM join_invites i WHERE submission_id = ?1`, submissionId, roleSeason, iso(now));
	return {
		status: "ok", why,
		asking: Boolean(name && await first(db, "SELECT 1 AS x FROM join_requests WHERE name = ?1 AND requested_at > ?2", name, requestCutoff(now))),
		invite: i && { id: i.invite_id, state: i.used_at ? "used" : Number(i.live) ? "live" : "over", until: i.expires_at, usedAt: i.used_at, lookFirst: Boolean(Number(i.look_first)) },
	};
}

/**
 * Make the link, { status: "saved", id, path, until }; `path` is shown this once. `seen` is the id of
 * the link on screen (null = none): it stops working, and anything else there by now is "stale",
 * with nothing changed. `players` is the league's list. The caller's database checks the president again inside each batch
 * (guardedDb in recruit-admin.js).
 */
export async function createInvite(db, { actor, open, season, roleSeason, submissionId, seen = null, players, now = Date.now() }) {
	if (!decide(actor, "members.join.manage").allow) return { status: "forbidden" };
	if (seen !== null && !is(ID_RE, seen)) return { status: "invalid" };
	const app = await applicationTracks(db, season, submissionId);
	if (!app) return { status: "not_found" };
	const fixes = Number((await first(db, `SELECT ${FIXES("?1")} AS n`, submissionId)).n);
	const name = await applicantName(db, submissionId), why = await whyNot(db, { open, season, roleSeason, submissionId, app, name });
	if (why) return { status: why };
	const token = randomHex(24), id = randomHex(), at = iso(now), until = iso(now + INVITE_DAYS * 86400_000), w = newWriteId(), { check, close } = checks();
	try {
		await run(db, [
			check("seen", seen ? "EXISTS (SELECT 1 FROM join_invites WHERE submission_id = ?2 AND invite_id = ?3 AND used_at IS NULL)" : "NOT EXISTS (SELECT 1 FROM join_invites WHERE submission_id = ?2)",
				seen ? [submissionId, seen] : [submissionId]),
			check("accepted", `${LAST_FINAL("value", "?2")} = 'accept' AND ${takesRecords("?2")} AND EXISTS (SELECT 1 FROM submissions WHERE submission_id = ?2 AND season = ?3)`, [submissionId, roleSeason]),
			check("name", `${FIXES("?2")} = ?3 AND NOT EXISTS (SELECT 1 FROM members WHERE display_name = ?4 AND purged_at IS NULL)`, [submissionId, fixes, name]),
			claim(w, at),
			["DELETE FROM join_invites WHERE submission_id = ?1", [submissionId]],
			[`INSERT INTO join_invites (submission_id, invite_id, token_hash, season, record_id, look_first, correction_id, created_at, created_by, expires_at)
				VALUES (?1, ?2, ?3, ?4, ${LAST_FINAL("record_id", "?1")}, ?5, ?6, ?7, ?8, ?9)`,
				[submissionId, id, await sha256hex(token), roleSeason, someoneElse(app.form, name, players) ? 1 : 0, fixes, at, actor.memberId, until]],
			audit(w, at, actor.memberId, "join.invite.create", "application", submissionId),
			close,
		]);
	} catch (e) {
		if (!STALE.test(String(e?.message ?? ""))) throw e;
		return { status: "stale" }; // nothing of it went in: the link there before still works
	}
	return { status: "saved", id, path: invitePath(token), until };
}

/** Take the link on screen back before it is used: it stops working at once. */
export async function cancelInvite(db, { actor, season, submissionId, seen, now = Date.now() }) {
	if (!decide(actor, "members.join.manage").allow) return { status: "forbidden" };
	if (!is(ID_RE, seen)) return { status: "invalid" };
	if (!(await applicationTracks(db, season, submissionId))) return { status: "not_found" };
	const at = iso(now), w = newWriteId(), theirs = "submission_id = ?1 AND invite_id = ?2 AND used_at IS NULL";
	const done = await run(db, [
		claim(w, at),
		[`INSERT INTO audit_log (at, actor, action, target_type, target_id, write_id) SELECT ?3, ?4, 'join.invite.cancel', 'application', ?1, ?5
			WHERE EXISTS (SELECT 1 FROM join_invites WHERE ${theirs})`, [submissionId, seen, at, actor.memberId, w]],
		[`DELETE FROM join_invites WHERE ${theirs}`, [submissionId, seen]],
	]);
	return { status: Number(done[2].meta.changes) ? "saved" : "stale" };
}

// ---- The person with the link ----

/** Can this link make a member now? Uses nothing up. */
export async function inviteOpen(db, { token, season, now = Date.now() }) {
	return is(TOKEN_RE, token) && is(SEASON_RE, season)
		&& Boolean(await first(db, `SELECT 1 AS x FROM join_invites i WHERE i.token_hash = ?1 AND ${LIVE("?2", "?3")}`, await sha256hex(token), season, iso(now)));
}

/**
 * Google has vouched for { sub, email }, who came with this link:
 *   "joined"  — a member now, active this semester: the normal sign-in goes on
 *   "known"   — already one: nothing changed, the link isn't used
 *   "dead"    — no such link any more (used, too old, taken back, no longer accepted)
 *   "blocked" — the link is good, but a member has that name or address: the president looks
 * The player link follows by the name alone, as for anyone (autoLinkPlayers), unless `look_first`:
 * decided when the link was made (before the league may have entered this very player), and again
 * here if the application was corrected since. `league`: gives the league's list, or null if it can't be read.
 */
export async function redeemInvite(db, { token, sub, email, season, league = async () => null, now = Date.now() }) {
	if (!is(SEASON_RE, season) || typeof sub !== "string" || !sub || !email) throw new Error("redeemInvite: sub, email and season");
	const hash = is(TOKEN_RE, token) ? await sha256hex(token) : null, at = iso(now);
	for (let tries = 0; tries < 3; tries++) {
		if (await first(db, `SELECT 1 AS x WHERE ${liveAccount("?1")}`, sub)) return "known";
		const i = hash && await first(db, `SELECT i.submission_id, i.invite_id, i.created_by, i.look_first, i.correction_id, ${FIXES("i.submission_id")} AS fixes, ${MEMBERS_AT} AS members_at,
			(SELECT form_code FROM submissions WHERE submission_id = i.submission_id) AS form FROM join_invites i WHERE i.token_hash = ?1 AND ${LIVE("?2", "?3")}`, hash, season, at);
		if (!i) return "dead";
		const name = await applicantName(db, i.submission_id);
		if (!name || await memberNamed(db, name) || await first(db, "SELECT 1 AS x FROM member_emails WHERE email = ?1 AND removed_at IS NULL", email)) return "blocked";
		const lookFirst = Number(i.look_first) || (Number(i.fixes) !== Number(i.correction_id) && someoneElse(i.form, name, await league()));
		const id = newMemberId(), by = i.created_by, w = newWriteId(), pw = newWriteId(), { check, close } = checks();
		try {
			await run(db, [
				check("link", `EXISTS (SELECT 1 FROM join_invites i WHERE i.invite_id = ?2 AND ${LIVE("?3", "?4")} AND ${FIXES("i.submission_id")} = ?5)`, [i.invite_id, season, at, Number(i.fixes)]),
				check("account", `NOT ${liveAccount("?2")} AND NOT EXISTS (SELECT 1 FROM member_emails WHERE email = ?3 AND removed_at IS NULL)`, [sub, email]),
				check("name", `${MEMBERS_AT} = ?2`, [Number(i.members_at)]), // read as people read it (cleanName), which SQL can't
				...createMember({ memberId: id, displayName: name, email, season, by, at, writeId: newWriteId() }),
				claim(w, at),
				...giveAccount({ sub, memberId: id, email, w, at }),
				...(lookFirst ? [claim(pw, at), audit(pw, at, by, DECLINED, "member", id)] : []),
				// Asked the long way before: nothing is left waiting for the president.
				["DELETE FROM join_requests WHERE sub = ?1", [sub]],
				["DELETE FROM join_tickets WHERE sub = ?1", [sub]],
				["UPDATE join_invites SET used_at = ?2 WHERE invite_id = ?1", [i.invite_id, at]],
				audit(w, at, by, "join.invite.use", "member", id),
				check("done", SIGNS_IN, [sub, id, season]),
				close,
			]);
			return "joined";
		} catch (e) {
			if (!STALE.test(String(e?.message ?? ""))) throw e;
		}
	}
	throw new Error("redeemInvite: kept changing");
}
