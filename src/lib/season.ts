// Which semester (FA26, SP27) a schedule date belongs to. Read by the Schedule page.
/**
 * The semester a date belongs to: August–December is fall (FA26), January–July spring
 * (SP27). The Schedule page groups its events this way.
 */
export function seasonOf(date: string): string {
	const [year, month] = date.split("-").map(Number);
	return `${month >= 8 ? "FA" : "SP"}${String(year % 100).padStart(2, "0")}`;
}

/** The season to open: the one holding `today`, else the nearest one in `seasons` (in date order). */
export function openSeason(seasons: string[], today: string): string | undefined {
	const now = seasonOf(today);
	if (seasons.includes(now)) return now;
	const order = (season: string) => Number(season.slice(2)) * 2 + (season.startsWith("FA") ? 1 : 0);
	const later = seasons.find((season) => order(season) > order(now));
	return later ?? seasons.at(-1);
}
