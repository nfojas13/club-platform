# Known problems and follow-ups

Open items at the end of Phase 1, collected from [PLAN.md](PLAN.md), the ADRs and the READMEs
(2026-12-28). The plan and the ADRs hold the detail; when an item is fixed, remove it here. Questions for
later phases are in [architecture/08](architecture/08-questions-and-risks.md). Accepted design limits that
need no action are at the end.

## 1. Must be fixed or checked before real use

The checks a person does are written out in [PRE-LAUNCH.md](PRE-LAUNCH.md).

### Missing protection

| Problem | Effect | Source |
|---|---|---|
| **No sign-in rate limit at the proxy** | Only the server's own limits protect sign-in and refresh. The server must not be exposed to the internet. Caddy needs a plugin for it | [install guide](../infra/production/README.md), [server README](../apps/server/README.md) |
| **No scheduled backups, and no tested restore** (`infra/backup` is empty) | A lost disk loses the club's records. Restoring the pre-update dump is not scripted or tested. Q26 (how much data may be lost) | [ADR 0022](adr/0022-production-stack.md) |
| **Certificates are Caddy's own authority** (Q6 answered; real certificates are P2-28) | Every device must trust a private root that could sign any website; hand it only to devices the club owns | [install guide](../infra/production/README.md#certificates) |
| Purge alerts are log lines only, and an unhealthy container is reported, not restarted | Nobody is told when the worker stops or a purge fails; old password fingerprints then stay. Monitor from outside | P1-36 |
| `purge_login_attempts` and `purge_idempotency_keys` delete everything old in one statement; no index on `login_attempts(attempted_at)` | A large backlog can exceed the statement timeout and fail on every run | P1-36, [ADR 0018](adr/0018-foundation-schema-decisions.md) |
| One address can lock a name for everyone behind it, and there is no known-address exemption (human decision pending) | A customer on the club Wi-Fi can lock the manager's sign-in for up to 15 minutes | [server README](../apps/server/README.md) |
| Refresh has no cap on requests in progress per client address. A proxy rate limit, when built, must cover `/auth/mobile/refresh` as well as `/auth/refresh` and both sign-in routes | One client can keep the server busy with refresh attempts | P1-15, [server README](../apps/server/README.md) |
| Windows as a server is not supported: Docker Desktop hides client addresses and needs a signed-in user | All clients share the per-address limits. Use Linux (Q7) | [install guide](../infra/production/README.md) |
| Retention of personal data has not had a legal review (login attempts with IP addresses 90 days; the audit log is kept for ever; recommended: 2 years online, then archive) | Data Privacy Act exposure; a business decision (Q21) | ADR 0017, [ADR 0018](adr/0018-foundation-schema-decisions.md) |
| Club PCs that run the Manager web app keep "reopen last session" or background running on | Closing the browser does not sign out; only the idle limit does | [ADR 0021](adr/0021-web-idle-sign-out.md) |

### Seen at the Phase 1 demo

- Windows PowerShell 5.1 sends a text body as Latin-1, so a password with letters outside ASCII is refused when a
  script posts it as text: `ñ` answers 400 (the body is not valid UTF-8), and `₱` arrives as `?` and answers 401
  `invalid_credentials`. Send UTF-8 bytes. Browsers and the apps are not affected. Reproduced 2026-12-31 against a
  real server with passwords set in the browser (P2-03); an ASCII password signs in either way.

### Not yet tried

