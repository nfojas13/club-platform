# 03 - Database schema

Status: approved by the human on 2026-12-20. Deliverable 3 of PRODUCT_SPEC section 7. This is the target design for all phases.
Each phase creates only its own tables; Phase 1 creates only section 3.

## 1. Conventions

| Topic | Rule |
|---|---|
| Names | `snake_case`, plural tables. The API uses the same words in `camelCase` |
| Keys | UUIDv7 made by the server. Human numbers (`invoice_no`, `shift_no`) come from `document_counters`, per branch, taken under a row lock so a rollback leaves no gap |
| Money | `bigint` minor units, column suffix `_minor`, with `currency char(3)` on the header row. No `numeric`, no floats |
| Rates | Percentages in basis points, suffix `_bp` (10000 = 100%) |
| Time | `timestamptz`, stored in UTC. Local schedules use `time` + weekday, read in the organization's zone |
| Defaults | `NOT NULL` and foreign keys unless marked nullable. Enums are `text` + `CHECK` |
| Editing | Editable configuration rows carry `version int`; a stale update gets HTTP 409 |

### Four kinds of table

| Mark | Meaning | UPDATE / DELETE by the app |
|---|---|---|
| **[F]** fact | Posted record: money, points, XP, audit | Never |
| **[P]** projection | Totals or status derived from facts, rebuildable | Only in the transaction that writes the fact |
| **[W]** workflow | Operational state machine (session, intent, match) | Guarded transitions, each logged |
| **[C]** configuration | Edited by staff | Yes, versioned and audited |

**How append-only rows coexist with status changes** ([ADR 0003](../adr/0003-append-only-facts-and-projections.md)).
An invoice never has its status edited, because the status is not on the invoice. `invoices` [F] holds
what was sold. Payments, refunds and voids are further [F] rows. `invoice_states` [P] holds the
current status and can be recalculated from them. Shifts work the same way: open means no
`shift_closings` row exists.

Enforcement has two layers: the app's database role is granted only `SELECT, INSERT` on [F] tables,
and triggers (`ENABLE ALWAYS`, so also in replica mode) raise an error on `UPDATE`, `DELETE` and `TRUNCATE`, even for
the table owner. Migrations run under another role. A table becomes [F] by calling `club_append_only()` in its migration
(ADR 0018), and the server refuses to start if a registered [F] table lost its triggers.

**Provenance columns.** Every money [F] row includes: `branch_id`, `shift_id`, `register_id`,
`actor_type` (operator / customer / system), `operator_id` (nullable), `device_id` (nullable), `app`
(manager_web / manager_mobile / client / companion / server), `occurred_at`, `recorded_at`.
The diagrams show this as `provenance`. `usage_charges` is the exception: it is written by the engine,
not at a register, so it has no shift. The invoice that bills it does.

### Glossary (spec word to table)

| Spec | Table |
|---|---|
| User / member, guest account | `customers` (`kind` = member or guest) |
| User group | `customer_groups` |
| Host, endpoint | `stations` (`kind`), with PC-only fields in `hosts` |
| Zone | `host_groups` |
| Time product owned by a member | `time_entitlements` |
| Provider transaction log | `provider_events` |
| Payment provider | `payment_provider_accounts` |
| Registration (entry) | `tournament_entries` |

## 2. Rounding rule for money

1. Intermediate results stay exact integers in a finer unit. Never round, then multiply.
2. Round once, **half up to the nearest centavo** (on the magnitude, so refunds mirror sales).
3. Per-minute charges round the **cumulative** amount, so no drift builds up (see 04 section 3).
4. Discount and tax round per invoice line. The total is the sum of rounded lines.
5. Splitting an amount uses largest remainder, so the parts always add up.
6. A reversal copies the original posted amounts with the sign reversed. It is never recalculated.

## 3. Foundation (Phase 1)

```mermaid
erDiagram
  organization ||--|{ branches : has
  operators ||--o{ operator_assignments : given
  permission_sets ||--o{ operator_assignments : used_in
  branches |o--o{ operator_assignments : limits
  permission_sets ||--o{ permission_set_items : contains
  operators ||--o{ operator_sessions : signs_in
  operator_sessions ||--o{ operator_session_retired_tokens : rotated_from
  outbox_events ||--|{ outbox_deliveries : fans_out
  organization {
    uuid id PK
    text name
    char currency "ISO 4217, default PHP"
    text time_zone "default Asia/Manila"
    text default_locale
    int web_idle_sign_out_minutes "5 to 1440, default 30"
    int version
  }
  branches {
    uuid id PK
    text code UK
    text name
    text status "active or archived"
    int version
  }
  operators {
    uuid id PK
    text username UK "case-insensitive"
    text display_name
    text password_hash "Argon2id"
    text pin_hash "nullable"
    text status "active or disabled"
    bool must_change_password
    timestamptz must_change_by "nullable, temporary password expiry"
    int auth_version "bump drops cached access"
    int version
  }
  permission_sets {
    uuid id PK
    text name UK
    text system_key "nullable, e.g. owner"
    int version
  }
  permission_set_items {
    uuid permission_set_id PK
    text permission_key PK
  }
  operator_assignments {
    uuid id PK
    uuid operator_id FK
    uuid permission_set_id FK
    uuid branch_id FK "null means all branches"
  }
  operator_sessions {
    uuid id PK "the refresh-token family and the JWT sid"
    uuid operator_id FK
    text app "manager_web or manager_mobile"
    text device_label "nullable"
    text refresh_token_hash UK "current token only"
    timestamptz created_at
    timestamptz last_used_at
    timestamptz last_activity_at "web idle sign-out, ADR 0021"
    timestamptz expires_at "min(last use + 7 days, absolute)"
    timestamptz absolute_expires_at "created_at + 30 days"
    timestamptz revoked_at "nullable"
    text revoked_reason "nullable"
    int password_change_failures
  }
  operator_session_retired_tokens {
    text token_hash PK "a replaced refresh token"
    uuid session_id FK
    timestamptz retired_at
  }
  login_attempts {
    bigint id PK
    text kind "login, password_change, customer_login, staff_unlock"
    text identifier_hash
    inet ip
    bool succeeded
    timestamptz attempted_at
    uuid device_id "nullable, FK to devices (section 4)"
  }
  audit_log {
    uuid id PK
    text actor_type "operator, customer, device, system"
    uuid actor_id "nullable"
    text action
    text entity_type
    uuid entity_id
    uuid branch_id "nullable"
    text app
    uuid device_id "nullable, FK to devices (section 4)"
    jsonb changes "secrets removed"
    text reason "nullable"
    timestamptz occurred_at
  }
  idempotency_keys {
    text scope PK "actor type and id"
    text key PK
    text request_hash "HMAC-SHA-256, hex"
    int response_status
    jsonb response_body
    timestamptz created_at
  }
  outbox_events {
    uuid id PK
    text type
    int schema_version
    text aggregate_type
    uuid aggregate_id
    jsonb payload
    timestamptz occurred_at
  }
  outbox_deliveries {
    uuid event_id PK
    text consumer PK
    text status
    int attempts
    timestamptz next_attempt_at
    uuid lease_token "fences the result; null when not leased"
    timestamptz leased_until
    text last_error "class and code only"
    timestamptz delivered_at
    timestamptz failed_at
  }
  settings {
    uuid id PK
    uuid branch_id "null means organization"
    text key
    jsonb value "null for a secret"
    bytea encrypted_value "secrets only"
    int version
  }
```

