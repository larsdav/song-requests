-- v8 -> v9 (planning round): planning deadline, couple activity, clean-only nights, the couple's change log
-- (daily email to the DJ) and guests asking for songs that aren't in the library.
-- Additive only (new columns with defaults, new tables). Run this BEFORE deploying the new Worker.
ALTER TABLE events ADD COLUMN plan_lock TEXT NOT NULL DEFAULT '';
ALTER TABLE events ADD COLUMN plan_edited_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN plan_seen_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN plan_mailed_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN clean_only INTEGER NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS plan_changes (
  event_id INTEGER NOT NULL,
  at INTEGER NOT NULL,
  line TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_plan_changes ON plan_changes(event_id, at);
CREATE TABLE IF NOT EXISTS song_asks (
  event_id INTEGER NOT NULL,
  ask_key TEXT NOT NULL,
  device TEXT NOT NULL,
  title TEXT NOT NULL,
  artist TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'new',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (event_id, ask_key, device)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_asks_device_time ON song_asks(device, created_at);