| What has not been tried | Source |
|---|---|
| The service starting the window in a guest account as LocalSystem, and closing it on a service stop or shutdown | P2-18 |
| The gaming PC client on a real diskless PC: discovery, certificate, network card address, boot id (fast startup must be off) | P2-16 |
| Server discovery on a Linux host network, and the helper inside its container limits | P2-37 |
| The production stack on a clean Linux server (install guide, update, recovery) | P1-35 |
| The "new version is ready" prompt in a real browser after a real update | P1-35 |
| `recover-owner` typed by a person in a real terminal (tests simulate the terminal) | P1-35 |
| Closing a real browser, and putting a PC to sleep, for idle sign-out (both only simulated) | P1-38 |
| Saving a temporary password in real Chrome and Edge does not overwrite the administrator's own login | P1-35 |
| **A native Filipino speaker** has checked the text, above all the permission descriptions for money, personal data and remote access. Deferred to before real use (human, 2026-12-27). Sheet: [filipino-review.md](filipino-review.md) | P1-35, P1-37, P1-38 |
| The load of the extra database lookups that the idle rule adds to every request | P1-38 |
| Stopping and crashing the client service on a real PC with the lock on, and the recovery code right after boot | P2-20 |
| The staff unlock code field in real Chrome, Edge and Firefox: the typing stays masked and no save-password prompt appears | P2-23 |

## 2. Before a later phase or feature

### Before any money operation

- **Revisit before billing:** any device on the club network that has the setup code from the PC image can
  add itself as a PC, or pose as one by copying its MAC address (human decisions 2026-12-28, accepted;
  [ADR 0023](adr/0023-device-identity-and-enrollment.md), Q42 to Q44).
- A lost COMMIT answer can save a change while the caller gets an error: every money write needs a unique
  constraint besides its idempotency key. Check refresh-token rotation too (P1-37).
- Idempotency keys are purged after 24 hours, so they are never the only guard on money (server README, R2).
- Mobile needs a secure random source for idempotency keys (`expo-crypto` `randomUUID`) (P1-29).
- Companion: register fake devices only behind a development setting and refuse simulated devices for money;
  the terminal result must carry the provider reference, amount and currency for the server to verify (P1-31).
- Answer Q9 and Q31 (official receipts, tax rounding) before the invoice schema, and Q10 (entry fees).

### Before member sign-in (P2-11)

- **The common-password list is short** (a built-in list, not the 10,000 the contract asks for; the human must
  choose the data file). Members may use 8 characters, so this must be filled in **before P2-11 goes live**.
- **Others can keep a member out.** Above 20 failures of a name, one attempt per 30 s goes to whoever comes
  first, so someone failing from about 3 PCs can take every turn; a staff password reset does not clear the wait
  (P2-11 audit, low; it follows the contract).
- **Password guessing across many names is barely limited:** only the 2 s delay per address sees it, so one PC can
  try about 1,700 name and password pairs an hour (P2-11 audit, low; it follows the contract).
- **One hashing queue for all branches.** About 33 PC identities failing sign-in in a loop can make every member
  sign-in answer 429 or time out. Operator sign-in is not affected (P2-11 audit, low).
- **Guest sign-in and sign-out can be looped** from one PC, adding records without bound (P2-11 audit, low).
- A guest is stored as `Guest <seat number>` in English; a PC should show its own text for a guest (P2-11 review).
- `/client/change-password` also changes a password that is not temporary, so whoever learns a password can change
  it at a PC; staff reset it (ADR 0027 allows this; P2-11 audit).
- The contract lists no 429 for `/client/me` and `/client/logout`, though both can answer it. Member password
  hashes made with older settings are not renewed at sign-in (P2-11).
- A constant stream of sign-ins could delay archiving a branch, and with it that branch's PC hellos and token
  requests, until the lock times out: the branch share lock is not queued (P2-11 audit, low).

### Operator password hashing (before the server is used by more than a few administrators)

- Creating or resetting an **operator** hashes in the same queue as sign-in, and hashes before it knows that the
  username is free or the version current. A burst of these can make sign-ins wait or answer 429. The members
  module does it differently (P2-09): `PasswordHasher.hashAdministrative` has a lane of its own, and the cheap
  checks run first (`hashUnlessStored`). Apply the same to the operators module.

### Before the mobile app ships (Phase 5)

- **P1-29 is not finished:** the Android build with the five tabs, shared strings and server health, themes
  and layouts, dates and unknown time zones, redirects and the insecure-connection switch have not been
  checked on real devices. Nothing on iOS has been built. EAS is untried.
