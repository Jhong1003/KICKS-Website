// The small uniform shown before a team's name (TeamMark.astro, and My KICKS), and the one colour that
// stands for the team where a picture can't (chart lines, bars, the circle behind a character).
// Only teams with a uniform have one, SP27 on: FA26 played in vests and keeps a square in the colour of
// its league's teams. Colours are changed in KITS (character/outfit.js), which team wears which in
// src/data/team-kits.json, and nowhere else.
import { KITS } from "./character/outfit.js";

export const MARK_VIEW = "0 0 26 26";
export const MARK_SHIRT = "M8 3 L3 6 L1 12 L5.5 13.5 L6.5 11.5 L6.5 23 L19.5 23 L19.5 11.5 L20.5 13.5 L25 12 L23 6 L18 3 Q13 7 8 3 Z";
export const MARK_STRIPES = "M4.5 7.5 L8 5 M21.5 7.5 L18 5";

/**
 * { body, line, stripes, color } or null. `kits` = the "kits" of team-kits.json. A white shirt gets its trim
 * as the outline, so it shows on a white page, and as the team's one colour.
 */
export function teamMark(kits, league, teamId) {
	const kit = KITS[kits?.[league]?.[teamId] ?? ""];
	if (!kit || kit.vest) return null;
	const cloth = kit.mark ?? kit.cloth, color = cloth ?? kit.trim;
	return { body: cloth ?? "#ffffff", line: color, stripes: kit.trim, color };
}
