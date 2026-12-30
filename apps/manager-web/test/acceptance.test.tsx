/**
 * P1-24 acceptance tests for the web shell, written from docs/PLAN.md, CLAUDE.md and ADR 0017.
 * Layout at real widths, colour contrast and the service worker at run time need a real browser.
 */
import { ApiError, NetworkError } from '@club/api-client';
import { PERMISSION_KEYS, resources, type components, type PermissionKey } from '@club/ui-shared';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { I18nextProvider } from 'react-i18next';
import { createMemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/app/App';
import { routes } from '../src/app/routes';
import {
  EmptyState,
  ErrorState,
  LoadingState,
  NoPermissionState,
  OfflineState,
} from '../src/components/states';
import { createI18n } from '../src/i18n';
import type { OperatorState } from '../src/operator/context';

type Operator = components['schemas']['CurrentOperator'];
type Branch = components['schemas']['Branch'];
type Grant = Operator['permissions'][number];
type SignedIn = Extract<OperatorState, { status: 'signed-in' }>;

const { en, fil } = resources;

// ---------------------------------------------------------------- fixtures

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const branch = (n: number, name: string, status: Branch['status'] = 'active'): Branch => ({
  id: uuid(n),
  code: `B${n}`,
  name,
  status,
  version: 1,
});
const NORTH = branch(1, 'Zeta North');
const SOUTH = branch(2, 'Zeta South');
const CLOSED = branch(3, 'Zeta Closed', 'archived');

const everywhere = (...keys: PermissionKey[]): Grant[] =>
  keys.map((permission) => ({ permission, allBranches: true }));
const inBranch = (id: string, ...keys: PermissionKey[]): Grant[] =>
  keys.map((permission) => ({ permission, allBranches: false, branchIds: [id] }));
const ALL = everywhere(...PERMISSION_KEYS);

function signedIn(over: Partial<Operator> = {}): SignedIn {
  return {
    status: 'signed-in',
    operator: {
      id: uuid(100),
      username: 'zeta.user',
      displayName: 'Zeta User',
      mustChangePassword: false,
      sessionId: uuid(101),
      organization: {
        name: 'Zeta Org',
        currency: 'PHP',
        timeZone: 'Asia/Manila',
        defaultLocale: 'en-PH',
      },
      branches: [NORTH, SOUTH],
      permissions: ALL,
      ...over,
    },
  };
}

function open(path = '/', operator: OperatorState = signedIn()) {
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  const view = render(<App router={router} operator={operator} />);
  return { router, ...view };
}

// ---------------------------------------------------------------- browser stand-ins

let deviceDark = false;
const deviceListeners = new Set<() => void>();
function setDeviceDark(dark: boolean) {
  deviceDark = dark;
  act(() => deviceListeners.forEach((listener) => listener()));
}

beforeEach(() => {
  deviceDark = false;
  deviceListeners.clear();
  document.title = 'Club Manager'; // as index.html sets it
  vi.stubGlobal('matchMedia', (query: string) => ({
    media: query,
    get matches() {
      return query.includes('dark') && deviceDark;
    },
    addEventListener: (_: string, listener: () => void) => deviceListeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => deviceListeners.delete(listener),
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

// ---------------------------------------------------------------- helpers

const sidebarLinks = () =>
  within(screen.getByRole('navigation'))
    .getAllByRole('link')
    .map((link) => link.textContent);

const heading = () => screen.getByRole('heading', { level: 1 }).textContent;
const isDark = () => document.documentElement.classList.contains('dark');

function leaves(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return Object.values(value as Record<string, unknown>).flatMap(leaves);
}

/** Everything a sighted or screen reader user can get as text: text nodes, names and the title. */
function userVisibleStrings(): string[] {
  const found: string[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    found.push(node.textContent ?? '');
  }
  for (const element of document.body.querySelectorAll('*')) {
    for (const name of ['aria-label', 'aria-description', 'title', 'placeholder', 'alt']) {
      const value = element.getAttribute(name);
      if (value) found.push(value);
    }
  }
  found.push(...document.title.split(' - '));
  return found.map((text) => text.trim()).filter(Boolean);
}

const DATA_STRINGS = [NORTH.name, SOUTH.name, 'Zeta User', 'Zeta Org', 'zeta.user'];
function expectOnlyFilipino() {
  const allowed = new Set([...leaves(fil), ...DATA_STRINGS]);
  expect(userVisibleStrings().filter((text) => !allowed.has(text))).toEqual([]);
}

async function expectAccessible() {
  const result = await axe.run(document.documentElement, {
    // jsdom has no layout or colours; contrast is checked in a real browser.
    rules: { 'color-contrast': { enabled: false } },
  });
  expect(
    result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
  ).toEqual([]);
}

async function tabTo(user: ReturnType<typeof userEvent.setup>, target: HTMLElement) {
  for (let i = 0; i < 40 && document.activeElement !== target; i += 1) await user.tab();
  expect(document.activeElement).toBe(target);
}

const SCREENS = [
  { path: '/', key: 'home' },
  { path: '/members', key: 'members' },
  { path: '/pcs', key: 'hosts' },
  { path: '/operators', key: 'operators' },
  { path: '/permission-sets', key: 'permissionSets' },
  { path: '/organization', key: 'organization' },
  { path: '/branches', key: 'branches' },
] as const;

// ---------------------------------------------------------------- navigation

describe('navigation shows only what the permissions and branch scope allow (hiding only)', () => {
  const cases: [string, Grant[], string[]][] = [
    ['every permission', ALL, SCREENS.map((s) => en.shell[s.key])],
    ['no permission', [], [en.shell.home]],
    ['operators.view', everywhere('operators.view'), ['Home', 'Operators', 'Permission sets']],
    ['organization.view', everywhere('organization.view'), ['Home', 'Organization']],
    ['branches.view', everywhere('branches.view'), ['Home', 'Branches']],
    // Manage permissions alone do not open a list the API would refuse with 403.
    [
      'only manage permissions',
      everywhere('operators.manage', 'organization.manage', 'branches.manage'),
      ['Home'],
    ],
    // ADR 0017: organization scope needs an all-branches assignment.
    [
      'organization-scope permissions held in one branch only',
      inBranch(NORTH.id, 'operators.view', 'organization.view'),
      ['Home'],
    ],
    // ADR 0017: branch-filtered lists need it in at least one branch.
    ['branches.view in one branch', inBranch(NORTH.id, 'branches.view'), ['Home', 'Branches']],
    ['customers.view in one branch', inBranch(NORTH.id, 'customers.view'), ['Home', 'Members']],
    ['hosts.view in one branch', inBranch(NORTH.id, 'hosts.view'), ['Home', 'PCs and seats']],
    ['hosts.manage alone', everywhere('hosts.manage'), ['Home']],
    ['customers.manage alone', everywhere('customers.manage'), ['Home']],
    [
      'a branch grant with no branch',
      [{ permission: 'branches.view', allBranches: false, branchIds: [] }],
      ['Home'],
    ],
  ];

  it.each(cases)('%s', (_name, permissions, expected) => {
    open('/', signedIn({ permissions }));
    expect(sidebarLinks()).toEqual(expected);
  });

  it('the phone menu is filtered the same way as the side bar', async () => {
    const user = userEvent.setup();
    open('/', signedIn({ permissions: everywhere('branches.view') }));
    await user.click(screen.getByRole('button', { name: en.shell.openMenu }));
    const links = within(screen.getByRole('dialog')).getAllByRole('link');
    expect(links.map((l) => l.textContent)).toEqual(['Home', 'Branches']);
  });

  it('the current screen is marked for assistive technology', () => {
    open('/operators');
    const current = within(screen.getByRole('navigation'))
      .getAllByRole('link')
      .filter((l) => l.getAttribute('aria-current') === 'page');
    expect(current.map((l) => l.textContent)).toEqual(['Operators']);
  });

  it('nobody signed in sees no navigation or branch switcher on any address', () => {
    open('/operators', { status: 'signed-out' });
    expect(screen.queryByRole('navigation')).toBeNull();
    expect(screen.queryByRole('combobox', { name: en.shell.branchSwitcher })).toBeNull();
    expect(heading()).toBe(en.shell.signedOutTitle);
  });
});

describe('a typed address without permission shows no access, not the screen', () => {
  const guarded = SCREENS.filter((s) => s.key !== 'home');

  it.each(guarded)('$path', ({ path, key }) => {
    open(path, signedIn({ permissions: [] }));
    expect(screen.getByText(en.shell.noPermissionTitle)).toBeTruthy();
    expect(screen.getByText(en.common.noPermission)).toBeTruthy();
    expect(screen.queryByText(en.shell.comingSoon)).toBeNull();
    expect(heading()).toBe(en.shell[key]);
    expect(sidebarLinks()).toEqual(['Home']);
  });

  it.each(['/operators/', '/OPERATORS', '/operators?x=1', '/Permission-Sets/'])(
    'cannot be bypassed with %s',
    (path) => {
      open(path, signedIn({ permissions: [] }));
      expect(screen.queryByText(en.shell.comingSoon)).toBeNull();
      expect(screen.getByText(en.shell.noPermissionTitle)).toBeTruthy();
    },
  );

  it('an organization screen stays closed to a single-branch assignment', () => {
    open('/organization', signedIn({ permissions: inBranch(NORTH.id, 'organization.view') }));
    expect(screen.getByText(en.shell.noPermissionTitle)).toBeTruthy();
  });

  it('an unknown address says not found', () => {
    open('/nope');
    expect(heading()).toBe(en.common.notFound);
  });
});

// ---------------------------------------------------------------- theme

describe('theme switch', () => {
  const themeSelect = () => screen.getByRole('combobox', { name: en.shell.theme });

  it('follows the device until the operator chooses, including while running', async () => {
    open();
    expect(isDark()).toBe(false);
    setDeviceDark(true);
    await waitFor(() => expect(isDark()).toBe(true));
    setDeviceDark(false);
    await waitFor(() => expect(isDark()).toBe(false));
  });

  it('a chosen theme wins over the device and is still there after a reload', async () => {
    const user = userEvent.setup();
    open();
    await user.selectOptions(themeSelect(), 'dark');
    expect(isDark()).toBe(true);

    cleanup();
    document.documentElement.className = '';
    open();
    expect(isDark()).toBe(true);
    expect((themeSelect() as HTMLSelectElement).value).toBe('dark');

    await user.selectOptions(themeSelect(), 'light');
    setDeviceDark(true);
    expect(isDark()).toBe(false);
  });

  it('a stored value that is not a theme falls back to the device setting', () => {
    localStorage.setItem('club.theme', 'neon');
    deviceDark = true;
    open();
    expect((themeSelect() as HTMLSelectElement).value).toBe('system');
    expect(isDark()).toBe(true);
  });

  it('can be changed before anyone is signed in', async () => {
    const user = userEvent.setup();
    open('/', { status: 'signed-out' });
    await user.selectOptions(themeSelect(), 'dark');
    expect(isDark()).toBe(true);
  });

  it('keeps working when browser storage is blocked', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    const user = userEvent.setup();
    open();
    await user.selectOptions(themeSelect(), 'dark');
    expect(isDark()).toBe(true);
  });
});

// ---------------------------------------------------------------- language

const languageSelect = () =>
  screen.getByRole('combobox', {
    name: new RegExp(`^(${en.shell.language}|${fil.shell.language})$`),
  });

describe('language switch', () => {
  it('starts with the organization default when the operator has not chosen', async () => {
    const base = signedIn();
    open('/', {
      ...base,
      operator: {
        ...base.operator,
        organization: { ...base.operator.organization, defaultLocale: 'fil-PH' },
      },
    });
    await waitFor(() => expect(document.documentElement.lang).toBe('fil'));
    expect(heading()).toBe(fil.shell.home);
  });

  it('switches at once, sets the page language and survives a reload', async () => {
    const user = userEvent.setup();
    open('/operators');
    await user.selectOptions(languageSelect(), 'fil');
    await waitFor(() => expect(heading()).toBe(fil.shell.operators));
    expect(document.documentElement.lang).toBe('fil');
    cleanup();
    open('/operators');
    await waitFor(() => expect(heading()).toBe(fil.shell.operators));
    await user.selectOptions(languageSelect(), 'en');
    await waitFor(() => expect(heading()).toBe(en.shell.operators));
  });

  describe('Filipino leaves no visible string outside the Filipino catalogue', () => {
    beforeEach(() => localStorage.setItem('club.language', 'fil'));

    it.each([...SCREENS.map((s) => s.path), '/nope'])('screen %s', async (path) => {
      open(path);
      await waitFor(() => expect(document.documentElement.lang).toBe('fil'));
      expectOnlyFilipino();
    });

    it.each(SCREENS.map((s) => s.path))('screen %s without permission', async (path) => {
      open(path, signedIn({ permissions: [] }));
      await waitFor(() => expect(document.documentElement.lang).toBe('fil'));
      expectOnlyFilipino();
    });

    it('phone menu', async () => {
      const user = userEvent.setup();
      open();
      await user.click(screen.getByRole('button', { name: fil.shell.openMenu }));
      expectOnlyFilipino();
    });

    it.each<[string, OperatorState]>([
      ['signed out', { status: 'signed-out' }],
      ['loading', { status: 'loading' }],
      ['failed', { status: 'error', error: new Error('English text'), retry: () => {} }],
      ['offline', { status: 'error', error: new NetworkError('offline'), retry: () => {} }],
      ['no branch', signedIn({ branches: [] })],
      ['sample', { ...signedIn(), sample: true }],
    ])('%s', async (_name, state) => {
      open('/', state);
      await waitFor(() => expect(document.documentElement.lang).toBe('fil'));
      expectOnlyFilipino();
    });

    it('offline banner', async () => {
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      open();
      await waitFor(() => expect(screen.getByText(fil.common.offline)).toBeTruthy());
      expectOnlyFilipino();
    });
  });
});

// ---------------------------------------------------------------- branch switcher

describe('branch switcher', () => {
  const select = () =>
    screen.getByRole<HTMLSelectElement>('combobox', { name: en.shell.branchSwitcher });
  const names = () => [...select().options].map((o) => o.textContent);

  it('an operator of all branches can choose any active one; archived ones are left out', () => {
    open('/', signedIn({ branches: [NORTH, SOUTH, CLOSED] }));
    expect(names()).toEqual([NORTH.name, SOUTH.name]);
  });

  it('an assigned-only operator sees only the assigned branch', () => {
    open('/', signedIn({ branches: [SOUTH], permissions: inBranch(SOUTH.id, 'branches.view') }));
    expect(names()).toEqual([SOUTH.name]);
    expect(select().value).toBe(SOUTH.id);
  });

  it('the choice survives a reload', async () => {
    const user = userEvent.setup();
    open();
    await user.selectOptions(select(), SOUTH.id);
    cleanup();
    open();
    expect(select().value).toBe(SOUTH.id);
  });

  it.each([
    ['of a branch no longer assigned', uuid(999)],
    ['of an archived branch', CLOSED.id],
    ['that is not an id', '<script>'],
  ])('a stored choice %s is replaced by an allowed branch', (_name, stored) => {
    localStorage.setItem('club.branch', stored);
    open('/', signedIn({ branches: [NORTH, SOUTH, CLOSED] }));
    expect(select().value).toBe(NORTH.id);
    expect(names()).toEqual([NORTH.name, SOUTH.name]);
  });

  it.each([
    ['no assignment', []],
    ['only archived branches', [CLOSED]],
  ])('with %s it says there is no branch', (_name, branches) => {
    localStorage.setItem('club.branch', CLOSED.id);
    open('/', signedIn({ branches }));
    expect(screen.getByText(en.shell.noBranch)).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: en.shell.branchSwitcher })).toBeNull();
  });
});

// ---------------------------------------------------------------- shared states

describe('shared states', () => {
  const show = (node: React.ReactNode) =>
    render(<I18nextProvider i18n={createI18n()}>{node}</I18nextProvider>);
  const iconsHidden = (container: HTMLElement) =>
    expect(
      [...container.querySelectorAll('svg')].every((s) => s.getAttribute('aria-hidden') === 'true'),
    ).toBe(true);

  it('loading is announced politely as a status', () => {
    const { container } = show(<LoadingState />);
    expect(screen.getByRole('status').textContent).toContain(en.common.loading);
    iconsHidden(container);
  });

  it('empty says so in text and is not an alert', () => {
    const { container } = show(<EmptyState />);
    expect(screen.getByText(en.common.empty)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    iconsHidden(container);
  });

  it('error is an alert with a translated message and a retry button', async () => {
    const retry = vi.fn();
    const { container } = show(
      <ErrorState
        error={
          new ApiError(500, {
            type: 'about:blank',
            title: 'raw server title',
            status: 500,
            code: 'internal_error',
          })
        }
        onRetry={retry}
      />,
    );
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain(en.errors.problem.internal_error);
    expect(alert.textContent).not.toContain('raw server title');
    await userEvent.setup().click(within(alert).getByRole('button', { name: en.common.retry }));
    expect(retry).toHaveBeenCalledOnce();
    iconsHidden(container);
  });

  it('an unknown error never shows its own text', () => {
    show(<ErrorState error={new Error('secret detail')} />);
    expect(screen.getByRole('alert').textContent).toContain(en.errors.unknown);
    expect(document.body.textContent).not.toContain('secret detail');
  });

  it('offline is an alert with a retry button, also chosen for a network failure', () => {
    show(<OfflineState onRetry={() => {}} />);
    expect(screen.getByRole('alert').textContent).toContain(en.shell.offlineTitle);
    cleanup();
    show(<ErrorState error={new NetworkError('timeout')} onRetry={() => {}} />);
    expect(screen.getByRole('alert').textContent).toContain(en.shell.offlineTitle);
    expect(screen.getByRole('button', { name: en.common.retry })).toBeTruthy();
  });

  it('no permission says so in text, also for a 403 from the server', () => {
    const { container } = show(<NoPermissionState />);
    expect(screen.getByText(en.common.noPermission)).toBeTruthy();
    iconsHidden(container);
    cleanup();
    show(
      <ErrorState
        error={
          new ApiError(403, {
            type: 'about:blank',
            title: 'x',
            status: 403,
            code: 'forbidden',
          })
        }
        onRetry={() => {}}
      />,
    );
    expect(screen.getByText(en.common.noPermission)).toBeTruthy();
    expect(screen.queryByRole('button', { name: en.common.retry })).toBeNull();
  });

  it('losing and regaining the network is announced in a region that was already there', () => {
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    open();
    const region = screen.getAllByRole('status')[0]!;
    expect(region.textContent).toBe('');
    online.mockReturnValue(false);
    act(() => void window.dispatchEvent(new Event('offline')));
    expect(region.textContent).toBe(en.common.offline);
    online.mockReturnValue(true);
    act(() => void window.dispatchEvent(new Event('online')));
    expect(region.textContent).toBe('');
  });
});

// ---------------------------------------------------------------- accessibility and keyboard

describe('automated accessibility check', () => {
  for (const language of ['en', 'fil'] as const) {
    it.each([...SCREENS.map((s) => s.path), '/nope'])(`%s in ${language}`, async (path) => {
      localStorage.setItem('club.language', language);
      open(path);
      await waitFor(() => expect(document.documentElement.lang).toBe(language));
      await expectAccessible();
    });
  }

  it.each<[string, OperatorState]>([
    ['signed out', { status: 'signed-out' }],
    ['loading', { status: 'loading' }],
    ['failed', { status: 'error', error: new Error('x'), retry: () => {} }],
    ['no permission', signedIn({ permissions: [] })],
    ['no branch', signedIn({ branches: [] })],
  ])('%s', async (_name, state) => {
    open('/operators', state);
    await expectAccessible();
  });

  it('phone menu open', async () => {
    const user = userEvent.setup();
    open();
    await user.click(screen.getByRole('button', { name: en.shell.openMenu }));
    await expectAccessible();
  });

  it('every control has an accessible name', async () => {
    const user = userEvent.setup();
    open();
    const check = () => {
      for (const role of ['button', 'link', 'combobox'] as const) {
        const all = screen.queryAllByRole(role);
        const named = screen.queryAllByRole(role, { name: /\S/ });
        expect(named).toHaveLength(all.length);
      }
    };
    check();
    await user.click(screen.getByRole('button', { name: en.shell.openMenu }));
    check();
  });
});

describe('keyboard only', () => {
  const trigger = () => screen.getByRole('button', { name: en.shell.openMenu });

  it('the first Tab reaches a skip link that points at the content', async () => {
    const user = userEvent.setup();
    open();
    await user.tab();
    const link = document.activeElement as HTMLAnchorElement;
    expect(link.textContent).toBe(en.shell.skipToContent);
    const target = document.querySelector(link.getAttribute('href')!);
    expect(target).toBe(screen.getByRole('main'));
    expect(target?.getAttribute('tabindex')).toBe('-1');
  });

  it.each(['{Enter}', ' '])(
    'opens the phone menu with %j, keeps focus inside, Escape closes and returns focus',
    async (key) => {
      const user = userEvent.setup();
      open();
      const menuButton = trigger();
      await tabTo(user, menuButton);
      await user.keyboard(key);
      const dialog = screen.getByRole('dialog', { name: en.shell.appName });
      await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
      for (let i = 0; i < 20; i += 1) {
        await user.tab();
        expect(dialog.contains(document.activeElement)).toBe(true);
      }
      await user.tab({ shift: true });
      expect(dialog.contains(document.activeElement)).toBe(true);
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('dialog')).toBeNull();
      await waitFor(() => expect(document.activeElement).toBe(menuButton));
    },
  );

  it('the close button closes the menu and returns focus', async () => {
    const user = userEvent.setup();
    open();
    const menuButton = trigger();
    await tabTo(user, menuButton);
    await user.keyboard('{Enter}');
    await tabTo(user, screen.getByRole('button', { name: en.shell.closeMenu }));
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(menuButton));
  });

  it('choosing a screen in the menu closes it, shows the screen and does not lose focus', async () => {
    const user = userEvent.setup();
    open();
    await tabTo(user, trigger());
    await user.keyboard('{Enter}');
    const link = within(screen.getByRole('dialog')).getByRole('link', { name: 'Branches' });
    await tabTo(user, link);
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(heading()).toBe(en.shell.branches);
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect([screen.getByRole('main'), trigger()]).toContain(document.activeElement);
  });

  it('after using the side navigation, focus starts at the new content', async () => {
    const user = userEvent.setup();
    open();
    await tabTo(user, screen.getByRole('link', { name: 'Operators' }));
    await user.keyboard('{Enter}');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('main')));
    expect(document.title).toBe(`${en.shell.operators} - ${en.shell.appName}`);
  });
});

// ---------------------------------------------------------------- storage

describe('browser storage holds only theme, language and branch', () => {
  it('after using every setting and screen, signed in', async () => {
    const written: string[] = [];
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with its own `this` below
    const real = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      written.push(key);
      real.call(this, key, value);
    });
    const user = userEvent.setup();
    const { router } = open();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Branch' }), SOUTH.id);
    await user.selectOptions(screen.getByRole('combobox', { name: 'Theme' }), 'dark');
    await user.selectOptions(languageSelect(), 'fil');
    for (const { path } of SCREENS) await act(() => router.navigate(path));

    expect([...new Set(written)].sort()).toEqual(['club.branch', 'club.language', 'club.theme']);
    expect({ ...localStorage }).toEqual({
      'club.branch': SOUTH.id,
      'club.language': 'fil',
      'club.theme': 'dark',
    });
    expect(sessionStorage.length).toBe(0);
    expect(document.cookie).toBe('');
  });

  it('nothing is written just by opening the app', () => {
    open();
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });
});
