// Managers of a semester from before the 운영진 tab, for their row on /players/ (functions/players.js): the hand-edited
// src/data/past-managers.json, { semester: [{ board: an id in board.json, role }] }, with the name the About page has.
import board from "../data/board.json" with { type: "json" };
import past from "../data/past-managers.json" with { type: "json" };

/** [{ season, name, role }] */
export const PAST = Object.entries(past).flatMap(([season, people]) => people.flatMap(({ board: id, role }) => board.filter((b) => b.member_id === id).map(({ name }) => ({ season, name, role }))));
