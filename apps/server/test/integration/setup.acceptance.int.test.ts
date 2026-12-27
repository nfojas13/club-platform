/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment -- HTTP response bodies are JSON of unknown shape; each test checks the fields it needs. */
import { randomBytes, randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import type { INestApplication } from '@nestjs/common';
import { OWNER_ONLY_PERMISSION_KEYS, PERMISSION_KEYS } from '@club/contracts';
import { isOrganizationLevel } from '@club/domain';
import { verify } from '@node-rs/argon2';
import type { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runApi } from '../../src/bootstrap/run.js';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { createOwnerCommand, seedCommand } from '../../src/setup/commands.js';
import { openSetupContext, SetupRefusedError, type SetupContext } from '../../src/setup/context.js';
import { createFirstOwner, type FirstOwnerInput } from '../../src/setup/first-owner.js';
import { freePort, validEnv } from '../helpers.js';
import { Sandbox, rowsOf } from './sandbox.js';

/**
 * P1-20 acceptance tests (first-run setup and demo seed). Written from docs/PLAN.md P1-20, ADR
 * 0006/0017/0018, docs/architecture/06 section 4, apps/server/README.md and the human decision of
 * 2026-12-23: the only supported currency is PHP and it is permanent. Every test uses a throwaway
 * database and roles of its own.
 */

// ---------------------------------------------------------------------------- environment

const sandboxes: Sandbox[] = [];
const contexts: SetupContext[] = [];
const apps: INestApplication[] = [];

afterAll(async () => {
  for (const app of apps) await app.close();
  for (const context of contexts) await context.database.close();
  for (const sandbox of sandboxes) await sandbox.destroy();
});

async function freshDatabase(): Promise<Sandbox> {
  const sandbox = await Sandbox.create();
  sandboxes.push(sandbox);
  await sandbox.migrate(defaultMigrationsDir());
  return sandbox;
}

function envFor(sandbox: Sandbox, nodeEnv: string | undefined = 'test') {
  const env: Record<string, string> = {
    ...validEnv,
    DATABASE_URL: sandbox.appUrl(),
    LOG_LEVEL: 'debug',
    AUTH_ARGON2_MEMORY_KIB: '19456',
    AUTH_ARGON2_TIME_COST: '2',
  };
  if (nodeEnv !== undefined) env.NODE_ENV = nodeEnv;
  return env;
}

async function contextFor(sandbox: Sandbox): Promise<SetupContext> {
  const context = await openSetupContext(envFor(sandbox));
  contexts.push(context);
  return context;
}

const q = (sandbox: Sandbox, text: string, values?: unknown[]) =>
  sandbox.as(sandbox.superUrl(), (c: Client) => rowsOf(c, text, values));

const count = async (sandbox: Sandbox, table: string) =>
  Number((await q(sandbox, `SELECT count(*)::int AS n FROM ${table}`))[0]?.n);

/** Every row of every application table, as text. Equal snapshots mean nothing was written. */
function snapshot(sandbox: Sandbox): Promise<Record<string, string[]>> {
  return sandbox.as(sandbox.superUrl(), async (c) => {
    const tables = await rowsOf(
      c,
      `SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`,
    );
    const out: Record<string, string[]> = {};
    for (const { t } of tables) {
      const rows = await rowsOf(c, `SELECT x::text AS r FROM "${String(t)}" x ORDER BY 1`);
      out[String(t)] = rows.map((row) => String(row.r));
    }
    return out;
  });
}

/** Removes the organization and operators, so that setup can be tried again in the same database. */
function wipeSetup(sandbox: Sandbox): Promise<void> {
  return sandbox.as(sandbox.superUrl(), async (c) => {
    await c.query('SET session_replication_role = replica');
    for (const table of ['operator_assignments', 'operators', 'organization']) {
      await c.query(`DELETE FROM ${table}`);
    }
  });
}

/** Everything written to the real process streams (the structured logs go there) while `work` runs. */
async function captured<T>(work: () => Promise<T>): Promise<{ result: T; logs: string }> {
  let logs = '';
  const spies = [process.stdout, process.stderr].map((stream) => {
    const real = stream.write.bind(stream);
    return vi.spyOn(stream, 'write').mockImplementation((chunk: unknown, ...rest: unknown[]) => {
      logs += String(chunk);
      return (real as (...args: unknown[]) => boolean)(chunk, ...rest);
    });
  });
  try {
    return { result: await work(), logs };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

// ---------------------------------------------------------------------------- a terminal

interface Run {
  readonly code: number;
  readonly output: string;
  readonly errors: string;
  readonly logs: string;
}

/**
 * A pretend terminal: after each prompt the next chunk is "typed". When the answers run out the
 * input ends, like closing the window. Does NOT capture the process streams: see `captured`.
 */
function terminal(answers: readonly string[], tty: { input?: boolean; output?: boolean }) {
  const input = Object.assign(new PassThrough(), { isTTY: tty.input ?? true });
  const output = Object.assign(new PassThrough(), { isTTY: tty.output ?? true });
  const errors = new PassThrough();
  const text = { output: '', errors: '' };
  const queue = [...answers];
  let pending = '';
  output.on('data', (chunk: Buffer) => {
    text.output += chunk.toString();
    pending += chunk.toString();
    if (!/[:?]\s*$/.test(pending)) return;
    pending = '';
    setImmediate(() => {
      const next = queue.shift();
      if (next === undefined) input.end();
      else input.write(next);
    });
  });
  errors.on('data', (chunk: Buffer) => {
    text.errors += chunk.toString();
  });
  return { io: { input, output, errors }, text };
}

interface OwnerOptions {
  args?: string[];
  tty?: boolean;
}

async function ownerRaw(
  env: Record<string, string>,
  answers: readonly string[],
  options: OwnerOptions = {},
): Promise<Omit<Run, 'logs'>> {
  const tty = options.tty ?? true;
  const t = terminal(answers, { input: tty, output: tty });
  const code = await createOwnerCommand(options.args ?? [], env, t.io);
  return { code, output: t.text.output, errors: t.text.errors };
}

interface SeedOptions {
  args?: string[];
  /** What is typed when asked for the organization name; null closes the input instead. */
  name?: string | null;
  inputTty?: boolean;
  outputTty?: boolean;
}

async function seedRaw(
  env: Record<string, string>,
  options: SeedOptions = {},
): Promise<Omit<Run, 'logs'>> {
  const name = options.name === undefined ? 'Pixel Arena' : options.name;
  const t = terminal(name === null ? [] : [`${name}\n`], {
    input: options.inputTty ?? true,
    output: options.outputTty ?? true,
  });
  const code = await seedCommand(options.args ?? [], env, t.io);
  return { code, output: t.text.output, errors: t.text.errors };
}

async function ownerCommand(
  env: Record<string, string>,
  answers: readonly string[],
  options: OwnerOptions = {},
): Promise<Run> {
  const { result, logs } = await captured(() => ownerRaw(env, answers, options));
  return { ...result, logs };
}

async function seedRun(env: Record<string, string>, options: SeedOptions = {}): Promise<Run> {
  const { result, logs } = await captured(() => seedRaw(env, options));
  return { ...result, logs };
}

const OWNER_PASSWORD = 'violet-Harbor-42-lantern';

const ownerInput = (overrides: Partial<FirstOwnerInput> = {}): FirstOwnerInput => ({
  organizationName: 'Pixel Arena',
  currency: 'PHP',
  timeZone: 'Asia/Manila',
  defaultLocale: 'en',
  username: 'boss',
  displayName: 'The Boss',
  password: OWNER_PASSWORD,
  ...overrides,
});

const typed = (password = OWNER_PASSWORD, confirm = password, yes = 'yes') =>
  ['Pixel Arena', 'PHP', 'Asia/Manila', 'en', 'boss', 'The Boss', password, confirm, yes].map(
    (answer) => `${answer}\n`,
  );

async function outcome(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'created';
  } catch (err) {
    if (err instanceof SetupRefusedError) return 'refused';
    return `crash: ${err instanceof Error ? `${err.name} ${err.message}` : String(err)}`;
  }
}

const expectNothingSetUp = async (sandbox: Sandbox) => {
  expect(await count(sandbox, 'organization')).toBe(0);
  expect(await count(sandbox, 'operators')).toBe(0);
  expect(await count(sandbox, 'operator_assignments')).toBe(0);
};

// ---------------------------------------------------------------------------- API

async function startApi(sandbox: Sandbox): Promise<string> {
  const errors: string[] = [];
  const running = await runApi({
    env: {
      ...envFor(sandbox),
      API_PORT: String(await freePort()),
      INTERNAL_PORT: String(await freePort()),
      LOG_LEVEL: 'silent',
      TRUST_PROXY: 'false',
      AUTH_JWT_SIGNING_KEY: 'Zk3vQ8mT2n0Zk7LwH5aYb1cRf9sPd4eGjUo6iNtXvKzMa',
      AUTH_IDENTIFIER_HMAC_KEY: 'Qx9vQ8mT2n0Zk7LwH5aYb1cRf9sPd4eGjUo6iNtXvKzMb',
      IDEMPOTENCY_HMAC_KEY: randomBytes(32).toString('base64'),
    },
    proc: { on: () => undefined, exit: () => undefined },
    withDatabase: true,
    withAuth: true,
    stderr: (text: string) => void errors.push(text),
  });
  if (!running) throw new Error(`the API did not start: ${errors.join('')}`);
  apps.push(running.app, running.internalApp);
  return `http://127.0.0.1:${running.port}/api/v1`;
}

async function http(
  base: string,
  method: string,
  path: string,
  options: { body?: unknown; token?: string } = {},
) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(method === 'GET' ? {} : { 'idempotency-key': randomUUID() }),
      ...(options.token === undefined ? {} : { authorization: `Bearer ${options.token}` }),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const text = await res.text();
  return { status: res.status, json: text === '' ? {} : JSON.parse(text) };
}

const login = (base: string, username: string, password: string) =>
  http(base, 'POST', '/auth/login', { body: { username, password } });

// ============================================================================ first owner

describe('P1-20 the first owner is created by a command on the server', () => {
  let db: Sandbox;
  let run: Run;

  beforeAll(async () => {
    db = await freshDatabase();
    run = await ownerCommand(envFor(db), typed());
  });

  it('creates the organization and one active owner for all branches', async () => {
    expect(run.code, run.errors).toBe(0);
    expect(
      await q(db, 'SELECT name, currency, time_zone, default_locale FROM organization'),
    ).toEqual([
      { name: 'Pixel Arena', currency: 'PHP', time_zone: 'Asia/Manila', default_locale: 'en' },
    ]);
    const owners = await q(
      db,
      `SELECT o.username, o.status, a.branch_id FROM operators o
       JOIN operator_assignments a ON a.operator_id = o.id
       JOIN permission_sets s ON s.id = a.permission_set_id WHERE s.system_key = 'owner'`,
    );
    expect(owners).toEqual([{ username: 'boss', status: 'active', branch_id: null }]);
  });

  it('stores only an Argon2id hash of the password that was typed', async () => {
    const [row] = await q(db, 'SELECT password_hash FROM operators');
    expect(String(row?.password_hash)).toMatch(/^\$argon2id\$/);
    expect(await verify(String(row?.password_hash), OWNER_PASSWORD)).toBe(true);
  });

  it('says that the currency choice is permanent', () => {
    expect(run.output).toMatch(/permanent/i);
  });

  it('never shows or logs the password, and keeps it out of the database and the audit log', async () => {
    for (const text of [run.output, run.errors, run.logs]) {
      expect(text).not.toContain(OWNER_PASSWORD);
      expect(text).not.toContain('$argon2');
    }
    const everything = JSON.stringify(await snapshot(db));
    expect(everything).not.toContain(OWNER_PASSWORD);
    expect(JSON.stringify(await q(db, 'SELECT * FROM audit_log'))).not.toMatch(
      /argon2|password_?hash/i,
    );
  });

  it('writes audit entries for the organization and for the owner', async () => {
    const [org] = await q(db, 'SELECT id FROM organization');
    const [op] = await q(db, 'SELECT id FROM operators');
    for (const id of [org?.id, op?.id]) {
      const rows = await q(db, 'SELECT action FROM audit_log WHERE entity_id = $1', [id]);
      expect(rows.length, `audit entry for ${String(id)}`).toBeGreaterThan(0);
    }
    expect(await q(db, 'SELECT DISTINCT reason FROM audit_log')).toEqual([
      { reason: 'first-run-setup' },
    ]);
  });

  it('lets the owner sign in through the API with that password', async () => {
    const base = await startApi(db);
    const res = await login(base, 'boss', OWNER_PASSWORD);
    expect(res.status).toBe(200);
  });

  it('refuses to run again once an owner exists, and changes nothing', async () => {
    const before = await snapshot(db);
    const again = await ownerCommand(envFor(db), typed('another-Passphrase-77'));
    expect(again.code).not.toBe(0);
    expect(again.errors + again.output).toMatch(/already/i);
    const after = await snapshot(db);
    for (const table of ['organization', 'operators', 'operator_assignments']) {
      expect(after[table]).toEqual(before[table]);
    }
  });

  it('refuses when the only owner is disabled', async () => {
    await db.as(db.superUrl(), async (c) => {
      await c.query('SET session_replication_role = replica');
      await c.query(`UPDATE operators SET status = 'disabled'`);
    });
    const context = await contextFor(db);
    expect(await outcome(createFirstOwner(context, ownerInput({ username: 'second' })))).toBe(
      'refused',
    );
    expect(await count(db, 'operators')).toBe(1);
  });
});

describe('P1-20 no default password, no password in the arguments, no web setup', () => {
  let db: Sandbox;
  beforeAll(async () => {
    db = await freshDatabase();
  });

  it.each([
    ['as a bare argument', ['hunter2-Secret-9999']],
    ['as --password=', ['--password=hunter2-Secret-9999']],
    ['as two arguments', ['--password', 'hunter2-Secret-9999']],
  ])('refuses a password passed %s and does not repeat it', async (_label, args) => {
    const run = await ownerCommand(envFor(db), typed(), { args });
    expect(run.code).not.toBe(0);
    for (const text of [run.output, run.errors, run.logs]) {
      expect(text).not.toContain('hunter2');
    }
    await expectNothingSetUp(db);
  });

  it('refuses when it is not run on an interactive terminal', async () => {
    const run = await ownerCommand(envFor(db), typed(), { tty: false });
    expect(run.code).not.toBe(0);
    await expectNothingSetUp(db);
  });

  it('has no default password: an empty one creates nothing', async () => {
    const run = await ownerCommand(envFor(db), typed(''));
    expect(run.code).not.toBe(0);
    await expectNothingSetUp(db);
  });

  it('creates nothing when the two typed passwords differ', async () => {
    const run = await ownerCommand(envFor(db), typed(OWNER_PASSWORD, `${OWNER_PASSWORD}x`));
    expect(run.code).not.toBe(0);
    expect(run.output + run.errors + run.logs).not.toContain(OWNER_PASSWORD);
    await expectNothingSetUp(db);
  });

  it('does not show a password that was pasted before its prompt appeared', async () => {
    const answers = typed();
    const run = await ownerCommand(envFor(db), [...answers.slice(0, 5), answers.slice(5).join('')]);
    expect(run.output + run.errors + run.logs).not.toContain(OWNER_PASSWORD);
    await wipeSetup(db);
  });

  it.each(['no', '', 'y'])(
    'creates nothing when the confirmation is %j, not yes',
    async (answer) => {
      const run = await ownerCommand(envFor(db), typed(OWNER_PASSWORD, OWNER_PASSWORD, answer));
      expect(run.code).not.toBe(0);
      await expectNothingSetUp(db);
    },
  );

  it('creates nothing when the terminal is closed half way', async () => {
    const run = await ownerCommand(envFor(db), typed().slice(0, 6));
    expect(run.code).not.toBe(0);
    await expectNothingSetUp(db);
  });

  it('has no open web route that creates an owner on a fresh installation', async () => {
    const base = await startApi(db);
    for (const path of ['/setup', '/setup/owner', '/auth/register', '/owner', '/organization']) {
      const res = await http(base, 'POST', path, { body: { ...ownerInput() } });
      expect([401, 404], `POST ${path}`).toContain(res.status);
    }
    const create = await http(base, 'POST', '/operators', {
      body: { username: 'intruder', displayName: 'X', temporaryPassword: OWNER_PASSWORD },
    });
    expect(create.status).toBe(401);
    await expectNothingSetUp(db);
  });
});

describe('P1-20 nothing half-created, and only one run can win', () => {
  let db: Sandbox;
  beforeAll(async () => {
    db = await freshDatabase();
  });
  beforeEach(() => wipeSetup(db));

  it('two runs at once create exactly one organization and one owner (10 rounds)', async () => {
    const first = await contextFor(db);
    const second = await contextFor(db);
    for (let round = 0; round < 10; round++) {
      const results = await Promise.all([
        outcome(createFirstOwner(first, ownerInput({ username: 'first' }))),
        outcome(createFirstOwner(second, ownerInput({ username: 'second' }))),
      ]);
      expect([...results].sort(), `round ${round}`).toEqual(['created', 'refused']);
      expect(await count(db, 'organization')).toBe(1);
      expect(await count(db, 'operators')).toBe(1);
      expect(await count(db, 'operator_assignments')).toBe(1);
      await wipeSetup(db);
    }
  });

  it('two commands typed at the same time create exactly one owner', async () => {
    const { result: runs, logs } = await captured(() =>
      Promise.all([ownerRaw(envFor(db), typed()), ownerRaw(envFor(db), typed())]),
    );
    expect(logs + runs.map((r) => r.output + r.errors).join('')).not.toContain(OWNER_PASSWORD);
    expect(runs.map((r) => r.code).filter((c) => c === 0)).toHaveLength(1);
    expect(await count(db, 'operators')).toBe(1);
    expect(await count(db, 'organization')).toBe(1);
    await wipeSetup(db);
  });

  it('refuses when an organization exists without an owner', async () => {
    await q(db, `INSERT INTO organization (id, name) VALUES (uuidv7(), 'Left behind')`);
    const context = await contextFor(db);
    expect(await outcome(createFirstOwner(context, ownerInput()))).toBe('refused');
    expect(await count(db, 'operators')).toBe(0);
    await wipeSetup(db);
  });

  it('leaves no organization behind when the user name is already taken', async () => {
    await q(
      db,
      `INSERT INTO operators (id, username, display_name, password_hash)
       VALUES (uuidv7(), 'Boss', 'Old', '$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHQ$aGFzaA')`,
    );
    const run = await ownerCommand(envFor(db), typed());
    expect(run.code).not.toBe(0);
    expect(run.errors).not.toMatch(/\n\s+at /);
    expect(run.output + run.errors + run.logs).not.toContain(OWNER_PASSWORD);
    expect(await count(db, 'organization')).toBe(0);
    expect(await count(db, 'operators')).toBe(1);
    await wipeSetup(db);
  });

  it.each(['audit_log', 'operators', 'operator_assignments'])(
    'leaves nothing behind when writing %s fails, and prints no internals',
    async (table) => {
      // A sequence is not rolled back, so it proves that the insert was reached.
      await q(db, 'DROP SEQUENCE IF EXISTS test_boom_hits');
      await q(db, 'CREATE SEQUENCE test_boom_hits');
      await q(db, `GRANT USAGE ON SEQUENCE test_boom_hits TO ${db.appRole}`);
      const before = await count(db, 'audit_log');
      // A CHECK made of built-ins only: the command's start-up check rejects an added trigger or
      // function before any write, which would test nothing. nextval is always above 0, so every
      // insert fails; NOT VALID leaves existing rows alone.
      await q(
        db,
        `ALTER TABLE ${table} ADD CONSTRAINT test_boom CHECK (nextval('test_boom_hits') < 0) NOT VALID`,
      );
      try {
        const run = await ownerCommand(envFor(db), typed());
        expect((await q(db, 'SELECT is_called FROM test_boom_hits'))[0]?.is_called).toBe(true);
        expect(run.code).not.toBe(0);
        expect(run.errors).toMatch(/create-owner failed/);
        // The injected constraint is what stopped it (check_violation), not an earlier guard.
        expect(run.errors).toMatch(/23514|test_boom|database/i);
        expect(run.errors).not.toMatch(/security trigger|terminal/i);
        expect(run.errors).not.toMatch(/\n\s+at /);
        const shown = run.output + run.errors + run.logs;
        expect(shown).not.toContain(OWNER_PASSWORD);
        expect(shown).not.toContain('$argon2');
        expect(shown).not.toContain(db.appPassword);
        await expectNothingSetUp(db);
        expect(await count(db, 'audit_log')).toBe(before);
      } finally {
        await q(db, `ALTER TABLE ${table} DROP CONSTRAINT test_boom`);
      }
    },
  );

  it('a failed connection does not print the database password', async () => {
    const env = { ...envFor(db), DATABASE_URL: db.appUrl('wrong-db-Passw0rd') };
    for (const run of [await ownerCommand(env, typed()), await seedRun(env)]) {
      expect(run.code).not.toBe(0);
      // It failed at the database, not at an earlier guard.
      expect(run.errors).toMatch(/database|password authentication|28P01|connect/i);
      expect(run.errors).not.toMatch(/terminal|NODE_ENV|argument/i);
      expect(run.output + run.errors + run.logs).not.toContain('wrong-db-Passw0rd');
    }
  });
});

describe('P1-20 only PHP is accepted', () => {
  let db: Sandbox;
  let context: SetupContext;
  beforeAll(async () => {
    db = await freshDatabase();
    context = await contextFor(db);
  });

  it.each([
    'USD',
    'JPY',
    'EUR',
    'XXX',
    'php',
    'Php',
    ' PHP',
    'PHP ',
    'PHP\n',
    'PH',
    'PHPP',
    '',
    'toString',
    'constructor',
    '__proto__',
  ])('refuses the currency %j and creates nothing', async (currency) => {
    expect(await outcome(createFirstOwner(context, ownerInput({ currency })))).toBe('refused');
    await expectNothingSetUp(db);
  });

  it('the command creates nothing for another currency', async () => {
    const answers = typed();
    answers[1] = 'USD\n';
    const run = await ownerCommand(envFor(db), answers);
    expect(await q(db, `SELECT 1 FROM organization WHERE currency <> 'PHP'`)).toEqual([]);
    expect(run.output + run.errors).toMatch(/PHP/);
  });
});

describe('P1-20 values the database would reject are refused cleanly', () => {
  let db: Sandbox;
  let context: SetupContext;
  beforeAll(async () => {
    db = await freshDatabase();
    context = await contextFor(db);
  });

  const BAD: [keyof FirstOwnerInput, string][] = [
    ['organizationName', ''],
    ['organizationName', '   '],
    ['organizationName', 'a'.repeat(101)],
    ['organizationName', 'Bad\u0000Name'],
    ['organizationName', 'Bad\nName'],
    ['organizationName', 'Bad\u202eName'],
    ['displayName', ''],
    ['displayName', ' Lead'],
    ['displayName', 'Trail '],
    ['displayName', 'Two  Spaces'],
    ['displayName', 'a'.repeat(101)],
    ['displayName', 'Zero\u200bWidth'],
    ['displayName', 'Bidi\u2066Name'],
    ['displayName', 'Tab\tName'],
    ['timeZone', ''],
    ['timeZone', 'Mars/Olympus'],
    ['timeZone', 'asia/manila'],
    ['timeZone', 'Asia/Manila '],
    ['timeZone', '+08:00'],
    ['timeZone', "Asia/Manila'; DROP TABLE operators;--"],
    ['timeZone', 'A'.repeat(65)],
    ['defaultLocale', ''],
    ['defaultLocale', 'english'],
    ['defaultLocale', 'EN'],
    ['defaultLocale', 'en_US'],
    ['defaultLocale', 'en-us'],
    ['defaultLocale', 'en\n'],
    ['username', ''],
    ['username', 'ab'],
    ['username', 'a'.repeat(65)],
    ['username', 'has space'],
    ['username', 'boss\n'],
    ['username', 'peña'],
    ['username', 'a@b.com'],
    ['password', 'short9chr'],
    ['password', 'x1-'.repeat(43)],
    ['password', 'password123'],
  ];

  it.each(BAD)('refuses %s = %j without crashing or writing', async (field, value) => {
    expect(await outcome(createFirstOwner(context, ownerInput({ [field]: value })))).toBe(
      'refused',
    );
    await expectNothingSetUp(db);
  });

  it('refuses a password equal to the user name or the display name', async () => {
    for (const bad of [
      ownerInput({ username: 'the-night-manager', password: 'The-Night-Manager' }),
      ownerInput({ displayName: 'Juan Dela Cruz', password: 'Juan Dela Cruz' }),
    ]) {
      expect(await outcome(createFirstOwner(context, bad))).toBe('refused');
    }
    await expectNothingSetUp(db);
  });

  const ODD = [
    0x7f, 0x85, 0xa0, 0xad, 0x34f, 0x61c, 0x115f, 0x1160, 0x1680, 0x17b4, 0x180e, 0x2000, 0x2007,
    0x200a, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2028, 0x2029, 0x202a, 0x202f, 0x205f, 0x2060,
    0x2064, 0x2065, 0x206a, 0x206f, 0x2800, 0x3000, 0x3164, 0xfe00, 0xfe0f, 0xfeff, 0xffa0, 0xfff9,
    0x1d173, 0xe0000, 0xe0001, 0xe007f, 0xe0100,
  ];

  it.each(['organizationName', 'displayName'] as const)(
    'a %s with an invisible or unusual character is accepted or refused, never a crash',
    async (field) => {
      const crashes: string[] = [];
      for (const code of ODD) {
        const c = String.fromCodePoint(code);
        for (const value of [`${c}ab`, `a${c}b`, `ab${c}`, `a ${c} b`]) {
          const result = await outcome(createFirstOwner(context, ownerInput({ [field]: value })));
          if (result === 'created') await wipeSetup(db);
          else if (result !== 'refused')
            crashes.push(`U+${code.toString(16)} ${JSON.stringify(value)}: ${result}`);
        }
      }
      expect(crashes).toEqual([]);
    },
    120_000,
  );

  it('odd time zone names are accepted or refused, never a crash', async () => {
    const zones = [
      ...Intl.supportedValuesOf('timeZone'),
      'UTC',
      'Etc/UTC',
      'GMT',
      'Etc/GMT+8',
      'US/Pacific',
      'Asia/Kolkata',
      'Europe/Kyiv',
      'Factory',
      'posixrules',
      'localtime',
      'PST8PDT',
    ].filter((_, i, all) => i % 7 === 0 || i >= all.length - 11);
    const crashes: string[] = [];
    for (const timeZone of zones) {
      const result = await outcome(createFirstOwner(context, ownerInput({ timeZone })));
      if (result === 'created') await wipeSetup(db);
      else if (result !== 'refused') crashes.push(`${timeZone}: ${result}`);
    }
    expect(crashes).toEqual([]);
  }, 120_000);

  it.each([
    ['100-character names', { organizationName: 'a'.repeat(100), displayName: 'b'.repeat(100) }],
    ['accented names', { organizationName: 'Peña Café', displayName: 'José Niño' }],
    ['a 64-character user name', { username: 'u'.repeat(64) }],
    ['a 10-character password', { password: 'kT9#vQ2m!x' }],
    ['the Filipino locale', { defaultLocale: 'fil' }],
    ['another real time zone', { timeZone: 'Asia/Tokyo' }],
  ])('accepts %s', async (_label, overrides) => {
    expect(await outcome(createFirstOwner(context, ownerInput(overrides)))).toBe('created');
    await wipeSetup(db);
  });
});

// ============================================================================ demo seed

describe('P1-20 the seed refuses outside development and test', () => {
  let db: Sandbox;
  beforeAll(async () => {
    db = await freshDatabase();
    await createFirstOwner(await contextFor(db), ownerInput());
  });

  it.each([
    ['unset', undefined],
    ['production', 'production'],
    ['empty', ''],
    ['prod', 'prod'],
    ['staging', 'staging'],
    ['Production', 'Production'],
    ['Development', 'Development'],
    ['padded', ' development '],
  ])('refuses when NODE_ENV is %s and leaves the database untouched', async (_label, mode) => {
    const env = envFor(db, 'test');
    if (mode === undefined) delete env.NODE_ENV;
    else env.NODE_ENV = mode;
    const before = await snapshot(db);
    const run = await seedRun(env);
    expect(run.code).not.toBe(0);
    expect(run.errors).toMatch(/NODE_ENV/);
    expect(await snapshot(db)).toEqual(before);
  });

  it('refuses arguments and leaves the database untouched', async () => {
    const before = await snapshot(db);
    const run = await seedRun(envFor(db), { args: ['--force'] });
    expect(run.code).not.toBe(0);
    expect(run.errors).toMatch(/no arguments/i);
    expect(await snapshot(db)).toEqual(before);
  });

  it('refuses a database that has no owner yet, and writes nothing', async () => {
    const empty = await freshDatabase();
    const before = await snapshot(empty);
    const run = await seedRun(envFor(empty, 'development'));
    expect(run.code).not.toBe(0);
    expect(run.errors).toMatch(/owner|create-owner/i);
    expect(run.errors).not.toMatch(/terminal|NODE_ENV/i);
    expect(await snapshot(empty)).toEqual(before);
  });

  const refusedWithoutWriting = async (options: SeedOptions, reason: RegExp) => {
    const before = await snapshot(db);
    const run = await seedRun(envFor(db, 'development'), options);
    expect(run.code).not.toBe(0);
    expect(run.errors).toMatch(reason);
    expect(await snapshot(db)).toEqual(before);
    const shown = run.output + run.errors + run.logs;
    expect(printedPasswords(shown).size).toBe(0);
    for (const user of DEMO_USERS) expect(shown).not.toContain(user);
  };

  it.each(['pixel arena', 'Pixel Arena ', ' Pixel Arena', 'Pixel  Arena', 'Pixel', 'yes', ''])(
    'writes nothing when the organization name is typed as %j',
    async (name) => {
      await refusedWithoutWriting({ name }, /name|match|nothing/i);
    },
  );

  it('writes nothing when the input closes instead of the name being typed', async () => {
    await refusedWithoutWriting({ name: null }, /cancel|nothing/i);
  });

  it.each([
    ['output is redirected', { outputTty: false }],
    ['input is not a terminal', { inputTty: false }],
    ['neither is a terminal', { inputTty: false, outputTty: false }],
  ])('writes nothing and prints no password when %s', async (_label, options) => {
    await refusedWithoutWriting(options, /terminal/i);
  });
});

const DEMO_USERS = ['demo_manager', 'demo_cashier', 'demo_tournament', 'demo_viewer'];
const PRESET_NAMES = ['Manager', 'Cashier', 'Tournament staff', 'Viewer'];

/** The printed temporary password of each demo operator: the token after the user name on its line. */
function printedPasswords(output: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const line of output.split('\n')) {
    if (/\bnot created\b/i.test(line)) continue;
    const user = DEMO_USERS.find((name) => new RegExp(`\\b${name}\\b`).test(line));
    const last = line.trim().split(/\s+/).at(-1);
    if (user !== undefined && last !== undefined && last !== user && last.length >= 10) {
      found.set(user, last);
    }
  }
  return found;
}

