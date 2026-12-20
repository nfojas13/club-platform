# 10 - Cashless payments

Status: approved by the human on 2026-12-20. Deliverable 10 of PRODUCT_SPEC section 7. Covers rules 12 to 17. Everything except the
comparison section is provider-neutral. ADRs: [0010](../adr/0010-webhook-delivery-and-polling.md),
[0011](../adr/0011-payment-intents-exactly-once.md).

## Provider comparison and recommendation

Researched 2026-12-20 from the sources listed at the end. Provider terms change and
signed contracts can differ from public rates: confirm everything marked **Confirm**
in writing before going live. Fees exclude VAT (12% of the fee) unless noted.

### Recommendation (proposed, needs human approval)

**Build the first adapter for PayMongo, and keep the adapter interface neutral so a
second provider can be added.** This depends on PayMongo accepting the club as a merchant.

Why PayMongo:
1. **Small sales stay affordable.** Its QR Ph fee is a percentage with no published
   minimum. HitPay's minimum is ₱20, which is 40% of a ₱50 top-up.
2. **QR Ph refunds are documented through the API**, full and partial. Xendit and HitPay
   do not support QR Ph refunds; Maya handles them manually.
3. **Webhooks are signed** (HMAC-SHA256 over timestamp and raw body), which business
   rule 6 in CLAUDE.md needs. Xendit documents a static token. No signature was found in
   the Maya pages read, only an IP allowlist.
4. **QR expiry is configurable** (60 to 9000 seconds), which suits a POS.

What would change this: PayMongo declining the club; or Maya confirming API refunds for
QR Ph, since its starting rate is lower. A club that is a sole proprietorship cannot use
Xendit according to its current document page.

### Blocking business issue: tournaments and gaming categories

- PayMongo's **prohibited** list names "contests with a buy-in or cash prize" and "sale
  of in-game currency". Its **restricted** list (prior written approval) includes
  "internet gaming".
- HitPay prohibits services related to "lottery, gambling, or contests" and reviews the
  sale of gaming credits case by case.
- Maya prohibits gambling operations and restricts some advance-payment businesses.
- No provider page read mentions PC gaming clubs or internet cafes by name.

Proposed defaults until a provider approves otherwise in writing:
- **Tournament entry fees are not payable through a gateway, directly or indirectly.**
  The server rejects a cashless payment intent whose purpose is an entry fee. Whether
  deposit that was topped up cashlessly may pay an entry fee must be asked explicitly.
- Selling in-game currency or game top-ups is also excluded from gateway payments.
- Describe the business to providers accurately as PC rental by time plus a shop, and
  disclose tournaments. Do not omit them: a later finding could freeze the account.
- Whether paid-entry tournaments with cash prizes are lawful is a separate question for
  a Philippine lawyer. It is not answered here.

### Comparison

| | PayMongo | Maya Business | Xendit | HitPay |
|---|---|---|---|---|
| QR Ph fee | 1.34% | from 1.0% | **Confirm**: official page not readable, secondary sources conflict | 1% or ₱20, whichever is higher |
| GCash fee | 2.23% | 2% | **Confirm** | 2.3% online, 2% in person |
| Maya fee | 1.79% | 1.0% (Maya QR) | **Confirm** | through QR Ph |
| Local cards | 3.125% + ₱13.39 | 3.50% (+ ₱10 on some online rows) | **Confirm** | 3% + ₱15 online, 2.5% in person |
| Other fees | none found | none found | processing fee on each successful local payment and each refund; USD 50 monthly minimum except the first month | none found |
| Dynamic QR Ph shown in our POS | yes, base64 image | yes, QR payload | yes ("present to customer") | yes, raw payload |
| QR Ph expiry | 30 min default, configurable | docs conflict: 15 min to 1 hour | not configurable | not stated |
| QR Ph refund | API, full and partial, 30 days | manual through support, 3-5 business days | not supported | not supported |
| GCash refund | **Confirm** window | manual through support | API, 180 days | supported, window not found |
| Webhook verification | HMAC-SHA256, `Paymongo-Signature` | IP allowlist; no signature found | static `x-callback-token` | HMAC-SHA256, `Hitpay-Signature` |
| Webhook retries | up to 12, exponential backoff | up to 4 | up to 6, exponential backoff | not stated |
| Idempotency key on create | yes, kept 24 hours | yes, optional | not found | refunds only, rollout in progress |
| QR Ph settlement | 1 banking day to clear, then payout schedule (weekly by default for new accounts) | not stated | T+1 business day | T+1 calendar day |
| QR Ph in sandbox | yes through `test_url`; **the QR itself is live** | not testable in sandbox | not stated | not simulated |
| Sole proprietor accepted | yes | not found | **no** | yes |

