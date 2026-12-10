-- DISP-280: the commit a PR was merged as, so a release finds a squash-merged item in its package.
ALTER TABLE pull_requests ADD COLUMN merge_sha TEXT;
