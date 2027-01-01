# 0027 - Phase 2 contract: audiences, written forms and older PC images

- Status: Accepted
- Date: 2026-12-28

## Context
P2-01 and P2-02 put Phase 2 into the contract. ADRs 0023 to 0025 leave open how a PC and its user are
authenticated on each route, the exact discovery, setup code and proof formats, what an older PC image may
rely on, and how the server lives with operations it does not serve yet.

## Decision
**Audiences.** Every operation declares `x-public`, `x-any-operator`, `x-required-permission` or `x-device`.
Only a device operation may name the `DeviceBearer` scheme, and it names nothing else; the generator refuses
the rest. The server reads `x-device` and, once a device route is built, the tests over every operation check that
an operator token gets 401 there. There is no route mark for a PC yet, so a route for a device operation stops the
start; P2-35 adds the mark, the token check and the reverse test (a device token on operator routes).

**What a device token is bound to.** The device, its branch, the setup key and the boot id.
- The key must be of the device's branch, else `device_unknown`. `hello` for a MAC address active in another branch
  answers `device_other_branch`; a PC is never moved by what it sends.
- Revoking a setup key stops its tokens at once and closes the sockets that use them.
- The boot id is new at every start of the client service (ADR 0024). The one in the token is
  authoritative. While a PC's socket is live with one boot id, token requests and
  `/client` calls of another answer `duplicate_device` and the seat is flagged. `/client` calls need the live socket
  of their own boot id, so a token of an earlier start is of no use.
- The old session ends (`pc_rebooted`, audited) at the first accepted socket authenticate with a new boot id, not at
  the token request, which anyone with the setup key can make.

**The server proof does not stop a relay.** A server in the middle can pass the client's question on to the real
server and pass the proof back. **The certificate is the only defence against that.** So the client follows no
redirect, checks the certificate and the proof again on every new connection, and sends the setup key, a token or a
password only to the endpoint that passed both. The proof format is not changed.

**Guessing limits.** Passwords: per name and PC, per name, per source IP. Staff code: per PC and per branch. New PCs:
250 per branch in 10 minutes, and 500 active PCs per branch (ADR 0023). The numbers are in the operation descriptions and are configuration.

**Member temporary passwords do not expire** (operator ones do). They still must be changed at the first sign-in.

**A password reset by staff signs the member out** (human, 2026-12-29). Their session that has not ended ends in the
same transaction with the reason `password_reset`, as a disable ends it with `member_disabled`. Reset and disable
lock the customer row for update. So every session start locks that row `FOR SHARE` and checks the status again
before it inserts; a start with a password also checks that the hash is still the one it verified, because
hashing happens before the lock. Otherwise a sign-in under way could outlive the reset. The new end reason goes
only to the manager apps; a PC just gets a seat state without a session.

**Opening a PC.** `lock_off` and the trial release need `devices.manage` as well, and the live map shows them.

**Members are the club's, not a branch's** (decided by the human, 2026-12-28). `customers.view` or
`customers.manage` held in any branch is enough to view, edit, reset the password of, disable and enable any
member. The operations stay `branch-filtered` (held in at least one branch), but another home branch does not
answer 404. Every change is audited with the operator, the member's home branch as the entry's branch, and
the branches the operator holds the permission in (`actorBranchIds`). Creating a member needs the permission
in the home branch given.

**Accepted consequence:** staff of one branch can reset any member's password, and so sign in as that member.
To be looked at again before billing (Phase 3), when an account holds money.

**No customer token in Phase 2.** `/client/*` uses the device token and acts only on the seat of that PC.
Sign-out names the session, so a late report cannot end the next one. A session started by
staff would never have had a session token. A customer audience comes
with the first thing a customer may do that the PC itself may not (spending, Phase 3).

**Temporary passwords.** Login answers `password_change_required` and starts nothing;
`/client/change-password` sends the old and new password and signs in.

**A command that expires after the commit (2027-01-01).** `CommandStatus` has `expired` beside `applied` and
`sent`: a message, restart or shutdown was recorded, but the PC was lost before it could be handed over. It is a
200, not a 409 `station_offline`: a 409 means that nothing happened, while here the command is recorded, the key is used
and a restart or shutdown has already ended the session, which stays ended.
- The stored first answer is written in the transaction, before the sending, so it says `sent`. A replay of it reads
  the command's record and answers `expired` if that says so; `done`, `duplicate` and `failed` still answer `sent`.
  `expired` reported by the PC counts as well. A replay never sends.
- A replay says `sent` until the record says `expired`: between the commit and the record, and for good if
  storing `expired` failed or the process stopped first. A replayed `sent` therefore does not say that the
  command was handed over, only that it was recorded.
- Trying again is a new action with a new key. Wake never answers `expired` (ADR 0025).

**Written forms.** A MAC address is `aa:bb:cc:dd:ee:ff`. The setup code is
`CLUB1:<server name>[:<port>]:<key>`, the key being 32 random bytes in base64url. Discovery is one JSON
object per UDP datagram to port 47810. The server stores only SHA-256(key); the key id is the first 16 hex
digits of SHA-256 of that, and the proof is HMAC-SHA-256 with SHA-256(key) as the HMAC key over
`club-server-proof-v1`, the nonce and the key id, one per line.

**Secrets.** The setup key is returned once, when made, and that operation takes no `Idempotency-Key`, so it is
never kept in the idempotency store. At most two live keys per branch make a doubled request visible.
`createDeviceToken` writes no audit entry: every PC asks every few minutes and nothing changes.

**Older PC images (v1).**
- The server only adds: optional fields, new message and event types. A PC ignores fields and types it does
  not know.
- Lists of values that a PC reads (command, lock switch, customer kind) do not grow. A new command is a new
  event type.
- The PC sends its client version at hello, token and on the socket. A server that no longer works with it
  answers `client_too_old` (HTTP 403; on the socket `connection.error` and close 4426). The PC says so on
  screen and keeps its lock. The minimum is raised only for a change that cannot be made by adding.

**Contract before code.** `apps/server/src/auth/permissions/planned-operations.ts` lists the operations that
have no route yet. The start-up check and the tests over every operation leave them out. A route for a listed
operation stops the start, so the task that builds it removes the line, and its access tests apply again. The list must be empty when Phase 2 ends.

## Alternatives
- **A session token for the customer:** see above.
- **A marker in the contract for unbuilt operations:** builders may not edit the contract, so it would go stale.
- **Merge contract and code together:** against contracts first, and one branch for all of Phase 2.
- **Server name and key as two settings in the image:** two things to copy and mistype instead of one.

## Consequences
- Whoever holds a PC's device token can end its session and try passwords at its seat, within the limits.
- A leaked database gives the proof keys; a false server still needs a certificate for the server's name.
- The access matrix's "other branches are left out" and 404 rules do not fit the member operations. P2-09
  changes that deliberately, for these operations only.
