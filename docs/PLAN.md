# Phase plan

> Maintained by lead-architect. Each task: ID, title, owner, acceptance criteria,
> business rules touched, high-risk (yes/no), dependencies, status.

## Current phase: 2 — Hosts and sessions

### Phase 0 — Architecture review (done)

- [x] P0-01 Produce the 12 deliverables from PRODUCT_SPEC.md section 7 (owner: lead-architect)
- [x] P0-02 Human reviews and approves the architecture and Phase 1 task list

Approved by the human on 2026-12-20, including the defaults for Q1 to Q5. Start at [architecture/README.md](architecture/README.md).
Questions still open for later phases: [architecture/08-questions-and-risks.md](architecture/08-questions-and-risks.md).

---

## Phase 1 - Foundation

> **Approved by the human on 2026-12-20**, with the defaults for Q1 to Q5 and the install list in
> `architecture/01-tech-stack.md` section 9. Order, parallel waves and the demo goal are in
> `architecture/07-phase-1-tasks.md`, which holds the same task list.
> Changed by the human the same day: PCs are identified by MAC address; P2-34 (TPM spike) is removed.
> Also: the client finds the server itself and new PCs are added automatically, without approval.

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
- [ ] A native speaker has checked the Filipino text, above all the permission descriptions for money, personal data and remote access (deferred to before real use, human, 2026-12-27: not needed for the phase demo; see [PRE-LAUNCH](PRE-LAUNCH.md) and the sheet [filipino-review](filipino-review.md))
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

---

## Phase 2 - Hosts and sessions

> **Approved by the human on 2026-12-28.** Demo goal, waves, human tasks and design
> decisions are in `architecture/13-phase-2-tasks.md`, which holds the same task list.




#### P2-01 Contract: places, PCs, discovery and PC settings
Owner: lead-architect | Rules: 10 | High-risk: yes | Size: L | Depends on: H1 | Status: done
- [x] Schemas and permissions for host groups, stations, layouts, server proof, PC hello (adds the PC if new), device token, `me`, block, remove, allow again, replace, setup codes and branch PC settings
- [x] The discovery question and answer and the setup code (server name and key) have one written form
- [x] A PC sends one MAC address, in one written form, at hello and when asking for a token
- [x] Device is a separate audience: an operator token is refused on device routes and the other way round, by declaration
- [x] No response holds a password, the staff unlock code or a stored setup key
- [x] Every new problem code is listed; 06 and 02 section 5 match (automatic adding replaces register and approve, a per-device key and enrollment codes)

#### P2-02 Contract: members, sessions, PC protocol and live map
Owner: lead-architect | Rules: 1, 10, 11 | High-risk: yes | Size: L | Depends on: P2-01 | Status: done
- [x] Member endpoints, `/client/login`, `/client/guest`, `/client/change-password`, `/client/logout`, `/client/me`, `/client/staff-unlock`, staff sign-in and sign-out, station commands, maintenance and live map have schemas and permissions
- [x] `/ws/v1/host` messages (authenticate, config, seat state, command, heartbeat with boot id and client version, command result, warning log) and `station.updated` / `session.updated` exist in TypeScript and C#
- [x] Session status, end reasons and command types are enums
- [x] Command and staff session POSTs require `Idempotency-Key`; concurrent edits use `version`
- [x] The rule for an older PC image is written down: additive changes only within `v1`, and a "client too old" answer

#### P2-03 Explain the sign-in refusal from PowerShell
Owner: backend-builder | Rules: 10 | High-risk: yes | Size: S | Depends on: none | Status: done
- [x] Tried from Windows PowerShell 5.1 with the body as a string and as UTF-8 bytes, with ASCII and non-ASCII passwords, against a password set in the browser; the cause is written down, or what was tried and that it did not reproduce
- [x] A test shows that a non-browser client sending UTF-8 JSON signs in with a non-ASCII password
- [x] A body that is not valid UTF-8 has a defined, tested answer, or the reason for leaving it is written down
- [x] The demo script stops after a failed sign-in instead of printing four 401 answers
- [x] No password or token is logged while investigating
- Note (2026-12-31): Reproduced against a real server with passwords set in the browser. PowerShell 5.1 sends a text body as Latin-1: an ASCII password signs in, one with `ñ` answers 400 (not valid UTF-8), one whose only non-ASCII character is `₱` answers 401 `invalid_credentials` (it arrives as `?`). UTF-8 bytes sign in in all three cases.

#### P2-04 Migration: places and PCs
Owner: backend-builder | Rules: 10 | High-risk: yes | Size: M | Depends on: P2-01 | Status: done
- [x] `host_groups`, `stations`, `hosts`, `devices` (MAC address; active, blocked or removed), branch setup keys, `layouts`, `layout_items` and branch PC settings including the default group for new PCs, with branch foreign keys that stop a row pointing into another branch
- [x] One device per MAC address and at most one active device per station; setup keys are stored only as hashes, at most two live per branch
- [x] `audit_log.device_id` gets its foreign key to `devices`, and the audit log can record a device or a member as the source of an action
- [x] `db:check` passes; the application role has no more rights than it needs; 03 section 4 matches

