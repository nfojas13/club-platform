# Images of the production stack. Build context: the repository root (see .dockerignore).
# Two targets: "server" (API, worker and the one-off commands) and "proxy" (Caddy with the built
# web app). No secret is an argument, a variable or a file of either image.
# The Node version matches .nvmrc and package.json.

FROM node:26.15.1-trixie-slim AS source
# pnpm must not start an install of its own before `run`: only part of the workspace is here.
ENV CI=true pnpm_config_verify_deps_before_run=false
# The version of "packageManager" in package.json.
RUN npm install --global pnpm@12.30.1
WORKDIR /app
COPY . .

FROM source AS build
RUN pnpm install --frozen-lockfile --filter club-platform --filter "@club/server..." --filter "@club/manager-web..."
RUN pnpm --filter "@club/server..." --filter "@club/manager-web..." run build

# The server with its run-time dependencies only.
FROM source AS server-files
RUN pnpm install --frozen-lockfile --prod --filter "@club/server..."
COPY --from=build /app/apps/server/dist apps/server/dist
COPY --from=build /app/packages/contracts/dist packages/contracts/dist
COPY --from=build /app/packages/domain/dist packages/domain/dist
RUN rm -rf apps/manager-web infra packages/api-client packages/ui-shared tools \
    apps/server/src apps/server/test packages/contracts/src packages/contracts/test \
    packages/domain/src packages/domain/test
# The users of the images only read. A checkout made under a strict umask must not take that away.
RUN chmod -R u=rwX,go=rX /app

FROM node:26.15.1-trixie-slim AS server
ENV NODE_ENV=production
WORKDIR /app
# Owned by root, so the process cannot change its own code.
COPY --from=server-files /app /app
USER node
CMD ["node", "apps/server/dist/main-api.js"]

FROM caddy:2.11.9-alpine AS proxy
# A new named volume copies the owner from these folders.
RUN mkdir -p /data/caddy /config/caddy && chown -R 10001:10001 /data /config
COPY infra/production/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/apps/manager-web/dist /srv/web
RUN chmod -R u=rwX,go=rX /srv/web /etc/caddy/Caddyfile
USER 10001:10001
