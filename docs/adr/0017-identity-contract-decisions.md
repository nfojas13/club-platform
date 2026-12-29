# 0017 - Identity contract: access declarations, tokens and cookies

- Status: Accepted (2026-12-21, approved by the human; thresholds stay configuration)
- Date: 2026-12-21

## Context
P1-05 turns 06 section 2 (Phase 1) and section 4 into the contract. 06 leaves several security choices
open, and says that a start-up check fails when a route has no permission (ADR 0007, rule 10). The code
review and the security audit of the first version added the rules below.

## Decision

### Declaring access
- Every operation has exactly one of `x-public: true` (with `security: []`), `x-any-operator: true` (any
  signed-in operator, own data only) or `x-required-permission: <PermissionKey>` with `x-permission-scope`:
  `organization` (held in an all-branches assignment) or `branch-filtered` (held in at least one branch;
  rows of other branches answer 404). `scripts/operations.ts` refuses a contract that breaks this.
- Every operation that is not a GET names its audit entry in `x-audit-action`. The audit row is written in
  the same transaction as the change. Every successful refresh is audited as `operator_session.refreshed` (one
  row per 15 minutes per active session; **HUMAN:** drop it if the volume is not wanted) and reuse as the
  security event `operator_session.refresh_reuse_detected` (`x-audit-security-event`). Security events: `operator.login_succeeded`, `operator.login_failed`,
  `operator.login_throttled`, `operator_session.refresh_reuse_detected`, `operator.password_changed`,
  `operator.password_reset`, `operator.disabled`, `operator.enabled`, `operator_session.revoked_all`.
  `changes` come from a per-action allow-list of fields, never from the request body, and never hold a
  password, PIN, token or hash. Tests per audited action cover the audit row, the logs and the idempotency
  store.
- `x-allowed-while-password-change: true` is on exactly `GET /auth/me`, `POST /auth/change-password` and
  `POST /auth/logout`. Every other call by an operator with `mustChangePassword` answers 403
  `password_change_required`.
- `PermissionKey` is an enum in requests; responses use the open string `PermissionName`.
- Request schemas (`*Request`, `*Input`) set `additionalProperties: false`; responses and events never do.

### Target rule (H1)
Reset, disable, enable, revoke-sessions and replace-assignments are allowed only if the target's effective
permissions, in every branch, are a subset of the caller's (403 `target_outranks_caller`). Acting on an owner
needs an owner (403 `owner_required`). Without this rule `operators.manage` is a takeover of every other
operator. **HUMAN:** is a subset rule right, or should only owners manage operators who hold more?

### Login throttling (H2, M-B)
Only failed attempts are counted, on the lower-cased, trimmed username. Three bands:
- per (username, IP): tight, and it refuses further logins for that pair, even with the right password,
  until the wait ends (otherwise guessing could go on). An attacker blocks only their own IP.
- per username across IPs: a high threshold, and it only delays (never a hard lock), so a stranger cannot
  keep a real operator out.
- per IP across usernames: a threshold far above the per-(username, IP) one, and it only delays and never
  refuses a correct login.

Thresholds are configuration. **HUMAN**, proposed defaults: 5 failures per (username, IP) in 15 minutes, then
doubling waits from 30 seconds up to 15 minutes; 50 per username per hour before logins for that name are
delayed 5 seconds; 200 per IP per 15 minutes before logins from that IP are delayed 5 seconds.
Accepted residual risk: behind one club NAT, a colleague's repeated typos can block one username for the
whole club's IP for a while (the owner signs in from another network or waits); and a distributed attacker
with many IPs can try a few passwords against a named owner, slowed only by the per-username delay. Argon2id
cost, the password policy and, later, two-factor login (Q25) are the defence against that.
The IP check runs before hashing, concurrent hashing is capped, and unknown users cost an Argon2id
verification against a dummy hash. A trusted-device cookie that exempts a known browser from the
per-username delay is possible later.

### Refresh and sessions (H3, M4, M12)
- Refresh token: 256 bits random, base64url, stored only as SHA-256, compared in constant time.
- Rotation is one atomic conditional update; zero rows means reuse, which revokes the family and answers 401
  `refresh_token_invalid`, the same code as for unknown, expired or revoked tokens.
- `OperatorSession.id` is the family id and the JWT `sid`; it never changes when the token rotates. Each family
  has `created_at`, `last_used_at` and an absolute expiry (creation + 30 days). `expiresAt` and the cookie
  Max-Age are min(idle 7 days from last use, absolute). (Since ADR 0021 the web cookie has no Max-Age or Expires.) A web family cannot refresh through the mobile
  route and the other way round.
