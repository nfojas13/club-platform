/**
 * Properties of the production set-up (infra/production) that must not be lost by an edit. It reads
 * the files only: no Docker and no image, so it runs in CI and on every machine.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ADMIN_VARIABLES } from '../../src/common/config/config.js';
import {
  parsePostgresUrl,
  productionTransportProblem,
} from '../../src/common/config/connection-url.js';
import { Secret } from '../../src/common/secret.js';

const read = (path: string): string =>
  readFileSync(fileURLToPath(new URL(`../../../../${path}`, import.meta.url)), 'utf8').replaceAll(
    '\r\n',
    '\n',
  );
const code = (text: string): string =>
  text
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');

const compose = code(read('infra/production/docker-compose.yml'));
const caddyfile = code(read('infra/production/Caddyfile'));
const dockerfile = code(read('infra/production/Dockerfile'));

/** The blocks that start at this indentation, by their key: enough for the layout of our file. */
function blocks(text: string, indent: number): Map<string, string> {
  const found = new Map<string, string>();
  let name: string | undefined;
  for (const line of text.split('\n')) {
    const depth = line.search(/\S/);
    const key = /^ *([A-Za-z0-9_-]+):/.exec(line);
    if (depth === indent && key !== null) name = key[1];
    else if (depth !== -1 && depth < indent) name = undefined;
    if (name !== undefined) found.set(name, `${found.get(name) ?? ''}${line}\n`);
  }
  return found;
}

const top = blocks(compose, 0);
const services = blocks(top.get('services') ?? '', 2);

/** A service with the text of every anchor it pulls in, however deep. */
function expanded(name: string): string {
  let text = services.get(name) ?? '';
  const seen = new Set<string>();
  for (let found = true; found;) {
    found = false;
    for (const [, alias] of text.matchAll(/\*([a-z-]+)/g)) {
      if (alias === undefined || seen.has(alias)) continue;
      seen.add(alias);
      const anchor = [...top.values()].find((block) => block.includes(`&${alias}\n`));
      expect(anchor, `anchor ${alias}`).toBeDefined();
      text += anchor;
      found = true;
    }
  }
  return text;
}

const LONG_RUNNING = ['proxy', 'server-api', 'server-worker', 'postgres', 'redis', 'lan-helper'];
const ONE_OFF = ['db-admin', 'setup'];

