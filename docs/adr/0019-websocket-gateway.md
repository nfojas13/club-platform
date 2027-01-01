# 0019 - The manager WebSocket gateway

- Status: Accepted (human, 2026-12-24), including the connection limits and per-socket freshness rules added afterwards.
  Amended 2026-12-31 for the live map (P2-14)
- Date: 2026-12-24
- Task: P1-21. Builds on 0006, 0012 and 0017.

## Context
The sockets live in the API process. The outbox dispatcher runs in the worker. A revoked session must
lose its socket within 5 seconds, however it was revoked: several service paths, database triggers
(disable, password reset) and plain expiry, which writes nothing.

## Decision

### Messages
As in `packages/contracts` (README, "WebSocket protocol"): `authenticate`, `subscribe` (replaces the
whole set), `heartbeat`, and the server events. Limits and close codes are `SOCKET_LIMITS` and
`SOCKET_CLOSE`.

### Server
- The `ws` library on the HTTP server's `upgrade` event, without `@nestjs/websockets`. The global
  permission guard does not cover it, so the gateway does its own checks. Path exactly
  `/ws/v1/manager`, no query string.
- One socket's messages are handled one at a time. Frames are never logged (they carry tokens).

### Authentication and token expiry
- `authenticate` is checked like an HTTP request: the token's signature and expiry, then
  `PermissionService.loadFor` (operator active, session live, `auth_version` equal). A token limited to
  a password change, or a required or expired temporary password, closes with 4403.
- The socket is trusted until the token's `exp`. The client sends `authenticate` again with a new token
  of the **same operator and session**; anything else closes with 4401. A socket does not extend a session.

### Topics
| Topic | Permission (same as REST) | Events in Phase 1 |
| --- | --- | --- |
| `branch:{branchId}` | `branches.view` in that branch (`GET /branches/{branchId}`) | `branch.updated` |

`branch:{id}:map` arrives with P2-14 (see "Live map events"), `:payments` and `tournament:{id}` with their features. A topic is accepted only
if it has this exact form, the branch exists and the snapshot has the key for it. Every other case gets
the same `topic_unavailable`, so nothing tells whether a branch exists.

`operator_session.revoked` needs no topic. It goes only to the sockets of that session.

### Connection limits
Added 2026-12-24 after the security audit (M2): with only the global cap of 50 unauthenticated sockets,
one host without credentials could keep every manager out. Values are in `SOCKET_LIMITS`.

- **Client address:** the same result as HTTP's `req.ip` for the same `TRUST_PROXY` (production is behind
  Caddy), keyed like the login throttle (IPv4 per address, IPv6 by /64). Upgrade requests do not pass
  through Express, so the gateway applies the configured trust rule itself; it does not parse
  `X-Forwarded-For` in a second way.
- **Per address:** 20 unauthenticated sockets, and upgrade requests in a bucket of 60 refilled at 2 per
  second (429 before the handshake). Every upgrade request for the socket path counts, also a refused one.
  The bucket table is in memory: full buckets are dropped, and it holds at most 10,000 addresses, beyond
  which the oldest is evicted (a new address is never refused because the table is full).
- **All addresses:** 200 unauthenticated sockets (was 50), so one address takes at most a tenth.
- **Per operator:** 20 sockets over all sessions, so that signing in again and again cannot take the 500.
- Numbers allow for many operators behind one address: an authenticated socket no longer counts against
  the address, so only sockets that are connecting at the same moment do, and all of them reconnect with
  backoff after a restart.

### Revocation and permission changes: the API checks the database itself
- Each session (and token version) is read again with `loadFor` 2 seconds after its previous read
  began, longest waiting first, and every subscription of its sockets is checked again. Each read runs on
  its own, so one slow read does not hold back the result of another.
- At most 5 reads hold a slot. A read still running after 500 ms gives up its slot, so hung reads do not
  block the others; at most 25 reads are waited for at once. A read is waited for at most 2.5 seconds.
  The gateway does not cancel a read it gave up on. That read keeps its pool connection and is no longer
  counted among the 25. All of the gateway's database reads together hold at most the pool size less 3
  connections (P1-37); a further read waits for one no longer than the gateway waits for the read, or the connect
  timeout if that is shorter. The pool's statement timeout ends a query that PostgreSQL is still running; a query that is never answered (a
  half-open connection) is given up by the client 5 seconds later.