- No grace window after rotation (**HUMAN:** a 10 second grace for a lost response would help flaky mobile
  networks but lets a stolen token be used once more). P1-23 serializes refresh across tabs.
  **As built (P1-15):** there is a short grace for a lost response, web 5 s and mobile 10 s by default
  (`AUTH_REFRESH_GRACE_*`, 0 switches it off, at most 30 s), once per token and audited. The risk is described in
  the [server README](../../apps/server/README.md).
- Web cookie: `__Secure-club_refresh; HttpOnly; Secure; SameSite=Strict; Path=/api/v1/auth`, no `Domain`, and
  `Secure` is never switched off by a configuration flag (browsers treat localhost as secure). The header
  `X-Requested-With: club-web` and a strict CORS Origin check (a wrong Origin answers 403 `csrf_check_failed`
  before the token is read) are required for refresh. Logout uses the bearer token when present; without one it accepts the
  cookie, with the same `X-Requested-With` and Origin checks as refresh. A bearer token and a cookie of different
  sessions are refused (401, nothing revoked). A cookie that was already rotated counts as reuse: the family is
  revoked. A 401 of refresh clears the cookie with the same name, Path and flags, an empty value and
  `Max-Age=0`. A 401 of logout does so only when the request passes the Origin and `X-Requested-With` check
  (amended 2026-12-28, below).
- Cross-site sign-in and sign-out (amended 2026-12-28, after the P2-03 security audit):
  - The API reads JSON bodies only. A form cannot send one, and another origin cannot send
    `application/json` without a CORS preflight, which the server never allows.
  - Web sign-in also refuses (403 `csrf_check_failed`, before validation and before attempts are counted) a
    request whose `Origin` is present and not on the allow-list. This is a second defence, in case a parser or
    CORS is added later, and against DNS rebinding. An absent `Origin` is accepted, so scripts and the
    install check keep working; browsers send one on every POST. An empty allow-list therefore refuses every
    browser, as for refresh and the socket (ADR 0019). `X-Requested-With` is not required: it would add nothing
    to the JSON rule and would break non-browser callers.
  - Mobile sign-in is unchanged: it sets no cookie, and needs no `Origin`.
  - A 401 of logout clears the cookie only for a request with an allowed `Origin` and the header. A form on
    another site has neither, and `SameSite=Strict` does not stop a `Set-Cookie` on a top-level navigation.
  - Rejected: the refresh rule (`Origin` required plus the header) on sign-in; clearing on any request with a
    valid bearer token (no client needs it, and it is a second rule to test).
- Mobile login and refresh need `mobile.use` in at least one branch, checked after the credentials. Removing
  it ends the mobile sessions (event reason `permission_revoked`); a later mobile refresh answers 401
  `refresh_token_invalid`, not 403, like any dead token.
- Access token (L13): algorithm pinned, `iss`, `aud` (operator), `exp`, `sid` always checked, `kid` for key
  rotation, `auth_version` compared per request with at most 5 seconds of staleness. The revocation event goes
  only to the socket of the revoked session.

### Passwords (M1, L4, L5)
- No password in any response. Create and reset take a temporary password in the request, with
  `mustChangePassword` forced. It expires (`Operator.mustChangeBy`; **HUMAN:** default 72 hours); after that
  login answers `invalid_credentials` until a reset. Enabling an account forces `mustChangePassword` and needs
  a reset first.
- Password policy: 10 to 128 characters after NFKC, not among common passwords, not equal to the username or
  display name; the same for temporary passwords. Login checks only the maximum length.
- Change-password failures are counted per operator and per session; the session is revoked after 5
  (**HUMAN:** N), and 429 always carries `Retry-After`.
- After `mustChangeBy` has passed, change-password answers 403 `temporary_password_expired` and revokes the
  session.
- No PIN endpoint in Phase 1.

### Owners and assignments (M8, M9, L-4, L-6)
Renaming an operator follows the same target rule (renaming a more powerful operator is spoofing). The
subset, grant and last-owner checks run in the same transaction as the write, under the same lock, so a
parallel request cannot invalidate them; P1-17 needs parallel tests for each (grant versus revoke, two
disables, a rename during a role change). Resetting a disabled operator is allowed and leaves it disabled.

The Owner set can only be assigned for all branches (a branch-scoped one is refused with `invalid_value`). The
last-owner check counts active operators with an all-branches Owner assignment and runs under a row lock or
serializable isolation; P1-17 needs a parallel test (two owners disabled at once, one stays). A replace of
assignments is refused if it would remove an assignment the caller could not have granted, if an id is
unknown or the branch archived (400 `validation_failed`, never a 5xx), and a set with organization-level
permissions cannot be assigned to one branch. Deleting a set and assigning it run under one lock.

