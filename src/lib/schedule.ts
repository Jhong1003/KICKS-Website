// Shared helpers for turning src/data/schedule.json into the view the
// Schedule page's timeline and the homepage's "Next up" card both need:
// formatted dates, past/upcoming/next-up flags, and league week links.
// Labels come in both languages (see src/lib/i18n.ts).

import { weekLabel, type Lang } from "./i18n";
import leaguesData from "../data/leagues.json";

// Leagues that have a page. A league week planned ahead (e.g. next season's,
// before its teams exist) gets no link until its league is added.
const LEAGUE_IDS = new Set((leaguesData as { id: string }[]).map((league) => league.id));

export type ScheduleEventType = "league" | "event" | "friendly" | "ceremony";

export interface ScheduleEvent {
	date: string | null;
	title: string;
	/** Optional Korean title; falls back to `title` when missing. */
	title_ko?: string;
	type: ScheduleEventType;
	/** Optional short name for the Schedule page's calendar and lists, e.g. "Team Dinner #1 (BBQ)". */
	short?: string;
	short_ko?: string;
	/** Optional even shorter name for the homepage chip, e.g. "Awards night"; falls back to `short`. */
	chip?: string;
	chip_ko?: string;
	/** For `league` entries: which league (e.g. "FA26-L1") and the week within it. */
	league?: string;
	week?: number;
	/** Has a tentative date that still needs to be confirmed. */
	tbd?: boolean;
	/** Optional place, shown as written in both languages (e.g. "Noyes Laboratory, Room 217"). */
	location?: string;
	/** Optional start time, shown as written (e.g. "6:00 PM"). */
	time?: string;
	/** Korean version of `time` (e.g. "오후 4시"); falls back to `time`. */
	time_ko?: string;
	/** Show `time` on the Schedule page too. Left out while the time isn't confirmed (or was never shown there). */
	show_time?: boolean;
	/** Show this event as a homepage popup in the week before it (EventPopup.astro). */
	popup?: boolean;
	/** Optional shorter title for the popup only; the schedule keeps `title`. */
	popup_title?: string;
	popup_title_ko?: string;
	/** Optional fixed line breaks for `location` in the popup, each line kept whole. */
	location_lines?: string[];
	/** Optional Google Maps search for the popup's map button, when `location` alone finds the wrong spot. */
	map_query?: string;
	/** Optional photo for the popup header, a path under public/ (e.g. "/events/team-dinner-1.jpg"). */
	image?: string;
	/** Optional run of show for the popup, in order. */
	agenda?: { time: string; time_ko?: string; en: string; ko?: string }[];
	/** Optional menu for the popup (e.g. a fundraiser): item names with a price shown as written. */
	menu?: { en: string; ko?: string; price: string }[];
	/** Optional extra line for the popup (what to bring, RSVP, …). */
	note?: string;
	note_ko?: string;
}

export interface ScheduleEventView extends ScheduleEvent {
	/**
	 * Position in buildScheduleView's own output, for a caller to re-run
	 * buildScheduleView later (e.g. client-side, against the visitor's
	 * actual date) and match results back to the elements rendered for the
	 * first (build-time) call — see the client-hydration scripts in
	 * ScheduleTimeline.astro and index.astro.
	 */
	index: number;
	isPast: boolean;
	isNextUp: boolean;
	isToday: boolean;
	href: string | null;
	formattedDate: string | null;
}

export interface ScheduleMonthGroup {
	label: string;
	labelKo: string;
	events: ScheduleEventView[];
}

export const TYPE_LABELS: Record<ScheduleEventType, string> = {
	league: "League",
	event: "Event",
	friendly: "Friendly",
	ceremony: "Ceremony",
};

export const TYPE_LABELS_KO: Record<ScheduleEventType, string> = {
	league: "리그",
	event: "이벤트",
	friendly: "친선경기",
	ceremony: "시상식",
};

/**
 * An event's display title. League weeks are built from their league and
 * week ("FA26-L1 · Week 4" / "FA26-L1 · 4주차") so they read naturally in
 * both languages; every other event uses its schedule.json `title`, or
 * `title_ko` in Korean when one is given.
 */
export function eventTitle(event: ScheduleEvent, lang: Lang): string {
	if (event.type === "league" && event.league && event.week) {
		return `${event.league} · ${weekLabel(event.week, lang)}`;
	}
	return lang === "ko" && event.title_ko ? event.title_ko : event.title;
}

const MONTH_NAMES = [
	"January",
	"February",
	"March",
	"April",
	"May",
	"June",
	"July",
	"August",
	"September",
	"October",
	"November",
	"December",
];

const TBD_GROUP_LABEL = "Date TBD";
const TBD_GROUP_LABEL_KO = "날짜 미정";

// Appending a time forces the date to be parsed in the local timezone
// instead of UTC, which would otherwise risk showing the previous day in
// timezones behind UTC.
const toLocalDate = (isoDate: string) => new Date(`${isoDate}T00:00:00`);

export function formatEventDate(isoDate: string): string {
	return toLocalDate(isoDate).toLocaleDateString("en-US", {
		weekday: "short",
		month: "short",
		day: "numeric",
	});
}