- Session revoked: send `operator_session.revoked` with the stored reason, then close 4401. Expired
  session, other `auth_version` or disabled operator: close 4401. Password change now required: 4403.
  A topic no longer allowed: drop it and send `subscription.updated` without `requestId`.
- **Fail closed, per socket:** a socket is trusted for 4 seconds from the start of its last good read,
  by a timer of its own that fires even while the next read hangs. When it expires, or a read fails or
  takes more than 2.5 seconds, the sockets of that session close with 1013. So revocation takes at most
  about 4 seconds, and nothing has to be published by the code that revokes.
- An `authenticate` or `subscribe` whose reads take more than 2 seconds also closes the socket with 1013.
- **Fail closed, whole gateway:** the database is pinged every second. When neither a ping nor a session
  read has been answered for 4 seconds (counted from when the answered question was asked), every socket
  is closed with 1013 and new ones are refused until the database answers again.

Known limits, all on the side of closing:
- A session whose reads take about 2 seconds or more is closed, although the database is up and a read
  is waited for 2.5 seconds: the next read cannot finish within the 4 seconds. The client reconnects and may be closed again.
- A database that answers the ping but fails access reads never marks the gateway stale. Sockets are
  still closed session by session, and `authenticate` fails, but upgrades are still accepted and clients
  keep reconnecting; only the per-session warning in the log shows it.
- With more than 25 sessions whose reads hang, healthy sessions can be read too late and be closed.

### Outbox events: worker to API by PostgreSQL `NOTIFY`
- `branch.updated` is published by the organization service in the transaction of each branch update or
  archive (payload `branchId`, `version`).
- A worker consumer named `realtime` turns known event types into the contract message (same id as the
  outbox event) and calls `pg_notify('club_realtime', ...)`. It ignores other types.
- The API holds one `LISTEN` connection, validates each notification and sends it to the sockets
  subscribed to its topic. These messages carry ids and versions only.
- A notification sent while the API is not listening is lost. That is safe: sockets are then closed or
  new, and clients refetch over REST after subscribing. If the `LISTEN` connection drops, close every
  socket with 1013 until it is back.
- Redis is not used here, so Redis being down changes nothing.

### Live map events: database to API, without the outbox
Added 2026-12-31 for P2-14; the route was decided by the human that day. Only the API process knows which PCs
are connected (`LiveHosts`), and the status depends on it; the dispatcher polls once a second, so it cannot keep
"within 1 s of the commit"; and the map must not freeze when the worker is down. `branch.updated` stays on the
outbox.

**A signal says which seat to read again, never what changed.** The API reads the seat and sends its whole state,
so a doubled, forged or late signal does no harm.

**Triggers send the signal**, not `pg_notify` calls in the services. About 20 statements in eight files of `src/db`
change what the map shows; one forgotten call, now or in Phase 3, is a seat that silently stays wrong. A trigger
also covers changes made outside the services. PostgreSQL delivers a notification only after the commit, never
after a rollback, and drops identical ones of one transaction.

Migration `0015_live_map_signals`, written by the builder: one function per table, which calls
`pg_notify('club_map', '{"branchId","stationId"[,"sessionId"]}')`, and these AFTER ... FOR EACH ROW triggers.

| Trigger on | Fires when | Seat signalled |
| --- | --- | --- |
| `stations` | INSERT; UPDATE when the row differs | itself |
| `sessions` | INSERT; UPDATE when `status`, `station_id` or `version` differs | `station_id`, with `sessionId`; after a move the old seat too |
| `hosts` | INSERT, DELETE; UPDATE when `device_id` differs | `station_id` (of OLD for DELETE) |
| `devices` | UPDATE when `status`, `client_version` or `duplicate_seen_at` differs | that of its `hosts` row, if any |
| `customers` | UPDATE when `display_name` differs | that of the open session, if any, without `sessionId` |

- The conditions are in `WHEN (... IS DISTINCT FROM ...)`, so a heartbeat (`last_seen_at`) sends nothing.
- SECURITY INVOKER, `search_path = pg_catalog`, `club_app_lock_function`, ENABLE ALWAYS, and registered in
  `src/db/guards.ts` (functions and triggers): the lint allows them only then, and the server does not start
  without them. A lost trigger would otherwise go unnoticed.
