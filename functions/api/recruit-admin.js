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
// Admin-2 (src/lib/application/selection.js decides who may do each one):
//   GET  /api/recruit/admin/staff?season=SP27                 staff and track leads (H, V)
//   POST /api/recruit/admin/lead        { season, memberId, track, on }               (H, V)
//   POST /api/recruit/admin/evaluator   { season, id, memberId, on }                  (H, V)
//   GET  /api/recruit/admin/evaluations?season=SP27&id=…      H/V all; an evaluator their own
//   POST /api/recruit/admin/evaluation  { season, id, track, kind, scores, overall, submit, rev }   (the evaluator)
//   POST /api/recruit/admin/evaluation/correct  { season, evaluationId, scores, overall, reason, rev } (H, V)
//   POST /api/recruit/admin/evaluation/finalize { season, evaluationId, rev }          (H, V)
//   GET  /api/recruit/admin/selection?season=SP27&id=…        proposals/final/answers, contacts
//   POST /api/recruit/admin/selection   { season, id, track, kind, value, seen }
//   POST /api/recruit/admin/contact     { season, id, track, kind, status }
//   GET  /api/recruit/admin/invite?season=SP27&id=…           an accepted player's one-time join link: can one be made, and how the
//                                                        one made stands, never the link itself (H; src/lib/members/invite.js)
//   POST /api/recruit/admin/invite/create { season, id, seen }   a new link, answered this once; the one on screen (`seen`) stops (H; only while MEMBER_JOIN is "on")
//   POST /api/recruit/admin/invite/cancel { season, id, seen }   (H)
// None of these return answers, and never returning players' opinions.
//
// Admin-3 (src/lib/application/intake.js; submitStaffApplication in submit.js):
//   GET  /api/recruit/admin/intake/form?season=SP27&form=…    the active form for a staff entry
//   POST /api/recruit/admin/intake      { season, form, version, idempotencyKey, answers, source, reason, applicantConfirmed, … }
//   POST /api/recruit/admin/intake/confirm  { season, id }                             (H, V, intake task)
//   POST /api/recruit/admin/correct     { season, id, questionId, value, reason }         (H, V)
//   POST /api/recruit/admin/link        { season, duplicateId, primaryId, reason }        (H, V)
//   POST /api/recruit/admin/unlink      { season, duplicateId, reason }                   (H, V)
//   POST /api/recruit/admin/withdraw    { season, id, channel, identityVerified }         (H, V, withdrawal task)
//   GET  /api/recruit/admin/retention?season=SP27              read-only list         (H)
//   POST /api/recruit/admin/retention/end  { season, date }    selection end, once    (H)
//   POST /api/recruit/admin/records/delete { season, id }      an application's evaluation and
//        contact records (and its evaluator / contact tasks) after selection end + 6 months;
//        the application and its selection records stay                              (H)
//   POST /api/recruit/admin/retention/activity-end { season, date }  activity end, once (H)
//   POST /api/recruit/admin/retention/delete { season, id }   delete an application past its
//        retention date (not accepted / withdrawn: selection end + 6 months; accepted:
//        activity end + 12 months), checked again inside the batch                   (H)
//
// Receipt e-mail (src/lib/application/receipt-mail.js):
//   GET  /api/recruit/admin/mail?season=SP27      sending state, counts, rows to check (H, V)
//   POST /api/recruit/admin/mail/resolve { season, outboxId, action: "sent"|"resend", seen, seenAttempt }  (H, V)
//   POST /api/recruit/admin/mail/resume  { season }    after a stop, once Google is signed in again (H)
//   POST /api/recruit/admin/mail/test    { season }    one test message to the caller's own address (H)
//
// While recovery is needed (recovery_state.needs_recovery_since, see src/lib/members/
// recovery.js) every route answers 503 recovery_needed, for every role.
//
// Routed on the live site by worker/members.js and on the test host by
// d1/members_test_worker.mjs, neither with any stand-in; on this computer the local
// Worker runs it against a local test database.
//
// Sign-in: by default the Cloudflare Access JWT, checked with accessEmail from league.js
// against this app's own audience (env.RECRUIT_ACCESS_AUD) and with no local stand-in.
// A Google session (own sign-in, src/lib/members/login.js) counts first, as the staff
// address it came through. The local Worker passes deps.signedInEmail instead; nothing
// else here reads a cookie or a header of its own to decide who someone is. Who may do what comes only from the
// kicks-members rows for the club's current semester (deps.roleSeason, else
// env.KICKS_CURRENT_SEASON) — never from the request. A failed lookup refuses (503).
//
// Every POST: same origin, X-Kicks-Recruit-Admin: 1, Sec-Fetch-Site same-origin when
// sent, JSON, at most ADMIN_MAX_BYTES. GETs refuse a cross-site Sec-Fetch-Site. Every
// answer is no-store. Answers and names are never logged.
import { accessEmail } from "./league.js";
import { staffSignIn, sameMember, memberJoinOpen } from "../../src/lib/members/login.js";
import { readLimited } from "./recruit.js";
import {
	SEASON_RE, loadAdminActor, permissionsOf, listSeasons, readStatus, changeStatus, readForm, publishForm,
	listApplications, readApplication, removeApplication,
} from "../../src/lib/application/admin.js";
import { decide } from "../../src/lib/members/authz.js";
import { recoveryNeeded } from "../../src/lib/members/recovery.js";
import {
	listStaff, setLead, setEvaluator, readEvaluations, saveOwnEvaluation, correctEvaluation, finalizeEvaluation,
	readSelection, recordSelection, addContact, readLeads,
} from "../../src/lib/application/selection.js";
import { ITEMS, KINDS, CRITERIA_VERSION, ANCHORS_STATUS } from "../../src/lib/application/criteria.js";
import { readInvite, createInvite, cancelInvite } from "../../src/lib/members/invite.js";
import { leaguePlayers } from "../../src/lib/members/join.js";
import { submitStaffApplication, presidentGuard, PresidentLost } from "../../src/lib/application/submit.js";
import { mailStatus, resolveReceipt, resumeSending, sendTest } from "../../src/lib/application/receipt-mail.js";
import {
	mayIntake, mayEnter, intakeForm, possibleDuplicates, confirmApplicant, correctAnswer, linkDuplicate, unlinkDuplicate, withdraw,
	setSelectionEnd, retentionList, chicagoToday, deleteRecords, setActivityEnd, retentionDelete,
} from "../../src/lib/application/intake.js";

const HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const json = (body, status = 200) => Response.json(body, { status, headers: HEADERS });
const refuse = (status, code) => json({ ok: false, code }, status);

/** Largest admin request (a whole form definition). */
export const ADMIN_MAX_BYTES = 131072;
const PREFIX = "/api/recruit/admin/";

/** The default sign-in: Access only, never a local stand-in. */
const accessOnly = (request, env) => accessEmail(request, { ...env, ACCESS_AUD: env?.RECRUIT_ACCESS_AUD }, null);

const STATUS_FOR = { no_member: 403, inactive: 403, no_permission: 403, unknown_action: 403, lookup_failed: 503 };

/** HTTP answer for a selection.js result. */
const OUTCOME = {
	saved: [200, null], applied: [200, null], no_change: [200, null],
	forbidden: [403, "no_permission"], invalid: [400, "bad_request"], not_found: [404, "not_found"],
	stale: [409, "stale"], locked: [409, "locked"], not_submitted: [409, "not_submitted"], not_accepted: [409, "not_accepted"],
	incomplete: [422, "incomplete"], not_board: [422, "not_board"], not_staff: [422, "not_staff"],
	withdrawn: [409, "withdrawn"], merged: [409, "merged"], not_staff_entry: [409, "not_staff_entry"],
	invalid_value: [422, "invalid_value"], self: [422, "self"], different_kind: [422, "different_kind"], conflict: [409, "conflict"],
	already_set: [409, "already_set"],
	not_player: [409, "not_player"], join_closed: [409, "join_closed"], other_season: [409, "other_season"], no_name: [409, "no_name"], same_member: [409, "same_member"],
	deleted: [200, null], has_duplicates: [409, "has_duplicates"], records_deleted: [409, "records_deleted"], no_end_date: [409, "no_end_date"], not_due: [409, "not_due"],
	unavailable: [503, "unavailable"], mail_stopped: [409, "mail_stopped"], mail_held: [409, "mail_held"], mail_off: [409, "mail_off"],
};
function outcome(r) {
	const result = typeof r === "string" ? { status: r } : r;
	const [status, code] = OUTCOME[result.status] ?? [503, "unavailable"];
	if (!code) return json({ ok: true, ...result, result: result.status });
	if (result.errors) return json({ ok: false, code, errors: result.errors }, status);
	return refuse(status, code);
}
const BODY_KEYS = {
	lead: ["season", "memberId", "track", "on"],
	evaluator: ["season", "id", "memberId", "on"],
	evaluation: ["season", "id", "track", "kind", "scores", "overall", "submit", "rev"],
	"evaluation/correct": ["season", "evaluationId", "scores", "overall", "reason", "rev"],
	"evaluation/finalize": ["season", "evaluationId", "rev"],
	selection: ["season", "id", "track", "kind", "value", "seen"],
	contact: ["season", "id", "track", "kind", "status"],
	"invite/create": ["season", "id", "seen"],
	"invite/cancel": ["season", "id", "seen"],
	"intake/confirm": ["season", "id"],
	correct: ["season", "id", "questionId", "value", "reason"],
	link: ["season", "duplicateId", "primaryId", "reason"],
	unlink: ["season", "duplicateId", "reason"],
	withdraw: ["season", "id", "channel", "identityVerified"],
	"retention/end": ["season", "date"],
	"records/delete": ["season", "id"],
	"retention/activity-end": ["season", "date"],
	"retention/delete": ["season", "id"],
	"mail/resolve": ["season", "outboxId", "action", "seen", "seenAttempt"],
	"mail/resume": ["season"],
	"mail/test": ["season"],
};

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

