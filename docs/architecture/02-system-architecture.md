# 02 - System architecture

Status: approved by the human on 2026-12-20. Deliverable 2 of PRODUCT_SPEC section 7.

## 1. Components and protocols

```mermaid
flowchart LR
  subgraph Internet
    GW["Payment gateway<br/>(provider-neutral)"]
    RELAY["Webhook relay<br/>(small cloud service, holds no keys)"]
    PUSH["Expo push service<br/>to APNs / FCM"]
    RMOB["Manager Mobile<br/>away from club"]
    PUB["Public bracket / ladder<br/>viewer"]
    MAIL["SMS / email provider"]
    WALLET["Guest phone<br/>wallet or bank app"]
  end

  subgraph Club["Club LAN"]
    PROXY["Reverse proxy<br/>TLS termination"]
    subgraph Server["apps/server (one codebase, two process roles)"]
      API["server-api<br/>REST + WebSocket gateway"]
      WORKER["server-worker<br/>billing, outbox, jobs, polling"]
    end
    PG[("PostgreSQL<br/>system of record")]
    REDIS[("Redis<br/>rebuildable cache")]
    FILES[("File share<br/>deployments, PUF")]
    WEB["Manager web / PWA"]
    LMOB["Manager Mobile<br/>on LAN"]
    subgraph PC["Gaming PC"]
      SVC["Client service<br/>privileged"]
      UI["Client shell UI<br/>unprivileged WPF"]
    end
    subgraph Cashier["Cashier PC"]
      COMP["Companion service"]
      HW["Printer, drawer,<br/>scanner, terminal"]
      DISP["Customer display"]
    end
  end

  WEB -- "HTTPS /api/v1 + WSS" --> PROXY
  LMOB -- "HTTPS + WSS" --> PROXY
  RMOB -- "HTTPS + WSS via public domain or tunnel" --> PROXY
  PUB -- "HTTPS read-only" --> PROXY
  SVC -- "WSS + HTTPS, device key" --> PROXY
  COMP -- "WSS + HTTPS, device key" --> PROXY
  PROXY -- "HTTP / WS, internal network" --> API
  UI <-- "Authenticated named pipe" --> SVC
  SVC -- "SMB or HTTPS file sync" --> FILES
  COMP -- "ESC/POS over USB or TCP, COM, HID" --> HW
  COMP -- "Local window / HTTP localhost" --> DISP
  API -- "SQL" --> PG
  WORKER -- "SQL" --> PG
  API <-- "cache" --> REDIS
  WORKER -- "cache" --> REDIS
  WORKER -. "NOTIFY, delivered to the API by PostgreSQL" .-> PG
  PG -. "LISTEN: worker messages, live map triggers" .-> API
  WORKER -- "HTTPS: create, status, cancel, refund" --> GW
  API -- "HTTPS: create intent" --> GW
  WALLET -- "scans QR and pays" --> GW
  GW -- "HTTPS webhook" --> RELAY
  RELAY -- "raw webhook over outbound WSS opened by the club" --> WORKER
  WORKER -- "HTTPS" --> PUSH
  PUSH -- "push" --> RMOB
  WORKER -- "HTTPS / SMTP" --> MAIL
```

The server process that holds the relay connection and the process that calls the gateway are both in
the club. The relay, client, Companion and mobile app never hold gateway keys (rule 12, NFR Security).

## 2. Payment and webhook path

```mermaid
sequenceDiagram
  autonumber
  participant M as Manager / Client
  participant A as server-api
  participant DB as PostgreSQL
  participant G as Gateway
  participant R as Relay
  participant W as server-worker
  M->>A: POST /payment-intents (Idempotency-Key)
  A->>DB: insert payment_intents (created), commit
  A->>G: create QR / checkout (our intent id as idempotency key)
  G-->>A: provider reference, QR payload
  A->>DB: awaiting_payment
  A-->>M: QR and expiry
  par Webhook path
    G->>R: webhook (raw bytes + headers)
    R->>W: forward raw over outbound WSS
    W->>DB: store in provider_events, verify signature
  and Polling fallback
    W->>G: status check on a schedule
    G-->>W: status
    W->>DB: store in provider_events
  end
  W->>DB: one transaction: lock, paid, payment, credit, outbox
  W-->>M: payment_intent.updated over WSS
```

Detail, races and failure handling are in [10-payments.md](10-payments.md).

## 3. Inside the server

A modular monolith ([ADR 0001](../adr/0001-modular-monolith-nestjs.md)). Modules call each other
through exported services, never by reading another module's tables.

