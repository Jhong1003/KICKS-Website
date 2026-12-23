// The staff page's 정산 (migrations-members/0019_staff_settlements.sql): money a staff member
// paid for others (a meal, say), owed back to them. Kept apart from the club ledger.
//
//   register one            anyone holding a staff role this semester; the people in it are
//                           members active this semester, never the registrant themself
//   see it, change it, confirm payments, refund, cancel, answer 송금했어요 reports
//                           the registrant while they hold a staff role this semester; once
//                           they hold none, the semester's president (H). Nobody else.
//
// Checked from the rows on every request and again inside every write statement, so a role
// taken away while a request is on its way changes nothing. A share is paid only by its
// registrant's confirmation; a report (송금했어요) is never money. Amounts are integer cents.
// Every function takes a D1 database and returns { status, ... }, "ok" for done.
import { ROLE_CODES, cleanLine, validDate, chicagoDate } from "./board.js";
import { splitEven } from "../settle/split.js";

export const SETTLE_LIMITS = Object.freeze({ title: 40, payNote: 100, reason: 80, shares: 60, cents: 10000000 });
const CLIENT_ID = /^[0-9a-f]{32}$/;
const MEMBER = /^M_[0-9A-Z]{16}$/;
const isClientId = (x) => typeof x === "string" && CLIENT_ID.test(x);
const isRev = (x) => Number.isInteger(x) && x >= 0;
const isId = (x) => Number.isInteger(x) && x > 0;
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const writeId = () => crypto.randomUUID().replaceAll("-", "");
const changed = (r) => (r?.meta?.changes ?? 0) > 0;
const isCents = (x) => Number.isInteger(x) && x >= 1 && x <= SETTLE_LIMITS.cents;
export { splitEven };

const ROLES = ROLE_CODES.map((r) => `'${r}'`).join(", ");
/** `who` (an SQL expression) holds `roles` this semester (?2), active and not purged. */
const holdsNow = (who, roles = ROLES) => `EXISTS (SELECT 1 FROM members sm
	JOIN member_terms st ON st.member_id = sm.member_id AND st.season = ?2 AND st.status = 'active'
	JOIN role_grants sg ON sg.member_id = sm.member_id AND sg.season = ?2 AND sg.revoked_at IS NULL AND sg.role IN (${roles})
	WHERE sm.member_id = ${who} AND sm.purged_at IS NULL)`;
/** The registrant no longer holds a staff role: the settlement is the president's now. */
const handedOn = (s) => `NOT ${holdsNow(`${s}.created_by`)}`;
/** ?1 (with ?2 the semester) handles settlement row `s`: its registrant while staff, else the president. */
const manages = (s) => `((${s}.created_by = ?1 AND ${holdsNow("?1")}) OR (${handedOn(s)} AND ${holdsNow("?1", "'H'")}))`;
/** A member who can be in a settlement: active this semester (?2), not purged. */
const activeMember = (who) => `EXISTS (SELECT 1 FROM members am JOIN member_terms at2 ON at2.member_id = am.member_id AND at2.season = ?2 AND at2.status = 'active'
	WHERE am.member_id = ${who} AND am.purged_at IS NULL)`;

async function addKey(parts) {
	const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(parts))));
	return [...bytes].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** The page's list of people and amounts: 1..limit, members only, each once, never `except` (the registrant). Else null. */
function shareList(raw, except, max = SETTLE_LIMITS.shares) {
	if (!Array.isArray(raw) || raw.length < 1 || raw.length > max) return null;
	const out = [];
	for (const x of raw) {
		if (!x || typeof x !== "object" || !MEMBER.test(x.member ?? "") || x.member === except || !isCents(x.cents)) return null;
		out.push([x.member, x.cents]);
	}
	return new Set(out.map(([m]) => m)).size === out.length ? out : null;
}

/**
 * GET settle/people — who can be put in a settlement: members active this semester, by name (me
 * included: a president handling someone else's settlement may be in it). Read only while I still
 * hold a staff role, checked in the same statement.
 */
