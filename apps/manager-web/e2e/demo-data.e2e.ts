// The demo data is loaded without anyone typing (global setup).
import { expect, test } from '@playwright/test';
import { openApp, openScreen, owner, signIn } from './support';

test('the demo data of db:seed is there', async ({ page }) => {
  const t = await openApp(page, 'en');
  await signIn(page, t, owner().username, owner().password);
  const main = page.getByRole('main');
  await expect(page.getByRole('heading', { level: 1, name: t('shell:home') })).toBeVisible();

  await openScreen(page, t, 'shell:branches');
  await expect(main.getByText('Demo Main Branch')).toBeVisible();
  await expect(main.getByText('Demo North Branch')).toBeVisible();

  await openScreen(page, t, 'shell:permissionSets');
  await expect(main.getByText('Cashier', { exact: true })).toBeVisible();

  await openScreen(page, t, 'shell:operators');
  await expect(main.getByText('Demo Cashier')).toBeVisible();
});