### What fees mean for typical sales

QR Ph fee before VAT, using the published rates:

| Sale | PayMongo 1.34% | Maya 1.0% | HitPay 1% or ₱20 |
|---|---|---|---|
| ₱50 | ₱0.67 | ₱0.50 | ₱20.00 |
| ₱100 | ₱1.34 | ₱1.00 | ₱20.00 |
| ₱500 | ₱6.70 | ₱5.00 | ₱20.00 |
| ₱2,000 | ₱26.80 | ₱20.00 | ₱20.00 |

HitPay becomes cheaper than PayMongo only above about ₱1,493 per sale.

### PayMongo adapter requirements

1. **Verify before parsing.** Signed string is `t` + `.` + raw body. Use `li` for live
   events and `te` for test events. Compare in constant time and reject a mode mismatch.
   PayMongo recommends but does not define a timestamp tolerance, so ours must be a
   setting. Check whether retries are re-signed before choosing a strict value.
2. **Deduplicate on the event ID**, and separately make crediting unique per payment.
3. **Accept the event, store it, return 2xx, then process.** The response timeout is 10 s.
4. **Monitor webhook health.** Three events in a row that exhaust their retries disable
   the endpoint. Events while disabled are not queued or replayed, so the polling and
   reconciliation path is mandatory, not optional.
5. **Do not depend on an expiry event name.** The docs use both `qrph.expired` and
   `qr.expired`. Handle both, and confirm by querying the payment intent.
6. **QR refunds are asynchronous.** The QR Ph refund page describes a claim link that the
   customer must open within 3 days; the general refund page instead describes real-time
   refunds. The two pages also name different API hosts. Model the refund as pending
   until the provider reports success, and allow it to fail. Verify in the sandbox.
7. **Provider idempotency lasts 24 hours**, so our own records must prevent duplicates
   after that.
8. **Never scan a test-mode QR with a real wallet.** It processes a real transaction.
   Automated tests use `test_url` or recorded fixtures, and the UI shows a test banner.
9. **Late payment on an expired QR is not documented in the current pages.** Keep the
   provider-neutral late-payment handling and test it.

### Onboarding documents (PayMongo)

- **Sole proprietorship:** DTI business name certificate, owner's government ID, BIR
  Form 2303. A signer who is not the owner needs a notarized Special Power of Attorney.
- **Corporation:** SEC certificate, Articles and By-Laws, latest GIS, beneficial
  ownership declaration, representative's ID, BIR 2303, notarized Secretary's Certificate.
- **All accounts:** a business website before activation. Individual accounts activated
  from 2026-11-27 must upgrade to a registered type within 30 days or are disabled.

### Questions to send PayMongo before Phase 4

1. Do you accept a PC gaming club that sells computer time, prepaid time and deposits,
   food and drinks? Is written approval needed under "internet gaming"?
2. The club also runs tournaments, some with entry fees or prizes. If those fees are
   collected only in cash, may the club use PayMongo for everything else? May a balance
   topped up through PayMongo pay an entry fee?
3. Which QR Ph refund flow and API host is current?
4. What happens when a customer pays an expired QR Ph code?
5. If the platform is offered to other clubs, must each club hold its own account?

### Sources

