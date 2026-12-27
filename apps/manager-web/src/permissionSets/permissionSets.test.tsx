// The permission set screens against a stand-in server, through the real api-client.
import type { FetchLike } from '@club/api-client';
import { PERMISSION_KEYS, resources, type components } from '@club/ui-shared';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { createMemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { App } from '../app/App';
import { routes } from '../app/routes';
import { createWebClient } from '../auth/client';
import { AuthStore } from '../auth/store';

type PermissionSet = components['schemas']['PermissionSet'];
type Grant = components['schemas']['PermissionGrant'];

const { permissionSets: en, common, errors } = resources.en;
const { hosts, customers, operators: operatorText } = en.permission;

const everywhere = (keys: readonly string[]): Grant[] =>
  keys.map((permission) => ({ permission, allBranches: true }));
const everything = everywhere(PERMISSION_KEYS);

interface Call {
  key: string;
  url: string;
  body?: Record<string, unknown>;
  headers: Record<string, string>;
}
type Answer = { status: number; body?: unknown } | 'offline';

const problem = (status: number, code: string): Answer => ({
  status,
  body: { type: 'about:blank', title: code, status, code },
});

function fakeServer(permissions: Grant[] = everything) {
  const me = {
    id: 'ana',
    username: 'ana',
    displayName: 'Ana',
    mustChangePassword: false,
    sessionId: 's',
    organization: {
      name: 'Club',
      currency: 'PHP',
      timeZone: 'Asia/Manila',
      defaultLocale: 'en-PH',
    },
    branches: [],
    permissions,
  };
  const person = (id: string, name: string, assignments: object[]) => ({
    id,
    username: id,
    displayName: name,
    status: 'active',
    mustChangePassword: false,
    assignments,
    version: 1,
  });
  const server = {
    sets: [
      { id: 'owner', name: 'Owner', systemKey: 'owner', permissions: [...PERMISSION_KEYS] },
      { id: 'cashier', name: 'Cashier', permissions: ['hosts.view', 'customers.view'] },
      { id: 'spare', name: 'Spare', permissions: ['hosts.view'] },
    ].map((set): PermissionSet => ({ ...set, version: 1 })),
    operators: [
      person('ben', 'Ben', [{ id: 'a1', permissionSetId: 'cashier', branchId: 'mnl' }]),
      person('cora', 'Cora', [{ id: 'a2', permissionSetId: 'cashier' }]),
    ],
    calls: [] as Call[],
    answers: new Map<string, Answer[]>(),
    sent: (key: string) => server.calls.filter((call) => call.key === key),
  };
  const page = (items: unknown[]) => ({ status: 200, body: { items, page: {} } });
  const usersOf = (setId: string) =>
    server.operators.flatMap((operator) => {
      const rows = (
        operator.assignments as { permissionSetId: string; branchId?: string }[]
      ).filter((row) => row.permissionSetId === setId);
      if (rows.length === 0) return [];
      const { id: operatorId, username, displayName, status } = operator;
      return [
        {
          operatorId,
          username,
          displayName,
          status,
          allBranches: rows.some((row) => row.branchId === undefined),
          branchIds: rows.flatMap((row) => row.branchId ?? []),
        },
      ];
    });

  function handle({ key, body }: Call): Answer {
    const queued = server.answers.get(key)?.shift();
    if (queued) return queued;
    if (key === 'POST /auth/refresh') {
      const token = `h.${btoa(JSON.stringify({ sid: 's' }))}.s`;
      return {
        status: 200,
        body: { accessToken: token, accessTokenExpiresAt: '2030-01-01T00:00:00Z' },
      };
    }
    if (key === 'GET /auth/me') return { status: 200, body: me };
    if (key === 'GET /permission-sets') {
      return page(server.sets.map((set) => ({ operatorCount: usersOf(set.id).length, ...set })));
    }
    if (key === 'GET /operators') return page(server.operators);
    const [, , one, users] = key.split('/');
    if (key.startsWith('GET /permission-sets/')) {
      const found = server.sets.find((other) => other.id === one);
      if (!found) return problem(404, 'not_found');
      return users ? page(usersOf(found.id)) : { status: 200, body: found };
    }
    if (key === 'GET /branches') {
      return page([{ id: 'mnl', code: 'MNL', name: 'Manila', status: 'active', version: 1 }]);
    }
    if (key === 'GET /permissions') {
      return page(PERMISSION_KEYS.map((k) => ({ key: k, area: k.split('.')[0] })));
    }
    if (key === 'POST /permission-sets') {
      const created = { id: 'made', version: 1, ...body } as PermissionSet;
      server.sets.push(created);
      return { status: 201, body: created };
    }
    const id = key.split('/')[2];
    const set = server.sets.find((other) => other.id === id);
    if (set && key.startsWith('PATCH ')) {
      Object.assign(set, body, { version: set.version + 1 });
      return { status: 200, body: set };
    }
    if (set && key.startsWith('DELETE ')) {
      server.sets = server.sets.filter((other) => other !== set);
      return { status: 204 };
    }
    return problem(404, 'not_found');
  }

  const fetch: FetchLike = (url, init) => {
    const call: Call = {
      key: `${init.method} ${url.replace('/api/v1', '').split('?')[0]}`,
      url,
      headers: init.headers,
      ...(init.body === undefined ? {} : { body: JSON.parse(init.body) as Call['body'] }),
    };
    server.calls.push(call);
    const answer = handle(call);
    if (answer === 'offline') return Promise.reject(new TypeError('offline'));
    return Promise.resolve({
      status: answer.status,
      headers: { get: () => null },
      text: () => Promise.resolve(answer.body === undefined ? '' : JSON.stringify(answer.body)),
    });
  };
  return Object.assign(server, { fetch });
}

function open(server: ReturnType<typeof fakeServer>, path: string) {
  const client = createWebClient({
    fetch: server.fetch,
    auth: { platform: 'web', lock: (work) => work() },
  });
  const store = new AuthStore(client);
  void store.start();
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(<App router={router} auth={store} />);
  return { router, user: userEvent.setup() };
}

const button = (name: string) => screen.findByRole('button', { name });
const box = (name: string) => screen.findByRole('checkbox', { name });
const nameInput = () => screen.findByLabelText(en.name, { selector: 'input' });
const filled = (template: string, value: string | number) =>
  template.replace(/\{\{\w+\}\}/, String(value));

async function violations() {
  const result = await axe.run(document, { rules: { 'color-contrast': { enabled: false } } });
  return result.violations.map((v) => `${v.id}: ${v.nodes.map((node) => node.html).join(' | ')}`);
}

describe('list and read-only sets', () => {
  it('shows how many operators use each set', async () => {
    open(fakeServer(), '/permission-sets');
    const cashier = await screen.findByRole('link', { name: /Cashier/ });
    await waitFor(() => expect(cashier.textContent).toContain(filled(en.usedByCount, 2)));
    expect(screen.getByRole('link', { name: /Spare/ }).textContent).toContain(en.unused);
    expect(await violations()).toEqual([]);
  });

  it('shows no count, not even "unused", where the server gives none', async () => {
    const server = fakeServer();
    server.answers.set('GET /permission-sets', [
      { status: 200, body: { items: server.sets, page: {} } },
    ]);
    open(server, '/permission-sets');
    const cashier = await screen.findByRole('link', { name: /Cashier/ });
    expect(cashier.textContent).not.toContain(filled(en.usedByCount, ''));
    expect(screen.queryByText(en.unused)).toBeNull();
    expect(server.sent('GET /operators')).toEqual([]);
  });

  it('shows the Owner set read-only', async () => {
    open(fakeServer(), '/permission-sets/owner');
    expect(await screen.findByText(new RegExp(en.readOnly))).toBeTruthy();
    expect(await screen.findByText(hosts.view)).toBeTruthy();
    expect(screen.queryAllByRole('checkbox')).toEqual([]);
    expect(screen.queryByLabelText(en.name)).toBeNull();
    expect(screen.queryByRole('button', { name: common.delete })).toBeNull();
    expect(screen.getByRole('link', { name: en.duplicate })).toBeTruthy();
  });

  it('lists who uses a set, with their branches, and does not delete it', async () => {
    const server = fakeServer();
    const { user } = open(server, '/permission-sets/cashier');
    expect((await screen.findByRole('link', { name: /Ben/ })).textContent).toContain('Manila');
    expect(screen.getByRole('link', { name: /Cora/ }).textContent).toContain(en.allBranches);
    const remove = await button(common.delete);
    expect(remove.getAttribute('aria-disabled')).toBe('true');
    await user.click(remove);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText(en.inUse)).toBeTruthy();
    expect(await violations()).toEqual([]);
  });

  it('offers no change without permission_sets.manage', async () => {
    open(fakeServer(everywhere(['operators.view'])), '/permission-sets/cashier');
    expect(await screen.findByText(en.viewOnly)).toBeTruthy();
    expect(screen.queryByRole('link', { name: en.duplicate })).toBeNull();
    expect(screen.queryByRole('button', { name: common.delete })).toBeNull();
    expect(screen.queryAllByRole('checkbox')).toEqual([]);
  });

  it('asks for nothing without operators.view', async () => {
    const server = fakeServer([]);
    open(server, '/permission-sets/cashier');
    expect(await screen.findByText(common.noPermission)).toBeTruthy();
    expect(server.sent('GET /permission-sets')).toEqual([]);
  });
});

