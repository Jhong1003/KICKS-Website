// My KICKS 정산 (agenda 8-1, item 4): what a signed-in member owes, and their 송금했어요.
//
//   club      this semester's dues line and club charge lines (finance database). A line with a
//             member_ref is that member's; one without it is whoever is linked to its player_id
//             (migrations-finance/0003_charges.sql). Two dues lines for one person: "checking",
//             nothing to report on.
//   personal  their shares of staff members' settlements (members database,
//             migrations-members/0019_staff_settlements.sql), with whom to pay
//
// A report is never money: the treasurer or the registrant confirms the payment, which closes it,
// or turns it down with a reason shown here; the member may take an open one back. That the line
// is the member's, owed, not waived, still live, at the amount the screen showed, and without an
// open report is checked inside the INSERT itself. The two databases are never joined: a club line
// owned through the player link is reported with the link read just before (after the request's
// body arrived), and the report is taken back if the member's place (active this semester, that
// link, the preview role) changed meanwhile. A report whose check can't run is taken back too (503: a
// new tap reports again); a resend of the same request runs the check again, and settles one whose
// take-back also failed.
// Every function answers { status, ... }: "ok", or a code for the API.

import { revivedAfter } from "./staff/settle.js";

const CLIENT_ID = /^[0-9a-f]{32}$/;
export const KINDS = Object.freeze(["dues", "charge", "share"]);
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const changed = (r) => (r?.meta?.changes ?? 0) > 0;
const writeId = () => crypto.randomUUID().replaceAll("-", "");
const isId = (x) => Number.isInteger(x) && x > 0;
/** Settled shares (paid or cancelled) shown under the open ones; every open share always shows. */
export const CLOSED_SHOWN = 30;

/** Finance: dues line `d` or charge line `l` is ?2's (member id) or, with no member_ref, ?3's (player id). */
export const owns = (a) => `(${a}.member_ref = ?2 OR (${a}.member_ref IS NULL AND ?3 IS NOT NULL AND ${a}.player_id = ?3))`;
/** Members: ?1 is active in semester ?2 and not purged. */
const stillMember = `EXISTS (SELECT 1 FROM members m JOIN member_terms t ON t.member_id = m.member_id AND t.season = ?2 AND t.status = 'active'
	WHERE m.member_id = ?1 AND m.purged_at IS NULL)`;
/** Members: in preview, ?1 still holds one of `roles` in ?2 ("1" when not in preview). */
export const previewGuard = (roles) => (roles ? `EXISTS (SELECT 1 FROM role_grants g WHERE g.member_id = ?1 AND g.season = ?2 AND g.revoked_at IS NULL
	AND g.role IN (${roles.map((r) => `'${r}'`).join(", ")}))` : "1");

/**
 * The latest of my `reports` (ascending by id) for one line: open → waiting; rejected → its reason, while
 * still owed. `others` = someone else has an open report on it (a player link that moved on): waiting
 * too, with nothing of theirs shown and nothing to take back.
 */
function shown(reports, owed, revived = false, others = false) {
	const r = reports.at(-1);
	if (r?.state === "open") return { report: { id: r.report_id, at: r.reported_at }, rejected: null };
	if (others) return { report: { id: null, at: null }, rejected: null };
	return { report: null, rejected: r?.state === "rejected" && owed && !revived ? r.reason : null };
}

