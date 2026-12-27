# 0018 - Foundation schema: sessions, grants and the append-only guard

- Status: Accepted (2026-12-22). P1-08 built and hardened by migrations 0003 to 0005; the human confirmed the decisions below, including the session model, the Owner row, the strict audit-key rules and the audit retention recommendation.
- Date: 2026-12-21

## Context
P1-08 creates the tables of 03 section 3 (migration `0002_foundation.sql`). Three points needed a decision
because the documents disagreed or were silent:

1. 03 drew `operator_sessions` as one row per refresh token (`family_id`, `replaced_by_id`, `refresh_token_hash` unique)
   but its note said the row **is** the family and its `id` is the JWT `sid`. The contract (P1-05, ADR 0017) needs: a
   `sid` that stays the same across rotations, atomic conditional rotation, family revocation on reuse,
   `GET /auth/sessions` with one entry per family, idle expiry 7 days, absolute expiry 30 days, `createdAt`,
   `lastUsedAt`. Reuse detection needs the hashes of **earlier** tokens, not only the current one.
2. Which rights the application role gets on each table, and how a migration states them when it cannot know the
   role name.
3. How "append-only" is enforced so that it also stops the table owner, and how later migrations reuse it.

## Decision

### Session model
`operator_sessions` has **one row per family**; `id` is the family id and the JWT `sid`. It holds the **current**
`refresh_token_hash` (unique), `created_at`, `last_used_at`, `expires_at` (idle, = min(`last_used_at` + 7 days,
`absolute_expires_at`)), `absolute_expires_at` (= `created_at` + 30 days, immutable), `revoked_at`/`revoked_reason`
(both or neither) and `password_change_failures`. A new table `operator_session_retired_tokens(token_hash PK,
session_id FK ON DELETE CASCADE, retired_at)` holds every replaced hash. **Migration 0003: the database writes it.** An AFTER UPDATE trigger on `operator_sessions` (`club_session_retire_token`, SECURITY DEFINER, `search_path = pg_catalog`, EXECUTE revoked) inserts the old hash whenever `refresh_token_hash` changes; the application role has SELECT only on the table. So the service must **not** insert retired tokens (it would get 42501): it runs the conditional UPDATE and the trigger does the rest in the same transaction.

- Rotation, one transaction: `UPDATE operator_sessions SET refresh_token_hash = $new, last_used_at = $now,
  expires_at = least($now + 7 days, absolute_expires_at) WHERE refresh_token_hash = $old AND revoked_at IS NULL AND
  expires_at > $now` (0 rows = not current), (the trigger files `$old` in the retired table). Two parallel rotations of the same
  token end with one winner: the second waits for the row lock, re-reads the row, and its WHERE no longer matches (a
  test runs it).
- Reuse: a presented hash that is **not current** but is **retired** revokes the family
  (`revoked_reason = 'refresh_reuse_detected'`) and is audited as the security event; an unknown hash is an
  ordinary 401 with no side effect. Both answer 401 `refresh_token_invalid` (ADR 0017).
- Why not a row per token (03's diagram): the family attributes (`created_at`, `absolute_expires_at`, device,
  `password_change_failures`) would be copied to every row, "one entry per family" needs a filter on the head row,
  `sid` would need a separate column, and revocation would update many rows. Why not only a
  `previous_refresh_token_hash` column: a token two rotations old would look unknown, so a copied token that was
  already rotated twice would not raise the alert or revoke the family.
- `app` is `manager_web` or `manager_mobile` (a web family cannot refresh on the mobile route and the other way round).
- The retired table has only SELECT for the application role. Retention: see "Session history purge (0010)" below.

### Grants
Default privileges give the application role SELECT and INSERT on new tables. `0002` replaces that with an explicit
statement per table, `club_app_privileges(table, 'SELECT, INSERT, ...')`, which revokes everything first (table in 03
section 3, notes). Reasons for what is more than SELECT and INSERT:

