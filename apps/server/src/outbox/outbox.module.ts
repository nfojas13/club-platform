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
import { OutboxRepository } from '../db/outbox/index.js';
import { OUTBOX_CONSUMER_NAMES, type OutboxConsumer } from './consumer.js';
import { OutboxDispatcher } from './dispatcher.js';
import { OutboxPurger } from './purger.js';
import { OutboxService } from './outbox.service.js';
import { OUTBOX_PUBLISH_CONSUMERS, OutboxPublisher } from './publisher.js';

const OUTBOX_CONSUMER_CLASSES = Symbol('OUTBOX_CONSUMER_CLASSES');

/** Starts the dispatcher with the worker and stops it, waiting for running handlers, before the database closes. */
@Injectable()
export class OutboxDispatcherLifecycle implements OnApplicationBootstrap, OnModuleDestroy {
  constructor(
    @Inject(OutboxDispatcher) private readonly dispatcher: OutboxDispatcher,
    @Inject(OutboxPurger) private readonly purger: OutboxPurger,
  ) {}

  onApplicationBootstrap(): void {
    this.dispatcher.start();
    this.purger.start();
  }

  async onModuleDestroy(): Promise<void> {
    await this.purger.stop();
    await this.dispatcher.stop();
  }
}

export interface OutboxModuleOptions {
  /**
   * Must provide `Database` (pass `DatabaseModule.register()`: the same module instance the
   * process already uses, so that there is one connection pool).
   */
  readonly imports: readonly (Type | DynamicModule)[];
  /** The consumers that events are fanned out to. Defaults to `OUTBOX_CONSUMER_NAMES`; tests set it. */
  readonly consumerNames?: readonly string[];
}

export interface OutboxWorkerOptions extends OutboxModuleOptions {
  /** The handlers; each class is a provider, so it can inject what it needs from `imports`. */
  readonly consumers?: readonly Type<OutboxConsumer>[];
}

@Module({})
export class OutboxModule {
  /** The writing side, for the API and the worker: `OutboxPublisher` and `OutboxService`. */
  static forProducers(options: OutboxModuleOptions): DynamicModule {
    return {
      module: OutboxModule,
      imports: [...options.imports],
      providers: [
        OutboxRepository,
        OutboxPublisher,
        OutboxService,
        {
          provide: OUTBOX_PUBLISH_CONSUMERS,
          useValue: options.consumerNames ?? OUTBOX_CONSUMER_NAMES,
        },
      ],
      exports: [OutboxPublisher, OutboxService],
    };
  }

  /** The worker: the writing side plus the dispatcher, which runs the handlers. */
  static forWorker(options: OutboxWorkerOptions): DynamicModule {
    const classes = [...(options.consumers ?? [])];
    const names = options.consumerNames ?? OUTBOX_CONSUMER_NAMES;
    return {
      module: OutboxModule,
      imports: [...options.imports],
      providers: [
        OutboxRepository,
        OutboxPublisher,
        OutboxService,
        { provide: OUTBOX_PUBLISH_CONSUMERS, useValue: names },
        ...classes,
        {
          provide: OUTBOX_CONSUMER_CLASSES,
          useFactory: (...all: OutboxConsumer[]) => all,
          inject: classes,
        },
        {
          provide: OutboxDispatcher,
          useFactory: (
            repository: OutboxRepository,
            consumers: OutboxConsumer[],
            logger: Logger,
          ) => {
            const missing = names.filter(
              (name) => !consumers.some((consumer) => consumer.name === name),
            );
            if (missing.length > 0) {
              // Events are stored for these names but nobody delivers them.
              logger.error({ consumers: missing }, 'outbox consumers without a handler');
            }
            return new OutboxDispatcher(repository, consumers, logger);
          },
          inject: [OutboxRepository, OUTBOX_CONSUMER_CLASSES, LOGGER],
        },
        {
          provide: OutboxPurger,
          useFactory: (repository: OutboxRepository, logger: Logger) =>
            new OutboxPurger(repository, logger),
          inject: [OutboxRepository, LOGGER],
        },
        OutboxDispatcherLifecycle,
      ],
      exports: [OutboxPublisher, OutboxService],
    };
  }
}
