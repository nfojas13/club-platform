/* eslint-disable no-control-regex -- the forbidden name characters include control characters. */
import { randomUUID } from 'node:crypto';
import { NAME_FORBIDDEN_CHARACTERS, NAME_FORBIDDEN_CLASS } from '@club/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { openSetupContext, SetupRefusedError } from '../../src/setup/context.js';
import { createFirstOwner, fieldProblem } from '../../src/setup/first-owner.js';
import { validEnv } from '../helpers.js';
import { PASSWORD, type ApiReply } from './api-harness.js';
import {
  TEMPORARY,
  allPages,
  createWorld,
  get,
  newName,
  newOperatorBody,
  send,
  versionOf,
  type Item,
  type World,
} from './p1-37-support.js';
import { Sandbox } from './sandbox.js';

/**
 * P1-37, what the server accepts and says (ADR 0020, 07-phase-1-tasks.md): the time zone list, names
 * without invisible characters, and when a temporary password has expired.
 */

let world: World;

beforeAll(async () => {
  world = await createWorld();
});

afterAll(async () => {
  await world?.harness.close();
});

/** Old names and the current name that replaces each (the IANA "backward" file). */
const RENAMED: [string, string][] = [
  ['Asia/Calcutta', 'Asia/Kolkata'],
  ['Asia/Saigon', 'Asia/Ho_Chi_Minh'],
  ['Asia/Katmandu', 'Asia/Kathmandu'],
  ['Asia/Rangoon', 'Asia/Yangon'],
  ['Asia/Dacca', 'Asia/Dhaka'],
  ['Asia/Thimbu', 'Asia/Thimphu'],
  ['Asia/Ulan_Bator', 'Asia/Ulaanbaatar'],
  ['Asia/Macao', 'Asia/Macau'],
  ['Asia/Ashkhabad', 'Asia/Ashgabat'],
  ['Europe/Kiev', 'Europe/Kyiv'],
  ['America/Godthab', 'America/Nuuk'],
  ['America/Buenos_Aires', 'America/Argentina/Buenos_Aires'],
  ['America/Catamarca', 'America/Argentina/Catamarca'],
  ['America/Cordoba', 'America/Argentina/Cordoba'],
  ['America/Indianapolis', 'America/Indiana/Indianapolis'],
  ['America/Louisville', 'America/Kentucky/Louisville'],
  ['Atlantic/Faeroe', 'Atlantic/Faroe'],
  ['Africa/Asmera', 'Africa/Asmara'],
  ['Pacific/Enderbury', 'Pacific/Kanton'],
];
/** Old or alias names with no need to be offered. */
const OTHER_OLD = [
  'America/Coral_Harbour',
  'America/Montreal',
  'US/Pacific',
  'US/Eastern',
  'Canada/Eastern',
  'Australia/ACT',
  'Europe/Belfast',
  'Asia/Chongqing',
  'Asia/Harbin',
  'America/Porto_Acre',
  'America/Virgin',
  'America/Santa_Isabel',
  'Antarctica/South_Pole',
];

