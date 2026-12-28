import { createHash, randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import {
  Harness,
  ORIGIN,
  accessToken,
  auditActions,
  cookieToken,
  createFamily,
  seedAssignment,
  seedOperator,
  sessionRow,
} from './sessions-harness.js';
import { Sandbox } from './sandbox.js';

/**
 * P1-15: refresh tokens and session management, on the real PostgreSQL through the real HTTP
 * routes. The signer and the audit service of P1-14 and P1-11 are replaced by stand-ins; the
 * audit stand-in writes to the real `audit_log` in the same transaction.
 */

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const CLEARED =
  '__Secure-club_refresh=; HttpOnly; Secure; SameSite=Strict; Path=/api/v1/auth; Max-Age=0';
const NEW_HASH = '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$bmV3aGFzaA';

let sandbox: Sandbox;
let su: Client;
let h: Harness;
/** Grace switched off, to test strict reuse and the lost race. */
let strict: Harness;

beforeAll(async () => {
  sandbox = await Sandbox.create();
  await sandbox.migrate(defaultMigrationsDir());
  su = await sandbox.superClient();
  h = await Harness.start(sandbox);
  strict = await Harness.start(sandbox, { graceSeconds: { manager_web: 0, manager_mobile: 0 } });
});

afterAll(async () => {
  await h?.close();
  await strict?.close();
  await su?.end();
  await sandbox?.destroy();
});

const count = async (text: string, values: unknown[] = []) =>
  Number(((await su.query(text, values)).rows[0] as { n: string }).n);
const retiredCount = (sid: string) =>
  count(`SELECT count(*) AS n FROM operator_session_retired_tokens WHERE session_id = $1`, [sid]);
const revokedReason = async (sid: string) => (await sessionRow(su, sid)).revoked_reason;
const currentHash = async (sid: string) => (await sessionRow(su, sid)).refresh_token_hash;
const revokeDirectly = (sid: string) =>
  su.query(
    `UPDATE operator_sessions SET revoked_at = now(), revoked_reason = 'signed_out' WHERE id = $1`,
    [sid],
  );
const cookieHeader = (token: string) => ({ cookie: `__Secure-club_refresh=${token}` });
/** README: families revoked for reuse whose security event was never written. */
const RECONCILE_QUERY = `SELECT s.id FROM operator_sessions s
  WHERE s.revoked_reason = 'refresh_reuse_detected'
    AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.entity_type = 'operator_session'
      AND a.entity_id = s.id AND a.action = 'operator_session.refresh_reuse_detected')`;
const web = { origin: ORIGIN, 'x-requested-with': 'club-web' };

async function fresh(app: 'manager_web' | 'manager_mobile' = 'manager_web', harness = h) {
  const operatorId = await seedOperator(su);
  if (app === 'manager_mobile') await seedAssignment(su, operatorId, ['mobile.use']);
  return createFamily(harness, operatorId, app);
}

describe('rotation (web cookie)', () => {
  it('stores only the SHA-256, rotates on each use and keeps the family id', async () => {
    const f = await fresh();
    const before = await sessionRow(su, f.sessionId);
    expect(before.refresh_token_hash).toBe(sha256(f.refreshToken));
    expect(before.refresh_token_hash).toMatch(/^[0-9a-f]{64}$/);

    const reply = await h.refreshWeb(f.refreshToken);
    expect(reply.status).toBe(200);
    const next = cookieToken(reply);
    expect(next).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(next).not.toBe(f.refreshToken);

    const after = await sessionRow(su, f.sessionId);
    expect(after.id).toBe(f.sessionId);
    expect(after.refresh_token_hash).toBe(sha256(next));
    // The database filed the old hash by itself.
    const { rows } = await su.query(
      `SELECT token_hash FROM operator_session_retired_tokens WHERE session_id = $1`,
      [f.sessionId],
    );
    expect(rows).toEqual([{ token_hash: sha256(f.refreshToken) }]);
    expect(new Date(after.last_used_at as string) >= new Date(before.last_used_at as string)).toBe(
      true,
    );
    // The access token names the same family and the operator's auth_version.
    expect(h.tokens.issued.at(-1)).toMatchObject({
      sessionId: f.sessionId,
      operatorId: f.operatorId,
      authVersion: f.authVersion,
    });
  });

  it('answers with the access token only; the refresh token is in the cookie with every flag', async () => {
    const f = await fresh();
    const reply = await h.refreshWeb(f.refreshToken);
    expect(Object.keys(reply.json ?? {}).sort()).toEqual(['accessToken', 'accessTokenExpiresAt']);
    expect(reply.text).not.toContain(cookieToken(reply));
    const cookie = reply.setCookies[0] ?? '';
    expect(cookie).toMatch(
      /^__Secure-club_refresh=[A-Za-z0-9_-]{43}; HttpOnly; Secure; SameSite=Strict; Path=\/api\/v1\/auth$/,
    );
    expect(cookie).not.toMatch(/Domain/i);
    // A session cookie (ADR 0021). The server's idle expiry is still 7 days, not longer.
    const left = await secondsLeft(f.sessionId);
    expect(left).toBeGreaterThan(7 * 86400 - 60);
    expect(left).toBeLessThanOrEqual(7 * 86400);
    expect(reply.headers.get('cache-control')).toBe('no-store');
    expect(reply.headers.get('pragma')).toBe('no-cache');
  });

  it('makes the idle expiry min(last use + 7 days, absolute expiry)', async () => {
    const operatorId = await seedOperator(su);
    const id = randomUUID();
    const token = 'N'.repeat(43);
    await su.query(
      `INSERT INTO operator_sessions (id, operator_id, app, refresh_token_hash, created_at, last_used_at, expires_at, absolute_expires_at)
       VALUES ($1, $2, 'manager_web', $3, now() - interval '28 days', now() - interval '1 day', now() + interval '1 day', now() + interval '2 days')`,
      [id, operatorId, sha256(token)],
    );
    expect((await h.refreshWeb(token)).status).toBe(200);
    const row = await sessionRow(su, id);
    expect(new Date(row.expires_at as string).getTime()).toBe(
      new Date(row.absolute_expires_at as string).getTime(),
    );
    expect(new Date(row.absolute_expires_at as string).getTime()).toBeLessThan(
      Date.now() + 2 * 86400_000 + 60_000,
    );
  });

  it('audits every refresh in the same transaction, and rolls the rotation back when the audit fails', async () => {
    const f = await fresh();
    expect((await h.refreshWeb(f.refreshToken)).status).toBe(200);
    expect(await auditActions(su, f.sessionId)).toEqual(['operator_session.refreshed']);

    const second = await fresh();
    h.audit.failNext = true;
    const failed = await h.refreshWeb(second.refreshToken);
    expect(failed.status).toBe(500);
    // Nothing was rotated and nothing was audited: the same token still works.
    expect(await currentHash(second.sessionId)).toBe(sha256(second.refreshToken));
    expect(await retiredCount(second.sessionId)).toBe(0);
    expect(await auditActions(su, second.sessionId)).toEqual([]);
    expect((await h.refreshWeb(second.refreshToken)).status).toBe(200);
  });
});

describe('mobile refresh (body)', () => {
  it('returns the new pair in the body and never sets a cookie', async () => {
    const f = await fresh('manager_mobile');
    const reply = await h.refreshMobile(f.refreshToken);
    expect(reply.status).toBe(200);
    expect(reply.setCookies).toEqual([]);
    expect(Object.keys(reply.json ?? {}).sort()).toEqual([
      'accessToken',
      'accessTokenExpiresAt',
      'refreshToken',
      'refreshTokenExpiresAt',
    ]);
    const next = reply.json?.refreshToken as string;
    expect(await currentHash(f.sessionId)).toBe(sha256(next));
    expect(new Date(reply.json?.refreshTokenExpiresAt as string).getTime()).toBeGreaterThan(
      Date.now() + 6 * 86400_000,
    );
  });

  it('validates the body at the boundary', async () => {
    expect((await h.call('POST', '/auth/mobile/refresh', { body: {} })).status).toBe(400);
    expect(
      (await h.call('POST', '/auth/mobile/refresh', { body: { refreshToken: 'short' } })).status,
    ).toBe(400);
    expect(
      (
        await h.call('POST', '/auth/mobile/refresh', {
          body: { refreshToken: 'x'.repeat(43), extra: 1 },
        })
      ).status,
    ).toBe(400);
  });

  it('keeps web and mobile families apart, and refuses without consuming the token', async () => {
    const webFamily = await fresh('manager_web');
    const onMobileRoute = await h.refreshMobile(webFamily.refreshToken);
    expect(onMobileRoute.status).toBe(401);
    expect(onMobileRoute.json?.code).toBe('refresh_token_invalid');
    const mobile = await fresh('manager_mobile');
    expect((await h.refreshWeb(mobile.refreshToken)).status).toBe(401);
    // Neither family was touched.
    expect((await h.refreshWeb(webFamily.refreshToken)).status).toBe(200);
    expect((await h.refreshMobile(mobile.refreshToken)).status).toBe(200);
  });

  it('ends a mobile session when mobile.use was removed (permission_revoked), as a plain 401', async () => {
    const operatorId = await seedOperator(su);
    const assignment = await seedAssignment(su, operatorId, ['mobile.use']);
    const f = await createFamily(h, operatorId, 'manager_mobile');
    const ok = await h.refreshMobile(f.refreshToken);
    expect(ok.status).toBe(200);
    await su.query(`DELETE FROM operator_assignments WHERE id = $1`, [assignment]);
    const denied = await h.refreshMobile(ok.json?.refreshToken as string);
    expect(denied.status).toBe(401);
    expect(denied.json?.code).toBe('refresh_token_invalid');
    expect(await revokedReason(f.sessionId)).toBe('permission_revoked');
  });
});

describe('dead tokens answer one 401 and change nothing', () => {
  const expectInvalid = (reply: {
    status: number;
    json?: Record<string, unknown> | undefined;
    setCookies: string[];
  }) => {
    expect(reply.status).toBe(401);
    expect(reply.json?.code).toBe('refresh_token_invalid');
    expect(reply.setCookies).toEqual([CLEARED]);
  };

  it('unknown token: no side effect on any family', async () => {
    const f = await fresh();
    const auditBefore = await count(`SELECT count(*) AS n FROM audit_log`);
    expectInvalid(await h.refreshWeb('Z'.repeat(43)));
    expectInvalid(await h.refreshWeb('not a token'));
    expectInvalid(await h.refreshWeb(undefined));
    expect((await sessionRow(su, f.sessionId)).revoked_at).toBeNull();
    expect(await count(`SELECT count(*) AS n FROM audit_log`)).toBe(auditBefore);
  });

  it('idle-expired and absolutely expired sessions are refused and not revoked or rotated', async () => {
    const operatorId = await seedOperator(su);
    for (const [idle, absolute] of [
      ["now() - interval '1 minute'", "now() + interval '20 days'"],
      ["now() - interval '1 day'", "now() - interval '1 day'"],
    ] as const) {
      const id = randomUUID();
      const token = randomUUID().replaceAll('-', '').padEnd(43, 'e');
      await su.query(
        `INSERT INTO operator_sessions (id, operator_id, app, refresh_token_hash, created_at, last_used_at, expires_at, absolute_expires_at)
         VALUES ($1, $2, 'manager_web', $3, now() - interval '40 days', now() - interval '8 days', ${idle}, ${absolute})`,
        [id, operatorId, sha256(token)],
      );
      expectInvalid(await h.refreshWeb(token));
      const row = await sessionRow(su, id);
      expect(row.refresh_token_hash).toBe(sha256(token));
      expect(row.revoked_at).toBeNull();
    }
  });

  it('a revoked session never refreshes again', async () => {
    const f = await fresh();
    await revokeDirectly(f.sessionId);
    expectInvalid(await h.refreshWeb(f.refreshToken));
    expect(await currentHash(f.sessionId)).toBe(sha256(f.refreshToken));
  });
});

describe('reuse detection', () => {
  it('revokes the whole family when an old token is presented, and audits it once', async () => {
    const f = await fresh('manager_web', strict);
    const t1 = cookieToken(await strict.refreshWeb(f.refreshToken));
    const t2 = cookieToken(await strict.refreshWeb(t1));

    const reuse = await strict.refreshWeb(f.refreshToken);
    expect(reuse.status).toBe(401);
    expect(reuse.json?.code).toBe('refresh_token_invalid');
    expect(reuse.setCookies[0]).toContain('Max-Age=0');
    expect(await revokedReason(f.sessionId)).toBe('refresh_reuse_detected');
    // The legitimate holder of the newest token is out as well.
    expect((await strict.refreshWeb(t2)).status).toBe(401);
    // Repeated presentation for a dead family is an ordinary 401 with no new security event.
    await strict.refreshWeb(f.refreshToken);
    await strict.refreshWeb(t1);
    const actions = await auditActions(su, f.sessionId);
    expect(actions.filter((a) => a === 'operator_session.refresh_reuse_detected')).toHaveLength(1);
    const { rows } = await su.query(
      `SELECT actor_type, actor_id, changes FROM audit_log WHERE action = 'operator_session.refresh_reuse_detected' AND entity_id = $1`,
      [f.sessionId],
    );
    expect(rows[0]).toMatchObject({
      actor_type: 'system',
      actor_id: null,
      changes: { operatorId: { new: f.operatorId } },
    });
  });

  it('is detected on the mobile route too', async () => {
    const f = await fresh('manager_mobile', strict);
    const first = (await strict.refreshMobile(f.refreshToken)).json?.refreshToken as string;
    expect((await strict.refreshMobile(f.refreshToken)).status).toBe(401);
    expect((await strict.refreshMobile(first)).status).toBe(401);
    expect(await revokedReason(f.sessionId)).toBe('refresh_reuse_detected');
  });

  it("only revokes the family that owns the token, not the operator's other sessions", async () => {
    const operatorId = await seedOperator(su);
    const a = await createFamily(strict, operatorId);
    const b = await createFamily(strict, operatorId);
    await strict.refreshWeb(a.refreshToken);
    await strict.refreshWeb(a.refreshToken);
    expect((await sessionRow(su, a.sessionId)).revoked_at).not.toBeNull();
    expect((await sessionRow(su, b.sessionId)).revoked_at).toBeNull();
  });
});

describe('grace for a lost response', () => {
  it('accepts the immediately previous token once, inside the window, with a fresh rotation', async () => {
    const f = await fresh();
    const lost = await h.refreshWeb(f.refreshToken); // the client never sees this reply
    const lostToken = cookieToken(lost);
    const retry = await h.refreshWeb(f.refreshToken);
    expect(retry.status).toBe(200);
    const recovered = cookieToken(retry);
    expect(recovered).not.toBe(lostToken);
    // The lost token was never used: it is now retired and the family continues with the new one.
    expect(await currentHash(f.sessionId)).toBe(sha256(recovered));
    expect(await retiredCount(f.sessionId)).toBe(2);
    expect((await sessionRow(su, f.sessionId)).revoked_at).toBeNull();
    expect((await h.refreshWeb(recovered)).status).toBe(200);
    expect(await auditActions(su, f.sessionId)).toEqual([
      'operator_session.refreshed',
      'operator_session.refreshed',
      'operator_session.refreshed',
    ]);
    const graced = await su.query(
      `SELECT changes FROM audit_log WHERE entity_id = $1 AND changes <> '{}'::jsonb`,
      [f.sessionId],
    );
    expect(graced.rows).toEqual([{ changes: { graceUsed: { new: true } } }]);
  });

  it('works only once per token: the second presentation is reuse and revokes the family', async () => {
    const f = await fresh();
    await h.refreshWeb(f.refreshToken);
    expect((await h.refreshWeb(f.refreshToken)).status).toBe(200); // grace
    expect((await h.refreshWeb(f.refreshToken)).status).toBe(401); // no longer the latest retired
    expect(await revokedReason(f.sessionId)).toBe('refresh_reuse_detected');
  });

  it('does not reach a token that is two rotations old', async () => {
    const f = await fresh();
    const t1 = cookieToken(await h.refreshWeb(f.refreshToken));
    await h.refreshWeb(t1);
    expect((await h.refreshWeb(f.refreshToken)).status).toBe(401);
    expect(await revokedReason(f.sessionId)).toBe('refresh_reuse_detected');
  });

  const backdate = (token: string, seconds: number) =>
    su.query(
      `UPDATE operator_session_retired_tokens SET retired_at = now() - make_interval(secs => $2) WHERE token_hash = $1`,
      [sha256(token), seconds],
    );

  it('web: ends after 5 seconds (the default) and is open just before', async () => {
    const closed = await fresh();
    await h.refreshWeb(closed.refreshToken);
    await backdate(closed.refreshToken, 6);
    expect((await h.refreshWeb(closed.refreshToken)).status).toBe(401);
    expect(await revokedReason(closed.sessionId)).toBe('refresh_reuse_detected');

    const open = await fresh();
    await h.refreshWeb(open.refreshToken);
    await backdate(open.refreshToken, 4);
    expect((await h.refreshWeb(open.refreshToken)).status).toBe(200);
  });

  it('mobile: ends after 10 seconds (the default) and is open just before', async () => {
    const closed = await fresh('manager_mobile');
    await h.refreshMobile(closed.refreshToken);
    await backdate(closed.refreshToken, 11);
    expect((await h.refreshMobile(closed.refreshToken)).status).toBe(401);
    expect(await revokedReason(closed.sessionId)).toBe('refresh_reuse_detected');

    const open = await fresh('manager_mobile');
    await h.refreshMobile(open.refreshToken);
    await backdate(open.refreshToken, 9);
    expect((await h.refreshMobile(open.refreshToken)).status).toBe(200);
  });

  it('web is stricter than mobile: 7 seconds is too late for the web and fine for mobile', async () => {
    const w = await fresh('manager_web');
    await h.refreshWeb(w.refreshToken);
    await backdate(w.refreshToken, 7);
    expect((await h.refreshWeb(w.refreshToken)).status).toBe(401);
    const m = await fresh('manager_mobile');
    await h.refreshMobile(m.refreshToken);
    await backdate(m.refreshToken, 7);
    expect((await h.refreshMobile(m.refreshToken)).status).toBe(200);
  });

  it('does not return or log the old or the new token on a grace use, and counts the uses', async () => {
    const f = await fresh();
    await h.refreshWeb(f.refreshToken);
    const before = h.capture.raw.length;
    const retry = await h.refreshWeb(f.refreshToken);
    expect(retry.status).toBe(200);
    expect(retry.text).not.toContain(f.refreshToken);
    expect(retry.text).not.toContain(cookieToken(retry));
    const lines = h.capture.raw.slice(before).join('\n');
    expect(lines).toContain('grace rule');
    expect(lines).toContain('"graceUses":1');
    expect(lines).not.toContain(f.refreshToken);
    expect(lines).not.toContain(cookieToken(retry));
  });

  it('is off when the setting is 0', async () => {
    const f = await fresh('manager_web', strict);
    await strict.refreshWeb(f.refreshToken);
    expect((await strict.refreshWeb(f.refreshToken)).status).toBe(401);
  });

  it('does not accept a retired token of a family that was revoked meanwhile', async () => {
    const f = await fresh();
    await h.refreshWeb(f.refreshToken);
    await revokeDirectly(f.sessionId);
    expect((await h.refreshWeb(f.refreshToken)).status).toBe(401);
    expect(await revokedReason(f.sessionId)).toBe('signed_out');
  });

  it('is not available across routes', async () => {
    const f = await fresh('manager_mobile');
    await h.refreshMobile(f.refreshToken);
    expect((await h.refreshWeb(f.refreshToken)).status).toBe(401);
    expect((await sessionRow(su, f.sessionId)).revoked_at).toBeNull();
  });
});

describe('concurrent refresh with the same token', () => {
  it('without grace: exactly one rotation wins, the other is reuse and ends the family', async () => {
    const f = await fresh('manager_web', strict);
    const replies = await Promise.all([
      strict.refreshWeb(f.refreshToken),
      strict.refreshWeb(f.refreshToken),
    ]);
    expect(replies.map((r) => r.status).sort()).toEqual([200, 401]);
    expect(await retiredCount(f.sessionId)).toBe(1);
    expect(await revokedReason(f.sessionId)).toBe('refresh_reuse_detected');
  });

  it('with grace: one rotation wins and the loser gets a fresh pair; the family stays live', async () => {
    const f = await fresh();
    const replies = await Promise.all([h.refreshWeb(f.refreshToken), h.refreshWeb(f.refreshToken)]);
    expect(replies.map((r) => r.status)).toEqual([200, 200]);
    const tokens = replies.map(cookieToken);
    expect(tokens[0]).not.toBe(tokens[1]);
    const row = await sessionRow(su, f.sessionId);
    expect(row.revoked_at).toBeNull();
    // Exactly one of the two tokens is current; the other was retired by the second rotation.
    expect(tokens.filter((t) => sha256(t) === row.refresh_token_hash)).toHaveLength(1);
    expect(await retiredCount(f.sessionId)).toBe(2);
  });

  it('with grace and three at once the outcome is exact: 200, 200 and 401, and the family is revoked', async () => {
    const f = await fresh();
    const replies = await Promise.all([1, 2, 3].map(() => h.refreshWeb(f.refreshToken)));
    expect(replies.map((r) => r.status).sort()).toEqual([200, 200, 401]);
    // One rotation won, one request was graced (the only grace this token has), the third is reuse.
    expect(await retiredCount(f.sessionId)).toBe(2);
    expect(await revokedReason(f.sessionId)).toBe('refresh_reuse_detected');
  });

  it('two lost responses in a row end the family: the second retry is reuse', async () => {
    const f = await fresh();
    await h.refreshWeb(f.refreshToken); // reply lost
    expect((await h.refreshWeb(f.refreshToken)).status).toBe(200); // retry, graced; reply lost again
    expect((await h.refreshWeb(f.refreshToken)).status).toBe(401); // retry again: reuse
    expect(await revokedReason(f.sessionId)).toBe('refresh_reuse_detected');
  });
});

describe('cookie flows: origin and CSRF header', () => {
  it('refuses a wrong, missing or look-alike Origin with 403 before the token is read, and consumes nothing', async () => {
    const f = await fresh();
    for (const origin of [
      'https://evil.example.com',
      `${ORIGIN}.evil.com`,
      'null',
      'http://manager.example.com',
    ]) {
      const reply = await h.refreshWeb(f.refreshToken, { origin });
      expect(reply.status).toBe(403);
      expect(reply.json?.code).toBe('csrf_check_failed');
      expect(reply.setCookies).toEqual([]);
    }
    const noOrigin = await h.call('POST', '/auth/refresh', {
      headers: { 'x-requested-with': 'club-web', ...cookieHeader(f.refreshToken) },
    });
    expect(noOrigin.status).toBe(403);
    expect(await currentHash(f.sessionId)).toBe(sha256(f.refreshToken));
    expect(await retiredCount(f.sessionId)).toBe(0);
  });

  it('refuses a missing or wrong X-Requested-With', async () => {
    const f = await fresh();
    for (const header of [undefined, 'XMLHttpRequest', 'Club-Web']) {
      const reply = await h.call('POST', '/auth/refresh', {
        headers: {
          origin: ORIGIN,
          ...cookieHeader(f.refreshToken),
          ...(header === undefined ? {} : { 'x-requested-with': header }),
        },
      });
      expect(reply.status).toBe(403);
      expect(reply.json?.code).toBe('csrf_check_failed');
    }
    expect(await retiredCount(f.sessionId)).toBe(0);
  });

  it('treats two refresh cookies as invalid', async () => {
    const f = await fresh();
    const reply = await h.refreshWeb(undefined, {
      cookie: `__Secure-club_refresh=${f.refreshToken}; __Secure-club_refresh=${f.refreshToken}`,
    });
    expect(reply.status).toBe(401);
    expect(await retiredCount(f.sessionId)).toBe(0);
  });

  it('reads the refresh token only from the cookie: a bearer header, query or body value is ignored', async () => {
    const f = await fresh();
    const reply = await h.call('POST', `/auth/refresh?refreshToken=${f.refreshToken}`, {
      headers: { ...web, authorization: `Bearer ${f.refreshToken}` },
      body: { refreshToken: f.refreshToken },
    });
    expect(reply.status).toBe(401);
  });
});

describe('logout', () => {
  it('with the access token: the next request with it fails and the refresh token is dead', async () => {
    const f = await fresh();
    expect(
      (await h.call('GET', '/auth/sessions', { headers: h.withBearer(f.access) })).status,
    ).toBe(200);
    const out = await h.call('POST', '/auth/logout', { headers: h.withBearer(f.access) });
    expect(out.status).toBe(204);
    expect(out.setCookies).toEqual([CLEARED]);
    expect(
      (await h.call('GET', '/auth/sessions', { headers: h.withBearer(f.access) })).status,
    ).toBe(401);
    expect((await h.refreshWeb(f.refreshToken)).status).toBe(401);
    expect(await revokedReason(f.sessionId)).toBe('signed_out');
    expect(await auditActions(su, f.sessionId)).toEqual(['operator_session.signed_out']);
    // Signing out twice answers 401.
    const again = await h.call('POST', '/auth/logout', {
      headers: { ...web, ...h.withBearer(f.access) },
    });
    expect(again.status).toBe(401);
    expect(again.setCookies[0]).toContain('Max-Age=0');
    // Without the Origin and header of the web app, the same 401 leaves the cookie alone.
    const bare = await h.call('POST', '/auth/logout', { headers: h.withBearer(f.access) });
    expect(bare.status).toBe(401);
    expect(bare.setCookies).toEqual([]);
  });

  it('with the cookie alone the HTTP route answers 401 and revokes nothing (the contract marks it x-any-operator)', async () => {
    const f = await fresh();
    const out = await h.call('POST', '/auth/logout', {
      headers: { ...web, ...cookieHeader(f.refreshToken) },
    });
    expect(out.status).toBe(401);
    expect(out.json?.code).toBe('unauthenticated');
    expect((await sessionRow(su, f.sessionId)).revoked_at).toBeNull();
  });

  it('the service can sign out with the cookie token alone (not routed), and a rotated one outside the grace window is reuse', async () => {
    const f = await fresh();
    expect(
      await h.service.signOutWithRefreshToken({
        refreshToken: f.refreshToken,
        app: 'manager_web',
      }),
    ).toBe(true);
    expect(await revokedReason(f.sessionId)).toBe('signed_out');
    expect(
      (await h.call('GET', '/auth/sessions', { headers: h.withBearer(f.access) })).status,
    ).toBe(401);

    const g = await fresh();
    await h.refreshWeb(g.refreshToken);
    await su.query(
      `UPDATE operator_session_retired_tokens SET retired_at = now() - interval '6 seconds' WHERE token_hash = $1`,
      [sha256(g.refreshToken)],
    );
    expect(
      await h.service.signOutWithRefreshToken({
        refreshToken: g.refreshToken,
        app: 'manager_web',
      }),
    ).toBe(false);
    expect(await revokedReason(g.sessionId)).toBe('refresh_reuse_detected');
  });

  it('refuses a bearer token and a cookie of different sessions and revokes nothing', async () => {
    const a = await fresh();
    const b = await fresh();
    const out = await h.call('POST', '/auth/logout', {
      headers: { ...h.withBearer(a.access), ...cookieHeader(b.refreshToken) },
    });
    expect(out.status).toBe(401);
    expect(out.json?.code).toBe('unauthenticated');
    expect((await sessionRow(su, a.sessionId)).revoked_at).toBeNull();
    expect((await sessionRow(su, b.sessionId)).revoked_at).toBeNull();
  });

  it('works for an operator who must change the password, and needs some credential', async () => {
    const operatorId = await seedOperator(su, { mustChangePassword: true });
    const f = await createFamily(h, operatorId);
    expect((await h.call('POST', '/auth/logout', { headers: h.withBearer(f.access) })).status).toBe(
      204,
    );
    // No credential at all: the permission guard answers 401 before the handler.
    expect((await h.call('POST', '/auth/logout', {})).status).toBe(401);
    expect((await h.call('POST', '/auth/logout', { headers: web })).status).toBe(401);
  });

  it('only a verified bearer token signs out: a bad one is 401', async () => {
    const f = await fresh();
    expect(
      (await h.call('POST', '/auth/logout', { headers: h.withBearer('garbage') })).status,
    ).toBe(401);
    expect((await sessionRow(su, f.sessionId)).revoked_at).toBeNull();
  });
});

describe('session list and remote sign-out', () => {
  it("lists only the caller's live sessions, marks the current one, and never exposes a hash", async () => {
    const operatorId = await seedOperator(su);
    const webFamily = await createFamily(h, operatorId, 'manager_web', 'Front desk');
    await seedAssignment(su, operatorId, ['mobile.use']);
    const phone = await createFamily(h, operatorId, 'manager_mobile');
    const dead = await createFamily(h, operatorId);
    await revokeDirectly(dead.sessionId);
    const stranger = await fresh();

    const list = await h.call('GET', '/auth/sessions', { headers: h.withBearer(webFamily.access) });
    expect(list.status).toBe(200);
    const items = (list.json?.items ?? []) as Record<string, unknown>[];
    expect(items.map((i) => i.id).sort()).toEqual([webFamily.sessionId, phone.sessionId].sort());
    expect(items.find((i) => i.id === webFamily.sessionId)).toMatchObject({
      current: true,
      app: 'manager_web',
      deviceLabel: 'Front desk',
    });
    expect(items.find((i) => i.id === phone.sessionId)).toMatchObject({
      current: false,
      app: 'manager_mobile',
    });
    const allowed = [
      'id',
      'app',
      'deviceLabel',
      'createdAt',
      'lastUsedAt',
      'expiresAt',
      'absoluteExpiresAt',
      'current',
    ];
    for (const item of items)
      expect(Object.keys(item).every((k) => allowed.includes(k))).toBe(true);
    for (const secret of [
      webFamily.refreshToken,
      phone.refreshToken,
      sha256(webFamily.refreshToken),
      sha256(phone.refreshToken),
      stranger.sessionId,
    ]) {
      expect(list.text).not.toContain(secret);
    }
    expect(list.text).not.toMatch(/[0-9a-f]{64}/);
    expect(list.json?.page).toEqual({});
  });

  it('pages by keyset cursor and refuses a tampered cursor', async () => {
    const operatorId = await seedOperator(su);
    const made = [];
    for (let i = 0; i < 3; i++) made.push(await createFamily(h, operatorId));
    const headers = h.withBearer((made[0] as (typeof made)[number]).access);
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      const reply = await h.call(
        'GET',
        `/auth/sessions?limit=2${cursor === undefined ? '' : `&cursor=${cursor}`}`,
        { headers },
      );
      expect(reply.status).toBe(200);
      seen.push(...(reply.json?.items as { id: string }[]).map((i) => i.id));
      cursor = (reply.json?.page as { nextCursor?: string }).nextCursor;
      if (cursor === undefined) break;
    }
    expect(seen.sort()).toEqual(made.map((m) => m.sessionId).sort());
    expect((await h.call('GET', '/auth/sessions?cursor=AAAA', { headers })).status).toBe(400);
    expect((await h.call('GET', '/auth/sessions?limit=0', { headers })).status).toBe(400);
    expect((await h.call('GET', '/auth/sessions?limit=201', { headers })).status).toBe(400);
    expect((await h.call('GET', '/auth/sessions?operatorId=x', { headers })).status).toBe(400);
  });

  it('ends another session of the caller: it fails on its next request and cannot refresh', async () => {
    const operatorId = await seedOperator(su);
    const here = await createFamily(h, operatorId);
    const other = await createFamily(h, operatorId);
    expect(
      (await h.call('GET', '/auth/sessions', { headers: h.withBearer(other.access) })).status,
    ).toBe(200);
    const out = await h.call('DELETE', `/auth/sessions/${other.sessionId}`, {
      headers: h.withBearer(here.access),
    });
    expect(out.status).toBe(204);
    expect(
      (await h.call('GET', '/auth/sessions', { headers: h.withBearer(other.access) })).status,
    ).toBe(401);
    expect((await h.refreshWeb(other.refreshToken)).status).toBe(401);
    expect(await revokedReason(other.sessionId)).toBe('revoked_by_operator');
    expect((await sessionRow(su, here.sessionId)).revoked_at).toBeNull();
    expect(await auditActions(su, other.sessionId)).toEqual(['operator_session.revoked']);
    // Already ended: 404, like an unknown id.
    const again = await h.call('DELETE', `/auth/sessions/${other.sessionId}`, {
      headers: h.withBearer(here.access),
    });
    expect(again.status).toBe(404);
  });

  it("answers 404 for another operator's session and touches nothing", async () => {
    const mine = await fresh();
    const theirs = await fresh();
    const reply = await h.call('DELETE', `/auth/sessions/${theirs.sessionId}`, {
      headers: h.withBearer(mine.access),
    });
    expect(reply.status).toBe(404);
    const unknown = await h.call('DELETE', `/auth/sessions/${randomUUID()}`, {
      headers: h.withBearer(mine.access),
    });
    expect(unknown.status).toBe(404);
    expect(unknown.json).toEqual(reply.json);
    expect((await sessionRow(su, theirs.sessionId)).revoked_at).toBeNull();
    expect((await h.refreshWeb(theirs.refreshToken)).status).toBe(200);
    expect(
      (await h.call('DELETE', '/auth/sessions/not-a-uuid', { headers: h.withBearer(mine.access) }))
        .status,
    ).toBe(400);
  });

  it('is denied without a valid access token', async () => {
    const f = await fresh();
    expect((await h.call('GET', '/auth/sessions')).status).toBe(401);
    expect((await h.call('DELETE', `/auth/sessions/${f.sessionId}`)).status).toBe(401);
    expect(
      (
        await h.call('GET', '/auth/sessions', {
          headers: { authorization: `Bearer ${f.refreshToken}` },
        })
      ).status,
    ).toBe(401);
    expect(
      (await h.call('GET', '/auth/sessions', { headers: { authorization: `Basic ${f.access}` } }))
        .status,
    ).toBe(401);
    // A token for a session id that does not exist, or for another operator's session.
    const unknownSession = accessToken(randomUUID(), f.operatorId, 1);
    expect(
      (await h.call('GET', '/auth/sessions', { headers: h.withBearer(unknownSession) })).status,
    ).toBe(401);
    const other = await fresh();
    const crossed = accessToken(f.sessionId, other.operatorId, 1);
    expect((await h.call('GET', '/auth/sessions', { headers: h.withBearer(crossed) })).status).toBe(
      401,
    );
  });

  it('refuses an operator who must change the password (403), as the contract says', async () => {
    const operatorId = await seedOperator(su, { mustChangePassword: true });
    const f = await createFamily(h, operatorId);
    const reply = await h.call('GET', '/auth/sessions', { headers: h.withBearer(f.access) });
    expect(reply.status).toBe(403);
    expect(reply.json?.code).toBe('password_change_required');
  });
});

