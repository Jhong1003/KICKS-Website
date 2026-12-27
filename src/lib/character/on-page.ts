// Members' own characters (My KICKS) on the public player pages: the circle on /players/ and the whole
// figure on /players/<id>/. The pages are built without them; this asks GET /api/characters once per visit
// and draws them (draw.ts, loaded only when someone on the page has one), so a saved change is there on the
// next load without a new build. Whoever isn't in the answer keeps what the page was built with (initials,
// or a picture from player-photos.json), and so does everyone when the answer or a picture can't be read.
import type { Look, Original, Picture } from "./draw";
import { isCharacter } from "./parts.js";

type Box = Picture["box"];
/** Face, collar and shoulders, so another uniform shows in the small circle too. */
const CIRCLE: Box = [78, 30, 800, 800];
/** Head to boots, cut close: the same frame for everyone. */
const FIGURE: Box = [154, 48, 647, 1579];

/** By the id in /players/<id>/. One this page can't draw (a code newer than the page, say) is left out, never half drawn. */
async function read(): Promise<Record<string, Look | Original>> {
	try {
		const res = await fetch("/api/characters", { credentials: "omit" });
		const all: Record<string, unknown> = (res.ok && (await res.json()).characters) || {};
		return Object.fromEntries(Object.entries(all).filter(([, c]) => isCharacter(c))) as Record<string, Look | Original>;
	} catch {
		return {};
	}
}

/**
 * Circles carry data-character="<id>", in a list per team. A list is drawn as it comes near the screen, the cards
 * a phone has to swipe to included, one circle after another: a squad is many drawings.
 */
export async function drawCircles(circles: HTMLElement[]) {
	const shown = await read(), theirs = circles.filter((c) => Object.hasOwn(shown, c.dataset.character!));
	if (!theirs.length) return;
	let turn = Promise.resolve();
	const draw = async (circle: HTMLElement) => {
		const canvas = document.createElement("canvas");
		await (await import("./draw")).paint([{ canvas, look: shown[circle.dataset.character!], box: CIRCLE, width: circle.clientWidth || 52 }]);
		circle.replaceChildren(canvas);
		await new Promise((r) => setTimeout(r)); // the page stays quick to touch in between
	};
	const near = new IntersectionObserver((entries) => {
		for (const { isIntersecting, target } of entries) {
			if (!isIntersecting) continue;
			near.unobserve(target);
			for (const c of theirs) if (target.contains(c)) turn = turn.then(() => draw(c)).catch(() => {});
		}
	}, { rootMargin: "200px" });
	new Set(theirs.map((c) => c.closest("ul")!)).forEach((list) => near.observe(list));
}

/**
 * The header of a player's own page: data-character="<id>", with a hidden canvas, then the circle or built-in
 * picture it takes the place of, which stays until the drawing is done (for good if it never is). Room for it
 * is made as soon as it is known to come (.is-coming), so what is below moves once, early.
 */
export async function drawFigure(head: HTMLElement) {
	const shown = await read(), id = head.dataset.character!;
	if (!Object.hasOwn(shown, id)) return;
	const canvas = head.querySelector("canvas")!;
	head.classList.add("is-coming");
	try {
		await (await import("./draw")).paint([{ canvas, look: shown[id], box: FIGURE, width: 110 }]);
		canvas.hidden = false;
		(canvas.nextElementSibling as HTMLElement).hidden = true;
		head.classList.add("has-figure");
		const wrapped = head.querySelector(".pp-wrapped");
		if (wrapped) head.querySelector(".pp-head-text")!.append(wrapped);
	} catch {
		head.classList.remove("is-coming");
	}
}
