# 0024 - Who decides session state, offline behaviour and restarts

- Status: Accepted (2026-12-28), for Phase 2. Changed by the human on 2026-12-29: a restart of the client service
  ends the session too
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
- **A reboot, or any new start of the client service, ends the session.** The service makes a new random **boot id**
  each time it starts, keeps it only in memory and uses it for every connection until it stops. A PC that connects
  with a new one gets no old session back. The new process has forgotten everything, including a sign-out it could
  not report, and the next person at the seat must not inherit the account. Only a connection lost and found
  again by the same running service resumes.
- Nothing is cached across boots: settings and seat state come from the server each time. Until it answers, the
  image's lock default applies (ADR 0026).
- "Offline" means the club server is unreachable. A diskless PC that loses the network altogether cannot run.
- Every change is an append-only `session_events` row with the station and host group of that moment.

## Where the timeout job runs (added with P2-12)
- In the API process, which owns the sockets (one process, ADR 0019), every 5 s. The worker cannot know since when
  the PCs could be heard.
- **Availability** is measured on the process's monotonic clock from the first round after a start. It starts again
  after a round that failed, or a pause of more than 15 s between observations on that clock or the database's (a
  stall, a sleeping machine, a database clock moved forward). A PC is pending after 30 s, and ended after the offline
  timeout, of both its own silence (`devices.last_seen_at`) and availability.
- Only the authenticated host socket, and a session start (which needs that socket), move `last_seen_at` of a known
  PC. A hello does not: it proves only the setup key and a MAC address. A token renewal on the PC's current socket
  is not held to the resume limit.
- A PC whose socket answers is never silent. A PC whose row is locked at that moment is left for the next round.
- The 15-minute resume limit is checked when the PC is admitted, against its silence alone, so it also applies to a
  session nothing had made pending, for example after a long server outage.
- A recovery report is audited at most once per PC in 10 minutes, and always when it ends a session.

## Alternatives
- **PC keeps its own session and syncs later**: play continues through outages, but time and money would
  depend on a machine the customer controls.
- **Start and stop messages only**: a lost message leaves the PC and server different until someone notices.
- **No resume limit** (example 8 of 04 read literally): after a long outage a PC would unlock an old session
  for whoever sits there.
- **A boot id that survives a crash of the service** (the first version of this ADR): the session would resume, but
  a sign-out made offline is lost with the service's memory, and the next person would get the account.
- **Keep that boot id and save unreported sign-outs on the PC**, in a volatile registry key or a file only SYSTEM can
  read: a crash would not end the session, but it adds a local write to protect, and a failed write brings the gap back.

## Consequences
- A server outage longer than 3 minutes locks every PC; they resume if it returns within 15 minutes.
- If the club server cannot be reached, a PC can run up to 3 minutes uncounted.
- After a reboot or a crash of the client service the member signs in again. In Phase 3 the billing period is still
  open, so no second start fee.
- A fault that keeps crashing the service signs the customer out each time. Restarting the service by hand, or
  updating it, does the same to whoever is signed in at that PC.
- A guest cannot sign in again as the same guest. Phase 3 must decide how a guest with paid time gets back in.
- The server cannot tell a reboot from a restart of the service: both are `pc_rebooted`.
- Fast startup must be off in the image: with it, "Shut down" may carry the running service, and so its boot id,
  over to the next start.
- This narrows the spec's "pending session resumes on reconnect" to reconnects of the same running service.
- Phase 3 must decide whether time with a staff-locked screen is charged.
