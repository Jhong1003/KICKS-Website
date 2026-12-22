// The staff page's work lists (migrations-members/0013_staff_board.sql), on the members
// database. Who may do what, decided from the rows on every request and checked again inside
// every write statement, so a role taken away while a request is on its way changes nothing:
//
//   read everything          anyone holding a staff role this semester (H V MD TR TD PR CL MM)
//   add a task, tick it, set its repeat, add a note, add an area, write the handover note
//                            the role itself, or the president (H) for any role
//   task title and due date, delete a task, rename an area, the club's shared links
//                            the president only
//   edit or remove a note    whoever wrote it, or the president
//   make a poll, vote, leave a reason (migrations-members/0015_staff_polls.sql)
//                            anyone holding a staff role this semester
//   close a poll early       whoever made it (while still staff), or the president
//   write or remove a meeting decision (migrations-members/0014_staff_decisions.sql)
//                            the president only; a decision with a role makes that role's task
//
// A role's work belongs to the role, not to a person or a semester. Dates are Chicago dates.
// Every function takes a D1 database (prepare/bind/first/all/run, batch) and returns
// { status, ... }: "ok" for done, otherwise a code the API turns into an answer.

export const ROLE_CODES = Object.freeze(["H", "V", "MD", "TR", "TD", "PR", "CL", "MM"]);
export const ROLE_NAMES = Object.freeze({ H: "회장", V: "부회장", MD: "경기운영팀장", TR: "재무장", TD: "기술개발팀장", PR: "PR 매니저", CL: "Club 매니저", MM: "Match 매니저" });
export const REPEATS = Object.freeze(["week", "month", "semester"]);
/** A task added without a due date is due this many days later (only the president sets dates). */
export const DEFAULT_DUE_DAYS = 7;
export const LIMITS = Object.freeze({ pollTitle: 60, option: 40, options: 12, reason: 80, topic: 40, decision: 80, title: 80, note: 500, area: 30, what: 2000, links: 12, linkName: 40, url: 300, contacts: 12, contactPart: 60, clubLinks: 8 });

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CLIENT_ID = /^[0-9a-f]{32}$/;
const isClientId = (x) => typeof x === "string" && CLIENT_ID.test(x);
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const writeId = () => crypto.randomUUID().replaceAll("-", "");

/** Today's date in Chicago, "YYYY-MM-DD". */
export const chicagoDate = (ms) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date(ms));

/** A date plus days, both "YYYY-MM-DD" (calendar arithmetic, no time zone). */
export function addDays(date, days) {
	const d = new Date(`${date}T12:00:00Z`);
	d.setUTCDate(d.getUTCDate() + days);
	return d.toISOString().slice(0, 10);
}

/** A real calendar date, "YYYY-MM-DD", between 2020 and 2100. */
export function validDate(s) {
	if (typeof s !== "string" || !DATE.test(s)) return false;
	const d = new Date(`${s}T12:00:00Z`);
	return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s && s >= "2020-01-01" && s <= "2100-12-31";
}

/**
 * The next round's due date. A week or a month after; a semester is spring → fall (+7
 * months) or fall → spring (+5), as the club's semesters fall. A month that is shorter
 * keeps the last day (Jan 31 → Feb 28).
 */
export function nextDue(due, repeat) {
	if (repeat === "week") return addDays(due, 7);
	const [y, m, d] = due.split("-").map(Number);
	const months = repeat === "month" ? 1 : m <= 6 ? 7 : 5;
	const total = (m - 1) + months, ny = y + Math.floor(total / 12), nm = total % 12;
	const last = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
	return `${ny}-${String(nm + 1).padStart(2, "0")}-${String(Math.min(d, last)).padStart(2, "0")}`;
}

/** Text as stored: NFC, single spaces, trimmed, no control or invisible characters; null when empty, too long or not text. */
export function cleanLine(s, max) {
	if (typeof s !== "string") return null;
	const t = s.normalize("NFC").replace(/[\t ]+/g, " ").trim();
	if (!t || [...t].length > max || /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/.test(t)) return null;
	return t;
}
/** Several lines (the handover's 하는 일): each line cleaned, empty ones dropped. "" is allowed. */
export function cleanLines(s, max) {
	if (typeof s !== "string") return null;
	const lines = s.normalize("NFC").split(/\r?\n/).map((l) => l.replace(/[\t ]+/g, " ").trim()).filter(Boolean);
	if (lines.some((l) => /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/.test(l))) return null;
	const t = lines.join("\n");
	return [...t].length > max ? null : t;
}
/** A link the page may open: http(s) only, no credentials, at most LIMITS.url. Returns it as typed, or null. */
export function cleanUrl(s) {
	const t = cleanLine(s, LIMITS.url);
	if (!t) return null;
	let u;
	try { u = new URL(t); } catch { return null; }
	if (!["https:", "http:"].includes(u.protocol) || u.username || u.password || !u.hostname.includes(".")) return null;
	return u.href;
}

/**
 * The rows that let a member write for `roles` (a role list, H always added by the caller
 * where the president may act): not purged, active this semester, holding one of them now.
 * Used inside every write as a WHERE condition, with ?1 = member, ?2 = season.
 */
const holds = (roles) => `EXISTS (SELECT 1 FROM members hm
	JOIN member_terms ht ON ht.member_id = hm.member_id AND ht.season = ?2 AND ht.status = 'active'
	JOIN role_grants hg ON hg.member_id = hm.member_id AND hg.season = ?2 AND hg.revoked_at IS NULL AND hg.role IN (${roles.map((r) => `'${r}'`).join(", ")})
	WHERE hm.member_id = ?1 AND hm.purged_at IS NULL)`;
/** May write for the role in the SQL expression `roleExpr` (the role itself or H). */
const holdsRoleOf = (roleExpr) => `EXISTS (SELECT 1 FROM members hm
	JOIN member_terms ht ON ht.member_id = hm.member_id AND ht.season = ?2 AND ht.status = 'active'
	JOIN role_grants hg ON hg.member_id = hm.member_id AND hg.season = ?2 AND hg.revoked_at IS NULL AND (hg.role = 'H' OR hg.role = ${roleExpr})
	WHERE hm.member_id = ?1 AND hm.purged_at IS NULL)`;

/**
 * Who is asking: their staff roles this semester, or null when they hold none (an
 * ordinary member, inactive, purged). Reads the same rows the writes check.
 */