#### P2-05 Migration: members and sessions
Owner: backend-builder | Rules: 10, 11 | High-risk: yes | Size: M | Depends on: P2-02, P2-04 | Status: done
- [x] A minimal `customers` table (kind member or guest, username unique ignoring case, password hash, status, must change password, consent time, home branch, `version`)
- [x] `sessions`, `session_events` (append-only, like the audit log) and `host_commands`
- [x] Partial unique indexes: one non-ended session per customer and per station
- [x] A session stores the boot id of its PC, so that a reboot can be told from a lost connection
- [x] Member sign-in attempts cannot lock an operator of the same name, and the other way round
- [x] `db:check` passes; 03 matches, including what Phase 3 adds

#### P2-06 Adding PCs automatically, and setup codes
Owner: backend-builder | Rules: 10, 11 | High-risk: yes | Size: L | Depends on: P2-04 | Status: done
- [x] The server answers a proof question so that a client can check it knows the setup key before the client sends the key
- [x] A hello without a live setup key is refused; hellos are rate limited, and 200 PCs booting at once are not refused
- [x] A new MAC gets a station in the branch of the key, in the default group, in one transaction; repeated or simultaneous hellos add it once
- [x] Its name is the computer name, or `PC-nn`; its number is the one ending the computer name if free, otherwise the next free one; 200 new PCs get 200 different numbers
- [x] A blocked or removed MAC is refused and nothing is created
- [x] An all-zero, broadcast or multicast address is refused
- [x] Setup codes can be created (shown once) and revoked, need `devices.manage`, and adding a PC is audited
- [x] A MAC address active in another branch is refused (`device_other_branch`): the PC is not moved and its identity is not returned
- [x] At most 250 new PCs per branch in 10 minutes (configuration); 200 new PCs booting together are all added
- [x] A branch holds at most 500 active PCs (configuration, default 500; human, 2026-12-29): one more answers 409 `device_limit` and creates nothing, also when hellos arrive together. Known PCs with a seat are not affected; blocked and removed PCs do not count
- [x] `redact.ts` covers `setupKey`, `setupCode`, `staffCode`, `recoveryCode` and any string holding a `CLUB1:` setup code, with tests
- Note (P2-05 review): `GET /audit-log` must return `deviceId`: it is stored, and the list leaves it out today.

#### P2-07 Host groups, stations and layouts API
Owner: backend-builder | Rules: 10, 11 | High-risk: no | Size: M | Depends on: P2-04 | Status: done
- [x] Host groups can be created, changed and listed; stations renamed, renumbered, regrouped and listed, with `version`; station number unique per branch
- [x] A station with history is retired, not deleted; a group in use cannot be deleted
- [x] Layouts save positions for stations of the same branch only; a station may be on several layouts
- [x] Permission-denied and other-branch cases are tested; changes are audited
- [x] `lockMode` `lock_off` and setting `trialReleaseMinutes` also need `devices.manage`
- Note (P2-05 review): Retiring a seat clears its host group and removes its layout items.
- Note (P2-05 review): The API refuses leading, trailing and double spaces in names; the database alone would answer 500.

#### P2-08 Branch PC settings and staff unlock code
Owner: backend-builder | Rules: 10 | High-risk: yes | Size: M | Depends on: P2-04, P2-35 | Status: done
- [x] Guest sign-in on or off, offline timeout (60 to 600 s, default 180), and the staff unlock code per branch
- [x] The code is write-only, at least 8 characters, stored only as a salted slow hash, never sent to a PC and never in logs or the audit
- [x] The server checks a code typed at a known PC, rate limited per PC and audited
- [x] Changing needs `devices.manage`; PCs get the new settings when connected, or at their next boot
- [x] Staff code tries are limited per PC and per branch, as in the contract
- [x] `redact.ts` covers `staffCode` (and the fields of P2-06), with a test that the code never reaches a log

#### P2-09 Members API
Owner: backend-builder | Rules: 10, 11 | High-risk: yes | Size: M | Depends on: P2-05 | Status: done
- [x] Create with a temporary password and recorded consent, list and search, change name, reset password, disable and enable
- [x] Passwords use the same Argon2id code and common-password check as operators; minimum length 8 (Q35)
- [x] No response or log holds a password or hash; every change is audited
- [x] Disabling a member ends their session
- [x] A password reset by staff signs the member out (human, 2026-12-29): their active or pending session, at any branch, ends once with the reason `password_reset`, in the same transaction, audited; a repeat with the same `Idempotency-Key` ends nothing more
- [x] Enabling a member who is not disabled answers 409 `member_not_disabled`, not `conflict`
- [x] `customers.view` and `customers.manage` are enforced, with denied cases tested
- [x] The permission held in any branch reaches every member (ADR 0027); the access matrix is changed deliberately for the member operations only (no "other branch is 404 or left out"), with a test that staff of another branch are allowed
- [x] Member changes are audited with the operator, the home branch and `actorBranchIds`
- [x] The contract and the guard express "any branch" for the member operations only, with a test that no other operation uses it
- Note (P2-05 review): The API refuses leading, trailing and double spaces in names; the database alone would answer 500.