/** Everything on the member's 정산 screen. `me` = { member_id, player_id }. Without a finance database, club is null. */
export async function readMySettle({ finance, members, season, me }) {
	let club = null;
	if (finance) {
		try {
			const [lines, reports] = await finance.batch([
				finance.prepare(`SELECT 'dues' AS kind, d.member_id AS id, NULL AS title, NULL AS due_on, NULL AS pay_note, d.cents, d.waived, 0 AS cancelled,
					(SELECT e.occurred_on FROM entries e WHERE e.dues_member_id = d.member_id AND e.voided_at IS NULL AND e.cents > 0) AS paid_on,
					(SELECT e.cents FROM entries e WHERE e.dues_member_id = d.member_id AND e.voided_at IS NULL AND e.cents > 0) AS paid, 0 AS refunded, 0 AS sort
					FROM dues_members d WHERE d.book_id = ?1 AND ${owns("d")}
					UNION ALL
					SELECT 'charge', l.line_id, c.title, c.due_on, c.pay_note, l.cents, l.waived, c.cancelled_at IS NOT NULL,
					(SELECT e.occurred_on FROM entries e WHERE e.charge_line_id = l.line_id AND e.voided_at IS NULL AND e.cents > 0),
					(SELECT e.cents FROM entries e WHERE e.charge_line_id = l.line_id AND e.voided_at IS NULL AND e.cents > 0),
					coalesce((SELECT -sum(e.cents) FROM entries e WHERE e.charge_line_id = l.line_id AND e.voided_at IS NULL AND e.cents < 0), 0), c.charge_id
					FROM charge_lines l JOIN charges c ON c.charge_id = l.charge_id WHERE c.book_id = ?1 AND ${owns("l")}`).bind(season, me.member_id, me.player_id ?? null),
				// Mine, and anyone's open one on a line that is mine now (its reporter's id never leaves here).
				finance.prepare(`SELECT p.report_id, p.dues_member_id, p.charge_line_id, p.state, p.reported_at, p.reason, p.member_ref = ?2 AS mine
					FROM pay_reports p WHERE p.book_id = ?1 AND (p.member_ref = ?2 OR (p.state = 'open' AND (
						EXISTS (SELECT 1 FROM dues_members d WHERE d.member_id = p.dues_member_id AND d.book_id = ?1 AND ${owns("d")})
						OR EXISTS (SELECT 1 FROM charge_lines l JOIN charges c ON c.charge_id = l.charge_id WHERE l.line_id = p.charge_line_id AND c.book_id = ?1 AND ${owns("l")}))))
					ORDER BY p.report_id`).bind(season, me.member_id, me.player_id ?? null),
			]);
			const dues = lines.results.filter((x) => x.kind === "dues").length;
			// Dues first, then charges newest first, each charge's lines in order.
			club = lines.results.sort((x, y) => (x.kind === "dues" ? 0 : 1) - (y.kind === "dues" ? 0 : 1) || y.sort - x.sort || x.id - y.id).map((x) => {
				const status = x.paid != null ? "paid" : x.waived ? "waived" : x.cancelled ? "cancelled" : x.kind === "dues" && dues > 1 ? "checking" : "unpaid";
				const on = reports.results.filter((r) => (x.kind === "dues" ? r.dues_member_id : r.charge_line_id) === x.id);
				const others = on.some((r) => !r.mine && r.state === "open");
				return { kind: x.kind, id: x.id, title: x.title, due: x.due_on, payNote: status === "unpaid" ? x.pay_note : null, cents: x.paid ?? x.cents, status,
					paidOn: x.paid_on, refunded: x.refunded, ...shown(on.filter((r) => r.mine), status === "unpaid", false, others) };
			});
		} catch {
			club = null;
		}
	}
	const [shares, reports] = await members.batch([
		// Every open share; of the settled ones, the latest CLOSED_SHOWN only.
		members.prepare(`SELECT h.share_id, s.title, s.spent_on, s.pay_note, m.display_name AS to_name, h.cents, h.state, h.refund_cents, h.paid_at
			FROM settlement_shares h JOIN settlements s ON s.settle_id = h.settle_id JOIN members m ON m.member_id = s.created_by
			WHERE h.member_id = ?1 AND (h.state = 'open' OR h.share_id IN (SELECT h2.share_id FROM settlement_shares h2 JOIN settlements s2 ON s2.settle_id = h2.settle_id
				WHERE h2.member_id = ?1 AND h2.state IN ('paid', 'cancelled') ORDER BY s2.spent_on DESC, s2.settle_id DESC LIMIT ${CLOSED_SHOWN}))
			ORDER BY h.state = 'open' DESC, s.spent_on DESC, s.settle_id DESC`).bind(me.member_id),
		members.prepare(`SELECT r.report_id, r.share_id, r.state, r.reported_at, r.reason, ${revivedAfter("r")} AS revived
			FROM settlement_reports r WHERE r.member_id = ?1 ORDER BY r.report_id`).bind(me.member_id),
	]);
	const personal = shares.results.map((h) => {
		const mine = reports.results.filter((r) => r.share_id === h.share_id);
		return { kind: "share", id: h.share_id, title: h.title, date: h.spent_on, payNote: h.state === "open" ? h.pay_note : null, to: h.to_name, cents: h.cents,
			status: h.state === "open" ? "unpaid" : h.state, paidOn: h.paid_at ? h.paid_at.slice(0, 10) : null, refunded: h.refund_cents,
			...shown(mine, h.state === "open", Boolean(mine.at(-1)?.revived)) };
	});
	return { status: "ok", club, personal };
}

/**
 * POST /api/my/settle/report { kind, id, cents, clientId } — 송금했어요 for one of my lines, at the amount
 * the screen showed. `guard` = previewGuard(...) of the route. A resend with the same clientId is "ok".
 */
