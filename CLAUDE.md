# CLAUDE.md — Club Management Platform

This file is read by every agent working in this repository. Follow it exactly.
If something here conflicts with a task description, stop and ask the human.

## 1. What we are building

A management platform for PC gaming clubs and internet cafes (comparable in scope to
Gizmo / ggLeap / SENET, but our own original design and code). First market: the
Philippines (PHP, GCash / Maya / QR Ph), configurable for other countries.

Five apps around one server:

| App | Folder | Stack |
|---|---|---|
| Server (core backend) | `apps/server` | TypeScript, NestJS, PostgreSQL, Redis |
| Manager (web admin) | `apps/manager-web` | React, TypeScript, Vite, TanStack Query |
| Manager Mobile (iOS/Android) | `apps/manager-mobile` | React Native, Expo, TypeScript |
| Client (gaming PC shell) | `apps/client-shell` | C# / .NET 10 (WPF) + Windows service |
| Companion (POS hardware bridge) | `apps/companion` | C# / .NET 10 + local web UI |

Shared code lives in `packages/`:
- `packages/contracts` — OpenAPI spec, WebSocket event schemas, shared TS types
  generated from them. **The single source of truth for all APIs.**
- `packages/domain` — pure business logic shared by server and tests (billing math,
  XP rules, bracket generation). No I/O.
- `packages/ui-shared` — i18n strings, permissions map, validation schemas shared by
  web and mobile.
- `packages/api-client` — HTTP and WebSocket client, token refresh and query hooks shared
  by web and mobile.
- `packages/windows-shared` — C# server connection, device authentication and event
  envelope code shared by the client shell and Companion.

The full product specification is in `docs/PRODUCT_SPEC.md` (the master prompt).
The current phase plan is in `docs/PLAN.md`. Architecture decisions are in
`docs/adr/` (one file per decision).

> If your stack choice differs after the architecture review, update the table above
> and record why in an ADR before writing code.

## 2. How work is organized

The **main Claude Code session acts as the Lead / orchestrator**. Subagents cannot
start other subagents, so the main session is the one that delegates.

| Agent | File | Role |
|---|---|---|
| lead-architect | `.claude/agents/lead-architect.md` | Plans phases, writes contracts and ADRs |
| backend-builder | `.claude/agents/backend-builder.md` | Server, engines, payment module |
| web-builder | `.claude/agents/web-builder.md` | Manager web app |
| windows-builder | `.claude/agents/windows-builder.md` | Client shell + Companion |
| mobile-builder | `.claude/agents/mobile-builder.md` | Manager mobile app |
| test-engineer | `.claude/agents/test-engineer.md` | Tests from the spec, E2E, simulator |
| code-reviewer | `.claude/agents/code-reviewer.md` | Reviews every change, never builds |
| security-auditor | `.claude/agents/security-auditor.md` | Money, payments, auth, permissions |

### The loop for every task
1. **Plan** — lead-architect breaks the phase into small tasks in `docs/PLAN.md`
   (each finishable and testable in under a day), with acceptance criteria.
2. **Contracts first** — any API, event or schema change is made in
   `packages/contracts` (and a migration) **before** builders start.
3. **Build** — one builder per task, on its own branch `feat/<phase>-<short-name>`
   (use a git worktree per builder when running in parallel).
4. **Test** — test-engineer writes tests from the spec and acceptance criteria,
   **not from the builder's code**.
5. **Review** — code-reviewer reviews the diff. security-auditor also reviews if the
   change touches anything in the "High-risk areas" list below.
6. **CI gate** — merge only when lint, type-check, unit, integration and E2E tests
   pass. An agent saying "looks good" is not a gate.
7. **Human demo** — each phase ends with a demo the human approves.

### Rules for agents
- Do only the task you were given. If you find other problems, list them in your
  report instead of fixing them.
- Never edit `packages/contracts` unless you are lead-architect (builders propose
  changes in their report).
- Builders never mark their own work as reviewed or approved.
- Never weaken, skip or delete a test to make it pass. If a test looks wrong, report it.
- Keep changes small: one feature per branch, ideally under ~400 changed lines.
- End every task with a short report: what changed, files touched, how to test it,
  open questions, anything you're unsure about.

## 3. High-risk areas (always need security-auditor review)

- Billing engine, tariffs, time products, deposits, balance, invoices, voids, refunds
- Payment module, payment intents, webhooks, provider adapters, reconciliation
- Shifts and cash handling
- Authentication, sessions, tokens, device registration, permissions/RBAC
- XP / season points / season reset / reward granting
- Tournament entry fees, prizes, and result overrides
- Client shell kiosk lockdown and anything running with elevated Windows privileges
- Any migration that alters money-related tables

## 4. Non-negotiable business rules

The full list (rules 1–32) is in `docs/PRODUCT_SPEC.md` section 3. The ones agents
most often get wrong:

