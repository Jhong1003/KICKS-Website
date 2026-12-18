// Sessions on the members TEST environment, end to end: made-up staff (the `@example.test`
// people of the test database) each get a sign-in session written straight into the TEST
// database, then the deployed test Worker is asked what each of them may do.
//
//   node d1/login_session_probe.mjs
//
// Runs only against members-test.kicksuiuc.com and the kicks-members-test database, after
// d1/remote_test_guard.mjs passes. It adds rows only to login_identities / login_sessions,
// all with a `probe-` account id, and removes them again at the end (also at the start, in
// case an earlier run stopped). Writes it sends are ones that change nothing: a recruiting
// switch at a revision that can't match (409 stale) or refused before any check. Prints
// status codes and check names only. Needs `wrangler login` (the club's account).
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseJsonc } from "./local_guard.mjs";
import { remoteTestProblems, REMOTE_CONFIG, REMOTE_TARGET } from "./remote_test_guard.mjs";

const TEST = `https://${REMOTE_TARGET.host}`;
const SEASON = "SP27";
const config = parseJsonc(readFileSync(REMOTE_CONFIG, "utf8"));
const problems = remoteTestProblems(config, parseJsonc(readFileSync("wrangler.jsonc", "utf8")));
if (problems.length) { console.error(`stopped by the guard:\n- ${problems.join("\n- ")}`); process.exit(1); }
if (config.vars?.KICKS_CURRENT_SEASON !== SEASON) { console.error(`the test Worker's semester is not ${SEASON}`); process.exit(1); }

