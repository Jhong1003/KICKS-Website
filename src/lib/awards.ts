// KICKS awards on the Hall of Fame page.
//
// Three are computed from the data (src/lib/finale.ts): the champion team,
// the Golden Boot (most goals) and the Playmaker Award (most assists). The
// rest are chosen by the board and entered by hand in src/data/awards.json,
// which can also attach a trophy/ceremony photo to any award, computed or
// not. League awards use a league id as `scope` ("FA26-L1"); season awards
// (Ballon d'Or, Puskás, Participation) use the season ("FA26"); Best
// Defender, Golden Glove and the Own Goal Award can be either.

import awardsData from "../data/awards.json";
import profilesData from "../data/player_profiles.json";

export type AwardKey =
	| "champion"
	| "golden_boot"
	| "playmaker"
	| "best_defender"
	| "golden_glove"
	| "og_award"
	| "ballon_dor"
	| "puskas"
	| "participation";

/** "both" = can be given per league or once for the whole season (FA26 gave Best Defender for L1+L2 together). */
type AwardLevel = "league" | "season" | "both";

export const AWARDS: Record<AwardKey, { en: string; ko: string; icon: string; level: AwardLevel; computed: boolean }> = {
	champion: { en: "Champions", ko: "우승", icon: "🏆", level: "league", computed: true },
	golden_boot: { en: "Golden Boot", ko: "득점왕", icon: "👟", level: "league", computed: true },
	playmaker: { en: "Playmaker Award", ko: "도움왕", icon: "🎯", level: "league", computed: true },
	best_defender: { en: "Best Defender", ko: "최고의 수비수", icon: "🛡️", level: "both", computed: false },
	golden_glove: { en: "Golden Glove", ko: "최고의 골키퍼", icon: "🧤", level: "both", computed: false },
	og_award: { en: "Own Goal Award", ko: "자책골상", icon: "🪃", level: "both", computed: false },
	ballon_dor: { en: "Ballon d'Or", ko: "발롱도르", icon: "🌟", level: "season", computed: false },
	puskas: { en: "Puskás Award", ko: "푸스카스상", icon: "🎇", level: "season", computed: false },
	participation: { en: "Participation Award", ko: "참여상", icon: "🙌", level: "season", computed: false },
};

/** Order of the hand-entered awards within a block. */
const MANUAL_ORDER: AwardKey[] = ["ballon_dor", "best_defender", "golden_glove", "puskas", "participation", "og_award"];

interface AwardEntry {
	scope: string;
	award: string;
	winners?: string[];
	photo?: string;
	note?: string;
}

export interface AwardWinner {
	name: string;
	/** URL slug for /players/<id>, when the name matches a player. */
	id?: string;
}

export interface ManualAward {
	key: AwardKey;
	scope: string;
	winners: AwardWinner[];
	photo?: string;
	note?: string;
}

const entries = ((awardsData as { awards: AwardEntry[] }).awards ?? []).filter((entry): entry is AwardEntry & { award: AwardKey } =>
	Object.hasOwn(AWARDS, entry.award),
);
const slugByName = new Map(profilesData.map((player) => [player.name, player.id]));

/** Hand-entered awards for a league id or a season, in display order. */
export function manualAwards(scope: string): ManualAward[] {
	return entries
		// A league id has a "-" (FA26-L1); a season doesn't (FA26). Each award
		// only shows at its own level, so a typo'd scope doesn't misplace it.
		.filter((entry) => entry.scope === scope && !AWARDS[entry.award].computed)
		.filter((entry) => [scope.includes("-") ? "league" : "season", "both"].includes(AWARDS[entry.award].level))
		.sort((a, b) => MANUAL_ORDER.indexOf(a.award) - MANUAL_ORDER.indexOf(b.award))
		.map((entry) => ({
			key: entry.award,
			scope: entry.scope,
			winners: (entry.winners ?? []).map((name) => ({ name, id: slugByName.get(name) })),
			photo: entry.photo,
			note: entry.note,
		}));
}

/** The photo attached to an award in awards.json (computed awards included), if any. */
export function awardPhoto(scope: string, key: AwardKey): string | undefined {
	return entries.find((entry) => entry.scope === scope && entry.award === key && entry.photo)?.photo;
}

/** Seasons that have at least one season-level award entered, newest first by first appearance in leagues. */
export function seasonsWithAwards(seasonOrder: string[]): string[] {
	const withAwards = new Set(entries.filter((entry) => !entry.scope.includes("-")).map((entry) => entry.scope));
	return [...seasonOrder].reverse().filter((season) => withAwards.has(season));
}
