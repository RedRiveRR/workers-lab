-- Small refreshable snapshots (the reservation list). D1, not KV: KV allows 1,000 writes a day per account.
CREATE TABLE IF NOT EXISTS hub_cache (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
