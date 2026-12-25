-- Idempotent replay markers for stats writes queued while quota was exhausted.

CREATE TABLE IF NOT EXISTS stats_queue_applied (
  id TEXT PRIMARY KEY NOT NULL,
  applied_at INTEGER NOT NULL
);
