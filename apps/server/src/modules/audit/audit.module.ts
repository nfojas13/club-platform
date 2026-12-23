import { Module, type DynamicModule } from '@nestjs/common';
import { AuditActionRegistry } from './audit-actions.js';
import { AuditController } from './audit.controller.js';
import { AuditService } from './audit.service.js';
import { AUDIT_CLOCK, type AuditClock } from './audit.tokens.js';

export interface AuditModuleOptions {
  /** Tests fix the clock. The default is the server's clock. */
  readonly clock?: AuditClock;
}

/** Needs the `Database` (from `DatabaseModule`, which is global) and the core providers. */
@Module({})
export class AuditModule {
  static register(options: AuditModuleOptions = {}): DynamicModule {
    return {
      module: AuditModule,
      // Global: feature modules register their actions with the one registry and inject the one service.
      global: true,
      controllers: [AuditController],
      providers: [
        AuditService,
        AuditActionRegistry,
        { provide: AUDIT_CLOCK, useValue: options.clock ?? (() => new Date()) },
      ],
      exports: [AuditService, AuditActionRegistry],
    };
  }
}
