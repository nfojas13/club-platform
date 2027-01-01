# 13 - Phase 2 task breakdown (Hosts and sessions)

Status: **approved by the human on 2026-12-28**. No Phase 2 code, contract or migration
exists yet. Changed by the human the same day: a PC is identified by its MAC address, so the TPM spike
(P2-34) and every TPM path are gone. The number P2-34 is not reused. Also changed the same day: the client
finds the server itself and a new PC is added automatically, with no staff approval.

**Goal of the phase demo:** boot the spare diskless PC from the image; with nothing typed on it, it finds the
server and appears on the live map with a name and number. Rename it. Reboot it: it is the same seat again.
A member signs in and the map shows who and for how long. Staff send a message, lock and unlock the screen,
and sign the member out. A guest signs in; turn guest sign-in off and the guest button is gone. **Stop the
server** (do not pull the cable: a diskless PC cannot run without its network): the PC locks after 3 minutes;
start it again and the session carries on. Put the PC in maintenance, shut it down and wake it from the map,
so that it boots from the network. Block it: it cannot come back until allowed again. Remove it: it leaves the
map and stays away after a reboot. Get out of the lock screen with the staff code, and with the recovery code
while the server is stopped.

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
| Finding the server | The client asks the network at each start; otherwise it uses the server's name, or a fixed address in the image. It accepts a server only with a valid certificate for that name **and** proof that it knows the setup key | [ADR 0023](../adr/0023-device-identity-and-enrollment.md), 0025 |
| PC identity | The MAC address of the network adapter the PC uses to reach the server | ADR 0023 |
| Adding PCs | A new MAC is added by itself: seat, name and number, in the branch of the setup key. Staff rename, renumber, replace, block or remove afterwards. A blocked or removed PC cannot add itself again | ADR 0023 |
| Image | Holds only the setup code (server name and setup key; assume customers can read it), an optional fixed server address, the hash of a recovery code, the guest account name and the lock default | ADR 0023, 0026 |
| Session time | Server and database clock only. The PC shows a count from server times | [ADR 0024](../adr/0024-session-authority-offline-and-restart.md) |
| PC control | The server sends the whole state of the seat; only message, restart and shut down are one-off commands | ADR 0024 |
| Lost server | PC locks after 180 s. Server marks the session pending after 30 s. A **reboot or a restart of the client service ends the session** | ADR 0024 |
| LAN helper | A small container on the server's own network answers the discovery question and sends Wake-on-LAN packets; a woken PC boots from the network | [ADR 0025](../adr/0025-wake-on-lan-sender.md) |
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
| 1 | P2-01, P2-02 | P2-03 | | | |
| 2 | | P2-04, P2-05, P2-37 | P2-16, P2-17 | | |
| 3 | P2-28 (when unblocked) | P2-06, P2-09 | P2-18 | | |
| 4 | | P2-35, P2-07, P2-08, P2-29 | P2-19 | P2-24 | |
| 5 | | P2-10, P2-38, P2-39, P2-11, P2-14 | P2-20 | P2-23 | |
| 6 | | P2-12, P2-13 | P2-22 | P2-36, P2-25 | P2-30 |
| 7 | | P2-15 | P2-21 | P2-27 | |
| 8 | | | | P2-26 | P2-31 |
| 9 | | | | | P2-32 |
| 10 | P2-33 | | | | |

P2-22 (putting the client into the image) is needed before the first trial on the spare PC. Nobody runs the
lock on a PC before P2-20 (way out) is reviewed.

## Human tasks

| # | Task | Needed for |
|---|---|---|
| H1 | Approve this plan and the four ADRs (done 2026-12-28) | wave 1 |
| H2 | Buy the domain. Choose the name for the server, for example `club.yourdomain` | P2-28 |
| H3 | Choose a DNS provider that has an API, approve the extra Caddy module download, and create the API token yourself (never paste it into a chat) | P2-28 |
| H4 | Spare PC (diskless): in maintenance mode, add a local administrator and a standard "guest" account to the image; switch on Wake-on-LAN and set network boot in BIOS; keep a copy or restore point of the image before every trial | P2-22, P2-20 |
| H5 | Get the Linux box, install Linux and Docker, give it a fixed address, and let the discovery port (UDP) through its firewall | demo (discovery, Wake-on-LAN and the real certificate) |
| H6 | Network: keep the PCs on the same network segment as the server. A local DNS entry for the server's name is needed for phones and browsers, and for PCs on another segment; check that a public name pointing to a private address is not blocked | P2-28 |
| H7 | Run the PC trial checklist on the spare PC, then the phase demo | end of phase |
| H8 | Use made-up members only until backups exist | all of Phase 2 |

