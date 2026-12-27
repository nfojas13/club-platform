/**
 * P1-37 acceptance tests for the three web items, written from docs/architecture/07-phase-1-tasks.md:
 *
 * - outside sign-in, a 429 is not worded as too many failed attempts;
 * - code shared by the operator and permission set screens is not in the operators folder;
 * - the web app keeps no copy of operator error messages that have shared strings.
 *
 * The real App, AuthStore and api-client run; only the network is a fake server.
 */
/// <reference types="node" />
import type { FetchLike } from '@club/api-client';
import { PERMISSION_KEYS, resources, type Language } from '@club/ui-shared';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createMemoryRouter } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from '../src/app/App';
import { routes } from '../src/app/routes';
import { createWebClient } from '../src/auth/client';
import { AuthStore } from '../src/auth/store';

// ---------------------------------------------------------------- fake server

interface Answer {
  status: number;
  /** A string is sent as it is, like a proxy's error page. */
  body?: unknown;
  headers?: Record<string, string>;
}

const limited = (wait?: string): Answer => ({
  status: 429,
  body: { type: 'about:blank', title: 'rate_limited', status: 429, code: 'rate_limited' },
  ...(wait === undefined ? {} : { headers: { 'Retry-After': wait } }),
});
const conflict = (code: string, wait?: string): Answer => ({
  status: 409,
  body: { type: 'about:blank', title: code, status: 409, code },
  ...(wait === undefined ? {} : { headers: { 'Retry-After': wait } }),
});

interface Options {
  signedIn?: boolean;
  mustChange?: boolean;
  benDisabled?: boolean;
  /** Lists answer one item and point at a second page. */
  paged?: boolean;
}

function fakeServer({
  signedIn = true,
  mustChange = false,
  benDisabled = false,
  paged = false,
}: Options = {}) {
  const permissions = PERMISSION_KEYS.map((permission) => ({ permission, allBranches: true }));
  const branches = [{ id: 'mnl', code: 'MNL', name: 'Manila', status: 'active', version: 1 }];
  const me = {
    id: 'ana',
    username: 'ana',
    displayName: 'Ana',
    mustChangePassword: mustChange,
    sessionId: 's',
    organization: {
      name: 'Club',
      currency: 'PHP',
      timeZone: 'Asia/Manila',
      defaultLocale: 'en-PH',
    },
    branches,
    permissions,
  };
  const ben = {
    id: 'ben',
    username: 'ben',
    displayName: 'Ben',
    status: benDisabled ? 'disabled' : 'active',
    mustChangePassword: false,
    assignments: [{ id: 'a1', permissionSetId: 'cashier', branchId: 'mnl' }],
    version: 1,
  };
  const sets = [
    { id: 'cashier', name: 'Cashier', permissions: ['branches.view'], version: 1 },
    { id: 'spare', name: 'Spare', permissions: ['hosts.view'], version: 1 },
  ];
  const session = (id: string) => ({
    id,
    app: 'manager_web',
    deviceLabel: `Device ${id}`,
    createdAt: '2026-12-01T00:00:00Z',
    expiresAt: '2026-12-08T00:00:00Z',
    absoluteExpiresAt: '2026-12-31T00:00:00Z',
    current: id === 's',
  });

  const rules = new Map<string, Answer>();
  const calls: string[] = [];
  const ok = (body: unknown): Answer => ({ status: 200, body });
  const list = (items: unknown[]) =>
    ok({ items, page: paged ? { nextCursor: 'next' } : ({} as object) });
  // Lists read in full must end, or the screen would ask for pages for ever.
  const whole = (items: unknown[]) => ok({ items, page: {} });

  function handle(line: string): Answer {
    switch (line) {
      case 'POST /auth/refresh':
        return signedIn
          ? ok({
              accessToken: `h.${btoa(JSON.stringify({ sid: 's' }))}.s`,
              accessTokenExpiresAt: '2030-01-01T00:00:00Z',
            })
          : {
              status: 401,
              body: { status: 401, code: 'refresh_token_invalid', title: 'x' },
            };
      case 'GET /auth/me':
        return ok(me);
      case 'GET /auth/sessions':
        return list([session('s'), session('other')]);
      case 'GET /operators':
        return paged ? list([ben]) : whole([ben]);
      case 'GET /operators/ben':
        return ok(ben);
      case 'GET /permission-sets':
        return whole(sets);
      case 'GET /permission-sets/spare':
        return ok(sets.find((set) => set.id === 'spare'));
      case 'GET /permission-sets/spare/operators':
        return whole([]);
      case 'GET /time-zones':
        return ok({ timeZones: ['Asia/Manila', 'UTC'] });
      case 'GET /permissions':
        return whole(PERMISSION_KEYS.map((key) => ({ key, area: key.split('.')[0] })));
      case 'GET /branches':
        return whole(branches);
      case 'GET /organization':
        return ok({
          id: 'org',
          name: 'Club',
          currency: 'PHP',
          timeZone: 'Asia/Manila',
          defaultLocale: 'en-PH',
          version: 1,
        });
      default:
        return { status: 404, body: { status: 404, code: 'not_found', title: 'x' } };
    }
  }

  const fetch: FetchLike = (url, init) => {
    const line = `${init.method} ${url.replace('/api/v1', '').split('?')[0]}`;
    calls.push(line);
    const answer = rules.get(line) ?? handle(line);
    return Promise.resolve({
      status: answer.status,
      headers: { get: (name: string) => answer.headers?.[name] ?? null },
      text: () =>
        Promise.resolve(
          answer.body === undefined
            ? ''
            : typeof answer.body === 'string'
              ? answer.body
              : JSON.stringify(answer.body),
        ),
    });
  };
  return { fetch, rules, calls };
}

