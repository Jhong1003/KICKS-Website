// The member discount line on /partners/, from src/data/perks.json.
import { couponsOn } from "./perks.js";

const joinNames = (names, and) => (names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")}${and}${names.at(-1)}`);

/** Today in Chicago, where the offers end (not where the site is built or read). */
export const chicagoToday = (now = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(now);

/**
 * The line on /partners/ on `today` (YYYY-MM-DD, Chicago): the restaurants with a member discount then, or,
 * once they have all ended, what comes next. null = nothing to say.
 */
export function partnerLine(perks, today = chicagoToday()) {
	const open = perks.filter((p) => p.active && (!p.valid_until || p.valid_until >= today));
	if (!open.length) return couponsOn(perks, today).soon;
	const ko = open.map((p) => p.short_ko ?? p.short ?? p.name);
	// "소공동과 쿵푸티": 과 after a final consonant, 와 otherwise.
	const last = (ko.at(-2) ?? "").charCodeAt((ko.at(-2) ?? "").length - 1) - 0xac00;
	return {
		en: `KICKS members get a discount at ${joinNames(open.map((p) => p.short ?? p.name), " and ")}. Show your member screen at the counter.`,
		ko: `${joinNames(ko, last >= 0 && last <= 11171 && last % 28 ? "과 " : "와 ")}에서 KICKS 멤버 할인을 받을 수 있습니다. 계산할 때 멤버 화면을 보여주세요.`,
	};
}
