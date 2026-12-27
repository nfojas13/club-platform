import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiHarness, PASSWORD, type SignedIn, type TestOperator } from './api-harness.js';

/**
 * P1-37: "After an unlock, a login attack that resumes raises a new throttle audit entry and
 * warning, not one only after the window passes" (ADR 0017, rule 10).
 */

const BAND = 3;
const EVENT = 'login_throttle_user_band_tripped';

let h: ApiHarness;
let owner: SignedIn;

beforeAll(async () => {
  h = await ApiHarness.start({
    authEnv: {
      AUTH_LOGIN_USER_MAX_FAILURES: String(BAND),
      // Everything here comes from one address: keep the address band out of the way.
      AUTH_LOGIN_IP_MAX_FAILURES: '1000',
    },
  });
  await h.query("INSERT INTO organization (id, name) VALUES (uuidv7(), 'Pixel Arena')");
  const who = await h.createOperator();
  await h.query(
    `INSERT INTO operator_assignments (id, operator_id, permission_set_id)
     SELECT uuidv7(), $1, id FROM permission_sets WHERE system_key = 'owner'`,
    [who.id],
  );
  owner = await h.signIn(who);
});
afterAll(async () => {
  await h?.close();
});

/** Wrong passwords for one name. The harness clock moves, as a real one would. */
async function attack(target: TestOperator, attempts: number): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    h.clock.advance(100);
    const reply = await h.request('POST', '/auth/login', {
      body: { username: target.username, password: 'not the password at all' },
    });
    expect([401, 429]).toContain(reply.status);
  }
}

async function unlock(target: TestOperator, who = owner, key: string = randomUUID()) {
  h.clock.advance(100);
  return h.request('POST', `/operators/${target.id}/unlock-login`, {
    token: who.token,
    body: { reason: 'called the desk' },
    headers: { 'idempotency-key': key },
  });
}

/** `[audit entries, warnings]` of the username band for one operator. */
async function signals(target: TestOperator): Promise<[number, number]> {
  const rows = await h.query('SELECT 1 FROM audit_log WHERE action = $1 AND entity_id = $2', [
    `operator.${EVENT}`,
    target.id,
  ]);
  const warnings = h.capture.lines.filter((l) => l.event === EVENT && l.operatorId === target.id);
  for (const line of warnings) expect(line.level).toBe('warn');
  return [rows.length, warnings.length];
}

describe('P1-37: the username band signals again after an unlock', () => {
  it('rule-10 raises exactly one new entry and warning for each attack after an unlock', async () => {
    const target = await h.createOperator();
    await attack(target, 5);
    expect(await signals(target)).toEqual([1, 1]);
    expect((await unlock(target)).status).toBe(204);
    // Below the band again: nothing to signal yet.
    await attack(target, BAND - 1);
    expect(await signals(target)).toEqual([1, 1]);
    await attack(target, 1);
    expect(await signals(target)).toEqual([2, 2]);
    await attack(target, 2);
    expect(await signals(target)).toEqual([2, 2]);
    expect((await unlock(target)).status).toBe(204);
    await attack(target, 5);
    expect(await signals(target)).toEqual([3, 3]);
  });

  it('rule-10 an unlock of someone else, or a refused one, does not signal again', async () => {
    const [target, other] = [await h.createOperator(), await h.createOperator()];
    await attack(target, BAND);
    expect((await unlock(other)).status).toBe(204);
    const manager = await h.signedInOperator({
      assignments: [{ permissions: ['operators.view', 'operators.manage'] }],
    });
    expect((await unlock(target, manager)).status).toBe(403);
    await attack(target, 1);
    expect(await signals(target)).toEqual([1, 1]);
  });

  it('rule-11 a replayed unlock does not signal the same attack twice', async () => {
    const target = await h.createOperator();
    const key = randomUUID();
    await attack(target, BAND);
    expect((await unlock(target, owner, key)).status).toBe(204);
    await attack(target, BAND);
    expect(await signals(target)).toEqual([2, 2]);
    expect((await unlock(target, owner, key)).status).toBe(204);
    await attack(target, 1);
    expect(await signals(target)).toEqual([2, 2]);
  });

  it('rule-11 parallel guesses with no unlock signal once', async () => {
    const target = await h.createOperator();
    await attack(target, BAND - 1);
    h.clock.advance(100);
    await Promise.all(
      Array.from({ length: 5 }, () =>
        h.request('POST', '/auth/login', {
          body: { username: target.username, password: 'not the password at all' },
        }),
      ),
    );
    expect(await signals(target)).toEqual([1, 1]);
  });

  it('rule-11 parallel guesses after an unlock signal once', async () => {
    const target = await h.createOperator();
    await attack(target, BAND);
    expect((await unlock(target)).status).toBe(204);
    h.clock.advance(100);
    await Promise.all(
      Array.from({ length: 5 }, () =>
        h.request('POST', '/auth/login', {
          body: { username: target.username, password: 'not the password at all' },
        }),
      ),
    );
    await attack(target, 1);
    expect(await signals(target)).toEqual([2, 2]);
  });

  it('rule-11 a server clock stepped back after an unlock does not signal on every failure', async () => {
    const target = await h.createOperator();
    await attack(target, BAND);
    expect((await unlock(target)).status).toBe(204);
    // A time correction of one minute, backwards.
    h.clock.advance(-60_000);
    await attack(target, 5);
    const [entries, warnings] = await signals(target);
    h.clock.advance(60_000);
    expect([entries, warnings]).toEqual([2, 2]);
  });

  it('a correct password still signs in after the unlock', async () => {
    const target = await h.createOperator();
    await attack(target, 6);
    expect((await unlock(target)).status).toBe(204);
    const reply = await h.request('POST', '/auth/login', {
      body: { username: target.username, password: PASSWORD },
    });
    expect(reply.status, reply.text).toBe(200);
  });
});
