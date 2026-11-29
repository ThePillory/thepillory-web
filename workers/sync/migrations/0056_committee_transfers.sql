-- Money moved between one official's own counted committees is counted once (docs/funding.md,
-- "Which committees count"): what each committee received from another of the same official's
-- campaign committees and leadership PACs, from its Schedule A receipts. `receipts` stays the
-- committee's own total, as the Money tab lists it.
ALTER TABLE official_committees ADD COLUMN transfers_own REAL NOT NULL DEFAULT 0;
-- The part of transfers_own from their campaign committees (the FEC's candidate totals already count it once).
ALTER TABLE official_committees ADD COLUMN transfers_own_campaign REAL NOT NULL DEFAULT 0;

-- Officials with two or more counted committees are read for committees again, once (the sync's
-- catch-up, src/index.js CATCH_UP), so their transfers are known.
UPDATE funding_progress SET committees_at = NULL
WHERE committees_at IS NOT NULL AND official_id IN (
  SELECT official_id FROM official_committees WHERE role IN ('campaign', 'leadership')
  GROUP BY official_id, cycle HAVING COUNT(*) >= 2
);
