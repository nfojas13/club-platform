# 0005 - Charge each minute at its start and round the running total

- Status: Accepted (approved by the human on 2026-12-20)
- Date: 2026-12-20

## Context
Hourly rates rarely divide evenly by 60. Guests without credit must not play unpaid time.

## Decision
Each session has its own minute boundaries. A minute is charged at its start, as one row unique on
(session, minute start). The running total is kept as an exact integer in 1/600000 centavo and rounded
half up; the charge is the increase of that rounded total. Start fee, minimum charge and tariff rounding
are part of the same formula. The forecast uses the same function as the live tick.

## Alternatives
- **Round each minute**: 5000 per hour would bill 4980.
- **Charge after the minute**: every guest without credit could end one minute in debt.
- **One growing usage row per session**: fewer rows, but it needs updates and hides history.
- **One global tick for everyone**: partial minutes at login become unfair or need special handling.

## Consequences
- Up to 288,000 rows per day at 200 always-busy PCs; monthly partitions handle it.
- A started minute is charged in full.
