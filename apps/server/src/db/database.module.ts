import {
  Inject,
  Injectable,
  Module,
  type DynamicModule,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { Logger } from 'pino';
import type { AppConfig } from '../common/config/config.js';
import { APP_CONFIG, LOGGER } from '../common/tokens.js';
import { HealthModule, HealthService } from '../modules/health/index.js';
import { defaultMigrationsDir } from './constants.js';
import { Database, queryableOf } from './database.js';
import { IdempotencyService } from './idempotency.js';
import { IdempotencyHasher } from './idempotency-request.js';
import { DatabaseStartupError, MigrationError } from './errors.js';
import { loadMigrationFiles } from './migrations/files.js';
import { assertReadyForService } from './startup-check.js';

const MIGRATIONS_DIR = Symbol('MIGRATIONS_DIR');

/**
 * Checks the database before the process takes traffic, registers the readiness check, and closes
 * the pool on shutdown.
 */
@Injectable()
export class DatabaseLifecycle implements OnModuleInit, OnModuleDestroy {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(HealthService) private readonly health: HealthService,
    @Inject(LOGGER) private readonly logger: Logger,
    @Inject(MIGRATIONS_DIR) private readonly migrationsDir: string,
  ) {}

  async onModuleInit(): Promise<void> {
    try {
      const files = await loadMigrationFiles(this.migrationsDir).catch((err: unknown) => {
        if (err instanceof MigrationError) {
          throw new DatabaseStartupError('migrations_invalid', err.message);
        }
        throw err;
      });
      await assertReadyForService(queryableOf(this.database), files);
    } catch (err) {
      // The process is about to stop; do not leave connections behind.
      await this.database.close();
      throw err;
    }
    this.health.register({ name: 'database', check: () => this.database.ping() });
    this.logger.info('database ready');
  }

  async onModuleDestroy(): Promise<void> {
    await this.database.close();
  }
}

export interface DatabaseModuleOptions {
  /** Defaults to `apps/server/migrations`. Tests point it at a folder of their own. */
  readonly migrationsDir?: string;
}

@Module({})
export class DatabaseModule {
  static register(options: DatabaseModuleOptions = {}): DynamicModule {
    return {
      module: DatabaseModule,
      // Global: every feature module injects `Database` without importing this module again, which
      // would make a second pool.
      global: true,
      imports: [HealthModule],
      providers: [
        {
          provide: Database,
          useFactory: (config: AppConfig, logger: Logger) => Database.fromConfig(config, logger),
          inject: [APP_CONFIG, LOGGER],
        },
        { provide: MIGRATIONS_DIR, useValue: options.migrationsDir ?? defaultMigrationsDir() },
        DatabaseLifecycle,
        IdempotencyService,
        {
          provide: IdempotencyHasher,
          useFactory: (config: AppConfig) =>
            IdempotencyHasher.fromConfig(config.idempotencyHmacKey),
          inject: [APP_CONFIG],
        },
      ],
      exports: [Database, IdempotencyService, IdempotencyHasher],
    };
  }
}
