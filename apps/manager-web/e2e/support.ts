// Shared steps. Every visible text comes from packages/ui-shared, in the language under test.
import { randomBytes } from 'node:crypto';
import { resources, type Language } from '@club/ui-shared';
import { expect, test, type Browser, type Page } from '@playwright/test';

export type T = (key: string, values?: Record<string, string>) => string;

/** `t('auth:signIn')`; without a namespace the key is in `common`, as in the app. */
export function translator(language: Language): T {
  return (key, values = {}) => {
    const [namespace, rest] = key.includes(':')
      ? (key.split(':') as [string, string])
      : ['common', key];
    let found: unknown = resources[language][namespace as keyof (typeof resources)['en']];
    for (const part of rest.split('.')) found = (found as Record<string, unknown>)?.[part];
    if (typeof found !== 'string') throw new Error(`No string for ${key}`);
    return found.replace(/\{\{(\w+)\}\}/g, (_, name: string) => values[name] ?? '');
  };
}

function environment(name: string): string {
  const value = process.env[name];
  if (value === undefined) throw new Error(`${name} is set by global-setup.ts`);
  return value;
}

export const owner = () => ({
  username: environment('E2E_OWNER'),
  password: environment('E2E_OWNER_PASSWORD'),
});

/** A password that passes the policy and is made for this run only. */
export const newPassword = () => `Vx9-${randomBytes(12).toString('base64url')}`;

export const isPhone = (page: Page) => (page.viewportSize()?.width ?? 0) < 768;

/** A second person: a browser context of their own, on the same kind of screen. */
export async function anotherPerson(browser: Browser): Promise<Page> {
  const { use } = test.info().project;
  const context = await browser.newContext(use);
  return context.newPage();
}

/** Opens the app and picks the language on the sign-in screen, as a person would. */
export async function openApp(page: Page, language: Language): Promise<T> {
  const t = translator(language);
  await page.goto('/');
  await page.getByLabel(translator('en')('shell:language'), { exact: true }).selectOption(language);
  await expect(page.getByRole('heading', { name: t('auth:signIn') })).toBeVisible();
  return t;
}

export async function signIn(page: Page, t: T, username: string, password: string): Promise<void> {
  const main = page.getByRole('main');
  await main.getByLabel(t('auth:username'), { exact: true }).fill(username);
  await main.getByLabel(t('auth:password'), { exact: true }).fill(password);
  await main.getByRole('button', { name: t('auth:signIn'), exact: true }).click();
}

/** The navigation. On a phone it is behind the menu button, which this presses. */
export async function navigation(page: Page, t: T) {
  if (isPhone(page)) {
    await page.getByRole('button', { name: t('shell:openMenu') }).click();
  }
  const nav = page.getByRole('navigation', { name: t('shell:navigation') });
  await expect(nav).toBeVisible();
  return nav;
}

export async function openScreen(page: Page, t: T, label: string): Promise<void> {
  const nav = await navigation(page, t);
  await nav.getByRole('link', { name: t(label), exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: t(label) })).toBeVisible();
}

/** Nothing sticks out sideways. Checked on the phone, where it matters. */
export async function expectFitsWidth(page: Page): Promise<void> {
  const width = page.viewportSize()?.width ?? 0;
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
    'the page is wider than the screen',
  ).toBeLessThanOrEqual(width);
}
