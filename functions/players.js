// The public pages with players' characters on them, /players/, /players/<id>/ and /hall-of-fame/: the ones members
// made in My KICKS are written in as the page is sent. The pages are built without them (Astro); here every data-character="<the id in
// /players/<id>/>" of a player who has one gets a data-look with what is needed to draw it:
//   { face, skin, hair, dye, eye, brow, mouth, glasses, ...worn } or, for a hand-drawn original, { drawing, ...worn }
//   worn = socks, boots, ears, number, band; or, for a manager, { face, skin, hair, dye, eye, iris, brow, mouth, blush, glasses, headband, ears, prop, shirt }
// The uniform isn't in it: the page is built with what each player's team wears (data-kit, src/lib/character/team-kit.js).
// The Hall of Fame has no managers: its poses are the player's own character (or the initials and the trophy, as built).
// So the page knows from its first moment who has one: it keeps that place free, at its final size, and the
// browser draws it there (src/lib/character/on-page.ts). Nobody sees something else first.
//
// /players/ also gets the managers of each semester it has a row for (data-managers="SP27", hidden as built): a
// data-people with [{ name, roles, look?, kit?, vest? }], from who holds a PR, Club or Match role then (the 운영진 tab),
// or, for a semester from before that tab, from src/data/past-managers.json (names from the About page's board.json);
// look = the character they saved last, in what their last team wears. Nobody, or not to be read: the row stays hidden.
//
// Open to anyone, so nothing else goes in (a manager's name is the one name there is): never a member id, a league player_id, a name, an address or a time.
// Only members linked to a league player who has a page, with a character saved (readShown in
// src/lib/my-character.js). Read on every visit: a save is there on the next load. When they can't be read, or
// not soon enough, the page goes out as it was built, with everyone's initials and the trophies by themselves.
import profiles from "../src/data/player_profiles.json" with { type: "json" };
import leagues from "../src/data/leagues.json" with { type: "json" };
import teamInfo from "../src/data/team-info.json" with { type: "json" };
import teamKits from "../src/data/team-kits.json" with { type: "json" };
import { isCaptain, uniformNow } from "./api/my.js";
import { readManagers, readShown } from "../src/lib/my-character.js";
import { isCharacter } from "../src/lib/character/parts.js";
import { PAST } from "../src/lib/past-managers.js";

const WAIT_MS = 2000;

export const isPlayersPath = (pathname) => /^\/(?:players\/(?:[^/]+\/)?|hall-of-fame\/)$/.test(pathname);

/** { "<the id in /players/<id>/>": character }, only ones the page can draw. */
async function characters(env, data, managers) {
	const shown = await readShown({ db: env.MEMBERS_DB, managers, isCaptain: (id) => isCaptain(data, id) });
	const page = new Map(data.profiles.map((p) => [p.player_id, p.id]));
	return Object.fromEntries(shown.filter((s) => page.has(s.player_id) && isCharacter(s.character)).map((s) => [page.get(s.player_id), s.character]));
}

/** { SP27: [{ name, roles, look?, kit?, vest? }] } for the page's rows. */
async function managersOf(env, data) {
	const out = {};
	for (const { season, name, roles, player_id, character } of await readManagers({ db: env.MEMBERS_DB, past: data.past, isCaptain: (id) => isCaptain(data, id) })) {
		const { kit, vest } = uniformNow(data, player_id);
		(out[season] ??= []).push({ name, roles, ...(character && isCharacter(character) && { look: character, kit, vest }) });
	}
	return out;
}

const attribute = (value) => JSON.stringify(value).replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`);
export const mark = (html, shown) => html.replace(/ data-character="([^"]+)"/g, (as, id) => (Object.hasOwn(shown, id) ? `${as} data-look="${attribute(shown[id])}"` : as));

export const list = (html, people) => html.replace(/ data-managers="([^"]+)"/g, (as, season) => (Object.hasOwn(people, season) ? `${as} data-people="${attribute(people[season])}"` : as));

/** deps: { profiles?, leagues?, teamInfo?, teamKits?, past?, wait? } — stand-ins for tests and the local Worker. */
export async function handlePlayers(request, env, deps = {}) {
	if (request.method !== "GET") return env.ASSETS.fetch(request);
	const data = { profiles: deps.profiles ?? profiles, leagues: deps.leagues ?? leagues, teamInfo: deps.teamInfo ?? teamInfo, teamKits: deps.teamKits ?? teamKits, past: deps.past ?? PAST };
	// Asked for whole: "not changed since" would be about the built page, not about who has a character now.
	const headers = new Headers(request.headers);
	for (const h of ["If-None-Match", "If-Modified-Since"]) headers.delete(h);
	const { pathname } = new URL(request.url);
	/** What is read, or nothing when it can't be, or not soon enough. */
	const soon = (read) => {
		let timer;
		return Promise.race([read.catch(() => ({})), new Promise((r) => { timer = setTimeout(r, deps.wait ?? WAIT_MS, {}); })]).finally(() => clearTimeout(timer));
	};
	const shown = soon(characters(env, data, !pathname.startsWith("/hall-of-fame/"))), people = pathname === "/players/" ? soon(managersOf(env, data)) : {};
	const page = await env.ASSETS.fetch(new Request(request, { headers }));
	if (page.status !== 200 || !page.headers.get("Content-Type")?.startsWith("text/html")) return page;
	const out = new Headers(page.headers);
	for (const h of ["ETag", "Last-Modified", "Content-Length"]) out.delete(h);
	out.set("Cache-Control", "no-cache");
	return new Response(list(mark(await page.text(), await shown), await people), { headers: out });
}