/**
 * Every write here is the president's alone (2026-12-22). Each batch a POST runs goes through
 * this: the president is checked again inside the batch itself (presidentGuard: still a usable
 * H with the address signed in with, no recovery), so a role taken away while the request was
 * on its way writes nothing. The guard's two statements are taken off the results again.
 */
function guardedDb(db, guard) {
	return new Proxy(db, {
		get(target, key) {
			if (key === "batch") return async (statements) => {
				try {
					return (await target.batch([guard.first, ...statements, guard.last])).slice(1, -1);
				} catch (e) {
					if (await guard.refused(e)) throw new PresidentLost();
					throw e;
				}
			};
			const value = target[key];
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/** Routes /api/recruit/admin/*. deps: { signedInEmail?(request, env), roleSeason?, players? (the local Worker's made-up list) }. */
export async function handleRecruitAdmin(request, env, deps = {}) {
	const url = new URL(request.url);
	const route = url.pathname.startsWith(PREFIX) ? url.pathname.slice(PREFIX.length) : null;
	const routes = {
		me: ["GET"], status: ["GET", "POST"], form: ["GET", "POST"], applications: ["GET"], application: ["GET"], delete: ["POST"],
		staff: ["GET"], lead: ["POST"], evaluator: ["POST"], evaluations: ["GET"], evaluation: ["POST"], "evaluation/correct": ["POST"],
		"evaluation/finalize": ["POST"], selection: ["GET", "POST"], contact: ["POST"],
		invite: ["GET"], "invite/create": ["POST"], "invite/cancel": ["POST"],
		"intake/form": ["GET"], intake: ["POST"], "intake/confirm": ["POST"], correct: ["POST"], link: ["POST"], unlink: ["POST"],
		withdraw: ["POST"], retention: ["GET"], "retention/end": ["POST"], "records/delete": ["POST"],
		"retention/activity-end": ["POST"], "retention/delete": ["POST"],
		mail: ["GET"], "mail/resolve": ["POST"], "mail/resume": ["POST"], "mail/test": ["POST"],
	};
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
		let db = env?.MEMBERS_DB;
		const roleSeason = deps.roleSeason ?? env?.KICKS_CURRENT_SEASON;
		if (!db || !SEASON_RE.test(roleSeason ?? "")) return refuse(503, "unavailable");

		// The Google session (own sign-in) first, then this app's Access token.
		const who = await staffSignIn(request, env, deps.signedInEmail ?? accessOnly);
		if (!who) return refuse(401, "signed_out");
		const email = who.email;
		if (await recoveryNeeded(db)) return refuse(503, "recovery_needed");
		let actor;
		try {
			actor = await loadAdminActor(db, email, roleSeason);
		} catch {
			return refuse(503, "unavailable");
		}
		if (!sameMember(who, actor)) return refuse(401, "signed_out");
		const gate = (action) => {
			const d = decide(actor, action);
			return d.allow ? null : refuse(STATUS_FOR[d.status] ?? 403, d.status === "lookup_failed" ? "unavailable" : "no_permission");
		};
		// Anything on these pages needs a STAFF role this semester.
		const staff = gate("applications.answers.read");
		if (staff) return staff;
		if (request.method === "POST") db = guardedDb(db, presidentGuard(db, { memberId: actor.memberId, email, roleSeason }));

		const season = body ? body.season : url.searchParams.get("season");
		if (typeof season !== "string" || !SEASON_RE.test(season)) return refuse(400, "bad_request");
		const seasons = await listSeasons(db);
		if (!seasons.includes(season)) return refuse(404, "not_found");

		if (route === "me") {
			const leads = await readLeads(db, roleSeason);
			const selectionCan = {
				assignEvaluators: decide(actor, "evaluations.assign").allow,
				manageLeads: decide(actor, "selection.leads.manage").allow,
				correctEvaluations: decide(actor, "evaluations.correct").allow,
				finalizeSelection: decide(actor, "selection.finalize").allow,
			};
			const evaluating = actor.roles.has("H") ? actor.assignments.filter((a) => a.kind === "evaluator").map((a) => a.scope) : [];
			const leadOf = Object.keys(leads).filter((t) => leads[t].includes(actor.memberId));
			const intakeCan = {
				intake: mayIntake(actor),
				correctMerge: decide(actor, "applications.correct_merge").allow,
				withdraw: decide(actor, "applications.withdraw").allow,
				retention: decide(actor, "recruitment.retention.manage").allow,
				mail: decide(actor, "recruitment.mail.manage").allow,
				mailAdmin: decide(actor, "recruitment.mail.admin").allow,
			};
			return json({ ok: true, season, seasons, roleSeason, memberId: actor.memberId, roles: [...actor.roles].sort(), can: permissionsOf(actor), selectionCan, intakeCan, evaluating, leadOf,
				criteria: { version: CRITERIA_VERSION, anchors: ANCHORS_STATUS, kinds: KINDS, items: ITEMS } });
		}

		if (body && Object.hasOwn(BODY_KEYS, route) && Object.keys(body).some((k) => !BODY_KEYS[route].includes(k))) return refuse(400, "bad_request");
		const ctx = { actor, roleSeason, season };
		if (route === "staff") {
			if (!decide(actor, "evaluations.assign").allow && !decide(actor, "selection.leads.manage").allow) return refuse(403, "no_permission");
			return json({ ok: true, staff: await listStaff(db, roleSeason) });
		}
		if (route === "lead") return outcome(await setLead(db, { ...ctx, memberId: body.memberId, track: body.track, on: body.on }));
		if (route === "evaluator") return outcome(await setEvaluator(db, { ...ctx, submissionId: body.id, memberId: body.memberId, on: body.on }));
		if (route === "evaluations") {
			const r = await readEvaluations(db, { ...ctx, submissionId: url.searchParams.get("id") });
			return r.status === "ok" ? json({ ok: true, ...r, status: undefined }) : outcome(r);
		}
		if (route === "evaluation") {
			return outcome(await saveOwnEvaluation(db, { ...ctx, submissionId: body.id, track: body.track, kind: body.kind, scores: body.scores, overall: body.overall, submit: body.submit ?? false, rev: body.rev ?? null }));
		}
		if (route === "evaluation/correct") return outcome(await correctEvaluation(db, { ...ctx, evaluationId: body.evaluationId, scores: body.scores, overall: body.overall, reason: body.reason, rev: body.rev }));
		if (route === "evaluation/finalize") return outcome(await finalizeEvaluation(db, { ...ctx, evaluationId: body.evaluationId, rev: body.rev }));
		if (route === "selection" && request.method === "GET") {
			const r = await readSelection(db, { ...ctx, submissionId: url.searchParams.get("id") });
			return r.status === "ok" ? json({ ok: true, ...r, status: undefined }) : outcome(r);
		}
		if (route === "selection") return outcome(await recordSelection(db, { ...ctx, submissionId: body.id, track: body.track, kind: body.kind, value: body.value, seen: body.seen }));
		if (route === "invite") {
			const r = await readInvite(db, { ...ctx, open: memberJoinOpen(env), submissionId: url.searchParams.get("id") });
			return r.status === "ok" ? json({ ok: true, ...r, status: undefined }) : outcome(r);
		}
		if (route === "invite/create") return outcome(await createInvite(db, { ...ctx, open: memberJoinOpen(env), submissionId: body.id, seen: body.seen ?? null, players: deps.players ?? await leaguePlayers(env.LEAGUE_DB) }));
		if (route === "invite/cancel") return outcome(await cancelInvite(db, { ...ctx, submissionId: body.id, seen: body.seen }));
		if (route === "intake/form") {
			if (!mayIntake(actor)) return refuse(403, "no_permission");
			const r = await intakeForm(db, season, url.searchParams.get("form"));
			return r ? json({ ok: true, ...r }) : refuse(404, "not_found");
		}
		if (route === "intake") {
			if (!mayIntake(actor)) return refuse(403, "no_permission");
			const r = await submitStaffApplication(db, body, { actor: actor.memberId, mayEnter: (tracks) => mayEnter(actor, tracks) });
			if (r.status !== 200) return json(r.body, r.status);
			// A possible duplicate (same e-mail, same kind of form) is only pointed out, never merged here.
			const saved = await db.prepare("SELECT submission_id FROM submissions WHERE reference = ?1").bind(r.body.reference).first();
			const dupes = saved ? await possibleDuplicates(db, season, saved.submission_id) : [];
			const hv = decide(actor, "applications.correct_merge").allow;
			return json({ ok: true, reference: r.body.reference, possibleDuplicates: hv ? dupes.map((d) => d.reference) : dupes.length });
		}
		if (route === "intake/confirm") return outcome(await confirmApplicant(db, { ...ctx, submissionId: body.id }));
		if (route === "correct") return outcome(await correctAnswer(db, { ...ctx, submissionId: body.id, questionId: body.questionId, value: body.value, reason: body.reason }));
		if (route === "link") return outcome(await linkDuplicate(db, { ...ctx, duplicateId: body.duplicateId, primaryId: body.primaryId, reason: body.reason }));
		if (route === "unlink") return outcome(await unlinkDuplicate(db, { ...ctx, duplicateId: body.duplicateId, reason: body.reason }));
		if (route === "withdraw") return outcome(await withdraw(db, { ...ctx, submissionId: body.id, channel: body.channel, identityVerified: body.identityVerified }));
		const today = deps.today ?? chicagoToday();
		if (route === "retention") {
			const r = await retentionList(db, { ...ctx, today });
			return r.status === "ok" ? json({ ok: true, ...r, status: undefined }) : outcome(r);
		}
		if (route === "retention/end") return outcome(await setSelectionEnd(db, { ...ctx, actorEmail: email, date: body.date, today }));
		if (route === "records/delete") return outcome(await deleteRecords(db, { ...ctx, actorEmail: email, submissionId: body.id, today }));
		if (route === "retention/activity-end") return outcome(await setActivityEnd(db, { ...ctx, actorEmail: email, date: body.date, today }));
		if (route === "retention/delete") return outcome(await retentionDelete(db, { ...ctx, actorEmail: email, submissionId: body.id, today }));
		if (route === "mail") {
			const denied = gate("recruitment.mail.manage");
			if (denied) return denied;
			return json({ ok: true, ...(await mailStatus(db, season, env)) });
		}
		if (route === "mail/resolve") {
			const denied = gate("recruitment.mail.manage");
			if (denied) return denied;
			return outcome(await resolveReceipt(db, { actor, season, outboxId: body.outboxId, action: body.action, seenStatus: body.seen, seenAttempt: body.seenAttempt ?? null }, env, deps));
		}
		if (route === "mail/resume") {
			const denied = gate("recruitment.mail.admin");
			if (denied) return denied;
			return outcome(await resumeSending(db, { actor }));
		}
		if (route === "mail/test") {
			const denied = gate("recruitment.mail.admin");
			if (denied) return denied;
			return outcome(await sendTest(db, { actor, signedInEmail: email }, env, deps));
		}
		if (route === "contact") return outcome(await addContact(db, { ...ctx, submissionId: body.id, track: body.track ?? null, kind: body.kind, status: body.status }));

		if (route === "status" && request.method === "GET") return json({ ok: true, ...(await readStatus(db, season)) });

		if (route === "status") {
			const denied = gate("recruitment.window.manage");
			if (denied) return denied;
			const { rev, ...changes } = body;
			delete changes.season;
			const r = await changeStatus(db, season, rev, changes);
			if (r.status === "saved") return json({ ok: true, ...(await readStatus(db, season)) });
			if (r.status === "stale") return json({ ok: false, code: "stale", ...(await readStatus(db, season)) }, 409);
			if (r.status === "no_window") return refuse(409, "no_window");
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
			if (!list) return refuse(400, "bad_request");
			const mine = new Set(actor.roles.has("H") ? actor.assignments.filter((a) => a.kind === "evaluator").map((a) => a.scope) : []);
			for (const a of list) a.evaluating = mine.has(`app:${a.id}`) || mine.has("*");
			return json({ ok: true, season, applications: list });
		}

		if (route === "application") {
			const r = await readApplication(db, season, url.searchParams.get("id"), actor);
			return r ? json({ ok: true, application: r }) : refuse(404, "not_found");
		}

		// delete
		const denied = gate("applications.delete");
		if (denied) return denied;
		if (Object.keys(body).some((k) => !["season", "id"].includes(k))) return refuse(400, "bad_request");
		const r = await removeApplication(db, season, body.id, { memberId: actor.memberId, email, roleSeason });
		if (r === "deleted" || r === "no_change") return json({ ok: true, result: r });
		if (r === "stale") return refuse(409, "stale");
		if (r === "has_duplicates") return refuse(409, "has_duplicates");
		return refuse(r === "invalid" ? 400 : 404, r === "invalid" ? "bad_request" : "not_found");
	} catch (e) {
		if (e instanceof PresidentLost) return refuse(409, "stale");
		// A write that passed its check just before the application's records were removed
		// is stopped by a 0008 trigger: say so instead of "unavailable".
		if (String(e?.message ?? "").includes("records_deleted")) return refuse(409, "records_deleted");
		return refuse(503, "unavailable");
	}
}
