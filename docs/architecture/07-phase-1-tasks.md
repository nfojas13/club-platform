# 07 - Phase 1 task breakdown (Foundation)

Status: **approved by the human on 2026-12-20**. Deliverable 7 of PRODUCT_SPEC section 7.

**Goal of the phase demo:** on a clean machine, start the stack, sign in to the Manager web app as the
owner, create a branch, a permission set and an operator, sign in as that operator, and see that the UI
hides and the API refuses what they may not do. Revoke their session and watch them be signed out.

**Scope decisions**
- Phase 1 creates only the tables in 03 section 3. Later tables arrive with their own phase, so we do
  not freeze designs that open questions may change.
- Mobile, client shell and Companion get scaffolds only. No kiosk lockdown, pairing or mobile login yet.
- This machine has .NET SDK 8.0.428 but no Node, pnpm, Docker or `gh`, so P1-01 comes first and needs
  approval to install.

**For every task** the Definition of Done in CLAUDE.md section 8 also applies: code review, security
audit where marked, lint, type-check and tests passing, strings through i18n. Size target: under a day
and about 400 changed lines, not counting generated files and lockfiles.

## Order and parallel work

```mermaid
flowchart LR
  P01[01 Toolchain] --> P02[02 Scaffold]
  P02 --> P03[03 Dev stack] & P04[04 Contract tooling] & P06[06 CI] & P09[09 Domain primitives]
  P04 --> P05[05 Identity contract] & P10[10 Server skeleton]
  P03 --> P07[07 DB layer]
  P10 --> P07
  P05 --> P08[08 Foundation migration]
  P07 --> P08
  P08 --> P11[11 Audit] & P12[12 Idempotency] & P13[13 Outbox]
  P11 --> P14[14 Login] --> P15[15 Refresh] --> P16[16 Permissions]
  P16 --> P17[17 Operators] & P18[18 Permission sets] & P19[19 Org and branches] & P21[21 WebSocket]
  P12 --> P17 & P18 & P19
  P18 --> P20[20 Bootstrap, seed]
  P05 --> P22[22 ui-shared] & P23[23 api-client]
  P22 --> P24[24 Web shell]
  P23 --> P24 --> P25[25 Web login] --> P26[26-28 Admin screens]
  P23 --> P29[29 Mobile scaffold]
  P04 --> P30[30 Client scaffold] --> P31[31 Companion scaffold]
  P07 --> P32[32 Test harness] --> P33[33 API tests] --> P35[35 Docs, demo]
  P26 --> P34[34 E2E] --> P35
```

| Wave | Can run in parallel |
|---|---|
| 1 | P1-01, then P1-02 |
| 2 | P1-03, P1-04, P1-06, P1-09 |
| 3 | P1-05, P1-10, P1-30 |
| 4 | P1-07, P1-22, P1-23, P1-31 |
| 5 | P1-08, P1-24, P1-29, P1-32 |
| 6 | P1-11, P1-12, P1-13 (one at a time if there is one backend-builder) |
| 7 | P1-14, P1-15, P1-16 in sequence |
| 8 | P1-17, P1-18, P1-19, P1-21, P1-25, P1-36, P1-37 |
| 9 | P1-20, P1-26, P1-27, P1-28, P1-33, P1-38 |
| 10 | P1-34, P1-35 |

## Tasks

<!-- TASKS:BEGIN (this block is copied into docs/PLAN.md; keep both the same) -->

#### P1-01 Approve, verify and install the toolchain
Owner: lead-architect with the human | Rules: none | High-risk: no | Depends on: P0-02, Q1, Q2 | Status: done (2026-12-20)
- [x] Each version marked [verify] in 01 is checked against the vendor's site, with link and date
- [x] The human has approved the exact list before anything is installed
- [x] `node`, `pnpm`, the container runtime and the agreed .NET SDK report the agreed versions
- [x] Versions are pinned in `.nvmrc`, `package.json` and `global.json`
- [x] CLAUDE.md changes (stack table, packages) are made or declined by the human

#### P1-02 Monorepo scaffold
Owner: lead-architect | Rules: none | High-risk: no | Depends on: P1-01, Q4 | Status: done (2026-12-21)
- [x] Folders match 05; `pnpm install` works on a clean clone
- [x] `pnpm lint`, `typecheck` and `test` run across all packages and pass
- [x] TypeScript `strict` is on; C# has nullable on and warnings as errors
- [x] A forbidden import (for example web importing `domain`) fails lint
- [x] `.gitignore` covers `.env` files, keys and build output

#### P1-03 Local development stack
Owner: lead-architect | Rules: none | High-risk: no | Depends on: P1-02 | Status: done (2026-12-21)
- [x] `docker compose up -d` starts PostgreSQL, Redis and the TLS proxy with health checks
- [x] Data survives a restart; one documented command resets it
- [x] Database and Redis ports are reachable only from the local machine
- [x] `.env.example` lists every variable, without real secrets
- [x] If containers are not approved, the documented alternative gives the same result

