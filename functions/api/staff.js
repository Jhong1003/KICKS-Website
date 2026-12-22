// /api/staff/* — the staff page's work lists (src/lib/staff/board.js, migrations-members/
// 0013_staff_board.sql). Signed in with the club's Google sign-in only (the session cookie);
// who may do what comes from the members rows of the server's current semester
// (KICKS_CURRENT_SEASON) on every request, never from the request.
//
//   GET  /api/staff/board          everything the page shows (any staff role this semester)
//   POST /api/staff/task/add       { clientId, role, area, title, repeat, due? }
//   POST /api/staff/task/check     { task, from }
//   POST /api/staff/task/edit      { task, rev, title, due }          president
//   POST /api/staff/task/repeat    { task, rev, repeat }
//   POST /api/staff/task/delete    { task, rev }                       president
//   POST /api/staff/note/add       { clientId, task, body }
//   POST /api/staff/note/edit      { note, rev, body }
//   POST /api/staff/note/delete    { note, rev }
//   POST /api/staff/decision/add   { clientId, meetingOn, topic|item, body, role|null, due? }  (president)
//   POST /api/staff/decision/delete { decision, rev }  (president)
//   POST /api/staff/poll/add       { clientId, kind: choice|time, title, options, closes|null, toAgenda }
//   POST /api/staff/poll/vote      { poll, picks }   ([] takes the vote back)
//   POST /api/staff/poll/reason    { poll, reason }  ("" removes it)
//   POST /api/staff/poll/close     { poll, rev }     (its maker or the president)
//   POST /api/staff/meeting/next   { meeting|null, rev, date|null, time|null }  (president)
//   POST /api/staff/meeting/start  { meeting|null, rev }  (president)
//   POST /api/staff/meeting/end    { meeting, rev }       (president)
//   POST /api/staff/agenda/add     { clientId, title, ask }
//   POST /api/staff/agenda/ask     { item, ask }          (who put it there, or the president)
//   POST /api/staff/agenda/answer  { item, body }         ("" takes it back)
//   POST /api/staff/agenda/remove  { item, rev }          (who put it there, or the president)
//   POST /api/staff/agenda/talk    { item, rev, talk }    (president)
//   POST /api/staff/prep/add       { clientId, role, body }  (president)
//   POST /api/staff/prep/done      { prep, done }
//   POST /api/staff/prep/remove    { prep, rev }          (president)
//   POST /api/staff/settled/add    { clientId, on, body } (president: 확정 사항 직접 적기)
//   POST /api/staff/settled/delete { settled, rev }       (president)
//   POST /api/staff/template/save  { template|null, rev|clientId, name, items } (president)
//   POST /api/staff/template/delete { template, rev }     (president)
//   POST /api/staff/event/add      { clientId, template, rev, name, on } (president)
//   POST /api/staff/area/add       { role, name }
//   POST /api/staff/area/rename    { area, from, name }                president
//   POST /api/staff/handover       { role, rev, what, links, contacts }
//   POST /api/staff/links          { rev, links }                      president
//   GET  /api/staff/settle/people  members who can be put in a settlement (정산; src/lib/staff/settle.js)
//   POST /api/staff/settle/add     { clientId, title, spentOn, payNote|null, shares: [{ member, cents }] }
//   POST /api/staff/settle/edit    { settle, rev, title, spentOn, payNote|null }
//   POST /api/staff/settle/share-add { settle, rev, shares: [{ member, cents }] }
//   POST /api/staff/settle/amount  { share, rev, cents }
//   POST /api/staff/settle/pay     { share, rev }
//   POST /api/staff/settle/unpay   { share, rev }
//   POST /api/staff/settle/refund  { share, rev, cents }
//   POST /api/staff/settle/remove  { share, rev }
//   POST /api/staff/settle/cancel  { settle, rev }
//   POST /api/staff/settle/reject  { report, reason }
//   (each settlement: its registrant while staff, then the president; nobody else sees it)
//
// Off (404) unless the Google sign-in is on, and only on kicksuiuc.com / www over https.
// POSTs: same origin, X-Kicks-Staff: 1, Sec-Fetch-Site same-origin when sent, JSON, at most
// STAFF_MAX_BYTES. Answers: 401 signed_out · 403 not_staff / forbidden · 404 not_found ·
// 409 changed / conflict / taken · 400 bad_request · 503 unavailable. Every answer no-store.
import { loginEnabled, signedInMember } from "../../src/lib/members/login.js";
import { LOGIN_HOSTS } from "./auth.js";
import { readLimited } from "./recruit.js";
import { loadStaff, readBoard, addTask, checkTask, editTask, setRepeat, deleteTask, addNote, editNote, addArea, renameArea, saveHandover, saveClubLinks, addDecision, deleteDecision, addPoll, votePoll, pollReason, closePoll,
	setMeeting, startMeeting, endMeeting, addAgenda, askAgenda, answerAgenda, removeAgenda, talkAgenda, addPrep, donePrep, removePrep, addSettled, deleteSettled, saveTemplate, deleteTemplate, addEvent } from "../../src/lib/staff/board.js";
import { settlePeople, readSettlements, addSettlement, editSettlement, addShares, shareAmount, payShare, unpayShare, refundShare, removeShare, cancelSettlement, rejectReport } from "../../src/lib/staff/settle.js";

