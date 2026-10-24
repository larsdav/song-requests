-- Song Requests schema (Cloudflare D1 / SQLite) — v4
-- Fresh install: run this file. Upgrading: run migrations/0002_multi_event.sql (from v1) then 0003_round2.sql (from v2).

-- Events (weddings/gigs). Each has its own guest link /e/<slug>, requests, and Do-Not-Play list.
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,                     -- e.g. "Sam & Alex"
  event_date TEXT NOT NULL,               -- YYYY-MM-DD
  theme_color TEXT NOT NULL DEFAULT '',   -- optional #rrggbb accent for the guest page/card
  status TEXT NOT NULL DEFAULT 'active',  -- active | archived
  paused INTEGER NOT NULL DEFAULT 0,      -- 1 = guests can't request right now (overrides the window)
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  open_local TEXT NOT NULL DEFAULT '',    -- request window, America/Chicago "YYYY-MM-DDTHH:MM" ('' = no limit)
  close_local TEXT NOT NULL DEFAULT '',
  plan_token TEXT NOT NULL DEFAULT '',    -- couple planning link /p/<token> (128-bit random hex)
  plan_notes TEXT NOT NULL DEFAULT '',    -- JSON {first_dance, ...} from the couple
  display_name TEXT NOT NULL DEFAULT '',  -- couple names as guests see them ('' = use name)
  welcome TEXT NOT NULL DEFAULT '',       -- short welcome line, max 140 chars
  hashtag TEXT NOT NULL DEFAULT '',       -- e.g. #RogersWedding ('' = none)
  must_limit INTEGER NOT NULL DEFAULT 25  -- couple's Must Play limit (0 = unlimited)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_events_plan ON events(plan_token);

-- The shared song library lives in a versioned table named in meta.library_table
-- (e.g. songs_1792811442938), created per upload:
--   CREATE TABLE songs_<ts> (gkey TEXT NOT NULL, key TEXT NOT NULL, title TEXT NOT NULL,
--     artist TEXT NOT NULL DEFAULT '', base TEXT NOT NULL DEFAULT '', PRIMARY KEY (gkey, key)) WITHOUT ROWID;
-- (meta.library_schema = '2'.) WITHOUT ROWID + composite PK means one row write per song (no
-- secondary index), lookups by group key are PK-prefix scans, and the old table is dropped instead
-- of row-deleted, so replacing a 35k library costs ~35k of the free tier's 100k rows-written/day.
-- key = songKey(title, artist) (one version); gkey = groupKey(title, artist) (all versions of a
-- song); base = title without version tags. Requests, votes, Do Not Play and Must Play use gkey.

-- Requests are denormalized (title/artist copied in) so an event's history survives library changes.
CREATE TABLE IF NOT EXISTS requests (
  event_id INTEGER NOT NULL,
  song_key TEXT NOT NULL,
  title TEXT NOT NULL,
  artist TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queue',   -- queue | playing (max one per event) | played | skipped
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
  source TEXT NOT NULL DEFAULT 'dj',      -- dj | couple
  PRIMARY KEY (event_id, song_key)
) WITHOUT ROWID;

-- Must Play (couple or DJ). item_key = library key, or 'f' + key for free-text songs not in the library.
CREATE TABLE IF NOT EXISTS must_play (
  event_id INTEGER NOT NULL,
  item_key TEXT NOT NULL,
  title TEXT NOT NULL,
  artist TEXT NOT NULL DEFAULT '',
  in_library INTEGER NOT NULL DEFAULT 1,
  note TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'couple',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (event_id, item_key)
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