## Tasks

<!-- TASKS:BEGIN (this block is copied into docs/PLAN.md; keep both the same) -->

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
Owner: backend-builder | Rules: 10 | High-risk: yes | Size: S | Depends on: none | Status: in progress
- [ ] Tried from Windows PowerShell 5.1 with the body as a string and as UTF-8 bytes, with ASCII and non-ASCII passwords, against a password set in the browser; the cause is written down, or what was tried and that it did not reproduce
- [x] A test shows that a non-browser client sending UTF-8 JSON signs in with a non-ASCII password
- [x] A body that is not valid UTF-8 has a defined, tested answer, or the reason for leaving it is written down
- [x] The demo script stops after a failed sign-in instead of printing four 401 answers
- [x] No password or token is logged while investigating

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
Owner: backend-builder | Rules: 10 | High-risk: yes | Size: M | Depends on: P2-04, P2-35 | Status: in progress
- [x] Guest sign-in on or off, offline timeout (60 to 600 s, default 180), and the staff unlock code per branch
- [x] The code is write-only, at least 8 characters, stored only as a salted slow hash, never sent to a PC and never in logs or the audit
- [x] The server checks a code typed at a known PC, rate limited per PC and audited
- [ ] Changing needs `devices.manage`; PCs get the new settings when connected, or at their next boot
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
Owner: backend-builder | Rules: 1, 10, 11 | High-risk: yes | Size: M | Depends on: P2-35 | Status: not started
- [ ] `/ws/v1/host` accepts only a valid device token; a revoked PC loses its connection within 5 s
- [ ] A heartbeat every 10 s updates `last_seen_at`, name, IP and client version; only the server clock is stored
- [ ] PC connections have their own limits, so 200 PCs reconnecting at once cannot shut managers out; revocation is checked with one query per round, not one per PC
- [ ] Warnings from a PC go to the server log with size and rate limits and no secrets
- [ ] Messages from a PC cannot change anything except what it reports about itself
- [ ] Sockets are limited per source address as well as in total; revoking a setup key closes the sockets that use it at once
- [ ] The client address comes from the trusted proxy only, and 200 PCs reconnecting from one address are all back well within 180 s
- [ ] Rate limiting of the device routes is settled before more device routes are added
- Note (P2-05 review): A heartbeat does not bump `devices.version`.

#### P2-38 One live connection per PC, and boot ids
Owner: backend-builder | Rules: 1, 10, 11 | High-risk: yes | Size: M | Depends on: P2-10 | Status: not started
- [ ] A second connection for one identity is refused while the first still answers, replaces it otherwise, and the seat is flagged "duplicate"
- [ ] The socket and heartbeat boot id must equal the token's; the first authenticate with a new boot id ends the old session (`pc_rebooted`), audited
- [ ] Socket authenticate locks the `devices` row, the same row every session start locks, and compares the boot id with `sessions.boot_id` under that lock. If they differ, the old session ends in that same transaction, before any seat state is sent
- [ ] Seat state never includes a session with another boot id than the socket's
- [ ] A socket counts as live only while a ping answer or heartbeat came within the last 30 s, so a half-open one cannot keep a restarted PC out for longer
- [ ] A refused or replaced socket never changes the session or `last_seen_at`, also with messages already on their way
- [ ] Tests: a new boot id while the session is active and while it is pending; a crash between authenticate and seat state; a late heartbeat and close of a replaced socket; a half-open socket past 30 s
- [ ] `LiveHosts` connected, heard and disconnected require a unique socket id (not optional), so a late call of an old socket never touches the entry of a newer one
- [ ] `connected()` is never called for an older socket after a newer one of the same PC; tested with two sockets that authenticate at the same moment

#### P2-39 Seat state and settings sent to the PC
Owner: backend-builder | Rules: 1, 10, 11 | High-risk: yes | Size: M | Depends on: P2-38 | Status: not started
- [ ] On connect and on every change the PC receives the whole seat state, the seat's lock switch and branch settings
- [ ] When staff end a session by disabling the member or resetting the password (P2-09), a connected PC gets the new seat state within 1 s of the commit, and so locks
- [ ] Blocking, removing or replacing a PC (both PCs of a replace) and revoking its setup key close its sockets; `duplicate_device` is decided from real sockets
- [ ] `host.config` (the PC settings) is sent after authentication and on every change; this is also the open part of P2-08
- [ ] A change of `lockMode` or of a trial release is pushed to the connected PC

