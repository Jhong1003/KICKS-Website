// Club charges (agenda 8-1) and members' "송금했어요" reports in /api/finance, through the real
// Worker entry, against SQLite with migrations-finance applied (one transaction per batch, as D1)
// and a members database with migrations-members applied, holding made-up people only.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../worker/index.js";
import { splitEven } from "../src/lib/settle/split.js";

const schema = (dir) => readdirSync(new URL(dir, import.meta.url)).filter((f) => f.endsWith(".sql")).sort()
	.map((f) => readFileSync(new URL(`${dir}${f}`, import.meta.url), "utf8")).join("\n");
const B = "SP27", OPENED = "2026-12-01";
const M1 = "M_AAAAAAAAAAAAAAA1", M2 = "M_AAAAAAAAAAAAAAA2", GONE = "M_AAAAAAAAAAAAAAA9";

function d1(sql) {
	const db = new DatabaseSync(":memory:");
	db.exec("PRAGMA foreign_keys = ON");
	db.exec(sql);
	const statement = (q, args = []) => ({
		// D1 takes at most 100 bound values per statement; SQLite here would take far more.
		bind: (...next) => { if (next.length > 100) throw new Error(`${next.length} bound values: D1 takes 100`); return statement(q, next); },
		async first() { return db.prepare(q).get(...args) ?? null; },
		async all() { return { results: db.prepare(q).all(...args) }; },
		async run() { const { changes } = db.prepare(q).run(...args); return { meta: { changes: Number(changes) } }; },
		runSync() { return db.prepare(q).run(...args); },
	});
	return {
		raw: db,
		prepare: (q) => statement(q),
		/** Runs once right before the next batch: another screen's write landing between the read and the batch. */
		onBatch: null,
		async batch(list) {
			if (this.onBatch) { const f = this.onBatch; this.onBatch = null; f(db); }
			db.exec("BEGIN");
			try { const out = list.map((s) => s.runSync()); db.exec("COMMIT"); return out; }
			catch (e) { db.exec("ROLLBACK"); throw e; }
		},
	};
}

const LOCAL = "http://localhost:8787";
const as = (env, email) => async (path, body) => {
	const init = body ? { method: "POST", body: JSON.stringify(body), headers: { Origin: LOCAL, "X-Kicks-Finance": "1", "Content-Type": "application/json" } } : {};
	const res = await worker.fetch(new Request(`${LOCAL}/api/finance/${path}`, init), { ...env, FINANCE_DEV_EMAIL: email });
	return { status: res.status, data: await res.json() };
};
let n = 0;
const cid = () => `charge-${String(++n).padStart(6, "0")}`;

async function setup() {
	const fin = d1(schema("../migrations-finance/"));
	fin.raw.exec(`INSERT INTO people (email, name, role, added_at) VALUES ('pres@x.com', '회장', 'president', 'x'), ('treas@x.com', '회계', 'treasurer', 'x'), ('staff@x.com', '임원', 'staff', 'x')`);
	const mem = d1(schema("../migrations-members/"));
	mem.raw.exec(`INSERT INTO members (member_id, display_name, created_at, created_by) VALUES
		('${M1}', '다', 'x', 'setup'), ('${M2}', '라', 'x', 'setup');
		INSERT INTO member_terms (member_id, season, status, changed_at, changed_by) VALUES ('${M1}', 'SP27', 'active', 'x', 'setup'), ('${M2}', 'FA26', 'active', 'x', 'setup');
		INSERT INTO member_players (member_id, player_id, linked_at, linked_by, write_id) VALUES ('${M1}', 'P007', 'x', 'setup', 'w1');`);
	const env = { FINANCE_DB: fin, MEMBERS_DB: mem, KICKS_CURRENT_SEASON: "SP27", ASSETS: { fetch() { throw Error("no assets"); } } };
	const treas = as(env, "treas@x.com"), pres = as(env, "pres@x.com"), staff = as(env, "staff@x.com");
	assert.equal((await treas("book/create", { book: B, defaultDues: 3000, accounts: [{ name: "개인 계좌", opening: 100000, openingOn: OPENED }] })).data.status, "saved");
	const book = async () => (await pres(`book?book=${B}`)).data;
	const account = (await book()).accounts[0].account_id;
	const pay = { book: B, accountId: account, occurredOn: "2027-02-10", payMethod: "Zelle" };
	/** A member's "송금했어요", as My KICKS will write it (that side comes with the My KICKS tab). */
	const report = (col, lineId, member = M1, cents = 1000) => fin.raw.prepare(`INSERT INTO pay_reports (book_id, client_id, ${col}, member_ref, cents, reported_at)
		VALUES (?, ?, ?, ?, ?, '2027-02-09T00:00:00Z')`).run(B, cid(), lineId, member, cents);
	return { env, fin, treas, pres, staff, book, account, pay, report };
}

