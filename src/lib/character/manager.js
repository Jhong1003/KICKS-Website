// 내 캐릭터, the manager: a second character of its own beside the player's (parts.js), with its own body, faces
// and hair, in the staff's MANAGER shirt. Whoever is on the staff this semester can make one, and keeps it
// (src/lib/my-character.js). Nothing is shared with the player's parts: no team uniform, number, armband, skin tone or
// hair colour. Shared by the screen (maker.ts), the drawing (draw.ts) and the server.
// A code is what gets stored: never reuse or rename one. The pictures are src/assets/character/mgr-*.webp.

/** { id, en, ko, items: [code, en, ko] }, in the order shown. `headband` is what tells a manager from the other characters. */
export const MANAGER_KINDS = Object.freeze([
	{ id: "face", en: "Face", ko: "얼굴형", items: [["slim", "Slim", "갸름형"], ["oval", "Oval", "계란형"], ["round", "Round", "둥근형"]] },
	{ id: "hair", en: "Hair", ko: "머리", items: [
		["see-through", "Long, see-through bangs", "시스루 레이어드"], ["tassel", "Tassel cut", "태슬컷"], ["c-curl", "C-curl bob", "C컬 단발"], ["hush", "Hush cut", "중단발 허쉬컷"],
		["s-curl", "S-curl bob", "S컬 단발"], ["straight", "Long straight", "긴 생머리"], ["grace", "Grace perm", "그레이스펌"], ["ponytail", "High ponytail", "하이 포니테일"], ["bun", "High bun", "하이 번"]] },
	{ id: "eye", en: "Eyes", ko: "눈", items: [
		["default", "Basic", "기본"], ["round", "Round", "둥근 눈"], ["long", "Long", "가로로 긴 눈"], ["puppy", "Puppy", "강아지상"], ["cat", "Cat", "고양이상"], ["smile", "Smiling", "웃는 눈"]] },
	{ id: "brow", en: "Brows", ko: "눈썹", items: [
		["straight", "Straight", "기본 일자형"], ["arch", "Arched", "아치형"], ["raised", "Raised", "올라간 눈썹"], ["thick", "Thick", "도톰한 일자형"], ["soft", "Soft", "순한 눈썹"]] },
	{ id: "mouth", en: "Mouth", ko: "입", items: [["closed", "Closed", "다문 입"], ["smile", "Smile", "기본 미소"], ["big", "Big smile", "활짝 웃는 입"], ["half", "Half smile", "한쪽 미소"]] },
	{ id: "headband", en: "Headband", ko: "머리띠", items: [
		["none", "None", "없음"], ["gold", "Black and gold", "블랙&골드"], ["navy", "White and navy", "화이트&네이비 로고"], ["blue", "Blue KICKS", "블루 KICKS"], ["ribbon", "Navy and white ribbon", "네이비&화이트 리본"],
		["daisy", "Daisies and pearls", "데이지 진주"], ["balls", "Soccer balls", "축구공 응원"], ["hearts", "KICKS hearts", "KICKS 하트 응원"], ["squirrel", "Squirrel ears", "다람쥐 귀&도토리"]] },
	{ id: "shirt", en: "Uniform", ko: "유니폼", items: [["black", "Black", "검정"], ["white", "White", "흰색"], ["blue", "Blue", "파랑"], ["burgundy", "Burgundy", "버건디"]] },
]);
/** How the screen starts, and what stands in for a saved part that is no longer offered. */
export const FIRST_MANAGER = Object.freeze({ face: "oval", hair: "see-through", eye: "default", brow: "straight", mouth: "smile", headband: "none", shirt: "black" });

const IDS = MANAGER_KINDS.map((k) => k.id);
const offered = (kind, code) => typeof code === "string" && kind.items.some(([c]) => c === code);
/** Whether a character, as stored or as drawn, is a manager. */
export const isManager = (x) => Object.hasOwn(x, "headband");
/** A whole manager: every part is one that is offered, and nothing else is in it. */
export const isManagerLook = (x) => Boolean(x) && typeof x === "object" && !Array.isArray(x) && Object.keys(x).length === IDS.length && MANAGER_KINDS.every((k) => Object.hasOwn(x, k.id) && offered(k, x[k.id]));
/** A stored row as a manager that can be drawn. */
export const toManager = (row) => Object.fromEntries(MANAGER_KINDS.map((k) => [k.id, offered(k, row[k.id]) ? row[k.id] : FIRST_MANAGER[k.id]]));
export const sameManager = (a, b) => IDS.every((id) => a[id] === b[id]);

/** Where a headband sits on each hair, from where it was drawn: [right, down]. */
const SEAT = { tassel: [3, 22], "c-curl": [-2, 22], hush: [3, 18], "s-curl": [4, 20], straight: [3, -4], grace: [3, 18], ponytail: [-2, 28], bun: [0, 40] };
/** The pictures of a manager from the back to the front: [name, right, down]. Only some hair has see-through bangs of its own, under the eyebrows. */
export const managerLayers = ({ face, hair, eye, brow, mouth, headband, shirt }, has) => [`back-${hair}`, `body-${shirt}`, `face-${face}`, `mouth-${mouth}`, `bang-${hair}`, `brow-${brow}`, `eye-${eye}`, `hair-${hair}`, `band-${headband}`]
	.map((n) => [`mgr-${n}`, ...(n.startsWith("band-") && SEAT[hair] || [0, 0])]).filter(([n]) => has(n));

/**
 * What of the sheet is shown where ("circle": round, "hello": three by four, "figure": .pp-slot's shape). A bun, a
 * ponytail and what stands on some headbands need more room, above the sheet's own top in the circle.
 */
export function managerBox({ hair, headband }, where) {
	const tall = ["ponytail", "bun"].includes(hair) || ["balls", "hearts", "squirrel"].includes(headband);
	return { circle: tall ? [42, -30, 880, 880] : [82, 30, 800, 800], hello: tall ? [103, 0, 790, 1053] : [132, 34, 700, 933],
		figure: hair === "ponytail" ? [211, -32, 680, 1660] : [148, 0, 667, 1628] }[where];
}
