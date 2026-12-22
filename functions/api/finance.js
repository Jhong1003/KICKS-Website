// Club money API: /api/finance/* on the kicks-finance D1 (env.FINANCE_DB),
// receipts in a private R2 bucket (env.RECEIPTS). Schema and rules:
// migrations-finance/ (0001 core, 0002 optional request photo, 0003 club charges and members'
// "송금했어요" reports). Korean runbook: docs/finance.md.
//
// Sign-in is the same Cloudflare Access app as /admin, checked here on every
// request (accessEmail in league.js), but who may do what comes only from
// this database's `people` table: being a league manager gives no access here.
//   president / treasurer  the whole ledger, the same rights except cancelling an entry (president only; the club chose
//                          not to split them)
//   staff                  sends reimbursement requests, sees only their own
//                          requests and the receipts they uploaded
// Nobody is asked for bank or card numbers, and none are stored.
//
// Own sign-in (Google session, src/lib/members/login.js) is taken first. Then the
// rights come from the kicks-members rows for the club's current semester, not from
// `people`: H = president; V or TR = treasurer (the whole ledger); anyone else has no
// access at all (the club decided only 회장·부회장·재무장 use this page). The session's
// address is what the books record as `by`. Without a session, Access and `people` as above.
// Cancelling a ledger entry (entry/void) is the president's alone, either way.
//
// Every change is one D1 batch with a fresh write_id. The `changes` row and
// the book's revision bump run only where a row carries that write_id, so a
// resend, a double tap or a refused request leaves no trace. A request from
// the page carries a clientId (same on a resend) for anything that adds money.
//
//   GET  me                       -> { email, name, role, books }
//   GET  book?book=SP27           -> the whole book with totals (president / treasurer)
//   GET  mine?book=SP27           -> this person's own requests (anyone listed)
//   GET  receipt?key=             -> the receipt image, if this person may see it
//   GET  export?book=&type=ledger|summary -> CSV (president / treasurer)
//   GET  people                   -> who is on the finance list (president / treasurer; changes: president only)
//   GET  members                  -> the club's active members this semester (kicks-members), to say whose a line is
//   POST receipt                  (raw image body, JPEG/PNG/WebP, up to 2 MB) -> { key }
//   POST <action>                 JSON body; actions are listed in ACTIONS below
import { accessEmail } from "./league.js";
import { staffSignIn, rows } from "../../src/lib/members/login.js";
import { loadActorById } from "../../src/lib/members/authz.js";
import { splitEven } from "../../src/lib/settle/split.js";

const NO_STORE = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
const respond = (body, status = 200) => Response.json(body, { status, headers: NO_STORE });

export const INCOME_CATEGORIES = ["스폰서", "행사 수입", "기타 수입"];
export const EXPENSE_CATEGORIES = ["코트", "장비", "행사·모임", "기타 지출"];
/** held = club money kept in someone's personal account; bank = an account with club money only (RSO). */
const PROOF = (v) => (v == null ? "receipt" : ["receipt", "payment"].includes(v) ? v : undefined);
const KIND = (v) => (v == null ? "held" : ["held", "bank"].includes(v) ? v : undefined);
export const PAY_METHODS = ["Zelle", "Venmo", "현금", "카드", "수표", "계좌이체", "기타"];
const method = (v) => (v == null || v === "" ? null : PAY_METHODS.includes(v) ? v : undefined);
const MAX_RECEIPT = 2_000_000;
const MAX_CENTS = 10_000_000; // $100,000: a typo guard, not a business rule
const BOOK_ID = /^[A-Z]{2}\d{2}$/; // SP27
const CLIENT_ID = /^[A-Za-z0-9_-]{8,64}$/;
const FULL = new Set(["president", "treasurer"]);

// ---------------------------------------------------------------------------
// Input checks
// ---------------------------------------------------------------------------

const isDate = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`))
	&& new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);
const cents = (v, min = 1) => (Number.isInteger(v) && v >= min && v <= MAX_CENTS ? v : undefined);
const signedCents = (v) => (Number.isInteger(v) && Math.abs(v) <= MAX_CENTS ? v : undefined);
const text = (v, max, required = true) => {
	if (v == null || v === "") return required ? undefined : null;
	if (typeof v !== "string") return undefined;
	const t = v.trim().replace(/\s+/g, " ");
	return t && t.length <= max ? t : required ? undefined : t ? undefined : null;
};
const id = (v) => (Number.isInteger(v) && v > 0 ? v : undefined);
const optId = (v) => (v == null || v === "" ? null : id(v));
const bad = (...vals) => vals.some((v) => v === undefined);
/** A kicks-members member id (M_ + 16), a league player id (P001); null when not given. */
const MEMBER_REF = /^M_[0-9A-Z]{16}$/;
const PLAYER_REF = /^P\d{3,4}$/;
const ref = (v, re) => (v == null || v === "" ? null : typeof v === "string" && re.test(v) ? v : undefined);

/**
 * Every member id given is a member of the club who hasn't been purged, read from the members database
 * (w.membersDb). Without that database no member id is taken at all.
 */
async function membersExist(w, refs) {
	const want = [...new Set(refs)];
	if (!want.length) return true;
	if (!w.membersDb) return false;
	// A list goes in as one JSON value: D1 takes at most 100 bound values per statement.
	const found = await w.membersDb.prepare("SELECT member_id FROM members WHERE purged_at IS NULL AND member_id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(want)).all();
	return (found.results ?? []).length === want.length;
}

/**
 * Who each line is, made whole from the live player links in the members database: a member gets their linked
 * player and a player their linked member, and a member given together with a player must be that player's member
 * ("not_same_person"). So one person never holds two lines under two ids: the unique member_ref / player_id
 * indexes catch it in the SQL, and two rows of one request that turn out to be one person are "same_person".
 * Every member given must exist and not be purged ("no_member"). Without the members database no member id is
 * taken and players stay as given. Rows: { member, player, ... }.
 */
async function resolvePeople(w, rows) {
	const members = [...new Set(rows.map((r) => r.member).filter(Boolean))];
	const players = [...new Set(rows.map((r) => r.player).filter(Boolean))];
	if (!w.membersDb) return members.length ? { error: "no_member" } : { rows };
	if (!members.length && !players.length) return { rows };
	if (!(await membersExist(w, members))) return { error: "no_member" };
	const links = (await w.membersDb.prepare(`SELECT p.member_id, p.player_id FROM member_players p
		JOIN members m ON m.member_id = p.member_id AND m.purged_at IS NULL
		WHERE p.unlinked_at IS NULL AND (p.member_id IN (SELECT value FROM json_each(?1)) OR p.player_id IN (SELECT value FROM json_each(?2)))`)
		.bind(JSON.stringify(members), JSON.stringify(players)).all()).results ?? [];
	const playerOf = new Map(links.map((l) => [l.member_id, l.player_id])), memberOf = new Map(links.map((l) => [l.player_id, l.member_id]));
	const out = [];
	for (const r of rows) {
		if (r.member) {
			const linked = playerOf.get(r.member) ?? null;
			if (r.player && r.player !== linked) return { error: "not_same_person" };
			out.push({ ...r, player: linked });
		} else out.push({ ...r, member: r.player ? memberOf.get(r.player) ?? null : null });
	}
	const unique = (vals) => new Set(vals).size === vals.length;
	if (!unique(out.map((r) => r.member).filter(Boolean)) || !unique(out.map((r) => r.player).filter(Boolean))) return { error: "same_person" };
	return { rows: out };
}
/** A list as one bound value, read in SQL with json_each (D1 takes at most 100 bound values per statement). */
const jsonList = (values) => JSON.stringify(values);

// ---------------------------------------------------------------------------
// Statements: [sql, params] with anonymous ? placeholders, run as one batch
// ---------------------------------------------------------------------------

const S = (sql, ...params) => [sql, params];
const json = (v) => (v == null ? null : JSON.stringify(v));

async function run(db, statements) {
	return db.batch(statements.map(([sql, params]) => db.prepare(sql).bind(...params)));
}

/** The change-log row and the revision bump, both only if `did` finds this batch's rows. */
function logged(w, did, didParams, { table, key, action, before = null, after = null, reason = null, bump = false }) {
	const out = [S(
		`INSERT INTO changes (book_id, at, by, table_name, row_key, action, before_json, after_json, reason, write_id)
		SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${did}`,
		w.book, w.at, w.by, table, String(key), action, json(before), json(after), reason, w.id, ...didParams,
	)];
	if (bump) out.push(S(`UPDATE books SET revision = revision + 1 WHERE book_id = ? AND ${did}`, w.book, ...didParams));
	return out;
}

/** Key of someone on the people list with no email: never a sign-in address, so they can't log in. */
const NO_EMAIL = "noemail:";

const ENTRY_COLS = ["book_id", "client_id", "account_id", "source", "occurred_on", "category", "merchant", "purpose", "cents",
	"receipt_key", "linked_grant_id", "grant_item_id", "dues_member_id", "reimbursement_id", "grant_id", "transfer_id", "event_id", "pay_method", "note", "proof", "recorded_at", "recorded_by", "write_id",
	"charge_line_id"];

// eslint-disable-next-line no-unused-vars
const nonNeg = (v) => (Number.isSafeInteger(v) && v >= 0 && v <= 100_000_000 ? v : undefined);

/** Nothing dated on or after a book's end (the next semester carried on from it) goes in it. Params: book, date. */
const IN_BOOK = "NOT EXISTS (SELECT 1 FROM books WHERE book_id = ? AND ends_on IS NOT NULL AND ends_on <= ?)";
/** Nothing dated in a closed month (month_locks) is added, fixed or voided. Params: book, date. */
const UNLOCKED = "NOT EXISTS (SELECT 1 FROM month_locks WHERE book_id = ? AND month = substr(?, 1, 7))";

/** Adds an entry if `cond` holds (and the clientId is new); logs it and bumps the revision. */
function addEntry(w, e, cond = "1", condParams = []) {
	const row = { book_id: w.book, recorded_at: w.at, recorded_by: w.by, write_id: w.id, merchant: null, purpose: null, receipt_key: null,
		linked_grant_id: null, grant_item_id: null, dues_member_id: null, reimbursement_id: null, grant_id: null, transfer_id: null, event_id: null, pay_method: null, note: null, proof: "receipt",
		charge_line_id: null, ...e };
	w.rows?.set(row.client_id, row);
	// This very row, not just any row of the batch with that client id.
	const did = `EXISTS (SELECT 1 FROM entries WHERE client_id = ? AND write_id = ? AND account_id = ? AND cents = ?
		AND dues_member_id IS ? AND reimbursement_id IS ? AND charge_line_id IS ?)`;
	return [
		S(`INSERT INTO entries (${ENTRY_COLS.join(", ")}) SELECT ${ENTRY_COLS.map(() => "?").join(", ")}
			WHERE EXISTS (SELECT 1 FROM money_accounts WHERE account_id = ? AND book_id = ? AND opening_on <= ?) AND ${cond} AND ${UNLOCKED} AND ${IN_BOOK}
			ON CONFLICT (client_id) DO NOTHING`,
		...ENTRY_COLS.map((c) => row[c]), row.account_id, w.book, row.occurred_on, ...condParams, w.book, row.occurred_on, w.book, row.occurred_on),
		...logged(w, did, [row.client_id, w.id, row.account_id, row.cents, row.dues_member_id, row.reimbursement_id, row.charge_line_id], {
			table: "entries", key: row.client_id, action: "insert", bump: true,
			after: { account_id: row.account_id, source: row.source, occurred_on: row.occurred_on, category: row.category,
				merchant: row.merchant, purpose: row.purpose, cents: row.cents },
		}),
	];
}

/** Settles the open "송금했어요" on a line as confirmed, only where this batch booked the payment `clientId` on that very line. */
function closeReport(w, key, lineId, clientId) {
	return S(`UPDATE pay_reports SET state = 'confirmed', closed_at = ?, closed_by = ?, write_id = ? WHERE ${key} = ? AND state = 'open'
		AND EXISTS (SELECT 1 FROM entries WHERE client_id = ? AND write_id = ? AND ${key} = ? AND voided_at IS NULL AND cents > 0)`,
	w.at, w.by, w.id, lineId, clientId, w.id, lineId);
}

/** Why a payment dated `date` into `account` can't go in this book at all, or null. */
async function dateRefusal(db, w, account, date) {
	const a = await one(db, "SELECT opening_on FROM money_accounts WHERE account_id = ? AND book_id = ?", account, w.book);
	if (!a) return "no_account";
	if (a.opening_on > date) return "before_start";
	if (await one(db, "SELECT 1 AS x FROM books WHERE book_id = ? AND ends_on IS NOT NULL AND ends_on <= ?", w.book, date)) return "after_end";
	if (await one(db, "SELECT 1 AS x FROM month_locks WHERE book_id = ? AND month = substr(?, 1, 7)", w.book, date)) return "month_locked";
	return null;
}
/** No entry outside this batch holds any of these client ids, voided ones included: a group goes in whole. Params: ids (JSON), write id. */
const FRESH_IDS = "NOT EXISTS (SELECT 1 FROM json_each(?) k JOIN entries x ON x.client_id = k.value WHERE x.write_id IS NOT ?)";

/**
 * The page's list of payments to book: [{ <idKey>, clientId, seenCents }], 1..120, each line and each client id once.
 * seenCents is the amount the treasurer's screen showed: only that is booked.
 */
function payList(raw, idKey) {
	const items = Array.isArray(raw) && raw.length >= 1 && raw.length <= 120 ? raw : undefined;
	if (!items || items.some((m) => !id(m?.[idKey]) || !CLIENT_ID.test(m?.clientId ?? "") || !cents(m?.seenCents))) return undefined;
	if (new Set(items.map((m) => m[idKey])).size !== items.length || new Set(items.map((m) => m.clientId)).size !== items.length) return undefined;
	return items;
}

/** Voids the live entries `where` picks; logs and bumps only if any was voided. */
function voidEntries(w, where, whereParams, reason, key) {
	const did = "EXISTS (SELECT 1 FROM entries WHERE void_write_id = ?)";
	return [
		S(`UPDATE entries SET voided_at = ?, voided_by = ?, void_reason = ?, void_write_id = ?
			WHERE book_id = ? AND voided_at IS NULL AND (${where})
				AND NOT EXISTS (SELECT 1 FROM month_locks l WHERE l.book_id = entries.book_id AND l.month = substr(entries.occurred_on, 1, 7))`,
			w.at, w.by, reason, w.id, w.book, ...whereParams),
		...logged(w, did, [w.id], { table: "entries", key, action: "void", reason, bump: true }),
	];
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

async function all(db, sql, ...args) {
	return (await db.prepare(sql).bind(...args).all()).results;
}
async function one(db, sql, ...args) {
	return db.prepare(sql).bind(...args).first();
}

/** The whole book with every total worked out from the live entries. */
export async function readBook(db, book) {
	const b = await one(db, "SELECT * FROM books WHERE book_id = ?", book);
	if (!b) return null;
	const [accounts, entries, members, grants, requests, checks, changes, events, budgets, items, refundItems, locks] = await Promise.all([
		all(db, "SELECT account_id, name, kind, opening_cents, opening_on FROM money_accounts WHERE book_id = ? ORDER BY sort_order, account_id", book),
		all(db, `SELECT entry_id, client_id, account_id, source, occurred_on, category, merchant, purpose, cents, receipt_key,
			linked_grant_id, grant_item_id, dues_member_id, reimbursement_id, grant_id, transfer_id, event_id, pay_method, note, proof, recorded_at, recorded_by, voided_at, voided_by, void_reason,
			charge_line_id FROM entries WHERE book_id = ? ORDER BY occurred_on, entry_id`, book),
		all(db, "SELECT member_id, name, player_id, member_ref, cents, waived FROM dues_members WHERE book_id = ? ORDER BY sort_order, member_id", book),
		all(db, "SELECT grant_id, label, carried_from, cancelled_at FROM grants WHERE book_id = ? ORDER BY grant_id", book),
		all(db, `SELECT req_id, requester_email, requester_name, purchase_date, merchant, purpose, category, cents, receipt_key, grant_id, grant_item_id, event_id,
			status, decided_by, decided_at, decision_note, created_at, carried_from, carried_to, write_id AS version FROM reimbursements WHERE book_id = ? ORDER BY req_id`, book),
		all(db, `SELECT check_id, account_id, as_of, checked_on, kind, actual_cents, actual_in, actual_out, ledger_cents, ledger_in, ledger_out,
			matched, difference_cents, explained_cents, next_check, resolved_at, resolved_by, resolve_note, note, statement_kept, by, at FROM checks WHERE book_id = ? ORDER BY check_id`, book),
		all(db, `SELECT c.at, c.by, p.name AS by_name, p.role AS by_role, c.table_name, c.row_key, c.action, c.before_json, c.after_json, c.reason
			FROM changes c LEFT JOIN people p ON p.email = c.by WHERE c.book_id = ? ORDER BY c.change_id DESC LIMIT 300`, book),
		all(db, "SELECT event_id, name, event_date, cancelled_at FROM events WHERE book_id = ? ORDER BY COALESCE(event_date, '9999'), event_id", book),
		all(db, "SELECT direction, category, cents FROM budgets WHERE book_id = ?", book),
		all(db, `SELECT item_id, grant_id, name, requested_cents, decision, approved_cents, refund_requested_on, refund_closed_at, refund_close_reason,
			carried_from, carried_bought_cents, carried_to FROM grant_items WHERE book_id = ? ORDER BY grant_id, sort_order, item_id`, book),
		all(db, "SELECT r.entry_id, r.item_id, r.cents FROM refund_items r JOIN entries e ON e.entry_id = r.entry_id WHERE e.book_id = ?", book),
		all(db, "SELECT month, locked_at, locked_by FROM month_locks WHERE book_id = ? ORDER BY month", book),
	]);
	const [marks, gaps] = await Promise.all([
		all(db, "SELECT entry_id, account_id, occurred_on, cents, state, reason, next_check, marked_by, marked_at FROM check_marks WHERE book_id = ?", book),
		all(db, "SELECT gap_id, account_id, occurred_on, cents, memo, created_by, created_at, resolved_entry, removed_at, remove_reason FROM check_gaps WHERE book_id = ? ORDER BY occurred_on, gap_id", book),
	]);
	const lines = { marks, gaps };
	const [charges, chargeLines, reports] = await Promise.all([
		all(db, `SELECT charge_id, client_id, title, due_on, pay_note, category, event_id, created_at, created_by, cancelled_at, cancelled_by, cancel_reason
			FROM charges WHERE book_id = ? ORDER BY charge_id DESC`, book),
		all(db, `SELECT l.line_id, l.charge_id, l.name, l.member_ref, l.player_id, l.cents, l.waived FROM charge_lines l JOIN charges c ON c.charge_id = l.charge_id
			WHERE c.book_id = ? ORDER BY l.charge_id, l.sort_order, l.line_id`, book),
		all(db, `SELECT report_id, dues_member_id, charge_line_id, cents, pay_method, reported_at, state, closed_at, closed_by, reason
			FROM pay_reports WHERE book_id = ? ORDER BY report_id DESC`, book),
	]);
	const drafts = await all(db, `SELECT draft_id, batch, source_file, receipt_key, occurred_on, direction, cents, account_id, merchant, purpose, category, pay_method, note, flags, sources, proof,
		status, entry_id, drop_reason, created_by, created_at, decided_by, decided_at FROM drafts WHERE book_id = ? ORDER BY status = 'pending' DESC, occurred_on, draft_id`, book);
	const data = summarize(b, accounts, entries, members, grants, requests, checks, events, budgets, items, refundItems, lines, { charges, chargeLines, reports });
	// Every month with an entry, this one, and any closed month: what still stands in the way of closing it.
	const months = [...new Set([...entries.map((e) => e.occurred_on.slice(0, 7)), new Date().toISOString().slice(0, 7), ...locks.map((l) => l.month),
		...checks.map((c) => c.as_of.slice(0, 7))])].sort().reverse();
	const close = months.map((month) => ({ month, locked: locks.find((l) => l.month === month) ?? null, problems: closeProblems(accounts, entries, checks, month, lines) }));
	return { ...data, changes, locks, close, marks: marks.map((m) => ({ ...m, valid: markValid(m, entries) })), gaps, drafts,
		todo: { ...data.todo, drafts_pending: drafts.filter((d) => d.status === "pending").length } };
}

// --- month-end checks -------------------------------------------------------------
// The ledger side of a check, from entries dated up to as_of only (a later month's
// money never leaks in): the balance on that day, and the month's money in and out.
export function ledgerAsOf(account, entries, asOf) {
	const mine = entries.filter((e) => !e.voided_at && e.account_id === account.account_id && e.occurred_on <= asOf);
	const start = `${asOf.slice(0, 7)}-01`;
	const month = mine.filter((e) => e.occurred_on >= start);
	return {
		ledger_cents: account.opening_cents + mine.reduce((s, e) => s + e.cents, 0),
		ledger_in: month.filter((e) => e.cents > 0).reduce((s, e) => s + e.cents, 0),
		ledger_out: -month.filter((e) => e.cents < 0).reduce((s, e) => s + e.cents, 0),
	};
}
/** A line mark still stands only while its entry is live and unchanged in amount, date and account. */
export function markValid(m, entries) {
	const e = entries.find((x) => x.entry_id === m.entry_id);
	return !!e && !e.voided_at && e.cents === m.cents && e.occurred_on === m.occurred_on && e.account_id === m.account_id;
}
/** The statement side of a held account for month start .. asOf: entries marked as found, plus open gaps. */
export function statementAsOf(account, entries, asOf, lines = { marks: [], gaps: [] }) {
	const start = `${asOf.slice(0, 7)}-01`, inside = (d) => d >= start && d <= asOf;
	const found = lines.marks.filter((m) => m.account_id === account.account_id && inside(m.occurred_on) && markValid(m, entries)).map((m) => m.cents);
	const missing = lines.gaps.filter((g) => g.account_id === account.account_id && inside(g.occurred_on) && !g.resolved_entry && !g.removed_at).map((g) => g.cents);
	const all = [...found, ...missing];
	return { actual_in: all.filter((c) => c > 0).reduce((s, c) => s + c, 0), actual_out: -all.filter((c) => c < 0).reduce((s, c) => s + c, 0) };
}
/** A check no longer matches the ledger it was made against: an entry on or before its date (or the opening) changed. */
export function isStale(check, account, entries) {
	const now = ledgerAsOf(account, entries, check.as_of);
	return now.ledger_cents !== check.ledger_cents || now.ledger_in !== check.ledger_in || now.ledger_out !== check.ledger_out;
}
/** Explained (bank): matched, or the whole difference with its direction, a note and when to look again. */
const explained = (c) => !!c.matched || (!!c.note && c.explained_cents === c.difference_cents && !!c.next_check);
export const monthEnd = (m) => { const [y, mo] = m.split("-").map(Number); return `${m}-${String(new Date(Date.UTC(y, mo, 0)).getUTCDate()).padStart(2, "0")}`; };
const dayBefore = (d) => new Date(Date.parse(`${d}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
/**
 * A held account's lines still open for `month`: its entries that month not found on the statement nor
 * deferred with a reason; earlier deferred ones due by the month's end; statement lines missing from the
 * ledger still open. A month closes only with none left, so no total can come out right by chance.
 */