Notes
- `organization` holds exactly one row (unique index on a constant).
- `operator_assignments`: unique on (operator, set, branch) with nulls treated as equal. An operator's
  allowed branches are the branches in their assignments. The last active owner cannot be removed.
- `audit_log` is [F]; `operator_sessions` and `outbox_deliveries` are [W]. `outbox_events` and
  `operator_session_retired_tokens` are only added to (no UPDATE right), without an append-only trigger, so that a later
  retention job can purge them.
- **Session model** ([ADR 0018](../adr/0018-foundation-schema-decisions.md)): `operator_sessions` holds one row
  per refresh-token **family**. Its `id` is the JWT `sid` and never changes. `refresh_token_hash` (SHA-256 of a
  256-bit random token, hex) is the current token only. A rotation is one conditional `UPDATE ... WHERE
  refresh_token_hash = $old AND revoked_at IS NULL AND expires_at > now()` that sets the new hash and
  `last_used_at`/`expires_at`; a trigger files the old hash in `operator_session_retired_tokens` in the same transaction
  (the service never inserts there). A token that is not
  current but is retired means reuse: the family is revoked (`revoked_reason = 'refresh_reuse_detected'`). An unknown
  hash is an ordinary 401. `expires_at` = min(`last_used_at` + 7 days, `absolute_expires_at`); `absolute_expires_at`
  = `created_at` + 30 days and never changes. `GET /auth/sessions` lists the rows of the operator that are not revoked
  and not expired: one entry per family. `password_change_failures` counts wrong current passwords of this session.
- `operators` also needs `must_change_by` (expiry of a temporary password, only while `must_change_password`).
  `login_attempts.identifier_hash` is a keyed HMAC-SHA-256 (hex) of the normalized username; `kind = 'password_change'`
  rows count wrong current passwords per operator (identifier = HMAC of the operator id). `idempotency_keys.request_hash`
  is an HMAC-SHA-256 (hex), never a plain hash; its `scope` is the caller, the method and the concrete path (for example
  `operator:<id>:POST:/api/v1/operators`). Constraints the diagram cannot show: `settings_scope_key_key` is
  `UNIQUE NULLS NOT DISTINCT (branch_id, key)`; `operator_session_retired_tokens_session_idx` serves the cascade and the
  family lookup.
- `permission_sets` holds one system row, `owner`, inserted by the migration with no items: the Owner set is every key
  of the catalogue, computed when needed. A row with `system_key` cannot be updated or deleted (trigger).
- Case-insensitive uniqueness uses unique indexes on `lower(...)`: `operators.username`, `branches.code`,
  `permission_sets.name`. `organization.id` and `currency`, `branches.code`, `operators.id` and the identity columns of
  sessions and settings cannot be changed (trigger).
- Indexes: `operator_sessions(operator_id) WHERE revoked_at IS NULL`;
  `login_attempts(identifier_hash, attempted_at)` and `(ip, attempted_at)`;
  `audit_log(entity_type, entity_id, occurred_at)`, `(actor_id, occurred_at)`, `(branch_id, occurred_at)`, and
  `(occurred_at DESC, id DESC)` for the unfiltered list;
  `outbox_deliveries(consumer, next_attempt_at) WHERE status = 'pending'`;
  `idempotency_keys(created_at)` for the 24 hour purge; `operator_assignments(permission_set_id)` and
  `(branch_id) WHERE branch_id IS NOT NULL` for the "in use" checks;
  `operator_sessions(least(expires_at, revoked_at))` for the session purge.