describe('rule-10 time zones: the list is what may be chosen', () => {
  let zones: string[];
  let databaseNames: string[];

  beforeAll(async () => {
    const reply = await get(world, '/time-zones', world.owner);
    expect(reply.status, reply.text).toBe(200);
    zones = reply.json?.timeZones as string[];
    databaseNames = (await world.harness.query('SELECT name FROM pg_timezone_names')).map(
      (r) => r.name as string,
    );
  });

  it('is sorted by code point, without repeats, with UTC, Manila and Kolkata', () => {
    expect(zones).toEqual([...new Set(zones)].sort());
    expect(zones).toEqual(expect.arrayContaining(['UTC', 'Asia/Manila', 'Asia/Kolkata']));
  });

  it('has the current name of each renamed zone and never the old one', () => {
    const known = new Set(databaseNames);
    const old = [...RENAMED.map(([o]) => o), ...OTHER_OLD];
    expect(zones.filter((z) => old.includes(z))).toEqual([]);
    const current = RENAMED.map(([, c]) => c).filter((c) => known.has(c));
    expect(current.filter((c) => !zones.includes(c))).toEqual([]);
  });

  it('PATCH accepts every listed name', async () => {
    const refused: string[] = [];
    for (const timeZone of zones) {
      const reply = await send(world, 'PATCH', '/organization', world.owner, {
        version: await versionOf(world, 'organization'),
        timeZone,
      });
      if (reply.status !== 200 || reply.json?.timeZone !== timeZone) refused.push(timeZone);
    }
    expect(refused).toEqual([]);
  }, 180_000);

  it('a change to any other name is 400 invalid_value, and create-owner refuses it too', async () => {
    await world.harness.query(`UPDATE organization SET time_zone = 'Asia/Manila'`);
    const listed = new Set(zones);
    const unlisted = [
      ...new Set([
        ...databaseNames.filter((n) => !listed.has(n)),
        ...RENAMED.map(([o]) => o),
        ...OTHER_OLD,
        'asia/manila',
        'ASIA/MANILA',
        'utc',
        'Mars/Olympus',
      ]),
    ];
    const wrong: string[] = [];
    const version = await versionOf(world, 'organization');
    for (const timeZone of unlisted) {
      const reply = await send(world, 'PATCH', '/organization', world.owner, { version, timeZone });
      const errors = reply.json?.errors as { pointer: string; code: string }[] | undefined;
      if (reply.status !== 400 || errors?.[0]?.code !== 'invalid_value') {
        wrong.push(`${timeZone}: ${reply.status} ${reply.text}`);
      }
      // create-owner also asks the database for the exact spelling (tested with createFirstOwner
      // in setup.acceptance), so only a name the database knows must be refused by the field check.
      if (databaseNames.includes(timeZone) && fieldProblem.timeZone(timeZone) === undefined) {
        wrong.push(`create-owner: ${timeZone}`);
      }
    }
    // Not names at all: refused by the format rule of TimeZoneName.
    for (const timeZone of ['+08:00', 'Asia/Manila ', '']) {
      const reply = await send(world, 'PATCH', '/organization', world.owner, { version, timeZone });
      expect([timeZone, reply.status]).toEqual([timeZone, 400]);
    }
    expect(wrong).toEqual([]);
    expect(zones.filter((z) => fieldProblem.timeZone(z) !== undefined)).toEqual([]);
    expect(await versionOf(world, 'organization')).toBe(version);
  }, 180_000);

  it('a stored unlisted zone blocks no other change, and cannot be chosen again once left', async () => {
    await world.harness.query(`UPDATE organization SET time_zone = 'America/Coral_Harbour'`);
    const patch = async (body: Item) =>
      send(world, 'PATCH', '/organization', world.owner, {
        version: await versionOf(world, 'organization'),
        ...body,
      });
    const renamed = await patch({ name: 'Another Name' });
    expect([renamed.status, renamed.json?.timeZone]).toEqual([200, 'America/Coral_Harbour']);
    // The form sends the current value back unchanged: that is not a change.
    const same = await patch({ timeZone: 'America/Coral_Harbour', defaultLocale: 'fil' });
    expect([same.status, same.json?.timeZone]).toEqual([200, 'America/Coral_Harbour']);
    const left = await patch({ timeZone: 'Asia/Manila' });
    expect(left.status, left.text).toBe(200);
    expect((await patch({ timeZone: 'America/Coral_Harbour' })).status).toBe(400);
  });

  it('needs organization.view for all branches', async () => {
    const without = await world.harness.signedInOperator({
      assignments: [{ permissions: ['operators.view', 'operators.manage'] }],
    });
    expect((await get(world, '/time-zones', without)).status).toBe(403);
    const oneBranch = await world.harness.signedInOperator({
      assignments: [{ permissions: ['organization.view'], branchId: world.a }],
    });
    expect((await get(world, '/time-zones', oneBranch)).status).toBe(403);
    expect((await world.harness.request('GET', '/time-zones')).status).toBe(401);
    const viewer = await world.harness.signedInOperator({
      assignments: [{ permissions: ['organization.view'] }],
    });
    expect((await get(world, '/time-zones', viewer)).status).toBe(200);
  });

  it('create-owner creates nothing for an unlisted zone, and accepts UTC and Kolkata', async () => {
    for (const [timeZone, expected] of [
      ['Asia/Calcutta', 'refused'],
      ['America/Coral_Harbour', 'refused'],
      ['Asia/Kolkata', 'created'],
      ['UTC', 'created'],
    ] as const) {
      const outcome = await createOwnerIn({ timeZone });
      expect([timeZone, outcome.result]).toEqual([timeZone, expected]);
      if (expected === 'refused') expect(outcome.organizations).toBe(0);
    }
  }, 120_000);
});

