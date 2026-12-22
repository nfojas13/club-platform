import { Module, type DynamicModule } from '@nestjs/common';
import { AuditActionRegistry } from './audit-actions.js';
import { AuditController } from './audit.controller.js';
import { AuditService } from './audit.service.js';
import { AuditViewPlaceholderGuard } from './audit-view.guard.js';
import type { AuditScope } from './audit.service.js';
import {
  AUDIT_CLOCK,
  AUDIT_PLACEHOLDER_ACCESS,
  AUDIT_PLACEHOLDER_SCOPE,
  type AuditClock,
} from './audit.tokens.js';

export interface AuditModuleOptions {
  /** Tests fix the clock. The default is the server's clock. */
  readonly clock?: AuditClock;
  /** TEMPORARY (P1-16). `open-for-tests` is refused unless NODE_ENV is `test`. */
  readonly placeholderAccess?: 'denied' | 'open-for-tests';
  /** TEMPORARY (P1-16): the scope given in `open-for-tests` mode. Default `all`. */
  readonly placeholderScope?: AuditScope;
}

/** Needs the `Database` (from `DatabaseModule`, which is global) and the core providers. */
@Module({})
export class AuditModule {
  static register(options: AuditModuleOptions = {}): DynamicModule {
    return {
      module: AuditModule,
      controllers: [AuditController],
      providers: [
        AuditService,
        AuditActionRegistry,
        AuditViewPlaceholderGuard,
        { provide: AUDIT_CLOCK, useValue: options.clock ?? (() => new Date()) },
        { provide: AUDIT_PLACEHOLDER_SCOPE, useValue: options.placeholderScope ?? 'all' },
        { provide: AUDIT_PLACEHOLDER_ACCESS, useValue: options.placeholderAccess ?? 'denied' },
      ],
      exports: [AuditService, AuditActionRegistry],
    };
  }
}
