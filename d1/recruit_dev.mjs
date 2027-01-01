// Try the application forms end to end on this computer (local only):
//
//   node d1/recruit_dev.mjs              start: local test database (made once: the four
//                                        forms, every window open, and the made-up staff
//                                        below), the Astro dev server on 127.0.0.1:4321 and
//                                        the local recruitment Worker on 127.0.0.1:8798. Open
//                                        the addresses it prints. Ctrl-C stops.
//   node d1/recruit_dev.mjs set player=closed returning_player=open pr=scheduled paused=1 phase=after
//                                        change the switches while it runs (another terminal);
//                                        raises the rev like the admin page will
//   node d1/recruit_dev.mjs show         what was submitted (reference, form, tracks; no answers)
//   node d1/recruit_dev.mjs reset        wipe the local test database
//
// Same guard as the other recruitment scripts (d1/local_guard.mjs, RECRUIT_TARGET): the
// throwaway local D1 only, 127.0.0.1 only, no Cloudflare credentials passed on. The
// automated tests (d1/recruit_concurrency_test.mjs, tests/application-b2.browser.mjs) use
// and wipe the same local state. Made-up answers only.
//
// The recruiting admin page (/admin/recruitment/, Recruitment Admin-1) signs in as one
// of LOCAL_PEOPLE through the local Worker's stand-in (switcher at the top of the
// page): made-up members <code>@example.test with roles for the recruiting semester.
// Admin-2: EV is a match manager to name as an evaluator; MD leads the player and Club
// proposals.
// Admin-3: IN may enter player applications by hand (intake task); WD may record a
// player applicant's withdrawal (withdrawal task).
// Staff operations (the president's 운영진 tab): NH is active next semester with H only,
// for trying a handover; the president registers anyone else from the tab.
// Members (the president's 회원 tab): made-up players, members and waiting join requests
// from d1/local_members.mjs.
// Recovery (/admin/recovery/): OP is the made-up recovery operator. The made-up staff
// above are put in directly, not by a first registration, so the local database is
// marked as set up with OP as the operator (the first registration itself is tried by
// tests/members-recovery.test.mjs and tests/members-recovery.browser.mjs on an empty
// database). Open the path with the page's "시험: 복구 경로 열기".
import { spawn, execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { seedLocalMembers } from "./local_members.mjs";
import { WINDOWS } from "../src/lib/application/windows.js";
import { checkLocalOnly, RECRUIT_TARGET, RECRUIT_ENV, RECRUIT_LOCAL_ARGS, recruitDevArgs } from "./local_guard.mjs";

checkLocalOnly(process.argv.slice(2), RECRUIT_TARGET);
const WRANGLER = "node_modules/.bin/wrangler";
const ASTRO = "node_modules/.bin/astro";
for (const bin of [WRANGLER, ASTRO]) if (!existsSync(bin)) { console.error(`${bin} is missing (npm ci first)`); process.exit(1); }
const SEASON = JSON.parse(readFileSync("src/data/recruitment.json", "utf8")).season;
const WORKER_PORT = 8798;

/**
 * Made-up people for the local admin page: code → roles this semester (+ a contact task,
 * or inactive this semester). Their address is <code>@example.test (lower case).
 */
const LOCAL_PEOPLE = Object.freeze({
	H: { roles: ["H"] },
	V: { roles: ["V"] },
	MD: { roles: ["MD"] },
	TR: { roles: ["TR"] },
	PR: { roles: ["PR"] },
	CT: { roles: ["CL"], contact: "club" },
	EV: { roles: ["MM"] },
	IN: { roles: ["CL"], task: ["intake", "player"] },
	WD: { roles: ["MM"], task: ["withdrawal", "player"] },
	MEMBER: { roles: [] },
	NH: { roles: ["H"], next: true },
	OLD: { roles: ["V"], inactive: true },
	OP: { roles: [] },
});
/** Admin-2: the board member leading each track's proposals (named by H/V on the page too). */
const LOCAL_LEADS = Object.freeze({ MD: ["player", "club"] });

/** Puts LOCAL_PEOPLE in the members tables (skips anyone already there). */
async function seedLocalPeople(db, season) {
	const { createMember, grantRole, assign, setTerm } = await import("../src/lib/members/writes.js");
	const { nextSeason } = await import("../src/lib/members/ops.js");
	const at = new Date().toISOString();
	const run = (pairs) => db.batch(pairs.map(([sql, params]) => db.prepare(sql).bind(...params)));
	const wid = () => `local-${crypto.randomUUID()}`;
	for (const [code, p] of Object.entries(LOCAL_PEOPLE)) {
		const memberId = `M_TEST${code.padEnd(12, "0")}`;
		if (await db.prepare("SELECT 1 AS x FROM members WHERE member_id = ?1").bind(memberId).first()) continue;
		const s = p.next ? nextSeason(season) : season;
		await run(createMember({ memberId, displayName: `Test ${code}`, email: `${code.toLowerCase()}@example.test`, season: s, by: "setup", at, writeId: wid() }));
		for (const role of p.roles) await run(grantRole({ memberId, season: s, role, by: "setup", at, writeId: wid() }));
		if (p.contact) await run(assign({ memberId, season, kind: "contact", scope: p.contact, by: "setup", at, writeId: wid() }));
		if (p.task) await run(assign({ memberId, season, kind: p.task[0], scope: p.task[1], by: "setup", at, writeId: wid() }));
		if (p.inactive) await run(setTerm({ memberId, season, status: "inactive", from: "active", by: "setup", at, writeId: wid() }));
		for (const track of LOCAL_LEADS[code] ?? []) {
			await db.prepare("INSERT INTO selection_leads (member_id, season, track, assigned_at, assigned_by) VALUES (?1, ?2, ?3, ?4, 'setup')").bind(memberId, season, track, at).run();
		}
	}
	// Marked as set up, OP the recovery operator (made-up; see the top of this file).
	await db.prepare("INSERT INTO recovery_state (id, initialized_at, operator_member) SELECT 1, ?1, ?2 WHERE NOT EXISTS (SELECT 1 FROM recovery_state)")
		.bind(at, `M_TESTOP${"0".repeat(10)}`).run();
}
const [command = "start", ...args] = process.argv.slice(2);

const sql = (command) => JSON.parse(execFileSync(WRANGLER, ["d1", "execute", RECRUIT_TARGET.db, ...RECRUIT_LOCAL_ARGS, "--json", "--command", command],
	{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: RECRUIT_ENV })).flatMap((r) => r.results ?? []);

if (command === "reset") {
	rmSync(RECRUIT_TARGET.persist, { recursive: true, force: true });
	console.log("local test database wiped");
} else if (command === "show") {
	console.table(sql(`SELECT s.reference, s.form_code, s.version, s.rev, s.submitted_at,
		(SELECT group_concat(track) FROM selection_tracks t WHERE t.submission_id = s.submission_id) AS tracks
		FROM submissions s ORDER BY s.submitted_at`));
	console.table(sql(`SELECT rev, paused, open_field_phase, (SELECT group_concat(track || '=' || status) FROM recruitment_windows) AS windows FROM recruitment_settings`));
} else if (command === "set") {
	const statements = [];
	for (const pair of args) {
		const [k, v] = pair.split("=");
		if (WINDOWS.includes(k) && ["scheduled", "open", "closed"].includes(v)) statements.push(`UPDATE recruitment_windows SET status = '${v}' WHERE season = '${SEASON}' AND track = '${k}'`);
		else if (k === "paused" && ["0", "1"].includes(v)) statements.push(`UPDATE recruitment_settings SET paused = ${v} WHERE season = '${SEASON}'`);
		else if (k === "phase" && ["before", "after"].includes(v)) statements.push(`UPDATE recruitment_settings SET open_field_phase = '${v}' WHERE season = '${SEASON}'`);
		else { console.error(`not understood: ${pair}`); process.exit(2); }
	}
	if (!statements.length) { console.error("nothing to set"); process.exit(2); }
	statements.push(`UPDATE recruitment_settings SET rev = rev + 1 WHERE season = '${SEASON}'`);
	sql(statements.join("; "));
	console.table(sql(`SELECT rev, paused, open_field_phase, (SELECT group_concat(track || '=' || status) FROM recruitment_windows) AS windows FROM recruitment_settings`));
} else if (command === "start") {
	for (const k of Object.keys(process.env)) if (!(k in RECRUIT_ENV)) delete process.env[k];
	Object.assign(process.env, RECRUIT_ENV);
	execFileSync(WRANGLER, ["d1", "migrations", "apply", RECRUIT_TARGET.db, ...RECRUIT_LOCAL_ARGS], { stdio: ["ignore", "ignore", "inherit"], env: RECRUIT_ENV });
	const { getPlatformProxy } = await import("wrangler");
	const { seedRecruitment } = await import("../src/lib/application/definition.js");
	const { updateRecruitment } = await import("../src/lib/application/submit.js");
	const proxy = await getPlatformProxy({ configPath: RECRUIT_TARGET.config, persist: { path: `${RECRUIT_TARGET.persist}/v3` } });
	try {
		const { changes } = await seedRecruitment(proxy.env.MEMBERS_DB, SEASON);
		if (changes > 0) await updateRecruitment(proxy.env.MEMBERS_DB, SEASON, { windows: Object.fromEntries(WINDOWS.map((w) => [w, "open"])) });
		await seedLocalPeople(proxy.env.MEMBERS_DB, SEASON);
		await seedLocalMembers(proxy.env.MEMBERS_DB, SEASON, { memberId: `M_TESTH${"0".repeat(11)}`, email: "h@example.test" });
	} finally {
		await proxy.dispose();
	}
	const astroEnv = { ...RECRUIT_ENV, ASTRO_TELEMETRY_DISABLED: "1" };
	const pages = spawn(ASTRO, ["dev", "--host", "127.0.0.1", "--port", "4321"], { stdio: ["ignore", "ignore", "inherit"], env: astroEnv, detached: true });
	const worker = spawn(WRANGLER, recruitDevArgs(WORKER_PORT), { stdio: ["ignore", "ignore", "inherit"], env: RECRUIT_ENV, detached: true });
	const stop = () => {
		for (const p of [pages, worker]) { try { process.kill(-p.pid, "SIGTERM"); } catch { /* gone */ } }
		try { execFileSync(ASTRO, ["dev", "stop"], { stdio: "ignore", env: astroEnv }); } catch { /* not running */ }
		process.exit(0);
	};
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
	console.log(`\n  Application forms (local test database, ${SEASON}):`);
	for (const slug of ["new-player", "new-manager", "returning-player", "returning-manager"]) console.log(`    http://127.0.0.1:${WORKER_PORT}/apply-preview/${slug}/`);
	console.log(`\n  Recruiting admin (sign in as a made-up person with the switcher at the top):`);
	console.log(`    http://127.0.0.1:${WORKER_PORT}/admin/recruitment/`);
	console.log(`\n  Recovery (sign in as OP, open the path with the page's test switch):`);
	console.log(`    http://127.0.0.1:${WORKER_PORT}/admin/recovery/`);
	console.log("\n  Made-up answers only. Ctrl-C stops both servers.\n");
	await new Promise(() => {});
} else {
	console.error("start | set k=v ... | show | reset");
	process.exit(2);
}
