# Client shell

The program on a gaming PC: a Windows service and a WPF window that talk over a named pipe
([ADR 0008](../../docs/adr/0008-windows-client-service-ui-split.md)).

The service connects to the server and starts and watches the window (P2-18). The window shows the lock
and sign-in screens (P2-19). With the lock on it covers every monitor and stays on top; it changes
**nothing** in Windows: no service installation, shell, registry, policy, keyboard hooks, autostart or
elevation (ADR 0026). **Before the lock is left on for a PC, try every way out on it:**
[PC trial checklist](../../docs/PC-TRIAL-CHECKLIST.md).

| Project                   | What it holds                                                                                      |
| ------------------------- | -------------------------------------------------------------------------------------------------- |
| `src/ClientShell.Core`    | Logic with no I/O                                                                                  |
| `src/ClientShell.Ipc`     | The pipe protocol, server and client. Internal to the client shell, so not in `packages/contracts` |
| `src/ClientShell.Service` | The service. Runs as a console program in development                                              |
| `src/ClientShell.UI`      | The window, in English and Filipino (the Filipino text is not yet reviewed)                        |
| `tests/ClientShell.Tests` | Unit tests, including real pipes                                                                   |

## Build and test

```
dotnet build apps/client-shell
dotnet test --solution apps/client-shell/ClientShell.slnx
```

## Run in development

Use two PowerShell terminals, both as the same ordinary user.

```
dotnet run --project apps/client-shell/src/ClientShell.Service -- --Server:Url=http://localhost:3000
```

```
$env:CLUBSHELL_SERVICE_SID = "current"
dotnet run --project apps/client-shell/src/ClientShell.UI
```

A window started by hand is only told that the service is there: everything but that is answered to the
window the service started. So to see the screens, let the service start it (below). Leave
`Lock:Default` at `off` on a computer you work on.

The window expects the service to run as LocalSystem. `CLUBSHELL_SERVICE_SID` changes that **only in a
Debug build**, which is what `dotnet run` builds by default. A Release window reports that a console
service is not the expected one.

To have the service start and watch the window as on a real PC, without LocalSystem (**Debug builds
only**; build the solution first and give the full path of the window):

```
dotnet run --project apps/client-shell/src/ClientShell.Service -- "--Window:Program=$PWD\apps\client-shell\src\ClientShell.UI\bin\Debug\net10.0-windows\ClientShell.UI.exe"
```

The window opens in your own session with your own rights. It says "Searching for the server" until the server answers. Close it and it is back within 5 seconds. A
second one started by hand is refused. Stopping the service with Ctrl+C closes it.

## Ways out of the lock

- **Staff code.** The "Staff" button on any closed screen. The server checks it; it limits wrong tries
  (5 per PC, then a wait). A code shorter than 8 characters, or written like a recovery code (20 letters
  and digits), is not sent: do not choose a staff code of that shape. Enter presses neither button.
- **Recovery code.** The same place. The service checks it against `Recovery:CodeHash`, with no server,
  and never sends it. Five wrong tries, then 5 minutes.
- Either one gives **staff mode**: an ordinary window until "Leave staff mode" is pressed, staff lock the
  seat anew, or the service starts again.
- **The seat's lock switch** and **trial release** from the server. A trial release counts one unbroken
  time of being locked, needs the server to have answered since the service started, and is said on screen.
- **Typing the recovery code.** Only right after a reboot, before any customer program has run: a
  program left running on a customer PC could read what is typed. If the staff or recovery code was
  typed at a PC that customers have used, change both (the recovery code by an image update).
- **An administrator** is never locked: no window is started for one, and the window of an account that
  UAC limits from administrator rights never covers.
- **A clean stop of the service** closes the windows, also left over ones.

### Making the recovery code

On any PC with the built service (P2-22 will do this in the installer):

```
ClientShell.Service.exe --make-recovery-code
```

It prints a new code and the line `Recovery:CodeHash=PBKDF2-SHA256$...`, and stores nothing. Write the
code down for the owner; it is not shown again. Put the value after `=` into `appsettings.json` of the
image as `{ "Recovery": { "CodeHash": "..." } }`. A value that is not such a hash stops the service from
starting. Never put a real code or hash into the repository. The file that holds the hash must not be
readable by the guest account (a requirement of the installer, P2-22).

## The window

With `Pipe:ClientSid` set to an account other than the service's own, the service (which must be
LocalSystem) starts `ClientShell.UI.exe` from its own folder:

- only in sessions signed in as that account, with that user's rights, and never if those are
  administrator rights;
