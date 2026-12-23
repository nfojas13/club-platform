import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditService } from '../../src/modules/audit/index.js';
import { PasswordHasher } from '../../src/modules/auth/index.js';
import { createOwnerCommand, seedCommand } from '../../src/setup/commands.js';
import { openSetupContext, SetupRefusedError, type SetupContext } from '../../src/setup/context.js';
import { askAndCreateOwner } from '../../src/setup/create-owner.js';
import { createFirstOwner, type FirstOwnerInput } from '../../src/setup/first-owner.js';
import type { Prompter } from '../../src/setup/prompter.js';
import { seedDemo } from '../../src/setup/seed.js';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { rowsOf, Sandbox } from './sandbox.js';

const PASSWORD = 'correct horse battery staple';
const OWNER: FirstOwnerInput = {
  organizationName: 'Test Club',
  currency: 'PHP',
  timeZone: 'Asia/Manila',
  defaultLocale: 'en',
  username: 'first.owner',
  displayName: 'First Owner',
  password: PASSWORD,
};

const sandboxes: Sandbox[] = [];
const contexts: SetupContext[] = [];

async function fresh() {
  const sandbox = await Sandbox.create();
  sandboxes.push(sandbox);
  await sandbox.migrate(defaultMigrationsDir());
  const env = {
    NODE_ENV: 'test',
    DATABASE_URL: sandbox.appUrl(),
    REDIS_URL: 'redis://127.0.0.1:6379',
    AUTH_ARGON2_MEMORY_KIB: '19456',
    AUTH_ARGON2_TIME_COST: '2',
  };
  const context = await openSetupContext(env);
  contexts.push(context);
  const q = async (text: string) => {
    const client = await sandbox.superClient();
    try {
      return await rowsOf(client, text);
    } finally {
      await client.end();
    }
  };
  const count = async (table: string) =>
    (await q(`SELECT count(*)::int AS n FROM ${table}`))[0]?.n as number;
  return { sandbox, env, context, q, count };
}

afterAll(async () => {
  await Promise.all(contexts.map((c) => c.database.close()));
  for (const sandbox of sandboxes) await sandbox.destroy();
});

const nothingCreated = async (count: (table: string) => Promise<number>) => {
  for (const table of ['organization', 'operators', 'operator_assignments', 'audit_log']) {
    expect({ table, n: await count(table) }).toEqual({ table, n: 0 });
  }
};

/** A pretend terminal that types the next answer each time a prompt appears, then closes. */
function terminal(answers: readonly string[]) {
  const queue = [...answers];
  const raw: boolean[] = [];
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: (mode: boolean) => void raw.push(mode),
  });
  const output = Object.assign(new PassThrough(), { isTTY: true });
  const errors = new PassThrough();
  let written = '';
  let failed = '';
  output.on('data', (c: Buffer) => {
    written += c.toString();
    if (!c.toString().endsWith(': ')) return;
    setImmediate(() => {
      const next = queue.shift();
      if (next === undefined) input.end();
      else input.write(`${next}\r`);
    });
  });
  errors.on('data', (c: Buffer) => (failed += c.toString()));
  return { io: { input, output, errors }, raw, output: () => written, errors: () => failed };
}

const OWNER_ANSWERS = [
  OWNER.organizationName,
  OWNER.currency,
  OWNER.timeZone,
  OWNER.defaultLocale,
  OWNER.username,
  OWNER.displayName,
  PASSWORD,
  PASSWORD,
];

