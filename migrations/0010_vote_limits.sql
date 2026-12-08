-- v10 -> v11 (vote limits): when each event was archived, so the daily cron can delete the votes of events
-- archived over a year ago (autoArchive in src/worker.js). Additive only. Run this BEFORE deploying the new Worker.
ALTER TABLE events ADD COLUMN archived_at INTEGER NOT NULL DEFAULT 0;  -- ms since 1970; 0 = not archived
-- Events archived already: about when (the later of their date and their last edit; the cron archives an event
-- 2 to 3 days after both, the DJ's Archive button on the edit itself), so their votes go about a year after that.
UPDATE events SET archived_at = MAX(updated_at, COALESCE(CAST(strftime('%s', event_date) AS INTEGER), 0) * 1000)
  WHERE status = 'archived';
