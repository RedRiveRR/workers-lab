-- Scope Sentinel: one row per authorized engagement and everything hanging off it.
-- Every child row carries engagement_id so /forget and retention can delete an engagement in full.

CREATE TABLE IF NOT EXISTS ss_engagements (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id   INTEGER NOT NULL,            -- Telegram user id of the admin who opened it
  label      TEXT    NOT NULL,            -- internal label, never the client's legal name
  roe        TEXT    NOT NULL DEFAULT '', -- rules of engagement text
  status     TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed')),
  created_at INTEGER NOT NULL,
  closed_at  INTEGER
);

CREATE TABLE IF NOT EXISTS ss_scope (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  engagement_id INTEGER NOT NULL,
  kind          TEXT    NOT NULL CHECK (kind IN ('domain', 'wildcard', 'cidr')),
  value         TEXT    NOT NULL,
  added_by      INTEGER NOT NULL,
  created_at    INTEGER NOT NULL,
  UNIQUE (engagement_id, value)
);

-- Out-of-band canary tokens: a random path segment, nothing else identifies the engagement.
CREATE TABLE IF NOT EXISTS ss_tokens (
  token         TEXT    PRIMARY KEY,
  engagement_id INTEGER NOT NULL,
  label         TEXT    NOT NULL DEFAULT '',
  created_by    INTEGER NOT NULL,
  created_at    INTEGER NOT NULL
);

-- Callback hits are minimized: the source IP is stored only as a token-salted hash.
CREATE TABLE IF NOT EXISTS ss_hits (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  token         TEXT    NOT NULL,
  engagement_id INTEGER NOT NULL,
  src_hash      TEXT    NOT NULL,
  method        TEXT    NOT NULL,
  planted_at    TEXT    NOT NULL DEFAULT '', -- the ?from= host the tester planted the payload on
  in_scope      INTEGER NOT NULL,
  user_agent    TEXT    NOT NULL DEFAULT '',
  at            INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ss_hits_eng ON ss_hits (engagement_id, at);

-- Names seen in Certificate Transparency next to the authorized ones.
CREATE TABLE IF NOT EXISTS ss_drift (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  engagement_id INTEGER NOT NULL,
  name          TEXT    NOT NULL,
  state         TEXT    NOT NULL DEFAULT 'new' CHECK (state IN ('known', 'new', 'ack', 'added', 'ignored')),
  first_seen    INTEGER NOT NULL,
  UNIQUE (engagement_id, name)
);

CREATE TABLE IF NOT EXISTS ss_findings (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  engagement_id INTEGER NOT NULL,
  severity      TEXT    NOT NULL CHECK (severity IN ('info', 'low', 'medium', 'high', 'critical')),
  target        TEXT    NOT NULL,
  title         TEXT    NOT NULL,
  source        TEXT    NOT NULL DEFAULT 'manual', -- manual | vm:<name> | oob
  created_by    TEXT    NOT NULL,
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ss_findings_eng ON ss_findings (engagement_id, created_at);

-- Who did what to which target, and when. Rejections are logged too.
CREATE TABLE IF NOT EXISTS ss_audit (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  engagement_id INTEGER,
  actor         TEXT    NOT NULL, -- tg:<user id> | vm:<name> | oob | cron
  action        TEXT    NOT NULL,
  target        TEXT    NOT NULL DEFAULT '',
  outcome       TEXT    NOT NULL, -- ok | rejected:<reason>
  at            INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ss_audit_at ON ss_audit (at);