export async function loadStaff(db, memberId, season) {
	const me = await db.prepare(`SELECT m.member_id, m.display_name FROM members m
		JOIN member_terms t ON t.member_id = m.member_id AND t.season = ?2 AND t.status = 'active'
		WHERE m.member_id = ?1 AND m.purged_at IS NULL`).bind(memberId, season).first();
	if (!me) return null;
	const { results } = await db.prepare("SELECT role FROM role_grants WHERE member_id = ?1 AND season = ?2 AND revoked_at IS NULL").bind(memberId, season).all();
	const roles = ROLE_CODES.filter((r) => results.some((x) => x.role === r));
	return roles.length ? { memberId: me.member_id, name: me.display_name, roles, season } : null;
}
const isH = (me) => me.roles.includes("H");
/** The role or the president. */
export const canWork = (me, role) => isH(me) || me.roles.includes(role);

/** Everything the page shows, for any staff member. */
export async function readBoard(db, me, now) {
	const s = me.season;
	const [people, areas, tasks, notes, handover, links, decisions, polls, votes] = await Promise.all([
		db.prepare(`SELECT g.role, m.member_id, m.display_name FROM role_grants g
			JOIN members m ON m.member_id = g.member_id AND m.purged_at IS NULL
			JOIN member_terms t ON t.member_id = m.member_id AND t.season = ?1 AND t.status = 'active'
			WHERE g.season = ?1 AND g.revoked_at IS NULL ORDER BY m.display_name`).bind(s).all(),
		db.prepare("SELECT area_id, role, name FROM staff_areas ORDER BY area_id").all(),
		db.prepare(`SELECT task_id, role, area_id, title, due, repeat, status, done_at, done_by, created_at, created_by, spawned_from, rev, decision_id
			FROM staff_tasks WHERE deleted_at IS NULL ORDER BY due, task_id`).all(),
		db.prepare(`SELECT n.note_id, n.task_id, n.body, n.by_member, n.at, n.edited_at, n.rev FROM staff_task_notes n
			JOIN staff_tasks k ON k.task_id = n.task_id AND k.deleted_at IS NULL
			WHERE n.deleted_at IS NULL ORDER BY n.note_id DESC`).all(),
		db.prepare("SELECT role, what, links, contacts, rev FROM staff_handover").all(),
		db.prepare("SELECT links, rev FROM staff_club_links WHERE id = 1").first(),
		db.prepare(`SELECT decision_id, meeting_on, topic, body, role, created_by, rev FROM staff_decisions
			WHERE deleted_at IS NULL ORDER BY meeting_on DESC, decision_id`).all(),
		db.prepare("SELECT poll_id, kind, title, options, closes_at, to_agenda, created_by, closed_at, rev FROM staff_polls ORDER BY poll_id DESC").all(),
		db.prepare("SELECT poll_id, member_id, picks, reason FROM staff_poll_votes ORDER BY at").all(),
	]);
	// Names of everyone named on the page (people now, and whoever wrote or ticked something).
	const ids = new Set([...tasks.results.flatMap((t) => [t.done_by, t.created_by]), ...notes.results.map((n) => n.by_member), ...polls.results.map((p) => p.created_by), ...votes.results.map((v) => v.member_id)].filter((x) => x && x !== "setup"));
	const names = {};
	for (const p of people.results) names[p.member_id] = p.display_name;
	const missing = [...ids].filter((id) => !(id in names));
	for (let i = 0; i < missing.length; i += 50) {
		const part = missing.slice(i, i + 50);
		const { results } = await db.prepare(`SELECT member_id, display_name FROM members WHERE member_id IN (${part.map((_, j) => `?${j + 1}`).join(", ")})`).bind(...part).all();
		for (const r of results) names[r.member_id] = r.display_name; // null after a purge: the page shows "지난 운영진"
	}
	// The president's numbers last, right before answering, with H checked again in their batch;
	// a president who lost the role meanwhile gets neither the numbers nor H in `me`.
	let trial = isH(me) ? await trialNumbers(db, me, now) : null;
	// Still staff once everything is read? A role taken away meanwhile shows in the answer, and
	// someone left with none gets nothing (the API answers not_staff).
	const fresh = await loadStaff(db, me.memberId, me.season);
	if (!fresh) return { status: "not_staff" };
	me = { ...me, roles: fresh.roles };
	if (!isH(me)) trial = null;
	return {
		status: "ok",
		today: chicagoDate(now),
		me: { memberId: me.memberId, name: me.name, roles: me.roles },
		roles: ROLE_CODES.map((code) => ({ code, name: ROLE_NAMES[code], people: people.results.filter((p) => p.role === code).map((p) => ({ id: p.member_id, name: p.display_name })) })),
		names,
		areas: areas.results.map((a) => ({ id: a.area_id, role: a.role, name: a.name })),
		tasks: tasks.results.map((t) => ({ id: t.task_id, role: t.role, area: t.area_id, title: t.title, due: t.due, repeat: t.repeat, status: t.status,
			doneAt: t.done_at, doneBy: t.done_by, createdAt: t.created_at, createdBy: t.created_by, next: tasks.results.find((x) => x.spawned_from === t.task_id)?.task_id ?? null, rev: t.rev, decision: t.decision_id ?? null })),
		notes: notes.results.map((n) => ({ id: n.note_id, task: n.task_id, body: n.body, by: n.by_member, at: n.at, edited: !!n.edited_at, rev: n.rev })),
		handover: Object.fromEntries(handover.results.map((h) => [h.role, { what: h.what, links: JSON.parse(h.links), contacts: JSON.parse(h.contacts), rev: h.rev }])),
		clubLinks: links ? { links: JSON.parse(links.links), rev: links.rev } : { links: [], rev: 0 },
		decisions: decisions.results.map((d) => ({ id: d.decision_id, meetingOn: d.meeting_on, topic: d.topic, body: d.body, role: d.role,
			task: tasks.results.find((t) => t.decision_id === d.decision_id)?.task_id ?? null, rev: d.rev })),
		polls: polls.results.map((p) => ({ id: p.poll_id, kind: p.kind, title: p.title, options: JSON.parse(p.options), closes: p.closes_at ? chicagoMinute(Date.parse(p.closes_at)) : null, toAgenda: !!p.to_agenda,
			by: p.created_by, closed: !pollOpen(p, now), rev: p.rev,
			votes: votes.results.filter((v) => v.poll_id === p.poll_id).map((v) => ({ by: v.member_id, picks: JSON.parse(v.picks), reason: v.reason })) })),
		...(trial ? { trial } : {}),
	};
}