#### P2-10 PC connection, heartbeat and limits
Owner: backend-builder | Rules: 1, 10, 11 | High-risk: yes | Size: M | Depends on: P2-35 | Status: in progress
- [x] `/ws/v1/host` accepts only a valid device token; a revoked PC loses its connection within 5 s
- [x] A heartbeat every 10 s updates `last_seen_at`, name, IP and client version; only the server clock is stored
- [x] PC connections have their own limits, so 200 PCs reconnecting at once cannot shut managers out; revocation is checked with one query per round, not one per PC
- [ ] Warnings from a PC go to the server log with size and rate limits and no secrets
- [x] Messages from a PC cannot change anything except what it reports about itself
- [x] Sockets are limited per source address as well as in total; revoking a setup key closes the sockets that use it at once
- [x] The client address comes from the trusted proxy only, and 200 PCs reconnecting from one address are all back well within 180 s
- [x] Rate limiting of the device routes is settled before more device routes are added
- Note (P2-05 review): A heartbeat does not bump `devices.version`.
- Note (2026-12-30): Criterion 4 stays open: the limits are tested, but the redaction of PC warnings misses short secrets (docs/KNOWN-PROBLEMS.md).

#### P2-38 One live connection per PC, and boot ids
Owner: backend-builder | Rules: 1, 10, 11 | High-risk: yes | Size: M | Depends on: P2-10 | Status: done
- [x] A second connection for one identity is refused while the first still answers, replaces it otherwise, and the seat is flagged "duplicate"
- [x] The socket and heartbeat boot id must equal the token's; the first authenticate with a new boot id ends the old session (`pc_rebooted`), audited
- [x] Socket authenticate locks the `devices` row, the same row every session start locks, and compares the boot id with `sessions.boot_id` under that lock. If they differ, the old session ends in that same transaction, before any seat state is sent
- [x] Seat state never includes a session with another boot id than the socket's
- [x] A socket counts as live only while a ping answer or heartbeat came within the last 30 s, so a half-open one cannot keep a restarted PC out for longer
- [x] A refused or replaced socket never changes the session or `last_seen_at`, also with messages already on their way
- [x] Tests: a new boot id while the session is active and while it is pending; a crash between authenticate and seat state; a late heartbeat and close of a replaced socket; a half-open socket past 30 s
- [x] `LiveHosts` connected, heard and disconnected require a unique socket id (not optional), so a late call of an old socket never touches the entry of a newer one
- [x] `connected()` is never called for an older socket after a newer one of the same PC; tested with two sockets that authenticate at the same moment
- Note (2026-12-31): Criterion 4 was closed by P2-39.

#### P2-39 Seat state and settings sent to the PC
Owner: backend-builder | Rules: 1, 10, 11 | High-risk: yes | Size: M | Depends on: P2-38 | Status: done
- [x] On connect and on every change the PC receives the whole seat state, the seat's lock switch and branch settings
- [x] When staff end a session by disabling the member or resetting the password (P2-09), a connected PC gets the new seat state within 1 s of the commit, and so locks
- [x] Blocking, removing or replacing a PC (both PCs of a replace) and revoking its setup key close its sockets; `duplicate_device` is decided from real sockets
- [x] `host.config` (the PC settings) is sent after authentication and on every change; this is also the open part of P2-08
- [x] A change of `lockMode` or of a trial release is pushed to the connected PC

#### P2-11 Member and guest sign-in from a PC
Owner: backend-builder | Rules: 1, 10, 11 | High-risk: yes | Size: L | Depends on: P2-03, P2-05, P2-08, P2-39, P2-35 | Status: done
- [x] Wrong name, wrong password and disabled member give the same answer and similar timing; limits apply per name and PC
- [x] A temporary password allows only choosing a new one
- [x] One session per member and per station, also under 20 simultaneous attempts; a member already active elsewhere is refused, and a pending session of theirs is ended and replaced
- [x] Guest sign-in creates a guest customer and is refused, at the API, when the branch turned it off
- [x] Refused when the station is in maintenance or retired
- [x] Sign-out ends the session once; a repeat succeeds without a second event
- [x] Password tries, change-password included, are limited per name and PC, per name and per source IP, apart from operator sign-ins
- [x] `/client` routes are served only while the PC's socket is live with the token's boot id (`duplicate_device`, `station_offline`), and flag the seat
- [x] The per-address password delay uses the client address from the trusted proxy, so one club is not delayed as a whole
- [x] Every session start locks the customer row `FOR SHARE` and checks again that the member is active before it inserts the session; tested against a disable and a password reset at the same moment
- [x] Login and change-password also check, under that lock, that the password hash is still the one they verified; if not, the answer is `invalid_credentials` and no session starts
- [x] Change-password locks the customer row `FOR UPDATE` from that check to the write, so it never overwrites a reset by staff
- [x] Every session start locks the `devices` row first, then the customer row; under the device lock it checks that the PC's socket is live with the token's boot id and stores that id in `sessions.boot_id`
- [x] `/client/me` never includes a session with another boot id than the token's
- [x] Tests: a sign-in racing with an authenticate of a new boot id, in both orders, leaves no open session with the old id; `/client/me` with an old token shows no session
- [x] Every session start, and any later move of a session to another station, locks the station row `FOR SHARE` after the `devices` row and before the customer row and any session row. Then, in a new statement (`READ COMMITTED`) and before the insert, it checks again that the station is not retired, still has the same PC, and that the PC is active
- [x] Test: a session start running at the same moment as a block, a remove and a replace, in both orders, leaves no open session on a blocked, removed or retired seat
- [x] Retiring a station with an open session is refused; tested against a session start at the same moment, in both orders
- Note (P2-05 review): End a session with `ended_at = greatest(now(), started_at)`, so that a clock step cannot refuse it.
- Note (P2-38 review and audit): The device row lock alone is not enough. Under it, check `isLive(deviceId, bootId)` and store that boot id; a session with another one is ended at the next token renewal on the same socket. Test that a new session survives a renewal.

