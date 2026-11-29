-- The completeness check (docs/data-sync.md, "Source health"; workers/sync/src/coverage/gaps.js):
-- every official's facts that exist at the source but aren't on the site, rebuilt weekly by the
-- sync's coverage-gaps step. Only changed rows are written; a gap that's fixed is removed (prune).
-- Admin only (/admin/health/, "Missing from the site"): no public page names an official as
-- missing anything.
CREATE TABLE IF NOT EXISTS coverage_gaps (
  fact        TEXT NOT NULL CHECK (fact IN ('money', 'networth', 'trades', 'step')),
  official_id TEXT NOT NULL,                  -- officials.id, 'justice:<slug>', or '' for a sync step
  item        TEXT NOT NULL,                  -- what's missing, as a key: a committee, a report, a step
  name        TEXT,                           -- the official's name (or the step's)
  grp         INTEGER NOT NULL,               -- listing order: 0 President, 1 Vice President, 2 Cabinet, 3 Congress, 4 California, 5 justices, 6 others, 9 steps
  missing     TEXT NOT NULL,                  -- what's missing, in plain words
  why         TEXT,                           -- the step's last message or the record's status
  since       TEXT NOT NULL,                  -- since when (from the record where it says, else the first week it was seen)
  count       INTEGER,                        -- trades: the report's rows; otherwise null
  source_url  TEXT CHECK (source_url IS NULL OR source_url LIKE 'http%'),
  checked_at  TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (fact, official_id, item)
);

-- Each step's latest run and latest "ok" (the check's steps part), read by step, never a scan of sync_log.
CREATE INDEX IF NOT EXISTS sync_log_step ON sync_log (step, finished_at);
