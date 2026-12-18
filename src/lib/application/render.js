// Draws an application form from a stored definition (validate.js describes the
// shape), in the browser: the same markup and classes the Application A preview drew
// on the server, so the look and the checks stay the same. Every text is put in as
// text (never as HTML), in both languages: CSS shows the one matching <html lang>,
// so switching EN / 한 never touches what has been typed (as T.astro does).
//
// Also reads an answer back from its question element, writes one in (to keep what
// was typed when the form has to be drawn again), and draws an answer for the review.
import { UI, TEAM_CLOSED_NOTE, RETURNING_OPINION_NOTE } from "./forms.js";

/** The same text in both languages: two elements, `data-lang` en / ko. */
export function bi(tag, en, ko, cls) {
	const frag = document.createDocumentFragment();
	for (const [lang, text] of [["en", en], ["ko", ko]]) {
		const el = document.createElement(tag);
		el.dataset.lang = lang;
		if (lang === "ko") el.lang = "ko";
		if (cls) el.className = cls;
		el.textContent = text ?? "";
		frag.append(el);
	}
	return frag;
}

function el(tag, attrs = {}, ...children) {
	const node = document.createElement(tag);
	for (const [k, v] of Object.entries(attrs)) {
		if (v === undefined || v === null || v === false) continue;
		if (k === "class") node.className = v;
		else if (k.startsWith("data-")) node.setAttribute(k, v === true ? "" : String(v));
		else if (v === true) node.setAttribute(k, "");
		else node.setAttribute(k, String(v));
	}
	node.append(...children);
	return node;
}

const GROUP_TYPES = ["single", "multi", "graduation", "korean_name"];

function requiredMark(q) {
	return el("span", { class: "app-req" }, q.required ? bi("span", UI.required.en, UI.required.ko) : bi("span", UI.optional.en, UI.optional.ko));
}

/**
 * One question (already resolved for the Open Field phase): its element, plus any
 * note that goes with it. ctx = { years, termOptions, firstOpinionId }.
 */
export function buildQuestion(def, q, ctx) {
	const frag = document.createDocumentFragment();
	const base = `aq-${q.id}`;
	const errId = `${base}-err`;
	const options = q.options ? def.options?.[q.options] ?? [] : [];
	if (q.id === ctx.firstOpinionId) frag.append(el("div", {}, bi("p", RETURNING_OPINION_NOTE.en, RETURNING_OPINION_NOTE.ko, "app-note app-note--box")));
	const isGroup = GROUP_TYPES.includes(q.type);
	const wrap = el(isGroup ? "fieldset" : "div", {
		class: "app-q", "data-q": q.id, "data-type": q.type, "data-required": q.required ? "1" : undefined,
		"data-show-if": q.showIf ? "1" : undefined, "data-max": q.maxChars, "data-options": q.options,
	});
	const label = isGroup ? el("legend", { class: "app-label" }) : el("label", { class: "app-label", for: base });
	label.append(bi("span", q.en, q.ko), requiredMark(q));
	wrap.append(label);
	if (q.helpEn || q.helpKo) wrap.append(bi("p", q.helpEn, q.helpKo, "app-help"));

	if (q.type === "korean_name") {
		wrap.append(el("div", { class: "app-row" },
			el("input", { id: base, class: "app-input", type: "text", autocomplete: "off", spellcheck: "false", "data-field": "text", "aria-describedby": errId }),
			el("label", { class: "app-check" }, el("input", { type: "checkbox", "data-field": "na" }), bi("span", UI.notApplicable.en, UI.notApplicable.ko)),
		));
	}
	if (q.type === "text" || q.type === "email") {
		wrap.append(el("input", {
			id: base, class: "app-input", type: q.type === "email" ? "email" : "text", inputmode: q.type === "email" ? "email" : undefined,
			autocomplete: "off", spellcheck: q.type === "email" ? "false" : undefined, "data-field": "text", "aria-describedby": errId,
		}));
	}
	if (q.type === "longtext") wrap.append(bi("p", UI.sensitiveHelp.en, UI.sensitiveHelp.ko, "app-help app-help--sensitive"));
	if (q.type === "longtext") wrap.append(el("textarea", { id: base, class: "app-input app-textarea", rows: "5", autocomplete: "off", "data-field": "text", "aria-describedby": errId }));
	if (q.maxChars && q.type !== "email") {
		wrap.append(el("p", { class: "app-count", "aria-hidden": "true" }, el("span", { "data-count": true }, "0"), ` / ${q.maxChars}`));
	}
	if (q.type === "single" || q.type === "multi") {
		const box = el("div", { class: `app-options${options.length > 4 ? " app-options--grid" : ""}` });
		for (const opt of options) {
			const text = el("span", { class: "app-option-text" }, bi("span", opt.en, opt.ko));
			if (opt.descEn || opt.descKo) text.append(bi("small", opt.descEn, opt.descKo, "app-option-desc"));
			if (q.teamChoice) text.append(bi("small", TEAM_CLOSED_NOTE.en, TEAM_CLOSED_NOTE.ko, "app-team-closed"));
			box.append(el("label", { class: "app-option", "data-option": opt.code },
				el("input", { type: q.type === "single" ? "radio" : "checkbox", name: `${base}-choice`, value: opt.code, "data-field": "choice", "aria-describedby": errId }),
				text,
			));
		}
		wrap.append(box);
	}
	if (options.some((o) => o.other)) {
		const label2 = el("label", { class: "app-sublabel", for: `${base}-other` }, bi("span", UI.otherDetail.en, UI.otherDetail.ko));
		wrap.append(el("div", { class: "app-other", "data-other": true, hidden: true },
			label2,
			bi("p", UI.sensitiveHelp.en, UI.sensitiveHelp.ko, "app-help app-help--sensitive"),
			el("input", { id: `${base}-other`, class: "app-input", type: "text", autocomplete: "off", "data-field": "other" }),
			el("p", { class: "app-count", "aria-hidden": "true" }, el("span", { "data-count-other": true }, "0"), ` / ${def.otherMax}`),
		));
	}
	if (q.type === "graduation") {
		const terms = el("div", { class: "app-options app-options--terms" });
		for (const opt of ctx.termOptions) {
			terms.append(el("label", { class: "app-option" },
				el("input", { type: "radio", name: `${base}-term`, value: opt.code, "data-field": "term", "aria-describedby": errId }),
				el("span", { class: "app-option-text" }, bi("span", opt.en, opt.ko)),
			));
		}
		const select = el("select", { id: `${base}-year`, class: "app-input app-select", "data-field": "year", "aria-describedby": errId }, el("option", { value: "" }, "—"));
		for (const y of ctx.years) select.append(el("option", { value: String(y) }, String(y)));
		const grad = el("div", { class: "app-grad" }, terms,
			el("div", { class: "app-year", "data-year-box": true }, el("label", { class: "app-sublabel", for: `${base}-year` }, bi("span", UI.year.en, UI.year.ko)), select),
		);
		if (q.noteEn || q.noteKo) grad.append(el("div", { "data-exchange-note": true, hidden: true }, bi("p", q.noteEn, q.noteKo, "app-note")));
		wrap.append(grad);
	}
	wrap.append(el("p", { class: "app-error", id: errId, "data-error": true, hidden: true }));
	frag.append(wrap);
	if (q.openField && (q.noteEn || q.noteKo)) frag.append(el("div", { "data-phase-note": true }, bi("p", q.noteEn, q.noteKo, "app-note app-note--box")));
	return frag;
}