#### P1-04 Contract tooling and shared conventions
Owner: lead-architect | Rules: 10, 11 | High-risk: no | Depends on: P1-02 | Status: done (2026-12-25)
- [x] OpenAPI and JSON Schema sources generate TypeScript and C# types with one command
- [x] CI fails when generated files are out of date
- [x] Money, time, pagination, problem errors, `version` and `Idempotency-Key` are defined once
- [x] The WebSocket envelope in 06 section 3 is defined, with one example event

#### P1-05 Identity and organization contract
Owner: lead-architect | Rules: 10 | High-risk: yes | Depends on: P1-04 | Status: done (2026-12-21)
- [x] Every Phase 1 endpoint in 06 has request, response and error schemas
- [x] Each operation declares its permission in the contract
- [x] The full permission key list in 06 section 4 is an enum
- [x] No response schema contains a password, PIN, hash or refresh token; on web the token is only a cookie

#### P1-06 Continuous integration
Owner: lead-architect | Rules: none | High-risk: no | Depends on: P1-02, Q5 | Status: done (2026-12-25)
- [x] Every change runs lint, type-check, unit tests and contract drift check; C# builds on Windows
- [x] Integration tests run against a real PostgreSQL once P1-32 exists
- [x] A failing step blocks merging (by the lead's rule only: a private repository on GitHub Free has no branch protection, see `.github/workflows/README.md`)
- [x] Dependency audit and secret scanning run
- [x] CI runs type-check and unit tests for every package, so a missing translation fails the build
- [x] CI runs the server integration tests, including the shared client against the real gateway

#### P1-07 Database access layer and migration runner
Owner: backend-builder | Rules: 10, 11 | High-risk: yes | Depends on: P1-03, P1-10 | Status: done (2026-12-21)
- [x] `pnpm db:migrate` applies numbered SQL files once, in order, and refuses an edited one
- [x] Migrations use a separate role; the app role cannot change the schema
- [x] The transaction helper retries deadlocks and serialization failures, with a limit
- [x] The server refuses to start if migrations are missing

Follow-ups:

- Give `expired-password-route.test.ts` a longer timeout: it imports every controller and once passed the 5 s default on a busy machine (written under P1-37)
- The migration runner should check that `schema_migrations` is a real table owned by the migration role; today any relation of that name is accepted (security audit, low)

#### P1-08 Foundation migration and append-only guard
Owner: lead-architect | Rules: 10 | High-risk: yes | Depends on: P1-05, P1-07, Q3, Q4 | Status: done (2026-12-22); CI check added 2026-12-25
- [x] Creates exactly the tables, constraints and indexes of 03 section 3
- [x] A reusable guard makes `audit_log` append-only by both trigger and grants
- [x] `UPDATE`, `DELETE` and `TRUNCATE` on it fail as the app role
- [x] A second `organization` row is refused
- [x] Drizzle schema and database match, checked in CI (`pnpm db:check` exists and passes; wiring it into CI is part of P1-06)

#### P1-09 Domain primitives: money, rounding and time
Owner: backend-builder | Rules: 5, 11 | High-risk: yes | Depends on: P1-02 | Status: done (2026-12-21)
- [x] The money type accepts only safe integers and refuses mixed currencies
- [x] Half-up rounding and largest-remainder splitting follow 03 section 2; parts always sum to the total
- [x] UTC to local conversion is tested for Manila and for a zone with DST, including skipped and repeated hours
- [x] No I/O and no clock access; coverage at least 90%

#### P1-10 Server skeleton
Owner: backend-builder | Rules: none | High-risk: no | Depends on: P1-04 | Status: done (2026-12-21)
- [x] API and worker start from one codebase and shut down cleanly
- [x] Invalid configuration stops start-up with a clear message that shows no secret values
- [x] Logs are JSON with a request ID; a test proves passwords and tokens are redacted
- [x] Errors use the contract format and never leak stack traces
- [x] Health endpoints work; unknown request fields are refused

#### P1-11 Audit log
Owner: backend-builder | Rules: 10 | High-risk: yes | Depends on: P1-08 | Status: approved
- [x] Services record actor, action, entity, branch, app, device and reason in the same transaction as the change
- [x] If the change rolls back, no audit row remains, and the reverse
- [x] Secret fields are removed from the recorded changes
- [x] `GET /audit-log` is filtered and paged (its permission check is completed in P1-16)

#### P1-12 Idempotency
Owner: backend-builder | Rules: 11 | High-risk: yes | Depends on: P1-08 | Status: approved
- [x] The key and response are stored in the same transaction as the operation
- [x] A repeat returns the first response; a changed body gets 422; a missing required key gets 400
- [x] 20 simultaneous requests with one key perform the operation once
- [x] Keys are separate per actor; a failed operation can be retried with the same key

#### P1-13 Outbox and worker dispatcher
Owner: backend-builder | Rules: 11 | High-risk: no | Depends on: P1-08 | Status: approved
- [x] Events are stored only if the transaction commits
- [x] Each consumer gets every event at least once, even if the worker is killed
- [x] Failures retry with backoff and then stop in a visible failed state
- [x] Durable jobs (`pg-boss`) can be enqueued in the same transaction

#### P1-14 Operator login
Owner: backend-builder | Rules: 10 | High-risk: yes | Depends on: P1-11 | Status: approved
- [x] Passwords use Argon2id with parameters recorded for later upgrade
- [x] Wrong username and wrong password give the same response and similar timing
- [x] Limits apply per account and per IP, stored in PostgreSQL; a locked account can still be unlocked by the owner
- [x] Disabled operators cannot sign in; `must_change_password` allows only changing the password
- [x] Successful and failed logins are audited

#### P1-15 Refresh tokens and session management
Owner: backend-builder | Rules: 10 | High-risk: yes | Depends on: P1-14 | Status: approved
- [x] Refresh tokens are stored hashed and rotated on each use
- [x] Reusing an old token revokes the whole family, except for a short, tested allowance for a lost response
- [x] On web the token is an HttpOnly, Secure, SameSite cookie and the refresh endpoint checks the origin
- [x] Logout, remote sign-out, password change and disabling take effect on the next request (accepted for now: a sign-out sent after the access token expired leaves the server session alive; see P1-23 and P1-25)

#### P1-16 Permission guard and branch scope
Owner: backend-builder | Rules: 10 | High-risk: yes | Depends on: P1-15 | Status: approved
- [x] The server does not start if a route has neither a permission nor an explicit public mark
- [x] The check uses the branch of the stored data, not one sent by the client
- [x] Another branch's record returns 404, and nothing else is revealed
- [x] Removing a permission takes effect without a new login

#### P1-17 Operators API
Owner: backend-builder | Rules: 10, 11 | High-risk: yes | Depends on: P1-12, P1-16 | Status: approved
- [x] Endpoints match the contract; each has allowed, denied and wrong-branch tests
- [x] Nobody can grant permissions they do not hold, or change their own assignments
- [x] The last active owner cannot be disabled or demoted, even by two simultaneous requests
- [x] Stale `version` gets 409; every change is audited
- [x] Every write takes the shared management lock first (one `pg_advisory_xact_lock` for operator and permission-set changes)
- [x] Every write re-checks the caller's session and `auth_version` inside its own transaction

#### P1-18 Permission sets API
Owner: backend-builder | Rules: 10 | High-risk: yes | Depends on: P1-12, P1-16 | Status: approved
- [x] Sets can be created, edited and deleted; a set in use cannot be deleted
- [x] The Owner set cannot be changed and always has every permission
- [x] Unknown permission keys are refused
- [x] Editing a set cannot add permissions the editor does not hold
- [x] Every write takes the shared management lock first (one `pg_advisory_xact_lock` for operator and permission-set changes)
- [x] Racing an assignment or removal against a set edit gives the result of one of the two serial orders

#### P1-19 Organization and branches API
Owner: backend-builder | Rules: 10, 11 | High-risk: yes | Depends on: P1-12, P1-16 | Status: approved
- [x] Only valid IANA time zones are accepted (currency codes are checked at setup, see P1-20)
- [x] The currency can never be changed through the API (ADR 0017)
- [x] Operators see only their branches
- [x] Branches are archived, never deleted; changes are audited

#### P1-20 First-run setup and demo seed
Owner: backend-builder | Rules: none | High-risk: yes | Depends on: P1-18, P1-19 | Status: approved
- [x] The first owner is created by a command on the server, never through an open web page or default password
- [x] The command refuses to run if an owner exists
- [x] `pnpm db:seed` creates demo branches, presets and operators, and may be run twice
- [x] The seed refuses to run in production mode
- [x] Setup accepts only a currency from a fixed list of supported ISO 4217 codes (the human picks the list) and says the choice is permanent

#### P1-21 WebSocket gateway
Owner: backend-builder | Rules: none | High-risk: yes | Depends on: P1-13, P1-16 | Status: approved
- [x] The token is sent in the first message; a socket without one closes after a short timeout
- [x] Topic subscriptions check permission and branch
- [x] Revoking a session closes its socket within 5 seconds
- [x] An outbox event reaches subscribers; message size and rate are limited
- [x] The client-to-server messages (authenticate, subscribe, acknowledgement, authentication errors) and a heartbeat are defined in the contract first (lead-architect), and the shared client uses them

Note (2026-12-24): the contract is done (manager socket, events `connection.*`, `subscription.updated`, `branch.updated`);
design in ADR 0019 (Accepted, 2026-12-24), including per-address and per-operator connection limits.

#### P1-22 Shared UI package
Owner: web-builder | Rules: none | High-risk: no | Depends on: P1-05 | Status: approved
- [x] English and Filipino strings, one file per feature; CI fails on a missing key
- [x] `can()` works from the contract's permission enum
- [x] Money and date formatters take integer minor units and UTC
- [x] No DOM or React Native imports

#### P1-23 Shared API client
Owner: web-builder | Rules: 11 | High-risk: yes | Depends on: P1-05 | Status: approved
- [x] Uses generated types only; token storage is supplied by the app
- [x] Several simultaneous 401 responses cause one refresh
- [x] Network retries of a POST reuse the same idempotency key
- [x] WebSocket reconnects with backoff and tells the app to refetch
- [x] Sign-out refreshes first when the access token has expired, and never treats that 401 as signed out (until the contract allows a cookie-only sign-out)

#### P1-24 Manager web shell
Owner: web-builder | Rules: none | High-risk: no | Depends on: P1-22, P1-23 | Status: approved
- [x] Navigation, light and dark themes, language switch and branch switcher work at phone, tablet and desktop widths
- [x] Loading, empty, error, offline and no-permission states exist as shared components
- [x] Keyboard focus and labels pass an automated accessibility check
- [x] Installable as a PWA; API responses are not cached by the service worker
- [x] The web app is served from the same origin as the server, with a proxy in development, and `AUTH_ALLOWED_ORIGINS` lists it (in development; production serving is in P1-35)

#### P1-25 Web login and session handling
Owner: web-builder | Rules: none | High-risk: yes | Depends on: P1-15, P1-24 | Status: approved
- [x] Login, logout, forced password change and lockout messages work
- [x] No token is ever stored in localStorage or sessionStorage
- [x] A page reload keeps the user signed in; a revoked session returns to login
- [x] The operator can see and end their own sessions
- [x] Sign-out refreshes first when the access token has expired, and never treats that 401 as signed out (until the contract allows a cookie-only sign-out)
- [x] Form validation schemas shared with mobile live in `packages/ui-shared` (adds `zod` to it)
- [x] The lockout message says how long to wait, from the server `Retry-After` header
- [x] `GET /auth/me` is built first (backend-builder, the P1-37 item), so a reload can restore permissions
- [x] The app signs out before switching operator, and explains an unconfirmed sign-out in both languages
- [x] A password change whose answer was lost is never reported as simply a wrong password, and answers that arrive after the operator changed are not shown

#### P1-26 Operators screens
Owner: web-builder | Rules: none | High-risk: yes | Depends on: P1-17, P1-25 | Status: approved
- [x] List, create, edit, disable, reset password, assign sets per branch, sign out devices
- [x] Actions without permission are hidden; a 403 is still handled
- [x] A 409 offers to reload without losing typed input

#### P1-27 Permission set screens
Owner: web-builder | Rules: none | High-risk: yes | Depends on: P1-18, P1-25 | Status: approved
- [x] Permissions are grouped by area with a plain-language description in both languages
- [x] The Owner set is shown as read-only
- [x] Sets can be duplicated, and show who uses them

#### P1-28 Organization and branch screens
Owner: web-builder | Rules: none | High-risk: yes | Depends on: P1-19, P1-25 | Status: approved
- [x] Organization name, time zone and language can be edited; the currency is shown read-only (ADR 0017)
- [x] Branches can be created, edited and archived with a confirmation
- [x] The branch switcher updates without a reload

#### P1-29 Manager Mobile scaffold
Owner: mobile-builder | Rules: none | High-risk: no | Depends on: P1-22, P1-23 | Status: approved
- [ ] Expo app builds for Android and shows the five tabs as placeholders
- [ ] It uses the shared strings and shows server health through the shared API client
- [ ] Light and dark themes, and phone and tablet layouts, switch correctly
- [x] The development build process is documented, including what iOS needs
- [ ] Dates and times are checked on real Android and iOS devices, including an unknown time zone
- [x] The five tab names and the server health text are added to `packages/ui-shared` (web-builder)
- [ ] On real devices, redirects are not followed and the insecure-connection switch exists only in development builds
- [x] Decide how server health is shown: `/health/*` is only on the internal listener (ADR 0017)
- [ ] The server setting `AUTH_ALLOWED_ORIGINS` covers the mobile app if its live connection sends an `Origin` header (ADR 0019)

Note (2026-12-26): server health is shown with the public `GET /status` (ADR 0017, "Public status"), built
on the server before the scaffold. It reports only "ok" or "not ready".

Follow-ups:

- The database health ping is abandoned on timeout, not cancelled: give it its own `query_timeout`, and keep one pending check per name before more checks are registered (security audit of `/status`, low)
- Before any money operation on mobile: add a secure random source for idempotency keys (`expo-crypto` `randomUUID`)
- CI should check the Android release manifest (no cleartext traffic, not debuggable); consider `addGeneratedScheme: false` to drop the `exp+` scheme from release builds
- Before a store release: choose the app ID and name (now placeholders), add an icon, and set a real https address for release builds in `eas.json`
- Sign-in task: clear a leftover iOS keychain token on first launch after install; add the route guard, biometric and auto-lock and remote sign-out from the spec; decide how a LAN https certificate is trusted
- Targeting Android SDK 37 would need the local network permission
- The CI `checks` job now installs React Native and exports mobile bundles: watch its 20-minute limit
- lead-architect: this task is marked not high-risk, but it adds token storage and transport settings (it was audited)

#### P1-30 Client shell scaffold
Owner: windows-builder | Rules: none | High-risk: yes | Depends on: P1-04, Q2 | Status: done (2026-12-27)
- [x] Solution has Service, UI, Ipc, Core and test projects, and builds without warnings
- [x] UI and service exchange one versioned ping over a named pipe
- [x] The pipe refuses other users and unknown or oversized messages, with tests
- [x] Runs as a normal console process in development; makes **no** changes to Windows policy or shell
- [x] `packages/windows-shared` connects using generated types

Follow-ups:

- Check on a real PC: a second Windows account is refused, the service as LocalSystem works with a guest-run window, and another computer cannot open the pipe
- Before an installer: keep the service running and retry when the pipe name is taken; make a pipe failure trigger service recovery; rate-limit refusal and retry warnings; make the install folder and `appsettings.json` read-only for the guest; log to a file; check the UI account is a user (Entra ID `S-1-12-1-*` accounts are refused today)
- Before any pipe message beyond ping: add the per-launch nonce, caller process check and fixed command list of ADR 0008
- Run the status check against the real server in CI or the simulator
- Add a repository `NuGet.config` that lists only nuget.org with package source mapping
- Two client shell tests failed once on a loaded machine and passed 11 runs afterwards (seen 2026-12-27 during P1-36; names not captured): find and fix the timing assumption

#### P1-31 Companion scaffold
Owner: windows-builder | Rules: none | High-risk: no | Depends on: P1-30 | Status: done (2026-12-27)
- [x] Service and local web page run, listening on localhost only
- [x] Printer, drawer, scanner and terminal interfaces exist, with fake versions and tests
- [x] Uses `packages/windows-shared`

Follow-ups:

- Before anything calls the payment terminal: register fakes only behind a development setting, and refuse simulated devices for money
- Before server integration: the terminal result returns the provider reference, approved amount and currency, which the server verifies (rule 6)
- Before real devices: poll device state in the background instead of on each page load; a session-0 service cannot read a keyboard-mode (HID) scanner; the fake scanner keeps early scans, which a real one must drop
- Before any action or sign-in on the local page: authentication, and a way to know the page is genuine (port squatting)
- Before installing as a service: Program Files with an admin-only ACL and a low-privilege account, file or event logging, service recovery, the server URL bound to the paired credential, a `CLUBCOMPANION_` environment prefix
- Move the status service, settings parsing and log setup, now duplicated with the client shell, into `packages/windows-shared`
- Not built yet (spec 4.5): pairing, print and drawer jobs, the offline queue and the customer display
- Choose the printer, drawer, scanner and terminal models for the first club (human)

#### P1-32 Integration test harness
Owner: test-engineer | Rules: none | High-risk: no | Depends on: P1-07 | Status: done (2026-12-25)
- [x] Tests run against a real PostgreSQL, isolated from each other, with a controllable clock
- [x] Helpers create operators with chosen permissions and branches
- [x] A helper runs every endpoint as signed-out, denied and wrong-branch
- [x] Coverage is reported per package (TypeScript packages; C# coverage is a follow-up)

Follow-ups:

- C# coverage for `packages/windows-shared` and `packages/contracts` (needs the `coverlet` package).
- A "not built yet" list for the endpoint matrix, needed once a contract operation lands before its server code.
- One shared API module list for `runApi` and the harness, so they cannot drift apart.

#### P1-33 API acceptance tests
Owner: test-engineer | Rules: 10, 11 | High-risk: no | Depends on: P1-17, P1-18, P1-19, P1-21, P1-32 | Status: done (2026-12-25)
- [x] Written from this plan and the contract, not from the builders' code
- [x] Every Phase 1 endpoint has allowed and denied tests
- [x] Named tests exist, such as `rule-10 audit records cannot be changed` and `rule-11 double submit acts once`
- [x] Token reuse, privilege escalation and last-owner races are covered

Found while testing and fixed here: `/health/*` and `/metrics` were on the public API (ADR 0017, P1-10); they
are now on an internal listener (`INTERNAL_HOST`, `INTERNAL_PORT`).

Follow-ups:

- Share and briefly cache the readiness check, and cap connections and request time on the internal listener.
- Warn or refuse when `INTERNAL_HOST` is a wildcard address.
- The 503 of `/health/ready` names the failed checks, but ADR 0017 says the body is only the status.
- The route check should refuse internal-only operations on the public app, and others on the internal one.
- At deployment, keep `INTERNAL_PORT` behind the firewall.

#### P1-34 Web end-to-end tests
Owner: test-engineer | Rules: none | High-risk: no | Depends on: P1-20, P1-26, P1-27, P1-28 | Status: done (2026-12-26)
- [x] The phase demo at the top of 07 runs as a Playwright test in CI
- [x] Both languages and a phone-size screen are covered
- [x] No test relies on fixed waiting times
- [x] Automated runs can load demo data without typing (`db:seed` requires a terminal and the organization name), without weakening that guard for real installations

Follow-ups:

- A revoked operator stays on screen until the next profile check (up to 60 s): the web app opens no
  WebSocket. The server refuses at once.
- A refresh within 5 s of sign-in or rotation gets 429, so a quick reload or password change pauses for 5 s.

#### P1-35 Documentation and phase demo
Owner: lead-architect | Rules: none | High-risk: no | Depends on: P1-33, P1-34 | Status: approved
- [x] The README lets a new developer start the system on a clean machine
- [x] Architecture documents and ADRs match what was built
- [x] Known problems are listed; contract drift is checked
- [x] The human has seen the demo and approved it
- [x] The install guide says how to mark a server as production and how to recover a lost owner account
- [x] The built web app is served from the same address as the server, and the service worker file is not held in the HTTP cache
- [x] The web app tells an operator when a new version is ready and offers to reload
- [ ] Checked in real Chrome and Edge: saving a new or reset temporary password does not overwrite the administrator's own saved login
- [ ] A native speaker has checked the Filipino text, above all the permission descriptions for money, personal data and remote access (deferred to before real use, human, 2026-12-27: not needed for the phase demo; see [PRE-LAUNCH](../PRE-LAUNCH.md) and the sheet [filipino-review](../filipino-review.md))
- [x] Production sets `TRUST_PROXY` and the API port is reachable only through the proxy; otherwise the per-address socket limits apply to everyone together (ADR 0019)

#### P1-36 Scheduled purge jobs
Owner: backend-builder | Rules: none | High-risk: yes | Depends on: P1-13, P1-14 | Status: done (2026-12-27)
- [x] The worker runs `purge_idempotency_keys` and `purge_login_attempts` on a schedule
- [x] Rows past their retention period are removed and newer rows stay
- [x] A purge that fails, or has not succeeded for 25 hours, raises an alert
- [x] Done before any production deployment (idempotency rows hold a password fingerprint until purged)
- [x] Retired refresh tokens and ended sessions are purged (needs a migration and a session guard change)

Follow-ups:

- Alerts are error log entries only (accepted by the human for now); before production, monitor the worker process and the `purge_failed`, `purge_stale`, `purge_overdue` and `purge_check_failed` events from outside
- Before production: batched successor functions for `purge_login_attempts` and `purge_idempotency_keys`, and an index on `login_attempts(attempted_at)`

#### P1-37 Login and session follow-ups
Owner: backend-builder | Rules: 10 | High-risk: yes | Depends on: P1-15, P1-17 | Status: done (2026-12-27)
- [x] Retrying a password change that already succeeded returns the stored result and counts no failed attempt
- [x] Sessions ended during a password change (expired temporary password, too many failures) are audited
- [x] Refresh ignores `mobile.use` held only on archived branches, as login does (before P1-19 archives branches)
- [x] The owner can unlock a locked login through an endpoint (lead-architect adds it to the contract first)
- [x] A device name with a double space or hidden character does not make login fail with a server error (before any mobile app ships)
- [x] An operator display name the database would reject is cleaned or refused with a validation error on create and rename, never a server error
- [x] Emptying, renaming or deleting a permission set requires holding its current permissions, even when nobody is assigned to it
- [x] `GET /auth/me`, which is in the contract, is built
- [x] Repeating a create request with the same idempotency key returns the original response in the operators and permission sets APIs, not the current record
- [x] A display name with many emoji is accepted or refused with a validation error on operator create and rename, never a server error (the audit field limit counts UTF-16 units)
- [x] Error codes the server sends but the contract lacks are added to it, `reason_not_allowed` first (lead-architect), with both translations; also `operator_already_disabled`, `operator_not_disabled` and `operation_in_progress`
- [x] A password change attempted with an expired temporary password ends the session, as the contract says (today it only answers 403)
- [x] Repeating a password change with the same key cannot add login attempt rows without limit
- [x] Renaming an archived branch is refused by the server (today the API allows it; the screens do not offer it)
- [x] `branch_already_archived` is added to the contract with the other missing error codes, with both translations
- [x] The server offers the list of time zones it accepts (today the web app builds it from the browser and corrects old names; `America/Coral_Harbour` is still listed)
- [x] The server says which operators the caller may manage and which permission sets they may grant, so the web app can hide the rest (contract first)
- [x] Display names refuse zero-width and other invisible characters (contract, server and `ui-shared` together)
- [x] The server says when a temporary password has expired, instead of the web app judging it by the device clock
- [x] Outside sign-in, a 429 is not worded as too many failed attempts (web-builder)
- [x] The API says who uses a permission set, so the web app does not load every operator to find out (contract first)
- [x] One permission set can be read by its id, and editing and deleting one accept an idempotency key (contract first)
- [x] Code shared by the operator and permission set screens moves out of the operators folder (web-builder)
- [x] A database query that never answers cannot use up the server's connections (client-side query timeout or TCP keepalive on the pool; the gateway's held reads stay below the pool size)
- [x] After an unlock, a login attack that resumes raises a new throttle audit entry and warning, not one only after the window passes
- [x] `POST /operators` and `reset-password` declare the 429 `rate_limited` answer they give when the password hashing queue is full (contract)
- [x] The web app drops its own copy of the operator error messages that now have shared strings (web-builder)

Follow-ups from the web items (2026-12-27):

- When "Reload" after a conflict is rate-limited, the web app says it cannot reach the server; say that it is rate-limited (web-builder)
- Failed page loads show the rate-limit message without the wait time (web-builder)
- `useTracked` is shared with the organization screens but still lives in `permissionSets/data.ts` (web-builder)
- A native speaker checks the Filipino rate-limit wait messages

Follow-ups from the server items (2026-12-27):

- Before any money operation: a lost COMMIT answer can save a change while the caller gets an error, so every money write needs a unique constraint besides its idempotency key; check refresh-token rotation too
- Old-format idempotency rows would replay as the wrong body for up to 24 hours after an upgrade; handle this if an installation is ever upgraded from before 2026-12-27
- `silent-database.acceptance.int.test.ts` depends on wall-clock time and could be flaky on a slow machine
- After an unlock, the capped `operator.login_failed` audit entries do not restart until the window passes
- With a `DB_POOL_MAX` below 4 the gateway reserve of 3 connections is not met

Acceptance criteria for the open contract items (contract done 2026-12-27, ADR 0020):

- Time zones: `GET /time-zones` returns `UTC`, `Asia/Manila` and `Asia/Kolkata` and neither `Asia/Calcutta` nor `America/Coral_Harbour`; every listed name is accepted by `PATCH /organization`; a change to a string that is not zone-shaped (for example `+08:00` or a trailing space) is 400 `invalid_format`, and to any other unlisted name 400 `invalid_value`; a stored unlisted zone does not block other changes; without `organization.view` it is 403; the form uses this list and still shows the current value
- Caller access: `callerAccess` is on every `Operator` and `PermissionSet` the server returns; for each flag and branch, true means the matching request is not refused with 403 and false means it is; all false or empty without `operators.manage`; the screens hide what is false, and still work when the field is absent
- Names: operator create and rename, permission set, branch and organization names with any character of `NAME_FORBIDDEN_CLASS` are 400 `validation_failed`, never a 5xx; `ui-shared` refuses the same with a translated message, using the exported class; `create-owner` refuses them too; a `deviceLabel` with a C0, DEL, C1 or bidirectional control character is refused 400 by the pattern of `LoginRequest` and `MobileLoginRequest`, while other forbidden characters are cleaned from it and the sign-in works
- Expiry: an `Operator` with `mustChangeBy` also has `mustChangeExpired`, true exactly when the server refuses the temporary password; sign-in and password change judge the expiry by the database clock; the web app never compares `mustChangeBy` with the device clock
- Set users: `GET /permission-sets/{id}/operators` pages every operator with the set exactly once, disabled ones and archived branches included; 403 without `operators.view`, 404 for an unknown set; the set screen no longer loads every operator
- Set count (added 2026-12-27): for a caller with `operators.view`, every `PermissionSet` answered has `operatorCount`, 0 for an unused set, counting an operator once however many assignments they have, disabled operators and archived branches included, and equal to the entries of `GET /permission-sets/{id}/operators` over all pages; without `operators.view` the field is absent, also on create, edit and a replay whose stored answer had it; a page of sets takes no query per set; the list screen shows the count from this field, shows none when it is absent, and no longer loads any operator
- One set and keys: `GET /permission-sets/{id}` returns the set, 404 once deleted; `PATCH` and `DELETE` repeated with the same key change and audit once and answer the first response (204 for a repeated delete); keys are scoped by caller, method and resource, so the same key on another set is a new request and never answers with the first set's response; the same key on the same set with a different body or version is 422; without a key they behave as before; the web app sends a key
- Hashing queue: with the queue full, `POST /operators` and `reset-password` answer 429 `rate_limited` with `Retry-After`, change nothing, and the same key works afterwards
- Tests: `access-matrix` and `api-acceptance` cover the three new operations (test-engineer)

Follow-ups from the contract items (2026-12-27):

- The static list of old time zone names needs refreshing when tzdata renames a zone
- Names still accept U+13430 to U+1343F and the Unicode noncharacters
- A replayed create judges `mustChangeExpired` from the stored deadline
- A native speaker checks the new Filipino name-rule message
- The web app has no unlock-login button, although the server says when it is allowed (`callerAccess.unlockLogin`)
- Database constraints do not refuse the newly refused invisible characters (the server does; ADR 0020 accepts this)
- One expiry test depends on a real 3-second wait and could be flaky
- Against an older server, the permission set screen shows a set as gone

#### P1-38 Web idle sign-out
Owner: lead-architect, backend-builder, web-builder | Rules: none | High-risk: yes | Depends on: P1-25 | Status: done (2026-12-27)
- [x] Required before the web app is used in a real club: an unattended signed-in web app does not stay signed in
- [x] The human decides the idle time, whether wall displays are exempt, and whether closing the browser signs out
- [x] The server enforces the idle limit, and background checks and their refreshes do not count as activity (contract and ADR first)
- [x] Token renewal by the realtime client (the socket's `authenticate` with a refreshed token, and the refresh behind it) does not count as activity, so an open socket does not keep an unattended app signed in
- [x] The web app signs out in every tab after that time without keyboard or pointer input, and a later reload does not restore the session

Acceptance criteria (contract, ADR and migration done 2026-12-27, ADR 0021 accepted; built 2026-12-27). "Limit" is `webIdleSignOutMinutes`; an idle-expired session is a web session of a not exempt account whose last activity is the limit plus 60 seconds old or older, by the database clock. Tests set stored times, they do not wait.

Server (backend-builder, test-engineer):

- [x] Sign-in sets the last activity; `POST /auth/activity` moves it; an ordinary request, `GET /auth/activity`, `GET /auth/me`, a refresh (also on the grace path), a password change and the socket's `authenticate`, `subscribe` and `heartbeat` do not
- [x] One second inside the limit plus 60 seconds a request succeeds; at it, every authenticated operation answers 401 `unauthenticated`, also with an unexpired access token, and `POST /auth/activity` does not revive the session
- [x] Refresh of an idle-expired session answers 401 `refresh_token_invalid`, clears the cookie, rotates nothing and reports no token reuse
- [x] An open socket of a session that becomes idle-expired gets `operator_session.revoked` with reason `idle_timeout` and is closed with 4401 within one sweep; a socket cannot authenticate with such a session
- [x] The first to notice sets `revoked_reason = 'idle_timeout'` and writes one `operator_session.revoked` audit entry (actor system, that reason) in the same transaction; parallel requests write one entry; a signal that races the ending either keeps the session live or is refused, never both
- [x] An idle-expired session is in neither session list, revoking it is 404, and it does not count towards the cap of live sessions at sign-in
- [x] `GET` and `POST /auth/activity`: 401 without a token or for a dead session; allowed while a password change is due; `applies` false and no `remainingSeconds` for an exempt account and for a mobile session, which are never ended for being idle; otherwise `remainingSeconds` is the limit plus 60 right after a signal; no audit entry; a repeat is harmless
- [x] `PATCH /organization` with `webIdleSignOutMinutes`: an Owner sets 5 to 1440; 4, 1441, a fraction or a string is 400; a non-owner with `organization.manage` sending the field (same value too) gets 403 `owner_required` and nothing changes; without `organization.manage` 403 `forbidden`; a stale version 409; the old and new value are audited; a new organization has 30
- [x] Lowering the limit, or removing the exemption, ends a session idle longer than the new rule at its next request and leaves an active one; raising the limit, or giving the exemption (by assignments or by editing a set), does not revive a session that was already idle-expired
- [x] The Owner set holds every key except the owner-only ones: in the guard, `/auth/me`, the Owner set's `permissions` and `callerAccess`; an Owner without another set with the key is signed out for idleness
- [x] Owner only: creating, editing, renaming and deleting a set with the key, and giving or removing it, succeed for an Owner who does not hold the key and are 403 `cannot_grant_permission` for a non-owner, also one who holds it; a branch assignment of such a set is 400
- [x] A non-owner gets 403 `owner_required` for rename, reset, disable, enable, revoke-sessions and replace-assignments on another exempt account, and for removing keys from a set an exempt account holds; `callerAccess` says the same; own rename and own sessions still work
- [x] `GET /permissions` marks the key `ownerOnly` with `callerMayGrant` true only for an Owner; `Organization.callerAccess.changeWebIdleSignOut` is true only for an Owner; the demo presets do not contain the key
- [x] Migration 0011: an existing session gets its last refresh as last activity (revoked ones too, without breaking their guard triggers), an existing organization gets 30; `db:check` passes
- [x] Access-matrix and API acceptance tests cover the two new operations

Web app (web-builder, test-engineer, E2E):

- [x] Real keyboard or pointer input sends the signal at most once in 60 seconds; a timer, a background check, focus, visibility change or a socket message sends none; a failed signal is retried on later input, at most every 5 seconds
- [x] A person who keeps using the app is not signed out and sees no warning, also with input only just before a minute ends
- [x] With 60 seconds left the app asks the server first, then shows "Still there?"; a click or key keeps the session; activity in another tab means no warning
- [x] At zero every tab shows the sign-in screen with a message that says why, and a reload does not restore the session; this also happens when the server cannot be reached, and at once after the computer wakes past the limit
- [x] The web login and refresh cookies have no `Max-Age` or `Expires`; a reload and a second tab stay signed in; after the browser is closed (without session restore) it asks to sign in (backend-builder sets the cookie)
- [x] An exempt account gets no warning and is not signed out, and still sends the signal
- [x] An Owner edits the limit in the organization screen; others see it read-only and the form does not send it; the set editor offers the key only when `callerMayGrant`, and explains that only an Owner gives it
- [x] Every new text is translated (English and Filipino); the mobile app is unchanged

Follow-ups (2026-12-27):

- Club PCs turn off "reopen last session" and background running in the browser
- Closing a real browser and putting a PC to sleep have not been tried; both were only simulated (try at the phase demo)
- A native speaker checks the new Filipino idle sign-out and exemption text
- Load-test the extra database lookups the idle rule adds to every request
- If the server is unreachable at sign-out the browser keeps its cookie; after a clock jump a reload could restore the session
- `last_activity_at` has no database rule against moving backwards (only the application protects it)
- The live-connection test "several hangs in a row never disconnect the healthy session" failed once under load; watch it in CI
- The exempt-set checkbox is shown locked, with the reason, to a caller who may not give it (the criterion says "offers")
- One builder test on giving the exemption checks only for a 401, which would pass even if the session were revived (the acceptance tests cover it properly)

<!-- TASKS:END -->

## Risks in this phase

- P1-14 to P1-16 are a chain that most later work depends on; a delay there delays everything.
- If P1-17 or P1-25 grows beyond about 400 lines, split it (create/edit and session/assignment parts).
