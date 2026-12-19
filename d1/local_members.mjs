// Made-up players, members and join requests for trying the recruiting page's 회원 tab on
// this computer (d1/recruit_dev.mjs, d1/recruit_local_worker.mjs,
// tests/members-tab.browser.mjs). Nobody real: the names say so.
import { startJoin, submitJoin, approveRequest } from "../src/lib/members/join.js";

const NAMES = ["김시험", "이가상", "박연습", "최견본", "정보기", "강모의", "조예시", "윤테스트", "장샘플", "임가짜", "한시범", "오연출", "서가정", "신모형", "권임시"];
/** The league's players as the local Worker shows them: [{ playerId, name, status }]. */
export const LOCAL_PLAYERS = Object.freeze([
	...NAMES.map((name, i) => ({ playerId: `P9${String(i + 1).padStart(2, "0")}`, name, status: "active" })),
	{ playerId: "P990", name: "안떠남", status: "inactive" },
]);

const MIN = 60_000;
/**
 * Members registered before and requests waiting: a meeting the evening before (8 whose name
 * is a player's, 2 newcomers, two accounts with one name, one whose player is linked, one
 * with a staff member's address) and 2 earlier that day. `H` is the made-up president.
 */
export async function seedLocalMembers(db, season, { memberId, email }, now = Date.now()) {
	if (await db.prepare("SELECT 1 AS x FROM member_players").first()) return;
	const day = new Date(now - 86400_000).toISOString().slice(0, 10);
	const evening = Date.parse(`${day}T01:00:00Z`), noon = evening - 7 * 60 * MIN;
	const ctx = { actor: { memberId }, actorEmail: email, season, players: LOCAL_PLAYERS };
	let n = 0;
	const ask = async (name, at, address = null) => {
		const k = `m${++n}`;
		const s = await startJoin(db, { sub: `local-${k}`, email: address ?? `${k}@example.test`, season, now: at });
		await submitJoin(db, { ticket: s.ticket, name, now: at });
		return (await db.prepare("SELECT request_id FROM join_requests WHERE sub = ?1").bind(`local-${k}`).first()).request_id;
	};
	for (const [name, playerId] of [["서가정", "P913"], ["신모형", "P914"], ["권임시", "P915"], ["민신입", null]]) {
		await approveRequest(db, { requestId: await ask(name, noon - 60 * MIN), playerId }, { ...ctx, now: noon - 30 * MIN });
	}
	await ask("한시범", noon);
	await ask("문신입", noon + 12 * MIN);
	for (const [i, name] of ["김시험", "이가상", "박연습", "최견본", "정보기", "강모의", "조예시", "윤테스트"].entries()) await ask(name, evening + (i + 2) * MIN);
	await ask("배신입", evening + 5 * MIN);
	await ask("New Player", evening + 7 * MIN);
	await ask("장샘플", evening + 8 * MIN);
	await ask("장샘플", evening + 11 * MIN);
	await ask("서가정", evening + 12 * MIN);
	await ask("임가짜", evening + 13 * MIN, "md@example.test");
}