describe('editing', () => {
  it('confirms what changes and how many are affected', async () => {
    const server = fakeServer();
    const { user } = open(server, '/permission-sets/cashier');
    await user.click(await box(hosts.control));
    await user.click(await box(customers.view));
    await user.click(await button(en.save));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText(filled(en.affected, 2));
    expect(dialog.textContent).toContain(hosts.control);
    expect(dialog.textContent).toContain(customers.view);
    expect(server.sent('PATCH /permission-sets/cashier')).toEqual([]);
    await user.click(within(dialog).getByRole('button', { name: common.confirm }));
    expect(await screen.findByText(en.saved)).toBeTruthy();
    expect(server.sent('PATCH /permission-sets/cashier')[0]?.body).toEqual({
      version: 1,
      permissions: ['hosts.view', 'hosts.control'],
    });
  });

  it('has nothing to save once a change is taken back', async () => {
    const { user } = open(fakeServer(), '/permission-sets/cashier');
    await user.click(await box(hosts.control));
    await user.click(await box(hosts.control));
    expect((await button(en.save)).getAttribute('aria-disabled')).toBe('true');
    expect(screen.queryByText(en.yourChanges)).toBeNull();
  });

  it('applies the edits to the latest set after a 409', async () => {
    const server = fakeServer();
    server.answers.set('PATCH /permission-sets/cashier', [problem(409, 'stale_version')]);
    const { user } = open(server, '/permission-sets/cashier');
    await user.click(await box(hosts.control));
    await user.click(await button(en.save));
    await screen.findByText(filled(en.affected, 2));
    // Someone else removed one permission and added another.
    server.sets[1] = {
      ...server.sets[1]!,
      permissions: ['hosts.view', 'sales.create'],
      version: 2,
    };
    await user.click(await button(common.confirm));
    await user.click(await button(common.reload));
    await user.click(await button(en.save));
    await screen.findByText(filled(en.affected, 2));
    await user.click(await button(common.confirm));
    await screen.findByText(en.saved);
    expect(server.sent('PATCH /permission-sets/cashier')[1]?.body).toEqual({
      version: 2,
      permissions: ['hosts.view', 'sales.create', 'hosts.control'],
    });
  });

  it('drops a retired key from what is saved, and does not let it block', async () => {
    const server = fakeServer();
    server.sets[2] = { ...server.sets[2]!, permissions: ['hosts.view', 'old.thing'] };
    const { user } = open(server, '/permission-sets/spare');
    await user.click(await box(hosts.control));
    await user.click(await button(en.save));
    await screen.findByText(filled(en.affected, 0));
    await user.click(await button(common.confirm));
    await screen.findByText(en.saved);
    expect(server.sent('PATCH /permission-sets/spare')[0]?.body?.permissions).toEqual([
      'hosts.view',
      'hosts.control',
    ]);
  });

  it('does not save while the number of affected operators is unknown', async () => {
    const server = fakeServer();
    const { user } = open(server, '/permission-sets/cashier');
    await screen.findByRole('link', { name: /Ben/ });
    await user.click(await box(hosts.control));
    server.answers.set('GET /permission-sets/cashier/operators', [problem(429, 'rate_limited')]);
    await user.click(await button(en.save));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText(en.usageUnknown);
    await user.click(within(dialog).getByRole('button', { name: common.confirm }));
    expect(server.sent('PATCH /permission-sets/cashier')).toEqual([]);
    await user.click(within(dialog).getByRole('button', { name: common.retry }));
    await within(dialog).findByText(filled(en.affected, 2));
  });

  it('does not bring back a change someone else had made first, after later reloads', async () => {
    const server = fakeServer();
    const stored = (permissions: string[], version: number) => {
      server.sets[1] = { ...server.sets[1]!, permissions, version };
    };
    const { user } = open(server, '/permission-sets/cashier');
    await user.click(await box(customers.view)); // remove
    await user.click(await box(hosts.control)); // add
    // Someone else removes the same one.
    stored(['hosts.view'], 2);
    const focus = () => window.dispatchEvent(new Event('visibilitychange'));
    focus();
    await user.click(await button(common.reload));
    expect(document.activeElement).toBe(await button(en.save));
    // And now gives it back on purpose.
    stored(['hosts.view', 'customers.view'], 3);
    focus();
    await user.click(await button(common.reload));
    expect(((await box(customers.view)) as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByText(en.removing)).toBeNull();
  });

  it('does not copy a cached set that is still being asked for again', async () => {
    const server = fakeServer();
    const { user } = open(server, '/permission-sets/cashier');
    const duplicate = await screen.findByRole('link', { name: en.duplicate });
    server.sets[1] = { ...server.sets[1]!, name: 'Till', permissions: ['sales.create'] };
    await user.click(duplicate);
    expect(((await nameInput()) as HTMLInputElement).value).toBe(filled(en.copyName, 'Till'));
    expect(
      ((await box(resources.en.permissionSets.permission.sales.create)) as HTMLInputElement)
        .checked,
    ).toBe(true);
    expect(((await box(hosts.view)) as HTMLInputElement).checked).toBe(false);
  });

  it('does not drop a key on the word of a catalogue that failed to load again', async () => {
    const server = fakeServer();
    server.sets[2] = { ...server.sets[2]!, permissions: ['hosts.view', 'old.thing'] };
    const { user } = open(server, '/permission-sets/spare');
    await user.click(await box(hosts.control));
    server.answers.set('GET /permissions', [problem(429, 'rate_limited')]);
    await user.click(await button(en.save));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText(en.catalogueUnknown);
    await user.click(within(dialog).getByRole('button', { name: common.confirm }));
    expect(server.sent('PATCH /permission-sets/spare')).toEqual([]);
    await user.click(within(dialog).getByRole('button', { name: common.retry }));
    await waitFor(() => expect(within(dialog).queryByText(en.catalogueUnknown)).toBeNull());
    await user.click(within(dialog).getByRole('button', { name: common.confirm }));
    await screen.findByText(en.saved);
  });

  it('does not let a set of one branch take an organization permission', async () => {
    const { user } = open(fakeServer(), '/permission-sets/cashier');
    await screen.findByRole('link', { name: /Ben/ });
    const locked = await box(operatorText.manage);
    await waitFor(() => expect(locked.getAttribute('aria-disabled')).toBe('true'));
    await user.click(locked);
    expect((locked as HTMLInputElement).checked).toBe(false);
  });

  it('cannot add, or keep and save, what the operator does not hold', async () => {
    const server = fakeServer(
      everywhere(['operators.view', 'permission_sets.manage', 'hosts.view']),
    );
    const { user } = open(server, '/permission-sets/cashier');
    expect((await box(hosts.control)).getAttribute('aria-disabled')).toBe('true');
    expect(await screen.findByText(en.holdsUnheld)).toBeTruthy();
    await user.type(await nameInput(), ' 2');
    expect((await button(en.save)).getAttribute('aria-disabled')).toBe('true');
    await user.click(await box(customers.view));
    expect((await button(en.save)).getAttribute('aria-disabled')).toBe('false');
  });

  it('shows a taken name at the field', async () => {
    const server = fakeServer();
    server.answers.set('PATCH /permission-sets/spare', [problem(409, 'permission_set_name_taken')]);
    const { user } = open(server, '/permission-sets/spare');
    const input = await nameInput();
    await user.type(input, '{Control>}a{/Control}Cashier');
    await user.click(await button(en.save));
    await screen.findByText(filled(en.affected, 0));
    await user.click(await button(common.confirm));
    expect(await screen.findByText(errors.problem.permission_set_name_taken)).toBeTruthy();
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute('aria-invalid')).toBe('true');
  });
});