export async function settlePeople(db, me) {
	const { results } = await db.prepare(`SELECT m.member_id, m.display_name FROM members m
		JOIN member_terms t ON t.member_id = m.member_id AND t.season = ?2 AND t.status = 'active'
		WHERE m.purged_at IS NULL AND ${holdsNow("?1")} ORDER BY m.display_name, m.member_id`).bind(me.memberId, me.season).all();
	if (!results.length) return { status: "forbidden" };
	return { status: "ok", people: results.map((r) => ({ id: r.member_id, name: r.display_name })) };
}

/** The settlements `me` handles, newest first, with each share and its open report. Read in one batch. */
export async function readSettlements(db, me) {
	const [list, shares, reports] = await db.batch([
		db.prepare(`SELECT s.settle_id, s.title, s.spent_on, s.pay_note, s.created_by, s.created_at, s.cancelled_at, s.rev,
			CASE WHEN ${handedOn("s")} THEN 1 ELSE 0 END AS handed_on FROM settlements s WHERE ${manages("s")}
			ORDER BY s.spent_on DESC, s.settle_id DESC`).bind(me.memberId, me.season),
		db.prepare(`SELECT h.share_id, h.settle_id, h.member_id, m.display_name, h.cents, h.state, h.refund_cents, h.rev FROM settlement_shares h
			JOIN settlements s ON s.settle_id = h.settle_id JOIN members m ON m.member_id = h.member_id
			WHERE ${manages("s")} ORDER BY h.settle_id, h.sort_order`).bind(me.memberId, me.season),
		// Each share's latest report: open (waiting), or turned down (its reason shows while the share is
		// still owed and wasn't taken off and put back since). Older ones are history.
		db.prepare(`SELECT r.report_id, r.share_id, r.state, r.reported_at, r.reason,
			${revivedAfter("r")} AS revived
			FROM settlement_reports r JOIN settlement_shares h ON h.share_id = r.share_id JOIN settlements s ON s.settle_id = h.settle_id
			WHERE ${manages("s")} AND r.report_id = (SELECT max(x.report_id) FROM settlement_reports x WHERE x.share_id = r.share_id)`).bind(me.memberId, me.season),
	]);
	return list.results.map((s) => ({
		id: s.settle_id, title: s.title, spentOn: s.spent_on, payNote: s.pay_note, by: s.created_by, handedOn: !!s.handed_on,
		cancelled: !!s.cancelled_at, rev: s.rev,
		shares: shares.results.filter((h) => h.settle_id === s.settle_id).map((h) => {
			const r = reports.results.find((x) => x.share_id === h.share_id);
			return { id: h.share_id, member: h.member_id, name: h.display_name, cents: h.cents, state: h.state, refund: h.refund_cents, rev: h.rev,
				report: r?.state === "open" ? { id: r.report_id, at: r.reported_at } : null,
				rejected: r?.state === "rejected" && h.state === "open" && !r.revived ? r.reason : null };
		}),
	}));
}

