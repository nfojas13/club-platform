# 13 - Phase 2 task breakdown (Hosts and sessions)

Status: **approved by the human on 2026-12-28**. No Phase 2 code, contract or migration
exists yet.

**Goal of the phase demo:** boot the spare diskless PC from the image; it shows a short pairing number and
appears under "New PCs". Approve it for a seat: it appears on the live map. Reboot it: it is recognised again
with no one typing anything. A member signs in and the map shows who and for how long. Staff send a message,
lock and unlock the screen, and sign the member out. A guest signs in; turn guest sign-in off and the guest
button is gone. **Stop the server** (do not pull the cable: a diskless PC cannot run without its network): the
PC locks after 3 minutes; start it again and the session carries on. Put the PC in maintenance, shut it down
and wake it from the map, so that it boots from the network. Revoke it: it locks and cannot reconnect. Get
out of the lock screen with the staff code, and with the recovery code while the server is stopped.

**Scope**

- Seat actions: sign in, sign out, lock and unlock, message, restart, shut down, Wake-on-LAN, maintenance.
  Screenshots, process list and moving a seat come later.
- Members and guests sign in at a PC. A club can turn guest sign-in off.
- **Diskless PCs** (human, 2026-12-28): Windows 11 or later, one shared image, any diskless boot software,
  every local change lost at reboot, image changes made by an administrator in the product's maintenance
  ("super client") mode. Nothing relies on a feature of one product or on anything saved on the PC.
- **No money.** Phase 2 records who sat where and when; nothing is charged, so play is free. Not for real
  club use before Phase 3.
- A full-screen lock that does **not** replace the shell or change Windows policy. Hardening is Phase 6.
- Consoles and other endpoints, reservations, QR and RFID sign-in, registration at the PC, client
  auto-update and Manager Mobile screens are not in Phase 2.

**For every task** the Definition of Done in CLAUDE.md section 8 also applies. Size: **S** under 2 hours of
work and about 150 changed lines, **M** about half a day and 300, **L** close to a day and 400 or a little
more. Generated files and lockfiles do not count. A task that turns out larger than L is split.

## How Phase 2 works

| Subject | Decision | Detail |
|---|---|---|
| PC identity | Comes from the hardware, never from the image. Staff approve each physical PC once. A TPM key if the spike (P2-34) proves it; otherwise MAC and board ID, marked "weak identity" | [ADR 0023](../adr/0023-device-identity-and-enrollment.md) |
| Image | Holds only the server address, a setup key (assume customers can read it), the hash of a recovery code, the guest account name and the lock default | ADR 0023, 0026 |
| Session time | Server and database clock only. The PC shows a count from server times | [ADR 0024](../adr/0024-session-authority-offline-and-restart.md) |
| PC control | The server sends the whole state of the seat; only message, restart and shut down are one-off commands | ADR 0024 |
| Lost server | PC locks after 180 s. Server marks the session pending after 30 s. A **reboot ends the session** | ADR 0024 |
| Wake-on-LAN | A small sender container on the server's own network sends the packet; the PC then boots from the network | [ADR 0025](../adr/0025-wake-on-lan-sender.md) |
| Lock screen safety | Staff code (server reachable), recovery code (always), administrator account, per-seat switch; lock off until switched on | [ADR 0026](../adr/0026-phase-2-lock-screen-and-ways-out.md) |

**What a session records, so that Phase 3 adds billing without rework:** customer (member or guest), station,
branch, `started_at`, `ended_at`, end reason, `pending_since`, who started it, the PC's boot id, `version`, and one
append-only `session_events` row for every change with the station and its host group **at that moment**.
Phase 3 adds nullable `billing_period_id` and `next_charge_at`. A session without a billing period is never
billed, so Phase 2 history is not charged later.

## Follow-ups from Phase 1

From [KNOWN-PROBLEMS](../KNOWN-PROBLEMS.md).

