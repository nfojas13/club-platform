# 0025 - A LAN helper for Wake-on-LAN and server discovery

- Status: Accepted (2026-12-28), for Phase 2. Discovery added after the human's decision of 2026-12-28 (ADR 0023)
- Date: 2026-12-28

## Context
Waking a PC means broadcasting a "magic packet" on its network segment. The server runs in Docker on a bridge
network ([ADR 0022](0022-production-stack.md)), from which a broadcast does not reach the club's LAN.

Clients also find the server by a broadcast question (ADR 0023), which a bridge network does not receive.

## Decision
A very small **LAN helper** process of its own, on the Linux server's host network. It does two things:

- answers the discovery question on one UDP port with the server's HTTPS port. It holds no secret; the client
  checks the server itself (ADR 0023);
- sends a magic packet for a given MAC address to the local broadcast address, only when the server asks over
  a unix socket in a shared volume.

No capabilities, read-only file system, non-root.

## Alternatives
- **API or worker on host networking**: gives up the network separation of ADR 0022 for two packets.
- **Discovery by DNS only:** needs a DNS entry on every club network.
- **A PC that is already on sends it**: no extra service, but fails exactly when it is needed most, when the
  club opens and everything is off.
- **Companion on the cashier PC**: not paired until Phase 4, and that PC may be off.
- **Router API**: differs for every router.

## Consequences
- Both work only for PCs on the same network segment as the server. Elsewhere PCs find the server by name or
  fixed address, and waking them needs a helper there, later (the Companion is the natural choice).
- The helper is reachable from the club network, on one port.
- **Residual risk of host networking:** a compromised helper can reach what the host itself can: services on
  the host's loopback address and the containers on their bridge networks, among them the API directly
  (past the proxy, so it could forge the client address) and Redis (which asks for a password). The
  missing capabilities, read-only file system, resource limits and absence of secrets reduce the risk; they
  do not remove it.
- Cannot be tested with Docker Desktop on Windows; in development the helper runs as an ordinary process.
- PCs need Wake-on-LAN enabled in BIOS and network adapter, and normally a cable. They are diskless, so they
  must also have network boot (PXE or the diskless product's boot ROM) first in the boot order; the diskless
  server does the booting and is not part of this product. Adapter settings that Windows applies at shutdown come
  from the shared image and must suit every network card in the club.
- The MAC used is the one the station is known by (ADR 0023): the adapter the PC reaches the server with. On a
  PC where that is not the adapter that can wake it or boot it, waking does not work.
- The server can say the packet was sent, never that the PC woke; the map shows that when it connects.