/** Monday of a date's week ("YYYY-MM-DD"); a week runs Monday to Sunday. */
export const weekOf = (date) => addDays(date, -((new Date(`${date}T12:00:00Z`).getUTCDay() + 6) % 7));
export const TRIAL_WEEKS = 6;

/**
 * The trial's numbers for the president (planning doc 5-11 §3), counted from the rows, never
 * typed: per week (Monday–Sunday, Chicago), of the tasks finished that week how many by their
 * due date; how many roles ticked a task of their own; how many times the president ticked or
 * changed another role's task (for_other: done, reopen, edit). Plus tasks past due right now.
 */
export async function trialNumbers(db, me, now) {
	const today = chicagoDate(now), thisWeek = weekOf(today);
	const oldest = addDays(thisWeek, -7 * (TRIAL_WEEKS - 1));
	// One batch: one consistent moment, and H checked again in it (a president who loses the
	// role while this runs gets no numbers).
	const [guard, first, done, log, late] = await db.batch([
		db.prepare(`SELECT ${holds(["H"])} AS ok`).bind(me.memberId, me.season),
		db.prepare("SELECT min(at) AS at FROM staff_task_log"),
		db.prepare(`SELECT done_at, due FROM staff_tasks WHERE deleted_at IS NULL AND status = 'done' AND done_at >= ?1`).bind(`${addDays(oldest, -1)}T00:00:00Z`),
		db.prepare("SELECT kind, role, for_other, at FROM staff_task_log WHERE at >= ?1").bind(`${addDays(oldest, -1)}T00:00:00Z`),
		db.prepare("SELECT count(*) AS n FROM staff_tasks WHERE deleted_at IS NULL AND status = 'open' AND due < ?1").bind(today),
	]);
	if (!guard.results[0]?.ok) return null;
	// Only weeks since the page's first recorded task (the trial's start), at most TRIAL_WEEKS.
	const firstAt = first.results[0]?.at;
	const start = firstAt ? weekOf(chicagoDate(Date.parse(firstAt))) : null;
	const weeks = start ? Array.from({ length: TRIAL_WEEKS }, (_, i) => addDays(thisWeek, -7 * (TRIAL_WEEKS - 1 - i))).filter((w) => w >= start) : [];
	const rows = weeks.map((w) => ({ week: w, done: 0, onTime: 0, selfRoles: 0, forOther: 0 }));
	const at = (w) => rows.find((r) => r.week === w);
	for (const t of done.results) {
		const day = chicagoDate(Date.parse(t.done_at)), r = at(weekOf(day));
		if (!r) continue;
		r.done += 1;
		if (day <= t.due) r.onTime += 1;
	}
	const self = new Map();
	for (const l of log.results) {
		const r = at(weekOf(chicagoDate(Date.parse(l.at))));
		if (!r) continue;
		if (l.kind === "done" && !l.for_other) (self.get(r.week) ?? self.set(r.week, new Set()).get(r.week)).add(l.role);
		if (l.for_other && ["done", "reopen", "edit"].includes(l.kind)) r.forOther += 1;
	}
	for (const r of rows) r.selfRoles = self.get(r.week)?.size ?? 0;
	return { weeks: rows, lateNow: late.results[0]?.n ?? 0 };
}

const taskRow = (db, id) => db.prepare("SELECT task_id, role, area_id, title, due, repeat, status, rev, spawned_from FROM staff_tasks WHERE task_id = ?1 AND deleted_at IS NULL").bind(id).first();
const changed = (r) => (r?.meta?.changes ?? 0) > 0;
/** for_other, read when the log row is written: the person did not hold the task's role then (?1 member, ?2 season). */
const forOtherSql = `CASE WHEN EXISTS (SELECT 1 FROM role_grants fg WHERE fg.member_id = ?1 AND fg.season = ?2 AND fg.revoked_at IS NULL AND fg.role = staff_tasks.role) THEN 0 ELSE 1 END`;
/** A log row, written only when the batch's first statement changed the task (its write_id). */
const logRow = (db, me, kind, task, at, wid) => db.prepare(`INSERT INTO staff_task_log (task_id, kind, role, by_member, for_other, at, write_id)
	SELECT task_id, ?4, role, ?1, ${forOtherSql}, ?5, ?6 FROM staff_tasks WHERE task_id = ?3 AND write_id = ?6`).bind(me.memberId, me.season, task, kind, at, wid);
/** SHA-256 (hex) of an add request as first sent: a resend with the same client_id must match it. */
async function addKey(parts) {
	const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(parts))));
	return [...bytes].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** POST task/add { clientId, role, area, title, repeat, due? }. A due date only from the president. */
export async function addTask(db, me, b, now) {
	if (!isClientId(b.clientId) || !ROLE_CODES.includes(b.role)) return { status: "bad_request" };
	const title = cleanLine(b.title, LIMITS.title);
	const repeat = b.repeat == null || b.repeat === "" ? null : REPEATS.includes(b.repeat) ? b.repeat : undefined;
	if (!title || repeat === undefined || (b.area != null && !Number.isInteger(b.area))) return { status: "bad_request" };
	if (b.due != null && (!validDate(b.due) || !isH(me))) return { status: b.due != null && !isH(me) ? "forbidden" : "bad_request" };
	if (!canWork(me, b.role)) return { status: "forbidden" };
	const key = await addKey(["task", me.memberId, b.role, b.area ?? null, title, repeat, b.due ?? null]);
	const resent = async () => {
		const same = await db.prepare("SELECT task_id, add_key FROM staff_tasks WHERE client_id = ?1").bind(b.clientId).first();
		return same && (same.add_key === key ? { status: "ok", id: same.task_id } : { status: "conflict" });
	};
	const earlier = await resent();
	if (earlier) return earlier;
	if (b.area != null && !(await db.prepare("SELECT 1 FROM staff_areas WHERE area_id = ?1 AND role = ?2").bind(b.area, b.role).first())) return { status: "bad_request" };
	const at = iso(now), wid = writeId();
	const due = b.due ?? addDays(chicagoDate(now), DEFAULT_DUE_DAYS);
	const [ins] = await db.batch([
		db.prepare(`INSERT INTO staff_tasks (client_id, role, area_id, title, due, repeat, created_at, created_by, write_id, add_key)
			SELECT ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?1, ?10, ?11 WHERE ${holdsRoleOf("?4")}${b.due != null ? ` AND ${holds(["H"])}` : ""}
			ON CONFLICT (client_id) DO NOTHING`).bind(me.memberId, me.season, b.clientId, b.role, b.area ?? null, title, due, repeat, at, wid, key),
		db.prepare(`INSERT INTO staff_task_log (task_id, kind, role, by_member, for_other, at, write_id)
			SELECT task_id, 'add', role, ?1, ${forOtherSql}, ?3, ?4 FROM staff_tasks WHERE client_id = ?5 AND write_id = ?4`).bind(me.memberId, me.season, at, wid, b.clientId),
	]);
	if (!changed(ins)) return (await resent()) || { status: "forbidden" };
	// By client_id, which never changes (write_id moves on with the next change).
	const row = await db.prepare("SELECT task_id FROM staff_tasks WHERE client_id = ?1").bind(b.clientId).first();
	return row ? { status: "ok", id: row.task_id, due } : { status: "unavailable" };
}

