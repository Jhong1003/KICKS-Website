// What a partner offer says once its last day (perks.json `valid_until`, Chicago date) has passed:
// the season new benefits are being prepared for when perks.json names one (`next_season`), else "Expired".
// Used by /benefits/ and the benefits line on /my/; the server refuses an ended offer either way (functions/api/perks.js).
export const endedText = (season) => season
	? { en: `${season} benefits coming soon`, ko: `${season} 혜택 준비 중` }
	: { en: "Expired", ko: "기간 종료" };

/** The coupons that can be opened on `today` (YYYY-MM-DD), and, when there are none, what to say instead (null = just "0"). */
export function couponsOn(perks, today) {
	const open = perks.filter((p) => p.active && (!p.valid_until || p.valid_until >= today)).length;
	const next = perks.find((p) => p.active && p.next_season)?.next_season;
	return { open, soon: !open && next ? endedText(next) : null };
}
