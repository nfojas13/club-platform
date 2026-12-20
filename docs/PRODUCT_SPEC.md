# Project: Club Management Platform for PC Gaming Centers / Internet Cafes

You are a senior software architect and full-stack engineer. Help me design and build a
complete management system for PC gaming clubs, internet cafes, esports lounges and VR
arcades. It should be comparable in scope to commercial products like Gizmo, ggLeap or
SENET, but be our own original design and code. The first market is the Philippines
(PHP currency, local cashless payments), but the system must support other countries
and currencies through configuration.

Do NOT start writing code immediately. First, produce the deliverables listed under
"Your first response" at the end of this prompt and wait for my approval.

---

## 1. System overview

The platform has five applications that communicate through one central server:

1. **Server (core backend)** – the single source of truth. Runs 24/7 on a machine in
   the club (Windows, Linux, or Docker). It tracks time and money, monitors every
   gaming PC, enforces billing rules, runs the gamification and tournament engines,
   stores all settings, and exposes APIs. It also integrates with Philippine cashless
   payment providers (GCash, Maya, and QR Ph through a payment gateway) so guests can
   pay without cash at the counter, on the gaming PC, from the mobile app, and online.
2. **Manager (web admin app)** – a browser-based app for staff (operators) and admins.
   Used on desktop, tablet, or phone. Covers the live floor map, POS/sales, customer
   management, gamification, tournaments, settings, and reports. Installable as a PWA.
3. **Manager Mobile (iOS & Android app)** – a native mobile app with the same
   functionality as the Manager web app, for staff and owners on the move. It covers:
   - Live floor map with real-time host status and all seat actions (log in/out, close
     balance, move seat, message, lock, restart, shut down, Wake-on-LAN, maintenance).
   - POS and sales: product grid, cart, discounts, promo codes, split payments, deposit
     top-ups, time products and bundles, cashless QR checkout, plus barcode scanning
     with the phone camera. It prints receipts through a register's Companion or a
     Bluetooth printer.
   - Shifts, customers, inventory, reservations and queue, loyalty, gamification,
     tournaments, apps management, remote management, reports and analytics, and
     settings, all with the same permissions as the web app.
   - Mobile-specific extras: push notifications (food orders from PCs, help/chat
     requests, low stock, reservations about to start, session expiring, host offline,
     shift not closed, payments received, tournament disputes), biometric login
     (Face ID / fingerprint) after the first password login, an owner dashboard with
     today's revenue and occupancy across all branches, and a QR scanner for guest
     login, customer lookup and tournament check-in.
   - Works on phones and tablets (tablet layout suited for a counter POS), with a
     light/dark theme and the same i18n as the web app.
   - Connects over the LAN inside the club and over the internet (public domain + TLS)
     when away. It shows a clear offline state and never queues money operations
     while offline.
   - Uses the same REST API and WebSocket events as the web Manager. There is no
     mobile-only backend logic, and every permission is enforced by the server.
4. **Client (gaming PC shell)** – a Windows application that replaces the desktop on
   each gaming PC. Guests log in, see their remaining time, launch games/apps, buy
   time and products (including by QR Ph / GCash / Maya), track their level and
   challenges, join tournaments, and chat with staff. It locks the PC when no one is
   logged in.
5. **Companion (hardware bridge)** – a small background service on the cashier PC that
   connects the server to POS hardware: receipt printers (ESC/POS), cash drawers,
   barcode scanners (COM/HID), and card payment terminals. It exposes a local web UI
   for configuration and pairs with the server using a token.

### Recommended tech stack (propose changes if you have strong reasons)
- Backend: TypeScript (NestJS) or C# (.NET 8 / ASP.NET Core). Explain your choice.
- Database: PostgreSQL (primary). Use an ORM with migrations. Redis (or an
  equivalent) for caching, leaderboards and job queues if needed.
- Real-time: WebSockets (with TLS / wss) for server ↔ client, server ↔ manager, and
  server ↔ mobile.
- Manager: React + TypeScript + Vite, a component library (e.g. shadcn/ui or MUI),
  TanStack Query, and i18n from day one.
- Manager Mobile: React Native with Expo + TypeScript, sharing the API client, types,
  validation schemas, permissions logic and i18n strings with the web Manager through
  a shared package in the monorepo. Push notifications via Expo Notifications
  (APNs/FCM). Builds and store releases via EAS. (Propose Flutter instead only if you
  have a strong reason.)
- Client shell: C# / .NET (WPF or WinUI) for deep Windows integration, OR Tauri with a
  Rust/C# helper service. It must run as a privileged Windows service plus a
  user-facing UI, survive crashes, and auto-reconnect.
- Companion: .NET or Node service with a local HTTP UI.
- Cashless payments: a provider-agnostic payment module with adapters. The first
  adapters are PayMongo and/or Maya Business (Maya Checkout / Pay with Maya dynamic
  QR), with Xendit and HitPay as alternatives. QR Ph dynamic QR is the default
  in-store method because one code accepts GCash, Maya and bank apps. Compare the
  providers (fees, settlement time, webhook support, refund API, onboarding
  requirements) and recommend one.
