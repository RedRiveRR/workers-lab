-- Zero Trust Drift Guard. Snapshots hold account configuration (rule names, expressions, app domains),
-- not personal data; they are kept 30 days, the newest always survives so the next diff has a base.

CREATE TABLE IF NOT EXISTS zt_snapshots (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  taken_at  INTEGER NOT NULL,
  hash      TEXT    NOT NULL,   -- SHA-256 of the normalized posture: an unchanged posture adds no row
  body      TEXT    NOT NULL,   -- normalized posture JSON
  score     INTEGER NOT NULL,
  changes   INTEGER NOT NULL DEFAULT 0,
  partial   TEXT    NOT NULL DEFAULT ''  -- API paths that failed and were carried over from the last snapshot
);
CREATE INDEX IF NOT EXISTS zt_snapshots_at ON zt_snapshots (taken_at);

-- One row per finding (issue) or per observed change, de-duplicated by fingerprint.
CREATE TABLE IF NOT EXISTS zt_alerts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  fingerprint TEXT    NOT NULL UNIQUE,
  kind        TEXT    NOT NULL CHECK (kind IN ('issue', 'change')),
  code        TEXT    NOT NULL,
  severity    TEXT    NOT NULL,
  message     TEXT    NOT NULL,
  state       TEXT    NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'ack', 'resolved')),
  first_seen  INTEGER NOT NULL,
  last_seen   INTEGER NOT NULL,
  acked_by    INTEGER,
  resolved_at INTEGER
);
CREATE INDEX IF NOT EXISTS zt_alerts_state ON zt_alerts (state, last_seen);

-- What an admin simulated: only the verdict summary, never the full candidate expression.
CREATE TABLE IF NOT EXISTS zt_simulations (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name    TEXT    NOT NULL,
  verdict TEXT    NOT NULL,
  at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS zt_simulations_user ON zt_simulations (user_id, at);
