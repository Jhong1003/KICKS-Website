// The receipt e-mail (Application C): one message from the club Gmail, sent once, right
// after an application is saved. Plan and rules: the private receipt-email plan
// (2026-12-16) and AGENTS.md "Receipt e-mail".
//
// - Off unless env.RECEIPT_MAIL is exactly "on" and the Google secrets are set; that
//   holds for staff resends too. Only the president's test (sendTest) needs just the secrets.
// - Sent automatically only for a row created in the last SEND_WINDOW_MS: a later resend
//   of the same application, or an old row, is never sent by itself. No loop over rows.
// - Never for a staff-entered application (intake_records), checked in the claim itself.
// - A send is claimed in one batch: the row moves to 'sending' with a new attempt_id only
//   if sending isn't stopped (the state row must exist), the day's count (mail_daily) is
//   under the cap, and the row is still as expected; the count goes up in the same batch.
//   Finishing needs the same attempt_id.
// - The token is fetched first; the claim, the application and the stop are checked again
//   right before Gmail is called, and only then is the address read. A deletion or stop
//   after that point can't be undone (the request is already on its way).
// - No answer from Gmail (timeout, network, 5xx) = 'unknown': never re-sent by itself.
//   A 'sending' row older than SENDING_LEASE_MS (the Worker stopped mid-send) is settled
//   by staff like an unknown one.
// - Google refusing the saved token stops all sending until the president resumes it;
//   the row goes back to 'pending' (nothing was sent).
// - The message holds the reference number and the kind of form only: no answers.
// - Nothing here logs or returns an address, a token or a message.

import { CLUB_EMAIL } from "./forms.js";

export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const SEND_URL = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send";
export const SEND_WINDOW_MS = 10 * 60 * 1000;
export const SENDING_LEASE_MS = 5 * 60 * 1000;
export const DAILY_DEFAULT = 300;
const TIMEOUT_MS = 10_000;

