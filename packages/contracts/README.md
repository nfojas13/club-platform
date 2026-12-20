# Contracts

The single source of truth for the REST API and the WebSocket events. Only lead-architect edits it.

| Folder                                                             | Content                                                         |
| ------------------------------------------------------------------ | --------------------------------------------------------------- |
| `openapi/openapi.json`                                             | Endpoints, parameters, shared responses                         |
| `schemas/common.schema.json`                                       | Money, time, version, paging, problem errors                    |
| `schemas/events.schema.json`                                       | The WebSocket envelope and every event                          |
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
- Receivers ignore fields they do not know. The generator refuses closed objects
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
