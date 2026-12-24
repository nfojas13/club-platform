import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ACCESS_METADATA, type AccessMark } from '../src/auth/permissions/decorators.js';

/**
 * P1-37: `handlesExpiredPassword` switches off the guard's refusal of an expired temporary
 * password, so only the handler that refuses it itself (change-password) may carry it.
 */

const src = fileURLToPath(new URL('../src', import.meta.url));

function controllerFiles(): string[] {
  return readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    .map((f) => path.join(src, f))
    .filter((f) => /@Controller\(/.test(readFileSync(f, 'utf8')));
}

const exempts = (target: object): boolean => {
  const mark = Reflect.getMetadata(ACCESS_METADATA, target) as AccessMark | undefined;
  return mark?.kind === 'any-operator' && mark.handlesExpiredPassword === true;
};

describe('rule-10 an expired temporary password passes the guard on one route only', () => {
  it('rule-10 only AuthController.changePassword handles an expired password itself', async () => {
    const found: string[] = [];
    let controllers = 0;
    for (const file of controllerFiles()) {
      const exported = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
      for (const value of Object.values(exported)) {
        if (typeof value !== 'function' || !Reflect.hasMetadata('path', value)) continue;
        controllers += 1;
        if (exempts(value)) found.push(`${value.name} (whole class)`);
        const proto = value.prototype as object;
        for (const key of Object.getOwnPropertyNames(proto)) {
          const handler = Object.getOwnPropertyDescriptor(proto, key)?.value as unknown;
          if (typeof handler === 'function' && exempts(handler)) {
            found.push(`${value.name}.${key}`);
          }
        }
      }
    }
    // Guards the scan itself: it must have looked at the API's controllers.
    expect(controllers).toBeGreaterThanOrEqual(5);
    expect(found).toEqual(['AuthController.changePassword']);
  });
});
