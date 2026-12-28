# 0023 - PC identity and registration on diskless PCs

- Status: Accepted (2026-12-28), for Phase 2. The method is decided by the spike P2-34
- Date: 2026-12-28

## Context
The club's PCs run Windows 11 or later and are diskless: one shared image, every local change lost at reboot,
image changes only by an administrator, and any diskless boot software must work. So a PC cannot keep
anything it was given, and whatever is in the image is the same on every PC and can be read by anyone who gets
administrator rights on one, or gets the image. The server must still know which PC is calling and be able to
shut it out, and a copy of the server database must not let anyone pose as a PC.

Persisted Windows keys are files on disk
([key storage](https://learn.microsoft.com/en-us/windows/win32/seccng/key-storage-and-retrieval); that this
also holds for TPM-backed keys, whose wrapped form is a file, is from memory). So the usual "create a key once
and keep it" does not work here.

## Decision
- **The image holds no identity.** It holds the server address and a **setup key** per branch. The setup key
  only allows a PC to say hello and ask to be registered. Treat it as public to a determined customer.
- **Identity comes from the hardware.** Staff with `devices.manage` approve each physical PC once, matching a
  pairing number on its screen, and assign it to a station. After that it is recognised at every boot.
- **Preferred method, if P2-34 proves it:** a signing key the TPM re-creates from its own internal seed and a
  fixed template at every boot, never stored on disk and never leaving the TPM. The server keeps the public
  key and asks for a signature over a fresh challenge. Windows 11 requires TPM 2.0, but it can be switched off
  or bypassed, and by default Windows does not keep the TPM owner authorisation, so whether our service may do
  this is **not verified**.
- **Fallback:** boot network card MAC plus board (SMBIOS) ID, plus the setup key, plus the same approval. These
  PCs are marked "weak identity".
- A device token lasts at most 10 minutes; the device row is checked on every request. A TPM PC is never
  accepted on hardware identifiers. A second connection for one identity is refused while the first answers.
- Computer name and IP are information only. New motherboard: approve again with "replace hardware". New
  network card: nothing to do with a TPM; approve again with the fallback.
- No secret that opens other things is ever sent to a PC (the staff code is checked by the server).

## Alternatives
- **One-time code or key stored on the PC** (the first draft): lost at every reboot.
- **A persistent drive or the diskless product's per-PC storage:** not guaranteed to exist, and product specific.
- **Per-PC images:** defeats diskless.
- **Endorsement key with credential activation:** strong and needs no storage, but more complex; considered
  only if the preferred method fails.
- **Mutual TLS:** the certificate would have to be in the shared image.

## Consequences and limits
- **What the setup key protects:** it stops random devices on the club network filling the "New PCs" list.
  **It does not prove which PC is calling.**
- **Weak identity can be spoofed:** MAC addresses are visible on the network and both values are readable on
  the PC. Someone with the setup key can pose as that PC from their own computer, best while it is off. They
  would appear as that seat, see its session state, allow sign-ins there with a member's own password, and
  keep the real PC from connecting until staff notice the flag. They gain no staff rights and no other PC.
- **TPM identity:** cannot be copied to another machine. An administrator on that PC can still use it while
  there, and can run anything on it, as on any PC.
- A firmware update or a cleared TPM means approving the PC again.
- Boards with blank or identical IDs are flagged; matching then rests on the MAC.
- The same code path serves the Companion in Phase 4 (which is not diskless).
