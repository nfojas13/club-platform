import type { Client } from 'pg';

const FORBIDDEN = ['UPDATE', 'DELETE', 'TRUNCATE', 'TRIGGER', 'REFERENCES'] as const;

/**
 * Catalog check for append-only [F] tables (03 section 1): the application role may SELECT and
 * INSERT and nothing else. Looks at the privileges PostgreSQL itself computes, so it also sees a
 * right that comes from PUBLIC, from a role membership or from a single column. Reusable by P1-08.
 *
 * `admin` is any connection that can read the catalog (the tests use the superuser). Returns the
 * problems as text; an empty list means the table is append-only for the role.
 */
export async function appendOnlyViolations(
  admin: Client,
  appRole: string,
  tables: readonly string[],
): Promise<string[]> {
  const problems: string[] = [];
  for (const table of tables) {
    const { rows } = await admin.query(
      `SELECT p AS privilege,
              CASE WHEN p IN ('SELECT', 'INSERT', 'UPDATE') THEN has_any_column_privilege($1, $2::regclass, p)
                   ELSE has_table_privilege($1, $2::regclass, p) END AS granted
       FROM unnest($3::text[]) AS p`,
      [appRole, `public.${table}`, ['SELECT', 'INSERT', ...FORBIDDEN]],
    );
    const granted = new Map(
      (rows as { privilege: string; granted: boolean }[]).map((r) => [r.privilege, r.granted]),
    );
    for (const privilege of FORBIDDEN) {
      if (granted.get(privilege) === true) problems.push(`${table}: ${appRole} has ${privilege}`);
    }
    for (const privilege of ['SELECT', 'INSERT']) {
      if (granted.get(privilege) !== true) problems.push(`${table}: ${appRole} lacks ${privilege}`);
    }
  }
  return problems;
}
