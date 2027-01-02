// The member's screens on /my/ (홈 · 경기 날 · 내 시즌 · 정산), drawn from what /api/my/record,
// /api/my/match and /api/my/settle answered (functions/api/my.js). Everything is set as text, nothing is parsed as
// HTML, and every sentence is in both languages, like the rest of the site. 내 캐릭터 만들기 is a screen
// of its own (src/lib/character/maker.ts); here only its picture and the way there, on 홈.
import type { Look, Manager, Original, Uniform } from "./character/draw";
import { couponsOn } from "./perks.js";
import { MARK_SHIRT, MARK_STRIPES, MARK_VIEW } from "./team-mark.js";
type Lang = "en" | "ko";
type Mark = { body: string; line: string; stripes: string; color: string };
type Team = { name: string; color: string; mark?: Mark } | null;
export type Match = {
	league: string; week: number; date: string; time: string | null; location: string | null; closes: string; open: boolean;
	team: Team; fixtures: { round: number | null; status: string; against: Team }[]; answer: "yes" | "no" | null;
	teams: { name: string; color: string; mark?: Mark; mine: boolean; yes: string[]; no: string[] }[];
};
type League = {
	league: string; team: Team; place: { rank: number; of: number } | null;
	totals: { goals: number; assists: number; weeksAttended: number; weeksPlayed: number };
	weeks: { week: number; team: string | null; games: number; goals: number; assists: number }[];
};
/** One thing to pay on 정산: a dues or club charge line, or a share of a staff member's settlement. */
export type PayItem = {
	kind: "dues" | "charge" | "share"; id: number; title: string | null; due?: string | null; date?: string; to?: string | null; payNote: string | null;
	cents: number; status: "unpaid" | "paid" | "waived" | "cancelled" | "checking"; paidOn: string | null; refunded: number;
	/** Waiting for a check; id null = someone else's report on a line that is mine now (nothing to take back). */
	report: { id: number | null; at: string | null } | null; rejected: string | null;
};
export type Settle = { club: PayItem[] | null; personal: PayItem[] };
export type AppData = {
	record: { season: string; name: string; player: { id: string | null; name: string | null } | null; leagues: League[] };
	match: Match | null; why: string | null;
	calendar: { league: string; week: number; date: string }[];
	upcoming: { date: string; type: string; league: string | null; week: number | null; title: string; titleKo: string | null }[];
	perks: { active: boolean; valid_until?: string; next_season?: string }[];
	settle: Settle | null; // null: couldn't be read
	/** The member's own character: look null = not made yet; null = couldn't be read. armband = may wear the captain's; linked = to a league player, so a saved one shows on their public page; uniform = what their team wears now, on every one of theirs. `original` only for a member who has a hand-drawn one; shown = that one is on 홈. `manager` only for one who may make one or has: the one on 홈 while shown. */
	character: { key: string; linked: boolean; listed?: boolean; uniform: Uniform & { team: string | null }; look: Look | null; armband: boolean; original?: Original & { shown: boolean }; manager?: { look: Manager | null; shown: boolean } } | null;
	today: Date;
};
type Tools = {
	tab: string;
	both: (en: string, ko: string) => Node;
	formatShortDate: (iso: string, lang: Lang) => string;
	weekLabel: (week: number, lang: Lang) => string;
	go: (tab: string) => void;
	/** Paints the character in its team's uniform, head to chest, into a canvas, once its pictures are here. */
	face: (canvas: HTMLCanvasElement, look: Look | Original | Manager) => void;
	rsvp: (answer: "yes" | "no") => void;
	/** 송금했어요 (a second tap while `armed` is the item's key) and taking it back. */
	pay: (item: PayItem) => void;
	unpay: (item: PayItem) => void;
	armed: string | null;
	/** A 정산 request is on its way: its buttons wait. */
	busy: boolean;
};
/** One line at one amount: a changed amount needs both taps again, and gets a new request id. */
export const payKey = (x: PayItem) => `${x.kind}:${x.id}:${x.cents}`;

