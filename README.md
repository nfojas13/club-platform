# Club management platform

A management platform for PC gaming clubs and internet cafes: one server and five apps around it. First
market: the Philippines. What is built so far is **Phase 1, the foundation**: operators, permissions,
branches, sign-in and the audit log. There is no billing, payment, session or tournament code yet, and it
**must not run a real club yet**: see [docs/KNOWN-PROBLEMS.md](docs/KNOWN-PROBLEMS.md).

| App                            | Folder                | State in Phase 1                                   |
| ------------------------------ | --------------------- | -------------------------------------------------- |
| Server (NestJS, PostgreSQL)    | `apps/server`         | working                                            |
| Manager web (React PWA)        | `apps/manager-web`    | working                                            |
| Manager Mobile (Expo)          | `apps/manager-mobile` | scaffold ([README](apps/manager-mobile/README.md)) |
| Client shell (WPF and service) | `apps/client-shell`   | scaffold ([README](apps/client-shell/README.md))   |
| Companion (POS bridge)         | `apps/companion`      | scaffold ([README](apps/companion/README.md))      |

Running a club's server is a different thing from developing: see the
[install guide](infra/production/README.md) (Linux).

## Start it on a clean Windows machine

Commands are for **PowerShell** (Windows Terminal), run from the repository root. Git Bash's own window
cannot ask the questions of the owner and seed commands.

### 1. Install the tools

| Tool           | Version                                                   | Where                                                            |
| -------------- | --------------------------------------------------------- | ---------------------------------------------------------------- |
| Git            | any recent                                                | <https://git-scm.com/download/win>                               |
| Node.js        | 26.15.1 (any 26.x from 26.15.1; other majors are refused) | <https://nodejs.org/>                                            |
| pnpm           | 12.30.1 (`packageManager` in `package.json`)              | <https://pnpm.io/installation>, or `winget install pnpm.pnpm`    |
| Docker Desktop | 4.103.0 tested (Engine 29.10.2, Compose 5.8.1)            | <https://docs.docker.com/desktop/setup/install/windows-install/> |
| .NET SDK       | 10.0.405 or a later 10.0.4xx patch (`global.json`)        | <https://dotnet.microsoft.com/download/dotnet/10.0>              |

The .NET SDK is needed for the Windows apps and for regenerating the API contracts, not to run the server
and the web app. Docker Desktop is free only for small businesses; read its licence.

Start Docker Desktop and wait until it says it is running.

### 2. Get the code and the dependencies

```powershell
git clone <repository URL> club-platform
cd club-platform
pnpm install
```

### 3. Make the two settings files

`.env` holds what the server reads; `.env.admin` holds the database administrator passwords, which the
server never sees. Both are ignored by git. This writes both from the example files with random values (it
is the script CI uses, and it refuses to overwrite an existing file):

```powershell
node .github/scripts/ci-env.mjs
Add-Content .env 'NODE_ENV=development' -Encoding ascii
```

`NODE_ENV=development` is what allows the demo data (step 6). To fill the files by hand instead, copy
`.env.example` to `.env` and `.env.admin.example` to `.env.admin` and follow the comments in them. The
comments use `openssl`, which Windows usually lacks; these do the same:

```powershell
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"      # a password
node -e "console.log(require('crypto').randomBytes(48).toString('base64'))"   # an AUTH_..._KEY
```

