// What a player's team wears: nobody picks a uniform. Read from the hand-edited src/data/team-kits.json:
//   kits: league -> team_id -> a code of KITS (outfit.js). A new league's teams go in there with its rosters;
//     a team not in it, or no team at all, wears white.
//   vest_numbers: season -> player_id -> 1-14. FA26 had no uniforms but vests: each number was drawn once at
//     random (a few changed on request) and stays, never the same twice in a team. The number a member picks is for the uniforms.
// Nothing of it is stored with a character: a new league's rosters change what everyone wears by themselves.
import { KITS } from "./outfit.js";

const own = (x, key) => (x && Object.hasOwn(x, key) ? x[key] : undefined);

/** { kit, vest }: the uniform's code, and the number on it when it is a vest (else null). `data` = team-kits.json. */
export function wornIn(data, league, teamId, playerId) {
	const code = own(own(data.kits, league), teamId), kit = Object.hasOwn(KITS, code ?? "") ? code : "white";
	return { kit, vest: KITS[kit].vest ? own(own(data.vest_numbers, String(league).split("-")[0]), playerId) ?? null : null };
}
