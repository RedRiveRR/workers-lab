-- The messages of a post that already went out as text: a card that arrives late replaces them.
ALTER TABLE hub_cards ADD COLUMN text_ids TEXT;
