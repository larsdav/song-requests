-- v3 -> v4 (Round 3): guest-facing event touches and the couple's Must Play limit.
-- Version grouping needs no SQL here: after deploying, open DJ booth -> Library and press
-- "Group song versions" (POST /api/dj/library/regroup), or re-upload the library. Either one
-- rebuilds the library table with group keys and moves requests/votes/Do Not Play/Must Play
-- onto them (idempotent, safe to repeat).
ALTER TABLE events ADD COLUMN display_name TEXT NOT NULL DEFAULT '';
ALTER TABLE events ADD COLUMN welcome TEXT NOT NULL DEFAULT '';
ALTER TABLE events ADD COLUMN hashtag TEXT NOT NULL DEFAULT '';
ALTER TABLE events ADD COLUMN must_limit INTEGER NOT NULL DEFAULT 25;
