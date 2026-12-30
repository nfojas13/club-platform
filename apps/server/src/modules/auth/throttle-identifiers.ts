import { Inject, Injectable } from '@nestjs/common';
import type { AuthConfig } from './auth.config.js';
import { AUTH_CONFIG } from './auth.tokens.js';
import { identifierHash } from './identifiers.js';

/** `login_attempts.identifier_hash` for other modules, without handing them the key. */
@Injectable()
export class ThrottleIdentifiers {
  constructor(@Inject(AUTH_CONFIG) private readonly config: AuthConfig) {}

  hash(kind: 'customer_login' | 'staff_unlock', value: string): string {
    return identifierHash(this.config.identifierKey, kind, value);
  }
}
