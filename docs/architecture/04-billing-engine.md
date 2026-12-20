# 04 - Billing engine

Status: approved by the human on 2026-12-20. Deliverable 4 of PRODUCT_SPEC section 7. Covers rules 1 to 6 and 11.
All amounts are in centavos (5000 = PHP 50.00). Table names match [03](03-database-schema.md).

## 1. Principles

1. The server decides. The client shows a countdown but never reports time used.
2. One pure function, `decideMinute`, in `packages/domain`, decides how a minute is paid. The live
   tick, the remaining-time forecast and the warnings all call it, so they cannot disagree.
3. Each charged minute is one appended row, unique per session and minute.
4. Minutes are charged **at their start**. Nobody plays a minute that could not be paid for.
5. The time authority is the database clock.

## 2. Balance, without double counting

```
balance = deposit_minor - unpaid_invoices_minor - unbilled_usage_minor
```

| Term | Derived from |
|---|---|
| `deposit_minor` | Sum of `deposit_entries.amount_minor` |
| `unpaid_invoices_minor` | Sum of (total - paid) over invoices that are not paid or voided |
| `unbilled_usage_minor` | Sum of `usage_charges.amount_minor` in billing periods with **no** `billing_period_closures` row |

A tick does not touch the deposit. It adds a usage charge, so `unbilled` rises. Closing the balance
inserts, in one transaction, the invoice, its lines and the `billing_period_closures` row. The same
amount leaves `unbilled` and enters `unpaid`, so the balance does not move. A minute belongs to one
period and a period can have one closure (primary key), so it can never be billed twice.

**Example 1.** Deposit 50000, unpaid food invoice 8500, then 90 minutes at 5000 per hour = 7500.

| Step | deposit | unpaid | unbilled | balance |
|---|---|---|---|---|
| After playing | 50000 | 8500 | 7500 | **34000** |
| Play time invoiced | 50000 | 16000 | 0 | **34000** |
| Play invoice paid from deposit | 42500 | 8500 | 0 | **34000** |
| Food paid in cash | 42500 | 0 | 0 | **42500** |

A nightly job recomputes the three terms from facts and raises an alert on any difference. It never
corrects a difference silently.

## 3. The charge for one minute

Rounding each minute separately would drift: 5000 / 60 = 83.33, and 60 rounded minutes of 83 make only
4980. So we round the **running total** and charge the difference.

```
UNIT = 1/600000 centavo                     (60 minutes x 10000 basis points)
accrued += hourly_rate_minor x (10000 - discount_bp)        exact integer
metered  = quantize(accrued / 600000)       nearest centavo, half up (default)
total    = max(min_charge_minor, start_fee_minor + metered)
charge   = total - period_total_so_far      never negative
```

- `accrued` and the period total are stored on each row (`accrued_units_after`,
  `period_total_after_minor`), so the engine resumes from the last row with nothing held in memory.
- **Tariff rounding** (for example "round up to PHP 5") changes `quantize`. It is not added at
  invoice time, so the bill always equals what the guest saw.
- **Start fee, minimum charge and rounding** are fixed at the first minute paid with money in the
  period, using the tariff in force then (`basis_tariff_version_id`). They apply once per period, so
  logging out and in does not repeat them. Minutes covered by time products do not trigger them (Q13 in 08).
- The rate is read from the tariff window containing the minute's start, in local time.
- PHP 0 tariffs produce `source = 'free'`.

**Example 2, no drift.** 5000 per hour: minutes charge 83, 84, 83, 83 ...; after 60 minutes exactly 5000.

**Example 3, start fee 1000, minimum 3000, rate 6000 per hour.**

| Minute | 1 | 2 to 20 | 21 | 25 | Logout, login, 30 |
|---|---|---|---|---|---|
| Charge | 3000 | 0 | 100 | 100 | 100 |
| Period total | 3000 | 3000 | 3100 | 3500 | 4000 |

The minimum is taken in the first minute, so a guest with only 2000 and no credit cannot start. That is
deliberate: otherwise they could leave owing the rest.

**Example 4, rate change.** Start at 17:58:30; the rate goes from 5000 to 8000 at 18:00. Minute starts
17:58:30 and 17:59:30 use 5000, and 18:00:30 uses 8000: charges 83, 84, 133, total 300.

**Example 5, round up to 500 at 5000 per hour.** Charges of 500 at minutes 1, 7 and 13; others are 0.

**Example 6, 10% group discount on 5000 per hour.** 5000 x 9000 / 600000 = exactly 75 per minute.

## 4. Who pays: `decideMinute`

