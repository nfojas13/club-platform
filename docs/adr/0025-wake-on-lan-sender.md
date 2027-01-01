# 0025 - A LAN helper for Wake-on-LAN and server discovery

- Status: Accepted (2026-12-28), for Phase 2. Discovery added after the human's decision of 2026-12-28 (ADR 0023);
  Wake-on-LAN worked out for P2-15 (2027-01-01)
- Date: 2026-12-28

## Context
Waking a PC means broadcasting a "magic packet" on its network segment. The server runs in Docker on a bridge
network ([ADR 0022](0022-production-stack.md)), from which a broadcast does not reach the club's LAN.

Clients also find the server by a broadcast question (ADR 0023), which a bridge network does not receive.

## Decision
A very small **LAN helper** process of its own, on the Linux server's host network. It does two things:

- answers the discovery question on one UDP port with the server's HTTPS port. It holds no secret; the client
  checks the server itself (ADR 0023);
- sends a magic packet for a given MAC address to the broadcast address of each local network, only when the
  server asks over a unix socket in a shared volume.

No capabilities, read-only file system, non-root.

## Wake-on-LAN in detail (P2-15)

### The local socket
- **Setting:** `LAN_HELPER_SOCKET`, the same name for the helper and the API, optional in both. An absolute path of
  at most 107 bytes; on Windows a pipe name (`\\.\pipe\...`). Anything else stops the start. Without it the helper
  only answers discovery, and the API answers `wake_unavailable`.
- **Messages:** one connection per request; one line of JSON each way, ended by `\n`, at most 200 bytes with it. Strict
  objects: an unknown field or operation is a bad request.

  | Request | Meaning |
  |---|---|
  | `{"v":1,"op":"check"}` | Could a packet be sent now? Sends nothing |
  | `{"v":1,"op":"wake","mac":"00:11:22:aa:bb:cc"}` | Send it. Lower case, not zero, not a group address |

  The reply is `{"v":1,"ok":true}`, or `{"v":1,"ok":false,"error":"bad_request"}` (or `no_network`, `send_failed`).
- The client does not end its side before the reply: it writes the line, reads one line and closes. The helper closes
  after its reply.
- **Limits:** the API gives each call 1 s in all. The helper drops a connection after 2 s or 200 bytes without a
  line, and holds at most 256.
- **Who may connect:** in production only the API container mounts the volume, read-only (that still allows
  connecting). The folder is `0700` for uid 1000, `node`, which both containers run as. Never an abstract socket:
  those belong to the network namespace, here the host's.
- **Start:** the helper binds the discovery port first, then deletes a leftover socket file and listens. A second
  helper fails on the port and never takes the socket. Only a socket is deleted; any other file is an error.
  After a crash the file stays and refuses connections (`ECONNREFUSED`) until the restarted helper replaces it.
- If the socket cannot be opened, the helper logs an error and goes on answering discovery, which PCs need to start.
- The API connects anew for every call, so start and restart order do not matter; there is no `depends_on`.

### The packet
- 102 bytes: six `ff`, then the address 16 times; no password. Once per network, to UDP port 9.
- To the directed broadcast address (for example 192.168.1.255) of every IPv4 network the machine has at that moment.
  `255.255.255.255` would leave by one interface only, which on a machine with several may be the wrong one.
- Left out: loopback, `/31` and `/32`, and Docker's own bridges (`docker0`, `docker_gwbridge`, `br-` and 12 hex digits),
  which would make "sent" true with the network cable out. An address that occurs twice is used once.
- `ok` when at least one send succeeded; `no_network` when there was no address to send to.
- From a UDP socket of its own, opened for the request, never read and then closed. The discovery socket still
  cannot broadcast.
- Nothing about it is configurable.

### The command
- **Order:** the API asks `check`, then runs the usual transaction (command row, audit entry, idempotency key), and
  asks `wake` after the commit. No helper call inside the transaction: it may run again and holds a connection.
