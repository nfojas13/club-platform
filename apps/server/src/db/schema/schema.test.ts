import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultMigrationsDir } from '../constants.js';
import { loadMigrationFiles } from '../migrations/files.js';
import { compareSchemas } from './compare.js';
import { describeDrizzle } from './describe.js';
import { schemaTables } from './index.js';
import { normalizeDefault } from './introspect.js';
import type { SchemaModel, TableModel } from './model.js';

const model = describeDrizzle(schemaTables);

const table = (overrides: Partial<TableModel> = {}): TableModel => ({
  columns: { id: { type: 'uuid', notNull: true, identity: false, default: undefined } },
  primaryKey: ['id'],
  foreignKeys: [],
  indexes: {},
  checks: [],
  ...overrides,
});

describe('the Drizzle schema of the foundation', () => {
  it('describes the 26 tables of the migrations', () => {
    expect(Object.keys(model).sort()).toEqual([
      'audit_log',
      'branch_pc_settings',
      'branches',
      'customers',
      'devices',
      'host_commands',
      'host_groups',
      'hosts',
      'idempotency_keys',
      'layout_items',
      'layouts',
      'login_attempts',
      'operator_assignments',
      'operator_session_retired_tokens',
      'operator_sessions',
      'operators',
      'organization',
      'outbox_deliveries',
      'outbox_events',
      'permission_set_items',
      'permission_sets',
      'session_events',
      'sessions',
      'settings',
      'setup_keys',
      'stations',
    ]);
  });

  it('gives every table a primary key and every uuid key no default (ids come from the server)', () => {
    for (const [name, t] of Object.entries(model)) {
      expect(t.primaryKey.length, name).toBeGreaterThan(0);
      for (const column of t.primaryKey) {
        expect(t.columns[column]?.default, `${name}.${column}`).toBeUndefined();
      }
    }
  });

  it('uses no float, numeric or timestamp without time zone, and bigint only for ids', () => {
    for (const [name, t] of Object.entries(model)) {
      for (const [column, c] of Object.entries(t.columns)) {
        expect(c.type, `${name}.${column}`).not.toMatch(
          /real|double|numeric|money|without time zone/,
        );
        if (c.type === 'bigint') expect(c.identity, `${name}.${column}`).toBe(true);
      }
    }
  });

  it('knows the shapes that matter: nulls-not-distinct, partial and expression indexes', () => {
    expect(model.operator_assignments?.indexes.operator_assignments_unique).toMatchObject({
      unique: true,
      nullsNotDistinct: true,
      keys: ['operator_id', 'permission_set_id', 'branch_id'],
    });
    expect(model.operators?.indexes.operators_username_lower_key).toMatchObject({
      unique: true,
      keys: ['(expr)'],
    });
    expect(model.outbox_deliveries?.indexes.outbox_deliveries_due_idx?.partial).toBe(true);
    expect(model.audit_log?.indexes.audit_log_recent_idx?.keys).toEqual([
      'occurred_at DESC',
      'id DESC',
    ]);
  });
});