- UPDATE: `organization`, `branches`, `operators`, `permission_sets`, `settings` ([C], versioned); `operator_sessions`,
  `outbox_deliveries` ([W]).
- DELETE: `permission_sets` (the API deletes unused sets), `permission_set_items` and `operator_assignments` (replace),
  `settings` (reset to the organization value). `login_attempts` (90 days, ADR 0017) and `idempotency_keys` (24 hours) have **no DELETE**: 0003 gives the application role `purge_login_attempts(retention interval)` and `purge_idempotency_keys(retention interval)` (SECURITY DEFINER, `search_path = pg_catalog`, EXECUTE revoked from PUBLIC and granted to the application role) that delete only rows older than 90 days and 24 hours, whatever retention is passed (the larger wins). The lint accepts this (SECURITY DEFINER with SET search_path in the statement).
- No DELETE on `organization`, `branches` (archived, never deleted), `operators` (disabled, never deleted),
  `outbox_events` (retention is P1-13's to design), `operator_session_retired_tokens`.
- No UPDATE on `idempotency_keys`: a stored response must never change; the key and the response are inserted in the
  transaction of the operation, so a failed operation leaves nothing and can be retried. P1-12 claims a key with the
  insert (or an advisory transaction lock) and may relax this in its own migration.
- No UPDATE on `operator_assignments` or `permission_set_items`: a change is a delete and an insert.
- `operator_session_retired_tokens`: SELECT only (the trigger writes it). `outbox_events`: SELECT and INSERT.
- Nobody but the owner gets TRUNCATE, TRIGGER or REFERENCES anywhere. `schema_migrations` stays read-only.

A migration cannot name the application role (it differs per environment) and the lint forbids `set_config`. The
**runner** therefore sets the transaction setting `club.app_role` from `DATABASE_URL` before each file, and the
helper functions of `0002` read it. A run without a known application role (`migrate()` called without `appRole`)
fails in `0002` instead of silently granting nothing.

### Append-only guard
- `club_append_only_guard()` is one trigger function (SQLSTATE `CG001`, message "table T is append-only: OP is refused",
  never a row value). `club_append_only(regclass)` adds `T_append_only_rows` (BEFORE UPDATE OR DELETE, per row) and
  `T_append_only_truncate` (BEFORE TRUNCATE, per statement), both `ENABLE ALWAYS` (so `session_replication_role =
  replica` does not skip them), and revokes UPDATE, DELETE, TRUNCATE, TRIGGER and REFERENCES, including column-level
  rights, from every role except the owner. The owner (migration role) is stopped by the trigger.
- Pattern for a later migration that creates an [F] table:
  `CREATE TABLE ...; SELECT club_append_only('public.t'); SELECT club_app_privileges('public.t', 'SELECT, INSERT');`
  plus one line in `src/db/guards.ts` (`APPEND_ONLY_REGISTRY`) in the same change.
- The helpers and trigger functions are closed to PUBLIC and the application role (`club_app_lock_function`). A
  trigger fires without the EXECUTE right of the role that changes the row, so this costs nothing; a function that
  is meant to be called by the server is simply not locked.
- Start-up check: for each registered [F] table the server (as the application role) verifies both triggers exist,
  are `ENABLE ALWAYS`, have no WHEN condition or column list, and that the role has none of the forbidden rights. It
  refuses to start with `append_only_unprotected` (fixed text). The check applies once the migration file that
  creates the table is among the files, so tests with other migration folders are unaffected.
- Deeper check (0003, F1): the start-up check also requires that the guard function is plpgsql, not SECURITY DEFINER, has exactly `search_path=pg_catalog`, and has the source text of 0002 (SHA-256 constant `APPEND_ONLY_GUARD_SOURCE_SHA256` in `src/db/guards.ts`, proven equal to what 0002 creates by a test); that the table is an ordinary table with no rewrite rule and no inheritance parent or child; and that it has exactly the two guard triggers and no other. `club_app_privileges` refuses UPDATE or DELETE for a table that has the guard. The migration lint refuses, for statements that name a registered table, UPDATE, DELETE, TRUNCATE, MERGE, GRANT, REVOKE, DROP, CREATE RULE or TRIGGER, INHERITS, PARTITION OF and every ALTER except `ADD ...`, and CREATE OR REPLACE, DROP or ALTER of the guard functions; the registry is shared with the check.
- **Still undetected**: the check runs at start-up only, so a trigger switched off and on again between two starts, or rows changed in that window, leave no trace (the worker could run the same check on a timer, and database-level audit such as pgaudit would cover it; **HUMAN:** is that wanted?). A superuser or the migration role can do anything, including editing the constant in a new release. The check does not see column changes of an [F] table (`ALTER ... TYPE`, `DROP COLUMN`); `pnpm db:check` does, against Drizzle. The lint cannot see inside DO blocks or function bodies.
- Small guards of the same family (`CG002` immutable columns, `CG003` system rows) protect `organization.currency`
  (money is stored in it), `branches.code`, ids, session family attributes and `permission_sets.system_key`/system rows.
- Residual risks, unchanged by design: the table owner or a superuser can `DROP TRIGGER`, `DISABLE TRIGGER` or `DROP
  TABLE`; the start-up check detects the first two at the next start. The migration role exists only in `.env.admin`.

### Session and operator triggers (0003, F2)
- `club_session_guard` (BEFORE UPDATE, ENABLE ALWAYS): `revoked_at`, `revoked_reason` and the token of a revoked session never change (NULL to a value only); `last_used_at` and `expires_at` never move backwards; `absolute_expires_at` stays immutable (CG002). SQLSTATE `CG004`. This stops an injected application role from un-revoking or extending a session.
- `club_operator_guard`: `auth_version` never decreases and rises by itself (+1 if the service did not raise it) when `password_hash`, `pin_hash`, `status` or `must_change_password` change. `club_operator_revoke_sessions` (AFTER UPDATE): when the status becomes `disabled`, all live sessions are revoked with reason `disabled`; when `password_hash` changes, all live sessions except the one in the transaction setting `club.keep_session` are revoked, with reason `password_changed` (keep set) or `password_reset` (not set). **For P1-14/P1-15:** change-password runs `SELECT set_config('club.keep_session', $sid, true)` in its transaction and then updates the hash; it must issue the current session a new access token because `auth_version` rose; a reset sets nothing. Re-enabling does not revive sessions.

### Permission-set rules (0003, F3)
A CHECK allows only `system_key IN ('owner')` (later migrations widen it); triggers refuse assigning the Owner set with a branch and refuse items on a system set (`CG005`). The **last active owner** rule stays in the service under a row lock or serializable isolation (ADR 0017): a deferred constraint trigger would count owners at commit, and two transactions that each disable a different owner would both see the other as still active, so it would be no safer without the same lock; it would also have to allow the empty state before the first-owner bootstrap.

### Audit volume (F4)
The audit log is not partitioned now. Rule: state transitions are audited (`operator.created`, `operator.disabled`, `operator_session.revoked`, ...); routine or anonymous events (failed and throttled logins, repeated reuse of a token of a family that is already revoked) go to `login_attempts` (purged after 90 days) and the logs, not to `audit_log`. `club_append_only` accepts plain tables only (the start-up check requires `relkind 'r'`); if volume ever requires partitioning, a new migration creates a partitioned parent with the guard on the parent and each partition and extends the check. **HUMAN:** audit retention (recommendation: keep everything online for 2 years, then archive whole partitions to cold storage; never DELETE from the table the application uses) and when to partition (recommendation: when the table passes about 50 million rows or 20 GB).

### Checks added in 0003 (F6, F7)
- (Replaced by the 0004 rule, see "Second hardening round".) `audit_log.changes`: no top-level key names a secret. Keys are lower-cased and stripped to letters; refused when they contain password, passwd, secret, token, hash, apikey, privatekey, signingkey or hmac, or equal pin, pincode or pinhash. The one flag that names a password and holds none, `mustChangePassword`, is allowed. Nested keys are not inspected (the contract allow-list names the fields). Audit field names must follow this (P1-11): for example `credentialChanged`, not `passwordChangedAt`.
- `settings`: a key containing secret, token, password, passwd, api_key, private_key, signing_key or hmac must use `encrypted_value`. This is conservative: a non-secret key such as `auth.refresh_token_ttl` must be renamed. (Refined in 0004, see below.)
- `idempotency_keys.response_body` at most 256 kB.
- Names (organization, branch, display name, permission set, device label): no leading or trailing whitespace (including no-break and other Unicode spaces), so none is whitespace-only, and none contains U+200B-U+200D, U+2028, U+2029, U+FEFF or U+061C.
- The immutable-column and system-row triggers are ENABLE ALWAYS.

### Second hardening round (0004)
Migration 0004 is additive: **guard functions are never replaced or dropped** (the lint refuses it, and the start-up check holds their source hashes). A stricter rule is a new function plus a new trigger or CHECK, with a new line in `src/db/guards.ts`.
- **M1, audit keys** (`club_audit_changes_ok_2`, CHECK `audit_log_changes_keys_v2_check`, replaces the 0003 CHECK, which is dropped; the old function stays unused). Keys are searched at every depth, in objects and arrays. A key is split into words (camelCase, snake_case, digits dropped). It is refused when the words joined contain password, passwd, passphrase, secret, token, hash, apikey, privatekey, signingkey, hmac, credential, authorization, cookie or bearer, or when one whole word is pin, otp, jwt or cvv (so `newPin`, `oldPin`, `pin_hash`, `PIN` are refused; `pinned`, `spinning` are not). Allowed although they contain such a word: `mustChangePassword`, and any key whose **last word** says it is not the secret: failures, count, at, by, changed, required, enabled (`passwordChangeFailures`, `passwordChangedAt`, `tokenCount`, `pinRequired`). **String values** are refused at any depth when they look like a secret: start with `$argon2`, exactly 64 hex digits (a token hash), `Bearer ` plus anything (any case), or a JWT shape (`eyJ...\.\...\.`). A secret hidden under an innocent key, in another shape, is not found: the allow-list in the contract (P1-11) stays the first defence.
- **M2, settings**: the value must be encrypted when the **last segment** of the key names a secret noun (secret, password, passwd, passphrase, api_key, private_key, access_key, signing_key, hmac, credential, token), unless that segment ends in `_ttl`, `_ttl_seconds`, `_days`, `_seconds`, `_minutes`, `_enabled` or `_count`. So `auth.access_token_ttl_seconds` and `auth.refresh_token_days` are plain; `payments.passphrase`, `pay.access_key` and `auth.refresh_token` must be encrypted.
- **L1**: a BEFORE INSERT trigger refuses a session for a disabled operator (CG004). **L2**: a trigger refuses to set `refresh_token_hash` to a hash that is in `operator_session_retired_tokens` (CG004; the message holds no hash).
- **L3, names**: also refused are U+00AD, U+2060-U+206F, U+3164, U+115F, U+1160, U+FE00-U+FE0F, U+E0000-U+E007F, and two white-space characters in a row. Nothing legitimate is rejected: accents, apostrophes, hyphens and single spaces stay allowed (the integration test lists examples); the zero-width joiner and non-joiner stay refused (0003).
- The idempotency body cap is `octet_length(response_body::text) < 262144` (the printed size, not the stored, possibly compressed, size).
- **Migration lint (review aid, not a barrier)**: it cannot see inside DO blocks or function bodies, and the migration role can skip it; the start-up check is the barrier. It now checks every comma-separated action of an ALTER TABLE on a registered table (all must be ADD, except the DROP of a CHECK named in `SUPERSEDED_CONSTRAINTS`), refuses WITH and EXPLAIN statements that delete, update, truncate or merge a registered table, `ON CONFLICT ... DO UPDATE`, CREATE POLICY, row-level-security changes, GRANT and REVOKE on `operator_session_retired_tokens`, DROP TRIGGER and DISABLE or ENABLE (not ALWAYS) TRIGGER on the tables with security triggers, and CREATE OR REPLACE, DROP and ALTER of every guard function (one list, `GUARD_FUNCTION_NAMES`). A mention that comes only after REFERENCES is not a mention.
- **Start-up check, security guards** (`security_guards_unprotected`, fixed text, applies once 0004 is among the files): the 12 security triggers exist, call the expected function and are ENABLE ALWAYS; the 14 security functions have the expected source hash, language, SECURITY DEFINER setting (only `club_session_retire_token` and the two purge functions) and `search_path=pg_catalog`; `audit_log_changes_keys_v2_check` exists, is validated and calls `club_audit_changes_ok_2`. **Gap**: the check does not compare the text of the other CHECK constraints, column definitions, grants of tables other than the registered ones, or the trigger condition (WHEN) and column lists of the security triggers beyond name, function and mode. The integration tests and `pnpm db:check` cover names and shapes. Rules for services are in the README of the server ("Rules for services").

### Third hardening round (0005)
- **F1, race**: `club_session_operator_lock_guard` (BEFORE INSERT on `operator_sessions`) reads the operator row with `FOR SHARE` and refuses a session unless the operator is active (a missing operator is left to the foreign key, 23503). A concurrent disable (an UPDATE of that row) must wait for the session insert, and the revoke that its trigger runs then sees the new session; the reverse order is refused. Both orders are tested with two connections. The 0004 trigger stays (harmless; the lint forbids replacing or dropping it). The retired-hash guard takes no lock: the hash is 256 random bits, so two sessions racing for the same hash is not a real case, and a lock on rows that do not exist is not cheap. Service advice: disable inside a transaction that first runs `SELECT ... FROM operators WHERE id = $1 FOR UPDATE`.
- **F2, start-up check** (`security_guards_unprotected`, now applies once 0005 is among the files). In addition to 0004: every security trigger has a recorded fingerprint (SHA-256 of tgtype, the WHEN text, the UPDATE OF column list and the arguments), so a trigger recreated with `WHEN (false)` or other arguments is found; the four immutable-column triggers on organization, branches, outbox_deliveries and settings are registered (16 triggers + the new lock guard = 17); the registered CHECKs (audit v3, settings v2, the idempotency cap and the ten name-hygiene CHECKs) must exist, be validated and have the recorded definition hash; no SECURITY DEFINER function may exist in any non-system schema outside the allow-list; the application role (current_user) may execute exactly the registered functions that are marked executable (purge_*, club_audit_changes_ok*) and no other function of `public`. The fingerprints and hashes assume the pinned PostgreSQL major version; a major upgrade that prints the same objects differently needs the constants regenerated (the integration test says which).
- **F3, audit v3** (`club_audit_changes_ok_3`, `audit_log_changes_keys_v3_check`; v2 is dropped through `SUPERSEDED_CONSTRAINTS`). A key that names a secret but is allowed by its last word or by `mustChangePassword` is **strict**: it and everything below it may hold only boolean, number, null or an ISO-8601 timestamp string (date, date-time, with or without zone). Any other string there is refused. All strings are trimmed before testing and refused when they start with `$argon2`, are hex of 64 digits or more (either case), start with `Bearer `, look like a JWT, or are a base64 or base64url run of 40 or more characters that holds both a letter and a digit (so a 63-letter word passes; this keeps ordinary long identifiers while catching random tokens). Unaffected: `sessionId`, `oldValue`, `newValue`, `mustChangePassword`, `passwordChangedAt` with a timestamp, `sessionRevokedCount` with a number.
- **F4, settings v2** (`settings_secret_key_v2_check`): every dot segment is tested, with nouns secret, password, passwd, passphrase, api_key, private_key, access_key, signing_key, hmac, credential, token, cookie, jwt, bearer, otp, pin (the last four as whole words). The parameter suffix (`_ttl`, `_ttl_seconds`, `_days`, `_seconds`, `_minutes`, `_enabled`, `_count`) removes only the noun it follows: `auth.access_token_ttl_seconds` is plain, `auth.secret_token_ttl` is not, `token.ttl` is not (the first segment names a secret). Known limit: any key can still hide a secret under a non-secret name; the settings catalogue (P1-11) is the allow-list.
- **F5, lint**: the purge functions are guard functions; `CREATE FUNCTION ... SECURITY DEFINER` is refused unless the name is in `SECURITY_DEFINER_ALLOWED` (derived from the registry); `ALTER FUNCTION ... OWNER TO` and `... SECURITY DEFINER` are refused; `CREATE TRIGGER` on a table with security triggers is refused unless the trigger name is in `ALLOWED_TRIGGER_NAMES` (a new trigger is added to the registry on purpose); GRANT and REVOKE on `operator_sessions` are refused (its rights are set by `club_app_privileges`); DISABLE ROW LEVEL SECURITY on a registered table is refused (already covered by the ADD-only rule, now tested).
- **F6, residual risks** (accepted, to be known): (1) the migration role owns every table and function, so it can do anything the lint misses, including inside DO blocks or function bodies; the lint is a review aid and the start-up check at boot is the barrier, and it only runs when the server starts. (2) A superuser can do anything. (3) Between two starts, a change by the migration role is not noticed until the next start; a periodic call of the same check (a Phase 1 later task or a health endpoint) would shorten that. (4) The start-up check compares fingerprints and hashes, not behaviour. (5) **Deploying 0004 or 0005 to a database that already has audit rows**: adding the audit CHECK validates every existing row and the migration fails if a row holds a key or value that the new rule refuses (for example a key `passwordChangedAt` with a non-timestamp string, a 64-hex string, or a nested secret key). `audit_log` can never be updated, so such a row cannot be fixed: before deploying to a database with real audit rows, run the check as a SELECT over `changes` (copy the function and run `SELECT count(*) FROM audit_log WHERE NOT club_audit_changes_ok_3(changes)` on a copy) and decide on a migration that adds the CHECK as NOT VALID for old rows. Nothing in production exists yet; this is a note for the first real upgrade.

### Session history purge (0010, P1-36)
A session has **ended** when it was revoked or when `expires_at` passed (idle expiry, never later than
`absolute_expires_at`): `least(expires_at, revoked_at)`, so disabling an operator, which also revokes long-expired
rows, does not restart the clock. **Human decision (2026-12-27):** 90 days after that the session and its retired tokens
are deleted. The audit log is not touched. A live session and its retired tokens are never deleted (reuse detection needs
them); a token of a purged session answers like an unknown one (401), as it had no other effect on an ended family.

`purge_session_history(retention interval, batch_limit integer)` (SECURITY DEFINER, `search_path = pg_catalog`,
EXECUTE for the application role only) deletes at most `batch_limit` retired tokens and then at most `batch_limit`
sessions that have no token left (100 to 50000, default 5000), and returns the rows removed; the caller repeats until 0,
one transaction per call. The retention is never under 90 days (NULL and negative values included). Rows are picked
with `FOR UPDATE SKIP LOCKED`, so the purge never waits for a locked session, and parallel runs, sign-in and refresh do
not wait for it; disabling an operator or resetting a password also updates long-expired rows that are not revoked, so it
can wait briefly for a running batch. A session is picked only if its `last_used_at` (which the session guard never moves
back) is also older than the retention, so an application role that writes an old `revoked_at` cannot have a recently used
session deleted; the worker's overdue check omits that condition on purpose and reports such a row. Index:
`operator_sessions_ended_idx` on the expression. The application role still has no DELETE: the function is in the
registry of `src/db/guards.ts`, and the start-up check refuses a role that holds DELETE, TRUNCATE or TRIGGER on either
table, or INSERT or UPDATE on the retired table. No DELETE trigger was added to the tables: only the owner could delete
without the function, and it could drop a trigger too.

`purge_login_attempts` and `purge_idempotency_keys` (0003) delete everything that is old in one statement. With an
hourly run that is one hour's rows. A large backlog (first run after a long pause, or a flood of login attempts) could
exceed `DB_STATEMENT_TIMEOUT_MS` (30 s by default), roll back and fail again on every run; the alert for a failed purge
shows it, and the remedy is then a batched successor function.

### System permission sets
`0002` inserts exactly one row, `permission_sets(name 'Owner', system_key 'owner')` with a `uuidv7()` id and **no
items**: the Owner set is every key of the catalogue, computed when permissions are resolved, so keys added by later
phases reach owners without a migration (06 section 4: "Everything; fixed"). ADR 0021 excepts the owner-only keys. Other presets (Manager, Cashier, ...)
are editable data and belong to the demo seed (P1-20). No operator, password or organization is seeded; the first-owner
bootstrap is P1-17.

### Other schema decisions
- UTF8 and the cluster default collation; no citext. Unique on `lower(operators.username)`, `lower(branches.code)`,
  `lower(permission_sets.name)`. No `COLLATE "C"` is needed yet.
- Enums are text + CHECK (contract enums, including `app` and `actor_type`: the contract treats them as open strings
  in responses, the database is strict and a later migration widens the CHECK).
- Added to 03 section 3 because the contract or a task criterion needs them: `operator_sessions.created_at/last_used_at/
  absolute_expires_at/revoked_reason/password_change_failures`, `operators.must_change_by`, `login_attempts.kind`
  (wrong current passwords are counted per operator and per session, ADR 0017), `audit_log.device_id` (P1-11; the
  foreign key arrives with `devices` in Phase 2), `operator_session_retired_tokens`, and the indexes
  `audit_log(occurred_at DESC, id DESC)`, `idempotency_keys(created_at)`, `operator_assignments(permission_set_id)`,
  `operator_assignments(branch_id) WHERE branch_id IS NOT NULL`.
- `settings`: exactly one of `value` and `encrypted_value` is set; the format of the encrypted envelope belongs to the
  task that adds the encrypted store.
- Hashes are stored as lower-case hex text with a CHECK (64 digits); password hashes must start with `$argon2id$`.

### Drizzle and the database
Tables are defined in `src/db/schema/*.ts`. `pnpm db:check` (and an integration test on a fresh database) reads the
catalog into a model and compares it with the Drizzle definitions: tables, columns (type, NOT NULL, defaults,
identity), primary keys, foreign keys with ON DELETE, indexes (unique, partial, NULLS NOT DISTINCT, key columns and
direction) and the **names** of CHECK constraints. It does not compare the text of CHECK constraints and partial
index predicates: the behaviour tests cover those. No new dependency (no drizzle-kit).

## Alternatives
- Row per token (the diagram): see above.
- Revoking a family when the unique hash does not match: an unknown token would let anyone with a guessed id revoke
  sessions; the retired table only matches tokens that really existed.
- Grants through default privileges only: hides what each table allows and is not undone by a later REVOKE.
- Event triggers or a rule to stop `DROP TRIGGER`: more machinery than the threat justifies; the start-up check is
  the compensating control.

## Consequences
- P1-12, P1-13, P1-15 and P1-11 build on these tables; each may add columns or rights in its own migration.
- Every later migration that creates a table must call `club_app_privileges` for it, or the application role has
  SELECT and INSERT only (the unit test of this task checks this for `0002` only).
- The server's start-up check grows by one registry line per [F] table.
- **HUMAN:** (1) confirm the session model; (2) confirm the Owner set row with computed permissions; (3) retention of
  `operator_session_retired_tokens` and `outbox_*` is deferred to P1-15 and P1-13.
