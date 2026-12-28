# 0026 - The Phase 2 lock screen and the ways out of it

- Status: Accepted (2026-12-28), for Phase 2
- Date: 2026-12-28

## Context
Phase 2 needs a lock screen; hardening against escape is Phase 6. A lock screen with a fault can make PCs
unusable. The PCs are diskless with one shared image, so a setting in the image reaches every PC at once,
nothing is remembered between boots, and the server may be unreachable right after boot.

## Decision
- A full-screen, always-on-top window. **No** shell replacement, keyboard hooks or Windows policy changes.
- The service starts and watches the window, only in the standard "guest" account (ADR 0008).
- **Two switches.** The image has a lock default, off unless an administrator sets it. Each seat on the server
  says "follow the image" (default), "lock on" or "lock off"; it applies once the server answers. So one PC can
  be tried without locking the others, and a faulty seat can be released from the manager app.
- Ways out, each tried on the spare PC before the lock is left on:
  1. **Staff code**, per branch, typed at the PC and **checked by the server**. It never goes to a PC.
  2. **Recovery code**, long and random (20 characters), made when the client is put into the image. Only its
     salted slow hash is in the image. It works with no server. For the owner or manager.
  3. Ctrl+Alt+Del and sign in as an administrator, who is never locked.
  4. From the manager app, set the seat to "lock off"; or in maintenance mode change the image or go back to
     the previous one and reboot.
  5. An administrator stops the service; a clean stop closes the window.
- A trial release per seat frees the PC after N minutes and says so on screen.
- Safe Mode is **not** relied on: it often cannot be used on a network-booted PC.

## Alternatives
- **Staff code checked on the PC from a cached hash** (the first draft): a diskless PC has no cache after boot,
  and a short code's hash on a customer PC could be guessed offline.
- **Lock switched only by the server:** unreachable server at boot would mean an open PC.
- **Lock switched only by the image:** no way to try one PC, or to release one quickly.
- **Replace the shell now:** a fault would leave PCs with no desktop.

## Consequences
- With the server down, only the recovery code or an administrator opens a PC.
- The recovery code is one for all PCs of an image and changes only with an image update. Whoever sees it typed
  can use it until then.
- A customer who knows Windows can escape the Phase 2 lock, and an administrator can remove it. Accepted:
  nothing is charged yet and Phase 3 billing never depends on the lock.
