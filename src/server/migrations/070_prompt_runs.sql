-- Prompt runs (DISP-307): a schedule with run_kind 'prompt' starts an unattended orchestration of
-- its prompt, over its projects, and finishes as `finish` says (review | merge | deploy).
ALTER TABLE schedules ADD COLUMN prompt_md TEXT;
-- JSON array of project ids: the home project and its neighbours; null for the other kinds
ALTER TABLE schedules ADD COLUMN project_ids TEXT;
ALTER TABLE schedules ADD COLUMN finish TEXT;

-- an orchestration nobody watches at plan time: its first plan approves itself; cleared when the owner writes
ALTER TABLE orchestrations ADD COLUMN unattended INTEGER NOT NULL DEFAULT 0;