- **Rights of the application role** (exact; nothing gets TRUNCATE, TRIGGER or REFERENCES):

  | Table | SELECT | INSERT | UPDATE | DELETE |
  |---|---|---|---|---|
  | organization, branches, operators, operator_sessions, outbox_deliveries | yes | yes | yes | no |
  | permission_sets, settings | yes | yes | yes | yes |
  | permission_set_items, operator_assignments | yes | yes | no | yes |
  | login_attempts, idempotency_keys, audit_log [F], outbox_events | yes | yes | no | no |
  | operator_session_retired_tokens (written by a trigger) | yes | no | no | no |

  `login_attempts` (90 days) and `idempotency_keys` (24 hours) are purged only through `purge_login_attempts()` and
  `purge_idempotency_keys()`, which never delete newer rows. Sessions that ended (revoked or expired) more than 90 days
  ago are deleted with their retired tokens only through `purge_session_history()` (migration 0010, batched; ADR 0018).
  Routine and anonymous events (failed logins, repeated reuse
  of a revoked family) go to `login_attempts`; only state transitions are audited (ADR 0018, audit volume).
- **The append-only guard**: `club_append_only('public.table')` (migration 0002) adds a row trigger for
  UPDATE and DELETE and a statement trigger for TRUNCATE, both `ENABLE ALWAYS`, and takes UPDATE, DELETE, TRUNCATE,
  TRIGGER and REFERENCES from every role except the owner. The owner is stopped by the trigger. Details and the
  pattern for later migrations: [server README](../../apps/server/README.md) and ADR 0018.
- **Migration 0004 additions** (ADR 0018, "Second hardening round"): `audit_log.changes` is checked at every depth for secret-looking keys and string values (`audit_log_changes_keys_v2_check`); a `settings` key whose last segment names a secret needs `encrypted_value` unless it ends in `_ttl`, `_ttl_seconds`, `_days`, `_seconds`, `_minutes`, `_enabled` or `_count`; no session can be created for a disabled operator, and a refresh token hash that was retired cannot be set again; names also refuse soft hyphens, invisible operators, Hangul fillers, variation selectors, tag characters and two white-space characters in a row; the idempotency body cap counts `octet_length(response_body::text)`. The start-up check verifies the 12 security triggers (ENABLE ALWAYS) and 14 functions (source hash, definer flag, `search_path`) and the key CHECK.
- **Migration 0005 additions** (ADR 0018, "Third hardening round"): a session insert locks the operator row `FOR SHARE`, so a concurrent disable cannot leave a live session; `audit_log.changes` uses `club_audit_changes_ok_3` (keys that name a secret but are allowed by their last word hold only boolean, number, null or a timestamp; more secret value shapes); `settings` keys are tested in every segment; the start-up check also verifies trigger fingerprints (17 triggers), CHECK definition hashes, the SECURITY DEFINER allow-list and the EXECUTE rights of the application role.
- `document_counters(branch_id, kind, next_value)` arrives in Phase 3.

## 4. Places, devices and sessions (Phase 2)

Migrations `0012_places_and_pcs`, `0013_members_and_sessions`, `0014_password_reset_end_reason` (one more
end reason for `sessions` and `session_events`) and `0015_live_map_signals` (triggers only, no table changes).

```mermaid
erDiagram
  branches ||--o{ host_groups : zones
  branches ||--o{ stations : contains
  host_groups |o--o{ stations : groups
  branches ||--o{ setup_keys : has
  branches ||--o| branch_pc_settings : configured_by
  branches ||--o{ devices : knows
  stations ||--o| hosts : has_pc
  devices ||--o| hosts : sits_on
  layouts ||--o{ layout_items : places
  stations ||--o{ layout_items : shown_as
  stations ||--o{ sessions : hosts
  customers ||--o{ sessions : plays
  sessions ||--o{ session_events : logs
  stations ||--o{ host_commands : receives
  host_groups {
    uuid id PK
    uuid branch_id FK
    text name UK "per branch, ignoring case"
    int version
  }
  stations {
    uuid id PK
    uuid branch_id FK
    uuid host_group_id FK "nullable"
    text kind "host or endpoint"
    int number "unique per branch while not retired"
    text name
    text service_state "in_service, maintenance, out_of_order"
    bool staff_locked
    text lock_mode "follow_image, lock_on, lock_off"
    int trial_release_minutes "nullable, 1 to 60"
    bool retired
    int version
  }
  devices {
    uuid id PK
    uuid branch_id FK
    macaddr mac_address UK "whole installation"
    text status "active, blocked, removed"
    text computer_name "nullable"
    inet ip_address "nullable"
    text client_version "nullable"
    timestamptz added_at
    timestamptz last_seen_at "nullable"
    timestamptz duplicate_seen_at "nullable"
    int version
  }
  hosts {
    uuid station_id PK
    uuid branch_id FK
    uuid device_id UK
  }
  setup_keys {
    uuid id PK
    uuid branch_id FK
    smallint slot "1 or 2"
    text key_hash UK "SHA-256 of the key"
    text key_id UK
    timestamptz created_at
    timestamptz revoked_at "nullable"
  }
  branch_pc_settings {
    uuid branch_id PK
    bool guest_sign_in_enabled "default true"
    int offline_timeout_seconds "60 to 600, default 180"
    text staff_code_hash "nullable, Argon2id"
    uuid default_host_group_id FK "nullable"
    int version
  }
  layouts {
    uuid id PK
    uuid branch_id FK
    text name UK "per branch, ignoring case"
    int version
  }
  layout_items {
    uuid layout_id PK
    uuid station_id PK
    uuid branch_id FK
    int x
    int y
    int rotation
  }
  customers {
    uuid id PK
    uuid home_branch_id FK
    text kind "member or guest"
    text username UK "nullable, ignoring case"
    text display_name
    text password_hash "nullable, Argon2id"
    text status "active or disabled"
    bool must_change_password
    timestamptz consent_at "nullable"
    timestamptz created_at
    int version
  }
  sessions {
    uuid id PK
    uuid branch_id FK
    uuid station_id FK
    uuid customer_id FK
    text status "suspended, active, pending, ended"
    timestamptz started_at
    text started_by "pc or operator"
    uuid started_by_operator_id FK "nullable"
    uuid boot_id
    timestamptz pending_since "nullable"
    timestamptz ended_at "nullable"
    text end_reason "nullable"
    int version
  }
  session_events {
    uuid id PK
    uuid session_id FK
    uuid branch_id FK
    text type "started, moved, pending, resumed, ended"
    uuid station_id FK
    uuid host_group_id "nullable, no FK"
    text end_reason "nullable"
    timestamptz occurred_at
  }
  host_commands {
    uuid id PK
    uuid branch_id FK
    uuid station_id FK
    text type "lock, unlock, message, restart, shutdown, wake"
    text message "nullable"
    text status "applied, sent, done, expired, duplicate, failed"
    uuid requested_by FK
    timestamptz requested_at
    timestamptz expires_at "nullable"
    timestamptz result_at "nullable"
  }
```

