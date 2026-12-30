-- My KICKS 내 캐릭터: the mouth and the hair colour (src/lib/character/parts.js), picked like the other parts.
-- Codes only; which exist is checked by the server. 0001-0022 unchanged.
-- What is already saved keeps the mouth and the black hair it has. From here on the uniform is the team's
-- (src/lib/character/team-kit.js): `kit` stays as it was picked, and nothing new is written to it.
ALTER TABLE member_characters ADD COLUMN mouth TEXT NOT NULL DEFAULT 'calm' CHECK (length(mouth) BETWEEN 1 AND 16 AND mouth NOT GLOB '*[^a-z0-9-]*');
ALTER TABLE member_characters ADD COLUMN dye TEXT NOT NULL DEFAULT 'black' CHECK (length(dye) BETWEEN 1 AND 16 AND dye NOT GLOB '*[^a-z0-9-]*');
