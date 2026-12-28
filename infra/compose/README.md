# Local stack

PostgreSQL, Redis and a TLS proxy for development. The `docker-compose.yml` in the repository root
includes the one in this folder, so run every command **from the repository root**. This is not the
production setup for a club.

## Start

1. Start Docker Desktop.
2. Copy `.env.example` to `.env` and `.env.admin.example` to `.env.admin`, and fill in the passwords. The files show
   how to generate them. The superuser password is in `.env.admin` on purpose: the API and the worker read only
   `.env`.
3. Run `pnpm stack:up` (it is `docker compose --env-file .env --env-file .env.admin up -d --wait`). Plain
   `docker compose up -d` does not see `.env.admin` and stops with a message. `pnpm stack:down` is the matching `down`.

Run every other `docker compose` command with both env files too, as written below.
`docker compose --env-file .env --env-file .env.admin ps` should then show three services as `healthy`.

| Service    | Address                  | Login                                                               |
| ---------- | ------------------------ | ------------------------------------------------------------------- |
| PostgreSQL | `127.0.0.1:5432`         | user `postgres`, database `club_platform`, password in `.env.admin` |
| Redis      | `127.0.0.1:6379`         | password in `.env`                                                  |
| Proxy      | `https://localhost:8443` | none                                                                |

The ports can be changed in `.env`. The proxy does not use 443 because other software often does.

Whenever the API is not running, the proxy answers with status 502 and the code
`api_unreachable`. That is expected. `https://localhost:8443/__proxy/health` answers `ok` without the
API.

With Docker Desktop the API must listen on `127.0.0.1`, not `localhost`: Node can take `localhost` as
IPv6 only, and the proxy then reports `api_unreachable` although the API is running. Docker on Linux
cannot reach `127.0.0.1` of the host, so there the API needs an address that containers can reach.

## Stop and reset

| Command                                                               | Containers | Database | Local certificate authority |
| --------------------------------------------------------------------- | ---------- | -------- | --------------------------- |
| `docker compose --env-file .env --env-file .env.admin stop`           | stopped    | kept     | kept                        |
| `pnpm stack:down`                                                     | removed    | kept     | kept                        |
| `docker compose --env-file .env --env-file .env.admin down --volumes` | removed    | deleted  | deleted                     |

**The last one is the reset command.** It deletes all local data without asking. For an empty database
afterwards: `pnpm stack:up`, `pnpm db:bootstrap-roles`, `pnpm db:migrate`.

Redis always starts empty. It holds only data that can be rebuilt
([ADR 0002](../../docs/adr/0002-postgres-system-of-record.md)), so saving it would only hide code that
relies on it by mistake.

The containers do not start again by themselves after a reboot; run `pnpm stack:up`.

## Good to know

- **After any change to `.env` or `.env.admin`**, run `pnpm stack:up`. A restart of the containers does not
  read the files.
- **Changing the PostgreSQL superuser password.** PostgreSQL stores it when the database is first
  created. After editing `POSTGRES_SUPERUSER_PASSWORD` in `.env.admin`, either reset, or also run
  `docker compose --env-file .env --env-file .env.admin exec postgres psql -U postgres -c "\password"` and
  type the same password.
- **Testing a database login.** Inside the container PostgreSQL accepts any password, so test logins
  through the published port, not with `docker compose exec`.
- **Secrets in output.** `docker compose config` and `docker inspect` show passwords. Do not paste their
  output into issues or CI logs.
- **Database roles.** `postgres` is a superuser and ignores table permissions. The migration and application roles
  come from `pnpm db:bootstrap-roles`, which can be run again, and not from the image's first-start scripts, which are
  skipped when the database already exists. See `apps/server/README.md`.
- **Several copies of the repository.** Git worktrees share one stack, because the project name
  `club-platform` is fixed. For a separate one, set `COMPOSE_PROJECT_NAME` and different ports in that
  copy's `.env`.
- **After editing the Caddyfile**, run
  `docker compose --env-file .env --env-file .env.admin up -d --force-recreate proxy`.

## Optional: trust the local certificate

Browsers warn about `https://localhost:8443` because its certificate comes from the proxy's own
authority. You can accept the warning, or trust the authority for your Windows user in PowerShell and confirm the
Windows prompt:

```powershell
docker compose --env-file .env --env-file .env.admin cp proxy:/data/caddy/pki/authorities/local/root.crt $env:TEMP\club-root.crt
Import-Certificate -FilePath $env:TEMP\club-root.crt -CertStoreLocation Cert:\CurrentUser\Root
```

Whoever can read the proxy's volume could then create certificates this user trusts, so do this only
on a development machine. To undo it, run `certmgr.msc` and delete the certificate whose name starts with "Caddy Local Authority" under
Trusted Root Certification Authorities. A reset creates a new authority: delete the old one, then
repeat the two commands.

## Reaching it from phones or other PCs

Not possible on purpose: every port is bound to `127.0.0.1`. When a task needs it, change only the
proxy's port binding, add the name that other devices will use to the Caddyfile, and allow the port in
Windows Firewall. Those devices must also trust the certificate, which is open question Q6 in
[08](../../docs/architecture/08-questions-and-risks.md). Never publish PostgreSQL or Redis.

## Without Docker Desktop

**Untested.** Podman (free, Apache-2.0) with a Compose provider may run the same files: use
`podman compose` in place of `docker compose`. Check that the ports are still bound only to
`127.0.0.1` and that the proxy reaches the API.
