# Companion

The POS hardware bridge: the program on the cashier's computer that will drive the receipt printer,
cash drawer, barcode scanner and payment terminal (PRODUCT_SPEC 4.5).

This is the scaffold (P1-31). It runs, serves a read-only page on this computer, and shows whether it
can reach the server. **All four devices are fakes.** It installs nothing, needs no elevation and
changes no Windows settings.

| Project                 | What it holds                                                                     |
| ----------------------- | --------------------------------------------------------------------------------- |
| `src/Companion.Drivers` | The device interfaces and their fakes                                             |
| `src/Companion.LocalUi` | The local web page, in English and Filipino (**the Filipino text is unreviewed**) |
| `src/Companion.Service` | The program. Runs as a console program now; can run as a Windows service later    |
| `tests/Companion.Tests` | Unit tests, including ones that run the real program                              |

## Build and test

```
dotnet build apps/companion
dotnet test --solution apps/companion/Companion.slnx
```

## Run in development

```
dotnet run --project apps/companion/src/Companion.Service -- --Server:Url=http://localhost:3000
```

Open <http://localhost:5717/> (`?lang=fil` for Filipino). Stop with Ctrl+C.

The program needs the ASP.NET Core 10 runtime, not only the .NET runtime.

## Settings

Read from `appsettings.json` next to the program, environment variables (`LocalUi__Port`, ...) or the
command line (`--LocalUi:Port=...`). None of them is a secret.

| Setting               | Default | Meaning                                                                                                |
| --------------------- | ------- | ------------------------------------------------------------------------------------------------------ |
| `LocalUi:Port`        | 5717    | Port of the local page. 0 picks free ports, one per address (for tests)                                |
| `LocalUi:Language`    | `en`    | `en` or `fil`, when the address has no `?lang=`                                                        |
| `Server:Url`          | none    | Server address. `https` required, except `http` to this computer. Without it the server is not checked |
| `Server:CheckSeconds` | 30      | 5 to 3600                                                                                              |

Only the port can be set, never the address: the page listens on `127.0.0.1` and `[::1]`.
`ASPNETCORE_URLS`, `urls`, `HTTP_PORTS` and `Kestrel:Endpoints` are ignored.

## The local page

- Read only: `GET` and `HEAD` of `/` and `/style.css`. Nothing over HTTP prints, opens the drawer,
  charges or changes a setting.
- A request whose `Host` is not `localhost`, `127.0.0.1` or `[::1]` with the right port is refused
  (DNS rebinding).
- No CORS headers, a strict `Content-Security-Policy`, `nosniff`, no script and no external files.
- It has **no authentication**: every account on the computer can read it.

## Drivers

- Amounts are integer minor units with a currency code.
- A driver is thread-safe and serialises its input and output. Asking for its state returns promptly.
- The terminal takes the server's payment intent ID as the reference. One reference is charged at most
  once. Any failure after sending is `Unknown`: query it. A new reference is allowed only after
  `Declined` or `Cancelled`.
- A real scanner drops scans made while nobody is reading, and unplugging it ends a wait with
  `NotConnected`. **The fake keeps early scans** so that tests can scan first and read afterwards.
- A service runs in session 0 and cannot read a keyboard-mode (HID keyboard) scanner. That needs a
  program in the cashier's session, or a scanner in COM port mode.
- No outcome means "paid". Only the server decides that.
- The printer prints lines supplied by the server and calculates nothing.
- The fakes remember references only while the program runs.

## Needs real hardware

Nothing here has touched a device.

- ESC/POS receipt printers over USB and network: text, peso sign and accented characters, paper width,
  paper out, cover open, power off in the middle of a receipt.
- Cash drawer kick through the printer.
- Barcode scanner as COM port and as HID keyboard.
- A local provider's payment terminal, in its sandbox: timeout, unplugging, and a restart of the
  Companion in the middle of a charge.
- On a cashier's computer: that another computer cannot open the page, and running as a Windows service.

## Before real devices, or any action over HTTP

- Authentication for the local page, with protection against cross-site requests, before the first
  state-changing endpoint (including test print and drawer kick).
- Pairing with the server, linked to one register. The server has no API for it yet. Keep the device
  credential protected (DPAPI or a certificate store), never in `appsettings.json`.
- Job contract from the server (print and drawer jobs, each with an ID so it runs once), and a local job
  queue for when the server is unreachable. Jobs must not repeat on reconnect.
- A store that survives restarts for terminal references, so a restart cannot charge twice.
- Installer: a least-privileged service account, program folder and `appsettings.json` not writable by
  ordinary users, service recovery (restart on failure).
- Logging as a service: the console output goes nowhere. `AddWindowsService` adds the Windows Event Log
  at Warning and above, but the logger for a failed start is console only. Add a file log, or the Event
  Log for that logger too.
- Handle a port already in use (today the program logs it and exits).
- A customer-facing display for payment QR codes (optional in the spec).
- Before server integration: the terminal result carries the provider's transaction reference and the
  approved amount and currency, so that the server can verify them.
- Before anything calls the devices: register fakes only behind a development setting, and have callers
  refuse simulated devices for anything with money.
- Poll device state in the background instead of on every `GET`.
- Before authentication: make sure the page the cashier opens is really the Companion (another program
  can take the port first).
- Install under Program Files with an ACL only administrators can write, and run as a low-privilege
  account.
- Bind the server address to the paired credential, so that changing the setting cannot send it elsewhere.
- Read environment variables with a `CLUBCOMPANION_` prefix only.
- Move the status service, settings parsing and log setup, now also in the client shell, into
  `packages/windows-shared`.
