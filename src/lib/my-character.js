// My KICKS 내 캐릭터: a member's own drawn character, kept as the parts they picked
// (src/lib/character/parts.js) in member_characters (migrations-members/0020_member_characters.sql).
// Only the member sees it. A write answers { status }: "ok", or a code for the API.
//
// A member with a hand-drawn original (member_originals, migrations-members/0021_member_originals.sql;
// src/lib/character/originals.js) can show that instead, in the uniform they pick. Rows there are put in
// by hand: nothing here adds one, so saving an original without one is refused. Whichever was saved last
// is the one shown, and the other stays.
//
// `key` stands for the member in the browser (screenKey in login.js): the screen sends back the one it
// was drawn with, so a look made before someone else signed in there is never saved as theirs.
// Saving the same look again is harmless; the last one saved counts.
import { KINDS, isLook, toLook } from "./character/parts.js";
import { isWorn, toOriginal } from "./character/originals.js";

const COLUMNS = KINDS.map((k) => k.id);

/** { look }: null while none is saved. With `original` ({ drawing, shown, kit, band }) only for a member who has one. */
export async function readCharacter({ db, me }) {
	const [looks, originals] = await db.batch([
		db.prepare(`SELECT ${COLUMNS.join(", ")} FROM member_characters WHERE member_id = ?1`).bind(me.member_id),
		db.prepare("SELECT drawing, shown, kit, band FROM member_originals WHERE member_id = ?1").bind(me.member_id),
	]);
	const row = looks.results[0], original = toOriginal(originals.results[0]);
	return { look: row ? toLook(row) : null, ...(original && { original }) };
}

/** body: { key, look } or { key, original: { kit, band } }. `guard` = previewGuard(...) of the route; it and the member's place are checked in the same statement. */
export async function saveCharacter({ db, season, me, key, body: b, now, guard = "1" }) {
	if (!b || typeof b.key !== "string") return { status: "bad_request" };
	const drawn = Object.hasOwn(b, "original");
	if (drawn ? Object.hasOwn(b, "look") || !isWorn(b.original) : !isLook(b.look)) return { status: "bad_request" };
	if (b.key !== key) return { status: "changed" };
	const at = new Date(now).toISOString(), still = `EXISTS (SELECT 1 FROM members m JOIN member_terms t ON t.member_id = m.member_id AND t.season = ?2 AND t.status = 'active'
			WHERE m.member_id = ?1 AND m.purged_at IS NULL) AND ${guard}`;
	const [r] = await db.batch(drawn
		? [db.prepare(`UPDATE member_originals SET shown = 1, kit = ?4, band = ?5, updated_at = ?3 WHERE member_id = ?1 AND ${still}`)
			.bind(me.member_id, season, at, b.original.kit, b.original.band ? 1 : 0)]
		: [db.prepare(`INSERT INTO member_characters (member_id, ${COLUMNS.join(", ")}, updated_at)
			SELECT ?1, ${COLUMNS.map((_, i) => `?${i + 4}`).join(", ")}, ?3 WHERE ${still}
			ON CONFLICT (member_id) DO UPDATE SET ${COLUMNS.map((c) => `${c} = excluded.${c}`).join(", ")}, updated_at = excluded.updated_at`)
			.bind(me.member_id, season, at, ...COLUMNS.map((c) => b.look[c])),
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
