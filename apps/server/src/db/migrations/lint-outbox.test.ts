import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultMigrationsDir } from '../constants.js';
import { lintMigration } from './lint.js';

/** The outbox and pg-boss tables keep the rights that their own migration set (P1-13). */
describe('migration lint: rights on the outbox and pgboss tables', () => {
  it.each([
    'GRANT UPDATE ON outbox_events TO someone',
    'GRANT DELETE ON public.outbox_deliveries TO someone',
    'REVOKE SELECT ON outbox_deliveries FROM someone',
    'GRANT ALL ON TABLE pgboss.version TO someone',
    'GRANT TRUNCATE ON pgboss.queue TO someone',
    'GRANT INSERT, DELETE ON pgboss.job TO someone',
    'REVOKE ALL ON pgboss.bam FROM someone',
    'GRANT UPDATE (table_name) ON pgboss.queue TO someone',
  ])('refuses %s', (statement) => {
    expect(lintMigration(`${statement};`)).toMatch(/changes the rights on/);
  });

  it('lets a migration use the helpers, which only the owning migration may have called', () => {
    expect(
      lintMigration("SELECT club_app_privileges('public.outbox_events', 'SELECT, INSERT');"),
    ).toBeUndefined();
  });

  it.each([
    '0002_foundation.sql',
    '0006_outbox_delivery_state.sql',
    '0007_pgboss_schema.sql',
    '0008_outbox_hardening.sql',
    '0009_outbox_retention.sql',
  ])('still passes the lint: %s', async (name) => {
    const sql = await readFile(path.join(defaultMigrationsDir(), name), 'utf8');
    expect(lintMigration(sql)).toBeUndefined();
  });
});