export function heldOpen(account, entries, month, lines) {
	const start = `${month}-01`, end = monthEnd(month);
	const markOf = new Map(lines.marks.map((m) => [m.entry_id, m]));
	const handled = (e) => { const m = markOf.get(e.entry_id); return !!m && markValid(m, entries) && (m.state !== "deferred" || (!!m.reason && !!m.next_check)); };
	const mine = entries.filter((e) => !e.voided_at && e.account_id === account.account_id);
	return {
		unchecked: mine.filter((e) => e.occurred_on >= start && e.occurred_on <= end && !handled(e)).map((e) => e.entry_id),
		due: mine.filter((e) => e.occurred_on < start && markOf.get(e.entry_id)?.state === "deferred" && markValid(markOf.get(e.entry_id), entries)
			&& (markOf.get(e.entry_id).next_check ?? "") <= end).map((e) => e.entry_id),
		gaps: lines.gaps.filter((g) => g.account_id === account.account_id && g.occurred_on >= start && g.occurred_on <= end && !g.resolved_entry && !g.removed_at).map((g) => g.gap_id),
	};
}
/** For each account, what is missing before `month` can be closed (empty list = ready). Needs a check as of the month's last day. */
export function closeProblems(accounts, entries, checks, month, lines) {
	const end = monthEnd(month), prevEnd = dayBefore(`${month}-01`);
	return accounts.flatMap((a) => {
		const mine = checks.filter((c) => c.account_id === a.account_id && c.as_of.slice(0, 7) === month);
		const last = [...mine].reverse().find((c) => c.as_of === end);
		let problem;
		if (!mine.length) problem = "no_check";
		else if (!last) problem = "not_month_end";
		else if (a.kind === "bank") {
			const prev = [...checks].reverse().find((c) => c.account_id === a.account_id && c.as_of === prevEnd);
			problem = isStale(last, a, entries) ? "stale" : !explained(last) ? "difference"
				: prev && !prev.matched && !prev.resolved_at ? "carried" : !last.statement_kept ? "statement" : null;
		} else {
			const open = heldOpen(a, entries, month, lines);
			problem = isStale(last, a, entries) ? "stale" : open.unchecked.length || open.due.length || open.gaps.length ? "lines" : !last.statement_kept ? "statement" : null;
		}
		return problem ? [{ account_id: a.account_id, problem }] : [];
	});
}
// The same rule in SQL, for the month/lock write itself. Params: book, month end, month end.
const VALID_MARK = "m.entry_id = e.entry_id AND m.cents = e.cents AND m.occurred_on = e.occurred_on AND m.account_id = e.account_id";
const ALL_CHECKED = `NOT EXISTS (SELECT 1 FROM money_accounts a WHERE a.book_id = ? AND NOT EXISTS (
	SELECT 1 FROM checks c WHERE c.account_id = a.account_id AND c.as_of = ? AND c.statement_kept = 1
		AND NOT EXISTS (SELECT 1 FROM checks c2 WHERE c2.account_id = c.account_id AND c2.as_of = c.as_of AND c2.check_id > c.check_id)
		AND c.ledger_cents = a.opening_cents + COALESCE((SELECT SUM(e.cents) FROM entries e WHERE e.account_id = a.account_id AND e.voided_at IS NULL AND e.occurred_on <= c.as_of), 0)
			AND c.ledger_in = COALESCE((SELECT SUM(e.cents) FROM entries e WHERE e.account_id = a.account_id AND e.voided_at IS NULL AND e.cents > 0
				AND e.occurred_on BETWEEN substr(c.as_of, 1, 7) || '-01' AND c.as_of), 0)
			AND c.ledger_out = COALESCE((SELECT -SUM(e.cents) FROM entries e WHERE e.account_id = a.account_id AND e.voided_at IS NULL AND e.cents < 0
				AND e.occurred_on BETWEEN substr(c.as_of, 1, 7) || '-01' AND c.as_of), 0)
		AND ((a.kind = 'bank'
			AND (c.matched = 1 OR (c.note IS NOT NULL AND c.explained_cents = c.difference_cents AND c.next_check IS NOT NULL))
			AND NOT EXISTS (SELECT 1 FROM checks p WHERE p.account_id = a.account_id AND p.as_of = date(substr(c.as_of, 1, 7) || '-01', '-1 day')
				AND NOT EXISTS (SELECT 1 FROM checks p2 WHERE p2.account_id = p.account_id AND p2.as_of = p.as_of AND p2.check_id > p.check_id)
				AND p.matched = 0 AND p.resolved_at IS NULL))
		OR (a.kind = 'held'
			AND NOT EXISTS (SELECT 1 FROM entries e WHERE e.account_id = a.account_id AND e.voided_at IS NULL
				AND e.occurred_on BETWEEN substr(c.as_of, 1, 7) || '-01' AND c.as_of
				AND NOT EXISTS (SELECT 1 FROM check_marks m WHERE ${VALID_MARK} AND (m.state = 'found' OR (m.reason IS NOT NULL AND m.next_check IS NOT NULL))))
			AND NOT EXISTS (SELECT 1 FROM entries e JOIN check_marks m ON ${VALID_MARK} WHERE e.account_id = a.account_id AND e.voided_at IS NULL
				AND e.occurred_on < substr(c.as_of, 1, 7) || '-01' AND m.state = 'deferred' AND m.next_check <= c.as_of)
			AND NOT EXISTS (SELECT 1 FROM check_gaps g WHERE g.account_id = a.account_id AND g.resolved_entry IS NULL AND g.removed_at IS NULL
				AND g.occurred_on BETWEEN substr(c.as_of, 1, 7) || '-01' AND c.as_of)))))`;

/** Every number on the screens, from the live entries only. Exported for tests. */
export function summarize(b, accounts, entries, members, grants, requests, checks, events = [], budgets = [], items = [], refundItems = [], lines = { marks: [], gaps: [] },
	{ charges = [], chargeLines = [], reports = [] } = {}) {
	const live = entries.filter((e) => !e.voided_at);
	const sum = (rows) => rows.reduce((s, e) => s + e.cents, 0);
	const notTransfer = live.filter((e) => e.source !== "transfer");
	const byCategory = (rows) => Object.entries(rows.reduce((m, e) => ({ ...m, [e.category]: (m[e.category] ?? 0) + Math.abs(e.cents) }), {}))
		.map(([category, total]) => ({ category, cents: total }));
	const accountRows = accounts.map((a) => {
		const mine = live.filter((e) => e.account_id === a.account_id);
		const mineChecks = checks.filter((c) => c.account_id === a.account_id).map((c) => ({ ...c, matched: c.matched === 1, statement_kept: c.statement_kept === 1,
			stale: isStale(c, a, entries), explained: explained(c) }));
		return { ...a, balance_cents: a.opening_cents + sum(mine), checks: mineChecks, last_check: mineChecks.at(-1) ?? null };
	});
	const paidBy = new Map(live.filter((e) => e.dues_member_id != null).map((e) => [e.dues_member_id, e]));
	// A member's "송금했어요" still waiting for the treasurer: never money, only a note on the line.
	const openReports = reports.filter((r) => r.state === "open");
	const reportOn = (key, v) => openReports.find((r) => r[key] === v) ?? null;
	const dues = members.map((m) => {
		const e = paidBy.get(m.member_id);
		return { ...m, waived: m.waived === 1, status: e ? "paid" : m.waived ? "waived" : "unpaid", paid_on: e?.occurred_on ?? null, entry_id: e?.entry_id ?? null,
			report: e ? null : reportOn("dues_member_id", m.member_id) };
	});
	// Club charges: each line paid by one live income entry, less any refunds on it.
	const chargePay = new Map(live.filter((e) => e.charge_line_id != null && e.cents > 0).map((e) => [e.charge_line_id, e]));
	const chargeRows = charges.map((c) => {
		const mine = chargeLines.filter((l) => l.charge_id === c.charge_id).map((l) => {
			const pay = chargePay.get(l.line_id) ?? null;
			const refunded = -sum(live.filter((e) => e.charge_line_id === l.line_id && e.cents < 0));
			const status = pay ? (refunded >= pay.cents ? "refunded" : "paid") : l.waived ? "waived" : c.cancelled_at ? "cancelled" : "unpaid";
			return { ...l, waived: l.waived === 1, status, paid_on: pay?.occurred_on ?? null, entry_id: pay?.entry_id ?? null, paid_cents: pay?.cents ?? 0,
				pay_method: pay?.pay_method ?? null, refunded_cents: refunded, report: pay ? null : reportOn("charge_line_id", l.line_id),
				has_history: entries.some((e) => e.charge_line_id === l.line_id) || reports.some((r) => r.charge_line_id === l.line_id) };
		});
		const owed = mine.filter((l) => ["unpaid", "paid", "refunded"].includes(l.status));
		return { ...c, lines: mine, total_cents: owed.reduce((s, l) => s + l.cents, 0),
			received_cents: mine.reduce((s, l) => s + l.paid_cents - l.refunded_cents, 0),
			counts: Object.fromEntries(["unpaid", "paid", "refunded", "waived", "cancelled"].map((k) => [k, mine.filter((l) => l.status === k).length])) };
	});
	const lineOf = new Map(chargeRows.flatMap((c) => c.lines.map((l) => [l.line_id, { ...l, title: c.title }])));
	const reportRows = reports.map((r) => {
		const line = r.dues_member_id != null ? members.find((m) => m.member_id === r.dues_member_id) : lineOf.get(r.charge_line_id);
		return { ...r, name: line?.name ?? "", title: r.dues_member_id != null ? "회비" : line?.title ?? "", line_cents: line?.cents ?? null };
	});
	const payoutOf = new Map(live.filter((e) => e.reimbursement_id != null).map((e) => [e.reimbursement_id, e]));
	const reqs = requests.map((r) => {
		const e = payoutOf.get(r.req_id);
		return { ...r, stage: e ? "paid" : r.status === "approved" ? "to_pay" : r.status, paid_on: e?.occurred_on ?? null, entry_id: e?.entry_id ?? null };
		// (status "carried": approved and unpaid when the semester ended, paid in the next book)
	});
	// SORF: each item's progress, then each application's totals.
	const liveIds = new Set(live.map((e) => e.entry_id));
	const refundsOf = (itemId) => refundItems.filter((r) => r.item_id === itemId && liveIds.has(r.entry_id))
		.map((r) => ({ ...live.find((e) => e.entry_id === r.entry_id), part_cents: r.cents }));
	const itemRows = items.map((it) => {
		const buys = live.filter((e) => e.grant_item_id === it.item_id);
		const pending = reqs.filter((r) => r.grant_item_id === it.item_id && ["review", "to_pay"].includes(r.stage));
		const refunds = refundsOf(it.item_id);
		const bought = -sum(buys) + (it.carried_bought_cents ?? 0);
		// Refunded only once what came back covers what it cost, or no more is coming (closed with a reason).
		const received = refunds.reduce((s, r) => s + r.part_cents, 0);
		const done = it.refund_closed_at || (bought > 0 && received >= bought);
		const stage = it.carried_to ? "carried" : it.decision === "denied" ? "denied" : it.decision === "pending" ? "requested"
			: done && (received > 0 || it.refund_closed_at) ? "refunded" : received > 0 ? "refund_partial"
			: it.refund_requested_on ? "refund_requested" : buys.length || it.carried_bought_cents > 0 ? "bought" : pending.length ? "buying" : "to_buy";
		return { ...it, bought_cents: bought, received_cents: received, refund_closed: !!it.refund_closed_at,
			shortfall_cents: it.refund_closed_at ? Math.max(bought - received, 0) : 0,
			bought_on: buys.map((e) => e.occurred_on).sort()[0] ?? null, purchases: buys.map((e) => e.entry_id),
			pending_requests: pending.length, refunded_on: refunds.map((e) => e.occurred_on).sort()[0] ?? null,
			has_history: entries.some((e) => e.grant_item_id === it.item_id) || requests.some((r) => r.grant_item_id === it.item_id)
				|| refundItems.some((r) => r.item_id === it.item_id), stage };
	});
	const grantRows = grants.map((g) => {
		const mine = itemRows.filter((it) => it.grant_id === g.grant_id);
		const received = sum(live.filter((e) => e.grant_id === g.grant_id));
		const spent = -sum(live.filter((e) => e.linked_grant_id === g.grant_id));
		const approvedItems = mine.filter((it) => it.decision === "approved");
		const history = entries.some((e) => e.grant_id === g.grant_id || e.linked_grant_id === g.grant_id)
			|| requests.some((r) => r.grant_id === g.grant_id) || mine.some((it) => it.has_history);
		// Each refund received, with what the items it covers cost us; a difference is worth a look.
		const refunds = entries.filter((e) => e.grant_id === g.grant_id).map((e) => {
			const parts = refundItems.filter((r) => r.entry_id === e.entry_id).map((r) => ({ ...r, item: mine.find((it) => it.item_id === r.item_id) })).filter((r) => r.item);
			return { entry_id: e.entry_id, parts: parts.map((r) => ({ item_id: r.item_id, name: r.item.name, cents: r.cents, bought_cents: r.item.bought_cents })) };
		});
		return { ...g, items: mine, refunds, received_cents: received, linked_spending_cents: spent, has_history: history,
			requested_cents: mine.reduce((s, it) => s + it.requested_cents, 0),
			approved_cents: approvedItems.reduce((s, it) => s + (it.approved_cents ?? 0), 0),
			bought_cents: mine.reduce((s, it) => s + it.bought_cents, 0),
			// paid out of club money for an approved item, not refunded yet
			refund_waiting_cents: approvedItems.filter((it) => !it.refund_closed && !it.carried_to).reduce((s, it) => s + Math.max(it.bought_cents - it.received_cents, 0), 0),
			counts: Object.fromEntries(["requested", "denied", "to_buy", "buying", "bought", "refund_requested", "refund_partial", "refunded"].map((k) => [k, mine.filter((it) => it.stage === k).length])),
			stage: g.cancelled_at ? "cancelled" : !mine.length ? "empty" : mine.every((it) => ["denied", "refunded"].includes(it.stage)) ? "done" : "open" };
	});
	const toPay = reqs.filter((r) => r.stage === "to_pay");
	const eventRows = events.map((ev) => {
		const mine = live.filter((e) => e.event_id === ev.event_id && e.source !== "transfer");
		const inc = sum(mine.filter((e) => e.cents > 0)), out = -sum(mine.filter((e) => e.cents < 0));
		return { ...ev, income_cents: inc, expense_cents: out, net_cents: inc - out,
			waiting_cents: toPay.filter((r) => r.event_id === ev.event_id).reduce((s, r) => s + r.cents, 0),
			has_history: entries.some((e) => e.event_id === ev.event_id) || requests.some((r) => r.event_id === ev.event_id) };
	});
	// Plan vs what really moved, per category. A category with spending but no plan still shows.
	const actual = (dir, cat) => Math.abs(sum(notTransfer.filter((e) => e.category === cat && (dir === "income" ? e.cents > 0 : e.cents < 0))));
	const budgetRows = ["income", "expense"].flatMap((dir) => {
		const cats = new Set([...budgets.filter((x) => x.direction === dir).map((x) => x.category),
			...notTransfer.filter((e) => (dir === "income" ? e.cents > 0 : e.cents < 0)).map((e) => e.category)]);
		return [...cats].map((cat) => {
			const plan = budgets.find((x) => x.direction === dir && x.category === cat)?.cents ?? null;
			const real = actual(dir, cat);
			return { direction: dir, category: cat, budget_cents: plan, actual_cents: real, left_cents: plan == null ? null : plan - real };
		});
	});
	const opening = accounts.reduce((s, a) => s + a.opening_cents, 0);
	const income = sum(notTransfer.filter((e) => e.cents > 0));
	const expense = -sum(notTransfer.filter((e) => e.cents < 0));
	return {
		book: { book_id: b.book_id, default_dues_cents: b.default_dues_cents, revision: b.revision, ends_on: b.ends_on ?? null, carried_from: b.carried_from ?? null },
		accounts: accountRows, entries, dues, charges: chargeRows, reports: reportRows, grants: grantRows, requests: reqs, checks, events: eventRows, budgets: budgetRows,
		totals: {
			opening_cents: opening, income_cents: income, expense_cents: expense,
			balance_cents: opening + income - expense,
			to_pay_cents: toPay.reduce((s, r) => s + r.cents, 0),
			income_by_category: byCategory(notTransfer.filter((e) => e.cents > 0)),
			expense_by_category: byCategory(notTransfer.filter((e) => e.cents < 0)),
		},
		todo: {
			dues_unpaid: dues.filter((d) => d.status === "unpaid").length,
			charges_unpaid: chargeRows.reduce((s, c) => s + c.counts.unpaid, 0),
			reports_open: openReports.length,
			requests_to_review: reqs.filter((r) => r.stage === "review").length,
			requests_to_pay: toPay.length,
			grants_waiting: itemRows.filter((it) => ["requested", "to_buy", "bought", "refund_requested", "refund_partial"].includes(it.stage)).length,
		},
	};
}

// ---------------------------------------------------------------------------
// Actions (POST). Each returns statements plus how to read back the outcome.
// ---------------------------------------------------------------------------

/** Book an existing receipt only if it is one this person may attach. */
async function receiptOk(db, me, key) {
	if (key == null) return true;
	if (typeof key !== "string" || !/^r\/[0-9a-f-]{36}$/.test(key)) return false;
	const r = await one(db, "SELECT uploaded_by FROM receipts WHERE receipt_key = ?", key);
	return !!r && (FULL.has(me.role) || r.uploaded_by === me.email);
}

/** Condition that a linked SORF line and event (if any) are live ones of this book. */
function links(w, grant, event) {
	const parts = [], params = [];
	if (grant != null) { parts.push("EXISTS (SELECT 1 FROM grants WHERE grant_id = ? AND book_id = ? AND cancelled_at IS NULL)"); params.push(grant, w.book); }
	if (event != null) { parts.push("EXISTS (SELECT 1 FROM events WHERE event_id = ? AND book_id = ? AND cancelled_at IS NULL)"); params.push(event, w.book); }
	return [parts.length ? parts.join(" AND ") : "1", params];
}

