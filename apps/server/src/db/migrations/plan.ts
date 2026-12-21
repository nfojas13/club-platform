import type { MigrationFile } from './files.js';

/** A row of the migrations table. */
export interface AppliedMigration {
  readonly version: number;
  readonly name: string;
  readonly checksum: string;
}

export type MigrationProblem =
  | { readonly kind: 'checksum_mismatch'; readonly filename: string }
  | { readonly kind: 'name_mismatch'; readonly filename: string }
  /** The database knows migrations that have no file here: it was migrated by newer code. */
  | { readonly kind: 'database_ahead'; readonly versions: readonly number[] }
  /** Applied numbers must be 1..n. Anything else means the table was edited by hand. */
  | { readonly kind: 'applied_not_contiguous' };

export interface MigrationAssessment {
  /** Reasons to refuse to go on. Empty when the applied part matches the files. */
  readonly problems: readonly MigrationProblem[];
  /** Files that are not applied yet, in the order they must run. */
  readonly pending: readonly MigrationFile[];
}

/** Compares the files with the migrations table. Pure: no database, no clock. */
export function assessMigrations(
  files: readonly MigrationFile[],
  applied: readonly AppliedMigration[],
): MigrationAssessment {
  const problems: MigrationProblem[] = [];
  const sorted = [...applied].sort((a, b) => a.version - b.version);
  if (sorted.some((row, index) => row.version !== index + 1)) {
    problems.push({ kind: 'applied_not_contiguous' });
  }
  const byVersion = new Map(files.map((file) => [file.version, file]));
  const missing = sorted.filter((row) => !byVersion.has(row.version)).map((row) => row.version);
  if (missing.length > 0) problems.push({ kind: 'database_ahead', versions: missing });
  for (const row of sorted) {
    const file = byVersion.get(row.version);
    if (file === undefined) continue;
    if (file.name !== row.name) problems.push({ kind: 'name_mismatch', filename: file.filename });
    else if (file.checksum !== row.checksum) {
      problems.push({ kind: 'checksum_mismatch', filename: file.filename });
    }
  }
  const done = new Set(sorted.map((row) => row.version));
  return { problems, pending: files.filter((file) => !done.has(file.version)) };
}
