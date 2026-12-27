import { SystemActor, type AuditContext } from './audit-context.js';

/**
 * RESTRICTED: the actor of a command that a person runs on the server itself (first-run setup, demo
 * seed, owner recovery), where there is no operator to name. Only `src/setup/**` may call it
 * (a repository test checks that).
 */
export function commandActor(
  command: 'first-run-setup' | 'demo-seed' | 'owner-recovery',
): AuditContext {
  return SystemActor.for(command);
}
