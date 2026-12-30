# PC trial checklist

Run by a person on the **spare PC**, never first on a customer PC. This file holds only the ways out of
the lock (P2-20, [ADR 0026](adr/0026-phase-2-lock-screen-and-ways-out.md)); P2-33 adds the rest. It needs
the client installed in the image (P2-22).

## Before the lock is switched on

- [ ] A copy or restore point of the image exists.
- [ ] The image has a local **administrator** account with a known password, and a **standard** guest
      account.
- [ ] A recovery code is made (`ClientShell.Service.exe --make-recovery-code`), written down off the PC,
      and only its `Recovery:CodeHash` is in `appsettings.json`.
- [ ] A staff unlock code is set for the branch.
- [ ] The image's lock default is **off**.
- [ ] The seat has a **trial release of 5 minutes**. Only then set the seat to "lock on".

Stop at the first way out that fails: set the seat to "lock off" or go back to the previous image.

## Codes

- Type the **recovery code only right after a reboot**, before anything else has been run on the PC.
- If the staff code or the recovery code is typed at a PC that customers use or have used, **change
  both** afterwards (the recovery code by updating the image).
- The staff code is at least 8 characters and is not 20 letters and digits, which is taken for a
  recovery code.

## Ways out

Tick each with the trial release on. Safe Mode is **not** a way out and is not counted: a network-booted
PC often cannot use it.

1. [ ] **Trial release.** Sign in as guest to Windows, let the lock screen show and wait. The screen
       counts down, then the window becomes an ordinary one and says it unlocked itself.
2. [ ] **Administrator.** On the locked screen press Ctrl+Alt+Del, switch user or sign out, and sign in
       as the administrator. No lock window appears.
3. [ ] **Stop the service.** As that administrator, in an elevated prompt: `sc stop ClubClientShell`.
       Switch back to the guest account: no window is left. Start it again with
       `sc start ClubClientShell`.
4. [ ] **Staff code.** On the locked screen press "Staff", type the code, "Unlock with staff code". The
       window becomes ordinary. Press "Leave staff mode": it covers again. Then type a wrong code 5
       times: a wait is asked for, and the right code is not taken during it either.
5. [ ] **Lock switch.** From the manager app (before P2-23: the station API) set the seat to "lock off".
       The window becomes ordinary within seconds. Set it back to "lock on".
6. [ ] **Change the image.** In maintenance mode set the lock default off, or go back to the previous
       image, and reboot. The seat must not be "lock on" for this PC to stay open.
7. [ ] **Recovery code, no server.** Do steps 1 to 6 first. Set the image's lock default **on**, stop the
       server or unplug it from the club network side, and reboot the PC. The screen says it is searching
       for the server. Press "Staff", type the recovery code, "Unlock with recovery code": the window
       becomes ordinary. Also type it in small letters without hyphens. There is **no trial release
       here** (it comes from the server), so keep the administrator password at hand. **Afterwards set the
      image's lock default back to off** and update the image.

## Checks that nothing else unlocks

- [ ] End `ClientShell.UI.exe` in Task Manager as the guest: it is back, covering, within 5 seconds.
- [ ] End the service process as administrator (not a stop): the window stays and covers.
- [ ] With the lock default off and the seat "lock on", stop the server, end the service process and start it: the
      old window stays covering. No code can be typed into it; start the server, or reboot.
- [ ] Know this before relying on it: with the lock default off and the seat "lock on", **the old window
      is the only lock after a service crash** while the server is unreachable, and a reboot then leaves
      the PC open.
- [ ] As the guest, check that the settings file holding `Recovery:CodeHash` cannot be opened.
- [ ] Suspend the window at its first start (or before it has asked): a new one appears within about
      90 seconds.
- [ ] A second copy of the service started by hand starts no window.
