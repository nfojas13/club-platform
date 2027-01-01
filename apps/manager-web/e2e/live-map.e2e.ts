// P2-25 acceptance in a real browser: 200 stations stay smooth, and the map is usable 360 px wide.
// HTTP and the live connection are answered by the test itself, so no seat data is needed and
// nothing reaches a database. The app under test is the built one.
import { resources } from '@club/ui-shared';
import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';

const en = resources.en.hosts.map;

const SEATS = 200;
const T0 = '2027-01-01T08:00:00.000Z';
const at = (seconds: number) => new Date(Date.parse(T0) + seconds * 1000).toISOString();
const LONG_NAME = 'Maria Cristina Delos Santos-Villanueva';

const seat = (number: number, status = 'in_use') => ({
  stationId: `s${number}`,
  number,
  name: `PC-${String(number).padStart(3, '0')}`,
  status,
  lockMode: number % 50 === 0 ? 'lock_off' : 'follow_image',
  staffLocked: false,
  blocked: number % 40 === 0,
  duplicate: number % 45 === 0,
  version: 1,
  ...(status === 'in_use'
    ? {
        session: {
          id: `ses${number}`,
          customerKind: 'member',
          displayName: number % 7 === 0 ? LONG_NAME : `Member ${number}`,
          status: 'active',
          startedAt: at(-3900),
          version: 1,
        },
      }
    : {}),
});

const STATUSES = [
  'in_use',
  'idle',
  'offline',
  'locked',
  'connection_lost',
  'maintenance',
  'out_of_order',
];

async function openMap(page: Page, withFloorPlan: boolean) {
  const stations = Array.from({ length: SEATS }, (_, i) =>
    seat(i + 1, STATUSES[i % STATUSES.length]),
  );
  const layouts = withFloorPlan
    ? [
        {
          id: 'f1',
          branchId: 'mnl',
          name: 'Floor 1',
          version: 1,
          // 20 seats a row, far wider than a phone.
          items: stations.map((station, i) => ({
            stationId: station.stationId,
            x: i % 20,
            y: Math.floor(i / 20),
            rotation: 0,
          })),
        },
      ]
    : [];
  const me = {
    id: 'ana',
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
    branches: [{ id: 'mnl', code: 'MNL', name: 'Manila', status: 'active', version: 1 }],
    permissions: [{ permission: 'hosts.view', allBranches: true }],
  };
  await page.route('**/api/v1/**', (route) => {
    const path = new URL(route.request().url()).pathname.replace('/api/v1', '');
    const answers: Record<string, unknown> = {
      '/auth/refresh': {
        accessToken: `h.${Buffer.from('{"sid":"s"}').toString('base64')}.s`,
        accessTokenExpiresAt: '2099-01-01T00:00:00Z',
      },
      '/auth/me': me,
      '/auth/activity': { applies: false, timeoutSeconds: 1800 },
      '/branches/mnl/live-map': { serverTime: T0, stations },
      '/branches/mnl/layouts': { items: layouts, page: {} },
    };
    return path in answers
      ? route.fulfill({ json: answers[path] })
      : route.fulfill({ status: 404, json: { status: 404, code: 'not_found' } });
  });

  let socket: WebSocketRoute | undefined;
  let sent = 0;
  const event = (type: string, data: unknown, seconds: number) =>
    socket!.send(
      JSON.stringify({
        id: `e${(sent += 1)}`,
        type,
        v: 1,
        branchId: 'mnl',
        occurredAt: at(seconds),
        data,
      }),
    );
  await page.routeWebSocket('**/ws/v1/manager', (ws) => {
    socket = ws;
    ws.onMessage((raw) => {
      const message = JSON.parse(String(raw)) as {
        type: string;
        requestId?: string;
        topics?: string[];
      };
      if (message.type === 'authenticate') {
        event(
          'connection.authenticated',
          { sessionId: 's', expiresInSeconds: 900, heartbeatIntervalSeconds: 25 },
          0,
        );
      } else if (message.type === 'subscribe') {
        event(
          'subscription.updated',
          { requestId: message.requestId, topics: message.topics, refused: [] },
          0,
        );
      } else {
        event('connection.heartbeat', {}, 0);
      }
    });
  });

  await page.goto('/pcs/map');
  await expect(page.getByText(en.live, { exact: true })).toBeVisible();
  await expect(page.locator('main li')).toHaveCount(SEATS);
  return {
    stations,
    update: (station: ReturnType<typeof seat>, seconds: number) =>
      event('station.updated', { station, removed: false }, seconds),
  };
}