/** POST settle/add { clientId, title, spentOn, payNote|null, shares: [{ member, cents }] } */
export async function addSettlement(db, me, b, now) {
	const title = cleanLine(b.title, SETTLE_LIMITS.title);
	const note = b.payNote == null || b.payNote === "" ? null : cleanLine(b.payNote, SETTLE_LIMITS.payNote);
	const list = shareList(b.shares, me.memberId);
	if (!isClientId(b.clientId) || !title || (b.payNote != null && b.payNote !== "" && !note) || !validDate(b.spentOn) || b.spentOn > chicagoDate(now) || !list) return { status: "bad_request" };
	const key = await addKey(["settle", me.memberId, title, b.spentOn, note, list]);
	const resent = async () => {
		const same = await db.prepare("SELECT settle_id, add_key FROM settlements WHERE client_id = ?1").bind(b.clientId).first();
		return same && (same.add_key === key ? { status: "ok", id: same.settle_id } : { status: "conflict" });
	};
	const earlier = await resent();
	if (earlier) return earlier;
	const wid = writeId(), at = iso(now), people = JSON.stringify(list);
	const [r] = await db.batch([
		db.prepare(`INSERT INTO settlements (client_id, add_key, title, spent_on, pay_note, created_by, created_at, write_id)
			SELECT ?3, ?4, ?5, ?6, ?7, ?1, ?8, ?9 WHERE ${holdsNow("?1")}
			AND NOT EXISTS (SELECT 1 FROM json_each(?10) j WHERE NOT ${activeMember("json_extract(j.value, '$[0]')")})
			ON CONFLICT (client_id) DO NOTHING`).bind(me.memberId, me.season, b.clientId, key, title, b.spentOn, note, at, wid, people),
		db.prepare(`INSERT INTO settlement_shares (settle_id, member_id, sort_order, cents, write_id)
			SELECT s.settle_id, json_extract(j.value, '$[0]'), j.key, json_extract(j.value, '$[1]'), ?2 FROM settlements s, json_each(?3) j
			WHERE s.client_id = ?1 AND s.write_id = ?2`).bind(b.clientId, wid, people),
		db.prepare(`INSERT INTO settlement_log (settle_id, action, after_cents, by_member, at, write_id)
			SELECT settle_id, 'add', (SELECT sum(cents) FROM settlement_shares h WHERE h.settle_id = s.settle_id), created_by, ?3, ?2
			FROM settlements s WHERE s.client_id = ?1 AND s.write_id = ?2`).bind(b.clientId, wid, at),
	]);
	if (!changed(r)) {
		const same = await resent();
		if (same) return same;
		// Someone in it is no longer an active member, or I am no longer staff.
		const gone = await db.prepare(`SELECT 1 AS x FROM json_each(?3) j WHERE NOT ${activeMember("json_extract(j.value, '$[0]')")}`).bind(me.memberId, me.season, people).first();
		return { status: gone ? "changed" : "forbidden" };
	}
	return (await resent()) || { status: "unavailable" };
}

/**
 * One write on a settlement or a share: `main` (the guarded UPDATE, the batch's first statement,
 * stamping `write_id` ?3 on the row it changes) and the log row, written only where it did.
 * On no change, `why` says what stood in the way.
 */
async function guarded(db, me, now, main, log, why) {
	const wid = writeId(), at = iso(now);
	const [r] = await db.batch([main(wid, at), ...log(wid, at)]);
	return changed(r) ? { status: "ok" } : { status: await why() };
}
/** The settlement row and whether `me` handles it (as the batch will judge it). */
const settleRow = (db, me, id) => db.prepare(`SELECT s.settle_id, s.created_by, s.cancelled_at, s.rev, ${manages("s")} AS mine FROM settlements s WHERE s.settle_id = ?3`)
	.bind(me.memberId, me.season, id).first();
const shareRow = (db, me, id) => db.prepare(`SELECT h.share_id, h.settle_id, h.cents, h.state, h.refund_cents, h.rev, s.cancelled_at, ${manages("s")} AS mine,
	EXISTS (SELECT 1 FROM settlement_reports r WHERE r.share_id = h.share_id AND r.state = 'open') AS reported
	FROM settlement_shares h JOIN settlements s ON s.settle_id = h.settle_id WHERE h.share_id = ?3`).bind(me.memberId, me.season, id).first();
/**
 * A log row for the share the batch's first statement changed (write_id ?3). `before` is a
 * number read before the batch (or null), `after` one of AFTER: the share's value once changed.
 */
const AFTER = Object.freeze({ none: "NULL", cents: "h.cents", refund: "h.refund_cents" });
const logShare = (db, me, action, share, wid, at, before, after) => db.prepare(`INSERT INTO settlement_log (settle_id, share_id, action, before_cents, after_cents, for_other, by_member, at, write_id)
	SELECT h.settle_id, h.share_id, ?5, ?7, ${AFTER[after]}, CASE WHEN ${handedOn("s")} THEN 1 ELSE 0 END, ?1, ?6, ?3
	FROM settlement_shares h JOIN settlements s ON s.settle_id = h.settle_id WHERE h.share_id = ?4 AND h.write_id = ?3`).bind(me.memberId, me.season, wid, share, action, at, before);
/**
 * The settlement's rev goes up with every change to its shares made in this batch (write_id ?2), so
 * a screen that cancels, edits or adds people has seen the shares as they now stand.
 */
