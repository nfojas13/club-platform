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

import {
  ALLOWED_TRIGGER_NAMES,
  APPEND_ONLY_REGISTRY,
  GRANT_PROTECTED_TABLES,
  GUARD_FUNCTION_NAMES,
  SECURITY_DEFINER_ALLOWED,
  SUPERSEDED_CONSTRAINTS,
  TRIGGER_PROTECTED_TABLES,
} from '../guards.js';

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

/**
 * The [F] tables (the registry in src/db/guards.ts), the guard functions and the security triggers
 * are not to be weakened by a later migration. This is a review aid, not a barrier: the lint cannot
 * see inside a DO block or a function body, and the migration role could skip it. The start-up check
 * (src/db/startup-check.ts) is the barrier. For a statement that names a registered table it refuses:
 * UPDATE, DELETE, TRUNCATE, MERGE, GRANT, REVOKE, DROP, CREATE RULE, CREATE TRIGGER, CREATE POLICY,
 * INHERITS, PARTITION OF, ON CONFLICT DO UPDATE, WITH and EXPLAIN statements that contain a
 * DELETE, UPDATE, TRUNCATE or MERGE, and any ALTER TABLE in which one of the comma-separated actions
 * is not an ADD (except the DROP of a superseded CHECK listed in SUPERSEDED_CONSTRAINTS; so no DISABLE or ENABLE TRIGGER, ENABLE or DISABLE ROW LEVEL SECURITY, ALTER COLUMN
 * TYPE, DROP COLUMN, RENAME, OWNER, INHERIT or SET). A mention that comes only after REFERENCES (a
 * foreign key of another table) is not a mention. GRANT and REVOKE are also refused on
 * operator_session_retired_tokens. For every guard function (GUARD_FUNCTION_NAMES) it refuses CREATE
 * OR REPLACE, DROP and ALTER: a stricter rule is a new function plus a new trigger or CHECK. For the
 * tables with security triggers (TRIGGER_PROTECTED_TABLES) it refuses DROP TRIGGER and DISABLE or
 * ENABLE TRIGGER, except ENABLE ALWAYS TRIGGER. `SELECT club_append_only('public.t')` and
 * `club_app_privileges` calls hold the name in a string, which is not scanned.
 */
const GUARD_FUNCTIONS = new RegExp(`\\b(${GUARD_FUNCTION_NAMES.join('|')})\\b`);

/** The actions of an ALTER TABLE, split at the commas that are not inside brackets. */
function alterActions(rest: string): string[] {
  const actions: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of rest) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) {
      actions.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  actions.push(current.trim());
  return actions;
}

/** An ADD, or the DROP of a CHECK that a later migration replaced (SUPERSEDED_CONSTRAINTS). */
function allowedAlterAction(action: string): boolean {
  if (/^add\b/.test(action)) return true;
  const drop = /^drop\s+constraint\s+(?:if\s+exists\s+)?(\w+)$/.exec(action);
  return drop?.[1] !== undefined && SUPERSEDED_CONSTRAINTS.includes(drop[1]);
}

function mentions(text: string, table: string): boolean {
  return new RegExp(`\\b${table}\\b`).test(text);
}

/** A registered table keeps the original wording. */
function describe(table: string, text: string): string {
  const registered = APPEND_ONLY_REGISTRY.some((entry) => entry.tables.includes(table));
  return registered ? `changes the append-only table ${table}` : text;
}

function protectedTableProblem(raw: string): string | undefined {
  if (
    /^(create\s+or\s+replace|drop|alter)\s+(function|procedure|routine)\b/.test(raw) &&
    GUARD_FUNCTIONS.test(raw)
  ) {
    return 'changes a guard function (append-only and security guards are replaced only by a new function)';
  }
  const created = /^create\s+(?:or\s+replace\s+)?(?:function|procedure)\s+(?:\w+\.)?(\w+)/.exec(
    raw,
  );
  if (created?.[1] !== undefined && /\bsecurity\s+definer\b/.test(raw)) {
    if (!SECURITY_DEFINER_ALLOWED.includes(created[1])) {
      return `creates the SECURITY DEFINER function ${created[1]}, which is not in the allow-list (src/db/guards.ts)`;
    }
  }
  if (
    /^alter\s+(function|procedure|routine)\b/.test(raw) &&
    /\b(owner\s+to|security\s+definer)\b/.test(raw)
  ) {
    return 'changes the owner or the SECURITY DEFINER setting of a function';
  }
  const newTrigger = /^create\s+(?:or\s+replace\s+)?(?:constraint\s+)?trigger\s+(\w+)/.exec(raw);
  if (newTrigger?.[1] !== undefined && !ALLOWED_TRIGGER_NAMES.includes(newTrigger[1])) {
    const onProtected = TRIGGER_PROTECTED_TABLES.find((table) =>
      new RegExp(`\\bon\\s+(?:public\\.)?${table}\\b`).test(raw),
    );
    if (onProtected !== undefined) {
      return describe(
        onProtected,
        `creates the trigger ${newTrigger[1]} on ${onProtected}, which is not in the allow-list (src/db/guards.ts)`,
      );
    }
  }
  // A foreign key of another table that points at a protected table is not a change to it.
  const text = raw.replace(/\breferences\s+(public\.)?\w+(\s*\([^)]*\))?/g, 'references');
  const grantTable = GRANT_PROTECTED_TABLES.find((table) => mentions(text, table));
  if (grantTable !== undefined && /^(grant|revoke)\b/.test(text)) {
    return describe(grantTable, `changes the rights on ${grantTable}`);
  }
  const triggerTable = TRIGGER_PROTECTED_TABLES.find((table) => mentions(text, table));
  if (
    triggerTable !== undefined &&
    (/^drop\s+trigger\b/.test(text) ||
      (/^alter\s+table\b/.test(text) &&
        /\b(disable\s+trigger|enable\s+(replica\s+)?trigger|enable\s+replica\b)/.test(text)))
  ) {
    return describe(triggerTable, `drops or switches off a trigger on ${triggerTable}`);
  }
  const mentioned = APPEND_ONLY_REGISTRY.flatMap((entry) => entry.tables).find((table) =>
    mentions(text, table),
  );
  if (mentioned === undefined) return undefined;
  const alter = new RegExp(
    `^alter\\s+table\\s+(if\\s+exists\\s+)?(only\\s+)?(public\\.)?${mentioned}\\s+(.*)$`,
  ).exec(text);
  const refused =
    /^(update|delete|truncate|merge|grant|revoke|drop)\b/.test(text) ||
    /^create\s+(or\s+replace\s+)?(rule|trigger|constraint\s+trigger|policy)\b/.test(text) ||
    /\b(inherits|partition\s+of)\b/.test(text) ||
    /\bdo\s+update\b/.test(text) ||
    (/^(with|explain)\b/.test(text) && /\b(delete|update|truncate|merge)\b/.test(text)) ||
    (/^alter\b/.test(text) &&
      (alter === null ||
        !alterActions(alter[4] ?? '').every((action) => allowedAlterAction(action))));
  return refused ? `changes the append-only table ${mentioned}` : undefined;
}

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
    const protectedProblem = protectedTableProblem(text);
    if (protectedProblem !== undefined) return `${protectedProblem} (statement ${index + 1})`;
    for (const [test, what] of STATEMENT_RULES) {
      if (test(text)) return `uses ${what} (statement ${index + 1})`;
    }
  }
  return undefined;
}
