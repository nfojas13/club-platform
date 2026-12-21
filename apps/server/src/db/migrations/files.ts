import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { MigrationError } from '../errors.js';
import { lintMigration } from './lint.js';

export interface MigrationFile {
  readonly version: number;
  /** The part of the file name after the number, without `.sql`. */
  readonly name: string;
  readonly filename: string;
  readonly checksum: string;
  readonly sql: string;
}

const FILENAME = /^(\d{4})_([a-z][a-z0-9_]{0,80})\.sql$/;

/** SHA-256 of the exact text of the file. Line endings are fixed by lint (no CR) and .gitattributes. */
export function checksumOf(sql: string): string {
  return createHash('sha256').update(sql, 'utf8').digest('hex');
}

/**
 * Checks the names and numbers of the files and returns them in order. Numbers start at 1 and
 * have no gap and no duplicate: a gap means a file went missing or was merged in the wrong order.
 */
export function parseMigrationFiles(
  files: readonly { readonly filename: string; readonly sql: string }[],
): MigrationFile[] {
  const parsed: MigrationFile[] = [];
  for (const { filename, sql } of files) {
    const match = FILENAME.exec(filename);
    if (match === null) {
      throw new MigrationError(
        'files_invalid',
        `Migration file name '${filename}' must look like 0001_short_name.sql`,
      );
    }
    const problem = lintMigration(sql);
    if (problem !== undefined) {
      throw new MigrationError(
        'files_invalid',
        `Migration '${filename}' ${problem}. Nothing was applied.`,
      );
    }
    parsed.push({
      version: Number(match[1]),
      name: match[2] ?? '',
      filename,
      checksum: checksumOf(sql),
      sql,
    });
  }
  parsed.sort((a, b) => a.version - b.version);
  parsed.forEach((file, index) => {
    const previous = parsed[index - 1];
    if (previous !== undefined && previous.version === file.version) {
      throw new MigrationError(
        'files_invalid',
        `Migrations '${previous.filename}' and '${file.filename}' have the same number`,
      );
    }
    if (file.version !== index + 1) {
      throw new MigrationError(
        'files_invalid',
        `Migration numbers must be 1, 2, 3 and so on without gaps, but ${String(index + 1).padStart(4, '0')} is missing before '${file.filename}'`,
      );
    }
  });
  return parsed;
}

/** Reads every `.sql` file in the folder. Other files are ignored. */
export async function loadMigrationFiles(dir: string): Promise<MigrationFile[]> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    throw new MigrationError('files_invalid', 'The migrations folder cannot be read');
  }
  const sqlFiles = entries.filter((entry) => entry.toLowerCase().endsWith('.sql')).sort();
  const files = await Promise.all(
    sqlFiles.map(async (filename) => ({
      filename,
      sql: await readFile(path.join(dir, filename), 'utf8'),
    })),
  );
  return parseMigrationFiles(files);
}