#### P2-11 Member and guest sign-in from a PC
Owner: backend-builder | Rules: 1, 10, 11 | High-risk: yes | Size: L | Depends on: P2-03, P2-05, P2-08, P2-39, P2-35 | Status: not started
- [ ] Wrong name, wrong password and disabled member give the same answer and similar timing; limits apply per name and PC
- [ ] A temporary password allows only choosing a new one
- [ ] One session per member and per station, also under 20 simultaneous attempts; a member already active elsewhere is refused, and a pending session of theirs is ended and replaced
- [ ] Guest sign-in creates a guest customer and is refused, at the API, when the branch turned it off
- [ ] Refused when the station is in maintenance or retired
- [ ] Sign-out ends the session once; a repeat succeeds without a second event
- [ ] Password tries, change-password included, are limited per name and PC, per name and per source IP, apart from operator sign-ins
- [ ] `/client` routes are served only while the PC's socket is live with the token's boot id (`duplicate_device`, `station_offline`), and flag the seat
- [ ] The per-address password delay uses the client address from the trusted proxy, so one club is not delayed as a whole
- [ ] Every session start locks the customer row `FOR SHARE` and checks again that the member is active before it inserts the session; tested against a disable and a password reset at the same moment
- [ ] Login and change-password also check, under that lock, that the password hash is still the one they verified; if not, the answer is `invalid_credentials` and no session starts
- [ ] Change-password locks the customer row `FOR UPDATE` from that check to the write, so it never overwrites a reset by staff
- [ ] Every session start locks the `devices` row first, then the customer row; under the device lock it checks that the PC's socket is live with the token's boot id and stores that id in `sessions.boot_id`
- [ ] `/client/me` never includes a session with another boot id than the token's
- [ ] Tests: a sign-in racing with an authenticate of a new boot id, in both orders, leaves no open session with the old id; `/client/me` with an old token shows no session
- [ ] Every session start, and any later move of a session to another station, locks the station row `FOR SHARE` after the `devices` row and before the customer row and any session row. Then, in a new statement (`READ COMMITTED`) and before the insert, it checks again that the station is not retired, still has the same PC, and that the PC is active
- [ ] Test: a session start running at the same moment as a block, a remove and a replace, in both orders, leaves no open session on a blocked, removed or retired seat
- [ ] Retiring a station with an open session is refused; tested against a session start at the same moment, in both orders
- Note (P2-05 review): End a session with `ended_at = greatest(now(), started_at)`, so that a clock step cannot refuse it.

#### P2-12 Lost connections, resume, reboot and server restart
Owner: backend-builder | Rules: 1, 11 | High-risk: yes | Size: M | Depends on: P2-39, P2-11 | Status: not started
- [ ] No heartbeat for 30 s makes the session pending; a return in time with the same boot id (the client service kept running) resumes it
- [ ] A PC that connects with a new boot id ends the old session (`pc_rebooted`), also one that is not pending yet; nothing is resumed after a reboot or after a crash or restart of the client service
- [ ] It ends after the offline timeout, counted from the later of the last heartbeat and the time the API became available again; nothing ends while the API is down
- [ ] A PC returning after more than 15 minutes does not resume (Q36)
- [ ] A PC that reports it signed out, or that the recovery code was used, is audited; such a report can only end a session
- [ ] Running the job twice, or killing it, never ends a session twice or loses an event
- [ ] Tests move a test clock; none of them sleeps for minutes
- [ ] A recovery report without a session id ends nothing
- [ ] A pending session ended by a disable or a password reset is never resumed: the PC that returns gets the seat state without a session
- [ ] Pending returns to active only when the boot ids are equal, by a conditional update that also checks that the session is still pending; if it changes no row, nothing is resumed
- [ ] Tests: a resume racing with the timeout job, a disable and a staff sign-out ends with one outcome and one event; an offline sign-out followed by a service restart is not resumed; a replaced or refused socket resumes nothing
- Note (P2-05 review): End a session with `ended_at = greatest(now(), started_at)`, so that a clock step cannot refuse it.

