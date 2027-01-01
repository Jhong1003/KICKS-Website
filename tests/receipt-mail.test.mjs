// Receipt e-mail (Application C, src/lib/application/receipt-mail.js, migration 0006)
// against SQLite (node:sqlite) with every migrations-members file, through a D1 stand-in
// whose batch() is one transaction. Google is never called: fetch is a stand-in that
// records what would have been sent. Made-up applicants only (example.com addresses).
// Run: node --test tests/receipt-mail.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { handleRecruit } from "../functions/api/recruit.js";
import { submitApplication, updateRecruitment, deleteSubmission } from "../src/lib/application/submit.js";
import { seedRecruitment } from "../src/lib/application/definition.js";
import {
	sendReceiptFor, receiptAfterSaved, receiptsOn, mailStatus, resolveReceipt, resumeSending, sendTest, buildRaw, receiptText,
	TOKEN_URL, SEND_URL, SEND_WINDOW_MS,
} from "../src/lib/application/receipt-mail.js";
import { ACTIONS } from "../src/lib/members/authz.js";

const MIGRATIONS = new URL("../migrations-members/", import.meta.url);
const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
const sqlOf = (f) => readFileSync(new URL(f, MIGRATIONS), "utf8");
const S = "SP27";

function wrap(raw) {
	const isRead = (sql) => /^\s*(SELECT|WITH)\b/i.test(sql);
	const statement = (sql, args = []) => ({
		bind: (...next) => statement(sql, next),
		async first() { return raw.prepare(sql).get(...args) ?? null; },
		async all() { return { results: raw.prepare(sql).all(...args) }; },
		async run() { return { meta: { changes: Number(raw.prepare(sql).run(...args).changes) } }; },
		now() { return isRead(sql) ? { results: raw.prepare(sql).all(...args), meta: { changes: 0 } } : { results: [], meta: { changes: Number(raw.prepare(sql).run(...args).changes) } }; },
	});
	return {
		raw,
		prepare: (sql) => statement(sql),
		async batch(list) {
			raw.exec("BEGIN");
			try { const out = list.map((s) => s.now()); raw.exec("COMMIT"); return out; }
			catch (e) { raw.exec("ROLLBACK"); throw e; }
		},
	};
}
function openRaw(order = files) {
	const raw = new DatabaseSync(":memory:");
	raw.exec("PRAGMA foreign_keys = ON");
	for (const f of order) raw.exec(sqlOf(f));
	return raw;
}
async function setup() {
	const db = wrap(openRaw());
	await seedRecruitment(db, S);
	await updateRecruitment(db, S, { windows: { player: "open", returning_player: "open", pr: "open", club: "open", match: "open" } });
	return db;
}
const count = (db, table, where = "1") => db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get().n;
const outbox = (db) => db.raw.prepare("SELECT * FROM email_outbox").all().map((r) => ({ ...r }));

const ANSWERS = {
	korean_name: { text: "테스트지원" }, english_name: "Test Applicant", email: "receipt.test@example.com", kakao_id: "secret_kakao_zz",
	major: "Statistics", academic_level: { choice: "junior" }, graduation_term: { term: "fall", year: 2028 },
	primary_position: { choice: "mf" }, secondary_positions: { choices: ["df"] }, soccer_experience: { choices: ["casual"] },
	self_rated_skill: { choice: "3" }, match_availability: { choice: "four" }, open_field_availability: { choice: "yes" }, motivation: "Made-up motivation text.",
	discovery_source: { choice: "friends" }, expectations: { choices: ["friends"] },
};
let keyN = 0;
const body = (extra = {}) => ({ idempotencyKey: `mail-key-${String(++keyN).padStart(16, "0")}`, season: S, form: "new_player", version: 1, rev: 2, answers: structuredClone(ANSWERS), turnstileToken: "pass", ...extra });
const submit = async (db, b = body()) => {
	const r = await submitApplication(db, b, { verifyTurnstile: async () => ({ ok: true }) });
	assert.equal(r.status, 200);
	return r.body.reference;
};

