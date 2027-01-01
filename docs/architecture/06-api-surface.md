# 06 - API surface

Status: approved by the human on 2026-12-20. Deliverable 6 of PRODUCT_SPEC section 7. This is an outline: the exact contract lives
in `packages/contracts`, whose README has the rules for changing it. P1-04 added the shared conventions;
endpoints follow from P1-05 (identity and organization are done; later phases follow their own tasks).

## 1. Conventions

| Topic | Rule |
|---|---|
| Base path | `/api/v1`, OpenAPI documented |
| Money | `{ "amountMinor": 5000, "currency": "PHP" }`, integers only |
| Time | ISO 8601 UTC, ending in `Z`, at most microseconds |
| Optional fields | Left out when there is no value, not sent as `null` |
| Errors | RFC 9457 problem JSON with a stable `code`; the UI translates the code |
| Lists | Cursor pagination: `?cursor=&limit=`. The response is `{ items, page: { nextCursor } }`, without `nextCursor` on the last page |
| Branch | Branch-scoped data uses `/branches/{branchId}/...` or checks the row's branch. A row in a branch the operator cannot access returns 404 |
| Concurrent edits | `version` in the body; mismatch returns 409 `stale_version` |
| Idempotency | `Idempotency-Key` header **required** on every money POST and on command POSTs. Missing: 400. Reused with a different body: 422. Repeat: the first response |
| Problem codes | Beyond the shared ones, the contract lists (`KnownProblemCode`): `bad_request`, `method_not_allowed`, `payload_too_large`, `unsupported_media_type`, `not_ready`, `invalid_credentials`, `refresh_token_invalid`, `csrf_check_failed`, `password_change_required`, `temporary_password_expired`, `current_password_incorrect`, `username_taken`, `owner_required`, `last_owner_required`, `cannot_modify_self`, `cannot_grant_permission`, `target_outranks_caller`, `permission_set_name_taken`, `permission_set_in_use`, `system_permission_set_locked`, `branch_code_taken`, `last_branch_required`, `branch_in_use`, and for Phase 2 `setup_key_invalid`, `setup_key_limit`, `device_unknown`, `device_blocked`, `device_removed`, `device_other_branch`, `device_limit`, `duplicate_device`, `client_too_old`, `host_group_name_taken`, `host_group_in_use`, `station_number_taken`, `station_has_pc`, `station_has_no_pc`, `station_offline`, `station_in_use`, `station_unavailable`, `station_retired`, `layout_name_taken`, `member_in_use`, `member_disabled`, `member_not_disabled`, `guest_sign_in_off`, `invalid_staff_code`, `staff_code_not_set`, `wake_unavailable`. Field codes are in `KnownFieldProblemCode` |
| Tokens | Operator access JWT 15 min. Refresh token rotated on use; HttpOnly cookie on web, Keychain / Keystore on mobile |
| Balance | No endpoint writes a balance. Only deposits, payments, refunds and adjustments can be created |

There are four separate audiences, and a token for one is refused by the others: **operator**,
**customer session** (a signed-in customer), **device** (client or Companion), and **public** (read-only).
Phase 2 needs no customer token: a PC acts for its own seat with its device token (ADR 0027).

## 2. REST resources

Permission names are in section 4. "session" means the customer's own session.

### Phase 1: identity and organization

| Method and path | Permission |
|---|---|
| `POST /auth/login`, `POST /auth/refresh` | public, rate limited. Web: the refresh token is only an HttpOnly cookie, and refresh needs the header `X-Requested-With: club-web` and an allowed `Origin`; login refuses an `Origin` that is not allowed (ADR 0017) |
| `POST /auth/mobile/login`, `POST /auth/mobile/refresh` | public, rate limited. Mobile: the refresh token is in the body, for the Keychain / Keystore (the only responses that carry one) |
| `POST /auth/logout`, `GET /auth/me`, `POST /auth/change-password` | any operator (logout also accepts the web refresh cookie). While `mustChangePassword` is set, only these three work |
| `GET /auth/sessions`, `DELETE /auth/sessions/{id}` | own sessions |
| `GET/POST /auth/activity` | any operator, also while `mustChangePassword` is set. Web idle sign-out ([ADR 0021](../adr/0021-web-idle-sign-out.md)): GET reads the time left, POST records real input |
| `GET/POST /operators`, `GET/PATCH /operators/{id}` | `operators.view` / `operators.manage` |
| `POST /operators/{id}/reset-password`, `/disable`, `/enable` | `operators.manage` |
| `POST /operators/{id}/unlock-login` | `operators.manage`, and only an Owner (403 `owner_required`) |
| `GET/DELETE /operators/{id}/sessions` | `operators.manage` |
| `PUT /operators/{id}/assignments` | `operators.manage` |
| `GET /permissions`, `GET /permission-sets`, `GET /permission-sets/{id}`, `GET /permission-sets/{id}/operators` | `operators.view` |
| `POST/PATCH/DELETE /permission-sets[/{id}]` | `permission_sets.manage` |
| `GET/PATCH /organization` | `organization.view` / `organization.manage` |
| `GET /time-zones` | `organization.view` |
| `GET/POST /branches`, `GET/PATCH /branches/{id}`, `POST /branches/{id}/archive` | `branches.view` / `branches.manage` |
| `GET /audit-log` | `audit.view` |
| `GET /status` | public. Only whether the server can serve (200) or not (503 `not_ready`); the check is shared and cached for 5 s |
| `GET /health/live`, `GET /health/ready`, `GET /metrics` | internal network only |

