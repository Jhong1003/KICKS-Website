// The manager's colours (manager.js), put on when drawn: the pictures stay as they are, in the drawing's own colours
// (skin 3, black hair, brown eyes, normal blush), and with those picked nothing is changed. Skin goes together on the
// face, ears, neck, arms, hands and legs, never on the uniform; the hair is coloured like the player's (hair.js).
import { dye, DYES, SWATCH } from "./hair.js";
import { skinHex, skinLab, skinRgb } from "./skin.js";

/** skin, its shadow, cheeks, lines | lower lip, lips: read off the confirmed sheet of the six tones. */
const TONES = {
	1: ["#fddfcb", "#fdceb3", "#fdc7b6", "#ad593c", "#f49a83", "#bd4940"],
	2: ["#fcd3b5", "#fcc09c", "#fcb99f", "#a85033", "#f4957c", "#bb453a"],
	3: ["#fecca5", "#fcb081", "#fda891", "#a54622", "#fa947d", "#c0382e"],
	4: ["#eab58e", "#e5a072", "#e49976", "#8f4024", "#e4856d", "#a8372d"],
	5: ["#daa47c", "#d08d60", "#ce8666", "#7c381f", "#d57a65", "#972d27"],
	6: ["#cb946b", "#bd7b50", "#b97457", "#6a3019", "#c76f5b", "#872322"],
};
const HAIR = { ...DYES,
	choco: ["#341c1c", "#543031", "#764844", "#99655a"],
	"ash-beige": ["#655043", "#917965", "#bba48a", "#e2cfb4"],
	burgundy: ["#391623", "#602237", "#86394d", "#af5b6b"],
};
const IRIS = { black: "#231e24", "dark-brown": "#42251f", brown: "#633224", "light-brown": "#a46131" };
/** The colour that stands for each choice. */
export const SWATCHES = {
	skin: Object.fromEntries(Object.entries(TONES).map(([k, [base]]) => [k, base])),
	dye: { ...SWATCH, choco: "#653c3a", "ash-beige": "#a68f78", burgundy: "#732e42" },
	iris: IRIS,
};
const LINE = "#070308", CHEEK = skinHex(TONES[3][2]), STRONG = skinHex("#f9877c").map((v, i) => v - CHEEK[i]);
const lab = (h) => skinLab(skinHex(h)), clamp = (v) => Math.min(1, Math.max(0, v));
/** Each colour to where as light a colour goes, between the given pairs (light to dark). */
function along(from, to) {
	const src = from.map(lab), dst = to.map(lab), seen = new Map();
	return (r, g, b) => {
		const key = (r << 16) | (g << 8) | b;
		if (!seen.has(key)) {
			const p = skinLab([r, g, b]);
			let k = 0;
			while (k < src.length - 2 && p[0] < src[k + 1][0]) k++;
			const t = clamp((src[k][0] - p[0]) / (src[k][0] - src[k + 1][0]));
			seen.set(key, skinRgb([0, 1, 2].map((j) => dst[k][j] + (dst[k + 1][j] - dst[k][j]) * t + (j ? (p[j] - (src[k][j] + (src[k + 1][j] - src[k][j]) * t)) * 0.5 : 0))));
		}
		return seen.get(key);
	};
}
/** Is this pixel of a body skin? The gold on two of the shirts is close to it, so where it is counts too (x, y on the sheet). */
const ofBody = (x, y, r, g, b) => r - b > 24 && g > b + 5 && r > 70 && r - g > 0.72 * (g - b)
	&& ((y < 735 && x > 427 && x < 538) || (y > 880 && y < 1345 && (x < (y < 1095 ? 350 : 337) || x > (y < 1095 ? 606 : 620) || y > 1215)));
/** In a picture of hair: the ears, and the forehead's shadow. Hair is never yellowish. */
const ofHair = (r, g, b) => r - b > 40 && g > b + 10;