const demoOperators = async (db: Sandbox) =>
  (await q(db, `SELECT username FROM operators WHERE username LIKE 'demo_%' ORDER BY 1`)).map(
    (row) => String(row.username),
  );

/** The line of the output that says why this operator was not made (empty when there is none). */
const notCreatedLine = (output: string, user: string) =>
  output.split('\n').find((line) => line.includes(user) && /not created/i.test(line)) ?? '';

const setKeys = async (db: Sandbox, name: string) =>
  (
    await q(
      db,
      `SELECT i.permission_key AS k FROM permission_set_items i
       JOIN permission_sets s ON s.id = i.permission_set_id WHERE s.name = $1 ORDER BY 1`,
      [name],
    )
  ).map((row) => String(row.k));

describe('P1-20 the demo seed', () => {
  let db: Sandbox;
  let first: Run;
  let passwords: Map<string, string>;
  let base: string;

  beforeAll(async () => {
    db = await freshDatabase();
    await createFirstOwner(await contextFor(db), ownerInput());
    first = await seedRun(envFor(db, 'development'));
    passwords = printedPasswords(first.output);
    base = await startApi(db);
  });

  it('creates the demo branches, preset sets and operators', async () => {
    expect(first.code, first.errors).toBe(0);
    expect(await q(db, 'SELECT code, status FROM branches ORDER BY code')).toEqual([
      { code: 'DEMO-MAIN', status: 'active' },
      { code: 'DEMO-NORTH', status: 'active' },
    ]);
    const sets = await q(
      db,
      'SELECT name FROM permission_sets WHERE system_key IS NULL ORDER BY 1',
    );
    expect(sets.map((s) => s.name)).toEqual([...PRESET_NAMES].sort());
    const users = await q(
      db,
      `SELECT username FROM operators WHERE username LIKE 'demo%' ORDER BY 1`,
    );
    expect(users.map((u) => u.username)).toEqual([...DEMO_USERS].sort());
  });

  it('every demo operator is assigned, has a forced password change with an expiry', async () => {
    const rows = await q(
      db,
      `SELECT o.username, o.must_change_password AS must, o.must_change_by AS by,
              count(a.id)::int AS assignments
       FROM operators o LEFT JOIN operator_assignments a ON a.operator_id = o.id
       WHERE o.username LIKE 'demo%' GROUP BY o.id`,
    );
    expect(rows).toHaveLength(4);
    for (const row of rows) {
      expect(row.must, String(row.username)).toBe(true);
      expect(row.by, String(row.username)).not.toBeNull();
      expect(row.assignments, String(row.username)).toBeGreaterThan(0);
    }
  });

  it('prints a different random password per operator, and stores or logs none of them', async () => {
    expect([...passwords.keys()].sort()).toEqual([...DEMO_USERS].sort());
    expect(new Set(passwords.values()).size).toBe(4);
    const everything = JSON.stringify(await snapshot(db));
    for (const password of passwords.values()) {
      expect(password.length).toBeGreaterThanOrEqual(10);
      expect(everything).not.toContain(password);
      expect(first.logs).not.toContain(password);
      expect(first.errors).not.toContain(password);
    }
  });

  it('another installation gets other passwords (there is no default)', async () => {
    const other = await freshDatabase();
    await createFirstOwner(await contextFor(other), ownerInput());
    const run = await seedRun(envFor(other, 'test'));
    expect(run.code, run.errors).toBe(0);
    const theirs = [...printedPasswords(run.output).values()];
    expect(theirs).toHaveLength(4);
    for (const password of theirs) expect([...passwords.values()]).not.toContain(password);
  });

  it('writes an audit entry for every branch, set and operator it made', async () => {
    const missing = await q(
      db,
      `SELECT x.kind, x.label FROM (
         SELECT 'branch' AS kind, code AS label, id FROM branches
         UNION ALL SELECT 'set', name, id FROM permission_sets WHERE system_key IS NULL
         UNION ALL SELECT 'operator', username, id FROM operators
       ) x WHERE NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.entity_id = x.id)`,
    );
    expect(missing).toEqual([]);
    const seeded = await q(
      db,
      `SELECT DISTINCT a.reason FROM audit_log a WHERE a.entity_id IN (
         SELECT id FROM branches
         UNION ALL SELECT id FROM permission_sets WHERE system_key IS NULL
         UNION ALL SELECT id FROM operators WHERE username LIKE 'demo%')
       AND a.action LIKE '%.created'`,
    );
    expect(seeded).toEqual([{ reason: 'demo-seed' }]);
  });

  it('shows which database and organization it is about to seed, without credentials', () => {
    expect(first.output).toContain(db.database);
    expect(first.output).toContain('Pixel Arena');
    expect(first.output + first.errors).not.toContain(db.appPassword);
    expect(first.output + first.errors).not.toContain('postgres://');
  });

  it('no preset holds more than the Owner, who holds every key but the owner-only ones', async () => {
    // The Owner set is fixed and stores no item rows: ask the API what the owner holds.
    const res = await login(base, 'boss', OWNER_PASSWORD);
    expect(res.status).toBe(200);
    const held = (res.json.operator.permissions as { permission: string; allBranches: boolean }[])
      .filter((p) => p.allBranches)
      .map((p) => p.permission);
    expect([...PERMISSION_KEYS].filter((k) => !held.includes(k))).toEqual([
      ...OWNER_ONLY_PERMISSION_KEYS,
    ]);
    for (const name of PRESET_NAMES) {
      const keys = await setKeys(db, name);
      expect(keys.length, name).toBeGreaterThan(0);
      expect(
        keys.filter((k) => !held.includes(k)),
        name,
      ).toEqual([]);
      expect(keys.length, name).toBeLessThan(held.length);
    }
  });

  it('no set assigned to one branch holds an organization-level permission', async () => {
    const rows = await q(
      db,
      `SELECT DISTINCT s.name, i.permission_key AS k FROM operator_assignments a
       JOIN permission_sets s ON s.id = a.permission_set_id
       JOIN permission_set_items i ON i.permission_set_id = s.id
       WHERE a.branch_id IS NOT NULL`,
    );
    expect(rows.filter((r) => isOrganizationLevel(String(r.k)))).toEqual([]);
  });

  it('the presets follow the table of 06 section 4', async () => {
    const manager = await setKeys(db, 'Manager');
    expect(
      manager.filter((k) =>
        /^(operators\.manage|permission_sets|payment_providers|backups|plugins)/.test(k),
      ),
    ).toEqual([]);
    const cashier = await setKeys(db, 'Cashier');
    expect(cashier).toEqual(
      expect.arrayContaining([
        'hosts.view',
        'hosts.control',
        'sessions.manage',
        'customers.view',
        'sales.create',
        'payments.take',
        'deposits.topup',
        'shifts.operate',
      ]),
    );
    expect(
      cashier.filter((k) =>
        /^(operators|permission_sets|payment_providers|backups|plugins)\.|^(invoices\.void|payments\.refund|shifts\.manage)$/.test(
          k,
        ),
      ),
    ).toEqual([]);
    const tournament = await setKeys(db, 'Tournament staff');
    expect(tournament).toEqual(
      expect.arrayContaining(['tournaments.operate', 'tournaments.resolve_disputes', 'hosts.view']),
    );
    expect(
      tournament.filter(
        (k) => !/^tournaments\.(view|operate|resolve_disputes)$|^hosts\.view$/.test(k),
      ),
    ).toEqual([]);
    const viewer = await setKeys(db, 'Viewer');
    expect(viewer.filter((k) => !/\.view(_[a-z_]+)?$|^reports\./.test(k))).toEqual([]);
  });

  it.each(DEMO_USERS)(
    '%s signs in through the API, must change the password first, then can work',
    async (username) => {
      const temporary = passwords.get(username) ?? '';
      const res = await login(base, username, temporary);
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      expect(res.json.operator.mustChangePassword).toBe(true);
      const blocked = await http(base, 'GET', '/branches', { token: res.json.accessToken });
      expect(blocked.status).toBe(403);
      expect(blocked.json.code).toBe('password_change_required');
      const own = `changed-${username}-Passphrase-5`;
      const changed = await http(base, 'POST', '/auth/change-password', {
        token: res.json.accessToken,
        body: { currentPassword: temporary, newPassword: own },
      });
      expect(changed.status, JSON.stringify(changed.json)).toBeLessThan(300);
      const again = await login(base, username, own);
      expect(again.status).toBe(200);
      expect(again.json.operator.mustChangePassword).toBe(false);
      expect(again.json.operator.permissions.length).toBeGreaterThan(0);
    },
  );

  it('a second run succeeds, prints no password and changes nothing', async () => {
    const before = await snapshot(db);
    const run = await seedRun(envFor(db, 'development'));
    expect(run.code, run.errors).toBe(0);
    expect(printedPasswords(run.output).size).toBe(0);
    const after = await snapshot(db);
    delete before.login_attempts;
    delete after.login_attempts;
    expect(after).toEqual(before);
  });

  it('keeps edits, and does not remake what was renamed or deleted', async () => {
    await db.as(db.superUrl(), async (c) => {
      await c.query(`UPDATE branches SET name = 'Head office', version = version + 1
                     WHERE code = 'DEMO-MAIN'`);
      await c.query(`UPDATE branches SET status = 'archived', version = version + 1
                     WHERE code = 'DEMO-NORTH'`);
      await c.query(`UPDATE permission_sets SET name = 'Front desk', version = version + 1
                     WHERE name = 'Cashier'`);
      await c.query(`DELETE FROM permission_set_items WHERE permission_key = 'hosts.view' AND
                     permission_set_id = (SELECT id FROM permission_sets WHERE name = 'Manager')`);
      for (const table of ['operator_assignments', 'permission_set_items']) {
        await c.query(`DELETE FROM ${table} WHERE permission_set_id =
                       (SELECT id FROM permission_sets WHERE name = 'Viewer')`);
      }
      await c.query(`DELETE FROM permission_sets WHERE name = 'Viewer'`);
      await c.query(`UPDATE operators SET username = 'maria', display_name = 'Maria',
                     version = version + 1 WHERE username = 'demo_cashier'`);
      await c.query(`UPDATE operators SET status = 'disabled', version = version + 1
                     WHERE username = 'demo_tournament'`);
      await c.query(`DELETE FROM operator_assignments WHERE operator_id =
                     (SELECT id FROM operators WHERE username = 'demo_manager')`);
    });
    const before = await snapshot(db);
    const run = await seedRun(envFor(db, 'development'));
    expect(run.code, run.errors).toBe(0);
    expect(printedPasswords(run.output).size).toBe(0);
    expect(await snapshot(db)).toEqual(before);
  });
});