async function createOwnerIn(patch: Record<string, string>) {
  const sandbox = await Sandbox.create();
  try {
    await sandbox.migrate(defaultMigrationsDir());
    const context = await openSetupContext({
      ...validEnv,
      NODE_ENV: 'test',
      DATABASE_URL: sandbox.appUrl(),
      AUTH_ARGON2_MEMORY_KIB: '19456',
      AUTH_ARGON2_TIME_COST: '2',
    });
    try {
      let result = 'created';
      try {
        await createFirstOwner(context, {
          organizationName: 'Test Club',
          currency: 'PHP',
          timeZone: 'Asia/Manila',
          defaultLocale: 'en',
          username: 'boss',
          displayName: 'Boss Person',
          password: 'kT9#vQ2m!x-long',
          ...patch,
        });
      } catch (err) {
        result = err instanceof SetupRefusedError ? 'refused' : `crashed: ${String(err)}`;
      }
      const [row] = await sandbox.as(sandbox.superUrl(), async (c) => {
        const found = await c.query('SELECT count(*)::int AS n FROM organization');
        return found.rows as { n: number }[];
      });
      return { result, organizations: row?.n };
    } finally {
      await context.database.close();
    }
  } finally {
    await sandbox.destroy();
  }
}

// ============================================================================ names

/** ADR 0020, "Names", written out from the text and not from the exported class. */
const ADR_REFUSED =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029\ufff9-\ufffb\u2800]|\p{Default_Ignorable_Code_Point}/u;

const everyCodePoint = (test: (c: string) => boolean): number[] => {
  const found: number[] = [];
  for (let code = 0; code <= 0x10ffff; code++) {
    if (test(String.fromCodePoint(code))) found.push(code);
  }
  return found;
};

const hex = (code: number) => `U+${code.toString(16).toUpperCase().padStart(4, '0')}`;

/** The first and last code point of every run of the exported class, and the characters ADR 0020 names. */
function samples(): number[] {
  const inClass = everyCodePoint((c) => NAME_FORBIDDEN_CHARACTERS.test(c));
  const members = new Set(inClass);
  const ends = inClass.filter((c) => !members.has(c - 1) || !members.has(c + 1));
  const named = [
    0x00, 0x09, 0x0a, 0x7f, 0x85, 0xad, 0x34f, 0x61c, 0x115f, 0x17b4, 0x180b, 0x200b, 0x200c,
    0x200d, 0x2028, 0x2029, 0x202e, 0x2060, 0x2800, 0x3164, 0xfe00, 0xfe0f, 0xfeff, 0xffa0, 0xfff9,
    0xfffb, 0x1bca0, 0x1d173, 0xe0001, 0xe007f, 0xe0100,
  ];
  return [...new Set([...ends, ...named])].sort((x, y) => x - y);
}

const EMOJI: [string, string][] = [
  ['a family joined with U+200D', '\u{1f468}\u200d\u{1f469}\u200d\u{1f467}'],
  ['a profession joined with U+200D', '\u{1f469}\u200d\u{1f4bb}'],
  ['a heart with variation selector 16', '\u2764\ufe0f'],
  ['a flag made of tag characters', '\u{1f3f4}\u{e0067}\u{e0062}\u{e007f}'],
  ['a keycap', '1\ufe0f\u20e3'],
  ['the blank braille pattern', '\u2800'],
  ['a word with U+200C', '\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645'],
];

