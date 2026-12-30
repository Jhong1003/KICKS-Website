// Members' own characters (My KICKS) on the public player pages: the circle on /players/ and the whole figure
// on /players/<id>/. The page comes with a data-look on everyone who has one (functions/players.js), read when
// it was sent, so a saved change is there on the next load without a new build. Its place is free and already as
// big as the drawing; this draws it (draw.ts, loaded only when someone on the page has one), in what the
// player's team there wears: the page is built with it (data-kit, and data-vest, the number on a vest; team-kit.js).
//
// What the page was built with (.k-stand-in: initials, or a photo from player-photos.json) stays unseen there,
// and shows only when the drawing fails (.is-failed), takes too long or scripts don't run (shell.css).
import type { Picture } from "./draw";
import { dress } from "./outfit.js";

type Box = Picture["box"];
/** Face, collar and shoulders, so another uniform shows in the small circle too. */
const CIRCLE: Box = [78, 30, 800, 800];
/** Head to boots, cut close: the same frame for everyone. .pp-slot on the player's page has its shape. */
const FIGURE: Box = [154, 48, 647, 1579];

/** `el` carries the look; the drawing takes the place of all there is in `slot`. */
async function draw(el: HTMLElement, slot: HTMLElement, box: Box, width: number) {
	try {
		const canvas = document.createElement("canvas");
		await (await import("./draw")).paint([{ canvas, look: dress(JSON.parse(el.dataset.look!), { kit: el.dataset.kit, vest: Number(el.dataset.vest) }), box, width }]);
		slot.replaceChildren(canvas);
	} catch {
		el.classList.add("is-failed");
	}
}

/**
 * The circles with a look, in a list per team. A list is drawn as it comes near the screen, the cards a phone
 * has to swipe to included, one circle after another: a squad is many drawings. Until then nothing is late yet.
 */
export function drawCircles(circles: HTMLElement[]) {
	let turn = Promise.resolve();
	const near = new IntersectionObserver((entries) => {
		for (const { isIntersecting, target } of entries) {
			if (!isIntersecting) continue;
			near.unobserve(target);
			for (const c of circles) {
				if (!target.contains(c)) continue;
				c.classList.remove("is-later");
				turn = turn.then(async () => {
					await draw(c, c, CIRCLE, c.clientWidth || 52);
					await new Promise((r) => setTimeout(r)); // the page stays quick to touch in between
				});
			}
		}
	}, { rootMargin: "200px" });
	circles.filter((c) => getComputedStyle(c.querySelector(".k-stand-in")!).visibility === "hidden").forEach((c) => c.classList.add("is-later"));
	new Set(circles.map((c) => c.closest("ul")!)).forEach((list) => near.observe(list));
}

/** The header of a player's own page. */
export function drawFigure(head: HTMLElement) {
	if (head.dataset.look) void draw(head, head.querySelector<HTMLElement>(".pp-slot")!, FIGURE, 110);
}
