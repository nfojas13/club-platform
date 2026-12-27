// @vitest-environment node
/// <reference types="node" />
// Builds the app as it ships and checks what came out: the service worker, the manifest and that
// no development code is in it.
import { resources } from '@club/ui-shared';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const app = path.resolve(import.meta.dirname, '..');
const vite = path.join(
  path.dirname(createRequire(import.meta.url).resolve('vite/package.json')),
  'bin/vite.js',
);
const out = mkdtempSync(path.join(tmpdir(), 'manager-web-build-'));

const read = (file: string) => readFileSync(path.join(out, file), 'utf8');

beforeAll(() => {
  // The least favourable settings: none of them may bring the sample profile into a build.
  // --bypass-lock: acceptance.build.test.ts may be building at the same time, into its own folder.
  execFileSync(
    process.execPath,
    [vite, 'build', '--bypass-lock', '--mode', 'development', '--outDir', out],
    {
      cwd: app,
      env: { ...process.env, NODE_ENV: 'development' },
      stdio: 'pipe',
    },
  );
}, 120_000);

afterAll(() => rmSync(out, { recursive: true, force: true }));

interface Route {
  denylist: RegExp[];
}

/** Runs sw.js against a stand-in for Workbox and records what it asks for. */
function serviceWorker() {
  const precached: string[] = [];
  const routes: unknown[] = [];
  const used = new Set<string>();
  class NavigationRoute {
    denylist: RegExp[];
    constructor(_handler: unknown, options?: { denylist?: RegExp[] }) {
      this.denylist = options?.denylist ?? [];
    }
  }
  const functions: Record<string, unknown> = {
    NavigationRoute,
    precacheAndRoute: (entries: { url: string }[]) =>
      precached.push(...entries.map((entry) => entry.url)),
    createHandlerBoundToURL: (url: string) => url,
    registerRoute: (route: unknown) => routes.push(route),
    cleanupOutdatedCaches: () => {},
  };
  const workbox = new Proxy(functions, {
    get(target, name: string) {
      used.add(name);
      return target[name];
    },
  });
  const onMessage: ((event: { data: unknown }) => void)[] = [];
  let skipped = 0;
  const sandbox: Record<string, unknown> = {
    define: (_dependencies: string[], factory: (w: unknown) => void) => factory(workbox),
    addEventListener: (type: string, listener: (event: { data: unknown }) => void) => {
      if (type === 'message') onMessage.push(listener);
    },
    skipWaiting: () => (skipped += 1),
  };
  sandbox.self = sandbox;
  runInContext(read('sw.js'), createContext(sandbox));
  return {
    precached,
    routes,
    used: [...used].sort(),
    NavigationRoute,
    message: (data: unknown) => onMessage.forEach((listener) => listener({ data })),
    skipped: () => skipped,
  };
}

describe('service worker', () => {
  it('only precaches the app files and has no other caching', () => {
    const { precached, routes, used, NavigationRoute } = serviceWorker();
    // A runtime caching rule would add a strategy (NetworkFirst, CacheFirst ...) and a route.
    expect(used).toEqual([
      'NavigationRoute',
      'cleanupOutdatedCaches',
      'createHandlerBoundToURL',
      'precacheAndRoute',
      'registerRoute',
    ]);
    expect(routes).toHaveLength(1);
    expect(routes[0]).toBeInstanceOf(NavigationRoute);
    expect(precached).toContain('index.html');
    expect(precached.filter((url) => /^\/?(api|ws)\b/.test(url))).toEqual([]);
  });

  it('takes over only when the app asks it to', () => {
    const worker = serviceWorker();
    expect(worker.skipped()).toBe(0);
    worker.message({ type: 'SKIP_WAITING' });
    expect(worker.skipped()).toBe(1);
  });

  it('never answers a server address with the app', () => {
    const { denylist } = serviceWorker().routes[0] as Route;
    const refused = (url: string) => denylist.some((pattern) => pattern.test(url));
    for (const url of [
      '/api',
      '/api/',
      '/api/v1/auth/me',
      '/api?x=1',
      '/ws/v1/manager',
      '/health/live',
      '/metrics',
      '/__proxy/health',
    ]) {
      expect(refused(url), url).toBe(true);
    }
    for (const url of ['/', '/operators', '/permission-sets', '/apiary', '/branches?tab=api']) {
      expect(refused(url), url).toBe(false);
    }
  });
});

describe('the built app', () => {
  it('is installable: manifest, icons and a registered service worker', () => {
    const manifest = JSON.parse(read('manifest.webmanifest')) as {
      name: string;
      display: string;
      start_url: string;
      icons: { src: string; sizes: string }[];
    };
    expect(manifest.name).toBe(resources.en.shell.appName);
    expect(manifest.display).toBe('standalone');
    expect(manifest.start_url).toBe('/');
    expect(manifest.icons.map((icon) => icon.sizes)).toEqual(['192x192', '512x512', '512x512']);
    for (const icon of manifest.icons) {
      const png = readFileSync(path.join(out, icon.src));
      expect(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`).toBe(icon.sizes);
    }
    expect(read('index.html')).toContain('manifest.webmanifest');
    expect(read('registerSW.js')).toContain('/sw.js');
  });

  it('does not contain the development sample profile', () => {
    const files = readdirSync(out, { recursive: true, encoding: 'utf8' }).filter((file) =>
      /\.(js|html|map)$/.test(file),
    );
    expect(files.length).toBeGreaterThan(2);
    for (const file of files) {
      expect(read(file), file).not.toMatch(/sample-operator-dev-only|Sample Manila/);
    }
  });
});