#### P2-13 Staff seat actions and PC commands
Owner: backend-builder | Rules: 1, 10, 11 | High-risk: yes | Size: L | Depends on: P2-39, P2-11 | Status: not started
- [ ] Staff can sign a member or guest in to an idle, connected PC and sign out any session, also a pending one (`sessions.manage`)
- [ ] Lock and unlock change the seat state, so they survive a reconnect; unlock never opens a PC without a session
- [ ] Message, restart and shut down expire after 30 s and are never delivered later; restart and shut down end the session first
- [ ] Maintenance is refused while someone is signed in
- [ ] Every session start locks the customer row `FOR SHARE` and checks again that the member is active before it inserts the session; tested against a disable and a password reset at the same moment
- [ ] A double submit acts once; every action is audited with who and which PC; `hosts.control` is enforced per branch
- [ ] A staff sign-in locks the `devices` row first, then the customer row; under the device lock it checks that the PC's socket is live and stores that socket's boot id in `sessions.boot_id`
- [ ] Test: a staff sign-in racing with an authenticate of a new boot id, in both orders, leaves no open session with the old id
- [ ] A staff sign-in, and any move of a session to another station by staff, locks the station row `FOR SHARE` after the `devices` row and before the customer row and any session row. Then, in a new statement (`READ COMMITTED`) and before the insert, it checks again that the station is not retired, still has the same PC, and that the PC is active
- [ ] Test: a staff sign-in running at the same moment as a block, a remove and a replace, in both orders, leaves no open session on a blocked, removed or retired seat
- [ ] Retiring a station with an open session is refused, also when it was started by staff; tested against a staff sign-in at the same moment
- Note (P2-05 review): End a session with `ended_at = greatest(now(), started_at)`, so that a clock step cannot refuse it.
- Note (P2-05 review): A message with a control or bidirectional character (also U+061C, U+200E, U+200F, which the contract pattern allows) is `invalid_value`; the database refuses it.

#### P2-14 Live map API and events
Owner: backend-builder | Rules: 1, 10 | High-risk: no | Size: M | Depends on: P2-07, P2-39, P2-11 | Status: not started
- [ ] One call returns every station of the branch with status, user, start time and server time, with no query per station
- [ ] Status (offline, idle, in use, locked, connection lost, maintenance) is calculated, not stored twice
- [ ] Topic `branch:{id}:map` needs `hosts.view` and sends changes within 1 s of the commit
- [ ] A station going offline produces an event although the PC sends nothing
- [ ] The map says when a seat has the lock off or a trial release
- [ ] A session ended by a disable or a password reset (P2-09) sends its map events like any other end, to the branch of the seat, which may not be the member's home branch
- [ ] `station.updated` is published when a station is renamed, moved to another group or retired (`removed: true`), and when its `lockMode` or trial release changes