/** Every place the API writes a name. Each call makes a change if the name is accepted. */
async function writeEverywhere(name: string): Promise<[string, ApiReply][]> {
  const { harness, owner } = world;
  const target = await harness.createOperator();
  const set = await harness.createPermissionSet([]);
  const branch = await harness.createBranch();
  const code = `N${randomUUID().slice(0, 6).toUpperCase()}`;
  return [
    [
      'operator create',
      await send(world, 'POST', '/operators', owner, newOperatorBody({ displayName: name })),
    ],
    [
      'operator rename',
      await send(world, 'PATCH', `/operators/${target.id}`, owner, {
        version: 1,
        displayName: name,
      }),
    ],
    [
      'set create',
      // Set names are unique: the create and the rename must not collide with each other.
      await send(world, 'POST', '/permission-sets', owner, { name, permissions: [] }),
    ],
    [
      'set rename',
      await send(world, 'PATCH', `/permission-sets/${set}`, owner, {
        version: 1,
        name: name.length < 90 && !NAME_FORBIDDEN_CHARACTERS.test(name) ? `${name} 2` : name,
      }),
    ],
    ['branch create', await send(world, 'POST', '/branches', owner, { code, name })],
    [
      'branch rename',
      await send(world, 'PATCH', `/branches/${branch}`, owner, {
        version: await versionOf(world, 'branches', branch),
        name,
      }),
    ],
    [
      'organization rename',
      await send(world, 'PATCH', '/organization', owner, {
        version: await versionOf(world, 'organization'),
        name,
      }),
    ],
  ];
}

const storedNames = async () =>
  (
    await world.harness.query(
      `SELECT display_name AS n FROM operators UNION ALL SELECT name FROM permission_sets
       UNION ALL SELECT name FROM branches UNION ALL SELECT name FROM organization`,
    )
  ).map((r) => r.n as string);

async function expectRefusedEverywhere(label: string, name: string, wrong: string[]) {
  for (const [place, reply] of await writeEverywhere(name)) {
    if (reply.status !== 400 || reply.json?.code !== 'validation_failed') {
      wrong.push(`${label}, ${place}: ${reply.status} ${reply.text}`);
    }
  }
}