test("an even split adds up to the total; the extra cents go to the first people", () => {
	assert.deepEqual(splitEven(1000, 3), [334, 333, 333]);
	assert.deepEqual(splitEven(1001, 3), [334, 334, 333]);
	assert.deepEqual(splitEven(900, 3), [300, 300, 300]);
	for (const [t, k] of [[1, 1], [7, 7], [12345, 17], [99999, 120]]) assert.equal(splitEven(t, k).reduce((s, c) => s + c, 0), t);
	assert.equal(splitEven(2, 3), null, "nobody is charged 0");
	assert.equal(splitEven(0, 1), null);
	assert.equal(splitEven(10.5, 2), null);
});

test("a charge: split evenly, made once, each line paid once at its own amount into the ledger", async () => {
	const { treas, book, pay, staff } = await setup();
	const ev = await treas("event/create", { book: B, clientId: cid(), name: "개강 회식", eventDate: "2027-02-08" });
	assert.equal(ev.data.status, "saved");
	const eventId = (await book()).events[0].event_id;
	const make = { book: B, clientId: cid(), title: "개강 회식", dueOn: "2027-02-15", payNote: "Zelle로 보내 주세요", eventId, splitCents: 10000,
		lines: [{ name: "가", playerId: "P001" }, { name: "나", playerId: "P002" }, { name: "다", memberRef: M1, playerId: "P007" }] };
	assert.equal((await treas("charge/create", make)).data.status, "saved");
	assert.equal((await treas("charge/create", make)).data.status, "saved", "the same request again");
	let b = await book();
	assert.equal(b.charges.length, 1, "made once");
	const c = b.charges[0];
	assert.deepEqual(c.lines.map((l) => l.cents), [3334, 3333, 3333]);
	assert.equal(c.total_cents, 10000);
	assert.equal(b.todo.charges_unpaid, 3);
	assert.equal(b.totals.income_cents, 0, "nothing is money until it is confirmed");
	// Checks on what goes in.
	assert.equal((await treas("charge/create", { ...make, clientId: cid(), lines: [{ name: "가", memberRef: "M_NOBODYNOBODYNOBO" }] })).status, 404, "an unknown member");
	assert.equal((await treas("charge/create", { ...make, clientId: cid(), splitCents: 2 })).data.error, "bad_charge", "nobody is charged 0");
	assert.equal((await treas("charge/create", { ...make, clientId: cid(), lines: [{ name: "가", cents: 100 }, { name: "가", cents: 100 }], splitCents: null })).data.error, "bad_charge");
	assert.equal((await staff("charge/create", { ...make, clientId: cid() })).status, 403, "staff can't");

	const [ga, na] = c.lines;
	const first = { ...pay, lineId: ga.line_id, clientId: cid(), seenCents: 3334 };
	assert.equal((await treas("charge/pay", first)).data.status, "saved");
	assert.equal((await treas("charge/pay", first)).data.status, "already_saved");
	const again = await treas("charge/pay", { ...first, clientId: cid() });
	assert.equal(again.status, 409);
	assert.equal(again.data.status, "already_paid");
	b = await book();
	const e = b.entries.find((x) => x.charge_line_id === ga.line_id);
	assert.equal(e.cents, 3334);
	assert.equal(e.category, "행사 수입");
	assert.equal(e.event_id, eventId);
	assert.equal(b.totals.income_cents, 3334);
	assert.equal(b.events[0].income_cents, 3334, "counted for the event");
	assert.equal(b.charges[0].lines[0].status, "paid");
	// An amount changes only before any money; then the line is paid at the new amount.
	assert.equal((await treas("charge/line-amount", { book: B, lineId: ga.line_id, cents: 100 })).data.status, "already_paid");
	assert.equal((await treas("charge/line-amount", { book: B, lineId: na.line_id, cents: 4000 })).data.status, "saved");
	const mixed = await treas("charge/pay-many", { ...pay, lines: [{ lineId: na.line_id, clientId: cid(), seenCents: 4000 }, { lineId: ga.line_id, clientId: cid(), seenCents: 3334 }] });
	assert.deepEqual([mixed.status, mixed.data.status], [409, "not_all"], "someone already paid: nobody is booked");
	assert.equal((await treas("charge/pay", { ...pay, lineId: na.line_id, clientId: cid(), seenCents: 3333 })).data.status, "changed_elsewhere", "the old amount on the screen");
	assert.equal((await treas("charge/pay-many", { ...pay, lines: [{ lineId: na.line_id, clientId: cid(), seenCents: 4000 }] })).data.status, "saved");
	b = await book();
	assert.equal(b.entries.find((x) => x.charge_line_id === na.line_id).cents, 4000);
	assert.equal(b.totals.income_cents, 7334);
	// The ledger's own fix and cancel never touch a charge's payment.
	const fields = ["occurred_on", "account_id", "cents", "category", "merchant", "purpose", "linked_grant_id", "event_id", "receipt_key", "pay_method", "note", "proof"];
	const seen = Object.fromEntries(fields.map((f) => [f, e[f] ?? null]));
	assert.equal((await treas("entry/edit", { book: B, entryId: e.entry_id, seen, next: { ...seen, cents: 1 }, reason: "x" })).data.status, "changed_elsewhere");
});

