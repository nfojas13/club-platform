# 12 - Tournaments

Status: approved by the human on 2026-12-20. Deliverable 12 of PRODUCT_SPEC section 7. Covers rules 25 to 32.
ADR: [0014](../adr/0014-bracket-links-on-matches.md).

> **Payment and legal limits.** Some gateways prohibit contests with a buy-in or cash prize, and local
> gambling rules may also apply. Cashless entry fees are designed but **off by default**
> ([10](10-payments.md) section 10; Q10 in 08). Cash prizes and prize pools from fees need legal advice.

## 1. Lifecycles

```mermaid
stateDiagram-v2
  state "Tournament" as T {
    [*] --> draft
    draft --> registration_open
    registration_open --> registration_closed
    registration_closed --> check_in
    check_in --> in_progress : bracket generated
    in_progress --> completed
    completed --> [*]
  }
```

A tournament can be `cancelled` from any state before `completed`.

| Entry status | Meaning | Leaves when |
|---|---|---|
| `pending_payment` | Fee not confirmed, or a member has not accepted | Paid and roster complete; or registration closes |
| `pending_approval` | Waiting for staff | Approved or rejected |
| `registered` | Holds a place | Check-in, withdrawal |
| `waitlisted` | Complete, but no place | Promoted in order |
| `checked_in` | In the bracket | - |
| `withdrawn`, `disqualified` | Out | Final |

Incomplete entries do not take a capacity place, so an unpaid entry cannot block a paid one. At
registration close they are withdrawn, and the waitlist is promoted under a lock on the tournament row.

## 2. Eligibility (rule 25)

One pure function returns a list of reasons, for example `level_too_low {required: 20, actual: 18}`. It
runs at registration, on joining a team, and at check-in. The client only displays the reasons. "Every
member" or "team average / minimum" follows the tournament's setting. Age uses the birthdate at the
start date; a missing birthdate counts as not eligible when an age limit exists. Debt means a negative
balance or unpaid invoice.

## 3. Bracket data model

Each match stores where its participants go next:

| Column | Meaning |
|---|---|
| `winner_next_match_id`, `winner_next_slot` | The winner's next seat; null in a final |
| `loser_next_match_id`, `loser_next_slot` | The loser's next seat (double elimination, third place) |

Participants are in `match_slots` (slot 1 and 2, with `origin`). The full tree is created at generation,
so the bracket can be drawn before it is played, and advancing means filling one known slot. A check
confirms every slot is fed by exactly one seed, winner link or loser link, and that there are no cycles.

## 4. Generation

Generation is a pure function in `packages/domain`:
`(entries in seed order, format, options, random seed) -> stages, matches, links`. The random seed is
stored, so a draw can be reproduced and checked. It runs at the end of check-in and may be repeated
until round 1 starts (rule 28).

### Seeding (rule 29)

Order by level, season rank, team average level, random, or by hand. To avoid early clashes between
entries of the same club group, swap with the nearest seed in the same strength band; if no swap
works, keep the order. Best effort, as the rule allows.

### Single elimination

1. Bracket size `B` = next power of two, with `B - N` byes.
2. Seed positions: start with `[1]`; replace each `s` by `s, 2n+1-s` as the size doubles. For 8:
   `1,8,4,5,2,7,3,6`. Seeds 1 and 2 can meet only in the final, and the best seeds receive the byes.
3. Round `r`, position `p` (from 0) links its winner to round `r+1`, position `floor(p/2)`, slot
   `p mod 2 + 1`.
4. Bye matches are completed immediately and the entry moves on. Byes earn no match XP.
5. Optional third-place match: loser links from both semifinals.

**Example, 6 entries.** B = 8. Round 1: 1 v bye, 4 v 5, 2 v bye, 3 v 6. Semifinals: 1 v (4/5), 2 v (3/6).

### Double elimination

The winners bracket is as above with `k` rounds. The losers bracket has `2(k-1)` rounds:

- Losers round 1 pairs the losers of winners round 1.
- Even round `2j`: survivors play the losers dropping from winners round `j+1`.
- Odd round `2j+1`: survivors play each other.
- The order of dropping losers is reversed in alternate rounds to delay rematches.
- Grand final: winners champion v losers champion. If the losers champion wins and "reset" is on, a
  second final is played. It exists from the start and is skipped when not needed.