const ACTIONS = {
	// --- book and accounts ---------------------------------------------------
	async "book/create"(db, me, body, w) {
		if (body.carryFrom != null) return carryOn(db, me, body, w);
		const book = BOOK_ID.test(body.book ?? "") ? body.book : undefined;
		const dues = cents(body.defaultDues);
		const accounts = Array.isArray(body.accounts) && body.accounts.length >= 1 && body.accounts.length <= 5
			? body.accounts.map((a) => ({ name: text(a?.name, 40), opening: signedCents(a?.opening), kind: KIND(a?.kind), on: a?.openingOn ?? w.at.slice(0, 10) })) : undefined;
		if (bad(book, dues, accounts) || accounts.some((a) => bad(a.name, a.opening, a.kind) || !isDate(a.on)) || new Set(accounts.map((a) => a.name)).size !== accounts.length) return { error: "bad_book" };
		if (await one(db, "SELECT 1 AS x FROM books WHERE book_id = ?", book)) return { status: "exists", code: 409 };
		w.book = book;
		return {
			statements: [
				S("INSERT INTO books (book_id, default_dues_cents, created_at, created_by) VALUES (?, ?, ?, ?)", book, dues, w.at, w.by),
				...accounts.map((a, i) => S("INSERT INTO money_accounts (book_id, name, kind, opening_cents, opening_on, sort_order, write_id) VALUES (?, ?, ?, ?, ?, ?, ?)", book, a.name, a.kind, a.opening, a.on, i, w.id)),
				S(`INSERT INTO changes (book_id, at, by, table_name, row_key, action, after_json, write_id) VALUES (?, ?, ?, 'books', ?, 'insert', ?, ?)`,
					book, w.at, w.by, book, json({ default_dues_cents: dues, accounts }), w.id),
			],
			result: { status: "saved" },
		};
	},
	async "book/settings"(db, me, body, w) {
		const dues = cents(body.defaultDues);
		if (bad(dues)) return { error: "bad_settings" };
		const did = "EXISTS (SELECT 1 FROM books WHERE book_id = ? AND default_dues_cents = ?)";
		const before = await one(db, "SELECT default_dues_cents FROM books WHERE book_id = ?", w.book);
		return {
			statements: [
				...(before.default_dues_cents === dues ? [] : logged(w, did, [w.book, before.default_dues_cents], {
					table: "books", key: w.book, action: "update", before: { default_dues_cents: before.default_dues_cents }, after: { default_dues_cents: dues },
				})),
				S("UPDATE books SET default_dues_cents = ? WHERE book_id = ?", dues, w.book),
			],
			result: { status: "saved" },
		};
	},
	async "account/add"(db, me, body, w) {
		const name = text(body.name, 40), opening = signedCents(body.opening), kind = KIND(body.kind), on = body.openingOn ?? w.at.slice(0, 10);
		if (bad(name, opening, kind) || !isDate(on)) return { error: "bad_account" };
		if (await one(db, "SELECT 1 AS x FROM money_accounts WHERE book_id = ? AND name = ?", w.book, name)) return { status: "exists", code: 409 };
		const did = "EXISTS (SELECT 1 FROM money_accounts WHERE book_id = ? AND write_id = ?)";
		return {
			statements: [
				S(`INSERT INTO money_accounts (book_id, name, kind, opening_cents, opening_on, sort_order, write_id)
					SELECT ?, ?, ?, ?, ?, COALESCE((SELECT MAX(sort_order) FROM money_accounts WHERE book_id = ?), -1) + 1, ?`, w.book, name, kind, opening, on, w.book, w.id),
				...logged(w, did, [w.book, w.id], { table: "money_accounts", key: name, action: "insert", after: { name, kind, opening_cents: opening, opening_on: on }, bump: true }),
			],
			result: { status: "saved" },
		};
	},
	async "account/opening"(db, me, body, w) {
		const account = id(body.accountId), opening = signedCents(body.opening), seen = signedCents(body.seen);
		const reason = text(body.reason, 200);
		if (bad(account, opening, seen, reason) || (body.openingOn != null && !isDate(body.openingOn))) return { error: "bad_opening" };
		const cur = await one(db, "SELECT opening_on FROM money_accounts WHERE account_id = ? AND book_id = ?", account, w.book);
		if (!cur) return { error: "no_account", code: 404 };
		const on = body.openingOn ?? cur.opening_on;
		const did = "EXISTS (SELECT 1 FROM money_accounts WHERE account_id = ? AND write_id = ?)";
		return {
			statements: [
				// The opening balance runs through every month: while any month is closed it stays as it is
				// (the president opens those months first, with a reason, then fixes it and they are checked again).
				// A later start date can't leave entries before it (they would be counted twice).
				S(`UPDATE money_accounts SET opening_cents = ?, opening_on = ?, write_id = ? WHERE account_id = ? AND book_id = ? AND opening_cents = ?
					AND (opening_cents <> ? OR opening_on <> ?)
					AND NOT EXISTS (SELECT 1 FROM month_locks WHERE book_id = ?)
					AND NOT EXISTS (SELECT 1 FROM entries WHERE account_id = ? AND voided_at IS NULL AND occurred_on < ?)`,
					opening, on, w.id, account, w.book, seen, opening, on, w.book, account, on),
				...logged(w, did, [account, w.id], { table: "money_accounts", key: account, action: "update", before: { opening_cents: seen, opening_on: cur.opening_on },
					after: { opening_cents: opening, opening_on: on }, reason, bump: true }),
			],
			check: async () => ((await one(db, "SELECT write_id FROM money_accounts WHERE account_id = ?", account))?.write_id === w.id ? "saved"
				: (await one(db, "SELECT 1 AS x FROM month_locks WHERE book_id = ?", w.book)) ? "month_locked"
				: (await one(db, "SELECT 1 AS x FROM entries WHERE account_id = ? AND voided_at IS NULL AND occurred_on < ?", account, on)) ? "before_start" : "changed_elsewhere"),
		};
	},
	async check(db, me, body, w) {
		// One account against its statement as of a date. Both sides are worked out here from entries up to that date:
		// a bank account's balance is typed; a held account's statement side comes from its line marks and gaps.
		const account = id(body.accountId), note = text(body.note, 200, false);
		const a = account && await one(db, "SELECT account_id, kind FROM money_accounts WHERE account_id = ? AND book_id = ?", account, w.book);
		if (account && !a) return { error: "no_account", code: 404 };
		const bank = a?.kind === "bank";
		const actual = bank ? signedCents(body.actual) : null;
		const expl = body.explained == null ? null : signedCents(body.explained);
		const next = body.nextCheck == null ? null : isDate(body.nextCheck) ? body.nextCheck : undefined;
		if (bad(account, note, expl, next, ...(bank ? [actual] : [])) || !isDate(body.asOf) || typeof body.statementKept !== "boolean") return { error: "bad_check" };
		const start = `${body.asOf.slice(0, 7)}-01`;
		const L = (cond) => `COALESCE((SELECT SUM(cents) FROM entries WHERE account_id = ? AND voided_at IS NULL AND ${cond}), 0)`;
		const marks = (sign) => `COALESCE((SELECT SUM(m.cents) FROM check_marks m JOIN entries e ON e.entry_id = m.entry_id AND e.voided_at IS NULL
			AND e.cents = m.cents AND e.occurred_on = m.occurred_on AND e.account_id = m.account_id
			WHERE m.account_id = ? AND m.cents ${sign} 0 AND m.occurred_on BETWEEN ? AND ?), 0)
			+ COALESCE((SELECT SUM(cents) FROM check_gaps WHERE account_id = ? AND cents ${sign} 0 AND resolved_entry IS NULL AND removed_at IS NULL AND occurred_on BETWEEN ? AND ?), 0)`;
		const mp = [account, start, body.asOf, account, start, body.asOf];
		return {
			statements: [S(`INSERT INTO checks (book_id, account_id, as_of, checked_on, kind, actual_cents, actual_in, actual_out, ledger_cents, ledger_in, ledger_out,
					matched, difference_cents, explained_cents, next_check, note, statement_kept, by, at)
				SELECT ?, ?, ?, ?, ?, x.ac, x.ai, x.ao, x.lc, x.li, x.lo,
					CASE WHEN ? = 'bank' THEN x.ac = x.lc ELSE x.ai = x.li AND x.ao = x.lo END,
					CASE WHEN ? = 'bank' THEN x.ac - x.lc ELSE abs(x.ai - x.li) + abs(x.ao - x.lo) END,
					?, ?, ?, ?, ?, ?
				FROM (SELECT a.opening_cents + ${L("occurred_on <= ?")} AS lc, ${L("cents > 0 AND occurred_on BETWEEN ? AND ?")} AS li,
					-${L("cents < 0 AND occurred_on BETWEEN ? AND ?")} AS lo,
					${bank ? "?" : "NULL"} AS ac, ${bank ? "NULL" : marks(">")} AS ai, ${bank ? "NULL" : `-(${marks("<")})`} AS ao
					FROM money_accounts a WHERE a.account_id = ?) x`,
				w.book, account, body.asOf, w.at.slice(0, 10), a.kind,
				a.kind, a.kind, expl, next, note, body.statementKept ? 1 : 0, w.by, w.at,
				account, body.asOf, account, start, body.asOf, account, start, body.asOf,
				...(bank ? [actual] : [...mp, ...mp]), account)],
			result: { status: "saved" },
		};
	},
	async count(db, me, body, w) {
		// End of semester: the treasurer types how much club money they actually hold in one account; it is
		// set against the ledger balance on that date. No statement is needed. A difference needs a note.
		const account = id(body.accountId), actual = signedCents(body.actual), note = text(body.note, 200, false);
		const a = account && await one(db, "SELECT account_id, kind FROM money_accounts WHERE account_id = ? AND book_id = ?", account, w.book);
		if (account && !a) return { error: "no_account", code: 404 };
		if (bad(account, actual, note) || !isDate(body.asOf)) return { error: "bad_check" };
		const ledger = await one(db, `SELECT a.opening_cents + COALESCE((SELECT SUM(cents) FROM entries WHERE account_id = a.account_id AND voided_at IS NULL AND occurred_on <= ?), 0) AS c
			FROM money_accounts a WHERE a.account_id = ?`, body.asOf, account);
		if (actual !== ledger.c && !note) return { status: "need_note" };
		const L = (cond) => `COALESCE((SELECT SUM(cents) FROM entries WHERE account_id = ? AND voided_at IS NULL AND ${cond}), 0)`;
		return {
			statements: [S(`INSERT INTO checks (book_id, account_id, as_of, checked_on, kind, actual_cents, ledger_cents, ledger_in, ledger_out,
					matched, difference_cents, note, statement_kept, by, at)
				SELECT ?, ?, ?, ?, ?, ?, x.lc, x.li, x.lo, ? = x.lc, ? - x.lc, ?, 0, ?, ?
				FROM (SELECT a.opening_cents + ${L("occurred_on <= ?")} AS lc, ${L("cents > 0 AND occurred_on <= ?")} AS li, -${L("cents < 0 AND occurred_on <= ?")} AS lo
					FROM money_accounts a WHERE a.account_id = ?) x`,
				w.book, account, body.asOf, w.at.slice(0, 10), a.kind, actual, actual, actual, note, w.by, w.at,
				account, body.asOf, account, body.asOf, account, body.asOf, account)],
			result: { status: "saved" },
		};
	},
	async "check/check-resolve"(db, me, body, w) {
		// A bank difference carried to the next month has cleared: say so (the original note stays).
		const check = id(body.checkId), note = text(body.note, 200);
		if (bad(check, note)) return { error: "bad_check" };
		return {
			statements: [S(`UPDATE checks SET resolved_at = ?, resolved_by = ?, resolve_note = ? WHERE check_id = ? AND book_id = ? AND matched = 0 AND resolved_at IS NULL`,
				w.at, w.by, note, check, w.book)],
			check: async () => ((await one(db, "SELECT resolved_at FROM checks WHERE check_id = ?", check))?.resolved_at === w.at ? "saved" : "unchanged"),
		};
	},
	async "check/mark"(db, me, body, w) {
		// A ledger entry found on the statement, or not on it yet (deferred: a timing difference, with why and
		// when to look again), or the mark taken back. The mark keeps the entry as it was.
		const entry = id(body.entryId), on = body.on !== false, state = body.state ?? "found";
		const reason = state === "deferred" ? text(body.reason, 200) : null, next = state === "deferred" ? (isDate(body.nextCheck) ? body.nextCheck : undefined) : null;
		if (bad(entry, reason, next) || !["found", "deferred"].includes(state)) return { error: "bad_mark" };
		// An earlier month's deferred line turning up later may be marked found even if that month is closed.
		const lockOk = `(${UNLOCKED.replace("?, 1, 7", "e.occurred_on, 1, 7").replace("book_id = ?", "book_id = e.book_id")}
			OR (? = 'found' AND EXISTS (SELECT 1 FROM check_marks x WHERE x.entry_id = e.entry_id AND x.state = 'deferred'
				AND x.cents = e.cents AND x.occurred_on = e.occurred_on AND x.account_id = e.account_id)))`;
		return {
			statements: [on
				? S(`INSERT INTO check_marks (entry_id, book_id, account_id, occurred_on, cents, state, reason, next_check, marked_by, marked_at)
					SELECT e.entry_id, e.book_id, e.account_id, e.occurred_on, e.cents, ?, ?, ?, ?, ? FROM entries e
					JOIN money_accounts a ON a.account_id = e.account_id AND a.kind = 'held'
					WHERE e.entry_id = ? AND e.book_id = ? AND e.voided_at IS NULL AND ${lockOk}
					ON CONFLICT (entry_id) DO UPDATE SET occurred_on = excluded.occurred_on, cents = excluded.cents, account_id = excluded.account_id,
						state = excluded.state, reason = excluded.reason, next_check = excluded.next_check,
						marked_by = excluded.marked_by, marked_at = excluded.marked_at`, state, reason, next, w.by, w.at, entry, w.book, state)
				: S(`DELETE FROM check_marks WHERE entry_id = ? AND book_id = ? AND NOT EXISTS (SELECT 1 FROM month_locks l WHERE l.book_id = check_marks.book_id
					AND l.month = substr(check_marks.occurred_on, 1, 7))`, entry, w.book)],
			result: { status: "saved" },
		};
	},
	async "check/gap"(db, me, body, w) {
		// A statement line with club money that isn't in the ledger. It counts on the statement side until it
		// is entered (resolved with that entry) or removed with a reason.
		const account = id(body.accountId), amount = signedCents(body.cents), memo = text(body.memo, 120);
		if (bad(account, amount, memo) || !amount || !isDate(body.occurredOn) || !CLIENT_ID.test(body.clientId ?? "")) return { error: "bad_gap" };
		return {
			statements: [S(`INSERT INTO check_gaps (book_id, account_id, client_id, occurred_on, cents, memo, created_by, created_at)
				SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM money_accounts WHERE account_id = ? AND book_id = ? AND kind = 'held') AND ${UNLOCKED}
				ON CONFLICT (client_id) DO NOTHING`, w.book, account, body.clientId, body.occurredOn, amount, memo, w.by, w.at, account, w.book, w.book, body.occurredOn)],
			result: { status: "saved" },
		};
	},
	async "check/gap-close"(db, me, body, w) {
		// Entered in the ledger (entryId: same account and amount) or removed with a reason.
		const gap = id(body.gapId), entry = body.entryId == null ? null : id(body.entryId), reason = entry ? null : text(body.reason, 200);
		if (bad(gap, entry, ...(entry ? [] : [reason]))) return { error: "bad_gap" };
		return {
			statements: [entry
				? S(`UPDATE check_gaps SET resolved_entry = ? WHERE gap_id = ? AND book_id = ? AND resolved_entry IS NULL AND removed_at IS NULL
					AND EXISTS (SELECT 1 FROM entries e WHERE e.entry_id = ? AND e.account_id = check_gaps.account_id AND e.cents = check_gaps.cents AND e.voided_at IS NULL)
					AND NOT EXISTS (SELECT 1 FROM check_gaps g2 WHERE g2.resolved_entry = ?)`, entry, gap, w.book, entry, entry)
				: S(`UPDATE check_gaps SET removed_at = ?, remove_reason = ? WHERE gap_id = ? AND book_id = ? AND resolved_entry IS NULL AND removed_at IS NULL`, w.at, reason, gap, w.book)],
			check: async () => {
				const g = await one(db, "SELECT resolved_entry, removed_at FROM check_gaps WHERE gap_id = ?", gap);
				return g && (entry ? g.resolved_entry === entry : g.removed_at === w.at) ? "saved" : "unchanged";
			},
		};
	},

	// --- direct entries and moves between accounts -------------------------------
	async entry(db, me, body, w) { return directEntry(db, me, body, w); },
	async "draft/add"(db, me, body, w) {
		// Drafts from one upload: what was read from each photo, nothing booked yet. Fields may be missing or
		// rough (they are fixed on review); only their shape is checked here.
		const list = Array.isArray(body.drafts) && body.drafts.length >= 1 && body.drafts.length <= 200 ? body.drafts : undefined;
		const batch = text(body.batch, 60);
		if (bad(list, batch)) return { error: "bad_draft" };
		const rows = [];
		for (const d of list) {
			const r = {
				client_id: CLIENT_ID.test(d?.clientId ?? "") ? d.clientId : undefined,
				source_file: d.file == null ? null : text(d.file, 120),
				receipt_key: d.receiptKey ?? null,
				occurred_on: d.occurredOn == null || isDate(d.occurredOn) ? d.occurredOn ?? null : undefined,
				direction: d.direction == null || ["income", "expense"].includes(d.direction) ? d.direction ?? null : undefined,
				cents: d.cents == null ? null : cents(d.cents),
				account_id: d.accountId == null ? null : id(d.accountId),
				merchant: d.merchant == null ? null : text(d.merchant, 80, false),
				purpose: d.purpose == null ? null : text(d.purpose, 120, false),
				category: d.category == null ? null : text(d.category, 20, false),
				pay_method: d.payMethod == null ? null : method(d.payMethod) ?? null,
				note: d.note == null ? null : text(d.note, 200, false),
				flags: d.flags == null ? null : text(Array.isArray(d.flags) ? d.flags.join(" · ") : d.flags, 300, false),
				sources: d.sources && typeof d.sources === "object" ? JSON.stringify(d.sources).slice(0, 300) : null,
				proof: d.proof == null ? null : PROOF(d.proof),
			};
			if (Object.values(r).some((v) => v === undefined) || !(await receiptOk(db, me, r.receipt_key))) return { error: "bad_draft" };
			rows.push(r);
		}
		const cols = Object.keys(rows[0]);
		return {
			statements: rows.map((r) => S(`INSERT INTO drafts (book_id, batch, created_by, created_at, ${cols.join(", ")})
				SELECT ?, ?, ?, ?, ${cols.map(() => "?").join(", ")}
				WHERE ? IS NULL OR EXISTS (SELECT 1 FROM money_accounts WHERE account_id = ? AND book_id = ?)
				ON CONFLICT (client_id) DO NOTHING`, w.book, batch, w.by, w.at, ...cols.map((c) => r[c]), r.account_id, r.account_id, w.book)),
			result: { status: "saved" },
		};
	},
	async "draft/book"(db, me, body, w) {
		// The treasurer checked a draft against its photo: it becomes a direct entry (with what they fixed),
		// once — only while the draft is still pending.
		const draft = id(body.draftId);
		const d = draft && await one(db, "SELECT receipt_key, status FROM drafts WHERE draft_id = ? AND book_id = ?", draft, w.book);
		if (!d) return { error: "no_draft", code: 404 };
		if (d.status !== "pending") return { status: "already_done", code: 409 };
		const receiptKey = body.receiptKey ?? d.receipt_key;
		const plan = await directEntry(db, me, { ...body, receiptKey }, w, "EXISTS (SELECT 1 FROM drafts WHERE draft_id = ? AND status = 'pending')", [draft]);
		if (plan.error) return plan;
		return {
			...plan,
			statements: [...plan.statements,
				S(`UPDATE drafts SET status = 'booked', receipt_key = ?, entry_id = (SELECT entry_id FROM entries WHERE client_id = ? AND write_id = ?), decided_by = ?, decided_at = ?
					WHERE draft_id = ? AND status = 'pending' AND EXISTS (SELECT 1 FROM entries WHERE client_id = ? AND write_id = ?)`,
					receiptKey, body.clientId, w.id, w.by, w.at, draft, body.clientId, w.id)],
		};
	},
	async "draft/drop"(db, me, body, w) {
		// Not a club transaction, a duplicate, or unreadable. Kept with the reason; nothing is deleted.
		const draft = id(body.draftId), reason = text(body.reason, 200, false);
		if (bad(draft, reason)) return { error: "bad_draft" };
		return {
			statements: [S(`UPDATE drafts SET status = 'dropped', drop_reason = ?, decided_by = ?, decided_at = ? WHERE draft_id = ? AND book_id = ? AND status = 'pending'`,
				reason, w.by, w.at, draft, w.book)],
			check: async () => ((await one(db, "SELECT decided_at FROM drafts WHERE draft_id = ?", draft))?.decided_at === w.at ? "saved" : "already_done"),
		};
	},
	async "draft/edit"(db, me, body, w) {
		// Attach or replace a draft's photo before booking (a draft whose photo didn't come with the upload).
		const draft = id(body.draftId);
		if (bad(draft) || typeof body.receiptKey !== "string" || !(await receiptOk(db, me, body.receiptKey))) return { error: "bad_draft" };
		return {
			statements: [S("UPDATE drafts SET receipt_key = ? WHERE draft_id = ? AND book_id = ? AND status = 'pending'", body.receiptKey, draft, w.book)],
			result: { status: "saved" },
		};
	},
};

/**
 * A new semester carrying on from the last one, in one write:
 * - each account opens with the last book's balance before the start date (same names and kinds);
 * - the last book ends there (nothing dated on or after it can go in it any more, so no money is counted twice);
 * - requests not paid yet (under review or approved) move here, marked "carried" there;
 * - SORF items not finished move here with what was bought there and not refunded yet, so the refund that comes
 *   now is booked here, once; the old item is marked carried and stops counting there.
 * The last book's own records and closed months are left as they were.
 */
