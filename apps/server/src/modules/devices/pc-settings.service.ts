import { Inject, Injectable } from '@nestjs/common';
import type { PcSettings } from '@club/contracts';
import { PermissionService } from '../../auth/permissions/index.js';
import { ProblemException } from '../../common/errors/problem.js';
import { deviceRepository } from '../../db/device-repository.js';
import { Database, type Transaction } from '../../db/index.js';
import {
  pcSettingsRepository as repo,
  type PcSettingsRow,
} from '../../db/pc-settings-repository.js';
import { AuditService, type FieldChange } from '../audit/index.js';
import { PasswordHasher, QueueFullError, RateLimitedError } from '../auth/index.js';
import { beginManagement, type CallerRef } from '../operators/index.js';
import { isWeakStaffCode } from './validation.js';

const MANAGE = 'devices.manage';
const AUDITED = ['guestSignInEnabled', 'offlineTimeoutSeconds', 'defaultHostGroupId'] as const;

export interface PcSettingsChange {
  readonly version: number;
  readonly guestSignInEnabled?: boolean | undefined;
  readonly offlineTimeoutSeconds?: number | undefined;
  readonly defaultHostGroupId?: string | null | undefined;
}

interface Applied {
  readonly next: PcSettingsRow;
  readonly action: string;
  readonly changes: Readonly<Record<string, FieldChange>>;
}

const view = (branchId: string, row: PcSettingsRow): PcSettings => ({
  branchId,
  guestSignInEnabled: row.guestSignInEnabled,
  offlineTimeoutSeconds: row.offlineTimeoutSeconds,
  staffCodeSet: row.staffCodeHash !== null,
  ...(row.defaultHostGroupId === null ? {} : { defaultHostGroupId: row.defaultHostGroupId }),
  version: row.version,
});

/**
 * The PC settings of a branch (P2-08). A change takes the management lock, reads the caller again,
 * checks the version and writes its audit entry, in one transaction. Connected PCs are told by the
 * host socket (P2-10), which also sends the settings after every connection.
 */
@Injectable()
export class PcSettingsService {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(PermissionService) private readonly permissions: PermissionService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(PasswordHasher) private readonly hasher: PasswordHasher,
  ) {}

  async get(branchId: string): Promise<PcSettings> {
    const row = await this.database.withTransaction(
      { isolation: 'read committed', readOnly: true },
      (tx) => repo.find(tx, branchId),
    );
    return view(branchId, row);
  }

  update(caller: CallerRef, branchId: string, change: PcSettingsChange): Promise<PcSettings> {
    return this.change(caller, branchId, change.version, async (tx, current) => {
      const next: PcSettingsRow = {
        ...current,
        guestSignInEnabled: change.guestSignInEnabled ?? current.guestSignInEnabled,
        offlineTimeoutSeconds: change.offlineTimeoutSeconds ?? current.offlineTimeoutSeconds,
        defaultHostGroupId:
          change.defaultHostGroupId === undefined
            ? current.defaultHostGroupId
            : change.defaultHostGroupId,
      };
      const changes: Record<string, FieldChange> = {};
      for (const field of AUDITED) {
        if (next[field] === current[field]) continue;
        changes[field] = {
          ...(current[field] === null ? {} : { old: current[field] }),
          ...(next[field] === null ? {} : { new: next[field] }),
        };
      }
      if (Object.keys(changes).length === 0) return undefined;
      const group = next.defaultHostGroupId;
      if (
        changes.defaultHostGroupId !== undefined &&
        group !== null &&
        !(await repo.lockHostGroup(tx, branchId, group))
      ) {
        // The same answer for a group of another branch as for none at all.
        throw new ProblemException(400, 'validation_failed', 'One or more fields are not valid.', [
          { pointer: '/defaultHostGroupId', code: 'invalid_value' },
        ]);
      }
      return { next, action: 'pc_settings.updated', changes };
    });
  }

  /** Only the hash is kept. It is made before the transaction, which stays short. */
  async setStaffCode(
    caller: CallerRef,
    branchId: string,
    body: { version: number; staffCode: string },
  ): Promise<PcSettings> {
    if (isWeakStaffCode(body.staffCode)) {
      throw new ProblemException(400, 'validation_failed', 'One or more fields are not valid.', [
        { pointer: '/staffCode', code: 'password_too_weak' },
      ]);
    }
    let staffCodeHash: string;
    try {
      staffCodeHash = await this.hasher.hashAdministrative(body.staffCode);
    } catch (err) {
      if (err instanceof QueueFullError) throw new RateLimitedError(1);
      throw err;
    }
    return this.change(caller, branchId, body.version, (_tx, current) =>
      Promise.resolve({
        next: { ...current, staffCodeHash },
        action: 'pc_settings.staff_code_set',
        changes: {},
      }),
    );
  }

  private async change(
    caller: CallerRef,
    branchId: string,
    version: number,
    apply: (tx: Transaction, current: PcSettingsRow) => Promise<Applied | undefined>,
  ): Promise<PcSettings> {
    const row = await this.database.withTransaction({ isolation: 'read committed' }, async (tx) => {
      const actor = await beginManagement(tx, this.permissions, caller, MANAGE, branchId);
      if (!(await deviceRepository.isBranchActive(tx, branchId))) {
        throw new ProblemException(409, 'branch_already_archived', 'The branch is archived.');
      }
      const current = await repo.find(tx, branchId);
      if (current.version !== version) {
        throw new ProblemException(
          409,
          'stale_version',
          'The record was changed by someone else. Reload it and try again.',
        );
      }
      const applied = await apply(tx, current);
      if (applied === undefined) return current;
      const next = { ...applied.next, version: current.version + 1 };
      await repo.save(tx, branchId, next);
      await this.audit.record(tx, actor.audit, {
        action: applied.action,
        entity: { type: 'pc_settings', id: branchId },
        branchId,
        changes: applied.changes,
      });
      return next;
    });
    return view(branchId, row);
  }
}
