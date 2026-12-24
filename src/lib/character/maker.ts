// The 내 캐릭터 만들기 screen on /my/ (#character): pick parts, see the whole character change, save
// it, or delete it. What can be picked is parts.js; the drawing is draw.ts; the page passes in how
// to save and delete (src/pages/my.astro). Everything is set as text, in both languages.
// A member with a hand-drawn original (originals.js) also gets a switch between that and the parts, and
// picks the uniform and the armband on it; whichever they save last is the one shown.
import { COVERS_BROWS, FIRST, KINDS, sameLook } from "./parts.js";
import { KITS } from "./originals.js";
import { paint, type Look, type Original, type Picture } from "./draw";
import { SKINS, SKIN_FROM } from "./skin.js";
import "../../styles/character.css";

/** ok · changed (someone else signed in here: the page asks again who this is) · failed (try again). */
export type Answer = "ok" | "changed" | "failed";
/** What a save keeps: the picked parts, or what is worn on the original. */
export type Keep = { look: Look } | { original: { kit: string; band: boolean } };
type Mode = "original" | "parts";
type Tools = {
	both: (en: string, ko: string) => Node;
	save: (key: string, keep: Keep) => Promise<Answer>;
	remove: (key: string) => Promise<Answer>;
	/** Leave for another My KICKS screen. */
	go: (tab: string) => void;
};
type Kind = { id: keyof Look; en: string; ko: string; items: string[][] };
const kinds = KINDS as unknown as Kind[], first = FIRST as unknown as Look;
// The part of the drawing each choice shows, and the two pictures at the top.
const CROP: Partial<Record<keyof Look, Picture["box"]>> = { face: [196, 300, 570, 450], hair: [131, 30, 700, 690], eye: [275, 365, 420, 200], brow: [275, 340, 420, 200], glasses: [215, 345, 540, 270] };
const WIDE = ["eye", "brow", "glasses"];
const BUST: Picture["box"] = [130, 30, 703, 760], FULL: Picture["box"] = [150, 40, 663, 1590];
const SHIRT: Picture["box"] = [170, 640, 624, 500];

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, string> = {}, ...kids: (Node | string)[]) {
	const node = document.createElement(tag);
	for (const [k, v] of Object.entries(props)) node.setAttribute(k, v);
	node.append(...kids);
	return node;
}