Notes
- **Kinds.** [C] `host_groups`, `stations`, `layouts`, `layout_items`, `branch_pc_settings`, `customers`;
  [W] `devices`, `hosts`, `setup_keys`, `sessions`, `host_commands`; [F] `session_events`.
- **One branch.** Rows of a branch carry `branch_id` and refer to each other by `(id, branch_id)`, so no row can
  point into another branch. `branch_id` is immutable, except on `devices`, where it can change only while the PC
  has no `hosts` row. Members belong to the whole club: a session does not require the member's home branch.
- **PCs** ([ADR 0023](../adr/0023-device-identity-and-enrollment.md)). One `devices` row per MAC address, never
  deleted. `hosts` says which PC is on which seat: one PC per seat, one seat per PC. Removing a PC deletes its
  `hosts` row; "removed, then allowed again" is `active` with no `hosts` row. That a removed PC has no `hosts` row
  is kept by the server, not by a constraint.
- **Setup keys** are stored only as SHA-256. A live key takes slot 1 or 2 (partial unique index), so a branch
  has at most two. A revoked key stays revoked (trigger).
- **Sessions.** Partial unique indexes: one non-ended session per `customer_id` and one per `station_id`. An ended
  session cannot be updated (trigger). `boot_id` tells a new start of the PC or of its
  client service, which ends the session, from a lost connection (ADR 0024).
- `session_events` is append-only; `started` and `ended` occur once per session.
- The status shown on the map (offline / idle / in use / locked / connection lost / maintenance / out of order)
  is computed from the connection, the session, `staff_locked` and `service_state`. It is not stored.
- **Live map signals** (`0015`, [ADR 0019](../adr/0019-websocket-gateway.md)). AFTER row triggers on `stations`,
  `sessions`, `hosts`, `devices` and `customers` send `pg_notify('club_map', {branchId, stationId[, sessionId]})`
  when something the map shows changes. They say which seat to read again, write nothing, and are in the
  start-up check's registry. A change of `devices.last_seen_at` alone sends nothing. Phase 3 billing must not
  change `sessions.version` every minute.
- `login_attempts` (section 3) gains the kinds `customer_login` (a member's password at a PC, change-password
  included) and `staff_unlock` (the staff code; the identifier is the branch), and `device_id`, which exactly
  those two have. Every operator count asks for kind `login`, so these never count against an operator.
- `audit_log.device_id` refers to `devices`. `actor_type` is operator, customer, device or system; in a device
  row `actor_id` and `device_id` are the same PC. `app` for a PC or a member at a PC is `client`.
- `customers.consent_at` cannot be changed. A command message holds no control or bidirectional character
  except a line break.
- **Start-up check.** The server refuses to start if a trigger or a hash or actor CHECK of these migrations is
  missing or changed, or if it may delete, truncate or add triggers to `devices`, `setup_keys`, `sessions`,
  `customers` or `host_commands`.
- **Rights of the application role** (nothing gets TRUNCATE, TRIGGER or REFERENCES):

  | Table | SELECT | INSERT | UPDATE | DELETE |
  |---|---|---|---|---|
  | host_groups, stations, hosts, layouts | yes | yes | yes | yes |
  | layout_items | yes | yes | no | yes |
  | devices, setup_keys, branch_pc_settings, customers, sessions, host_commands | yes | yes | yes | no |
  | session_events [F] | yes | yes | no | no |

- `host_groups` refer to an app group, security profile and skin, added in Phase 6.
- **Phase 3 adds** `sessions.billing_period_id` and `sessions.next_charge_at` (both nullable), the index
  `sessions(next_charge_at) WHERE status = 'active'`, `customers.customer_group_id`, `birthdate`,
  `leaderboard_opt_out` and the statuses `banned` and `anonymized`. A session without a billing period is never
  billed, so Phase 2 history is not charged later. Moving a seat updates `sessions.station_id` and `boot_id` and
  adds a `session_events` row; billing continues.

## 5. Customers, pricing and time (Phase 3)

