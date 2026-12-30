import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contractOperations, createWorld, planAccessCases, type World } from './access-matrix.js';
import { ApiHarness } from './api-harness.js';

/** Every operation of the contract as signed out, denied and wrong-branch (P1-32). */

/** Operations without an operator to refuse. A new entry needs a reason and a test elsewhere. */
const NOT_CHECKED: Record<string, string> = {
  getHealthLive: 'public, internal listener only; health and lifecycle tests',
  getHealthReady: 'public, internal listener only; health and lifecycle tests',
  getMetrics: 'public, internal listener only; no operator',
  getPublicStatus:
    'public: tells anyone only whether the server can serve; public-status.int.test.ts',
  loginOperator: 'public: it is how one signs in; login.int.test.ts',
  loginOperatorMobile: 'public: it is how one signs in; login.int.test.ts',
  refreshOperatorSession: 'public: the refresh cookie is its credential; auth-sessions tests',
  refreshOperatorSessionMobile: 'public: the refresh token is its credential; auth-sessions tests',
  getServerProof: 'public: a PC asks it before it sends anything; p2-06-adding.int.test.ts',
  helloDevice: 'public: the setup key is its credential; p2-06-adding.int.test.ts',
  createDeviceToken: 'public: the setup key is its credential; p2-35-tokens.int.test.ts',
};

const { cases, problems } = planAccessCases(contractOperations(), NOT_CHECKED);

let world: World;

beforeAll(async () => {
  world = await createWorld(await ApiHarness.start());
});

afterAll(async () => {
  await world?.harness.close();
});

describe('access to every operation of the contract', () => {
  it('covers each operation or lists it with a reason', () => {
    expect(problems).toEqual([]);
    expect(cases.length).toBeGreaterThan(0);
  });

  it.each(cases)('$name', async ({ run }) => {
    await run(world);
  });
});
