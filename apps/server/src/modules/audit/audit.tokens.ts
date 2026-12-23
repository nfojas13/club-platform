export const AUDIT_CLOCK = Symbol('AUDIT_CLOCK');
/** The time of the entry. The server's clock; tests fix it. */
export type AuditClock = () => Date;
