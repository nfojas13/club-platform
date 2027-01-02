// P2-36 acceptance against the real API: a setup code made in the app adds PCs, which staff then
// rename, block, allow, replace and remove. The PCs use the real device routes (ADR 0023, 0027).
import { randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { LANGUAGES } from '@club/ui-shared';
import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  anotherPerson,
  expectFitsWidth,
  isPhone,
  newPassword,
  openApp,
  openScreen,
  owner,
  signIn,
  type T,
} from './support';

const exact = { exact: true } as const;

/** Screenshots for a person to look at, only when a folder is given. */
async function shot(page: Page, name: string) {
  const folder = process.env.E2E_SHOTS;
  if (folder) {
    await page.screenshot({
      path: path.join(folder, `${test.info().project.name}-${name}.png`),
      fullPage: true,
    });
  }
}

const CLIENT = '1.0.0';
const newMac = () =>
  `02:36:${[...randomBytes(4)].map((b) => b.toString(16).padStart(2, '0')).join(':')}`;

/** What a PC with this address and setup key is told when it says hello. */
async function hello(page: Page, setupKey: string, macAddress: string) {
  const answer = await page.request.post('/api/v1/devices/hello', {
    data: { setupKey, macAddress, clientVersion: CLIENT },
  });
  const body = (await answer.json()) as { code?: string; stationId?: string; stationName?: string };
  return { status: answer.status(), ...body };
}

