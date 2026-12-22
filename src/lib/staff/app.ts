// The staff page (/staff/): each role's work list, drawn from GET /api/staff/board
// (functions/api/staff.js). Korean only, like the other staff screens. Everything is set as
// text with DOM calls, nothing is parsed as HTML. What a person may change is decided by the
// server on every request; the page only leaves out buttons that would be refused.

type Role = "H" | "V" | "MD" | "TR" | "TD" | "PR" | "CL" | "MM";
type Task = { id: number; role: Role; area: number | null; title: string; due: string; repeat: Repeat | null; status: "open" | "done";
	doneAt: string | null; doneBy: string | null; createdAt: string; createdBy: string; next: number | null; rev: number; decision: number | null };
type Repeat = "week" | "month" | "semester";
type Decision = { id: number; meetingOn: string; topic: string; body: string; role: Role | null; task: number | null; rev: number };
type Poll = { id: number; kind: "choice" | "time"; title: string; options: string[]; closes: string | null; toAgenda: boolean; by: string; closed: boolean; rev: number;
	votes: { by: string; picks: number[]; reason: string | null }[] };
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
	trial?: { weeks: { week: string; done: number; onTime: number; selfRoles: number; forOther: number }[]; lateNow: number };
};
export type Api = {
	load: () => Promise<void>;
	post: (path: string, body: unknown, ok?: string) => Promise<boolean>;
	toast: (text: string) => void;
};

const REPEATS: [Repeat | "", string][] = [["", "반복 안 함"], ["week", "매주"], ["month", "매달"], ["semester", "매 학기"]];
const repName = (r: Repeat | null) => REPEATS.find(([k]) => k === r)?.[1] ?? "";
/** The admin screens, under 관리, for whoever may use them (as decided 2026-12-21). */
export const TOOLS: { href: string; name: string; roles: Role[] }[] = [
	{ href: "/admin/recruitment/", name: "모집 관리", roles: ["H"] },
	{ href: "/admin/finance/", name: "회계", roles: ["H", "V", "TR"] },
	{ href: "/admin/", name: "리그 기록", roles: ["H", "V", "MD", "MM"] },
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
	screen: "role" | "meeting" | "all" | "polls" | ""; openPoll: number | null; makingPoll: boolean; picks: Map<number, number[]>; reasonDraft: Map<number, string>; decRole: Role | null | undefined; meetOpen: Set<string>; decTopic: string; decDate: string;
};
export const newView = (): View => ({ role: null, openTask: null, adding: null, renaming: null, editingNote: null, confirm: null, handEdit: null, linksEdit: false,
	justDone: new Set(), handOpen: new Set(), pastOpen: false, screen: "", openPoll: null, makingPoll: false, picks: new Map(), reasonDraft: new Map(), decRole: undefined, meetOpen: new Set(), decTopic: "", decDate: "" });

