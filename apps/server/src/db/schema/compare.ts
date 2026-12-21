import type { ForeignKeyModel, SchemaModel } from './model.js';
import { describeDrizzle } from './describe.js';
import { introspectDatabase } from './introspect.js';
import { schemaTables } from './index.js';
import type { Queryable } from '../sql-format.js';

const list = (items: readonly string[]) => `(${items.join(', ')})`;
const fkKey = (fk: ForeignKeyModel) =>
  `${list(fk.columns)} -> ${fk.refTable}${list(fk.refColumns)} on delete ${fk.onDelete}`;

/**
 * Compares the Drizzle definitions (`expected`) with the database (`actual`) and returns what
 * differs, one line each, in a stable order. An empty list means they match: same tables, columns
 * with their types, nullability and defaults, primary keys, foreign keys, indexes (unique, partial,
 * nulls-not-distinct, key columns) and the names of the CHECK constraints.
 */
export function compareSchemas(expected: SchemaModel, actual: SchemaModel): string[] {
  const problems: string[] = [];
  const names = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort();
  for (const name of names) {
    const want = expected[name];
    const have = actual[name];
    if (want === undefined) {
      problems.push(`table ${name}: in the database, not in the Drizzle schema`);
      continue;
    }
    if (have === undefined) {
      problems.push(`table ${name}: in the Drizzle schema, not in the database`);
      continue;
    }
    const columnNames = [
      ...new Set([...Object.keys(want.columns), ...Object.keys(have.columns)]),
    ].sort();
    for (const column of columnNames) {
      const w = want.columns[column];
      const h = have.columns[column];
      if (w === undefined)
        problems.push(`${name}.${column}: in the database, not in the Drizzle schema`);
      else if (h === undefined)
        problems.push(`${name}.${column}: in the Drizzle schema, not in the database`);
      else {
        if (w.type !== h.type)
          problems.push(
            `${name}.${column}: type is ${w.type} in Drizzle, ${h.type} in the database`,
          );
        if (w.notNull !== h.notNull)
          problems.push(
            `${name}.${column}: NOT NULL is ${w.notNull} in Drizzle, ${h.notNull} in the database`,
          );
        if (w.identity !== h.identity)
          problems.push(
            `${name}.${column}: identity is ${w.identity} in Drizzle, ${h.identity} in the database`,
          );
        const same =
          w.default === h.default ||
          (w.default === 'expr' && h.default !== undefined) ||
          (h.default === 'expr' && w.default !== undefined);
        if (!same)
          problems.push(
            `${name}.${column}: default is ${w.default ?? 'none'} in Drizzle, ${h.default ?? 'none'} in the database`,
          );
      }
    }
    if (list(want.primaryKey) !== list(have.primaryKey)) {
      problems.push(
        `${name}: primary key is ${list(want.primaryKey)} in Drizzle, ${list(have.primaryKey)} in the database`,
      );
    }
    const wantFks = want.foreignKeys.map(fkKey).sort();
    const haveFks = have.foreignKeys.map(fkKey).sort();
    for (const fk of wantFks)
      if (!haveFks.includes(fk))
        problems.push(`${name}: foreign key ${fk} is in Drizzle, not in the database`);
    for (const fk of haveFks)
      if (!wantFks.includes(fk))
        problems.push(`${name}: foreign key ${fk} is in the database, not in Drizzle`);
    const indexNames = [
      ...new Set([...Object.keys(want.indexes), ...Object.keys(have.indexes)]),
    ].sort();
    for (const index of indexNames) {
      const w = want.indexes[index];
      const h = have.indexes[index];
      if (w === undefined)
        problems.push(`${name}: index ${index} is in the database, not in Drizzle`);
      else if (h === undefined)
        problems.push(`${name}: index ${index} is in Drizzle, not in the database`);
      else {
        const describe = (x: typeof w) =>
          `${x.unique ? 'unique ' : ''}${x.nullsNotDistinct ? 'nulls-not-distinct ' : ''}${x.partial ? 'partial ' : ''}${list(x.keys)}`;
        if (describe(w) !== describe(h))
          problems.push(
            `${name}: index ${index} is ${describe(w)} in Drizzle, ${describe(h)} in the database`,
          );
      }
    }
    for (const check of want.checks)
      if (!have.checks.includes(check))
        problems.push(`${name}: check ${check} is in Drizzle, not in the database`);
    for (const check of have.checks)
      if (!want.checks.includes(check))
        problems.push(`${name}: check ${check} is in the database, not in Drizzle`);
  }
  return problems;
}

/** Compares the database behind `db` with the Drizzle schema of this server. */
export async function checkSchema(db: Queryable): Promise<string[]> {
  return compareSchemas(describeDrizzle(schemaTables), await introspectDatabase(db));
}