describe('changes that take effect on the next request', () => {
  it('password change from the own session keeps it, ends the others, and needs a new access token', async () => {
    const operatorId = await seedOperator(su);
    const mine = await createFamily(h, operatorId);
    const other = await createFamily(h, operatorId);
    const stranger = await fresh();

    const result = await h.database.withTransaction({ isolation: 'read committed' }, (tx) =>
      h.service.changeOwnPassword(tx, {
        operatorId,
        sessionId: mine.sessionId,
        passwordHash: NEW_HASH,
        clearMustChange: true,
      }),
    );
    expect(result?.authVersion).toBe(mine.authVersion + 1);
    expect((await sessionRow(su, mine.sessionId)).revoked_at).toBeNull();
    expect(await revokedReason(other.sessionId)).toBe('password_changed');
    expect((await sessionRow(su, stranger.sessionId)).revoked_at).toBeNull();

    // The old access token of the own session fails on the next request (auth_version rose) ...
    expect(
      (await h.call('GET', '/auth/sessions', { headers: h.withBearer(mine.access) })).status,
    ).toBe(401);
    // ... the refresh token still works and the new access token carries the new version ...
    const refreshed = await h.refreshWeb(mine.refreshToken);
    expect(refreshed.status).toBe(200);
    expect(h.tokens.issued.at(-1)?.authVersion).toBe(mine.authVersion + 1);
    const renewed = h.withBearer(refreshed.json?.accessToken as string);
    expect((await h.call('GET', '/auth/sessions', { headers: renewed })).status).toBe(200);
    // ... and the other session is dead for both tokens.
    expect(
      (await h.call('GET', '/auth/sessions', { headers: h.withBearer(other.access) })).status,
    ).toBe(401);
    expect((await h.refreshWeb(other.refreshToken)).status).toBe(401);
  });

  it("refuses to change the password for a session that is not the operator's live session", async () => {
    const operatorId = await seedOperator(su);
    const stranger = await fresh();
    const result = await h.database.withTransaction({ isolation: 'read committed' }, (tx) =>
      h.service.changeOwnPassword(tx, {
        operatorId,
        sessionId: stranger.sessionId,
        passwordHash: NEW_HASH,
        clearMustChange: true,
      }),
    );
    expect(result).toBeUndefined();
    const { rows } = await su.query(`SELECT password_hash FROM operators WHERE id = $1`, [
      operatorId,
    ]);
    expect((rows[0] as { password_hash: string }).password_hash).not.toBe(NEW_HASH);
  });

  it("an administrator's reset (no kept session) ends every session", async () => {
    const operatorId = await seedOperator(su);
    const a = await createFamily(h, operatorId);
    const b = await createFamily(h, operatorId);
    await su.query(
      `UPDATE operators SET password_hash = '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$cmVzZXRoYXNo', must_change_password = true, version = version + 1 WHERE id = $1`,
      [operatorId],
    );
    for (const f of [a, b]) {
      expect(await revokedReason(f.sessionId)).toBe('password_reset');
      expect(
        (await h.call('GET', '/auth/sessions', { headers: h.withBearer(f.access) })).status,
      ).toBe(401);
      expect((await h.refreshWeb(f.refreshToken)).status).toBe(401);
    }
  });

  it('disabling ends every session, and nothing refreshes or authenticates afterwards', async () => {
    const operatorId = await seedOperator(su);
    await seedAssignment(su, operatorId, ['mobile.use']);
    const webFamily = await createFamily(h, operatorId);
    const phone = await createFamily(h, operatorId, 'manager_mobile');
    await su.query(
      `UPDATE operators SET status = 'disabled', version = version + 1 WHERE id = $1`,
      [operatorId],
    );
    for (const f of [webFamily, phone]) {
      expect(await revokedReason(f.sessionId)).toBe('disabled');
      expect(
        (await h.call('GET', '/auth/sessions', { headers: h.withBearer(f.access) })).status,
      ).toBe(401);
    }
    expect((await h.refreshWeb(webFamily.refreshToken)).status).toBe(401);
    expect((await h.refreshMobile(phone.refreshToken)).status).toBe(401);
    // Re-enabling does not bring a session back.
    await su.query(
      `UPDATE operators SET status = 'active', must_change_password = true, version = version + 1 WHERE id = $1`,
      [operatorId],
    );
    expect((await h.refreshWeb(webFamily.refreshToken)).status).toBe(401);
  });

  it('a refresh and the per-request check look at the operator status themselves', async () => {
    const f = await fresh();
    // Simulate a revoke trigger that did not run: the operator is disabled but the session is live.
    await su.query(`ALTER TABLE operators DISABLE TRIGGER operators_revoke_sessions`);
    try {
      await su.query(`UPDATE operators SET status = 'disabled' WHERE id = $1`, [f.operatorId]);
    } finally {
      await su.query(`ALTER TABLE operators ENABLE ALWAYS TRIGGER operators_revoke_sessions`);
    }
    expect((await sessionRow(su, f.sessionId)).revoked_at).toBeNull();
    expect((await h.refreshWeb(f.refreshToken)).status).toBe(401);
    expect(
      (await h.call('GET', '/auth/sessions', { headers: h.withBearer(f.access) })).status,
    ).toBe(401);
  });

  it('an access token with a stale auth_version is refused, a newer one too', async () => {
    const f = await fresh();
    await su.query(
      `UPDATE operators SET must_change_password = true, version = version + 1 WHERE id = $1`,
      [f.operatorId],
    );
    const { rows } = await su.query(`SELECT auth_version FROM operators WHERE id = $1`, [
      f.operatorId,
    ]);
    const version = (rows[0] as { auth_version: number }).auth_version;
    expect(version).toBeGreaterThan(f.authVersion);
    expect(
      (await h.call('GET', '/auth/sessions', { headers: h.withBearer(f.access) })).status,
    ).toBe(401);
    const ahead = accessToken(f.sessionId, f.operatorId, version + 1);
    expect((await h.call('GET', '/auth/sessions', { headers: h.withBearer(ahead) })).status).toBe(
      401,
    );
    // The right version passes the session check; the operator must change the password (403, not 401).
    const current = accessToken(f.sessionId, f.operatorId, version);
    expect((await h.call('GET', '/auth/sessions', { headers: h.withBearer(current) })).status).toBe(
      403,
    );
  });

  it("revokeAllOfOperator ends one app's sessions only", async () => {
    const operatorId = await seedOperator(su);
    await seedAssignment(su, operatorId, ['mobile.use']);
    const webFamily = await createFamily(h, operatorId);
    const phone = await createFamily(h, operatorId, 'manager_mobile');
    const ids = await h.database.withTransaction({ isolation: 'read committed' }, (tx) =>
      h.service.revokeAllOfOperator(tx, {
        operatorId,
        reason: 'permission_revoked',
        app: 'manager_mobile',
      }),
    );
    expect(ids).toEqual([phone.sessionId]);
    expect((await sessionRow(su, webFamily.sessionId)).revoked_at).toBeNull();
    expect(await revokedReason(phone.sessionId)).toBe('permission_revoked');
  });
});

