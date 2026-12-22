import { Inject, Module, type DynamicModule, type OnModuleInit } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { AccessTokenService } from './access-token.js';
import { AUDIT_PORT, type AuditPort } from './audit-port.js';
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
import { InlineAuditWriter } from './inline-audit-writer.js';
import { LoginService } from './login.service.js';
import { OperatorBearerGuard } from './operator-bearer.guard.js';
import { PasswordHasher } from './password-hasher.js';
import { UnlockService } from './unlock.service.js';

export interface AuthModuleOptions {
  readonly config: AuthConfig;
  /** Tests fix the clock. The default is the server's clock. */
  readonly clock?: AuthClock;
  /** Tests replace the wait of the throttle delay. */
  readonly sleep?: AuthSleep;
  /** Tests replace the audit. Production uses the audit service (see audit-port.ts). */
  readonly audit?: AuditPort;
}

/** Needs the `Database` (from `DatabaseModule`, which is global) and the core providers. */
@Module({})
export class AuthModule implements OnModuleInit {
  constructor(
    @Inject(HttpAdapterHost) private readonly adapter: HttpAdapterHost,
    @Inject(AUTH_CONFIG) private readonly config: AuthConfig,
  ) {}

  /**
   * Tells Express where the client address comes from (TRUST_PROXY): the peer unless the deployment
   * names its proxies. `req.ip` is the only source of the address; nothing reads X-Forwarded-For.
   */
  onModuleInit(): void {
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
        // TEMPORARY: replaced by `{ provide: AUDIT_PORT, useExisting: AuditService }` after P1-11.
        options.audit === undefined
          ? { provide: AUDIT_PORT, useClass: InlineAuditWriter }
          : { provide: AUDIT_PORT, useValue: options.audit },
        LoginService,
        ChangePasswordService,
        UnlockService,
        OperatorBearerGuard,
      ],
      exports: [LoginService, UnlockService, PasswordHasher, AccessTokenService],
    };
  }
}
