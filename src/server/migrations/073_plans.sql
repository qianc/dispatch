-- The plan of a planning session (DISP-317): a record from the start, a draft until its first Finish.
-- Its state is worked out: closed when it has phases and all are done or dropped, else open once finished.
CREATE TABLE plans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL UNIQUE REFERENCES sessions(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  summary_md TEXT NOT NULL DEFAULT '',
  main_repo_id INTEGER REFERENCES repos(id) ON DELETE SET NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  finished_at TEXT
);
INSERT INTO plans (session_id, title, created_at) SELECT s.id, s.title, s.created_at FROM sessions s JOIN plan_sessions p ON p.session_id = s.id ORDER BY s.id;

CREATE TABLE plan_phases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id INTEGER NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  title TEXT NOT NULL,
  goal TEXT NOT NULL DEFAULT '',
  outline_md TEXT NOT NULL DEFAULT '',
  done_when TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'outline' CHECK (status IN ('outline', 'ready', 'running', 'done', 'dropped')),
  dropped_reason TEXT,
  -- the orchestration that works on it, or did
  orchestration_id INTEGER REFERENCES sessions(id) ON DELETE SET NULL,
  start_when_merged INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX plan_phases_plan ON plan_phases(plan_id, position);
CREATE UNIQUE INDEX plan_phases_running ON plan_phases(plan_id) WHERE status = 'running';

CREATE TABLE plan_phase_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phase_id INTEGER NOT NULL REFERENCES plan_phases(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  author TEXT NOT NULL CHECK (author IN ('agent', 'owner')),
  done INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX plan_phase_notes_phase ON plan_phase_notes(phase_id);

-- the items made for a phase; an item belongs to one phase, and outlives the plan
CREATE TABLE plan_phase_items (
  phase_id INTEGER NOT NULL REFERENCES plan_phases(id) ON DELETE CASCADE,
  item_id INTEGER NOT NULL UNIQUE REFERENCES items(id) ON DELETE CASCADE
);
CREATE INDEX plan_phase_items_phase ON plan_phase_items(phase_id);

-- the documents batches: one work session per project (and per round of changes)
CREATE TABLE plan_documents (
  plan_id INTEGER NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  session_id INTEGER NOT NULL UNIQUE REFERENCES sessions(id) ON DELETE CASCADE
);
CREATE INDEX plan_documents_plan ON plan_documents(plan_id);

-- a phase the agent asks the owner to drop, or to merge into another; one open at a time
CREATE TABLE phase_removals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id INTEGER NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  phase_id INTEGER NOT NULL REFERENCES plan_phases(id) ON DELETE CASCADE,
  into_phase_id INTEGER REFERENCES plan_phases(id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'accepted', 'declined')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE UNIQUE INDEX phase_removals_open ON phase_removals(plan_id) WHERE state = 'open';
