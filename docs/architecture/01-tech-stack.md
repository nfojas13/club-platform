# 01 - Recommended tech stack

Status: approved by the human on 2026-12-20. Deliverable 1 of PRODUCT_SPEC section 7.

> **Version numbers and support dates here are from memory (marked [verify]).** P1-01 checks each
> against the vendor's site and pins exact versions before anything is installed.

## 1. Summary

| Area | Choice | Main alternative rejected | ADR |
|---|---|---|---|
| Server | TypeScript (strict), NestJS, modular monolith | C# / ASP.NET Core | [0001](../adr/0001-modular-monolith-nestjs.md) |
| Runtime | Node.js, current Active LTS [verify] | Bun / Deno: less proven for this | 0001 |
| Database | PostgreSQL 17 or newer [verify] | MySQL, SQL Server | [0002](../adr/0002-postgres-system-of-record.md) |
| Data access | Drizzle ORM, with migrations as reviewed SQL files | Prisma, TypeORM | 0002 |
| Cache and fan-out | Redis (or Valkey), holding only rebuildable data | Redis as job queue or source of truth | 0002 |
| Durable jobs | Jobs in PostgreSQL (`pg-boss`) | BullMQ on Redis | 0002 |
| Real-time | Plain WebSocket with typed JSON envelopes | Socket.IO, SignalR | [0012](../adr/0012-contracts-first-rest-and-websocket.md) |
| Contracts | OpenAPI + JSON Schema, generating TS and C# types | tRPC, hand-written types | 0012 |
| Manager web | React, Vite, TanStack Query, React Router, shadcn/ui with Tailwind, i18next, PWA | MUI | - |
| Manager Mobile | React Native with Expo (development builds, EAS) | Flutter, PWA only | [0009](../adr/0009-mobile-expo-and-shared-packages.md) |
| Client shell | C# WPF UI + separate Windows service, **.NET 10 LTS proposed** | WinUI 3, Tauri, Electron | [0008](../adr/0008-windows-client-service-ui-split.md) |
| Companion | .NET Windows service + ASP.NET Core UI on localhost | Node service | 0008 |
| TLS / reverse proxy | Caddy in front of the server | Nginx | - |
| Monorepo | pnpm workspaces + Turborepo; `dotnet` solution for C# | Nx | - |
| Tests | Vitest, Testcontainers, Playwright, Maestro, xUnit | Jest, Detox | - |

## 2. Change proposed to the CLAUDE.md stack table: .NET 8 to .NET 10

