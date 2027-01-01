# Server

NestJS server, one codebase and three entry points. The API and the worker share the modules; the LAN
helper (ADR 0025) loads none of them.

| Entry point              | Command (after `pnpm --filter @club/server build`) | Does                      |
| ------------------------ | -------------------------------------------------- | ------------------------- |
| `src/main-api.ts`        | `pnpm --filter @club/server start:api`             | HTTP API under `/api/v1`  |
| `src/main-worker.ts`     | `pnpm --filter @club/server start:worker`          | Background jobs, no HTTP  |
| `src/main-lan-helper.ts` | `pnpm --filter @club/server start:lan-helper`      | Discovery and Wake-on-LAN |

All three read the environment (their `start:` scripts also load `.env` in the repository root if it exists)
and stop on SIGTERM or SIGINT.

## LAN helper (P2-37, P2-15)

Answers the discovery question of the contract (one JSON object in one UDP datagram to port 47810, 200 bytes
at most) to its sender, and ignores everything else. It reads `LAN_HELPER_HTTPS_PORT` (required: the HTTPS
port to name) and `LOG_LEVEL`, opens no database and needs no key. Production runs it on the host network
([infra/production](../../infra/production/README.md#finding-the-server-lan-helper)).

It also wakes PCs, only when the API asks over a local socket, never because of a network message
([ADR 0025](../../docs/adr/0025-wake-on-lan-sender.md), "Wake-on-LAN in detail"). The helper and the API both
read `LAN_HELPER_SOCKET`: an absolute path of at most 107 bytes, on Windows a pipe name
(`\\.\pipe\club-lan-helper`). It is optional; anything else stops the start. Without it the helper only
answers discovery and the API answers `wake_unavailable`. A packet goes to UDP port 9 of the broadcast
address of every IPv4 network of the machine (not Docker's own bridges), so a development setup with the
setting sends real packets. `sent` in the API never means that the PC woke. A named pipe has weaker access
rules than the socket folder of production; use it for development only.

## Configuration

Checked at start-up. A wrong or missing value stops the process with exit code 1 and a message that names the
variable and never prints its value.

| Variable                                                                                              | Default                  | Notes                                                                                                                                             |
| ----------------------------------------------------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                                                                        | required                 | `postgres://` or `postgresql://`. The application role (`club_app`), never the superuser                                                          |
| `MIGRATION_DATABASE_URL`, `POSTGRES_SUPERUSER_PASSWORD`, `POSTGRES_SUPERUSER`, `MIGRATOR_DB_PASSWORD` | -                        | In `.env.admin`, for the `pnpm db:*` commands only. The API and the worker refuse to start in production when one of them is in their environment |
| `DB_POOL_MAX`, `DB_IDLE_TIMEOUT_MS`, `DB_CONNECT_TIMEOUT_MS`                                          | `10`, `30000`, `5000`    | Connection pool of each process                                                                                                                   |
| `DB_STATEMENT_TIMEOUT_MS`, `DB_LOCK_TIMEOUT_MS`, `DB_IDLE_IN_TX_TIMEOUT_MS`                           | `30000`, `5000`, `10000` | PostgreSQL ends a statement that runs, a statement that waits for a lock, and a transaction that sits idle, longer than this                      |
| `DB_TX_BUDGET_MS`                                                                                     | `30000`                  | Longest `withTransaction` may take with retries and waits; checked between attempts                                                               |
| `MIGRATION_LOCK_WAIT_MS`                                                                              | `60000`                  | `pnpm db:migrate` only: how long it waits for another run                                                                                         |
| `DB_TX_MAX_ATTEMPTS`                                                                                  | `4`                      | Runs of a transaction at most when it meets a deadlock or serialization failure (1 to 10)                                                         |
| `REDIS_URL`                                                                                           | required                 | `redis://` or `rediss://`. Not used until a later task                                                                                            |
| `API_PORT`                                                                                            | `3000`                   | 1 to 65535                                                                                                                                        |
| `HOST`                                                                                                | `127.0.0.1`              | Not `localhost`: see `infra/compose/README.md`                                                                                                    |
| `INTERNAL_PORT`                                                                                       | `3001`                   | Internal listener: health and metrics (below). 1 to 65535, not `API_PORT`                                                                         |
| `INTERNAL_HOST`                                                                                       | `127.0.0.1`              | Where the internal listener binds. Never expose it: it has no sign-in                                                                             |
| `LOG_LEVEL`                                                                                           | `info`                   | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent`                                                                                    |
| `SHUTDOWN_TIMEOUT_MS`                                                                                 | `10000`                  | Longest wait for requests to finish before exit code 1                                                                                            |
| `SHUTDOWN_GRACE_MS`                                                                                   | `1000`                   | After a stop signal, `/health/ready` fails for this long before the API closes (0 to 30000). Counts in the timeout                                |
| `NODE_ENV`                                                                                            | `development`            | `development`, `test` or `production`                                                                                                             |

## Adding PCs (P2-06)

A PC asks `GET /api/v1/devices/proof`, then `POST /api/v1/devices/hello`; both are public and need a live
setup key. Staff make and revoke setup codes under `/api/v1/branches/{branchId}/setup-codes`
(`devices.manage`). The API reads:

| Variable                            | Default | Meaning                                                                                                                                                           |
| ----------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PC_SERVER_NAME`                    | derived | Name in the server certificate, `:port` if not 443. Left out: the host of the only https origin in `AUTH_ALLOWED_ORIGINS`; without one, making a code answers 503 |
| `PC_MAX_ACTIVE_PER_BRANCH`          | `500`   | Active PCs a branch holds; one more is 409 `device_limit`. Known PCs, blocked and removed ones do not count                                                       |
| `PC_ADD_MAX_PER_BRANCH`             | `250`   | New PCs per branch within the window; known PCs do not count                                                                                                      |
| `PC_ADD_WINDOW_SECONDS`             | `600`   | That window                                                                                                                                                       |
| `PC_REQUEST_BURST`                  | `600`   | Proof questions and hellos (each) one client address may send at once                                                                                             |
| `PC_REQUESTS_PER_SECOND`            | `10`    | The steady rate after that                                                                                                                                        |
| `STAFF_CODE_PC_MAX_FAILURES`        | `5`     | Wrong staff unlock codes one PC may type within its window                                                                                                        |
| `STAFF_CODE_PC_WINDOW_SECONDS`      | `300`   | That window                                                                                                                                                       |
| `STAFF_CODE_BRANCH_MAX_FAILURES`    | `20`    | Wrong staff codes over all PCs of a branch within its window                                                                                                      |
| `STAFF_CODE_BRANCH_WINDOW_SECONDS`  | `900`   | That window                                                                                                                                                       |
| `MEMBER_LOGIN_WINDOW_SECONDS`       | `900`   | How long a wrong member password at a PC counts                                                                                                                   |
| `MEMBER_LOGIN_PC_MAX_FAILURES`      | `5`     | Wrong passwords of one name at one PC before it is refused                                                                                                        |
| `MEMBER_LOGIN_PC_BASE_WAIT_SECONDS` | `30`    | First wait of that refusal; it doubles                                                                                                                            |
| `MEMBER_LOGIN_PC_MAX_WAIT_SECONDS`  | `900`   | Longest wait                                                                                                                                                      |
| `MEMBER_LOGIN_NAME_MAX_FAILURES`    | `20`    | Above this many for one name over all PCs, one attempt per spacing                                                                                                |
| `MEMBER_LOGIN_NAME_SPACING_SECONDS` | `30`    | That spacing                                                                                                                                                      |
| `MEMBER_LOGIN_IP_MAX_FAILURES`      | `50`    | Above this many from one address, each attempt is delayed                                                                                                         |
| `MEMBER_LOGIN_IP_DELAY_MS`          | `2000`  | That delay; at most 4000                                                                                                                                          |

## Health and metrics

The API process has a second, internal listener (ADR 0017) on `INTERNAL_HOST:INTERNAL_PORT`:
`GET /api/v1/health/live`, `GET /api/v1/health/ready` and `GET /api/v1/metrics` (Prometheus text). It serves
nothing else, and the public port answers 404 for these paths. The reverse proxy must not forward it. In tests,
`createInternalApp(config, logger, app.get(HealthService))` of `src/bootstrap/run.ts` builds it, and
`runApi` returns `internalApp` and `internalPort`. The worker has no listener.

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
| `AUTH_ALLOWED_ORIGINS`                                                       | empty             | Comma-separated exact origins (`https://manager.example.com`) that may call the cookie routes and sign in from a browser. Empty: web refresh and browser sign-in refuse everything and the server warns at start-up                |
| `AUTH_REFRESH_GRACE_WEB_SECONDS`, `AUTH_REFRESH_GRACE_MOBILE_SECONDS`        | `5`, `10`         | A lost refresh response may be retried once with the replaced token inside this window. 0 = off, maximum 30                                                                                                                        |
| `AUTH_REFRESH_MIN_ROTATION_SECONDS`                                          | `5`               | A session family rotates at most once per this many seconds (429 with Retry-After otherwise). 0 to 3600                                                                                                                            |
| `AUTH_LOGIN_PAIR_MAX_FAILURES`, `AUTH_LOGIN_PAIR_WINDOW_SECONDS`             | `5`, `900`        | Failures per (user name, client key) before that pair is refused                                                                                                                                                                   |
| `AUTH_LOGIN_PAIR_BASE_WAIT_SECONDS`, `AUTH_LOGIN_PAIR_MAX_WAIT_SECONDS`      | `30`, `900`       | The refusal lasts 30 s after the fifth failure, doubling with each further failure, up to 15 minutes. The window must not be shorter than the longest wait                                                                         |
| `AUTH_LOGIN_USER_MAX_FAILURES`, `AUTH_LOGIN_USER_WINDOW_SECONDS`             | `50`, `3600`      | Failures per user name over all addresses before logins for it are delayed (never refused). The first trip per window, and the first after an unlock, is logged as `login_throttle_user_band_tripped` and audited                  |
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
  login is audited as `operator.login_failed` with cause `mobile_not_permitted`. All entries go through `AuditService` (P1-11);
  `AuthModule` registers `AUTH_AUDIT_ACTIONS` with its registry at start-up (the audit module is global, so there is one
  registry). The success entry and the password-change entry are written in the same transaction as the session or the new hash.
  **A failed `AuditService.record` poisons its transaction** (it can never commit, a savepoint does not help), so the failure
  entries are never written in the strike's transaction: the strike commits first, then a second transaction takes the
  operator's advisory lock, re-checks the per-operator cap and writes the entries. If that fails, only the entries are lost
  (logged as `audit_failed`) and the answer is the same as without the failure. An unlock is a success row for the name at address
  `0.0.0.0` in `login_attempts` (the application role cannot delete there).
- **Retention.** `login_attempts` grows with every login; the worker removes rows older than 90 days (see "Scheduled purges"). A deployment without a running worker keeps them all.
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
    known-address exemption exists (human decision pending) the manager signs in from another network, waits, or has
    another owner unlock the name (`POST /operators/{id}/unlock-login`; the web app has no button for it yet).
  - _Timing oracle._ The failure path of an existing operator does more database work than that of an unknown name, and
    this is a difference of several round trips, not of one millisecond. After the strike, for an existing operator,
    `auditFailure` can run up to two count queries inside the recording transaction (the audited failures of the window when
    the name already has failures, and the band check once the per-username limit is near), and the entries are then written in a
    second transaction (BEGIN, advisory lock, a cap re-check count, the audit INSERT, COMMIT) before the 401 is sent. An unknown
    name does none of this (only the band's log line). Expect a few milliseconds more on a local database and more on a remote
    one; this has NOT been measured. Argon2id runs for tens of milliseconds on both paths, but a statistical comparison over many
    attempts can tell the two apart, in particular on the first failure of an (operator, address) pair. No equal-cost dummy write
    is made, because that would write rows. Mitigations if it matters: write the entries after the response is sent, or add a
    random delay to the failure path (not built).
  - _Password material in `idempotency_keys`._ Password change stores, in `idempotency_keys.request_hash`, a keyed HMAC-SHA-256 (key `IDEMPOTENCY_HMAC_KEY`) over the scope and both the old and the new password. No password, hash or response body is stored. To use it an attacker needs both read access to the database and the HMAC key, and would then still have to guess the password offline (the HMAC is fast, unlike Argon2id, so a weak password is guessable with both in hand). The owner accepted this for now, on the condition that the 24-hour purge is running in production; while the worker is down, rows (and so these HMACs) stay.
  - _Change-password limit._ The wrong-password limit (5 per operator per 15 minutes) is reserved before the password is checked: a short transaction under a per-operator advisory lock counts and writes the strike, then Argon2 runs with no transaction open. A right password writes a cancelling row (net count = failures minus successes), so it never burns the allowance; a crashed request's strike ages out with the window. Parallel requests beyond the limit get 429 without any hashing.
  - _Change-password retries._ `POST /auth/change-password` uses the idempotency layer (P1-12): the scope is the operator and
    the route, the request hash an HMAC over the two passwords, the stored response a 204 with no body, so no password and no
    secret is stored. A successful change raises `auth_version`, so a retry with the same (old) token is a 401 before it
    reaches the key: a lost 204 is not replayed to the client, the client signs in again. Only two requests that both passed
    the guard before the change can meet at the key; the second replays the 204. The key is read and written only around the
    final write: the wrong-password strikes, the policy check and the Argon2 work happen before it (a refusal inside the
    operation would roll a strike back, and hashing inside it would hold a pool connection).
- **Rules for the P1-15, P1-16 and P1-17 merges.**
  - P1-15 (refresh, logout): in place (see "Sessions and refresh tokens"). It keeps `AccessTokenPrincipalSource` as the production principal source (no second class is needed), refuses an operator whose temporary password expired at refresh and revokes the session, and writes refusal-proof state in its own transaction. **Not done: an in-flight cap per client address on the refresh routes** (`LoginGate`); the proxy rate limit below covers `/auth/refresh`, and `/auth/mobile/refresh` should be added to it.
  - P1-16 (permission guard): in place. Login and mobile login are `@Public()`, change-password is
    `@AnyOperator({ allowedWhilePasswordChange: true })`. `AccessTokenPrincipalSource` verifies the token (signature, issuer,
    audience, type, key id, expiry) and returns `{ operatorId, sessionId, authVersion }` from it only; the guard checks the
    operator, `auth_version` and the session row in the database on every request. The access token's `scp` is a hint, the
    database flag decides.
  - P1-17 (operators API): in place (see "Management lock"), with the unlock endpoint
    (`POST /operators/{id}/unlock-login`, owners only, calling `UnlockService`). A future known-address exemption may skip **only** the per-username band (`skipUserBand` in
    `throttle.ts`), never the pair wait or the flood refusal.
  - Login and refresh never use idempotency (R4). Any new auth write that audits uses `AuthAuditWriter`, the only code that
    makes an `AuditContext` in this module.
  - Before production: run the worker (it purges, see "Scheduled purges") and watch its alerts from outside, set `TRUST_PROXY`, the proxy limits and both keys.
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

The first owner and the demo data come after this: see "First owner and demo data" below.

Both commands build the server first and read `.env` and `.env.admin` in the repository root. `start:api` and `start:worker` read `.env` only. They print what they did and never a
password or connection string.

### First owner and demo data (P1-20, `src/setup`)

Run these after `pnpm db:migrate`, in the repository root.

```bash
pnpm db:create-owner   # once per club: the organization and its first owner
pnpm db:seed           # development only: demo branches, permission-set presets and operators
```

- Both connect with `DATABASE_URL` (the application role) from `.env` and never read `.env.admin`. They refuse a
  database that is not fully migrated, like the API.
- `db:create-owner` asks for the organization name, currency (PHP only, **permanent**), time zone, language, user
  name, display name and the password, typed twice and not shown. It needs an interactive terminal (PowerShell or
  Windows Terminal; not a pipe, not Git Bash's own window). It then shows a summary without the password; type
  `yes` to create. Any other answer, or Ctrl+C, changes nothing. It takes no arguments, so no password reaches the
  shell history or the process list, and nothing is stored in a file or logged. It refuses when an owner or an
  organization exists; organization, owner and audit entries are written in one transaction under the management
  lock. After the last question the terminal is given back, so Ctrl+C during the database work stops the command
  and the open transaction is rolled back (the same for `db:seed`). A following question appears only after a
  short pause without input, and what arrives before it is dropped: that covers a pasted block unless part of it is
  delayed by more than 150 ms. While it asks, only Enter, Backspace and Ctrl+C or Ctrl+D edit or end a line (no arrow keys).
- `db:seed` has two guards. `NODE_ENV` must be `development` or `test` (unset refuses): add
  `NODE_ENV=development` to `.env`. And, because a copied `.env` or a shell variable can say that on a real club,
  it needs an interactive terminal for input and output (so passwords never go to a pipe or a file), shows the
  database (name, host, port; no credentials) and the organization name, and writes nothing until that name is
  typed exactly. No flag or variable skips this. It needs the owner to exist. It makes the branches `DEMO-MAIN` and
  `DEMO-NORTH`, the sets Manager, Cashier, Tournament staff and Viewer, and the operators `demo_manager`,
  `demo_cashier`, `demo_tournament` and `demo_viewer`. Their random temporary passwords are printed once. An operator
  is assigned only to a set the seed itself made: if a set with a preset name already existed, or the seeded set was
  deleted or given an organization-level key, or the branch is archived, the operator is not created and the output
  says why. Audit entries carry the reason `first-run-setup` or `demo-seed`. Running
  it again adds only what was never made: it does not rename back, reset a password or bring back a deleted set
  (markers `demo_seed.*` in `settings`). A lost demo password is reset by the owner in the manager app.

### Recovering an owner account (P1-35)

For a club whose owner lost their password, is locked out or was disabled, and no other owner can help. Run it at
the server machine, in the repository root, in an interactive terminal (PowerShell or Windows Terminal):

```bash
pnpm db:recover-owner
```

It asks for:

1. the user name of an existing owner (the command creates nobody and gives nobody any permission);
2. the organization name, exact (capitals and spaces included); it can be pasted;
3. a new temporary password, twice, not shown (the same password policy as everywhere else);
4. `yes`, after a summary.

Then, in one transaction under the management lock: the account is enabled if it was disabled, the password becomes
the temporary one (it must be changed at the next sign-in, within 72 hours), every session ends and access tokens
stop working, the sign-in lock of that user name is lifted, and the audit log gets `operator.enabled` (if it was
disabled), `operator.password_reset` and `operator.login_unlocked`, by the system, with a reason that starts
`owner-recovery: command run on the server` and names the operating system user and host that ran it (a hint
only, not proof). A session that was already idle-expired ends as `idle_timeout`, as in a password reset. No password is stored in clear, logged or audited. Then sign in to the
manager app with the temporary password and choose a new one. If anything is refused, nothing is changed.

- It connects like the other commands (`DATABASE_URL`, the application role, never `.env.admin`), refuses a
  database that is not fully migrated, and takes no arguments. It needs the same `.env` as the API: with another
  `AUTH_IDENTIFIER_HMAC_KEY` the sign-in lock would stay.
- If sign-in is still refused afterwards, wait 15 minutes and check that the `.env` used matches the server's.
- After a suspected break-in, review the list of operators (accounts, permissions) and the audit log, and do not
  reuse the old password.
- Anyone who can run it can take over an owner account. Protect access to the server machine and to `.env`.
- It does not lift limits that are not about this account: an address with very many failed sign-ins is still
  refused until its window passes (15 minutes by default), and so is the change-password limit after several wrong
  current passwords in the last 15 minutes.
- It does not notify anyone. Check the audit log for recoveries you did not make.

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

- **`club.keep_session`** is set only in the self-service change-password path (the session that changes its own password stays signed in, all others end), with `set_config('club.keep_session', <session id>, true)` inside the transaction (`is_local` is **true**). Never `set_config(..., false)`, never `SET` without `LOCAL`: a connection pool would carry the setting to the next request. A test fails if server source does this. After the change the client refreshes (`auth_version` rose, so the old access token is stale).
- **Never insert into `operator_session_retired_tokens`.** The database files the old hash by itself when `refresh_token_hash` changes; the application role has SELECT only. Reuse of a retired token is detected by a lookup; setting a hash that is retired is refused.
- **No session for a disabled operator** and no UPDATE of a revoked session (CG004); disabling an operator or changing its password ends its sessions by trigger.
- **Audit keys** (`audit_log.changes`): name fields, never secrets. Refused at any depth: password, secret, token, hash, apikey, credential, authorization, cookie, bearer, jwt, otp, cvv and the word pin (`newPin`), and any string value that looks like an Argon2 hash, a token hash, a Bearer value or a JWT. Allowed: flags and counters that end in failures, count, at, by, changed, required or enabled (`passwordChangeFailures`, `mustChangePassword`). Use `credentialChanged: true` rather than the value.
- **Audit field names, v3**: avoid names that contain password, secret, token, hash, apikey, credential, authorization, cookie, bearer, jwt, otp, cvv or the word pin. If you must record that something happened, use a name that ends in `Changed`, `ChangedAt`, `At`, `By`, `Count`, `Failures`, `Required` or `Enabled` (`credentialChanged: true`, `passwordChangedAt`). Such a key, and everything under it, may hold only a boolean, a number, null or an ISO-8601 timestamp string; any other string is refused. Never put a hash, token, Argon2 string, `Bearer ...` value, JWT, long hex or long base64 string in any value.
- **Disabling an operator**: run it in one transaction that first locks the row (`SELECT id FROM operators WHERE id = $1 FOR UPDATE`) and then updates the status. The database also guarantees that no session is created for an operator that is being disabled, but the lock keeps the service's own reads consistent.
- **Management lock** (P1-17, reused by P1-18): everything that decides who may do what to whom (operators: create, rename, reset, disable, enable, assign, revoke sessions; P1-18: create, edit and delete of a permission set) runs in one READ COMMITTED transaction that first calls `lockManagement(tx)` (`db/management-lock.ts`: one `pg_advisory_xact_lock(hashtextextended('club.management', 0))`), then `PermissionService.loadForUpdateIn` for the caller (session and `auth_version` checked again), then the target, the sets and the branches, then decides, writes and audits. Nothing read before the lock, and no cache (not the guard's snapshot either), is used for the decision. This is what keeps the last owner, the grant check and the target rule true under parallel requests; reads never take it. **Lock order, always from the top:** (0) the idempotency lock of the request (`IdempotencyService.run`), (1) the management lock, (2) caller operator row `FOR SHARE`, their sets, items, (3) target operator row `FOR UPDATE`, its sets, (4) sets to grant `FOR SHARE`, (5) branch rows `FOR SHARE`, (6) writes (assignments, sessions). Login, refresh, sign-out and change-password never take the management lock and never wait for it while holding a row lock, so they cannot form a cycle with it; a row-lock deadlock between two management writers is ended by PostgreSQL (40P01) and retried by `withTransaction`. The request digest of an idempotent call is keyed (the request holds a temporary password), and the stored response of these endpoints is only `{ operatorId }`. **Unlock** (`POST /operators/{id}/unlock-login`, owners only, never the own account) calls `UnlockService` under the same lock.
- **Settings**: a key with any dot segment that names a secret noun (secret, password, passphrase, api_key, private_key, access_key, signing_key, hmac, credential, token, cookie, jwt, bearer, otp, pin) needs `encrypted_value`. A suffix `_ttl`, `_ttl_seconds`, `_days`, `_seconds`, `_minutes`, `_enabled` or `_count` excuses only the noun it follows (`auth.access_token_ttl_seconds` is plain, `token.ttl` is not).
- **Purging**: the application role cannot DELETE from `login_attempts` or `idempotency_keys`. The worker calls the purge functions (see "Scheduled purges"); the database enforces a minimum age whatever is passed.
- **Money and audit rows** are never updated or deleted: a correction is a new row.
- **A new rule for an existing guard is a new function** (guard functions are not replaced); add its hash to `src/db/guards.ts`.

### Organization and branches (P1-19, `src/modules/organization`)

- Create and archive replay the first response, as do the operator and permission set creates. The other operator changes (reset, disable, enable) answer a repeat with the operator as it is now.
- Writes follow the operators API: management lock, caller read again, audit in the same transaction. The API never writes the currency; first-run setup writes it once, from `SUPPORTED_CURRENCIES` of `@club/domain`.
- A time zone must be spelled as in `pg_timezone_names` and be accepted by `isIanaTimeZone`.
- **Archiving** keeps the assignments, raises `auth_version` of everyone assigned to the branch and ends the mobile sessions of those left without `mobile.use`. The audit entry lists everyone assigned to the branch, 40 per row. Lock order: management lock, caller, the assigned operators by id, the branch row.
- **`branch_in_use`:** a module that owns sessions or shifts registers a check with `BranchUsageRegistry`, and whatever opens one must lock the branch row `FOR SHARE` and read `status = 'active'` in the same transaction.

### Permission sets (P1-18, `src/modules/operators/permission-sets.*`)

- **Who may write.** `permission_sets.manage` for all branches. Create: every listed key held for all branches. Edit: every key of the RESULTING set held for all branches (so not even a rename of a stronger set); removing a key also needs the caller to cover every operator who holds the set (403 `owner_required` or `target_outranks_caller`). Delete: an unused set only; it needs no keys, because nobody is affected.
- **Organization-level keys** cannot be added to a set that is assigned to one branch, archived branches included (400 `validation_failed` at `/permissions`).
- **Holders.** A change of the keys raises `auth_version` of every holder, the caller included (their next request answers 401; the client refreshes). A holder left without `mobile.use` loses their mobile sessions (`permission_revoked`). A rename changes neither.
- **Audit.** `permission_set.created`, `.updated`, `.deleted`; lists of keys are split over several rows of at most 40 keys that share a `changeId` (`part` of `partCount`).
- **Idempotency** (create only): the set as created is stored; a replay answers with that first response, also after the set was changed or deleted.

### Sessions and refresh tokens (P1-15, `src/modules/sessions`)

- **One family per sign-in.** `operator_sessions.id` is the family id and the JWT `sid`. Only `SessionService.createFamily` makes one; login calls it inside its own transaction. Tokens are 256 random bits (43 base64url characters); the database holds only the SHA-256 (hex) of the token text. The lookup is by that hash, which is indexed and comes from a 256-bit secret, so timing reveals nothing an attacker can use.
- **Rotation** is one conditional UPDATE (`WHERE refresh_token_hash = $old AND revoked_at IS NULL AND expires_at > now`) plus the access token and the audit row, all in one transaction: an issuer or audit failure rolls the rotation back and the client keeps a token that works. The module never inserts into `operator_session_retired_tokens`; the database does.
- **Grace for a lost response.** A retired token is accepted ONCE, as a fresh rotation, when it is the most recently retired token of its family, was retired no more than the window ago (web 5 s, mobile 10 s, hard maximum 30 s, 0 = off; the server refuses to start above 30), the family is live, the operator is active and the route's app matches. The hash-only store cannot replay the same pair, so the current token (which the client probably never received) is retired and a new pair is returned. The window is measured from the BEGIN of the winner's transaction (`retired_at = now()`), so it is slightly shorter than the number says by the time that transaction took. Every grace use is audited (`graceUsed`) and logged with a per-family count (`graceUses`); the token is never in the log line; the third grace of one family in a process logs an error with `event: grace_rate_alert` (an alert threshold: a lost response does not happen three times). **Risk, stated plainly:** a thief who uses a stolen token inside the window receives a FULL rotation, a new refresh token and an access token, and the owner's current token is retired. Grace is once per token, not once per family, so a thief and the owner can leapfrog (each acts inside the window of the other's rotation) and both keep working for as long as they alternate fast enough; the first gap longer than the window makes the older token reuse and ends the family. That is why the window is short and the alert exists. **Deterministic outcomes** (tested): three parallel requests with one token give 200, 200 and 401 and the family is revoked; two lost responses in a row (the retry of a token that was itself graced) end the family. Anything else that is retired is reuse and revokes the family (401, `refresh_reuse_detected`). The security event is written AFTER the revoke has committed, in a transaction of its own. **This deviates on purpose from the audit rule "same transaction as the change"**: `AuditService.record` poisons its transaction when it fails (P1-11), so an audit failure in the revoke's transaction would roll the revoke back and leave a stolen family alive. The revoke must win. If the event cannot be written (an outage, or a crash between the two commits), the revoke stays and an error is logged with the family id (`security event could not be audited`). The other session events (`refreshed`, `signed_out`, `revoked`) are written in the same transaction as their change, and an audit failure there rolls the change back (fail closed: a refresh then fails with 500 and nothing is rotated). Reconcile query for such a family, to run from the retention job or by hand: `SELECT s.id FROM operator_sessions s WHERE s.revoked_reason = 'refresh_reuse_detected' AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.entity_type = 'operator_session' AND a.entity_id = s.id AND a.action = 'operator_session.refresh_reuse_detected');`. A logout with a retired cookie that the grace rule still accepts signs out normally, with no reuse event.
- **Order of retired tokens.** "Most recent" is read from `retired_at`, which the trigger stamps with `now()`, the START of the rotating transaction (a test pins this). A transaction that began before the winner's but rotates after it would stamp an older time, and the winner's next refresh would look like reuse. So the second step of a refresh (the grace-or-reuse decision, the only rotation that can happen after another rotation committed) always runs in a NEW transaction, which begins after the winner has committed. A normal rotation cannot invert the order: its UPDATE only matches a token that exists after the previous rotation committed. Tests: `order of retired tokens` (a request whose transaction began early; it fails if the second step runs in the first transaction) and the gated tests of the second step (family revoked between the steps: 401 and no new event; a normal rotation between the steps: reuse revoke). **Residual:** the order still rests on the database clock never stepping backwards between two rotations of one family (one host, NTP slewing); and two stamps can be equal. Follow-up for the retention migration (needs a security review): an identity column on `operator_session_retired_tokens` (`ADD COLUMN seq bigint GENERATED ALWAYS AS IDENTITY`, no new guard function) and `is_latest` computed from it under the family lock, so that the order does not depend on any clock.
- **Minimum interval.** A family rotates at most once per `minRotationSeconds` (default 5); a faster normal rotation answers 429 `rate_limited` with `Retry-After` and does not consume the token. Grace rotations are exempt. This bounds the growth of the retired table for a token holder. The integration tests set it to 0 except where they test it. A per-IP rate limit on both refresh routes belongs to the proxy and P1-16 hardening, not to this module.
- **Client requirement (packages/api-client, P1-23): single flight.** The server cannot make two tabs that present the same token end up with the same new token. Two parallel refreshes both succeed (the second through the grace rule), the browser keeps whichever `Set-Cookie` arrives last, and if that is the older one the NEXT refresh, 14 minutes later, is reuse and ends the family. The client must therefore serialize refreshes per browser: take a Web Lock (`navigator.locks.request('club-refresh', ...)`) around the refresh, re-read the shared state after getting the lock (another tab may have refreshed; use its access token via BroadcastChannel instead of calling again), and never run two refresh calls at once. On mobile one request at a time per app. A 429 means wait `Retry-After` seconds and retry, and a 429 never signs the user out. A refresh that races a password change or a disable can return an access token whose `auth_version` is already stale (the next request then answers 401): the client treats that 401 as 'refresh again', not as an error, and a 401 on the refresh itself as signed out. This is a requirement of P1-23, not built here.
- **Web cookie and CSRF.** `__Secure-club_refresh; HttpOnly; Secure; SameSite=Strict; Path=/api/v1/auth`, no `Domain`, no `Max-Age` or `Expires` (a session cookie, so closing the browser drops it; ADR 0021). The cookie routes need an exact `Origin` on the allow-list and `X-Requested-With: club-web`, checked before the cookie is read. Web sign-in refuses an `Origin` that is present and not on the list (no header needed), and the API reads JSON bodies only, so a form on another website cannot sign a browser in (ADR 0017). Two cookies of that name are treated as no cookie, so refresh answers 401 and a sign-out with a valid bearer token and a duplicated cookie signs the bearer session out and clears the cookie. **Cookie tossing (known weakness):** a host that can set cookies for the parent domain (a sibling subdomain) can plant a second cookie of this name with a `Domain` attribute. The `__Secure-` prefix does not stop that, the planted cookie survives a new login (the server's Set-Cookie has no Domain, so it creates a second cookie instead of replacing it), and refresh keeps failing until the planted cookie expires or the user clears cookies. Options for the human (nothing is implemented for the contract change): (1) the `__Host-` prefix, which forbids a Domain and requires `Path=/`; it needs the contract's `Path=/api/v1/auth` changed to `/`, so the cookie is sent to every route (acceptable with SameSite=Strict, more exposure); (2) try each presented cookie and rotate only the one that belongs to a live family. Option 2 is NOT implemented because it cannot be shown safe: an attacker who plants the cookie of their OWN valid session would get the victim's browser signed in to the attacker's session when that cookie is tried first (session fixation). Recommendation: option 1 in a later contract revision, and keep every sibling host of the club domain trusted.
- **Web idle sign-out (P1-38, ADR 0021).** `operator_sessions.last_activity_at` is moved by sign-in and `POST /auth/activity` only. The rule has one SQL form, `src/db/idle-session.ts`, used by the queries that decide whether a session may still be used or is shown: the guard and socket read, refresh, both session lists, own-session revoke, password change, the session cap and the activity operations. The writes that end every session of an operator (disable, password reset, revoke-all, password change) do not filter by it; they end the idle-expired ones first, so those keep `idle_timeout` and are not counted. Whoever notices an idle-expired session ends it (reason `idle_timeout`, one audit entry `operator_session.revoked`, actor system, in the same transaction): the guard and the socket through `PermissionService.onIdleSession`, a refresh after its own transaction, sign-in before the session cap, and `SessionService.endIdleSessions` before a write that could revive one (a changed limit, giving the exemption). The activity signal is the one change that is not audited.
- **Per-request check is the permission guard's (P1-16), not this module's.** `AccessTokenPrincipalSource` verifies the access token; `PermissionGuard` then reads the session, the operator status, `auth_version` and the password-change state from the database on every request, without a cache, so a revoke by anything (sign-out, remote sign-out, reuse, disable, password change, `permission_revoked`) takes effect on the next request. This module marks its routes for the guard: `refresh` and `mobile/refresh` are `@Public()` (they authenticate with the refresh token), `logout` is `@AnyOperator({ allowedWhilePasswordChange: true })`, `sessions` and `sessions/:id` are `@AnyOperator()`; the start-up route check compares each mark with the contract. The earlier `authenticate` method, its optional cache (`authCacheMs`) and `OperatorAuthGuard` were removed in the merge with P1-16; nothing here needs `invalidateAuthCache()` any more.
- **Logout needs the access token (contract conflict).** The contract marks `POST /auth/logout` `x-any-operator`, so the guard demands a valid access token first; the cookie-only sign-out that the contract text also describes (after the access token expired) is therefore not reachable. `SessionService.signOutWithRefreshToken` stays, tested at service level, for when the contract lets logout take the cookie alone. A 401 of the route clears the cookie only when the request has an allowed `Origin` and `X-Requested-With: club-web` (`ClearCookieOn401Filter`, bound to that route). A client with an expired access token refreshes first, then signs out.
- **Expired temporary password.** A refresh (web, mobile, normal or graced) of an operator whose `must_change_by` has passed (database clock) revokes the family in the same transaction (reason `temporary_password_expired`, audited as `operator_session.revoked`) and answers 401 `refresh_token_invalid`; only an administrator can help. The guard already refuses such an operator on every other route with 403; the refresh was the gap, because it is public.
- **Wiring.** `AuthModule.register` imports `SessionsModule`, so one `AuthModule` in `run.ts` gives login, refresh, logout and sessions. Login and mobile login create the family through `SessionService.createFamily` (which also enforces `AUTH_MAX_SESSIONS_PER_OPERATOR`); the hash upgrade at login and change-password go through `SessionService.changeOwnPassword`; the signer is `AccessTokenIssuerAdapter` (same key and claims as login) and the audit writer is `SessionAuditWriter` (`AuditService` of P1-11; `AuthModule` registers `SESSION_AUDIT_ACTIONS`). Settings come from `loadAuthConfig` (`AUTH_ALLOWED_ORIGINS`, `AUTH_REFRESH_GRACE_WEB_SECONDS`, `AUTH_REFRESH_GRACE_MOBILE_SECONDS`, `AUTH_REFRESH_MIN_ROTATION_SECONDS`); all are optional, so production starts with the two keys only. **With `AUTH_ALLOWED_ORIGINS` empty the web refresh and browser sign-in refuse every request (fail closed) and the server logs a warning at start-up: set it to the manager web origin before the web app is used.**
- **Password change** is `SessionService.changeOwnPassword(tx, ...)`, called inside the change-password transaction (after the strike reservation, the Argon2 check and the idempotency layer of P1-14/P1-12, which stay as they were) and by the hash upgrade at login (`clearMustChange: false`). It lives in the sessions module although it updates `operators`, because it owns the `club.keep_session` rule; nobody else sets `club.keep_session`. It locks the operator row first (same order as disabling) and replaces the hash only while it is still the one that was verified. `auth_version` rose, so the old access token is stale: change-password answers 204 without a body and the client refreshes.
- **Retention of sessions and retired tokens.** `purge_session_history` (migration 0010, ADR 0018) deletes sessions that ended more than 90 days ago with their retired tokens, in batches; the worker calls it (see "Scheduled purges"). A live session keeps all its retired tokens: about 96 rows a day per active session, for at most 30 days plus the 90.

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
- **Expiry**: a key is valid for 24 hours, but the row goes only when `purge()` runs (the application cannot delete). Until then a replay still answers; a key cannot be stored twice, so a late purge delays re-execution and never double-executes. The worker calls it at start and every hour (see "Scheduled purges"), so a row lives up to about 25 hours.

### Rules for services (idempotency)

1. **R1** Authentication, permission checks and DTO validation run before the idempotency lookup; the actor comes from the verified principal only.
2. **R2** Idempotency is never the only guard on money: keys are purged after 24 hours, so use natural unique constraints and row locks as well.
3. **R3** No provider call inside the operation. Create the intent row inside, call the provider afterwards (or through the outbox) with the intent id as the provider's own key. Webhooks de-duplicate on the provider's event id and do not use this helper.
4. **R4** Never store a response that carries tokens, hashes, secrets, PINs, or card or wallet numbers. Login and refresh never use idempotency. Return redacted or id-only bodies. A temporary password is never stored. One exception to the shape check: `IdempotentResult.userText` names top-level fields that hold text a person typed (the branch name), which may look like a credential; key names, NUL and surrogates are still checked. The branch endpoints and the operator and permission set creates store the whole record (`name`, `displayName`, `username` are the user-typed fields), so a replay returns the first response.
5. **R5** The operation uses only the transaction it is given (no second transaction) and has no HTTP, queue or file effect: it can run again after a deadlock retry.
6. **R6** Everything that changes the result is in the hash or the scope (branch, device context). Hash the parsed raw body and the query.
7. **R7** Build the scope only with `idempotencyScope`.
8. **R8** Only 2xx responses are stored. A business refusal throws and rolls back, so a retry runs again.
9. **R9** Clients retry with the same key for less than 24 hours and use a new key for a new intent.
10. **R10** Keep the worker, which runs the purge, running, and act on its alerts (see "Scheduled purges"). A stopped worker cannot alert itself: monitor the process from outside.
11. **R11** The response DTOs of idempotent endpoints are id-only or redacted, and a unit test checks a sample of each against `refuseToStore`.
12. **R12** Payment and webhook endpoints never rely on idempotency alone: de-duplicate on the provider's event id with a unique constraint.
13. **R13** An operation whose own checks would refuse a repeat of its success (change-password: the old password is no longer current) asks `lookup` before those checks. It still authenticates and applies its rate limit first, answers only `'same_request'` from the stored row, and lets everything else go through its checks and `run`.

### Scheduled purges (P1-36, `src/retention`)

The worker runs three purges when it starts and then every hour, one after another, each in its own transactions:

| Job                | Removes                                                                              | Kept     |
| ------------------ | ------------------------------------------------------------------------------------ | -------- |
| `idempotency_keys` | stored responses (and request HMACs)                                                 | 24 hours |
| `login_attempts`   | sign-in attempts                                                                     | 90 days  |
| `session_history`  | ended sessions and their retired tokens, in batches of 5000, 100 calls at most a run | 90 days  |

The database decides what is old enough, so running after downtime, twice, or in two workers is harmless. A failed purge does not stop the others or the worker. On shutdown no further batch or job starts and the worker waits for the running statement; one that takes longer than `SHUTDOWN_TIMEOUT_MS` ends in a shutdown timeout and rolls back.

**Alerts.** There is no notification system yet: each is an error log with a stable `event` and the job name, and `RetentionModule.forWorker({ onAlert })` is the hook for a metric or notification (nothing is wired to it). Errors carry only the class and code.

| `event`              | Meaning                                                                             |
| -------------------- | ----------------------------------------------------------------------------------- |
| `purge_failed`       | this run of the purge failed                                                        |
| `purge_stale`        | no successful run for 25 hours since the worker started, also when a run hangs      |
| `purge_overdue`      | a row is 25 hours or more past its removal date, read from the data after every run |
| `purge_check_failed` | that read failed                                                                    |

`purge_overdue` needs no memory, so it works across restarts, and it catches a purge that reports success but leaves rows behind. Limits:

- **A worker that is not running cannot alert.** Monitor the worker process from outside (service manager, container restart policy and a check that it is up, or a check for a recent `purge_completed` log line).
- A purge that fails while nothing is overdue is reported by `purge_failed` only; the age rule cannot see it until rows are overdue.
- `purge_overdue` can fire once without a fault: a backlog larger than one run (500 000 session rows), or a second worker starting while the first is still deleting an old backlog. It repeats every hour while the rows stay.
- `purge_idempotency_keys` and `purge_login_attempts` delete everything old in one statement. A very large backlog can exceed `DB_STATEMENT_TIMEOUT_MS` and fail on every run (ADR 0018); the remedy is a batched successor function.
- The overdue read of `login_attempts` has no index on the time, so it scans the table (90 days of rows) once an hour.

Follow-ups, to be done before production:

- A later migration adds batched successor functions for `purge_idempotency_keys` and `purge_login_attempts`, and an index on `login_attempts (attempted_at)`.
- Monitor the worker process and the alert events above from outside; nothing is wired to `onAlert`.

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
  authentication code (`src/modules/auth/**`: P1-14 to P1-16 must call it after verifying the token, with the operator, customer or device id,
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
  and further hardening are not done yet.
- `GET /audit-log` needs `audit.view` (`@RequirePermission`, `list: true`). `@CallerAuditScope()` turns the caller's grants into the scope:
  `'all'` only for an assignment in every branch, otherwise the branches that hold the key.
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

**A database that does not answer.** PostgreSQL ends a slow statement after `DB_STATEMENT_TIMEOUT_MS`. If no answer at all
arrives, the pool gives up 5 s later (`query_timeout`), closes the connection without sending anything more, never commits
that transaction, does not retry and logs `database_query_unanswered`. When the unanswered statement is the `COMMIT`, the
change may have been saved although the caller gets an error. Only a request with an idempotency key can simply be repeated
with it; without one, read the current state first. A token refresh whose `COMMIT` was lost may have rotated the token
without the client getting the new one, and a retry with the old token, by then outside the grace window, ends the session:
the operator signs in again. A plain query on the pool that is not answered is logged the same way. A `SET LOCAL
statement_timeout` above the pool's value has no effect beyond that limit. Migrations and the other `db:*` commands use
connections of their own and are not limited by it. The manager gateway's database reads together hold at most
`DB_POOL_MAX - 3` connections (never fewer than 1), so that reads it gave up on cannot take the whole pool; that reserve of
3 needs `DB_POOL_MAX` to be 4 or more. A read waits for one of them no longer than the gateway waits for the read.

### Outbox

Events are written with `OutboxPublisher.publish(tx, event)` (`src/outbox`) in the transaction of the change: the event and one
`outbox_deliveries` row per consumer are stored only if that transaction commits. The worker's `OutboxDispatcher` delivers them
(ADR 0006). Consumers are the names in `OUTBOX_CONSUMER_NAMES` (`src/outbox/consumer.ts`); a name is added in the same change as its
handler, because a row for a consumer nobody runs is never delivered. Events carry ids, flags, statuses, timestamps and integer minor units, nothing else (`src/common/payload-rules.ts`, also applied to job data).
The publisher refuses, with an `OutboxEventError` that names the key and never prints a value: keys with a secret word (the key is split into words, so
`pinCode`, `new_pin`, `otpCode`, `pwd`, `masterKey`, `accessKey`, `signingKey`, `hmac`, `bearer`, `refreshHash`, `cvc`, `seed`, `mnemonic`, `token`, `secret`,
`password`, `authorization`, `hash` all match), keys that name personal data (`email`, `phone`, `mobile`, `msisdn`, `tel`, `gcash`, `name`, `fullName`, `playerName`, `nickname`, `dob`, `birthDate`, `address`,
`sessionId`, `card`), a bare `key`, keys that are not plain ASCII (`^[A-Za-z0-9_.-]{1,64}$`, also after NFKC), values shaped like an e-mail address, a phone number or a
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

The foundation tables (03 section 3) are in `0002_foundation.sql`.

### Permission guard

Code: `apps/server/src/auth/permissions/`. The global `PermissionGuard` and the start-up `RouteAccessVerifier` are part of `ApiModule`; no HTTP process runs without them.

- **Every route** carries one of `@Public()` (method level only; a class-level one stops the start), `@AnyOperator()` or `@RequirePermission(key, scope, ...)`, matching the contract's `x-public`, `x-any-operator`, `x-required-permission`, `x-permission-scope` and `x-allowed-while-password-change`. A route that is unmarked, not in the contract, or different from it prevents start-up. A `branch-filtered` route declares exactly one of `resources` (records in the path; every path parameter must be covered; all records must lie in one branch), `branchFrom` (a branch id in body or query) or `list: true` (the handler filters with `caller.permissions.branchesFor`).
- **Answers:** 401 (no sign-in, disabled operator, old `auth_version`, dead session), 403 `password_change_required` / `temporary_password_expired`, 403 (key missing everywhere; wins over 404), 404 (record missing, or in a branch where the key is not held: one identical body). The database is read on every request; there is no cache, so staleness is zero (a cache would need its own invalidation proof).
- Rules for services and handlers:
  1. **P1-15's `PrincipalSource`** must verify the token signature, audience and expiry, and the session, on every request, and take identity only from the verified token. It never reads a header or an earlier middleware's property. The guard then checks operator status, `auth_version` and the session row. A `testOnly` source is refused when NODE_ENV is production.
  2. **Scope every query.** On a resource route use `caller.branchId` (the stored branch of the target) in the predicate, never a branch id from the request. On a list use `branchesFor` (`all` means every branch, archived ones included, and the list applies the status filter of its contract; a list of ids holds active branches only). Resolvers must read an immutable branch column.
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

0. The management lock, first of all: `lockManagement(tx)` (one advisory lock for every operator and permission-set write; P1-17 does it, P1-18 must do the same, in the same place of the order).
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
