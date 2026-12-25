-- Manual tests the owner notes on a session, done after its work is merged (the Finalize page).
CREATE TABLE manual_tests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  -- the message it quotes; null: written by hand
  event_id INTEGER,
  quote TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  -- open | passed | failed (a bug was filed: item_id)
  state TEXT NOT NULL DEFAULT 'open',
  item_id INTEGER REFERENCES items(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  closed_at TEXT
);
CREATE INDEX manual_tests_session ON manual_tests(session_id);
CREATE INDEX manual_tests_open ON manual_tests(session_id) WHERE state = 'open';
