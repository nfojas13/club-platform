# 0022 - Production stack of one club

- Status: Accepted (2026-12-28); records what was built in P1-35
- Date: 2026-12-28

## Context
P1-35 needs the built system to run on a club's server: the web app and API on one address, production
settings that cannot be forgotten, and a way to set up, update and recover it. The shape (one server per
club, Docker Compose, Caddy in front, Linux recommended) was approved in
[architecture/01](../architecture/01-tech-stack.md) section 7; this records the decisions taken while
building it (`infra/production`).

## Decision
- **A stack of its own**, separate from development: project `club-production`, own env files, volumes and
  images. Services `proxy`, `server-api`, `server-worker`, `postgres`, `redis`, and two one-off commands in
  the `ops` profile, `db-admin` (roles, migrations) and `setup` (first owner, owner recovery).
- **Built on the club's server** from the git checkout. Images are named `localhost/...` with
  `pull_policy: never`, so nothing of that name is ever fetched. Updating is `git pull` and a new
  `CLUB_VERSION` tag; the previous images stay.
- **Only the proxy is published.** It serves the built web app and passes `/api` and `/ws` to the API, so
  there is one origin. Health and metrics are answered 404 and stay inside the API container.
- **PostgreSQL has no network.** The server reaches it over a unix socket in a tmpfs volume, with a password
  for every login (`pg_hba.conf`). Redis is on an internal network only.
- **Production is set in the compose file**, not in an env file: `NODE_ENV=production`, and for the API
  and the `setup` commands `TRUST_PROXY=1`. Admin credentials are in `.env.admin` and reach only `postgres` and `db-admin`; the server
  refuses to start in production when it sees one.
- **Hardened containers:** fixed non-root users, all capabilities dropped (the proxy keeps the one to bind
  443), `no-new-privileges`, read-only root file systems for proxy and server, pinned image versions.
- **TLS** is Caddy's local authority for `CLUB_HOSTNAME` until Q6 is decided.
- **Caching:** hashed assets for a year; everything with a fixed name, the service worker included,
  `no-store`. A new version is offered to the operator, never forced.
- **Linux only** for real use: Docker Desktop needs a signed-in user and hides client addresses.

## Alternatives
- **Publish images to a registry:** faster installs and updates, but needs a registry, credentials and a
  release process. To revisit when there is more than one club.
- **PostgreSQL over an internal network with TLS:** needs certificates to manage; the socket needs none.
- **A native installation without containers:** more to install and keep in step on each club's machine.
- **Nginx for rate limiting on the sign-in routes:** Caddy was approved and needs a plugin for it; the limit
  is not built (see consequences).

## Consequences
- Installing and updating need internet access (Docker Hub, npm) and several minutes of building.
- No rate limit at the proxy and no scheduled backups yet: the server must not face the internet, and these
  must be solved before real use ([KNOWN-PROBLEMS.md](../KNOWN-PROBLEMS.md)).
- Migrations are forward-only, so an update that applied one cannot be rolled back without a restore, which
  is not scripted.
- One API instance. Anything placed in front of Caddy must change `TRUST_PROXY` and the Caddyfile
  ([ADR 0019](0019-websocket-gateway.md)).