describe('P1-20 the seed with other data and at the same time', () => {
  async function ownedDatabase(): Promise<Sandbox> {
    const db = await freshDatabase();
    await createFirstOwner(await contextFor(db), ownerInput());
    return db;
  }

  it('two seeds at once make one of everything', async () => {
    const db = await ownedDatabase();
    const { result: runs } = await captured(() =>
      Promise.all([seedRaw(envFor(db, 'development')), seedRaw(envFor(db, 'development'))]),
    );
    expect(runs.some((r) => r.code === 0)).toBe(true);
    expect(await count(db, 'branches')).toBe(2);
    expect(await count(db, 'permission_sets')).toBe(5);
    expect(await count(db, 'operators')).toBe(5);
    expect(
      await q(
        db,
        `SELECT operator_id, permission_set_id, branch_id FROM operator_assignments
         GROUP BY 1, 2, 3 HAVING count(*) > 1`,
      ),
    ).toEqual([]);
    for (const run of runs) expect(run.errors).not.toMatch(/duplicate key|violates|\n\s+at /);
  });

  it("does not put a person's organization-level set, which has a preset name, on one branch", async () => {
    const db = await ownedDatabase();
    for (const name of PRESET_NAMES) {
      await q(db, `INSERT INTO permission_sets (id, name) VALUES (uuidv7(), $1)`, [name]);
      await q(
        db,
        `INSERT INTO permission_set_items (permission_set_id, permission_key)
         SELECT id, 'organization.manage' FROM permission_sets WHERE name = $1`,
        [name],
      );
    }
    const run = await seedRun(envFor(db, 'development'));
    expect(run.code, run.errors).toBe(0);
    for (const name of PRESET_NAMES)
      expect(await setKeys(db, name)).toEqual(['organization.manage']);
    // Nobody is assigned to a set the seed did not make, so no demo operator is created.
    expect(await demoOperators(db)).toEqual([]);
    expect(await count(db, 'operator_assignments')).toBe(1);
    expect(printedPasswords(run.output).size).toBe(0);
    for (const user of DEMO_USERS) {
      expect(notCreatedLine(run.output, user), user).toMatch(/the seed did not make/i);
    }
  });

  it('does not create an operator for a demo branch that a person had archived', async () => {
    const db = await ownedDatabase();
    await q(
      db,
      `INSERT INTO branches (id, code, name, status) VALUES (uuidv7(), 'DEMO-MAIN', 'Old', 'archived')`,
    );
    const run = await seedRun(envFor(db, 'development'));
    expect(run.code, run.errors).toBe(0);
    const made = await demoOperators(db);
    const skipped = DEMO_USERS.filter((user) => !made.includes(user));
    expect(skipped.length).toBeGreaterThan(0);
    for (const user of skipped) {
      expect(notCreatedLine(run.output, user), user).toMatch(/archived/i);
    }
    expect([...printedPasswords(run.output).keys()].sort()).toEqual(made);
    expect(
      await q(
        db,
        `SELECT o.username FROM operator_assignments a JOIN branches b ON b.id = a.branch_id
         JOIN operators o ON o.id = a.operator_id WHERE b.status = 'archived'`,
      ),
    ).toEqual([]);
  });

  it.each([
    ['deleted', /deleted|no longer/i],
    ['given an organization-level key', /organization/i],
  ])(
    'does not create an operator when the set the seed made was since %s',
    async (change, reason) => {
      const db = await ownedDatabase();
      // First run: the archived branch keeps the operators of that branch from being made.
      await q(
        db,
        `INSERT INTO branches (id, code, name, status) VALUES (uuidv7(), 'DEMO-MAIN', 'Old', 'archived')`,
      );
      expect((await seedRun(envFor(db, 'development'))).code).toBe(0);
      const made = await demoOperators(db);
      const missing = DEMO_USERS.filter((user) => !made.includes(user));
      expect(missing.length).toBeGreaterThan(0);
      await db.as(db.superUrl(), async (c) => {
        await c.query('SET session_replication_role = replica');
        await c.query(`UPDATE branches SET status = 'active' WHERE code = 'DEMO-MAIN'`);
        if (change === 'deleted') {
          await c.query(`DELETE FROM operator_assignments a USING permission_sets s
                         WHERE s.id = a.permission_set_id AND s.system_key IS NULL`);
          await c.query(`DELETE FROM permission_set_items i USING permission_sets s
                         WHERE s.id = i.permission_set_id AND s.system_key IS NULL`);
          await c.query('DELETE FROM permission_sets WHERE system_key IS NULL');
        } else {
          await c.query(`INSERT INTO permission_set_items (permission_set_id, permission_key)
                         SELECT id, 'organization.manage' FROM permission_sets
                         WHERE system_key IS NULL`);
        }
      });
      const run = await seedRun(envFor(db, 'development'));
      expect(run.code, run.errors).toBe(0);
      expect(await demoOperators(db)).toEqual(made);
      expect(printedPasswords(run.output).size).toBe(0);
      for (const user of missing) {
        expect(notCreatedLine(run.output, user), user).toMatch(reason);
      }
    },
  );

  it("leaves a person's own demo_manager account alone", async () => {
    const db = await ownedDatabase();
    await q(
      db,
      `INSERT INTO operators (id, username, display_name, password_hash)
       VALUES (uuidv7(), 'Demo_Manager', 'Real person', '$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHQ$aGFzaA')`,
    );
    const mine = () =>
      q(
        db,
        `SELECT o.*, (SELECT count(*)::int FROM operator_assignments a WHERE a.operator_id = o.id) AS n
         FROM operators o WHERE lower(username) = 'demo_manager'`,
      );
    const before = await mine();
    const run = await seedRun(envFor(db, 'development'));
    expect(run.code, run.errors).toBe(0);
    expect(await mine()).toEqual(before);
  });
});
