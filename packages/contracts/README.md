# Contracts

The single source of truth for the REST API and the WebSocket events. Only lead-architect edits it.

| Folder                                                             | Content                                                         |
| ------------------------------------------------------------------ | --------------------------------------------------------------- |
| `openapi/openapi.json`                                             | Endpoints, parameters, shared responses                         |
| `schemas/common.schema.json`                                       | Money, time, version, paging, problem errors                    |
| `schemas/identity.schema.json`                                     | Operators, permissions, organization, branches, audit log       |
| `schemas/places.schema.json`                                       | Discovery, PCs, setup codes, groups, stations, layouts          |
| `schemas/play.schema.json`                                         | Members, sessions, seat actions, live map, `/client`            |
| `schemas/events.schema.json`                                       | The WebSocket envelope, every event and the socket messages     |
| `examples/`                                                        | Example messages that the TypeScript and the C# tests both read |
| `generated/`, `src/generated/`, `csharp/Club.Contracts/Generated/` | Generated and committed. Never edit                             |

```
pnpm --filter @club/contracts generate         # after changing a source; commit the result
pnpm --filter @club/contracts generate:check   # fails if a generated file is out of date (CI)
```

Both need the .NET SDK. The first run downloads the C# generator into the NuGet cache.

## Rules for changes

Clubs update PCs gradually, so old and new versions talk to each other.

- Within `/api/v1`, only add: new endpoints, new optional fields, new event types.
- Receivers ignore fields they do not know. The generator refuses closed objects, except request schemas (`*Request`, `*Input`), which the server closes
  (`additionalProperties: false`). The C# types drop unknown fields, so they are never sent back.
- Receivers ignore an event whose `type` they do not know: `isKnownEvent(event)` in TypeScript,
  `envelope.IsKnown` in C#. **Never raise `v`.** Older PCs would silently ignore the event, which is
  dangerous for a lock command. For a breaking change, add a new event type and send both until the old
  PCs are gone.
- A new value in an `enum` **breaks** old C# programs, which refuse to read it. Use an enum in a response or
  event only for a list that will not grow. Otherwise use a string, as `ProblemCode` does.
- Leave optional fields out instead of sending `null`. Allow `null` only where a request clears a value,
  written as `"type": ["string", "null"]`, or `oneOf` with `{ "type": "null" }` for a `$ref`.
- C# with `ContractJson.Options` cannot send such a `null`: it leaves the field out, which means "no
  change". If a Windows app ever has to clear a field, give that its own operation.
- Give every object and enum its own named schema. Inline ones get C# names that the generator makes up and
  numbers, so they can change.
- A local schedule time is a string with an `HH:mm` pattern. The formats `time` and `duration` are refused.
- Name schemas in PascalCase with acronyms as words: `QrCode`, not `QRCode`. Event schemas, and only those,
  end in `Event`.

## Rules for requests

- The server validates all input at the boundary (CLAUDE.md section 5) and refuses unknown request fields.
  P1-10 chooses how; `@club/contracts/openapi.json` has the merged document.
- Update the server before its clients.
- A client builds each request from the fields it knows. It never sends back an object it received.

## Who may call an operation

Every operation declares exactly one of these, and `pnpm generate` refuses a contract where one is missing:

| Extension                        | Meaning                                                                            |
| -------------------------------- | ---------------------------------------------------------------------------------- |
| `x-public: true`                 | No token. Needs `security: []`. Add `x-internal-only: true` for health and metrics |
| `x-any-operator: true`           | Any signed-in operator, for their own data                                         |
| `x-required-permission: "<key>"` | A key of the `PermissionKey` enum, plus `x-permission-scope`                       |
| `x-device: true`                 | A PC, with `security: [{ "DeviceBearer": [] }]`; no operator token (ADR 0027)      |

`x-permission-scope` is `organization` (held in an all-branches assignment) or `branch-filtered` (held in at
least one branch; rows of other branches answer 404, except records that belong to the whole club, today
members: ADR 0027). The server's start-up check (rule 10) reads these
fields. `PermissionKey` is an enum for requests; responses use the open string `PermissionName`. TypeScript
also gets `PERMISSION_KEYS`.

Also required: `x-audit-action` on every operation that is not a GET, except those in `UNAUDITED_OPERATIONS` (`scripts/operations.ts`); `x-allowed-while-password-change: true` on exactly `me`, `change-password`, `logout` and the two `activity` operations (ADR 0021); request schemas (`*Request`, `*Input`) with `additionalProperties: false` (the server refuses unknown fields), while responses and events stay open; and `no-store` response headers.

## Errors

Malformed JSON is 400 `bad_request`, not `validation_failed`: the body could not be read at all, so there is no field to point to. `validation_failed` always carries `errors` with a `KnownFieldProblemCode` per field. Other codes: `method_not_allowed` (405), `payload_too_large` (413), `unsupported_media_type` (415), `not_ready` (503, from `/health/ready` and the public `/status`).

## Secrets

