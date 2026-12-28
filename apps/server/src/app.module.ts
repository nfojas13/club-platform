import { Global, Module, type DynamicModule, type Type } from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';
import type { Logger } from 'pino';
import type { AppConfig } from './common/config/config.js';
import {
  AccessControlModule,
  NoPrincipalSource,
  type AccessControlModuleOptions,
} from './auth/permissions/index.js';
import { ProblemFilter } from './common/errors/problem.filter.js';
import { APP_CONFIG, LOGGER } from './common/tokens.js';
import { Utf8BodyInterceptor } from './common/validation/utf8-body.interceptor.js';
import {
  HealthController,
  HealthModule,
  HealthService,
  MetricsController,
} from './modules/health/index.js';
import { WorkerService } from './worker/worker.service.js';

export interface CoreOptions {
  readonly config: AppConfig;
  readonly logger: Logger;
}

/** Configuration and logger, which the API and the worker both use. */
@Global()
@Module({})
export class CoreModule {
  static register(options: CoreOptions): DynamicModule {
    return {
      module: CoreModule,
      providers: [
        { provide: APP_CONFIG, useValue: options.config },
        { provide: LOGGER, useValue: options.logger },
      ],
      exports: [APP_CONFIG, LOGGER],
    };
  }
}

/** The HTTP process. Feature modules are added to `imports` as tasks arrive. */
@Module({})
export class ApiModule {
  /**
   * `extraModules` holds the database module, and for tests a controller that is not shipped.
   * `access` is how the guard learns who calls (P1-15) and, for tests, the contract to check against.
   */
  static register(
    options: CoreOptions,
    extraModules: readonly (Type | DynamicModule)[] = [],
    access: AccessControlModuleOptions = { principalSource: NoPrincipalSource },
  ): DynamicModule {
    return {
      module: ApiModule,
      // Access control is part of the API itself: no HTTP process exists without the guard and the
      // start-up check. The default principal source signs nobody in (fail closed).
      imports: [
        CoreModule.register(options),
        AccessControlModule.register(access),
        HealthModule,
        ...extraModules,
      ],
      providers: [
        { provide: APP_FILTER, useClass: ProblemFilter },
        { provide: APP_INTERCEPTOR, useClass: Utf8BodyInterceptor },
      ],
    };
  }
}

/**
 * The internal listener of the API process: health and metrics, nothing else (ADR 0017).
 * `health` is the public application's instance, so that readiness sees the checks registered there
 * and the drain.
 */
@Module({})
export class InternalModule {
  static register(options: CoreOptions, health: HealthService): DynamicModule {
    return {
      module: InternalModule,
      // The same deny-by-default guard and start-up check as the public API.
      imports: [
        CoreModule.register(options),
        AccessControlModule.register({ principalSource: NoPrincipalSource }),
      ],
      controllers: [HealthController, MetricsController],
      providers: [
        { provide: HealthService, useValue: health },
        { provide: APP_FILTER, useClass: ProblemFilter },
      ],
    };
  }
}

/** The background process: no HTTP server. Job handlers register here from P1-11 on. */
@Module({})
export class WorkerModule {
  static register(
    options: CoreOptions,
    extraModules: readonly (Type | DynamicModule)[] = [],
  ): DynamicModule {
    return {
      module: WorkerModule,
      imports: [CoreModule.register(options), ...extraModules],
      providers: [WorkerService],
    };
  }
}
