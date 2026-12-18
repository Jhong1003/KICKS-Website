// One-direction swiping for a sideways photo strip on phones (the homepage's latest
// albums). iPhone Safari lets a horizontal strip and the page scroll at the same time,
// so a slightly diagonal swipe also moved the page up or down. Here the first move of a
// touch decides: mostly sideways → only the strip moves (the page stays put) and it
// settles on a card; mostly up/down → the page scrolls as usual and the strip stays.
// Mouse, trackpad and keyboard keep the browser's own scrolling.

/** Which way a touch is going, once it has moved: "x" (sideways) or "y" (up/down). */
export function decideAxis(dx: number, dy: number): "x" | "y" | null {
	const ax = Math.abs(dx), ay = Math.abs(dy);
	if (ax === 0 && ay === 0) return null;
	return ax > ay ? "x" : "y";
}

/**
 * The card to settle on after a sideways swipe: the start card, moved one on in the
 * swipe's direction when it went far enough (`threshold` px) or was a quick flick.
 */
export function targetIndex(start: number, dx: number, ms: number, count: number, threshold = 40): number {
	const flick = ms > 0 && Math.abs(dx) / ms > 0.3 && Math.abs(dx) > 12;
	let i = start;
	if (Math.abs(dx) >= threshold || flick) i += dx < 0 ? 1 : -1;
	return Math.max(0, Math.min(count - 1, i));
}

/** Locks swipes on `strip` to one direction (touch only; see the top of this file). */
export function lockSwipes(strip: HTMLElement, cardSelector: string) {
	let x0 = 0, y0 = 0, t0 = 0, left0 = 0, start = 0;
	let axis: "x" | "y" | null = null;
	let dragged = false;
	const cards = () => [...strip.querySelectorAll<HTMLElement>(cardSelector)];
	const pad = () => parseFloat(getComputedStyle(strip).paddingLeft) || 0;
	const offsetOf = (card: HTMLElement) => strip.scrollLeft + card.getBoundingClientRect().left - strip.getBoundingClientRect().left - pad();
	const nearest = () => {
		let best = 0, bestGap = Infinity;
		cards().forEach((card, i) => {
			const gap = Math.abs(offsetOf(card) - strip.scrollLeft);
			if (gap < bestGap) [best, bestGap] = [i, gap];
		});
		return best;
	};
	const sideways = () => strip.scrollWidth > strip.clientWidth + 1;

	strip.addEventListener("touchstart", (e) => {
		if (e.touches.length !== 1 || !sideways()) { axis = "y"; return; }
		const t = e.touches[0];
		[x0, y0, t0, left0] = [t.clientX, t.clientY, e.timeStamp, strip.scrollLeft];
		start = nearest();
		axis = null;
		dragged = false;
	}, { passive: true });

	strip.addEventListener("touchmove", (e) => {
		if (axis === "y" || e.touches.length !== 1) return;
		const t = e.touches[0];
		const dx = t.clientX - x0, dy = t.clientY - y0;
		if (axis === null) {
			axis = decideAxis(dx, dy);
			if (axis !== "x") return;
			strip.style.scrollSnapType = "none";
		}
		if (e.cancelable) e.preventDefault(); // the page doesn't move while the strip does
		dragged = true;
		strip.scrollLeft = left0 - dx;
	}, { passive: false });

	const end = (e: TouchEvent) => {
		if (axis !== "x") return;
		axis = null;
		const dx = (e.changedTouches[0]?.clientX ?? x0) - x0;
		const list = cards();
		const max = strip.scrollWidth - strip.clientWidth;
		const target = Math.max(0, Math.min(max, offsetOf(list[targetIndex(start, dx, e.timeStamp - t0, list.length)])));
		strip.scrollTo({ left: target, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
		// Snapping back on once the strip has settled, so the browser's own scrolling still snaps.
		window.setTimeout(() => { strip.style.scrollSnapType = ""; }, 450);
	};
	strip.addEventListener("touchend", end);
	strip.addEventListener("touchcancel", end);

	// A swipe that ends on a photo isn't a tap on its link.
	strip.addEventListener("click", (e) => {
		if (dragged) { e.preventDefault(); e.stopPropagation(); dragged = false; }
	}, true);
}
