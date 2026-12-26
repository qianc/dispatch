-- What a phase's orchestrator leaves behind (DISP-317, part 3). Only adds: a phase that runs now has no handover and can end.
-- handover: JSON (built, differs, next, left)
ALTER TABLE plan_phases ADD COLUMN handover TEXT;
-- what the plan said of each phase in front of the last message that began a turn of its orchestrator: a digest by phase id (JSON)
ALTER TABLE plan_phases ADD COLUMN given TEXT;
-- "…and start": what the owner picked in the start form (JSON), kept until the phase starts
ALTER TABLE plan_phases ADD COLUMN start_input TEXT;
-- Dispatch proposed it itself: the documents of the last one, as the plan is now
ALTER TABLE plan_finishes ADD COLUMN again INTEGER NOT NULL DEFAULT 0;

-- what it says of each later phase: it stays as it is, or how it should change. A change waits for the owner
CREATE TABLE phase_looks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id INTEGER NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  phase_id INTEGER NOT NULL REFERENCES plan_phases(id) ON DELETE CASCADE,
  from_phase_id INTEGER NOT NULL REFERENCES plan_phases(id) ON DELETE CASCADE,
  verdict TEXT NOT NULL CHECK (verdict IN ('keep', 'change')),
  why TEXT NOT NULL,
  -- the new text; null: that part stays
  title TEXT,
  goal TEXT,
  outline_md TEXT,
  done_when TEXT,
  -- the text of the phase then (JSON of the same four)
  base TEXT NOT NULL,
  -- ids of its notes that the change deals with (JSON)
  close_notes TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL CHECK (state IN ('kept', 'open', 'accepted', 'declined', 'replaced', 'lapsed')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX phase_looks_plan ON phase_looks(plan_id);
CREATE UNIQUE INDEX phase_looks_open ON phase_looks(phase_id) WHERE state = 'open';
