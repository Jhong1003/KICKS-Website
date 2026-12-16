// The applicant page's side of /api/recruit (Application B-2): loading the form, and
// sending one application safely. No DOM here (ApplicationForm.astro draws), no
// storage of any kind: the request key and the exact body live in memory only.
//
// The rules it keeps (B-1 server, B-F01):
//   * one random request key per set of answers: pressing submit again with the same
//     answers, form version and settings rev reuses the key and the exact same
//     answers, so a resend after a lost answer gets the first receipt back;
//   * any change to the answers, or a new version or rev, gets a new key;
//   * the Turnstile token is not part of what the key is compared on, so a fresh
//     token can go with the same key;
//   * only a 200 with a reference is a success; a network failure, a timeout or a 5xx
//     may or may not have been saved, so the same request is offered again.
export const FORM_PATH = "/api/recruit/form";
export const SUBMIT_PATH = "/api/recruit/submit";
export const TIMEOUT_MS = 20000;

const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** A new request key: 24 random bytes (192 bits), base64url. */
export function newKey(random = (n) => crypto.getRandomValues(new Uint8Array(n))) {
	return b64url(random(24));
}

/**
 * Loads one form. { kind: "ok", data } | { kind: "absent" } — no recruitment server
 * behind this page (plain `astro dev`: the preview runs from the built-in forms) |
 * { kind: "missing" } — the server has no such form this semester |
 * { kind: "error" } — a server is there but didn't answer properly.
 */
export async function loadForm(fetchImpl, season, form) {
	let res;
	try {
		res = await fetchImpl(`${FORM_PATH}?season=${encodeURIComponent(season)}&form=${encodeURIComponent(form)}`, { headers: { Accept: "application/json" }, cache: "no-store" });
	} catch {
		return { kind: "error" };
	}
	const isJson = /^application\/json/i.test(res.headers.get("Content-Type") ?? "");
	if (!isJson) return res.status === 404 ? { kind: "absent" } : { kind: "error" };
	let data;
	try {
		data = await res.json();
	} catch {
		return { kind: "error" };
	}
	if (res.status === 200 && data?.ok === true && data.definition) return { kind: "ok", data };
	if (res.status === 404) return { kind: "missing" }; // the server has no such form this semester
	return { kind: "error" };
}

/**
 * What an answer from the submit route means for the page:
 * received | retry | turnstile | closed | changed | invalid | gone | conflict | rejected.
 */
export function classify(status, body) {
	const code = body?.code;
	if (status === 200 && body?.ok === true && typeof body.reference === "string") return { type: "received", reference: body.reference };
	if (status === 422 && Array.isArray(body?.errors)) return { type: "invalid", errors: body.errors };
	if (status === 409 && code === "settings_changed") return { type: "changed" };
	if (status === 409 && code === "key_conflict") return { type: "conflict" };
	if (status === 410) return { type: "gone" };
	if (status === 403 && code === "form_closed") return { type: "closed" };
	if (status === 403 && code === "turnstile_failed") return { type: "turnstile" };
	if (status >= 500 || status === 0) return { type: "retry" };
	return { type: "rejected" };
}

/**
 * Keeps the one application being sent. `prepare` returns the attempt to send:
 * the same one (same key, same answers object) while nothing that counts changed,
 * a new one otherwise. `forget` drops it (after a receipt, or when the server says
 * the key can't be used again).
 */
export function createSender({ fetchImpl, keyMaker = newKey, timeoutMs = TIMEOUT_MS } = {}) {
	let attempt = null;
	let busy = false;
	const sameAs = (a, next) => a && a.season === next.season && a.form === next.form && a.version === next.version && a.rev === next.rev && a.answersJson === JSON.stringify(next.answers);

	function prepare(next) {
		if (!sameAs(attempt, next)) {
			const answersJson = JSON.stringify(next.answers);
			attempt = Object.freeze({ key: keyMaker(), season: next.season, form: next.form, version: next.version, rev: next.rev, answersJson });
		}
		return attempt;
	}

	/** The exact body for an attempt and a token: the answers JSON is the same text every time. */
	function bodyFor(a, token) {
		const j = JSON.stringify;
		return `{"idempotencyKey":${j(a.key)},"season":${j(a.season)},"form":${j(a.form)},"version":${j(a.version)},"rev":${j(a.rev)},"answers":${a.answersJson},"turnstileToken":${j(token)}}`;
	}

	/** Sends one application. Never two at once: a second call while one is out returns { type: "busy" }. */
	async function send(next, token) {
		if (busy) return { type: "busy" };
		busy = true;
		const a = prepare(next);
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		try {
			let res;
			try {
				res = await fetchImpl(SUBMIT_PATH, {
					method: "POST",
					headers: { "Content-Type": "application/json", "X-Kicks-Recruit": "1", Accept: "application/json" },
					body: bodyFor(a, token),
					credentials: "same-origin",
					signal: controller.signal,
				});
			} catch {
				return { type: "retry", key: a.key };
			}
			let body = null;
			try {
				body = await res.json();
			} catch {
				body = null;
			}
			const outcome = classify(res.status, body);
			if (["received", "gone", "conflict"].includes(outcome.type)) attempt = null;
			return { ...outcome, key: a.key };
		} finally {
			clearTimeout(timer);
			busy = false;
		}
	}

	return {
		prepare, send, bodyFor,
		forget() { attempt = null; },
		get attempt() { return attempt; },
		get busy() { return busy; },
	};
}

/**
 * Answers to keep when the form is drawn again from another definition: only those
 * whose question is still there with the same type (the new form's checks then say
 * what still needs attention). Returns { kept, dropped } (dropped = ids).
 */
export function carryAnswers(answers, def) {
	const types = new Map((def?.questions ?? []).map((q) => [q.id, q.type]));
	const kept = {}, dropped = [];
	for (const [id, value] of Object.entries(answers ?? {})) {
		if (types.has(id)) kept[id] = value;
		else dropped.push(id);
	}
	return { kept, dropped };
}

/** The question types of two definitions differ for an id → that answer can't carry over. */
export function carryAcross(answers, oldDef, newDef) {
	const oldTypes = new Map((oldDef?.questions ?? []).map((q) => [q.id, q.type]));
	const { kept, dropped } = carryAnswers(answers, newDef);
	for (const q of newDef?.questions ?? []) {
		if (q.id in kept && oldTypes.has(q.id) && oldTypes.get(q.id) !== q.type) {
			delete kept[q.id];
			dropped.push(q.id);
		}
	}
	return { kept, dropped };
}
