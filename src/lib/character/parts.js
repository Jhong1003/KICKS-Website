// 내 캐릭터 만들기: every part a member can pick, in the order shown. Shared by the screen
// (maker.ts) and the server (src/lib/my-character.js), so nothing else can be saved.
// A code is what gets stored: never reuse or rename one. The pictures are in src/assets/character/
// (made by scripts/make_character_parts.mjs); skin tones and hair colours have no picture, the drawing is
// recoloured (skin.js, hair.js).
import { DRAWINGS, FIRST_WORN, isWorn, sameWorn, toWorn } from "./outfit.js";
import { isManager, isManagerLook } from "./manager.js";

/** The parts of the head: { id, en, ko, items: [code, en, ko] }. What is worn is in outfit.js. */
export const KINDS = Object.freeze([
	{ id: "face", en: "Face", ko: "얼굴형", items: [
		["01", "Slim 1", "갸름 1"], ["02", "Slim 2", "갸름 2"], ["03", "Oval 1", "계란 1"], ["04", "Oval 2", "계란 2"], ["05", "Oval 3", "계란 3"],
		["06", "Full cheeks", "볼살"], ["07", "Round 1", "둥근 1"], ["08", "Round 2", "둥근 2"], ["09", "Round 3", "둥근 3"], ["10", "Soft square", "약한 각진"]] },
	{ id: "skin", en: "Skin", ko: "피부", items: ["1", "2", "3", "4", "5", "6"].map((n) => [n, `Skin ${n}`, `피부 ${n}`]) },
	{ id: "hair", en: "Hair", ko: "머리", items: [
		["short", "Short bangs", "짧은 내림머리"], ["dandy", "Dandy cut", "댄디컷"], ["part64", "6:4 part", "6:4 가르마"], ["center", "Center-part perm", "가운데 가르마펌"],
		["curtain", "Straight 5:5 part", "5:5 직모 가르마"], ["see-through", "See-through bangs", "시스루 댄디"], ["blunt", "Blunt bangs", "일자 내림머리"], ["curly", "Curly perm", "곱슬 펌"],
		["shaggy", "Shaggy", "덥수룩한 머리"], ["wolf", "Wolf cut", "울프컷"]] },
	{ id: "dye", en: "Hair color", ko: "머리 색", items: [
		["black", "Black", "블랙"], ["dark-brown", "Dark brown", "다크 브라운"], ["brown", "Brown", "브라운"], ["ash", "Ash brown", "애쉬 브라운"], ["blond", "Light blond", "밝은 금발"]] },
	{ id: "eye", en: "Eyes", ko: "눈", items: [
		["round", "Round", "동그란 눈"], ["double", "Big double-lid", "쌍꺼풀 큰 눈"], ["droopy", "Gentle", "처진 순한 눈"], ["narrow", "Narrow monolid", "무쌍 가는 눈"],
		["default", "Defined", "또렷한 눈"], ["upturned", "Upturned", "올라간 눈"], ["happy", "Smiling", "웃는 눈"], ["sleepy", "Sleepy", "졸린 눈"]] },
	{ id: "brow", en: "Brows", ko: "눈썹", items: [
		["straight", "Straight", "일자 눈썹"], ["thin", "Thin", "얇은 눈썹"], ["default", "Angled", "각진 눈썹"], ["thick", "Thick", "굵은 눈썹"], ["arch", "Arched", "아치형 눈썹"], ["soft", "Downturned", "처진 눈썹"]] },
	{ id: "mouth", en: "Mouth", ko: "입", items: [
		["smile", "Slight smile", "살짝 미소"], ["calm", "Closed", "다문 입"], ["open", "Big smile", "활짝 웃는 입"], ["side", "Half smile", "한쪽 입꼬리 미소"], ["ajar", "Slightly open", "살짝 벌린 입"], ["full", "Full lips", "도톰한 입"]] },
	{ id: "glasses", en: "Glasses", ko: "안경", items: [
		["none", "None", "없음"], ["thin-1", "Thin frame 1", "얇은 테 1"], ["thin-2", "Thin frame 2", "얇은 테 2"], ["thin-3", "Thin frame 3", "얇은 테 3"],
		["horn-1", "Horn-rimmed 1", "뿔테 1"], ["horn-2", "Horn-rimmed 2", "뿔테 2"], ["horn-3", "Horn-rimmed 3", "뿔테 3"]] },
]);
/** The three characters to start from, A B C: nobody on the staff is their model. */
export const STARTS = Object.freeze([
	{ face: "03", hair: "dandy", eye: "round", brow: "thin", mouth: "smile" },
	{ face: "07", hair: "center", eye: "droopy", brow: "straight", mouth: "open" },
	{ face: "10", hair: "short", eye: "double", brow: "thick", mouth: "calm" },
].map((x) => Object.freeze({ skin: "3", dye: "black", glasses: "none", ...x, ...FIRST_WORN })));
/** How the screen starts, and what stands in for a saved part that is no longer offered. */
export const FIRST = STARTS[0];
/** Hair that hides the eyebrows: the eyebrow choices are shown without it. */
export const COVERS_BROWS = Object.freeze(["shaggy", "curly"]);

const offered = (kind, code) => typeof code === "string" && kind.items.some(([c]) => c === code);
/** A whole look: every part and everything worn is one that is offered, and nothing else is in it. */
export const isLook = (x) => isWorn(x, KINDS.map((k) => k.id)) && KINDS.every((k) => offered(k, x[k.id]));
/** A stored row as a look that can be drawn. `captain` = may wear the armband now. */
export const toLook = (row, captain) => ({ ...Object.fromEntries(KINDS.map((k) => [k.id, offered(k, row[k.id]) ? row[k.id] : FIRST[k.id]])), ...toWorn(row, captain) });
/** What is written into the public player pages (functions/players.js): a look, a hand-drawn original and what it wears, or a manager. */
export const isCharacter = (x) => (x && Object.hasOwn(x, "drawing") ? DRAWINGS.includes(x.drawing) && isWorn(x, ["drawing"]) : x && isManager(x) ? isManagerLook(x) : isLook(x));
export const sameLook = (a, b) => KINDS.every((k) => a[k.id] === b[k.id]) && sameWorn(a, b);
