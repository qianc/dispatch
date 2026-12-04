-- DISP-275: the status an item had before a batch took it, so a session that releases it gives that status back.
ALTER TABLE session_items ADD COLUMN prev_status TEXT;