const ENV = { RECEIPT_MAIL: "on", GMAIL_CLIENT_ID: "test-client", GMAIL_CLIENT_SECRET: "test-secret", GMAIL_REFRESH_TOKEN: "test-refresh" };

/** A Google stand-in: token answer, then send answer. Records every call. */
function google({ token = { status: 200, json: { access_token: "at-1" } }, send = { status: 200, json: { id: "msg-1" } } } = {}) {
	const calls = [];
	const reply = (a) => {
		if (a === "throw") throw new Error("network");
		return new Response(JSON.stringify(a.json ?? {}), { status: a.status, headers: { "Content-Type": "application/json" } });
	};
	const fn = async (url, init) => {
		calls.push({ url, init });
		if (url === TOKEN_URL) return reply(token);
		if (url === SEND_URL) return reply(send);
		throw new Error(`unexpected ${url}`);
	};
	fn.calls = calls;
	fn.sent = () => calls.filter((c) => c.url === SEND_URL).map((c) => {
		const raw = JSON.parse(c.init.body).raw.replaceAll("-", "+").replaceAll("_", "/");
		return Buffer.from(raw, "base64").toString("utf8");
	});
	return fn;
}
const decodeBody = (message) => {
	const [, b64] = message.split("\r\n\r\n");
	return Buffer.from(b64.replace(/\r\n/g, ""), "base64").toString("utf8");
};

// ---- 0006 ----

