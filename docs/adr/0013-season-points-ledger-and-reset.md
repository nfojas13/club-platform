# 0013 - Season points as a ledger per season

- Status: Accepted (approved by the human on 2026-12-20)
- Date: 2026-12-20

## Context
Seasons must reset exactly once, even if the server is off at the time, and keep an archive.

## Decision
Season points are append-only entries that belong to a season. A new season starts with none, so nothing
is erased. The season is chosen by when the event was confirmed. Closing a season is a list of steps
recorded in `season_run_steps`; finished steps are skipped, and the job repeats until no season is
overdue. Ranking uses PostgreSQL with an index; Redis only caches pages.

## Alternatives
- **A points column set to zero**: running it twice, or late, destroys data.
- **Redis sorted sets as the source**: fast, but volatile and awkward for the tie-break rule.
- **A scheduled task at midnight only**: misses the reset if the server is off.

## Consequences
- Late events always land in the correct season.
- Voids after a season has closed do not change its archive; staff are told.
