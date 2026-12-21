/**
 * Checks a migration file before anything runs. The runner puts each file in a transaction of its
 * own and starts the next file in a clean session, so a file must not end that transaction, hide
 * from it, or change the session. The check works on a copy of the text where comments, string
 * literals, quoted names and dollar-quoted bodies are blanked out, so that a word inside them is
 * not taken for a statement. It cannot see inside a DO block or function body; the runner's own
 * transaction check and the session reset between files cover those. A function with an unquoted
 * `BEGIN ATOMIC ... END` body is split at its semicolons and is not understood: write bodies with $.
 * When the scanner is not sure (anything left open) the file is refused.
 */

const WORD = /[A-Za-z0-9_$\u0080-\uffff]/;
const TAG = /^\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/;

export interface ScannedSql {
  /** Same length as the input. Everything that is not code (comments, strings, names, bodies) is spaces. */
  readonly blank: string;
  /** Like `blank`, but the text of "quoted names" stays (without the quotes), so a keyword hidden in one is seen. */
  readonly names: string;
  /** False when a string, name, comment or dollar quote is not closed: the scanner is not sure what the file means. */
  readonly complete: boolean;
}

/**
 * Splits SQL into code and not-code the way PostgreSQL does (standard_conforming_strings is on):
 * - a string `'...'` has no backslash escapes, except an escape string, which is E or e directly
 *   after a non-word character and then a quote (`name'\\'` is a typed literal, not an escape string);
 * - U&'..', B'..', X'..', N'..' are plain strings;
 * - `"..."` is a name, `$tag$...$tag$` a dollar-quoted body (tags may nest, the first matching close wins);
 * - `-- ...` and nested `/* ... *\/` are comments.
 * If anything is left open, `complete` is false and the caller refuses the file.
 */
export function scanSql(sql: string): ScannedSql {
  let blank = '';
  let names = '';
  let complete = true;
  const n = sql.length;
  let i = 0;
  const spaces = (from: number, to: number) => ' '.repeat(Math.max(0, to - from));
  const emit = (from: number, to: number, kept = '') => {
    blank += spaces(from, to);
    names += kept + spaces(from + kept.length, to);
  };
  // Text of the word (or U&) that ends right before position `at`.
  const wordBefore = (at: number): string => {
    let j = at;
    while (j > 0 && WORD.test(sql[j - 1] as string)) j--;
    return sql.slice(j, at);
  };
  while (i < n) {
    const c = sql[i] as string;
    const next = sql[i + 1];
    if (c === '-' && next === '-') {
      let j = sql.indexOf('\n', i);
      if (j < 0) j = n;
      emit(i, j);
      i = j;
    } else if (c === '/' && next === '*') {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (sql[j] === '/' && sql[j + 1] === '*') {
          depth++;
          j += 2;
        } else if (sql[j] === '*' && sql[j + 1] === '/') {
          depth--;
          j += 2;
        } else j++;
      }
      if (depth > 0) complete = false;
      j = Math.min(j, n);
      emit(i, j);
      i = j;
    } else if (c === "'") {
      const word = wordBefore(i);
      // E'..' (and e'..') only when the E is a word of its own, as in `SELECT E'x'` or `(e'x')`.
      const escapes = word === 'E' || word === 'e';
      let j = i + 1;
      let closed = false;
      while (j < n) {
        if (escapes && sql[j] === '\\') j += 2;
        else if (sql[j] === "'" && sql[j + 1] === "'") j += 2;
        else if (sql[j] === "'") {
          closed = true;
          break;
        } else j++;
      }
      if (!closed) complete = false;
      j = Math.min(j + 1, n);
      emit(i, j);
      i = j;
    } else if (c === '"') {
      let j = i + 1;
      let closed = false;
      while (j < n) {
        if (sql[j] === '"' && sql[j + 1] === '"') j += 2;
        else if (sql[j] === '"') {
          closed = true;
          break;
        } else j++;
      }
      if (!closed) complete = false;
      const end = Math.min(j + 1, n);
      blank += spaces(i, end);
      // Keep the name, drop the quotes, and make it impossible to end a statement from inside a name.
      const name = sql
        .slice(i + 1, j)
        .replace(/;/g, '_')
        .replace(/"/g, ' ');
      names += ` ${name}${closed ? ' ' : ''}`;
      i = end;
    } else if (c === '$' && !WORD.test(i > 0 ? (sql[i - 1] as string) : ' ')) {
      const tag = TAG.exec(sql.slice(i, i + 200));
      if (tag === null) {
        blank += c;
        names += c;
        i++;
      } else {
        const close = sql.indexOf(tag[0], i + tag[0].length);
        if (close < 0) complete = false;
        const end = close < 0 ? n : close + tag[0].length;
        emit(i, end);
        i = end;
      }
    } else {
      blank += c;
      names += c;
      i++;
    }
  }
  return { blank, names, complete };
}

