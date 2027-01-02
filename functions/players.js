// The public pages with players' characters on them, /players/, /players/<id>/ and /hall-of-fame/: the ones members
// made in My KICKS are written in as the page is sent. The pages are built without them (Astro); here every data-character="<the id in
// /players/<id>/>" of a player who has one gets a data-look with what is needed to draw it:
//   { face, skin, hair, dye, eye, brow, mouth, glasses, ...worn } or, for a hand-drawn original, { drawing, ...worn }
//   worn = socks, boots, ears, number, band; or, for a manager, { face, hair, eye, brow, mouth, headband, shirt }
// The uniform isn't in it: the page is built with what each player's team wears (data-kit, src/lib/character/team-kit.js).
// The Hall of Fame has no managers: its poses are the player's own character (or the initials and the trophy, as built).
// So the page knows from its first moment who has one: it keeps that place free, at its final size, and the
// browser draws it there (src/lib/character/on-page.ts). Nobody sees something else first.
//
// Open to anyone, so nothing else goes in: never a member id, a league player_id, a name, an address or a time.
// Only members linked to a league player who has a page, with a character saved (readShown in
// src/lib/my-character.js). Read on every visit: a save is there on the next load. When they can't be read, or
// not soon enough, the page goes out as it was built, with everyone's initials and the trophies by themselves.
import profiles from "../src/data/player_profiles.json" with { type: "json" };
import leagues from "../src/data/leagues.json" with { type: "json" };
import teamInfo from "../src/data/team-info.json" with { type: "json" };
import { isCaptain } from "./api/my.js";
import { readShown } from "../src/lib/my-character.js";
import { isCharacter } from "../src/lib/character/parts.js";

const WAIT_MS = 2000;

export const isPlayersPath = (pathname) => /^\/(?:players\/(?:[^/]+\/)?|hall-of-fame\/)$/.test(pathname);

/** { "<the id in /players/<id>/>": character }, only ones the page can draw. */
async function characters(env, data, managers) {
	const shown = await readShown({ db: env.MEMBERS_DB, managers, isCaptain: (id) => isCaptain(data, id) });
	const page = new Map(data.profiles.map((p) => [p.player_id, p.id]));
	return Object.fromEntries(shown.filter((s) => page.has(s.player_id) && isCharacter(s.character)).map((s) => [page.get(s.player_id), s.character]));
}

const attribute = (value) => JSON.stringify(value).replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`);
export const mark = (html, shown) => html.replace(/ data-character="([^"]+)"/g, (as, id) => (Object.hasOwn(shown, id) ? `${as} data-look="${attribute(shown[id])}"` : as));

/** deps: { profiles?, leagues?, teamInfo?, wait? } — stand-ins for tests and the local Worker. */
export async function handlePlayers(request, env, deps = {}) {
	if (request.method !== "GET") return env.ASSETS.fetch(request);
	const data = { profiles: deps.profiles ?? profiles, leagues: deps.leagues ?? leagues, teamInfo: deps.teamInfo ?? teamInfo };
	// Asked for whole: "not changed since" would be about the built page, not about who has a character now.
	const headers = new Headers(request.headers);
	for (const h of ["If-None-Match", "If-Modified-Since"]) headers.delete(h);
	let timer;
	const shown = Promise.race([characters(env, data, !new URL(request.url).pathname.startsWith("/hall-of-fame/")).catch(() => ({})), new Promise((r) => { timer = setTimeout(r, deps.wait ?? WAIT_MS, {}); })]).finally(() => clearTimeout(timer));
	const page = await env.ASSETS.fetch(new Request(request, { headers }));
	if (page.status !== 200 || !page.headers.get("Content-Type")?.startsWith("text/html")) return page;
	const out = new Headers(page.headers);
	for (const h of ["ETag", "Last-Modified", "Content-Length"]) out.delete(h);
	out.set("Cache-Control", "no-cache");
	return new Response(mark(await page.text(), await shown), { headers: out });
}
