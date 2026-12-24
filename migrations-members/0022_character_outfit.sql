-- My KICKS 내 캐릭터: what the character wears besides its parts — uniform, socks, boots, earrings, shirt
-- number (0-99, NULL = none) and the captain's armband (src/lib/character/outfit.js). The same on the
-- picked parts (member_characters) and on a hand-drawn original (member_originals), each kept on its own.
-- Codes and a number only. Which codes exist, and who may wear the armband, is checked by the server when
-- it saves and again when it reads: a stored 1 alone never shows one. 0001-0021 unchanged.
-- What is already saved starts in the first clothes: a character made from parts in the white uniform
-- without a number, the original as it is drawn (silver earrings, black boots with two lines, number 7).
ALTER TABLE member_characters ADD COLUMN kit TEXT NOT NULL DEFAULT 'white' CHECK (length(kit) BETWEEN 1 AND 16 AND kit NOT GLOB '*[^a-z0-9-]*');
ALTER TABLE member_characters ADD COLUMN socks TEXT NOT NULL DEFAULT 'match' CHECK (length(socks) BETWEEN 1 AND 16 AND socks NOT GLOB '*[^a-z0-9-]*');
ALTER TABLE member_characters ADD COLUMN boots TEXT NOT NULL DEFAULT 'black' CHECK (length(boots) BETWEEN 1 AND 16 AND boots NOT GLOB '*[^a-z0-9-]*');
ALTER TABLE member_characters ADD COLUMN ears TEXT NOT NULL DEFAULT 'none' CHECK (length(ears) BETWEEN 1 AND 16 AND ears NOT GLOB '*[^a-z0-9-]*');
ALTER TABLE member_characters ADD COLUMN number INTEGER CHECK (number BETWEEN 0 AND 99);
ALTER TABLE member_characters ADD COLUMN band INTEGER NOT NULL DEFAULT 0 CHECK (band IN (0, 1));

ALTER TABLE member_originals ADD COLUMN socks TEXT NOT NULL DEFAULT 'match' CHECK (length(socks) BETWEEN 1 AND 16 AND socks NOT GLOB '*[^a-z0-9-]*');
ALTER TABLE member_originals ADD COLUMN boots TEXT NOT NULL DEFAULT 'lines' CHECK (length(boots) BETWEEN 1 AND 16 AND boots NOT GLOB '*[^a-z0-9-]*');
ALTER TABLE member_originals ADD COLUMN ears TEXT NOT NULL DEFAULT 'silver' CHECK (length(ears) BETWEEN 1 AND 16 AND ears NOT GLOB '*[^a-z0-9-]*');
ALTER TABLE member_originals ADD COLUMN number INTEGER DEFAULT 7 CHECK (number BETWEEN 0 AND 99);