describe('the commands give the terminal back', () => {
  /** Runs a command and notes whether the terminal was raw while passwords were hashed. */
  async function run(
    command: typeof seedCommand,
    env: Record<string, string>,
    answers: readonly string[],
  ) {
    const t = terminal(answers);
    const rawAtHash: (boolean | undefined)[] = [];
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with its own `this` below
    const real = PasswordHasher.prototype.hash;
    const spy = vi.spyOn(PasswordHasher.prototype, 'hash').mockImplementation(function (
      this: PasswordHasher,
      password: string,
    ) {
      rawAtHash.push(t.raw.at(-1));
      return real.call(this, password);
    });
    try {
      return { code: await command([], env, t.io), raw: t.raw, rawAtHash, errors: t.errors() };
    } finally {
      spy.mockRestore();
    }
  }

  it.each([
    ['create-owner', createOwnerCommand, [...OWNER_ANSWERS, 'yes'], [...OWNER_ANSWERS, 'no']],
    ['seed', seedCommand, [OWNER.organizationName], ['wrong']],
  ])('%s: on a refusal, an error and success', async (name, command, good, refusal) => {
    const db = await fresh();
    if (name === 'seed') await createFirstOwner(db.context, OWNER);

    const refused = await run(command, db.env, refusal);
    expect(refused.code).toBe(1);
    expect(refused.raw).toEqual([true, false]);

    // Every audit write fails, which is inside the transaction of the work.
    const broken = vi.spyOn(AuditService.prototype, 'record').mockRejectedValue(new Error('boom'));
    const failed = await run(command, db.env, good);
    broken.mockRestore();
    expect(failed.code).toBe(1);
    expect(failed.errors).toContain('boom');
    expect(failed.raw).toEqual([true, false]);

    const done = await run(command, db.env, good);
    expect(done.code, done.errors).toBe(0);
    expect(done.raw).toEqual([true, false]);
    // Raw mode was already off during the work, so Ctrl+C is a signal there.
    expect(done.rawAtHash.length).toBeGreaterThan(0);
    expect(done.rawAtHash.every((raw) => raw === false)).toBe(true);
  });
});

