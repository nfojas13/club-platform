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

| Role                   | Used by                   | May                                                                                                                                                                                                       |
| ---------------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| superuser (`postgres`) | `db:bootstrap-roles` only | everything; the server refuses to start as a superuser                                                                                                                                                    |
| `club_migrator`        | `db:migrate`              | connect, USAGE and CREATE on schema `public`; owns the tables and the schema `pgboss` (made by `db:bootstrap-roles`); not a superuser, no CREATEDB or CREATEROLE                                          |
| `club_app`             | API and worker            | connect, USAGE on schema `public`; SELECT, INSERT on tables the migration role creates later (default privileges; each migration states the exact rights per table); no CREATE, no TRUNCATE, owns nothing |

A table is append-only for `club_app` until its migration says otherwise: a migration that needs UPDATE or DELETE says so with
`club_app_privileges` (below; a file cannot name the role), and a [F] table (03 section 1) gets no grant at all. Default
privileges are not a tool for tightening: they apply to tables created **after** the command runs, never to existing
ones, so re-running `db:bootstrap-roles` cannot undo what a migration set on a table. `0002_foundation.sql` revokes and grants
explicitly per table. `test/integration/invariants.ts` (`appendOnlyViolations`) checks the catalog for a list of tables: no UPDATE,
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

Once migration 0007 is among the files, the same check covers every schema that is not a system one (`security_guards_unprotected`): the role has no CREATE on any
schema, may execute no function outside `public` and the system schemas except `pgboss.job_now` and `pgboss.create_queue` (whose source text is pinned like our own
functions), may not insert, update, delete or truncate `pgboss.bam`, may not update `pgboss.queue.name/partition/table_name` or `pgboss.version.version`, and
`pgboss.queue` still has its validated `queue_shared_table_check`. The list is `PGBOSS_*` and `OTHER_SCHEMA_EXECUTABLE` in `src/db/guards.ts`.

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
- **Rights and the application role.** A file cannot name the application role, so the runner sets the transaction setting
  `club.app_role` (from `DATABASE_URL`) before each file, and the helpers of `0002_foundation.sql` read it. Every
  migration that creates a table ends with `SELECT club_app_privileges('public.t', 'SELECT, INSERT, UPDATE');`: it revokes
  everything the role had and grants exactly the list (only SELECT, INSERT, UPDATE, DELETE can be listed; never
  TRUNCATE, TRIGGER or REFERENCES). A table without that call has the default SELECT and INSERT. Running `migrate()`
  without an application role makes `0002` fail instead of granting nothing. A function that is not meant to be called by the server
  (a trigger function, a helper) is closed with `SELECT club_app_lock_function('public.f()'::regprocedure);`.
- **An [F] (append-only) table** (03 section 1, ADR 0003, ADR 0018) is made in the migration that creates it:

  ```sql
  CREATE TABLE ledger (...);
  SELECT club_append_only('public.ledger');                       -- triggers + revokes
  SELECT club_app_privileges('public.ledger', 'SELECT, INSERT');  -- exact rights
  ```

  plus one line in `src/db/guards.ts` (`APPEND_ONLY_REGISTRY`) in the same change, so that the start-up check covers it and the
  integration test proves it. The helper adds a row trigger (UPDATE, DELETE) and a statement trigger (TRUNCATE), both
  `ENABLE ALWAYS` (they fire when `session_replication_role = replica` and for the owner), raising SQLSTATE `CG001`; and
  takes UPDATE, DELETE, TRUNCATE, TRIGGER and REFERENCES from every role but the owner. Other guards: `CG002` (an immutable
  column was changed), `CG003` (a system row). The table name may have at most 40 characters.
  `DROP TRIGGER`, `DISABLE TRIGGER` and `DROP TABLE` stay possible for the owner; the server refuses to start
  (`append_only_unprotected`) when a registered table has lost its triggers or the application role has gained a right.

- **Drizzle and the database** must match: the tables are defined in `src/db/schema/*.ts` next to the SQL. `pnpm db:migrate && pnpm db:check`
  compares the migrated database with them (columns, types, NOT NULL, defaults, keys, indexes, names of CHECKs) and exits 1 with a
  list of differences. The integration test does the same on a fresh database and plants drift on both sides. Change the SQL and the
  Drizzle file in the same commit; a new migration that changes a table needs the Drizzle change too. Limits: the check compares names and shapes, not the text of CHECK constraints or of partial-index predicates, and not triggers, functions, grants or comments (the integration tests cover those); a default that is an SQL expression is compared by presence only. Limits: the check
  compares names and shapes, not the text of CHECK constraints or of partial-index predicates, and not triggers, functions,
  grants or comments (the integration tests cover those); a default that is an SQL expression is compared by presence only.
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