export async function reportPaid({ finance, members, season, me, body: b, now, guard = "1" }) {
	if (!b || !KINDS.includes(b.kind) || !isId(b.id) || !Number.isInteger(b.cents) || b.cents < 1 || typeof b.clientId !== "string" || !CLIENT_ID.test(b.clientId)) return { status: "bad_request" };
	const at = iso(now), wid = writeId();
	if (b.kind === "share") {
		const r = await members.prepare(`INSERT INTO settlement_reports (share_id, member_id, cents, client_id, reported_at, write_id)
			SELECT ?3, ?1, ?7, ?4, ?5, ?6 WHERE ${stillMember} AND ${guard}
			AND EXISTS (SELECT 1 FROM settlement_shares h JOIN settlements s ON s.settle_id = h.settle_id
				WHERE h.share_id = ?3 AND h.member_id = ?1 AND h.state = 'open' AND h.cents = ?7 AND s.cancelled_at IS NULL)
			AND NOT EXISTS (SELECT 1 FROM settlement_reports x WHERE x.share_id = ?3 AND x.state = 'open')
			ON CONFLICT DO NOTHING`).bind(me.member_id, season, b.id, b.clientId, at, wid, b.cents).run();
		if (changed(r)) return { status: "ok" };
		const same = await members.prepare("SELECT share_id, member_id, cents FROM settlement_reports WHERE client_id = ?1").bind(b.clientId).first();
		if (same) return same.share_id === b.id && same.member_id === me.member_id && same.cents === b.cents ? { status: "ok" } : { status: "conflict" };
		const h = await members.prepare(`SELECT h.member_id, h.state, EXISTS (SELECT 1 FROM settlement_reports x WHERE x.share_id = h.share_id AND x.state = 'open') AS reported
			FROM settlement_shares h WHERE h.share_id = ?1`).bind(b.id).first();
		return { status: !h || h.member_id !== me.member_id || h.state === "removed" ? "not_yours" : h.reported ? "already" : "changed" };
	}
	if (!finance) return { status: "unavailable" };
	const dues = b.kind === "dues";
	const col = dues ? "dues_member_id" : "charge_line_id";
	/** This request's report (its id, and the same book, kind, line and amount), if it is still open, taken back. True when that ran. */
	const takeBack = () => finance.prepare(`UPDATE pay_reports SET state = 'withdrawn', closed_at = ?2, closed_by = ?3, write_id = ?4
		WHERE client_id = ?1 AND member_ref = ?3 AND state = 'open' AND book_id = ?5 AND ${col} = ?6 AND cents = ?7`)
		.bind(b.clientId, at, me.member_id, writeId(), season, b.id, b.cents).run().then(() => true, () => false);
	// The player link as it is now, read after the body arrived (the session's was read before).
	const fresh = await members.prepare(`SELECT ${stillMember} AND ${guard} AS ok,
		(SELECT p.player_id FROM member_players p WHERE p.member_id = ?1 AND p.unlinked_at IS NULL) AS player_id`).bind(me.member_id, season).first();
	// No longer theirs to report: an earlier try of this same request left open, if any, goes too.
	if (!fresh?.ok) return (await takeBack()) ? { status: "not_yours" } : { status: "unavailable" };
	const player = fresh.player_id ?? null, asNow = { ...me, player_id: player };
	const target = dues
		? `EXISTS (SELECT 1 FROM dues_members d WHERE d.member_id = ?4 AND d.book_id = ?1 AND ${owns("d")} AND d.waived = 0 AND d.cents = ?5
			AND NOT EXISTS (SELECT 1 FROM entries e WHERE e.dues_member_id = d.member_id AND e.voided_at IS NULL)
			AND (SELECT count(*) FROM dues_members d2 WHERE d2.book_id = ?1 AND ${owns("d2")}) = 1)`
		: `EXISTS (SELECT 1 FROM charge_lines l JOIN charges c ON c.charge_id = l.charge_id WHERE l.line_id = ?4 AND c.book_id = ?1 AND ${owns("l")}
			AND l.waived = 0 AND l.cents = ?5 AND c.cancelled_at IS NULL
			AND NOT EXISTS (SELECT 1 FROM entries e WHERE e.charge_line_id = l.line_id AND e.voided_at IS NULL AND e.cents > 0))`;
	const r = await finance.prepare(`INSERT INTO pay_reports (book_id, client_id, dues_member_id, charge_line_id, member_ref, cents, reported_at, write_id)
		SELECT ?1, ?6, ${dues ? "?4, NULL" : "NULL, ?4"}, ?2, ?5, ?7, ?8 WHERE ${target}
		AND NOT EXISTS (SELECT 1 FROM pay_reports p WHERE p.${col} = ?4 AND p.state = 'open')
		ON CONFLICT DO NOTHING`).bind(season, me.member_id, player, b.id, b.cents, b.clientId, at, wid).run();
	if (!changed(r)) {
		// The same request again (same book, line, kind, person and amount) is checked again below; anything else under its id is a conflict.
		const same = await finance.prepare(`SELECT book_id, dues_member_id, charge_line_id, member_ref, cents, state FROM pay_reports WHERE client_id = ?1`).bind(b.clientId).first();
		if (!same) return { status: await clubWhy(finance, season, asNow, b) };
		if (same.book_id !== season || same[col] !== b.id || same.member_ref !== me.member_id || same.cents !== b.cents) return { status: "conflict" };
		// Taken back (by the member, or below when its check couldn't run): a new tap is a new request.
		if (same.state === "withdrawn") return { status: "changed" };
		if (same.state !== "open") return { status: "ok" }; // confirmed or turned down: it landed
	}
	// Written with the link read above: still that member, active, with the same player link or still none
	// (and, in preview, the same role)? A resend also asks whether the line is still theirs with that link.
	// Otherwise it is taken back and refused. If the check can't run, it is taken back all the same and the
	// answer is 503: a report that was never checked doesn't stay open. Only if the take-back can't run
	// either does it stay, for the same request sent again to settle (or the treasurer to turn down).
	let keep;
	try {
		keep = (changed(r) || (await clubWhy(finance, season, asNow, b)) !== "not_yours")
			&& Boolean((await members.prepare(`SELECT ${stillMember} AND ${guard}
				AND (?3 IS NULL OR EXISTS (SELECT 1 FROM member_players p WHERE p.member_id = ?1 AND p.player_id = ?3 AND p.unlinked_at IS NULL))
				AND (?3 IS NOT NULL OR NOT EXISTS (SELECT 1 FROM member_players p WHERE p.member_id = ?1 AND p.unlinked_at IS NULL)) AS ok`)
				.bind(me.member_id, season, player).first())?.ok);
	} catch {
		await takeBack();
		return { status: "unavailable" };
	}
	if (keep) return { status: "ok" };
	return (await takeBack()) ? { status: "not_yours" } : { status: "unavailable" };
}

