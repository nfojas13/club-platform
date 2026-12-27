/**
 * P1-27 acceptance tests: permission set screens. Written from docs/PLAN.md, the contract
 * (packages/contracts), 06 section 4 and ADR 0017. The real App, AuthStore and api-client run; only
 * the network is a fake server that follows the contract and the server's rules.
 */
import type { FetchLike } from '@club/api-client';
import { PERMISSION_KEYS, resources, type components, type PermissionKey } from '@club/ui-shared';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { createMemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/app/App';
import { routes } from '../src/app/routes';
import { createWebClient } from '../src/auth/client';
import { AuthStore } from '../src/auth/store';

type Operator = components['schemas']['Operator'];
type PermissionSet = components['schemas']['PermissionSet'];
type Branch = components['schemas']['Branch'];
type Grant = components['schemas']['PermissionGrant'];
type Language = 'en' | 'fil';

const { en } = resources;
const sets = en.permissionSets;
const fill = (text: string, values: Record<string, string | number>) =>
  text.replace(/\{\{(\w+)\}\}/g, (_, key: string) => String(values[key] ?? ''));
const areaOf = (key: string) => key.split('.')[0]!;
const describeKey = (key: string, language: Language = 'en'): string => {
  const [area, action] = key.split('.') as [string, string];
  const table = resources[language].permissionSets.permission as Record<
    string,
    Record<string, string>
  >;
  return table[area]![action]!;
};
const areaName = (key: string, language: Language = 'en') =>
  (resources[language].permissionSets.area as Record<string, string>)[areaOf(key)]!;

// ---------------------------------------------------------------- fake server, per the contract

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ANA = uuid(1);
const BEN = uuid(2);
const CASHIER = uuid(11);
const OWNER = uuid(12);
const HELPER = uuid(13);
const MNL = uuid(21);
const CEB = uuid(22);

const grants = (...keys: PermissionKey[]): Grant[] =>
  keys.map((permission) => ({ permission, allBranches: true }));
const everything = grants(...PERMISSION_KEYS);
const ORG_LEVEL = /^(operators|permission_sets|organization)\./;

interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string>;
  body: Record<string, unknown> | undefined;
}
interface Answer {
  status: number;
  body?: unknown;
}
const problem = (status: number, code: string, extra: object = {}): Answer => ({
  status,
  body: { type: 'about:blank', title: code, status, code, ...extra },
});

class FakeServer {
  calls: Call[] = [];
  sets: PermissionSet[];
  operators: Operator[];
  branches: Branch[];
  me: { id: string; username: string; permissions: Grant[] };
  pageSize = 200;
  /** False: the server gives no operatorCount. */
  counts = true;
  signedIn = true;
  #tokens = 0;
  #session = 's1';
  #idempotent = new Map<string, { body: string; id: string }>();
  /** Stored first answers of PATCH and DELETE by their key (ADR 0020). */
  #stored = new Map<string, { request: string; answer: Answer }>();
  /** One entry for each change the server really made: what it would audit. */
  effects: string[] = [];
  #rules: { line: string; times: number; run: (apply: () => Answer) => Promise<Answer> }[] = [];

  constructor(permissions: Grant[] = everything) {
    this.branches = [
      { id: MNL, code: 'MNL', name: 'Manila', status: 'active', version: 1 },
      { id: CEB, code: 'CEB', name: 'Cebu', status: 'active', version: 1 },
    ];
    this.sets = [
      { id: CASHIER, name: 'Cashier', permissions: ['branches.view', 'sales.create'], version: 1 },
      // The server answers every key for the Owner set.
      {
        id: OWNER,
        name: 'Owner',
        systemKey: 'owner',
        permissions: [...PERMISSION_KEYS],
        version: 1,
      },
      { id: HELPER, name: 'Helper', permissions: [], version: 1 },
    ];
    this.operators = [
      this.make(ANA, 'ana', 'Ana', [{ permissionSetId: OWNER }]),
      this.make(BEN, 'ben', 'Ben', [{ permissionSetId: CASHIER, branchId: MNL }]),
    ];
    this.me = { id: ANA, username: 'ana', permissions };
  }

  make(
    id: string,
    username: string,
    displayName: string,
    assignments: { permissionSetId: string; branchId?: string }[] = [],
  ): Operator {
    return {
      id,
      username,
      displayName,
      status: 'active',
      mustChangePassword: false,
      assignments: assignments.map((a, i) => ({ id: uuid(900 + i), ...a })),
      version: 1,
    };
  }