If another program already uses port 5432, 6379, 8443, 3000, 3001 or 5173, change it before step 4: see
[Common problems](#common-problems).

### 4. Start PostgreSQL, Redis and the proxy, and prepare the database

```powershell
pnpm stack:up                # waits until the three containers are healthy
pnpm db:bootstrap-roles      # creates the migration and application database users
pnpm db:migrate              # creates the tables
```

### 5. Create the organization and the first owner

```powershell
pnpm db:create-owner
```

It asks for the organization name, currency (`PHP`, **permanent**), time zone, language, user name, display
name and a password of 10 characters or more (not shown). Type `yes` to create. It runs once per database.

### 6. Optional: demo data (development only)

```powershell
pnpm db:seed
```

Type the organization name when asked. It makes two demo branches, four permission sets and the operators
`demo_manager`, `demo_cashier`, `demo_tournament` and `demo_viewer`. **Their temporary passwords are shown
once**, so note them.

### 7. Run

```powershell
pnpm dev
```

This builds, then runs the API, the worker and the web app until you press Ctrl+C. Keep this terminal open
and open <http://localhost:5173>. Use `localhost`, not `127.0.0.1`: the server accepts only the address in
`AUTH_ALLOWED_ORIGINS`.

The proxy at <https://localhost:8443> is only needed to reach the API over HTTPS; the web app in
development does not use it.

To stop: Ctrl+C, then `pnpm stack:down`. Data stays in Docker volumes.

## Checks

```powershell
pnpm lint
pnpm typecheck
pnpm test                    # unit tests; no containers needed
pnpm format:check
pnpm db:check                # database matches the Drizzle schema (needs the stack)
pnpm test:integration        # server against a real PostgreSQL (needs the stack; about 20 minutes)
```

End-to-end tests (Playwright) need the stack, `.env`, `.env.admin` and, once per machine, a browser:

```powershell
pnpm --filter @club/manager-web exec playwright install chromium
pnpm test:e2e
```

They make a database of their own and remove it afterwards, so they do not touch your data. See
[apps/manager-web/README.md](apps/manager-web/README.md).

The Windows apps:

```powershell
dotnet build apps/client-shell
dotnet test --solution apps/client-shell/ClientShell.slnx
dotnet build apps/companion
dotnet test --solution apps/companion/Companion.slnx
```

After changing `packages/contracts`: `pnpm --filter @club/contracts generate`, and `generate:check` to
verify.

## Common problems

| What you see                                                 | What to do                                                                                                                                                                                                                |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm install` refuses the Node version                      | Install Node 26.15.1 or a later 26.x. `node -v` shows which one runs                                                                                                                                                      |
| `pnpm stack:up` cannot connect to Docker                     | Start Docker Desktop and wait                                                                                                                                                                                             |
| `docker compose ...` says to copy `.env.admin.example`       | Use `pnpm stack:up` and `pnpm stack:down`; plain `docker compose` does not read `.env.admin`                                                                                                                              |
| A port is already in use                                     | Change `POSTGRES_PORT`, `REDIS_PORT` or `PROXY_HTTPS_PORT` in `.env`, and the same port inside `DATABASE_URL`, `REDIS_URL` and, in `.env.admin`, `MIGRATION_DATABASE_URL`. For the API set `API_PORT` and `INTERNAL_PORT` |
| Port 5173 is in use                                          | The web app does not move by itself. Stop the other program                                                                                                                                                               |
| Password rejected by PostgreSQL after you edited an env file | The superuser password is only read when the database is first made; run `pnpm db:bootstrap-roles` after changing the other two. See [infra/compose/README.md](infra/compose/README.md)                                   |
| "Run this in an interactive terminal"                        | Use PowerShell or Windows Terminal, not Git Bash, and do not pipe or redirect                                                                                                                                             |
| "An owner already exists"                                    | The database is already set up. Sign in, or see below                                                                                                                                                                     |
| The server says migrations are missing                       | `pnpm db:migrate`                                                                                                                                                                                                         |
| "Too many failed attempts"                                   | Wait the time shown                                                                                                                                                                                                       |
| Signed out right after a quick reload, or a short pause      | A session is renewed at most once in 5 seconds; wait and reload                                                                                                                                                           |
| Lost the owner's password                                    | `pnpm db:recover-owner` (interactive; [details](apps/server/README.md#recovering-an-owner-account-p1-35)). In a club's server: [install guide](infra/production/README.md#recover-a-lost-owner-account)                   |

## Where things are

|                                          |                                                                        |
| ---------------------------------------- | ---------------------------------------------------------------------- |
| Product specification                    | [docs/PRODUCT_SPEC.md](docs/PRODUCT_SPEC.md)                           |
| Phase plan                               | [docs/PLAN.md](docs/PLAN.md)                                           |
| Architecture and decisions               | [docs/architecture](docs/architecture/README.md), [docs/adr](docs/adr) |
| Phase 1 demo script                      | [docs/PHASE-1-DEMO.md](docs/PHASE-1-DEMO.md)                           |
| Known problems                           | [docs/KNOWN-PROBLEMS.md](docs/KNOWN-PROBLEMS.md)                       |
| Checks a person must do before real use  | [docs/PRE-LAUNCH.md](docs/PRE-LAUNCH.md)                               |
| Filipino text to be checked              | [docs/filipino-review.md](docs/filipino-review.md)                     |
| Server settings, database, sign-in rules | [apps/server/README.md](apps/server/README.md)                         |
| Development containers                   | [infra/compose/README.md](infra/compose/README.md)                     |
| Club server (install, update, recovery)  | [infra/production/README.md](infra/production/README.md)               |
| Continuous integration                   | [.github/workflows/README.md](.github/workflows/README.md)             |