- Sign-in task: clear a leftover iOS keychain token after reinstall; route guard, biometric and auto-lock,
  remote sign-out; decide how a LAN certificate is trusted; add the app's origin to `AUTH_ALLOWED_ORIGINS`
  if its socket sends one.
- App ID, name, icon and a real https address for release builds (Q8); check the Android release manifest
  in CI; consider `addGeneratedScheme: false`; targeting Android SDK 37 needs the local network permission.
- Two-factor login for owners before remote access (Q25).

### PC connection (before P2-10 is deployed)

- Seat state and settings are read by the check round every 500 ms. The query has not been timed with many PCs, and a
  change can take longer than 1 s when it is slow or falls inside a token renewal (P2-39; measure in P2-30).
- `serverTime` in `host.authenticated` comes from the application clock and in `host.seat_state` from the database
  clock. A PC counts session time from the seat state only (P2-39 review).
- The limit of 250 sockets per client address is below the 500 active PCs a branch may hold. A branch behind one
  address (NAT) with more than 250 PCs cannot connect them all. IPv6 gives one machine many addresses, so the
  per-address limit does not hold there.
- The redaction of warnings from a PC misses short secrets (P2-10, criterion 4, open).
- A token of an earlier start of a PC, valid for up to 10 minutes, can end the current session once the current
  socket has been silent for 30 s, or after a server restart before the PC is back. It cannot bring a session
  back. ADR 0027 says such a token is of no use; keep the superseded boot ids, or correct that sentence (P2-38
  audit, low).
- Refused duplicate connections are not throttled: each writes the seat flag and a warning line, up to about
  two a second for one copied identity (P2-38 audit, low).
- Someone with a copied identity can end a session of a PC that has been silent for 30 s. ADR 0023 does not
  say so; settle before billing.
- A PC back after a short network drop, without a restart, is refused and flagged "duplicate" until its old
  socket has been silent for 30 s (the client retries).
- If the revocation check takes longer than about 2 seconds, every PC socket is closed.
- Contract to settle: 429 on `/devices/me`, `/client/me` and `/client/logout`; the close codes and upgrade
  refusals of the PC socket are not written in the contracts README.

### Phase 2 client shell

- **Anyone at two or more PCs can lock a branch's staff unlock code** for 15 minutes at a time, by typing wrong
  codes until the branch limit is reached (20 wrong tries in 15 minutes over all PCs, 5 in 5 minutes per PC).
  Every PC of the branch then refuses the right code too. The recovery code is the way out (P2-20).
- **Switching a seat from `lock_on` to `follow_image` needs only `hosts.manage`**, although it leaves the seat
  unlocked where the lock default of the PC image is off.
- **Staff mode has no timeout:** a PC that staff unlocked stays unlocked until it is locked again.
- Programs running in the guest's session could capture a staff or recovery code as it is typed.
- A staff code of 20 characters is refused on the PC, so the server should refuse to set one of that shape.
- A recovery report is not acknowledged: one lost on the way, or refused because the database failed, is audited
  only if the PC sends it again. A second use on the same PC within 10 minutes that ends no session adds no audit
  entry (P2-12).
- A sign-out reported without `signedOutOffline` for a session the server has ended meanwhile is not audited (P2-12).
- A PC that only says hello (blocked, or its socket always refused) no longer moves "last seen" in the device list;
  if staff want that time, it needs a column of its own (P2-12).
- The server counts its own availability from its database rounds, not from the host socket: if PCs cannot connect
  for longer than the offline timeout while the database answers, their sessions end. Examples: the slow revocation
  check that closes every socket, or, after a server restart, a hostile device on the LAN filling the PCs' share of
  database connections so that returning PCs are not admitted in time, which could end many sessions (P2-12 audit).
- One row that always fails (a bad session, event or audit entry) stops **all** timeouts: a round handles every due
  session in one transaction (P2-12 audit).