test("refunds: never more than was paid; the payment can't be taken back while a refund stands; the president only", async () => {
	const { treas, pres, book, pay, fin } = await setup();
	await treas("charge/create", { book: B, clientId: cid(), title: "종강 회식", lines: [{ name: "가", cents: 2500 }] });
	const line = (await book()).charges[0].lines[0];
	await treas("charge/pay", { ...pay, lineId: line.line_id, clientId: cid(), seenCents: 2500 });
	const paymentId = () => fin.raw.prepare("SELECT entry_id FROM entries WHERE charge_line_id = ? AND cents > 0 AND voided_at IS NULL").get(line.line_id)?.entry_id;
	const refund = { ...pay, lineId: line.line_id, paymentId: paymentId(), cents: 1000, occurredOn: "2027-02-12" };
	assert.equal((await treas("charge/refund", { ...refund, clientId: cid() })).data.status, "saved");
	const tooMuch = await treas("charge/refund", { ...refund, cents: 1501, clientId: cid() });
	assert.equal(tooMuch.status, 409);
	assert.equal(tooMuch.data.status, "too_much");
	let b = await book();
	const back = b.entries.find((x) => x.charge_line_id === line.line_id && x.cents < 0);
	assert.equal(back.cents, -1000);
	assert.equal(back.category, "행사·모임");
	assert.equal(b.totals.balance_cents, 100000 + 2500 - 1000);
	assert.equal(b.charges[0].lines[0].refunded_cents, 1000);
	assert.equal(b.charges[0].received_cents, 1500);
	const unpay = { book: B, lineId: line.line_id, entryId: paymentId(), reason: "잘못 누름" };
	assert.equal((await treas("charge/unpay", unpay)).status, 403, "the president only");
	assert.equal((await pres("charge/unpay", unpay)).data.status, "has_refund");
	assert.equal((await pres("entry/void", { book: B, entryId: b.entries.find((x) => x.cents > 0 && x.charge_line_id).entry_id, reason: "x" })).data.status, "unchanged",
		"a charge's payment isn't cancelled from the ledger");
	assert.equal((await pres("entry/void", { book: B, entryId: back.entry_id, reason: "잘못 적음" })).data.status, "voided", "a refund is");
	assert.equal((await pres("charge/unpay", unpay)).data.status, "voided");
	b = await book();
	assert.equal(b.charges[0].lines[0].status, "unpaid");
	assert.equal(b.totals.balance_cents, 100000);
	// Paid again: an old cancel or refund dialog, made for the first payment, touches nothing.
	await treas("charge/pay", { ...pay, lineId: line.line_id, clientId: cid(), seenCents: 2500 });
	assert.equal((await pres("charge/unpay", unpay)).data.status, "changed_elsewhere", "the payment it was opened for is gone");
	assert.equal((await treas("charge/refund", { ...refund, clientId: cid() })).data.status, "changed_elsewhere");
	assert.equal((await book()).charges[0].lines[0].status, "paid");
	// Paid in full and refunded in full.
	await treas("charge/refund", { ...refund, paymentId: paymentId(), cents: 2500, clientId: cid() });
	assert.equal((await book()).charges[0].lines[0].status, "refunded");
});