### Rules for services

The database enforces these; a service that breaks them gets an error (CG004 or 42501), not silent success. Details: ADR 0018.

- **`club.keep_session`** is set only in the self-service change-password path (the session that changes its own password stays signed in, all others end), with `set_config('club.keep_session', <session id>, true)` inside the transaction (`is_local` is **true**). Never `set_config(..., false)`, never `SET` without `LOCAL`: a connection pool would carry the setting to the next request. A test fails if server source does this. After the change the service issues a new token pair (`auth_version` rose).
- **Never insert into `operator_session_retired_tokens`.** The database files the old hash by itself when `refresh_token_hash` changes; the application role has SELECT only. Reuse of a retired token is detected by a lookup; setting a hash that is retired is refused.
- **No session for a disabled operator** and no UPDATE of a revoked session (CG004); disabling an operator or changing its password ends its sessions by trigger.
- **Audit keys** (`audit_log.changes`): name fields, never secrets. Refused at any depth: password, secret, token, hash, apikey, credential, authorization, cookie, bearer, jwt, otp, cvv and the word pin (`newPin`), and any string value that looks like an Argon2 hash, a token hash, a Bearer value or a JWT. Allowed: flags and counters that end in failures, count, at, by, changed, required or enabled (`passwordChangeFailures`, `mustChangePassword`). Use `credentialChanged: true` rather than the value.
- **Audit field names, v3**: avoid names that contain password, secret, token, hash, apikey, credential, authorization, cookie, bearer, jwt, otp, cvv or the word pin. If you must record that something happened, use a name that ends in `Changed`, `ChangedAt`, `At`, `By`, `Count`, `Failures`, `Required` or `Enabled` (`credentialChanged: true`, `passwordChangedAt`). Such a key, and everything under it, may hold only a boolean, a number, null or an ISO-8601 timestamp string; any other string is refused. Never put a hash, token, Argon2 string, `Bearer ...` value, JWT, long hex or long base64 string in any value.
- **Disabling an operator**: run it in one transaction that first locks the row (`SELECT id FROM operators WHERE id = $1 FOR UPDATE`) and then updates the status. The database also guarantees that no session is created for an operator that is being disabled, but the lock keeps the service's own reads consistent.
- **Settings**: a key with any dot segment that names a secret noun (secret, password, passphrase, api_key, private_key, access_key, signing_key, hmac, credential, token, cookie, jwt, bearer, otp, pin) needs `encrypted_value`. A suffix `_ttl`, `_ttl_seconds`, `_days`, `_seconds`, `_minutes`, `_enabled` or `_count` excuses only the noun it follows (`auth.access_token_ttl_seconds` is plain, `token.ttl` is not).
- **Purging**: the application role cannot DELETE from `login_attempts` or `idempotency_keys`. Call `SELECT purge_login_attempts(interval '90 days')` and `SELECT purge_idempotency_keys(interval '24 hours')` from the retention job; the database enforces a minimum age whatever is passed.
- **Money and audit rows** are never updated or deleted: a correction is a new row.
- **A new rule for an existing guard is a new function** (guard functions are not replaced); add its hash to `src/db/guards.ts`.

### Idempotency

`IdempotencyService.run({ scope, key, requestHash }, operation)` (`src/db/idempotency.ts`; the pure helpers are in `src/db/idempotency-request.ts`: `parseIdempotencyKey`, `idempotencyScope`, `IdempotencyHasher`). The key, the response and the operation commit in one READ COMMITTED transaction.

