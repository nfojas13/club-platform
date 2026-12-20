# Server

NestJS API and worker, one codebase and two entry points that share the modules.

| Entry point          | Command (after `pnpm --filter @club/server build`) | Does                     |
| -------------------- | -------------------------------------------------- | ------------------------ |
| `src/main-api.ts`    | `pnpm --filter @club/server start:api`             | HTTP API under `/api/v1` |
| `src/main-worker.ts` | `pnpm --filter @club/server start:worker`          | Background jobs, no HTTP |

Both read the environment (and `.env` in the repository root if it exists) and stop on SIGTERM or SIGINT.

## Configuration

Checked at start-up. A wrong or missing value stops the process with exit code 1 and a message that names the
variable and never prints its value.

| Variable              | Default       | Notes                                                                                                              |
| --------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------ |
| `DATABASE_URL`        | required      | `postgres://` or `postgresql://`. Not used until P1-07                                                             |
| `REDIS_URL`           | required      | `redis://` or `rediss://`. Not used until a later task                                                             |
| `API_PORT`            | `3000`        | 1 to 65535                                                                                                         |
| `HOST`                | `127.0.0.1`   | Not `localhost`: see `infra/compose/README.md`                                                                     |
| `LOG_LEVEL`           | `info`        | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent`                                                     |
| `SHUTDOWN_TIMEOUT_MS` | `10000`       | Longest wait for requests to finish before exit code 1                                                             |
| `SHUTDOWN_GRACE_MS`   | `1000`        | After a stop signal, `/health/ready` fails for this long before the API closes (0 to 30000). Counts in the timeout |
| `NODE_ENV`            | `development` | `development`, `test` or `production`                                                                              |

## Conventions

- Logs: one JSON object per line with `requestId`. Keys such as `password`, `token`, `authorization`, `cookie`
  and `apiKey`, and credentials inside URLs, are masked in `src/common/logging/redact.ts`.
- Errors: `application/problem+json` as in the contract. Only fixed titles and codes reach the client.
- Input: validate with `ZodValidationPipe` (`src/common/validation`). Unknown fields are refused.
- Dependency injection: always write `@Inject(Token)`. The test runner does not emit decorator metadata.
- Readiness: a module registers its dependency with `HealthService.register(...)`.

These folders arrive with later tasks: `src/db` and `migrations` (P1-07, P1-08), `src/modules` (from P1-11),
`seed` (P1-20), `test` (P1-32).
