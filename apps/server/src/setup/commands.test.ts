import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { PERMISSION_KEYS } from '@club/contracts';
import { isOrganizationLevel } from '@club/domain';
import {
  createOwnerCommand,
  recoverOwnerCommand,
  seedCommand,
  type CommandIo,
} from './commands.js';
import { SetupRefusedError } from './context.js';
import { fieldProblem, passwordProblem } from './first-owner.js';
import { PERMISSION_SET_PRESETS } from './presets.js';
import { createPrompter } from './prompter.js';
import { RECOVERY_REASON, recoveryReason } from './recover-owner.js';
import { assertSeedAllowed, databaseTarget } from './seed.js';

function io(tty: boolean) {
  const input = Object.assign(new PassThrough(), { isTTY: tty });
  const output = Object.assign(new PassThrough(), { isTTY: tty });
  const errors = new PassThrough();
  let written = '';
  let failed = '';
  output.on('data', (c: Buffer) => (written += c.toString()));
  errors.on('data', (c: Buffer) => (failed += c.toString()));
  return {
    io: { input, output, errors } satisfies CommandIo,
    input,
    output: () => written,
    errors: () => failed,
  };
}

describe('the seed runs only in development or test', () => {
  it.each(['development', 'test'])('allows %s', (mode) => {
    expect(() => assertSeedAllowed({ NODE_ENV: mode })).not.toThrow();
  });

  it.each([undefined, '', 'production', 'Development', 'dev', 'staging', 'test '])(
    'refuses %j',
    (mode) => {
      expect(() => assertSeedAllowed({ NODE_ENV: mode })).toThrow(SetupRefusedError);
    },
  );

  it('refuses before the configuration or the database is read', async () => {
    const t = io(false);
    expect(await seedCommand([], { NODE_ENV: 'production' }, t.io)).toBe(1);
    expect(t.errors()).toContain('only runs when NODE_ENV');
    expect(t.errors()).not.toContain('DATABASE_URL');
  });
});

describe('the seed needs a real terminal', () => {
  it.each([
    ['input', false, true],
    ['output', true, false],
  ])('refuses when the %s is redirected, before the database', async (_name, inTty, outTty) => {
    const t = io(true);
    Object.assign(t.input, { isTTY: inTty });
    Object.assign(t.io.output, { isTTY: outTty });
    expect(await seedCommand([], { NODE_ENV: 'development' }, t.io)).toBe(1);
    expect(t.errors()).toContain('interactive terminal');
    expect(t.errors()).not.toContain('DATABASE_URL');
  });

  it('shows the database without credentials', () => {
    expect(databaseTarget('postgres://app:s3cret@db.local:6000/club')).toBe(
      'club on db.local:6000',
    );
    expect(databaseTarget('postgres://app:s3cret@ignored/club?host=real&password=x')).toBe(
      'club on real:5432',
    );
  });
});

describe('create-owner refuses unsafe ways to be run', () => {
  it('takes no argument, and does not repeat it', async () => {
    const t = io(true);
    expect(await createOwnerCommand(['--password=hunter2hunter2'], {}, t.io)).toBe(1);
    expect(t.errors()).toContain('takes no arguments');
    expect(t.errors()).not.toContain('hunter2');
  });

  it('needs an interactive terminal', async () => {
    const t = io(false);
    expect(await createOwnerCommand([], {}, t.io)).toBe(1);
    expect(t.errors()).toContain('interactive terminal');
  });

  it('names a missing setting without a stack or a value', async () => {
    const t = io(true);
    expect(await createOwnerCommand([], {}, t.io)).toBe(1);
    expect(t.errors()).toContain('DATABASE_URL: is required');
  });
});