type Kid = Node | string | null | undefined | false;
/** `html` is the element's first content: a node (two languages from t.both) or plain text. */
function el(tag: string, attrs: Record<string, string | Node | ((e: Event) => void)> = {}, ...kids: Kid[]) {
	const node = document.createElement(tag);
	for (const [k, v] of Object.entries(attrs)) {
		if (typeof v === "function") node.addEventListener(k.slice(2), v);
		else if (k === "html") node.append(v);
		else node.setAttribute(k, v as string);
	}
	for (const kid of kids) if (kid) node.append(kid);
	return node;
}
const cat = (...parts: Kid[]) => { const f = document.createDocumentFragment(); for (const x of parts) if (x) f.append(x); return f; };
const SVG = "http://www.w3.org/2000/svg";
/** A small line icon: paths, and optionally one circle. */
function icon(paths: string[], circle?: { cx: number; cy: number; r: number }) {
	const svg = document.createElementNS(SVG, "svg");
	svg.setAttribute("viewBox", "0 0 24 24");
	svg.setAttribute("aria-hidden", "true");
	for (const d of paths) { const p = document.createElementNS(SVG, "path"); p.setAttribute("d", d); svg.append(p); }
	if (circle) { const c = document.createElementNS(SVG, "circle"); for (const [k, v] of Object.entries(circle)) c.setAttribute(k, String(v)); svg.append(c); }
	return svg;
}
/** Before a team's name: its small uniform, or a square in its colour for a team without one (as TeamMark.astro). */
function dot(team: Team) {
	if (!team?.mark) return el("span", { class: "my-dot", style: `background:${team?.color ?? "#999"}` });
	const svg = document.createElementNS(SVG, "svg"), { body, line, stripes } = team.mark;
	for (const [k, v] of Object.entries({ class: "k-team-shirt", viewBox: MARK_VIEW, "aria-hidden": "true" })) svg.setAttribute(k, v);
	for (const attrs of [{ d: MARK_SHIRT, fill: body, stroke: line, "stroke-width": "1.8", "stroke-linejoin": "round" }, { d: MARK_STRIPES, fill: "none", stroke: stripes, "stroke-width": "1.4" }]) {
		const path = document.createElementNS(SVG, "path");
		for (const [k, v] of Object.entries(attrs)) path.setAttribute(k, v);
		svg.append(path);
	}
	return svg;
}
const chicagoToday = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(d);

