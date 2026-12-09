-- Backups and alerts (src/server/backup.ts, src/server/ops.ts).
-- Counts only: how many requests failed, how many Workers AI calls were
-- made, per 15-minute window. Never which user, room or path.
CREATE TABLE IF NOT EXISTS ops_counters (
  key TEXT NOT NULL,              -- 'err' | 'ai'
  win INTEGER NOT NULL,           -- window start, ms
  count INTEGER NOT NULL,
  PRIMARY KEY (key, win)
);
-- Small facts the cron keeps: last backup, when each alert was last sent.
CREATE TABLE IF NOT EXISTS ops_state (k TEXT PRIMARY KEY, v TEXT NOT NULL);