export function eventHref(event: ScheduleEvent): string | null {
	// The #results hash scrolls straight to the Match Results section on
	// load; ?week picks the tab (see WeeklyResults.astro's deep-link script).
	// Weeks restart at 1 in every league, so the link names the league too.
	if (event.type === "league" && event.league && event.week && LEAGUE_IDS.has(event.league)) {
		return `/league/${event.league}/?week=${event.week}#results`;
	}
	return null;
}

/**
 * The visitor's own calendar date as "YYYY-MM-DD". Built from local date
 * parts, not toISOString(): that converts to UTC first, which for anyone
 * east of UTC (e.g. family checking from Korea) turns local midnight into
 * the previous day and shifts "today" back by one.
 */
function startOfDayIso(date: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * Turn the raw schedule entries into view-ready events: sorted by date,
 * flagged past/next-up relative to `today`, undated entries pushed to the
 * end. `today` is a parameter (not `new Date()` internally) so the "next
 * up" pick can be tested against a fixed day.
 */
export function buildScheduleView(events: ScheduleEvent[], today: Date = new Date()): ScheduleEventView[] {
	const todayIso = startOfDayIso(today);

	const dated = events
		.filter((event): event is ScheduleEvent & { date: string } => Boolean(event.date))
		.sort((a, b) => a.date.localeCompare(b.date));
	const undated = events.filter((event) => !event.date);

	const nextUpIndex = dated.findIndex((event) => event.date >= todayIso);

	const datedViews: ScheduleEventView[] = dated.map((event, index) => ({
		...event,
		index,
		isPast: event.date < todayIso,
		isNextUp: index === nextUpIndex,
		isToday: event.date === todayIso,
		href: eventHref(event),
		formattedDate: formatEventDate(event.date),
	}));

	const undatedViews: ScheduleEventView[] = undated.map((event, i) => ({
		...event,
		index: datedViews.length + i,
		isPast: false,
		isNextUp: false,
		isToday: false,
		href: eventHref(event),
		formattedDate: null,
	}));

	return [...datedViews, ...undatedViews];
}

/** The next upcoming event (by date), or null if nothing is upcoming. */
export function getNextUpEvent(events: ScheduleEvent[], today: Date = new Date()): ScheduleEventView | null {
	return buildScheduleView(events, today).find((event) => event.isNextUp) ?? null;
}

/**
 * Group the date-sorted buildScheduleView output by month for the timeline,
 * preserving chronological order even for tentative dates. Fully undated
 * events land in their own "Date TBD" group at the end.
 */
export function groupByMonth(views: ScheduleEventView[]): ScheduleMonthGroup[] {
	const groups = new Map<string, ScheduleEventView[]>();
	const order: string[] = [];

	for (const view of views) {
		const key = view.date ? `${toLocalDate(view.date).getFullYear()}-${toLocalDate(view.date).getMonth()}` : TBD_GROUP_LABEL;
		if (!groups.has(key)) {
			groups.set(key, []);
			order.push(key);
		}
		groups.get(key)!.push(view);
	}

	return order.map((key) => {
		const monthEvents = groups.get(key)!;
		const [year, monthIndex] = key === TBD_GROUP_LABEL ? [null, null] : key.split("-").map(Number);
		return {
			label: key === TBD_GROUP_LABEL ? TBD_GROUP_LABEL : `${MONTH_NAMES[monthIndex!]} ${year}`,
			labelKo: key === TBD_GROUP_LABEL ? TBD_GROUP_LABEL_KO : `${year}년 ${monthIndex! + 1}월`,
			events: monthEvents,
		};
	});
}

// ---------- KICKS 2.0 Schedule page ----------

/** What a calendar entry is colored as. Fundraisers are `event`s whose title says so. */
export type ScheduleKind = "league" | "friendly" | "event" | "fundraiser" | "dinner";

export const KIND_LABELS: Record<ScheduleKind, { en: string; ko: string }> = {
	league: { en: "League", ko: "리그" },
	friendly: { en: "Friendly", ko: "친선전" },
	event: { en: "Event", ko: "이벤트" },
	fundraiser: { en: "Fundraiser", ko: "펀드레이징" },
	dinner: { en: "Dinner & awards", ko: "회식·시상식" },
};

export function scheduleKind(event: ScheduleEvent): ScheduleKind {
	if (event.type === "league") return "league";
	if (event.type === "friendly") return "friendly";
	if (event.type === "ceremony") return "dinner";
	return /fundrais/i.test(event.title) ? "fundraiser" : "event";
}

/**
 * The name on the Schedule page: "League 2 · Week 1" for a league day (the
 * season is already in the page's season picker), otherwise the entry's
 * `short` name, falling back to its title.
 */
export function scheduleName(event: ScheduleEvent, lang: Lang): string {
	if (event.type === "league" && event.league && event.week) {
		const part = event.league.split("-")[1] ?? "";
		const league = /^L\d+$/i.test(part) ? `League ${part.slice(1)}` : event.league;
		return `${league} · ${weekLabel(event.week, lang)}`;
	}
	const short = lang === "ko" ? event.short_ko ?? event.short : event.short;
	return short ?? eventTitle(event, lang);
}

/** Whole days from `today` (YYYY-MM-DD) to `date`. */
export function daysBetween(today: string, date: string): number {
	const [ay, am, ad] = today.split("-").map(Number);
	const [by, bm, bd] = date.split("-").map(Number);
	return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86_400_000);
}

export function todayIso(date: Date = new Date()): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