function sql(command) {
	const out = execFileSync("npx", ["wrangler", "d1", "execute", REMOTE_TARGET.db, "--remote", "--config", REMOTE_CONFIG, "--json", "--command", command],
		{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	return JSON.parse(out.slice(out.indexOf("[")))[0]?.results ?? [];
}
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
const CLEANUP = "DELETE FROM login_sessions WHERE sub LIKE 'probe-%'; DELETE FROM login_identities WHERE sub LIKE 'probe-%';";

const results = [];
const check = (name, ok, detail = "") => { results.push(ok); console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`); };

// The made-up people (only @example.test addresses), by their test-database name.
const PEOPLE = ["V", "MD", "TR", "PR", "CT", "EV", "MEMBER", "OLD"];
const rows = sql(`SELECT m.member_id, m.display_name, e.email_id FROM members m JOIN member_emails e ON e.member_id = m.member_id AND e.removed_at IS NULL
	WHERE e.email LIKE '%@example.test' AND m.display_name IN (${PEOPLE.map((p) => q(`Test ${p}`)).join(", ")})`);
const who = Object.fromEntries(rows.map((r) => [r.display_name.slice(5), r]));
for (const p of PEOPLE) if (!who[p]) { console.error(`the test database has no Test ${p} with an @example.test address`); process.exit(1); }

const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const tokens = {};
const inserts = [CLEANUP];
for (const p of PEOPLE) {
	const raw = randomBytes(32).toString("base64url");
	tokens[p] = raw;
	const sub = `probe-${p}`;
	inserts.push(`INSERT INTO login_identities (sub, email_id, member_id, linked_at, write_id) VALUES (${q(sub)}, ${who[p].email_id}, ${q(who[p].member_id)}, ${q(iso(Date.now()))}, ${q(`probe-${p}`)});`);
	inserts.push(`INSERT INTO login_sessions (session_hash, sub, created_at, expires_at) VALUES (${q(createHash("sha256").update(raw).digest("hex"))}, ${q(sub)}, ${q(iso(Date.now()))}, ${q(iso(Date.now() + 3600e3))});`);
}
// One more for V that has already expired.
tokens.EXPIRED = randomBytes(32).toString("base64url");
inserts.push(`INSERT INTO login_sessions (session_hash, sub, created_at, expires_at) VALUES (${q(createHash("sha256").update(tokens.EXPIRED).digest("hex"))}, 'probe-V', ${q(iso(Date.now() - 7200e3))}, ${q(iso(Date.now() - 3600e3))});`);

const cookie = (p) => ({ Cookie: `__Host-kicks-session=${tokens[p] ?? p}` });
async function go(path, { method = "GET", headers = {}, body } = {}) {
	const url = new URL(path, TEST);
	if (url.origin !== TEST) throw new Error("refused: not the test host");
	return fetch(url, { method, headers, body, redirect: "manual" });
}
const status = async (path, p, extra = {}) => (await go(path, { headers: { ...cookie(p), ...extra } })).status;

try {
	sql(inserts.join("\n"));

	// Who is this? /api/auth/me reads the session alone.
	for (const p of PEOPLE) {
		const b = await (await go("/api/auth/me", { headers: cookie(p) })).json();
		check(`me as ${p}: signed in as that person`, b.signedIn === true && b.memberId === who[p].member_id);
	}
	const oldMe = await (await go("/api/auth/me", { headers: cookie("OLD") })).json();
	check("me as OLD (inactive this semester): no roles count", oldMe.active === false);

	// Recruiting reads, per role (tests/recruit-admin.test.mjs has the full table).
	const S = `season=${SEASON}`;
	const expect = {
		[`/api/recruit/admin/status?${S}`]: { V: 200, MD: 200, TR: 200, PR: 200, CT: 200, EV: 200, MEMBER: "no", OLD: "no" },
		[`/api/recruit/admin/applications?${S}`]: { V: 200, MD: 200, TR: 200, PR: 200, CT: 200, EV: 200, MEMBER: "no", OLD: "no" },
		[`/api/recruit/admin/staff?${S}`]: { V: 200, MD: "no", TR: "no", PR: "no", CT: "no", EV: "no", MEMBER: "no", OLD: "no" },
		[`/api/recruit/admin/mail?${S}`]: { V: 200, MD: "no", TR: "no", PR: "no", CT: "no", EV: "no", MEMBER: "no", OLD: "no" },
		[`/api/recruit/admin/form?${S}&form=new_player`]: { V: "no", MD: "no", TR: "no", PR: "no", CT: "no", EV: "no", MEMBER: "no", OLD: "no" },
		[`/api/recruit/admin/retention?${S}`]: { V: "no", MD: "no", TR: "no", PR: "no", CT: "no", EV: "no", MEMBER: "no", OLD: "no" },
		// President only: every made-up person here is refused.
		"/api/members/admin/staff": Object.fromEntries(PEOPLE.map((p) => [p, "no"])),
		"/api/members/admin/audit": Object.fromEntries(PEOPLE.map((p) => [p, "no"])),
		"/api/members/admin/operations": Object.fromEntries(PEOPLE.map((p) => [p, "no"])),
	};
	for (const [path, per] of Object.entries(expect)) {
		const got = {};
		let ok = true;
		for (const p of PEOPLE) {
			got[p] = await status(path, p);
			ok &&= per[p] === "no" ? [401, 403].includes(got[p]) : got[p] === per[p];
		}
		check(`${path.split("?")[0]} by role`, ok, PEOPLE.map((p) => `${p} ${got[p]}`).join(", "));
	}

	// Recovery stays closed to a session, whoever it is.
	for (const p of ["/api/members/recovery/state", "/api/recruit/admin/whoami"]) {
		const s = await status(p, "V");
		check(`${p} with V's session: closed`, [401, 403, 404].includes(s), String(s));
	}

	// Writes: same-origin rules first, then the role, then the revision.
	const post = (p, headers) => go("/api/recruit/admin/status", { method: "POST", headers: { ...cookie(p), "Content-Type": "application/json", ...headers }, body: JSON.stringify({ season: SEASON, rev: 999999, paused: false }) });
	const good = { Origin: TEST, "X-Kicks-Recruit-Admin": "1", "Sec-Fetch-Site": "same-origin" };
	const vStale = await post("V", good);
	check("switch as V at an impossible revision: allowed, then refused as stale (nothing changes)", vStale.status === 409, String(vStale.status));
	const prWrite = await post("PR", good);
	check("switch as PR: no permission", [401, 403].includes(prWrite.status), String(prWrite.status));
	for (const [name, h] of [["other origin", { ...good, Origin: "https://evil.example" }], ["no header", { Origin: TEST }], ["cross-site", { ...good, "Sec-Fetch-Site": "cross-site" }]]) {
		const r = await post("V", h);
		check(`switch as V, ${name}: refused before anything`, r.status === 403, String(r.status));
	}

	// Cookies that are not a live session.
	const flipped = tokens.V.slice(0, -1) + (tokens.V.endsWith("A") ? "B" : "A");
	check("one character changed: signed out", [401, 403].includes(await status(`/api/recruit/admin/status?${S}`, flipped)));
	check("expired session: signed out", [401, 403].includes(await status(`/api/recruit/admin/status?${S}`, "EXPIRED")));
	check("a fake Access token next to a member's session adds nothing", await status(`/api/recruit/admin/staff?${S}`, "PR", { "Cf-Access-Jwt-Assertion": "x.y.z" }) !== 200);

	// Signing out ends the session at once.
	const out = await go("/auth/logout", { method: "POST", headers: { ...cookie("MD"), Origin: TEST, "X-Kicks-Auth": "1", "Sec-Fetch-Site": "same-origin" } });
	check("logout as MD: 200", out.status === 200);
	check("MD's old cookie after logout: signed out", [401, 403].includes(await status(`/api/recruit/admin/status?${S}`, "MD")));
	const meAfter = await (await go("/api/auth/me", { headers: cookie("MD") })).json();
	check("me with MD's old cookie: signed out", meAfter.signedIn === false);
} finally {
	sql(CLEANUP);
	const left = sql("SELECT (SELECT COUNT(*) FROM login_sessions WHERE sub LIKE 'probe-%') + (SELECT COUNT(*) FROM login_identities WHERE sub LIKE 'probe-%') AS n")[0]?.n;
	check("probe rows removed from the test database", left === 0);
}
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