```
decideMinute(minuteStart, ctx):
  if group.time_products_pay_time:
      candidates = entitlements with minutes left, not revoked or expired,
                   matching customer group, host group, local weekday and hours at minuteStart
      pick highest priority, then earliest expiry, then oldest
      if found -> { source: time_product, amount: 0 }

  if tariff rate, start fee and minimum are all 0    -> { source: free, amount: 0 }
  charge = section 3
  if charge = 0                               -> { source: deposit or credit, as the last paid minute, amount: 0 }
  if group.deposit_pays_time and balance >= charge
                                              -> { source: deposit, amount: charge }
  if group.credit_enabled and exposure after charge <= credit_limit (null = unlimited)
                                              -> { source: credit, amount: charge }
  otherwise                                   -> { stop }
```

- Time products always come before deposit (rule 2); a disabled source is skipped, never reordered.
- A charge can be 0 for a minute already covered by the minimum charge or a rounding block. The guest
  has paid for it, so it is allowed even when the balance has reached 0.
- `balance` includes unpaid invoices, so a guest who owes for food has less to play with.
- `exposure` is `max(0, -balance)` after the charge. If the group may not pay time from deposit, it is
  `unpaid + unbilled`, so the deposit does not quietly back the credit.
- `source` describes how the minute was authorized. Actual settlement happens when the invoice is paid.

**Example 7.** Two product minutes left, deposit 100, rate 6000 per hour, no credit. Minutes 1 and 2 use
the product, minute 3 costs 100 from deposit, and minute 4 stops the session.

## 5. The tick

Each session has its own minute boundaries in `sessions.next_charge_at`. The worker wakes every few
seconds, so load is spread out and a late wake-up loses nothing.

```
every 5 s, on the worker holding the advisory lock:
  ids = SELECT id FROM sessions WHERE status='active' AND next_charge_at <= now() ORDER BY next_charge_at
  for each id, with limited parallelism, one transaction:
    lock customer_accounts row, then sessions row, FOR UPDATE
    re-check status and next_charge_at            -- may have changed while waiting
    if host.last_seen_at is stale: mark session pending, commit, stop (section 7)
    while next_charge_at <= now():
      d = decideMinute(next_charge_at, ctx)
      if d is stop: end session (section 6); break
      INSERT usage_charges(session_id, minute_start = next_charge_at, ...)
      update customer_accounts.unbilled_usage_minor, time_entitlement_states
      next_charge_at += 60 seconds
    compute remaining time and due warnings; write outbox events
    COMMIT
```

The charge and the advance of `next_charge_at` commit together. A crash before commit leaves the minute
uncharged and due again; after commit it is no longer due. The unique key is a second line of defence.
A failed session is logged and retried without blocking others. Login charges the first minute in the
same transaction that starts the session, so a guest who cannot pay never gets in.

"Stale" means several missed heartbeats (default 30 s, with a heartbeat every 10 s).
Expected load: 200 sessions is about 3.4 short transactions per second.

## 6. Running out, logging out and closing a balance

- **Warnings** (10, 5 and 1 minutes by default) use the forecast in section 8. Each is sent once per
  session per threshold; a top-up that raises the time above the threshold re-arms it.
- **Cut-off**: session `ended` with `end_reason = 'out_of_time'`, then a lock command to the host. If
  the host misses it, the command is sent again on reconnect.
- **Logout** ends the session but leaves the billing period open, unless the group has `auto_invoice`.
- **Closing a balance** (rule 6), in one transaction: lock account, end session, create the play-time
  invoice, insert the closure, list all unpaid invoices. With `auto_pay_from_deposit`, the play invoice
  is paid from the deposit as far as it covers, leaving `partially_paid` if short. Lines
  group minutes by rate, and the last line absorbs rounding so lines add up to the period total.
- **Guests**: all invoices must be settled first; any remaining deposit and time is then forfeited with
  a `deposit_entries` row of type `forfeit` and entitlement revocations.
- If every minute was covered by time products, the closure has no invoice.

## 7. Restarts, disconnects and clock changes

**One rule covers client disconnects and server downtime:** when a host reconnects after a gap, charge
at most `pending_timeout` (default 180 s) of it, because the client locks itself after that long.

```
gap_start = host.last_seen_at;  lock_at = gap_start + pending_timeout
host reconnects at T:
  charge minutes with minute_start < min(T, lock_at)
  if T > lock_at: next_charge_at += (T - lock_at)          -- locked time is free
host does not reconnect: end the session, with no charge for minutes starting after gap_start
```

While a session is pending nothing is charged; the gap is settled when the outcome is known. After a
**server** outage the timeout to reconnect is counted from server start-up, so everyone gets a fair
chance to resume. A **client-only** outage past the timeout closes the session, as the spec says.

**Example 8, server crash.** Last committed minute 14:20:00, host last seen 14:20:35, host back at
14:28:10. The PC locked itself at 14:23:35. Minutes 14:21, 14:22 and 14:23 are charged. The locked time
(275 s) is skipped, so the next minute is due at 14:28:35: the guest keeps the 25 unused seconds of the
14:23 minute.

