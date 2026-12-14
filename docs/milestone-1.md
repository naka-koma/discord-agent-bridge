# Milestone 1: Workers-only conversation core

Implement an executable Cloudflare Workers prototype with a SQLite Durable Object (or a separately justified equivalent) and synthetic test fixtures. TypeScript and Wrangler are the initial tools. Use a fake Discord transport and a fake async agent; provide a test entry point and code structure that let an actual transport and agent be added independently.

## Acceptance
1. A direct mention creates exactly one job for that agent. Replayed Discord message IDs or completion callbacks do not create extra outbound replies.
2. A reply to a known prior bot message or a valid continuation reaches the same agent session. Two actors, threads, or agent routes do not bleed into each other. Changing an active route cannot change the delivery destination for an already accepted job. Ordinary ambient input is opt-in and off by default.
3. Unknown routes, bots, out-of-scope channels/participants, and unauthenticated callbacks are rejected or ignored before calling an agent.
4. Serial processing per conversation; durable state can be re-opened and a pending request recovered after a simulated restart. An ambiguous send does not auto-resend. An expired lease does not double-dispatch an adapter without a known idempotency guarantee.
5. A correlated result can reply only to the exact persisted origin, under the intended bot identity. No usable keys, real message content, or actual domain values in source/control output.
6. Reproducible local check and automated tests. All live Discord/Muse testing and production deployment are explicitly unverified at this milestone.

## Separate next gates
- Workers Gateway spike against a fake server, then an authorized test Discord application. Validate heartbeat, resume, reconnection, process eviction, rate limiting, duplicate replay, and cost. Start with mentions before requesting privileged message content. No live deployment until the budget and kill switch are reviewed. No fallback host without discussion.
- One complete exchange using a verified direct conversation adapter: message A, a contextual follow-up B, two correlated Discord replies, no duplicate response. The person stays in Discord and no side-chat notification bridge is required. Replay a callback and verify it is ignored. If no supported direct provider entry point exists, report it as blocked instead of routing through a side chat.
