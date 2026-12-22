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

### Permission guard

Code: `apps/server/src/auth/permissions/`. The global `PermissionGuard` and the start-up `RouteAccessVerifier` are part of `ApiModule`; no HTTP process runs without them.

- **Every route** carries one of `@Public()` (method level only; a class-level one stops the start), `@AnyOperator()` or `@RequirePermission(key, scope, ...)`, matching the contract's `x-public`, `x-any-operator`, `x-required-permission`, `x-permission-scope` and `x-allowed-while-password-change`. A route that is unmarked, not in the contract, or different from it prevents start-up. A `branch-filtered` route declares exactly one of `resources` (records in the path; every path parameter must be covered; all records must lie in one branch), `branchFrom` (a branch id in body or query) or `list: true` (the handler filters with `caller.permissions.branchesFor`).
- **Answers:** 401 (no sign-in, disabled operator, old `auth_version`, dead session), 403 `password_change_required` / `temporary_password_expired`, 403 (key missing everywhere; wins over 404), 404 (record missing, or in a branch where the key is not held: one identical body). The database is read on every request; there is no cache, so staleness is zero (a cache would need its own invalidation proof).
- Rules for services and handlers:
  1. **P1-15's `PrincipalSource`** must verify the token signature, audience and expiry, and the session, on every request, and take identity only from the verified token. It never reads a header or an earlier middleware's property. The guard then checks operator status, `auth_version` and the session row. A `testOnly` source is refused when NODE_ENV is production.
  2. **Scope every query.** On a resource route use `caller.branchId` (the stored branch of the target) in the predicate, never a branch id from the request. On a list use `branchesFor` (`all` means every _active_ branch; archived branches are listed only on request). Resolvers must read an immutable branch column.
  3. **Any id sent in a body** (branch, parent, target operator) is authorised by the handler against the snapshot, with the same 404 rule; child lookups are constrained by the authorised parent (`WHERE parent_id = $authorised`).
  4. **Operator and permission-set management** re-loads the caller and the target inside the write transaction, under locks, with `PermissionService.loadForUpdateIn(tx, caller)` and `loadTargetGrantsIn(tx, target)` (never `loadIn`, which locks nothing), and runs the subset (`covers`), grant-escalation (`canGrantSet`, `canEditPermissionSet`), owner-required and last-owner checks there. The guard's earlier snapshot is not reused for a write.
  5. **Every key or scope change** goes through `packages/contracts` first.
  6. **A new transport** (WebSocket, queue consumer) needs its own deny-by-default guard that reuses `PermissionService`; the HTTP guard denies other contexts unless the handler is `@Public()`.
  7. **No raw handlers:** `app.use`, `app.get`/`post`... and the HTTP adapter bypass the guard. A test allows only the request-id middleware and the final 404.
  8. **Errors** have fixed text: no ids, SQL or key names.

#### What P1-15 must do

- Write a `PrincipalSource` that verifies the access token (signature, audience, expiry) on every request and returns `{ operatorId, sessionId, authVersion }` from the verified token only; never from a header or other request property.
- Add its class to the private allow-list in `principal.ts` (read through `isProductionPrincipalSource`); a production process refuses any other source. Wire it through `createApiApp(..., { principalSource, imports })` in `runApi`, where `imports` provides what the source injects.
- Keep `operator_sessions.expires_at` and `absolute_expires_at` true: the guard treats a session past either as dead (401).
- The three routes allowed during a password change carry `allowedWhilePasswordChange`; the guard enforces the rest.

#### What P1-17 / P1-18 must do

Run every operator or permission-set write in a **READ COMMITTED** transaction (the loaders refuse any other level: a fixed snapshot would hide what a concurrent editor committed). Lock in exactly this order, each lock in its own statement before the rows it protects are read:

1. The caller's operator row `FOR SHARE`, then the caller's permission-set rows `FOR SHARE` (own statement, ordered by id), then their items: `PermissionService.loadForUpdateIn(tx, caller)`. Run it first. Never reuse the guard's snapshot for a write.
2. The target's operator row `FOR UPDATE`; then the target's set rows `FOR SHARE` (own statement), then items: `loadTargetGrantsIn(tx, target)`. It includes a disabled target and archived-branch assignments, returns the **canonical id of the database row**, and throws a 404 (the same as an invisible record) if the target is missing.
3. The sets about to be granted `FOR SHARE` (own statement, before their items are read): `loadSetsForGrantIn(tx, setIds)`. A set missing from the result does not exist: refuse.
4. The branch row `FOR SHARE` (`FOR UPDATE` when archiving), and re-read `branches.status` there: the guard does not know branch status, so a handler that writes to a branch refuses an archived one itself (`caller.branchArchived` says when the resolver knew it). A `list: true` route with `all: true` filters by branch status itself.
5. A set edit or delete locks the set row `FOR UPDATE` and bumps `version`. Two writers that both hold a share lock and want the update lock deadlock (40P01); `withTransaction` retries and the loser then sees the winner's change. A writer that still loses every retry gets a 409 `conflict` with `Retry-After`.
6. Ordinary writes (not operator or set management) also re-check the permission inside their own READ COMMITTED transaction with `loadForUpdateIn`, run first. `loadIn` takes no lock and is only for reads.

Rules to apply on those in-transaction grants:

- "Self" comes from ids: `canManageOperator(caller, target, { callerId: me.operatorId, targetId: target.operatorId })`, both taken from the database rows (canonical form), never a flag computed from request text (the same row can be written in upper case, with braces or without hyphens). Nobody edits their own assignments; only an Owner touches an Owner; the target must be covered.
- Check with `canGrantSet`, `canEditPermissionSet` (scopes, assignees and usage read in the same transaction, archived branches included; `{ unused: true }` only when no assignment was found; a removal also needs `covers` on every assignee).
- Refuse removing or disabling the last Owner under the lock (ADR 0017).
- Audit every change in the same transaction. Disable, reset and revoke bump `auth_version` under the target lock (status, password and PIN changes already do it in the database).
- Use `caller.branchId`, never an id from the request, in predicates; filter lists with `branchesFor`.
- Only the operator-admin repository (`db/operator-admin-repository.ts`) may write `operator_assignments` or `permission_set_items`; a test fails if any other file does.
- `list: true` is for GET only, and a write that names its branch with `branchFrom` must set `required: true`; the verifier refuses both mistakes.
- Optional: lock the session row `FOR SHARE` as well if a write must not outlive a sign-out that happens mid-request; the guard already checked the session at the start.
- Raw handlers: the scan test also looks for `getHttpServer()`, `.route(`, `Router(`, `createServer(`, `express(`, `.on('request'` and `.get(`/`.post(` on app-like receivers, in .ts, .js and .mjs files under `src`.