- Deployment: Docker Compose for the server, Windows installer (MSI/MSIX) for the
  client and companion, App Store / Google Play for the mobile app.
- Auth: JWT access + refresh tokens for operators (web and mobile, with secure token
  storage on mobile); separate session tokens for guests; per-device registration keys
  for client PCs and companions.

---

## 2. Core domain model

Design the database and domain around these entities (add more if needed):

**People**
- **User (registered customer / member)**: profile, username/password, optional
  phone/email, birthdate, avatar, user group, deposit, loyalty points, XP and level,
  time products owned, personal files, teams, notes, custom attributes, leaderboard
  privacy setting, ban/disable flag.
- **Guest account**: anonymous, one-time account; unused time/deposit is forfeited
  when the balance is closed.
- **Operator (staff)**: separate from customers. Has a permission set, allowed
  branches, shift mode, PIN/password, and registered mobile devices (for push
  notifications and biometric login). Cannot be used to play.

**Places & devices**
- **Branch**: one club in a chain; one server can host multiple branches with
  isolated (or shared, configurable) customers, stock, and reports.
- **Host**: a gaming PC running the Client. Has number, name, MAC address, IP, branch,
  host group, status (offline / idle / in use / locked / maintenance / out of order).
- **Endpoint**: a billable station without the Client (console, VR rig, pool table,
  simulator). Sessions are started/stopped manually by staff.
- **Host group (zone)**: e.g. "Standard", "VIP", "Streaming Room". Defines which app
  group, security profile, and skin apply, and which tariffs/time products are valid.
- **Layout**: a visual floor plan (drag-and-drop seats on a canvas). A host can appear
  on several layouts (e.g. "Floor 1", "Tournament view").
- **Register**: a point of sale, linked to a Companion and a warehouse.

**Pricing & money**
- **User group**: per-group rules: allowed host groups, tariff, discounts, credit
  limit, whether deposit and/or time products can pay for time, loyalty earn rates,
  auto-invoice and auto-pay settings, age restrictions.
- **Tariff**: per-minute charging rules: hourly rate, start fee, minimum charge,
  rounding, and time-of-day / day-of-week schedules (e.g. cheaper mornings, higher
  evening rates, weekend rates).
- **Time product (package)**: prepaid minutes (e.g. "3 hours", "Night pass 22:00–08:00",
  "Weekend 5h"), with price, validity/expiry, allowed host groups, allowed days/hours,
  and a priority order.
- **Product**: shop items (drinks, snacks, merch) with price in money, loyalty points,
  or both, barcode, category, image, tax rate, stock-tracked flag.
- **Bundle**: a group of products and/or time products sold together at a set price.
- **Warehouse & stock**: stock levels per warehouse; stock operations (incoming,
  write-off, transfer, inventory count); low-stock alerts.
- **Deposit**: money the customer has loaded into their account.
- **Balance**: deposit minus unpaid invoices and unbilled used time. It is never edited
  by hand, only derived. Negative = customer debt.
- **Invoice**: items purchased; states: unpaid, partially paid, paid, voided.
- **Payment**: method (cash, card, deposit, points, QR Ph, GCash, Maya, custom),
  amount, register, shift, operator, and a link to the payment intent for cashless
  payments.
- **Payment provider**: a configured gateway account (provider type, environment
  sandbox/live, encrypted API keys, webhook secret, enabled methods, fee rules,
  enabled branches/registers).
- **Payment intent**: a pending cashless payment: amount, currency (PHP), method
  (QR Ph, GCash, Maya, card), purpose (invoice, deposit top-up, time product,
  reservation prepayment, tournament entry fee), provider reference, QR payload /
  checkout URL, expiry, status (created → awaiting payment → paid / failed / expired /
  cancelled → refunded / partially refunded), and an idempotency key.
- **Provider transaction log**: raw webhook and status-check payloads, kept for audit
  and reconciliation.
- **Settlement**: provider payout records matched against paid intents (gross, fees,
  net, settlement date).
- **Shift**: an operator's work session at a register: opening float, all
  transactions, expected vs. counted cash, closing report.
- **Discount / promo code / discount group**: percentage or fixed, scoped to products,
  time products, or tariffs; assignable to user groups.

**Sessions**
- **User session**: from login to logout; persists when the user moves to another seat.
  A user can have only one active session.
- **Billing period**: from session start until the time is invoiced. Logging out and
  back in within the period must NOT re-apply the start fee.
- **Pending session**: the host lost its connection to the server. The session is kept
  for a configurable timeout (default 180 s) and resumes on reconnect, or closes when
  the timeout expires.
- **Suspended session**: a login sent to a host that is still offline/booting.

**Gamification**
- **XP (experience points)**: points members earn from activity. Separate from loyalty
  points: XP can't be spent, it only measures progress.
