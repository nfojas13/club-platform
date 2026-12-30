// Members in the browser against the real API (P2-24; ADR 0027 and the contract).
import { randomUUID } from 'node:crypto';
import { LANGUAGES, type Language } from '@club/ui-shared';
import { expect, test, type Page } from '@playwright/test';
import {
  anotherPerson,
  expectFitsWidth,
  navigation,
  newPassword,
  openApp,
  openScreen,
  owner,
  signIn,
  type T,
} from './support';

interface Member {
  id: string;
  username: string;
  displayName: string;
  status: string;
  mustChangePassword: boolean;
  consentAt?: string;
  homeBranchId: string;
  version: number;
}

const exact = { exact: true } as const;

/** Calls the API with the token of whoever is signed in on this page. */
function apiOf(page: Page) {
  let authorization = '';
  page.on('request', (request) => {
    authorization = request.headers().authorization ?? authorization;
  });
  return (method: 'get' | 'post' | 'patch' | 'put', path: string, data?: object) =>
    page.request.fetch(`/api/v1${path}`, {
      method,
      headers: {
        authorization,
        ...(method === 'post' ? { 'idempotency-key': randomUUID() } : {}),
      },
      ...(data === undefined ? {} : { data }),
    });
}
type Api = ReturnType<typeof apiOf>;

async function created<R>(api: Api, path: string, data: object): Promise<R> {
  const answer = await api('post', path, data);
  expect(answer.status(), `POST ${path}: ${await answer.text()}`).toBe(201);
  return (await answer.json()) as R;
}

async function memberByUsername(api: Api, username: string): Promise<Member> {
  const answer = await api('get', `/customers?q=${username}`);
  const { items } = (await answer.json()) as { items: Member[] };
  const found = items.find((item) => item.username === username);
  if (!found) throw new Error(`No member ${username}`);
  return found;
}

async function signInOwner(page: Page, language: Language): Promise<T> {
  const t = await openApp(page, language);
  const { username, password } = owner();
  await signIn(page, t, username, password);
  await expect(page.getByRole('heading', { level: 1, name: t('shell:home') })).toBeVisible();
  return t;
}

/** Nothing the browser stores for the app, and no history entry, holds any of these. */
async function expectNotStored(page: Page, secrets: string[]) {
  const stored = await page.evaluate(() =>
    JSON.stringify([{ ...localStorage }, { ...sessionStorage }, history.state, location.href]),
  );
  for (const secret of secrets) expect(stored).not.toContain(secret);
}