test("0006: rows written before it are 'skipped', never sent; the same schema in either migration order", async () => {
	const before = new DatabaseSync(":memory:");
	before.exec("PRAGMA foreign_keys = ON");
	for (const f of files.filter((f) => f !== "0006_receipt_mail.sql")) before.exec(sqlOf(f));
	const old = wrap(before);
	await seedRecruitment(old, S);
	await updateRecruitment(old, S, { windows: { player: "open", returning_player: "open", pr: "open", club: "open", match: "open" } });
	await submit(old);
	before.exec(sqlOf("0006_receipt_mail.sql")); // the live order: after 0007 and 0008
	assert.deepEqual(before.prepare("SELECT status FROM email_outbox").all().map((r) => r.status), ["skipped"]);
	const schema = (raw) => raw.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all().map((r) => ({ ...r }));
	assert.deepEqual(schema(before), schema(openRaw()), "0006 after 0008 (live) = 0006 in name order (fresh)");
	assert.equal(before.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger'").get().n, 34, "no trigger added or lost");
	assert.deepEqual(before.prepare("PRAGMA foreign_key_check").all(), []);
	assert.throws(() => before.exec(`UPDATE email_outbox SET status = 'whatever'`), /CHECK/);
	const text = sqlOf("0006_receipt_mail.sql").replace(/--.*$/gm, "");
	assert.doesNotMatch(text, /email\s+TEXT|address|body\s+TEXT|subject/i, "no address or message stored");
});

// ---- Sending ----

test("off unless RECEIPT_MAIL is 'on' and every secret is there: nothing is called", async () => {
	const db = await setup();
	const ref = await submit(db);
	const g = google();
	for (const env of [{}, { ...ENV, RECEIPT_MAIL: "off" }, { ...ENV, RECEIPT_MAIL: "ON" }, { ...ENV, GMAIL_REFRESH_TOKEN: "" }]) {
		assert.equal(await sendReceiptFor(db, ref, env, { fetch: g }), "off");
		assert.equal(receiptAfterSaved(env, { waitUntil() {} }), undefined);
	}
	assert.equal(receiptsOn(ENV), true);
	assert.equal(g.calls.length, 0);
	assert.equal(outbox(db)[0].status, "pending");
});

test("sent once: the reference and form only, to the application's address, from the club Gmail", async () => {
	const db = await setup();
	const ref = await submit(db);
	const g = google();
	assert.equal(await sendReceiptFor(db, ref, ENV, { fetch: g }), "sent");
	const [row] = outbox(db);
	assert.equal(row.status, "sent");
	assert.equal(row.provider_message_id, "msg-1");
	assert.ok(row.attempted_at && row.sent_at);
	const [message] = g.sent();
	assert.match(message, /^From: KICKS <kicks\.uiuc@gmail\.com>\r\nTo: receipt\.test@example\.com\r\n/);
	const text = decodeBody(message);
	assert.ok(text.includes("SP27 신입 선수 지원서가 잘 접수되었습니다") && text.includes("SP27 new player application") && text.includes("인터뷰") && text.includes("Thank you for applying"));
	assert.ok(!text.includes(ref) && !message.includes(ref), "no reference number in the e-mail");
	assert.ok(!text.includes("kicks.uiuc@gmail.com"), "no contact line in the body");
	for (const secret of ["secret_kakao_zz", "Made-up motivation", "Statistics", "테스트지원", "Test Applicant"]) assert.ok(!text.includes(secret) && !message.includes(secret), secret);
	const tokenCall = g.calls.find((c) => c.url === TOKEN_URL);
	assert.equal(new URLSearchParams(tokenCall.init.body).get("grant_type"), "refresh_token");
	// The same application again (a resend of the same request): nothing more.
	assert.equal(await sendReceiptFor(db, ref, ENV, { fetch: g }), "none");
	assert.equal(g.sent().length, 1);
});

test("no answer from Gmail (timeout, network, 5xx) = 'unknown': never sent again by itself", async () => {
	for (const send of ["throw", { status: 503 }, { status: 500 }]) {
		const db = await setup();
		const ref = await submit(db);
		const g = google({ send });
		assert.equal(await sendReceiptFor(db, ref, ENV, { fetch: g }), "unknown");
		assert.equal(outbox(db)[0].status, "unknown");
		assert.equal(await sendReceiptFor(db, ref, ENV, { fetch: g }), "none");
		assert.equal(g.sent().length, 1);
	}
});

test("a clear refusal = 'failed' with its code; a bad address is never sent", async () => {
	const db = await setup();
	const ref = await submit(db);
	assert.equal(await sendReceiptFor(db, ref, ENV, { fetch: google({ send: { status: 400 } }) }), "failed");
	assert.equal(outbox(db)[0].error_code, "http_400");

	const db2 = await setup();
	const ref2 = await submit(db2);
	db2.raw.prepare("UPDATE submissions SET answers_contact = ?1").run(JSON.stringify({ email: "a@b.c\r\nBcc: x@example.com" }));
	const g = google();
	assert.equal(await sendReceiptFor(db2, ref2, ENV, { fetch: g }), "failed");
	assert.equal(outbox(db2)[0].error_code, "bad_address");
	assert.equal(g.sent().length, 0);
	assert.equal(buildRaw("x@example.com>, y@example.com", receiptText({ season: S, form: "new_player", reference: "R" })), null);
});

test("Google refusing the saved token stops all sending until the president resumes; nothing was sent", async () => {
	const db = await setup();
	const ref = await submit(db);
	const g = google({ token: { status: 400, json: { error: "invalid_grant" } } });
	assert.equal(await sendReceiptFor(db, ref, ENV, { fetch: g }), "pending");
	assert.equal(outbox(db)[0].status, "pending");
	assert.equal(outbox(db)[0].error_code, "invalid_grant");
	assert.ok(db.raw.prepare("SELECT stopped_at FROM mail_sender_state").get().stopped_at);
	const ref2 = await submit(db);
	const ok = google();
	assert.equal(await sendReceiptFor(db, ref2, ENV, { fetch: ok }), "not_claimed", "stopped: not even claimed");
	assert.equal(ok.calls.length, 0);
	assert.equal((await sendTest(db, { actor: { memberId: "M_TESTPRESIDENT01" }, signedInEmail: "p@example.com" }, ENV, { fetch: ok })).status, "mail_stopped");
	assert.equal((await resumeSending(db, { actor: { memberId: "M_TESTPRESIDENT01" } })).status, "saved");
	assert.equal((await resumeSending(db, { actor: { memberId: "M_TESTPRESIDENT01" } })).status, "no_change");
	assert.equal(count(db, "audit_log", "action = 'mail.resume'"), 1);
	assert.equal(await sendReceiptFor(db, ref2, ENV, { fetch: ok }), "sent");
});

test("a token that can't be had for now leaves the row pending (nothing sent, sending not stopped)", async () => {
	const db = await setup();
	const ref = await submit(db);
	assert.equal(await sendReceiptFor(db, ref, ENV, { fetch: google({ token: "throw" }) }), "pending");
	assert.equal(db.raw.prepare("SELECT stopped_at FROM mail_sender_state").get().stopped_at, null);
	assert.equal(await sendReceiptFor(db, ref, ENV, { fetch: google() }), "sent", "still inside the window: the next try sends it");
});

test("only right after saving: a row older than the window is never sent by itself", async () => {
	const db = await setup();
	const ref = await submit(db);
	const later = new Date(Date.now() + SEND_WINDOW_MS + 60_000).toISOString();
	const g = google();
	assert.equal(await sendReceiptFor(db, ref, ENV, { fetch: g, now: () => later }), "not_claimed");
	assert.equal(g.calls.length, 0);
});

test("the day's cap: once reached, the next row waits (pending) and shows up for staff", async () => {
	const db = await setup();
	const env = { ...ENV, RECEIPT_MAIL_DAILY: "1" };
	const g = google();
	assert.equal(await sendReceiptFor(db, await submit(db), env, { fetch: g }), "sent");
	const ref2 = await submit(db);
	assert.equal(await sendReceiptFor(db, ref2, env, { fetch: g }), "not_claimed");
	assert.equal(g.sent().length, 1);
	db.raw.prepare("UPDATE email_outbox SET created_at = '2000-01-01T00:00:00Z' WHERE status = 'pending'").run();
	const st = await mailStatus(db, S, env);
	assert.equal(st.daily, 1);
	assert.deepEqual(st.attention.map((a) => [a.reference, a.status]), [[ref2, "pending"]]);
	assert.ok(!JSON.stringify(st).includes("example.com"), "no address in the staff view");
});

test("two senders at once: the row is claimed once, sent once", async () => {
	const db = await setup();
	const ref = await submit(db);
	const g = google();
	const results = await Promise.all([sendReceiptFor(db, ref, ENV, { fetch: g }), sendReceiptFor(db, ref, ENV, { fetch: g })]);
	assert.equal(results.filter((r) => r === "sent").length, 1, results.join(","));
	assert.equal(g.sent().length, 1);
});

// ---- Staff ----

const H = { memberId: "M_TESTPRESIDENT01" };

const attemptOf = (db, id) => db.raw.prepare("SELECT attempt_id FROM email_outbox WHERE outbox_id = ?").get(id).attempt_id;
const age = (db, minutes) => db.raw.prepare("UPDATE email_outbox SET created_at = ?1, attempted_at = CASE WHEN attempted_at IS NULL THEN NULL ELSE ?1 END").run(new Date(Date.now() - minutes * 60_000).toISOString());

test("staff settle an unclear send from the row exactly as they saw it (status + attempt); stale views refused", async () => {
	const db = await setup();
	const ref = await submit(db);
	await sendReceiptFor(db, ref, ENV, { fetch: google({ send: { status: 503 } }) });
	const [row] = outbox(db);
	const seenAttempt = row.attempt_id;
	assert.ok(seenAttempt);
	const ask = (extra) => resolveReceipt(db, { actor: H, season: S, outboxId: row.outbox_id, seenAttempt, ...extra }, ENV, { fetch: google() });
	assert.equal((await ask({ action: "sent", seenStatus: "failed" })).status, "invalid");
	assert.equal((await ask({ action: "resend", seenStatus: "pending" })).status, "stale");
	assert.equal((await ask({ action: "sent", seenStatus: "unknown", seenAttempt: "at-other" })).status, "stale");
	assert.equal((await resolveReceipt(db, { actor: H, season: "FA26", outboxId: row.outbox_id, action: "sent", seenStatus: "unknown", seenAttempt }, ENV)).status, "not_found");
	assert.equal((await ask({ action: "sent", seenStatus: "unknown" })).status, "saved");
	assert.equal(outbox(db)[0].status, "sent");
	assert.equal(count(db, "audit_log", "action = 'mail.receipt.mark_sent'"), 1);
	assert.equal((await ask({ action: "sent", seenStatus: "unknown" })).status, "stale", "the second tap from the same view");
});

test("a resend from an unclear send: one more message, a new attempt; a second staff member's old view is refused", async () => {
	const db = await setup();
	const ref = await submit(db);
	await sendReceiptFor(db, ref, ENV, { fetch: google({ send: "throw" }) });
	const [row] = outbox(db);
	const seen = { actor: H, season: S, outboxId: row.outbox_id, action: "resend", seenStatus: "unknown", seenAttempt: row.attempt_id };
	const g = google({ send: "throw" });
	assert.deepEqual(await resolveReceipt(db, seen, ENV, { fetch: g }), { status: "saved", mail: "unknown" });
	assert.notEqual(attemptOf(db, row.outbox_id), row.attempt_id);
	assert.equal((await resolveReceipt(db, seen, ENV, { fetch: g })).status, "stale", "unknown again, but not the unknown they saw");
	assert.equal(g.sent().length, 1);
	assert.equal(count(db, "audit_log", "action = 'mail.receipt.resend'"), 1);
	const audit = JSON.stringify(db.raw.prepare("SELECT * FROM audit_log").all());
	assert.ok(!audit.includes("example.com") && !audit.includes(ref), "ids and codes only");
});

test("a resend needs the applicant switch on; refused or held, the row keeps the state staff saw", async () => {
	const db = await setup();
	const ref = await submit(db);
	await sendReceiptFor(db, ref, ENV, { fetch: google({ send: { status: 503 } }) });
	const [row] = outbox(db);
	const seen = { actor: H, season: S, outboxId: row.outbox_id, action: "resend", seenStatus: "unknown", seenAttempt: row.attempt_id };
	const g = google();
	assert.equal((await resolveReceipt(db, seen, { ...ENV, RECEIPT_MAIL: "off" }, { fetch: g })).status, "mail_off");
	assert.equal((await resolveReceipt(db, seen, { ...ENV, RECEIPT_MAIL_DAILY: "1" }, { fetch: g })).status, "mail_held", "the day's one message already went to Gmail");
	db.raw.prepare("UPDATE mail_sender_state SET stopped_at = '2026-12-18T00:00:00Z', stop_code = 'invalid_grant'").run();
	assert.equal((await resolveReceipt(db, seen, ENV, { fetch: g })).status, "mail_held");
	assert.equal(g.calls.length, 0);
	assert.equal(outbox(db)[0].status, "unknown");
	assert.equal(attemptOf(db, row.outbox_id), row.attempt_id);
	assert.equal(count(db, "audit_log", "action = 'mail.receipt.resend'"), 0, "no audit row for a resend that didn't happen");
	assert.equal(await sendReceiptFor(db, ref, ENV, { fetch: g }), "none", "a replay of the submission sends nothing");
});

test("the day's count is kept apart from the rows: resends and tests count, deleting doesn't lower it", async () => {
	const db = await setup();
	const env = { ...ENV, RECEIPT_MAIL_DAILY: "2" };
	const ref = await submit(db);
	await sendReceiptFor(db, ref, env, { fetch: google({ send: { status: 400 } }) });
	const [row] = outbox(db);
	await resolveReceipt(db, { actor: H, season: S, outboxId: row.outbox_id, action: "resend", seenStatus: "failed", seenAttempt: row.attempt_id }, env, { fetch: google() });
	assert.equal(db.raw.prepare("SELECT n FROM mail_daily").get().n, 2);
	assert.equal(await deleteSubmission(db, db.raw.prepare("SELECT submission_id FROM submissions").get().submission_id), "deleted");
	assert.equal(db.raw.prepare("SELECT n FROM mail_daily").get().n, 2);
	assert.equal(await sendReceiptFor(db, await submit(db), env, { fetch: google() }), "not_claimed");
	assert.equal((await sendTest(db, { actor: H, signedInEmail: "president.test@example.com" }, env, { fetch: google() })).status, "mail_held");
});

test("a send cut off mid-way ('sending'): settled by staff only once the lease has run out", async () => {
	const db = await setup();
	const ref = await submit(db);
	const id = outbox(db)[0].outbox_id;
	// The claim, then the Worker stops: no token answer ever comes back.
	db.raw.prepare("UPDATE email_outbox SET status = 'sending', attempted_at = ?2, attempt_id = 'at-cut' WHERE outbox_id = ?1").run(id, new Date().toISOString());
	const seen = { actor: H, season: S, outboxId: id, seenStatus: "sending", seenAttempt: "at-cut" };
	assert.equal((await resolveReceipt(db, { ...seen, action: "sent" }, ENV)).status, "stale", "still inside the lease");
	assert.equal((await mailStatus(db, S, ENV)).attention.length, 0);
	age(db, 6);
	assert.deepEqual((await mailStatus(db, S, ENV)).attention.map((a) => [a.reference, a.status, a.attempt]), [[ref, "sending", "at-cut"]]);
	const g = google();
	assert.deepEqual(await resolveReceipt(db, { ...seen, action: "resend" }, ENV, { fetch: g }), { status: "saved", mail: "sent" });
	assert.equal(g.sent().length, 1);
});

test("a staff-entered application never gets a receipt, automatic or by hand", async () => {
	const db = await setup();
	const ref = await submit(db);
	const row = db.raw.prepare("SELECT submission_id FROM submissions").get();
	db.raw.prepare("PRAGMA foreign_keys = OFF").run();
	db.raw.prepare(`INSERT INTO intake_records (submission_id, season, source, reason, entered_by, entered_at) VALUES (?1, 'SP27', 'exception', 'test', 'M_X', '2026-12-18T00:00:00Z')`).run(row.submission_id);
	db.raw.prepare("PRAGMA foreign_keys = ON").run();
	const g = google();
	assert.equal(await sendReceiptFor(db, ref, ENV, { fetch: g }), "not_claimed");
	age(db, 30);
	assert.equal((await mailStatus(db, S, ENV)).attention.length, 0);
	const o = outbox(db)[0];
	assert.equal((await resolveReceipt(db, { actor: H, season: S, outboxId: o.outbox_id, action: "resend", seenStatus: "pending", seenAttempt: null }, ENV, { fetch: g })).status, "not_found");
	assert.equal(g.calls.length, 0);
});

test("a pending row is resent by hand only once past the automatic window", async () => {
	const db = await setup();
	const ref = await submit(db);
	const o = outbox(db)[0];
	const ask = () => resolveReceipt(db, { actor: H, season: S, outboxId: o.outbox_id, action: "resend", seenStatus: "pending", seenAttempt: null }, ENV, { fetch: google() });
	assert.equal((await ask()).status, "mail_held");
	age(db, 11);
	assert.deepEqual(await ask(), { status: "saved", mail: "sent" });
	assert.equal(await sendReceiptFor(db, ref, ENV, { fetch: google() }), "none");
});

test("deleted or stopped while the token was being fetched: Gmail is never called", async () => {
	for (const what of ["delete", "stop"]) {
		const db = await setup();
		const ref = await submit(db);
		const g = google();
		const slow = async (url, init) => {
			if (url === TOKEN_URL) {
				if (what === "delete") await deleteSubmission(db, db.raw.prepare("SELECT submission_id FROM submissions").get().submission_id);
				else db.raw.prepare("UPDATE mail_sender_state SET stopped_at = '2026-12-18T00:00:00Z', stop_code = 'invalid_grant'").run();
			}
			return g(url, init);
		};
		assert.equal(await sendReceiptFor(db, ref, ENV, { fetch: slow }), "pending", what);
		assert.equal(g.sent().length, 0, what);
	}
});

test("a resend of an unclear send that never reaches Gmail stays unclear; a malformed action is refused", async () => {
	const db = await setup();
	const ref = await submit(db);
	await sendReceiptFor(db, ref, ENV, { fetch: google({ send: "throw" }) });
	const [row] = outbox(db);
	const seen = { actor: H, season: S, outboxId: row.outbox_id, action: "resend", seenStatus: "unknown", seenAttempt: row.attempt_id };
	assert.deepEqual(await resolveReceipt(db, seen, ENV, { fetch: google({ token: "throw" }) }), { status: "saved", mail: "unknown" });
	assert.equal(outbox(db)[0].status, "unknown");
	const g = google();
	assert.equal(await sendReceiptFor(db, ref, ENV, { fetch: g }), "none", "a replay of the submission sends nothing");
	assert.equal((await resolveReceipt(db, { ...seen, action: ["sent"], seenAttempt: attemptOf(db, row.outbox_id) }, ENV, { fetch: g })).status, "invalid");
	assert.equal(g.calls.length, 0);
});

test("the president's test isn't sent if sending stopped while its token was fetched", async () => {
	const db = await setup();
	const g = google();
	const slow = async (url, init) => {
		if (url === TOKEN_URL) db.raw.prepare("UPDATE mail_sender_state SET stopped_at = '2026-12-18T00:00:00Z', stop_code = 'invalid_grant'").run();
		return g(url, init);
	};
	assert.deepEqual(await sendTest(db, { actor: H, signedInEmail: "president.test@example.com" }, ENV, { fetch: slow }), { status: "saved", mail: "mail_stopped" });
	assert.equal(g.sent().length, 0);
});

test("no sender state row = nothing sent (fails closed)", async () => {
	const db = await setup();
	const ref = await submit(db);
	db.raw.prepare("DELETE FROM mail_sender_state").run();
	const g = google();
	assert.equal(await sendReceiptFor(db, ref, ENV, { fetch: g }), "not_claimed");
	assert.equal((await sendTest(db, { actor: H, signedInEmail: "president.test@example.com" }, ENV, { fetch: g })).status, "mail_stopped");
	assert.equal(g.calls.length, 0);
});

test("the subject is folded into short encoded-words; control characters in an address are refused", () => {
	const raw = buildRaw("a@example.com", receiptText({ season: S, form: "returning_manager" }));
	const msg = Buffer.from(raw.replaceAll("-", "+").replaceAll("_", "/"), "base64").toString("utf8");
	const subject = msg.split("\r\n").filter((l, i, all) => l.startsWith("Subject:") || (l.startsWith(" ") && all.slice(0, i).some((x) => x.startsWith("Subject:")) && !all.slice(0, i).some((x) => x.startsWith("MIME"))));
	for (const line of subject) for (const word of line.match(/=\?UTF-8\?B\?[^?]*\?=/g)) assert.ok(word.length <= 75, word);
	const decoded = subject.join("").match(/=\?UTF-8\?B\?([^?]*)\?=/g).map((w) => Buffer.from(w.slice(10, -2), "base64").toString("utf8")).join("");
	assert.equal(decoded, receiptText({ season: S, form: "returning_manager" }).subject);
	assert.equal(buildRaw("a\u0000b@example.com", { subject: "x", body: "y" }), null);
});

test("the president's test send goes only to their own signed-in address, one audit row, no outbox row", async () => {
	const db = await setup();
	const g = google();
	const r = await sendTest(db, { actor: H, signedInEmail: "president.test@example.com" }, { ...ENV, RECEIPT_MAIL: "off" }, { fetch: g });
	assert.deepEqual(r, { status: "saved", mail: "sent" });
	assert.match(g.sent()[0], /\r\nTo: president\.test@example\.com\r\n/);
	assert.equal(count(db, "email_outbox"), 0);
	assert.equal(count(db, "audit_log", "action = 'mail.test'"), 1);
	assert.equal((await sendTest(db, { actor: H, signedInEmail: "president.test@example.com" }, {}, { fetch: g })).status, "unavailable");
});

test("deleting an application removes its receipt row, whatever its state", async () => {
	const db = await setup();
	const ref = await submit(db);
	await sendReceiptFor(db, ref, ENV, { fetch: google() });
	const id = db.raw.prepare("SELECT submission_id FROM submissions").get().submission_id;
	assert.equal(await deleteSubmission(db, id), "deleted");
	assert.equal(count(db, "email_outbox"), 0);
});

test("the submit route calls afterSaved only for a saved application, and its failure never changes the answer", async () => {
	const db = await setup();
	const seen = [];
	const req = (b) => new Request("http://127.0.0.1:8798/api/recruit/submit", {
		method: "POST", body: JSON.stringify(b),
		headers: { Origin: "http://127.0.0.1:8798", "X-Kicks-Recruit": "1", "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" },
	});
	const deps = { verifyTurnstile: async () => ({ ok: true }), afterSaved: (ref) => { seen.push(ref); throw new Error("boom"); } };
	const ok = await handleRecruit(req(body()), { MEMBERS_DB: db }, deps);
	assert.equal(ok.status, 200);
	const bad = await handleRecruit(req(body({ rev: 99 })), { MEMBERS_DB: db }, deps);
	assert.equal(bad.status, 409);
	assert.deepEqual(seen, [(await ok.json()).reference]);
	const waits = [];
	const hook = receiptAfterSaved({ ...ENV, MEMBERS_DB: db }, { waitUntil: (p) => waits.push(p) });
	hook("SP27-NONE-NONE");
	assert.deepEqual(await Promise.all(waits), ["none"]);
});

test("permissions: the president alone settles sends, tests and resumes", () => {
	assert.deepEqual(ACTIONS["recruitment.mail.manage"].roles, ["H"]);
	assert.deepEqual(ACTIONS["recruitment.mail.admin"].roles, ["H"]);
	assert.equal(ACTIONS["recruitment.mail.manage"].assignment, undefined);
});

test("receipt text: each form is named once, and a message without a form reads naturally", () => {
	const names = { new_player: ["신입 선수", "new player"], returning_player: ["기존 선수", "returning player"], new_manager: ["신입 매니저", "new manager"], returning_manager: ["기존 매니저", "returning manager"] };
	for (const [form, [ko, en]] of Object.entries(names)) {
		const { body } = receiptText({ season: S, form });
		assert.ok(body.includes(`\r\n${S} ${ko} 지원서가 잘 접수`), form);
		assert.ok(body.includes(`your ${S} ${en} application. Thank`), form);
	}
	const { body } = receiptText({ season: "TEST", form: null });
	assert.ok(body.includes("\r\nTEST 지원서가 잘 접수"));
	assert.ok(body.includes("your TEST application. Thank"));
	assert.doesNotMatch(body, /지원서 지원서|application application|undefined|null/);
});