async function carryOn(db, me, body, w) {
	const book = BOOK_ID.test(body.book ?? "") ? body.book : undefined, from = BOOK_ID.test(body.carryFrom ?? "") ? body.carryFrom : undefined;
	const dues = cents(body.defaultDues), start = isDate(body.startOn) ? body.startOn : undefined;
	if (bad(book, from, dues, start) || book === from) return { error: "bad_book" };
	if (await one(db, "SELECT 1 AS x FROM books WHERE book_id = ?", book)) return { status: "exists", code: 409 };
	const old = await readBook(db, from);
	if (!old) return { error: "no_book", code: 404 };
	if (old.book.ends_on) return { status: "already_carried", code: 409 };
	if (old.entries.some((e) => !e.voided_at && e.occurred_on >= start)) return { status: "old_has_later", code: 409 };
	w.book = book;
	const tag = (x) => `carry:${book}:${x}`;
	const items = old.grants.flatMap((g) => (g.cancelled_at ? [] : g.items.filter((it) => ["requested", "to_buy", "buying", "bought", "refund_requested", "refund_partial"].includes(it.stage))));
	const grants = old.grants.filter((g) => items.some((it) => it.grant_id === g.grant_id));
	const reqs = old.requests.filter((r) => ["review", "to_pay"].includes(r.stage));
	return {
		statements: [
			S("INSERT INTO books (book_id, default_dues_cents, carried_from, created_at, created_by) VALUES (?, ?, ?, ?, ?)", book, dues, from, w.at, w.by),
			S(`UPDATE books SET ends_on = ? WHERE book_id = ? AND ends_on IS NULL
				AND NOT EXISTS (SELECT 1 FROM entries WHERE book_id = ? AND voided_at IS NULL AND occurred_on >= ?)`, start, from, from, start),
			...old.accounts.map((a, i) => S(`INSERT INTO money_accounts (book_id, name, kind, opening_cents, opening_on, sort_order, write_id) VALUES (?, ?, ?, ?, ?, ?, ?)`,
				book, a.name, a.kind, a.balance_cents, start, i, w.id)),
			...grants.map((g) => S("INSERT INTO grants (book_id, client_id, label, carried_from, write_id) VALUES (?, ?, ?, ?, ?)", book, tag(`g${g.grant_id}`), g.label, g.grant_id, w.id)),
			...items.map((it, i) => S(`INSERT INTO grant_items (book_id, grant_id, client_id, name, requested_cents, decision, approved_cents, refund_requested_on, sort_order,
				carried_from, carried_bought_cents, write_id) SELECT ?, grant_id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM grants WHERE client_id = ?`,
				book, tag(`i${it.item_id}`), it.name, it.requested_cents, it.decision, it.approved_cents, it.refund_requested_on, i,
				it.item_id, Math.max(it.bought_cents - it.received_cents, 0), w.id, tag(`g${it.grant_id}`))),
			...items.map((it) => S("UPDATE grant_items SET carried_to = ? WHERE item_id = ? AND carried_to IS NULL", book, it.item_id)),
			...reqs.map((r) => S(`INSERT INTO reimbursements (book_id, client_id, requester_email, requester_name, purchase_date, merchant, purpose, category, cents, receipt_key,
				grant_id, grant_item_id, status, decided_by, decided_at, decision_note, created_at, carried_from, write_id)
				SELECT ?, ?, requester_email, requester_name, purchase_date, merchant, purpose, category, cents, receipt_key,
					(SELECT grant_id FROM grants WHERE client_id = ?), (SELECT item_id FROM grant_items WHERE client_id = ?),
					status, decided_by, decided_at, decision_note, created_at, req_id, ? FROM reimbursements WHERE req_id = ?`,
				book, tag(`r${r.req_id}`), tag(`g${r.grant_id}`), tag(`i${r.grant_item_id}`), w.id, r.req_id)),
			...reqs.map((r) => S(`UPDATE reimbursements SET status = 'carried', carried_to = ? WHERE req_id = ? AND status IN ('review', 'approved')
				AND NOT EXISTS (SELECT 1 FROM entries WHERE reimbursement_id = ? AND voided_at IS NULL)`, book, r.req_id, r.req_id)),
			S(`INSERT INTO changes (book_id, at, by, table_name, row_key, action, after_json, write_id) VALUES (?, ?, ?, 'books', ?, 'insert', ?, ?)`,
				book, w.at, w.by, book, json({ default_dues_cents: dues, carried_from: from, start_on: start,
					accounts: old.accounts.map((a) => ({ name: a.name, opening: a.balance_cents })), requests: reqs.length, sorf_items: items.length }), w.id),
		],
		check: async () => ((await one(db, "SELECT ends_on FROM books WHERE book_id = ?", from))?.ends_on === start ? "saved" : "old_has_later"),
	};
}

/** A direct income or expense with its receipt; `extra` is one more condition the insert needs (a draft still pending). */
async function directEntry(db, me, body, w, extra = "1", extraParams = []) {
	{
		const income = body.direction === "income";
		const amount = cents(body.cents), account = id(body.accountId), grant = optId(body.linkedGrantId), event = optId(body.eventId);
		const category = (income ? INCOME_CATEGORIES : EXPENSE_CATEGORIES).includes(body.category) ? body.category : undefined;
		const merchant = text(body.merchant, 80), purpose = text(body.purpose, 120), how = method(body.payMethod), note = text(body.note, 200, false);
		const proof = PROOF(body.proof);
		if (!["income", "expense"].includes(body.direction) || bad(amount, account, grant, event, category, merchant, purpose, how, note, proof) || !isDate(body.occurredOn)
			|| !CLIENT_ID.test(body.clientId ?? "") || (income && grant != null)
			// Every entry typed in here needs its receipt (proof) photo, except one the president enters without
			// any (shown as "영수증 없음"; the log says who).
			|| (body.receiptKey == null ? me.role !== "president" || extra !== "1"
				: typeof body.receiptKey !== "string" || !(await receiptOk(db, me, body.receiptKey)))) return { error: "bad_entry" };
		const withPhoto = body.receiptKey != null;
		const [cond, condParams] = links(w, grant, event);
		return {
			statements: addEntry(w, { client_id: body.clientId, account_id: account, source: "direct", occurred_on: body.occurredOn, category,
				merchant, purpose, cents: income ? amount : -amount, receipt_key: body.receiptKey ?? null, linked_grant_id: grant, event_id: event, pay_method: how, note, proof },
			// the photo must still be there when this is written (it may have been cleaned up meanwhile)
			withPhoto ? `${cond} AND ${extra} AND EXISTS (SELECT 1 FROM receipts WHERE receipt_key = ?)` : `${cond} AND ${extra}`,
			withPhoto ? [...condParams, ...extraParams, body.receiptKey] : [...condParams, ...extraParams]),
			clientId: body.clientId,
		};
	}
}