// ---------------------------------------------------------------- harness

type Server = ReturnType<typeof fakeServer>;
type User = ReturnType<typeof userEvent.setup>;

function open(server: Server, path_: string, language: Language) {
  localStorage.setItem('club.language', language);
  const auth = new AuthStore(
    createWebClient({ fetch: server.fetch, auth: { platform: 'web', lock: (work) => work() } }),
  );
  void auth.start();
  const router = createMemoryRouter(routes, { initialEntries: [path_] });
  render(<App router={router} auth={auth} />);
  return userEvent.setup();
}

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const LANGUAGES = ['en', 'fil'] as const;
const FAILED_ATTEMPTS = /failed attempts|maling subok/i;
const page = () => document.body.textContent ?? '';
const shows = (value: string) => waitFor(() => expect(page()).toContain(value), { timeout: 4000 });

const fill = (text: string, values: Record<string, string | number>) =>
  text.replace(/\{\{(\w+)\}\}/g, (_, key: string) => String(values[key]));

/** What a 429 reads as outside sign-in: without a wait time, and with the one the server gave. */
function generic(language: Language, wait?: string): string {
  const { errors } = resources[language];
  if (wait === undefined) return errors.problem.rate_limited;
  const total = Number(wait);
  const values = { minutes: Math.floor(total / 60), seconds: total % 60 };
  return fill(values.minutes > 0 ? errors.rateLimitedMinutes : errors.rateLimitedSeconds, values);
}

const click = async (user: User, name: string) =>
  user.click(await screen.findByRole('button', { name }));
const clickInDialog = async (user: User, name: string) =>
  user.click(within(await screen.findByRole('dialog')).getByRole('button', { name }));
const type = async (user: User, label: string, value: string) => {
  const field = await screen.findByLabelText(label, { selector: 'input' });
  await user.clear(field);
  await user.type(field, value);
};

// ---------------------------------------------------------------- the strings themselves

describe.each(LANGUAGES)('rate limit wording in %s', (language) => {
  const { errors } = resources[language];

  it('the shared 429 strings do not speak of failed attempts', () => {
    for (const text of [
      errors.problem.rate_limited,
      errors.rateLimitedMinutes,
      errors.rateLimitedSeconds,
    ]) {
      expect(text).not.toMatch(FAILED_ATTEMPTS);
    }
    expect(errors.rateLimitedMinutes).toContain('{{minutes}}');
    expect(errors.rateLimitedMinutes).toContain('{{seconds}}');
    expect(errors.rateLimitedSeconds).toContain('{{seconds}}');
  });
});

