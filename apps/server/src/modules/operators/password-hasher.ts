import { Injectable } from '@nestjs/common';
import { hash } from '@node-rs/argon2';
import type { PasswordHasher } from './operators.tokens.js';

/**
 * Argon2id with the library's defaults (m=19456 KiB, t=2, p=1: the OWASP minimum), PHC format, so
 * the parameters travel with the hash. TEMPORARY: P1-14 owns password hashing (parameters, upgrade
 * path, concurrency cap). When it merges, bind its hasher to `PASSWORD_HASHER` and delete this file.
 * The caller passes the NFKC-normalized password; login must normalize the same way.
 */
@Injectable()
export class Argon2PasswordHasher implements PasswordHasher {
  hash(normalizedPassword: string): Promise<string> {
    return hash(normalizedPassword);
  }
}
