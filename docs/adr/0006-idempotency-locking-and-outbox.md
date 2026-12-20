# 0006 - Idempotency keys, one lock order and a transactional outbox

- Status: Accepted (approved by the human on 2026-12-20)
- Date: 2026-12-20

## Context
Double taps, retries, two operators and webhook/poll races must never act twice. Other modules must
reliably hear about changes.

## Decision
- Money requests need an `Idempotency-Key`. The key and response are saved in the operation's own transaction.
- All money transactions lock rows in one order: idempotency key, register, customer accounts by ID,
  session, entitlement, invoice, payment intent, stock.
- Unique constraints back up every "only once" rule.
- Events are written to `outbox_events` in the same transaction and delivered at least once.

## Alternatives
- **Serializable isolation everywhere**: correct, but frequent retries on busy accounts. Locks are easier to reason about.
- **Publishing straight to Redis**: an event can be lost after commit, or sent for a change that rolled back.
- **Keys in Redis**: lost on restart, exactly when retries happen.

## Consequences
- Every consumer must cope with duplicates.
- Code review must check the lock order.
