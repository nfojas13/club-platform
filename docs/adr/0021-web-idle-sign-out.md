# 0021 - Web idle sign-out

- Status: Accepted (2026-12-27). The human accepted: closing the browser is best effort (club PCs turn off session restore and background mode); only an Owner manages an exempt account; a sole Owner exempts themself only through a custom set they hold.
- Date: 2026-12-27

## Context
A signed-in Manager web app left unattended stays signed in: the realtime socket and background checks keep
refreshing the session (P1-38). The human decided (2026-12-27): the idle time is set per organization
(default 30 minutes, up to 1440); accounts can be exempted by a permission; closing the browser signs out;
the server enforces the limit from an explicit activity signal (approach A).

Also accepted with it: the web app only (mobile unchanged); only the Owner changes the setting (5 to 1440);
a "Still there?" warning one minute before; only the Owner gives or takes away the exemption, and Owners do
not get it automatically; exempt accounts still sign out when the browser closes and keep the 7-day and
30-day expiries.

## Approaches
- **A (chosen): an explicit "someone is here" signal.** The server keeps each web session's last activity.
  Only the signal and signing in move it. Forgetting to send it signs people out, which is noticed at once.
- **B (rejected): every request counts unless marked as background.** One forgotten mark keeps a session
  alive for ever, and nobody notices.
- **C (rejected): a timer in the web app only.** The server cannot enforce it: a closed, frozen or modified
  app, or a copied token, keeps the session.

## Decision

### Data (migration 0011)
- `organization.web_idle_sign_out_minutes`: integer, NOT NULL, default 30, CHECK 5 to 1440.
- `operator_sessions.last_activity_at`: NOT NULL, default `now()`, so signing in sets it. A refresh, a
  rotation, a password change and every ordinary request leave it alone. `last_used_at` keeps its meaning.

### When a session is idle
A session is **idle-expired** when all of these hold, by the database clock:
1. `app = 'manager_web'`;
2. the operator does not hold `operators.idle_signout_exempt` in an all-branches assignment;
3. `now() >= last_activity_at + web_idle_sign_out_minutes + 60 seconds`.

An idle-expired session is not live, whether or not anyone has revoked its row yet. The 60 seconds are the
allowance for the throttle below (`WEB_IDLE_SIGN_OUT.allowanceSeconds`).

### The activity signal
- `POST /auth/activity` sets `last_activity_at = greatest(last_activity_at, now())` for the caller's own
  session in **one conditional UPDATE** whose WHERE requires a live, not idle-expired session. A late signal
  never revives a session (401). No body, no Idempotency-Key: repeating it is harmless.
- `GET /auth/activity` answers the same `IdleSignOut` and changes nothing.
- Both are `x-any-operator` and work while a password change is due, so typing on that screen counts.
- **Not audited**, the one exception to "every mutating operation is audited": it would be a row per person
  per minute (ADR 0018, F4, keeps routine events out of the audit log). `UNAUDITED_OPERATIONS` in the
  contract generator names it.
- Nothing else counts: not other requests, refresh, the socket's `authenticate`, `subscribe` or `heartbeat`,
  nor background checks.

### Throttle and limit
The web app sends the signal on real input (trusted `keydown`, `pointerdown`, `pointermove` with movement,
`wheel`, `touchstart`; not focus, visibility or scroll events) if its last successful one began at least 60
seconds ago. Input inside those 60 seconds is not reported, so the server can be up to 60 seconds behind the
person. The 60-second allowance covers that: **an active user is never signed out early**, and an idle
session ends between the limit and the limit plus one minute after the last input. A failed signal does not
start the minute; the next input tries again, at most once every 5 seconds. Exempt accounts send it too, so
that the server's time stays true.

### Where it is enforced
| Path | Rule |
|---|---|
| Every authenticated request | The read the permission guard already makes treats an idle-expired session as not live, and the session is ended. 401 `unauthenticated`. Writes that read the session again under lock use the same rule. |
| `POST /auth/refresh` | Rotates only a session that is not idle-expired (also on the grace path); otherwise ends it and answers 401 `refresh_token_invalid`, clearing the cookie. A retired token of such a session is an ordinary 401, not reuse, as for any session that is no longer live. |
| Manager socket | `authenticate` and `subscribe` use the same read. The sweep (every 2 seconds) therefore finds an idle-expired session, ends it, sends `operator_session.revoked` with reason `idle_timeout` and closes with 4401. Socket messages are never activity. |
| Session lists, own session revoke, session cap | An idle-expired session is not listed, revoking it is 404, and sign-in ends the operator's idle-expired sessions before the cap of live sessions is applied, so they never push out a real one. |

There is no new error code: the answers are the ones of any ended session, so nothing new is revealed.

### Ending and audit
Whoever notices first ends it: one conditional UPDATE (`revoked_at`, `revoked_reason = 'idle_timeout'`, the
idle condition in its WHERE) and, only when it changed the row, an audit entry
`operator_session.revoked`, actor system, reason `idle_timeout`, in the same transaction. Exactly one entry
per session. The guard's read is read-only, so this is its own transaction; if it fails, the request is
still refused. A session that nothing ever touches again (a closed browser) is refused from its limit on
and needs no row change; it is revoked at the operator's next sign-in or expires like any other. So the
audit time is when it was noticed, and some idle sessions are never audited, as with today's expiry.