- The lookup in the `customers` trigger misses no session: a start locks the member's row FOR SHARE, so it and a
  rename wait for each other. It needs READ COMMITTED, which every writer uses.

| Change | Caught by |
| --- | --- |
| Session started (PC, guest, change-password, staff) | `sessions` INSERT |
| Session pending, resumed, or ended for any reason: sign-out, staff, restart, lost connection, reboot, sign-in elsewhere, recovery code, member disabled, password reset, PC blocked or removed | `sessions` UPDATE. The branch is that of the session's row, so of the seat, not the member's home branch |
| Seat renamed, renumbered, moved to another group, retired; `lockMode`, trial release, maintenance, staff lock | `stations` UPDATE |
| PC added by itself | `stations` and `hosts` INSERT |
| PC blocked, allowed again, new client version, duplicate refused | `devices` UPDATE |
| PC removed or replaced | `hosts`, and `stations` if the seat is retired |
| Member's display name | `customers` UPDATE |
| Later: seat moved (Phase 3) | `sessions` UPDATE, both seats |

Not signalled, because the map does not show it: a renamed host group (`LiveStation` has only its id), layouts,
PC settings, a branch. Seats are never deleted, only retired; a signal whose seat has no row is logged and dropped.

**Changes that no commit makes** come from the API itself, as signals that name a device:
- `LiveHosts` reports a PC when what `answers()` says of it changes: at once in `connected` and `disconnected`,
  and by a check every 500 ms, which finds a socket that went silent (30 s) without closing, or answers again.
- A duplicate flag lasts 10 minutes. The read also returns the time left, and the API sets one timer per seat to
  read it again then. Every read, a `GET` included, sets that timer anew.
- A PC that drops during a session stays `in_use` until the session is pending (30 s), which is a commit.

**Reading: one reader for the whole API process**, for events and `GET .../live-map` alike (module `live-map`).
- It works in rounds, one at a time: one read-only REPEATABLE READ transaction for all seats, devices, sessions
  and whole branches asked for since the last round began, by the same SQL. Never a query per seat.
- A signal or `GET` that comes during a round belongs to the next. A round starts at once when none runs, but
  not within 200 ms of the start of the last one.
- When the rows are back, `LiveHosts` is asked, the status calculated (a pure function, with the precedence of the
  contract) and everything sent, without an `await` in between.
- So each round is at least as new as the one before, and an older state can never follow a newer one.
- `occurredAt` and the map's `serverTime` are the same thing: the database clock (`clock_timestamp()`) of the
  round, in milliseconds, and at least 1 ms after the previous round's. Clients can therefore compare the two. If
  the database clock is more than 1 s behind the last stamp, the map's subscribers are closed with 1013 and
  the stamps start again from that clock.
- Nothing is left out for being "the same as last sent": a `GET` may have shown one client a state in between.
- A signal for a branch whose map nobody is subscribed to is dropped (one that names a device, after the read). A client subscribes first, then fetches the
  map, then applies events with a later `occurredAt`.

**Messages**, on `branch:{seat's branch}:map`:
- `station.updated` for every seat signalled. A retired seat has `removed: true`, built from its row.
- `session.updated` as well for every `sessionId` signalled, with every field that has a value: the contract
  puts it on this topic, and only it says why a session ended. It has the state at the time of the read, so a
  session that began and ended between two rounds is sent once, as ended.
- Each has a new UUIDv7 id, the same for all sockets. There is no event row behind it, and repeats have other ids:
  clients go by `occurredAt` (seat) and `version` (session), not by id.

**Load.** 200 PCs that reconnect at once make a few rounds, at most 5 a second on one connection, and under 0.2 MB
per manager socket, well under `maxBufferedBytes`. Transactions that notify commit one after the other
in PostgreSQL; that does not matter at a club's rate, but **Phase 3 billing must not change `sessions.version`
every minute**, or every tick signals every seat.

**Failure.**
- `LISTEN` lost: as above, every manager socket closes with 1013. The one connection listens on both channels.
  Waiting signals are dropped. `GET` goes on working.
