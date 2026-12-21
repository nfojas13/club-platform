# Server

NestJS API and worker, one codebase and two entry points that share the modules.

| Entry point          | Command (after `pnpm --filter @club/server build`) | Does                     |
| -------------------- | -------------------------------------------------- | ------------------------ |
| `src/main-api.ts`    | `pnpm --filter @club/server start:api`             | HTTP API under `/api/v1` |
| `src/main-worker.ts` | `pnpm --filter @club/server start:worker`          | Background jobs, no HTTP |

Both read the environment (and `.env` in the repository root if it exists) and stop on SIGTERM or SIGINT.

## Configuration

Checked at start-up. A wrong or missing value stops the process with exit code 1 and a message that names the
variable and never prints its value.

| Variable                                                                      | Default                  | Notes                                                                                                                                             |
| ----------------------------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                                                | required                 | `postgres://` or `postgresql://`. The application role (`club_app`), never the superuser                                                          |
| `MIGRATION_DATABASE_URL`, `POSTGRES_SUPERUSER_PASSWORD`, `POSTGRES_SUPERUSER` | -                        | In `.env.admin`, for the `pnpm db:*` commands only. The API and the worker refuse to start in production when one of them is in their environment |
| `DB_POOL_MAX`, `DB_IDLE_TIMEOUT_MS`, `DB_CONNECT_TIMEOUT_MS`                  | `10`, `30000`, `5000`    | Connection pool of each process                                                                                                                   |
| `DB_STATEMENT_TIMEOUT_MS`, `DB_LOCK_TIMEOUT_MS`, `DB_IDLE_IN_TX_TIMEOUT_MS`   | `30000`, `5000`, `10000` | PostgreSQL ends a statement that runs, a statement that waits for a lock, and a transaction that sits idle, longer than this                      |
| `DB_TX_BUDGET_MS`                                                             | `30000`                  | Longest `withTransaction` may take with retries and waits; checked between attempts                                                               |
| `MIGRATION_LOCK_WAIT_MS`                                                      | `60000`                  | `pnpm db:migrate` only: how long it waits for another run                                                                                         |
| `DB_TX_MAX_ATTEMPTS`                                                          | `4`                      | Runs of a transaction at most when it meets a deadlock or serialization failure (1 to 10)                                                         |
| `REDIS_URL`                                                                   | required                 | `redis://` or `rediss://`. Not used until a later task                                                                                            |
| `API_PORT`                                                                    | `3000`                   | 1 to 65535                                                                                                                                        |
| `HOST`                                                                        | `127.0.0.1`              | Not `localhost`: see `infra/compose/README.md`                                                                                                    |
| `LOG_LEVEL`                                                                   | `info`                   | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent`                                                                                    |
| `SHUTDOWN_TIMEOUT_MS`                                                         | `10000`                  | Longest wait for requests to finish before exit code 1                                                                                            |
| `SHUTDOWN_GRACE_MS`                                                           | `1000`                   | After a stop signal, `/health/ready` fails for this long before the API closes (0 to 30000). Counts in the timeout                                |
| `NODE_ENV`                                                                    | `development`            | `development`, `test` or `production`                                                                                                             |

## Conventions

- Logs: one JSON object per line with `requestId`. Keys such as `password`, `token`, `authorization`, `cookie`
  and `apiKey`, and credentials inside URLs, are masked in `src/common/logging/redact.ts`.
- Errors: `application/problem+json` as in the contract. Only fixed titles and codes reach the client.
- Input: validate with `ZodValidationPipe` (`src/common/validation`). Unknown fields are refused.
- Dependency injection: always write `@Inject(Token)`. The test runner does not emit decorator metadata.
- Readiness: a module registers its dependency with `HealthService.register(...)`.

## Database

PostgreSQL is the system of record ([ADR 0002](../../docs/adr/0002-postgres-system-of-record.md)). The data layer
is `src/db`; Drizzle and `pg` are imported nowhere else (lint refuses it). Redis is not used yet.

### First set-up (local)

1. Copy `.env.example` to `.env` and `.env.admin.example` to `.env.admin`, and make three different passwords of 32 or more
   letters and digits (the app user in `DATABASE_URL`, the migration user in `MIGRATION_DATABASE_URL`, and the superuser
   in `POSTGRES_SUPERUSER_PASSWORD`). The placeholders in the examples are refused. A password must not contain the word
   `password` or be the user name.
2. `pnpm stack:up`
3. `pnpm db:bootstrap-roles`: creates or updates the two roles from the URLs. Uses the superuser and nothing else does.
   Run it again whenever you change a password.
4. `pnpm db:migrate`: applies the files in `apps/server/migrations`. Run it again after pulling new migrations.

Both commands build the server first and read `.env` and `.env.admin` in the repository root. `start:api` and `start:worker` read `.env` only. They print what they did and never a
password or connection string.

### Roles

| Role                   | Used by                   | May                                                                                                                                                                     |
| ---------------------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| superuser (`postgres`) | `db:bootstrap-roles` only | everything; the server refuses to start as a superuser                                                                                                                  |
| `club_migrator`        | `db:migrate`              | connect, USAGE and CREATE on schema `public`; owns the tables; not a superuser, no CREATEDB or CREATEROLE                                                               |
| `club_app`             | API and worker            | connect, USAGE on schema `public`; SELECT, INSERT, UPDATE, DELETE on tables the migration role creates later (default privileges); no CREATE, no TRUNCATE, owns nothing |

A table is append-only for `club_app` until its migration says otherwise: a migration that needs UPDATE or DELETE writes
`GRANT UPDATE, DELETE ON that_table TO <app role>` itself, and a [F] table (03 section 1) gets no grant at all. Default
privileges are not a tool for tightening: they apply to tables created **after** the command runs, never to existing
ones, so re-running `db:bootstrap-roles` cannot undo what a migration set on a table. P1-08 must `REVOKE` explicitly per
table. `test/integration/invariants.ts` (`appendOnlyViolations`) checks the catalog for a list of tables: no UPDATE,
DELETE, TRUNCATE, TRIGGER or REFERENCES for the app role, on the table or on a single column, from any source.

PUBLIC has nothing: `db:bootstrap-roles` revokes CONNECT and TEMPORARY on the database and USAGE and CREATE on schema
`public` from PUBLIC explicitly. PostgreSQL 15 and later no longer grants CREATE to PUBLIC, but a database restored from an older
cluster may, so the command does not rely on the default. The command never grants rights on tables that already exist,
so a migration that takes DELETE away from `club_app` on a ledger table (P1-08) is not undone when the command runs again.
Role passwords are stored in PostgreSQL as a SCRAM-SHA-256 verifier computed by the command, so the password is not in
the statement or the server's statement log.

The command also removes every role membership, role setting (`ALTER ROLE ... SET`) and connection limit from both roles, refuses
names that start with `pg_` or belong to an existing superuser, and closes the `postgres` and `template1` databases to PUBLIC. That last step affects every other non-superuser role of the same PostgreSQL server: they can no longer connect to those two databases unless granted CONNECT again. Use a server of its own for the club.

At start-up (API and worker) the server checks the role it connected as and refuses to run (`role_unsafe`) when it is a superuser or has
CREATEDB, CREATEROLE, REPLICATION or BYPASSRLS; is a member of any role, directly or through a chain; has CREATE or TEMPORARY on the
database or CREATE on `public`; owns any object in any schema (read from `pg_shdepend`: tables, functions, types, schemas); has role settings (`ALTER ROLE ... SET`, which an injected application could store for itself; the command clears them, and the pool sets `search_path=public` itself); or has
anything but SELECT on `schema_migrations` (also per column).

### Migrations

- Files are `apps/server/migrations/NNNN_short_name.sql`: four digits, numbers 1, 2, 3 and so on with no gap and no duplicate,
  lower case name. A file ending in `.sql` that does not match the pattern is refused.
- Each file runs in its own transaction with the row in `schema_migrations` (number, name, SHA-256 of the exact text of the
  file, time, role). Files must use LF line endings (`.gitattributes` has `*.sql text eol=lf`) and no byte-order mark: the
  runner refuses a CR instead of normalising it, so the checksum is of the exact bytes.
- Before anything runs, every file is checked (`src/db/migrations/lint.ts`, comments, strings and `$` bodies are ignored). A
  file is refused, with nothing applied, if it has a top-level BEGIN, START TRANSACTION, COMMIT, END, ROLLBACK, ABORT, SAVEPOINT,
  RELEASE, PREPARE TRANSACTION, `CONCURRENTLY`, a session-level SET (`SET LOCAL` is fine), SET ROLE, SET SESSION AUTHORIZATION,
  RESET, DISCARD, `set_config(` or ALTER SYSTEM/ROLE/USER/DATABASE. Also refused: any mention of `schema_migrations` (outside comments), `set_config` anywhere (false positives accepted), `GRANT ... TO PUBLIC`, `ALTER DEFAULT PRIVILEGES`, `SET LOCAL ROLE` and `SET LOCAL SESSION AUTHORIZATION`, `SECURITY DEFINER` functions without `SET search_path` in the same statement, and any file where a string, name, comment or `$` quote is left open (the scanner is then not sure what it means). Write function bodies with `$`: a body written as `BEGIN ATOMIC ... END` has unquoted semicolons, is split into statements and is not understood. The lint cannot see inside a `DO` block or function body; so
  the runner also checks that the file did not end its transaction, and resets the session (`DISCARD ALL`) between files.
- Never edit a file that is applied anywhere; add a new one. The runner refuses to run (and the server to start) when an applied
  file's checksum or name differs, when the database has migrations the files do not have, or when numbers have a gap.
- The runner creates `schema_migrations` before it takes the lock (the lock needs the table), which is why two runners that both start on an empty database retry the creation. Runners that start together wait for each other on `LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE`, which each
  file's transaction takes first, then re-reads what is applied. Only the migration role can take it; the app role cannot block
  a run (an advisory lock could be taken by anyone who can connect; the old keys 7201001 and 7201002 are not used any more by the runner, and a test holds them as the app role to prove they block nothing; 7201002 still serialises two role set-ups). It waits at most `MIGRATION_LOCK_WAIT_MS`; after that the
  statements of a file wait at most 5 s for a lock and the file is tried again up to three times. The migration connection has a
  statement timeout and an idle-in-transaction timeout.
- Forward only. A mistake in an applied migration is fixed by the next migration.
- Packaging: the folder is found next to `src` or `dist` (`apps/server/migrations`); a deployment image must copy it.

### Connection rules

Both URLs must use the same `sslmode`, because the role set-up connects once. Each URL may have only the query parameters `sslmode` (`disable` or `verify-full`) and `application_name`, so that `options=` or
`statement_timeout=` cannot override the settings of the server. In production (`NODE_ENV=production`) a database host must be
`127.0.0.1`, `::1` or a unix socket, or use `sslmode=verify-full`, which checks the certificate and the host name. This holds for
the server and for the `db:*` commands. The server reads no field from the URL except host, port, database, user, password and
these two parameters.

### Threat notes

- The app role can be taken over by an SQL injection or a stolen password; it can then read and insert in every table and
  change rows only where a migration allowed it. That is why [F] tables get no UPDATE or DELETE at all (P1-08 adds triggers
  that stay on even for the table owner: use `ENABLE ALWAYS TRIGGER`).
- The migration role can change everything in the schema, including triggers and grants. It exists only in `.env.admin` and
  on the machine of whoever deploys. A rolling deployment starts the new server version first: the database is then ahead of
  the old one, which refuses to start (`database_ahead`) instead of running on a schema it does not know.
- `schema_migrations` can be edited by the migration role (or the superuser). The checksum check finds an edited file, not a
  rewritten history.
- Passwords of the three roles must differ, so that one leak does not open the others.

### Encoding, collation and time

UTF8, with the cluster's default collation (`en_US.utf8` in the local image); the baseline migration refuses another encoding. No
code may depend on the sort order of text: unique keys compare exact values, case-insensitive uniqueness uses a unique index
on `lower(column)` (no `citext` extension), and an order that must be the same on every server says `COLLATE "C"`. Each
connection runs with `TimeZone=UTC`. `bigint` columns (money) are returned by `pg` as strings, not numbers; convert them to
the money type of `packages/domain`, never with `Number`.

### Transactions

`Database.withTransaction({ isolation }, async (tx) => ...)` (`src/db`). The isolation level is required. A deadlock (40P01) or
serialization failure (40001) rolls back and runs the function again, at most `DB_TX_MAX_ATTEMPTS` times, after a random wait
that grows with each attempt; then it throws `TransactionConflictError`. Any other error rolls back and is thrown at once. The
function can run more than once, so it must have no effect outside the database. If the work catches a failed statement and returns, PostgreSQL has rolled back and answers COMMIT with ROLLBACK: that is
an error (`TransactionAbortedError`), never a success. The whole call has a time budget (`DB_TX_BUDGET_MS`, or `budgetMs`):
it does not start another attempt that would exceed it. A failed statement reaches the caller as
`DatabaseQueryError` (SQLSTATE in `code`, constraint and table names): Drizzle's own error repeats the SQL and every
parameter, so it is never passed on.

### Tests

- `pnpm test` needs no container and does not run the database tests.
- `pnpm test:integration` needs the local stack (`pnpm stack:up`) and `POSTGRES_SUPERUSER_PASSWORD` from `.env.admin`. It only runs against `POSTGRES_HOST` 127.0.0.1, `::1` or `localhost`, and `CLUB_IT_RUN_ID` (optional) must be 8 hex digits. It
  fails, not skips, when PostgreSQL cannot be reached. Each test file creates a database and roles of its own
  (`club_it_<run>_<n>`, `it<run>_<n>_app`) and removes them; the development database and its roles are not touched. After the
  run it checks that none are left. They log in through the published port as the real roles.

These folders arrive with later tasks: `src/modules` (from P1-11), `seed` (P1-20), `test` (P1-32). The tables come with P1-08.
