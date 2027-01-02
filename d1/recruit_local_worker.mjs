// Local only: the application form's server side (functions/api/recruit.js) on this
// computer, for d1/recruit_concurrency_test.mjs, d1/recruit_dev.mjs and the B-2 browser
// test. Run through wrangler.recruit-test.jsonc (a throwaway local D1, placeholder id)
// on 127.0.0.1 only; d1/local_guard.mjs (RECRUIT_TARGET) refuses anything else. Never
// deployed, and never imported by worker/index.js: the live Worker has no /api/recruit
// route.
//
// Every other GET is passed to the Astro dev server on this computer (127.0.0.1:4321),
// so the application page and /api/recruit come from one address, as they would live.
//
// Turnstile is a stand-in here and only here — it never calls Cloudflare. The token
// decides the answer: "pass" and Cloudflare's test token "XXXX.DUMMY.TOKEN.XXXX" (what
// the public test site key gives) pass, "fail" fails, "dup" is "already used", "down"
// is "can't reach Turnstile", "wait-<ms>" passes after that many milliseconds (to make
// two requests overlap).
//
// The recruiting admin API (/api/recruit/admin/*, functions/api/recruit-admin.js) runs
// here with a stand-in sign-in, on loopback only and in this file only: the cookie
// `kicks-local-as` (set by the local admin page's switcher) names one of the made-up
// people d1/recruit_dev.mjs puts in the local test database — <code>@example.test — and
// "NONE" means signed out. No cookie = the made-up president. The semester whose roles
// count is the recruiting semester in src/data/recruitment.json.
//
// The president's staff operations (/api/members/admin/*, functions/api/members-admin.js)
// and the address check (/api/recruit/admin/whoami) run here the same way, with the same
// stand-in sign-in. The 회원 tab's players are made up too (d1/local_members.mjs): no
// league database here.
//
// Members signing in on /my/ (functions/api/auth.js) runs here with Google replaced by a
// made-up account list (/local-google): nothing is sent to Google, and the answer's "ID
// token" is the account picked there. The switch MEMBER_JOIN is on here and only for these
// paths, so the staff APIs below keep their own stand-in sign-in; a browser with the cookie
// `kicks-local-join=preview` gets it as the live site has it now ("preview").
//
// The first president and recovery (/api/members/recovery/*, functions/api/
// members-recovery.js) and the address claim (/api/recruit/admin/claim) run here too,
// with the same stand-in sign-in. The deploy variable MEMBERS_RECOVERY_UNTIL has a
// stand-in of its own here and only here: the cookie `kicks-local-recovery-until` (a UTC
// time, set by the local recovery page's "시험: 복구 경로 열기"). No cookie = closed,
// exactly as live without the variable; the same 24-hour limit applies to it.
import { handleRecruit } from "../functions/api/recruit.js";
import { handleRecruitAdmin } from "../functions/api/recruit-admin.js";
import { handleMembersAdmin, handleWhoami } from "../functions/api/members-admin.js";
import { handleMembersRecovery, handleClaim } from "../functions/api/members-recovery.js";
import { LOCAL_PLAYERS, localMyData } from "./local_members.mjs";
import { handleMy, isMyPath } from "../functions/api/my.js";
import { handlePlayers, isPlayersPath } from "../functions/players.js";
import { handleStaff, isStaffPath } from "../functions/api/staff.js";
import { handleAuth, isAuthPath } from "../functions/api/auth.js";
import recruitment from "../src/data/recruitment.json";
import profiles from "../src/data/player_profiles.json";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** The Astro dev server on this computer (`astro dev --host 127.0.0.1 --port 4321`). */
const PAGES = "http://127.0.0.1:4321";

async function standInTurnstile(token) {
	const wait = /^wait-(\d{1,5})$/.exec(token);
	if (wait) {
		await new Promise((r) => setTimeout(r, Math.min(Number(wait[1]), 15000)));
		return { ok: true };
	}
	if (token === "pass" || token === "XXXX.DUMMY.TOKEN.XXXX") return { ok: true };
	if (token === "dup") return { ok: false, code: "duplicate" };
	if (token === "down") return { ok: false, code: "unavailable" };
	return { ok: false, code: "invalid" };
}