- Ending many sessions at once is one statement per session, under the locks of all their PCs; measure in P2-30
  (P2-12 audit).
- A step of the database clock is only partly covered: a forward step of up to 15 s goes unnoticed, and the silence
  of a PC is still compared with timestamps written before the step (P2-12 audit).
- **Certificate revocation is not checked** by the PC's connection (the .NET default). A stolen server
  certificate stays accepted until it expires. Decide with the real certificates in P2-28: an online check
  needs the PCs to reach the issuer, and a club with no internet must still connect.

### Staff seat actions and PC commands (P2-13)

- `hosts.control` alone can end a session, by restart or shut down, without `sessions.manage`. Decide before
  Phase 3.
- A crash between the commit and the send leaves a command `sent`, and no screen shows command status yet.
- Restart and shut down name only the station, so a person who sat down just before the command arrives is
  signed out too. The web holds back when its map shows someone new; closing the gap needs a contract change
  (P2-26).
- A frame queued on a stalled socket can arrive somewhat after its 30 s.
- `command_result` has no time limit, and one over the per-PC rate limit is dropped.
- A message's text is kept for good. Line breaks and zero-width characters are accepted.
- Staff can sign someone in on a staff-locked seat (decide with Phase 3 charging).
- Staff can sign in a member who still has a temporary password.
- An archived branch answers `station_unavailable` for a staff sign-in and `branch_already_archived` for
  commands.
- `host_commands` has no device column: after a replace, the seat's new PC could report on the old PC's command,
  whose id it never received.

### Live map (P2-14)

- A read that the API is waiting for when it stops is rejected as a plain error, so a `GET` in flight probably
  answers 500, not 503.
- During a long database outage, waiting signals are read again and logged every 500 ms, also when nobody watches.
- `MapView` in `map-reader.ts` repeats the contract's `LiveMap` type by hand.
- `DevicesModule` is global so that the map can ask which PCs are connected; this exposes its other providers too.
- Many forged signals, which need database write access, cost quadratic time in the reader.

### Wake-on-LAN (P2-15)

- The wake packet goes to every IPv4 network of the server. On a server with a public or VPN interface, the
  PC's MAC address is sent there too.
- If the API stops between saving a wake and sending it, the command stays `sent` although nothing went out, and
  the same key does not send it again.
- The helper logs nothing when sending fails (for example, outgoing UDP 9 is blocked); only the API log shows it.
- Not tried: a real PC waking, and the helper in the production stack on Linux.

### Before the client shell or Companion is installed on a real PC

- Client shell, on real PCs: a second Windows account is refused, the service works as LocalSystem and starts
  the window in the guest's session (P2-18, never run as LocalSystem yet), another computer cannot open the
  pipe. Installer work: service recovery, read-only install folder, file log, Entra ID accounts.
- A program of the guest account can read the window's memory and so its nonce: the pipe must never offer more
  than the person at the PC may do ([ADR 0008](adr/0008-windows-client-service-ui-split.md)).
- Customer passwords stay in the memory of the window process, which runs on the shared guest account and
  can live across customers. A later customer could dump it or inject into it and read them (P2-19).
- A staff message cannot cover a game in exclusive full screen: Windows draws nothing over it. Borderless and
  windowed full screen should be covered; never tried over a real game (P2-21).
- A message asks for keyboard focus and may or may not get it, so it can take keys from a game. After OK the
  window is not moved back behind other windows (P2-21).
- Restart and shut down (P2-21) have never run on a real PC. They call `WTSShutdownSystem`, which enables
  `SeShutdownPrivilege` itself (seen statically in `wtsapi32.dll` on build 26300). If Windows refuses, the server
  gets `failed` and the service logs the error code. What happens to a program with unsaved work is not known.
  The result is sent after Windows takes the request, while the PC is going down.
- A command held in the network or by a sleeping PC can run late: `expiresInSeconds` counts from receipt and the
  server sends at least 1, so the PC never answers `expired` with this server. Closing this needs a contract
  change (P2-21).
