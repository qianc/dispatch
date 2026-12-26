-- A plan's document that somebody changed by hand in the repo is never written over unless its owner chose that (DISP-328). Only adds.
-- what Dispatch may write over: per path in the folder, the git blobs it wrote there, and those the owner gave up (JSON). No entry: written before this
ALTER TABLE plan_doc_repos ADD COLUMN blobs TEXT NOT NULL DEFAULT '{}';
-- those that Claude was asked to take into the plan: they may go when its own proposal is made, not when Dispatch writes the documents by itself
ALTER TABLE plan_doc_repos ADD COLUMN taken TEXT NOT NULL DEFAULT '{}';
-- why a documents step stopped, when that is a change by hand: path, blob and diff of each file (JSON)
ALTER TABLE plan_finish_steps ADD COLUMN edits TEXT;