/** The made-up person the local admin page is signed in as (stand-in for Access). */
function localSignIn(request) {
	const match = /(?:^|;\s*)kicks-local-as=([A-Z]{1,8})(?:;|$)/.exec(request.headers.get("Cookie") ?? "");
	const code = match ? match[1] : "H";
	return code === "NONE" ? null : `${code.toLowerCase()}@example.test`;
}

/** The stand-in for MEMBERS_RECOVERY_UNTIL (undefined = closed). */
function localRecoveryUntil(request) {
	return /(?:^|;\s*)kicks-local-recovery-until=([0-9T:.\-Z]{1,30})(?:;|$)/.exec(request.headers.get("Cookie") ?? "")?.[1];
}

/** Made-up Google accounts: the first two are new, then one waiting, two members linked to players and one not (d1/local_members.mjs). */
const ACCOUNTS = [["local-new1", "new.member@example.test"], ["local-new2", "second.new@example.test"], ["local-m6", "m6@example.test"], ["local-m1", "m1@example.test"], ["local-m2", "m2@example.test"], ["local-m3", "m3@example.test"], ["local-m4", "m4@example.test"],
	// The made-up staff of d1/recruit_dev.mjs, for the staff page (/staff/): signed in as a made-up
	// Workspace account of example.test (`hd`), which the staff sign-in needs (googleOwnsAddress).
	...["h", "v", "md", "tr", "pr", "ev", "member"].map((k) => [`local-${k}`, `${k}@example.test`, "example.test"])];
const LOCAL_CLIENT = "1-local.apps.googleusercontent.com";

const localJoin = (request) => (/(?:^|;\s*)kicks-local-join=preview(?:;|$)/.test(request.headers.get("Cookie") ?? "") ? "preview" : "on");

async function localAuth(request, env, url) {
	const always = { limit: async () => ({ success: true }) };
	const res = await handleAuth(request, { ...env, GOOGLE_CLIENT_ID: LOCAL_CLIENT, GOOGLE_CLIENT_SECRET: "made-up-local", KICKS_CURRENT_SEASON: recruitment.season,
		MEMBER_JOIN: localJoin(request), JOIN_LIMIT: always, LOGIN_LIMIT: always }, {
		hosts: [...LOOPBACK], allowHttp: true,
		fetch: async (_, init) => Response.json({ id_token: new URLSearchParams(init.body).get("code") }),
		verifyIdToken: async (t) => ({ ...JSON.parse(t), email_verified: true }),
		players: LOCAL_PLAYERS,
	});
	// A one-time link's answer names Google's page in its body.
	if (url.pathname === "/api/auth/invite" && res.ok) {
		const body = await res.json();
		return new Response(JSON.stringify({ ...body, to: `/local-google${new URL(body.to).search}` }), res);
	}
	const to = res.headers.get("Location");
	if (!to?.startsWith("https://accounts.google.com/")) return res;
	const out = new Response(null, res);
	out.headers.set("Location", `/local-google${new URL(to).search}`);
	return out;
}