for (const language of LANGUAGES) {
  test(`members (${language}): create with consent, search, rename, reset, disable and enable`, async ({
    page,
  }, testInfo) => {
    const tag =
      `${testInfo.project.name[0]}${language}${testInfo.repeatEachIndex}${testInfo.retry}`.toLowerCase();
    const username = `e2e_member_${tag}`;
    // Long and without a space, to prove that nothing sticks out sideways on the phone.
    const name = `Mia${tag}${'x'.repeat(60)}`;
    const renamed = `Renamed ${tag}`;
    const secrets: string[] = [];
    const secret = () => {
      const made = newPassword();
      secrets.push(made);
      return made;
    };
    const api = apiOf(page);
    const t = await signInOwner(page, language);
    const main = page.getByRole('main');
    const dialog = page.getByRole('dialog');
    const posts: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST') posts.push(new URL(request.url()).pathname);
    });

    const openNew = async () => {
      await openScreen(page, t, 'shell:members');
      await main.getByRole('link', { name: t('members:add'), ...exact }).click();
    };
    const field = (key: string) => main.getByLabel(t(key), exact);
    const create = () => main.getByRole('button', { name: t('create'), ...exact }).click();
    const fill = async (displayName: string, user: string, password: string) => {
      await field('members:displayName').fill(displayName);
      await field('members:username').fill(user);
      await field('members:temporaryPassword').fill(password);
      await field('members:homeBranch').selectOption({ label: 'Demo Main Branch' });
    };

    await test.step('creating needs the consent tick', async () => {
      await openNew();
      await fill(name, username, secret());
      // The operator's saved sign-in must not be offered or replaced.
      await expect(field('members:temporaryPassword')).toHaveAttribute('type', 'password');
      await expect(field('members:temporaryPassword')).toHaveAttribute(
        'autocomplete',
        'new-password',
      );
      await expect(field('members:username')).toHaveAttribute('autocomplete', 'off');
      await create();
      await expect(field('members:consent')).toHaveAttribute('aria-invalid', 'true');
      await expect(field('members:consent')).toBeFocused();
      expect(posts.filter((path) => path.endsWith('/customers'))).toEqual([]);
      await expectFitsWidth(page);

      await field('members:consent').check();
      await create();
      await expect(main.getByText(t('members:created'))).toBeVisible();
      await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
      await expect(main.getByText(t('members:mustChangePassword'))).toBeVisible();
      await expect(main.getByText(t('members:consentRecorded'))).toBeVisible();
      await expectFitsWidth(page);
      await expectNotStored(page, secrets);
    });
    const id = (await memberByUsername(api, username)).id;
    expect(await memberByUsername(api, username)).toMatchObject({
      status: 'active',
      mustChangePassword: true,
      consentAt: expect.any(String),
    });

    await test.step('a taken username and a weak password are explained on their fields', async () => {
      await openNew();
      await fill('Other', username.toUpperCase(), secret());
      await field('members:consent').check();
      await create();
      await expect(field('members:username')).toHaveAttribute('aria-invalid', 'true');
      await expect(main.getByText(t('errors:problem.username_taken')).first()).toBeVisible();
      await field('members:username').fill(`${username}_b`);
      // A common password: only the server knows it.
      await field('members:temporaryPassword').fill('password');
      await create();
      await expect(field('members:temporaryPassword')).toHaveAttribute('aria-invalid', 'true');
      await expect(main.getByText(t('errors:field.password_too_weak'))).toBeVisible();
      await expectFitsWidth(page);
    });

    const link = main.locator(`a[href="/members/${id}"]`);
    const searchFor = async (q: string) => {
      await main.getByRole('searchbox').fill(q);
      await main.getByRole('button', { name: t('search'), ...exact }).click();
    };

    await test.step('list, search by the start of either name, and filter by status', async () => {
      await openScreen(page, t, 'shell:members');
      await searchFor(username.toUpperCase());
      await expect(main.getByRole('listitem')).toHaveCount(1);
      await expect(link).toContainText(username);
      await searchFor(name.slice(0, 8));
      await expect(link).toBeVisible();
      await expectFitsWidth(page);
      await field('status').selectOption('disabled');
      await expect(link).toHaveCount(0);
      await expect(main.getByText(t('noResults'))).toBeVisible();
      await field('status').selectOption('active');
      await link.click();
    });

    await test.step('rename', async () => {
      await field('members:displayName').fill(renamed);
      await main.getByRole('button', { name: t('members:saveName'), ...exact }).click();
      await expect(main.getByText(t('members:renamed'))).toBeVisible();
      expect((await memberByUsername(api, username)).displayName).toBe(renamed);
    });

    const openReset = () =>
      main.getByRole('button', { name: t('members:resetPassword'), ...exact }).click();
    const password = dialog.getByLabel(t('members:temporaryPassword'), exact);
    const confirmReset = () =>
      dialog.getByRole('button', { name: t('members:resetPassword'), ...exact }).click();

    await test.step('reset password: filed under the member, forgotten on cancel', async () => {
      await openReset();
      await expect(dialog).toContainText(`${renamed} (${username})`);
      await expect(dialog.locator('input[autocomplete="username"]')).toHaveValue(username);
      await expect(dialog.locator('input[autocomplete="username"]')).toBeHidden();
      await expect(password).toHaveAttribute('type', 'password');
      await expect(password).toHaveAttribute('autocomplete', 'new-password');
      await password.fill(secret());
      await dialog.getByRole('button', { name: t('cancel'), ...exact }).click();
      await openReset();
      await expect(password).toHaveValue('');
      await password.fill('short');
      await confirmReset();
      await expect(password).toHaveAttribute('aria-invalid', 'true');
      // The member's own username: only the server refuses it.
      await password.fill(username);
      await confirmReset();
      await expect(dialog.getByText(t('errors:field.password_too_weak'))).toBeVisible();
      await expectFitsWidth(page);
    });

    await test.step('a lost answer is repeated safely: the server changes the member once', async () => {
      const before = (await memberByUsername(api, username)).version;
      const keys: string[] = [];
      await page.route('**/reset-password', async (route) => {
        keys.push(route.request().headers()['idempotency-key'] ?? '');
        if (keys.length === 1) {
          // The server does the work, and the answer never arrives.
          await route.fetch();
          await route.abort();
        } else await route.continue();
      });
      await password.fill(secret());
      await confirmReset();
      await expect(main.getByText(t('members:passwordReset'))).toBeVisible();
      await page.unroute('**/reset-password');
      expect(keys.length).toBeGreaterThan(1);
      expect(new Set(keys).size).toBe(1);
      expect((await memberByUsername(api, username)).version).toBe(before + 1);
      await expectNotStored(page, secrets);
    });

    await test.step('a change by someone else is reported, not overwritten', async () => {
      await openReset();
      const { version } = await memberByUsername(api, username);
      const other = await api('patch', `/customers/${id}`, {
        version,
        displayName: `${renamed} B`,
      });
      expect(other.status()).toBe(200);
      await password.fill(secret());
      await confirmReset();
      await expect(dialog.getByText(t('staleTitle'))).toBeVisible();
      await dialog.getByRole('button', { name: t('reload'), ...exact }).click();
      await confirmReset();
      await expect(main.getByText(t('members:passwordReset'))).toBeVisible();
    });

    const change = async (action: 'disable' | 'enable') => {
      await main.getByRole('button', { name: t(`members:${action}`), ...exact }).click();
      await dialog.getByLabel(t('reason'), exact).fill('E2E check');
      await expectFitsWidth(page);
      await dialog.getByRole('button', { name: t(`members:${action}`), ...exact }).click();
      await expect(main.getByText(t(`members:${action}dDone`))).toBeVisible();
    };

    await test.step('disable, reset while disabled, enable', async () => {
      await change('disable');
      expect((await memberByUsername(api, username)).status).toBe('disabled');
      await openScreen(page, t, 'shell:members');
      await field('status').selectOption('disabled');
      await link.click();
      await openReset();
      await password.fill(secret());
      await confirmReset();
      await expect(main.getByText(t('members:passwordResetDisabled'), exact)).toBeVisible();
      // ADR 0027: a disabled member may be reset and stays disabled.
      expect((await memberByUsername(api, username)).status).toBe('disabled');
      await change('enable');
      expect((await memberByUsername(api, username)).status).toBe('active');
      await expectNotStored(page, secrets);
    });
  });
}