The table is the design for the whole product. Phase 1 built `audit`, `auth`, `operators`, `sessions`
(operator sessions), `organization`, `realtime` and `health` under `src/modules`, with outbox, idempotency,
retention purges and the setup commands beside them. Redis is configured but not used yet. The production
layout is [ADR 0022](../adr/0022-production-stack.md).

| Module | Owns |
|---|---|
| `identity` | operators, operator sessions, permission sets, devices |
| `organization` | organization, branches, settings |
| `audit`, `outbox`, `idempotency` | cross-cutting safety records |
| `hosts`, `sessions` | hosts, groups, layouts, heartbeat, commands, sessions |
| `billing` | tariffs, usage charges, billing periods, remaining time |
| `ledger` | deposits, invoices, payments, refunds, voids, shifts |
| `payments` | provider accounts, intents, webhooks, reconciliation |
| `catalog`, `inventory` | products, bundles, stock |
| `gamification`, `tournaments` | see docs 11 and 12 |
| `notifications`, `reports`, `plugins` | delivery, read models, extension points |

Only `ledger` writes deposit, invoice, payment and refund rows. `payments`, `tournaments` and
`gamification` ask it to.

**Process roles.** `server-api` handles requests. It runs as one process: it holds the PCs' sockets in
memory, and the live map and the lost-connection job depend on them (ADR 0019, 0024). `server-worker` runs
billing,
the outbox dispatcher, jobs and polling. Billing is safe with several workers because of row locks
and unique keys; a PostgreSQL advisory lock simply keeps one active to avoid wasted work.

## 4. Events

State changes that other parts must act on write an `outbox_events` row in the same transaction, plus one
`outbox_deliveries` row
per consumer (gamification, notifications, realtime, printing). Delivery is at least once; each
consumer must be idempotent, normally through a unique key on the source event. WebSocket messages
are hints: after a reconnect, clients refetch over REST rather than replaying events.

The worker's `realtime` consumer passes messages to the API process with PostgreSQL `NOTIFY`; the API
holds one `LISTEN` connection. Redis is not involved ([ADR 0019](../adr/0019-websocket-gateway.md)).

The live map does not use the outbox (P2-14, same ADR). Database triggers notify the API which seat changed; the
API reads the seat, adds whether its PC is connected, which only the API knows, and sends the result. So the
map stays live while the worker is down.

## 5. Trust boundaries

| Boundary | Authentication | What is not trusted |
|---|---|---|
| Operator to API | Access JWT tied to a revocable session | Hidden buttons, client-side totals |
| PC (client service) to API | Setup key of the branch plus the PC's MAC address give a device token of 10 minutes; PCs add themselves (ADR 0023) | The PC's identity itself (a MAC address can be copied), clock, remaining time, balances, match results |
| Member or guest at a PC | No token of their own in Phase 2: the PC's device token acts for its own seat only (ADR 0027) | Everything except the request itself |
| UI to service (pipe) | Pipe ACL + caller process check + per-launch nonce | Any command outside a fixed allow-list |
| Relay to server | Relay token; provider signature verified **by the club server** | The relay itself: it can delay or drop, not forge |
| Companion to API | Pairing token exchanged for a device key, bound to one register | Print content is sent by the server |

## 6. Failure behaviour

| Failure | Behaviour |
|---|---|
| Server restarts | Sessions, intents and jobs resume from PostgreSQL. See [04](04-billing-engine.md) section 7 |
| Host loses server | Session `pending`; the PC runs for up to 180 s (configurable), then locks |
| Internet down | Club keeps running; cash and deposit work; cashless reports itself unavailable |
| Relay down | Polling confirms payments, a little later |
| Redis down | Only cached data is rebuilt or read from PostgreSQL; live updates are not affected; no data lost |
| API loses its `LISTEN` connection | It closes manager sockets; clients reconnect and refetch over REST |
| Companion offline | Print jobs are stored on the server and locally; sales continue |
| Mobile loses connection mid-payment | It retries with the same idempotency key or refetches the intent; it never queues money operations offline |
| Backup restored | Reconciliation re-queries the provider for the lost window before cashless reopens |

## 7. Multi-branch

One deployment serves one organization ([ADR 0015](../adr/0015-single-organization-deployment.md))
and may serve several branches. Money, stock and host rows carry `branch_id`, and the API checks it.
Branches away from the server depend on their internet link: if it fails for longer than the pending
timeout, their PCs lock. Clubs that cannot accept that need their own server (Q3 in 08).