it('the Filipino 429 strings are translated, not copied from English', () => {
  for (const key of ['rateLimitedMinutes', 'rateLimitedSeconds'] as const) {
    expect(resources.fil.errors[key]).not.toBe(resources.en.errors[key]);
  }
});

// ---------------------------------------------------------------- sign-in keeps its wording

describe.each(LANGUAGES)('sign-in in %s keeps its wording', (language) => {
  const { auth } = resources[language];

  it.each([
    [undefined, auth.lockedOut],
    ['45', fill(auth.lockedOutSeconds, { seconds: 45 })],
    ['90', fill(auth.lockedOutMinutes, { minutes: 1, seconds: 30 })],
  ])('a 429 with Retry-After %s speaks of failed attempts', async (wait, expected) => {
    expect(expected).toMatch(FAILED_ATTEMPTS);
    const server = fakeServer({ signedIn: false });
    server.rules.set('POST /auth/login', limited(wait));
    const user = open(server, '/', language);
    await type(user, auth.username, 'ana');
    await type(user, auth.password, 'whatever-password');
    await click(user, auth.signIn);
    await shows(expected);
  });
});

// ---------------------------------------------------------------- commands

interface Command {
  name: string;
  path: string;
  /** The request that is rate limited. */
  line: string;
  options?: Options;
  act: (user: User, language: Language) => Promise<void>;
}

const changePassword: Command['act'] = async (user, language) => {
  const { auth } = resources[language];
  await type(user, auth.currentPassword, 'old-password-123');
  await type(user, auth.newPassword, 'a-new-password-456');
  await type(user, auth.confirmNewPassword, 'a-new-password-456');
  await click(user, auth.changePassword);
};