describe('rule-10 names refuse invisible characters', () => {
  it('the exported class covers everything ADR 0020 refuses', () => {
    const missed = everyCodePoint(
      (c) => ADR_REFUSED.test(c) && !new RegExp(`[${NAME_FORBIDDEN_CLASS}]`, 'u').test(c),
    );
    expect(missed.map(hex)).toEqual([]);
  });

  it('create-owner refuses every one of them, in both names', () => {
    const passed = everyCodePoint(
      (c) =>
        (NAME_FORBIDDEN_CHARACTERS.test(c) || ADR_REFUSED.test(c)) &&
        (fieldProblem.displayName(`Ab${c}cd`) === undefined ||
          fieldProblem.organizationName(`Ab${c}cd`) === undefined),
    );
    expect(passed.map(hex)).toEqual([]);
  }, 120_000);

  it('every name field answers 400 validation_failed for them, and stores nothing', async () => {
    const wrong: string[] = [];
    for (const code of samples()) {
      await expectRefusedEverywhere(hex(code), `Ab${String.fromCodePoint(code)}cd`, wrong);
    }
    expect(wrong).toEqual([]);
    const dirty = (await storedNames()).filter((n) => NAME_FORBIDDEN_CHARACTERS.test(n));
    expect(dirty).toEqual([]);
  }, 300_000);

  it.each(EMOJI)('refuses %s in every name field', async (_label, text) => {
    const wrong: string[] = [];
    await expectRefusedEverywhere('', `Kiko ${text}`, wrong);
    expect(wrong).toEqual([]);
  });

  it.each([
    ['a plain emoji', '\u{1f3ae} Kiko'],
    ['an emoji with a skin tone', 'Kiko \u{1f44d}\u{1f3fd}'],
    ['accented letters', 'Jos\u00e9 Pe\u00f1a'],
    ['a combining accent', 'Jose\u0301'],
    ['an apostrophe', "Maria D'Souza"],
  ])('still accepts %s in every name field', async (_label, text) => {
    const name = `${text} ${randomUUID().slice(0, 6)}`;
    for (const [place, reply] of await writeEverywhere(name)) {
      expect(reply.status, `${place} ${reply.text}`).toBeLessThan(300);
    }
  });

  it('leading, trailing and doubled white space stays refused', async () => {
    const wrong: string[] = [];
    for (const name of [' Lead', 'Trail ', 'Two  Spaces', 'No\u00a0 Break', '   ']) {
      await expectRefusedEverywhere(JSON.stringify(name), name, wrong);
    }
    expect(wrong).toEqual([]);
  });

  it('no odd name is ever a server error', async () => {
    const odd = [
      'a\ud800b',
      'a\udfffb',
      'a\ufffeb',
      'a\uffffb',
      'a\u{10ffff}b',
      'a\ue000b',
      '\u{1f600}'.repeat(100),
      '\u{1f600}'.repeat(101),
      '\u0301',
    ];
    const crashes: string[] = [];
    for (const name of odd) {
      for (const [place, reply] of await writeEverywhere(name)) {
        if (reply.status >= 500) {
          crashes.push(`${JSON.stringify(name).slice(0, 30)} ${place}: ${reply.status}`);
        }
      }
    }
    expect(crashes).toEqual([]);
  }, 120_000);

  it('a stored name with an added character can be read, and must be cleaned when changed', async () => {
    const operator = await world.harness.createOperator();
    await world.harness.query('UPDATE operators SET display_name = $2 WHERE id = $1', [
      operator.id,
      'Old\u2800Name',
    ]);
    expect((await get(world, `/operators/${operator.id}`, world.owner)).status).toBe(200);
    expect(await allPages(world, '/operators', world.owner, 100)).toBeDefined();
    const path = `/operators/${operator.id}`;
    const same = await send(world, 'PATCH', path, world.owner, {
      version: await versionOf(world, 'operators', operator.id),
      displayName: 'Old\u2800Name Two',
    });
    expect(same.status).toBe(400);
    const clean = await send(world, 'PATCH', path, world.owner, {
      version: await versionOf(world, 'operators', operator.id),
      displayName: 'Old Name',
    });
    expect(clean.status, clean.text).toBe(200);
  });

  /** MobileLoginRequest.deviceLabel of the contract, which ADR 0020 leaves unchanged. */
  const CONTRACT_REFUSES = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

  it('a device label with a control or bidi character is refused as the contract says', async () => {
    const operator = await world.harness.createOperator({
      assignments: [{ permissions: ['mobile.use'] }],
    });
    for (const code of [0x09, 0x0a, 0x1f, 0x7f, 0x85, 0x200f, 0x202e, 0x2066]) {
      const reply = await world.harness.request('POST', '/auth/mobile/login', {
        body: {
          username: operator.username,
          password: PASSWORD,
          deviceLabel: `My${String.fromCodePoint(code)}Phone`,
        },
      });
      expect([hex(code), reply.status]).toEqual([hex(code), 400]);
    }
  });

  it('a device label with any other forbidden character signs in, and is stored clean', async () => {
    const labels = [
      ...samples()
        .map((c) => String.fromCodePoint(c))
        .filter((c) => !CONTRACT_REFUSES.test(c))
        .map((c) => `My${c}Phone`),
      ...EMOJI.map(([, text]) => `Kiko ${text} phone`),
      '\u200d\u200d\u2800',
      '\ufe0f',
      `${'\u{1f468}\u200d'.repeat(30)}phone`,
      'two  spaces\u2800 ',
    ];
    const operator = await world.harness.createOperator({
      assignments: [{ permissions: ['mobile.use'] }],
    });
    const failed: string[] = [];
    for (const deviceLabel of labels) {
      const reply = await world.harness.request('POST', '/auth/mobile/login', {
        body: { username: operator.username, password: PASSWORD, deviceLabel },
      });
      if (reply.status !== 200) failed.push(`${JSON.stringify(deviceLabel)}: ${reply.status}`);
    }
    expect(failed).toEqual([]);
    const rows = await world.harness.query(
      'SELECT device_label FROM operator_sessions WHERE operator_id = $1',
      [operator.id],
    );
    expect(rows).toHaveLength(labels.length);
    const dirty = rows
      .map((r) => r.device_label as string | null)
      .filter((l) => l !== null && NAME_FORBIDDEN_CHARACTERS.test(l));
    expect(dirty).toEqual([]);
  }, 180_000);
});

