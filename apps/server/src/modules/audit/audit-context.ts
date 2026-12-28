import { AuditRecordError } from './audit-errors.js';
import { UUID_PATTERN } from './audit-patterns.js';

export type AuditActorType = 'operator' | 'customer' | 'device' | 'system';
export type AuditApp = 'manager_web' | 'manager_mobile' | 'client' | 'companion' | 'server';
const APPS: readonly string[] = ['manager_web', 'manager_mobile', 'client', 'companion', 'server'];

const PRINCIPAL_ACTORS: readonly string[] = ['operator', 'customer', 'device'];

declare const issued: unique symbol;

/**
 * Who did it, from where. Opaque: the only ways to get one are `AuditContexts.forPrincipal` (a
 * verified request) and `SystemActor.for` (a job). `AuditService.record` accepts nothing else, at
 * compile time (the brand) and at run time (the registry of issued contexts below), so an actor,
 * an app or a device id can never come from a request body.
 */
export interface AuditContext {
  readonly [issued]: true;
  readonly actorType: AuditActorType;
  readonly actorId: string | null;
  readonly app: AuditApp;
  readonly deviceId: string | null;
}

const registry = new WeakSet<object>();

/** True only for an object made by the two factories below. */
export function isIssuedContext(value: unknown): value is AuditContext {
  return typeof value === 'object' && value !== null && registry.has(value);
}

function issue(context: Omit<AuditContext, typeof issued>): AuditContext {
  const made = Object.freeze(context) as AuditContext;
  registry.add(made);
  return made;
}

const uuid = (value: string): string => {
  if (!UUID_PATTERN.test(value)) throw new AuditRecordError('invalid_id');
  return value;
};

export const AuditContexts = {
  /**
   * RESTRICTED: call this only from the authentication code (`src/modules/auth/**`, P1-14 to P1-16)
   * with the verified principal of the request: the operator, customer or PC of the access token, the
   * `app` of its session and the device that authenticated. A repository test fails when any
   * other source file uses it. Tests use it freely.
   */
  forPrincipal(principal: {
    readonly actorType: 'operator' | 'customer' | 'device';
    readonly actorId: string;
    readonly app: AuditApp;
    readonly deviceId?: string | null;
  }): AuditContext {
    if (!PRINCIPAL_ACTORS.includes(principal.actorType)) {
      throw new AuditRecordError('invalid_actor');
    }
    // A PC that acts for itself is also where the action came from.
    if (principal.actorType === 'device' && principal.deviceId !== principal.actorId) {
      throw new AuditRecordError('invalid_actor');
    }
    if (!APPS.includes(principal.app)) throw new AuditRecordError('invalid_app');
    return issue({
      actorType: principal.actorType,
      actorId: uuid(principal.actorId),
      app: principal.app,
      deviceId:
        principal.deviceId === undefined || principal.deviceId === null
          ? null
          : uuid(principal.deviceId),
    });
  },
};

const JOB_NAME = /^[a-z][a-z0-9_.-]{1,63}$/;

export const SystemActor = {
  /**
   * RESTRICTED: for work that no request triggered (a scheduled job, a verified payment webhook,
   * a migration). Never use it to audit something an operator asked for: that needs their
   * `AuditContext`. The job name is checked and documents the caller at the call site; it is not stored in the row.
   */
  for(job: string): AuditContext {
    if (!JOB_NAME.test(job)) throw new AuditRecordError('invalid_context');
    return issue({ actorType: 'system', actorId: null, app: 'server', deviceId: null });
  },
};