| Follow-up | In Phase 2 |
|---|---|
| Pipe: per-launch nonce, caller process check, fixed command list | P2-18 |
| Client: retry when the pipe name is taken, service recovery, rate-limited warnings, read-only install folder, file log, Entra ID accounts | P2-18 (retry, warnings), P2-22 (recovery, folder; Entra ID accounts stay refused). A file log is lost at reboot, so warnings go to the server instead (P2-10, P2-16) |
| Client on a real PC: second account refused, LocalSystem service with guest window, other computer cannot open the pipe | P2-33 checklist, run by the human |
| Client status check against the real server in CI or the simulator | P2-30 |
| Cookie tossing with a real domain (`__Host-` prefix) | P2-29 |
| Certificates (Q6), server machine (Q7) | P2-28; human tasks below |
| Web app has no live connection, so a revoked operator stays on screen | P2-25 |
| PowerShell sign-in refusal at the Phase 1 demo | P2-03 |
| No rate limit at the proxy | Proposed inside P2-28, because Caddy is rebuilt there anyway (Q37). Still required before real use |
| Companion items | Not in Phase 2: the Companion is not installed before Phase 4 |
| Backups (Q26), Redis or Valkey (Q32), retention review (Q21) | Not in Phase 2. No real members' data before backups and the review |

## Order and parallel work

One builder per role, so tasks of one role run one after another. Rows are waves; cells in one row can run at
the same time because they touch different folders.

| Wave | lead-architect | backend-builder | windows-builder | web-builder | test-engineer |
|---|---|---|---|---|---|
| 1 | P2-01, P2-02 | P2-03 | P2-34 | | |
| 2 | | P2-04, P2-05 | P2-16, P2-17 | | |
| 3 | P2-28 (when unblocked) | P2-06, P2-09 | P2-18 | | |
| 4 | | P2-35, P2-07, P2-08, P2-29 | P2-19 | P2-24 | |
| 5 | | P2-10, P2-11, P2-14 | P2-20 | P2-23 | |
| 6 | | P2-12, P2-13 | P2-22 | P2-36, P2-25 | P2-30 |
| 7 | | P2-15 | P2-21 | P2-27 | |
| 8 | | | | P2-26 | P2-31 |
| 9 | | | | | P2-32 |
| 10 | P2-33 | | | | |

P2-34 comes first because the identity design depends on its answer. P2-22 (putting the client into the
image) is needed before the first trial on the spare PC. Nobody runs the lock on a PC
before P2-20 (way out) is reviewed.

## Human tasks

| # | Task | Needed for |
|---|---|---|
| H1 | Approve this plan and the four ADRs (done 2026-12-28) | wave 1 |
| H2 | Buy the domain. Choose the name for the server, for example `club.yourdomain` | P2-28 |
| H3 | Choose a DNS provider that has an API, approve the extra Caddy module download, and create the API token yourself (never paste it into a chat) | P2-28 |
| H4 | Spare PC (diskless): in maintenance mode, add a local administrator and a standard "guest" account to the image; switch on TPM 2.0 and Wake-on-LAN and set network boot in BIOS; keep a copy or restore point of the image before every trial; run the probe of P2-34 and send back its output, if possible on a second PC too | P2-34, P2-22, P2-20 |
| H5 | Get the Linux box, install Linux and Docker, give it a fixed address | demo (Wake-on-LAN and the real certificate) |
| H6 | Network: a local DNS entry for the server's name, given to the PCs by whatever hands out their addresses (router or diskless server), so they find it without internet; check that a public name pointing to a private address is not blocked | P2-28 |
| H7 | Run the PC trial checklist on the spare PC, then the phase demo | end of phase |
| H8 | Use made-up members only until backups exist | all of Phase 2 |

## Tasks

<!-- TASKS:BEGIN (this block is copied into docs/PLAN.md; keep both the same) -->

#### P2-01 Contract: places, PCs and PC settings
Owner: lead-architect | Rules: 10 | High-risk: yes | Size: L | Depends on: H1 | Status: not started
- [ ] Schemas and permissions for host groups, stations, layouts, PC registration (hello, pending list, approve, reject, replace hardware), device challenge, token, `me`, revoke, branch setup keys and branch PC settings
- [ ] An identity proof is either `tpm` (signature) or `hardware` (identifiers), so the result of P2-34 changes no shape
- [ ] Device is a separate audience: an operator token is refused on device routes and the other way round, by declaration
- [ ] No response holds a private key, a password, the staff unlock code or a stored setup key
- [ ] Every new problem code is listed; 06 matches (registration and approval replace `/devices/register` and enrollment codes)

