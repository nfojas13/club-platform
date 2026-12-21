/**
 * A description of a database schema that both sides of the schema check are turned into: the
 * Drizzle definitions (`describe.ts`) and the live database (`introspect.ts`). Comparing two
 * values of this one shape is what `compare.ts` does.
 */

export interface ColumnModel {
  /** `format_type` text, for example `uuid`, `character(3)`, `timestamp with time zone`. */
  readonly type: string;
  readonly notNull: boolean;
  /** `GENERATED ... AS IDENTITY`. Not counted as a default. */
  readonly identity: boolean;
  /**
   * undefined: no default. `'expr'`: a default that is an SQL expression (compared by presence
   * only). Otherwise the literal, without quotes and casts.
   */
  readonly default: string | undefined;
}

export interface ForeignKeyModel {
  readonly columns: readonly string[];
  readonly refTable: string;
  readonly refColumns: readonly string[];
  readonly onDelete: 'no action' | 'restrict' | 'cascade' | 'set null' | 'set default';
}

export interface IndexModel {
  readonly unique: boolean;
  readonly nullsNotDistinct: boolean;
  /** Has a WHERE clause (the clause itself is not compared). */
  readonly partial: boolean;
  /** `name`, `name DESC` or `(expr)` for each key, in order. Expressions are not compared. */
  readonly keys: readonly string[];
}

export interface TableModel {
  readonly columns: Readonly<Record<string, ColumnModel>>;
  readonly primaryKey: readonly string[];
  readonly foreignKeys: readonly ForeignKeyModel[];
  /** Every index that is not the primary key, unique constraints included, by name. */
  readonly indexes: Readonly<Record<string, IndexModel>>;
  /** Names of the CHECK constraints. The text is covered by the behaviour tests. */
  readonly checks: readonly string[];
}

export type SchemaModel = Readonly<Record<string, TableModel>>;

/** The table the migration runner owns. It is not part of the application schema. */
export const IGNORED_TABLES: readonly string[] = ['schema_migrations'];
