-- Planning sessions (kind 'plan'): like an orchestrator they have no project of their own; these are the projects each one plans for.
CREATE TABLE plan_sessions (
  session_id INTEGER PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  project_ids TEXT NOT NULL
);
