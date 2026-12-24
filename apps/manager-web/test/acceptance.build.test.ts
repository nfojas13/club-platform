// @vitest-environment node
/**
 * P1-24 acceptance tests for what is built and served: production build, service worker,
 * manifest, development proxy and .env.example. Builds go to a temporary folder. The only
 * network is loopback, to a stand-in server started here.
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { createServer as createVite, loadConfigFromFile, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const app = path.resolve(import.meta.dirname, '..');
const repo = path.resolve(app, '../..');
const vite = path.join(app, 'node_modules/vite/bin/vite.js');
const temp = mkdtempSync(path.join(tmpdir(), 'p1-24-'));
afterAll(() => rmSync(temp, { recursive: true, force: true }));

// --bypass-lock: build.test.ts may be building at the same time, into its own folder.
async function build(name: string, args: string[] = [], env: Record<string, string> = {}) {
  const out = path.join(temp, name);
  await promisify(execFile)(
    process.execPath,
    [vite, 'build', '--bypass-lock', '--outDir', out, '--emptyOutDir', ...args],
    { cwd: app, env: { ...process.env, NODE_ENV: 'production', ...env } },
  );
  return out;
}

const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? files(full) : [full];
  });

/** Text that only the development sample profile contains. */
const SAMPLE = /sample-operator-dev-only|Sample Owner|Sample Club|Sample Manila|Sample Cebu/;

describe('a build shows no sample profile', () => {
  it.each<[string, string[], Record<string, string>]>([
    ['default', [], {}],
    ['--mode development', ['--mode', 'development'], {}],
    ['NODE_ENV=development', [], { NODE_ENV: 'development' }],
  ])(
    'built with %s',
    async (name, args, env) => {
      const out = await build(name.replace(/\W+/g, '-'), args, env);
      const all = files(out);
      expect(all.length).toBeGreaterThan(3);
      expect(all.filter((file) => SAMPLE.test(readFileSync(file, 'utf8')))).toEqual([]);
    },
    60_000,
  );
});

// ---------------------------------------------------------------- service worker and manifest

interface Recorded {
  precached: string[];
  navigation: { url: string; deny: RegExp[] }[];
  otherRoutes: unknown[];
  workboxCalls: string[];
  listeners: string[];
}

/** Runs the generated sw.js against a stand-in for Workbox and records what it registers. */
function runServiceWorker(source: string): Recorded {
  const seen: Recorded = {
    precached: [],
    navigation: [],
    otherRoutes: [],
    workboxCalls: [],
    listeners: [],
  };
  class NavigationRoute {
    constructor(
      readonly url: string,
      readonly options: { denylist?: RegExp[] },
    ) {}
  }
  const stubs: Record<string, unknown> = {
    NavigationRoute,
    precacheAndRoute: (entries: { url: string }[]) => {
      seen.precached = entries.map((entry) => entry.url);
    },
    createHandlerBoundToURL: (url: string) => url,
    cleanupOutdatedCaches: () => {},
    registerRoute: (route: unknown) => {
      if (route instanceof NavigationRoute) {
        seen.navigation.push({ url: route.url, deny: route.options.denylist ?? [] });
      } else seen.otherRoutes.push(route);
    },
  };
  const workbox = new Proxy(stubs, {
    get(target, name: string) {
      seen.workboxCalls.push(name);
      if (!(name in target)) throw new Error(`sw.js uses workbox.${name}`);
      return target[name];
    },
  });
  const self = {
    define: (_deps: string[], factory: (wb: unknown) => void) => factory(workbox),
    addEventListener: (type: string) => seen.listeners.push(type),
    skipWaiting: () => {},
  };
  runInNewContext(source, { self, define: self.define });
  return seen;
}

