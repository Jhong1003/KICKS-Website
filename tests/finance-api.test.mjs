// /api/finance through the real Worker entry, against SQLite with
// migrations-finance applied (a D1 stand-in whose batch() is one transaction,
// as D1's is) and an in-memory stand-in for the private R2 receipts bucket.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../worker/index.js";

const MIGRATIONS = new URL("../migrations-finance/", import.meta.url);
const SCHEMA = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()
	.map((f) => readFileSync(new URL(f, MIGRATIONS), "utf8")).join("\n");
const B = "SP27";
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]);

function financeDb() {
	const db = new DatabaseSync(":memory:");
	db.exec("PRAGMA foreign_keys = ON");
	db.exec(SCHEMA);
	db.exec(`INSERT INTO people (email, name, role, added_at, disabled_at) VALUES
		('pres@x.com', '회장', 'president', 'x', NULL), ('treas@x.com', '회계', 'treasurer', 'x', NULL),
		('staff1@x.com', '임원1', 'staff', 'x', NULL), ('staff2@x.com', '임원2', 'staff', 'x', NULL),
		('gone@x.com', '전임', 'treasurer', 'x', '2027-01-01')`);
	const statement = (sql, args = []) => ({
		// D1 takes at most 100 bound values per statement; SQLite here would take far more.
		bind: (...next) => { if (next.length > 100) throw new Error(`${next.length} bound values: D1 takes 100`); return statement(sql, next); },
		async first() { return db.prepare(sql).get(...args) ?? null; },
		async all() { return { results: db.prepare(sql).all(...args) }; },
		async run() { const { changes } = db.prepare(sql).run(...args); return { meta: { changes: Number(changes) } }; },
		runSync() { return db.prepare(sql).run(...args); },
	});
	return {
		raw: db,
		prepare: (sql) => statement(sql),
		async batch(list) {
			db.exec("BEGIN");
			try { const out = list.map((s) => s.runSync()); db.exec("COMMIT"); return out; }
			catch (e) { db.exec("ROLLBACK"); throw e; }
		},
	};
}

function bucket() {
	const files = new Map();
	return {
		files,
		async put(key, bytes, opts) { files.set(key, { bytes: new Uint8Array(bytes), type: opts?.httpMetadata?.contentType, uploaded: new Date() }); },
		async list({ prefix = "" } = {}) { return { objects: [...files].filter(([k]) => k.startsWith(prefix)).map(([key, f]) => ({ key, size: f.bytes.length, uploaded: f.uploaded })) }; },
		async get(key) { const f = files.get(key); return f ? { body: f.bytes } : null; },
		async delete(key) { files.delete(key); },
	};
}

const LOCAL = "http://localhost:8787";
function as(env, email) {
	const e = { ...env, FINANCE_DEV_EMAIL: email };
	const call = async (path, body, raw) => {
		const init = raw
			? { method: "POST", body: raw, headers: { Origin: LOCAL, "X-Kicks-Finance": "1", "Content-Type": "image/jpeg" } }
			: body ? { method: "POST", body: JSON.stringify(body), headers: { Origin: LOCAL, "X-Kicks-Finance": "1", "Content-Type": "application/json" } } : {};
		const res = await worker.fetch(new Request(`${LOCAL}/api/finance/${path}`, init), e);
		const type = res.headers.get("Content-Type") ?? "";
		return { status: res.status, headers: res.headers, data: type.includes("json") ? await res.json() : await res.text() };
	};
	return call;
}

const FIELDS = ["occurred_on", "account_id", "cents", "category", "merchant", "purpose", "linked_grant_id", "event_id", "receipt_key", "pay_method", "note", "proof"];
/** What the page sends to fix an entry: what it showed, and the same with `changes` applied (cents as a positive amount). */
function edit(e, changes, reason) {
	const seen = Object.fromEntries(FIELDS.map((f) => [f, e[f] ?? null]));
	return { book: "SP27", entryId: e.entry_id, seen, next: { ...seen, cents: Math.abs(e.cents), ...changes }, reason };
}

/** A direct entry, with the receipt photo it needs uploaded first by the same person. */
const entry = async (call, body) => call("entry", { ...body, receiptKey: body.receiptKey ?? (await call("receipt", null, JPEG)).data.key });

/** 송금 완료 as the page sends it: with the request's version as it is on screen (now). */
async function payOut(call, book, body) {
	const r = (await book()).requests.find((x) => x.req_id === body.reqId);
	return call("reimb/pay", { seenCents: r?.cents, ...body, seenVersion: body.seenVersion ?? r?.version });
}

let n = 0;
const cid = () => `client-${String(++n).padStart(6, "0")}`;

/**
 * The accounts' start day, fixed so the dated cases below never depend on the day the tests run
 * (left out, an account opens on the day it is created and nothing earlier goes in).
 */
const OPENED = "2026-12-01";

async function setup() {
	const env = { FINANCE_DB: financeDb(), RECEIPTS: bucket(), ASSETS: { fetch() { throw Error("no assets"); } } };
	const treas = as(env, "treas@x.com"), pres = as(env, "Pres@X.com");
	const r = await treas("book/create", { book: B, defaultDues: 3000, accounts: [{ name: "개인 계좌", opening: 100000, openingOn: OPENED }, { name: "RSO 계좌", opening: 20000, kind: "bank", openingOn: OPENED }] });
	assert.equal(r.data.status, "saved");
	const book = async () => (await pres(`book?book=${B}`)).data;
	const acct = (await book()).accounts;
	return { env, treas, pres, staff1: as(env, "staff1@x.com"), staff2: as(env, "staff2@x.com"), book, personal: acct[0].account_id, rso: acct[1].account_id };
}

test("dues: confirming twice books one payment; undo then confirm again leaves one live payment", async () => {
	const { treas, book, personal, pres } = await setup();
	await treas("dues/add", { book: B, members: [{ name: "가", playerId: "P001" }, { name: "나" }] });
	const ga = (await book()).dues.find((d) => d.name === "가");
	const pay = { book: B, memberId: ga.member_id, accountId: personal, occurredOn: "2027-02-06", clientId: cid(), seenCents: 3000 };
	assert.equal((await treas("dues/pay", pay)).data.status, "saved");
	assert.equal((await treas("dues/pay", pay)).data.status, "already_saved", "the same request resent");
	const second = await treas("dues/pay", { ...pay, clientId: cid() });
	assert.equal(second.status, 409, "a second tap is a new request");
	assert.equal(second.data.status, "already_paid");
	let b = await book();
	assert.equal(b.entries.filter((e) => e.source === "dues").length, 1);
	assert.equal(b.totals.balance_cents, 120000 + 3000);
	assert.equal(b.dues.find((d) => d.name === "가").status, "paid");
	assert.equal((await pres("dues/unpay", { book: B, memberId: ga.member_id, reason: "잘못 누름" })).data.status, "voided");
	b = await book();
	assert.equal(b.dues.find((d) => d.name === "가").status, "unpaid");
	assert.equal(b.totals.balance_cents, 120000);
	assert.equal((await treas("dues/pay", { ...pay, clientId: cid() })).data.status, "saved");
	b = await book();
	assert.equal(b.entries.filter((e) => e.source === "dues").length, 2, "the voided one stays visible");
	assert.equal(b.entries.filter((e) => e.source === "dues" && !e.voided_at).length, 1);
	assert.equal(b.totals.income_cents, 3000);
	// A paid member's amount and waiver can't change, and someone with any payment history can't be removed.
	assert.equal((await treas("dues/amount", { book: B, memberId: ga.member_id, cents: 1000 })).data.status, "already_paid");
	assert.equal((await treas("dues/remove", { book: B, memberId: ga.member_id })).data.status, "has_history");
	const na = b.dues.find((d) => d.name === "나");
	assert.equal((await treas("dues/waive", { book: B, memberId: na.member_id, waived: true })).data.status, "saved");
	assert.equal((await treas("dues/pay", { ...pay, memberId: na.member_id, clientId: cid() })).status, 409, "a waived member isn't charged");
	assert.equal((await book()).todo.dues_unpaid, 0);
});

test("reimbursement: review → approve → paid once; undo puts it back to waiting; staff see only their own", async () => {
	const { treas, staff1, staff2, book, personal, pres } = await setup();
	const up = await staff1("receipt", null, JPEG);
	assert.equal(up.data.status, "saved");
	const req = { book: B, clientId: cid(), purchaseDate: "2027-02-01", merchant: "Target", purpose: "경기용 물", category: "행사·모임", cents: 2599, receiptKey: up.data.key };
	assert.equal((await staff1("reimb", req)).data.status, "saved");
	assert.equal((await staff1("reimb", req)).data.status, "saved", "a resend adds nothing");
	let b = await book();
	assert.equal(b.requests.length, 1);
	assert.equal(b.totals.balance_cents, 120000, "a request doesn't touch the balance");
	const reqId = b.requests[0].req_id;
	// Staff can't approve, pay or read the book, and see only their own requests.
	assert.equal((await staff1("reimb/approve", { book: B, reqId })).status, 403);
	assert.equal((await staff1(`book?book=${B}`)).status, 403);
	assert.equal((await staff1(`mine?book=${B}`)).data.requests.length, 1);
	assert.equal((await staff2(`mine?book=${B}`)).data.requests.length, 0);
	// Paying before approval is refused.
	const pay = { book: B, reqId, accountId: personal, occurredOn: "2027-02-08", clientId: cid(), seenCents: 2599 };
	assert.equal((await payOut(treas, book, pay)).data.status, "not_payable");
	assert.equal((await treas("reimb/approve", { book: B, reqId })).data.status, "saved");
	b = await book();
	assert.equal(b.totals.to_pay_cents, 2599);
	assert.equal(b.todo.requests_to_pay, 1);
	const p2 = { ...pay, clientId: cid() };
	assert.equal((await payOut(treas, book, p2)).data.status, "saved");
	assert.equal((await payOut(treas, book, { ...pay, clientId: cid() })).data.status, "not_payable", "a second tap pays nothing");
	b = await book();
	assert.equal(b.entries.filter((e) => e.source === "reimbursement" && !e.voided_at).length, 1);
	assert.equal(b.totals.balance_cents, 120000 - 2599);
	assert.equal(b.requests[0].stage, "paid");
	assert.equal(b.entries.find((e) => e.source === "reimbursement").receipt_key, up.data.key, "the receipt follows the payout");
	assert.equal((await staff1(`mine?book=${B}`)).data.requests[0].stage, "paid");
	assert.equal((await pres("reimb/unpay", { book: B, reqId, reason: "송금 전에 잘못 누름" })).data.status, "voided");
	b = await book();
	assert.equal(b.requests[0].stage, "to_pay");
	assert.equal(b.totals.balance_cents, 120000);
	assert.equal((await payOut(treas, book, { ...pay, clientId: cid() })).data.status, "saved");
	assert.equal((await book()).entries.filter((e) => e.source === "reimbursement" && !e.voided_at).length, 1);
	// Payouts are fixed from the reimbursement screen, not edited in the ledger.
	const payout = (await book()).entries.find((e) => e.source === "reimbursement" && !e.voided_at);
	assert.equal((await treas("entry/edit", edit(payout, { cents: 100 }, "x"))).data.status, "changed_elsewhere");
});