describe('no token or hash leaves through logs, audit rows or responses', () => {
  it('keeps the secrets of a whole lifecycle out of everything that is written', async () => {
    const f = await fresh();
    const seen = [f.refreshToken, sha256(f.refreshToken)];
    const r1 = await h.refreshWeb(f.refreshToken);
    const t1 = cookieToken(r1);
    seen.push(t1, sha256(t1));
    await h.refreshWeb(f.refreshToken); // grace
    await h.refreshWeb('Q'.repeat(43)); // unknown
    await h.refreshWeb(f.refreshToken); // reuse
    await h.call('GET', '/auth/sessions', { headers: h.withBearer(f.access) });
    await h.call('POST', '/auth/logout', { headers: h.withBearer(f.access) });
    const logs = h.capture.text;
    const { rows } = await su.query(`SELECT * FROM audit_log WHERE entity_id = $1`, [f.sessionId]);
    const audit = JSON.stringify(rows);
    for (const secret of [...seen, f.access, 'Q'.repeat(43)]) {
      expect(logs, 'logs').not.toContain(secret);
      expect(audit, 'audit_log').not.toContain(secret);
    }
    expect(logs).not.toMatch(/__Secure-club_refresh=[A-Za-z0-9_-]{20}/);
  });
});

describe('every request is checked against the database by the permission guard (no cache)', () => {
  it('a revoked session is refused on the very next request', async () => {
    const f = await fresh();
    const list = () => h.call('GET', '/auth/sessions', { headers: h.withBearer(f.access) });
    expect((await list()).status).toBe(200);
    await revokeDirectly(f.sessionId);
    expect((await list()).status).toBe(401);
  });

  it('a stale auth_version, a disabled operator and a forged identity are refused', async () => {
    const f = await fresh();
    const stale = accessToken(f.sessionId, f.operatorId, f.authVersion + 1);
    expect((await h.call('GET', '/auth/sessions', { headers: h.withBearer(stale) })).status).toBe(
      401,
    );
    const other = await fresh();
    const mixed = accessToken(f.sessionId, other.operatorId, f.authVersion);
    expect((await h.call('GET', '/auth/sessions', { headers: h.withBearer(mixed) })).status).toBe(
      401,
    );
  });
});