/** Why a club report went nowhere: not mine (the same answer whether or not the line exists), one already waiting, or the line moved on. */
async function clubWhy(finance, season, me, b) {
	const x = await finance.prepare(b.kind === "dues"
		? `SELECT ${owns("d")} AS mine, EXISTS (SELECT 1 FROM pay_reports p WHERE p.dues_member_id = d.member_id AND p.state = 'open') AS reported
			FROM dues_members d WHERE d.member_id = ?4 AND d.book_id = ?1`
		: `SELECT ${owns("l")} AS mine, EXISTS (SELECT 1 FROM pay_reports p WHERE p.charge_line_id = l.line_id AND p.state = 'open') AS reported
			FROM charge_lines l JOIN charges c ON c.charge_id = l.charge_id WHERE l.line_id = ?4 AND c.book_id = ?1`)
		.bind(season, me.member_id, me.player_id ?? null, b.id).first();
	if (!x?.mine) return "not_yours";
	return x.reported ? "already" : "changed";
}

/** POST /api/my/settle/withdraw { kind, report } — take my own open report back. Taken back already: "ok". */
export async function withdrawReport({ finance, members, season, me, body: b, now }) {
	if (!b || !KINDS.includes(b.kind) || !isId(b.report)) return { status: "bad_request" };
	const share = b.kind === "share", db = share ? members : finance;
	if (!db) return { status: "unavailable" };
	const col = b.kind === "dues" ? "dues_member_id" : "charge_line_id";
	const at = iso(now), wid = writeId();
	const r = share
		? await members.prepare(`UPDATE settlement_reports SET state = 'withdrawn', closed_at = ?3, closed_by = ?2, write_id = ?4
			WHERE report_id = ?1 AND member_id = ?2 AND state = 'open'`).bind(b.report, me.member_id, at, wid).run()
		: await finance.prepare(`UPDATE pay_reports SET state = 'withdrawn', closed_at = ?3, closed_by = ?2, write_id = ?4
			WHERE report_id = ?1 AND member_ref = ?2 AND state = 'open' AND ${col} IS NOT NULL AND book_id = ?5`).bind(b.report, me.member_id, at, wid, season).run();
	if (changed(r)) return { status: "ok" };
	const row = await (share ? db.prepare("SELECT member_id AS who, state FROM settlement_reports WHERE report_id = ?1").bind(b.report)
		: db.prepare(`SELECT member_ref AS who, state FROM pay_reports WHERE report_id = ?1 AND ${col} IS NOT NULL AND book_id = ?2`).bind(b.report, season)).first();
	if (!row || row.who !== me.member_id) return { status: "not_yours" };
	return { status: row.state === "withdrawn" ? "ok" : "changed" };
}