const COMMANDS: Command[] = [
  {
    name: 'changing the password',
    path: '/account',
    line: 'POST /auth/change-password',
    act: changePassword,
  },
  {
    name: 'the forced password change',
    path: '/',
    line: 'POST /auth/change-password',
    options: { mustChange: true },
    act: changePassword,
  },
  {
    name: 'adding an operator',
    path: '/operators/new',
    line: 'POST /operators',
    act: async (user, language) => {
      const { operators } = resources[language];
      await type(user, operators.displayName, 'Cora');
      await type(user, operators.username, 'cora');
      await type(user, operators.temporaryPassword, 'a-temporary-password-1');
      await click(user, resources[language].common.create);
    },
  },
  {
    name: 'renaming an operator',
    path: '/operators/ben',
    line: 'PATCH /operators/ben',
    act: async (user, language) => {
      const { operators } = resources[language];
      await type(user, operators.displayName, 'Benny');
      await click(user, operators.saveName);
    },
  },
  {
    name: 'saving operator access',
    path: '/operators/ben',
    line: 'PUT /operators/ben/assignments',
    act: async (user, language) => {
      const { operators, common } = resources[language];
      await user.selectOptions(await screen.findByLabelText(operators.permissionSet), 'spare');
      await user.selectOptions(
        within(screen.getByRole('main')).getByLabelText(operators.branch, { selector: 'select' }),
        'mnl',
      );
      await click(user, operators.addAssignment);
      await click(user, operators.saveAccess);
      await clickInDialog(user, common.confirm);
    },
  },
  {
    name: 'disabling an operator',
    path: '/operators/ben',
    line: 'POST /operators/ben/disable',
    act: async (user, language) => {
      const { operators, common } = resources[language];
      await click(user, operators.disable);
      await type(user, common.reason, 'left the club');
      await clickInDialog(user, operators.disable);
    },
  },
  {
    name: 'resetting a password',
    path: '/operators/ben',
    line: 'POST /operators/ben/reset-password',
    act: async (user, language) => {
      const { operators } = resources[language];
      await click(user, operators.resetPassword);
      await type(user, operators.temporaryPassword, 'a-temporary-password-1');
      await clickInDialog(user, operators.resetPassword);
    },
  },
  {
    name: 'signing out an operator’s devices',
    path: '/operators/ben',
    line: 'DELETE /operators/ben/sessions',
    act: async (user, language) => {
      const { operators } = resources[language];
      await click(user, operators.signOutDevices);
      await clickInDialog(user, operators.signOutDevices);
    },
  },
  {
    name: 'adding a branch',
    path: '/branches/new',
    line: 'POST /branches',
    act: async (user, language) => {
      const { organization, common } = resources[language];
      await type(user, organization.branchCode, 'DVO');
      await type(user, common.name, 'Davao');
      await click(user, common.create);
    },
  },
  {
    name: 'renaming a branch',
    path: '/branches/mnl',
    line: 'PATCH /branches/mnl',
    act: async (user, language) => {
      const { organization, common } = resources[language];
      await type(user, common.name, 'Manila North');
      await click(user, organization.saveName);
    },
  },
  {
    name: 'archiving a branch',
    path: '/branches/mnl',
    line: 'POST /branches/mnl/archive',
    act: async (user, language) => {
      const { organization } = resources[language];
      await click(user, organization.archive);
      await clickInDialog(user, organization.archive);
    },
  },
  {
    name: 'saving the organization',
    path: '/organization',
    line: 'PATCH /organization',
    act: async (user, language) => {
      const { organization, common } = resources[language];
      await type(user, common.name, 'New Club');
      await click(user, organization.saveChanges);
    },
  },
  {
    name: 'adding a permission set',
    path: '/permission-sets/new',
    line: 'POST /permission-sets',
    act: async (user, language) => {
      const { permissionSets } = resources[language];
      await type(user, permissionSets.name, 'Night shift');
      await click(user, resources[language].common.create);
    },
  },
  {
    name: 'saving a permission set',
    path: '/permission-sets/spare',
    line: 'PATCH /permission-sets/spare',
    act: async (user, language) => {
      const { permissionSets, common } = resources[language];
      await type(user, permissionSets.name, 'Spare two');
      await click(user, permissionSets.save);
      const confirm = within(await screen.findByRole('dialog')).getByRole('button', {
        name: common.confirm,
      });
      await waitFor(() => expect(confirm.getAttribute('aria-disabled')).not.toBe('true'));
      await user.click(confirm);
    },
  },
  {
    name: 'deleting a permission set',
    path: '/permission-sets/spare',
    line: 'DELETE /permission-sets/spare',
    act: async (user, language) => {
      const { common } = resources[language];
      await click(user, common.delete);
      await clickInDialog(user, common.delete);
    },
  },
];

describe.each(LANGUAGES)('a 429 on a change, in %s', (language) => {
  describe.each(COMMANDS)('$name', ({ path: at, line, options, act }) => {
    it.each([undefined, '45', '120'])(
      'with Retry-After %s is not worded as failed attempts',
      async (wait) => {
        const server = fakeServer(options);
        server.rules.set(line, limited(wait));
        const user = open(server, at, language);
        await act(user, language);
        await shows(generic(language, wait));
        expect(server.calls).toContain(line);
        expect(page()).not.toMatch(FAILED_ATTEMPTS);
      },
    );
  });

  it('ending one of my sessions does not speak of failed attempts', async () => {
    const { auth } = resources[language];
    const server = fakeServer();
    server.rules.set('DELETE /auth/sessions/other', limited('45'));
    const user = open(server, '/account', language);
    await user.click(await screen.findByRole('button', { name: new RegExp(`Device other`) }));
    await shows(auth.sessionEndFailed);
    expect(page()).not.toMatch(FAILED_ATTEMPTS);
  });

  it('signing out does not speak of failed attempts', async () => {
    const { auth } = resources[language];
    const server = fakeServer();
    server.rules.set('POST /auth/logout', limited('45'));
    const user = open(server, '/', language);
    await user.click((await screen.findAllByRole('button', { name: auth.signOut }))[0]!);
    await waitFor(() => expect(server.calls).toContain('POST /auth/logout'));
    await waitFor(() => expect(screen.queryByRole('button', { name: auth.signingOut })).toBeNull());
    expect(page()).not.toMatch(FAILED_ATTEMPTS);
  });
});

