-- v6 -> v7 (Must Play tracking): when the DJ marked a couple's Must Play / Nice to Play song as played
-- (0 = not marked). Additive only (no row rewrites). Run this BEFORE deploying the new Worker.
ALTER TABLE must_play ADD COLUMN played_at INTEGER NOT NULL DEFAULT 0;
