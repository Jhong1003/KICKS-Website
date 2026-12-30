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

const PARTS = KINDS.map((k) => k.id), WORN = Object.keys(FIRST_WORN);
/** What is read of a row: also the uniform once picked, for the socks that go with it. */
const READ = [...WORN, "kit"];
const values = (x, columns) => columns.map((c) => (c === "band" ? Number(x.band) : x[c]));

/**
 * { look, armband }: look null while none is saved; armband = this member may wear it. With `original`
 * ({ drawing, shown, and what it wears }) only for a member who has one there are pictures of.
 */
export async function readCharacter({ db, me, captain }) {
	const [looks, originals] = await db.batch([
		db.prepare(`SELECT ${[...PARTS, ...READ].join(", ")} FROM member_characters WHERE member_id = ?1`).bind(me.member_id),
		db.prepare(`SELECT drawing, shown, ${READ.join(", ")} FROM member_originals WHERE member_id = ?1`).bind(me.member_id),
	]);
	const row = looks.results[0], own = originals.results[0], armband = Boolean(captain || own);
	return { look: row ? toLook(row, armband) : null, armband,
		...(own && DRAWINGS.includes(own.drawing) && { original: { drawing: own.drawing, shown: own.shown === 1, ...toWorn(own, armband) } }) };
}

/**
 * What the public player pages draw: [{ player_id, character }], one per live player link of a member who has
 * saved a character and isn't purged. character = the codes to draw it with and nothing else: a look, or
 * { drawing, ...what it wears }. Being active this semester isn't asked: a player's page stays, and so does
 * who is on it. The armband by the same rule as in My KICKS, asked again on every read.
 */
export async function readShown({ db, isCaptain }) {
	const theirs = `JOIN member_players p ON p.member_id = x.member_id AND p.unlinked_at IS NULL JOIN members m ON m.member_id = x.member_id AND m.purged_at IS NULL ORDER BY p.player_id`;
	const [looks, originals] = await db.batch([
		db.prepare(`SELECT p.player_id, ${[...PARTS, ...READ].map((c) => `x.${c}`).join(", ")} FROM member_characters x ${theirs}`),
		db.prepare(`SELECT p.player_id, x.drawing, x.shown, ${READ.map((c) => `x.${c}`).join(", ")} FROM member_originals x ${theirs}`),
	]);
	const own = new Map(originals.results.map((r) => [r.player_id, r])), out = new Map();
	for (const r of looks.results) out.set(r.player_id, toLook(r, own.has(r.player_id) || isCaptain(r.player_id)));
	for (const [id, r] of own) if (r.shown === 1 && DRAWINGS.includes(r.drawing)) out.set(id, { drawing: r.drawing, ...toWorn(r, true) });
	return [...out].map(([player_id, character]) => ({ player_id, character }));
}

/** body: { key, look } or { key, original: what it wears }. `guard` = previewGuard(...) of the route; it, the member's place and the armband are checked in the same statement. */
export async function saveCharacter({ db, season, me, key, body: b, now, captain, guard = "1" }) {
	if (!b || typeof b.key !== "string") return { status: "bad_request" };
	const drawn = Object.hasOwn(b, "original");
	if (drawn ? Object.hasOwn(b, "look") || !isWorn(b.original) : !isLook(b.look)) return { status: "bad_request" };
	if (b.key !== key) return { status: "changed" };
	const at = new Date(now).toISOString(), still = `EXISTS (SELECT 1 FROM members m JOIN member_terms t ON t.member_id = m.member_id AND t.season = ?2 AND t.status = 'active'
			WHERE m.member_id = ?1 AND m.purged_at IS NULL) AND ${guard}`;
	const columns = drawn ? WORN : [...PARTS, ...WORN], armband = b.look?.band ? `(EXISTS (SELECT 1 FROM member_originals WHERE member_id = ?1)
			OR EXISTS (SELECT 1 FROM member_players WHERE member_id = ?1 AND unlinked_at IS NULL AND player_id = ?${columns.length + 4}))` : "1";
	const [r] = await db.batch(drawn
		? [db.prepare(`UPDATE member_originals SET shown = 1, ${columns.map((c, i) => `${c} = ?${i + 4}`).join(", ")}, updated_at = ?3 WHERE member_id = ?1 AND ${still}`)
			.bind(me.member_id, season, at, ...values(b.original, columns))]
		: [db.prepare(`INSERT INTO member_characters (member_id, ${columns.join(", ")}, updated_at)
			SELECT ?1, ${columns.map((_, i) => `?${i + 4}`).join(", ")}, ?3 WHERE ${still} AND ${armband}
			ON CONFLICT (member_id) DO UPDATE SET ${columns.map((c) => `${c} = excluded.${c}`).join(", ")}, updated_at = excluded.updated_at`)
			.bind(me.member_id, season, at, ...values(b.look, columns), ...(b.look.band ? [captain ?? null] : [])),
		db.prepare(`UPDATE member_originals SET shown = 0, updated_at = ?3 WHERE member_id = ?1 AND shown = 1 AND ${still}`).bind(me.member_id, season, at)]);
	return { status: r.meta?.changes ? "ok" : "not_yours" };
}

/** The picked parts: gone from the table, not hidden. An original isn't the member's to delete here; it is the one shown then. Nothing there already: "ok". */
export async function removeCharacter({ db, me, key, body: b, now }) {
	if (!b || typeof b.key !== "string") return { status: "bad_request" };
	if (b.key !== key) return { status: "changed" };
	await db.batch([
		db.prepare("DELETE FROM member_characters WHERE member_id = ?1").bind(me.member_id),
		db.prepare("UPDATE member_originals SET shown = 1, updated_at = ?2 WHERE member_id = ?1 AND shown = 0").bind(me.member_id, new Date(now).toISOString()),
	]);
	return { status: "ok" };
}