const bumpSettle = (db, settle, wid) => db.prepare(`UPDATE settlements SET rev = rev + 1
	WHERE settle_id = ?1 AND EXISTS (SELECT 1 FROM settlement_shares h WHERE h.settle_id = ?1 AND h.write_id = ?2)`).bind(settle, wid);
/** The same for a write on one share. */
const bumpOf = (db, share, wid) => db.prepare(`UPDATE settlements SET rev = rev + 1
	WHERE settle_id = (SELECT h.settle_id FROM settlement_shares h WHERE h.share_id = ?1 AND h.write_id = ?2)`).bind(share, wid);
/** What a field was before, from a read just before the batch: exact when the row was at the rev the batch requires (every write bumps it). */
const was = (row, rev, field) => (row && row.rev === rev ? row[field] : null);
const logSettle = (db, me, action, settle, wid, at) => db.prepare(`INSERT INTO settlement_log (settle_id, action, for_other, by_member, at, write_id)
	SELECT s.settle_id, ?5, CASE WHEN ${handedOn("s")} THEN 1 ELSE 0 END, ?1, ?6, ?3 FROM settlements s WHERE s.settle_id = ?4 AND s.write_id = ?3`).bind(me.memberId, me.season, wid, settle, action, at);

/** Why a write on a share changed nothing: gone or not mine (the same answer), moved on, a report waiting, or nothing to change ("ok"). */
async function shareWhy(db, me, id, rev, wanted, { report = false, same = () => false } = {}) {
	const h = await shareRow(db, me, id);
	if (!h?.mine) return "not_found";
	if (h.rev !== rev || !wanted.includes(h.state) || h.cancelled_at) return "changed";
	if (report && h.reported) return "has_report";
	return same(h) ? "ok" : "changed";
}

/** POST settle/edit { settle, rev, title, spentOn, payNote|null } — the registrant (or the president once handed on). */
export async function editSettlement(db, me, b, now) {
	const title = cleanLine(b.title, SETTLE_LIMITS.title);
	const note = b.payNote == null || b.payNote === "" ? null : cleanLine(b.payNote, SETTLE_LIMITS.payNote);
	if (!isId(b.settle) || !isRev(b.rev) || !title || (b.payNote != null && b.payNote !== "" && !note) || !validDate(b.spentOn) || b.spentOn > chicagoDate(now)) return { status: "bad_request" };
	return guarded(db, me, now,
		(wid) => db.prepare(`UPDATE settlements SET title = ?5, spent_on = ?6, pay_note = ?7, rev = rev + 1, write_id = ?3
			WHERE settle_id = ?4 AND rev = ?8 AND cancelled_at IS NULL AND ${manages("settlements")}`).bind(me.memberId, me.season, wid, b.settle, title, b.spentOn, note, b.rev),
		(wid, at) => [logSettle(db, me, "edit", b.settle, wid, at)],
		async () => { const s = await settleRow(db, me, b.settle); return !s?.mine ? "not_found" : "changed"; });
}

/**
 * POST settle/share-add { settle, rev, shares: [{ member, cents }] } — more people, at the settlement's
 * rev the screen showed; someone taken off comes back. Never the registrant (the president handling
 * someone else's settlement may be added). Answers the number added.
 */
