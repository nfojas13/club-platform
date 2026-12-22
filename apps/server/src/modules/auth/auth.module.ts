import { Global, Inject, Module, type DynamicModule, type OnModuleInit } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { AccessTokenService } from './access-token.js';
import { AuditService } from '../audit/index.js';
import { AccessTokenPrincipalSource } from './access-token-principal.source.js';
import { AUDIT_PORT, AUTH_AUDIT_ACTIONS } from './audit-port.js';
import { AuthAuditWriter } from './auth-audit-writer.js';
import type { AuthConfig } from './auth.config.js';
import { AuthController } from './auth.controller.js';
import {
  AUTH_CLOCK,
  AUTH_CONFIG,
  AUTH_SLEEP,
  type AuthClock,
  type AuthSleep,
} from './auth.tokens.js';
import { ChangePasswordService } from './change-password.service.js';
import { LoginService } from './login.service.js';
import { PasswordHasher } from './password-hasher.js';
import { UnlockService } from './unlock.service.js';

export interface AuthModuleOptions {
  readonly config: AuthConfig;
  /** Tests fix the clock. The default is the server's clock. */
  readonly clock?: AuthClock;
  /** Tests replace the wait of the throttle delay. */
  readonly sleep?: AuthSleep;
}

/** Needs the `Database` (from `DatabaseModule`, which is global) and the core providers. */
/**
 * Global, so that the principal source (a provider of the access-control module) can inject the
 * token service and the clock. Needs `AuditModule` (also global) for the audit service.
 */
@Global()
@Module({})
export class AuthModule implements OnModuleInit {
  constructor(
    @Inject(HttpAdapterHost) private readonly adapter: HttpAdapterHost,
    @Inject(AUTH_CONFIG) private readonly config: AuthConfig,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Tells Express where the client address comes from (TRUST_PROXY): the peer unless the deployment
   * names its proxies. `req.ip` is the only source of the address; nothing reads X-Forwarded-For.
   */
  onModuleInit(): void {
    this.audit.registry.register(...AUTH_AUDIT_ACTIONS);
    const instance = this.adapter.httpAdapter.getInstance<{
      set?: (name: string, value: unknown) => void;
    }>();
    instance.set?.('trust proxy', this.config.trustProxy);
  }

  static register(options: AuthModuleOptions): DynamicModule {
    const { config } = options;
    return {
      module: AuthModule,
      controllers: [AuthController],
      providers: [
        { provide: AUTH_CONFIG, useValue: config },
        { provide: AUTH_CLOCK, useValue: options.clock ?? (() => new Date()) },
        {
          provide: AUTH_SLEEP,
          useValue: options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))),
        },
        {
          provide: PasswordHasher,
          // The dummy hash is made here, at start-up, so the first login costs the same as the rest.
          useFactory: async () => {
            const hasher = new PasswordHasher(
              config.argon2,
              config.hashConcurrency,
              config.hashQueueMax,
            );
            await hasher.warmUp();
            return hasher;
          },
        },
        {
          provide: AccessTokenService,
          useValue: new AccessTokenService(
            config.jwtKey,
            config.jwtKeyId,
            config.accessTokenTtlSeconds,
          ),
        },
        { provide: AUDIT_PORT, useClass: AuthAuditWriter },
        LoginService,
        ChangePasswordService,
        UnlockService,
        AccessTokenPrincipalSource,
      ],
      exports: [LoginService, UnlockService, PasswordHasher, AccessTokenService, AUTH_CLOCK],
    };
  }
}
