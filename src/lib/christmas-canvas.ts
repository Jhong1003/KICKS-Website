// Christmas touches for the canvas games (keeper, free kick). They follow the
// same season switch as the rest of the site: BaseLayout sets
// <html data-season="christmas"> from the visitor's date (src/lib/season-theme.ts),
// so these are on only in that window, or with ?theme=christmas. Looks only —
// nothing here touches a rule, a replay or a score.

export const isChristmas = (): boolean =>
	typeof document !== "undefined" && document.documentElement.dataset.season === "christmas";

/** Ball panel colour: red and green panels in place of navy during Christmas. */
export function christmasPanel(index: number): string {
	return index % 2 === 0 ? "#c62828" : "#2e7d32";
}

/**
 * A santa hat, the same drawing as the logo's (global.css): `cx`, `bandY` is the
 * middle of the white band, `bandW` its width, `tilt` in radians.
 */
export function drawSantaHat(ctx: CanvasRenderingContext2D, cx: number, bandY: number, bandW: number, tilt: number) {
	const s = bandW / 25;
	ctx.save();
	ctx.translate(cx, bandY);
	ctx.rotate(tilt);
	ctx.scale(s, s);
	ctx.translate(-14.5, -27.5);
	ctx.fillStyle = "#c62828";
	ctx.beginPath();
	ctx.moveTo(5, 26);
	ctx.bezierCurveTo(8, 12, 18, 3, 30, 6);
	ctx.bezierCurveTo(34, 7, 36, 12, 35, 17);
	ctx.bezierCurveTo(31, 12, 25, 12, 22, 16);
	ctx.bezierCurveTo(20, 20, 21, 24, 21, 26);
	ctx.closePath();
	ctx.fill();
	ctx.fillStyle = "#ffffff";
	ctx.strokeStyle = "#d9d9d9";
	ctx.lineWidth = 1;
	ctx.beginPath();
	ctx.roundRect(2, 23.5, 25, 8, 4);
	ctx.fill();
	ctx.stroke();
	ctx.beginPath();
	ctx.arc(35, 18.5, 4.5, 0, Math.PI * 2);
	ctx.fill();
	ctx.stroke();
	ctx.restore();
}
