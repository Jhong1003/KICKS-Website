// The staff page's 정산 screen (src/lib/staff/settle.js on the server): money I paid for others,
// owed back to me. Only my own settlements come in the board answer (or, for the president,
// those of someone who left the staff); nobody else's. Drawn as text with DOM calls only.
import { splitEven } from "../settle/split.js";

export type Share = { id: number; member: string; name: string | null; cents: number; state: "open" | "paid" | "cancelled" | "removed"; refund: number; rev: number;
	report: { id: number; at: string } | null; rejected: string | null };
export type Settlement = { id: number; title: string; spentOn: string; payNote: string | null; by: string; handedOn: boolean; cancelled: boolean; rev: number; shares: Share[] };
type Person = { id: string; name: string | null };
type Kid = Node | string | null | undefined | false;
type El = (tag: string, attrs?: Record<string, string | boolean | ((e: Event) => void) | undefined>, ...kids: Kid[]) => HTMLElement;
type Api = { post: (path: string, body: unknown, ok?: string) => Promise<false | Record<string, unknown>>; get: (path: string) => Promise<false | Record<string, unknown>>;
	load: () => Promise<void>; toast: (text: string) => void };

/** What this screen keeps between redraws: what is open and what is being typed. */
export type SettleView = {
	open: number | null; adding: boolean; people: Person[] | null; peopleQ: string;
	draft: { id: string; title: string; on: string; note: string; mode: "even" | "each"; total: string; withMe: boolean; picked: string[]; each: Record<string, string> } | null;
	// Each editor keeps the rev it was opened at: once the row has moved on, it is closed, so a
	// value read before someone else's change is never sent again under the new rev.
	edit: { settle: number; rev: number; title: string; on: string; note: string } | null;
	amount: { share: number; rev: number; value: string } | null; refund: { share: number; rev: number; value: string } | null;
	reject: { report: number; reason: string } | null; more: { settle: number; rev: number; picked: string[]; each: Record<string, string> } | null;
};
export const newSettleView = (): SettleView => ({ open: null, adding: false, people: null, peopleQ: "", draft: null, edit: null, amount: null, refund: null, reject: null, more: null });

export const money = (c: number) => `$${(c / 100).toFixed(2)}`;
/** "12", "12.5" or "12.50" dollars → cents; null for anything else or below a cent. */
export function toCents(s: string): number | null {
	const t = s.trim().replace(/^\$/, "").replace(/,/g, "");
	if (!/^\d{1,6}(\.\d{1,2})?$/.test(t)) return null;
	const [d, c = ""] = t.split(".");
	const v = Number(d) * 100 + Number(c.padEnd(2, "0"));
	return v >= 1 ? v : null;
}
const STATE = { open: "안 냄", paid: "받음", cancelled: "취소", removed: "뺌" } as const;
const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;

/**
 * Who owes what from the form: an even split of the total among the people picked (and me,
 * first, so any extra cent is mine), or each amount as typed. Null while something is missing.
 */
export function planShares(d: NonNullable<SettleView["draft"]>): { member: string; cents: number }[] | null {
	if (!d.picked.length) return null;
	if (d.mode === "each") {
		const list = d.picked.map((m) => ({ member: m, cents: toCents(d.each[m] ?? "") }));
		return list.every((x) => x.cents) ? (list as { member: string; cents: number }[]) : null;
	}
	const total = toCents(d.total);
	const parts = total ? splitEven(total, d.picked.length + (d.withMe ? 1 : 0)) : null;
	if (!parts) return null;
	const theirs = d.withMe ? parts.slice(1) : parts;
	return d.picked.map((m, i) => ({ member: m, cents: theirs[i] }));
}