// ============================================================================ expiry

describe('rule-10 mustChangeExpired is decided by the server, by the database clock', () => {
  const create = async () => {
    const body = newOperatorBody();
    const reply = await send(world, 'POST', '/operators', world.owner, body);
    expect(reply.status, reply.text).toBe(201);
    return { body, id: reply.json?.id as string, reply };
  };
  const shown = async (id: string) =>
    (await get(world, `/operators/${id}`, world.owner)).json as Item;
  const login = (username: string) =>
    world.harness.request('POST', '/auth/login', { body: { username, password: TEMPORARY } });

  it('turns true at the moment the server refuses the temporary password', async () => {
    // The application clock of the harness stands still: bring it up to the real time.
    world.harness.clock.set(new Date());
    const { id, body, reply } = await create();
    expect(reply.json?.mustChangeExpired).toBe(false);
    await world.harness.query(
      `UPDATE operators SET must_change_by = now() + interval '3 seconds' WHERE id = $1`,
      [id],
    );
    expect((await shown(id)).mustChangeExpired).toBe(false);
    expect((await login(body.username)).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 3_300));
    world.harness.clock.set(new Date());
    expect((await shown(id)).mustChangeExpired).toBe(true);
    expect((await login(body.username)).status).toBe(401);
  });

  it('true means login refuses, also when the application clock is behind the database', async () => {
    const { id, body } = await create();
    await world.harness.expireTemporaryPassword(id); // one minute before the database's now()
    const before = world.harness.clock.now();
    try {
      world.harness.clock.set(new Date(Date.now() - 2 * 60_000));
      expect((await shown(id)).mustChangeExpired).toBe(true);
      expect((await login(body.username)).status).toBe(401);
    } finally {
      world.harness.clock.set(before);
    }
  });

  it('does not depend on the clock of the application process', async () => {
    const { id } = await create();
    const before = world.harness.clock.now();
    try {
      // Within the access token's life backwards and forwards would end the owner's token, so
      // only the reading of this operator is compared, a few minutes each way.
      world.harness.clock.advance(5 * 60_000);
      expect((await shown(id)).mustChangeExpired).toBe(false);
      await world.harness.expireTemporaryPassword(id);
      world.harness.clock.advance(-10 * 60_000);
      expect((await shown(id)).mustChangeExpired).toBe(true);
    } finally {
      world.harness.clock.set(before);
    }
  });

  it('comes with mustChangeBy on every Operator answer, and never without it', async () => {
    const { id } = await create();
    await world.harness.expireTemporaryPassword(id);
    const inList = await allPages(world, '/operators', world.owner, 100);
    for (const item of inList) {
      expect('mustChangeExpired' in item).toBe('mustChangeBy' in item);
    }
    expect(inList.find((o) => o.id === id)?.mustChangeExpired).toBe(true);
    expect(inList.find((o) => o.id === world.owner.id)).not.toHaveProperty('mustChangeExpired');

    const step = async (method: string, path: string, body: Item) => {
      const reply = await send(world, method, path, world.owner, {
        version: await versionOf(world, 'operators', id),
        ...body,
      });
      expect(reply.status, `${path} ${reply.text}`).toBe(200);
      return reply.json as Item;
    };
    const renamed = await step('PATCH', `/operators/${id}`, { displayName: 'Still Expired' });
    expect(renamed.mustChangeExpired).toBe(true);
    const disabled = await step('POST', `/operators/${id}/disable`, { reason: 'test' });
    expect(disabled.mustChangeExpired).toBe(true);
    const enabled = await step('POST', `/operators/${id}/enable`, { reason: 'test' });
    expect(enabled.mustChangeExpired).toBe(true);
    const assigned = await step('PUT', `/operators/${id}/assignments`, { assignments: [] });
    expect(assigned.mustChangeExpired).toBe(true);
    const reset = await step('POST', `/operators/${id}/reset-password`, {
      temporaryPassword: TEMPORARY,
    });
    expect(reset.mustChangeExpired).toBe(false);
  });

  it('on a replayed answer it is true of the deadline that answer shows, as of now', async () => {
    const key = randomUUID();
    const body = newOperatorBody({ displayName: newName() });
    const first = await send(world, 'POST', '/operators', world.owner, body, key);
    expect(first.json?.mustChangeExpired).toBe(false);
    // Time passes: the stored deadline is now in the past (the row and the stored answer alike).
    await world.harness.expireTemporaryPassword(first.json?.id as string);
    const changed = await world.harness.query(
      `UPDATE idempotency_keys
          SET response_body = jsonb_set(response_body::jsonb, '{mustChangeBy}', '"2001-01-01T00:00:00Z"')
        WHERE key = $1 RETURNING key`,
      [key],
    );
    expect(changed).toHaveLength(1);
    const again = await send(world, 'POST', '/operators', world.owner, body, key);
    expect([again.status, again.json?.mustChangeBy]).toEqual([201, '2001-01-01T00:00:00Z']);
    expect(again.json?.mustChangeExpired).toBe(true);
  });
});

