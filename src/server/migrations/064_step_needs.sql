-- DISP-270: files a step needs from earlier steps, as JSON [{path, step_id}]: they reach it only through the merge of step_id.
ALTER TABLE orchestration_steps ADD COLUMN needs TEXT NOT NULL DEFAULT '[]';
