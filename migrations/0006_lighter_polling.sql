-- v5 -> v6 (lighter polling): per-event change counter. Additive only (no row rewrites).
-- The Worker bumps events.rev on every write that changes what the DJ booth, guests or the big
-- screen show; the DJ booth and big screen poll with ?rev=<last seen> and get a tiny
-- {unchanged:true, rev} reply when nothing changed. Run this BEFORE deploying the new Worker.
ALTER TABLE events ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;            -- change counter for cheap polling