describe('installable, and the service worker never caches or falls back for the server', () => {
  let out: string;
  let sw: Recorded;
  beforeAll(async () => {
    out = await build('pwa');
    sw = runServiceWorker(readFileSync(path.join(out, 'sw.js'), 'utf8'));
  }, 60_000);

  const read = (file: string) => readFileSync(path.join(out, file), 'utf8');

  it('has what a browser needs to offer installation', () => {
    const manifest = JSON.parse(read('manifest.webmanifest')) as {
      name: string;
      start_url: string;
      display: string;
      icons: { src: string; sizes: string }[];
    };
    expect(manifest.name).toBeTruthy();
    expect(manifest.start_url).toBe('/');
    expect(manifest.display).toBe('standalone');
    for (const size of [192, 512]) {
      const icon = manifest.icons.find((i) => i.sizes === `${size}x${size}`);
      expect(icon).toBeDefined();
      const png = readFileSync(path.join(out, icon!.src));
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([size, size]);
    }
    expect(read('index.html')).toContain('rel="manifest"');
    expect(read('registerSW.js')).toContain("register('/sw.js'");
  });

  it('the manifest points at nothing under /api or /ws', () => {
    expect(read('manifest.webmanifest')).not.toMatch(/\/(api|ws)\b/);
  });

  it('precaches only files of the built app', () => {
    expect(sw.precached.length).toBeGreaterThan(0);
    for (const url of sw.precached) {
      expect(url).not.toMatch(/^\/?(api|ws)(\/|\?|$)/);
      expect(url).not.toMatch(/^https?:/);
      expect(existsSync(path.join(out, url))).toBe(true);
    }
  });

  it('has no runtime caching and no fetch handler of its own', () => {
    expect(sw.otherRoutes).toEqual([]);
    expect(sw.listeners).toEqual(['message']);
    expect(sw.navigation).toHaveLength(1);
  });

  /** Workbox tests the denylist against the path plus the query. */
  const fallsBack = (url: string) => !sw.navigation[0]!.deny.some((re) => re.test(url));

  it.each(['/api', '/api/', '/api/v1/auth/me', '/api?x=1', '/ws', '/ws/', '/ws?ticket=1'])(
    'does not answer a navigation to %s with the app',
    (url) => expect(fallsBack(url)).toBe(false),
  );

  it.each(['/', '/operators', '/permission-sets', '/branches?tab=1'])(
    'does answer %s with the app, so the installed app opens offline',
    (url) => expect(fallsBack(url)).toBe(true),
  );
});

// ---------------------------------------------------------------- same origin in development

interface Seen {
  url: string;
  headers: IncomingHttpHeaders;
}

const listen = (server: Server) =>
  new Promise<number>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)),
  );

describe('same origin with a proxy in development', () => {
  const http: Seen[] = [];
  const upgrades: Seen[] = [];
  const api = createServer((req, res) => {
    http.push({ url: req.url!, headers: req.headers });
    res.writeHead(200, { 'content-type': 'application/json', 'x-from': 'api' });
    res.end('{"ok":true}');
  });
  api.on('upgrade', (req, socket) => {
    upgrades.push({ url: req.url!, headers: req.headers });
    socket.end(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
    );
  });

  let dev: ViteDevServer;
  let origin: string;
  const oldPort = process.env.API_PORT;

  beforeAll(async () => {
    process.env.API_PORT = String(await listen(api));
    dev = await createVite({
      root: app,
      configFile: path.join(app, 'vite.config.ts'),
      cacheDir: path.join(temp, 'vite-cache'),
      logLevel: 'silent',
      server: { port: 0, strictPort: false, host: '127.0.0.1', watch: null },
      optimizeDeps: { noDiscovery: true },
    });
    await dev.listen();
    origin = `http://127.0.0.1:${(dev.httpServer!.address() as AddressInfo).port}`;
  }, 60_000);

  afterAll(async () => {
    await dev?.close();
    api.close();
    if (oldPort === undefined) delete process.env.API_PORT;
    else process.env.API_PORT = oldPort;
  });

  it('passes /api on to the server, keeping the browser Origin and the CSRF header', async () => {
    const response = await fetch(`${origin}/api/v1/auth/refresh`, {
      method: 'POST',
      headers: { origin: 'http://localhost:5173', 'x-requested-with': 'club-web' },
    });
    expect(response.headers.get('x-from')).toBe('api');
    expect(http.at(-1)?.url).toBe('/api/v1/auth/refresh');
    expect(http.at(-1)?.headers.origin).toBe('http://localhost:5173');
    expect(http.at(-1)?.headers['x-requested-with']).toBe('club-web');
  });

  it('passes the /ws upgrade on to the server', async () => {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(`${origin}/ws`, {
        headers: {
          connection: 'Upgrade',
          upgrade: 'websocket',
          'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'sec-websocket-version': '13',
        },
      });
      req.on('upgrade', (res, socket) => {
        socket.destroy();
        resolve(res.statusCode);
      });
      req.on('response', (res) => resolve(res.statusCode));
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(101);
    expect(upgrades.at(-1)?.url).toBe('/ws');
  });

  it('AUTH_ALLOWED_ORIGINS in .env.example is exactly the development origin', async () => {
    const loaded = await loadConfigFromFile(
      { command: 'serve', mode: 'development' },
      path.join(app, 'vite.config.ts'),
    );
    const server = loaded!.config.server!;
    expect(server.strictPort).toBe(true);
    const line = /^AUTH_ALLOWED_ORIGINS=(.*)$/m.exec(
      readFileSync(path.join(repo, '.env.example'), 'utf8'),
    );
    expect(line?.[1]?.split(',')).toContain(`http://localhost:${server.port}`);
  });
});
