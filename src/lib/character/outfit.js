// 내 캐릭터: what a character wears. The uniform is the team's and nobody picks it (KITS here, which team
// wears which in team-kit.js); socks, boots, earrings, shirt number and the captain's armband are the member's.
// The same for the parts anyone can pick (parts.js) and for the hand-drawn original one member has
// besides them (member_originals in the members database, put there by hand; who that is stands nowhere
// here). Shared by the screen (maker.ts), the drawing (draw.ts) and the server (src/lib/my-character.js).
// The armband is only for the captain of a team in the current league, and for a member with an original:
// the server decides (src/lib/my-character.js), and the screen offers it to nobody else.
//
// To change a colour, change it here and nowhere else: clothes are coloured when they are drawn (`wear`).
// The codes in WEAR are what gets stored: never reuse or rename one.

/**
 * What a team can wear. SP27's three uniforms (the club's final design): cloth, and trim = letters, shoulder
 * stripes, collar and cuffs; cloth null = the drawing's own white. FA26 had no uniforms: there it is the vest
 * they played in, over a dark short-sleeved shirt, with the number given to them (vest_numbers in
 * team-kits.json) and no letters, badge or flag. mark = the cloth of the small uniform before a team's name
 * (src/lib/team-mark.js), where it isn't quite the drawing's.
 */
export const KITS = Object.freeze({
	white: { en: "White uniform", ko: "흰색 유니폼", cloth: null, trim: "#1f2a52" },
	blue: { en: "Blue uniform", ko: "파랑 유니폼", cloth: "#1058a8", trim: "#ffffff", mark: "#1163ad" },
	burgundy: { en: "Burgundy uniform", ko: "버건디 유니폼", cloth: "#741d26", trim: "#cca55e" },
	"vest-blue": { en: "Blue vest", ko: "파란 조끼", vest: "#2470dc" },
	"vest-red": { en: "Red vest", ko: "빨간 조끼", vest: "#e02b36" },
	"vest-yellow": { en: "Yellow vest", ko: "노란 조끼", vest: "#d3ee3a" },
});
const SHIRT = { cloth: "#35323b", trim: "#4b4753" }, VEST_INK = "#17151c";
export const isVest = (kit) => Boolean(KITS[kit].vest);
/** A character with the clothes of its team on: what gets drawn. kit: a code of KITS (else white); vest: the number on a vest, or null. */
export const dress = (character, { kit, vest } = {}) => ({ ...character, kit: Object.hasOwn(KITS, kit ?? "") ? kit : "white", vest: isVestNumber(vest) ? vest : null });
const isVestNumber = (n) => Number.isInteger(n) && n >= 1 && n <= 99;

/**
 * What a member picks: { id, en, ko, items: [code, en, ko, cloth, trim] }, in the order shown. trim = the
 * socks' stripes; the boots' laces. cloth null = the drawing's own. Boots "lines" are the original's own.
 */
export const WEAR = Object.freeze([
	{ id: "socks", en: "Socks", ko: "양말", items: [
		["white", "White, navy stripes", "흰색·남색 줄", null, null], ["blue", "Blue, white stripes", "파랑·흰 줄", "#1163ad", "#ffffff"],
		["burgundy", "Burgundy, gold stripes", "버건디·금색 줄", "#741d26", "#cca55e"], ["black", "Black, white stripes", "검정·흰 줄", "#2d2a32", "#ffffff"],
		["navy", "Navy, white stripes", "남색·흰 줄", "#1f2a52", "#ffffff"], ["plain", "Plain white", "흰색·줄 없음", "#faf9fc", "#faf9fc"]] },
	{ id: "boots", en: "Boots", ko: "축구화", items: [
		["black", "Black", "검정", "#35323b", "#d2cfd6"], ["lines", "Black, two lines", "검정·두 줄", null, null], ["white", "White", "흰색", "#f4f3f7", "#b9b7c6"], ["red", "Red", "빨강", "#d3202c", "#ffffff"],
		["blue", "Blue", "파랑", "#1b62d6", "#ffffff"], ["volt", "Neon green", "형광 연두", "#c6ee1e", "#2a2830"], ["pink", "Neon pink", "형광 핑크", "#ff4f9a", "#ffffff"]] },
	{ id: "ears", en: "Earrings", ko: "귀걸이", items: [["none", "None", "없음"], ["silver", "Silver", "은색"], ["gold", "Gold", "금색"]] },
]);
/** How a character made from parts starts, and what stands in for something no longer offered. number: 0-99, or null for none. */
export const FIRST_WORN = Object.freeze({ socks: "white", boots: "black", ears: "none", number: null, band: false });
/** The hand-drawn originals there are pictures of. */
export const DRAWINGS = Object.freeze(["1"]);

const KEYS = Object.keys(FIRST_WORN);
const itemOf = (id, code) => WEAR.find((k) => k.id === id).items.find(([c]) => c === code);
const isNumber = (n) => Number.isInteger(n) && n >= 0 && n <= 99;
/** Everything worn, each one offered; `more` = the other keys x may have (and must). */
export const isWorn = (x, more = []) => Boolean(x) && typeof x === "object" && !Array.isArray(x) && Object.keys(x).length === KEYS.length + more.length && [...KEYS, ...more].every((k) => Object.hasOwn(x, k))
	&& WEAR.every((k) => typeof x[k.id] === "string" && Boolean(itemOf(k.id, x[k.id]))) && (x.number === null || isNumber(x.number)) && typeof x.band === "boolean";
