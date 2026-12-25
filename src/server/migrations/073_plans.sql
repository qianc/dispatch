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
  -- "Create and start": the reviews (JSON, ids of pull_requests) it waits for, then it starts by itself
  waits_for TEXT,
  -- what the owner approved with that (JSON: title, goal, outline_md, done_when, and the last note there was): it starts with this text, or not by itself
  approved TEXT,
  -- why it did not start by itself
  start_note TEXT,
  -- it became ready after another one ended: 'new' until its starter was told, 'shown' in Needs you, 'later' out of it
  next_up TEXT CHECK (next_up IN ('new', 'shown', 'later'))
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
  item_id INTEGER NOT NULL UNIQUE REFERENCES items(id) ON DELETE CASCADE,
  -- its title as it was proposed: how a later proposal finds it when the owner renamed the item
  title TEXT NOT NULL DEFAULT ''
);
CREATE INDEX plan_phase_items_phase ON plan_phase_items(phase_id);

-- the documents batches: one work session per project (and per round of changes)
CREATE TABLE plan_documents (
  plan_id INTEGER NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  session_id INTEGER NOT NULL UNIQUE REFERENCES sessions(id) ON DELETE CASCADE,
  -- Dispatch turned its auto-merge on for a phase that waits: that one goes off again, no other
  merges INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX plan_documents_plan ON plan_documents(plan_id);

-- what Dispatch wrote in a repo for a plan. The paths are those it is known to have written: kept after each
-- commit, the rest at the end
CREATE TABLE plan_doc_repos (
  plan_id INTEGER NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  repo_id INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  folder TEXT NOT NULL,
  paths TEXT NOT NULL DEFAULT '[]',
  -- those that were merged: what is left of `paths` when the batch ends without that
  merged TEXT NOT NULL DEFAULT '[]',
  -- the commit that has `paths`: a batch that ended without a review can still be merged
  head TEXT,
  -- of the documents that are on the branch now; null: none were written to the end
  digest TEXT,
  pages TEXT NOT NULL DEFAULT '[]',
  session_id INTEGER REFERENCES sessions(id) ON DELETE SET NULL,
  -- the repo ignores the folder, and has the documents anyway: the owner is told
  ignored INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (plan_id, repo_id)
);

-- what the agent proposes to make (documents and items, JSON), until the owner made it or put it away
CREATE TABLE plan_finishes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id INTEGER NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  -- the version of the plan it was made from
  plan_version INTEGER NOT NULL,
  phase_id INTEGER REFERENCES plan_phases(id) ON DELETE SET NULL,
  documents TEXT NOT NULL,
  items TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'done', 'dropped')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE UNIQUE INDEX plan_finishes_open ON plan_finishes(plan_id) WHERE state = 'open';

-- its steps, in the order they are made; ref: doc:<repo id>, item:<index> or start
CREATE TABLE plan_finish_steps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  finish_id INTEGER NOT NULL REFERENCES plan_finishes(id) ON DELETE CASCADE,
  ref TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('documents', 'item', 'start')),
  label TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('left_out', 'waiting', 'made', 'failed')),
  error TEXT,
  url TEXT,
  UNIQUE (finish_id, ref)
);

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
