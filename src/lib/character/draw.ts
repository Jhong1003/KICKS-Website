// Drawing 내 캐릭터 in the browser: loads the part pictures a look needs (src/assets/character/,
// each cut to its own edges, put back at pack.json's place on a 963 x 1632 sheet) and paints them
// from the back to the front. Skin tones are recoloured here (skin.js). A member's hand-drawn original
// (originals.js) is put together the same way, its shirt coloured here too.
import pack from "./pack.json";
import places from "./originals.json";
import { FRAMES, SKINS, SKIN_PARTS, tint } from "./skin.js";
import { wear } from "./originals.js";

export type Look = Record<"face" | "skin" | "hair" | "eye" | "brow" | "glasses", string>;
export type Original = { drawing: string; kit: string; band: boolean };
type Box = readonly [x: number, y: number, w: number, h: number];
const PLACE = { ...pack, ...places } as unknown as Record<string, [number, number]>;
const URLS = Object.fromEntries(Object.entries(import.meta.glob<string>(["../../assets/character/*.webp", "../../assets/character-originals/*.webp"], { eager: true, query: "?url", import: "default" }))
	.map(([path, url]) => [path.split("/").at(-1)!.slice(0, -5), url]));

const pictures = new Map<string, HTMLImageElement>(), coming = new Map<string, Promise<void>>();
/** Loads what isn't here yet. Nothing to wait for = null, so a redraw never flickers. */
function need(names: string[]): Promise<unknown> | null {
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

const isOriginal = (l: Look | Original): l is Original => "drawing" in l;
/** The parts of one look, from the back to the front. `bare` = without hair. The armband covers one sleeve's flag. */
const layers = (l: Look | Original, bare = false) => (isOriginal(l) ? ["base", "uniform", "flag-l", l.band ? "band" : "flag-r"].map((n) => `${l.drawing}-${n}`) : [
	l.hair === "wolf" && !bare && "hair-wolf-back", "body", `face-${l.face}`, `eye-${l.eye}`, `brow-${l.brow}`, "mouth-smile",
	l.glasses !== "none" && `glasses-${l.glasses}`, !bare && (l.hair === "wolf" ? "hair-wolf-front" : `hair-${l.hair}`),
]).filter((n): n is string => Boolean(n));

let sheet: HTMLCanvasElement | null = null;
// Recoloured parts of one tone at a time: a phone's memory for canvases is small.
let toned = new Map<string, HTMLCanvasElement>(), tonedAs = "";
const shirts = new Map<string, HTMLCanvasElement>(); // one per uniform: they are shown side by side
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
function picture(name: string, look: Look | Original): CanvasImageSource {
	const image = pictures.get(name)!, skins = SKINS as Record<string, unknown>, frames = FRAMES as Record<string, Record<string, string>>;
	if (isOriginal(look)) {
		if (!name.endsWith("-uniform")) return image;
		const id = `${name} ${look.kit}`;
		if (!shirts.has(id)) shirts.set(id, changed(image, (data) => wear(data, look.kit)));
		return shirts.get(id)!;
	}
	const tone = look.skin;
	if (!skins[tone] || !(SKIN_PARTS.test(name) || frames[name]?.[tone])) return image;
	if (tonedAs !== tone) { toned = new Map(); tonedAs = tone; }
	if (!toned.has(name)) toned.set(name, changed(image, (data, width) => tint(name, data, width, PLACE[name][1], tone)));
	return toned.get(name)!;
}

export type Picture = { canvas: HTMLCanvasElement; look: Look | Original; box: Box; width: number; bare?: boolean };
/** Put together at full size first and shrunk once, so no edge lines show between the parts. */
function paintNow({ canvas, look, box: [x, y, w, h], width, bare }: Picture) {
	if (!sheet) { sheet = document.createElement("canvas"); sheet.width = 963; sheet.height = 1632; }
	const ink = sheet.getContext("2d")!, scale = Math.min(1, (width * Math.min(3, devicePixelRatio || 1)) / w);
	canvas.width = Math.round(w * scale); canvas.height = Math.round(h * scale);
	ink.clearRect(x, y, w, h);
	ink.save(); ink.beginPath(); ink.rect(x, y, w, h); ink.clip();
	for (const n of layers(look, bare)) ink.drawImage(picture(n, look), PLACE[n][0], PLACE[n][1]);
	ink.restore();
	const c = canvas.getContext("2d")!;
	c.imageSmoothingQuality = "high";
	c.drawImage(sheet, x, y, w, h, 0, 0, canvas.width, canvas.height);
}
/** Paints them all, waiting for pictures not loaded yet; `still` says whether it is still wanted by then. */
export function paint(list: Picture[], still: () => boolean = () => true): Promise<void> | void {
	const wait = need(list.flatMap((p) => layers(p.look, p.bare)));
	if (!wait) return list.forEach(paintNow);
	return wait.then(() => { if (still()) list.forEach(paintNow); });
}
/** Head to chest, for the small picture on 홈 (three by four): the uniform shows too. */
export const HELLO: Box = [131, 34, 700, 933];