Every operation declares `x-public`, `x-any-operator` or `x-required-permission` (with a scope) in the contract; see [ADR 0017](../adr/0017-identity-contract-decisions.md).

### Phase 2: hosts and sessions

In the contract since P2-01 and P2-02 ([ADR 0027](../adr/0027-phase-2-contract.md)). Paths starting `…` are
under `/branches/{branchId}`.

| Method and path | Who |
|---|---|
| `GET /devices/proof`, `POST /devices/hello`, `POST /devices/token` | public, rate limited. A live setup key is needed; hello adds an unknown PC by itself |
| `GET /devices/me` | device |
| `POST /client/login`, `/client/change-password`, `/client/guest`, `/client/logout`, `/client/staff-unlock`, `GET /client/me` | device |
| `GET/POST …/setup-codes`, `POST …/setup-codes/{id}/revoke` | `devices.manage` |
| `GET …/devices` | `hosts.view` |
| `POST …/devices/{id}/block`, `/allow`, `/remove`, `/replace` | `devices.manage` |
| `GET/POST …/host-groups`, `PATCH/DELETE …/host-groups/{id}` | `hosts.view` / `hosts.manage` |
| `GET …/stations`, `PATCH/DELETE …/stations/{id}` (no create: adding a PC makes the seat) | `hosts.view` / `hosts.manage` |
| `GET/POST …/layouts`, `PATCH/DELETE …/layouts/{id}` | `hosts.view` / `hosts.manage` |
| `GET …/pc-settings`, `PATCH …/pc-settings`, `PUT …/pc-settings/staff-code` | `hosts.view` / `devices.manage` |
| `GET …/live-map` | `hosts.view` |
| `POST …/stations/{id}/commands` (lock, unlock, message, restart, shutdown, wake), `…/service-state` | `hosts.control` |
| `POST …/stations/{id}/sessions`, `…/sessions/{id}/end` | `sessions.manage` |
| `GET/POST /customers`, `GET/PATCH /customers/{id}`, `POST /customers/{id}/reset-password`, `/disable`, `/enable` | `customers.view` / `customers.manage` |

Members belong to the whole club. `customers.view` or `customers.manage` held in **any** branch reaches every
member: view, edit, reset the password, disable and enable ([ADR 0027](../adr/0027-phase-2-contract.md)).
Their other branches do not answer 404. Creating one needs `customers.manage` in the home branch given.

Screenshot, process, file and script commands (`hosts.screenshot`, `hosts.remote_access`) and moving a seat
come later.

### Phase 3: customers, pricing and billing

| Method and path | Permission |
|---|---|
| `GET /customers/{id}/account` (balance and its three parts, read only) | `customers.view` |
| `POST /customers/{id}/ban`, `/unban` | `customers.manage` |
| `POST /customers/{id}/merge` | `customers.merge` |
| `POST /customers/{id}/export`, `/erase` | `customers.privacy` |
| `GET/POST/PATCH /customer-groups`, `/tariffs`, `/time-products` | `pricing.view` / `pricing.manage` |
| `POST /tariffs/{id}/versions` | `pricing.manage` |
| `POST /customers/{id}/close-balance` | `sessions.manage` |
| `GET /sessions/{id}/remaining-time` | `hosts.view`, or session |
| `GET /customers/{id}/deposit-entries`, `/invoices`, `/time-entitlements` | `customers.view` |

### Phase 4: sales, shifts and payments

