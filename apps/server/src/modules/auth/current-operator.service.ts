import { Inject, Injectable } from '@nestjs/common';
import { PERMISSION_KEYS, type CurrentOperator } from '@club/contracts';
import { PermissionService, type AuthenticatedPrincipal } from '../../auth/permissions/index.js';
import { authRepository, type OperatorRow } from '../../db/auth-repository.js';
import { Database, type Transaction } from '../../db/index.js';
import { unauthenticated } from './auth-errors.js';
import { buildProfile } from './profile.js';

/**
 * The one way the server reads an operator's `CurrentOperator`: login and `GET /auth/me` both use
 * it, so their answers cannot drift apart. Everything comes from the database.
 */
export async function loadProfile(
  tx: Transaction,
  operator: OperatorRow,
  sessionId: string,
): Promise<CurrentOperator> {
  const data = await authRepository.profileData(tx, operator.id);
  return buildProfile(operator, sessionId, data, PERMISSION_KEYS);
}

/** `GET /auth/me`: the signed-in operator as the database has them now. */
@Injectable()
export class CurrentOperatorService {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(PermissionService) private readonly permissions: PermissionService,
  ) {}

  /**
   * `principal` is the one the guard verified. The guard's check ran in an earlier transaction, so
   * it is repeated in the snapshot the profile is read from: an operator disabled or a session
   * ended in between gets 401, and the parts of the answer cannot come from different moments.
   */
  read(principal: AuthenticatedPrincipal): Promise<CurrentOperator> {
    const { operatorId, sessionId, authVersion } = principal;
    return this.database.withTransaction(
      { isolation: 'repeatable read', readOnly: true },
      async (tx) => {
        const access = await this.permissions.loadIn(tx, operatorId, { sessionId, authVersion });
        const operator =
          access === undefined
            ? undefined
            : await authRepository.findOperatorById(tx, access.operatorId);
        if (operator === undefined) throw unauthenticated();
        return loadProfile(tx, operator, sessionId);
      },
    );
  }
}
