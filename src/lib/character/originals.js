// 내 캐릭터: a hand-drawn original that one member has besides the parts anyone can pick (parts.js),
// and what they can change on it: the uniform and the captain's armband. Who has one stands only in the
// members database (member_originals), put there by hand, never here: the screen (maker.ts) offers it to
// them alone, and the server (src/lib/my-character.js) can only change a row that is already there.
// Pictures: src/assets/character-originals/, made by scripts/make_character_original.mjs.
/**
 * The uniforms, in the order shown; the first is what a new row starts with. To change a colour,
 * change it here and nowhere else: the shirt is coloured when it is drawn (`wear`). Read from the
 * club's design draft, not final yet. cloth null = the drawing's own white; trim = letters, shoulder
 * stripes, collar and cuffs. A code is what gets stored: never reuse or rename one.
 */
export const KITS = Object.freeze([
	{ id: "white", en: "White", ko: "흰색", cloth: null, trim: "#1f2a52" },
	{ id: "blue", en: "Blue", ko: "파랑", cloth: "#1163ad", trim: "#ffffff" },
	{ id: "burgundy", en: "Burgundy", ko: "버건디", cloth: "#741d26", trim: "#cca55e" },
]);
/** The drawings there are pictures of. */
export const DRAWINGS = Object.freeze(["1"]);

const kitOf = (id) => KITS.find((k) => k.id === id);
/** What a member can choose on theirs, { kit, band }, and nothing else in it. */
export const isWorn = (x) => Boolean(x) && typeof x === "object" && !Array.isArray(x) && Object.keys(x).length === 2 && typeof x.kit === "string" && Boolean(kitOf(x.kit)) && typeof x.band === "boolean";
/** A stored row as { drawing, shown, kit, band }; null without a row, or without pictures of that drawing. */
export const toOriginal = (row) => (row && DRAWINGS.includes(row.drawing) ? { drawing: row.drawing, shown: row.shown === 1, kit: (kitOf(row.kit) ?? KITS[0]).id, band: row.band === 1 } : null);

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const WHITE = [250, 249, 252], INK = [13, 9, 11];
/**
 * The shirt in one uniform's colours, in place. data: RGBA of the drawing's `uniform` picture, where a
 * pixel's red is how light the cloth is, green how much of it is stripe, letter, collar or cuff, blue how
 * much is black outline; outside the shirt it is empty. What stays the drawing's own is left empty too.
 */
export function wear(data, id) {
	const { cloth, trim } = kitOf(id), base = cloth && rgb(cloth), line = rgb(trim);
	for (let i = 0; i < data.length; i += 4) {
		if (!data[i + 3]) continue;
		const light = data[i] / 255, a = data[i + 1] / 255, k = data[i + 2] / 255;
		if (!base && !a && !k) { data[i + 3] = 0; continue; }
		for (let j = 0; j < 3; j++) data[i + j] = Math.round((base ? base[j] * light : WHITE[j]) * Math.max(0, 1 - a - k) + line[j] * a + INK[j] * k);
	}
	return data;
}