`scripts/operations.ts` walks every response and event schema and refuses property names such as password,
pin, hash, secret, salt, otp and refresh (boolean flags like `mustChangePassword` are fine). The allow-list
`SECRET_ALLOW_LIST` holds only the refresh token of the two mobile responses. On the web the refresh token is
the cookie `__Secure-club_refresh; HttpOnly; Secure; SameSite=Strict; Path=/api/v1/auth`. The walker also refuses names with token, credential, bearer, authorization, cookie and signature, response headers with such names, and free-form objects (`AuditEntry.changes`, `EventEnvelope.data` are the only allowed ones); the allow-lists in `scripts/operations.ts` name each exception. Passwords appear
only in requests (`Password` is `writeOnly`).

Examples in `examples/identity/` are named after their schema (`LoginRequest.json`; `Problem.rate-limited.json`
is a `Problem`). The tests validate each one.

The `__Secure-` cookie works only over HTTPS; browsers treat `localhost` as secure, so development works, but a LAN address over plain HTTP does not.

The idempotency store keeps an HMAC-SHA-256 (server-held key) of the canonical request and the response, never the body, scoped to caller, method and concrete path including ids, for 24 hours.

## WebSocket protocol (manager socket)

`/ws/v1/manager`, text frames, one JSON object each. No token in the URL. Design: `docs/adr/0019-websocket-gateway.md`.

| Client sends (closed schema)                         | Server answers             |
| ---------------------------------------------------- | -------------------------- |
| `AuthenticateRequest`, first and again before expiry | `connection.authenticated` |
| `SubscribeRequest`, the whole topic set              | `subscription.updated`     |
| `HeartbeatRequest`                                   | `connection.heartbeat`     |

Anything else, a binary frame, or a message before `authenticate` closes the socket. The server sends
`connection.error` and then closes. Limits, close codes and the path are `SOCKET_LIMITS`,
`SOCKET_CLOSE` and `MANAGER_SOCKET_PATH` in `src/index.ts`. Examples are in `examples/realtime/`.

Connection limits (`SOCKET_LIMITS`). The client address is the one HTTP uses (`TRUST_PROXY`), IPv6 by
its /64. Several operators may share one address.

| Limit                                 | Value | When reached                                   |
| ------------------------------------- | ----- | ---------------------------------------------- |
| `upgradeBurstPerAddress`              | 60    | the upgrade gets HTTP 429, without a WebSocket |
| `upgradesPerSecondPerAddress`         | 2     | refill of the burst above                      |
| `maxUnauthenticatedSocketsPerAddress` | 20    | `connection.error` `unavailable`, close 1013   |
| `maxUnauthenticatedSockets`           | 200   | the same, for all addresses together           |
| `maxSocketsPerSession`                | 10    | the same, at the socket's first `authenticate` |
| `maxSocketsPerOperator`               | 20    | the same, over all sessions of one operator    |
| `maxSockets`                          | 500   | `connection.error` `unavailable`, close 1013   |

In every case a client reconnects with backoff and jitter. It does not sign out.

No socket message is activity for web idle sign-out (`docs/adr/0021-web-idle-sign-out.md`). The server
closes the socket of an idle-expired session after `operator_session.revoked` with reason `idle_timeout`;
that client does sign out.

## Host socket (PCs)

`/ws/v1/host`, text frames, one JSON object each. Design: ADR 0024 and 0027.

| PC sends (closed schema)                                 | Server sends                                     |
| -------------------------------------------------------- | ------------------------------------------------ |
| `HostAuthenticateRequest`, first and again before expiry | `host.authenticated`, `host.config`, seat state  |
| `HostHeartbeatRequest`, every 10 s                       | `connection.heartbeat`                           |
| `HostCommandResultRequest`                               |                                                  |
| `HostLogRequest`, `HostRecoveryUsedRequest`              |                                                  |
|                                                          | `host.config`, `host.seat_state` on every change |
|                                                          | `host.command`                                   |
|                                                          | `connection.error`, then close                   |

`HOST_SOCKET_PATH`, `HOST_SOCKET_LIMITS`, `HOST_SOCKET_CLOSE` and `DEVICE_PROTOCOL` are in `src/index.ts`;
C# repeats what it needs in `DeviceProtocol`. Examples, with a test vector for the server proof, are in
`examples/protocol/`.

## Adding an event

Add `<Name>Data` and `<Name>Event` to `schemas/events.schema.json`, as for `SessionUpdated`. The event fixes
`type`, and `v` to 1, with `const`. The generator adds it to `KnownEvent` and `EventTypes`.

## Using the C# types

Always pass `ContractJson.Options` to the serializer. Without them .NET writes times as `+00:00`, which the
contract refuses, writes `null` for absent fields, and accepts `null` for required ones.

```csharp
var envelope = JsonSerializer.Deserialize<EventEnvelope>(json, ContractJson.Options);
if (envelope is { IsKnown: true, Type: EventTypes.SessionUpdated })
{
    var data = envelope.Data.Deserialize<SessionUpdatedData>(ContractJson.Options);
}
```

The types check required fields, but not patterns and ranges.