```mermaid
erDiagram
  customer_groups ||--o{ customers : groups
  customers ||--|| customer_accounts : totals
  tariffs ||--|{ tariff_versions : versioned
  tariff_versions ||--|{ tariff_rate_windows : schedules
  customers ||--o{ billing_periods : accrues
  billing_periods ||--o{ usage_charges : contains
  billing_periods ||--o| billing_period_closures : closed_by
  invoices |o--o| billing_period_closures : bills
  time_products ||--o{ time_entitlements : sold_as
  customers ||--o{ time_entitlements : owns
  time_entitlements ||--|| time_entitlement_states : remaining
  time_entitlements |o--o{ usage_charges : pays
  customer_groups {
    uuid id PK
    text name
    uuid tariff_id FK
    bool deposit_pays_time
    bool time_products_pay_time
    bool credit_enabled
    bigint credit_limit_minor "null means unlimited"
    int time_discount_bp
    bool auto_invoice
    bool auto_pay_from_deposit
  }
  customers {
    uuid id PK
    uuid home_branch_id FK
    uuid customer_group_id FK
    text kind "member or guest"
    text username UK
    text password_hash "nullable for guests"
    date birthdate "nullable"
    text status "active, banned, disabled, anonymized"
    bool leaderboard_opt_out
    timestamptz consent_at "nullable for guests"
    int version
  }
  customer_accounts {
    uuid customer_id PK
    bigint deposit_minor
    bigint unpaid_invoices_minor
    bigint unbilled_usage_minor
    bigint balance_minor "generated column"
    bigint loyalty_points
    bigint lifetime_xp
    int level
  }
  tariffs {
    uuid id PK
    text name
  }
  tariff_versions {
    uuid id PK
    uuid tariff_id FK
    bigint start_fee_minor
    bigint min_charge_minor
    bigint rounding_increment_minor "default 1"
    text rounding_mode "nearest or up"
    timestamptz effective_from
  }
  tariff_rate_windows {
    uuid id PK
    uuid tariff_version_id FK
    uuid host_group_id FK "null means any"
    int weekdays "bit mask, bit 0 = Monday"
    time starts_local
    time ends_local "may cross midnight"
    bigint hourly_rate_minor
  }
  billing_periods {
    uuid id PK
    uuid customer_id FK
    timestamptz opened_at
  }
  billing_period_closures {
    uuid billing_period_id PK
    uuid invoice_id FK "null when nothing to bill"
    bigint total_minor
    timestamptz closed_at
  }
  usage_charges {
    uuid id PK
    uuid billing_period_id FK
    uuid session_id FK
    uuid customer_id FK
    uuid station_id FK
    timestamptz minute_start
    text source "time_product, deposit, credit, free"
    uuid time_entitlement_id FK "nullable"
    uuid tariff_version_id FK "nullable"
    uuid basis_tariff_version_id FK "nullable, fees and rounding"
    bigint hourly_rate_minor
    int discount_bp
    bigint accrued_units_after
    bigint amount_minor
    bigint period_total_after_minor
  }
  time_products {
    uuid id PK
    text name
    bigint price_minor
    int minutes
    int valid_days "nullable"
    jsonb eligibility "groups, host groups, weekdays, local hours"
    int priority "higher is used first"
  }
  time_entitlements {
    uuid id PK
    uuid customer_id FK
    uuid time_product_id FK
    uuid invoice_line_id FK "nullable, for rewards"
    int minutes_granted
    int priority
    jsonb eligibility "copied at sale"
    timestamptz valid_from
    timestamptz expires_at "nullable"
  }
  time_entitlement_states {
    uuid time_entitlement_id PK
    int minutes_used
    bool revoked
  }
```

Notes
- [F]: `tariff_versions`, `tariff_rate_windows`, `usage_charges`, `billing_periods`,
  `billing_period_closures`, `time_entitlements`. [P]: `customer_accounts`, `time_entitlement_states`.
  Revoking an entitlement is a fact in `time_entitlement_revocations`.
- `customer_accounts.balance_minor` is a generated column:
  `deposit_minor - unpaid_invoices_minor - unbilled_usage_minor`. PostgreSQL itself refuses writes to it.
- `customer_accounts` is also the **lock anchor**: every money operation for a customer locks this row.
- `usage_charges`: `UNIQUE (session_id, minute_start)` is the exactly-once guarantee. Partitioned by
  month on `minute_start` (the primary key therefore includes it). At 200 busy PCs it grows by up to
  288,000 rows per day, so old, fully invoiced months can be archived by the migration role.
- One open billing period per customer is enforced under the `customer_accounts` lock.
- Tariff rate windows must cover the whole week with no overlap; validated when a version is published.
- Personal data sits only in `customers` and notes, so an erasure request anonymizes that row and
  leaves the money trail intact.
- `customer_merges` [F]: merging moves value with paired entries; old rows keep their customer ID.

## 6. Invoices, payments, deposits and shifts (Phases 3 and 4)

```mermaid
erDiagram
  registers ||--o{ shifts : runs
  shifts ||--o| shift_closings : closed_by
  shifts ||--o{ cash_movements : records
  customers |o--o{ invoices : owes
  invoices ||--|{ invoice_lines : lists
  invoices ||--|| invoice_states : status
  invoices ||--o| invoice_voids : voided_by
  invoices |o--o{ payments : paid_by
  payments ||--o{ payment_refunds : refunded_by
  customers ||--o{ deposit_entries : ledger
  payments |o--o| deposit_entries : funds_or_spends
  deposit_entries ||--o{ deposit_allocations : traced_by
  payment_intents |o--o| payments : confirms
  registers {
    uuid id PK
    uuid branch_id FK
    text kind "staffed or system"
    uuid current_shift_id FK "nullable"
    uuid warehouse_id FK "nullable"
  }
  shifts {
    uuid id PK
    uuid register_id FK
    uuid opened_by FK "nullable for system"
    bigint opening_float_minor
    timestamptz opened_at
  }
  shift_closings {
    uuid shift_id PK
    bigint expected_cash_minor
    bigint counted_cash_minor
    bigint difference_minor
    jsonb totals "Z-report, cashless separate"
    timestamptz closed_at
  }
  cash_movements {
    uuid id PK
    uuid shift_id FK
    text type "cash_in or cash_out"
    bigint amount_minor
    text reason
  }
  invoices {
    uuid id PK
    text invoice_no UK "per branch"
    uuid customer_id FK "null for walk-in"
    char currency
    bigint subtotal_minor
    bigint discount_minor
    bigint tax_minor
    bigint total_minor
    bigint total_points
    text provenance
  }
  invoice_lines {
    uuid id PK
    uuid invoice_id FK
    text kind "product, time_product, play_time, bundle, fee"
    text description "copied at sale"
    int quantity
    bigint unit_price_minor
    bigint discount_minor
    int tax_rate_bp
    bigint tax_minor
    bigint total_minor
  }
  invoice_states {
    uuid invoice_id PK
    text status "unpaid, partially_paid, paid, voided"
    bigint paid_minor
    bigint refunded_minor
    timestamptz fully_paid_at "nullable"
  }
  invoice_voids {
    uuid invoice_id PK
    text refund_choice "original, deposit, none"
    text reason
    text provenance
  }
  payments {
    uuid id PK
    text purpose "invoice or deposit_topup"
    uuid invoice_id FK "nullable"
    uuid customer_id FK "nullable"
    text method "cash, card, deposit, points, qrph, gcash, maya, manual_ewallet, custom"
    bigint amount_minor
    bigint surcharge_minor
    bigint points "nullable"
    uuid payment_intent_id UK "nullable"
    text verification "not_applicable, provider_confirmed, unverified"
    text reference_no "nullable"
    text provenance
  }
  payment_refunds {
    uuid id PK
    uuid payment_id FK
    uuid refund_request_id UK "nullable"
    text destination "original, deposit, cash, manual"
    bigint amount_minor
    text reason
    text provenance
  }
  deposit_entries {
    uuid id PK
    uuid customer_id FK
    text type "topup, spend, refund, withdrawal, forfeit, prize, reward, merge, reversal"
    bigint amount_minor "signed"
    text funding "credits only, cash or cashless or unverified or internal"
    uuid payment_id FK "nullable"
    uuid payment_refund_id FK "nullable"
    uuid reverses_entry_id UK "nullable"
    text provenance
  }
  deposit_allocations {
    uuid debit_entry_id PK
    uuid credit_entry_id PK
    bigint amount_minor
  }
```