1. **The server is the only authority.** Time charging, XP, eligibility, bracket
   advancement and payment status are decided on the server. Never trust the client
   clock, client-reported balances, or client-reported results without the server's
   validation flow.
2. **Payment priority for play time:** eligible time products first (highest
   priority first), then deposit, then credit if the user group allows it.
3. **Balance is derived, never edited.** Balance = deposits − unpaid invoices −
   unbilled used time. There is no "set balance" endpoint, ever.
4. **Financial records are append-only.** Corrections are new records (void, refund,
   adjustment) with who/when/why. No UPDATE or DELETE on posted money rows.
5. **All money operations run in a DB transaction** and accept an **idempotency key**.
6. **A cashless payment is paid only when the provider confirms it** (verified webhook
   signature or server-side status check). Never from an operator click, a screenshot,
   or a typed reference number, except the explicit "manual e-wallet" mode, which
   requires a permission and stays flagged "unverified".
7. **Credit exactly once.** Duplicate webhooks, retries and race conditions between
   webhook and polling must never double-credit time, deposit, XP or prizes.
8. **XP and points come only from confirmed activity** (billed minutes, fully paid
   invoices). Voids and refunds reverse them.
9. **Season reset is idempotent** and catches up if the server was down at reset time.
10. **Every permission is enforced in the API**, not just hidden in the UI.

## 5. Coding standards

### General
- Money is stored as **integer minor units** (centavos) with a currency code. Never
  floats for money.
- Times are stored in UTC; convert using the organization's time zone (default
  `Asia/Manila`) only for display and schedule rules.
- Every user-facing string goes through i18n (English and Filipino first).
- No secrets in code, logs, client apps or mobile apps. Use environment variables
  and the encrypted settings store.
- Log structured JSON; never log passwords, tokens, API keys or full payment payloads
  containing personal data.

### TypeScript (server, web, mobile, packages)
- `strict: true`. No `any` without a comment explaining why.
- Validate all external input at the boundary (DTOs with class-validator or zod).
- Business logic lives in `packages/domain` or server services, not in controllers
  or React components.
- Formatting with Prettier, linting with ESLint; both must pass.

### C# (client shell, companion)
- .NET 10, nullable reference types enabled, warnings as errors.
- Separate the privileged Windows service from the user-facing UI process; talk over
  named pipes with authenticated messages.
- Everything must survive a crash or reboot: watchdog, auto-restart, reconnect.

### Database
- Every schema change is a migration. Migrations are forward-only in production.
- Foreign keys and NOT NULL by default. Add indexes for every lookup used by the
  live map, billing tick and leaderboards.

## 6. Testing requirements

- Unit test coverage ≥ 90% for: billing math, remaining-time calculation, payment
  intent state machine, XP rules and caps, season reset, bracket generation.
- Every business rule in spec section 3 has at least one named test, e.g.
  `rule-02 uses time products before deposit`.
- Integration tests for every API endpoint, including permission-denied cases.
- Payment tests run against provider **sandboxes** or recorded fixtures, including
  duplicate webhooks, out-of-order webhooks, bad signatures and expired intents.
- E2E: Playwright for web, Maestro or Detox for mobile.
- The host simulator (`tools/simulator`) can fake N gaming PCs, payments and
  tournament entries for load tests and demos.

## 7. Commands

> Fill these in during Phase 1 once the monorepo tooling is chosen.

```bash
# install
pnpm install
# run everything locally
pnpm stack:up && pnpm dev   # stack:up starts Docker with .env and .env.admin; plain "docker compose up" refuses
# checks that CI runs
pnpm lint && pnpm typecheck && pnpm test && pnpm test:e2e
# database
pnpm db:bootstrap-roles   # once per machine: creates the migration and app roles
pnpm db:migrate
pnpm db:check         # fails if the database and the Drizzle schema differ
pnpm db:create-owner  # once per club: the organization and first owner; interactive terminal
pnpm db:seed          # demo club with zones, tariffs, products, members, season, tournament
# Windows apps (run on Windows)
dotnet build apps/client-shell && dotnet test apps/client-shell
```

## 8. Definition of done (per task)

- [ ] Meets the acceptance criteria in `docs/PLAN.md`
- [ ] Contracts updated first (if the API changed) and types regenerated
- [ ] Tests written by test-engineer pass; no tests skipped or weakened
- [ ] code-reviewer approved; security-auditor approved if high-risk
- [ ] CI green
- [ ] i18n strings added, no hard-coded user-facing text
- [ ] Docs/ADR updated if behavior or architecture changed

## 9. What only the human does

- Approves each phase plan and each phase demo
- Business decisions: prices, XP rates, rewards, tournament rules
- Payment gateway onboarding and switching from sandbox to live keys
- Testing on real club PCs, printers, scanners and real payment devices
- Store releases (App Store / Google Play) and production deployments
