import {
  Inject,
  Injectable,
  Module,
  type DynamicModule,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  type Type,
} from '@nestjs/common';
import { JobQueue, type QueueSettings } from './job-queue.js';

const JOB_QUEUE_SETTINGS = Symbol('JOB_QUEUE_SETTINGS');

export interface JobQueueModuleOptions {
  /** Must provide `Database`: pass the `DatabaseModule.register()` the process already uses. */
  readonly imports: readonly (Type | DynamicModule)[];
  /** True in the worker, false in the API: one process does the upkeep. */
  readonly supervise: boolean;
  /** Queues to create when missing, by name. A queue is declared by the module that uses it. */
  readonly queues?: Readonly<Record<string, QueueSettings>>;
}

interface Settings {
  readonly supervise: boolean;
  readonly queues: Readonly<Record<string, QueueSettings>>;
}

/** Starts pg-boss with the process and stops it, waiting for running jobs, before the database closes. */
@Injectable()
export class JobQueueLifecycle implements OnApplicationBootstrap, OnModuleDestroy {
  constructor(
    @Inject(JobQueue) private readonly jobs: JobQueue,
    @Inject(JOB_QUEUE_SETTINGS) private readonly settings: Settings,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.jobs.start({ supervise: this.settings.supervise });
    for (const [name, queue] of Object.entries(this.settings.queues)) {
      await this.jobs.ensureQueue(name, queue);
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.jobs.stop();
  }
}

@Module({})
export class JobQueueModule {
  static register(options: JobQueueModuleOptions): DynamicModule {
    return {
      module: JobQueueModule,
      imports: [...options.imports],
      providers: [
        JobQueue,
        JobQueueLifecycle,
        {
          provide: JOB_QUEUE_SETTINGS,
          useValue: { supervise: options.supervise, queues: options.queues ?? {} },
        },
      ],
      exports: [JobQueue],
    };
  }
}
