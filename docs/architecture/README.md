# Architecture for review

Status: **approved by the human on 2026-12-20 (P0-02)**. Phase 1 (foundation) is built; its documents were
checked against the code on 2026-12-28 (P1-35). The designs for later phases are not built. These documents
describe the whole product: what runs today is in the [root README](../../README.md), and what is missing in
[KNOWN-PROBLEMS](../KNOWN-PROBLEMS.md).

Decisions taken while building Phase 1 are ADRs [0016](../adr/0016-contract-generators.md) to
[0022](../adr/0022-production-stack.md): contract generators, identity and permissions (0017, 0020), the
foundation schema (0018), the WebSocket gateway (0019), web idle sign-out (0021) and the production stack (0022).

Later phase plans: [13-phase-2-tasks.md](13-phase-2-tasks.md) (approved 2026-12-28; ADRs
[0023](../adr/0023-device-identity-and-enrollment.md) to [0026](../adr/0026-phase-2-lock-screen-and-ways-out.md); the
Phase 2 contract is [ADR 0027](../adr/0027-phase-2-contract.md)).

**If you have ten minutes:** read the summary below, then sections 1 to 3 of
[08-questions-and-risks.md](08-questions-and-risks.md).

## The 12 deliverables

| # | Deliverable (spec section 7) | File |
|---|---|---|
| 1 | Tech stack | [01-tech-stack.md](01-tech-stack.md) |
| 2 | Architecture diagram | [02-system-architecture.md](02-system-architecture.md) |
| 3 | Database schema | [03-database-schema.md](03-database-schema.md) |
| 4 | Billing engine | [04-billing-engine.md](04-billing-engine.md) |
| 5 | Monorepo structure | [05-monorepo-structure.md](05-monorepo-structure.md) |
| 6 | API surface | [06-api-surface.md](06-api-surface.md) |
| 7 | Phase 1 tasks | [07-phase-1-tasks.md](07-phase-1-tasks.md), also in [PLAN.md](../PLAN.md) |
| 8 | Questions and risks | [08-questions-and-risks.md](08-questions-and-risks.md) |
| 9 | Web and mobile code sharing | [09-web-mobile-code-sharing.md](09-web-mobile-code-sharing.md) |
| 10 | Payments (provider comparison added separately by the Lead) | [10-payments.md](10-payments.md) |
| 11 | Gamification | [11-gamification.md](11-gamification.md) |
| 12 | Tournaments | [12-tournaments.md](12-tournaments.md) |

## Key decisions

| Decision | Why | ADR |
|---|---|---|
| One TypeScript / NestJS server, split into modules | One transaction can cover money, sessions and events | [0001](../adr/0001-modular-monolith-nestjs.md) |
| PostgreSQL holds everything that matters; Redis can be lost | One backup, safe restarts | [0002](../adr/0002-postgres-system-of-record.md) |
| Posted records are never edited; status is stored separately | Meets the append-only rule and still allows "unpaid to paid" | [0003](../adr/0003-append-only-facts-and-projections.md) |
| Balance is calculated; invoicing closes a billing period | Play time cannot count twice | [0004](../adr/0004-derived-balance-and-unbilled-usage.md) |
| Minutes charged at their start; the running total is rounded | No unpaid minutes, no rounding drift | [0005](../adr/0005-per-minute-charging-and-rounding.md) |
| Idempotency keys, one lock order, outbox | Nothing happens twice or is lost | [0006](../adr/0006-idempotency-locking-and-outbox.md) |
| Revocable sessions, permissions per branch | Access can be removed at once | [0007](../adr/0007-operator-auth-and-rbac.md) |
| WPF UI with a separate elevated service; move to .NET 10 | A UI flaw does not give control of the PC | [0008](../adr/0008-windows-client-service-ui-split.md) |
| Expo mobile app; share logic, not screens | One set of rules and texts | [0009](../adr/0009-mobile-expo-and-shared-packages.md) |
| Webhook relay, with polling always on | Works behind NAT and when webhooks fail | [0010](../adr/0010-webhook-delivery-and-polling.md) |
| One function confirms payments, once | No double credit | [0011](../adr/0011-payment-intents-exactly-once.md) |
| Contracts written first, types generated | TypeScript and C# stay in step | [0012](../adr/0012-contracts-first-rest-and-websocket.md) |
| A new season starts empty; nothing is zeroed | Reset is safe to repeat or run late | [0013](../adr/0013-season-points-ledger-and-reset.md) |
| Matches point to the next match | Same advancing logic for elimination formats | [0014](../adr/0014-bracket-links-on-matches.md) |
| One business per deployment | Keeps working without internet | [0015](../adr/0015-single-organization-deployment.md) |

