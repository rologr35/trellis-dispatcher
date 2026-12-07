-- The log of the dispatcher: one row per fire, skip or finish, and per delivery claimed. A consumer
-- whose `events` already exists adds only the last column:
--   ALTER TABLE events ADD COLUMN actor TEXT;
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  kind TEXT NOT NULL CHECK (kind IN ('fire', 'skip', 'finish')),
  delivery_id TEXT UNIQUE,
  issue INTEGER,
  ref TEXT,
  class TEXT,
  routine TEXT,
  session_url TEXT,
  outcome TEXT,
  detail TEXT,
  fire_text TEXT,
  alerted_at TEXT,
  actor TEXT
);

CREATE INDEX IF NOT EXISTS events_created_at ON events (created_at);
