// The phase demo of docs/architecture/07-phase-1-tasks.md, in both languages, on a computer and on a
// phone (the two projects of playwright.config.ts).
import { randomUUID } from 'node:crypto';
import { LANGUAGES } from '@club/ui-shared';
import { expect, test } from '@playwright/test';
import {
  anotherPerson,
  expectFitsWidth,
  navigation,
  newPassword,
  openApp,
  openScreen,
  owner,
  signIn,
} from './support';

for (const language of LANGUAGES) {
  test(`phase demo (${language}): the owner sets up an operator, who sees and may do only that, and is signed out when revoked`, async ({
    page,
    browser,
  }, testInfo) => {
    // Each of the four runs shares one database: names of its own.
    const tag = `${testInfo.project.name}-${language}-${testInfo.repeatEachIndex}`;
    const branch = {
      code: `E2E-${testInfo.project.name[0]}${language}${testInfo.repeatEachIndex}`.toUpperCase(),
      name: `Branch ${tag}`,
    };
    const set = `Set ${tag}`;
    const person = { name: `Operator ${tag}`, username: `e2e_${tag}`.replaceAll('-', '_') };
    const temporaryPassword = newPassword();
    const ownPassword = newPassword();

    const t = await test.step('the owner signs in', async () => {
      const t = await openApp(page, language);
      const { username, password } = owner();
      await signIn(page, t, username, password);
      await expect(page.getByRole('heading', { level: 1, name: t('shell:home') })).toBeVisible();
      return t;
    });
    const main = page.getByRole('main');

    await test.step('the owner creates a branch', async () => {
      await openScreen(page, t, 'shell:branches');
      await main.getByRole('link', { name: t('organization:addBranch') }).click();
      await main.getByLabel(t('organization:branchCode'), { exact: true }).fill(branch.code);
      await main.getByLabel(t('name'), { exact: true }).fill(branch.name);
      await expectFitsWidth(page);
      await main.getByRole('button', { name: t('create'), exact: true }).click();
      await expect(main.getByText(t('organization:branchCreated'))).toBeVisible();
    });

    await test.step('the owner creates a permission set that only lets one see branches', async () => {
      await openScreen(page, t, 'shell:permissionSets');
      await main.getByRole('link', { name: t('permissionSets:add') }).click();
      await main.getByLabel(t('permissionSets:name'), { exact: true }).fill(set);
      await main
        .getByRole('checkbox', {
          name: t('permissionSets:permission.branches.view'),
          exact: true,
        })
        .check();
      await expectFitsWidth(page);
      await main.getByRole('button', { name: t('create'), exact: true }).click();
      await expect(main.getByText(t('permissionSets:created'))).toBeVisible();
    });

    await test.step('the owner creates an operator and gives it that set for the branch', async () => {
      await openScreen(page, t, 'shell:operators');
      await main.getByRole('link', { name: t('operators:add') }).click();
      await main.getByLabel(t('operators:displayName'), { exact: true }).fill(person.name);
      await main.getByLabel(t('operators:username'), { exact: true }).fill(person.username);
      await main
        .getByLabel(t('operators:temporaryPassword'), { exact: true })
        .fill(temporaryPassword);
      await main.getByRole('button', { name: t('create'), exact: true }).click();
      await expect(main.getByText(t('operators:created'))).toBeVisible();

      await main
        .getByLabel(t('operators:permissionSet'), { exact: true })
        .selectOption({ label: set });
      await main
        .getByLabel(t('operators:branch'), { exact: true })
        .selectOption({ label: branch.name });
      await main.getByRole('button', { name: t('operators:addAssignment'), exact: true }).click();
      await expectFitsWidth(page);
      await main.getByRole('button', { name: t('operators:saveAccess'), exact: true }).click();
      await page
        .getByRole('dialog')
        .getByRole('button', { name: t('confirm') })
        .click();
      await expect(main.getByText(t('operators:accessSaved'))).toBeVisible();
    });

    const theirs = await anotherPerson(browser);
    // Lets the test move this browser's time on later, instead of waiting for it.
    await theirs.clock.install();
    let authorization: string | undefined;
    theirs.on('request', (request) => {
      authorization = request.headers().authorization ?? authorization;
    });
    const theirMain = theirs.getByRole('main');

    await test.step('the operator signs in and must choose a password', async () => {
      await openApp(theirs, language);
      await signIn(theirs, t, person.username, temporaryPassword);
      await expect(theirMain.getByText(t('auth:mustChangePassword'))).toBeVisible();
      await theirMain
        .getByLabel(t('auth:currentPassword'), { exact: true })
        .fill(temporaryPassword);
      await theirMain.getByLabel(t('auth:newPassword'), { exact: true }).fill(ownPassword);
      await theirMain.getByLabel(t('auth:confirmNewPassword'), { exact: true }).fill(ownPassword);
      await theirMain.getByRole('button', { name: t('auth:changePassword'), exact: true }).click();
      await expect(theirs.getByRole('heading', { level: 1, name: t('shell:home') })).toBeVisible();
    });

    await test.step('the UI hides what the operator may not do', async () => {
      const nav = await navigation(theirs, t);
      await expect(nav.getByRole('link')).toHaveText([t('shell:home'), t('shell:branches')]);
      await nav.getByRole('link', { name: t('shell:branches'), exact: true }).click();
      await expect(theirMain.getByText(branch.name)).toBeVisible();
      await expect(theirMain.getByRole('link', { name: t('organization:addBranch') })).toHaveCount(
        0,
      );
      await expectFitsWidth(theirs);

      // A typed address is no way round, and nothing is asked of the server for it.
      const asked: string[] = [];
      theirs.on('request', (request) => asked.push(new URL(request.url()).pathname));
      await theirs.goto('/operators');
      await expect(theirMain.getByText(t('shell:noPermissionTitle'))).toBeVisible();
      await expect(theirMain.getByRole('link', { name: t('operators:add') })).toHaveCount(0);
      // The listener did record what the app asked, so an empty list below means something.
      expect(asked).toContain('/api/v1/auth/me');
      expect(asked.filter((path) => path.startsWith('/api/v1/operators'))).toEqual([]);
    });

    // The operator's own token, sent past the UI.
    const asOperator = (method: 'get' | 'post', path: string, data?: object) =>
      theirs.request.fetch(`/api/v1${path}`, {
        method,
        headers: {
          authorization: authorization ?? '',
          ...(data === undefined ? {} : { 'idempotency-key': randomUUID() }),
        },
        ...(data === undefined ? {} : { data }),
      });

    await test.step('the API refuses what the operator may not do', async () => {
      expect(authorization).toMatch(/^Bearer /);
      expect((await asOperator('get', '/branches')).status()).toBe(200);
      for (const path of ['/operators', '/permission-sets', '/organization']) {
        expect((await asOperator('get', path)).status(), `GET ${path}`).toBe(403);
      }
      const refused = await asOperator('post', '/branches', {
        code: `${branch.code}-X`,
        name: `${branch.name} X`,
      });
      expect(refused.status(), 'POST /branches').toBe(403);
      expect(await refused.json()).toMatchObject({ code: 'forbidden' });
    });

    await test.step('the owner revokes the session, and the operator is signed out', async () => {
      await main.getByRole('button', { name: t('operators:signOutDevices'), exact: true }).click();
      await page
        .getByRole('dialog')
        .getByRole('button', { name: t('operators:signOutDevices'), exact: true })
        .click();
      await expect(main.getByText(t('operators:signedOutDone'))).toBeVisible();

      // At once for the server.
      expect((await asOperator('get', '/branches')).status()).toBe(401);
      // And on the screen, with nobody touching it: the app asks who it is every minute.
      await theirs.clock.fastForward('01:00');
      await expect(theirs.getByText(t('auth:sessionEnded'))).toBeVisible();
      await expect(theirs.getByRole('heading', { name: t('auth:signIn') })).toBeVisible();
      await expect(theirs.getByRole('navigation')).toHaveCount(0);
      await expectFitsWidth(theirs);
    });

    await theirs.context().close();
  });
}
