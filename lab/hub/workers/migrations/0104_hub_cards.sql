-- Group posts that wait for their card image. Whoever sets `claimed` first sends: the card route or the text fallback.
CREATE TABLE IF NOT EXISTS hub_cards (
  key TEXT PRIMARY KEY,
  template TEXT NOT NULL,
  props TEXT NOT NULL,
  post TEXT NOT NULL,
  claimed INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