  set(id: string) {
    return this.sets.find((s) => s.id === id)!;
  }
  /** Another administrator changes a set. */
  change(id: string, over: Partial<PermissionSet>) {
    this.sets = this.sets.map((s) => (s.id === id ? { ...s, ...over, version: s.version + 1 } : s));
    return this.set(id);
  }
  sent(line: string): Call[] {
    return this.calls.filter((c) => `${c.method} ${c.path}` === line);
  }
  writes(): Call[] {
    return this.calls.filter((c) => c.method !== 'GET' && !c.path.startsWith('/auth/'));
  }
  fail(line: string, answer: Answer, times = Infinity) {
    this.#rules.unshift({ line, times, run: () => Promise.resolve(answer) });
  }
  drop(line: string, { apply = false, times = Infinity } = {}) {
    this.#rules.unshift({
      line,
      times,
      run: (work) => {
        if (apply) work();
        return Promise.reject(new TypeError('Failed to fetch'));
      },
    });
  }
  hold(line: string) {
    const gates: (() => void)[] = [];
    this.#rules.unshift({
      line,
      times: Infinity,
      run: async (work) => {
        const answer = work();
        await new Promise<void>((resolve) => gates.push(resolve));
        return answer;
      },
    });
    return {
      arrived: () => gates.length,
      release: async () => {
        this.#rules = this.#rules.filter((r) => r.line !== line);
        await act(async () => {
          gates.splice(0).forEach((open) => open());
          await new Promise((resolve) => setTimeout(resolve, 30));
        });
      },
    };
  }

  readonly fetch: FetchLike = async (url, init) => {
    const address = new URL(url, 'http://localhost');
    const call: Call = {
      method: init.method,
      path: address.pathname.replace('/api/v1', ''),
      query: address.searchParams,
      headers: init.headers,
      body:
        init.body === undefined ? undefined : (JSON.parse(init.body) as Record<string, unknown>),
    };
    this.calls.push(call);
    const line = `${call.method} ${call.path}`;
    const rule = this.#rules.find((r) => r.line === line && r.times > 0);
    let answer: Answer;
    if (rule) {
      rule.times -= 1;
      answer = await rule.run(() => this.#handle(call));
    } else {
      answer = this.#handle(call);
    }
    return {
      status: answer.status,
      headers: { get: () => null },
      text: () => Promise.resolve(answer.body === undefined ? '' : JSON.stringify(answer.body)),
    };
  };

  #page(items: unknown[], query: URLSearchParams): Answer {
    const from = Number(query.get('cursor') ?? 0);
    const to = from + Math.min(this.pageSize, Number(query.get('limit') ?? 50));
    return {
      status: 200,
      body: {
        items: items.slice(from, to),
        page: to < items.length ? { nextCursor: String(to) } : {},
      },
    };
  }

  #token() {
    this.#tokens += 1;
    const token = `h.${btoa(JSON.stringify({ sid: this.#session, n: this.#tokens }))}.s`;
    return { accessToken: token, accessTokenExpiresAt: '2030-01-01T00:00:00Z' };
  }

  #profile() {
    return {
      id: this.me.id,
      username: this.me.username,
      displayName: this.me.username,
      mustChangePassword: false,
      sessionId: this.#session,
      organization: {
        name: 'Club',
        currency: 'PHP',
        timeZone: 'Asia/Manila',
        defaultLocale: 'en-PH',
      },
      branches: [],
      permissions: this.me.permissions,
    };
  }

  #holds(permission: string) {
    return this.me.permissions.some((g) => g.permission === permission && g.allBranches);
  }

  #handle(call: Call): Answer {
    const line = `${call.method} ${call.path}`;
    if (line === 'POST /auth/refresh') {
      return this.signedIn
        ? { status: 200, body: this.#token() }
        : problem(401, 'refresh_token_invalid');
    }
    if (line === 'POST /auth/login') {
      this.signedIn = true;
      this.#session = `s${++this.#tokens}`;
      return { status: 200, body: { ...this.#token(), operator: this.#profile() } };
    }
    if (line === 'POST /auth/logout') {
      this.signedIn = false;
      return { status: 204 };
    }
    if (!this.signedIn) return problem(401, 'unauthenticated');
    if (line === 'GET /auth/me') return { status: 200, body: this.#profile() };

    const { method, path, query, body } = call;
    const need = (permission: string) =>
      this.#holds(permission) ? undefined : problem(403, 'forbidden');

    if (line === 'GET /permissions') {
      return (
        need('operators.view') ??
        this.#page(
          PERMISSION_KEYS.map((key) => ({ key, area: areaOf(key) })),
          query,
        )
      );
    }
    if (line === 'GET /permission-sets') {
      const sets = this.sets.map((set) => ({
        ...set,
        ...(this.counts
          ? {
              operatorCount: this.operators.filter((o) =>
                o.assignments.some((a) => a.permissionSetId === set.id),
              ).length,
            }
          : {}),
      }));
      return need('operators.view') ?? this.#page(sets, query);
    }
    if (line === 'GET /operators') {
      const status = query.get('status');
      return (
        need('operators.view') ??
        this.#page(
          this.operators.filter((o) => !status || o.status === status),
          query,
        )
      );
    }
    if (line === 'GET /branches') return this.#page(this.branches, query);
    const read = /^\/permission-sets\/([^/]+)(\/operators)?$/.exec(path);
    if (read && method === 'GET') {
      const denied = need('operators.view');
      if (denied) return denied;
      const found = this.sets.find((s) => s.id === read[1]);
      if (!found) return problem(404, 'not_found');
      if (!read[2]) return { status: 200, body: found };
      const users = this.operators.flatMap((o) => {
        const rows = o.assignments.filter((a) => a.permissionSetId === found.id);
        if (rows.length === 0) return [];
        const { id: operatorId, username, displayName, status } = o;
        const allBranches = rows.some((a) => a.branchId === undefined);
        const branchIds = rows.flatMap((a) => a.branchId ?? []);
        return [{ operatorId, username, displayName, status, allBranches, branchIds }];
      });
      return this.#page(users, query);
    }
    if (line === 'POST /permission-sets') {
      const denied = need('permission_sets.manage');
      if (denied) return denied;
      const idempotencyKey = call.headers['Idempotency-Key'];
      if (!idempotencyKey) return problem(400, 'idempotency_key_missing');
      const seen = this.#idempotent.get(idempotencyKey);
      if (seen) {
        return seen.body === JSON.stringify(body)
          ? { status: 201, body: this.set(seen.id) }
          : problem(422, 'idempotency_key_reused');
      }
      const name = String(body!.name);
      const permissions = body!.permissions as string[];
      if (permissions.some((k) => !this.#holds(k))) return problem(403, 'cannot_grant_permission');
      if (this.sets.some((s) => s.name.toLowerCase() === name.toLowerCase())) {
        return problem(409, 'permission_set_name_taken');
      }
      const created = { id: uuid(100 + this.sets.length), name, permissions, version: 1 };
      this.sets = [...this.sets, created];
      this.#idempotent.set(idempotencyKey, { body: JSON.stringify(body), id: created.id });
      return { status: 201, body: created };
    }

    const match = /^\/permission-sets\/([^/]+)$/.exec(path);
    if (!match) return problem(404, 'not_found');
    const denied = need('permission_sets.manage');
    if (denied) return denied;
    // A repeat is answered before the record is looked at: it may have changed or gone by then.
    const key = call.headers['Idempotency-Key'];
    const request = `${line}?${query.toString()} ${JSON.stringify(body)}`;
    const seen = key ? this.#stored.get(key) : undefined;
    if (seen) {
      return seen.request === request ? seen.answer : problem(422, 'idempotency_key_reused');
    }
    const answer = this.#write(call, match[1]!);
    if (answer.status < 300) {
      this.effects.push(line);
      if (key) this.#stored.set(key, { request, answer: structuredClone(answer) });
    }
    return answer;
  }

  #write({ method, query, body }: Call, id: string): Answer {
    const target = this.sets.find((s) => s.id === id);
    if (!target) return problem(404, 'not_found');
    if (target.systemKey !== undefined) return problem(409, 'system_permission_set_locked');
    const version = method === 'DELETE' ? Number(query.get('version')) : Number(body!.version);
    if (version !== target.version) return problem(409, 'stale_version');
    const holders = this.operators.filter((o) =>
      o.assignments.some((a) => a.permissionSetId === target.id),
    );
    if (method === 'DELETE') {
      if (holders.length > 0) return problem(409, 'permission_set_in_use');
      this.sets = this.sets.filter((s) => s.id !== target.id);
      return { status: 204 };
    }
    const wanted = (body!.permissions as string[] | undefined) ?? target.permissions;
    if (wanted.some((k) => !this.#holds(k))) return problem(403, 'cannot_grant_permission');
    const oneBranch = holders.some((o) =>
      o.assignments.some((a) => a.permissionSetId === target.id && a.branchId !== undefined),
    );
    if (oneBranch && wanted.some((k) => ORG_LEVEL.test(k) && !target.permissions.includes(k))) {
      return problem(400, 'validation_failed', {
        errors: [{ pointer: '/permissions', code: 'invalid_value' }],
      });
    }
    const name = (body!.name as string | undefined) ?? target.name;
    if (this.sets.some((s) => s.id !== target.id && s.name.toLowerCase() === name.toLowerCase())) {
      return problem(409, 'permission_set_name_taken');
    }
    return { status: 200, body: this.change(target.id, { name, permissions: wanted }) };
  }
}

// ---------------------------------------------------------------- harness

beforeEach(() => {
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation(() => undefined);
  }
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  sessionStorage.clear();
});

function open(server: FakeServer, path: string) {
  const auth = new AuthStore(
    createWebClient({ fetch: server.fetch, auth: { platform: 'web', lock: (work) => work() } }),
  );
  void auth.start();
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(<App router={router} auth={auth} />);
  return { auth, router, user: userEvent.setup() };
}

const button = (name: string | RegExp) => screen.findByRole('button', { name });
const noButton = (name: string | RegExp) =>
  expect(screen.queryByRole('button', { name })).toBeNull();
const link = (name: string | RegExp) => screen.findByRole('link', { name });
const noLink = (name: string | RegExp) => expect(screen.queryByRole('link', { name })).toBeNull();
const nameField = <T extends HTMLElement = HTMLElement>(label: string = sets.name) =>
  screen.findByLabelText<T>(label, { selector: 'input' });
const box = (key: string, language: Language = 'en') =>
  screen.findByRole('checkbox', { name: describeKey(key, language) });
const text = (value: string | RegExp) =>
  screen.findAllByText(value, {}, { timeout: 4000 }).then((found) => found[0]!);
const dialog = async () => within(await screen.findByRole('dialog'));
const noDialog = () => waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
const heading = (name: string) => screen.findByRole('heading', { level: 1, name });
const tick = (ms = 60) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
const page = () => document.body.textContent ?? '';
const usedBy = async () => within(await screen.findByRole('region', { name: sets.usedBy }));
const focusWindow = async () => {
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('visibilitychange'));
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
};
const at = (id: string) => `/permission-sets/${id}`;
const PATCH = `PATCH /permission-sets/${CASHIER}`;
const DELETE = `DELETE /permission-sets/${HELPER}`;
const POST = 'POST /permission-sets';
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const keys = (server: FakeServer, line: string) =>
  server.sent(line).map((c) => c.headers['Idempotency-Key']);

async function expectAccessible() {
  const result = await axe.run(document.documentElement, {
    rules: { 'color-contrast': { enabled: false } },
  });
  expect(result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' ')}`)).toEqual(
    [],
  );
}

type User = ReturnType<typeof open>['user'];
const save = async (user: User) => user.click(await button(sets.save));
const confirm = async (user: User) => {
  const inDialog = await dialog();
  const yes = inDialog.getByRole('button', { name: en.common.confirm });
  await waitFor(() => expect(yes.getAttribute('aria-disabled')).not.toBe('true'));
  await user.click(yes);
};

// ---------------------------------------------------------------- criterion 1: grouped, described

describe('P1-27 permissions are grouped by area with a description in both languages', () => {
  it.each(['en', 'fil'] as const)(
    'lists every permission of the catalogue once, under its area (%s)',
    async (language) => {
      localStorage.setItem('club.language', language);
      const strings = resources[language].permissionSets;
      const server = new FakeServer();
      open(server, at(HELPER));
      await box('organization.view', language);
      expect(screen.getAllByRole('checkbox')).toHaveLength(PERMISSION_KEYS.length);
      for (const key of PERMISSION_KEYS) {
        const group = screen.getByRole('group', { name: areaName(key, language) });
        expect(
          within(group).getByRole('checkbox', { name: describeKey(key, language) }),
          key,
        ).toBeTruthy();
      }
      expect(screen.getAllByRole('group')).toHaveLength(new Set(PERMISSION_KEYS.map(areaOf)).size);
      // Nothing falls back to the key or to the "no description yet" text.
      for (const key of PERMISSION_KEYS) expect(page()).not.toContain(key);
      expect(page()).not.toContain(strings.unknownPermission);
    },
  );

  it('every permission is described in both languages, and no two read the same', () => {
    for (const language of ['en', 'fil'] as const) {
      const all = PERMISSION_KEYS.map(
        (key) => `${areaName(key, language)}: ${describeKey(key, language)}`,
      );
      expect(all.every((line) => !line.includes('undefined'))).toBe(true);
      expect(new Set(all).size).toBe(all.length);
    }
    for (const key of PERMISSION_KEYS) {
      expect(describeKey(key, 'fil'), key).not.toBe(describeKey(key, 'en'));
    }
  });

  it('reads every page of the catalogue', async () => {
    const server = new FakeServer();
    server.pageSize = 20;
    open(server, at(HELPER));
    await box('plugins.manage');
    expect(screen.getAllByRole('checkbox')).toHaveLength(PERMISSION_KEYS.length);
  });

  it('a read-only view groups the held permissions under the area headings', async () => {
    const server = new FakeServer(grants('operators.view'));
    open(server, at(CASHIER));
    for (const key of ['branches.view', 'sales.create']) {
      const title = await screen.findByRole('heading', { level: 3, name: areaName(key) });
      expect(within(title.parentElement!).getByText(describeKey(key))).toBeTruthy();
    }
    expect(screen.queryByText(describeKey('backups.manage'))).toBeNull();
  });
});

// ---------------------------------------------------------------- criterion 2: Owner

describe('P1-27 the Owner set is shown as read-only', () => {
  it.each(['en', 'fil'] as const)(
    'has no name field, no checkbox, no save and no delete (%s)',
    async (language) => {
      localStorage.setItem('club.language', language);
      const strings = resources[language];
      const server = new FakeServer();
      open(server, at(OWNER));
      await heading('Owner');
      expect(await text(new RegExp(strings.permissionSets.readOnly))).toBeTruthy();
      expect(await screen.findByText(describeKey('plugins.manage', language))).toBeTruthy();
      expect(screen.queryByRole('checkbox')).toBeNull();
      expect(screen.queryByRole('textbox')).toBeNull();
      noButton(strings.permissionSets.save);
      noButton(strings.common.delete);
      expect(screen.getAllByRole('listitem').length).toBeGreaterThanOrEqual(PERMISSION_KEYS.length);
      // It can still be copied.
      expect(await link(strings.permissionSets.duplicate)).toBeTruthy();
      expect(server.writes()).toEqual([]);
    },
  );

  it('is marked built in on the list and no other set is', async () => {
    const server = new FakeServer();
    open(server, '/permission-sets');
    expect((await link(/Owner/)).textContent).toContain(sets.builtIn);
    expect((await link(/Cashier/)).textContent).not.toContain(sets.builtIn);
  });
});

// ---------------------------------------------------------------- criterion 3: used by

describe('P1-27 sets show who uses them', () => {
  const many = () => {
    const server = new FakeServer();
    server.pageSize = 2;
    server.operators.push(
      server.make(uuid(3), 'cora', 'Cora', [{ permissionSetId: CASHIER }]),
      server.make(uuid(4), 'dan', 'Dan'),
      {
        ...server.make(uuid(5), 'eve', 'Eve', [
          { permissionSetId: CASHIER, branchId: MNL },
          { permissionSetId: CASHIER, branchId: CEB },
        ]),
        status: 'disabled',
      },
    );
    return server;
  };

  it('counts disabled operators and every page, each operator once', async () => {
    const server = many();
    open(server, '/permission-sets');
    await waitFor(async () =>
      expect((await link(/Cashier/)).textContent).toContain(fill(sets.usedByCount, { count: 3 })),
    );
    expect((await link(/Helper/)).textContent).toContain(sets.unused);
    for (const call of server.sent('GET /operators')) expect(call.query.has('status')).toBe(false);
  });

  it('lists them with all their branches, "All branches" and disabled included', async () => {
    const server = many();
    open(server, at(CASHIER));
    const region = await usedBy();
    const row = async (name: string) =>
      (await region.findByRole('link', { name: new RegExp(name) })).textContent;
    expect(await row('Ben')).toContain('Manila');
    expect(await row('Cora')).toContain(sets.allBranches);
    const eve = await row('Eve');
    expect(eve).toContain('Manila');
    expect(eve).toContain('Cebu');
    expect(eve).toContain(sets.disabledOperator);
    expect(await row('Ben')).not.toContain(sets.disabledOperator);
    expect(region.getAllByRole('link')).toHaveLength(3);
  });

  it('does not claim a set is unused when the operators could not be loaded', async () => {
    const server = new FakeServer();
    server.counts = false;
    server.fail(`GET /permission-sets/${HELPER}/operators`, problem(500, 'internal_error'));
    open(server, '/permission-sets');
    await link(/Cashier/);
    expect(page()).not.toContain(sets.unused);
    cleanup();
    open(server, at(HELPER));
    await text(sets.usageUnknown);
    expect((await usedBy()).queryByText(sets.unused)).toBeNull();
  });
});

// ---------------------------------------------------------------- criterion 3: duplicate

describe('P1-27 sets can be duplicated', () => {
  it('copies name and permissions, sends a key, and shows the copy', async () => {
    const server = new FakeServer();
    const app = open(server, at(CASHIER));
    await app.user.click(await link(sets.duplicate));
    const input = await nameField<HTMLInputElement>();
    expect(input.value).toBe(fill(sets.copyName, { name: 'Cashier' }));
    expect(((await box('sales.create')) as HTMLInputElement).checked).toBe(true);
    expect(((await box('sales.discount')) as HTMLInputElement).checked).toBe(false);
    expect(server.writes()).toEqual([]);
    await app.user.click(await button(en.common.create));
    await heading(fill(sets.copyName, { name: 'Cashier' }));
    await text(sets.created);
    const [call] = server.sent(POST);
    expect(call!.body).toEqual({
      name: fill(sets.copyName, { name: 'Cashier' }),
      permissions: ['branches.view', 'sales.create'],
    });
    expect(call!.headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);
    // The original is untouched.
    expect(server.set(CASHIER)).toMatchObject({ name: 'Cashier', version: 1 });
  });

  it('a copy of the Owner set is an ordinary set with every permission', async () => {
    const server = new FakeServer();
    const app = open(server, `/permission-sets/new?copy=${OWNER}`);
    await app.user.click(await button(en.common.create));
    await heading(fill(sets.copyName, { name: 'Owner' }));
    const body = server.sent(POST)[0]!.body!;
    expect(body.permissions).toEqual([...PERMISSION_KEYS].sort());
    expect(body).not.toHaveProperty('systemKey');
    expect(await button(sets.save)).toBeTruthy();
  });

  it('leaves out what the operator does not hold, and says which', async () => {
    const server = new FakeServer(
      grants('operators.view', 'permission_sets.manage', 'branches.view'),
    );
    const app = open(server, `/permission-sets/new?copy=${CASHIER}`);
    await text(sets.leftOut);
    expect(page()).toContain(describeKey('sales.create'));
    await app.user.click(await button(en.common.create));
    await heading(fill(sets.copyName, { name: 'Cashier' }));
    expect(server.sent(POST)[0]!.body!.permissions).toEqual(['branches.view']);
  });

  it('a long name is shortened to what the server accepts', async () => {
    const server = new FakeServer();
    server.change(CASHIER, { name: 'n'.repeat(100) });
    open(server, `/permission-sets/new?copy=${CASHIER}`);
    const input = await nameField<HTMLInputElement>();
    expect([...input.value].length).toBeLessThanOrEqual(100);
    expect(input.value.startsWith('Copy of ')).toBe(true);
  });

  it('a lost answer and a second press create one set with one key', async () => {
    const server = new FakeServer();
    server.drop(POST, { apply: true, times: 1 });
    const app = open(server, `/permission-sets/new?copy=${CASHIER}`);
    await app.user.click(await button(en.common.create));
    await tick(300);
    if (screen.queryByRole('button', { name: en.common.create })) {
      await app.user.click(await button(en.common.create));
    }
    await heading(fill(sets.copyName, { name: 'Cashier' }));
    const used = server.sent(POST).map((c) => c.headers['Idempotency-Key']);
    expect(used.length).toBeGreaterThanOrEqual(2);
    expect(new Set(used).size).toBe(1);
    expect(server.sets).toHaveLength(4);
  });

  it('a double click creates once', async () => {
    const server = new FakeServer();
    const gate = server.hold(POST);
    const app = open(server, `/permission-sets/new?copy=${CASHIER}`);
    const create = await button(en.common.create);
    await app.user.dblClick(create);
    await app.user.keyboard('{Enter}');
    expect(gate.arrived()).toBe(1);
    await gate.release();
    expect(server.sent(POST)).toHaveLength(1);
  });

  it('a changed name gets a new key; a taken name is said at the field and input stays', async () => {
    const server = new FakeServer();
    const app = open(server, `/permission-sets/new?copy=${CASHIER}`);
    const input = await nameField<HTMLInputElement>();
    await app.user.clear(input);
    await app.user.type(input, 'helper');
    await app.user.click(await box('sales.discount'));
    await app.user.click(await button(en.common.create));
    await text(en.errors.problem.permission_set_name_taken);
    expect(input.value).toBe('helper');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    await waitFor(() => expect(document.activeElement).toBe(input));
    expect(((await box('sales.discount')) as HTMLInputElement).checked).toBe(true);
    await app.user.type(input, ' two');
    await app.user.click(await button(en.common.create));
    await heading('helper two');
    const used = server.sent(POST).map((c) => c.headers['Idempotency-Key']);
    expect(new Set(used).size).toBe(2);
  });
});

// ---------------------------------------------------------------- list and create

describe('P1-27 list and create', () => {
  it('shows each set and follows every page', async () => {
    const server = new FakeServer();
    server.pageSize = 1;
    const app = open(server, '/permission-sets');
    for (const name of ['Cashier', 'Owner', 'Helper']) await link(new RegExp(name));
    await app.user.click(await link(/Helper/));
    await heading('Helper');
    expect(app.router.state.location.pathname).toBe(at(HELPER));
  });

  it('can try again after the connection fails', async () => {
    const server = new FakeServer();
    server.drop('GET /permission-sets', { times: 3 });
    const app = open(server, '/permission-sets');
    await text(en.shell.offlineTitle);
    await app.user.click(await button(en.common.retry));
    expect(await link(/Cashier/)).toBeTruthy();
  });

  it('creates an empty-named set only after a name is typed', async () => {
    const server = new FakeServer();
    const app = open(server, '/permission-sets');
    await app.user.click(await link(sets.add));
    await app.user.click(await button(en.common.create));
    await tick();
    expect(server.writes()).toEqual([]);
    expect((await nameField()).getAttribute('aria-invalid')).toBe('true');
    await app.user.type(await nameField(), '  Night staff  ');
    await app.user.click(await box('sessions.manage'));
    await app.user.click(await button(en.common.create));
    await heading('Night staff');
    expect(server.sent(POST)[0]!.body).toEqual({
      name: 'Night staff',
      permissions: ['sessions.manage'],
    });
  });

  it('a set deleted meanwhile is said to be gone', async () => {
    const server = new FakeServer();
    open(server, at(uuid(99)));
    expect(await text(sets.gone)).toBeTruthy();
  });
});

// ---------------------------------------------------------------- edit and confirmation

describe('P1-27 edit and confirm', () => {
  it('asks first, showing what changes and who is affected; cancel and Escape send nothing', async () => {
    const server = new FakeServer();
    const app = open(server, at(CASHIER));
    await app.user.click(await box('sales.discount'));
    await app.user.click(await box('sales.create'));
    await save(app.user);
    const inDialog = await dialog();
    await inDialog.findByText(fill(sets.affected, { count: 1 }));
    expect(inDialog.getByText(fill(sets.saveConfirm, { name: 'Cashier' }))).toBeTruthy();
    const added = inDialog.getByText(sets.adding).parentElement!;
    const removed = inDialog.getByText(sets.removing).parentElement!;
    expect(added.textContent).toContain(describeKey('sales.discount'));
    expect(removed.textContent).toContain(describeKey('sales.create'));
    await app.user.click(inDialog.getByRole('button', { name: en.common.cancel }));
    await noDialog();
    await save(app.user);
    await dialog();
    await app.user.keyboard('{Escape}');
    await noDialog();
    expect(server.writes()).toEqual([]);
    expect(((await box('sales.discount')) as HTMLInputElement).checked).toBe(true);
    await save(app.user);
    await confirm(app.user);
    await text(sets.saved);
    expect(server.sent(PATCH)).toHaveLength(1);
    expect(server.sent(PATCH)[0]!.body).toEqual({
      version: 1,
      permissions: ['branches.view', 'sales.discount'],
    });
  });

  it('a rename sends only the name', async () => {
    const server = new FakeServer();
    const app = open(server, at(CASHIER));
    await app.user.type(await nameField(), ' 2');
    await save(app.user);
    await confirm(app.user);
    await text(sets.saved);
    expect(server.sent(PATCH)[0]!.body).toEqual({ version: 1, name: 'Cashier 2' });
    await heading('Cashier 2');
  });

  it('counts disabled operators and warns when the signed-in one is affected', async () => {
    const server = new FakeServer();
    server.operators.push({
      ...server.make(uuid(3), 'cora', 'Cora', [{ permissionSetId: CASHIER }]),
      status: 'disabled',
    });
    server.operators[0] = server.make(ANA, 'ana', 'Ana', [
      { permissionSetId: OWNER },
      { permissionSetId: CASHIER },
    ]);
    const app = open(server, at(CASHIER));
    await app.user.click(await box('sales.discount'));
    await save(app.user);
    const inDialog = await dialog();
    await inDialog.findByText(fill(sets.affected, { count: 3 }));
    expect(inDialog.getByText(sets.includesYou)).toBeTruthy();
  });

  it('asks the number again when the dialog opens', async () => {
    const server = new FakeServer();
    const app = open(server, at(CASHIER));
    await app.user.click(await box('sales.discount'));
    await (await usedBy()).findByRole('link', { name: /Ben/ });
    server.operators.push(
      server.make(uuid(3), 'cora', 'Cora', [{ permissionSetId: CASHIER, branchId: MNL }]),
    );
    await save(app.user);
    expect(await (await dialog()).findByText(fill(sets.affected, { count: 2 }))).toBeTruthy();
  });

  it('a double click on confirm saves once', async () => {
    const server = new FakeServer();
    const gate = server.hold(PATCH);
    const app = open(server, at(CASHIER));
    await app.user.click(await box('sales.discount'));
    await save(app.user);
    const inDialog = await dialog();
    await inDialog.findByText(fill(sets.affected, { count: 1 }));
    await app.user.dblClick(inDialog.getByRole('button', { name: en.common.confirm }));
    await save(app.user).catch(() => undefined);
    await tick();
    expect(gate.arrived()).toBe(1);
    await gate.release();
    expect(server.sent(PATCH)).toHaveLength(1);
  });

  // P1-37: a save now carries a key, so api-client may send it again: three attempts in all.
  async function tickAndSave() {
    const server = new FakeServer();
    const app = open(server, at(CASHIER));
    await app.user.click(await box('sales.discount'));
    return {
      server,
      app,
      send: async () => {
        await save(app.user);
        await confirm(app.user);
      },
    };
  }
  const WANTED = ['branches.view', 'sales.create', 'sales.discount'];

  it.each([false, true])(
    'rule-11 one lost answer to a save (saved: %s) is resent with the same key and saves once',
    async (apply) => {
      const { server, send } = await tickAndSave();
      server.drop(PATCH, { apply, times: 1 });
      await send();
      await text(sets.saved);
      await tick(1500);
      expect(server.sent(PATCH)).toHaveLength(2);
      const used = keys(server, PATCH);
      expect(used[0]).toMatch(UUID);
      expect(used[1]).toBe(used[0]);
      expect(server.sent(PATCH)[1]!.body).toEqual(server.sent(PATCH)[0]!.body);
      expect(server.effects).toEqual([PATCH]);
      expect(server.set(CASHIER)).toMatchObject({ version: 2, permissions: WANTED });
      expect(page()).not.toContain(en.operators.retrySafe);
    },
  );

  it('rule-11 a save that is never answered stops after three tries, claims nothing, and a second press repeats the key', async () => {
    const { server, send } = await tickAndSave();
    server.drop(PATCH, { times: 3 });
    await send();
    await text(en.operators.retrySafe);
    await tick(1500);
    expect(server.sent(PATCH)).toHaveLength(3);
    expect(page()).not.toContain(sets.saved);
    expect(server.effects).toEqual([]);
    expect(((await box('sales.discount')) as HTMLInputElement).checked).toBe(true);
    await send();
    await text(sets.saved);
    const used = keys(server, PATCH);
    expect(used).toHaveLength(4);
    expect(new Set(used).size).toBe(1);
    expect(server.effects).toEqual([PATCH]);
  }, 15_000);

  it('rule-11 a save that was made but never answered changes the set once and claims nothing', async () => {
    const { server, send } = await tickAndSave();
    server.drop(PATCH, { apply: true, times: 3 });
    await send();
    await text(en.operators.retrySafe);
    await tick(1500);
    expect(server.sent(PATCH)).toHaveLength(3);
    expect(new Set(keys(server, PATCH)).size).toBe(1);
    expect(server.effects).toEqual([PATCH]);
    expect(server.set(CASHIER)).toMatchObject({ version: 2, permissions: WANTED });
    expect(page()).not.toContain(sets.saved);
    expect(((await box('sales.discount')) as HTMLInputElement).checked).toBe(true);
  }, 15_000);

  it('another edit after a lost answer gets a new key', async () => {
    const { server, app, send } = await tickAndSave();
    server.drop(PATCH, { times: 3 });
    await send();
    await text(en.operators.retrySafe);
    await app.user.click(await box('payments.take'));
    await send();
    await text(sets.saved);
    const used = keys(server, PATCH);
    expect(used).toHaveLength(4);
    expect(used[3]).not.toBe(used[0]);
    expect(server.effects).toEqual([PATCH]);
  }, 15_000);

  it('a taken name is said at the field and the edits stay', async () => {
    const server = new FakeServer();
    const app = open(server, at(CASHIER));
    const input = await nameField<HTMLInputElement>();
    await app.user.clear(input);
    await app.user.type(input, 'Helper');
    await app.user.click(await box('sales.discount'));
    await save(app.user);
    await confirm(app.user);
    await text(en.errors.problem.permission_set_name_taken);
    expect(input.value).toBe('Helper');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(((await box('sales.discount')) as HTMLInputElement).checked).toBe(true);
  });

  it('does not let a set given for one branch take an organization permission', async () => {
    const server = new FakeServer();
    const app = open(server, at(CASHIER));
    const locked = await box('operators.manage');
    await (await usedBy()).findByRole('link', { name: /Ben/ });
    await app.user.click(locked);
    expect((locked as HTMLInputElement).checked).toBe(false);
    expect(locked.getAttribute('aria-disabled')).toBe('true');
    expect(await text(sets.singleBranch)).toBeTruthy();
  });

  it('does not let the operator add what they do not hold', async () => {
    const server = new FakeServer(
      grants('operators.view', 'permission_sets.manage', 'branches.view', 'sales.create'),
    );
    const app = open(server, at(CASHIER));
    const locked = await box('backups.manage');
    await app.user.click(locked);
    expect((locked as HTMLInputElement).checked).toBe(false);
    expect(locked.getAttribute('aria-disabled')).toBe('true');
    expect(locked.getAttribute('aria-describedby')).toBeTruthy();
    noButton(sets.discard);
  });
});

// ---------------------------------------------------------------- 409 and reload

async function reload(user: User) {
  await user.click(await button(en.common.reload));
  await waitFor(() => noButton(en.common.reload));
}
const checked = async (key: string) => ((await box(key)) as HTMLInputElement).checked;

describe('P1-27 a 409 keeps the typing, and a reload never undoes another admin', () => {
  async function refusedSave() {
    const server = new FakeServer();
    const app = open(server, at(CASHIER));
    const input = await nameField<HTMLInputElement>();
    await app.user.type(input, ' night');
    await app.user.click(await box('sales.discount'));
    // Another admin removes one permission and adds another before this save arrives.
    server.change(CASHIER, { permissions: ['sales.create', 'payments.take'] });
    await save(app.user);
    await confirm(app.user);
    await button(en.common.reload);
    return { server, app, input };
  }

  it('keeps the typed name and ticks, and sends nothing more until reloaded', async () => {
    const { server, app, input } = await refusedSave();
    expect(input.value).toBe('Cashier night');
    expect(await checked('sales.discount')).toBe(true);
    await save(app.user);
    await tick();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(server.sent(PATCH)).toHaveLength(1);
  });

  it('after the reload the removed stays removed and the added stays', async () => {
    const { server, app, input } = await refusedSave();
    await reload(app.user);
    expect(input.value).toBe('Cashier night');
    expect(await checked('branches.view')).toBe(false);
    expect(await checked('payments.take')).toBe(true);
    expect(await checked('sales.discount')).toBe(true);
    await save(app.user);
    await confirm(app.user);
    await text(sets.saved);
    const sent = server.sent(PATCH).at(-1)!.body!;
    expect(sent.version).toBe(2);
    expect([...(sent.permissions as string[])].sort()).toEqual([
      'payments.take',
      'sales.create',
      'sales.discount',
    ]);
    expect(sent.name).toBe('Cashier night');
  });

  it('a rename only keeps the other admin permissions and does not send a list', async () => {
    const server = new FakeServer();
    const app = open(server, at(CASHIER));
    await app.user.type(await nameField(), ' 2');
    server.change(CASHIER, { permissions: ['payments.take'] });
    await save(app.user);
    await confirm(app.user);
    await reload(app.user);
    await save(app.user);
    await confirm(app.user);
    await text(sets.saved);
    expect(server.sent(PATCH).at(-1)!.body).toEqual({ version: 2, name: 'Cashier 2' });
    expect(server.set(CASHIER).permissions).toEqual(['payments.take']);
  });

  it('a change of permissions only does not undo another admin rename', async () => {
    const server = new FakeServer();
    const app = open(server, at(CASHIER));
    await app.user.click(await box('sales.discount'));
    server.change(CASHIER, { name: 'Front desk' });
    await save(app.user);
    await confirm(app.user);
    await reload(app.user);
    await save(app.user);
    await confirm(app.user);
    await text(sets.saved);
    expect(server.sent(PATCH).at(-1)!.body).not.toHaveProperty('name');
    expect(server.set(CASHIER).name).toBe('Front desk');
  });

  it('a change found in the background blocks saving and closes an open confirmation', async () => {
    const server = new FakeServer();
    const app = open(server, at(CASHIER));
    await app.user.click(await box('sales.discount'));
    await save(app.user);
    await dialog();
    server.change(CASHIER, { permissions: ['sales.create'] });
    await focusWindow();
    await noDialog();
    await button(en.common.reload);
    await save(app.user);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(server.writes()).toEqual([]);
    await reload(app.user);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(await checked('branches.view')).toBe(false);
    expect(await checked('sales.discount')).toBe(true);
  });

  it('a failed reload keeps the edit and still blocks saving', async () => {
    const { server, app, input } = await refusedSave();
    server.drop(`GET /permission-sets/${CASHIER}`);
    await app.user.click(await button(en.common.reload));
    await text(en.errors.network);
    expect(input.value).toBe('Cashier night');
    await save(app.user);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(server.sent(PATCH)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- delete

describe('P1-27 delete', () => {
  it('asks first; cancel and Escape send nothing; confirm sends the version', async () => {
    const server = new FakeServer();
    server.change(HELPER, { name: 'Helper' });
    const app = open(server, at(HELPER));
    await app.user.click(await button(en.common.delete));
    let inDialog = await dialog();
    expect(inDialog.getByText(sets.deleteConfirm)).toBeTruthy();
    expect(inDialog.getByText('Helper')).toBeTruthy();
    await app.user.click(inDialog.getByRole('button', { name: en.common.cancel }));
    await noDialog();
    await app.user.click(await button(en.common.delete));
    await app.user.keyboard('{Escape}');
    await noDialog();
    expect(server.writes()).toEqual([]);
    await app.user.click(await button(en.common.delete));
    inDialog = await dialog();
    await app.user.click(inDialog.getByRole('button', { name: en.common.delete }));
    await text(sets.deleted);
    expect(server.sent(DELETE)).toHaveLength(1);
    expect(server.sent(DELETE)[0]!.query.get('version')).toBe('2');
    expect(app.router.state.location.pathname).toBe('/permission-sets');
    noLink(/Helper/);
  });

  it('a set in use cannot be deleted and says why, also when only a disabled operator has it', async () => {
    const server = new FakeServer();
    server.operators.push({
      ...server.make(uuid(3), 'cora', 'Cora', [{ permissionSetId: HELPER }]),
      status: 'disabled',
    });
    const app = open(server, at(HELPER));
    await (await usedBy()).findByRole('link', { name: /Cora/ });
    await app.user.click(await button(en.common.delete));
    await tick();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(await text(sets.inUse)).toBeTruthy();
    expect(server.writes()).toEqual([]);
  });

  it('given to someone meanwhile: says so and shows who', async () => {
    const server = new FakeServer();
    const app = open(server, at(HELPER));
    await app.user.click(await button(en.common.delete));
    server.operators.push(server.make(uuid(3), 'cora', 'Cora', [{ permissionSetId: HELPER }]));
    const inDialog = await dialog();
    await app.user.click(inDialog.getByRole('button', { name: en.common.delete }));
    expect(await text(sets.inUse)).toBeTruthy();
    await app.user.keyboard('{Escape}');
    await noDialog();
    await (await usedBy()).findByRole('link', { name: /Cora/ });
    expect(server.set(HELPER)).toBeTruthy();
    expect(page()).not.toContain(sets.deleted);
  });

  it('409 stale: nothing is deleted until the latest set is loaded', async () => {
    const server = new FakeServer();
    const app = open(server, at(HELPER));
    await app.user.click(await button(en.common.delete));
    server.change(HELPER, { name: 'Runner' });
    const inDialog = await dialog();
    await app.user.click(inDialog.getByRole('button', { name: en.common.delete }));
    await inDialog.findByRole('button', { name: en.common.reload });
    await app.user.click(inDialog.getByRole('button', { name: en.common.delete }));
    await tick();
    expect(server.sent(DELETE)).toHaveLength(1);
    await app.user.click(inDialog.getByRole('button', { name: en.common.reload }));
    await inDialog.findByText(fill(sets.currentName, { name: 'Runner' }));
    await app.user.click(inDialog.getByRole('button', { name: en.common.delete }));
    await text(sets.deleted);
    expect(server.sent(DELETE).at(-1)!.query.get('version')).toBe('2');
  });

  // P1-37: a delete now carries a key, so api-client may send it again: three attempts in all.
  async function confirmDelete() {
    const server = new FakeServer();
    const app = open(server, at(HELPER));
    await app.user.click(await button(en.common.delete));
    return {
      server,
      app,
      send: async () =>
        app.user.click((await dialog()).getByRole('button', { name: en.common.delete })),
    };
  }

  it.each([false, true])(
    'rule-11 one lost answer to a delete (deleted: %s) is resent with the same key and deletes once',
    async (apply) => {
      const { server, app, send } = await confirmDelete();
      server.drop(DELETE, { apply, times: 1 });
      await send();
      await text(sets.deleted);
      await tick(1500);
      expect(server.sent(DELETE)).toHaveLength(2);
      const used = keys(server, DELETE);
      expect(used[0]).toMatch(UUID);
      expect(used[1]).toBe(used[0]);
      expect(server.sent(DELETE).map((c) => c.query.get('version'))).toEqual(['1', '1']);
      expect(server.effects).toEqual([DELETE]);
      expect(server.set(HELPER)).toBeUndefined();
      expect(app.router.state.location.pathname).toBe('/permission-sets');
    },
  );

  it('rule-11 a delete that is never answered stops after three tries, claims nothing, and a second press repeats the key', async () => {
    const { server, send } = await confirmDelete();
    server.drop(DELETE, { times: 3 });
    await send();
    await text(en.operators.retrySafe);
    await tick(1500);
    expect(server.sent(DELETE)).toHaveLength(3);
    expect(page()).not.toContain(sets.deleted);
    expect(server.effects).toEqual([]);
    await send();
    await text(sets.deleted);
    const used = keys(server, DELETE);
    expect(used).toHaveLength(4);
    expect(new Set(used).size).toBe(1);
    expect(server.effects).toEqual([DELETE]);
  }, 15_000);

  it('rule-11 a delete that was made but never answered deletes once and says the set is gone', async () => {
    const { server, send } = await confirmDelete();
    server.drop(DELETE, { apply: true, times: 3 });
    await send();
    await text(sets.gone);
    await tick(1500);
    expect(server.sent(DELETE)).toHaveLength(3);
    expect(new Set(keys(server, DELETE)).size).toBe(1);
    expect(server.effects).toEqual([DELETE]);
    expect(page()).not.toContain(sets.deleted);
  }, 15_000);
});

// ---------------------------------------------------------------- permissions and 403

describe('P1-27 hidden actions and 403', () => {
  it('without permission_sets.manage there is nothing to change anything with', async () => {
    const server = new FakeServer(grants('operators.view', 'operators.manage'));
    const app = open(server, '/permission-sets');
    await link(/Cashier/);
    noLink(sets.add);
    await app.user.click(await link(/Helper/));
    await heading('Helper');
    await text(sets.viewOnly);
    noLink(sets.duplicate);
    noButton(en.common.delete);
    noButton(sets.save);
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it.each(['/permission-sets/new', `/permission-sets/new?copy=${CASHIER}`])(
    'the address %s without permission_sets.manage shows no form',
    async (path) => {
      const server = new FakeServer(grants('operators.view'));
      open(server, path);
      await text(en.shell.noPermissionTitle);
      expect(screen.queryByRole('textbox')).toBeNull();
      noButton(en.common.create);
    },
  );

  it.each(['/permission-sets', '/permission-sets/new', at(CASHIER)])(
    'without operators.view %s asks the server for nothing',
    async (path) => {
      const server = new FakeServer(grants('permission_sets.manage'));
      open(server, path);
      await text(en.shell.noPermissionTitle);
      await tick();
      expect(server.calls.filter((c) => !c.path.startsWith('/auth/'))).toEqual([]);
    },
  );

  it.each([
    ['cannot_grant_permission', en.errors.problem.cannot_grant_permission],
    ['target_outranks_caller', en.errors.problem.target_outranks_caller],
    ['owner_required', en.errors.problem.owner_required],
  ])('403 %s on save is explained and the edits stay', async (code, message) => {
    const server = new FakeServer();
    server.fail(PATCH, problem(403, code));
    const app = open(server, at(CASHIER));
    await app.user.click(await box('sales.discount'));
    await save(app.user);
    await confirm(app.user);
    await text(message);
    expect(await checked('sales.discount')).toBe(true);
    expect(page()).not.toContain(sets.saved);
  });

  it('a save refused because the permission was just taken away says so', async () => {
    const server = new FakeServer();
    const app = open(server, at(CASHIER));
    await app.user.click(await box('sales.discount'));
    await save(app.user);
    server.me.permissions = grants('operators.view', 'branches.view');
    await confirm(app.user);
    await text(sets.viewOnly);
    expect(page()).not.toContain(sets.saved);
    expect(screen.queryByRole('checkbox')).toBeNull();
    // The operator pressed Save and confirmed: they must be told it was refused.
    expect(await text(en.errors.problem.forbidden)).toBeTruthy();
  });

  it('a delete refused because the permission was just taken away says so', async () => {
    const server = new FakeServer();
    const app = open(server, at(HELPER));
    await app.user.click(await button(en.common.delete));
    server.me.permissions = grants('operators.view');
    await app.user.click((await dialog()).getByRole('button', { name: en.common.delete }));
    await text(sets.viewOnly);
    await noDialog();
    expect(page()).not.toContain(sets.deleted);
    expect(await text(en.errors.problem.forbidden)).toBeTruthy();
  });
});

// ---------------------------------------------------------------- sign-out and operator switch

describe('P1-27 nothing stays after sign-out or another operator', () => {
  async function signOut(app: ReturnType<typeof open>) {
    await act(async () => {
      await app.auth.logout();
    });
    await button(en.auth.signIn);
  }

  it.each(['/permission-sets', at(CASHIER), `/permission-sets/new?copy=${CASHIER}`])(
    'after signing out %s shows no set and no operator',
    async (path) => {
      const server = new FakeServer();
      const app = open(server, path);
      await screen.findByDisplayValue(/Cashier/).catch(() => link(/Cashier/));
      await signOut(app);
      expect(page()).not.toContain('Cashier');
      expect(page()).not.toContain('Ben');
      expect(screen.queryByRole('textbox', { name: sets.name })).toBeNull();
    },
  );

  it('an answer that arrives after sign-out shows nothing and moves nowhere', async () => {
    const server = new FakeServer();
    const gate = server.hold(POST);
    const app = open(server, `/permission-sets/new?copy=${CASHIER}`);
    await app.user.click(await button(en.common.create));
    await signOut(app);
    const before = app.router.state.location.pathname;
    await gate.release();
    expect(app.router.state.location.pathname).toBe(before);
    expect(page()).not.toContain('Cashier');
    expect(page()).not.toContain(sets.created);
  });

  it('the next operator sees none of the previous one: no draft, list or notice', async () => {
    const server = new FakeServer();
    const app = open(server, at(CASHIER));
    await app.user.click(await box('sales.discount'));
    await app.user.type(await nameField(), ' secret draft');
    await (await usedBy()).findByRole('link', { name: /Ben/ });
    await signOut(app);
    server.me = { id: BEN, username: 'ben', permissions: grants('operators.view') };
    server.sets = server.sets.map((s) => (s.id === CASHIER ? { ...s, name: 'Till' } : s));
    server.operators = [];
    await app.user.type(await nameFieldFor(en.auth.username), 'ben');
    await app.user.type(await nameFieldFor(en.auth.password), 'whatever-password');
    await app.user.click(await button(en.auth.signIn));
    await waitFor(() => noButton(en.auth.signIn));
    await act(async () => {
      await app.router.navigate(at(CASHIER));
    });
    await heading('Till');
    await text(sets.viewOnly);
    expect(page()).not.toContain('secret draft');
    expect(page()).not.toContain('Ben');
    expect(screen.queryByRole('checkbox')).toBeNull();
  });
});
const nameFieldFor = (label: string) => screen.findByLabelText(label, { selector: 'input' });

// ---------------------------------------------------------------- accessibility

describe('P1-27 accessibility', () => {
  it.each(['en', 'fil'] as const)(
    'has no violations on any screen or dialog (%s)',
    async (lang) => {
      localStorage.setItem('club.language', lang);
      const strings = resources[lang];
      const own = strings.permissionSets;
      const server = new FakeServer(
        grants(...PERMISSION_KEYS.filter((key) => key !== 'backups.manage')),
      );
      const app = open(server, '/permission-sets');
      await link(/Cashier/);
      await expectAccessible();
      await app.user.click(await link(/Cashier/));
      await box('sales.discount', lang);
      await expectAccessible();
      await app.user.click(await box('sales.discount', lang));
      await app.user.click(await button(own.save));
      await dialog();
      await expectAccessible();
      await app.user.keyboard('{Escape}');
      await noDialog();
      // Focus is given back to where it was.
      expect(document.activeElement).toBe(await button(own.save));
      await act(async () => {
        await app.router.navigate(at(OWNER));
      });
      await heading('Owner');
      await expectAccessible();
      await act(async () => {
        await app.router.navigate(at(HELPER));
      });
      await app.user.click(await button(strings.common.delete));
      await dialog();
      await expectAccessible();
      await app.user.keyboard('{Escape}');
      await noDialog();
      await act(async () => {
        await app.router.navigate('/permission-sets/new');
      });
      await app.user.click(await button(strings.common.create));
      await expectAccessible();
    },
    60_000,
  );

  it('a permission can be ticked with the keyboard alone', async () => {
    const server = new FakeServer();
    const app = open(server, at(HELPER));
    const first = await box('organization.view');
    act(() => first.focus());
    await app.user.keyboard(' ');
    expect((first as HTMLInputElement).checked).toBe(true);
  });
});

// ---------------------------------------------------------------- P1-37

describe('P1-37 the set screen reads one set and its users', () => {
  it('asks only for this set and its users, never for every operator or set', async () => {
    const server = new FakeServer();
    open(server, at(CASHIER));
    await (await usedBy()).findByRole('link', { name: /Ben/ });
    await tick();
    expect(server.sent(`GET /permission-sets/${CASHIER}`).length).toBeGreaterThan(0);
    expect(server.sent(`GET /permission-sets/${CASHIER}/operators`).length).toBeGreaterThan(0);
    expect(server.sent('GET /operators')).toEqual([]);
    expect(server.sent('GET /permission-sets')).toEqual([]);
  });

  it('a save and a delete from the set screen never load every operator', async () => {
    const server = new FakeServer();
    const app = open(server, at(HELPER));
    await app.user.click(await box('sales.discount'));
    await save(app.user);
    await confirm(app.user);
    await text(sets.saved);
    expect(server.sent('GET /operators')).toEqual([]);
  });

  it('follows every page of users', async () => {
    const server = new FakeServer();
    server.pageSize = 1;
    server.operators.push(
      server.make(uuid(3), 'cora', 'Cora', [{ permissionSetId: CASHIER }]),
      server.make(uuid(4), 'dan', 'Dan', [{ permissionSetId: CASHIER, branchId: CEB }]),
    );
    open(server, at(CASHIER));
    const region = await usedBy();
    await region.findByRole('link', { name: /Dan/ });
    expect(region.getAllByRole('link')).toHaveLength(3);
    const asked = server.sent(`GET /permission-sets/${CASHIER}/operators`);
    expect(asked.map((c) => c.query.get('cursor'))).toEqual([null, '1', '2']);
  });

  it('a set that disappears while open is said to be gone, with nothing left to press', async () => {
    const server = new FakeServer();
    open(server, at(HELPER));
    await box('sales.discount');
    server.sets = server.sets.filter((other) => other.id !== HELPER);
    await focusWindow();
    await text(sets.gone);
    expect(screen.queryByRole('checkbox')).toBeNull();
    noButton(en.common.delete);
    noButton(sets.save);
  });
});

describe('P1-37 names without invisible characters on the set screens', () => {
  const refused: [string, string][] = [
    ['a zero-width space', 'Night\u200bstaff'],
    ['an emoji with a joiner', 'Night \u{1F468}\u200d\u{1F469}'],
    ['an emoji with a variation selector', 'Night \u2764\ufe0f'],
  ];
  const strings = (language: Language) => resources[language];

  describe.each(['en', 'fil'] as const)('%s', (language) => {
    it.each(refused)('rule-10 refuses %s on create and sends nothing', async (_what, name) => {
      localStorage.setItem('club.language', language);
      const server = new FakeServer();
      const app = open(server, '/permission-sets/new');
      const field = await nameField<HTMLInputElement>(strings(language).permissionSets.name);
      await app.user.click(field);
      await app.user.paste(name);
      await app.user.click(await button(strings(language).common.create));
      await text(strings(language).errors.nameCharacters);
      expect(field.getAttribute('aria-invalid')).toBe('true');
      expect(server.writes()).toEqual([]);
    });

    it.each(refused)('rule-10 refuses %s on rename and sends nothing', async (_what, name) => {
      localStorage.setItem('club.language', language);
      const server = new FakeServer();
      const app = open(server, at(CASHIER));
      const field = await nameField<HTMLInputElement>(strings(language).permissionSets.name);
      await app.user.clear(field);
      await app.user.paste(name);
      await app.user.click(await button(strings(language).permissionSets.save));
      await text(strings(language).errors.nameCharacters);
      expect(field.getAttribute('aria-invalid')).toBe('true');
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(server.writes()).toEqual([]);
    });
  });

  it('accepts an ordinary Filipino name and an emoji without a joiner', async () => {
    const server = new FakeServer();
    const app = open(server, '/permission-sets/new');
    await app.user.click(await nameField());
    await app.user.paste('Pe\u00f1a \u{1F600}');
    await app.user.click(await button(en.common.create));
    await heading('Pe\u00f1a \u{1F600}');
    expect(server.sent(POST)[0]!.body!.name).toBe('Pe\u00f1a \u{1F600}');
  });
});