/** A fitting dialog with buttons big enough to touch, on the phone. */
async function expectUsable(page: Page) {
  await expectFitsWidth(page);
  if (!isPhone(page)) return;
  const dialog = page.getByRole('dialog');
  if ((await dialog.count()) === 0) return;
  const box = (await dialog.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  expect(await dialog.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(
    0,
  );
  for (const button of await dialog.getByRole('button').all()) {
    const size = (await button.boundingBox())!;
    expect(size.height, await button.innerText()).toBeGreaterThanOrEqual(44);
  }
}

for (const language of LANGUAGES) {
  test(`added PCs (${language}): setup code, rename, block, allow, replace, remove, revoke`, async ({
    page,
    browser,
  }) => {
    test.setTimeout(150_000);
    let authorization = '';
    page.on('request', (request) => {
      authorization = request.headers().authorization ?? authorization;
    });
    const logged: string[] = [];
    page.on('console', (message) => logged.push(message.text()));

    const t: T = await openApp(page, language);
    const { username, password } = owner();
    await signIn(page, t, username, password);
    await expect(page.getByRole('heading', { level: 1, name: t('shell:home') })).toBeVisible();

    const me = (await (
      await page.request.get('/api/v1/auth/me', { headers: { authorization } })
    ).json()) as { branches: { id: string; name: string }[] };
    const branch = me.branches[0]!;

    // A group to move a seat into: the demo data has none.
    const group = `Zone ${randomBytes(3).toString('hex')}`;
    const made = await page.request.post(`/api/v1/branches/${branch.id}/host-groups`, {
      headers: { authorization, 'idempotency-key': randomUUID() },
      data: { name: group },
    });
    expect(made.ok(), await made.text()).toBe(true);

    await openScreen(page, t, 'shell:hosts');
    const switcher = page.getByRole('combobox', { name: t('shell:branchSwitcher') });
    if (await switcher.isVisible()) await switcher.selectOption(branch.id);
    await page.getByRole('link', { name: t('hosts:pcs'), ...exact }).click();

    const main = page.getByRole('main');
    const dialog = page.getByRole('dialog');
    const rows = page.getByRole('list', { name: t('hosts:pcs') }).getByRole('listitem');
    const row = (mac: string) => rows.filter({ hasText: mac });
    const action = (where: Locator, key: string) =>
      where.getByRole('button', { name: new RegExp(`^${t(`hosts:devices.${key}`)}: `) });
    const confirm = (key: string) => dialog.getByRole('button', { name: t(key), ...exact }).click();
    const said = (key: string) => expect(main.getByText(t(key), exact)).toBeVisible();

    // The setup code, made in the app.
    await main.getByRole('button', { name: t('hosts:setup.add'), ...exact }).click();
    await expectUsable(page);
    await dialog.getByRole('button', { name: t('hosts:setup.create'), ...exact }).click();
    await expect(dialog.getByText(t('hosts:setup.once'), exact)).toBeVisible();
    const code = (await dialog.locator('code').first().innerText()).trim();
    expect(code).toMatch(/^CLUB1:club\.e2e\.test:[A-Za-z0-9_-]{43}$/);
    const key = code.split(':').at(-1)!;
    // On screen as it opens, without scrolling: it is shown only this once.
    if (process.env.E2E_SHOTS) {
      await page.screenshot({
        path: path.join(
          process.env.E2E_SHOTS,
          `${test.info().project.name}-${language}-code-viewport.png`,
        ),
      });
    }
    await expect.soft(dialog.getByText(t('hosts:setup.once'), exact)).toBeInViewport({ ratio: 1 });
    await expect.soft(dialog.locator('code').first()).toBeInViewport({ ratio: 1 });
    await expectUsable(page);
    await shot(page, `${language}-code`);
    await dialog.getByRole('button', { name: t('hosts:setup.done'), ...exact }).click();
    await expect(dialog).toHaveCount(0);

    // Gone: from the page, the address, the browser's storage, its caches and the console.
    const kept = await page.evaluate(async () => {
      const cached: string[] = [];
      for (const name of await caches.keys()) {
        const cache = await caches.open(name);
        for (const request of await cache.keys()) {
          cached.push(request.url, await (await cache.match(request))!.text());
        }
      }
      return [
        document.documentElement.outerHTML,
        location.href,
        JSON.stringify({ ...localStorage }),
        JSON.stringify({ ...sessionStorage }),
        document.cookie,
        JSON.stringify(history.state),
        ...cached,
      ].join('\n');
    });
    expect(kept.includes(key), 'the setup key is still somewhere in the browser').toBe(false);
    expect(logged.join('\n').includes(key), 'the setup key was logged').toBe(false);

    // Two PCs connect by themselves and appear in the open list.
    const first = newMac();
    const second = newMac();
    const added = await hello(page, key, first);
    expect(added.status).toBe(200);
    const other = await hello(page, key, second);
    await expect(row(first)).toBeVisible({ timeout: 25_000 });
    await expect(row(second)).toBeVisible();
    await expect(row(first)).toContainText(added.stationName!);
    await expect(row(first)).toContainText(CLIENT);
    await expect(row(first)).toContainText(/\d+\.\d+\.\d+\.\d+|::1/);
    await expectUsable(page);
    await shot(page, `${language}-list`);

    // Rename and renumber through the seat.
    const name = `Renamed ${language} ${randomBytes(2).toString('hex')}`;
    const number =
      500 + randomBytes(1)[0]! + (isPhone(page) ? 1000 : 0) + (language === 'en' ? 0 : 300);
    await row(first).getByRole('link').click();
    await main.getByLabel(t('name'), exact).fill(name);
    await main.getByLabel(t('hosts:number'), exact).fill(String(number));
    await main.getByLabel(t('hosts:group'), exact).selectOption({ label: group });
    await main.getByRole('button', { name: t('hosts:save'), ...exact }).click();
    await said('hosts:seatSaved');
    await page.getByRole('link', { name: t('hosts:pcs'), ...exact }).click();
    await expect(row(first)).toContainText(name);
    await expect(row(first)).toContainText(t('hosts:seat', { number: String(number) }));

    // Block and allow again, as the PC sees them.
    await action(row(first), 'block').click();
    await expectUsable(page);
    await shot(page, `${language}-confirm-block`);
    await confirm('hosts:devices.block');
    await said('hosts:devices.blockedNow');
    await expect(row(first)).toContainText(t('hosts:devices.blocked'));
    expect(await hello(page, key, first)).toMatchObject({ status: 403, code: 'device_blocked' });
    await action(row(first), 'allow').click();
    await confirm('hosts:devices.allow');
    await said('hosts:devices.allowedNow');
    expect((await hello(page, key, first)).status).toBe(200);

    // A stale confirmation: somebody else changes the PC while it is open.
    await action(row(first), 'block').click();
    const devices = (await (
      await page.request.get(`/api/v1/branches/${branch.id}/devices?limit=200`, {
        headers: { authorization },
      })
    ).json()) as { items: { id: string; macAddress: string; version: number }[] };
    const target = devices.items.find((device) => device.macAddress === first)!;
    for (const [i, change] of ['block', 'allow'].entries()) {
      const answer = await page.request.post(
        `/api/v1/branches/${branch.id}/devices/${target.id}/${change}`,
        {
          headers: { authorization, 'idempotency-key': randomUUID() },
          data: { version: target.version + i },
        },
      );
      expect(answer.status(), await answer.text()).toBe(200);
    }
    await confirm('hosts:devices.block');
    await expect(dialog.getByText(t('staleTitle'), exact)).toBeVisible();
    await expectUsable(page);
    await confirm('reload');
    await expect(dialog.getByText(t('staleTitle'), exact)).toHaveCount(0);
    await dialog.getByRole('button', { name: t('cancel'), ...exact }).click();

    // Replace: the second, newly added PC takes the first one's seat.
    await action(row(second), 'replace').click();
    await dialog.getByLabel(t('hosts:devices.replaceSeat'), exact).selectOption(added.stationId!);
    await expectUsable(page);
    await shot(page, `${language}-replace`);
    await confirm('hosts:devices.replace');
    await said('hosts:devices.replaced');
    await expect(row(second)).toContainText(name);
    await expect(row(first)).toContainText(t('hosts:devices.removed'));
    expect(await hello(page, key, first)).toMatchObject({ status: 403, code: 'device_removed' });
    expect((await hello(page, key, second)).stationId).toBe(added.stationId);
    expect(other.stationId).not.toBe(added.stationId);

    // Remove: it stays away.
    await action(row(second), 'remove').click();
    await confirm('hosts:devices.remove');
    await said('hosts:devices.removedNow');
    await expect(row(second)).toContainText(t('hosts:devices.removed'));
    expect(await hello(page, key, second)).toMatchObject({ status: 403, code: 'device_removed' });
    await expectFitsWidth(page);

    // A third PC, left for the viewer to look at.
    const third = newMac();
    expect((await hello(page, key, third)).status).toBe(200);

    // An operator who may only view sees the PCs and no actions, on the real server.
    const tag = randomBytes(4).toString('hex');
    const viewer = { username: `view_${tag}`, temporary: newPassword(), own: newPassword() };
    const post = async <R>(url: string, data: object) => {
      const answer = await page.request.fetch(`/api/v1${url}`, {
        method: 'POST',
        headers: { authorization, 'idempotency-key': randomUUID() },
        data,
      });
      expect(answer.ok(), `${url}: ${await answer.text()}`).toBe(true);
      return (await answer.json()) as R;
    };
    const set = await post<{ id: string }>('/permission-sets', {
      name: `Viewer ${tag}`,
      permissions: ['hosts.view'],
    });
    const operator = await post<{ id: string; version: number }>('/operators', {
      username: viewer.username,
      displayName: `Viewer ${tag}`,
      temporaryPassword: viewer.temporary,
    });
    const put = await page.request.fetch(`/api/v1/operators/${operator.id}/assignments`, {
      method: 'PUT',
      headers: { authorization },
      data: {
        version: operator.version,
        assignments: [{ permissionSetId: set.id, branchId: branch.id }],
      },
    });
    expect(put.ok(), await put.text()).toBe(true);

    const theirs = await anotherPerson(browser);
    await openApp(theirs, language);
    await signIn(theirs, t, viewer.username, viewer.temporary);
    const theirMain = theirs.getByRole('main');
    await theirMain.getByLabel(t('auth:currentPassword'), exact).fill(viewer.temporary);
    await theirMain.getByLabel(t('auth:newPassword'), exact).fill(viewer.own);
    await theirMain.getByLabel(t('auth:confirmNewPassword'), exact).fill(viewer.own);
    await theirMain.getByRole('button', { name: t('auth:changePassword'), ...exact }).click();
    await expect(theirs.getByRole('heading', { level: 1, name: t('shell:home') })).toBeVisible();
    await openScreen(theirs, t, 'shell:hosts');
    await theirs.getByRole('link', { name: t('hosts:pcs'), ...exact }).click();
    const theirRows = theirs.getByRole('list', { name: t('hosts:pcs') }).getByRole('listitem');
    await expect(theirRows.filter({ hasText: third })).toBeVisible();
    await expect(theirMain.getByRole('button')).toHaveCount(0);
    await expect(theirRows.getByRole('link')).toHaveCount(0);
    await expectFitsWidth(theirs);
    await theirs.context().close();

    // Clean up through the app: remove the third PC and revoke the code.
    await page.reload();
    await action(row(third), 'remove').click();
    await confirm('hosts:devices.remove');
    await said('hosts:devices.removedNow');
    const keyIdButton = main
      .getByRole('list', { name: t('hosts:setup.title') })
      .getByRole('button')
      .first();
    await keyIdButton.click();
    await expectUsable(page);
    await confirm('hosts:setup.revoke');
    await said('hosts:setup.revoked');
    expect(await hello(page, key, newMac())).toMatchObject({
      status: 401,
      code: 'setup_key_invalid',
    });
  });
}