/** The answer in a question element, in the shape validate.js expects (undefined = none). */
export function readAnswer(node) {
	const type = node.dataset.type;
	const val = (f) => node.querySelector(`[data-field="${f}"]`)?.value ?? "";
	const other = () => (val("other").trim() ? val("other") : undefined);
	if (type === "korean_name") {
		if (node.querySelector('[data-field="na"]').checked) return { notApplicable: true };
		return val("text").trim() ? { text: val("text") } : undefined;
	}
	if (type === "single") {
		const c = node.querySelector('[data-field="choice"]:checked');
		if (!c) return undefined;
		const o = other();
		return o ? { choice: c.value, otherText: o } : { choice: c.value };
	}
	if (type === "multi") {
		const cs = [...node.querySelectorAll('[data-field="choice"]:checked')].map((i) => i.value);
		if (!cs.length) return undefined;
		const o = other();
		return o ? { choices: cs, otherText: o } : { choices: cs };
	}
	if (type === "graduation") {
		const t = node.querySelector('[data-field="term"]:checked')?.value;
		if (!t) return undefined;
		if (t === "undecided") return { undecided: true };
		const y = val("year");
		return y ? { term: t, year: Number(y) } : { term: t };
	}
	return val("text").trim() ? val("text") : undefined;
}

/** Puts an answer back into a freshly drawn question (what the applicant had typed). */
export function writeAnswer(node, a) {
	if (a === undefined || a === null) return;
	const field = (f) => node.querySelector(`[data-field="${f}"]`);
	const type = node.dataset.type;
	if (type === "korean_name") {
		if (a.notApplicable) field("na").checked = true;
		else if (typeof a.text === "string") field("text").value = a.text;
	} else if (type === "single" || type === "multi") {
		const codes = type === "single" ? [a.choice] : Array.isArray(a.choices) ? a.choices : [];
		node.querySelectorAll('[data-field="choice"]').forEach((i) => { i.checked = codes.includes(i.value); });
		if (typeof a.otherText === "string" && field("other")) field("other").value = a.otherText;
	} else if (type === "graduation") {
		const term = a.undecided ? "undecided" : a.term;
		node.querySelectorAll('[data-field="term"]').forEach((i) => { i.checked = i.value === term; });
		if (a.year !== undefined && field("year")) field("year").value = String(a.year);
	} else if (typeof a === "string" && field("text")) {
		field("text").value = a;
	}
}

/** One checked answer, drawn for the review step (typed text stays text). */
export function answerNode(def, q, a, termOptions) {
	const span = document.createElement("span");
	const add = (en, ko) => span.append(bi("span", en, ko));
	const text = (t) => span.append(document.createTextNode(t));
	const label = (opts, code) => opts.find((o) => o.code === code) ?? { en: code, ko: code };
	if (a === undefined) add(UI.noAnswer.en, UI.noAnswer.ko);
	else if (typeof a === "string") text(a);
	else if (q.type === "korean_name") a.notApplicable ? add(UI.notApplicable.en, UI.notApplicable.ko) : text(a.text);
	else if (q.type === "graduation") {
		if (a.undecided) add("Undecided", "미정");
		else {
			const t = label(termOptions, a.term);
			add(`${t.en} ${a.year}`, `${a.year}년 ${t.ko}`);
		}
	} else {
		const opts = def.options?.[q.options] ?? [];
		const codes = q.type === "multi" ? a.choices : [a.choice];
		add(codes.map((c) => label(opts, c).en).join(", "), codes.map((c) => label(opts, c).ko).join(", "));
		if (a.otherText) text(` — ${a.otherText}`);
	}
	return span;
}
