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

## Service settings

Read from `appsettings.json` next to the program, environment variables (`Pipe__Name`, ...) or the
command line (`--Pipe:Name=...`). None of them is a secret.

| Setting               | Default             | Meaning                                                                                                                                                                        |
| --------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Pipe:Name`           | `club-client-shell` | Pipe name                                                                                                                                                                      |
| `Pipe:ServiceSid`     | none                | Optional check: the service does not start if it runs as another account. The pipe is always owned by the account of the process                                               |
| `Pipe:ClientSid`      | current user        | The only account that is answered: the one the window runs as. It must be a user account (`S-1-5-21-...`); groups such as Administrators, Users or "Local account" are refused |
| `Server:Url`          | none                | Server address. `https` required, except `http` to this computer. Without it the server is not checked                                                                         |
| `Server:CheckSeconds` | 30                  | 5 to 3600                                                                                                                                                                      |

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

- A second Windows account is refused.
- The service as LocalSystem with the window run by a guest user: the window connects, the guest
  cannot create the pipe first or add instances.
- Another computer cannot open `\\<pc>\pipe\club-client-shell`.
- The window in a Filipino-language Windows session.
