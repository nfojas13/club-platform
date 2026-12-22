export const AUDIT_CLOCK = Symbol('AUDIT_CLOCK');
/** The time of the entry. The server's clock; tests fix it. */
export type AuditClock = () => Date;

/** TEMPORARY (P1-16): see `audit-view.guard.ts`. */
export const AUDIT_PLACEHOLDER_ACCESS = Symbol('AUDIT_PLACEHOLDER_ACCESS');

/** TEMPORARY (P1-16): the scope the placeholder guard gives in `open-for-tests` mode. */
export const AUDIT_PLACEHOLDER_SCOPE = Symbol('AUDIT_PLACEHOLDER_SCOPE');