- **In this process** a single flight per (scope, key) lets one request hold a connection; the others wait for it (`waitMs`, default 5 s, then 409) and replay. A burst of retries cannot drain the pool.
- **Across processes** the transaction takes `pg_advisory_xact_lock` on a hash of (scope, key) with a short `lock_timeout` (2 s, this statement only). After the lock a fresh snapshot sees the winner's row: same HMAC replays, a different one gives 422 `idempotency_key_reused`. Only a timeout of that statement becomes 409 `idempotency_request_in_progress` (with `Retry-After: 1`); a lock timeout inside the operation propagates unchanged.
- The row is inserted with `ON CONFLICT DO NOTHING` after the operation. Any error rolls everything back and stores nothing, so the key can be used again. Missing header: 400 `idempotency_key_missing`.
- **Scope forgery**: `IdempotencyScope` instances are frozen and issued only by `idempotencyScope` (module-private WeakSet); a forged object, `new` or a changed value is refused. At most 32 requests wait behind a running one with the same key in a process; more get 409 at once.
- **Status fields**: a key such as `authorizationStatus` or `tokenType` (authorization, token or hash, last word status, state or type) may hold a short enum-like string (letters, `_`, `-`, up to 32). The key rules and `club_audit_changes_ok_3` differ on purpose; a test pins the differences.
- **The scope** is `actor:method:path`, built only by `idempotencyScope` from the matched route template (`/api/v1/operators/:id`) and the validated params, never from `req.url`. `withIdempotency` refuses a raw string. Methods: POST, PUT, PATCH, DELETE.
- **The hash** is HMAC-SHA-256 over the scope, the canonical query and the canonical parsed body (sorted keys; NaN, Infinity, unsafe integers, BigInt and class instances give 400; an `undefined` value counts as an absent key). The key is `IDEMPOTENCY_HMAC_KEY` (base64, 32 bytes or more; required in production, the example value of `.env.example` is refused there; never logged). Rotation, not built yet: add `IDEMPOTENCY_HMAC_KEY_PREVIOUS`; when the current hash does not match, try the previous key's hash before answering 422; new rows use the current key; remove the previous key after 24 hours.
- **What is stored**: only a 2xx response (`undefined` body is stored as null, for a 204), after `refuseToStore`: no key that names a secret by its words (password, token, hash, pin, otp, jwt, cvv, signature, card or account number, iban, email, phone, recovery code, ...; `hashtag` and `footprint` are fine; a key such as `tokenCount` holds only a flag, number, null or timestamp), no credential-shaped string at any depth (Argon2, JWT, `Bearer`, hex of 32 or more, base64 of 40 or more with a letter and a digit), no NUL or lone surrogate. Otherwise `IdempotencyResponseError` (reason in the log only; the API answers a generic 500), and the operation is rolled back. A response of 256 kB or more of `jsonb::text` is refused the same way, checked exactly before the insert. There is no database CHECK on the body: `club_audit_changes_ok_3` refuses any key containing `hash`, `token` or `authorization` as a substring and was built for audit field names, so it would refuse legitimate payment bodies; the size and shape CHECKs stay.
- **Expiry**: a key is valid for 24 hours, but the row goes only when `purge()` runs (the application cannot delete). Until then a replay still answers; a key cannot be stored twice, so a late purge delays re-execution and never double-executes. `purge()` exists; the worker job that calls it is added with the dispatcher (P1-13). Alert if it has not run for more than 25 hours.

### Rules for services (idempotency)

1. **R1** Authentication, permission checks and DTO validation run before the idempotency lookup; the actor comes from the verified principal only.
2. **R2** Idempotency is never the only guard on money: keys are purged after 24 hours, so use natural unique constraints and row locks as well.
3. **R3** No provider call inside the operation. Create the intent row inside, call the provider afterwards (or through the outbox) with the intent id as the provider's own key. Webhooks de-duplicate on the provider's event id and do not use this helper.
4. **R4** Never store a response that carries tokens, hashes, secrets, PINs, or card or wallet numbers. Login and refresh never use idempotency. Return redacted or id-only bodies. A temporary password is never stored.
5. **R5** The operation uses only the transaction it is given (no second transaction) and has no HTTP, queue or file effect: it can run again after a deadlock retry.
6. **R6** Everything that changes the result is in the hash or the scope (branch, device context). Hash the parsed raw body and the query.
7. **R7** Build the scope only with `idempotencyScope`.
8. **R8** Only 2xx responses are stored. A business refusal throws and rolls back, so a retry runs again.
9. **R9** Clients retry with the same key for less than 24 hours and use a new key for a new intent.
10. **R10** Keep the purge job running and alert when it does not. The job is scheduled in P1-13 and must alert after 25 hours without a run.
11. **R11** The response DTOs of idempotent endpoints are id-only or redacted, and a unit test checks a sample of each against `refuseToStore`.
12. **R12** Payment and webhook endpoints never rely on idempotency alone: de-duplicate on the provider's event id with a unique constraint.

### Audit module (`src/modules/audit`)

For every service that changes something worth auditing (ADR 0018, task P1-11).