Notes
- [F]: everything here except `registers` [C] and `invoice_states` [P].
- One open shift per register: `registers.current_shift_id` is changed under `FOR UPDATE`; money
  operations hold `FOR SHARE` on the same row, so a shift cannot close halfway through a sale.
- Checks: `purpose = 'invoice'` requires `invoice_id`; `manual_ewallet` requires `reference_no` and
  `unverified`; `qrph/gcash/maya` require `payment_intent_id` and `provider_confirmed`.
- Outstanding = `total_minor - paid_minor` for non-voided invoices. Refunds without a void are tracked
  in `refunded_minor` and do not make the invoice unpaid again.
- A deposit top-up is not revenue and not an invoice: it is a `payments` row plus a `deposit_entries` row.
- **Source of funds.** Deposit money is interchangeable, so each debit records which credits it used,
  oldest first, in `deposit_allocations` [F]. This lets us tell whether, for example, a tournament fee
  was funded by a cashless top-up (see 10 section 10). A debit's allocations must add up to the debit.
- Indexes: `invoice_states(status) WHERE status IN ('unpaid','partially_paid')`;
  `invoices(customer_id, occurred_at)`; `payments(shift_id)`; `deposit_entries(customer_id, recorded_at)`.

## 7. Cashless payments (Phase 4)

```mermaid
erDiagram
  payment_provider_accounts ||--o{ payment_intents : processes
  payment_intents ||--|{ payment_intent_transitions : logs
  payment_provider_accounts ||--o{ provider_events : receives
  payment_intents |o--o{ provider_events : about
  payment_intents ||--o{ refund_requests : refunds
  payment_intents |o--o{ payment_exceptions : raises
  payment_exceptions ||--o| payment_exception_resolutions : resolved_by
  settlements ||--|{ settlement_items : contains
  payment_intents |o--o{ settlement_items : matched
  payment_provider_accounts {
    uuid id PK
    text provider_type
    text environment "sandbox or live"
    bytea credentials_encrypted
    bytea webhook_secret_encrypted
    jsonb enabled_methods
    jsonb allowed_purposes "tournament_entry off by default"
    text fee_mode "absorb or surcharge"
    bool enabled
  }
  payment_intents {
    uuid id PK
    uuid provider_account_id FK
    text purpose "invoice, deposit_topup, time_product, reservation, tournament_entry"
    uuid purpose_ref_id
    uuid customer_id FK "nullable"
    uuid register_id FK
    text method "qrph, gcash, maya, card"
    bigint amount_minor "includes surcharge"
    bigint surcharge_minor
    char currency
    text status
    text provider_reference "nullable"
    text qr_payload "nullable"
    text checkout_url "nullable"
    timestamptz submitted_at "nullable, first provider call"
    timestamptz expires_at
    timestamptz next_poll_at "nullable"
    text closing_reason "nullable, cancel or expire requested"
    bigint provider_fee_minor "nullable"
  }
  payment_intent_transitions {
    uuid id PK
    uuid payment_intent_id FK
    text from_status
    text to_status
    text trigger "api, webhook, poll, job"
    uuid provider_event_id FK "nullable"
    timestamptz occurred_at
  }
  provider_events {
    uuid id PK
    uuid provider_account_id FK
    text channel "webhook, status_check, reconciliation"
    text provider_event_id "nullable"
    text body_hash
    bytea raw_body
    jsonb headers "filtered"
    text verification "signature_valid, token_valid, unauthenticated, invalid, not_applicable"
    text processing_status
    timestamptz received_at
  }
  refund_requests {
    uuid id PK
    uuid payment_intent_id FK
    uuid payment_id FK "nullable for late payments"
    bigint amount_minor
    text status "requested, submitted, awaiting_customer, succeeded, failed, expired"
    uuid replaced_by_id FK "nullable, fallback refund"
    timestamptz claim_expires_at "nullable"
    text provider_refund_reference "nullable"
  }
  payment_exceptions {
    uuid id PK
    text kind "late_payment, duplicate_payment, amount_mismatch, unknown_reference"
    uuid payment_intent_id FK "nullable"
    uuid provider_event_id FK
    bigint amount_minor
  }
  payment_exception_resolutions {
    uuid payment_exception_id PK
    text action "refunded, credited_to_deposit, dismissed"
    uuid resolved_by FK "nullable"
    text reason
  }
  settlements {
    uuid id PK
    uuid provider_account_id FK
    text provider_payout_reference
    bigint gross_minor
    bigint fee_minor
    bigint net_minor
    date settled_on
  }
  settlement_items {
    uuid id PK
    uuid settlement_id FK
    uuid payment_intent_id FK "nullable"
    text provider_reference
    bigint gross_minor
    bigint fee_minor
  }
```

