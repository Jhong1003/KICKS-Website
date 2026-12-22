// The staff page (/staff/): each role's work list, drawn from GET /api/staff/board
// (functions/api/staff.js). Korean only, like the other staff screens. Everything is set as
// text with DOM calls, nothing is parsed as HTML. What a person may change is decided by the
// server on every request; the page only leaves out buttons that would be refused.

import { settleScreen, newSettleView, type Settlement, type SettleView } from "./settle-screen";

type Role = "H" | "V" | "MD" | "TR" | "TD" | "PR" | "CL" | "MM";
type Task = { id: number; role: Role; area: number | null; title: string; due: string; repeat: Repeat | null; status: "open" | "done";
	doneAt: string | null; doneBy: string | null; createdAt: string; createdBy: string; next: number | null; rev: number; decision: number | null; event: number | null };
type Template = { id: number; name: string; items: [Role, string, number][]; rev: number };
type Ev = { id: number; template: number; name: string; on: string };
type Repeat = "week" | "month" | "semester";
type Decision = { id: number; meetingOn: string; topic: string; body: string; role: Role | null; item: number | null; task: number | null; rev: number };
type Item = { id: number; meeting: number | null; poll: number | null; title: string; ask: string | null; talk: string | null; by: string; rev: number; answers: { by: string; body: string }[] };
type Prep = { id: number; meeting: number | null; role: Role; body: string; doneBy: string | null; rev: number };
type Meeting = { id: number; date: string | null; time: string | null; heldOn: string | null; started: boolean; rev: number };
type Poll = { id: number; kind: "choice" | "time"; title: string; options: string[]; closes: string | null; toAgenda: boolean; by: string; closed: boolean; closedOn: string | null; rev: number;
	votes: { by: string; picks: number[]; reason: string | null }[] };
type Settled = { id: number; on: string; body: string; rev: number };
type Note = { id: number; task: number; body: string; by: string; at: string; edited: boolean; rev: number };
type Hand = { what: string; links: string[][]; contacts: string[][]; rev: number };
export type Board = {
	today: string;
	me: { memberId: string; name: string; roles: Role[] };
	roles: { code: Role; name: string; people: { id: string; name: string }[] }[];
	names: Record<string, string | null>;
	areas: { id: number; role: Role; name: string }[];
	tasks: Task[]; notes: Note[];
	handover: Partial<Record<Role, Hand>>;
	clubLinks: { links: string[][]; rev: number };
	decisions: Decision[];
	polls: Poll[];
	meeting: Meeting | null; meetings: { id: number; heldOn: string }[]; agenda: Item[]; prep: Prep[]; settled: Settled[]; templates?: Template[]; events: Ev[];
	trial?: { weeks: { week: string; done: number; onTime: number; selfRoles: number; forOther: number }[]; lateNow: number };
	/** My own 정산 (and, for the president, those of someone who left the staff). */
	settlements?: Settlement[];
};
export type Api = {
	load: () => Promise<void>;
	/** The answer's body when saved (ok "" = no toast), false otherwise. */
	post: (path: string, body: unknown, ok?: string) => Promise<false | Record<string, unknown>>;
	/** A GET under /api/staff/ (the answer's body, or false after saying why). */
	get: (path: string) => Promise<false | Record<string, unknown>>;
	toast: (text: string) => void;
};

const REPEATS: [Repeat | "", string][] = [["", "반복 안 함"], ["week", "매주"], ["month", "매달"], ["semester", "매 학기"]];
const repName = (r: Repeat | null) => REPEATS.find(([k]) => k === r)?.[1] ?? "";
/** The admin screens, under 관리, for whoever may use them (as decided 2026-12-21). The first
 * three open inside this page (`inside`); each still checks the person's rights on its own. */
export const TOOLS: { href: string; name: string; roles: Role[]; inside?: boolean }[] = [
	{ href: "/admin/recruitment/", name: "모집 관리", roles: ["H", "V", "MD", "TR", "TD", "PR", "CL", "MM"], inside: true },
	{ href: "/admin/finance/", name: "회계", roles: ["H", "V", "TR"], inside: true },
	{ href: "/admin/", name: "리그 기록", roles: ["H", "V", "MD", "MM"], inside: true },
	{ href: "/benefits/admin/", name: "혜택 사용 기록", roles: ["H"] },
];

type Kid = Node | string | null | undefined | false;
const kids = (...list: Kid[]) => list.filter((k): k is Node | string => !!k);
type Attrs = Record<string, string | boolean | ((e: Event) => void) | undefined>;
export function el(tag: string, attrs: Attrs = {}, ...kids: Kid[]) {
	const node = document.createElement(tag);
	for (const [k, v] of Object.entries(attrs)) {
		if (v === undefined || v === false) continue;
		if (typeof v === "function") node.addEventListener(k.slice(2), v);
		else node.setAttribute(k, v === true ? "" : v);
	}
	for (const kid of kids) if (kid) node.append(kid);
	return node;
}
export const clientId = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");

const DAYS = "일월화수목금토";
const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
const dayDiff = (a: string, b: string) => Math.round((Date.parse(`${a}T12:00:00Z`) - Date.parse(`${b}T12:00:00Z`)) / 864e5);
/** The Monday of the week `today` is in. */
const monday = (today: string) => { const d = new Date(`${today}T12:00:00Z`); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); };
const chicagoDay = (isoTime: string) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date(isoTime));
function ago(isoTime: string, today: string) {
	const n = dayDiff(today, chicagoDay(isoTime));
	return n <= 0 ? "오늘" : n === 1 ? "어제" : `${n}일 전`;
}
/** Where a list of [name, url] goes: only http(s) addresses are made into links. */
function safeHref(url: string) {
	try { const u = new URL(url); return u.protocol === "https:" || u.protocol === "http:" ? u.href : null; } catch { return null; }
}

/** The page's state between draws. */
export type View = {
	role: Role | null; openTask: number | null; adding: string | null; renaming: number | null;
	editingNote: number | null; confirm: string | null; handEdit: Role | null; linksEdit: boolean;
	justDone: Set<number>; handOpen: Set<Role>; pastOpen: boolean;
	screen: "role" | "meeting" | "all" | "polls" | "settled" | "events" | "settle" | "tool" | ""; tool: string | null; settle: SettleView;
	/** An admin screen is shown only once a board read after it was asked for says the same person may still open it. */
	toolOk: "yes" | "checking" | "failed"; openEv: number | null; openTpl: number | null; evDraft: { tpl: number; id: string; name: string; on: string } | null;
	tplEdit: { id: number | null; rev: number; clientId: string; name: string; rows: [Role, string, string, "before" | "after"][] } | null; setQ: string; setAdding: boolean; setDraft: { id: string; body: string; on: string } | null; openPoll: number | null; makingPoll: boolean; picks: Map<number, number[]>; reasonDraft: Map<number, string>; meetOpen: Set<string>;
	openItem: number | null; addingItem: boolean; itemAsk: boolean; asking: number | null; dateEdit: boolean; prepAdding: Role | null; preOpen: string | null;
	live: boolean; step: number; ended: number | null; talk: Map<number, { text: string; rev: number }>; pending: { item: number; body: string; id: string; role?: Role | null } | null;
};
export const newView = (): View => ({ role: null, openTask: null, adding: null, renaming: null, editingNote: null, confirm: null, handEdit: null, linksEdit: false,
	justDone: new Set(), handOpen: new Set(), pastOpen: false, screen: "", openPoll: null, makingPoll: false, picks: new Map(), reasonDraft: new Map(), meetOpen: new Set(),
	openItem: null, addingItem: false, itemAsk: false, asking: null, dateEdit: false, prepAdding: null, preOpen: null, live: false, step: 1, ended: null, talk: new Map(), pending: null, setQ: "", setAdding: false, setDraft: null, tool: null, toolOk: "checking", openEv: null, openTpl: null, evDraft: null, tplEdit: null, settle: newSettleView() });
/** The 논의 내용 save under way, if any (see saveTalk). */
let talkSaving: Promise<boolean> | null = null;

