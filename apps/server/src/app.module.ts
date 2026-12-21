import { Global, Module, type DynamicModule, type Type } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import type { Logger } from 'pino';
import type { AppConfig } from './common/config/config.js';
import { ProblemFilter } from './common/errors/problem.filter.js';
import { APP_CONFIG, LOGGER } from './common/tokens.js';
import { HealthModule } from './modules/health/index.js';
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
  /** `extraModules` holds the database module, and for tests a controller that is not shipped. */
  static register(
    options: CoreOptions,
    extraModules: readonly (Type | DynamicModule)[] = [],
  ): DynamicModule {
    return {
      module: ApiModule,
      imports: [CoreModule.register(options), HealthModule, ...extraModules],
      providers: [{ provide: APP_FILTER, useClass: ProblemFilter }],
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
