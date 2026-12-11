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
		bind: (...next) => statement(sql, next),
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
		async put(key, bytes, opts) { files.set(key, { bytes: new Uint8Array(bytes), type: opts?.httpMetadata?.contentType }); },
		async get(key) { const f = files.get(key); return f ? { body: f.bytes } : null; },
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

const FIELDS = ["occurred_on", "account_id", "cents", "category", "merchant", "purpose", "linked_grant_id", "event_id", "receipt_key"];
/** What the page sends to fix an entry: what it showed, and the same with `changes` applied (cents as a positive amount). */
function edit(e, changes, reason) {
	const seen = Object.fromEntries(FIELDS.map((f) => [f, e[f] ?? null]));
	return { book: "SP27", entryId: e.entry_id, seen, next: { ...seen, cents: Math.abs(e.cents), ...changes }, reason };
}

/** A direct entry, with the receipt photo it needs uploaded first by the same person. */
const entry = async (call, body) => call("entry", { ...body, receiptKey: body.receiptKey ?? (await call("receipt", null, JPEG)).data.key });

let n = 0;
const cid = () => `client-${String(++n).padStart(6, "0")}`;

async function setup() {
	const env = { FINANCE_DB: financeDb(), RECEIPTS: bucket(), ASSETS: { fetch() { throw Error("no assets"); } } };
	const treas = as(env, "treas@x.com"), pres = as(env, "Pres@X.com");
	const r = await treas("book/create", { book: B, defaultDues: 3000, accounts: [{ name: "개인 계좌", opening: 100000 }, { name: "RSO 계좌", opening: 20000 }] });
	assert.equal(r.data.status, "saved");
	const book = async () => (await treas(`book?book=${B}`)).data;
	const acct = (await book()).accounts;
	return { env, treas, pres, staff1: as(env, "staff1@x.com"), staff2: as(env, "staff2@x.com"), book, personal: acct[0].account_id, rso: acct[1].account_id };
}

test("dues: confirming twice books one payment; undo then confirm again leaves one live payment", async () => {
	const { treas, book, personal } = await setup();
	await treas("dues/add", { book: B, members: [{ name: "가", playerId: "P001" }, { name: "나" }] });
	const ga = (await book()).dues.find((d) => d.name === "가");
	const pay = { book: B, memberId: ga.member_id, accountId: personal, occurredOn: "2027-02-06", clientId: cid() };
	assert.equal((await treas("dues/pay", pay)).data.status, "saved");
	assert.equal((await treas("dues/pay", pay)).data.status, "already_saved", "the same request resent");
	const second = await treas("dues/pay", { ...pay, clientId: cid() });
	assert.equal(second.status, 409, "a second tap is a new request");
	assert.equal(second.data.status, "already_paid");
	let b = await book();
	assert.equal(b.entries.filter((e) => e.source === "dues").length, 1);
	assert.equal(b.totals.balance_cents, 120000 + 3000);
	assert.equal(b.dues.find((d) => d.name === "가").status, "paid");
	assert.equal((await treas("dues/unpay", { book: B, memberId: ga.member_id, reason: "잘못 누름" })).data.status, "voided");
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
	const { treas, staff1, staff2, book, personal } = await setup();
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
	const pay = { book: B, reqId, accountId: personal, occurredOn: "2027-02-08", clientId: cid() };
	assert.equal((await treas("reimb/pay", pay)).data.status, "not_payable");
	assert.equal((await treas("reimb/approve", { book: B, reqId })).data.status, "saved");
	b = await book();
	assert.equal(b.totals.to_pay_cents, 2599);
	assert.equal(b.todo.requests_to_pay, 1);
	const p2 = { ...pay, clientId: cid() };
	assert.equal((await treas("reimb/pay", p2)).data.status, "saved");
	assert.equal((await treas("reimb/pay", { ...pay, clientId: cid() })).data.status, "not_payable", "a second tap pays nothing");
	b = await book();
	assert.equal(b.entries.filter((e) => e.source === "reimbursement" && !e.voided_at).length, 1);
	assert.equal(b.totals.balance_cents, 120000 - 2599);
	assert.equal(b.requests[0].stage, "paid");
	assert.equal(b.entries.find((e) => e.source === "reimbursement").receipt_key, up.data.key, "the receipt follows the payout");
	assert.equal((await staff1(`mine?book=${B}`)).data.requests[0].stage, "paid");
	assert.equal((await treas("reimb/unpay", { book: B, reqId, reason: "송금 전에 잘못 누름" })).data.status, "voided");
	b = await book();
	assert.equal(b.requests[0].stage, "to_pay");
	assert.equal(b.totals.balance_cents, 120000);
	assert.equal((await treas("reimb/pay", { ...pay, clientId: cid() })).data.status, "saved");
	assert.equal((await book()).entries.filter((e) => e.source === "reimbursement" && !e.voided_at).length, 1);
	// Payouts are fixed from the reimbursement screen, not edited in the ledger.
	const payout = (await book()).entries.find((e) => e.source === "reimbursement" && !e.voided_at);
	assert.equal((await treas("entry/edit", edit(payout, { cents: 100 }, "x"))).data.status, "changed_elsewhere");
});

