# 0004 - Derived balance and invoicing by billing period

- Status: Accepted (approved by the human on 2026-12-20)
- Date: 2026-12-20

## Context
Balance = deposits - unpaid invoices - unbilled used time. The same play time must not count twice when
it is invoiced, and usage rows cannot be updated to say "billed".

## Decision
Usage charges belong to a billing period. Invoicing a period inserts the invoice and one
`billing_period_closures` row (primary key = period) in one transaction. Unbilled usage is the sum over
periods with no closure. `balance_minor` is a generated column that nothing can write to. Ticks never move deposit.

## Alternatives
- **Take money from the deposit each minute**: simple balance, but thousands of small ledger entries,
  no clean invoice, and credit needs separate handling.
- **An `invoice_id` on each usage row, filled in later**: breaks the append-only rule.

## Consequences
- Invoicing never changes the balance, which makes a strong automatic test.
- A period is invoiced whole; part of a period cannot be.