export function makeMaker(pane: HTMLElement, { both, save, remove, go }: Tools) {
	let key = "", saved: Look | null = null, look: Look = { ...first }, tab: keyof Look = "face";
	// The original, as saved and as on screen; null for everyone who has none.
	let theirs: (Original & { shown: boolean }) | null = null, worn: Original | null = null, mode: Mode = "parts";
	let busy = false, drawing = 0, armed = false, asking = false, act: (() => void) | null = null;
	const kindOf = (id: string) => kinds.find((k) => k.id === id)!;
	const nameOf = (kind: Kind, code: string) => kind.items.find(([c]) => c === code)!;
	const savedMode = (): Mode => (theirs?.shown ? "original" : "parts");
	const otherLook = () => !sameLook(look, saved ?? first), otherWorn = () => Boolean(worn && theirs) && (worn!.kit !== theirs!.kit || worn!.band !== theirs!.band);
	/** Something on screen that saving would keep: any look of someone with none saved counts only once touched. What was changed on the side not shown waits there. */
	const unsaved = () => (mode === "original" ? otherWorn() : otherLook()) || mode !== savedMode();
	const isSaved = () => Boolean(mode === "original" ? theirs : saved) && !unsaved();
	const onScreen = () => (mode === "original" ? worn! : look);
	/** The switch, the uniforms and the armband: radio buttons like the parts. */
	const choice = (name: string, value: string, label: Node, pick: () => void, pic?: Node) => {
		const input = el("input", { type: "radio", name, value });
		input.addEventListener("change", pick);
		return el("label", { class: pic ? "mk-item" : "mk-side" }, input, el("span", {}, ...(pic ? [pic] : []), el("b", {}, label)));
	};

	const bust = el("canvas", { class: "mk-bust" }), full = el("canvas", { class: "mk-full" });
	const now = el("p", { class: "visually-hidden", id: "mk-now" });
	const tabs = el("div", { class: "mk-tabs", role: "tablist", "aria-labelledby": "mk-tabs-name" });
	const note = el("p", { class: "mk-note" }, both("This hair covers the eyebrows, so they are shown here without it.", "지금 고른 머리는 앞머리가 눈썹을 가려요. 여기서는 머리를 빼고 보여 드려요."));
	const grid = el("div", { class: "mk-grid", role: "radiogroup" });
	const del = el("button", { type: "button", class: "mk-del" });
	const panel = el("section", { class: "mk-pane", role: "tabpanel", id: "mk-panel" }, note, grid, del);
	const wearing = (change: Partial<Original>) => () => { worn = { ...worn!, ...change }; quiet(); draw(); };
	const kits = el("div", { class: "mk-grid", role: "radiogroup", "aria-labelledby": "mk-kits-name" }, ...KITS.map((k) => choice("mk-kit", k.id, both(k.en, k.ko), wearing({ kit: k.id }), el("canvas", { style: `aspect-ratio: ${SHIRT[2]} / ${SHIRT[3]}` }))));
	const bands = el("div", { class: "mk-sides", role: "radiogroup", "aria-labelledby": "mk-bands-name" },
		choice("mk-band", "on", both("On", "있음"), wearing({ band: true })), choice("mk-band", "off", both("Off", "없음"), wearing({ band: false })));
	const wardrobe = el("section", { class: "mk-pane mk-wardrobe" },
		el("h2", { id: "mk-kits-name" }, both("Uniform", "유니폼")), kits, el("h2", { id: "mk-bands-name" }, both("Captain's armband", "주장 완장")), bands);
	const sides = el("div", { class: "mk-sides", role: "radiogroup", "aria-labelledby": "mk-sides-name" },
		...([["original", "Original", "원본"], ["parts", "Made from parts", "조합형"]] as const).map(([id, en, ko]) => choice("mk-mode", id, both(en, ko), () => { mode = id; armed = false; quiet(); draw(); })));
	const switcher = el("div", {}, el("span", { class: "visually-hidden", id: "mk-sides-name" }, both("Which character to show", "보여 줄 캐릭터")), sides);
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
	const root = el("div", { class: "mk" },
		el("header", { class: "mk-head" }, back, title, el("p", { class: "my-muted" }, both("Only you can see it for now.", "지금은 나만 볼 수 있어요."))),
		el("div", { class: "mk-body" },
			el("div", { class: "mk-top" },
				el("div", { class: "mk-stage", role: "img", "aria-labelledby": "mk-now" }, bust, full), now,
				el("span", { class: "visually-hidden", id: "mk-tabs-name" }, both("Parts to pick", "고를 부품")), tabs),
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
	function summary() {
		if (mode === "original") {
			const k = KITS.find((x) => x.id === worn!.kit)!;
			return both(`Your character: the original, ${k.en} uniform, ${worn!.band ? "with" : "without"} the captain's armband`, `지금 캐릭터: 원본, ${k.ko} 유니폼, 주장 완장 ${worn!.band ? "있음" : "없음"}`);
		}
		const words = (i: 1 | 2) => kinds.map((k) => (k.id === "glasses" && look.glasses === "none" ? ["", "no glasses", "안경 없음"][i] : `${[k.en, k.ko][i - 1]} ${nameOf(k, look[k.id])[i]}`)).join(", ");
		return both(`Your character: ${words(1)}`, `지금 캐릭터: ${words(2)}`);
	}
	function drawChoices() {
		const kind = kindOf(tab), crop = CROP[tab];
		if (grid.dataset.kind !== tab) {
			grid.dataset.kind = tab;
			grid.classList.toggle("is-wide", WIDE.includes(tab));
			grid.setAttribute("aria-labelledby", `mk-tab-${tab}`);
			grid.replaceChildren(...kind.items.map(([code, en, ko]) => {
				const input = el("input", { type: "radio", name: "mk-part", value: code });
				const pic = crop ? el("canvas", { style: `aspect-ratio: ${crop[2]} / ${crop[3]}` }) : el("i", { style: `--skin: ${(SKINS as Record<string, string[][] | null>)[code]?.[0][0] ?? SKIN_FROM[0]}` });
				input.addEventListener("change", () => { look = { ...look, [tab]: code }; quiet(); draw(); });
				return el("label", { class: "mk-item" }, input, el("span", {}, pic, el("b", {}, both(en, ko))));
			}));
		}
		for (const input of grid.querySelectorAll("input")) input.checked = look[tab] === input.value;
	}
	/** Whether the screen is out: a drawing needs its width. */
	const out = () => root.isConnected && root.getClientRects().length > 0;
	function draw() {
		const turn = ++drawing, bare = tab === "brow" && COVERS_BROWS.includes(look.hair), crop = CROP[tab], original = mode === "original";
		// Nothing about an original is on the page of someone who has none.
		if (!worn) { switcher.remove(); wardrobe.remove(); }
		else if (!switcher.isConnected) { root.querySelector(".mk-head")!.append(switcher); panel.after(wardrobe); }
		tabs.hidden = panel.hidden = original;
		wardrobe.hidden = !original;
		root.classList.toggle("is-original", original);
		for (const input of root.querySelectorAll<HTMLInputElement>(".mk-sides input, .mk-wardrobe input")) input.checked = [mode, worn?.kit, worn?.band ? "on" : "off"].includes(input.value);
		for (const b of tabs.children as HTMLCollectionOf<HTMLElement>) {
			const on = b.dataset.kind === tab;
			b.setAttribute("aria-selected", String(on));
			b.tabIndex = on ? 0 : -1;
		}
		panel.setAttribute("aria-labelledby", `mk-tab-${tab}`);
		note.hidden = !bare;
		drawChoices();
		now.replaceChildren(summary());
		const done = isSaved();
		keep.replaceChildren(busy ? both("Saving…", "저장 중…") : done ? both("Saved", "저장됨") : both("Save", "저장"));
		keep.setAttribute("aria-disabled", String(busy || done));
		del.hidden = !saved;
		del.replaceChildren(armed ? both("Tap again to delete it", "한 번 더 누르면 지워요") : both("Delete my character", "내 캐릭터 지우기"));
		if (!out()) return;
		const failed = () => { if (turn === drawing) tell("Couldn't load the pictures.", "그림을 불러오지 못했어요.", { en: "Try again", ko: "다시 시도", act: () => { quiet(); draw(); } }); };
		const still = () => turn === drawing;
		// The character first, then the choices: on a slow connection something shows early.
		const stage = paint([{ canvas: bust, look: onScreen(), box: BUST, width: 330 }, { canvas: full, look: onScreen(), box: FULL, width: 190 }], still);
		const clothes = () => paint([...kits.querySelectorAll<HTMLElement>(".mk-item")].map((item) => ({ canvas: item.querySelector("canvas")!, box: SHIRT,
			look: { ...worn!, kit: item.querySelector("input")!.value }, width: item.clientWidth || 160 })), still);
		const choices = () => original ? clothes() : crop && paint([...grid.querySelectorAll<HTMLElement>(".mk-item")].map((item) => ({ canvas: item.querySelector("canvas")!, box: crop,
			look: { ...look, [tab]: item.querySelector("input")!.value }, width: item.clientWidth || 160, bare })), still);
		if (stage) stage.then(() => (still() ? choices() : undefined)).catch(failed);
		else choices()?.catch(failed);
	}

	// ---------- the buttons ----------
	/** A whole new look at once, with a way back. */
	function change(to: Look, en: string, ko: string) {
		const before = look;
		look = to;
		tell(en, ko, { en: "Undo", ko: "되돌리기", act: () => { look = before; quiet(); draw(); } });
		draw();
	}
	function shuffle() {
		let next: Look;
		do {
			next = Object.fromEntries(kinds.map((k) => [k.id, k.items[Math.floor(Math.random() * k.items.length)][0]])) as Look;
			if (Math.random() < 0.5) next.glasses = "none";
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
		const keep: Keep = at === "original" ? { original: { kit: wear!.kit, band: wear!.band } } : { look: parts };
		await send(() => save(key, keep), () => {
			if (at === "parts") saved = parts;
			if (theirs) theirs = { ...(at === "original" ? wear! : theirs), shown: at === "original" };
			// Something else picked meanwhile is still to be saved, and the button says so.
			if (isSaved()) tell("Saved.", "저장했어요.", { en: "Back to home", ko: "홈으로", act: () => leave("home") });
		}, () => { mode = at; quiet(); draw(); void keepIt(); }); // the side that wasn't saved, also when the other one is on screen by now
	}
	/** Something else picked while the delete was on its way stays on screen. */
	const removeIt = () => { const at = look; return send(() => remove(key), () => { saved = null; if (theirs) theirs = { ...theirs, shown: true }; if (sameLook(look, at)) { look = { ...first }; mode = savedMode(); } tell("Your character is deleted.", "내 캐릭터를 지웠어요."); }, () => void removeIt()); };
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
	function open(id: keyof Look, focus = false) {
		tab = id; armed = false;
		draw();
		if (focus) document.getElementById(`mk-tab-${id}`)?.focus();
		// Back to the top of the choices, under the character that stays in place.
		const top = root.querySelector(".mk-body")!.getBoundingClientRect().top + scrollY;
		if (scrollY > top) scrollTo(0, top);
	}
	tabs.append(...kinds.map((k, i) => {
		const b = el("button", { type: "button", role: "tab", id: `mk-tab-${k.id}`, "data-kind": k.id, "aria-controls": "mk-panel" }, both(k.en, k.ko));
		b.addEventListener("click", () => open(k.id));
		b.addEventListener("keydown", (e) => {
			const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
			if (step) { e.preventDefault(); open(kinds[(i + step + kinds.length) % kinds.length].id, true); }
		});
		return b;
	}));
	quiet();
	let width = innerWidth;
	addEventListener("resize", () => { if (innerWidth !== width) { width = innerWidth; draw(); } });

	return {
		/** What the server has now. The same person's unsaved look stays; another person's never does. */
		set(data: { key: string; look: Look | null; original?: Original & { shown: boolean } }) {
			const same = key === data.key, mine = { look: same && otherLook(), worn: same && otherWorn(), mode: same && mode !== savedMode() };
			if (!same) { tab = "face"; armed = false; quiet(); }
			key = data.key;
			saved = data.look && { ...data.look };
			theirs = data.original ? { ...data.original } : null;
			if (!mine.look) look = { ...(saved ?? first) };
			if (!mine.worn || !theirs) worn = theirs && { drawing: theirs.drawing, kit: theirs.kit, band: theirs.band };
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
