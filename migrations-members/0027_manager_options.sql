-- My KICKS 내 캐릭터: more to pick for the manager (member_managers, 0026): skin tone, hair colour, eye colour, blush,
-- glasses, earrings and what is held. Codes only, like the rest. The defaults are how a manager looked before, so the
-- saved ones stay exactly as they are. A hairpin is kept in `headband` (one or the other). 0001-0026 unchanged.
ALTER TABLE member_managers ADD COLUMN skin TEXT NOT NULL DEFAULT '3' CHECK (length(skin) BETWEEN 1 AND 16 AND skin NOT GLOB '*[^a-z0-9-]*');
ALTER TABLE member_managers ADD COLUMN dye TEXT NOT NULL DEFAULT 'black' CHECK (length(dye) BETWEEN 1 AND 16 AND dye NOT GLOB '*[^a-z0-9-]*');
ALTER TABLE member_managers ADD COLUMN iris TEXT NOT NULL DEFAULT 'brown' CHECK (length(iris) BETWEEN 1 AND 16 AND iris NOT GLOB '*[^a-z0-9-]*');
ALTER TABLE member_managers ADD COLUMN blush TEXT NOT NULL DEFAULT 'normal' CHECK (length(blush) BETWEEN 1 AND 16 AND blush NOT GLOB '*[^a-z0-9-]*');
ALTER TABLE member_managers ADD COLUMN glasses TEXT NOT NULL DEFAULT 'none' CHECK (length(glasses) BETWEEN 1 AND 16 AND glasses NOT GLOB '*[^a-z0-9-]*');
ALTER TABLE member_managers ADD COLUMN ears TEXT NOT NULL DEFAULT 'none' CHECK (length(ears) BETWEEN 1 AND 16 AND ears NOT GLOB '*[^a-z0-9-]*');
ALTER TABLE member_managers ADD COLUMN prop TEXT NOT NULL DEFAULT 'none' CHECK (length(prop) BETWEEN 1 AND 16 AND prop NOT GLOB '*[^a-z0-9-]*');
