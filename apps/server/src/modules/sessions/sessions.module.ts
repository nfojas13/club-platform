import { Module, type DynamicModule, type Provider, type Type } from '@nestjs/common';
import { OperatorAuthGuard } from './operator-auth.guard.js';
import { normalizeOrigin } from './refresh-cookie.js';
import { SessionService } from './session.service.js';
import { SessionsController } from './sessions.controller.js';
import {
  ACCESS_TOKEN_ISSUER,
  ACCESS_TOKEN_VERIFIER,
  DEFAULT_SESSION_SETTINGS,
  SESSION_AUDIT,
  SESSION_SETTINGS,
  type AccessTokenIssuer,
  type AccessTokenVerifier,
  type SessionAuditPort,
  MAX_GRACE_SECONDS,
  type SessionSettings,
  type SessionSettingsInput,
} from './sessions.tokens.js';

export interface SessionsModuleOptions {
  readonly settings?: SessionSettingsInput;
  /** P1-14 provides the signer and verifier, P1-11 the audit service. */
  readonly issuer: Type<AccessTokenIssuer> | AccessTokenIssuer;
  readonly verifier: Type<AccessTokenVerifier> | AccessTokenVerifier;
  readonly audit: Type<SessionAuditPort> | SessionAuditPort;
  /** Modules that provide what the ports need. `Database` comes from `DatabaseModule`. */
  readonly imports?: readonly (Type | DynamicModule)[];
}

/** Checked at start-up: a wrong lifetime or origin stops the server instead of weakening sessions. */
export function resolveSettings(partial: SessionSettingsInput = {}): SessionSettings {
  const s = {
    ...DEFAULT_SESSION_SETTINGS,
    ...partial,
    graceSeconds: { ...DEFAULT_SESSION_SETTINGS.graceSeconds, ...partial.graceSeconds },
  };
  const whole = (name: string, value: number, min: number, max: number) => {
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new Error(`session setting ${name} must be a whole number from ${min} to ${max}`);
    }
  };
  whole('idleSeconds', s.idleSeconds, 60, 90 * 24 * 3600);
  whole('absoluteSeconds', s.absoluteSeconds, 60, 365 * 24 * 3600);
  whole('graceSeconds.manager_web', s.graceSeconds.manager_web, 0, MAX_GRACE_SECONDS);
  whole('graceSeconds.manager_mobile', s.graceSeconds.manager_mobile, 0, MAX_GRACE_SECONDS);
  whole('minRotationSeconds', s.minRotationSeconds, 0, 3600);
  whole('authCacheMs', s.authCacheMs, 0, 5000);
  if (s.idleSeconds > s.absoluteSeconds) {
    throw new Error('session setting idleSeconds must not exceed absoluteSeconds');
  }
  return { ...s, allowedOrigins: s.allowedOrigins.map(normalizeOrigin) };
}

const provide = <T>(token: symbol, source: Type<T> | T): Provider =>
  typeof source === 'function'
    ? { provide: token, useClass: source as Type<T> }
    : { provide: token, useValue: source };

/** Needs `Database` (global from `DatabaseModule`) and the core providers (`LOGGER`). */
@Module({})
export class SessionsModule {
  static register(options: SessionsModuleOptions): DynamicModule {
    const settings = resolveSettings(options.settings);
    return {
      module: SessionsModule,
      imports: [...(options.imports ?? [])],
      controllers: [SessionsController],
      providers: [
        SessionService,
        OperatorAuthGuard,
        { provide: SESSION_SETTINGS, useValue: settings },
        provide(ACCESS_TOKEN_ISSUER, options.issuer),
        provide(ACCESS_TOKEN_VERIFIER, options.verifier),
        provide(SESSION_AUDIT, options.audit),
      ],
      exports: [SessionService, OperatorAuthGuard, ACCESS_TOKEN_VERIFIER],
    };
  }
}
