/**
 * P1-28 acceptance tests: organization and branch screens. Written from docs/PLAN.md, the contract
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

type Organization = components['schemas']['Organization'];
type Branch = components['schemas']['Branch'];
type Grant = components['schemas']['PermissionGrant'];

const { en, fil } = resources;
const org = en.organization;
const fill = (value: string, values: Record<string, string>) =>
  value.replace(/\{\{(\w+)\}\}/g, (_, key: string) => values[key] ?? '');

// ---------------------------------------------------------------- fake server, per the contract

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ANA = uuid(1);
const MNL = uuid(21);
const CEB = uuid(22);
const DVO = uuid(23);

const grants = (...keys: PermissionKey[]): Grant[] =>
  keys.map((permission) => ({ permission, allBranches: true }));
const everything = grants(...PERMISSION_KEYS);

interface Call {
  method: string;
  path: string;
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

/** What GET /time-zones answers. */
const TIME_ZONES = [
  'Asia/Ho_Chi_Minh',
  'Asia/Kathmandu',
  'Asia/Kolkata',
  'Asia/Manila',
  'Asia/Tokyo',
  'Europe/Kyiv',
  'UTC',
];

class FakeServer {
  calls: Call[] = [];
  organization: Organization = {
    id: uuid(500),
    name: 'Club',
    currency: 'PHP',
    timeZone: 'Asia/Manila',
    defaultLocale: 'en-PH',
    version: 1,
  };
  branches: Branch[] = [
    { id: CEB, code: 'CEB', name: 'Cebu', status: 'active', version: 1 },
    { id: MNL, code: 'MNL', name: 'Manila', status: 'active', version: 1 },
  ];
  permissions: Grant[];
  /** Branches the signed-in operator has an assignment in; `all` means an all-branches one. */
  assigned: 'all' | string[] = 'all';
  /** Branches the signed-in operator is assigned to, for the auth_version bump on archive. */
  holds = new Set<string>();
  signedIn = true;
  /** Access tokens of an older auth_version answer 401; refresh gives a new one. */
  authVersion = 1;
  expired = 0;
  #tokens = 0;
  #idempotent = new Map<string, { body: string; answer: Answer }>();
  #rules: { line: string; times: number; run: (apply: () => Answer) => Promise<Answer> }[] = [];

  constructor(permissions: Grant[] = everything) {
    this.permissions = permissions;
  }

