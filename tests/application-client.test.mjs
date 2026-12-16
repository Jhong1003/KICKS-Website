// Application B-2: the applicant page's sending rules (src/lib/application/client.js),
// against a fake server. One request key per set of answers, the same body again after a
// lost answer, a new key after any change, one request at a time, and what each answer
// from /api/recruit/submit means. Run: node --test tests/application-client.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { newKey, loadForm, classify, createSender, carryAnswers, carryAcross, SUBMIT_PATH } from "../src/lib/application/client.js";
import { KEY_RE, shapeProblem, fingerprint } from "../src/lib/application/submit.js";
import { seedDefinitions } from "../src/lib/application/definition.js";

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const next = (extra = {}) => ({ season: "SP27", form: "new_player", version: 1, rev: 2, answers: { english_name: "Test", motivation: "Made-up." }, ...extra });

/** A fake fetch that records requests and answers from a list (or a function). */
function fakeFetch(answers) {
	const calls = [];
	const fn = async (url, init) => {
		calls.push({ url, init, body: init?.body ? JSON.parse(init.body) : undefined, raw: init?.body });
		const a = typeof answers === "function" ? answers(calls.length, init) : answers[Math.min(calls.length, answers.length) - 1];
		if (a instanceof Error) throw a;
		return typeof a === "function" ? a() : a;
	};
	fn.calls = calls;
	return fn;
}

test("request keys: 24 random bytes, base64url, accepted by the server", () => {
	const keys = new Set(Array.from({ length: 200 }, () => newKey()));
	assert.equal(keys.size, 200);
	for (const k of keys) {
		assert.match(k, /^[A-Za-z0-9_-]{32}$/);
		assert.match(k, KEY_RE);
	}
	assert.equal(newKey(() => new Uint8Array(24).fill(255)), "_".repeat(32));
});

test("loadForm: server form, no server (plain astro dev), missing form, errors", async () => {
	const data = { ok: true, season: "SP27", form: "new_player", version: 1, rev: 2, availability: "open", openFieldPhase: "before", definition: seedDefinitions().new_player };
	assert.deepEqual(await loadForm(fakeFetch([json(200, data)]), "SP27", "new_player"), { kind: "ok", data });
	assert.deepEqual(await loadForm(fakeFetch([new Response("<html>404</html>", { status: 404, headers: { "Content-Type": "text/html" } })]), "SP27", "new_player"), { kind: "absent" });
	assert.deepEqual(await loadForm(fakeFetch([json(404, { ok: false, code: "not_found" })]), "SP27", "new_player"), { kind: "missing" });
	assert.deepEqual(await loadForm(fakeFetch([json(503, { ok: false })]), "SP27", "new_player"), { kind: "error" });
	assert.deepEqual(await loadForm(fakeFetch([new Error("offline")]), "SP27", "new_player"), { kind: "error" });
	assert.deepEqual(await loadForm(fakeFetch([new Response("{bad", { status: 200, headers: { "Content-Type": "application/json" } })]), "SP27", "new_player"), { kind: "error" });
	assert.deepEqual(await loadForm(fakeFetch([new Response("<html>", { status: 500, headers: { "Content-Type": "text/html" } })]), "SP27", "new_player"), { kind: "error" });
	const f = fakeFetch([json(200, data)]);
	await loadForm(f, "SP27", "new player&x=1");
	assert.equal(f.calls[0].url, "/api/recruit/form?season=SP27&form=new%20player%26x%3D1");
});

test("classify: every server answer has one meaning", () => {
	const cases = [
		[200, { ok: true, reference: "SP27-ABCD-EFGH" }, "received"],
		[200, { ok: true }, "rejected"],
		[422, { ok: false, code: "invalid", errors: [{ id: "email", code: "invalid_email" }] }, "invalid"],
		[409, { ok: false, code: "settings_changed" }, "changed"],
		[409, { ok: false, code: "key_conflict" }, "conflict"],
		[410, { ok: false, code: "gone" }, "gone"],
		[403, { ok: false, code: "form_closed" }, "closed"],
		[403, { ok: false, code: "turnstile_failed" }, "turnstile"],
		[403, { ok: false, code: "forbidden" }, "rejected"],
		[400, { ok: false, code: "bad_request" }, "rejected"],
		[413, { ok: false, code: "too_large" }, "rejected"],
		[503, { ok: false, code: "unavailable" }, "retry"],
		[500, null, "retry"],
		[502, null, "retry"],
	];
	for (const [status, body, type] of cases) assert.equal(classify(status, body).type, type, `${status} ${JSON.stringify(body)}`);
	assert.deepEqual(classify(200, { ok: true, reference: "SP27-ABCD-EFGH" }), { type: "received", reference: "SP27-ABCD-EFGH" });
});