export async function addShares(db, me, b, now) {
	const list = shareList(b.shares, null);
	if (!isId(b.settle) || !isRev(b.rev) || !list) return { status: "bad_request" };
	const wid = writeId(), at = iso(now), people = JSON.stringify(list);
	const [r] = await db.batch([
		db.prepare(`INSERT INTO settlement_shares (settle_id, member_id, sort_order, cents, write_id)
			SELECT s.settle_id, json_extract(j.value, '$[0]'), (SELECT coalesce(max(sort_order), -1) + 1 FROM settlement_shares x WHERE x.settle_id = s.settle_id) + j.key,
				json_extract(j.value, '$[1]'), ?3
			FROM settlements s, json_each(?5) j WHERE s.settle_id = ?4 AND s.rev = ?6 AND s.cancelled_at IS NULL AND ${manages("s")}
				AND NOT EXISTS (SELECT 1 FROM json_each(?5) k WHERE json_extract(k.value, '$[0]') = s.created_by OR NOT ${activeMember("json_extract(k.value, '$[0]')")})
			ON CONFLICT (settle_id, member_id) DO UPDATE SET state = 'open', cents = excluded.cents, rev = rev + 1, write_id = excluded.write_id
				WHERE settlement_shares.state = 'removed'`).bind(me.memberId, me.season, wid, b.settle, people, b.rev),
			bumpSettle(db, b.settle, wid),
		db.prepare(`INSERT INTO settlement_log (settle_id, share_id, action, after_cents, for_other, by_member, at, write_id)
			SELECT h.settle_id, h.share_id, 'share_add', h.cents, CASE WHEN ${handedOn("s")} THEN 1 ELSE 0 END, ?1, ?4, ?3
			FROM settlement_shares h JOIN settlements s ON s.settle_id = h.settle_id WHERE h.write_id = ?3`).bind(me.memberId, me.season, wid, at),
	]);
	if (changed(r)) return { status: "ok", added: r.meta.changes };
	const s = await settleRow(db, me, b.settle);
	if (!s?.mine) return { status: "not_found" };
	if (s.cancelled_at || s.rev !== b.rev) return { status: "changed" };
	if (list.some(([m]) => m === s.created_by)) return { status: "bad_request" };
	const gone = await db.prepare(`SELECT 1 AS x FROM json_each(?3) j WHERE NOT ${activeMember("json_extract(j.value, '$[0]')")}`).bind(me.memberId, me.season, people).first();
	return gone ? { status: "changed" } : { status: "ok", added: 0 }; // everyone was in it already
}

/** POST settle/amount { share, rev, cents } — only while nothing is paid and no report waits. */
export async function shareAmount(db, me, b, now) {
	if (!isId(b.share) || !isRev(b.rev) || !isCents(b.cents)) return { status: "bad_request" };
	const row = await shareRow(db, me, b.share);
	return guarded(db, me, now,
		(wid) => db.prepare(`UPDATE settlement_shares SET cents = ?5, rev = rev + 1, write_id = ?3
			WHERE share_id = ?4 AND rev = ?6 AND state = 'open' AND cents <> ?5
			AND NOT EXISTS (SELECT 1 FROM settlement_reports r WHERE r.share_id = ?4 AND r.state = 'open')
			AND EXISTS (SELECT 1 FROM settlements s WHERE s.settle_id = settlement_shares.settle_id AND s.cancelled_at IS NULL AND ${manages("s")})`)
			.bind(me.memberId, me.season, wid, b.share, b.cents, b.rev),
		(wid, at) => [bumpOf(db, b.share, wid), logShare(db, me, "amount", b.share, wid, at, was(row, b.rev, "cents"), "cents")],
		() => shareWhy(db, me, b.share, b.rev, ["open"], { report: true, same: (h) => h.cents === b.cents }));
}

/** POST settle/pay { share, rev } — the money came: the share is paid, and its open report accepted with it. */
export async function payShare(db, me, b, now) {
	if (!isId(b.share) || !isRev(b.rev)) return { status: "bad_request" };
	return guarded(db, me, now,
		(wid, at) => db.prepare(`UPDATE settlement_shares SET state = 'paid', paid_at = ?5, paid_by = ?1, rev = rev + 1, write_id = ?3
			WHERE share_id = ?4 AND rev = ?6 AND state = 'open'
			AND EXISTS (SELECT 1 FROM settlements s WHERE s.settle_id = settlement_shares.settle_id AND s.cancelled_at IS NULL AND ${manages("s")})`)
			.bind(me.memberId, me.season, wid, b.share, at, b.rev),
		(wid, at) => [
			bumpOf(db, b.share, wid),
			db.prepare(`UPDATE settlement_reports SET state = 'accepted', closed_at = ?3, closed_by = ?4, write_id = ?2
				WHERE share_id = ?1 AND state = 'open' AND EXISTS (SELECT 1 FROM settlement_shares h WHERE h.share_id = ?1 AND h.write_id = ?2 AND h.state = 'paid')`)
				.bind(b.share, wid, at, me.memberId),
			logShare(db, me, "pay", b.share, wid, at, null, "cents"),
		],
		() => shareWhy(db, me, b.share, b.rev, ["open"]));
}

