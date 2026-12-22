import { describe, expect, it } from 'vitest';
import type { Transaction } from '../db/index.js';
import type { OutboxRepository, StoredOutboxEvent } from '../db/outbox/index.js';
import { OutboxEventError, OutboxPublisher } from './publisher.js';

const AGGREGATE = '0194f5a0-0000-7000-8000-000000000001';
const tx = {} as Transaction;

function harness(consumers: readonly string[] = ['a', 'b']) {
  const stored: { event: StoredOutboxEvent; consumers: readonly string[] }[] = [];
  const repository = {
    insertEvent: (_tx: Transaction, event: StoredOutboxEvent, to: readonly string[]) => {
      stored.push({ event, consumers: to });
      return Promise.resolve();
    },
  } as unknown as OutboxRepository;
  const at = new Date('2026-12-22T08:00:00Z');
  return { stored, publisher: new OutboxPublisher(repository, consumers, () => at), at };
}

const valid = {
  type: 'payment.confirmed',
  aggregateType: 'payment_intent',
  aggregateId: AGGREGATE,
  payload: { amount: 100 },
};

describe('OutboxPublisher', () => {
  it('stores a valid event with a new id, the server time and every consumer', async () => {
    const { stored, publisher, at } = harness();
    const id = await publisher.publish(tx, valid);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.event).toEqual({ ...valid, schemaVersion: 1, id, occurredAt: at });
    expect(stored[0]?.consumers).toEqual(['a', 'b']);
  });

  it('accepts an event nobody consumes', async () => {
    const { stored, publisher } = harness([]);
    await publisher.publish(tx, valid);
    expect(stored[0]?.consumers).toEqual([]);
  });

  it.each([
    ['an upper case type', { ...valid, type: 'Payment.Confirmed' }, 'type'],
    ['a type with a space', { ...valid, type: 'a b' }, 'type'],
    ['an aggregate type with a dot', { ...valid, aggregateType: 'a.b' }, 'aggregateType'],
    ['an aggregate id that is not a UUID', { ...valid, aggregateId: '1' }, 'aggregateId'],
    ['a schema version of 0', { ...valid, schemaVersion: 0 }, 'schemaVersion'],
    ['an unknown field', { ...valid, occurredAt: new Date() }, '(root)'],
    ['a payload that is not an object', { ...valid, payload: [] }, 'payload'],
  ])('refuses %s and names the field', async (_name, input, field) => {
    const { stored, publisher } = harness();
    await expect(publisher.publish(tx, input as never)).rejects.toThrow(field);
    expect(stored).toEqual([]);
  });

  it.each(['password', 'newPassword', 'apiKey', 'token', 'authorization', 'cookie', 'cardNumber'])(
    'refuses the payload key %s at any depth, without printing a value',
    async (key) => {
      const { publisher } = harness();
      const input = { ...valid, payload: { list: [{ deep: { [key]: 'hunter2' } }] } };
      const error = await publisher.publish(tx, input).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(OutboxEventError);
      expect((error as Error).message).toContain(key);
      expect((error as Error).message).not.toContain('hunter2');
    },
  );

  const SECRET_KEYS = [
    'pinCode',
    'userPin',
    'new_pin',
    'otpCode',
    'pwd',
    'masterKey',
    'accessKey',
    'signingKey',
    'hmac',
    'bearer',
    'refreshHash',
    'pinHash',
    'cvc',
    'seed',
    'mnemonic',
    'X-Api-Key',
    'private-key',
    'secretKey',
  ];
  const PERSONAL_KEYS = [
    'email',
    'phone',
    'mobile',
    'gcashNumber',
    'fullName',
    'birthDate',
    'address',
    'ip_address',
    'name',
    'playerName',
    'nickname',
    'msisdn',
    'tel',
    'dob',
    'birthday',
    'sessionId',
    'session_id',
    'key',
    'Key',
  ];

  it.each([...SECRET_KEYS, ...PERSONAL_KEYS])(
    'refuses the key %s at depth 1, in an array, and nested',
    async (key) => {
      const { publisher, stored } = harness();
      for (const payload of [
        { [key]: 1 },
        { list: [{ [key]: true }] },
        { a: { b: [[{ [key]: 'x' }]] } },
      ]) {
        const error = await publisher.publish(tx, { ...valid, payload }).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(OutboxEventError);
        expect((error as Error).message).toContain(key);
      }
      expect(stored).toEqual([]);
    },
  );

  it.each([
    'branchId',
    'amountMinor',
    'status',
    'createdAt',
    'pcId',
    'minutes',
    'kind',
    'tournament_id',
    'passed',
    'keyword',
  ])('lets the ordinary key %s through', async (key) => {
    const { publisher, stored } = harness();
    await publisher.publish(tx, { ...valid, payload: { [key]: 5, nested: [{ [key]: 'ok' }] } });
    expect(stored).toHaveLength(1);
  });

  it.each([
    ['an argon2 hash', '$argon2id$v=19$m=65536,t=3,p=4$abc$def'],
    ['a 64 character hex string', 'a'.repeat(64)],
    ['a bearer header', 'Bearer abc.def'],
    ['a JWT', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig'],
    ['a long token', 'Zm9vYmFyMTIzNDU2Nzg5MGFiY2RlZmdoaWprbG1ub3BxcnN0'],
  ])('refuses a value shaped like %s, in a list too, and never prints it', async (_what, value) => {
    const { publisher } = harness();
    for (const payload of [{ note: value }, { list: [value] }]) {
      const error = await publisher.publish(tx, { ...valid, payload }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(OutboxEventError);
      expect((error as Error).message).not.toContain(value);
    }
  });

  it.each([
    ['a full-width key', 'ｐｉｎ'],
    ['a key with a space', 'a b'],
    ['a key with an accent', 'prénom'],
    ['an empty key', ''],
    ['a key over 64 characters', 'a'.repeat(65)],
    ['a Cyrillic look-alike', 'pіn'],
  ])('refuses %s: keys are plain ASCII after NFKC', async (_what, key) => {
    const { publisher, stored } = harness();
    await expect(publisher.publish(tx, { ...valid, payload: { [key]: 1 } })).rejects.toBeInstanceOf(
      OutboxEventError,
    );
    expect(stored).toEqual([]);
  });

  it.each([
    ['an e-mail address', 'someone@example.com'],
    ['an e-mail in a sentence', 'write to someone@example.com now'],
    ['a Philippine mobile number', '+63 917 123 4567'],
    ['a number with dashes', '0917-123-4567'],
    ['a 16 digit card number', '4111 1111 1111 1111'],
    ['a 19 digit number', '4111111111111111111'],
    ['a Basic header', 'Basic dXNlcjpwYXNz'],
    ['a 32 character token', 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6'],
  ])('refuses a value shaped like %s, never printing it', async (_what, value) => {
    const { publisher } = harness();
    for (const payload of [{ note: value }, { list: [value] }]) {
      const error = await publisher.publish(tx, { ...valid, payload }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(OutboxEventError);
      expect((error as Error).message).not.toContain(value);
    }
  });

  it.each(['2026-12-22', '2026-12-22T08:00:00Z', AGGREGATE, '12345', 'paid', '+63', 'v1.2'])(
    'lets the value %s through',
    async (value) => {
      const { publisher, stored } = harness();
      await publisher.publish(tx, { ...valid, payload: { note: value } });
      expect(stored).toHaveLength(1);
    },
  );

  it('lets ids, statuses and timestamps through', async () => {
    const { publisher, stored } = harness();
    await publisher.publish(tx, {
      ...valid,
      payload: {
        id: AGGREGATE,
        at: '2026-12-22T08:00:00Z',
        status: 'paid',
        amountMinor: 12_500,
        tags: ['a', 'b'],
      },
    });
    expect(stored).toHaveLength(1);
  });

  it.each([
    ['a NUL character', { a: 'x\u0000y' }],
    ['a lone surrogate', { a: 'x\ud800y' }],
    ['a NUL in a key', { 'a\u0000b': 1 }],
    ['NaN', { amountMinor: Number.NaN }],
    ['Infinity', { amountMinor: Number.POSITIVE_INFINITY }],
    ['a fractional amount', { amountMinor: 12.5 }],
    ['an unsafe integer', { amountMinor: 2 ** 60 }],
    ['a Date', { at: new Date() }],
    ['an object with toJSON', { x: { toJSON: () => 'secret-ish' } }],
    [
      'a class instance',
      {
        x: new (class Thing {
          a = 1;
        })(),
      },
    ],
    ['a Map', { x: new Map() }],
    ['undefined', { x: undefined }],
    ['a function', { x: () => 1 }],
  ])('refuses %s with a clean error', async (_what, payload) => {
    const { publisher, stored } = harness();
    await expect(publisher.publish(tx, { ...valid, payload })).rejects.toBeInstanceOf(
      OutboxEventError,
    );
    expect(stored).toEqual([]);
  });

  it('refuses a payload that is too large, too deep or not JSON', async () => {
    const { publisher } = harness();
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let n = 0; n < 12; n++) deep = { child: deep };
    for (const payload of [{ big: 'x'.repeat(70_000) }, deep, { n: 1n }]) {
      await expect(publisher.publish(tx, { ...valid, payload })).rejects.toBeInstanceOf(
        OutboxEventError,
      );
    }
  });
});
