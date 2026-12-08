-- Song Requests schema (Cloudflare D1 / SQLite) — v11
-- Fresh install: run this file. Upgrading: run the migrations/ files after the version you have
-- (0002 from v1, 0003 from v2, 0004_round3 from v3, 0005_round4 from v4, 0006_lighter_polling from v5,
-- 0007_played from v6, 0008_planning from v7/v8, 0009_guest_limits from v9, 0010_vote_limits from v10).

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
  plan_notes TEXT NOT NULL DEFAULT '',    -- JSON {v:2, moments:{<id>:{title,artist,key,in_library,note,choice}}, other} from the couple
  display_name TEXT NOT NULL DEFAULT '',  -- couple names as guests see them ('' = use name)
  welcome TEXT NOT NULL DEFAULT '',       -- short welcome line, max 140 chars
  hashtag TEXT NOT NULL DEFAULT '',       -- e.g. #RogersWedding ('' = none)
  must_limit INTEGER NOT NULL DEFAULT 25, -- couple's Must Play limit (0 = unlimited)
  guest_requests TEXT NOT NULL DEFAULT 'free',  -- couple's choice: free | discretion | off (DJ can override)
  guest_requests_by TEXT NOT NULL DEFAULT '',   -- '' | couple | dj (who set it last)
  rules_rev INTEGER NOT NULL DEFAULT 0,         -- bumps when artist/genre Do Not Play rules change
  rev INTEGER NOT NULL DEFAULT 0,               -- change counter: +1 on every write guests/DJ/screen see (cheap polling)
  plan_lock TEXT NOT NULL DEFAULT '',           -- YYYY-MM-DD: the couple's page turns read-only after this day ('' = never)
  plan_edited_at INTEGER NOT NULL DEFAULT 0,    -- last change the couple made (ms)
  plan_seen_at INTEGER NOT NULL DEFAULT 0,      -- last time the planning link was opened (ms, at most every 10 min)
  plan_mailed_at INTEGER NOT NULL DEFAULT 0,    -- couple changes up to here are in a daily email to the DJ
  clean_only INTEGER NOT NULL DEFAULT 0,        -- 1 = guests can't find songs the library only has in explicit versions
  guest_cap INTEGER NOT NULL DEFAULT 0,         -- songs one phone can have waiting in the queue at once (0 = no limit)
  archived_at INTEGER NOT NULL DEFAULT 0        -- when it was archived (ms; 0 = not archived): its votes go a year on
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
  ip TEXT NOT NULL DEFAULT '',            -- the phone's network for the spam limits (IPv4 address or IPv6 /64), cleared after 30 days
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  name TEXT NOT NULL DEFAULT '',          -- guest's first name (required since v5); only the DJ sees it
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

-- Must Play and Nice to Play (list column). item_key = library key, or 'f' + key for songs not in the library.
CREATE TABLE IF NOT EXISTS must_play (
  event_id INTEGER NOT NULL,
  item_key TEXT NOT NULL,
  title TEXT NOT NULL,
  artist TEXT NOT NULL DEFAULT '',
  in_library INTEGER NOT NULL DEFAULT 1,
  note TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'couple',
  created_at INTEGER NOT NULL,
  list TEXT NOT NULL DEFAULT 'must',      -- must | nice (only must counts toward must_limit)
  played_at INTEGER NOT NULL DEFAULT 0,  -- DJ marked it played (0 = not marked)
  PRIMARY KEY (event_id, item_key)
) WITHOUT ROWID;

-- Do Not Play by artist or genre. Hidden from guest search (keys) and checked again on every request.
CREATE TABLE IF NOT EXISTS dnp_rules (
  event_id INTEGER NOT NULL,
  kind TEXT NOT NULL,                     -- artist | genre | bucket (genre group, GENRE_BUCKETS in public/lib/songs.js)
  value TEXT NOT NULL,                    -- normalized primary artist, or normalized genre words
  label TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'dj',      -- dj | couple
  keys TEXT NOT NULL DEFAULT '[]',        -- JSON group keys it covers in the current library
  n INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (event_id, kind, value)
) WITHOUT ROWID;

-- What the couple changed, one line each (shown in the booth, mailed to the DJ once a day).
CREATE TABLE IF NOT EXISTS plan_changes (
  event_id INTEGER NOT NULL,
  at INTEGER NOT NULL,
  line TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_plan_changes ON plan_changes(event_id, at);

-- Guests asking for a song that isn't in the library (ask_key = 'f' + group key of what they typed).
-- One row per phone; the DJ's answer (status new | ok | played | no) is set on every row of the song.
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

-- Phones the DJ blocked for one event (spam or abuse): their requests and asks were removed, new ones are refused.
CREATE TABLE IF NOT EXISTS blocked_devices (
  event_id INTEGER NOT NULL,
  device TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (event_id, device)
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
