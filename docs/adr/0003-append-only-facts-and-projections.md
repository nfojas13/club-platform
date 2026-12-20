# 0003 - Append-only facts with separate status projections

- Status: Accepted (approved by the human on 2026-12-20)
- Date: 2026-12-20

## Context
Rule 10 forbids editing financial records, yet invoices move from unpaid to paid to voided.

## Decision
Posted records are facts that are only inserted. Anything that changes is kept in a separate projection
(`invoice_states`, `customer_accounts`) or workflow table (`payment_intents`, `refund_requests`).
Projections change only in the transaction that inserts the fact. Corrections are new facts.
Two layers enforce it: the app's database role may only select and insert, and a trigger refuses the rest.

## Alternatives
- **A status column on the invoice with an audit log**: simpler, but every later change edits a posted
  financial row, and one wrong statement destroys history.
- **Full event sourcing**: complete history, but reports and constraints become much harder for the team.
- **Calculating totals on every read**: no projection to drift, but too slow for the live map and tick.

## Consequences
- Totals can be rebuilt and are checked nightly against facts.
- Slightly more tables and joins.
- Personal data must stay out of fact rows so it can be anonymized.
