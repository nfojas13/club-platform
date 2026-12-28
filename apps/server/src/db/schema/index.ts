import type { PgTable } from 'drizzle-orm/pg-core';
import { auditLog } from './audit.js';
import { branches, organization } from './organization.js';
import { operatorAssignments, operators, permissionSetItems, permissionSets } from './operators.js';
import {
  branchPcSettings,
  devices,
  hostGroups,
  hosts,
  layoutItems,
  layouts,
  setupKeys,
  stations,
} from './places.js';
import { idempotencyKeys, outboxDeliveries, outboxEvents, settings } from './platform.js';
import { customers, hostCommands, sessionEvents, sessions } from './play.js';
import { loginAttempts, operatorSessionRetiredTokens, operatorSessions } from './sessions.js';

export * from './audit.js';
export * from './operators.js';
export * from './organization.js';
export * from './places.js';
export * from './play.js';
export * from './platform.js';
export * from './sessions.js';

/**
 * Every table the migrations create, in an order that does not matter. The schema check compares
 * this list with the database, so a table that exists in only one of them fails it.
 */
export const schemaTables: readonly PgTable[] = [
  organization,
  branches,
  operators,
  permissionSets,
  permissionSetItems,
  operatorAssignments,
  operatorSessions,
  operatorSessionRetiredTokens,
  loginAttempts,
  auditLog,
  idempotencyKeys,
  outboxEvents,
  outboxDeliveries,
  settings,
  hostGroups,
  stations,
  devices,
  hosts,
  setupKeys,
  layouts,
  layoutItems,
  branchPcSettings,
  customers,
  sessions,
  sessionEvents,
  hostCommands,
];
