import { describe, expect, it } from 'vitest';
import { Secret } from '../../common/secret.js';
import { AccessTokenService } from './access-token.js';
import { AccessTokenIssuerAdapter, SESSION_AUDIT_ACTIONS } from './session-wiring.js';
import { AuditActionRegistry } from '../audit/index.js';

const KEY = new Secret('Zk3vQ8mT2n0Zk7LwH5aYb1cRf9sPd4eGjUo6iNtXvKzMa');
const NOW = new Date('2026-01-01T00:00:00Z');
const tokens = new AccessTokenService(KEY, 'k1', 900);
const subject = {
  sessionId: '0198a6d2-0000-7000-8000-000000000001',
  operatorId: '0198a6d2-0000-7000-8000-000000000002',
  authVersion: 4,
  app: 'manager_web' as const,
};

describe('AccessTokenIssuerAdapter', () => {
  it('signs the claims of login: sub, sid and av, with the clock of the auth module', async () => {
    const issued = await new AccessTokenIssuerAdapter(tokens, () => NOW).issue({
      ...subject,
      passwordChangeOnly: false,
    });
    expect(tokens.verify(issued.token, NOW)).toMatchObject({
      sub: subject.operatorId,
      sid: subject.sessionId,
      av: 4,
    });
    expect(tokens.verify(issued.token, NOW)?.scp).toBeUndefined();
    expect(issued.expiresAt).toEqual(new Date(NOW.getTime() + 900_000));
  });

  it('adds the password-change scope hint while the operator must change the password', async () => {
    const issued = await new AccessTokenIssuerAdapter(tokens, () => NOW).issue({
      ...subject,
      passwordChangeOnly: true,
    });
    expect(tokens.verify(issued.token, NOW)?.scp).toBe('password_change');
  });
});

describe('SESSION_AUDIT_ACTIONS', () => {
  it('are valid allow-lists that fit the audit registry next to each other, and name no secret', () => {
    const registry = new AuditActionRegistry();
    expect(() => registry.register(...SESSION_AUDIT_ACTIONS)).not.toThrow();
    for (const action of [
      'operator_session.refreshed',
      'operator_session.refresh_reuse_detected',
      'operator_session.signed_out',
      'operator_session.revoked',
      'operator_session.revoked_all',
    ]) {
      expect(registry.get(action)?.entityType).toBe('operator_session');
    }
    expect(JSON.stringify(SESSION_AUDIT_ACTIONS)).not.toMatch(/token|hash|cookie|password/i);
  });
});