- The result of a command is sent once and is lost when the socket is down. The client remembers the last 256
  command ids, in memory only (P2-21).
- A development (Debug) run reports `done` for a restart or shut down although nothing happened (P2-21).
- The test `PipeAcceptanceTests.P1_30_clients_holding_every_connection_only_block_until_the_time_limit` is flaky:
  it once got `Rejected` where it expects `Unavailable`.
- A covering window that no service answers stays covering, by design. If the new service never gets a
  window up, staff restart the PC (P2-19, P2-20).
- Companion: authentication on the local page before any action; pairing; print and drawer jobs, offline
  queue, customer display; background device polling; HID scanners do not work from a session-0 service;
  low-privilege service account and ACLs. Choose the hardware models (human).
- A second copy of the client service that is stopped before it has read who owns the pipe ends the real
  service's windows. The real service starts them again within seconds; it takes an administrator to trigger
  (P2-20 audit, low; `WindowSupervisor.Stop`).
- `WhoHasThePipe` in `PipeHostService` is outside the `try`: an error that `PipeOwner.Read` does not catch
  would stop the service. Its windows stay up, but nothing starts one again until the service runs again. No way
  to cause such an error is known (P2-20 audit, low).
- Run the client shell's status check against the real server in CI or the simulator (P1-30).

### Before a pilot or an upgrade of a real installation

- Build real certificates (Q6 answered, P2-28). Decide Q26 (backups) and Q32 (Redis or Valkey).
- With a real domain (Q6): a sibling subdomain could plant a second refresh cookie and keep sign-in
  renewal failing. Recommended: the `__Host-` cookie prefix, a contract change (server README, cookie
  tossing).
- Old-format idempotency rows would replay the wrong body for up to 24 hours after upgrading from before
  2026-12-27 (no installation exists yet).
- A migration that adds a check to `audit_log` fails if old rows violate it; see
  [ADR 0018](adr/0018-foundation-schema-decisions.md), residual risk 5.
- A PostgreSQL major upgrade can need the start-up check's recorded fingerprints regenerated (ADR 0018).
- Raising the Argon2 settings ends each operator's other sessions once; tell them first.

## 3. Nice to have

### Flaky or timing-dependent tests

Do not skip them; fix the timing assumption when one fails.

- `expired-password-route.test.ts` passed its 5 s limit once while the integration suite ran beside the unit
  tests (P2-26).
- The sweep tests of `realtime-limits.acceptance.int.test.ts` depend on real waiting times; "several hangs
  in a row never disconnect the healthy session" failed once under load (P1-38).
- `silent-database.acceptance.int.test.ts` depends on wall-clock time (P1-37).
- One expiry test waits a real 3 seconds (P1-37).
- Two client shell tests failed once on a loaded machine and passed 11 runs afterwards (names not captured).
- Two tests that read every source file pass the 5 s default on a busy machine and need a longer timeout:
  `expired-password-route.test.ts` (P1-37) and `access-gate.test.ts`, "at most one repository file writes
  operator_assignments".
- `PipeAcceptanceTests.P1_30_clients_holding_every_connection_only_block_until_the_time_limit` (client shell)
  failed once in 4 runs under load.

### Web app

- No unlock-login button, although the API and `callerAccess.unlockLogin` exist.
- Added PCs: browser Back or a reload while a new setup code is on screen loses it, and the code stays live
  until revoked; it takes one of the branch's two places (P2-36).
- Added PCs: replace sends no version for the PC it removes, so that PC may have changed since it was shown.
  Needs a contract change (P2-36).
- Added PCs: "Replace" is offered on any active PC with a seat, because `Device` has no "newly added" flag
  (P2-36).
- Added PCs: "Copy code" puts the setup code on the clipboard, where Windows clipboard history or sync may
  keep it; the screen only asks staff to clear it (P2-36).
