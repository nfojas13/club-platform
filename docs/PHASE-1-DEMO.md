# Phase 1 demo

For the human, on this Windows PC with the development setup. It covers the goal of
[architecture/07](architecture/07-phase-1-tasks.md) (the owner creates a branch, a permission set and an
operator; the operator sees and may do only that; revoking signs them out), plus idle sign-out and owner
recovery. About 45 minutes, over 20 of them waiting for the idle part.

**Three PowerShell terminals** (Windows Terminal, not Git Bash), all in `E:\club-platform-agents`:

| Terminal | Used for |
|---|---|
| 1 | setup commands, later the owner recovery |
| 2 | `pnpm dev`, stays running the whole demo |
| 3 | the direct API check; keep it open, it holds the token |

## 0. Start with an empty database (terminal 1)

The demo uses its own Docker volumes, so your development data is kept. Start Docker Desktop, then:

```powershell
git switch main; git pull
pnpm install
```

An `.env` made some time ago can lack lines that the server needs today. These commands add the web app's
address and any missing sign-in keys, then name what else is missing. They print no values.

```powershell
if (-not (Select-String -Path .env -Pattern '^AUTH_ALLOWED_ORIGINS=.*http://localhost:5173' -Quiet)) {
  Add-Content .env '', 'AUTH_ALLOWED_ORIGINS=http://localhost:5173' -Encoding ascii
}
foreach ($k in 'AUTH_JWT_SIGNING_KEY', 'AUTH_IDENTIFIER_HMAC_KEY', 'IDEMPOTENCY_HMAC_KEY') {
  if (-not (Select-String -Path .env -Pattern "^$k=.+" -Quiet)) {
    $v = node -e "console.log(require('crypto').randomBytes(48).toString('base64'))"
    Add-Content .env '', "$k=$v" -Encoding ascii
  }
}
foreach ($k in 'REDIS_PASSWORD', 'DATABASE_URL', 'REDIS_URL') {
  if (-not (Select-String -Path .env -Pattern "^$k=.+" -Quiet)) { "MISSING in .env: $k" }
}
foreach ($k in 'POSTGRES_SUPERUSER_PASSWORD', 'MIGRATION_DATABASE_URL') {
  if (-not (Select-String -Path .env.admin -Pattern "^$k=.+" -Quiet)) { "MISSING in .env.admin: $k" }
}
```

**You should see:** nothing. If a line says `MISSING`, or a file does not exist, fill it in as
`.env.example` and `.env.admin.example` describe ([README](../README.md) step 3) before going on. Then:

```powershell
pnpm stack:down
$env:COMPOSE_PROJECT_NAME = 'club-demo'
pnpm stack:up
pnpm db:bootstrap-roles
pnpm db:migrate
pnpm db:create-owner
```

**You should see:** three healthy containers named `club-demo-...`, "roles ready", "11 applied" and then
questions. Answer with any organization name (remember it exactly), `PHP`, Enter, Enter, user name `owner`,
a display name, a password of 10 characters or more twice, and `yes`.

## 1. Run it (terminal 2)

```powershell
pnpm dev
```

**You should see:** a build, then log lines ending with "api listening" and Vite's
`http://localhost:5173`. Leave it running.

## 2. The owner sets things up (browser)

Open <http://localhost:5173> in a normal Chrome or Edge window and sign in as `owner`.

1. **Branches**, **Add branch**: code `DEMO1`, name `Demo branch`, **Create**.
2. **Permission sets**, **Add permission set**: name `Front desk`, tick only **See branches**, **Create**.
3. **Operators**, **Add operator**: display name `Front Desk`, username `frontdesk`, a temporary password,
   **Create**. Then choose permission set `Front desk` and branch `Demo branch`, **Add access**,
   **Save access**, **Confirm**.

**You should see:** a confirmation after each step.

## 3. The operator may do only that

Open an **InPrivate / Incognito** window on the same address. Sign in as `frontdesk` with the temporary
password.

**You should see:** you must choose a new password first. After that the menu has only **Home** and
**Branches**, and Branches has no "Add branch". Typing <http://localhost:5173/operators> shows **No access**.

Now ask the API directly, past the screens (terminal 3). A window asks for the new password:

