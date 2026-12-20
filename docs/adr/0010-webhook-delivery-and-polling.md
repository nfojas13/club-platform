# 0010 - Cloud webhook relay, with mandatory polling

- Status: Accepted (approved by the human on 2026-12-20)
- Date: 2026-12-20

## Context
The club server is usually behind NAT, so providers cannot reach it (rule 17). Providers may also disable
a failing endpoint and not resend missed events.

## Decision
- A small cloud relay receives webhooks, stores them, answers 2xx, and forwards the raw request over a connection the club server opens.
- The relay holds no gateway keys. The club server does the verification.
- Polling of open intents and nightly reconciliation always run. Webhooks only make things faster.
- A club with a public domain can receive webhooks directly, using the same code.

## Alternatives
- **Port forwarding**: exposes the club and often fails behind carrier NAT.
- **Third-party tunnel**: workable, and useful for mobile access, but drops events while the club is offline.
- **Polling only**: correct but slower, and limited by provider rate limits. It is what remains if the relay fails.

## Consequences
- We must host and monitor one small service (Q20), which briefly stores payment payloads.
- Delayed events can look like replays, so old timestamps cause a status check.
