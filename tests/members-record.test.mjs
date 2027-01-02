// A signed-in member's own record (functions/api/my.js) against SQLite with every
// migrations-members and migrations-finance file. The session comes from the real sign-in,
// name form and approval; only Google is a stand-in. Made-up people, records and money.
// Run: node --test tests/members-record.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import sharp from "sharp";
import worker from "../worker/index.js";
import { handleAuth } from "../functions/api/auth.js";
import { handlePlayers } from "../functions/players.js";
import { PAST } from "../src/lib/past-managers.js";
import { handleMy, isMyPath, isCaptain, rsvpCloses, rsvpOpen, chicagoClock, nextWeek, uniformNow } from "../functions/api/my.js";
import { approveRequest, unlinkPlayer, setTerms, endSignIns } from "../src/lib/members/join.js";
import { createMember, grantRole, purgeMember } from "../src/lib/members/writes.js";
import { KINDS, FIRST, STARTS, isCharacter } from "../src/lib/character/parts.js";
import { DRAWINGS, FIRST_WORN, KITS, WEAR, colours, dress, isVest, isWorn, numberBlocks, toWorn, wear } from "../src/lib/character/outfit.js";
import { DYES, SWATCH, dye } from "../src/lib/character/hair.js";
import { wornIn } from "../src/lib/character/team-kit.js";

const S = "SP27", HOST = "https://kicksuiuc.com", AT = "2026-12-16T12:00:00Z", PATH = "/api/my/record";
const H = "M_H000000000000000";
const PLAYERS = [{ playerId: "P901", name: "김시험", status: "active" }, { playerId: "P902", name: "이가상", status: "active" }, { playerId: "P903", name: "박연습", status: "new" }];
const section = (league, goals) => ({ league, current_team_id: "T1", team_history: [], season_totals: { goals, assists: 1, attacking_points: goals + 1, weeks_attended: 1, weeks_played: 2 },
	weekly_stats: [{ week: 1, team_id: "T2", games: 6, goals, assists: 1, own_goals: 1 }, { week: 2, team_id: "T1", games: 0, goals: 0, assists: 0, own_goals: 0 }], play_style_tag: "Engine", badges: ["squad_member"] });
const PROFILES = [
	{ id: "aaaa1111", player_id: "P901", name: "김시험", status: "active", leagues: [section("ZZ99-L2", 3), section("ZZ99-L1", 1)] },
	{ id: "bbbb2222", player_id: "P902", name: "이가상", status: "active", leagues: [section("ZZ99-L2", 7)] },
];
const LEAGUES = ["ZZ99-L1", "ZZ99-L2"].map((id) => ({ id, teams: [{ team_id: "T1", name: `${id} 하나`, color: "#111111" }, { team_id: "T2", name: `${id} 둘`, color: "#222222" }] }));
let n = 0;
const wid = () => `t${++n}`;

function wrap(raw) {
	const statement = (sql, args = []) => ({
		bind: (...next) => statement(sql, next),
		async first() { return raw.prepare(sql).get(...args) ?? null; },
		async all() { return { results: raw.prepare(sql).all(...args) }; },
		async run() { return { meta: { changes: Number(raw.prepare(sql).run(...args).changes) } }; },
		now() { return /^\s*(SELECT|WITH)\b/i.test(sql) ? { results: raw.prepare(sql).all(...args), meta: { changes: 0 } } : { results: [], meta: { changes: Number(raw.prepare(sql).run(...args).changes) } }; },
	});
	const db = {
		raw, prepare: (sql) => statement(sql),
		async batch(list) {
			raw.exec("BEGIN");
			try { const out = list.map((s) => s.now()); raw.exec("COMMIT"); return out; } catch (e) { raw.exec("ROLLBACK"); throw e; }
		},
	};
	db.run = (pairs) => db.batch(pairs.map(([sql, p]) => db.prepare(sql).bind(...p)));
	return db;
}

function database(folder, upTo = "9") {
	const dir = new URL(`../${folder}/`, import.meta.url), raw = new DatabaseSync(":memory:");
	raw.exec("PRAGMA foreign_keys = ON");
	for (const f of readdirSync(dir).filter((x) => x.endsWith(".sql") && x < upTo).sort()) raw.exec(readFileSync(new URL(f, dir), "utf8"));
	return wrap(raw);
}
const ctx = () => ({ actor: { memberId: H }, actorEmail: "h@example.test", season: S, players: PLAYERS, now: Date.now() });
async function setup() {
	const db = database("migrations-members"), money = database("migrations-finance");
	await db.run(createMember({ memberId: H, displayName: "Test h", email: "h@example.test", season: S, by: "setup", at: AT, writeId: wid() }));
	await db.run(grantRole({ memberId: H, season: S, role: "H", by: "setup", at: AT, writeId: wid() }));
	const always = { limit: async () => ({ success: true }) };
	const env = { MEMBERS_DB: db, FINANCE_DB: money, GOOGLE_CLIENT_ID: "1234567890-abcdefghijklmnop.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "test-secret-value",
		KICKS_CURRENT_SEASON: S, LOGIN_LIMIT: always, JOIN_LIMIT: always, MEMBER_JOIN: "on" };
	return { db, money, env };
}
/** A browser with its own cookies: signs in from /my/ and asks for the record. */
function browser(env) {
	const jar = new Map();
	const cookies = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
	const auth = async (path, init = {}, deps = {}) => {
		const res = await handleAuth(new Request(`${HOST}${path}`, { ...init, headers: { Cookie: cookies(), ...init.headers } }), env, deps);
		for (const c of res.headers.getSetCookie()) {
			const [, k, v] = /^([^=]+)=([^;]*)/.exec(c);
			if (/Max-Age=0$/.test(c)) jar.delete(k); else jar.set(k, v);
		}
		return res;
	};
	return {
		cookies,
		async signIn(k, email = `${k}@gmail.com`, hd) {
			const to = new URL((await auth("/auth/login?next=/my/")).headers.get("Location"));
			return auth(`/auth/callback?${new URLSearchParams({ code: "c", state: to.searchParams.get("state") })}`, {},
				{ fetch: async () => Response.json({ id_token: "t" }), verifyIdToken: async () => ({ email_verified: true, nonce: to.searchParams.get("nonce"), sub: `sub-${k}`, email, hd }) });
		},
		async ask(name) {
			const { form } = await (await auth("/api/auth/join")).json();
			const res = await auth("/api/auth/join", { method: "POST", body: JSON.stringify({ name, form }), headers: { Origin: HOST, "X-Kicks-Auth": "1", "Content-Type": "application/json" } });
			assert.equal(res.status, 200);
		},
		async record({ path = PATH, method = "GET", headers = {}, body, e = env, deps = {} } = {}) {
			const res = await handleMy(new Request(`${HOST}${path}`, { method, body, headers: { Cookie: cookies(), ...headers } }), e, { profiles: PROFILES, leagues: LEAGUES, ...deps });
			assert.equal(res.headers.get("Cache-Control"), "private, no-store");
			assert.equal(res.headers.get("Access-Control-Allow-Origin"), null);
			return [res.status, await res.json()];
		},
	};
}
/** Signed in, asked, approved, signed in again: a member, linked to `playerId` or not. */
async function member({ db, env }, k, name, playerId) {
	const b = browser(env);
	await b.signIn(k);
	await b.ask(name);
	const r = await approveRequest(db, { requestId: db.raw.prepare("SELECT request_id FROM join_requests WHERE sub = ?").get(`sub-${k}`).request_id, playerId }, ctx());
	assert.equal(r.status, "approved");
	await b.signIn(k);
	b.memberId = r.memberId;
	return b;
}
function book(money, id = S) {
	money.raw.prepare("INSERT INTO books (book_id, default_dues_cents, created_at, created_by) VALUES (?, 5000, ?, 'x')").run(id, AT);
	return Number(money.raw.prepare("INSERT INTO money_accounts (book_id, name, opening_cents, opening_on, sort_order) VALUES (?, 'Main', 0, '2027-01-01', 0)").run(id).lastInsertRowid);
}
const line = (money, name, player, { id = S, cents = 5000, waived = 0 } = {}) =>
	Number(money.raw.prepare("INSERT INTO dues_members (book_id, name, player_id, cents, waived, sort_order) VALUES (?, ?, ?, ?, ?, 0)").run(id, name, player, cents, waived).lastInsertRowid);
const pay = (money, account, dues, { id = S, cents = 5000, on = "2027-01-25" } = {}) =>
	Number(money.raw.prepare(`INSERT INTO entries (book_id, client_id, account_id, source, occurred_on, category, cents, dues_member_id, note, recorded_at, recorded_by)
		VALUES (?, ?, ?, 'dues', ?, 'dues', ?, ?, 'SECRET-NOTE', ?, 'treasurer@example.test')`).run(id, wid(), account, on, cents, dues, AT).lastInsertRowid);

test("a member sees their own leagues and dues, and nothing of anyone else", async () => {
	const all = await setup(), { money } = all;
	const account = book(money);
	pay(money, account, line(money, "김시험", "P901"));
	line(money, "이가상", "P902", { cents: 4321 });
	const a = await member(all, "a", "김시험", "P901"), b = await member(all, "b", "이가상", "P902");
	const [status, mine] = await a.record();
	assert.equal(status, 200);
	assert.deepEqual(Object.keys(mine).sort(), ["dues", "key", "leagues", "name", "ok", "player", "season"]);
	assert.deepEqual([mine.season, mine.name, mine.player], [S, "김시험", { id: "aaaa1111", name: "김시험" }]);
	assert.deepEqual(mine.leagues.map((l) => [l.league, l.totals.goals, l.team.name]), [["ZZ99-L2", 3, "ZZ99-L2 하나"], ["ZZ99-L1", 1, "ZZ99-L1 하나"]], "each league apart, its own team names");
	assert.deepEqual(mine.leagues[0], { league: "ZZ99-L2", team: { name: "ZZ99-L2 하나", color: "#111111" }, place: null, totals: { goals: 3, assists: 1, weeksAttended: 1, weeksPlayed: 2 },
		weeks: [{ week: 1, team: "ZZ99-L2 둘", games: 6, goals: 3, assists: 1, ownGoals: 1 }, { week: 2, team: "ZZ99-L2 하나", games: 0, goals: 0, assists: 0, ownGoals: 0 }], badges: ["squad_member"] });
	assert.deepEqual(mine.dues, { status: "paid", cents: 5000, paidOn: "2027-01-25" });
	assert.doesNotMatch(JSON.stringify(mine), /이가상|P90|M_|SECRET|@|4321|bbbb2222/, "no one else, no internal id, no note, no address");
	const [, other] = await b.record();
	assert.equal(other.player.name, "이가상");
	assert.deepEqual(other.dues, { status: "unpaid", cents: 4321 });
});

test("nothing in the request chooses whose record it is", async () => {
	const all = await setup(), a = await member(all, "a", "김시험", "P901"), b = await member(all, "b", "이가상", "P902");
	for (const q of [`?memberId=${b.memberId}`, "?player=P902", "?season=FA26", "?x"]) assert.deepEqual(await a.record({ path: PATH + q }), [400, { ok: false, code: "bad_request" }], q);
	for (const p of ["/api/my", "/api/my/", "/api/my/record/", "/api/my/record/P902", `/api/my/${b.memberId}`]) assert.equal((await a.record({ path: p }))[0], 404, p);
	const [, same] = await a.record({ headers: { "X-Member-Id": b.memberId, "X-Player": "P902" } });
	assert.equal(same.player.name, "김시험");
	for (const method of ["POST", "PUT", "DELETE"]) assert.equal((await a.record({ method }))[0], 405);
	for (const site of ["cross-site", "same-site", "none"]) assert.equal((await a.record({ headers: { "Sec-Fetch-Site": site } }))[0], 403, site);
});

test("who gets nothing: signed out, waiting, not this semester, cut off, switched off, another host", async () => {
	const all = await setup(), { db, env } = all;
	const out = [401, { ok: false, code: "signed_out" }];
	assert.deepEqual(await browser(env).record(), out);
	const waiting = browser(env);
	await waiting.signIn("w");
	assert.deepEqual(await waiting.record(), out, "the name form's ticket opens nothing");
	await waiting.ask("박연습");
	assert.deepEqual(await waiting.record(), out, "nor does a request still waiting");
	const a = await member(all, "a", "김시험", "P901");
	for (const v of ["off", "", undefined, "ON", true]) assert.equal((await a.record({ e: { ...env, MEMBER_JOIN: v } }))[0], 404, String(v));
	assert.equal((await a.record({ e: { ...env, GOOGLE_CLIENT_SECRET: "" } }))[0], 404);
	assert.equal((await a.record({ deps: { hosts: ["members-test.kicksuiuc.com"] } }))[0], 404);
	assert.equal((await a.record({ e: { ...env, KICKS_CURRENT_SEASON: undefined } }))[0], 503);
	assert.deepEqual(await a.record({ e: { ...env, KICKS_CURRENT_SEASON: "FA27" } }), [403, { ok: false, code: "season_pending" }]);
	const rev = db.raw.prepare("SELECT write_id FROM member_terms WHERE member_id = ?").get(a.memberId).write_id;
	assert.equal((await setTerms(db, { season: S, items: [{ memberId: a.memberId, rev, to: "inactive" }] }, ctx()))[0].status, "saved");
	assert.equal((await a.record())[0], 403);
	const b = await member(all, "b", "이가상", "P902");
	assert.equal((await b.record())[0], 200);
	assert.equal((await endSignIns(db, { memberId: b.memberId }, ctx())).status, "ended");
	assert.deepEqual(await b.record(), out, "signed out by the president");
	await b.signIn("b");
	db.raw.prepare("UPDATE member_emails SET removed_at = ?, removed_by = 'setup' WHERE member_id = ?").run(AT, b.memberId);
	assert.deepEqual(await b.record(), out);
});

test("the link decides: none, taken back, moved to someone else, a player without a page yet", async () => {
	const all = await setup(), { db, money } = all;
	book(money);
	line(money, "김시험", "P901");
	line(money, "박연습", "P903", { waived: 1 });
	const none = await member(all, "m", "매니저", null);
	assert.deepEqual((({ key, ...rest }) => rest)((await none.record())[1]), { ok: true, season: S, name: "매니저", player: null, leagues: [], dues: null });
	const a = await member(all, "a", "김시험", "P901");
	assert.equal((await a.record())[1].dues.status, "unpaid");
	const { link_id: linkId } = db.raw.prepare("SELECT link_id FROM member_players WHERE member_id = ?").get(a.memberId);
	assert.equal((await unlinkPlayer(db, { linkId, memberId: a.memberId }, ctx())).status, "unlinked");
	assert.deepEqual((await a.record())[1].player, null, "taken back: gone at the next request");
	assert.equal((await a.record())[1].dues, null);
	const c = await member(all, "c", "김시험", "P901");
	assert.equal((await c.record())[1].player.name, "김시험");
	assert.equal((await a.record())[1].player, null);
	const fresh = await member(all, "f", "박연습", "P903");
	assert.deepEqual((({ key, ...rest }) => rest)((await fresh.record())[1]), { ok: true, season: S, name: "박연습", player: { id: null, name: null }, leagues: [], dues: { status: "waived" } });
	// Staff signed in from the members' page: the same rules.
	const h = browser(all.env);
	await h.signIn("h", "h@example.test", "example.test");
	assert.equal((await h.record())[1].player, null);
});

test("dues: this semester's book only, a voided payment doesn't count, two lines are never guessed", async () => {
	const all = await setup(), { money, env } = all, a = await member(all, "a", "김시험", "P901");
	const dues = async () => (await a.record())[1].dues;
	assert.deepEqual(await dues(), { status: "none" }, "no book yet");
	pay(money, book(money, "FA26"), line(money, "김시험", "P901", { id: "FA26" }), { id: "FA26" });
	assert.deepEqual(await dues(), { status: "none" }, "another semester's payment isn't shown");
	const account = book(money);
	assert.deepEqual(await dues(), { status: "none" }, "no line for them");
	const mine = line(money, "김시험", "P901", { cents: 4500 });
	assert.deepEqual(await dues(), { status: "unpaid", cents: 4500 });
	const entry = pay(money, account, mine, { cents: 4500, on: "2027-02-01" });
	assert.deepEqual(await dues(), { status: "paid", cents: 4500, paidOn: "2027-02-01" });
	money.raw.prepare("UPDATE entries SET voided_at = ?, voided_by = 'x', void_reason = 'x' WHERE entry_id = ?").run(AT, entry);
	assert.deepEqual(await dues(), { status: "unpaid", cents: 4500 });
	money.raw.prepare("UPDATE dues_members SET waived = 1 WHERE member_id = ?").run(mine);
	assert.deepEqual(await dues(), { status: "waived" });
	line(money, "김 시험", "P901");
	assert.deepEqual(await dues(), { status: "checking" });
	// The books unreachable: the season record is still there. The members database: nothing is.
	const broken = { prepare() { throw new Error("down"); } };
	for (const FINANCE_DB of [broken, undefined]) {
		const [status, body] = await a.record({ e: { ...env, FINANCE_DB } });
		assert.deepEqual([status, body.dues, body.leagues.length], [200, { status: "unavailable" }, 2]);
	}
	assert.deepEqual(await a.record({ e: { ...env, MEMBERS_DB: broken } }), [503, { ok: false, code: "unavailable" }]);
});

