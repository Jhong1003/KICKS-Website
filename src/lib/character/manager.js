// 내 캐릭터, the manager: a second character of its own beside the player's (parts.js), with its own body, faces
// and hair, in the staff's MANAGER shirt. Whoever is on the staff this semester can make one, and keeps it
// (src/lib/my-character.js). Nothing is shared with the player's parts: no team uniform, number or armband, and the skin,
// hair and eye colours are its own (manager-paint.js). Shared by the screen (maker.ts), the drawing (draw.ts) and the server.
// A code is what gets stored: never reuse or rename one. The pictures are src/assets/character/mgr-*.webp.

/** { id, en, ko, items: [code, en, ko] }, in the order shown. `headband` is what tells a manager from the other characters; a hairpin is one of them, so it is one or the other. */
export const MANAGER_KINDS = Object.freeze([
	{ id: "face", en: "Face", ko: "얼굴형", items: [["slim", "Slim", "갸름형"], ["oval", "Oval", "계란형"], ["round", "Round", "둥근형"]] },
	{ id: "skin", en: "Skin", ko: "피부색", items: ["1", "2", "3", "4", "5", "6"].map((n) => [n, `Tone ${n}`, `${n}번`]) },
	{ id: "hair", en: "Hair", ko: "머리", items: [
		["see-through", "Long, see-through bangs", "시스루 레이어드"], ["tassel", "Tassel cut", "태슬컷"], ["c-curl", "C-curl bob", "C컬 단발"], ["hush", "Hush cut", "중단발 허쉬컷"],
		["s-curl", "S-curl bob", "S컬 단발"], ["straight", "Long straight", "긴 생머리"], ["grace", "Grace perm", "그레이스펌"], ["ponytail", "High ponytail", "하이 포니테일"], ["bun", "High bun", "하이 번"],
		["half-up", "Wavy half-up", "웨이브 반묶음"], ["low-ponytail", "Low ponytail", "로우 포니테일"], ["low-bun", "Natural low bun", "내추럴 로우 번"]] },
	{ id: "dye", en: "Hair color", ko: "머리 색", items: [["black", "Black", "블랙"], ["dark-brown", "Dark brown", "다크 브라운"], ["brown", "Brown", "브라운"], ["ash", "Ash brown", "애쉬 브라운"], ["blond", "Light blond", "밝은 금발"],
		["choco", "Chocolate brown", "초코 브라운"], ["ash-beige", "Ash beige", "애쉬 베이지"], ["burgundy", "Burgundy brown", "버건디 브라운"]] },
	{ id: "eye", en: "Eyes", ko: "눈", items: [
		["default", "Basic", "기본"], ["round", "Round", "둥근 눈"], ["long", "Long", "가로로 긴 눈"], ["puppy", "Puppy", "강아지상"], ["cat", "Cat", "고양이상"], ["smile", "Smiling", "웃는 눈"]] },
	{ id: "iris", en: "Eye color", ko: "눈동자 색", items: [["black", "Black", "블랙"], ["dark-brown", "Dark brown", "다크 브라운"], ["brown", "Brown", "브라운"], ["light-brown", "Light brown", "라이트 브라운"]] },
	{ id: "brow", en: "Brows", ko: "눈썹", items: [
		["straight", "Straight", "기본 일자형"], ["arch", "Arched", "아치형"], ["raised", "Raised", "올라간 눈썹"], ["thick", "Thick", "도톰한 일자형"], ["soft", "Soft", "순한 눈썹"]] },
	{ id: "mouth", en: "Mouth", ko: "입", items: [["closed", "Closed", "다문 입"], ["smile", "Smile", "기본 미소"], ["big", "Big smile", "활짝 웃는 입"], ["half", "Half smile", "한쪽 미소"]] },
	{ id: "blush", en: "Blush", ko: "볼터치", items: [["none", "None", "없음"], ["light", "Light", "연하게"], ["normal", "Normal", "기본"], ["strong", "Strong", "진하게"]] },
	{ id: "glasses", en: "Glasses", ko: "안경", items: [["none", "None", "없음"], ["round", "Black round", "검정 원형"], ["horn", "Brown horn-rimmed", "브라운 뿔테"], ["clear", "Clear", "투명테"], ["gold", "Gold", "금테"]] },
	{ id: "headband", en: "Headband or pin", ko: "머리띠·핀", items: [
		["none", "None", "없음"], ["gold", "Black and gold", "블랙&골드"], ["navy", "White and navy", "화이트&네이비 로고"], ["blue", "Blue KICKS", "블루 KICKS"], ["ribbon", "Navy and white ribbon", "네이비&화이트 리본"],
		["daisy", "Daisies and pearls", "데이지 진주"], ["balls", "Soccer balls", "축구공 응원"], ["hearts", "KICKS hearts", "KICKS 하트 응원"], ["squirrel", "Squirrel ears", "다람쥐 귀&도토리"],
		["pin-daisy", "Daisy pin", "데이지 핀"], ["pin-heart", "Red heart pin", "빨간 하트 핀"]] },
	{ id: "ears", en: "Earrings", ko: "귀걸이", items: [["none", "None", "없음"], ["pearl", "Pearls", "진주"], ["gold", "Gold rings", "골드 링"], ["silver", "Silver rings", "실버 링"], ["heart", "Hearts", "하트"]] },
	{ id: "prop", en: "Item", ko: "소품", items: [["none", "None", "없음"], ["staff", "STAFF pass", "STAFF 명찰"], ["board", "Tactics clipboard", "전술 클립보드"], ["camera", "Camera", "카메라"], ["bottle", "KICKS bottle", "KICKS 물병"]] },
	{ id: "shirt", en: "Uniform", ko: "유니폼", items: [["black", "Black", "검정"], ["white", "White", "흰색"], ["blue", "Blue", "파랑"], ["burgundy", "Burgundy", "버건디"]] },
]);
/** How the screen starts, and what stands in for a saved part that is no longer offered. */
export const FIRST_MANAGER = Object.freeze({ face: "oval", hair: "see-through", eye: "default", brow: "straight", mouth: "smile", headband: "none", shirt: "black",
	skin: "3", dye: "black", iris: "brown", blush: "normal", glasses: "none", ears: "none", prop: "none" });