describe('first-run setup', () => {
  let db: Awaited<ReturnType<typeof fresh>>;
  beforeAll(async () => {
    db = await fresh();
  });

  it('refuses a bad value before writing anything', async () => {
    for (const bad of [
      { currency: 'USD' },
      { timeZone: 'asia/manila' },
      { displayName: 'Two  Spaces' },
      { password: 'password123' },
    ]) {
      await expect(createFirstOwner(db.context, { ...OWNER, ...bad })).rejects.toThrow(
        SetupRefusedError,
      );
    }
    await nothingCreated(db.count);
  });

  it('leaves nothing when a later step fails', async () => {
    const record = db.context.audit.record.bind(db.context.audit);
    const spy = vi.spyOn(db.context.audit, 'record').mockImplementation((tx, actor, entry) => {
      // The last audit entry, after organization, operator and assignment were written.
      if (entry.action === 'operator.assignments_replaced') throw new Error('boom');
      return record(tx, actor, entry);
    });
    await expect(createFirstOwner(db.context, OWNER)).rejects.toThrow('boom');
    spy.mockRestore();
    await nothingCreated(db.count);
  });

  it('two runs at once create exactly one owner', async () => {
    const second = await openSetupContext(db.env);
    contexts.push(second);
    const results = await Promise.allSettled([
      createFirstOwner(db.context, OWNER),
      createFirstOwner(second, { ...OWNER, username: 'second.owner' }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const failed = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(failed.reason).toBeInstanceOf(SetupRefusedError);
    expect(await db.count('organization')).toBe(1);
    expect(await db.count('operators')).toBe(1);
    expect(await db.count('operator_assignments')).toBe(1);
  });

  it('made an owner with an Argon2id hash, no forced change, and audit entries', async () => {
    const [operator] = await db.q(
      'SELECT password_hash, must_change_password, must_change_by FROM operators',
    );
    expect(operator?.password_hash).toMatch(/^\$argon2id\$/);
    expect(operator).toMatchObject({ must_change_password: false, must_change_by: null });
    const [row] = await db.q(
      `SELECT s.system_key, a.branch_id FROM operator_assignments a
       JOIN permission_sets s ON s.id = a.permission_set_id`,
    );
    expect(row).toEqual({ system_key: 'owner', branch_id: null });
    const audit = await db.q(
      'SELECT action, app, actor_type, actor_id, changes::text AS changes FROM audit_log ORDER BY id',
    );
    expect(audit.map((a) => a.action)).toEqual([
      'organization.created',
      'operator.created',
      'operator.assignments_replaced',
    ]);
    for (const entry of audit) {
      expect(entry).toMatchObject({ app: 'server', actor_type: 'system', actor_id: null });
      expect(entry.changes).not.toContain('argon2');
      expect(entry.changes).not.toContain(PASSWORD);
    }
  });

  it('refuses once an owner exists, a disabled one included, and asks nothing', async () => {
    await expect(createFirstOwner(db.context, { ...OWNER, username: 'other' })).rejects.toThrow(
      /owner already exists/,
    );
    await db.q("UPDATE operators SET status = 'disabled'");
    const ask = vi.fn();
    await expect(
      askAndCreateOwner(db.context, { ask, askHidden: ask, close: () => {} }, () => {}),
    ).rejects.toThrow(/owner already exists/);
    expect(ask).not.toHaveBeenCalled();

    const streams = () => Object.assign(new PassThrough(), { isTTY: true });
    const errors = new PassThrough();
    let text = '';
    errors.on('data', (c: Buffer) => (text += c.toString()));
    const io = { input: streams(), output: streams(), errors };
    expect(await createOwnerCommand([], db.env, io)).toBe(1);
    expect(text).toContain('owner already exists');
  });
});

describe('create-owner questions', () => {
  it('asks again after a bad answer, never prints the password, and needs a yes', async () => {
    const db = await fresh();
    const script = (confirm: string) => {
      const visible = [
        '',
        'Club',
        'USD',
        'PHP',
        'Mars/Base',
        'asia/manila',
        '',
        '',
        'ow',
        'owner',
        'The Owner',
        confirm,
      ];
      const hidden = ['short', PASSWORD, 'something else!', PASSWORD, PASSWORD];
      const said: string[] = [];
      const prompter: Prompter = {
        ask: (q) => {
          said.push(q);
          return Promise.resolve(visible.shift() as string);
        },
        askHidden: (q) => {
          said.push(q);
          return Promise.resolve(hidden.shift() as string);
        },
        close: () => {},
      };
      return { prompter, said, say: (line: string) => said.push(line) };
    };

    const no = script('no');
    await expect(askAndCreateOwner(db.context, no.prompter, no.say)).rejects.toThrow(/confirmed/);
    await nothingCreated(db.count);

    const yes = script('yes');
    await askAndCreateOwner(db.context, yes.prompter, yes.say);
    expect(await db.q('SELECT name, currency, time_zone FROM organization')).toEqual([
      { name: 'Club', currency: 'PHP', time_zone: 'Asia/Manila' },
    ]);
    expect(yes.said.join('\n')).toContain('can NEVER be changed');
    expect(yes.said.join('\n')).not.toContain(PASSWORD);
  });
});

describe('demo seed', () => {
  let db: Awaited<ReturnType<typeof fresh>>;
  beforeAll(async () => {
    db = await fresh();
  });

  const snapshot = async () => ({
    operators: await db.q(
      'SELECT username, display_name, password_hash, must_change_password, version, auth_version FROM operators ORDER BY username',
    ),
    sets: await db.q('SELECT id, name, version FROM permission_sets ORDER BY name'),
    items: await db.q('SELECT * FROM permission_set_items ORDER BY 1, 2'),
    branches: await db.q('SELECT id, code, name, status, version FROM branches ORDER BY code'),
    assignments: await db.q('SELECT * FROM operator_assignments ORDER BY id'),
    audit: await db.count('audit_log'),
  });

  it('needs an owner first', async () => {
    await expect(seedDemo(db.context)).rejects.toThrow(/db:create-owner/);
    expect(await db.count('branches')).toBe(0);
    expect(await db.count('permission_sets')).toBe(1);
  });

  it('creates branches, presets and operators that are assigned to a branch', async () => {
    await createFirstOwner(db.context, OWNER);
    const result = await seedDemo(db.context);
    expect(result.branchesCreated).toEqual(['DEMO-MAIN', 'DEMO-NORTH']);
    expect(result.setsCreated).toEqual(['Manager', 'Cashier', 'Tournament staff', 'Viewer']);
    expect(result.operatorsCreated).toHaveLength(4);
    expect(new Set(result.operatorsCreated.map((o) => o.temporaryPassword)).size).toBe(4);
    const after = await snapshot();
    expect(after.assignments).toHaveLength(5);
    expect(
      after.operators.filter((o) => o.must_change_password === true).map((o) => o.username),
    ).toEqual(['demo_cashier', 'demo_manager', 'demo_tournament', 'demo_viewer']);
    const all = await db.q('SELECT changes::text AS c FROM audit_log');
    for (const { temporaryPassword } of result.operatorsCreated) {
      expect(all.some((r) => (r.c as string).includes(temporaryPassword))).toBe(false);
    }
  });

  it('a second run changes nothing', async () => {
    const before = await snapshot();
    expect(await seedDemo(db.context)).toEqual({
      branchesCreated: [],
      setsCreated: [],
      operatorsCreated: [],
      operatorsSkipped: [],
    });
    expect(await snapshot()).toEqual(before);
  });

  it('keeps edits a person made: renames, a deleted set, a new password, an archived branch', async () => {
    await db.q("UPDATE permission_sets SET name = 'Front desk' WHERE name = 'Cashier'");
    await db.q(
      `DELETE FROM operator_assignments WHERE permission_set_id =
         (SELECT id FROM permission_sets WHERE name = 'Viewer')`,
    );
    await db.q("DELETE FROM permission_sets WHERE name = 'Viewer'");
    await db.q(
      "UPDATE branches SET name = 'Renamed', status = 'archived' WHERE code = 'DEMO-NORTH'",
    );
    await db.q(
      "UPDATE operators SET display_name = 'Changed', password_hash = '$argon2id$mine' WHERE username = 'demo_manager'",
    );
    const before = await snapshot();
    expect(await seedDemo(db.context)).toEqual({
      branchesCreated: [],
      setsCreated: [],
      operatorsCreated: [],
      operatorsSkipped: [],
    });
    expect(await snapshot()).toEqual(before);
  });

  it('two runs at once on a fresh club make one of everything', async () => {
    const other = await fresh();
    await createFirstOwner(other.context, OWNER);
    const second = await openSetupContext(other.env);
    contexts.push(second);
    const results = await Promise.all([seedDemo(other.context), seedDemo(second)]);
    expect(results.map((r) => r.operatorsCreated.length).sort()).toEqual([0, 4]);
    expect(await other.count('branches')).toBe(2);
    expect(await other.count('permission_sets')).toBe(5);
    expect(await other.count('operators')).toBe(5);
  });

  it('leaves alone what a person already made under the same code, name or user name', async () => {
    const other = await fresh();
    await createFirstOwner(other.context, OWNER);
    await other.q("INSERT INTO branches (id, code, name) VALUES (uuidv7(), 'DEMO-MAIN', 'Mine')");
    await other.q("INSERT INTO permission_sets (id, name) VALUES (uuidv7(), 'cashier')");
    const result = await seedDemo(other.context);
    expect(result.branchesCreated).toEqual(['DEMO-NORTH']);
    expect(result.setsCreated).toEqual(['Manager', 'Tournament staff', 'Viewer']);
    expect(await other.q("SELECT name FROM branches WHERE code = 'DEMO-MAIN'")).toEqual([
      { name: 'Mine' },
    ]);
    expect(
      await other.count(
        'permission_set_items WHERE permission_set_id = ' +
          "(SELECT id FROM permission_sets WHERE name = 'cashier')",
      ),
    ).toBe(0);
    // Nobody is put into the person's set: that operator is not made, and the result says so.
    expect(result.operatorsSkipped.map((o) => o.username)).toEqual(['demo_cashier']);
    expect(await other.count("operators WHERE username = 'demo_cashier'")).toBe(0);
    expect(
      await other.count(
        'operator_assignments WHERE permission_set_id = ' +
          "(SELECT id FROM permission_sets WHERE name = 'cashier')",
      ),
    ).toBe(0);
  });

  it('writes the reason of the command in every audit row', async () => {
    const reasons = await db.q('SELECT DISTINCT reason FROM audit_log ORDER BY 1');
    expect(reasons).toEqual([{ reason: 'demo-seed' }, { reason: 'first-run-setup' }]);
  });

  it('the command needs the organization name, then prints each password once', async () => {
    const other = await fresh();
    await createFirstOwner(other.context, OWNER);

    const refused = terminal(['test club']);
    expect(await seedCommand([], other.env, refused.io)).toBe(1);
    expect(refused.errors()).toContain('not the organization name');
    expect(await other.count('branches')).toBe(0);

    const first = terminal([OWNER.organizationName]);
    expect(await seedCommand([], other.env, first.io), first.errors()).toBe(0);
    const url = new URL(other.env.DATABASE_URL);
    expect(first.output()).toContain(`${url.pathname.slice(1)} on ${url.hostname}:`);
    expect(first.output()).not.toContain(url.password);
    expect(first.output().match(/demo_\w+ {2}\S{20}/g)).toHaveLength(4);

    const again = terminal([OWNER.organizationName]);
    expect(await seedCommand([], other.env, again.io)).toBe(0);
    expect(again.output()).toContain('created 0 branches, 0 permission sets, 0 operators');
    expect(again.output()).not.toContain('demo_');
  });

  it('refuses a database that is not migrated', async () => {
    const empty = await Sandbox.create();
    sandboxes.push(empty);
    await expect(openSetupContext({ ...db.env, DATABASE_URL: empty.appUrl() })).rejects.toThrow();
  });
});
