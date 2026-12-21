import type { Queryable } from '../sql-format.js';
import { normalizeType } from './describe.js';
import {
  IGNORED_TABLES,
  type ColumnModel,
  type ForeignKeyModel,
  type IndexModel,
  type SchemaModel,
  type TableModel,
} from './model.js';

const ON_DELETE: Readonly<Record<string, ForeignKeyModel['onDelete']>> = {
  a: 'no action',
  r: 'restrict',
  c: 'cascade',
  n: 'set null',
  d: 'set default',
};

const COLUMNS = `
SELECT c.relname AS table_name, a.attname AS name,
       format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS not_null,
       a.attidentity <> '' AS identity,
       pg_get_expr(d.adbin, d.adrelid) AS default_expr
FROM pg_attribute a
JOIN pg_class c ON c.oid = a.attrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
WHERE n.nspname = 'public' AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
ORDER BY c.relname, a.attnum`;

const CONSTRAINTS = `
SELECT c.relname AS table_name, k.conname AS name, k.contype AS kind,
       ARRAY(SELECT a.attname::text FROM unnest(k.conkey) WITH ORDINALITY AS u(attnum, ord)
             JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.attnum ORDER BY u.ord) AS columns,
       r.relname AS ref_table,
       ARRAY(SELECT a.attname::text FROM unnest(k.confkey) WITH ORDINALITY AS u(attnum, ord)
             JOIN pg_attribute a ON a.attrelid = k.confrelid AND a.attnum = u.attnum ORDER BY u.ord) AS ref_columns,
       k.confdeltype AS on_delete
FROM pg_constraint k
JOIN pg_class c ON c.oid = k.conrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
LEFT JOIN pg_class r ON r.oid = k.confrelid
WHERE n.nspname = 'public' AND k.contype IN ('p', 'f', 'c')`;

const INDEXES = `
SELECT t.relname AS table_name, ic.relname AS name, i.indisunique AS "unique",
       i.indnullsnotdistinct AS nulls_not_distinct, i.indpred IS NOT NULL AS partial,
       ARRAY(SELECT CASE WHEN k.attnum = 0 THEN '(expr)'
                         ELSE (SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = i.indrelid AND a.attnum = k.attnum)
                              || CASE WHEN (i.indoption[k.ord - 1] & 1) = 1 THEN ' DESC' ELSE '' END END
             FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
             WHERE k.ord <= i.indnkeyatts ORDER BY k.ord) AS keys
FROM pg_index i
JOIN pg_class ic ON ic.oid = i.indexrelid
JOIN pg_class t ON t.oid = i.indrelid
JOIN pg_namespace n ON n.oid = t.relnamespace
WHERE n.nspname = 'public' AND t.relkind = 'r' AND NOT i.indisprimary`;

/** Strips the casts and quotes PostgreSQL adds to a default: `'PHP'::bpchar` becomes `PHP`. */
export function normalizeDefault(expr: string | null | undefined): string | undefined {
  if (expr === null || expr === undefined) return undefined;
  const text = expr.trim();
  const literal = /^'((?:[^']|'')*)'(?:::[\w\s"[\]]+)?$/.exec(text);
  if (literal !== null) return (literal[1] as string).replace(/''/g, "'");
  if (/^-?\d+(\.\d+)?$/.test(text) || text === 'true' || text === 'false') return text;
  return 'expr';
}

interface Row {
  readonly [column: string]: unknown;
}

/** Reads the tables of schema `public` (without the migration runner's table) into a model. */
export async function introspectDatabase(db: Queryable): Promise<SchemaModel> {
  const tables = new Map<
    string,
    {
      columns: Record<string, ColumnModel>;
      primaryKey: string[];
      foreignKeys: ForeignKeyModel[];
      indexes: Record<string, IndexModel>;
      checks: string[];
    }
  >();
  const table = (name: string) => {
    let entry = tables.get(name);
    if (entry === undefined) {
      entry = { columns: {}, primaryKey: [], foreignKeys: [], indexes: {}, checks: [] };
      tables.set(name, entry);
    }
    return entry;
  };
  for (const row of (await db.query(COLUMNS)).rows as Row[]) {
    table(String(row.table_name)).columns[String(row.name)] = {
      type: normalizeType(String(row.type)),
      notNull: row.not_null === true,
      identity: row.identity === true,
      default: normalizeDefault(row.default_expr as string | null),
    };
  }
  for (const row of (await db.query(CONSTRAINTS)).rows as Row[]) {
    const entry = table(String(row.table_name));
    if (row.kind === 'p') entry.primaryKey = row.columns as string[];
    else if (row.kind === 'c') entry.checks.push(String(row.name));
    else {
      entry.foreignKeys.push({
        columns: row.columns as string[],
        refTable: String(row.ref_table),
        refColumns: row.ref_columns as string[],
        onDelete: ON_DELETE[String(row.on_delete)] ?? 'no action',
      });
    }
  }
  for (const row of (await db.query(INDEXES)).rows as Row[]) {
    table(String(row.table_name)).indexes[String(row.name)] = {
      unique: row.unique === true,
      nullsNotDistinct: row.nulls_not_distinct === true,
      partial: row.partial === true,
      keys: row.keys as string[],
    };
  }
  const schema: Record<string, TableModel> = {};
  for (const [name, entry] of tables) {
    if (IGNORED_TABLES.includes(name)) continue;
    schema[name] = { ...entry, checks: entry.checks.sort() };
  }
  return schema;
}