- **Register an allow-list per action** at start-up: `auditService.registry.register({ action, entityType, fields })`. Only listed fields are
  recorded, as `{ old?, new? }`; anything else is dropped (only a count is logged). A field name that the database CHECK refuses
  (`newPassword`, `tokenHash`) cannot be listed. For a secret change list a flag (`credentialChanged: boolean`), never the value.
  Field types: string (with a maximum), enum, uuid, timestamp, boolean, `integer` (whole numbers; use it for centavos and counters),
  `decimal` (fractions; never for money).
- **Allow-listed string fields are names, codes and enums, not free text.** A value that looks like a secret (token, key, hash,
  JWT, `password is ...`) is stored as `[withheld]` (with `changed: true/false` when both sides were withheld), so a real name such as
  "Bearer Bob" never fails the business change.
- **Call `audit.record(tx, context, entry)` in the same `withTransaction` as the change, after the change.** Never catch its errors, never
  call it in a second transaction, a queue or after the commit. `record` marks the transaction as failed before it throws, so even a
  service that swallows the error gets `TransactionPoisonedError` and a rollback instead of an unaudited change.
- **`context` (an `AuditContext`) is the only source of actor, app and device.** It comes from `AuditContexts.forPrincipal(...)`, called only by the
  authentication code (`src/modules/auth/**`: P1-14 to P1-16 must call it after verifying the token, with the operator or customer id,
  the `app` of the session and the device id) and from `SystemActor.for('job-name')` for jobs, webhooks and migrations, never for
  work an operator asked for (`src/worker/**`). A repository test (`audit-context.test.ts`) fails when another source file uses the
  factories. Tests may use them freely.
- **`branchId` comes from the row the service changed**, read in the same transaction, never from the request.
- Pass values the service has validated, never a raw request body. The `reason` is refused (`reason_not_allowed`) if it contains a
  secret ("my password is hunter2", `token=...`, a key, a JWT, a long hex or base64 string, invisible characters are stripped first).
- The scanner for `reason` and string fields is best-effort, not a guarantee. A refused reason reaches the client as `422 reason_not_allowed`
  (field `/reason`); the UI should show the hint "Do not type passwords or codes" next to every reason field. The value after a
  secret noun must hold a digit or symbol ("password hunter2" is refused, "OTP is expired" is not).
- An audit row does not replace a ledger row: money and points changes still need their own append-only record.
- Never log an `AuditEntryInput` or its `changes`.
- Only `AuditService` writes to the table (an ESLint rule refuses imports of `db/audit-repository` elsewhere).
- **`occurred_at` is the time of the action, not a position in a feed.** It is taken from the server clock before the commit, so a long transaction
  can commit a row older than a cursor that was already handed out. `GET /audit-log` pages are stable for one reader walking back in
  time, but do not build tailing, exports or a SIEM feed on `occurred_at`. A later task should add a commit-order key
  (`txid xid8 DEFAULT pg_current_xact_id()` with reads bounded by `pg_snapshot_xmin(pg_current_snapshot())`) and may take
  `occurred_at` from the database clock. Until then readers re-read an overlap window and deduplicate by `id`.
- `GET /audit-log` filters such as `action` have no index of their own; the list query runs with `SET LOCAL statement_timeout = 5000`. Rate limits
  and further hardening belong to P1-16.
- **P1-16 must** remove `AuditViewPlaceholderGuard` (the endpoint answers 401 to everyone until then), set `request.auditScope` to the branches
  the caller holds `audit.view` in (`'all'` only for permission in every branch), and drop the `placeholderAccess`/`placeholderScope` options.
- **Contract proposals** (not edited here): add an optional query parameter `action` to `listAuditLog` (the server already accepts it; pattern as
  `AuditEntry.action`), and an optional `deviceId` to `AuditEntry` (the column exists; the response omits it today).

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

### Outbox

