-- Scanned reports: a line settled by a third reading (docs/funding.md "Net worth", docs/trades.md).
-- A line publishes with no person's check when both readings agree exactly (as before), or when the
-- first two differ, a third reading agrees exactly with one of them, and every dollar value and date
-- on it is in the page's own OCR text (and every code check passes). These columns count how each
-- report's lines were settled (the accuracy audit's section 6) and mark each trade row settled by a
-- third reading, so the page labels it "settled by a third reading".
ALTER TABLE networth_scans ADD COLUMN lines_agreed INTEGER;   -- both readings agreed
ALTER TABLE networth_scans ADD COLUMN lines_third INTEGER;    -- settled by a third reading
ALTER TABLE networth_scans ADD COLUMN lines_held INTEGER;     -- still held for a person
ALTER TABLE trade_scans ADD COLUMN rows_agreed INTEGER;
ALTER TABLE trade_scans ADD COLUMN rows_third INTEGER;
ALTER TABLE trade_scans ADD COLUMN rows_held INTEGER;
ALTER TABLE trades ADD COLUMN settled TEXT;                   -- 'third': settled by a third reading; NULL: both readings agreed (or a text filing)

-- OGE reports released only on request that a person filed for and uploaded (/admin/review/networth/):
-- the uploaded copy, kept in the R2 bucket SOURCES, is read like any scanned report.
CREATE TABLE IF NOT EXISTS networth_uploads (
  report_id   TEXT PRIMARY KEY,                 -- networth_reports.id ('oge:…')
  copy_key    TEXT NOT NULL,                    -- the R2 key in SOURCES
  copy_url    TEXT NOT NULL CHECK (copy_url LIKE 'http%'), -- where the reader downloads it (/saved/<hash>)
  uploaded_by TEXT NOT NULL,
  uploaded_at TEXT NOT NULL DEFAULT (datetime('now'))
);