test("SORF items: ask, approve or deny, buy with club money, ask for the refund, get it back (one item or several at once)", async () => {
	const { treas, staff1, book, personal, rso, pres } = await setup();
	const app = { book: B, clientId: cid(), label: "SP27 SORF" };
	assert.equal((await treas("grant/create", app)).data.status, "saved");
	assert.equal((await treas("grant/create", app)).data.status, "saved");
	let b = await book();
	assert.equal(b.grants.length, 1, "a resend makes one application");
	const grantId = b.grants[0].grant_id;
	const add = async (name, requested) => { const c = cid(); await treas("item/add", { book: B, grantId, clientId: c, name, requested }); return c; };
	const ballC = await add("풋살공 10개", 25000);
	await treas("item/add", { book: B, grantId, clientId: ballC, name: "풋살공 10개", requested: 25000 });
	await add("조끼 20벌", 15000); await add("콘 세트", 4000); await add("코트 대여", 60000);
	b = await book();
	const item = (name) => b.grants[0].items.find((it) => it.name === name);
	assert.equal(b.grants[0].items.length, 4, "a resend adds one item");
	assert.equal(b.grants[0].requested_cents, 104000);
	assert.ok(b.grants[0].items.every((it) => it.stage === "requested"));
	const decide = (it, decision, approved) => treas("item/edit", { book: B, itemId: it.item_id, name: it.name, requested: it.requested_cents, decision, approved, refundRequestedOn: it.refund_requested_on });
	await decide(item("풋살공 10개"), "approved", 20000);
	await decide(item("조끼 20벌"), "denied");
	await decide(item("콘 세트"), "approved", 4000);
	await decide(item("코트 대여"), "approved", 60000);
	b = await book();
	assert.deepEqual([b.grants[0].approved_cents, b.totals.balance_cents], [84000, 120000], "approval moves no money");
	assert.deepEqual([item("풋살공 10개").stage, item("조끼 20벌").stage], ["to_buy", "denied"]);
	// Buying needs an approved item and a receipt; it is club spending tied to the item.
	const rec = async (call) => (await call("receipt", null, JPEG)).data.key;
	const buy = (it, cents, extra = {}) => treas("item/buy", { book: B, itemId: it.item_id, cents, accountId: personal, occurredOn: "2027-02-10", category: "장비", merchant: "Amazon", clientId: cid(), ...extra });
	assert.equal((await buy(item("조끼 20벌"), 15000, { receiptKey: await rec(treas) })).data.status, "not_approved");
	assert.equal((await buy(item("풋살공 10개"), 19800)).status, 400, "no receipt");
	assert.equal((await buy(item("풋살공 10개"), 19800, { receiptKey: await rec(treas) })).data.status, "saved");
	await buy(item("코트 대여"), 60000, { receiptKey: await rec(treas), category: "코트", merchant: "CRCE" });
	// The cones were bought by a board member with their own card: the reimbursement payout is the purchase.
	await staff1("reimb", { book: B, clientId: cid(), purchaseDate: "2027-02-09", merchant: "Target", purpose: "콘 세트", category: "장비", cents: 3900, receiptKey: await rec(staff1) });
	b = await book();
	const reqId = b.requests[0].req_id;
	await treas("reimb/approve", { book: B, reqId, itemId: item("콘 세트").item_id });
	b = await book();
	assert.equal(item("콘 세트").stage, "buying", "approved request, not paid yet");
	await payOut(treas, book, { book: B, reqId, accountId: personal, occurredOn: "2027-02-11", clientId: cid(), seenCents: 3900 });
	b = await book();
	assert.deepEqual([item("풋살공 10개").stage, item("콘 세트").stage, item("콘 세트").bought_cents], ["bought", "bought", 3900]);
	assert.equal(b.grants[0].bought_cents, 19800 + 60000 + 3900);
	assert.equal(b.grants[0].refund_waiting_cents, 83700, "paid from club money, waiting for the refund");
	assert.equal(b.totals.balance_cents, 120000 - 83700);
	// A bought item can't be turned into denied or removed.
	assert.equal((await decide(item("풋살공 10개"), "denied")).data.status, "has_history");
	assert.equal((await treas("item/remove", { book: B, itemId: item("풋살공 10개").item_id })).data.status, "has_history");
	// Refund asked for, then two items refunded together in one deposit, one on its own.
	const ball = item("풋살공 10개");
	await treas("item/edit", { book: B, itemId: ball.item_id, name: ball.name, requested: ball.requested_cents, decision: "approved", approved: 20000, refundRequestedOn: "2027-02-12" });
	b = await book();
	assert.equal(item("풋살공 10개").stage, "refund_requested");
	const both = { book: B, grantId, cents: 23700, accountId: rso, occurredOn: "2027-03-01", parts: [{ itemId: item("풋살공 10개").item_id, cents: 19800 }, { itemId: item("콘 세트").item_id, cents: 3900 }], clientId: cid() };
	assert.equal((await treas("grant/receipt", both)).data.status, "saved");
	assert.equal((await treas("grant/receipt", both)).data.status, "already_saved");
	await treas("grant/receipt", { book: B, grantId, cents: 60000, accountId: rso, occurredOn: "2027-03-05", parts: [{ itemId: item("코트 대여").item_id, cents: 60000 }], clientId: cid() });
	b = await book();
	assert.deepEqual(b.grants[0].items.map((it) => it.stage), ["refunded", "denied", "refunded", "refunded"]);
	assert.deepEqual([b.grants[0].received_cents, b.grants[0].refund_waiting_cents, b.grants[0].stage], [83700, 0, "done"]);
	assert.equal(b.totals.balance_cents, 120000);
	assert.ok(b.entries.find((e) => e.cents === 23700).purpose.includes("풋살공 10개"), "the refund line names its items");
	// Voiding the joint refund puts both items back.
	await pres("entry/void", { book: B, entryId: b.entries.find((e) => e.cents === 23700).entry_id, reason: "중복" });
	b = await book();
	assert.deepEqual([item("풋살공 10개").stage, item("콘 세트").stage], ["refund_requested", "bought"]);
	assert.equal((await treas("grant/cancel", { book: B, grantId })).data.status, "has_history");
	// A new application with only an unused item can be cancelled; an unused item removed.
	await treas("grant/create", { book: B, clientId: cid(), label: "취소할 신청" });
	const g2 = (await book()).grants.find((g) => g.label === "취소할 신청").grant_id;
	await treas("item/add", { book: B, grantId: g2, clientId: cid(), name: "x", requested: 100 });
	const x = (await book()).grants.find((g) => g.grant_id === g2).items[0];
	assert.equal((await treas("item/remove", { book: B, itemId: x.item_id })).data.status, "removed");
	assert.equal((await treas("grant/cancel", { book: B, grantId: g2 })).data.status, "cancelled");
});

test("month-end checks: a later month's money stays out; a fix dated on or before the check makes it due again", async () => {
	const { treas, book, personal, rso } = await setup();
	const put = (date, cents, acct = rso, direction = "income") => entry(treas, { book: B, direction, accountId: acct, occurredOn: date,
		category: direction === "income" ? "스폰서" : "장비", merchant: "x", purpose: "x", cents, clientId: cid() });
	await put("2027-01-20", 8000);
	await put("2027-02-03", 5000); // February money, already in the book when January is checked
	assert.equal((await treas("check", { book: B, accountId: rso, asOf: "2027-01-31", actual: 28000, statementKept: true })).data.status, "saved");
	let a = (await book()).accounts.find((x) => x.account_id === rso);
	assert.deepEqual([a.last_check.ledger_cents, a.last_check.matched, a.last_check.stale], [28000, true, false], "as of Jan 31: opening + January only");
	// A personal account holding club money: the club's own deposits and withdrawals that month, not the whole balance.
	await put("2027-01-10", 3000, personal); await put("2027-01-12", 1200, personal, "expense");
	// Each ledger line found on the statement is marked; the statement side comes from the marks.
	for (const e of (await book()).entries.filter((x) => x.account_id === personal)) await treas("check/mark", { book: B, entryId: e.entry_id });
	assert.equal((await treas("check", { book: B, accountId: personal, asOf: "2027-01-31", statementKept: true })).data.status, "saved");
	a = (await book()).accounts.find((x) => x.account_id === personal);
	assert.deepEqual([a.last_check.ledger_in, a.last_check.ledger_out, a.last_check.actual_in, a.last_check.actual_out, a.last_check.matched], [3000, 1200, 3000, 1200, true]);
	// More February money: January's checks still stand.
	await put("2027-02-10", 700); await put("2027-02-11", 700, personal);
	let b = await book();
	assert.deepEqual(b.accounts.map((x) => x.last_check.stale), [false, false]);
	// $20 in and $20 out added late to January: the balance is the same, the check is still due again.
	await put("2027-01-25", 2000); await put("2027-01-26", 2000, rso, "expense");
	b = await book();
	assert.equal(b.accounts[1].balance_cents, 33700, "same January closing balance");
	assert.deepEqual(b.accounts.map((x) => x.last_check.stale), [false, true], "only the RSO account");
	// A marked line whose amount is fixed loses its mark, and the held check is due again.
	const marked = b.entries.find((e) => e.account_id === personal && e.cents === 3000);
	await treas("entry/edit", edit(marked, { cents: 3500 }, "명세서 금액"));
	b = await book();
	assert.equal(b.marks.find((m) => m.entry_id === marked.entry_id).valid, false);
	assert.deepEqual(b.close.find((c) => c.month === "2027-01").problems.map((p) => p.problem), ["stale", "stale"]);
});

test("closing a month needs every account checked as of its last day, differences explained with an amount, statements kept; the opening balance waits", async () => {
	const { treas, pres, book, personal, rso } = await setup();
	await entry(treas, { book: B, direction: "expense", accountId: personal, occurredOn: "2027-03-04", category: "코트", merchant: "CRCE", purpose: "코트", cents: 2500, clientId: cid() });
	const lock = () => treas("month/lock", { book: B, month: "2027-03" });
	assert.equal((await lock()).data.status, "not_ready", "no checks at all");
	await treas("check/mark", { book: B, entryId: (await book()).entries[0].entry_id });
	await treas("check", { book: B, accountId: personal, asOf: "2027-03-15", statementKept: true });
	await treas("check", { book: B, accountId: rso, asOf: "2027-03-15", actual: 20000, statementKept: true });
	let b = await book();
	assert.deepEqual(b.close.find((c) => c.month === "2027-03").problems.map((p) => p.problem), ["not_month_end", "not_month_end"]);
	assert.equal((await lock()).data.status, "not_ready", "a mid-month check doesn't close the month");
	await treas("check", { book: B, accountId: personal, asOf: "2027-03-31", statementKept: true });
	await treas("check", { book: B, accountId: rso, asOf: "2027-03-31", actual: 19000, statementKept: true, note: "이유 모름" });
	b = await book();
	assert.deepEqual(b.close.find((c) => c.month === "2027-03").problems, [{ account_id: rso, problem: "difference" }], "a note alone doesn't explain $10");
	assert.equal((await lock()).data.status, "not_ready");
	await treas("check", { book: B, accountId: rso, asOf: "2027-03-31", actual: 19000, explained: -1000, statementKept: true, note: "$10 지급 SOFC 처리 중 (3/30 요청)" });
	assert.equal((await lock()).data.status, "not_ready", "a timing difference needs the day to look again");
	await treas("check", { book: B, accountId: rso, asOf: "2027-03-31", actual: 19000, explained: 1000, nextCheck: "2027-04-05", statementKept: true, note: "$10 지급 SOFC 처리 중 (3/30 요청)" });
	assert.equal((await lock()).data.status, "not_ready", "the amount with the wrong direction doesn't explain it");
	await treas("check", { book: B, accountId: rso, asOf: "2027-03-31", actual: 19000, explained: -1000, nextCheck: "2027-04-05", statementKept: false, note: "$10 지급 SOFC 처리 중 (3/30 요청)" });
	assert.equal((await lock()).data.status, "not_ready", "statement not kept yet");
	await treas("check", { book: B, accountId: rso, asOf: "2027-03-31", actual: 19000, explained: -1000, nextCheck: "2027-04-05", statementKept: true, note: "$10 지급 SOFC 처리 중 (3/30 요청)" });
	b = await book();
	assert.deepEqual(b.close.find((c) => c.month === "2027-03").problems, []);
	assert.equal(b.accounts[1].last_check.difference_cents, -1000);
	assert.equal((await lock()).data.status, "saved");
	// While a month is closed the opening balance stays; the president opens the month first.
	const opening = { book: B, accountId: personal, opening: 90000, seen: 100000, reason: "시작 잔액 정정" };
	assert.equal((await treas("account/opening", opening)).data.status, "month_locked");
	await pres("month/unlock", { book: B, month: "2027-03", reason: "시작 잔액 정정" });
	assert.equal((await treas("account/opening", opening)).data.status, "saved");
	assert.equal((await book()).accounts[0].last_check.stale, true, "March is checked again after the fix");
	assert.equal((await lock()).data.status, "not_ready");
});

