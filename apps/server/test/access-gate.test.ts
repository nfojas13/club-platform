import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { Controller, Get, Inject, Injectable, Module, Scope } from '@nestjs/common';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isProductionPrincipalSource,
  NoPrincipalSource,
  Public,
  RequirePermission,
  RouteAccessError,
} from '../src/auth/permissions/index.js';
import { createApiApp } from '../src/bootstrap/run.js';
import { captureLogger, testConfig } from './helpers.js';
import { HeaderPrincipalSource, PROBE_CONTRACT, op, perm, pub } from './access-probe.module.js';

/** The guard and the start-up check cannot be absent, with or without a database. */

const apps: { close(): Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

const health = PROBE_CONTRACT.slice(0, 3);
/** Production refuses to start without its own key; any 32 varied bytes will do here. */
const PRODUCTION_KEY = randomBytes(32).toString('base64');

async function start(
  controllers: (new () => object)[],
  contract = health,
  source: new () => object = NoPrincipalSource,
  env: Record<string, string> = {},
) {
  @Module({ controllers })
  class M {}
  const { logger } = captureLogger();
  const app = await createApiApp(testConfig(env), logger, [M], {
    principalSource: source as typeof NoPrincipalSource,
    contract,
  });
  apps.push(app);
  return app;
}

describe('access control is part of the API itself', () => {
  it('an unmarked controller without a database refuses to start', async () => {
    @Controller('loose')
    class Loose {
      @Get()
      x() {
        return 1;
      }
    }
    await expect(start([Loose])).rejects.toBeInstanceOf(RouteAccessError);
  });

  it('a request-scoped controller (no instance) is still checked', async () => {
    @Controller({ path: 'scoped', scope: Scope.REQUEST })
    class Scoped {
      @Get()
      x() {
        return 1;
      }
    }
    await expect(start([Scoped])).rejects.toBeInstanceOf(RouteAccessError);
  });

  it('a regular-expression route path (Nest turns it into a slash) is not accepted', async () => {
    @Controller('rx')
    class Regex {
      @Get(/a.*/ as unknown as string)
      x() {
        return 1;
      }
    }
    await expect(start([Regex])).rejects.toBeInstanceOf(RouteAccessError);
  });

  it('without a database a protected route is denied (403) and a public one works', async () => {
    @Controller('probe')
    class C {
      @Get('org')
      @RequirePermission('operators.view', 'organization')
      org() {
        return 1;
      }
      @Get('public')
      @Public()
      open() {
        return 1;
      }
    }
    const app = await start(
      [C],
      [
        ...health,
        op('GET', '/probe/org', perm('operators.view', 'organization')),
        op('GET', '/probe/public', pub()),
      ],
    );
    await app.listen(0, '127.0.0.1');
    const url = await app.getUrl();
    const denied = await fetch(`${url}/api/v1/probe/org`, { headers: { 'x-test-operator': 'x' } });
    expect(denied.status).toBe(403);
    expect((await fetch(`${url}/api/v1/probe/public`)).status).toBe(200);
  });

  it('a test-only principal source is refused when NODE_ENV is production', async () => {
    const env = { NODE_ENV: 'production', IDEMPOTENCY_HMAC_KEY: PRODUCTION_KEY };
    await expect(start([], health, HeaderPrincipalSource, env)).rejects.toThrow(
      /test-only principal source/,
    );
    // The same source is fine outside production (a normal source in production: see below).
    await start([], health, HeaderPrincipalSource);
  });
});

describe('production start-up', () => {
  const env = { NODE_ENV: 'production', IDEMPOTENCY_HMAC_KEY: PRODUCTION_KEY };

  it('refuses any principal source that is not on the production allow-list', async () => {
    class Stub {
      principalOf() {
        return Promise.resolve(undefined);
      }
    }
    // Not opt-in: the stub does not call itself test-only, and is refused all the same.
    await expect(start([], undefined, Stub, env)).rejects.toThrow(/allow-list/);
    await expect(start([], undefined, HeaderPrincipalSource, env)).rejects.toThrow(/allow-list/);
  });

  it('refuses a contract override, which only tests may use', async () => {
    const { logger } = captureLogger();
    await expect(
      createApiApp(testConfig(env), logger, [], {
        principalSource: NoPrincipalSource,
        contract: [],
      }),
    ).rejects.toThrow(/contract override/);
    // Without the override the real contract applies, and the application starts.
    const app = await createApiApp(testConfig(env), logger, [], {
      principalSource: NoPrincipalSource,
    });
    apps.push(app);
  });
});

describe('principal source wiring', () => {
  it('a source can inject providers of modules named in `imports`', async () => {
    const TOKEN = Symbol('TOKEN');
    @Module({ providers: [{ provide: TOKEN, useValue: 'verified' }], exports: [TOKEN] })
    class Tokens {}
    let seen: unknown;
    @Injectable()
    class Wired {
      constructor(@Inject(TOKEN) token: string) {
        seen = token;
      }
      principalOf() {
        return Promise.resolve(undefined);
      }
    }
    const { logger } = captureLogger();
    const app = await createApiApp(testConfig(), logger, [], {
      principalSource: Wired,
      imports: [Tokens],
      contract: health,
    });
    apps.push(app);
    expect(seen).toBe('verified');
  });
});

/** Every non-test source file under src (TypeScript and JavaScript). */
function sourceFiles(): { rel: string; lines: string[] }[] {
  const root = path.resolve(import.meta.dirname, '../src');
  const found: { rel: string; lines: string[] }[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const file = path.join(dir, name);
      if (statSync(file).isDirectory()) walk(file);
      else if (/\.(ts|js|mjs|cjs)$/.test(file) && !/\.test\.(ts|js|mjs|cjs)$/.test(file)) {
        found.push({
          rel: path.relative(root, file).replaceAll('\\', '/'),
          lines: readFileSync(file, 'utf8').split('\n'),
        });
      }
    }
  };
  walk(root);
  return found;
}

