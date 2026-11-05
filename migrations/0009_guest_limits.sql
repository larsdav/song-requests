-- v9 -> v10 (guest limits): how many songs one phone can have waiting, and guests the DJ blocked.
-- Additive only. Run this BEFORE deploying the new Worker.
ALTER TABLE events ADD COLUMN guest_cap INTEGER NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS blocked_devices (
  event_id INTEGER NOT NULL,
  device TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (event_id, device)
) WITHOUT ROWID;