/** The meeting's summary for the group chat: date line, blank line, one "• 안건: 결정 (역할)" per decision. */
const addDaysTo = (date: string, days: number) => { const d = new Date(`${date}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };

export function meetingSummary(date: string, list: { topic: string; body: string; role: string | null }[], roleName: (r: string) => string) {
	const d = new Date(`${date}T12:00:00Z`);
	return [`[KICKS 운영진 회의] ${d.getUTCMonth() + 1}/${d.getUTCDate()} (${DAYS[d.getUTCDay()]})`, "",
		...(list.length ? list.map((x) => `• ${x.topic}: ${x.body}${x.role ? ` (${roleName(x.role)})` : ""}`) : ["(정한 것 없음)"])].join("\n");
}
/** "1월 14일 (목) 오후 8시" */
export function meetingLabel(date: string | null, time: string | null) {
	if (!date) return "날짜 미정";
	const d = new Date(`${date}T12:00:00Z`);
	let out = `${d.getUTCMonth() + 1}월 ${d.getUTCDate()}일 (${DAYS[d.getUTCDay()]})`;
	if (time) { const h = Number(time.slice(0, 2)), m = Number(time.slice(3)); out += ` ${h < 12 ? "오전" : "오후"} ${h % 12 || 12}${m ? `:${time.slice(3)}` : "시"}`; }
	return out;
}

export function drawStaff(root: { side: HTMLElement; mnav: HTMLElement; main: HTMLElement; tool: HTMLElement }, b: Board, v: View, api: Api, redraw: () => void) {
	const isH = b.me.roles.includes("H");
	const canWork = (role: Role) => isH || b.me.roles.includes(role);
	const roleName = (r: Role) => b.roles.find((x) => x.code === r)?.name ?? r;
	const who = (id: string | null) => (id ? b.names[id] ?? "지난 운영진" : "");
	const open = (r: Role) => b.tasks.filter((t) => t.role === r && t.status === "open");
	const late = (r: Role) => open(r).some((t) => t.due < b.today);
	if (!v.role) v.role = b.me.roles[0];
	// My picks as last saved here, until the board shows the same (a slow refresh never undoes a newer tap).
	for (const [id, picks] of v.picks) {
		const p = b.polls.find((x) => x.id === id);
		const shown = p?.votes.find((x) => x.by === b.me.memberId)?.picks ?? [];
		if (!p || p.closed || JSON.stringify(shown) === JSON.stringify(picks)) v.picks.delete(id);
	}
	// The president opens on 전체; everyone else on their own role.
	if (!v.screen) v.screen = isH && b.trial ? "all" : "role";
	if (v.screen === "all" && !b.trial) { v.screen = "role"; v.role = b.me.roles[0]; } // the role was taken away meanwhile
	const role = v.role;
	const tools = TOOLS.filter((t) => t.roles.some((r) => b.me.roles.includes(r)));
	const go = (r: Role) => () => { v.screen = "role"; v.role = r; v.openTask = v.adding = null; v.renaming = v.editingNote = null; v.confirm = null; v.handEdit = null; v.linksEdit = false; v.justDone = new Set(); redraw(); scrollTo({ top: 0 }); };

	// ---- menu (left on a computer, chips on a phone) ----
	const lateDot = (r: Role) => (late(r) ? el("span", { class: "late-dot", title: "마감 지난 일" }) : null);
	const goAll = () => { v.screen = "all"; v.confirm = null; redraw(); scrollTo({ top: 0 }); };
	root.side.replaceChildren(...kids(
		b.trial ? el("div", { class: "side-all" }, el("button", { type: "button", "aria-current": String(v.screen === "all"), onclick: goAll }, el("span", {}, "전체"))) : null,
		el("p", { class: "side-label" }, "역할"),
		...b.roles.map((r) => el("button", { type: "button", "aria-current": String(v.screen === "role" && r.code === role), onclick: go(r.code) },
			el("span", {}, r.name, lateDot(r.code)), el("span", { class: "cnt" }, String(open(r.code).length)))),
		el("div", { class: "side-more" }, el("button", { type: "button", "aria-current": String(v.screen === "meeting"), onclick: goMeeting }, el("span", {}, "회의")),
			el("button", { type: "button", "aria-current": String(v.screen === "polls"), onclick: goPolls }, el("span", {}, "투표", pollDot()), el("span", { class: "cnt" }, String(openPolls().length))),
			isH ? el("button", { type: "button", "aria-current": String(v.screen === "events"), onclick: goEvents }, el("span", {}, "행사")) : null,
			el("button", { type: "button", "aria-current": String(v.screen === "settled"), onclick: goSettled }, el("span", {}, "확정 사항")),
			el("button", { type: "button", "aria-current": String(v.screen === "settle"), onclick: goSettle }, el("span", {}, "정산", settleDot()))),
		tools.length ? el("div", { class: "side-tools" }, el("p", { class: "side-label" }, "관리"), ...tools.map(toolLink)) : null,
	));
	root.mnav.replaceChildren(...kids(
		el("div", { class: "mnav-main" }, ...kids(b.trial ? el("button", { type: "button", class: "chip", "aria-pressed": String(v.screen === "all"), onclick: goAll }, "전체") : null), ...b.roles.map((r) => el("button", { type: "button", class: `chip${b.me.roles.includes(r.code) ? " chip--me" : ""}`, "aria-pressed": String(v.screen === "role" && r.code === role), onclick: go(r.code) },
			r.name, lateDot(r.code), " ", el("span", { class: "cnt" }, String(open(r.code).length)))),
			el("button", { type: "button", class: "chip", "aria-pressed": String(v.screen === "meeting"), onclick: goMeeting }, "회의"),
			el("button", { type: "button", class: "chip", "aria-pressed": String(v.screen === "polls"), onclick: goPolls }, "투표", pollDot(), " ", el("span", { class: "cnt" }, String(openPolls().length))),
			isH ? el("button", { type: "button", class: "chip", "aria-pressed": String(v.screen === "events"), onclick: goEvents }, "행사") : null,
			el("button", { type: "button", class: "chip", "aria-pressed": String(v.screen === "settled"), onclick: goSettled }, "확정 사항"),
			el("button", { type: "button", class: "chip", "aria-pressed": String(v.screen === "settle"), onclick: goSettle }, "정산", settleDot())),
		tools.length ? el("div", { class: "mnav-more" }, el("span", { class: "mnav-label" }, "관리"), ...tools.map(toolLink)) : null,
	));

	// ---- an admin screen, inside this page ----
	// Each one's frame is made once and kept (hidden while another screen shows), so nothing
	// typed in it is lost by a redraw or by looking at something else meanwhile.
	const allowed = tools.filter((t) => t.inside);
	// Another person signed in on this browser: nothing the last one had open stays.
	if (root.tool.dataset.member !== b.me.memberId) { root.tool.querySelectorAll("iframe").forEach((f) => f.remove()); root.tool.dataset.member = b.me.memberId; }
	for (const f of [...root.tool.querySelectorAll<HTMLIFrameElement>("iframe")]) if (!allowed.some((t) => t.href === f.dataset.href)) f.remove();
	const shown = v.screen === "tool" ? allowed.find((t) => t.href === v.tool) : undefined;
	if (v.screen === "tool" && !shown) { v.screen = ""; v.tool = null; } // the right was taken away meanwhile
	root.main.hidden = !!shown;
	root.tool.hidden = !shown;
	document.body.classList.toggle("tool-full", shown?.href === "/admin/");
	if (shown) {
		let frame = root.tool.querySelector<HTMLIFrameElement>(`iframe[data-href="${shown.href}"]`);
		if (!frame && v.toolOk === "yes") {
			frame = el("iframe", { src: shown.href, title: shown.name, "data-href": shown.href, class: "tool-frame" }) as HTMLIFrameElement;
			root.tool.append(frame);
		}
		// Until the sign-in and the right are checked again, no kept screen shows (a redraw meanwhile included).
		const ok = v.toolOk === "yes";
		for (const f of root.tool.querySelectorAll<HTMLIFrameElement>("iframe")) f.hidden = !ok || f !== frame;
		const wait = root.tool.querySelector<HTMLElement>(".tool-wait")!;
		wait.hidden = ok;
		wait.textContent = v.toolOk === "failed" ? "연결이 불안정해서 열지 못했어요. 메뉴에서 다시 눌러 주세요." : "확인하는 중…";
		root.tool.querySelector(".tool-back b")!.textContent = shown.name;
		root.mnav.querySelector('[aria-pressed="true"]')?.scrollIntoView({ inline: "center", block: "nearest" });
		return;
	}
	if (!v.screen) v.screen = isH && b.trial ? "all" : "role";

	if (v.screen === "events" && !isH) v.screen = "role";
	if (v.screen === "settle") {
		root.main.replaceChildren(...settleScreen({ el, api, list: b.settlements ?? [], today: b.today, me: b.me.memberId, v: v.settle, clientId, redraw, who,
			confirm: () => v.confirm, arm: (k) => { v.confirm = k; redraw(); } }));
		root.mnav.querySelector('[aria-pressed="true"]')?.scrollIntoView({ inline: "center", block: "nearest" });
		return;
	}
	if (v.screen === "meeting" || v.screen === "all" || v.screen === "polls" || v.screen === "settled" || v.screen === "events") {
		root.main.replaceChildren(...(v.screen === "all" ? overview() : v.screen === "polls" ? pollsScreen() : v.screen === "settled" ? settledScreen() : v.screen === "events" ? eventsScreen() : meeting()));
		root.mnav.querySelector('[aria-pressed="true"]')?.scrollIntoView({ inline: "center", block: "nearest" });
		return;
	}

	// ---- one role ----
	const edit = canWork(role);
	const people = b.roles.find((r) => r.code === role)?.people ?? [];
	root.main.replaceChildren(...kids(
		el("h1", {}, roleName(role)),
		el("p", { class: "sub" }, `할 일 ${open(role).length}`, people.length ? ` · ${people.map((p) => p.name).join(", ")}` : ""),
		clubRow(), handover(role), preBlock(role), areas(role, edit),
		...(b.me.roles.includes(role) ? myAgenda() : []),
	));
	root.mnav.querySelector('[aria-pressed="true"]')?.scrollIntoView({ inline: "center", block: "nearest" });

	function openPolls() { return b.polls.filter((p) => !p.closed); }
	/** A dot on 투표 while an open poll waits for my vote. */
	function pollDot() { return openPolls().some((p) => !p.votes.some((x) => x.by === b.me.memberId)) ? el("span", { class: "late-dot todo-dot", title: "아직 안 한 투표" }) : null; }
	function goPolls() { v.screen = "polls"; v.confirm = null; redraw(); scrollTo({ top: 0 }); }
	function goSettled() { v.screen = "settled"; v.confirm = null; redraw(); scrollTo({ top: 0 }); }
	function goSettle() { v.screen = "settle"; v.confirm = null; redraw(); scrollTo({ top: 0 }); }
	/** A dot on 정산 while someone's 송금했어요 waits for my answer. */
	function settleDot() { return (b.settlements ?? []).some((x) => x.shares.some((h) => h.report)) ? el("span", { class: "late-dot todo-dot", title: "송금 신고" }) : null; }
	function goEvents() { v.screen = "events"; v.confirm = null; redraw(); scrollTo({ top: 0 }); }
	/** A 관리 entry: the inside ones open here (a new tab still opens the page itself). */
	function toolLink(t: (typeof TOOLS)[number]) {
		if (!t.inside) return el("a", { href: t.href }, t.name);
		const on = v.screen === "tool" && v.tool === t.href;
		return el("a", { href: t.href, "aria-current": String(on), onclick: (e: Event) => {
			const m = e as MouseEvent;
			if (m.metaKey || m.ctrlKey || m.shiftKey || m.button) return;
			// Shown only after the board is read again: the sign-in and the right are checked first.
			e.preventDefault(); v.screen = "tool"; v.tool = t.href; v.confirm = null; v.toolOk = "checking"; redraw(); void api.load(); scrollTo({ top: 0 });
		} }, t.name);
	}

	// ---- 행사 (the president): events made from templates, and the templates ----
	function whenLabel(n: number) { return n > 0 ? `${n}일 전` : n < 0 ? `${-n}일 후` : "당일"; }
	function eventsScreen(): Node[] {
		const evs = b.events, up = evs.filter((e) => e.on >= b.today), past = evs.filter((e) => e.on < b.today).reverse();
		const evRow = (e: Ev) => {
			const ts = b.tasks.filter((t) => t.event === e.id).sort((x, y) => x.due.localeCompare(y.due) || x.id - y.id);
			const done = ts.filter((t) => t.status === "done").length, opened = v.openEv === e.id;
			return el("li", { class: `ev${opened ? " ev--open" : ""}` },
				el("button", { type: "button", class: "m-row", "aria-expanded": String(opened), onclick: () => { v.openEv = opened ? null : e.id; redraw(); } },
					el("span", { class: "m-title" }, e.name, el("span", { class: "m-by" }, `${meetingLabel(e.on, null)} · ${(b.templates ?? []).find((x) => x.id === e.template)?.name ?? "지운 템플릿"}`)),
					el("span", { class: "m-side" }, `할 일 ${done}/${ts.length}`)),
				opened ? el("ul", { class: "ev-tasks" }, ...ts.map((t) => el("li", { class: t.status === "done" ? "done" : t.due < b.today ? "late" : "" },
					el("span", { class: "ev-d" }, md(t.due)),
					el("button", { type: "button", class: "m-link ev-role", onclick: () => openTaskOf(t.id) }, roleName(t.role)),
					el("span", { class: "ev-t" }, t.status === "done" ? "✓ " : "", t.title)))) : null);
		};
		const tplRow = (tp: Template) => {
			const opened = v.openTpl === tp.id, roles = [...new Set(tp.items.map(([r]) => roleName(r)))];
			let body: Node | null = null;
			if (opened && v.tplEdit?.id === tp.id) body = tplForm();
			else if (opened) {
				const d = v.evDraft?.tpl === tp.id ? v.evDraft : (v.evDraft = { tpl: tp.id, id: clientId(), name: tp.name, on: "" });
				const name = el("input", { value: d.name, maxlength: "30", autocomplete: "off", "aria-label": "행사 이름" }) as HTMLInputElement;
				const on = el("input", { type: "date", value: d.on, min: b.today, class: "due-pick", "aria-label": "행사 날짜" }) as HTMLInputElement;
				const keep = () => { if (name.value !== d.name || on.value !== d.on) { d.name = name.value; d.on = on.value; d.id = clientId(); } };
				name.addEventListener("input", keep); on.addEventListener("input", keep);
				const make = el("form", { class: "ev-make" }, el("p", { class: "label" }, "이 템플릿으로 행사 만들기"),
					el("div", { class: "ev-make-row" }, name, on, el("button", { class: "btn" }, "할 일 만들기")),
					el("p", { class: "hint" }, `할 일 ${tp.items.length}개가 ${roles.length}개 역할 탭에 바로 생겨요. 이미 지난 마감은 오늘로 잡아요.`));
				make.addEventListener("submit", async (e) => {
					e.preventDefault();
					if (!d.name.trim()) { api.toast("행사 이름을 적어 주세요"); return; }
					if (!d.on) { api.toast("날짜를 골라 주세요"); return; }
					const sent = d.id;
					const r = await api.post("event/add", { clientId: d.id, template: tp.id, rev: tp.rev, name: d.name, on: d.on }, "");
					if (r) {
						api.toast(`할 일 ${r.tasks}개를 만들었어요`);
						if (v.evDraft?.id === sent) { v.evDraft = null; v.openTpl = null; v.openEv = r.id as number; }
						await api.load();
					}
				});
				const armed = v.confirm === `tpl:${tp.id}`;
				body = el("div", { class: "tpl-body" },
					el("ul", { class: "tpl-items" }, ...[...tp.items].sort((x, y) => y[2] - x[2]).map(([r, t, n]) => el("li", {}, el("span", { class: "ev-d" }, whenLabel(n)), el("span", { class: "ev-role-s" }, roleName(r)), el("span", { class: "ev-t" }, t)))),
					make,
					el("p", { class: "m-links" },
						el("button", { type: "button", class: "m-link", onclick: () => { v.tplEdit = { id: tp.id, rev: tp.rev, clientId: "", name: tp.name, rows: tp.items.map(([r, t, n]) => [r, t, String(Math.abs(n)), n < 0 ? "after" : "before"]) }; redraw(); } }, "템플릿 고치기"),
						el("button", { type: "button", class: `memo-act${armed ? " armed" : ""}`, onclick: async () => {
							if (!armed) { v.confirm = `tpl:${tp.id}`; redraw(); return; }
							v.confirm = null;
							if (await api.post("template/delete", { template: tp.id, rev: tp.rev }, "템플릿을 지웠어요")) { v.openTpl = null; await api.load(); }
						} }, armed ? "한 번 더 누르면 삭제 (만든 행사는 남아요)" : "템플릿 지우기")));
			}
			return el("li", { class: `ev${opened ? " ev--open" : ""}` },
				el("button", { type: "button", class: "m-row", "aria-expanded": String(opened), onclick: () => { v.openTpl = opened ? null : tp.id; v.tplEdit = null; v.confirm = null; redraw(); } },
					el("span", { class: "m-title" }, tp.name, el("span", { class: "m-by" }, `할 일 ${tp.items.length}개 · ${roles.join(", ")}`))),
				body);
		};
		const past$ = past.length ? (() => {
			const f = el("details", { class: "fold past-done" }, el("summary", {}, `지난 행사 ${past.length}`), el("ul", { class: "m-list" }, ...past.map(evRow)));
			return f;
		})() : null;
		return [...kids(el("h1", {}, "행사"), el("p", { class: "sub" }, "템플릿을 고르고 날짜만 정하면 역할마다 할 일이 생겨요"),
			el("h2", { class: "all-h" }, `다가오는 행사 ${up.length}`),
			up.length ? el("ul", { class: "m-list" }, ...up.map(evRow)) : el("p", { class: "quiet-empty" }, "아직 만든 행사가 없어요"),
			past$,
			el("h2", { class: "all-h" }, `템플릿 ${(b.templates ?? []).length}`),
			el("ul", { class: "m-list" }, ...(b.templates ?? []).map(tplRow), ...(v.tplEdit && v.tplEdit.id === null ? [el("li", { class: "ev ev--open" }, tplForm())] : [])),
			!v.tplEdit ? el("p", {}, el("button", { type: "button", class: "quiet-link", onclick: () => { v.tplEdit = { id: null, rev: 0, clientId: clientId(), name: "", rows: [["H", "", "7", "before"]] }; v.openTpl = null; redraw(); } }, "+ 새 템플릿")) : null) as Node[]];
	}

	/** The template editor: name, then rows of role · task · days · before/after. Kept in the view while open. */
	function tplForm() {
		const e = v.tplEdit!;
		const touched = () => { if (e.id === null) e.clientId = clientId(); };
		const name = el("input", { class: "pn-title", value: e.name, placeholder: "템플릿 이름 (예: 개강 행사)", maxlength: "30", autocomplete: "off", "aria-label": "템플릿 이름" }) as HTMLInputElement;
		name.addEventListener("input", () => { e.name = name.value; touched(); });
		const rows = e.rows.map((row, i) => {
			const role = el("select", { "aria-label": "역할" }, ...b.roles.map((r) => el("option", { value: r.code, ...(r.code === row[0] ? { selected: "" } : {}) }, r.name))) as HTMLSelectElement;
			const title = el("input", { value: row[1], placeholder: "할 일", maxlength: "80", autocomplete: "off", "aria-label": "할 일" }) as HTMLInputElement;
			const days = el("input", { type: "number", min: "0", max: row[3] === "after" ? "60" : "180", value: row[2], class: "tpl-n", "aria-label": "며칠" }) as HTMLInputElement;
			const side = el("select", { "aria-label": "전 또는 후" }, el("option", { value: "before", ...(row[3] === "before" ? { selected: "" } : {}) }, "일 전"), el("option", { value: "after", ...(row[3] === "after" ? { selected: "" } : {}) }, "일 후")) as HTMLSelectElement;
			role.addEventListener("change", () => { row[0] = role.value as Role; touched(); });
			title.addEventListener("input", () => { row[1] = title.value; touched(); });
			days.addEventListener("input", () => { row[2] = days.value; touched(); });
			side.addEventListener("change", () => { row[3] = side.value as "before" | "after"; days.max = row[3] === "after" ? "60" : "180"; touched(); });
			return el("div", { class: "opt-row tpl-row" }, role, title, el("span", { class: "tpl-when" }, days, side),
				el("button", { type: "button", class: "opt-x", "aria-label": "이 줄 지우기", onclick: () => { e.rows.splice(i, 1); touched(); redraw(); } }, "×"));
		});
		const f = el("form", { class: "ho-edit tpl-edit" }, name, el("p", { class: "label" }, "할 일 · 마감은 행사 날짜 기준 (전 180일, 후 60일까지)"),
			el("div", { class: "opt-rows" }, ...rows, e.rows.length < 20 ? el("button", { type: "button", class: "opt-add", onclick: () => { e.rows.push(["H", "", "7", "before"]); touched(); redraw(); } }, "+ 할 일 추가") : null),
			el("div", { class: "pn-actions" }, el("button", { class: "btn" }, "저장"), el("button", { type: "button", class: "btn btn--ghost", onclick: () => { v.tplEdit = null; redraw(); } }, "취소")));
		f.addEventListener("submit", async (ev) => {
			ev.preventDefault();
			const items = e.rows.filter((r) => r[1].trim()).map(([r, t, n, w]) => [r, t.trim(), (w === "after" ? -1 : 1) * Math.max(0, Math.min(w === "after" ? 60 : 180, parseInt(n, 10) || 0))]);
			if (!e.name.trim()) { api.toast("템플릿 이름을 적어 주세요"); return; }
			if (!items.length) { api.toast("할 일을 하나 이상 적어 주세요"); return; }
			const body = e.id === null ? { template: null, clientId: e.clientId, name: e.name, items } : { template: e.id, rev: e.rev, name: e.name, items };
			const r = await api.post("template/save", body, "템플릿을 저장했어요");
			if (r) { v.tplEdit = null; v.openTpl = r.id as number; await api.load(); }
		});
		return f;
	}

	// ---- 확정 사항: meeting decisions, closed polls and what the president wrote in, newest first ----
	type Row = { date: string; src: string; text: string; role: Role | null; votes?: number; poll?: number; settled?: Settled };
	function settledRows(): Row[] {
		const rows: Row[] = [
			...b.decisions.map((d) => ({ date: d.meetingOn, src: "회의", text: d.body, role: d.role })),
			...b.polls.filter((p) => p.closed && p.closedOn && p.votes.length).map((p) => ({ date: p.closedOn as string, src: "투표", text: `${p.title} → ${decided(p)}`, role: null, votes: p.votes.length, poll: p.id })),
			...b.settled.map((x) => ({ date: x.on, src: "직접 적음", text: x.body, role: null, settled: x })),
		];
		return rows.sort((x, y) => y.date.localeCompare(x.date));
	}
	function settledScreen(): Node[] {
		const rows = settledRows(), months = [...new Set(rows.map((x) => x.date.slice(0, 7)))];
		const q = el("input", { type: "search", value: v.setQ, placeholder: "찾기 (예: 회비, 회식)", "aria-label": "확정 사항 찾기", autocomplete: "off" }) as HTMLInputElement;
		const none = el("p", { class: "hint", hidden: "" }, "찾는 내용이 없어요");
		const list = el("div", { class: "set-list" }, ...months.map((m) => el("section", { class: "set-month" },
			el("p", { class: "grp" }, `${m.slice(0, 4)}년 ${+m.slice(5)}월`),
			el("ul", { class: "set-rows" }, ...rows.filter((x) => x.date.startsWith(m)).map((x) => {
				const armed = x.settled && v.confirm === `set:${x.settled.id}`;
				const li = el("li", {}, el("span", { class: "set-d" }, md(x.date)), el("span", { class: "set-main" },
					el("span", { class: "set-t" }, x.text),
					el("span", { class: "set-s" }, [x.src, x.role ? roleName(x.role) : "", x.votes ? `${x.votes}명 투표` : ""].filter(Boolean).join(" · "),
						x.poll ? el("button", { type: "button", class: "m-link", onclick: () => { v.screen = "polls"; v.openPoll = x.poll as number; redraw(); document.getElementById(`poll-${x.poll}`)?.scrollIntoView({ block: "center" }); } }, " · 투표 보기 ›") : null,
						x.settled && isH ? el("button", { type: "button", class: `memo-act${armed ? " armed" : ""}`, onclick: async () => {
							if (!armed) { v.confirm = `set:${x.settled!.id}`; redraw(); return; }
							v.confirm = null;
							if (await api.post("settled/delete", { settled: x.settled!.id, rev: x.settled!.rev }, "지웠어요")) await api.load();
						} }, armed ? "한 번 더 누르면 삭제" : "삭제") : null)));
				li.dataset.q = [x.text, x.role ? roleName(x.role) : "", x.src].join(" ").toLowerCase();
				return li;
			})))));
		const filter = () => {
			const t = v.setQ.trim().toLowerCase();
			let any = false;
			for (const sec of list.querySelectorAll<HTMLElement>(".set-month")) {
				let shown = false;
				for (const li of sec.querySelectorAll<HTMLElement>("li")) { li.hidden = !!t && !(li.dataset.q ?? "").includes(t); shown ||= !li.hidden; }
				sec.hidden = !shown; any ||= shown;
			}
			none.hidden = any || !rows.length;
		};
		q.addEventListener("input", () => { v.setQ = q.value; filter(); });
		let form: HTMLElement | null = null;
		if (isH && v.setAdding) {
			// What is typed lives in the view, so a redraw keeps it (and the same request id).
			const d = (v.setDraft ??= { id: clientId(), body: "", on: b.today });
			const body = el("input", { value: d.body, placeholder: "회의 밖에서 정한 것 (예: 단톡에서 정함)", maxlength: "80", autocomplete: "off", enterkeyhint: "done", "aria-label": "정한 것" }) as HTMLInputElement;
			const on = el("input", { type: "date", value: d.on, max: b.today, class: "due-pick", "aria-label": "정한 날" }) as HTMLInputElement;
			const keep = () => { if (body.value !== d.body || on.value !== d.on) { d.body = body.value; d.on = on.value; d.id = clientId(); } };
			body.addEventListener("input", keep); on.addEventListener("input", keep);
			form = el("form", { class: "inline-add set-add" }, body, on, el("button", {}, "추가"), el("button", { type: "button", class: "x", onclick: () => { v.setAdding = false; v.setDraft = null; redraw(); } }, "닫기"));
			form.addEventListener("submit", async (e) => {
				e.preventDefault();
				if (!body.value.trim() || !on.value) return;
				const sent = d.id;
				if (await api.post("settled/add", { clientId: d.id, on: d.on, body: d.body }, "확정 사항에 넣었어요")) {
					// Changed while it was saving: keep the newer text open.
					if (v.setDraft?.id === sent) { v.setDraft = null; v.setAdding = false; }
					await api.load();
				}
			});
		}
		filter();
		return [el("h1", {}, "확정 사항"), el("p", { class: "sub" }, `회의·투표·직접 적은 것 ${rows.length}개`),
			el("div", { class: "set-tools" }, q, isH && !v.setAdding ? el("button", { type: "button", class: "m-link", onclick: () => { v.setAdding = true; redraw(); (document.querySelector(".set-add input") as HTMLInputElement | null)?.focus(); } }, "+ 직접 적기") : null),
			...(form ? [form] : []), rows.length ? list : el("p", { class: "quiet-empty" }, "아직 정한 것이 없어요"), none];
	}

	// ---- 투표: any staff member makes one; everyone sees who picked what ----
	function pollsScreen(): Node[] {
		const open = openPolls(), done = b.polls.filter((p) => p.closed);
		const out: Node[] = [el("h1", {}, "투표"), el("p", { class: "sub" }, `진행 중 ${open.length} · 마감 ${done.length}`)];
		out.push(v.makingPoll ? pollForm() : el("p", { class: "poll-make" }, el("button", { type: "button", class: "btn", onclick: () => { v.makingPoll = true; redraw(); (document.querySelector(".pn-title") as HTMLInputElement | null)?.focus(); } }, "+ 새 투표")));
		const list = (title: string, ps: Poll[], empty: string) => [el("h2", { class: "all-h" }, title, " ", el("span", { class: "cnt" }, String(ps.length))),
			ps.length ? el("ul", { class: "polls" }, ...ps.map(pollItem)) : el("p", { class: "quiet-empty" }, empty)];
		out.push(...list("진행 중", open, "진행 중인 투표가 없어요"));
		if (done.length) out.push(...list("마감", done, ""));
		return out;
	}

	function optLabel(p: Poll, i: number) {
		const o = p.options[i];
		if (p.kind !== "time") return o;
		const d = new Date(`${o.slice(0, 10)}T12:00:00Z`);
		return `${d.getUTCMonth() + 1}/${d.getUTCDate()} (${DAYS[d.getUTCDay()]}) ${o.slice(11)}`;
	}
	function closesLabel(p: Poll) {
		if (!p.closes) return "";
		const d = new Date(`${p.closes.slice(0, 10)}T12:00:00Z`);
		return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${p.closes.slice(11)} 마감`;
	}
	/** What a closed poll decided: the most-picked option(s), a tie shown together. */
	function decided(p: Poll) {
		const n = p.options.map((_, i) => p.votes.filter((x) => x.picks.includes(i)).length), top = Math.max(0, ...n);
		return top ? p.options.map((_, i) => i).filter((i) => n[i] === top).map((i) => optLabel(p, i)).join(" / ") : "투표 없음";
	}

	function pollItem(p: Poll) {
		const me = b.me.memberId, mine = p.votes.find((x) => x.by === me), isOpen = v.openPoll === p.id;
		const side = p.closed ? el("span", { class: "poll-side" }, "결과") : mine ? el("span", { class: "poll-side" }, "✓ 투표함") : el("span", { class: "poll-side poll-side--todo" }, "투표하기");
		const meta = [p.kind === "time" ? "시간 잡기" : "선택지 고르기", who(p.by), `${p.votes.length}명 투표`, p.closed ? `결정: ${decided(p)}` : closesLabel(p), p.toAgenda ? "회의 안건" : ""].filter(Boolean).join(" · ");
		return el("li", { id: `poll-${p.id}`, class: isOpen ? "poll--open" : "" },
			el("button", { type: "button", class: "poll-row", "aria-expanded": String(isOpen), onclick: () => { v.openPoll = isOpen ? null : p.id; v.confirm = null; redraw(); } },
				el("span", { class: "all-t" }, el("span", { class: "poll-t" }, p.title), el("span", { class: "all-s" }, meta)), side),
			isOpen ? pollBody(p) : null);
	}

	function pollBody(p: Poll) {
		const me = b.me.memberId, saved = p.votes.find((x) => x.by === me);
		const local = v.picks.get(p.id);
		const mine = local ? (local.length ? { by: me, picks: local, reason: saved?.reason ?? null } : undefined) : saved;
		const counts = p.options.map((_, i) => p.votes.filter((x) => x.picks.includes(i)).length), top = Math.max(0, ...counts);
		const staff = [...new Map(b.roles.flatMap((r) => r.people).map((x) => [x.id, x.name])).entries()];
		const notYet = staff.filter(([id]) => !p.votes.some((x) => x.by === id)).map(([, name]) => name);
		const vote = async (i: number) => {
			const had = mine?.picks ?? [];
			const picks = p.kind === "choice" ? (had.includes(i) ? [] : [i]) : had.includes(i) ? had.filter((x) => x !== i) : [...had, i];
			picks.sort((x, y) => x - y);
			const word = picks.length ? (p.kind === "choice" ? `'${optLabel(p, i)}'에 투표했어요` : "저장했어요") : "투표를 취소했어요";
			if (await api.post("poll/vote", { poll: p.id, picks }, word)) {
				v.picks.set(p.id, picks);
				redraw();
				await api.load();
			}
		};
		const opts = p.options.map((_, i) => {
			const picked = !!mine?.picks.includes(i), pct = p.votes.length ? Math.round((counts[i] / p.votes.length) * 100) : 0;
			const names = p.votes.filter((x) => x.picks.includes(i)).map((x) => who(x.by));
			return el("div", { class: "opt-wrap" },
				el("button", { type: "button", class: `opt${picked ? " opt--mine" : ""}${top > 0 && counts[i] === top && (p.closed || p.kind === "time") ? " opt--best" : ""}`,
					disabled: p.closed, "aria-pressed": String(picked), style: `--pct:${pct}%`, onclick: () => vote(i) },
					el("span", {}, picked ? "✓ " : "", optLabel(p, i)), el("b", {}, p.kind === "time" ? `${counts[i]}명 가능` : `${counts[i]}표`)),
				names.length ? el("p", { class: "poll-who" }, names.join(", ")) : null);
		});
		let reasonForm: HTMLElement | null = null;
		if (mine && !p.closed) {
			const input = el("input", { value: v.reasonDraft.get(p.id) ?? mine.reason ?? "", placeholder: p.kind === "time" ? "한 줄 메모 (선택, 예: 금요일은 늦게 끝나요)" : "고른 이유 한 줄 (선택)", maxlength: "80", autocomplete: "off", "aria-label": "이유 한 줄" }) as HTMLInputElement;
			reasonForm = el("form", { class: "memo-add" }, input, el("button", {}, "남기기"));
			input.addEventListener("input", () => v.reasonDraft.set(p.id, input.value)); // kept if the list is redrawn meanwhile
			reasonForm.addEventListener("submit", async (e) => {
				e.preventDefault();
				if (await api.post("poll/reason", { poll: p.id, reason: input.value.trim() }, input.value.trim() ? "이유를 남겼어요" : "이유를 지웠어요")) {
					v.reasonDraft.delete(p.id);
					await api.load();
				}
			});
		}
		const reasons = p.votes.filter((x) => x.reason);
		const canClose = !p.closed && (p.by === me || isH);
		const armed = v.confirm === `poll:${p.id}`;
		return el("div", { class: "poll-body" },
			p.closed ? el("p", { class: "decided" }, el("b", {}, `결정됨: ${decided(p)}`)) : el("p", { class: "hint" }, p.kind === "time" ? "되는 시간을 모두 눌러 주세요. 다시 누르면 빠져요" : "하나를 누르면 투표돼요. 다시 누르면 취소돼요"),
			el("div", { class: "poll" }, ...opts),
			reasonForm,
			reasons.length ? el("ul", { class: "reasons" }, ...reasons.map((x) => el("li", {}, el("b", {}, who(x.by)), x.reason ?? ""))) : null,
			el("div", { class: "poll-foot" },
				el("span", {}, `${p.votes.length}/${staff.length}명 투표`, notYet.length && !p.closed ? ` · 아직: ${notYet.join(", ")}` : ""),
				canClose ? el("button", { type: "button", class: `memo-act${armed ? " armed" : ""}`, onclick: async () => {
					if (!armed) { v.confirm = `poll:${p.id}`; redraw(); return; }
					v.confirm = null;
					if (await api.post("poll/close", { poll: p.id, rev: p.rev }, "투표를 마감했어요")) await api.load();
				} }, armed ? "한 번 더 누르면 마감" : "지금 마감하기") : null));
	}

	function pollForm() {
		let kind: "choice" | "time" = "choice";
		let id = clientId();
		const title = el("input", { class: "pn-title", placeholder: "무엇을 정할까요? (예: 개강 회식 장소)", maxlength: "60", autocomplete: "off", "aria-label": "무엇을 정할까요" }) as HTMLInputElement;
		const kinds = el("div", { class: "role-pick" });
		const hint = el("p", { class: "hint" });
		const box = el("div", { class: "opt-rows" });
		const addBtn = el("button", { type: "button", class: "opt-add" }) as HTMLButtonElement;
		const row = () => {
			const x = el("button", { type: "button", class: "opt-x", "aria-label": "이 줄 지우기", onclick: () => { r.remove(); addBtn.hidden = false; } }, "×");
			const n = box.children.length + 1;
			const r = kind === "time"
				? el("div", { class: "opt-row" }, el("input", { type: "date", min: b.today, "aria-label": `날짜 ${n}` }), el("input", { type: "time", step: "1800", "aria-label": `시간 ${n}` }), x)
				: el("div", { class: "opt-row" }, el("input", { placeholder: `선택지 ${n}`, maxlength: "40", autocomplete: "off", "aria-label": `선택지 ${n}` }), x);
			box.append(r);
			addBtn.hidden = box.children.length >= 12;
		};
		const paint = () => {
			kinds.replaceChildren(...(["choice", "time"] as const).map((k) => el("button", { type: "button", class: "chip", "aria-pressed": String(kind === k), onclick: () => { if (kind !== k) { kind = k; box.replaceChildren(); row(); row(); paint(); } } }, k === "time" ? "시간 잡기" : "선택지 고르기")));
			hint.textContent = kind === "time" ? "후보 날짜·시간을 넣으면, 다들 되는 시간을 모두 골라요" : "한 사람이 하나씩 골라요";
			addBtn.textContent = kind === "time" ? "+ 시간 추가" : "+ 선택지 추가";
		};
		addBtn.addEventListener("click", row);
		row(); row(); paint();
		const closeD = el("input", { type: "date", min: b.today, "aria-label": "마감 날짜" }) as HTMLInputElement;
		const closeT = el("input", { type: "time", step: "1800", "aria-label": "마감 시간" }) as HTMLInputElement;
		const agenda = el("input", { type: "checkbox", checked: true }) as HTMLInputElement;
		const f = el("form", { class: "poll-new" }, title, kinds, hint, box, addBtn,
			el("label", { class: "pn-close" }, "마감 (안 정해도 돼요) ", closeD, closeT),
			el("label", { class: "pn-check" }, agenda, " 다음 회의 안건으로도 올리기"),
			el("div", { class: "pn-actions" }, el("button", { class: "btn" }, "만들기"), el("button", { type: "button", class: "btn btn--ghost", onclick: () => { v.makingPoll = false; redraw(); } }, "취소")));
		f.addEventListener("submit", async (e) => {
			e.preventDefault();
			if (!title.value.trim()) { api.toast("무엇을 정할지 적어 주세요"); return; }
			const options = [...box.querySelectorAll(".opt-row")].map((r) => {
				const ins = [...r.querySelectorAll("input")] as HTMLInputElement[];
				return kind === "time" ? (ins[0].value && ins[1].value ? `${ins[0].value} ${ins[1].value.slice(0, 5)}` : "") : ins[0].value.trim();
			}).filter(Boolean);
			if (new Set(options).size < 2) { api.toast(kind === "time" ? "날짜와 시간을 2개 이상 넣어 주세요" : "선택지를 2개 이상 적어 주세요"); return; }
			if (closeT.value && !closeD.value) { api.toast("마감 날짜도 골라 주세요"); return; }
			const closes = closeD.value ? `${closeD.value} ${(closeT.value || "23:59").slice(0, 5)}` : null;
			const toAgenda = agenda.checked;
			if (await api.post("poll/add", { clientId: id, kind, title: title.value, options, closes, toAgenda }, toAgenda ? "투표를 만들고 다음 회의 안건에도 올렸어요" : "투표를 만들었어요")) {
				// Saved: the form goes before anything else, so the same poll can't go in twice
				// under a new id if the refresh below fails.
				f.remove();
				id = clientId();
				v.makingPoll = false;
				redraw();
				await api.load();
			}
		});
		return f;
	}

	function goMeeting() { v.screen = "meeting"; v.confirm = null; redraw(); scrollTo({ top: 0 }); }
	function openTaskOf(id: number) {
		const t = b.tasks.find((x) => x.id === id);
		if (!t) return;
		v.screen = "role"; v.role = t.role; v.openTask = id; v.adding = null; v.confirm = null;
		redraw();
		document.getElementById(`task-${id}`)?.scrollIntoView({ block: "center" });
	}

	// ---- 전체 (the president): what is late, what is due this week, and the trial's numbers ----
	function overview(): Node[] {
		const openAll = b.tasks.filter((t) => t.status === "open");
		const sunday = addDaysTo(b.today, (7 - new Date(`${b.today}T12:00:00Z`).getUTCDay()) % 7);
		const lateList = openAll.filter((t) => t.due < b.today).sort((x, y) => x.due.localeCompare(y.due));
		const week = openAll.filter((t) => t.due >= b.today && t.due <= sunday).sort((x, y) => x.due.localeCompare(y.due));
		const row = (t: Task) => {
			const note = b.notes.find((n) => n.task === t.id);
			return el("li", {}, el("button", { type: "button", class: "all-row", onclick: () => openTaskOf(t.id) },
				el("span", { class: "all-role" }, roleName(t.role)),
				el("span", { class: "all-t" }, el("span", {}, t.title), note ? el("span", { class: "all-s" }, `${note.body} · ${who(note.by)}`) : null),
				dueBadge(t)));
		};
		const block = (title: string, list: Task[], empty: string) => [
			el("h2", { class: "all-h" }, title, " ", el("span", { class: "cnt" }, String(list.length))),
			list.length ? el("ul", { class: "all-rows" }, ...list.map(row)) : el("p", { class: "quiet-empty" }, empty)];
		const tr = b.trial ?? { weeks: [], lateNow: 0 };
		const wk = (w: string) => { const d = new Date(`${w}T12:00:00Z`); return `${d.getUTCMonth() + 1}/${d.getUTCDate()}~`; };
		return [
			el("h1", {}, "전체"),
			...block("마감 지난 일", lateList, "지금은 없어요"),
			...block("이번 주 마감", week, "이번 주 마감은 없어요"),
			el("h2", { class: "all-h" }, "회의 전 답 안 한 사람"),
			(() => {
				const owing = staffPeople().filter(([id]) => owedBy(id).length).length;
				const items = openItems(), polls = items.filter((i) => i.poll !== null).length;
				return el("button", { type: "button", class: "next-box", onclick: goMeeting },
					el("span", { class: "all-t" }, el("span", { class: "next-n" }, owing ? `${owing}명` : "모두 답했어요"),
						el("span", { class: "all-s" }, `${b.meeting ? meetingLabel(b.meeting.date, b.meeting.time) : "날짜 미정"} 회의 · 안건 ${items.length} · 투표 ${polls}`)),
					el("span", { class: "m-link" }, "회의 보기"));
			})(),
			el("h2", { class: "all-h" }, "시험 기간 숫자"),
			el("p", { class: "hint" }, `지금 마감 지난 일 ${tr.lateNow}개 · 페이지가 저절로 센 것이에요`),
			tr.weeks.length ? el("div", { class: "trial-wrap" }, el("table", { class: "trial" },
				el("thead", {}, el("tr", {}, el("th", {}, "주"), el("th", {}, "기한 안에 끝남"), el("th", {}, "직접 체크한 역할"), el("th", {}, "회장이 대신"))),
				el("tbody", {}, ...tr.weeks.slice().reverse().map((r) => el("tr", {},
					el("td", {}, wk(r.week)),
					el("td", {}, r.done ? `${Math.round((r.onTime / r.done) * 100)}% (${r.onTime}/${r.done})` : "–"),
					el("td", {}, `${r.selfRoles}/8`),
					el("td", {}, String(r.forOther))))))) : el("p", { class: "quiet-empty" }, "첫 할 일이 생기면 그 주부터 세요"),
		];
	}

	// ---- 회의: the next meeting (agenda, questions, 회의 전 할 일), the meeting itself, and the record ----
	function openItems() { return b.agenda.filter((i) => i.meeting === null); }
	function pollOf(i: Item) { return i.poll !== null ? b.polls.find((p) => p.id === i.poll) ?? null : null; }
	/** Everyone holding a staff role now: [member id, name, their roles]. */
	function staffPeople(): [string, string, Role[]][] {
		const m = new Map<string, [string, string, Role[]]>();
		for (const r of b.roles) for (const x of r.people) { const e = m.get(x.id) ?? [x.id, x.name, []]; e[2].push(r.code); m.set(x.id, e); }
		return [...m.values()];
	}
	type Owe = { kind: "poll"; item: Item; poll: Poll } | { kind: "ask"; item: Item } | { kind: "prep"; prep: Prep };
	/** What one person still owes the next meeting: votes and answers on items not their own, and their roles' 회의 전 할 일. */
	function owedBy(id: string, only?: Role): Owe[] {
		const roles = staffPeople().find((x) => x[0] === id)?.[2] ?? [];
		const out: Owe[] = [];
		for (const item of openItems()) {
			if (item.by === id) continue;
			const p = pollOf(item);
			if (p) { if (!p.closed && !p.votes.some((x) => x.by === id)) out.push({ kind: "poll", item, poll: p }); }
			else if (item.ask && !item.answers.some((x) => x.by === id)) out.push({ kind: "ask", item });
		}
		for (const x of b.prep) if (x.meeting === null && !x.doneBy && (only ? x.role === only : roles.includes(x.role))) out.push({ kind: "prep", prep: x });
		return out;
	}
	function meetWhen() { return b.meeting ? meetingLabel(b.meeting.date, b.meeting.time) : "날짜 미정"; }
	function shortWhen() { return b.meeting?.date ? `${md(b.meeting.date)} 회의` : "다음 회의"; }

	/** On a role tab: what the role still owes the next meeting (its own people answer here); the president gives it 회의 전 할 일. */
	function preBlock(r: Role) {
		const mine = b.me.roles.includes(r);
		const people = b.roles.find((x) => x.code === r)?.people ?? [];
		const seen = new Set<string>(), list: Owe[] = [];
		const key = (o: Owe) => (o.kind === "prep" ? `prep-${o.prep.id}` : `${o.kind}-${o.item.id}`);
		for (const o of (mine ? owedBy(b.me.memberId, r) : people.flatMap((x) => owedBy(x.id, r)))) if (!seen.has(key(o))) { seen.add(key(o)); list.push(o); }
		const giving = v.prepAdding === r;
		if (!list.length && !isH) return null;
		const add = isH && !giving ? el("button", { type: "button", class: "pre-add", onclick: () => { v.prepAdding = r; redraw(); (document.querySelector(".pre input") as HTMLInputElement | null)?.focus(); } }, "+ 회의 전 할 일") : null;
		if (!list.length && !giving) return el("div", { class: "pre pre--empty" }, add);
		const line = (title: string, by: string, act: Node | null) => el("div", { class: "pre-line" }, el("span", { class: "pre-t" }, title, el("span", { class: "pre-by" }, ` · ${by}`)), act);
		const items = list.map((o) => {
			const k = key(o), opened = v.preOpen === k;
			if (o.kind === "poll") return el("li", {}, line(o.item.title, who(o.item.by), mine ? el("button", { type: "button", class: "pre-act", onclick: () => { v.screen = "polls"; v.openPoll = o.poll.id; redraw(); document.getElementById(`poll-${o.poll.id}`)?.scrollIntoView({ block: "center" }); } }, "투표하기") : null));
			if (o.kind === "ask") return el("li", {}, line(o.item.ask ?? o.item.title, who(o.item.by), mine ? el("button", { type: "button", class: "pre-act", onclick: () => { v.preOpen = opened ? null : k; redraw(); } }, opened ? "닫기" : "의견 쓰기") : null),
				mine && opened ? answerForm(o.item) : null);
			const armed = v.confirm === k;
			return el("li", {}, line(o.prep.body, "회장", el("span", { class: "pre-acts" },
				canWork(r) ? el("button", { type: "button", class: "pre-act", onclick: async () => { if (await api.post("prep/done", { prep: o.prep.id, done: true }, "했어요")) await api.load(); } }, "했어요") : null,
				isH ? el("button", { type: "button", class: `memo-act${armed ? " armed" : ""}`, onclick: async () => {
					if (!armed) { v.confirm = k; redraw(); return; }
					v.confirm = null;
					if (await api.post("prep/remove", { prep: o.prep.id, rev: o.prep.rev }, "뺐어요")) await api.load();
				} }, armed ? "한 번 더 누르면 빼기" : "빼기") : null)));
		});
		let form: HTMLElement | null = null;
		if (giving) {
			const input = el("input", { placeholder: `${roleName(r)}이 회의 전에 할 일`, maxlength: "80", autocomplete: "off", enterkeyhint: "done", "aria-label": "회의 전 할 일" }) as HTMLInputElement;
			let id = clientId();
			form = el("form", { class: "memo-add" }, input, el("button", {}, "주기"), el("button", { type: "button", onclick: () => { v.prepAdding = null; redraw(); } }, "닫기"));
			form.addEventListener("submit", async (e) => {
				e.preventDefault();
				if (!input.value.trim()) return;
				if (await api.post("prep/add", { clientId: id, role: r, body: input.value }, "회의 전 할 일을 줬어요")) { input.value = ""; id = clientId(); v.prepAdding = null; redraw(); await api.load(); }
			});
		}
		return el("section", { class: "pre" },
			el("div", { class: "pre-head" }, el("span", {}, `${shortWhen()} 전`), list.length ? el("span", { class: "pre-n" }, `${list.length}개 남음`) : null, add),
			list.length ? el("ul", { class: "pre-list" }, ...items) : null, form);
	}

	function answerForm(item: Item) {
		const mine = item.answers.find((x) => x.by === b.me.memberId);
		const input = el("input", { value: mine?.body ?? "", placeholder: "내 의견 한 줄", maxlength: "80", autocomplete: "off", enterkeyhint: "done", "aria-label": "내 의견" }) as HTMLInputElement;
		const f = el("form", { class: "memo-add" }, input, el("button", {}, mine ? "고치기" : "남기기"));
		f.addEventListener("submit", async (e) => {
			e.preventDefault();
			const body = input.value.trim();
			if (!body && !mine) return;
			if (await api.post("agenda/answer", { item: item.id, body }, body ? "의견을 남겼어요" : "의견을 지웠어요")) { v.preOpen = null; await api.load(); }
		});
		return f;
	}

	/** An agenda adder: the item, and whether to put it to everyone as a question. */
	function itemAdder(onDone: () => void) {
		const input = el("input", { placeholder: "다음 회의에서 얘기할 것 (짧게)", maxlength: "40", autocomplete: "off", enterkeyhint: "done", "aria-label": "안건" }) as HTMLInputElement;
		const askBtn = el("button", { type: "button", class: "chip", "aria-pressed": String(v.itemAsk), onclick: () => { v.itemAsk = !v.itemAsk; askBtn.setAttribute("aria-pressed", String(v.itemAsk)); } }, "+ 의견 모으기");
		let id = clientId();
		const f = el("form", { class: "item-add" }, el("div", { class: "memo-add" }, input, el("button", {}, "올리기")),
			el("div", { class: "item-add-opts" }, askBtn, el("span", { class: "hint" }, "켜면 안건을 모두에게 질문으로도 물어요")));
		f.addEventListener("submit", async (e) => {
			e.preventDefault();
			if (!input.value.trim()) return;
			if (await api.post("agenda/add", { clientId: id, title: input.value, ask: v.itemAsk }, "다음 회의에 올렸어요")) {
				input.value = ""; id = clientId(); v.itemAsk = false; onDone(); redraw(); await api.load();
			}
		});
		return f;
	}

	/** On my own role tab: put something on the agenda, and what I have put there. */
	function myAgenda(): Node[] {
		const mine = openItems().filter((i) => i.by === b.me.memberId && i.poll === null);
		return [el("h2", { class: "all-h" }, "회의에 올리기"), itemAdder(() => {}),
			mine.length ? el("ul", { class: "all-rows" }, ...mine.map((i) => el("li", {}, el("button", { type: "button", class: "all-row my-item", onclick: () => { v.screen = "meeting"; v.openItem = i.id; redraw(); document.getElementById(`item-${i.id}`)?.scrollIntoView({ block: "center" }); } },
				el("span", { class: "all-t" }, el("span", {}, i.title), el("span", { class: "all-s" }, i.ask ? `의견 ${i.answers.length}` : shortWhen())), el("span", { class: "m-link" }, "›"))))) : null].filter(Boolean) as Node[];
	}

	function itemSide(i: Item) {
		const p = pollOf(i);
		if (p && p.closed) return el("span", { class: "m-side m-side--done" }, `결정됨: ${decided(p)}`);
		if (p) return el("span", { class: `m-side${p.votes.some((x) => x.by === b.me.memberId) ? "" : " m-side--todo"}` }, `투표 ${p.votes.length}`);
		if (i.ask) return el("span", { class: `m-side${i.answers.some((x) => x.by === b.me.memberId) ? "" : " m-side--todo"}` }, `의견 ${i.answers.length}`);
		return null;
	}

	function itemBody(i: Item) {
		const p = pollOf(i), mayAsk = (i.by === b.me.memberId || isH) && !i.ask && !p;
		const armed = v.confirm === `item:${i.id}`;
		let askForm: HTMLElement | null = null;
		if (v.asking === i.id) {
			const input = el("input", { value: i.title, placeholder: "모두에게 물어볼 것", maxlength: "80", autocomplete: "off", enterkeyhint: "done", "aria-label": "물어볼 것" }) as HTMLInputElement;
			askForm = el("form", { class: "memo-add" }, input, el("button", {}, "물어보기"));
			askForm.addEventListener("submit", async (e) => {
				e.preventDefault();
				if (input.value.trim() && await api.post("agenda/ask", { item: i.id, ask: input.value }, "모두에게 물었어요")) { v.asking = null; await api.load(); }
			});
		}
		return el("div", { class: "m-body" },
			p ? (p.closed ? el("p", { class: "decided" }, el("b", {}, `결정됨: ${decided(p)}`), ` · ${p.votes.length}명 투표 `, el("button", { type: "button", class: "m-link", onclick: () => { v.screen = "polls"; v.openPoll = p.id; redraw(); } }, "투표 메뉴에서 보기 ›")) : pollBody(p)) : null,
			i.ask ? el("div", { class: "m-ask" },
				i.ask !== i.title ? el("p", { class: "m-q" }, i.ask) : null,
				i.answers.length ? el("ul", { class: "m-answers" }, ...i.answers.map((x) => el("li", {}, el("span", { class: "m-who" }, who(x.by)), el("span", {}, x.body)))) : el("p", { class: "hint" }, "아직 의견이 없어요"),
				answerForm(i)) : null,
			askForm,
			el("div", { class: "m-links" },
				mayAsk && v.asking !== i.id ? el("button", { type: "button", class: "m-link", onclick: () => { v.asking = i.id; redraw(); } }, "+ 의견 모으기") : null,
				i.by === b.me.memberId || isH ? el("button", { type: "button", class: `memo-act${armed ? " armed" : ""}`, onclick: async () => {
					if (!armed) { v.confirm = `item:${i.id}`; redraw(); return; }
					v.confirm = null;
					if (await api.post("agenda/remove", { item: i.id, rev: i.rev }, "안건에서 뺐어요")) await api.load();
				} }, armed ? "한 번 더 누르면 빼기" : "안건 빼기") : null));
	}

	function meeting(): Node[] {
		if (isH && v.ended !== null) return endedScreen(v.ended);
		if (isH && v.live && b.meeting?.started) return liveScreen(b.meeting);
		v.live = false;
		const m = b.meeting, items = openItems();
		const out: Node[] = [];
		const start = async () => {
			if (m?.started) { v.live = true; v.step = 1; redraw(); scrollTo({ top: 0 }); return; }
			if (await api.post("meeting/start", { meeting: m?.id ?? null, rev: m?.rev ?? 0 }, "회의를 시작했어요")) { v.live = true; v.step = 1; await api.load(); scrollTo({ top: 0 }); }
		};
		out.push(el("div", { class: "meet-head" },
			el("div", {}, el("h1", {}, "다음 회의"), el("p", { class: "sub" }, meetWhen(), m?.started ? " · 회의 중" : "",
				isH && !m?.started && !v.dateEdit ? el("button", { type: "button", class: "m-link date-edit", onclick: () => { v.dateEdit = true; redraw(); } }, m?.date ? "바꾸기" : "날짜 정하기") : null)),
			isH ? el("button", { type: "button", class: "btn", onclick: start }, m?.started ? "회의 이어 하기" : "회의 시작") : null));
		if (isH && v.dateEdit) {
			const date = el("input", { type: "date", value: m?.date ?? "", min: b.today, class: "due-pick", "aria-label": "회의 날짜" }) as HTMLInputElement;
			const time = el("input", { type: "time", value: m?.time ?? "", step: "1800", class: "due-pick", "aria-label": "회의 시간" }) as HTMLInputElement;
			const f = el("form", { class: "inline-add date-form" }, date, time, el("button", {}, "저장"), el("button", { type: "button", class: "x", onclick: () => { v.dateEdit = false; redraw(); } }, "닫기"));
			f.addEventListener("submit", async (e) => {
				e.preventDefault();
				if (time.value && !date.value) { api.toast("날짜도 골라 주세요"); return; }
				if (await api.post("meeting/next", { meeting: m?.id ?? null, rev: m?.rev ?? 0, date: date.value || null, time: date.value && time.value ? time.value.slice(0, 5) : null }, "회의 날짜를 정했어요")) { v.dateEdit = false; await api.load(); }
			});
			out.push(f);
		}
		const list = el("ol", { class: "m-list" }, ...items.map((i, n) => {
			const opened = v.openItem === i.id;
			return el("li", { class: `m-item${opened ? " m-item--open" : ""}`, id: `item-${i.id}` },
				el("button", { type: "button", class: "m-row", "aria-expanded": String(opened), onclick: () => { v.openItem = opened ? null : i.id; v.asking = null; v.confirm = null; redraw(); } },
					el("span", { class: "m-num" }, String(n + 1)), el("span", { class: "m-title" }, i.title, el("span", { class: "m-by" }, who(i.by))), itemSide(i)),
				opened ? itemBody(i) : null);
		}));
		out.push(el("section", { class: "area" },
			el("div", { class: "area-head" }, el("h3", {}, "안건"), v.addingItem ? null : el("button", { type: "button", class: "head-add", onclick: () => { v.addingItem = true; redraw(); (document.querySelector(".item-add input") as HTMLInputElement | null)?.focus(); } }, "+ 안건")),
			items.length ? list : el("p", { class: "quiet-empty" }, "아직 올라온 안건이 없어요"),
			v.addingItem ? el("div", { class: "m-adder" }, itemAdder(() => { v.addingItem = false; }), el("button", { type: "button", class: "m-link", onclick: () => { v.addingItem = false; redraw(); } }, "취소")) : null));
		out.push(pastMeetings());
		return out;
	}

	/** The record: each ended meeting (and the decisions written by date before meetings were kept), newest first. */
	function pastMeetings() {
		type Rec = { key: string; date: string; items: { title: string; vote: string; talk: string | null; decs: Decision[]; poll: Poll | null }[] };
		const recs: Rec[] = b.meetings.map((m) => ({ key: `m${m.id}`, date: m.heldOn, items: b.agenda.filter((i) => i.meeting === m.id).map((i) => {
			const p = pollOf(i);
			return { title: i.title, vote: p ? p.options.map((_, k) => `${optLabel(p, k)} ${p.votes.filter((x) => x.picks.includes(k)).length}표`).join(", ") : "", talk: i.talk, decs: b.decisions.filter((d) => d.item === i.id), poll: p };
		}) }));
		const older = b.decisions.filter((d) => d.item === null);
		for (const date of [...new Set(older.map((d) => d.meetingOn))]) {
			const ds = older.filter((d) => d.meetingOn === date);
			recs.push({ key: `d${date}`, date, items: [...new Set(ds.map((d) => d.topic))].map((t) => ({ title: t, vote: "", talk: null, decs: ds.filter((d) => d.topic === t), poll: null })) });
		}
		recs.sort((x, y) => y.date.localeCompare(x.date));
		const fold = el("details", { class: "fold past-done", open: v.pastOpen }, el("summary", {}, `지난 회의 보기 ${recs.length ? recs.length : ""}`));
		fold.addEventListener("toggle", () => { v.pastOpen = (fold as HTMLDetailsElement).open; });
		if (!recs.length) fold.append(el("p", { class: "quiet-empty" }, "아직 끝난 회의가 없어요"));
		for (const r of recs) {
			const n = r.items.reduce((k, x) => k + x.decs.length, 0);
			const one = el("details", { class: "fold meet", open: v.meetOpen.has(r.key) }, el("summary", {}, `${meetingLabel(r.date, null)} · 안건 ${r.items.length} · 결정 ${n}`));
			one.addEventListener("toggle", () => { if ((one as HTMLDetailsElement).open) v.meetOpen.add(r.key); else v.meetOpen.delete(r.key); });
			one.append(el("ol", { class: "pm-items" }, ...r.items.map((x) => el("li", {},
				el("p", { class: "pm-t" }, x.title),
				x.vote ? el("p", { class: "pm-vote" }, `투표 · ${x.vote}`) : null,
				x.talk ? el("p", { class: "pm-talk" }, x.talk) : null,
				x.decs.length ? el("ul", { class: "decs" }, ...x.decs.map(decRow)) : null))));
			one.append(el("button", { type: "button", class: "m-link copy-sum", onclick: () => copy(summaryOf(r.date, r.items.map((x) => ({ title: x.title, decs: x.decs, poll: x.poll })))) }, "요약 복사"));
			fold.append(one);
		}
		return fold;
	}

	function decRow(x: Decision) {
		const t = x.task != null ? b.tasks.find((k) => k.id === x.task) : null;
		const armed = v.confirm === `dec:${x.id}`;
		return el("li", {},
			el("p", { class: "dec-line" }, "✔ ", x.body),
			el("p", { class: "dec-meta" },
				x.role ? (t ? el("button", { type: "button", class: "m-link", onclick: () => openTaskOf(t.id) }, `${roleName(x.role)} 할 일 · ${md(t.due)}까지${t.status === "done" ? " · 끝남" : ""} →`) : roleName(x.role)) : "기록만",
				isH ? el("button", { type: "button", class: `memo-act${armed ? " armed" : ""}`, onclick: async () => {
					if (!armed) { v.confirm = `dec:${x.id}`; redraw(); return; }
					v.confirm = null;
					const r = await api.post("decision/delete", { decision: x.id, rev: x.rev }, "");
					if (r) { api.toast(x.role ? (r.taskKept ? "결정을 지웠어요. 할 일은 이미 손댄 거라 남겨 뒀어요" : "결정과 할 일을 지웠어요") : "지웠어요"); await api.load(); }
				} }, armed ? "한 번 더 누르면 삭제" : "삭제") : null));
	}

	/** One "• 안건: 결정 (역할)" per decision in agenda order; an item with only a closed poll gives its result. */
	function summaryOf(date: string, items: { title: string; decs: Decision[]; poll: Poll | null }[]) {
		const lines: { topic: string; body: string; role: string | null }[] = [];
		for (const x of items) {
			if (x.decs.length) for (const d of x.decs) lines.push({ topic: x.title, body: d.body, role: d.role });
			else if (x.poll?.closed && x.poll.votes.length) lines.push({ topic: x.title, body: decided(x.poll), role: null });
		}
		return meetingSummary(date, lines, (r) => roleName(r as Role));
	}
	async function copy(text: string) {
		try { await navigator.clipboard.writeText(text); api.toast("요약을 복사했어요"); } catch { api.toast("복사하지 못했어요"); }
	}

	// ---- the meeting itself (the president): one item at a time ----
	/** Saves the 논의 내용 typed on an item if it differs from what is stored. One save at a
	 * time: leaving the box (its change event) and the tap that left it share the same save, so
	 * that tap is never swallowed by the page's one-request-at-a-time lock. */
	function saveTalk(i: Item): Promise<boolean> {
		const run: Promise<boolean> = (talkSaving ? talkSaving.then(() => saveTalkNow(i)) : saveTalkNow(i))
			.finally(() => { if (talkSaving === run) talkSaving = null; });
		talkSaving = run;
		return run;
	}
	async function saveTalkNow(i: Item) {
		const draft = v.talk.get(i.id);
		if (draft === undefined || draft.text.trim() === (i.talk ?? "").trim()) { v.talk.delete(i.id); return true; }
		// Typed on top of an older version (changed on another device meanwhile): never sent as it
		// is; the screen shows both until the president picks one.
		if (draft.rev !== i.rev) return true;
		const ok = await api.post("agenda/talk", { item: i.id, rev: draft.rev, talk: draft.text.trim() }, "논의 내용을 저장했어요");
		if (!ok) return false;
		// Saved: the server's row moved on by one; keep this copy in step without redrawing the
		// screen under the person's next tap. Typed more while it was saving: save that too.
		i.talk = draft.text.trim() || null; i.rev += 1;
		const cur = v.talk.get(i.id);
		if (!cur || cur.text === draft.text) { v.talk.delete(i.id); return true; }
		cur.rev = i.rev;
		return saveTalkNow(i);
	}
	function liveScreen(m: Meeting): Node[] {
		const items = openItems(), n = items.length;
		if (v.step > n) v.step = Math.max(1, n);
		const i = items[v.step - 1];
		const leave = async (next: () => void) => { if (i && !(await saveTalk(i))) return; next(); await api.load(); scrollTo({ top: 0 }); };
		const endArmed = v.confirm === "end";
		const end = async () => {
			if (!endArmed) { v.confirm = "end"; redraw(); return; }
			v.confirm = null;
			if (i && !(await saveTalk(i))) return;
			if (await api.post("meeting/end", { meeting: m.id, rev: m.rev }, "지난 회의에 남겼어요")) { v.ended = m.id; v.live = false; await api.load(); scrollTo({ top: 0 }); }
		};
		const out: Node[] = [el("div", { class: "live-bar" }, el("span", {}, n ? `회의 중 · 안건 ${v.step}/${n}` : "회의 중"),
			el("button", { type: "button", class: "m-link", onclick: () => leave(() => { v.live = false; }) }, "나가기"))];
		out.push(el("div", { class: "progress" }, ...items.map((_, k) => el("span", { class: k < v.step ? "on" : "" }))));
		if (!i) {
			out.push(el("p", { class: "quiet-empty" }, "올라온 안건이 없어요"));
		} else {
			const p = pollOf(i), decs = b.decisions.filter((d) => d.item === i.id);
			const talk = el("textarea", { class: "talk", placeholder: "나온 얘기를 짧게", maxlength: "2000", "aria-label": "논의 내용" }) as HTMLTextAreaElement;
			const mine = v.talk.get(i.id), clash = !!mine && mine.rev !== i.rev;
			talk.value = clash ? i.talk ?? "" : mine?.text ?? i.talk ?? "";
			talk.readOnly = clash;
			talk.addEventListener("input", () => v.talk.set(i.id, { text: talk.value, rev: v.talk.get(i.id)?.rev ?? i.rev }));
			talk.addEventListener("change", () => { void saveTalk(i); });
			// Changed on another device while this one was typing: show both, nothing overwritten unasked.
			const clashBox = clash ? el("div", { class: "talk-clash" },
				el("p", { class: "label" }, "다른 기기에서 먼저 고쳤어요. 위가 지금 저장된 내용이고, 아래는 여기서 적던 내용이에요."),
				el("p", { class: "talk-mine" }, mine!.text),
				el("p", { class: "m-links" },
					el("button", { type: "button", class: "m-link", onclick: async () => { mine!.rev = i.rev; redraw(); await saveTalk(i); } }, "여기서 적던 내용으로 바꾸기"),
					el("button", { type: "button", class: "memo-act", onclick: () => { v.talk.delete(i.id); redraw(); } }, "적던 내용 버리기"))) : null;
			out.push(...(kids(el("h1", { class: "live-title" }, i.title), el("p", { class: "sub" }, `${who(i.by)} 올림`),
				p ? el("p", { class: "label" }, "투표 결과") : null, p ? pollBody(p) : null,
				i.ask ? el("p", { class: "label" }, `의견 ${i.answers.length}`) : null,
				i.ask && i.ask !== i.title ? el("p", { class: "m-q" }, i.ask) : null,
				i.ask ? el("ul", { class: "m-answers" }, ...i.answers.map((x) => el("li", {}, el("span", { class: "m-who" }, who(x.by)), el("span", {}, x.body)))) : null,
				el("p", { class: "label" }, "논의 내용"), talk, clashBox,
				el("p", { class: "label" }, "결정"),
				decs.length ? el("ul", { class: "decs" }, ...decs.map(decRow)) : null,
				decisionAdder(i, m)) as Node[]));
		}
		out.push(el("div", { class: "live-nav" },
			v.step > 1 ? el("button", { type: "button", class: "btn btn--ghost", onclick: () => leave(() => { v.step--; v.confirm = null; }) }, "← 이전") : el("span", {}),
			v.step < n ? el("button", { type: "button", class: "btn", onclick: () => leave(() => { v.step++; v.confirm = null; }) }, "다음 안건 →")
				: el("button", { type: "button", class: `btn${endArmed ? " btn--armed" : ""}`, onclick: end }, endArmed ? "한 번 더 누르면 끝나요" : "회의 끝내기")));
		return out;
	}

	/** "결정한 것 적기", then who takes it: a role (its task is made with it) or 기록만. */
	function decisionAdder(i: Item, m: Meeting) {
		const pend = v.pending?.item === i.id ? v.pending : null;
		if (pend) {
			const save = async (role: Role | null) => {
				if (talkSaving) await talkSaving;
				// The same request again keeps its id (a lost answer is resent safely); another role is a new request.
				if (pend.role !== undefined && pend.role !== role) pend.id = clientId();
				pend.role = role;
				const sent = pend.id;
				if (await api.post("decision/add", { clientId: sent, meetingOn: m.heldOn, item: i.id, body: pend.body, role }, role ? `${roleName(role)} 할 일로 넣었어요` : "기록했어요")) { v.pending = null; await api.load(); }
			};
			return el("div", { class: "decision" }, el("p", { class: "dec-line" }, "✔ ", pend.body),
				el("p", { class: "hint" }, "누가 할까요? 고르면 그 역할 할 일이 7일 뒤 마감으로 생겨요"),
				el("div", { class: "role-pick" }, ...b.roles.map((r) => el("button", { type: "button", class: "chip", onclick: () => save(r.code) }, r.name)),
					el("button", { type: "button", class: "chip", onclick: () => save(null) }, "기록만"),
					el("button", { type: "button", class: "m-link", onclick: () => { v.pending = null; redraw(); } }, "취소")));
		}
		const input = el("input", { placeholder: "결정한 것 적기", maxlength: "80", autocomplete: "off", enterkeyhint: "done", "aria-label": "결정한 것" }) as HTMLInputElement;
		const f = el("form", { class: "memo-add" }, input, el("button", {}, "추가"));
		f.addEventListener("submit", (e) => {
			e.preventDefault();
			if (!input.value.trim()) return;
			v.pending = { item: i.id, body: input.value.trim(), id: clientId() };
			redraw();
		});
		return f;
	}

	function endedScreen(id: number): Node[] {
		const rec = b.meetings.find((x) => x.id === id);
		const items = b.agenda.filter((x) => x.meeting === id).map((x) => ({ title: x.title, decs: b.decisions.filter((d) => d.item === x.id), poll: pollOf(x) }));
		const decs = items.flatMap((x) => x.decs), text = rec ? summaryOf(rec.heldOn, items) : "";
		return [el("h1", {}, "회의 끝"),
			el("p", { class: "sub" }, `결정 ${decs.length} · 새 할 일 ${decs.filter((d) => d.role).length}개는 맡은 역할 탭에 들어갔어요 · 논의 내용과 결정은 "지난 회의"에 남았어요`),
			el("button", { type: "button", class: "btn", onclick: () => copy(text) }, "요약 복사 (카톡에 붙여 넣기)"),
			el("pre", { class: "summary" }, text),
			el("button", { type: "button", class: "btn btn--ghost", onclick: () => { v.ended = null; redraw(); scrollTo({ top: 0 }); } }, "닫기")];
	}

	function clubRow() {
		const links = b.clubLinks.links;
		if (v.linksEdit) {
			const rows = links.length ? links.map((x) => [...x]) : [["", ""]];
			const box = el("div", { class: "opt-rows" });
			const row = (x: string[]) => {
				const r = el("div", { class: "opt-row" }, el("input", { value: x[0] ?? "", placeholder: "이름 (예: 로고 원본)", maxlength: "40", "aria-label": "이름" }),
					el("input", { value: x[1] ?? "", placeholder: "https://…", inputmode: "url", "aria-label": "주소" }),
					el("button", { type: "button", class: "opt-x", "aria-label": "이 줄 지우기", onclick: () => r.remove() }, "×"));
				return r;
			};
			rows.forEach((x) => box.append(row(x)));
			const form = el("form", { class: "ho-edit cl-edit" }, el("p", { class: "ho-h" }, "공용 링크"), box,
				el("button", { type: "button", class: "opt-add", onclick: () => box.append(row(["", ""])) }, "+ 링크 추가"),
				el("div", { class: "pn-actions" }, el("button", { class: "btn" }, "저장"), el("button", { type: "button", class: "btn btn--ghost", onclick: () => { v.linksEdit = false; redraw(); } }, "취소")));
			form.addEventListener("submit", async (e) => {
				e.preventDefault();
				const next = [...box.querySelectorAll(".opt-row")].map((r) => [...r.querySelectorAll("input")].map((i) => i.value.trim())).filter((x) => x.some(Boolean));
				if (await api.post("links", { rev: b.clubLinks.rev, links: next }, "저장했어요")) { v.linksEdit = false; await api.load(); }
			});
			return form;
		}
		if (!links.length && !isH) return null;
		return el("div", { class: "club-row" },
			...links.map(([name, url]) => { const href = safeHref(url); return href ? el("a", { class: "ho-link", href, target: "_blank", rel: "noopener noreferrer" }, `${name} ↗`) : null; }),
			isH ? el("button", { type: "button", class: "m-link", onclick: () => { v.linksEdit = true; redraw(); } }, links.length ? "고치기" : "+ 공용 링크") : null);
	}

	function handover(r: Role) {
		const h: Hand = b.handover[r] ?? { what: "", links: [], contacts: [], rev: 0 };
		const empty = !h.what && !h.links.length && !h.contacts.length;
		const isOpen = v.handOpen.has(r) || v.handEdit === r;
		const fold = el("details", { class: "fold handover", open: isOpen }, el("summary", {}, "인수인계 메모"));
		fold.addEventListener("toggle", () => { if ((fold as HTMLDetailsElement).open) v.handOpen.add(r); else v.handOpen.delete(r); });
		if (v.handEdit === r) {
			const what = el("textarea", { rows: "4", placeholder: "이 역할이 맡는 일, 놓치기 쉬운 것", "aria-label": "하는 일" }) as HTMLTextAreaElement;
			what.value = h.what;
			const rowsBox = (rows: string[][], ph: string[]) => {
				const box = el("div", { class: "opt-rows" });
				const row = (x: string[]) => {
					const line = el("div", { class: "opt-row" }, ...ph.map((p, j) => el("input", { value: x[j] ?? "", placeholder: p, "aria-label": p })),
						el("button", { type: "button", class: "opt-x", "aria-label": "이 줄 지우기", onclick: () => line.remove() }, "×"));
					return line;
				};
				(rows.length ? rows : [ph.map(() => "")]).forEach((x) => box.append(row(x)));
				return { box, add: el("button", { type: "button", class: "opt-add", onclick: () => box.append(row(ph.map(() => ""))) }, "+ 한 줄 추가") };
			};
			const links = rowsBox(h.links, ["이름 (예: 포스터 원본)", "주소 (https://…)"]);
			const contacts = rowsBox(h.contacts, ["이름", "어디·역할", "연락 방법"]);
			const read = (box: HTMLElement) => [...box.querySelectorAll(".opt-row")].map((x) => [...x.querySelectorAll("input")].map((i) => i.value.trim())).filter((x) => x.some(Boolean));
			const form = el("form", { class: "ho-edit" },
				el("p", { class: "ho-h" }, "하는 일 ", el("span", {}, "한 줄에 하나씩")), what,
				el("p", { class: "ho-h" }, "자주 쓰는 링크"), links.box, links.add,
				el("p", { class: "ho-h" }, "연락처"), contacts.box, contacts.add,
				el("div", { class: "pn-actions" }, el("button", { class: "btn" }, "저장"), el("button", { type: "button", class: "btn btn--ghost", onclick: () => { v.handEdit = null; redraw(); } }, "취소")));
			form.addEventListener("submit", async (e) => {
				e.preventDefault();
				if (await api.post("handover", { role: r, rev: h.rev, what: what.value, links: read(links.box), contacts: read(contacts.box) }, "저장했어요")) { v.handEdit = null; await api.load(); }
			});
			fold.append(form);
			return fold;
		}
		const items = h.what.split("\n").map((x) => x.trim()).filter(Boolean);
		const body = el("div", { class: "ho-body" },
			canWork(r) ? el("button", { type: "button", class: "m-link ho-editbtn", onclick: () => { v.handEdit = r; redraw(); } }, empty ? "적기" : "고치기") : null,
			empty ? el("p", { class: "hint" }, "아직 적은 게 없어요") : el("div", { class: "ho-grid" },
				el("section", {}, el("p", { class: "ho-h" }, "하는 일"), items.length ? el("ul", { class: "ho-what" }, ...items.map((x) => el("li", {}, x))) : el("p", { class: "hint" }, "-")),
				el("section", {}, el("p", { class: "ho-h" }, "자주 쓰는 링크"), h.links.length ? el("div", { class: "ho-links" },
					...h.links.map(([n, u]) => { const href = safeHref(u); return href ? el("a", { class: "ho-link", href, target: "_blank", rel: "noopener noreferrer" }, `${n} ↗`) : null; })) : el("p", { class: "hint" }, "-")),
				el("section", {}, el("p", { class: "ho-h" }, "연락처"), h.contacts.length ? el("ul", { class: "ho-contacts" },
					...h.contacts.map(([n, where, how]) => el("li", {}, el("b", {}, n), " ", el("span", {}, [where, how].filter(Boolean).join(" · "))))) : el("p", { class: "hint" }, "-"))));
		fold.append(body);
		return fold;
	}

	function dueBadge(t: Task) {
		if (t.status === "done") return null;
		const n = dayDiff(t.due, b.today);
		const [word, cls] = n < 0 ? [`${-n}일 지남`, "late"] : n === 0 ? ["오늘", "soon"] : n === 1 ? ["내일", "soon"] : [`${n}일 남음`, n <= 3 ? "near" : "far"];
		if (cls === "far") return el("span", { class: "task-due" }, el("span", { class: "due-date due-far" }, md(t.due)));
		return el("span", { class: "task-due" }, el("span", { class: `due-word ${cls}` }, word), el("span", { class: "due-date" }, ` · ${md(t.due)}`));
	}

	function taskItem(t: Task) {
		const can = canWork(t.role), isOpen = v.openTask === t.id;
		const notes = b.notes.filter((n) => n.task === t.id);
		const last = notes[0];
		const li = el("li", { class: `task task--${t.status}${isOpen ? " task--open" : ""}`, id: `task-${t.id}` });
		const check = el("button", { type: "button", class: "check", "aria-pressed": String(t.status === "done"), "aria-label": t.status === "done" ? "끝남 표시 취소" : "끝남 표시", disabled: !can,
			onclick: async () => {
				const from = t.status;
				if (await api.post("task/check", { task: t.id, from }, from === "open" ? (t.repeat ? `끝냈어요 · 다음 회차가 생겼어요` : "끝냈어요") : "되돌렸어요")) {
					if (from === "open") v.justDone.add(t.id);
					if (v.openTask === t.id && from === "open") v.openTask = null;
					await api.load();
				}
			} });
		const bodyBtn = el("button", { type: "button", class: "task-body", "aria-expanded": String(isOpen), onclick: () => { v.openTask = isOpen ? null : t.id; v.confirm = v.editingNote = null; redraw(); } },
			el("span", { class: "task-line" }, el("span", { class: "task-title" }, t.title, t.decision != null ? el("span", { class: "rep-mark" }, "회의") : null, t.repeat ? el("span", { class: "rep-mark", title: `${repName(t.repeat)} 반복` }, `↻ ${repName(t.repeat)}`) : null), dueBadge(t)),
			last ? el("span", { class: "task-note" }, `${last.body} · ${who(last.by)} · ${ago(last.at, b.today)}`) : null);
		li.append(el("div", { class: "task-row" }, check, bodyBtn));
		if (!isOpen) return li;
		const panel = el("div", { class: "panel" });
		if (isH) {
			const title = el("input", { name: "title", value: t.title, maxlength: "80", "aria-label": "할 일 제목", autocomplete: "off" }) as HTMLInputElement;
			const due = el("input", { name: "due", type: "date", value: t.due, "aria-label": "마감일" }) as HTMLInputElement;
			const f = el("form", { class: "task-edit" }, title, due, el("button", {}, "저장"));
			f.addEventListener("submit", async (e) => { e.preventDefault(); if (await api.post("task/edit", { task: t.id, rev: t.rev, title: title.value, due: due.value }, "저장했어요")) await api.load(); });
			panel.append(f);
		}
		if (can && t.status === "open") {
			const sel = el("select", { "aria-label": "반복" }, ...REPEATS.map(([k, l]) => el("option", { value: k, selected: (t.repeat ?? "") === k }, l))) as HTMLSelectElement;
			sel.addEventListener("change", async () => { if (await api.post("task/repeat", { task: t.id, rev: t.rev, repeat: sel.value || null }, sel.value ? `${repName(sel.value as Repeat)} 반복` : "반복 안 함")) await api.load(); });
			panel.append(el("label", { class: "rep-set" }, "반복 ", sel, el("span", {}, t.repeat ? "끝내면 다음 회차가 바로 생겨요" : "")));
		}
		if (can) {
			const input = el("input", { placeholder: "메모 남기기 (어떻게 할지, 기억할 것)", maxlength: "500", autocomplete: "off", enterkeyhint: "done", "aria-label": "메모" }) as HTMLInputElement;
			const f = el("form", { class: "memo-add" }, input, el("button", {}, "남기기"));
			const id = clientId();
			f.addEventListener("submit", async (e) => { e.preventDefault(); if (!input.value.trim()) return; if (await api.post("note/add", { clientId: id, task: t.id, body: input.value }, "저장했어요")) await api.load(); });
			panel.append(f);
		}
		if (notes.length) panel.append(el("ol", { class: "hist" }, ...notes.map((n) => noteItem(n, t))));
		if (isH) {
			const armed = v.confirm === `task:${t.id}`;
			panel.append(el("button", { type: "button", class: `del-task${armed ? " armed" : ""}`, onclick: async () => {
				if (!armed) { v.confirm = `task:${t.id}`; redraw(); return; }
				v.confirm = null;
				if (await api.post("task/delete", { task: t.id, rev: t.rev }, "삭제했어요")) { v.openTask = null; await api.load(); }
			} }, armed ? "한 번 더 누르면 할 일 삭제" : "할 일 삭제"));
		}
		li.append(panel);
		return li;
	}

	function noteItem(n: Note, t: Task) {
		const mine = isH || (n.by === b.me.memberId && canWork(t.role));
		if (mine && v.editingNote === n.id) {
			const input = el("input", { value: n.body, maxlength: "500", "aria-label": "메모 고치기", autocomplete: "off", enterkeyhint: "done" }) as HTMLInputElement;
			const f = el("form", { class: "memo-edit" }, input, el("button", {}, "저장"));
			f.addEventListener("submit", async (e) => { e.preventDefault(); if (await api.post("note/edit", { note: n.id, rev: n.rev, body: input.value }, "고쳤어요")) { v.editingNote = null; await api.load(); } });
			setTimeout(() => input.focus());
			return el("li", {}, f);
		}
		const armed = v.confirm === `note:${n.id}`;
		return el("li", {}, el("span", {}, n.body), el("time", {}, `${who(n.by)} · ${ago(n.at, b.today)}${n.edited ? " · 수정됨" : ""}`,
			mine ? el("span", { class: "memo-acts" },
				el("button", { type: "button", class: "memo-act", onclick: () => { v.editingNote = n.id; v.confirm = null; redraw(); } }, "수정"),
				el("button", { type: "button", class: `memo-act${armed ? " armed" : ""}`, onclick: async () => {
					if (!armed) { v.confirm = `note:${n.id}`; redraw(); return; }
					v.confirm = null;
					if (await api.post("note/delete", { note: n.id, rev: n.rev }, "지웠어요")) await api.load();
				} }, armed ? "한 번 더" : "삭제")) : null));
	}

	function areas(r: Role, can: boolean) {
		const mon = monday(b.today);
		const doneDay = (t: Task) => (t.doneAt ? chicagoDay(t.doneAt) : "");
		// Done since Monday (or ticked just now) stays in its list; older is in 지난 끝난 일.
		const shown = (t: Task) => t.status === "open" || v.justDone.has(t.id) || doneDay(t) >= mon;
		const mine = b.tasks.filter((t) => t.role === r);
		const known = b.areas.filter((a) => a.role === r);
		type G = { id: number | null; name: string; ev?: number };
		const groups: G[] = known.map((a) => ({ id: a.id, name: a.name }));
		const loose = (t: Task) => t.event == null && (t.area == null || !known.some((a) => a.id === t.area));
		if (mine.some(loose)) groups.push({ id: null, name: "기타" });
		// An event's tasks are their own group, "행사 · name (date)".
		for (const e of b.events) if (mine.some((t) => t.event === e.id)) groups.push({ id: null, name: `${e.name} (${md(e.on)})`, ev: e.id });
		const inGroup = (g: G) => (t: Task) => (g.ev != null ? t.event === g.ev : g.id == null ? loose(t) : t.event == null && t.area === g.id);
		// Most urgent first: a late task, then the nearest due date, then nothing open.
		const rank = (g: G) => {
			const o = mine.filter(inGroup(g)).filter((t) => t.status === "open").sort((a, z) => a.due.localeCompare(z.due));
			return [o.length && o[0].due < b.today ? 0 : o.length ? 1 : 2, o[0]?.due ?? "9999"] as const;
		};
		groups.sort((x, y) => { const a = rank(x), z = rank(y); return a[0] - z[0] || a[1].localeCompare(z[1]); });
		const wrap = el("div", { class: "areas" });
		if (!groups.length) wrap.append(el("p", { class: "quiet-empty" }, "아직 정해지지 않았어요"));
		for (const g of groups) {
			const list = mine.filter(inGroup(g));
			const visible = list.filter(shown).sort((a, z) => (a.status === z.status ? a.due.localeCompare(z.due) : a.status === "open" ? -1 : 1));
			const key = `${r}|${g.ev != null ? `e${g.ev}` : g.id ?? "x"}`;
			const head = el("div", { class: "area-head" });
			if (isH && g.id != null && v.renaming === g.id) {
				const input = el("input", { value: g.name, maxlength: "30", "aria-label": "구분 이름", autocomplete: "off" }) as HTMLInputElement;
				const f = el("form", { class: "rename" }, input, el("button", {}, "저장"), el("button", { type: "button", onclick: () => { v.renaming = null; redraw(); } }, "취소"));
				f.addEventListener("submit", async (e) => { e.preventDefault(); if (await api.post("area/rename", { area: g.id, from: g.name, name: input.value }, "이름을 바꿨어요")) { v.renaming = null; await api.load(); } });
				setTimeout(() => input.focus());
				head.append(f);
			} else {
				head.append(g.ev != null ? el("h3", {}, el("span", { class: "ev-tag" }, "행사"), g.name)
					: isH && g.id != null ? el("h3", {}, el("button", { type: "button", class: "h3-edit", title: "이름 바꾸기", onclick: () => { v.renaming = g.id; redraw(); } }, g.name)) : el("h3", {}, g.name));
				if (can && g.ev == null && v.adding !== key) head.append(el("button", { type: "button", class: "head-add", onclick: () => { v.adding = key; redraw(); } }, "+ 할 일"));
			}
			const sec = el("section", { class: "area" }, head);
			if (visible.length) sec.append(el("ul", { class: "rows" }, ...visible.map(taskItem)));
			if (can && v.adding === key) sec.append(addForm(r, g.id, g.name));
			wrap.append(sec);
		}
		const out = el("div", {}, wrap);
		if (can) {
			if (v.adding === `${r}|+`) {
				const input = el("input", { placeholder: "새 구분 이름 (예: 굿즈 판매)", maxlength: "30", autocomplete: "off", enterkeyhint: "done", "aria-label": "새 구분 이름" }) as HTMLInputElement;
				const f = el("form", { class: "inline-add" }, input, el("button", {}, "추가"), el("button", { type: "button", class: "x", onclick: () => { v.adding = null; redraw(); } }, "닫기"));
				f.addEventListener("submit", async (e) => { e.preventDefault(); if (!input.value.trim()) return; if (await api.post("area/add", { role: r, name: input.value }, "구분을 추가했어요")) { v.adding = null; await api.load(); } });
				setTimeout(() => input.focus());
				out.append(el("div", { class: "add-area-wrap" }, f));
			} else out.append(el("div", { class: "add-area-wrap" }, el("button", { type: "button", class: "quiet-link", onclick: () => { v.adding = `${r}|+`; redraw(); } }, "+ 구분 추가")));
		}
		const old = mine.filter((t) => !shown(t)).sort((a, z) => (z.doneAt ?? "").localeCompare(a.doneAt ?? ""));
		if (old.length) {
			const fold = el("details", { class: "fold past-done", open: v.pastOpen }, el("summary", {}, "지난 끝난 일 보기"));
			fold.addEventListener("toggle", () => { v.pastOpen = (fold as HTMLDetailsElement).open; });
			for (const g of groups) {
				const part = old.filter(inGroup(g));
				if (part.length) fold.append(el("p", { class: "past-area" }, g.name), el("ul", { class: "rows" }, ...part.map(taskItem)));
			}
			out.append(fold);
		}
		return out;
	}

	function addForm(r: Role, area: number | null, areaName: string) {
		const input = el("input", { placeholder: "할 일", maxlength: "80", autocomplete: "off", enterkeyhint: "done", "aria-label": `${areaName}에 할 일 추가` }) as HTMLInputElement;
		const rep = el("select", { class: "rep-pick", "aria-label": "반복" }, ...REPEATS.map(([k, l]) => el("option", { value: k }, l))) as HTMLSelectElement;
		const due = isH ? el("input", { type: "date", class: "due-pick", "aria-label": "마감일" }) as HTMLInputElement : null;
		const f = el("form", { class: "inline-add" }, input, due, rep, el("button", {}, "추가"), el("button", { type: "button", class: "x", onclick: () => { v.adding = null; redraw(); } }, "닫기"));
		let id = clientId();
		f.addEventListener("submit", async (e) => {
			e.preventDefault();
			if (!input.value.trim()) return;
			const body: Record<string, unknown> = { clientId: id, role: r, area, title: input.value, repeat: rep.value || null };
			if (due?.value) body.due = due.value;
			if (await api.post("task/add", body, rep.value ? `${repName(rep.value as Repeat)} 반복으로 추가했어요` : `'${areaName}'에 추가했어요`)) {
				id = clientId();
				input.value = "";
				await api.load();
				(document.querySelector(".inline-add input") as HTMLInputElement | null)?.focus({ preventScroll: true });
			}
		});
		setTimeout(() => input.focus({ preventScroll: true }));
		return f;
	}
}

export { DAYS };