| Event | Handling |
|---|---|
| Server restarts | Everything needed is in PostgreSQL. Sessions with a stale `last_seen_at` become pending |
| Crash during a tick | Transaction rolls back; minute is due again |
| Two workers by mistake | Row lock and re-check; unique key refuses a duplicate |
| Clock moves backwards | `next_charge_at` is in the future, so nothing is charged twice |
| Clock jumps forward | Worker compares the database clock with its own monotonic timer. A difference over 30 s pauses charging and alerts; nobody is billed for a false jump |
| DST change | Minutes are counted in UTC; local time only selects the rate. A repeated or skipped local hour is billed by real elapsed time |
| Seat move | Same session and period. New host group applies from the next minute |
| Console / endpoint | No heartbeat, so never pending; staff stop it |

## 8. Remaining time

```
forecast(now): copy ctx; t = next_charge_at; n = 0
  repeat up to 7 days: d = decideMinute(t, copy); if stop: break
                       apply d to the copy; t += 60 s; n += 1
  return endsAt = t, minutes = n, capped if 7 days reached
```

It simulates future tariff changes, opening hours of time products, expiry, start fee and minimum
charge. Products not valid on the current host are never candidates, so they are excluded.

**Example 9.** Rates: 00:00 to 08:00 4000, 08:00 to 18:00 5000, 18:00 to 24:00 8000. Deposit 50000.

| Start | Calculation | Result |
|---|---|---|
| 10:00 | 8 h x 5000 = 40000, then 10000 at 8000 per hour = 1 h 15 min | **9 h 15 min**, ends 19:15 |
| 19:00 | 5 h x 8000 = 40000, then 10000 at 4000 per hour = 2 h 30 min | **7 h 30 min**, ends 02:30 |

With credit enabled the display is "∞" (rule 5). If a credit limit exists, the API also returns
`endsAt`, so staff see the real cut-off and warnings still work (Q12 in 08).

The server sends `endsAt` and its own time; the client counts down between updates. The forecast is
recomputed on login, seat move, purchase, top-up, group or tariff change, and each tick. At most 10,080
cheap steps are needed, and later work can jump between tariff boundaries if profiling shows a need.

## 9. Concurrency

| Conflict | Resolution |
|---|---|
| Tick versus top-up versus close | All lock the same `customer_accounts` row and run in turn |
| Two operators edit a member | `version` check; the second gets HTTP 409 and reloads |
| Double tap | Same idempotency key returns the first response; a new key for a paid invoice gets 409 |
| Two logins for one member | Partial unique index on non-ended sessions |
| Shift closes during a sale | Lock on the `registers` row |

**Global lock order** ([ADR 0006](../adr/0006-idempotency-locking-and-outbox.md)): idempotency key,
register, customer accounts (ascending ID), session, entitlement, invoice, payment intent, stock. Every
money transaction follows it, and the runner retries serialization failures and deadlocks.

## 10. Required tests

Named by rule, for example `rule-02 uses time products before deposit`. Besides examples 1 to 9:
property tests that (a) the sum of charges equals the rounded total for any rate and length, (b) the
balance is unchanged by invoicing, (c) the forecast equals the number of minutes the live engine then
charges, and (d) killing the worker at any step never adds or loses a minute.

## 11. Using the money and time primitives safely

From the P1-09 security audit (2026-12-21). The primitives in `packages/domain` are exact, but these
mistakes by their callers could still lose or create money.

| Topic | Rule |
|---|---|
| Partial refunds | Round the cumulative refund, subtract what was already refunded and cap at the amount paid. Two refunds of half of 101 would otherwise return 102 |
| Splits | Split a total once. Ties favour the first part, so splitting many small amounts favours it every time |
| Tiny lines | Merge identical invoice lines before rounding. 10% off 1,000 separate lines of 5 centavos would give 1,000 instead of 500 |
| Minute charges | Round the running total and charge the difference (section 3). Never scale each minute |
| Database values | Parse `bigint` columns and `SUM` in one strict place. `Number('')` and `BigInt('')` are both 0. Add `CHECK` limits inside the safe integer range |
| API input | Rebuild every amount with `Money.of`. Schemas limit signs, percentages and the number of split weights |
| Currency | `Money` checks only the form of the code. Compare it with the organization's currency |
| Time zones | Offer a list, not free text: `Etc/GMT+8` is valid but means UTC-8. Look up local time in Node or in PostgreSQL, not both, because their zone data can differ |
| Time windows | Include the start and exclude the end; handle windows that cross midnight (Q30 in 08). `secondOfDay` is a clock reading, not elapsed time; measure duration in UTC |
| Forecast cost | 10,080 time zone conversions take about 30 ms. Jump between tariff boundaries if many sessions reach the 7-day cap |
