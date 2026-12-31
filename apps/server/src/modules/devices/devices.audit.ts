import type { AuditActionDefinition } from '../audit/index.js';

/** The allow-lists of PCs and of setup codes (P2-06, P2-35). No key and no hash is ever listed. */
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
  ...(['device.blocked', 'device.allowed', 'device.removed'] as const).map(
    (action) =>
      ({
        action,
        entityType: 'device',
        fields: {
          macAddress: { type: 'string', maxLength: 17 },
          status: { type: 'enum', values: ['active', 'blocked', 'removed'] },
          stationId: { type: 'uuid' },
          endedSessionId: { type: 'uuid' },
        },
      }) satisfies AuditActionDefinition,
  ),
  {
    action: 'device.replaced',
    entityType: 'device',
    fields: {
      macAddress: { type: 'string', maxLength: 17 },
      stationId: { type: 'uuid' },
      retiredStationId: { type: 'uuid' },
      replacedDeviceId: { type: 'uuid' },
      replacedMacAddress: { type: 'string', maxLength: 17 },
    },
  },
  {
    action: 'pc_settings.updated',
    entityType: 'pc_settings',
    fields: {
      guestSignInEnabled: { type: 'boolean' },
      offlineTimeoutSeconds: { type: 'integer' },
      defaultHostGroupId: { type: 'uuid' },
    },
  },
  // A session started at a PC (P2-11), where the PC is the source, or by staff (P2-13), where
  // `deviceId` says which PC.
  {
    action: 'session.started',
    entityType: 'session',
    fields: {
      customerId: { type: 'uuid' },
      customerKind: { type: 'enum', values: ['member', 'guest'] },
      stationId: { type: 'uuid' },
      deviceId: { type: 'uuid' },
    },
  },
  // A session ended by what a PC did or did not do: its new boot id (P2-38), a sign-out or a
  // sign-in elsewhere (P2-11), silence or the recovery code (P2-12), or by staff (P2-13).
  {
    action: 'session.ended',
    entityType: 'session',
    fields: {
      endReason: {
        type: 'enum',
        values: [
          'pc_rebooted',
          'signed_out',
          'signed_in_elsewhere',
          'connection_lost',
          'recovery_code_used',
          'ended_by_operator',
          'operator_restart',
          'operator_shutdown',
        ],
      },
      stationId: { type: 'uuid' },
      deviceId: { type: 'uuid' },
      signedOutOffline: { type: 'boolean' },
    },
  },
  // A sign-out made offline, reported after the server had ended the session (P2-12).
  {
    action: 'session.offline_sign_out_reported',
    entityType: 'session',
    fields: { stationId: { type: 'uuid' } },
  },
  // A PC reported that the recovery code opened it (P2-12).
  {
    action: 'station.recovery_code_used',
    entityType: 'station',
    fields: { endedSessionId: { type: 'uuid' } },
  },
  // What staff did to a seat (P2-13). A message's text is never recorded.
  {
    action: 'station.command_sent',
    entityType: 'station',
    fields: {
      commandId: { type: 'uuid' },
      command: {
        type: 'enum',
        values: ['lock', 'unlock', 'message', 'restart', 'shutdown', 'wake'],
      },
      deviceId: { type: 'uuid' },
      endedSessionId: { type: 'uuid' },
    },
  },
  {
    action: 'station.service_state_changed',
    entityType: 'station',
    fields: {
      serviceState: { type: 'enum', values: ['in_service', 'maintenance', 'out_of_order'] },
      deviceId: { type: 'uuid' },
    },
  },
  // Neither the code nor its hash: that it was set, by whom and when is the whole entry.
  { action: 'pc_settings.staff_code_set', entityType: 'pc_settings', fields: {} },
  { action: 'station.staff_unlocked', entityType: 'station', fields: {} },
  { action: 'station.staff_unlock_failed', entityType: 'station', fields: {} },
  // The branch limit of wrong codes was reached: once per window, on the PC that reached it.
  { action: 'station.staff_unlock_limit_reached', entityType: 'station', fields: {} },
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