| Method and path | Permission |
|---|---|
| `POST /registers/{id}/shifts`, `POST /shifts/{id}/close`, `/cash-movements` | `shifts.operate` |
| `GET /shifts/{id}/report` (expected cash is hidden without the second permission) | `shifts.operate` + `shifts.view_expected_cash` |
| `POST /shifts/{id}/force-close` | `shifts.manage` |
| `GET/POST/PATCH /products`, `/product-categories`, `/bundles` | `catalog.view` / `catalog.manage` |
| `POST /invoices` | `sales.create` (+ `sales.discount`, `sales.on_account`) |
| `POST /invoices/{id}/payments` (cash, card, deposit, points) | `payments.take` |
| `POST /invoices/{id}/manual-ewallet-payments` | `payments.manual_ewallet` |
| `POST /invoices/{id}/void` | `invoices.void` |
| `POST /payments/{id}/refunds` | `payments.refund` |
| `POST /customers/{id}/deposit-topups`, `/deposit-withdrawals` | `deposits.topup` / `deposits.withdraw` |
| `POST /payment-intents`, `GET /payment-intents/{id}`, `POST .../cancel` | `payments.take`, or session for own purchases |
| `GET /payment-intents?status=` | `payments.view` |
| `POST /refund-requests/{id}/fallback` | `payments.refund` |
| `GET /payment-exceptions`, `POST /payment-exceptions/{id}/resolve` | `payments.resolve_exceptions` |
| `GET/POST/PATCH /payment-provider-accounts`, `POST .../test` (secrets are write-only) | `payment_providers.manage` |
| `GET /reconciliation-runs`, `GET /settlements` | `reconciliation.view` |
| `POST /webhooks/payments/{providerAccountId}` | Provider verification, not a token |

No endpoint marks an intent as paid, for any role.

### Phases 5 to 10

| Area | Resources | Main permissions |
|---|---|---|
| Notifications | `/notifications`, `/notification-preferences`, `/operator-devices` | any operator, filtered |
| Apps and shell | `/apps`, `/app-groups`, `/deployment-profiles`, `/license-profiles`, `/security-profiles`, `/skins`, `/tasks`, `/variables`, `/orders` | `apps.manage`, `licenses.manage`, `orders.manage` |
| Inventory | `/warehouses`, `/stock-levels`, `/stock-movements`, `/suppliers` | `inventory.view` / `inventory.manage` |
| Marketing | `/discounts`, `/promo-codes`, `/loyalty-rules`, `/customers/{id}/loyalty-adjustments` | `marketing.manage`, `loyalty.adjust` |
| Reservations | `/reservations`, `/queue-entries` | `reservations.manage` |
| Gamification | `/levels`, `/tiers`, `/xp-rules`, `/challenges`, `/badges`, `/seasons`, `/seasons/{id}/leaderboard` | `gamification.view` / `gamification.manage` |
| Gamification actions | `/customers/{id}/xp-adjustments`, `/season-point-adjustments`; `/reward-grants/{id}/approve` | `xp.adjust`; `rewards.approve` |
| Tournaments | `/game-titles`, `/tournaments`, `.../entries`, `.../bracket`, `/teams`, `/team-invitations` | `tournaments.view` / `tournaments.manage` |
| Match day | `/matches/{id}/start`, `/reports`, `/confirm`, `/forfeit`; `/resolve-dispute`; `/override`, `/undo` | `tournaments.operate`; `tournaments.resolve_disputes`; `tournaments.override` |
| Reports | `/reports/{name}`, `/report-schedules`, `/exports` | `reports.view`, `reports.financial`, `reports.export` |
| System | `/backups`, `/plugins`, `/settings` | `backups.manage`, `plugins.manage`, `settings.manage` |
| Customer session | `/client/shop`, `/client/orders`, `/client/challenges`, `/client/season`, `/client/tournaments`, `/client/teams`, `/client/matches/{id}/reports` | session |
| Public | `/public/tournaments/{slug}/bracket`, `/public/leaderboards/{season}` | none; opt-outs hidden |

## 3. WebSocket

One endpoint per audience: `/ws/v1/manager`, `/ws/v1/host`, `/ws/v1/companion`, `/ws/v1/public`. The
token is sent in the first message, not the URL, so it does not reach access logs. The socket is closed
when the session is revoked.
The manager socket is specified in `packages/contracts/README.md` and ADR 0019. Phase 1 has the topic
`branch:{id}` only; P2-14 adds `branch:{id}:map` (`hosts.view`).

```json
{ "id": "uuid", "type": "session.updated", "v": 1, "branchId": "uuid",
  "occurredAt": "2026-12-20T06:00:00Z", "data": { } }
```

- Managers subscribe to topics (`branch:{id}:map`, `branch:{id}:payments`, `tournament:{id}`). Each
  topic needs the same permission as its REST equivalent, checked at subscribe and on permission change.