#### P2-02 Contract: members, sessions, PC protocol and live map
Owner: lead-architect | Rules: 1, 10, 11 | High-risk: yes | Size: L | Depends on: P2-01 | Status: not started
- [ ] Member endpoints, `/client/login`, `/client/guest`, `/client/change-password`, `/client/logout`, `/client/me`, `/client/staff-unlock`, staff sign-in and sign-out, station commands, maintenance and live map have schemas and permissions
- [ ] `/ws/v1/host` messages (authenticate, config, seat state, command, heartbeat with boot id and client version, command result, warning log) and `station.updated` / `session.updated` exist in TypeScript and C#
- [ ] Session status, end reasons and command types are enums
- [ ] Command and staff session POSTs require `Idempotency-Key`; concurrent edits use `version`
- [ ] The rule for an older PC image is written down: additive changes only within `v1`, and a "client too old" answer

#### P2-03 Explain the sign-in refusal from PowerShell
Owner: backend-builder | Rules: 10 | High-risk: yes | Size: S | Depends on: none | Status: not started
- [ ] Tried from Windows PowerShell 5.1 with the body as a string and as UTF-8 bytes, with ASCII and non-ASCII passwords, against a password set in the browser; the cause is written down, or what was tried and that it did not reproduce
- [ ] A test shows that a non-browser client sending UTF-8 JSON signs in with a non-ASCII password
- [ ] A body that is not valid UTF-8 has a defined, tested answer, or the reason for leaving it is written down
- [ ] The demo script stops after a failed sign-in instead of printing four 401 answers
- [ ] No password or token is logged while investigating

#### P2-04 Migration: places and PCs
Owner: backend-builder | Rules: 10 | High-risk: yes | Size: M | Depends on: P2-01 | Status: not started
- [ ] `host_groups`, `stations`, `hosts`, `devices` (identity method, public key or hardware identifiers), pending registrations, branch setup keys, `layouts`, `layout_items` and branch PC settings, with branch foreign keys that stop a row pointing into another branch
- [ ] At most one non-revoked device per station and per hardware identity; setup keys are stored only as hashes, at most two live per branch
- [ ] `audit_log.device_id` gets its foreign key to `devices`, and the audit log can record a device or a member as the source of an action
- [ ] `db:check` passes; the application role has no more rights than it needs; 03 section 4 matches

#### P2-05 Migration: members and sessions
Owner: backend-builder | Rules: 10, 11 | High-risk: yes | Size: M | Depends on: P2-02, P2-04 | Status: not started
- [ ] A minimal `customers` table (kind member or guest, username unique ignoring case, password hash, status, must change password, consent time, home branch, `version`)
- [ ] `sessions`, `session_events` (append-only, like the audit log) and `host_commands`
- [ ] Partial unique indexes: one non-ended session per customer and per station
- [ ] A session stores the boot id of its PC, so that a reboot can be told from a lost connection
- [ ] Member sign-in attempts cannot lock an operator of the same name, and the other way round
- [ ] `db:check` passes; 03 matches, including what Phase 3 adds

#### P2-06 PC registration and approval
Owner: backend-builder | Rules: 10, 11 | High-risk: yes | Size: L | Depends on: P2-04, P2-34 | Status: not started
- [ ] A hello without a live setup key of the branch is refused; hellos are rate limited, and 200 PCs booting at once are not refused
- [ ] An unknown PC becomes one pending entry however often it boots; at most 100 pending per branch, and they expire
- [ ] Approval needs `devices.manage`, shows the pairing number and assigns a station; it is audited and happens once per physical PC
- [ ] An approved TPM PC cannot come back with hardware identifiers only; it goes to pending
- [ ] For hardware identity, a changed board ID or MAC goes to pending; identifiers that are all zeros or shared by several PCs are flagged
- [ ] "Replace hardware" gives the station a new device and revokes the old one
- [ ] Setup keys can be created (shown once) and revoked

#### P2-07 Host groups, stations and layouts API
Owner: backend-builder | Rules: 10, 11 | High-risk: no | Size: M | Depends on: P2-04 | Status: not started
- [ ] Create, change and list, with `version`; station number unique per branch
- [ ] A station with history is retired, not deleted; a group in use cannot be deleted
- [ ] Layouts save positions for stations of the same branch only; a station may be on several layouts
- [ ] Permission-denied and other-branch cases are tested; changes are audited

