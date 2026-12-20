# 11 - Gamification

Status: approved by the human on 2026-12-20. Deliverable 11 of PRODUCT_SPEC section 7. Covers rules 18 to 24.
ADR: [0013](../adr/0013-season-points-ledger-and-reset.md). All numbers below are starting proposals;
XP rates and rewards are the owner's decision.

## 1. Three separate currencies

| | Loyalty points | XP | Season points |
|---|---|---|---|
| Purpose | Spend | Measure lifetime progress | Rank in the current season |
| Ledger | `loyalty_entries` | `xp_entries` | `season_point_entries` |
| Resets | No | No, unless option (b) is chosen | Each season starts empty |

All are append-only ledgers with a projected total. Nobody can set a total; adjustments are new entries
with a permission and a required reason.

## 2. XP curve proposal

Cost from level L to L+1: `100 + 20 x (L - 1)` XP. Total to reach level L:
`100 x (L - 1) + 10 x (L - 1) x (L - 2)`.

| Level | 2 | 5 | 10 | 20 | 30 | 50 | 75 | 100 |
|---|---|---|---|---|---|---|---|---|
| Total XP | 100 | 520 | 1,620 | 5,320 | 11,020 | 28,420 | 61,420 | 106,920 |
| Weeks at 800 XP per week | <1 | <1 | 2 | 7 | 14 | 36 | 77 | 134 |

Assumed earning: 1 XP per confirmed minute (10 hours a week gives 600) plus about 200 from visits,
purchases and challenges. Early levels come quickly; level 100 takes a regular about two and a half
years. The curve is stored as the `levels` table, so the owner can edit any row or regenerate by formula.

Suggested tiers: Bronze 1 to 9, Silver 10 to 24, Gold 25 to 49, Platinum 50 to 74, Diamond 75 to 100.

Starting rules: 1 XP per minute, 1 XP per PHP 5 spent on shop items, 20 per daily visit. Deposit top-ups
earn nothing, since the same money earns when spent. Caps: 600 XP per day, 3,000 per week.

## 3. Event pipeline

```mermaid
flowchart LR
  B["Billing, ledger, check-in,<br/>tournament modules"] -->|"same transaction"| O[("outbox_events")]
  O --> G["Gamification consumer"]
  G --> R["Match XP rules,<br/>multipliers, caps"]
  R --> X[("xp_entries,<br/>season_point_entries")]
  G --> C["Update challenge_progress"]
  C --> D[("challenge_completions")]
  D --> W[("reward_grants")]
  W --> L["Ledger, entitlements,<br/>badges, promo codes"]
  X --> S["Level, standings"]
  S --> N["outbox: level.up,<br/>challenge.progress, leaderboard.updated"]
```

| Event | Confirms |
|---|---|
| `invoice.paid` | XP per peso; money-paid play minutes in that invoice |
| `billing.entitlement_minutes_used` (batched) | Minutes covered by a fully paid time product |
| `customer.checked_in` | Visits and streaks |
| `match.completed`, `tournament.completed` | Participation and placing |
| `invoice.voided`, `payment.refunded` | Reversal |

**Exactly once.** Each entry has a unique `source_key`, for example `invoice:{id}:rule:{id}`. Processing
an event, its entries, progress and follow-up events share one transaction, so a repeat changes nothing.

**When XP is granted.** Rule 18 says nothing unpaid counts, so minutes played on deposit or credit earn
XP only when their invoice is paid. The client can show "pending XP" meanwhile. Challenges also count
confirmed activity, so "near real time" (rule 23) means within seconds of confirmation (Q17 in 08).

**Reversals.** Each entry is reversed by one negative entry pointing to it. `reverses_entry_id` is
unique, so a void and a refund cannot both reverse it. A partial refund reverses proportionally,
rounded down. Levels may drop as a result (Q22 in 08). Rewards already given are flagged for staff
rather than taken back automatically.

