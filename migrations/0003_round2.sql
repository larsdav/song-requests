-- v2 -> v3: request windows, couple planning page, must-play list, "now playing" status.
-- Request windows are local America/Chicago times "YYYY-MM-DDTHH:MM" ('' = no limit).
ALTER TABLE events ADD COLUMN open_local TEXT NOT NULL DEFAULT '';
ALTER TABLE events ADD COLUMN close_local TEXT NOT NULL DEFAULT '';
-- Couple planning link /p/<plan_token> (128-bit random hex). The DJ can regenerate it.
ALTER TABLE events ADD COLUMN plan_token TEXT NOT NULL DEFAULT '';
ALTER TABLE events ADD COLUMN plan_notes TEXT NOT NULL DEFAULT '';   -- JSON {first_dance, ...}
UPDATE events SET plan_token = lower(hex(randomblob(16))) WHERE plan_token = '';
CREATE UNIQUE INDEX IF NOT EXISTS idx_events_plan ON events(plan_token);
-- Who added a Do Not Play entry: 'dj' or 'couple'.
ALTER TABLE do_not_play ADD COLUMN source TEXT NOT NULL DEFAULT 'dj';
-- Must Play list (couple or DJ). item_key = library song key, or 'f' + key for free-text songs not in the library.
CREATE TABLE IF NOT EXISTS must_play (
  event_id INTEGER NOT NULL,
  item_key TEXT NOT NULL,
  title TEXT NOT NULL,
  artist TEXT NOT NULL DEFAULT '',
  in_library INTEGER NOT NULL DEFAULT 1,
  note TEXT NOT NULL DEFAULT '',          -- e.g. "First dance"
  source TEXT NOT NULL DEFAULT 'couple',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (event_id, item_key)
) WITHOUT ROWID;
-- requests.status gains 'playing' (at most one per event; enforced by the Worker in one transaction).
