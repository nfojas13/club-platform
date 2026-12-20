# 0014 - Brackets as matches linked forward

- Status: Accepted (approved by the human on 2026-12-20)
- Date: 2026-12-20

## Context
Five formats must advance winners and losers automatically and be drawn before they are played.

## Decision
All matches of an elimination stage are created at generation. Each stores the next match and slot for
its winner and its loser. Generation is a pure function with a stored random seed. Swiss rounds are
generated one at a time.

## Alternatives
- **Calculate the next match from round and position**: compact, but losers brackets and byes need many special cases.
- **Store the bracket as one JSON document**: easy to draw, but unsafe with simultaneous results and hard to constrain.

## Consequences
- Advancing is the same simple step in every elimination format.
- Undo is limited to matches whose next match has not started.