describe('production compose file', () => {
  it('has the six services and the two one-off commands', () => {
    expect([...services.keys()].sort()).toEqual([...LONG_RUNNING, ...ONE_OFF].sort());
  });

  it('publishes the proxy and nothing else, with the LAN helper alone on the host network', () => {
    for (const [name, text] of services) {
      if (name !== 'proxy') expect(text, name).not.toMatch(/^\s+ports:/m);
      if (name !== 'lan-helper') expect(expanded(name), name).not.toContain('network_mode: host');
    }
    expect(services.get('proxy')).toContain(':${CLUB_HTTPS_PORT:-443}:443');
  });

  it('restarts the long-running services after a reboot, and not the one-off ones', () => {
    for (const name of LONG_RUNNING) {
      expect(expanded(name), name).toContain('restart: unless-stopped');
    }
    for (const name of ONE_OFF) {
      expect(services.get(name), name).toContain("restart: 'no'");
      expect(services.get(name), name).toContain('profiles: [ops]');
    }
  });

  it('never fetches our own images from a registry', () => {
    for (const name of ['proxy', 'server-api', 'server-worker', 'lan-helper', ...ONE_OFF]) {
      expect(expanded(name), name).toMatch(/image: localhost\/club-platform\//);
      expect(expanded(name), name).toContain('pull_policy: never');
    }
  });

  it('drops every capability and forbids new privileges, without root', () => {
    for (const name of [...services.keys()]) {
      expect(expanded(name), name).toMatch(/cap_drop:\s+- ALL/);
      expect(expanded(name), name).toContain('no-new-privileges:true');
      expect(expanded(name), name).toMatch(/^\s+user: (?!['"]?(root|0)\b)/m);
    }
    expect(compose.match(/cap_add:\s+- \S+/g)).toEqual([
      expect.stringContaining('NET_BIND_SERVICE'),
    ]);
  });

  it('gives the LAN helper no secret, one socket volume, no capability and nothing else', () => {
    const helper = services.get('lan-helper') ?? '';
    expect(helper).toContain('network_mode: host');
    expect(helper).toContain('read_only: true');
    expect(helper).toContain('apps/server/dist/main-lan-helper.js');
    expect(helper).toContain('LAN_HELPER_HTTPS_PORT: ${CLUB_HTTPS_PORT:-443}');
    expect(helper).not.toMatch(/env_file|tmpfs|cap_add|privileged|PASSWORD|KEY|<<:/);
    expect((blocks(helper, 4).get('volumes') ?? '').trim().split('\n').slice(1)).toEqual([
      '      - lan_helper_socket:/run/club-lan-helper',
    ]);
  });

  it('shares the wake socket with the API alone, which mounts it read-only', () => {
    const mounting = [...services.keys()].filter((name) =>
      expanded(name).includes('lan_helper_socket'),
    );
    expect(mounting.sort()).toEqual(['lan-helper', 'server-api']);
    expect(services.get('server-api')).toContain('- lan_helper_socket:/run/club-lan-helper:ro\n');
    for (const name of mounting) {
      expect(services.get(name), name).toContain(
        'LAN_HELPER_SOCKET: /run/club-lan-helper/wake.sock\n',
      );
    }
    expect(blocks(top.get('volumes') ?? '', 2).get('lan_helper_socket')).toContain(
      'o: mode=0700,uid=1000,gid=1000,size=64k,nosuid,nodev,noexec\n',
    );
  });

  it('gives the LAN helper these settings and no other, also through an alias', () => {
    const helper = expanded('lan-helper');
    const own = services.get('lan-helper') ?? '';
    const keys = (text: string, indent: number): string[] =>
      [...text.matchAll(new RegExp(`^ {${indent}}([^\\s:-][^\\s:]*):`, 'gm'))].map(
        ([, key]) => key!,
      );
    expect(keys(own, 4)).toEqual([
      'image',
      'pull_policy',
      'command',
      'restart',
      'init',
      'network_mode',
      'user',
      'read_only',
      'cap_drop',
      'security_opt',
      'mem_limit',
      'cpus',
      'pids_limit',
      'environment',
      'volumes',
      'logging',
    ]);
    expect(keys(blocks(own, 4).get('environment') ?? '', 6)).toEqual([
      'NODE_ENV',
      'LAN_HELPER_HTTPS_PORT',
      'LAN_HELPER_SOCKET',
    ]);
    expect(own).toMatch(/^ {4}environment:$/m);
    expect(helper).not.toMatch(/env_file|DATABASE_URL|REDIS|PASSWORD|KEY|SECRET|TOKEN|<<:/);
    expect(helper).toContain('mem_limit: 128m\n');
    expect(helper).toContain('cpus: 0.5\n');
    expect(helper).toContain('pids_limit: 64\n');
  });

  it('gives the superuser and migration credentials to postgres and db-admin only', () => {
    for (const name of [...services.keys()]) {
      if (name === 'postgres' || name === 'db-admin') continue;
      for (const variable of [...ADMIN_VARIABLES, '.env.admin']) {
        expect(expanded(name), `${name}: ${variable}`).not.toContain(variable);
      }
    }
    expect(services.get('db-admin')).not.toContain('env_file');
  });

  it('runs the server as production behind one trusted proxy', () => {
    for (const name of ['server-api', 'server-worker', 'setup', 'db-admin']) {
      expect(expanded(name), name).toContain('NODE_ENV: production');
    }
    // The API, and the setup commands that read the sign-in settings (recover-owner).
    for (const name of ['server-api', 'setup']) {
      expect(services.get(name), name).toContain("TRUST_PROXY: '1'");
    }
    expect(services.get('server-api')).toContain('INTERNAL_HOST: 127.0.0.1');
  });

  it('connects to the database in a way that production accepts', () => {
    // An interpolation may hold spaces, so fill them in before cutting the URLs out.
    const urls = compose.replace(/\$\{[^}]+\}/g, 'x'.repeat(32)).match(/postgres:\/\/\S+/g) ?? [];
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) {
      const target = parsePostgresUrl(new Secret(url));
      expect(target.host).toBe('/var/run/postgresql');
      expect(productionTransportProblem(target)).toBeUndefined();
    }
    expect(services.get('postgres')).toContain('postgres_socket:/var/run/postgresql');
    expect(services.get('postgres')).toContain('hba_file=/etc/club/pg_hba.conf');
  });

  it('holds no secret value', () => {
    const values =
      compose.match(/^\s+[A-Z_]*(PASSWORD|KEY|SECRET|REDISCLI_AUTH)[A-Z_]*: .*$/gm) ?? [];
    for (const line of values) expect(line).toMatch(/: \$\{[^}]+\}$/);
    for (const [url] of compose.matchAll(/(postgres|redis):\/\/.*/g)) {
      expect(url).toMatch(/\/\/[a-z_]*:\$\{[^}]+\}@/);
    }
  });

  it('keeps the database in a named volume', () => {
    expect(services.get('postgres')).toContain('postgres_data:/var/lib/postgresql\n');
    expect(blocks(top.get('volumes') ?? '', 2).has('postgres_data')).toBe(true);
  });

  it('uses the same database, cache and proxy images as development', () => {
    const development = read('infra/compose/docker-compose.yml');
    for (const image of ['postgres', 'redis']) {
      const tag = new RegExp(`image: (${image}:\\S+)`).exec(development)?.[1];
      expect(compose).toContain(`image: ${tag}`);
    }
    expect(dockerfile).toContain(`FROM ${/image: (caddy:\S+)/.exec(development)?.[1]} `);
  });
});