const IDS = MANAGER_KINDS.map((k) => k.id);
const offered = (kind, code) => typeof code === "string" && kind.items.some(([c]) => c === code);
/** Whether a character, as stored or as drawn, is a manager. */
export const isManager = (x) => Object.hasOwn(x, "headband");
/** A whole manager: every part is one that is offered, and nothing else is in it. */
export const isManagerLook = (x) => Boolean(x) && typeof x === "object" && !Array.isArray(x) && Object.keys(x).length === IDS.length && MANAGER_KINDS.every((k) => Object.hasOwn(x, k.id) && offered(k, x[k.id]));
/** Smiling eyes are two lines: there is no eye colour to see. */
export const NO_IRIS = Object.freeze(["smile"]);
/** A stored row as a manager that can be drawn. */
export const toManager = (row) => Object.fromEntries(MANAGER_KINDS.map((k) => [k.id, offered(k, row[k.id]) ? row[k.id] : FIRST_MANAGER[k.id]]));
export const sameManager = (a, b) => IDS.every((id) => a[id] === b[id]);

/** Where a headband sits on each hair, from where it was drawn: [right, down]. */
const SEAT = { tassel: [3, 22], "c-curl": [-2, 22], hush: [3, 18], "s-curl": [4, 20], straight: [3, -4], grace: [3, 18], ponytail: [-2, 28], bun: [0, 40], "low-ponytail": [0, 20], "low-bun": [0, 20] };
/** And a hairpin. */
const PIN = { tassel: [6, 0], hush: [14, 4], "s-curl": [6, 0], straight: [6, 0], grace: [6, 0], ponytail: [16, 4], bun: [16, 4], "half-up": [6, 0], "low-ponytail": [16, 4], "low-bun": [16, 4] };
/** What is held takes the place of an arm or both: the body is drawn without them, and the prop comes with its own. */
const HELD = { board: "-one", camera: "-two", bottle: "-bottle" };
/** The pictures of a manager from the back to the front: [name, right, down]. Only some hair has see-through bangs of its own, under the eyebrows. What hangs from the neck goes under the hair, what is held at the side over it. */
export function managerLayers({ face, hair, eye, brow, mouth, headband, shirt, glasses, ears, prop }, has) {
	const held = [[`prop-${prop}`], [`arm-${prop}`]], over = ["board", "bottle"].includes(prop);
	return [[`back-${hair}`], [`body-${shirt}${HELD[prop] ?? ""}`], ...(over ? [] : held), [`face-${face}`], [`mouth-${mouth}`], [`bang-${hair}`], [`brow-${brow}`], [`eye-${eye}`], [`glasses-${glasses}`], [`hair-${hair}`], [`ears-${ears}`],
		[`band-${headband}`, (headband.startsWith("pin-") ? PIN : SEAT)[hair]], ...(over ? held : [])].map(([n, at = [0, 0]]) => [`mgr-${n}`, ...at]).filter(([n]) => has(n));
}

/**
 * What of the sheet is shown where ("circle": round, "hello": three by four, "figure": .pp-slot's shape). A bun, a
 * ponytail and what stands on some headbands need more room, above the sheet's own top in the circle.
 */
export function managerBox({ hair, headband }, where) {
	const tall = ["ponytail", "bun"].includes(hair) || ["balls", "hearts", "squirrel"].includes(headband);
	return { circle: tall ? [42, -30, 880, 880] : [82, 30, 800, 800], hello: tall ? [103, 0, 790, 1053] : [132, 34, 700, 933],
		figure: hair === "ponytail" ? [211, -32, 680, 1660] : [148, 0, 667, 1628] }[where];
}