/** POST settle/unpay { share, rev } — a confirmation taken back (nothing refunded); a cancelled settlement's share goes to cancelled. */
export async function unpayShare(db, me, b, now) {
	if (!isId(b.share) || !isRev(b.rev)) return { status: "bad_request" };
	const row = await shareRow(db, me, b.share);
	return guarded(db, me, now,
		(wid) => db.prepare(`UPDATE settlement_shares SET
			state = CASE WHEN (SELECT cancelled_at FROM settlements s WHERE s.settle_id = settlement_shares.settle_id) IS NULL THEN 'open' ELSE 'cancelled' END,
			paid_at = NULL, paid_by = NULL, rev = rev + 1, write_id = ?3
			WHERE share_id = ?4 AND rev = ?5 AND state = 'paid' AND refund_cents = 0
			AND EXISTS (SELECT 1 FROM settlements s WHERE s.settle_id = settlement_shares.settle_id AND ${manages("s")})`)
			.bind(me.memberId, me.season, wid, b.share, b.rev),
		(wid, at) => [bumpOf(db, b.share, wid), logShare(db, me, "unpay", b.share, wid, at, was(row, b.rev, "cents"), "none")],
		async () => {
			const h = await shareRow(db, me, b.share);
			if (!h?.mine) return "not_found";
			return h.rev === b.rev && h.state === "paid" && h.refund_cents > 0 ? "has_refund" : "changed";
		});
}

/** POST settle/refund { share, rev, cents } — how much of a paid share went back (0 takes a refund back), never more than it. */
export async function refundShare(db, me, b, now) {
	if (!isId(b.share) || !isRev(b.rev) || !Number.isInteger(b.cents) || b.cents < 0 || b.cents > SETTLE_LIMITS.cents) return { status: "bad_request" };
	const row = await shareRow(db, me, b.share);
	return guarded(db, me, now,
		(wid) => db.prepare(`UPDATE settlement_shares SET refund_cents = ?5, rev = rev + 1, write_id = ?3
			WHERE share_id = ?4 AND rev = ?6 AND state = 'paid' AND ?5 <= cents AND refund_cents <> ?5
			AND EXISTS (SELECT 1 FROM settlements s WHERE s.settle_id = settlement_shares.settle_id AND ${manages("s")})`)
			.bind(me.memberId, me.season, wid, b.share, b.cents, b.rev),
		(wid, at) => [bumpOf(db, b.share, wid), logShare(db, me, "refund", b.share, wid, at, was(row, b.rev, "refund_cents"), "refund")],
		async () => {
			const h = await shareRow(db, me, b.share);
			if (!h?.mine) return "not_found";
			if (h.rev !== b.rev || h.state !== "paid") return "changed";
			return b.cents > h.cents ? "too_much" : h.refund_cents === b.cents ? "ok" : "changed";
		});
}

/** POST settle/remove { share, rev } — someone taken off before any money, while no report waits. */
export async function removeShare(db, me, b, now) {
	if (!isId(b.share) || !isRev(b.rev)) return { status: "bad_request" };
	const row = await shareRow(db, me, b.share);
	return guarded(db, me, now,
		(wid) => db.prepare(`UPDATE settlement_shares SET state = 'removed', rev = rev + 1, write_id = ?3
			WHERE share_id = ?4 AND rev = ?5 AND state = 'open'
			AND NOT EXISTS (SELECT 1 FROM settlement_reports r WHERE r.share_id = ?4 AND r.state = 'open')
			AND EXISTS (SELECT 1 FROM settlements s WHERE s.settle_id = settlement_shares.settle_id AND s.cancelled_at IS NULL AND ${manages("s")})`)
			.bind(me.memberId, me.season, wid, b.share, b.rev),
		(wid, at) => [bumpOf(db, b.share, wid), logShare(db, me, "share_remove", b.share, wid, at, was(row, b.rev, "cents"), "none")],
		() => shareWhy(db, me, b.share, b.rev, ["open"], { report: true }));
}

