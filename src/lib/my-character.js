// My KICKS 내 캐릭터: a member's own drawn character, kept as the parts they picked
// (src/lib/character/parts.js) and what they picked to wear (src/lib/character/outfit.js) in member_characters
// (migrations-members/0020_member_characters.sql, 0022_character_outfit.sql, 0023_character_mouth_hair.sql).
// The uniform is the team's (src/lib/character/team-kit.js), never saved: the column `kit` keeps what was picked
// while it still could be, and is read only for the socks that matched it (toWorn).
// Once saved it is public: drawn on the member's own player page and in the circle on /players/, as soon as
// they are linked to a league player (readShown, functions/players.js). There is no switch to hide
// it; deleting it takes it off. A write answers { status }: "ok", or a code for the API.
//
// A member with a hand-drawn original (member_originals, migrations-members/0021_member_originals.sql)
// can show that instead, in the clothes they pick. Rows there are put in by hand: nothing here adds one,
// so saving an original without one is refused. Whichever was saved last is the one shown, and the
// other stays, with its own clothes.
//
// The manager (member_managers, migrations-members/0026_member_managers.sql, 0027_manager_options.sql, src/lib/character/manager.js) is one more,
// for whoever holds a role this semester: asked inside the save. Someone who has one keeps it after that, and may
// still change it. It is the one shown while it was saved last, and nothing of the others changes with it: an original's
// own `shown` still says which of the original and the parts comes after it (My KICKS once it is gone, the Hall of Fame now).
//
// The armband: only for the captain of a team in the current league (`captain` = their player_id, worked
// out from the league's data by functions/api/my.js, else null) and for a member with an original. Anyone
// else's save with it on is refused, also when the member's player link changed on the way, and it is off
// in what they read, so it goes by itself once someone is captain no more.
//
// `key` stands for the member in the browser (screenKey in login.js): the screen sends back the one it
// was drawn with, so a look made before someone else signed in there is never saved as theirs.
// Saving the same look again is harmless; the last one saved counts.
import { KINDS, isLook, toLook } from "./character/parts.js";
import { DRAWINGS, FIRST_WORN, isWorn, toWorn } from "./character/outfit.js";
import { MANAGER_KINDS, isManagerLook, toManager } from "./character/manager.js";

const PARTS = KINDS.map((k) => k.id), WORN = Object.keys(FIRST_WORN), MANAGER = MANAGER_KINDS.map((k) => k.id);
/** What is read of a row: also the uniform once picked, for the socks that go with it. */
const READ = [...WORN, "kit"];
const values = (x, columns) => columns.map((c) => (c === "band" ? Number(x.band) : x[c]));

/**
 * { look, armband }: look null while none is saved; armband = this member may wear it. With `original`
 * ({ drawing, shown, and what it wears }) only for a member who has one there are pictures of, and `manager`
 * ({ look, shown }; look null while none is saved) only for one who may make one (`staff`) or has.
 */
export async function readCharacter({ db, me, captain, staff }) {
	const [looks, originals, managers] = await db.batch([
		db.prepare(`SELECT ${[...PARTS, ...READ].join(", ")} FROM member_characters WHERE member_id = ?1`).bind(me.member_id),
		db.prepare(`SELECT drawing, shown, ${READ.join(", ")} FROM member_originals WHERE member_id = ?1`).bind(me.member_id),
		db.prepare(`SELECT shown, ${MANAGER.join(", ")} FROM member_managers WHERE member_id = ?1`).bind(me.member_id),
	]);
	const row = looks.results[0], own = originals.results[0], manager = managers.results[0], armband = Boolean(captain || own);
	return { look: row ? toLook(row, armband) : null, armband,
		...(own && DRAWINGS.includes(own.drawing) && { original: { drawing: own.drawing, shown: own.shown === 1, ...toWorn(own, armband) } }),
		...((staff || manager) && { manager: { look: manager ? toManager(manager) : null, shown: manager?.shown === 1 } }) };
}

/**
 * What the public player pages draw: [{ player_id, character }], one per live player link of a member who has
 * saved a character and isn't purged. character = the codes to draw it with and nothing else: a look, or
 * { drawing, ...what it wears }, or a manager (left out without `managers`: the Hall of Fame's poses are the player's). Being active this semester isn't asked: a player's page stays, and so does
 * who is on it. The armband by the same rule as in My KICKS, asked again on every read.
 */