#### P2-08 Branch PC settings and staff unlock code
Owner: backend-builder | Rules: 10 | High-risk: yes | Size: M | Depends on: P2-04 | Status: not started
- [ ] Guest sign-in on or off, offline timeout (60 to 600 s, default 180), and the staff unlock code per branch
- [ ] The code is write-only, at least 8 characters, stored only as a salted slow hash, never sent to a PC and never in logs or the audit
- [ ] The server checks a code typed at an approved PC, rate limited per PC and audited
- [ ] Changing needs `devices.manage`; PCs get the new settings when connected, or at their next boot

#### P2-09 Members API
Owner: backend-builder | Rules: 10, 11 | High-risk: yes | Size: M | Depends on: P2-05 | Status: not started
- [ ] Create with a temporary password and recorded consent, list and search, change name, reset password, disable and enable
- [ ] Passwords use the same Argon2id code and common-password check as operators; minimum length 8 (Q35)
- [ ] No response or log holds a password or hash; every change is audited
- [ ] Disabling a member ends their session
- [ ] `customers.view` and `customers.manage` are enforced, with denied cases tested

#### P2-10 PC connection, heartbeat and seat state
Owner: backend-builder | Rules: 1, 10, 11 | High-risk: yes | Size: L | Depends on: P2-35 | Status: not started
- [ ] `/ws/v1/host` accepts only a valid device token; a revoked PC loses its connection within 5 s
- [ ] A heartbeat every 10 s updates `last_seen_at`, name, IP, MAC and client version; only the server clock is stored
- [ ] On connect and on every change the PC receives the whole seat state, the seat's lock switch and branch settings
- [ ] PC connections have their own limits, so 200 PCs reconnecting at once cannot shut managers out; revocation is checked with one query per round, not one per PC
- [ ] A second connection for one identity is refused while the first still answers, replaces it otherwise, and the seat is flagged "duplicate"
- [ ] Warnings from a PC go to the server log with size and rate limits and no secrets
- [ ] Messages from a PC cannot change anything except what it reports about itself

#### P2-11 Member and guest sign-in from a PC
Owner: backend-builder | Rules: 1, 10, 11 | High-risk: yes | Size: L | Depends on: P2-03, P2-05, P2-08, P2-35 | Status: not started
- [ ] Wrong name, wrong password and disabled member give the same answer and similar timing; limits apply per name and PC
- [ ] A temporary password allows only choosing a new one
- [ ] One session per member and per station, also under 20 simultaneous attempts; a member already active elsewhere is refused, and a pending session of theirs is ended and replaced
- [ ] Guest sign-in creates a guest customer and is refused, at the API, when the branch turned it off
- [ ] Refused when the station is in maintenance or retired
- [ ] Sign-out ends the session once; a repeat succeeds without a second event

#### P2-12 Lost connections, resume, reboot and server restart
Owner: backend-builder | Rules: 1, 11 | High-risk: yes | Size: M | Depends on: P2-10, P2-11 | Status: not started
- [ ] No heartbeat for 30 s makes the session pending; a return of the same boot in time resumes it
- [ ] A PC that connects with a new boot id ends the old session (`pc_rebooted`); nothing is resumed after a reboot
- [ ] It ends after the offline timeout, counted from the later of the last heartbeat and the time the API became available again; nothing ends while the API is down
- [ ] A PC returning after more than 15 minutes does not resume (Q36)
- [ ] A PC that reports it signed out, or that the recovery code was used, is audited; such a report can only end a session
- [ ] Running the job twice, or killing it, never ends a session twice or loses an event
- [ ] Tests move a test clock; none of them sleeps for minutes

#### P2-13 Staff seat actions and PC commands
Owner: backend-builder | Rules: 1, 10, 11 | High-risk: yes | Size: L | Depends on: P2-10, P2-11 | Status: not started
- [ ] Staff can sign a member or guest in to an idle, connected PC and sign out any session, also a pending one (`sessions.manage`)
- [ ] Lock and unlock change the seat state, so they survive a reconnect; unlock never opens a PC without a session
- [ ] Message, restart and shut down expire after 30 s and are never delivered later; restart and shut down end the session first
- [ ] Maintenance is refused while someone is signed in
- [ ] A double submit acts once; every action is audited with who and which PC; `hosts.control` is enforced per branch

