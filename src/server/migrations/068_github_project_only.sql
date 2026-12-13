-- Sessions of this project act as its GitHub account (a least-privilege bot), never as their
-- starter's own connection (DISP-281). Off: the starter's own, as before.
ALTER TABLE projects ADD COLUMN github_project_only INTEGER NOT NULL DEFAULT 0;