#### P2-12 Lost connections, resume, reboot and server restart
Owner: backend-builder | Rules: 1, 11 | High-risk: yes | Size: M | Depends on: P2-39, P2-11 | Status: done
- [x] No heartbeat for 30 s makes the session pending; a return in time with the same boot id (the client service kept running) resumes it
- [x] A PC that connects with a new boot id ends the old session (`pc_rebooted`), also one that is not pending yet; nothing is resumed after a reboot or after a crash or restart of the client service
- [x] It ends after the offline timeout, counted from the later of the last heartbeat and the time the API became available again; nothing ends while the API is down
- [x] A PC returning after more than 15 minutes does not resume (Q36)
- [x] A PC that reports it signed out, or that the recovery code was used, is audited; such a report can only end a session
- [x] Running the job twice, or killing it, never ends a session twice or loses an event
- [x] Tests move a test clock; none of them sleeps for minutes
- [x] A recovery report without a session id ends nothing
- [x] A pending session ended by a disable or a password reset is never resumed: the PC that returns gets the seat state without a session
- [x] Pending returns to active only when the boot ids are equal, by a conditional update that also checks that the session is still pending; if it changes no row, nothing is resumed
- [x] Tests: a resume racing with the timeout job, a disable and a staff sign-out ends with one outcome and one event; an offline sign-out followed by a service restart is not resumed; a replaced or refused socket resumes nothing
- Note (P2-05 review): End a session with `ended_at = greatest(now(), started_at)`, so that a clock step cannot refuse it.
- Note (P2-39 audit): Admission reads the seat row before it ends sessions. When it also ends same-boot sessions (over 15 minutes away), read the seat again after ending, or the ended session is sent and the PC unlocks until the next round. A pending session is sent as signed in, so end the ones that must not resume before anything is sent.

#### P2-13 Staff seat actions and PC commands
Owner: backend-builder | Rules: 1, 10, 11 | High-risk: yes | Size: L | Depends on: P2-39, P2-11 | Status: done
- [x] Staff can sign a member or guest in to an idle, connected PC and sign out any session, also a pending one (`sessions.manage`)
- [x] Lock and unlock change the seat state, so they survive a reconnect; unlock never opens a PC without a session
- [x] Message, restart and shut down expire after 30 s and are never delivered later; restart and shut down end the session first
- [x] Maintenance is refused while someone is signed in
- [x] Every session start locks the customer row `FOR SHARE` and checks again that the member is active before it inserts the session; tested against a disable and a password reset at the same moment
- [x] A double submit acts once; every action is audited with who and which PC; `hosts.control` is enforced per branch
- [x] A staff sign-in locks the `devices` row first, then the customer row; under the device lock it checks that the PC's socket is live and stores that socket's boot id in `sessions.boot_id`
- [x] Test: a staff sign-in racing with an authenticate of a new boot id, in both orders, leaves no open session with the old id
- [x] A staff sign-in, and any move of a session to another station by staff, locks the station row `FOR SHARE` after the `devices` row and before the customer row and any session row. Then, in a new statement (`READ COMMITTED`) and before the insert, it checks again that the station is not retired, still has the same PC, and that the PC is active
- [x] Test: a staff sign-in running at the same moment as a block, a remove and a replace, in both orders, leaves no open session on a blocked, removed or retired seat
- [x] Retiring a station with an open session is refused, also when it was started by staff; tested against a staff sign-in at the same moment
- Note (P2-05 review): End a session with `ended_at = greatest(now(), started_at)`, so that a clock step cannot refuse it.
- Note (P2-05 review): A message with a control or bidirectional character (also U+061C, U+200E, U+200F, which the contract pattern allows) is `invalid_value`; the database refuses it.
- Note (P2-11): A staff sign-in takes its locks through `db/play-session-start.ts` (`lockSeat`, `lockCustomer`), in the same order as a sign-in from a PC. `lockSeat` expects a PC and its setup key, so it needs adapting for staff.
- Note (P2-12): The job measures a PC's silence from `devices.last_seen_at`. A staff sign-in must write it in the transaction that starts the session, as a sign-in from a PC does, so that silence never predates the session.

#### P2-14 Live map API and events
Owner: backend-builder | Rules: 1, 10 | High-risk: no | Size: M | Depends on: P2-07, P2-39, P2-11 | Status: done
- [x] One call returns every station of the branch with status, user, start time and server time, with no query per station
- [x] Status (offline, idle, in use, locked, connection lost, maintenance) is calculated, not stored twice
- [x] Topic `branch:{id}:map` needs `hosts.view` and sends changes within 1 s of the commit
- [x] A station going offline produces an event although the PC sends nothing
- [x] The map says when a seat has the lock off or a trial release
- [x] A session ended by a disable or a password reset (P2-09) sends its map events like any other end, to the branch of the seat, which may not be the member's home branch
- [x] `station.updated` is published when a station is renamed, moved to another group or retired (`removed: true`), and when its `lockMode` or trial release changes