test("송금했어요: shown on its line, settled by the payment in the same batch or turned down; it blocks waiving and cancelling", async () => {
	const { treas, book, pay, report, fin } = await setup();
	await treas("charge/create", { book: B, clientId: cid(), title: "MT", lines: [{ name: "가", cents: 1000 }, { name: "나", cents: 1000 }, { name: "다", cents: 1000, memberRef: M1 }] });
	let b = await book();
	const [ga, na, da] = b.charges[0].lines;
	report("charge_line_id", ga.line_id);
	report("charge_line_id", na.line_id, M2, 900);
	assert.throws(() => report("charge_line_id", ga.line_id), "one open report per line");
	b = await book();
	assert.equal(b.todo.reports_open, 2);
	assert.equal(b.charges[0].lines[0].report.cents, 1000);
	assert.equal(b.reports.find((r) => r.charge_line_id === na.line_id).line_cents, 1000, "the amount asked is shown next to the one reported");
	assert.equal(b.totals.income_cents, 0, "a report is never money");
	// Waiving or cancelling waits for the reports.
	assert.equal((await treas("charge/line-waive", { book: B, lineId: ga.line_id, waived: true })).data.status, "report_open");
	assert.equal((await treas("charge/cancel", { book: B, chargeId: b.charges[0].charge_id, reason: "취소" })).data.status, "report_open");
	assert.equal((await treas("charge/line-remove", { book: B, lineId: ga.line_id })).data.status, "has_history");
	// Confirmed by the payment.
	assert.equal((await treas("charge/pay", { ...pay, lineId: ga.line_id, clientId: cid(), seenCents: 1000 })).data.status, "saved");
	assert.equal(fin.raw.prepare("SELECT state, closed_by FROM pay_reports WHERE charge_line_id = ?").get(ga.line_id).state, "confirmed");
	// Turned down with a reason.
	const rid = (await book()).reports.find((r) => r.charge_line_id === na.line_id).report_id;
	assert.equal((await treas("report/reject", { book: B, reportId: rid, reason: "입금이 보이지 않아요" })).data.status, "saved");
	assert.equal((await treas("report/reject", { book: B, reportId: rid, reason: "다시" })).data.status, "changed_elsewhere");
	b = await book();
	assert.equal(b.todo.reports_open, 0);
	assert.equal(b.reports.find((r) => r.report_id === rid).reason, "입금이 보이지 않아요");
	// Now the charge can be cancelled: what was paid stays, the rest is no longer owed and can't be paid.
	assert.equal((await treas("charge/cancel", { book: B, chargeId: b.charges[0].charge_id, reason: "행사 취소" })).data.status, "cancelled");
	b = await book();
	assert.deepEqual(b.charges[0].lines.map((l) => l.status), ["paid", "cancelled", "cancelled"]);
	assert.equal(b.todo.charges_unpaid, 0);
	const late = await treas("charge/pay", { ...pay, lineId: da.line_id, clientId: cid(), seenCents: 1000 });
	assert.equal(late.status, 409);
	assert.equal(late.data.status, "charge_cancelled");
	assert.equal(b.totals.income_cents, 1000);
});

