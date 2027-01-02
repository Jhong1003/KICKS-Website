// The poses of the Hall of Fame: a character with a personal award in its hands, or a champion on the bench with the
// cup between the feet. Head, clothes, socks and boots are the ones drawn anywhere else (draw.ts), moved; only arms,
// hands, knees and the bench are pictures of their own (pose-… in src/assets/character/), in the character's skin tone.
// They were drawn on the hand-drawn original, so everything here stands at its height on the sheet: the parts 1 to the left, 10 up.
import { figure, isOriginal, layers, need, onSheet, put, shrink, type Box, type Dressed, type Look, type Uniform } from "./draw";
import { blocksOf, heldAt, writingOf, WRITING } from "./trophies.js";
import { benchNumber } from "./outfit.js";

/** An award held in both hands, or in one with a thumb or two fingers up; or the bench, which has the champions' cup. */
export type Pose = "both" | "thumb" | "two" | "bench";
export type Posed = { canvas: HTMLCanvasElement; look: Dressed; pose: Pose; award?: string; scope?: string; width: number };

/** Hair to boots, for everyone the same: .hof-fig in src/pages/hall-of-fame.astro has these shapes. */
const STANDING: Box = [81, 15, 854, 1606], SITTING: Box = [-19, 67, 998, 1554];
/** The dots of the drawings, and where their columns start on the sheet. */
const DOT = 13, FIRST = 1;
/** On the bench the upper body sits lower and the feet are apart. */
const LOWER = 4 * DOT, APART = 12 * DOT, MIDDLE = 482, SOCKS = 1326;

/** What lies on what, from the back to the front; the award goes between the arms and the hands. */
function parts(pose: Pose, award = "") {
	if (pose === "bench") return { arms: ["pose-bench-arms", "pose-bench-cup"], hands: ["pose-bench-hands"], more: ["pose-cut-top", "pose-bench", "pose-bench-knees"] };
	const { hands } = heldAt(award), left = pose === "both";
	return { arms: [left ? `pose-arm-left-${hands}` : `pose-arm-${pose}`, `pose-arm-right-${hands}`], hands: [...(left ? [`pose-hand-left-${hands}`] : []), `pose-hand-right-${hands}`], more: ["pose-cut-arms", "mouth-smile"] };
}
/** An award's winner smiles, whatever was picked; so does a champion made from parts. The original's own mouth is part of the drawing. */
const smiling = (look: Dressed): Dressed => (isOriginal(look) ? look : { ...look, mouth: "smile" });

function standing({ look, pose, award, scope }: Posed, ink: CanvasRenderingContext2D) {
	const { arms, hands } = parts(pose, award), { column, row } = heldAt(award!);
	if (isOriginal(look)) {
		ink.drawImage(ink.canvas, 428, 604, 114, 36, 428, 566, 114, 36); // chin over the mouth
		put(ink, "mouth-smile", look, -1, -10);
	}
	cut(ink, "pose-cut-arms", look);
	for (const n of arms) put(ink, n, look);
	ink.save();
	ink.translate(FIRST + column * DOT, row * DOT); ink.scale(DOT, DOT);
	for (const [x, y, w, h, colour] of blocksOf(award!)) { ink.fillStyle = colour; ink.fillRect(x, y, w, h); }
	ink.fillStyle = WRITING;
	for (const { x, y, scale, d } of writingOf(award!, scope!)) { ink.save(); ink.translate(x, y); ink.scale(scale, -scale); ink.fill(new Path2D(d)); ink.restore(); }
	ink.restore();
	for (const n of hands) put(ink, n, look);
}
function cut(ink: CanvasRenderingContext2D, name: string, look: Dressed) {
	ink.globalCompositeOperation = "destination-out";
	put(ink, name, look);
	ink.globalCompositeOperation = "source-over";
}
/** Wider than the sheet, so on one of its own, already cut to its box. */
function sitting({ canvas, look, width }: Posed, ink: CanvasRenderingContext2D) {
	const { arms, hands } = parts("bench"), stage = document.createElement("canvas"), [x, y, w, h] = SITTING, below = ink.canvas.height - SOCKS;
	stage.width = w; stage.height = h;
	const on = stage.getContext("2d")!;
	on.translate(-x, -y);
	put(on, "pose-bench", look);
	on.drawImage(ink.canvas, 0, SOCKS, MIDDLE, below, -APART, SOCKS, MIDDLE, below);
	on.drawImage(ink.canvas, MIDDLE, SOCKS, ink.canvas.width - MIDDLE, below, MIDDLE + APART, SOCKS, ink.canvas.width - MIDDLE, below);
	cut(ink, "pose-cut-top", look);
	on.drawImage(ink.canvas, 0, LOWER);
	put(on, "pose-bench-knees", look);
	for (const [bx, by, size, colour] of benchNumber(look as Look & Uniform)) { on.fillStyle = colour; on.fillRect(bx, by, size, size); }
	for (const n of [...arms, ...hands]) put(on, n, look);
	shrink(stage, [0, 0, w, h], canvas, width);
	stage.width = 0; // a phone's memory for canvases is small
}

/** Paints one, once its pictures are here. */
export async function paintPose(p: Posed) {
	const look = smiling(p.look), { arms, hands, more } = parts(p.pose, p.award), ink = onSheet();
	await need([...layers(look), ...arms, ...hands, ...more]);
	ink.clearRect(0, 0, ink.canvas.width, ink.canvas.height);
	ink.save();
	if (!isOriginal(look)) ink.translate(-1, -10);
	figure(ink, look);
	ink.restore();
	if (p.pose === "bench") return sitting({ ...p, look }, ink);
	standing({ ...p, look }, ink);
	shrink(ink.canvas, STANDING, p.canvas, p.width);
}