#### P2-14 Live map API and events
Owner: backend-builder | Rules: 1, 10 | High-risk: no | Size: M | Depends on: P2-07, P2-10, P2-11 | Status: not started
- [ ] One call returns every station of the branch with status, user, start time and server time, with no query per station
- [ ] Status (offline, idle, in use, locked, connection lost, maintenance) is calculated, not stored twice
- [ ] Topic `branch:{id}:map` needs `hosts.view` and sends changes within 1 s of the commit
- [ ] A station going offline produces an event although the PC sends nothing

#### P2-15 Wake-on-LAN sender
Owner: backend-builder, with lead-architect for `infra` | Rules: 10 | High-risk: yes | Size: M | Depends on: P2-13 | Status: not started
- [ ] A separate small process on the host network sends the magic packet; it listens only on a local socket, not on the network
- [ ] It sends only magic packets for a MAC address it is given by the server, to the local broadcast address
- [ ] The wake command needs `hosts.control`, uses the MAC stored for that station and is audited; the answer says "sent", not "woken"
- [ ] It runs natively in development; the production compose file runs it with no capabilities and a read-only file system
- [ ] If the sender is missing, the command fails with a clear code

#### P2-16 PC identity and server connection (Windows)
Owner: windows-builder | Rules: 1 | High-risk: yes | Size: L | Depends on: P2-02, P2-34 | Status: not started
- [ ] `packages/windows-shared` sends hello with the setup key and proves identity by the method P2-34 chose, with the hardware method as fallback
- [ ] Nothing is needed from a previous boot: it works on a freshly restored image
- [ ] Tokens stay in memory only; no token or key reaches a log
- [ ] The connection retries with random back-off, also while the PC waits for approval
- [ ] HTTPS is required and certificates are checked; there is no switch to accept a bad certificate
- [ ] Sends its warnings and errors to the server, from a small buffer in memory

#### P2-17 Client state machine
Owner: windows-builder | Rules: 1, 11 | High-risk: yes | Size: M | Depends on: P2-02 | Status: not started
- [ ] Pure logic in `ClientShell.Core`: waiting for server, waiting for approval, locked, signed in, staff-locked, offline grace, maintenance, staff mode, lock off
- [ ] Start-up follows the image's lock default until the server answers, then the seat's switch (ADR 0026)
- [ ] With no server contact for the offline timeout it locks, measured with a monotonic clock; changing the PC's clock changes nothing
- [ ] A sign-out while offline locks at once and is reported after reconnecting

#### P2-18 Service starts and watches the window; secured pipe
Owner: windows-builder | Rules: 10 | High-risk: yes | Size: L | Depends on: P2-02 | Status: not started
- [ ] The service starts the window in the configured guest account's session only, and starts it again within 5 s if it ends
- [ ] Per-launch nonce, caller process check and a fixed command list (ADR 0008), with refusal tests
- [ ] The service keeps running and retries when the pipe name is taken; refusal warnings are rate limited
- [ ] Development still works without LocalSystem, only in Debug builds

#### P2-19 Lock screen and sign-in screens
Owner: windows-builder | Rules: 1, 10 | High-risk: yes | Size: L | Depends on: P2-16, P2-17, P2-18 | Status: not started
- [ ] Full screen on every monitor, on top, without changing the shell, registry policy or keyboard
- [ ] Waiting for approval shows the pairing number; "server not reachable" is shown as such
- [ ] Member sign-in, forced password change, guest button (hidden when turned off), end session, staff message
- [ ] After sign-in the window shows the name and time used from server times
- [ ] The window never stores a password; all text is in English and Filipino
- [ ] When the lock is off for this PC the screens run in an ordinary window

#### P2-20 Ways out of the lock
Owner: windows-builder | Rules: 10 | High-risk: yes | Size: M | Depends on: P2-08, P2-19 | Status: not started
- [ ] The staff code, checked by the server, unlocks; 5 wrong tries then a wait
- [ ] The recovery code works with no server at all, also right after boot; only its salted slow hash is in the image
- [ ] A seat can be set to lock off, lock on, or follow the image; a trial release frees the PC after N minutes and says so on screen
- [ ] Stopping the service on purpose closes the window; a crash of the service or window does not unlock
- [ ] An administrator account is never locked, so maintenance mode of the image is not blocked
- [ ] Each way out is a numbered step in the trial checklist; Safe Mode is not counted as one