describe('application role limits', () => {
  it('cannot insert retired tokens or un-revoke a session (the database refuses)', async () => {
    const f = await fresh();
    const app = new Client({ connectionString: sandbox.appUrl() });
    await app.connect();
    try {
      await expect(
        app.query(
          `INSERT INTO operator_session_retired_tokens (token_hash, session_id) VALUES ($1, $2)`,
          [sha256('x'), f.sessionId],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await app.query(
        `UPDATE operator_sessions SET revoked_at = now(), revoked_reason = 'x' WHERE id = $1`,
        [f.sessionId],
      );
      await expect(
        app.query(
          `UPDATE operator_sessions SET revoked_at = NULL, revoked_reason = NULL WHERE id = $1`,
          [f.sessionId],
        ),
      ).rejects.toMatchObject({ code: 'CG004' });
    } finally {
      await app.end();
    }
  });
});

// -------------------------------------------------------------------------------------------
// Review round

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const webApp = 'manager_web' as const;

describe("order of retired tokens (the winner's next refresh is never mistaken for reuse)", () => {
  it("a request whose transaction began before the winner's, but acts after it, does not invert the order", async () => {
    const f = await fresh();
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const slow = h.gatedService(gate);
    // BEGIN has run (its start time is fixed) but the work waits.
    const loser = slow.refresh({ refreshToken: f.refreshToken, app: webApp });
    await sleep(300);
    const winner = await h.service.refresh({ refreshToken: f.refreshToken, app: webApp });
    expect(winner.kind).toBe('rotated');
    open();
    const graced = await loser;
    expect(graced.kind).toBe('rotated');
    if (winner.kind !== 'rotated' || graced.kind !== 'rotated') return;
    // The stamps follow the real order of the rotations: the winner's token was retired last.
    const { rows } = await su.query(
      `SELECT token_hash, retired_at FROM operator_session_retired_tokens WHERE session_id = $1 ORDER BY retired_at`,
      [f.sessionId],
    );
    expect((rows as { token_hash: string }[]).map((r) => r.token_hash)).toEqual([
      sha256(f.refreshToken),
      sha256(winner.refreshToken),
    ]);
    // The winner uses its token afterwards, inside the window: accepted, family stays live.
    const next = await h.service.refresh({ refreshToken: winner.refreshToken, app: webApp });
    expect(next.kind).toBe('rotated');
    expect((await sessionRow(su, f.sessionId)).revoked_at).toBeNull();
  });

  it('two tabs: whichever response the browser applies last, the next refresh works', async () => {
    for (const keep of ['newest', 'oldest'] as const) {
      const f = await fresh();
      const replies = await Promise.all([
        h.refreshWeb(f.refreshToken),
        h.refreshWeb(f.refreshToken),
      ]);
      expect(replies.map((r) => r.status)).toEqual([200, 200]);
      const tokens = replies.map(cookieToken);
      const current = await currentHash(f.sessionId);
      const newest = tokens.find((t) => sha256(t) === current) as string;
      const oldest = tokens.find((t) => t !== newest) as string;
      const kept = keep === 'newest' ? newest : oldest;
      // Applied last by the browser, then used right away (inside the window).
      expect((await h.refreshWeb(kept)).status).toBe(200);
      expect((await sessionRow(su, f.sessionId)).revoked_at).toBeNull();
    }
  });
});

describe('failures inside the rotation roll it back', () => {
  it('an access-token signer failure leaves the old token working', async () => {
    const f = await fresh();
    h.tokens.failNext = true;
    expect((await h.refreshWeb(f.refreshToken)).status).toBe(500);
    expect(await currentHash(f.sessionId)).toBe(sha256(f.refreshToken));
    expect(await retiredCount(f.sessionId)).toBe(0);
    expect(await auditActions(su, f.sessionId)).toEqual([]);
    expect((await h.refreshWeb(f.refreshToken)).status).toBe(200);
  });

  it('the same for a grace rotation', async () => {
    const f = await fresh();
    const first = cookieToken(await h.refreshWeb(f.refreshToken));
    h.tokens.failNext = true;
    expect((await h.refreshWeb(f.refreshToken)).status).toBe(500);
    expect(await currentHash(f.sessionId)).toBe(sha256(first));
    expect(await retiredCount(f.sessionId)).toBe(1);
    expect((await h.refreshWeb(f.refreshToken)).status).toBe(200);
  });

  it('a failing audit cannot undo a reuse revoke: the family stays revoked and the answer is 401', async () => {
    const f = await fresh('manager_web', strict);
    await strict.refreshWeb(f.refreshToken);
    strict.audit.failAlways = true;
    try {
      const reuse = await strict.refreshWeb(f.refreshToken);
      expect(reuse.status).toBe(401);
      expect(reuse.json?.code).toBe('refresh_token_invalid');
    } finally {
      strict.audit.failAlways = false;
    }
    expect(await revokedReason(f.sessionId)).toBe('refresh_reuse_detected');
    // The event was lost to the failing audit, but not silently: it is in the log with the family.
    expect(strict.capture.text).toContain('security event could not be audited');
  });

  it('a failed reuse audit is logged with the family id, and the reconcile query finds the family', async () => {
    const f = await fresh('manager_web', strict);
    await strict.refreshWeb(f.refreshToken);
    strict.audit.failNext = true;
    expect((await strict.refreshWeb(f.refreshToken)).status).toBe(401);
    expect(await revokedReason(f.sessionId)).toBe('refresh_reuse_detected');
    const logged = strict.capture.lines.find(
      (l) => l.msg === 'security event could not be audited' && l.family === f.sessionId,
    );
    expect(logged).toMatchObject({ level: 'error' });
    // The reconcile query of the README: revoked by reuse, no audit row.
    const { rows } = await su.query(RECONCILE_QUERY);
    expect((rows as { id: string }[]).map((r) => r.id)).toContain(f.sessionId);
    // A family whose audit worked is not in it.
    const ok = await fresh('manager_web', strict);
    await strict.refreshWeb(ok.refreshToken);
    await strict.refreshWeb(ok.refreshToken);
    const again = await su.query(RECONCILE_QUERY);
    expect((again.rows as { id: string }[]).map((r) => r.id)).not.toContain(ok.sessionId);
  });
});

describe('minimum interval between rotations of one family', () => {
  it('answers 429 with Retry-After, keeps the token, and exempts the lost-response retry', async () => {
    const rate = await Harness.start(sandbox, { minRotationSeconds: 2 });
    try {
      const operatorId = await seedOperator(su);
      const f = await createFamily(rate, operatorId);
      const tooSoon = await rate.refreshWeb(f.refreshToken);
      expect(tooSoon.status).toBe(429);
      expect(tooSoon.json?.code).toBe('rate_limited');
      expect(Number(tooSoon.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect(Number(tooSoon.headers.get('retry-after'))).toBeLessThanOrEqual(2);
      // The token is not consumed and the cookie is not cleared (it still works).
      expect(tooSoon.setCookies).toEqual([]);
      expect(await currentHash(f.sessionId)).toBe(sha256(f.refreshToken));
      expect(await retiredCount(f.sessionId)).toBe(0);

      await sleep(2100);
      const ok = await rate.refreshWeb(f.refreshToken);
      expect(ok.status).toBe(200);
      // A normal second rotation right away is refused ...
      const again = await rate.refreshWeb(cookieToken(ok));
      expect(again.status).toBe(429);
      // ... but the retry of a lost response (grace) is not.
      expect((await rate.refreshWeb(f.refreshToken)).status).toBe(200);
    } finally {
      await rate.close();
    }
  });

  it('applies to the mobile route as well', async () => {
    const rate = await Harness.start(sandbox, { minRotationSeconds: 2 });
    try {
      const operatorId = await seedOperator(su);
      await seedAssignment(su, operatorId, ['mobile.use']);
      const f = await createFamily(rate, operatorId, 'manager_mobile');
      const reply = await rate.refreshMobile(f.refreshToken);
      expect(reply.status).toBe(429);
      expect(reply.headers.get('retry-after')).toMatch(/^[12]$/);
      expect(await currentHash(f.sessionId)).toBe(sha256(f.refreshToken));
    } finally {
      await rate.close();
    }
  });

  it('does not hide a dead token behind a 429', async () => {
    const rate = await Harness.start(sandbox, { minRotationSeconds: 2 });
    try {
      const operatorId = await seedOperator(su);
      const f = await createFamily(rate, operatorId);
      await revokeDirectly(f.sessionId);
      expect((await rate.refreshWeb(f.refreshToken)).status).toBe(401);
    } finally {
      await rate.close();
    }
  });
});

/** Whole seconds until the stored expiry, by the database clock. */
async function secondsLeft(sessionId: string): Promise<number> {
  const { rows } = await su.query(
    `SELECT floor(extract(epoch FROM (expires_at - now())))::int AS left FROM operator_sessions WHERE id = $1`,
    [sessionId],
  );
  return (rows[0] as { left: number }).left;
}

describe('cookie details', () => {
  it('has no Max-Age and no Expires, so closing the browser drops it', async () => {
    const f = await fresh();
    const reply = await h.refreshWeb(f.refreshToken);
    expect(reply.setCookies[0]).not.toMatch(/Max-Age|Expires/i);
  });

  it('logout with a valid bearer token and a duplicated refresh cookie signs the bearer session out and clears the cookie', async () => {
    const f = await fresh();
    const out = await h.call('POST', '/auth/logout', {
      headers: {
        ...h.withBearer(f.access),
        cookie: `__Secure-club_refresh=${f.refreshToken}; __Secure-club_refresh=${f.refreshToken}`,
      },
    });
    expect(out.status).toBe(204);
    expect(out.setCookies).toEqual([CLEARED]);
    expect(await revokedReason(f.sessionId)).toBe('signed_out');
  });
});

describe('own password change against a concurrent disable', () => {
  it('a disable that commits first wins: no password is changed and every session ends', async () => {
    const operatorId = await seedOperator(su);
    const mine = await createFamily(h, operatorId);
    const other = await createFamily(h, operatorId);
    const disabler = new Client({ connectionString: sandbox.appUrl() });
    await disabler.connect();
    try {
      await disabler.query('BEGIN');
      await disabler.query(`SELECT id FROM operators WHERE id = $1 FOR UPDATE`, [operatorId]);
      await disabler.query(
        `UPDATE operators SET status = 'disabled', version = version + 1 WHERE id = $1`,
        [operatorId],
      );
      const change = h.database.withTransaction({ isolation: 'read committed' }, (tx) =>
        h.service.changeOwnPassword(tx, {
          operatorId,
          sessionId: mine.sessionId,
          passwordHash: NEW_HASH,
          clearMustChange: true,
        }),
      );
      await sleep(300);
      await disabler.query('COMMIT');
      expect(await change).toBeUndefined();
    } finally {
      await disabler.end();
    }
    const { rows } = await su.query(`SELECT password_hash FROM operators WHERE id = $1`, [
      operatorId,
    ]);
    expect((rows[0] as { password_hash: string }).password_hash).not.toBe(NEW_HASH);
    expect(await revokedReason(mine.sessionId)).toBe('disabled');
    expect(await revokedReason(other.sessionId)).toBe('disabled');
  });
});

// -------------------------------------------------------------------------------------------
// Second review round

describe('a revoke made by the sessions module is effective on the next request', () => {
  it('permission_revoked on a mobile refresh', async () => {
    const operatorId = await seedOperator(su);
    const assignment = await seedAssignment(su, operatorId, ['mobile.use']);
    const f = await createFamily(h, operatorId, 'manager_mobile');
    const list = () => h.call('GET', '/auth/sessions', { headers: h.withBearer(f.access) });
    expect((await list()).status).toBe(200);
    await su.query(`DELETE FROM operator_assignments WHERE id = $1`, [assignment]);
    expect((await h.refreshMobile(f.refreshToken)).status).toBe(401);
    expect(await revokedReason(f.sessionId)).toBe('permission_revoked');
    expect((await list()).status).toBe(401);
  });

  it('a reuse revoke', async () => {
    const strict = await Harness.start(sandbox, {
      graceSeconds: { manager_web: 0, manager_mobile: 0 },
    });
    try {
      const operatorId = await seedOperator(su);
      const f = await createFamily(strict, operatorId);
      const list = () =>
        strict.call('GET', '/auth/sessions', { headers: strict.withBearer(f.access) });
      await strict.refreshWeb(f.refreshToken);
      expect((await list()).status).toBe(200);
      expect((await strict.refreshWeb(f.refreshToken)).status).toBe(401);
      expect((await list()).status).toBe(401);
    } finally {
      await strict.close();
    }
  });

  it('a forced password change by another module: only the routes the contract allows stay open', async () => {
    const operatorId = await seedOperator(su);
    const f = await createFamily(h, operatorId);
    await su.query(
      `UPDATE operators SET must_change_password = true, version = version + 1 WHERE id = $1`,
      [operatorId],
    );
    // auth_version rose with the change, so the old token is stale; a refresh issues a current one.
    const refreshed = await h.refreshWeb(f.refreshToken);
    const bearer = h.withBearer(refreshed.json?.accessToken as string);
    const denied = await h.call('GET', '/auth/sessions', { headers: bearer });
    expect(denied.status).toBe(403);
    expect(denied.json?.code).toBe('password_change_required');
    expect((await h.call('POST', '/auth/logout', { headers: bearer })).status).toBe(204);
  });
});

describe('sign-out with a retired cookie token (service level, not routed)', () => {
  const signOutWith = (token: string) =>
    h.service.signOutWithRefreshToken({ refreshToken: token, app: 'manager_web' });

  it('inside the grace window signs out normally, with no reuse event', async () => {
    const f = await fresh();
    await h.refreshWeb(f.refreshToken); // the reply was lost: the cookie is still the old token
    expect(await signOutWith(f.refreshToken)).toBe(true);
    expect(await revokedReason(f.sessionId)).toBe('signed_out');
    const actions = await auditActions(su, f.sessionId);
    expect(actions).toContain('operator_session.signed_out');
    expect(actions).not.toContain('operator_session.refresh_reuse_detected');
  });

  it('outside the window is reuse', async () => {
    const f = await fresh();
    await h.refreshWeb(f.refreshToken);
    await su.query(
      `UPDATE operator_session_retired_tokens SET retired_at = now() - interval '6 seconds' WHERE token_hash = $1`,
      [sha256(f.refreshToken)],
    );
    expect(await signOutWith(f.refreshToken)).toBe(false);
    expect(await revokedReason(f.sessionId)).toBe('refresh_reuse_detected');
    expect(await auditActions(su, f.sessionId)).toContain(
      'operator_session.refresh_reuse_detected',
    );
  });
});

describe('grace is once per token, not once per family', () => {
  it('a thief and the owner can leapfrog inside the window, and the alert fires at the third grace', async () => {
    const f = await fresh();
    const t1 = cookieToken(await h.refreshWeb(f.refreshToken)); // owner rotates; the thief copied t0
    const t2 = cookieToken(await h.refreshWeb(f.refreshToken)); // thief: grace on t0
    const t3 = cookieToken(await h.refreshWeb(t1)); // owner: grace on t1, the latest retired token
    const before = h.capture.raw.length;
    const t4 = await h.refreshWeb(t2); // thief again: grace on t2
    expect(t3).not.toBe(t4.setCookies[0]);
    expect(t4.status).toBe(200);
    expect((await sessionRow(su, f.sessionId)).revoked_at).toBeNull();
    const after = h.capture.lines.slice(before);
    expect(after.some((l) => l.event === 'grace_rate_alert' && l.graceUses === 3)).toBe(true);
    // Stopping the alternation outside the window ends it: the older token is reuse.
    await su.query(
      `UPDATE operator_session_retired_tokens SET retired_at = now() - interval '6 seconds' WHERE token_hash = $1`,
      [sha256(t3)],
    );
    expect((await h.refreshWeb(t3)).status).toBe(401);
  });
});

describe('what the tests pin about time', () => {
  it('the expiry is the database time left: an absolute expiry one hour away gives about 3600, not 7 days', async () => {
    const operatorId = await seedOperator(su);
    const id = randomUUID();
    const token = 'M'.repeat(43);
    await su.query(
      `INSERT INTO operator_sessions (id, operator_id, app, refresh_token_hash, created_at, last_used_at, expires_at, absolute_expires_at)
       VALUES ($1, $2, 'manager_web', $3, now() - interval '10 days', now() - interval '1 day', now() + interval '30 minutes', now() + interval '1 hour')`,
      [id, operatorId, sha256(token)],
    );
    expect((await h.refreshWeb(token)).status).toBe(200);
    const left = await secondsLeft(id);
    expect(left).toBeGreaterThanOrEqual(3595);
    expect(left).toBeLessThanOrEqual(3600);
  });

  it('retired_at is the START of the rotating transaction (the ordering assumption of refresh)', async () => {
    const f = await fresh();
    await su.query('BEGIN');
    try {
      await su.query(`SELECT pg_sleep(0.3)`);
      await su.query(`UPDATE operator_sessions SET refresh_token_hash = $2 WHERE id = $1`, [
        f.sessionId,
        sha256('another token'),
      ]);
      const { rows } = await su.query(
        `SELECT retired_at = transaction_timestamp() AS at_start, retired_at < clock_timestamp() - interval '0.2 seconds' AS well_before
         FROM operator_session_retired_tokens WHERE session_id = $1`,
        [f.sessionId],
      );
      expect(rows[0]).toEqual({ at_start: true, well_before: true });
    } finally {
      await su.query('ROLLBACK');
    }
  });
});

describe('the second step of a refresh under interference (gated)', () => {
  it('a family revoked between the steps answers 401 and writes no new event', async () => {
    const f = await fresh();
    await h.service.refresh({ refreshToken: f.refreshToken, app: webApp });
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const pending = h.gatedService(gate, 2).refresh({ refreshToken: f.refreshToken, app: webApp });
    await sleep(300);
    await revokeDirectly(f.sessionId);
    const eventsBefore = await auditActions(su, f.sessionId);
    open();
    expect(await pending).toEqual({ kind: 'invalid', reuse: false });
    expect(await auditActions(su, f.sessionId)).toEqual(eventsBefore);
    expect(await revokedReason(f.sessionId)).toBe('signed_out');
  });

  it('a normal rotation between the steps makes the presented token reuse: the family is revoked', async () => {
    const f = await fresh();
    const winner = await h.service.refresh({ refreshToken: f.refreshToken, app: webApp });
    if (winner.kind !== 'rotated') throw new Error('expected a rotation');
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const pending = h.gatedService(gate, 2).refresh({ refreshToken: f.refreshToken, app: webApp });
    await sleep(300);
    const next = await h.service.refresh({ refreshToken: winner.refreshToken, app: webApp });
    expect(next.kind).toBe('rotated');
    open();
    expect(await pending).toEqual({ kind: 'invalid', reuse: true });
    expect(await revokedReason(f.sessionId)).toBe('refresh_reuse_detected');
    const events = (await auditActions(su, f.sessionId)).filter(
      (a) => a === 'operator_session.refresh_reuse_detected',
    );
    expect(events).toHaveLength(1);
  });
});

describe('changeOwnPassword takes the operator lock before it looks at the session', () => {
  it('a session revoked while the change waits for the lock is not kept, and nothing changes', async () => {
    const operatorId = await seedOperator(su);
    const mine = await createFamily(h, operatorId);
    const holder = new Client({ connectionString: sandbox.appUrl() });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT id FROM operators WHERE id = $1 FOR UPDATE`, [operatorId]);
      const change = h.database.withTransaction({ isolation: 'read committed' }, (tx) =>
        h.service.changeOwnPassword(tx, {
          operatorId,
          sessionId: mine.sessionId,
          passwordHash: NEW_HASH,
          clearMustChange: true,
        }),
      );
      await sleep(300);
      await revokeDirectly(mine.sessionId); // commits while the change waits
      await holder.query('COMMIT');
      // Without the lock first, the session check would have run before the revoke and the
      // password would have been changed for a session that no longer exists.
      expect(await change).toBeUndefined();
    } finally {
      await holder.end();
    }
    const { rows } = await su.query(`SELECT password_hash FROM operators WHERE id = $1`, [
      operatorId,
    ]);
    expect((rows[0] as { password_hash: string }).password_hash).not.toBe(NEW_HASH);
  });
});

describe('a login at the session cap while the oldest session signs out', () => {
  it('succeeds: the session that was signed out meanwhile is skipped, not revoked twice (no CG004)', async () => {
    const operatorId = await seedOperator(su);
    const oldest = await createFamily(h, operatorId);
    const newer = await createFamily(h, operatorId);
    const signer = new Client({ connectionString: sandbox.appUrl() });
    await signer.connect();
    try {
      // The sign-out has changed the oldest row but not committed yet.
      await signer.query('BEGIN');
      await signer.query(
        `UPDATE operator_sessions SET revoked_at = now(), revoked_reason = 'signed_out' WHERE id = $1`,
        [oldest.sessionId],
      );
      // The login at the cap (2 live, cap 2) wants to end the oldest one and waits for its row.
      let settled = false;
      const login = h.database
        .withTransaction({ isolation: 'read committed' }, (tx) =>
          h.service.createFamily(tx, { operatorId, app: 'manager_web', maxLiveSessions: 2 }),
        )
        .finally(() => {
          settled = true;
        });
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(settled, 'the login waits for the row lock').toBe(false);
      await signer.query('COMMIT');
      const created = await login;
      expect(created.sessionId).toMatch(/^[0-9a-f-]{36}$/);
      expect(await revokedReason(oldest.sessionId)).toBe('signed_out');
      expect((await sessionRow(su, newer.sessionId)).revoked_at).toBeNull();
      expect((await sessionRow(su, created.sessionId)).revoked_at).toBeNull();
    } finally {
      await signer.end();
    }
  });
});
