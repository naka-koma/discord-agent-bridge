# Agent instructions

## Read before changing code
- Read README.md, docs/architecture.md, and docs/milestone-1.md. Treat the milestone acceptance tests as the boundary.
- Keep the core provider-neutral. The Discord transport is separate from routing, storage, and agent adapters.
- Do not add project-specific personas, actual account IDs, real channel logs, service hostnames, or credentials. Examples must be synthetic.
- Port only code that you have authored or that has compatible licensing and attribution. Do not copy code from another project into this repository by default.

## Correctness and security
- Default deny: permit only explicitly configured guilds/channels and participants. Ignore bots, webhooks, untrusted system events, and out-of-scope content before invoking an adapter.
- Route an explicit mention first. A reply to a known bot message or an active same-user conversation may continue that agent. Ambient messages are ignored unless the channel explicitly opts in to a default agent.
- Use stable session mapping, message-ID deduplication, one in-flight job per conversation, and authenticated callbacks. A model must not choose arbitrary Discord recipients.
- Separate bot, adapter, and operator credentials. Do not surface secret values or raw user content in logs, fixtures, exceptions, test snapshots, or public docs.
- No automatic retry of an ambiguous side effect without a verified, stable idempotency key or a confirmed reconciliation result.

## Workflow
- Implement only the approved milestone. Use synthetic fixtures, a fake gateway and a fake agent; avoid production accounts and external requests in tests.
- Run the repository's type check and tests before claiming completion. Document exact commands and the unresolved risks.
- Do not publish a GitHub release, deploy a Worker, add scopes to a real Discord app, change billing, or activate external integrations without explicit approval.
- Do not push changes yourself during the initial implementation handoff. Leave a reviewable local diff for the coordinator.
