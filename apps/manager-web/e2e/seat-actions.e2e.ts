// P2-26 acceptance against the real API: seat actions done from the live map, on a desktop and on a
// 360 px phone, in English and Filipino. The PC is a stand-in that uses the real device routes and
// host socket (ADR 0023, 0024, 0027); nothing is faked on the server.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LANGUAGES } from '@club/ui-shared';
import { expect, test, type Page } from '@playwright/test';
import {
  expectFitsWidth,
  isPhone,
  navigation,
  newPassword,
  openApp,
  owner,
  signIn,
  type T,
} from './support';

const exact = { exact: true } as const;

const here = path.dirname(fileURLToPath(import.meta.url));
/** The server's PostgreSQL client: the web app has none of its own. */
const pg = createRequire(path.resolve(here, '../../server/package.json'))('pg') as {
  Client: new (options: { connectionString: string }) => {
    connect(): Promise<void>;
    query(text: string, values: unknown[]): Promise<unknown>;
    end(): Promise<void>;
  };
};

async function sql(text: string, values: unknown[]) {
  const client = new pg.Client({ connectionString: process.env.E2E_ADMIN_DATABASE_URL! });
  await client.connect();
  try {
    await client.query(text, values);
  } finally {
    await client.end();
  }
}

/**
 * A setup key written straight into the database: the e2e API has no PC_SERVER_NAME, so it refuses
 * to make setup codes. Stored as the server stores one (ADR 0027).
 */
async function setupKey(branchId: string) {
  const id = randomUUID();
  const key = randomBytes(32);
  const hash = createHash('sha256').update(key).digest();
  await sql(
    `INSERT INTO setup_keys (id, branch_id, slot, key_hash, key_id) VALUES ($1, $2, 1, $3, $4)`,
    [
      id,
      branchId,
      hash.toString('hex'),
      createHash('sha256').update(hash).digest('hex').slice(0, 16),
    ],
  );
  return {
    key: key.toString('base64url'),
    revoke: () => sql('UPDATE setup_keys SET revoked_at = now() WHERE id = $1', [id]),
  };
}

/** Calls the API with the token of whoever is signed in on this page. */
function apiOf(page: Page) {
  let authorization = '';
  page.on('request', (request) => {
    authorization = request.headers().authorization ?? authorization;
  });
  return async <R>(method: 'get' | 'post' | 'patch', path: string, data?: object): Promise<R> => {
    const answer = await page.request.fetch(`/api/v1${path}`, {
      method,
      headers: {
        authorization,
        ...(method === 'post' ? { 'idempotency-key': randomUUID() } : {}),
      },
      ...(data === undefined ? {} : { data }),
    });
    expect(answer.ok(), `${method} ${path}: ${await answer.text()}`).toBe(true);
    return (await answer.json()) as R;
  };
}

interface Frame {
  type: string;
  data: Record<string, unknown>;
}

