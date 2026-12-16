// /api/recruit/admin/* — the recruiting admin page's server side (Recruitment Admin-1).
//
//   GET  /api/recruit/admin/me?season=SP27              who is signed in and what they may do
//   GET  /api/recruit/admin/status?season=SP27          switches, windows, form versions, counts (STAFF)
//   POST /api/recruit/admin/status   { season, rev, paused?, openFieldPhase?, windows? }   (H, V)
//   GET  /api/recruit/admin/form?season=SP27&form=new_player   the active definition (H)
//   POST /api/recruit/admin/form     { season, form, baseVersion, definition }            (H)
//   GET  /api/recruit/admin/applications?season=SP27[&form=…]  the list (STAFF)
//   GET  /api/recruit/admin/application?season=SP27&id=…       one, cut to what this person may read
//   POST /api/recruit/admin/delete   { season, id }                                        (H)
//
// NOT CONNECTED: worker/index.js does not import this file; it runs only behind
// d1/recruit_local_worker.mjs on this computer, against a local test database.
//
// Sign-in: by default the Cloudflare Access JWT, checked with accessEmail from league.js
// against this app's own audience (env.RECRUIT_ACCESS_AUD) and with no local stand-in.
// The local Worker passes deps.signedInEmail instead; nothing here reads a cookie or a
// header of its own to decide who someone is. Who may do what comes only from the
// kicks-members rows for the club's current semester (deps.roleSeason, else
// env.KICKS_CURRENT_SEASON) — never from the request. A failed lookup refuses (503).
//
// Every POST: same origin, X-Kicks-Recruit-Admin: 1, Sec-Fetch-Site same-origin when
// sent, JSON, at most ADMIN_MAX_BYTES. GETs refuse a cross-site Sec-Fetch-Site. Every
// answer is no-store. Answers and names are never logged.
import { accessEmail } from "./league.js";
import { readLimited } from "./recruit.js";
import {
	SEASON_RE, loadAdminActor, permissionsOf, listSeasons, readStatus, changeStatus, readForm, publishForm,
	listApplications, readApplication, removeApplication,
} from "../../src/lib/application/admin.js";
import { decide } from "../../src/lib/members/authz.js";

const HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const json = (body, status = 200) => Response.json(body, { status, headers: HEADERS });
const refuse = (status, code) => json({ ok: false, code }, status);

/** Largest admin request (a whole form definition). */
export const ADMIN_MAX_BYTES = 131072;
const PREFIX = "/api/recruit/admin/";

/** The default sign-in: Access only, never a local stand-in. */
const accessOnly = (request, env) => accessEmail(request, { ...env, ACCESS_AUD: env?.RECRUIT_ACCESS_AUD }, null);

const STATUS_FOR = { no_member: 403, inactive: 403, no_permission: 403, unknown_action: 403, lookup_failed: 503 };

async function readJson(request) {
	if (!/^application\/json(\s*;|$)/i.test(request.headers.get("Content-Type") ?? "")) return { error: refuse(415, "bad_request") };
	const read = await readLimited(request, ADMIN_MAX_BYTES);
	if (read.error === "too_large") return { error: refuse(413, "too_large") };
	if (read.error) return { error: refuse(400, "bad_request") };
	try {
		const body = JSON.parse(read.text);
		if (!body || typeof body !== "object" || Array.isArray(body)) return { error: refuse(400, "bad_request") };
		return { body };
	} catch {
		return { error: refuse(400, "bad_request") };
	}
}

