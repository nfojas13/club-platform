import type { AuditActionDefinition } from '../audit/index.js';

/** The allow-lists of adding PCs and of setup codes (P2-06). No key and no hash is ever listed. */
export const DEVICE_AUDIT_ACTIONS: readonly AuditActionDefinition[] = [
  {
    action: 'device.added',
    entityType: 'device',
    fields: {
      macAddress: { type: 'string', maxLength: 17 },
      // The address the hello came from, to find the machine behind an unwanted PC.
      ipAddress: { type: 'string', maxLength: 45 },
      computerName: { type: 'string', maxLength: 63 },
      clientVersion: { type: 'string', maxLength: 32 },
      stationId: { type: 'uuid' },
      stationNumber: { type: 'integer' },
      stationName: { type: 'string', maxLength: 100 },
      // Which setup code added it, to tell which image to revoke.
      setupKeyId: { type: 'string', maxLength: 16 },
    },
  },
  {
    action: 'setup_code.created',
    entityType: 'setup_code',
    fields: { keyId: { type: 'string', maxLength: 16 } },
  },
  {
    action: 'setup_code.revoked',
    entityType: 'setup_code',
    fields: { keyId: { type: 'string', maxLength: 16 }, revokedAt: { type: 'timestamp' } },
  },
];
