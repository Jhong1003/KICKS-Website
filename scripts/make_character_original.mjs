#!/usr/bin/env node
// 내 캐릭터: turns a hand-drawn original, taken apart into layers (PNG, all the same size), into the
// pictures the page loads. Each one is cut to its own edges and saved lossless in
// src/assets/character-originals/<drawing>-<layer>.webp; where it goes back is kept in
// src/lib/character/originals.json. Run it only when a drawing is added or redrawn:
//
//   node scripts/make_character_original.mjs <drawing's code> <folder with the layers>
//
// Layers, from the back: base (the drawing without the armband), uniform (where the shirt is, coloured
// by `wear` in src/lib/character/originals.js: colours are changed there, not here), flag-l and flag-r
// (the sleeves' flags), band (the captain's armband).
import sharp from "sharp";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url)), out = join(root, "src/assets/character-originals"), list = join(root, "src/lib/character/originals.json");
const [code, from] = process.argv.slice(2);
if (!/^[a-z0-9]{1,16}$/.test(code ?? "") || !from) { console.error("node scripts/make_character_original.mjs <drawing's code> <folder with the layers>"); process.exit(1); }
mkdirSync(out, { recursive: true });
const places = existsSync(list) ? JSON.parse(readFileSync(list, "utf8")) : {};
let bytes = 0;
for (const layer of ["base", "uniform", "flag-l", "flag-r", "band"]) {
	const file = join(from, `${layer}.png`), { data, info } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
	let left = info.width, right = 0, top = info.height, bottom = 0;
	for (let i = 0; i < info.width * info.height; i++) if (data[i * 4 + 3]) {
		const x = i % info.width, y = Math.floor(i / info.width);
		left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y);
	}
	const cut = await sharp(file).extract({ left, top, width: right - left + 1, height: bottom - top + 1 }).webp({ lossless: true, effort: 6 }).toBuffer();
	writeFileSync(join(out, `${code}-${layer}.webp`), cut);
	places[`${code}-${layer}`] = [left, top];
	bytes += cut.length;
	console.log(`${layer}: ${right - left + 1} x ${bottom - top + 1}, ${(cut.length / 1000).toFixed(0)} KB`);
}
writeFileSync(list, `{\n${Object.entries(places).map(([k, v]) => `\t${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(",\n")}\n}\n`);
console.log(`${(bytes / 1e6).toFixed(2)} MB`);