/** Routes /api/recruit/admin/*. deps: { signedInEmail?(request, env), roleSeason? }. */
export async function handleRecruitAdmin(request, env, deps = {}) {
	const url = new URL(request.url);
	const route = url.pathname.startsWith(PREFIX) ? url.pathname.slice(PREFIX.length) : null;
	const routes = { me: ["GET"], status: ["GET", "POST"], form: ["GET", "POST"], applications: ["GET"], application: ["GET"], delete: ["POST"] };
	if (!route || !Object.hasOwn(routes, route)) return refuse(404, "not_found");
	if (!routes[route].includes(request.method)) return refuse(405, "method");
	try {
		const site = request.headers.get("Sec-Fetch-Site");
		if (site && site !== "same-origin") return refuse(403, "forbidden");
		let body = null;
		if (request.method === "POST") {
			if (request.headers.get("Origin") !== url.origin || request.headers.get("X-Kicks-Recruit-Admin") !== "1") return refuse(403, "forbidden");
			const read = await readJson(request);
			if (read.error) return read.error;
			body = read.body;
		}
		const db = env?.MEMBERS_DB;
		const roleSeason = deps.roleSeason ?? env?.KICKS_CURRENT_SEASON;
		if (!db || !SEASON_RE.test(roleSeason ?? "")) return refuse(503, "unavailable");

		const email = await (deps.signedInEmail ?? accessOnly)(request, env);
		if (!email) return refuse(401, "signed_out");
		let actor;
		try {
			actor = await loadAdminActor(db, email, roleSeason);
		} catch {
			return refuse(503, "unavailable");
		}
		const gate = (action) => {
			const d = decide(actor, action);
			return d.allow ? null : refuse(STATUS_FOR[d.status] ?? 403, d.status === "lookup_failed" ? "unavailable" : "no_permission");
		};
		// Anything on these pages needs a STAFF role this semester.
		const staff = gate("applications.answers.read");
		if (staff) return staff;

		const season = body ? body.season : url.searchParams.get("season");
		if (typeof season !== "string" || !SEASON_RE.test(season)) return refuse(400, "bad_request");
		const seasons = await listSeasons(db);
		if (!seasons.includes(season)) return refuse(404, "not_found");

		if (route === "me") return json({ ok: true, season, seasons, roleSeason, roles: [...actor.roles].sort(), can: permissionsOf(actor) });

		if (route === "status" && request.method === "GET") return json({ ok: true, ...(await readStatus(db, season)) });

		if (route === "status") {
			const denied = gate("recruitment.window.manage");
			if (denied) return denied;
			const { rev, ...changes } = body;
			delete changes.season;
			const r = await changeStatus(db, season, rev, changes);
			if (r.status === "saved") return json({ ok: true, ...(await readStatus(db, season)) });
			if (r.status === "stale") return json({ ok: false, code: "stale", ...(await readStatus(db, season)) }, 409);
			return refuse(r.status === "not_found" ? 404 : 400, r.status === "not_found" ? "not_found" : "bad_request");
		}

		if (route === "form") {
			const denied = gate("recruitment.form.edit");
			if (denied) return denied;
			const form = body ? body.form : url.searchParams.get("form");
			if (request.method === "GET") {
				const r = await readForm(db, season, form);
				return r ? json({ ok: true, ...r }) : refuse(404, "not_found");
			}
			if (Object.keys(body).some((k) => !["season", "form", "baseVersion", "definition"].includes(k))) return refuse(400, "bad_request");
			const r = await publishForm(db, season, form, body.baseVersion, body.definition);
			if (r.status === "published") return json({ ok: true, version: r.version, warnings: r.warnings });
			if (r.status === "invalid") return json({ ok: false, code: "invalid", errors: r.errors }, 422);
			if (r.status === "locked") return refuse(409, "locked");
			if (r.status === "stale") return refuse(409, "stale");
			return refuse(404, "not_found");
		}

		if (route === "applications") {
			const form = url.searchParams.get("form") || null;
			const list = await listApplications(db, season, form);
			return list ? json({ ok: true, season, applications: list }) : refuse(400, "bad_request");
		}

		if (route === "application") {
			const r = await readApplication(db, season, url.searchParams.get("id"), actor);
			return r ? json({ ok: true, application: r }) : refuse(404, "not_found");
		}

		// delete
		const denied = gate("applications.delete");
		if (denied) return denied;
		if (Object.keys(body).some((k) => !["season", "id"].includes(k))) return refuse(400, "bad_request");
		const r = await removeApplication(db, season, body.id);
		if (r === "deleted" || r === "no_change") return json({ ok: true, result: r });
		return refuse(r === "invalid" ? 400 : 404, r === "invalid" ? "bad_request" : "not_found");
	} catch {
		return refuse(503, "unavailable");
	}
}