- A round is waited for until it settles, so a slow database is not asked twice. If it fails, its `GET`s fail,
  and its signals go into another round 500 ms later. No round starts before then, so a new `GET` waits up to
  500 ms as well.
- A signal not served 3 s after it came closes the subscribers of that branch's map with 1013: a map that may be
  wrong is not left looking right. An overdue signal that names a PC closes every branch's map: its branch is
  not known until it is read.

**Subscribing.** `branch:{branchId}:map` needs `hosts.view` in that branch (as `GET .../live-map`), and not
`branches.view`. The same function decides at `subscribe` and at every access read, so a removed permission or a
revoked session loses the map within the 4 seconds above. An unknown branch, a missing permission and a
malformed topic stay the same `topic_unavailable`. The Phase 1 branch topic does not include the map.

**The 1 s limit** runs from the commit to the message at the socket. The worst case is one round just missed plus
one's own, so it holds while a round takes under about 400 ms; above that the 3 s rule applies. To prove it:
- Integration test with real PostgreSQL, the API and a subscribed manager socket, and **no worker running**. The
  clock (`performance.now`) starts when the COMMIT of a change returns and stops at the message: under 1,000 ms,
  for one change of every row in the table above, some written directly with SQL to show that no service call is
  needed. A rolled back change sends nothing before the next committed one.
- The same with 200 seats changed in one commit, and from closing a PC's socket to `offline`.
- Unit test of the reader with a read the test holds open: changes meanwhile come in the next round, stamps
  only rise, never two reads at once. Silence and the end of the duplicate flag with a fake clock.

### Origin and proxy
- An upgrade with an `Origin` header that is not in `AUTH_ALLOWED_ORIGINS` gets 403 (an empty list
  refuses all of them). Without the header (native programs) it is allowed: authentication is the token in
  the first message, not a cookie, so this check is only a second line.
- Development: Vite already proxies `/ws` with `ws: true` and keeps the browser's `Origin`. The local
  Caddy proxy already forwards upgrades. Production (P1-35) serves `/ws` and `/api` from the web app's
  address, with TLS.

## Alternatives
- **Redis pub/sub** (as drawn in 02): a new client library and a second thing that can be down. Its loss
  is silent, so revocation would still need the database check. Worth it with several servers, which
  0015 does not plan.
- **Outbox events for revocation**: every revoke path, trigger and expiry would have to publish; one
  missed path leaves a socket open.
- **API polls `outbox_events`, or runs the `realtime` dispatcher itself**: polling needs its own cursor
  and ordering rules; a dispatcher in the API splits outbox delivery and its lag alerts over two processes.
- **Live map through the outbox**, or **`pg_notify` in each service**: see "Live map events".
- **Live map by polling**, as the host socket does every 500 ms: simplest, but it reads every seat twice a second for
  ever, and still needs something to compare with to know what to send.
- **The whole seat in the notification**: the trigger does not know whether the PC is connected, and the limit is
  8,000 bytes.
- **Socket.IO or the Nest gateway layer**: see 0012; more surface than three message types need.

## Consequences
- New server dependency `ws` (and `@types/ws`).
- About three indexed reads per session every 2 seconds, and one ping a second; fine for one club's staff.
- Limits reduce, but do not remove, denial of service: ten addresses (or one attacker with many IPv6
  /64 networks) can still fill the unauthenticated cap, and a hostile device that shares its address
  with managers can block those managers. Both need network access to the server.
- Per-address limits work only if the proxy passes the real client address. If Caddy sees one address
  for everybody (for example through a container gateway), all managers share one budget. P1-35 checks
  this on the production topology; the HTTP login throttle depends on it too.
- One API process is assumed for the connection limits. With several, each checks its own sockets and
  all receive every notification. The live map needs exactly one: another would not know the PCs of the first.
- `branch.updated` stops while the worker is down, and clients cannot tell. REST stays correct. The live map does
  not need the worker.
- A `LISTEN` connection that died silently is found by its check after up to about 4 seconds; map changes in
  that time are late until the sockets close and clients fetch again.
- Every write to `stations`, `sessions`, `hosts`, `devices` and `customers` passes a trigger. An error in one
  would refuse the write, so they do no more than one lookup and `pg_notify`.
- 02 shows PostgreSQL `NOTIFY` from the worker and from triggers to the API, instead of Redis pub/sub.