- A losers match with one empty side (from a bye) completes automatically; with two, it passes the
  empty side on.

**Check, 8 entries.** Winners 4+2+1 = 7, losers 2+2+1+1 = 6, grand final 1: 14 matches, plus a possible reset.

### Round robin

Circle method: fix one entry and rotate the rest. `N-1` rounds, or `N` rounds with one rest each if `N`
is odd. Ranking: match points, head-to-head, game difference, games won, then a staff decision or
tie-break match.

### Swiss

Rounds: `ceil(log2 N)` by default. Round 1 by seed, top half v bottom half. Later rounds pair equal
scores without rematches, searching with backtracking and moving an entry to the next score group when
needed. With an odd count, the lowest-ranked entry without a bye gets one, worth a win. Rounds are
generated only when the previous one is complete. Tie-break: Buchholz (sum of opponents' scores), then head-to-head.

### Groups and playoffs

Two stages. Seeds go into groups in a snake (1,2,3,4 then 4,3,2,1). Each group is a round robin. The
top places are seeded into the playoff so that group winners meet runners-up from **other** groups first.

## 5. Match state machine

```mermaid
stateDiagram-v2
  [*] --> scheduled
  scheduled --> ready : both slots filled, players ready
  ready --> live : started
  live --> awaiting_confirmation : one side reports
  awaiting_confirmation --> completed : both reports match
  awaiting_confirmation --> disputed : reports differ or timeout
  disputed --> completed : staff decides
  live --> completed : staff enters result
  scheduled --> forfeit : no-show after grace
  ready --> forfeit : no-show after grace
  live --> forfeit : staff decision
  completed --> live : undo, next match not started
  completed --> [*]
  forfeit --> [*]
```

- **Reports (rule 30)** come only from the captain (or player) of each side, identified by their own
  session. One person can never confirm for both sides. Staff reports are recorded as staff actions.
- Reports carry `result_version`; after an undo, old reports no longer count.
- **Advancing** happens in the transaction that completes the match: lock the match, set winner, fill
  the next slots, add `match_events`, write outbox events. Completing twice does nothing.
- **Override and undo** need a reason. They are allowed if the next matches have not started; otherwise
  staff must first undo those. Event and prize changes are audited.
- **One active match (rule 26)**: a match can start only if none of its players is in another live
  match. Checked with the player rows locked in ID order.
- **No-show (rule 31)**: after the grace period the server flags the match; staff award the forfeit.
- Assigning PCs creates a reservation, so the database constraint prevents double booking.

## 6. Entry fees, refunds and prizes

- **Fee**: an invoice with a `fee` line, linked through `tournament_entry_fees`. The entry advances when
  the ledger reports `invoice.paid`, so there is one rule for "paid" whatever the method. Cash taken in
  an open shift, deposit and points count as confirmed. Unverified manual e-wallet does **not** count.
- **Allowed methods** = tournament setting AND provider's allowed purposes AND deposit funding setting.
- **Refunds (rule 32)** on cancellation or timely withdrawal use the normal refund path, per payer. A
  provider refund may take days or need the player to claim it, so the entry is withdrawn at once and
  the refund has its own status. Cancelling a tournament creates one job per fee, safe to repeat.
- **Prizes** are paid only after `completed`: one `reward_grants` row per placement and member, with
  `source_key = tournament:{id}:prize:{prizeId}:{customerId}`. Deposit prizes become `deposit_entries` of type
  `prize`; products use a zero-price invoice so stock is correct; cash is a `cash_movements` record in
  an open shift. Percentage pools are split by largest remainder, so no centavo is lost.
- **Gamification**: `match.completed` and `tournament.completed` feed doc 11. An override reverses and
  re-grants through the usual reversal entries.

## 7. Public pages

The public bracket shows team names and nicknames only, never real names or contact details, and
respects the privacy opt-out by showing "Player N". Responses are cached for a short time.

## 8. Required tests

Every format for 2 to 64 entries: all slots fed once, no cycles, everyone can reach the final, nobody
meets a bye twice in Swiss. Also: 5, 6, 7 and 9 entries with double elimination; undo; both reports from one
person refused; two teams refused; two live matches refused; simultaneous last place; cancel twice
refunds once; and prize job run twice pays once.
