import { AuditContexts, type AuditContext } from '../audit/index.js';

/**
 * The audit context of a request that the permission guard has already verified, for the modules
 * that change data on behalf of an operator (operators, permission sets). It is here, with the
 * other code that makes an `AuditContext`, because only the authentication code may: the operator
 * id and the session's app come from the verified principal and the database, never from a request.
 */
export function auditContextForCaller(caller: {
  readonly operatorId: string;
  readonly app: 'manager_web' | 'manager_mobile';
}): AuditContext {
  return AuditContexts.forPrincipal({
    actorType: 'operator',
    actorId: caller.operatorId,
    app: caller.app,
  });
}

/**
 * The audit context of a PC that the setup key let in: it is both the actor and the source of the
 * action. `deviceId` is the id the server gave or holds for it, never one from the request.
 */
export function auditContextForDevice(deviceId: string): AuditContext {
  return AuditContexts.forPrincipal({
    actorType: 'device',
    actorId: deviceId,
    deviceId,
    app: 'client',
  });
}