/** A PC: added by hello, connected to the host socket, heartbeating, collecting what it is sent. */
async function fakePc(page: Page, setupKey: string) {
  const macAddress = `02:26:${[...randomBytes(4)].map((b) => b.toString(16).padStart(2, '0')).join(':')}`;
  const bootId = randomUUID();
  const clientVersion = '1.0.0';
  const post = async <R>(path: string, data: object): Promise<R> => {
    const answer = await page.request.post(`/api/v1${path}`, { data });
    expect(answer.ok(), `${path}: ${await answer.text()}`).toBe(true);
    return (await answer.json()) as R;
  };
  const added = await post<{ stationId: string }>('/devices/hello', {
    setupKey,
    macAddress,
    clientVersion,
  });
  const { accessToken } = await post<{ accessToken: string }>('/devices/token', {
    setupKey,
    macAddress,
    bootId,
    clientVersion,
  });

  const port = process.env.API_PORT;
  if (!port) throw new Error('API_PORT is set by global-setup.ts');
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/v1/host`);
  const frames: Frame[] = [];
  socket.addEventListener('message', (event) => {
    frames.push(JSON.parse(String(event.data)) as Frame);
  });
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve());
    socket.addEventListener('error', () => reject(new Error('The host socket did not open')));
  });
  socket.send(JSON.stringify({ type: 'authenticate', accessToken, bootId, clientVersion }));
  const beat = setInterval(
    () => socket.send(JSON.stringify({ type: 'heartbeat', bootId, clientVersion })),
    5000,
  );
  await expect.poll(() => frames.some((frame) => frame.type === 'host.authenticated')).toBe(true);
  return {
    stationId: added.stationId,
    commands: () => frames.filter((f) => f.type === 'host.command').map((f) => f.data),
    seatState: () => frames.filter((f) => f.type === 'host.seat_state').at(-1)?.data,
    async disconnect() {
      clearInterval(beat);
      if (socket.readyState === WebSocket.CLOSED) return;
      const closed = new Promise((resolve) => socket.addEventListener('close', resolve));
      socket.close();
      await closed;
    },
  };
}

async function openSeat(page: Page, seatName: string) {
  await page.locator('main li').filter({ hasText: seatName }).getByRole('button').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  return dialog;
}

/** On a phone the dialog stays on the screen and its buttons are big enough to touch. */
async function expectUsableDialog(page: Page) {
  if (!isPhone(page)) return;
  await expectFitsWidth(page);
  const dialog = page.getByRole('dialog');
  const box = (await dialog.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  expect(await dialog.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(
    0,
  );
  for (const button of await dialog.getByRole('button').all()) {
    const size = (await button.boundingBox())!;
    expect(size.height, await button.innerText()).toBeGreaterThanOrEqual(44);
    expect(size.width, await button.innerText()).toBeGreaterThanOrEqual(44);
  }
}

for (const language of LANGUAGES) {
  test(`seat actions (${language}): lock, maintenance, sign-in and sign-out on a real server`, async ({
    page,
  }) => {
    test.setTimeout(150_000);
    const api = apiOf(page);
    const t: T = await openApp(page, language);
    const { username, password } = owner();
    await signIn(page, t, username, password);
    await expect(page.getByRole('heading', { level: 1, name: t('shell:home') })).toBeVisible();

    await (
      await navigation(page, t)
    )
      .getByRole('link', { name: t('shell:hosts'), ...exact })
      .click();
    await page.getByRole('link', { name: t('hosts:map.title'), ...exact }).click();
    await expect(page.getByText(t('hosts:map.live'), exact)).toBeVisible();

    const me = await api<{ branches: { id: string }[] }>('get', '/auth/me');
    const branchId = me.branches[0]!.id;
    const switcher = page.getByRole('combobox', { name: t('shell:branchSwitcher') });
    if (await switcher.isVisible()) await switcher.selectOption(branchId);
    const settings = await api<{ version: number; guestSignInEnabled: boolean }>(
      'get',
      `/branches/${branchId}/pc-settings`,
    );
    if (!settings.guestSignInEnabled) {
      await api('patch', `/branches/${branchId}/pc-settings`, {
        version: settings.version,
        guestSignInEnabled: true,
      });
    }
    const code = await setupKey(branchId);
    const member = await api<{ displayName: string }>('post', '/customers', {
      username: `seat-${randomBytes(4).toString('hex')}`,
      displayName: `Seat Member ${randomBytes(3).toString('hex')}`,
      temporaryPassword: newPassword(),
      consent: true,
      homeBranchId: branchId,
    });

    let pc: Awaited<ReturnType<typeof fakePc>> | undefined;
    try {
      pc = await fakePc(page, code.key);
      const { items } = await api<{ items: { id: string; name: string }[] }>(
        'get',
        `/branches/${branchId}/stations?limit=100`,
      );
      const seatName = items.find((station) => station.id === pc!.stationId)!.name;
      const tile = page.locator('main li').filter({ hasText: seatName });
      await expect(tile).toContainText(t('hosts:map.status.idle'));

      const dialog = await openSeat(page, seatName);
      const press = (key: string) => dialog.getByRole('button', { name: t(key), ...exact }).click();
      const done = (key: string) => expect(dialog.getByText(t(key), exact)).toBeVisible();
      await expectUsableDialog(page);

      // Lock and unlock. The PC is told, and the map follows.
      await press('hosts:action.lock');
      await done('hosts:action.applied.lock');
      await expect(tile).toContainText(t('hosts:map.status.locked'));
      await expect.poll(() => pc!.seatState()?.staffLocked).toBe(true);
      await press('hosts:action.unlock');
      await done('hosts:action.applied.unlock');
      await expect(tile).toContainText(t('hosts:map.status.idle'));
      await expect.poll(() => pc!.seatState()?.staffLocked).toBe(false);

      // Maintenance on and off, each after a question.
      await press('hosts:action.maintenanceOn');
      await expect(dialog.getByText(t('hosts:action.confirm.maintenanceOn'), exact)).toBeVisible();
      await expectUsableDialog(page);
      await press('hosts:action.maintenanceOn');
      await done('hosts:action.maintenanceStarted');
      await expect(tile).toContainText(t('hosts:map.status.maintenance'));
      // The server refuses a sign-in here, and the operator is told in their language.
      await press('hosts:action.signIn');
      await press('hosts:action.signInGuest');
      await done('errors:problem.station_unavailable');
      await press('back');
      await press('hosts:action.maintenanceOff');
      await press('hosts:action.maintenanceOff');
      await done('hosts:action.maintenanceEnded');
      await expect(tile).toContainText(t('hosts:map.status.idle'));

      // A guest, then sign out.
      await press('hosts:action.signIn');
      await expectUsableDialog(page);
      await press('hosts:action.signInGuest');
      await done('hosts:action.signedIn');
      await expect(tile).toContainText(t('hosts:map.status.in_use'));
      await press('hosts:action.signOut');
      await press('hosts:action.signOut');
      await done('hosts:action.signedOut');
      await expect(tile).toContainText(t('hosts:map.status.idle'));

      // A member, then restart, which ends the session and reaches the PC.
      await press('hosts:action.signIn');
      await dialog
        .getByRole('button', {
          name: t('hosts:action.signInMember', { name: member.displayName }),
        })
        .click();
      await done('hosts:action.signedIn');
      await expect(tile).toContainText(member.displayName);
      await press('hosts:action.restart');
      await press('hosts:action.restart');
      await done('hosts:action.sent.restart');
      await expect(tile).toContainText(t('hosts:map.status.idle'));
      await expect.poll(() => pc!.commands().map((c) => c.command)).toEqual(['restart']);

      // A message and a shut down.
      await press('hosts:action.message');
      await dialog
        .getByRole('textbox', { name: t('hosts:action.messageText'), ...exact })
        .fill('Salamat po');
      await expectUsableDialog(page);
      await press('hosts:action.send');
      await done('hosts:action.sent.message');
      await press('hosts:action.shutdown');
      await press('hosts:action.shutdown');
      await done('hosts:action.sent.shutdown');
      await expect
        .poll(() => pc!.commands().map((c) => c.command))
        .toEqual(['restart', 'message', 'shutdown']);

      // The PC goes away: wake is answered, and a message is refused as offline.
      await pc.disconnect();
      await expect(tile).toContainText(t('hosts:map.status.offline'));
      await press('hosts:action.wake');
      // No LAN helper runs beside this API.
      await done('errors:problem.wake_unavailable');
      await press('hosts:action.message');
      await dialog
        .getByRole('textbox', { name: t('hosts:action.messageText'), ...exact })
        .fill('Salamat po');
      await press('hosts:action.send');
      await done('errors:problem.station_offline');
      await expectUsableDialog(page);
    } finally {
      await pc?.disconnect();
      await code.revoke();
    }
  });
}
