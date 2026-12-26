# CI workflows

GitHub Actions runs these on every pull request and on every push to `main`.

## The merge rule

**Merge only when every job of every workflow that ran is green.** The repository is private on the
GitHub Free plan, which has no branch protection, so GitHub does not stop a merge. The lead checks
this by hand. Merge through a pull request: a branch that is merged locally and pushed to `main` is
checked only after it is already there.

A missing workflow is not a failure when the change is outside its paths (see below). A cancelled run
is not a pass: look at the newest run of the branch.

## What runs

| Workflow / job    | Runner  | What it does                                                                                       |
| ----------------- | ------- | -------------------------------------------------------------------------------------------------- |
| `CI` / `checks`   | Linux   | install from the lockfile, build, lint, type-check, unit tests, Prettier, contract drift, audit    |
| `CI` / `database` | Linux   | PostgreSQL and Redis from `infra/compose`, roles, migrations, `db:check`, server integration tests |
| `CI` / `e2e`      | Linux   | PostgreSQL and Redis, build, Playwright (Chromium) against the built web app, API and worker       |
| `CI` / `secrets`  | Linux   | Gitleaks over the whole history                                                                    |
| `.NET` / `dotnet` | Windows | restore (locked), build and test every `.slnx` and `.sln`                                          |

`CI` is skipped when a change touches only `docs/`, `.claude/` or Markdown files. The exception is
`docs/architecture/06-api-surface.md`, which a contract test reads. **When a test starts to read
another document, add it to both path lists in `ci.yml`.** A skipped change is also not scanned for
secrets until the next run, which scans the whole history, other branches included, so a finding on
one branch can fail another branch's run.

The `e2e` job uploads nothing, because traces and reports would hold passwords and tokens: reproduce
a failure locally (`pnpm test:e2e`, see `apps/manager-web/README.md`). The job log of a failing run can
still show the throwaway password or token; they are of no use once the runner and its database are
gone.

GitHub reads only the first 300 changed files
when it applies the path lists, so for a very large change check that both workflows started. A newer
push also cancels an unfinished run on `main`, so not every commit on `main` is checked by itself.

`.NET` runs only when C#, `packages/contracts`, a C# build setting or the workflow itself changes. A
new C# project must be listed in a solution, or it is not built.

Versions come from the repository: Node from `.nvmrc`, pnpm from `packageManager` in `package.json`,
.NET from `global.json`. Every action is pinned to a commit, with its version in a comment.

No repository secret exists or is needed. The `database` job writes `.env` and `.env.admin` with
random values (`.github/scripts/ci-env.mjs`; the `e2e` job does the same). A new required setting in an example file must be added
to that script.

## Reading a failure

Open the run, then the red job, then the first red step. In `checks` the steps after the install all
run even when an earlier one failed, so look at each.

| Step                   | What to do                                                                                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Install                | `pnpm-lock.yaml` does not match a `package.json`: run `pnpm install` and commit the lockfile                                                            |
| Lint, Type-check, test | run the same `pnpm` command locally. A missing Filipino or English text fails here                                                                      |
| Formatting             | `pnpm format`                                                                                                                                           |
| Contract drift         | `pnpm --filter @club/contracts generate`, then commit the result                                                                                        |
| Dependency audit       | a dependency has a published vulnerability. It can turn red without any change here: upgrade it, or override it in `pnpm-workspace.yaml` with a comment |
| `db:check`             | the migrations and the Drizzle schema differ                                                                                                            |
| Integration tests      | the last lines of the PostgreSQL and Redis logs are in the step "Container logs"                                                                        |
| Scan the history       | if the value is real, **replace it at its source first**. If it is invented, add that one value and its file to `.gitleaks.toml`, with the reason       |

A test that passes on Windows and fails here usually depends on the letter case of a file name, on
backslashes, or on timing. Do not skip it.

## Minute budget

The Free plan includes $12 of compute a month for private repositories. Each job is rounded up to a
whole minute. A Linux 2-core minute costs $0.006 and a Windows minute $0.010 (check the current
rates under **Settings > Billing**, where the use so far is also shown).

Measured on the first pull request (December 2026): `database` 14 minutes, `checks` 5, `secrets` 1,
`.NET` 1. A run of everything is about 20 Linux minutes and 1 Windows minute, or about $0.13, so the
month covers about 90 such runs. The merge to `main` runs everything again. The `e2e` job was added
after that measurement and has not been measured; expect a few more minutes for each run.

To save minutes: a newer push cancels the older run of the same branch, document-only changes are
skipped, and Windows starts only for C# and contract changes. Run the checks locally before pushing,
and group small commits into one push. When the minutes are used up, jobs do not start; that is not a
pass, so nothing is merged until they run.