const ACTIONS_MORE = {
	async transfer(db, me, body, w) {
		const from = id(body.fromAccountId), to = id(body.toAccountId), amount = cents(body.cents), memo = text(body.memo, 120, false);
		if (bad(from, to, amount, memo) || from === to || !isDate(body.occurredOn) || !CLIENT_ID.test(body.clientId ?? "")) return { error: "bad_transfer" };
		const both = "EXISTS (SELECT 1 FROM money_accounts WHERE account_id = ? AND book_id = ?)";
		const base = { source: "transfer", occurred_on: body.occurredOn, category: "계좌 이동", purpose: memo, transfer_id: body.clientId };
		return {
			statements: [
				...addEntry(w, { ...base, client_id: `${body.clientId}-out`, account_id: from, cents: -amount }, both, [to, w.book]),
				...addEntry(w, { ...base, client_id: `${body.clientId}-in`, account_id: to, cents: amount }, both, [from, w.book]),
			],
			clientId: `${body.clientId}-out`,
		};
	},
	async "entry/edit"(db, me, body, w) {
		// Any field of an entry typed in here; the date, amount and account of SORF money
		// received. Dues and payouts are fixed on their own screens. Only applies if the
		// entry still holds exactly what the screen showed (`seen`), and logs old and new.
		const entry = id(body.entryId), reason = text(body.reason, 200);
		const row = entry && await one(db, "SELECT * FROM entries WHERE entry_id = ? AND book_id = ?", entry, w.book);
		if (bad(entry, reason) || !row) return { error: "bad_edit" };
		// A charge's payment or refund is fixed on the 청구 screen, so the line and the ledger never disagree.
		if (row.voided_at || !["direct", "grant"].includes(row.source) || row.charge_line_id != null) return { status: "changed_elsewhere", code: 409 };
		const FIELDS = ["occurred_on", "account_id", "cents", "category", "merchant", "purpose", "linked_grant_id", "event_id", "receipt_key", "pay_method", "note", "proof"];
		const seen = body.seen ?? {};
		if (FIELDS.some((f) => (seen[f] ?? null) !== (row[f] ?? null))) return { status: "changed_elsewhere", code: 409 };
		const n = body.next ?? {};
		const incoming = row.cents > 0;
		const next = { ...row };
		if (!isDate(n.occurred_on)) return { error: "bad_edit" };
		next.occurred_on = n.occurred_on;
		const amount = cents(n.cents), account = id(n.account_id);
		if (bad(amount, account)) return { error: "bad_edit" };
		next.cents = incoming ? amount : -amount;
		next.account_id = account;
		if (row.source === "direct") {
			const category = (incoming ? INCOME_CATEGORIES : EXPENSE_CATEGORIES).includes(n.category) ? n.category : undefined;
			const merchant = text(n.merchant, 80), purpose = text(n.purpose, 120), grant = optId(n.linked_grant_id), event = optId(n.event_id);
			const how = method(n.pay_method), note = text(n.note, 200, false), proof = PROOF(n.proof);
			if (bad(category, merchant, purpose, grant, event, how, note, proof) || (incoming && grant != null)) return { error: "bad_edit" };
			// A purchase of a SORF item stays with that item's application.
			if (row.grant_item_id != null && grant !== row.linked_grant_id) return { error: "bad_edit" };
			const key = n.receipt_key ?? null;
			if (key == null ? me.role !== "president" : key !== row.receipt_key && !(await receiptOk(db, me, key))) return { error: "bad_edit" };
			Object.assign(next, { category, merchant, purpose, linked_grant_id: grant, event_id: event, receipt_key: key, pay_method: how, note, proof });
		}
		const changed = FIELDS.filter((f) => (next[f] ?? null) !== (row[f] ?? null));
		if (!changed.length) return { status: "unchanged" };
		const [cond, condParams] = links(w, next.linked_grant_id === row.linked_grant_id ? null : next.linked_grant_id, next.event_id === row.event_id ? null : next.event_id);
		const did = "EXISTS (SELECT 1 FROM entries WHERE entry_id = ? AND write_id = ?)";
		const pick = (o) => Object.fromEntries(changed.map((f) => [f, o[f] ?? null]));
		return {
			statements: [
				S(`UPDATE entries SET ${FIELDS.map((f) => `${f} = ?`).join(", ")}, write_id = ?
					WHERE entry_id = ? AND voided_at IS NULL AND ${FIELDS.map((f) => `${f} IS ?`).join(" AND ")}
					AND EXISTS (SELECT 1 FROM money_accounts WHERE account_id = ? AND book_id = ? AND opening_on <= ?) AND ${cond} AND ${UNLOCKED} AND ${UNLOCKED} AND ${IN_BOOK}`,
				...FIELDS.map((f) => next[f] ?? null), w.id, entry, ...FIELDS.map((f) => row[f] ?? null), next.account_id, w.book, next.occurred_on, ...condParams,
				w.book, row.occurred_on, w.book, next.occurred_on, w.book, next.occurred_on),
				...logged(w, did, [entry, w.id], { table: "entries", key: entry, action: "update", before: pick(row), after: pick(next), reason, bump: true }),
			],
			check: async () => ((await one(db, "SELECT write_id FROM entries WHERE entry_id = ?", entry))?.write_id === w.id ? "saved" : "changed_elsewhere"),
		};
	},
	async "entry/void"(db, me, body, w) {
		const entry = id(body.entryId), reason = text(body.reason, 200);
		if (bad(entry, reason)) return { error: "bad_void" };
		// A move between accounts is voided whole (both halves). A charge's payment is cancelled on the 청구 screen
		// (charge/unpay); a refund on a charge line may be cancelled here.
		return {
			statements: voidEntries(w, `source IN ('direct', 'grant', 'transfer') AND (charge_line_id IS NULL OR cents < 0)
				AND (entry_id = ? OR transfer_id = (SELECT transfer_id FROM entries WHERE entry_id = ? AND transfer_id IS NOT NULL))`,
				[entry, entry], reason, entry),
			check: async () => ((await one(db, "SELECT void_write_id FROM entries WHERE entry_id = ?", entry))?.void_write_id === w.id ? "voided" : "unchanged"),
		};
	},

	// --- dues ---------------------------------------------------------------------
	async "dues/add"(db, me, body, w) {
		const list = Array.isArray(body.members) && body.members.length <= 120
			? body.members.map((m) => ({ name: text(m?.name, 40), player: m?.playerId == null ? null : /^P\d{3,4}$/.test(m.playerId) ? m.playerId : undefined,
				member: ref(m?.memberRef, MEMBER_REF) }))
			: undefined;
		if (bad(list) || list.some((m) => bad(m.name, m.player, m.member))) return { error: "bad_members" };
		const people = await resolvePeople(w, list);
		if (people.error) return { error: people.error, code: people.error === "no_member" ? 404 : 400 };
		const did = "EXISTS (SELECT 1 FROM dues_members WHERE book_id = ? AND write_id = ?)";
		return {
			statements: [
				// Someone already on the list (by name, member or player) is skipped; the log names only who went in.
				...people.rows.map((m) => S(`INSERT INTO dues_members (book_id, name, player_id, member_ref, cents, sort_order, write_id)
					SELECT ?, ?, ?, ?, (SELECT default_dues_cents FROM books WHERE book_id = ?),
						COALESCE((SELECT MAX(sort_order) FROM dues_members WHERE book_id = ?), -1) + 1, ?
					WHERE NOT EXISTS (SELECT 1 FROM dues_members WHERE book_id = ? AND (name = ? OR member_ref = ? OR player_id = ?))`,
					w.book, m.name, m.player, m.member, w.book, w.book, w.id, w.book, m.name, m.member, m.player)),
				S(`INSERT INTO changes (book_id, at, by, table_name, row_key, action, after_json, write_id)
					SELECT ?, ?, ?, 'dues_members', ?, 'insert', (SELECT json_group_array(name) FROM (SELECT name FROM dues_members WHERE book_id = ? AND write_id = ? ORDER BY sort_order)), ?
					WHERE ${did}`, w.book, w.at, w.by, String(w.book), w.book, w.id, w.id, w.book, w.id),
			],
			check: async () => "saved",
			// From this batch's own log row, which nothing changes later.
			count: async () => (await one(db, "SELECT json_array_length(after_json) AS n FROM changes WHERE write_id = ? AND table_name = 'dues_members'", w.id))?.n ?? 0,
		};
	},
	async "dues/amount"(db, me, body, w) {
		const member = id(body.memberId), amount = cents(body.cents);
		if (bad(member, amount)) return { error: "bad_dues" };
		const before = await one(db, "SELECT cents FROM dues_members WHERE member_id = ? AND book_id = ?", member, w.book);
		if (!before) return { error: "no_member", code: 404 };
		const did = "EXISTS (SELECT 1 FROM dues_members WHERE member_id = ? AND write_id = ?)";
		return {
			statements: [
				S(`UPDATE dues_members SET cents = ?, write_id = ? WHERE member_id = ? AND cents <> ?
					AND NOT EXISTS (SELECT 1 FROM entries WHERE dues_member_id = ? AND voided_at IS NULL)`, amount, w.id, member, amount, member),
				...logged(w, did, [member, w.id], { table: "dues_members", key: member, action: "update", before: { cents: before.cents }, after: { cents: amount } }),
			],
			check: async () => ((await one(db, "SELECT write_id FROM dues_members WHERE member_id = ?", member))?.write_id === w.id ? "saved" : "already_paid"),
		};
	},
	async "dues/waive"(db, me, body, w) {
		const member = id(body.memberId);
		if (bad(member) || typeof body.waived !== "boolean") return { error: "bad_dues" };
		const v = body.waived ? 1 : 0;
		const did = "EXISTS (SELECT 1 FROM dues_members WHERE member_id = ? AND write_id = ?)";
		return {
			statements: [
				S(`UPDATE dues_members SET waived = ?, write_id = ? WHERE member_id = ? AND book_id = ? AND waived <> ?
					AND NOT EXISTS (SELECT 1 FROM entries WHERE dues_member_id = ? AND voided_at IS NULL)
					AND NOT EXISTS (SELECT 1 FROM pay_reports WHERE dues_member_id = ? AND state = 'open')`, v, w.id, member, w.book, v, member, member),
				...logged(w, did, [member, w.id], { table: "dues_members", key: member, action: "update", before: { waived: !body.waived }, after: { waived: body.waived } }),
			],
			check: async () => ((await one(db, "SELECT write_id FROM dues_members WHERE member_id = ?", member))?.write_id === w.id ? "saved"
				: (await one(db, "SELECT 1 AS x FROM pay_reports WHERE dues_member_id = ? AND state = 'open'", member)) ? "report_open" : "unchanged"),
		};
	},
	async "dues/remove"(db, me, body, w) {
		// Only someone added by mistake: never paid, not even a voided payment.
		const member = id(body.memberId);
		if (bad(member)) return { error: "bad_dues" };
		const row = await one(db, "SELECT name FROM dues_members WHERE member_id = ? AND book_id = ?", member, w.book);
		if (!row) return { error: "no_member", code: 404 };
		if (await one(db, "SELECT 1 AS x FROM entries WHERE dues_member_id = ? UNION ALL SELECT 1 FROM pay_reports WHERE dues_member_id = ?", member, member)) return { status: "has_history", code: 409 };
		return {
			statements: [
				S(`INSERT INTO changes (book_id, at, by, table_name, row_key, action, before_json, write_id) VALUES (?, ?, ?, 'dues_members', ?, 'delete', ?, ?)`,
					w.book, w.at, w.by, String(member), json({ name: row.name }), w.id),
				S(`DELETE FROM dues_members WHERE member_id = ? AND NOT EXISTS (SELECT 1 FROM entries WHERE dues_member_id = ?)
					AND NOT EXISTS (SELECT 1 FROM pay_reports WHERE dues_member_id = ?)`, member, member, member),
			],
			result: { status: "removed" },
		};
	},
	async "dues/pay"(db, me, body, w) {
		return ACTIONS["dues/pay-many"](db, me, { ...body, members: [{ memberId: body.memberId, clientId: body.clientId, seenCents: body.seenCents }] }, w);
	},
	async "dues/pay-many"(db, me, body, w) {
		// Several members confirmed at once, each its own entry at the amount the screen showed. All of them or
		// none: if anyone on the list was paid, waived or changed amount since, nothing is written.
		const account = id(body.accountId), how = method(body.payMethod), note = text(body.note, 200, false);
		const list = payList(body.members, "memberId");
		if (bad(account, how, note, list) || !isDate(body.occurredOn)) return { error: "bad_dues" };
		const rows = await all(db, "SELECT member_id, name, cents FROM dues_members WHERE book_id = ? AND member_id IN (SELECT value FROM json_each(?))",
			w.book, jsonList(list.map((m) => m.memberId)));
		if (rows.length !== list.length) return { error: "no_member", code: 404 };
		const by = new Map(rows.map((r) => [r.member_id, r]));
		if (list.some((m) => by.get(m.memberId).cents !== m.seenCents)) return { status: "changed_elsewhere", code: 409 };
		// Checked again inside every INSERT, over the whole list, leaving out what this batch itself wrote: so the
		// first INSERT passes exactly when all do.
		const gate = `NOT EXISTS (SELECT 1 FROM json_each(?) j LEFT JOIN dues_members d ON d.member_id = json_extract(j.value, '$[0]') AND d.book_id = ?
			WHERE d.member_id IS NULL OR d.waived <> 0 OR d.cents <> json_extract(j.value, '$[1]')
			OR EXISTS (SELECT 1 FROM entries e WHERE e.dues_member_id = d.member_id AND e.voided_at IS NULL AND e.write_id IS NOT ?)) AND ${FRESH_IDS}`;
		const gateParams = [jsonList(list.map((m) => [m.memberId, m.seenCents])), w.book, w.id, jsonList(list.map((m) => m.clientId)), w.id];
		const why = async () => {
			const dated = await dateRefusal(db, w, account, body.occurredOn);
			if (dated) return dated;
			const now = await all(db, `SELECT d.member_id, d.waived, d.cents, EXISTS (SELECT 1 FROM entries e WHERE e.dues_member_id = d.member_id AND e.voided_at IS NULL) AS paid
				FROM dues_members d WHERE d.book_id = ? AND d.member_id IN (SELECT value FROM json_each(?))`, w.book, jsonList(list.map((m) => m.memberId)));
			if (now.length === list.length && now.every((r) => r.paid)) return "already_paid";
			if (await one(db, "SELECT 1 AS x FROM json_each(?) k JOIN entries x ON x.client_id = k.value", jsonList(list.map((m) => m.clientId)))) return "client_conflict";
			if (list.length > 1) return "not_all";
			return now[0]?.paid ? "already_paid" : now[0]?.waived ? "waived" : "changed_elsewhere";
		};
		return {
			statements: list.flatMap((m) => { const r = by.get(m.memberId); return [...addEntry(w, { client_id: m.clientId, account_id: account, source: "dues", occurred_on: body.occurredOn,
				category: "회비", purpose: `회비 · ${r.name}`, cents: m.seenCents, dues_member_id: m.memberId, pay_method: how, note }, gate, gateParams),
			// The member's "송금했어요" on this line, if any, is settled by this payment in the same batch.
			closeReport(w, "dues_member_id", m.memberId, m.clientId)]; }),
			...(list.length === 1 ? { clientId: list[0].clientId, refused: why } : {
				check: async () => ((await one(db, "SELECT 1 AS x FROM entries WHERE write_id = ? AND source = 'dues'", w.id)) ? "saved" : await why()),
				count: async () => (await all(db, "SELECT COUNT(*) AS n FROM entries WHERE write_id = ? AND source = 'dues'", w.id))[0].n,
			}),
		};
	},
	async "dues/link"(db, me, body, w) {
		// Whose line this is in My KICKS: a member id (someone who isn't a league player), or none (then the
		// player id decides). Not while the member's "송금했어요" waits, so a report never changes hands.
		const member = id(body.memberId), memberRef = ref(body.memberRef, MEMBER_REF);
		if (bad(member, memberRef)) return { error: "bad_dues" };
		const before = await one(db, "SELECT member_ref, player_id FROM dues_members WHERE member_id = ? AND book_id = ?", member, w.book);
		if (!before) return { error: "no_member", code: 404 };
		if ((before.member_ref ?? null) === memberRef) return { status: "unchanged" };
		// The member's own player, if they are one: a line kept for another player can't become theirs, and nobody
		// else on the list may already be them under their player id.
		let linked = null;
		if (memberRef) {
			const people = await resolvePeople(w, [{ member: memberRef, player: null }]);
			if (people.error) return { error: people.error, code: 404 };
			linked = people.rows[0].player;
			if (before.player_id && before.player_id !== linked) return { error: "not_same_person" };
		}
		const did = "EXISTS (SELECT 1 FROM dues_members WHERE member_id = ? AND write_id = ?)";
		return {
			statements: [
				S(`UPDATE dues_members SET member_ref = ?, write_id = ? WHERE member_id = ? AND member_ref IS ? AND player_id IS ?
					AND NOT EXISTS (SELECT 1 FROM pay_reports WHERE dues_member_id = ? AND state = 'open')
					AND (? IS NULL OR NOT EXISTS (SELECT 1 FROM dues_members d WHERE d.book_id = ? AND d.member_id <> ? AND (d.member_ref = ? OR d.player_id = ?)))`,
					memberRef, w.id, member, before.member_ref, before.player_id, member, memberRef, w.book, member, memberRef, linked),
				...logged(w, did, [member, w.id], { table: "dues_members", key: member, action: "update", before: { member_ref: before.member_ref }, after: { member_ref: memberRef } }),
			],
			check: async () => ((await one(db, "SELECT write_id FROM dues_members WHERE member_id = ?", member))?.write_id === w.id ? "saved"
				: (await one(db, "SELECT 1 AS x FROM pay_reports WHERE dues_member_id = ? AND state = 'open'", member)) ? "report_open"
				: memberRef && (await one(db, "SELECT 1 AS x FROM dues_members WHERE book_id = ? AND member_id <> ? AND (member_ref = ? OR player_id = ?)", w.book, member, memberRef, linked)) ? "member_taken" : "changed_elsewhere"),
		};
	},
	async "dues/unpay"(db, me, body, w) {
		const member = id(body.memberId), reason = text(body.reason, 200);
		if (bad(member, reason)) return { error: "bad_dues" };
		return {
			statements: voidEntries(w, "source = 'dues' AND dues_member_id = ?", [member], reason, `dues:${member}`),
			check: async () => ((await one(db, "SELECT 1 AS x FROM entries WHERE void_write_id = ?", w.id)) ? "voided" : "unchanged"),
		};
	},

	// --- SORF ---------------------------------------------------------------------
	async "grant/create"(db, me, body, w) {
		const label = text(body.label, 80);
		if (bad(label) || !CLIENT_ID.test(body.clientId ?? "")) return { error: "bad_grant" };
		const did = "EXISTS (SELECT 1 FROM grants WHERE client_id = ? AND write_id = ?)";
		return {
			statements: [
				S("INSERT INTO grants (book_id, client_id, label, write_id) VALUES (?, ?, ?, ?) ON CONFLICT (client_id) DO NOTHING", w.book, body.clientId, label, w.id),
				...logged(w, did, [body.clientId, w.id], { table: "grants", key: body.clientId, action: "insert", after: { label } }),
			],
			result: { status: "saved" },
		};
	},
	async "grant/edit"(db, me, body, w) {
		const grant = id(body.grantId), label = text(body.label, 80);
		if (bad(grant, label)) return { error: "bad_grant" };
		const before = await one(db, "SELECT label FROM grants WHERE grant_id = ? AND book_id = ? AND cancelled_at IS NULL", grant, w.book);
		if (!before) return { error: "no_grant", code: 404 };
		const did = "EXISTS (SELECT 1 FROM grants WHERE grant_id = ? AND write_id = ?)";
		return {
			statements: [
				S("UPDATE grants SET label = ?, write_id = ? WHERE grant_id = ? AND cancelled_at IS NULL", label, w.id, grant),
				...logged(w, did, [grant, w.id], { table: "grants", key: grant, action: "update", before, after: { label } }),
			],
			result: { status: "saved" },
		};
	},
	async "grant/cancel"(db, me, body, w) {
		// Never once money in, spending linked, a request or a bought item pointing at it - voided ones included.
		const grant = id(body.grantId);
		if (bad(grant)) return { error: "bad_grant" };
		const did = "EXISTS (SELECT 1 FROM grants WHERE grant_id = ? AND write_id = ?)";
		return {
			statements: [
				S(`UPDATE grants SET cancelled_at = ?, write_id = ? WHERE grant_id = ? AND book_id = ? AND cancelled_at IS NULL
					AND NOT EXISTS (SELECT 1 FROM entries WHERE grant_id = ? OR linked_grant_id = ?
						OR grant_item_id IN (SELECT item_id FROM grant_items WHERE grant_id = ?))
					AND NOT EXISTS (SELECT 1 FROM reimbursements WHERE grant_id = ?
						OR grant_item_id IN (SELECT item_id FROM grant_items WHERE grant_id = ?))`, w.at, w.id, grant, w.book, grant, grant, grant, grant, grant),
				...logged(w, did, [grant, w.id], { table: "grants", key: grant, action: "void" }),
			],
			check: async () => ((await one(db, "SELECT write_id FROM grants WHERE grant_id = ?", grant))?.write_id === w.id ? "cancelled" : "has_history"),
		};
	},
	async "item/add"(db, me, body, w) {
		const grant = id(body.grantId), name = text(body.name, 80), requested = cents(body.requested);
		if (bad(grant, name, requested) || !CLIENT_ID.test(body.clientId ?? "")) return { error: "bad_item" };
		const did = "EXISTS (SELECT 1 FROM grant_items WHERE client_id = ? AND write_id = ?)";
		return {
			statements: [
				S(`INSERT INTO grant_items (book_id, grant_id, client_id, name, requested_cents, sort_order, write_id)
					SELECT ?, ?, ?, ?, ?, COALESCE((SELECT MAX(sort_order) FROM grant_items WHERE grant_id = ?), -1) + 1, ?
					WHERE EXISTS (SELECT 1 FROM grants WHERE grant_id = ? AND book_id = ? AND cancelled_at IS NULL)
					ON CONFLICT (client_id) DO NOTHING`, w.book, grant, body.clientId, name, requested, grant, w.id, grant, w.book),
				...logged(w, did, [body.clientId, w.id], { table: "grant_items", key: body.clientId, action: "insert", after: { grant_id: grant, name, requested_cents: requested } }),
			],
			check: async () => ((await one(db, "SELECT 1 AS x FROM grant_items WHERE client_id = ?", body.clientId)) ? "saved" : "refused"),
		};
	},
	async "item/edit"(db, me, body, w) {
		// Name and amount asked; also the decision (approved with its amount, denied, or back to waiting)
		// and the day the refund was asked for. Logged with the old values.
		const item = id(body.itemId), name = text(body.name, 80), requested = cents(body.requested);
		const decision = ["pending", "approved", "denied"].includes(body.decision) ? body.decision : undefined;
		const approved = decision === "approved" ? cents(body.approved, 0) : null;
		const asked = body.refundRequestedOn == null || body.refundRequestedOn === "" ? null : isDate(body.refundRequestedOn) ? body.refundRequestedOn : undefined;
		if (bad(item, name, requested, decision, approved, asked)) return { error: "bad_item" };
		const before = await one(db, "SELECT name, requested_cents, decision, approved_cents, refund_requested_on FROM grant_items WHERE item_id = ? AND book_id = ?", item, w.book);
		if (!before) return { error: "no_item", code: 404 };
		const after = { name, requested_cents: requested, decision, approved_cents: approved, refund_requested_on: decision === "approved" ? asked : null };
		if (JSON.stringify(before) === JSON.stringify(after)) return { status: "unchanged" };
		// An item already bought or refunded can't go back to waiting or denied.
		const used = "EXISTS (SELECT 1 FROM entries WHERE grant_item_id = ? AND voided_at IS NULL) OR EXISTS (SELECT 1 FROM reimbursements WHERE grant_item_id = ? AND status IN ('review', 'approved'))";
		const did = "EXISTS (SELECT 1 FROM grant_items WHERE item_id = ? AND write_id = ?)";
		return {
			statements: [
				S(`UPDATE grant_items SET name = ?, requested_cents = ?, decision = ?, approved_cents = ?, refund_requested_on = ?, write_id = ?
					WHERE item_id = ? AND (? = 'approved' OR NOT (${used}))`,
					after.name, after.requested_cents, after.decision, after.approved_cents, after.refund_requested_on, w.id, item, decision, item, item),
				...logged(w, did, [item, w.id], { table: "grant_items", key: item, action: "update", before, after }),
			],
			check: async () => ((await one(db, "SELECT write_id FROM grant_items WHERE item_id = ?", item))?.write_id === w.id ? "saved" : "has_history"),
		};
	},
	async "item/remove"(db, me, body, w) {
		const item = id(body.itemId);
		if (bad(item)) return { error: "bad_item" };
		const row = await one(db, "SELECT name FROM grant_items WHERE item_id = ? AND book_id = ?", item, w.book);
		if (!row) return { error: "no_item", code: 404 };
		if (await one(db, `SELECT 1 AS x FROM entries WHERE grant_item_id = ? UNION SELECT 1 FROM reimbursements WHERE grant_item_id = ?
			UNION SELECT 1 FROM refund_items WHERE item_id = ?`, item, item, item)) return { status: "has_history", code: 409 };
		return {
			statements: [
				S(`INSERT INTO changes (book_id, at, by, table_name, row_key, action, before_json, write_id) VALUES (?, ?, ?, 'grant_items', ?, 'delete', ?, ?)`,
					w.book, w.at, w.by, String(item), json(row), w.id),
				S(`DELETE FROM grant_items WHERE item_id = ? AND NOT EXISTS (SELECT 1 FROM entries WHERE grant_item_id = ?)
					AND NOT EXISTS (SELECT 1 FROM reimbursements WHERE grant_item_id = ?) AND NOT EXISTS (SELECT 1 FROM refund_items WHERE item_id = ?)`, item, item, item, item),
			],
			result: { status: "removed" },
		};
	},
	async "item/buy"(db, me, body, w) {
		// Bought with club money: a spending entry with its receipt, tied to the item and its application.
		const item = id(body.itemId), amount = cents(body.cents), account = id(body.accountId);
		const category = EXPENSE_CATEGORIES.includes(body.category) ? body.category : undefined;
		const merchant = text(body.merchant, 80);
		if (bad(item, amount, account, category, merchant) || !isDate(body.occurredOn) || !CLIENT_ID.test(body.clientId ?? "")
			|| typeof body.receiptKey !== "string" || !(await receiptOk(db, me, body.receiptKey))) return { error: "bad_item" };
		const it = await one(db, "SELECT grant_id, name FROM grant_items WHERE item_id = ? AND book_id = ?", item, w.book);
		if (!it) return { error: "no_item", code: 404 };
		return {
			statements: addEntry(w, { client_id: body.clientId, account_id: account, source: "direct", occurred_on: body.occurredOn, category,
				merchant, purpose: `SORF 물품 · ${it.name}`, cents: -amount, receipt_key: body.receiptKey, linked_grant_id: it.grant_id, grant_item_id: item },
			"EXISTS (SELECT 1 FROM grant_items WHERE item_id = ? AND decision = 'approved')", [item]),
			clientId: body.clientId, refused: "not_approved",
		};
	},
	async "grant/receipt"(db, me, body, w) {
		// Refund money in. It can cover one item or several (parts: how much of it went to each), all
		// approved and already bought for this application; the parts add up to the refund.
		const grant = id(body.grantId), amount = cents(body.cents), account = id(body.accountId);
		const parts = Array.isArray(body.parts) ? body.parts : [];
		if (bad(grant, amount, account) || !isDate(body.occurredOn) || !CLIENT_ID.test(body.clientId ?? "") || parts.length > 100
			|| parts.some((p) => !id(p?.itemId) || !cents(p?.cents)) || new Set(parts.map((p) => p.itemId)).size !== parts.length
			|| (parts.length && parts.reduce((t, p) => t + p.cents, 0) !== amount)) return { error: "bad_grant" };
		const g = await one(db, "SELECT label FROM grants WHERE grant_id = ? AND book_id = ?", grant, w.book);
		if (!g) return { error: "no_grant", code: 404 };
		const ids = parts.map((p) => p.itemId);
		const rows = ids.length ? await all(db, "SELECT item_id, name FROM grant_items WHERE grant_id = ? AND item_id IN (SELECT value FROM json_each(?)) ORDER BY sort_order", grant, jsonList(ids)) : [];
		if (rows.length !== ids.length) return { error: "bad_grant" };
		const ready = `EXISTS (SELECT 1 FROM grant_items WHERE item_id = ? AND decision = 'approved' AND carried_to IS NULL)
			AND (EXISTS (SELECT 1 FROM entries WHERE grant_item_id = ? AND voided_at IS NULL) OR EXISTS (SELECT 1 FROM grant_items WHERE item_id = ? AND carried_bought_cents > 0))`;
		return {
			statements: [
				...addEntry(w, { client_id: body.clientId, account_id: account, source: "grant", occurred_on: body.occurredOn,
					category: "SORF 지원금", purpose: `SORF 환급 · ${g.label}${rows.length ? ` (${rows.map((r) => r.name).join(", ")})` : ""}`, cents: amount, grant_id: grant },
				["EXISTS (SELECT 1 FROM grants WHERE grant_id = ? AND cancelled_at IS NULL)", ...ids.map(() => ready)].join(" AND "),
				[grant, ...ids.flatMap((x) => [x, x, x])]),
				...parts.map((p) => S(`INSERT INTO refund_items (entry_id, item_id, cents)
					SELECT entry_id, ?, ? FROM entries WHERE client_id = ? AND write_id = ?`, p.itemId, p.cents, body.clientId, w.id)),
			],
			clientId: body.clientId, refused: "item_not_ready",
		};
	},
	async "item/refund-close"(db, me, body, w) {
		// No more refund money is coming for this item: close it with why (or open it again).
		const item = id(body.itemId), reason = text(body.reason, 200), open = body.open === true;
		if (bad(item, reason)) return { error: "bad_item" };
		const before = await one(db, "SELECT refund_closed_at, refund_close_reason FROM grant_items WHERE item_id = ? AND book_id = ?", item, w.book);
		if (!before) return { error: "no_item", code: 404 };
		if (!!before.refund_closed_at !== open) return { status: "unchanged" };
		const did = "EXISTS (SELECT 1 FROM grant_items WHERE item_id = ? AND write_id = ?)";
		return {
			statements: [
				S(`UPDATE grant_items SET refund_closed_at = ?, refund_close_reason = ?, write_id = ? WHERE item_id = ? AND decision = 'approved'
					AND refund_closed_at IS ${open ? "NOT NULL" : "NULL"}`, open ? null : w.at, open ? null : reason, w.id, item),
				...logged(w, did, [item, w.id], { table: "grant_items", key: item, action: "update",
					before: { refund_closed: !!before.refund_closed_at }, after: { refund_closed: !open }, reason }),
			],
			check: async () => ((await one(db, "SELECT write_id FROM grant_items WHERE item_id = ?", item))?.write_id === w.id ? "saved" : "unchanged"),
		};
	},

	// --- reimbursements -------------------------------------------------------------
	async reimb(db, me, body, w) {
		const amount = cents(body.cents), merchant = text(body.merchant, 80), purpose = text(body.purpose, 120);
		const category = EXPENSE_CATEGORIES.includes(body.category) ? body.category : undefined;
		// A photo is needed, except on a request the president files (the money is already shown elsewhere).
		const withPhoto = body.receiptKey != null;
		if (bad(amount, merchant, purpose, category) || !isDate(body.purchaseDate) || !CLIENT_ID.test(body.clientId ?? "")
			|| (withPhoto ? typeof body.receiptKey !== "string" || !(await receiptOk(db, me, body.receiptKey)) : me.role !== "president")) return { error: "bad_request" };
		// The president or treasurer may enter a request for someone else on the people list (money a staff
		// member spent, typed in for them); it is then that person's request, and the log shows who typed it.
		let who = { email: me.email, name: me.name };
		const forOther = (body.forEmail != null && !me.isMe(body.forEmail)) || body.forPerson != null;
		if (forOther) {
			if (!["president", "treasurer"].includes(me.role)) return { error: "forbidden", code: 403 };
			const p = body.forPerson != null
				? await one(db, "SELECT email, name FROM people WHERE rowid = ? AND disabled_at IS NULL", Number(body.forPerson))
				: await one(db, "SELECT email, name FROM people WHERE email = ? AND disabled_at IS NULL", String(body.forEmail));
			if (!p) return { status: "not_in_people" };
			who = p;
		}
		const did = "EXISTS (SELECT 1 FROM reimbursements WHERE client_id = ? AND write_id = ?)";
		return {
			statements: [
				S(`INSERT INTO reimbursements (book_id, client_id, requester_email, requester_name, purchase_date, merchant, purpose, category, cents,
					receipt_key, created_at, write_id) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
					WHERE ? IS NULL OR EXISTS (SELECT 1 FROM receipts WHERE receipt_key = ?) ON CONFLICT (client_id) DO NOTHING`,
					w.book, body.clientId, who.email, who.name, body.purchaseDate, merchant, purpose, category, amount, body.receiptKey ?? null, w.at, w.id,
					body.receiptKey ?? null, body.receiptKey ?? null),
				...logged(w, did, [body.clientId, w.id], { table: "reimbursements", key: body.clientId, action: "insert",
					after: { requester: who.email, ...(!me.isMe(who.email) ? { entered_for: true } : {}), purchase_date: body.purchaseDate, merchant, purpose, category, cents: amount } }),
			],
			// Nothing is filed if the photo was cleaned up meanwhile (upload again).
			check: async () => ((await one(db, "SELECT 1 AS x FROM reimbursements WHERE client_id = ?", body.clientId)) ? "saved" : "no_receipt"),
		};
	},
	async "reimb/edit"(db, me, body, w) {
		// President / treasurer fix a request before it is paid (wrong amount, typo). Logged with the old values.
		const req = id(body.reqId), amount = cents(body.cents), merchant = text(body.merchant, 80), purpose = text(body.purpose, 120), reason = text(body.reason, 200);
		const category = EXPENSE_CATEGORIES.includes(body.category) ? body.category : undefined;
		if (bad(req, amount, merchant, purpose, category, reason) || !isDate(body.purchaseDate)) return { error: "bad_request" };
		const before = await one(db, "SELECT purchase_date, merchant, purpose, category, cents, receipt_key FROM reimbursements WHERE req_id = ? AND book_id = ?", req, w.book);
		if (!before) return { error: "no_request", code: 404 };
		// A new photo replaces (or adds) the receipt; without one the photo stays as it is.
		const photo = body.receiptKey ?? null;
		if (photo != null && (typeof photo !== "string" || !(await receiptOk(db, me, photo)))) return { error: "bad_request" };
		const after = { purchase_date: body.purchaseDate, merchant, purpose, category, cents: amount, receipt_key: photo ?? before.receipt_key };
		if (JSON.stringify(before) === JSON.stringify(after)) return { status: "unchanged" };
		const did = "EXISTS (SELECT 1 FROM reimbursements WHERE req_id = ? AND write_id = ?)";
		return {
			statements: [
				S(`UPDATE reimbursements SET purchase_date = ?, merchant = ?, purpose = ?, category = ?, cents = ?, receipt_key = ?, write_id = ?
					WHERE req_id = ? AND status IN ('review', 'approved') AND NOT EXISTS (SELECT 1 FROM entries WHERE reimbursement_id = ? AND voided_at IS NULL)
					AND (? IS NULL OR EXISTS (SELECT 1 FROM receipts WHERE receipt_key = ?))`,
					after.purchase_date, merchant, purpose, category, amount, after.receipt_key, w.id, req, req, photo, photo),
				...logged(w, did, [req, w.id], { table: "reimbursements", key: req, action: "update", before, after, reason }),
			],
			check: async () => ((await one(db, "SELECT write_id FROM reimbursements WHERE req_id = ?", req))?.write_id === w.id ? "saved" : "not_payable"),
		};
	},
	async "reimb/withdraw"(db, me, body, w) {
		const req = id(body.reqId);
		if (bad(req)) return { error: "bad_request" };
		const did = "EXISTS (SELECT 1 FROM reimbursements WHERE req_id = ? AND write_id = ?)";
		return {
			statements: [
				S(`UPDATE reimbursements SET status = 'withdrawn', write_id = ? WHERE req_id = ? AND book_id = ? AND requester_email = ? AND status = 'review'`,
					w.id, req, w.book, me.email),
				...logged(w, did, [req, w.id], { table: "reimbursements", key: req, action: "update", before: { status: "review" }, after: { status: "withdrawn" } }),
			],
			check: async () => ((await one(db, "SELECT write_id FROM reimbursements WHERE req_id = ?", req))?.write_id === w.id ? "saved" : "unchanged"),
			staff: true,
		};
	},
	async "reimb/approve"(db, me, body, w) {
		const req = id(body.reqId), event = optId(body.eventId), item = optId(body.itemId);
		let grant = optId(body.grantId);
		if (bad(req, grant, event, item)) return { error: "bad_request" };
		// A SORF item someone bought with their own money: the payout counts as that item's purchase.
		if (item != null) {
			const it = await one(db, "SELECT grant_id FROM grant_items WHERE item_id = ? AND book_id = ? AND decision = 'approved'", item, w.book);
			if (!it) return { error: "bad_request" };
			grant = it.grant_id;
		}
		const requester = (await one(db, "SELECT requester_email FROM reimbursements WHERE req_id = ? AND book_id = ?", req, w.book))?.requester_email ?? null;
		const own = me.isMe(requester);
		const did = "EXISTS (SELECT 1 FROM reimbursements WHERE req_id = ? AND write_id = ?)";
		return {
			statements: [
				S(`UPDATE reimbursements SET status = 'approved', grant_id = ?, grant_item_id = ?, event_id = ?, decided_by = ?, decided_at = ?, write_id = ?
					WHERE req_id = ? AND book_id = ? AND status = 'review' AND requester_email = ? AND ${links(w, grant, event)[0]}`,
					grant, item, event, w.by, w.at, w.id, req, w.book, requester, ...links(w, grant, event)[1]),
				...logged(w, did, [req, w.id], { table: "reimbursements", key: req, action: "update", before: { status: "review" }, after: { status: "approved", grant_id: grant, grant_item_id: item, event_id: event, ...(own ? { self_approved: true } : {}) } }),
			],
			check: async () => ((await one(db, "SELECT write_id FROM reimbursements WHERE req_id = ?", req))?.write_id === w.id ? "saved" : "unchanged"),
		};
	},
	async "reimb/reject"(db, me, body, w) {
		const req = id(body.reqId), note = text(body.note, 200);
		if (bad(req, note)) return { error: "bad_request" };
		const did = "EXISTS (SELECT 1 FROM reimbursements WHERE req_id = ? AND write_id = ?)";
		return {
			statements: [
				S(`UPDATE reimbursements SET status = 'rejected', decision_note = ?, decided_by = ?, decided_at = ?, write_id = ?
					WHERE req_id = ? AND book_id = ? AND status IN ('review', 'approved')
					AND NOT EXISTS (SELECT 1 FROM entries WHERE reimbursement_id = ? AND voided_at IS NULL)`, note, w.by, w.at, w.id, req, w.book, req),
				...logged(w, did, [req, w.id], { table: "reimbursements", key: req, action: "update", after: { status: "rejected" }, reason: note }),
			],
			check: async () => ((await one(db, "SELECT write_id FROM reimbursements WHERE req_id = ?", req))?.write_id === w.id ? "saved" : "unchanged"),
		};
	},
	async "reimb/pay"(db, me, body, w) {
		const req = id(body.reqId), account = id(body.accountId), seen = cents(body.seenCents);
		const version = typeof body.seenVersion === "string" && body.seenVersion.length <= 64 ? body.seenVersion : undefined;
		if (bad(req, account, seen, version) || !isDate(body.occurredOn) || !CLIENT_ID.test(body.clientId ?? "")) return { error: "bad_request" };
		const r = await one(db, "SELECT * FROM reimbursements WHERE req_id = ? AND book_id = ?", req, w.book);
		if (!r) return { error: "no_request", code: 404 };
		// The request as it was on the treasurer's screen (its version: any change to it makes a new one) is what is
		// booked; if it changed since, in amount or anything else, nothing is written.
		if (r.cents !== seen || r.write_id !== version) return { status: "changed_elsewhere", code: 409 };
		return {
			// The money leaves on the day it was actually sent; one live payout per request.
			statements: addEntry(w, { client_id: body.clientId, account_id: account, source: "reimbursement", occurred_on: body.occurredOn,
				category: r.category, merchant: r.merchant, purpose: `${r.purpose} (정산 · ${r.requester_name})`, cents: -r.cents,
				receipt_key: r.receipt_key, linked_grant_id: r.grant_id, grant_item_id: r.grant_item_id, event_id: r.event_id, reimbursement_id: req },
			"NOT EXISTS (SELECT 1 FROM entries WHERE reimbursement_id = ? AND voided_at IS NULL) AND EXISTS (SELECT 1 FROM reimbursements WHERE req_id = ? AND status = 'approved' AND cents = ? AND write_id IS ?)",
			[req, req, seen, version]),
			clientId: body.clientId,
			refused: async () => ((await one(db, "SELECT write_id FROM reimbursements WHERE req_id = ?", req))?.write_id !== version ? "changed_elsewhere" : "not_payable"),
		};
	},
	async "reimb/pay-many"(db, me, body, w) {
		// Several approved requests paid at once (one Zelle to one person, say): each still gets its own payout
		// entry, written in one batch. If any of them changed since the screen showed it, nothing is written.
		const list = Array.isArray(body.items) && body.items.length >= 1 && body.items.length <= 60 ? body.items : undefined;
		if (bad(list) || new Set(list.map((x) => x?.reqId)).size !== list.length || new Set(list.map((x) => x?.clientId)).size !== list.length) return { error: "bad_request" };
		const plans = [];
		for (const x of list) {
			const plan = await ACTIONS["reimb/pay"](db, me, { ...x, accountId: body.accountId, occurredOn: body.occurredOn }, w);
			if (plan.error || plan.status) return plan;
			plans.push(plan);
		}
		return {
			statements: plans.flatMap((p) => p.statements),
			check: async () => ((await all(db, "SELECT COUNT(*) AS n FROM entries WHERE write_id = ? AND source = 'reimbursement'", w.id))[0].n ? "saved" : "not_payable"),
			count: async () => (await all(db, "SELECT COUNT(*) AS n FROM entries WHERE write_id = ? AND source = 'reimbursement'", w.id))[0].n,
		};
	},
	async "reimb/unpay"(db, me, body, w) {
		// Puts the books right after 송금 완료 was tapped by mistake. It doesn't move any money back.
		const req = id(body.reqId), reason = text(body.reason, 200);
		if (bad(req, reason)) return { error: "bad_request" };
		return {
			statements: voidEntries(w, "source = 'reimbursement' AND reimbursement_id = ?", [req], reason, `reimb:${req}`),
			check: async () => ((await one(db, "SELECT 1 AS x FROM entries WHERE void_write_id = ?", w.id)) ? "voided" : "unchanged"),
		};
	},
	// --- closing a month --------------------------------------------------------------
	async "month/lock"(db, me, body, w) {
		const month = typeof body.month === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(body.month) ? body.month : undefined;
		if (bad(month)) return { error: "bad_month" };
		return {
			statements: [
				// Only when every account has an up-to-date check for this month, with its statement kept
				// and any difference explained (the same rule as closeProblems, here in the write itself).
				S(`INSERT INTO month_locks (book_id, month, locked_at, locked_by) SELECT ?, ?, ?, ? WHERE ${ALL_CHECKED}
					ON CONFLICT (book_id, month) DO NOTHING`, w.book, month, w.at, w.by, w.book, monthEnd(month)),
				S(`INSERT INTO changes (book_id, at, by, table_name, row_key, action, write_id) SELECT ?, ?, ?, 'month_locks', ?, 'insert', ?
					WHERE EXISTS (SELECT 1 FROM month_locks WHERE book_id = ? AND month = ? AND locked_at = ? AND locked_by = ?)`, w.book, w.at, w.by, month, w.id, w.book, month, w.at, w.by),
			],
			check: async () => ((await one(db, "SELECT locked_at, locked_by FROM month_locks WHERE book_id = ? AND month = ?", w.book, month))?.locked_at === w.at ? "saved" : "not_ready"),
		};
	},
	async "month/unlock"(db, me, body, w) {
		// Only the president opens a closed month again, with a reason.
		if (me.role !== "president") return { error: "president_only", code: 403 };
		const month = typeof body.month === "string" && /^\d{4}-\d{2}$/.test(body.month) ? body.month : undefined, reason = text(body.reason, 200);
		if (bad(month, reason)) return { error: "bad_month" };
		const row = await one(db, "SELECT locked_at, locked_by FROM month_locks WHERE book_id = ? AND month = ?", w.book, month);
		if (!row) return { status: "unchanged" };
		return {
			statements: [
				S(`INSERT INTO changes (book_id, at, by, table_name, row_key, action, before_json, reason, write_id) VALUES (?, ?, ?, 'month_locks', ?, 'delete', ?, ?, ?)`,
					w.book, w.at, w.by, month, json(row), reason, w.id),
				S("DELETE FROM month_locks WHERE book_id = ? AND month = ?", w.book, month),
			],
			result: { status: "saved" },
		};
	},

	// --- events and budget -----------------------------------------------------------
	async "event/create"(db, me, body, w) {
		const name = text(body.name, 60);
		const date = body.eventDate == null || body.eventDate === "" ? null : isDate(body.eventDate) ? body.eventDate : undefined;
		if (bad(name, date) || !CLIENT_ID.test(body.clientId ?? "")) return { error: "bad_event" };
		const did = "EXISTS (SELECT 1 FROM events WHERE client_id = ? AND write_id = ?)";
		return {
			statements: [
				S("INSERT INTO events (book_id, client_id, name, event_date, write_id) VALUES (?, ?, ?, ?, ?) ON CONFLICT (client_id) DO NOTHING", w.book, body.clientId, name, date, w.id),
				...logged(w, did, [body.clientId, w.id], { table: "events", key: body.clientId, action: "insert", after: { name, event_date: date } }),
			],
			result: { status: "saved" },
		};
	},
	async "event/edit"(db, me, body, w) {
		const event = id(body.eventId), name = text(body.name, 60);
		const date = body.eventDate == null || body.eventDate === "" ? null : isDate(body.eventDate) ? body.eventDate : undefined;
		if (bad(event, name, date)) return { error: "bad_event" };
		const before = await one(db, "SELECT name, event_date FROM events WHERE event_id = ? AND book_id = ? AND cancelled_at IS NULL", event, w.book);
		if (!before) return { error: "no_event", code: 404 };
		const did = "EXISTS (SELECT 1 FROM events WHERE event_id = ? AND write_id = ?)";
		return {
			statements: [
				S("UPDATE events SET name = ?, event_date = ?, write_id = ? WHERE event_id = ? AND cancelled_at IS NULL", name, date, w.id, event),
				...logged(w, did, [event, w.id], { table: "events", key: event, action: "update", before, after: { name, event_date: date } }),
			],
			result: { status: "saved" },
		};
	},
	async "event/cancel"(db, me, body, w) {
		const event = id(body.eventId);
		if (bad(event)) return { error: "bad_event" };
		const did = "EXISTS (SELECT 1 FROM events WHERE event_id = ? AND write_id = ?)";
		return {
			statements: [
				S(`UPDATE events SET cancelled_at = ?, write_id = ? WHERE event_id = ? AND book_id = ? AND cancelled_at IS NULL
					AND NOT EXISTS (SELECT 1 FROM entries WHERE event_id = ?) AND NOT EXISTS (SELECT 1 FROM reimbursements WHERE event_id = ?)
					AND NOT EXISTS (SELECT 1 FROM charges WHERE event_id = ? AND cancelled_at IS NULL)`,
					w.at, w.id, event, w.book, event, event, event),
				...logged(w, did, [event, w.id], { table: "events", key: event, action: "void" }),
			],
			check: async () => ((await one(db, "SELECT write_id FROM events WHERE event_id = ?", event))?.write_id === w.id ? "cancelled" : "has_history"),
		};
	},
	async "budget/set"(db, me, body, w) {
		const dir = ["income", "expense"].includes(body.direction) ? body.direction : undefined;
		const list = dir === "income" ? INCOME_CATEGORIES.concat(["회비", "SORF 지원금"]) : EXPENSE_CATEGORIES;
		const category = list.includes(body.category) ? body.category : undefined;
		const amount = body.cents == null ? null : cents(body.cents, 0);
		if (bad(dir, category, amount)) return { error: "bad_budget" };
		const before = await one(db, "SELECT cents FROM budgets WHERE book_id = ? AND direction = ? AND category = ?", w.book, dir, category);
		const log = [S(`INSERT INTO changes (book_id, at, by, table_name, row_key, action, before_json, after_json, write_id) VALUES (?, ?, ?, 'budgets', ?, 'update', ?, ?, ?)`,
			w.book, w.at, w.by, `${dir}:${category}`, json(before ? { cents: before.cents } : null), json(amount == null ? null : { cents: amount }), w.id)];
		if ((before?.cents ?? null) === amount) return { status: "unchanged" };
		return {
			statements: [
				...log,
				amount == null
					? S("DELETE FROM budgets WHERE book_id = ? AND direction = ? AND category = ?", w.book, dir, category)
					: S(`INSERT INTO budgets (book_id, direction, category, cents, write_id) VALUES (?, ?, ?, ?, ?)
						ON CONFLICT (book_id, direction, category) DO UPDATE SET cents = excluded.cents, write_id = excluded.write_id`, w.book, dir, category, amount, w.id),
			],
			result: { status: "saved" },
		};
	},
};
Object.assign(ACTIONS, ACTIONS_MORE);

