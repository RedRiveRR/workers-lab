-- Review fixes (#50).

-- One row per engagement and CT root once its baseline sweep has run, whether or not it found any names
-- outside the scope. Without it, a first sweep that saved nothing made the second one a baseline too.
CREATE TABLE IF NOT EXISTS ss_ct_roots (
  engagement_id INTEGER NOT NULL,
  root          TEXT    NOT NULL,
  baseline_at   INTEGER NOT NULL,
  PRIMARY KEY (engagement_id, root)
);

-- Signatures of accepted os-lab reports, so a captured request cannot be replayed inside its 5-minute window.
CREATE TABLE IF NOT EXISTS ss_ingest_seen (
  signature TEXT    PRIMARY KEY,
  at        INTEGER NOT NULL
);