const pageWidth = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth);

test.use({ serviceWorkers: 'block' });

test.describe('P2-25.5 200 stations on a slowed processor', () => {
  for (const withFloorPlan of [false, true]) {
    test(`${withFloorPlan ? 'floor plan' : 'numbered grid'}: one change and all 200 at once show quickly`, async ({
      page,
      context,
    }) => {
      const cdp = await context.newCDPSession(page);
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
      const opened = Date.now();
      const { stations, update } = await openMap(page, withFloorPlan);
      const firstShown = Date.now() - opened;

      await page.evaluate(() => {
        const found: number[] = [];
        (window as unknown as { long: number[] }).long = found;
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) found.push(entry.duration);
        }).observe({ entryTypes: ['longtask'] });
      });

      let started = Date.now();
      update(seat(2, 'maintenance'), 1);
      await expect(page.locator('main li').filter({ hasText: 'PC-002' })).toContainText(
        en.status.maintenance,
      );
      const one = Date.now() - started;

      started = Date.now();
      stations.forEach((station, i) =>
        update({ ...station, status: 'out_of_order' }, 2 + i / 1000),
      );
      await expect(page.locator('main li').filter({ hasText: en.status.out_of_order })).toHaveCount(
        SEATS,
      );
      const all = Date.now() - started;

      // The ticking of the time used must not block either.
      await page.waitForTimeout(6000);
      const long = await page.evaluate(() => (window as unknown as { long: number[] }).long);
      const longest = Math.max(0, ...long);
      console.log(
        `${withFloorPlan ? 'floor' : 'grid'}: first ${firstShown} ms, one ${one} ms, ` +
          `all ${all} ms, longest task ${Math.round(longest)} ms, long tasks ${long.length}`,
      );
      expect(firstShown).toBeLessThan(10_000);
      expect(one).toBeLessThan(1000);
      expect(all).toBeLessThan(3000);
      expect(longest).toBeLessThan(1000);
    });
  }
});

test.describe('P2-25.5 360 px wide', () => {
  test.use({ viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true });

  test('the numbered grid fits and scrolls down to the last seat', async ({ page }, info) => {
    await openMap(page, false);
    expect(await pageWidth(page)).toBe(360);
    const clipped = await page.locator('main li').evaluateAll(
      (seats) =>
        seats.filter((li) => {
          const box = li.getBoundingClientRect();
          return box.left < 0 || box.right > 360 || li.scrollWidth > li.clientWidth;
        }).length,
    );
    expect(clipped).toBe(0);
    await page.screenshot({ path: info.outputPath('grid-360.png') });
    await page.locator('main li').last().scrollIntoViewIfNeeded();
    await expect(page.locator('main li').last()).toBeInViewport();
  });

  test('a wide floor plan scrolls inside itself, by touch and keyboard', async ({ page }, info) => {
    await openMap(page, true);
    expect(await pageWidth(page)).toBe(360);
    const plan = page.getByRole('region', { name: en.floor.replace('{{name}}', 'Floor 1') });
    const sizes = await plan.evaluate((node) => [node.clientWidth, node.scrollWidth]);
    expect(sizes[0]).toBeLessThanOrEqual(360);
    expect(sizes[1]).toBeGreaterThan(360);
    await page.screenshot({ path: info.outputPath('floor-360.png') });
    await plan.focus();
    await page.keyboard.press('ArrowRight');
    await expect.poll(() => plan.evaluate((node) => node.scrollLeft)).toBeGreaterThan(0);
    await page.locator('main li').last().scrollIntoViewIfNeeded();
    await expect(page.locator('main li').last()).toBeInViewport();
    expect(await pageWidth(page)).toBe(360);

    const view = page.getByLabel(en.view, { exact: true });
    expect((await view.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await view.selectOption('');
    await expect(plan).toHaveCount(0);
    await expect(page.locator('main li')).toHaveCount(SEATS);
    expect(await pageWidth(page)).toBe(360);
  });

  test('each status has a colour of its own, and its words', async ({ page }) => {
    await openMap(page, false);
    const colours = new Set<string>();
    for (const status of STATUSES) {
      const tile = page.locator('main li').nth(STATUSES.indexOf(status));
      await expect(tile).toContainText(en.status[status as keyof typeof en.status]);
      await expect(tile.locator('svg')).toBeVisible();
      colours.add(await tile.evaluate((node) => getComputedStyle(node).borderTopColor));
    }
    expect(colours.size).toBe(STATUSES.length);
  });
});