/**
 * What a stored row wears. `captain` = may wear the armband now: without that it is off, whatever was saved.
 * Until 2026-12-30 a uniform was picked too (`kit`, still in the row) and socks could be "match", the colours of
 * that uniform: such a row keeps the socks it always showed, under their own code.
 */
export const toWorn = (saved, captain) => {
	const row = saved.socks === "match" ? { ...saved, socks: saved.kit } : saved;
	return {
		...Object.fromEntries(WEAR.map((k) => [k.id, itemOf(k.id, row[k.id]) ? row[k.id] : FIRST_WORN[k.id]])),
		number: isNumber(row.number) ? row.number : null, band: Boolean(captain) && row.band === 1,
	};
};
/** Only what is worn of a whole character. */
export const wornOf = (x) => Object.fromEntries(KEYS.map((k) => [k, x[k]]));
export const sameWorn = (a, b) => KEYS.every((k) => a[k] === b[k]);

/** The two colours of a layer of clothing ("uniform", "shirt", "vest", "socks", "boots"): { cloth, trim }, null = the drawing's own. */
export function colours(layer, dressed) {
	if (layer === "shirt") return SHIRT;
	if (layer === "vest") return { cloth: KITS[dressed.kit].vest, trim: VEST_INK };
	if (layer === "uniform") return KITS[dressed.kit];
	const [, , , cloth, trim] = itemOf(layer, dressed[layer]);
	return { cloth, trim };
}
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const INK = [13, 9, 11], WHITE = [250, 249, 252];
/**
 * Colours one piece of clothing, in place. data: RGBA of its picture, where a pixel's red is how light the
 * cloth is, green how much of it is trim, blue how much is black outline; elsewhere it is empty. `full` =
 * the red that is the plain colour: above it (only the boots) the colour shines towards white. With no
 * cloth colour, what stays the drawing's own is left empty too.
 */
export function wear(data, { cloth, trim }, full = 255) {
	const base = cloth && rgb(cloth), line = rgb(trim);
	for (let i = 0; i < data.length; i += 4) {
		if (!data[i + 3]) continue;
		const light = Math.min(1, data[i] / full), shine = data[i] > full ? (data[i] - full) / (255 - full) : 0, a = data[i + 1] / 255, k = data[i + 2] / 255;
		if (!base && !a && !k) { data[i + 3] = 0; continue; }
		for (let j = 0; j < 3; j++) {
			const c = base ? base[j] * light : WHITE[j];
			data[i + j] = Math.round((c + (255 - c) * shine) * Math.max(0, 1 - a - k) + line[j] * a + INK[j] * k);
		}
	}
	return data;
}

// The number, drawn as blocks: on the shirt under the letters and on one leg of the shorts, or big on a vest.
const DIGITS = [
	".####. ###### ##..## ##..## ##..## ##..## ##..## ###### .####.", "..##.. .###.. ####.. ..##.. ..##.. ..##.. ..##.. ###### ######",
	".####. ###### ##..## ....## ...##. ..##.. .##... ###### ######", ".####. ###### ##..## ....## ..###. ....## ##..## ###### .####.",
	"...##. ..###. .####. ##.##. ##.##. ###### ###### ...##. ...##.", "###### ###### ##.... #####. ###### ....## ##..## ###### .####.",
	".####. ###### ##.... #####. ###### ##..## ##..## ###### .####.", "###### ###### ....## ...##. ...##. ..##.. ..##.. .##... .##...",
	".####. ###### ##..## .####. ###### ##..## ##..## ###### .####.", ".####. ###### ##..## ##..## ###### .##### ....## ###### .####.",
].map((d) => d.split(" "));
/** A number in blocks: [x, y, size, "#rrggbb"]. */
function blocks(number, middle, top, size, colour) {
	const digits = [...String(number)].map(Number), left = middle - ((7 * digits.length - 1) * size) / 2;
	return digits.flatMap((d, i) => DIGITS[d].flatMap((row, r) => [...row].flatMap((on, c) => (on === "#" ? [[left + (i * 7 + c) * size, top + r * size, size, colour]] : []))));
}
const onShorts = (number, middle, top) => blocks(number, middle, top, 6, "#ffffff");
/** The blocks of the number on the parts' sheet. The member's own is for a uniform; a vest has the one given. */
export function numberBlocks({ number, kit, vest }) {
	if (isVest(kit)) return vest === null ? [] : blocks(vest, 482, 872, 14, VEST_INK);
	return number === null ? [] : [...blocks(number, 482, 994, 10, KITS[kit].trim), ...onShorts(number, number < 10 ? 604 : 589, 1196)];
}
/** The number on the shorts of someone sitting on the bench (pose.ts), at the original's height: on the thigh. */
export const benchNumber = ({ number, kit }) => (isVest(kit) || number === null ? [] : onShorts(number, 766, 1149));