test("charges: adding people later, a line removed only without history, events in use stay", async () => {
	const { treas, book, pay } = await setup();
	await treas("event/create", { book: B, clientId: cid(), name: "MT", eventDate: "2027-03-01" });
	const eventId = (await book()).events[0].event_id;
	await treas("charge/create", { book: B, clientId: cid(), title: "MT", eventId, lines: [{ name: "가", cents: 1500 }] });
	const charge = (await book()).charges[0];
	assert.equal((await treas("charge/line-add", { book: B, chargeId: charge.charge_id, lines: [{ name: "나", cents: 1500 }, { name: "다", cents: 1200, memberRef: M1 }] })).data.status, "saved");
	assert.equal((await treas("charge/line-add", { book: B, chargeId: charge.charge_id, lines: [{ name: "가", cents: 1500 }] })).data.status, "already_listed", "already on it");
	let lines = (await book()).charges[0].lines;
	assert.deepEqual(lines.map((l) => l.name), ["가", "나", "다"]);
	assert.equal(lines[2].member_ref, M1);
	assert.equal((await treas("charge/line-remove", { book: B, lineId: lines[1].line_id })).data.status, "removed");
	await treas("charge/pay", { ...pay, lineId: lines[0].line_id, clientId: cid(), seenCents: 1500 });
	assert.equal((await treas("charge/line-remove", { book: B, lineId: lines[0].line_id })).data.status, "has_history");
	assert.equal((await treas("charge/edit", { book: B, chargeId: charge.charge_id, title: "봄 MT", dueOn: "2027-03-05", payNote: null })).data.status, "saved");
	assert.equal((await book()).charges[0].title, "봄 MT");
	assert.equal((await treas("event/cancel", { book: B, eventId })).data.status, "has_history", "a charge uses it");
	lines = (await book()).charges[0].lines;
	assert.equal(lines.length, 2);
});

test("dues: a line for a member who isn't a player; their 송금했어요 settled by the payment", async () => {
	const { treas, book, pay, report, fin } = await setup();
	assert.equal((await treas("dues/add", { book: B, members: [{ name: "가", playerId: "P001" }, { name: "다", memberRef: M1 }] })).data.status, "saved");
	assert.equal((await treas("dues/add", { book: B, members: [{ name: "라", memberRef: GONE }] })).status, 404, "an unknown member");
	let b = await book();
	const [ga, da] = b.dues;
	assert.equal(da.member_ref, M1);
	assert.equal((await treas("dues/link", { book: B, memberId: ga.member_id, memberRef: M2 })).data.error, "not_same_person", "a player's line goes only to that player's member");
	assert.equal((await treas("dues/add", { book: B, members: [{ name: "마" }] })).data.status, "saved");
	const ma = (await book()).dues.find((d) => d.name === "마");
	assert.equal((await treas("dues/link", { book: B, memberId: ma.member_id, memberRef: M2 })).data.status, "saved");
	assert.equal((await treas("dues/link", { book: B, memberId: ma.member_id, memberRef: M1 })).data.status, "member_taken", "one line per member");
	report("dues_member_id", da.member_id, M1, 3000);
	assert.equal((await treas("dues/link", { book: B, memberId: da.member_id, memberRef: null })).data.status, "report_open");
	assert.equal((await treas("dues/waive", { book: B, memberId: da.member_id, waived: true })).data.status, "report_open");
	b = await book();
	assert.equal(b.dues[1].report.cents, 3000);
	assert.equal((await treas("dues/pay", { ...pay, memberId: da.member_id, clientId: cid(), seenCents: 3000 })).data.status, "saved");
	assert.equal(fin.raw.prepare("SELECT state FROM pay_reports WHERE dues_member_id = ?").get(da.member_id).state, "confirmed");
	assert.equal((await book()).dues[1].report, null);
	assert.equal((await treas("dues/remove", { book: B, memberId: da.member_id })).data.status, "has_history");
});

test("members list: this semester's active members with their player, for president and treasurer only", async () => {
	const { treas, staff, env } = await setup();
	const r = await treas("members");
	assert.deepEqual(r.data.members, [{ member_id: M1, name: "다", player_id: "P007" }], "M2 isn't active this semester");
	assert.equal((await staff("members")).status, 403);
	const none = await as({ ...env, MEMBERS_DB: undefined }, "treas@x.com")("members");
	assert.deepEqual(none.data.members, []);
});