test("a lost answer: the same key and the exact same answers go again; the server would see the same request", async () => {
	const f = fakeFetch([new Error("network"), json(503, { ok: false, code: "unavailable" }), json(200, { ok: true, reference: "SP27-ABCD-EFGH" })]);
	const sender = createSender({ fetchImpl: f });
	const n = next({ answers: { english_name: "Test ", korean_name: { text: "한글" }, secondary_positions: { choices: ["fw", "df"] } } });
	assert.equal((await sender.send(n, "token-1")).type, "retry");
	assert.equal((await sender.send(structuredClone(n), "token-2")).type, "retry");
	const done = await sender.send(structuredClone(n), "token-3");
	assert.equal(done.type, "received");
	const [a, b, c] = f.calls;
	assert.equal(a.url, SUBMIT_PATH);
	assert.equal(a.init.method, "POST");
	assert.equal(a.init.headers["X-Kicks-Recruit"], "1");
	assert.equal(a.init.headers["Content-Type"], "application/json");
	assert.equal(a.body.idempotencyKey, b.body.idempotencyKey);
	assert.equal(b.body.idempotencyKey, c.body.idempotencyKey);
	assert.equal(a.raw.replace(/"turnstileToken":"[^"]*"/, ""), c.raw.replace(/"turnstileToken":"[^"]*"/, ""), "byte-identical apart from the token");
	assert.deepEqual(Object.keys(a.body), ["idempotencyKey", "season", "form", "version", "rev", "answers", "turnstileToken"]);
	assert.equal(shapeProblem(a.body), null, "a body the server accepts");
	assert.equal(await fingerprint(a.body), await fingerprint(c.body), "the server's fingerprint ignores the token");
	assert.equal(sender.attempt, null, "forgotten after the receipt");
});

test("a new key after any change that counts: answers, version, rev; none for the token or key order", async () => {
	const f = fakeFetch(() => json(503, { ok: false }));
	const sender = createSender({ fetchImpl: f });
	const n = next();
	const keyOf = async (x, t = "t") => { await sender.send(x, t); return f.calls.at(-1).body.idempotencyKey; };
	const k1 = await keyOf(n);
	assert.equal(await keyOf(structuredClone(n), "other-token"), k1);
	const k2 = await keyOf(next({ answers: { ...n.answers, motivation: "Made-up!" } }));
	assert.notEqual(k2, k1);
	const k3 = await keyOf(next({ answers: { ...n.answers, motivation: "Made-up!" }, rev: 3 }));
	assert.notEqual(k3, k2);
	const k4 = await keyOf(next({ answers: { ...n.answers, motivation: "Made-up!" }, rev: 3, version: 2 }));
	assert.notEqual(k4, k3);
	const k5 = await keyOf(next({ answers: { motivation: "Made-up!", english_name: "Test" }, rev: 3, version: 2 }));
	assert.notEqual(k5, k4, "answers compared as sent: another key order is another body");
});

test("after gone or conflict the key is dropped; after retry, turnstile, invalid, changed, closed it is kept", async () => {
	for (const [answer, kept] of [
		[json(410, { ok: false, code: "gone" }), false], [json(409, { ok: false, code: "key_conflict" }), false],
		[json(503, { ok: false }), true], [json(403, { ok: false, code: "turnstile_failed" }), true],
		[json(422, { ok: false, code: "invalid", errors: [] }), true], [json(409, { ok: false, code: "settings_changed" }), true],
		[json(403, { ok: false, code: "form_closed" }), true],
	]) {
		const sender = createSender({ fetchImpl: fakeFetch([answer]) });
		const outcome = await sender.send(next(), "t");
		assert.equal(sender.attempt !== null, kept, outcome.type);
	}
});

test("one at a time: a second press while sending does nothing; a hung request times out as 'retry'", async () => {
	let release;
	const f = fakeFetch(() => new Promise((r) => { release = () => r(json(200, { ok: true, reference: "SP27-AAAA-BBBB" })); }));
	const sender = createSender({ fetchImpl: f });
	const first = sender.send(next(), "t");
	assert.equal(sender.busy, true);
	assert.deepEqual(await sender.send(next(), "t"), { type: "busy" });
	assert.equal(f.calls.length, 1);
	release();
	assert.equal((await first).type, "received");
	assert.equal(sender.busy, false);
	const hang = fakeFetch((n, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted")))));
	const slow = createSender({ fetchImpl: hang, timeoutMs: 30 });
	assert.equal((await slow.send(next(), "t")).type, "retry");
	assert.notEqual(slow.attempt, null, "kept for the next try");
});

test("answers carried to a new definition only where the question is still there with the same type", () => {
	const v1 = seedDefinitions().new_player;
	const v2 = structuredClone(v1);
	v2.questions = v2.questions.filter((q) => q.id !== "favorite_team_player");
	v2.questions.find((q) => q.id === "motivation").type = "text";
	const answers = { english_name: "Test", favorite_team_player: "Made-up", motivation: "Made-up.", gone_question: "x" };
	assert.deepEqual(carryAnswers(answers, v2), { kept: { english_name: "Test", motivation: "Made-up." }, dropped: ["favorite_team_player", "gone_question"] });
	assert.deepEqual(carryAcross(answers, v1, v2), { kept: { english_name: "Test" }, dropped: ["favorite_team_player", "gone_question", "motivation"] });
	assert.deepEqual(carryAcross(answers, v1, v1).dropped, ["gone_question"]);
});

test("the page's code keeps nothing in storage and puts typed text in as text", () => {
	for (const f of ["src/lib/application/client.js", "src/lib/application/render.js", "src/components/application/ApplicationForm.astro"]) {
		const src = readFileSync(new URL(`../${f}`, import.meta.url), "utf8").replace(/^\s*(\/\/|\*).*$/gm, "");
		assert.doesNotMatch(src, /localStorage|sessionStorage|indexedDB|document\.cookie|history\.(push|replace)State|console\./, f);
	}
	const render = readFileSync(new URL("../src/lib/application/render.js", import.meta.url), "utf8");
	assert.doesNotMatch(render, /innerHTML|insertAdjacentHTML|outerHTML/, "render.js builds elements and sets textContent only");
	const form = readFileSync(new URL("../src/components/application/ApplicationForm.astro", import.meta.url), "utf8");
	assert.doesNotMatch(form, /\.innerHTML = (?!message\()/, "the only HTML set in the page is the error message from fixed text");
});