// --- club charges (agenda 8-1) ------------------------------------------------------------
// A charge (an official dinner the club collects for, ...) with one line per person and their
// own amount. Money moves only when the treasurer confirms a payment: one live income entry per
// line (source 'direct', charge_line_id), refunds as spending on the same line, never more than
// was paid. A member's "송금했어요" (pay_reports) is settled by that payment or turned down.

/** The lines as the page sent them: names unique, a member or player at most once; with `split`, the total split evenly. */
function chargeLines(list, split) {
	if (!Array.isArray(list) || list.length < 1 || list.length > 120) return undefined;
	const rows = list.map((m) => ({ name: text(m?.name, 40), member: ref(m?.memberRef, MEMBER_REF), player: ref(m?.playerId, PLAYER_REF),
		cents: split == null ? cents(m?.cents) : 1 }));
	if (rows.some((r) => bad(r.name, r.member, r.player, r.cents))) return undefined;
	const unique = (vals) => new Set(vals).size === vals.length;
	if (!unique(rows.map((r) => r.name)) || !unique(rows.map((r) => r.member).filter(Boolean)) || !unique(rows.map((r) => r.player).filter(Boolean))) return undefined;
	if (split != null) {
		const parts = splitEven(split, rows.length);
		if (!parts) return undefined;
		rows.forEach((r, i) => { r.cents = parts[i]; });
	}
	return rows;
}
const LIVE_CHARGE = "EXISTS (SELECT 1 FROM charges WHERE charge_id = ? AND book_id = ? AND cancelled_at IS NULL)";
const LINE_PAID = "EXISTS (SELECT 1 FROM entries WHERE charge_line_id = ? AND voided_at IS NULL AND cents > 0)";
const LINE_MONEY = "EXISTS (SELECT 1 FROM entries WHERE charge_line_id = ? AND voided_at IS NULL)";
const LINE_REPORT = "EXISTS (SELECT 1 FROM pay_reports WHERE charge_line_id = ? AND state = 'open')";
/** A line of this book with its charge. */
const lineOf = (db, line, book) => one(db, `SELECT l.line_id, l.charge_id, l.name, l.cents, l.waived, c.title, c.category, c.event_id, c.cancelled_at
	FROM charge_lines l JOIN charges c ON c.charge_id = l.charge_id WHERE l.line_id = ? AND c.book_id = ?`, line, book);
const optDate = (v) => (v == null || v === "" ? null : isDate(v) ? v : undefined);

