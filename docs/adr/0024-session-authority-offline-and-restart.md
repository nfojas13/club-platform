# 0024 - Who decides session state, offline behaviour and restarts

- Status: Accepted (2026-12-28), for Phase 2
- Date: 2026-12-28

## Context
Rule 1: the server is the only authority. PCs lose the network, reboot and have wrong clocks, and the server
restarts. Phase 3 will charge for these sessions, so the records must already be right
([04](../architecture/04-billing-engine.md) section 7).

## Decision
- Sessions exist only on the server, with times from the database clock. The PC counts up from the server's
  start and current time, using a monotonic timer.
- The server sends each PC the **whole state of its seat** (session or none, screen locked, maintenance,
  settings) on connect and on every change. Applying it twice is harmless. Only message, restart and shut
  down are one-off commands, with an id and a 30 s life, never queued for later.
- Heartbeat every 10 s. After 30 s of silence the session is **pending**.
- With no server contact for the offline timeout (180 s, per branch) the PC **locks itself**.
- The server ends a pending session after that timeout, counted from the later of the last heartbeat and the
  time the API became available again. So a server outage does not end sessions by itself.
- A PC that reconnects within **15 minutes** of losing contact resumes; later the session ends (Q36).
- While offline nobody can sign in. Signing out locks at once and is reported afterwards; such a report can
  only end a session.
- **A reboot ends the session.** Each boot has its own id; a PC that connects with a new one gets no old session
  back. A diskless PC has forgotten everything, including a sign-out it could not report, and the next person at
  the seat must not inherit the account. A crash of our service alone keeps the boot id and resumes.
- Nothing is cached across boots: settings and seat state come from the server each time. Until it answers, the
  image's lock default applies (ADR 0026).
- "Offline" means the club server is unreachable. A diskless PC that loses the network altogether cannot run.
- Every change is an append-only `session_events` row with the station and host group of that moment.

## Alternatives
- **PC keeps its own session and syncs later**: play continues through outages, but time and money would
  depend on a machine the customer controls.
- **Start and stop messages only**: a lost message leaves the PC and server different until someone notices.
- **No resume limit** (example 8 of 04 read literally): after a long outage a PC would unlock an old session
  for whoever sits there.

## Consequences
- A server outage longer than 3 minutes locks every PC; they resume if it returns within 15 minutes.
- If the club server cannot be reached, a PC can run up to 3 minutes uncounted.
- After a crash and reboot the member signs in again. In Phase 3 the billing period is still open, so no second
  start fee.
- This narrows the spec's "pending session resumes on reconnect" to reconnects without a reboot.
- Phase 3 must decide whether time with a staff-locked screen is charged.