### Changes to live sessions
- **Limit lowered, exemption removed:** nothing to do. The rule reads the current values and the real last
  activity, so a session idle longer than the new limit ends at its next request or socket sweep, without a
  warning. An active person is not affected.
- **Limit raised, exemption given:** a session that was already idle-expired must not come back. The same
  transaction first ends every idle-expired session (under the old values), then writes. This applies to
  `PATCH /organization` when the limit changes, `PUT /operators/{id}/assignments` and
  `PATCH /permission-sets/{id}`.
- **Deployment:** existing sessions get `last_activity_at = last_used_at`. One that has not refreshed within
  the limit is refused at its next use; one in use stays. A tab still running the old web app sends no
  signal and signs out after the limit, until it is reloaded.

### What the web app does
- Learns limit and exemption from `GET /auth/activity` (after sign-in, on load and with each background
  check) and from the answer of each signal. `applies: false` means no timer and no warning.
- Counts down `remainingSeconds` on a monotonic clock. At 60 seconds left it reads again (another tab may
  have been used) and only then shows "Still there?". Its button, or any input, sends a signal at once.
- At zero it reads again. A 401 takes the normal ended-session path; if the server cannot be reached, it
  still clears the screen and shows sign-in. The server is what ends the session.
- On wake, focus and reconnect it reads again before trusting its countdown.
- All tabs share one session, so activity in one keeps all; a sign-out reaches all over the existing channel.
- A reload restores the session through the refresh cookie, unless it is idle-expired. A reload is not
  activity.

### Closing the browser
Web `Set-Cookie` of login and refresh has no `Max-Age` and no `Expires`. Clearing still uses `Max-Age=0`;
`HttpOnly; Secure; SameSite=Strict; Path` are unchanged. The mobile token and every server-side expiry are
unchanged. **This is best effort:** a browser that restores the previous session, or keeps running in the
background, keeps session cookies; closing one tab is not closing the browser. The idle limit is the
backstop (exempt accounts have only the 7-day and 30-day expiries there).

### The setting
`Organization.webIdleSignOutMinutes`, changed through `PATCH /organization` (version, audit
`organization.updated` with old and new value). Sending the field needs `organization.manage` **and** the
Owner set: otherwise 403 `owner_required` and nothing changes, whatever the value.
`Organization.callerAccess.changeWebIdleSignOut` tells the form. No Idempotency-Key, as before: `version`
protects a repeat (409 `stale_version`).

### The exemption permission
`operators.idle_signout_exempt`, in `OWNER_ONLY_PERMISSION_KEYS`. It is in the `operators` area, so it is
organization level: a set that has it can only be assigned for all branches. These are the only departures
from the permission rules of ADR 0017, and they belong in `packages/domain/src/permissions.ts`:

1. **Not in the Owner set.** The Owner set is every catalogue key **except** the owner-only ones, everywhere it
   is computed (`buildGrants`, `/auth/me`, the Owner set's `permissions`). An Owner is exempt only by also
   holding another set with the key.
2. **Giving and taking away.** A set with an owner-only key may be granted, removed, created, edited, renamed
   or deleted only by an Owner, for all branches. The Owner need not hold the key. A non-owner is refused
   even when they hold it (403 `cannot_grant_permission`). `canGrantSet` and the added keys of
   `canEditPermissionSet` follow this.
3. **Managing an exempt account.** `covers` is false when the target holds an owner-only key and the caller
   is not an Owner, so rename, reset, disable, enable, session revoke and assignment changes on another
   exempt account need an Owner (403 `owner_required`). For an Owner, `covers` skips owner-only keys. The
   same holds for removing keys from a set that an exempt account holds. Own-account actions that are
   allowed today (rename, ending own sessions) stay.
4. **Unchanged:** nobody changes their own assignments, so an Owner cannot assign an exempt set to
   themselves; another Owner can (or they add the key to a set they already hold, which rule 2 allows).

`GET /permissions` marks the key `ownerOnly` and says `callerMayGrant` for the caller, because an Owner can
grant it without holding it. The demo presets must not contain it.

Tests that assert "the Owner holds every key" change with rule 1; that is the specified behaviour, not a
weakened test.

## Alternatives for details
- A trailing signal after the last input instead of the allowance: exact to the second in theory, but
  browsers delay timers in background tabs, and a lost trailing signal signs out early.
- A worker job that ends idle sessions: a tidier audit trail, one more moving part, no security gain.
- A new 401 code for idle: the web app already knows from its own countdown, and the socket event names it.
- A flag on the operator instead of a permission: the human asked for a permission.
- Restarting the clock when an exemption is removed: unneeded, because exempt apps send the signal too.

## Consequences
- The guard's read also reads the organization's limit; no index on `last_activity_at` (read by session id).
- Work in another window or program does not count: someone who only glances at the manager app is signed
  out. A display that nobody touches needs the exemption.
- A script or a stolen access token can send the signal and keep a session; the 30-day absolute expiry and
  remote sign-out still apply. The signal proves a client's claim, not a person.
- The rule follows the route that signed in: a mobile session is never idle-expired, also one made by
  something other than the app with `mobile.use`.
- Closing the browser does not tell the server: the session stays refused only from its idle limit on.
- Server and web app must be released together.