const CHARGE_ACTIONS = {
	async "charge/create"(db, me, body, w) {
		const title = text(body.title, 60), payNote = text(body.payNote, 300, false), event = optId(body.eventId), due = optDate(body.dueOn);
		const category = body.category == null ? "행사 수입" : INCOME_CATEGORIES.includes(body.category) ? body.category : undefined;
		const split = body.splitCents == null ? null : cents(body.splitCents);
		const lines = bad(split) ? undefined : chargeLines(body.lines, split);
		if (bad(title, payNote, event, due, category, split, lines) || !CLIENT_ID.test(body.clientId ?? "")) return { error: "bad_charge" };
		const people = await resolvePeople(w, lines);
		if (people.error) return { error: people.error, code: people.error === "no_member" ? 404 : 400 };
		const [cond, condParams] = links(w, null, event);
		const did = "EXISTS (SELECT 1 FROM charges WHERE client_id = ? AND write_id = ?)";
		return {
			statements: [
				S(`INSERT INTO charges (book_id, client_id, title, due_on, pay_note, category, event_id, created_at, created_by, write_id)
					SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${cond} ON CONFLICT (client_id) DO NOTHING`,
					w.book, body.clientId, title, due, payNote, category, event, w.at, w.by, w.id, ...condParams),
				// The lines go in only with the charge this batch made, so a resend adds nothing.
				...people.rows.map((l, i) => S(`INSERT INTO charge_lines (charge_id, name, member_ref, player_id, cents, sort_order, write_id)
					SELECT charge_id, ?, ?, ?, ?, ?, ? FROM charges WHERE client_id = ? AND write_id = ?`, l.name, l.member, l.player, l.cents, i, w.id, body.clientId, w.id)),
				...logged(w, did, [body.clientId, w.id], { table: "charges", key: body.clientId, action: "insert",
					after: { title, due_on: due, category, event_id: event, lines: lines.map((l) => ({ name: l.name, cents: l.cents })) } }),
			],
			check: async () => ((await one(db, "SELECT 1 AS x FROM charges WHERE client_id = ? AND book_id = ?", body.clientId, w.book)) ? "saved" : "refused"),
		};
	},
	async "charge/edit"(db, me, body, w) {
		// Name, due date and how to send: what the people charged read. Amounts are per line.
		const charge = id(body.chargeId), title = text(body.title, 60), payNote = text(body.payNote, 300, false), due = optDate(body.dueOn);
		if (bad(charge, title, payNote, due)) return { error: "bad_charge" };
		const before = await one(db, "SELECT title, due_on, pay_note FROM charges WHERE charge_id = ? AND book_id = ? AND cancelled_at IS NULL", charge, w.book);
		if (!before) return { error: "no_charge", code: 404 };
		const after = { title, due_on: due, pay_note: payNote };
		if (Object.keys(after).every((k) => after[k] === before[k])) return { status: "unchanged" };
		const did = "EXISTS (SELECT 1 FROM charges WHERE charge_id = ? AND write_id = ?)";
		return {
			statements: [
				S(`UPDATE charges SET title = ?, due_on = ?, pay_note = ?, write_id = ?
					WHERE charge_id = ? AND cancelled_at IS NULL AND title = ? AND due_on IS ? AND pay_note IS ?`,
					title, due, payNote, w.id, charge, before.title, before.due_on, before.pay_note),
				...logged(w, did, [charge, w.id], { table: "charges", key: charge, action: "update", before, after }),
			],
			check: async () => ((await one(db, "SELECT write_id FROM charges WHERE charge_id = ?", charge))?.write_id === w.id ? "saved" : "changed_elsewhere"),
		};
	},
	async "charge/cancel"(db, me, body, w) {
		// Nobody owes it any more; what was paid stays booked (a refund is its own step).
		// Not while a member's "송금했어요" waits: that is settled first.
		const charge = id(body.chargeId), reason = text(body.reason, 200);
		if (bad(charge, reason)) return { error: "bad_charge" };
		if (!(await one(db, "SELECT 1 AS x FROM charges WHERE charge_id = ? AND book_id = ? AND cancelled_at IS NULL", charge, w.book))) return { error: "no_charge", code: 404 };
		const did = "EXISTS (SELECT 1 FROM charges WHERE charge_id = ? AND write_id = ?)";
		return {
			statements: [
				S(`UPDATE charges SET cancelled_at = ?, cancelled_by = ?, cancel_reason = ?, write_id = ? WHERE charge_id = ? AND cancelled_at IS NULL
					AND NOT EXISTS (SELECT 1 FROM pay_reports r JOIN charge_lines l ON l.line_id = r.charge_line_id WHERE l.charge_id = ? AND r.state = 'open')`,
					w.at, w.by, reason, w.id, charge, charge),
				...logged(w, did, [charge, w.id], { table: "charges", key: charge, action: "void", reason }),
			],
			check: async () => ((await one(db, "SELECT write_id FROM charges WHERE charge_id = ?", charge))?.write_id === w.id ? "cancelled" : "report_open"),
		};
	},
	async "charge/line-add"(db, me, body, w) {
		const charge = id(body.chargeId), lines = chargeLines(body.lines, null);
		if (bad(charge, lines)) return { error: "bad_charge" };
		const people = await resolvePeople(w, lines);
		if (people.error) return { error: people.error, code: people.error === "no_member" ? 404 : 400 };
		const did = "EXISTS (SELECT 1 FROM charge_lines WHERE charge_id = ? AND write_id = ?)";
		// From this batch's own log row, which nothing changes later.
		const added = async () => (await one(db, "SELECT json_array_length(after_json) AS n FROM changes WHERE write_id = ? AND table_name = 'charge_lines'", w.id))?.n ?? 0;
		return {
			statements: [
				// Someone already on the charge (by name, member or player) is skipped; the log names only who went in.
				...people.rows.map((l) => S(`INSERT INTO charge_lines (charge_id, name, member_ref, player_id, cents, sort_order, write_id)
					SELECT ?, ?, ?, ?, ?, COALESCE((SELECT MAX(sort_order) FROM charge_lines WHERE charge_id = ?), -1) + 1, ?
					WHERE ${LIVE_CHARGE} AND NOT EXISTS (SELECT 1 FROM charge_lines WHERE charge_id = ? AND (name = ? OR member_ref = ? OR player_id = ?))`,
					charge, l.name, l.member, l.player, l.cents, charge, w.id, charge, w.book, charge, l.name, l.member, l.player)),
				S(`INSERT INTO changes (book_id, at, by, table_name, row_key, action, after_json, write_id)
					SELECT ?, ?, ?, 'charge_lines', ?, 'insert',
						(SELECT json_group_array(json_object('name', name, 'cents', cents)) FROM (SELECT name, cents FROM charge_lines WHERE charge_id = ? AND write_id = ? ORDER BY sort_order)), ?
					WHERE ${did}`, w.book, w.at, w.by, String(charge), charge, w.id, w.id, charge, w.id),
			],
			// How many went in, so the page can say who was already there.
			check: async () => ((await added()) ? "saved" : (await one(db, `SELECT 1 AS x WHERE ${LIVE_CHARGE}`, charge, w.book)) ? "already_listed" : "charge_cancelled"),
			count: added,
		};
	},
	async "charge/line-amount"(db, me, body, w) {
		// Only before any money on the line. A "송금했어요" made at the old amount stays, shown with both amounts.
		const line = id(body.lineId), amount = cents(body.cents);
		if (bad(line, amount)) return { error: "bad_charge" };
		const row = await lineOf(db, line, w.book);
		if (!row) return { error: "no_line", code: 404 };
		const did = "EXISTS (SELECT 1 FROM charge_lines WHERE line_id = ? AND write_id = ?)";
		return {
			statements: [
				S(`UPDATE charge_lines SET cents = ?, write_id = ? WHERE line_id = ? AND cents = ? AND cents <> ? AND NOT ${LINE_MONEY} AND ${LIVE_CHARGE}`,
					amount, w.id, line, row.cents, amount, line, row.charge_id, w.book),
				...logged(w, did, [line, w.id], { table: "charge_lines", key: line, action: "update", before: { cents: row.cents }, after: { cents: amount } }),
			],
			check: async () => ((await one(db, "SELECT write_id FROM charge_lines WHERE line_id = ?", line))?.write_id === w.id ? "saved"
				: (await one(db, `SELECT 1 AS x WHERE ${LINE_MONEY}`, line)) ? "already_paid" : "changed_elsewhere"),
		};
	},
	async "charge/line-waive"(db, me, body, w) {
		const line = id(body.lineId);
		if (bad(line) || typeof body.waived !== "boolean") return { error: "bad_charge" };
		const row = await lineOf(db, line, w.book);
		if (!row) return { error: "no_line", code: 404 };
		const v = body.waived ? 1 : 0;
		const did = "EXISTS (SELECT 1 FROM charge_lines WHERE line_id = ? AND write_id = ?)";
		return {
			statements: [
				S(`UPDATE charge_lines SET waived = ?, write_id = ? WHERE line_id = ? AND waived <> ? AND NOT ${LINE_MONEY} AND NOT ${LINE_REPORT} AND ${LIVE_CHARGE}`,
					v, w.id, line, v, line, line, row.charge_id, w.book),
				...logged(w, did, [line, w.id], { table: "charge_lines", key: line, action: "update", before: { waived: !body.waived }, after: { waived: body.waived } }),
			],
			check: async () => ((await one(db, "SELECT write_id FROM charge_lines WHERE line_id = ?", line))?.write_id === w.id ? "saved"
				: (await one(db, `SELECT 1 AS x WHERE ${LINE_REPORT}`, line)) ? "report_open" : "unchanged"),
		};
	},
	async "charge/line-remove"(db, me, body, w) {
		// Only someone added by mistake: no money and no "송금했어요" on the line, ever.
		const line = id(body.lineId);
		if (bad(line)) return { error: "bad_charge" };
		const row = await lineOf(db, line, w.book);
		if (!row) return { error: "no_line", code: 404 };
		const history = "(EXISTS (SELECT 1 FROM entries WHERE charge_line_id = ?) OR EXISTS (SELECT 1 FROM pay_reports WHERE charge_line_id = ?))";
		if (await one(db, `SELECT 1 AS x WHERE ${history}`, line, line)) return { status: "has_history", code: 409 };
		return {
			statements: [
				S(`INSERT INTO changes (book_id, at, by, table_name, row_key, action, before_json, write_id)
					SELECT ?, ?, ?, 'charge_lines', ?, 'delete', ?, ? WHERE NOT ${history}`, w.book, w.at, w.by, String(line), json({ name: row.name, cents: row.cents, charge: row.title }), w.id, line, line),
				S(`DELETE FROM charge_lines WHERE line_id = ? AND NOT ${history}`, line, line, line),
			],
			check: async () => ((await one(db, "SELECT 1 AS x FROM charge_lines WHERE line_id = ?", line)) ? "has_history" : "removed"),
		};
	},
	async "charge/pay"(db, me, body, w) {
		return CHARGE_ACTIONS["charge/pay-many"](db, me, { ...body, lines: [{ lineId: body.lineId, clientId: body.clientId, seenCents: body.seenCents }] }, w);
	},
	async "charge/pay-many"(db, me, body, w) {
		// The money for these lines arrived (seen in the account): one income entry each, at the amount the screen
		// showed. All of them or none: if anyone on the list was paid, waived, changed amount or had their charge
		// cancelled since, nothing is written.
		const account = id(body.accountId), how = method(body.payMethod), note = text(body.note, 200, false);
		const list = payList(body.lines, "lineId");
		if (bad(account, how, note, list) || !isDate(body.occurredOn)) return { error: "bad_charge" };
		const ids = jsonList(list.map((m) => m.lineId));
		const rows = await all(db, `SELECT l.line_id, l.name, l.cents, c.title, c.category, c.event_id FROM charge_lines l JOIN charges c ON c.charge_id = l.charge_id
			WHERE c.book_id = ? AND l.line_id IN (SELECT value FROM json_each(?))`, w.book, ids);
		if (rows.length !== list.length) return { error: "no_line", code: 404 };
		const by = new Map(rows.map((r) => [r.line_id, r]));
		if (list.some((m) => by.get(m.lineId).cents !== m.seenCents)) return { status: "changed_elsewhere", code: 409 };
		// Checked again inside every INSERT, over the whole list, leaving out what this batch itself wrote: so the
		// first INSERT passes exactly when all do.
		const gate = `NOT EXISTS (SELECT 1 FROM json_each(?) j LEFT JOIN charge_lines l ON l.line_id = json_extract(j.value, '$[0]')
			LEFT JOIN charges c ON c.charge_id = l.charge_id AND c.book_id = ?
			WHERE c.charge_id IS NULL OR c.cancelled_at IS NOT NULL OR l.waived <> 0 OR l.cents <> json_extract(j.value, '$[1]')
			OR EXISTS (SELECT 1 FROM entries e WHERE e.charge_line_id = l.line_id AND e.voided_at IS NULL AND e.cents > 0 AND e.write_id IS NOT ?)) AND ${FRESH_IDS}`;
		const gateParams = [jsonList(list.map((m) => [m.lineId, m.seenCents])), w.book, w.id, jsonList(list.map((m) => m.clientId)), w.id];
		const why = async () => {
			const dated = await dateRefusal(db, w, account, body.occurredOn);
			if (dated) return dated;
			const now = await all(db, `SELECT l.line_id, l.waived, c.cancelled_at, ${LINE_PAID.replace("?", "l.line_id")} AS paid
				FROM charge_lines l JOIN charges c ON c.charge_id = l.charge_id WHERE c.book_id = ? AND l.line_id IN (SELECT value FROM json_each(?))`, w.book, ids);
			if (now.length === list.length && now.every((r) => r.paid)) return "already_paid";
			if (await one(db, "SELECT 1 AS x FROM json_each(?) k JOIN entries x ON x.client_id = k.value", jsonList(list.map((m) => m.clientId)))) return "client_conflict";
			if (list.length > 1) return "not_all";
			return now[0]?.paid ? "already_paid" : now[0]?.cancelled_at ? "charge_cancelled" : now[0]?.waived ? "waived" : "changed_elsewhere";
		};
		return {
			statements: list.flatMap((m) => {
				const r = by.get(m.lineId);
				return [
					...addEntry(w, { client_id: m.clientId, account_id: account, source: "direct", occurred_on: body.occurredOn, category: r.category,
						purpose: `${r.title} · ${r.name}`, cents: m.seenCents, charge_line_id: m.lineId, event_id: r.event_id, pay_method: how, note, proof: "payment" },
					gate, gateParams),
					closeReport(w, "charge_line_id", m.lineId, m.clientId),
				];
			}),
			...(list.length === 1 ? { clientId: list[0].clientId, refused: why } : {
				check: async () => ((await one(db, "SELECT 1 AS x FROM entries WHERE write_id = ? AND charge_line_id IS NOT NULL", w.id)) ? "saved" : await why()),
				count: async () => (await all(db, "SELECT COUNT(*) AS n FROM entries WHERE write_id = ? AND charge_line_id IS NOT NULL", w.id))[0].n,
			}),
		};
	},
	async "charge/unpay"(db, me, body, w) {
		// The president takes back a confirmation (wrong person, money never came): the very payment their screen
		// showed (entryId), so an old dialog never takes back a payment booked again since. Not while a refund on it stands.
		const line = id(body.lineId), entry = id(body.entryId), reason = text(body.reason, 200);
		if (bad(line, entry, reason)) return { error: "bad_charge" };
		if (!(await lineOf(db, line, w.book))) return { error: "no_line", code: 404 };
		return {
			statements: voidEntries(w, `entry_id = ? AND source = 'direct' AND charge_line_id = ? AND cents > 0
				AND NOT EXISTS (SELECT 1 FROM entries x WHERE x.charge_line_id = entries.charge_line_id AND x.voided_at IS NULL AND x.cents < 0)`,
			[entry, line], reason, `charge:${line}`),
			check: async () => ((await one(db, "SELECT 1 AS x FROM entries WHERE void_write_id = ?", w.id)) ? "voided"
				: (await one(db, "SELECT 1 AS x FROM entries WHERE charge_line_id = ? AND voided_at IS NULL AND cents < 0", line)) ? "has_refund" : "changed_elsewhere"),
		};
	},
	async "charge/refund"(db, me, body, w) {
		// Money sent back to the person on a paid line (the dinner cost less, they couldn't come, ...): spending on
		// the same line, against the very payment the screen showed (paymentId), all refunds together never more than it.
		const line = id(body.lineId), payment = id(body.paymentId), account = id(body.accountId), amount = cents(body.cents), how = method(body.payMethod), note = text(body.note, 200, false);
		if (bad(line, payment, account, amount, how, note) || !isDate(body.occurredOn) || !CLIENT_ID.test(body.clientId ?? "")) return { error: "bad_charge" };
		const row = await lineOf(db, line, w.book);
		if (!row) return { error: "no_line", code: 404 };
		const live = "EXISTS (SELECT 1 FROM entries WHERE entry_id = ? AND charge_line_id = ? AND voided_at IS NULL AND cents > 0)";
		return {
			statements: addEntry(w, { client_id: body.clientId, account_id: account, source: "direct", occurred_on: body.occurredOn,
				category: row.category === "행사 수입" ? "행사·모임" : "기타 지출", purpose: `환불 · ${row.title} · ${row.name}`, cents: -amount,
				charge_line_id: line, event_id: row.event_id, pay_method: how, note, proof: "payment" },
			`${live} AND (SELECT COALESCE(SUM(-cents), 0) FROM entries WHERE charge_line_id = ? AND voided_at IS NULL AND cents < 0) + ?
				<= (SELECT cents FROM entries WHERE entry_id = ?)`, [payment, line, line, amount, payment]),
			clientId: body.clientId,
			refused: async () => ((await one(db, `SELECT 1 AS x WHERE ${live}`, payment, line)) ? "too_much" : "changed_elsewhere"),
		};
	},
	async "report/reject"(db, me, body, w) {
		// The money isn't there (or isn't right): the member's "송금했어요" is turned down with a reason they will see.
		const report = id(body.reportId), reason = text(body.reason, 200);
		if (bad(report, reason)) return { error: "bad_report" };
		if (!(await one(db, "SELECT 1 AS x FROM pay_reports WHERE report_id = ? AND book_id = ?", report, w.book))) return { error: "no_report", code: 404 };
		const did = "EXISTS (SELECT 1 FROM pay_reports WHERE report_id = ? AND write_id = ?)";
		return {
			statements: [
				S(`UPDATE pay_reports SET state = 'rejected', closed_at = ?, closed_by = ?, reason = ?, write_id = ? WHERE report_id = ? AND state = 'open'`,
					w.at, w.by, reason, w.id, report),
				...logged(w, did, [report, w.id], { table: "pay_reports", key: report, action: "update", after: { state: "rejected" }, reason }),
			],
			check: async () => ((await one(db, "SELECT write_id FROM pay_reports WHERE report_id = ?", report))?.write_id === w.id ? "saved" : "changed_elsewhere"),
		};
	},
};
Object.assign(ACTIONS, CHARGE_ACTIONS);


// Who may use this page. Changing the list is the president's alone; it needs no book.
const PEOPLE_ACTIONS = {
	async "people/add"(db, me, body, w) {
		// Someone with no email (a former board member who is owed money, say) goes in by name only, so a
		// request can be filed for them. Their key can never be a sign-in email, so they can't log in; an
		// email can be put on them later (people/set-email). Always staff.
		const noEmail = body.noEmail === true;
		const email = noEmail ? `${NO_EMAIL}${crypto.randomUUID()}`
			: typeof body.email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email.trim()) && body.email.trim().length <= 120 ? body.email.trim().toLowerCase() : undefined;
		const name = text(body.name, 40), role = noEmail ? "staff" : ["president", "treasurer", "staff"].includes(body.role) ? body.role : undefined;
		if (bad(email, name, role)) return { error: "bad_person" };
		const row = await one(db, "SELECT disabled_at FROM people WHERE email = ?", email);
		if (row && !row.disabled_at) return { status: "exists", code: 409 };
		if (noEmail && await one(db, "SELECT 1 AS x FROM people WHERE name = ? AND disabled_at IS NULL", name)) return { status: "exists", code: 409 };
		return {
			statements: [
				S(`INSERT INTO people (email, name, role, added_at) VALUES (?, ?, ?, ?)
					ON CONFLICT (email) DO UPDATE SET name = excluded.name, role = excluded.role, added_at = excluded.added_at, disabled_at = NULL`, email, name, role, w.at),
				S(`INSERT INTO changes (book_id, at, by, table_name, row_key, action, after_json, write_id) VALUES ('-', ?, ?, 'people', ?, 'insert', ?, ?)`,
					w.at, w.by, email, json({ name, role }), w.id),
			],
			result: { status: "saved" },
		};
	},
	async "people/set-email"(db, me, body, w) {
		// Puts a sign-in email on someone added by name only; their requests move with them.
		const old = typeof body.key === "string" && body.key.startsWith(NO_EMAIL) ? body.key : undefined;
		const email = typeof body.email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email.trim()) && body.email.trim().length <= 120 ? body.email.trim().toLowerCase() : undefined;
		if (bad(old, email)) return { error: "bad_person" };
		if (!(await one(db, "SELECT 1 AS x FROM people WHERE email = ?", old))) return { error: "no_person", code: 404 };
		if (await one(db, "SELECT 1 AS x FROM people WHERE email = ?", email)) return { status: "exists", code: 409 };
		const did = "EXISTS (SELECT 1 FROM people WHERE email = ? AND write_id = ?)";
		return {
			statements: [
				S("UPDATE people SET email = ?, write_id = ? WHERE email = ? AND NOT EXISTS (SELECT 1 FROM people WHERE email = ?)", email, w.id, old, email),
				S(`UPDATE reimbursements SET requester_email = ? WHERE requester_email = ? AND ${did}`, email, old, email, w.id),
				S(`INSERT INTO changes (book_id, at, by, table_name, row_key, action, before_json, after_json, write_id) SELECT '-', ?, ?, 'people', ?, 'update', ?, ?, ? WHERE ${did}`,
					w.at, w.by, email, json({ email: "(없음)" }), json({ email }), w.id, email, w.id),
			],
			result: { status: "saved" },
		};
	},
	async "people/update"(db, me, body, w) {
		const email = typeof body.email === "string" ? body.email.toLowerCase() : "";
		const row = await one(db, "SELECT name, role, disabled_at FROM people WHERE email = ?", email);
		if (!row) return { error: "no_person", code: 404 };
		const role = body.role == null ? row.role : ["president", "treasurer", "staff"].includes(body.role) ? body.role : undefined;
		const off = body.disabled === true;
		if (bad(role) || (email.startsWith(NO_EMAIL) && role !== "staff")) return { error: "bad_person" };
		const disabledAt = off ? (row.disabled_at ?? w.at) : row.disabled_at && !body.enable ? row.disabled_at : null;
		// Never leaves the list without an active president. Checked in the write itself, so two
		// presidents removing each other at the same moment can't both go through.
		const keeps = role === "president" && !disabledAt;
		return {
			statements: [
				S(`UPDATE people SET role = ?, disabled_at = ?, write_id = ? WHERE email = ? AND role = ? AND disabled_at IS ?
					AND (? OR EXISTS (SELECT 1 FROM people p WHERE p.role = 'president' AND p.disabled_at IS NULL AND p.email <> ?))`,
					role, disabledAt, w.id, email, row.role, row.disabled_at, keeps ? 1 : 0, email),
				S(`INSERT INTO changes (book_id, at, by, table_name, row_key, action, before_json, after_json, write_id)
					SELECT '-', ?, ?, 'people', ?, 'update', ?, ?, ? WHERE EXISTS (SELECT 1 FROM people WHERE email = ? AND write_id = ?)`,
					w.at, w.by, email, json({ role: row.role, disabled: !!row.disabled_at }), json({ role, disabled: !!disabledAt }), w.id, email, w.id),
			],
			check: async () => {
				const now = await one(db, "SELECT write_id, role, disabled_at FROM people WHERE email = ?", email);
				if (now.write_id === w.id) return "saved";
				return now.role === row.role && now.disabled_at === row.disabled_at && !keeps ? "last_president" : "changed_elsewhere";
			},
		};
	},
};

// Staff (not president / treasurer) may only send and withdraw their own requests.
const STAFF_ACTIONS = new Set(["reimb", "reimb/withdraw"]);
/** Cancelling anything booked in the ledger (an entry, a dues or a payout record): the president only (the club's decision). */
const PRESIDENT_ACTIONS = new Set(["entry/void", "dues/unpay", "reimb/unpay", "charge/unpay"]);

/**
 * Finance rights for a Google session's member, from the kicks-members rows of the
 * server's current semester: H → president, V or TR → treasurer, anyone else none.
 * `title` is the Korean name of the role shown on the page.
 */
async function sessionPerson(env, memberId) {
	const season = env.KICKS_CURRENT_SEASON;
	if (!/^(SP|FA)\d\d$/.test(season ?? "")) return null;
	const actor = await loadActorById(rows(env.MEMBERS_DB), memberId, season);
	if (!actor?.active) return null;
	const role = actor.roles.has("H") ? "president" : actor.roles.has("V") || actor.roles.has("TR") ? "treasurer" : null;
	if (!role) return null;
	const m = await env.MEMBERS_DB.prepare("SELECT display_name FROM members WHERE member_id = ?1").bind(memberId).first();
	// Every address this member has had: a request filed under an older one is still theirs —
	// except one that is now someone else's live address.
	const own = await rows(env.MEMBERS_DB).all(`SELECT e.email FROM member_emails e WHERE e.member_id = ?1
		AND NOT EXISTS (SELECT 1 FROM member_emails o WHERE o.email = e.email AND o.member_id <> ?1 AND o.removed_at IS NULL)`, memberId);
	return { name: m?.display_name ?? "", role, title: actor.roles.has("H") ? "회장" : actor.roles.has("V") ? "부회장" : "재무장", aliases: own.map((r) => r.email) };
}

// ---------------------------------------------------------------------------
// Receipts (private R2)
// ---------------------------------------------------------------------------

function sniff(bytes) {
	const b = new Uint8Array(bytes.slice(0, 12));
	if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
	if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
	if (String.fromCharCode(...b.slice(0, 4)) === "RIFF" && String.fromCharCode(...b.slice(8, 12)) === "WEBP") return "image/webp";
	return null;
}

// --- reading a receipt photo (Workers AI) ----------------------------------------
const READ_MODEL = "@cf/meta/llama-3.2-11b-vision-instruct";

/**
 * The Workers AI binding, or null. On localhost (`wrangler dev`) the binding still reaches the
 * club's real Workers AI, so it is off there unless FINANCE_AI_LOCAL is "1" (the tests set it,
 * with a stand-in AI). The live site is never on localhost, so it is unaffected.
 */
export function workersAi(request, env) {
	const { hostname } = new URL(request.url);
	if ((hostname === "localhost" || hostname === "127.0.0.1") && env.FINANCE_AI_LOCAL !== "1") return null;
	return env.AI ?? null;
}
const READ_PROMPT = `This is a photo of a receipt or a payment screenshot (bank app, Zelle, Venmo) for a university student club.
Reply with one JSON object only, no other text:
{"date":"YYYY-MM-DD or null","type":"expense or income","amount":number in US dollars (the total paid or received) or null,
"merchant":"store or person name or null","purpose":"what it was for, a few words, or null",
"category":"one of 코트, 장비, 행사·모임, 기타 지출, 스폰서, 행사 수입, 기타 수입, or null",
"method":"one of Zelle, Venmo, 현금, 카드, 수표, 계좌이체, 기타, or null","unsure":"in Korean, anything hard to read, or empty"}
Use null for anything you cannot read clearly. Never guess an amount.`;
/** One read of a photo. (The model's licence is accepted once by the president in Settings, not here.) */
export async function readReceipt(ai, bytes) {
	const out = await ai.run(READ_MODEL, { messages: [{ role: "user", content: READ_PROMPT }], image: [...bytes], max_tokens: 300 });
	const text = typeof out?.response === "string" ? out.response : typeof out === "string" ? out : JSON.stringify(out?.response ?? "");
	const m = text.match(/\{[\s\S]*\}/);
	return m ? JSON.parse(m[0]) : null;
}

