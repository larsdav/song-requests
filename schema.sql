-- Song Requests schema (Cloudflare D1 / SQLite) — v2 (multi-event)
-- Fresh install: run this file. Upgrading the v1 database: run migrations/0002_multi_event.sql.

-- Events (weddings/gigs). Each has its own guest link /e/<slug>, requests, and Do-Not-Play list.
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,                     -- e.g. "Sam & Alex"
  event_date TEXT NOT NULL,               -- YYYY-MM-DD
  theme_color TEXT NOT NULL DEFAULT '',   -- optional #rrggbb accent for the guest page/card
  status TEXT NOT NULL DEFAULT 'active',  -- active | archived
  paused INTEGER NOT NULL DEFAULT 0,      -- 1 = guests can't request right now
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- The shared song library lives in a versioned table named in meta.library_table
-- (e.g. songs_1792811442938), created per upload:
--   CREATE TABLE songs_<ts> (key TEXT PRIMARY KEY, title TEXT NOT NULL, artist TEXT NOT NULL DEFAULT '') WITHOUT ROWID;
-- WITHOUT ROWID + key PK means one row write per song (no secondary index), and the old
-- table is dropped instead of row-deleted, so replacing a 35k library costs ~35k of the free
-- tier's 100k rows-written/day. key = songKey(title, artist) from public/lib/songs.js.

-- Requests are denormalized (title/artist copied in) so an event's history survives library changes.
CREATE TABLE IF NOT EXISTS requests (
  event_id INTEGER NOT NULL,
  song_key TEXT NOT NULL,
  title TEXT NOT NULL,
  artist TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queue',   -- queue | played | skipped
  votes INTEGER NOT NULL DEFAULT 0,       -- cached COUNT of votes rows (keeps polling cheap)
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (event_id, song_key)
) WITHOUT ROWID;

-- One vote per (event, song, device). The optional note (dedication) rides on the vote; only the DJ sees it.
CREATE TABLE IF NOT EXISTS votes (
  event_id INTEGER NOT NULL,
  song_key TEXT NOT NULL,
  device TEXT NOT NULL,
  ip TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (event_id, song_key, device)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_votes_device_time ON votes(device, created_at);
CREATE INDEX IF NOT EXISTS idx_votes_ip_time ON votes(ip, created_at);
CREATE INDEX IF NOT EXISTS idx_votes_notes ON votes(event_id, song_key) WHERE note <> '';

-- Per-event Do Not Play list: hidden from that event's guest search and rejected by the API.
CREATE TABLE IF NOT EXISTS do_not_play (
  event_id INTEGER NOT NULL,
  song_key TEXT NOT NULL,
  title TEXT NOT NULL,
  artist TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (event_id, song_key)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT OR IGNORE INTO meta (key, value) VALUES ('library_table', '');
INSERT OR IGNORE INTO meta (key, value) VALUES ('library_version', '0');
INSERT OR IGNORE INTO meta (key, value) VALUES ('library_count', '0');
INSERT OR IGNORE INTO meta (key, value) VALUES ('library_updated', '0');
INSERT OR IGNORE INTO meta (key, value) VALUES ('library_source', '');