test("a payment is booked only as the screen showed it, all of a group or none, even when another write lands in between", async () => {
	const { treas, book, pay, fin, report } = await setup();
	await treas("charge/create", { book: B, clientId: cid(), title: "회식", lines: ["가", "나", "다"].map((name) => ({ name, cents: 2000 })) });
	await treas("dues/add", { book: B, members: [{ name: "가" }, { name: "나" }] });
	let b = await book();
	const [ga, na, da] = b.charges[0].lines, [dg, dn] = b.dues;
	const money = () => fin.raw.prepare("SELECT COUNT(*) AS n FROM entries").get().n;
	// The amount changes after the server read it and before the batch: nothing is booked, for a charge and for dues.
	fin.onBatch = (db) => db.prepare("UPDATE charge_lines SET cents = 3000 WHERE line_id = ?").run(ga.line_id);
	assert.equal((await treas("charge/pay", { ...pay, lineId: ga.line_id, clientId: cid(), seenCents: 2000 })).data.status, "changed_elsewhere");
	fin.onBatch = (db) => db.prepare("UPDATE dues_members SET cents = 1 WHERE member_id = ?").run(dg.member_id);
	assert.equal((await treas("dues/pay", { ...pay, memberId: dg.member_id, clientId: cid(), seenCents: 3000 })).data.status, "changed_elsewhere");
	assert.equal(money(), 0);
	// One line of a group waived or paid in between: nobody in the group is booked.
	fin.onBatch = (db) => db.prepare("UPDATE charge_lines SET waived = 1 WHERE line_id = ?").run(da.line_id);
	const group = await treas("charge/pay-many", { ...pay, lines: [{ lineId: na.line_id, clientId: cid(), seenCents: 2000 }, { lineId: da.line_id, clientId: cid(), seenCents: 2000 }] });
	assert.deepEqual([group.status, group.data.status], [409, "not_all"]);
	report("dues_member_id", dn.member_id, M1, 3000);
	fin.onBatch = (db) => db.prepare(`INSERT INTO entries (book_id, client_id, account_id, source, occurred_on, category, cents, dues_member_id, recorded_at, recorded_by)
		SELECT ?, 'other-screen-000', account_id, 'dues', '2027-02-10', '회비', 1, ?, 'x', 'treas@x.com' FROM money_accounts LIMIT 1`).run(B, dg.member_id);
	const dues = await treas("dues/pay-many", { ...pay, members: [{ memberId: dn.member_id, clientId: cid(), seenCents: 3000 }, { memberId: dg.member_id, clientId: cid(), seenCents: 1 }] });
	assert.deepEqual([dues.status, dues.data.status], [409, "not_all"]);
	assert.equal(money(), 1, "only the other screen's payment");
	assert.equal(fin.raw.prepare("SELECT state FROM pay_reports WHERE dues_member_id = ?").get(dn.member_id).state, "open", "a report closes only with its own payment");
	// The same request id twice in one group is refused before anything is read.
	const twice = cid();
	assert.equal((await treas("charge/pay-many", { ...pay, lines: [{ lineId: na.line_id, clientId: twice, seenCents: 2000 }, { lineId: ga.line_id, clientId: twice, seenCents: 3000 }] })).status, 400);
	assert.equal((await treas("dues/pay-many", { ...pay, members: [{ memberId: dn.member_id, clientId: twice, seenCents: 3000 }, { memberId: dg.member_id, clientId: twice, seenCents: 1 }] })).status, 400);
	assert.equal((await treas("charge/pay", { ...pay, lineId: na.line_id, clientId: cid() })).status, 400, "the amount seen is required");
	// What the screen shows now goes through, and each report closes with its own line.
	b = await book();
	assert.equal((await treas("charge/pay-many", { ...pay, lines: [{ lineId: ga.line_id, clientId: cid(), seenCents: 3000 }, { lineId: na.line_id, clientId: cid(), seenCents: 2000 }] })).data.count, 2);
	assert.equal((await treas("dues/pay", { ...pay, memberId: dn.member_id, clientId: cid(), seenCents: 3000 })).data.status, "saved");
	assert.equal(fin.raw.prepare("SELECT state FROM pay_reports WHERE dues_member_id = ?").get(dn.member_id).state, "confirmed");
	const logged = fin.raw.prepare("SELECT COUNT(*) AS n FROM changes WHERE table_name = 'entries' AND action = 'insert'").get().n;
	assert.equal(logged, 3, "one log row per payment booked, none for the refused ones");
});

