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
| `club_migrator`        | `db:migrate`              | connect, USAGE and CREATE on schema `public`; owns the tables; not a superuser, no CREATEDB or CREATEROLE                                                                                                 |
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

### Sessions and refresh tokens (P1-15, `src/modules/sessions`)

- **One family per sign-in.** `operator_sessions.id` is the family id and the JWT `sid`. Only `SessionService.createFamily` makes one; login calls it inside its own transaction. Tokens are 256 random bits (43 base64url characters); the database holds only the SHA-256 (hex) of the token text. The lookup is by that hash, which is indexed and comes from a 256-bit secret, so timing reveals nothing an attacker can use.
- **Rotation** is one conditional UPDATE (`WHERE refresh_token_hash = $old AND revoked_at IS NULL AND expires_at > now`) plus the access token and the audit row, all in one transaction: an issuer or audit failure rolls the rotation back and the client keeps a token that works. The module never inserts into `operator_session_retired_tokens`; the database does.
- **Grace for a lost response.** A retired token is accepted ONCE, as a fresh rotation, when it is the most recently retired token of its family, was retired no more than the window ago (web 5 s, mobile 10 s, hard maximum 30 s, 0 = off; the server refuses to start above 30), the family is live, the operator is active and the route's app matches. The hash-only store cannot replay the same pair, so the current token (which the client probably never received) is retired and a new pair is returned. The window is measured from the BEGIN of the winner's transaction (`retired_at = now()`), so it is slightly shorter than the number says by the time that transaction took. Every grace use is audited (`graceUsed`) and logged with a per-family count (`graceUses`); the token is never in the log line; the third grace of one family in a process logs an error with `event: grace_rate_alert` (an alert threshold: a lost response does not happen three times). **Risk, stated plainly:** a thief who uses a stolen token inside the window receives a FULL rotation, a new refresh token and an access token, and the owner's current token is retired. Grace is once per token, not once per family, so a thief and the owner can leapfrog (each acts inside the window of the other's rotation) and both keep working for as long as they alternate fast enough; the first gap longer than the window makes the older token reuse and ends the family. That is why the window is short and the alert exists. **Deterministic outcomes** (tested): three parallel requests with one token give 200, 200 and 401 and the family is revoked; two lost responses in a row (the retry of a token that was itself graced) end the family. Anything else that is retired is reuse and revokes the family (401, `refresh_reuse_detected`). The security event is written in the revoke's own transaction inside a savepoint: if the audit fails, only the audit is rolled back, the revoke commits, and an error is logged with the family id (`security event could not be audited`). Reconcile query for such a family, to run from the retention job or by hand: `SELECT s.id FROM operator_sessions s WHERE s.revoked_reason = 'refresh_reuse_detected' AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.entity_type = 'operator_session' AND a.entity_id = s.id AND a.action = 'operator_session.refresh_reuse_detected');`. A logout with a retired cookie that the grace rule still accepts signs out normally, with no reuse event.
- **Order of retired tokens.** "Most recent" is read from `retired_at`, which the trigger stamps with `now()`, the START of the rotating transaction (a test pins this). A transaction that began before the winner's but rotates after it would stamp an older time, and the winner's next refresh would look like reuse. So the second step of a refresh (the grace-or-reuse decision, the only rotation that can happen after another rotation committed) always runs in a NEW transaction, which begins after the winner has committed. A normal rotation cannot invert the order: its UPDATE only matches a token that exists after the previous rotation committed. Tests: `order of retired tokens` (a request whose transaction began early; it fails if the second step runs in the first transaction) and the gated tests of the second step (family revoked between the steps: 401 and no new event; a normal rotation between the steps: reuse revoke). **Residual:** the order still rests on the database clock never stepping backwards between two rotations of one family (one host, NTP slewing); and two stamps can be equal. Follow-up for the retention migration (needs a security review): an identity column on `operator_session_retired_tokens` (`ADD COLUMN seq bigint GENERATED ALWAYS AS IDENTITY`, no new guard function) and `is_latest` computed from it under the family lock, so that the order does not depend on any clock.
- **Minimum interval.** A family rotates at most once per `minRotationSeconds` (default 5); a faster normal rotation answers 429 `rate_limited` with `Retry-After` and does not consume the token. Grace rotations are exempt. This bounds the growth of the retired table for a token holder. The integration tests set it to 0 except where they test it. A per-IP rate limit on both refresh routes belongs to the proxy and P1-16 hardening, not to this module.
- **Client requirement (packages/api-client, P1-23): single flight.** The server cannot make two tabs that present the same token end up with the same new token. Two parallel refreshes both succeed (the second through the grace rule), the browser keeps whichever `Set-Cookie` arrives last, and if that is the older one the NEXT refresh, 14 minutes later, is reuse and ends the family. The client must therefore serialize refreshes per browser: take a Web Lock (`navigator.locks.request('club-refresh', ...)`) around the refresh, re-read the shared state after getting the lock (another tab may have refreshed; use its access token via BroadcastChannel instead of calling again), and never run two refresh calls at once. On mobile one request at a time per app. A 429 means wait `Retry-After` seconds and retry, and a 429 never signs the user out. A refresh that races a password change or a disable can return an access token whose `auth_version` is already stale (the next request then answers 401): the client treats that 401 as 'refresh again', not as an error, and a 401 on the refresh itself as signed out. This is a requirement of P1-23, not built here.
- **Web cookie and CSRF.** `__Secure-club_refresh; HttpOnly; Secure; SameSite=Strict; Path=/api/v1/auth`, no `Domain`, Max-Age from the database clock. The cookie routes need an exact `Origin` on the allow-list and `X-Requested-With: club-web`, checked before the cookie is read. Two cookies of that name are treated as no cookie, so refresh answers 401 and a sign-out with a valid bearer token and a duplicated cookie signs the bearer session out and clears the cookie. **Cookie tossing (known weakness):** a host that can set cookies for the parent domain (a sibling subdomain) can plant a second cookie of this name with a `Domain` attribute. The `__Secure-` prefix does not stop that, the planted cookie survives a new login (the server's Set-Cookie has no Domain, so it creates a second cookie instead of replacing it), and refresh keeps failing until the planted cookie expires or the user clears cookies. Options for the human (nothing is implemented for the contract change): (1) the `__Host-` prefix, which forbids a Domain and requires `Path=/`; it needs the contract's `Path=/api/v1/auth` changed to `/`, so the cookie is sent to every route (acceptable with SameSite=Strict, more exposure); (2) try each presented cookie and rotate only the one that belongs to a live family. Option 2 is NOT implemented because it cannot be shown safe: an attacker who plants the cookie of their OWN valid session would get the victim's browser signed in to the attacker's session when that cookie is tried first (session fixation). Recommendation: option 1 in a later contract revision, and keep every sibling host of the club domain trusted.
- **Per-request check** (`SessionService.authenticate`, used by `OperatorAuthGuard`): one SELECT with two primary-key lookups (session and operator) run through `Database.withTransaction`, so on the wire it is BEGIN, SELECT, COMMIT. Roughly 0.5 ms on the same host; a read-only single-statement method on `Database` would save two round trips (proposed follow-up). `authCacheMs` (default 0, maximum 5000) serves a positive answer from process memory. Every revoke made through the sessions module drops the entry (sign-out, remote sign-out, reuse, `permission_revoked`; `revokeAllOfOperator` and `changeOwnPassword` clear all, and their caller should call `invalidateAuthCache()` again after its commit, because a request between the clear and the commit can refill the entry with the old state). Another API process sees a revoke up to `authCacheMs` later, and a disable, reset, role change or forced password change made by another module in the same process does NOT clear the entry. Any module that does that (P1-17, P1-18) must call `SessionService.invalidateAuthCache()` after commit (or `revokeAllOfOperator`), or `authCacheMs` must stay 0.
- **Password change** is `SessionService.changeOwnPassword(tx, ...)`, called inside the change-password transaction of P1-14. It lives in the sessions module although it updates `operators`, because it owns the `club.keep_session` rule; P1-14 must call it and must not set `club.keep_session` itself. It locks the operator row first (same order as disabling). The caller must issue a new access token afterwards (`auth_version` rose).
- **Retention of retired tokens is not done.** About 96 rows a day per active session (one per refresh every 15 minutes), forever. Follow-up task (it blocks any non-development deployment): a new SECURITY DEFINER function `purge_session_history(interval)` in a later migration that deletes `operator_session_retired_tokens` rows of sessions that ended (revoked or past `expires_at`) more than 1 day ago, and rows past `absolute_expires_at`; the application role gets no DELETE right, the function is registered in `src/db/guards.ts` (guard function list, SECURITY DEFINER allow-list, fingerprint) and called from the retention job, like `purge_login_attempts`.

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

These folders arrive with later tasks: `src/modules` (from P1-11), `seed` (P1-20), `test` (P1-32). The foundation tables (03 section 3) are in `0002_foundation.sql`.