const FORM_LABEL = {
	new_player: { ko: "신입 선수", en: "new player" },
	returning_player: { ko: "기존 선수", en: "returning player" },
	new_manager: { ko: "신입 매니저", en: "new manager" },
	returning_manager: { ko: "기존 매니저", en: "returning manager" },
};
const ADDRESS_RE = /^[^\s@<>",;:\\()[\]]+@[^\s@<>",;:\\()[\]]+\.[^\s@<>",;:\\()[\]]+$/;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

/** The Google secrets, or null when any is missing. */
export function mailConfig(env) {
	const id = env?.GMAIL_CLIENT_ID, secret = env?.GMAIL_CLIENT_SECRET, refresh = env?.GMAIL_REFRESH_TOKEN;
	if (![id, secret, refresh].every((v) => typeof v === "string" && v.length > 0)) return null;
	const cap = Number(env?.RECEIPT_MAIL_DAILY);
	return { id, secret, refresh, daily: Number.isInteger(cap) && cap > 0 && cap <= 450 ? cap : DAILY_DEFAULT };
}

/** Sending applicants' receipts is on: the switch and the secrets. */
export const receiptsOn = (env) => env?.RECEIPT_MAIL === "on" && mailConfig(env) !== null;

const utf8 = (text) => new TextEncoder().encode(text);
const b64 = (text) => {
	let s = "";
	for (const b of utf8(text)) s += String.fromCharCode(b);
	return btoa(s);
};
const b64url = (text) => b64(text).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const wrap = (s) => s.replace(/.{1,76}/g, "$&\r\n");

/** A header value as RFC 2047 encoded-words of at most 75 characters, never splitting a character. */
export function encodeHeader(text) {
	const words = [];
	let chunk = "";
	for (const ch of text) {
		if (utf8(chunk + ch).length > 42) {
			words.push(chunk);
			chunk = "";
		}
		chunk += ch;
	}
	if (chunk) words.push(chunk);
	return words.map((w) => `=?UTF-8?B?${b64(w)}?=`).join("\r\n ");
}

/** The receipt's subject and text (Korean, then English). Exported for tests. */
export function receiptText({ season, form, reference }) {
	const label = FORM_LABEL[form] ?? { ko: "지원서", en: "application" };
	const subject = `[KICKS] ${season} 지원서 접수 확인 / Application received (${reference})`;
	const body = [
		`KICKS ${season} ${label.ko} 지원서가 접수되었습니다.`,
		`접수 번호: ${reference}`,
		"",
		"이 메일은 접수 확인용으로 한 번만 보내집니다. 선발 결과와 이후 안내는 카카오톡 또는 이메일로 따로 드립니다.",
		`지원서 확인·수정·철회·삭제 문의: ${CLUB_EMAIL}`,
		"",
		"---",
		"",
		`Your KICKS ${season} ${label.en} application has been received.`,
		`Reference number: ${reference}`,
		"",
		"This one-time e-mail only confirms that we received it. We will contact you separately about selection by KakaoTalk or e-mail.",
		`To check, correct, withdraw or delete your application: ${CLUB_EMAIL}`,
		"",
		"KICKS (Korean-Inspired Community for Kicking Sports), UIUC",
	].join("\r\n");
	return { subject, body };
}

/** A plain address, or false. */
export const plainAddress = (to) => typeof to === "string" && to.length <= 254 && !CONTROL_RE.test(to) && ADDRESS_RE.test(to);

/** A raw RFC 5322 message, base64url for Gmail. Refuses an address that isn't a plain one. */
export function buildRaw(to, { subject, body }) {
	if (!plainAddress(to)) return null;
	const lines = [
		`From: KICKS <${CLUB_EMAIL}>`,
		`To: ${to}`,
		`Subject: ${encodeHeader(subject)}`,
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=UTF-8",
		"Content-Transfer-Encoding: base64",
		"",
		wrap(b64(body)),
	];
	return b64url(lines.join("\r\n"));
}

async function call(fetchImpl, url, init) {
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
	try {
		return await fetchImpl(url, { ...init, signal: ctrl.signal });
	} finally {
		clearTimeout(timer);
	}
}

/** { token } | { error: "invalid_grant" | "token_unavailable" } */
async function accessToken(config, fetchImpl) {
	let res;
	try {
		res = await call(fetchImpl, TOKEN_URL, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ client_id: config.id, client_secret: config.secret, refresh_token: config.refresh, grant_type: "refresh_token" }),
		});
	} catch {
		return { error: "token_unavailable" };
	}
	let data = null;
	try {
		data = await res.json();
	} catch {
		/* not JSON */
	}
	if (res.ok && typeof data?.access_token === "string") return { token: data.access_token };
	if (["invalid_grant", "unauthorized_client", "invalid_client"].includes(data?.error)) return { error: "invalid_grant" };
	return { error: "token_unavailable" };
}

/** { result: "sent", id } | { result: "failed", code } | { result: "unknown" } */
async function gmailSend(raw, token, fetchImpl) {
	let res;
	try {
		res = await call(fetchImpl, SEND_URL, {
			method: "POST",
			headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
			body: JSON.stringify({ raw }),
		});
	} catch {
		return { result: "unknown" };
	}
	if (res.ok) {
		let data = null;
		try {
			data = await res.json();
		} catch {
			/* sent, id unreadable */
		}
		return { result: "sent", id: typeof data?.id === "string" ? data.id.slice(0, 64) : null };
	}
	if (res.status >= 500 || res.status === 408) return { result: "unknown" };
	if (res.status === 429) return { result: "failed", code: "rate_limited" };
	if (res.status === 401) return { result: "failed", code: "auth" };
	return { result: "failed", code: `http_${res.status}` };
}

