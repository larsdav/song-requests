-- v4 -> v5 (Round 4): guest names, couple's guest-requests setting, Nice to Play, artist/genre
-- Do Not Play rules. Additive only (no row rewrites). Special-moment song pickers need no SQL: they
-- live in events.plan_notes as {v:2, moments, other}, and older free-text notes are converted on read.
ALTER TABLE events ADD COLUMN guest_requests TEXT NOT NULL DEFAULT 'free';   -- free | discretion | off
ALTER TABLE events ADD COLUMN guest_requests_by TEXT NOT NULL DEFAULT '';    -- '' | couple | dj (who set it last)
ALTER TABLE events ADD COLUMN rules_rev INTEGER NOT NULL DEFAULT 0;          -- bumps when artist/genre rules change
ALTER TABLE votes ADD COLUMN name TEXT NOT NULL DEFAULT '';                   -- guest first name (DJ-only)
ALTER TABLE must_play ADD COLUMN list TEXT NOT NULL DEFAULT 'must';           -- must | nice
CREATE TABLE IF NOT EXISTS dnp_rules (
  event_id INTEGER NOT NULL,
  kind TEXT NOT NULL,                     -- artist | genre
  value TEXT NOT NULL,                    -- normalized primary artist, or normalized genre words
  label TEXT NOT NULL,                    -- as typed / picked
  source TEXT NOT NULL DEFAULT 'dj',      -- dj | couple
  keys TEXT NOT NULL DEFAULT '[]',        -- JSON group keys it covers in the current library
  n INTEGER NOT NULL DEFAULT 0,           -- number of songs it covers
  created_at INTEGER NOT NULL,
  PRIMARY KEY (event_id, kind, value)
) WITHOUT ROWID;