**One part of the spec is not met by default:** cashless tournament entry fees. Some gateways prohibit
contests with a buy-in or cash prize, so the server refuses them until a provider agrees (Q10).

## Where each business rule is handled

| Rule | Subject | Design | Enforced mainly by |
|---|---|---|---|
| 1 | Server charges every minute | 04 §1, §5 | Worker, database clock |
| 2 | Time products before deposit | 04 §4 | `decideMinute` |
| 3 | Time product eligibility, priority | 04 §4; 03 §5 | `decideMinute`, `time_entitlements` |
| 4 | Credit, warnings, cut-off | 04 §4, §6 | `decideMinute`, warnings |
| 5 | Remaining time forecast, ∞ | 04 §8 | Same function as the tick; Q12 |
| 6 | Closing a balance | 04 §2, §6 | `billing_period_closures` |
| 7 | Voids | 03 §6; 10 §9 | `invoice_voids`, `invoices.void`; Q16 |
| 8 | Loyalty points when fully paid | 03 §8; 11 §1, §3 | `invoice.paid` event, `loyalty_entries` |
| 9 | Open shift | 03 §6; 10 §6 | `shift_id` required, register lock; Q11 |
| 10 | Append-only and audit | 03 §1; ADR 0003 | Grants, triggers, `audit_log`; P1-08, P1-11 |
| 11 | Edge cases | 04 §7, §9; 02 §6; ADR 0006 | Idempotency, locks, pending sessions; P1-12 |
| 12 | Only the provider confirms | 10 §1, §5, §6, §11 | `confirmPaid`; no "mark paid" endpoint |
| 13 | Credit exactly once | 10 §6 | One transaction, unique `payment_intent_id` |
| 14 | Expiry is final | 10 §3, §7 | State machine, `payment_exceptions` |
| 15 | Refunds through the provider | 10 §9 | `refund_requests`, fallback |
| 16 | Provider fees | 10 §11; 03 §7 | `provider_fee_minor`, `settlement_items` |
| 17 | Webhooks behind NAT, polling | 02 §2; 10 §5, §8 | Relay, polling; ADR 0010 |
| 18 | XP from confirmed events, reversals | 11 §3 | `source_key`, `reverses_entry_id`; Q17 |
| 19 | Lifetime level options | 11 §5 | `season_level_reset` entries |
| 20 | Season reset and catch-up | 11 §5 | `season_run_steps`; Q18 |
| 21 | Ladder ties | 11 §6 | `reached_at` |
| 22 | Anti-abuse, adjustments | 11 §3 | Caps, idle reports only reduce, `xp.adjust` |
| 23 | Challenge rewards once | 11 §4 | Unique completion and grant keys |
| 24 | Leaderboard privacy | 11 §6; 12 §7 | `leaderboard_opt_out` |
| 25 | Eligibility on the server | 12 §2 | Pure function at three moments; Q22 |
| 26 | One team, one active match | 12 §5; 03 §10 | Partial unique index, player locks |
| 27 | Entry counts when paid and accepted | 12 §1, §6; 10 §10 | `invoice.paid`, entry states; Q10, Q28 |
| 28 | Check-in, then bracket | 12 §1, §4 | Generation after check-in |
| 29 | Seeding | 12 §4 | Pure generator |
| 30 | Results and disputes | 12 §5 | Match state machine, `match_events` |
| 31 | No-shows | 12 §5 | Forfeit after grace |
| 32 | Cancellation refunds, prizes | 12 §6; 10 §9 | Refund path, `reward_grants` |

## Limits of this review

- Version numbers, support dates and legal points marked [verify] are from memory.
- All 17 Mermaid diagrams render without errors in Mermaid 11 (checked 2026-12-20). Their layout has not
  been reviewed by eye.
- The billing and XP example numbers were checked by calculation, not by running the engine, which does
  not exist yet.