describe('compareSchemas', () => {
  const base: SchemaModel = { things: table() };

  it('accepts equal schemas', () => {
    expect(compareSchemas(base, structuredClone(base))).toEqual([]);
    expect(compareSchemas(model, structuredClone<SchemaModel>(model))).toEqual([]);
  });

  it('reports a table on one side only', () => {
    expect(compareSchemas(base, {})).toEqual([
      'table things: in the Drizzle schema, not in the database',
    ]);
    expect(compareSchemas({}, base)).toEqual([
      'table things: in the database, not in the Drizzle schema',
    ]);
  });

  it('reports a column added or removed on either side, and a retyped one', () => {
    const extra = table({
      columns: {
        ...base.things?.columns,
        note: { type: 'text', notNull: false, identity: false, default: undefined },
      },
    });
    expect(compareSchemas({ things: extra }, base)).toEqual([
      'things.note: in the Drizzle schema, not in the database',
    ]);
    expect(compareSchemas(base, { things: extra })).toEqual([
      'things.note: in the database, not in the Drizzle schema',
    ]);
    const retyped = table({
      columns: { id: { type: 'text', notNull: true, identity: false, default: undefined } },
    });
    expect(compareSchemas(base, { things: retyped })).toEqual([
      'things.id: type is uuid in Drizzle, text in the database',
    ]);
  });

  it('reports nullability, identity and default differences', () => {
    const loose = table({
      columns: { id: { type: 'uuid', notNull: false, identity: true, default: '1' } },
    });
    expect(compareSchemas(base, { things: loose })).toEqual([
      'things.id: NOT NULL is true in Drizzle, false in the database',
      'things.id: identity is false in Drizzle, true in the database',
      'things.id: default is none in Drizzle, 1 in the database',
    ]);
  });

  it('treats an expression default as present, whatever its text', () => {
    const withDefault = (d: string) =>
      table({ columns: { id: { type: 'uuid', notNull: true, identity: false, default: d } } });
    expect(
      compareSchemas({ things: withDefault('expr') }, { things: withDefault('expr') }),
    ).toEqual([]);
    expect(
      compareSchemas({ things: withDefault('expr') }, { things: base.things as TableModel }),
    ).not.toEqual([]);
  });

  it('reports keys, foreign keys, indexes and checks', () => {
    const fk = {
      columns: ['id'],
      refTable: 'other',
      refColumns: ['id'],
      onDelete: 'cascade',
    } as const;
    const index = { unique: true, nullsNotDistinct: false, partial: false, keys: ['id'] };
    const full = table({
      foreignKeys: [fk],
      indexes: { things_idx: index },
      checks: ['things_check'],
    });
    expect(compareSchemas({ things: full }, base)).toEqual([
      'things: foreign key (id) -> other(id) on delete cascade is in Drizzle, not in the database',
      'things: index things_idx is in Drizzle, not in the database',
      'things: check things_check is in Drizzle, not in the database',
    ]);
    expect(compareSchemas(base, { things: full })).toHaveLength(3);
    const drifted = table({
      ...full,
      primaryKey: ['id', 'x'],
      indexes: { things_idx: { ...index, partial: true } },
      foreignKeys: [{ ...fk, onDelete: 'restrict' }],
    });
    expect(compareSchemas({ things: full }, { things: drifted })).toEqual([
      'things: primary key is (id) in Drizzle, (id, x) in the database',
      'things: foreign key (id) -> other(id) on delete cascade is in Drizzle, not in the database',
      'things: foreign key (id) -> other(id) on delete restrict is in the database, not in Drizzle',
      'things: index things_idx is unique (id) in Drizzle, unique partial (id) in the database',
    ]);
  });
});

describe('normalizeDefault', () => {
  it.each([
    ["'PHP'::bpchar", 'PHP'],
    ["'Asia/Manila'::text", 'Asia/Manila'],
    ["'it''s'::text", "it's"],
    ["'{}'::jsonb", '{}'],
    ['1', '1'],
    ['true', 'true'],
    ['now()', 'expr'],
    ["(now() + '1 day'::interval)", 'expr'],
    [null, undefined],
  ])('turns %s into %s', (input, expected) => {
    expect(normalizeDefault(input)).toBe(expected);
  });
});

describe('the foundation migration file', () => {
  it('passes the migration lint and has the number and name the start-up check expects', async () => {
    const files = await loadMigrationFiles(defaultMigrationsDir());
    expect(files.map((f) => f.filename)).toContain('0002_foundation.sql');
  });

  it('gives every table it creates an explicit statement of the rights of the application role', async () => {
    const text = await readFile(path.join(defaultMigrationsDir(), '0002_foundation.sql'), 'utf8');
    const sql = text.replace(/^--.*$/gm, '');
    const created = [...sql.matchAll(/^CREATE TABLE (\w+)/gm)].map((m) => m[1]);
    const granted = [...sql.matchAll(/club_app_privileges\('public\.(\w+)'/g)].map((m) => m[1]);
    expect(created.length).toBe(14);
    expect([...created].sort()).toEqual([...granted].sort());
    expect(sql).not.toMatch(/GRANT\s+[^;]*\b(TRUNCATE|TRIGGER|REFERENCES)\b/i);
  });
});