test("held accounts: statement lines missing from the ledger count until entered or removed with a reason", async () => {
	const { treas, book, personal } = await setup();
	await entry(treas, { book: B, direction: "income", accountId: personal, occurredOn: "2027-04-02", category: "스폰서", merchant: "x", purpose: "x", cents: 5000, clientId: cid() });
	await treas("check/mark", { book: B, entryId: (await book()).entries[0].entry_id });
	const gap = { book: B, accountId: personal, occurredOn: "2027-04-09", cents: -3000, memo: "CRCE 코트 (장부 누락)", clientId: cid() };
	assert.equal((await treas("check/gap", gap)).data.status, "saved");
	await treas("check", { book: B, accountId: personal, asOf: "2027-04-30", statementKept: true });
	let b = await book();
	let c = b.accounts[0].last_check;
	assert.deepEqual([c.actual_in, c.actual_out, c.ledger_out, c.matched, c.difference_cents], [5000, 3000, 0, false, 3000], "the missing $30 shows");
	// Entered in the ledger, marked, the gap resolved with it: matched.
	await entry(treas, { book: B, direction: "expense", accountId: personal, occurredOn: "2027-04-09", category: "코트", merchant: "CRCE", purpose: "코트", cents: 3000, clientId: cid() });
	b = await book();
	const added = b.entries.find((e) => e.cents === -3000);
	assert.equal((await treas("check/gap-close", { book: B, gapId: b.gaps[0].gap_id, entryId: b.entries[0].entry_id })).data.status, "unchanged", "not the same amount");
	assert.equal((await treas("check/gap-close", { book: B, gapId: b.gaps[0].gap_id, entryId: added.entry_id })).data.status, "saved");
	await treas("check/mark", { book: B, entryId: added.entry_id });
	await treas("check", { book: B, accountId: personal, asOf: "2027-04-30", statementKept: true });
	c = (await book()).accounts[0].last_check;
	assert.deepEqual([c.actual_out, c.ledger_out, c.matched], [3000, 3000, true]);
	// A gap noted by mistake is removed with a reason.
	await treas("check/gap", { ...gap, clientId: cid(), memo: "잘못 적음" });
	const g2 = (await book()).gaps.find((g) => g.memo === "잘못 적음");
	assert.equal((await treas("check/gap-close", { book: B, gapId: g2.gap_id })).status, 400, "a reason is needed");
	assert.equal((await treas("check/gap-close", { book: B, gapId: g2.gap_id, reason: "개인 거래였음" })).data.status, "saved");
	await treas("check", { book: B, accountId: personal, asOf: "2027-04-30", statementKept: true });
	assert.equal((await book()).accounts[0].last_check.matched, true);
});

test("start date: nothing dated before an account's opening date goes in; a later date can't leave entries behind", async () => {
	const { treas, book, personal } = await setup();
	await treas("account/opening", { book: B, accountId: personal, opening: 100000, seen: 100000, openingOn: "2027-01-15", reason: "기준일 1/15" });
	assert.equal((await book()).accounts[0].opening_on, "2027-01-15");
	const e = { book: B, direction: "expense", accountId: personal, occurredOn: "2027-01-10", category: "코트", merchant: "x", purpose: "x", cents: 1000, clientId: cid() };
	assert.equal((await entry(treas, e)).data.status, "before_start", "already in the opening balance");
	assert.equal((await entry(treas, { ...e, occurredOn: "2027-01-20", clientId: cid() })).data.status, "saved");
	const row = (await book()).entries[0];
	assert.equal((await treas("entry/edit", edit(row, { occurred_on: "2027-01-05" }, "x"))).data.status, "changed_elsewhere", "can't be moved before it");
	assert.equal((await treas("account/opening", { book: B, accountId: personal, opening: 100000, seen: 100000, openingOn: "2027-02-01", reason: "x" })).data.status, "before_start");
});

test("a move between accounts changes both balances, not income or spending, and is voided whole", async () => {
	const { treas, book, personal, rso, pres } = await setup();
	const t = { book: B, fromAccountId: personal, toAccountId: rso, cents: 15000, occurredOn: "2027-02-20", memo: "RSO로 이동", clientId: cid() };
	assert.equal((await treas("transfer", t)).data.status, "saved");
	assert.equal((await treas("transfer", t)).data.status, "already_saved");
	let b = await book();
	assert.deepEqual(b.accounts.map((a) => a.balance_cents), [85000, 35000]);
	assert.deepEqual([b.totals.income_cents, b.totals.expense_cents, b.totals.balance_cents], [0, 0, 120000]);
	const half = b.entries.find((e) => e.source === "transfer");
	await pres("entry/void", { book: B, entryId: half.entry_id, reason: "취소" });
	b = await book();
	assert.deepEqual(b.accounts.map((a) => a.balance_cents), [100000, 20000]);
	assert.equal(b.entries.filter((e) => e.voided_at).length, 2);
});

test("a direct entry needs a receipt photo, also when fixed", async () => {
	const { treas, book, personal } = await setup();
	const e = { book: B, direction: "expense", accountId: personal, occurredOn: "2027-02-12", category: "코트", merchant: "CRCE", purpose: "코트", cents: 1000, clientId: cid() };
	assert.equal((await treas("entry", e)).status, 400, "no receipt");
	assert.equal((await entry(treas, e)).data.status, "saved");
	const row = (await book()).entries[0];
	assert.equal((await treas("entry/edit", edit(row, { receipt_key: null }, "x"))).status, 400, "a fix can't take the receipt away");
});

test("direct entries: categories are checked, edits keep the old amount in the log, a void needs a reason", async () => {
	const { treas, book, personal, pres } = await setup();
	const e = { book: B, direction: "expense", accountId: personal, occurredOn: "2027-02-12", category: "코트", merchant: "CRCE", purpose: "코트", cents: 25000, clientId: cid() };
	assert.equal((await entry(treas, { ...e, category: "스폰서" })).status, 400, "an income category on spending");
	assert.equal((await entry(treas, { ...e, occurredOn: "2027-02-30" })).status, 400);
	assert.equal((await entry(treas, e)).data.status, "saved");
	let b = await book();
	const row = b.entries[0];
	assert.equal(row.cents, -25000);
	assert.deepEqual(b.totals.expense_by_category, [{ category: "코트", cents: 25000 }]);
	assert.equal((await treas("entry/edit", edit(row, { cents: 24000, occurred_on: "2027-02-13", category: "장비", purpose: "공 3개" }, "할인 반영"))).data.status, "saved");
	b = await book();
	assert.deepEqual([b.entries[0].cents, b.entries[0].occurred_on, b.entries[0].category, b.entries[0].purpose], [-24000, "2027-02-13", "장비", "공 3개"]);
	const log = b.changes.find((c) => c.action === "update" && c.table_name === "entries");
	assert.deepEqual([JSON.parse(log.before_json), JSON.parse(log.after_json), log.reason],
		[{ occurred_on: "2027-02-12", cents: -25000, category: "코트", purpose: "코트" }, { occurred_on: "2027-02-13", cents: -24000, category: "장비", purpose: "공 3개" }, "할인 반영"]);
	assert.equal((await treas("entry/edit", edit(b.entries[0], { category: "스폰서" }, "x"))).status, 400, "spending can't take an income category");
	assert.equal((await treas("entry/edit", edit(b.entries[0], {}, "x"))).data.status, "unchanged");
	assert.equal((await treas("entry/void", { book: B, entryId: row.entry_id, reason: "취소" })).status, 403, "cancelling an entry is the president's alone");
	assert.equal((await pres("entry/void", { book: B, entryId: row.entry_id })).status, 400, "no reason");
	const rev = b.book.revision;
	assert.equal((await pres("entry/void", { book: B, entryId: row.entry_id, reason: "취소" })).data.status, "voided");
	assert.equal((await pres("entry/void", { book: B, entryId: row.entry_id, reason: "취소" })).data.status, "unchanged");
	b = await book();
	assert.equal(b.book.revision, rev + 1, "a repeated void changes nothing");
	assert.equal(b.totals.expense_cents, 0);
});