export function drawApp(root: HTMLElement, a: AppData, t: Tools) {
	const T = (en: string, ko: string, tag = "span", cls = "") => el(tag, { html: t.both(en, ko), ...(cls ? { class: cls } : {}) });
	const day = (iso: string) => t.both(t.formatShortDate(iso, "en"), t.formatShortDate(iso, "ko"));
	const week = (n: number) => t.both(t.weekLabel(n, "en"), t.weekLabel(n, "ko"));
	const league = (id: string) => { const [s, l] = id.split("-L"); return `${s} · LEAGUE ${l}`; };
	const closesText = (m: Match) => {
		// "2027-01-21 23:59" → "Answer by Thu, Jan 21, 11:59 PM" / "1월 21일 (목) 밤 11시 59분까지"
		const [d, hm = "23:59"] = m.closes.split(" ");
		const [h, min] = hm.split(":").map(Number), h12 = h % 12 || 12, mm = String(min).padStart(2, "0");
		const ko = `${h >= 18 ? "밤" : h >= 12 ? "오후" : "오전"} ${h12}시${min ? ` ${min}분` : ""}`;
		return t.both(`Answer by ${t.formatShortDate(d, "en")}, ${h12}:${mm} ${h >= 12 ? "PM" : "AM"}`, `${t.formatShortDate(d, "ko")} ${ko}까지`);
	};
	const m = a.match, cur = a.record.leagues.find((l) => l.league.startsWith(`${a.record.season}-`)) ?? null;
	root.querySelector("[data-team-line]")!.textContent = cur?.team ? `· ${cur.team.name}` : "";

	const pill = () => {
		if (!m || !m.team) return null;
		if (m.answer === "yes") return T("Coming", "참석", "span", "my-pill is-yes");
		if (m.answer === "no") return T("Not coming", "불참", "span", "my-pill is-no");
		return m.open ? T("Not answered", "응답 전", "span", "my-pill is-todo") : T("Closed", "마감", "span", "my-pill");
	};
	const why = () => a.why === "no_link"
		? T("Your account has to be linked to your player before you can answer.", "계정이 선수와 연결되어야 참석 응답을 할 수 있어요.", "p", "my-muted")
		: a.why === "not_drawn" ? T("You're not on a team in this league yet.", "이번 리그 팀에 아직 들어가 있지 않아요.", "p", "my-muted") : null;
	const answerButton = (answer: "yes" | "no", en: string, ko: string) => {
		const b = el("button", { type: "button", class: `is-${answer}${m?.answer === answer ? " is-on" : ""}`, "aria-pressed": String(m?.answer === answer), onclick: () => t.rsvp(answer) }, T(en, ko));
		(b as HTMLButtonElement).disabled = !m?.open;
		return b;
	};
	const answerButtons = () => el("div", { class: "my-rsvp" }, answerButton("yes", "Coming", "참석"), answerButton("no", "Not coming", "불참"));

	// ----- 홈 -----
	const home = root.querySelector<HTMLElement>('[data-pane="home"]')!;
	const today = chicagoToday(a.today);
	const upcoming = a.upcoming;
	const coupons = couponsOn(a.perks, today);
	const todos: Node[] = [];
	const owed = a.settle ? [...(a.settle.club ?? []), ...a.settle.personal].filter((x) => x.status === "unpaid" && !x.report) : [];
	if (owed.length) {
		todos.push(el("button", { type: "button", class: "my-todo", onclick: () => t.go("pay") },
			el("span", { class: "my-todo-mark" }),
			el("span", {}, el("b", { html: t.both(`${owed.length} payment${owed.length === 1 ? "" : "s"} to make`, `낼 돈 ${owed.length}건`) }),
				el("small", { html: t.both("Tap “I've sent it” once you have", "보낸 뒤 '송금했어요'를 눌러 주세요") }))));
	}
	if (m?.team && m.open && !m.answer) {
		todos.push(el("button", { type: "button", class: "my-todo", onclick: () => t.go("match") },
			el("span", { class: "my-todo-mark" }),
			el("span", {}, el("b", { html: t.both(`Are you coming to week ${m.week}?`, `${m.week}주차 참석 여부 알려 주기`) }), el("small", { html: closesText(m) }))));
	}
	// Their own character by the greeting; the picture opens the same screen as the button next to it.
	const look = a.character?.manager?.shown ? a.character.manager.look : a.character?.original?.shown ? a.character.original : a.character?.look, toMaker = () => t.go("character");
	const face = look ? el("canvas", { width: "84", height: "112" }) as HTMLCanvasElement : icon(["M5 21v-2a7 7 0 0 1 14 0v2"], { cx: 12, cy: 8, r: 4 });
	if (look) t.face(face as HTMLCanvasElement, look);
	home.replaceChildren(
		el("div", { class: `my-hello${a.character ? " has-face" : ""}` },
			a.character ? el("div", { class: "my-face", "aria-hidden": "true", onclick: toMaker }, face) : null,
			el("div", {},
				el("p", { class: "my-kicker" }, cur ? league(cur.league) : a.record.season),
				el("h1", { class: "my-h1", html: t.both("Hi, ", "안녕하세요, ") }, el("span", {}, a.record.name), T("", "님")),
				a.character ? el("button", { type: "button", class: "my-face-btn", onclick: toMaker }, look ? T("Edit my character", "내 캐릭터 바꾸기") : T("Make my character", "내 캐릭터 만들기"), el("span", { "aria-hidden": "true" }, " ›")) : null)),
		m ? el("div", { class: "my-hero" },
			el("div", { class: "my-hero-top" }, el("span", { class: "my-hero-label", html: t.both(`Next match · ${t.weekLabel(m.week, "en")}`, `다음 경기 · ${t.weekLabel(m.week, "ko")}`) }), pill()),
			el("div", { class: "my-hero-when" }, el("strong", { html: day(m.date) }), m.time ? el("span", {}, ` ${m.time}`) : null),
			m.location ? el("p", { class: "my-hero-where" }, m.location) : null,
			m.team && m.fixtures.length ? el("div", { class: "my-hero-games" }, ...m.fixtures.map((f) => el("div", {},
				el("small", { html: f.round ? t.both(`Round ${f.round}`, `${f.round}라운드`) : "" }),
				el("b", {}, "vs ", f.against?.name ?? "TBD")))) : null,
			el("div", { class: "my-hero-foot" },
				m.team ? el("span", { class: "my-team-chip" }, dot(m.team), m.team.name) : el("span"),
				m.team && m.open ? el("div", { class: "my-hero-rsvp" }, answerButton("yes", "Coming", "참석"), answerButton("no", "Not coming", "불참")) : null,
				el("button", { type: "button", class: "my-hero-more", onclick: () => t.go("match") }, T("Match info", "경기 정보"))))
			: el("div", { class: "my-box" }, T("No league match is scheduled yet.", "다음 리그 일정이 아직 없어요.", "p", "my-muted")),
		el("div", { class: "my-box" },
			el("div", { class: "my-box-head" }, T("To do", "할 일", "h2"), el("span", { class: "my-muted" }, String(todos.length))),
			...(todos.length ? todos : [el("div", { class: "my-done", html: t.both("Nothing to do right now", "지금은 할 일이 없어요") })])),
		upcoming.length ? el("div", { class: "my-box" }, T("Coming up", "다가오는 일정", "h2"),
			...upcoming.map((e) => el("div", { class: "my-line" },
				el("span", { class: "my-line-date", html: day(e.date) }),
				e.type === "league" && e.league && e.week ? el("span", { html: t.both(`League · ${t.weekLabel(e.week, "en")}`, `리그 ${t.weekLabel(e.week, "ko")}`) }) : T(e.title, e.titleKo ?? e.title)))) : null,
		el("a", { class: "my-perks-link", href: "/benefits/" },
			el("span", { class: "my-perks-icon" }, icon(["M4 9h16v11H4zM2 6h20v3H2zM12 6v14"])),
			el("span", { html: coupons.soon ? t.both(`Member benefits · ${coupons.soon.en}`, `멤버 혜택 · ${coupons.soon.ko}`) : t.both(`Member benefits · ${coupons.open} coupon${coupons.open === 1 ? "" : "s"}`, `멤버 혜택 · 쿠폰 ${coupons.open}개 사용 가능`) }),
			el("span", { "aria-hidden": "true" }, "›")),
	);

	// ----- 경기 날 -----
	const match = root.querySelector<HTMLElement>('[data-pane="match"]')!;
	if (!m) {
		match.replaceChildren(el("div", { class: "my-box" }, T("No league match is scheduled yet.", "다음 리그 일정이 아직 없어요.", "p", "my-muted")));
	} else {
		const sel = m.teams.find((x) => x.mine) ?? m.teams[0];
		const picked = match.querySelector<HTMLElement>("[data-picked]")?.dataset.picked;
		const shown = m.teams.find((x) => x.name === picked) ?? sel;
		const names = (list: string[]) => list.length ? list.join(", ") : "–";
		match.replaceChildren(
			el("div", { class: "my-box" },
				el("p", { class: "my-kicker", html: t.both(`${league(m.league)} · ${t.weekLabel(m.week, "en")}`, `${league(m.league)} · ${t.weekLabel(m.week, "ko")}`) }),
				el("p", { class: "my-big", html: day(m.date) }),
				m.time ? el("p", { class: "my-muted" }, m.time) : null,
				m.location ? el("div", { class: "my-place" }, el("span", {}, icon(["M12 21s-7-6.5-7-12a7 7 0 0 1 14 0c0 5.5-7 12-7 12z"], { cx: 12, cy: 9, r: 2.5 })), el("b", {}, m.location)) : null,
				m.team ? el("div", { class: "my-fixtures" },
					el("div", { class: "my-fixtures-head" }, dot(m.team), T("My team ", "내 팀 "), el("b", {}, m.team.name)),
					...m.fixtures.map((f) => el("div", { class: "my-fixture" },
						el("span", { class: "my-muted", html: f.round ? t.both(`Round ${f.round}`, `${f.round}라운드`) : "" }),
						el("span", {}, "vs ", f.against ? dot(f.against) : null, f.against?.name ?? "TBD"),
						f.status === "cancelled" ? T("Cancelled", "취소", "span", "my-muted") : null))) : why()),
			m.team ? el("div", { class: "my-box" },
				T("Are you coming this week?", "이번 주 경기에 오시나요?", "h2"),
				answerButtons(),
				el("p", { class: "my-muted", html: m.open ? cat(closesText(m), t.both(" · you can change it until then", " · 마감 전까지 바꿀 수 있어요")) : t.both("Answers are closed for this week.", "이번 주 응답은 마감됐어요.") })) : null,
			m.teams.length ? el("div", { class: "my-box", "data-picked": shown?.name ?? "" },
				el("div", { class: "my-box-head" }, T("Who's coming", "참석 명단", "h2"), T("Members only", "현재 멤버만 볼 수 있어요", "span", "my-muted")),
				el("div", { class: "my-chips" }, ...m.teams.map((x) => el("button", { type: "button", class: x === shown ? "is-on" : "", "aria-pressed": String(x === shown),
					onclick: (e: Event) => { (e.currentTarget as HTMLElement).closest<HTMLElement>("[data-picked]")!.dataset.picked = x.name; drawApp(root, a, t); } }, dot(x), x.name))),
				el("div", { class: "my-counts" },
					el("div", { class: "is-yes" }, T("Coming", "참석", "small"), el("b", { html: t.both(`${shown.yes.length}`, `${shown.yes.length}명`) })),
					el("div", {}, T("Not coming", "불참", "small"), el("b", { html: t.both(`${shown.no.length}`, `${shown.no.length}명`) }))),
				el("p", {}, T("Coming ", "참석 ", "b", "my-yes"), names(shown.yes)),
				el("p", { class: "my-muted" }, T("Not coming ", "불참 ", "b"), names(shown.no)),
				T("Only answers saying they're coming count. The match staff still take attendance on the day.", "참석이라고 답한 사람만 세요. 실제 출석은 경기 날 운영진이 따로 기록해요.", "p", "my-note")) : null,
		);
	}

	// ----- 내 시즌 -----
	const season = root.querySelector<HTMLElement>('[data-pane="season"]')!;
	const dates = new Map(a.calendar.filter((e) => e.league === cur?.league).map((e) => [e.week, e.date]));
	const md = (iso: string) => { const [, mo, d] = iso.split("-").map(Number); return `${mo}/${d}`; };
	const tile = (en: string, ko: string, value: Node | string) => el("div", { class: "my-tile" }, T(en, ko, "small"), el("b", {}, value));
	season.replaceChildren(
		el("div", { class: "my-hello" }, el("p", { class: "my-kicker" }, cur ? league(cur.league) : a.record.season), T("My season", "내 시즌 기록", "h1", "my-h1")),
		!a.record.player ? el("div", { class: "my-box" }, T("Your account isn't linked to a player yet. Once it is, that player's record shows here.", "아직 계정이 선수와 연결되지 않았어요. 연결되면 그 선수의 기록이 여기에 보여요.", "p", "my-muted"))
			: !cur ? el("div", { class: "my-box" }, T("No record in this semester's leagues yet.", "이번 학기 리그 기록이 아직 없어요.", "p", "my-muted"))
			: el("div", { class: "my-season" },
				el("div", { class: "my-box my-team-line" }, dot(cur.team), el("b", {}, cur.team?.name ?? ""),
					cur.place ? el("span", { class: "my-muted", html: t.both(`#${cur.place.rank} of ${cur.place.of}`, `리그 ${cur.place.rank}위 / ${cur.place.of}팀`) }) : null),
				el("div", { class: "my-tiles" },
					tile("Weeks", "출석", el("span", {}, `${cur.totals.weeksAttended}`, el("small", {}, " / ", t.both(`${cur.totals.weeksPlayed} wk`, `${cur.totals.weeksPlayed}주`)))),
					tile("Games", "경기", String(cur.weeks.reduce((n, w) => n + w.games, 0))),
					tile("Goals", "골", String(cur.totals.goals)),
					tile("Assists", "도움", String(cur.totals.assists))),
				el("div", { class: "my-box" }, T("Week by week", "주차별", "h2"),
					...cur.weeks.map((w) => el("div", { class: "my-line" },
						el("span", { class: "my-line-week" }, week(w.week), dates.get(w.week) ? ` · ${md(dates.get(w.week)!)}` : ""),
						w.games > 0 ? el("span", { class: "my-yes", html: t.both(`Played · ${w.games} games`, `참석 · ${w.games}경기`) }) : T("Absent", "불참", "span", "my-muted"),
						el("span", { html: t.both(`${w.goals} G ${w.assists} A`, `${w.goals}골 ${w.assists}도움`) }))),
					T("A week shows here once the match staff confirm its results.", "경기운영팀이 그 주 결과를 확정한 뒤에 반영돼요.", "p", "my-note")),
				a.record.player.id ? el("a", { class: "k-link", href: `/players/${a.record.player.id}/?league=${cur.league}` }, T("My public player page →", "내 선수 페이지 →")) : null),
	);
	// ----- 정산 -----
	const pay = root.querySelector<HTMLElement>('[data-pane="pay"]')!;
	const money = (c: number) => `$${(c / 100).toFixed(2)}`;
	const wait: Record<string, string> = t.busy ? { disabled: "" } : {}; // the buttons wait while a request is on its way
	const item = (x: PayItem) => {
		const title = x.kind === "dues" ? T(`Dues · ${a.record.season}`, `회비 · ${a.record.season}`) : el("span", {}, x.title ?? "");
		const facts = [
			x.kind === "share" && x.to ? t.both(`To ${x.to}`, `보낼 사람 ${x.to}`) : null,
			x.kind === "share" && x.date ? t.both(md(x.date), md(x.date)) : null,
			x.due ? t.both(`Due ${md(x.due)}`, `마감 ${md(x.due)}`) : null,
		].filter(Boolean) as Node[];
		const armed = t.armed === payKey(x);
		const state = x.status === "paid" ? T(`Paid${x.paidOn ? ` · ${md(x.paidOn)}` : ""}`, `납부 완료${x.paidOn ? ` · ${md(x.paidOn)}` : ""}`, "span", "my-pill is-yes")
			: x.status === "waived" ? T("Waived", "면제", "span", "my-pill")
			: x.status === "cancelled" ? T("Cancelled", "취소됨", "span", "my-pill")
			: x.status === "checking" ? T("Being checked", "확인 중", "span", "my-pill")
			: x.report ? T("Waiting for a check", "확인 기다리는 중", "span", "my-pill is-todo")
			: T("Not paid", "미납", "span", "my-pill is-todo");
		return el("div", { class: `my-pay${x.status === "unpaid" ? " is-owed" : ""}` },
			el("div", { class: "my-pay-top" }, el("b", {}, title), el("span", { class: "my-pay-amt" }, money(x.cents))),
			facts.length ? el("p", { class: "my-muted" }, ...facts.flatMap((f, i) => (i ? [" · ", f] : [f]))) : null,
			x.payNote && x.status === "unpaid" ? el("p", { class: "my-pay-note" }, T("Send to ", "보낼 곳 "), x.payNote) : null,
			x.rejected ? el("p", { class: "my-pay-no" }, T("Not confirmed: ", "반려됨: "), x.rejected) : null,
			x.refunded ? el("p", { class: "my-muted", html: t.both(`${money(x.refunded)} refunded`, `${money(x.refunded)} 환불됨`) }) : null,
			x.status === "checking" ? T("You have two dues lines this semester: the treasurer will sort it out.", "이번 학기 회비 줄이 두 개라 회계가 확인하고 있어요.", "p", "my-note") : null,
			el("div", { class: "my-pay-foot" }, state,
				x.status === "unpaid" && !x.report ? el("button", { type: "button", class: `my-pay-btn${armed ? " is-armed" : ""}`, ...wait, onclick: () => t.pay(x) },
					armed ? T(`Sent ${money(x.cents)}? Tap again`, `${money(x.cents)} 보냈으면 한 번 더`) : T("I've sent it", "송금했어요")) : null,
				x.status === "unpaid" && x.report?.id ? el("button", { type: "button", class: "my-pay-undo", ...wait, onclick: () => t.unpay(x) }, T("Take back", "취소")) : null));
	};
	const list = (items: PayItem[] | null, emptyEn: string, emptyKo: string, failEn: string, failKo: string) =>
		items === null ? T(failEn, failKo, "p", "my-muted") : items.length ? el("div", { class: "my-pays" }, ...items.map(item)) : T(emptyEn, emptyKo, "p", "my-muted");
	pay.replaceChildren(
		el("div", { class: "my-hello" }, el("p", { class: "my-kicker" }, a.record.season), T("Payments", "정산", "h1", "my-h1")),
		!a.settle ? el("div", { class: "my-box" }, T("Couldn't load your payments. Please refresh.", "정산을 불러오지 못했어요. 새로고침해 주세요.", "p", "my-muted"))
			: cat(
				el("div", { class: "my-box" }, T("To the club", "동아리에 낼 돈", "h2"),
					list(a.settle.club, "Nothing to pay the club right now.", "지금 동아리에 낼 돈은 없어요.", "The club's books can't be read right now.", "동아리 장부를 지금 불러올 수 없어요.")),
				el("div", { class: "my-box" }, T("Paying back the staff", "운영진에게 갚을 돈", "h2"),
					list(a.settle.personal, "Nobody is waiting for money from you.", "갚을 돈이 없어요.", "", "")),
				T("“I've sent it” only lets them know: it shows as paid once they see the money arrive. Until then you can take it back.",
					"'송금했어요'는 알림이에요. 받는 사람이 입금을 확인하면 '납부 완료'로 바뀌고, 그 전에는 취소할 수 있어요.", "p", "my-note")),
	);
	void t.tab;
}
