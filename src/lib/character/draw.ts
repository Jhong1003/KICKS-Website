// Drawing 내 캐릭터 in the browser: loads the part pictures a look needs (src/assets/character/,
// each cut to its own edges, put back at pack.json's place on a 963 x 1632 sheet) and paints them
// from the back to the front. Skin tones are recoloured here (skin.js), and so are hair (hair.js) and the
// clothes (outfit.js). Everyone is drawn in their team's uniform or vest (`dress`).
// A member's hand-drawn original wears the same clothes: it is the same body, a little higher on the sheet.
// A manager (manager.js) is a body of its own on the same sheet, with colours of its own (manager-paint.js).
// The poses of the Hall of Fame are put together from the same drawing (pose.ts).
import pack from "./pack.json";
import { FRAMES, SKINS, SKIN_PARTS, tint } from "./skin.js";
import { DYED, DYES, dye, EDGE } from "./hair.js";
import { colours, isVest, numberBlocks, wear } from "./outfit.js";
import { isManager as isManagerLook, managerBox, managerLayers } from "./manager.js";
import { aroundHair, ink as inkManager, inkOf } from "./manager-paint.js";

/** What a member picks to wear; number null = none. The codes are in outfit.js. */
export type Worn = Record<"socks" | "boots" | "ears", string> & { number: number | null; band: boolean };
export type Look = Record<"face" | "skin" | "hair" | "dye" | "eye" | "brow" | "mouth" | "glasses", string> & Worn;
export type Original = { drawing: string } & Worn;
/** A manager; "headband" is only in these. */
export type Manager = Record<"face" | "hair" | "eye" | "brow" | "mouth" | "headband" | "shirt" | "skin" | "dye" | "iris" | "blush" | "glasses" | "ears" | "prop", string>;
/** What the team wears (team-kit.js), and a character with it on (`dress` in outfit.js): what can be drawn. */
export type Uniform = { kit: string; vest: number | null };
export type Dressed = (Look | Original | Manager) & Uniform;
export type Box = readonly [x: number, y: number, w: number, h: number];
const PLACE = pack as unknown as Record<string, [number, number]>;
const URLS = Object.fromEntries(Object.entries(import.meta.glob<string>("../../assets/character/*.webp", { eager: true, query: "?url", import: "default" }))
	.map(([path, url]) => [path.split("/").at(-1)!.slice(0, -5), url]));

const pictures = new Map<string, HTMLImageElement>(), coming = new Map<string, Promise<void>>();
/** Loads what isn't here yet. Nothing to wait for = null, so a redraw never flickers. */
export function need(names: string[]): Promise<unknown> | null {
	const missing = [...new Set(names)].filter((n) => !pictures.has(n));
	return missing.length ? Promise.all(missing.map((n) => {
		if (!coming.has(n)) {
			const image = new Image();
			image.src = URLS[n];
			// Failed: asked for again the next time it is needed.
			coming.set(n, image.decode().then(() => { pictures.set(n, image); }).finally(() => coming.delete(n)));
		}
		return coming.get(n)!;
	})) : null;
}

export const isOriginal = (l: Dressed): l is Original & Uniform => "drawing" in l;
const isManager = (l: Dressed): l is Manager & Uniform => isManagerLook(l);
const managed = (l: Manager) => managerLayers(l, (n: string) => n in PLACE) as [name: string, dx: number, dy: number][];
/** The clothes with a picture of their own; without one (the original's own socks or boots) the body's show. */
const clothes = (l: (Look | Original) & Uniform) => (["socks", "boots"] as const).filter((n) => colours(n, l).trim);
/** What is worn, from the back to the front. The flag is on a uniform's right sleeve only; the armband goes on the left one. */
const worn = (l: (Look | Original) & Uniform) => [...clothes(l), ...(isVest(l.kit) ? ["shirt", "vest"] : ["uniform", "flag"]), l.band && "band"];
/** The parts of one look, from the back to the front. `bare` = without hair. The original is drawn with silver earrings. */
export const layers = (l: Dressed, bare = false) => (isManager(l) ? managed(l).map(([n]) => n) : isOriginal(l) ? [`original-${l.drawing}`, l.ears !== "silver" && `original-${l.drawing}-ears-${l.ears}`, ...worn(l)] : [
	!bare && `back-${l.hair}`, "body", ...worn(l), `face-${l.face}`, !bare && `shade-${l.hair}`, l.ears !== "none" && `ears-${l.ears}`, `eye-${l.eye}`, `brow-${l.brow}`, `mouth-${l.mouth}`,
	l.glasses !== "none" && `glasses-${l.glasses}`, !bare && `hair-${l.hair}`,
]).filter((n): n is string => Boolean(n));

