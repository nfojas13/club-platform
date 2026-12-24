import {
  Inject,
  Injectable,
  Module,
  type DynamicModule,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import type { Server } from 'node:http';
import type { Logger } from 'pino';
import { PermissionService } from '../../auth/permissions/index.js';
import type { AppConfig } from '../../common/config/config.js';
import { APP_CONFIG, LOGGER } from '../../common/tokens.js';
import { Database } from '../../db/index.js';
import {
  existingBranches,
  listenClient,
  RealtimeListener,
  sessionRevocationReason,
} from '../../db/realtime.js';
import { AccessTokenService, AUTH_CLOCK, type AuthClock } from '../auth/index.js';
import { normalizeOrigin } from '../sessions/index.js';
import { clientAddressOf } from './client-address.js';
import { ManagerGateway, type SocketLimits } from './gateway.js';

const OPTIONS = Symbol('REALTIME_OPTIONS');

/** Puts the manager socket on the API's HTTP server, and closes it before the server stops. */
@Injectable()
export class RealtimeLifecycle implements OnApplicationBootstrap, OnModuleDestroy {
  #gateway: ManagerGateway | undefined;

  constructor(
    @Inject(HttpAdapterHost) private readonly adapter: HttpAdapterHost,
    @Inject(OPTIONS) private readonly options: RealtimeModuleOptions,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(Database) private readonly database: Database,
    @Inject(PermissionService) private readonly permissions: PermissionService,
    @Inject(AccessTokenService) private readonly tokens: AccessTokenService,
    @Inject(AUTH_CLOCK) private readonly clock: AuthClock,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const gateway = new ManagerGateway({
      allowedOrigins: this.options.allowedOrigins,
      ...(this.options.limits === undefined ? {} : { limits: this.options.limits }),
      // The application itself, for its request prototype and its `trust proxy` setting.
      clientAddress: clientAddressOf(
        this.adapter.httpAdapter.getInstance<{ readonly request: object }>(),
      ),
      verifyToken: (token, now) => this.tokens.verify(token, now),
      clock: this.clock,
      loadFor: (principal) => this.permissions.loadFor(principal),
      existingBranches: (ids) => existingBranches(this.database, ids),
      revocationReason: (sessionId, operatorId) =>
        sessionRevocationReason(this.database, sessionId, operatorId),
      ping: () => this.database.ping(),
      createListener: (handlers) =>
        new RealtimeListener(() => listenClient(this.config), handlers, this.logger),
      logger: this.logger,
    });
    this.#gateway = gateway;
    await gateway.start();
    (this.adapter.httpAdapter.getHttpServer() as Server).on('upgrade', gateway.upgrade);
  }

  async onModuleDestroy(): Promise<void> {
    await this.#gateway?.stop();
  }
}

export interface RealtimeModuleOptions {
  /** `AUTH_ALLOWED_ORIGINS`. An empty list refuses every browser. */
  readonly allowedOrigins: readonly string[];
  /** Replaces single limits of the contract; for tests. */
  readonly limits?: Partial<SocketLimits>;
}

/** The API side of ADR 0019. Needs the database, `AuthModule` and access control. */
@Module({})
export class RealtimeModule {
  static register(options: RealtimeModuleOptions): DynamicModule {
    return {
      module: RealtimeModule,
      providers: [
        {
          provide: OPTIONS,
          useValue: { ...options, allowedOrigins: options.allowedOrigins.map(normalizeOrigin) },
        },
        RealtimeLifecycle,
      ],
    };
  }
}