/**
 * POST task/check { task, from: "open" | "done" }. Done: a repeating task gets its next
 * round in the same batch. Back to open: that next round goes again if nobody has touched
 * it (no change, no note). Refused when the task is no longer `from` (409 changed).
 */
export async function checkTask(db, me, b, now) {
	if (!Number.isInteger(b.task) || !["open", "done"].includes(b.from)) return { status: "bad_request" };
	const t = await taskRow(db, b.task);
	if (!t) return { status: "not_found" };
	if (!canWork(me, t.role)) return { status: "forbidden" };
	if (t.status !== b.from) return { status: "changed" };
	// The tick is made on top of the row read here (rev): the next round's date and repeat come
	// from it, so a change in between (repeat, due date) refuses the tick instead (409).
	const at = iso(now), wid = writeId();
	const steps = [];
	if (b.from === "open") {
		steps.push(db.prepare(`UPDATE staff_tasks SET status = 'done', done_at = ?4, done_by = ?1, rev = rev + 1, write_id = ?5
			WHERE task_id = ?3 AND status = 'open' AND rev = ?6 AND deleted_at IS NULL AND ${holdsRoleOf("staff_tasks.role")}`).bind(me.memberId, me.season, t.task_id, at, wid, t.rev));
		if (t.repeat) {
			steps.push(db.prepare(`INSERT INTO staff_tasks (role, area_id, title, due, repeat, created_at, created_by, spawned_from, write_id)
				SELECT role, area_id, title, ?2, repeat, ?3, ?4, task_id, ?5 || '-next' FROM staff_tasks
				WHERE task_id = ?1 AND write_id = ?5 AND repeat IS NOT NULL
				AND NOT EXISTS (SELECT 1 FROM staff_tasks n WHERE n.spawned_from = ?1 AND n.deleted_at IS NULL)`).bind(t.task_id, nextDue(t.due, t.repeat), at, me.memberId, wid));
		}
		steps.push(logRow(db, me, "done", t.task_id, at, wid));
	} else {
		steps.push(db.prepare(`UPDATE staff_tasks SET status = 'open', done_at = NULL, done_by = NULL, rev = rev + 1, write_id = ?4
			WHERE task_id = ?3 AND status = 'done' AND rev = ?5 AND deleted_at IS NULL AND ${holdsRoleOf("staff_tasks.role")}`).bind(me.memberId, me.season, t.task_id, wid, t.rev));
		steps.push(db.prepare(`UPDATE staff_tasks SET deleted_at = ?3, deleted_by = ?4 WHERE spawned_from = ?1 AND deleted_at IS NULL
			AND status = 'open' AND rev = 0 AND EXISTS (SELECT 1 FROM staff_tasks o WHERE o.task_id = ?1 AND o.write_id = ?2)
			AND NOT EXISTS (SELECT 1 FROM staff_task_notes n WHERE n.task_id = staff_tasks.task_id AND n.deleted_at IS NULL)`).bind(t.task_id, wid, at, me.memberId));
		steps.push(logRow(db, me, "reopen", t.task_id, at, wid));
	}
	const out = await db.batch(steps);
	if (!changed(out[0])) {
		const again = await taskRow(db, b.task);
		return again && again.status === b.from && again.rev === t.rev ? { status: "forbidden" } : { status: "changed" };
	}
	return { status: "ok", next: t.repeat && b.from === "open" ? (await db.prepare("SELECT task_id, due FROM staff_tasks WHERE spawned_from = ?1 AND deleted_at IS NULL").bind(t.task_id).first()) : null };
}

/** POST task/edit { task, rev, title, due } — the president only. */
export async function editTask(db, me, b, now) {
	const title = cleanLine(b.title, LIMITS.title);
	if (!Number.isInteger(b.task) || !Number.isInteger(b.rev) || !title || !validDate(b.due)) return { status: "bad_request" };
	if (!isH(me)) return { status: "forbidden" };
	const t = await taskRow(db, b.task);
	if (!t) return { status: "not_found" };
	if (t.rev !== b.rev) return { status: "changed" };
	if (t.title === title && t.due === b.due) return { status: "ok" };
	const at = iso(now), wid = writeId();
	const [u] = await db.batch([
		db.prepare(`UPDATE staff_tasks SET title = ?4, due = ?5, rev = rev + 1, write_id = ?6 WHERE task_id = ?3 AND rev = ?7 AND deleted_at IS NULL AND ${holds(["H"])}`)
			.bind(me.memberId, me.season, t.task_id, title, b.due, wid, b.rev),
		logRow(db, me, "edit", t.task_id, at, wid),
	]);
	return changed(u) ? { status: "ok" } : { status: "changed" };
}

