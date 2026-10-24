-- v1 (single event, integer song ids) -> v2 (multi-event, versioned library, notes, do-not-play).
-- v1 requests/votes are copied into event 1 ("Sample Wedding"). The v1 `songs` table is kept
-- until the library is re-uploaded through the DJ view / import script (which creates songs_<ts>),
-- then dropped automatically by the first library commit.
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  event_date TEXT NOT NULL,
  theme_color TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  paused INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
INSERT INTO events (id, slug, name, event_date, theme_color, status, paused, created_at, updated_at)
  VALUES (1, 'sample-wedding', 'Sample Wedding', '2026-11-20', '', 'active',
          COALESCE((SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'paused'), 0),
          CAST(unixepoch('subsec') * 1000 AS INTEGER), CAST(unixepoch('subsec') * 1000 AS INTEGER));

ALTER TABLE requests RENAME TO requests_v1;
ALTER TABLE votes RENAME TO votes_v1;
DROP INDEX IF EXISTS idx_requests_status;
DROP INDEX IF EXISTS idx_votes_device_time;
DROP INDEX IF EXISTS idx_votes_ip_time;

CREATE TABLE requests (
  event_id INTEGER NOT NULL,
  song_key TEXT NOT NULL,
  title TEXT NOT NULL,
  artist TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queue',
  votes INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (event_id, song_key)
) WITHOUT ROWID;
CREATE TABLE votes (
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
CREATE TABLE IF NOT EXISTS do_not_play (
  event_id INTEGER NOT NULL,
  song_key TEXT NOT NULL,
  title TEXT NOT NULL,
  artist TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (event_id, song_key)
) WITHOUT ROWID;

-- v1 song ids -> v2 keys are computed in JS (songKey), so v1 rows are carried over with a
-- temporary key 'v1-<id>'; they keep title/artist/status/votes and show up in event 1's history.
INSERT INTO requests (event_id, song_key, title, artist, status, votes, created_at, updated_at)
  SELECT 1, 'v1-' || r.song_id, s.title, s.artist, r.status,
         (SELECT COUNT(*) FROM votes_v1 v WHERE v.song_id = r.song_id), r.created_at, r.updated_at
    FROM requests_v1 r JOIN songs s ON s.id = r.song_id;
INSERT INTO votes (event_id, song_key, device, ip, note, created_at)
  SELECT 1, 'v1-' || song_id, device, ip, '', created_at FROM votes_v1;
DROP TABLE requests_v1;
DROP TABLE votes_v1;

DELETE FROM meta WHERE key = 'paused';
INSERT OR IGNORE INTO meta (key, value) VALUES ('library_table', '');
INSERT OR IGNORE INTO meta (key, value) VALUES ('library_count', '0');
INSERT OR IGNORE INTO meta (key, value) VALUES ('library_updated', '0');