Events are written with `OutboxPublisher.publish(tx, event)` (`src/outbox`) in the transaction of the change: the event and one
`outbox_deliveries` row per consumer are stored only if that transaction commits. The worker's `OutboxDispatcher` delivers them
(ADR 0006). Consumers are the names in `OUTBOX_CONSUMER_NAMES` (`src/outbox/consumer.ts`); a name is added in the same change as its
handler, because a row for a consumer nobody runs is never delivered. Events carry ids, flags, statuses, timestamps and integer minor units, nothing else (`src/common/payload-rules.ts`, also applied to job data).
The publisher refuses, with an `OutboxEventError` that names the key and never prints a value: keys with a secret word (the key is split into words, so
`pinCode`, `new_pin`, `otpCode`, `pwd`, `masterKey`, `accessKey`, `signingKey`, `hmac`, `bearer`, `refreshHash`, `cvc`, `seed`, `mnemonic`, `token`, `secret`,
`password`, `authorization`, `hash` all match), keys that name personal data (`email`, `phone`, `mobile`, `msisdn`, `tel`, `gcash`, `name`, `fullName`, `playerName`, `nickname`, `dob`, `birthDate`, `address`,
`sessionId`, `card`), a bare `key`, keys that are not plain ASCII (`^[A-Za-z0-9_.-]{1,64}# Server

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

| Role                   | Used by                   | May                                                                                                                                                                                                       |
| ---------------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| superuser (`postgres`) | `db:bootstrap-roles` only | everything; the server refuses to start as a superuser                                                                                                                                                    |
| `club_migrator`        | `db:migrate`              | connect, USAGE and CREATE on schema `public`; owns the tables and the schema `pgboss` (made by `db:bootstrap-roles`); not a superuser, no CREATEDB or CREATEROLE                                          |
| `club_app`             | API and worker            | connect, USAGE on schema `public`; SELECT, INSERT on tables the migration role creates later (default privileges; each migration states the exact rights per table); no CREATE, no TRUNCATE, owns nothing |

A table is append-only for `club_app` until its migration says otherwise: a migration that needs UPDATE or DELETE says so with
`club_app_privileges` (below; a file cannot name the role), and a [F] table (03 section 1) gets no grant at all. Default
privileges are not a tool for tightening: they apply to tables created **after** the command runs, never to existing
ones, so re-running `db:bootstrap-roles` cannot undo what a migration set on a table. `0002_foundation.sql` revokes and grants
explicitly per table. `test/integration/invariants.ts` (`appendOnlyViolations`) checks the catalog for a list of tables: no UPDATE,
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

Once migration 0007 is among the files, the same check covers every schema that is not a system one (`security_guards_unprotected`): the role has no CREATE on any
schema, may execute no function outside `public` and the system schemas except `pgboss.job_now` and `pgboss.create_queue` (whose source text is pinned like our own
functions), may not insert, update, delete or truncate `pgboss.bam`, may not update `pgboss.queue.name/partition/table_name` or `pgboss.version.version`, and
`pgboss.queue` still has its validated `queue_shared_table_check`. The list is `PGBOSS_*` and `OTHER_SCHEMA_EXECUTABLE` in `src/db/guards.ts`.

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
- **Rights and the application role.** A file cannot name the application role, so the runner sets the transaction setting
  `club.app_role` (from `DATABASE_URL`) before each file, and the helpers of `0002_foundation.sql` read it. Every
  migration that creates a table ends with `SELECT club_app_privileges('public.t', 'SELECT, INSERT, UPDATE');`: it revokes
  everything the role had and grants exactly the list (only SELECT, INSERT, UPDATE, DELETE can be listed; never
  TRUNCATE, TRIGGER or REFERENCES). A table without that call has the default SELECT and INSERT. Running `migrate()`
  without an application role makes `0002` fail instead of granting nothing. A function that is not meant to be called by the server
  (a trigger function, a helper) is closed with `SELECT club_app_lock_function('public.f()'::regprocedure);`.
- **An [F] (append-only) table** (03 section 1, ADR 0003, ADR 0018) is made in the migration that creates it:

  ```sql
  CREATE TABLE ledger (...);
  SELECT club_append_only('public.ledger');                       -- triggers + revokes
  SELECT club_app_privileges('public.ledger', 'SELECT, INSERT');  -- exact rights
  ```

  plus one line in `src/db/guards.ts` (`APPEND_ONLY_REGISTRY`) in the same change, so that the start-up check covers it and the
  integration test proves it. The helper adds a row trigger (UPDATE, DELETE) and a statement trigger (TRUNCATE), both
  `ENABLE ALWAYS` (they fire when `session_replication_role = replica` and for the owner), raising SQLSTATE `CG001`; and
  takes UPDATE, DELETE, TRUNCATE, TRIGGER and REFERENCES from every role but the owner. Other guards: `CG002` (an immutable
  column was changed), `CG003` (a system row). The table name may have at most 40 characters.
  `DROP TRIGGER`, `DISABLE TRIGGER` and `DROP TABLE` stay possible for the owner; the server refuses to start
  (`append_only_unprotected`) when a registered table has lost its triggers or the application role has gained a right.

- **Drizzle and the database** must match: the tables are defined in `src/db/schema/*.ts` next to the SQL. `pnpm db:migrate && pnpm db:check`
  compares the migrated database with them (columns, types, NOT NULL, defaults, keys, indexes, names of CHECKs) and exits 1 with a
  list of differences. The integration test does the same on a fresh database and plants drift on both sides. Change the SQL and the
  Drizzle file in the same commit; a new migration that changes a table needs the Drizzle change too. Limits: the check compares names and shapes, not the text of CHECK constraints or of partial-index predicates, and not triggers, functions, grants or comments (the integration tests cover those); a default that is an SQL expression is compared by presence only. Limits: the check
  compares names and shapes, not the text of CHECK constraints or of partial-index predicates, and not triggers, functions,
  grants or comments (the integration tests cover those); a default that is an SQL expression is compared by presence only.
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

### Rules for services

The database enforces these; a service that breaks them gets an error (CG004 or 42501), not silent success. Details: ADR 0018.

- **`club.keep_session`** is set only in the self-service change-password path (the session that changes its own password stays signed in, all others end), with `set_config('club.keep_session', <session id>, true)` inside the transaction (`is_local` is **true**). Never `set_config(..., false)`, never `SET` without `LOCAL`: a connection pool would carry the setting to the next request. A test fails if server source does this. After the change the service issues a new token pair (`auth_version` rose).
- **Never insert into `operator_session_retired_tokens`.** The database files the old hash by itself when `refresh_token_hash` changes; the application role has SELECT only. Reuse of a retired token is detected by a lookup; setting a hash that is retired is refused.
- **No session for a disabled operator** and no UPDATE of a revoked session (CG004); disabling an operator or changing its password ends its sessions by trigger.
- **Audit keys** (`audit_log.changes`): name fields, never secrets. Refused at any depth: password, secret, token, hash, apikey, credential, authorization, cookie, bearer, jwt, otp, cvv and the word pin (`newPin`), and any string value that looks like an Argon2 hash, a token hash, a Bearer value or a JWT. Allowed: flags and counters that end in failures, count, at, by, changed, required or enabled (`passwordChangeFailures`, `mustChangePassword`). Use `credentialChanged: true` rather than the value.
- **Audit field names, v3**: avoid names that contain password, secret, token, hash, apikey, credential, authorization, cookie, bearer, jwt, otp, cvv or the word pin. If you must record that something happened, use a name that ends in `Changed`, `ChangedAt`, `At`, `By`, `Count`, `Failures`, `Required` or `Enabled` (`credentialChanged: true`, `passwordChangedAt`). Such a key, and everything under it, may hold only a boolean, a number, null or an ISO-8601 timestamp string; any other string is refused. Never put a hash, token, Argon2 string, `Bearer ...` value, JWT, long hex or long base64 string in any value.
- **Disabling an operator**: run it in one transaction that first locks the row (`SELECT id FROM operators WHERE id = $1 FOR UPDATE`) and then updates the status. The database also guarantees that no session is created for an operator that is being disabled, but the lock keeps the service's own reads consistent.
- **Settings**: a key with any dot segment that names a secret noun (secret, password, passphrase, api_key, private_key, access_key, signing_key, hmac, credential, token, cookie, jwt, bearer, otp, pin) needs `encrypted_value`. A suffix `_ttl`, `_ttl_seconds`, `_days`, `_seconds`, `_minutes`, `_enabled` or `_count` excuses only the noun it follows (`auth.access_token_ttl_seconds` is plain, `token.ttl` is not).
- **Purging**: the application role cannot DELETE from `login_attempts` or `idempotency_keys`. Call `SELECT purge_login_attempts(interval '90 days')` and `SELECT purge_idempotency_keys(interval '24 hours')` from the retention job; the database enforces a minimum age whatever is passed.
- **Money and audit rows** are never updated or deleted: a correction is a new row.
- **A new rule for an existing guard is a new function** (guard functions are not replaced); add its hash to `src/db/guards.ts`.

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

### Outbox

Events are written with `OutboxPublisher.publish(tx, event)` (`src/outbox`) in the transaction of the change: the event and one
`outbox_deliveries` row per consumer are stored only if that transaction commits. The worker's `OutboxDispatcher` delivers them
(ADR 0006). Consumers are the names in `OUTBOX_CONSUMER_NAMES` (`src/outbox/consumer.ts`); a name is added in the same change as its
handler, because a row for a consumer nobody runs is never delivered. Events carry ids, flags, statuses, timestamps and integer minor units, nothing else (`src/common/payload-rules.ts`, also applied to job data).
The publisher refuses, with an `OutboxEventError` that names the key and never prints a value: keys with a secret word (the key is split into words, so
`pinCode`, `new_pin`, `otpCode`, `pwd`, `masterKey`, `accessKey`, `signingKey`, `hmac`, `bearer`, `refreshHash`, `cvc`, `seed`, `mnemonic`, `token`, `secret`,
`password`, `authorization`, `hash` all match), , also after NFKC), values shaped like an e-mail address, a phone number or a
card number (10 to 19 digits), a `Basic` or `Bearer` header, and the singleton key of a job; string values shaped like a secret (`$argon2...`, 64+ hex, `Bearer ...`, a JWT, a long token), NUL characters, lone surrogates, numbers that
are not safe integers (no NaN, Infinity or fractions: money is integer centavos), values that are not plain JSON (a `Date`, a class, `toJSON`), more than 8
levels, and more than 64 KiB.

- **At least once.** A round claims due rows with `FOR UPDATE SKIP LOCKED` (two workers do not wait for each other's rows) and a
  lease (`lease_token`, `leased_until`, 60 s by default); the claim commits before the handler runs. The lease, not `SKIP LOCKED`, is what keeps a
  delivery with one worker: a row stays claimed after the claim transaction ends because `leased_until` is in the future. A worker that dies leaves its claims; they become due again when the lease ends. Only the
  holder of the current lease can record a result, so a late result of a dead worker changes nothing. Time is the database clock.
- **A consumer must be idempotent** (`src/outbox/consumer.ts`): it can see an event twice and out of order. The dedupe key is `event.eventId`
  with the consumer name; the usual way is a unique key and `INSERT ... ON CONFLICT DO NOTHING` in the transaction of the effect.
- **Retries.** A failed delivery waits 5 s, 10 s, 20 s ... (capped at 15 min, with jitter; `packages/domain/src/outbox-retry.ts`), at most 10
  tries; a try is counted when it is claimed, so a handler that kills the worker also runs out. Then `status` is `failed`, `failed_at` is set
  and nothing picks it up again. A handler can throw `OutboxPermanentError` to fail at once, and one that runs longer than 30 s is failed.
- **`last_error`** holds only the error class and its short code (`Error`, `DatabaseQueryError:23505`), never a message, SQL or a value. The
  log has the same text.
- **Failed deliveries**: `OutboxService.listFailed({ consumer })`, `retryFailed(eventId, consumer)` and `retryAllFailed(consumer)` put them back with
  a fresh set of tries. There is no HTTP endpoint yet; when one is added it needs a permission and an audit record.
- **One loop per consumer.** Each consumer has its own loop and its own cap of running handlers (`concurrencyPerConsumer`, 10), so a consumer that hangs or
  is slow delays only itself. A handler that ignores its abort signal is failed at the timeout and the loop moves on.
- **Shutdown**: `stop()` stops claiming and waits for running handlers (`stopTimeoutMs`); what does not finish is delivered again. If the wait times out, the
  loops are still known and a `start()` before they end does nothing (never two sets of loops).
- **Lag alert.** Every minute the worker looks for a consumer whose oldest due delivery is older than `maxPendingAgeMs` (5 min) and for due deliveries of a
  consumer this process has no handler for (`OutboxDispatcher.checkLag`: an error log `outbox consumer is behind` and the `onLag` hook, which is where a metric goes).
- **Retention.** `purge_outbox_2(retention, empty_event_retention, batch_limit)` (migration 0009, SECURITY DEFINER like `purge_idempotency_keys`, application role
  only) deletes delivered deliveries older than the retention (never under 7 days) and then the events they leave empty. Never a pending or failed delivery.
  An event that never had a delivery goes only after `empty_event_retention` (default 180 days, never under 30). It deletes at most one batch (100 to 50000 rows,
  default 5000) per call; `OutboxPurger` calls it at worker start and daily (30 days / 180 days) and repeats until a call removes nothing (at most 100 calls), so a
  large backlog never becomes one huge transaction. Running it twice or after downtime is harmless. The first version `purge_outbox` (0008) deleted
  events without deliveries after 7 days; 0009 closed it to the application role and it is not used.
  **Open question (human decision):** is the outbox a transient queue (events can go once delivered) or a replayable log (a new consumer can be backfilled from
  old events)? Until it is decided the long retention for events without deliveries keeps the replayable option open.
- **Delivery states.** A trigger (migration 0008, ENABLE ALWAYS) makes `delivered` final and lets `failed` go back to `pending` only as a fresh start (attempts 0, no lease,
  no failure time), which is what the retry functions do.

Rules for a consumer (a new one ships with all of them):

1. It is idempotent by (consumer, `eventId`): events can arrive twice. 2. Order is not guaranteed, between events and between consumers. 3. The payload has ids,
   flags and integer minor units: read anything else from the database, with the permissions of the consumer. 4. It honours its `AbortSignal`. 5. It ships with its
   handler, with a backfill plan for events stored before its name existed (deliveries are created only for the names known at publish time, so the plan is a one-off
   job that inserts the missing `outbox_deliveries` rows for old events, in a migration or a reviewed script) and with the lag alert above (deliveries for a name without
   a handler show up as `no_handler`). 6. A pg-boss upgrade needs a reviewed migration that rechecks `pgboss.queue.table_name` before anything runs `job_table_run`.

The retry service functions are the only code that may lower `attempts` or leave `failed`; the database guard allows it only as a fresh start, but no other
caller should be written. Operator notes: a development database that applied the first version of migration 0007 or 0008 must be recreated (the checksum no longer
matches, and applied migrations are never edited); the schema `pgboss` is created by `pnpm db:bootstrap-roles` with a superuser, so a managed PostgreSQL where the
migration role cannot get that schema from a superuser needs it created by hand (`CREATE SCHEMA pgboss AUTHORIZATION <migration role>`) before `pnpm db:migrate`.

Later (not done): an HTTP endpoint for the failed list and the retry needs permission `system.outbox.retry`, a reason, an audit record and a rate limit, and stays
payload-free. Polling is every second per consumer; adaptive polling or LISTEN/NOTIFY can follow when the load needs it.

### Durable jobs (pg-boss)

Jobs in PostgreSQL (ADR 0002), added in the transaction of a change with `JobQueue.enqueue(tx, queue, data)` (`src/db/jobs`): the job exists
only if the change commits. pg-boss is pinned to 12.43.0 and normally creates its own schema and runs DDL, which the application role
cannot do and must not own, so:

- `pnpm db:bootstrap-roles` (superuser) creates the empty schema `pgboss` and gives it to the migration role, because the migration role has
  no CREATE on the database. Run it again after pulling migration 0007.
- Migration `0007_pgboss_schema.sql` holds pg-boss's own construction plan (`getConstructionPlans('pgboss', { createSchema: false })`, without the
  transaction lines) and the rights. `src/db/jobs/pgboss-migration.test.ts` compares it with the installed package: a version bump fails until a
  new migration (from `getMigrationPlans`) is added. The application role gets USAGE on the schema and DML on the tables, read-only on
  `pgboss.bam` (SQL that a migrating instance would run), and may call only `job_now` and `create_queue`.
- pg-boss runs with `migrate: false`, `createSchema: false`, no reindex, no queue statistics, no schedules, and on the process's own pool
  (so every pool limit applies). It checks at start that the schema is installed and not older. A queue with its own table
  (`partition: true`) is refused by the database: a CHECK keeps `pgboss.queue.table_name` at `job_common` and the application role cannot update `name`, `partition`
  or `table_name` (pg-boss's migration helpers run that name as SQL when the migration role upgrades it), nor `pgboss.version.version`. Queues are created with `JobQueue.ensureQueue` (policies: standard, short, singleton, stately, exclusive).
- A job handler can run more than once: make it idempotent, and give money work its own idempotency key. Job data follows the outbox payload rules (ids, flags, integer
  minor units); a failed job stores only the error class and code. Queues set `retentionSeconds` (14 days) and `deleteAfterSeconds` (7 days) themselves.
- The worker starts it (`JobQueueModule`, with upkeep); the API can add `JobQueueModule.register({ supervise: false, ... })` when a feature enqueues.

### Tests

- `pnpm test` needs no container and does not run the database tests.
- `pnpm test:integration` needs the local stack (`pnpm stack:up`) and `POSTGRES_SUPERUSER_PASSWORD` from `.env.admin`. It only runs against `POSTGRES_HOST` 127.0.0.1, `::1` or `localhost`, and `CLUB_IT_RUN_ID` (optional) must be 8 hex digits. It
  fails, not skips, when PostgreSQL cannot be reached. Each test file creates a database and roles of its own
  (`club_it_<run>_<n>`, `it<run>_<n>_app`) and removes them; the development database and its roles are not touched. After the
  run it checks that none are left. They log in through the published port as the real roles.

These folders arrive with later tasks: `src/modules` (from P1-11), `seed` (P1-20), `test` (P1-32). The foundation tables (03 section 3) are in `0002_foundation.sql`.