**Anti-abuse (rule 22).** Caps are checked under the customer's account lock. The client reports input
activity; minutes past the idle limit earn nothing. Because a client can be tampered with, that report
can only **reduce** XP. Free and 100%-discounted time earns nothing unless enabled.

## 4. Challenges

- `condition` is a typed AND / OR tree over metrics: minutes played (filters: app, host group, hours),
  money spent, product bought, visits, streak days, referrals, events attended. It is validated data,
  never executable code.
- `period_key` is the local date, ISO week, month or season ID, which gives daily and weekly resets
  without a reset job.
- Reaching the target inserts `challenge_completions`; its unique key stops double completion. A
  `reward_grants` row with `source_key = completion:{id}:{index}` then pays exactly once, or waits as
  `pending_approval`.
- Global completion limits lock the challenge row while counting.

## 5. Season reset

**Nothing is deleted or set to zero.** Points belong to a season, so a new season simply has no entries.

An entry's season is chosen by the time its event was confirmed (`occurred_at`), not when it was
processed. So after downtime, late events still land in the right season.

```
season_job (every minute, and at worker start-up), under an advisory lock:
  while there is an active season with ends_at <= now():
    each step is one transaction that also inserts its season_run_steps row;
    a step that already has a row is skipped
    1 freeze       wait for transactions and gamification events from before ends_at to finish;
                   lock the season; status = ended
    2 archive      rank by (points desc, reached_at asc, customer_id); insert season_archive_rows
    3 reward       one reward_grants row per member per bracket,
                   source_key = season:{id}:{customer}:{bracket}; granted, or pending approval
    4 level_reset  only for option (b): negative xp_entries of type season_level_reset
    5 start_next   insert or activate next season: starts_at = previous ends_at, same duration
                   unless changed; previous_season_id UNIQUE prevents two successors
```

- **Catch-up**: the loop repeats, so a server that was off for several seasons closes each in order.
  Seasons with no activity produce an empty archive.
- **Crash safety**: it resumes at the first missing step.
- **Boundary**: `ends_at` is 00:00 local time on the end date, stored in UTC, using calendar months
  (31 January + 3 months = 30 April). Interval is start inclusive, end exclusive (Q18 in 08).
- Between the boundary and step 5, new points go to the next season, whose row is created in advance.
- **After the archive**: voiding an old invoice still reverses lifetime XP. The archived ladder does
  not change; the case is flagged to staff.
- Ending early or extending changes `ends_at`, audited, only while the season is active.

**Worked example.** A 3-month season ends 1 April 00:00 Manila (31 March 16:00 UTC). The server is off
from 31 March 20:00 to 2 April 09:00 local time. At 09:00 on 2 April it processes waiting events, closes the season with
its 1 April boundary, archives, rewards, and starts the next season dated 1 April.

**Lifetime level (rule 19).** Option (a) is the default. For option (b), a negative entry brings the
*level* XP to the target (zero, or a set number of levels down). The displayed lifetime XP excludes that
entry type, so history is kept.

## 6. Leaderboards

- **PostgreSQL is the source**: `season_standings` with an index on points, then `reached_at`. A club
  has thousands of members, not millions, and this index serves the top 100 and "my rank" quickly.
- Redis sorted sets were considered as the main store and rejected: they would need the tie-break packed
  into a floating-point score, and would have to be rebuilt after a restart. Redis caches pages only.
- **Ties (rule 21)**: `reached_at` is when the member reached the current total: the latest time among
  positive entries that have not been reversed. The earlier one ranks higher.
- **Privacy (rule 24)**: members who opt out are left out of public and client lists but keep their
  points. Staff see them, marked as hidden. Public ranks are numbered after removing them, so no gap
  reveals them; reward brackets use the true rank.
- Updates are pushed at most once a second per season, then clients refetch the page they show.

## 7. Required tests

XP for each rule; caps at the limit; duplicate events; void after payment; reset run twice; crash after
each step; downtime across one and several boundaries; ties; opted-out member winning a reward; leap
day; month-end starts; and manual adjustment without a reason refused.
