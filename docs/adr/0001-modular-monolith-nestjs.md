# 0001 - Modular monolith in TypeScript and NestJS

- Status: Accepted (approved by the human on 2026-12-20)
- Date: 2026-12-20

## Context
One server in the club runs billing, payments, gamification, tournaments and device control for 200+ PCs.
Staff at a club cannot operate a distributed system. Web and mobile are already TypeScript.

## Decision
One NestJS codebase with clear modules, started as two processes: `server-api` and `server-worker`.
Pure logic lives in `packages/domain`. Modules use each other's exported services, not their tables.

## Alternatives
- **C# / ASP.NET Core**: native decimal type and shared code with the Windows apps, but schemas,
  permissions and domain types would be written twice. Reconsider if the team is mainly C#.
- **Microservices**: more to deploy and monitor, and money changes would span services without one transaction.

## Consequences
- Money, sessions and events can share one database transaction.
- Module boundaries must be enforced by lint, or they will erode.
- C# clients get generated types from the contracts.
