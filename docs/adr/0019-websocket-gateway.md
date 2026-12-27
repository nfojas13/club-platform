# 0019 - The manager WebSocket gateway

- Status: Accepted (human, 2026-12-24), including the connection limits and per-socket freshness rules added afterwards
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

`branch:{id}:map`, `:payments` and `tournament:{id}` arrive with their features. A topic is accepted only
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
  subscribed to its topic. Messages carry ids and versions only.
- A notification sent while the API is not listening is lost. That is safe: sockets are then closed or
  new, and clients refetch over REST after subscribing. If the `LISTEN` connection drops, close every
  socket with 1013 until it is back.
- Redis is not used here, so Redis being down changes nothing.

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
  all receive every notification.
- Events stop while the worker is down, and clients cannot tell. REST stays correct.
- 02 shows PostgreSQL `NOTIFY` between worker and API instead of Redis pub/sub.
