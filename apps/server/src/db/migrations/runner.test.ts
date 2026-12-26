import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureTable } from './runner.js';

const pgError = (code: string) => Object.assign(new Error(`SQLSTATE ${code}`), { code });

/** A client whose queries fail with the given errors in turn, then succeed. */
function fakeClient(...failures: Error[]) {
  const query = vi.fn((sql: string) => {
    const failure = failures.shift();
    return failure === undefined ? Promise.resolve({ sql, rows: [] }) : Promise.reject(failure);
  });
  return { query, client: { query } as unknown as Parameters<typeof ensureTable>[0] };
}

/** Runs ensureTable through all its pauses and returns how it ended. */
async function run(client: Parameters<typeof ensureTable>[0]): Promise<unknown> {
  const outcome = ensureTable(client).then(
    () => 'created',
    (err: unknown) => err,
  );
  await vi.runAllTimersAsync();
  return outcome;
}

describe('creating the migrations table while another runner does the same', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['23505', 'unique index'],
    ['42P07', 'table'],
    ['42710', 'row type'],
  ])('tries again after a collision with SQLSTATE %s (%s) and succeeds', async (code) => {
    const { query, client } = fakeClient(pgError(code));

    await expect(run(client)).resolves.toBe('created');

    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1]).toEqual(query.mock.calls[0]);
    expect(query.mock.calls[0]?.[0]).toContain('CREATE TABLE IF NOT EXISTS');
  });

  it('succeeds on the fifth and last attempt', async () => {
    const { query, client } = fakeClient(
      pgError('23505'),
      pgError('42P07'),
      pgError('42710'),
      pgError('42710'),
    );

    await expect(run(client)).resolves.toBe('created');

    expect(query).toHaveBeenCalledTimes(5);
  });

  it.each(['23505', '42P07', '42710'])(
    'gives up after 5 attempts with the original error when SQLSTATE %s persists',
    async (code) => {
      const failures = Array.from({ length: 6 }, () => pgError(code));
      const fifth = failures[4];
      const { query, client } = fakeClient(...failures);

      await expect(run(client)).resolves.toBe(fifth);

      expect(query).toHaveBeenCalledTimes(5);
    },
  );

  it('fails at once on an unrelated SQLSTATE', async () => {
    const denied = pgError('42501');
    const { query, client } = fakeClient(denied);

    await expect(run(client)).resolves.toBe(denied);

    expect(query).toHaveBeenCalledTimes(1);
  });
});
