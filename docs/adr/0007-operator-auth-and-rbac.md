# 0007 - Revocable operator sessions and branch-scoped permissions

- Status: Accepted (approved by the human on 2026-12-20)
- Date: 2026-12-20

## Context
The spec asks for access and refresh JWTs, remote sign-out of lost devices, and permissions enforced by the API.

## Decision
- Access token: 15-minute JWT naming a server-side session that is checked on each request.
- Refresh token: random, stored hashed, rotated on use. Reuse of an old one revokes its family.
- Web keeps the refresh token in an HttpOnly cookie and the access token in memory; mobile uses Keychain / Keystore.
- Permissions come from permission sets assigned per branch. Routes without a declared permission stop the server from starting.
- Operators can only grant what they hold. One owner must always remain.
- Passwords use Argon2id.

## Alternatives
- **JWT with permissions inside, no lookup**: faster, but a fired employee keeps access until it expires.
- **Plain server sessions for all**: simple, but less suited to mobile and not what the spec asks.
- **Fixed roles**: cannot express the spec's fine-grained permissions.

## Consequences
- One small lookup per request, read from PostgreSQL every time. **Implementation note (P1-16):** deliberately no cache, so a removed permission, ended session or disabled operator is effective on the next request (staleness zero); a cache needs a tested invalidation first.
- Two-factor login is not in Phase 1 (Q25).
