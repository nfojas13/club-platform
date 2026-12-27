-- 0011 web idle sign-out (P1-38). Decisions: docs/adr/0021-web-idle-sign-out.md.
--
-- The organization's limit, and per session the last time a person was there: set by sign-in and by
-- the activity signal only, never by a refresh. Only web sessions are ever ended by it.

ALTER TABLE organization
  ADD COLUMN web_idle_sign_out_minutes integer NOT NULL DEFAULT 30,
  ADD CONSTRAINT organization_web_idle_sign_out_check CHECK (web_idle_sign_out_minutes BETWEEN 5 AND 1440);

-- The default is the sign-in: a new session needs no code to set it.
ALTER TABLE operator_sessions ADD COLUMN last_activity_at timestamptz NOT NULL DEFAULT now();

-- Sessions that exist at deployment: their last refresh is the best evidence of use there is. One that
-- has not refreshed within the limit is ended at its next use.
UPDATE operator_sessions SET last_activity_at = last_used_at;
