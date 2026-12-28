# 05 - Monorepo structure

Status: approved by the human on 2026-12-20. Deliverable 5 of PRODUCT_SPEC section 7.

```
/
├─ apps/
│  ├─ server/                 NestJS; one codebase, three entry points
│  │  ├─ src/
│  │  │  ├─ main-api.ts       REST + WebSocket
│  │  │  ├─ main-worker.ts    outbox, jobs, scheduled purges (later: billing, polling)
│  │  │  ├─ main-lan-helper.ts  server discovery on the host network (ADR 0025)
│  │  │  ├─ lan-helper/       its code: no database, application module or secret
│  │  │  ├─ modules/          audit, auth, health, operators, organization, realtime, sessions (more per phase)
│  │  │  ├─ auth/             permission guard and route check
│  │  │  ├─ outbox/, retention/, worker/
│  │  │  ├─ setup/            first owner, owner recovery, demo seed (command line)
│  │  │  ├─ common/           errors, logging, config, validation
│  │  │  └─ db/               Drizzle schema, repositories, transaction runner, idempotency
│  │  ├─ migrations/          numbered, reviewed SQL
│  │  └─ test/                unit, integration and deployment tests
│  ├─ manager-web/            React + Vite PWA: src/{app,features,components}
│  ├─ manager-mobile/         Expo: app/ (routes), src/{features,components,platform}
│  ├─ client-shell/           ClientShell.slnx: Service, UI, Ipc, Core, tests
│  ├─ companion/              Companion.slnx: Service, Drivers, LocalUi, tests
│  └─ webhook-relay/          (Phase 4, proposed) small cloud forwarder
├─ packages/
│  ├─ contracts/              OpenAPI, event schemas, generated TS and C# types
│  │  ├─ openapi/ schemas/    the sources, written by hand
│  │  ├─ generated/           both merged into one OpenAPI document
│  │  ├─ src/                 TypeScript package; types in src/generated/
│  │  └─ csharp/              Club.Contracts project and tests; types in Generated/
│  ├─ domain/                 pure logic: money, billing, intents, xp, seasons, brackets
│  ├─ ui-shared/              i18n, permission map, validation schemas, formatters
│  ├─ api-client/             fetch client, auth refresh, WebSocket client, query hooks
│  └─ windows-shared/         C# server connection used by client and Companion
├─ tools/
│  ├─ simulator/              fake PCs, payments, tournament entries (not built yet)
│  └─ tsconfig/ eslint/       shared configuration
├─ e2e/                       mobile/ (Maestro); web tests: apps/manager-web/e2e
├─ infra/
│  ├─ compose/                development stack: docker-compose.yml, Caddyfile
│  ├─ production/             club server: compose, Dockerfile, Caddyfile, install guide (ADR 0022)
│  └─ backup/                 backup and restore scripts (not built yet)
├─ docs/                      spec, plan, architecture, adr, wiki
├─ .github/workflows/         CI (if GitHub is chosen, Q5 in 08)
├─ docker-compose.yml         includes infra/compose (start it with `pnpm stack:up`)
├─ pnpm-workspace.yaml  turbo.json  package.json  .editorconfig  .env.example
├─ Directory.Build.props      C#: nullable on, warnings as errors
└─ Directory.Build.targets    C#: fails the build if a project turns those off or references another app
```

C# solutions use `.slnx`, the default format of the .NET 10 SDK.

## Changes compared with CLAUDE.md (approved 2026-12-20, Q4; CLAUDE.md lists both packages)

| Addition | Why |
|---|---|
| `packages/api-client` | The spec wants the API client shared by web and mobile. It does network I/O and React hooks, so it belongs in neither `contracts` (pure definitions) nor `ui-shared` |
| `packages/windows-shared` | Both Windows apps need the same device authentication, reconnect and envelope code |
| `apps/webhook-relay` | Spec rule 17. Needed only if the relay option is chosen (ADR 0010) |

## Dependency rules (checked by lint in CI)

One exception, for a test only: `apps/server/test/integration/realtime-client.acceptance.int.test.ts` may
import `packages/api-client` by relative path, to run the shared client against the real gateway. No
other file and no other package. The list is `TEST_EXCEPTIONS` in `tools/eslint/boundaries.mjs`.

```mermaid
flowchart TD
  contracts["contracts"]
  domain["domain"]
  uishared["ui-shared"] --> contracts
  apiclient["api-client"] --> contracts
  server["apps/server"] --> contracts & domain
  web["apps/manager-web"] --> uishared & apiclient
  mobile["apps/manager-mobile"] --> uishared & apiclient
  winshared["windows-shared"] --> contracts
  client["apps/client-shell"] --> winshared
  companion["apps/companion"] --> winshared
  sim["tools/simulator"] --> contracts
  e2e["e2e"] --> contracts
```

- `domain` imports nothing that does I/O, reads the clock or uses randomness; the caller passes these in.
- Web and mobile must **not** import `domain`: the UI shows what the server calculated.
- Web and mobile get contract types only through what `api-client` or `ui-shared` re-export, never from
  `contracts` directly.
- `ui-shared` contains no DOM or React Native imports.
- Apps never import from other apps. Server modules import each other only through their public index.

## Ownership (avoids two builders editing one file)

| Path | Only edited by |
|---|---|
| `packages/contracts`, migration design | lead-architect |
| `apps/server`, `packages/domain` | backend-builder |
| `apps/manager-web`, `packages/ui-shared`, `packages/api-client` | web-builder |
| `apps/manager-mobile` | mobile-builder |
| `apps/client-shell`, `apps/companion`, `packages/windows-shared` | windows-builder |
| `e2e`, `apps/manager-web/e2e`, `tools/simulator`, acceptance tests | test-engineer |
| Root configuration, `infra`, CI | lead-architect (scaffolding) |

`ui-shared` also needs mobile strings. Strings are split into one file per feature and language so that
web-builder can add mobile strings on request without conflicts.

Generated types are committed, and CI regenerates them and fails if the result differs
(`pnpm --filter @club/contracts generate:check`, [ADR 0016](../adr/0016-contract-generators.md)).