// ---------------------------------------------------------------- failed list and page loads

const LOADS: [name: string, path: string, line: string][] = [
  ['the profile at start', '/', 'GET /auth/me'],
  ['my sessions', '/account', 'GET /auth/sessions'],
  ['the operator list', '/operators', 'GET /operators'],
  ['one operator', '/operators/ben', 'GET /operators/ben'],
  ['the sets on the access editor', '/operators/ben', 'GET /permission-sets'],
  ['the branches on the access editor', '/operators/ben', 'GET /branches'],
  ['the permission set list', '/permission-sets', 'GET /permission-sets'],
  ['one permission set', '/permission-sets/spare', 'GET /permission-sets/spare'],
  ['the permission catalogue of a set', '/permission-sets/spare', 'GET /permissions'],
  ['who uses one set', '/permission-sets/spare', 'GET /permission-sets/spare/operators'],
  ['the time zones', '/organization', 'GET /time-zones'],
  ['the permission catalogue of a new set', '/permission-sets/new', 'GET /permissions'],
  ['the branch list', '/branches', 'GET /branches'],
  ['one branch', '/branches/mnl', 'GET /branches'],
  ['the organization', '/organization', 'GET /organization'],
];

describe.each(LANGUAGES)('a 429 on a page load, in %s', (language) => {
  describe.each(LOADS)('%s', (_name, at, line) => {
    it.each([undefined, '45', '120'])(
      'with Retry-After %s is not worded as failed attempts',
      async (wait) => {
        const server = fakeServer();
        server.rules.set(line, limited(wait));
        open(server, at, language);
        const { errors } = resources[language];
        // The acceptance item does not require a load to repeat the wait time.
        await waitFor(
          () =>
            expect(
              [errors.problem.rate_limited, generic(language, wait)].some((text) =>
                page().includes(text),
              ),
            ).toBe(true),
          { timeout: 4000 },
        );
        expect(page()).not.toMatch(FAILED_ATTEMPTS);
      },
    );
  });

  it.each([
    ['operators', '/operators', 'GET /operators'],
    ['my sessions', '/account', 'GET /auth/sessions'],
  ])('a further page of %s is not worded as failed attempts', async (_name, at, line) => {
    const { common, errors } = resources[language];
    const server = fakeServer({ paged: true });
    const user = open(server, at, language);
    const more = await screen.findByRole('button', { name: common.loadMore });
    server.rules.set(line, limited('45'));
    await user.click(more);
    await waitFor(() =>
      expect(
        [errors.problem.rate_limited, generic(language, '45')].some((text) =>
          page().includes(text),
        ),
      ).toBe(true),
    );
    expect(page()).not.toMatch(FAILED_ATTEMPTS);
  });

  it('a refused token refresh at start is not worded as failed attempts', async () => {
    const server = fakeServer();
    server.rules.set('POST /auth/refresh', limited('3600'));
    open(server, '/operators', language);
    await shows(resources[language].errors.problem.rate_limited);
    expect(page()).not.toMatch(FAILED_ATTEMPTS);
  });

  it('a proxy’s own 429 page, on a change, is not worded as failed attempts', async () => {
    const server = fakeServer();
    server.rules.set('PATCH /organization', { status: 429, body: '<html>429</html>' });
    const user = open(server, '/organization', language);
    await type(user, resources[language].common.name, 'New Club');
    await click(user, resources[language].organization.saveChanges);
    await shows(generic(language));
    expect(page()).not.toMatch(FAILED_ATTEMPTS);
  });
});

// ---------------------------------------------------------------- shared error strings

