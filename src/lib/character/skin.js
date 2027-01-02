// 내 캐릭터's skin tones, recoloured when drawn: the part pictures stay as they are.
// Skin tones. Tone 3 is the drawing's own colour and is never touched; the others move every skin colour along with its shadows and lines.
// base, shadow, ear line, nose, chin line | lip, lower lip, corner of the mouth
const SKIN_FROM = ["#fbbf95", "#f3a26a", "#b55c3e", "#a54c33", "#873925"], LIP_FROM = ["#e8745a", "#d76646", "#72170d"];
// The lips of the mouths drawn now: lower lip, upper lip, corners. Each tone moves them as far as it moves the first ones.
const LIPS = ["#f08a6a", "#d15846", "#4e1404"];
const SKINS = {
	1: [["#fedbc5", "#f6bd9a", "#bf6e54", "#b05e45", "#8d4432"], ["#e97e68", "#d96e55", "#781f14"]],
	2: [["#fdcdad", "#f5b083", "#ba6549", "#ab553c", "#8a3f2c"], ["#e97961", "#d86a4e", "#751b11"]],
	3: null,
	4: [["#e9ac81", "#da905c", "#a05136", "#91442d", "#753320"], ["#d86851", "#c55a3f", "#63140c"]],
	5: [["#d7996d", "#c27e4f", "#8c462e", "#7e3b27", "#642d1c"], ["#c85d48", "#b34e38", "#55120a"]],
	6: [["#c6875a", "#ab6c42", "#783c26", "#6b3321", "#532717"], ["#b9513f", "#a24331", "#470f09"]],
};
// Thin frames are close to the darker skins, so there they get a deeper colour; the shape never changes. The thick ones are black enough.
const FRAMES = { "glasses-thin-1": { 5: "#6b4128", 6: "#5c3520" }, "glasses-thin-2": { 5: "#574c56", 6: "#4d454f" }, "glasses-thin-3": { 5: "#6b4128", 6: "#5c3520" } };
const SKIN_PARTS = /^(body|face-|shade-|mouth-|eye-|pose-(arm|hand|bench-(arms|hands|knees)))/;
const skinHex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const skinLab = ([r, g, b]) => {
	[r, g, b] = [r, g, b].map((v) => ((v /= 255) > 0.04045 ? ((v + 0.055) / 1.055) ** 2.4 : v / 12.92));
	const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b), m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b), s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
	return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
};
const skinRgb = ([L, a, b]) => {
	const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3, m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3, s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
	return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s].map((v) => Math.round(255 * Math.min(1, Math.max(0, v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055))));
};
const moved = (h, a, b) => `#${skinRgb(skinLab(skinHex(h)).map((v, i) => v + skinLab(skinHex(b))[i] - skinLab(skinHex(a))[i])).map((v) => v.toString(16).padStart(2, "0")).join("")}`;
/** How much of this pixel is skin, 0 to 1 (its shadows and lines count): the drawing fades into the black outline, so the recolouring does too. The badge on the shirt has a few warm pixels: they are left alone. */
const skinShare = (part, y, r, g, b) => {
	if (part.startsWith("mouth-")) return b > 200 ? 0 : 1; // teeth stay white
	if (r <= g || g < b - 12 || (part.startsWith("eye-") && r <= 150) || (part === "body" && y > 750 && y < 900)) return 0;
	return Math.min(1, Math.max(0, (r - b - 8) / 20));
};
/** Recolours one part's pixels in place. data: RGBA, w: width in pixels, top: where the part starts on the full sheet. */
function tint(part, data, w, top, tone) {
	const frame = FRAMES[part]?.[tone];
	if (frame) { const c = skinHex(frame); for (let i = 0; i < data.length; i += 4) if (data[i + 3]) { data[i] = c[0]; data[i + 1] = c[1]; data[i + 2] = c[2]; } return data.length / 4; }
	if (!SKINS[tone] || !SKIN_PARTS.test(part)) return 0;
	const lip = part.startsWith("mouth-"), from = lip ? LIPS : SKIN_FROM, to = lip ? LIPS.map((h, i) => moved(h, LIP_FROM[i], SKINS[tone][1][i])) : SKINS[tone][0], line = "#100808", white = "#ffffff", src = [white, ...from, line].map((h) => skinLab(skinHex(h))), dst = [white, ...to, line].map((h) => skinLab(skinHex(h)));
	const seen = new Map(); let n = 0;
	for (let i = 0; i < data.length; i += 4) {
		const share = data[i + 3] ? skinShare(part, top + ((i / 4 / w) | 0), data[i], data[i + 1], data[i + 2]) : 0; if (!share) continue;
		const key = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2]; let c = seen.get(key);
		if (!c) {
			const p = skinLab([data[i], data[i + 1], data[i + 2]]); let k = 0; while (k < src.length - 2 && p[0] < src[k + 1][0]) k++;
			let t = Math.min(1, Math.max(0, (src[k][0] - p[0]) / (src[k][0] - src[k + 1][0]))); if (k === 0) t = 1 - (1 - t) * 0.5; // the shine on the forehead stays soft
			c = skinRgb([0, 1, 2].map((j) => dst[k][j] + (dst[k + 1][j] - dst[k][j]) * t + (j ? (p[j] - (src[k][j] + (src[k + 1][j] - src[k][j]) * t)) * 0.5 : 0))); seen.set(key, c);
		}
		for (let j = 0; j < 3; j++) data[i + j] = Math.round(data[i + j] + (c[j] - data[i + j]) * share); n++;
	}
	return n;
}
export { SKINS, FRAMES, SKIN_PARTS, SKIN_FROM, tint, skinHex, skinLab, skinRgb };