- **Refusals**, decided in the transaction in this order, with nothing recorded and the key free for a retry:
  `station_retired`, `branch_already_archived`, `station_has_no_pc`, then `wake_unavailable` (all 409).
- **`wake_unavailable`** means that `check` did not answer `ok`: no setting, no socket file, connection refused, no
  answer in 1 s, an unreadable answer or no network. The log says which; staff see one message.
- **Record:** `host_commands` with status `sent` and no expiry, and the audit entry `station.command_sent` with command
  and device, without the MAC address. The seat and its version do not change, and there is no event.
- If `wake` fails after a good `check`, the row becomes `failed` and a warning is logged. The caller is answered
  `sent`; `expired` is only for message, restart and shutdown (ADR 0027).
- **MAC address:** `devices.mac_address` of the PC on the seat, read in the transaction. Never from the request.
- **Allowed** for a seat in maintenance, locked, or with a session, for a blocked PC (it stays blocked) and for a PC
  that is on, which ignores the packet. It ends no session and takes no row lock.
- **Repeats:** the same key sends once. A new key sends again; there is no rate limit, as it needs
  `hosts.control`, is audited each time and costs one small packet per network.

### Production and development
- A volume `lan_helper_socket` in memory (tmpfs, `0700`, uid and gid 1000, 64 KB), mounted at `/run/club-lan-helper`:
  writable in `lan-helper`, read-only in `server-api`, nowhere else. Tried with Docker on 2027-01-01: a non-root
  helper on the host network without capabilities, a read-only client, and a killed helper.
- **Development on Windows:** helper and API run as ordinary processes and share a named pipe, so real packets go
  out. The setting is commented out in `.env.example`. A named pipe has weaker access rules than the folder above;
  it is for development only.

## Alternatives
- **API or worker on host networking**: gives up the network separation of ADR 0022 for two packets.
- **Discovery by DNS only:** needs a DNS entry on every club network.
- **A PC that is already on sends it**: no extra service, but fails exactly when it is needed most, when the
  club opens and everything is off.
- **Companion on the cashier PC**: not paired until Phase 4, and that PC may be off.
- **Router API**: differs for every router.
- **Redis or HTTP between API and helper:** gives the helper a password, or opens a port on the host network.
- **Sending inside the transaction:** a failure would leave no record, but the code may run twice and a slow helper
  would hold database connections.
- **Sending after the commit without `check`:** a missing helper would be stored as a success, and the retry with the
  same key would repeat it.

## Consequences
- Both work only for PCs on a network segment the server is connected to. Elsewhere PCs find the server by name or
  fixed address, and waking them needs a helper there, later (the Companion is the natural choice).
- The helper is reachable from the club network, on one port.
- **Residual risk of host networking:** a compromised helper can reach what the host itself can: services on
  the host's loopback address and the containers on their bridge networks, among them the API directly
  (past the proxy, so it could forge the client address) and Redis (which asks for a password). The
  missing capabilities, read-only file system, resource limits and absence of secrets reduce the risk; they
  do not remove it.
- Broadcasts cannot be tested with Docker Desktop on Windows; in development the helper runs as an ordinary process.
- PCs need Wake-on-LAN enabled in BIOS and network adapter, and normally a cable. They are diskless, so they
  must also have network boot (PXE or the diskless product's boot ROM) first in the boot order; the diskless
  server does the booting and is not part of this product. Adapter settings that Windows applies at shutdown come
  from the shared image and must suit every network card in the club.
- The MAC used is the one the station is known by (ADR 0023): the adapter the PC reaches the server with. On a
  PC where that is not the adapter that can wake it or boot it, waking does not work.
- A compromised helper can also write to the shared volume, at most 64 KB, and answer falsely; the API reads 200 bytes
  at most and believes only "ok" or not.
- The server can say the packet was sent, never that the PC woke; the map shows that when it connects.