/** The meeting's summary for the group chat: date line, blank line, one "• 안건: 결정 (역할)" per decision. */
const addDaysTo = (date: string, days: number) => { const d = new Date(`${date}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };

export function meetingSummary(date: string, list: { topic: string; body: string; role: string | null }[], roleName: (r: string) => string) {
	const d = new Date(`${date}T12:00:00Z`);
	return [`[KICKS 운영진 회의] ${d.getUTCMonth() + 1}/${d.getUTCDate()} (${DAYS[d.getUTCDay()]})`, "",
		...list.map((x) => `• ${x.topic}: ${x.body}${x.role ? ` (${roleName(x.role)})` : ""}`)].join("\n");
}

export function drawStaff(root: { side: HTMLElement; mnav: HTMLElement; main: HTMLElement }, b: Board, v: View, api: Api, redraw: () => void) {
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
			el("button", { type: "button", "aria-current": String(v.screen === "polls"), onclick: goPolls }, el("span", {}, "투표", pollDot()), el("span", { class: "cnt" }, String(openPolls().length)))),
		tools.length ? el("div", { class: "side-tools" }, el("p", { class: "side-label" }, "관리"), ...tools.map((t) => el("a", { href: t.href }, t.name))) : null,
	));
	root.mnav.replaceChildren(...kids(
		el("div", { class: "mnav-main" }, ...kids(b.trial ? el("button", { type: "button", class: "chip", "aria-pressed": String(v.screen === "all"), onclick: goAll }, "전체") : null), ...b.roles.map((r) => el("button", { type: "button", class: `chip${b.me.roles.includes(r.code) ? " chip--me" : ""}`, "aria-pressed": String(v.screen === "role" && r.code === role), onclick: go(r.code) },
			r.name, lateDot(r.code), " ", el("span", { class: "cnt" }, String(open(r.code).length)))),
			el("button", { type: "button", class: "chip", "aria-pressed": String(v.screen === "meeting"), onclick: goMeeting }, "회의"),
			el("button", { type: "button", class: "chip", "aria-pressed": String(v.screen === "polls"), onclick: goPolls }, "투표", pollDot(), " ", el("span", { class: "cnt" }, String(openPolls().length)))),
		tools.length ? el("div", { class: "mnav-more" }, el("span", { class: "mnav-label" }, "관리"), ...tools.map((t) => el("a", { href: t.href }, t.name))) : null,
	));

	if (v.screen === "meeting" || v.screen === "all" || v.screen === "polls") {
		root.main.replaceChildren(...(v.screen === "all" ? overview() : v.screen === "polls" ? pollsScreen() : meeting()));
		root.mnav.querySelector('[aria-pressed="true"]')?.scrollIntoView({ inline: "center", block: "nearest" });
		return;
	}

	// ---- one role ----
	const edit = canWork(role);
	const people = b.roles.find((r) => r.code === role)?.people ?? [];
	root.main.replaceChildren(...kids(
		el("h1", {}, roleName(role)),
		el("p", { class: "sub" }, `할 일 ${open(role).length}`, people.length ? ` · ${people.map((p) => p.name).join(", ")}` : ""),
		clubRow(), handover(role), areas(role, edit),
	));
	root.mnav.querySelector('[aria-pressed="true"]')?.scrollIntoView({ inline: "center", block: "nearest" });

	function openPolls() { return b.polls.filter((p) => !p.closed); }
	/** A dot on 투표 while an open poll waits for my vote. */
	function pollDot() { return openPolls().some((p) => !p.votes.some((x) => x.by === b.me.memberId)) ? el("span", { class: "late-dot todo-dot", title: "아직 안 한 투표" }) : null; }
	function goPolls() { v.screen = "polls"; v.confirm = null; redraw(); scrollTo({ top: 0 }); }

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

	// ---- 회의: what each meeting decided; the president writes it during the meeting ----
	function meeting(): Node[] {
		const out: Node[] = [el("h1", {}, "회의")];
		if (isH) out.push(decisionForm());
		const dates = [...new Set(b.decisions.map((d) => d.meetingOn))];
		if (!dates.length) out.push(el("p", { class: "quiet-empty" }, "아직 남긴 결정이 없어요"));
		dates.forEach((date, i) => {
			const list = b.decisions.filter((d) => d.meetingOn === date);
			const d = new Date(`${date}T12:00:00Z`);
			const fold = el("details", { class: "fold meet", open: i === 0 || v.meetOpen.has(date) },
				el("summary", {}, `${d.getUTCMonth() + 1}/${d.getUTCDate()} (${DAYS[d.getUTCDay()]}) 회의 · 결정 ${list.length}`));
			fold.addEventListener("toggle", () => { if ((fold as HTMLDetailsElement).open) v.meetOpen.add(date); else v.meetOpen.delete(date); });
			fold.append(el("ul", { class: "decs" }, ...list.map((x) => {
				const t = x.task != null ? b.tasks.find((k) => k.id === x.task) : null;
				const armed = v.confirm === `dec:${x.id}`;
				return el("li", {},
					el("p", { class: "dec-line" }, el("b", {}, `${x.topic}: `), x.body),
					el("p", { class: "dec-meta" },
						x.role ? (t ? el("button", { type: "button", class: "m-link", onclick: () => openTaskOf(t.id) }, `${roleName(x.role)} 할 일${t.status === "done" ? " · 끝남" : ""} →`) : roleName(x.role)) : "기록만",
						isH ? el("button", { type: "button", class: `memo-act${armed ? " armed" : ""}`, onclick: async () => {
							if (!armed) { v.confirm = `dec:${x.id}`; redraw(); return; }
							v.confirm = null;
							if (await api.post("decision/delete", { decision: x.id, rev: x.rev }, "지웠어요")) await api.load();
						} }, armed ? "한 번 더 누르면 삭제" : "삭제") : null));
			})));
			fold.append(el("button", { type: "button", class: "m-link copy-sum", onclick: async () => {
				const text = meetingSummary(date, list, (r) => roleName(r as Role));
				try { await navigator.clipboard.writeText(text); api.toast("요약을 복사했어요"); } catch { api.toast("복사하지 못했어요"); }
			} }, "요약 복사"));
			out.push(fold);
		});
		return out;
	}

	function decisionForm() {
		// The date and 안건 stay for the next decision of the same item; what was decided never does.
		const date = el("input", { type: "date", value: v.decDate || b.today, "aria-label": "회의 날짜", class: "due-pick" }) as HTMLInputElement;
		const topic = el("input", { value: v.decTopic, placeholder: "안건 (짧게, 예: 개강 회식)", maxlength: "40", autocomplete: "off", "aria-label": "안건" }) as HTMLInputElement;
		const body = el("input", { placeholder: "정한 것", maxlength: "80", autocomplete: "off", "aria-label": "정한 것" }) as HTMLInputElement;
		const due = el("input", { type: "date", class: "due-pick", "aria-label": "마감일 (비우면 7일 뒤)" }) as HTMLInputElement;
		const pick = el("div", { class: "role-pick", role: "group", "aria-label": "맡을 역할" });
		const choices: [Role | null, string][] = [...b.roles.map((r) => [r.code, r.name] as [Role, string]), [null, "기록만"]];
		const paint = () => {
			pick.replaceChildren(...choices.map(([code, name]) => el("button", { type: "button", class: "chip", "aria-pressed": String(v.decRole === code), onclick: () => { v.decRole = code; paint(); due.disabled = code === null; } }, name)));
		};
		paint();
		due.disabled = v.decRole === null;
		let id = clientId();
		const f = el("form", { class: "dec-form" },
			el("p", { class: "ho-h" }, "결정 적기"),
			el("div", { class: "dec-row" }, date, topic), body,
			el("p", { class: "hint" }, "맡을 역할을 고르면 그 역할 할 일이 바로 생겨요"), pick,
			el("div", { class: "dec-row" }, el("label", { class: "rep-set" }, "마감 ", due), el("button", { class: "btn" }, "남기기")));
		f.addEventListener("submit", async (e) => {
			e.preventDefault();
			if (!topic.value.trim() || !body.value.trim()) { api.toast("안건과 정한 것을 적어 주세요"); return; }
			if (v.decRole === undefined) { api.toast("맡을 역할이나 기록만을 골라 주세요"); return; }
			const payload: Record<string, unknown> = { clientId: id, meetingOn: date.value || b.today, topic: topic.value, body: body.value, role: v.decRole };
			if (v.decRole && due.value) payload.due = due.value;
			if (await api.post("decision/add", payload, v.decRole ? `${roleName(v.decRole)} 할 일로 넣었어요` : "기록했어요")) {
				// Saved: empty the decision before anything else, so the same one can't go in twice
				// under a new id if the refresh below fails.
				body.value = "";
				due.value = "";
				id = clientId();
				v.decRole = undefined;
				paint();
				v.decTopic = topic.value;
				v.decDate = date.value;
				v.meetOpen.add(date.value || b.today);
				await api.load();
			}
		});
		return f;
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
		const groups: { id: number | null; name: string }[] = known.map((a) => ({ id: a.id, name: a.name }));
		if (mine.some((t) => t.area == null || !known.some((a) => a.id === t.area))) groups.push({ id: null, name: "기타" });
		const inGroup = (g: { id: number | null }) => (t: Task) => (g.id == null ? t.area == null || !known.some((a) => a.id === t.area) : t.area === g.id);
		// Most urgent first: a late task, then the nearest due date, then nothing open.
		const rank = (g: { id: number | null }) => {
			const o = mine.filter(inGroup(g)).filter((t) => t.status === "open").sort((a, z) => a.due.localeCompare(z.due));
			return [o.length && o[0].due < b.today ? 0 : o.length ? 1 : 2, o[0]?.due ?? "9999"] as const;
		};
		groups.sort((x, y) => { const a = rank(x), z = rank(y); return a[0] - z[0] || a[1].localeCompare(z[1]); });
		const wrap = el("div", { class: "areas" });
		if (!groups.length) wrap.append(el("p", { class: "quiet-empty" }, "아직 정해지지 않았어요"));
		for (const g of groups) {
			const list = mine.filter(inGroup(g));
			const visible = list.filter(shown).sort((a, z) => (a.status === z.status ? a.due.localeCompare(z.due) : a.status === "open" ? -1 : 1));
			const key = `${r}|${g.id ?? "x"}`;
			const head = el("div", { class: "area-head" });
			if (isH && g.id != null && v.renaming === g.id) {
				const input = el("input", { value: g.name, maxlength: "30", "aria-label": "구분 이름", autocomplete: "off" }) as HTMLInputElement;
				const f = el("form", { class: "rename" }, input, el("button", {}, "저장"), el("button", { type: "button", onclick: () => { v.renaming = null; redraw(); } }, "취소"));
				f.addEventListener("submit", async (e) => { e.preventDefault(); if (await api.post("area/rename", { area: g.id, from: g.name, name: input.value }, "이름을 바꿨어요")) { v.renaming = null; await api.load(); } });
				setTimeout(() => input.focus());
				head.append(f);
			} else {
				head.append(isH && g.id != null ? el("h3", {}, el("button", { type: "button", class: "h3-edit", title: "이름 바꾸기", onclick: () => { v.renaming = g.id; redraw(); } }, g.name)) : el("h3", {}, g.name));
				if (can && v.adding !== key) head.append(el("button", { type: "button", class: "head-add", onclick: () => { v.adding = key; redraw(); } }, "+ 할 일"));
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
