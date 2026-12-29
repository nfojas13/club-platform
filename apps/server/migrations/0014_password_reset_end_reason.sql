-- 0014 a password reset by staff ends the member's session (P2-09). Decision: docs/adr/0027-phase-2-contract.md.
--
-- Adds the end reason password_reset to both lists. No row changes: the new lists hold every old value.

ALTER TABLE sessions DROP CONSTRAINT sessions_end_reason_check;
ALTER TABLE sessions ADD CONSTRAINT sessions_end_reason_check CHECK (end_reason IN (
  'signed_out', 'ended_by_operator', 'operator_restart', 'operator_shutdown', 'connection_lost',
  'pc_rebooted', 'signed_in_elsewhere', 'member_disabled', 'password_reset', 'pc_blocked', 'pc_removed',
  'recovery_code_used'));

-- An append-only table: the old CHECK may be dropped because guards.ts lists it as superseded, and the
-- new one has a name of its own.
ALTER TABLE session_events DROP CONSTRAINT session_events_end_reason_check;
ALTER TABLE session_events ADD CONSTRAINT session_events_end_reason_v2_check CHECK (
  (type = 'ended') = (end_reason IS NOT NULL)
  AND end_reason IN (
    'signed_out', 'ended_by_operator', 'operator_restart', 'operator_shutdown', 'connection_lost',
    'pc_rebooted', 'signed_in_elsewhere', 'member_disabled', 'password_reset', 'pc_blocked', 'pc_removed',
    'recovery_code_used'));