export async function readShown({ db, isCaptain, managers = true }) {
	const theirs = `JOIN member_players p ON p.member_id = x.member_id AND p.unlinked_at IS NULL JOIN members m ON m.member_id = x.member_id AND m.purged_at IS NULL ORDER BY p.player_id`;
	const [looks, originals, staff] = await db.batch([
		db.prepare(`SELECT p.player_id, ${[...PARTS, ...READ].map((c) => `x.${c}`).join(", ")} FROM member_characters x ${theirs}`),
		db.prepare(`SELECT p.player_id, x.drawing, x.shown, ${READ.map((c) => `x.${c}`).join(", ")} FROM member_originals x ${theirs}`),
		...(managers ? [db.prepare(`SELECT p.player_id, x.shown, ${MANAGER.map((c) => `x.${c}`).join(", ")} FROM member_managers x ${theirs}`)] : []),
	]);
	const own = new Map(originals.results.map((r) => [r.player_id, r])), out = new Map();
	for (const r of looks.results) out.set(r.player_id, toLook(r, own.has(r.player_id) || isCaptain(r.player_id)));
	for (const [id, r] of own) if (r.shown === 1 && DRAWINGS.includes(r.drawing)) out.set(id, { drawing: r.drawing, ...toWorn(r, true) });
	for (const r of staff?.results ?? []) if (r.shown === 1) out.set(r.player_id, toManager(r));
	return [...out].map(([player_id, character]) => ({ player_id, character }));
}

/** The roles whose holders are listed on /players/, in that order, as the page writes them. A semester from before the 운영진 tab has its own (past-managers.json). */
export const LISTED = Object.freeze({ PR: "PR", CL: "Club", MM: "Match" });

/**
 * The managers' rows on /players/: [{ season, name, roles, player_id, character }], in the order of their roles, then by
 * name; one per person and semester. Only who holds a PR, Club or Match role of that semester, is active in it and isn't
 * purged. character: the one they saved last (as My KICKS shows it), or null. player_id is for the caller alone.
 * past: [{ season, name, role }], managers of a semester the 운영진 tab knows nothing of. Theirs is the character of the one
 * member read here who has exactly that name; with none, or more than one, they have only their name and role.
 */
export async function readManagers({ db, isCaptain, past = [] }) {
	const roles = Object.keys(LISTED), held = `SELECT r.member_id FROM role_grants r WHERE r.revoked_at IS NULL AND r.role IN (${roles.map((r) => `'${r}'`).join(", ")})`;
	const [people, looks, originals, managers] = await db.batch([
		db.prepare(`SELECT r.season, r.role, m.member_id, m.display_name AS name, p.player_id FROM role_grants r
			JOIN members m ON m.member_id = r.member_id AND m.purged_at IS NULL
			JOIN member_terms t ON t.member_id = r.member_id AND t.season = r.season AND t.status = 'active'
			LEFT JOIN member_players p ON p.member_id = r.member_id AND p.unlinked_at IS NULL
			WHERE r.revoked_at IS NULL AND r.role IN (${roles.map((r) => `'${r}'`).join(", ")})`),
		db.prepare(`SELECT member_id, ${[...PARTS, ...READ].join(", ")} FROM member_characters WHERE member_id IN (${held})`),
		db.prepare(`SELECT member_id, drawing, shown, ${READ.join(", ")} FROM member_originals WHERE member_id IN (${held})`),
		db.prepare(`SELECT member_id, ${MANAGER.join(", ")} FROM member_managers WHERE shown = 1 AND member_id IN (${held})`),
	]);
	const by = (rows) => new Map(rows.results.map((r) => [r.member_id, r])), [parts, own, staff] = [looks, originals, managers].map(by), out = new Map();
	const character = (id, player) => {
		const drawn = own.get(id);
		if (staff.has(id)) return toManager(staff.get(id));
		if (drawn?.shown === 1 && DRAWINGS.includes(drawn.drawing)) return { drawing: drawn.drawing, ...toWorn(drawn, true) };
		return parts.has(id) ? toLook(parts.get(id), Boolean(drawn) || Boolean(player && isCaptain(player))) : null;
	};
	for (const r of [...people.results].sort((a, b) => roles.indexOf(a.role) - roles.indexOf(b.role) || a.name.localeCompare(b.name, "ko"))) {
		const key = `${r.season} ${r.member_id}`, one = out.get(key);
		if (one) { if (!one.roles.includes(LISTED[r.role])) one.roles.push(LISTED[r.role]); }
		else out.set(key, { season: r.season, name: r.name, roles: [LISTED[r.role]], player_id: r.player_id, character: character(r.member_id, r.player_id) });
	}
	for (const { season, name, role } of past) {
		const same = [...new Map(people.results.filter((r) => r.name === name).map((r) => [r.member_id, r])).values()], who = same.length === 1 ? same[0] : null;
		out.set(`${season} past ${name}`, { season, name, roles: [role], player_id: who?.player_id ?? null, character: who && character(who.member_id, who.player_id) });
	}
	return [...out.values()];
}