Notes
- Unique: `provider_events(provider_account_id, provider_event_id)`, or `(provider_account_id, body_hash)`
  where the provider sends no event ID; `payment_intents(provider_account_id, provider_reference)`;
  `settlements(provider_account_id, provider_payout_reference)`.
- `payment_intents` and `refund_requests` are [W]: they are requests, not posted money. The posted
  money is the `payments` / `payment_refunds` row. `provider_events` content is [F]; only its
  `processing_status` may change (column-level grant). Refund steps are logged in `refund_request_transitions`.
- Reconciliation adds `reconciliation_runs` and `reconciliation_items`.
- Index: `payment_intents(next_poll_at) WHERE status IN ('created','awaiting_payment')`.

## 8. Catalogue, inventory, loyalty, reservations (Phases 4 and 8)

```mermaid
erDiagram
  product_categories ||--o{ products : sorts
  bundles ||--|{ bundle_items : contains
  products |o--o{ bundle_items : part_of
  time_products |o--o{ bundle_items : part_of
  warehouses ||--o{ stock_levels : holds
  products ||--o{ stock_levels : counted
  products ||--o{ stock_movements : moves
  warehouses ||--o{ stock_movements : at
  discounts ||--o{ promo_codes : redeemed_with
  customers ||--o{ loyalty_entries : earns
  reservations ||--|{ reservation_stations : holds
  stations ||--o{ reservation_stations : reserved
  products {
    uuid id PK
    uuid category_id FK
    text name
    text barcode UK "nullable"
    bigint price_minor "nullable"
    bigint price_points "nullable"
    int tax_rate_bp
    bool stock_tracked
  }
  stock_movements {
    uuid id PK
    uuid product_id FK
    uuid warehouse_id FK
    text type "incoming, sale, void_return, write_off, transfer, count"
    int quantity "signed"
    uuid invoice_line_id FK "nullable"
  }
  stock_levels {
    uuid warehouse_id PK
    uuid product_id PK
    int quantity
    int low_stock_at
  }
  loyalty_entries {
    uuid id PK
    uuid customer_id FK
    text type "earn, spend, clawback, refund, adjust, reward"
    bigint points "signed"
    uuid invoice_id FK "nullable"
    text source_key UK
  }
  discounts {
    uuid id PK
    text kind "percent or fixed"
    bigint value
    jsonb scope
  }
  reservations {
    uuid id PK
    uuid branch_id FK
    uuid customer_id FK "nullable"
    text status "pending_payment, confirmed, seated, no_show, cancelled, completed"
    uuid match_id FK "nullable"
  }
  reservation_stations {
    uuid reservation_id PK
    uuid station_id PK
    tstzrange period
    bool active
  }
```

Notes
- `stock_movements` and `loyalty_entries` are [F]; `stock_levels` is [P].
- `reservation_stations` has an exclusion constraint (`station_id` equal, `period` overlapping, where
  `active`), so the database itself refuses double bookings.
- Also: `promo_redemptions` [F], `suppliers`, `queue_entries` [W], `customer_discounts`.

## 9. Gamification (Phase 8)

```mermaid
erDiagram
  customers ||--o{ xp_entries : earns
  seasons ||--o{ season_point_entries : scores
  customers ||--o{ season_point_entries : earns
  seasons ||--o{ season_standings : ranks
  seasons ||--o{ season_archive_rows : frozen
  seasons ||--o{ season_run_steps : closes
  tiers ||--o{ levels : bands
  challenges ||--o{ challenge_progress : tracked
  challenges ||--o{ challenge_completions : completed
  challenge_completions |o--o{ reward_grants : pays
  badges ||--o{ customer_badges : awarded
  xp_entries {
    uuid id PK
    uuid customer_id FK
    bigint amount "signed"
    text type "earn, reversal, adjustment, season_level_reset"
    uuid xp_rule_id FK "nullable"
    text source_key UK "exactly once"
    uuid reverses_entry_id UK "nullable"
    text reason "required for adjustment"
    timestamptz occurred_at
  }
  seasons {
    uuid id PK
    uuid branch_id FK "null means organization"
    int number
    timestamptz starts_at
    timestamptz ends_at
    int duration_months "3, 6, 9 or 12"
    text status "upcoming, active, ended"
    uuid previous_season_id UK "nullable"
  }
  season_point_entries {
    uuid id PK
    uuid season_id FK
    uuid customer_id FK
    bigint amount "signed"
    text source_key UK
    uuid reverses_entry_id UK "nullable"
    timestamptz occurred_at
  }
  season_standings {
    uuid season_id PK
    uuid customer_id PK
    bigint points
    timestamptz reached_at "tie-break"
  }
  season_archive_rows {
    uuid season_id PK
    uuid customer_id PK
    int final_rank
    bigint points
    text bracket_key "nullable"
  }
  season_run_steps {
    uuid season_id PK
    text step PK "freeze, archive, reward, level_reset, start_next"
    timestamptz completed_at
  }
  levels {
    int level PK
    bigint xp_required "cumulative"
    uuid tier_id FK "nullable"
    jsonb perks
  }
  challenges {
    uuid id PK
    text schedule "once, daily, weekly, monthly, season"
    jsonb condition "AND / OR tree"
    jsonb audience
    jsonb rewards
    bool needs_approval
    text status
  }
  challenge_progress {
    uuid challenge_id PK
    uuid customer_id PK
    text period_key PK
    bigint current_value
    bigint target_value
  }
  challenge_completions {
    uuid id PK
    uuid challenge_id FK
    uuid customer_id FK
    text period_key
    int completion_no
  }
  reward_grants {
    uuid id PK
    uuid customer_id FK
    text source_key UK "exactly once"
    text reward_type
    jsonb reward
    text status "pending_approval, granted, rejected"
  }
```