let sheet: HTMLCanvasElement | null = null;
/** The sheet everything is put together on. */
export function onSheet() {
	if (!sheet) { sheet = document.createElement("canvas"); sheet.width = 963; sheet.height = 1632; }
	return sheet.getContext("2d")!;
}
// Recoloured parts of one skin tone and of one hair colour at a time: a phone's memory for canvases is small.
let toned = new Map<string, HTMLCanvasElement>(), tonedAs = "", haired = new Map<string, HTMLCanvasElement>(), hairedAs = "";
const inked = new Map<string, { as: string; canvas: HTMLCanvasElement }>(); // the manager's, each picture in its last colours
const dyed = new Map<string, HTMLCanvasElement>(); // clothes, one per colour: they are shown side by side
/** A copy of the picture with its pixels changed by `paint`. */
function changed(image: HTMLImageElement, paint: (data: Uint8ClampedArray, width: number) => void) {
	const c = document.createElement("canvas");
	c.width = image.naturalWidth; c.height = image.naturalHeight;
	const x = c.getContext("2d")!;
	x.drawImage(image, 0, 0);
	const data = x.getImageData(0, 0, c.width, c.height);
	paint(data.data, c.width);
	x.putImageData(data, 0, 0);
	return c;
}
/** One part in this look's colours, at its place. */
export function put(ink: CanvasRenderingContext2D, name: string, look: Dressed, dx = 0, dy = 0) {
	ink.drawImage(picture(name, look), PLACE[name][0] + dx, PLACE[name][1] + dy);
}
/** All of a manager's hair where this piece of it is (aroundHair), and a little around it. */
function wholeHair(name: string, look: Manager, { naturalWidth: w, naturalHeight: h }: HTMLImageElement) {
	const around = aroundHair(name, look) as [string | readonly number[], GlobalCompositeOperation][] | null;
	if (!around) return undefined;
	const c = document.createElement("canvas");
	c.width = w + 2 * EDGE; c.height = h + 2 * EDGE;
	const x = c.getContext("2d")!, [left, top] = PLACE[name].map((v) => v - EDGE);
	for (const [what, how] of around) {
		x.globalCompositeOperation = how;
		if (typeof what !== "string") x.fillRect(what[0] - left, what[1] - top, what[2], what[3]);
		else if (pictures.has(what)) x.drawImage(pictures.get(what)!, PLACE[what][0] - left, PLACE[what][1] - top);
	}
	return x.getImageData(0, 0, c.width, c.height).data;
}
function picture(name: string, look: Dressed): CanvasImageSource {
	const image = pictures.get(name)!, skins = SKINS as Record<string, unknown>, frames = FRAMES as Record<string, Record<string, string>>;
	if (["uniform", "shirt", "vest", "socks", "boots"].includes(name)) {
		const pair = colours(name, look), id = `${name} ${pair.cloth} ${pair.trim}`;
		if (!dyed.has(id)) dyed.set(id, changed(image, (data) => wear(data, pair, name === "boots" ? 200 : 255)));
		return dyed.get(id)!;
	}
	if (isOriginal(look)) return image;
	if (isManager(look)) {
		const as = inkOf(name, look);
		if (!as) return image;
		if (inked.get(name)?.as !== as) inked.set(name, { as, canvas: changed(image, (data, width) => inkManager(name, data, width, PLACE[name], look, wholeHair(name, look, image))) });
		return inked.get(name)!.canvas;
	}
	if (DYED.test(name)) {
		if (!Object.hasOwn(DYES, look.dye)) return image;
		if (hairedAs !== look.dye) { haired = new Map(); hairedAs = look.dye; }
		if (!haired.has(name)) haired.set(name, changed(image, (data, width) => dye(data, width, look.dye)));
		return haired.get(name)!;
	}
	const tone = look.skin;
	if (!skins[tone] || !(SKIN_PARTS.test(name) || frames[name]?.[tone])) return image;
	if (tonedAs !== tone) { toned = new Map(); tonedAs = tone; }
	if (!toned.has(name)) toned.set(name, changed(image, (data, width) => tint(name, data, width, PLACE[name][1], tone)));
	return toned.get(name)!;
}

/** The whole character, in what is worn. */
export function figure(ink: CanvasRenderingContext2D, look: Dressed, bare = false) {
	if (isManager(look)) return managed(look).forEach(([n, dx, dy]) => put(ink, n, look, dx, dy));
	for (const n of layers(look, bare)) {
		const up = isOriginal(look) && !n.startsWith("original-"), dx = up ? -1 : 0, dy = up ? -10 : 0;
		put(ink, n, look, dx, dy);
		if (n === "uniform" || n === "vest") for (const [bx, by, size, colour] of numberBlocks(look)) { ink.fillStyle = colour; ink.fillRect(bx + dx, by + dy, size, size); }
	}
}
/** What was put together at full size, shrunk once, so no edge lines show between the parts. `width` in CSS pixels. */
export function shrink(from: HTMLCanvasElement, [x, y, w, h]: Box, canvas: HTMLCanvasElement, width: number) {
	const scale = Math.min(1, (width * Math.min(3, devicePixelRatio || 1)) / w), c = canvas.getContext("2d")!;
	canvas.width = Math.round(w * scale); canvas.height = Math.round(h * scale);
	c.imageSmoothingQuality = "high";
	// Only what is on the sheet: a box may begin above it.
	const over = Math.max(0, -y), down = canvas.height / h;
	c.drawImage(from, x, y + over, w, h - over, 0, over * down, canvas.width, canvas.height - over * down);
}

export type Picture = { canvas: HTMLCanvasElement; look: Dressed; box: Box; width: number; bare?: boolean };
function paintNow({ canvas, look, box, width, bare }: Picture) {
	const ink = onSheet();
	ink.clearRect(...box);
	ink.save(); ink.beginPath(); ink.rect(...box); ink.clip();
	figure(ink, look, bare);
	ink.restore();
	shrink(ink.canvas, box, canvas, width);
}
/** Paints them all, waiting for pictures not loaded yet; `still` says whether it is still wanted by then. */
export function paint(list: Picture[], still: () => boolean = () => true): Promise<void> | void {
	const wait = need(list.flatMap((p) => layers(p.look, p.bare)));
	if (!wait) return list.forEach(paintNow);
	return wait.then(() => { if (still()) list.forEach(paintNow); });
}
/** Head to chest, for the small picture on 홈 (three by four): the uniform shows too. */
const HELLO: Box = [131, 34, 700, 933];
export const helloBox = (l: Dressed) => (isManager(l) ? managerBox(l, "hello") as unknown as Box : HELLO);