```powershell
$base = 'http://localhost:5173/api/v1'
function Get-Code($path) {
  try { (Invoke-WebRequest -UseBasicParsing "$base$path" -Headers @{ Authorization = "Bearer $token" }).StatusCode }
  catch { $_.Exception.Response.StatusCode.value__ }
}
try {
  $token = $null
  $c = Get-Credential -UserName frontdesk -Message 'The password frontdesk chose'
  $json = @{ username = $c.UserName; password = $c.GetNetworkCredential().Password; deviceLabel = 'PowerShell check' } | ConvertTo-Json
  # Windows PowerShell 5.1 does not send a text body as UTF-8, so send the bytes.
  $token = (Invoke-RestMethod -Method Post -Uri "$base/auth/login" -ContentType 'application/json' -Body ([Text.Encoding]::UTF8.GetBytes($json))).accessToken
  Get-Code '/branches'          # 200
  Get-Code '/operators'         # 403
  Get-Code '/permission-sets'   # 403
  Get-Code '/organization'      # 403
} catch {
  "Sign-in failed, nothing else was run: $($_.ErrorDetails.Message) $($_.Exception.Message)"
}
```

**You should see:** `200`, `403`, `403`, `403`. If you see "Sign-in failed", read the `code` printed after it. For
`invalid_credentials`, run the `try` block again and type the password that `frontdesk` chose (not the temporary
one). For any other code, or none, do not keep retrying: repeated failures can lock the sign-in. Do not go on to
step 4 until it works.

## 4. Revoke the session

In the owner's window: **Operators**, `Front Desk`, **Sign out all devices**, confirm.

**You should see:**

- Terminal 3, at once: `Get-Code '/branches'` answers `401`.
- The InPrivate window, within a minute (sooner if you click into it): the sign-in screen, "Your session has
  ended."

## 5. Idle sign-out

In the owner's window, **Organization**: set **Web sign-out when idle (minutes)** to `5` (the smallest), then
**Save changes**. Then:

1. Open a second tab on the same address. **Do not touch mouse or keyboard over the app** (using another
   program is fine; it does not count).
2. **You should see:** after about 4 to 5 minutes, "Still there?" with a countdown. Press **Stay signed in**;
   the app carries on.
3. Leave it again. **You should see:** the warning, then about a minute later **both tabs** on the sign-in
   screen with "You were signed out because the app was not used for a while". Pressing reload does not sign
   you back in.

**Close the browser** (never tried on a real browser before, so watch it): sign in again, close **every**
window of that browser, InPrivate too, and open it again on the same address. **Expected:** the sign-in
screen. If you are still signed in, check that the browser is not set to reopen the last session and not
running in the background ([PRE-LAUNCH](PRE-LAUNCH.md) section 3).

**Sleep** (also untried): sign in, put the PC to sleep for 10 minutes, wake it. **Expected:** the sign-in
screen. Restart `pnpm dev` if it stopped.

Sign in again and set the limit back to `30`.

## 6. Recover the owner account (terminal 1)

Pretend the owner's password is lost.

```powershell
pnpm db:recover-owner
```

Answer: `owner`, the organization name exactly, a new temporary password twice (nothing is shown), `yes`.

**You should see:** "Done. Sign in with the temporary password". The open owner window returns to sign-in
within a minute; the old password is refused; the temporary one works and asks for a new password.

## 7. Optional

- Set **Language** to **Filipino** (at the side, or in the menu on a narrow window): the same screens in Filipino.
- Narrow the window (or the browser's device toolbar, 360 px) to see the phone layout.

Not shown here, because the development server differs from a club's server: the single production address,
the "new version is ready" prompt and certificates. See [PRE-LAUNCH](PRE-LAUNCH.md).

## Back to your development data

Stop `pnpm dev` (Ctrl+C in terminal 2), then in terminal 1:

```powershell
pnpm stack:down
Remove-Item Env:COMPOSE_PROJECT_NAME
pnpm stack:up
```

To delete the demo database afterwards: `docker volume rm club-demo_postgres_data club-demo_proxy_data`.

## Approval

- [ ] I have seen the demo and approve Phase 1 (name, date): ______
