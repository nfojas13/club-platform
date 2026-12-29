# 0023 - PC identity, finding the server and adding PCs

- Status: Accepted (2026-12-28), for Phase 2. **Changed by the human on 2026-12-28:** a PC is identified by its
  MAC address instead of a TPM key; the client finds the server itself; a new PC is added without staff
  approval
- Date: 2026-12-28

## Context
The club's PCs run Windows 11 or later and are diskless: one shared image, every local change lost at reboot,
image changes only by an administrator, and any diskless boot software must work. So a PC cannot keep
anything it was given, and whatever is in the image is the same on every PC and can be read by anyone who gets
administrator rights on one, or gets the image. Once the client is installed, PCs must find the server and
appear on it with nothing done per PC. A customer's password must never go to a false server.

## Decision
**In the image, once:** a **setup code** made in the manager app, holding the server's name and a random
**setup key** of the branch. Optionally a fixed server address.

**Finding the server, at every start and after losing it:**
1. The client broadcasts a question on its network segment. The LAN helper (ADR 0025) answers.
2. If nothing answers: the name from the setup code (DNS), then the fixed address if one is set. Broadcasts do
   not cross routers or VLANs, so PCs on another segment always use one of these.

**Accepting a server:** its certificate must be valid for the name in the setup code, **and** it must prove it
knows the setup key, before the client sends the key or anything else. An answer to the broadcast is only a
hint of an address. All answers are tried and the first server passing both checks is used, so false or
unrelated servers are ignored. Until real certificates exist (P2-28), the server's local authority goes into
the image.

**Identity and adding:**
- A PC is identified by the **MAC address of the adapter that carries its connection** to the server. No TPM
  key, no motherboard ID. On a PC with several adapters only that address is sent, chosen again at every
  connection.
- A MAC the server does not know is **added at once**: in the branch of the setup key, in the default group,
  named after the computer or `PC-nn`, numbered from the computer name or the next free number.
- Staff rename, renumber, regroup, **replace** (a new network card or motherboard changes the MAC, which shows
  as a new PC), **block** (stays on the map) or **remove** (leaves it). The server remembers blocked and
  removed addresses, so they cannot add themselves again until staff allow it.
- A PC gets a device token, valid for at most 10 minutes, for a live setup key and an active MAC address. The
  device row is checked on every request.
- A second connection with the same MAC address is refused while the first still answers, and the seat is
  flagged "duplicate".
- **A branch holds at most 500 active PCs** (human, 2026-12-29; server configuration, default 500), so a leaked
  setup key cannot fill it. One more is refused with `device_limit`; PCs that already have a seat are not
  affected, and blocked or removed PCs do not count. This is on top of the 250 new PCs in 10 minutes
  ([ADR 0027](0027-phase-2-contract.md)).
- No secret that opens other things is ever sent to a PC (the staff code is checked by the server).

## Alternatives
- **Staff approve each new PC** (proposed here first): **rejected by the human on 2026-12-28.**
- **TPM key re-created at each boot**, or MAC plus motherboard ID: **rejected by the human on 2026-12-28.**
- **The server address typed per PC, or a one-time code per PC:** lost at every reboot.
- **Accept whichever server answers:** a false server could collect member passwords.
- **Discovery by the answer alone, without a name in the image:** no certificate could be checked.

## Consequences
- **Accepted risk:** anyone who can plug a device into the club network and has the client's setup code (a
  customer with administrator rights, or anyone with the image) can add a PC, or pose as an existing one by
  copying its MAC address, most easily while it is off. As that PC they see its seat, let a member sign in
  there with their own password, and can keep the real PC from connecting until staff act. They get no staff
  rights. To be looked at again before billing (Phase 3).
- A leaked setup key can still fill a branch up to the limit, and then no new PC is added until staff remove the
  false ones and revoke the key.
- The setup code cannot make a false server trusted: that also needs a certificate for the server's name.
- A changed or revoked setup code means an image update; revoking it stops every PC on the old image.
- A restored copy of the server with the same certificate and keys would be accepted like the real one.
- Two adapters with the same address count as the same PC.
- The proof that the server knows the setup key can be relayed by a server in the middle: the certificate is the
  only defence against that ([ADR 0027](0027-phase-2-contract.md)).
- The same code path can serve the Companion in Phase 4.
