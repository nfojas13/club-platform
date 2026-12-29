import { ACTION_PATTERN, ENTITY_TYPE_PATTERN } from './audit-patterns.js';
import { AuditDefinitionError } from './audit-errors.js';
import { WITHHELD, classifyKey, looksLikeSecret } from './audit-rules.js';

/** What one recordable field may hold. Anything else about the entity is dropped. */
export type AuditFieldSpec =
  | { readonly type: 'string'; readonly maxLength: number }
  | { readonly type: 'enum'; readonly values: readonly string[] }
  | { readonly type: 'uuid' }
  /** A list of ids; may be empty. */
  | { readonly type: 'uuids' }
  | { readonly type: 'timestamp' }
  /** Whole numbers only (counts, ids, amounts in centavos). */
  | { readonly type: 'integer' }
  /** Fractions allowed; declare it on purpose. Never for money. */
  | { readonly type: 'decimal' }
  | { readonly type: 'boolean' };

export interface AuditActionDefinition {
  /** For example `operator.disabled`: the shape the table's CHECK and the contract require. */
  readonly action: string;
  readonly entityType: string;
  /** The allow-list. Field names are camelCase and follow the key rules of ADR 0018. */
  readonly fields: Readonly<Record<string, AuditFieldSpec>>;
}

const FIELD_NAME = /^[a-z][A-Za-z0-9]{0,63}$/;
export const MAX_STRING_LENGTH = 2000;
const FLAG_TYPES: ReadonlySet<string> = new Set(['boolean', 'integer', 'decimal', 'timestamp']);

/**
 * Checks an allow-list and returns it frozen. A field whose name the database refuses
 * (`newPassword`, `tokenHash`) cannot be listed; a field that names a secret but is allowed by its
 * last word (`credentialChanged`, `passwordChangedAt`) may only hold a boolean, a number or a
 * timestamp, because the database refuses any other string below such a key.
 */
export function defineAuditAction(definition: AuditActionDefinition): AuditActionDefinition {
  const { action, entityType, fields } = definition;
  const fail = (why: string): never => {
    throw new AuditDefinitionError(`audit action ${action}: ${why}`);
  };
  if (!ACTION_PATTERN.test(action) || action.length > 100) fail('the action name is not valid');
  if (!ENTITY_TYPE_PATTERN.test(entityType) || entityType.length > 64) {
    fail('the entity type is not valid');
  }
  const frozen: Record<string, AuditFieldSpec> = {};
  for (const [name, spec] of Object.entries(fields)) {
    if (!FIELD_NAME.test(name)) fail(`field ${name} must be camelCase letters and digits`);
    const verdict = classifyKey(name);
    if (verdict.secret && !verdict.exempt) {
      fail(`field ${name} names a secret; record a flag such as credentialChanged instead`);
    }
    if (verdict.secret && !FLAG_TYPES.has(spec.type)) {
      fail(
        `field ${name} names a secret, so it may only be a boolean, integer, decimal or timestamp`,
      );
    }
    if (spec.type === 'string' && !(spec.maxLength >= 1 && spec.maxLength <= MAX_STRING_LENGTH)) {
      fail(`field ${name} needs a maxLength from 1 to ${MAX_STRING_LENGTH}`);
    }
    if (spec.type === 'enum') {
      const ok =
        spec.values.length > 0 &&
        spec.values.every(
          (v) => v.length >= 1 && v.length <= 64 && v !== WITHHELD && !looksLikeSecret(v),
        );
      if (!ok) fail(`field ${name} needs a list of short plain values`);
    }
    frozen[name] = Object.freeze({ ...spec });
  }
  return Object.freeze({ action, entityType, fields: Object.freeze(frozen) });
}

/** The allow-lists of all audited actions. Feature modules register theirs at start-up. */
export class AuditActionRegistry {
  readonly #actions = new Map<string, AuditActionDefinition>();

  /** Validates and adds. Registering one action twice is a mistake, even with the same content. */
  register(...definitions: readonly AuditActionDefinition[]): void {
    for (const definition of definitions) {
      const checked = defineAuditAction(definition);
      if (this.#actions.has(checked.action)) {
        throw new AuditDefinitionError(`audit action ${checked.action} is registered twice`);
      }
      this.#actions.set(checked.action, checked);
    }
  }

  get(action: string): AuditActionDefinition | undefined {
    return this.#actions.get(action);
  }
}
