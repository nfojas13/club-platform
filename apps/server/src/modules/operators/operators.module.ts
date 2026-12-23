import { Module, type DynamicModule, type Provider, type Type } from '@nestjs/common';
import { isCommonPassword } from './common-passwords.js';
import { Argon2PasswordHasher } from './password-hasher.js';
import { OperatorsController, PermissionCatalogueController } from './operators.controller.js';
import { OperatorsService } from './operators.service.js';
import {
  COMMON_PASSWORD_CHECK,
  DEFAULT_TEMPORARY_PASSWORD_HOURS,
  IDEMPOTENCY_PORT,
  OPERATORS_AUDIT,
  OPERATORS_OPTIONS,
  PASSWORD_HASHER,
  type IdempotencyPort,
  type OperatorsAudit,
  type OperatorsOptions,
  type PasswordHasher,
} from './operators.tokens.js';

export interface OperatorsModuleOptions extends Partial<OperatorsOptions> {
  /** P1-11: `{ register, record }` over `AuditService`. */
  readonly audit: OperatorsAudit;
  /** P1-12: an adapter over `withIdempotency`. */
  readonly idempotency: IdempotencyPort;
  /** P1-14: its hasher. Defaults to the temporary Argon2id one. */
  readonly passwordHasher?: PasswordHasher;
  /**
   * The module that provides `Database`. Not needed once `DatabaseModule` is global (P1-11 makes it
   * so); until then pass the same `DatabaseModule.register()` object that the application imports.
   */
  readonly imports?: readonly (Type | DynamicModule)[];
}

/** Needs `Database` (from the global `DatabaseModule`). Not wired into `runApi` until P1-11, 12, 15 and 16 are merged. */
@Module({})
export class OperatorsModule {
  static register(options: OperatorsModuleOptions): DynamicModule {
    const providers: Provider[] = [
      OperatorsService,
      { provide: OPERATORS_AUDIT, useValue: options.audit },
      { provide: IDEMPOTENCY_PORT, useValue: options.idempotency },
      {
        provide: OPERATORS_OPTIONS,
        useValue: {
          temporaryPasswordHours:
            options.temporaryPasswordHours ?? DEFAULT_TEMPORARY_PASSWORD_HOURS,
        } satisfies OperatorsOptions,
      },
      { provide: COMMON_PASSWORD_CHECK, useValue: isCommonPassword },
      options.passwordHasher === undefined
        ? { provide: PASSWORD_HASHER, useClass: Argon2PasswordHasher }
        : { provide: PASSWORD_HASHER, useValue: options.passwordHasher },
    ];
    return {
      module: OperatorsModule,
      imports: [...(options.imports ?? [])],
      controllers: [OperatorsController, PermissionCatalogueController],
      providers,
      exports: [OperatorsService],
    };
  }
}
