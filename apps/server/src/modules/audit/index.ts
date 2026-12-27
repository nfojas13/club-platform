export { containsSecret } from './audit-text.js';
export { commandActor } from './command-actor.js';
export { AuditModule, type AuditModuleOptions } from './audit.module.js';
export {
  AuditService,
  type AuditEntryInput,
  type AuditRecorded,
  type AuditScope,
} from './audit.service.js';
export {
  AuditActionRegistry,
  defineAuditAction,
  type AuditActionDefinition,
  type AuditFieldSpec,
} from './audit-actions.js';
export { AuditRecordError, AuditDefinitionError } from './audit-errors.js';
export type { FieldChange } from './audit-changes.js';
export {
  AuditContexts,
  SystemActor,
  type AuditContext,
  type AuditActorType,
  type AuditApp,
} from './audit-context.js';