const disable: Command['act'] = async (user, language) => {
  const { operators, common } = resources[language];
  await click(user, operators.disable);
  await type(user, common.reason, 'left the club');
  await clickInDialog(user, operators.disable);
};
const enable: Command['act'] = async (user, language) => {
  const { operators, common } = resources[language];
  await click(user, operators.enable);
  await type(user, common.reason, 'back again');
  await clickInDialog(user, operators.enable);
};
const archive = COMMANDS.find((command) => command.name === 'archiving a branch')!.act;

describe.each(LANGUAGES)('codes that have a shared string, in %s', (language) => {
  it.each([
    ['operator_already_disabled', '/operators/ben', 'POST /operators/ben/disable', disable, {}],
    [
      'operator_not_disabled',
      '/operators/ben',
      'POST /operators/ben/enable',
      enable,
      { benDisabled: true },
    ],
    ['operation_in_progress', '/operators/ben', 'POST /operators/ben/disable', disable, {}],
    [
      'idempotency_request_in_progress',
      '/operators/ben',
      'POST /operators/ben/disable',
      disable,
      {},
    ],
    ['branch_already_archived', '/branches/mnl', 'POST /branches/mnl/archive', archive, {}],
  ] as const)('%s is explained with it', async (code, at, line, act, options) => {
    const server = fakeServer(options);
    // Longer than api-client waits, so a retried code is reported at once.
    server.rules.set(line, conflict(code, '3600'));
    const user = open(server, at, language);
    await act(user, language);
    await shows(resources[language].errors.problem[code]);
  });
});

describe.each(LANGUAGES)('no second copy of a shared message, in %s', (language) => {
  it('no screen namespace repeats a shared problem string', () => {
    const shared = new Set<string>(Object.values(resources[language].errors.problem));
    const { operators, organization, permissionSets } = resources[language];
    const copies = Object.entries({ operators, organization, permissionSets }).flatMap(
      ([namespace, strings]) =>
        Object.entries(strings)
          .filter(([, value]) => typeof value === 'string' && shared.has(value))
          .map(([key]) => `${namespace}:${key}`),
    );
    expect(copies).toEqual([]);
  });

  it('the replaced operator and branch strings are gone', () => {
    const { operators, organization } = resources[language];
    for (const key of ['tooMany', 'tooManySeconds', 'alreadyDisabled', 'notDisabled', 'busy']) {
      expect(Object.keys(operators)).not.toContain(key);
    }
    expect(Object.keys(organization)).not.toContain('alreadyArchived');
  });
});

// ---------------------------------------------------------------- where shared code lives

const SRC = path.resolve(import.meta.dirname, '../src');
const sources = (folder: string) =>
  readdirSync(path.join(SRC, folder), { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
    .map((file) => path.join(folder, file).replaceAll('\\', '/'));
const imported = (file: string) =>
  [...readFileSync(path.join(SRC, file), 'utf8').matchAll(/from\s+'(\.[^']+)'/g)].map((match) =>
    path.posix.join(path.posix.dirname(file), match[1]!),
  );

describe('code shared between screens', () => {
  it('nothing outside the operators folder imports from it, except the route table', () => {
    const offenders = sources('.')
      .filter((file) => !file.startsWith('operators/') && file !== 'app/routes.tsx')
      .flatMap((file) =>
        imported(file)
          .filter((target) => target.startsWith('operators/'))
          .map((target) => `${file} -> ${target}`),
      );
    expect(offenders).toEqual([]);
  });

  it('the permission set screens and the operator screens both take it from elsewhere', () => {
    const shared = (folder: string) => new Set(sources(folder).flatMap(imported));
    const sets = shared('permissionSets');
    const common = [...shared('operators')].filter(
      (target) => sets.has(target) && target.startsWith('shared/'),
    );
    expect(common.sort()).toEqual(['shared/data', 'shared/parts']);
  });

  it('the shared folder does not depend on any screen folder', () => {
    expect(existsSync(path.join(SRC, 'shared'))).toBe(true);
    const offenders = sources('shared')
      .flatMap(imported)
      .filter((target) => /^(operators|permissionSets|organization)\//.test(target));
    expect(offenders).toEqual([]);
  });
});
