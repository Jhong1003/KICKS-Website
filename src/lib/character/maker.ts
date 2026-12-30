// The 내 캐릭터 만들기 screen on /my/ (#character): pick the parts of the face and what is worn, see the
// whole character change, save it, or delete it. What can be picked is parts.js and outfit.js; the
// drawing is draw.ts; the page passes in how to save and delete (src/pages/my.astro). Everything is
// set as text, in both languages. The armband is offered only where the server says it may be worn.
// The uniform isn't picked: everyone is drawn in what their team wears now, as the server says.
// Until someone has saved a character, three to start from are offered at the top (STARTS in parts.js).
// A member with a hand-drawn original also gets a switch between that and the parts, and picks what is
// worn on each; whichever they save last is the one shown.
import { COVERS_BROWS, FIRST, KINDS, sameLook, STARTS } from "./parts.js";
import { dress, isVest, KITS, sameWorn, WEAR, wornOf } from "./outfit.js";
import { paint, type Dressed, type Look, type Original, type Picture, type Uniform, type Worn } from "./draw";
import { SWATCH } from "./hair.js";
import { SKINS } from "./skin.js";
import "../../styles/character.css";

/** ok · changed (someone else signed in here: the page asks again who this is) · failed (try again). */
export type Answer = "ok" | "changed" | "failed";
/** What a save keeps: the picked parts with what was picked to wear, or what is worn on the original. */
export type Keep = { look: Look } | { original: Worn };
type Mode = "original" | "parts";
type Tools = {
	both: (en: string, ko: string) => Node;
	save: (key: string, keep: Keep) => Promise<Answer>;
	remove: (key: string) => Promise<Answer>;
	/** Leave for another My KICKS screen. */
	go: (tab: string) => void;
};
type Tab = keyof Look;
type Kind = { id: Tab; en: string; ko: string; items: string[][] };
const parts = KINDS as unknown as Kind[], first = FIRST as unknown as Look, starts = STARTS as unknown as Look[];
// The tabs come in two groups: the face, and what is worn (all there is to pick on an original).
const clothes: Kind[] = [...WEAR as unknown as Kind[], { id: "number", en: "Number", ko: "등번호", items: [] },
	{ id: "band", en: "Armband", ko: "완장", items: [["on", "With the armband", "주장 완장 있음"], ["off", "Without", "없음"]] }];
const kinds = [...parts, ...clothes];
// The hair colours are picked above the hair, not in a tab of their own.
const inTab = (k: Kind) => k.id !== "dye";
const isWear = (id: Tab) => clothes.some((k) => k.id === id);
// The part of the drawing each choice shows, and the two pictures at the top: the whole character, and up close what the open tab is about.
const CROP: Partial<Record<Tab, Picture["box"]>> = { face: [196, 300, 570, 450], hair: [131, 30, 700, 690], eye: [275, 365, 420, 200], brow: [275, 340, 420, 200], mouth: [350, 500, 270, 150], glasses: [215, 345, 540, 270],
	socks: [262, 1312, 226, 204], boots: [204, 1474, 232, 158], ears: [222, 456, 200, 170], band: [430, 680, 390, 300] };
const WIDE = ["eye", "brow", "mouth", "glasses", "band"];
const FULL: Picture["box"] = [150, 40, 663, 1590], BUST: Picture["box"] = [130, 30, 703, 760], CHEST: Picture["box"] = [130, 640, 703, 760], LEGS: Picture["box"] = [130, 872, 703, 760];
const CLOSE: Partial<Record<Tab, Picture["box"]>> = { number: CHEST, band: CHEST, socks: LEGS, boots: LEGS };

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, string> = {}, ...kids: (Node | string)[]) {
	const node = document.createElement(tag);
	for (const [k, v] of Object.entries(props)) node.setAttribute(k, v);
	node.append(...kids);
	return node;
}