// ============================================================================ full queue

describe('rule-10 a full password hashing queue answers 429 and changes nothing', () => {
  let small: World;

  beforeAll(async () => {
    // One hash at a time, nobody waits, and each hash is slow enough for requests to meet.
    small = await createWorld({
      authEnv: {
        AUTH_HASH_CONCURRENCY: '1',
        AUTH_HASH_QUEUE_MAX: '0',
        AUTH_ARGON2_TIME_COST: '10',
        AUTH_ARGON2_MEMORY_KIB: '131072',
      },
    });
  }, 120_000);

  afterAll(async () => {
    await small?.harness.close();
  });

  const rows = () =>
    small.harness.query(
      'SELECT id, username, password_hash, must_change_by, version FROM operators ORDER BY id',
    );
  const audits = async () =>
    (await small.harness.query(`SELECT id FROM audit_log WHERE action LIKE 'operator.%'`)).length;

  it.each(['POST /operators', 'POST /operators/{id}/reset-password'])(
    '%s',
    async (route) => {
      const calls = await Promise.all(
        Array.from({ length: 6 }, async () => {
          if (route === 'POST /operators') {
            return { path: '/operators', body: newOperatorBody(), key: randomUUID(), ok: 201 };
          }
          const target = await small.harness.createOperator();
          return {
            path: `/operators/${target.id}/reset-password`,
            body: { version: 1, temporaryPassword: TEMPORARY },
            key: randomUUID(),
            ok: 200,
          };
        }),
      );
      const operatorsBefore = await rows();
      const auditsBefore = await audits();
      const replies = await Promise.all(
        calls.map((c) => send(small, 'POST', c.path, small.owner, c.body, c.key)),
      );
      const full = calls.filter((_, i) => replies[i]?.status === 429);
      const done = calls.length - full.length;
      expect(full.length, 'some requests found the queue full').toBeGreaterThan(0);
      for (const [i, reply] of replies.entries()) {
        if (reply.status !== 429) expect(reply.status, reply.text).toBe(calls[i]?.ok);
        else {
          expect(reply.json?.code).toBe('rate_limited');
          expect(Number(reply.headers.get('retry-after'))).toBeGreaterThan(0);
        }
      }
      // Only the requests that succeeded left a trace.
      const after = await rows();
      const changed = after.filter(
        (row) => !operatorsBefore.some((b) => JSON.stringify(b) === JSON.stringify(row)),
      );
      expect(changed).toHaveLength(done);
      expect((await audits()) - auditsBefore).toBe(done);
      // The same key works afterwards, one at a time.
      for (const c of full) {
        const retry = await send(small, 'POST', c.path, small.owner, c.body, c.key);
        expect(retry.status, retry.text).toBe(c.ok);
      }
    },
    180_000,
  );
});