- Seat actions: an idempotency key is kept only while the seat's dialog is open, so closing it after "no
  answer" and trying again can send a restart twice (P2-26).
- Seat actions: with a restart confirmation left open after no answer, if someone else sits down and leaves
  again, pressing Restart reuses the first key, so nothing new is sent (P2-26).
- Seat actions: when a map event replaces the button just used (Lock by Unlock), keyboard focus is lost
  (P2-26).
- Live map: each focus or "online" event while the socket is down reconnects at once and starts the backoff over
  (P2-25).
- Live map: after a network change the browser does not report, a socket that is still open reads as live for up
  to about 35 s, until a heartbeat gets no answer (P2-25).
- Each signed-in tab holds a socket, and a session may have 10: further tabs get no live map and are not told why
  (P2-25).
- Live map: a cut-off seat or user name cannot be read in full by touch or keyboard (P2-25).
- Live map: floor plans are not loaded again after a reconnect (P2-25).
- Live map: "Retry" after a load error gives no loading feedback (P2-25).
- A quick reload or password change within 5 s of sign-in pauses for 5 s (429).
- "Reload" after a conflict that is rate-limited says the server cannot be reached; failed page loads show no
  wait time; `useTracked` sits in the wrong folder.
- Against an older server, the permission set screen shows a set as gone.
- The exempt-set checkbox is shown locked rather than hidden for a caller who may not give it.

### Server and database

- If the server is unreachable at idle sign-out, the browser keeps its cookie; after a clock jump a reload
  could restore the session.
- No database rule stops `last_activity_at` moving backwards, or stores the new invisible-character name rule.
- Names still accept U+13430 to U+1343F and the Unicode noncharacters.
- The list of old time zone names needs refreshing when tzdata renames a zone.
- A replayed create judges `mustChangeExpired` from the stored deadline.
- After an unlock, the capped `operator.login_failed` audit entries do not restart until the window passes.
- With `DB_POOL_MAX` below 4 the gateway's reserve of 3 connections is not met.
- The migration runner accepts any relation named `schema_migrations`.
- `/health/ready` names failed checks on the internal listener although ADR 0017 says status only; share and
  cache the readiness check there, cap its connections, refuse a wildcard `INTERNAL_HOST`, and let the route
  check refuse internal operations on the public app.
- The database health ping is abandoned on timeout, not cancelled.
- No verify-only key list: changing `AUTH_JWT_SIGNING_KEY` ends all access tokens.

### Test and build upkeep

- One builder test on giving the exemption checks only for a 401 (the acceptance tests cover it properly).
- C# coverage for `windows-shared` and `contracts`; a "not built yet" list for the endpoint matrix; one shared
  API module list for `runApi` and the test harness.
- Add a repository `NuGet.config` with only nuget.org and source mapping.
- Move the status service, settings parsing and log setup shared by the two Windows apps into
  `packages/windows-shared`.
- CI: watch the 20-minute limit of the `checks` job. A private repository on GitHub Free has no branch
  protection, so the merge rule is kept by hand.

## Accepted limits (by decision, for information)

- A sign-out sent after the access token expired leaves the server session alive (accepted for now, P1-15). The
  web app refreshes first when its token has expired (P1-23, P1-25).
- One organization per deployment ([ADR 0015](adr/0015-single-organization-deployment.md)).
- The idle signal proves a client's claim, not a person ([ADR 0021](adr/0021-web-idle-sign-out.md)).
- Sign-in timing can reveal to a patient attacker that a user name exists (server README, timing oracle).
- Password-change fingerprints are kept for 24 hours as keyed hashes, on condition that the purge runs.
- Staff with the customer permission in any one branch can edit, reset the password of and disable any member,
  and so could sign in as them ([ADR 0027](adr/0027-phase-2-contract.md), Phase 2). Revisit before billing.
- A hello with the setup key of another branch is told that a MAC address is blocked or removed
  (`device_blocked`, `device_removed`), though not by which branch (P2-06 audit L1; the contract allows
  it, left as it is).