### Unlocking a login (P1-37, 2026-12-25)
`POST /operators/{operatorId}/unlock-login`, with a reason and an Idempotency-Key, answering 204.
- Owner only. No new permission key: a key could be put into any permission set, which would widen who
  may unlock. The route needs `operators.manage` (every owner holds it) and the service then requires the
  Owner set (403 `owner_required`).
- Not on your own account (403 `cannot_modify_self`), like password reset: otherwise a stolen owner session
  could clear its own owner's counters and keep guessing that password. The refusal only slows an attacker:
  a stolen owner session can create a second owner and use it to unlock the first (every step is audited).
  Confirmed by the human on 2026-12-25; a club with one owner waits for the throttle to end.
- No `version`: the operator row does not change. No "not locked" refusal: the lock is per (username, IP),
  and a marker when nothing is locked does no harm.

### Health and metrics (H4)
`/health/*` and `/metrics` are served only on a separate internal listener that the reverse proxy does not
forward. The public listener answers 404, and P1-10 needs a test
for it. `/health/ready` returns only `{ status }`.

### Public status (P1-29, 2026-12-26)
The mobile app shows server health, and `/health/*` is not reachable from a phone. The human decided on a
separate public operation, `GET /api/v1/status`; the internal listener does not change.
- Exposed: whether the server can serve. 200 `{ "status": "ok" }`, or 503 `not_ready` with a fixed title and
  no `detail` or `errors`. No dependency names, versions, timings or host names. An anonymous caller learns
  only that there is a club server and whether it works, which a sign-in attempt already shows.
- "Can serve" is the readiness of `/health/ready`: every registered check passes (today the database) and the
  process is not shutting down.
- Load: one dependency check per process per 5 seconds at most, shared by concurrent callers, failures
  included, so the database load does not grow with the number of callers. Shutting down is answered at once,
  never from the cache. No per-IP rate limit: a cached answer costs about as much as a 404, and everyone in a
  club shares one address.
- `PublicStatus` is its own schema, so a field added to the internal `HealthStatus` cannot reach the public.
- Alternatives: forwarding `/health/ready` through the proxy (names the failed checks, uncached); showing
  only whether the server answers (says nothing about the database).
- Consequence: the status can be up to 5 seconds old, plus the time of a check.

### Caching, idempotency and the audit log (H5, M5)
Every response carries `Cache-Control: no-store` and `Pragma: no-cache`. The idempotency store keeps a
SHA-256 of the canonical request and the response, never the request body, scoped to caller, method and route,
for 24 hours. The digest is an HMAC-SHA-256 with a key from the encrypted settings store, not a plain hash, because a
request can hold a password and a leaked store must not allow guessing it; the route in the scope is the concrete
path including ids. Login and refresh do not use it, because their responses hold tokens.

### Smaller points
- `deviceLabel`, names and display names reject control and bidirectional-control characters (L6). Names (not device labels) now also reject invisible characters: ADR 0020.
- `login_attempts` stores a keyed HMAC of the normalized username, takes the client IP from one trusted
  source (the proxy), and is purged after a retention period. **HUMAN:** retention under the Data Privacy Act;
  proposed 90 days (L7).
- Audit branch filters: a branch the operator does not hold the permission in answers 404, and a filter never
  widens visibility (L8).
- Archiving a branch needs the permission for all branches (**HUMAN**, L9); assignments of an archived branch
  stay but grant nothing and cannot be created.
- A new organization time zone is audited with old and new values. Phase 3 decides from when it applies to
  tariffs (L10).
- Disable and enable need a `reason`. `DELETE /operators/{id}/sessions` has no body, so its reason is
  the audit entry's default; **HUMAN:** require one with a query parameter? (L12)
- The currency of the organization cannot be changed through the API.

## Alternatives
- One login operation that returns the refresh token only when asked: one schema could leak it to the web by a
  server bug. Two operations make the web schema safe by construction.
- Cookie `__Host-` prefix: requires `Path=/`, which sends the token to every API call.
- A server-generated temporary password returned once: a password in a response.

## Consequences
- The contract differs from 06 in these places: mobile auth operations, `/health/ready`, the
  `X-Requested-With` header, logout by cookie, and the extra problem codes. 06 is updated.
- P1-08 must add to `operator_sessions`: `created_at`, `last_used_at`, `absolute_expires_at` (the row is the
  family: its id is the family id), and to `operators`: `must_change_by`. `login_attempts` keeps a keyed hash.
- Clients must serialize refresh across tabs (P1-23).
- The generator now refuses a contract with a response secret, a free-form response object that is not on the
  allow-list, an operation without access, audit action or response headers declared as here.
