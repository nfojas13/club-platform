import { describe, expect, it } from 'vitest';
import { captureLogger } from '../../test/helpers.js';
import type { Database } from '../db/database.js';
import { retentionJobs } from './jobs.js';

describe('retentionJobs', () => {
  it('stops the session purge after the batch during which stopping turns true', async () => {
    let calls = 0;
    const database = {
      withTransaction: (_options: unknown, work: (tx: unknown) => Promise<unknown>) =>
        work({
          db: {
            execute: () => {
              calls += 1;
              return Promise.resolve({ rows: [{ removed: '5' }] });
            },
          },
        }),
    } as unknown as Database;
    const sessions = retentionJobs(database, captureLogger().logger).find(
      (job) => job.name === 'session_history',
    );

    await expect(sessions?.purge(() => calls > 0)).resolves.toEqual({
      removed: 5,
      complete: false,
    });
    expect(calls).toBe(1);
  });
});
