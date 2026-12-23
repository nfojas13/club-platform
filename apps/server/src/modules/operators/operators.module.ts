import { Module, type DynamicModule } from '@nestjs/common';
import { OperatorsController, PermissionCatalogueController } from './operators.controller.js';
import {
  DEFAULT_TEMPORARY_PASSWORD_HOURS,
  OPERATORS_OPTIONS,
  type OperatorsOptions,
} from './operators.options.js';
import { OperatorsService } from './operators.service.js';

/**
 * Needs the global modules `DatabaseModule` (database, idempotency), `AuditModule`, `AuthModule`
 * (password hasher, sessions) and the access-control module of P1-16 (permission service and guard),
 * which `runApi` already imports. It has no configuration that production must set.
 */
@Module({})
export class OperatorsModule {
  static register(options: Partial<OperatorsOptions> = {}): DynamicModule {
    return {
      module: OperatorsModule,
      controllers: [OperatorsController, PermissionCatalogueController],
      providers: [
        OperatorsService,
        {
          provide: OPERATORS_OPTIONS,
          useValue: {
            temporaryPasswordHours:
              options.temporaryPasswordHours ?? DEFAULT_TEMPORARY_PASSWORD_HOURS,
          } satisfies OperatorsOptions,
        },
      ],
      exports: [OperatorsService],
    };
  }
}