#### P2-21 Commands on the PC
Owner: windows-builder | Rules: 1 | High-risk: yes | Size: S | Depends on: P2-13, P2-19 | Status: not started
- [ ] Message, restart and shut down come only over the server connection, never from the window
- [ ] An expired or repeated command id is ignored; the result is reported
- [ ] Restart and shutdown use fixed Windows calls; no text from the server is run
- [ ] In development they only log

#### P2-22 Put the client into the diskless image, update and remove it
Owner: windows-builder | Rules: none | High-risk: yes | Size: L | Depends on: P2-18, P2-20 | Status: not started
- [ ] One administrator script, run in maintenance mode, installs into Program Files with read-only rights for the guest, registers the service with automatic recovery and writes server address, setup key, guest account and lock default
- [ ] It creates nothing that identifies one PC (no key, id or name), so every PC booting the image is told apart by its hardware
- [ ] It generates the recovery code, shows it once and stores only its hash; the lock stays off unless asked for
- [ ] Running it again updates the client and keeps the settings; one script removes everything it added
- [ ] It warns clearly when the guest account is an administrator, and refuses Entra ID accounts
- [ ] Uses no feature of a particular diskless product; the steps are written in product-neutral words

#### P2-23 Web: hosts, groups and PC settings
Owner: web-builder | Rules: 10 | High-risk: no | Size: M | Depends on: P2-07, P2-08 | Status: not started
- [ ] Manage host groups and stations, including each seat's lock switch and trial release
- [ ] Set guest sign-in, offline timeout and staff unlock code
- [ ] Actions the operator may not do are hidden; texts in English and Filipino

#### P2-24 Web: members
Owner: web-builder | Rules: 10 | High-risk: yes | Size: M | Depends on: P2-09 | Status: not started
- [ ] List and search, create with the consent tick, reset password, disable and enable
- [ ] Temporary password fields do not replace the operator's saved browser login
- [ ] Actions the operator may not do are hidden; texts in English and Filipino

#### P2-25 Web: live map
Owner: web-builder | Rules: 1, 10 | High-risk: no | Size: L | Depends on: P2-14 | Status: not started
- [ ] Shows a layout, or a numbered grid without one, with status by colour **and** text or icon, user and time used
- [ ] Updates over the live connection; reloads the map after reconnecting; shows when it is out of date
- [ ] A revoked operator session signs out at once
- [ ] The live connection does not count as user activity for idle sign-out
- [ ] Smooth with 200 stations; usable on a 360 px wide screen

#### P2-26 Web: seat actions
Owner: web-builder | Rules: 10, 11 | High-risk: no | Size: M | Depends on: P2-13, P2-15, P2-24, P2-25 | Status: not started
- [ ] Sign in member or guest, sign out, lock, unlock, message, restart, shut down, wake, maintenance from a seat
- [ ] Sign out, restart, shut down and maintenance ask to confirm; a button cannot be double submitted
- [ ] Refusals (offline, in use, expired) are explained in the operator's language
- [ ] Only permitted actions are shown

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
Owner: test-engineer | Rules: 1 | High-risk: no | Size: M | Depends on: P2-10, P2-11 | Status: not started
- [ ] `tools/simulator` registers N fake PCs, proves identity both ways, heartbeats, signs in and out, reboots and answers commands
- [ ] 200 PCs booting at once, then 10 minutes, then an API restart: no refused manager and map updates under 1 s; numbers are recorded
- [ ] CI runs the Windows shared connection against the real server

#### P2-31 API and connection acceptance tests
Owner: test-engineer | Rules: 1, 10, 11 | High-risk: no | Size: L | Depends on: P2-12, P2-13, P2-14, P2-15 | Status: not started
- [ ] Written from this plan and the contract, not from the builders' code
- [ ] Every Phase 2 endpoint has allowed, denied and other-branch cases; every audience is refused on the others' routes
- [ ] Impersonation is covered: wrong or revoked setup key, copied identifiers while the real PC is connected, TPM PC offering hardware identity
- [ ] Named tests exist for rules 1, 10 and 11, for example `rule-11 a server restart keeps an active session`
- [ ] Races are covered: two sign-ins for one member, two for one PC, revoke during sign-in

