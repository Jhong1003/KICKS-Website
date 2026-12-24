// My KICKS 내 캐릭터: a member's own drawn character, kept as the parts they picked
// (src/lib/character/parts.js) in member_characters (migrations-members/0020_member_characters.sql).
// Only the member sees it. A write answers { status }: "ok", or a code for the API.
//
// `key` stands for the member in the browser (screenKey in login.js): the screen sends back the one it
// was drawn with, so a look made before someone else signed in there is never saved as theirs.
// Saving the same look again is harmless; the last one saved counts.
import { KINDS, isLook, toLook } from "./character/parts.js";

const COLUMNS = KINDS.map((k) => k.id);

/** The look, or null while none is saved. */
export async function readCharacter({ db, me }) {
	const row = await db.prepare(`SELECT ${COLUMNS.join(", ")} FROM member_characters WHERE member_id = ?1`).bind(me.member_id).first();
	return row ? toLook(row) : null;
}

/** `guard` = previewGuard(...) of the route; it and the member's place are checked in the same statement. */
export async function saveCharacter({ db, season, me, key, body: b, now, guard = "1" }) {
	if (!b || typeof b.key !== "string" || !isLook(b.look)) return { status: "bad_request" };
	if (b.key !== key) return { status: "changed" };
	const r = await db.prepare(`INSERT INTO member_characters (member_id, ${COLUMNS.join(", ")}, updated_at)
		SELECT ?1, ${COLUMNS.map((_, i) => `?${i + 4}`).join(", ")}, ?3
		WHERE EXISTS (SELECT 1 FROM members m JOIN member_terms t ON t.member_id = m.member_id AND t.season = ?2 AND t.status = 'active'
			WHERE m.member_id = ?1 AND m.purged_at IS NULL) AND ${guard}
		ON CONFLICT (member_id) DO UPDATE SET ${COLUMNS.map((c) => `${c} = excluded.${c}`).join(", ")}, updated_at = excluded.updated_at`)
		.bind(me.member_id, season, new Date(now).toISOString(), ...COLUMNS.map((c) => b.look[c])).run();
	return { status: r.meta?.changes ? "ok" : "not_yours" };
}

/** Gone from the table, not hidden. Nothing there already: "ok". */
export async function removeCharacter({ db, me, key, body: b }) {
	if (!b || typeof b.key !== "string") return { status: "bad_request" };
	if (b.key !== key) return { status: "changed" };
	await db.prepare("DELETE FROM member_characters WHERE member_id = ?1").bind(me.member_id).run();
	return { status: "ok" };
}