describe('creating, duplicating and deleting', () => {
  it('duplicates what the operator holds and repeats the key on retry', async () => {
    const server = fakeServer(
      everywhere(['operators.view', 'permission_sets.manage', 'hosts.view']),
    );
    server.answers.set('POST /permission-sets', ['offline', 'offline', 'offline']);
    const { user, router } = open(server, '/permission-sets/cashier');
    await user.click(await screen.findByRole('link', { name: en.duplicate }));
    expect(((await nameInput()) as HTMLInputElement).value).toBe(filled(en.copyName, 'Cashier'));
    expect(screen.getByText(en.leftOut).parentElement?.textContent).toContain(customers.view);
    await user.click(await button(common.create));
    await screen.findByText(resources.en.operators.retrySafe, undefined, { timeout: 5000 });
    await user.click(await button(common.create));
    expect(await screen.findByText(en.created)).toBeTruthy();
    expect(router.state.location.pathname).toBe('/permission-sets/made');
    const keys = server.sent('POST /permission-sets').map((c) => c.headers['Idempotency-Key']);
    expect(new Set(keys).size).toBe(1);
    expect(server.sets.at(-1)?.permissions).toEqual(['hosts.view']);
  });

  it('asks before deleting and then returns to the list', async () => {
    const server = fakeServer();
    const { user, router } = open(server, '/permission-sets/spare');
    await screen.findByText(en.unused);
    await user.click(await button(common.delete));
    const dialog = await screen.findByRole('dialog', { name: common.delete });
    expect(server.sent('DELETE /permission-sets/spare')).toEqual([]);
    await user.click(within(dialog).getByRole('button', { name: common.delete }));
    expect(await screen.findByText(en.deleted)).toBeTruthy();
    expect(router.state.location.pathname).toBe('/permission-sets');
    expect(screen.queryByRole('link', { name: /Spare/ })).toBeNull();
    expect(server.sent('DELETE /permission-sets/spare')[0]?.url).toContain('version=1');
  });

  it('explains a set that came into use meanwhile', async () => {
    const server = fakeServer();
    server.answers.set('DELETE /permission-sets/spare', [problem(409, 'permission_set_in_use')]);
    const { user } = open(server, '/permission-sets/spare');
    await screen.findByText(en.unused);
    await user.click(await button(common.delete));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: common.delete }));
    expect(await within(dialog).findByText(errors.problem.permission_set_in_use)).toBeTruthy();
  });
});