#### P2-32 Web end-to-end tests
Owner: test-engineer | Rules: 10 | High-risk: no | Size: M | Depends on: P2-23, P2-24, P2-26, P2-27, P2-30, P2-36 | Status: not started
- [ ] Approve a simulated PC, add a member, sign in from the simulator, see the map change, run each seat action
- [ ] A cashier without `devices.manage` cannot approve or revoke

#### P2-33 Documentation, PC trial checklist and phase demo
Owner: lead-architect | Rules: none | High-risk: no | Depends on: P2-15, P2-21, P2-22, P2-26, P2-31, P2-32 | Size: M | Status: not started
- [ ] Trial checklist for the spare PC: each way out first with the trial release on; reboot twice; two PCs from one image; update the image; wake from off into network boot; pipe checks with a second account and a second computer
- [ ] Demo script for the goal in 13; install guide covers the image, the setup key, the recovery code and the Wake-on-LAN sender
- [ ] Architecture documents, KNOWN-PROBLEMS, PRE-LAUNCH and the wiki match what was built
- [ ] The human has run the checklist and approved the demo

#### P2-34 Spike: can a diskless PC keep a TPM identity?
Owner: windows-builder, run by the human on the spare PC | Rules: none | High-risk: yes | Size: M | Depends on: H1, H4 | Status: not started
- [ ] A probe that changes nothing lasting (no TPM clear, no ownership change, nothing stored in the TPM) reports TPM presence and version, board UUID and serial, boot MAC and computer name
- [ ] As LocalSystem, run before and after a reboot: whether a key created through the Windows TPM key provider survives (expected: no), whether a TPM primary key created from a fixed template is the same, and whether the endorsement public key can be read
- [ ] If a second PC can boot the image, its values are shown to differ
- [ ] ADR 0023 is updated with the results and the chosen method. Pass: the same TPM key after reboot, different per PC, private part not exportable. Otherwise the named fallback is used, and any stronger TPM route (credential activation) is a new, separately sized task
- [ ] No third-party library is added without the human's approval

#### P2-35 PC authentication and revocation
Owner: backend-builder | Rules: 10 | High-risk: yes | Size: M | Depends on: P2-06 | Status: not started
- [ ] A token is issued only for an approved device: a correct signature over a fresh, single-use challenge (TPM), or a live setup key with matching identifiers (hardware)
- [ ] It lasts 10 minutes at most and is kept nowhere by the server
- [ ] Every device request checks the device row, so a revoked PC is refused on its next request
- [ ] Revoking ends the seat's session, needs `devices.manage` in the station's branch, and is audited

#### P2-36 Web: new PCs and PC identity
Owner: web-builder | Rules: 10 | High-risk: yes | Size: M | Depends on: P2-06, P2-35 | Status: not started
- [ ] A "New PCs" list with pairing number, name, MAC and IP; approve to a station, reject, or replace a station's hardware
- [ ] Create a setup key (shown once) and revoke one; revoke a PC with a confirmation
- [ ] Shows weak identity, duplicate connection and client version per PC
- [ ] Actions the operator may not do are hidden; texts in English and Filipino

<!-- TASKS:END -->

## Risks in this phase

| Risk | Effect | Reduction |
|---|---|---|
| The TPM spike fails | Weak identity: someone with the setup key and a PC's MAC and board ID can pose as that PC while it is off | Staff approval, duplicate flag, revoke; nothing sensitive is sent to a PC |
| Customers are administrators on the PC (common in clubs, for games) | Lock can be removed and the image read | Q38; guest must be a standard account |
| A bad image locks every PC | Club stops | Lock off by default; per-seat switch; recovery code; go back to the previous image |
| Old image still running after a server update | PCs refused | Version shown on the map; additive changes only |
| The lock is easy to escape (Ctrl+Alt+Del, Task Manager) | Free play | Accepted until Phase 6; the map still shows the seat |
| The diskless server or network fails | PCs freeze; nothing the client can do | Sessions end on the server; outside this product |
| Public name points to a private address | Router blocks it, or the name is not found without internet | H6; test before relying on it |
| Wake-on-LAN depends on hardware, BIOS and network boot order | A PC does not wake or boot | H4; "sent" is all the server claims |
| Spec 4.3 client auto-update cannot persist on a diskless PC | Updates are image edits | Rethink in Phase 6 |
