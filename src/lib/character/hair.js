// 내 캐릭터's hair colours, put on when drawn: the drawings are all black hair, and stay as they are. Black is
// the drawing's own. Each other colour is four shades, from the strands' dark lines to their shine; how light a
// pixel is in the drawing says which. The outline around the hair stays the drawing's black, so a light colour
// keeps the pixel look; hair thinner than two outlines (beside the neck) is all outline. Brows stay dark.
const LIGHT = [14, 28, 48, 72]; // of the drawing, for the four shades
export const DYES = {
	"dark-brown": ["#261610", "#3e261c", "#5c3c2c", "#76503c"],
	brown: ["#422616", "#684026", "#92603c", "#b27c52"],
	ash: ["#423a36", "#685e58", "#8e827a", "#aca096"],
	blond: ["#966830", "#cc9a52", "#eec87c", "#fce4a8"],
};
/** The colour that stands for it in the choices: the hair's most common shades mixed. */
export const SWATCH = { black: "#2b2024", "dark-brown": "#4d3124", brown: "#7d5031", ash: "#7b7069", blond: "#ddb167" };
export const DYED = /^(hair|back)-/;
export const EDGE = 9; // the outline: one block of the drawing is 13 pixels, its line a little less

const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
/** For every pixel: is everything within EDGE of it (a square) in the hair? */
function inner(data, w, h) {
	const solid = new Uint8Array(w * h), across = new Uint8Array(w * h), out = new Uint8Array(w * h), n = 2 * EDGE + 1;
	for (let i = 0; i < w * h; i++) solid[i] = data[i * 4 + 3] > 128 ? 1 : 0;
	/** One direction: a run of n solid pixels marks its middle. */
	const sweep = (from, to, lines, length, step, stride) => {
		for (let l = 0; l < lines; l++) for (let i = 0, run = 0; i < length; i++) {
			const at = l * stride + i * step;
			run = from[at] ? run + 1 : 0;
			if (run >= n) to[at - EDGE * step] = 1;
		}
	};
	sweep(solid, across, h, w, 1, w);
	sweep(across, out, w, h, w, 1);
	return out;
}
/** The same for one piece of a hair. `all`: RGBA of the whole hair where this piece is, and EDGE further on every side. */
function innerPiece(all, w, h) {
	const wide = w + 2 * EDGE, whole = inner(all, wide, h + 2 * EDGE), out = new Uint8Array(w * h);
	for (let y = 0; y < h; y++) out.set(whole.subarray((y + EDGE) * wide + EDGE, (y + EDGE) * wide + EDGE + w), y * w);
	return out;
}
/** Colours one hair picture in place. data: RGBA, w: its width in pixels, colour: a code of DYES, or four shades (the manager's, whose hair comes in pieces: `all`, see innerPiece). */
export function dye(data, w, colour, all) {
	if (!Array.isArray(colour) && !Object.hasOwn(DYES, colour)) return data;
	const shades = (Array.isArray(colour) ? colour : DYES[colour]).map(hex), h = data.length / 4 / w, inside = all ? innerPiece(all, w, h) : inner(data, w, h), seen = new Map();
	for (let i = 0; i < data.length; i += 4) {
		if (!data[i + 3]) continue;
		const light = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
		if (light < 30 && !inside[i / 4]) continue;
		const key = Math.round(light * 4);
		let c = seen.get(key);
		if (!c) {
			const k = light < LIGHT[1] ? 0 : light < LIGHT[2] ? 1 : 2, t = Math.min(1, Math.max(0, (light - LIGHT[k]) / (LIGHT[k + 1] - LIGHT[k])));
			seen.set(key, c = shades[k].map((v, j) => Math.round(v + (shades[k + 1][j] - v) * t)));
		}
		[data[i], data[i + 1], data[i + 2]] = c;
	}
	return data;
}