- **Level**: a member's account level computed from lifetime XP (e.g. Level 1–100),
  using an admin-defined XP curve. Each level can have a name, badge/icon, color and
  perks (e.g. a discount group, bonus loyalty points, free minutes, a cosmetic frame
  in the client shell, priority booking).
- **Tier / rank**: optional named bands of levels (e.g. Bronze, Silver, Gold,
  Platinum, Diamond) that can be linked to a user group so perks apply automatically.
- **XP rule**: how XP is earned: per minute/hour played (optionally different per host
  group, time of day or day of week, e.g. double XP on weekday mornings), per peso
  spent, per visit/check-in, per streak day, per challenge completed, per referral,
  per tournament played or placed. Includes daily/weekly caps.
- **Challenge**: an admin-defined goal with:
  - type: play X hours, play a specific game/app X hours, visit X days in a row,
    spend ₱X, buy product/time product X, play in a specific zone, play during
    off-peak hours, refer a friend, attend an event/tournament, or a custom rule
    built from these conditions (AND/OR).
  - schedule: one-time, daily, weekly, monthly, or season-long; start/end dates.
  - audience: all members, specific user groups, levels or tiers, or branches.
  - reward: XP, season points, loyalty points, free time product, product, badge,
    discount/promo code, or a raffle entry.
  - limits: completions per member, total completions, and whether it needs staff
    approval (for things like tournaments).
- **Challenge progress**: each member's progress per challenge (current value,
  target, completed at, reward claimed at).
- **Achievement / badge**: a permanent trophy for milestones (first visit, 100 hours
  played, season champion, tournament winner, etc.), shown on the profile.
- **Season (ladder)**: a ranked competition period with name, start date, duration
  (3, 6, 9 or 12 months, configurable per organization or branch), status (upcoming /
  active / ended), points rules, end-of-season rewards per rank bracket, and an
  archived final leaderboard.
- **Season standing**: a member's season points and rank in the current season.
  These reset to zero when the next season starts.

**Tournaments**
- **Game title**: an esports game the club runs events for (e.g. Valorant, Dota 2,
  Mobile Legends, CS2, Tekken, EA FC), linked to its app/executable, with default
  team size, match format and score type (rounds, kills, points, win/loss).
- **Tournament**: name, game, banner/rules text, branch, mode (solo / team), team
  size + allowed substitutes, bracket format, match format (Bo1, Bo3, Bo5; finals can
  differ), schedule (registration open/close, check-in window, start date/time),
  capacity (max players/teams), status (draft → registration open → registration
  closed → check-in → in progress → completed / cancelled), visibility (public,
  members only, invite only).
- **Bracket format**: single elimination, double elimination, round robin, Swiss,
  and group stage + playoffs. Handles byes automatically when the number of entries
  isn't a power of two, plus an optional third-place match.
- **Eligibility rules**: minimum account level, tier, or season rank; allowed user
  groups or branches; minimum age (from the birthdate); account in good standing (not
  banned, no unpaid debt); optional staff approval. For teams, choose whether every
  member must qualify or only an average/minimum team level is required.
- **Team**: name, tag, logo, captain, members, substitutes, invite code. Teams can be
  created for one tournament or be persistent club teams reused across events.
- **Team invitation**: the captain invites members by username or shares an invite
  code/QR; invitees accept or decline; the roster locks at registration close.
- **Registration (entry)**: player or team, entry status (pending payment / pending
  approval / registered / waitlisted / checked in / withdrawn / disqualified), seed,
  entry fee paid.
- **Entry fee**: free, or paid by deposit, cashless (QR Ph / GCash / Maya via the
  payment module), loyalty points, or cash at the counter. Supports per-player or
  per-team fees and refund rules on withdrawal or cancellation.
- **Match**: round, bracket position, links to the next match for the winner (and the
  loser, in double elimination), participants, scheduled time, assigned hosts (PCs) or
  endpoints (consoles), games within the match (for Bo3/Bo5), scores, winner, status
  (scheduled / ready / live / awaiting confirmation / disputed / completed / forfeit).
- **Prize**: per placement (1st, 2nd, 3rd, top 8…): cash, deposit credit, time
  products, products, loyalty points, XP, season points, badges, or a custom
  description. Supports a prize pool built from entry fees (percentage) plus a club
  contribution.

**Apps & shell**
- **App / executable**: a game or program with title, cover art, category, launch path,
  arguments, working dir, age rating, and attached deployment profiles, license
  profiles, personal file profiles, and tasks.
- **App group**: the set of apps visible to a host group or user group.
- **Deployment profile**: copies game files from a server share to the client disk
  before launch (comparison modes: fast / standard / thorough; mirror copy; ignore
  cleanup; minimum free space; least-used cleanup when the disk is full).
- **License profile**: a pool of launcher accounts (Steam, Epic, Battle.net, Riot…)
  that is automatically assigned to a guest at launch and revoked afterwards.
