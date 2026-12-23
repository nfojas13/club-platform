# Manager web

React admin app, installable as a PWA.

## Run it

- `pnpm dev` (repository root): builds, then starts the API, the worker and this app. Needs the local
  stack (`pnpm stack:up`) and a filled-in `.env`.
- `pnpm --filter @club/manager-web dev`: this app only, on <http://localhost:5173>. Run `pnpm build`
  once first. It passes `/api` and `/ws` on to `http://127.0.0.1:<API_PORT>` (3000), so the browser sees
  one origin. That origin must be in `AUTH_ALLOWED_ORIGINS`.
- `pnpm --filter @club/manager-web build` then `preview`: the built app with its service worker, on
  <http://localhost:4173>.

There is no sign-in yet (P1-25). The development server shows a made-up, labelled sample profile; a
build shows the signed-out screen, and fails if anything from `src/dev/` gets into it.

## Rules for screens

- Who the operator is comes from `useOperator()`; hide actions with `can()` from `@club/ui-shared`.
- Use the states in `src/components/states.tsx` for loading, empty, error, offline and no permission.
- Text comes from `useT()`; strings live in `packages/ui-shared`, in English and Filipino.
- Browser storage holds only theme, language and branch (`src/preferences/storage.ts`). Never tokens.
- The service worker caches the built files only. Do not add `runtimeCaching`.
