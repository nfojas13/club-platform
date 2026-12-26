import type { Logger } from 'pino';
import type { Database, Transaction } from '../db/database.js';
import { purgeIdempotencyKeys } from '../db/idempotency.js';
import { retentionRepository } from '../db/retention-repository.js';
import { sessionRepository } from '../db/session-repository.js';
import type { PurgeJob } from './purger.js';

/** Rows of one call of `purge_session_history`, and calls of one run at most. */
export const SESSION_PURGE_BATCH = 5000;
export const SESSION_PURGE_MAX_BATCHES = 100;

/** The three purges of P1-36. Each call to the database is its own READ COMMITTED transaction. */
export function retentionJobs(
  database: Database,
  logger: Logger,
  options: { readonly sessionBatchLimit?: number; readonly sessionMaxBatches?: number } = {},
): PurgeJob[] {
  const batchLimit = options.sessionBatchLimit ?? SESSION_PURGE_BATCH;
  const maxBatches = options.sessionMaxBatches ?? SESSION_PURGE_MAX_BATCHES;
  const inTransaction = <T>(work: (tx: Transaction) => Promise<T>) =>
    database.withTransaction({ isolation: 'read committed' }, work);

  return [
    {
      name: 'idempotency_keys',
      purge: async () => ({
        removed: await purgeIdempotencyKeys(database, undefined, logger),
        complete: true,
      }),
      hasOverdueRows: (graceHours) =>
        inTransaction((tx) => retentionRepository.hasOverdueIdempotencyKeys(tx, graceHours)),
    },
    {
      name: 'login_attempts',
      purge: async () => ({
        removed: await inTransaction((tx) => retentionRepository.purgeLoginAttempts(tx)),
        complete: true,
      }),
      hasOverdueRows: (graceHours) =>
        inTransaction((tx) => retentionRepository.hasOverdueLoginAttempts(tx, graceHours)),
    },
    {
      name: 'session_history',
      purge: async (stopping) => {
        let removed = 0;
        for (let batch = 0; batch < maxBatches && !stopping(); batch++) {
          const count = await inTransaction((tx) =>
            sessionRepository.purgeEnded(tx, { batchLimit }),
          );
          if (count === 0) return { removed, complete: true };
          removed += count;
        }
        return { removed, complete: false };
      },
      hasOverdueRows: (graceHours) =>
        inTransaction((tx) => retentionRepository.hasOverdueSessions(tx, graceHours)),
    },
  ];
}