test("who can see what: signed out, league-only, a disabled treasurer, staff, president and treasurer", async () => {
	const { env, treas, pres, staff1, staff2 } = await setup();
	const anon = async (path) => (await worker.fetch(new Request(`${LOCAL}/api/finance/${path}`), { ...env })).status;
	assert.equal(await anon(`book?book=${B}`), 401);
	assert.equal((await as(env, "manager@league.com")(`book?book=${B}`)).status, 403, "a league manager isn't on the finance list");
	assert.equal((await as(env, "gone@x.com")("me")).status, 403, "access ends when someone leaves");
	assert.equal((await pres(`book?book=${B}`)).status, 200);
	assert.equal((await entry(pres, { book: B, direction: "income", accountId: 1, occurredOn: "2027-02-01", category: "기타 수입", merchant: "x", purpose: "y", cents: 100, clientId: cid() })).data.status, "saved", "the president has the treasurer's rights");
	assert.equal((await staff1(`export?book=${B}&type=ledger`)).status, 403);
	// Receipts: the uploader and president/treasurer; nobody else, not even other staff.
	const up = await staff1("receipt", null, JPEG);
	const key = up.data.key;
	assert.equal((await staff1(`receipt?key=${encodeURIComponent(key)}`)).status, 200);
	assert.equal((await treas(`receipt?key=${encodeURIComponent(key)}`)).status, 200);
	const other = await staff2(`receipt?key=${encodeURIComponent(key)}`);
	assert.equal(other.status, 404);
	assert.equal(await anon(`receipt?key=${encodeURIComponent(key)}`), 401);
	const ok = await staff1(`receipt?key=${encodeURIComponent(key)}`);
	assert.equal(ok.headers.get("Cache-Control"), "private, no-store");
	assert.equal(ok.headers.get("Content-Type"), "image/jpeg");
	// Someone else's receipt can't be filed with your own request.
	const req = { book: B, clientId: cid(), purchaseDate: "2027-02-01", merchant: "Target", purpose: "물", category: "행사·모임", cents: 1000, receiptKey: key };
	assert.equal((await staff2("reimb", req)).status, 400);
	// Withdrawing is only for your own request.
	await staff1("reimb", req);
	const reqId = (await treas(`book?book=${B}`)).data.requests[0].req_id;
	assert.equal((await staff2("reimb/withdraw", { book: B, reqId })).data.status, "unchanged");
	assert.equal((await staff1("reimb/withdraw", { book: B, reqId })).data.status, "saved");
	// A cross-site POST is refused.
	const forged = await worker.fetch(new Request(`${LOCAL}/api/finance/entry`, { method: "POST", body: "{}", headers: { Origin: "https://evil.example", "X-Kicks-Finance": "1" } }), { ...env, FINANCE_DEV_EMAIL: "treas@x.com" });
	assert.equal(forged.status, 403);
	// On the real site the dev email does nothing, and the league app's sign-in doesn't open this one:
	// without its own FINANCE_ACCESS_AUD set, nobody gets in.
	const live = await worker.fetch(new Request("https://kicksuiuc.com/api/finance/me"),
		{ ...env, FINANCE_DEV_EMAIL: "treas@x.com", ACCESS_AUD: "league-app", ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com" });
	assert.ok([401, 403].includes(live.status), String(live.status));
});

test("receipts: only real images up to 2 MB", async () => {
	const { staff1, env } = await setup();
	assert.equal((await staff1("receipt", null, new TextEncoder().encode("<html>not an image</html>"))).status, 415);
	const big = new Uint8Array(2_000_001); big.set(JPEG);
	assert.equal((await staff1("receipt", null, big)).status, 413);
	assert.equal(env.RECEIPTS.files.size, 0);
});

test("CSV export: every entry with its status, no spreadsheet formulas, and a summary from live entries", async () => {
	const { treas, book, personal, pres } = await setup();
	await entry(treas, { book: B, direction: "income", accountId: personal, occurredOn: "2027-02-01", category: "기타 수입", merchant: "=HYPERLINK(1)", purpose: "test", cents: 500, clientId: cid() });
	const id = (await book()).entries[0].entry_id;
	await pres("entry/void", { book: B, entryId: id, reason: "test" });
	const ledger = await treas(`export?book=${B}&type=ledger`);
	assert.match(ledger.data, /"'=HYPERLINK\(1\)"/);
	assert.match(ledger.data, /"취소"/);
	const summary = await treas(`export?book=${B}&type=summary`);
	assert.match(summary.data, /"장부 잔액 \(전체\)","1200.00"/);
});

test("books: one per semester, a second create is refused, settings and opening fixes are logged", async () => {
	const { treas, book, personal } = await setup();
	assert.equal((await treas("book/create", { book: B, defaultDues: 3000, accounts: [{ name: "a", opening: 0 }] })).status, 409);
	assert.equal((await treas("book/create", { book: "FA27", defaultDues: 3500, accounts: [{ name: "개인 계좌", opening: 0 }] })).data.status, "saved");
	assert.deepEqual((await treas("me")).data.books.sort(), ["FA27", "SP27"]);
	// No start day given: the account opens on the day it is created (UTC).
	const created = new Date().toISOString().slice(0, 10);
	assert.deepEqual((await treas("book?book=FA27")).data.accounts.map((a) => a.opening_on), [created]);
	const rev = (await book()).book.revision;
	assert.equal((await treas("account/opening", { book: B, accountId: personal, opening: 90000, seen: 100000, reason: "통장 확인" })).data.status, "saved");
	assert.equal((await treas("account/opening", { book: B, accountId: personal, opening: 80000, seen: 100000, reason: "x" })).data.status, "changed_elsewhere");
	const b = await book();
	assert.equal(b.book.revision, rev + 1);
	assert.equal(b.totals.opening_cents, 110000);
});

test("events: entries and requests point at one; its money in, out and net; a used event can't be cancelled", async () => {
	const { treas, staff1, book, personal } = await setup();
	const ev = { book: B, clientId: cid(), name: "시상식", eventDate: "2027-05-01" };
	assert.equal((await treas("event/create", ev)).data.status, "saved");
	assert.equal((await treas("event/create", ev)).data.status, "saved");
	let b = await book();
	assert.equal(b.events.length, 1, "a resend makes one event");
	const eventId = b.events[0].event_id;
	await entry(treas, { book: B, direction: "income", accountId: personal, occurredOn: "2027-05-01", category: "행사 수입", merchant: "참가비", purpose: "시상식 참가비", cents: 30000, eventId, clientId: cid() });
	await entry(treas, { book: B, direction: "expense", accountId: personal, occurredOn: "2027-05-01", category: "행사·모임", merchant: "Masijta", purpose: "식사", cents: 45000, eventId, clientId: cid() });
	const up = await staff1("receipt", null, JPEG);
	await staff1("reimb", { book: B, clientId: cid(), purchaseDate: "2027-04-30", merchant: "Target", purpose: "트로피", category: "행사·모임", cents: 5000, receiptKey: up.data.key });
	const reqId = (await book()).requests[0].req_id;
	await treas("reimb/approve", { book: B, reqId, eventId });
	b = await book();
	assert.deepEqual([b.events[0].income_cents, b.events[0].expense_cents, b.events[0].net_cents, b.events[0].waiting_cents], [30000, 45000, -15000, 5000]);
	await payOut(treas, book, { book: B, reqId, accountId: personal, occurredOn: "2027-05-02", clientId: cid(), seenCents: 5000 });
	b = await book();
	assert.deepEqual([b.events[0].expense_cents, b.events[0].waiting_cents], [50000, 0], "the payout counts for the event");
	assert.equal((await treas("event/cancel", { book: B, eventId })).data.status, "has_history");
	assert.equal((await entry(treas, { book: B, direction: "expense", accountId: personal, occurredOn: "2027-05-01", category: "장비", merchant: "x", purpose: "y", cents: 100, eventId: 999, clientId: cid() })).status, 409, "an unknown event adds nothing");
});

test("budget: plan per category against what really moved; never part of a balance", async () => {
	const { treas, book, personal } = await setup();
	assert.equal((await treas("budget/set", { book: B, direction: "expense", category: "코트", cents: 60000 })).data.status, "saved");
	assert.equal((await treas("budget/set", { book: B, direction: "income", category: "회비", cents: 90000 })).data.status, "saved");
	assert.equal((await treas("budget/set", { book: B, direction: "expense", category: "없는 분류", cents: 1 })).status, 400);
	await entry(treas, { book: B, direction: "expense", accountId: personal, occurredOn: "2027-02-12", category: "코트", merchant: "CRCE", purpose: "코트", cents: 25000, clientId: cid() });
	await entry(treas, { book: B, direction: "expense", accountId: personal, occurredOn: "2027-02-12", category: "장비", merchant: "x", purpose: "공", cents: 3000, clientId: cid() });
	const b = await book();
	const row = (dir, cat) => b.budgets.find((x) => x.direction === dir && x.category === cat);
	assert.deepEqual([row("expense", "코트").budget_cents, row("expense", "코트").actual_cents, row("expense", "코트").left_cents], [60000, 25000, 35000]);
	assert.deepEqual([row("expense", "장비").budget_cents, row("expense", "장비").actual_cents], [null, 3000], "spending with no plan still shows");
	assert.equal(b.totals.balance_cents, 120000 - 28000);
	assert.equal((await treas("budget/set", { book: B, direction: "expense", category: "코트", cents: null })).data.status, "saved");
	assert.equal((await book()).budgets.find((x) => x.category === "코트").budget_cents, null);
});

test("people: only the president changes the list; the last president can't be removed; a removed person is locked out", async () => {
	const { env, treas, pres } = await setup();
	assert.equal((await treas("people/add", { email: "new@x.com", name: "새 회계", role: "treasurer" })).status, 403, "the treasurer can't change who has access");
	assert.equal((await pres("people/add", { email: "New@X.com", name: "새 회계", role: "treasurer" })).data.status, "saved");
	assert.equal((await as(env, "new@x.com")(`book?book=${B}`)).status, 200);
	assert.equal((await pres("people/update", { email: "new@x.com", disabled: true })).data.status, "saved");
	assert.equal((await as(env, "new@x.com")("me")).status, 403);
	assert.equal((await pres("people/update", { email: "pres@x.com", disabled: true })).data.status, "last_president");
	assert.equal((await pres("people/update", { email: "pres@x.com", role: "staff" })).data.status, "last_president");
	const list = (await pres("people")).data.people;
	assert.ok(list.some((p) => p.email === "new@x.com" && p.disabled_at), "a removed person stays listed as removed");
	assert.equal((await as(env, "staff1@x.com")("people")).status, 403);
});

test("requests can be fixed by president/treasurer before payout, with the reason logged", async () => {
	const { treas, staff1, book, personal } = await setup();
	const key = (await staff1("receipt", null, JPEG)).data.key;
	await staff1("reimb", { book: B, clientId: cid(), purchaseDate: "2027-02-01", merchant: "Targt", purpose: "물", category: "행사·모임", cents: 25990, receiptKey: key });
	const reqId = (await book()).requests[0].req_id;
	const fix = { book: B, reqId, purchaseDate: "2027-02-01", merchant: "Target", purpose: "물 2박스", category: "행사·모임", cents: 2599, reason: "영수증 금액으로 고침" };
	assert.equal((await staff1("reimb/edit", fix)).status, 403, "the requester can't change it after sending");
	assert.equal((await treas("reimb/edit", fix)).data.status, "saved");
	let b = await book();
	assert.deepEqual([b.requests[0].cents, b.requests[0].merchant], [2599, "Target"]);
	const log = b.changes.find((c) => c.table_name === "reimbursements" && c.action === "update");
	assert.deepEqual([JSON.parse(log.before_json).cents, JSON.parse(log.after_json).cents, log.reason], [25990, 2599, "영수증 금액으로 고침"]);
	await treas("reimb/approve", { book: B, reqId });
	await payOut(treas, book, { book: B, reqId, accountId: personal, occurredOn: "2027-02-05", clientId: cid(), seenCents: 2599 });
	assert.equal((await treas("reimb/edit", { ...fix, cents: 100 })).data.status, "not_payable", "paid requests are fixed by undoing the payout first");
});

test("dues: several confirmed at once with method and note; someone already paid is skipped", async () => {
	const { treas, book, personal } = await setup();
	await treas("dues/add", { book: B, members: ["가", "나", "다"].map((name) => ({ name })) });
	let b = await book();
	const [ga, na, da] = b.dues.map((d) => d.member_id);
	await treas("dues/pay", { book: B, memberId: ga, accountId: personal, occurredOn: "2027-01-30", clientId: cid(), payMethod: "현금", seenCents: 3000 });
	const all3 = { book: B, accountId: personal, occurredOn: "2027-01-31", payMethod: "Zelle", note: "1차 확인", members: [ga, na, da].map((memberId) => ({ memberId, clientId: cid(), seenCents: 3000 })) };
	const mixed = await treas("dues/pay-many", all3);
	assert.deepEqual([mixed.status, mixed.data.status], [409, "not_all"], "someone already paid: nobody is booked");
	const many = { ...all3, members: all3.members.slice(1) };
	const r = await treas("dues/pay-many", many);
	assert.deepEqual([r.data.status, r.data.count], ["saved", 2]);
	assert.equal((await treas("dues/pay-many", many)).data.status, "already_paid", "a resend books nothing");
	b = await book();
	const dues = b.entries.filter((e) => e.source === "dues");
	assert.equal(dues.length, 3);
	assert.deepEqual(dues.map((e) => e.pay_method), ["현금", "Zelle", "Zelle"]);
	assert.equal(dues[1].note, "1차 확인");
	assert.equal((await treas("dues/pay-many", { ...many, payMethod: "Bitcoin" })).status, 400);
});

test("SORF: a purchase stays with its item's application; each refund shows what its items cost", async () => {
	const { treas, book, personal, rso } = await setup();
	await treas("grant/create", { book: B, clientId: cid(), label: "A" });
	await treas("grant/create", { book: B, clientId: cid(), label: "B" });
	let b = await book();
	const [ga, gb] = b.grants.map((g) => g.grant_id);
	await treas("item/add", { book: B, grantId: ga, clientId: cid(), name: "공", requested: 20000 });
	b = await book();
	const it = b.grants[0].items[0];
	await treas("item/edit", { book: B, itemId: it.item_id, name: it.name, requested: it.requested_cents, decision: "approved", approved: 20000 });
	await treas("item/buy", { book: B, itemId: it.item_id, cents: 19800, accountId: personal, occurredOn: "2027-02-10", category: "장비", merchant: "Amazon", receiptKey: (await treas("receipt", null, JPEG)).data.key, clientId: cid() });
	b = await book();
	const buy = b.entries.find((e) => e.grant_item_id === it.item_id);
	assert.equal((await treas("entry/edit", edit(buy, { linked_grant_id: gb }, "x"))).status, 400, "moving the purchase to another application");
	assert.equal((await treas("entry/edit", edit(buy, { cents: 19500, note: "할인" }, "영수증 다시 확인"))).data.status, "saved", "other fixes still work");
	await treas("grant/receipt", { book: B, grantId: ga, cents: 15000, accountId: rso, occurredOn: "2027-03-01", parts: [{ itemId: it.item_id, cents: 15000 }], clientId: cid() });
	b = await book();
	assert.deepEqual(b.grants[0].refunds.map((r) => r.parts.map((p) => [p.name, p.cents, p.bought_cents])), [[["공", 15000, 19500]]]);
	let item = b.grants[0].items[0];
	assert.deepEqual([item.stage, item.received_cents, b.grants[0].refund_waiting_cents], ["refund_partial", 15000, 4500], "part of it back: the rest is still waited for");
	assert.equal((await treas("item/refund-close", { book: B, itemId: it.item_id })).status, 400, "closing needs a reason");
	assert.equal((await treas("item/refund-close", { book: B, itemId: it.item_id, reason: "SOFC가 영수증 금액 일부만 인정" })).data.status, "saved");
	b = await book(); item = b.grants[0].items[0];
	assert.deepEqual([item.stage, item.shortfall_cents, b.grants[0].refund_waiting_cents], ["refunded", 4500, 0]);
});

test("SORF refunds: only approved and bought items of the application, with parts that add up", async () => {
	const { treas, book, personal, rso } = await setup();
	await treas("grant/create", { book: B, clientId: cid(), label: "A" });
	const g = (await book()).grants[0].grant_id;
	for (const name of ["콘", "조끼", "공"]) await treas("item/add", { book: B, grantId: g, clientId: cid(), name, requested: 5000 });
	let items = (await book()).grants[0].items;
	const [cone, vest, ball] = items;
	for (const it of [cone, ball]) await treas("item/edit", { book: B, itemId: it.item_id, name: it.name, requested: 5000, decision: "approved", approved: 5000 });
	await treas("item/buy", { book: B, itemId: cone.item_id, cents: 4000, accountId: personal, occurredOn: "2027-02-10", category: "장비", merchant: "Target", receiptKey: (await treas("receipt", null, JPEG)).data.key, clientId: cid() });
	const refund = (parts, cents) => treas("grant/receipt", { book: B, grantId: g, cents, accountId: rso, occurredOn: "2027-03-01", parts, clientId: cid() });
	assert.equal((await refund([{ itemId: vest.item_id, cents: 1000 }], 1000)).data.status, "item_not_ready", "not approved");
	assert.equal((await refund([{ itemId: ball.item_id, cents: 1000 }], 1000)).data.status, "item_not_ready", "approved but not bought");
	assert.equal((await refund([{ itemId: cone.item_id, cents: 1000 }], 1500)).status, 400, "parts don't add up");
	assert.equal((await refund([{ itemId: cone.item_id, cents: 4000 }], 4000)).data.status, "saved");
	assert.equal((await book()).totals.balance_cents, 120000, "refused refunds booked nothing");
});

test("the last active president: two presidents removing each other at the same moment leaves one", async () => {
	const { pres, env } = await setup();
	assert.equal((await pres("people/add", { email: "pres2@x.com", name: "회장2", role: "president" })).data.status, "saved");
	const pres2 = as(env, "pres2@x.com");
	const [a, b] = await Promise.all([
		pres("people/update", { email: "pres2@x.com", disabled: true }),
		pres2("people/update", { email: "pres@x.com", disabled: true }),
	]);
	const people = (await pres("people")).data.people ?? (await pres2("people")).data.people;
	assert.equal(people.filter((p) => p.role === "president" && !p.disabled_at).length, 1);
	assert.deepEqual([a.data.status, b.data.status].sort(), ["last_president", "saved"]);
});

test("payout: the amount the treasurer saw is the amount booked", async () => {
	const { treas, staff1, book, personal } = await setup();
	await staff1("reimb", { book: B, clientId: cid(), purchaseDate: "2027-02-01", merchant: "Target", purpose: "물", category: "행사·모임", cents: 2599, receiptKey: (await staff1("receipt", null, JPEG)).data.key });
	const reqId = (await book()).requests[0].req_id;
	await treas("reimb/approve", { book: B, reqId });
	// Someone fixes the amount while the treasurer's screen still shows $25.99.
	await treas("reimb/edit", { book: B, reqId, purchaseDate: "2027-02-01", merchant: "Target", purpose: "물", category: "행사·모임", cents: 2499, reason: "영수증 금액" });
	const r = await payOut(treas, book, { book: B, reqId, accountId: personal, occurredOn: "2027-02-05", clientId: cid(), seenCents: 2599 });
	assert.deepEqual([r.status, r.data.status], [409, "changed_elsewhere"]);
	assert.equal((await book()).entries.length, 0);
	// Same amount, but the request changed after the screen showed it: still refused.
	const shown = (await book()).requests[0];
	await treas("reimb/edit", { book: B, reqId, purchaseDate: "2027-02-01", merchant: "Costco", purpose: "물", category: "행사·모임", cents: 2499, reason: "구매처" });
	const stale = await treas("reimb/pay", { book: B, reqId, accountId: personal, occurredOn: "2027-02-05", clientId: cid(), seenCents: 2499, seenVersion: shown.version });
	assert.equal(stale.data.status, "changed_elsewhere");
	assert.equal((await payOut(treas, book, { book: B, reqId, accountId: personal, occurredOn: "2027-02-05", clientId: cid(), seenCents: 2499 })).data.status, "saved");
	// Approving your own request is allowed and marked in the change log.
	await treas("reimb", { book: B, clientId: cid(), purchaseDate: "2027-02-02", merchant: "Target", purpose: "콘", category: "장비", cents: 1000, receiptKey: (await treas("receipt", null, JPEG)).data.key });
	const mine = (await book()).requests.find((r) => r.requester_email === "treas@x.com");
	await treas("reimb/approve", { book: B, reqId: mine.req_id });
	const logs = (await book()).changes.filter((c) => c.table_name === "reimbursements" && c.after_json?.includes("approved"));
	assert.deepEqual(logs.map((c) => JSON.parse(c.after_json).self_approved ?? false).sort(), [false, true]);
});

test("closing a month: nothing dated in it is added, fixed or voided until the president opens it with a reason", async () => {
	const { treas, pres, book, personal } = await setup();
	const e = { book: B, direction: "expense", accountId: personal, occurredOn: "2027-02-12", category: "코트", merchant: "CRCE", purpose: "코트", cents: 1000, clientId: cid() };
	await entry(treas, e);
	await treas("check/mark", { book: B, entryId: (await book()).entries[0].entry_id });
	await treas("check", { book: B, accountId: personal, asOf: "2027-02-28", statementKept: true });
	await treas("check", { book: B, accountId: (await book()).accounts[1].account_id, asOf: "2027-02-28", actual: 20000, statementKept: true });
	assert.equal((await treas("month/lock", { book: B, month: "2027-02" })).data.status, "saved");
	let b = await book();
	assert.deepEqual(b.locks.map((l) => l.month), ["2027-02"]);
	const row = b.entries[0];
	assert.equal((await entry(treas, { ...e, clientId: cid() })).data.status, "month_locked");
	assert.equal((await treas("entry/edit", edit(row, { cents: 900 }, "x"))).data.status, "month_locked");
	assert.equal((await treas("entry/edit", edit(row, { occurred_on: "2027-03-01" }, "x"))).data.status, "month_locked", "can't move it out either");
	assert.equal((await pres("entry/void", { book: B, entryId: row.entry_id, reason: "x" })).data.status, "month_locked");
	assert.equal((await entry(treas, { ...e, occurredOn: "2027-03-02", clientId: cid() })).data.status, "saved", "other months are open");
	assert.equal((await treas("month/unlock", { book: B, month: "2027-02", reason: "누락 거래" })).status, 403, "only the president opens it");
	assert.equal((await pres("month/unlock", { book: B, month: "2027-02" })).status, 400, "a reason is needed");
	assert.equal((await pres("month/unlock", { book: B, month: "2027-02", reason: "누락 거래 추가" })).data.status, "saved");
	assert.equal((await entry(treas, { ...e, clientId: cid() })).data.status, "saved");
	b = await book();
	assert.ok(b.changes.some((c) => c.table_name === "month_locks" && c.action === "delete" && c.reason === "누락 거래 추가"));
});

test("races: demoting one president while the other is turned off leaves one; closing a month and adding to it don't both happen", async () => {
	const { pres, env, treas, book, personal, rso } = await setup();
	await pres("people/add", { email: "pres2@x.com", name: "회장2", role: "president" });
	const pres2 = as(env, "pres2@x.com");
	const [a, b] = await Promise.all([
		pres("people/update", { email: "pres2@x.com", role: "staff" }),
		pres2("people/update", { email: "pres@x.com", disabled: true }),
	]);
	const people = (await pres("people")).data.people ?? (await pres2("people")).data.people;
	assert.equal(people.filter((p) => p.role === "president" && !p.disabled_at).length, 1);
	assert.deepEqual([a.data.status, b.data.status].sort(), ["last_president", "saved"]);
	// Month close against a new entry in the same month.
	await treas("check", { book: B, accountId: personal, asOf: "2027-05-31", statementKept: true });
	await treas("check", { book: B, accountId: rso, asOf: "2027-05-31", actual: 20000, statementKept: true });
	const key = (await treas("receipt", null, JPEG)).data.key;
	const [l, e] = await Promise.all([
		treas("month/lock", { book: B, month: "2027-05" }),
		treas("entry", { book: B, direction: "expense", accountId: rso, occurredOn: "2027-05-20", category: "코트", merchant: "x", purpose: "x", cents: 500, receiptKey: key, clientId: cid() }),
	]);
	const after = await book();
	const locked = after.locks.some((x) => x.month === "2027-05"), added = after.entries.some((x) => x.occurred_on === "2027-05-20");
	assert.ok(locked !== added, "exactly one of them");
	assert.deepEqual([l.data.status === "saved", e.data.status === "saved"], [locked, added]);
});

test("unlinked receipt photos: a resend makes one request; the president sees and deletes photos nothing uses", async () => {
	const { env, pres, staff1, book, treas } = await setup();
	const k1 = (await staff1("receipt", null, JPEG)).data.key, k2 = (await staff1("receipt", null, JPEG)).data.key;
	const req = { book: B, clientId: cid(), purchaseDate: "2027-02-01", merchant: "Target", purpose: "물", category: "행사·모임", cents: 1000 };
	await staff1("reimb", { ...req, receiptKey: k1 });
	await staff1("reimb", { ...req, receiptKey: k2 }); // the retry after a failed first try, with a second upload
	assert.equal((await book()).requests.length, 1);
	assert.equal((await pres("receipts/unlinked")).data.receipts.length, 0, "too new to list");
	env.FINANCE_DB.raw.exec("UPDATE receipts SET created_at = '2020-01-01T00:00:00Z'");
	assert.deepEqual((await pres("receipts/unlinked")).data.receipts.map((r) => r.receipt_key), [k2]);
	assert.equal((await treas("receipts/unlinked")).status, 403);
	assert.equal((await pres("receipt/delete", { key: k1 })).data.status, "in_use");
	assert.equal((await pres("receipt/delete", { key: k2 })).data.status, "removed");
	assert.equal(env.RECEIPTS.files.has(k2), false);
	assert.equal(env.RECEIPTS.files.has(k1), true);
});

test("drafts from photos: nothing is booked until the treasurer checks each one; booked once, or dropped with a reason", async () => {
	const { treas, staff1, book, personal, rso } = await setup();
	const k1 = (await treas("receipt", null, JPEG)).data.key, k2 = (await treas("receipt", null, JPEG)).data.key;
	const drafts = [
		{ clientId: cid(), file: "IMG_1.jpg", receiptKey: k1, occurredOn: "2027-02-03", direction: "expense", cents: 9000, accountId: personal, merchant: "CRCE", purpose: "코트", category: "코트" },
		{ clientId: cid(), file: "IMG_2.jpg", receiptKey: k2, occurredOn: "2027-02-03", direction: "expense", cents: 9000, merchant: "CRCE", flags: ["IMG_1과 같은 거래일 수 있음"] },
		{ clientId: cid(), file: "IMG_3.jpg", occurredOn: "2027-02-05", direction: "income", cents: 3000, merchant: "Zelle", category: "기타 수입", flags: "금액 흐림" },
	];
	assert.equal((await staff1("draft/add", { book: B, batch: "2월 사진", drafts })).status, 403, "staff can't");
	assert.equal((await treas("draft/add", { book: B, batch: "2월 사진", drafts })).data.status, "saved");
	assert.equal((await treas("draft/add", { book: B, batch: "2월 사진", drafts })).data.status, "saved", "a resend adds nothing");
	let b = await book();
	assert.equal(b.drafts.length, 3);
	assert.equal(b.todo.drafts_pending, 3);
	assert.equal(b.totals.balance_cents, 120000, "drafts never touch the balance");
	// Booked as checked (the treasurer fixed the purpose), once.
	const [d1, d2, d3] = b.drafts;
	const bookIt = (d, more = {}) => treas("draft/book", { book: B, draftId: d.draft_id, clientId: cid(), direction: "expense", accountId: personal, occurredOn: d.occurred_on,
		category: "코트", merchant: "CRCE", purpose: "2월 코트 예약", cents: d.cents, ...more });
	assert.equal((await bookIt(d1)).data.status, "saved");
	assert.equal((await bookIt(d1)).data.status, "already_done");
	b = await book();
	assert.equal(b.totals.balance_cents, 120000 - 9000);
	const e = b.entries.find((x) => x.purpose === "2월 코트 예약");
	assert.equal(e.receipt_key, k1, "the draft's photo is the receipt");
	assert.deepEqual([b.drafts.find((d) => d.draft_id === d1.draft_id).status, b.drafts.find((d) => d.draft_id === d1.draft_id).entry_id], ["booked", e.entry_id]);
	// The second photo was the same payment: dropped with why.
	assert.equal((await treas("draft/drop", { book: B, draftId: d2.draft_id, reason: "IMG_1과 같은 결제" })).data.status, "saved");
	assert.equal((await bookIt(d2)).data.status, "already_done");
	// A draft without its photo can't be booked until one is attached.
	assert.equal((await bookIt(d3, { direction: "income", category: "기타 수입", merchant: "가", purpose: "회비 외 입금" })).status, 400);
	await treas("draft/edit", { book: B, draftId: d3.draft_id, receiptKey: (await treas("receipt", null, JPEG)).data.key });
	assert.equal((await bookIt(d3, { direction: "income", category: "기타 수입", merchant: "가", purpose: "회비 외 입금", accountId: rso })).data.status, "saved");
	b = await book();
	assert.equal(b.todo.drafts_pending, 0);
	assert.equal(b.totals.balance_cents, 120000 - 9000 + 3000);
});

test("reading a draft's photo: fills only empty fields and marks them; the licence is the president's step; daily cap; no AI just says so", async () => {
	const { env, treas, pres, book } = await setup();
	const k = (await treas("receipt", null, JPEG)).data.key;
	await treas("draft/add", { book: B, batch: "사진만", drafts: [{ clientId: cid(), file: "a.jpg", receiptKey: k, accountId: (await book()).accounts[0].account_id, sources: { account_id: "last" } },
		{ clientId: cid(), file: "b.jpg", receiptKey: k, merchant: "직접 쓴 거래처" }] });
	const [a, b2] = (await book()).drafts;
	assert.equal((await treas("draft/read", { book: B, draftId: a.draft_id })).data.status, "ai_unavailable");
	let agreed = false;
	const seen = [];
	env.AI = { async run(model, input) {
		seen.push(input);
		if (input.prompt === "agree") { agreed = true; return { response: "ok" }; }
		if (!agreed) throw new Error("5016: Prior to using this model, you must submit the prompt 'agree'");
		return { response: 'Sure! {"date":"2027-02-03","type":"expense","amount":90,"merchant":"CRCE","purpose":"court","category":"코트","method":"카드","unsure":"카드 끝자리 흐림"}' };
	} };
	env.FINANCE_AI_DAILY = "3";
	// On localhost (wrangler dev) the binding would reach the real Workers AI: off unless asked for.
	const localReader = as(env, "treas@x.com"), localBoss = as(env, "pres@x.com");
	assert.equal((await localReader("draft/read", { book: B, draftId: a.draft_id })).data.status, "ai_unavailable", "off on localhost by default");
	assert.equal((await localBoss("ai/agree", {})).data.status, "ai_unavailable");
	assert.deepEqual(seen, [], "nothing reached the AI");
	env.FINANCE_AI_LOCAL = "1";
	const reader = as(env, "treas@x.com"), boss = as(env, "pres@x.com");
	assert.equal((await reader("draft/read", { book: B, draftId: a.draft_id })).data.status, "ai_licence", "not accepted on anyone's behalf");
	assert.equal((await reader("ai/agree", {})).status, 403, "the president's step");
	assert.equal((await boss("ai/agree", {})).data.status, "saved");
	assert.equal((await reader("draft/read", { book: B, draftId: a.draft_id })).data.status, "saved");
	assert.ok(Array.isArray(seen.at(-1).image) && seen.at(-1).image.length === JPEG.length);
	let d = (await book()).drafts.find((x) => x.draft_id === a.draft_id);
	assert.deepEqual([d.occurred_on, d.direction, d.cents, d.merchant, d.category, d.pay_method], ["2027-02-03", "expense", 9000, "CRCE", "코트", "카드"]);
	assert.deepEqual(JSON.parse(d.sources), { account_id: "last", occurred_on: "photo", direction: "photo", cents: "photo", merchant: "photo", purpose: "photo", category: "photo", pay_method: "photo" });
	assert.match(d.flags, /카드 끝자리 흐림/);
	await reader("draft/read", { book: B, draftId: b2.draft_id });
	d = (await book()).drafts.find((x) => x.draft_id === b2.draft_id);
	assert.equal(d.merchant, "직접 쓴 거래처", "what was typed stays");
	assert.equal(JSON.parse(d.sources).merchant, undefined);
	// A dropped draft isn't brought back by a late read.
	await treas("draft/drop", { book: B, draftId: b2.draft_id, reason: "같은 결제" });
	assert.equal((await reader("draft/read", { book: B, draftId: b2.draft_id })).data.status, "no_photo");
	assert.equal((await book()).drafts.find((x) => x.draft_id === b2.draft_id).status, "dropped");
	assert.equal((await reader("draft/read", { book: B, draftId: a.draft_id })).data.status, "ai_limit", "three reads a day here (failed ones count)");
	void pres;
});

test("held accounts close line by line: an open line blocks; a timing line needs a reason and a day, then comes due the next month", async () => {
	const { treas, pres, book, personal, rso } = await setup();
	const put = (date, cents, direction = "income") => entry(treas, { book: B, direction, accountId: personal, occurredOn: date, category: direction === "income" ? "스폰서" : "장비", merchant: "x", purpose: "x", cents, clientId: cid() });
	await put("2027-03-05", 5000); await put("2027-03-30", 5000, "expense");
	const [inE, outE] = (await book()).entries;
	await treas("check", { book: B, accountId: rso, asOf: "2027-03-31", actual: 20000, statementKept: true });
	await treas("check/mark", { book: B, entryId: inE.entry_id });
	await treas("check", { book: B, accountId: personal, asOf: "2027-03-31", statementKept: true });
	let b = await book();
	assert.deepEqual(b.close.find((c) => c.month === "2027-03").problems, [{ account_id: personal, problem: "lines" }]);
	assert.equal((await treas("month/lock", { book: B, month: "2027-03" })).data.status, "not_ready");
	// The cheque written on the 30th isn't on March's statement yet: deferred, with why and when.
	assert.equal((await treas("check/mark", { book: B, entryId: outE.entry_id, state: "deferred", reason: "3/30 수표, 아직 안 빠짐" })).status, 400, "needs a day");
	await treas("check/mark", { book: B, entryId: outE.entry_id, state: "deferred", reason: "3/30 수표, 아직 안 빠짐", nextCheck: "2027-04-10" });
	assert.equal((await treas("month/lock", { book: B, month: "2027-03" })).data.status, "saved");
	// April: that line is due; April can't close until it turns up (marked found, March stays closed).
	await treas("check", { book: B, accountId: rso, asOf: "2027-04-30", actual: 20000, statementKept: true });
	await treas("check", { book: B, accountId: personal, asOf: "2027-04-30", statementKept: true });
	assert.deepEqual((await book()).close.find((c) => c.month === "2027-04").problems, [{ account_id: personal, problem: "lines" }]);
	assert.equal((await treas("month/lock", { book: B, month: "2027-04" })).data.status, "not_ready");
	assert.equal((await treas("check/mark", { book: B, entryId: outE.entry_id, on: false })).data.status, "saved");
	assert.equal((await book()).marks.find((m) => m.entry_id === outE.entry_id).state, "deferred", "a closed month's line isn't unmarked");
	await treas("check/mark", { book: B, entryId: outE.entry_id, state: "found" });
	assert.equal((await treas("month/lock", { book: B, month: "2027-04" })).data.status, "saved");
	void pres;
});

test("bank timing differences: the day to look again, then marked cleared next month (the note stays)", async () => {
	const { treas, book, personal, rso } = await setup();
	await treas("check", { book: B, accountId: personal, asOf: "2027-03-31", statementKept: true });
	await treas("check", { book: B, accountId: rso, asOf: "2027-03-31", actual: 19000, explained: -1000, nextCheck: "2027-04-05", note: "$10 SOFC 처리 중", statementKept: true });
	assert.equal((await treas("month/lock", { book: B, month: "2027-03" })).data.status, "saved");
	await treas("check", { book: B, accountId: personal, asOf: "2027-04-30", statementKept: true });
	await treas("check", { book: B, accountId: rso, asOf: "2027-04-30", actual: 20000, statementKept: true });
	assert.deepEqual((await book()).close.find((c) => c.month === "2027-04").problems, [{ account_id: rso, problem: "carried" }]);
	assert.equal((await treas("month/lock", { book: B, month: "2027-04" })).data.status, "not_ready");
	const march = (await book()).accounts[1].checks.find((c) => c.as_of === "2027-03-31");
	assert.equal((await treas("check/check-resolve", { book: B, checkId: march.check_id, note: "4/3 SOFC 반영 확인" })).data.status, "saved");
	const after = (await book()).accounts[1].checks.find((c) => c.check_id === march.check_id);
	assert.deepEqual([after.note, after.resolve_note], ["$10 SOFC 처리 중", "4/3 SOFC 반영 확인"]);
	assert.equal((await treas("month/lock", { book: B, month: "2027-04" })).data.status, "saved");
});

test("close and entry in each order: close first refuses the entry; entry first refuses the close until checked again", async () => {
	const { treas, book, personal, rso } = await setup();
	const checkAll = async (m) => {
		for (const e of (await book()).entries.filter((x) => x.account_id === personal && x.occurred_on.startsWith(m))) await treas("check/mark", { book: B, entryId: e.entry_id });
		await treas("check", { book: B, accountId: personal, asOf: `${m}-31`, statementKept: true });
		await treas("check", { book: B, accountId: rso, asOf: `${m}-31`, actual: (await book()).accounts[1].balance_cents, statementKept: true });
	};
	const add = (date, acct) => entry(treas, { book: B, direction: "expense", accountId: acct, occurredOn: date, category: "코트", merchant: "x", purpose: "x", cents: 500, clientId: cid() });
	await checkAll("2027-05");
	assert.equal((await treas("month/lock", { book: B, month: "2027-05" })).data.status, "saved");
	assert.equal((await add("2027-05-20", rso)).data.status, "month_locked");
	await checkAll("2027-07");
	assert.equal((await add("2027-07-20", rso)).data.status, "saved");
	assert.equal((await treas("month/lock", { book: B, month: "2027-07" })).data.status, "not_ready", "the check no longer matches");
	await checkAll("2027-07");
	assert.equal((await treas("month/lock", { book: B, month: "2027-07" })).data.status, "saved");
});

test("a ledger line resolves one missing statement line only; a photo cleaned up can't be filed; stray files are listed", async () => {
	const { env, treas, staff1, pres, book, personal } = await setup();
	await entry(treas, { book: B, direction: "expense", accountId: personal, occurredOn: "2027-04-09", category: "코트", merchant: "CRCE", purpose: "x", cents: 3000, clientId: cid() });
	for (const _ of [1, 2]) await treas("check/gap", { book: B, accountId: personal, occurredOn: "2027-04-09", cents: -3000, memo: "CRCE", clientId: cid() });
	let b = await book();
	const e = b.entries[0];
	assert.equal((await treas("check/gap-close", { book: B, gapId: b.gaps[0].gap_id, entryId: e.entry_id })).data.status, "saved");
	assert.equal((await treas("check/gap-close", { book: B, gapId: b.gaps[1].gap_id, entryId: e.entry_id })).data.status, "unchanged", "already used for the other one");
	// A photo removed before the request is filed: the request isn't filed (no request without its receipt).
	const k = (await staff1("receipt", null, JPEG)).data.key;
	env.FINANCE_DB.raw.exec("UPDATE receipts SET created_at = '2020-01-01T00:00:00Z'");
	assert.equal((await pres("receipt/delete", { key: k })).data.status, "removed");
	const req = { book: B, clientId: cid(), purchaseDate: "2027-02-01", merchant: "Target", purpose: "물", category: "행사·모임", cents: 1000, receiptKey: k };
	const filed = await staff1("reimb", req);
	assert.notEqual(filed.data.status, "saved");
	assert.equal((await book()).requests.length, 0);
	// A file left in storage with no record (a save that stopped halfway) is listed and can be removed.
	env.RECEIPTS.files.set("r/00000000-0000-4000-8000-000000000000", { bytes: JPEG, uploaded: new Date("2020-01-01") });
	const list = (await pres("receipts/unlinked")).data.receipts;
	assert.ok(list.some((r) => r.receipt_key === "r/00000000-0000-4000-8000-000000000000" && r.no_record));
	assert.equal((await pres("receipt/delete", { key: "r/00000000-0000-4000-8000-000000000000" })).data.status, "removed");
	assert.equal(env.RECEIPTS.files.has("r/00000000-0000-4000-8000-000000000000"), false);
});

test("proof kind: a payment screenshot is marked apart from an itemised receipt", async () => {
	const { treas, book, personal } = await setup();
	await entry(treas, { book: B, direction: "expense", accountId: personal, occurredOn: "2026-12-20", category: "코트", merchant: "CRCE", purpose: "x", cents: 3000, proof: "payment", clientId: cid() });
	let e = (await book()).entries[0];
	assert.equal(e.proof, "payment");
	await treas("entry/edit", edit(e, { proof: "receipt", receipt_key: e.receipt_key }, "영수증 찾음"));
	assert.equal((await book()).entries[0].proof, "receipt");
	assert.equal((await entry(treas, { book: B, direction: "expense", accountId: personal, occurredOn: "2026-12-21", category: "코트", merchant: "x", purpose: "x", cents: 1, proof: "photo", clientId: cid() })).status, 400);
});

test("carrying a semester on: balances, unpaid requests and unfinished SORF items move once; the old book ends and its numbers stay", async () => {
	const { env, treas, staff1, book, personal, rso, pres } = await setup();
	const old = (await book());
	// The old semester: a move across the year end (out Dec 30, the bank shows it in Jan), an item bought and not refunded,
	// an approved request not paid, a request still under review.
	await treas("transfer", { book: B, fromAccountId: personal, toAccountId: rso, cents: 10000, occurredOn: "2027-05-30", memo: "RSO로", clientId: cid() });
	await treas("grant/create", { book: B, clientId: cid(), label: "SORF 1차" });
	let b = await book();
	await treas("item/add", { book: B, grantId: b.grants[0].grant_id, clientId: cid(), name: "공", requested: 5000 });
	b = await book();
	const it = b.grants[0].items[0];
	await treas("item/edit", { book: B, itemId: it.item_id, name: it.name, requested: 5000, decision: "approved", approved: 5000, refundRequestedOn: null });
	await treas("item/buy", { book: B, itemId: it.item_id, cents: 4800, accountId: personal, occurredOn: "2027-05-10", category: "장비", merchant: "Amazon", receiptKey: (await treas("receipt", null, JPEG)).data.key, clientId: cid() });
	for (const [p, c] of [["물", 2599], ["콘", 1000]]) await staff1("reimb", { book: B, clientId: cid(), purchaseDate: "2027-05-20", merchant: "Target", purpose: p, category: "장비", cents: c, receiptKey: (await staff1("receipt", null, JPEG)).data.key });
	b = await book();
	await treas("reimb/approve", { book: B, reqId: b.requests.find((r) => r.purpose === "물").req_id });
	b = await book();
	const before = { balance: b.totals.balance_cents, accounts: b.accounts.map((a) => a.balance_cents), income: b.totals.income_cents, expense: b.totals.expense_cents };
	// Something already dated after the start in the old book stops it.
	const late = await entry(treas, { book: B, direction: "income", accountId: personal, occurredOn: "2027-06-02", category: "스폰서", merchant: "x", purpose: "x", cents: 100, clientId: cid() });
	const carry = { book: "FA27", carryFrom: B, startOn: "2027-06-01", defaultDues: 3000 };
	assert.equal((await treas("book/create", carry)).data.status, "old_has_later");
	await pres("entry/void", { book: B, entryId: (await book()).entries.find((e) => e.cents === 100).entry_id, reason: "다음 학기 것" });
	void late;
	assert.equal((await treas("book/create", carry)).data.status, "saved");
	assert.equal((await treas("book/create", { ...carry, book: "SU27" })).data.status, "already_carried");
	const nb = async () => (await treas(`book?book=FA27`)).data;
	let n = await nb();
	assert.deepEqual(n.accounts.map((a) => [a.name, a.kind, a.opening_cents, a.opening_on]), old.accounts.map((a, i) => [a.name, a.kind, before.accounts[i], "2027-06-01"]));
	assert.deepEqual(n.requests.map((r) => [r.purpose, r.stage, r.carried_from != null]), [["물", "to_pay", true], ["콘", "review", true]]);
	assert.deepEqual([n.grants[0].label, n.grants[0].items[0].stage, n.grants[0].items[0].bought_cents, n.grants[0].refund_waiting_cents], ["SORF 1차", "bought", 4800, 4800]);
	// The old book: requests and the item marked carried, nothing more counted there, nothing dated on or after the start goes in.
	b = await book();
	assert.deepEqual(b.requests.map((r) => r.stage), ["carried", "carried"]);
	assert.deepEqual([b.grants[0].items[0].stage, b.grants[0].refund_waiting_cents, b.todo.requests_to_pay], ["carried", 0, 0]);
	assert.equal((await entry(treas, { book: B, direction: "income", accountId: personal, occurredOn: "2027-06-03", category: "스폰서", merchant: "x", purpose: "x", cents: 100, clientId: cid() })).data.status, "after_end");
	// The new semester: the request paid and the refund received, each once, here.
	const fa = as(env, "treas@x.com");
	const payReq = n.requests.find((r) => r.purpose === "물");
	assert.equal((await fa("reimb/pay", { book: "FA27", reqId: payReq.req_id, accountId: n.accounts[0].account_id, occurredOn: "2027-06-05", clientId: cid(), seenCents: payReq.cents, seenVersion: payReq.version })).data.status, "saved");
	const item = n.grants[0].items[0];
	assert.equal((await fa("grant/receipt", { book: "FA27", grantId: n.grants[0].grant_id, cents: 4800, accountId: n.accounts[0].account_id, occurredOn: "2027-06-10", parts: [{ itemId: item.item_id, cents: 4800 }], clientId: cid() })).data.status, "saved");
	n = await nb();
	assert.deepEqual([n.grants[0].items[0].stage, n.grants[0].refund_waiting_cents, n.todo.requests_to_pay], ["refunded", 0, 0]);
	assert.equal(n.accounts[0].balance_cents, before.accounts[0] - 2599 + 4800);
	b = await book();
	assert.deepEqual({ balance: b.totals.balance_cents, accounts: b.accounts.map((a) => a.balance_cents), income: b.totals.income_cents, expense: b.totals.expense_cents }, before, "the old book's numbers didn't move");
});

test("typed in for someone else: the president or treasurer files a request as a person on the list; staff can't; the log keeps who typed it", async () => {
	const { treas, staff1, staff2, book } = await setup();
	const key = (await treas("receipt", null, JPEG)).data.key;
	const req = { book: B, clientId: cid(), purchaseDate: "2027-02-01", merchant: "Target", purpose: "시작 자금 반환", category: "기타 지출", cents: 10000, receiptKey: key, forEmail: "staff1@x.com" };
	assert.equal((await treas("reimb", req)).data.status, "saved");
	const b = await book();
	assert.equal(b.requests[0].requester_email, "staff1@x.com", "the request is the staff member's");
	assert.equal(b.changes[0].by, "treas@x.com", "the log keeps who typed it");
	assert.match(b.changes[0].after_json, /"entered_for":true/);
	assert.equal((await staff1(`mine?book=${B}`)).data.requests.length, 1, "they see it as their own");
	const k2 = (await staff2("receipt", null, JPEG)).data.key;
	assert.equal((await staff2("reimb", { ...req, clientId: cid(), receiptKey: k2 })).status, 403, "staff can't file for others");
	assert.equal((await treas("reimb", { ...req, clientId: cid(), forEmail: "nobody@example.com" })).data.status, "not_in_people");
});

test("no receipt: only the president can record or keep an entry without one", async () => {
	const { treas, pres, book, personal } = await setup();
	const e = { book: B, direction: "income", accountId: personal, occurredOn: "2027-02-01", category: "기타 수입", merchant: "홍지환", purpose: "동아리 초기 자금 (나중에 돌려줌)", cents: 12000 };
	assert.equal((await treas("entry", { ...e, clientId: cid() })).data.error, "bad_entry", "the treasurer still needs a photo");
	assert.equal((await pres("entry", { ...e, clientId: cid() })).data.status, "saved");
	const row = (await book()).entries.find((x) => x.purpose.startsWith("동아리 초기"));
	assert.equal(row.receipt_key, null);
	assert.equal((await book()).totals.balance_cents, 120000 + 12000);
	const seen = Object.fromEntries(["occurred_on", "account_id", "cents", "category", "merchant", "purpose", "linked_grant_id", "event_id", "receipt_key", "pay_method", "note", "proof"].map((f) => [f, row[f] ?? null]));
	assert.equal((await treas("entry/edit", { book: B, entryId: row.entry_id, seen, next: { ...seen, note: "돌려줄 돈" }, reason: "메모" })).data.error, "bad_edit", "the treasurer can't keep it without a photo");
	assert.equal((await pres("entry/edit", { book: B, entryId: row.entry_id, seen, next: { ...seen, note: "돌려줄 돈" }, reason: "메모" })).data.status, "saved");
});

test("requests without a photo: only the president files one; the payout and carry-over still work", async () => {
	const { treas, pres, staff1, book, personal } = await setup();
	const req = { book: B, clientId: cid(), purchaseDate: "2027-02-01", merchant: "Zelle", purpose: "초기 자금 반환", category: "기타 지출", cents: 12000 };
	assert.equal((await staff1("reimb", req)).data.error, "bad_request", "staff still need a photo");
	assert.equal((await treas("reimb", { ...req, clientId: cid() })).data.error, "bad_request", "the treasurer still needs a photo");
	assert.equal((await pres("reimb", req)).data.status, "saved");
	assert.equal((await pres("reimb", { ...req, clientId: cid(), forEmail: "staff1@x.com" })).data.status, "saved");
	const b = await book();
	assert.equal(b.requests.length, 2);
	assert.ok(b.requests.every((r) => r.receipt_key == null));
	const mine = b.requests.find((r) => r.requester_email === "staff1@x.com");
	assert.equal((await treas("reimb/approve", { book: B, reqId: mine.req_id })).data.status, "saved");
	const pay = { book: B, reqId: mine.req_id, accountId: personal, occurredOn: "2027-02-08", clientId: cid(), seenCents: 12000 };
	assert.equal((await payOut(treas, book, pay)).data.status, "saved");
	assert.equal((await book()).totals.balance_cents, 120000 - 12000);
});

test("people list: only the president sees emails; the treasurer types a request in by picking a person", async () => {
	const { treas, pres, staff1, book } = await setup();
	const forPres = (await pres("people")).data.people;
	assert.ok(forPres.every((p) => p.email), "the president sees every email");
	const forTreas = (await treas("people")).data.people;
	assert.ok(forTreas.every((p) => !("email" in p)), "the treasurer sees no email");
	assert.equal(forTreas.filter((p) => p.is_me).length, 1);
	const s1 = forTreas.find((p) => p.name === "임원1");
	const key = (await treas("receipt", null, JPEG)).data.key;
	const req = { book: B, clientId: cid(), purchaseDate: "2027-02-01", merchant: "Zelle", purpose: "시작 자금 반환", category: "기타 지출", cents: 5000, receiptKey: key, forPerson: s1.person_id };
	assert.equal((await treas("reimb", req)).data.status, "saved");
	assert.equal((await book()).requests[0].requester_email, "staff1@x.com");
	assert.equal((await staff1(`mine?book=${B}`)).data.requests.length, 1);
	const gone = forTreas.find((p) => p.disabled_at);
	assert.equal((await treas("reimb", { ...req, clientId: cid(), forPerson: gone.person_id })).data.status, "not_in_people", "someone taken off the list can't be picked");
});

test("name-only people: the president adds someone without an email, files a request for them, then puts an email on them", async () => {
	const { env, pres, treas, book } = await setup();
	assert.equal((await treas("people/add", { noEmail: true, name: "노윤오" })).status, 403, "only the president");
	assert.equal((await pres("people/add", { noEmail: true, name: "노윤오", role: "president" })).data.status, "saved");
	const p = (await pres("people")).data.people.find((x) => x.name === "노윤오");
	assert.ok(p.email.startsWith("noemail:"));
	assert.equal((await pres("people/add", { noEmail: true, name: "노윤오" })).data.status, "exists", "the same name isn't added twice");
	assert.equal(p.role, "staff", "always staff, whatever was sent");
	assert.equal((await pres("people/update", { email: p.email, role: "treasurer" })).data.error, "bad_person", "can't be given a ledger role");
	const req = { book: B, clientId: cid(), purchaseDate: "2026-08-21", merchant: "Zelle", purpose: "초기 자금 반환", category: "기타 지출", cents: 7000, forPerson: p.person_id };
	assert.equal((await pres("reimb", req)).data.status, "saved");
	assert.equal((await book()).requests[0].requester_name, "노윤오");
	assert.equal((await pres("people/set-email", { key: p.email, email: "Yunoh@Example.com" })).data.status, "saved");
	assert.equal((await book()).requests[0].requester_email, "yunoh@example.com", "the request follows the person");
	const yunoh = as(env, "yunoh@example.com");
	assert.equal((await yunoh(`mine?book=${B}`)).data.requests.length, 1, "they can now log in and see it");
	assert.equal((await pres("people/set-email", { key: p.email, email: "x@example.com" })).data.error, "no_person", "the name-only key is gone");
});

test("semester-end count: one amount per account against the ledger; a difference needs a note", async () => {
	const { treas, staff1, book, personal } = await setup();
	const c = { book: B, accountId: personal, asOf: "2027-05-10", actual: 100000 };
	assert.equal((await treas("count", c)).data.status, "saved", "matches the opening 1000.00");
	let a = (await book()).accounts.find((x) => x.account_id === personal);
	assert.ok(a.checks.at(-1).matched);
	assert.equal((await treas("count", { ...c, actual: 98000 })).data.status, "need_note");
	assert.equal((await treas("count", { ...c, actual: 98000, note: "현금 $20 보관 중 분실 확인 중" })).data.status, "saved");
	a = (await book()).accounts.find((x) => x.account_id === personal);
	assert.equal(a.checks.at(-1).difference_cents, -2000);
	assert.equal((await staff1("count", c)).status, 403, "staff can't");
});

test("request fix: a photo can be added or replaced before payout; the old one is logged", async () => {
	const { pres, treas, book } = await setup();
	const req = { book: B, clientId: cid(), purchaseDate: "2026-08-18", merchant: "Amazon", purpose: "풋살공", category: "장비", cents: 5513 };
	assert.equal((await pres("reimb", req)).data.status, "saved");
	const r = (await book()).requests[0];
	const key = (await treas("receipt", null, JPEG)).data.key;
	const fix = { book: B, reqId: r.req_id, purchaseDate: r.purchase_date, merchant: r.merchant, purpose: r.purpose, category: r.category, cents: r.cents, reason: "주문 내역 사진 붙임", receiptKey: key };
	assert.equal((await treas("reimb/edit", fix)).data.status, "saved");
	assert.equal((await book()).requests[0].receipt_key, key);
	const key2 = (await treas("receipt", null, JPEG)).data.key;
	assert.equal((await treas("reimb/edit", { ...fix, receiptKey: key2, reason: "사진 잘못 올림" })).data.status, "saved");
	const b = await book();
	assert.equal(b.requests[0].receipt_key, key2);
	assert.match(b.changes.find((c) => c.reason === "사진 잘못 올림").before_json, new RegExp(key.replaceAll("/", "\\/")));
	assert.equal((await treas("reimb/edit", { ...fix, receiptKey: undefined, reason: "그대로" })).data.status, "unchanged", "no new photo keeps the current one");
});

test("pay many: one person's approved requests paid in one go, each its own entry; a changed one stops the whole batch", async () => {
	const { pres, treas, book, personal } = await setup();
	for (const [p, c] of [["콘", 2611], ["공", 5513], ["조끼", 9394]]) {
		await pres("reimb", { book: B, clientId: cid(), purchaseDate: "2026-08-18", merchant: "Amazon", purpose: p, category: "장비", cents: c });
	}
	for (const r of (await book()).requests) await treas("reimb/approve", { book: B, reqId: r.req_id });
	let reqs = (await book()).requests;
	const items = reqs.map((r) => ({ reqId: r.req_id, clientId: cid(), seenCents: r.cents, seenVersion: r.version }));
	const stale = items.map((x, i) => (i === 0 ? { ...x, seenCents: x.seenCents + 1 } : x));
	assert.equal((await treas("reimb/pay-many", { book: B, accountId: personal, occurredOn: "2026-12-14", items: stale })).data.status, "changed_elsewhere");
	assert.equal((await book()).entries.filter((e) => e.source === "reimbursement").length, 0, "nothing written");
	const r = await treas("reimb/pay-many", { book: B, accountId: personal, occurredOn: "2026-12-14", items });
	assert.equal(r.data.status, "saved");
	assert.equal(r.data.count, 3);
	const b = await book();
	assert.equal(b.entries.filter((e) => e.source === "reimbursement" && !e.voided_at).length, 3);
	assert.ok(b.requests.every((x) => x.stage === "paid"));
	assert.equal(b.totals.balance_cents, 100000 + 20000 - (2611 + 5513 + 9394));
	assert.equal((await treas("reimb/pay-many", { book: B, accountId: personal, occurredOn: "2026-12-14", items })).data.status, "not_payable", "a resend doesn't pay twice");
	assert.equal((await book()).entries.filter((e) => e.source === "reimbursement" && !e.voided_at).length, 3);
});

test("change log: only the president gets it", async () => {
	const { pres, treas } = await setup();
	assert.ok((await pres(`book?book=${B}`)).data.changes.length > 0);
	assert.equal((await treas(`book?book=${B}`)).data.changes.length, 0);
});
