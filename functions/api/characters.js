// GET /api/characters: the characters members made in My KICKS, for the public player pages (/players/ and
// /players/<id>/), which draw them in the browser (src/lib/character/on-page.ts). Open to anyone, so the
// answer holds only what is needed to draw them, under the player's public page address:
//   200 { characters: { "<the id in /players/<id>/>": { face, skin, hair, eye, brow, glasses, ...worn }
//         or, for a hand-drawn original, { drawing, ...worn } } }   worn = kit, socks, boots, ears, number, band
// Never a member id, a league player_id, a name, an address or a time. Only members linked to a league player
// who has a page, with a character saved (readShown in src/lib/my-character.js); everyone else is not in it,
// and the page keeps their initials. Read on every visit and never cached: a save is there on the next load.
import profiles from "../../src/data/player_profiles.json" with { type: "json" };
import leagues from "../../src/data/leagues.json" with { type: "json" };
import teamInfo from "../../src/data/team-info.json" with { type: "json" };
import { isCaptain } from "./my.js";
import { readShown } from "../../src/lib/my-character.js";

const HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex" };
const respond = (body, status = 200) => Response.json(body, { status, headers: HEADERS });

/** deps: { profiles?, leagues?, teamInfo? } — stand-ins for tests and the local Worker. */
export async function handleCharacters(request, env, deps = {}) {
	if (request.method !== "GET") return respond({ unavailable: true }, 405);
	const data = { profiles: deps.profiles ?? profiles, leagues: deps.leagues ?? leagues, teamInfo: deps.teamInfo ?? teamInfo };
	try {
		const shown = await readShown({ db: env.MEMBERS_DB, isCaptain: (id) => isCaptain(data, id) });
		const page = new Map(data.profiles.map((p) => [p.player_id, p.id]));
		return respond({ characters: Object.fromEntries(shown.filter((s) => page.has(s.player_id)).map((s) => [page.get(s.player_id), s.character])) });
	} catch {
		return respond({ unavailable: true }, 503);
	}
}
