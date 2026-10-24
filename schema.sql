-- Song Requests schema (Cloudflare D1 / SQLite)
CREATE TABLE IF NOT EXISTS songs (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  artist TEXT NOT NULL DEFAULT '',
  norm TEXT NOT NULL UNIQUE          -- normalized "title|artist" used for dedupe
);

CREATE TABLE IF NOT EXISTS requests (
  song_id INTEGER PRIMARY KEY REFERENCES songs(id),
  status TEXT NOT NULL DEFAULT 'queue',   -- queue | played | skipped
  created_at INTEGER NOT NULL,            -- unix ms of first request
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_requests_status ON requests(status);

CREATE TABLE IF NOT EXISTS votes (
  song_id INTEGER NOT NULL,
  device TEXT NOT NULL,
  ip TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (song_id, device)
);
CREATE INDEX IF NOT EXISTS idx_votes_device_time ON votes(device, created_at);
CREATE INDEX IF NOT EXISTS idx_votes_ip_time ON votes(ip, created_at);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT OR IGNORE INTO meta (key, value) VALUES ('library_version', '0');
INSERT OR IGNORE INTO meta (key, value) VALUES ('library_source', 'sample');
INSERT OR IGNORE INTO meta (key, value) VALUES ('paused', '0');