export function makeMaker(pane: HTMLElement, { both, save, remove, go }: Tools) {
	let key = "", saved: Look | null = null, look: Look = { ...first }, tab: Tab = "face";
	let armband = false; // may wear the captain's armband: the server says
	let linked = false; // to a league player: what is saved shows on their public player page at once
	let uniform: Uniform & { team: string | null } = { kit: "white", vest: null, team: null }; // their team's
	// The original, as saved and as on screen; null for everyone who has none.
	let theirs: (Original & { shown: boolean }) | null = null, worn: Original | null = null, mode: Mode = "parts";
	let busy = false, drawing = 0, armed = false, asking = false, act: (() => void) | null = null;
	const last: Record<"face" | "wear", Tab> = { face: "face", wear: "socks" }; // the tab each group was left on
	const kindOf = (id: string) => kinds.find((k) => k.id === id)!;
	const nameOf = (kind: Kind, code: string) => kind.items.find(([c]) => c === code)!;
	const savedMode = (): Mode => (theirs?.shown ? "original" : "parts");
	const otherLook = () => !sameLook(look, saved ?? first), otherWorn = () => Boolean(worn && theirs) && !sameWorn(worn!, theirs!);
	/** Something on screen that saving would keep: any look of someone with none saved counts only once touched. What was changed on the side not shown waits there. */
	const unsaved = () => (mode === "original" ? otherWorn() : otherLook()) || mode !== savedMode();
	const isSaved = () => Boolean(mode === "original" ? theirs : saved) && !unsaved();
	const onScreen = () => (mode === "original" ? worn! : look);
	const dressed = (l: Look | Original, as: Uniform = uniform) => dress(l, as) as Dressed;
	/** One thing changed on the character on screen. */
	const put = (change: Partial<Look>) => { if (mode === "original") worn = { ...worn!, ...change as Partial<Worn> }; else look = { ...look, ...change }; quiet(); draw(); };
	/** The two switches: radio buttons like the parts. */
	const choice = (name: string, value: string, label: Node, pick: () => void) => {
		const input = el("input", { type: "radio", name, value });
		input.addEventListener("change", pick);
		return el("label", { class: "mk-side" }, input, el("span", {}, el("b", {}, label)));
	};

	const bust = el("canvas", { class: "mk-bust" }), full = el("canvas", { class: "mk-full" });
	const now = el("p", { class: "visually-hidden", id: "mk-now" });
	const tabs = el("div", { class: "mk-tabs", role: "tablist", "aria-labelledby": "mk-tabs-name" });
	const note = el("p", { class: "mk-note" }, both("This hair covers the eyebrows, so they are shown here without it.", "지금 고른 머리는 앞머리가 눈썹을 가려요. 여기서는 머리를 빼고 보여 드려요."));
	const grid = el("div", { class: "mk-grid", role: "radiogroup" });
	/** A round colour to pick by, for skin and hair. */
	const swatch = (colour: string) => el("i", { style: `--swatch: ${colour}` });
	const dyes = el("div", { class: "mk-dyes", role: "radiogroup", "aria-labelledby": "mk-dyes-name" }, el("span", { class: "visually-hidden", id: "mk-dyes-name" }, both("Hair color", "머리 색")),
		...kindOf("dye").items.map(([code, en, ko]) => {
			const input = el("input", { type: "radio", name: "mk-dye", value: code });
			input.addEventListener("change", () => put({ dye: code }));
			return el("label", { class: "mk-item" }, input, el("span", {}, swatch((SWATCH as Record<string, string>)[code]), el("b", {}, both(en, ko))));
		}));
	const del = el("button", { type: "button", class: "mk-del" });
	const digits = el("input", { type: "text", inputmode: "numeric", maxlength: "2", autocomplete: "off", id: "mk-number" });
	digits.addEventListener("input", () => { digits.value = digits.value.replace(/\D/g, ""); put({ number: digits.value === "" ? null : Number(digits.value) }); });
	const none = el("button", { type: "button", class: "mk-btn" }, both("No number", "번호 없음"));
	none.addEventListener("click", () => put({ number: null }));
	const numbers = el("div", { class: "mk-number" }, el("label", { for: "mk-number" }, both("Your number, 0 to 99", "등번호 (0~99)")), el("div", {}, digits, none),
		el("p", { class: "my-muted mk-where" }));
	const team = el("p", { class: "mk-team" }); // what they wear, and that it isn't picked here
	const panel = el("section", { class: "mk-pane", role: "tabpanel", id: "mk-panel" }, note, team, dyes, grid, numbers, del);
	const groups = el("div", { class: "mk-groups", role: "radiogroup", "aria-labelledby": "mk-groups-name" }, el("span", { class: "visually-hidden", id: "mk-groups-name" }, both("What to change", "무엇을 바꿀지")),
		...([["face", "Face", "얼굴"], ["wear", "Outfit", "옷"]] as const).map(([id, en, ko]) => choice("mk-group", id, both(en, ko), () => open(last[id]))));
	const sides = el("div", { class: "mk-sides", role: "radiogroup", "aria-labelledby": "mk-sides-name" },
		...([["original", "Original", "원본"], ["parts", "Made from parts", "조합형"]] as const).map(([id, en, ko]) => choice("mk-mode", id, both(en, ko), () => { mode = id; armed = false; quiet(); draw(); })));
	const switcher = el("div", {}, el("span", { class: "visually-hidden", id: "mk-sides-name" }, both("Which character to show", "보여 줄 캐릭터")), sides);
	// Three characters to start from, for someone who has none yet.
	const begin = el("div", { class: "mk-starts", role: "group", "aria-labelledby": "mk-starts-name" }, el("span", { id: "mk-starts-name" }, both("Start from", "여기서 시작해요")),
		...starts.map((s, i) => {
			const b = el("button", { type: "button" }, el("canvas"), el("b", {}, "ABC"[i]));
			b.addEventListener("click", () => { if (!sameLook(look, s)) change({ ...s }, `Character ${"ABC"[i]}.`, `캐릭터 ${"ABC"[i]}로 바꿨어요.`); });
			return b;
		}));
	const line = el("p", { role: "status" }), extra = el("button", { type: "button" }), say = el("div", { class: "mk-say" }, line, extra);
	const button = (cls: string, en: string, ko: string, act: () => void) => {
		const b = el("button", { type: "button", class: `mk-btn${cls}` }, both(en, ko));
		b.addEventListener("click", act);
		return b;
	};
	const keep = button(" is-main", "Save", "저장", () => void keepIt());
	const back = el("button", { type: "button", class: "mk-back" }, el("span", { "aria-hidden": "true" }, "‹ "), both("My KICKS home", "My KICKS 홈"));
	back.addEventListener("click", () => leave("home"));
	const title = el("h1", { class: "my-h1", tabindex: "-1" }, both("Make my character", "내 캐릭터 만들기"));
	const seen = el("p", { class: "my-muted" }); // where it shows once saved: said before anyone saves
	const root = el("div", { class: "mk" },
		el("header", { class: "mk-head" }, back, title, seen, begin),
		el("div", { class: "mk-body" },
			el("div", { class: "mk-top" },
				el("div", { class: "mk-stage", role: "img", "aria-labelledby": "mk-now" }, bust, full), now,
				groups, el("span", { class: "visually-hidden", id: "mk-tabs-name" }, both("Parts to pick", "고를 부품")), tabs),
			panel),
		el("div", { class: "mk-bar" }, say, el("div", { class: "mk-buttons" },
			button(" is-parts", "Surprise me", "무작위로", shuffle), button(" is-parts", "Start over", "처음으로", () => change({ ...first }, "Back to the first look.", "처음 모습으로 바꿨어요.")), keep)));

	// ---------- the line above the buttons ----------
	extra.addEventListener("click", () => act?.());
	function tell(en: string, ko: string, more?: { en: string; ko: string; act: () => void }) {
		line.replaceChildren(both(en, ko));
		extra.hidden = !more;
		extra.replaceChildren(...(more ? [both(more.en, more.ko)] : []));
		act = more?.act ?? null;
		asking = false;
		say.hidden = false;
	}
	function quiet() { say.hidden = true; line.replaceChildren(); act = null; asking = false; }

	// ---------- drawing ----------
	/** What is picked in a tab, as its code. */
	const picked = (id: Tab) => { const v = onScreen()[id as keyof Worn]; return typeof v === "boolean" ? (v ? "on" : "off") : String(v ?? ""); };
	const offered = (k: Kind) => (k.id !== "band" || armband) && (mode === "parts" || isWear(k.id));
	function summary() {
		// On a vest: the number it has, and the picked one as what it is, for a uniform.
		const vest = isVest(uniform.kit), wears = KITS[uniform.kit as keyof typeof KITS], given = vest && uniform.vest !== null;
		const words = (i: 1 | 2) => [...(mode === "original" ? [["the original", "원본"][i - 1]] : []), [`${wears.en}${given ? `, number ${uniform.vest}` : ""}`, `${wears.ko}${given ? ` ${uniform.vest}번` : ""}`][i - 1], ...kinds.filter(offered).map((k) => {
			if (k.id === "number") return onScreen().number === null ? [vest ? "no uniform number" : "no number", `${vest ? "유니폼 " : ""}등번호 없음`][i - 1] : `${[vest ? "uniform number" : "number", `${vest ? "유니폼 " : ""}등번호`][i - 1]} ${onScreen().number}`;
			if (k.id === "band") return onScreen().band ? ["captain's armband", "주장 완장 있음"][i - 1] : ["no armband", "주장 완장 없음"][i - 1];
			return picked(k.id) === "none" ? [`no ${k.en.toLowerCase()}`, `${k.ko} 없음`][i - 1] : `${[k.en, k.ko][i - 1]} ${nameOf(k, picked(k.id))[i]}`;
		})].join(", ");
		return both(`Your character: ${words(1)}`, `지금 캐릭터: ${words(2)}`);
	}
	function drawChoices() {
		const kind = kindOf(tab), crop = CROP[tab], number = tab === "number";
		grid.hidden = number;
		numbers.hidden = !number;
		dyes.hidden = tab !== "hair";
		for (const input of dyes.querySelectorAll("input")) input.checked = look.dye === input.value;
		team.hidden = !isWear(tab);
		const vest = isVest(uniform.kit);
		team.replaceChildren(uniform.team ? both(`You wear the ${uniform.team} ${vest ? "vest" : "uniform"}. It follows your team.`, `${uniform.team} ${vest ? "조끼를" : "유니폼을"} 입고 있어요. 팀이 바뀌면 옷도 바뀌어요.`)
			: both("You wear the white uniform until you have a team.", "팀이 생기기 전에는 흰색 유니폼을 입어요."));
		if (number) {
			// Not while it is being typed: "0" on the way to "07" stays as it is.
			if (digits.value === "" || Number(digits.value) !== onScreen().number) digits.value = picked("number");
			none.setAttribute("aria-pressed", String(onScreen().number === null));
			numbers.querySelector(".mk-where")!.replaceChildren(vest ? both("The number on your vest stays as it is. The one you pick here is for the uniforms, from the next league on. The big picture shows it on a white one.", "지금 입은 조끼의 번호는 정해져 있어요. 여기서 고른 번호는 다음 리그 유니폼부터 나와요. 큰 그림은 흰색 유니폼에 넣어 본 모습이에요.")
				: both("It goes on the shirt and the shorts.", "상의와 바지에 들어가요."));
			return;
		}
		if (grid.dataset.kind !== tab) {
			grid.dataset.kind = tab;
			grid.classList.toggle("is-wide", WIDE.includes(tab));
			grid.setAttribute("aria-labelledby", `mk-tab-${tab}`);
			grid.replaceChildren(...kind.items.map(([code, en, ko]) => {
				const input = el("input", { type: "radio", name: "mk-part", value: code });
				const pic = crop ? el("canvas", { style: `aspect-ratio: ${crop[2]} / ${crop[3]}` }) : swatch((SKINS as Record<string, string[][] | null>)[code]?.[0][0] ?? "#fdc092");
				const id = tab;
				input.addEventListener("change", () => put(having(id, code)));
				return el("label", { class: "mk-item" }, input, el("span", {}, pic, el("b", {}, both(en, ko))));
			}));
		}
		for (const input of grid.querySelectorAll("input")) input.checked = picked(tab) === input.value;
	}
	/** A tab's choice as a change to the character. */
	const having = (id: Tab, code: string): Partial<Look> => ({ [id]: id === "band" ? code === "on" : code });
	/** Whether the screen is out: a drawing needs its width. */
	const out = () => root.isConnected && root.getClientRects().length > 0;
	function draw() {
		const original = mode === "original";
		if (!offered(kindOf(tab))) tab = isWear(tab) || original ? "socks" : "face";
		last[isWear(tab) ? "wear" : "face"] = tab;
		const turn = ++drawing, bare = tab === "brow" && COVERS_BROWS.includes(look.hair), crop = CROP[tab];
		// Nothing about an original is on the page of someone who has none.
		if (!worn) switcher.remove();
		else if (!switcher.isConnected) seen.after(switcher);
		groups.hidden = original;
		root.classList.toggle("is-original", original);
		for (const input of root.querySelectorAll<HTMLInputElement>(".mk-side input")) input.checked = [mode, isWear(tab) ? "wear" : "face"].includes(input.value);
		// The tabs of this group. Built again only when they change, so the one with the focus stays.
		const shown = kinds.filter((k) => inTab(k) && offered(k) && isWear(k.id) === isWear(tab));
		if ([...tabs.children].map((b) => (b as HTMLElement).dataset.kind).join() !== shown.map((k) => k.id).join()) tabs.replaceChildren(...shown.map((k) => buttons.get(k.id)!));
		for (const b of tabs.children as HTMLCollectionOf<HTMLElement>) {
			const on = b.dataset.kind === tab;
			b.setAttribute("aria-selected", String(on));
			b.tabIndex = on ? 0 : -1;
		}
		panel.setAttribute("aria-labelledby", `mk-tab-${tab}`);
		note.hidden = !bare;
		drawChoices();
		begin.hidden = original || Boolean(saved);
		[...begin.querySelectorAll("button")].forEach((b, i) => b.setAttribute("aria-pressed", String(sameLook(look, starts[i]))));
		now.replaceChildren(summary());
		seen.replaceChildren(linked ? both("Once saved, it shows on the player pages too.", "저장하면 선수 페이지에도 보여요.")
			: both("Once saved, it shows on the player pages too, as soon as your account is linked to your player.", "저장하면, 계정이 선수와 연결된 뒤부터 선수 페이지에도 보여요."));
		const done = isSaved();
		keep.replaceChildren(busy ? both("Saving…", "저장 중…") : done ? both("Saved", "저장됨") : both("Save", "저장"));
		keep.setAttribute("aria-disabled", String(busy || done));
		del.hidden = !saved || original;
		del.replaceChildren(armed ? both("Tap again to delete it", "한 번 더 누르면 지워요") : both("Delete my character", "내 캐릭터 지우기"));
		if (!out()) return;
		const failed = () => { if (turn === drawing) tell("Couldn't load the pictures.", "그림을 불러오지 못했어요.", { en: "Try again", ko: "다시 시도", act: () => { quiet(); draw(); } }); };
		const still = () => turn === drawing;
		// The character first, then the choices: on a slow connection something shows early.
		// The number is picked for a uniform: up close it is shown on one, also while the team wears a vest.
		const close = dressed(onScreen() as Look | Original, tab === "number" && isVest(uniform.kit) ? { kit: "white", vest: null } : uniform);
		const stage = paint([{ canvas: bust, look: close, box: CLOSE[tab] ?? BUST, width: 330 }, { canvas: full, look: dressed(onScreen() as Look | Original), box: FULL, width: 190 }], still);
		const more = () => paint(begin.hidden ? [] : [...begin.querySelectorAll("canvas")].map((canvas, i) => ({ canvas, look: dressed(starts[i]), box: CROP.hair!, width: 64 })), still);
		const choices = () => crop && paint([...grid.querySelectorAll<HTMLElement>(".mk-item")].map((item) => ({ canvas: item.querySelector("canvas")!, box: crop,
			look: dressed({ ...onScreen(), ...having(tab, item.querySelector("input")!.value) } as Look | Original), width: item.clientWidth || 160, bare })), still);
		if (stage) stage.then(() => (still() ? more() : undefined)).then(() => (still() ? choices() : undefined)).catch(failed);
		else Promise.resolve(more()).then(() => (still() ? choices() : undefined)).catch(failed);
	}

	// ---------- the buttons ----------
	/** A whole new look at once, with a way back. */
	function change(to: Look, en: string, ko: string) {
		const before = look;
		look = to;
		tell(en, ko, { en: "Undo", ko: "되돌리기", act: () => { look = { ...before, band: before.band && armband }; quiet(); draw(); } }); // a captain no more, meanwhile: without it
		draw();
	}
	/** The number and the armband are the member's own. Half are without glasses, and half with black hair. */
	function shuffle() {
		let next: Look;
		do {
			next = { ...look, ...Object.fromEntries([...parts, ...WEAR as unknown as Kind[]].map((k) => [k.id, k.items[Math.floor(Math.random() * k.items.length)][0]])) };
			if (Math.random() < 0.5) next.glasses = "none";
			if (Math.random() < 0.5) next.dye = "black";
		} while (sameLook(next, look));
		change(next, "Mixed at random.", "무작위로 바꿨어요.");
	}
	/** One request at a time; what is picked meanwhile stays on screen, still to be saved. */
	async function send(run: () => Promise<Answer>, ok: () => void, again: () => void) {
		if (busy) return;
		busy = true; armed = false;
		quiet(); draw();
		const mine = key, answer = await run();
		busy = false;
		if (mine !== key) return draw(); // someone else's screen by now
		if (answer === "ok") ok();
		else if (answer === "failed") tell("That didn't go through. Please try again.", "처리하지 못했어요. 다시 눌러 주세요.", { en: "Try again", ko: "다시 시도", act: again });
		else tell("That didn't go through. Please refresh the page.", "처리하지 못했어요. 페이지를 새로고침해 주세요.");
		draw();
	}
	async function keepIt() {
		if (busy || isSaved()) return;
		const at = mode, parts = { ...look }, wear = worn && { ...worn };
		const keep: Keep = at === "original" ? { original: wornOf(wear) as Worn } : { look: parts };
		await send(() => save(key, keep), () => {
			if (at === "parts") saved = parts;
			if (theirs) theirs = { ...(at === "original" ? wear! : theirs), shown: at === "original" };
			// Something else picked meanwhile is still to be saved, and the button says so.
			if (isSaved()) tell(...(linked ? ["Saved. It is on your player page now.", "저장했어요. 이제 선수 페이지에도 보여요."] : ["Saved.", "저장했어요."]) as [string, string], { en: "Back to home", ko: "홈으로", act: () => leave("home") });
		}, () => { mode = at; quiet(); draw(); void keepIt(); }); // the side that wasn't saved, also when the other one is on screen by now
	}
	/** Something else picked while the delete was on its way stays on screen. */
	const removeIt = () => { const at = look; return send(() => remove(key), () => { saved = null; if (theirs) theirs = { ...theirs, shown: true }; if (sameLook(look, at)) { look = { ...first }; mode = savedMode(); } tell(...(theirs ? ["Deleted. The drawing made for you is shown again.", "지웠어요. 이제 원본이 보여요."] : ["Your character is deleted.", "내 캐릭터를 지웠어요."]) as [string, string]); }, () => void removeIt()); };
	del.addEventListener("click", () => {
		if (busy) return;
		if (!armed) { armed = true; draw(); return; }
		void removeIt();
	});
	/** Leaving with something not saved asks. `back` = the phone's Back button: pressed again after being asked, it leaves. True = left. */
	function leave(to: string, back = false) {
		if (unsaved() && !busy && !(back && asking)) {
			tell("This look isn't saved yet.", "아직 저장하지 않았어요.", { en: "Leave anyway", ko: "저장하지 않고 나가기", act: () => { if (mode === "original") worn = theirs && { ...theirs }; else look = { ...(saved ?? first) }; mode = savedMode(); quiet(); go(to); } });
			asking = true;
			return false;
		}
		quiet(); armed = false;
		go(to);
		return true;
	}

	// ---------- the tabs ----------
	function open(id: Tab, focus = false) {
		tab = id; armed = false;
		digits.value = "";
		draw();
		if (focus) document.getElementById(`mk-tab-${id}`)?.focus();
		// Back to the top of the choices, under the character that stays in place.
		const top = root.querySelector(".mk-body")!.getBoundingClientRect().top + scrollY;
		if (scrollY > top) scrollTo(0, top);
	}
	const buttons = new Map(kinds.map((k) => {
		const b = el("button", { type: "button", role: "tab", id: `mk-tab-${k.id}`, "data-kind": k.id, "aria-controls": "mk-panel" }, both(k.en, k.ko));
		b.addEventListener("click", () => open(k.id));
		b.addEventListener("keydown", (e) => {
			const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key], row = [...tabs.children] as HTMLElement[];
			if (step) { e.preventDefault(); open(row[(row.indexOf(b) + step + row.length) % row.length].dataset.kind as Tab, true); }
		});
		return [k.id, b] as const;
	}));
	quiet();
	let width = innerWidth;
	addEventListener("resize", () => { if (innerWidth !== width) { width = innerWidth; draw(); } });

	return {
		/** What the server has now. The same person's unsaved look stays; another person's never does. */
		set(data: { key: string; linked: boolean; uniform: Uniform & { team: string | null }; look: Look | null; armband: boolean; original?: Original & { shown: boolean } }) {
			const same = key === data.key, mine = { look: same && otherLook(), worn: same && otherWorn(), mode: same && mode !== savedMode() };
			if (!same) { tab = last.face = "face"; last.wear = "socks"; armed = false; digits.value = ""; quiet(); }
			key = data.key;
			armband = data.armband;
			linked = data.linked;
			uniform = data.uniform;
			saved = data.look && { ...data.look };
			theirs = data.original ? { ...data.original } : null;
			if (!mine.look) look = { ...(saved ?? first) };
			if (!armband) look = { ...look, band: false }; // a captain no more, meanwhile
			if (!mine.worn || !theirs) worn = theirs && { drawing: theirs.drawing, ...wornOf(theirs) as Worn };
			if (!mine.mode || !theirs) mode = savedMode();
		},
		/** The screen is shown (or shown again): put it in place and draw it. `moved` = the person came here, so its heading gets the focus. */
		show(moved = false) {
			if (!root.isConnected) pane.replaceChildren(root);
			draw();
			if (moved) title.focus({ preventScroll: true });
		},
		leave,
	};
}
