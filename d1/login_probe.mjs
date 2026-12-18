// Outside checks of the staff Google sign-in on the members TEST environment
// (members-test.kicksuiuc.com): what a browser or an attacker on the internet sees.
//
//   node d1/login_probe.mjs              the test host only
//   node d1/login_probe.mjs --rate       also uses up the per-address sign-in limit (21 tries)
//   node d1/login_probe.mjs --live-off   also checks sign-in is still off on the live site (GETs only)
//
// It never signs anyone in and never writes to a database: every callback it sends has a
// made-up code that Google refuses, and the only "session" cookies it sends are random.
// It prints status codes and short check names only — no answer bodies, cookies or URLs
// with tokens. Sending it anywhere else than the test host is refused (the live site is
// only asked, with GET, whether sign-in is off).
const TEST = "https://members-test.kicksuiuc.com";
const LIVE = ["https://kicksuiuc.com", "https://www.kicksuiuc.com"];
const CALLBACK = `${TEST}/auth/callback`;
const args = new Set(process.argv.slice(2));
for (const a of args) if (!["--rate", "--live-off"].includes(a)) { console.error(`unknown option ${a}`); process.exit(2); }

const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok }); console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`); };
const note = (name, detail) => console.log(`note ${name}: ${detail}`);

async function go(path, { method = "GET", headers = {}, base = TEST } = {}) {
	const url = new URL(path, base);
	if (!(url.origin === TEST || (args.has("--live-off") && LIVE.includes(url.origin) && method === "GET"))) throw new Error("refused: not the test host");
	return fetch(url, { method, headers, redirect: "manual" });
}
const setCookies = (res) => res.headers.getSetCookie?.() ?? [];
const cookieNamed = (res, name) => setCookies(res).find((c) => c.startsWith(`${name}=`)) ?? null;
const attrs = (c) => c.split(";").slice(1).map((s) => s.trim().toLowerCase());
const valueOf = (c) => c.split(";")[0].split("=").slice(1).join("=");
const randomTok = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
const decodeAttempt = (v) => { try { return JSON.parse(Buffer.from(v, "base64url").toString("utf8")); } catch { return null; } };
const noSession = (res) => !cookieNamed(res, "__Host-kicks-session") || /max-age=0/i.test(cookieNamed(res, "__Host-kicks-session"));
const guarded = (res) => /noindex/.test(res.headers.get("X-Robots-Tag") ?? "") && res.headers.get("X-Frame-Options") === "DENY";

// 4.1 Starting a sign-in.
const start = await go("/auth/login?next=/admin/recruitment/");
const loc = start.headers.get("Location") ? new URL(start.headers.get("Location")) : null;
check("login: 302 to Google", start.status === 302 && loc?.origin === "https://accounts.google.com");
const q = loc?.searchParams;
check("login: test redirect_uri", q?.get("redirect_uri") === CALLBACK);
check("login: code flow, scope openid email", q?.get("response_type") === "code" && q?.get("scope") === "openid email");
check("login: state, nonce, PKCE S256", [q?.get("state"), q?.get("nonce")].every((t) => /^[A-Za-z0-9_-]{43}$/.test(t ?? ""))
	&& q?.get("code_challenge_method") === "S256" && /^[A-Za-z0-9_-]{43}$/.test(q?.get("code_challenge") ?? ""));
check("login: client id looks like one", /^[0-9]+-[0-9a-z]+\.apps\.googleusercontent\.com$/.test(q?.get("client_id") ?? ""));
const lc = cookieNamed(start, "__Host-kicks-login");
const la = lc ? attrs(lc) : [];
check("login cookie: __Host-, HttpOnly, Secure, SameSite=Lax, Path=/, 10 min, no Domain",
	Boolean(lc) && ["httponly", "secure", "samesite=lax", "path=/", "max-age=600"].every((a) => la.includes(a)) && !la.some((a) => a.startsWith("domain")));
check("login: no-store, noindex, no framing", start.headers.get("Cache-Control") === "no-store" && guarded(start));
const attempt = lc ? decodeAttempt(valueOf(lc)) : null;
check("login: attempt state matches Google's", attempt?.s === q?.get("state") && attempt?.r === "/admin/recruitment/");
check("login: the verifier never leaves in the URL", !loc?.search.includes(attempt?.v ?? "x"));

// Open redirects: every bad `next` comes back as the default page.
const badNext = ["https://evil.example/", "//evil.example/", "/\\evil.example", "javascript:alert(1)", "/auth/logout",
	"/api/recruit/admin/me", "/staff/../api/x", "/admin//evil", "/staff/%2e%2e/x", "/staffer"];
let redirectsSafe = true;
for (const n of badNext) {
	const r = await go(`/auth/login?next=${encodeURIComponent(n)}`);
	const a = decodeAttempt(valueOf(cookieNamed(r, "__Host-kicks-login") ?? "x="));
	if (r.status !== 302 || a?.r !== "/staff/") redirectsSafe = false;
}
check(`next: ${badNext.length} outside or odd targets all become /staff/`, redirectsSafe);

// 4.1 Finishing: nothing opens a session without Google vouching.
const loginCookie = `__Host-kicks-login=${valueOf(lc ?? "x=")}`;
const st = q?.get("state") ?? "";
const cases = [
	["callback without the attempt cookie", `/auth/callback?code=x&state=${st}`, {}],
	["callback with a broken attempt cookie", `/auth/callback?code=x&state=${st}`, { Cookie: "__Host-kicks-login=bm90LWpzb24" }],
	["callback with another state", `/auth/callback?code=x&state=${randomTok()}`, { Cookie: loginCookie }],
	["callback without a state", "/auth/callback?code=x", { Cookie: loginCookie }],
	["callback cancelled at Google", `/auth/callback?error=access_denied&state=${st}`, { Cookie: loginCookie }],
];
for (const [name, path, headers] of cases) {
	const r = await go(path, { headers });
	check(`${name}: refused, no session`, r.status === 400 && noSession(r) && /max-age=0/i.test(cookieNamed(r, "__Host-kicks-login") ?? ""), String(r.status));
}
const fake = await go(`/auth/callback?code=made-up-code&state=${st}`, { headers: { Cookie: loginCookie } });
check("callback with the right state but a made-up code: refused by Google, no session", fake.status === 403 && noSession(fake), String(fake.status));
check("callback: no framing, noindex, strict CSP", guarded(fake) && /default-src 'none'/.test(fake.headers.get("Content-Security-Policy") ?? ""));
const viaPost = await go("/auth/callback", { method: "POST" });
check("callback by POST: 405", viaPost.status === 405);

// 4.2 Sessions: random or altered cookies are nobody.
const me0 = await go("/api/auth/me");
const me0b = me0.status === 200 ? await me0.json() : null;
check("me without a cookie: signed out", me0b?.ok === true && me0b?.signedIn === false);
for (const [name, v] of [["random", randomTok()], ["empty", ""], ["too long", "a".repeat(5000)], ["odd characters", "%00'\";--"]]) {
	const r = await go("/api/auth/me", { headers: { Cookie: `__Host-kicks-session=${v}` } });
	const b = r.status === 200 ? await r.json() : null;
	check(`me with a ${name} session cookie: signed out`, b?.signedIn === false, String(r.status));
}
const meHeaders = await go("/api/auth/me", { headers: { "Cf-Access-Jwt-Assertion": "x.y.z", "Cf-Access-Authenticated-User-Email": "someone@example.test", Cookie: "kicks-local-as=H" } });
const meHb = meHeaders.status === 200 ? await meHeaders.json() : null;
check("me with Access-looking headers and the local test cookie: signed out", meHb?.signedIn === false);
const meQuery = await go("/api/auth/me?as=H&member=M001");
check("me with ?as=H: signed out", (await meQuery.json()).signedIn === false);
check("me: no-store, noindex", me0.headers.get("Cache-Control") === "no-store" && guarded(me0));
check("me by POST: 405", (await go("/api/auth/me", { method: "POST" })).status === 405);

// 4.2/4.4 Sign-out only from this site's own page.
const outCases = [
	["no header, no origin", {}],
	["other origin", { Origin: "https://evil.example", "X-Kicks-Auth": "1" }],
	["same origin, no header", { Origin: TEST }],
	["cross-site fetch metadata", { Origin: TEST, "X-Kicks-Auth": "1", "Sec-Fetch-Site": "cross-site" }],
	["same-site (another subdomain)", { Origin: TEST, "X-Kicks-Auth": "1", "Sec-Fetch-Site": "same-site" }],
];
for (const [name, headers] of outCases) {
	const r = await go("/auth/logout", { method: "POST", headers });
	check(`logout, ${name}: 403`, r.status === 403, String(r.status));
}
const outOk = await go("/auth/logout", { method: "POST", headers: { Origin: TEST, "X-Kicks-Auth": "1", "Sec-Fetch-Site": "same-origin", Cookie: `__Host-kicks-session=${randomTok()}` } });
check("logout from the site itself: 200 and the cookie cleared", outOk.status === 200 && /max-age=0/i.test(cookieNamed(outOk, "__Host-kicks-session") ?? ""));
check("logout by GET: 405", (await go("/auth/logout")).status === 405);

// Staff APIs without a session. With the test Access apps still in front, Access answers
// first (a redirect to its sign-in); once they are removed, the Worker must say 401.
const staffPaths = ["/api/recruit/admin/me", "/api/recruit/admin/applications", "/api/members/admin/staff", "/api/members/recovery/state", "/api/recruit/admin/claim"];
for (const p of staffPaths) {
	for (const [name, headers] of [["nothing", {}], ["fake Access token", { "Cf-Access-Jwt-Assertion": "x.y.z" }], ["random session", { Cookie: `__Host-kicks-session=${randomTok()}` }]]) {
		const r = await go(`${p}?as=H`, { headers });
		const via = r.headers.get("Location") ?? "";
		if (r.status === 302 && /cloudflareaccess\.com/.test(via)) { results.push({ name: `${p} ${name}`, ok: true }); continue; }
		const recovery = p.startsWith("/api/members/recovery/") || p === "/api/recruit/admin/claim";
		check(`${p} with ${name}: closed`, recovery ? [401, 404].includes(r.status) : r.status === 401, String(r.status));
	}
}
note("staff APIs", "each answered by Access (302) or the Worker (401/404) — see FAIL lines if not");
const front = await go("/api/recruit/admin/me");
note("Access in front of the staff APIs", front.status === 302 && /cloudflareaccess\.com/.test(front.headers.get("Location") ?? "") ? "yes" : `no (${front.status})`);

// Paths that are not here.
for (const p of ["/auth/", "/auth/login/", "/api/auth/", "/api/league/me", "/api/finance/me", "/staff/"]) {
	const r = await go(p);
	const byAccess = r.status === 302 && /cloudflareaccess\.com/.test(r.headers.get("Location") ?? "");
	check(`${p}: 404${byAccess ? " (Access answers first)" : ""}`, r.status === 404 || byAccess, String(r.status));
}

if (args.has("--live-off")) {
	for (const base of LIVE) {
		for (const p of ["/auth/login", "/api/auth/me"]) {
			const r = await go(p, { base });
			check(`live ${new URL(base).hostname}${p}: off (404)`, r.status === 404, String(r.status));
		}
	}
}

if (args.has("--rate")) {
	const statuses = [];
	for (let i = 0; i < 24; i++) statuses.push((await go("/auth/login")).status);
	check("sign-in limit: refused within 24 tries a minute (429)", statuses.includes(429), `${statuses.filter((s) => s === 302).length}×302 then ${statuses.filter((s) => s === 429).length}×429`);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
