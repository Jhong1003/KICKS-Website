// 내 캐릭터 만들기: every part a member can pick, in the order shown. Shared by the screen
// (maker.ts) and the server (src/lib/my-character.js), so nothing else can be saved.
// A code is what gets stored: never reuse or rename one. The pictures are in src/assets/character/
// (made by scripts/make_character_parts.mjs); a skin tone has no picture, the drawing is recoloured (skin.js).
import { DRAWINGS, FIRST_WORN, isWorn, sameWorn, toWorn } from "./outfit.js";

/** The parts of the head: { id, en, ko, items: [code, en, ko] }. What is worn is in outfit.js. */
export const KINDS = Object.freeze([
	{ id: "face", en: "Face", ko: "얼굴형", items: [
		["01", "Slim 1", "갸름 1"], ["02", "Slim 2", "갸름 2"], ["03", "Oval 1", "계란 1"], ["04", "Oval 2", "계란 2"], ["05", "Oval 3", "계란 3"],
		["06", "Full cheeks", "볼살"], ["07", "Round 1", "둥근 1"], ["08", "Round 2", "둥근 2"], ["09", "Round 3", "둥근 3"], ["10", "Soft square", "약한 각진"]] },
	{ id: "skin", en: "Skin", ko: "피부", items: ["1", "2", "3", "4", "5", "6"].map((n) => [n, `Skin ${n}`, `피부 ${n}`]) },
	{ id: "hair", en: "Hair", ko: "머리", items: [
		["shaggy", "Shaggy", "덥수룩한 머리"], ["short", "Short bangs", "짧은 내림머리"], ["part64", "6:4 part", "6:4 가르마"], ["curly", "Curly perm", "곱슬 펌"],
		["center", "Center-part perm", "가운데 가르마펌"], ["dandy", "Dandy cut", "댄디컷"], ["blunt", "Blunt bangs", "일자 내림머리"], ["curtain", "Straight 5:5 part", "5:5 직모 가르마"],
		["see-through", "See-through bangs", "시스루 댄디"], ["wolf", "Wolf cut", "울프컷"]] },
	{ id: "eye", en: "Eyes", ko: "눈", items: [
		["default", "Basic", "기본"], ["happy", "Smiling", "웃는 눈"], ["narrow", "Narrow monolid", "무쌍 가는 눈"], ["double", "Big double-lid", "쌍꺼풀 큰 눈"],
		["round", "Round", "동그란 눈"], ["droopy", "Gentle", "처진 순한 눈"], ["upturned", "Upturned", "올라간 눈"], ["sleepy", "Sleepy", "졸린 눈"]] },
	{ id: "brow", en: "Brows", ko: "눈썹", items: [
		["default", "Basic", "기본"], ["thick", "Thick", "굵은 눈썹"], ["straight", "Straight", "일자 눈썹"], ["thin", "Thin", "얇은 눈썹"], ["arch", "Arched", "아치형 눈썹"], ["soft", "Downturned", "처진 눈썹"]] },
	{ id: "glasses", en: "Glasses", ko: "안경", items: [
		["none", "None", "없음"], ["thin-1", "Thin frame 1", "얇은 테 1"], ["thin-2", "Thin frame 2", "얇은 테 2"], ["thin-3", "Thin frame 3", "얇은 테 3"],
		["horn-1", "Horn-rimmed 1", "뿔테 1"], ["horn-2", "Horn-rimmed 2", "뿔테 2"], ["horn-3", "Horn-rimmed 3", "뿔테 3"]] },
]);
/** How the screen starts, and what stands in for a saved part that is no longer offered. */
export const FIRST = Object.freeze({ face: "05", skin: "3", hair: "short", eye: "default", brow: "default", glasses: "none", ...FIRST_WORN });
/** Hair that hides the eyebrows: the eyebrow choices are shown without it. */
export const COVERS_BROWS = Object.freeze(["shaggy", "curly"]);

const offered = (kind, code) => typeof code === "string" && kind.items.some(([c]) => c === code);
/** A whole look: every part and everything worn is one that is offered, and nothing else is in it. */
export const isLook = (x) => isWorn(x, KINDS.map((k) => k.id)) && KINDS.every((k) => offered(k, x[k.id]));
/** A stored row as a look that can be drawn. `captain` = may wear the armband now. */
export const toLook = (row, captain) => ({ ...Object.fromEntries(KINDS.map((k) => [k.id, offered(k, row[k.id]) ? row[k.id] : FIRST[k.id]])), ...toWorn(row, captain) });
/** What is written into the public player pages (functions/players.js): a look, or a hand-drawn original and what it wears. */
export const isCharacter = (x) => (x && Object.hasOwn(x, "drawing") ? DRAWINGS.includes(x.drawing) && isWorn(x, ["drawing"]) : isLook(x));
export const sameLook = (a, b) => KINDS.every((k) => a[k.id] === b[k.id]) && sameWorn(a, b);
