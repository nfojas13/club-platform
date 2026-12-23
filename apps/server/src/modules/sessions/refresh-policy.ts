/**
 * What to do with a refresh token that is retired (it was replaced by a rotation). Pure, so the
 * rule that the security review reads is one small function with its own tests.
 *
 * Grace rule (ADR 0017 left it to a human decision; defaults: web 5 s, mobile 10 s, at most 30 s, and 0
 * switches it off):
 *   A retired token is accepted again, ONCE, when all of these hold:
 *     1. it is the most recently retired token of its family (the immediate predecessor);
 *     2. it was retired no more than `graceSeconds` ago;
 *     3. the family is live (not revoked, not expired), the operator is active, and the route's app
 *        matches the family's app.
 *   The rotation runs in a new transaction (see SessionService.refresh). "Accepted" means a new rotation: the current token (which the client probably never received)
 *   is retired and a new pair is returned. The hash-only store cannot return the same pair twice.
 *   Because every grace rotation retires one more token, the token that was just accepted is no
 *   longer the most recent, so it cannot be accepted a second time.
 *   Anything else that is retired is reuse and revokes the family.
 */
export interface RetiredTokenFacts {
  readonly revoked: boolean;
  readonly live: boolean;
  readonly operatorActive: boolean;
  readonly appMatches: boolean;
  readonly isLatest: boolean;
  readonly withinGrace: boolean;
}

export type RetiredTokenDecision =
  /** Rotate again and return a new pair. */
  | 'grace'
  /** A token that was replaced is used outside the allowance: revoke the family. */
  | 'reuse'
  /** Nothing to protect or the wrong route: a plain 401, no side effect. */
  | 'invalid';

export function decideRetiredToken(facts: RetiredTokenFacts): RetiredTokenDecision {
  if (facts.revoked || !facts.live || !facts.operatorActive || !facts.appMatches) return 'invalid';
  return facts.isLatest && facts.withinGrace ? 'grace' : 'reuse';
}