.NET 8 is an LTS release whose support ended on **10 November 2026** ([Microsoft](https://devblogs.microsoft.com/dotnet/dotnet-8-9-end-of-support/), checked 2026-12-20); today is
20 December 2026. Starting now on .NET 8 would put an unpatched runtime on every gaming PC, under a
service that runs as LocalSystem. .NET 10 is the next LTS, supported to November 2028 (same source).

- Cost of changing now: one SDK install (this machine has only SDK 8.0.428) and edits to CLAUDE.md
  and `.claude/agents/windows-builder.md`. Cost of changing later: retesting the whole client.
- No application code exists yet, so nothing needs porting.
- The human approved this on 2026-12-20 (Q2). CLAUDE.md and the windows-builder agent are updated.

## 3. Why TypeScript for the server rather than C#

Both would work. The deciding points:

- Web, mobile and server share one language, so validation schemas, permission keys and
  `packages/domain` are used directly rather than rewritten.
- The load is modest: 200 hosts mean about 3 to 4 charge transactions per second and 20 heartbeats
  per second. Correctness comes from database transactions, not language speed.

What we give up: C# would share code with the client and Companion, has a native `decimal`, and
installs neatly as a Windows service. We offset that with integer-only money, generated C# contract
types and container deployment. If the owner's developers are mainly C# people, revisit this before Phase 1.

## 4. Why PostgreSQL does most of the work

- The billing design needs row locks, partial unique indexes, exclusion constraints (reservations),
  triggers and restricted roles. PostgreSQL has all of them.
- **Drizzle over Prisma**: we need `SELECT ... FOR UPDATE`, partial indexes and hand-reviewed SQL
  migrations as everyday tools. Prisma reaches several of these only through raw SQL [verify].
  Drizzle is younger, so its version is pinned and its use stays inside repository classes.
- **Jobs in PostgreSQL**: a job is enqueued in the same transaction as the money change that causes
  it, so neither can exist without the other. A Redis queue cannot do that.
- **Redis is disposable**: losing it may slow the system but may never lose money, sessions or XP.
  Uses: WebSocket fan-out between processes, presence cache, leaderboard page cache.

## 5. Windows client shell

| Option | For | Against |
|---|---|---|
| **WPF** (chosen) | Mature, runs on every Windows 10/11 edition, easy Win32 interop, simple install | Older look; needs a styling effort |
| WinUI 3 | Modern visuals | Packaging and full-screen/shell quirks; smaller pool of kiosk experience |
| Tauri + helper | Web skills reused, small | Adds Rust; WebView2 must work before the lock screen can appear |
| Electron | Web skills reused | Memory use matters on a gaming PC |

The process split matters more than the toolkit: a small privileged service owns policy, and an
unprivileged UI shows screens. See ADR 0008. Two facts to check on real machines: which lockdown
features each Windows edition provides (Shell Launcher and Keyboard Filter are, from memory,
Enterprise/Education/IoT only [verify]), and how anti-cheat systems react to keyboard hooks.

## 6. Mobile

Expo lets web and mobile share the API client, queries, validation, permissions and strings. Flutter
would need all of that rewritten in Dart. The costs we accept: Bluetooth receipt printing and
certificate pinning need native modules, so we use Expo **development builds**, not Expo Go; and iOS
builds need EAS or a Mac. Push goes through Expo's service, so push text must carry no personal data.

## 7. Deployment

- One server per club or chain, running Docker Compose: `proxy`, `server-api`, `server-worker`,
  `postgres`, `redis`. Linux is recommended for the server machine.
- The spec also says "Windows". Docker Desktop is designed around a logged-in user and may need a paid
  licence for larger businesses [verify], so it is a poor 24/7 host. Options: a small Linux box, or a
  Linux VM on the Windows machine. See Q7 in 08.
- LAN certificates: browsers and phones reject self-signed certificates by default, which also blocks
  the PWA. Recommended: a real domain whose DNS name resolves to the LAN address, with a certificate
  from a DNS challenge. Self-signed remains as a fallback with fingerprint pinning. See Q6 in 08.

## 8. Toolchain on this machine

Checked on 2026-12-20: .NET SDK 8.0.428 is installed; Node, pnpm, Docker, `gh`, `psql` and a real
Python are not. Phase 1 cannot start until the human approves installs (P1-01).

## 9. Versions checked for P1-01 (2026-12-20)

These replace the [verify] version marks above. Library versions are pinned when P1-02 creates the
workspace. All six tools were installed on 2026-12-20.

| Item | Version | Source | Note |
|---|---|---|---|
| Node.js | 26.15.1 | [release schedule](https://github.com/nodejs/Release/blob/main/schedule.json) | Active LTS since 2026-10-28, supported to 2029-04-30 |
| pnpm | 12.30.1 | winget, [GitHub](https://github.com/pnpm/pnpm/releases) | |
| .NET SDK | 10.0.405 | winget, [support dates](https://devblogs.microsoft.com/dotnet/dotnet-8-9-end-of-support/) | Installs beside SDK 8.0.428 |
| GitHub CLI | 2.108.0 | winget, [GitHub](https://github.com/cli/cli/releases) | |
| WSL | 3.0.5 | [GitHub](https://github.com/microsoft/WSL/releases) | Docker needs 2.1.5 or later |
| Docker Desktop | 4.103.0 | winget, [requirements](https://docs.docker.com/desktop/setup/install/windows-install/) | See below |
| PostgreSQL | 18.7 (container) | [versions](https://www.postgresql.org/versions.json) | Supported to 2030-11-14. 19.0 is one month old, so not chosen |
| Redis | 8.12.2 (container) | [GitHub](https://github.com/redis/redis/releases) | Added by P1-03, checked 2026-12-21. Local stack; runs without persistence |
| Caddy | 2.11.9 (container) | [GitHub](https://github.com/caddyserver/caddy/releases) | Added by P1-03, checked 2026-12-21 |
| NestJS / React / Vite | 12.7.3 / 19.3.1 / 8.4.4 | npm registry | |
| Expo / React Native | 58.1.4 / 0.89.1 | npm registry | Use the React Native version that Expo selects |
| Drizzle ORM | 0.45.4 | npm registry | 1.0 is still a release candidate; recheck at P1-07 |
| pg-boss / Turborepo | 12.43.0 / 2.11.17 | npm registry | |
| TypeScript | 6.0.3 | npm registry | Not 7.1.2: typescript-eslint 8.76.0 needs a version below 6.1.0. Revisit when it supports 7 |
| Vitest / Playwright | 5.1.2 / 1.66.1 | npm registry | Vitest 5 needs Vite as a peer, so Vite 8.4.4 is also a root development dependency |

**Docker Desktop on this development machine**
- It is free for businesses with fewer than 250 employees **and** less than $10 million yearly revenue;
  above either limit it needs a paid plan ([licence](https://docs.docker.com/subscription/desktop-license/)).
- Docker lists Windows 11 Enterprise, Pro and Education. This PC runs **IoT Enterprise** 26H2, which is
  not listed, so support is not stated. It works here: engine 29.10.2 ran a test container. Fallback: Podman 5.8.10 (Apache-2.0).
- The Windows features "Windows Subsystem for Linux" and "Virtual Machine Platform" were turned on on
  2026-12-20 and are active.