const nowIso = () => new Date().toISOString();
const randomHex = (bytes = 12) => [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
const NOT_STOPPED = "EXISTS (SELECT 1 FROM mail_sender_state WHERE id = 1 AND stopped_at IS NULL)";
const NOT_INTAKE = "NOT EXISTS (SELECT 1 FROM intake_records i WHERE i.submission_id = email_outbox.submission_id)";
const UNDER_CAP = "COALESCE((SELECT n FROM mail_daily WHERE day = substr(?2, 1, 10)), 0) < ?3";
/**
 * Claims one receipt for sending. `from` = the status it must still have (and, for staff,
 * `seenAttempt` the attempt id they saw, null for none). Automatic sends also need the row
 * to be new (inside the window). Returns the new attempt_id, or null.
 * `extra` = statements to run in the same batch only if the claim took (audit rows).
 */
async function claim(db, outboxId, { at, daily, from, seenAttempt = undefined, auto = false, writeId = null, extra = [] }) {
	const attempt = `at-${randomHex()}`;
	const windowStart = new Date(Date.parse(at) - SEND_WINDOW_MS).toISOString();
	const leaseStart = new Date(Date.parse(at) - SENDING_LEASE_MS).toISOString();
	const conds = [
		"outbox_id = ?1", "status = ?4", NOT_STOPPED, NOT_INTAKE, UNDER_CAP,
		"EXISTS (SELECT 1 FROM submissions s WHERE s.submission_id = email_outbox.submission_id)",
	];
	if (auto) conds.push("created_at >= ?5");
	if (seenAttempt !== undefined) conds.push("attempt_id IS ?7");
	if (from === "sending") conds.push("attempted_at < ?8");
	if (from === "pending" && !auto) conds.push("created_at < ?5");
	const update = db.prepare(`UPDATE email_outbox SET status = 'sending', attempted_at = ?2, error_code = NULL, attempt_id = ?6, write_id = COALESCE(?9, write_id)
		WHERE ${conds.join(" AND ")}`).bind(outboxId, at, daily, from, windowStart, attempt, seenAttempt ?? null, leaseStart, writeId);
	const counted = db.prepare(`INSERT INTO mail_daily (day, n) SELECT substr(?1, 1, 10), 1 WHERE EXISTS (SELECT 1 FROM email_outbox WHERE attempt_id = ?2)
		ON CONFLICT (day) DO UPDATE SET n = n + 1`).bind(at, attempt);
	const r = await db.batch([update, counted, ...(typeof extra === "function" ? extra(attempt) : [])]);
	return r[0].meta?.changes === 1 ? attempt : null;
}

async function finish(db, outboxId, attempt, outcome, at) {
	const where = "outbox_id = ?1 AND status = 'sending' AND attempt_id = ?2";
	if (outcome.result === "sent") {
		await db.prepare(`UPDATE email_outbox SET status = 'sent', sent_at = ?3, provider_message_id = ?4 WHERE ${where}`).bind(outboxId, attempt, at, outcome.id).run();
	} else if (outcome.result === "failed") {
		await db.prepare(`UPDATE email_outbox SET status = 'failed', error_code = ?3 WHERE ${where}`).bind(outboxId, attempt, outcome.code).run();
	} else if (outcome.result === "back") {
		// Nothing was handed to Gmail: back to where the claim started (an unclear send stays unclear).
		await db.prepare(`UPDATE email_outbox SET status = ?4, error_code = ?3 WHERE ${where}`).bind(outboxId, attempt, outcome.code, outcome.status).run();
	} else {
		await db.prepare(`UPDATE email_outbox SET status = 'unknown' WHERE ${where}`).bind(outboxId, attempt).run();
	}
}

async function stopSending(db, code, at) {
	await db.prepare("UPDATE mail_sender_state SET stopped_at = ?1, stop_code = ?2 WHERE id = 1 AND stopped_at IS NULL").bind(at, code).run();
}

// Where a claim goes back to when nothing was sent: an unclear send (unknown, or a cut-off
// sending) stays unknown, so it never becomes automatically sendable again.
const BACK_TO = { pending: "pending", failed: "failed", unknown: "unknown", sending: "unknown" };

/** Sends one claimed row (token first, then the checks again, then the address). Returns the final state. */
async function sendClaimed(db, outboxId, attempt, config, fetchImpl, from = "pending") {
	const back = BACK_TO[from] ?? "unknown";
	const t = await accessToken(config, fetchImpl);
	if (t.error) {
		if (t.error === "invalid_grant") await stopSending(db, "invalid_grant", nowIso());
		await finish(db, outboxId, attempt, { result: "back", status: back, code: t.error }, nowIso());
		return back;
	}
	const row = await db.prepare(`SELECT s.season, s.form_code, s.reference, s.answers_contact FROM email_outbox
		JOIN submissions s ON s.submission_id = email_outbox.submission_id
		WHERE email_outbox.outbox_id = ?1 AND email_outbox.status = 'sending' AND email_outbox.attempt_id = ?2 AND ${NOT_STOPPED} AND ${NOT_INTAKE}`)
		.bind(outboxId, attempt).first();
	if (!row) {
		await finish(db, outboxId, attempt, { result: "back", status: back, code: "held" }, nowIso());
		return back;
	}
	let to = null;
	try {
		to = JSON.parse(row.answers_contact ?? "{}").email ?? null;
	} catch {
		to = null;
	}
	const raw = buildRaw(to, receiptText({ season: row.season, form: row.form_code, reference: row.reference }));
	if (!raw) {
		await finish(db, outboxId, attempt, { result: "failed", code: "bad_address" }, nowIso());
		return "failed";
	}
	const outcome = await gmailSend(raw, t.token, fetchImpl);
	if (outcome.code === "auth") await stopSending(db, "auth", nowIso());
	await finish(db, outboxId, attempt, outcome, nowIso());
	return outcome.result;
}

/**
 * Right after an application is saved (reference from submitApplication's 200 answer):
 * sends its receipt if receipts are on. Never throws; returns what happened, for tests.
 */
export async function sendReceiptFor(db, reference, env, deps = {}) {
	try {
		if (!receiptsOn(env) || typeof reference !== "string") return "off";
		const config = mailConfig(env);
		const row = await db.prepare(`SELECT email_outbox.outbox_id FROM email_outbox JOIN submissions s ON s.submission_id = email_outbox.submission_id
			WHERE s.reference = ?1 AND email_outbox.kind = 'receipt' AND email_outbox.status = 'pending'`).bind(reference).first();
		if (!row) return "none";
		const attempt = await claim(db, row.outbox_id, { at: (deps.now ?? nowIso)(), daily: config.daily, from: "pending", auto: true });
		if (!attempt) return "not_claimed";
		return await sendClaimed(db, row.outbox_id, attempt, config, deps.fetch ?? fetch);
	} catch {
		return "error";
	}
}

/** The submit route's afterSaved hook: the send runs after the answer (waitUntil), or not at all. */
export function receiptAfterSaved(env, ctx) {
	if (!ctx || typeof ctx.waitUntil !== "function" || !receiptsOn(env)) return undefined;
	return (reference) => ctx.waitUntil(sendReceiptFor(env.MEMBERS_DB, reference, env));
}

// ---- Staff (recruit-admin routes) ----

/** Counts, the stop state and the rows that need a look (reference only, no address). */
export async function mailStatus(db, season, env, deps = {}) {
	const now = (deps.now ?? nowIso)();
	const counts = Object.fromEntries((await db.prepare(`SELECT o.status, COUNT(*) AS n FROM email_outbox o
		JOIN submissions s ON s.submission_id = o.submission_id WHERE s.season = ?1 GROUP BY o.status`).bind(season).all()).results.map((r) => [r.status, r.n]));
	const state = await db.prepare("SELECT stopped_at, stop_code FROM mail_sender_state WHERE id = 1").first();
	const today = await db.prepare("SELECT n FROM mail_daily WHERE day = ?1").bind(now.slice(0, 10)).first();
	const windowStart = new Date(Date.parse(now) - SEND_WINDOW_MS).toISOString();
	const leaseStart = new Date(Date.parse(now) - SENDING_LEASE_MS).toISOString();
	const attention = (await db.prepare(`SELECT o.outbox_id, o.status, o.created_at, o.attempted_at, o.error_code, o.attempt_id, s.reference, s.submission_id
		FROM email_outbox o JOIN submissions s ON s.submission_id = o.submission_id
		WHERE s.season = ?1 AND NOT EXISTS (SELECT 1 FROM intake_records i WHERE i.submission_id = o.submission_id)
		AND (o.status IN ('unknown', 'failed') OR (o.status = 'sending' AND o.attempted_at < ?3) OR (o.status = 'pending' AND o.created_at < ?2))
		ORDER BY o.created_at`).bind(season, windowStart, leaseStart).all()).results.map((r) => ({
		outboxId: r.outbox_id, id: r.submission_id, reference: r.reference, status: r.status, createdAt: r.created_at, attemptedAt: r.attempted_at,
		error: r.error_code, attempt: r.attempt_id,
	}));
	const config = mailConfig(env);
	return {
		on: receiptsOn(env), configured: config !== null, daily: config?.daily ?? DAILY_DEFAULT, sentToday: today?.n ?? 0,
		stopped: state?.stopped_at ? { at: state.stopped_at, code: state.stop_code } : null, counts, attention,
	};
}

const SETTLE_FROM = { sent: ["unknown", "sending"], resend: ["unknown", "failed", "pending", "sending"] };

/**
 * A staff decision on one receipt, from the row exactly as they saw it (status and
 * attempt id): "sent" (seen in the club Gmail's sent mail) or "resend" (send once more
 * now, only while receipts are on). A 'sending' row only once its lease has run out, a
 * 'pending' one only once past the automatic window. One write_id and one audit row, in
 * the same batch as the change. Returns a status for recruit-admin's outcome().
 */
export async function resolveReceipt(db, { actor, season, outboxId, action, seenStatus, seenAttempt }, env, deps = {}) {
	if (typeof outboxId !== "string" || typeof action !== "string" || typeof seenStatus !== "string" || !Object.hasOwn(SETTLE_FROM, action) || !SETTLE_FROM[action].includes(seenStatus)) return { status: "invalid" };
	if (seenAttempt !== null && typeof seenAttempt !== "string") return { status: "invalid" };
	const row = await db.prepare(`SELECT o.submission_id, EXISTS (SELECT 1 FROM intake_records i WHERE i.submission_id = o.submission_id) AS intake
		FROM email_outbox o JOIN submissions s ON s.submission_id = o.submission_id WHERE o.outbox_id = ?1 AND s.season = ?2`).bind(outboxId, season).first();
	if (!row || row.intake) return { status: "not_found" };
	const at = (deps.now ?? nowIso)(), w = `ml-${randomHex()}`;
	const leaseStart = new Date(Date.parse(at) - SENDING_LEASE_MS).toISOString();
	const claimW = db.prepare("INSERT INTO write_claims (write_id, at) VALUES (?1, ?2)").bind(w, at);
	if (action === "sent") {
		const r = await db.batch([
			claimW,
			db.prepare(`UPDATE email_outbox SET status = 'sent', sent_at = ?3, error_code = 'marked_by_staff', write_id = ?4
				WHERE outbox_id = ?1 AND status = ?2 AND attempt_id IS ?5 AND (status <> 'sending' OR attempted_at < ?6)`).bind(outboxId, seenStatus, at, w, seenAttempt, leaseStart),
			db.prepare(`INSERT INTO audit_log (at, actor, action, target_type, target_id, write_id)
				SELECT ?1, ?2, 'mail.receipt.mark_sent', 'application', ?3, ?4 WHERE EXISTS (SELECT 1 FROM email_outbox WHERE write_id = ?4)`).bind(at, actor.memberId, row.submission_id, w),
		]);
		return r[1].meta?.changes === 1 ? { status: "saved" } : { status: "stale" };
	}
	if (!receiptsOn(env)) return { status: "mail_off" };
	const config = mailConfig(env);
	const attempt = await claim(db, outboxId, {
		at, daily: config.daily, from: seenStatus, seenAttempt, writeId: w,
		extra: (a) => [
			db.prepare(`INSERT INTO write_claims (write_id, at) SELECT ?1, ?2 WHERE EXISTS (SELECT 1 FROM email_outbox WHERE attempt_id = ?3)`).bind(w, at, a),
			db.prepare(`INSERT INTO audit_log (at, actor, action, target_type, target_id, write_id)
				SELECT ?1, ?2, 'mail.receipt.resend', 'application', ?3, ?4 WHERE EXISTS (SELECT 1 FROM email_outbox WHERE attempt_id = ?5)`).bind(at, actor.memberId, row.submission_id, w, a),
		],
	});
	if (!attempt) {
		const now = await db.prepare("SELECT status, attempt_id FROM email_outbox WHERE outbox_id = ?1").bind(outboxId).first();
		return now && now.status === seenStatus && (now.attempt_id ?? null) === seenAttempt ? { status: "mail_held" } : { status: "stale" };
	}
	const result = await sendClaimed(db, outboxId, attempt, config, deps.fetch ?? fetch, seenStatus);
	return { status: "saved", mail: result };
}

/** The president clears a stop after signing in to Google again (a new refresh token in place). */
export async function resumeSending(db, { actor }) {
	const at = nowIso(), w = `ml-${randomHex()}`;
	const r = await db.batch([
		db.prepare("INSERT INTO write_claims (write_id, at) VALUES (?1, ?2)").bind(w, at),
		db.prepare("UPDATE mail_sender_state SET stopped_at = NULL, stop_code = NULL, write_id = ?1 WHERE id = 1 AND stopped_at IS NOT NULL").bind(w),
		db.prepare(`INSERT INTO audit_log (at, actor, action, target_type, target_id, write_id)
			SELECT ?1, ?2, 'mail.resume', 'mail', 'sender', ?3 WHERE EXISTS (SELECT 1 FROM mail_sender_state WHERE write_id = ?3)`).bind(at, actor.memberId, w),
	]);
	return r[1].meta?.changes === 1 ? { status: "saved" } : { status: "no_change" };
}

/**
 * The president's test send: one message to the address they are signed in with (never
 * an address from the request). Needs the secrets only; counts toward the day's cap. Not
 * in the outbox; one audit row (the result code). Returns { status, mail }.
 */
export async function sendTest(db, { actor, signedInEmail }, env, deps = {}) {
	const config = mailConfig(env);
	if (!config) return { status: "unavailable" };
	const raw = buildRaw(signedInEmail, receiptText({ season: "TEST", form: null, reference: "TEST-0000-0000" }));
	if (!raw) return { status: "invalid" };
	const at = (deps.now ?? nowIso)(), w = `ml-${randomHex()}`;
	// Count it first, only while not stopped and under the cap (one batch).
	const r = await db.batch([
		db.prepare("INSERT INTO write_claims (write_id, at) VALUES (?1, ?2)").bind(w, at),
		db.prepare(`INSERT INTO mail_daily (day, n) SELECT substr(?1, 1, 10), 1 WHERE ${NOT_STOPPED}
			AND COALESCE((SELECT n FROM mail_daily WHERE day = substr(?1, 1, 10)), 0) < ?2
			ON CONFLICT (day) DO UPDATE SET n = n + 1`).bind(at, config.daily),
	]);
	if (r[1].meta?.changes !== 1) {
		const state = await db.prepare("SELECT stopped_at FROM mail_sender_state WHERE id = 1").first();
		return { status: state?.stopped_at || !state ? "mail_stopped" : "mail_held" };
	}
	const fetchImpl = deps.fetch ?? fetch;
	const t = await accessToken(config, fetchImpl);
	let mail;
	if (t.error) {
		if (t.error === "invalid_grant") await stopSending(db, "invalid_grant", nowIso());
		mail = t.error;
	} else if (!(await db.prepare(`SELECT 1 AS ok FROM mail_sender_state WHERE id = 1 AND stopped_at IS NULL`).first())) {
		mail = "mail_stopped"; // stopped while the token was being fetched
	} else {
		const outcome = await gmailSend(raw, t.token, fetchImpl);
		if (outcome.code === "auth") await stopSending(db, "auth", nowIso());
		mail = outcome.result === "failed" ? outcome.code : outcome.result;
	}
	await db.prepare("INSERT INTO audit_log (at, actor, action, target_type, target_id, write_id) VALUES (?1, ?2, 'mail.test', 'mail', ?3, ?4)").bind(at, actor.memberId, mail, w).run();
	return { status: "saved", mail };
}