describe('one set and its users', () => {
  it('asks for that set and its users only, never for every operator', async () => {
    const server = fakeServer();
    open(server, '/permission-sets/cashier');
    await screen.findByRole('link', { name: /Ben/ });
    expect(server.sent('GET /permission-sets/cashier')).toHaveLength(1);
    expect(server.sent('GET /permission-sets/cashier/operators')).toHaveLength(1);
    expect(server.sent('GET /operators')).toEqual([]);
    expect(server.sent('GET /permission-sets')).toEqual([]);
  });

  it('says that a deleted set is gone', async () => {
    open(fakeServer(), '/permission-sets/nothing');
    expect(await screen.findByText(en.gone)).toBeTruthy();
  });

  it('sends a key with an edit and repeats it for the same edit', async () => {
    const server = fakeServer();
    server.answers.set('PATCH /permission-sets/spare', ['offline', 'offline', 'offline']);
    const { user } = open(server, '/permission-sets/spare');
    await user.click(await box(hosts.control));
    await user.click(await button(en.save));
    await screen.findByText(filled(en.affected, 0));
    await user.click(await button(common.confirm));
    await screen.findByText(resources.en.operators.retrySafe, undefined, { timeout: 5000 });
    await user.click(await button(en.save));
    await screen.findByText(filled(en.affected, 0));
    await user.click(await button(common.confirm));
    await screen.findByText(en.saved);
    const keys = server
      .sent('PATCH /permission-sets/spare')
      .map((c) => c.headers['Idempotency-Key']);
    expect(keys.length).toBeGreaterThan(1);
    expect(keys[0]).toBeTruthy();
    expect(new Set(keys).size).toBe(1);
  }, 15000);

  it('does not ask to press again when the reload shows that the save arrived', async () => {
    const server = fakeServer();
    server.answers.set('PATCH /permission-sets/spare', ['offline', 'offline', 'offline']);
    const { user } = open(server, '/permission-sets/spare');
    await user.click(await box(hosts.control));
    await user.click(await button(en.save));
    await screen.findByText(filled(en.affected, 0));
    // The change is made, and every answer is lost.
    server.sets[2] = {
      ...server.sets[2]!,
      permissions: ['hosts.view', 'hosts.control'],
      version: 2,
    };
    await user.click(await button(common.confirm));
    await waitFor(() => expect(server.sent('PATCH /permission-sets/spare')).toHaveLength(3), {
      timeout: 5000,
    });
    const save = await button(en.save);
    await waitFor(() => expect(screen.queryByText(en.yourChanges)).toBeNull());
    expect(save.getAttribute('aria-disabled')).toBe('true');
    expect(screen.queryByText(resources.en.operators.retrySafe)).toBeNull();
    expect(((await box(hosts.control)) as HTMLInputElement).checked).toBe(true);
  }, 15000);

  it('sends a key with a delete and repeats it after a lost answer', async () => {
    const server = fakeServer();
    server.answers.set('DELETE /permission-sets/spare', ['offline', 'offline', 'offline']);
    const { user } = open(server, '/permission-sets/spare');
    await screen.findByText(en.unused);
    await user.click(await button(common.delete));
    const dialog = await screen.findByRole('dialog');
    const confirm = () => within(dialog).getByRole('button', { name: common.delete });
    await user.click(confirm());
    await within(dialog).findByText(resources.en.operators.retrySafe, undefined, {
      timeout: 5000,
    });
    await user.click(confirm());
    expect(await screen.findByText(en.deleted)).toBeTruthy();
    const keys = server
      .sent('DELETE /permission-sets/spare')
      .map((c) => c.headers['Idempotency-Key']);
    expect(keys.length).toBeGreaterThan(1);
    expect(keys[0]).toBeTruthy();
    expect(new Set(keys).size).toBe(1);
  }, 15000);

  it('refuses a name with an invisible character, with a message', async () => {
    const server = fakeServer();
    const { user } = open(server, '/permission-sets/spare');
    await user.type(await nameInput(), String.fromCodePoint(0x200b));
    await user.click(await button(en.save));
    expect(await screen.findByText(errors.nameCharacters)).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(server.sent('PATCH /permission-sets/spare')).toEqual([]);
  });

  it('does not judge an unchanged stored name when only permissions change', async () => {
    const server = fakeServer();
    server.sets[2] = { ...server.sets[2]!, name: `Spa${String.fromCodePoint(0x200d)}re` };
    const { user } = open(server, '/permission-sets/spare');
    await user.click(await box(hosts.control));
    await user.click(await button(en.save));
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });
});

