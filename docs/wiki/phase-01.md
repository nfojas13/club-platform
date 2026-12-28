# Phase 1: Foundation

Status: demo approved, 97% (36 of 38 steps complete). Last updated: 2026-12-28.

## Scope

Monorepo for every app and shared package, server skeleton, database and migrations, authentication, operators and permissions, branches, Manager web shell with login.

## Steps

| Step | What it is | Progress |
| --- | --- | --- |
| P1-01 | Approve, verify and install the toolchain | 100% |
| P1-02 | Monorepo scaffold | 100% |
| P1-03 | Local development stack | 100% |
| P1-04 | Contract tooling and shared conventions | 100% |
| P1-05 | Identity and organization contract | 100% |
| P1-06 | Continuous integration | 100% |
| P1-07 | Database access layer and migration runner | 100% |
| P1-08 | Foundation migration and append-only guard | 100% |
| P1-09 | Domain primitives: money, rounding and time | 100% |
| P1-10 | Server skeleton | 100% |
| P1-11 | Audit log | 100% |
| P1-12 | Idempotency | 100% |
| P1-13 | Outbox and worker dispatcher | 100% |
| P1-14 | Operator login | 100% |
| P1-15 | Refresh tokens and session management | 100% |
| P1-16 | Permission guard and branch scope | 100% |
| P1-17 | Operators API | 100% |
| P1-18 | Permission sets API | 100% |
| P1-19 | Organization and branches API | 100% |
| P1-20 | First-run setup and demo seed | 100% |
| P1-21 | WebSocket gateway | 100% |
| P1-22 | Shared UI package | 100% |
| P1-23 | Shared API client | 100% |
| P1-24 | Manager web shell | 100% |
| P1-25 | Web login and session handling | 100% |
| P1-26 | Operators screens | 100% |
| P1-27 | Permission set screens | 100% |
| P1-28 | Organization and branch screens | 100% |
| P1-29 | Manager Mobile scaffold | 33% |
| P1-30 | Client shell scaffold | 100% |
| P1-31 | Companion scaffold | 100% |
| P1-32 | Integration test harness | 100% |
| P1-33 | API acceptance tests | 100% |
| P1-34 | Web end-to-end tests | 100% |
| P1-35 | Documentation and phase demo | 80% |
| P1-36 | Scheduled purge jobs | 100% |
| P1-37 | Login and session follow-ups | 100% |
| P1-38 | Web idle sign-out | 100% |

## Running it locally

See the setup notes in the [local stack guide](../../infra/compose/README.md) and the [server guide](../../apps/server/README.md).

```bash
pnpm install
pnpm stack:up && pnpm dev
```

## Demo and approval

Approved by the human on 2026-12-28, after following [the demo script](../PHASE-1-DEMO.md). What was built: the
server with sign-in, operators, permissions, branches and audit, the Manager web app, idle sign-out, owner
recovery, a production setup, and first versions of the mobile, client shell and Companion apps.

Still open, carried forward rather than done:

- Check in real Chrome and Edge that saving a temporary password keeps your own saved login (P1-35)
- A native speaker checks the Filipino text, before real use (P1-35)
- The mobile app checks that need real devices (P1-29)

[Wiki home](Home.md)