- **Personal user files (PUF)**: save-game and config folders synced to the server at
  logout and restored on any PC at login or launch, with size quotas.
- **Security profile**: Windows restrictions such as hidden drives, blocked programs,
  disabled Task Manager / CMD / registry, locked taskbar, and group-policy style rules.
- **Skin**: a theme for the client shell (colors, logo, background, layout).
- **Task**: an automatic action on an event (before deployment, before launch, after
  exit, on login, on logout, on startup): run a script, launch a process, redirect a
  folder, show a notification.
- **Variable**: `%name%` aliases for paths/values used in executables and tasks.

**Notifications**
- **Notification**: an event (food order, help request, low stock, reservation
  starting, host offline, shift not closed, payment received, level up, challenge
  completed, season ending, tournament match ready, dispute raised, etc.) delivered
  to the web Manager and Client in real time and to mobile devices as push
  notifications, filtered by permissions, branch, and per-person notification
  preferences.

---

## 3. Critical business rules (must be implemented exactly and unit-tested)

### Billing
1. **Time charging runs every minute** on the server (never trust the client clock).
2. **Payment priority**: time products first, then deposit. Never the other way round.
   Each source can be disabled per user group.
3. A time product is **eligible** only if it matches the user's group, the current host
   group, and the current day/time window, and has not expired. If several are
   eligible, use the highest-priority one.
4. If nothing can pay for the next minute: if the user group has credit and the credit
   limit is not exceeded, continue on credit (the balance goes negative); otherwise warn
   the user (configurable warnings at e.g. 10, 5, 1 minutes) and then log them out and
   lock the PC.
5. **Displayed remaining time** must be computed by simulating future tariff schedules
   (e.g. a ₱500 deposit shows a different number of hours at 10:00 than at 19:00 if
   the evening rate is higher), and must exclude time products not valid on the current
   host. Show "∞" when credit is enabled.
6. **Closing a balance** ends the session, creates an invoice for unbilled play time,
   and lists all unpaid invoices for payment by deposit, cash, card, e-wallet, etc.
   Auto-invoice and auto-pay-from-deposit can be switched on per user group.
7. **Voiding**: only whole invoices can be voided. On void, the operator picks a refund
   method (original method, to deposit [not for guest accounts], or no refund); stock is
   returned; points spent are refunded and points earned are clawed back. Requires a
   permission.
8. **Loyalty points** are awarded only when an invoice is fully paid; nothing is earned
   on items paid with points. Points can also be earned per hour played (awarded when
   the session's invoices close).
9. Every money operation belongs to an **open shift**; no register operation is allowed
   without one (unless the shift mode says otherwise). This applies equally to sales
   made from the web Manager and from the mobile app.
10. All financial records are **append-only** with a full audit trail (who, when, which
    register, which branch, which device/app). Corrections are new records, never edits.
11. Handle the tricky edge cases: server restart during active sessions, client
    disconnects, clock changes/DST, two operators editing the same user (including one
    on web and one on mobile), double-taps on payment buttons (idempotency keys), an
    offline Companion, and a mobile app losing connection mid-payment.

### Cashless payments
12. **A cashless payment counts as paid only when the provider confirms it**, either
    through a webhook with a verified signature or a server-side status check against
    the provider API. An operator, a guest, a screenshot or a reference number typed
    by hand must never mark a payment as paid. The only exception is an optional
    "manual e-wallet" mode for clubs without a gateway: it must require a permission,
    record the reference number, and stay flagged as "unverified" in reports.
13. Time, deposit or products are credited only after confirmation, and exactly once,
    even if several webhooks arrive or a webhook arrives after a status check.
14. Dynamic QR codes and checkout links have an expiry. Expired or cancelled intents
    can never be paid; a new intent must be created.
15. Refunds and voids of cashless payments go back through the provider's refund API
    when it supports refunds (full or partial); otherwise the operator chooses refund
    to deposit or cash, and the system records it.
16. Provider fees are recorded per transaction so reports can show gross, fee and net.
17. The club server usually sits behind NAT, so design how webhooks reach it: a small
    cloud webhook relay, a tunnel, or port forwarding with a public domain. Also add a
    fallback that polls pending intents until they are confirmed or expire.

### Gamification
18. **XP and season points are computed by the server** from confirmed events (billed
    play minutes, fully paid invoices, completed check-ins, completed tournament
    matches). Nothing earned from unpaid, voided or refunded activity counts; if an
    invoice is voided, the XP and season points from it are reversed.
19. **Lifetime level never resets** by default. An organization setting can choose:
    (a) levels are lifetime, the ladder resets; (b) levels also reset each season
    (with an optional "soft reset", e.g. drop a set number of levels/tiers instead of
    going to zero).
20. **Season reset**: when a season ends (at 00:00 in the organization's time zone
    on its end date), the system freezes and archives the final leaderboard, hands out
    end-of-season rewards per rank bracket automatically (or queues them for staff
    approval), resets every member's season points, and starts the next season with
    the same duration (3, 6, 9 or 12 months) unless an admin changes it. The reset job
    must be idempotent and safe if the server is down at the reset moment (it catches
    up on next start).
21. Ties on the ladder are broken by who reached the score first.
22. Anti-abuse: daily/weekly XP caps, no XP while a host is idle/AFK beyond a
    configurable time (based on input activity reported by the client), no XP on
    free/100%-discounted time unless enabled, and a full XP/points audit log.
    Operators can adjust XP or season points only with a permission and a required
    reason.
23. Challenge progress updates in near real time, and rewards are granted exactly
    once per completion.
24. Members can opt out of appearing on public leaderboards (privacy); they still earn
    XP and levels.

### Tournaments
25. **Eligibility is checked by the server** at registration, when joining a team,
    and again at check-in (a member's level can't drop, but bans, debt or group
    changes can make them ineligible). The reason is shown when someone isn't eligible.
26. A member can be on only one team per tournament, and only in one active match at
    a time.
27. A registration counts only when the entry fee is confirmed paid (same rule as
    cashless payments: the gateway confirms, never a screenshot) and every required
    team member has accepted. Unpaid or incomplete entries expire at registration close
    and free up the spot for the waitlist.
28. **Check-in**: entries that don't check in before the window closes are removed (or
    marked forfeit), and the bracket is generated or regenerated before round 1 starts.
