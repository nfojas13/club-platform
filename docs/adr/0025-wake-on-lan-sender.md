# 0025 - Who sends Wake-on-LAN

- Status: Accepted (2026-12-28), for Phase 2
- Date: 2026-12-28

## Context
Waking a PC means broadcasting a "magic packet" on its network segment. The server runs in Docker on a bridge
network ([ADR 0022](0022-production-stack.md)), from which a broadcast does not reach the club's LAN.

## Decision
A very small **sender** process of its own, on the Linux server's host network. The server talks to it over a
unix socket in a shared volume, so it listens on no network port. It can only send a magic packet for a given
MAC address to the local broadcast address. No capabilities, read-only file system, non-root.

## Alternatives
- **API or worker on host networking**: gives up the network separation of ADR 0022 for one packet.
- **A PC that is already on sends it**: no extra service, but fails exactly when it is needed most, when the
  club opens and everything is off.
- **Companion on the cashier PC**: not paired until Phase 4, and that PC may be off.
- **Router API**: differs for every router.

## Consequences
- Works only for PCs on the same network segment as the server. Other branches and VLANs need a sender there,
  later (the Companion is the natural choice).
- Cannot be tested with Docker Desktop on Windows; in development the sender runs as an ordinary process.
- PCs need Wake-on-LAN enabled in BIOS and network adapter, and normally a cable. They are diskless, so they
  must also have network boot (PXE or the diskless product's boot ROM) first in the boot order; the diskless
  server does the booting and is not part of this product. Adapter settings that Windows applies at shutdown come
  from the shared image and must suit every network card in the club.
- The MAC used is the boot network card's, taken from the last heartbeat.
- The server can say the packet was sent, never that the PC woke; the map shows that when it connects.