test("one person, one line: a member and their linked player are the same person", async () => {
	const { treas, book } = await setup();
	const make = (lines) => treas("charge/create", { book: B, clientId: cid(), title: "회식", lines });
	assert.equal((await make([{ name: "다", playerId: "P007", cents: 100 }, { name: "다 (회원)", memberRef: M1, cents: 100 }])).data.error, "same_person");
	assert.equal((await make([{ name: "다", memberRef: M1, playerId: "P001", cents: 100 }])).data.error, "not_same_person", "a member with someone else's player");
	assert.equal((await make([{ name: "다", playerId: "P007", cents: 100 }, { name: "가", cents: 100 }])).data.status, "saved");
	let c = (await book()).charges[0];
	assert.equal(c.lines[0].member_ref, M1, "a player's line carries their member");
	const add = await treas("charge/line-add", { book: B, chargeId: c.charge_id, lines: [{ name: "다 다른 이름", memberRef: M1, cents: 100 }, { name: "나", cents: 100 }] });
	assert.deepEqual([add.data.status, add.data.count], ["saved", 1], "the member is already there as their player");
	c = (await book()).charges[0];
	assert.deepEqual(c.lines.map((l) => l.name), ["다", "가", "나"]);
	// Dues: the member's line takes their player too, so the player can't be added again.
	assert.equal((await treas("dues/add", { book: B, members: [{ name: "다", memberRef: M1 }] })).data.status, "saved");
	const again = await treas("dues/add", { book: B, members: [{ name: "다 선수", playerId: "P007" }] });
	assert.deepEqual([again.data.status, again.data.count], ["saved", 0]);
	assert.equal((await book()).dues[0].player_id, "P007");
});

test("a charge of 120 people goes through D1's limit of 100 bound values a statement", async () => {
	const { treas, book, pay, fin } = await setup();
	const lines = Array.from({ length: 120 }, (_, i) => ({ name: `사람${i + 1}` }));
	assert.equal((await treas("charge/create", { book: B, clientId: cid(), title: "큰 회식", splitCents: 120000, lines })).data.status, "saved");
	const c = (await book()).charges[0];
	assert.equal(c.lines.length, 120);
	const r = await treas("charge/pay-many", { ...pay, lines: c.lines.map((l) => ({ lineId: l.line_id, clientId: cid(), seenCents: l.cents })) });
	assert.deepEqual([r.data.status, r.data.count], ["saved", 120]);
	assert.equal((await book()).charges[0].received_cents, 120000);
	await treas("dues/add", { book: B, members: lines });
	const dues = (await book()).dues;
	assert.equal(dues.length, 120);
	const d = await treas("dues/pay-many", { ...pay, members: dues.map((x) => ({ memberId: x.member_id, clientId: cid(), seenCents: x.cents })) });
	assert.deepEqual([d.data.status, d.data.count], ["saved", 120]);
	// Adding people logs exactly who went in.
	const more = await treas("charge/line-add", { book: B, chargeId: c.charge_id, lines: [{ name: "사람1", cents: 500 }, { name: "새사람", cents: 500 }] });
	assert.equal(more.data.count, 1);
	const row = fin.raw.prepare("SELECT after_json FROM changes WHERE table_name = 'charge_lines' ORDER BY change_id DESC LIMIT 1").get();
	assert.deepEqual(JSON.parse(row.after_json), [{ name: "새사람", cents: 500 }]);
});

