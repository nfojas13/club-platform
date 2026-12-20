# 0002 - PostgreSQL holds everything that matters; Redis is disposable

- Status: Accepted (approved by the human on 2026-12-20)
- Date: 2026-12-20

## Context
Money, sessions, XP and jobs must survive restarts. The spec allows Redis for caches and queues.

## Decision
PostgreSQL is the only system of record. Data access uses Drizzle, with migrations kept as reviewed SQL.
Durable jobs use `pg-boss`, inside PostgreSQL. Redis is used for pub/sub and caches that can be rebuilt.
Login limits are in PostgreSQL, so a Redis failure cannot switch them off.

## Alternatives
- **BullMQ on Redis**: popular, but a job and the money change that caused it could not commit together.
- **Prisma**: most popular ORM, but row locks and partial indexes need raw SQL [verify], and we need them daily.
- **No Redis at all**: possible for one club. Kept because the spec and CLAUDE.md name it and it allows several API processes.

## Consequences
- One backup contains everything.
- Drizzle is younger than Prisma: pin its version and keep it inside repositories.
