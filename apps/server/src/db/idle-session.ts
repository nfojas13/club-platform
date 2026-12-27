import { OWNER_ONLY_PERMISSION_KEYS, WEB_IDLE_SIGN_OUT } from '@club/contracts';
import { sql, type SQL } from 'drizzle-orm';

/**
 * Web idle sign-out (ADR 0021): the one SQL form of the rule, for every query that asks whether a
 * session is still live. A session is idle-expired when it is a web session, its operator does not
 * hold the exemption for all branches, and the organization's limit plus the allowance has passed
 * since the last activity, by the database clock. The values are read by the statement itself, so
 * a changed limit or exemption applies at once.
 *
 * `session` names the `operator_sessions` row of the surrounding query (its alias, or the table).
 */

const [EXEMPT_KEY] = OWNER_ONLY_PERMISSION_KEYS;

/** Whether the operator of the session is exempt. The Owner set has no items, so never by itself. */
export const idleExempt = (session: string): SQL => sql`EXISTS (
  SELECT 1 FROM operator_assignments ia
  JOIN permission_set_items ii ON ii.permission_set_id = ia.permission_set_id
  WHERE ia.operator_id = ${sql.raw(session)}.operator_id AND ia.branch_id IS NULL
    AND ii.permission_key = ${EXEMPT_KEY})`;

/** The organization's limit. Without an organization (only in tests) the default applies. */
export const idleTimeoutSeconds = sql`(60 * coalesce(
  (SELECT web_idle_sign_out_minutes FROM organization), ${sql.raw(String(WEB_IDLE_SIGN_OUT.defaultMinutes))}))`;

/** The moment from which the session is idle-expired, if nothing else is reported. */
export const idleDeadline = (session: string): SQL => sql`(${sql.raw(session)}.last_activity_at
  + make_interval(secs => ${idleTimeoutSeconds} + ${sql.raw(String(WEB_IDLE_SIGN_OUT.allowanceSeconds))}))`;

/** True or false, never null: safe to negate. */
export const idleExpired = (session: string): SQL => sql`(${sql.raw(session)}.app = 'manager_web'
  AND statement_timestamp() >= ${idleDeadline(session)}
  AND NOT ${idleExempt(session)})`;
