# 0008 - WPF interface with a separate privileged Windows service

- Status: Accepted (approved by the human on 2026-12-20)
- Date: 2026-12-20

## Context
The client must lock the PC, survive crashes and run elevated tasks while a guest, possibly hostile, uses the machine.

## Decision
- A Windows service owns the server connection, device key, policies, watchdog and updates.
- A WPF process without administrator rights shows the UI. They talk over a named pipe with an access
  list, caller check, per-launch nonce and a fixed list of commands.
- The service does not run commands supplied by the UI. Scripts come only from the server, over the authenticated connection.
- Target .NET 10 LTS instead of .NET 8, whose support ended on 10 November 2026 (Q2).

## Alternatives
- **One elevated app**: simpler, but any UI flaw gives full control of the PC.
- **WinUI 3, Tauri, Electron**: see 01 section 5.

## Consequences
- The UI can crash and restart without ending the session. A crash or restart of the service ends it
  ([ADR 0024](0024-session-authority-offline-and-restart.md)).
- Lockdown strength depends on the Windows edition (Q27). Billing never depends on the lock.
