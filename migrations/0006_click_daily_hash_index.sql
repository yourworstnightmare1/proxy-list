-- Per-hash daily click lookups (POST /api/click-stats/daily) filter by hash.
-- The existing idx_click_daily_date index only covers date, so every lookup
-- scanned the whole lookback window and burned D1 row reads.

CREATE INDEX IF NOT EXISTS idx_click_daily_hash_date ON click_daily (hash, date);
