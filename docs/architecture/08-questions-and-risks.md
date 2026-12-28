# 08 - Questions, ambiguities and risks

Status: approved by the human on 2026-12-20. Deliverable 8 of PRODUCT_SPEC section 7. Every question has a **default** that the
design uses. A default is a proposal, not a decision already made.

## 1. Questions that block Phase 1

**Answered on 2026-12-20: the human approved the proposed default for Q1 to Q5.** For Q1, the exact
install list still needs a yes before anything is installed (P1-01).

| # | Question | Proposed default | Blocks |
|---|---|---|---|
| **Q1** | May we install Node, pnpm, a container runtime and (if GitHub) `gh` on this machine? Is Docker Desktop acceptable? Check its licence terms first | Yes; versions checked in P1-01 | P1-01, so everything |
| **Q2** | Move from .NET 8 to .NET 10? .NET 8 support ended on 10 November 2026 ([Microsoft](https://devblogs.microsoft.com/dotnet/dotnet-8-9-end-of-support/), checked 2026-12-20). Needs an SDK install and CLAUDE.md edit | Yes | P1-01, P1-30 |
| **Q3** | Is this for one business, or will it be sold to many clubs? Does each branch have its own server? | One organization per deployment, one server for all its branches. Other clubs would get their own deployment and database | Schema (P1-08) |
| **Q4** | Approve two new packages, `api-client` and `windows-shared`, and Phase 1 creating only its own tables? | Yes to both | P1-02, P1-08 |
| **Q5** | Where is the code hosted, and does it have CI with Windows machines? | Private GitHub repository with GitHub Actions | P1-06 |

## 2. Questions that block later phases

| # | Question | Proposed default | Needed by |
|---|---|---|---|
| Q6 | How will phones and browsers trust the server on the LAN? | **Answered 2026-12-28:** own domain name pointing to the LAN address, with a public certificate. Open: the domain (the human buys it), DNS provider for the DNS challenge, Caddy module download | Phase 2 (P2-28) |
| Q7 | Which machine and operating system runs the server in a real club? | **Answered 2026-12-28:** a small Linux box | Phase 2 |
| Q8 | Product name and app identifiers? These are hard to change after store release | Placeholder names | Phase 5 |
| **Q9** | **Will the system issue official tax invoices or receipts in the Philippines?** This may need registration or accreditation, special numbering and reports, VAT handling, and senior / PWD discounts. I have not checked the rules; ask an accountant | Print "not an official receipt"; keep invoice numbers gapless and tax per line so compliance can be added | Phase 3 invoice schema |
| **Q10** | **May deposit that was topped up cashlessly pay a tournament entry fee?** Some gateways prohibit contests with a buy-in or cash prize. See section 3, item 1 | No: only cash-funded deposit, points or cash, until a provider agrees in writing | Phase 4 ledger, Phase 9 |
| Q11 | Rule 9 wants every money operation in an open shift. What about automatic ones: auto-invoices, self-service QR at night, late webhooks? | Each branch has a "system register" whose shift opens and closes automatically each day. Cash always needs a staffed shift | Phase 3 |
| Q12 | Rule 5 shows "∞" whenever credit is enabled, even with a limit. Is this wanted? | Show ∞ to the guest; show staff the real cut-off and still send warnings | Phase 3 |
| Q13 | When do start fee and minimum charge apply if a time product covers the first minutes? Does the start fee count towards the minimum? | At the first minute paid with money, once per billing period; yes, it counts | Phase 3 |
| Q14 | Who pays for up to 3 minutes when a PC loses connection? | Charged if the PC comes back; free if it does not | Phase 3 |
| Q15 | Can a time product be used before it is fully paid? Is a night pass a number of minutes, or unlimited within its hours? | Only after full payment. Fixed minutes, usable only within the hours; unused minutes are lost at expiry | Phase 3 |
| Q16 | What happens when voiding a partly used time product or an already spent top-up? Are partial refunds allowed without a void (rule 7 allows only whole voids; rule 15 mentions partial refunds)? | Refused if used or spent. Partial refunds allowed with `payments.refund`, without voiding | Phase 4 |
| Q17 | XP for deposit or credit play: when played or when paid? Rule 18 says paid; rule 23 says near real time | Granted when paid; shown as "pending" before | Phase 8 |
| Q18 | Is a season's end date its last day, or the day it ends at 00:00? | As written: it ends at 00:00 on that date, so the day before is the last full day | Phase 8 |
| Q19 | The spec mentions guests using "the mobile app" for QR login, score reports and top-ups, but the only mobile app is for staff. Is a member app planned? | No member app. PC client, plus a small member web page for QR login and scores | Phase 6 |
| Q20 | Who runs and pays for the webhook relay? | We host one small relay; a club with a public domain can connect directly; polling alone also works | Phase 4 |
| Q21 | How long are payment payloads, screenshots, logs and personal data kept? Is there a Data Privacy Act contact person? | Payloads 2 years, screenshots 90 days, anonymize on request while keeping money records. Needs legal review | Phase 3 |
| Q22 | Rule 25 says a level cannot drop, but voids reverse XP (rule 18) and option (b) resets levels (rule 19). Which wins? Are rewards taken back? | Levels can drop, and eligibility is checked again at check-in. Rewards are not taken back automatically | Phase 8 |
| Q23 | Guests lose unused deposit at closing. Is that acceptable legally, and should staff be able to refund it first? | Show a warning with the amount; staff with permission may refund before closing | Phase 3 |
| Q24 | Does an unverified manual e-wallet payment count for XP and tournament fees? | XP yes (the invoice is paid); tournament fees no | Phase 4, 8 |
| Q25 | Two-factor login for owners, especially for access from the internet? | Yes, authenticator app, before remote access goes live | Phase 5 |
| Q26 | How much data may be lost if the server disk fails? | At most 5 minutes: continuous database log copies to a second disk or cloud | Before pilot |
| Q27 | Which Windows editions do the club PCs use, and which games with anti-cheat? | **Partly answered 2026-12-28:** Windows 11 or later. Edition and games still open (they matter for Phase 6 lockdown) | Phase 2, 6 |
| Q28 | Rule 27 says the gateway confirms entry fees, but fees may also be cash, deposit or points. | Those count as confirmed when posted in our ledger | Phase 9 |
| Q29 | Are there age or curfew limits for minors in the cities served? | Configurable by age and hours; off until rules are confirmed | Phase 3 |
| **Q30** | **Which day does a rate or time product window that crosses midnight belong to?** For example, does "Friday 22:00 to 06:00" cover Saturday at 02:00? | The day it starts, so yes | Phase 3 |
| Q31 | May discount and tax be rounded on each invoice line for official receipts, or only on the total? Ask the accountant together with Q9 | Per line, as in 03 section 2 | Phase 3 invoice schema |
| Q32 | Redis or Valkey on club servers? Redis 8 and Valkey have different licences; check both before shipping to clubs | Redis for development; decide before the pilot | Before pilot |
| Q33 | Do the club PCs boot from a shared or restored image? | **Answered 2026-12-28:** yes, diskless, the spare test PC too; it must work with any diskless software (ADR 0023) | Phase 2 |
| Q34 | May a guest start a session by pressing a button at the PC, or only staff from the map? | Both, when guest sign-in is on. From Phase 3 a guest also needs money before play starts | Phase 2 (P2-11) |
| Q35 | Minimum password length for members (operators need 10)? | 8, and common passwords refused | Phase 2 (P2-09) |
| Q36 | After an outage, how long may a PC still resume the old session without a new sign-in? | 15 minutes | Phase 2 (P2-12) |
| Q37 | May Caddy also download a rate-limit module when it is rebuilt for the certificate? | Yes | Phase 2 (P2-28); needed before real use in any case |
| Q38 | Do customers use a standard (not administrator) Windows account on the PCs? Some games and launchers are often run as administrator in clubs | Standard account; the lock and our files depend on it | Phase 2 (P2-22); decisive for Phase 6 |
| Q39 | Is TPM 2.0 switched on in the BIOS of all club PCs? | **Closed 2026-12-28:** not needed; PCs are identified by MAC address (ADR 0023) | none |
| Q40 | May signing out restart the PC, so that the previous user's files and launcher logins are wiped? | Not in Phase 2; offer it as a setting with Phase 6 | Before pilot |
| Q41 | If the TPM spike fails, is a spoofable identity acceptable for the pilot? | **Closed 2026-12-28:** the human chose the MAC address; there is no spike. See Q42 | none |
| Q42 | Before money is involved, should the server check something besides the MAC address, for example that each seat's PC keeps its fixed network (IP) address? It raises the effort to pose as a PC but does not prevent it | Decide when planning Phase 3; nothing extra in Phase 2 | Phase 3 |
| Q43 | Should there be a switch that stops new PCs being added automatically, once the club is set up? | Not in Phase 2 | Before pilot |
| Q44 | Should a branch have a highest number of PCs, or staff be told when one is added? It limits filling the map with false PCs | Not in Phase 2 | Before pilot |

## 3. Conflicts and compliance points to know about

1. **Tournament fees against gateway terms.** The spec requires entry fees by QR Ph, GCash and Maya. The
   Lead's research found that PayMongo prohibits "contests with a buy-in or cash prize" and that HitPay
   prohibits contest-related services. The design keeps the feature but the server refuses such
   payments unless it is enabled for that provider (10 section 10). Until then this part of the spec is
   **not met**, and that is a business decision for the human. The same list includes "sale of in-game
   currency", so shop products of that kind also need checking before sale by cashless payment.
2. **Entry fees plus cash prizes** may fall under gambling rules. Needs legal advice.
3. **Stored deposits** may fall under e-money or consumer rules. Needs legal advice.
4. Offline rule: the spec says mobile never queues money operations, while the Companion queues jobs.
   No conflict: the Companion queues printing only, never payments.
5. "License / subscription screen" (4.1) has no further description. Treated as out of scope until Q3 is answered.

## 4. Risks

| # | Risk | Effect | Reduction |
|---|---|---|---|
| R1 | Double charge or double credit | Lost money and trust | One transaction, locks, unique keys; property tests; security audit |
| R2 | Gateway closes the merchant account over a prohibited purpose | All cashless stops | `allowed_purposes` off by default; traceable funding; ask the provider in writing |
| R3 | Webhook endpoint disabled automatically; missed events not resent | Payments seem stuck | Polling and nightly reconciliation always on; alert when webhooks go quiet |
| R4 | Provider offers no signature, only a static token or IP list | Forged "paid" message | Status check with the provider before any credit |
| R5 | QR refunds are asynchronous, can expire, or have no API | Customer not refunded, or refunded twice | Refund state machine; ledger posts on success only; fallback only after a final state |
| R6 | Payment arrives after expiry (QR expiry not configurable everywhere) | Money without goods | Exception queue; refund or deposit; late checks |
| R7 | Provider idempotency keys last only about 24 hours | Second charge on a late retry | Look up by our reference before creating again |
| R8 | A test-mode QR can move real money | Real loss during testing | Simulator and tests never use a scannable provider QR; placeholder in the UI |
| R9 | Server is a single machine | Club stops if it fails | Tested backups, quick restore guide, spare machine advice |
| R10 | Restoring a backup loses recent payments | Paid customers without credit | Frequent backups; reconcile before cashless reopens |
| R11 | Kiosk lockdown conflicts with anti-cheat, or is bypassed | Games fail; free play | Early test on real PCs; billing never depends on the lock |
| R12 | LAN certificates rejected by phones and browsers | Mobile app and PWA unusable | Decide Q6 early; prototype in Phase 2 |
| R13 | Branch internet failure | PCs lock at remote branches | State it clearly; own server for weak links |
| R14 | Tax rules found late | Invoice redesign | Answer Q9 before Phase 3 |
| R15 | Launcher account sharing may breach game publishers' terms | Banned accounts | Check each publisher; prefer their club programmes |
| R16 | Scope is very large | Long time before first use | Pilot after Phase 4 with a small club |
| R17 | Relay or tunnel outage | Slower confirmation | Polling |
| R18 | Elevated Windows service attacked from the guest session | Full control of PC | Allow-listed pipe commands; audit; signed updates |

## 5. Facts from memory that need checking

- Support dates and current versions of Node, PostgreSQL, NestJS, React, Expo, Drizzle, `pg-boss`
- Docker Desktop licence terms and running it without a logged-in user
- Windows editions that include Shell Launcher and Keyboard Filter
- Prisma's support for row locks and partial indexes
- Everything about Philippine tax, privacy, e-money, gambling and minors rules
