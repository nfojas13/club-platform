import { expect, expectTypeOf, it } from 'vitest';
import api from '@club/contracts/openapi.json' with { type: 'json' };
import { isKnownEvent, type EventEnvelope, type SessionUpdatedData } from '../src/index.js';

const event: EventEnvelope = {
  id: '0198f2a4-7c1e-7b3a-9d52-1f6a0c9e4b11',
  type: 'session.updated',
  v: 1,
  occurredAt: '2026-12-20T06:00:00Z',
  data: { sessionId: 's', stationId: 'p', startedAt: '2026-12-20T05:12:30Z', version: 7 },
};

// Vitest does not check types; `pnpm typecheck` does.
it('narrows the data by type', () => {
  expectTypeOf(event.data).toEqualTypeOf<Record<string, unknown>>();
  if (!isKnownEvent(event)) throw new Error('Should be known.');
  if (event.type === 'session.updated') {
    expectTypeOf(event.data.version).toEqualTypeOf<SessionUpdatedData['version']>();
    expect(event.data.version).toBe(7);
    // @ts-expect-error A misspelled field must not compile.
    expect(event.data.versoin).toBeUndefined();
  }
});

it.each([{ type: 'session.teleported' }, { type: 'toString' }, { v: 2 }])(
  'does not know an event with %j',
  (change) => {
    expect(isKnownEvent({ ...event, ...change })).toBe(false);
  },
);

it('exports the OpenAPI document', () => {
  expect(api.openapi).toBe('3.1.1');
});
