import { PERMISSION_KEYS, resources, type components } from '@club/ui-shared';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { createMemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CurrentOperator, OperatorState } from '../operator/context';
import { App } from './App';
import { routes } from './routes';

type Grant = components['schemas']['PermissionGrant'];

const en = resources.en.shell;
const fil = resources.fil.shell;

const everything: Grant[] = PERMISSION_KEYS.map((permission) => ({
  permission,
  allBranches: true,
}));

function signedIn(permissions: Grant[] = everything): OperatorState {
  const branch = (id: string, name: string, status: 'active' | 'archived') => ({
    id,
    code: id.toUpperCase(),
    name,
    status,
    version: 1,
  });
  const operator: CurrentOperator = {
    id: 'o',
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
    branches: [
      branch('old', 'Closed', 'archived'),
      branch('mnl', 'Manila', 'active'),
      branch('ceb', 'Cebu', 'active'),
    ],
    permissions,
  };
  return { status: 'signed-in', operator };
}

function open(path = '/', operator: OperatorState = signedIn()) {
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  const view = render(<App router={router} operator={operator} />);
  return { ...view, router, user: userEvent.setup() };
}

/** jsdom draws nothing, so colour contrast is checked in test/contrast.test.ts instead. */
async function violations() {
  const result = await axe.run(document, { rules: { 'color-contrast': { enabled: false } } });
  return result.violations.map((v) => `${v.id}: ${v.nodes.map((node) => node.html).join(' | ')}`);
}

function prepareDocument() {
  // index.html provides these in the real app.
  document.title = 'Club Manager';
  document.documentElement.lang = 'en';
}

const links = () =>
  within(screen.getByRole('navigation', { name: en.navigation }))
    .getAllByRole('link')
    .map((link) => link.textContent);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('navigation', () => {
  it('shows every Phase 1 screen to an owner', () => {
    open();
    expect(links()).toEqual([
      en.home,
      en.members,
      en.hosts,
      en.operators,
      en.permissionSets,
      en.organization,
      en.branches,
    ]);
  });

  it('hides what the operator may not open', () => {
    open('/', signedIn([{ permission: 'branches.view', allBranches: false, branchIds: ['mnl'] }]));
    expect(links()).toEqual([en.home, en.branches]);
  });

  it('shows the no-permission state for a typed address', () => {
    open('/operators', signedIn([]));
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(en.operators);
    expect(screen.getByText(resources.en.common.noPermission)).toBeTruthy();
    expect(screen.queryByText(en.comingSoon)).toBeNull();
  });

  it('moves focus to the content and names the tab after a screen change', async () => {
    const { user } = open();
    await user.click(screen.getByRole('link', { name: en.branches }));
    expect(document.activeElement).toBe(screen.getByRole('main'));
    expect(document.title).toBe(`${en.branches} - ${en.appName}`);
  });

  it('has a not-found screen', () => {
    open('/nowhere');
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(
      resources.en.common.notFound,
    );
  });

  it('shows only the signed-out placeholder without an operator', () => {
    open('/operators', { status: 'signed-out' });
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(en.signedOutTitle);
    expect(screen.queryByRole('navigation')).toBeNull();
    expect(screen.queryByRole('combobox', { name: en.branchSwitcher })).toBeNull();
  });
});

describe('the phone menu on a widening window', () => {
  it('closes, and does not put focus on the hidden menu button', async () => {
    let wide = false;
    const listeners = new Set<() => void>();
    vi.stubGlobal('matchMedia', (query: string) => ({
      get matches() {
        return query === '(min-width: 48rem)' && wide;
      },
      addEventListener: (_: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
    }));
    const { user } = open();
    const button = screen.getByRole('button', { name: en.openMenu });
    await user.click(button);

    const resize = (next: boolean) => {
      wide = next;
      act(() => listeners.forEach((listener) => listener()));
    };
    resize(false);
    expect(screen.getByRole('dialog')).toBeTruthy();
    resize(true);
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('main')));
    expect(document.activeElement).not.toBe(button);

    // Closing it by hand afterwards returns to the button again.
    resize(false);
    await user.click(button);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(document.activeElement).toBe(button));
  });
});