PayMongo: [pricing](https://paymongo.com/pricing),
[QR Ph API](https://docs.paymongo.com/docs/payment-acceptance-qr-ph-api),
[refunds](https://docs.paymongo.com/docs/payment-acceptance-refunds),
[QR Ph refunds](https://docs.paymongo.com/docs/qrph-refunds),
[webhook setup](https://docs.paymongo.com/docs/developer-tools-webhook-setup-management),
[webhook events](https://docs.paymongo.com/docs/developer-tools-webhooks-events),
[retry logic](https://docs.paymongo.com/docs/developer-tools-retry-logic),
[testing](https://docs.paymongo.com/docs/payment-acceptance-testing),
[idempotency](https://docs.paymongo.com/reference/idempotent-requests),
[payouts](https://docs.paymongo.com/docs/money-movement-payouts),
[business requirements](https://docs.paymongo.com/docs/account-settings-doing-business-in-the-philippines),
[prohibited businesses](https://paymongo.com/prohibited-businesses),
[restricted businesses](https://paymongo.com/restricted-businesses)

Maya: [pricing](https://www.maya.ph/business/pricing),
[dynamic QR](https://developers.maya.ph/reference/createdynamicqr),
[QR guide](https://developers.maya.ph/docs/pay-with-maya-qr-1),
[business rules](https://developers.maya.ph/reference/business-rules-to-code-for-online-payments),
[voids and refunds](https://developers.maya.ph/reference/voids-and-refunds),
[webhooks](https://developers.maya.ph/docs/receive-real-time-payment-information-using-webhooks),
[terms](https://www.maya.ph/business/terms-conditions)

Xendit: [QR Ph](https://docs.xendit.co/docs/qrph.md),
[GCash](https://docs.xendit.co/docs/gcash.md),
[transaction fees](https://docs.xendit.co/docs/transaction-fees.md),
[webhooks](https://docs.xendit.co/docs/handling-webhooks.md),
[business documents](https://docs.xendit.co/docs/philippines-business-documents.md)

HitPay: [pricing](https://www.hitpayapp.com/pricing/ph),
[QR Ph](https://docs.hitpayapp.com/payment-methods/qrph),
[embedded QR](https://docs.hitpayapp.com/apis/guide/embedded-qr-code-payments/domestic-qr),
[events](https://docs.hitpayapp.com/apis/guide/events),
[refund API](https://docs.hitpayapp.com/apis/refund/refund),
[restrictions](https://docs.hitpayapp.com/onboarding/business-restrictions),
[requirements](https://docs.hitpayapp.com/onboarding/requirements-ph)

## 1. Principles

1. An intent becomes `paid` only after a verified webhook or our own status check with the provider.
2. The intent change, the payment row and the credit are **one database transaction**.
3. Provider calls never happen inside a database transaction.
4. Webhooks are only a fast path. Providers may disable an endpoint or never resend a missed event, so
   **polling and reconciliation are mandatory**, and the system is correct with no webhooks at all.
5. Money the provider took is never ignored, even if it arrives late or with the wrong amount.

## 2. Adapter interface

```ts
interface PaymentProviderAdapter {
  readonly capabilities: ProviderCapabilities;
  createIntent(i: CreateIntentInput): Promise<CreatedIntent>;   // QR payload or checkout URL
  getStatus(ref: ProviderRef): Promise<ProviderStatus>;         // status, amount, currency, fee
  findByOurReference(intentId: string): Promise<ProviderStatus | null>;
  cancelIntent(ref: ProviderRef): Promise<CancelOutcome>;       // cancelled | already_paid | unsupported
  refund(r: RefundInput): Promise<ProviderRefund>;
  getRefundStatus(ref: ProviderRefundRef): Promise<ProviderRefund>;
  verifyWebhook(raw: Uint8Array, headers: Headers, ctx: VerifyContext): VerificationResult;
  parseWebhook(raw: Uint8Array): ProviderNotice;                // which intent, not proof of payment
  listSettlements(range: DateRange): AsyncIterable<ProviderSettlement>;
}
```

| Capability | Effect on our behaviour |
|---|---|
| `methods` | What checkout offers |
| `webhookVerification`: `hmac_signature`, `static_token`, `ip_allowlist`, `none` | Only `hmac_signature` may credit directly. All others trigger a status check first |
| `refunds` per method: `none`, `full`, `partial`; `sync` or `async`; claim window | Which refund route is offered |
| `configurableExpiry`, minimum and maximum | If the provider's QR outlives ours, late payments are expected |
| `cancel` | Whether cancelling also stops payment at the provider |
| `idempotencyKeyTtl` | After it, retries must look up by reference before creating again |
| `lookupByOurReference` | Whether a lost create call can be recovered automatically |
| `settlementApi` | Automatic matching, or file import |
| `liveQrInTestMode` | Blocks rendering of test QR codes (section 12) |

Adapters translate only. They contain no database access and no crediting logic, and all pass one
shared contract test suite. A `fake` adapter serves tests and the simulator.

## 3. State machine

```mermaid
stateDiagram-v2
  [*] --> created
  created --> awaiting_payment : provider accepted
  created --> failed : provider rejected
  created --> cancelled : never reached provider
  awaiting_payment --> paid : verified confirmation
  awaiting_payment --> failed : provider reports final failure
  awaiting_payment --> expired : past expiry and final check says not paid
  awaiting_payment --> cancelled : cancelled and check says not paid
  paid --> partially_refunded : refund succeeded, part
  paid --> refunded : refund succeeded, full
  partially_refunded --> partially_refunded : further part
  partially_refunded --> refunded : remainder
  failed --> [*]
  expired --> [*]
  cancelled --> [*]
  refunded --> [*]
```

- These are exactly the spec's statuses. Waiting to cancel or expire is stored in `closing_reason`
  while the status stays `awaiting_payment`, because the provider might still report it paid.
- The transition table is a pure function in `packages/domain`. Anything not shown is refused.
- Each change appends a `payment_intent_transitions` row naming its trigger and evidence.
- `failed`, `expired` and `cancelled` never become `paid`. See section 7 for money that arrives late.

## 4. Creating an intent

1. **Transaction A**: check the idempotency key, permission, open shift or system register, that the
   amount is at most what is outstanding and not covered by another open intent, and that the purpose is in the provider
   account's `allowed_purposes`. Insert the intent as `created`. Commit. The amount is set by the server.
2. Record `submitted_at`, then call `createIntent` with our intent ID as reference and idempotency key.
3. **Transaction B**: save the provider reference, QR payload and expiry; move to `awaiting_payment`.

A repeated request with the same idempotency key returns the existing intent in its current state, whichever
step it has reached; it never starts a second one.

If the server dies between 2 and 3, a recovery job looks the intent up with `findByOurReference`. It
repeats the create call only while the provider's idempotency key is still valid (possibly only 24
hours). Otherwise the intent is held for staff; we never risk a second QR for the same intent.

A surcharge, if the club passes fees on, is calculated by the server, shown before payment, and stored
in `surcharge_minor`.

## 5. Webhook ingestion

1. The relay forwards the **raw bytes** and headers unchanged (rule 17). With a public domain or
   tunnel the same code receives them directly.
2. Verify on the raw body, before any JSON parsing, with constant-time comparison.
3. Store in `provider_events`, then return 2xx at once. Processing happens afterwards in the worker. A
   duplicate event is also answered 2xx. The club is the judge: the relay acknowledges the provider
   once it has stored the event durably, and keeps it until the club confirms receipt.
4. Process according to the result:

| `verification` | Action |
|---|---|
| `signature_valid` | May confirm payment, if section 6 checks pass |
| `signature_valid`, but an old timestamp (relay delay or replay) | Status check first |
| `token_valid` or `unauthenticated` (static token, IP allowlist only) | Treated as a hint: **status check with the provider before crediting** |
| `invalid` | Stored, alerted, never acted on; answered 401 |

An IP allowlist checked at the relay is useful filtering but is never proof of payment. The endpoint is
rate limited and limits body size. Raw payloads can hold personal data, so access is restricted and a
retention period applies (Q21 in 08).

A daily check compares paid intents with received webhooks. If payments are arriving only through
polling, staff are alerted that the webhook endpoint may be disabled.

## 6. Confirming exactly once

Webhook processing and polling both call the same function:

```
confirmPaid(intentId, evidence):                     one transaction
  read intent (no lock) to learn register and customer
  lock register, customer_accounts, invoice, payment_intents row      -- global lock order
  if already paid or refunded:  record duplicate evidence, return
  if amount or currency differ: create payment_exceptions (amount_mismatch), return
  if failed, expired or cancelled: create payment_exceptions (late_payment), return
  if invoice no longer needs this amount: transition to paid,
        create payment_exceptions (duplicate_payment), return
  transition -> paid, with provider fee
  INSERT payments (payment_intent_id UNIQUE, verification = provider_confirmed)
  credit the purpose (table below)
  INSERT outbox events
```

| Purpose | Credited in the same transaction |
|---|---|
| `invoice`, `time_product` | Invoice state updated; on full payment, time entitlements and stock |
| `deposit_topup` | `deposit_entries` row, type `topup`, funding `cashless` |
| `reservation` | Prepayment invoice paid; reservation `confirmed` |
| `tournament_entry` | Fee invoice paid; entry advanced. Only if the provider allows it (section 10) |

| Race | Why it is safe |
|---|---|
| Webhook and poll together | The second waits for the row lock, sees `paid` and stops |
| Same webhook ten times | One `provider_events` row, and the same check again |
| Crash before commit | Nothing happened; the event is still unprocessed and polling continues |
| Crash after commit | Outbox delivers notifications later |
| A bug bypasses the check | `payments.payment_intent_id UNIQUE` makes the database refuse |
| Out-of-order webhooks | "Failed" after "paid" is not an allowed transition; it is logged only |

If the shift that created the intent has closed, the payment is posted to the register's current open
shift, or to the branch's system register. It is never added to a closed shift.

## 7. Expiry, cancellation and late payment

- The customer sees **our** expiry, set shorter than the provider's where the provider allows it.
- At expiry or cancellation: set `closing_reason`, stop showing the QR, ask the provider to cancel if
  it can, then check the status. Not paid: `expired` or `cancelled`. Paid: `paid`, because the money
  arrived while the intent was still open. Provider unreachable: stay open and retry.
- Regenerating a QR makes a new intent and closes the old one.
- **Payment after the final state** does not revive the intent (rule 14). It creates a
  `payment_exceptions` row and an alert. It is then refunded through the provider if supported,
  otherwise staff credit the deposit or refund cash. Closed intents are still checked for a while
  (default 48 hours) and by nightly reconciliation, so late money is found without a webhook.

A payment exception is real money we hold without having sold anything for it. Until it is resolved it
appears in its own report line, outside sales and shift totals. Resolving it as "credit to deposit"
inserts a `payments` row (purpose `deposit_topup`, same `payment_intent_id`) and its `deposit_entries`
row, so the unique key still prevents crediting it twice. Resolving it as a refund uses section 9.

## 8. Polling

Every `awaiting_payment` intent is checked by the worker, not by clients: about every 5 s in the first
2 minutes, then every 15 s to expiry, then the final check, then occasional checks for late payment.
Intervals respect provider rate limits, back off with jitter on errors, and survive restarts through
`next_poll_at`. A "check now" button requests a status check; it cannot declare payment.

## 9. Refunds and voids

A refund is a request first and a ledger entry only when the money has really moved.

```mermaid
stateDiagram-v2
  [*] --> requested
  requested --> submitted : provider accepted call
  requested --> failed : provider refused
  submitted --> succeeded : confirmed
  submitted --> awaiting_customer : customer must claim
  submitted --> failed : provider reports failure
  awaiting_customer --> succeeded : claimed
  awaiting_customer --> expired : claim window passed
  awaiting_customer --> failed : provider reports failure
  succeeded --> [*]
  failed --> [*]
  expired --> [*]
```

**When entries post**

| Moment | Posted |
|---|---|
| Invoice voided | `invoice_voids`, stock return, points and XP reversals, entitlement revocation: at once. The sale is cancelled whatever happens to the refund |
| Provider refund requested or pending | Nothing in the ledger. The amount is **reserved** and appears in reports as "refunds pending" |
| Provider confirms success | `payment_refunds` (destination `original`), intent to `partially_refunded` or `refunded` |
| Provider refund failed or expired | Nothing. The reservation is released and staff are alerted |
| Fallback chosen | A new refund with its own `payment_refunds` row: to deposit (posts at once with a `deposit_entries` credit), cash (needs an open shift), or manual transfer (reference number and permission) |

- Paid amount >= succeeded refunds + reserved refunds, checked under the payment's lock, so it is
  impossible to refund more than was received.
- A fallback is allowed only after a status check confirms the first refund is final. An unclear or
  timed-out refund stays `submitted`; paying again then could refund twice.
- If the provider has no refund API for the method, only the fallback routes are offered. Refund to
  deposit is not available for guest accounts (rule 7).
- Split payments refund each payment by its own method.
- A refund of a deposit top-up first removes the money from the deposit, and is refused if already spent.

## 10. Tournament fees and restricted purposes

Research reported by the Lead: some gateways prohibit contests with a buy-in or cash prize, and some
prohibit contest-related services. Breaking such terms could close the club's whole merchant account,
which would stop all cashless sales.

**This conflicts with the spec**, which asks for entry fees by QR Ph / GCash / Maya (section 2 "Entry
fee", rule 27, section 4.3). The feature is designed but switched off, not removed:

- `payment_provider_accounts.allowed_purposes` excludes `tournament_entry` by default. The server
  refuses such intents with `purpose_not_allowed`, whatever the UI shows.
- Turning it on needs `payment_providers.manage`, a confirmation that the provider agreed in writing,
  and an audit record.
- While it is off, fees can be paid in cash, points or deposit.
- **Deposit money may itself have come from a cashless top-up.** Whether that may pay an entry fee is
  an open question (Q10 in 08). `deposit_allocations` records which top-up funded each spend, so either
  answer is enforceable. The setting `tournament_fee_deposit_funding` has two values:
  `cash_only` (proposed default until answered) and `any`. With `cash_only`, the fee draws
  on unspent credits funded by cash and is refused if they are insufficient.
- The fee invoice uses line kind `fee` linked to the tournament, so it cannot be hidden in a general
  sale: a cashless intent for an invoice containing a tournament fee is treated as `tournament_entry`.

## 11. Reconciliation and manual e-wallet mode

**Nightly reconciliation** re-reads provider transactions and settlements for recent days:

| Finding | Action |
|---|---|
| Paid at provider, open with us | `confirmPaid`, with the reconciliation record as evidence |
| Paid at provider, closed or unknown with us | Payment exception |
| Paid with us, missing at provider | Alert; nothing is changed automatically |
| Amount or fee differs | Alert |
| Settlement does not match its items | Shown in the reconciliation report |

Fees come from the provider's confirmation or the settlement, whichever is final; a later correction is
a new record (rule 16). After restoring a backup, reconciliation must run before cashless reopens.

**Manual e-wallet** (clubs without a gateway) creates no intent. It is an ordinary `payments` row:
method `manual_ewallet`, required reference number, `verification = 'unverified'` permanently. It needs
the organization setting to be on and `payments.manual_ewallet`. Reports show it apart from both cash
and confirmed cashless. A repeated reference number gives a warning.

## 12. Testing safety

A provider's test-mode QR may be live and move real money. Therefore:

- The simulator and automated tests use only the `fake` adapter or recorded fixtures. Its payload is
  deliberately not a valid payment QR.
- If `liveQrInTestMode` is set, sandbox accounts never show the QR; the UI shows a "test payment"
  placeholder. Sandbox payments are completed through the provider's own test tools.
- Screenshots and recorded fixtures must not contain a scannable provider QR; CI checks fixtures for it.
- Sandbox accounts cannot be enabled on a production deployment, nor live ones in development or CI.

Required cases: duplicate, forged, stale and out-of-order webhooks; webhook and poll at once; expiry
racing with payment; late payment; wrong amount; crash at each step of section 4; asynchronous refund
claimed, expired and failed; refund over the limit; no webhooks at all; and disallowed purpose.
