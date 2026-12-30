import { uuidv7 } from '../../common/uuid7.js';
import { deviceRepository } from '../../db/device-repository.js';
import { hostRepository, type HostCheckRow } from '../../db/host-repository.js';
import type { Transaction } from '../../db/index.js';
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
 */
export async function admitHost(
  tx: Transaction,
  identity: Identity,
  claim: () => Claim,
  audit: AuditService,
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
  return { row, duplicate: false };
}