/** POST settle/cancel { settle, rev } — what was paid stays paid; every unpaid share is cancelled. Not while a report waits. */
export async function cancelSettlement(db, me, b, now) {
	if (!isId(b.settle) || !isRev(b.rev)) return { status: "bad_request" };
	const noReport = `NOT EXISTS (SELECT 1 FROM settlement_reports r JOIN settlement_shares h ON h.share_id = r.share_id WHERE h.settle_id = ?4 AND r.state = 'open')`;
	const wid = writeId(), at = iso(now);
	const [r] = await db.batch([
		db.prepare(`UPDATE settlements SET cancelled_at = ?5, cancelled_by = ?1, rev = rev + 1, write_id = ?3
			WHERE settle_id = ?4 AND rev = ?6 AND cancelled_at IS NULL AND ${noReport} AND ${manages("settlements")}`)
			.bind(me.memberId, me.season, wid, b.settle, at, b.rev),
		db.prepare(`UPDATE settlement_shares SET state = 'cancelled', rev = rev + 1, write_id = ?2
			WHERE settle_id = ?1 AND state = 'open' AND EXISTS (SELECT 1 FROM settlements s WHERE s.settle_id = ?1 AND s.write_id = ?2)`).bind(b.settle, wid),
		logSettle(db, me, "cancel", b.settle, wid, at),
	]);
	if (changed(r)) return { status: "ok" };
	const s = await settleRow(db, me, b.settle);
	if (!s?.mine) return { status: "not_found" };
	if (s.rev === b.rev && !s.cancelled_at) return { status: "has_report" };
	return { status: "changed" };
}

/**
 * Whether report `r`'s share was put back (share_add) after its latest turn-down. Ordered by the log's
 * own ids, never by time: an add and a turn-down in the same second would read either way round.
 */
export const revivedAfter = (r) => `EXISTS (SELECT 1 FROM settlement_log g WHERE g.share_id = ${r}.share_id AND g.action = 'share_add'
	AND g.log_id > (SELECT max(j.log_id) FROM settlement_log j WHERE j.share_id = ${r}.share_id AND j.action = 'report_reject'))`;

/** POST settle/reject { report, reason } — a 송금했어요 turned down; the person sees the reason. */
export async function rejectReport(db, me, b, now) {
	const reason = cleanLine(b.reason, SETTLE_LIMITS.reason);
	if (!isId(b.report) || !reason) return { status: "bad_request" };
	const wid = writeId(), at = iso(now);
	const [r] = await db.batch([
		db.prepare(`UPDATE settlement_reports SET state = 'rejected', closed_at = ?5, closed_by = ?1, reason = ?6, write_id = ?3
			WHERE report_id = ?4 AND state = 'open' AND EXISTS (SELECT 1 FROM settlement_shares h JOIN settlements s ON s.settle_id = h.settle_id
				WHERE h.share_id = settlement_reports.share_id AND ${manages("s")})`).bind(me.memberId, me.season, wid, b.report, at, reason),
		db.prepare(`INSERT INTO settlement_log (settle_id, share_id, action, for_other, by_member, at, write_id)
			SELECT h.settle_id, h.share_id, 'report_reject', CASE WHEN ${handedOn("s")} THEN 1 ELSE 0 END, ?1, ?5, ?3
			FROM settlement_reports r JOIN settlement_shares h ON h.share_id = r.share_id JOIN settlements s ON s.settle_id = h.settle_id
			WHERE r.report_id = ?4 AND r.write_id = ?3`).bind(me.memberId, me.season, wid, b.report, at),
	]);
	if (changed(r)) return { status: "ok" };
	const row = await db.prepare(`SELECT r.state, ${manages("s")} AS mine FROM settlement_reports r JOIN settlement_shares h ON h.share_id = r.share_id
		JOIN settlements s ON s.settle_id = h.settle_id WHERE r.report_id = ?3`).bind(me.memberId, me.season, b.report).first();
	return { status: !row?.mine ? "not_found" : "changed" };
}