test('members: actions an operator may not do are hidden, and the API refuses them', async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(150_000);
  const tag = `${testInfo.project.name[0]}p${testInfo.repeatEachIndex}${testInfo.retry}`;
  const api = apiOf(page);
  const t = await signInOwner(page, 'en');
  // The token is picked up from the app's own requests.
  await openScreen(page, t, 'shell:members');
  await expect(page.getByRole('main').getByRole('searchbox')).toBeVisible();

  const branches = (await (await api('get', '/branches')).json()) as {
    items: { id: string; name: string }[];
  };
  const branchId = (name: string) => branches.items.find((branch) => branch.name === name)!.id;
  const mainBranch = branchId('Demo Main Branch');
  const north = branchId('Demo North Branch');
  const member = await created<Member>(api, '/customers', {
    username: `e2e_north_${tag}`,
    displayName: `North ${tag}`,
    temporaryPassword: newPassword(),
    consent: true,
    homeBranchId: north,
  });

  /** An operator of the main branch with these permissions, signed in on a screen of their own. */
  const operator = async (kind: string, permissions: string[]) => {
    const username = `e2e_${kind}_${tag}`;
    const temporaryPassword = newPassword();
    const password = newPassword();
    const set = await created<{ id: string }>(api, '/permission-sets', {
      name: `${kind} ${tag}`,
      permissions,
    });
    const person = await created<{ id: string; version: number }>(api, '/operators', {
      username,
      displayName: `${kind} ${tag}`,
      temporaryPassword,
    });
    const assigned = await api('put', `/operators/${person.id}/assignments`, {
      version: person.version,
      assignments: [{ permissionSetId: set.id, branchId: mainBranch }],
    });
    expect(assigned.status(), await assigned.text()).toBe(200);

    const theirs = await anotherPerson(browser);
    const theirApi = apiOf(theirs);
    await openApp(theirs, 'en');
    await signIn(theirs, t, username, temporaryPassword);
    const main = theirs.getByRole('main');
    await main.getByLabel(t('auth:currentPassword'), exact).fill(temporaryPassword);
    await main.getByLabel(t('auth:newPassword'), exact).fill(password);
    await main.getByLabel(t('auth:confirmNewPassword'), exact).fill(password);
    await main.getByRole('button', { name: t('auth:changePassword'), ...exact }).click();
    await expect(theirs.getByRole('heading', { level: 1, name: t('shell:home') })).toBeVisible();
    return { page: theirs, api: theirApi, main, id: person.id };
  };

  const actions = [
    'members:saveName',
    'members:disable',
    'members:enable',
    'members:resetPassword',
  ];
  const status = async (answer: ReturnType<Api>) => (await answer).status();

  await test.step('customers.view only: sees every member and can change none', async () => {
    const viewer = await operator('viewer', ['customers.view']);
    await openScreen(viewer.page, t, 'shell:members');
    await expect(viewer.main.getByRole('link', { name: t('members:add') })).toHaveCount(0);
    await viewer.main.locator(`a[href="/members/${member.id}"]`).click();
    await expect(
      viewer.page.getByRole('heading', { level: 1, name: member.displayName }),
    ).toBeVisible();
    for (const key of actions) {
      await expect(viewer.main.getByRole('button', { name: t(key), ...exact })).toHaveCount(0);
    }
    await expect(viewer.main.getByRole('textbox')).toHaveCount(0);
    await viewer.page.goto('/members/new');
    await expect(viewer.main.getByText(t('noPermission'))).toBeVisible();
    await expect(viewer.main.getByRole('textbox')).toHaveCount(0);

    const { id, version } = member;
    expect(
      await status(
        viewer.api('post', '/customers', {
          username: `e2e_no_${tag}`,
          displayName: 'No',
          temporaryPassword: newPassword(),
          consent: true,
          homeBranchId: mainBranch,
        }),
      ),
    ).toBe(403);
    expect(
      await status(viewer.api('patch', `/customers/${id}`, { version, displayName: 'No' })),
    ).toBe(403);
    expect(
      await status(
        viewer.api('post', `/customers/${id}/reset-password`, {
          version,
          temporaryPassword: newPassword(),
        }),
      ),
    ).toBe(403);
    for (const action of ['disable', 'enable']) {
      expect(
        await status(viewer.api('post', `/customers/${id}/${action}`, { version, reason: 'No' })),
        action,
      ).toBe(403);
    }
    await viewer.page.context().close();
  });

  await test.step('no member permission: no menu entry, no screen, nothing asked', async () => {
    const outsider = await operator('outsider', ['branches.view']);
    const nav = await navigation(outsider.page, t);
    await expect(nav.getByRole('link', { name: t('shell:members'), ...exact })).toHaveCount(0);
    const asked: string[] = [];
    outsider.page.on('request', (request) => asked.push(new URL(request.url()).pathname));
    for (const path of ['/members', `/members/${member.id}`, '/members/new']) {
      await outsider.page.goto(path);
      await expect(outsider.main.getByText(t('noPermission'))).toBeVisible();
    }
    expect(asked).toContain('/api/v1/auth/me');
    expect(asked.filter((path) => path.startsWith('/api/v1/customers'))).toEqual([]);
    expect(await status(outsider.api('get', '/customers'))).toBe(403);
    expect(await status(outsider.api('get', `/customers/${member.id}`))).toBe(403);
    await outsider.page.context().close();
  });

  await test.step('customers.manage in one branch: every member, but new ones only there', async () => {
    const desk = await operator('desk', ['customers.view', 'customers.manage']);
    await openScreen(desk.page, t, 'shell:members');
    await desk.main.getByRole('link', { name: t('members:add'), ...exact }).click();
    await expect(
      desk.main.getByLabel(t('members:homeBranch'), exact).getByRole('option'),
    ).toHaveText(['Demo Main Branch']);
    expect(
      await status(
        desk.api('post', '/customers', {
          username: `e2e_far_${tag}`,
          displayName: 'Far',
          temporaryPassword: newPassword(),
          consent: true,
          homeBranchId: north,
        }),
      ),
      // As for any branch outside the operator's reach: not found, and nothing is made.
    ).toBe(404);
    const made = await api('get', `/customers?q=e2e_far_${tag}`);
    expect(await made.json()).toMatchObject({ items: [] });

    // A member whose home is another branch.
    await desk.page.goto(`/members/${member.id}`);
    for (const key of ['members:saveName', 'members:disable', 'members:resetPassword']) {
      await expect(desk.main.getByRole('button', { name: t(key), ...exact })).toBeVisible();
    }

    // The permission is taken away while the screen is open.
    const { version } = (await (await api('get', `/operators/${desk.id}`)).json()) as {
      version: number;
    };
    const removed = await api('put', `/operators/${desk.id}/assignments`, {
      version,
      assignments: [],
    });
    expect(removed.status(), await removed.text()).toBe(200);
    await desk.main.getByRole('button', { name: t('members:disable'), ...exact }).click();
    const dialog = desk.page.getByRole('dialog');
    await dialog.getByLabel(t('reason'), exact).fill('E2E check');
    await dialog.getByRole('button', { name: t('members:disable'), ...exact }).click();
    for (const key of actions) {
      await expect(desk.page.getByRole('button', { name: t(key), ...exact })).toHaveCount(0);
    }
    const now = (await (await api('get', `/customers/${member.id}`)).json()) as Member;
    expect(now.status).toBe('active');
    await desk.page.context().close();
  });
});
