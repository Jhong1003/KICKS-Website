// 내 캐릭터: what a character wears — uniform, socks, boots, earrings, shirt number, captain's armband.
// The same for the parts anyone can pick (parts.js) and for the hand-drawn original one member has
// besides them (member_originals in the members database, put there by hand; who that is stands nowhere
// here). Shared by the screen (maker.ts), the drawing (draw.ts) and the server (src/lib/my-character.js).
// The armband is only for the captain of a team in the current league, and for a member with an original:
// the server decides (src/lib/my-character.js), and the screen offers it to nobody else.
//
// To change a colour, change it here and nowhere else: clothes are coloured when they are drawn (`wear`).
// The uniforms' are read from the club's design draft, not final yet. A code is what gets stored: never
// reuse or rename one.
/**
 * { id, en, ko, items: [code, en, ko, cloth, trim] }, in the order shown. trim = the uniform's letters,
 * shoulder stripes, collar and cuffs; the socks' stripes; the boots' laces. cloth null = the drawing's own.
 * Socks "match" follow the uniform: they take the pair with its code. Boots "lines" are the original's own.
 */
export const WEAR = Object.freeze([
	{ id: "kit", en: "Uniform", ko: "유니폼", items: [
		["white", "White", "흰색", null, "#1f2a52"], ["blue", "Blue", "파랑", "#1163ad", "#ffffff"], ["burgundy", "Burgundy", "버건디", "#741d26", "#cca55e"]] },
	{ id: "socks", en: "Socks", ko: "양말", items: [
		["match", "Match the uniform", "유니폼에 맞춤"], ["white", "White, navy stripes", "흰색·남색 줄", null, null], ["blue", "Blue, white stripes", "파랑·흰 줄", "#1163ad", "#ffffff"],
		["burgundy", "Burgundy, gold stripes", "버건디·금색 줄", "#741d26", "#cca55e"], ["black", "Black, white stripes", "검정·흰 줄", "#2d2a32", "#ffffff"],
		["navy", "Navy, white stripes", "남색·흰 줄", "#1f2a52", "#ffffff"], ["plain", "Plain white", "흰색·줄 없음", "#faf9fc", "#faf9fc"]] },
	{ id: "boots", en: "Boots", ko: "축구화", items: [
		["black", "Black", "검정", "#35323b", "#d2cfd6"], ["lines", "Black, two lines", "검정·두 줄", null, null], ["white", "White", "흰색", "#f4f3f7", "#b9b7c6"], ["red", "Red", "빨강", "#d3202c", "#ffffff"],
		["blue", "Blue", "파랑", "#1b62d6", "#ffffff"], ["volt", "Neon green", "형광 연두", "#c6ee1e", "#2a2830"], ["pink", "Neon pink", "형광 핑크", "#ff4f9a", "#ffffff"]] },
	{ id: "ears", en: "Earrings", ko: "귀걸이", items: [["none", "None", "없음"], ["silver", "Silver", "은색"], ["gold", "Gold", "금색"]] },
]);
/** How a character made from parts starts, and what stands in for something no longer offered. number: 0-99, or null for none. */
export const FIRST_WORN = Object.freeze({ kit: "white", socks: "match", boots: "black", ears: "none", number: null, band: false });
/** The hand-drawn originals there are pictures of. */
export const DRAWINGS = Object.freeze(["1"]);

const KEYS = Object.keys(FIRST_WORN);
const itemOf = (id, code) => WEAR.find((k) => k.id === id).items.find(([c]) => c === code);
const isNumber = (n) => Number.isInteger(n) && n >= 0 && n <= 99;
/** Everything worn, each one offered; `more` = the other keys x may have (and must). */
export const isWorn = (x, more = []) => Boolean(x) && typeof x === "object" && !Array.isArray(x) && Object.keys(x).length === KEYS.length + more.length && [...KEYS, ...more].every((k) => Object.hasOwn(x, k))
	&& WEAR.every((k) => typeof x[k.id] === "string" && Boolean(itemOf(k.id, x[k.id]))) && (x.number === null || isNumber(x.number)) && typeof x.band === "boolean";
/** What a stored row wears. `captain` = may wear the armband now: without that it is off, whatever was saved. */
export const toWorn = (row, captain) => ({
	...Object.fromEntries(WEAR.map((k) => [k.id, itemOf(k.id, row[k.id]) ? row[k.id] : FIRST_WORN[k.id]])),
	number: isNumber(row.number) ? row.number : null, band: Boolean(captain) && row.band === 1,
});
/** Only what is worn of a whole character. */
export const wornOf = (x) => Object.fromEntries(KEYS.map((k) => [k, x[k]]));
export const sameWorn = (a, b) => KEYS.every((k) => a[k] === b[k]);

/** The two colours of what is worn there: { cloth, trim }, null = the drawing's own. */
export function colours(id, worn) {
	const [, , , cloth, trim] = itemOf(id, id === "socks" && worn.socks === "match" ? worn.kit : worn[id]);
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

// The shirt number, drawn as blocks: on the shirt under the letters, and on one leg of the shorts.
const DIGITS = [
	".####. ###### ##..## ##..## ##..## ##..## ##..## ###### .####.", "..##.. .###.. ####.. ..##.. ..##.. ..##.. ..##.. ###### ######",
	".####. ###### ##..## ....## ...##. ..##.. .##... ###### ######", ".####. ###### ##..## ....## ..###. ....## ##..## ###### .####.",
	"...##. ..###. .####. ##.##. ##.##. ###### ###### ...##. ...##.", "###### ###### ##.... #####. ###### ....## ##..## ###### .####.",
	".####. ###### ##.... #####. ###### ##..## ##..## ###### .####.", "###### ###### ....## ...##. ...##. ..##.. ..##.. .##... .##...",
	".####. ###### ##..## .####. ###### ##..## ##..## ###### .####.", ".####. ###### ##..## ##..## ###### .##### ....## ###### .####.",
].map((d) => d.split(" "));
/** The blocks of a number on the parts' sheet: [x, y, size, "#rrggbb"]. */
export function numberBlocks({ number, kit }) {
	if (number === null) return [];
	const digits = [...String(number)].map(Number), out = [];
	const put = (middle, top, size, colour) => {
		const left = middle - ((7 * digits.length - 1) * size) / 2;
		digits.forEach((d, i) => DIGITS[d].forEach((row, r) => [...row].forEach((on, c) => { if (on === "#") out.push([left + (i * 7 + c) * size, top + r * size, size, colour]); })));
	};
	put(482, 994, 10, itemOf("kit", kit)[4]);
	put(digits.length === 1 ? 604 : 589, 1196, 6, "#ffffff");
	return out;
}