/** POST task/repeat { task, rev, repeat } — the role or the president, open tasks only. */
export async function setRepeat(db, me, b, now) {
	const repeat = b.repeat == null || b.repeat === "" ? null : REPEATS.includes(b.repeat) ? b.repeat : undefined;
	if (!Number.isInteger(b.task) || !Number.isInteger(b.rev) || repeat === undefined) return { status: "bad_request" };
	const t = await taskRow(db, b.task);
	if (!t) return { status: "not_found" };
	if (!canWork(me, t.role)) return { status: "forbidden" };
	if (t.rev !== b.rev || t.status !== "open") return { status: "changed" };
	if (t.repeat === repeat) return { status: "ok" };
	const at = iso(now), wid = writeId();
	const [r] = await db.batch([
		db.prepare(`UPDATE staff_tasks SET repeat = ?4, rev = rev + 1, write_id = ?5 WHERE task_id = ?3 AND rev = ?6 AND status = 'open' AND deleted_at IS NULL AND ${holdsRoleOf("staff_tasks.role")}`)
			.bind(me.memberId, me.season, t.task_id, repeat, wid, b.rev),
		logRow(db, me, "edit", t.task_id, at, wid),
	]);
	if (changed(r)) return { status: "ok" };
	const again = await taskRow(db, b.task);
	return again && again.rev === b.rev && again.status === "open" ? { status: "forbidden" } : { status: "changed" };
}

/** POST task/delete { task, rev } — the president only; the task is marked, never removed. */
export async function deleteTask(db, me, b, now) {
	if (!Number.isInteger(b.task) || !Number.isInteger(b.rev)) return { status: "bad_request" };
	if (!isH(me)) return { status: "forbidden" };
	const t = await taskRow(db, b.task);
	if (!t) return { status: "not_found" };
	if (t.rev !== b.rev) return { status: "changed" };
	const at = iso(now), wid = writeId();
	const [u] = await db.batch([
		db.prepare(`UPDATE staff_tasks SET deleted_at = ?4, deleted_by = ?1, rev = rev + 1, write_id = ?5 WHERE task_id = ?3 AND rev = ?6 AND deleted_at IS NULL AND ${holds(["H"])}`)
			.bind(me.memberId, me.season, t.task_id, at, wid, b.rev),
		logRow(db, me, "delete", t.task_id, at, wid),
	]);
	return changed(u) ? { status: "ok" } : { status: "changed" };
}

/** POST note/add { clientId, task, body } — the task's role or the president. */
export async function addNote(db, me, b, now) {
	const body = cleanLine(b.body, LIMITS.note);
	if (!isClientId(b.clientId) || !Number.isInteger(b.task) || !body) return { status: "bad_request" };
	const t = await taskRow(db, b.task);
	if (!t) return { status: "not_found" };
	if (!canWork(me, t.role)) return { status: "forbidden" };
	const key = await addKey(["note", me.memberId, b.task, body]);
	const r = await db.prepare(`INSERT INTO staff_task_notes (client_id, task_id, body, by_member, at, add_key)
		SELECT ?3, task_id, ?4, ?1, ?5, ?7 FROM staff_tasks WHERE task_id = ?6 AND deleted_at IS NULL AND ${holdsRoleOf("staff_tasks.role")}
		ON CONFLICT (client_id) DO NOTHING`).bind(me.memberId, me.season, b.clientId, body, iso(now), b.task, key).run();
	const row = await db.prepare("SELECT note_id, add_key FROM staff_task_notes WHERE client_id = ?1").bind(b.clientId).first();
	if (!row) return { status: changed(r) ? "unavailable" : "forbidden" };
	return row.add_key === key ? { status: "ok", id: row.note_id } : { status: "conflict" };
}

/** The note's task still there, and the writer of the note or the president; the writer must still be on the task's role (or H). */
const noteGuard = `EXISTS (SELECT 1 FROM staff_tasks pk WHERE pk.task_id = n.task_id AND pk.deleted_at IS NULL)
	AND (?1 = n.by_member AND EXISTS (SELECT 1 FROM staff_tasks k WHERE k.task_id = n.task_id AND ${holdsRoleOf("k.role")}) OR ${holds(["H"])})`;

/** POST note/edit { note, rev, body } and note/delete { note, rev }, on top of the rev the page showed. */
export async function editNote(db, me, b, now, remove = false) {
	const body = remove ? null : cleanLine(b.body, LIMITS.note);
	if (!Number.isInteger(b.note) || !Number.isInteger(b.rev) || (!remove && !body)) return { status: "bad_request" };
	const n = await db.prepare(`SELECT n.note_id, n.by_member, n.body, n.rev, k.role FROM staff_task_notes n JOIN staff_tasks k ON k.task_id = n.task_id AND k.deleted_at IS NULL
		WHERE n.note_id = ?1 AND n.deleted_at IS NULL`).bind(b.note).first();
	if (!n) return { status: "not_found" };
	if (!(isH(me) || (n.by_member === me.memberId && canWork(me, n.role)))) return { status: "forbidden" };
	if (n.rev !== b.rev) return { status: "changed" };
	if (!remove && n.body === body) return { status: "ok" };
	const r = remove
		? await db.prepare(`UPDATE staff_task_notes AS n SET deleted_at = ?4, deleted_by = ?1, rev = rev + 1 WHERE n.note_id = ?3 AND n.rev = ?5 AND n.deleted_at IS NULL AND ${noteGuard}`).bind(me.memberId, me.season, b.note, iso(now), b.rev).run()
		: await db.prepare(`UPDATE staff_task_notes AS n SET body = ?4, edited_at = ?5, rev = rev + 1 WHERE n.note_id = ?3 AND n.rev = ?6 AND n.deleted_at IS NULL AND ${noteGuard}`).bind(me.memberId, me.season, b.note, body, iso(now), b.rev).run();
	if (changed(r)) return { status: "ok" };
	const again = await db.prepare(`SELECT n.rev FROM staff_task_notes n JOIN staff_tasks k ON k.task_id = n.task_id AND k.deleted_at IS NULL
		WHERE n.note_id = ?1 AND n.deleted_at IS NULL`).bind(b.note).first();
	return again && again.rev === b.rev ? { status: "forbidden" } : { status: "changed" };
}

/** POST area/add { role, name } — the role or the president. The same name again is "ok". */
export async function addArea(db, me, b, now) {
	const name = cleanLine(b.name, LIMITS.area);
	if (!ROLE_CODES.includes(b.role) || !name) return { status: "bad_request" };
	if (!canWork(me, b.role)) return { status: "forbidden" };
	await db.prepare(`INSERT INTO staff_areas (role, name, created_at, created_by) SELECT ?3, ?4, ?5, ?1 WHERE ${holdsRoleOf("?3")}
		ON CONFLICT (role, name) DO NOTHING`).bind(me.memberId, me.season, b.role, name, iso(now)).run();
	const row = await db.prepare("SELECT area_id FROM staff_areas WHERE role = ?1 AND name = ?2").bind(b.role, name).first();
	return row ? { status: "ok", id: row.area_id } : { status: "forbidden" };
}