test("SORF: asking and approval move nothing; only money received does, split, edited and voided", async () => {
	const { treas, book, personal, rso } = await setup();
	const g = { book: B, clientId: cid(), label: "실내 코트 비용", planned: 60000 };
	assert.equal((await treas("grant/create", g)).data.status, "saved");
	assert.equal((await treas("grant/create", g)).data.status, "saved");
	let b = await book();
	assert.equal(b.grants.length, 1, "a resend makes one line");
	const grantId = b.grants[0].grant_id;
	await treas("grant/edit", { book: B, grantId, label: "실내 코트 비용", planned: 60000, applied: 60000, approved: 50000 });
	b = await book();
	assert.equal(b.totals.balance_cents, 120000, "applied and approved don't change the balance");
	assert.equal(b.grants[0].waiting_cents, 50000);
	assert.equal(b.grants[0].stage, "waiting");
	const r1 = { book: B, grantId, cents: 30000, accountId: rso, occurredOn: "2027-02-10", clientId: cid() };
	assert.equal((await treas("grant/receipt", r1)).data.status, "saved");
	assert.equal((await treas("grant/receipt", r1)).data.status, "already_saved");
	await treas("grant/receipt", { ...r1, cents: 20000, clientId: cid(), occurredOn: "2027-03-01" });
	b = await book();
	assert.deepEqual([b.grants[0].received_cents, b.grants[0].waiting_cents, b.grants[0].stage], [50000, 0, "received"]);
	assert.equal(b.accounts.find((a) => a.account_id === rso).balance_cents, 20000 + 50000);
	assert.equal(b.totals.income_cents, 50000);
	// A received amount fixed, then voided: received, waiting, income and balance all follow.
	const first = b.entries.find((e) => e.grant_id === grantId && e.cents === 30000);
	assert.equal((await treas("entry/edit", edit(first, { cents: 25000 }, "실제 입금액 확인"))).data.status, "saved");
	assert.equal((await treas("entry/edit", edit(first, { cents: 26000 }, "x"))).data.status, "changed_elsewhere", "an edit made on an old value");
	b = await book();
	assert.deepEqual([b.grants[0].received_cents, b.grants[0].waiting_cents, b.grants[0].stage], [45000, 5000, "partly_received"]);
	assert.equal((await treas("entry/void", { book: B, entryId: first.entry_id, reason: "중복 입력" })).data.status, "voided");
	b = await book();
	assert.deepEqual([b.grants[0].received_cents, b.grants[0].waiting_cents], [20000, 30000]);
	assert.equal(b.totals.balance_cents, 120000 + 20000);
	// Spending paid from the grant shows against it.
	await entry(treas, { book: B, direction: "expense", accountId: rso, occurredOn: "2027-02-12", category: "코트", merchant: "CRCE", purpose: "코트 예약", cents: 25000, linkedGrantId: grantId, clientId: cid() });
	b = await book();
	assert.equal(b.grants[0].linked_spending_cents, 25000);
	// A line with history - even only voided money - can't be cancelled, and stays listed.
	assert.equal((await treas("grant/cancel", { book: B, grantId })).data.status, "has_history");
	const g2 = { book: B, clientId: cid(), label: "장비", planned: 18000 };
	await treas("grant/create", g2);
	const id2 = (await book()).grants.find((x) => x.label === "장비").grant_id;
	await treas("grant/receipt", { book: B, grantId: id2, cents: 1000, accountId: personal, occurredOn: "2027-02-11", clientId: cid() });
	const e2 = (await book()).entries.find((e) => e.grant_id === id2);
	await treas("entry/void", { book: B, entryId: e2.entry_id, reason: "잘못 입력" });
	assert.equal((await treas("grant/cancel", { book: B, grantId: id2 })).data.status, "has_history", "a voided receipt still protects the line");
	const g3 = { book: B, clientId: cid(), label: "취소할 항목", planned: 5000 };
	await treas("grant/create", g3);
	const id3 = (await book()).grants.find((x) => x.label === "취소할 항목").grant_id;
	assert.equal((await treas("grant/cancel", { book: B, grantId: id3 })).data.status, "cancelled");
	assert.equal((await book()).grants.length, 3, "a cancelled line is kept, marked cancelled");
});