describe('recover-owner refuses unsafe ways to be run', () => {
  it('takes no argument, and does not repeat it', async () => {
    const t = io(true);
    expect(await recoverOwnerCommand(['--password=hunter2hunter2'], {}, t.io)).toBe(1);
    expect(t.errors()).toContain('takes no arguments');
    expect(t.errors()).not.toContain('hunter2');
  });

  it.each([
    ['input', false, true],
    ['output', true, false],
  ])('refuses when the %s is redirected, before the database', async (_name, inTty, outTty) => {
    const t = io(true);
    Object.assign(t.input, { isTTY: inTty });
    Object.assign(t.io.output, { isTTY: outTty });
    expect(await recoverOwnerCommand([], {}, t.io)).toBe(1);
    expect(t.errors()).toContain('interactive terminal');
    expect(t.errors()).not.toContain('DATABASE_URL');
  });

  it('names a missing setting without a stack or a value', async () => {
    const t = io(true);
    expect(await recoverOwnerCommand([], {}, t.io)).toBe(1);
    expect(t.errors()).toContain('DATABASE_URL: is required');
  });
});

describe('the audit reason of a recovery', () => {
  it('names the OS user and host, plain and short', () => {
    expect(recoveryReason('Ana Cruz', 'CLUB-PC')).toBe(
      `${RECOVERY_REASON} (OS user Ana Cruz, host CLUB-PC; a hint only)`,
    );
    expect(recoveryReason('a\nb=c', 'x')).toContain('OS user a?b?c,');
    expect(recoveryReason('u'.repeat(600), 'h'.repeat(600)).length).toBeLessThan(500);
  });

  it('drops them when the audit log would refuse the text', () => {
    expect(recoveryReason('owner', 'a1'.repeat(20))).toBe(RECOVERY_REASON);
  });
});

describe('prompter', () => {
  /** Types `keys` once the next question is shown. */
  const answer = (t: ReturnType<typeof io>, keys: string) => {
    const from = t.output().length;
    const poll = setInterval(() => {
      if (!t.output().slice(from).endsWith(': ')) return;
      clearInterval(poll);
      t.input.write(keys);
    }, 5);
  };

  it('shows what is typed for a visible question and nothing for a hidden one', async () => {
    const t = io(true);
    const prompter = createPrompter(t.input, t.io.output);
    answer(t, 'Club One\r');
    expect(await prompter.ask('Name: ')).toBe('Club One');
    answer(t, 'Sup3r-Secrex\x7ft-value\r');
    expect(await prompter.askHidden('Password: ')).toBe('Sup3r-Secret-value');
    // The up arrow does not bring the password back.
    answer(t, '\x1b[A\r');
    expect(await prompter.ask('Again: ')).toBe('');
    prompter.close();
    expect(t.output()).toContain('Name: ');
    expect(t.output()).toContain('Club One');
    expect(t.output()).toContain('Password: ');
    expect(t.output()).not.toContain('Sup3r');
  });

  it('shows nothing that was pasted ahead, and does not carry it into a later answer', async () => {
    const t = io(true);
    const prompter = createPrompter(t.input, t.io.output);
    answer(t, 'Ana\r\nSup3r-one\r\nSup3r-half');
    expect(await prompter.ask('Name: ')).toBe('Ana');
    answer(t, 'typed\r');
    expect(await prompter.askHidden('Password: ')).toBe('typed');
    // Ctrl+Y would bring back deleted text in readline.
    answer(t, '\x19yes\r');
    expect(await prompter.ask('Confirm: ')).toBe('yes');
    prompter.close();
    expect(t.output()).not.toContain('Sup3r');
  });

  it('drops the rest of a paste that arrives in several pieces', async () => {
    const t = io(true);
    const prompter = createPrompter(t.input, t.io.output);
    answer(t, 'Ana\r');
    expect(await prompter.ask('Name: ')).toBe('Ana');
    // The later pieces arrive after the next question was asked for, each soon after the last.
    const next = prompter.ask('Display name: ');
    for (const [after, piece] of [
      [20, 'Sup3r-'],
      [100, 'secret'],
      [180, '-value\r'],
    ] as const) {
      setTimeout(() => t.input.write(piece), after);
    }
    setTimeout(() => answer(t, 'typed\r'), 200);
    expect(await next).toBe('typed');
    prompter.close();
    expect(t.output()).not.toMatch(/Sup3r|secret|value/);
  });

  it('a Ctrl+C that comes with the Enter still cancels', async () => {
    const t = io(true);
    const prompter = createPrompter(t.input, t.io.output);
    answer(t, 'yes\r\x03');
    await expect(prompter.ask('Type yes: ')).rejects.toThrow(SetupRefusedError);
    prompter.close();
  });

  it('Ctrl+C cancels', async () => {
    const t = io(true);
    const prompter = createPrompter(t.input, t.io.output);
    answer(t, 'half\x03');
    await expect(prompter.askHidden('Password: ')).rejects.toThrow(SetupRefusedError);
    await expect(prompter.ask('More: ')).rejects.toThrow(SetupRefusedError);
    expect(t.output()).not.toContain('half');
  });
});