#### P2-15 LAN helper: Wake-on-LAN
Owner: backend-builder, with lead-architect for `infra` | Rules: 10 | High-risk: yes | Size: M | Depends on: P2-13, P2-37 | Status: done
- [x] The LAN helper sends magic packets only when the server asks over a local socket, never because of a network message
- [x] It sends only magic packets for a MAC address it is given by the server, to the broadcast address of each local network (not Docker's own)
- [x] The wake command needs `hosts.control`, uses the MAC of that station and is audited; the answer says "sent", not "woken"
- [x] If the helper is missing, the command fails with a clear code
- [x] A helper that is missing, hangs, answers nonsense or has no network gives 409 `wake_unavailable` within about 1 s; nothing is recorded, and the same key works once the helper is back
- [x] The same key sends once, and never inside the database transaction; a failure after the commit marks the command `failed`
- [x] A helper that was killed works again after its restart, without restarting the API; a socket it cannot open does not stop discovery
- [x] Production shares the socket in a volume that only `lan-helper` (writable) and `server-api` (read-only) mount; both stay non-root, read-only and without capabilities
- Note (design, 2027-01-01): ADR 0025, "Wake-on-LAN in detail", settles the socket, the packet and the command. No contract or database change. Three tests change on purpose, two of them of P2-37: `production-stack.test.ts` (the helper now has exactly one volume and one more setting) and `isolation.test.ts` (`node:fs`, `node:net`, `node:os` and the new files), and `access-gate.test.ts` (the local socket's `createServer`, not HTTP: exactly that one line of `lan-helper/wake-server.ts`, which may only use `node:net`, listen once on a path and be imported by `lan-helper/run.ts` alone; approved by the human). Keep them exact lists.

#### P2-16 Finding the server, PC identity and connection (Windows)
Owner: windows-builder | Rules: 1 | High-risk: yes | Size: L | Depends on: P2-02 | Status: in progress
- [ ] `packages/windows-shared` asks the network for the server, then tries the name in the setup code, then the fixed address if set, with nothing typed on the PC
- [x] Every answer is tried; a server is used only if its certificate is valid for the name in the setup code and it proves it knows the setup key. The key, and any password, are sent only after both
- [x] There is no switch to accept a bad certificate; fake and second servers are covered by tests
- [x] It sends hello and asks for tokens with the MAC address of the adapter carrying the connection; on a PC with several adapters only that one, chosen again at every connection, with tests
- [x] Nothing is needed from a previous boot; tokens stay in memory only; no token or key reaches a log
- [x] Searching and reconnecting use random back-off
- [x] Sends its warnings and errors to the server, from a small buffer in memory
- [x] No redirect is followed; certificate and server proof are checked again on every new connection; the setup key, tokens and passwords go only to the endpoint that passed
- [x] After a fast reboot, `duplicate_device` is retried with back-off and recovers without staff action
- [x] Every start of the client service makes a new random boot id, kept in memory only; all connections and tokens of that run use the same one (ADR 0024, human 2026-12-29)

#### P2-17 Client state machine
Owner: windows-builder | Rules: 1, 11 | High-risk: yes | Size: M | Depends on: P2-02 | Status: done
- [x] Pure logic in `ClientShell.Core`: searching for server, refused (blocked or removed), locked, signed in, staff-locked, offline grace, maintenance, staff mode, lock off
- [x] Start-up follows the image's lock default until the server answers, then the seat's switch (ADR 0026)
- [x] With no server contact for the offline timeout it locks, measured with a monotonic clock; changing the PC's clock changes nothing
- [x] A sign-out while offline locks at once and is reported after reconnecting
- Note (human, 2026-12-29): A sign-out not yet reported is lost if the service crashes or restarts. The new boot id of the next start then ends that session (ADR 0024; code in P2-16, server in P2-38 and P2-12).

#### P2-18 Service starts and watches the window; secured pipe
Owner: windows-builder | Rules: 10 | High-risk: yes | Size: L | Depends on: P2-02 | Status: in progress
- [ ] The service starts the window in the configured guest account's session only, and starts it again within 5 s if it ends
- [x] Per-launch nonce, caller process check and a fixed command list (ADR 0008), with refusal tests
- [x] The service keeps running and retries when the pipe name is taken; refusal warnings are rate limited
- [x] Development still works without LocalSystem, only in Debug builds

#### P2-19 Lock screen and sign-in screens
Owner: windows-builder | Rules: 1, 10 | High-risk: yes | Size: L | Depends on: P2-16, P2-17, P2-18 | Status: in progress
- [ ] Full screen on every monitor, on top, without changing the shell, registry policy or keyboard
- [x] "Searching for the server" and "this PC is blocked or removed, ask staff" are shown as such, the latter with the MAC address
- [x] Member sign-in, forced password change, guest button (hidden when turned off), end session, staff message
- [x] After sign-in the window shows the name and time used from server times
- [x] After a crash or restart of the client service no window, also not one left open, shows the old session; the user signs in again (ADR 0024)
- [x] The window never stores a password; all text is in English and Filipino
- [x] When the lock is off for this PC the screens run in an ordinary window
- [x] The window drops everything it knows about the session as soon as the pipe is lost, and shows no user until the service sends a new state; tested by ending the service while someone is signed in

#### P2-20 Ways out of the lock
Owner: windows-builder | Rules: 10 | High-risk: yes | Size: M | Depends on: P2-08, P2-19 | Status: in progress
- [x] The staff code, checked by the server, unlocks; 5 wrong tries then a wait
- [x] The recovery code works with no server at all, also right after boot; only its salted slow hash is in the image
- [x] A seat can be set to lock off, lock on, or follow the image; a trial release frees the PC after N minutes and says so on screen
- [ ] Stopping the service on purpose closes the window; a crash of the service or window does not unlock
- [x] An administrator account is never locked, so maintenance mode of the image is not blocked
- [x] Each way out is a numbered step in the trial checklist; Safe Mode is not counted as one
- [x] A clean stop of the service also ends windows left over from an earlier run, even if no new window was ever heard
- [x] With the lock default off, leftover windows are not ended until the server's config has arrived or the lock is known to be on
- [x] A second copy of the service, which cannot get the pipe, stops starting windows
- [x] A window that hangs before its first request is replaced
- Note (2026-12-30): Criterion 4 is covered by tests of the logic only; it needs a real service stop and crash on the spare PC.

#### P2-21 Commands on the PC
Owner: windows-builder | Rules: 1 | High-risk: yes | Size: S | Depends on: P2-13, P2-19 | Status: done
- [x] Message, restart and shut down come only over the server connection, never from the window
- [x] An expired or repeated command id is ignored; the result is reported
- [x] Restart and shutdown use fixed Windows calls; no text from the server is run
- [x] In development they only log
- [x] A staff message on an idle PC expires and leaves the screen by itself
- [x] A staff message comes to the front over a full-screen program

Accepted limits (2027-01-02): a message cannot cover an exclusive full-screen game; a command held up in the
network or by a sleeping PC can still run late; there is no warning before a restart. Not yet run on a real PC.

#### P2-22 Put the client into the diskless image, update and remove it
Owner: windows-builder | Rules: none | High-risk: yes | Size: L | Depends on: P2-18, P2-20 | Status: not started
- [ ] One administrator script, run in maintenance mode, installs into Program Files with read-only rights for the guest, registers the service with automatic recovery and writes the setup code, guest account, lock default and, only if given, a fixed server address
- [ ] The settings file that holds the setup code is readable by SYSTEM and Administrators only; the code is never put in a machine environment variable or on a command line
- [ ] It lets the answer to the discovery question through the Windows firewall, and nothing else
- [ ] It creates nothing that identifies one PC (no key, id or name), so every PC booting the image is told apart by its MAC address
- [ ] It generates the recovery code, shows it once and stores only its hash; the lock stays off unless asked for
- [ ] Running it again updates the client and keeps the settings; one script removes everything it added
- [ ] It warns clearly when the guest account is an administrator, and refuses Entra ID accounts
- [ ] Uses no feature of a particular diskless product; the steps are written in product-neutral words
- [ ] Windows fast startup is off in the image: the script makes sure of it, checks it again on every run and says clearly when it is still on (ADR 0024); tested with it on

#### P2-23 Web: hosts, groups and PC settings
Owner: web-builder | Rules: 10 | High-risk: no | Size: M | Depends on: P2-07, P2-08 | Status: done
- [x] Manage host groups and stations, including each seat's lock switch and trial release, and choose the group for new PCs
- [x] Set guest sign-in, offline timeout and staff unlock code
- [x] Actions the operator may not do are hidden; texts in English and Filipino

#### P2-24 Web: members
Owner: web-builder | Rules: 10 | High-risk: yes | Size: M | Depends on: P2-09 | Status: in progress
- [x] List and search, create with the consent tick, reset password, disable and enable
- [ ] Temporary password fields do not replace the operator's saved browser login
- [x] Actions the operator may not do are hidden; texts in English and Filipino

#### P2-25 Web: live map
Owner: web-builder | Rules: 1, 10 | High-risk: no | Size: L | Depends on: P2-14 | Status: done
- [x] Shows a layout, or a numbered grid without one, with status by colour **and** text or icon, user and time used
- [x] Updates over the live connection; reloads the map after reconnecting; shows when it is out of date
- [x] A revoked operator session signs out at once
- [x] The live connection does not count as user activity for idle sign-out
- [x] Smooth with 200 stations; usable on a 360 px wide screen

#### P2-26 Web: seat actions
Owner: web-builder | Rules: 10, 11 | High-risk: no | Size: M | Depends on: P2-13, P2-15, P2-24, P2-25 | Status: done
- [x] Sign in member or guest, sign out, lock, unlock, message, restart, shut down, wake, maintenance from a seat
- [x] Sign out, restart, shut down and maintenance ask to confirm; a button cannot be double submitted
- [x] Refusals (offline, in use, expired) are explained in the operator's language
- [x] Only permitted actions are shown
- Note (contract, 2027-01-01): `CommandStatus` gained `expired` (ADR 0027). backend-builder makes the server answer it first. It comes as a 200, so the web checks `status`, not only errors, and uses a new key to try again.

#### P2-27 Web: layout editor
Owner: web-builder | Rules: 10 | High-risk: no | Size: L | Depends on: P2-07, P2-25 | Status: not started
- [ ] Create layouts and drag stations on a grid, with keyboard movement as well
- [ ] Unsaved changes are warned about; a concurrent save is reported, not overwritten

#### P2-28 Real certificate on the club network
Owner: lead-architect | Rules: none | High-risk: yes | Size: M | Depends on: H2, H3 | Status: blocked (domain, DNS provider and module download)
- [ ] An ADR records the provider, the module and how the API token is stored and limited
- [ ] Caddy gets and renews a public certificate by DNS challenge; nothing is opened to the internet
- [ ] The token is only in the server's admin env file and never in an image or log
- [ ] The install guide covers local DNS, what happens without internet and at renewal; the local authority stays possible (its root would go into the PC image)
- [ ] If Q37 is approved, the sign-in routes (operators, members, device) are rate limited at the proxy, with a test

#### P2-29 Cookie protection for a real domain
Owner: backend-builder, after a contract change by lead-architect | Rules: 10 | High-risk: yes | Size: S | Depends on: H2 | Status: not started
- [ ] A cookie planted by a sibling subdomain cannot stop sign-in renewal (`__Host-` prefix or an equally tested answer)
- [ ] The wider cookie path this needs is weighed and recorded in an ADR
- [ ] Existing sessions are signed out once at most; development and the current tests still work

#### P2-30 PC simulator
Owner: test-engineer | Rules: 1 | High-risk: no | Size: M | Depends on: P2-39, P2-11 | Status: not started
- [ ] `tools/simulator` adds N fake PCs with different MAC addresses, heartbeats, signs in and out, reboots and answers commands
- [ ] 200 new PCs booting at once, then 10 minutes, then an API restart: no refused manager and map updates under 1 s; numbers are recorded
- [ ] CI runs the Windows shared connection against the real server
- Note (P2-39 review): Measure the 500 ms check round, which now reads seat state and settings, with 500 PCs. Past 4.8 s every socket is closed. Also measure the 1 s limit for a changed seat.

#### P2-31 API and connection acceptance tests
Owner: test-engineer | Rules: 1, 10, 11 | High-risk: no | Size: L | Depends on: P2-12, P2-13, P2-14, P2-15 | Status: not started
- [ ] Written from this plan and the contract, not from the builders' code
- [ ] Every Phase 2 endpoint has allowed, denied and other-branch cases; every audience is refused on the others' routes
- [ ] Refusals are covered: wrong or revoked setup key, blocked or removed MAC coming back, a second PC using a known MAC while the first is connected
- [ ] Named tests exist for rules 1, 10 and 11, for example `rule-11 a server restart keeps an active session`
- [ ] Races are covered: two sign-ins for one member, two for one PC, revoke during sign-in
- [ ] `planned-operations.ts` is empty: every operation of the contract is served and tested
- [ ] The boot id is covered end to end: a restarted client service with an active, a pending and an offline signed-out session never gets the old session back

#### P2-32 Web end-to-end tests
Owner: test-engineer | Rules: 10 | High-risk: no | Size: M | Depends on: P2-23, P2-24, P2-26, P2-27, P2-30, P2-36 | Status: not started
- [ ] A new simulated PC appears by itself; rename it, add a member, sign in from the simulator, see the map change, run each seat action; remove it and see it stay away
- [ ] A cashier without `devices.manage` cannot block or remove

#### P2-33 Documentation, PC trial checklist and phase demo
Owner: lead-architect | Rules: none | High-risk: no | Depends on: P2-15, P2-21, P2-22, P2-26, P2-31, P2-32 | Size: M | Status: not started
- [ ] Trial checklist for the spare PC: each way out first with the trial release on; reboot twice; two PCs from one image; discovery, and the fallback with the helper stopped; a removed PC stays away; update the image; wake from off into network boot; pipe checks with a second account and a second computer
- [ ] Demo script for the goal in 13; install guide covers the image, the setup code, the recovery code, other network segments and the LAN helper
- [ ] Architecture documents, KNOWN-PROBLEMS, PRE-LAUNCH and the wiki match what was built
- [ ] The human has run the checklist and approved the demo
- [ ] `planned-operations.ts` is empty before the phase demo
- [ ] The trial checklist also has: end the client service while signed in, and again after an offline sign-out; shut down and switch on while signed in. Nobody is signed in afterwards

#### P2-35 PC tokens, block, remove and replace
Owner: backend-builder | Rules: 10, 11 | High-risk: yes | Size: M | Depends on: P2-06 | Status: done
- [x] A token is issued only for a live setup key and the MAC address of an active device; it lasts 10 minutes at most and is kept nowhere by the server
- [x] Every device request checks the device row, so a blocked or removed PC is refused on its next request
- [x] Block keeps the seat on the map, marked; remove takes it off the map; both end the session and survive reboots
- [x] Allow again unblocks a blocked PC; a removed one is added afresh at its next start, in the branch of its key
- [x] Replace moves a newly added PC's address onto an existing station, removes the old address and retires the extra station
- [x] All need `devices.manage` in the station's branch and are audited
- [x] A token needs a setup key of the device's branch (else `device_unknown`), and is bound to the key and the boot id; a revoked key stops it at once
- [x] While a socket is live with another boot id, token requests answer `duplicate_device` and the seat is flagged
- [x] A route mark for the device audience; the access matrix shows that a device token is refused on operator routes, as operator tokens are on device routes
- [x] A socket counts as live only within the 30 s limit of P2-38, so a dead one does not keep answering `duplicate_device`
- [x] A token request never ends, resumes or refreshes a session, and does not change `last_seen_at`; tested with an active and a pending session and a new boot id
- Note (P2-05 review): Removing a PC deletes its `hosts` row in the same transaction, with the device row locked; blocking takes the same lock (a blocked PC keeps its seat).

#### P2-36 Web: managing added PCs
Owner: web-builder | Rules: 10 | High-risk: yes | Size: M | Depends on: P2-06, P2-07, P2-35 | Status: done
- [x] A PC list with number, name, MAC, IP, client version, when it was added and the duplicate flag
- [x] Rename, renumber, change group, replace, block, allow again and remove, with a confirmation for the last three and replace
- [x] "Add PCs" creates a setup code (shown once) with the steps for the image, and revokes codes
- [x] Actions the operator may not do are hidden; texts in English and Filipino

#### P2-37 LAN helper: server discovery
Owner: backend-builder, with lead-architect for `infra` | Rules: none | High-risk: yes | Size: M | Depends on: P2-02 | Status: in progress
- [ ] A separate small process on the host network answers a discovery question with the server's HTTPS port, to the sender only
- [x] It holds no secret and reads nothing else from the network; malformed questions are ignored
- [x] It runs natively in development; the production compose file runs it with no capabilities and a read-only file system
- [x] The install guide names the port

---

## Additions for later phases

> Added on 2027-01-02 at the human's request. Not broken into tasks: lead-architect does that, with
> acceptance criteria, when each phase is planned. Anything here about money, sign-in, permissions or
> kiosk lockdown is high-risk.

### Client screen design (Phase 6)

The human chose [this mockup](design/client-skin-mockup.html) as the design of the client screen. Open it
in a browser. It is a picture of the screen, not code to build from; its names, prices and art are
made up.

- Layout: icon rail, status strip, featured game, buy panel, and a time bar that stays visible
- The club sets, per zone, in the Manager: sign-in box position and shape, accent colour, wallpaper,
  logo, own picture or video or slideshow, which panels show, and the side of the buy panel
- Themes: everyday, game season, holidays, Philippine holidays, cartoon, arcade, anime colours and a 3D
  hero; moving effects can be turned off
- Screens: sign-in, home, games, food order, tournament, progress and ladder, profile, PIN lock, low
  time warning. Food, tournament and progress screens are built with the phases that build their server
  side (4, 9 and 8)
- All artwork is our own or uploaded by a club that has the right to use it. No characters or film art
  of other companies
- To decide at planning: themes that start and end by date, and effects that pause while a game runs

### QR sign-in (Phase 6)

The customer scans a code on the lock screen with the phone camera, signs in on a web page and approves.
No app to install. The human's decision: this replaces "QR code login via the mobile app" in
PRODUCT_SPEC 4.3. The code is short-lived and single-use, and the phone shows which PC it signs in to, so
that a photo of the screen cannot sign anyone in. The phone has to reach the server; how, on the club's
network or over the internet, is to be decided at planning. A customer mobile app is a possible later
option and is not in the plan.

### Features from the review of comparable software

| Phase | Add |
| --- | --- |
| 3 | Play time: stepped prices and free first minutes; separate hours for buying and for using a time package; a short grace period to top up; spoken time warnings |
| 3 | Club rules: age curfew; timed or permanent bans with set reasons; staff notes that appear on a customer |
| 4 | Blind cash count; a note required on cash in and cash out; a time limit on refunds; a record when the drawer opens without a sale |
| 4 | Food orders with a status and part delivery |
| 6 | Client screen: PIN lock while away; close or repair a running game; filter games by how they are played; screensaver with the PC number; club news and banners; call staff with a reason |
| 6 | Accounts: verify the mobile number at sign-up; forgot password; club terms the customer accepts |
| 6 | Staff tools: live screen wall; remote control; lock keyboard and mouse; "out of order" mark; sign in several guests at once; search everything |
| 6 | QR sign-in through a web page on the customer's phone (see below) |
| 7 | Consoles: several players on one station; switching TV power or signal when time ends |
| 8 | Stock: one item deducts another; expiry dates and unit cost; write-off reasons; blind stock count; equipment lending |
| 8 | Bookings: booking PIN; no walk-ins shortly before a booking; queue priority by customer group |
| 10 | Moving in: import customers and balances from a spreadsheet; owner alerts by Telegram |

Before Phase 4, the human checks the BIR receipt rules with an accountant.

---

## Phase 11 - Cloud service (multi-tenant)

> Added on 2027-01-02 at the human's request. Status: not started, not broken into tasks.

The product is offered in the cloud as well as on a server in the club. The human chose **one shared,
multi-tenant service** that serves many businesses (not one hosted server per business), built as its own
phase after Phase 10. The in-club version stays.

**Decide before Phase 3 starts.** How one business is kept apart from another. This replaces
[ADR 0015](adr/0015-single-organization-deployment.md) (one organization per deployment), which stays in
force until a new ADR is accepted. Phase 3 adds the append-only money tables, which are the costly ones to
change later. Owner: lead-architect, with security-auditor review.

Scope to plan:

- Tenant separation in the database, API, realtime connections, caches, jobs, logs and audit trail, with
  tests that one business cannot reach another's data
- Sign-up and setup of a business, who operates the service, and how businesses are billed for it
- Gaming PCs, Manager apps and the Companion connecting over the internet: addresses and certificates,
  PC registration (a setup key and MAC address are the only proof today), finding the server and Wake-on-LAN
  through a helper in the club
- Payment gateway credentials and webhooks per business
- Hosting, backups and restore, updates without downtime, monitoring
- Data privacy duties of a service that holds members' data for other businesses

Known limit: a cloud club depends on its internet connection. When the server cannot be reached, its PCs
lock after the offline timeout.

Open questions (human): in which country it is hosted, how it is priced, and whether a club can move
between the in-club and the cloud version.