29. **Seeding** options: by account level, season rank, team average level, random, or
    manual by staff. Avoid same-team or same-group clashes in early rounds when
    possible.
30. **Results**: both captains (or both players) report the score from the client or
    mobile app; if they match, the result is confirmed automatically, otherwise the
    match goes to "disputed" for a staff decision (with screenshot upload). Staff can
    always override, with a reason, and every change is audited. The winner advances
    automatically; the bracket updates in real time.
31. No-shows: if a participant isn't ready by match time + a grace period, staff can
    award a forfeit win.
32. Cancelling a tournament or withdrawing before the deadline refunds entry fees
    according to the tournament's refund rule (to the original method, deposit or
    points). Prizes are awarded only after the tournament is marked complete; prize
    credits go through normal invoices/deposit records so the money trail stays intact.

---

## 4. Feature requirements by app

### 4.1 Manager (web)
- **Live map**: real-time floor plan showing each host's status, current user, elapsed
  and remaining time, and alerts. Click a seat to: log a user in, log them out, close
  their balance, move them to another seat, send a message, lock, restart, shut down,
  power on (Wake-on-LAN), take a screenshot, open the process list, or put it in
  maintenance mode.
- **Queue / waitlist** when the club is full, with notifications when a seat frees up.
- **Reservations/booking**: reserve hosts or host groups for a time slot, with
  deposit/prepayment (including cashless), a no-show policy, a calendar view, and
  conflict detection. Reserved hosts show a countdown and block walk-in logins.
- **POS screen**: fast, touch-friendly product grid with categories, search and barcode
  input. Cart, discounts, promo codes, split payments, "pay later" (on account), deposit
  top-up, selling time products and bundles, receipt printing via the Companion.
- **Cashless checkout**: in the POS, choose "QR Ph / GCash / Maya" to show a dynamic
  QR with the amount on screen or on a customer-facing display (second monitor or
  tablet), with a countdown and live status that changes to "Paid" automatically.
  Also supports sending a payment link by SMS or email, cancelling or regenerating a
  QR, split payments mixing cash and e-wallet, and a "pending payments" panel.
- **Shifts**: open, close, cash in, cash out, expected vs. actual count, and a Z-report
  (with cashless totals shown separately from cash). Shift modes: per-operator, shared
  register, no-shift.
- **Customers**: search, create, edit, groups, deposit history, invoices, sessions,
  points, owned time products, level/XP, teams, tournament history, notes, ban,
  password reset, merge duplicates.
- **Shop & inventory**: products, categories, bundles, warehouses, stock operations,
  suppliers, and low-stock alerts.