/** POST area/rename { area, from, name } — the president only, from the name the page showed. */
export async function renameArea(db, me, b) {
	const name = cleanLine(b.name, LIMITS.area);
	if (!Number.isInteger(b.area) || typeof b.from !== "string" || !name) return { status: "bad_request" };
	if (!isH(me)) return { status: "forbidden" };
	const a = await db.prepare("SELECT role, name FROM staff_areas WHERE area_id = ?1").bind(b.area).first();
	if (!a) return { status: "not_found" };
	if (a.name !== b.from) return { status: "changed" };
	if (a.name === name) return { status: "ok" };
	if (await db.prepare("SELECT 1 FROM staff_areas WHERE role = ?1 AND name = ?2").bind(a.role, name).first()) return { status: "taken" };
	try {
		const r = await db.prepare(`UPDATE staff_areas SET name = ?4 WHERE area_id = ?3 AND name = ?5 AND ${holds(["H"])}`).bind(me.memberId, me.season, b.area, name, b.from).run();
		return changed(r) ? { status: "ok" } : { status: "changed" };
	} catch {
		return { status: "taken" }; // the same name added a moment ago
	}
}

/** The handover's links and contacts as typed: [[name, url]] / [[name, where, how]], checked. */
function cleanRows(rows, max, parts) {
	if (!Array.isArray(rows) || rows.length > max) return null;
	const out = [];
	for (const row of rows) {
		if (!Array.isArray(row) || row.length !== parts.length) return null;
		const cells = row.map((x, i) => (parts[i] === "url" ? (x === "" ? "" : cleanUrl(x)) : x === "" ? "" : cleanLine(x, parts[i])));
		if (cells.some((c) => c === null)) return null;
		if (cells.every((c) => c === "")) continue;
		if (!cells[0] || (parts[1] === "url" && !cells[1])) return null; // a link needs a name and an address
		out.push(cells);
	}
	return out;
}

/** POST handover { role, rev, what, links, contacts } — the role or the president, on top of the rev it showed (0 = none yet). */
export async function saveHandover(db, me, b, now) {
	const what = cleanLines(b.what, LIMITS.what);
	const links = cleanRows(b.links, LIMITS.links, [LIMITS.linkName, "url"]);
	const contacts = cleanRows(b.contacts, LIMITS.contacts, [LIMITS.contactPart, LIMITS.contactPart, LIMITS.contactPart]);
	if (!ROLE_CODES.includes(b.role) || !Number.isInteger(b.rev) || what === null || !links || !contacts) return { status: "bad_request" };
	if (!canWork(me, b.role)) return { status: "forbidden" };
	const at = iso(now);
	const r = b.rev === 0
		? await db.prepare(`INSERT INTO staff_handover (role, what, links, contacts, updated_at, updated_by)
			SELECT ?3, ?4, ?5, ?6, ?7, ?1 WHERE ${holdsRoleOf("?3")} ON CONFLICT (role) DO NOTHING`)
			.bind(me.memberId, me.season, b.role, what, JSON.stringify(links), JSON.stringify(contacts), at).run()
		: await db.prepare(`UPDATE staff_handover SET what = ?4, links = ?5, contacts = ?6, updated_at = ?7, updated_by = ?1, rev = rev + 1
			WHERE role = ?3 AND rev = ?8 AND ${holdsRoleOf("?3")}`)
			.bind(me.memberId, me.season, b.role, what, JSON.stringify(links), JSON.stringify(contacts), at, b.rev).run();
	if (changed(r)) return { status: "ok" };
	return canWork(me, b.role) ? { status: "changed" } : { status: "forbidden" };
}

/** POST links { rev, links: [[name, url]] } — the club's shared links, the president only. */
export async function saveClubLinks(db, me, b, now) {
	const links = cleanRows(b.links, LIMITS.clubLinks, [LIMITS.linkName, "url"]);
	if (!Number.isInteger(b.rev) || !links) return { status: "bad_request" };
	if (!isH(me)) return { status: "forbidden" };
	const at = iso(now);
	const r = b.rev === 0
		? await db.prepare(`INSERT INTO staff_club_links (id, links, updated_at, updated_by) SELECT 1, ?3, ?4, ?1 WHERE ${holds(["H"])} ON CONFLICT (id) DO NOTHING`)
			.bind(me.memberId, me.season, JSON.stringify(links), at).run()
		: await db.prepare(`UPDATE staff_club_links SET links = ?3, updated_at = ?4, updated_by = ?1, rev = rev + 1 WHERE id = 1 AND rev = ?5 AND ${holds(["H"])}`)
			.bind(me.memberId, me.season, JSON.stringify(links), at, b.rev).run();
	return changed(r) ? { status: "ok" } : { status: "changed" };
}

/**
 * POST decision/add { clientId, meetingOn, topic, body, role|null, due? } — the president, during
 * a meeting. With a role, that role's task (title = the decision, due as given or 7 days on)
 * goes in with it in one batch; without one it is kept as a record only.
 */
