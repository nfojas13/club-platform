import { Controller, Get, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { describe, expect, it } from 'vitest';
import type { Logger } from 'pino';
import { BranchResolverRegistry } from './branch-resolvers.js';
import { AnyOperator, Public, RequirePermission } from './decorators.js';
import { PermissionGuard } from './permission.guard.js';
import type { PermissionService } from './permission.service.js';
import { NoPrincipalSource } from './principal.js';

@Controller('x')
class Handlers {
  @Get('a')
  unmarked() {
    return 1;
  }
  @Get('b')
  @RequirePermission('operators.view', 'organization')
  permissioned() {
    return 1;
  }
  @Get('c')
  @AnyOperator()
  anyone() {
    return 1;
  }
  @Get('d')
  @Public()
  open() {
    return 1;
  }
}

const guard = new PermissionGuard(
  new Reflector(),
  { available: true } as unknown as PermissionService,
  new BranchResolverRegistry(),
  new NoPrincipalSource(),
  { error: () => undefined } as unknown as Logger,
);

const contextOf = (type: string, name: keyof Handlers) =>
  ({
    getType: () => type,
    getHandler: () => Reflect.get(Handlers.prototype, name) as () => unknown,
    getClass: () => Handlers,
    switchToHttp: () => {
      throw new Error('not an HTTP context');
    },
  }) as unknown as ExecutionContext;

describe('PermissionGuard outside HTTP', () => {
  for (const type of ['ws', 'rpc']) {
    it(`${type}: unmarked, protected and any-operator handlers are denied; public is allowed`, async () => {
      expect(await guard.canActivate(contextOf(type, 'unmarked'))).toBe(false);
      expect(await guard.canActivate(contextOf(type, 'permissioned'))).toBe(false);
      expect(await guard.canActivate(contextOf(type, 'anyone'))).toBe(false);
      expect(await guard.canActivate(contextOf(type, 'open'))).toBe(true);
    });
  }
});
