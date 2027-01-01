// What the two cards on /join say, from the states in src/data/recruitment.json:
//   player_status            "upcoming" | "open" | "waitlist" | "closed"  (new players)
//   returning_player_status  "upcoming" | "open" | "closed"               (left out = "upcoming")
//   manager_status           "upcoming" | "open"                          (left out = "upcoming")
// Words only: whether a form takes applications is its own switch on the server
// (src/lib/application/windows.js).
//
// The big button is always the new players'. Where the two differ, the card must not read as
// if both could apply (or neither): its status line and the page description name each, and
// the returning player form is linked under the button while it is open.

const RANK = ["open", "waitlist", "upcoming", "closed"]; // the one to say first
const GROUPS = {
	fresh: { en: "new player", ko: "신규 선수" },
	returning: { en: "returning player", ko: "기존 선수" },
};
const EN = { open: "applications open", waitlist: "waitlist open", upcoming: "applications open soon", closed: "applications closed" };
const KO = { open: "지원 시작", waitlist: "대기명단 접수 중", upcoming: "모집 예정", closed: "모집 마감" };
const upper = (s) => s[0].toUpperCase() + s.slice(1);

/**
 * { button: "new" | "soon" | "off", link, note, status, summary }: whether the button opens the
 * new player form or only says it opens soon or is closed, whether the returning player form is
 * linked under it, and otherwise a line ({ en, ko }) for returning players where theirs is in
 * another state than the new players'. `summary` is for the page description.
 */
export function playerCard({ season, player_status: fresh, returning_player_status: returning = "upcoming" }) {
	if (!RANK.includes(fresh) || !RANK.includes(returning) || returning === "waitlist") throw new Error("recruitment.json: unknown status");
	const button = fresh === "upcoming" ? "soon" : fresh === "closed" ? "off" : "new";
	const link = returning === "open";
	// The same for both: one line for everyone, as it always was.
	if (fresh === returning) {
		return {
			button,
			link,
			note: null,
			status: {
				upcoming: { en: `${season} applications open soon`, ko: `${season} 모집 예정` },
				open: { en: `${season} applications open`, ko: `${season} 지원 시작` },
				closed: { en: "Applications closed", ko: "모집 마감" },
			}[fresh],
			summary: `player ${EN[fresh]}`,
		};
	}
	const [[a, first], [b, second]] = [["fresh", fresh], ["returning", returning]].sort((x, y) => RANK.indexOf(x[1]) - RANK.indexOf(y[1]));
	return {
		button,
		link,
		note: link ? null : {
			en: `Played with KICKS before? Returning player applications ${returning === "closed" ? "are closed" : "haven't opened yet"}.`,
			ko: `KICKS에서 뛴 적이 있나요? 기존 선수 모집은 ${returning === "closed" ? "마감되었습니다" : "아직 시작하지 않았습니다"}.`,
		},
		status: {
			en: `${season} ${GROUPS[a].en} ${EN[first]} · ${upper(GROUPS[b].en)} ${EN[second]}`,
			ko: `${season} ${GROUPS[a].ko} ${KO[first]} · ${GROUPS[b].ko} ${KO[second]}`,
		},
		summary: `${GROUPS[a].en} ${EN[first]}, ${GROUPS[b].en} ${EN[second]}`,
	};
}

/** { open, status }: managers can apply all year, so their card never goes by the players' states. */
export function managerCard({ season, manager_status: state = "upcoming" }) {
	if (state !== "open" && state !== "upcoming") throw new Error("recruitment.json: unknown manager status");
	const open = state === "open";
	return { open, status: open ? { en: "Always open", ko: "상시 모집" } : { en: `${season} applications open soon`, ko: `${season} 모집 예정` } };
}