export async function addDecision(db, me, b, now) {
	const topic = cleanLine(b.topic, LIMITS.topic), body = cleanLine(b.body, LIMITS.decision);
	const role = b.role == null ? null : ROLE_CODES.includes(b.role) ? b.role : undefined;
	if (!isClientId(b.clientId) || !validDate(b.meetingOn) || !topic || !body || role === undefined
		|| (b.due != null && (!validDate(b.due) || role == null))) return { status: "bad_request" };
	if (!isH(me)) return { status: "forbidden" };
	const key = await addKey(["decision", me.memberId, b.meetingOn, topic, body, role, b.due ?? null]);
	const resent = async () => {
		const same = await db.prepare(`SELECT d.decision_id, d.add_key, t.task_id FROM staff_decisions d LEFT JOIN staff_tasks t ON t.decision_id = d.decision_id
			WHERE d.client_id = ?1`).bind(b.clientId).first();
		return same && (same.add_key === key ? { status: "ok", id: same.decision_id, task: same.task_id ?? null } : { status: "conflict" });
	};
	const earlier = await resent();
	if (earlier) return earlier;
	const at = iso(now), wid = writeId(), due = b.due ?? addDays(chicagoDate(now), DEFAULT_DUE_DAYS);
	const steps = [db.prepare(`INSERT INTO staff_decisions (client_id, meeting_on, topic, body, role, created_at, created_by, write_id, add_key)
		SELECT ?3, ?4, ?5, ?6, ?7, ?8, ?1, ?9, ?10 WHERE ${holds(["H"])}
		ON CONFLICT (client_id) DO NOTHING`).bind(me.memberId, me.season, b.clientId, b.meetingOn, topic, body, role, at, wid, key)];
	if (role) {
		steps.push(db.prepare(`INSERT INTO staff_tasks (role, title, due, created_at, created_by, write_id, decision_id)
			SELECT role, body, ?3, ?4, ?1, ?5, decision_id FROM staff_decisions WHERE client_id = ?6 AND write_id = ?5`).bind(me.memberId, me.season, due, at, wid, b.clientId));
		steps.push(db.prepare(`INSERT INTO staff_task_log (task_id, kind, role, by_member, for_other, at, write_id)
			SELECT task_id, 'add', role, ?1, ${forOtherSql}, ?3, ?4 FROM staff_tasks
			WHERE write_id = ?4 AND decision_id = (SELECT decision_id FROM staff_decisions WHERE client_id = ?5 AND write_id = ?4)`).bind(me.memberId, me.season, at, wid, b.clientId));
	}
	const [ins] = await db.batch(steps);
	if (!changed(ins)) return (await resent()) || { status: "forbidden" };
	const row = await db.prepare(`SELECT d.decision_id, t.task_id FROM staff_decisions d LEFT JOIN staff_tasks t ON t.decision_id = d.decision_id
		WHERE d.client_id = ?1`).bind(b.clientId).first();
	return row ? { status: "ok", id: row.decision_id, task: row.task_id ?? null } : { status: "unavailable" };
}

/** POST decision/delete { decision, rev } — the president. The task it made stays (it is work now; it is removed on its own). */
export async function deleteDecision(db, me, b, now) {
	if (!Number.isInteger(b.decision) || !Number.isInteger(b.rev)) return { status: "bad_request" };
	if (!isH(me)) return { status: "forbidden" };
	const d = await db.prepare("SELECT rev FROM staff_decisions WHERE decision_id = ?1 AND deleted_at IS NULL").bind(b.decision).first();
	if (!d) return { status: "not_found" };
	if (d.rev !== b.rev) return { status: "changed" };
	const r = await db.prepare(`UPDATE staff_decisions SET deleted_at = ?4, deleted_by = ?1, rev = rev + 1
		WHERE decision_id = ?3 AND rev = ?5 AND deleted_at IS NULL AND ${holds(["H"])}`).bind(me.memberId, me.season, b.decision, iso(now), b.rev).run();
	if (changed(r)) return { status: "ok" };
	const again = await db.prepare("SELECT rev FROM staff_decisions WHERE decision_id = ?1 AND deleted_at IS NULL").bind(b.decision).first();
	return again && again.rev === b.rev ? { status: "forbidden" } : { status: "changed" };
}

// ---- polls ----
/** Chicago local time now, "YYYY-MM-DD HH:MM" (how closes_at is written). */
export const chicagoMinute = (ms) => {
	const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
		.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
	return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
};
const pollOpen = (p, now) => !p.closed_at && (!p.closes_at || Date.parse(p.closes_at) > now);
const MINUTE = /^(\d{4}-\d{2}-\d{2}) ([01]\d|2[0-3]):([0-5]\d)$/;
const validMinute = (s) => typeof s === "string" && MINUTE.test(s) && validDate(s.slice(0, 10));
/**
 * A Chicago time "YYYY-MM-DD HH:MM" as one exact moment, "YYYY-MM-DDTHH:MM:SSZ"; null for a
 * time that doesn't exist there (the hour skipped in March). The hour that happens twice in
 * November is taken the first time.
 */
export function chicagoToUtc(local) {
	if (!validMinute(local)) return null;
	const wall = Date.parse(`${local.replace(" ", "T")}:00Z`);
	const hits = [5, 6].map((h) => wall + h * 3600000).filter((ms) => chicagoMinute(ms) === local).sort((x, y) => x - y);
	return hits.length ? iso(hits[0]) : null;
}
/**
 * SQL: the poll ?3 still takes votes — not closed by hand, and its closing moment later than
 * both the request's time ?4 and the database's own clock when the statement runs.
 */
const DB_NOW = "strftime('%Y-%m-%dT%H:%M:%SZ', 'now')";
/** After a refused write: is the poll still open, by the request's time and the database's clock? */
async function stillOpen(db, poll, now) {
	const r = await db.prepare(`SELECT closed_at IS NULL AND (closes_at IS NULL OR (closes_at > ?2 AND closes_at > ${DB_NOW})) AS open FROM staff_polls WHERE poll_id = ?1`).bind(poll, iso(now)).first();
	return r ? !!r.open : null;
}
const pollOpenSql = `EXISTS (SELECT 1 FROM staff_polls p WHERE p.poll_id = ?3 AND p.closed_at IS NULL
	AND (p.closes_at IS NULL OR (p.closes_at > ?4 AND p.closes_at > ${DB_NOW})))`;

/**
 * POST poll/add { clientId, kind, title, options, closes|null, toAgenda } — any staff member.
 * A choice poll's options are text; a time poll's are "YYYY-MM-DD HH:MM", kept in time order.
 * Repeated options are dropped; at least two must remain. A closing time must be ahead.
 */