describe('production proxy', () => {
  it('serves the app, the API and the WebSocket from one HTTPS address', () => {
    expect(caddyfile).toContain('https://{$CLUB_HOSTNAME}');
    expect(caddyfile).toContain('@server path /api /api/* /ws /ws/*');
    expect(caddyfile.match(/reverse_proxy .*/g)).toEqual(['reverse_proxy server-api:3000']);
  });

  it('never serves health or metrics', () => {
    expect(caddyfile).toContain('@internal path /health /health/* /metrics /metrics/*');
    expect(caddyfile).not.toContain('3001');
  });

  it('lets the HTTP cache hold hashed assets only', () => {
    expect(caddyfile.match(/Cache-Control "[^"]*"|Cache-Control \S+$/gm)).toEqual([
      'Cache-Control "public, max-age=31536000, immutable"',
      'Cache-Control no-store',
      'Cache-Control no-store',
    ]);
    expect(caddyfile).toMatch(
      /handle \/assets\/\* \{\s+@built file\s+header @built Cache-Control "public/,
    );
    // The service worker, index.html and the manifest fall into the last handle.
    expect(caddyfile).toMatch(/handle \{\s+header Cache-Control no-store\s+try_files/);
  });
});

describe('production images and secrets', () => {
  it('runs as users without root', () => {
    expect(dockerfile).toContain('USER node');
    expect(dockerfile).toContain('USER 10001:10001');
    expect(dockerfile).toContain('ENV NODE_ENV=production');
  });

  it('builds with the Node version of the repository', () => {
    const version = read('.nvmrc').trim();
    for (const [, used] of dockerfile.matchAll(/FROM node:([0-9.]+)-/g)) {
      expect(used).toBe(version);
    }
  });

  it('puts no secret into an image', () => {
    expect(dockerfile).not.toMatch(/(ARG|ENV)\s+\S*(PASSWORD|KEY|SECRET|TOKEN)/);
    const ignored = read('.dockerignore');
    for (const line of ['*', '**/.env', '**/.env.*', '**/*.pem', '**/*.key']) {
      expect(ignored.split('\n')).toContain(line);
    }
  });

  it('asks for a password on every database login', () => {
    const hba = code(read('infra/production/pg_hba.conf'))
      .split('\n')
      .filter((line) => line.trim() !== '');
    expect(hba.length).toBeGreaterThan(0);
    for (const line of hba) expect(line).toMatch(/scram-sha-256$/);
  });

  it('ships env examples without values', () => {
    for (const file of ['infra/production/.env.example', 'infra/production/.env.admin.example']) {
      expect(read(file), file).not.toMatch(/^[A-Z_]*(PASSWORD|KEY)[A-Z_]*=.+$/m);
    }
    const app = code(read('infra/production/.env.example'));
    for (const variable of ADMIN_VARIABLES) {
      expect(app).not.toContain(variable);
    }
  });
});
