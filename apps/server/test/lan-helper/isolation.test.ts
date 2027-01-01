/**
 * P2-37 (ADR 0025): the LAN helper is a small process of its own that holds no secret and reads
 * nothing else from the network. It reads source and documents only.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DEVICE_PROTOCOL } from '@club/contracts';

const read = (path: string): string =>
  readFileSync(fileURLToPath(new URL(`../../../../${path}`, import.meta.url)), 'utf8');

/** Everything the entry point loads at run time: our own files, and the names of the rest. */
function loaded(entry: string): { files: string[]; packages: string[] } {
  const files = new Set<string>();
  const packages = new Set<string>();
  const visit = (file: URL): void => {
    if (files.has(file.href)) return;
    files.add(file.href);
    const text = readFileSync(fileURLToPath(file), 'utf8');
    // `import type` is erased by the compiler; a dynamic import() is followed like a static one.
    const specifiers = text.matchAll(
      /^(?:import|export)(?!\s+type\b)(?:[^;'"]*?\bfrom)?\s*['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]/gm,
    );
    for (const match of specifiers) {
      const name = (match[1] ?? match[2])!;
      if (name.startsWith('.')) visit(new URL(name.replace(/\.js$/, '.ts'), file));
      else packages.add(name);
    }
  };
  const src = new URL('../../src/', import.meta.url);
  visit(new URL(entry, src));
  return {
    files: [...files].map((href) => href.slice(src.href.length)).sort(),
    packages: [...packages].sort(),
  };
}

describe('LAN helper isolation', () => {
  it('loads no database, Redis, framework or other network server', () => {
    const { files, packages } = loaded('main-lan-helper.ts');
    // A new entry here needs a reason: it runs on the host network.
    expect(packages).toEqual([
      '@club/contracts',
      'node:async_hooks',
      'node:dgram',
      'node:fs',
      'node:net',
      'node:os',
      'node:util',
      'pino',
      'zod',
    ]);
    expect(files).toEqual([
      'bootstrap/shutdown.ts',
      'common/config/config.ts',
      'common/config/connection-url.ts',
      'common/logging/logger.ts',
      'common/logging/redact.ts',
      'common/logging/request-context.ts',
      'common/secret.ts',
      'lan-helper/discovery.ts',
      'lan-helper/magic-packet.ts',
      'lan-helper/protocol.ts',
      'lan-helper/responder.ts',
      'lan-helper/run.ts',
      'lan-helper/wake-server.ts',
      'main-lan-helper.ts',
    ]);
  });

  it('has a start script of its own for development', () => {
    const { scripts } = JSON.parse(read('apps/server/package.json')) as {
      scripts: Record<string, string>;
    };
    expect(scripts['start:lan-helper']).toContain('dist/main-lan-helper.js');
    expect(scripts['start:lan-helper']).not.toContain('.env.admin');
  });

  it('names in the development example the port of the development proxy', () => {
    const example = read('.env.example');
    const value = (name: string) => new RegExp(`^${name}=(\\d+)\\r?$`, 'm').exec(example)?.[1];
    expect(value('LAN_HELPER_HTTPS_PORT')).toBeDefined();
    expect(value('LAN_HELPER_HTTPS_PORT')).toBe(value('PROXY_HTTPS_PORT'));
  });

  it('has its UDP port named in the install guide, with the firewall rule', () => {
    const guide = read('infra/production/README.md');
    const port = String(DEVICE_PROTOCOL.discoveryPort);
    expect(guide).toContain(`UDP port ${port}`);
    expect(guide).toMatch(new RegExp(`ufw allow from .* to any port ${port} proto udp`));
    expect(guide).toMatch(/Never forward[^.]*router/);
  });
});