test("a balance check is flagged as out of date after any change, even when the total comes out the same", async () => {
	const { treas, pres, book, personal } = await setup();
	assert.equal((await pres("check", { book: B, accountId: personal, checkedOn: "2027-02-15", actual: 100000 })).data.status, "saved");
	let a = (await book()).accounts.find((x) => x.account_id === personal);
	assert.deepEqual([a.last_check.changed_since, a.last_check.difference_cents], [false, 0]);
	await entry(treas, { book: B, direction: "income", accountId: personal, occurredOn: "2027-02-16", category: "스폰서", merchant: "Masijta", purpose: "후원", cents: 5000, clientId: cid() });
	await entry(treas, { book: B, direction: "expense", accountId: personal, occurredOn: "2027-02-16", category: "장비", merchant: "Amazon", purpose: "공", cents: 5000, clientId: cid() });
	a = (await book()).accounts.find((x) => x.account_id === personal);
	assert.equal(a.balance_cents, 100000, "same balance as at the check");
	assert.equal(a.last_check.changed_since, true);
});

test("a move between accounts changes both balances, not income or spending, and is voided whole", async () => {
	const { treas, book, personal, rso } = await setup();
	const t = { book: B, fromAccountId: personal, toAccountId: rso, cents: 15000, occurredOn: "2027-02-20", memo: "RSO로 이동", clientId: cid() };
	assert.equal((await treas("transfer", t)).data.status, "saved");
	assert.equal((await treas("transfer", t)).data.status, "already_saved");
	let b = await book();
	assert.deepEqual(b.accounts.map((a) => a.balance_cents), [85000, 35000]);
	assert.deepEqual([b.totals.income_cents, b.totals.expense_cents, b.totals.balance_cents], [0, 0, 120000]);
	const half = b.entries.find((e) => e.source === "transfer");
	await treas("entry/void", { book: B, entryId: half.entry_id, reason: "취소" });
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
	const { treas, book, personal } = await setup();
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
	assert.equal((await treas("entry/void", { book: B, entryId: row.entry_id })).status, 400, "no reason");
	const rev = b.book.revision;
	assert.equal((await treas("entry/void", { book: B, entryId: row.entry_id, reason: "취소" })).data.status, "voided");
	assert.equal((await treas("entry/void", { book: B, entryId: row.entry_id, reason: "취소" })).data.status, "unchanged");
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
});

test("receipts: only real images up to 2 MB", async () => {
	const { staff1, env } = await setup();
	assert.equal((await staff1("receipt", null, new TextEncoder().encode("<html>not an image</html>"))).status, 415);
	const big = new Uint8Array(2_000_001); big.set(JPEG);
	assert.equal((await staff1("receipt", null, big)).status, 413);
	assert.equal(env.RECEIPTS.files.size, 0);
});

test("CSV export: every entry with its status, no spreadsheet formulas, and a summary from live entries", async () => {
	const { treas, book, personal } = await setup();
	await entry(treas, { book: B, direction: "income", accountId: personal, occurredOn: "2027-02-01", category: "기타 수입", merchant: "=HYPERLINK(1)", purpose: "test", cents: 500, clientId: cid() });
	const id = (await book()).entries[0].entry_id;
	await treas("entry/void", { book: B, entryId: id, reason: "test" });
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
	await treas("reimb/pay", { book: B, reqId, accountId: personal, occurredOn: "2027-05-02", clientId: cid() });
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
	const list = (await treas("people")).data.people;
	assert.ok(list.some((p) => p.email === "new@x.com" && p.disabled_at), "a removed person stays listed as removed");
	assert.equal((await as(env, "staff1@x.com")("people")).status, 403);
});