- again when it ends, within 5 seconds, and at most once every 3 seconds;
- again when it has been answered once and then asks nothing for 30 seconds, or never asks within 90
  seconds: it is hung or suspended, so it is ended first;
- not by a second copy of the service: when the pipe belongs to LocalSystem, or to the account the
  service runs as, it starts none. When anybody else has the pipe name, or its owner cannot be told,
  windows are still started (none is called hung) and an error is logged, so that taking the name does not
  unlock the PC. A window started there without the lock is replaced once the lock is on;
- with a new random nonce each time, in the environment variable `CLUBSHELL_LAUNCH_NONCE`, and whether
  the lock is on in `CLUBSHELL_LAUNCH_LOCK`.
  `DOTNET_*`, `CORECLR_*`, `COR_*`, `COMPlus_*` and `CLUBSHELL_*` variables of the account are not passed
  on. `CLUBSHELL_UI_CULTURE` and the Windows and Program Files folder variables are those of the
  service's own environment. A language that does not exist is ignored.

An account that UAC limits from administrator rights still gets a window, with a warning.

A clean stop of the service closes the window, and every other process of `Window.Program` in the guest's
sessions (except from a copy that never held the pipe while another service has it). All calls into Windows for this are in
`WindowsNative.cs`.

## The setup code

An installed client keeps it in `appsettings.json`, **readable by SYSTEM and Administrators only**
(a requirement of the installer, P2-22), and never in a machine environment variable or on a command
line, which other accounts can read. The service accepts those for development only; it does not
refuse them. The guest therefore cannot read it from the installed PC, but whoever has the image or
administrator rights can ([ADR 0023](../../docs/adr/0023-device-identity-and-enrollment.md)).

## Server connection

With a setup code the service finds the server itself (ADR 0023): it asks the network, then tries
the name in the code, then `Server:FixedAddress`. A server is used only if Windows trusts its
certificate for that name **and** it proves it knows the setup key. There is no switch to skip either
check, and no plain `http`. The service then says hello with the MAC address of the adapter in use,
gets a device token (memory only) and holds `/ws/v1/host`, reconnecting with random waits.

What the server says goes into the state machine in `ClientShell.Core`, which the window asks for every
second. Sign-ins go to the server's `/client` routes; who is signed in comes only from the server's seat
state. A staff message is shown over other programs (on a PC with nobody signed in it leaves after 60 s); the service
restarts or shuts down the PC and reports the result of every command. Restart and shut down are real only in a
Release build running as the installed service. A Debug build only logs them and answers done; any other run
of a Release build answers failed. Warnings and
errors are also sent to the server, from memory.

The server does not serve the member sign-in routes yet (P2-11); the tests use fakes.

## The screens

- **Lock off:** an ordinary window. **Lock on:** a borderless window over all monitors, on top, with the
  form on the primary one; while somebody is signed in it is an ordinary window again. Alt+F4 does not
  close a covering window. Nothing stops Alt+Tab or the Windows key (Phase 6).
- When the pipe is lost the window drops the session at once (name, time, message). With the lock on it
  covers again after three failed tries. It shows a session only from a new state.
- The window never closes itself. One left over from a service that ended stays, and stays covering,
  until the new service has a window of its own in that session that passed the pipe's check; the
  service then ends every other process of `Window.Program` in that session. With no new window the old
  one stays. With the lock default off, none is ended before the server has said how the seat is set.
- A window the service starts with the lock on covers from the start, until a state says otherwise. It
  puts itself back over all monitors and on top at every poll.

## Service settings

Read from `appsettings.json` next to the program, environment variables (`Pipe__Name`, ...) or the
command line (`--Pipe:Name=...`). Only the setup code is secret: see `Server:SetupCode` below.