export function settleScreen(ctx: { el: El; api: Api; list: Settlement[]; today: string; me: string; v: SettleView; confirm: () => string | null; arm: (k: string | null) => void;
	clientId: () => string; redraw: () => void; who: (id: string) => string }): Node[] {
	const { el, api, list, v, redraw } = ctx;
	const live = list.filter((s) => !s.cancelled && s.shares.some((h) => h.state === "open"));
	const rest = list.filter((s) => !live.includes(s));
	const waiting = list.reduce((n, s) => n + s.shares.filter((h) => h.report).length, 0);
	const out: Node[] = [el("h1", {}, "정산"),
		el("p", { class: "sub" }, "내가 먼저 낸 돈을 나눠 받는 곳이에요. 동아리 장부와 따로이고, 정산은 만든 사람만 봐요."),
		waiting ? el("p", { class: "settle-wait" }, `송금했다는 신고 ${waiting}건이 확인을 기다려요`) : null,
		v.adding ? addForm() : el("button", { type: "button", class: "btn settle-new", onclick: () => { v.adding = true; loadPeople(); redraw(); } }, "+ 새 정산")].filter(Boolean) as Node[];
	if (list.some((s) => s.handedOn)) out.push(el("p", { class: "hint" }, "운영진 역할이 끝난 사람의 정산은 회장이 맡아요. '넘겨받음'으로 표시돼요."));
	out.push(list.length ? el("ul", { class: "settle-list" }, ...[...live, ...rest].map(row)) : el("p", { class: "quiet-empty" }, "아직 정산이 없어요"));
	return out;

	async function loadPeople() {
		if (v.people) return;
		const r = await api.get("settle/people");
		if (r) { v.people = r.people as Person[]; redraw(); }
	}
	function input(attrs: Record<string, string>, value: string, set: (x: string) => void) {
		const i = el("input", { ...attrs, value, autocomplete: "off" }) as HTMLInputElement;
		i.addEventListener("input", () => set(i.value));
		return i;
	}
	/** The people picker: search, tick, and (each) an amount per person. */
	function picker(picked: string[], each: Record<string, string> | null, exclude: Set<string>, touch: () => void, after: () => void) {
		const q = input({ type: "search", placeholder: "이름 찾기", "aria-label": "사람 찾기" }, v.peopleQ, (x) => { v.peopleQ = x; filter(); });
		const rows = (v.people ?? []).filter((p) => !exclude.has(p.id)).map((p) => {
			const box = el("input", { type: "checkbox", checked: picked.includes(p.id) }) as HTMLInputElement;
			box.addEventListener("change", () => {
				const at = picked.indexOf(p.id);
				if (box.checked && at < 0) picked.push(p.id);
				if (!box.checked && at >= 0) picked.splice(at, 1);
				touch(); after();
			});
			const li = el("li", {}, el("label", {}, box, " ", p.name ?? "지난 회원"),
				each && picked.includes(p.id) ? input({ inputmode: "decimal", placeholder: "0.00", class: "settle-amt", "aria-label": `${p.name} 금액` }, each[p.id] ?? "", (x) => { each[p.id] = x; touch(); sum(); }) : null);
			li.dataset.q = (p.name ?? "").toLowerCase();
			return li;
		});
		const ul = el("ul", { class: "settle-people" }, ...rows);
		const filter = () => { const t = v.peopleQ.trim().toLowerCase(); for (const li of ul.querySelectorAll<HTMLElement>("li")) li.hidden = !!t && !(li.dataset.q ?? "").includes(t) && !(li.querySelector("input") as HTMLInputElement).checked; };
		filter();
		const total = el("p", { class: "hint settle-sum" });
		const sum = () => { if (!each) return; const c = picked.map((m) => toCents(each[m] ?? "")); total.textContent = c.every((x) => x) ? `합계 ${money(c.reduce((a: number, x) => a + (x ?? 0), 0))} · ${picked.length}명` : `${picked.length}명 · 금액을 모두 적어 주세요`; };
		sum();
		return v.people ? el("div", { class: "settle-pick" }, q, ul, each ? total : null) : el("p", { class: "hint" }, "명단을 불러오는 중…");
	}

	function addForm() {
		const d = (v.draft ??= { id: ctx.clientId(), title: "", on: ctx.today, note: "", mode: "even", total: "", withMe: true, picked: [], each: {} });
		const touch = () => { d.id = ctx.clientId(); };
		const preview = el("p", { class: "hint settle-sum" });
		const show = () => {
			const plan = planShares(d);
			if (!d.picked.length) { preview.textContent = "받을 사람을 골라 주세요"; return; }
			if (!plan) { preview.textContent = d.mode === "even" ? "총액을 적어 주세요" : "금액을 모두 적어 주세요"; return; }
			const sum = plan.reduce((a, x) => a + x.cents, 0), counts = new Map<number, number>();
			for (const x of plan) counts.set(x.cents, (counts.get(x.cents) ?? 0) + 1);
			preview.textContent = `${[...counts].map(([c, n]) => `${money(c)} × ${n}명`).join(", ")} · 받을 돈 ${money(sum)}`;
		};
		const mode = (m: "even" | "each", label: string) => {
			const r = el("input", { type: "radio", name: "settle-mode", checked: d.mode === m }) as HTMLInputElement;
			r.addEventListener("change", () => { d.mode = m; touch(); redraw(); });
			return el("label", { class: "settle-mode" }, r, " ", label);
		};
		const withMe = el("input", { type: "checkbox", checked: d.withMe }) as HTMLInputElement;
		withMe.addEventListener("change", () => { d.withMe = withMe.checked; touch(); show(); });
		const form = el("form", { class: "settle-form" },
			el("p", { class: "label" }, "새 정산"),
			el("div", { class: "settle-row" },
				input({ maxlength: "40", placeholder: "무엇 (예: 1/10 회식)", "aria-label": "제목" }, d.title, (x) => { d.title = x; touch(); }),
				input({ type: "date", max: ctx.today, class: "due-pick", "aria-label": "쓴 날" }, d.on, (x) => { d.on = x; touch(); })),
			input({ maxlength: "100", placeholder: "보낼 곳 (예: Venmo @아이디) · 선택", "aria-label": "보낼 곳" }, d.note, (x) => { d.note = x; touch(); }),
			el("div", { class: "settle-row" }, mode("even", "총액을 똑같이"), mode("each", "사람마다 금액")),
			d.mode === "even" ? el("div", { class: "settle-row" },
				input({ inputmode: "decimal", placeholder: "총액 (예: 120.00)", "aria-label": "총액" }, d.total, (x) => { d.total = x; touch(); show(); }),
				el("label", {}, withMe, " 나도 같이 (내 몫은 빼고 받기)")) : null,
			picker(d.picked, d.mode === "each" ? d.each : null, new Set([ctx.me]), touch, d.mode === "each" ? redraw : show),
			preview,
			el("div", { class: "settle-row" }, el("button", { class: "btn" }, "만들기"),
				el("button", { type: "button", class: "x", onclick: () => { v.adding = false; v.draft = null; redraw(); } }, "닫기")));
		show();
		form.addEventListener("submit", async (e) => {
			e.preventDefault();
			const plan = planShares(d);
			if (!d.title.trim()) { api.toast("무엇에 쓴 돈인지 적어 주세요"); return; }
			if (!d.on) { api.toast("쓴 날을 골라 주세요"); return; }
			if (!plan) { show(); api.toast(preview.textContent ?? ""); return; }
			const sent = d.id;
			const r = await api.post("settle/add", { clientId: d.id, title: d.title, spentOn: d.on, payNote: d.note.trim() || null, shares: plan }, "정산을 만들었어요");
			if (r) {
				if (v.draft?.id === sent) { v.draft = null; v.adding = false; v.open = r.id as number; }
				await api.load();
			}
		});
		return form;
	}

	function row(s: Settlement) {
		const live = s.shares.filter((h) => h.state !== "removed");
		const owed = live.filter((h) => h.state === "open" || h.state === "paid").reduce((a, h) => a + h.cents, 0);
		const got = live.filter((h) => h.state === "paid").reduce((a, h) => a + h.cents - h.refund, 0);
		const reports = s.shares.filter((h) => h.report).length, opened = v.open === s.id;
		return el("li", { class: `settle${opened ? " settle--open" : ""}${s.cancelled ? " settle--off" : ""}` },
			el("button", { type: "button", class: "m-row", "aria-expanded": String(opened), onclick: () => { v.open = opened ? null : s.id; v.edit = v.amount = v.refund = v.reject = v.more = null; redraw(); } },
				el("span", { class: "m-title" }, s.title, el("span", { class: "m-by" }, [md(s.spentOn), s.cancelled ? "취소됨" : "", s.handedOn ? `넘겨받음 · ${ctx.who(s.by)}` : ""].filter(Boolean).join(" · "))),
				el("span", { class: "m-side" }, reports ? el("span", { class: "late-dot todo-dot", title: "송금 신고" }) : null, `${money(got)} / ${money(owed)}`)),
			opened ? body(s) : null);
	}

	function body(s: Settlement) {
		const k = (x: string) => `settle:${x}`;
		if (v.edit?.settle === s.id && v.edit.rev !== s.rev) v.edit = null;
		if (v.more?.settle === s.id && v.more.rev !== s.rev) v.more = null;
		const twice = (key: string, label: string, armedLabel: string, run: () => Promise<unknown>) => {
			const armed = ctx.confirm() === k(key);
			return el("button", { type: "button", class: `memo-act${armed ? " armed" : ""}`, onclick: async () => {
				if (!armed) { ctx.arm(k(key)); return; }
				ctx.arm(null); await run();
			} }, armed ? armedLabel : label);
		};
		const after = async (r: false | Record<string, unknown>) => { if (r) { v.amount = v.refund = v.reject = null; await api.load(); } };
		const share = (h: Share) => {
			const name = h.name ?? "지난 회원";
			if (v.amount?.share === h.id && v.amount.rev !== h.rev) v.amount = null;
			if (v.refund?.share === h.id && v.refund.rev !== h.rev) v.refund = null;
			const acts: Kid[] = [];
			if (!s.cancelled && h.state === "open") {
				acts.push(el("button", { type: "button", class: "memo-act", onclick: async () => after(await api.post("settle/pay", { share: h.id, rev: h.rev }, `${name} 받음`)) }, "받았어요"));
				if (!h.report) {
					acts.push(el("button", { type: "button", class: "memo-act", onclick: () => { v.amount = { share: h.id, rev: h.rev, value: (h.cents / 100).toFixed(2) }; redraw(); } }, "금액"));
					acts.push(twice(`rm:${h.id}`, "빼기", "한 번 더 누르면 빼기", async () => after(await api.post("settle/remove", { share: h.id, rev: h.rev }, `${name} 뺐어요`))));
				}
			}
			if (h.state === "paid") {
				acts.push(el("button", { type: "button", class: "memo-act", onclick: () => { v.refund = { share: h.id, rev: h.rev, value: (h.refund / 100).toFixed(2) }; redraw(); } }, "환불"));
				if (!h.refund) acts.push(twice(`un:${h.id}`, "확인 취소", "한 번 더 누르면 취소", async () => after(await api.post("settle/unpay", { share: h.id, rev: h.rev }, "확인을 취소했어요"))));
			}
			const lines: Kid[] = [];
			if (h.report) {
				lines.push(el("p", { class: "settle-report" }, `${md(h.report.at.slice(0, 10))} 송금했다고 알렸어요. 들어왔으면 '받았어요', 아니면 반려해 주세요.`,
					el("button", { type: "button", class: "memo-act", onclick: () => { v.reject = { report: h.report!.id, reason: "" }; redraw(); } }, "반려")));
			}
			if (h.rejected) lines.push(el("p", { class: "hint" }, `반려함: ${h.rejected}`));
			if (v.amount?.share === h.id) lines.push(small(v.amount.value, (x) => { v.amount!.value = x; }, "새 금액", "바꾸기", async (c) => after(await api.post("settle/amount", { share: h.id, rev: h.rev, cents: c }, "금액을 바꿨어요"))));
			if (v.refund?.share === h.id) lines.push(small(v.refund.value, (x) => { v.refund!.value = x; }, `돌려준 돈 (최대 ${money(h.cents)}, 0 = 환불 없음)`, "저장", async (c) => after(await api.post("settle/refund", { share: h.id, rev: h.rev, cents: c }, "환불을 적었어요")), true));
			if (h.report && v.reject?.report === h.report.id) {
				const reason = input({ maxlength: "80", placeholder: "반려 이유 (본인에게 보여요)", "aria-label": "반려 이유" }, v.reject.reason, (x) => { v.reject!.reason = x; });
				const f = el("form", { class: "inline-add" }, reason, el("button", {}, "반려"), el("button", { type: "button", class: "x", onclick: () => { v.reject = null; redraw(); } }, "닫기"));
				f.addEventListener("submit", async (e) => { e.preventDefault(); if (!v.reject?.reason.trim()) return; after(await api.post("settle/reject", { report: h.report!.id, reason: v.reject.reason }, "반려했어요")); });
				lines.push(f);
			}
			return el("li", { class: `settle-share settle-share--${h.state}` },
				el("div", { class: "settle-line" }, el("span", { class: "settle-name" }, name), el("span", { class: "settle-c" }, money(h.cents)),
					el("span", { class: "settle-st" }, h.state === "paid" ? `✓ ${STATE.paid}` : STATE[h.state], h.refund ? ` · 환불 ${money(h.refund)}` : "", h.report ? " · 송금 신고" : ""),
					el("span", { class: "memo-acts" }, ...acts)),
				...lines);
		};
		const parts: Kid[] = [
			s.payNote ? el("p", { class: "hint" }, `보낼 곳: ${s.payNote}`) : null,
			el("ul", { class: "settle-shares" }, ...s.shares.filter((h) => h.state !== "removed").map(share)),
		];
		if (!s.cancelled) {
			if (v.more?.settle === s.id) parts.push(moreForm(s));
			else if (v.edit?.settle === s.id) parts.push(editForm(s));
			else parts.push(el("div", { class: "settle-foot" },
				el("button", { type: "button", class: "m-link", onclick: () => { v.more = { settle: s.id, rev: s.rev, picked: [], each: {} }; loadPeople(); redraw(); } }, "+ 사람 추가"),
				el("button", { type: "button", class: "m-link", onclick: () => { v.edit = { settle: s.id, rev: s.rev, title: s.title, on: s.spentOn, note: s.payNote ?? "" }; redraw(); } }, "정보 고치기"),
				twice(`cancel:${s.id}`, "정산 취소", "한 번 더 누르면 취소 (받은 돈은 그대로)", async () => { if (await api.post("settle/cancel", { settle: s.id, rev: s.rev }, "정산을 취소했어요")) await api.load(); })));
		}
		return el("div", { class: "settle-body" }, ...parts);
	}

	function small(value: string, set: (x: string) => void, label: string, button: string, run: (cents: number) => Promise<unknown>, zero = false) {
		const i = input({ inputmode: "decimal", class: "settle-amt", "aria-label": label, placeholder: label }, value, set);
		const f = el("form", { class: "inline-add" }, i, el("button", {}, button), el("button", { type: "button", class: "x", onclick: () => { v.amount = v.refund = null; redraw(); } }, "닫기"));
		f.addEventListener("submit", async (e) => {
			e.preventDefault();
			const c = zero && /^\s*\$?0*(\.0*)?\s*$/.test(i.value) ? 0 : toCents(i.value);
			if (c == null) { api.toast("금액을 다시 확인해 주세요 (예: 12.50)"); return; }
			await run(c);
		});
		return f;
	}
	function editForm(s: Settlement) {
		const d = v.edit!;
		const f = el("form", { class: "settle-form" },
			el("div", { class: "settle-row" }, input({ maxlength: "40", "aria-label": "제목" }, d.title, (x) => { d.title = x; }),
				input({ type: "date", max: ctx.today, class: "due-pick", "aria-label": "쓴 날" }, d.on, (x) => { d.on = x; })),
			input({ maxlength: "100", placeholder: "보낼 곳 · 선택", "aria-label": "보낼 곳" }, d.note, (x) => { d.note = x; }),
			el("div", { class: "settle-row" }, el("button", { class: "btn" }, "저장"), el("button", { type: "button", class: "x", onclick: () => { v.edit = null; redraw(); } }, "닫기")));
		f.addEventListener("submit", async (e) => {
			e.preventDefault();
			if (await api.post("settle/edit", { settle: s.id, rev: s.rev, title: d.title, spentOn: d.on, payNote: d.note.trim() || null })) { v.edit = null; await api.load(); }
		});
		return f;
	}
	function moreForm(s: Settlement) {
		const d = v.more!;
		const f = el("form", { class: "settle-form" }, el("p", { class: "label" }, "사람 추가 (사람마다 금액)"),
			picker(d.picked, d.each, new Set([s.by, ...s.shares.filter((h) => h.state !== "removed").map((h) => h.member)]), () => {}, () => redraw()),
			el("div", { class: "settle-row" }, el("button", { class: "btn" }, "추가"), el("button", { type: "button", class: "x", onclick: () => { v.more = null; redraw(); } }, "닫기")));
		f.addEventListener("submit", async (e) => {
			e.preventDefault();
			const shares = d.picked.map((m) => ({ member: m, cents: toCents(d.each[m] ?? "") }));
			if (!shares.length || shares.some((x) => !x.cents)) { api.toast("사람을 고르고 금액을 모두 적어 주세요"); return; }
			const r = await api.post("settle/share-add", { settle: s.id, rev: d.rev, shares }, "");
			if (r) { api.toast(r.added ? `${r.added}명 추가했어요` : "이미 모두 들어 있어요"); v.more = null; await api.load(); }
		});
		return f;
	}
}