- **Loyalty & marketing**: points rules, promotions, promo codes, and referrals.
- **Gamification**:
  - Level designer: XP curve (formula or table), level names, badges, tiers, and
    perks per level/tier (linked to user groups or discount groups).
  - XP rules editor with multipliers, schedules (e.g. double-XP weekends) and caps.
  - Challenge builder: create, schedule, target and reward challenges with a
    no-code condition builder; preview who qualifies; duplicate templates; pause or
    end early.
  - Season manager: set duration (3, 6, 9 or 12 months), start date, rank-bracket
    rewards (e.g. #1, #2–3, top 10, top 10%), view the live ladder, end or extend a
    season, and browse past seasons' archived leaderboards.
  - Member gamification view: level, XP history, season rank, challenges in
    progress, badges, and manual adjustments (permission + reason).
  - Reports: active members by level/tier, challenge completion rates, XP sources,
    retention and visit frequency before/after a challenge or season, and cost of
    rewards given.
- **Tournaments**:
  - Tournament builder: game, format, team size, eligibility rules, fees, prize
    table, schedule, rules text, and banner. Includes templates for repeat events
    (e.g. "Weekly Valorant 5v5").
  - Registration management: approve/reject, waitlist, manual add, edit rosters, and
    refunds.
  - Check-in desk and a seeding screen (automatic + drag-to-reorder).
  - Interactive bracket view: start matches, assign PCs/zones (automatically creates
    reservations for those hosts so they can't be taken by walk-ins), confirm or edit
    scores, resolve disputes, forfeits, and undo the last result.
  - Match-day control panel: upcoming/live matches, which PCs are in use, and
    announcements to all participants.
  - Public display mode: a full-screen bracket and live match board for a TV or
    projector in the club, and a shareable public bracket page (no login needed).
  - Reports: entries, revenue from fees, prize costs, attendance and no-shows, and
    new members gained from tournaments.
- **Apps management**: app library with cover art, executables, deployment, license
  profiles, PUF, tasks, and variables.
- **Remote management**: file browser, process manager, and running scripts on one or
  more hosts.
- **Reports & analytics**: revenue (by period, branch, register, operator, payment
  method, product, category), occupancy heatmaps by hour/day, average session length,
  top customers, top apps, shift reports, stock reports, and full transaction logs.
  Export to CSV/Excel/PDF and email reports on a schedule.
- **Reconciliation report**: cashless payments by method and provider, fees, net
  amounts, settlements, and mismatches (paid in the provider but not in our system,
  or the reverse).
- **Settings**: organization, branches, currency, taxes, time zone and work schedule,
  network/hostname/TLS certificate, client settings, finance rules, payment providers
  (connect accounts in sandbox and live, enable methods per branch/register, fee
  handling: absorb or pass a surcharge to the customer, test the connection and
  webhook), operators and permission sets, policies (password, age, session cleanup),
  gamification and season settings, backups, plugins, notification rules, and a
  license/subscription screen.
- **Permissions**: fine-grained RBAC (e.g. view expected cash, void invoices, give
  discounts, edit prices, remote-control PCs, view reports, manage settings, use the
  mobile app, manage payment providers, mark manual e-wallet payments, adjust XP,
  manage tournaments, resolve disputes), grouped into permission sets/presets. The UI
  hides what the operator cannot do and the API enforces it.

### 4.2 Manager Mobile (iOS & Android)
- Feature parity with 4.1, with screens designed for touch: bottom-tab navigation
  (Map, POS, Customers, Reports, More), a pinch-to-zoom live map, and swipe actions on
  lists.
- Tablet layout: split view (map + detail, POS grid + cart) for use as a counter POS.
- Camera barcode/QR scanning for products, customer cards, guest login, and
  tournament check-in.
- Cashless checkout from the phone or tablet POS: show the dynamic QR full-screen to
  the customer, get a push notification and status change when it's paid, and view
  pending or expired intents.
- Gamification: view the live ladder, member levels and challenge progress, approve
  challenge completions that need staff approval, and get push notifications for
  season end, top-rank changes and rewards waiting for approval.
- Tournaments: run the check-in desk with QR scanning, view and update the bracket,
  confirm scores and settle disputes, and get push notifications for disputes,
  no-shows and matches ready to start.
- Push notifications with deep links (e.g. tapping "Food order from PC 12" opens that
  order), plus per-operator notification preferences and quiet hours.
- Biometric unlock, auto-lock after inactivity, and remote sign-out of a lost device
  from the web Manager.
- Owner dashboard: live revenue (cash vs. cashless), occupancy, active sessions and
  alerts per branch, plus a branch switcher.
- Remote-management actions that are destructive (shutdown, restart all, void) require
  a confirmation step.
- Complex, rarely-used settings screens (e.g. security profiles, deployment profiles,
  task scripts) may be view-only or simplified on phones, but must be fully editable
  on tablets. List any such exceptions in your plan.

### 4.3 Client (gaming PC shell)
- Lock screen with login (username/password, QR code login via the mobile app,
  optional RFID/card), registration if allowed, and club branding.
- After login: remaining time, balance, points, game/app library with search and
  categories, a shop to order food (orders go to the Manager web and mobile apps as
  notifications), time purchases using the deposit, a staff chat/help button, and an
  end-session button.
- **Self-service cashless payments**: guests can top up their deposit, buy time
  products, or pay for food orders directly on the PC by scanning a QR Ph code shown
  on screen with GCash, Maya or a bank app. Credit is applied automatically once the
  server confirms payment. Guests at the lock screen (not logged in) can buy a guest
  session with a QR if the club enables it. The QR is generated by the server; the
  client never holds gateway keys.
- **Gamification in the shell**: the member's level, an XP progress bar, a tier badge
  and a season rank on the home screen; a challenges tab (active, in progress,
  completed, claimable rewards); the season leaderboard with a countdown to the
  reset; badges/achievements; level-up and challenge-complete animations and toasts;
  and the season-end results screen with any reward earned. Report input activity to
  the server for AFK detection.
- **Tournaments tab**: browse upcoming tournaments with clear eligibility badges
  ("Level 20+ required: you're Level 18"), register solo, create a team (name, tag,
  logo), invite friends or join by code, pay entry fees (deposit, QR Ph/GCash/Maya, or
  points), check in, see the live bracket and own next match, a "your match is ready
  at PC 12" alert, report scores with screenshot upload, and view results, prizes
  won and tournament history on the member profile.
- On assigned match PCs, the shell can show a tournament match mode (match info,
  opponent, timer) and launch the game automatically.
- Kiosk hardening: replaces explorer.exe, blocks Alt+Tab-out, Ctrl+Alt+Del options and
  Task Manager according to the security profile, watchdog service, tamper detection,
  and a manager unlock password for staff.
- Runs the app launch pipeline in this order: pre-deployment tasks → deployment →
  restore personal files → pre-license tasks → assign license account → pre-launch
  tasks → launch (auto or on a second click) → post-exit tasks. Show progress to the
  user; cancelling stops the pipeline; revoke a license account if the app isn't started
  within 60 s.
- On logout: save the personal files, close all apps, clean temp/user data per policy,
  and return to the lock screen.
- Offline resilience: if the server is unreachable, keep the session running within the
  pending timeout and then lock.
- Multi-language and skinnable.
- Auto-update from the server.

### 4.4 Server
- REST API (OpenAPI/Swagger documented, versioned `/api/v1`) + WebSocket gateway,
  shared by the web Manager, the mobile app and the client.
- A billing engine running as a reliable scheduled worker (idempotent per-minute ticks,
  safe across restarts).
- Host discovery on the LAN, host registration, heartbeat, and command dispatch
  (lock, reboot, shutdown, WoL, run script, file transfer).
- File share/sync service for deployments and personal user files.
- Payment module: provider adapters behind a common interface (create intent, get
  status, cancel, refund, verify webhook, list settlements), webhook endpoint with
  signature verification, the polling fallback, an expiry job, and nightly
  reconciliation. New providers can be added as plugins. Online payments for
  reservations, tournament fees and remote top-ups use the same module.
- Gamification engine: an event-driven processor that consumes billing, sales,
  session, check-in and tournament events, applies XP rules and caps, updates
  challenge progress, grants rewards, and pushes real-time updates. Also a scheduled
  season job for resets, reward distribution and archiving, and a leaderboard cache
  (e.g. Redis sorted sets or materialized views) for fast ranking.
- Tournament engine: bracket generation for every format (including byes, double
  elimination losers' bracket, Swiss pairing, group-to-playoff advancement), the match
  state machine, auto-advance, result reconciliation, scheduling, host reservation,
  waitlist promotion, and real-time bracket events over WebSockets. Connects to the
  payment module (fees/refunds), the gamification engine (XP, season points and
  badges for participating and placing) and the notification service. Optional plugin
  points for game APIs (e.g. Riot/Steam match data) to import results automatically
  later.
- Notification service: real-time events to web clients and the client shell, plus
  push delivery to mobile devices via APNs/FCM (device token registry, retries,
  per-person filters).
- Scheduled jobs: backups (to a non-system drive or the cloud), report emails, session
  cleanup, expiry of time products and payment intents, reservation reminders, season
  resets, and tournament reminders.
- A plugin system (server-side hooks/events + a manager UI extension point), e.g. a
  single-sign-on plugin across branches, payment gateway plugins, SMS/email providers.
- Multi-branch support with per-branch data scoping.
- Secure remote access for the mobile app from outside the club (public domain or
  relay, TLS required, optional IP allowlist).
- A public, read-only web page for tournament brackets and season leaderboards
  (respecting members' privacy settings), and an API that a future member-facing app
  can use to view and register for tournaments from outside the club.
- Structured logging, health endpoint, metrics.

### 4.5 Companion
- Pairing with the server using a token, linked to one register.
- Drivers/adapters: ESC/POS receipt printers (USB/network), cash drawer kick,
  barcode scanner (COM/HID), and a payment terminal interface (an abstract adapter so
  local providers can be plugged in).
- Accepts print and drawer jobs triggered from either the web Manager or the mobile app.
- Optional customer-facing display output for showing cashless payment QR codes.
- Local web UI on localhost for device setup and test prints.
- Queues jobs locally if the server connection drops.

---

## 5. Non-functional requirements
- **Security**: TLS everywhere (support custom PFX certificates and a self-signed
  default), hashed passwords (Argon2/bcrypt), rate limiting on logins, signed
  client/device registration, secure token storage on mobile (Keychain / Keystore),
  audit log for every sensitive action, and no secrets in the client or mobile app.
  Gateway API keys and webhook secrets are encrypted at rest and never sent to the
  client, companion or mobile app. No card data is stored by our system; card
  payments use the provider's hosted checkout or terminal to stay out of PCI scope.
- **Privacy**: comply with the Philippine Data Privacy Act (consent at registration,
  data export and deletion on request, minimal personal data on public pages).
- **Reliability**: the server must survive restarts without losing sessions, money,
  XP or tournament state. Use DB transactions for all financial operations and an
  outbox pattern for events.
- **Performance**: 200+ hosts per server with sub-second map, leaderboard and bracket
  updates on both web and mobile; the mobile app must stay smooth on mid-range
  Android phones.
- **Localization**: all UI strings translatable and shared between web, mobile and
  client (English and Filipino first). Currency, date and time zone are configurable
  per organization.
- **Testing**: unit tests for the billing engine, pricing rules, payment intent state
  machine, XP rules, season reset and bracket generation (aim for 90%+ coverage
  there); integration tests for the APIs and payment webhooks (using provider
  sandboxes); end-to-end tests for the POS, cashless checkout, login and tournament
  flows on web (Playwright) and mobile (Detox or Maestro). Include a simulator that
  fakes N client PCs, payments and tournament entries for load and demo testing.
- **DevOps**: Docker Compose for local dev, seed data (demo club with zones, tariffs,
  products, members with levels, an active season, challenges and a sample
  tournament), CI pipeline (including mobile builds via EAS), database migrations,
  and over-the-air updates for the mobile app where store policies allow.
- **Docs**: README, architecture doc, API docs, admin setup guide, payment provider
  setup guide, and a mobile app setup guide (connecting to a server, enabling push,
  store release steps).

---

## 6. Build phases (follow this order)
1. **Foundation**: monorepo setup (server, web Manager, mobile app, client, companion,
   shared packages), server skeleton, DB schema + migrations, auth, operators &
   permissions, branches, Manager shell with login.
2. **Hosts & sessions**: host registration, heartbeat, live map, a minimal Client
   (lock screen, login, logout), host groups, layouts.
3. **Billing engine**: tariffs, time products, deposits, per-minute charging, payment
   priority, credit, remaining-time calculation, close balance, invoices.
4. **POS & shifts**: products, cart, payments, shifts, voids, receipts, Companion v1.
   Cashless payments v1: provider abstraction, one gateway adapter in sandbox, QR Ph
   dynamic QR at the POS, webhooks + polling, refunds.
5. **Manager Mobile v1**: app shell, login + biometrics, live map, seat actions,
   POS (including cashless checkout), shifts, push notifications. From here on, every
   new Manager feature gets its mobile screens built alongside the web version.
6. **Client shell full**: app library, launch pipeline, security profiles, skins,
   shop ordering, chat, self-service QR top-ups and purchases on the gaming PC.
7. **Deployment, PUF, licenses, tasks, variables.**
8. **Inventory, loyalty, gamification (levels, XP rules, challenges, seasons/ladder,
   badges), promotions, reservations, queue.**
9. **Tournaments**: game titles, tournament builder, eligibility, teams and
   invitations, entry fees, check-in, bracket engine (single/double elimination first,
   then round robin, Swiss, groups), score reporting and disputes, host reservations,
   public bracket display, prizes.
10. **Reports, reconciliation, scheduled emails, backups, plugins, multi-branch
    polish, payment provider go-live, app store release.**

Each phase must end with working, tested, demoable software.

---

## 7. Your first response
Before writing any code, give me:
1. Your recommended tech stack, with reasoning and trade-offs (especially for the
   Windows client shell and the mobile app).
2. A high-level architecture diagram (Mermaid) showing all components and protocols,
   including the payment gateway and webhook path.
3. The full database schema (entities, key fields, relations) as a Mermaid ER diagram
   plus notes.
4. The billing engine design: the algorithm for the per-minute tick, the
   remaining-time calculation, and how you will guarantee correctness across restarts.
5. A monorepo folder structure.
6. The API surface outline (main resources and WebSocket events).
7. A detailed task breakdown for Phase 1.
8. Any questions, ambiguities, or risks you see.
9. How code will be shared between the web Manager and the mobile app (monorepo
   packages), and which screens need a different design on mobile versus tablet.
10. A comparison of PayMongo, Maya Business, Xendit and HitPay for this use case
    (in-store dynamic QR, wallet checkout, refunds, webhooks, fees, settlement,
    onboarding requirements for a gaming club business), your recommendation, and the
    full payment intent lifecycle and webhook design.
11. The gamification design: the XP curve proposal, the event pipeline from billing
    and sales events to XP, challenge progress and rewards, the season reset algorithm
    (including catch-up after downtime), and the leaderboard storage strategy.
12. The tournament design: the data model for brackets (how matches link to the next
    match for winners and losers), the bracket generation algorithm for each format,
    the match/result state machine, and how eligibility, entry fees and prizes connect
    to the gamification and payment modules.

Then wait for my "go" before implementing Phase 1.
