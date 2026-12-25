-- Planning sessions (kind 'plan'): like an orchestrator they have no project of their own; these are the projects each one plans for.
CREATE TABLE plan_sessions (
  session_id INTEGER PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  project_ids TEXT NOT NULL
);

-- Its pages: HTML files or images under attachments/pages/<session>/. Every version stays.
CREATE TABLE plan_pages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('html', 'image')),
  UNIQUE (session_id, name)
);
CREATE TABLE plan_page_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  page_id INTEGER NOT NULL REFERENCES plan_pages(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  file TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (page_id, version)
);
