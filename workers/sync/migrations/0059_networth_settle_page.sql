-- Settling a held scanned net worth report on /admin/review/networth/<report>/ (docs/funding.md, "Net
-- worth"; functions/_lib/networth-review.js), one line at a time on a phone or tablet:
-- each held line keeps the third reading beside the first two, which reading two of the three agree on
-- ("Suggested"), the line's own words from the scan's OCR text, and why it's held; a cropped picture of
-- the line from the scan (or the whole page scaled down when the line can't be found in the OCR text),
-- made by tools/networth_scan.py, since the page can't render a PDF. When a person has settled every
-- line, the report is queued and the "Read a scanned net worth report" workflow's hourly check publishes
-- it with the same checks as its publish mode.
ALTER TABLE networth_scan_open ADD COLUMN c TEXT;          -- the third reading's line (JSON), "null" when it has no such line, NULL before a third reading
ALTER TABLE networth_scan_open ADD COLUMN suggested TEXT;  -- 'a' | 'b': the reading two of three agree on; NULL when none
ALTER TABLE networth_scan_open ADD COLUMN label TEXT;      -- the line's own words in the scan's OCR text
ALTER TABLE networth_scan_open ADD COLUMN kind TEXT;       -- 'differ': read differently; 'ocr': both agree, value not in the OCR text
ALTER TABLE networth_scans ADD COLUMN publish_requested TEXT; -- when the last held line was settled
ALTER TABLE networth_scans ADD COLUMN publish_tried TEXT;     -- when the workflow last checked it after that
CREATE TABLE IF NOT EXISTS networth_scan_crops (
  report_id TEXT NOT NULL,
  key       TEXT NOT NULL,                    -- networth_scan_open.key
  part      INTEGER NOT NULL,                 -- base64 split in parts, each well under D1's statement limit
  whole     INTEGER NOT NULL DEFAULT 0,       -- 1: the whole page (the line wasn't found in the OCR text)
  data      TEXT NOT NULL,                    -- base64 JPEG
  PRIMARY KEY (report_id, key, part)
);