#### P2-15 LAN helper: Wake-on-LAN
Owner: backend-builder, with lead-architect for `infra` | Rules: 10 | High-risk: yes | Size: M | Depends on: P2-13, P2-37 | Status: not started
- [ ] The LAN helper sends magic packets only when the server asks over a local socket, never because of a network message
- [ ] It sends only magic packets for a MAC address it is given by the server, to the broadcast address of each local network (not Docker's own)
- [ ] The wake command needs `hosts.control`, uses the MAC of that station and is audited; the answer says "sent", not "woken"
- [ ] If the helper is missing, the command fails with a clear code
- [ ] A helper that is missing, hangs, answers nonsense or has no network gives 409 `wake_unavailable` within about 1 s; nothing is recorded, and the same key works once the helper is back
- [ ] The same key sends once, and never inside the database transaction; a failure after the commit marks the command `failed`
- [ ] A helper that was killed works again after its restart, without restarting the API; a socket it cannot open does not stop discovery
- [ ] Production shares the socket in a volume that only `lan-helper` (writable) and `server-api` (read-only) mount; both stay non-root, read-only and without capabilities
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
Owner: windows-builder | Rules: 10 | High-risk: yes | Size: M | Depends on: P2-08, P2-19 | Status: not started
- [ ] The staff code, checked by the server, unlocks; 5 wrong tries then a wait
- [ ] The recovery code works with no server at all, also right after boot; only its salted slow hash is in the image
- [ ] A seat can be set to lock off, lock on, or follow the image; a trial release frees the PC after N minutes and says so on screen
- [ ] Stopping the service on purpose closes the window; a crash of the service or window does not unlock
- [ ] An administrator account is never locked, so maintenance mode of the image is not blocked
- [ ] Each way out is a numbered step in the trial checklist; Safe Mode is not counted as one
- [ ] A clean stop of the service also ends windows left over from an earlier run, even if no new window was ever heard
- [ ] With the lock default off, leftover windows are not ended until the server's config has arrived or the lock is known to be on
- [ ] A second copy of the service, which cannot get the pipe, stops starting windows
- [ ] A window that hangs before its first request is replaced

#### P2-21 Commands on the PC
Owner: windows-builder | Rules: 1 | High-risk: yes | Size: S | Depends on: P2-13, P2-19 | Status: not started
- [ ] Message, restart and shut down come only over the server connection, never from the window
- [ ] An expired or repeated command id is ignored; the result is reported
- [ ] Restart and shutdown use fixed Windows calls; no text from the server is run
- [ ] In development they only log
- [ ] A staff message on an idle PC expires and leaves the screen by itself
- [ ] A staff message comes to the front over a full-screen program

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
Owner: web-builder | Rules: 10 | High-risk: no | Size: M | Depends on: P2-07, P2-08 | Status: not started
- [ ] Manage host groups and stations, including each seat's lock switch and trial release, and choose the group for new PCs
- [ ] Set guest sign-in, offline timeout and staff unlock code
- [ ] Actions the operator may not do are hidden; texts in English and Filipino

#### P2-24 Web: members
Owner: web-builder | Rules: 10 | High-risk: yes | Size: M | Depends on: P2-09 | Status: in progress
- [x] List and search, create with the consent tick, reset password, disable and enable
- [ ] Temporary password fields do not replace the operator's saved browser login
- [x] Actions the operator may not do are hidden; texts in English and Filipino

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
Owner: test-engineer | Rules: 1 | High-risk: no | Size: M | Depends on: P2-39, P2-11 | Status: not started
- [ ] `tools/simulator` adds N fake PCs with different MAC addresses, heartbeats, signs in and out, reboots and answers commands
- [ ] 200 new PCs booting at once, then 10 minutes, then an API restart: no refused manager and map updates under 1 s; numbers are recorded
- [ ] CI runs the Windows shared connection against the real server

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
Owner: web-builder | Rules: 10 | High-risk: yes | Size: M | Depends on: P2-06, P2-07, P2-35 | Status: not started
- [ ] A PC list with number, name, MAC, IP, client version, when it was added and the duplicate flag
- [ ] Rename, renumber, change group, replace, block, allow again and remove, with a confirmation for the last three and replace
- [ ] "Add PCs" creates a setup code (shown once) with the steps for the image, and revokes codes
- [ ] Actions the operator may not do are hidden; texts in English and Filipino

#### P2-37 LAN helper: server discovery
Owner: backend-builder, with lead-architect for `infra` | Rules: none | High-risk: yes | Size: M | Depends on: P2-02 | Status: in progress
- [ ] A separate small process on the host network answers a discovery question with the server's HTTPS port, to the sender only
- [x] It holds no secret and reads nothing else from the network; malformed questions are ignored
- [x] It runs natively in development; the production compose file runs it with no capabilities and a read-only file system
- [x] The install guide names the port

<!-- TASKS:END -->

## Risks in this phase

| Risk | Effect | Reduction |
|---|---|---|
| PCs add themselves and are known by MAC address only | Accepted by the human; see ADR 0023 | Staff see and remove them; revoke the setup code; revisit before billing |
| PCs on another network segment than the server | Discovery does not reach them | The name in the setup code (local DNS) or a fixed address in the image |
| A PC reaches the server through another adapter | It shows as a new PC and may not wake | One wired connection per PC; "replace hardware" |
| Customers are administrators on the PC (common in clubs, for games) | Lock can be removed and the image read | Q38; guest must be a standard account |
| A bad image locks every PC | Club stops | Lock off by default; per-seat switch; recovery code; go back to the previous image |
| Old image still running after a server update | PCs refused | Version shown on the map; additive changes only |
| The lock is easy to escape (Ctrl+Alt+Del, Task Manager) | Free play | Accepted until Phase 6; the map still shows the seat |
| The diskless server or network fails | PCs freeze; nothing the client can do | Sessions end on the server; outside this product |
| Public name points to a private address | Router blocks it for phones and browsers; PCs use discovery | H6; test before relying on it |
| Wake-on-LAN depends on hardware, BIOS and network boot order | A PC does not wake or boot | H4; "sent" is all the server claims |
| Spec 4.3 client auto-update cannot persist on a diskless PC | Updates are image edits | Rethink in Phase 6 |
