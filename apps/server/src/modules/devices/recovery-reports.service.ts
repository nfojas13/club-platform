import { Inject, Injectable } from '@nestjs/common';
import { uuidv7 } from '../../common/uuid7.js';
import { deviceRepository } from '../../db/device-repository.js';
import { hostRepository } from '../../db/host-repository.js';
import { Database } from '../../db/index.js';
import { lostSessionRepository as repo } from '../../db/lost-session-repository.js';
import { AuditService } from '../audit/index.js';
import { auditContextForDevice } from '../auth/index.js';
import type { DevicesConfig } from './devices.config.js';
import { DEVICES_CONFIG } from './devices.tokens.js';
import type { Identity } from './host-gateway.js';
import { PcShare } from './pc-share.js';

/** A PC that repeats the report gets one audit entry in this time. */
export const RECOVERY_AUDIT_EVERY_MS = 600_000;

/**
 * The report of a PC that its recovery code was used (P2-12). It is audited, and it can only end
 * a session: the named one, if it is the open session of the PC's own seat.
 */
@Injectable()
export class RecoveryReports {
  /** When each PC's report was last audited. In memory: a restart allows one more entry. */
  readonly #audited = new Map<string, number>();

  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(PcShare) private readonly share: PcShare,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(DEVICES_CONFIG) private readonly config: DevicesConfig,
  ) {}

  async report(
    { deviceId, branchId }: Pick<Identity, 'deviceId' | 'branchId'>,
    sessionId?: string,
  ): Promise<void> {
    const now = this.config.monotonicNow();
    const last = this.#audited.get(deviceId);
    const repeated = last !== undefined && now - last < RECOVERY_AUDIT_EVERY_MS;
    // A repeat without a session id can change nothing: not even the database is asked.
    if (repeated && sessionId === undefined) return;
    const audited = await this.share.run(() =>
      this.database.withTransaction({ isolation: 'read committed' }, async (tx) => {
        await hostRepository.lockDevice(tx, deviceId);
        const seat = await deviceRepository.findSeat(tx, deviceId);
        if (seat === undefined) return false;
        const context = auditContextForDevice(deviceId);
        const ended =
          sessionId !== undefined &&
          (await repo.endByRecovery(tx, sessionId, seat.stationId, () => uuidv7(Date.now())));
        if (ended) {
          await this.audit.record(tx, context, {
            action: 'session.ended',
            entity: { type: 'session', id: sessionId },
            branchId,
            changes: {
              endReason: { new: 'recovery_code_used' },
              stationId: { new: seat.stationId },
            },
          });
        }
        if (repeated && !ended) return false;
        await this.audit.record(tx, context, {
          action: 'station.recovery_code_used',
          entity: { type: 'station', id: seat.stationId },
          branchId,
          changes: ended ? { endedSessionId: { new: sessionId } } : {},
        });
        return true;
      }),
    );
    if (audited) this.#audited.set(deviceId, now);
  }
}
