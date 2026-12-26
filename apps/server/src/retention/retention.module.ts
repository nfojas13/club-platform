import {
  Inject,
  Injectable,
  Module,
  type DynamicModule,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  type Type,
} from '@nestjs/common';
import type { Logger } from 'pino';
import { LOGGER } from '../common/tokens.js';
import { Database } from '../db/database.js';
import { retentionJobs } from './jobs.js';
import { RetentionPurger, type PurgerDeps } from './purger.js';

/** Starts the purges with the worker and stops them, waiting for a running one, before the database closes. */
@Injectable()
export class RetentionLifecycle implements OnApplicationBootstrap, OnModuleDestroy {
  constructor(@Inject(RetentionPurger) private readonly purger: RetentionPurger) {}

  onApplicationBootstrap(): void {
    this.purger.start();
  }

  async onModuleDestroy(): Promise<void> {
    await this.purger.stop();
  }
}

export interface RetentionModuleOptions {
  /** Must provide `Database` (the process's one `DatabaseModule.register()` instance). */
  readonly imports: readonly (Type | DynamicModule)[];
  readonly onAlert?: PurgerDeps['onAlert'];
}

/** Worker only. */
@Module({})
export class RetentionModule {
  static forWorker(options: RetentionModuleOptions): DynamicModule {
    return {
      module: RetentionModule,
      imports: [...options.imports],
      providers: [
        {
          provide: RetentionPurger,
          useFactory: (database: Database, logger: Logger) =>
            new RetentionPurger(retentionJobs(database, logger), logger, {
              ...(options.onAlert === undefined ? {} : { onAlert: options.onAlert }),
            }),
          inject: [Database, LOGGER],
        },
        RetentionLifecycle,
      ],
    };
  }
}
