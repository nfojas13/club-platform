import { is, SQL } from 'drizzle-orm';
import { getTableConfig, IndexedColumn, type PgColumn, type PgTable } from 'drizzle-orm/pg-core';
import type { ColumnModel, ForeignKeyModel, IndexModel, SchemaModel, TableModel } from './model.js';

/** `format_type` spells some types differently from Drizzle. */
export function normalizeType(type: string): string {
  const t = type.trim().toLowerCase();
  if (/^char\(\d+\)$/.test(t)) return t.replace('char', 'character');
  if (t === 'timestamp with time zone' || t === 'timestamptz') return 'timestamp with time zone';
  return t;
}

function defaultOf(column: PgColumn): string | undefined {
  if (!column.hasDefault || column.default === undefined) return undefined;
  const value: unknown = column.default;
  if (is(value, SQL)) return 'expr';
  if (typeof value === 'object') return JSON.stringify(value);
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
    ? String(value)
    : JSON.stringify(value);
}

function describeColumn(column: PgColumn): ColumnModel {
  // generatedIdentity is on the column when it is GENERATED ... AS IDENTITY.
  const identity = (column as { generatedIdentity?: unknown }).generatedIdentity !== undefined;
  return {
    type: normalizeType(column.getSQLType()),
    notNull: column.notNull,
    identity,
    default: identity ? undefined : defaultOf(column),
  };
}

function describeKey(item: unknown): string {
  if (is(item, SQL)) return '(expr)';
  if (is(item, IndexedColumn)) {
    const column = item;
    return `${column.name ?? '?'}${column.indexConfig.order === 'desc' ? ' DESC' : ''}`;
  }
  return (item as PgColumn).name;
}

/** Describes one Drizzle table. */
export function describeTable(table: PgTable): {
  readonly name: string;
  readonly model: TableModel;
} {
  const config = getTableConfig(table);
  const columns: Record<string, ColumnModel> = {};
  for (const column of config.columns) columns[column.name] = describeColumn(column);

  const primaryKey =
    config.primaryKeys[0]?.columns.map((c) => c.name) ??
    config.columns.filter((c) => c.primary).map((c) => c.name);

  const foreignKeys: ForeignKeyModel[] = config.foreignKeys.map((fk) => {
    const ref = fk.reference();
    return {
      columns: ref.columns.map((c) => c.name),
      refTable: getTableConfig(ref.foreignTable).name,
      refColumns: ref.foreignColumns.map((c) => c.name),
      onDelete: fk.onDelete ?? 'no action',
    };
  });

  const indexes: Record<string, IndexModel> = {};
  for (const index of config.indexes) {
    const name = index.config.name;
    if (name === undefined) throw new Error(`${config.name}: every index needs an explicit name`);
    indexes[name] = {
      unique: index.config.unique,
      nullsNotDistinct: false,
      partial: index.config.where !== undefined,
      keys: index.config.columns.map(describeKey),
    };
  }
  for (const constraint of config.uniqueConstraints) {
    const name = constraint.name;
    if (name === undefined) throw new Error(`${config.name}: every unique needs an explicit name`);
    indexes[name] = {
      unique: true,
      nullsNotDistinct: constraint.nullsNotDistinct,
      partial: false,
      keys: constraint.columns.map((c) => c.name),
    };
  }
  return {
    name: config.name,
    model: {
      columns,
      primaryKey,
      foreignKeys,
      indexes,
      checks: config.checks.map((c) => c.name).sort(),
    },
  };
}

/** Describes a list of Drizzle tables as one schema. */
export function describeDrizzle(tables: readonly PgTable[]): SchemaModel {
  const schema: Record<string, TableModel> = {};
  for (const table of tables) {
    const { name, model } = describeTable(table);
    schema[name] = model;
  }
  return schema;
}