Notes
- [F]: `xp_entries`, `season_point_entries`, `season_archive_rows`, `season_run_steps`,
  `challenge_completions`, `customer_badges`. [P]: `season_standings`, `challenge_progress`.
  [W]: `reward_grants`, which also carries staff approval.
- Ladder index: `season_standings(season_id, points DESC, reached_at ASC, customer_id)`.
- Unique: `challenge_completions(challenge_id, customer_id, period_key, completion_no)`.
- Also: `xp_rules`, `season_reward_brackets` [C], `xp_cap_counters` [P].

## 10. Tournaments (Phase 9)

```mermaid
erDiagram
  game_titles ||--o{ tournaments : played_in
  tournaments ||--|{ tournament_stages : has
  tournaments ||--o{ tournament_entries : accepts
  teams |o--o{ tournament_entries : enters
  teams ||--o{ team_members : has
  tournament_entries ||--|{ tournament_entry_members : roster
  customers ||--o{ tournament_entry_members : plays
  tournament_stages ||--o{ tournament_groups : splits
  tournament_stages ||--o{ matches : contains
  matches ||--|{ match_slots : seats
  tournament_entries |o--o{ match_slots : fills
  matches ||--o{ match_games : games
  matches ||--o{ match_reports : reported
  matches ||--o{ match_events : logs
  tournaments ||--o{ tournament_prizes : awards
  tournaments {
    uuid id PK
    uuid branch_id FK
    uuid game_title_id FK
    text mode "solo or team"
    int team_size
    int max_substitutes
    int capacity
    text status
    jsonb eligibility
    jsonb entry_fee "amount, per player or team, methods, refund rule"
    timestamptz registration_closes_at
    timestamptz check_in_opens_at
    timestamptz check_in_closes_at
    timestamptz starts_at
  }
  tournament_stages {
    uuid id PK
    uuid tournament_id FK
    int position
    text format "single_elim, double_elim, round_robin, swiss"
    jsonb config "best of, third place, grand final reset"
  }
  tournament_entries {
    uuid id PK
    uuid tournament_id FK
    uuid team_id FK "nullable for solo"
    text status
    int seed "nullable"
    bigint fee_due_minor
    int waitlist_position "nullable"
  }
  tournament_entry_members {
    uuid entry_id PK
    uuid customer_id PK
    uuid tournament_id FK
    text role "captain, player, substitute"
    text invite_status "invited, accepted, declined"
    bool active
  }
  matches {
    uuid id PK
    uuid stage_id FK
    uuid group_id FK "nullable"
    text bracket "winners, losers, final, third_place, none"
    int round
    int position
    text status
    uuid winner_entry_id FK "nullable"
    uuid winner_next_match_id FK "nullable"
    int winner_next_slot "nullable"
    uuid loser_next_match_id FK "nullable"
    int loser_next_slot "nullable"
    int result_version
  }
  match_slots {
    uuid match_id PK
    int slot PK "1 or 2"
    uuid entry_id FK "nullable"
    text origin "seed, bye, winner_of, loser_of, group_rank"
    bool ready
  }
  match_games {
    uuid match_id PK
    int game_no PK
    int score_1
    int score_2
  }
  match_reports {
    uuid id PK
    uuid match_id FK
    uuid reported_by FK
    uuid entry_id FK
    int result_version
    jsonb scores
    text screenshot_path "nullable"
  }
  match_events {
    uuid id PK
    uuid match_id FK
    text type
    text actor_type
    uuid actor_id "nullable"
    text reason "nullable"
    jsonb before_after
  }
  tournament_prizes {
    uuid id PK
    uuid tournament_id FK
    int placement_from
    int placement_to
    jsonb prize
  }
```

Notes
- Unique: `tournament_entry_members(tournament_id, customer_id) WHERE active` gives one team per
  tournament (rule 26); `matches(stage_id, group_id, bracket, round, position)`, nulls treated as equal.
- Entry fees are invoice lines; `tournament_entry_fees(entry_id, customer_id, invoice_id)` links them.
- Prizes are paid through `reward_grants` with a unique `source_key`.
- `match_reports` and `match_events` are [F]; tournaments, entries and matches are [W].
- `match_stations(match_id, station_id)` records assigned PCs; the reservation holds them.

## 11. Apps and shell (Phases 6 and 7), notifications (from Phase 5)

Outline only; each phase's contract task adds full columns.

| Table | Purpose |
|---|---|
| `apps`, `app_executables`, `app_groups`, `app_group_items` | Library and visibility |
| `deployment_profiles`, `security_profiles`, `skins`, `tasks`, `variables` | Configuration attached to apps and host groups |
| `license_profiles`, `license_accounts` (encrypted), `license_assignments` | One active assignment per account (partial unique index) |
| `personal_file_profiles`, `personal_file_snapshots` | Save-game sync and quotas |
| `orders` | Shop orders from PCs; money is on the linked invoice |
| `notifications`, `notification_preferences`, `operator_devices`, `push_deliveries` | Delivery and tokens |
| `report_schedules`, `backup_runs`, `plugins` | Phase 10 |