/** What of a look this picture is coloured by, as one word; null = it is shown as it is drawn. */
export function inkOf(name, { face, skin, dye: hair, iris, blush }) {
	const kind = name.split("-")[1], tone = skin === "3" ? "" : skin;
	const all = { back: [tone, hair === "black" ? "" : `${hair} ${face}`], body: [tone], arm: [tone], mouth: [tone], face: [tone, blush === "normal" ? "" : blush], eye: [tone, iris === "brown" ? "" : iris] };
	const ink = (all[["hair", "bang"].includes(kind) ? "back" : kind] ?? []);
	return ink.some(Boolean) ? ink.join(" ") : null;
}
/**
 * A hair is cut into pieces (behind, in front, bangs), and only the edge of all of it together is its outline: for one
 * piece, what counts as hair around it. [picture, how it is put on]: what is behind the face and the shirt can't be seen.
 */
export const aroundHair = (name, { hair, face }) => (/^mgr-(back|hair|bang)-/.test(name) ? [[`mgr-back-${hair}`, "source-over"], [`mgr-face-${face}`, "destination-out"], [BODY, "destination-out"], [`mgr-hair-${hair}`, "source-over"], [`mgr-bang-${hair}`, "source-over"], [name, "source-over"]] : null);
/** [x, y, w, h]: the shirt, near enough. */
export const BODY = Object.freeze([290, 680, 385, 952]);
/** Colours one picture in place. data: RGBA, w: its width, [left, top]: its place on the sheet, all: aroundHair put together, EDGE (hair.js) larger on every side. */
export function ink(name, data, w, [left, top], { skin, dye: hair, iris, blush }, all) {
	const kind = name.split("-")[1], tone = TONES[skin] ?? TONES[3], own = TONES[3], is = (...k) => k.includes(kind);
	const moved = tone === own ? () => () => null : along; // the drawing's own skin: nothing to change
	const skinned = moved(["#ffffff", own[0], own[1], own[3], LINE], ["#ffffff", tone[0], tone[1], tone[3], LINE]);
	const lips = moved([own[0], own[4], own[5], LINE], [tone[0], tone[4], tone[5], LINE]);
	const base = skinHex(tone[0]), cheek = skinHex(tone[2]);
	const blushed = { none: base, light: base.map((v, i) => Math.round((v + cheek[i]) / 2)), strong: cheek.map((v, i) => Math.max(0, v + STRONG[i])) }[blush] ?? cheek;
	const eye = skinHex(IRIS[iris] ?? IRIS.brown), brown = skinHex(IRIS.brown), dark = skinHex("#0c060b");
	// The ears and a hair tie keep their colours under the hair's.
	const before = is("back", "hair", "bang") && Object.hasOwn(HAIR, hair) ? new Uint8ClampedArray(data) : null;
	if (before) dye(data, w, HAIR[hair], all);
	for (let i = 0; i < data.length; i += 4) {
		if (!data[i + 3]) continue;
		const at = before ?? data, r = at[i], g = at[i + 1], b = at[i + 2];
		let c = null;
		if (is("body")) c = ofBody(left + (i / 4) % w, top + ((i / 4 / w) | 0), r, g, b) && skinned(r, g, b);
		else if (is("back", "hair", "bang")) c = ofHair(r, g, b) ? skinned(r, g, b) ?? [r, g, b] : before && Math.min(r, g, b) > 100 && Math.max(r, g, b) - Math.min(r, g, b) < 22 && [r, g, b];
		else if (is("face")) c = r === CHEEK[0] && g === CHEEK[1] && b === CHEEK[2] ? blushed : r - b > 20 && skinned(r, g, b);
		else if (is("arm")) c = r - b > 20 && skinned(r, g, b);
		else if (is("mouth")) c = b <= 200 && lips(r, g, b); // teeth stay white
		else if (is("eye")) {
			if (r > 190) c = r - b > 30 && skinned(r, g, b);
			else if (r - b > 4 && iris !== "brown") { const t = Math.min(1.2, Math.max(0, (r - dark[0]) / (brown[0] - dark[0]))); c = eye.map((v, j) => Math.round(Math.min(255, dark[j] + (v - dark[j]) * t))); }
		}
		if (c) [data[i], data[i + 1], data[i + 2]] = c;
	}
	return data;
}