describe('preferences', () => {
  it('switches language and remembers it', async () => {
    const { user, unmount } = open();
    await user.selectOptions(screen.getByRole('combobox', { name: en.language }), 'fil');
    await waitFor(() => expect(screen.getByRole('link', { name: fil.operators })).toBeTruthy());
    expect(document.documentElement.lang).toBe('fil');
    unmount();
    open();
    expect(screen.getByRole('link', { name: fil.operators })).toBeTruthy();
  });

  it('switches between light and dark and remembers it', async () => {
    const { user, unmount } = open();
    const theme = () => screen.getByRole('combobox', { name: en.theme });
    await user.selectOptions(theme(), 'dark');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    unmount();
    document.documentElement.className = '';
    open();
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    await user.selectOptions(theme(), 'light');
    expect(document.documentElement.classList.contains('dark')).toBe(false);
  });

  it('switches branch, without archived ones, and stores only the three choices', async () => {
    const { user } = open();
    const branches = screen.getByRole<HTMLSelectElement>('combobox', { name: en.branchSwitcher });
    expect([...branches.options].map((option) => option.text)).toEqual(['Manila', 'Cebu']);
    await user.selectOptions(branches, 'ceb');
    await user.selectOptions(screen.getByRole('combobox', { name: en.theme }), 'dark');
    await user.selectOptions(screen.getByRole('combobox', { name: en.language }), 'fil');
    expect({ ...localStorage }).toEqual({
      'club.branch': 'ceb',
      'club.theme': 'dark',
      'club.language': 'fil',
    });
    expect(sessionStorage.length).toBe(0);
  });
});

describe('offline', () => {
  it('shows and removes the banner as the connection changes', () => {
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    open();
    expect(screen.queryByText(resources.en.common.offline)).toBeNull();
    online.mockReturnValue(false);
    act(() => void window.dispatchEvent(new Event('offline')));
    expect(screen.getByText(resources.en.common.offline)).toBeTruthy();
    online.mockReturnValue(true);
    act(() => void window.dispatchEvent(new Event('online')));
    expect(screen.queryByText(resources.en.common.offline)).toBeNull();
  });
});

describe('keyboard', () => {
  it('reaches the skip link first, then every control in reading order', async () => {
    const { user } = open();
    const order: (string | null)[] = [];
    for (let i = 0; i < 12; i++) {
      await user.tab();
      const element = document.activeElement as HTMLElement & { labels?: NodeList };
      order.push(
        element.getAttribute('aria-label') ??
          element.labels?.[0]?.textContent ??
          element.textContent,
      );
    }
    expect(order).toEqual([
      en.skipToContent,
      en.openMenu,
      en.branchSwitcher,
      en.language,
      en.theme,
      en.home,
      en.members,
      en.hosts,
      en.operators,
      en.permissionSets,
      en.organization,
      en.branches,
    ]);
  });

  it('keeps focus in the phone menu, and Escape returns it to the button', async () => {
    const { user } = open();
    const button = screen.getByRole('button', { name: en.openMenu });
    button.focus();
    await user.keyboard('{Enter}');
    const menu = screen.getByRole('dialog', { name: en.appName });
    for (let i = 0; i < 12; i++) {
      expect(menu.contains(document.activeElement)).toBe(true);
      await user.tab();
    }
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(button));
  });

  it('closes the phone menu after choosing a screen and moves focus to the content', async () => {
    const { user } = open();
    await user.click(screen.getByRole('button', { name: en.openMenu }));
    await user.click(within(screen.getByRole('dialog')).getByRole('link', { name: en.branches }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(en.branches);
    // The dialog moves focus a tick after it closes; look once it has.
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
    expect(document.activeElement).toBe(screen.getByRole('main'));
  });

  it('moves focus to the content when the screen already shown is chosen', async () => {
    const { user } = open();
    await user.click(screen.getByRole('button', { name: en.openMenu }));
    await user.click(within(screen.getByRole('dialog')).getByRole('link', { name: en.home }));
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
    expect(document.activeElement).toBe(screen.getByRole('main'));
  });
});

describe('automated accessibility check (axe)', () => {
  it.each([
    ['home', '/', signedIn()],
    ['a screen without permission', '/operators', signedIn([])],
    ['not found', '/nowhere', signedIn()],
    ['signed out', '/', { status: 'signed-out' }],
    ['loading', '/', { status: 'loading' }],
    ['error', '/', { status: 'error', error: new Error('x'), retry: () => {} }],
  ] satisfies [string, string, OperatorState][])('%s', async (_name, path, operator) => {
    prepareDocument();
    open(path, operator);
    expect(await violations()).toEqual([]);
  });

  it('the open phone menu', async () => {
    prepareDocument();
    const { user } = open();
    await user.click(screen.getByRole('button', { name: en.openMenu }));
    expect(await violations()).toEqual([]);
  });

  it('the development sample profile and the offline banner', async () => {
    prepareDocument();
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    open('/', { ...signedIn(), sample: true } as OperatorState);
    expect(screen.getByText(en.sampleProfile)).toBeTruthy();
    expect(await violations()).toEqual([]);
  });

  it('Filipino', async () => {
    prepareDocument();
    localStorage.setItem('club.language', 'fil');
    open();
    expect(await violations()).toEqual([]);
  });

  it('the check does find problems', async () => {
    prepareDocument();
    document.body.innerHTML = '<main><h1>x</h1><select></select></main>';
    expect((await violations()).join()).toContain('select-name');
    document.body.innerHTML = '';
  });
});
