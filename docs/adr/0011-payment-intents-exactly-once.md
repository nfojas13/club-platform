# 0011 - Payment intents are credited once, in one transaction

- Status: Accepted (approved by the human on 2026-12-20)
- Date: 2026-12-20

## Context
Webhooks, polling and reconciliation may all report the same payment, late, twice or out of order. Some
providers offer no webhook signature. QR refunds may take days, need a customer claim, or not exist.

## Decision
- One `confirmPaid` function is the only way to `paid`. It locks, checks amount and currency, and inserts
  the payment and credit in the same transaction. `payments.payment_intent_id` is unique.
- Only a valid signature may credit directly. Static tokens and IP allowlists always need a status check.
- Final states stay final. Late money becomes a `payment_exceptions` record.
- Cancelling or expiring first checks with the provider.
- A refund posts to the ledger only when it succeeds. While pending, the amount is reserved. A fallback to deposit, cash or manual is a separate refund.
- Each provider account lists its allowed purposes; `tournament_entry` is off by default.

## Alternatives
- **Mark paid first, credit in a later job**: a crash leaves "paid" without credit.
- **Reopen an expired intent when money arrives**: breaks rule 14 and may sell something no longer available.
- **Post the refund when requested**: the books would be wrong if it fails or is never claimed.

## Consequences
- Staff need an exceptions screen and a pending refunds report.
- Entry fees by QR are unavailable until a provider permits them, which departs from the spec (Q10).