| Setting               | Default             | Meaning                                                                                                                                                                        |
| --------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Pipe:Name`           | `club-client-shell` | Pipe name                                                                                                                                                                      |
| `Pipe:ServiceSid`     | none                | Optional check: the service does not start if it runs as another account. The pipe is always owned by the account of the process                                               |
| `Pipe:ClientSid`      | current user        | The only account that is answered: the one the window runs as. It must be a user account (`S-1-5-21-...`); groups such as Administrators, Users or "Local account" are refused |
| `Server:Url`          | none                | Server address. `https` required, except `http` to this computer. Without it the server is not checked                                                                         |
| `Server:CheckSeconds` | 30                  | 5 to 3600                                                                                                                                                                      |
| `Server:SetupCode`    | none                | `CLUB1:...` from the manager app. Secret. Without it there is no device connection                                                                                             |
| `Server:FixedAddress` | none                | `host` or `host:port`, tried last. The certificate is still checked against the name in the setup code                                                                         |
| `Lock:Default`        | `off`               | `on` or `off`. The image's lock default until the server answers (ADR 0026)                                                                                                    |
| `Recovery:CodeHash`   | none                | Salted slow hash of the recovery code, see "Making the recovery code". Without it there is no recovery code                                                                    |
| `Window:Program`      | none                | Debug builds only, for development: full path of a window to start in this session. A Release service does not start with it set                                               |

## Window settings (environment variables)

| Variable                | Default                  | Meaning                                                                                                                         |
| ----------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `CLUBSHELL_PIPE_NAME`   | `club-client-shell`      | Same as `Pipe:Name`. Debug builds only                                                                                          |
| `CLUBSHELL_SERVICE_SID` | `S-1-5-18` (LocalSystem) | The account the service must run as, or `current` for your own. A pipe owned by another account gets nothing. Debug builds only |
| `CLUBSHELL_UI_CULTURE`  | Windows language         | `en` or `fil`                                                                                                                   |

An installed client needs the service as LocalSystem and `Pipe:ClientSid` set to the guest account,
from a place the guest cannot change. The installer does not exist yet.

## The pipe

- Access list: the service account (full), the UI account (read and write, not creating instances), and
  a deny rule for network logons. The service also checks the caller's account on each connection.
- When the service starts the window, it answers only that process (Windows names the caller's process
  id) sending the nonce of that launch. Without a window account, in development, any program of the UI
  account is answered, but there is nothing to ask for except a ping.
- The commands are a fixed list, `PipeProtocol.Commands`: `ping`, `state`, `sign-in`,
  `change-password`, `guest`, `sign-out`, `staff-unlock`, `recovery-unlock` and `lock-again`. None runs
  anything the window names, and opening the PC takes a code. All but `ping` are answered only to the window the service started. A request
  with a field its type has no use for is dropped.
- One exchange per connection: a command and its answer. Each message is a 4-byte length and at most
  4096 bytes (an answer: 8192) of JSON: `{"v":1,"type":"ping","id":"<uuid>","nonce":"<hex>"}`; the answer carries no nonce.
  Other commands answer `result` with an outcome and the state to show. Passwords cross the pipe in the
  request and are kept nowhere, and so do the codes.
  Anything else closes the connection.
- While another program holds the pipe name, or after the pipe fails, the service keeps running and
  tries again every few seconds. Each kind of warning is logged at most once a minute.
- The window connects so that the other side can identify it but not act as it.

The nonce and the process check keep out other programs, **not** someone who can read or change the
window's memory: a program of the same account can. So the pipe must never offer more than the person
at the PC may do.

A process that is not the running window is dropped as soon as it connects, so it cannot hold the
pipe's instances. The text of a warning never changes between repeats, so a program that keeps being
refused takes one place among the warnings waiting for the server.

The window is closed only when Windows or the console asks the service to stop. If the service stops
because of a fault it leaves the window open and exits with a failure code.

## Before an installer

- Make a service crash trigger service recovery (restart).
- Install folder and `appsettings.json` not writable by the guest.
- .NET must be in its standard place, or the programs published self-contained: `DOTNET_ROOT` of the
  account is not passed on.

## Needs a real PC

None of this can be checked on one account or on CI:

- Discovery by broadcast, including that Windows Firewall lets the answers in.
- The real certificate, the MAC address of the adapter in use, and a PC with several adapters.
- The boot id: new after the service restarts and after Windows restarts, so both end the session.
  Fast startup must be off in the image, or "Shut down" may keep the running service and its id.

- A second Windows account is refused, and gets no window.
- The service as LocalSystem with a guest signed in: the window opens in the guest's session with the
  guest's rights, connects, comes back within 5 seconds after being ended in Task Manager, and closes
  when the service is stopped. The guest cannot create the pipe first or add instances.
- The same after signing out and in, after switching users, and with the guest signing in before and
  after the service starts.
- An administrator as the guest account: with UAC on the window has limited rights; with UAC off none
  is started and a warning is logged.
- Another computer cannot open `\\<pc>\pipe\club-client-shell`.
- The window in a Filipino-language Windows session.
- The covering window: every monitor, mixed scaling, a monitor added or removed, over the taskbar and
  full-screen programs, and after Win+D.
- Service ended while signed in: the window drops the name at once; after the restart one window remains.
- A window suspended in Task Manager or Resource Monitor is replaced within about 30 seconds.
