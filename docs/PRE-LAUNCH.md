# Before real use: checks a person must do

Tick each box with your name and the date. None of these can be done by a program or an agent here.
Open problems that need code are in [KNOWN-PROBLEMS.md](KNOWN-PROBLEMS.md); this list does not replace it.

## 1. Saving a temporary password in real Chrome and Edge

The risk: when you create an operator or reset a password, the browser offers to save it and **replaces your
own saved login**, so that next time you sign in with the wrong password.

Use a normal window (not InPrivate or Incognito), with the password manager on, on the real address of the
club server. Do all steps in Chrome, then all steps in Edge.

1. Settings, password manager: switch on "Offer to save passwords". Delete any saved login for this site.
2. Sign in as the owner. Accept the browser's offer to **save** the password. Note that the saved list now
   has one entry: your user name.
3. Operators, **Add operator**. Enter a display name, a username `testop` and a temporary password. Press
   **Create**.
4. If the browser offers to save or update a password, do not press anything yet: write down what it
   offers, then dismiss it.
5. Open the password manager. **Expected:** your owner entry is unchanged (show its password and compare). No
   entry has your user name with the temporary password.
6. Open `testop`, **Reset password**, enter another temporary password and confirm. Repeat steps 4 and 5.
7. Sign out. **Expected:** the sign-in form offers your own user name and password, and they work.
8. **Disable** `testop`.
9. Sign in as the owner again. Members, **Add member** `testmember` with a temporary password, then open it
   and **Reset password**. Repeat steps 4, 5 and 7 (P2-24), then **Disable** `testmember`.
   **Expected:** if the browser offers to save or update a password, decline it; the saved list still has only
   your own entry, with your own password.

- [ ] Chrome (version: ______): steps 5, 6 and 7 as expected
- [ ] Edge (version: ______): steps 5, 6 and 7 as expected

If a browser replaces your entry, report it with the browser version and what it offered. This is a
criterion of P1-35.

## 2. Native Filipino speaker

Deferred from P1-35 to before real use (human, 2026-12-27). Give the speaker
[filipino-review.md](filipino-review.md); it lists permissions for money, personal data and remote access
first. Also ask them to use the app in Filipino (Display settings, language) on a computer and a phone.

- [ ] Permission descriptions for money, personal data and remote access
- [ ] Idle sign-out, exemption, rate-limit wait and name-rule messages
- [ ] All other text in the manager app
- [ ] Corrections given to the developers and applied

The Filipino text of the client shell window and the Companion page is also unreviewed (needed before those
are installed, not for the web app).

## 3. Things that have not been tried

- [ ] **Clean Linux server.** Follow [the install guide](../infra/production/README.md) from the start on a
      machine that never ran the project: set up, trust the certificate on a second device, sign in, restart
      the machine and sign in again, `club.sh ps` shows all services up.
- [ ] **Recovery in a real terminal**, on that server: run the
      [recovery command](../infra/production/README.md#recover-a-lost-owner-account), check that typed passwords are not shown, sign in with the temporary password.
- [ ] **Update and the new-version prompt.** With the app open in Chrome, Edge and as an installed app on a
      phone, update the server ([Update](../infra/production/README.md#update)). The change must alter the web
      app, or no prompt appears. **Expected:** "A new version is ready" appears (the app may need to be
      brought to the front), nothing reloads by itself, and Reload shows the new version.
- [ ] **Closing a real browser.** On a club PC: sign in, close every window, open it again. **Expected:** the
      sign-in screen. Turn off "Continue where you left off" (Chrome: On start-up; Edge: Start, home, and new
      tabs) and background running (Chrome: System, "Continue running background apps"; Edge: System and
      performance, "Startup boost" and "Continue running background extensions and apps").
- [ ] **Sleep.** Set the limit to 5 minutes, sign in, put the PC to sleep for 10 minutes, wake it.
      **Expected:** the sign-in screen at once, and a reload does not restore the session. Set the limit back.
- [ ] **Restore.** Decide on backups (Q26) and restore one onto a spare machine (no script exists yet).
- [ ] **Restart and shut down from the web app (P2-21).** On a spare PC only, never a PC in use: install the
      Release client as the service, then press Restart on its seat. **Expected:** the PC restarts within a few
      seconds and the web app shows the command as sent, not failed. Repeat with Shut down: the PC switches off.
      Do each once more with a program holding unsaved work open. If nothing happens, note the warning with the
      Windows error code (Windows event log, Application, or the PC's log on the server).
- [ ] **Staff message over a game (P2-21).** On the spare PC, signed in, send a message while a game runs in
      borderless full screen, then in exclusive full screen. **Expected:** borderless: the message is on top,
      and after OK it no longer stays on top (it is not moved back behind other windows). Note whether the
      message took the keyboard from the game. Exclusive: note whether it is seen. With nobody signed in, send a
      message and touch nothing. **Expected:** it is gone after about a minute.

## 4. Decisions and settings

- [ ] The server is reachable only from the club's network (no port forwarding)
- [ ] Certificates (Q6) and the server machine (Q7) are decided
- [ ] Demo data was never loaded on the club's database (`db:seed` is for development only)
- [ ] There is a second owner account, or someone who can run the recovery command
- [ ] Legal review of how long personal data is kept (Q21)
