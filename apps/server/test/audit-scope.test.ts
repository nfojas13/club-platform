import { Controller, Get, Module } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Public } from '../src/auth/permissions/index.js';
import { CallerAuditScope } from '../src/modules/audit/audit-scope.js';
import type { AuditScope } from '../src/modules/audit/index.js';
import { startTestApi, type TestApi } from './helpers.js';

/** A route that, by mistake, asks for the audit scope without any signed-in caller. */
@Controller('test-only/scope')
class ScopeController {
  @Get()
  @Public()
  read(@CallerAuditScope() scope: AuditScope) {
    // Reached only if the decorator handed out a scope. It must not.
    return { scope };
  }
}

@Module({ controllers: [ScopeController] })
class ScopeModule {}

let api: TestApi;
beforeAll(async () => {
  api = await startTestApi([ScopeModule]);
});
afterAll(async () => {
  await api.app.close();
});

describe('CallerAuditScope', () => {
  it('fails closed when there is no signed-in caller: a 500, never "all"', async () => {
    const res = await fetch(`${api.base}/api/v1/test-only/scope`);
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('all');
  });
});
