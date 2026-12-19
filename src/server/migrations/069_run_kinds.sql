-- Run kinds (DISP-296): a schedule runs a kind's brief on chosen repos, possibly of other projects,
-- instead of the batch planner. null: the batch planner, as before.
ALTER TABLE schedules ADD COLUMN run_kind TEXT;
-- JSON array of repo ids; null: the schedule's own project's repos
ALTER TABLE schedules ADD COLUMN repo_ids TEXT;

-- a run session: its kind and the repos (of its project) it covers
ALTER TABLE sessions ADD COLUMN run_kind TEXT;
ALTER TABLE sessions ADD COLUMN run_repo_ids TEXT;
-- what a run did by itself (DISP-294): the batches it started, and the items it acted on
ALTER TABLE sessions ADD COLUMN auto_handled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE items ADD COLUMN auto_handled INTEGER NOT NULL DEFAULT 0;