test("reading writes nothing to the books, and the real data files fit", async () => {
	const all = await setup(), { money, db, env } = all;
	book(money);
	line(money, "김시험", "P901");
	const a = await member(all, "a", "김시험", "P901");
	const dump = (d) => JSON.stringify(d.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map(({ name }) => d.raw.prepare(`SELECT * FROM "${name}"`).all()));
	const before = [dump(money), dump(db)];
	await a.record();
	assert.deepEqual([dump(money), dump(db)], before);
	const read = (f) => JSON.parse(readFileSync(new URL(`../src/data/${f}`, import.meta.url), "utf8"));
	const real = read("player_profiles.json").find((p) => p.leagues.length);
	if (!real) return;
	const [status, body] = await a.record({ deps: { profiles: [{ ...real, player_id: "P901" }], leagues: read("leagues.json") } });
	assert.equal(status, 200);
	assert.equal(body.leagues.length, real.leagues.length);
	for (const l of body.leagues) assert.ok(l.team?.name && Number.isInteger(l.totals.goals) && l.weeks.every((w) => w.team));
	assert.equal(env.MEMBER_JOIN, "on");
});

test("routed on the live Worker, before the static files; switched off it is not there", async () => {
	for (const p of [PATH, "/api/my", "/api/my/x"]) assert.ok(isMyPath(p));
	for (const p of ["/my/", "/api/myx", "/api/mystery"]) assert.equal(isMyPath(p), false);
	const res = await worker.fetch(new Request(HOST + PATH), { MEMBER_JOIN: "off", ASSETS: { fetch() { throw Error("not the static files"); } } });
	assert.equal(res.status, 404);
	// It writes only a member's own answer (rsvp) and a coupon opening (perks.js's onceSQL): nothing else.
	const code = readFileSync(new URL("../functions/api/my.js", import.meta.url), "utf8");
	assert.doesNotMatch(code, /console\.|\bfetch\(|UPDATE (?!SET answer)|DELETE/);
	assert.deepEqual(code.match(/INSERT INTO \w+/g), ["INSERT INTO rsvp"]);
	assert.match(code, /visits\.prepare\(onceSQL\)/);
});

// ---------------------------------------------------------------------------
// My KICKS: the next match, "coming this week?" answers, and member benefits.
// A made-up SP27 league; Chicago is UTC-6 in January.
// ---------------------------------------------------------------------------
const L = "SP27-L1";
const sp = (team) => ({ league: L, current_team_id: team, team_history: [], season_totals: { goals: 0, assists: 0, attacking_points: 0, weeks_attended: 0, weeks_played: 0 }, weekly_stats: [], play_style_tag: "Engine", badges: ["squad_member"] });
const SP = {
	profiles: [
		{ id: "aaaa1111", player_id: "P901", name: "김시험", status: "active", leagues: [sp("T1")] },
		{ id: "bbbb2222", player_id: "P902", name: "이가상", status: "active", leagues: [sp("T2")] },
		{ id: "cccc3333", player_id: "P903", name: "박연습", status: "active", leagues: [section("ZZ99-L1", 1)] },
	],
	leagues: [{ id: L, teams: [["T1", "레드", "#d33"], ["T2", "블루", "#33d"], ["T3", "그린", "#3a3"]].map(([team_id, name, color]) => ({ team_id, name, color })) }, ...LEAGUES],
	teamKits: { kits: { [L]: { T1: "vest-red", T2: "blue" } } }, // T2 has a uniform, T1 a vest, T3 nothing yet
	matches: [["T1", "T2"], ["T1", "T3"], ["T2", "T3"]].map(([h, a], i) => ({ league: L, week: 1, round: i + 1, home_team_id: h, away_team_id: a, status: "scheduled" })),
	schedule: [
		{ date: "2027-01-16", type: "event", title: "Old event" },
		{ date: "2027-01-23", type: "league", league: L, week: 1, title: "League", location: "ARC" },
		{ date: "2027-01-30", type: "league", league: L, week: 2, title: "League" },
		{ date: "2027-02-06", type: "event", title: "Friendly", title_ko: "친선전" },
	],
	perks: [
		{ perk_id: "open", name: "Open Place", short: "Open", short_ko: "오픈", offer_en: "10% off", offer_ko: "10% 할인", valid_until: "2027-12-31", active: true },
		{ perk_id: "old", name: "Old Place", short: "Old", offer_en: "x", offer_ko: "x", valid_until: "2027-01-01", active: true },
		{ perk_id: "soon", name: "Soon Place", short: "Soon", offer_en: "x", offer_ko: "x", active: false },
	],
};
const chicago = (local) => Date.parse(`${local}-06:00`);
const NOW = chicago("2027-01-20T12:00:00");
/** These tests run on January 2027 dates: their sign-ins are made to start just before then. */
const inJanuary = (db) => db.raw.prepare("UPDATE login_sessions SET created_at = '2027-01-19T00:00:00.000Z', expires_at = '2027-02-18T00:00:00.000Z' WHERE ended_at IS NULL").run();
const myPost = (b, path, body, { now = NOW, headers = {}, deps = {} } = {}) => b.record({ path, method: "POST", body: typeof body === "string" ? body : JSON.stringify(body),
	headers: { Origin: HOST, "X-Kicks-My": "1", "Content-Type": "application/json", ...headers }, deps: { ...SP, now, ...deps } });
const myGet = (b, path, { now = NOW, deps = {} } = {}) => b.record({ path, deps: { ...SP, now, ...deps } });
/** With the key of the screen it was tapped on, as the page sends it (nothing for someone who gets no answers). */
const answer = async (b, a, opts = {}, more = {}) => myPost(b, "/api/my/rsvp", { key: (await myGet(b, "/api/my/match", opts))[1].key, league: L, week: 1, answer: a, ...more }, opts);

test("the next match: the member's own team and matches, closing two days before at 23:59 Chicago", async () => {
	const all = await setup();
	const a = await member(all, "a", "김시험", "P901");
	inJanuary(all.db);
	const [status, body] = await myGet(a, "/api/my/match");
	assert.equal(status, 200);
	assert.equal(body.why, null);
	const m = body.match;
	assert.deepEqual([m.league, m.week, m.date, m.location, m.closes, m.open, m.answer], [L, 1, "2027-01-23", "ARC", "2027-01-21 23:59", true, null]);
	assert.deepEqual(m.team, { name: "레드", color: "#d33" });
	assert.deepEqual(m.fixtures.map((f) => [f.round, f.against.name]), [[1, "블루"], [2, "그린"]], "only the member's own team's matches");
	const blue = { body: "#1163ad", line: "#1163ad", stripes: "#ffffff", color: "#1163ad" };
	assert.deepEqual(m.fixtures[0].against, { name: "블루", color: "#1163ad", mark: blue }, "a team with a uniform: its small picture, and its one colour");
	assert.deepEqual(m.teams.map((t) => [t.color, t.mark]), [["#d33", undefined], ["#1163ad", blue], ["#3a3", undefined]]);
	assert.deepEqual(m.teams.map((t) => [t.name, t.mine, t.yes, t.no]), [["레드", true, [], []], ["블루", false, [], []], ["그린", false, [], []]]);
	assert.deepEqual(body.upcoming.map((e) => e.date), ["2027-01-23", "2027-01-30", "2027-02-06"], "past dates left out");
	assert.deepEqual(body.calendar, [{ league: L, week: 1, date: "2027-01-23" }, { league: L, week: 2, date: "2027-01-30" }]);
	assert.doesNotMatch(JSON.stringify(body), /P90|M_|@|T1|T2/, "no internal id, no address");
	// On the match day itself it is still the next match; the day after, the week after.
	assert.equal((await myGet(a, "/api/my/match", { now: chicago("2027-01-23T20:00:00") }))[1].match.week, 1);
	assert.equal((await myGet(a, "/api/my/match", { now: chicago("2027-01-24T08:00:00") }))[1].match.week, 2);
	assert.deepEqual((await myGet(a, "/api/my/match", { now: chicago("2027-02-01T08:00:00") }))[1].match, null);
	assert.equal((await myGet(a, "/api/my/match", { now: chicago("2027-02-01T08:00:00") }))[1].why, "no_week");
});

test("answering: only the offered week, only someone drawn into it, only before it closes; only the latest answer counts", async () => {
	const all = await setup(), { db } = all;
	const a = await member(all, "a", "김시험", "P901"), b = await member(all, "b", "이가상", "P902");
	inJanuary(all.db);
	const none = await member(all, "n", "매니저", null), other = await member(all, "o", "박연습", "P903");
	inJanuary(all.db);
	assert.deepEqual(await answer(a, "yes"), [200, { ok: true, answer: "yes" }]);
	assert.deepEqual(await answer(b, "no"), [200, { ok: true, answer: "no" }]);
	let m = (await myGet(a, "/api/my/match"))[1].match;
	assert.equal(m.answer, "yes");
	assert.deepEqual(m.teams.map((t) => [t.name, t.yes, t.no]), [["레드", ["김시험"], []], ["블루", [], ["이가상"]], ["그린", [], []]]);
	assert.equal((await myGet(b, "/api/my/match"))[1].match.answer, "no", "each sees their own answer");
	// Changing it keeps one row; the same answer again changes nothing.
	assert.deepEqual(await answer(a, "no"), [200, { ok: true, answer: "no" }]);
	const at = db.raw.prepare("SELECT answered_at FROM rsvp WHERE member_id = ?").get(a.memberId).answered_at;
	await answer(a, "no", { now: NOW + 60_000 });
	assert.equal(db.raw.prepare("SELECT answered_at FROM rsvp WHERE member_id = ?").get(a.memberId).answered_at, at);
	assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM rsvp").get().n, 2);
	m = (await myGet(a, "/api/my/match"))[1].match;
	assert.deepEqual(m.teams[0].no, ["김시험"]);
	// Not linked, linked but not drawn, another week, another league: refused.
	assert.deepEqual((await myGet(none, "/api/my/match"))[1].why, "no_link");
	assert.equal((await myGet(none, "/api/my/match"))[1].match.open, false);
	assert.deepEqual((await myGet(other, "/api/my/match"))[1].why, "not_drawn");
	for (const [who, body] of [[none, {}], [other, {}], [a, { week: 2 }], [a, { league: "SP27-L2" }]]) {
		assert.deepEqual(await answer(who, "yes", {}, body), [409, { ok: false, code: "not_yours" }]);
	}
	// Tapped on a screen drawn for someone else, before another sign-in in that browser: not this member's answer.
	const theirs = (await myGet(other, "/api/my/match"))[1].key;
	assert.deepEqual(await answer(a, "yes", {}, { key: theirs }), [409, { ok: false, code: "changed" }]);
	assert.equal((await answer(a, "yes", {}, { key: undefined }))[0], 400);
	// Up to and including 23:59 on the Thursday; from Friday 00:00 it is closed.
	assert.equal((await answer(a, "yes", { now: chicago("2027-01-21T23:59:59") }))[0], 200);
	assert.equal((await myGet(a, "/api/my/match", { now: chicago("2027-01-21T23:59:59") }))[1].match.open, true);
	assert.deepEqual(await answer(a, "no", { now: chicago("2027-01-22T00:00:00") }), [409, { ok: false, code: "closed" }]);
	assert.equal((await myGet(a, "/api/my/match", { now: chicago("2027-01-22T00:00:00") }))[1].match.open, false);
	assert.equal(db.raw.prepare("SELECT answer FROM rsvp WHERE member_id = ?").get(a.memberId).answer, "yes");
	// Malformed or not from the page.
	for (const body of ['{"league":"SP27-L1","week":1,"answer":"maybe"}', '{"league":"SP27-L1","week":"1","answer":"yes"}', "[1]", "{", "x".repeat(1001)]) {
		assert.equal((await myPost(a, "/api/my/rsvp", body))[0], 400, body.slice(0, 20));
	}
	assert.equal((await myPost(a, "/api/my/rsvp", { league: L, week: 1, answer: "yes" }, { headers: { "X-Kicks-My": "0" } }))[0], 403);
	assert.equal((await myPost(a, "/api/my/rsvp", { league: L, week: 1, answer: "yes" }, { headers: { Origin: "https://example.test" } }))[0], 403);
	assert.equal((await a.record({ path: "/api/my/rsvp", deps: SP }))[0], 405);
	assert.equal((await a.record({ path: "/api/my/match?who=P902", deps: SP }))[0], 400);
});

test("who is listed: active this semester, still linked, not purged", async () => {
	const all = await setup(), { db } = all;
	const a = await member(all, "a", "김시험", "P901"), b = await member(all, "b", "이가상", "P902");
	inJanuary(all.db);
	await answer(a, "yes");
	await answer(b, "yes");
	const listed = async () => (await myGet(a, "/api/my/match"))[1].match.teams.flatMap((t) => t.yes);
	assert.deepEqual(await listed(), ["김시험", "이가상"]);
	const { link_id: linkId } = db.raw.prepare("SELECT link_id FROM member_players WHERE member_id = ?").get(b.memberId);
	assert.equal((await unlinkPlayer(db, { linkId, memberId: b.memberId }, ctx())).status, "unlinked");
	assert.deepEqual(await listed(), ["김시험"], "taken back: no longer listed");
	assert.equal((await myGet(b, "/api/my/match"))[1].why, "no_link");
	const c = await member(all, "c", "이가상", "P902");
	inJanuary(db);
	assert.deepEqual(await listed(), ["김시험"], "the new link starts without the old answer");
	await answer(c, "yes");
	assert.deepEqual(await listed(), ["김시험", "이가상"]);
	assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM rsvp WHERE league_id = ? AND week = 1").get(L).n, 3, "answers are kept by member");
});

test("member benefits: the card is filled from the session, every coupon open is logged once per 30 minutes", async () => {
	const all = await setup();
	const visits = database("migrations");
	const a = await member(all, "a", "김시험", "P901"), none = await member(all, "n", "매니저", null);
	inJanuary(all.db);
	const [status, card] = await myGet(a, "/api/my/perks");
	assert.equal(status, 200);
	assert.deepEqual([card.name, card.team], ["김시험", { name: "레드", color: "#d33" }]);
	assert.deepEqual(card.perks.map((p) => [p.id, p.open]), [["open", true], ["old", false], ["soon", false]]);
	assert.doesNotMatch(JSON.stringify(card), /P90|M_|@|code/i);
	assert.deepEqual((await myGet(none, "/api/my/perks"))[1].team, null);
	const open = (b, perkId, opts = {}) => myPost(b, "/api/my/perk", { perkId }, { ...opts, deps: { visits, ...opts.deps } });
	const rows = () => visits.raw.prepare("SELECT perk_id, player_id, chicago_date FROM perk_redemptions ORDER BY id").all().map((r) => ({ ...r }));
	const [s1, first] = await open(a, "open");
	assert.equal(s1, 200);
	assert.equal((await open(a, "open", { now: NOW + 29 * 60_000 }))[1].redeemedAt, first.redeemedAt, "the same coupon again within 30 minutes: the same open");
	await open(a, "open", { now: NOW + 31 * 60_000 });
	await open(none, "open");
	assert.deepEqual(rows(), [
		{ perk_id: "open", player_id: "P901", chicago_date: "2027-01-20" },
		{ perk_id: "open", player_id: "P901", chicago_date: "2027-01-20" },
		{ perk_id: "open", player_id: none.memberId, chicago_date: "2027-01-20" },
	], "by player id, or member id for someone who isn't a player");
	for (const id of ["old", "soon", "nope", 5]) assert.deepEqual(await open(a, id), [404, { ok: false, code: "perk" }]);
	assert.deepEqual(await myPost(a, "/api/my/perk", { perkId: "open" }, { deps: { visits: undefined } }), [503, { ok: false, code: "unavailable" }]);
	assert.equal(rows().length, 3);
});

test("the new routes are behind the same switch and sign-in as the record", async () => {
	const all = await setup();
	const a = await member(all, "a", "김시험", "P901");
	inJanuary(all.db);
	for (const path of ["/api/my/match", "/api/my/perks"]) {
		assert.equal((await myGet(a, path))[0], 200);
		assert.equal((await a.record({ path, deps: SP, e: { ...all.env, MEMBER_JOIN: "off" } }))[0], 404, `${path} switched off`);
		assert.equal((await browser(all.env).record({ path, deps: SP }))[0], 401, `${path} signed out`);
	}
	assert.equal((await answer(a, "yes", { deps: {} }))[0], 200);
	assert.equal((await a.record({ path: "/api/my/rsvp", method: "POST", body: "{}", headers: { Origin: HOST, "X-Kicks-My": "1" }, deps: SP, e: { ...all.env, MEMBER_JOIN: "off" } }))[0], 404);
	// Not active this semester any more: nothing, and no longer listed by others.
	const b = await member(all, "b", "이가상", "P902");
	inJanuary(all.db);
	assert.deepEqual((await myGet(b, "/api/my/match"))[1].match.teams[0].yes, ["김시험"]);
	const rev = all.db.raw.prepare("SELECT write_id FROM member_terms WHERE member_id = ? AND season = ?").get(a.memberId, S).write_id;
	assert.ok(await setTerms(all.db, { season: S, items: [{ memberId: a.memberId, rev, to: "inactive" }] }, ctx()));
	assert.equal(all.db.raw.prepare("SELECT status FROM member_terms WHERE member_id = ? AND season = ?").get(a.memberId, S).status, "inactive");
	for (const path of ["/api/my/match", "/api/my/perks"]) assert.equal((await myGet(a, path))[0], 403, path);
	assert.equal((await answer(a, "no"))[0], 403);
	assert.deepEqual((await myGet(b, "/api/my/match"))[1].match.teams[0].yes, []);
});

/** A POST whose body arrives only after `meanwhile` has run: what lands while a request is on its way. */
async function slowPost(b, env, path, body, meanwhile, deps = {}) {
	const stream = new ReadableStream({
		async pull(c) { await meanwhile(); c.enqueue(new TextEncoder().encode(JSON.stringify(body))); c.close(); },
	}, { highWaterMark: 0 }); // pulled only when the route reads the body
	const res = await handleMy(new Request(`${HOST}${path}`, { method: "POST", body: stream, duplex: "half",
		headers: { Cookie: b.cookies(), Origin: HOST, "X-Kicks-My": "1", "Content-Type": "application/json" } }), env, { ...SP, now: NOW, ...deps });
	return [res.status, await res.json()];
}

test("an answer on its way leaves nothing once the member is purged, made inactive or unlinked meanwhile", async () => {
	for (const change of ["purge", "inactive", "unlink"]) {
		const all = await setup(), { db } = all;
		const a = await member(all, "a", "김시험", "P901");
		inJanuary(db);
		const meanwhile = async () => {
			if (change === "purge") await db.run(purgeMember({ memberId: a.memberId, reasonCode: "request", season: S, by: H, at: AT, writeId: wid() }));
			if (change === "inactive") {
				const rev = db.raw.prepare("SELECT write_id FROM member_terms WHERE member_id = ? AND season = ?").get(a.memberId, S).write_id;
				assert.ok(await setTerms(db, { season: S, items: [{ memberId: a.memberId, rev, to: "inactive" }] }, ctx()));
			}
			if (change === "unlink") {
				const { link_id: linkId } = db.raw.prepare("SELECT link_id FROM member_players WHERE member_id = ?").get(a.memberId);
				assert.equal((await unlinkPlayer(db, { linkId, memberId: a.memberId }, ctx())).status, "unlinked");
			}
		};
		assert.deepEqual(await slowPost(a, all.env, "/api/my/rsvp", { key: (await myGet(a, "/api/my/match"))[1].key, league: L, week: 1, answer: "yes" }, meanwhile), [409, { ok: false, code: "not_yours" }], change);
		assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM rsvp").get().n, 0, `${change}: nothing written`);
	}
	// An earlier answer stays as it was when the second one is refused; a purge removes it.
	const all = await setup(), { db } = all;
	const a = await member(all, "a", "김시험", "P901");
	inJanuary(db);
	assert.equal((await answer(a, "yes"))[0], 200);
	await db.run(purgeMember({ memberId: a.memberId, reasonCode: "request", season: S, by: H, at: AT, writeId: wid() }));
	assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM rsvp").get().n, 0, "the purge trigger removes the answer");
});

test("the deadline is judged when the answer has arrived, not when it started", async () => {
	const all = await setup(), { db } = all;
	const a = await member(all, "a", "김시험", "P901");
	inJanuary(db);
	const key = await keyOf(a);
	let t = chicago("2027-01-21T23:59:59");
	const later = async () => { t = chicago("2027-01-22T00:00:01"); };
	assert.deepEqual(await slowPost(a, all.env, "/api/my/rsvp", { key, league: L, week: 1, answer: "yes" }, later, { now: () => t }), [409, { ok: false, code: "closed" }]);
	assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM rsvp").get().n, 0);
	// Arrived in time: stored with the time it arrived.
	t = chicago("2027-01-21T23:58:00");
	const sooner = async () => { t = chicago("2027-01-21T23:59:00"); };
	assert.equal((await slowPost(a, all.env, "/api/my/rsvp", { key, league: L, week: 1, answer: "yes" }, sooner, { now: () => t }))[0], 200);
	assert.equal(db.raw.prepare("SELECT answered_at FROM rsvp").get().answered_at, new Date(chicago("2027-01-21T23:59:00")).toISOString());
});

test("Chicago time: closing two days before at 23:59, across daylight saving and midnight", () => {
	assert.equal(rsvpCloses("2027-01-23"), "2027-01-21 23:59");
	assert.equal(rsvpCloses("2027-03-01"), "2027-02-27 23:59", "across the end of February");
	assert.equal(rsvpCloses("2027-01-01"), "2026-12-30 23:59", "across the new year");
	// The closing minute itself is still open; the next minute (the next day in Chicago) isn't.
	assert.equal(rsvpOpen(chicago("2027-01-21T23:59:59"), "2027-01-23"), true);
	assert.equal(rsvpOpen(chicago("2027-01-22T00:00:00"), "2027-01-23"), false);
	// Daylight saving starts 2027-03-14: CST (UTC-6) before, CDT (UTC-5) after.
	assert.equal(rsvpCloses("2027-03-16"), "2027-03-14 23:59");
	assert.equal(rsvpOpen(Date.parse("2027-03-15T04:59:59Z"), "2027-03-16"), true, "summer time: 23:59:59 CDT is still open");
	assert.equal(rsvpOpen(Date.parse("2027-03-15T05:00:00Z"), "2027-03-16"), false, "00:00 CDT");
	assert.equal(rsvpOpen(Date.parse("2027-03-14T05:59:59Z"), "2027-03-15"), true, "winter time the night before the change: 23:59:59 CST");
	assert.equal(rsvpOpen(Date.parse("2027-03-14T06:00:00Z"), "2027-03-15"), false);
	assert.equal(rsvpOpen(Date.parse("2027-07-10T04:59:00Z"), "2027-07-11"), true);
	assert.equal(chicagoClock(Date.parse("2027-03-15T02:59:00Z")), "2027-03-14 21:59");
	assert.equal(chicagoClock(Date.parse("2027-03-15T03:00:00Z")), "2027-03-14 22:00");
	assert.equal(chicagoClock(Date.parse("2027-03-14T03:59:00Z")), "2027-03-13 21:59", "winter time, the night before the change");
	assert.equal(chicagoClock(Date.parse("2027-07-10T02:59:00Z")), "2027-07-09 21:59");
	// Midnight in Chicago, not in UTC.
	assert.equal(chicagoClock(Date.parse("2027-01-21T05:59:00Z")), "2027-01-20 23:59");
	assert.equal(chicagoClock(Date.parse("2027-01-21T06:00:00Z")), "2027-01-21 00:00");
	const sched = { schedule: SP.schedule };
	assert.equal(nextWeek(S, Date.parse("2027-01-24T05:59:00Z"), sched).week, 1, "still the match day in Chicago at 23:59");
	assert.equal(nextWeek(S, Date.parse("2027-01-24T06:00:00Z"), sched).week, 2);
	assert.equal(nextWeek("FA27", NOW, sched), null, "another semester's weeks are never offered");
});

test("the list after a member leaves or is purged; a member relinked keeps their own answer", async () => {
	const all = await setup(), { db } = all;
	const a = await member(all, "a", "김시험", "P901"), b = await member(all, "b", "이가상", "P902");
	inJanuary(db);
	await answer(a, "yes");
	await answer(b, "yes");
	const coming = async () => Object.fromEntries((await myGet(a, "/api/my/match"))[1].match.teams.map((t) => [t.name, t.yes]));
	assert.deepEqual(await coming(), { 레드: ["김시험"], 블루: ["이가상"], 그린: [] });
	const rev = db.raw.prepare("SELECT write_id FROM member_terms WHERE member_id = ? AND season = ?").get(b.memberId, S).write_id;
	assert.ok(await setTerms(db, { season: S, items: [{ memberId: b.memberId, rev, to: "inactive" }] }, ctx()));
	assert.deepEqual(await coming(), { 레드: ["김시험"], 블루: [], 그린: [] }, "inactive: not listed");
	await db.run(purgeMember({ memberId: b.memberId, reasonCode: "request", season: S, by: H, at: AT, writeId: wid() }));
	assert.deepEqual(await coming(), { 레드: ["김시험"], 블루: [], 그린: [] }, "purged: not listed, nothing left");
	assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM rsvp WHERE member_id = ?").get(b.memberId).n, 0);
	// A link corrected to another player: the answer is the member's own plan, shown under the player now linked.
	const { link_id: linkId } = db.raw.prepare("SELECT link_id FROM member_players WHERE member_id = ?").get(a.memberId);
	assert.equal((await unlinkPlayer(db, { linkId, memberId: a.memberId }, ctx())).status, "unlinked");
	const { linkPlayer } = await import("../src/lib/members/join.js");
	const lastLink = Number(db.raw.prepare("SELECT coalesce(max(link_id), 0) AS n FROM member_players").get().n);
	assert.equal((await linkPlayer(db, { memberId: a.memberId, playerId: "P902", lastLink }, ctx())).status, "linked");
	assert.deepEqual(await coming(), { 레드: [], 블루: ["이가상"], 그린: [] });
});

test("coupon opens: only from the page itself; two at once log one row; the answer says whose card it was", async () => {
	const all = await setup();
	const visits = database("migrations");
	const a = await member(all, "a", "김시험", "P901");
	inJanuary(all.db);
	const post = (headers) => myPost(a, "/api/my/perk", { perkId: "open" }, { headers, deps: { visits } });
	for (const headers of [{ Origin: "https://example.test" }, { Origin: "" }, { "X-Kicks-My": "0" }, { "Sec-Fetch-Site": "cross-site" }]) {
		assert.equal((await post(headers))[0], 403, JSON.stringify(headers));
	}
	assert.equal(visits.raw.prepare("SELECT COUNT(*) AS n FROM perk_redemptions").get().n, 0);
	const [[s1, r1], [s2, r2]] = await Promise.all([post({}), post({})]);
	assert.deepEqual([s1, s2], [200, 200]);
	assert.equal(r1.redeemedAt, r2.redeemedAt);
	assert.deepEqual([r1.name, r1.team], ["김시험", { name: "레드", color: "#d33" }]);
	assert.equal(visits.raw.prepare("SELECT COUNT(*) AS n FROM perk_redemptions").get().n, 1);
});

test("preview: /my/ answers only this semester's president and vice president; nobody can ask to join", async () => {
	const all = await setup(), { db, env } = all;
	const V = "M_V000000000000000", MD = "M_D000000000000000", OLD = "M_O000000000000000";
	for (const [id, k, role, season] of [[V, "v", "V", S], [MD, "md", "MD", S], [OLD, "old", "V", "FA26"]]) {
		await db.run(createMember({ memberId: id, displayName: `Test ${k}`, email: `${k}@example.test`, season: S, by: "setup", at: AT, writeId: wid() }));
		await db.run(grantRole({ memberId: id, season, role, by: "setup", at: AT, writeId: wid() }));
	}
	const a = await member(all, "a", "김시험", "P901"); // an ordinary member, signed in while it was open
	const pv = { ...env, MEMBER_JOIN: "preview" };
	const staff = async (k) => {
		const b = browser(pv);
		await b.signIn(k, `${k}@example.test`, "example.test"); // from /my/, by the staff rules
		return b;
	};
	const [h, v, md, old, out] = [await staff("h"), await staff("v"), await staff("md"), await staff("old"), browser(pv)];
	const join = async (b, init) => {
		const res = await handleAuth(new Request(`${HOST}/api/auth/join`, { ...init, headers: { Cookie: b.cookies(), ...init?.headers } }), pv);
		return [res.status, await res.json()];
	};
	const routes = [["/api/my/record"], ["/api/my/match"], ["/api/my/perks"], ["/api/my/rsvp", "POST"], ["/api/my/perk", "POST"]];
	const post = { Origin: HOST, "X-Kicks-My": "1", "Content-Type": "application/json" };
	for (const [who, b] of [["signed out", out], ["member", a], ["MD", md], ["last semester's VP", old]]) {
		for (const [path, method = "GET"] of routes) {
			const [status, body] = await b.record({ path, method, e: pv, ...(method === "POST" ? { headers: post, body: "{}" } : {}) });
			assert.deepEqual([status, body], [404, { ok: false, code: "not_found" }], `${who} ${path}`);
		}
		assert.deepEqual(await join(b), [404, { ok: false, code: "not_found" }], `${who}: /api/auth/join as when switched off`);
	}
	for (const [b, name] of [[h, "Test h"], [v, "Test v"]]) {
		assert.deepEqual(await join(b), [200, { ok: true, state: "member", season: S, name, key: (await b.record({ e: pv }))[1].key }]);
		const [status, mine] = await b.record({ e: pv });
		assert.equal(status, 200);
		assert.deepEqual([mine.name, mine.player, mine.dues], [name, null, null]);
		assert.equal((await b.record({ path: "/api/my/match", e: pv }))[0], 200);
		// Nobody asks to join, the president included.
		assert.equal((await join(b, { method: "POST", body: JSON.stringify({ name: "x", form: "y" }), headers: { Origin: HOST, "X-Kicks-Auth": "1", "Content-Type": "application/json" } }))[0], 404);
	}
	// Only the exact word opens it.
	for (const value of ["Preview", "PREVIEW", " preview", "", undefined, "off"]) {
		assert.equal((await h.record({ e: { ...pv, MEMBER_JOIN: value } }))[0], 404, String(value));
	}
	// A sign-in from /my/ goes by the staff rules and comes back there. Whoever it refuses, for whatever reason, gets the
	// same answer: no session, no ticket, no reason, and the session that browser had is over.
	const off = "M_X000000000000000", gone = "M_G000000000000000";
	for (const [id, k] of [[off, "off"], [gone, "gone"]]) await db.run(createMember({ memberId: id, displayName: `Test ${k}`, email: `${k}@example.test`, season: S, by: "setup", at: AT, writeId: wid() }));
	db.raw.prepare("UPDATE member_terms SET status = 'inactive', changed_at = ?, changed_by = ? WHERE member_id = ?").run(AT, H, off);
	await db.run(purgeMember({ memberId: gone, reasonCode: "request", season: S, by: H, at: AT, writeId: wid() }));
	const sessions = () => db.raw.prepare("SELECT COUNT(*) AS n FROM login_sessions WHERE ended_at IS NULL").get().n;
	const live = sessions(), refused = new Set();
	for (const [k, email, hd] of [["stranger", "stranger@gmail.com"], ["other-h", "h@example.test", "example.test"], ["not-google", "md@example.test"],
		["off", "off@example.test", "example.test"], ["gone", "gone@example.test", "example.test"]]) {
		const tried = browser(pv), res = await tried.signIn(k, email, hd);
		refused.add(JSON.stringify([res.status, res.headers.get("Location"), res.headers.getSetCookie(), await res.text(), tried.cookies(), await join(tried)]));
	}
	assert.deepEqual([...refused].map((x) => JSON.parse(x)), [[303, "/my/", ["__Host-kicks-login", "__Host-kicks-session", "__Host-kicks-join"].map((c) => `${c}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`), "", "", [404, { ok: false, code: "not_found" }]]]);
	assert.equal(sessions(), live);
	const shared = await staff("md");
	assert.equal(sessions(), live + 1);
	await shared.signIn("stranger", "stranger@gmail.com");
	assert.deepEqual([shared.cookies(), sessions()], ["", live], "someone else signed in there: the last session ended");
	for (const k of ["h", "md"]) {
		const res = await browser(pv).signIn(k, `${k}@example.test`, "example.test");
		assert.deepEqual([res.status, res.headers.get("Location")], [303, "/my/"], "who it is shows on the page, not in the way back");
	}
	// Only /my/ itself; the staff sign-in is as before.
	for (const [next, to] of [["/my/x", "/staff/"], ["/my", "/staff/"], ["//evil.example/my/", "/staff/"], ["/staff/", "/staff/"], ["/admin/", "/admin/"]]) {
		const start = await handleAuth(new Request(`${HOST}/auth/login?next=${encodeURIComponent(next)}`), pv);
		assert.doesNotMatch(new URL(start.headers.get("Location")).searchParams.get("state"), /\.my$/, next);
		assert.equal(JSON.parse(Buffer.from(/=([^;]+)/.exec(start.headers.get("Set-Cookie"))[1], "base64url")).r, to);
	}
	// A state from /my/ on a staff attempt, or the other way round, is no sign-in.
	for (const [next, change] of [["/staff/", (s) => `${s}.my`], ["/my/", (s) => s.replace(/\.my$/, "")]]) {
		const start = await handleAuth(new Request(`${HOST}/auth/login?next=${next}`), pv);
		const state = change(new URL(start.headers.get("Location")).searchParams.get("state"));
		const res = await handleAuth(new Request(`${HOST}/auth/callback?code=c&state=${state}`, { headers: { Cookie: start.headers.get("Set-Cookie").split(";")[0] } }), pv,
			{ fetch: async () => { throw Error("Google must not be asked"); } });
		assert.ok(next === "/my/" ? res.status === 400 : res.headers.get("Location") === "/my/?e=bad_request", next);
	}
	// Two sign-ins at once: the older one's answer, whichever it is, is refused and leaves the newer one's cookie alone.
	for (const [first, second] of [["/staff/", "/my/"], ["/my/", "/staff/"]]) {
		const begin = async (next) => (await handleAuth(new Request(`${HOST}/auth/login?next=${next}`), pv));
		const older = new URL((await begin(first)).headers.get("Location")), newer = await begin(second);
		const res = await handleAuth(new Request(`${HOST}/auth/callback?code=c&state=${older.searchParams.get("state")}`, { headers: { Cookie: newer.headers.get("Set-Cookie").split(";")[0] } }), pv);
		assert.deepEqual([res.headers.getSetCookie(), res.headers.get("Location")], [[], first === "/my/" ? "/my/?e=bad_request" : null], `${first} then ${second}`);
	}
	// The switch turned between leaving for Google and coming back: what it says now holds.
	for (const [now, status, location, tickets] of [["off", 400, null, 0], ["on", 303, "/my/", 1]]) {
		const start = await handleAuth(new Request(`${HOST}/auth/login?next=/my/`), pv), to = new URL(start.headers.get("Location"));
		const res = await handleAuth(new Request(`${HOST}/auth/callback?code=c&state=${to.searchParams.get("state")}`, { headers: { Cookie: start.headers.get("Set-Cookie").split(";")[0] } }), { ...pv, MEMBER_JOIN: now },
			{ fetch: async () => Response.json({ id_token: "t" }), verifyIdToken: async () => ({ email_verified: true, nonce: to.searchParams.get("nonce"), sub: "sub-late", email: "late@gmail.com" }) });
		assert.deepEqual([res.status, res.headers.get("Location"), db.raw.prepare("SELECT COUNT(*) AS n FROM join_tickets").get().n], [status, location, tickets], now);
	}
	db.raw.prepare("DELETE FROM join_tickets").run();
	// The limit is the members' one: people trying the link never use up the staff's.
	const spent = { limit: async () => ({ success: false }) }, asked = async (next, e) => (await handleAuth(new Request(`${HOST}/auth/login?next=${next}`), { ...pv, ...e })).headers.get("Location");
	assert.equal(await asked("/my/", { JOIN_LIMIT: spent }), "/my/?e=rate_limited");
	assert.equal(await asked("/my/", { JOIN_LIMIT: undefined }), "/my/?e=unavailable");
	assert.match(await asked("/my/", { LOGIN_LIMIT: spent }), /^https:\/\/accounts\.google\.com\//);
	assert.match(await asked("/staff/", { JOIN_LIMIT: spent }), /^https:\/\/accounts\.google\.com\//);
	const answered = async (state, e) => (await handleAuth(new Request(`${HOST}/auth/callback?code=c&state=${state}`), { ...pv, ...e }));
	assert.equal((await answered("x.my", { JOIN_LIMIT: spent })).headers.get("Location"), "/my/?e=rate_limited");
	assert.equal((await answered("x.my", { LOGIN_LIMIT: spent })).headers.get("Location"), "/my/?e=expired");
	assert.deepEqual([(await answered("x", { LOGIN_LIMIT: spent })).status, (await answered("x", { JOIN_LIMIT: spent })).status], [429, 400]);
	assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM join_requests").get().n, 0);
	assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM join_tickets").get().n, 0);
	// The vice president's role taken back: the switched-off answer at once.
	await db.run([["UPDATE role_grants SET revoked_at = ?, revoked_by = ? WHERE member_id = ? AND role = 'V'", [AT, H, V]]]);
	assert.equal((await v.record({ e: pv }))[0], 404);
	assert.equal((await join(v))[0], 404);
});

test("preview: inactive, purged or address-removed presidents and vice presidents, wrong requests, cross-site posts, a role taken back mid-request", async () => {
	const all = await setup(), { db, env } = all;
	const visits = database("migrations");
	const pv = { ...env, MEMBER_JOIN: "preview" };
	const ids = { v: "M_V000000000000000", h2: "M_I000000000000000", v2: "M_P000000000000000", v3: "M_E000000000000000" };
	for (const [k, id] of Object.entries(ids)) {
		await db.run(createMember({ memberId: id, displayName: `Test ${k}`, email: `${k}@example.test`, season: S, by: "setup", at: AT, writeId: wid() }));
		await db.run(grantRole({ memberId: id, season: S, role: k.startsWith("h") ? "H" : "V", by: "setup", at: AT, writeId: wid() }));
	}
	db.raw.prepare("INSERT INTO member_players (member_id, player_id, linked_at, linked_by, write_id) VALUES (?, 'P901', ?, 'setup', 'w-link')").run(ids.v, AT);
	const staff = async (k) => { const b = browser(pv); await b.signIn(k, `${k}@example.test`, "example.test"); return b; };
	const [h, v, h2, v2, v3, out] = [await staff("h"), await staff("v"), await staff("h2"), await staff("v2"), await staff("v3"), browser(pv)];
	inJanuary(db);
	const opts = { deps: { visits } };
	// Each signed in as president or vice president, then: inactive, purged, address removed.
	db.raw.prepare("UPDATE member_terms SET status = 'inactive', changed_at = ?, changed_by = ? WHERE member_id = ? AND season = ?").run(AT, H, ids.h2, S);
	await db.run(purgeMember({ memberId: ids.v2, reasonCode: "request", season: S, by: H, at: AT, writeId: wid() }));
	const { removeEmail } = await import("../src/lib/members/writes.js");
	await db.run(removeEmail({ memberId: ids.v3, email: "v3@example.test", season: S, by: H, at: AT, writeId: wid() }));
	for (const [who, b] of [["inactive", h2], ["purged", v2], ["address removed", v3]]) {
		assert.deepEqual(await myGet(b, "/api/my/record", opts), [404, { ok: false, code: "not_found" }], who);
		assert.equal((await answer(b, "yes", opts))[0], 404, who);
	}
	// Anyone else: the switched-off answer whatever the request, before method, query or origin are looked at.
	for (const req of [{ path: "/api/my/rsvp" }, { path: "/api/my/record?x=1" }, { path: "/api/my/record", method: "DELETE" },
		{ path: "/api/my/perk", method: "POST", body: "{}", headers: { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" } }]) {
		assert.deepEqual(await out.record({ ...req, e: pv, deps: { ...SP, now: NOW, visits } }), [404, { ok: false, code: "not_found" }], JSON.stringify(req));
	}
	// The president from another site: refused, nothing written.
	for (const headers of [{ Origin: "https://evil.example" }, { "Sec-Fetch-Site": "cross-site" }, { "X-Kicks-My": "0" }]) {
		assert.equal((await myPost(h, "/api/my/perk", { perkId: "open" }, { headers, deps: { visits } }))[0], 403);
		assert.equal((await answer(v, "yes", { headers, deps: { visits } }))[0], 403);
	}
	assert.equal(visits.raw.prepare("SELECT COUNT(*) AS n FROM perk_redemptions").get().n, 0);
	assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM rsvp").get().n, 0);
	// The vice president answers as a member would.
	assert.deepEqual(await answer(v, "yes", opts), [200, { ok: true, answer: "yes" }]);
	// Their role taken back while a request is still arriving: nothing written.
	const late = (path, body) => handleMy(new Request(`${HOST}${path}`, { method: "POST", duplex: "half",
		headers: { Cookie: v.cookies(), Origin: HOST, "X-Kicks-My": "1", "Content-Type": "application/json" },
		body: new ReadableStream({ async pull(c) {
			db.raw.prepare("UPDATE role_grants SET revoked_at = ?, revoked_by = ? WHERE member_id = ? AND role = 'V' AND revoked_at IS NULL").run(AT, H, ids.v);
			c.enqueue(new TextEncoder().encode(JSON.stringify(body)));
			c.close();
		} }, { highWaterMark: 0 }) }), pv, { ...SP, now: NOW, visits }); // pulled only once the body is read, after the first check
	assert.equal((await late("/api/my/rsvp", { league: L, week: 1, answer: "no" })).status, 404);
	assert.equal(db.raw.prepare("SELECT answer FROM rsvp WHERE member_id = ?").get(ids.v).answer, "yes", "the earlier answer stands");
	db.raw.prepare("UPDATE role_grants SET revoked_at = NULL, revoked_by = NULL WHERE member_id = ? AND role = 'V'").run(ids.v);
	assert.equal((await late("/api/my/perk", { perkId: "open" })).status, 404);
	assert.equal(visits.raw.prepare("SELECT COUNT(*) AS n FROM perk_redemptions").get().n, 0);
});

// ---------------------------------------------------------------------------
// My KICKS 내 캐릭터 (src/lib/my-character.js): the parts a member picked, theirs to change;
// once saved, drawn on their public player page (functions/players.js).
// ---------------------------------------------------------------------------
const CH = "/api/my/character", WORN = { socks: "navy", boots: "volt", ears: "silver", number: 10, band: false },
	LOOK = { face: "02", skin: "5", hair: "wolf", dye: "ash", eye: "happy", brow: "arch", mouth: "side", glasses: "thin-1", ...WORN };
const looks = (db) => db.raw.prepare("SELECT * FROM member_characters ORDER BY member_id").all();
const keyOf = async (b, opts) => (await myGet(b, CH, opts))[1].key;
const saveLook = async (b, look, opts = {}) => myPost(b, `${CH}/save`, { key: opts.key ?? await keyOf(b), look }, opts);

test("the character: saved, changed and deleted by its own member, in no one else's My KICKS; no player link needed", async () => {
	const all = await setup(), { db } = all;
	const a = await member(all, "a", "김시험", "P901"), b = await member(all, "b", "이가상");
	inJanuary(db);
	const [status, none] = await myGet(a, CH);
	assert.deepEqual([status, Object.keys(none).sort(), none.look], [200, ["armband", "key", "linked", "look", "ok", "uniform"], null]);
	assert.deepEqual([none.linked, (await myGet(b, CH))[1].linked], [true, false], "the screen says where it will show");
	assert.match(none.key, /^[0-9a-f]{16}$/);
	assert.notEqual(none.key, await keyOf(b));
	// Every answer the page draws carries the same key: another person's never fits.
	for (const path of ["/api/my/record", "/api/my/match", "/api/my/settle"]) assert.equal((await myGet(a, path))[1].key, none.key, path);
	assert.doesNotMatch(JSON.stringify(none), new RegExp(a.memberId.slice(2)), "not the member id");
	assert.deepEqual(await saveLook(a, LOOK), [200, { ok: true }]);
	assert.deepEqual((await myGet(a, CH))[1].look, LOOK);
	assert.equal((await myGet(b, CH))[1].look, null, "no one else's");
	for (const path of ["/api/my/record", "/api/my/match", "/api/my/perks"]) assert.doesNotMatch(JSON.stringify((await myGet(b, path))[1]), /wolf|thin-1/, path);
	// Again (a resend), another look, and someone who isn't a player.
	assert.equal((await saveLook(a, LOOK))[0], 200);
	assert.equal((await saveLook(a, { ...LOOK, hair: "short" }, { now: NOW + 60_000 }))[0], 200);
	assert.equal((await saveLook(b, { ...LOOK, skin: "1" }))[0], 200);
	assert.deepEqual(looks(db).map((r) => [r.member_id, r.hair, r.skin, r.updated_at]).sort(), [[a.memberId, "short", "5", new Date(NOW + 60_000).toISOString()], [b.memberId, "wolf", "1", new Date(NOW).toISOString()]].sort());
	// Deleting: gone from the table; nothing there already is fine; the other's stays.
	for (let i = 0; i < 2; i++) assert.deepEqual(await myPost(a, `${CH}/remove`, { key: await keyOf(a) }), [200, { ok: true }]);
	assert.equal((await myGet(a, CH))[1].look, null);
	assert.deepEqual(looks(db).map((r) => r.member_id), [b.memberId]);
});

test("the character: only offered parts, only with the member's own key, only from this site", async () => {
	const all = await setup(), { db } = all;
	const a = await member(all, "a", "김시험", "P901"), b = await member(all, "b", "이가상", "P902");
	inJanuary(db);
	const key = await keyOf(a), { hair, ...less } = LOOK;
	for (const look of [null, "x", [], {}, less, { ...LOOK, hat: "red" }, { ...LOOK, hair: "mohawk" }, { ...LOOK, face: 2 }, { ...LOOK, skin: "7" }, { ...LOOK, glasses: "" }, { ...LOOK, hair: "constructor" },
		{ ...less, hat: "red" }, { ...LOOK, face: "<img src=x>" }, { ...LOOK, kit: "white" }, { ...LOOK, dye: "pink" }, { ...LOOK, mouth: "gone" }, { ...LOOK, socks: "match" }, { ...LOOK, socks: "toString" }, { ...LOOK, boots: null }, { ...LOOK, ears: ["gold"] }, { ...LOOK, number: "7" }, { ...LOOK, number: 100 },
		{ ...LOOK, number: -1 }, { ...LOOK, number: 1.5 }, { ...LOOK, number: undefined }, { ...LOOK, band: 0 }, WORN]) assert.deepEqual(await saveLook(a, look, { key }), [400, { ok: false, code: "bad_request" }], JSON.stringify(look));
	for (const body of ["", "[]", "{", JSON.stringify({ look: LOOK }), JSON.stringify({ key: 1, look: LOOK }), JSON.stringify({ key, look: LOOK, pad: "x".repeat(1000) })]) assert.equal((await myPost(a, `${CH}/save`, body))[0], 400, body.slice(0, 30));
	assert.equal((await myPost(a, `${CH}/remove`, {}))[0], 400);
	// Another member's key: a screen drawn before someone else signed in there.
	assert.equal((await saveLook(b, LOOK))[0], 200);
	assert.deepEqual(await saveLook(b, { ...LOOK, hair: "short" }, { key }), [409, { ok: false, code: "changed" }]);
	assert.deepEqual(await myPost(b, `${CH}/remove`, { key }), [409, { ok: false, code: "changed" }]);
	for (const headers of [{ Origin: "https://evil.example" }, { "Sec-Fetch-Site": "cross-site" }, { "X-Kicks-My": "0" }]) {
		assert.equal((await saveLook(a, LOOK, { key, headers }))[0], 403);
		assert.equal((await myPost(b, `${CH}/remove`, { key: await keyOf(b) }, { headers }))[0], 403);
	}
	assert.deepEqual(looks(db).map((r) => [r.member_id, r.hair]), [[b.memberId, "wolf"]]);
	// The switch, the sign-in, the method and the address.
	assert.equal((await myGet(browser(all.env), CH))[0], 401);
	for (const path of [CH, `${CH}/save`, `${CH}/remove`]) assert.equal((await a.record({ path, deps: SP, e: { ...all.env, MEMBER_JOIN: "off" } }))[0], 404, path);
	assert.equal((await myGet(a, `${CH}/save`))[0], 405);
	assert.equal((await myPost(a, CH, { key, look: LOOK }))[0], 405);
	assert.equal((await myGet(a, `${CH}?member=${b.memberId}`))[0], 400);
	assert.equal((await myGet(a, `${CH}/${b.memberId}`))[0], 404);
	// A part taken off the list later: its place is taken by the first look's.
	db.raw.prepare("UPDATE member_characters SET hair = 'gone', dye = 'gone', mouth = 'gone', glasses = 'gone-too', boots = 'gone', socks = 'gone' WHERE member_id = ?").run(b.memberId);
	assert.deepEqual((await myGet(b, CH))[1].look, { ...LOOK, hair: "dandy", dye: "black", mouth: "smile", glasses: "none", boots: "black", socks: "white" });
	// No number, and 0, are kept apart; the table refuses what the server would never send.
	for (const number of [null, 0, 99]) { assert.equal((await saveLook(b, { ...LOOK, number }))[0], 200); assert.equal((await myGet(b, CH))[1].look.number, number); }
	for (const set of ["number = 100", "number = -1", "band = 2", "kit = 'A B'", "dye = 'A'", "mouth = ''", "boots = ''"]) assert.throws(() => db.raw.exec(`UPDATE member_characters SET ${set}`), /CHECK/, set);
});

test("the armband: only the captain of a team in the current league, or a member with an original; it goes when that ends", async () => {
	const all = await setup(), { db, env } = all;
	const a = await member(all, "a", "김시험", "P901"), b = await member(all, "b", "이가상", "P902"), c = await member(all, "c", "박연습");
	inJanuary(db);
	const info = (captain, team = "T1", league = L) => ({ [league]: { [team]: { captain } } }), given = (teamInfo) => ({ ...SP, leagues: [...LEAGUES, SP.leagues[0]], now: NOW, teamInfo }); // oldest first, as in leagues.json
	const read = async (who, teamInfo) => (await who.record({ path: CH, deps: given(teamInfo) }))[1];
	const save = async (who, teamInfo, look) => who.record({ path: `${CH}/save`, deps: given(teamInfo), method: "POST", body: JSON.stringify({ key: await keyOf(who), look }), headers: { Origin: HOST, "X-Kicks-My": "1", "Content-Type": "application/json" } });
	const mine = info("김시험"), on = { ...LOOK, band: true };
	assert.deepEqual([(await read(a, mine)).armband, (await read(b, mine)).armband, (await read(c, mine)).armband], [true, false, false]);
	assert.deepEqual(await save(a, mine, on), [200, { ok: true }]);
	assert.equal((await read(a, mine)).look.band, true);
	// Not the captain, not a player, last league's captain, another team's, no captain written: refused, and nothing is written.
	for (const [who, teamInfo] of [[b, mine], [c, mine], [b, info("이가상", "T2", "ZZ99-L1")], [b, info("이가상", "T1")], [b, {}], [b, { [L]: { T2: {} } }]]) assert.deepEqual(await save(who, teamInfo, on), [409, { ok: false, code: "not_yours" }]);
	assert.deepEqual(looks(db).map((r) => r.member_id), [a.memberId]);
	// A captain no more: off in what they read, though the row still has it; and never saved again.
	const later = await read(a, info("이가상", "T2"));
	assert.deepEqual([later.armband, later.look], [false, LOOK]);
	assert.equal(looks(db)[0].band, 1);
	assert.equal((await save(a, info("이가상", "T2"), on))[0], 409);
	assert.equal((await save(a, info("이가상", "T2"), LOOK))[0], 200);
	assert.equal(looks(db)[0].band, 0);
	// With an original: on the picked parts too.
	giveOriginal(db, b.memberId);
	assert.equal((await read(b, mine)).armband, true);
	assert.deepEqual(await save(b, mine, on), [200, { ok: true }]);
	assert.equal((await read(b, mine)).look.band, true);
	// The player link taken away, or moved to someone else, while the save is on its way: refused, and what was saved stays.
	const saved = JSON.stringify(looks(db)), sent = async (look, meanwhile) => slowPost(a, env, `${CH}/save`, { key: await keyOf(a), look }, meanwhile, given(mine));
	const { link_id: linkId } = db.raw.prepare("SELECT link_id FROM member_players WHERE member_id = ? AND unlinked_at IS NULL").get(a.memberId);
	assert.deepEqual(await sent({ ...on, hair: "short" }, async () => assert.equal((await unlinkPlayer(db, { linkId, memberId: a.memberId }, ctx())).status, "unlinked")), [409, { ok: false, code: "not_yours" }]);
	assert.equal(JSON.stringify(looks(db)), saved);
	const link = (playerId) => db.raw.prepare("INSERT INTO member_players (member_id, player_id, linked_at, linked_by, write_id) VALUES (?, ?, ?, ?, ?)").run(a.memberId, playerId, AT, H, wid());
	link("P901");
	assert.deepEqual(await sent({ ...on, hair: "short" }, async () => { db.raw.exec("UPDATE member_players SET unlinked_at = linked_at, unlinked_by = linked_by WHERE player_id = 'P901' AND unlinked_at IS NULL"); link("P903"); }), [409, { ok: false, code: "not_yours" }]);
	assert.equal(JSON.stringify(looks(db)), saved);
	assert.deepEqual(await sent(LOOK, async () => {}), [200, { ok: true }], "without it, a look is anyone's to save");
	// The newest league with players in it is the current one; a league only drawn up on paper isn't.
	const team = { current_team_id: "T1" }, data = (extra) => ({ leagues: [{ id: "A" }, { id: "B" }, { id: "C" }], teamInfo: { A: { T1: { captain: "가" } }, B: { T1: { captain: "나" } }, C: { T1: { captain: "가" } } },
		profiles: [{ player_id: "1", name: "가", leagues: [{ league: "A", ...team }, ...extra] }, { player_id: "2", name: "나", leagues: [{ league: "A", ...team }] }] });
	assert.deepEqual([isCaptain(data([]), "1"), isCaptain(data([]), "2"), isCaptain(data([]), null), isCaptain(data([]), "9")], [true, false, false, false]);
	assert.equal(isCaptain(data([{ league: "B", ...team }]), "1"), false, "the next league's teams are in, with someone else");
	assert.equal(isCaptain({ ...data([]), leagues: [], profiles: [] }, "1"), false);
});

test("the character: nothing written once the member is purged, inactive or without the preview role; a purge removes it", async () => {
	for (const change of ["purge", "inactive"]) {
		const all = await setup(), { db } = all, a = await member(all, "a", "김시험", "P901");
		inJanuary(db);
		const key = await keyOf(a);
		const meanwhile = async () => {
			if (change === "purge") await db.run(purgeMember({ memberId: a.memberId, reasonCode: "request", season: S, by: H, at: AT, writeId: wid() }));
			else db.raw.prepare("UPDATE member_terms SET status = 'inactive', changed_at = ?, changed_by = ? WHERE member_id = ? AND season = ?").run(AT, H, a.memberId, S);
		};
		assert.deepEqual(await slowPost(a, all.env, `${CH}/save`, { key, look: LOOK }, meanwhile), [409, { ok: false, code: "not_yours" }], change);
		assert.equal(looks(db).length, 0, change);
	}
	const all = await setup(), { db, env } = all, a = await member(all, "a", "김시험", "P901");
	inJanuary(db);
	assert.equal((await saveLook(a, LOOK))[0], 200);
	await db.run(purgeMember({ memberId: a.memberId, reasonCode: "request", season: S, by: H, at: AT, writeId: wid() }));
	assert.equal(looks(db).length, 0, "the purge trigger removes it");
	// Preview: the president may; an ordinary member gets the switched-off answer; a role taken back mid-request writes nothing.
	const pv = { ...env, MEMBER_JOIN: "preview" }, h = browser(pv), b = await member(all, "b", "이가상", "P902");
	await h.signIn("h", "h@example.test", "example.test");
	inJanuary(db);
	const preview = (who, path, init = {}) => who.record({ path, e: pv, deps: { ...SP, now: NOW }, ...init });
	const post = (body) => ({ method: "POST", body: JSON.stringify(body), headers: { Origin: HOST, "X-Kicks-My": "1", "Content-Type": "application/json" } });
	const [, { key }] = await preview(h, CH);
	assert.equal((await preview(h, `${CH}/save`, post({ key, look: LOOK })))[0], 200);
	for (const [path, init] of [[CH], [`${CH}/save`, post({ key: await keyOf(b), look: LOOK })], [`${CH}/remove`, post({ key })]]) assert.deepEqual(await preview(b, path, init), [404, { ok: false, code: "not_found" }], path);
	const { saveCharacter } = await import("../src/lib/my-character.js"), { previewGuard } = await import("../src/lib/my-settle.js");
	const again = () => saveCharacter({ db, season: S, me: { member_id: H }, key, body: { key, look: { ...LOOK, hair: "short" } }, now: NOW, guard: previewGuard(["H", "V"]) });
	db.raw.prepare("UPDATE role_grants SET revoked_at = ?, revoked_by = 'setup' WHERE member_id = ?").run(AT, H);
	assert.deepEqual(await again(), { status: "not_yours" }, "checked in the same statement");
	assert.deepEqual(looks(db).map((r) => [r.member_id, r.hair]), [[H, "wolf"]]);
});

// A hand-drawn original (member_originals): put in by hand for one member, who alone sees and wears it.
const originals = (db) => db.raw.prepare("SELECT member_id, drawing, shown, socks, boots, number, band FROM member_originals ORDER BY member_id").all().map((r) => Object.values(r));
const giveOriginal = (db, id, drawing = "1") => db.raw.prepare("INSERT INTO member_originals (member_id, drawing, updated_at) VALUES (?, ?, ?)").run(id, drawing, AT);
const saveWorn = async (b, original, opts = {}) => myPost(b, `${CH}/save`, { key: opts.key ?? await keyOf(b), original }, opts);

test("the original: only its own member sees, wears and shows it; the picked parts stay", async () => {
	const all = await setup(), { db } = all;
	const a = await member(all, "a", "김시험", "P901"), b = await member(all, "b", "이가상", "P902");
	inJanuary(db);
	assert.equal((await saveLook(a, LOOK))[0], 200);
	assert.equal((await saveLook(b, LOOK))[0], 200);
	giveOriginal(db, a.memberId);
	// As put in: shown, as it is drawn. The parts are still there.
	const [, first] = await myGet(a, CH), { uniform } = first, red = { socks: "burgundy", boots: "pink", ears: "gold", number: null, band: false }, blue = { ...red, socks: "blue", number: 23, band: true };
	assert.deepEqual([first.look, first.armband, first.original], [LOOK, true, { drawing: "1", shown: true, socks: "white", boots: "lines", ears: "silver", number: 7, band: true }]);
	assert.deepEqual(await saveWorn(a, red), [200, { ok: true }]);
	assert.deepEqual((await myGet(a, CH))[1].original, { drawing: "1", shown: true, ...red });
	// The parts saved: they are shown, what was worn stays; and back again. Whichever was saved last.
	assert.equal((await saveLook(a, { ...LOOK, hair: "short" }))[0], 200);
	assert.deepEqual((await myGet(a, CH))[1], { ok: true, key: first.key, linked: true, uniform, look: { ...LOOK, hair: "short" }, armband: true, original: { drawing: "1", shown: false, ...red } });
	assert.equal((await saveWorn(a, blue))[0], 200);
	assert.deepEqual((await myGet(a, CH))[1].look, { ...LOOK, hair: "short" }, "the parts stay");
	// Deleting the parts leaves the original, shown.
	assert.equal((await saveLook(a, LOOK))[0], 200);
	assert.equal((await myPost(a, `${CH}/remove`, { key: first.key }))[0], 200);
	assert.deepEqual((await myGet(a, CH))[1], { ok: true, key: first.key, linked: true, uniform, look: null, armband: true, original: { drawing: "1", shown: true, ...blue } });
	// Someone without one: not in their answer, never saved, and nothing of theirs or the first member's changes.
	assert.deepEqual(Object.keys((await myGet(b, CH))[1]).sort(), ["armband", "key", "linked", "look", "ok", "uniform"]);
	assert.deepEqual(await saveWorn(b, blue), [409, { ok: false, code: "not_yours" }]);
	assert.deepEqual(await saveWorn(b, red, { key: first.key }), [409, { ok: false, code: "changed" }]);
	assert.equal((await myPost(b, `${CH}/remove`, { key: await keyOf(b) }))[0], 200);
	assert.deepEqual(originals(db), [[a.memberId, "1", 1, "blue", "pink", 23, 1]]);
	for (const path of [CH, "/api/my/record", "/api/my/match"]) assert.doesNotMatch(JSON.stringify((await myGet(b, path))[1]), /original|"drawing"/, path);
	// A row for a drawing this site has no pictures of: as if there were none. Socks taken off the list: the first ones.
	db.raw.prepare("UPDATE member_originals SET socks = 'gone'").run();
	assert.equal((await myGet(a, CH))[1].original.socks, "white");
	db.raw.prepare("UPDATE member_originals SET drawing = 'gone'").run();
	assert.deepEqual((await myGet(a, CH))[1], { ok: true, key: first.key, linked: true, uniform, look: null, armband: true });
});

test("the original: only offered clothes, never a uniform, one thing at a time, and never for someone no longer active or in the preview", async () => {
	const all = await setup(), { db, env } = all, a = await member(all, "a", "김시험", "P901");
	inJanuary(db);
	giveOriginal(db, a.memberId);
	const key = await keyOf(a), ok = { ...WORN };
	for (const x of [null, "blue", [], {}, { socks: "blue" }, { band: true }, { ...ok, kit: "blue" }, { ...ok, socks: "BLUE" }, { ...ok, socks: "constructor" }, { ...ok, band: 1 }, { ...ok, socks: ["blue"] }, { ...ok, number: 100 }, LOOK,
		{ ...ok, drawing: "1" }, { ...ok, shown: true }]) assert.deepEqual(await saveWorn(a, x, { key }), [400, { ok: false, code: "bad_request" }], JSON.stringify(x));
	for (const body of [{ key, original: ok, look: LOOK }, { key, original: undefined }, { original: ok }]) assert.equal((await myPost(a, `${CH}/save`, body))[0], 400);
	assert.equal((await saveWorn(a, ok, { key, headers: { Origin: "https://evil.example" } }))[0], 403);
	assert.deepEqual(originals(db), [[a.memberId, "1", 1, "match", "lines", 7, 1]]);
	const meanwhile = async () => { db.raw.prepare("UPDATE member_terms SET status = 'inactive', changed_at = ?, changed_by = ? WHERE member_id = ? AND season = ?").run(AT, H, a.memberId, S); };
	assert.deepEqual(await slowPost(a, all.env, `${CH}/save`, { key, original: ok }, meanwhile), [409, { ok: false, code: "not_yours" }]);
	assert.deepEqual(originals(db), [[a.memberId, "1", 1, "match", "lines", 7, 1]]);
	await db.run(purgeMember({ memberId: a.memberId, reasonCode: "request", season: S, by: H, at: AT, writeId: wid() }));
	assert.deepEqual(originals(db), [], "the purge trigger removes it");
	// Preview: a role taken back is checked in the same statement, for both kinds of save.
	giveOriginal(db, H);
	const { saveCharacter } = await import("../src/lib/my-character.js"), { previewGuard } = await import("../src/lib/my-settle.js");
	const save = (body) => saveCharacter({ db, season: S, me: { member_id: H }, key, body: { key, ...body }, now: NOW, guard: previewGuard(["H", "V"]) });
	assert.deepEqual(await save({ original: ok }), { status: "ok" });
	db.raw.prepare("UPDATE role_grants SET revoked_at = ?, revoked_by = 'setup' WHERE member_id = ?").run(AT, H);
	for (const body of [{ original: { ...ok, socks: "white" } }, { look: LOOK }]) assert.deepEqual(await save(body), { status: "not_yours" });
	assert.deepEqual([originals(db), looks(db)], [[[H, "1", 1, "navy", "volt", 10, 0]], []]);
	assert.ok(env);
});

// The manager (member_managers): for whoever holds a role this semester, beside the player's character.
const MGR = { face: "round", hair: "ponytail", eye: "cat", brow: "soft", mouth: "big", headband: "hearts", shirt: "burgundy", skin: "5", dye: "burgundy", iris: "light-brown", blush: "strong", glasses: "gold", ears: "pearl", prop: "bottle" };
const saveManager = async (b, manager, opts = {}) => myPost(b, `${CH}/save`, { key: opts.key ?? await keyOf(b), manager }, opts);
const managersIn = (db) => db.raw.prepare("SELECT member_id, hair, shown FROM member_managers ORDER BY member_id").all().map((r) => Object.values(r));
const giveRole = (db, id, role = "PR") => db.raw.prepare("INSERT INTO role_grants (member_id, role, season, granted_at, granted_by, write_id) VALUES (?, ?, ?, ?, ?, ?)").run(id, role, S, AT, H, wid());
const noRole = (db, id) => db.raw.prepare("UPDATE role_grants SET revoked_at = ?, revoked_by = ? WHERE member_id = ? AND revoked_at IS NULL").run(AT, H, id);

test("the manager: offered to this semester's staff, kept by who has one, and the others stay as they were", async () => {
	const all = await setup(), { db } = all;
	const a = await member(all, "a", "김시험", "P901"), b = await member(all, "b", "이가상", "P902");
	inJanuary(db);
	const manager = async (who = a) => (await myGet(who, CH))[1].manager, parts = () => JSON.stringify(looks(db)), own = () => JSON.stringify(originals(db));
	// Not on the staff: nothing about it in the answer, and a save is refused, also with everyone else's parts saved before.
	assert.equal((await saveLook(a, LOOK))[0], 200);
	assert.equal(await manager(), undefined);
	assert.deepEqual(await saveManager(a, MGR), [409, { ok: false, code: "not_yours" }]);
	// Any role of this semester does.
	giveRole(db, a.memberId);
	assert.deepEqual(await manager(), { look: null, shown: false });
	const before = parts();
	assert.deepEqual(await saveManager(a, MGR), [200, { ok: true }]);
	assert.deepEqual(await manager(), { look: MGR, shown: true });
	assert.equal(parts(), before, "the player's character isn't touched");
	assert.deepEqual((await myGet(a, CH))[1].look, LOOK);
	// Whichever was saved last is the one shown; nothing else of either changes.
	assert.equal((await saveLook(a, { ...LOOK, hair: "short" }, { now: NOW + 1000 }))[0], 200);
	assert.deepEqual(await manager(), { look: MGR, shown: false });
	assert.equal((await saveManager(a, { ...MGR, hair: "bun" }, { now: NOW + 2000 }))[0], 200);
	assert.deepEqual([await manager(), (await myGet(a, CH))[1].look.hair], [{ look: { ...MGR, hair: "bun" }, shown: true }, "short"]);
	// A parts save that is refused (the armband on someone who is no captain) leaves the manager shown, also at the very time the parts were last saved.
	for (const now of [NOW + 3000, NOW + 1000]) assert.equal((await saveLook(a, { ...LOOK, band: true }, { now }))[0], 409);
	assert.equal((await manager()).shown, true);
	// Deleting one leaves the other, shown.
	const key = await keyOf(a);
	assert.equal((await myPost(a, `${CH}/remove`, { key }))[0], 200);
	assert.deepEqual([(await myGet(a, CH))[1].look, (await manager()).shown], [null, true]);
	assert.equal((await saveLook(a, LOOK, { now: NOW + 4000 }))[0], 200);
	assert.equal((await manager()).shown, false);
	assert.equal((await myPost(a, `${CH}/remove`, { key }))[0], 200);
	assert.equal((await manager()).shown, true, "the parts gone: the manager again");
	// With an original too: three, each kept; the original is the one shown once the parts are deleted.
	giveOriginal(db, a.memberId);
	assert.equal((await manager()).shown, true);
	assert.equal((await saveWorn(a, { ...WORN }, { now: NOW + 5000 }))[0], 200);
	assert.deepEqual([(await manager()).shown, (await myGet(a, CH))[1].original.shown], [false, true]);
	const drawn = own();
	assert.equal((await saveManager(a, MGR, { now: NOW + 6000 }))[0], 200);
	assert.equal(own(), drawn, "nor is the original");
	assert.equal((await saveLook(a, LOOK, { now: NOW + 7000 }))[0], 200);
	assert.equal((await myPost(a, `${CH}/remove`, { key }))[0], 200);
	assert.deepEqual([(await manager()).shown, (await myGet(a, CH))[1].original.shown], [false, true]);
	// The parts deleted while the manager is shown: it stays, and the original is what comes after it.
	assert.equal((await saveLook(a, LOOK, { now: NOW + 7100 }))[0], 200);
	assert.equal((await saveManager(a, MGR, { now: NOW + 7200 }))[0], 200);
	assert.equal((await myPost(a, `${CH}/remove`, { key }))[0], 200);
	assert.deepEqual([(await manager()).shown, (await myGet(a, CH))[1].original.shown], [true, true]);
	// Off the staff: theirs stays and can still be changed; once deleted, a new one needs a role.
	noRole(db, a.memberId);
	assert.equal((await saveManager(a, { ...MGR, shirt: "white" }, { now: NOW + 8000 }))[0], 200);
	assert.deepEqual(await manager(), { look: { ...MGR, shirt: "white" }, shown: true });
	for (let i = 0; i < 2; i++) assert.equal((await myPost(a, `${CH}/remove`, { key, manager: true }))[0], 200);
	assert.deepEqual([await manager(), managersIn(db), (await myGet(a, CH))[1].original.shown], [undefined, [], true]);
	assert.equal((await saveManager(a, MGR))[0], 409);
	// Another semester's role is none of this one's.
	db.raw.prepare("INSERT INTO role_grants (member_id, role, season, granted_at, granted_by, write_id) VALUES (?, 'PR', 'FA26', ?, ?, ?)").run(b.memberId, AT, H, wid());
	assert.equal(await manager(b), undefined);
	assert.equal((await saveManager(b, MGR))[0], 409);
	assert.deepEqual(managersIn(db), []);
});

test("the manager: only offered parts, one thing at a time, and never for someone no longer active or taken off the staff meanwhile", async () => {
	const all = await setup(), { db } = all, a = await member(all, "a", "김시험", "P901"), b = await member(all, "b", "이가상", "P902");
	inJanuary(db);
	for (const who of [a, b]) giveRole(db, who.memberId, "CL");
	const key = await keyOf(a), { headband, ...less } = MGR;
	for (const x of [null, "x", [], {}, less, LOOK, true, { ...MGR, hat: "red" }, { ...MGR, hair: "wolf" }, { ...MGR, hair: "constructor" }, { ...MGR, headband: "burgundy" }, { ...MGR, headband: 4 }, { ...MGR, shirt: ["blue"] }, { ...MGR, skin: 5 }, { ...MGR, skin: "7" }, { ...MGR, dye: "purple" }, { ...MGR, prop: "muffler" }, { ...MGR, headband: "pin-silver" }, { ...MGR, glasses: "thin-1" }, Object.fromEntries(Object.entries(MGR).slice(0, 7)), { ...MGR, number: 7 }, { ...MGR, band: true }, { ...MGR, shown: true }, { ...MGR, kit: "white" }])
		assert.deepEqual(await saveManager(a, x, { key }), [400, { ok: false, code: "bad_request" }], JSON.stringify(x));
	for (const body of [{ key, manager: MGR, look: LOOK }, { key, manager: MGR, original: WORN }, { manager: MGR }]) assert.equal((await myPost(a, `${CH}/save`, body))[0], 400);
	for (const manager of [false, 1, "true", MGR, null]) assert.equal((await myPost(a, `${CH}/remove`, { key, manager }))[0], 400);
	assert.equal((await saveManager(b, MGR))[0], 200);
	assert.deepEqual(await saveManager(b, { ...MGR, hair: "bun" }, { key }), [409, { ok: false, code: "changed" }]);
	assert.deepEqual(await myPost(b, `${CH}/remove`, { key, manager: true }), [409, { ok: false, code: "changed" }]);
	assert.equal((await saveManager(a, MGR, { key, headers: { Origin: "https://evil.example" } }))[0], 403);
	// The role is taken back, or the term ended, while the save is on its way: asked in the same statement.
	assert.deepEqual(await slowPost(a, all.env, `${CH}/save`, { key, manager: MGR }, async () => noRole(db, a.memberId)), [409, { ok: false, code: "not_yours" }]);
	const over = async () => { db.raw.prepare("UPDATE member_terms SET status = 'inactive', changed_at = ?, changed_by = ? WHERE member_id = ? AND season = ?").run(AT, H, b.memberId, S); };
	assert.deepEqual(await slowPost(b, all.env, `${CH}/save`, { key: await keyOf(b), manager: { ...MGR, hair: "bun" } }, over), [409, { ok: false, code: "not_yours" }]);
	assert.deepEqual(managersIn(db), [[b.memberId, "ponytail", 1]]);
	for (const set of ["shown = 2", "hair = 'A'", "headband = ''", "shirt = 'x y'", "skin = ''", "dye = ''", "iris = 'A'", "blush = ''", "glasses = 'x y'", "ears = ''", "prop = 'aaaaaaaaaaaaaaaaa'"]) assert.throws(() => db.raw.exec(`UPDATE member_managers SET ${set}`), /CHECK/, set);
	await db.run(purgeMember({ memberId: b.memberId, reasonCode: "request", season: S, by: H, at: AT, writeId: wid() }));
	assert.deepEqual(managersIn(db), [], "the purge trigger removes it");
});

test("the public answer: a manager while it is the one shown, never in the Hall of Fame", async () => {
	const all = await setup(), { db, env } = all;
	const a = await member(all, "a", "김시험", "P901"), c = await member(all, "c", "박연습");
	inJanuary(db);
	for (const who of [a, c]) giveRole(db, who.memberId, "MM");
	const A = SP.profiles.find((p) => p.player_id === "P901").id, hall = (e = env) => publicly(e, {}, {}, builtPage(), "/hall-of-fame/");
	for (const who of [a, c]) assert.equal((await saveManager(who, MGR))[0], 200);
	const first = await publicly(env);
	assert.deepEqual(first.characters, { [A]: MGR }, "only of someone linked to a player");
	assert.ok(isCharacter(first.characters[A]));
	assert.doesNotMatch(first.text, /P90\d|M_|@|202\d-|shown|member|role/i);
	assert.deepEqual((await hall()).characters, {}, "its poses are the player's");
	assert.equal((await saveLook(a, LOOK, { now: NOW + 1000 }))[0], 200);
	for (const read of [publicly, hall]) assert.deepEqual((await read(env)).characters, { [A]: LOOK });
	assert.equal((await saveManager(a, MGR, { now: NOW + 2000 }))[0], 200);
	assert.deepEqual([(await publicly(env)).characters, (await hall()).characters], [{ [A]: MGR }, { [A]: LOOK }]);
	giveOriginal(db, a.memberId);
	assert.deepEqual([(await publicly(env)).characters[A], (await hall()).characters[A].drawing], [MGR, "1"]);
	// A code no longer offered: the first manager's, never the stored text. It stays when the role ends.
	db.raw.prepare("UPDATE member_managers SET hair = 'gone', shirt = 'gone'").run();
	noRole(db, a.memberId);
	assert.deepEqual((await publicly(env)).characters, { [A]: { ...MGR, hair: "see-through", shirt: "black" } });
	const { headband, ...less } = MGR;
	for (const x of [less, { ...MGR, extra: 1 }, { ...MGR, drawing: "1" }, { ...LOOK, headband: "none" }, { headband: "none" }, { ...MGR, face: "01" }]) assert.equal(isCharacter(x), false, JSON.stringify(x));
});

// The managers' row on /players/ (functions/players.js): who holds a PR, Club or Match role, and the character they saved last.
async function managersOn(env, deps = {}, path = "/players/") {
	const html = `<section data-managers="${S}" hidden></section><section data-managers="FA99" hidden></section>`;
	const res = await handlePlayers(new Request(`${HOST}${path}`), { ...env, ASSETS: { fetch: async () => new Response(html, { headers: { "Content-Type": "text/html" } }) } }, { ...SP, leagues: [...LEAGUES, SP.leagues[0]], teamInfo: {}, ...deps });
	const page = await res.text(), found = [...page.matchAll(/ data-people="([^"]*)"/g)].map((m) => m[1].replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n)));
	assert.equal(page.replace(/ data-people="[^"]*"/g, ""), html, "nothing else of the page is touched");
	return { text: found.join(), people: found.length ? JSON.parse(found[0]) : null, rows: found.length };
}

test("the managers' row: this semester's PR, Club and Match managers, their name, role and character, and nothing else", async () => {
	const all = await setup(), { db, env } = all;
	const a = await member(all, "a", "나시험"), b = await member(all, "b", "가<b>\"상"), c = await member(all, "c", "박연습", "P901"), d = await member(all, "d", "회계만");
	inJanuary(db);
	const before = await managersOn(env);
	assert.ok(!(before.people ?? []).some((p) => ["나시험", "박연습", "회계만"].includes(p.name)), "nobody without such a role");
	db.raw.prepare("UPDATE role_grants SET revoked_at = ?, revoked_by = ? WHERE role IN ('PR', 'CL', 'MM') AND revoked_at IS NULL").run(AT, H);
	assert.deepEqual(await managersOn(env), { text: "", people: null, rows: 0 }, "nobody: the row stays as built, hidden");
	giveRole(db, d.memberId, "TR");
	giveRole(db, a.memberId, "PR"); giveRole(db, b.memberId, "PR");
	giveRole(db, c.memberId, "MM"); giveRole(db, c.memberId, "CL");
	assert.deepEqual((await managersOn(env)).people, [{ name: "가<b>\"상", roles: ["PR"] }, { name: "나시험", roles: ["PR"] }, { name: "박연습", roles: ["Club", "Match"] }], "by role, then name; two roles, one card");
	assert.deepEqual([(await myGet(a, CH))[1].listed, (await myGet(d, CH))[1].listed], [true, undefined], "the save screen knows who is on it");
	// Their character: the one saved last, whichever kind; no player link needed.
	assert.equal((await saveManager(a, MGR))[0], 200);
	assert.equal((await saveLook(c, LOOK))[0], 200);
	const first = await managersOn(env), one = (r, name) => r.people.find((p) => p.name === name);
	assert.deepEqual(one(first, "나시험"), { name: "나시험", roles: ["PR"], look: MGR, kit: "white", vest: null });
	assert.deepEqual([one(first, "박연습").look, Object.keys(one(first, "박연습")).sort()], [LOOK, ["kit", "look", "name", "roles", "vest"]]);
	assert.doesNotMatch(first.text, /M_|P90|@|example|202\d-|회계|member|email/i);
	for (const who of [a, b, c, d]) assert.ok(!first.text.includes(who.memberId.slice(2)));
	assert.equal((await saveLook(a, LOOK, { now: NOW + 1000 }))[0], 200);
	assert.deepEqual(one(await managersOn(env), "나시험").look, LOOK);
	// An armband once saved is only a captain's; a code no longer offered is never sent.
	db.raw.prepare("UPDATE member_characters SET band = 1, hair = 'gone' WHERE member_id = ?").run(a.memberId);
	assert.deepEqual(one(await managersOn(env), "나시험").look, { ...LOOK, hair: "dandy" });
	giveOriginal(db, c.memberId);
	assert.equal(one(await managersOn(env), "박연습").look.drawing, "1");
	// Only on the list itself; and when it can't be read, or not soon enough, the row stays hidden.
	for (const path of ["/players/x/", "/hall-of-fame/"]) assert.equal((await managersOn(env, {}, path)).rows, 0, path);
	const never = { prepare: () => ({ bind() { return this; } }), batch: () => new Promise(() => {}) };
	for (const [e, deps] of [[{}], [{ MEMBERS_DB: { prepare() { throw Error("down"); } } }], [{ MEMBERS_DB: never }, { wait: 20 }]]) assert.equal((await managersOn(e, deps)).rows, 0);
	// A semester from before the roles were kept: who is on its list, with the role written there; their character only when the name is one manager's.
	const before26 = (...names) => managersOn(env, { past: names.map((name) => ({ season: "FA99", name, role: "Event" })) });
	const old = await before26("나시험", "모르는이", "회계만"), theirs = JSON.parse(old.text.slice(old.text.indexOf("],[") + 2));
	assert.deepEqual([old.rows, theirs], [2, [{ name: "나시험", roles: ["Event"], look: one(await managersOn(env), "나시험").look, kit: "white", vest: null }, { name: "모르는이", roles: ["Event"] }, { name: "회계만", roles: ["Event"] }]]);
	assert.deepEqual(old.people, (await managersOn(env)).people, "the other semester as it was");
	const twin = await member(all, "e", "나시험"); giveRole(db, twin.memberId, "PR");
	assert.match((await before26("나시험")).text, /\],\[\{"name":"나시험","roles":\["Event"\]\}\]$/, "two by that name: nobody's character");
	noRole(db, twin.memberId);
	// Gone at once with the role, the semester or the person.
	noRole(db, b.memberId);
	db.raw.prepare("UPDATE member_terms SET status = 'inactive', changed_at = ?, changed_by = ? WHERE member_id = ? AND season = ?").run(AT, H, a.memberId, S);
	assert.deepEqual((await managersOn(env)).people.map((p) => p.name), ["박연습"]);
	await db.run(purgeMember({ memberId: c.memberId, reasonCode: "request", season: S, by: H, at: AT, writeId: wid() }));
	assert.equal((await managersOn(env)).rows, 0);
});

test("past-managers.json: each one is on the About page's board, once, in a semester without roles of its own", () => {
	const load = (f) => JSON.parse(readFileSync(new URL(`../src/data/${f}.json`, import.meta.url), "utf8")), board = load("board"), past = load("past-managers");
	assert.equal(PAST.length, Object.values(past).flat().length);
	for (const [season, people] of Object.entries(past)) {
		assert.equal(season, "FA26"); assert.equal(new Set(people.map((p) => p.board)).size, people.length);
		for (const p of people) { assert.equal(board.filter((b) => b.member_id === p.board).length, 1); assert.ok(["PR", "Club", "Match", "Event"].includes(p.role)); }
	}
});

test("the manager's pictures: every part has its own, all of them placed, nothing cut off where it is shown", async () => {
	const { MANAGER_KINDS, managerLayers, managerBox, FIRST_MANAGER, isManagerLook, toManager } = await import("../src/lib/character/manager.js");
	const pack = JSON.parse(readFileSync(new URL("../src/lib/character/pack.json", import.meta.url), "utf8")), dir = new URL("../src/assets/character/", import.meta.url);
	const files = readdirSync(dir).filter((f) => f.startsWith("mgr-")).map((f) => f.slice(0, -5)), used = new Set();
	assert.deepEqual(MANAGER_KINDS.map((k) => [k.id, k.items.length]), [["face", 3], ["skin", 6], ["hair", 12], ["dye", 8], ["eye", 6], ["iris", 4], ["brow", 5], ["mouth", 4], ["blush", 4], ["glasses", 5], ["headband", 11], ["ears", 5], ["prop", 5], ["shirt", 4]]);
	assert.ok(isManagerLook(FIRST_MANAGER));
	assert.deepEqual(toManager({}), { ...FIRST_MANAGER });
	assert.deepEqual(files.sort(), Object.keys(pack).filter((n) => n.startsWith("mgr-")).sort());
	const size = Object.fromEntries(await Promise.all(files.map(async (n) => { const { width, height } = await sharp(new URL(`${n}.webp`, dir).pathname).metadata(); return [n, [width, height]]; })));
	const item = (id) => MANAGER_KINDS.find((k) => k.id === id).items.map(([c]) => c);
	for (const k of MANAGER_KINDS) for (const [code] of k.items) for (const [n] of managerLayers({ ...FIRST_MANAGER, [k.id]: code }, (x) => x in pack)) used.add(n);
	for (const shirt of item("shirt")) for (const prop of item("prop")) for (const [n] of managerLayers({ ...FIRST_MANAGER, shirt, prop }, (x) => x in pack)) used.add(n);
	assert.deepEqual([...used].sort(), files, "no picture without a use");
	for (const hair of item("hair")) for (const headband of item("headband")) for (const prop of item("prop")) {
		const look = { ...FIRST_MANAGER, hair, headband, prop, ears: "gold", glasses: "clear" }, parts = managerLayers(look, (x) => x in pack), names = parts.map(([n]) => n);
		assert.equal(names.length, 9 + Number(["see-through", "tassel", "hush", "ponytail", "half-up", "low-ponytail", "low-bun"].includes(hair)) + Number(headband !== "none") + ({ none: 0, staff: 1 }[prop] ?? 2), names.join());
		assert.ok(names.indexOf(`mgr-brow-${look.brow}`) > names.indexOf(`mgr-bang-${hair}`) && names.indexOf(`mgr-hair-${hair}`) > names.indexOf(`mgr-eye-${look.eye}`));
		if (headband !== "none") assert.equal(names.filter((n) => !/^mgr-(prop|arm)-/.test(n)).at(-1), `mgr-band-${headband}`);
		// What hangs from the neck is under the hair, what is held at the side over it, always with the arm that holds it.
		if (prop !== "none") assert.equal(names.indexOf(`mgr-prop-${prop}`) > names.indexOf(`mgr-hair-${hair}`), ["board", "bottle"].includes(prop));
		if (["board", "camera", "bottle"].includes(prop)) assert.ok(names.indexOf(`mgr-arm-${prop}`) === names.indexOf(`mgr-prop-${prop}`) + 1 && !names.includes("mgr-body-black"));
		const [fx, fy, fw, fh] = managerBox(look, "figure"), [hx, hy, hw] = managerBox(look, "hello");
		for (const [n, dx, dy] of parts) {
			const [x, y] = [pack[n][0] + dx, pack[n][1] + dy], [w, h] = size[n];
			assert.ok(x >= 0 && y >= 0 && x + w <= 963 && y + h <= 1632, `${n}: on the sheet`);
			assert.ok(x >= fx && y >= fy && x + w <= fx + fw && y + h <= fy + fh, `${n}: whole on the player's page`);
			assert.ok(x >= hx && y >= hy && x + w <= hx + hw, `${n}: whole by the greeting`);
		}
	}
});

// What anyone reads: the public player pages, with the characters written in as they are sent.
const BUILT = `<ul>${SP.profiles.filter((p) => p.player_id !== "P903").map((p) => `<li><a href="/players/${p.id}/"><span class="pl-avatar" data-character="${p.id}" style="x"><span class="k-stand-in">AB</span></span></a></li>`).join("")}</ul>`; // P903 has no page yet
const builtPage = (seen = []) => ({ async fetch(request) { seen.push(request); return new Response(BUILT, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=0, must-revalidate", ETag: '"built"', "X-Kept": "yes" } }); } });
async function publicly(env, deps = {}, init = {}, ASSETS = builtPage(), path = "/players/") {
	const res = await handlePlayers(new Request(`${HOST}${path}`, init), { ...env, ASSETS }, { ...SP, profiles: SP.profiles.filter((p) => p.player_id !== "P903"), leagues: [...LEAGUES, SP.leagues[0]], teamInfo: {}, ...deps });
	const page = await res.text(), added = [...page.matchAll(/ data-character="([^"]+)" data-look="([^"]*)"/g)];
	assert.equal(page.replace(/ data-look="[^"]*"/g, ""), BUILT, "nothing else of the page is touched");
	const characters = Object.fromEntries(added.map(([, id, look]) => [id, JSON.parse(look.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n)))]));
	return { status: res.status, headers: res.headers, text: added.map((m) => m[2]).join(" "), characters };
}

test("the public answer: only linked members' saved characters, by their page's address, with nothing but what draws them", async () => {
	const all = await setup(), { db, env } = all;
	const a = await member(all, "a", "김시험", "P901"), b = await member(all, "b", "이가상"), c = await member(all, "c", "박연습", "P903");
	inJanuary(db);
	const slug = (id) => SP.profiles.find((p) => p.player_id === id)?.id, [A, B] = [slug("P901"), slug("P902")];
	assert.deepEqual((await publicly(env)).characters, {}, "nobody has saved one");
	// Saved: there at once. Someone not linked to a player, and a player without a page, are not in it.
	for (const who of [a, b, c]) assert.equal((await saveLook(who, LOOK))[0], 200);
	const first = await publicly(env);
	assert.deepEqual([first.status, first.characters], [200, { [A]: LOOK }]);
	assert.ok(isCharacter(first.characters[A]), "and the pages can draw it");
	assert.deepEqual(["Cache-Control", "ETag", "Content-Type", "X-Kept"].map((h) => first.headers.get(h)), ["no-cache", null, "text/html; charset=utf-8", "yes"], "read again on every visit");
	// Nothing else about anyone: no member id, league id, name, address or time, for the unlinked ones either.
	for (const who of [a, b, c]) assert.ok(!first.text.includes(who.memberId) && !first.text.includes(who.memberId.slice(2)));
	assert.doesNotMatch(first.text, /P90\d|M_|@|example|김시험|이가상|박연습|202\d-|updated|member|player|email|key/i);
	assert.deepEqual(Object.keys(first.characters[A]).sort(), Object.keys(LOOK).sort());
	// A change, and a delete, show on the next read.
	assert.equal((await saveLook(a, { ...LOOK, dye: "blond", number: 0 }))[0], 200);
	assert.deepEqual((await publicly(env)).characters[A], { ...LOOK, dye: "blond", number: 0 });
	assert.equal((await myPost(a, `${CH}/remove`, { key: await keyOf(a) }))[0], 200);
	assert.deepEqual((await publicly(env)).characters, {});
	// Linked later: theirs appears; the link taken back or moved: it goes with it.
	assert.equal((await saveLook(a, LOOK))[0], 200);
	const link = (memberId, playerId) => db.raw.prepare("INSERT INTO member_players (member_id, player_id, linked_at, linked_by, write_id) VALUES (?, ?, ?, ?, ?)").run(memberId, playerId, AT, H, wid());
	link(b.memberId, "P902");
	assert.deepEqual(Object.keys((await publicly(env)).characters).sort(), [A, B].sort());
	db.raw.prepare("UPDATE member_players SET unlinked_at = ?, unlinked_by = ? WHERE member_id = ?").run(AT, H, b.memberId);
	assert.deepEqual((await publicly(env)).characters, { [A]: LOOK });
	// Codes no longer offered: the first look's, never the stored text.
	db.raw.prepare("UPDATE member_characters SET hair = 'gone', socks = 'gone' WHERE member_id = ?").run(a.memberId);
	const old = await publicly(env);
	assert.deepEqual(old.characters[A], { ...LOOK, hair: "dandy", socks: "white" });
	assert.doesNotMatch(old.text, /gone/);
	// It stays while someone sits a semester out or My KICKS is closed, and goes with a purge.
	db.raw.prepare("UPDATE member_terms SET status = 'inactive', changed_at = ?, changed_by = ? WHERE member_id = ?").run(AT, H, a.memberId);
	for (const MEMBER_JOIN of ["on", "preview", "off", undefined]) assert.deepEqual(Object.keys((await publicly({ ...env, MEMBER_JOIN })).characters), [A], String(MEMBER_JOIN));
	await db.run(purgeMember({ memberId: a.memberId, reasonCode: "request", season: S, by: H, at: AT, writeId: wid() }));
	assert.deepEqual((await publicly(env)).characters, {});
});

test("the public answer: whichever of the original and the parts is shown, and the armband by My KICKS' own rule", async () => {
	const all = await setup(), { db, env } = all;
	const a = await member(all, "a", "김시험", "P901"), b = await member(all, "b", "이가상", "P902");
	inJanuary(db);
	const [A, B] = ["P901", "P902"].map((id) => SP.profiles.find((p) => p.player_id === id).id), red = { socks: "burgundy", boots: "pink", ears: "gold", number: null, band: true };
	assert.equal((await saveLook(a, LOOK))[0], 200);
	giveOriginal(db, a.memberId);
	assert.deepEqual((await publicly(env)).characters, { [A]: { drawing: "1", socks: "white", boots: "lines", ears: "silver", number: 7, band: true } });
	assert.equal((await saveWorn(a, red))[0], 200);
	assert.deepEqual((await publicly(env)).characters, { [A]: { drawing: "1", ...red } });
	assert.equal((await saveLook(a, { ...LOOK, band: true }))[0], 200);
	assert.deepEqual((await publicly(env)).characters, { [A]: { ...LOOK, band: true } }, "the parts, saved last; the armband goes with having an original");
	assert.equal((await saveWorn(a, red))[0], 200);
	db.raw.exec("UPDATE member_originals SET drawing = 'gone'");
	assert.deepEqual((await publicly(env)).characters, { [A]: { ...LOOK, band: true } }, "no pictures of that drawing here: the parts");
	// What the pages draw: exactly these two shapes, every code one they know.
	const drawn = { drawing: "1", ...red };
	for (const x of [LOOK, { ...LOOK, number: null, band: true }, drawn]) assert.equal(isCharacter(x), true);
	const { skin, ...less } = LOOK;
	for (const x of [null, undefined, "x", [], {}, less, { ...LOOK, skin: "9" }, { ...LOOK, extra: 1 }, { ...LOOK, number: "7" }, { ...LOOK, drawing: "1" }, { ...drawn, drawing: "2" }, { ...drawn, drawing: "__proto__" }, { ...drawn, socks: "gone" }, { ...drawn, kit: "white" }, red]) assert.equal(isCharacter(x), false, JSON.stringify(x));
	// A stored armband shows only while they are a captain now.
	db.raw.prepare("INSERT INTO member_characters SELECT ?, face, skin, hair, eye, brow, glasses, updated_at, kit, socks, boots, ears, number, 1, mouth, dye FROM member_characters WHERE member_id = ?").run(b.memberId, a.memberId);
	const captain = { teamInfo: { [L]: { [SP.profiles.find((p) => p.player_id === "P902").leagues.find((s) => s.league === L).current_team_id]: { captain: "이가상" } } } };
	assert.deepEqual([(await publicly(env)).characters[B].band, (await publicly(env, captain)).characters[B].band], [false, true]);
	// Asked for whole, so the answer is never "not changed since" a time before a save.
	const seen = [];
	await publicly(env, {}, { headers: { "If-None-Match": '"built"', "If-Modified-Since": "x", "Accept-Language": "ko" } }, builtPage(seen));
	assert.deepEqual(["If-None-Match", "If-Modified-Since", "Accept-Language"].map((h) => seen[0].headers.get(h)), [null, null, "ko"]);
	// They can't be read, or not soon enough: the page as it was built, and nothing about why.
	const never = { prepare: () => ({ bind() { return this; } }), batch: () => new Promise(() => {}) };
	for (const [e, deps] of [[{}], [{ MEMBERS_DB: { prepare() { throw Error("down: secret detail"); } } }], [{ MEMBERS_DB: never }, { wait: 20 }]]) {
		const r = await publicly(e, deps);
		assert.deepEqual([r.status, r.characters], [200, {}]);
	}
	// Anything but such a page goes through as it is: other methods, a missing page, a picture, a redirect.
	const as = new Response("x"), kept = { ...env, ASSETS: { fetch: () => as } };
	for (const method of ["HEAD", "POST", "PUT", "DELETE"]) assert.equal(await handlePlayers(new Request(`${HOST}/players/`, { method }), kept), as, method);
	for (const other of [new Response("gone", { status: 404, headers: { "Content-Type": "text/html" } }), new Response("x", { headers: { "Content-Type": "image/webp" } }), new Response(null, { status: 307, headers: { Location: "/players/" } })]) {
		assert.equal(await handlePlayers(new Request(`${HOST}/players/x/`), { ...env, ASSETS: { fetch: () => other } }), other);
	}
	assert.equal(await Promise.race([handlePlayers(new Request(`${HOST}/players/x/`), { MEMBERS_DB: never, ASSETS: { fetch: () => as } }), new Promise((r) => setTimeout(r, 500, "waited"))]), as, "nor waits for the characters");
	// Through the live Worker, with the site's own player pages: made-up players have none there.
	for (const at of ["/players/", `/players/${A}/?league=x`, "/hall-of-fame/"]) {
		const live = await worker.fetch(new Request(`${HOST}${at}`), { ...env, ASSETS: builtPage() });
		assert.deepEqual([live.status, await live.text(), live.headers.get("Cache-Control")], [200, BUILT, "no-cache"], at);
	}
	for (const at of ["/players", "/players/x.webp", `/players/${A}`, "/players/a/b/", "/hall-of-fame", "/hall-of-fame/x/"]) assert.equal(await worker.fetch(new Request(`${HOST}${at}`), kept), as, at);
	assert.equal((await worker.fetch(new Request(`${HOST}/api/characters`), kept)), as, "no list of everyone's");
});

test("what is worn: storable codes, both names, colours; each piece takes its two; the number's blocks stay on the shirt and the shorts", () => {
	const codes = WEAR.flatMap((k) => k.items.map(([c]) => `${k.id}:${c}`));
	assert.equal(new Set(codes).size, codes.length);
	for (const k of WEAR) for (const [code, en, ko, cloth, trim] of k.items) {
		assert.match(code, /^[a-z0-9-]{1,16}$/);
		assert.ok(en && /[가-힣]/.test(ko), code);
		if (k.id !== "ears") for (const c of [cloth ?? "#ffffff", trim ?? "#ffffff"]) assert.match(c, /^#[0-9a-f]{6}$/, code);
		assert.ok(trim !== null || !cloth, code);
	}
	for (const [k, v] of Object.entries(FIRST_WORN)) if (typeof v === "string") assert.ok(codes.includes(`${k}:${v}`), k);
	// The uniform isn't one of them: three uniforms and three vests, each with its colours.
	assert.deepEqual(WEAR.map((k) => k.id), ["socks", "boots", "ears"]);
	for (const [code, k] of Object.entries(KITS)) {
		assert.ok(k.en && /[가-힣]/.test(k.ko), code);
		assert.equal(isVest(code), code.startsWith("vest-"), code);
		for (const c of isVest(code) ? [k.vest] : [k.cloth ?? "#ffffff", k.trim]) assert.match(c, /^#[0-9a-f]{6}$/, code);
	}
	assert.deepEqual(dress({ x: 1 }, { kit: "vest-red", vest: 9 }), { x: 1, kit: "vest-red", vest: 9 });
	for (const as of [undefined, {}, { kit: "gone", vest: NaN }, { kit: "constructor", vest: "9" }, { kit: null, vest: 0 }]) assert.deepEqual(dress({}, as), { kit: "white", vest: null });
	// Socks saved as "match" while a uniform was picked: the ones they always looked like, in the same colours as then.
	const row = { boots: "black", ears: "none", number: null, band: 0 };
	for (const [kit, cloth, trim] of [["white", null, null], ["blue", "#1163ad", "#ffffff"], ["burgundy", "#741d26", "#cca55e"], ["gone", null, null]]) {
		const worn = toWorn({ ...row, kit, socks: "match" }, false);
		assert.ok(isWorn(worn), kit);
		assert.deepEqual(colours("socks", worn), { cloth, trim }, kit);
	}
	assert.equal(toWorn({ ...row, kit: "blue", socks: "black" }, false).socks, "black");
	// cloth, half as light, trim, outline, outside the piece
	const map = () => new Uint8ClampedArray([255, 0, 0, 255, 128, 0, 0, 255, 255, 255, 0, 255, 26, 0, 255, 255, 0, 0, 0, 0]);
	assert.deepEqual([...wear(map(), colours("uniform", { kit: "blue" }))], [0x10, 0x58, 0xa8, 255, 8, 44, 84, 255, 255, 255, 255, 255, 13, 9, 11, 255, 0, 0, 0, 0]);
	const white = [...wear(map(), colours("uniform", { kit: "white" }))];
	assert.deepEqual([white[3], white[7], ...white.slice(8, 12)], [0, 0, 0x1f, 0x2a, 0x52, 255], "the white one's cloth is the drawing's own");
	assert.deepEqual([...wear(new Uint8ClampedArray([200, 0, 0, 255, 255, 0, 0, 255]), colours("boots", { boots: "red" }), 200)], [0xd3, 0x20, 0x2c, 255, 255, 255, 255, 255], "boots: above the plain colour it shines");
	assert.deepEqual(numberBlocks({ number: null, kit: "white" }), []);
	const seen = new Set();
	for (let number = 0; number <= 99; number++) {
		const blocks = numberBlocks({ number, kit: "burgundy" });
		assert.deepEqual([...new Set(blocks.map((b) => b[3]))], ["#cca55e", "#ffffff"]);
		assert.deepEqual(numberBlocks({ number, kit: "vest-red", vest: null }), [], "never the member's own on a vest");
		for (const [x, y, size] of blocks) assert.ok(Number.isInteger(x) && Number.isInteger(y) && (size === 10 ? x >= 410 && x + size <= 555 && y >= 990 && y + size <= 1085 : x >= 545 && x + size <= 632 && y >= 1190 && y + size <= 1252), `${number}`);
		seen.add(JSON.stringify(blocks));
	}
	assert.equal(seen.size, 100, "every number is drawn its own way");
	// A vest: the number given, big and dark, on the vest only, whatever the member picked.
	for (let vest = 1; vest <= 14; vest++) {
		const blocks = numberBlocks({ number: 7, kit: "vest-blue", vest });
		assert.deepEqual([...new Set(blocks.map((b) => `${b[2]} ${b[3]}`))], ["14 #17151c"]);
		for (const [x, y, size] of blocks) assert.ok(x >= 390 && x + size <= 574 && y >= 872 && y + size <= 998, String(vest));
	}
});

test("the character's parts: every code is storable, has a picture and both names", () => {
	const codes = new Set();
	for (const k of KINDS) {
		assert.ok(k.items.some(([c]) => c === FIRST[k.id]), k.id);
		for (const [code, en, ko] of k.items) {
			assert.match(code, /^[a-z0-9-]{1,16}$/);
			assert.ok(en && /[가-힣]/.test(ko), `${k.id} ${code}`);
			codes.add(`${k.id}:${code}`);
		}
	}
	assert.equal(codes.size, KINDS.reduce((n, k) => n + k.items.length, 0), "no code twice");
	const pack = JSON.parse(readFileSync(new URL("../src/lib/character/pack.json", import.meta.url), "utf8"));
	const files = readdirSync(new URL("../src/assets/character/", import.meta.url)).map((f) => f.replace(".webp", ""));
	assert.deepEqual(files.sort(), Object.keys(pack).sort());
	// Every hair is three: the hair, what shows of it behind the neck, and its shadow on the face. Skin tones and hair colours have none.
	const wanted = KINDS.flatMap((k) => k.items.map(([c]) => (["skin", "dye"].includes(k.id) || c === "none" ? null : `${k.id}-${c}`))).filter(Boolean).flatMap((x) => (x.startsWith("hair-") ? [x, x.replace("hair", "back"), x.replace("hair", "shade")] : [x]));
	const clothes = ["uniform", "shirt", "vest", "flag", "band", "socks", "boots", "ears-silver", "ears-gold"], drawn = DRAWINGS.flatMap((d) => ["", "-ears-none", "-ears-gold"].map((x) => `original-${d}${x}`));
	assert.deepEqual([...wanted, ...clothes, ...drawn, "body"].sort(), files.filter((f) => !/^(pose|mgr)-/.test(f)).sort(), "a picture for each part, and no other picture"); // the manager's: above; the Hall of Fame's poses: tests/trophies.test.mjs
});

test("the uniform: every team's is one there is; a vest has its own number, no two the same in a team", () => {
	const read = (f) => JSON.parse(readFileSync(new URL(`../src/data/${f}`, import.meta.url), "utf8"));
	const kits = read("team-kits.json"), leagues = read("leagues.json"), profiles = read("player_profiles.json");
	for (const l of leagues) for (const t of l.teams) assert.ok(Object.hasOwn(KITS, kits.kits[l.id]?.[t.team_id] ?? ""), `src/data/team-kits.json has no uniform for ${l.id} ${t.team_id}: they would wear white`);
	for (const l of leagues) assert.equal(new Set(l.teams.map((t) => kits.kits[l.id][t.team_id])).size, l.teams.length, `${l.id}: every team its own`);
	const teams = {};
	for (const p of profiles) for (const s of p.leagues) {
		const { kit, vest } = wornIn(kits, s.league, s.current_team_id, p.player_id);
		if (!isVest(kit)) { assert.equal(vest, null); continue; }
		assert.ok(Number.isInteger(vest) && vest >= 1 && vest <= 14, `${p.player_id} has no vest number in ${s.league}`);
		for (const t of new Set([s.current_team_id, ...s.weekly_stats.map((w) => w.team_id)])) (teams[`${s.league} ${t}`] ??= []).push(vest);
	}
	for (const [team, numbers] of Object.entries(teams)) assert.equal(new Set(numbers).size, numbers.length, team);
	// Not known: white, never an error.
	for (const at of [[undefined, undefined, undefined], ["XX01-L1", "T1", "P001"], ["FA26-L1", "T9", "P001"], ["constructor", "constructor", "constructor"], ["FA26-L1", "constructor", "P001"], [null, null, null]]) assert.deepEqual(wornIn(kits, ...at), { kit: "white", vest: null });
	assert.deepEqual(wornIn(kits, "FA26-L1", "T1", "constructor"), { kit: "vest-yellow", vest: null }, "someone without a number: the vest without one");
	assert.deepEqual(wornIn({}, "FA26-L1", "T1", "P001"), { kit: "white", vest: null });
	// In My KICKS: the newest league's team, so it changes with new rosters; no team yet, or not a player: white.
	const data = (extra) => ({ teamKits: { kits: { A: { T1: "vest-red" }, B: { T1: "blue" } }, vest_numbers: { A: { 1: 4 } } }, leagues: ["A", "B"].map((id) => ({ id, teams: [{ team_id: "T1", name: `${id} 하나`, color: "#111111" }] })),
		profiles: [{ player_id: "1", leagues: [...extra, { league: "A", current_team_id: "T1" }] }, { player_id: "2", leagues: [] }] });
	assert.deepEqual(uniformNow(data([]), "1"), { kit: "vest-red", vest: 4, team: "A 하나" });
	assert.deepEqual(uniformNow(data([{ league: "B", current_team_id: "T1" }]), "1"), { kit: "blue", vest: null, team: "B 하나" });
	for (const id of ["2", "9", null, undefined]) assert.deepEqual(uniformNow(data([]), id), { kit: "white", vest: null, team: null });
});

test("a character saved before mouths, hair colours and team uniforms: looks as it did, and what was picked stays stored", async () => {
	const all = await setup(), { db } = all;
	const a = await member(all, "a", "김시험", "P901");
	inJanuary(db);
	// As the older Worker wrote it, also while the new table is already there.
	db.raw.prepare("INSERT INTO member_characters (member_id, face, skin, hair, eye, brow, glasses, kit, socks, boots, ears, number, band, updated_at) VALUES (?, '02', '3', 'part64', 'default', 'default', 'none', 'burgundy', 'match', 'red', 'none', 9, 0, ?)").run(a.memberId, AT);
	const [, { look, uniform }] = await myGet(a, CH), was = { face: "02", skin: "3", hair: "part64", dye: "black", eye: "default", brow: "default", mouth: "calm", glasses: "none", socks: "burgundy", boots: "red", ears: "none", number: 9, band: false };
	assert.deepEqual(look, was, "black hair, the mouth there was, and the socks that matched");
	assert.ok(Object.hasOwn(KITS, uniform.kit) && uniform.team);
	assert.ok(isCharacter(look));
	// Saved again: the uniform picked back then stays where it is.
	assert.equal((await saveLook(a, { ...look, dye: "blond", socks: "black" }))[0], 200);
	assert.deepEqual(looks(db).map((r) => [r.kit, r.socks, r.dye, r.mouth]), [["burgundy", "black", "blond", "calm"]]);
	assert.equal((await myGet(a, CH))[1].look.socks, "black");
	giveOriginal(db, a.memberId);
	db.raw.exec("UPDATE member_originals SET kit = 'blue'");
	assert.equal((await myGet(a, CH))[1].original.socks, "blue");
	assert.equal((await saveWorn(a, WORN))[0], 200);
	assert.equal(db.raw.prepare("SELECT kit FROM member_originals").get().kit, "blue");
});

test("the migration for mouths and hair colours: rows from before it keep every value they had", async () => {
	const { readCharacter } = await import("../src/lib/my-character.js"), db = database("migrations-members", "0023"), kits = ["white", "blue", "burgundy"];
	const all = (table) => db.raw.prepare(`SELECT * FROM ${table} ORDER BY member_id`).all().map((r) => ({ ...r }));
	for (const [i, kit] of kits.entries()) for (const [j, socks] of ["match", "black"].entries()) {
		const id = `M_${String(i * 2 + j).repeat(16)}`;
		await db.run(createMember({ memberId: id, displayName: `Test ${i}${j}`, email: `${kit}-${socks}@example.test`, season: S, by: "setup", at: AT, writeId: wid() }));
		db.raw.prepare("INSERT INTO member_characters (member_id, face, skin, hair, eye, brow, glasses, kit, socks, boots, ears, number, band, updated_at) VALUES (?, '02', '5', 'wolf', 'happy', 'arch', 'none', ?, ?, 'red', 'gold', 9, 0, ?)").run(id, kit, socks, AT);
		giveOriginal(db, id);
		db.raw.prepare("UPDATE member_originals SET kit = ?, socks = ? WHERE member_id = ?").run(kit, socks, id);
	}
	const parts = all("member_characters"), drawn = all("member_originals");
	assert.deepEqual([parts.length, "mouth" in parts[0]], [6, false], "as it was before");
	for (const f of ["0023_character_mouth_hair", "0026_member_managers", "0027_manager_options"]) db.raw.exec(readFileSync(new URL(`../migrations-members/${f}.sql`, import.meta.url), "utf8"));
	assert.deepEqual(all("member_characters"), parts.map((r) => ({ ...r, mouth: "calm", dye: "black" })), "two new values, nothing else touched");
	assert.deepEqual(all("member_originals"), drawn);
	for (const row of parts) {
		const { look, original } = await readCharacter({ db, me: { member_id: row.member_id }, captain: false }), socks = row.socks === "match" ? row.kit : "black";
		assert.deepEqual(look, { face: "02", skin: "5", hair: "wolf", dye: "black", eye: "happy", brow: "arch", mouth: "calm", glasses: "none", socks, boots: "red", ears: "gold", number: 9, band: false });
		assert.equal(original.socks, socks);
	}
});

test("a manager saved before there was more to pick looks exactly as before", async () => {
	const { managerLayers, toManager } = await import("../src/lib/character/manager.js"), { inkOf } = await import("../src/lib/character/manager-paint.js");
	const all = await setup(), { db } = all, a = await member(all, "a", "김시험", "P901");
	const was = { face: "slim", hair: "hush", eye: "puppy", brow: "arch", mouth: "half", headband: "navy", shirt: "blue" };
	db.raw.prepare(`INSERT INTO member_managers (member_id, ${Object.keys(was).join(", ")}, updated_at) VALUES (?, ${Object.keys(was).map(() => "?").join(", ")}, ?)`).run(a.memberId, ...Object.values(was), AT);
	const now = toManager(db.raw.prepare("SELECT * FROM member_managers").get());
	assert.deepEqual(now, { ...was, skin: "3", dye: "black", iris: "brown", blush: "normal", glasses: "none", ears: "none", prop: "none" });
	const names = managerLayers(now, (n) => !/-none$/.test(n)).map(([n]) => n);
	assert.deepEqual(names, ["mgr-back-hush", "mgr-body-blue", "mgr-face-slim", "mgr-mouth-half", "mgr-bang-hush", "mgr-brow-arch", "mgr-eye-puppy", "mgr-hair-hush", "mgr-band-navy"]);
	for (const n of names) assert.equal(inkOf(n, now), null, `${n}: shown as it is drawn`);
});

test("the manager's colours: skin on skin only, each colour its own, the uniform and the teeth left alone", async () => {
	const { MANAGER_KINDS, FIRST_MANAGER } = await import("../src/lib/character/manager.js"), { aroundHair, ink, inkOf, SWATCHES } = await import("../src/lib/character/manager-paint.js");
	const pack = JSON.parse(readFileSync(new URL("../src/lib/character/pack.json", import.meta.url), "utf8")), codes = (id) => MANAGER_KINDS.find((k) => k.id === id).items.map(([c]) => c);
	for (const id of ["skin", "dye", "iris"]) assert.deepEqual(Object.keys(SWATCHES[id]).sort(), codes(id).sort(), id);
	const load = async (n) => { const { data, info } = await sharp(new URL(`../src/assets/character/${n}.webp`, import.meta.url).pathname).ensureAlpha().raw().toBuffer({ resolveWithObject: true }); return { data: new Uint8ClampedArray(data), w: info.width, at: pack[n] }; };
	const painted = async (n, change) => { const p = await load(n), look = { ...FIRST_MANAGER, ...change }; assert.ok(inkOf(n, look)); return { ...p, was: p.data.slice(), data: ink(n, p.data, p.w, p.at, look) }; };
	const px = ({ data, w, at }, x, y) => [...data.slice(((y - at[1]) * w + x - at[0]) * 4, ((y - at[1]) * w + x - at[0]) * 4 + 3)], hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)), near = (a, b, by = 6) => a.every((v, i) => Math.abs(v - b[i]) <= by);
	for (const skin of codes("skin").filter((s) => s !== "3")) {
		const base = hex(SWATCHES.skin[skin]);
		for (const n of ["mgr-body-black", "mgr-body-burgundy", "mgr-body-white-one", "mgr-body-blue-two", "mgr-body-black-bottle"]) {
			const b = await painted(n, { skin });
			assert.ok(near(px(b, 480, 690), base, 24) && near(px(b, 420, 1290), base, 24), `${n}: neck and legs in tone ${skin}`);
			// The shirt with all its gold, the shorts (between the hands) and the socks: not one pixel moved.
			let moved = 0;
			for (let i = 0; i < b.data.length; i += 4) { const x = b.at[0] + (i / 4) % b.w, y = b.at[1] + Math.floor(i / 4 / b.w); if ((y > 735 && y < 880) || (y > 880 && y < 1215 && x > 350 && x < 606) || y > 1345) moved += Number([0, 1, 2].some((j) => b.data[i + j] !== b.was[i + j])); }
			assert.equal(moved, 0, `${n}: clothes as drawn`);
		}
		for (const n of ["mgr-face-oval", "mgr-arm-board", "mgr-arm-camera", "mgr-arm-bottle"]) {
			const f = await painted(n, { skin }); let same = 0, all = 0;
			for (let i = 0; i < f.data.length; i += 4) if (f.was[i + 3] && f.was[i] === 254) { all++; same += Number(near([...f.data.slice(i, i + 3)], base, 2)); }
			assert.ok(all > 5000 && same === all, `${n}: tone ${skin}`);
		}
		const m = await painted("mgr-mouth-big", { skin });
		for (let i = 0; i < m.data.length; i += 4) if (m.was[i + 2] > 200) assert.deepEqual([...m.data.slice(i, i + 3)], [...m.was.slice(i, i + 3)], "teeth");
	}
	const seen = new Set();
	for (const blush of codes("blush")) { const look = { ...FIRST_MANAGER, blush }, f = await load("mgr-face-oval"), was = f.data.slice(); if (inkOf("mgr-face-oval", look)) ink("mgr-face-oval", f.data, f.w, f.at, look); seen.add(String(f.data.slice(0))); let moved = 0; for (let i = 0; i < was.length; i += 4) moved += Number(was[i] !== f.data[i] || was[i + 1] !== f.data[i + 1]); assert.ok(moved < 1500, "only the cheeks"); }
	for (const iris of codes("iris").filter((c) => c !== "brown")) seen.add(String((await painted("mgr-eye-default", { iris })).data));
	for (const dye of codes("dye").filter((c) => c !== "black")) {
		const h = await painted("mgr-back-low-ponytail", { hair: "low-ponytail", dye }); seen.add(String(h.data));
		for (let i = 0; i < h.data.length; i += 4) { const [r, g, b] = h.was.slice(i, i + 3); if (h.was[i + 3] && ((r - b > 60 && g > b + 20) || Math.min(r, g, b) > 140)) assert.deepEqual([...h.data.slice(i, i + 3)], [r, g, b], "ears and hair tie"); }
	}
	assert.equal(seen.size, 4 + 3 + 7);
	assert.equal(aroundHair("mgr-body-black", FIRST_MANAGER), null);
});

test("hair colours: every one drawn differently, the outline and what isn't there left alone", () => {
	assert.deepEqual(KINDS.find((k) => k.id === "dye").items.map(([c]) => c).sort(), ["black", ...Object.keys(DYES)].sort());
	assert.deepEqual(Object.keys(SWATCH).sort(), ["black", ...Object.keys(DYES)].sort());
	// 40 x 40: hair everywhere (dark, with a light strand in the middle), nothing in one corner.
	const w = 40, picture = () => { const d = new Uint8ClampedArray(w * w * 4); for (let i = 0; i < w * w; i++) d.set(i === 0 ? [0, 0, 0, 0] : i % w === 20 ? [72, 72, 72, 255] : [20, 20, 20, 255], i * 4); return d; };
	const at = (d, x, y) => [...d.slice((y * w + x) * 4, (y * w + x) * 4 + 4)], seen = new Set();
	for (const colour of Object.keys(DYES)) {
		const d = dye(picture(), w, colour);
		assert.deepEqual([at(d, 0, 0), at(d, 1, 20), at(d, 8, 20)], [[0, 0, 0, 0], [20, 20, 20, 255], [20, 20, 20, 255]], colour);
		assert.notDeepEqual(at(d, 9, 20), [20, 20, 20, 255], "inside the outline");
		assert.deepEqual(at(d, 20, 1), [...[1, 3, 5].map((i) => parseInt(DYES[colour][3].slice(i, i + 2), 16)), 255], "a strand's shine");
		seen.add(String(at(d, 15, 20)));
	}
	assert.equal(seen.size, Object.keys(DYES).length);
	for (const colour of ["black", "gone", "constructor"]) assert.deepEqual(dye(picture(), w, colour), picture(), colour);
});

test("the characters to start from: three, all offered, none with the parts taken from the original", () => {
	assert.equal(STARTS.length, 3);
	assert.equal(FIRST, STARTS[0]);
	const own = { face: "05", hair: "shaggy", eye: "default", brow: "default", mouth: "full" };
	for (const s of STARTS) {
		assert.ok(isCharacter(s));
		for (const [k, v] of Object.entries(own)) assert.notEqual(s[k], v, k);
	}
	for (const k of KINDS) if (own[k.id]) assert.notEqual(k.items[0][0], own[k.id], `${k.id}: not the first choice either`);
});