/** body: { key, look }, { key, original: what it wears } or { key, manager }. `guard` = previewGuard(...) of the route; it, the member's place, the armband and the staff role a first manager needs are checked in the same statement. */
export async function saveCharacter({ db, season, me, key, body: b, now, captain, guard = "1" }) {
	if (!b || typeof b.key !== "string") return { status: "bad_request" };
	const drawn = Object.hasOwn(b, "original"), manager = Object.hasOwn(b, "manager");
	if (Object.keys(b).length !== 2 || !(manager ? isManagerLook(b.manager) : drawn ? isWorn(b.original) : isLook(b.look))) return { status: "bad_request" };
	if (b.key !== key) return { status: "changed" };
	const at = new Date(now).toISOString(), still = `EXISTS (SELECT 1 FROM members m JOIN member_terms t ON t.member_id = m.member_id AND t.season = ?2 AND t.status = 'active'
			WHERE m.member_id = ?1 AND m.purged_at IS NULL) AND ${guard}`;
	if (manager) {
		const r = await db.prepare(`INSERT INTO member_managers (member_id, ${MANAGER.join(", ")}, shown, updated_at)
			SELECT ?1, ${MANAGER.map((_, i) => `?${i + 4}`).join(", ")}, 1, ?3 WHERE ${still}
			AND (EXISTS (SELECT 1 FROM member_managers WHERE member_id = ?1) OR EXISTS (SELECT 1 FROM role_grants r WHERE r.member_id = ?1 AND r.season = ?2 AND r.revoked_at IS NULL))
			ON CONFLICT (member_id) DO UPDATE SET ${MANAGER.map((c) => `${c} = excluded.${c}`).join(", ")}, shown = 1, updated_at = excluded.updated_at`)
			.bind(me.member_id, season, at, ...values(b.manager, MANAGER)).run();
		return { status: r.meta?.changes ? "ok" : "not_yours" };
	}
	const columns = drawn ? WORN : [...PARTS, ...WORN], armband = (n) => (b.look?.band ? `(EXISTS (SELECT 1 FROM member_originals WHERE member_id = ?1)
			OR EXISTS (SELECT 1 FROM member_players WHERE member_id = ?1 AND unlinked_at IS NULL AND player_id = ?${n}))` : "1"), wearer = b.look?.band ? [captain ?? null] : [];
	const [, r] = await db.batch([
		// On the same conditions as the save below, in the same transaction: a refused one leaves the manager where it was.
		db.prepare(`UPDATE member_managers SET shown = 0, updated_at = ?3 WHERE member_id = ?1 AND shown = 1 AND ${still}
			AND ${drawn ? "EXISTS (SELECT 1 FROM member_originals WHERE member_id = ?1)" : armband(4)}`).bind(me.member_id, season, at, ...wearer),
		...(drawn
		? [db.prepare(`UPDATE member_originals SET shown = 1, ${columns.map((c, i) => `${c} = ?${i + 4}`).join(", ")}, updated_at = ?3 WHERE member_id = ?1 AND ${still}`)
			.bind(me.member_id, season, at, ...values(b.original, columns))]
		: [db.prepare(`INSERT INTO member_characters (member_id, ${columns.join(", ")}, updated_at)
			SELECT ?1, ${columns.map((_, i) => `?${i + 4}`).join(", ")}, ?3 WHERE ${still} AND ${armband(columns.length + 4)}
			ON CONFLICT (member_id) DO UPDATE SET ${columns.map((c) => `${c} = excluded.${c}`).join(", ")}, updated_at = excluded.updated_at`)
			.bind(me.member_id, season, at, ...values(b.look, columns), ...wearer),
		db.prepare(`UPDATE member_originals SET shown = 0, updated_at = ?3 WHERE member_id = ?1 AND shown = 1 AND ${still}`).bind(me.member_id, season, at)])]);
	return { status: r.meta?.changes ? "ok" : "not_yours" };
}

/**
 * body: { key }: the picked parts, or { key, manager: true }: the manager. Gone from the table, not hidden. An original isn't the member's to
 * delete here; it, or else the manager, is the one shown once the parts are gone. Nothing there already: "ok".
 */
export async function removeCharacter({ db, me, key, body: b, now }) {
	if (!b || typeof b.key !== "string" || (Object.hasOwn(b, "manager") && b.manager !== true)) return { status: "bad_request" };
	if (b.key !== key) return { status: "changed" };
	const at = new Date(now).toISOString();
	if (b.manager) await db.prepare("DELETE FROM member_managers WHERE member_id = ?1").bind(me.member_id).run();
	else await db.batch([
		db.prepare("DELETE FROM member_characters WHERE member_id = ?1").bind(me.member_id),
		db.prepare("UPDATE member_originals SET shown = 1, updated_at = ?2 WHERE member_id = ?1 AND shown = 0").bind(me.member_id, at),
		db.prepare("UPDATE member_managers SET shown = 1, updated_at = ?2 WHERE member_id = ?1 AND shown = 0 AND NOT EXISTS (SELECT 1 FROM member_originals WHERE member_id = ?1)").bind(me.member_id, at),
	]);
	return { status: "ok" };
}
