// P1-38 (ADR 0021) in a real browser, whose input is trusted: the built app against the real API.
// Nothing waits for minutes: the stored last activity is moved into the past, and the focus event
// makes each tab ask the server again, as after coming back to the window.
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { openApp, owner, signIn } from './support';

const here = path.dirname(fileURLToPath(import.meta.url));
/** The server's PostgreSQL client: the web app has none of its own. */
const pg = createRequire(path.resolve(here, '../../server/package.json'))('pg') as {
  Client: new (options: { connectionString: string }) => {
    connect(): Promise<void>;
    query(text: string, values: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
    end(): Promise<void>;
  };
};

async function sql(text: string, values: unknown[]) {
  const client = new pg.Client({ connectionString: process.env.E2E_ADMIN_DATABASE_URL! });
  await client.connect();
  try {
    return (await client.query(text, values)).rows;
  } finally {
    await client.end();
  }
}

/** Leaves the owner's live sessions `seconds` before the server ends them (limit 30 min + 60 s). */
const leave = (seconds: number) =>
  sql(
    `UPDATE operator_sessions s SET last_activity_at = now() - make_interval(secs => $2)
     FROM operators o WHERE o.id = s.operator_id AND o.username = $1 AND s.revoked_at IS NULL`,
    [owner().username, 1860 - seconds],
  );

const comeBack = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event('focus')));

test('idle sign-out: the warning keeps the session, at zero every tab signs out and a reload does not restore it', async ({
  page,
  context,
}) => {
  const t = await openApp(page, 'en');
  await signIn(page, t, owner().username, owner().password);
  const home = (tab: Page) => tab.getByRole('heading', { level: 1, name: t('shell:home') });
  await expect(home(page)).toBeVisible();

  const [cookie] = (await context.cookies()).filter((c) => c.name === '__Secure-club_refresh');
  expect(cookie?.expires, 'a session cookie, which closing the browser removes').toBe(-1);

  const second = await context.newPage();
  await second.goto('/');
  await expect(home(second)).toBeVisible();

  const warning = (tab: Page) => tab.getByRole('dialog', { name: t('auth:stillThereTitle') });
  await leave(45);
  await comeBack(page);
  await expect(warning(page)).toBeVisible();
  await warning(page)
    .getByRole('button', { name: t('auth:stillThereStay') })
    .click();
  await expect(warning(page)).toBeHidden();
  await expect
    .poll(async () => {
      const [row] = await sql(
        `SELECT extract(epoch FROM now() - max(s.last_activity_at))::int AS age
         FROM operator_sessions s JOIN operators o ON o.id = s.operator_id WHERE o.username = $1`,
        [owner().username],
      );
      return row?.age as number;
    })
    .toBeLessThan(30);

  await leave(6);
  await comeBack(page);
  await comeBack(second);
  for (const tab of [page, second]) {
    await expect(tab.getByRole('heading', { name: t('auth:signIn') })).toBeVisible({
      timeout: 30_000,
    });
    await expect(tab.getByText(t('auth:idleSignedOut'))).toBeVisible();
  }

  await page.reload();
  await expect(page.getByRole('heading', { name: t('auth:signIn') })).toBeVisible();
  await expect(home(page)).toHaveCount(0);
});
