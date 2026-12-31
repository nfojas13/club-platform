import { DEVICE_PROTOCOL } from '@club/contracts';
import { mayResume } from '@club/domain';
import { uuidv7 } from '../../common/uuid7.js';
import { deviceRepository } from '../../db/device-repository.js';
import { hostRepository, type HostCheckRow } from '../../db/host-repository.js';
import type { Transaction } from '../../db/index.js';
import { lostSessionRepository } from '../../db/lost-session-repository.js';
import type { AuditService } from '../audit/index.js';
import { auditContextForDevice } from '../auth/index.js';
import { refusalOf, type Claim, type Identity } from './host-gateway.js';

/**
 * Admits one authenticating socket of a PC (P2-38), in one transaction. It first locks the PC's
 * `devices` row, the row every session start, block and removal locks, so that under it the PC
 * cannot be blocked and no session can start. Then, only for a PC that may stay:
 *
 * - `claim` makes this socket the PC's live one, or says that another one still answers. Then the
 *   seat is flagged "duplicate" and nothing else changes.
 * - A session of the seat that was started under another boot id ends (`pc_rebooted`), audited
 *   with the PC as source. This is committed before the socket is told anything, so no seat state
 *   can show it.
 * - A session of this boot id is resumed when it is pending (P2-12). It ends instead
 *   (`connection_lost`) when the PC lost contact longer ago than the resume limit, also when
 *   nothing had made it pending yet. A `renewal` (a new token on the socket that is already the
 *   PC's) lost no contact, so the limit is not applied to it.
 *
 * When the seat had a session, it is read again before anything is sent: this code, or a disable or
 * a password reset committed meanwhile, may have ended it.
 */
export async function admitHost(
  tx: Transaction,
  identity: Identity,
  claim: () => Claim,
  audit: AuditService,
  renewal: boolean,
): Promise<{ row: HostCheckRow | undefined; duplicate: boolean }> {
  const { deviceId, bootId } = identity;
  await hostRepository.lockDevice(tx, deviceId);
  // A new statement after the lock: it sees what a block or a removal we waited for committed.
  const [row] = await hostRepository.check(tx, [identity]);
  if (refusalOf(row, identity) !== undefined) return { row, duplicate: false };
  const claimed = claim();
  if (claimed === 'duplicate') await deviceRepository.flagDuplicate(tx, deviceId);
  if (claimed !== 'claimed') return { row, duplicate: claimed === 'duplicate' };
  const ended = await hostRepository.endOtherBootSessions(tx, deviceId, bootId, () =>
    uuidv7(Date.now()),
  );
  for (const session of ended) {
    await audit.record(tx, auditContextForDevice(deviceId), {
      action: 'session.ended',
      entity: { type: 'session', id: session.id },
      branchId: identity.branchId,
      changes: {
        endReason: { new: 'pc_rebooted' },
        stationId: { new: session.stationId },
      },
    });
  }
  await keepSession(tx, identity, audit, renewal);
  if (row?.seat?.session === undefined) return { row, duplicate: false };
  // A new statement: it sees what was ended since the first read.
  const [after] = await hostRepository.check(tx, [identity]);
  return { row: after, duplicate: false };
}

/** Resumes the session this boot id started, or ends it. */
async function keepSession(
  tx: Transaction,
  { deviceId, branchId, bootId }: Identity,
  audit: AuditService,
  renewal: boolean,
): Promise<void> {
  const session = await lostSessionRepository.ofBoot(tx, deviceId, bootId);
  if (session === undefined) return;
  const newEventId = () => uuidv7(Date.now());
  if (renewal || mayResume(session.silentMs, DEVICE_PROTOCOL.resumeLimitSeconds * 1_000)) {
    const resumed = await lostSessionRepository.resume(tx, session.sessionId, bootId, newEventId());
    // Pending and not resumed: someone else ended it meanwhile.
    if (session.status === 'pending' && !resumed) return;
    // The PC has spoken; its report is written only a moment later.
    await lostSessionRepository.heard(tx, deviceId);
    return;
  }
  if (!(await lostSessionRepository.endLost(tx, session.sessionId, newEventId))) return;
  await audit.record(tx, auditContextForDevice(deviceId), {
    action: 'session.ended',
    entity: { type: 'session', id: session.sessionId },
    branchId,
    changes: {
      endReason: { new: 'connection_lost' },
      stationId: { new: session.stationId },
    },
  });
}
