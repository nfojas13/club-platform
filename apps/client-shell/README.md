# Client shell

The program on a gaming PC: a Windows service and a WPF window that talk over a named pipe
([ADR 0008](../../docs/adr/0008-windows-client-service-ui-split.md)).

This is the scaffold (P1-30). The window shows whether it can reach the service; the service shows in
its log whether it can reach the server. It **locks nothing and changes nothing** in Windows: no
service installation, registry writes, autostart, hooks or elevation.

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

The window says "Connected to the service." and keeps checking. Stop the service (Ctrl+C) and it says
the service is not running; start it again and it reconnects.

The window expects the service to run as LocalSystem. `CLUBSHELL_SERVICE_SID` changes that **only in a
Debug build**, which is what `dotnet run` builds by default. A Release window reports that a console
service is not the expected one.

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

What the server says goes into the state machine in `ClientShell.Core`, which the window does not
show yet (P2-19): the service logs each change of phase. **Nothing is locked.** Warnings and errors
are also sent to the server, from memory.

The server does not serve the device routes yet (P2-06, P2-10); the tests use a fake server.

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
- One exchange per connection: a ping and a pong. Each message is a 4-byte length and at most 4096
  bytes of JSON: `{"v":1,"type":"ping","id":"<uuid>"}`. Anything else closes the connection.
- The window connects so that the other side can identify it but not act as it.

## Before an installer, or before any new pipe command

The scaffold is only safe for a ping. Still to do:

- Per-launch nonce, a check of the calling process, and a fixed list of commands
  ([ADR 0008](../../docs/adr/0008-windows-client-service-ui-split.md)) before any command beyond ping.
  Today any program running as the UI account can talk to the pipe.
- Keep the service running and retry when the pipe name is already taken, instead of exiting.
- Make a pipe failure trigger service recovery (restart).
- Rate-limit the warnings for refused connections.
- Install folder and `appsettings.json` not writable by the guest.
- File logging: as a Windows service the console log goes nowhere.

## Needs a real PC

None of this can be checked on one account or on CI:

- Discovery by broadcast, including that Windows Firewall lets the answers in.
- The real certificate, the MAC address of the adapter in use, and a PC with several adapters.
- The boot id: the same after the service restarts, different after Windows restarts. Fast startup
  must be off in the image, or "Shut down" keeps the old one.

- A second Windows account is refused.
- The service as LocalSystem with the window run by a guest user: the window connects, the guest
  cannot create the pipe first or add instances.
- Another computer cannot open `\\<pc>\pipe\club-client-shell`.
- The window in a Filipino-language Windows session.
