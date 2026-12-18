// One-direction swiping for a sideways photo strip on phones (the homepage's latest
// albums). iPhone Safari lets a horizontal strip and the page scroll at the same time,
// so a slightly diagonal swipe also moved the page up or down. Here the first move of a
// touch decides: mostly sideways → only the strip moves (the page stays put), following
// the finger, then glides one card on (or back) from the finger's speed; mostly up/down → the page scrolls as usual and the strip stays.
// Mouse, trackpad and keyboard keep the browser's own scrolling.

/** Which way a touch is going, once it has moved: "x" (sideways) or "y" (up/down). */
export function decideAxis(dx: number, dy: number): "x" | "y" | null {
	const ax = Math.abs(dx), ay = Math.abs(dy);
	if (ax === 0 && ay === 0) return null;
	return ax > ay ? "x" : "y";
}

/**
 * The card to settle on after a sideways swipe: one card on in the swipe's direction
 * when it was a flick (`velocity`, px/ms, negative = towards later cards) or went past
 * a quarter of a card; otherwise back to the start card. Never more than one card.
 */
export function targetIndex(start: number, dx: number, velocity: number, count: number, cardWidth: number): number {
	let step = 0;
	if (Math.abs(velocity) > 0.3) step = velocity < 0 ? 1 : -1;
	else if (Math.abs(dx) > cardWidth / 4) step = dx < 0 ? 1 : -1;
	return Math.max(0, Math.min(count - 1, start + step));
}

/**
 * The finger's speed when it lifted (px/ms; negative = moving left), from its last moves:
 * the ones in the last 100 ms, or at least the last two. A finger that stopped before
 * lifting has no speed.
 */
export function releaseSpeed(samples: { t: number; x: number }[], endT: number): number {
	if (samples.length < 2) return 0;
	const last = samples[samples.length - 1];
	if (endT - last.t > 100) return 0;
	let i = samples.findIndex((s) => endT - s.t < 100);
	if (i < 0 || i > samples.length - 2) i = samples.length - 2;
	const first = samples[i];
	return last.t > first.t ? (last.x - first.x) / (last.t - first.t) : 0;
}

/** How long the glide to the card takes: it starts at the finger's speed, within 220–420 ms. */
export function glideMs(distance: number, velocity: number): number {
	const fromSpeed = Math.abs(velocity) > 0.05 ? (3 * Math.abs(distance)) / Math.abs(velocity) : 360;
	return Math.max(220, Math.min(420, fromSpeed));
}

/** Ease-out cubic: fast at first (like the finger), settling gently. */
export const easeOut = (t: number) => 1 - (1 - t) ** 3;

/** Locks swipes on `strip` to one direction (touch only; see the top of this file). */
export function lockSwipes(strip: HTMLElement, cardSelector: string) {
	let x0 = 0, y0 = 0, left0 = 0, start = 0;
	let axis: "x" | "y" | null = null;
	let dragged = false;
	let samples: { t: number; x: number }[] = [];
	let frame = 0;
	const cards = () => [...strip.querySelectorAll<HTMLElement>(cardSelector)];
	const pad = () => parseFloat(getComputedStyle(strip).paddingLeft) || 0;
	const offsetOf = (card: HTMLElement) => strip.scrollLeft + card.getBoundingClientRect().left - strip.getBoundingClientRect().left - pad();
	const maxLeft = () => strip.scrollWidth - strip.clientWidth;
	const nearest = () => {
		let best = 0, bestGap = Infinity;
		cards().forEach((card, i) => {
			const gap = Math.abs(offsetOf(card) - strip.scrollLeft);
			if (gap < bestGap) [best, bestGap] = [i, gap];
		});
		return best;
	};
	const sideways = () => strip.scrollWidth > strip.clientWidth + 1;
	const stopGlide = () => {
		if (frame) cancelAnimationFrame(frame);
		frame = 0;
	};
	// Our own glide (not the browser's smooth scroll): it starts at the finger's speed and
	// snapping is switched back on only once the card is exactly in place, so nothing jumps.
	const glide = (to: number, velocity: number) => {
		stopGlide();
		const from = strip.scrollLeft;
		const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
		const ms = reduce ? 0 : glideMs(to - from, velocity);
		const t0 = performance.now();
		const step = (now: number) => {
			const t = ms ? Math.min(1, (now - t0) / ms) : 1;
			strip.scrollLeft = from + (to - from) * easeOut(t);
			if (t < 1) frame = requestAnimationFrame(step);
			else {
				frame = 0;
				strip.style.scrollSnapType = "";
			}
		};
		frame = requestAnimationFrame(step);
	};

	strip.addEventListener("touchstart", (e) => {
		if (e.touches.length !== 1 || !sideways()) { axis = "y"; return; }
		stopGlide(); // a touch during a glide catches the strip where it is
		const t = e.touches[0];
		[x0, y0, left0] = [t.clientX, t.clientY, strip.scrollLeft];
		samples = [{ t: e.timeStamp, x: t.clientX }];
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
		samples.push({ t: e.timeStamp, x: t.clientX });
		if (samples.length > 6) samples.shift();
		// Follows the finger; past either end it gives a little, like the rest of the phone.
		let left = left0 - dx;
		if (left < 0) left /= 3;
		else if (left > maxLeft()) left = maxLeft() + (left - maxLeft()) / 3;
		strip.scrollLeft = left;
	}, { passive: false });

	const end = (e: TouchEvent) => {
		if (axis !== "x") return;
		axis = null;
		const x = e.changedTouches[0]?.clientX ?? x0;
		const velocity = releaseSpeed(samples, e.timeStamp);
		const list = cards();
		const width = list[0]?.getBoundingClientRect().width ?? strip.clientWidth;
		const target = Math.max(0, Math.min(maxLeft(), offsetOf(list[targetIndex(start, x - x0, velocity, list.length, width)])));
		glide(target, -velocity);
	};
	strip.addEventListener("touchend", end);
	strip.addEventListener("touchcancel", end);

	// A swipe that ends on a photo isn't a tap on its link.
	strip.addEventListener("click", (e) => {
		if (dragged) { e.preventDefault(); e.stopPropagation(); dragged = false; }
	}, true);
}
