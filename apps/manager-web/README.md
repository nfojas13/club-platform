# Manager web

React admin app, installable as a PWA.

## Run it

- `pnpm dev` (repository root): builds, then starts the API, the worker and this app. Needs the local
  stack (`pnpm stack:up`) and a filled-in `.env`.
- `pnpm --filter @club/manager-web dev`: this app only, on <http://localhost:5173>. Run `pnpm build`
  once first. It passes `/api` and `/ws` on to `http://127.0.0.1:<API_PORT>` (3000), so the browser sees
  one origin. That origin must be in `AUTH_ALLOWED_ORIGINS`.
- `pnpm --filter @club/manager-web build` then `preview`: the built app with its service worker, on
  <http://localhost:4173>. Add that origin to `AUTH_ALLOWED_ORIGINS`, or sign-in answers 403.

Sign in with an operator of the local server (`pnpm db:create-owner`, or the demo operators of
`pnpm db:seed`). The refresh cookie is `Secure`: browsers accept it on `localhost` or https only
(Safari needs https).

To work on screens without a server, start the development server with `SAMPLE_PROFILE=1` set: it
shows a made-up, labelled profile. A build never does, and fails if anything from `src/dev/` gets
into it.

## End-to-end tests (`e2e/`)

`pnpm test:e2e` at the repository root builds the server and this app, then runs Playwright: the phase 1
demo in English and Filipino, on a desktop and on a 360 px wide phone. It is not part of `pnpm test`.

- Needs the local PostgreSQL and Redis (`pnpm stack:up postgres redis`), `.env` and `.env.admin`.
- Once per machine: `pnpm --filter @club/manager-web exec playwright install chromium`.
- It makes a database and roles of its own (`club_e2e_<hex>`), loads an owner and the demo data through
  the functions behind `db:create-owner` and `db:seed` (`apps/server/test/e2e/stack.mjs`), and uses free
  ports, so a running `pnpm dev` and the development database are not touched. All of it is removed
  afterwards. A run that is killed outright can leave the database `club_e2e_<hex>` and the roles `e2e<hex>_app` and `e2e<hex>_mig`
  behind; drop all three by hand.
- One test only, after a build: `pnpm --filter @club/manager-web test:e2e --project=phone -g "fil"`.
- A failure leaves a trace in `test-results/` (locally only). It holds throwaway passwords and tokens.
- Expectations take their text from `packages/ui-shared`. Do not add fixed waits; to pass time in the
  browser use `page.clock`.

## Session (`src/auth/`)

- `@club/api-client` keeps the access token in memory; `store.ts` turns its events into screen state.
- Every change of operator gives a new `QueryClient` and rebuilds the screens. Server data must go
  through that client, never into a module variable.
- The profile (`GET /auth/me`) is asked for again every minute while visible and on focus, so a
  revoked session returns to sign-in.

## Rules for screens

- Who the operator is comes from `useOperator()`; hide actions with `can()` from `@club/ui-shared`.
- Use the states in `src/components/states.tsx` for loading, empty, error, offline and no permission.
- Text comes from `useT()`; strings live in `packages/ui-shared`, in English and Filipino.
- Browser storage holds only theme, language and branch (`src/preferences/storage.ts`). Never tokens.
- The service worker caches the built files only. Do not add `runtimeCaching`.
- A new version is only offered (`src/update/`); the app never reloads by itself. There are no lazily
  loaded chunks: adding some would let an old tab ask for files a newer version has removed.
