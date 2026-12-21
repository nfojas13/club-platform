/** Anything that can run a query: a pg Client, a Pool or a PoolClient. */
export interface Queryable {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

/**
 * Builds a statement with PostgreSQL's own `format()`: `%I` quotes an identifier and `%L` a
 * literal, so a name or a password can never change the shape of the statement. Needed for DDL
 * (CREATE ROLE, GRANT), which does not accept bind parameters. The template is always a constant.
 */
export async function formatSql(
  db: Queryable,
  template: string,
  ...args: readonly string[]
): Promise<string> {
  const { rows } = await db.query(
    `SELECT format($1::text, ${args.map((_, i) => `$${i + 2}::text`).join(', ') || 'NULL'}) AS statement`,
    [template, ...args],
  );
  const statement = rows[0]?.statement;
  if (typeof statement !== 'string') throw new Error('format() returned no text');
  return statement;
}
