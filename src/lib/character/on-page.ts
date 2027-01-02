// Members' own characters (My KICKS) on the public pages: the circle on /players/, the whole figure on /players/<id>/,
// and in the Hall of Fame the champions' circles, their captain with the cup and the winners with their trophies. The page comes with a data-look on everyone who has one (functions/players.js), read when
// it was sent, so a saved change is there on the next load without a new build. Its place is free and already as
// big as the drawing; this draws it (draw.ts, loaded only when someone on the page has one), in what the
// player's team there wears: the page is built with it (data-kit, and data-vest, the number on a vest; team-kit.js).
// In the Hall of Fame it says the pose too (data-pose, and data-award and data-scope, the trophy and what is written on it; pose.ts).
//
// What the page was built with (.k-stand-in: initials, a photo from player-photos.json, or a trophy by itself) stays unseen there,
// and shows only when the drawing fails (.is-failed), takes too long or scripts don't run (shell.css).
import type { Picture } from "./draw";
import type { Pose } from "./pose";
import { dress } from "./outfit.js";
import { isManager, managerBox } from "./manager.js";

type Box = Picture["box"];
/** Face, collar and shoulders, so another uniform shows in the small circle too. */
const CIRCLE: Box = [78, 30, 800, 800];
/** Head to boots, cut close: the same frame for everyone. .pp-slot on the player's page has its shape. */
const FIGURE: Box = [154, 48, 647, 1579];
// A manager's own, by what is on the head: managerBox in manager.js.

/** `el` carries the look, `slot` what is worn (data-band="off": no armband, whatever was saved); the drawing takes the place of all there is in `slot`. No box: a pose. */
async function draw(el: HTMLElement, slot: HTMLElement, box: Box | null, width: number) {
	try {
		const canvas = document.createElement("canvas");
		const look = dress(JSON.parse(el.dataset.look!), { kit: slot.dataset.kit, vest: Number(slot.dataset.vest) });
		if (slot.dataset.band === "off") look.band = false;
		const { pose, award, scope } = slot.dataset;
		if (box) await (await import("./draw")).paint([{ canvas, look, box: isManager(look) ? managerBox(look, box === CIRCLE ? "circle" : "figure") as unknown as Box : box, width }]);
		else await (await import("./pose")).paintPose({ canvas, look, pose: pose as Pose, award, scope, width });
		slot.replaceChildren(canvas);
	} catch {
		slot.classList.add("is-failed");
	}
}

/** A picture that doesn't come holds up its own drawing alone: the next one starts after this long. */
const PATIENCE_MS = 3000;
const inTurn = (...one: Parameters<typeof draw>) => Promise.race([draw(...one), new Promise((r) => setTimeout(r, PATIENCE_MS))]);

/** One drawing on the page: the list or card it is in, what has the look, and how it is drawn. */
type Place = { group: Element; el: HTMLElement; slot: HTMLElement; box: Box | null; width: number };
/** Each group is drawn as it comes near the screen, one drawing after another. Until then nothing is late yet. */
function drawNear(places: Place[]) {
	let turn = Promise.resolve();
	const near = new IntersectionObserver((entries) => {
		for (const { isIntersecting, target } of entries) {
			if (!isIntersecting) continue;
			near.unobserve(target);
			for (const { group, el, slot, box, width } of places) {
				if (group !== target) continue;
				el.classList.remove("is-later");
				turn = turn.then(async () => {
					await inTurn(el, slot, box, width);
					await new Promise((r) => setTimeout(r)); // the page stays quick to touch in between
				});
			}
		}
	}, { rootMargin: "200px" });
	places.filter(({ slot }) => getComputedStyle(slot.querySelector(".k-stand-in")!).visibility === "hidden").forEach(({ el }) => el.classList.add("is-later"));
	new Set(places.map((p) => p.group)).forEach((group) => near.observe(group));
}

/** A circle with a look: a list per team, the cards a phone has to swipe to included, since a squad is many drawings. */
const circle = (c: HTMLElement): Place => ({ group: c.closest("ul")!, el: c, slot: c, box: CIRCLE, width: c.clientWidth || 52 });
export const drawCircles = (circles: HTMLElement[]) => drawNear(circles.map(circle));

/** One whole figure, large, in a pop-up: `slot` carries the look itself. */
export const drawLarge = (slot: HTMLElement, width: number) => draw(slot, slot, FIGURE, width);

/** The Hall of Fame: everyone with a look, the figures in their cards (.hof-fig) and the champions' circles. */
export function drawHonours(page: HTMLElement) {
	const figures = [...page.querySelectorAll<HTMLElement>(".hof-fig")].flatMap((slot) => {
		const el = slot.closest<HTMLElement>("[data-look]");
		return el ? [{ group: slot.closest("article")!, el, slot, box: null, width: slot.clientWidth || 144 }] : [];
	});
	drawNear([...figures, ...[...page.querySelectorAll<HTMLElement>(".hof-avatar[data-look]")].map(circle)]);
}

/**
 * The header of a player's own page: a figure for every league, in what their team there wore, with the armband
 * only where they were its captain (the page is built with data-band="off" elsewhere). The one in sight
 * first, the others right after it, so another league's is there when its button is pressed.
 */
export async function drawFigures(head: HTMLElement) {
	if (!head.dataset.look) return;
	const slots = [...head.querySelectorAll<HTMLElement>(".pp-slot")], shown = (slot: HTMLElement) => Number(slot.getClientRects().length > 0);
	// The stylesheet's 10 seconds start over in a slot that comes into sight: here they count from the page.
	setTimeout(() => slots.forEach((slot) => slot.classList.add("is-failed")), 10_000);
	for (const slot of [...slots].sort((a, b) => shown(b) - shown(a))) await inTurn(head, slot, FIGURE, 110);
}