const HEADERS = {
	"Cache-Control": "private, no-store",
	"X-Content-Type-Options": "nosniff",
	"X-Robots-Tag": "noindex, nofollow",
	"X-Frame-Options": "DENY",
	"Referrer-Policy": "no-referrer",
};
const json = (body, status = 200) => Response.json(body, { status, headers: HEADERS });
const refuse = (status, code) => json({ ok: false, code }, status);
export const STAFF_MAX_BYTES = 16384;
const SEASON = /^(SP|FA)\d\d$/;

export const isStaffPath = (pathname) => pathname.startsWith("/api/staff/");

const WRITES = {
	"task/add": addTask, "task/check": checkTask, "task/edit": editTask, "task/repeat": setRepeat, "task/delete": deleteTask,
	"note/add": addNote, "note/edit": editNote, "note/delete": (db, me, b, now) => editNote(db, me, b, now, true),
	"area/add": addArea, "area/rename": renameArea, "handover": saveHandover, "links": saveClubLinks,
	"decision/add": addDecision, "decision/delete": deleteDecision,
	"poll/add": addPoll, "poll/vote": votePoll, "poll/reason": pollReason, "poll/close": closePoll,
	"meeting/next": setMeeting, "meeting/start": startMeeting, "meeting/end": endMeeting,
	"agenda/add": addAgenda, "agenda/ask": askAgenda, "agenda/answer": answerAgenda, "agenda/remove": removeAgenda, "agenda/talk": talkAgenda,
	"prep/add": addPrep, "prep/done": donePrep, "prep/remove": removePrep, "settled/add": addSettled, "settled/delete": deleteSettled, "template/save": saveTemplate, "template/delete": deleteTemplate, "event/add": addEvent,
	"settle/add": addSettlement, "settle/edit": editSettlement, "settle/share-add": addShares, "settle/amount": shareAmount, "settle/pay": payShare,
	"settle/unpay": unpayShare, "settle/refund": refundShare, "settle/remove": removeShare, "settle/cancel": cancelSettlement, "settle/reject": rejectReport,
};
const READS = new Set(["board", "settle/people"]);
const STATUS = { has_report: 409, has_refund: 409, too_much: 409, closed: 409, decided: 409, not_started: 409, not_voted: 409, forbidden: 403, not_found: 404, changed: 409, conflict: 409, taken: 409, bad_request: 400, unavailable: 503 };

/** deps: { hosts?, allowHttp?, now? } — stand-ins for tests and the local Worker. */
export async function handleStaff(request, env, deps = {}) {
	const url = new URL(request.url);
	const path = url.pathname.slice("/api/staff/".length);
	const isRead = READS.has(path);
	if (!loginEnabled(env) || !(deps.hosts ?? LOGIN_HOSTS).includes(url.hostname) || (url.protocol !== "https:" && !deps.allowHttp)
		|| !(isRead || Object.hasOwn(WRITES, path))) return refuse(404, "not_found");
	if (request.method !== (isRead ? "GET" : "POST")) return refuse(405, "method");
	const site = request.headers.get("Sec-Fetch-Site");
	if (site && site !== "same-origin") return refuse(403, "forbidden");
	if (url.search) return refuse(400, "bad_request");
	if (!isRead && !(request.headers.get("Origin") === url.origin && request.headers.get("X-Kicks-Staff") === "1")) return refuse(403, "forbidden");
	const season = env.KICKS_CURRENT_SEASON, db = env.MEMBERS_DB;
	if (!SEASON.test(season ?? "") || !db) return refuse(503, "unavailable");
	const clock = () => (typeof deps.now === "function" ? deps.now() : deps.now ?? Date.now());
	try {
		let body;
		if (!isRead) {
			if ((request.headers.get("Content-Type") ?? "").split(";")[0].trim().toLowerCase() !== "application/json") return refuse(415, "bad_request");
			const raw = await readLimited(request, STAFF_MAX_BYTES);
			if (raw.error) return refuse(raw.error === "too_large" ? 413 : 400, raw.error);
			try { body = JSON.parse(raw.text); } catch { return refuse(400, "bad_request"); }
			if (!body || typeof body !== "object" || Array.isArray(body)) return refuse(400, "bad_request");
		}
		const who = await signedInMember(request, env, clock());
		if (!who) return refuse(401, "signed_out");
		const me = await loadStaff(db, who.memberId, season);
		if (!me) return refuse(403, "not_staff");
		if (path === "settle/people") {
			const p = await settlePeople(db, me);
			return p.status === "ok" ? json({ ok: true, people: p.people }) : refuse(STATUS[p.status] ?? 500, p.status);
		}
		if (isRead) {
			// My own settlements (정산) first: readBoard checks last that I am still staff.
			const settlements = await readSettlements(db, me);
			const board = await readBoard(db, me, clock());
			return board.status === "ok" ? json({ ok: true, ...board, settlements }) : refuse(403, "not_staff");
		}
		const r = await WRITES[path](db, me, body, clock());
		if (r.status === "ok") { const { status, ...rest } = r; return json({ ok: true, ...rest }); }
		return refuse(STATUS[r.status] ?? 400, r.status);
	} catch {
		return refuse(503, "unavailable");
	}
}
