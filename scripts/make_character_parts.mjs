#!/usr/bin/env node
// 내 캐릭터 만들기: turns the drawn parts (PNG, all on the same 963 x 1632 sheet) into the
// pictures the page loads. Each one is cut to its own edges and saved lossless in
// src/assets/character/<part>.webp; where it goes back on the sheet is kept in
// src/lib/character/pack.json. Run it only when a part is added or redrawn, with just those in the folder:
// every other part stays as it is (one no longer used is deleted by hand, there and in pack.json).
//
//   node scripts/make_character_parts.mjs <folder with the PNG parts> [<another folder> ...]
//
// The same name in a later folder replaces the earlier one. Which parts a member can pick, and their
// names: src/lib/character/parts.js; what is worn, and its colours: src/lib/character/outfit.js.
// `uniform`, `shirt` and `vest` (FA26: a vest over a short-sleeved shirt), `socks` and `boots` hold no
// colours but how light, trim or outline each pixel is (`wear` there). back-<hair> is what of the hair is
// seen behind the head, shade-<hair> its shadow on the forehead: both go with hair-<hair>. original-<drawing> is a hand-drawn original, in silver earrings; -ears-none and -ears-gold are
// the few pixels that differ. It stands a little higher on the sheet than the parts (draw.ts).
// pose-<part>: arms, hands, bench and cup of the poses in the Hall of Fame (pose.ts), at the original's height, on the
// confirmed poses' own 1223 x 1632 sheet: 130 more on both sides, so a part may start left of the site's sheet (x < 0).
// pose-cut-<part> is no picture but what is taken away of a figure there.
// mgr-<part>: the manager (src/lib/character/manager.js), in its own colours (others are put on when drawn, manager-paint.js): body-<shirt>, face, eye, brow,
// mouth, glasses, ears (earrings), band-<headband or pin>, prop-<prop> with arm-<prop> in front of it and the body without the arms that hold it
// (body-<shirt>-one, -two, -bottle), and of each hair back (behind the body), hair (in front) and, where the forehead shows through it, bang (under the eyebrows).
import sharp from "sharp";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url)), out = join(root, "src/assets/character"), packed = join(root, "src/lib/character/pack.json"), SHEET = [963, 1632], WIDER = 130;
const folders = process.argv.slice(2);
if (!folders.length) { console.error("node scripts/make_character_parts.mjs <folder with the PNG parts> [<another folder> ...]"); process.exit(1); }
// Left out: the first uniforms' drafts, and what a later drawing took the place of (back-wolf, mouth-ajar).
const where = new Map(folders.flatMap((from) => readdirSync(from).filter((f) => f.endsWith(".png") && !/^(kit-|hair-wolf-back|mouth-small)/.test(f)).map((f) => [f, join(from, f)])));
const files = [...where.keys()].sort();
const pack = JSON.parse(readFileSync(packed, "utf8"));
let bytes = 0;
for (const f of files) {
	const { data, info } = await sharp(where.get(f)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
	const from = f.startsWith("pose-") ? WIDER : 0;
	if (info.width !== SHEET[0] + from * 2 || info.height !== SHEET[1]) throw new Error(`${f}: not ${SHEET[0] + from * 2} x ${SHEET[1]}`);
	let left = info.width, right = 0, top = info.height, bottom = 0;
	for (let i = 0; i < info.width * info.height; i++) if (data[i * 4 + 3]) {
		const x = i % info.width, y = Math.floor(i / info.width);
		left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y);
	}
	// Two hairstyles' drawings have another file name; on the site they are "shaggy" and "wolf".
	const name = f.slice(0, -4).replace("-president", "-shaggy").replace("hair-wolf-front", "hair-wolf");
	const cut = await sharp(where.get(f)).extract({ left, top, width: right - left + 1, height: bottom - top + 1 }).webp({ lossless: true, effort: 6 }).toBuffer();
	writeFileSync(join(out, `${name}.webp`), cut);
	pack[name] = [left - from, top];
	bytes += cut.length;
}
const sorted = Object.entries(pack).sort(([a], [b]) => (`${a}.` < `${b}.` ? -1 : 1));
writeFileSync(packed, `{\n${sorted.map(([k, v]) => `\t${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(",\n")}\n}\n`);
console.log(`${files.length} parts, ${(bytes / 1e6).toFixed(2)} MB`);
