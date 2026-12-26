export { RetentionModule, type RetentionModuleOptions } from './retention.module.js';
export {
  RetentionPurger,
  ALERT_AFTER_HOURS,
  PURGE_INTERVAL_MS,
  type PurgeAlert,
  type PurgeJob,
  type PurgeOutcome,
  type PurgerDeps,
} from './purger.js';
export { retentionJobs, SESSION_PURGE_BATCH, SESSION_PURGE_MAX_BATCHES } from './jobs.js';
