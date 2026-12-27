import 'reflect-metadata';
import { loadConfig } from '../common/config/config.js';
import { createLogger } from '../common/logging/logger.js';
import { Database, assertDatabaseReady } from '../db/index.js';
import {
  AuditActionRegistry,
  AuditService,
  type AuditActionDefinition,
} from '../modules/audit/index.js';
import {
  AUTH_AUDIT_ACTIONS,
  PasswordHasher,
  SESSION_AUDIT_ACTIONS,
  loadArgon2Params,
} from '../modules/auth/index.js';
import {
  OPERATOR_AUDIT_ACTIONS,
  PERMISSION_SET_AUDIT_ACTIONS,
} from '../modules/operators/index.js';
import { ORGANIZATION_AUDIT_ACTIONS } from '../modules/organization/index.js';

export type Env = Readonly<Record<string, string | undefined>>;

/** A refusal with a message for the person at the terminal. It never holds a secret. */
export class SetupRefusedError extends Error {
  override name = 'SetupRefusedError';
}

export interface SetupContext {
  readonly database: Database;
  readonly audit: AuditService;
  readonly hasher: PasswordHasher;
}

const SETUP_ACTIONS: readonly AuditActionDefinition[] = [
  {
    action: 'organization.created',
    entityType: 'organization',
    fields: {
      name: { type: 'string', maxLength: 200 },
      currency: { type: 'string', maxLength: 3 },
      timeZone: { type: 'string', maxLength: 64 },
      defaultLocale: { type: 'string', maxLength: 16 },
    },
  },
];

/**
 * What the server commands need, without HTTP or Nest. The database is reached with
 * `DATABASE_URL`, the application role, and passes the same start-up check as the API.
 */
export async function openSetupContext(env: Env): Promise<SetupContext> {
  const config = loadConfig(env);
  const hasher = new PasswordHasher(loadArgon2Params(env), 1, 8);
  const logger = createLogger({ level: 'warn', service: 'worker', destination: process.stderr });
  const database = Database.fromConfig(config, logger);
  try {
    await assertDatabaseReady(database);
  } catch (err) {
    await database.close();
    throw err;
  }
  const registry = new AuditActionRegistry();
  registry.register(
    ...SETUP_ACTIONS,
    ...ORGANIZATION_AUDIT_ACTIONS,
    ...OPERATOR_AUDIT_ACTIONS,
    ...PERMISSION_SET_AUDIT_ACTIONS,
    ...AUTH_AUDIT_ACTIONS,
    ...SESSION_AUDIT_ACTIONS,
  );
  const audit = new AuditService(database, registry, () => new Date(), logger);
  return { database, audit, hasher };
}