describe('the owner-only exemption (ADR 0021)', () => {
  const KEY = 'operators.idle_signout_exempt';
  const withCatalogue = (callerMayGrant: boolean) => {
    // Nobody holds it here: the Owner gives it without holding it.
    const server = fakeServer(everywhere(PERMISSION_KEYS.filter((key) => key !== KEY)));
    const items = PERMISSION_KEYS.map((key) => ({
      key,
      area: key.split('.')[0],
      ...(key === KEY ? { ownerOnly: true, callerMayGrant } : {}),
    }));
    server.answers.set('GET /permissions', [{ status: 200, body: { items, page: {} } }]);
    return server;
  };

  it('can be given by an Owner who does not hold it', async () => {
    const server = withCatalogue(true);
    const { user } = open(server, '/permission-sets/spare');
    const exempt = await box(operatorText.idle_signout_exempt);
    await user.click(exempt);
    expect((exempt as HTMLInputElement).checked).toBe(true);
    await user.click(await button(en.save));
    const dialog = await screen.findByRole('dialog');
    const confirm = within(dialog).getByRole('button', { name: common.confirm });
    await waitFor(() => expect(confirm.getAttribute('aria-disabled')).toBe('false'));
    await user.click(confirm);
    expect(await screen.findByText(en.saved)).toBeTruthy();
    expect(server.sent('PATCH /permission-sets/spare')[0]?.body?.permissions).toContain(KEY);
  });

  it('is not offered to others, who are told why', async () => {
    const server = withCatalogue(false);
    const { user } = open(server, '/permission-sets/spare');
    const exempt = await box(operatorText.idle_signout_exempt);
    expect(screen.getByText(en.ownerOnlyKey)).toBeTruthy();
    await user.click(exempt);
    expect((exempt as HTMLInputElement).checked).toBe(false);
  });

  it('keeps a set that has it from being changed or deleted by others', async () => {
    const server = withCatalogue(false);
    server.sets[2]!.permissions = ['hosts.view', KEY];
    open(server, '/permission-sets/spare');
    expect(await screen.findByText(en.ownerOnlySet)).toBeTruthy();
    expect(screen.queryAllByRole('checkbox')).toEqual([]);
    expect(screen.queryByRole('button', { name: common.delete })).toBeNull();
  });
});