  branch(id: string) {
    return this.branches.find((b) => b.id === id)!;
  }
  /** Another administrator changes a branch. */
  change(id: string, over: Partial<Branch>) {
    this.branches = this.branches.map((b) =>
      b.id === id ? { ...b, ...over, version: b.version + 1 } : b,
    );
    return this.branch(id);
  }
  changeOrganization(over: Partial<Organization>) {
    this.organization = { ...this.organization, ...over, version: this.organization.version + 1 };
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

  #token() {
    this.#tokens += 1;
    const payload = btoa(JSON.stringify({ sid: 's1', n: this.#tokens, av: this.authVersion }));
    return { accessToken: `h.${payload}.s`, accessTokenExpiresAt: '2030-01-01T00:00:00Z' };
  }

  #profile() {
    const { name, currency, timeZone, defaultLocale } = this.organization;
    return {
      id: ANA,
      username: 'ana',
      displayName: 'Ana',
      mustChangePassword: false,
      sessionId: 's1',
      organization: { name, currency, timeZone, defaultLocale },
      branches: this.branches.filter(
        (b) => this.assigned === 'all' || this.assigned.includes(b.id),
      ),
      permissions: this.permissions,
    };
  }

  #may(permission: string, branchId?: string) {
    return this.permissions.some(
      (g) =>
        g.permission === permission &&
        (g.allBranches || (branchId !== undefined && (g.branchIds ?? []).includes(branchId))),
    );
  }

  #handle(call: Call): Answer {
    const line = `${call.method} ${call.path}`;
    if (line === 'POST /auth/refresh') {
      return this.signedIn
        ? { status: 200, body: this.#token() }
        : problem(401, 'refresh_token_invalid');
    }
    if (!this.signedIn) return problem(401, 'unauthenticated');
    const bearer = Object.entries(call.headers).find(([k]) => k.toLowerCase() === 'authorization');
    const claims = JSON.parse(atob(bearer![1].split('.')[1]!)) as { av: number };
    if (claims.av !== this.authVersion) {
      this.expired += 1;
      return problem(401, 'unauthenticated');
    }
    if (line === 'GET /auth/me') return { status: 200, body: this.#profile() };

    if (line === 'GET /organization') {
      return this.#may('organization.view')
        ? { status: 200, body: this.organization }
        : problem(403, 'forbidden');
    }
    if (line === 'GET /time-zones') {
      return this.#may('organization.view')
        ? { status: 200, body: { timeZones: TIME_ZONES } }
        : problem(403, 'forbidden');
    }
    if (line === 'PATCH /organization') {
      if (!this.#may('organization.manage')) return problem(403, 'forbidden');
      const { version, ...over } = call.body as { version: number } & Partial<Organization>;
      const unknown = Object.keys(over).filter(
        (k) => !['name', 'timeZone', 'defaultLocale'].includes(k),
      );
      if (unknown.length > 0) return problem(400, 'validation_failed');
      if (version !== this.organization.version) return problem(409, 'stale_version');
      this.changeOrganization(over);
      return { status: 200, body: this.organization };
    }
    if (line === 'GET /branches') {
      if (!this.permissions.some((g) => g.permission === 'branches.view')) {
        return problem(403, 'forbidden');
      }
      return {
        status: 200,
        body: {
          items: this.branches.filter((b) => this.#may('branches.view', b.id)),
          page: {},
        },
      };
    }
    if (line === 'POST /branches') {
      if (!this.#may('branches.manage')) return problem(403, 'forbidden');
      return this.#idempotently(call, () => {
        const { code, name } = call.body as { code: string; name: string };
        if (this.branches.some((b) => b.code === code)) return problem(409, 'branch_code_taken');
        const created: Branch = {
          id: uuid(100 + this.branches.length),
          code,
          name,
          status: 'active',
          version: 1,
        };
        this.branches = [...this.branches, created];
        return { status: 201, body: created };
      });
    }
    const archive = /^\/branches\/([^/]+)\/archive$/.exec(call.path);
    if (archive) {
      const id = archive[1]!;
      if (!this.#may('branches.manage')) return problem(403, 'forbidden');
      return this.#idempotently(call, () => {
        const target = this.branches.find((b) => b.id === id);
        if (!target) return problem(404, 'not_found');
        if (call.body!.version !== target.version) return problem(409, 'stale_version');
        if (target.status === 'archived') return problem(409, 'branch_already_archived');
        if (this.branches.filter((b) => b.status === 'active').length === 1) {
          return problem(409, 'last_branch_required');
        }
        const changed = this.change(id, { status: 'archived' });
        // Holders of the branch get a new auth_version, and it grants nothing from now on.
        if (this.holds.has(id)) {
          this.authVersion += 1;
          this.permissions = this.permissions.map((g) =>
            g.allBranches ? g : { ...g, branchIds: (g.branchIds ?? []).filter((b) => b !== id) },
          );
        }
        return { status: 200, body: changed };
      });
    }
    const one = /^\/branches\/([^/]+)$/.exec(call.path);
    if (one && call.method === 'PATCH') {
      const id = one[1]!;
      if (!this.#may('branches.manage', id)) return problem(403, 'forbidden');
      const target = this.branches.find((b) => b.id === id);
      if (!target) return problem(404, 'not_found');
      if (call.body!.version !== target.version) return problem(409, 'stale_version');
      return { status: 200, body: this.change(id, { name: call.body!.name as string }) };
    }
    return problem(404, 'not_found');
  }

  #idempotently(call: Call, work: () => Answer): Answer {
    const key = call.headers['Idempotency-Key'];
    if (!key) return problem(400, 'idempotency_key_missing');
    const scope = `${call.path} ${key}`;
    const seen = this.#idempotent.get(scope);
    if (seen) {
      return seen.body === JSON.stringify(call.body)
        ? seen.answer
        : problem(422, 'idempotency_key_reused');
    }
    const answer = work();
    if (answer.status < 300) {
      this.#idempotent.set(scope, { body: JSON.stringify(call.body), answer });
    }
    return answer;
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
const input = (label: string) =>
  screen.findByLabelText<HTMLInputElement>(label, { selector: 'input' });
const noInput = (label: string) =>
  expect(screen.queryByLabelText(label, { selector: 'input' })).toBeNull();
const select = (name: string) => screen.findByRole<HTMLSelectElement>('combobox', { name });
const text = (value: string | RegExp) =>
  screen.findAllByText(value, {}, { timeout: 4000 }).then((found) => found[0]!);
const dialog = async () => within(await screen.findByRole('dialog'));
const noDialog = () => waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
const heading = (name: string) => screen.findByRole('heading', { level: 1, name });
const tick = (ms = 60) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
const page = () => document.body.textContent ?? '';

const switcher = () => select(en.shell.branchSwitcher);
const options = (element: HTMLSelectElement) =>
  Array.from(element.options).map((o) => o.textContent);
const switcherShows = (names: string[]) =>
  waitFor(async () => expect(options(await switcher()).sort()).toEqual([...names].sort()));

type User = ReturnType<typeof open>['user'];
const retype = async (user: User, field: HTMLInputElement, value: string) => {
  await user.clear(field);
  await user.type(field, value);
};
const saveOrg = async (user: User) => user.click(await button(org.saveChanges));
const saveName = async (user: User) => user.click(await button(org.saveName));
const confirmZone = async (user: User) =>
  user.click((await dialog()).getByRole('button', { name: en.common.confirm }));
const openArchive = async (user: User) => {
  await user.click(await button(org.archive));
  return dialog();
};
const confirmArchive = async (user: User) =>
  user.click((await dialog()).getByRole('button', { name: org.archive }));

async function expectAccessible() {
  const result = await axe.run(document.documentElement, {
    rules: { 'color-contrast': { enabled: false } },
  });
  expect(result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' ')}`)).toEqual(
    [],
  );
}

const at = (id: string) => `/branches/${id}`;
const PATCH_ORG = 'PATCH /organization';
const POST = 'POST /branches';
const PATCH_MNL = `PATCH /branches/${MNL}`;
const ARCHIVE_MNL = `POST /branches/${MNL}/archive`;

// ---------------------------------------------------------------- organization

describe('P1-28 organization settings can be edited', () => {
  it('saves name, time zone and language together with the version, never the currency', async () => {
    const server = new FakeServer();
    const app = open(server, '/organization');
    await retype(app.user, await input(en.common.name), 'New Club');
    await app.user.selectOptions(await select(org.timeZone), 'Asia/Tokyo');
    await app.user.selectOptions(await select(org.defaultLanguage), 'fil-PH');
    await saveOrg(app.user);
    await confirmZone(app.user);
    await waitFor(() => expect(server.sent(PATCH_ORG)).toHaveLength(1));
    expect(server.sent(PATCH_ORG)[0]!.body).toEqual({
      version: 1,
      name: 'New Club',
      timeZone: 'Asia/Tokyo',
      defaultLocale: 'fil-PH',
    });
  });

  it('adr-0017 shows the currency read-only: no control can change it', async () => {
    const server = new FakeServer();
    open(server, '/organization');
    await input(en.common.name);
    expect(await text('PHP')).toBeTruthy();
    expect(await text(org.currencyFixed)).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: org.currency })).toBeNull();
    expect(screen.queryByRole('combobox', { name: org.currency })).toBeNull();
    for (const field of document.querySelectorAll<HTMLInputElement>('input, select')) {
      expect(field.value).not.toBe('PHP');
    }
  });

  it('sends only what changed, so another field changed by someone else is not put back', async () => {
    const server = new FakeServer();
    const app = open(server, '/organization');
    await retype(app.user, await input(en.common.name), 'Mine');
    await saveOrg(app.user);
    await text(org.saved);
    expect(server.sent(PATCH_ORG)[0]!.body).toEqual({ version: 1, name: 'Mine' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('asks nothing of the server when nothing changed, or the name is empty', async () => {
    const server = new FakeServer();
    const app = open(server, '/organization');
    const name = await input(en.common.name);
    await saveOrg(app.user);
    await app.user.clear(name);
    await saveOrg(app.user);
    await tick();
    expect(server.writes()).toEqual([]);
    expect(name.getAttribute('aria-invalid')).toBe('true');
  });

  it('confirms a time zone change; cancel and Escape send nothing and keep the choice', async () => {
    const server = new FakeServer();
    const app = open(server, '/organization');
    const zone = await select(org.timeZone);
    await app.user.selectOptions(zone, 'Asia/Tokyo');
    await saveOrg(app.user);
    const inDialog = await dialog();
    expect(
      inDialog.getByText(fill(org.timeZoneConfirm, { from: 'Asia/Manila', to: 'Asia/Tokyo' })),
    ).toBeTruthy();
    await app.user.click(inDialog.getByRole('button', { name: en.common.cancel }));
    await noDialog();
    await saveOrg(app.user);
    await dialog();
    await app.user.keyboard('{Escape}');
    await noDialog();
    expect(server.writes()).toEqual([]);
    expect(zone.value).toBe('Asia/Tokyo');
    await saveOrg(app.user);
    await confirmZone(app.user);
    await text(org.saved);
    expect(server.sent(PATCH_ORG)).toHaveLength(1);
    expect(server.sent(PATCH_ORG)[0]!.body).toEqual({ version: 1, timeZone: 'Asia/Tokyo' });
  });

  it('can change the time zone to UTC', async () => {
    const server = new FakeServer();
    const app = open(server, '/organization');
    const zone = await select(org.timeZone);
    expect(options(zone)).toContain('UTC');
    await app.user.selectOptions(zone, 'UTC');
    await saveOrg(app.user);
    await confirmZone(app.user);
    await text(org.saved);
    expect(server.organization.timeZone).toBe('UTC');
  });

  // The server takes PostgreSQL's current names; browsers still list the old aliases, which it refuses.
  it.each(['Asia/Kolkata', 'Asia/Ho_Chi_Minh', 'Asia/Kathmandu', 'Europe/Kyiv'])(
    'offers %s, so that the club there can choose its time zone',
    async (name) => {
      open(new FakeServer(), '/organization');
      expect(options(await select(org.timeZone))).toContain(name);
    },
  );

  it('can change the time zone away from UTC', async () => {
    const server = new FakeServer();
    server.organization.timeZone = 'UTC';
    const app = open(server, '/organization');
    const zone = await select(org.timeZone);
    expect(zone.value).toBe('UTC');
    await app.user.selectOptions(zone, 'Asia/Manila');
    await saveOrg(app.user);
    await confirmZone(app.user);
    await text(org.saved);
    expect(server.organization.timeZone).toBe('Asia/Manila');
  });

  it('says at the field that the server refuses a time zone, and keeps the edits', async () => {
    const server = new FakeServer();
    server.fail(
      PATCH_ORG,
      problem(400, 'validation_failed', {
        errors: [{ pointer: '/timeZone', code: 'invalid_value' }],
      }),
    );
    const app = open(server, '/organization');
    const name = await input(en.common.name);
    await retype(app.user, name, 'Mine');
    const zone = await select(org.timeZone);
    await app.user.selectOptions(zone, 'Asia/Tokyo');
    await saveOrg(app.user);
    await confirmZone(app.user);
    await text(org.timeZoneRefused);
    expect(zone.getAttribute('aria-invalid')).toBe('true');
    expect(zone.value).toBe('Asia/Tokyo');
    expect(name.value).toBe('Mine');
  });

  it('409 offers a reload, keeps what was typed and does not overwrite the other change', async () => {
    const server = new FakeServer();
    const app = open(server, '/organization');
    const name = await input(en.common.name);
    await retype(app.user, name, 'Mine');
    server.changeOrganization({ defaultLocale: 'fil-PH', name: 'Theirs' });
    await saveOrg(app.user);
    await text(en.common.staleTitle);
    expect(name.value).toBe('Mine');
    await app.user.click(await button(en.common.reload));
    await waitFor(() => expect(screen.queryByText(en.common.staleTitle)).toBeNull());
    expect(name.value).toBe('Mine');
    await saveOrg(app.user);
    await waitFor(() => expect(server.sent(PATCH_ORG)).toHaveLength(2));
    expect(server.sent(PATCH_ORG)[1]!.body).toEqual({ version: 2, name: 'Mine' });
  });

  it('a double click saves once', async () => {
    const server = new FakeServer();
    const gate = server.hold(PATCH_ORG);
    const app = open(server, '/organization');
    await retype(app.user, await input(en.common.name), 'Mine');
    await app.user.dblClick(await button(org.saveChanges));
    await tick();
    expect(gate.arrived()).toBe(1);
    await gate.release();
    expect(server.sent(PATCH_ORG)).toHaveLength(1);
  });

  it('the new default language is used at once by an operator with no own choice', async () => {
    vi.spyOn(navigator, 'language', 'get').mockReturnValue('en-US');
    const server = new FakeServer();
    const app = open(server, '/organization');
    await app.user.selectOptions(await select(org.defaultLanguage), 'fil-PH');
    await saveOrg(app.user);
    await heading(fil.organization.title);
    expect(await select(fil.organization.defaultLanguage)).toBeTruthy();
    expect(document.documentElement.lang).toBe('fil');
  });
});

// ---------------------------------------------------------------- branches

describe('P1-28 branches can be created, edited and archived', () => {
  it('creates a branch with an idempotency key, and the switcher shows it without reload', async () => {
    const server = new FakeServer();
    const app = open(server, '/branches/new');
    await switcherShows(['Cebu', 'Manila']);
    await app.user.type(await input(org.branchCode), 'DVO');
    await app.user.type(await input(en.common.name), '  Davao  ');
    await app.user.click(await button(en.common.create));
    await heading('Davao');
    await switcherShows(['Cebu', 'Davao', 'Manila']);
    expect(server.sent(POST)).toHaveLength(1);
    expect(server.sent(POST)[0]!.body).toEqual({ code: 'DVO', name: 'Davao' });
    expect(server.sent(POST)[0]!.headers['Idempotency-Key']).toBeTruthy();
  });

  it('a duplicate code is said at the field and what was typed stays', async () => {
    const server = new FakeServer();
    const app = open(server, '/branches/new');
    const code = await input(org.branchCode);
    const name = await input(en.common.name);
    await app.user.type(code, 'MNL');
    await app.user.type(name, 'Second Manila');
    await app.user.click(await button(en.common.create));
    await text(en.errors.problem.branch_code_taken);
    expect(code.getAttribute('aria-invalid')).toBe('true');
    expect(code.value).toBe('MNL');
    expect(name.value).toBe('Second Manila');
    await retype(app.user, code, 'MN2');
    await app.user.click(await button(en.common.create));
    await heading('Second Manila');
    const [first, second] = server.sent(POST);
    expect(second!.headers['Idempotency-Key']).not.toBe(first!.headers['Idempotency-Key']);
  });

  it.each(['', 'A', 'HAS SPACE', '-ABC', 'ABCDEFGHIJKLMNOPQ'])(
    'does not send the branch code %j, which the contract refuses',
    async (value) => {
      const server = new FakeServer();
      const app = open(server, '/branches/new');
      const code = await input(org.branchCode);
      if (value) await app.user.type(code, value);
      await app.user.type(await input(en.common.name), 'Davao');
      await app.user.click(await button(en.common.create));
      await tick();
      expect(server.writes()).toEqual([]);
      expect(code.getAttribute('aria-invalid')).toBe('true');
    },
  );

  it('rule-money-05 a retry after a lost answer reuses the key and creates one branch', async () => {
    const server = new FakeServer();
    // api-client itself tries three times with the key; every answer is lost.
    server.drop(POST, { apply: true, times: 3 });
    const app = open(server, '/branches/new');
    await app.user.type(await input(org.branchCode), 'DVO');
    await app.user.type(await input(en.common.name), 'Davao');
    await app.user.click(await button(en.common.create));
    await text(en.operators.retrySafe);
    await app.user.click(await button(en.common.create));
    await heading('Davao');
    const keys = server.sent(POST).map((c) => c.headers['Idempotency-Key']);
    expect(keys).toHaveLength(4);
    expect(new Set(keys).size).toBe(1);
    expect(server.branches.filter((b) => b.code === 'DVO')).toHaveLength(1);
    await switcherShows(['Cebu', 'Davao', 'Manila']);
  });

  it('a double click on create sends once', async () => {
    const server = new FakeServer();
    const gate = server.hold(POST);
    const app = open(server, '/branches/new');
    await app.user.type(await input(org.branchCode), 'DVO');
    await app.user.type(await input(en.common.name), 'Davao');
    await app.user.dblClick(await button(en.common.create));
    await tick();
    expect(gate.arrived()).toBe(1);
    await gate.release();
    expect(server.sent(POST)).toHaveLength(1);
  });

  it('renames a branch, sending version and name, and the switcher follows', async () => {
    const server = new FakeServer();
    const app = open(server, at(MNL));
    await retype(app.user, await input(en.common.name), 'Manila Bay');
    await saveName(app.user);
    await text(org.branchRenamed);
    expect(server.sent(PATCH_MNL)[0]!.body).toEqual({ version: 1, name: 'Manila Bay' });
    await heading('Manila Bay');
    await switcherShows(['Cebu', 'Manila Bay']);
    // The code cannot be changed after creation.
    noInput(org.branchCode);
  });

  it('409 on rename offers a reload and keeps what was typed', async () => {
    const server = new FakeServer();
    const app = open(server, at(MNL));
    const name = await input(en.common.name);
    await retype(app.user, name, 'Mine');
    server.change(MNL, { name: 'Theirs' });
    await saveName(app.user);
    await text(en.common.staleTitle);
    expect(name.value).toBe('Mine');
    await app.user.click(await button(en.common.reload));
    await waitFor(() => expect(screen.queryByText(en.common.staleTitle)).toBeNull());
    expect(name.value).toBe('Mine');
    await text(fill(org.savedNow, { value: 'Theirs' }));
    await saveName(app.user);
    await text(org.branchRenamed);
    expect(server.sent(PATCH_MNL)[1]!.body).toEqual({ version: 2, name: 'Mine' });
  });

  it('archives only after a confirmation; cancel and Escape send nothing', async () => {
    const server = new FakeServer();
    const app = open(server, at(MNL));
    let inDialog = await openArchive(app.user);
    expect(inDialog.getByText(fill(org.archiveConfirm, { name: 'Manila' }))).toBeTruthy();
    await app.user.click(inDialog.getByRole('button', { name: en.common.cancel }));
    await noDialog();
    await openArchive(app.user);
    await app.user.keyboard('{Escape}');
    await noDialog();
    expect(server.writes()).toEqual([]);
    inDialog = await openArchive(app.user);
    await app.user.click(inDialog.getByRole('button', { name: org.archive }));
    await text(org.branchArchived);
    expect(server.sent(ARCHIVE_MNL)).toHaveLength(1);
    expect(server.sent(ARCHIVE_MNL)[0]!.body).toEqual({ version: 1 });
    expect(server.sent(ARCHIVE_MNL)[0]!.headers['Idempotency-Key']).toBeTruthy();
  });

  it('sends the reason when one is typed', async () => {
    const server = new FakeServer();
    const app = open(server, at(MNL));
    await openArchive(app.user);
    await app.user.type(await input(`${en.common.reason} (${en.common.optional})`), 'closed down');
    await confirmArchive(app.user);
    await text(org.branchArchived);
    expect(server.sent(ARCHIVE_MNL)[0]!.body).toEqual({ version: 1, reason: 'closed down' });
  });

  it('an archived branch cannot be renamed or archived again', async () => {
    const server = new FakeServer();
    const app = open(server, at(MNL));
    await openArchive(app.user);
    await confirmArchive(app.user);
    await text(org.branchArchived);
    await noDialog();
    await waitFor(() => noInput(en.common.name));
    noButton(org.archive);
    noButton(org.saveName);
    expect(await text(org.archived)).toBeTruthy();
  });

  it('a branch already archived is shown without rename or archive', async () => {
    const server = new FakeServer();
    server.change(MNL, { status: 'archived' });
    open(server, at(MNL));
    await heading('Manila');
    await text(org.archived);
    noInput(en.common.name);
    noButton(org.archive);
    noButton(org.saveName);
    await switcherShows(['Cebu']);
  });

  it('the switcher leaves an archived selected branch without a reload', async () => {
    const server = new FakeServer();
    const app = open(server, at(MNL));
    await app.user.selectOptions(await switcher(), MNL);
    expect((await switcher()).value).toBe(MNL);
    await openArchive(app.user);
    await confirmArchive(app.user);
    await switcherShows(['Cebu']);
    expect((await switcher()).value).toBe(CEB);
  });

  it('archiving a branch the operator is assigned to keeps them signed in and updates', async () => {
    const server = new FakeServer([
      ...grants('branches.view', 'branches.manage'),
      { permission: 'sales.create', allBranches: false, branchIds: [MNL] },
    ]);
    server.holds.add(MNL);
    const app = open(server, at(MNL));
    await app.user.selectOptions(await switcher(), MNL);
    await openArchive(app.user);
    await confirmArchive(app.user);
    await text(org.branchArchived);
    await switcherShows(['Cebu']);
    expect(server.expired).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: en.auth.signIn })).toBeNull();
    expect((await switcher()).value).toBe(CEB);
  });

  it('a self-assigned archive whose answer is lost is not archived twice', async () => {
    const server = new FakeServer();
    server.holds.add(MNL);
    server.drop(ARCHIVE_MNL, { apply: true, times: 1 });
    const app = open(server, at(MNL));
    await openArchive(app.user);
    await confirmArchive(app.user);
    await switcherShows(['Cebu']);
    expect(server.branch(MNL).version).toBe(2);
    expect(page()).not.toContain(en.auth.sessionEnded);
  });

  it('a retry of an archive that never arrived reuses the idempotency key', async () => {
    const server = new FakeServer();
    server.drop(ARCHIVE_MNL, { times: 3 });
    const app = open(server, at(MNL));
    await openArchive(app.user);
    await confirmArchive(app.user);
    await text(en.operators.retrySafe);
    await confirmArchive(app.user);
    await text(org.branchArchived);
    const keys = server.sent(ARCHIVE_MNL).map((c) => c.headers['Idempotency-Key']);
    expect(keys).toHaveLength(4);
    expect(new Set(keys).size).toBe(1);
  });

  it('409 on archive offers a reload and keeps the typed reason', async () => {
    const server = new FakeServer();
    const app = open(server, at(MNL));
    await openArchive(app.user);
    const reason = await input(`${en.common.reason} (${en.common.optional})`);
    await app.user.type(reason, 'closed down');
    server.change(MNL, { name: 'Renamed' });
    await confirmArchive(app.user);
    await text(en.common.staleTitle);
    expect(reason.value).toBe('closed down');
    await app.user.click(await button(en.common.reload));
    await waitFor(() => expect(screen.queryByText(en.common.staleTitle)).toBeNull());
    expect(reason.value).toBe('closed down');
    await confirmArchive(app.user);
    await text(org.branchArchived);
    expect(server.sent(ARCHIVE_MNL)[1]!.body).toEqual({ version: 2, reason: 'closed down' });
  });

  it.each(['last_branch_required', 'branch_in_use'] as const)(
    'says why the archive is refused (%s) and keeps the branch',
    async (code) => {
      const server = new FakeServer();
      server.fail(ARCHIVE_MNL, problem(409, code));
      const app = open(server, at(MNL));
      await openArchive(app.user);
      await confirmArchive(app.user);
      const inDialog = await dialog();
      await inDialog.findByText(en.errors.problem[code]);
      await app.user.click(inDialog.getByRole('button', { name: en.common.cancel }));
      await noDialog();
      await switcherShows(['Cebu', 'Manila']);
      expect(server.branch(MNL).status).toBe('active');
    },
  );

  it('a branch that does not exist is said to be unavailable', async () => {
    open(new FakeServer(), at(DVO));
    expect(await text(org.branchGone)).toBeTruthy();
  });
});

// ---------------------------------------------------------------- permissions

describe('P1-28 rule-10 actions without permission are hidden and a 403 is still handled', () => {
  it('view-only: organization is read-only', async () => {
    const server = new FakeServer(grants('organization.view', 'branches.view'));
    open(server, '/organization');
    await text('Asia/Manila');
    noInput(en.common.name);
    noButton(org.saveChanges);
    expect(screen.queryByRole('combobox', { name: org.timeZone })).toBeNull();
    expect(screen.queryByRole('combobox', { name: org.defaultLanguage })).toBeNull();
  });

  it('view-only: no add, rename or archive', async () => {
    const server = new FakeServer(grants('branches.view'));
    const app = open(server, '/branches');
    await link(/Manila/);
    noLink(org.addBranch);
    await app.user.click(await link(/Manila/));
    await heading('Manila');
    noInput(en.common.name);
    noButton(org.archive);
    noButton(org.saveName);
  });

  it('a manager of one branch may rename it but not add or archive', async () => {
    const server = new FakeServer([
      { permission: 'branches.view', allBranches: false, branchIds: [MNL] },
      { permission: 'branches.manage', allBranches: false, branchIds: [MNL] },
    ]);
    server.assigned = [MNL];
    const app = open(server, at(MNL));
    await retype(app.user, await input(en.common.name), 'Mine');
    noButton(org.archive);
    await saveName(app.user);
    await text(org.branchRenamed);
    await app.user.click(await link(en.common.back));
    await link(/Mine/);
    noLink(org.addBranch);
    noLink(/Cebu/);
  });

  it('without any permission the screens are not offered and nothing is asked for', async () => {
    const server = new FakeServer([]);
    open(server, '/organization');
    await text(en.common.noPermission);
    noLink(en.shell.organization);
    noLink(en.shell.branches);
    expect(server.sent('GET /organization')).toEqual([]);
  });

  it('the new-branch address without permission shows no form', async () => {
    const server = new FakeServer(grants('branches.view'));
    open(server, '/branches/new');
    await text(en.common.noPermission);
    noInput(org.branchCode);
    noButton(en.common.create);
  });

  it('403 on saving the organization is said and the form goes away', async () => {
    const server = new FakeServer();
    const app = open(server, '/organization');
    await retype(app.user, await input(en.common.name), 'Mine');
    server.permissions = grants('organization.view');
    await saveOrg(app.user);
    await text(en.errors.problem.forbidden);
    await waitFor(() => noButton(org.saveChanges));
    expect(page()).not.toContain(org.saved);
  });

  it('403 on create is said and nothing is claimed', async () => {
    const server = new FakeServer();
    server.fail(POST, problem(403, 'forbidden'));
    const app = open(server, '/branches/new');
    await app.user.type(await input(org.branchCode), 'DVO');
    await app.user.type(await input(en.common.name), 'Davao');
    await app.user.click(await button(en.common.create));
    await text(en.errors.problem.forbidden);
    expect(page()).not.toContain(org.branchCreated);
  });

  it('403 on rename is said', async () => {
    const server = new FakeServer();
    const app = open(server, at(MNL));
    await retype(app.user, await input(en.common.name), 'Mine');
    server.permissions = grants('branches.view');
    await saveName(app.user);
    await text(en.errors.problem.forbidden);
    await waitFor(() => noButton(org.saveName));
    expect(page()).not.toContain(org.branchRenamed);
  });

  it('403 on archive is said, the dialog closes and the action goes away', async () => {
    const server = new FakeServer();
    const app = open(server, at(MNL));
    await openArchive(app.user);
    server.permissions = grants('branches.view');
    await confirmArchive(app.user);
    await noDialog();
    await text(en.errors.problem.forbidden);
    await waitFor(() => noButton(org.archive));
  });
});

// ---------------------------------------------------------------- both languages

describe('P1-28 both languages', () => {
  it.each(['en', 'fil'] as const)(
    'organization, list, create and detail (%s)',
    async (language) => {
      localStorage.setItem('club.language', language);
      const s = resources[language];
      const server = new FakeServer();
      const app = open(server, '/organization');
      await heading(s.organization.title);
      await input(s.common.name);
      await select(s.organization.timeZone);
      await select(s.organization.defaultLanguage);
      await text(s.organization.currencyFixed);
      await button(s.organization.saveChanges);
      await expectAccessible();
      await app.router.navigate('/branches');
      await heading(s.organization.branches);
      await link(s.organization.addBranch);
      await link(/Manila/);
      await expectAccessible();
      await app.router.navigate('/branches/new');
      await input(s.organization.branchCode);
      await text(s.organization.branchCodeHint);
      await button(s.common.create);
      await expectAccessible();
      await app.router.navigate(at(MNL));
      await button(s.organization.saveName);
      await app.user.click(await button(s.organization.archive));
      const inDialog = await dialog();
      inDialog.getByText(fill(s.organization.archiveConfirm, { name: 'Manila' }));
      inDialog.getByRole('button', { name: s.common.cancel });
      await expectAccessible();
      expect(page()).not.toMatch(/(organization|errors|common|shell):[a-zA-Z]/);
    },
  );

  it('every new string differs from a missing key in both languages', () => {
    expect(Object.keys(fil.organization).sort()).toEqual(Object.keys(en.organization).sort());
    for (const value of Object.values(fil.organization)) expect(value.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------- P1-37

const zoneValues = (element: HTMLSelectElement) => Array.from(element.options).map((o) => o.value);

describe('P1-37 the time zone form uses the list of the server', () => {
  const lyingBrowser = () =>
    vi
      .spyOn(Intl as unknown as { supportedValuesOf: () => string[] }, 'supportedValuesOf')
      .mockReturnValue(['Asia/Calcutta', 'America/Coral_Harbour', 'Europe/Paris']);

  it('offers exactly the server list, whatever the browser knows', async () => {
    lyingBrowser();
    const server = new FakeServer();
    open(server, '/organization');
    const zone = await select(org.timeZone);
    await waitFor(() => expect(zoneValues(zone)).toEqual(TIME_ZONES));
    expect(zone.value).toBe('Asia/Manila');
    expect(server.sent('GET /time-zones')).toHaveLength(1);
  });

  it('still shows a stored zone that is not listed, and saves other changes without it', async () => {
    const server = new FakeServer();
    server.organization.timeZone = 'America/Coral_Harbour';
    const app = open(server, '/organization');
    const zone = await select(org.timeZone);
    await waitFor(() => expect(zone.options.length).toBe(TIME_ZONES.length + 1));
    expect(zone.value).toBe('America/Coral_Harbour');
    await retype(app.user, await input(en.common.name), 'New Club');
    await saveOrg(app.user);
    await text(org.saved);
    expect(server.sent(PATCH_ORG)[0]!.body).toEqual({ version: 1, name: 'New Club' });
  });
});

describe.each(['en', 'fil'] as const)('P1-37 rule-10 names on branch screens (%s)', (language) => {
  const strings = resources[language];
  const names: [string, string][] = [
    ['a zero-width space', 'Da\u200bvao'],
    ['an emoji with a joiner', 'Davao \u{1F468}\u200d\u{1F469}'],
    ['a Hangul filler', 'Da\u3164vao'],
  ];
  const nameInput = () => input(strings.common.name);
  async function refused(server: FakeServer) {
    await text(strings.errors.nameCharacters);
    expect((await nameInput()).getAttribute('aria-invalid')).toBe('true');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(server.writes()).toEqual([]);
  }

  it.each(names)('the organization name refuses %s', async (_what, name) => {
    localStorage.setItem('club.language', language);
    const server = new FakeServer();
    const app = open(server, '/organization');
    await app.user.clear(await nameInput());
    await app.user.paste(name);
    await app.user.click(await button(strings.organization.saveChanges));
    await refused(server);
  });

  it.each(names)('a new branch refuses %s', async (_what, name) => {
    localStorage.setItem('club.language', language);
    const server = new FakeServer();
    const app = open(server, '/branches/new');
    await app.user.type(await input(strings.organization.branchCode), 'DVO');
    await app.user.click(await nameInput());
    await app.user.paste(name);
    await app.user.click(await button(strings.common.create));
    await refused(server);
  });

  it.each(names)('renaming a branch refuses %s', async (_what, name) => {
    localStorage.setItem('club.language', language);
    const server = new FakeServer();
    const app = open(server, at(MNL));
    await app.user.clear(await nameInput());
    await app.user.paste(name);
    await app.user.click(await button(strings.organization.saveName));
    await refused(server);
  });
});
