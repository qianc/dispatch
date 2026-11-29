-- DISP-272: a token's scopes changed after it was made: who changed them, when, from which to which.
CREATE TABLE api_token_changes (
  id INTEGER PRIMARY KEY,
  token_id INTEGER NOT NULL REFERENCES api_tokens(id) ON DELETE CASCADE,
  user TEXT,
  from_scopes TEXT NOT NULL,       -- JSON array
  to_scopes TEXT NOT NULL,         -- JSON array
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX api_token_changes_token ON api_token_changes(token_id);
