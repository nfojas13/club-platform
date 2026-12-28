# Windows shared library

C# code used by the client shell and Companion.

```
dotnet build packages/windows-shared
dotnet test --solution packages/windows-shared/WindowsShared.slnx
```

The solution also holds `Club.Contracts`, the generated types from `packages/contracts`.

## ServerConnection

`new ServerConnection(url).GetStatusAsync()` calls the public `GET /api/v1/status` and reads it with the
generated `PublicStatus` type. The result is `Ok`, `NotReady` (503), `Unreachable` or
`UnexpectedAnswer`.

- `https` is required, except `http` to this computer. The address may not hold a user name or password.
- Redirects are not followed. A call has a 5 second limit and the body a 4 KB limit.
- It is only the public status check. No secrets are stored.

## PC connection

`ServerFinder` and `DeviceConnection` are the connection of a PC (ADR 0023, 0024, 0027): discovery,
certificate and server proof, hello, device token and the host socket. A `VerifiedConnection` is one
TCP connection that never reopens, so the setup key, tokens and passwords cannot reach an endpoint
that was not checked. Tokens stay in memory and nothing is kept between runs. `BootId` and
`HostLogBuffer` belong to it.