describe('field rules', () => {
  it.each([
    ['organizationName', ''],
    ['organizationName', ' Club'],
    ['organizationName', 'Club  Two'],
    ['organizationName', 'Club\u200bTwo'],
    ['organizationName', 'x'.repeat(101)],
    ['currency', 'USD'],
    ['currency', 'php'],
    ['timeZone', '+08:00'],
    ['timeZone', 'PST'],
    ['defaultLocale', 'EN'],
    ['defaultLocale', 'en_US'],
    ['username', 'ab'],
    ['username', 'a b c'],
    ['username', 'x'.repeat(65)],
    ['displayName', '   '],
    ['displayName', 'A\nB'],
    ['displayName', 'Ana '],
  ] as const)('%s refuses %j', (field, value) => {
    expect(fieldProblem[field](value)).toBeDefined();
  });

  it('accepts ordinary values', () => {
    expect(fieldProblem.organizationName('Juan’s Café & Games')).toBeUndefined();
    expect(fieldProblem.timeZone('Asia/Manila')).toBeUndefined();
    expect(fieldProblem.defaultLocale('fil')).toBeUndefined();
    expect(fieldProblem.username('juan.cruz')).toBeUndefined();
    expect(fieldProblem.displayName('Juan dela Cruz')).toBeUndefined();
  });

  it('applies the password policy', () => {
    const names = { username: 'juan.cruz123', displayName: 'Juan dela Cruz' };
    for (const bad of ['short', 'password123', 'juan.cruz123', 'juan dela cruz', 'x'.repeat(129)]) {
      expect(passwordProblem(bad, names)).toBeDefined();
    }
    expect(passwordProblem('correct horse battery', names)).toBeUndefined();
  });
});

describe('presets', () => {
  const byName = new Map(PERMISSION_SET_PRESETS.map((p) => [p.name, p.permissions]));

  it('are the four suggested presets, without organization-level or unknown keys', () => {
    expect([...byName.keys()]).toEqual(['Manager', 'Cashier', 'Tournament staff', 'Viewer']);
    for (const { permissions } of PERMISSION_SET_PRESETS) {
      expect(permissions.length).toBeGreaterThan(0);
      expect(new Set(permissions).size).toBe(permissions.length);
      expect(permissions.filter((k) => !PERMISSION_KEYS.includes(k))).toEqual([]);
      expect(permissions.filter(isOrganizationLevel)).toEqual([]);
    }
  });

  it('keeps providers, backups and plugins from the Manager, and writes from the Viewer', () => {
    expect(
      byName.get('Manager')?.filter((k) => /^(payment_providers|backups|plugins)/.test(k)),
    ).toEqual([]);
    expect(byName.get('Viewer')?.filter((k) => !k.endsWith('.view'))).toEqual([]);
    expect(byName.get('Cashier')).not.toContain('payments.refund');
  });
});

describe('the server commands stay apart from the server', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const imports = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*['"]\.[^'"]*\/setup(?:\/[^'"]*)?['"]/;
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) return full === import.meta.dirname ? [] : files(full);
      return full.endsWith('.ts') ? [full] : [];
    });

  it('no file outside src/setup imports from it', () => {
    expect("import { seedDemo } from '../../setup/seed.js';").toMatch(imports);
    expect("await import('./setup/commands.js')").toMatch(imports);
    const all = files(root);
    expect(all.length).toBeGreaterThan(50);
    expect(all.filter((file) => imports.test(readFileSync(file, 'utf8')))).toEqual([]);
  });
});