export async function addPoll(db, me, b, now) {
	const title = cleanLine(b.title, LIMITS.pollTitle);
	if (!isClientId(b.clientId) || !["choice", "time"].includes(b.kind) || !title || !Array.isArray(b.options) || b.options.length > LIMITS.options
		|| typeof b.toAgenda !== "boolean" || (b.closes != null && !chicagoToUtc(b.closes))) return { status: "bad_request" };
	const opts = b.kind === "time" ? b.options.map((o) => (chicagoToUtc(o) ? o : null)) : b.options.map((o) => cleanLine(o, LIMITS.option));
	if (opts.some((o) => !o)) return { status: "bad_request" };
	const list = [...new Set(opts)];
	if (b.kind === "time") list.sort();
	if (list.length < 2) return { status: "bad_request" };
	const closes = b.closes == null ? null : chicagoToUtc(b.closes);
	const key = await addKey(["poll", me.memberId, b.kind, title, list, closes, b.toAgenda]);
	const resent = async () => {
		const same = await db.prepare("SELECT poll_id, add_key FROM staff_polls WHERE client_id = ?1").bind(b.clientId).first();
		return same && (same.add_key === key ? { status: "ok", id: same.poll_id } : { status: "conflict" });
	};
	const earlier = await resent();
	if (earlier) return earlier;
	// A new poll's closing moment must be ahead (a resend of one already made is answered above).
	if (closes && Date.parse(closes) <= now) return { status: "bad_request" };
	const r = await db.prepare(`INSERT INTO staff_polls (client_id, kind, title, options, closes_at, to_agenda, created_at, created_by, write_id, add_key)
		SELECT ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?1, ?10, ?11 WHERE ${holds(ROLE_CODES)}
		AND (?7 IS NULL OR ?7 > ${DB_NOW})
		ON CONFLICT (client_id) DO NOTHING`).bind(me.memberId, me.season, b.clientId, b.kind, title, JSON.stringify(list), closes, b.toAgenda ? 1 : 0, iso(now), writeId(), key).run();
	if (!changed(r)) {
		const same = await resent();
		if (same) return same;
		const past = closes && (await db.prepare(`SELECT ?1 <= ${DB_NOW} AS past`).bind(closes).first())?.past;
		return { status: past ? "bad_request" : "forbidden" };
	}
	return (await resent()) || { status: "unavailable" };
}

/** POST poll/vote { poll, picks } — the whole set of my picks; [] takes my vote back. One pick in a choice poll. */
export async function votePoll(db, me, b, now) {
	if (!Number.isInteger(b.poll) || !Array.isArray(b.picks) || b.picks.length > LIMITS.options || !b.picks.every(Number.isInteger)) return { status: "bad_request" };
	const p = await db.prepare("SELECT poll_id, kind, options, closes_at, closed_at FROM staff_polls WHERE poll_id = ?1").bind(b.poll).first();
	if (!p) return { status: "not_found" };
	const n = JSON.parse(p.options).length, picks = [...new Set(b.picks)].sort((x, y) => x - y);
	if (picks.some((i) => i < 0 || i >= n) || (p.kind === "choice" && picks.length > 1)) return { status: "bad_request" };
	if (!pollOpen(p, now)) return { status: "closed" };
	const minute = iso(now);
	const r = picks.length
		? await db.prepare(`INSERT INTO staff_poll_votes (poll_id, member_id, picks, at) SELECT ?3, ?1, ?5, ?6 WHERE ${holds(ROLE_CODES)} AND ${pollOpenSql}
			ON CONFLICT (poll_id, member_id) DO UPDATE SET picks = excluded.picks, at = excluded.at`).bind(me.memberId, me.season, b.poll, minute, JSON.stringify(picks), iso(now)).run()
		: await db.prepare(`DELETE FROM staff_poll_votes WHERE poll_id = ?3 AND member_id = ?1 AND ${holds(ROLE_CODES)} AND ${pollOpenSql}`).bind(me.memberId, me.season, b.poll, minute).run();
	if (changed(r)) return { status: "ok" };
	if (!picks.length) {
		const had = await db.prepare("SELECT 1 FROM staff_poll_votes WHERE poll_id = ?1 AND member_id = ?2").bind(b.poll, me.memberId).first();
		if (!had && (await stillOpen(db, b.poll, now)) !== false) return { status: "ok" }; // nothing to take back
	}
	return (await stillOpen(db, b.poll, now)) === false ? { status: "closed" } : { status: "forbidden" };
}

/** POST poll/reason { poll, reason|"" } — my one line, only once I have voted; "" removes it. */
export async function pollReason(db, me, b, now) {
	const reason = b.reason === "" ? null : cleanLine(b.reason, LIMITS.reason);
	if (!Number.isInteger(b.poll) || (b.reason !== "" && !reason)) return { status: "bad_request" };
	const p = await db.prepare("SELECT closes_at, closed_at FROM staff_polls WHERE poll_id = ?1").bind(b.poll).first();
	if (!p) return { status: "not_found" };
	if (!pollOpen(p, now)) return { status: "closed" };
	const r = await db.prepare(`UPDATE staff_poll_votes SET reason = ?5 WHERE poll_id = ?3 AND member_id = ?1 AND ${holds(ROLE_CODES)} AND ${pollOpenSql}`)
		.bind(me.memberId, me.season, b.poll, iso(now), reason).run();
	if (changed(r)) return { status: "ok" };
	const mine = await db.prepare("SELECT reason FROM staff_poll_votes WHERE poll_id = ?1 AND member_id = ?2").bind(b.poll, me.memberId).first();
	if ((await stillOpen(db, b.poll, now)) === false) return { status: "closed" };
	if (!mine) return { status: "not_voted" };
	return { status: "forbidden" };
}

/** POST poll/close { poll, rev } — whoever made it, or the president. */
export async function closePoll(db, me, b, now) {
	if (!Number.isInteger(b.poll) || !Number.isInteger(b.rev)) return { status: "bad_request" };
	const p = await db.prepare("SELECT created_by, closes_at, closed_at, rev FROM staff_polls WHERE poll_id = ?1").bind(b.poll).first();
	if (!p) return { status: "not_found" };
	if (p.created_by !== me.memberId && !isH(me)) return { status: "forbidden" };
	if (p.rev !== b.rev) return { status: "changed" };
	if (!pollOpen(p, now)) return { status: "closed" };
	const r = await db.prepare(`UPDATE staff_polls SET closed_at = ?4, closed_by = ?1, rev = rev + 1
		WHERE poll_id = ?3 AND rev = ?5 AND closed_at IS NULL AND (closes_at IS NULL OR (closes_at > ?4 AND closes_at > ${DB_NOW}))
		AND ((created_by = ?1 AND ${holds(ROLE_CODES)}) OR ${holds(["H"])})`).bind(me.memberId, me.season, b.poll, iso(now), b.rev).run();
	if (changed(r)) return { status: "ok" };
	const again = await db.prepare("SELECT rev FROM staff_polls WHERE poll_id = ?1").bind(b.poll).first();
	if (!again) return { status: "not_found" };
	if ((await stillOpen(db, b.poll, now)) === false) return { status: "closed" };
	return again.rev === b.rev ? { status: "forbidden" } : { status: "changed" };
}
