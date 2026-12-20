# 0012 - Contracts first: OpenAPI REST and plain WebSocket events

- Status: Accepted (approved by the human on 2026-12-20)
- Date: 2026-12-20

## Context
TypeScript and C# programs, built by different agents at the same time, must agree on every message.

## Decision
`packages/contracts` holds OpenAPI and JSON Schema files. TypeScript and C# types are generated from them
and CI refuses outdated output. Commands use REST. WebSocket carries small typed events over the plain
protocol; clients refetch over REST after reconnecting.

## Alternatives
- **tRPC**: excellent between TypeScript programs, but C# cannot use it.
- **Socket.IO**: reconnect and rooms built in, but its own protocol needs matching C# libraries.
- **SignalR**: good for C#, unnatural on a Node server.
- **Generating the contract from server code**: contracts would follow the code, not lead it.

## Consequences
- We write reconnect and topic handling ourselves, once in TypeScript and once in C#.
- No client depends on receiving every event.
