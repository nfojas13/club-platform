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

## Operator sign-in (P1-14)

`src/modules/auth`. Only `src/main-api.ts` turns it on (`withAuth: true`): the API then refuses to start without the two keys
below, and in production without `TRUST_PROXY`. Make each key with `openssl rand -base64 48` (43 or more base64 characters, not
a repeating or ascending pattern, not the same as the other key, no placeholder words). None may be committed or logged.

| Variable                                                                     | Default           | Notes                                                                                                                                                                                                                              |
| ---------------------------------------------------------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AUTH_JWT_SIGNING_KEY`                                                       | required          | HMAC key of the access tokens (HS256 pinned in code; `kid` is `AUTH_JWT_KEY_ID`, default `k1`)                                                                                                                                     |
| `AUTH_IDENTIFIER_HMAC_KEY`                                                   | required          | Keys the user names stored in `login_attempts`. Changing it forgets all counters                                                                                                                                                   |
| `TRUST_PROXY`                                                                | see notes         | `false`, a hop count 1 to 10, or a comma list of proxy addresses or CIDR ranges (`true` and `/0` are refused). Unset means `false` and is **refused in production**                                                                |
| `AUTH_ACCESS_TOKEN_TTL_SECONDS`                                              | `900`             | 60 to 3600                                                                                                                                                                                                                         |
| `AUTH_ARGON2_MEMORY_KIB`, `AUTH_ARGON2_TIME_COST`, `AUTH_ARGON2_PARALLELISM` | `65536`, `3`, `1` | Argon2id: 64 MiB, 3 passes, 1 lane (RFC 9106 second option, above the OWASP minimum of 19 MiB and 2). Minimums 19456 and 2                                                                                                         |
| `AUTH_HASH_CONCURRENCY`, `AUTH_HASH_QUEUE_MAX`                               | `2`, `32`         | Argon2id runs at once, and callers waiting for a turn; beyond that login answers 429 at once                                                                                                                                       |
| `AUTH_LOGIN_IP_MAX_IN_FLIGHT`                                                | `4`               | Login requests of one client key in progress at once; the next answers 429 (Retry-After 1) before any database or hash work                                                                                                        |
| `AUTH_LOGIN_MAX_DELAYED`, `AUTH_LOGIN_IP_MAX_DELAYED`                        | `1000`, `2`       | Requests asleep in a delay band at once, over all clients and per client key. When a cap is full a client **without failures of its own is served without the delay**; only a client that already has failures is refused with 429 |
| `AUTH_LOGIN_AUDIT_MAX_FAILURES`                                              | `5`               | Failed logins of one operator audited per window (the first failure of a pair, until the cap); the detail stays in `login_attempts`                                                                                                |
| `AUTH_REHASH_ON_LOGIN`                                                       | `true`            | Upgrade a hash that is weaker than the configured cost at the next successful login (see below)                                                                                                                                    |
| `AUTH_MAX_SESSIONS_PER_OPERATOR`                                             | `20`              | Live sessions per operator; a new login ends the oldest ones with reason `session_limit`                                                                                                                                           |
| `AUTH_LOGIN_PAIR_MAX_FAILURES`, `AUTH_LOGIN_PAIR_WINDOW_SECONDS`             | `5`, `900`        | Failures per (user name, client key) before that pair is refused                                                                                                                                                                   |
| `AUTH_LOGIN_PAIR_BASE_WAIT_SECONDS`, `AUTH_LOGIN_PAIR_MAX_WAIT_SECONDS`      | `30`, `900`       | The refusal lasts 30 s after the fifth failure, doubling with each further failure, up to 15 minutes. The window must not be shorter than the longest wait                                                                         |
| `AUTH_LOGIN_USER_MAX_FAILURES`, `AUTH_LOGIN_USER_WINDOW_SECONDS`             | `50`, `3600`      | Failures per user name over all addresses before logins for it are delayed (never refused). The first trip per window is logged as `login_throttle_user_band_tripped` and audited                                                  |
| `AUTH_LOGIN_IP_MAX_FAILURES`, `AUTH_LOGIN_IP_WINDOW_SECONDS`                 | `200`, `900`      | Failures per client key over all user names before logins from it are delayed                                                                                                                                                      |
| `AUTH_LOGIN_IP_REFUSE_MULTIPLIER`                                            | `5`               | At this many times the per-address limit, logins from that address are refused with 429 (Retry-After 60) before hashing and without writing a row                                                                                  |
| `AUTH_LOGIN_DELAY_MS`                                                        | `5000`            | The delay of the two delay bands                                                                                                                                                                                                   |

- **Passwords.** Argon2id PHC strings (`$argon2id$v=19$m=..,t=..,p=..$`); the parameters live in the string, so a hash made with
  other settings still verifies. Passwords are NFKC-normalized before hashing. The library is `@node-rs/argon2` (MIT, prebuilt
  binaries for Windows, Linux and macOS, no compiler). The dummy hash for unknown accounts is made at start-up.
- **Hash upgrade.** After a successful login a hash that is below the configured cost in **any** dimension (memory, passes, lanes) is replaced in the same transaction by one that has the larger of the stored and the configured value in **every** dimension, so no cost is ever lowered and instances with different settings cannot flip a hash back and forth. The upgrade is skipped, silently, when no hash slot is free. The database treats the change like a password change: **the operator's other sessions end once and `auth_version` rises** (the new session is kept with `club.keep_session`). Tell operators before raising the Argon2 settings, or set `AUTH_REHASH_ON_LOGIN=false`.
- **Client address.** Only `req.ip`, which Express derives from `TRUST_PROXY`: the peer address when it is `false`, otherwise
  the address the named proxies saw. Nothing reads `X-Forwarded-For` itself. The throttle keys IPv4 per address and IPv6 by its
  /64 network. A deployment must state its topology (`TRUST_PROXY=1` behind one reverse proxy, `false` when directly exposed).
- **Audit and storage.** Failed logins of an unknown name are in `login_attempts` only. For an existing operator the audit gets
  the first failure per (operator, address) window, the start of a lock (`operator.login_throttled`), the first trip of the
  per-username band, and an owner's unlock (`operator.login_unlocked`). A correct password without `mobile.use` on the mobile
  login is audited as `operator.login_failed` with cause `mobile_not_permitted`. The strike is written before the failure audit,
  which runs in a savepoint: a failing audit cannot lose the strike. An unlock is a success row for the name at address
  `0.0.0.0` in `login_attempts` (the application role cannot delete there).
- **Retention.** `login_attempts` grows with every login. **`SELECT purge_login_attempts(interval '90 days')` must be scheduled in
  the worker** (P1-13 owns the scheduler); until then the table is unbounded.
- **Deployment: rate limit at the proxy.** The in-process limits protect one instance. The reverse proxy must also limit the
  login routes per client address, for example nginx `limit_req_zone $binary_remote_addr zone=login:10m rate=5r/s;` with
  `limit_req zone=login burst=10 nodelay;` on `/api/v1/auth/login`, `/api/v1/auth/mobile/login` and `/api/v1/auth/refresh`, and
  `limit_req_status 429`. It is the only limit shared by several API instances. Key it on the client network, not on the raw address, so that IPv6 matches the server (IPv6 by its /64):
  `map $remote_addr $login_key { ~^(?<net>([0-9a-f]{1,4}:){3}[0-9a-f]{1,4}): $net; default $remote_addr; }` and
  `limit_req_zone $login_key zone=login:10m rate=5r/s;`. The pattern covers addresses written with four groups; a compressed
  form such as `2001:db8::1` falls into its own key, so treat this as a coarse limit and keep the server's /64 keying as the rule.
- **Residual risks to know.**
  - _Shared club address._ Everyone on the club's Wi-Fi shares one client key. A customer who types five wrong passwords for
    the manager's name locks that (name, address) pair for 15 minutes (30 s after the fifth failure, doubling). Until the
    known-address exemption exists (human decision pending) the manager signs in from another network, or waits. The
    owner unlock exists only as a service function (`UnlockService`); it has no endpoint yet.
  - _Timing oracle._ An existing operator's first failure also writes an audit row after the strike, a millisecond or so
    more than an unknown name costs, against tens of milliseconds of Argon2id. It is written after the strike and inside a
    savepoint; no equal-cost dummy write is made, because that would write rows. A statistical comparison over many
    attempts could in principle tell the two apart.
  - _Change-password retries._ `POST /auth/change-password` has no stored idempotent response (a 204 with passwords in the
    request must store nothing). A client retry after a lost response sees `current_password_incorrect` (the password
    already changed) and counts one strike against the session. `withIdempotency` of P1-12 fixes the replay at merge.
- **Rules for the P1-15, P1-16 and P1-17 merges.**
  - P1-15 (refresh, logout): reuse `normalizeIp`, `LoginGate` and the savepoint pattern (`isolated`); refresh needs its own
    in-flight cap and its own proxy rate limit; the refresh cookie constants are in `refresh-cookie.ts`.
  - P1-16 (permission guard): replaces `OperatorBearerGuard` and enforces `passwordChangeOnly` on every route except
    `/auth/me`, `/auth/logout` and `/auth/change-password`; the access token's `scp` is a hint, the database flag decides.
  - P1-17 (operators API): the unlock endpoint (`POST /operators/{id}/unlock-login`) sits behind the owner permission and calls
    `UnlockService`; a future known-address exemption may skip **only** the per-username band (`skipUserBand` in
    `throttle.ts`), never the pair wait or the flood refusal.
  - After P1-11: replace `InlineAuditWriter` with `AuditService` and register `AUTH_AUDIT_ACTIONS`. After P1-12: replace
    `requireIdempotencyKey` with `withIdempotency`.
  - Before production: schedule `purge_login_attempts` in the worker, set `TRUST_PROXY`, the proxy limits and both keys.
- **Key rotation (`kid`).** Tokens carry the `kid` of the key that signed them and only that key is accepted today, so changing
  `AUTH_JWT_SIGNING_KEY` ends all access tokens (at most 15 minutes; refresh tokens are unaffected). A later task adds a list
  of verify-only keys; until then rotate at a quiet hour, or by raising `AUTH_JWT_KEY_ID` together with the key.
- **Privacy.** `deviceLabel` is free text the user typed and may identify a person or a phone. It is stored on the session and in
  the audit entry of the login, and shown in the session list; it is never logged. Advise operators not to put names in it.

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