- Events carry the new state and entity `version`. Clients ignore older versions and refetch over REST
  after reconnecting. `station.updated` goes by `occurredAt` instead, compared with the map's `serverTime`: a
  seat's status changes without its version (a PC goes offline). Nothing depends on receiving every event.

| Direction | Types |
|---|---|
| Server to manager (map events on `branch:{id}:map`) | `station.updated`, `session.updated`, `session.warning`, `order.created`, `shift.updated`, `invoice.updated`, `payment_intent.updated`, `refund_request.updated`, `payment_exception.created`, `notification.created`, `stock.low`, `season.updated`, `leaderboard.updated`, `tournament.updated`, `match.updated`, `operator_session.revoked`, `branch.updated`, `connection.authenticated`, `connection.heartbeat`, `connection.error`, `subscription.updated` |
| Server to host | `host.authenticated`, `host.config`, `host.seat_state` (the whole seat, ADR 0024), `host.command`, `connection.heartbeat`, `connection.error`; later `session.warning`, `payment_intent.updated`, `challenge.progress`, `level.up`, `season.results`, `match.ready`, `chat.message` |
| Host to server (message `type`) | `authenticate`, `heartbeat`, `command_result`, `log`, `recovery_used`; later activity (for AFK), tamper reports and chat |
| Server to Companion | `print.job`, `drawer.open`, `display.show_qr`, `display.clear` |
| Companion to server | `companion.heartbeat`, `job.result`, `scanner.code` |

Host messages report facts about the PC. None can change time, money, XP or a match result directly.

## 4. Permissions

Keys are `area.action`. Each endpoint declares its permission; a start-up check fails if one has none.
Checks use the operator's assignments **for the branch of the data**, read from the database through a
database read on every request (the P1-16 implementation deliberately has no cache, so staleness is zero), so a removed permission stops working at once. `operators.auth_version` and the session row are checked in the same read.

| Area | Keys |
|---|---|
| Organization | `organization.view`, `organization.manage`, `branches.view`, `branches.manage`, `settings.manage`, `audit.view`, `mobile.use` |
| Operators | `operators.view`, `operators.manage`, `permission_sets.manage`, `operators.idle_signout_exempt` (owner-only) |
| Hosts | `hosts.view`, `hosts.manage`, `hosts.control`, `hosts.screenshot`, `hosts.remote_access`, `devices.manage`, `sessions.manage` |
| Customers | `customers.view`, `customers.manage`, `customers.merge`, `customers.privacy` |
| Pricing and catalogue | `pricing.view`, `pricing.manage`, `catalog.view`, `catalog.manage`, `inventory.view`, `inventory.manage` |
| Sales | `sales.create`, `sales.discount`, `sales.on_account`, `invoices.void`, `orders.manage` |
| Money | `payments.view`, `payments.take`, `payments.refund`, `payments.manual_ewallet`, `payments.resolve_exceptions`, `deposits.topup`, `deposits.withdraw`, `payment_providers.manage`, `reconciliation.view` |
| Shifts | `shifts.operate`, `shifts.view_expected_cash`, `shifts.manage` |
| Marketing | `marketing.manage`, `loyalty.adjust`, `reservations.manage` |
| Gamification | `gamification.view`, `gamification.manage`, `xp.adjust`, `rewards.approve` |
| Tournaments | `tournaments.view`, `tournaments.manage`, `tournaments.operate`, `tournaments.resolve_disputes`, `tournaments.override` |
| Apps | `apps.manage`, `licenses.manage` |
| Reports and system | `reports.view`, `reports.financial`, `reports.export`, `backups.manage`, `plugins.manage` |

Suggested presets (editable, except Owner):

| Preset | Summary |
|---|---|
| Owner | Everything except the owner-only keys ([ADR 0021](../adr/0021-web-idle-sign-out.md)); fixed, and at least one active owner must exist |
| Manager | Everything for assigned branches except operators, permission sets, providers, backups, plugins |
| Cashier | Hosts view and control, sessions, customers, sales, payments, top-ups, own shift |
| Tournament staff | Tournament operation and disputes, hosts view |
| Viewer | Read-only and reports |

**No privilege escalation:** an operator can only grant permissions they hold, for branches they
hold them in, and cannot edit their own assignments. Only an owner can create or change an owner.
Owner-only keys are the exception to "hold them": only an owner gives or takes them away, and only an
owner manages an account that has one (ADR 0021).
Phase 1 ships the whole catalogue of keys, so presets do not need rework later.