/** Replaces comments, strings, quoted names and dollar-quoted bodies by spaces. */
export function blankSql(sql: string): string {
  return scanSql(sql).blank;
}

const FORBIDDEN: readonly (readonly [RegExp, string])[] = [
  [/^(begin|start\s+transaction)\b/, 'BEGIN or START TRANSACTION'],
  [/^(commit|end)\b/, 'COMMIT or END'],
  [/^(rollback|abort)\b/, 'ROLLBACK or ABORT'],
  [/^(savepoint|release)\b/, 'SAVEPOINT or RELEASE'],
  [/^prepare\s+transaction\b/, 'PREPARE TRANSACTION'],
  [/^set\s+((session|local)\s+)?authorization\b/, 'SET SESSION AUTHORIZATION'],
  [/^set\s+((session|local)\s+)?session\s+authorization\b/, 'SET SESSION AUTHORIZATION'],
  [/^set\s+((session|local)\s+)?role\b/, 'SET ROLE'],
  [/^set\s+(?!local\b|transaction\b|constraints\b)/, 'a session-level SET (use SET LOCAL)'],
  [/^reset\b/, 'RESET'],
  [/^discard\b/, 'DISCARD'],
  [
    /^(create|drop|reindex)\b[^;]*\bconcurrently\b/,
    'CONCURRENTLY, which cannot run in a transaction',
  ],
  [/^alter\s+(system|role|user|database)\b/, 'ALTER SYSTEM, ROLE, USER or DATABASE'],
];

/** Statement-level rules that need more than the first words. Each returns true when the statement is not allowed. */
const STATEMENT_RULES: readonly (readonly [(text: string) => boolean, string])[] = [
  [
    (t) => /^alter\s+default\s+privileges\b/.test(t),
    'ALTER DEFAULT PRIVILEGES (the role set-up owns them)',
  ],
  [
    (t) => /^grant\b/.test(t) && /\bpublic\b/.test(t.slice(t.lastIndexOf(' to ') + 1)),
    'GRANT to PUBLIC',
  ],
  [
    (t) =>
      /^create\s+(or\s+replace\s+)?(function|procedure)\b/.test(t) &&
      /\bsecurity\s+definer\b/.test(t) &&
      !/\bset\s+search_path\b/.test(t),
    'SECURITY DEFINER without SET search_path in the same statement',
  ],
];

/** Returns what is wrong with the file as a fixed text, or undefined when it is acceptable. */
export function lintMigration(sql: string): string | undefined {
  if (sql.includes('\r')) return 'contains a carriage return (CR); use LF line endings';
  if (sql.startsWith('\uFEFF')) return 'starts with a byte-order mark';
  const scan = scanSql(sql);
  if (!scan.complete) {
    return 'has a string, name, comment or dollar quote that is not closed, so it cannot be checked';
  }
  // Anywhere, in code, a name, a string or a function body: false positives are accepted.
  if (/set_config/i.test(sql)) {
    return 'mentions set_config, which can change the session (use SET LOCAL)';
  }
  // The migrations table is the runner's. Comments may mention it.
  const withoutComments = sql
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n');
  if (/schema_migrations/i.test(withoutComments)) {
    return 'mentions schema_migrations, which only the migration runner may touch';
  }
  const statements = scan.names.split(';');
  for (const [index, statement] of statements.entries()) {
    // Quoted names are kept (without quotes), so "commit" cannot hide a keyword; strings are blank.
    const text = statement.trim().toLowerCase().replace(/\s+/g, ' ');
    for (const [pattern, what] of FORBIDDEN) {
      if (pattern.test(text)) return `uses ${what} (statement ${index + 1})`;
    }
    for (const [test, what] of STATEMENT_RULES) {
      if (test(text)) return `uses ${what} (statement ${index + 1})`;
    }
  }
  return undefined;
}