// Receipts nothing points at, uploaded before the cutoff (a day ago). Params: cutoff.
const UNLINKED = `NOT EXISTS (SELECT 1 FROM entries WHERE receipt_key = r.receipt_key)
	AND NOT EXISTS (SELECT 1 FROM drafts WHERE receipt_key = r.receipt_key AND status = 'pending')
	AND NOT EXISTS (SELECT 1 FROM reimbursements WHERE receipt_key = r.receipt_key) AND r.created_at < ?`;
const oldEnough = () => new Date(Date.now() - 24 * 3600 * 1000).toISOString();

/** May this person see this receipt? President / treasurer, whoever uploaded it, or the requester it was filed with. */
async function canSeeReceipt(db, me, key) {
	if (FULL.has(me.role)) return true;
	return !!(await one(db, `SELECT 1 AS x FROM receipts WHERE receipt_key = ? AND uploaded_by = ?
		UNION SELECT 1 FROM reimbursements WHERE receipt_key = ? AND requester_email = ?`, key, me.email, key, me.email));
}

// ---------------------------------------------------------------------------
// CSV (internal only)
// ---------------------------------------------------------------------------

const csvCell = (v) => {
	const t = String(v ?? "");
	const safe = typeof v === "string" && /^[\s]*[=+@\-\t\r]/.test(t) ? `'${t}` : t; // no formulas when opened in a spreadsheet
	return `"${safe.replaceAll('"', '""')}"`;
};
const csv = (rows) => "﻿" + rows.map((r) => r.map(csvCell).join(",")).join("\r\n");
const dollars = (c) => (c / 100).toFixed(2);

export function ledgerCsv(data) {
	const account = new Map(data.accounts.map((a) => [a.account_id, a.name]));
	const grant = new Map(data.grants.map((g) => [g.grant_id, g.label]));
	return csv([
		["거래일", "계좌", "종류", "분류", "거래처", "내용", "결제 방법", "메모", "금액 USD", "상태", "SORF", "기록자", "기록 시각", "취소자", "취소 시각", "취소 이유"],
		...data.entries.map((e) => [e.occurred_on, account.get(e.account_id), e.source, e.category, e.merchant, e.purpose, e.pay_method ?? "", e.note ?? "", dollars(e.cents),
			e.voided_at ? "취소" : "유효", grant.get(e.grant_id ?? e.linked_grant_id) ?? "", e.recorded_by, e.recorded_at, e.voided_by ?? "", e.voided_at ?? "", e.void_reason ?? ""]),
	]);
}

export function summaryCsv(data) {
	const t = data.totals;
	return csv([
		["항목", "금액 USD"],
		["기초 잔액 (전체)", dollars(t.opening_cents)],
		...data.totals.income_by_category.map((r) => [`수입 · ${r.category}`, dollars(r.cents)]),
		["수입 합계", dollars(t.income_cents)],
		...data.totals.expense_by_category.map((r) => [`지출 · ${r.category}`, dollars(r.cents)]),
		["지출 합계", dollars(t.expense_cents)],
		["장부 잔액 (전체)", dollars(t.balance_cents)],
		...data.accounts.map((a) => [`잔액 · ${a.name}`, dollars(a.balance_cents)]),
		["승인된 미송금 정산", dollars(t.to_pay_cents)],
		...data.grants.filter((g) => !g.cancelled_at).map((g) => [`SORF · ${g.label} (신청 / 승인 / 구매 / 환급 받음 / 환급 대기)`,
			[g.requested_cents, g.approved_cents, g.bought_cents, g.received_cents, g.refund_waiting_cents].map(dollars).join(" / ")]),
	]);
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export async function onRequest({ request, env }) {
	const db = env.FINANCE_DB;
	if (!db) return respond({ unavailable: true }, 503);
	const url = new URL(request.url);
	const route = url.pathname.replace(/^\/api\/finance\/?/, "");
	// Its own Access app ("KICKS finance", anyone with a verified email may sign in), so its own
	// audience tag: a sign-in for the league app never opens this one, nor the other way round.
	// Who may see anything is decided only by the people table below.
	let who, person;
	try {
		who = await staffSignIn(request, env, (r, e) => accessEmail(r, { ...e, ACCESS_AUD: e.FINANCE_ACCESS_AUD }, e.FINANCE_DEV_EMAIL));
		if (!who) return respond({ error: "sign_in" }, 401);
		person = who.memberId ? await sessionPerson(env, who.memberId) : await one(db, "SELECT name, role FROM people WHERE email = ? AND disabled_at IS NULL", who.email);
	} catch {
		return respond({ unavailable: true }, 503);
	}
	if (!person) return respond({ error: "not_finance" }, 403);
	const email = who.email;
	const me = { email, name: person.name, role: person.role, ...(person.title ? { title: person.title } : {}) };
	// The addresses that are this same person (a session: all of the member's; Access: the one).
	const mine = new Set([email, ...(person.aliases ?? [])].map((x) => String(x).toLowerCase()));
	Object.defineProperty(me, "isMe", { value: (x) => typeof x === "string" && mine.has(x.toLowerCase()) });
	const full = FULL.has(me.role);

	if (request.method === "GET") {
		if (route === "me") {
			const books = (await all(db, "SELECT book_id FROM books ORDER BY created_at DESC")).map((b) => b.book_id);
			return respond({ ...me, books });
		}
		if (route === "receipt") {
			const key = url.searchParams.get("key") ?? "";
			if (!/^r\/[0-9a-f-]{36}$/.test(key) || !(await canSeeReceipt(db, me, key))) return respond({ error: "not_found" }, 404);
			const row = await one(db, "SELECT content_type FROM receipts WHERE receipt_key = ?", key);
			const obj = row && env.RECEIPTS ? await env.RECEIPTS.get(key) : null;
			if (!obj) return respond({ error: "not_found" }, 404);
			return new Response(obj.body, { headers: { ...NO_STORE, "Content-Type": row.content_type, "Content-Disposition": "inline" } });
		}
		if (route === "receipts/unlinked") {
			if (me.role !== "president") return respond({ error: "president_only" }, 403);
			const rows = await all(db, `SELECT receipt_key, uploaded_by, bytes, created_at FROM receipts r WHERE ${UNLINKED} ORDER BY created_at`, oldEnough());
			// Files left in storage with no record at all (a save that stopped halfway), a day old or more.
			const stray = [];
			if (env.RECEIPTS?.list) {
				const listed = await env.RECEIPTS.list({ prefix: "r/", limit: 1000 });
				for (const o of listed.objects ?? []) {
					const up = o.uploaded instanceof Date ? o.uploaded.toISOString() : String(o.uploaded ?? "");
					if (up && up < oldEnough() && !(await one(db, "SELECT 1 AS x FROM receipts WHERE receipt_key = ?", o.key))) {
						stray.push({ receipt_key: o.key, uploaded_by: null, bytes: o.size ?? null, created_at: up, no_record: true });
					}
				}
			}
			return respond({ receipts: [...rows, ...stray] });
		}
		if (route === "people") {
			if (!full) return respond({ error: "forbidden" }, 403);
			// Only the president, who keeps the list, sees the emails; the treasurer gets names, roles and a
			// row number to pick someone by when typing a request in for them.
			const rows = await all(db, "SELECT rowid AS person_id, email, name, role, added_at, disabled_at FROM people ORDER BY disabled_at IS NOT NULL, role, name");
			const tag = (p) => ({ is_me: me.isMe(p.email), name_only: p.email.startsWith(NO_EMAIL) });
			if (me.role === "president") return respond({ people: rows.map((p) => ({ ...p, ...tag(p) })) });
			return respond({ people: rows.map(({ email, ...p }) => ({ ...p, ...tag({ email }) })) });
		}
		if (route === "members") {
			// Who a charge or dues line can be for in My KICKS: the club's active members this semester, with the
			// league player each is linked to. Names and ids only; president / treasurer only.
			if (!full) return respond({ error: "forbidden" }, 403);
			const season = env.KICKS_CURRENT_SEASON;
			if (!env.MEMBERS_DB || !/^(SP|FA)\d\d$/.test(season ?? "")) return respond({ members: [] });
			try {
				const found = await env.MEMBERS_DB.prepare(`SELECT m.member_id, m.display_name AS name,
					(SELECT p.player_id FROM member_players p WHERE p.member_id = m.member_id AND p.unlinked_at IS NULL) AS player_id
					FROM members m JOIN member_terms t ON t.member_id = m.member_id AND t.season = ?1 AND t.status = 'active'
					WHERE m.purged_at IS NULL ORDER BY m.display_name`).bind(season).all();
				return respond({ members: found.results ?? [] });
			} catch {
				return respond({ unavailable: true }, 503);
			}
		}
		const book = url.searchParams.get("book") ?? "";
		if (!BOOK_ID.test(book)) return respond({ error: "bad_book" }, 400);
		if (route === "mine") {
			const rows = await all(db, `SELECT req_id, purchase_date, merchant, purpose, category, cents, receipt_key, status, decision_note, created_at,
				(SELECT occurred_on FROM entries WHERE reimbursement_id = r.req_id AND voided_at IS NULL) AS paid_on
				FROM reimbursements r WHERE book_id = ? AND requester_email = ? ORDER BY req_id DESC`, book, email);
			return respond({ book, requests: rows.map((r) => ({ ...r, stage: r.paid_on ? "paid" : r.status === "approved" ? "to_pay" : r.status })) });
		}
		if (!full) return respond({ error: "forbidden" }, 403);
		if (route === "book") {
			const data = await readBook(db, book);
			if (!data) return respond({ error: "no_book" }, 404);
			// The change log is for the president only; the treasurer's book comes without it.
			return respond(me.role === "president" ? data : { ...data, changes: [] });
		}
		if (route === "export") {
			const data = await readBook(db, book);
			const type = url.searchParams.get("type");
			if (!data || !["ledger", "summary"].includes(type)) return respond({ error: "not_found" }, 404);
			const name = `${book}-${type === "ledger" ? "ledger" : "summary"}.csv`;
			return new Response(type === "ledger" ? ledgerCsv(data) : summaryCsv(data), {
				headers: { ...NO_STORE, "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${name}"` },
			});
		}
		return respond({ error: "not_found" }, 404);
	}
	if (request.method !== "POST") return respond({ error: "method" }, 405);

	// Blocks cross-site forms/fetches, not a determined caller forging HTTP headers.
	const site = request.headers.get("Sec-Fetch-Site");
	if (request.headers.get("Origin") !== url.origin || request.headers.get("X-Kicks-Finance") !== "1" || (site && site !== "same-origin")) {
		return respond({ error: "origin" }, 403);
	}
	const at = new Date().toISOString();

	if (route === "receipt") {
		if (!env.RECEIPTS) return respond({ unavailable: true }, 503);
		const declared = Number(request.headers.get("Content-Length") ?? 0);
		if (declared > MAX_RECEIPT) return respond({ error: "too_big" }, 413);
		const bytes = await request.arrayBuffer();
		if (!bytes.byteLength || bytes.byteLength > MAX_RECEIPT) return respond({ error: "too_big" }, 413);
		const type = sniff(bytes);
		if (!type) return respond({ error: "not_image" }, 415);
		const key = `r/${crypto.randomUUID()}`;
		await env.RECEIPTS.put(key, bytes, { httpMetadata: { contentType: type } });
		await db.prepare("INSERT INTO receipts (receipt_key, uploaded_by, content_type, bytes, created_at) VALUES (?, ?, ?, ?, ?)")
			.bind(key, email, type, bytes.byteLength, at).run();
		return respond({ status: "saved", key });
	}

	if (route === "ai/agree") {
		// The president, having read the model's licence, accepts it once for this account (Workers AI asks for it).
		if (me.role !== "president") return respond({ error: "president_only" }, 403);
		const ai = workersAi(request, env);
		if (!ai) return respond({ status: "ai_unavailable" });
		try { await ai.run(READ_MODEL, { prompt: "agree" }); } catch { return respond({ status: "ai_failed" }); }
		return respond({ status: "saved" });
	}

	if (route === "draft/read") {
		// Reads a draft's photo with Cloudflare's AI (Workers AI) and fills only the draft's empty fields;
		// the treasurer still checks every one. At most FINANCE_AI_DAILY reads a day (default 30), so it
		// stays inside the free daily allowance; past that it says so and the fields are typed by hand.
		if (!full) return respond({ error: "forbidden" }, 403);
		let body; try { body = JSON.parse(await request.text()); } catch { return respond({ error: "body" }, 400); }
		const draftId = id(body?.draftId);
		if (!draftId || !BOOK_ID.test(body?.book ?? "")) return respond({ error: "bad_draft" }, 400);
		const ai = workersAi(request, env);
		if (!ai) return respond({ status: "ai_unavailable" });
		const d = await one(db, "SELECT * FROM drafts WHERE draft_id = ? AND book_id = ? AND status = 'pending'", draftId, body.book);
		if (!d?.receipt_key) return respond({ status: "no_photo" }, 409);
		const obj = await env.RECEIPTS?.get(d.receipt_key);
		if (!obj) return respond({ status: "no_photo" }, 409);
		const day = at.slice(0, 10), cap = Number(env.FINANCE_AI_DAILY ?? 30);
		const took = await db.prepare(`INSERT INTO ai_reads (day, count) VALUES (?, 1)
			ON CONFLICT (day) DO UPDATE SET count = count + 1 WHERE count < ?`).bind(day, cap).run();
		if (!took.meta?.changes) return respond({ status: "ai_limit" });
		const bytes = new Uint8Array(await new Response(obj.body).arrayBuffer());
		let read;
		try { read = await readReceipt(ai, bytes); }
		catch (e) { return respond({ status: /agree|licen[cs]e/i.test(String(e?.message ?? e)) ? "ai_licence" : "ai_failed" }); }
		const fill = {
			occurred_on: isDate(read?.date) ? read.date : null,
			direction: ["income", "expense"].includes(read?.type) ? read.type : null,
			cents: typeof read?.amount === "number" && read.amount > 0 && read.amount < 1_000_000 ? Math.round(read.amount * 100) : null,
			merchant: typeof read?.merchant === "string" ? read.merchant.trim().slice(0, 80) || null : null,
			purpose: typeof read?.purpose === "string" ? read.purpose.trim().slice(0, 120) || null : null,
			category: [...INCOME_CATEGORIES, ...EXPENSE_CATEGORIES].includes(read?.category) ? read.category : null,
			pay_method: PAY_METHODS.includes(read?.method) ? read.method : null,
		};
		const cols = Object.keys(fill);
		const note = ["자동으로 읽음: 사진과 꼭 비교하세요", typeof read?.unsure === "string" && read.unsure.trim() ? read.unsure.trim().slice(0, 120) : null].filter(Boolean).join(" · ");
		// Only empty fields are filled, so nothing typed by hand is ever replaced; which ones came from the photo is noted.
		const filled = cols.filter((c) => fill[c] != null && d[c] == null);
		let sources = {}; try { sources = JSON.parse(d.sources ?? "{}") ?? {}; } catch {}
		for (const c of filled) sources[c] = "photo";
		await db.prepare(`UPDATE drafts SET ${cols.map((c) => `${c} = COALESCE(${c}, ?)`).join(", ")}, sources = ?,
			flags = CASE WHEN flags IS NULL OR flags = '' THEN ? ELSE flags || ' · ' || ? END
			WHERE draft_id = ? AND status = 'pending'`).bind(...cols.map((c) => fill[c]), JSON.stringify(sources), note, note, draftId).run();
		return respond({ status: "saved", filled });
	}

	if (route === "receipt/delete") {
		// A photo no entry or request points at (an upload whose request was resent, a form left half done), a day old or more.
		if (me.role !== "president") return respond({ error: "president_only" }, 403);
		let body; try { body = JSON.parse(await request.text()); } catch { return respond({ error: "body" }, 400); }
		const key = typeof body?.key === "string" && /^r\/[0-9a-f-]{36}$/.test(body.key) ? body.key : null;
		if (!key) return respond({ error: "bad_key" }, 400);
		const row = await one(db, "SELECT 1 AS x FROM receipts WHERE receipt_key = ?", key);
		if (row) {
			// The record goes first, in one statement that checks nothing points at it; then the file.
			const gone = await db.prepare(`DELETE FROM receipts WHERE receipt_key = ? AND ${UNLINKED.replaceAll("r.receipt_key", "receipts.receipt_key").replace("r.created_at", "receipts.created_at")}`).bind(key, oldEnough()).run();
			if (!gone.meta?.changes) return respond({ status: "in_use" }, 409);
		}
		// A file whose record is already gone (this, or an earlier try that stopped before the file) is just removed.
		await env.RECEIPTS?.delete(key);
		await db.prepare("INSERT INTO changes (book_id, at, by, table_name, row_key, action, write_id) VALUES ('-', ?, ?, 'receipts', ?, 'delete', ?)").bind(at, email, key, crypto.randomUUID()).run();
		return respond({ status: "removed" });
	}

	const action = ACTIONS[route] ?? PEOPLE_ACTIONS[route];
	if (!action) return respond({ error: "not_found" }, 404);
	if (!full && !STAFF_ACTIONS.has(route)) return respond({ error: "forbidden" }, 403);
	if ((PEOPLE_ACTIONS[route] || PRESIDENT_ACTIONS.has(route)) && me.role !== "president") return respond({ error: "president_only" }, 403);
	const text0 = await request.text();
	if (text0.length > 20_000) return respond({ error: "body" }, 413);
	let body;
	try { body = JSON.parse(text0); } catch { return respond({ error: "body" }, 400); }
	if (!body || typeof body !== "object") return respond({ error: "body" }, 400);
	const w = { id: crypto.randomUUID(), at, by: email, book: body.book, membersDb: env.MEMBERS_DB ?? null, rows: new Map() };
	if (route !== "book/create" && !PEOPLE_ACTIONS[route]) {
		if (!BOOK_ID.test(body.book ?? "") || !(await one(db, "SELECT 1 AS x FROM books WHERE book_id = ?", body.book))) return respond({ error: "no_book" }, 404);
	}
	const plan = await action(db, me, body, w);
	if (plan.error) return respond({ error: plan.error }, plan.code ?? 400);
	if (plan.status) return respond({ status: plan.status }, plan.code ?? 200);
	await run(db, plan.statements);
	// A write that touched nothing because its month is closed says so.
	const lockedFor = async (...dates) => {
		for (const d of dates.filter((x) => typeof x === "string")) {
			if (await one(db, "SELECT 1 AS x FROM month_locks WHERE book_id = ? AND month = substr(?, 1, 7)", w.book, d)) return true;
		}
		return false;
	};
	const entryDate = async () => (await one(db, `SELECT occurred_on FROM entries WHERE entry_id = ?
		OR (dues_member_id = ? AND voided_at IS NULL) OR (reimbursement_id = ? AND voided_at IS NULL) OR (charge_line_id = ? AND voided_at IS NULL AND cents > 0) LIMIT 1`,
		body.entryId ?? -1, body.memberId ?? -1, body.reqId ?? -1, body.lineId ?? -1))?.occurred_on ?? null;
	if (plan.clientId) {
		const row = await one(db, `SELECT write_id, book_id, account_id, source, occurred_on, cents, dues_member_id, reimbursement_id, charge_line_id, voided_at
			FROM entries WHERE client_id = ?`, plan.clientId);
		if (row?.write_id === w.id) return respond({ status: "saved" });
		if (row) {
			// A resend is the same booking: anything else under that client id is not this request's.
			const meant = w.rows.get(plan.clientId);
			const same = meant && ["book_id", "account_id", "source", "occurred_on", "cents", "dues_member_id", "reimbursement_id", "charge_line_id"]
				.every((k) => (row[k] ?? null) === (meant[k] ?? null));
			if (!same) return respond({ status: "client_conflict" }, 409);
			return row.voided_at ? respond({ status: "changed_elsewhere" }, 409) : respond({ status: "already_saved" });
		}
		if (await lockedFor(body.occurredOn)) return respond({ status: "month_locked" }, 409);
		if (body.occurredOn && body.accountId && (await one(db, "SELECT 1 AS x FROM money_accounts WHERE account_id = ? AND opening_on > ?", body.accountId, body.occurredOn))) return respond({ status: "before_start" }, 409);
		if (body.occurredOn && (await one(db, "SELECT 1 AS x FROM books WHERE book_id = ? AND ends_on <= ?", w.book, body.occurredOn))) return respond({ status: "after_end" }, 409);
		return respond({ status: (typeof plan.refused === "function" ? await plan.refused() : plan.refused) ?? "refused" }, 409);
	}
	if (plan.check) {
		const status = await plan.check();
		if (!["saved", "voided", "cancelled"].includes(status) && await lockedFor(body.occurredOn, body.next?.occurred_on, await entryDate())) return respond({ status: "month_locked" }, 409);
		const extra = plan.count ? { count: await plan.count() } : {};
		return respond({ status, ...extra }, ["saved", "voided", "cancelled"].includes(status) ? 200 : 409);
	}
	return respond(plan.result ?? { status: "saved" });
}