/** In place of Google's page. */
function localGoogle(url) {
	const state = url.searchParams.get("state") ?? "", nonce = url.searchParams.get("nonce") ?? "";
	const back = (p) => `/auth/callback?${new URLSearchParams({ state, ...p })}`.replace(/&/g, "&amp;");
	return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>made-up Google</title><h1>시험용 구글 계정</h1><ul>${
		ACCOUNTS.map(([sub, email, hd]) => `<li><a href="${back({ code: JSON.stringify({ sub, email, nonce, ...(hd ? { hd } : {}) }) })}">${email}</a></li>`).join("")}<li><a href="${back({ error: "access_denied" })}">취소</a></li></ul>`,
	{ headers: { "Content-Type": "text/html; charset=utf-8" } });
}

/** The coupon log in memory: the local test has no VISITS_DB (local_guard allows MEMBERS_DB only). */
const opened = [];
const localVisits = {
	prepare: (sql) => ({
		bind: (...v) => ({
			first: async () => (/^\s*SELECT/i.test(sql) ? opened.filter((o) => o.who === v[0] && o.perk === v[1] && o.at >= v[2]).at(-1) ?? null : null),
			// The insert in functions/api/my.js: only when nothing since v[4] for this person and coupon.
			run: async () => {
				if (opened.some((o) => o.who === v[1] && o.perk === v[0] && o.at >= v[4])) return { success: true, meta: { changes: 0 } };
				opened.push({ perk: v[0], who: v[1], at: v[2], redeemed_at: v[2] });
				return { success: true, meta: { changes: 1 } };
			},
		}),
	}),
};

/** A page from the Astro dev server. */
async function page(request) {
	const url = new URL(request.url);
	try {
		return await fetch(`${PAGES}${url.pathname}${url.search}`, { method: request.method, headers: request.headers, redirect: "manual" });
	} catch {
		return new Response("The Astro dev server is not running on 127.0.0.1", { status: 502 });
	}
}

/** The made-up league, its players at the page addresses of real ones: the pages here are built from the real data. */
function localPlayerPages() {
	const made = localMyData(), pages = profiles.filter((p) => p.status === "active");
	return { ...made, profiles: made.profiles.map((p, i) => ({ ...p, id: pages[i].id })) };
}

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		if (!LOOPBACK.has(url.hostname)) return new Response("local test only", { status: 403 });
		if (url.pathname === "/local-google") return localGoogle(url);
		if (isAuthPath(url.pathname)) return localAuth(request, env, url);
		// My KICKS on a made-up league (localMyData): week 3 is always a few days ahead.
		if (isMyPath(url.pathname)) return handleMy(request, { ...env, GOOGLE_CLIENT_ID: LOCAL_CLIENT, GOOGLE_CLIENT_SECRET: "made-up-local", KICKS_CURRENT_SEASON: recruitment.season, MEMBER_JOIN: localJoin(request) },
			{ hosts: [...LOOPBACK], allowHttp: true, visits: localVisits, ...localMyData() });
		// The staff page (/staff/): the same Google stand-in session as /my/.
		if (isStaffPath(url.pathname)) return handleStaff(request, { ...env, GOOGLE_CLIENT_ID: LOCAL_CLIENT, GOOGLE_CLIENT_SECRET: "made-up-local", KICKS_CURRENT_SEASON: recruitment.season },
			{ hosts: [...LOOPBACK], allowHttp: true });
		if (url.pathname.startsWith("/api/members/admin/")) return handleMembersAdmin(request, env, { signedInEmail: localSignIn, roleSeason: recruitment.season, players: LOCAL_PLAYERS });
		if (url.pathname.startsWith("/api/members/recovery/")) {
			return handleMembersRecovery(request, env, { signedInEmail: localSignIn, roleSeason: recruitment.season, recoveryUntil: localRecoveryUntil(request) });
		}
		if (url.pathname === "/api/recruit/admin/claim") return handleClaim(request, env, { signedInEmail: localSignIn, recoveryUntil: localRecoveryUntil(request) });
		if (url.pathname === "/api/recruit/admin/whoami") return handleWhoami(request, env, { signedInEmail: localSignIn });
		if (url.pathname.startsWith("/api/recruit/admin/")) {
			env = { ...env, MEMBER_JOIN: localJoin(request) };
			return handleRecruitAdmin(request, env, { signedInEmail: localSignIn, roleSeason: recruitment.season, players: LOCAL_PLAYERS });
		}
		if (url.pathname.startsWith("/api/recruit/")) return handleRecruit(request, env, { verifyTurnstile: standInTurnstile });
		if (request.method !== "GET" && request.method !== "HEAD") return new Response("not here", { status: 405 });
		// The player pages, with the made-up members' characters on them as anyone reads them.
		if (isPlayersPath(url.pathname)) return handlePlayers(request, { ...env, ASSETS: { fetch: page } }, localPlayerPages());
		return page(request);
	},
};