const RECEIVERS = 'app|server|router|adapter|httpAdapter|expressApp|instance|express';
const RAW_HANDLER = new RegExp(
  [
    String.raw`\.(use|useStaticAssets|useBodyParser|setViewEngine)\(`,
    String.raw`\b(${RECEIVERS})\.(get|post|put|patch|delete|all|options|head)\(`,
    String.raw`^\s*\.(post|put|patch|delete|all|options|head)\(`,
    String.raw`^\s*\.get\(\s*['"\`/]`,
    String.raw`getHttpAdapter\(|getInstance\s*[<(]|getHttpServer\(|createServer\(|\bexpress\(|\.route\(|\bRouter\(`,
    String.raw`\.on\(\s*['"\`]request`,
    String.raw`\.on\(\s*['"\`]upgrade`,
  ].join('|'),
);

describe('no route handler outside the controllers', () => {
  it('the pattern catches the usual ways around the guard', () => {
    for (const line of [
      'app.use(helmet());',
      'app.get(path, handler);',
      'app.get(\n',
      'adapter.post(url, fn)',
      '  .post(handler)',
      "server.on('request', fn)",
      'const s = http.createServer(app)',
      'const r = Router()',
      'app.getHttpServer().on',
      "httpServer.on('upgrade', handler)",
      'adapter.getInstance<Express>()',
      'expressApp.route("/x")',
      'app.useStaticAssets(dir)',
    ]) {
      expect(RAW_HANDLER.test(line), line).toBe(true);
    }
    expect(RAW_HANDLER.test('const x = map.get(key);')).toBe(false);
  });

  it('app.use and the HTTP adapter are used only for the request id and the final 404', () => {
    const hits = sourceFiles().flatMap(({ rel, lines }) =>
      lines.filter((line) => RAW_HANDLER.test(line)).map((line) => `${rel}: ${line.trim()}`),
    );
    // The LAN helper's local socket, not HTTP (ADR 0025): a server of its own process, on a unix
    // socket or pipe. Exactly this line of this file, once; the next test ties down the file.
    const localSocket = 'lan-helper/wake-server.ts: const server = createServer((socket) => {';
    expect(hits.filter((h) => h === localSocket)).toHaveLength(1);
    // Anything else bypasses the permission guard. Add a controller instead.
    const others = hits.filter((h) => h !== localSocket);
    expect(others.map((h) => h.replace(/^[^:]+: /, '')).sort()).toEqual(
      [
        'app.use(requestIdMiddleware(logger));',
        // The JSON body parser (bodyParser is off, so no form parser); no route is added.
        "app.useBodyParser('json');",
        'app.use((_req: Request, res: Response) => {',
        'const bound = app.getHttpServer().address();',
        'const health = app.get(HealthService);',
        // AuthModule sets `trust proxy`; no route is added.
        'const instance = this.adapter.httpAdapter.getInstance<{',
        // The gateway borrows Express's request prototype for `req.ip`; no route is added.
        'this.adapter.httpAdapter.getInstance<{ readonly request: object }>(),',
        // The one upgrade listener: the manager socket (ADR 0019) and, by path, the host socket
        // (P2-10, ADR 0027). The guard does not reach an upgrade, so each gateway does its own
        // checks.
        "(this.adapter.httpAdapter.getHttpServer() as Server).on('upgrade', dispatch);",
      ].sort(),
    );
  });
});

