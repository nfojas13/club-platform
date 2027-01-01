# Production stack

One server per club: `proxy` (Caddy with the manager web app), `server-api`, `server-worker`,
`postgres`, `redis` and `lan-helper`. Development uses the other stack (`infra/compose`); the two share nothing.

**This guide is for a Linux server.** A Windows host is not supported for real use: Docker Desktop
needs a signed-in user and hides the client addresses, so the sign-in limits per address would be
shared by everyone.

**Do not expose the server to the internet.** No port forwarding and no public address: the proxy has
no rate limit yet. It serves the club's own network only.

## What the server needs

- A 64-bit Linux that stays on, with internet access while installing and updating (Docker Hub and the
  npm registry; the build downloads from both).
- Git, and Docker Engine with the Compose plugin, from
  [Docker's install guide](https://docs.docker.com/engine/install/). Tested with Engine 29.10.2 and
  Compose 5.8.1. Engine older than 25 or Compose older than 2.20 cannot run this file.
- Docker starting at boot: `sudo systemctl enable --now docker`. The containers then come back by
  themselves after a restart of the machine.
- The right to run Docker: put `sudo` before the commands below, or add the administrator to the
  `docker` group (`sudo usermod -aG docker "$USER"`, then sign in again). That group is as powerful
  as root; give it to nobody else.

## Set up

```bash
umask 022                        # the containers must be able to read the files of the checkout
git clone <repository URL> club
cd club
chmod 644 infra/production/pg_hba.conf
cp infra/production/.env.example infra/production/.env
cp infra/production/.env.admin.example infra/production/.env.admin
chmod 600 infra/production/.env infra/production/.env.admin
```

Fill in both files (they say how). Then, from the `club` folder:

```bash
sh infra/production/club.sh build
sh infra/production/club.sh up -d --wait postgres
sh infra/production/club.sh run --rm db-admin node apps/server/dist/db/cli/bootstrap-roles.js
sh infra/production/club.sh run --rm db-admin     # migrations
sh infra/production/club.sh run --rm setup        # creates the organization and first owner; asks questions
sh infra/production/club.sh up -d --wait
```

`club.sh` is `docker compose` with this folder's compose and env files, so it works in every new
session. Other commands in `apps/server/dist/setup/` run like this:
`sh infra/production/club.sh run --rm setup node apps/server/dist/setup/<name>.main.js`.

The compose file sets `NODE_ENV=production` for the server and its commands, and `TRUST_PROXY=1` for the
API and the `setup` commands. That is how this server is marked as production; there is nothing else to switch. Do not set
`NODE_ENV` in the env files.

Allow only the HTTPS port and **UDP port 47810** (finding the server, below), both from the club's own
network only. **Never forward either port from the router or open it to the internet.** Ports that Docker
publishes are not held back by `ufw` on the server itself; the UDP port of `lan-helper` is, so allow it
there for the PCs' subnet (or their LAN interface) only, never from anywhere:

```bash
sudo ufw allow from <PC subnet, for example 192.168.1.0/24> to any port 47810 proto udp
```

The name in `CLUB_HOSTNAME` must resolve to this machine on the club's
network (router DNS, for example).

## Finding the server (LAN helper)

A club PC looks for the server by broadcasting a question to **UDP port 47810**. `lan-helper` answers the
sender with the HTTPS port (`CLUB_HTTPS_PORT`, or 443) and nothing else. It holds no secret: the PC still
checks the certificate and the setup key before it sends anything.

- It uses the host network, so it listens on every IPv4 address of the machine, whatever
  `CLUB_BIND_ADDRESS` says. Where that is set, it must be the address on the PCs' network.
- Broadcasts do not cross routers or VLANs. PCs on another segment find the server by its name (DNS) or by
  a fixed address in the image.
- It also wakes PCs: when staff ask, the API tells it over a unix socket in the `lan_helper_socket` volume,
  which only these two services mount, and it sends a Wake-on-LAN packet to UDP port 9 of the broadcast
  address of each network of the machine. Nothing from the network can make it send one. No inbound firewall
  rule is needed for this; where the server's outgoing traffic is blocked, allow UDP port 9 to the local
  network (`sudo ufw allow out to <PC subnet> port 9 proto udp`). The PCs need Wake-on-LAN switched on in
  BIOS and network adapter, and must be on a network the server is connected to.
- Nothing else may use the port. If the container keeps restarting, `sh infra/production/club.sh logs
lan-helper` says why; `sudo ss -lunp | grep 47810` shows who holds the port.
- It works on Linux only: Docker Desktop does not pass broadcasts to a container.
- In development it is an ordinary process. Set `LAN_HELPER_HTTPS_PORT` in the `.env` of the repository
  root, which `start:lan-helper` loads, then run `pnpm --filter @club/server build` and
  `pnpm --filter @club/server start:lan-helper`. The value 8443 names the development proxy. That proxy
  listens on `127.0.0.1` only, so another machine gets the answer but cannot connect through it.

## Certificates

Phase 1 uses Caddy's own local authority for `CLUB_HOSTNAME` (real certificates are open question Q6).
Every device that opens the app must trust its root certificate, or the browser warns and the app
cannot be installed as a PWA.

**A device that trusts this root believes any certificate the authority signs, for any website.**

- Install it only on devices the club owns. Never on a customer's or a private device.
- Hand out `root.crt` only. **Never copy `root.key`** out of the server.
- The `proxy_data` volume holds the private key, and backups hold every record of the club. Both are
  secrets: keep copies encrypted and away from other people.
- Remove the root from a device before it is sold, given away or retired.

```bash
sh infra/production/club.sh cp proxy:/data/caddy/pki/authorities/local/root.crt ./club-root.crt
```

Copy `club-root.crt` to each device (menu names differ between versions):

- **Windows:** in an administrator PowerShell, `certutil -addstore -f Root club-root.crt`, then restart
  the browser. Chrome and Edge use this store.
- **Android:** Settings, search for "CA certificate" (under Security, Encryption and credentials),
  install the file and accept the warning.
- **iPhone and iPad:** send or open the file to download the profile; install it under Settings,
  General, VPN and Device Management; **then** switch it on under Settings, General, About, Certificate
  Trust Settings. Without this last step it is not trusted.
- **Firefox** has its own store: Settings, Certificates, View Certificates, Authorities, Import.

To remove it on Windows: `certmgr.msc` or `certlm.msc`, Trusted Root Certification Authorities, the
certificate named "Caddy Local Authority".

## Recover a lost owner account

For an owner who lost the password, is locked out or was disabled, when no other owner can help (another
owner can reset the password in the app). On the server, from the `club` folder, in an interactive terminal
(at the machine or over SSH):

```bash
sh infra/production/club.sh run --rm setup node apps/server/dist/setup/recover-owner.main.js
```

It asks for the owner's user name, the exact organization name, a new temporary password (twice, not shown)
and `yes`. It then enables the account if it was disabled, ends all its sessions, lifts its sign-in lock and
records the recovery in the audit log. Sign in within 72 hours and choose a new password. It creates no
account and gives nobody any permission. What it does in detail:
[apps/server/README.md](../../apps/server/README.md#recovering-an-owner-account-p1-35).

Anyone who can run Docker on this machine can take over an owner account: protect access to the server.

## Update

Migrations only go forward: an older version refuses to start on a newer database. Take a copy of the
database first, and give every update its own image tag so that the previous images stay.

```bash
(umask 077; sh infra/production/club.sh exec -T postgres \
  sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" pg_dump -U postgres -Fc club_platform' > ../club-before-update.dump)
git log -1 --format=%h           # note the running version
# In infra/production/.env set CLUB_VERSION to a new value, for example the date. Note the old one.
umask 022
git pull                         # after a `git checkout` below, first: git checkout main
sh infra/production/club.sh build
sh infra/production/club.sh stop server-api server-worker
sh infra/production/club.sh run --rm db-admin node apps/server/dist/db/cli/bootstrap-roles.js
sh infra/production/club.sh run --rm db-admin
sh infra/production/club.sh up -d --wait
```

If it fails:

- **In `build`:** nothing changed and the old containers keep running. Set `CLUB_VERSION` back and
  `git checkout <old version>`.
- **Later, and `db-admin` printed no `applied` line:** set `CLUB_VERSION` back, `git checkout <old
version>`, then `sh infra/production/club.sh up -d --wait`.
- **After a migration was applied:** the old version cannot start. Keep the new one, read
  `sh infra/production/club.sh logs server-api`, and fix forward. Restoring the copy is not scripted
  or tested yet, so do not delete anything.

Scheduled backups are not built yet (`infra/backup`); the command above also serves as a manual one.

**An existing install** that gets the `lan-helper` service with an update listens on a new port, UDP 47810. Add the firewall rule for it from [Set up](#set-up): the PCs' subnet only, and never forwarded or
open to the internet.

## Data

- `postgres_data` holds the database, `proxy_data` the certificate authority. `down` keeps them;
  **`down --volumes` deletes them without asking.** Never use it on a club.
- Redis keeps nothing.
- The passwords of the application and migration roles change with `.env` / `.env.admin` followed by
  `bootstrap-roles` and `up -d`. The superuser password is only read when the database is first made.

## Known limits

More, for the whole system: [docs/KNOWN-PROBLEMS.md](../../docs/KNOWN-PROBLEMS.md). Before a club uses the
server, work through [docs/PRE-LAUNCH.md](../../docs/PRE-LAUNCH.md).

- The proxy has no rate limit of its own (`apps/server/README.md` asks for one on the sign-in routes;
  Caddy needs a plugin for it).
- An unhealthy container is reported (`club.sh ps`), not restarted. Purge alerts are log lines
  (`club.sh logs server-worker`); watch them from outside.