test("a request id already used, even by a voided entry, books nothing and is never taken for a resend", async () => {
	const { treas, pres, book, pay, fin } = await setup();
	await treas("charge/create", { book: B, clientId: cid(), title: "회식", lines: ["가", "나"].map((name) => ({ name, cents: 2000 })) });
	await treas("dues/add", { book: B, members: [{ name: "가" }, { name: "나" }] });
	let b = await book();
	const [ga, na] = b.charges[0].lines, [dg, dn] = b.dues;
	const entries = () => fin.raw.prepare("SELECT COUNT(*) AS n FROM entries").get().n;
	const logs = () => fin.raw.prepare("SELECT COUNT(*) AS n FROM changes").get().n;
	const revision = () => fin.raw.prepare("SELECT revision FROM books WHERE book_id = ?").get(B).revision;
	// A payment made and taken back: its request id stays with the voided entry.
	const x = cid(), y = cid();
	assert.equal((await treas("charge/pay", { ...pay, lineId: ga.line_id, clientId: x, seenCents: 2000 })).data.status, "saved");
	b = await book();
	assert.equal((await pres("charge/unpay", { book: B, lineId: ga.line_id, entryId: b.charges[0].lines[0].entry_id, reason: "잘못 누름" })).data.status, "voided");
	const [n0, l0, r0] = [entries(), logs(), revision()];
	const group = await treas("charge/pay-many", { ...pay, lines: [{ lineId: ga.line_id, clientId: x, seenCents: 2000 }, { lineId: na.line_id, clientId: y, seenCents: 2000 }] });
	assert.deepEqual([group.status, group.data.status], [409, "client_conflict"], "nobody in the group is booked");
	const dues = await treas("dues/pay-many", { ...pay, members: [{ memberId: dg.member_id, clientId: x, seenCents: 3000 }, { memberId: dn.member_id, clientId: cid(), seenCents: 3000 }] });
	assert.deepEqual([dues.status, dues.data.status], [409, "client_conflict"]);
	assert.deepEqual([entries(), logs(), revision()], [n0, l0, r0], "no entry, log row or revision bump");
	// A single booking under someone else's request id is not "already saved".
	const other = await treas("dues/pay", { ...pay, memberId: dg.member_id, clientId: x, seenCents: 3000 });
	assert.deepEqual([other.status, other.data.status], [409, "client_conflict"]);
	assert.equal((await treas("charge/pay", { ...pay, lineId: ga.line_id, clientId: x, seenCents: 2000 })).data.status, "changed_elsewhere", "the same booking, voided since");
	// A real resend is still recognised.
	const z = { ...pay, lineId: na.line_id, clientId: cid(), seenCents: 2000 };
	assert.equal((await treas("charge/pay", z)).data.status, "saved");
	assert.equal((await treas("charge/pay", z)).data.status, "already_saved");
	b = await book();
	const refund = { ...pay, lineId: na.line_id, paymentId: b.charges[0].lines[1].entry_id, cents: 500, occurredOn: "2027-02-12" };
	assert.equal((await treas("charge/refund", { ...refund, clientId: z.clientId })).data.status, "client_conflict", "a refund under the payment's request id");
});

test("group payments say why they were refused; undoing a dues link leaves the line as it was", async () => {
	const { treas, book, pay } = await setup();
	await treas("charge/create", { book: B, clientId: cid(), title: "회식", lines: ["가", "나"].map((name) => ({ name, cents: 2000 })) });
	const [ga, na] = (await book()).charges[0].lines;
	const early = await treas("charge/pay-many", { ...pay, occurredOn: "2026-11-01", lines: [ga, na].map((l) => ({ lineId: l.line_id, clientId: cid(), seenCents: 2000 })) });
	assert.equal(early.data.status, "before_start", "not 'someone changed'");
	// Linking a member doesn't take on their player, so undoing the link leaves the line as it was.
	await treas("dues/add", { book: B, members: [{ name: "바" }] });
	const ba = (await book()).dues[0];
	assert.equal((await treas("dues/link", { book: B, memberId: ba.member_id, memberRef: M1 })).data.status, "saved");
	assert.equal((await book()).dues[0].player_id, null);
	assert.equal((await treas("dues/add", { book: B, members: [{ name: "다 선수", playerId: "P007" }] })).data.count, 0, "still one line: M1's player resolves to M1");
	assert.equal((await treas("dues/link", { book: B, memberId: ba.member_id, memberRef: null })).data.status, "saved");
	assert.equal((await treas("dues/link", { book: B, memberId: ba.member_id, memberRef: M2 })).data.status, "saved", "another member can be linked after the undo");
});