describe("the LAN helper's local socket", () => {
  const FILE = 'lan-helper/wake-server.ts';
  const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"`]([^'"`]+)['"`]/g;
  const imports = (text: string) => [...text.matchAll(SPECIFIER)].map((m) => m[1] as string);

  it('is a node:net server on a path, and only the helper starts it', () => {
    const files = sourceFiles().map(({ rel, lines }) => ({ rel, text: lines.join('\n') }));
    const text = files.find((f) => f.rel === FILE)?.text ?? '';
    expect(text).toMatch(/^import \{[^}]*\bcreateServer\b[^}]*\} from 'node:net';/m);
    expect(imports(text).filter((s) => /^(node:)?(http|https|http2|tls)(\/|$)/.test(s))).toEqual(
      [],
    );
    expect(text.match(/\blisten\s*\(/g)).toHaveLength(1);
    expect(text).toContain('server.listen({ path }');
    const importers = files.filter((f) =>
      imports(f.text).some((s) => /(^|\/)wake-server(\.js)?$/.test(s)),
    );
    expect(importers.map((f) => f.rel)).toEqual(['lan-helper/run.ts']);
  });
});

describe('sockets of other modules', () => {
  // An upgrade is not reached by the permission guard: a new socket has to be added here, and
  // checked like the gateways.
  it('only the host socket is added to the upgrade routes', () => {
    const added = sourceFiles().flatMap(({ rel, lines }) => {
      const text = lines.join('\n');
      if (!/\bUpgradeRoutes\b/.test(text)) return [];
      return [...text.matchAll(/\.add\(\s*([^,)]*)/g)].map((m) => `${rel}: ${m[1]}`);
    });
    expect(added).toEqual(['modules/devices/host-sockets.service.ts: HOST_SOCKET_PATH']);
  });
});

describe('who may write assignments and set items', () => {
  const WRITE =
    /\b(insert|delete|update)\(\s*(operatorAssignments|permissionSetItems)\b|(INSERT\s+INTO|DELETE\s+FROM)\s+(operator_assignments|permission_set_items)\b/i;

  it('at most one repository file writes operator_assignments or permission_set_items', () => {
    const files = new Set(
      sourceFiles()
        .filter(({ lines }) => lines.some((line) => WRITE.test(line)))
        .map(({ rel }) => rel),
    );
    // The assignments and sets repository of P1-17 / P1-18 is the one allowed place; today none exists.
    expect([...files].filter((f) => f !== 'db/operator-admin-repository.ts')).toEqual([]);
    expect(files.size).toBeLessThanOrEqual(1);
  });

  it('the production allow-list is a function over a private list', () => {
    expect(isProductionPrincipalSource(NoPrincipalSource)).toBe(true);
    expect(isProductionPrincipalSource(HeaderPrincipalSource)).toBe(false);
    expect(isProductionPrincipalSource(undefined)).toBe(false);
  });
});
